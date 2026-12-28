"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { parseAddedLines, parseHunks, splitDiffByFile, chunkDiff } = require("../diff");
const fx = require("./fixtures");

test("parseAddedLines maps added line numbers in the new file", () => {
  const added = parseAddedLines(fx.SIMPLE_DIFF);
  assert.deepStrictEqual([...added.keys()], ["src/app.js"]);
  // Hunk starts at new-file line 1: " const x" =1, "+added1"=2, "+added2"=3.
  assert.deepStrictEqual([...added.get("src/app.js")].sort((a, b) => a - b), [2, 3]);
});

test("parseAddedLines does not advance the counter on removed lines", () => {
  const added = parseAddedLines(fx.TWO_FILE_DIFF);
  // lib/util.js hunk starts at 10: " function"=10, "+  return true;"=11.
  assert.deepStrictEqual([...added.get("lib/util.js")], [11]);
});

test("parseAddedLines handles multiple files independently", () => {
  const added = parseAddedLines(fx.TWO_FILE_DIFF);
  assert.deepStrictEqual([...added.keys()].sort(), ["lib/util.js", "src/app.js"]);
});

test("parseAddedLines ignores a deletion-only file (+++ /dev/null)", () => {
  const added = parseAddedLines(fx.DELETION_DIFF);
  assert.strictEqual(added.size, 0);
});

test("parseAddedLines returns an empty map for empty input", () => {
  assert.strictEqual(parseAddedLines("").size, 0);
  assert.strictEqual(parseAddedLines(null).size, 0);
});

test("parseAddedLines does not record binary-patch payload lines", () => {
  const added = parseAddedLines(fx.BINARY_DIFF);
  const forPng = added.get("logo.png");
  assert.ok(!forPng || forPng.size === 0, "base64 '+' lines must not count as added source lines");
});

test("splitDiffByFile splits on 'diff --git' and prefers the b/ path", () => {
  const files = splitDiffByFile(fx.TWO_FILE_DIFF);
  assert.strictEqual(files.length, 2);
  assert.deepStrictEqual(files.map((f) => f.path), ["src/app.js", "lib/util.js"]);
});

test("splitDiffByFile preserves every original line across chunks", () => {
  const files = splitDiffByFile(fx.TWO_FILE_DIFF);
  assert.strictEqual(files.map((f) => f.text).join("\n"), fx.TWO_FILE_DIFF);
});

test("splitDiffByFile returns [] for empty input", () => {
  assert.deepStrictEqual(splitDiffByFile(""), []);
});

test("chunkDiff keeps one page when the diff fits", () => {
  const pages = chunkDiff(fx.TWO_FILE_DIFF, 100000);
  assert.strictEqual(pages.length, 1);
  assert.strictEqual(pages[0].page, 1);
  assert.deepStrictEqual(pages[0].paths, ["src/app.js", "lib/util.js"]);
});

test("chunkDiff splits at file boundaries and numbers pages from 1", () => {
  const pages = chunkDiff(fx.TWO_FILE_DIFF, 200);
  assert.ok(pages.length > 1, "expected the diff to split");
  assert.deepStrictEqual(pages.map((p) => p.page), pages.map((_, i) => i + 1));
  // No file appears in two pages.
  const all = pages.flatMap((p) => p.paths);
  assert.strictEqual(new Set(all).size, all.length);
});

test("chunkDiff never loses a file", () => {
  const pages = chunkDiff(fx.TWO_FILE_DIFF, 200);
  assert.deepStrictEqual(pages.flatMap((p) => p.paths).sort(), ["lib/util.js", "src/app.js"]);
});

test("chunkDiff truncates a single file larger than a whole page", () => {
  const huge = [
    "diff --git a/big.js b/big.js",
    "--- a/big.js",
    "+++ b/big.js",
    "@@ -1,1 +1,500 @@",
    ...Array.from({ length: 500 }, (_, i) => `+line ${i}`),
  ].join("\n");
  const pages = chunkDiff(huge, 500);
  assert.strictEqual(pages.length, 1);
  assert.match(pages[0].text, /truncated/);
});

