#!/usr/bin/env node
/**
 * Claude Code Stop hook for Babelea Memory Consolidator.
 * - First tries a non-blocking POST /api/sync (wait: false) to the local daemon.
 * - If the daemon is unreachable, spawns a detached background `cli.mjs sync`
 *   process and exits 0 immediately so the CLI stays snappy.
 */
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DAEMON_URL = (process.env.BABELEA_DAEMON_URL || "http://127.0.0.1:18796").replace(/\/+$/, "");
const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = process.env.BABELEA_CLI_PATH || path.resolve(HERE, "../../src/cli.mjs");
const STORE_DIR =
  process.env.BABELEA_STORE_DIR ||
  path.join(os.homedir(), ".local", "share", "babelea-consolidated", "default");
const INPUT_DIR = process.env.BABELEA_CLAUDE_PROJECTS_DIR || path.join(os.homedir(), ".claude", "projects");

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  let payload = {};
  try {
    const raw = await readStdin();
    if (raw.trim()) payload = JSON.parse(raw);
  } catch {
    payload = {};
  }

  const threadId = typeof payload?.session_id === "string" ? payload.session_id.trim() : undefined;
  const cwd = typeof payload?.cwd === "string" ? payload.cwd.trim() : process.cwd();

  try {
    const res = await fetch(`${DAEMON_URL}/api/sync`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        reason: "claude-code-stop",
        wait: false,
        threadId,
        cwd,
      }),
      signal: AbortSignal.timeout(400),
    });
    if (res.ok) return;
  } catch {
    // Fall through to detached CLI sync
  }

  try {
    const child = spawn(
      process.execPath,
      [CLI_PATH, "sync", "--input", INPUT_DIR, "--format", "claude-code", "--store", STORE_DIR, "--max-threads", "10"],
      {
        detached: true,
        stdio: "ignore",
      }
    );
    child.unref();
  } catch {
    // Fail open silently
  }
}

main().catch(() => {});