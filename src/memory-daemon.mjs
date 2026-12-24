#!/usr/bin/env node
/**
 * Babelea Memory Consolidator Local HTTP Daemon & Standalone Management Console (`:18796`)
 *
 * Features:
 * - Zero external npm dependencies (Node.js >= 24 built-in `node:http`, `node:fs`, `node:sqlite`).
 * - Built-in bilingual browser console (`GET /` via `src/web-dashboard.mjs`) for single-harness users
 *   (Claude Code, Codex CLI, Cursor, Windsurf, OpenCode, Pi) and full REST API for `t3code-memory-plugin`.
 * - Debounced & coalesced async incremental sync queue (`POST /api/sync`) supporting generic log directories
 *   (`--input`) and/or T3 history SQLite.
 * - Cross-harness workspace/thread opt-out policy (`GET/POST /api/thread-policy`).
 * - Tier 1 SSOT management (`GET /api/ssot`, `POST /api/ssot/record`, `POST /api/ssot/supersede`).
 * - Federated 3-tier recall (`POST /api/recall`) & Turn-1 cheat-sheet simulator (`GET/POST /api/digest`).
 */

import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { DEFAULT_BABELEA_BIN, hasBabeleaBinary } from './babelea-bridge.mjs';
import { assertSafeStoreDir } from './bridge/store.mjs';
import { runSleepConsolidation } from './sleep-worker.mjs';
import { getSsotPaths } from './ssot-store.mjs';
import { writeJsonAtomic } from './store-lock.mjs';
import {
  DEFAULT_STATE_DB_PATH,
  buildTurn1SsotDigest,
  isMemoryDisabledForContext,
  loadThreadPolicy,
  resolveThreadFromStateDb,
  setThreadMemoryDisabled,
} from './thread-policy.mjs';
import {
  auditSsotStore,
  createStoreBackup,
  getMemoryStats,
  inspectIngestionLag,
  recallMemory,
  recordMemoryDecision,
  supersedeMemoryDecision,
} from './unified-memory.mjs';
import { renderDashboardHtml } from './web-dashboard.mjs';

const execFileAsync = promisify(execFile);

export const DAEMON_VERSION = '1.0.0';
const MAX_BODY_BYTES = 256 * 1024;
const DEFAULT_PORT = Number(process.env.BABELEA_DAEMON_PORT || process.env.T3_MEMORY_DAEMON_PORT || 18796);
const DEFAULT_HOST = process.env.BABELEA_DAEMON_HOST || '127.0.0.1';
const DEFAULT_DEBOUNCE_MS = 1500;
const SNAPSHOT_FILENAME = 't3-memory-state.json';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const DEFAULT_CLI_PATH = join(__dirname, 'cli.mjs');

export const DEFAULT_STORE_DIR =
  process.env.BABELEA_MEMORY_STORE ||
  process.env.T3_MEMORY_STORE ||
  join(homedir(), '.local', 'share', 'babelea-consolidated', 'default');

const DEFAULT_HISTORY_DB_PATH =
  process.env.BABELEA_HISTORY_DB ||
  join(homedir(), '.local', 'share', 'babelea', 'history', 't3-history.sqlite');

const DEFAULT_HISTORY_INDEXER_PATH =
  process.env.BABELEA_HISTORY_INDEXER ||
  [
    join(homedir(), '.local', 'share', 'babelea', 'bin', 'babelea-t3-history-index'),
    join(homedir(), '.local', 'bin', 'babelea-t3-history-index'),
  ].find((candidate) => existsSync(candidate)) ||
  join(homedir(), '.local', 'share', 'babelea', 'bin', 'babelea-t3-history-index');

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function detectDefaultClientDirs() {
  const versionsDir = join(homedir(), '.t3', 'runtime', 'versions');
  if (!existsSync(versionsDir)) return [];
  try {
    return readdirSync(versionsDir)
      .sort()
      .map((name) => join(versionsDir, name, 'client'))
      .filter((dir) => existsSync(dir));
  } catch {
    return [];
  }
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    ...CORS_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendHtml(res, statusCode, html) {
  res.writeHead(statusCode, {
    ...CORS_HEADERS,
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html, 'utf8'),
    'Cache-Control': 'no-store',
  });
  res.end(html);
}

