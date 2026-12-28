"use strict";

/*
 * HEIMDALL review format — the standard, as code.
 *
 * This module is the single source of truth for what a HEIMDALL review LOOKS
 * like. The MCP server validates every summary through validateSummary() before
 * it reaches Bitbucket, and the standalone CLI renders through renderSummary(),
 * so both paths produce byte-identical structure no matter which LLM (or which
 * MCP client) drove the review.
 *
 * Design rule: reject on STRUCTURE, auto-fix on COSMETICS. A model that writes
 * "## Context" instead of "## 📋 Context" gets normalised, not bounced; a model
 * that omits the Performance section entirely gets a pointed error plus the
 * template so it can retry in one hop.
 */

const SEVERITIES = ["blocker", "major", "minor", "nit"];
const CATEGORIES = [
  "regression",
  "security",
  "performance",
  "cost",
  "correctness",
  "reliability",
  "quality",
  "pattern",
];

const SEVERITY_META = {
  blocker: { icon: "🛑", label: "BLOCKER" },
  major: { icon: "🟠", label: "MAJOR" },
  minor: { icon: "🟡", label: "MINOR" },
  nit: { icon: "⚪", label: "NIT" },
};

// Canonical headings. Everything is normalised to exactly these strings.
const TITLE = "## 🛡️ HEIMDALL code review";
const H2 = {
  context: "## 📋 Context",
  findings: "## 🚦 Findings",
  security: "## 🔒 Security",
  performance: "## ⚡ Performance",
  verdict: "## ✅ Verdict",
};
const H3 = {
  blocker: "### 🛑 Blockers",
  major: "### 🟠 Major",
  minor: "### 🟡 Minor",
  nit: "### ⚪ Nits",
};
// The three that must always be present; nits are optional.
const REQUIRED_BUCKETS = ["blocker", "major", "minor"];

const SECTION_ORDER = ["context", "findings", "security", "performance", "verdict"];
const VERDICTS = ["APPROVE", "REJECT"];

// Minimum substance, so "Verdict: reject" or a one-word Context can't pass.
const MIN_CONTEXT_WORDS = 12;
const MIN_REASON_WORDS = 15;
const MAX_CONTEXT_LINES = 6;

const SUMMARY_TEMPLATE = `## 🛡️ HEIMDALL code review

## 📋 Context
Two to three lines, plain language: what this PR does and why it exists.
Written so a reader who has never seen the code understands the intent.

## 🚦 Findings
### 🛑 Blockers
- \`path/file.js:42\` — **short title** — what breaks, who is affected, and the concrete fix.
### 🟠 Major
- None.
### 🟡 Minor
- None.

## 🔒 Security
- Each security issue with its concrete fix. Write "No security concerns." if there are none.

## ⚡ Performance
- Where to improve, or a concrete suggestion. Write "No performance concerns." if there are none.

## ✅ Verdict
**REJECT** — two to three lines of reason, naming the decisive issue and what would change the call.`;

const RULES = [
  'Sections required, in this order: "## 📋 Context", "## 🚦 Findings", "## 🔒 Security", "## ⚡ Performance", "## ✅ Verdict".',
  '"## 🚦 Findings" must contain all three sub-sections: "### 🛑 Blockers", "### 🟠 Major", "### 🟡 Minor". Write "None." under any that is empty.',
  '"## 🔒 Security" is non-negotiable, like Performance: never empty. Every security finding is at least major, an exploitable one is a blocker, and each names the concrete fix. Write "No security concerns." if there are none.',
  'Re-review: a finding from a previous HEIMDALL review that is now fixed appears ONLY as a one-line nit under "### ⚪ Nits": "- ✅ Resolved — <title> (previous review)". Never re-list a fixed issue under Blockers/Major/Minor. Resolved items do not affect the verdict.',
  `"## 📋 Context" must be 2-3 plain-language lines (at least ${MIN_CONTEXT_WORDS} words) explaining what the PR is for.`,
  `"## ✅ Verdict" must start with **APPROVE** or **REJECT** (binary — nothing else), followed by ${MIN_REASON_WORDS}+ words of reason.`,
  "Any blocker means the verdict is REJECT.",
  'The server checks for merge conflicts when you post. If the PR conflicts with its destination branch, "### 🛑 Blockers" must include a bullet naming the merge conflicts (so the verdict is REJECT).',
  "Do not add the review marker yourself — the server appends it.",
];

