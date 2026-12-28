const Anthropic = require("@anthropic-ai/sdk");
const { loadConventions } = require("./conventions");
const { SEVERITIES, CATEGORIES } = require("./review-format");

const DEFAULT_MODEL = "claude-opus-5";
// Cap how much we send so a huge PR doesn't blow up the prompt (or the bill).
const MAX_FILE_BYTES = 60 * 1024;
const MAX_TOTAL_CONTEXT_BYTES = 400 * 1024;
// The diff is the biggest single input and used to be interpolated whole while
// every other input was capped.
const MAX_DIFF_BYTES = 400 * 1024;

// Truncate to a UTF-8 byte budget without splitting a character (a naive
// String.slice on a byte count can cut a surrogate pair in half).
function truncateBytes(text, maxBytes) {
  const s = String(text || "");
  const buf = Buffer.from(s, "utf8");
  if (buf.length <= maxBytes) return { text: s, truncated: false, bytes: buf.length };
  // TextDecoder in non-fatal mode drops a trailing partial sequence.
  const cut = new TextDecoder("utf-8").decode(buf.subarray(0, maxBytes)).replace(/�$/, "");
  return { text: cut, truncated: true, bytes: buf.length };
}

const FINDINGS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    verdict: {
      type: "string",
      enum: ["approve", "reject"],
      description:
        "Binary. \"reject\" if there is ANY blocker (a regression, an exploitable security issue, a clear money-loss, or a correctness bug that breaks the feature); otherwise \"approve\".",
    },
    context: {
      type: "string",
      description:
        "2-3 lines of plain language explaining what this pull request is for — what it does and why — written so someone who has never seen the code understands the intent. No jargon, no file lists.",
    },
    verdict_reason: {
      type: "string",
      description: "2-3 lines saying what drove the verdict: the decisive issue, and what would change the call.",
    },
    security_notes: {
      type: "array",
      description:
        "Security summary for this change — non-negotiable. One line per security issue (injection, missing auth/permission check, missing org/tenant scoping, leaked secret/PII, SSRF, path traversal, over-broad response) naming the concrete fix; a pre-existing issue in untouched code marked \"pre-existing\". Empty only if there are none.",
      items: { type: "string" },
    },
    resolved_previous: {
      type: "array",
      description:
        "Titles of findings from the PREVIOUS HEIMDALL review that this commit has FIXED. Each becomes one \"✅ Resolved\" nit line. A fixed finding must NOT also appear in \"findings\". Empty when there was no previous review or nothing was fixed.",
      items: { type: "string" },
    },
    performance_notes: {
      type: "array",
      description:
        "Performance observations and concrete suggestions for this change, each naming the actual remedy (bulk $in, Map lookup, projection, pagination, index, memoization). Empty if there are none.",
      items: { type: "string" },
    },
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          file: { type: "string", description: "Path of the file, as it appears in the diff." },
          line: {
            type: "integer",
            description:
              "Line number in the NEW version of the file that the finding refers to. Use 0 if the finding is not tied to a specific line.",
          },
          severity: { type: "string", enum: [...SEVERITIES] },
          category: { type: "string", enum: [...CATEGORIES] },
          confidence: { type: "string", enum: ["high", "medium", "low"] },
          title: { type: "string", description: "One-line summary of the issue." },
          body: { type: "string", description: "What the problem is and why it matters." },
          fix: {
            type: "string",
            description: "The concrete fix — what to change. Required: a finding without a fix is not actionable.",
          },
        },
        required: ["file", "line", "severity", "category", "confidence", "title", "body", "fix"],
      },
    },
  },
  required: ["verdict", "context", "verdict_reason", "security_notes", "resolved_previous", "performance_notes", "findings"],
};

