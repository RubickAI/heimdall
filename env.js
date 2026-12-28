/*
 * Single place that loads configuration from .env.
 *
 * Every entry point (index.js, mcp-server.mjs) requires this FIRST, before any
 * module that reads process.env.
 *
 * Resolution:
 *   1. HEIMDALL_ENV_FILE, if set (absolute path, or relative to this folder).
 *   2. <this folder>/.env
 *
 * The path is resolved relative to THIS file, never the caller's cwd: Claude
 * Desktop launches the MCP server from an arbitrary directory, and cron runs
 * index.js from wherever the crontab says.
 *
 * Variables already present in the real environment win over the file
 * (dotenv's default), so CI / cron can override a single value without editing
 * .env.
 *
 * Nothing is written to stdout: the MCP server speaks JSON-RPC on stdout and a
 * stray log line there corrupts the protocol. Diagnostics go to stderr.
 */
const fs = require("fs");
const path = require("path");
const dotenv = require("dotenv");

const ROOT = __dirname;

function resolveEnvPath() {
  const override = process.env.HEIMDALL_ENV_FILE;
  if (override) return path.isAbsolute(override) ? override : path.join(ROOT, override);
  return path.join(ROOT, ".env");
}

const envPath = resolveEnvPath();
let loaded = false;

if (fs.existsSync(envPath)) {
  const result = dotenv.config({ path: envPath, quiet: true });
  if (result.error) {
    console.error(`[heimdall] could not parse ${envPath}: ${result.error.message}`);
  } else {
    loaded = true;
  }
} else {
  console.error(
    `[heimdall] no .env found at ${envPath} — copy .env.example to .env and fill it in ` +
      `(or set HEIMDALL_ENV_FILE). Falling back to the process environment only.`
  );
}

module.exports = { envPath, loaded, ROOT };