function readJsonBody(req) {
  return new Promise((resolvePromise, rejectPromise) => {
    let total = 0;
    const chunks = [];
    let aborted = false;

    req.on('data', (chunk) => {
      if (aborted) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        aborted = true;
        const err = new Error('Request body exceeds 256KB limit');
        err.statusCode = 413;
        rejectPromise(err);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (aborted) return;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolvePromise({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('Request JSON body must be an object');
          err.statusCode = 400;
          rejectPromise(err);
          return;
        }
        resolvePromise(parsed);
      } catch {
        const err = new Error('Invalid JSON body');
        err.statusCode = 400;
        rejectPromise(err);
      }
    });

    req.on('error', (err) => {
      if (!aborted) rejectPromise(err);
    });
  });
}

function sqliteRoUri(filePath) {
  const abs = resolve(filePath);
  return `file:${encodeURI(abs).replace(/\?/g, '%3F').replace(/#/g, '%23')}?mode=ro`;
}

function splitBodySummaryAndDetails(rawBody) {
  const trimmed = String(rawBody || '').trim();
  if (!trimmed) return { summary: '', details: '' };
  const parts = trimmed.split(/\n{2,}/);
  const firstPara = parts[0].replace(/\s+/g, ' ').trim();
  const rest = parts.slice(1).join('\n\n').trim();
  const summary = firstPara.length > 260 ? `${firstPara.slice(0, 259)}…` : firstPara;
  return { summary, details: rest };
}