// --- markers ---------------------------------------------------------------

function marker(commit) {
  return `<!-- heimdall-review:${commit} -->`;
}

function findingMarker(commit, path, line) {
  return `<!-- heimdall-finding:${commit}:${path}:${line} -->`;
}

// Does any of these comment bodies already carry our marker for this commit?
function findExistingReview(comments, commit) {
  const m = marker(commit);
  return (comments || []).find((c) => typeof c.raw === "string" && c.raw.includes(m)) || null;
}

// --- small helpers ---------------------------------------------------------

const words = (s) => String(s || "").trim().split(/\s+/).filter(Boolean).length;

function stripMarkers(body) {
  return String(body || "").replace(/<!--\s*heimdall-(review|finding):[^>]*-->/g, "").trimEnd();
}

// Content lines that carry meaning (ignore blank lines and html comments).
function meaningfulLines(block) {
  return String(block || "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("<!--"));
}

const NONE_RE = /^[-*+]?\s*(none|n\/a|nothing|no issues)\b[.!]?$/i;

function isNoneLines(lines) {
  if (!lines.length) return true;
  return lines.every((l) => NONE_RE.test(l));
}

function isNone(block) {
  return isNoneLines(meaningfulLines(block));
}

// Takes the already-split lines: every caller has them, and re-splitting the
// same block for isNone and then again for the bullet scan doubled the work
// across all four severity buckets.
function bulletCountLines(lines) {
  if (isNoneLines(lines)) return 0;
  const bullets = lines.filter((l) => /^([-*+]|\d+[.)])\s+/.test(l));
  // A prose paragraph with no bullets still counts as one finding.
  return bullets.length || (lines.length ? 1 : 0);
}

function bulletCount(block) {
  return bulletCountLines(meaningfulLines(block));
}

// Placeholder text copied straight out of the template.
function looksLikeTemplate(block) {
  return /path\/file\.js:42|two to three lines|what breaks, who is affected/i.test(String(block || ""));
}

// --- heading classification ------------------------------------------------

