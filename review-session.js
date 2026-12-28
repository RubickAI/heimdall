"use strict";

/*
 * Per-PR review state, held in the MCP server process.
 *
 * Three jobs:
 *   1. Cache the diff, its added-line map and its page split, so a paged review
 *      does not re-download and re-parse the same bytes on every call.
 *   2. Remember what was posted this session, so post_summary_comment can report
 *      a receipt and cross-check "summary claims blockers but posted none".
 *   3. Guarantee freshness. A PR is a moving target: the author can push while a
 *      review is in flight. The cache key therefore ALWAYS includes the source
 *      commit, and opening a session for a new commit evicts the PR's older
 *      sessions so a superseded diff is unreachable rather than merely stale.
 *      Callers must never serve diff bytes from a commit-agnostic lookup.
 *
 * Bounded LRU — a long-lived stdio server must not grow without limit.
 */

const { parseAddedLines, chunkDiff } = require("./diff");

const MAX_SESSIONS = 24;
const MAX_NEARBY = 8;
const sessions = new Map(); // key -> session (Map preserves insertion order = LRU)

const keyOf = (repo, prId, commit) => `${repo}|${prId}|${commit}`;

function touch(key, session) {
  sessions.delete(key);
  sessions.set(key, session);
  while (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
  return session;
}

// The PR moved: drop every session for this PR that is not at `keepCommit`.
// Without this a superseded diff lingers in the LRU and a commit-agnostic
// lookup could still reach it.
function evictOtherCommits(repo, prId, keepCommit) {
  for (const [k, s] of sessions) {
    if (s.repo === repo && String(s.prId) === String(prId) && s.commit !== keepCommit) {
      sessions.delete(k);
    }
  }
}

// Open (or refresh) the session for a PR at a commit. `diff` is optional; when
// given, its added-line map and page split are computed once and cached.
function open({ repo, prId, commit, diff, pr }) {
  const key = keyOf(repo, prId, commit);
  const existing = sessions.get(key);
  const session =
    existing || {
      repo,
      prId,
      commit,
      pr: null,
      diff: null,
      addedLines: null,
      pages: null,
      pageMaxChars: null,
      diffBytes: 0,
      posted: [], // { path, line, severity, category, commentId }
      startedAt: new Date().toISOString(),
    };
  if (pr) session.pr = pr;
  if (diff != null) setDiff(session, diff);
  evictOtherCommits(repo, prId, commit);
  return touch(key, session);
}

function setDiff(session, diff) {
  // The paged review path calls this once per page with the same string.
  // Re-parsing it would be a full pass over the whole diff for nothing.
  if (session.diff === diff) return session;
  session.diff = diff;
  session.diffBytes = Buffer.byteLength(diff, "utf8");
  session.addedLines = parseAddedLines(diff);
  session.pages = null; // computed lazily by pagesFor()
  session.pageMaxChars = null;
  return session;
}

// Page split, computed once per (diff, maxChars). start_review needs only the
// count; get_pr_diff needs the text — both are served from here.
function pagesFor(session, maxChars) {
  if (!session || session.diff == null) return [];
  if (session.pages && session.pageMaxChars === maxChars) return session.pages;
  session.pages = chunkDiff(session.diff, maxChars);
  session.pageMaxChars = maxChars;
  return session.pages;
}

function get({ repo, prId, commit }) {
  const key = keyOf(repo, prId, commit);
  const session = sessions.get(key);
  return session ? touch(key, session) : null;
}

/*
 * Most recent session for this PR REGARDLESS OF COMMIT.
 *
 * Only safe for the posted-findings receipt (what this process posted, which is
 * commit-agnostic by nature). Never use it to serve or validate diff content —
 * it can return a session for a commit the PR has already moved past. Use
 * get({ repo, prId, commit }) for anything that touches the diff.
 */
function latestReceiptForPr({ repo, prId }) {
  let foundKey = null;
  let found = null;
  for (const [k, s] of sessions) {
    if (s.repo === repo && String(s.prId) === String(prId)) {
      foundKey = k;
      found = s;
    }
  }
  return found ? touch(foundKey, found) : null;
}

function recordPost(session, entry) {
  if (session) session.posted.push(entry);
  return session;
}

function counts(session) {
  const out = { blocker: 0, major: 0, minor: 0, nit: 0, total: 0 };
  for (const p of (session && session.posted) || []) {
    if (out[p.severity] != null) out[p.severity] += 1;
    out.total += 1;
  }
  return out;
}

// Resolve a model-supplied path against the diff's real paths.
// Returns { path, set } | { ambiguous: [paths] } | null.
function resolvePath(added, path) {
  const exact = added.get(path);
  if (exact) return { path, set: exact };

  // Tolerate a leading "a/" or "b/" or a partial path from the model.
  const norm = String(path).replace(/^[ab]\//, "");
  const direct = added.get(norm);
  if (direct) return { path: norm, set: direct };

  const matches = [];
  for (const [p, s] of added) {
    if (p.endsWith(`/${norm}`) || norm.endsWith(`/${p}`)) matches.push([p, s]);
  }
  if (matches.length === 1) return { path: matches[0][0], set: matches[0][1] };
  if (matches.length > 1) return { ambiguous: matches.map(([p]) => p) };
  return null;
}

// The MAX_NEARBY added lines closest to `line`, ascending. Single pass, no
// intermediate arrays — this runs on every rejected anchor.
function nearestAdded(set, line) {
  const best = []; // sorted by distance, length <= MAX_NEARBY
  for (const l of set) {
    const d = Math.abs(l - line);
    if (best.length === MAX_NEARBY && d >= best[best.length - 1].d) continue;
    let i = best.length;
    while (i > 0 && best[i - 1].d > d) i--;
    best.splice(i, 0, { l, d });
    if (best.length > MAX_NEARBY) best.pop();
  }
  return best.map((x) => x.l).sort((a, b) => a - b);
}

/*
 * Is `line` an added line for `path` in this diff?
 * Returns { ok } or { ok:false, reason, knownPaths?, nearby? } so the caller can
 * hand the model something actionable instead of a Bitbucket 400.
 */
function checkAnchor(session, path, line) {
  if (!session || !session.addedLines) {
    return { ok: true, unverified: true, reason: "No cached diff for this commit — anchor could not be verified." };
  }

  const added = session.addedLines;
  const hit = resolvePath(added, path);

  if (hit && hit.ambiguous) {
    return {
      ok: false,
      reason: `"${path}" is ambiguous — it matches ${hit.ambiguous.length} changed files: ${hit.ambiguous.join(", ")}. Use the full path as it appears in the diff.`,
      knownPaths: hit.ambiguous,
      resolvedPath: null,
    };
  }
  if (!hit) {
    const knownPaths = [];
    for (const [p, s] of added) if (s.size) knownPaths.push(p);
    return {
      ok: false,
      reason: `"${path}" is not a file changed in this diff.`,
      knownPaths,
      resolvedPath: null,
    };
  }

  const { path: resolved, set } = hit;
  if (set.has(line)) return { ok: true, resolvedPath: resolved };

  return {
    ok: false,
    reason: set.size
      ? `Line ${line} of "${resolved}" is not an ADDED line in this diff (Bitbucket would misplace the comment).`
      : `"${resolved}" has no added lines in this diff (deletion-only or binary change).`,
    nearby: nearestAdded(set, line),
    resolvedPath: resolved,
  };
}

function reset() {
  sessions.clear();
}

module.exports = {
  open,
  get,
  latestReceiptForPr,
  setDiff,
  pagesFor,
  recordPost,
  counts,
  checkAnchor,
  reset,
  MAX_SESSIONS,
};
