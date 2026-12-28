#!/usr/bin/env node
/*
 * HEIMDALL — Bitbucket PR review MCP server (stdio).
 *
 * The server owns the review STANDARD, not just the Bitbucket plumbing:
 *   • start_review hands the caller the whole procedure plus everything it needs
 *     to begin, so no client-side prompt or project rules file is required.
 *   • every tool result ends with the next required step, so a model cannot stop
 *     once it has findings — posting is the deliverable.
 *   • post_inline_comment validates the anchor against the real diff.
 *   • post_summary_comment VALIDATES the body against the mandated format
 *     (Context / Findings[Blockers,Major,Minor] / Security / Performance / Verdict) and
 *     refuses to post anything else. Verdicts are binary: APPROVE or REJECT.
 *   • duplicate reviews for the same commit are refused server-side.
 *
 * Any MCP client driven by any LLM therefore produces the same review shape.
 *
 * Supports MULTIPLE repositories (see config.js / README). Every Bitbucket tool
 * takes an optional `repo` ("workspace/slug"); it is required when more than one
 * repo is configured. Use list_repositories to see what's available.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));

// Load .env first — before any module that reads process.env.
require("./env");

const { BitbucketClient } = require("./bitbucket");
const { resolveRepos } = require("./config");
const { loadConventions, loadFacts, isFrontend } = require("./conventions");
const { findHotspots, formatHotspots } = require("./hotspots");
// (diff chunking now lives behind review-session.pagesFor)
const session = require("./review-session");
const fmt = require("./review-format");
const { reviewProcedure, withNextStep } = require("./instructions");

const VERSION = "2.1.0";
const MAX_DIFF_CHARS = 180 * 1024;
const MAX_FILE_CHARS = 80 * 1024;
// How long a "code search is unavailable" probe result stays trusted. Without a
// TTL one transient index outage poisons the answer for the process lifetime.
const SEARCH_PROBE_TTL_MS = 10 * 60 * 1000;

/*
 * Configuration must not kill the process. Throwing here happens before the MCP
 * handshake, so the client shows only "server failed to start" with the real
 * reason buried in stderr. Instead the server comes up, every tool reports the
 * configuration error, and the user can actually read it.
 */
let repos = [];
let configError = null;
try {
  repos = resolveRepos();
} catch (e) {
  configError = e.message;
  console.error(`[heimdall] configuration error: ${e.message}`);
}
const clients = new Map(repos.map((r) => [r.key, new BitbucketClient(r)]));
const repoList = () => (repos.length ? repos.map((r) => r.key).join(", ") : "(none configured)");

const CONFIG_HELP = () =>
  `⛔ HEIMDALL is not configured, so no repository can be reached.\n\n${configError}\n\n` +
  `Fix the environment (see .env.example) and restart the server. Nothing can be reviewed until then.`;

// Resolve a client from an optional "workspace/slug" (or bare slug) argument.
function getClient(repoArg) {
  if (configError) throw new Error(CONFIG_HELP());
  if (!repoArg) {
    if (repos.length === 1) return { client: clients.get(repos[0].key), key: repos[0].key, slug: repos[0].repoSlug };
    throw new Error(
      `The "repo" argument is required — ${repos.length} repositories are configured: ${repoList()}. ` +
        `Call list_repositories and pass one of those keys as repo=.`
    );
  }
  const match = repos.find((r) => r.key === repoArg || r.repoSlug === repoArg);
  if (!match) throw new Error(`Unknown repo "${repoArg}". Configured: ${repoList()}`);
  return { client: clients.get(match.key), key: match.key, slug: match.repoSlug };
}

// Load the HEIMDALL icons as data: URIs so the server is self-contained.
function loadIcon(file, theme) {
  const p = join(here, "assets", file);
  if (!existsSync(p)) return null;
  const b64 = readFileSync(p).toString("base64");
  return { src: `data:image/svg+xml;base64,${b64}`, mimeType: "image/svg+xml", sizes: ["any"], theme };
}
const icons = [loadIcon("heimdall.svg", "light"), loadIcon("heimdall-light.svg", "dark")].filter(Boolean);

// --- result helpers --------------------------------------------------------

const asText = (value) => (typeof value === "string" ? value : JSON.stringify(value, null, 2));
// Every successful result carries the next required step.
const ok = (tool, value) => ({ content: [{ type: "text", text: withNextStep(tool, asText(value)) }] });
const fail = (msg) => ({ content: [{ type: "text", text: msg }], isError: true });

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const WRITES = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
// Replaces existing content (the old PR description), so it is destructive but idempotent.
const OVERWRITES = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true };

const REPO_ARG = {
  repo: z
    .string()
    .optional()
    .describe(`Repository as "workspace/slug" (or just the slug). Required when several repos are configured. Configured: ${repoList()}`),
};
const PR_ID = z.coerce.number().int().positive().describe("Pull request id");

const server = new McpServer({ name: "heimdall", title: "HEIMDALL", version: VERSION, icons });

// Map a Bitbucket comment to the shape the rest of the code expects.
const mapComment = (c) => ({
  id: c.id,
  author: c.user?.display_name || c.user?.nickname,
  raw: c.content?.raw,
  created_on: c.created_on,
  inline: c.inline ? { path: c.inline.path, to: c.inline.to, from: c.inline.from } : null,
});

