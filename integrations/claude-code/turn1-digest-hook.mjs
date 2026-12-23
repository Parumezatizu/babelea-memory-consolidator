#!/usr/bin/env node
/**
 * Claude Code UserPromptSubmit hook for Babelea Memory Consolidator.
 * - Reads { session_id, cwd, prompt } from stdin.
 * - If prompt contains an unquoted #no-memory / /no-memory marker, notifies the
 *   daemon opt-out policy endpoint and exits 0 with empty stdout.
 * - Injects a <=300-token <memory_ssot_digest> ONLY on Turn 1 per session_id
 *   (guarded by a lightweight flag file in os.tmpdir() to protect KV cache).
 * - Fails open silently (exit 0, 0 bytes stdout) when the daemon is offline or
 *   when no relevant rules exist for the prompt.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DAEMON_URL = (process.env.BABELEA_DAEMON_URL || "http://127.0.0.1:18796").replace(/\/+$/, "");
const OPT_OUT_MARKERS = ["#no-memory", "/no-memory"];

function stripQuotedAndCodeSpans(raw) {
  return String(raw || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/^\s*>.*$/gm, " ")
    .replace(/「[^」\n]{1,40}」|『[^』\n]{1,40}』|"[^"\n]{1,40}"|'[^'\n]{1,40}'/g, " ");
}

function hasOptOutMarker(rawPrompt) {
  const cleaned = stripQuotedAndCodeSpans(rawPrompt);
  for (const marker of OPT_OUT_MARKERS) {
    const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(?:^|[\\s、。（(])${escaped}(?=$|[\\s、。）)!?！？.])`);
    if (re.test(cleaned)) return true;
  }
  return false;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function getFlagPath(sessionKey) {
  const hash = crypto.createHash("sha256").update(sessionKey).digest("hex").slice(0, 24);
  return path.join(os.tmpdir(), `babelea-cc-turn1-${hash}.flag`);
}

function claimTurn1Flag(sessionKey) {
  const flagPath = getFlagPath(sessionKey);
  try {
    const fd = fs.openSync(flagPath, "wx");
    fs.writeSync(fd, String(Date.now()));
    fs.closeSync(fd);
    return true;
  } catch (err) {
    if (err && err.code === "EEXIST") return false;
    return false;
  }
}

async function main() {
  let raw = "";
  try {
    raw = await readStdin();
  } catch {
    return;
  }
  if (!raw.trim()) return;

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return;
  }
  if (!payload || typeof payload !== "object") return;

  const sessionId = typeof payload.session_id === "string" ? payload.session_id.trim() : "";
  const cwd = typeof payload.cwd === "string" ? payload.cwd.trim() : process.cwd();
  const prompt = typeof payload.prompt === "string" ? payload.prompt : "";

  if (hasOptOutMarker(prompt)) {
    try {
      await fetch(`${DAEMON_URL}/api/thread-policy`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          threadId: sessionId || undefined,
          cwd,
          disabled: true,
          reason: "claude-code-hook",
        }),
        signal: AbortSignal.timeout(350),
      });
    } catch {
      // Fail open silently
    }
    return;
  }

  const sessionKey = sessionId || cwd || "default";
  if (!claimTurn1Flag(sessionKey)) {
    return;
  }

  let data;
  try {
    const res = await fetch(`${DAEMON_URL}/api/digest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        threadId: sessionId || undefined,
        cwd,
        prompt: prompt.slice(0, 1200),
        maxTokens: 300,
      }),
      signal: AbortSignal.timeout(350),
    });
    if (!res.ok) return;
    data = await res.json();
  } catch {
    return;
  }

  if (!data || data.disabled === true) return;
  const digest = typeof data.digest === "string" ? data.digest.trim() : "";
  if (!digest) return;

  process.stdout.write(`<memory_ssot_digest>\n${digest}\n</memory_ssot_digest>\n`);
}

main().catch(() => {});