function listSsotItemsFromDb(storeDir, { includeSuperseded = false, topic = null } = {}) {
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

    const where = [];
    const params = [];
    if (!includeSuperseded) {
      where.push("status NOT IN ('superseded', 'deprecated')");
    }
    if (topic && topic !== 'all') {
      where.push('topic = ?');
      params.push(String(topic).trim().toLowerCase());
    }

    const sql = `
      SELECT id, title, category, topic, project, status, confirmed,
             superseded_by, superseded_reason, tags, body, updated_at
      FROM items
      ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY updated_at DESC, confirmed DESC
    `;
    const rows = db.prepare(sql).all(...params);

    return rows.map((r) => {
      const body = String(r.body || '').trim();
      const { summary, details } = splitBodySummaryAndDetails(body);
      const tags = String(r.tags || '')
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
      const status = String(r.status || 'confirmed');
      return {
        id: String(r.id),
        title: String(r.title || r.id),
        category: String(r.category || 'knowledge'),
        topic: String(r.topic || 'general'),
        scope: String(r.project || r.topic || 'general'),
        status,
        superseded: status === 'superseded' || status === 'deprecated',
        confirmed: String(r.confirmed || ''),
        supersededBy: r.superseded_by ? String(r.superseded_by) : null,
        supersededReason: r.superseded_reason ? String(r.superseded_reason) : null,
        summary,
        details: details || undefined,
        body,
        tags,
        updatedAt: String(r.updated_at || ''),
      };
    });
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
 * Start the Local HTTP Daemon & Browser Console.
 */
export async function startMemoryDaemon(options = {}) {
  const storeDir = resolve(options.storeDir || DEFAULT_STORE_DIR);
  const port = options.port !== undefined ? Number(options.port) : DEFAULT_PORT;
  const host = options.host || DEFAULT_HOST;
  const babeleaBin = options.babeleaBin || DEFAULT_BABELEA_BIN;
  const inputPath = options.inputPath ? resolve(options.inputPath) : null;
  const inputFormat = options.inputFormat || 'auto';
  const historyDbPath = options.historyDbPath || DEFAULT_HISTORY_DB_PATH;
  const historyIndexerPath = options.historyIndexerPath || DEFAULT_HISTORY_INDEXER_PATH;
  const stateDbPath = options.stateDbPath || DEFAULT_STATE_DB_PATH;
  const cliPath = options.cliPath || DEFAULT_CLI_PATH;
  const debounceMs =
    options.debounceMs !== undefined ? Math.max(0, Number(options.debounceMs)) : DEFAULT_DEBOUNCE_MS;
  const clientDirs = Array.isArray(options.clientDirs)
    ? options.clientDirs.map((d) => resolve(d))
    : detectDefaultClientDirs();
  const customSyncFn = typeof options.customSyncFn === 'function' ? options.customSyncFn : null;

  let actualPort = port;

  const syncState = {
    running: false,
    rerunPending: false,
    totalRuns: 0,
    lastReason: null,
    lastStartedAt: null,
    lastCompletedAt: null,
    lastDurationMs: null,
    lastError: null,
  };

  let debounceTimer = null;
  let activeRunPromise = null;
  let waiterResolvers = [];
  let closed = false;

  function detectEngine() {
    return hasBabeleaBinary(babeleaBin) ? 'bpack+sqlite-fts5' : 'sqlite-fts5';
  }

  function buildSnapshotPayload() {
    const policy = loadThreadPolicy(storeDir);
    const stats = getMemoryStats(storeDir, { historyDbPath });
    const items = listSsotItemsFromDb(storeDir, { includeSuperseded: false });
    const engine = detectEngine();

    const ssotCount = stats?.tier1_ssot?.activeItems ?? items.length;
    const episodeCount = stats?.tier2_episodes?.totalEpisodes ?? 0;
    const threadCount = stats?.tier2_episodes?.totalThreads ?? 0;
    const rawMsgCount = stats?.tier3_raw_history?.totalMessages ?? 0;

    return {
      ok: true,
      version: DAEMON_VERSION,
      apiPort: actualPort,
      engine,
      updatedAt: new Date().toISOString(),
      sync: { ...syncState },
      counts: {
        ssot: ssotCount,
        episodes: episodeCount,
        threads: threadCount,
        tier1: ssotCount,
        tier2: episodeCount,
        tier3: rawMsgCount,
        rawMessages: rawMsgCount,
      },
      stats,
      policy: {
        disabledThreads: policy.disabledThreads || {},
        disabledWorktrees: policy.disabledWorktrees || {},
      },
      disabledThreads: policy.disabledThreads || {},
      disabledWorktrees: policy.disabledWorktrees || {},
      items,
      ssotItems: items,
    };
  }

  function writeStaticSnapshot() {
    const snapshot = buildSnapshotPayload();
    const written = [];
    for (const dir of clientDirs) {
      if (!existsSync(dir)) continue;
      const target = join(dir, SNAPSHOT_FILENAME);
      try {
        writeJsonAtomic(target, snapshot, { mode: 0o644 });
        written.push(target);
      } catch {
        // Ignore individual client dir write errors so HTTP daemon stays healthy
      }
    }
    return { snapshot, written };
  }

  function resolveAllWaiters() {
    const resolvers = waiterResolvers;
    waiterResolvers = [];
    for (const r of resolvers) r({ ...syncState });
  }

  async function runSingleSync(reason, overrideInput = null, overrideFormat = null) {
    const startedMs = Date.now();
    syncState.running = true;
    syncState.lastReason = reason;
    syncState.lastStartedAt = new Date(startedMs).toISOString();
    syncState.lastError = null;

    try {
      const targetInput = overrideInput ? resolve(overrideInput) : inputPath;
      const targetFormat = overrideFormat || inputFormat;

      if (customSyncFn) {
        await customSyncFn({
          reason,
          storeDir,
          inputPath: targetInput,
          historyDbPath,
          historyIndexerPath,
        });
      } else if (targetInput && existsSync(targetInput)) {
        await runSleepConsolidation({
          inputPath: targetInput,
          format: targetFormat,
          storeDir,
          babeleaBin,
          ignoreBusy: true,
        });
      } else {
        if (historyIndexerPath && existsSync(historyIndexerPath)) {
          let useNodeRuntime = /\.(m?js)$/i.test(historyIndexerPath);
          if (!useNodeRuntime) {
            try {
              const head = readFileSync(historyIndexerPath, 'utf8').slice(0, 160);
              useNodeRuntime = /^#!.*\bnode\b/m.test(head);
            } catch {
              useNodeRuntime = false;
            }
          }
          if (useNodeRuntime) {
            await execFileAsync(process.execPath, [historyIndexerPath, '--apply'], {
              timeout: 120_000,
              maxBuffer: 4 * 1024 * 1024,
            });
          } else {
            await execFileAsync(historyIndexerPath, ['--apply'], {
              timeout: 120_000,
              maxBuffer: 4 * 1024 * 1024,
            });
          }
        }
        if (historyDbPath && existsSync(historyDbPath)) {
          await execFileAsync(
            process.execPath,
            [
              cliPath,
              'sync',
              '--input',
              historyDbPath,
              '--store',
              storeDir,
              '--format',
              't3-sqlite',
              '--prune',
            ],
            {
              timeout: 180_000,
              maxBuffer: 8 * 1024 * 1024,
            },
          );
        }
      }
      syncState.totalRuns += 1;
      syncState.lastCompletedAt = new Date().toISOString();
      syncState.lastDurationMs = Date.now() - startedMs;
    } catch (err) {
      syncState.lastError = String(err?.message || err);
      syncState.lastCompletedAt = new Date().toISOString();
      syncState.lastDurationMs = Date.now() - startedMs;
    } finally {
      syncState.running = false;
      writeStaticSnapshot();
    }
  }

  async function startSyncLoop(initialReason, overrideInput = null, overrideFormat = null) {
    let reason = initialReason;
    do {
      syncState.rerunPending = false;
      await runSingleSync(reason, overrideInput, overrideFormat);
      reason = syncState.lastReason || 'rerun';
    } while (syncState.rerunPending && !closed);
    activeRunPromise = null;
    resolveAllWaiters();
  }

  function triggerSync({
    reason = 'api',
    wait = false,
    immediate = false,
    overrideInput = null,
    overrideFormat = null,
  } = {}) {
    if (closed) {
      return Promise.resolve({ ...syncState });
    }

    syncState.lastReason = String(reason || 'api');
    const skipDebounce = Boolean(wait || immediate || debounceMs === 0);

    const waiterPromise = wait
      ? new Promise((res) => {
          waiterResolvers.push(res);
        })
      : Promise.resolve({ ...syncState });

    if (activeRunPromise) {
      syncState.rerunPending = true;
      return waiterPromise;
    }

    if (skipDebounce) {
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      activeRunPromise = startSyncLoop(syncState.lastReason, overrideInput, overrideFormat);
      return waiterPromise;
    }

    if (debounceTimer) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (!activeRunPromise && !closed) {
        activeRunPromise = startSyncLoop(syncState.lastReason, overrideInput, overrideFormat);
      }
    }, debounceMs);

    return waiterPromise;
  }

  const server = createServer(async (req, res) => {
    const method = String(req.method || 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }

    const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${actualPort}`);
    const pathname = reqUrl.pathname;

    try {
      if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        sendHtml(res, 200, renderDashboardHtml({ version: DAEMON_VERSION }));
        return;
      }

      if (method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, {
          ok: true,
          service: 'memory-daemon',
          version: DAEMON_VERSION,
          apiPort: actualPort,
          engine: detectEngine(),
          storeDir,
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/state') {
        const snapshot = buildSnapshotPayload();
        const threadId = reqUrl.searchParams.get('threadId') || null;
        const cwd = reqUrl.searchParams.get('cwd') || null;
        let activeThread = null;
        if (threadId || cwd) {
          const resolved = resolveThreadFromStateDb({ threadId, cwd, stateDbPath });
          const check = isMemoryDisabledForContext({
            storeDir,
            threadId: threadId || resolved?.threadId || '',
            cwd: cwd || resolved?.worktreePath || '',
            stateDbPath,
          });
          activeThread = {
            threadId: resolved?.threadId || threadId || null,
            projectId: resolved?.projectId || null,
            title: resolved?.title || null,
            worktreePath: resolved?.worktreePath || cwd || null,
            isSubagent: Boolean(resolved?.isSubagent),
            disabled: Boolean(check.disabled),
            matchedBy: check.matchedBy || null,
          };
        }
        sendJson(res, 200, { ...snapshot, activeThread });
        return;
      }

      if (method === 'GET' && pathname === '/api/ssot') {
        const includeSup =
          reqUrl.searchParams.get('includeSuperseded') === '1' ||
          reqUrl.searchParams.get('includeSuperseded') === 'true';
        const topic = reqUrl.searchParams.get('topic') || null;
        const items = listSsotItemsFromDb(storeDir, {
          includeSuperseded: includeSup,
          topic,
        });
        sendJson(res, 200, { ok: true, items });
        return;
      }

      if (method === 'GET' && pathname === '/api/thread-policy') {
        const policy = loadThreadPolicy(storeDir);
        const threadId = reqUrl.searchParams.get('threadId') || '';
        const cwd = reqUrl.searchParams.get('cwd') || '';
        const check =
          threadId || cwd
            ? isMemoryDisabledForContext({ storeDir, threadId, cwd, stateDbPath })
            : null;
        sendJson(res, 200, { ok: true, policy, ...(check || {}) });
        return;
      }

      if (method === 'POST' && pathname === '/api/thread-policy') {
        const body = await readJsonBody(req);
        if (typeof body.disabled !== 'boolean') {
          sendJson(res, 400, { ok: false, error: 'disabled (boolean) is required' });
          return;
        }
        const result = setThreadMemoryDisabled({
          storeDir,
          threadId: body.threadId || null,
          cwd: body.cwd || null,
          title: body.title || null,
          disabled: body.disabled,
          reason: body.reason || 'ui-toggle',
          stateDbPath,
        });
        writeStaticSnapshot();
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (method === 'POST' && pathname === '/api/ssot/record') {
        const body = await readJsonBody(req);
        if (!body.title || !body.summary) {
          sendJson(res, 400, { ok: false, error: 'title and summary are required' });
          return;
        }
        const fullSummary =
          body.details && String(body.details).trim()
            ? `${String(body.summary).trim()}\n\n${String(body.details).trim()}`
            : String(body.summary).trim();

        const result = await recordMemoryDecision(storeDir, {
          id: body.id || null,
          title: body.title,
          summary: fullSummary,
          category: body.category || 'decision',
          topic: body.topic || body.scope || 'general',
          sourceThreadId: body.sourceThreadId || null,
          source: body.source || null,
          verifyHint: body.verifyHint || null,
          tags: Array.isArray(body.tags) ? body.tags : [],
          supersedes: Array.isArray(body.supersedes) ? body.supersedes : [],
        });
        writeStaticSnapshot();
        sendJson(res, 200, { ok: true, item: result?.item || null, result });
        return;
      }

      if (method === 'POST' && pathname === '/api/ssot/supersede') {
        const body = await readJsonBody(req);
        const targetId = body.targetId || body.id || '';
        const replacementId = body.replacementId || body.supersededBy || body.replacement || null;
        if (!targetId || !body.reason) {
          sendJson(res, 400, { ok: false, error: 'targetId (or id) and reason are required' });
          return;
        }
        const result = await supersedeMemoryDecision(storeDir, {
          targetId,
          reason: body.reason,
          replacementId,
        });
        writeStaticSnapshot();
        sendJson(res, 200, { ok: true, item: result?.item || null, result });
        return;
      }

      if (method === 'POST' && pathname === '/api/recall') {
        const body = await readJsonBody(req);
        if (!body.query || !String(body.query).trim()) {
          sendJson(res, 400, { ok: false, error: 'query is required' });
          return;
        }
        const data = recallMemory(storeDir, {
          query: String(body.query).trim(),
          topic: body.topic || null,
          depth: body.depth || 'standard',
          budget: Number.isInteger(body.budget) ? body.budget : null,
          includeRawHistory: body.includeRawHistory === true,
          includeSuperseded: body.includeSuperseded === true,
          historyDbPath,
        });
        sendJson(res, 200, { ok: true, text: data.formatted, ...data });
        return;
      }

      if (method === 'POST' && pathname === '/api/sync') {
        const body = await readJsonBody(req);
        const wait = body.wait === true;
        const immediate = body.immediate === true;
        const reason = body.reason || 'api';
        const overrideInput = typeof body.inputPath === 'string' && body.inputPath.trim() ? body.inputPath.trim() : null;
        const overrideFormat = typeof body.format === 'string' && body.format.trim() ? body.format.trim() : null;

        if (wait) {
          const sync = await triggerSync({
            reason,
            wait: true,
            immediate: true,
            overrideInput,
            overrideFormat,
          });
          sendJson(res, 200, { ok: true, synced: true, sync });
        } else {
          triggerSync({
            reason,
            wait: false,
            immediate,
            overrideInput,
            overrideFormat,
          });
          sendJson(res, 200, { ok: true, scheduled: true, sync: { ...syncState } });
        }
        return;
      }

      if (method === 'GET' && pathname === '/api/digest') {
        const threadId = reqUrl.searchParams.get('threadId') || '';
        const cwd = reqUrl.searchParams.get('cwd') || '';
        const prompt = reqUrl.searchParams.get('q') || reqUrl.searchParams.get('prompt') || '';
        const maxTokensRaw = reqUrl.searchParams.get('maxTokens');
        const maxTokens = maxTokensRaw ? Number(maxTokensRaw) : 300;
        const digest = buildTurn1SsotDigest({
          storeDir,
          threadId,
          cwd,
          prompt,
          maxTokens,
          stateDbPath,
        });
        sendJson(res, 200, { ok: true, tokens: digest.estimatedTokens, ...digest });
        return;
      }

      if (method === 'POST' && pathname === '/api/digest') {
        const body = await readJsonBody(req);
        const digest = buildTurn1SsotDigest({
          storeDir,
          threadId: body.threadId || '',
          cwd: body.cwd || '',
          prompt: body.prompt || body.q || '',
          maxTokens: body.maxTokens !== undefined ? Number(body.maxTokens) : 300,
          stateDbPath,
        });
        sendJson(res, 200, { ok: true, tokens: digest.estimatedTokens, ...digest });
        return;
      }

      if (method === 'GET' && pathname === '/api/audit') {
        const staleDaysRaw = reqUrl.searchParams.get('staleDays');
        const staleDays = staleDaysRaw !== null && Number.isFinite(Number(staleDaysRaw))
          ? Number(staleDaysRaw)
          : 30;
        const audit = auditSsotStore(storeDir, { staleDays });
        const ingestionLag = inspectIngestionLag(storeDir, { historyDbPath, stateDbPath });
        sendJson(res, 200, { ok: true, audit, ingestionLag });
        return;
      }

      if (method === 'POST' && pathname === '/api/backup') {
        const body = await readJsonBody(req);
        const rawBackupDir =
          body.backupDir && String(body.backupDir).trim()
            ? String(body.backupDir).trim()
            : resolve(storeDir, '..', 'backups');
        let safeBackupDir;
        try {
          safeBackupDir = assertSafeStoreDir(rawBackupDir);
        } catch (err) {
          sendJson(res, 400, { ok: false, error: String(err?.message || err) });
          return;
        }
        const keepLast = body.keepLast !== undefined ? Number(body.keepLast) : 5;
        const backup = await createStoreBackup(storeDir, safeBackupDir, { keepLast });
        sendJson(res, 200, { ok: true, ...backup });
        return;
      }

      sendJson(res, 404, { ok: false, error: `Not found: ${method} ${pathname}` });
    } catch (err) {
      const status = Number(err?.statusCode) || 500;
      sendJson(res, status, { ok: false, error: String(err?.message || err) });
    }
  });

  await new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(port, host, () => {
      server.off('error', rejectPromise);
      const addr = server.address();
      if (addr && typeof addr === 'object' && typeof addr.port === 'number') {
        actualPort = addr.port;
      }
      resolvePromise();
    });
  });

  writeStaticSnapshot();

  async function close() {
    closed = true;
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (activeRunPromise) {
      try {
        await activeRunPromise;
      } catch {
        // ignore
      }
    }
    await new Promise((resolvePromise) => {
      server.close(() => resolvePromise());
    });
  }

  return {
    server,
    port: actualPort,
    host,
    storeDir,
    engine: detectEngine(),
    clientDirs,
    triggerSync,
    writeStaticSnapshot,
    close,
  };
}

function parseCliArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 2) {
        args[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = argv[i + 1];
        if (!next || next.startsWith('--')) {
          args[key] = true;
        } else {
          args[key] = next;
          i += 1;
        }
      }
    }
  }
  return args;
}

const isMain =
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
  const args = parseCliArgs(process.argv.slice(2));
  const clientDirs = args['client-dirs']
    ? String(args['client-dirs'])
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;

  startMemoryDaemon({
    storeDir: args.store || DEFAULT_STORE_DIR,
    port: args.port !== undefined ? Number(args.port) : DEFAULT_PORT,
    host: args.host || DEFAULT_HOST,
    inputPath: args.input || null,
    inputFormat: args.format || 'auto',
    historyDbPath: args['history-db'] || DEFAULT_HISTORY_DB_PATH,
    historyIndexerPath: args['history-indexer'] || DEFAULT_HISTORY_INDEXER_PATH,
    stateDbPath: args['state-db'] || DEFAULT_STATE_DB_PATH,
    clientDirs,
    debounceMs: args['debounce-ms'] !== undefined ? Number(args['debounce-ms']) : DEFAULT_DEBOUNCE_MS,
  })
    .then((daemon) => {
      process.stdout.write(
        JSON.stringify({
          ok: true,
          service: 'memory-daemon',
          version: DAEMON_VERSION,
          engine: daemon.engine,
          host: daemon.host,
          port: daemon.port,
          url: `http://${daemon.host === '0.0.0.0' ? '127.0.0.1' : daemon.host}:${daemon.port}/`,
          storeDir: daemon.storeDir,
        }) + '\n',
      );
      const shutdown = () => {
        daemon.close().finally(() => process.exit(0));
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      process.stderr.write(`memory-daemon error: ${err?.message || err}\n`);
      process.exit(1);
    });
}
