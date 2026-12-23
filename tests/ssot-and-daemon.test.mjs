import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { startMemoryDaemon } from '../src/memory-daemon.mjs';
import {
  getSsotItem,
  importLegacyKbMarkdownDir,
  initSsotStore,
  recordDecision,
  searchSsot,
  supersedeDecision,
} from '../src/ssot-store.mjs';
import { getThreadContext } from '../src/thread-context.mjs';
import {
  buildTurn1SsotDigest,
  isMemoryDisabledForContext,
  setThreadMemoryDisabled,
} from '../src/thread-policy.mjs';
import { INDEX_SCHEMA_SQL, normalizeText, tokenizeForIndex } from '../src/vendor/t3-history.mjs';

function sendRpc(child, msg) {
  return new Promise((resolvePromise, rejectPromise) => {
    let buf = '';
    const onData = (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed.id === msg.id) {
            child.stdout.off('data', onData);
            resolvePromise(parsed);
            return;
          }
        } catch {
          // wait for full JSON line
        }
      }
    };
    child.stdout.on('data', onData);
    child.once('error', rejectPromise);
    child.stdin.write(`${JSON.stringify(msg)}\n`);
  });
}

function buildSyntheticHistoryDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(INDEX_SCHEMA_SQL);
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('schema_version', '1');
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('message_count', '3');
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('thread_count', '1');

  const rows = [
    ['m1', 'th-oss-12345678', 'proj-1', 'BackendApp', 'user', '2026-12-22T10:00:00Z', 'ローカル検索エンドポイントのポート番号は？'],
    ['m2', 'th-oss-12345678', 'proj-1', 'BackendApp', 'assistant', '2026-12-22T10:01:00Z', '127.0.0.1:8888/search で待ち受けています。APIキー sk-proj-1234567890abcdefghijklmnop はマスク対象です。'],
    ['m3', 'th-oss-12345678', 'proj-1', 'BackendApp', 'user', '2026-12-22T10:02:00Z', '了解しました。'],
  ];

  const insMsg = db.prepare(
    'INSERT INTO messages (id, message_id, thread_id, project_id, project_title, role, created_at, updated_at, text, norm_text, char_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const insFts = db.prepare('INSERT INTO messages_fts (rowid, text_tokens, meta_tokens) VALUES (?, ?, ?)');
  const insDf = db.prepare('INSERT OR REPLACE INTO token_df (token, df) VALUES (?, ?)');

  rows.forEach(([mid, tid, pid, ptitle, role, ts, text], idx) => {
    const rowid = idx + 1;
    const norm = normalizeText(text);
    const toks = tokenizeForIndex(text);
    insMsg.run(rowid, mid, tid, pid, ptitle, role, ts, ts, text, norm, text.length);
    insFts.run(rowid, toks.join(' '), 'backendapp');
    for (const tok of new Set(toks)) insDf.run(tok, 1);
  });
  db.close();
}

