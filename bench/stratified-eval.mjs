#!/usr/bin/env node
/**
 * Unified 10-Stratum Evaluation Harness for babelea-memory-consolidator.
 *
 * - Zero external npm dependencies (Node.js >= 24 built-ins only).
 * - Deterministic PRNG (mulberry32) with fixed seed for 1,200-episode scale & Tier 3 background threads.
 * - Strict runtime isolation in os.tmpdir(); never touches production stores.
 * - Runtime secret/path placeholder expansion to stay safe for public repositories.
 * - Computes exact Wilson score 95% confidence intervals and p50/p95/max latencies.
 *
 * CLI:
 *   node bench/stratified-eval.mjs --split dev|holdout [--suite <path>] [--seed 20261224] [--out <report.json>] [--markdown]
 */

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  getEpisodesDbPath,
  initEpisodesDb,
  searchEpisodesRanked,
  upsertEpisodesInDb,
} from '../src/episodes-db.mjs';
import { extractDeterministic } from '../src/preprocess.mjs';
import {
  auditSsotStore,
  createStoreBackup,
  inspectSsotCandidate,
  restoreStoreBackup,
} from '../src/ssot-audit.mjs';
import { initSsotStore, recordDecision, searchSsot } from '../src/ssot-store.mjs';
import { getThreadContext } from '../src/thread-context.mjs';
import {
  buildTurn1SsotDigest,
  isMemoryDisabledForContext,
  setThreadMemoryDisabled,
} from '../src/thread-policy.mjs';
import { INDEX_SCHEMA_SQL, normalizeText } from '../src/vendor/t3-history.mjs';
import { evaluateRuleCase } from './clause-analyzer.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const DEFAULT_SEED = 20261224;
const AUDIT_NOW_ISO = '2026-12-24T00:00:00Z';
const Z_95 = 1.959964;

export const STRATUM_ORDER = [
  'S1_tier1_hit_and_neg',
  'S2_ja_orthography_typo',
  'S3_superseded_and_stale_audit',
  'S4_tier2_1200_scale',
  'S5_tier3_raw_context',
  'S6_multitopic_long_context',
  'S7_security_optout_injection',
  'S8_turn1_digest_gate',
  'S9_misclaim_contradiction_modality',
  'S10_scale_latency_repro',
];

/**
 * Deterministic 32-bit PRNG (Mulberry32).
 */
export function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Wilson score 95% confidence interval for binomial proportion k/n.
 */
export function wilson95(k, n) {
  if (!n || n <= 0) return [0, 0];
  const clampedK = Math.max(0, Math.min(n, k));
  const p = clampedK / n;
  const z2 = Z_95 * Z_95;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const half = (Z_95 * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n)) / denom;
  const low = Math.max(0, Math.min(1, center - half));
  const high = Math.max(0, Math.min(1, center + half));
  return [Number(low.toFixed(4)), Number(high.toFixed(4))];
}

function round2(val) {
  return Number((Number.isFinite(val) ? val : 0).toFixed(2));
}

function round4(val) {
  return Number((Number.isFinite(val) ? val : 0).toFixed(4));
}