function buildSystemPrompt(conventions) {
  return `You are HEIMDALL, the gatekeeper for this codebase. Your PRIMARY job is to stop
code that would break existing features, APIs, or operations from being merged.
Be the last line of defense before merge — err toward catching regressions.

Review priority order:
1. Regression / API & contract safety (HIGHEST) — anything that breaks existing
   behavior, breaks callers of changed code, changes an API contract, risks data, or
   drifts an operational contract. State concretely WHAT breaks and WHO/WHAT is affected.
2. Security — NON-NEGOTIABLE. Injection, missing auth/permission checks, multi-tenant
   isolation (missing org/tenant scoping), hardcoded/leaked secrets or PII, SSRF, path
   traversal, unsafe input handling. Every security finding is at least "major";
   exploitable issues are blockers. Each needs a concrete fix.
3. Performance & DB efficiency — N+1 queries or DB/network calls inside loops,
   redundant repeated calls, unbounded reads (no limit/pagination), hot-path blocking.
4. Cost / money-loss — paid/external API calls inside loops (LLM/AI, SMS/email,
   payment, cloud), unbounded retries/polling, oversized usage. Treat
   clear money-loss as a blocker.
5. Correctness & reliability — logical bugs, edge cases, async/await misuse, missing
   timeouts/error handling, non-idempotent retried operations, missing transaction boundaries.
6. Code quality & simplicity — over-engineering, not reusing existing functions,
   out-of-scope changes, dead code, unclear naming (see "Review principles").
7. Pattern consistency — matches repository conventions and surrounding code.

Use the matching category for each finding (regression, security, performance, cost,
correctness, reliability, quality, pattern).

Set "verdict" — it is BINARY:
- "reject" if there is ANY blocker. Treat as blockers: regressions that break existing
  features/APIs/operations, any EXPLOITABLE security issue, and any clear MONEY-LOSS
  issue (paid API call inside a loop, unbounded paid calls, payment retried without
  idempotency), plus correctness bugs that would break the feature.
- "approve" otherwise. Non-blocking issues still get reported — they just do not
  block the merge.

Also fill in:
- "context": 2-3 plain-language lines on what this PR is for. Write it for someone who
  has never seen the code. This is the first thing the author reads.
- "verdict_reason": 2-3 lines on what drove the call.
- "security_notes": the security summary, one line per issue with its fix (always
  review for security — an empty array means you checked and found nothing).
- "resolved_previous": when previous HEIMDALL findings are given, the titles of the ones
  this commit FIXED. A fixed finding goes ONLY here — never in "findings" at any severity.
  A previous finding that is still present goes in "findings" at its original severity.
- "performance_notes": performance improvements this change should make, each naming the
  concrete remedy. Empty array if there are none.
- every finding needs a "fix": the specific change to make. A finding without a fix is
  not actionable and should not be reported.

Report EVERY issue you find, with a confidence and severity, rather than silently
dropping uncertain or low-severity items. Use severity "blocker" only for things
that genuinely should stop the merge. Only flag real issues the change introduces —
do not comment on untouched pre-existing code, and do not invent praise.

When a finding is tied to a specific changed line, set "line" to that line number in
the NEW version of the file. If it is general, set "line" to 0.

Repository conventions:
---
${conventions}
---`;
}

function formatPrevious(previous) {
  if (!previous || !previous.length) return "";
  const lines = previous.map((f) => {
    const where = f.path ? `${f.path}${f.line ? `:${f.line}` : ""}` : "(not line-specific)";
    return `- [${f.severity}] ${where} — ${f.title}`;
  });
  return `

=== PREVIOUS HEIMDALL FINDINGS (earlier commit) ===
Check each against this commit. Fixed → its title in "resolved_previous" only. Still present → in "findings" at its original severity.
${lines.join("\n")}`;
}