test("chunkDiff returns [] for an empty diff", () => {
  assert.deepStrictEqual(chunkDiff("", 1000), []);
});

test("an added line whose content starts with '++' is not mistaken for a file header", () => {
  // "++i;" appears in the diff as "+++i;". Treating that as the "+++ b/path"
  // header dropped the line and shifted every line number after it.
  const d = [
    "diff --git a/m.cpp b/m.cpp",
    "--- a/m.cpp",
    "+++ b/m.cpp",
    "@@ -1,1 +1,3 @@",
    " int i = 0;",
    "+++i;",
    "+return i;",
  ].join("\n");
  const added = parseAddedLines(d);
  assert.deepStrictEqual([...added.get("m.cpp")].sort((a, b) => a - b), [2, 3]);
});

// "++ x" added inside a hunk appears as "+++ x", the same prefix as a file header.
// The hunk header's line counts say the hunk is still open, so it is an added line.
const PLUS_PLUS_SPACE_DIFF = [
  "diff --git a/s.ts b/s.ts",
  "--- a/s.ts",
  "+++ b/s.ts",
  "@@ -1,2 +1,5 @@",
  " a",
  "+++ counter;",
  "+b",
  "+c",
  " d",
  "@@ -10,1 +13,2 @@",
  " e",
  "+f",
].join("\n");

test("parseAddedLines: an added line starting with '++ ' stays in its file", () => {
  const added = parseAddedLines(PLUS_PLUS_SPACE_DIFF);
  assert.deepStrictEqual([...added.keys()], ["s.ts"]);
  assert.deepStrictEqual([...added.get("s.ts")], [2, 3, 4, 14]);
});

test("parseHunks: an added line starting with '++ ' stays in its hunk", () => {
  const hunks = parseHunks(PLUS_PLUS_SPACE_DIFF);
  assert.deepStrictEqual(
    hunks.map((h) => [h.path, h.lines.map((l) => `${l.kind}${l.text}`)]),
    [
      ["s.ts", [" a", "+++ counter;", "+b", "+c", " d"]],
      ["s.ts", [" e", "+f"]],
    ]
  );
});

test("parseHunks: a header with counts left out (one line each) closes the hunk", () => {
  const d = [
    "diff --git a/k.ts b/k.ts", "--- a/k.ts", "+++ b/k.ts", "@@ -1 +1 @@", "-old", "+new",
    "diff --git a/m.ts b/m.ts", "--- a/m.ts", "+++ b/m.ts", "@@ -3 +3,2 @@", " c", "+d",
  ].join("\n");
  assert.deepStrictEqual(
    parseHunks(d).map((h) => [h.path, h.lines.map((l) => `${l.kind}${l.line}`)]),
    [
      ["k.ts", ["-null", "+1"]],
      ["m.ts", [" 3", "+4"]],
    ]
  );
});

test("chunkDiff rejects a missing or invalid maxChars", () => {
  assert.throws(() => chunkDiff(fx.TWO_FILE_DIFF), /maxChars/);
  assert.throws(() => chunkDiff(fx.TWO_FILE_DIFF, 0), /maxChars/);
  assert.throws(() => chunkDiff(fx.TWO_FILE_DIFF, -5), /maxChars/);
});

test("no page exceeds maxChars, truncation notice included", () => {
  const huge = [
    "diff --git a/big.js b/big.js",
    "--- a/big.js",
    "+++ b/big.js",
    "@@ -1,1 +1,500 @@",
    ...Array.from({ length: 500 }, (_, i) => `+line ${i}`),
  ].join("\n");
  for (const cap of [300, 500, 1200]) {
    for (const p of chunkDiff(huge, cap)) {
      assert.ok(p.text.length <= cap, `page of ${p.text.length} chars exceeds cap ${cap}`);
    }
  }
});

test("reported page.chars matches the real text length", () => {
  for (const p of chunkDiff(fx.TWO_FILE_DIFF, 200)) {
    assert.strictEqual(p.chars, p.text.length);
  }
});
