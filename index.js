// Load .env first — before any module that reads process.env.
require("./env");

const { BitbucketClient } = require("./bitbucket");
const { Reviewer } = require("./reviewer");
const { parseAddedLines } = require("./diff");
const { resolveRepos } = require("./config");
const fmt = require("./review-format");

const MAX_CONTEXT_FILES = 40;
// Bitbucket is happy with a handful of concurrent reads, and fetching 40 files
// one at a time was the single biggest source of wall-clock time per PR.
const FILE_FETCH_CONCURRENCY = 6;

function requireEnv(name) {
  const v = process.env[name];
  if (!v) {
    console.error(`Missing required environment variable: ${name}`);
    process.exit(1);
  }
  return v;
}

function alreadyReviewed(comments, commitHash) {
  return Boolean(fmt.findExistingReview(comments.map((c) => ({ raw: c.content && c.content.raw })), commitHash));
}

// Run `worker` over `items` with a bounded number in flight, preserving order.
async function mapWithConcurrency(items, limit, worker) {
  const out = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await worker(items[i], i);
    }
  });
  await Promise.all(runners);
  return out;
}

async function loadChangedFiles(bb, diffstat, commitHash) {
  const wanted = [];
  for (const entry of diffstat) {
    if (wanted.length >= MAX_CONTEXT_FILES) break;
    if (entry.status === "removed") continue;
    const filePath = entry.new && entry.new.path;
    if (!filePath) continue;
    wanted.push(filePath);
  }

  const fetched = await mapWithConcurrency(wanted, FILE_FETCH_CONCURRENCY, async (filePath) => {
    try {
      return { path: filePath, content: await bb.getFileAtCommit(commitHash, filePath) };
    } catch (e) {
      console.error(`  (skipping context for ${filePath}: ${e.message})`);
      return null;
    }
  });
  return fetched.filter(Boolean);
}

async function reviewPullRequest(bb, reviewer, repoKey, prId, { dryRun }) {
  const pr = await bb.getPullRequest(prId);
  const commitHash = pr.source && pr.source.commit && pr.source.commit.hash;
  if (!commitHash) {
    console.log(`  PR #${prId}: could not resolve source commit, skipping.`);
    return;
  }

  console.log(`\n[${repoKey}] PR #${pr.id}: ${pr.title} (commit ${commitHash.slice(0, 12)})`);

  const { values: comments } = await bb.listComments(prId);
  if (alreadyReviewed(comments, commitHash)) {
    console.log("  Already reviewed at this commit, skipping.");
    return;
  }

  // Independent of each other — the MCP path already parallelises this pair.
  const [diff, statRes] = await Promise.all([bb.getDiff(prId), bb.getDiffstat(prId)]);
  if (!diff || !diff.trim()) {
    console.log("  Empty diff, skipping.");
    return;
  }
  const diffstat = statRes.values;
  if (statRes.truncated) {
    console.error(`  WARNING: the changed-file list is truncated; this review sees a partial file list.`);
  }
  const changedFiles = await loadChangedFiles(bb, diffstat, commitHash);

  const repoSlug = repoKey.slice(repoKey.indexOf("/") + 1);
  console.log(`  Reviewing ${diffstat.length} changed file(s)...`);
  // Re-review: what HEIMDALL raised at earlier commits, so fixed items come back as resolved nits.
  const previous = fmt.previousFindings(
    comments.filter((c) => !c.deleted).map((c) => ({ raw: c.content && c.content.raw, created_on: c.created_on })),
    commitHash
  );
  if (previous.length) console.log(`  Re-review: ${previous.length} finding(s) from an earlier commit to re-check.`);
  const { verdict, context, verdictReason, security, resolvedPrevious, performance, findings } = await reviewer.review({
    pr,
    diff,
    changedFiles,
    repoSlug,
    previous,
  });
  // Merge conflicts — checked after the review, against the destination branch as it is now.
  // Always a blocker. A failed check does not stop the review.
  try {
    const { values: conflicts } = await bb.getConflicts(prId);
    if (conflicts.length) {
      findings.push(
        fmt.mergeConflictFinding({
          destination: pr.destination && pr.destination.branch && pr.destination.branch.name,
          paths: conflicts.map((c) => c.path || "(unnamed file)"),
        })
      );
    }
  } catch (e) {
    console.error(`  WARNING: merge-conflict check failed, not verified: ${e.message}`);
  }

  // Safety net: any blocker-severity finding (security, money-loss, regression, …) forces a REJECT.
  const finalVerdict = findings.some((f) => f.severity === "blocker") ? "REJECT" : verdict;
  console.log(`  verdict=${finalVerdict}, ${findings.length} finding(s).`);

  const addedLines = parseAddedLines(diff);
  const inlineFindings = [];
  const unanchored = [];
  for (const f of findings) {
    const set = addedLines.get(f.file);
    if (f.line > 0 && set && set.has(f.line)) inlineFindings.push(f);
    else unanchored.push(f);
  }

  // Same renderer the MCP path validates against, so both post an identical document.
  const summaryBody = fmt.renderSummary({
    context,
    findings,
    security,
    resolvedPrevious,
    performance,
    verdict: finalVerdict,
    verdictReason,
    sourceCommit: commitHash,
  });
  const check = fmt.validateSummary(summaryBody, { sourceCommit: commitHash, blockersPosted: null });
  if (!check.ok) {
    console.error(`  Rendered summary failed HEIMDALL format validation:\n   ${check.errors.join("\n   ")}`);
    return;
  }

  if (dryRun) {
    console.log("  --- DRY RUN (nothing posted) ---");
    for (const f of inlineFindings) console.log(`  inline ${f.file}:${f.line} [${f.severity}] ${f.title}`);
    console.log("  --- summary comment ---\n" + check.body + "\n");
    return;
  }

  // One bad anchor must not abort the rest of the review.
  let posted = 0;
  for (const f of inlineFindings) {
    try {
      const raw = fmt.renderInlineComment({ ...f, sourceCommit: commitHash, path: f.file, line: f.line });
      await bb.postComment(prId, { raw, inline: { path: f.file, to: f.line } });
      posted += 1;
    } catch (e) {
      console.error(`  Failed to post inline comment on ${f.file}:${f.line}: ${e.message}`);
      unanchored.push(f);
    }
  }

  // The summary IS the deliverable. Losing it after the inline comments are up
  // leaves the PR half-reviewed, so the failure has to be loud, not thrown into
  // the generic per-PR handler.
  try {
    await bb.postComment(prId, { raw: check.body });
  } catch (e) {
    console.error(
      `  FAILED to post the summary on ${repoKey} PR #${prId}: ${e.message}\n` +
        `  ${posted} inline comment(s) WERE posted — this PR is half-reviewed. Re-run for this PR.`
    );
    throw e;
  }

  console.log(`  Posted ${posted} inline comment(s) + 1 summary. Verdict: ${finalVerdict}.`);
  if (unanchored.length) {
    console.log(`  ${unanchored.length} finding(s) could not be anchored to a diff line (summary only):`);
    for (const f of unanchored) console.log(`    - [${f.severity}] ${f.file}${f.line ? `:${f.line}` : ""} — ${f.title}`);
  }
}

