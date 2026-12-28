# Repository conventions

These are the house conventions the reviewer checks new code against. Edit this
file to tune what "follows the existing pattern" means — the contents are
injected into the reviewer's system prompt.

## The verdict is binary

Every HEIMDALL review ends in exactly one of two verdicts:

- **REJECT** — there is at least one **blocker**: a regression that breaks existing
  features/APIs/operations, an exploitable security issue, a clear money-loss issue, or a
  correctness bug that breaks the feature. Any blocker means REJECT.
- **APPROVE** — no blockers. Major/minor/nit findings are still reported; they just do not
  block the merge.

There is no middle verdict. The summary format (Context → Findings → Security → Performance → Verdict)
is defined and enforced by the MCP server itself — call `get_review_instructions` for the
exact template rather than inventing one.

## Re-reviews: fixed findings are not findings

When a PR is reviewed again after the author pushed fixes, check every finding HEIMDALL raised
at the earlier commit:

- **Fixed** — do not raise it again, at any severity. Mention it as exactly one nit line under
  "⚪ Nits": `- ✅ Resolved — <title> (previous review)`. Never write it as a Minor/Major item
  such as "Minor: missing orgId filter (previous fix)". It does not affect the verdict.
- **Still present** — raise it again at its original severity.

## HEIMDALL's first job: stop anything that breaks existing behavior (BLOCKERS)

The single most important goal is to prevent a merge from breaking existing
features, APIs, or operations. Treat the following as **blocker** severity — the PR
should not merge until they are addressed:

- **API contract changes.** Removed/renamed endpoints, changed routes or HTTP
  methods, changed request/response shape, renamed/removed response fields, changed
  status codes, new *required* request fields, changed auth requirements. Existing
  clients must keep working unless the change is explicitly versioned/backward-compatible.
- **Broken callers (blast radius).** A changed/removed/renamed exported function,
  changed function signature or return shape, or changed module export — when other
  code depends on the old behavior. Call out *which* callers would break.
- **Data & schema risk.** Migrations that drop/rename columns still in use,
  destructive queries without guards, changed DB query semantics, or anything that
  could corrupt or lose data.
- **Config/contract drift.** Renamed or removed environment variables, queue names,
  event names, or message shapes that other services rely on.
- **Silent behavior changes.** Existing feature behaves differently with no
  intent stated — changed defaults, altered control flow, removed validation,
  swallowed errors.
- **Operational risk.** Unhandled rejections/exceptions on hot paths, removed error
  handling, blocking calls in request paths, obvious performance regressions,
  leaked connections, or missing `await` that changes ordering.

For each blocker, state concretely **what breaks** and **who/what is affected**.
If the change is intentionally breaking, it must be explicitly called out
(versioned API, migration plan, or stated in the PR description) — otherwise flag it.

## Security (treat exploitable issues as blockers)

**Severity — non-negotiable, in every repo (frontend included).** Security gets the same
standing as performance. Flag every security problem below as at least **major**, and as a
**blocker** when it is exploitable: an attacker or another tenant can read, change or delete
data they should not, run code, or reach internal services. Every summary carries a
"🔒 Security" section — the findings in one line each, or "No security concerns."

**Pre-existing problems are never findings.** A security problem in code this PR did not
change or introduce is not a finding and cannot affect the verdict. Mention it in one line in
the "🔒 Security" section, marked **pre-existing**.