// Which conventions a repo gets, as shown to the caller.
function profileLabel(slug) {
  return (isFrontend(slug) ? "base + frontend" : "base") + (loadFacts(slug) ? " + repo facts" : "");
}

// Conventions profile for a repo argument, with the resolved slug.
function conventionsFor(repoArg) {
  const { slug, key } = getClient(repoArg);
  return { text: loadConventions(slug), profile: profileLabel(slug), key, slug };
}

// A partial list must never read as a complete one.
const truncationNote = (truncated, what) =>
  truncated
    ? `\n\n⚠️ TRUNCATED — there are more ${what} than could be fetched (pagination cap reached). ` +
      `This list is PARTIAL. Do not conclude anything from its absence; say so in the review.`
    : "";

/* ---------------------------------------------------------------------------
 * Diff freshness
 *
 * A PR is a moving target: the author can push while the review is in flight.
 * Serving a cached diff for a commit the PR has moved past would anchor inline
 * comments to lines that no longer exist, so EVERY diff-serving call first
 * confirms the live source commit (a few-KB request) and only then reuses the
 * cached bytes. The expensive thing — the multi-MB diff — is what gets cached;
 * the freshness decision never is.
 * ------------------------------------------------------------------------- */

const STALE = (id, key, asked, live) =>
  `⛔ The pull request moved — nothing was served from cache.\n\n` +
  `${key} PR #${id} was at commit ${asked} when you started, but its current source_commit is now ${live}. ` +
  `The author pushed while this review was in progress.\n\n` +
  `Findings and line anchors from the old diff may no longer be valid. Call start_review(id=${id}, repo=${key}) ` +
  `again to restart against ${live}, and do not post anything based on the previous diff.`;

/*
 * Resolve the session holding this PR's diff at its CURRENT commit, fetching
 * the diff only when it is not already cached.
 * Throws a stale-commit error if `expectedCommit` no longer matches.
 */
async function freshDiffSession(client, key, id, expectedCommit) {
  const lite = await client.getSourceCommit(id);
  const commit = lite?.source?.commit?.hash;
  if (!commit) throw new Error(`PR #${id} in ${key} has no source commit — is it a valid open pull request?`);
  if (expectedCommit && expectedCommit !== commit) {
    const err = new Error(STALE(id, key, expectedCommit, commit));
    err.stale = true;
    throw err;
  }

  const cached = session.get({ repo: key, prId: id, commit });
  if (cached && cached.diff != null) return { s: cached, commit, cached: true };

  const diff = await client.getDiff(id);
  // open() also evicts any session this PR left behind at an older commit.
  return { s: session.open({ repo: key, prId: id, commit, diff }), commit, cached: false };
}

/* ---------------------------------------------------------------------------
 * Orientation
 * ------------------------------------------------------------------------- */

server.registerTool(
  "list_repositories",
  {
    title: "List configured repositories",
    description:
      "List the repositories this reviewer is configured for. Use the returned key as the 'repo' argument for every other tool.",
    inputSchema: {},
    annotations: READ_ONLY,
  },
  async () => {
    if (configError) return fail(CONFIG_HELP());
    return ok(
      "list_repositories",
      repos.map((r) => ({
        key: r.key,
        workspace: r.workspace,
        repo_slug: r.repoSlug,
        conventions_profile: profileLabel(r.repoSlug),
      }))
    );
  }
);

server.registerTool(
  "get_review_instructions",
  {
    title: "Get the HEIMDALL review procedure",
    description:
      "Return the mandatory HEIMDALL review procedure and the exact summary format the server enforces. Call this if your client does not support MCP prompts, or any time you are unsure what to do next. start_review returns the same procedure.",
    inputSchema: {
      ...REPO_ARG,
      pr_id: z.coerce.number().int().positive().optional().describe("Pull request id, to get the steps pre-filled"),
    },
    annotations: READ_ONLY,
  },
  async ({ repo, pr_id }) => {
    const repoClause = repo ? `, repo=${repo}` : repos.length === 1 ? `, repo=${repos[0].key}` : ", repo=<the repo>";
    return ok("get_review_instructions", reviewProcedure({ prRef: pr_id ? `id=${pr_id}` : "id=<pr id>", repoClause }));
  }
);

server.registerTool(
  "get_review_conventions",
  {
    title: "Get review conventions",
    description:
      "Return the review conventions and rules to check changes against. Frontend repos get extra frontend-specific checks, so the repo must be identified. start_review already includes this.",
    inputSchema: { ...REPO_ARG },
    annotations: READ_ONLY,
  },
  async ({ repo }) => {
    try {
      const c = conventionsFor(repo);
      return ok("get_review_conventions", `Conventions for ${c.key} (profile: ${c.profile})\n\n${c.text}`);
    } catch (e) {
      return fail(e.message);
    }
  }
);

/* ---------------------------------------------------------------------------
 * Pull requests
 * ------------------------------------------------------------------------- */

