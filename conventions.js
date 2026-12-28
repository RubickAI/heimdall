const fs = require("fs");
const path = require("path");

// Repos reviewed with the frontend profile: any slug that looks like a frontend,
// plus the ones named in BITBUCKET_FRONTEND_REPOS (comma-separated slugs).

// Read once. The env var is fixed for the life of the process, and re-splitting
// it per call showed up on the hot path (isFrontend runs per repo, per request).
const FRONTEND_REPOS = process.env.BITBUCKET_FRONTEND_REPOS
  ? process.env.BITBUCKET_FRONTEND_REPOS.split(",").map((s) => s.trim()).filter(Boolean)
  : [];

function frontendRepos() {
  return FRONTEND_REPOS;
}

function isFrontend(repoSlug) {
  if (!repoSlug) return false;
  return FRONTEND_REPOS.includes(repoSlug) || /front[-_]?end/i.test(repoSlug);
}

/*
 * Conventions are static files bundled with the server, so they are read once
 * and cached per profile. This used to be a readFileSync on every start_review
 * and every get_review_conventions, which blocks the stdio event loop (and any
 * in-flight HTTP) for the duration of the read.
 */
const CACHE = new Map(); // profile -> text

function read(file) {
  return fs.readFileSync(path.join(__dirname, file), "utf8");
}

function buildProfile(profile) {
  const base = read("conventions.md");
  if (profile !== "frontend") return base;
  const fe = path.join(__dirname, "conventions.frontend.md");
  if (fs.existsSync(fe)) return base + "\n\n" + fs.readFileSync(fe, "utf8");
  return base;
}

/*
 * Per-repo facts — instance count, large collections, their indexes — from
 * facts/<slug>.md, when that file exists. Without them the reviewer cannot tell
 * a multi-million-document collection from a small one, or know a cron runs on several instances.
 */
// Unlike the conventions, facts files may be refreshed while the server runs,
// so the cache is keyed on the file's mtime and re-read when it changes.
const FACTS = new Map(); // slug -> { mtimeMs, text } (text "" when the repo has no facts file)

function loadFacts(repoSlug) {
  if (!repoSlug) return "";
  const file = path.join(__dirname, "facts", `${repoSlug}.md`);
  const mtimeMs = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? null;
  const cached = FACTS.get(repoSlug);
  if (cached && cached.mtimeMs === mtimeMs) return cached.text;
  const text = mtimeMs === null ? "" : fs.readFileSync(file, "utf8");
  FACTS.set(repoSlug, { mtimeMs, text });
  return text;
}

// Base conventions, plus the frontend section for frontend repos, plus the repo's facts.
function loadConventions(repoSlug) {
  const profile = isFrontend(repoSlug) ? "frontend" : "backend";
  let text = CACHE.get(profile);
  if (text === undefined) {
    text = buildProfile(profile);
    CACHE.set(profile, text);
  }
  const facts = loadFacts(repoSlug);
  return facts ? `${text}\n\n${facts}` : text;
}

// Test hook — drops the memoised text so a fixture change is picked up.
function clearCache() {
  CACHE.clear();
  FACTS.clear();
}

module.exports = { loadConventions, loadFacts, isFrontend, frontendRepos, clearCache };