test('Tier 1 SSOT & Tier 3 Context: synthetic Markdown import, word-boundary search, redaction & supersede', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'oss-ssot-test-'));
  try {
    const storeDir = join(tmp, 'store');
    const kbDir = join(tmp, 'legacy-kb');
    mkdirSync(kbDir, { recursive: true });

    writeFileSync(
      join(kbDir, 'architecture.md'),
      [
        '# Architecture Decisions',
        '',
        '## db-storage-fts5',
        '',
        '- id: db-storage-fts5',
        '- project: architecture',
        '- title: Use SQLite FTS5 + Markdown SSOT',
        '- status: confirmed',
        '- confirmed: 2026-12-22',
        '- source: docs/ADR-001.md',
        '- tags: sqlite, fts5, storage',
        '',
        'Use built-in node:sqlite FTS5 for zero-dependency indexing. Video decode pipeline stays separate.',
        '',
      ].join('\n'),
      'utf8',
    );

    await initSsotStore(storeDir);
    const imp = await importLegacyKbMarkdownDir(storeDir, kbDir);
    assert.equal(imp.importedCount, 1);
    const impAgain = await importLegacyKbMarkdownDir(storeDir, kbDir);
    assert.equal(impAgain.importedCount, 0);

    // Word boundary check: 'Code' must not match 'decode'
    const falseHits = searchSsot(storeDir, 'Code');
    assert.equal(falseHits.length, 0);

    const realHits = searchSsot(storeDir, 'SQLite FTS5');
    assert.equal(realHits.length, 1);
    assert.equal(realHits[0].id, 'db-storage-fts5');

    // Record + secret redaction + supersede
    const rec = await recordDecision(storeDir, {
      id: 'cache-ttl-v1',
      topic: 'backend',
      category: 'config',
      title: 'Session cache TTL 30m',
      summary: 'TTL=30m. Secret sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456 must never leak.',
    });
    assert.ok(!rec.item.body.includes('sk-proj-ABCDEF'));
    assert.ok(rec.item.body.includes('[REDACTED]'));

    await supersedeDecision(storeDir, {
      targetId: 'cache-ttl-v1',
      reason: 'Replaced by 60m policy',
    });
    assert.equal(getSsotItem(storeDir, 'cache-ttl-v1').status, 'deprecated');
    assert.equal(searchSsot(storeDir, 'Session cache TTL').length, 0);

    // Tier 3 context verification
    const histDb = join(tmp, 't3-history.sqlite');
    buildSyntheticHistoryDb(histDb);
    const ctx = getThreadContext({
      threadId: '12345678',
      query: '8888',
      window: 1,
      historyDbPath: histDb,
    });
    assert.equal(ctx.found, true);
    assert.equal(ctx.messages.length, 3);
    assert.ok(ctx.messages[1].text.includes('[REDACTED]'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('HTTP Daemon, Web Dashboard API contract, Turn-1 Digest, Policy & MCP/CLI E2E', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'oss-daemon-e2e-'));
  let daemon = null;
  let mcpChild = null;
  try {
    const storeDir = join(tmp, 'store');
    const clientDir = join(tmp, 'client');
    const histDir = join(tmp, 'history');
    mkdirSync(clientDir, { recursive: true });
    mkdirSync(histDir, { recursive: true });
    const histDb = join(histDir, 't3-history.sqlite');
    buildSyntheticHistoryDb(histDb);

    daemon = await startMemoryDaemon({
      storeDir,
      port: 0,
      host: '127.0.0.1',
      historyDbPath: histDb,
      clientDirs: [clientDir],
      debounceMs: 20,
    });

    const base = `http://127.0.0.1:${daemon.port}`;

    // 1. Standalone browser dashboard HTML
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const htmlText = await htmlRes.text();
    assert.match(htmlText, /<!DOCTYPE html>/i);
    assert.match(htmlText, /Babelea Memory Console/);

    // 2. Record SSOT rule via REST API (matching web-dashboard.mjs payload)
    const recRes = await fetch(`${base}/api/ssot/record`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'api-port-rule',
        title: 'Internal RPC Port 18796',
        topic: 'backend-app',
        category: 'config',
        summary: 'Bind local daemon on 127.0.0.1:18796 by default.',
        details: 'Override via --host 0.0.0.0 only on trusted tailnets.',
        tags: ['rpc', 'port'],
      }),
    }).then((r) => r.json());
    assert.equal(recRes.ok, true);
    assert.equal(recRes.item.id, 'api-port-rule');
    assert.ok(existsSync(join(clientDir, 't3-memory-state.json')));

    // 3. List SSOT via GET /api/ssot
    const listActive = await fetch(`${base}/api/ssot`).then((r) => r.json());
    assert.equal(listActive.items.length, 1);
    assert.equal(listActive.items[0].id, 'api-port-rule');

    // 4. Turn-1 digest simulator (matching topic / prompt -> <= 300 tokens; unrelated -> 0 tokens)
    const digestHit = await fetch(`${base}/api/digest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        cwd: '/tmp/workspaces/backend-app',
        prompt: 'RPC port 設定を確認したい',
        maxTokens: 300,
      }),
    }).then((r) => r.json());
    assert.equal(digestHit.ok, true);
    assert.ok(digestHit.tokens > 0 && digestHit.tokens <= 300);
    assert.match(digestHit.digest, /18796/);

    const digestMiss = await fetch(`${base}/api/digest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        cwd: '/tmp',
        prompt: '今日の天気は？',
        maxTokens: 300,
      }),
    }).then((r) => r.json());
    assert.equal(digestMiss.digest, '');
    assert.equal(digestMiss.tokens, 0);

    // 5. Federated recall endpoint (POST /api/recall)
    const recallRes = await fetch(`${base}/api/recall`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '18796', depth: 'standard' }),
    }).then((r) => r.json());
    assert.equal(recallRes.ok, true);
    assert.match(recallRes.text, /Internal RPC Port 18796/);

    // 6. Opt-out policy enforcement across daemon + MCP server + babelea-mem CLI
    await fetch(`${base}/api/thread-policy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ threadId: 'th-blocked-1', cwd: join(tmp, 'private-proj'), disabled: true }),
    });

    assert.equal(
      isMemoryDisabledForContext({ storeDir, threadId: 'th-blocked-1', cwd: tmp }).disabled,
      true,
    );
    assert.equal(
      buildTurn1SsotDigest({ storeDir, threadId: 'th-blocked-1', prompt: '18796' }).digest,
      '',
    );

    mcpChild = spawn(process.execPath, ['src/mcp-server.mjs', '--store', storeDir], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, T3_THREAD_ID: 'th-blocked-1', BABELEA_HISTORY_DB: histDb },
    });
    const initRpc = await sendRpc(mcpChild, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05' },
    });
    assert.equal(initRpc.result.serverInfo.version, '1.0.0');

    const blockedRpc = await sendRpc(mcpChild, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'memory_recall', arguments: { query: '18796' } },
    });
    assert.equal(blockedRpc.result.structuredContent.blocked, true);

    // Re-enable policy and confirm MCP recall + supersede via web-dashboard payload (`id` + `supersededBy`)
    await fetch(`${base}/api/thread-policy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ threadId: 'th-blocked-1', cwd: join(tmp, 'private-proj'), disabled: false }),
    });

    const unblockedRpc = await sendRpc(mcpChild, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'memory_recall', arguments: { query: '18796' } },
    });
    assert.equal(unblockedRpc.result.structuredContent.hit, true);

    const supRes = await fetch(`${base}/api/ssot/supersede`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'api-port-rule', reason: 'Moved to Unix socket' }),
    }).then((r) => r.json());
    assert.equal(supRes.ok, true);

    const afterSup = await fetch(`${base}/api/ssot`).then((r) => r.json());
    assert.equal(afterSup.items.length, 0);
    const withSup = await fetch(`${base}/api/ssot?includeSuperseded=1`).then((r) => r.json());
    assert.equal(withSup.items.length, 1);
    assert.equal(withSup.items[0].superseded, true);

    // 7. babelea-mem CLI smoke check
    const cliBin = resolve('bin/babelea-mem.mjs');
    chmodSync(cliBin, 0o755);
    const statsOut = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'stats', '--store', storeDir, '--history-db', histDb], {
        encoding: 'utf8',
      }),
    );
    assert.equal(statsOut.tier1_ssot.supersededItems, 1);
  } finally {
    if (mcpChild && !mcpChild.killed) mcpChild.kill();
    if (daemon) await daemon.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