server.registerTool(
  "list_open_pull_requests",
  {
    title: "List open pull requests",
    description: "List all OPEN pull requests. With no 'repo', and multiple repos configured, lists across ALL of them.",
    inputSchema: { ...REPO_ARG },
    annotations: READ_ONLY,
  },
  async ({ repo }) => {
    let list;
    try {
      list = repo ? [getClient(repo)] : repos.map((r) => ({ client: clients.get(r.key), key: r.key }));
    } catch (e) {
      return fail(e.message);
    }

    // Sweep the repos concurrently — this used to be a serial walk, so listing
    // N repos cost N round trips end to end. One unreachable repo must still
    // not blank the whole sweep, which allSettled gives us for free.
    const settled = await Promise.allSettled(list.map(({ client }) => client.listOpenPullRequests()));

    const out = [];
    const failures = [];
    let truncated = false;
    settled.forEach((r, i) => {
      const key = list[i].key;
      if (r.status === "rejected") {
        failures.push(`${key}: ${r.reason?.message || r.reason}`);
        return;
      }
      if (r.value.truncated) truncated = true;
      for (const pr of r.value.values) {
        out.push({
          repo: key,
          id: pr.id,
          title: pr.title,
          author: pr.author?.display_name,
          updated_on: pr.updated_on,
          source_branch: pr.source?.branch?.name,
          source_commit: pr.source?.commit?.hash,
          destination_branch: pr.destination?.branch?.name,
          url: pr.links?.html?.href,
        });
      }
    });

    if (!out.length && failures.length) return fail(`No pull requests could be listed.\n${failures.join("\n")}`);
    const body =
      asText(out) +
      truncationNote(truncated, "open pull requests") +
      (failures.length ? `\n\nSome repos failed:\n${failures.join("\n")}` : "");
    return ok("list_open_pull_requests", body);
  }
);

server.registerTool(
  "get_pull_request",
  {
    title: "Get pull request details",
    description:
      "Get details (title, description, branches, source commit) for one PR. Prefer start_review, which returns this plus the conventions, changed files and the already-reviewed check in one call.",
    inputSchema: { ...REPO_ARG, id: PR_ID },
    annotations: READ_ONLY,
  },
  async ({ repo, id }) => {
    try {
      const { client, key } = getClient(repo);
      const pr = await client.getPullRequest(id);
      return ok("get_pull_request", {
        repo: key,
        id: pr.id,
        title: pr.title,
        description: pr.description || "",
        author: pr.author?.display_name,
        source_branch: pr.source?.branch?.name,
        source_commit: pr.source?.commit?.hash,
        destination_branch: pr.destination?.branch?.name,
        state: pr.state,
        url: pr.links?.html?.href,
      });
    } catch (e) {
      return fail(e.message);
    }
  }
);

server.registerTool(
  "start_review",
  {
    title: "Start a HEIMDALL review",
    description:
      "THE ENTRY POINT for reviewing a pull request — call this first. Returns, in one call: the PR title/description, its source_commit, whether it was already reviewed at that commit, the changed-file list, the diff size, hotspots (added lines matching patterns that commonly cause production slowdowns, to confirm or dismiss), on a re-review the findings HEIMDALL raised at earlier commits (fixed ones become a '✅ Resolved' nit), the full review conventions for this repo (with its facts: instances, large collections, indexes), and the mandatory review procedure and summary format. Do not assemble this from the individual tools.",
    inputSchema: { ...REPO_ARG, id: PR_ID },
    annotations: READ_ONLY,
  },
  async ({ repo, id }) => {
    try {
      const { client, key, slug } = getClient(repo);

      // These three depend only on `id`, so they go out together. Only the
      // marker check needs the commit, and the diff — by far the biggest
      // download — stays behind the already-reviewed gate below.
      const [pr, commentsRes, statRes] = await Promise.all([
        client.getPullRequest(id),
        client.listComments(id),
        client.getDiffstat(id),
      ]);

      const commit = pr.source?.commit?.hash;
      if (!commit) return fail(`PR #${id} in ${key} has no source commit — is it a valid open pull request?`);

      const repoClause = `, repo=${key}`;
      const comments = commentsRes.values.filter((c) => !c.deleted).map(mapComment);
      const existing = fmt.findExistingReview(comments, commit);
      if (existing) {
        // No next-step hint here — the correct next step is to stop.
        return { content: [{ type: "text", text:
          `ALREADY REVIEWED — stop here.\n\n` +
            `${key} PR #${id} ("${pr.title}") was already reviewed by HEIMDALL at its current commit ${commit} ` +
            `(comment ${existing.id}${existing.created_on ? `, ${existing.created_on}` : ""}).\n\n` +
            `Do not review it again. Report this to the user. If they explicitly ask for a re-review of the same ` +
            `commit, call post_summary_comment with force=true when you post.` }] };
      }

      const diff = await client.getDiff(id);
      const s = session.open({ repo: key, prId: id, commit, diff, pr });
      const hotspots = findHotspots(diff, slug);
      // A re-review: what HEIMDALL raised at earlier commits, so fixed items
      // become a "✅ Resolved" nit instead of being re-listed as findings.
      const previous = fmt.previousFindings(comments, commit);

      const files = statRes.values.map((f) => ({
        status: f.status,
        path: f.new?.path || f.old?.path,
        added: f.lines_added,
        removed: f.lines_removed,
      }));
      const conv = conventionsFor(key);
      // Page split and byte count both come off the session, which computed
      // them once. get_pr_diff reuses this exact split instead of re-chunking.
      const pages = session.pagesFor(s, MAX_DIFF_CHARS);
      const diffKb = Math.round(s.diffBytes / 1024);

      const body = [
        `# HEIMDALL review session — ${key} PR #${id}`,
        "",
        "## Pull request",
        asText({
          repo: key,
          id: pr.id,
          title: pr.title,
          author: pr.author?.display_name,
          source_branch: pr.source?.branch?.name,
          source_commit: commit,
          destination_branch: pr.destination?.branch?.name,
          state: pr.state,
          url: pr.links?.html?.href,
          already_reviewed: false,
          existing_comments: comments.length,
          previous_findings: previous.length,
        }),
        "",
        "## Description",
        pr.description ? pr.description.slice(0, 8000) : "(no description — note that in your Context section)",
        "",
        `## Changed files (${files.length})`,
        (files.length
          ? files.map((f) => `- ${f.status} ${f.path} (+${f.added ?? 0}/-${f.removed ?? 0})`).join("\n")
          : "(none)") + truncationNote(statRes.truncated, "changed files"),
        "",
        "## Diff",
        `${diffKb} KB total.` +
          (pages.length > 1
            ? ` Too large for one response — get_pr_diff(id=${id}${repoClause}, source_commit=${commit}) returns page 1 of ${pages.length}; pass page=N for the rest, or review file by file with get_pr_file_diff(id=${id}, path=...${repoClause}).`
            : ` Fetch it with get_pr_diff(id=${id}${repoClause}, source_commit=${commit}).`) +
          `\nPass source_commit=${commit} on every diff and post call: it is served from cache, and the server` +
          ` will stop you rather than let you review a diff the author has since replaced.`,
        "",
        "## Hotspots (automatic scan — confirm or dismiss each)",
        formatHotspots(hotspots),
        "",
        ...(previous.length
          ? ["## Previous HEIMDALL review (re-review)", fmt.formatPreviousFindings(previous), ""]
          : []),
        `## Review conventions (${key}, profile: ${conv.profile})`,
        conv.text,
        "",
        "## Procedure — follow it exactly",
        reviewProcedure({ prRef: `id=${id}`, repoClause }),
      ].join("\n");

      return ok("start_review", body);
    } catch (e) {
      return fail(e.message);
    }
  }
);

