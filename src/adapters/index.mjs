/**
 * Multi-Harness Conversation Log Adapters (OSS Generic Input Layer)
 *
 * 以下のログ形式を統一スレッドモデルへ正規化して読み込む（外部npm依存ゼロ・Node 24）:
 *   - t3-sqlite   : T3 会話履歴 SQLite (`messages` テーブル)
 *   - claude-code : Claude Code セッション JSONL (~/.claude/projects 配下の .jsonl)
 *   - codex       : Codex CLI セッション JSONL
 *   - jsonl       : 汎用 JSONL (`{ threadId?, role, text|content, timestamp? }`)
 *   - json        : Gemini CLI / Cursor / Cline / OpenCode 互換 JSON 会話配列・オブジェクト
 *   - markdown    : Markdown / プレーンテキスト会話ログ（ファイルまたはディレクトリ）
 *   - auto        : 拡張子・ファイル内容から自動判別
 */

import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { inferThreadTopic, isSubagentThread } from '../topic-inferrer.mjs';

const PROD_T3_HISTORY_SQLITE =
  process.env.BABELEA_HISTORY_DB ||
  join(homedir(), '.local', 'share', 'babelea', 'history', 't3-history.sqlite');
const PROD_T3_STATE_SQLITE =
  process.env.T3_STATE_DB ||
  join(homedir(), '.t3', 'userdata', 'statev2.sqlite');

function sha256(str) {
  return createHash('sha256').update(str).digest('hex');
}

function loadT3StateMetaMap(stateDbPath, threadIds) {
  const map = new Map();
  if (!stateDbPath || !existsSync(stateDbPath) || !Array.isArray(threadIds) || threadIds.length === 0) {
    return map;
  }
  let sdb;
  try {
    sdb = new DatabaseSync(stateDbPath, { readOnly: true });
    const chunkSize = 500;
    for (let i = 0; i < threadIds.length; i += chunkSize) {
      const chunk = threadIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = sdb
        .prepare(
          `SELECT thread_id, title, payload_json
           FROM orchestration_v2_projection_threads
           WHERE thread_id IN (${placeholders})`,
        )
        .all(...chunk);
      for (const r of rows) {
        let payload = {};
        if (r.payload_json && typeof r.payload_json === 'string') {
          try {
            payload = JSON.parse(r.payload_json) || {};
          } catch {
            payload = {};
          }
        }
        map.set(String(r.thread_id), {
          title: String(r.title || payload.title || '').trim(),
          lineage: payload.lineage || null,
          worktreePath: String(payload.worktreePath || '').trim(),
          createdBy: payload.createdBy || null,
          creationSource: payload.creationSource || null,
        });
      }
    }
  } catch {
    // Ignore statev2 read errors so history loading remains resilient
  } finally {
    if (sdb) {
      try {
        sdb.close();
      } catch {
        // ignore
      }
    }
  }
  return map;
}

