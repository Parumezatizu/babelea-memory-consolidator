import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { renderDashboardHtml } from "../src/web-dashboard.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOOK_PATH = path.resolve(HERE, "../integrations/claude-code/turn1-digest-hook.mjs");

function cleanupFlag(sessionKey) {
  const hash = crypto.createHash("sha256").update(sessionKey).digest("hex").slice(0, 24);
  const flagPath = path.join(os.tmpdir(), `babelea-cc-turn1-${hash}.flag`);
  try {
    fs.unlinkSync(flagPath);
  } catch {
    // ignore
  }
}

function runHook({ daemonUrl, input }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOOK_PATH], {
      env: {
        ...process.env,
        BABELEA_DAEMON_URL: daemonUrl,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.write(JSON.stringify(input));
    child.stdin.end();
  });
}

test("renderDashboardHtml produces valid self-contained HTML with valid JS and API wiring", () => {
  const html = renderDashboardHtml({ title: 'Babelea <Console> "Test"', lang: "ja" });
  assert.match(html, /^<!DOCTYPE html>/);
  // Title must be HTML-escaped (no raw <Console> tag).
  assert.ok(!html.includes("<Console>"), "title should be escaped");
  assert.ok(html.includes("&lt;Console&gt;"), "title should contain escaped brackets");
  // Zero external CDN / script src dependencies.
  assert.ok(!/<script[^>]+src=/i.test(html), "no external script tags allowed");
  assert.ok(!/<link[^>]+href=["']https?:/i.test(html), "no external stylesheet links allowed");

  // Required API endpoint wiring.
  for (const endpoint of [
    "/api/health",
    "/api/state",
    "/api/sync",
    "/api/ssot",
    "/api/ssot/record",
    "/api/ssot/supersede",
    "/api/recall",
    "/api/digest",
    "/api/thread-policy",
  ]) {
    assert.ok(html.includes(endpoint), `missing API endpoint: ${endpoint}`);
  }

  // Inline script syntax validation.
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, "inline <script> block must exist");
  assert.doesNotThrow(() => new Function(scriptMatch[1]), "inline script must parse cleanly");

  // No window.prompt / window.alert usage.
  assert.ok(!scriptMatch[1].includes("window.prompt"), "must not use window.prompt");
  assert.ok(!scriptMatch[1].includes("window.alert"), "must not use window.alert");
  // Uses textContent for safe DOM rendering.
  assert.ok(scriptMatch[1].includes("textContent"), "must use textContent for XSS safety");
});

test("turn1-digest-hook handles Turn 1, Turn 2 KV guard, empty digest, opt-out, and offline daemon", async () => {
  const receivedPolicy = [];
  const receivedDigest = [];

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};

    if (req.url === "/api/thread-policy") {
      receivedPolicy.push(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.url === "/api/digest") {
      receivedDigest.push(body);
      res.writeHead(200, { "content-type": "application/json" });
      if (String(body.prompt || "").includes("unrelated")) {
        res.end(JSON.stringify({ ok: true, digest: "" }));
      } else {
        res.end(JSON.stringify({ ok: true, digest: "- [db/port] Use port 5542." }));
      }
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const daemonUrl = `http://127.0.0.1:${address.port}`;

  const s1 = `test-turn1-${crypto.randomUUID()}`;
  const s2 = `test-empty-${crypto.randomUUID()}`;
  const s3 = `test-optout-${crypto.randomUUID()}`;
  const s4 = `test-offline-${crypto.randomUUID()}`;
  cleanupFlag(s1);
  cleanupFlag(s2);
  cleanupFlag(s3);
  cleanupFlag(s4);

  try {
    // 1. First turn with relevant prompt outputs <memory_ssot_digest>.
    const r1 = await runHook({
      daemonUrl,
      input: { session_id: s1, cwd: "/tmp/proj", prompt: "What DB port?" },
    });
    assert.equal(r1.code, 0);
    assert.equal(r1.stderr, "");
    assert.equal(r1.stdout, "<memory_ssot_digest>\n- [db/port] Use port 5542.\n</memory_ssot_digest>\n");
    assert.equal(receivedDigest.length, 1);

    // 2. Second turn for the same session_id outputs 0 bytes and does not call /api/digest.
    const r2 = await runHook({
      daemonUrl,
      input: { session_id: s1, cwd: "/tmp/proj", prompt: "Follow-up question" },
    });
    assert.equal(r2.code, 0);
    assert.equal(r2.stdout, "");
    assert.equal(receivedDigest.length, 1);

    // 3. Unrelated prompt (empty digest) outputs 0 bytes.
    const r3 = await runHook({
      daemonUrl,
      input: { session_id: s2, cwd: "/tmp/proj", prompt: "unrelated weather question" },
    });
    assert.equal(r3.code, 0);
    assert.equal(r3.stdout, "");
    assert.equal(receivedDigest.length, 2);

    // 4. Opt-out marker notifies /api/thread-policy and outputs 0 bytes.
    const r4 = await runHook({
      daemonUrl,
      input: { session_id: s3, cwd: "/tmp/priv", prompt: "Please skip memory #no-memory" },
    });
    assert.equal(r4.code, 0);
    assert.equal(r4.stdout, "");
    assert.equal(receivedPolicy.length, 1);
    assert.equal(receivedPolicy[0].disabled, true);
    assert.equal(receivedPolicy[0].threadId, s3);

    // 5. Offline daemon fails open cleanly with exit 0 and 0 bytes.
    await new Promise((resolve) => server.close(resolve));
    const r5 = await runHook({
      daemonUrl,
      input: { session_id: s4, cwd: "/tmp/proj", prompt: "Any prompt" },
    });
    assert.equal(r5.code, 0);
    assert.equal(r5.stdout, "");
    assert.equal(r5.stderr, "");
  } finally {
    try {
      server.close();
    } catch {
      // already closed
    }
    cleanupFlag(s1);
    cleanupFlag(s2);
    cleanupFlag(s3);
    cleanupFlag(s4);
  }
});