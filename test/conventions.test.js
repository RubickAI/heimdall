"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { loadFacts, loadConventions } = require("../conventions");

// A throwaway facts/<slug>.md under a slug no real repo uses, removed afterwards.
const SLUG = "zz-conventions-test";
const FACTS_FILE = path.join(__dirname, "..", "facts", `${SLUG}.md`);

function writeFacts(text, mtimeOffsetMs) {
  fs.mkdirSync(path.dirname(FACTS_FILE), { recursive: true });
  fs.writeFileSync(FACTS_FILE, text);
  const t = new Date(Date.now() + mtimeOffsetMs);
  fs.utimesSync(FACTS_FILE, t, t);
}

test("a facts file refreshed while the server runs is served without a restart", () => {
  try {
    writeFacts("Snapshot date: 2025-01-01", 0);
    assert.strictEqual(loadFacts(SLUG), "Snapshot date: 2025-01-01");

    writeFacts("Snapshot date: 2025-01-08", 5000);
    assert.strictEqual(loadFacts(SLUG), "Snapshot date: 2025-01-08");
    assert.ok(loadConventions(SLUG).endsWith("Snapshot date: 2025-01-08"));

    fs.rmSync(FACTS_FILE);
    assert.strictEqual(loadFacts(SLUG), "");
  } finally {
    fs.rmSync(FACTS_FILE, { force: true });
  }
});
