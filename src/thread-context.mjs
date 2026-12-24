/**
 * Tier 3: Raw Thread History Context Verifier (`memory_thread_context`)
 *
 * Reads `t3-history.sqlite` (and optional `statev2.sqlite` metadata) strictly read-only
 * to retrieve exact original turns around a specific `messageId`, `query`, or recent window
 * within a thread. Ensures primary-source verification when summarized/extracted memories omit details.
 */

import { existsSync, lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { extractQueryFeatures } from './episodes-db.mjs';
import { expandQueryTerms } from './lexical-expander.mjs';
import { formatJst, normalizeText, redactSecrets } from './vendor/t3-history.mjs';

export const DEFAULT_HISTORY_DB_PATH =
  process.env.BABELEA_HISTORY_DB ||
  join(homedir(), '.local', 'share', 'babelea', 'history', 't3-history.sqlite');

export const DEFAULT_T3_STATE_DB_PATH =
  process.env.T3_STATE_DB ||
  join(homedir(), '.t3', 'userdata', 'statev2.sqlite');

function isRegularFile(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  try {
    const st = lstatSync(filePath);
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function sqliteRoUri(filePath) {
  const abs = resolve(filePath);
  return `file:${encodeURI(abs).replace(/\?/g, '%3F').replace(/#/g, '%23')}?mode=ro`;
}

function readThreadMetadataFromT3State(threadId, t3StateDbPath) {
  if (!isRegularFile(t3StateDbPath)) return null;
  let db;
  try {
    db = new DatabaseSync(sqliteRoUri(t3StateDbPath), { readOnly: true });
    db.exec('PRAGMA busy_timeout=2000');
    const row = db
      .prepare(
        'SELECT title, payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ? LIMIT 1',
      )
      .get(threadId);
    if (!row) return null;
    let payload = {};
    try {
      payload = JSON.parse(row.payload_json || '{}') || {};
    } catch {
      payload = {};
    }
    return {
      title: row.title ? String(row.title) : payload.title ? String(payload.title) : null,
      worktreePath: payload.worktreePath ? String(payload.worktreePath) : null,
      parentThreadId: payload.lineage?.parentThreadId
        ? String(payload.lineage.parentThreadId)
        : null,
      relationshipToParent: payload.lineage?.relationshipToParent
        ? String(payload.lineage.relationshipToParent)
        : null,
    };
  } catch {
    return null;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore close error
      }
    }
  }
}

function truncateMessageText(rawText, maxChars) {
  const redacted = redactSecrets(String(rawText ?? '')).text.trim();
  if (redacted.length <= maxChars) {
    return { text: redacted, truncated: false, totalChars: redacted.length };
  }
  const headChars = Math.max(80, Math.floor(maxChars * 0.72));
  const tailChars = Math.max(40, maxChars - headChars - 24);
  const sliced = `${redacted.slice(0, headChars)}\n…[中略 ${redacted.length - headChars - tailChars} 文字]…\n${redacted.slice(redacted.length - tailChars)}`;
  return { text: sliced, truncated: true, totalChars: redacted.length };
}

/**
 * Fetch surrounding message context from a thread in `t3-history.sqlite`.
 */
export function getThreadContext({
  threadId,
  messageId = null,
  query = null,
  window = 2,
  maxCharsPerMessage = 1400,
  historyDbPath = DEFAULT_HISTORY_DB_PATH,
  t3StateDbPath = null,
} = {}) {
  const rawThreadId = String(threadId || '').trim();
  if (!rawThreadId) {
    throw new Error('threadId is required for getThreadContext');
  }
  if (!historyDbPath || !existsSync(historyDbPath) || !isRegularFile(historyDbPath)) {
    return {
      found: false,
      available: false,
      reason: 'history_db_unavailable',
      threadId: rawThreadId,
      messages: [],
    };
  }

  const safeWindow = Math.max(0, Math.min(15, Number.isInteger(window) ? window : 2));
  const safeMaxChars = Math.max(
    120,
    Math.min(12000, Number.isInteger(maxCharsPerMessage) ? maxCharsPerMessage : 1400),
  );

  const db = new DatabaseSync(sqliteRoUri(historyDbPath), { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=3000');

    // 1. Resolve exact thread_id (or unambiguous prefix/suffix >= 6 chars)
    let resolvedThreadId = null;
    const exact = db
      .prepare('SELECT thread_id FROM messages WHERE thread_id = ? LIMIT 1')
      .get(rawThreadId);
    if (exact) {
      resolvedThreadId = String(exact.thread_id);
    } else if (rawThreadId.length >= 6) {
      const candidates = db
        .prepare(
          `SELECT DISTINCT thread_id
           FROM messages
           WHERE thread_id LIKE ? OR thread_id LIKE ?
           ORDER BY thread_id ASC
           LIMIT 6`,
        )
        .all(`${rawThreadId}%`, `%${rawThreadId}`)
        .map((r) => String(r.thread_id));

      if (candidates.length === 1) {
        resolvedThreadId = candidates[0];
      } else if (candidates.length > 1) {
        return {
          found: false,
          available: true,
          reason: 'ambiguous_thread_id',
          threadId: rawThreadId,
          candidateThreadIds: candidates,
          messages: [],
        };
      }
    }

    if (!resolvedThreadId) {
      return {
        found: false,
        available: true,
        reason: 'thread_not_found',
        threadId: rawThreadId,
        messages: [],
      };
    }

    // 2. Load ordered messages in this thread
    const rows = db
      .prepare(
        `SELECT id, message_id, thread_id, project_id, project_title,
                role, created_at, updated_at, text, norm_text, char_count
         FROM messages
         WHERE thread_id = ?
         ORDER BY created_at ASC, id ASC`,
      )
      .all(resolvedThreadId);

    if (rows.length === 0) {
      return {
        found: false,
        available: true,
        reason: 'thread_empty',
        threadId: resolvedThreadId,
        messages: [],
      };
    }

    // 3. Determine anchor index
    let anchorIndex = rows.length - 1;
    let anchorReason = 'latest';

    if (messageId && String(messageId).trim()) {
      const targetMsg = String(messageId).trim();
      let idx = rows.findIndex((r) => String(r.message_id) === targetMsg);
      if (idx < 0 && targetMsg.length >= 8) {
        idx = rows.findIndex(
          (r) =>
            String(r.message_id).endsWith(targetMsg) ||
            String(r.message_id).startsWith(targetMsg),
        );
      }
      if (idx >= 0) {
        anchorIndex = idx;
        anchorReason = 'message_id';
      } else {
        anchorReason = 'message_id_not_found_fallback_latest';
      }
    } else if (query && String(query).trim()) {
      const rawQ = String(query).trim();
      const normQ = normalizeText(rawQ);
      const terms = normQ.split(/\s+/).filter(Boolean);
      const features = extractQueryFeatures(rawQ, { maxFeatures: 24 });
      const expanded = expandQueryTerms(rawQ, { maxExtra: 6 })
        .map((t) => normalizeText(String(t || '').trim()))
        .filter((t) => t.length >= 2 && !terms.includes(t));
      let bestIdx = -1;
      let bestScore = 0;

      for (let i = 0; i < rows.length; i += 1) {
        const hay = String(rows[i].norm_text || normalizeText(String(rows[i].text || '')));
        let score = 0;
        const matchedConcepts = new Set();
        if (hay.includes(normQ)) score += 6;
        for (const t of terms) {
          if (hay.includes(t)) {
            score += 2;
            if (t.length >= 2) matchedConcepts.add(t);
          }
        }
        for (const f of features) {
          if (f.kind === 'kanjiSingle') continue;
          const needle = normalizeText(f.lower);
          if (needle && hay.includes(needle)) {
            score += f.isAlias ? Math.min(1.5, f.baseWeight * 0.9) : Math.min(3.0, f.baseWeight * 0.8);
            if (!f.derived && !f.generic && needle.length >= 2) {
              matchedConcepts.add(needle);
            }
          }
        }
        for (const ex of expanded) {
          if (hay.includes(ex)) {
            score += 1.5;
            if (!matchedConcepts.has(ex)) {
              matchedConcepts.add(`syn:${ex}`);
            }
          }
        }
        // Multi-concept coverage bonus: prefer messages matching multiple distinct concepts
        // (including synonym expansions) over messages hitting a single token repeatedly.
        if (matchedConcepts.size >= 2) {
          score += (matchedConcepts.size - 1) * 2.5;
        }
        if (rows[i].role === 'user' && score > 0) score += 0.25;
        if (score > bestScore || (score > 0 && score === bestScore)) {
          bestScore = score;
          bestIdx = i;
        }
      }

      if (bestIdx >= 0) {
        anchorIndex = bestIdx;
        anchorReason = 'query_match';
      } else {
        anchorReason = 'query_no_match_fallback_latest';
      }
    }

    const startIndex =
      anchorReason === 'latest'
        ? Math.max(0, rows.length - (safeWindow * 2 + 1))
        : Math.max(0, anchorIndex - safeWindow);
    const endIndex =
      anchorReason === 'latest'
        ? rows.length - 1
        : Math.min(rows.length - 1, anchorIndex + safeWindow);

    const selected = [];
    for (let i = startIndex; i <= endIndex; i += 1) {
      const r = rows[i];
      const formatted = truncateMessageText(r.text, safeMaxChars);
      selected.push({
        ordinal: i + 1,
        isAnchor: i === anchorIndex,
        messageId: String(r.message_id),
        role: String(r.role),
        createdAt: String(r.created_at),
        createdAtJst: formatJst(String(r.created_at)),
        text: formatted.text,
        truncated: formatted.truncated,
        totalChars: formatted.totalChars,
      });
    }

    const effectiveStateDb =
      t3StateDbPath ||
      (resolve(historyDbPath) === resolve(DEFAULT_HISTORY_DB_PATH)
        ? DEFAULT_T3_STATE_DB_PATH
        : null);
    const meta = effectiveStateDb
      ? readThreadMetadataFromT3State(resolvedThreadId, effectiveStateDb)
      : null;

    return {
      found: true,
      available: true,
      tier: 'tier3_raw_history',
      threadId: resolvedThreadId,
      title: meta?.title || null,
      projectId: String(rows[0].project_id),
      projectTitle: String(rows[0].project_title || rows[0].project_id),
      worktreePath: meta?.worktreePath || null,
      parentThreadId: meta?.parentThreadId || null,
      totalMessagesInThread: rows.length,
      anchorIndex: anchorIndex + 1,
      anchorReason,
      range: { fromOrdinal: startIndex + 1, toOrdinal: endIndex + 1 },
      messages: selected,
    };
  } finally {
    db.close();
  }
}