function classifyH2(raw) {
  const t = raw.replace(/[#*_`]/g, "").trim();
  if (/heimdall/i.test(t)) return "title";
  if (/^\W*context\b/i.test(t)) return "context";
  if (/^\W*(findings|issues)\b/i.test(t)) return "findings";
  if (/^\W*security\b/i.test(t)) return "security";
  if (/^\W*performance\b/i.test(t)) return "performance";
  if (/^\W*verdict\b/i.test(t)) return "verdict";
  return null;
}

function classifyH3(raw) {
  const t = raw.replace(/[#*_`]/g, "").trim();
  if (/blocker/i.test(t)) return "blocker";
  if (/^\W*major\b/i.test(t)) return "major";
  if (/^\W*minor\b/i.test(t)) return "minor";
  if (/^\W*nit/i.test(t)) return "nit";
  return null;
}

// --- parse -----------------------------------------------------------------

// Split a body into { sections, extras, order }. Tolerant of extra sections and
// of missing/odd emoji; strict about nothing.
function parseSummary(body) {
  const lines = stripMarkers(body).split("\n");
  const sections = {};
  const extras = [];
  const order = [];

  let current = null; // { key, heading, buf }
  const flush = () => {
    if (!current) return;
    const content = current.buf.join("\n").trim();
    if (current.key === "title" || current.key === "preamble") {
      // dropped — the canonical title is re-added on render
    } else if (current.key) {
      sections[current.key] = content;
      order.push(current.key);
    } else {
      extras.push({ heading: current.heading, content });
    }
    current = null;
  };

  current = { key: "preamble", heading: null, buf: [] };
  for (const line of lines) {
    const m = /^##(?!#)\s*(.*)$/.exec(line);
    if (m) {
      flush();
      const key = classifyH2(m[1]);
      current = { key, heading: m[1].trim(), buf: [] };
      continue;
    }
    if (current) current.buf.push(line);
  }
  flush();

  const findings = parseFindings(sections.findings);
  return { sections, findings, extras, order };
}

// Split the Findings section into its blocker/major/minor/nit buckets.
function parseFindings(block) {
  const out = { blocker: null, major: null, minor: null, nit: null, preamble: "" };
  if (block == null) return out;

  let key = "preamble";
  let buf = [];
  const flush = () => {
    const content = buf.join("\n").trim();
    if (key === "preamble") out.preamble = content;
    else out[key] = content;
    buf = [];
  };

  for (const line of String(block).split("\n")) {
    const m = /^###\s*(.*)$/.exec(line);
    if (m) {
      flush();
      key = classifyH3(m[1]) || "preamble";
      continue;
    }
    buf.push(line);
  }
  flush();
  return out;
}

// Pull APPROVE/REJECT + reason out of the Verdict section.
function parseVerdict(block) {
  const text = String(block || "").trim();
  if (!text) return { word: null, reason: "", legacy: null };

  const legacy = /\b(approve[_ ]with[_ ]comments|blocked?|^pass\b)/i.exec(text);
  const m = /\b(APPROVE|APPROVED|REJECT|REJECTED)\b/i.exec(text);
  if (!m) return { word: null, reason: text, legacy: legacy ? legacy[1] : null };

  const word = /^appro/i.test(m[1]) ? "APPROVE" : "REJECT";
  const reason = text
    .slice(m.index + m[1].length)
    .replace(/^[\s*_`:—–-]+/, "")
    .trim();
  return { word, reason, legacy: legacy ? legacy[1] : null };
}

// --- resolved findings from a previous review ------------------------------

/*
 * A bullet that reports an earlier HEIMDALL finding as fixed. Deliberately
 * narrow: an ordinary finding ends in "Fix: …", and a real regression may say
 * "the previously fixed bug is back" — neither must match.
 *   - "✅ …", "Resolved …", "Fixed …" at the start of the bullet (after any bold/backticks)
 *   - "(previous fix…)" anywhere
 *   - "previously flagged/reported/raised" together with resolved/fixed/addressed
 */
const RESOLVED_LEAD_RE = /^([-*+]|\d+[.)])?\s*[*_`]*\s*(✅|resolved\b(?!-)|fixed\b(?!-))/i;
const RESOLVED_PREV_FIX_RE = /\(\s*previous(ly)?\s+fix/i;
const RESOLVED_PREVIOUSLY_RE = /\bpreviously\s+(flagged|reported|raised)\b[\s\S]*\b(resolved|fixed|addressed)\b|\b(resolved|fixed|addressed)\b[\s\S]*\bpreviously\s+(flagged|reported|raised)\b/i;

function isResolvedLine(line) {
  const l = String(line || "").trim();
  return RESOLVED_LEAD_RE.test(l) || RESOLVED_PREV_FIX_RE.test(l) || RESOLVED_PREVIOUSLY_RE.test(l);
}

// The bullets of a bucket (or the whole paragraph as one, when it has none).
function bucketItems(block) {
  const lines = meaningfulLines(block);
  if (isNoneLines(lines)) return [];
  const bullets = lines.filter((l) => /^([-*+]|\d+[.)])\s+/.test(l));
  return bullets.length ? bullets : [lines.join(" ")];
}

const resolvedCount = (block) => bucketItems(block).filter(isResolvedLine).length;

const resolvedBullet = (title) => `- ✅ Resolved — ${String(title || "").replace(/\s+/g, " ").trim()} (previous review)`;

/*
 * previousFindings(comments, currentCommit)
 *   -> [{ severity, category, title, path, line, commit, source }]
 *
 * What HEIMDALL raised on this PR at an EARLIER commit, read back from its own
 * markers: every inline finding comment, plus the Blockers/Major/Minor bullets
 * of the latest earlier summary (nits are skipped — that is where already
 * resolved items live, so they are not carried forward again). An inline
 * finding and a summary bullet on the same path:line are one finding.
 */
const FINDING_MARKER_RE = /<!--\s*heimdall-finding:([^:>\s]+):(.*):(\d+)\s*-->/;
const REVIEW_MARKER_RE = /<!--\s*heimdall-review:([^>\s]+)\s*-->/;
const INLINE_HEAD_RE = /\*\*(BLOCKER|MAJOR|MINOR|NIT)\*\*\s*·\s*([a-z-]+)(?:\s*—\s*(.+))?/i;
const BULLET_WHERE_RE = /`([^`:]+):(\d+)`/;

function previousFindings(comments, currentCommit) {
  const out = [];
  const seen = new Set();
  const keyOf = (path, line) => (path && line ? `${path}:${line}` : null);

  let latestSummary = null;
  for (const c of comments || []) {
    const raw = typeof c.raw === "string" ? c.raw : "";
    if (!raw.includes("heimdall-")) continue;

    const fm = FINDING_MARKER_RE.exec(raw);
    if (fm && fm[1] !== currentCommit) {
      const head = INLINE_HEAD_RE.exec(raw);
      const severity = head ? head[1].toLowerCase() : "minor";
      if (severity === "nit") continue;
      const path = fm[2];
      const line = Number(fm[3]);
      const k = keyOf(path, line);
      if (k && seen.has(k)) continue;
      if (k) seen.add(k);
      out.push({
        severity,
        category: head ? head[2].toLowerCase() : null,
        title: head && head[3] ? head[3].trim() : "(untitled finding)",
        path,
        line,
        commit: fm[1],
        source: "inline",
      });
      continue;
    }

    const rm = REVIEW_MARKER_RE.exec(raw);
    if (rm && rm[1] !== currentCommit) {
      const at = c.created_on ? Date.parse(c.created_on) : 0;
      if (!latestSummary || at >= latestSummary.at) latestSummary = { at, raw, commit: rm[1] };
    }
  }

  if (latestSummary) {
    const { findings } = parseSummary(latestSummary.raw);
    for (const severity of REQUIRED_BUCKETS) {
      for (const item of bucketItems(findings[severity])) {
        if (isResolvedLine(item) || MERGE_CONFLICT_RE.test(item)) continue;
        const where = BULLET_WHERE_RE.exec(item);
        const k = where ? keyOf(where[1], Number(where[2])) : null;
        if (k && seen.has(k)) continue;
        if (k) seen.add(k);
        const bold = /\*\*([^*]+)\*\*/.exec(item);
        out.push({
          severity,
          category: null,
          title: bold ? bold[1].trim() : item.replace(/^([-*+]|\d+[.)])\s+/, "").slice(0, 160),
          path: where ? where[1] : null,
          line: where ? Number(where[2]) : null,
          commit: latestSummary.commit,
          source: "summary",
        });
      }
    }
  }
  return out;
}

// The block start_review shows the model on a re-review.
function formatPreviousFindings(list) {
  if (!list || !list.length) return "";
  const lines = list.map((f) => {
    const where = f.path ? `\`${f.path}${f.line ? `:${f.line}` : ""}\`` : "(not line-specific)";
    return `- [${f.severity}${f.category ? ` · ${f.category}` : ""}] ${where} — ${f.title} (commit ${String(f.commit).slice(0, 12)}, ${f.source})`;
  });
  return [
    `HEIMDALL already reviewed this PR at an earlier commit and raised ${list.length} finding(s). Check EACH one against`,
    "the current diff (or get_file_at_commit at the current source_commit):",
    `  • FIXED → do NOT re-raise it and post no inline comment. Add exactly one line under "${H3.nit}":`,
    `      ${resolvedBullet("<title>")}`,
    "    Never list a fixed issue under Blockers/Major/Minor (no \"Minor: … (previous fix)\"). It does not affect the verdict.",
    "  • STILL PRESENT → raise it again at its original severity (inline if it sits on an added line).",
    "",
    ...lines,
  ].join("\n");
}

// --- merge conflicts -------------------------------------------------------

const MERGE_CONFLICT_RE = /merge[- ]conflict/i;

// Blocker bullets that report the PR's merge conflicts. Counted the way
// bulletCountLines counts blockers: by bullet, or a bullet-less paragraph as one.
function conflictBulletCount(blockerBlock) {
  const lines = meaningfulLines(blockerBlock);
  if (isNoneLines(lines)) return 0;
  const bullets = lines.filter((l) => /^([-*+]|\d+[.)])\s+/.test(l));
  if (bullets.length) return bullets.filter((l) => MERGE_CONFLICT_RE.test(l)).length;
  return lines.some((l) => MERGE_CONFLICT_RE.test(l)) ? 1 : 0;
}