function finalizeThreads(byThread, { maxThreads = 0, minChars = 20, excludeSubagents = false, stateMetaMap = null } = {}) {
  const threads = Array.from(byThread.values())
    .map((t) => {
      t.messages.sort((a, b) => String(a.updatedAt || '').localeCompare(String(b.updatedAt || '')));
      const combinedText = t.messages
        .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.text.trim()}`)
        .join('\n');
      const latestUpdatedAt =
        t.latestUpdatedAt || t.messages.at(-1)?.updatedAt || new Date().toISOString();
      const stateMeta = stateMetaMap?.get(t.threadId) || null;
      const firstUserText = t.messages.find((m) => m.role === 'user')?.text || '';
      const threadTitle = String(stateMeta?.title || t.threadTitle || '').trim();
      const worktreePath = String(stateMeta?.worktreePath || t.worktreePath || '').trim();
      const projectTitle = String(t.projectTitle || '').trim();

      if (
        excludeSubagents &&
        isSubagentThread({
          threadId: t.threadId,
          lineage: stateMeta?.lineage || null,
          createdBy: stateMeta?.createdBy || null,
          creationSource: stateMeta?.creationSource || null,
          firstUserText,
          title: threadTitle,
        })
      ) {
        return null;
      }

      const topic = inferThreadTopic({
        projectId: t.projectId || 'default',
        projectTitle,
        worktreePath,
        title: threadTitle,
        sampleText: combinedText.slice(0, 1600),
      });

      return {
        threadId: t.threadId,
        projectId: t.projectId || 'default',
        projectTitle,
        threadTitle,
        worktreePath,
        topic,
        latestUpdatedAt,
        messages: t.messages,
        combinedText,
        totalChars: combinedText.length,
        fingerprint: sha256(
          JSON.stringify(['v2', t.threadId, latestUpdatedAt, t.messages.length, combinedText.length]),
        ),
      };
    })
    .filter((t) => t && t.totalChars >= minChars)
    .sort((a, b) => String(b.latestUpdatedAt).localeCompare(String(a.latestUpdatedAt)));

  return maxThreads > 0 ? threads.slice(0, maxThreads) : threads;
}

function extractTextFromContent(content) {
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          if (typeof part.text === 'string') return part.text;
          if (typeof part.content === 'string') return part.content;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n')
      .trim();
  }
  if (content && typeof content === 'object') {
    if (typeof content.text === 'string') return content.text.trim();
    if (typeof content.content === 'string') return content.content.trim();
  }
  return '';
}

function collectFiles(targetPath, exts) {
  const st = statSync(targetPath);
  if (st.isFile()) return [targetPath];
  const out = [];
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && exts.includes(extname(ent.name).toLowerCase())) out.push(full);
    }
  };
  walk(targetPath);
  return out;
}

/**
 * 1. T3 SQLite アダプタ（2段階クエリで増分・上限取得を高速化）
 */
export function loadT3Sqlite(
  sqlitePath,
  {
    projectId = null,
    maxThreads = 0,
    minChars = 20,
    sinceUpdatedAt = null,
    excludeSubagents = true,
    t3StateDbPath = null,
  } = {},
) {
  const db = new DatabaseSync(sqlitePath, { readOnly: true });
  try {
    const cols = db.prepare('PRAGMA table_info(messages)').all();
    const hasCreatedAt = cols.some((c) => c.name === 'created_at');
    const hasProjectTitle = cols.some((c) => c.name === 'project_title');
    const filterProject = Boolean(projectId && projectId !== 'all' && projectId !== 'default');
    const shouldExcludeSubagents = excludeSubagents !== false;

    // Stage 1: 対象 thread_id のみを抽出（全行読み込みを回避）
    let stage1Sql = `
      SELECT thread_id, MAX(updated_at) AS latest
      FROM messages
      WHERE role IN ('user', 'assistant') AND text IS NOT NULL AND length(trim(text)) > 0
    `;
    const stage1Params = [];
    if (filterProject) {
      stage1Sql += ' AND project_id = ?';
      stage1Params.push(projectId);
    }
    stage1Sql += ' GROUP BY thread_id';
    if (sinceUpdatedAt) {
      stage1Sql += ' HAVING MAX(updated_at) > ?';
      stage1Params.push(String(sinceUpdatedAt));
    }
    stage1Sql += ' ORDER BY latest DESC';
    if (maxThreads > 0 && !shouldExcludeSubagents) {
      stage1Sql += ' LIMIT ?';
      stage1Params.push(maxThreads);
    }

    const threadRows = db.prepare(stage1Sql).all(...stage1Params);
    if (threadRows.length === 0) return [];

    const resolvedSqlitePath = resolve(sqlitePath);
    const resolvedStatePath = t3StateDbPath
      ? resolve(t3StateDbPath)
      : resolvedSqlitePath === PROD_T3_HISTORY_SQLITE
        ? PROD_T3_STATE_SQLITE
        : null;

    // Stage 2: 抽出された thread_id のメッセージのみを取得
    const threadIds = threadRows.map((r) => r.thread_id);
    const stateMetaMap = resolvedStatePath ? loadT3StateMetaMap(resolvedStatePath, threadIds) : null;
    const createdAtCol = hasCreatedAt ? 'created_at, ' : '';
    const projectTitleCol = hasProjectTitle ? 'project_title, ' : '';
    const byThread = new Map();
    const chunkSize = 500;

    for (let i = 0; i < threadIds.length; i += chunkSize) {
      const chunk = threadIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(', ');
      let stage2Sql = `
        SELECT thread_id, project_id, ${projectTitleCol}message_id, role, ${createdAtCol}updated_at, text
        FROM messages
        WHERE thread_id IN (${placeholders})
          AND role IN ('user', 'assistant') AND text IS NOT NULL AND length(trim(text)) > 0
      `;
      const stage2Params = [...chunk];
      if (filterProject) {
        stage2Sql += ' AND project_id = ?';
        stage2Params.push(projectId);
      }
      stage2Sql += ' ORDER BY updated_at ASC';

      const rows = db.prepare(stage2Sql).all(...stage2Params);
      for (const r of rows) {
        let t = byThread.get(r.thread_id);
        if (!t) {
          t = {
            threadId: r.thread_id,
            projectId: r.project_id || 'default',
            projectTitle: hasProjectTitle ? String(r.project_title || '').trim() : '',
            latestUpdatedAt: r.updated_at,
            messages: [],
          };
          byThread.set(r.thread_id, t);
        }
        if (r.updated_at > t.latestUpdatedAt) t.latestUpdatedAt = r.updated_at;
        if (!t.projectTitle && hasProjectTitle && r.project_title) {
          t.projectTitle = String(r.project_title).trim();
        }
        t.messages.push({
          messageId: r.message_id,
          role: r.role,
          text: r.text,
          createdAt: hasCreatedAt ? (r.created_at ?? r.updated_at) : r.updated_at,
          updatedAt: r.updated_at,
        });
      }
    }
    return finalizeThreads(byThread, {
      maxThreads,
      minChars,
      excludeSubagents: shouldExcludeSubagents,
      stateMetaMap,
    });
  } finally {
    db.close();
  }
}

/**
 * 2. JSONL 系アダプタ（Claude Code / Codex CLI / 汎用 JSONL を自動統合処理）
 */
export function loadJsonlLogs(inputPath, { projectId = null, maxThreads = 0, minChars = 20 } = {}) {
  const files = collectFiles(inputPath, ['.jsonl', '.ndjson']);
  const byThread = new Map();

  for (const file of files) {
    const defaultThreadId = basename(file, extname(file));
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i].trim();
      if (!raw) continue;
      let obj;
      try {
        obj = JSON.parse(raw);
      } catch {
        continue;
      }

      // Claude Code 形式: { sessionId, type: 'user'|'assistant', message: { role, content }, timestamp, uuid }
      // Codex CLI 形式:   { type: 'response_item', payload: { role, content }, timestamp, id } または { role, content }
      // 汎用 JSONL 形式:  { threadId, projectId, messageId, role, text|content, timestamp }
      const payload = obj.payload && typeof obj.payload === 'object' ? obj.payload : obj;
      const msgObj = payload.message && typeof payload.message === 'object' ? payload.message : payload;

      const rawRole = String(
        msgObj.role || payload.role || (obj.type === 'user' || obj.type === 'assistant' ? obj.type : ''),
      ).toLowerCase();
      if (rawRole !== 'user' && rawRole !== 'assistant') continue;

      const text = extractTextFromContent(msgObj.content ?? msgObj.text ?? payload.text ?? obj.text);
      if (!text) continue;

      const tid = String(
        obj.threadId || obj.thread_id || obj.sessionId || obj.session_id || defaultThreadId,
      );
      const pid = String(obj.projectId || obj.project_id || obj.cwd || projectId || 'default');
      if (projectId && projectId !== 'all' && projectId !== 'default' && pid !== projectId) {
        continue;
      }

      const ts = String(
        obj.timestamp || obj.updatedAt || obj.updated_at || obj.createdAt || new Date(0).toISOString(),
      );
      const mid = String(obj.messageId || obj.message_id || obj.uuid || obj.id || `${tid}#L${i + 1}`);

      let t = byThread.get(tid);
      if (!t) {
        t = { threadId: tid, projectId: pid, latestUpdatedAt: ts, messages: [] };
        byThread.set(tid, t);
      }
      if (ts > t.latestUpdatedAt) t.latestUpdatedAt = ts;
      t.messages.push({ messageId: mid, role: rawRole, updatedAt: ts, text });
    }
  }

  return finalizeThreads(byThread, { maxThreads, minChars });
}