server.registerTool(
  "get_pr_diff",
  {
    title: "Get pull request diff",
    description:
      "Get the unified diff for a PR. Large diffs are paged at file boundaries — the response says how many pages there are; pass page=N for the rest. Inline comments may only be anchored to lines that appear as ADDED ('+') lines here, using their line number in the new file.",
    inputSchema: {
      ...REPO_ARG,
      id: PR_ID,
      page: z.coerce.number().int().positive().optional().describe("Page of the diff to return (default 1). Pages split at file boundaries."),
      path: z.string().optional().describe("Limit the diff to this file path (same as get_pr_file_diff)."),
      source_commit: z
        .string()
        .optional()
        .describe("The PR's source_commit from start_review. Pass it: the server refuses to serve a diff the PR has moved past."),
    },
    annotations: READ_ONLY,
  },
  async ({ repo, id, page = 1, path, source_commit }) => {
    try {
      const { client, key } = getClient(repo);

      // A path-filtered diff is a small, single-file fetch — not worth caching.
      if (path) {
        const one = await client.getDiff(id, { path });
        if (!one || !one.trim()) return ok("get_pr_diff", `(no diff returned for "${path}")`);
        return ok(
          "get_pr_diff",
          one.length > MAX_DIFF_CHARS
            ? one.slice(0, MAX_DIFF_CHARS) + "\n[...truncated; use get_file_at_commit for the full file...]"
            : one
        );
      }

      // start_review already downloaded this diff. Reuse those bytes — but only
      // after confirming the PR is still on the same commit.
      const { s, commit, cached } = await freshDiffSession(client, key, id, source_commit);
      const pages = session.pagesFor(s, MAX_DIFF_CHARS);
      if (!pages.length) return ok("get_pr_diff", "(empty diff)");
      if (pages.length === 1) return ok("get_pr_diff", pages[0].text);

      if (page > pages.length) {
        return fail(
          `There is no page ${page} — this diff has ${pages.length} pages. Request a page between 1 and ${pages.length}.`
        );
      }
      const p = pages[page - 1];
      const header =
        `[diff page ${p.page} of ${pages.length} — files in this page: ${p.paths.join(", ")}]\n` +
        `[source_commit: ${commit}${cached ? " — served from this review's cached diff" : ""}]\n` +
        `[remaining pages: ${pages
          .filter((x) => x.page !== p.page)
          .map((x) => `page ${x.page}: ${x.paths.join(", ")}`)
          .join(" | ")}]\n` +
        `[fetch them with get_pr_diff(id=${id}, page=N, source_commit=${commit}${repo ? `, repo=${key}` : ""}) — review EVERY page before posting the summary]\n\n`;
      return ok("get_pr_diff", header + p.text);
    } catch (e) {
      return fail(e.message);
    }
  }
);

server.registerTool(
  "get_pr_file_diff",
  {
    title: "Get the diff for one file",
    description: "Get the unified diff for a single file in a PR. Use this to review a large PR file by file.",
    inputSchema: { ...REPO_ARG, id: PR_ID, path: z.string().describe("File path within the repository") },
    annotations: READ_ONLY,
  },
  async ({ repo, id, path }) => {
    try {
      const { client } = getClient(repo);
      const diff = await client.getFileDiff(id, path);
      if (!diff || !diff.trim()) return ok("get_pr_file_diff", `(no diff returned for "${path}" — check the path against get_pr_diffstat)`);
      return ok("get_pr_file_diff", diff.length > MAX_DIFF_CHARS ? diff.slice(0, MAX_DIFF_CHARS) + "\n[...truncated; use get_file_at_commit for the full file...]" : diff);
    } catch (e) {
      return fail(e.message);
    }
  }
);