function conflictWording({ destination, paths }) {
  const dest = destination ? `\`${destination}\`` : "the destination branch";
  const shown =
    paths.slice(0, 10).map((p) => `\`${p}\``).join(", ") + (paths.length > 10 ? ` and ${paths.length - 10} more` : "");
  return { dest, shown };
}

// The merge-conflict blocker as a structured finding (the CLI adds it to its findings).
function mergeConflictFinding(conflicts) {
  const { dest, shown } = conflictWording(conflicts);
  return {
    severity: "blocker",
    category: "correctness",
    title: `Merge conflicts with ${dest}`,
    body: `${shown} ${conflicts.paths.length === 1 ? "conflicts" : "conflict"} with ${dest}, so this PR cannot be merged as it stands.`,
    fix: `merge ${dest} into the source branch, resolve the conflicts, and push.`,
  };
}

function mergeConflictError(conflicts) {
  const { dest, shown } = conflictWording(conflicts);
  return (
    `This PR has merge conflicts with ${dest} in ${conflicts.paths.length} file(s): ${shown}. Merge conflicts are always a blocker — ` +
    `add this bullet under "${H3.blocker}" and make the verdict REJECT:\n` +
    `    ${findingBullet(mergeConflictFinding(conflicts))}`
  );
}

// --- validate --------------------------------------------------------------