/**
 * 3. JSON 系アダプタ（Gemini CLI / Cursor / Cline / OpenCode 互換の JSON 会話ログ）
 */
export function loadJsonLogs(inputPath, { projectId = null, maxThreads = 0, minChars = 20 } = {}) {
  const files = collectFiles(inputPath, ['.json']);
  const byThread = new Map();

  for (const file of files) {
    const st = statSync(file);
    const defaultThreadId = basename(file, extname(file));
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      continue;
    }

    const items = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.messages)
        ? parsed.messages
        : Array.isArray(parsed?.history)
          ? parsed.history
          : Array.isArray(parsed?.turns)
            ? parsed.turns
            : [];

    const tid = String(parsed?.threadId || parsed?.sessionId || parsed?.id || defaultThreadId);
    const pid = String(parsed?.projectId || projectId || 'default');
    if (projectId && projectId !== 'all' && projectId !== 'default' && pid !== projectId) {
      continue;
    }

    for (let i = 0; i < items.length; i++) {
      const m = items[i];
      if (!m || typeof m !== 'object') continue;
      let rawRole = String(m.role || m.type || m.author || '').toLowerCase();
      if (rawRole === 'model' || rawRole === 'ai' || rawRole === 'bot' || rawRole === 'say') {
        rawRole = 'assistant';
      } else if (rawRole === 'human' || rawRole === 'ask') {
        rawRole = 'user';
      }
      if (rawRole !== 'user' && rawRole !== 'assistant') continue;

      const text = extractTextFromContent(m.content ?? m.parts ?? m.text);
      if (!text) continue;

      const ts = String(m.timestamp || m.ts || m.createdAt || st.mtime.toISOString());
      const mid = String(m.id || m.messageId || `${tid}#${i + 1}`);

      let t = byThread.get(tid);
      if (!t) {
        t = { threadId: tid, projectId: pid, latestUpdatedAt: ts, messages: [] };
        byThread.set(tid, t);
      }
      if (ts > t.latestUpdatedAt) t.latestUpdatedAt = ts;
      t.messages.push({ messageId: mid, role: rawRole, updatedAt: ts, text });
    }
  }

  return finalizeThreads(byThread, { maxThreads, minChars });
}

