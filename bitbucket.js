const axios = require("axios");
const http = require("node:http");
const https = require("node:https");

const API_BASE = "https://api.bitbucket.org/2.0";

const DEFAULT_TIMEOUT_MS = 30000;
const MAX_ATTEMPTS = 4;
// Cap pagination so a pathological PR/workspace cannot hang a tool forever.
const MAX_PAGES = 40;
// A retry may wait this long at most, EXCEPT when Bitbucket sends Retry-After —
// honouring a longer explicit value beats retrying into the same rate limit.
const MAX_BACKOFF_MS = 30000;
const MAX_RETRY_AFTER_MS = 120000;
// Refuse to buffer a pathological response into memory.
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

// Every review makes many calls to the same host; without keep-alive each one
// pays a fresh TLS handshake.
const agentOpts = { keepAlive: true, maxSockets: 8, maxFreeSockets: 4, timeout: 60000 };
const httpAgent = new http.Agent(agentOpts);
const httpsAgent = new https.Agent(agentOpts);

/*
 * Field projections. Bitbucket returns very large objects by default (links,
 * rendered HTML, the whole parent pullrequest, participants...) and we use a
 * handful of fields. Asking for only those cuts bytes on the wire and JSON
 * parse time by a large multiple on comment-heavy PRs. `next` must always be
 * included or pagination stops after page one.
 */
const FIELDS = {
  pullRequests:
    "next,values.id,values.title,values.author.display_name,values.updated_on," +
    "values.source.branch.name,values.source.commit.hash,values.destination.branch.name,values.links.html.href",
  comments:
    "next,values.id,values.content.raw,values.created_on,values.deleted," +
    "values.user.display_name,values.user.nickname,values.inline.path,values.inline.to,values.inline.from",
  commits: "next,values.hash,values.date,values.message,values.author.raw,values.author.user.display_name",
  diffstat: "next,values.status,values.lines_added,values.lines_removed,values.new.path,values.old.path",
};

const RETRY_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "ECONNABORTED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "ERR_NETWORK",
]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Encode a repo-relative path for a URL without destroying its slashes.
function encodePath(p) {
  return String(p)
    .split("/")
    .filter((seg) => seg !== "")
    .map(encodeURIComponent)
    .join("/");
}

// Turn a Bitbucket failure into something the caller can act on.
function describeStatus(status) {
  if (status === 401) return "Unauthorized — the access token is missing, expired or revoked.";
  if (status === 403)
    return "Forbidden — the token lacks the required scope for this call (posting needs the 'pullrequest' scope; updating a PR description needs 'pullrequest:write' — Pull requests = Write; code search needs a workspace-scoped token).";
  if (status === 404) return "Not found — check the pull request id, the file path/commit, and that the token is for this repository.";
  if (status === 400) return "Bad request — Bitbucket rejected the payload (for an inline comment this usually means the anchor line is not in the diff).";
  if (status === 429) return "Rate limited by Bitbucket even after retries; wait a minute and try again.";
  if (status >= 500) return "Bitbucket server error; it was retried and kept failing.";
  return null;
}

class BitbucketError extends Error {
  constructor({ method, url, status, detail }) {
    const hint = describeStatus(status);
    super(`Bitbucket ${method} ${url} -> ${status}: ${detail}${hint ? `\n${hint}` : ""}`);
    this.name = "BitbucketError";
    this.status = status;
  }
}

// Thin Bitbucket Cloud REST v2.0 client.
// Auth: Repository/Workspace Access Token via `Authorization: Bearer <token>`.
// App passwords are deprecated/being removed (2026-07-28) — do not use them.
class BitbucketClient {
  constructor({ workspace, repoSlug, accessToken, timeout }) {
    if (!workspace || !repoSlug || !accessToken) {
      throw new Error("BitbucketClient requires workspace, repoSlug and accessToken");
    }
    this.workspace = workspace;
    this.repoSlug = repoSlug;
    this.repoPath = `${API_BASE}/repositories/${workspace}/${repoSlug}`;
    this.http = axios.create({
      headers: { Authorization: `Bearer ${accessToken}` },
      timeout: timeout || DEFAULT_TIMEOUT_MS,
      httpAgent,
      httpsAgent,
      maxContentLength: MAX_RESPONSE_BYTES,
      maxBodyLength: MAX_RESPONSE_BYTES,
      // Never throw on a status — _request decides what to retry and what to raise.
      validateStatus: () => true,
    });
  }

  // --- low-level helpers ---------------------------------------------------