/*
 * validateSummary(body, { sourceCommit, blockersPosted, mergeConflicts })
 *   -> { ok, errors: [], warnings: [], body, verdict, counts }
 *
 * `body` on success is the NORMALISED body (canonical headings, canonical
 * section order, marker appended) — post that, not the caller's string.
 *
 * `mergeConflicts` ({ destination, paths }) comes from the server's conflict
 * check at post time; when it lists files, the Blockers must report them.
 */
function validateSummary(body, { sourceCommit, blockersPosted = null, mergeConflicts = null } = {}) {
  const errors = [];
  const warnings = [];
  const raw = String(body || "");

  if (!raw.trim()) {
    return { ok: false, errors: ["The summary body is empty."], warnings, body: null, verdict: null, counts: null };
  }

  const { sections, findings, extras, order } = parseSummary(raw);

  // 1. required sections present
  for (const key of SECTION_ORDER) {
    if (sections[key] == null) {
      errors.push(`Missing required section "${H2[key]}".`);
    }
  }

  // 2. required sections in order
  const seen = order.filter((k) => SECTION_ORDER.includes(k));
  const expected = SECTION_ORDER.filter((k) => seen.includes(k));
  if (seen.join(">") !== expected.join(">")) {
    errors.push(
      `Sections are out of order (found ${seen.map((k) => H2[k]).join(" → ")}). Required order: ${SECTION_ORDER.map((k) => H2[k]).join(" → ")}.`
    );
  }

  // 3. Context
  if (sections.context != null) {
    const ctxLines = meaningfulLines(sections.context);
    const ctxWords = words(sections.context);
    if (looksLikeTemplate(sections.context)) {
      errors.push(`"${H2.context}" still contains the template placeholder text. Describe THIS pull request in your own words.`);
    } else if (ctxWords < MIN_CONTEXT_WORDS) {
      errors.push(
        `"${H2.context}" is too thin (${ctxWords} words). Write 2-3 plain-language lines (${MIN_CONTEXT_WORDS}+ words) on what this PR is for.`
      );
    } else if (ctxLines.length > MAX_CONTEXT_LINES) {
      warnings.push(`"${H2.context}" is ${ctxLines.length} lines; it is meant to be 2-3 lines.`);
    }
  }

  // 4. Findings sub-sections
  const counts = { blocker: 0, major: 0, minor: 0, nit: 0, resolved: 0 };
  if (sections.findings != null) {
    for (const key of REQUIRED_BUCKETS) {
      if (findings[key] == null) {
        errors.push(`"${H2.findings}" is missing the "${H3[key]}" sub-section. Include all three and write "None." under any that is empty.`);
      }
    }
    if (looksLikeTemplate(sections.findings)) {
      errors.push(`"${H2.findings}" still contains the template placeholder line. List the real findings, or "None."`);
    }
    for (const key of SEVERITIES) {
      counts[key] = bulletCountLines(meaningfulLines(findings[key]));
    }
    // A fixed finding from a previous review is a nit line, never a real finding.
    for (const key of REQUIRED_BUCKETS) {
      const n = resolvedCount(findings[key]);
      if (n) {
        errors.push(
          `"${H3[key]}" lists ${n} item(s) reported as resolved/fixed from a previous review. A fixed issue is not a ${key} finding — ` +
            `remove it there and add one line under "${H3.nit}" instead: ${resolvedBullet("<title>")}`
        );
      }
    }
    counts.resolved = resolvedCount(findings.nit);
    counts.nit -= counts.resolved;
  }

  // 5. Security — non-negotiable, never empty.
  if (sections.security != null) {
    if (!meaningfulLines(sections.security).length) {
      errors.push(`"${H2.security}" is empty. Name each security issue with its concrete fix, or write "No security concerns."`);
    } else if (/each security issue with its concrete fix/i.test(sections.security)) {
      errors.push(`"${H2.security}" still contains the template placeholder text. Report what you checked, or "No security concerns."`);
    }
  }

  // 6. Performance
  if (sections.performance != null && !meaningfulLines(sections.performance).length) {
    errors.push(`"${H2.performance}" is empty. Give a concrete improvement, or write "No performance concerns."`);
  }

  // 7. Verdict
  const verdict = parseVerdict(sections.verdict);
  if (sections.verdict != null) {
    if (!verdict.word) {
      const hint = verdict.legacy
        ? ` The legacy verdict "${verdict.legacy}" is no longer accepted — HEIMDALL verdicts are binary.`
        : "";
      errors.push(`"${H2.verdict}" must start with **APPROVE** or **REJECT**.${hint}`);
    } else {
      if (verdict.legacy && !/^(reject|blocked?)$/i.test(verdict.legacy)) {
        warnings.push(`The verdict section mentions the legacy wording "${verdict.legacy}"; only APPROVE/REJECT are meaningful now.`);
      }
      const reasonWords = words(verdict.reason);
      if (reasonWords < MIN_REASON_WORDS) {
        errors.push(
          `The ${verdict.word} verdict needs 2-3 lines of reason (${MIN_REASON_WORDS}+ words); got ${reasonWords}. Say what drove the call.`
        );
      }
    }
  }

  // 8. cross-checks
  if (verdict.word === "APPROVE" && counts.blocker > 0) {
    errors.push(
      `Contradiction: ${counts.blocker} blocker(s) are listed but the verdict is APPROVE. Any blocker means REJECT — either downgrade those findings or change the verdict.`
    );
  }
  if (verdict.word === "REJECT" && counts.blocker === 0) {
    warnings.push("Verdict is REJECT with no blockers listed — make sure the Blockers section names what must be fixed.");
  }
  // A merge-conflict blocker is not tied to an added line, so it never needs an inline comment.
  const conflictBullets = conflictBulletCount(findings.blocker);
  const lineBlockers = counts.blocker - conflictBullets;
  if (lineBlockers > 0 && blockersPosted === 0) {
    warnings.push(
      `${lineBlockers} blocker(s) in the summary but no inline comment was posted this session — anchor each line-specific blocker with post_inline_comment so the author sees it in the diff.`
    );
  }

  // 9. merge conflicts always block the merge.
  if (mergeConflicts && mergeConflicts.paths.length && conflictBullets === 0) {
    errors.push(mergeConflictError(mergeConflicts));
  }

  if (errors.length) {
    return { ok: false, errors, warnings, body: null, verdict: verdict.word, counts };
  }

  return {
    ok: true,
    errors,
    warnings,
    body: renderNormalised({ sections, findings, extras, verdict, sourceCommit }),
    verdict: verdict.word,
    counts,
  };
}

