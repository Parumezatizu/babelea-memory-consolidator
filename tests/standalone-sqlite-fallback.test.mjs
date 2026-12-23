import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  compileStoreToBpack,
  hasBabeleaBinary,
  ingestEpisodes,
  initIsolatedStore,
  searchFederatedAsync,
  searchLayered,
} from '../src/babelea-bridge.mjs';
import { startMemoryDaemon } from '../src/memory-daemon.mjs';
import { runSleepConsolidation } from '../src/sleep-worker.mjs';
import { recallMemory, recordMemoryDecision } from '../src/unified-memory.mjs';

const MISSING_BIN = '/nonexistent/babelea-rust-binary-not-installed';

test('Standalone SQLite FTS5 mode works 100% without Rust babelea binary', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'oss-sqlite-only-'));
  let daemon = null;
  let mcpChild = null;
  try {
    assert.equal(hasBabeleaBinary(MISSING_BIN), false);

    const storeDir = join(tmp, 'store');
    const logsDir = join(tmp, 'logs');
    const logFile = join(tmp, 'claude-session.jsonl');

    writeFileSync(
      logFile,
      [
        JSON.stringify({
          sessionId: 'sess-standalone-1',
          uuid: 'u1',
          type: 'user',
          timestamp: '2026-12-22T01:00:00Z',
          message: {
            role: 'user',
            content: [{ type: 'text', text: 'PostgreSQLの本番ポートを5432から5542へ変更決定。OOM対策でキャッシュ上限は512MBにします。' }],
          },
        }),
        JSON.stringify({
          sessionId: 'sess-standalone-1',
          uuid: 'u2',
          type: 'assistant',
          timestamp: '2026-12-22T01:01:00Z',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: '了解しました。本番ポート5542・キャッシュ512MBで設定を反映しました。' }],
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const initRes = initIsolatedStore(storeDir, { babeleaBin: MISSING_BIN });
    assert.equal(initRes.babeleaAvailable, false);
    assert.equal(initRes.engine, 'sqlite-fts5');

    const syncRes = await runSleepConsolidation({
      inputPath: logFile,
      storeDir,
      babeleaBin: MISSING_BIN,
      ignoreBusy: true,
    });
    assert.equal(syncRes.processedThreads, 1);
    assert.ok(syncRes.ingestedEpisodes >= 1);
    assert.equal(syncRes.compiledBpack, false);

    const compRes = compileStoreToBpack(storeDir, { babeleaBin: MISSING_BIN });
    assert.equal(compRes.skipped, true);
    assert.equal(compRes.engine, 'sqlite-fts5');

    // Thesaurus expansion ('メモリ不足' -> OOM) works in pure sqlite-fts5 mode
    const l1 = searchLayered(storeDir, 'メモリ不足 512MB', {
      level: 'L1',
      budget: 256,
      babeleaBin: MISSING_BIN,
    });
    assert.equal(l1.hit, true);
    assert.equal(l1.searchEngine, 'sqlite-fts5');
    assert.match(l1.pack, /512MB/);

    const fed = await searchFederatedAsync(storeDir, 'PostgreSQL 5542', {
      level: 'L1',
      budget: 256,
      babeleaBin: MISSING_BIN,
    });
    assert.equal(fed.hit, true);
    assert.match(fed.pack, /5542/);

    // Tier 1 + Tier 2 unified recall without Rust binary
    await recordMemoryDecision(storeDir, {
      id: 'pg-port-ssot',
      topic: 'database',
      category: 'decision',
      title: 'Production PostgreSQL Port 5542',
      summary: 'Use port 5542 in production to avoid local container conflict on 5432.',
    });

    const prevEnv = process.env.BABELEA_BIN;
    process.env.BABELEA_BIN = MISSING_BIN;
    try {
      const recalled = recallMemory(storeDir, { query: 'PostgreSQL 5542' });
      assert.equal(recalled.hit, true);
      assert.equal(recalled.counts.tier1_ssot, 1);
      assert.ok(recalled.counts.tier2_episodes >= 1);
    } finally {
      if (prevEnv === undefined) delete process.env.BABELEA_BIN;
      else process.env.BABELEA_BIN = prevEnv;
    }

    // Daemon reports engine: 'sqlite-fts5'
    daemon = await startMemoryDaemon({
      storeDir,
      port: 0,
      host: '127.0.0.1',
      babeleaBin: MISSING_BIN,
      inputPath: logFile,
      clientDirs: [],
    });
    const health = await fetch(`http://127.0.0.1:${daemon.port}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.engine, 'sqlite-fts5');

    // Subprocess MCP server works with BABELEA_BIN pointing to nonexistent binary
    mcpChild = spawn(process.execPath, ['src/mcp-server.mjs', storeDir], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, BABELEA_BIN: MISSING_BIN },
    });

    const rpcResponse = await new Promise((resolvePromise, rejectPromise) => {
      let buf = '';
      mcpChild.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        for (const line of buf.split('\n')) {
          if (!line.trim()) continue;
          try {
            const msg = JSON.parse(line);
            if (msg.id === 10) resolvePromise(msg);
          } catch {
            // partial
          }
        }
      });
      mcpChild.once('error', rejectPromise);
      mcpChild.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: { name: 'memory_recall', arguments: { query: 'PostgreSQL 5542' } },
        })}\n`,
      );
    });
    assert.equal(rpcResponse.result.isError, false);
    assert.equal(rpcResponse.result.structuredContent.hit, true);
    void logsDir;
  } finally {
    if (mcpChild && !mcpChild.killed) mcpChild.kill();
    if (daemon) await daemon.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
