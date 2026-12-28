"use strict";

// Shared diff fixtures. Kept as real unified-diff text (not hand-built objects)
// so the parsers are exercised the way Bitbucket actually feeds them.

const SIMPLE_DIFF = [
  "diff --git a/src/app.js b/src/app.js",
  "index 1111111..2222222 100644",
  "--- a/src/app.js",
  "+++ b/src/app.js",
  "@@ -1,4 +1,6 @@",
  " const x = 1;",
  "+const added1 = 2;",
  "+const added2 = 3;",
  " const y = 4;",
  "-const removed = 5;",
  " const z = 6;",
].join("\n");

// Two files, so page-splitting and path resolution have something to do.
const TWO_FILE_DIFF = [
  SIMPLE_DIFF,
  "diff --git a/lib/util.js b/lib/util.js",
  "index 3333333..4444444 100644",
  "--- a/lib/util.js",
  "+++ b/lib/util.js",
  "@@ -10,3 +10,4 @@",
  " function helper() {",
  "+  return true;",
  " }",
].join("\n");

// Same basename in two directories — the suffix-matching ambiguity case.
const AMBIGUOUS_DIFF = [
  "diff --git a/src/a/util.js b/src/a/util.js",
  "--- a/src/a/util.js",
  "+++ b/src/a/util.js",
  "@@ -1,1 +1,2 @@",
  " const a = 1;",
  "+const fromA = 2;",
  "diff --git a/src/b/util.js b/src/b/util.js",
  "--- a/src/b/util.js",
  "+++ b/src/b/util.js",
  "@@ -1,1 +1,2 @@",
  " const b = 1;",
  "+const fromB = 2;",
].join("\n");

// A deletion-only file: "+++ /dev/null".
const DELETION_DIFF = [
  "diff --git a/gone.js b/gone.js",
  "deleted file mode 100644",
  "--- a/gone.js",
  "+++ /dev/null",
  "@@ -1,2 +0,0 @@",
  "-const a = 1;",
  "-const b = 2;",
].join("\n");

// Binary patch payload — base64 lines legitimately start with "+".
const BINARY_DIFF = [
  "diff --git a/logo.png b/logo.png",
  "index 5555555..6666666 100644",
  "GIT binary patch",
  "literal 120",
  "+cmZ?wbhEHbRAx|kSQOFWpAg7Ku",
  "+P0jGVQ5xg&NzsAitH0000",
].join("\n");

const VALID_SUMMARY = [
  "## 📋 Context",
  "This pull request adds retry handling to the payment webhook consumer so that",
  "transient gateway failures no longer drop settlement events on the floor.",
  "",
  "## 🚦 Findings",
  "### 🛑 Blockers",
  "- `src/pay.js:42` — **unbounded retry** — a failing gateway spins forever and starves the queue. Cap the attempts.",
  "### 🟠 Major",
  "- None.",
  "### 🟡 Minor",
  "- None.",
  "",
  "## 🔒 Security",
  "- No security concerns: the consumer only reads gateway events already authenticated upstream.",
  "",
  "## ⚡ Performance",
  "- The retry loop holds the DB connection open; release it before sleeping.",
  "",
  "## ✅ Verdict",
  "**REJECT** — the unbounded retry can starve the settlement queue under a sustained",
  "gateway outage, which is a production availability risk that must be fixed first.",
].join("\n");

module.exports = {
  SIMPLE_DIFF,
  TWO_FILE_DIFF,
  AMBIGUOUS_DIFF,
  DELETION_DIFF,
  BINARY_DIFF,
  VALID_SUMMARY,
};
