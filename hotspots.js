"use strict";

/*
 * Hotspots — added lines that match common causes of production slowdowns
 * (crons running on every instance, full scans of large collections, queries
 * with no time limit). start_review lists them so the reviewer has to look at each one.
 *
 * They are prompts, not findings: a regex over the diff cannot see the rest of the
 * method or the data, so each one is confirmed or dismissed by the reviewer.
 */

const fs = require("fs");
const path = require("path");
const { parseHunks } = require("./diff");

// NestJS schedule decorators only: a bare setInterval is usually an in-request heartbeat.
const CRON_RE = /@Cron\(|@Interval\(/;
const LOCK_RE = /acquireLock|redlock|\.acquire\(|\.lock\(/i;
const PROMISE_ALL_RE = /\bPromise\.all(Settled)?\(/;
const EXPR_RE = /\$expr\b/;
const MATCH_RE = /\$match\b/;
// How far above an `$expr` line to look for the `$match` it belongs to.
const MATCH_LOOKBACK = 4;

// facts/<slug>.json, re-read when its mtime changes (it is refreshed while the server
// runs); null when the repo has none or the file is not valid JSON.
const FACTS = new Map(); // slug -> { mtimeMs, facts }

function loadRepoFacts(repoSlug) {
  if (!repoSlug) return null;
  const file = path.join(__dirname, "facts", `${repoSlug}.json`);
  const mtimeMs = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? null;
  const cached = FACTS.get(repoSlug);
  if (cached && cached.mtimeMs === mtimeMs) return cached.facts;
  let facts = null;
  if (mtimeMs !== null) {
    try {
      facts = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (e) {
      // A bad hand edit must not block every review of the repo: skip the facts-based scan.
      console.error(`[heimdall] ignoring ${file}: ${e.message}`);
    }
  }
  FACTS.set(repoSlug, { mtimeMs, facts });
  return facts;
}

// Lines of a hunk from index `start` to the end of the method that starts there: the
// first later line that is just "}" at the decorator's indentation, else the hunk end.
function methodSpan(lines, start) {
  const indent = lines[start].text.match(/^\s*/)[0];
  for (let i = start + 1; i < lines.length; i++) {
    // trimEnd: a CRLF diff or trailing whitespace on the "}" line must still end the method.
    if (lines[i].kind !== "-" && lines[i].text.trimEnd() === `${indent}}`) return lines.slice(start, i + 1);
  }
  return lines.slice(start);
}

// Lines of a hunk from index `start` until the call opened on that line closes its parens,
// plus a chain continued on the next lines (e.g. `.option({ maxTimeMS })`).
function callSpan(lines, start, callIndex) {
  let depth = 0;
  for (let i = start; i < lines.length; i++) {
    if (lines[i].kind === "-") continue;
    const text = i === start ? lines[i].text.slice(callIndex) : lines[i].text;
    for (const ch of text) {
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
    }
    if (depth <= 0) {
      let end = i + 1;
      while (end < lines.length && (lines[end].kind === "-" || lines[end].text.trim().startsWith("."))) end++;
      return lines.slice(start, end);
    }
  }
  return lines.slice(start);
}

function spanHas(span, re) {
  return span.some((l) => l.kind !== "-" && re.test(l.text));
}

function scanCron(hunk, i, out) {
  const span = methodSpan(hunk.lines, i);
  if (!spanHas(span, LOCK_RE)) {
    out.push({
      rule: "cron-no-lock",
      path: hunk.path,
      line: hunk.lines[i].line,
      note:
        "Scheduled job with no distributed lock seen in this method in the diff. It runs on every instance — " +
        "confirm it takes a distributed lock or is safe to run everywhere at once. " +
        "The scan only recognises direct lock calls (acquireLock, redlock, .acquire(, .lock(): a lock taken " +
        "through a wrapper helper is not seen, so check the helpers the method calls before raising it. " +
        "If the PR did not add this job, a missing lock is pre-existing: note it, don't raise a finding.",
    });
  }
  for (const l of span) {
    if (l.kind === "+" && !isComment(l.text) && PROMISE_ALL_RE.test(l.text)) {
      out.push({
        rule: "cron-fan-out",
        path: hunk.path,
        line: l.line,
        note:
          "Promise.all inside a scheduled job. If each item runs heavy DB work, run them one at a time " +
          "with a try/catch per item instead.",
      });
    }
  }
}

function scanLargeAggregate(hunk, i, calls, out) {
  const text = hunk.lines[i].text;
  for (const [call, collection] of Object.entries(calls)) {
    const at = text.indexOf(call);
    if (at === -1) continue;
    // The method definition itself (`async aggregateOnEvents(`), not a call.
    if (/\basync\s+$/.test(text.slice(0, at))) continue;
    // A wrapper passing its caller's `options` through is not where the limit is decided.
    // Not `$options` — that is a regex flag inside the pipeline.
    if (!spanHas(callSpan(hunk.lines, i, at), /maxTimeMS|(?<!\$)\boptions\b/)) {
      out.push({
        rule: "large-query-no-timeout",
        path: hunk.path,
        line: hunk.lines[i].line,
        note:
          `Aggregation on \`${collection}\` (a large collection) with no maxTimeMS in the call. If its leading $match ` +
          "is a selective indexed equality (_id, an indexed foreign key, ...) dismiss it or at most minor; otherwise it needs maxTimeMS.",
      });
    }
    return; // one hotspot per line is enough
  }
}

function scanExpr(hunk, i, out) {
  const from = Math.max(0, i - MATCH_LOOKBACK);
  const before = hunk.lines.slice(from, i + 1);
  if (!spanHas(before, MATCH_RE)) return;
  out.push({
    rule: "expr-filter",
    path: hunk.path,
    line: hunk.lines[i].line,
    note:
      "$expr in a $match: if it computes over the document ($objectToArray, $filter, $size, $map) it cannot use an " +
      "index. On a large collection the $match then needs an indexed condition too (a time window on an indexed " +
      "date, a tenant id, a foreign key) or it scans every document — $limit does not help.",
  });
}

// Only source files: docs, JSON and fixtures mention $match/@Cron without running them.
const SOURCE_RE = /\.(ts|js|mjs|cjs)$/;

// A commented-out line (`// @Cron(...)`, ` * $expr ...`) runs nothing.
function isComment(text) {
  const t = text.trim();
  return t.startsWith("//") || t.startsWith("/*") || t.startsWith("*");
}

// Scan a unified diff. repoSlug selects facts/<slug>.json for the large-collection calls.
function findHotspots(diff, repoSlug) {
  const calls = loadRepoFacts(repoSlug)?.largeAggregateCalls || {};
  const out = [];
  for (const hunk of parseHunks(diff)) {
    if (!SOURCE_RE.test(hunk.path)) continue;
    hunk.lines.forEach((l, i) => {
      if (l.kind !== "+" || isComment(l.text)) return;
      if (CRON_RE.test(l.text)) scanCron(hunk, i, out);
      scanLargeAggregate(hunk, i, calls, out);
      if (EXPR_RE.test(l.text)) scanExpr(hunk, i, out);
    });
  }
  // A cron whose method end is outside the hunk spans into the next cron's method,
  // so the same line can be reported twice.
  const seen = new Set();
  return out.filter((h) => {
    const key = `${h.rule}:${h.path}:${h.line}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// The start_review section.
function formatHotspots(hotspots) {
  if (!hotspots.length) {
    return "No added line matched the scan (crons, large-collection aggregations, $expr filters). That is not a clean bill — review the diff in full.";
  }
  return [
    `${hotspots.length} added line(s) match patterns that commonly cause production slowdowns. These are prompts, not findings:`,
    "check each one against the code and the repo facts, post a finding for every real one, and name the ones you",
    "dismissed, with the reason, in the summary's Performance section.",
    "",
    ...hotspots.map((h) => `- \`${h.path}:${h.line}\` **${h.rule}** — ${h.note}`),
  ].join("\n");
}

module.exports = { findHotspots, formatHotspots };
