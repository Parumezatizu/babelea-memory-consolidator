import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { DEFAULT_BABELEA_BIN, initIsolatedStore, ingestEpisodes } from '../src/babelea-bridge.mjs';

const SKIP_BINARY_IN_CI = Boolean(process.env.CI) && !existsSync(DEFAULT_BABELEA_BIN);

function sendRpc(child, msg) {
  return new Promise((resolve, reject) => {
    const onData = (chunk) => {
      const lines = chunk.toString('utf8').split('\n').filter(Boolean);
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line);
          if (parsed.id === msg.id) {
            child.stdout.off('data', onData);
            resolve(parsed);
            return;
          }
        } catch {
          // wait for full line
        }
      }
    };
    child.stdout.on('data', onData);
    child.once('error', reject);
    child.stdin.write(JSON.stringify(msg) + '\n');
  });
}

test('MCP Server: initialize, tools/list, and L0/L1/L2 memory_sleep_search', { skip: SKIP_BINARY_IN_CI }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'babelea-mcp-test-'));
  let child;
  try {
    initIsolatedStore(dir);
    ingestEpisodes(dir, [
      {
        id: 'ep-mcp-1',
        threadId: 'thread-mcp-1',
        messageId: 'msg-1',
        projectId: 'demo',
        date: '2026-12-21',
        selectedSentences: [
          {
            id: 'S1',
            speaker: '佐藤',
            text: '本番DBのポートは5542に決定し、旧ポート5432は廃止する。',
            kind: 'decision',
            status: 'confirmed',
          },
        ],
        aliases: ['PostgreSQL', 'データベース接続', 'ポート変更'],
      },
    ]);

    child = spawn(process.execPath, ['src/mcp-server.mjs', dir], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const initRes = await sendRpc(child, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05' },
    });
    assert.equal(initRes.result.serverInfo.name, 'babelea-sleep-memory');

    const listRes = await sendRpc(child, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {},
    });
    assert.equal(listRes.result.tools[0].name, 'memory_sleep_search');
    assert.ok(listRes.result.tools[0].inputSchema.properties.project);
    assert.ok(listRes.result.tools[0].inputSchema.properties.includeHistory);

    const searchL0 = await sendRpc(child, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'memory_sleep_search',
        arguments: { query: 'PostgreSQL ポート変更', level: 'L0', budget: 256 },
      },
    });
    assert.equal(searchL0.result.isError, false);
    assert.equal(searchL0.result.structuredContent.level, 'L0');
    assert.equal(searchL0.result.structuredContent.hit, true);

    const searchL1 = await sendRpc(child, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'memory_sleep_search',
        arguments: { query: 'PostgreSQL ポート変更', level: 'L1', budget: 256 },
      },
    });
    assert.equal(searchL1.result.isError, false);
    assert(searchL1.result.structuredContent.pack.includes('5542'));

    const searchProj = await sendRpc(child, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'memory_sleep_search',
        arguments: { query: 'PostgreSQL ポート変更', level: 'L1', budget: 256, project: 'demo', includeHistory: true },
      },
    });
    assert.equal(searchProj.result.isError, false);
    assert.equal(searchProj.result.structuredContent.project, 'demo');
    assert.equal(searchProj.result.structuredContent.hit, true);
    assert.ok(Array.isArray(searchProj.result.structuredContent.items[0].supersededHistory));

    child.stdin.end();
  } finally {
    if (child && !child.killed) child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});