/*
 * THE summary renderer. Both entry points go through this — the MCP server via
 * renderNormalised (re-rendering a parsed body) and the CLI via renderSummary
 * (rendering structured findings) — so a HEIMDALL comment has exactly one
 * possible shape. These were two parallel implementations that had already
 * drifted (a hardcoded nit heading in each) and would have drifted again.
 *
 * `buckets` maps severity -> already-rendered markdown, or null/"" for none.
 */
function composeSummary({ context, preamble, buckets, security, performance, verdictWord, verdictReason, extras = [], sourceCommit }) {
  const parts = [TITLE, ""];

  parts.push(H2.context, String(context || "").trim(), "");

  parts.push(H2.findings);
  if (preamble) parts.push(String(preamble).trim());
  for (const key of REQUIRED_BUCKETS) {
    const body = String(buckets[key] || "").trim();
    parts.push(H3[key], body || "None.");
  }
  const nits = String(buckets.nit || "").trim();
  if (nits) parts.push(H3.nit, nits);
  parts.push("");

  parts.push(H2.security, String(security || "").trim(), "");
  parts.push(H2.performance, String(performance || "").trim(), "");

  parts.push(H2.verdict, `**${verdictWord}** — ${String(verdictReason || "").trim()}`.trim());

  for (const e of extras) {
    parts.push("", `## ${e.heading}`, e.content);
  }

  if (sourceCommit) parts.push("", marker(sourceCommit));
  return parts.join("\n").replace(/\n{3,}/g, "\n\n") + "\n";
}