server.registerTool(
  "get_pr_diffstat",
  {
    title: "List changed files",
    description: "List the files changed in a PR (path + status + lines added/removed).",
    inputSchema: { ...REPO_ARG, id: PR_ID },
    annotations: READ_ONLY,
  },
  async ({ repo, id }) => {
    try {
      const { client } = getClient(repo);
      const { values, truncated } = await client.getDiffstat(id);
      return ok(
        "get_pr_diffstat",
        asText(
          values.map((s) => ({
            status: s.status,
            path: s.new?.path || s.old?.path,
            lines_added: s.lines_added,
            lines_removed: s.lines_removed,
          }))
        ) + truncationNote(truncated, "changed files")
      );
    } catch (e) {
      return fail(e.message);
    }
  }
);

server.registerTool(
  "get_pr_commits",
  {
    title: "List PR commits",
    description: "List the commits on a PR (hash, message, author, date). Useful to see what changed since an earlier review.",
    inputSchema: { ...REPO_ARG, id: PR_ID },
    annotations: READ_ONLY,
  },
  async ({ repo, id }) => {
    try {
      const { client } = getClient(repo);
      const { values, truncated } = await client.listCommits(id);
      return ok(
        "get_pr_commits",
        asText(
          values.map((c) => ({
            hash: c.hash,
            date: c.date,
            author: c.author?.user?.display_name || c.author?.raw,
            message: (c.message || "").split("\n")[0],
          }))
        ) + truncationNote(truncated, "commits")
      );
    } catch (e) {
      return fail(e.message);
    }
  }
);

server.registerTool(
  "get_file_at_commit",
  {
    title: "Get full file contents",
    description:
      "Get the contents of a file at a given commit, for in-file context or to check the callers of something the PR changed. Use start_line/end_line for a slice of a big file.",
    inputSchema: {
      ...REPO_ARG,
      commit: z.string().describe("Commit hash (e.g. the PR's source_commit)"),
      path: z.string().describe("File path within the repository"),
      start_line: z.coerce.number().int().positive().optional().describe("First line to return (1-based)"),
      end_line: z.coerce.number().int().positive().optional().describe("Last line to return (inclusive)"),
    },
    annotations: READ_ONLY,
  },
  async ({ repo, commit, path, start_line, end_line }) => {
    try {
      const { client } = getClient(repo);
      let content = await client.getFileAtCommit(commit, path);

      if (start_line || end_line) {
        if (start_line && end_line && end_line < start_line) {
          return fail(`end_line (${end_line}) is before start_line (${start_line}).`);
        }
        const lines = content.split("\n");
        const from = Math.max(1, start_line || 1);
        if (from > lines.length) {
          return fail(`${path} has only ${lines.length} lines at ${commit}; start_line=${from} is past the end.`);
        }
        const to = Math.min(lines.length, end_line || lines.length);
        content =
          `[${path} lines ${from}-${to} of ${lines.length}]\n` +
          lines
            .slice(from - 1, to)
            .map((l, i) => `${from + i}\t${l}`)
            .join("\n");
      }

      if (content.length > MAX_FILE_CHARS) {
        // Count newlines in place — slicing and re-splitting just to report an
        // approximate line number allocated a second copy of the whole slice.
        let lineCount = 1;
        for (let i = content.indexOf("\n"); i !== -1 && i < MAX_FILE_CHARS; i = content.indexOf("\n", i + 1)) lineCount++;
        content =
          content.slice(0, MAX_FILE_CHARS) +
          `\n[...truncated at ${Math.round(MAX_FILE_CHARS / 1024)} KB (~line ${lineCount}). Re-call with start_line/end_line for a later slice...]`;
      }
      return ok("get_file_at_commit", content);
    } catch (e) {
      return fail(e.message);
    }
  }
);

// Bitbucket code search needs a workspace-scoped token AND an available index; when
// either is missing it answers 200 with an empty result set rather than an error. A
// model reading "no matches" would wrongly conclude a changed export has no callers, so
// a zero-result search is verified with a control query before it is reported.
const SEARCH_PROBE = new Map(); // repo key -> { works, at }

const key_of = (repoArg) => {
  try {
    return getClient(repoArg).key;
  } catch {
    return repoArg || "this repo";
  }
};

const SEARCH_UNAVAILABLE = (key, status) =>
  `⚠️ Code search is NOT AVAILABLE for ${key}${status ? ` (HTTP ${status})` : " (it returns no results even for a control query)"}. ` +
  `Do NOT read this as "no callers" — nothing was searched.\n` +
  `It needs a WORKSPACE access token with repository read scope, and a built search index.\n` +
  `Instead: use get_pr_diffstat plus get_file_at_commit on the modules you suspect call the changed code, ` +
  `and if you cannot confirm the callers, say so explicitly in the review rather than assuming the change is safe.`;