**Every security finding must include a concrete fix** — the exact check, scope, escape or
validation to add (e.g. "add `orgId: req.user.orgId` to the filter", "use a parameterised
query", "validate the URL against the allow-list before fetching").

- **Injection** — unsanitized user input flowing into DB queries (SQL/NoSQL/`$where`),
  shell commands, file paths, regex, or HTML/templates.
- **AuthN / AuthZ** — endpoints or operations missing authentication or
  role/permission checks; privilege escalation.
- **Multi-tenant isolation** — DB queries or operations that forget to scope by
  org/tenant (e.g. missing `orgId`), letting one org read or modify another's data.
- **Secrets & PII** — hardcoded credentials/keys/tokens; secrets or PII written to
  logs or returned in API responses.
- **Unsafe handling** — SSRF (server fetches a user-controlled URL), path traversal,
  unsafe deserialization, open redirects, missing input validation at trust boundaries.
- **Over-broad responses** — endpoints leaking internal/sensitive fields.

## Performance & DB efficiency

**Severity — no compromise, in every repo (frontend included).** Performance is not a
"nice to have". Flag every performance problem below as at least **major**, and as a
**blocker** when it will bite at production scale: work on a hot path (request handler,
render, loop over user-sized data), cost/latency that grows with input or collection
size, or an N+1 / unbounded read that gets worse as data grows. Only drop to **minor**
when the affected code is provably cold and small (one-off script, fixed tiny input).

**Pre-existing problems are never findings.** If a performance or cron problem sits in code
this PR did not change or introduce — e.g. a PR edits a cron's schedule or one line of its
body, and the cron already had no lock — it is not a finding at any severity and cannot affect
the verdict. Mention it in one line in the "⚡ Performance" section, marked **pre-existing**,
so it is visible without blocking this PR.

**Every performance finding must include a concrete fix**, not just "this is slow".
Name the actual remedy, e.g.:
- Replace the aggregation with a `find` + projection, or move `$match`/`$limit` to the
  front of the pipeline; pre-compute/denormalize instead of a big `$lookup`.
- Change the data structure — build a `Map`/`Set` for O(1) lookups instead of
  `.find()`/`.includes()` inside a loop; index by id instead of scanning an array.
- Batch the calls — one `$in` / bulk query / `Promise.all` instead of a call per item.
- Add the missing index (name the field), add pagination/a `limit`, or add a cache.
Point at the specific line and show the shape of the better approach.

- **N+1 / queries in loops** — a DB or network call per iteration that should be a
  single bulk query (`$in`, aggregation, join) or batched fetch.
- **Redundant calls** — repeated identical DB/cache/API calls that could be hoisted
  out of a loop, memoized, or combined.
- **Unbounded reads** — fetching whole collections without a `limit`/pagination/
  projection; loading large result sets fully into memory.
- **`$limit` does not bound the scan.** `$limit: 500` caps the rows returned, not the
  documents Mongo reads to find them. On a large collection (see the repo facts, if
  given) the leading `$match` must narrow the read through an index. These cannot use
  an index and scan the whole collection: an `$expr` that computes over the document
  (`$objectToArray`, `$filter`, `$size`, `$map` — at most a plain field-to-value
  comparison inside `$expr` can use one), a filter on a dynamic key path (e.g.
  `settings.<orgId>...` built from a variable), an unanchored or
  case-insensitive regex, and `$where`. Fix: add an indexed condition in front — a time window on an
  indexed date (`updatedAt: { $gte: ... }`), `orgId`, `_id`, a foreign key — and name the
  index it will use. Blocker on a large collection.
- **No time limit on a query that can run long.** A query on a large collection that
  can read many documents — its leading `$match` is not a selective indexed condition,
  or it is narrowed only by a broad one such as `orgId` alone, or it ends in a heavy
  `$group`/`$lookup` — must set `maxTimeMS` so Mongo stops it instead of letting it run
  on after the caller is gone. On a request path, turn Mongo's time-limit error (code 50)
  into a 503 with a message the user can act on, not a 500. A query whose leading `$match`
  is a selective indexed equality (`_id`, an indexed foreign key, `orgId` + another indexed
  field) reads few documents: a missing `maxTimeMS` there is at most
  **minor** — this overrides the "at least major" default above.
- **Hot-path blocking** — synchronous/CPU-heavy work or missing `await` (ordering
  bugs) on request paths; obvious algorithmic blowups (nested loops over large data).
- **Overweight aggregations** — reaching for a heavy multi-stage aggregation
  (`$lookup`/`$group`/`$facet`/`$unwind`) where a simple `find` with a projection, or
  a couple of targeted queries, would be cheaper and clearer. Flag: large `$lookup`
  joins across big collections, a `$match`/`$limit` placed *after* expensive stages
  instead of first, `$group` over an unbounded result set, and pipelines that pull far
  more data than the caller uses.
- **Missing indexes on hot filters** — a query/`$match` on a field that the change
  makes hot but that isn't indexed; call out the field and the query.
- **New sync work in a request/handler path** — added `JSON.parse`/`stringify` of
  large payloads, big in-memory sorts/maps, or synchronous file/crypto calls that
  scale with input size on a path that serves requests.

## Background jobs & crons (blocker when the job hits a large collection)

A cron's cost is paid on every run, on every instance, forever — and it grows with the
data. Check any added or changed `@Cron`/`@Interval`/`setInterval`/scheduled handler for:

- **Runs on every instance.** Assume a backend runs as several instances unless the repo
  facts say otherwise; a `@Cron` fires on each of them. A job that reads or writes shared data
  must run on one instance per run: take a distributed lock first (e.g. a Redis lock with
  a TTL, and return unless it was acquired), or state in a comment why running everywhere is
  safe. A `NODE_ENV`-style environment check is not a lock — it still runs on every prod instance.
- **Heavy work fanned out with `Promise.all`.** In a job, run heavy DB work (one
  aggregation per tenant/account/item) one item at a time with a `try/catch` per item,
  so the job doesn't flood Mongo and one failure doesn't stop the rest. This overrides
  the `Promise.all` advice under "Readability", which is for light, independent calls.
- **Retry / re-run limits checked too late.** A job that retries or re-sends must check
  its attempt limit *before* doing the expensive work. If the limit is only checked
  after the work finishes, a run that never finishes (timed out, outran its lock) is
  retried forever. Also flag retries with no limit at all.
- **The query's cost grows with the collection.** Apply "`$limit` does not bound the
  scan" and "No time limit" above. A job that runs every few minutes over a collection
  of millions needs a window (only documents updated since the last run) and a `maxTimeMS`.
- **A batch loop with no end.** A loop that repeats a query while it fills a batch needs
  a time or iteration budget that ends inside the lock's TTL.

## Cost / money-loss (treat clear money-loss as a blocker)

- **Paid API calls inside loops** — per-item calls to metered services that scale
  spend with input size and should be batched or guarded. Watch especially for:
  - **LLM / AI APIs** — per-item AI calls in a loop, oversized or repeated prompts.
  - **Payment / billing APIs** — charge/refund/billing calls in loops, or retried
    without an idempotency key (risking double charges).
  - Also: SMS/email, other metered third-party, and cloud APIs.
- **Unbounded retries / tight polling** against paid or rate-limited endpoints.
- **Oversized usage** — large/repeated payloads or prompts, excessive egress;
  operations whose cost scales with data volume without a cap.

## Concurrency & idempotency

- **Double-processing** — webhook handlers, queue consumers, or state
  transitions that can run twice (retries, redelivery) without an idempotency key,
  dedup, or guard. Flag operations that aren't safe to run more than once.
- **Race conditions** — read-modify-write on shared state (inventory, order status,
  balances) without a lock, atomic update, or conditional write.
- **Lost updates** — concurrent writers overwriting each other; non-atomic
  check-then-act sequences.

## Reliability / operations

- External/network calls without **timeouts** or error handling. Long-running DB
  queries count too: see "No time limit on a query that can run long".
- **Non-idempotent** operations on retried paths; missing **transaction boundaries**
  that can leave partial writes.
- Swallowed errors or unhandled promise rejections on hot paths.

## Observability

- Failures (caught exceptions, rejected calls, fallbacks) with **no logging or
  metric**, making production incidents undebuggable.
- Errors logged without context (no record/tenant id), or `catch` blocks that swallow
  the error silently.

## Stray debug / hardcoded data (don't let it reach prod)

- Leftover `console.log`/debug logging, commented-out code, `TODO`/`FIXME` left in
  changed lines.
- **Hardcoded** org IDs, user IDs, URLs, endpoints, credentials, or test/mock data
  that should come from config.
- Focused tests left active (`describe.only` / `it.only`) or skipped tests
  (`.skip`) without a reason.

## House style (edit this section for your codebase)

These defaults defer to whatever the repository already does. Replace them with your own rules.

- **Module system** — match the repo (CommonJS or ES modules); don't mix the two.
- **HTTP** — use the HTTP client the repo already uses; don't introduce a second one.
- **Config & secrets** — read configuration and secrets from the environment. Never hardcode
  tokens, API keys, workspace names, or credentials in source.
- The **one** sanctioned IIFE is a top-level async entry-point wrapper with a try/catch. See
  "Readability & simple syntax" for IIFEs used anywhere else.

## Error handling & logging
- Log through the repo's existing logger, with errors at error level.
- Validate required environment variables up front and fail with a clear message.

## Style
- Prefer `async`/`await` over raw promise chains.
- Keep one responsibility per module; small focused functions.

## Readability & simple syntax (keep it plain and linear)

New code should read top-to-bottom with as little ceremony as possible. Flag syntax
that is harder to read than the problem requires — a reviewer or on-call engineer
should understand it on the first pass. Severity is usually **minor**, but escalate to
**major** when the obscurity hides a bug or makes a hot path unauditable.

- **Stray IIFEs.** Flag `(async () => { ... })()` / `(() => { ... })()` used to
  structure logic *anywhere other than the single top-level entry-point wrapper*
  (see "House style") — e.g. an IIFE mid-function just to create scope or to
  `await` inline. Replace with a plain `await`, a named helper function, or a normal
  block. Nested or immediately-invoked-and-awaited IIFEs are always a flag.
- **Convoluted async/await.** Flag:
  - `.then()`/`.catch()` chains mixed with `await` in the same function — pick one,
    prefer `await`.
  - `await` wrapped in an unnecessary `new Promise(...)`, or `return await` inside a
    plain `return` position where it adds nothing.
  - Deeply nested awaits or await inside complex ternaries/expressions — pull the
    intermediate result into a named `const` on its own line.
  - Independent awaits run sequentially where `Promise.all` is clearer and faster,
    **or** the reverse: a dense `Promise.all([...])` of unrelated work that would read
    better as a few named steps. Optimize for the reader first, then for concurrency.
    Not for heavy DB work in a background job — see "Background jobs & crons".
- **Heavy / hard-to-read DB aggregations.** Flag long or clever aggregation pipelines
  when a simpler query would do. Prefer, in order: a `find` with a projection → a
  couple of small targeted queries → an aggregation. When an aggregation is genuinely
  required, it should still be readable: `$match`/`$limit` early, one clear purpose per
  stage, and a short comment on any non-obvious stage. A reader must be able to tell
  what shape comes out **without** mentally executing every `$lookup`/`$group`/
  `$facet`/`$unwind`/`$reduce`/`$let`. Deeply nested `$expr`, chained `$lookup`s, or a
  pipeline that reimplements simple app-side logic are flags.
- **Prefer the boring construct.** One clear `if`/`for` beats a nested ternary, a
  chained `.reduce()` that builds a complex object, or a one-liner that has to be
  re-read. Clever code that "saves a line" at the cost of clarity is a flag.

## Review principles (flag any change that violates these)
- **KISS — keep it simple.** Prefer the simplest solution that works. Flag clever
  or convoluted code where a straightforward version would do.
- **No over-engineering.** Flag unnecessary abstractions, layers, generic
  frameworks, premature optimization, or speculative "might-need-it-later" code.
  Solve the problem in front of us, not imagined future ones.
- **Reuse existing code.** Before new code is added, check whether an existing
  function/utility/module already does it. Flag reimplemented or duplicated logic
  and point to the existing function that should be reused.
- **Minimal, in-scope diffs.** Flag changes to unrelated functions or files,
  drive-by refactors, reformatting, or renames that aren't required by the task.
  A change should touch only what it needs to.
- **Clean code.** Clear names, no dead/commented-out code, no leftover debug
  logging, consistent formatting, small functions, and no needless complexity.
