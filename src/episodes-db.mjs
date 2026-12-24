/**
 * Tier 2: SQLite Episode Metadata & FTS5 Store (`episodes.sqlite`)
 *
 * Replaces the 31.3 MB monolithic `episodes-meta.json` rewrite bottleneck with:
 * - Atomic per-thread upsert + ghost `#epN` garbage collection
 * - Lightweight metadata loading (omitting `full_context` unless L2 is requested)
 * - Fast FTS5 (`unicode61`) indexing for project/topic/fallback queries
 * - Automatic one-time migration from legacy `episodes-meta.json` if present
 * - Zero external npm dependencies (Node 24 `node:sqlite`)
 */

import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { writeJsonAtomic } from './store-lock.mjs';
import { inferThreadTopic, normalizeTopic } from './topic-inferrer.mjs';

export const EPISODES_DB_FILENAME = 'episodes.sqlite';

function safeJsonParse(raw, fallback) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

export function getEpisodesDbPath(storeDir) {
  return join(resolve(storeDir), EPISODES_DB_FILENAME);
}

function writeLightweightMetaStub(metaJsonPath, totalEpisodes) {
  writeJsonAtomic(
    metaJsonPath,
    {
      version: 2,
      storage: 'sqlite',
      sqliteFile: EPISODES_DB_FILENAME,
      totalEpisodes,
      updatedAt: new Date().toISOString(),
    },
    { mode: 0o600 },
  );
}