  /*
   * Retries 429, 5xx and transient network errors with exponential backoff +
   * jitter, honouring Retry-After when Bitbucket sends it.
   *
   * ONLY idempotent methods are retried. Bitbucket has no idempotency key for
   * comment creation, so a POST that fails *after* the comment was created
   * would be duplicated by a retry — a visible, embarrassing failure on a real
   * PR. Writes fail fast instead, and say the outcome is unknown so the caller
   * can re-list and de-dupe rather than blindly retrying.
   */
  async _request(config, { attempt = 0 } = {}) {
    const method = (config.method || "GET").toUpperCase();
    const retriable = method === "GET" || method === "HEAD";
    let res;
    try {
      res = await this.http.request(config);
    } catch (err) {
      const transient = RETRY_CODES.has(err.code) || /timeout/i.test(err.message || "");
      if (transient && retriable && attempt < MAX_ATTEMPTS - 1) {
        await this._backoff(attempt, `${err.code || "network error"} on ${config.url}`);
        return this._request(config, { attempt: attempt + 1 });
      }
      throw new Error(
        `Bitbucket ${method} ${config.url} failed: ${err.code || err.message}` +
          (transient && retriable ? ` (after ${MAX_ATTEMPTS} attempts)` : "") +
          (transient && !retriable
            ? ` — this was a ${method}, so it was NOT retried: it may or may not have been applied. Check the PR before trying again.`
            : "")
      );
    }

    if ((res.status === 429 || res.status >= 500) && retriable && attempt < MAX_ATTEMPTS - 1) {
      const retryAfter = Number(res.headers["retry-after"]);
      const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : null;
      await this._backoff(attempt, `HTTP ${res.status} on ${config.url}`, wait);
      return this._request(config, { attempt: attempt + 1 });
    }

    if (res.status >= 400) {
      const data = res.data;
      const raw =
        (data && data.error && data.error.message) ||
        (typeof data === "string" ? data : JSON.stringify(data));
      const detail = String(raw == null ? "" : raw).slice(0, 500);
      throw new BitbucketError({ method, url: config.url, status: res.status, detail });
    }
    return res;
  }

  // NOTE: log to stderr only. In stdio MCP mode stdout is the JSON-RPC channel.
  async _backoff(attempt, why, explicitMs) {
    // An explicit Retry-After is Bitbucket telling us exactly how long to wait;
    // clamping it to the generic cap just retries into the same rate limit.
    const wait = explicitMs
      ? Math.min(explicitMs, MAX_RETRY_AFTER_MS)
      : Math.min(2 ** attempt * 500 + Math.floor(Math.random() * 250), MAX_BACKOFF_MS);
    console.error(`[heimdall] ${why}; retrying in ${wait}ms (attempt ${attempt + 2}/${MAX_ATTEMPTS})`);
    await sleep(wait);
  }

  /*
   * Follow `next` links and collect all `values` across pages.
   * Returns { values, truncated } — truncated means the cap was hit and the
   * caller is looking at a PARTIAL list. It used to be set as an expando on the
   * returned array, which every caller destroyed with .map()/.filter(), so
   * truncation was silently invisible.
   *
   * `stopWhen(value)` short-circuits as soon as the caller has what it needs,
   * so a duplicate-marker check does not have to walk 4000 comments.
   */
  async _paginate(url, params, { maxPages = MAX_PAGES, stopWhen = null } = {}) {
    const values = [];
    let nextUrl = url;
    let nextParams = params;
    let pages = 0;
    let satisfied = false;

    while (nextUrl && pages < maxPages) {
      const res = await this._request({ method: "GET", url: nextUrl, params: nextParams });
      for (const v of res.data.values || []) {
        values.push(v);
        if (stopWhen && stopWhen(v)) {
          satisfied = true;
          break;
        }
      }
      if (satisfied) return { values, truncated: false };
      nextUrl = res.data.next || null;
      nextParams = undefined; // `next` is a fully-formed URL
      pages += 1;
    }

    const truncated = Boolean(nextUrl);
    if (truncated) console.error(`[heimdall] pagination stopped at ${maxPages} pages for ${url}`);
    return { values, truncated };
  }

  // --- pull requests -------------------------------------------------------

  // All list methods return { values, truncated }.
  async listOpenPullRequests() {
    return this._paginate(`${this.repoPath}/pullrequests`, {
      state: "OPEN",
      pagelen: 50,
      fields: FIELDS.pullRequests,
    });
  }

  async getPullRequest(id) {
    const res = await this._request({ method: "GET", url: `${this.repoPath}/pullrequests/${id}` });
    return res.data;
  }