async function searchWorks(client, key) {
  const hit = SEARCH_PROBE.get(key);
  // A negative result expires: an index outage must not permanently convince
  // the server that search is unavailable for this repo.
  if (hit && (hit.works || Date.now() - hit.at < SEARCH_PROBE_TTL_MS)) return hit.works;

  // Three control terms, run together rather than one after another — any hit
  // proves the index is live.
  const probes = await Promise.allSettled(
    ["const", "import", "class"].map((t) => client.searchCode(t, { limit: 1, thisRepoOnly: false }))
  );
  const works = probes.some(
    (p) => p.status === "fulfilled" && ((p.value.values || []).length > 0 || p.value.size > 0)
  );

  SEARCH_PROBE.set(key, { works, at: Date.now() });
  if (!works) console.error(`[heimdall] code search unavailable for ${key} (control queries returned nothing)`);
  return works;
}

server.registerTool(
  "search_code",
  {
    title: "Search code in the repository",
    description:
      "Search the repository's code — use it to find the CALLERS of a function/export/route the PR changed, so you can confirm whether the change is a regression. Requires a workspace-scoped access token; returns a clear message if the token cannot search.",
    inputSchema: {
      ...REPO_ARG,
      query: z.string().describe('What to search for, e.g. a function name like "buildPayload"'),
      limit: z.coerce.number().int().positive().max(100).optional().describe("Max results (default 25)"),
    },
    annotations: READ_ONLY,
  },
  async ({ repo, query, limit }) => {
    try {
      const { client, key } = getClient(repo);
      const res = await client.searchCode(query, { limit: limit || 25 });
      const hits = (res.values || []).map((v) => ({
        path: v.file?.path,
        matches: (v.content_matches || [])
          .flatMap((m) => m.lines || [])
          .slice(0, 5)
          .map((l) => `${l.line}: ${(l.segments || []).map((s) => s.text).join("")}`.trim()),
      }));
      if (hits.length) return ok("search_code", { query, total: res.size ?? hits.length, results: hits });

      // Zero hits is ambiguous: Bitbucket answers 200 with an empty result set both
      // when nothing matches AND when search is unavailable for this token/workspace.
      // Probe with a term that must match, so "no callers" is never reported falsely.
      if (!(await searchWorks(client, key))) return fail(SEARCH_UNAVAILABLE(key));
      return ok("search_code", `No matches for "${query}" in ${key}.`);
    } catch (e) {
      if (e.status === 403 || e.status === 401) return fail(SEARCH_UNAVAILABLE(key_of(repo), e.status));
      return fail(e.message);
    }
  }
);

server.registerTool(
  "list_pr_comments",
  {
    title: "List PR comments",
    description:
      "List existing comments on a PR — useful to see prior review feedback. You do NOT need this to avoid duplicate reviews: start_review reports already_reviewed and post_summary_comment refuses duplicates for the same commit.",
    inputSchema: { ...REPO_ARG, id: PR_ID },
    annotations: READ_ONLY,
  },
  async ({ repo, id }) => {
    try {
      const { client } = getClient(repo);
      const { values, truncated } = await client.listComments(id);
      return ok(
        "list_pr_comments",
        asText(values.filter((c) => !c.deleted).map(mapComment)) + truncationNote(truncated, "comments")
      );
    } catch (e) {
      return fail(e.message);
    }
  }
);

/* ---------------------------------------------------------------------------
 * Posting — the deliverable
 * ------------------------------------------------------------------------- */

/*
 * The session (with the added-line map) used to validate an inline anchor.
 *
 * This deliberately re-confirms the live source commit rather than reusing
 * whatever session happens to be newest for the PR. Validating an anchor
 * against a superseded diff is worse than not validating at all: it approves a
 * line number that Bitbucket will attach to the wrong code.
 */
async function ensureSession(client, key, id, sourceCommit) {
  const { s, commit } = await freshDiffSession(client, key, id, sourceCommit);
  return { s, commit };
}

server.registerTool(
  "post_inline_comment",
  {
    title: "Post an inline review comment",
    description:
      "Post one finding, anchored to a specific ADDED line of the diff. The server renders it in the standard HEIMDALL shape and validates the anchor against the real diff — if the line is not an added line it tells you which lines are valid. Findings not tied to one line belong in the summary instead.",
    inputSchema: {
      ...REPO_ARG,
      id: PR_ID,
      path: z.string().describe("File path the comment refers to, as it appears in the diff"),
      line: z.coerce.number().int().positive().describe("Line number in the NEW file — must be an ADDED ('+') line in the diff"),
      severity: z.enum([...fmt.SEVERITIES]).describe("blocker = must stop the merge; major; minor; nit"),
      category: z.enum([...fmt.CATEGORIES]).describe("What kind of issue this is"),
      title: z.string().describe("One-line summary of the issue"),
      body: z.string().describe("What the problem is and why it matters (markdown)"),
      fix: z.string().describe("The concrete fix — what to change. Required: a finding without a fix is not actionable."),
      source_commit: z.string().optional().describe("The PR's source_commit (from start_review). Recommended."),
    },
    annotations: WRITES,
  },
  async ({ repo, id, path, line, severity, category, title, body, fix, source_commit }) => {
    try {
      const { client, key } = getClient(repo);
      const { s, commit } = await ensureSession(client, key, id, source_commit);

      const check = session.checkAnchor(s, path, line);
      if (!check.ok) {
        const extra = check.nearby?.length
          ? `\nADDED lines in that file you can anchor to (nearest first shown): ${check.nearby.join(", ")}.`
          : check.knownPaths?.length
            ? `\nFiles with added lines in this diff: ${check.knownPaths.slice(0, 40).join(", ")}.`
            : "";
        return fail(
          `❌ Nothing posted — bad inline anchor.\n${check.reason}${extra}\n\n` +
            `Re-check the diff (get_pr_diff / get_pr_file_diff) and use the line number in the NEW file. ` +
            `If the finding is not tied to a single added line, put it in the summary instead of an inline comment.`
        );
      }
      const anchorPath = check.resolvedPath || path;

      const raw = fmt.renderInlineComment({
        severity,
        category,
        title,
        body,
        fix,
        sourceCommit: commit,
        path: anchorPath,
        line,
      });
      const res = await client.postComment(id, { raw, inline: { path: anchorPath, to: line } });
      session.recordPost(s, { path: anchorPath, line, severity, category, title, commentId: res.id });

      const c = session.counts(s);
      return ok(
        "post_inline_comment",
        `✅ Posted ${severity} inline comment ${res.id} on ${anchorPath}:${line} (${category}).\n` +
          `Posted so far this session: ${c.total} (${c.blocker} blocker, ${c.major} major, ${c.minor} minor, ${c.nit} nit).`
      );
    } catch (e) {
      return fail(e.message);
    }
  }
);