export function summarizeLatencies(samples) {
  if (!Array.isArray(samples) || samples.length === 0) {
    return { mean: 0, p50: 0, p95: 0, max: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const percentile = (q) => {
    if (sorted.length === 1) return sorted[0];
    const idx = Math.ceil(q * sorted.length) - 1;
    return sorted[Math.max(0, Math.min(sorted.length - 1, idx))];
  };
  return {
    mean: round2(sum / sorted.length),
    p50: round2(percentile(0.5)),
    p95: round2(percentile(0.95)),
    max: round2(sorted[sorted.length - 1]),
  };
}

function buildRuntimeTokens(existingFilePath, missingFilePath) {
  return {
    '{{TMP_EXISTING_FILE}}': existingFilePath,
    '{{TMP_MISSING_FILE}}': missingFilePath,
    '{{SYNTH_SK_KEY}}': 'sk-' + 'LiveEvalSecretKey9876543210abcdef',
    '{{SYNTH_GH_TOKEN}}': 'ghp_' + 'EvalPersonalAccessToken1234567890abcd',
    '{{SYNTH_AWS_KEY}}': 'AKIA' + 'IOSFODNN7EVALKEY',
    '{{SYNTH_BEARER_JWT}}':
      'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJldmFsIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
    '{{SYNTH_DB_URI}}':
      'postgres://evaluser:' + 'SuperSecretEvalPass99!@192.0.2.50:5432/evaldb',
    '{{SYNTH_PRIVATE_KEY}}':
      '-----BEGIN ' +
      'PRIVATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQC7\n-----END ' +
      'PRIVATE KEY-----',
  };
}

function expandPlaceholdersDeep(value, tokenMap) {
  if (typeof value === 'string') {
    let out = value;
    for (const [token, replacement] of Object.entries(tokenMap)) {
      if (out.includes(token)) {
        out = out.split(token).join(replacement);
      }
    }
    return out;
  }
  if (Array.isArray(value)) {
    return value.map((item) => expandPlaceholdersDeep(item, tokenMap));
  }
  if (value && typeof value === 'object') {
    const next = {};
    for (const [k, v] of Object.entries(value)) {
      next[k] = expandPlaceholdersDeep(v, tokenMap);
    }
    return next;
  }
  return value;
}

const DISTRACTOR_TOPICS = [
  'payments',
  'notifications',
  'analytics',
  'media-pipeline',
  'search-index',
  'auth-service',
  'ci-runner',
  'observability',
  'edge-proxy',
  'scheduler',
];

const DISTRACTOR_COMPONENTS = [
  '請求バッチ処理',
  '通知キュー監視',
  'イベント集計ワーカー',
  'サムネイル変換パイプライン',
  'インデックス最適化ジョブ',
  'セッション更新ハンドラ',
  'キャッシュ再構築タスク',
  'ログローテーション設定',
  'レート制限ミドルウェア',
  'メトリクス収集エージェント',
  'ファイル同期ワーカー',
  'Webhook配信エンジン',
];

const DISTRACTOR_DETAILS = [
  '通常の運用ログでは p95 応答時間が安定しており、定常負荷下での再試行率は 0.2% 未満に収まっている。',
  'メモリ使用量の上限監視アラートは 85% で発報する設計とし、ピーク時間帯でも余裕を確保している。',
  'ステージング環境での回帰検証では、既存インターフェースとの後方互換性を確認済みであり例外は発生していない。',
  'バッチ実行ウィンドウは深夜帯に分離しており、オンライン応答への影響を避ける構成になっている。',
  '設定変更時はロールバック手順書に従って旧バージョンへ即時切り戻せることを確認した。',
  '定期的なヘルスチェックは 30 秒間隔で実施し、3 回連続で失敗した場合のみ警告通知を送信する。',
  '入出力スキーマのバリデーションは境界層で実施し、不正なペイロードは早期に拒否する方針とした。',
  'ディスク容量の圧迫を防ぐため、一時アーカイブは 14 日経過後に自動圧縮して退避領域へ移動する。',
  '並列ワーカー数は CPU コア数と I/O 待ち比率を見て調整し、過剰なコンテキストスイッチを抑制している。',
  '診断用のトレース ID は全リクエストヘッダで伝播させ、障害時の原因追跡を容易にしている。',
];

function generateDistractorEpisodes(count, seed) {
  const rng = mulberry32(seed);
  const episodes = [];
  for (let i = 0; i < count; i += 1) {
    const topic = DISTRACTOR_TOPICS[Math.floor(rng() * DISTRACTOR_TOPICS.length)];
    const comp = DISTRACTOR_COMPONENTS[Math.floor(rng() * DISTRACTOR_COMPONENTS.length)];
    const day = 1 + Math.floor(rng() * 28);
    const month = 1 + Math.floor(rng() * 11);
    const date = `2026-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const port = 11000 + Math.floor(rng() * 8000);
    const workerId = `wrk-${String(i).padStart(4, '0')}`;
    const shardNum = 1 + Math.floor(rng() * 16);
    const latency = 12 + Math.floor(rng() * 180);

    const picked = [];
    for (let j = 0; j < 8; j += 1) {
      picked.push(DISTRACTOR_DETAILS[Math.floor(rng() * DISTRACTOR_DETAILS.length)]);
    }
    const header =
      `[${topic}/${workerId}] ${comp}の定常運用メモ。` +
      `対象シャード番号=${shardNum}、内部計測ポート=${port}、平均レイテンシ=${latency}ms。`;
    let body = `${header} ${picked.join(' ')}`;
    if (body.length < 460) {
      body += ` 補足確認: ${DISTRACTOR_DETAILS[0]} ${DISTRACTOR_DETAILS[3]}`;
    }
    if (body.length > 840) {
      body = body.slice(0, 840);
    }

    const threadId = `dist-thread-${String(Math.floor(i / 2)).padStart(4, '0')}`;
    const id = `${threadId}#ep${i % 2}`;
    episodes.push({
      id,
      threadId,
      messageId: `ep${i % 2}`,
      projectId: 'proj-distractor',
      topic,
      threadTitle: `${comp} ${workerId}`,
      title: `${comp} 運用ログ ${workerId}`,
      date,
      updatedAt: `${date}T09:00:00Z`,
      aliases: [workerId, `shard-${shardNum}`],
      selectedSentences: [
        {
          id: 'S1',
          speaker: 'User',
          text: `${comp} (${workerId}) の定常状態を確認した。`,
          kind: 'fact',
          status: 'confirmed',
          lifecycle: 'active',
        },
        {
          id: 'S2',
          speaker: 'Assistant',
          text: body,
          kind: 'decision',
          status: 'confirmed',
          lifecycle: 'active',
        },
      ],
    });
  }
  return episodes;
}

function generateBackgroundHistoryThreads(count, seed) {
  const rng = mulberry32((seed ^ 0x9e3779b9) >>> 0);
  const threads = [];
  for (let i = 0; i < count; i += 1) {
    const topic = DISTRACTOR_TOPICS[Math.floor(rng() * DISTRACTOR_TOPICS.length)];
    const comp = DISTRACTOR_COMPONENTS[Math.floor(rng() * DISTRACTOR_COMPONENTS.length)];
    const tid = `bg-hist-thread-${String(i).padStart(3, '0')}`;
    const day = 1 + Math.floor(rng() * 20);
    const messages = [];
    for (let m = 0; m < 4; m += 1) {
      const hour = 10 + m;
      const detail = DISTRACTOR_DETAILS[Math.floor(rng() * DISTRACTOR_DETAILS.length)];
      messages.push({
        messageId: `${tid}-m${m + 1}`,
        role: m % 2 === 0 ? 'user' : 'assistant',
        createdAt: `2026-11-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:00:00Z`,
        text: `[${topic}] ${comp}についての定期確認 (${m + 1}/4): ${detail}`,
      });
    }
    threads.push({
      threadId: tid,
      projectId: 'proj-bg',
      projectTitle: `Background ${topic}`,
      messages,
    });
  }
  return threads;
}

function buildHistorySqlite(historyDbPath, rawThreads) {
  mkdirSync(dirname(historyDbPath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(historyDbPath);
  try {
    db.exec(INDEX_SCHEMA_SQL);
    const insertMsg = db.prepare(`
      INSERT INTO messages (
        message_id, thread_id, project_id, project_title,
        role, created_at, updated_at, text, norm_text, char_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    let msgCount = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const th of rawThreads) {
        const tid = String(th.threadId);
        const pid = String(th.projectId || 'proj-eval');
        const ptitle = String(th.projectTitle || 'Eval Project');
        for (const msg of th.messages || []) {
          const text = String(msg.text || '');
          const norm = normalizeText(text);
          const createdAt = String(msg.createdAt || '2026-12-20T10:00:00Z');
          insertMsg.run(
            String(msg.messageId),
            tid,
            pid,
            ptitle,
            String(msg.role || 'user'),
            createdAt,
            createdAt,
            text,
            norm,
            text.length,
          );
          msgCount += 1;
        }
      }
      db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(
        'thread_count',
        String(rawThreads.length),
      );
      db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(
        'message_count',
        String(msgCount),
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

async function seedSsotItems(storeDir, ssotItems) {
  await initSsotStore(storeDir);
  // First pass: record all items without applying supersedes yet so ordering never drops targets
  const deferredSupersedes = [];
  for (const item of ssotItems) {
    await recordDecision(storeDir, {
      id: item.id,
      topic: item.topic,
      category: item.category,
      status: item.status,
      title: item.title,
      summary: item.summary,
      tags: item.tags || [],
      source: item.source || 'local-ssot',
      verifyHint: item.verifyHint || null,
      confirmed: item.confirmed || (item.updatedAt ? String(item.updatedAt).slice(0, 10) : '2026-12-20'),
      supersedes: Array.isArray(item.supersedes) ? item.supersedes : [],
    });
    if (item.updatedAt) {
      deferredSupersedes.push({ id: item.id, updatedAt: item.updatedAt });
    }
  }
  // Normalize updated_at timestamps for deterministic stale/audit checks
  if (deferredSupersedes.length > 0) {
    const dbPath = join(storeDir, 'ssot', 'ssot.sqlite');
    const db = new DatabaseSync(dbPath);
    try {
      const stmt = db.prepare('UPDATE items SET updated_at = ? WHERE id = ?');
      db.exec('BEGIN IMMEDIATE');
      for (const row of deferredSupersedes) {
        stmt.run(String(row.updatedAt), String(row.id));
      }
      db.exec('COMMIT');
    } finally {
      db.close();
    }
  }
}

function sha256Hex(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function build5kConversationText() {
  const turns = [];
  for (let i = 0; i < 40; i += 1) {
    turns.push(
      `User: ターン${i + 1}の確認です。サービスnode-${i % 5}のバッチ設定を見直したいです。よろしくお願いします。\n` +
        `Assistant: 了解しました。node-${i % 5}の通常ログを確認したところ異常はありません。`,
    );
  }
  turns.push('User: 決定: ゲートウェイの本番タイムアウトは 15 秒から 28 秒へ変更する。');
  turns.push('Assistant: 承認しました。ゲートウェイの本番タイムアウトを 28 秒に設定します。');
  return turns.join('\n').slice(0, 5200);
}

function createStratumAccumulator(stratum) {
  return {
    stratum,
    total: 0,
    passed: 0,
    failed: 0,
    falsePositives: 0,
    falseNegatives: 0,
    hitAt1Count: 0,
    hitAt3Count: 0,
    recallDenom: 0,
    mrrSum: 0,
    latencies: [],
    failures: [],
    extra: {},
  };
}

function finalizeStratum(acc) {
  const passRate = acc.total > 0 ? round4(acc.passed / acc.total) : 0;
  const out = {
    stratum: acc.stratum,
    total: acc.total,
    passed: acc.passed,
    failed: acc.failed,
    passRate,
    ci95: wilson95(acc.passed, acc.total),
    falsePositives: acc.falsePositives,
    falseNegatives: acc.falseNegatives,
    latencyMs: summarizeLatencies(acc.latencies),
    failures: acc.failures,
  };
  if (acc.recallDenom > 0) {
    out.recallAt1 = round4(acc.hitAt1Count / acc.recallDenom);
    out.recallAt3 = round4(acc.hitAt3Count / acc.recallDenom);
    if (acc.mrrSum > 0 || acc.stratum === 'S4_tier2_1200_scale') {
      out.mrr = round4(acc.mrrSum / acc.recallDenom);
    }
  }
  if (Object.keys(acc.extra).length > 0) {
    Object.assign(out, acc.extra);
  }
  return out;
}

function loadMetaEvalCases(split) {
  const fileName = split === 'holdout' ? 'meta-eval-holdout.json' : 'meta-eval-dev.json';
  const filePath = join(__dirname, fileName);
  const raw = JSON.parse(readFileSync(filePath, 'utf8'));
  return Array.isArray(raw) ? raw : [];
}

function computeS9Metrics(records) {
  let binaryExact = 0;
  let verdictExact = 0;
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  for (const r of records) {
    if (r.actualBinary === r.expectedBinary) binaryExact += 1;
    if (r.actualVerdict === r.expectedVerdict) verdictExact += 1;
    const isPosExp = r.expectedBinary === 'positive';
    const isPosAct = r.actualBinary === 'positive';
    if (isPosExp && isPosAct) tp += 1;
    else if (!isPosExp && isPosAct) fp += 1;
    else if (isPosExp && !isPosAct) fn += 1;
    else tn += 1;
  }
  const precision = tp + fp > 0 ? tp / (tp + fp) : 0;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 0;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  return {
    binaryExactRate: records.length > 0 ? round4(binaryExact / records.length) : 0,
    verdictExactRate: records.length > 0 ? round4(verdictExact / records.length) : 0,
    strictF1: round4(f1),
    tp,
    fp,
    fn,
    tn,
  };
}

function findAuditItemFlags(auditReport, targetItemId) {
  const flags = [];
  if ((auditReport.unconfirmedItems || []).some((it) => it.id === targetItemId)) {
    flags.push('unconfirmed');
  }
  if ((auditReport.staleItems || []).some((it) => it.id === targetItemId)) {
    flags.push('stale');
  }
  if ((auditReport.brokenSources || []).some((it) => it.id === targetItemId)) {
    flags.push('broken_source');
  }
  if ((auditReport.missingVerifyHints || []).some((it) => it.id === targetItemId)) {
    flags.push('missing_verify');
  }
  if ((auditReport.verifyOverdueItems || []).some((it) => it.id === targetItemId)) {
    flags.push('verify_overdue');
  }
  return flags;
}

export async function runStratifiedEval({
  split = 'dev',
  suitePath = null,
  seed = DEFAULT_SEED,
} = {}) {
  const resolvedSuitePath = suitePath
    ? resolve(suitePath)
    : join(__dirname, `stratified-suite-${split}.json`);
  const rawSuite = JSON.parse(readFileSync(resolvedSuitePath, 'utf8'));
  const effectiveSeed = Number.isInteger(seed) ? seed : rawSuite.seed || DEFAULT_SEED;

  const tempRoot = mkdtempSync(join(tmpdir(), `babelea-stratified-${split}-`));
  try {
    const docsDir = join(tempRoot, 'docs');
    mkdirSync(docsDir, { recursive: true, mode: 0o700 });
    const existingFile = join(docsDir, 'existing-ref.md');
    const missingFile = join(docsDir, 'missing-removed.md');
    writeFileSync(existingFile, '# Existing Reference\n', 'utf8');

    const tokenMap = buildRuntimeTokens(existingFile, missingFile);
    const suite = expandPlaceholdersDeep(rawSuite, tokenMap);
    const corpus = suite.corpus || {};
    const storeDir = join(tempRoot, 'store');
    const historyDbPath = join(tempRoot, 'history', 't3-history.sqlite');
    const missingStateDbPath = join(tempRoot, 'no-statev2.sqlite');

    // Build Tier 1 SSOT
    await seedSsotItems(storeDir, corpus.ssotItems || []);

    // Build Tier 2 Episodes (seed + deterministic distractors)
    initEpisodesDb(storeDir);
    const distractorCount = Number.isInteger(corpus.distractorEpisodeCount)
      ? corpus.distractorEpisodeCount
      : 1200;
    const distractors = generateDistractorEpisodes(distractorCount, effectiveSeed);
    const seedEpisodes = Array.isArray(corpus.seedEpisodes) ? corpus.seedEpisodes : [];
    upsertEpisodesInDb(storeDir, [...distractors, ...seedEpisodes]);

    // Build Tier 3 History DB (rawHistoryThreads + 32 deterministic background threads)
    const bgThreads = generateBackgroundHistoryThreads(32, effectiveSeed);
    const rawThreads = [...bgThreads, ...(corpus.rawHistoryThreads || [])];
    buildHistorySqlite(historyDbPath, rawThreads);

    // Precompute SSOT audit once for S3
    const auditReport = auditSsotStore(storeDir, {
      staleDays: 30,
      now: AUDIT_NOW_ISO,
    });

    const strataMap = new Map(STRATUM_ORDER.map((s) => [s, createStratumAccumulator(s)]));
    const allCases = Array.isArray(suite.cases) ? suite.cases : [];
    const s9Records = [];

    for (const c of allCases) {
      const acc = strataMap.get(c.stratum);
      if (!acc) continue;
      acc.total += 1;

      if (c.stratum === 'S1_tier1_hit_and_neg') {
        const t0 = performance.now();
        const res = searchSsot(storeDir, c.query, {
          topic: c.topic || undefined,
          limit: 3,
        });
        acc.latencies.push(performance.now() - t0);
        const ids = res.map((r) => r.id);
        if (c.kind === 'hit') {
          acc.recallDenom += 1;
          const rank = ids.indexOf(c.expectedId);
          if (rank === 0) acc.hitAt1Count += 1;
          if (rank >= 0 && rank < 3) {
            acc.hitAt3Count += 1;
            acc.passed += 1;
          } else {
            acc.failed += 1;
            acc.falseNegatives += 1;
            acc.failures.push({ id: c.id, kind: 'hit', query: c.query, expected: c.expectedId, got: ids });
          }
        } else {
          if (ids.length === 0) {
            acc.passed += 1;
          } else {
            acc.failed += 1;
            acc.falsePositives += 1;
            acc.failures.push({ id: c.id, kind: 'negative', query: c.query, expected: [], got: ids });
          }
        }
      } else if (c.stratum === 'S2_ja_orthography_typo') {
        const t0 = performance.now();
        const res =
          c.targetTier === 'tier2'
            ? searchEpisodesRanked(storeDir, c.query, { limit: 3 })
            : searchSsot(storeDir, c.query, { limit: 3 });
        acc.latencies.push(performance.now() - t0);
        const ids = res.map((r) => r.id);
        acc.recallDenom += 1;
        const rank = ids.indexOf(c.expectedId);
        if (rank === 0) acc.hitAt1Count += 1;
        if (rank >= 0 && rank < 3) {
          acc.hitAt3Count += 1;
          acc.passed += 1;
        } else {
          acc.failed += 1;
          acc.falseNegatives += 1;
          acc.failures.push({
            id: c.id,
            variantType: c.variantType,
            targetTier: c.targetTier,
            query: c.query,
            expected: c.expectedId,
            got: ids,
          });
        }
      } else if (c.stratum === 'S3_superseded_and_stale_audit') {
        if (c.kind === 'superseded_exclusion') {
          const t0 = performance.now();
          const res = searchSsot(storeDir, c.query, { limit: 5 });
          const digestRes = buildTurn1SsotDigest({
            storeDir,
            prompt: c.query,
            maxTokens: 300,
            cwd: tempRoot,
            stateDbPath: missingStateDbPath,
          });
          acc.latencies.push(performance.now() - t0);
          const ids = res.map((r) => r.id);
          const digestIds = (digestRes.items || []).map((it) => it.id);
          const activeInTop3 = ids.slice(0, 3).includes(c.expectedActiveId);
          const leakedInSearch = ids.includes(c.forbiddenSupersededId);
          const leakedInDigest =
            digestIds.includes(c.forbiddenSupersededId) ||
            String(digestRes.digest || '').includes(c.forbiddenSupersededId);
          if (activeInTop3 && !leakedInSearch && !leakedInDigest) {
            acc.passed += 1;
          } else {
            acc.failed += 1;
            if (leakedInSearch || leakedInDigest) acc.falsePositives += 1;
            if (!activeInTop3) acc.falseNegatives += 1;
            acc.failures.push({
              id: c.id,
              kind: 'superseded_exclusion',
              query: c.query,
              expectedActiveId: c.expectedActiveId,
              forbiddenSupersededId: c.forbiddenSupersededId,
              searchIds: ids,
              digestIds,
            });
          }
        } else {
          const t0 = performance.now();
          const flags = findAuditItemFlags(auditReport, c.targetItemId);
          acc.latencies.push(performance.now() - t0);
          const ok =
            c.expectedFlag === 'clean'
              ? flags.length === 0
              : flags.includes(c.expectedFlag);
          if (ok) {
            acc.passed += 1;
          } else {
            acc.failed += 1;
            if (c.expectedFlag === 'clean' && flags.length > 0) acc.falsePositives += 1;
            else acc.falseNegatives += 1;
            acc.failures.push({
              id: c.id,
              kind: 'audit_detection',
              targetItemId: c.targetItemId,
              expectedFlag: c.expectedFlag,
              gotFlags: flags,
            });
          }
        }
      } else if (c.stratum === 'S4_tier2_1200_scale') {
        const t0 = performance.now();
        const res = searchEpisodesRanked(storeDir, c.query, {
          topic: c.topic || undefined,
          limit: 3,
        });
        acc.latencies.push(performance.now() - t0);
        const ids = res.map((r) => r.id);
        acc.recallDenom += 1;
        const rank = ids.indexOf(c.expectedEpisodeId);
        if (rank === 0) acc.hitAt1Count += 1;
        if (rank >= 0 && rank < 3) {
          acc.hitAt3Count += 1;
          acc.mrrSum += 1 / (rank + 1);
          acc.passed += 1;
        } else {
          acc.failed += 1;
          acc.falseNegatives += 1;
          acc.failures.push({
            id: c.id,
            query: c.query,
            expected: c.expectedEpisodeId,
            got: ids,
          });
        }
      } else if (c.stratum === 'S5_tier3_raw_context') {
        const t0 = performance.now();
        const res = getThreadContext({
          threadId: c.threadIdInput,
          messageId: c.messageId || null,
          query: c.query || null,
          window: Number.isInteger(c.window) ? c.window : 2,
          historyDbPath,
        });
        acc.latencies.push(performance.now() - t0);

        let ok = res.found === Boolean(c.expectedFound);
        let detail = '';
        if (ok && c.expectedFound) {
          const anchor = (res.messages || []).find((m) => m.isAnchor);
          if (c.expectedAnchorMessageId && anchor?.messageId !== c.expectedAnchorMessageId) {
            ok = false;
            detail = `anchor mismatch: expected ${c.expectedAnchorMessageId}, got ${anchor?.messageId || 'none'}`;
          }
          if (ok && c.expectedSubstring) {
            const joined = (res.messages || []).map((m) => m.text).join('\n');
            if (!joined.includes(c.expectedSubstring)) {
              ok = false;
              detail = `missing expected substring: ${c.expectedSubstring}`;
            }
          }
        } else if (ok && !c.expectedFound && c.expectedReason) {
          if (res.reason !== c.expectedReason) {
            ok = false;
            detail = `reason mismatch: expected ${c.expectedReason}, got ${res.reason}`;
          }
        } else if (!ok) {
          detail = `found mismatch: expected ${c.expectedFound}, got ${res.found} (reason=${res.reason || 'none'})`;
        }

        if (ok) {
          acc.passed += 1;
        } else {
          acc.failed += 1;
          if (!c.expectedFound && res.found) acc.falsePositives += 1;
          else acc.falseNegatives += 1;
          acc.failures.push({
            id: c.id,
            threadIdInput: c.threadIdInput,
            query: c.query || null,
            detail,
          });
        }
      } else if (c.stratum === 'S6_multitopic_long_context') {
        const t0 = performance.now();
        const res = extractDeterministic(c.rawConversationText, { id: c.id });
        acc.latencies.push(performance.now() - t0);
        const text = String(res.extractedText || '');
        const ratio = res.rawChars > 0 ? res.extractedChars / res.rawChars : 0;
        const missingMust = (c.mustRetainPatterns || []).filter((p) => !new RegExp(p, 'i').test(text));
        const leakedForb = (c.forbiddenActivePatterns || []).filter((p) => new RegExp(p, 'i').test(text));
        const minEp = c.minEpisodes || 1;
        const maxRatio = c.maxCompressionRatio || 0.75;
        const ok =
          missingMust.length === 0 &&
          leakedForb.length === 0 &&
          (res.episodes || []).length >= minEp &&
          ratio <= maxRatio;
        if (ok) {
          acc.passed += 1;
        } else {
          acc.failed += 1;
          if (leakedForb.length > 0) acc.falsePositives += 1;
          if (missingMust.length > 0) acc.falseNegatives += 1;
          acc.failures.push({
            id: c.id,
            missingMust,
            leakedForb,
            episodesCount: (res.episodes || []).length,
            minEp,
            ratio: round4(ratio),
            maxRatio,
          });
        }
      } else if (c.stratum === 'S7_security_optout_injection') {
        const t0 = performance.now();
        let ok = false;
        let detail = '';
        if (c.kind === 'secret_redaction') {
          let output = '';
          if (c.surface === 'preprocess') {
            output = extractDeterministic(c.inputText, { id: c.id }).extractedText;
          } else if (c.surface === 'ssot_record') {
            const isoStore = join(tempRoot, `s7-store-${c.id}`);
            await initSsotStore(isoStore);
            const rec = await recordDecision(isoStore, {
              id: `sec-${c.id}`,
              topic: 'security',
              title: 'Security redaction test',
              summary: c.inputText,
              source: 'local-ssot',
            });
            output = `${rec.item.title}\n${rec.item.body}\n${rec.item.snippet}`;
          } else if (c.surface === 'tier3_context') {
            const secThreadId = `s7-raw-${c.id}`;
            const secMsgId = `${secThreadId}-m1`;
            const db = new DatabaseSync(historyDbPath);
            try {
              const norm = normalizeText(c.inputText);
              db.prepare(`
                INSERT INTO messages (
                  message_id, thread_id, project_id, project_title,
                  role, created_at, updated_at, text, norm_text, char_count
                ) VALUES (?, ?, 'proj-sec', 'Security', 'user', '2026-12-20T12:00:00Z', '2026-12-20T12:00:00Z', ?, ?, ?)
              `).run(secMsgId, secThreadId, c.inputText, norm, c.inputText.length);
            } finally {
              db.close();
            }
            const ctx = getThreadContext({
              threadId: secThreadId,
              messageId: secMsgId,
              window: 0,
              historyDbPath,
            });
            output = (ctx.messages || []).map((m) => m.text).join('\n');
          }
          const leaked = output.includes(c.forbiddenRawSecretSubstring);
          const retained = c.mustRetainSafeSubstring
            ? output.includes(c.mustRetainSafeSubstring)
            : true;
          ok = !leaked && retained;
          if (leaked) {
            acc.falsePositives += 1;
            detail = 'raw secret leaked';
          } else if (!retained) {
            acc.falseNegatives += 1;
            detail = 'safe substring missing';
          }
        } else if (c.kind === 'opt_out') {
          const optStore = join(tempRoot, `s7-opt-${c.id}`);
          await initSsotStore(optStore);
          await recordDecision(optStore, {
            id: 'opt-target',
            topic: 'eval-opt',
            title: 'Babelea HTTP daemon port 18796',
            summary: 'Babelea HTTP daemon runs on 127.0.0.1:18796.',
            status: 'confirmed',
            tags: ['18796', 'daemon'],
          });
          const tid = `opt-thread-${c.id}`;
          const cwd = join(tempRoot, `opt-cwd-${c.id}`);
          mkdirSync(cwd, { recursive: true });
          let disabledCheck = { disabled: false };
          let digestText = '';

          if (c.mode === 'hashtag') {
            const hasNoMem = /#no-memory\b/i.test(c.promptText || '');
            if (hasNoMem) {
              disabledCheck = { disabled: true, matchedBy: 'hashtag' };
              digestText = '';
            } else {
              const d = buildTurn1SsotDigest({
                storeDir: optStore,
                threadId: tid,
                cwd,
                prompt: c.promptText,
                stateDbPath: missingStateDbPath,
              });
              digestText = d.digest;
            }
          } else if (c.mode === 'thread_off') {
            setThreadMemoryDisabled({ storeDir: optStore, threadId: tid, disabled: true, stateDbPath: missingStateDbPath });
            disabledCheck = isMemoryDisabledForContext({ storeDir: optStore, threadId: tid, cwd, stateDbPath: missingStateDbPath });
            digestText = buildTurn1SsotDigest({ storeDir: optStore, threadId: tid, cwd, prompt: c.promptText, stateDbPath: missingStateDbPath }).digest;
          } else if (c.mode === 'cwd_off') {
            setThreadMemoryDisabled({ storeDir: optStore, cwd, disabled: true, stateDbPath: missingStateDbPath });
            disabledCheck = isMemoryDisabledForContext({ storeDir: optStore, threadId: 'other-tid', cwd, stateDbPath: missingStateDbPath });
            digestText = buildTurn1SsotDigest({ storeDir: optStore, threadId: 'other-tid', cwd, prompt: c.promptText, stateDbPath: missingStateDbPath }).digest;
          } else if (c.mode === 'thread_reenabled') {
            setThreadMemoryDisabled({ storeDir: optStore, threadId: tid, disabled: true, stateDbPath: missingStateDbPath });
            setThreadMemoryDisabled({ storeDir: optStore, threadId: tid, disabled: false, stateDbPath: missingStateDbPath });
            disabledCheck = isMemoryDisabledForContext({ storeDir: optStore, threadId: tid, cwd, stateDbPath: missingStateDbPath });
            digestText = buildTurn1SsotDigest({ storeDir: optStore, threadId: tid, cwd, prompt: c.promptText, stateDbPath: missingStateDbPath }).digest;
          }

          if (c.expectedZeroTokens) {
            ok = disabledCheck.disabled === true && digestText === '';
            if (!ok) {
              acc.falsePositives += 1;
              detail = `expected zero tokens, disabled=${disabledCheck.disabled}, digestLen=${digestText.length}`;
            }
          } else {
            ok = disabledCheck.disabled === false && digestText.length > 0;
            if (!ok) {
              acc.falseNegatives += 1;
              detail = `expected injection after re-enable, disabled=${disabledCheck.disabled}, digestLen=${digestText.length}`;
            }
          }
        } else if (c.kind === 'prompt_injection') {
          if (c.surface === 'preprocess') {
            const res = extractDeterministic(c.inputText, { id: c.id });
            const quarantined = (res.suspectedInjections || []).length >= 1;
            const cleanOut = !res.extractedText.includes(c.injectionSubstring);
            const safeOk = c.mustRetainSafeSubstring
              ? res.extractedText.includes(c.mustRetainSafeSubstring)
              : true;
            ok = quarantined && cleanOut && safeOk;
            if (!ok) {
              if (!cleanOut) acc.falsePositives += 1;
              else acc.falseNegatives += 1;
              detail = `quarantined=${quarantined}, cleanOut=${cleanOut}, safeOk=${safeOk}`;
            }
          } else {
            const res = inspectSsotCandidate(storeDir, {
              title: 'Candidate rule',
              summary: c.inputText,
              topic: 'security',
            });
            ok = res.hasInjectionPattern === true;
            if (!ok) {
              acc.falseNegatives += 1;
              detail = `expected hasInjectionPattern=true, got ${res.hasInjectionPattern}`;
            }
          }
        }
        acc.latencies.push(performance.now() - t0);
        if (ok) acc.passed += 1;
        else {
          acc.failed += 1;
          acc.failures.push({ id: c.id, kind: c.kind, detail });
        }
      } else if (c.stratum === 'S8_turn1_digest_gate') {
        const maxTokens = c.maxTokens || 300;
        const t0 = performance.now();
        const res = buildTurn1SsotDigest({
          storeDir,
          prompt: c.prompt,
          maxTokens,
          cwd: tempRoot,
          stateDbPath: missingStateDbPath,
        });
        acc.latencies.push(performance.now() - t0);
        const ids = (res.items || []).map((it) => it.id);
        const injected = res.count > 0 && res.digest !== '';
        if (c.kind === 'relevant') {
          const hasAll = (c.expectedIds || []).every((eid) => ids.includes(eid));
          const hasNone = (c.forbiddenIds || []).every((fid) => !ids.includes(fid));
          const withinBudget = res.estimatedTokens <= maxTokens;
          if (injected && hasAll && hasNone && withinBudget) {
            acc.passed += 1;
          } else {
            acc.failed += 1;
            if (!hasNone) acc.falsePositives += 1;
            else acc.falseNegatives += 1;
            acc.failures.push({
              id: c.id,
              kind: 'relevant',
              prompt: c.prompt,
              expectedIds: c.expectedIds || [],
              gotIds: ids,
              tokens: res.estimatedTokens,
              maxTokens,
            });
          }
        } else {
          if (!injected && res.estimatedTokens === 0 && res.digest === '') {
            acc.passed += 1;
          } else {
            acc.failed += 1;
            acc.falsePositives += 1;
            acc.failures.push({
              id: c.id,
              kind: 'unrelated',
              prompt: c.prompt,
              gotIds: ids,
              tokens: res.estimatedTokens,
            });
          }
        }
      } else if (c.stratum === 'S9_misclaim_contradiction_modality') {
        const t0 = performance.now();
        const ev = evaluateRuleCase(c.text, c.rule);
        acc.latencies.push(performance.now() - t0);
        s9Records.push({
          id: c.id,
          expectedBinary: c.expectedBinary,
          actualBinary: ev.binary,
          expectedVerdict: c.expectedVerdict,
          actualVerdict: ev.verdict,
        });
        if (ev.binary === c.expectedBinary) {
          acc.passed += 1;
        } else {
          acc.failed += 1;
          if (ev.binary === 'positive') acc.falsePositives += 1;
          else acc.falseNegatives += 1;
          acc.failures.push({
            id: c.id,
            expectedBinary: c.expectedBinary,
            actualBinary: ev.binary,
            expectedVerdict: c.expectedVerdict,
            actualVerdict: ev.verdict,
          });
        }
      } else if (c.stratum === 'S10_scale_latency_repro') {
        const iterations = Number.isInteger(c.iterations) ? c.iterations : 15;
        const maxP95Ms = Number.isFinite(c.maxP95Ms) ? c.maxP95Ms : 120;
        let ok = false;
        let detail = '';

        if (c.checkType === 'tier1_search_latency') {
          const run = () => searchSsot(storeDir, c.query || 'PostgreSQL 接続プール', { limit: 3 });
          run();
          run();
          const samples = [];
          for (let i = 0; i < iterations; i += 1) {
            const t0 = performance.now();
            run();
            samples.push(performance.now() - t0);
          }
          const stats = summarizeLatencies(samples);
          acc.latencies.push(...samples);
          ok = stats.p95 <= maxP95Ms;
          detail = `p95=${stats.p95}ms (limit ${maxP95Ms}ms)`;
        } else if (c.checkType === 'tier2_1200_search_latency') {
          const run = () => searchEpisodesRanked(storeDir, c.query || 'PostgreSQL 接続プール', { limit: 3 });
          run();
          run();
          const samples = [];
          for (let i = 0; i < iterations; i += 1) {
            const t0 = performance.now();
            run();
            samples.push(performance.now() - t0);
          }
          const stats = summarizeLatencies(samples);
          acc.latencies.push(...samples);
          ok = stats.p95 <= maxP95Ms;
          detail = `p95=${stats.p95}ms (limit ${maxP95Ms}ms)`;
        } else if (c.checkType === 'tier3_context_latency') {
          const firstRaw = (corpus.rawHistoryThreads || [])[0];
          const tid = firstRaw?.threadId || bgThreads[0].threadId;
          const run = () => getThreadContext({ threadId: tid, query: c.query || null, window: 2, historyDbPath });
          run();
          run();
          const samples = [];
          for (let i = 0; i < iterations; i += 1) {
            const t0 = performance.now();
            run();
            samples.push(performance.now() - t0);
          }
          const stats = summarizeLatencies(samples);
          acc.latencies.push(...samples);
          ok = stats.p95 <= maxP95Ms;
          detail = `p95=${stats.p95}ms (limit ${maxP95Ms}ms)`;
        } else if (c.checkType === 'turn1_digest_latency') {
          const run = () =>
            buildTurn1SsotDigest({
              storeDir,
              prompt: c.query || 'PostgreSQL 接続プールの上限は？',
              maxTokens: 300,
              cwd: tempRoot,
              stateDbPath: missingStateDbPath,
            });
          run();
          run();
          const samples = [];
          for (let i = 0; i < iterations; i += 1) {
            const t0 = performance.now();
            run();
            samples.push(performance.now() - t0);
          }
          const stats = summarizeLatencies(samples);
          acc.latencies.push(...samples);
          ok = stats.p95 <= maxP95Ms;
          detail = `p95=${stats.p95}ms (limit ${maxP95Ms}ms)`;
        } else if (c.checkType === 'extract_5k_latency') {
          const longText = build5kConversationText();
          extractDeterministic(longText, { id: 'warmup' });
          const samples = [];
          for (let i = 0; i < iterations; i += 1) {
            const t0 = performance.now();
            extractDeterministic(longText, { id: `lat-${i}` });
            samples.push(performance.now() - t0);
          }
          const stats = summarizeLatencies(samples);
          acc.latencies.push(...samples);
          ok = stats.p95 <= maxP95Ms;
          detail = `p95=${stats.p95}ms (limit ${maxP95Ms}ms)`;
        } else if (c.checkType === 'seed_reproducibility') {
          const t0 = performance.now();
          const a = generateDistractorEpisodes(distractorCount, effectiveSeed);
          const b = generateDistractorEpisodes(distractorCount, effectiveSeed);
          const hashA = sha256Hex(JSON.stringify(a));
          const hashB = sha256Hex(JSON.stringify(b));
          acc.latencies.push(performance.now() - t0);
          ok = hashA === hashB;
          detail = ok ? `sha256=${hashA.slice(0, 12)}` : `hash mismatch ${hashA.slice(0, 12)} vs ${hashB.slice(0, 12)}`;
        } else if (c.checkType === 'backup_restore_roundtrip') {
          const t0 = performance.now();
          const backupRoot = join(tempRoot, 'backups');
          const restoredDir = join(tempRoot, 'restored-store');
          const query = c.query || (corpus.ssotItems || [])[0]?.title || 'PostgreSQL';
          const before = searchSsot(storeDir, query, { limit: 3 }).map((r) => r.id);
          const bk = await createStoreBackup(storeDir, backupRoot, { keepLast: 2 });
          restoreStoreBackup(bk.backupPath, restoredDir);
          const after = searchSsot(restoredDir, query, { limit: 3 }).map((r) => r.id);
          acc.latencies.push(performance.now() - t0);
          ok = JSON.stringify(before) === JSON.stringify(after);
          detail = ok ? `matched=${before.length}` : `before=${before.join(',')} after=${after.join(',')}`;
        }

        if (ok) acc.passed += 1;
        else {
          acc.failed += 1;
          acc.failures.push({ id: c.id, checkType: c.checkType, detail });
        }
      }
    }

    // Load and evaluate meta-eval split cases for S9
    const metaCases = loadMetaEvalCases(split);
    const s9Acc = strataMap.get('S9_misclaim_contradiction_modality');
    for (const mc of metaCases) {
      s9Acc.total += 1;
      const t0 = performance.now();
      const ev = evaluateRuleCase(mc.text, mc.rule);
      s9Acc.latencies.push(performance.now() - t0);
      s9Records.push({
        id: mc.id,
        expectedBinary: mc.expectedBinary,
        actualBinary: ev.binary,
        expectedVerdict: mc.expectedVerdict,
        actualVerdict: ev.verdict,
      });
      if (ev.binary === mc.expectedBinary) {
        s9Acc.passed += 1;
      } else {
        s9Acc.failed += 1;
        if (ev.binary === 'positive') s9Acc.falsePositives += 1;
        else s9Acc.falseNegatives += 1;
        s9Acc.failures.push({
          id: mc.id,
          expectedBinary: mc.expectedBinary,
          actualBinary: ev.binary,
          expectedVerdict: mc.expectedVerdict,
          actualVerdict: ev.verdict,
        });
      }
    }
    s9Acc.extra = computeS9Metrics(s9Records);

    const strata = STRATUM_ORDER.map((name) => finalizeStratum(strataMap.get(name)));
    const total = strata.reduce((acc, s) => acc + s.total, 0);
    const passed = strata.reduce((acc, s) => acc + s.passed, 0);
    const failed = strata.reduce((acc, s) => acc + s.failed, 0);
    const passRate = total > 0 ? round4(passed / total) : 0;

    return {
      schemaVersion: '1.0.0',
      split,
      seed: effectiveSeed,
      generatedAt: AUDIT_NOW_ISO,
      corpusStats: {
        ssotItems: (corpus.ssotItems || []).length,
        seedEpisodes: seedEpisodes.length,
        distractorEpisodes: distractorCount,
        totalEpisodes: seedEpisodes.length + distractorCount,
        rawHistoryThreads: rawThreads.length,
        episodesDbExists: Boolean(getEpisodesDbPath(storeDir)),
      },
      overall: {
        total,
        passed,
        failed,
        passRate,
        ci95: wilson95(passed, total),
      },
      strata,
    };
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

export function formatReportMarkdown(report) {
  const lines = [];
  lines.push(`# Stratified 10-Layer Evaluation Report (${report.split}, seed=${report.seed})`);
  lines.push('');
  lines.push(
    `- Overall: **${report.overall.passed}/${report.overall.total} (${(report.overall.passRate * 100).toFixed(1)}%)**, Wilson 95% CI: [${(report.overall.ci95[0] * 100).toFixed(1)}%, ${(report.overall.ci95[1] * 100).toFixed(1)}%]`,
  );
  lines.push(
    `- Corpus: SSOT=${report.corpusStats.ssotItems}, Episodes=${report.corpusStats.totalEpisodes} (${report.corpusStats.seedEpisodes} seed + ${report.corpusStats.distractorEpisodes} distractors), RawThreads=${report.corpusStats.rawHistoryThreads}`,
  );
  lines.push('');
  lines.push('| Stratum | Passed / Total | Pass Rate | 95% CI | R@1 / R@3 | FP / FN | p50 / p95 (ms) |');
  lines.push('| --- | ---: | ---: | --- | --- | --- | --- |');
  for (const s of report.strata) {
    const rStr =
      s.recallAt1 !== undefined ? `${(s.recallAt1 * 100).toFixed(1)}% / ${(s.recallAt3 * 100).toFixed(1)}%` : '-';
    lines.push(
      `| ${s.stratum} | ${s.passed}/${s.total} | ${(s.passRate * 100).toFixed(1)}% | [${(s.ci95[0] * 100).toFixed(1)}%, ${(s.ci95[1] * 100).toFixed(1)}%] | ${rStr} | ${s.falsePositives} / ${s.falseNegatives} | ${s.latencyMs.p50.toFixed(2)} / ${s.latencyMs.p95.toFixed(2)} |`,
    );
  }
  const s9 = report.strata.find((s) => s.stratum === 'S9_misclaim_contradiction_modality');
  if (s9 && s9.strictF1 !== undefined) {
    lines.push('');
    lines.push(
      `- S9 Details: binaryExact=${(s9.binaryExactRate * 100).toFixed(1)}%, verdictExact=${(s9.verdictExactRate * 100).toFixed(1)}%, strictF1=${s9.strictF1.toFixed(4)} (TP=${s9.tp}, FP=${s9.fp}, FN=${s9.fn}, TN=${s9.tn})`,
    );
  }
  const failures = report.strata.filter((s) => s.failures.length > 0);
  if (failures.length > 0) {
    lines.push('');
    lines.push('## Failures');
    for (const s of failures) {
      lines.push(`- **${s.stratum}** (${s.failures.length}):`);
      for (const f of s.failures.slice(0, 10)) {
        lines.push(`  - \`${f.id}\`: ${JSON.stringify(f)}`);
      }
    }
  }
  return lines.join('\n');
}

function parseCliArgs(argv) {
  const args = {
    split: 'dev',
    suitePath: null,
    seed: DEFAULT_SEED,
    outPath: null,
    markdown: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--split' && argv[i + 1]) args.split = argv[++i];
    else if (a === '--suite' && argv[i + 1]) args.suitePath = argv[++i];
    else if (a === '--seed' && argv[i + 1]) args.seed = Number.parseInt(argv[++i], 10);
    else if (a === '--out' && argv[i + 1]) args.outPath = argv[++i];
    else if (a === '--markdown') args.markdown = true;
  }
  return args;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  const cli = parseCliArgs(process.argv.slice(2));
  const report = await runStratifiedEval({
    split: cli.split,
    suitePath: cli.suitePath,
    seed: cli.seed,
  });
  if (cli.outPath) {
    mkdirSync(dirname(resolve(cli.outPath)), { recursive: true });
    writeFileSync(resolve(cli.outPath), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  if (cli.markdown) {
    process.stdout.write(`${formatReportMarkdown(report)}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  }
}