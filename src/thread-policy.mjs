/**
 * Cross-Harness Thread Memory Policy & Turn-1 SSOT Digest Generator (Level 4)
 *
 * Manages `<storeDir>/thread-policy.json` atomically (mode 0o600), resolves
 * thread metadata from T3 Code `statev2.sqlite` (read-only), enforces
 * per-thread/per-worktree memory OFF policies safely (never blocking all
 * threads via home directory), and generates compact Turn-1 Tier 1 SSOT digests.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { getSsotPaths, searchSsot } from './ssot-store.mjs';
import { writeJsonAtomic } from './store-lock.mjs';
import { inferThreadTopic } from './topic-inferrer.mjs';

export const DEFAULT_STATE_DB_PATH =
  process.env.T3_STATE_DB || join(homedir(), '.t3', 'userdata', 'statev2.sqlite');

const POLICY_FILENAME = 'thread-policy.json';

function normalizeAbsPath(p) {
  if (!p || typeof p !== 'string') return null;
  const trimmed = p.trim();
  if (!trimmed) return null;
  const resolved = resolve(trimmed).replace(/\\/g, '/');
  return resolved.length > 1 ? resolved.replace(/\/+$/, '') : resolved;
}

function getNormalizedHome() {
  return normalizeAbsPath(homedir());
}

function sqliteRoUri(filePath) {
  const abs = resolve(filePath);
  return `file:${encodeURI(abs).replace(/\?/g, '%3F').replace(/#/g, '%23')}?mode=ro`;
}

function openStateDbRo(stateDbPath) {
  if (!stateDbPath || !existsSync(stateDbPath)) return null;
  try {
    const db = new DatabaseSync(sqliteRoUri(stateDbPath), { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout=1500');
    } catch {
      // ignore pragma error in read-only edge cases
    }
    return db;
  } catch {
    return null;
  }
}

function parsePayloadJson(raw) {
  if (!raw || typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function isRunningThreadRow(row, payload) {
  const activeProviderThreadId = String(row?.active_provider_thread_id || '');
  if (activeProviderThreadId.includes('pending') && activeProviderThreadId.includes('run')) {
    return true;
  }
  const latestTurnState = String(payload?.latestTurn?.state || '');
  if (latestTurnState === 'running') {
    return true;
  }
  return false;
}

function rowToThreadInfo(row, payload) {
  const worktreeRaw = payload?.worktreePath || null;
  const worktreePath = worktreeRaw ? normalizeAbsPath(String(worktreeRaw)) : null;
  const isSubagent = Boolean(payload?.lineage?.parentThreadId);
  return {
    threadId: String(row.thread_id),
    projectId: row.project_id ? String(row.project_id) : null,
    title: row.title ? String(row.title) : null,
    worktreePath,
    isSubagent,
  };
}

export function getPolicyPath(storeDir) {
  return join(resolve(storeDir), POLICY_FILENAME);
}

function emptyPolicy() {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    disabledThreads: {},
    disabledWorktrees: {},
  };
}

export function loadThreadPolicy(storeDir) {
  const policyPath = getPolicyPath(storeDir);
  if (!existsSync(policyPath)) {
    return emptyPolicy();
  }
  try {
    const raw = readFileSync(policyPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return emptyPolicy();
    return {
      version: 1,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      disabledThreads:
        parsed.disabledThreads && typeof parsed.disabledThreads === 'object' && !Array.isArray(parsed.disabledThreads)
          ? { ...parsed.disabledThreads }
          : {},
      disabledWorktrees:
        parsed.disabledWorktrees && typeof parsed.disabledWorktrees === 'object' && !Array.isArray(parsed.disabledWorktrees)
          ? { ...parsed.disabledWorktrees }
          : {},
    };
  } catch {
    return emptyPolicy();
  }
}

export function saveThreadPolicy(storeDir, policy) {
  const root = resolve(storeDir);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const policyPath = getPolicyPath(root);
  const next = {
    version: 1,
    updatedAt: new Date().toISOString(),
    disabledThreads: policy.disabledThreads || {},
    disabledWorktrees: policy.disabledWorktrees || {},
  };
  writeJsonAtomic(policyPath, next, { mode: 0o600 });
  try {
    chmodSync(policyPath, 0o600);
  } catch {
    // ignore chmod issues on non-POSIX filesystems
  }
  return next;
}

/**
 * Resolve thread metadata from T3 Code `statev2.sqlite` (read-only).
 * Never throws when the DB is missing, locked, or malformed.
 */