server.registerTool(
  "post_summary_comment",
  {
    title: "Post the review summary (required)",
    description:
      "Post the HEIMDALL review summary — this is the deliverable; the review is not complete without it. The body MUST have these sections, in order: '## 📋 Context' (2-3 plain lines on what the PR is for), '## 🚦 Findings' with '### 🛑 Blockers', '### 🟠 Major' and '### 🟡 Minor' sub-sections, '## 🔒 Security' (non-negotiable: issues with fixes, or 'No security concerns.'), '## ⚡ Performance', and '## ✅ Verdict' starting with **APPROVE** or **REJECT** plus 2-3 lines of reason. On a re-review, a finding from the previous review that is now fixed goes ONLY under '### ⚪ Nits' as '- ✅ Resolved — <title> (previous review)'; listing it under Blockers/Major/Minor is refused. The server validates this and refuses to post anything else, appends the review marker itself, and refuses a duplicate review of the same commit. It also checks the PR for merge conflicts with its destination branch: if there are any, the Blockers must include a merge-conflict bullet (the refusal gives the exact text) and the verdict must be REJECT. Call get_review_instructions for the exact template.",
    inputSchema: {
      ...REPO_ARG,
      id: PR_ID,
      source_commit: z.string().describe("The PR's source_commit, from start_review. Used for the review marker and duplicate check."),
      body: z.string().describe("The summary in the mandated format (Context / Findings / Security / Performance / Verdict). Do not add the marker yourself."),
      force: z.boolean().optional().describe("Post even though this commit was already reviewed. Only when the user explicitly asks for a re-review."),
    },
    annotations: WRITES,
  },
  async ({ repo, id, source_commit, body, force }) => {
    try {
      const { client, key } = getClient(repo);

      // The receipt must come from THIS commit's session: a commit-agnostic
      // lookup would let a previous commit's inline comments satisfy the
      // "blockers claimed but none posted" cross-check.
      const s = session.get({ repo: key, prId: id, commit: source_commit });
      const posted = session.counts(s);

      // 1. merge conflicts — checked at the very end of the review, so the answer
      //    reflects the destination branch as it is when the summary is posted.
      //    A failed check does not stop the review; the receipt says so.
      let mergeConflicts = null;
      let conflictCheckError = null;
      try {
        const { values } = await client.getConflicts(id);
        mergeConflicts = {
          destination: s?.pr?.destination?.branch?.name || null,
          paths: values.map((c) => c.path || "(unnamed file)"),
        };
      } catch (e) {
        conflictCheckError = e.message;
      }

      // 2. format gate — a body that does not match the standard, or that leaves
      //    out a merge-conflict blocker, is refused here.
      const result = fmt.validateSummary(body, {
        sourceCommit: source_commit,
        blockersPosted: s ? posted.blocker : null,
        mergeConflicts,
      });
      if (!result.ok) return fail(fmt.formatValidationError(result));

      // 3. server-side idempotency — one review per commit unless forced.
      //    Never cached: another reviewer may have commented since, and a stale
      //    answer here means posting a duplicate review. Paging stops at the
      //    first marker hit, so this stays cheap on comment-heavy PRs.
      const { comment: existingRaw } = await client.findCommentContaining(id, fmt.marker(source_commit));
      const existing = existingRaw ? mapComment(existingRaw) : null;
      if (existing && !force) {
        return fail(
          `❌ Nothing posted — ${key} PR #${id} was already reviewed at commit ${source_commit} ` +
            `(comment ${existing.id}${existing.created_on ? `, ${existing.created_on}` : ""}).\n` +
            `Report that to the user instead of reviewing again. If they explicitly want a re-review of this same commit, ` +
            `call this tool again with force=true.`
        );
      }

      // 4. post the normalised body
      const res = await client.postComment(id, { raw: result.body });

      const conflictLine = conflictCheckError
        ? `Merge conflicts: check FAILED, not verified — ${conflictCheckError}`
        : mergeConflicts.paths.length
          ? `Merge conflicts: ${mergeConflicts.paths.length} file(s), reported as a blocker`
          : "Merge conflicts: none";

      const inlineList = (s?.posted || []).map((p) => `  • ${p.severity} — ${p.path}:${p.line} (${p.category})`).join("\n");
      const receipt = [
        `✅ HEIMDALL review posted on ${key} PR #${id}.`,
        `Verdict: ${result.verdict}`,
        `Summary comment: ${res.id}${existing ? " (re-review, force=true)" : ""}`,
        `Findings in the summary: ${result.counts.blocker} blocker, ${result.counts.major} major, ${result.counts.minor} minor${result.counts.nit ? `, ${result.counts.nit} nit` : ""}${result.counts.resolved ? `, ${result.counts.resolved} resolved from previous review` : ""}`,
        conflictLine,
        `Inline comments posted this session: ${posted.total}`,
        inlineList,
        result.warnings.length ? `\nWarnings:\n${result.warnings.map((w) => `  ! ${w}`).join("\n")}` : "",
        `\nReview complete. Report the verdict and these counts to the user.`,
      ]
        .filter(Boolean)
        .join("\n");
      return { content: [{ type: "text", text: receipt }] };
    } catch (e) {
      return fail(e.message);
    }
  }
);

