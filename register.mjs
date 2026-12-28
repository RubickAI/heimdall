#!/usr/bin/env node
/*
 * Register HEIMDALL (Bitbucket PR reviewer) as a LOCAL (stdio) MCP server with
 * Claude Desktop ("Cowork") and, if available, the Claude Code CLI.
 *
 * Usage:
 *   npm run register      (or: node register.mjs)
 *
 * The server reads BITBUCKET_* and (optionally) REVIEW_MODEL from this
 * project's .env itself (see env.js), so no secrets are written into the Desktop config.
 *
 * After running: FULLY QUIT and reopen Claude Desktop (a reload is not enough).
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const NAME = "heimdall";
const here = dirname(fileURLToPath(import.meta.url));
const serverPath = join(here, "mcp-server.mjs");
const DESKTOP_CFG = join(homedir(), "Library", "Application Support", "Claude", "claude_desktop_config.json");

function readJson(path) {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    console.error(`✗ Could not parse ${path}: ${e.message}`);
    process.exit(1);
  }
}

const desktop = readJson(DESKTOP_CFG) || {};
desktop.mcpServers = desktop.mcpServers || {};
desktop.mcpServers[NAME] = { command: "node", args: [serverPath] };
writeFileSync(DESKTOP_CFG, JSON.stringify(desktop, null, 2) + "\n");
console.log(`✓ Wrote mcpServers.${NAME} -> node ${serverPath}`);
console.log(`  in ${DESKTOP_CFG}`);

// Also register with the Claude Code CLI if it's installed.
spawnSync("claude", ["mcp", "remove", NAME, "--scope", "user"], { stdio: "ignore" });
const add = spawnSync("claude", ["mcp", "add", "--scope", "user", NAME, "node", serverPath], {
  stdio: "inherit",
});
if (add.status === 0) console.log("✓ Registered with Claude Code CLI.");
else console.log("• Skipped Claude Code CLI (the `claude` CLI may not be installed).");

console.log("\nNext: FULLY QUIT and reopen Claude Desktop, then look for the tools/hammer icon.");
console.log('Then start a chat and run the "review_pull_request" prompt, or ask: "Review the open PRs".');
