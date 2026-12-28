"use strict";

const test = require("node:test");
const assert = require("node:assert");
const session = require("../review-session");
const fx = require("./fixtures");

const beforeEach = () => session.reset();

test("open + get round-trips a session on the exact key", () => {
  beforeEach();
  session.open({ repo: "w/r", prId: 1, commit: "aaa", diff: fx.SIMPLE_DIFF });
  const s = session.get({ repo: "w/r", prId: 1, commit: "aaa" });
  assert.ok(s);
  assert.strictEqual(s.commit, "aaa");
  assert.strictEqual(s.diff, fx.SIMPLE_DIFF);
});

test("get misses on a different commit", () => {
  beforeEach();
  session.open({ repo: "w/r", prId: 1, commit: "aaa", diff: fx.SIMPLE_DIFF });
  assert.strictEqual(session.get({ repo: "w/r", prId: 1, commit: "bbb" }), null);
});

test("get tolerates a numeric vs string prId", () => {
  beforeEach();
  session.open({ repo: "w/r", prId: 7, commit: "aaa", diff: fx.SIMPLE_DIFF });
  assert.ok(session.get({ repo: "w/r", prId: "7", commit: "aaa" }));
});

test("opening a new commit evicts older sessions for the same PR", () => {
  beforeEach();
  session.open({ repo: "w/r", prId: 1, commit: "old", diff: fx.SIMPLE_DIFF });
  session.open({ repo: "w/r", prId: 1, commit: "new", diff: fx.TWO_FILE_DIFF });
  assert.strictEqual(session.get({ repo: "w/r", prId: 1, commit: "old" }), null,
    "the superseded commit's session must be unreachable, not merely stale");
  assert.ok(session.get({ repo: "w/r", prId: 1, commit: "new" }));
});

test("evicting one PR's old commit leaves other PRs alone", () => {
  beforeEach();
  session.open({ repo: "w/r", prId: 1, commit: "aaa", diff: fx.SIMPLE_DIFF });
  session.open({ repo: "w/r", prId: 2, commit: "bbb", diff: fx.SIMPLE_DIFF });
  session.open({ repo: "w/r", prId: 1, commit: "ccc", diff: fx.SIMPLE_DIFF });
  assert.ok(session.get({ repo: "w/r", prId: 2, commit: "bbb" }), "PR 2 must survive PR 1 moving");
});

test("the LRU is bounded", () => {
  beforeEach();
  for (let i = 0; i < session.MAX_SESSIONS + 5; i++) {
    session.open({ repo: "w/r", prId: i, commit: `c${i}`, diff: fx.SIMPLE_DIFF });
  }
  assert.strictEqual(session.get({ repo: "w/r", prId: 0, commit: "c0" }), null, "oldest evicted");
  assert.ok(session.get({ repo: "w/r", prId: session.MAX_SESSIONS + 4, commit: `c${session.MAX_SESSIONS + 4}` }));
});

test("get() refreshes LRU position so an active review is not evicted", () => {
  beforeEach();
  session.open({ repo: "w/r", prId: 0, commit: "c0", diff: fx.SIMPLE_DIFF });
  for (let i = 1; i < session.MAX_SESSIONS; i++) {
    session.open({ repo: "w/r", prId: i, commit: `c${i}`, diff: fx.SIMPLE_DIFF });
    session.get({ repo: "w/r", prId: 0, commit: "c0" }); // keep touching it
  }
  session.open({ repo: "w/r", prId: 999, commit: "c999", diff: fx.SIMPLE_DIFF });
  assert.ok(session.get({ repo: "w/r", prId: 0, commit: "c0" }), "a repeatedly-used session must survive");
});

test("setDiff is a no-op when the diff is unchanged", () => {
  beforeEach();
  const s = session.open({ repo: "w/r", prId: 1, commit: "aaa", diff: fx.SIMPLE_DIFF });
  const firstMap = s.addedLines;
  session.setDiff(s, fx.SIMPLE_DIFF);
  assert.strictEqual(s.addedLines, firstMap, "identical diff must not be re-parsed");
});

test("setDiff re-parses when the diff actually changes", () => {
  beforeEach();
  const s = session.open({ repo: "w/r", prId: 1, commit: "aaa", diff: fx.SIMPLE_DIFF });
  session.setDiff(s, fx.TWO_FILE_DIFF);
  assert.ok(s.addedLines.has("lib/util.js"));
});

// --- checkAnchor -----------------------------------------------------------

test("checkAnchor accepts a real added line", () => {
  beforeEach();
  const s = session.open({ repo: "w/r", prId: 1, commit: "aaa", diff: fx.SIMPLE_DIFF });
  assert.strictEqual(session.checkAnchor(s, "src/app.js", 2).ok, true);
});

test("checkAnchor rejects a context line and suggests nearby added lines", () => {
  beforeEach();
  const s = session.open({ repo: "w/r", prId: 1, commit: "aaa", diff: fx.SIMPLE_DIFF });
  const r = session.checkAnchor(s, "src/app.js", 1);
  assert.strictEqual(r.ok, false);
  assert.deepStrictEqual(r.nearby, [2, 3]);
});