// Rebuild a validated body with canonical headings and ordering, so every
// HEIMDALL comment on Bitbucket looks identical.
function renderNormalised({ sections, findings, extras, verdict, sourceCommit }) {
  return composeSummary({
    context: sections.context,
    preamble: findings.preamble,
    buckets: findings,
    security: sections.security,
    performance: sections.performance,
    verdictWord: verdict.word,
    verdictReason: verdict.reason,
    extras,
    sourceCommit,
  });
}

// The message handed back when validation fails: what's wrong, then the template.
function formatValidationError(result) {
  const lines = ["❌ Summary rejected — it does not match the required HEIMDALL format. NOTHING was posted.", ""];
  lines.push("Problems:");
  for (const e of result.errors) lines.push(`  • ${e}`);
  lines.push("", "Rules:");
  for (const r of RULES) lines.push(`  • ${r}`);
  lines.push("", "Required format — copy this shape exactly:", "", SUMMARY_TEMPLATE);
  lines.push("", "Fix the body and call post_summary_comment again. The review is not complete until the summary is posted.");
  return lines.join("\n");
}

// --- renderers -------------------------------------------------------------

// The standard inline-comment shape.
function renderInlineComment({ severity, category, title, body, fix, sourceCommit, path, line }) {
  const meta = SEVERITY_META[severity] || SEVERITY_META.minor;
  const head = `${meta.icon} **${meta.label}** · ${category}${title ? ` — ${title}` : ""}`;
  const parts = [head, "", String(body || "").trim()];
  if (fix) parts.push("", `**Fix:** ${String(fix).trim()}`);
  if (sourceCommit) parts.push("", findingMarker(sourceCommit, path, line));
  return parts.join("\n");
}

