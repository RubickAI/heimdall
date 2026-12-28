"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { findHotspots } = require("../hotspots");

// One-file diff adding `added` lines (no "+" prefix) to `file`, joined with `eol`.
function diffOf(file, added, eol = "\n") {
  return [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -1,1 +1,${added.length + 1} @@`,
    " class S {",
    ...added.map((l) => `+${l}`),
    "",
  ].join(eol);
}

function rules(hotspots) {
  return hotspots.map((h) => `${h.rule}@${h.path}:${h.line}`);
}

// An unlocked cron followed by a locked one in the same hunk.
const TWO_CRONS = [
  "  @Cron(CronExpression.EVERY_MINUTE)",
  "  async heavy() {",
  "    await this.work();",
  "  }",
  "",
  "  @Cron(CronExpression.EVERY_HOUR)",
  "  async other() {",
  '    await this.locks.acquireLock("k");',
  "  }",
];

test("cron-no-lock: the method ends at its closing brace with CRLF line endings", () => {
  assert.deepStrictEqual(rules(findHotspots(diffOf("s.ts", TWO_CRONS, "\r\n"))), ["cron-no-lock@s.ts:2"]);
});

test("cron-no-lock: the method ends at a closing brace with trailing whitespace", () => {
  const lines = TWO_CRONS.map((l, i) => (i === 3 ? `${l}   ` : l));
  assert.deepStrictEqual(rules(findHotspots(diffOf("s.ts", lines))), ["cron-no-lock@s.ts:2"]);
});

test("a commented-out cron or Promise.all is not a hotspot", () => {
  const d = diffOf("s.ts", [
    "  // @Cron(CronExpression.EVERY_5_MINUTES)",
    "  /* @Interval(1000) */",
    "  @Cron(CronExpression.EVERY_HOUR)",
    "  async run() {",
    '    await this.locks.acquireLock("k");',
    "    // await Promise.all(items.map(work));",
    "  }",
  ]);
  assert.deepStrictEqual(findHotspots(d), []);
});

test("only source files are scanned", () => {
  const expr = ["{ $match: {", "  $expr: { $gt: [1, 0] } } }"];
  assert.deepStrictEqual(findHotspots(diffOf("docs/x.md", expr)), []);
  assert.deepStrictEqual(findHotspots(diffOf("facts/x.json", expr)), []);
  assert.deepStrictEqual(rules(findHotspots(diffOf("src/x.ts", expr))), ["expr-filter@src/x.ts:3"]);
});

test("an added line starting with '++ ' does not hide a cron later in the hunk", () => {
  const d = diffOf("s.ts", ["++ counter;", "  @Cron(CronExpression.EVERY_MINUTE)", "  async run() {", "  }"]);
  assert.deepStrictEqual(rules(findHotspots(d)), ["cron-no-lock@s.ts:3"]);
});

/*
 * facts/<slug>.json is read from the repo's facts/ directory, so these tests write a
 * throwaway file there under a slug no real repo uses, and remove it afterwards.
 */
const SLUG = "zz-hotspots-test";
const FACTS_FILE = path.join(__dirname, "..", "facts", `${SLUG}.json`);
const AGG = diffOf("s.ts", ["    const rows = await this.svc.aggregateOnEvents([{ $match: { a: 1 } }]);"]);

function writeFacts(text, mtimeOffsetMs) {
  fs.mkdirSync(path.dirname(FACTS_FILE), { recursive: true });
  fs.writeFileSync(FACTS_FILE, text);
  // A distinct mtime per write, so a rewrite within the same millisecond is still seen.
  const t = new Date(Date.now() + mtimeOffsetMs);
  fs.utimesSync(FACTS_FILE, t, t);
}

test("a malformed facts JSON is ignored instead of failing the scan, and re-read once fixed", (t) => {
  const errors = [];
  t.mock.method(console, "error", (msg) => errors.push(msg));
  try {
    writeFacts('{"largeAggregateCalls":{"aggregateOnEvents":"events"},}', 0);
    assert.deepStrictEqual(findHotspots(AGG, SLUG), []);
    assert.match(errors.join("\n"), /ignoring .*zz-hotspots-test\.json/);

    writeFacts('{"largeAggregateCalls":{"aggregateOnEvents":"events"}}', 5000);
    assert.deepStrictEqual(rules(findHotspots(AGG, SLUG)), ["large-query-no-timeout@s.ts:2"]);
  } finally {
    fs.rmSync(FACTS_FILE, { force: true });
  }
});

test("facts JSON changed while the server runs is picked up without a restart", () => {
  try {
    writeFacts('{"largeAggregateCalls":{}}', 0);
    assert.deepStrictEqual(findHotspots(AGG, SLUG), []);

    writeFacts('{"largeAggregateCalls":{"aggregateOnEvents":"events"}}', 5000);
    assert.deepStrictEqual(rules(findHotspots(AGG, SLUG)), ["large-query-no-timeout@s.ts:2"]);

    fs.rmSync(FACTS_FILE);
    assert.deepStrictEqual(findHotspots(AGG, SLUG), []);
  } finally {
    fs.rmSync(FACTS_FILE, { force: true });
  }
});
