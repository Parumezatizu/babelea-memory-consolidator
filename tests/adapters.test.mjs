import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadThreads, detectLogFormat } from '../src/adapters/index.mjs';

test('Adapters: auto-detect and load T3 SQLite, Claude Code JSONL, Codex JSONL, and Markdown', () => {
  const dir = mkdtempSync(join(tmpdir(), 'babelea-adapters-test-'));
  try {
    // 1. T3 SQLite
    const sqlitePath = join(dir, 't3.sqlite');
    const db = new DatabaseSync(sqlitePath);
    db.exec('CREATE TABLE messages (thread_id TEXT, project_id TEXT, message_id TEXT, role TEXT, updated_at TEXT, text TEXT)');
    db.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?)').run(
      'th-1', 'projA', 'm1', 'user', '2026-12-20T10:00:00Z',
      '本番DBのポートは5542に変更決定。5432は廃止します。タイムアウトは8秒です。',
    );
    db.close();
    assert.equal(detectLogFormat(sqlitePath), 't3-sqlite');
    const t3 = loadThreads(sqlitePath);
    assert.equal(t3.length, 1);
    assert.equal(t3[0].threadId, 'th-1');

    // 2. Claude Code JSONL
    const claudePath = join(dir, 'claude-session.jsonl');
    writeFileSync(
      claudePath,
      [
        JSON.stringify({
          sessionId: 'cc-01',
          uuid: 'u1',
          type: 'user',
          timestamp: '2026-12-21T01:00:00Z',
          message: { role: 'user', content: [{ type: 'text', text: '旧テーブル users_old は削除しない方針で確定しました。参照が残っています。' }] },
        }),
        JSON.stringify({
          sessionId: 'cc-01',
          uuid: 'u2',
          type: 'assistant',
          timestamp: '2026-12-21T01:01:00Z',
          message: { role: 'assistant', content: [{ type: 'text', text: '了解しました。users_old は残し、users_new へ書込先のみ切り替えます。' }] },
        }),
      ].join('\n') + '\n',
    );
    assert.equal(detectLogFormat(claudePath), 'jsonl');
    const cc = loadThreads(claudePath);
    assert.equal(cc.length, 1);
    assert.equal(cc[0].threadId, 'cc-01');
    assert.equal(cc[0].messages.length, 2);

    // 3. Codex CLI JSONL
    const codexPath = join(dir, 'codex-session.jsonl');
    writeFileSync(
      codexPath,
      JSON.stringify({
        id: 'cx-msg-1',
        thread_id: 'codex-99',
        timestamp: '2026-12-21T02:00:00Z',
        type: 'response_item',
        payload: { role: 'user', content: 'キャッシュ上限を256MBから512MBへ引き上げます。OOM対策として確定。' },
      }) + '\n',
    );
    const cx = loadThreads(codexPath, { format: 'codex' });
    assert.equal(cx.length, 1);
    assert.equal(cx[0].threadId, 'codex-99');

    // 4. Gemini CLI / Cursor / Cline JSON
    const geminiJsonPath = join(dir, 'gemini-chat.json');
    writeFileSync(
      geminiJsonPath,
      JSON.stringify({
        sessionId: 'gem-42',
        messages: [
          { role: 'user', parts: [{ text: 'レート制限は毎分60回から120回へ引き上げ決定。' }], timestamp: '2026-12-21T03:00:00Z' },
          { role: 'model', parts: [{ text: '120回/分で確定しました。バースト上限は変更しません。' }], timestamp: '2026-12-21T03:01:00Z' },
        ],
      }),
    );
    assert.equal(detectLogFormat(geminiJsonPath), 'json');
    const gm = loadThreads(geminiJsonPath);
    assert.equal(gm.length, 1);
    assert.equal(gm[0].threadId, 'gem-42');
    assert.equal(gm[0].messages.length, 2);

    // 5. Markdown
    const mdPath = join(dir, 'notes.md');
    writeFileSync(mdPath, '# リリース決定\n本番リリースは12月25日21時開始、DB停止は最大15分。\n');
    assert.equal(detectLogFormat(mdPath), 'markdown');
    const md = loadThreads(mdPath);
    assert.equal(md.length, 1);
    assert(md[0].combinedText.includes('12月25日21時'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