const findingBullet = (f) => {
  const where = f.file ? `\`${f.file}${f.line ? `:${f.line}` : ""}\`` : null;
  const bits = [where, f.title ? `**${f.title}**` : null, f.body, f.fix ? `Fix: ${f.fix}` : null]
    .filter(Boolean)
    .map((s) => String(s).replace(/\s+/g, " ").trim());
  return `- ${bits.join(" — ")}`;
};

/*
 * Build a compliant summary body from structured findings. Used by the
 * standalone CLI so both entry points post the same document.
 *   findings: [{ file, line, severity, category, title, body, fix }]
 */
function renderSummary({
  context,
  findings = [],
  security = [],
  performance = [],
  resolvedPrevious = [],
  verdict,
  verdictReason,
  sourceCommit,
}) {
  const bySeverity = { blocker: [], major: [], minor: [], nit: [] };
  const unknown = [];
  for (const f of findings) {
    const bucket = bySeverity[f.severity];
    if (bucket) bucket.push(f);
    else {
      // Don't silently file an unrecognised severity under "minor" — say so.
      unknown.push(f.severity);
      bySeverity.minor.push(f);
    }
  }
  if (unknown.length) {
    console.error(
      `[heimdall] unknown finding severity ${[...new Set(unknown)].join(", ")} — filed as minor. Expected one of ${SEVERITIES.join("/")}.`
    );
  }

  const buckets = {};
  for (const key of SEVERITIES) {
    buckets[key] = bySeverity[key].length ? bySeverity[key].map(findingBullet).join("\n") : "";
  }
  // Fixed findings from a previous review: one nit line each, never a real finding.
  const resolved = resolvedPrevious.filter(Boolean).map(resolvedBullet);
  if (resolved.length) buckets.nit = [buckets.nit, ...resolved].filter(Boolean).join("\n");

  const notes = (list, none) =>
    list.length ? list.map((p) => (typeof p === "string" ? `- ${p}` : findingBullet(p))).join("\n") : none;

  return composeSummary({
    context,
    buckets,
    security: notes(security, "No security concerns."),
    performance: notes(performance, "No performance concerns."),
    verdictWord: verdict || (bySeverity.blocker.length ? "REJECT" : "APPROVE"),
    verdictReason,
    sourceCommit,
  });
}

module.exports = {
  SEVERITIES,
  CATEGORIES,
  SEVERITY_META,
  VERDICTS,
  SUMMARY_TEMPLATE,
  RULES,
  TITLE,
  H2,
  H3,
  marker,
  findingMarker,
  findExistingReview,
  previousFindings,
  formatPreviousFindings,
  isResolvedLine,
  resolvedBullet,
  parseSummary,
  parseVerdict,
  validateSummary,
  formatValidationError,
  renderInlineComment,
  renderSummary,
  mergeConflictFinding,
};