/**
 * 4. Markdown / プレーンテキスト会話ログアダプタ
 */
export function loadMarkdownLogs(inputPath, { projectId = 'default', maxThreads = 0, minChars = 20 } = {}) {
  const files = collectFiles(inputPath, ['.md', '.txt']);
  const byThread = new Map();

  for (const file of files) {
    const st = statSync(file);
    const tid = basename(file, extname(file));
    const text = readFileSync(file, 'utf8').trim();
    if (!text) continue;
    const ts = st.mtime.toISOString();

    byThread.set(tid, {
      threadId: tid,
      projectId: projectId || 'default',
      latestUpdatedAt: ts,
      messages: [{ messageId: `${tid}#1`, role: 'user', updatedAt: ts, text }],
    });
  }

  return finalizeThreads(byThread, { maxThreads, minChars });
}

/**
 * 入力パスからフォーマットを自動判別する。
 */
export function detectLogFormat(inputPath) {
  const st = statSync(inputPath);
  if (st.isFile()) {
    const ext = extname(inputPath).toLowerCase();
    if (ext === '.sqlite' || ext === '.db' || ext === '.sqlite3') return 't3-sqlite';
    if (ext === '.jsonl' || ext === '.ndjson') return 'jsonl';
    if (ext === '.json') return 'json';
    if (ext === '.md' || ext === '.txt') return 'markdown';
    // 先頭バイトでSQLiteマジックヘッダを判定
    const head = readFileSync(inputPath).subarray(0, 16).toString('utf8');
    if (head.startsWith('SQLite format 3')) return 't3-sqlite';
    return 'jsonl';
  }
  const entries = readdirSync(inputPath);
  if (entries.some((e) => e.endsWith('.jsonl') || e.endsWith('.ndjson'))) return 'jsonl';
  if (entries.some((e) => e.endsWith('.json'))) return 'json';
  if (entries.some((e) => e.endsWith('.md') || e.endsWith('.txt'))) return 'markdown';
  return 'jsonl';
}

/**
 * 統一エントリポイント: format='auto' で T3 / Claude Code / Codex / Gemini CLI / Cursor / Cline / JSONL / JSON / Markdown を自動読み込み。
 */
export function loadThreads(inputPath, options = {}) {
  const format = options.format && options.format !== 'auto'
    ? options.format
    : detectLogFormat(inputPath);

  if (format === 't3-sqlite') return loadT3Sqlite(inputPath, options);
  if (format === 'claude-code' || format === 'codex' || format === 'jsonl') {
    return loadJsonlLogs(inputPath, options);
  }
  if (format === 'json' || format === 'gemini-cli' || format === 'cursor' || format === 'cline') {
    return loadJsonLogs(inputPath, options);
  }
  if (format === 'markdown') return loadMarkdownLogs(inputPath, options);
  throw new Error(`Unsupported log format: ${format}`);
}

/**
 * 複数ソースを統合して読み込む。存在しないパスは警告なしでスキップする。
 */
export function loadThreadsFromSources(sources, options = {}) {
  if (!Array.isArray(sources) || sources.length === 0) return [];
  const byKey = new Map();

  for (const src of sources) {
    if (!src) continue;
    const entry = typeof src === 'string' ? { path: src, format: 'auto' } : src;
    const sourcePath = entry.path;
    if (!sourcePath || !existsSync(sourcePath)) continue;

    const threads = loadThreads(sourcePath, {
      ...options,
      ...entry,
      format: entry.format || 'auto',
    });
    for (const t of threads) {
      const key = `${t.projectId || 'default'}\0${t.threadId}`;
      const prev = byKey.get(key);
      if (!prev || String(t.latestUpdatedAt || '') > String(prev.latestUpdatedAt || '')) {
        byKey.set(key, t);
      }
    }
  }

  const merged = Array.from(byKey.values()).sort((a, b) =>
    String(b.latestUpdatedAt || '').localeCompare(String(a.latestUpdatedAt || '')),
  );
  const maxThreads = options.maxThreads ?? 0;
  return maxThreads > 0 ? merged.slice(0, maxThreads) : merged;
}