(async () => {
  try {
    requireEnv("ANTHROPIC_API_KEY");
    const allRepos = resolveRepos();

    const args = process.argv.slice(2);
    const dryRun = args.includes("--dry-run") || process.env.DRY_RUN === "1";

    const repoFilterIdx = args.indexOf("--repo");
    if (repoFilterIdx !== -1) {
      const v = args[repoFilterIdx + 1];
      // Silently reviewing EVERY repo because --repo was last on the line is
      // the opposite of what the flag asks for.
      if (!v || v.startsWith("--")) {
        console.error("--repo needs a value, e.g. --repo workspace/slug");
        process.exit(1);
      }
    }
    const repoFilter = repoFilterIdx !== -1 ? args[repoFilterIdx + 1] : null;

    // Only a bare positional is a PR id; a flag's value is not.
    const flagValues = new Set(repoFilterIdx !== -1 ? [repoFilterIdx + 1] : []);
    const prIdArg = args.find((a, i) => /^\d+$/.test(a) && !flagValues.has(i));

    // Optionally narrow to one repo (match by full key "ws/slug" or by slug).
    let repos = allRepos;
    if (repoFilter) {
      repos = allRepos.filter((r) => r.key === repoFilter || r.repoSlug === repoFilter);
      if (!repos.length) {
        console.error(`No configured repo matches --repo "${repoFilter}". Configured: ${allRepos.map((r) => r.key).join(", ")}`);
        process.exit(1);
      }
    }

    if (prIdArg && repos.length > 1) {
      console.error(`A PR id was given but ${repos.length} repos are configured. Add --repo <workspace/slug> to disambiguate.`);
      process.exit(1);
    }

    const reviewer = new Reviewer();
    console.log(`Reviewing ${repos.length} repo(s): ${repos.map((r) => r.key).join(", ")}`);

    let failures = 0;
    for (const repo of repos) {
      const bb = new BitbucketClient(repo);
      try {
        let prIds;
        if (prIdArg) {
          prIds = [Number(prIdArg)];
        } else {
          const { values: open, truncated } = await bb.listOpenPullRequests();
          prIds = open.map((pr) => pr.id);
          console.log(`\n[${repo.key}] ${prIds.length} open pull request(s).`);
          if (truncated) console.error(`  WARNING: the open-PR list for ${repo.key} is truncated.`);
        }
        for (const id of prIds) {
          try {
            await reviewPullRequest(bb, reviewer, repo.key, id, { dryRun });
          } catch (e) {
            failures += 1;
            console.error(`  Error reviewing [${repo.key}] PR #${id}:`, e.message);
          }
        }
      } catch (e) {
        failures += 1;
        console.error(`Error on repo ${repo.key}:`, e.message);
      }
    }

    // A partially-failed run must not look like a clean one to CI.
    if (failures) {
      console.error(`\nDone with ${failures} failure(s).`);
      process.exitCode = 1;
    } else {
      console.log("\nDone.");
    }
  } catch (error) {
    console.error("Error:", error.message);
    process.exit(1);
  }
})();
