import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { withStoreLock, writeFileAtomic, writeJsonAtomic } from '../src/store-lock.mjs';
import { loadT3Sqlite, loadThreadsFromSources } from '../src/adapters/index.mjs';

const STORE_LOCK_URL = new URL('../src/store-lock.mjs', import.meta.url).href;

function runWorker(storeDir, targetFile, id, holdMs = 400) {
  const script = `
    import { withStoreLock, writeJsonAtomic } from ${JSON.stringify(STORE_LOCK_URL)};
    const res = await withStoreLock(${JSON.stringify(storeDir)}, 'sync', async () => {
      await new Promise((r) => setTimeout(r, ${holdMs}));
      writeJsonAtomic(${JSON.stringify(targetFile)}, { winner: ${JSON.stringify(id)}, pid: process.pid });
      return ${JSON.stringify(id)};
    });
    console.log(JSON.stringify(res));
  `;
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', rejectPromise);
    child.on('close', (code) => {
      if (code !== 0) {
        rejectPromise(new Error(`worker ${id} exited ${code}: ${stderr}`));
        return;
      }
      resolvePromise(JSON.parse(stdout.trim()));
    });
  });
}

test('withStoreLock: two concurrent processes allow only one writer and keep JSON intact', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'babelea-lock-race-'));
  try {
    const targetFile = join(dir, 'state.json');
    const [r1, r2] = await Promise.all([
      runWorker(dir, targetFile, 'w1', 500),
      runWorker(dir, targetFile, 'w2', 500),
    ]);

    const lockedRuns = [r1, r2].filter((r) => r.locked && !r.skipped);
    const skippedRuns = [r1, r2].filter((r) => !r.locked && r.skipped);

    assert.equal(lockedRuns.length, 1);
    assert.equal(skippedRuns.length, 1);
    assert.equal(skippedRuns[0].reason, 'locked_by_other_run');
    assert.ok(skippedRuns[0].holder && typeof skippedRuns[0].holder.pid === 'number');

    const saved = JSON.parse(readFileSync(targetFile, 'utf8'));
    assert.equal(saved.winner, lockedRuns[0].result);
    assert.equal(existsSync(join(dir, 'consolidator.lock')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('withStoreLock: recovers stale lock from non-existent PID', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'babelea-lock-stale-pid-'));
  try {
    const lockPath = join(dir, 'consolidator.lock');
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: 99999999, startedAt: new Date().toISOString(), mode: 'sync' }),
    );

    const out = await withStoreLock(dir, 'sync', async () => 'recovered');
    assert.equal(out.locked, true);
    assert.equal(out.skipped, false);
    assert.equal(out.result, 'recovered');
    assert.equal(existsSync(lockPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('withStoreLock: recovers stale lock when startedAt exceeds staleMs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'babelea-lock-stale-age-'));
  try {
    const lockPath = join(dir, 'consolidator.lock');
    const oldTs = new Date(Date.now() - 60_000).toISOString();
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, startedAt: oldTs, mode: 'enrich' }),
    );

    const out = await withStoreLock(dir, 'sync', async () => 'age-recovered', { staleMs: 1_000 });
    assert.equal(out.locked, true);
    assert.equal(out.result, 'age-recovered');
    assert.equal(existsSync(lockPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('writeJsonAtomic & writeFileAtomic: atomic write with 0600 mode and no leftover temp files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'babelea-atomic-'));
  try {
    const jsonPath = join(dir, 'nested', 'data.json');
    writeJsonAtomic(jsonPath, { ok: true, count: 42 });
    const parsed = JSON.parse(readFileSync(jsonPath, 'utf8'));
    assert.deepEqual(parsed, { ok: true, count: 42 });
    assert.equal(statSync(jsonPath).mode & 0o777, 0o600);

    const textPath = join(dir, 'nested', 'note.txt');
    writeFileAtomic(textPath, 'hello atomic');
    assert.equal(readFileSync(textPath, 'utf8'), 'hello atomic');
    assert.equal(statSync(textPath).mode & 0o777, 0o600);

    const files = readdirSync(join(dir, 'nested'));
    assert.deepEqual(files.sort(), ['data.json', 'note.txt']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadT3Sqlite: incremental extraction with sinceUpdatedAt and message fields', () => {
  const dir = mkdtempSync(join(tmpdir(), 'babelea-sqlite-inc-'));
  try {
    const dbPath = join(dir, 't3.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE messages (
        thread_id TEXT,
        project_id TEXT,
        message_id TEXT,
        role TEXT,
        created_at TEXT,
        updated_at TEXT,
        text TEXT
      )
    `);
    const ins = db.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?)');
    ins.run('th-old', 'p1', 'm1', 'user', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', '古いスレッドの決定事項です。テスト用の十分な文字数があります。');
    ins.run('th-new', 'p1', 'm2', 'user', '2026-12-20T01:00:00Z', '2026-12-20T01:05:00Z', '新しいスレッドの決定事項です。ポートは8443に変更しました。');
    ins.run('th-new', 'p1', 'm3', 'assistant', '2026-12-20T01:06:00Z', '2026-12-20T01:06:00Z', '了解しました。8443で設定を更新します。');
    db.close();

    const inc = loadT3Sqlite(dbPath, { sinceUpdatedAt: '2026-12-10T00:00:00Z', maxThreads: 10 });
    assert.equal(inc.length, 1);
    assert.equal(inc[0].threadId, 'th-new');
    assert.equal(inc[0].messages.length, 2);
    assert.deepEqual(inc[0].messages[0], {
      messageId: 'm2',
      role: 'user',
      text: '新しいスレッドの決定事項です。ポートは8443に変更しました。',
      createdAt: '2026-12-20T01:00:00Z',
      updatedAt: '2026-12-20T01:05:00Z',
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadThreadsFromSources: silently skips missing paths and merges valid sources', () => {
  const dir = mkdtempSync(join(tmpdir(), 'babelea-multi-src-'));
  try {
    const dbPath = join(dir, 't3.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE messages (thread_id TEXT, project_id TEXT, message_id TEXT, role TEXT, updated_at TEXT, text TEXT)');
    db.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?)').run(
      't-sql', 'default', 'ms1', 'user', '2026-12-21T10:00:00Z',
      'SQLite側の決定事項です。Node 24を標準ランタイムにします。',
    );
    db.close();

    const jsonlPath = join(dir, 'claude.jsonl');
    writeFileSync(
      jsonlPath,
      JSON.stringify({
        sessionId: 't-cc',
        uuid: 'cc1',
        type: 'user',
        timestamp: '2026-12-21T11:00:00Z',
        message: { role: 'user', content: 'JSONL側の決定事項です。排他ロックはO_EXCL方式を使います。' },
      }) + '\n',
    );

    const missingPath = resolve(dir, 'does-not-exist.sqlite');
    const threads = loadThreadsFromSources([
      { path: missingPath, format: 'auto' },
      { path: dbPath, format: 't3-sqlite' },
      { path: jsonlPath, format: 'auto' },
    ]);

    assert.equal(threads.length, 2);
    assert.equal(threads[0].threadId, 't-cc');
    assert.equal(threads[1].threadId, 't-sql');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