export function resolveThreadFromStateDb({
  threadId = null,
  cwd = null,
  stateDbPath = DEFAULT_STATE_DB_PATH,
} = {}) {
  const cleanThreadId = threadId ? String(threadId).trim() : '';
  const normCwd = normalizeAbsPath(cwd);
  if (!cleanThreadId && !normCwd) return null;

  const db = openStateDbRo(stateDbPath);
  if (!db) return null;

  try {
    if (cleanThreadId) {
      const row = db
        .prepare(
          `SELECT thread_id, project_id, title, active_provider_thread_id, payload_json
           FROM orchestration_v2_projection_threads
           WHERE thread_id = ?
           LIMIT 1`,
        )
        .get(cleanThreadId);
      if (!row) return null;
      const payload = parsePayloadJson(row.payload_json);
      return rowToThreadInfo(row, payload);
    }

    const candidates = [normCwd];
    if (cwd && cwd !== normCwd) candidates.push(String(cwd).trim());
    const placeholders = candidates.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT thread_id, project_id, title, active_provider_thread_id, payload_json
         FROM orchestration_v2_projection_threads
         WHERE json_extract(payload_json, '$.worktreePath') IN (${placeholders})
         LIMIT 50`,
      )
      .all(...candidates);

    if (!rows || rows.length === 0) return null;

    const scored = rows.map((row, idx) => {
      const payload = parsePayloadJson(row.payload_json);
      const isDeleted = Boolean(payload?.deletedAt);
      const isSubagent = Boolean(payload?.lineage?.parentThreadId);
      const isRunning = isRunningThreadRow(row, payload);
      const updatedMs = Date.parse(String(payload?.updatedAt || payload?.createdAt || '')) || 0;
      return {
        row,
        payload,
        isDeleted,
        isSubagent,
        isRunning,
        updatedMs,
        idx,
      };
    });

    const activePool = scored.some((s) => !s.isDeleted)
      ? scored.filter((s) => !s.isDeleted)
      : scored;

    activePool.sort((a, b) => {
      if (a.isSubagent !== b.isSubagent) return a.isSubagent ? 1 : -1;
      if (a.isRunning !== b.isRunning) return a.isRunning ? -1 : 1;
      if (b.updatedMs !== a.updatedMs) return b.updatedMs - a.updatedMs;
      return b.idx - a.idx;
    });

    const best = activePool[0];
    return rowToThreadInfo(best.row, best.payload);
  } catch {
    return null;
  } finally {
    try {
      db.close();
    } catch {
      // ignore close error
    }
  }
}

function getRunningParentThreadsFromStateDb(stateDbPath) {
  const db = openStateDbRo(stateDbPath);
  if (!db) return [];
  try {
    const rows = db
      .prepare(
        `SELECT thread_id, project_id, title, active_provider_thread_id, payload_json
         FROM orchestration_v2_projection_threads
         WHERE active_provider_thread_id LIKE '%pending%3Arun%'
            OR json_extract(payload_json, '$.latestTurn.state') = 'running'`,
      )
      .all();

    const result = [];
    for (const row of rows) {
      const payload = parsePayloadJson(row.payload_json);
      if (payload?.deletedAt) continue;
      if (payload?.lineage?.parentThreadId) continue;
      result.push(rowToThreadInfo(row, payload));
    }
    return result;
  } catch {
    return [];
  } finally {
    try {
      db.close();
    } catch {
      // ignore close error
    }
  }
}

/**
 * Enable or disable long-term memory for a thread/worktree.
 * Never inserts the user's home directory into `disabledWorktrees`.
 */
export function setThreadMemoryDisabled({
  storeDir,
  threadId = null,
  cwd = null,
  title = null,
  disabled,
  reason = 'manual',
  stateDbPath = DEFAULT_STATE_DB_PATH,
} = {}) {
  const policy = loadThreadPolicy(storeDir);
  const homeNorm = getNormalizedHome();

  let effThreadId = threadId ? String(threadId).trim() : '';
  let effCwd = normalizeAbsPath(cwd);
  let effTitle = title ? String(title).trim() : null;

  let resolved = null;
  if (effThreadId) {
    resolved = resolveThreadFromStateDb({ threadId: effThreadId, stateDbPath });
  } else if (effCwd) {
    resolved = resolveThreadFromStateDb({ cwd: effCwd, stateDbPath });
  }

  if (resolved) {
    if (!effThreadId) effThreadId = resolved.threadId;
    if (!effCwd && resolved.worktreePath) effCwd = resolved.worktreePath;
    if (!effTitle && resolved.title) effTitle = resolved.title;
  }

  if (!effThreadId && effCwd) {
    effThreadId = `cwd:${effCwd}`;
  }
  if (!effThreadId) {
    throw new Error('Either threadId or cwd is required for setThreadMemoryDisabled');
  }

  const nowIso = new Date().toISOString();
  const isDisabled = Boolean(disabled);
  let entry = null;

  if (isDisabled) {
    entry = {
      threadId: effThreadId,
      disabled: true,
      worktreePath: effCwd || null,
      title: effTitle || null,
      reason: String(reason || 'manual'),
      updatedAt: nowIso,
    };
    policy.disabledThreads[effThreadId] = entry;
    if (effCwd && effCwd !== homeNorm) {
      policy.disabledWorktrees[effCwd] = effThreadId;
    }
  } else {
    const existing = policy.disabledThreads[effThreadId];
    const existingWt = existing?.worktreePath ? normalizeAbsPath(existing.worktreePath) : null;
    delete policy.disabledThreads[effThreadId];

    if (effCwd && policy.disabledWorktrees[effCwd]) {
      delete policy.disabledWorktrees[effCwd];
    }
    if (existingWt && policy.disabledWorktrees[existingWt]) {
      delete policy.disabledWorktrees[existingWt];
    }
    for (const [wt, mappedId] of Object.entries(policy.disabledWorktrees)) {
      if (mappedId === effThreadId) {
        delete policy.disabledWorktrees[wt];
      }
    }
  }

  const saved = saveThreadPolicy(storeDir, policy);
  return {
    threadId: effThreadId,
    worktreePath: effCwd || null,
    title: effTitle || null,
    disabled: isDisabled,
    entry,
    policy: saved,
  };
}

/**
 * Determine whether memory operations should be blocked for the given execution context.
 */
export function isMemoryDisabledForContext({
  storeDir,
  threadId = process.env.T3_THREAD_ID,
  cwd = process.cwd(),
  stateDbPath = DEFAULT_STATE_DB_PATH,
} = {}) {
  const policy = loadThreadPolicy(storeDir);
  const disabledThreads = policy.disabledThreads || {};
  const disabledWorktrees = policy.disabledWorktrees || {};

  const cleanThreadId = threadId ? String(threadId).trim() : '';
  const normCwd = normalizeAbsPath(cwd);
  const homeNorm = getNormalizedHome();

  // 1. Direct threadId match
  if (cleanThreadId && Object.prototype.hasOwnProperty.call(disabledThreads, cleanThreadId)) {
    return {
      disabled: true,
      matchedBy: 'threadId',
      threadId: cleanThreadId,
      entry: disabledThreads[cleanThreadId],
    };
  }

  // 2. Worktree path match (never match homedir itself)
  if (normCwd && normCwd !== homeNorm && Object.prototype.hasOwnProperty.call(disabledWorktrees, normCwd)) {
    const mappedId = disabledWorktrees[normCwd];
    return {
      disabled: true,
      matchedBy: 'worktreePath',
      threadId: mappedId,
      entry: disabledThreads[mappedId] || null,
    };
  }

  // 3. Resolve thread from cwd via statev2.sqlite (skip homedir so shared MCP processes don't hit random threads)
  if (normCwd && normCwd !== homeNorm) {
    const resolved = resolveThreadFromStateDb({ cwd: normCwd, stateDbPath });
    if (resolved && Object.prototype.hasOwnProperty.call(disabledThreads, resolved.threadId)) {
      return {
        disabled: true,
        matchedBy: 'stateDb-cwd',
        threadId: resolved.threadId,
        entry: disabledThreads[resolved.threadId],
      };
    }
  }

  // 4. Shared MCP process fallback (cwd === homedir && no threadId)
  if (
    normCwd === homeNorm &&
    !cleanThreadId &&
    Object.keys(disabledThreads).length > 0
  ) {
    const running = getRunningParentThreadsFromStateDb(stateDbPath);
    if (
      running.length > 0 &&
      running.every((r) => Object.prototype.hasOwnProperty.call(disabledThreads, r.threadId))
    ) {
      return {
        disabled: true,
        matchedBy: 'activeRunningThread',
        threadId: running[0].threadId,
        entry: disabledThreads[running[0].threadId],
      };
    }
  }

  return { disabled: false, matchedBy: null, threadId: cleanThreadId || null };
}

function estimateTokens(text) {
  return Math.ceil(String(text || '').length / 3.2);
}

function toOneLineSummary(item, maxChars = 120) {
  const raw = String(item?.body || item?.snippet || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!raw) return '';
  if (raw.length <= maxChars) return raw;
  return `${raw.slice(0, maxChars - 1)}…`;
}

function getActiveSsotByTopic(storeDir, topic, limit = 4) {
  if (!topic || topic === 'general') return [];
  let paths;
  try {
    paths = getSsotPaths(storeDir);
  } catch {
    return [];
  }
  if (!existsSync(paths.dbPath)) return [];

  let db;
  try {
    db = new DatabaseSync(sqliteRoUri(paths.dbPath), { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout=1500');
    } catch {
      // ignore
    }
    const rows = db
      .prepare(
        `SELECT id, topic, project, category, title, status, confirmed, tags, body, updated_at
         FROM items
         WHERE topic = ?
           AND status NOT IN ('superseded', 'deprecated')
         ORDER BY updated_at DESC, confirmed DESC
         LIMIT ?`,
      )
      .all(topic, limit);
    return rows.map((r) => ({
      id: String(r.id),
      topic: String(r.topic),
      project: String(r.project || r.topic),
      category: String(r.category || 'knowledge'),
      title: String(r.title || r.id),
      status: String(r.status || 'confirmed'),
      confirmed: String(r.confirmed || ''),
      tags: String(r.tags || ''),
      body: String(r.body || ''),
      updatedAt: String(r.updated_at || ''),
    }));
  } catch {
    return [];
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Relevance gate for Turn-1 auto-injection.
 * Rejects hits supported only by low-specificity generic development/ecosystem terms.
 * Injection is allowed only when either:
 *   (1) a specific anchor matched (identifier/config key/number/port/compound term, or a
 *       non-generic term present in structured fields such as title/tags/topic/id), or
 *   (2) multiple independent informative features co-occur with at least one specific term
 *       (e.g. SQLite + WAL or PostgreSQL + 接続プール).
 */
function isRelevantDigestHit(item) {
  const rel = item?.relevance;
  if (!rel) return false;
  const anchors = Array.isArray(rel.anchorMatches)
    ? rel.anchorMatches
    : Array.isArray(rel.strongMatches)
      ? rel.strongMatches
      : [];
  if (anchors.length > 0) return true;

  const informative = Array.isArray(rel.informativeMatches) ? rel.informativeMatches : [];
  const specific = Array.isArray(rel.specificMatches) ? rel.specificMatches : [];
  const independentInformative = informative.filter(
    (m) => !m.derived && !m.genericAction && m.kind !== 'kanjiSingle',
  );
  const independentSpecific = specific.filter(
    (m) => !m.derived && m.kind !== 'kanjiSingle',
  );
  if (independentInformative.length >= 2 && independentSpecific.length >= 1) return true;
  return false;
}

/**
 * Build a compact Turn-1 Tier 1 SSOT digest (<= maxTokens, 0 tokens when irrelevant or disabled).
 */
export function buildTurn1SsotDigest({
  storeDir,
  threadId = process.env.T3_THREAD_ID,
  cwd = process.cwd(),
  prompt = '',
  maxTokens = 300,
  stateDbPath = DEFAULT_STATE_DB_PATH,
} = {}) {
  const policyCheck = isMemoryDisabledForContext({
    storeDir,
    threadId,
    cwd,
    stateDbPath,
  });
  if (policyCheck.disabled) {
    return {
      disabled: true,
      topic: null,
      count: 0,
      estimatedTokens: 0,
      digest: '',
      items: [],
    };
  }

  const resolved = resolveThreadFromStateDb({ threadId, cwd, stateDbPath });
  const topic = inferThreadTopic({
    projectId: resolved?.projectId || '',
    worktreePath: resolved?.worktreePath || cwd || '',
    title: resolved?.title || '',
    sampleText: prompt || '',
  });

  const merged = [];
  const seenIds = new Set();
  const pushUnique = (item) => {
    if (!item || !item.id || seenIds.has(item.id)) return;
    if (item.status === 'superseded' || item.status === 'deprecated') return;
    seenIds.add(item.id);
    merged.push(item);
  };

  if (topic && topic !== 'general') {
    const byTopic = getActiveSsotByTopic(storeDir, topic, 4);
    for (const item of byTopic) pushUnique(item);
  }

  const cleanPrompt = String(prompt || '').trim();
  if (cleanPrompt.length >= 5) {
    try {
      const searched = searchSsot(storeDir, cleanPrompt, { limit: 6 });
      const relevant = searched.filter(isRelevantDigestHit);
      if (relevant.length > 0) {
        const topScore = Math.max(...relevant.map((it) => Number(it.score) || 0));
        const cutoff = topScore * 0.55;
        for (const item of relevant) {
          if (topScore > 0 && Number(item.score) < cutoff) continue;
          pushUnique(item);
        }
      }
    } catch {
      // ignore missing/corrupt ssot store
    }
  }

  if (merged.length === 0) {
    return {
      disabled: false,
      topic,
      count: 0,
      estimatedTokens: 0,
      digest: '',
      items: [],
    };
  }

  const headerLines = [
    `[確定記憶ダイジェスト (Tier 1 SSOT / topic: ${topic})]`,
    '関連する確定仕様・方針（詳細や過去経緯が必要な場合のみ memory_recall / memory_thread_context を使用）:',
  ];

  const tokenCap = Math.max(80, Number(maxTokens) || 300);
  const selectedItems = [];
  const bodyLines = [];

  for (const item of merged.slice(0, 5)) {
    const oneLine = toOneLineSummary(item, 120);
    const candidateLine = `- [${item.category}/${item.id}] ${item.title}${oneLine ? `: ${oneLine}` : ''}`;
    const candidateDigest = [...headerLines, ...bodyLines, candidateLine].join('\n');
    if (selectedItems.length > 0 && estimateTokens(candidateDigest) > tokenCap) {
      break;
    }
    if (estimateTokens(candidateDigest) > tokenCap) {
      // Trim the single item to fit inside tokenCap if possible
      const availableChars = Math.max(
        20,
        Math.floor(tokenCap * 3.2) - [...headerLines, `- [${item.category}/${item.id}] ${item.title}: `].join('\n').length - 2,
      );
      const trimmedSummary = toOneLineSummary(item, availableChars);
      bodyLines.push(`- [${item.category}/${item.id}] ${item.title}${trimmedSummary ? `: ${trimmedSummary}` : ''}`);
      selectedItems.push(item);
      break;
    }
    bodyLines.push(candidateLine);
    selectedItems.push(item);
  }

  const digest = [...headerLines, ...bodyLines].join('\n');
  return {
    disabled: false,
    topic,
    count: selectedItems.length,
    estimatedTokens: estimateTokens(digest),
    digest,
    items: selectedItems.map((it) => ({
      id: it.id,
      title: it.title,
      category: it.category,
      topic: it.topic,
      summary: toOneLineSummary(it, 120),
    })),
  };
}