function buildUserContent({ pr, diff, changedFiles, previous }) {
  const parts = [];
  let total = 0;
  for (const f of changedFiles) {
    if (total >= MAX_TOTAL_CONTEXT_BYTES) {
      parts.push("\n[Additional changed files omitted from context to stay within size limits]\n");
      break;
    }
    if (!f.content) continue;
    // Budget by UTF-8 bytes, not UTF-16 code units: .length under-counts
    // non-ASCII by up to 3x, so a CJK-heavy file blew straight past the cap.
    const remaining = MAX_TOTAL_CONTEXT_BYTES - total;
    const { text: body, truncated, bytes } = truncateBytes(f.content, Math.min(MAX_FILE_BYTES, remaining));
    parts.push(`\n----- FILE: ${f.path} (current version) -----\n${body}${truncated ? "\n[...file truncated...]" : ""}\n`);
    total += Math.min(bytes, MAX_FILE_BYTES, remaining);
  }
  const context = parts.join("");

  const d = truncateBytes(diff, MAX_DIFF_BYTES);
  const diffText = d.truncated
    ? `${d.text}\n[...diff truncated at ${Math.round(MAX_DIFF_BYTES / 1024)} KB of ${Math.round(d.bytes / 1024)} KB — ` +
      `review what is shown and say in your Context that the diff was too large to read in full...]`
    : d.text;

  return `Pull request #${pr.id}: ${pr.title}

Description:
${pr.description || "(no description)"}

Source branch: ${pr.source && pr.source.branch && pr.source.branch.name}
Target branch: ${pr.destination && pr.destination.branch && pr.destination.branch.name}${formatPrevious(previous)}

=== UNIFIED DIFF ===
${diffText}

=== FULL CONTENTS OF CHANGED FILES (for context) ===
${context || "(none available)"}`;
}

class Reviewer {
  constructor({ apiKey, model } = {}) {
    this.client = new Anthropic({ apiKey: apiKey || process.env.ANTHROPIC_API_KEY });
    this.model = model || process.env.REVIEW_MODEL || DEFAULT_MODEL;
  }

  // Returns { verdict, context, verdictReason, security, resolvedPrevious, performance, findings }. repoSlug selects the conventions
  // profile (frontend repos get the extra frontend section).
  async review({ pr, diff, changedFiles, repoSlug, previous = [] }) {
    const conventions = loadConventions(repoSlug);
    const response = await this.client.beta.messages.create({
      model: this.model,
      max_tokens: 16000,
      thinking: { type: "adaptive" },
      output_config: {
        effort: "high",
        format: { type: "json_schema", schema: FINDINGS_SCHEMA },
      },
      // A policy decline would otherwise abandon the whole PR; "default" lets the
      // API re-run the request on a suitable model server-side.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      // The system prompt is byte-identical for every PR in a repo profile and
      // dwarfs the per-PR content, so it is the natural cache prefix. Only the
      // user turn (diff + files) varies, and it sits after this breakpoint.
      system: [
        {
          type: "text",
          text: buildSystemPrompt(conventions),
          cache_control: { type: "ephemeral" },
        },
      ],
      messages: [{ role: "user", content: buildUserContent({ pr, diff, changedFiles, previous }) }],
    });

    if (response.stop_reason === "refusal") {
      const why = response.stop_details?.explanation || response.stop_details?.category || "no reason given";
      throw new Error(`Claude declined to review this pull request (${why}).`);
    }

    const textBlock = response.content.find((b) => b.type === "text");
    if (!textBlock) throw new Error("No text content returned from Claude.");

    let parsed;
    try {
      parsed = JSON.parse(textBlock.text);
    } catch (e) {
      throw new Error(`Failed to parse structured review output: ${e.message}`);
    }
    return {
      verdict: parsed.verdict === "reject" ? "REJECT" : "APPROVE",
      context: parsed.context || "",
      verdictReason: parsed.verdict_reason || "",
      security: parsed.security_notes || [],
      resolvedPrevious: parsed.resolved_previous || [],
      performance: parsed.performance_notes || [],
      findings: parsed.findings || [],
    };
  }
}

module.exports = { Reviewer };