server.registerTool(
  "update_pr_description",
  {
    title: "Update a pull request's description",
    description:
      "Replace a PR's description with the given markdown. The WHOLE description is overwritten — to edit part of it, read the current one with get_pull_request first and send the full new text. Only open PRs can be updated. The previous description is returned so it can be restored. This is read-then-overwrite with no conflict check: an edit to the description, title or reviewers made on Bitbucket between the read and the write is lost, and is not in the returned previous_description. Needs a token with Pull requests = Write.",
    inputSchema: {
      ...REPO_ARG,
      id: PR_ID,
      description: z.string().describe("The full new description (markdown). Replaces the existing one."),
    },
    annotations: OVERWRITES,
  },
  async ({ repo, id, description }) => {
    try {
      const { client, key } = getClient(repo);
      const current = await client.getPullRequest(id);
      if (current.state !== "OPEN") {
        return fail(`❌ Nothing updated — ${key} PR #${id} is ${current.state}; only open PRs can be updated.`);
      }
      // The current title is sent back unchanged: Bitbucket's PUT can reject a body without one.
      // Reviewers are sent back too, so a PUT that omits them cannot clear the PR's reviewers.
      const reviewers = (current.reviewers || []).map((r) => ({ uuid: r.uuid }));
      const updated = await client.updatePullRequest(id, { title: current.title, description, reviewers });
      return ok("update_pr_description", {
        result: `✅ Description updated on ${key} PR #${id}.`,
        repo: key,
        id: updated.id,
        title: updated.title,
        url: updated.links?.html?.href,
        previous_description: current.description || "",
      });
    } catch (e) {
      return fail(e.message);
    }
  }
);

/* ---------------------------------------------------------------------------
 * Prompts (one-click entry points in clients that support them)
 * ------------------------------------------------------------------------- */

server.registerPrompt(
  "review_pull_request",
  {
    title: "Review a Bitbucket pull request",
    description: "Run a full HEIMDALL review on one PR and post inline + summary comments.",
    argsSchema: {
      pr_id: z.string().describe("Pull request id, e.g. 42"),
      repo: z.string().optional().describe('Repository "workspace/slug" (needed if multiple are configured)'),
    },
  },
  ({ pr_id, repo }) => {
    const repoClause = repo ? `, repo=${repo}` : repos.length === 1 ? `, repo=${repos[0].key}` : ", repo=<the repo>";
    const intro =
      repo || repos.length === 1
        ? `Review pull request #${pr_id} in ${repo || repos[0].key}.`
        : `Review pull request #${pr_id}. First call list_repositories and ask me which repo if it is ambiguous (configured: ${repoList()}).`;
    return {
      messages: [
        {
          role: "user",
          content: { type: "text", text: `${intro}\n\n${reviewProcedure({ prRef: `id=${pr_id}`, repoClause })}` },
        },
      ],
    };
  }
);

server.registerPrompt(
  "review_open_prs",
  {
    title: "Review all open pull requests",
    description: "Find every open PR (optionally in one repo) and review each, skipping ones already reviewed at their current commit.",
    argsSchema: {
      repo: z.string().optional().describe('Limit to one repository "workspace/slug" (omit to sweep all configured repos)'),
    },
  },
  ({ repo }) => {
    const repoClause = repo ? `, repo=${repo}` : ", repo=<that PR's repo>";
    const listCall = repo ? `list_open_pull_requests(repo=${repo})` : `list_open_pull_requests() (each entry carries its "repo")`;
    return {
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Review every open pull request${repo ? ` in ${repo}` : " across all configured repositories"}.

Call ${listCall} for the list. Then run this review for EACH pull request, always passing that PR's repo. start_review will tell you which ones were already reviewed at their current commit — skip those.

${reviewProcedure({ prRef: "id=<pr id>", repoClause })}

When every PR is done, give me a per-repo table: PR id, verdict, and finding counts.`,
          },
        },
      ],
    };
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`HEIMDALL MCP server v${VERSION} running (${repos.length} repo(s): ${repoList()})`);
