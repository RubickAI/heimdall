"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fmt = require("../review-format");
const fx = require("./fixtures");

const COMMIT = "abc123";

test("a well-formed summary validates", () => {
  const r = fmt.validateSummary(fx.VALID_SUMMARY, { sourceCommit: COMMIT });
  assert.strictEqual(r.ok, true, r.errors.join("; "));
  assert.strictEqual(r.verdict, "REJECT");
  assert.strictEqual(r.counts.blocker, 1);
});

test("the normalised body carries canonical headings and the marker", () => {
  const r = fmt.validateSummary(fx.VALID_SUMMARY, { sourceCommit: COMMIT });
  assert.ok(r.body.startsWith(fmt.TITLE));
  assert.ok(r.body.includes(fmt.H2.context));
  assert.ok(r.body.includes(fmt.H2.findings));
  assert.ok(r.body.includes(fmt.H2.security));
  assert.ok(r.body.includes(fmt.H2.performance));
  assert.ok(r.body.includes(fmt.H2.verdict));
  assert.ok(r.body.includes(fmt.marker(COMMIT)));
});

test("normalisation is idempotent — re-validating the output is stable", () => {
  const once = fmt.validateSummary(fx.VALID_SUMMARY, { sourceCommit: COMMIT });
  const twice = fmt.validateSummary(once.body, { sourceCommit: COMMIT });
  assert.strictEqual(twice.ok, true, twice.errors.join("; "));
  assert.strictEqual(twice.body, once.body, "validate(render(x)) must be a fixed point");
});

test("plain headings without emoji are normalised, not rejected", () => {
  const plain = fx.VALID_SUMMARY
    .replace("## 📋 Context", "## Context")
    .replace("## 🚦 Findings", "## Findings")
    .replace("### 🛑 Blockers", "### Blockers")
    .replace("### 🟠 Major", "### Major")
    .replace("### 🟡 Minor", "### Minor")
    .replace("## 🔒 Security", "## Security")
    .replace("## ⚡ Performance", "## Performance")
    .replace("## ✅ Verdict", "## Verdict");
  const r = fmt.validateSummary(plain, { sourceCommit: COMMIT });
  assert.strictEqual(r.ok, true, r.errors.join("; "));
  assert.ok(r.body.includes("## 📋 Context"));
  assert.ok(r.body.includes(fmt.H2.security));
});

test("an empty body is rejected", () => {
  const r = fmt.validateSummary("", { sourceCommit: COMMIT });
  assert.strictEqual(r.ok, false);
});