function openRawEpisodesDb(storeDir) {
  const dir = resolve(storeDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dbPath = join(dir, EPISODES_DB_FILENAME);
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode=WAL');
  db.exec('PRAGMA synchronous=NORMAL');
  db.exec('PRAGMA busy_timeout=3000');
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS episodes (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      message_id TEXT NOT NULL DEFAULT '',
      project_id TEXT NOT NULL DEFAULT 'default',
      topic TEXT NOT NULL DEFAULT 'general',
      thread_title TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      date TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT '',
      content_hash TEXT NOT NULL DEFAULT '',
      tags_json TEXT NOT NULL DEFAULT '[]',
      aliases_json TEXT NOT NULL DEFAULT '[]',
      lex_aliases_json TEXT NOT NULL DEFAULT '[]',
      llm_aliases_json TEXT NOT NULL DEFAULT '[]',
      llm_enriched_at TEXT,
      sentences_json TEXT NOT NULL DEFAULT '[]',
      signals_json TEXT NOT NULL DEFAULT '{}',
      raw_chars INTEGER NOT NULL DEFAULT 0,
      full_context TEXT NOT NULL DEFAULT '',
      ingested_at TEXT NOT NULL DEFAULT ''
    );

    CREATE INDEX IF NOT EXISTS idx_ep_thread ON episodes(thread_id);
    CREATE INDEX IF NOT EXISTS idx_ep_project ON episodes(project_id);
    CREATE INDEX IF NOT EXISTS idx_ep_topic ON episodes(topic);
    CREATE INDEX IF NOT EXISTS idx_ep_date ON episodes(date);
    CREATE INDEX IF NOT EXISTS idx_ep_hash ON episodes(content_hash);

    CREATE VIRTUAL TABLE IF NOT EXISTS episodes_fts USING fts5(
      id UNINDEXED,
      title,
      thread_title,
      topic,
      project_id,
      body_text,
      aliases_text,
      tokenize='unicode61'
    );
  `);
  try {
    chmodSync(dbPath, 0o600);
  } catch {
    // ignore chmod failures
  }
  return db;
}

function isActiveEpisodeSentence(s) {
  return Boolean(
    s &&
      typeof s === 'object' &&
      !s.suspectedInjection &&
      s.lifecycle !== 'superseded' &&
      s.lifecycle !== 'retracted' &&
      s.status !== 'superseded' &&
      s.status !== 'retracted',
  );
}

function buildFtsFields(record) {
  const sentences = Array.isArray(record.selectedSentences) ? record.selectedSentences : [];
  const activeSentences = sentences.filter(isActiveEpisodeSentence);
  const suppressIndex = sentences.length > 0 && activeSentences.length === 0;
  if (suppressIndex) {
    return { bodyText: '', aliasesText: '', suppressIndex: true };
  }
  const bodyText = activeSentences
    .map((s) => String(s.text || '').trim())
    .filter(Boolean)
    .join('\n');

  const aliasTokens = [
    ...(Array.isArray(record.tags) ? record.tags : []),
    ...(Array.isArray(record.aliases) ? record.aliases : []),
    ...(Array.isArray(record.lexAliases) ? record.lexAliases : []),
    ...(Array.isArray(record.llmAliases) ? record.llmAliases : []),
  ]
    .map((a) => (typeof a === 'string' ? a.trim() : typeof a?.alias === 'string' ? a.alias.trim() : ''))
    .filter(Boolean)
    .join(' ');

  return { bodyText, aliasesText: aliasTokens, suppressIndex: false };
}

function normalizeEpisodeRecord(ep) {
  const threadId = String(ep.threadId || ep.thread_id || 'unknown-thread').trim();
  const messageId = String(ep.messageId || ep.message_id || 'unknown-msg').trim();
  const id = String(ep.id || `${threadId}#${messageId}`).trim();
  const projectId = String(ep.projectId || ep.project_id || 'default').trim() || 'default';
  const threadTitle = String(ep.threadTitle || ep.thread_title || '').trim();
  const title = String(ep.title || id).trim();
  const sentences = Array.isArray(ep.selectedSentences) ? ep.selectedSentences : [];
  const sampleText = sentences.map((s) => (typeof s === 'string' ? s : s?.text || '')).join('\n');

  const topic = ep.topic
    ? normalizeTopic(ep.topic, 'general')
    : inferThreadTopic({
        projectId,
        projectTitle: ep.projectTitle || '',
        worktreePath: ep.worktreePath || '',
        title: threadTitle || title,
        sampleText,
      });

  const date = String(ep.date || '').slice(0, 10);
  const updatedAt = String(ep.updatedAt || ep.updated_at || date || new Date().toISOString());
  const contentHash = String(ep.episodeContentHash || ep.content_hash || '');
  const tags = Array.isArray(ep.tags) ? ep.tags : [];
  const aliases = Array.isArray(ep.aliases) ? ep.aliases : [];
  const lexAliases = Array.isArray(ep.lexAliases) ? ep.lexAliases : [];
  const llmAliases = Array.isArray(ep.llmAliases) ? ep.llmAliases : [];
  const llmEnrichedAt = ep.llmEnrichedAt || ep.llm_enriched_at || null;
  const signals = ep.signals && typeof ep.signals === 'object' ? ep.signals : {};
  const fullContext = typeof ep.fullContext === 'string' ? ep.fullContext : '';
  const rawChars = typeof ep.rawChars === 'number' ? ep.rawChars : fullContext.length;
  const ingestedAt = String(ep.ingestedAt || ep.ingested_at || new Date().toISOString());

  return {
    id,
    threadId,
    messageId,
    projectId,
    topic,
    threadTitle,
    title,
    date,
    updatedAt,
    episodeContentHash: contentHash,
    tags,
    aliases,
    lexAliases,
    llmAliases,
    llmEnrichedAt,
    selectedSentences: sentences,
    signals,
    rawChars,
    fullContext,
    ingestedAt,
  };
}

function rowToEpisode(row, { includeFullContext = true } = {}) {
  if (!row) return null;
  const ep = {
    id: String(row.id),
    tier: 'tier2_episode',
    threadId: String(row.thread_id),
    messageId: String(row.message_id || ''),
    projectId: String(row.project_id || 'default'),
    topic: String(row.topic || 'general'),
    threadTitle: String(row.thread_title || ''),
    title: String(row.title || row.id),
    date: String(row.date || ''),
    updatedAt: String(row.updated_at || row.date || ''),
    episodeContentHash: String(row.content_hash || ''),
    tags: safeJsonParse(row.tags_json, []),
    aliases: safeJsonParse(row.aliases_json, []),
    lexAliases: safeJsonParse(row.lex_aliases_json, []),
    llmAliases: safeJsonParse(row.llm_aliases_json, []),
    llmEnrichedAt: row.llm_enriched_at ? String(row.llm_enriched_at) : null,
    selectedSentences: safeJsonParse(row.sentences_json, []),
    signals: safeJsonParse(row.signals_json, {}),
    rawChars: Number(row.raw_chars || 0),
    ingestedAt: String(row.ingested_at || ''),
  };
  if (includeFullContext) {
    ep.fullContext = String(row.full_context || '');
  }
  return ep;
}

function insertEpisodeRow(db, rec, insertEpStmt, insertFtsStmt) {
  const { bodyText, aliasesText, suppressIndex } = buildFtsFields(rec);
  insertEpStmt.run(
    rec.id,
    rec.threadId,
    rec.messageId,
    rec.projectId,
    rec.topic,
    rec.threadTitle,
    rec.title,
    rec.date,
    rec.updatedAt,
    rec.episodeContentHash,
    JSON.stringify(rec.tags),
    JSON.stringify(rec.aliases),
    JSON.stringify(rec.lexAliases),
    JSON.stringify(rec.llmAliases),
    rec.llmEnrichedAt,
    JSON.stringify(rec.selectedSentences),
    JSON.stringify(rec.signals),
    rec.rawChars,
    rec.fullContext,
    rec.ingestedAt,
  );
  if (!suppressIndex) {
    insertFtsStmt.run(
      rec.id,
      rec.title,
      rec.threadTitle,
      rec.topic,
      rec.projectId,
      bodyText,
      aliasesText,
    );
  }
}

/**
 * Initialize `episodes.sqlite` and migrate legacy `episodes-meta.json` once if needed.
 * Also keeps a ~150-byte stub `episodes-meta.json` so legacy file-existence checks succeed.
 */
export function initEpisodesDb(storeDir, { replaceLegacyJsonWithStub = false } = {}) {
  const resolved = resolve(storeDir);
  const metaJsonPath = join(resolved, 'episodes-meta.json');
  const db = openRawEpisodesDb(resolved);
  try {
    const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM episodes').get();
    let count = Number(countRow?.cnt || 0);
    let migrated = 0;

    if (count === 0 && existsSync(metaJsonPath)) {
      try {
        const parsed = JSON.parse(readFileSync(metaJsonPath, 'utf8'));
        const legacyList = Array.isArray(parsed?.episodes)
          ? parsed.episodes
          : parsed?.episodes && typeof parsed.episodes === 'object'
            ? Object.values(parsed.episodes)
            : [];

        if (legacyList.length > 0) {
          const insertEpStmt = db.prepare(`
            INSERT OR REPLACE INTO episodes (
              id, thread_id, message_id, project_id, topic, thread_title, title,
              date, updated_at, content_hash, tags_json, aliases_json,
              lex_aliases_json, llm_aliases_json, llm_enriched_at,
              sentences_json, signals_json, raw_chars, full_context, ingested_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `);
          const insertFtsStmt = db.prepare(`
            INSERT INTO episodes_fts (
              id, title, thread_title, topic, project_id, body_text, aliases_text
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
          `);

          db.exec('BEGIN IMMEDIATE');
          try {
            db.exec('DELETE FROM episodes_fts');
            for (const rawEp of legacyList) {
              if (!rawEp || typeof rawEp !== 'object') continue;
              const rec = normalizeEpisodeRecord(rawEp);
              insertEpisodeRow(db, rec, insertEpStmt, insertFtsStmt);
              migrated += 1;
            }
            if (parsed.slotLedger && typeof parsed.slotLedger === 'object') {
              db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(
                'slot_ledger',
                JSON.stringify(parsed.slotLedger),
              );
            }
            db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(
              'migrated_from_json_at',
              new Date().toISOString(),
            );
            db.exec('COMMIT');
            count = migrated;
          } catch (err) {
            try {
              db.exec('ROLLBACK');
            } catch {
              // ignore
            }
            throw err;
          }
        }

        if (replaceLegacyJsonWithStub && parsed?.storage !== 'sqlite') {
          writeLightweightMetaStub(metaJsonPath, count);
        }
      } catch {
        // Ignore unreadable legacy JSON
      }
    }

    if (!existsSync(metaJsonPath)) {
      writeLightweightMetaStub(metaJsonPath, count);
    }

    return {
      dbPath: getEpisodesDbPath(resolved),
      episodesMetaPath: metaJsonPath,
      totalEpisodes: count,
      migrated,
    };
  } finally {
    db.close();
  }
}

/**
 * Upsert episodes into `episodes.sqlite`.
 * When `replaceThreadId` is specified, any older `#epN` rows belonging to that thread
 * that are NOT in `episodes` are garbage-collected atomically (even if `episodes` is empty).
 */
export function upsertEpisodesInDb(
  storeDir,
  episodes,
  { replaceThreadId = null, replaceLegacyJsonWithStub = true } = {},
) {
  initEpisodesDb(storeDir, { replaceLegacyJsonWithStub });
  const resolved = resolve(storeDir);
  const metaJsonPath = join(resolved, 'episodes-meta.json');
  const db = openRawEpisodesDb(resolved);

  try {
    const list = (Array.isArray(episodes) ? episodes : []).map(normalizeEpisodeRecord);
    const newIds = new Set(list.map((e) => e.id));

    const delEpStmt = db.prepare('DELETE FROM episodes WHERE id = ?');
    const delFtsStmt = db.prepare('DELETE FROM episodes_fts WHERE id = ?');
    const insertEpStmt = db.prepare(`
      INSERT INTO episodes (
        id, thread_id, message_id, project_id, topic, thread_title, title,
        date, updated_at, content_hash, tags_json, aliases_json,
        lex_aliases_json, llm_aliases_json, llm_enriched_at,
        sentences_json, signals_json, raw_chars, full_context, ingested_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertFtsStmt = db.prepare(`
      INSERT INTO episodes_fts (
        id, title, thread_title, topic, project_id, body_text, aliases_text
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    let deletedCount = 0;
    let upsertedCount = 0;

    db.exec('BEGIN IMMEDIATE');
    try {
      if (replaceThreadId && String(replaceThreadId).trim()) {
        const tid = String(replaceThreadId).trim();
        const existingForThread = db
          .prepare('SELECT id FROM episodes WHERE thread_id = ?')
          .all(tid)
          .map((r) => String(r.id));
        for (const oldId of existingForThread) {
          if (!newIds.has(oldId)) {
            delEpStmt.run(oldId);
            delFtsStmt.run(oldId);
            deletedCount += 1;
          }
        }
      }

      for (const rec of list) {
        delEpStmt.run(rec.id);
        delFtsStmt.run(rec.id);
        insertEpisodeRow(db, rec, insertEpStmt, insertFtsStmt);
        upsertedCount += 1;
      }

      db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(
        'updated_at',
        new Date().toISOString(),
      );
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }

    const totalRow = db.prepare('SELECT COUNT(*) AS cnt FROM episodes').get();
    const totalEpisodes = Number(totalRow?.cnt || 0);
    if (replaceLegacyJsonWithStub) {
      writeLightweightMetaStub(metaJsonPath, totalEpisodes);
    }

    return { upsertedCount, deletedCount, totalEpisodes };
  } finally {
    db.close();
  }
}

/**
 * Bulk-update resolved sentence lifecycles & slotLedger after `resolveCrossThreadSupersedes`.
 * Preserves existing `full_context` column in-place without loading/rewriting multi-megabyte blobs!
 */
export function saveSupersedeResolutionToDb(storeDir, resolvedEpisodes, slotLedger) {
  initEpisodesDb(storeDir);
  const db = openRawEpisodesDb(storeDir);
  try {
    const updateSentencesStmt = db.prepare(
      'UPDATE episodes SET sentences_json = ? WHERE id = ?',
    );
    const delFtsStmt = db.prepare('DELETE FROM episodes_fts WHERE id = ?');
    const insFtsStmt = db.prepare(`
      INSERT INTO episodes_fts (
        id, title, thread_title, topic, project_id, body_text, aliases_text
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    db.exec('BEGIN IMMEDIATE');
    try {
      for (const ep of resolvedEpisodes || []) {
        if (!ep || !ep.id) continue;
        const sentences = Array.isArray(ep.selectedSentences) ? ep.selectedSentences : [];
        updateSentencesStmt.run(JSON.stringify(sentences), String(ep.id));
        const { bodyText, aliasesText, suppressIndex } = buildFtsFields(ep);
        delFtsStmt.run(String(ep.id));
        if (!suppressIndex) {
          insFtsStmt.run(
            String(ep.id),
            String(ep.title || ep.id),
            String(ep.threadTitle || ''),
            String(ep.topic || 'general'),
            String(ep.projectId || 'default'),
            bodyText,
            aliasesText,
          );
        }
      }

      if (slotLedger && typeof slotLedger === 'object') {
        db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(
          'slot_ledger',
          JSON.stringify(slotLedger),
        );
      }
      db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(
        'updated_at',
        new Date().toISOString(),
      );
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  } finally {
    db.close();
  }
}

/**
 * Remove episodes belonging to threads not in `validThreadIdSet` (used during clean backfill/prune).
 */
export function pruneThreadsNotInSet(storeDir, validThreadIdSet) {
  initEpisodesDb(storeDir);
  const db = openRawEpisodesDb(storeDir);
  try {
    const rows = db.prepare('SELECT id, thread_id FROM episodes').all();
    const toDelete = rows
      .filter((r) => !validThreadIdSet.has(String(r.thread_id)))
      .map((r) => String(r.id));
    if (toDelete.length === 0) return { deletedEpisodes: 0 };

    const delEp = db.prepare('DELETE FROM episodes WHERE id = ?');
    const delFts = db.prepare('DELETE FROM episodes_fts WHERE id = ?');
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const id of toDelete) {
        delEp.run(id);
        delFts.run(id);
      }
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
    return { deletedEpisodes: toDelete.length };
  } finally {
    db.close();
  }
}

const LIGHT_COLS = `
  id, thread_id, message_id, project_id, topic, thread_title, title,
  date, updated_at, content_hash, tags_json, aliases_json,
  lex_aliases_json, llm_aliases_json, llm_enriched_at,
  sentences_json, signals_json, raw_chars, ingested_at
`;

/**
 * Load episodes from `episodes.sqlite`. By default omits `full_context` to keep memory footprint tiny.
 */
export function loadEpisodesFromDb(
  storeDir,
  { projectId = null, topic = null, includeFullContext = false } = {},
) {
  const dbPath = getEpisodesDbPath(storeDir);
  if (!existsSync(dbPath)) {
    const metaJsonPath = join(resolve(storeDir), 'episodes-meta.json');
    if (!existsSync(metaJsonPath)) return [];
    initEpisodesDb(storeDir);
  }

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=3000');
    const cols = includeFullContext ? `${LIGHT_COLS}, full_context` : LIGHT_COLS;
    const where = [];
    const params = [];

    if (projectId && projectId !== 'default' && projectId !== 'all') {
      where.push('project_id = ?');
      params.push(String(projectId));
    }
    if (topic && topic !== 'all') {
      where.push('topic = ?');
      params.push(normalizeTopic(topic, topic));
    }

    const sql = `
      SELECT ${cols}
      FROM episodes
      ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY date ASC, updated_at ASC, id ASC
    `;
    return db.prepare(sql).all(...params).map((r) => rowToEpisode(r, { includeFullContext }));
  } finally {
    db.close();
  }
}

/**
 * Load specific episodes by IDs (including `full_context` when L2 details are requested).
 */
export function loadEpisodesByIdsFromDb(storeDir, ids, { includeFullContext = true } = {}) {
  const list = Array.isArray(ids) ? ids.filter(Boolean) : [];
  if (list.length === 0) return new Map();
  const dbPath = getEpisodesDbPath(storeDir);
  if (!existsSync(dbPath)) return new Map();

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=3000');
    const cols = includeFullContext ? `${LIGHT_COLS}, full_context` : LIGHT_COLS;
    const placeholders = list.map(() => '?').join(', ');
    const rows = db
      .prepare(`SELECT ${cols} FROM episodes WHERE id IN (${placeholders})`)
      .all(...list);
    const out = new Map();
    for (const r of rows) {
      const ep = rowToEpisode(r, { includeFullContext });
      out.set(ep.id, ep);
    }
    return out;
  } finally {
    db.close();
  }
}

/**
 * Shared lexical query analysis & IDF-weighted feature scoring.
 *
 * Handles space-less Japanese natural language queries (kanji / katakana runs,
 * numeric-unit composites, kanji 2-grams) together with ASCII identifiers.
 * Used by both Tier 1 SSOT (`ssot-store.mjs`) and Tier 2 Episodes search.
 */
// Generic Japanese conversation/question auxiliaries and common development/action terms.
// These are low-specificity by themselves and must never trigger an unprompted digest.
const GENERIC_ACTION_TERMS = new Set([
  // Japanese conversation / question auxiliaries
  'について', 'ください', '教えて', 'いくつ', 'どれ', 'どの', 'いつ', 'どこ', 'なぜ', 'どう',
  '何秒', '何', '書き方', '読み方', '直して', '方法', '場合', '内容', '結果',
  // Japanese generic development / action / concept words
  '設定', '変更', '確認', '対応', 'ファイル', 'エラー', '問題', '修正', '削除', '追加',
  '更新', '作成', '実行', '管理', '処理', 'データ', '状態', '使用', '利用', 'テスト',
  '単体', '単体テスト', '配列', '文字列', '数値', '引数', '関数', '変数', '条件', '項目',
  '情報', '仕様', '名前', '番号', '時間', '構成', '環境', '開発', '本番', '検証',
  'コード', 'プログラム', 'メッセージ', 'ログ', 'コマンド', 'オプション', 'パラメータ',
  '文法', 'ビルド', 'デプロイ', 'デバッグ', '失敗', '成功', '起動', '停止', '取得',
  '対策', '一覧', 'ポート', 'タイムアウト', 'キャッシュ', 'サービス',
  'システム', 'アプリ', 'テーブル', 'キー', '辞書', '値', '文字', '型', '比較', '変換',
  '出力', '入力', '表示', '検索', '上限', '下限', '監視', '通知', '保持',
  'コミット', 'プッシュ', 'プル', 'マージ', 'ブランチ', 'リベース', 'クローン',
  'フェッチ', 'スタッシュ', 'チェリーピック', '取り消す', '取り消し', '取消', '戻す', '直前',
  // English common words & generic development/action concepts
  'the', 'and', 'for', 'with', 'how', 'what', 'is', 'are', 'to', 'of', 'in', 'on',
  'or', 'from', 'into', 'about', 'test', 'tests', 'error', 'errors', 'file', 'files',
  'delete', 'remove', 'update', 'change', 'config', 'setting', 'settings', 'value',
  'values', 'data', 'array', 'string', 'number', 'function', 'method', 'command', 'commands',
  'message', 'log', 'logs', 'check', 'run', 'make', 'fix', 'write', 'read', 'code',
  'program', 'build', 'deploy', 'debug', 'failure', 'success', 'start', 'stop',
  'get', 'create', 'add', 'modify', 'list', 'format', 'parse', 'output', 'input',
  'show', 'print', 'container', 'limit', 'memory', 'timeout', 'port', 'ports',
  'service', 'server', 'use', 'using', 'production', 'staging', 'local', 'default',
  'option', 'options', 'param', 'params', 'arg', 'args', 'line', 'lines', 'table',
  'tables', 'key', 'keys', 'dict', 'dictionary', 'backup', 'cache',
  'commit', 'commits', 'push', 'pull', 'merge', 'branch', 'branches', 'rebase',
  'clone', 'fetch', 'stash', 'revert', 'undo',
]);

// Standalone general OSS / language / format names: never high-specificity anchors on their own.
const ECOSYSTEM_TERMS = new Set([
  'rust', 'python', 'java', 'gradle', 'node', 'nodejs', 'node.js', 'js', 'ts',
  'typescript', 'javascript', 'react', 'docker', 'compose', 'sqlite', 'postgres',
  'postgresql', 'mysql', 'redis', 'csv', 'json', 'yaml', 'toml', 'cli', 'api',
  'sql', 'git', 'linux', 'ubuntu', 'golang', 'go', 'c', 'cpp', 'c++', 'ruby',
  'php', 'html', 'css', 'bash', 'shell', 'バックアップ', 'backup',
]);

const GENERIC_QUERY_TERMS = new Set([...GENERIC_ACTION_TERMS, ...ECOSYSTEM_TERMS]);

const KIND_BASE_WEIGHT = {
  ascii: 2.0,
  mixed: 2.3,
  katakana: 1.7,
  kanjiCompound: 1.9,
  kanji: 1.5,
  kanjiBigram: 1.0,
  kanjiSingle: 0.55,
};

export function isGenericQueryTerm(term) {
  return GENERIC_QUERY_TERMS.has(String(term || '').toLowerCase());
}

export function isGenericActionTerm(term) {
  return GENERIC_ACTION_TERMS.has(String(term || '').toLowerCase());
}

export function isEcosystemTerm(term) {
  return ECOSYSTEM_TERMS.has(String(term || '').toLowerCase());
}

/**
 * Check whether two lowercase strings are within Damerau-Levenshtein distance <= 1
 * (substitution, insertion, deletion, or adjacent transposition).
 */
export function isDamerauLevenshteinAtMost1(a, b) {
  const s = String(a || '');
  const t = String(b || '');
  if (s === t) return true;
  const lenS = s.length;
  const lenT = t.length;
  if (Math.abs(lenS - lenT) > 1) return false;
  if (lenS === lenT) {
    let diff = -1;
    let diff2 = -1;
    for (let i = 0; i < lenS; i += 1) {
      if (s[i] !== t[i]) {
        if (diff === -1) diff = i;
        else if (diff2 === -1) diff2 = i;
        else return false;
      }
    }
    if (diff2 === -1) return true; // single substitution
    return diff2 === diff + 1 && s[diff] === t[diff2] && s[diff2] === t[diff]; // transposition
  }
  const shorter = lenS < lenT ? s : t;
  const longer = lenS < lenT ? t : s;
  let i = 0;
  let j = 0;
  let skipped = false;
  while (i < shorter.length && j < longer.length) {
    if (shorter[i] === longer[j]) {
      i += 1;
      j += 1;
    } else if (!skipped) {
      skipped = true;
      j += 1;
    } else {
      return false;
    }
  }
  return true;
}

/**
 * Returns true when every matched feature is a generic action word (or single kanji).
 * Prevents negative-control queries containing only generic words like "設定" or "変更"
 * from producing false-positive hits.
 */
export function hasOnlyGenericActionMatches(match) {
  const matched = Array.isArray(match?.matched) ? match.matched : [];
  if (matched.length === 0) return true;
  return !matched.some((m) => !m.genericAction && m.kind !== 'kanjiSingle');
}

/**
 * Bounded typo fallback expansion against actual corpus vocabulary.
 * Only activates for non-generic, non-derived features that had 0 exact hits in the corpus:
 *  - ASCII identifiers: length >= 5 (never matches short terms like RAM/VRAM/port/sort)
 *  - Katakana words: length >= 4
 */
export function expandTypoFeaturesForCorpus(
  features,
  idfByLower,
  haystacks,
  { preLowered = false } = {},
) {
  const candidates = (Array.isArray(features) ? features : []).filter((f) => {
    if (!f || f.generic || f.derived || f.isAlias) return false;
    if ((idfByLower?.get(f.lower) || 0) > 0) return false;
    if (f.kind === 'ascii') return f.lower.length >= 5 && /^[a-z0-9_.-]+$/.test(f.lower);
    if (f.kind === 'katakana') return f.lower.length >= 4;
    return false;
  });
  if (candidates.length === 0 || !Array.isArray(haystacks) || haystacks.length === 0) {
    return [];
  }

  const asciiVocab = new Set();
  const katakanaVocab = new Set();
  const needAscii = candidates.some((c) => c.kind === 'ascii');
  const needKata = candidates.some((c) => c.kind === 'katakana');

  for (const rawHay of haystacks) {
    const hay = preLowered ? String(rawHay || '') : String(rawHay || '').toLowerCase();
    if (needAscii) {
      for (const m of hay.matchAll(/[a-z][a-z0-9_.-]{4,}/g)) {
        asciiVocab.add(m[0]);
      }
    }
    if (needKata) {
      for (const m of hay.matchAll(/[\u30a1-\u30f6ー]{4,}/g)) {
        katakanaVocab.add(m[0]);
      }
    }
  }

  const existingLowers = new Set((features || []).map((f) => f.lower));
  const added = [];
  for (const cand of candidates) {
    const vocab = cand.kind === 'ascii' ? asciiVocab : katakanaVocab;
    let hits = 0;
    for (const token of vocab) {
      if (token === cand.lower || existingLowers.has(token)) continue;
      if (Math.abs(token.length - cand.lower.length) > 1) continue;
      if (!isDamerauLevenshteinAtMost1(cand.lower, token)) continue;
      existingLowers.add(token);
      added.push({
        term: token,
        lower: token,
        kind: cand.kind,
        isAlias: true,
        derived: true,
        baseWeight: Number((cand.baseWeight * 0.45).toFixed(3)),
        generic: false,
        genericAction: false,
        ecosystem: ECOSYSTEM_TERMS.has(token),
        boundaryRe: cand.kind === 'ascii' ? buildAsciiBoundaryRegex(token) : undefined,
      });
      hits += 1;
      if (hits >= 3) break;
    }
  }
  return added;
}

function buildAsciiBoundaryRegex(lowerNeedle) {
  const escaped = String(lowerNeedle).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, 'i');
}

function matchesAsciiBoundary(lowerHaystack, lowerNeedle, precompiledRe = null) {
  if (!lowerHaystack || !lowerNeedle) return false;
  try {
    const re = precompiledRe || buildAsciiBoundaryRegex(lowerNeedle);
    return re.test(lowerHaystack);
  } catch {
    return lowerHaystack.includes(lowerNeedle);
  }
}

function countFeatureMatchesInText(lowerText, feature, maxCount = 6) {
  if (!lowerText || !feature || !feature.lower) return 0;
  const needle = feature.lower;
  // Fast substring pre-check before running the precompiled boundary regex.
  if (!lowerText.includes(needle)) return 0;
  if (feature.kind === 'ascii') {
    if (!matchesAsciiBoundary(lowerText, needle, feature.boundaryRe)) return 0;
  }
  let count = 0;
  let pos = 0;
  while (count < maxCount) {
    const idx = lowerText.indexOf(needle, pos);
    if (idx < 0) break;
    if (feature.kind === 'ascii') {
      const before = idx > 0 ? lowerText[idx - 1] : '';
      const afterIdx = idx + needle.length;
      const after = afterIdx < lowerText.length ? lowerText[afterIdx] : '';
      if (/[a-z0-9]/.test(before) || /[a-z0-9]/.test(after)) {
        pos = idx + 1;
        continue;
      }
    }
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

/**
 * Extract script-aware lexical features from a raw query string.
 * Pure hiragana particles/auxiliaries are ignored; kanji compounds get 2-gram expansion.
 */
export function extractQueryFeatures(rawQuery, { maxFeatures = 48, includeExpandedTerms = false } = {}) {
  const raw = String(rawQuery || '').trim();
  if (!raw) return includeExpandedTerms ? { features: [], expandedTerms: [] } : [];
  const nfkc = raw.normalize('NFKC');
  const map = new Map();

  const computeBase = (termLower, kind, isAlias, weightScale) => {
    let w = KIND_BASE_WEIGHT[kind] ?? 1.0;
    if (kind === 'ascii') {
      if (/[0-9]/.test(termLower)) w *= 1.35;
      if (/[_.:@\/-]/.test(termLower)) w *= 1.3;
      if (termLower.length >= 5) w *= 1 + Math.min(0.5, (termLower.length - 4) * 0.04);
      else if (termLower.length <= 2) w *= 0.75;
    } else if (termLower.length >= 4) {
      w *= 1 + Math.min(0.5, (termLower.length - 4) * 0.06);
    }
    if (GENERIC_QUERY_TERMS.has(termLower)) w *= 0.18;
    if (isAlias) w *= 0.65;
    return w * (Number.isFinite(weightScale) ? weightScale : 1);
  };

  const addFeature = (rawTerm, isAlias, kind, weightScale = 1, isDerived = false) => {
    const term = String(rawTerm || '').trim();
    if (!term) return;
    const lower = term.toLowerCase();
    if (!lower) return;
    if (/^[\u3040-\u309f]+$/.test(lower)) return; // pure hiragana
    if (lower.length === 1 && /[a-z]/.test(lower)) return;
    if (['は', 'が', 'を', 'に', 'の', 'で', 'と', 'へ', 'や', 'も', 'か', 'ね', 'よ'].includes(lower)) return;
    const baseWeight = computeBase(lower, kind, isAlias, weightScale);
    if (!(baseWeight > 0)) return;
    const existing = map.get(lower);
    if (!existing) {
      map.set(lower, {
        term,
        lower,
        kind,
        isAlias: Boolean(isAlias),
        derived: Boolean(isDerived),
        baseWeight,
        generic: GENERIC_QUERY_TERMS.has(lower),
        genericAction: GENERIC_ACTION_TERMS.has(lower),
        ecosystem: ECOSYSTEM_TERMS.has(lower),
      });
    } else {
      if (!isAlias && existing.isAlias) {
        existing.term = term;
        existing.kind = kind;
        existing.isAlias = false;
      }
      if (!isDerived) existing.derived = false;
      if (baseWeight > existing.baseWeight) existing.baseWeight = baseWeight;
    }
  };

  const addTermsFromText = (text, isAlias) => {
    const chunks = String(text || '')
      .split(/[\s、。，．,?!？！「」『』（）()\[\]【】{};；/／\\|｜・…]+/)
      .map((c) => c.trim())
      .filter(Boolean);
    for (const chunk of chunks) {
      if (/^[A-Za-z0-9_.:@\/-]+$/.test(chunk)) {
        addFeature(chunk, isAlias, 'ascii', 1);
        if (/[_@\/.:-]/.test(chunk)) {
          for (const part of chunk.split(/[_@\/.:-]+/).filter((p) => p.length >= 2)) {
            if (/^[A-Za-z0-9]+$/.test(part)) {
              addFeature(part, isAlias, 'ascii', part.length <= 2 ? 0.35 : 0.55, true);
            }
          }
        }
        continue;
      }
      for (const m of chunk.matchAll(/[A-Za-z0-9][A-Za-z0-9_.:@\/-]*[A-Za-z0-9]|[A-Za-z0-9]{2,}/g)) {
        addFeature(m[0], isAlias, 'ascii', 1);
      }
      for (const m of chunk.matchAll(/[0-9]+(?:\.[0-9]+)?(?:[\u4e00-\u9fff々]+|[\u30a1-\u30f6ー]+)/g)) {
        addFeature(m[0], isAlias, 'mixed', 1);
      }
      for (const m of chunk.matchAll(/[\u30a1-\u30f6ー]{2,}/g)) {
        addFeature(m[0], isAlias, 'katakana', 1);
      }
      for (const m of chunk.matchAll(/[\u4e00-\u9fff々]{1,}/g)) {
        const run = m[0];
        if (run.length === 1) {
          addFeature(run, isAlias, 'kanjiSingle', 1);
        } else {
          addFeature(run, isAlias, run.length >= 3 ? 'kanjiCompound' : 'kanji', 1);
          if (run.length >= 3) {
            for (let i = 0; i + 1 < run.length; i += 1) {
              addFeature(run.slice(i, i + 2), isAlias, 'kanjiBigram', 0.5, true);
            }
          }
        }
      }
    }
  };

  addTermsFromText(nfkc, false);
  let expandedTerms = [];
  try {
    expandedTerms = expandQueryTerms(nfkc, { maxExtra: 6 });
    for (const alias of expandedTerms) {
      if (typeof alias === 'string' && alias.trim()) addTermsFromText(alias, true);
    }
  } catch {
    // ignore expander failure
  }

  const features = [...map.values()]
    .sort((a, b) => b.baseWeight - a.baseWeight)
    .slice(0, Math.max(1, maxFeatures));
  for (const feature of features) {
    if (feature.kind === 'ascii' && feature.lower) {
      feature.boundaryRe = buildAsciiBoundaryRegex(feature.lower);
    }
  }
  if (includeExpandedTerms) return { features, expandedTerms };
  return features;
}

/**
 * Compute IDF for extracted features over a set of lowercased haystacks.
 */
export function computeFeatureIdf(features, haystacks, { preLowered = false } = {}) {
  const n = Array.isArray(haystacks) ? haystacks.length : 0;
  const idf = new Map();
  if (n === 0) return idf;
  const lowers = preLowered ? haystacks : haystacks.map((h) => String(h || '').toLowerCase());
  // Cap IDF so a single rare term in a large corpus can never bypass digest specificity gates.
  const MAX_IDF = 4.0;
  for (const feature of features) {
    let df = 0;
    for (const hay of lowers) {
      if (countFeatureMatchesInText(hay, feature, 1) > 0) df += 1;
    }
    if (df > 0) {
      idf.set(feature.lower, Math.min(MAX_IDF, Math.log((n + 1) / (df + 0.5)) + 1.3));
    }
  }
  return idf;
}

/**
 * Score a document against query features using IDF-weighted field matches.
 */
export function scoreFieldsWithFeatures(
  features,
  fields,
  fieldWeights,
  idfByLower,
  { preLowered = false } = {},
) {
  const resolvedFeatures = [];
  let totalWeight = 0;
  for (const feature of features) {
    const idf = idfByLower?.get(feature.lower) || 0;
    if (!(idf > 0)) continue;
    const weight = feature.baseWeight * idf;
    if (!(weight > 0)) continue;
    resolvedFeatures.push({ feature, weight });
    totalWeight += weight;
  }
  if (resolvedFeatures.length === 0) {
    return { score: 0, matched: [], matchedWeight: 0, totalWeight: 0, coverage: 0 };
  }

  const lowerFields = {};
  for (const key of Object.keys(fields)) {
    lowerFields[key] = preLowered ? fields[key] || '' : String(fields[key] || '').toLowerCase();
  }

  let score = 0;
  let matchedWeight = 0;
  const matched = [];
  for (const { feature, weight } of resolvedFeatures) {
    let termScore = 0;
    const matchedFields = [];
    for (const [fieldKey, fieldWeight] of Object.entries(fieldWeights)) {
      const tf = countFeatureMatchesInText(lowerFields[fieldKey], feature, 6);
      if (tf <= 0) continue;
      const tfFactor = 1 + Math.min(0.4, Math.log1p(Math.min(tf, 5)) * 0.12);
      const fieldScore = weight * (Number(fieldWeight) || 1) * tfFactor;
      termScore += fieldScore;
      matchedFields.push(fieldKey);
    }
    if (matchedFields.length === 0 || termScore <= 0) continue;
    score += termScore;
    matchedWeight += weight;
    matched.push({
      term: feature.term,
      lower: feature.lower,
      kind: feature.kind,
      generic: Boolean(feature.generic),
      genericAction: Boolean(feature.genericAction),
      ecosystem: Boolean(feature.ecosystem),
      derived: Boolean(feature.derived),
      isAlias: Boolean(feature.isAlias),
      weight: Number(weight.toFixed(3)),
      termScore: Number(termScore.toFixed(3)),
      fields: matchedFields,
    });
  }

  const coverage = totalWeight > 0 ? matchedWeight / totalWeight : 0;
  return {
    score: Number(score.toFixed(3)),
    matched,
    matchedWeight: Number(matchedWeight.toFixed(3)),
    totalWeight: Number(totalWeight.toFixed(3)),
    coverage: Number(coverage.toFixed(4)),
  };
}

function hasStructuredFieldMatch(m) {
  const fields = Array.isArray(m?.fields) ? m.fields : [];
  return fields.some((f) => f !== 'body');
}

function isConcreteIdentifierMatch(m) {
  const lower = String(m?.lower || m?.term || '').toLowerCase();
  if (!lower) return false;
  if (/[0-9]/.test(lower)) return true;
  if (/[_./:@-]/.test(lower) && /[a-z0-9]/.test(lower)) return true;
  return false;
}

export function buildRelevanceSummary(match) {
  const matched = Array.isArray(match.matched) ? match.matched : [];
  const strongMatches = matched
    .filter((m) => {
      if (m.generic) return false;
      if (m.kind === 'kanjiSingle') return false;
      const structured = hasStructuredFieldMatch(m);
      const concrete = isConcreteIdentifierMatch(m);
      // Body-only generic words (non-identifier) must never enter strongMatches.
      if (!structured && !concrete) return false;
      if (m.kind === 'ascii') {
        return String(m.term || '').length >= 2 && Number(m.weight || 0) > 0;
      }
      return Number(m.weight || 0) >= 1.2;
    })
    .sort((a, b) => b.weight - a.weight);
  const strongWeight = strongMatches.reduce((acc, m) => acc + m.weight, 0);

  // Independent non-action matches (ecosystem names allowed as supporting evidence) for
  // the two-feature co-occurrence gate, excluding decomposition artifacts like node.js -> node/js.
  const informativeMatches = matched.filter(
    (m) => !m.genericAction && !m.derived && m.kind !== 'kanjiSingle',
  );
  const specificMatches = informativeMatches.filter((m) => !m.generic && !m.ecosystem);
  const anchorMatches = strongMatches;

  return {
    coverage: match.coverage,
    matchedCount: matched.length,
    matchedWeight: match.matchedWeight,
    totalWeight: match.totalWeight,
    strongMatches,
    strongWeight: Number(strongWeight.toFixed(3)),
    informativeMatches,
    specificMatches,
    anchorMatches,
  };
}

function escapeEpisodeFtsPhrase(term) {
  return `"${String(term).replace(/"/g, '""')}"`;
}

/**
 * Ranked Tier 2 episode search with script-aware Japanese + identifier matching.
 * Two-stage: score lightweight plain-text `episodes_fts` rows first (FTS5 MATCH
 * candidates, falling back to a lightweight string scan when candidates are sparse),
 * then load only the top `limit` episodes from `episodes` (parsing sentences_json once).
 */
export function searchEpisodesRanked(
  storeDir,
  query,
  { projectId = null, topic = null, limit = 50, includeFullContext = false } = {},
) {
  const dbPath = getEpisodesDbPath(storeDir);
  if (!existsSync(dbPath)) return [];
  const rawQuery = String(query || '').trim();
  if (!rawQuery) return [];
  const features = extractQueryFeatures(rawQuery);
  if (features.length === 0) return [];

  const maxResults = Math.max(1, Math.min(200, Number(limit) || 50));
  const db = new DatabaseSync(dbPath, { readOnly: true });
  let rankedIds = [];
  try {
    db.exec('PRAGMA busy_timeout=3000');
    const where = [];
    const params = [];
    if (projectId && projectId !== 'default' && projectId !== 'all') {
      where.push('project_id = ?');
      params.push(String(projectId));
    }
    if (topic && topic !== 'all') {
      where.push('topic = ?');
      params.push(normalizeTopic(topic, topic));
    }
    const filterClause = where.length > 0 ? ` AND ${where.join(' AND ')}` : '';
    const selectCols = `id, title, thread_title, topic, project_id, body_text, aliases_text`;

    // Stage 1a: FTS5 MATCH over already-plaintext episodes_fts (zero JSON.parse),
    // ordered by BM25 so rare/multi-term matches are never truncated by LIMIT 500.
    let rows = [];
    const ftsTerms = [...new Set(features.slice(0, 16).map((f) => f.term))]
      .filter((t) => typeof t === 'string' && t.trim().length > 0 && t.length <= 64)
      .slice(0, 20);
    const specificFtsTerms = [...new Set(
      features
        .filter((f) => !f.generic && !f.derived && f.kind !== 'kanjiSingle')
        .map((f) => f.term),
    )]
      .filter((t) => typeof t === 'string' && t.trim().length > 0 && t.length <= 64)
      .slice(0, 12);
    if (ftsTerms.length > 0) {
      const merged = new Map();
      const runFtsQuery = (expr) => {
        try {
          const found = db
            .prepare(
              `SELECT ${selectCols} FROM episodes_fts
               WHERE episodes_fts MATCH ?${filterClause}
               ORDER BY bm25(episodes_fts, 0.0, 5.0, 3.0, 2.0, 1.0, 1.5, 2.5) ASC
               LIMIT 500`,
            )
            .all(expr, ...params);
          for (const r of found) {
            const id = String(r.id);
            if (!merged.has(id)) merged.set(id, r);
          }
        } catch {
          // ignore FTS syntax issues
        }
      };
      if (specificFtsTerms.length >= 2) {
        runFtsQuery(specificFtsTerms.map(escapeEpisodeFtsPhrase).join(' AND '));
      }
      runFtsQuery(ftsTerms.map(escapeEpisodeFtsPhrase).join(' OR '));
      rows = [...merged.values()].slice(0, 500);
    }

    // Stage 1b: If FTS candidates are sparse (common for space-less Japanese), use a
    // lightweight string scan over episodes_fts — still zero JSON.parse.
    const fallbackThreshold = Math.max(20, maxResults);
    if (rows.length < fallbackThreshold) {
      rows = db
        .prepare(
          `SELECT ${selectCols} FROM episodes_fts
           ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}`,
        )
        .all(...params);
    }
    if (rows.length === 0) return [];

    const prepared = rows.map((row) => {
      const lowerFields = {
        id: String(row.id || '').toLowerCase(),
        title: String(row.title || '').toLowerCase(),
        threadTitle: String(row.thread_title || '').toLowerCase(),
        tags: String(row.aliases_text || '').toLowerCase(),
        topic: `${row.topic || ''} ${row.project_id || ''}`.toLowerCase(),
        body: String(row.body_text || '').toLowerCase(),
      };
      const haystack = [
        lowerFields.id,
        lowerFields.title,
        lowerFields.threadTitle,
        lowerFields.tags,
        lowerFields.topic,
        lowerFields.body,
      ].join('\n');
      return { row, lowerFields, haystack };
    });

    const haystacks = prepared.map((p) => p.haystack);
    const idfByLower = computeFeatureIdf(features, haystacks, { preLowered: true });
    let activeFeatures = features;
    const typoFeatures = expandTypoFeaturesForCorpus(features, idfByLower, haystacks, {
      preLowered: true,
    });
    if (typoFeatures.length > 0) {
      const typoIdf = computeFeatureIdf(typoFeatures, haystacks, { preLowered: true });
      for (const [k, v] of typoIdf.entries()) idfByLower.set(k, v);
      activeFeatures = [...features, ...typoFeatures];
    }
    if (idfByLower.size === 0) return [];

    const fieldWeights = { id: 2.2, title: 3.0, threadTitle: 2.0, tags: 2.6, topic: 1.2, body: 1.2 };
    const scored = [];
    for (const item of prepared) {
      const match = scoreFieldsWithFeatures(activeFeatures, item.lowerFields, fieldWeights, idfByLower, {
        preLowered: true,
      });
      if (match.score <= 0) continue;
      if (hasOnlyGenericActionMatches(match)) continue;
      const finalScore = match.score + match.matchedWeight * 0.8 * match.coverage;
      scored.push({
        id: String(item.row.id),
        score: Number(finalScore.toFixed(3)),
        relevance: buildRelevanceSummary(match),
      });
    }
    scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    rankedIds = scored.slice(0, maxResults);
  } finally {
    db.close();
  }
  if (rankedIds.length === 0) return [];

  const byId = loadEpisodesByIdsFromDb(
    storeDir,
    rankedIds.map((r) => r.id),
    { includeFullContext },
  );
  const out = [];
  for (const ranked of rankedIds) {
    const ep = byId.get(ranked.id);
    if (!ep) continue;
    out.push({ ...ep, score: ranked.score, relevance: ranked.relevance });
  }
  return out;
}

/**
 * Fast FTS5 candidate lookup on `episodes_fts` with IDF-weighted reranking.
 * Backward-compatible: `terms` may be an array of terms or a raw query string.
 */
export function searchEpisodeCandidatesFts(
  storeDir,
  terms,
  { projectId = null, topic = null, limit = 50, includeFullContext = false } = {},
) {
  const query = Array.isArray(terms)
    ? terms.map((t) => String(t || '').trim()).filter(Boolean).join(' ')
    : String(terms || '').trim();
  if (!query) return [];
  return searchEpisodesRanked(storeDir, query, { projectId, topic, limit, includeFullContext });
}

/**
 * Load cached LLM enrichment entries keyed by `content_hash`.
 */
export function loadExistingLlmCacheByHash(storeDir) {
  const dbPath = getEpisodesDbPath(storeDir);
  if (!existsSync(dbPath)) return new Map();
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=3000');
    const rows = db
      .prepare(
        `SELECT content_hash, llm_aliases_json, llm_enriched_at
         FROM episodes
         WHERE content_hash != '' AND (llm_enriched_at IS NOT NULL OR llm_aliases_json != '[]')`,
      )
      .all();
    const map = new Map();
    for (const r of rows) {
      map.set(String(r.content_hash), {
        llmAliases: safeJsonParse(r.llm_aliases_json, []),
        llmEnrichedAt: r.llm_enriched_at ? String(r.llm_enriched_at) : null,
      });
    }
    return map;
  } finally {
    db.close();
  }
}

/**
 * Aggregate statistics for Tier 2 episodes.
 */
export function getEpisodesDbStats(storeDir) {
  const dbPath = getEpisodesDbPath(storeDir);
  if (!existsSync(dbPath)) {
    return { totalEpisodes: 0, totalThreads: 0, byTopic: {}, byProject: {}, slotLedgerCount: 0 };
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=3000');
    const totalEpisodes = Number(
      db.prepare('SELECT COUNT(*) AS cnt FROM episodes').get()?.cnt || 0,
    );
    const totalThreads = Number(
      db.prepare('SELECT COUNT(DISTINCT thread_id) AS cnt FROM episodes').get()?.cnt || 0,
    );
    const topicRows = db
      .prepare('SELECT topic, COUNT(*) AS cnt FROM episodes GROUP BY topic ORDER BY cnt DESC')
      .all();
    const projRows = db
      .prepare('SELECT project_id, COUNT(*) AS cnt FROM episodes GROUP BY project_id ORDER BY cnt DESC')
      .all();
    const ledgerRow = db.prepare("SELECT value FROM meta WHERE key = 'slot_ledger'").get();
    const slotLedger = safeJsonParse(ledgerRow?.value, {});

    const byTopic = {};
    for (const r of topicRows) byTopic[String(r.topic)] = Number(r.cnt);
    const byProject = {};
    for (const r of projRows) byProject[String(r.project_id)] = Number(r.cnt);

    return {
      totalEpisodes,
      totalThreads,
      byTopic,
      byProject,
      slotLedgerCount: Object.keys(slotLedger).length,
    };
  } finally {
    db.close();
  }
}