test("checkAnchor nearby is sorted ascending and capped", () => {
  beforeEach();
  const many = [
    "diff --git a/m.js b/m.js",
    "--- a/m.js",
    "+++ b/m.js",
    "@@ -1,1 +1,40 @@",
    ...Array.from({ length: 40 }, (_, i) => `+l${i}`),
  ].join("\n");
  const s = session.open({ repo: "w/r", prId: 1, commit: "aaa", diff: many });
  const r = session.checkAnchor(s, "m.js", 100);
  assert.strictEqual(r.ok, false);
  assert.ok(r.nearby.length <= 8);
  assert.deepStrictEqual(r.nearby, [...r.nearby].sort((a, b) => a - b));
  // 100 is past the end, so the nearest are the last 8 added lines (33..40).
  assert.deepStrictEqual(r.nearby, [33, 34, 35, 36, 37, 38, 39, 40]);
});

test("checkAnchor rejects an unknown path and lists known ones", () => {
  beforeEach();
  const s = session.open({ repo: "w/r", prId: 1, commit: "aaa", diff: fx.SIMPLE_DIFF });
  const r = session.checkAnchor(s, "nope/missing.js", 2);
  assert.strictEqual(r.ok, false);
  assert.deepStrictEqual(r.knownPaths, ["src/app.js"]);
});

test("checkAnchor tolerates a leading a/ or b/ prefix", () => {
  beforeEach();
  const s = session.open({ repo: "w/r", prId: 1, commit: "aaa", diff: fx.SIMPLE_DIFF });
  assert.strictEqual(session.checkAnchor(s, "b/src/app.js", 2).ok, true);
});

test("checkAnchor refuses an ambiguous basename instead of guessing", () => {
  beforeEach();
  const s = session.open({ repo: "w/r", prId: 1, commit: "aaa", diff: fx.AMBIGUOUS_DIFF });
  const r = session.checkAnchor(s, "util.js", 2);
  assert.strictEqual(r.ok, false, "two files named util.js must not silently resolve to one");
  assert.match(r.reason, /ambiguous/i);
});

test("checkAnchor resolves an unambiguous partial path", () => {
  beforeEach();
  const s = session.open({ repo: "w/r", prId: 1, commit: "aaa", diff: fx.TWO_FILE_DIFF });
  const r = session.checkAnchor(s, "util.js", 11);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.resolvedPath, "lib/util.js");
});

test("checkAnchor on an empty diff rejects rather than approving everything", () => {
  beforeEach();
  const s = session.open({ repo: "w/r", prId: 1, commit: "aaa", diff: "" });
  assert.strictEqual(session.checkAnchor(s, "any.js", 1).ok, false);
});

test("checkAnchor with no session reports that it could not verify", () => {
  beforeEach();
  const r = session.checkAnchor(null, "any.js", 1);
  assert.strictEqual(r.unverified, true);
});

// --- receipts --------------------------------------------------------------

test("recordPost + counts tally by severity", () => {
  beforeEach();
  const s = session.open({ repo: "w/r", prId: 1, commit: "aaa", diff: fx.SIMPLE_DIFF });
  session.recordPost(s, { severity: "blocker" });
  session.recordPost(s, { severity: "minor" });
  session.recordPost(s, { severity: "blocker" });
  assert.deepStrictEqual(session.counts(s), { blocker: 2, major: 0, minor: 1, nit: 0, total: 3 });
});

test("counts on a missing session is all zeroes", () => {
  assert.deepStrictEqual(session.counts(null), { blocker: 0, major: 0, minor: 0, nit: 0, total: 0 });
});

// --- page cache ------------------------------------------------------------

test("pagesFor caches the page split across calls", () => {
  beforeEach();
  const s = session.open({ repo: "w/r", prId: 1, commit: "aaa", diff: fx.TWO_FILE_DIFF });
  const first = session.pagesFor(s, 200);
  assert.strictEqual(session.pagesFor(s, 200), first, "same maxChars must reuse the split");
});

test("pagesFor recomputes when maxChars changes", () => {
  beforeEach();
  const s = session.open({ repo: "w/r", prId: 1, commit: "aaa", diff: fx.TWO_FILE_DIFF });
  const small = session.pagesFor(s, 200);
  const big = session.pagesFor(s, 100000);
  assert.notStrictEqual(small, big);
  assert.strictEqual(big.length, 1);
});

test("pagesFor invalidates when the diff changes", () => {
  beforeEach();
  const s = session.open({ repo: "w/r", prId: 1, commit: "aaa", diff: fx.SIMPLE_DIFF });
  const before = session.pagesFor(s, 100000);
  session.setDiff(s, fx.TWO_FILE_DIFF);
  const after = session.pagesFor(s, 100000);
  assert.notStrictEqual(before, after);
  assert.deepStrictEqual(after[0].paths, ["src/app.js", "lib/util.js"]);
});

test("pagesFor on a session with no diff returns []", () => {
  beforeEach();
  const s = session.open({ repo: "w/r", prId: 1, commit: "aaa" });
  assert.deepStrictEqual(session.pagesFor(s, 1000), []);
});