test("a missing section is rejected by name", () => {
  const noPerf = fx.VALID_SUMMARY.replace(/## ⚡ Performance[\s\S]*?\n\n/, "");
  const r = fmt.validateSummary(noPerf, { sourceCommit: COMMIT });
  assert.strictEqual(r.ok, false);
  assert.ok(r.errors.some((e) => /Performance/.test(e)), r.errors.join("; "));
});

test("a missing Blockers sub-section is rejected", () => {
  const noBlockers = fx.VALID_SUMMARY.replace(/### 🛑 Blockers\n.*\n/, "");
  const r = fmt.validateSummary(noBlockers, { sourceCommit: COMMIT });
  assert.strictEqual(r.ok, false);
  assert.ok(r.errors.some((e) => /Blockers/.test(e)), r.errors.join("; "));
});

test("a thin Context is rejected", () => {
  const thin = fx.VALID_SUMMARY.replace(
    /## 📋 Context\n[\s\S]*?\n\n/,
    "## 📋 Context\nAdds retry.\n\n"
  );
  const r = fmt.validateSummary(thin, { sourceCommit: COMMIT });
  assert.strictEqual(r.ok, false);
  assert.ok(r.errors.some((e) => /too thin/.test(e)), r.errors.join("; "));
});

test("leftover template text is rejected", () => {
  const tpl = fmt.validateSummary(fmt.SUMMARY_TEMPLATE, { sourceCommit: COMMIT });
  assert.strictEqual(tpl.ok, false);
  assert.ok(tpl.errors.some((e) => /placeholder/.test(e)), tpl.errors.join("; "));
});

test("a non-binary verdict is rejected", () => {
  const legacy = fx.VALID_SUMMARY.replace(/\*\*REJECT\*\*/, "**APPROVE_WITH_COMMENTS**");
  const r = fmt.validateSummary(legacy, { sourceCommit: COMMIT });
  assert.strictEqual(r.ok, false);
});

test("a too-short verdict reason is rejected", () => {
  const short = fx.VALID_SUMMARY.replace(
    /\*\*REJECT\*\* —[\s\S]*$/,
    "**REJECT** — bad code."
  );
  const r = fmt.validateSummary(short, { sourceCommit: COMMIT });
  assert.strictEqual(r.ok, false);
  assert.ok(r.errors.some((e) => /reason/.test(e)), r.errors.join("; "));
});

test("APPROVE with a blocker listed is a contradiction", () => {
  const contradiction = fx.VALID_SUMMARY.replace(
    /\*\*REJECT\*\* —/,
    "**APPROVE** —"
  );
  const r = fmt.validateSummary(contradiction, { sourceCommit: COMMIT });
  assert.strictEqual(r.ok, false);
  assert.ok(r.errors.some((e) => /Contradiction/.test(e)), r.errors.join("; "));
});

test("blockers in the summary with none posted inline warns but passes", () => {
  const r = fmt.validateSummary(fx.VALID_SUMMARY, { sourceCommit: COMMIT, blockersPosted: 0 });
  assert.strictEqual(r.ok, true);
  assert.ok(r.warnings.some((w) => /inline comment/.test(w)), r.warnings.join("; "));
});

test("findExistingReview matches only the same commit", () => {
  const comments = [{ raw: `looks good ${fmt.marker("aaa")}` }];
  assert.ok(fmt.findExistingReview(comments, "aaa"));
  assert.strictEqual(fmt.findExistingReview(comments, "bbb"), null);
});

test("findExistingReview tolerates an empty list", () => {
  assert.strictEqual(fmt.findExistingReview([], "aaa"), null);
  assert.strictEqual(fmt.findExistingReview(null, "aaa"), null);
});

test("renderSummary output passes validateSummary", () => {
  const body = fmt.renderSummary({
    context:
      "This pull request adds retry handling to the payment webhook consumer so transient gateway failures do not drop events.",
    findings: [
      {
        file: "src/pay.js",
        line: 42,
        severity: "blocker",
        category: "reliability",
        title: "unbounded retry",
        body: "A failing gateway spins forever and starves the queue.",
        fix: "Cap the attempts.",
      },
    ],
    performance: ["Release the DB connection before sleeping."],
    verdictReason:
      "the unbounded retry can starve the settlement queue under a sustained gateway outage, which must be fixed first",
    sourceCommit: COMMIT,
  });
  const r = fmt.validateSummary(body, { sourceCommit: COMMIT });
  assert.strictEqual(r.ok, true, r.errors.join("; "));
  assert.strictEqual(r.verdict, "REJECT", "a blocker must force REJECT");
});

test("renderSummary with no findings approves", () => {
  const body = fmt.renderSummary({
    context: "This pull request bumps the logging library to pick up a patch release with no behaviour change at all.",
    findings: [],
    performance: [],
    verdictReason: "a dependency patch bump with no behavioural change and no findings across the whole diff review",
    sourceCommit: COMMIT,
  });
  const r = fmt.validateSummary(body, { sourceCommit: COMMIT });
  assert.strictEqual(r.ok, true, r.errors.join("; "));
  assert.strictEqual(r.verdict, "APPROVE");
});

test("renderInlineComment carries severity, category and the finding marker", () => {
  const raw = fmt.renderInlineComment({
    severity: "blocker",
    category: "security",
    title: "SQL injection",
    body: "User input is interpolated.",
    fix: "Parameterise.",
    sourceCommit: COMMIT,
    path: "src/db.js",
    line: 10,
  });
  assert.ok(raw.includes("BLOCKER"));
  assert.ok(raw.includes("security"));
  assert.ok(raw.includes("**Fix:** Parameterise."));
  assert.ok(raw.includes(fmt.findingMarker(COMMIT, "src/db.js", 10)));
});

test("both renderers emit the identical section skeleton", () => {
  // renderSummary (CLI path) and validateSummary->renderNormalised (MCP path)
  // used to be separate implementations. A HEIMDALL comment must look the same
  // whichever produced it.
  const cli = fmt.renderSummary({
    context: "This pull request adds retry handling to the payment webhook consumer for transient gateway failures.",
    findings: [
      { file: "src/pay.js", line: 42, severity: "blocker", title: "unbounded retry", body: "Spins forever.", fix: "Cap it." },
      { file: "src/pay.js", line: 50, severity: "nit", title: "naming", body: "Rename tmp.", fix: "Use retryCount." },
    ],
    performance: ["Release the DB connection before sleeping."],
    verdictReason: "the unbounded retry can starve the settlement queue under a sustained gateway outage and must be fixed",
    sourceCommit: COMMIT,
  });
  const mcp = fmt.validateSummary(cli, { sourceCommit: COMMIT });
  assert.strictEqual(mcp.ok, true, mcp.errors.join("; "));

  const skeleton = (s) => s.split("\n").filter((l) => /^#{2,3}\s/.test(l)).join("|");
  assert.strictEqual(skeleton(mcp.body), skeleton(cli));
  assert.ok(skeleton(cli).includes(fmt.H3.nit), "the nit heading must come from H3, not a literal");
});

test("the nit heading is defined once in H3", () => {
  assert.strictEqual(fmt.H3.nit, "### ⚪ Nits");
});

// --- Security section (non-negotiable) --------------------------------------

test("a summary without the Security section is rejected by name", () => {
  const noSec = fx.VALID_SUMMARY.replace(/## 🔒 Security[\s\S]*?\n\n/, "");
  const r = fmt.validateSummary(noSec, { sourceCommit: COMMIT });
  assert.strictEqual(r.ok, false);
  assert.ok(r.errors.some((e) => /Security/.test(e)), r.errors.join("; "));
});

test("an empty Security section is rejected", () => {
  const empty = fx.VALID_SUMMARY.replace(/(## 🔒 Security\n)[^\n]*\n/, "$1");
  const r = fmt.validateSummary(empty, { sourceCommit: COMMIT });
  assert.strictEqual(r.ok, false);
  assert.ok(r.errors.some((e) => /Security.*empty/.test(e)), r.errors.join("; "));
});

test("Security after Performance is out of order", () => {
  const sec = /## 🔒 Security\n[^\n]*\n\n/.exec(fx.VALID_SUMMARY)[0];
  const swapped = fx.VALID_SUMMARY.replace(sec, "").replace("## ✅ Verdict", `${sec}## ✅ Verdict`);
  const r = fmt.validateSummary(swapped, { sourceCommit: COMMIT });
  assert.strictEqual(r.ok, false);
  assert.ok(r.errors.some((e) => /out of order/.test(e)), r.errors.join("; "));
});

test("the template's Security placeholder is rejected", () => {
  const tpl = fx.VALID_SUMMARY.replace(
    /(## 🔒 Security\n)[^\n]*/,
    '$1- Each security issue with its concrete fix. Write "No security concerns." if there are none.'
  );
  const r = fmt.validateSummary(tpl, { sourceCommit: COMMIT });
  assert.strictEqual(r.ok, false);
});

test("renderSummary renders given security notes and defaults to none", () => {
  const base = {
    context: "This pull request adds an export endpoint for usage reports so admins can download them as CSV files.",
    findings: [],
    verdictReason: "no blocking issues were found in the export endpoint and the change is scoped to a new route only",
    sourceCommit: COMMIT,
  };
  const withNotes = fmt.renderSummary({ ...base, security: ["The route checks orgId before reading reports."] });
  assert.ok(withNotes.includes(`${fmt.H2.security}\n- The route checks orgId`));
  assert.strictEqual(fmt.validateSummary(withNotes, { sourceCommit: COMMIT }).ok, true);
  const without = fmt.renderSummary(base);
  assert.ok(without.includes(`${fmt.H2.security}\nNo security concerns.`));
  assert.strictEqual(fmt.validateSummary(without, { sourceCommit: COMMIT }).ok, true);
});

// --- re-review: resolved findings are nits, not findings ----------------------

const withBucket = (bucketHeading, bullet) =>
  fx.VALID_SUMMARY.replace(`${bucketHeading}\n- None.`, `${bucketHeading}\n${bullet}`);

test("a resolved previous finding under Minor is rejected", () => {
  const body = withBucket("### 🟡 Minor", "- ✅ Resolved — missing orgId filter (previous review)");
  const r = fmt.validateSummary(body, { sourceCommit: COMMIT });
  assert.strictEqual(r.ok, false);
  assert.ok(r.errors.some((e) => /resolved/i.test(e) && /Nits/.test(e)), r.errors.join("; "));
});

test("'(previous fix)' wording under Major is rejected", () => {
  const body = withBucket("### 🟠 Major", "- `src/a.js:3` — **orgId filter** — now scoped correctly (previous fix).");
  const r = fmt.validateSummary(body, { sourceCommit: COMMIT });
  assert.strictEqual(r.ok, false);
});

test("a resolved previous finding under Nits passes and is counted separately", () => {
  const body = fx.VALID_SUMMARY.replace(
    "\n\n## 🔒 Security",
    "\n### ⚪ Nits\n- ✅ Resolved — missing orgId filter (previous review)\n\n## 🔒 Security"
  );
  const r = fmt.validateSummary(body, { sourceCommit: COMMIT });
  assert.strictEqual(r.ok, true, r.errors.join("; "));
  assert.strictEqual(r.counts.resolved, 1);
  assert.strictEqual(r.counts.nit, 0);
  assert.ok(r.body.includes("### ⚪ Nits\n- ✅ Resolved — missing orgId filter (previous review)"));
});

test("ordinary findings with a Fix clause or 'fixed-size' are not mistaken for resolved", () => {
  for (const bullet of [
    "- `src/a.js:3` — **N+1** — one query per item. Fix: use a single $in query.",
    "- `src/b.js:9` — **Fixed-size buffer** — truncates long names. Fix: size it from the input.",
    "- `src/c.js:1` — **regression** — the bug fixed in the last release is back.",
  ]) {
    const r = fmt.validateSummary(withBucket("### 🟡 Minor", bullet), { sourceCommit: COMMIT });
    assert.strictEqual(r.ok, true, `${bullet}: ${r.errors.join("; ")}`);
    assert.strictEqual(r.counts.minor, 1);
  }
});

test("renderSummary puts resolvedPrevious under Nits and still validates", () => {
  const body = fmt.renderSummary({
    context: "This pull request scopes the report export query by organisation, following up on the previous review.",
    findings: [],
    resolvedPrevious: ["missing orgId filter"],
    verdictReason: "the earlier tenant-scoping finding is fixed and nothing new blocks the merge in this follow-up change",
    sourceCommit: COMMIT,
  });
  assert.ok(body.includes(`${fmt.H3.nit}\n- ✅ Resolved — missing orgId filter (previous review)`));
  const r = fmt.validateSummary(body, { sourceCommit: COMMIT });
  assert.strictEqual(r.ok, true, r.errors.join("; "));
  assert.strictEqual(r.counts.resolved, 1);
});

test("previousFindings reads earlier inline comments and the latest earlier summary", () => {
  const inline = (commit, path, line, sev, title) => ({
    raw: fmt.renderInlineComment({ severity: sev, category: "security", title, body: "b", fix: "f", sourceCommit: commit, path, line }),
    inline: { path, to: line },
  });
  const oldSummary = (commit, created_on, blockers, nits = "") => ({
    created_on,
    raw: [
      "## 🛡️ HEIMDALL code review",
      "## 🚦 Findings",
      "### 🛑 Blockers",
      blockers,
      "### 🟠 Major",
      "- `src/x.js:7` — **slow loop** — n+1.",
      "### 🟡 Minor",
      "- None.",
      nits ? `### ⚪ Nits\n${nits}` : "",
      fmt.marker(commit),
    ].join("\n"),
  });
  const comments = [
    inline("old1", "src/a.js", 10, "blocker", "missing orgId filter"),
    inline("old1", "src/n.js", 2, "nit", "naming"),
    inline("cur", "src/z.js", 1, "major", "current commit finding"),
    oldSummary("old0", "2025-01-01T00:00:00Z", "- `src/q.js:1` — **stale** — older round."),
    oldSummary(
      "old1",
      "2025-01-05T00:00:00Z",
      "- `src/a.js:10` — **missing orgId filter** — dup of the inline one.",
      "- ✅ Resolved — something older (previous review)"
    ),
    { raw: fmt.marker("cur") },
  ];
  const list = fmt.previousFindings(comments, "cur");
  const titles = list.map((f) => f.title).sort();
  assert.deepStrictEqual(titles, ["missing orgId filter", "slow loop"]);
  const org = list.find((f) => f.title === "missing orgId filter");
  assert.strictEqual(org.severity, "blocker");
  assert.strictEqual(org.source, "inline");
  assert.strictEqual(org.path, "src/a.js");
  assert.strictEqual(org.line, 10);
  assert.ok(fmt.formatPreviousFindings(list).includes("✅ Resolved"));
  assert.strictEqual(fmt.formatPreviousFindings([]), "");
});