  /*
   * Just enough of the PR to answer "what commit is it on right now?".
   * Called before every cached-diff read, so it is projected down to a few
   * hundred bytes rather than the full PR object.
   */
  async getSourceCommit(id) {
    const res = await this._request({
      method: "GET",
      url: `${this.repoPath}/pullrequests/${id}`,
      params: { fields: "id,state,title,source.commit.hash" },
    });
    return res.data;
  }

  // Returns the raw unified diff as text (NOT JSON).
  async getDiff(id, { path } = {}) {
    const res = await this._request({
      method: "GET",
      url: `${this.repoPath}/pullrequests/${id}/diff`,
      params: path ? { path } : undefined,
      responseType: "text",
      // Prevent axios from trying to JSON-parse the plain-text diff.
      transformResponse: [(data) => data],
    });
    return res.data;
  }

  // Diff for a single file — the way to review a PR too large for one diff.
  async getFileDiff(id, path) {
    return this.getDiff(id, { path });
  }

  // JSON list of changed files. Bitbucket clamps pagelen to 100.
  async getDiffstat(id) {
    return this._paginate(`${this.repoPath}/pullrequests/${id}/diffstat`, {
      pagelen: 100,
      fields: FIELDS.diffstat,
    });
  }

  // Files that conflict with the destination branch: [{ path, scenario, message }].
  // Empty when the PR merges cleanly.
  async getConflicts(id) {
    return this._paginate(`${this.repoPath}/pullrequests/${id}/conflicts`);
  }

  async listCommits(id) {
    return this._paginate(
      `${this.repoPath}/pullrequests/${id}/commits`,
      { pagelen: 50, fields: FIELDS.commits },
      { maxPages: 4 }
    );
  }

  // Full file contents at a given commit (for in-file context).
  async getFileAtCommit(commitHash, path) {
    const res = await this._request({
      method: "GET",
      url: `${this.repoPath}/src/${encodeURIComponent(commitHash)}/${encodePath(path)}`,
      responseType: "text",
      transformResponse: [(data) => data],
    });
    return res.data;
  }

  async listComments(id) {
    return this._paginate(`${this.repoPath}/pullrequests/${id}/comments`, {
      pagelen: 100,
      fields: FIELDS.comments,
    });
  }

  /*
   * Does any comment on this PR contain `needle`? Used for the duplicate-review
   * check, which only needs a yes/no.
   *
   * This is deliberately NOT cached: comments are mutable by other people at any
   * moment, and a stale answer here means posting a second review. Instead it is
   * made cheap — a minimal field projection, and paging stops at the first hit.
   */
  async findCommentContaining(id, needle) {
    const { values, truncated } = await this._paginate(
      `${this.repoPath}/pullrequests/${id}/comments`,
      { pagelen: 100, fields: "next,values.id,values.content.raw,values.created_on,values.deleted" },
      { stopWhen: (c) => !c.deleted && typeof c.content?.raw === "string" && c.content.raw.includes(needle) }
    );
    const hit = values.find((c) => !c.deleted && typeof c.content?.raw === "string" && c.content.raw.includes(needle));
    return { comment: hit || null, truncated };
  }

  // body: { raw: string, inline?: { path, to } }
  async postComment(id, { raw, inline }) {
    const content = { content: { raw } };
    if (inline) content.inline = inline;
    const res = await this._request({
      method: "POST",
      url: `${this.repoPath}/pullrequests/${id}/comments`,
      data: content,
      headers: { "Content-Type": "application/json" },
    });
    return res.data;
  }

  // Update fields of an open PR (e.g. { title, description }). Needs pullrequest:write.
  async updatePullRequest(id, fields) {
    const res = await this._request({
      method: "PUT",
      url: `${this.repoPath}/pullrequests/${id}`,
      data: fields,
      headers: { "Content-Type": "application/json" },
    });
    return res.data;
  }

  // --- code search ---------------------------------------------------------

  // Workspace code search — used to find callers of a changed export.
  // Requires a WORKSPACE-scoped token; a repository access token gets 403.
  async searchCode(query, { limit = 25, thisRepoOnly = true } = {}) {
    const q = thisRepoOnly ? `repo:${this.repoSlug} ${query}` : query;
    const res = await this._request({
      method: "GET",
      url: `${API_BASE}/workspaces/${encodeURIComponent(this.workspace)}/search/code`,
      params: { search_query: q, pagelen: Math.min(limit, 100), fields: "+values.file.path" },
    });
    return res.data;
  }
}

module.exports = { BitbucketClient, BitbucketError, encodePath, API_BASE };
