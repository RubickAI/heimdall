const fs = require("fs");
const path = require("path");

// Per-repo token env var name for a slug, e.g. "repo-a" -> BITBUCKET_TOKEN_REPO_A.
function tokenEnvName(slug) {
  return "BITBUCKET_TOKEN_" + String(slug).toUpperCase().replace(/[^A-Z0-9]+/g, "_");
}

// A repo's token: its own BITBUCKET_TOKEN_<SLUG> if set, else the shared one.
function tokenForSlug(slug) {
  return process.env[tokenEnvName(slug)] || process.env.BITBUCKET_ACCESS_TOKEN;
}

// Resolve the list of repositories to review, from (in priority order):
//   1. repos.json in this folder (advanced: per-repo workspace/slug/token)
//   2. BITBUCKET_REPOS env — comma-separated "slug" or "workspace/slug" entries
//   3. single BITBUCKET_WORKSPACE + BITBUCKET_REPO_SLUG (backward compatible)
//
// Each repo's token resolves to (highest priority first):
//   per-repo BITBUCKET_TOKEN_<SLUG>  ->  shared BITBUCKET_ACCESS_TOKEN.
// A Repository Access Token covers one repo, so give each repo its own
// BITBUCKET_TOKEN_<SLUG> when you can't use a Workspace Access Token.
//
// Returns: [{ workspace, repoSlug, accessToken, key }]  (key = "workspace/slug")
function resolveRepos() {
  const sharedToken = process.env.BITBUCKET_ACCESS_TOKEN;
  const defaultWorkspace = process.env.BITBUCKET_WORKSPACE;
  let entries = [];

  const reposJsonPath = path.join(__dirname, "repos.json");
  if (fs.existsSync(reposJsonPath)) {
    const parsed = JSON.parse(fs.readFileSync(reposJsonPath, "utf8"));
    if (!Array.isArray(parsed)) throw new Error("repos.json must be a JSON array");
    entries = parsed.map((r) => {
      const repoSlug = r.repoSlug || r.repo_slug || r.slug;
      return {
        workspace: r.workspace || defaultWorkspace,
        repoSlug,
        accessToken: r.accessToken || r.access_token || tokenForSlug(repoSlug),
      };
    });
  } else if (process.env.BITBUCKET_REPOS) {
    entries = process.env.BITBUCKET_REPOS.split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((entry) => {
        const slash = entry.indexOf("/");
        const workspace = slash === -1 ? defaultWorkspace : entry.slice(0, slash);
        const repoSlug = slash === -1 ? entry : entry.slice(slash + 1);
        return { workspace, repoSlug, accessToken: tokenForSlug(repoSlug) };
      });
  } else if (defaultWorkspace && process.env.BITBUCKET_REPO_SLUG) {
    const repoSlug = process.env.BITBUCKET_REPO_SLUG;
    entries = [{ workspace: defaultWorkspace, repoSlug, accessToken: tokenForSlug(repoSlug) }];
  }

  if (!entries.length) {
    throw new Error(
      "No repositories configured. Set BITBUCKET_REPOS (comma-separated 'workspace/slug'), " +
        "or BITBUCKET_WORKSPACE + BITBUCKET_REPO_SLUG, or add a repos.json."
    );
  }

  for (const e of entries) {
    if (!e.workspace) throw new Error(`Repo "${e.repoSlug}" has no workspace (set BITBUCKET_WORKSPACE or qualify it as 'workspace/slug').`);
    if (!e.repoSlug) throw new Error("A configured repo is missing its slug.");
    if (!e.accessToken)
      throw new Error(
        `Repo "${e.workspace}/${e.repoSlug}" has no token. Set ${tokenEnvName(e.repoSlug)} (per-repo) or BITBUCKET_ACCESS_TOKEN (shared).`
      );
    e.key = `${e.workspace}/${e.repoSlug}`;
  }

  const seen = new Set();
  return entries.filter((e) => (seen.has(e.key) ? false : (seen.add(e.key), true)));
}

module.exports = { resolveRepos, tokenEnvName };
