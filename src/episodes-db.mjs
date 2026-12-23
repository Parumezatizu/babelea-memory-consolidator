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

function buildFtsFields(record) {
  const sentences = Array.isArray(record.selectedSentences) ? record.selectedSentences : [];
  const bodyText = sentences
    .filter((s) => s && typeof s === 'object' && !s.suspectedInjection && s.lifecycle !== 'superseded' && s.status !== 'retracted')
    .map((s) => String(s.text || '').trim())
    .filter(Boolean)
    .join('\n');

  const aliasTokens = [
    ...(Array.isArray(record.aliases) ? record.aliases : []),
    ...(Array.isArray(record.tags) ? record.tags : []),
  ]
    .map((a) => (typeof a === 'string' ? a.trim() : typeof a?.alias === 'string' ? a.alias.trim() : ''))
    .filter(Boolean)
    .join(' ');

  return { bodyText, aliasesText: aliasTokens };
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
  const { bodyText, aliasesText } = buildFtsFields(rec);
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
        const { bodyText, aliasesText } = buildFtsFields(ep);
        delFtsStmt.run(String(ep.id));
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
 * Fast FTS5 candidate lookup on `episodes_fts` (avoids scanning all episodes when filtering by project/topic or fallback).
 */
export function searchEpisodeCandidatesFts(
  storeDir,
  terms,
  { projectId = null, topic = null, limit = 50, includeFullContext = false } = {},
) {
  const dbPath = getEpisodesDbPath(storeDir);
  if (!existsSync(dbPath)) return [];
  const cleanTerms = (Array.isArray(terms) ? terms : [])
    .map((t) => String(t || '').trim())
    .filter((t) => t.length >= 2);
  if (cleanTerms.length === 0) return [];

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=3000');
    const expr = cleanTerms.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ');
    const ftsIds = new Set();

    try {
      const rows = db
        .prepare(
          `SELECT id, bm25(episodes_fts, 0.0, 2.5, 2.0, 1.5, 1.0, 1.2, 1.5) AS bm25_score
           FROM episodes_fts
           WHERE episodes_fts MATCH ?
           ORDER BY bm25_score ASC
           LIMIT ?`,
        )
        .all(expr, Math.max(20, limit * 2));
      for (const r of rows) ftsIds.add(String(r.id));
    } catch {
      // ignore punctuation syntax error and fall through to substring query
    }

    if (ftsIds.size < 5) {
      for (const term of cleanTerms.slice(0, 6)) {
        const tl = term.toLowerCase();
        const subRows = db
          .prepare(
            `SELECT id FROM episodes
             WHERE (instr(lower(title), ?) > 0
                OR instr(lower(thread_title), ?) > 0
                OR instr(lower(aliases_json), ?) > 0
                OR instr(lower(sentences_json), ?) > 0)
             LIMIT ?`,
          )
          .all(tl, tl, tl, tl, limit);
        for (const r of subRows) ftsIds.add(String(r.id));
      }
    }

    if (ftsIds.size === 0) return [];
    const byId = loadEpisodesByIdsFromDb(storeDir, [...ftsIds], { includeFullContext });
    let list = [...byId.values()];
    if (projectId && projectId !== 'default' && projectId !== 'all') {
      list = list.filter((e) => e.projectId === projectId);
    }
    if (topic && topic !== 'all') {
      const normT = normalizeTopic(topic, topic);
      list = list.filter((e) => e.topic === normT);
    }
    return list;
  } finally {
    db.close();
  }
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
