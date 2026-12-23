/**
 * Phase 4: Sleep Consolidation Worker (CPU Idle-Aware Incremental Batch)
 *
 * ユーザーが寝ている間・PC非アクティブ時の余剰CPUリソースを使って、
 * 会話履歴SQLite（例: T3履歴のコピー）からスレッド単位で増分読み出しし、
 *   1. 決定論的前処理・話題セグメント化（src/preprocess.mjs）
 *   2. 任意で軽量CPU LLMによる非生成タグ付け・文ID選択・言い換え語展開（src/llm-selector.mjs）
 *   3. 本家 Babelea 隔離ストアへの自動定着（src/babelea-bridge.mjs）
 * を安全に実行する。
 *
 * 安全設計:
 * - CPUアイドル率・空きメモリを監視し、高負荷時は自動一時停止（paused）
 * - チェックポイントDBで処理済みスレッド/fingerprintを管理（増分処理・重複投入防止）
 * - 秘密情報マスク適用＆本番ストアへの誤書き込み防止（隔離出力先必須）
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { availableParallelism, cpus, freemem } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { loadThreads } from './adapters/index.mjs';
import { extractDeterministic } from './preprocess.mjs';
import { extractLexicalAliasPairs } from './lexical-expander.mjs';
import { selectWithLocalLlm, enrichEpisodeWithLocalLlm, withOnDemandLlamaServer } from './llm-selector.mjs';
import { initIsolatedStore, ingestEpisodes, compileStoreToBpack, DEFAULT_BABELEA_BIN } from './babelea-bridge.mjs';
import {
  getEpisodesDbPath,
  loadEpisodesByIdsFromDb,
  loadEpisodesFromDb,
  loadExistingLlmCacheByHash,
  pruneThreadsNotInSet,
  upsertEpisodesInDb,
} from './episodes-db.mjs';
import { withStoreLock, writeJsonAtomic } from './store-lock.mjs';

function cpuSample() {
  return cpus().reduce(
    ([idle, total], { times }) => [
      idle + times.idle,
      total + Object.values(times).reduce((a, b) => a + b, 0),
    ],
    [0, 0],
  );
}

/**
 * システムが高負荷かどうかを判定する。
 * - 空きメモリ < minFreeMemGb
 * - CPUアイドル率 < minIdleRatio
 */
export async function isSystemBusy({
  minFreeMemGb = 1.5,
  minIdleRatio = 0.35,
  sampleMs = 400,
  ignoreBusy = false,
} = {}) {
  if (ignoreBusy) return { busy: false, reason: null, freeMemGb: freemem() / 1024 ** 3, idleRatio: 1 };
  const freeMemGb = freemem() / 1024 ** 3;
  if (freeMemGb < minFreeMemGb) {
    return { busy: true, reason: `low_memory(${freeMemGb.toFixed(2)}GB)`, freeMemGb, idleRatio: null };
  }
  const [i1, t1] = cpuSample();
  await sleep(sampleMs);
  const [i2, t2] = cpuSample();
  const idleRatio = (i2 - i1) / Math.max(1, t2 - t1);
  if (idleRatio < minIdleRatio) {
    return { busy: true, reason: `high_cpu(idle=${(idleRatio * 100).toFixed(1)}%)`, freeMemGb, idleRatio };
  }
  if (availableParallelism() < 2) {
    return { busy: true, reason: 'single_core', freeMemGb, idleRatio };
  }
  return { busy: false, reason: null, freeMemGb, idleRatio };
}

function loadState(statePath) {
  if (!existsSync(statePath)) {
    return { version: 2, threads: {}, stats: { totalRuns: 0, totalEpisodes: 0 } };
  }
  try {
    return JSON.parse(readFileSync(statePath, 'utf8'));
  } catch {
    return { version: 2, threads: {}, stats: { totalRuns: 0, totalEpisodes: 0 } };
  }
}

function saveState(statePath, state) {
  writeJsonAtomic(statePath, state, { mode: 0o600 });
}

function hashEpisodeContent(sentences) {
  const h = createHash('sha256');
  for (const s of sentences || []) {
    h.update(`${s.id}:${s.text}\n`);
  }
  return h.digest('hex').slice(0, 16);
}

/**
 * T3履歴SQLite / Claude Code / Codex / JSONL / Markdown からスレッド単位で読み出す。
 */
export function loadThreadsFromHistorySqlite(inputPath, options = {}) {
  return loadThreads(inputPath, options);
}

/**
 * 1回の整理パスを実行する（都度同期 sync / 空き時間整理 sleep-run 共用）。
 * - デフォルト（useLlm: false）は 0.1秒級の決定論的モードなので「都度都度」実行可能。
 */
export async function runSleepConsolidation({
  inputPath = null,
  historySqlitePath = null,
  format = 'auto',
  storeDir,
  projectId = null,
  maxThreads = 0,
  excludeSubagents = true,
  pruneDeletedThreads = false,
  t3StateDbPath = null,
  useLlm = false,
  llmOptions = {},
  maxLlmCallsPerRun = 12,
  ignoreBusy = false,
  babeleaBin = DEFAULT_BABELEA_BIN,
  syncMemRepo = false,
} = {}) {
  const sourcePath = inputPath || historySqlitePath;
  if (!sourcePath || !storeDir) {
    throw new Error('inputPath (or historySqlitePath) and storeDir are required');
  }

  // 安全ガード: 本番 ~/.local/share/babelea/stores 配下への直接書き込みをブロック
  const resolvedStore = resolve(storeDir);
  if (resolvedStore.includes('/.local/share/babelea/stores')) {
    throw new Error(`Safety block: refusing to write directly into production Babelea store: ${resolvedStore}`);
  }

  mkdirSync(resolvedStore, { recursive: true, mode: 0o700 });
  initIsolatedStore(resolvedStore, { babeleaBin });

  const lockMode = useLlm ? 'enrich' : 'sync';
  const lockOutcome = await withStoreLock(resolvedStore, lockMode, async () => {
    const statePath = join(resolvedStore, 'sleep-state.json');
    const state = loadState(statePath);
    const existingMetaByHash = loadExistingLlmCacheByHash(resolvedStore);
    const threads = loadThreads(sourcePath, {
      format,
      projectId,
      maxThreads,
      excludeSubagents,
      t3StateDbPath,
    });

    const startedAt = Date.now();
    let processedThreads = 0;
    let skippedUnchanged = 0;
    let ingestedEpisodes = 0;
    let deletedEpisodes = 0;
    let llmCalls = 0;
    let llmFallbacks = 0;
    let totalRawChars = 0;
    let totalExtractedChars = 0;
    let blockedInjections = 0;
    let paused = false;
    let pauseReason = null;

    for (const thread of threads) {
      const prev = state.threads[thread.threadId];
      if (prev && prev.fingerprint === thread.fingerprint && (!useLlm || prev.llmUsed)) {
        skippedUnchanged++;
        continue;
      }

      const busyCheck = await isSystemBusy({ ignoreBusy });
      if (busyCheck.busy) {
        paused = true;
        pauseReason = busyCheck.reason;
        break;
      }

      // 1. 決定論的前処理（messages 配列がある場合はそのまま渡して messageId・ターン境界を保持）
      const inputForPreprocess = Array.isArray(thread.messages) && thread.messages.length > 0
        ? thread.messages
        : thread.combinedText;
      let extracted = extractDeterministic(inputForPreprocess, {
        id: thread.threadId,
        threadId: thread.threadId,
        projectId: thread.projectId,
        date: thread.latestUpdatedAt,
      });

      // 2. 任意で軽量CPU LLMの非生成タグ付け・文ID選択・言い換え語展開
      let llmUsed = false;
      if (useLlm && llmCalls < maxLlmCallsPerRun && extracted.selectedSentences.length > 0) {
        llmCalls++;
        try {
          extracted = await selectWithLocalLlm(extracted, llmOptions);
          llmUsed = Boolean(extracted.llmUsed);
        } catch {
          llmFallbacks++;
        }
      }

      totalRawChars += extracted.rawChars || 0;
      totalExtractedChars += extracted.extractedChars || 0;
      blockedInjections += (extracted.suspectedInjections || []).length;

      // 3. エピソード単位で SQLite 登録＋旧ゴースト `#epN` GC、バッチ末尾で .bfacts → .bpack を一括コンパイル
      const episodesToIngest = buildEpisodesPayload(thread, extracted, { existingMetaByHash });
      if (episodesToIngest.length > 0) {
        const ingRes = ingestEpisodes(resolvedStore, episodesToIngest, {
          babeleaBin,
          syncMemRepo,
          skipWalIngest: true,
          replaceThreadId: thread.threadId,
        });
        ingestedEpisodes += episodesToIngest.length;
        deletedEpisodes += ingRes.deletedEpisodes || 0;
      } else {
        const gcRes = upsertEpisodesInDb(resolvedStore, [], { replaceThreadId: thread.threadId });
        deletedEpisodes += gcRes.deletedCount || 0;
      }

      state.threads[thread.threadId] = {
        fingerprint: thread.fingerprint,
        latestUpdatedAt: thread.latestUpdatedAt,
        llmUsed,
        episodesCount: episodesToIngest.length,
        rawChars: extracted.rawChars,
        extractedChars: extracted.extractedChars,
        processedAt: new Date().toISOString(),
      };
      processedThreads++;
    }

    if (pruneDeletedThreads) {
      const validThreadIdSet = new Set(threads.map((t) => t.threadId));
      const pruneRes = pruneThreadsNotInSet(resolvedStore, validThreadIdSet);
      deletedEpisodes += pruneRes.deletedEpisodes || 0;
    }

    state.stats.totalRuns = (state.stats.totalRuns || 0) + 1;
    state.stats.totalEpisodes = (state.stats.totalEpisodes || 0) + ingestedEpisodes;
    state.stats.lastRunAt = new Date().toISOString();
    saveState(statePath, state);

    // 新規エピソード投入・削除GC・.bpack欠落時はゼロコピー .bpack へコンパイルして検索・tuneを高速化
    let compilation = null;
    if (
      ingestedEpisodes > 0 ||
      deletedEpisodes > 0 ||
      !existsSync(join(resolvedStore, 'memory.bpack'))
    ) {
      compilation = compileStoreToBpack(resolvedStore, { babeleaBin });
    }

    return {
      elapsedMs: Date.now() - startedAt,
      scannedThreads: threads.length,
      processedThreads,
      skippedUnchanged,
      ingestedEpisodes,
      deletedEpisodes,
      llmCalls,
      llmFallbacks,
      totalRawChars,
      totalExtractedChars,
      compressionRatio: totalRawChars > 0 ? Number((totalExtractedChars / totalRawChars).toFixed(4)) : 1,
      blockedInjections,
      paused,
      pauseReason,
      compiledBpack: Boolean(compilation?.compiled),
      compiledLines: compilation?.lines || 0,
      storeDir: resolvedStore,
    };
  });

  if (lockOutcome.skipped) {
    return {
      skipped: true,
      reason: lockOutcome.reason || 'locked_by_other_run',
      holder: lockOutcome.holder || null,
      storeDir: resolvedStore,
    };
  }
  return lockOutcome.result;
}

/**
 * アイドル時専用: 未補強エピソード（llmEnrichedAt === null）のみ最大 maxEpisodesPerRun 件を
 * オンデマンド llama-server で補強し、.bpack を再コンパイルする。0件なら即終了。
 */
export async function runIdleEnrichment({
  storeDir,
  maxEpisodesPerRun = 10,
  llmOptions = {},
  ignoreBusy = false,
  babeleaBin = DEFAULT_BABELEA_BIN,
} = {}) {
  const resolvedStore = resolve(storeDir);
  if (resolvedStore.includes('/.local/share/babelea/stores')) {
    throw new Error(`Safety block: refusing to write directly into production Babelea store: ${resolvedStore}`);
  }
  const dbPath = getEpisodesDbPath(resolvedStore);
  const metaPath = join(resolvedStore, 'episodes-meta.json');
  if (!existsSync(dbPath) && !existsSync(metaPath)) {
    return { skipped: true, reason: 'no_episodes_meta', enriched: 0 };
  }

  const lockOutcome = await withStoreLock(resolvedStore, 'enrich', async () => {
    const busyCheck = await isSystemBusy({ ignoreBusy });
    if (busyCheck.busy) {
      return { skipped: true, reason: busyCheck.reason, enriched: 0 };
    }

    const allEpisodes = loadEpisodesFromDb(resolvedStore, { includeFullContext: false });
    const pendingLight = allEpisodes
      .filter((ep) => !ep.llmEnrichedAt && Array.isArray(ep.selectedSentences) && ep.selectedSentences.length > 0)
      .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))
      .slice(0, maxEpisodesPerRun);

    if (pendingLight.length === 0) {
      return { skipped: true, reason: 'no_pending_episodes', enriched: 0 };
    }

    const fullMap = loadEpisodesByIdsFromDb(
      resolvedStore,
      pendingLight.map((ep) => ep.id),
      { includeFullContext: true },
    );
    const pending = pendingLight.map((ep) => fullMap.get(ep.id) || ep);

    const updatedEpisodes = [];
    let enriched = 0;
    const llmRun = await withOnDemandLlamaServer(llmOptions, async ({ host, port }) => {
      for (const ep of pending) {
        try {
          const res = await enrichEpisodeWithLocalLlm(ep, { ...llmOptions, host, port });
          if (res.llmUsed) {
            ep.llmAliases = res.llmAliases;
            ep.aliases = Array.from(new Set([...(ep.aliases || []), ...res.aliases]));
            ep.llmEnrichedAt = new Date().toISOString();
            updatedEpisodes.push(ep);
            enriched++;
          }
        } catch {
          // 個別エピソード失敗は無視して次へ
        }
      }
    });

    if (!llmRun.available) {
      return { skipped: true, reason: 'llama_unavailable', enriched: 0 };
    }

    if (enriched > 0) {
      upsertEpisodesInDb(resolvedStore, updatedEpisodes);
      compileStoreToBpack(resolvedStore, { babeleaBin });
    }
    return { skipped: false, enriched, pendingChecked: pending.length };
  });

  if (lockOutcome.skipped) {
    return { skipped: true, reason: lockOutcome.reason || 'locked_by_other_run', enriched: 0 };
  }
  return lockOutcome.result;
}

export function buildEpisodesPayload(
  thread,
  extracted,
  { hardMaxSentences = 24, existingMetaByHash = null } = {},
) {
  const safeSelected = (extracted.selectedSentences || []).filter(
    (s) => !s.suspectedInjection && s.text && s.text.length >= 6 && !/^```|^\|[-:\s|]+\|$/.test(s.text.trim()),
  );
  if (safeSelected.length === 0) return [];

  const dateOnly = String(thread.latestUpdatedAt || '').slice(0, 10) || '2026-01-01';
  const lastMsgId = thread.messages?.at(-1)?.messageId || thread.threadId;
  const maxEpisodesPerThread = Math.min(40, Math.max(6, Math.ceil((extracted.rawChars || 0) / 2500)));

  const rawEps = Array.isArray(extracted.episodes) && extracted.episodes.length > 0
    ? extracted.episodes
    : [{ episodeId: `${thread.threadId}#ep1`, sentences: safeSelected }];

  const selectedIdSet = new Set(safeSelected.map((s) => s.id));
  const selectedById = new Map(safeSelected.map((s) => [s.id, s]));

  const protectedSignalIds = new Set();
  for (const c of extracted.signals?.changes || []) protectedSignalIds.add(c.sentenceId);
  for (const n of extracted.signals?.negations || []) protectedSignalIds.add(n.sentenceId);

  const payloads = [];
  for (let i = 0; i < rawEps.length && payloads.length < maxEpisodesPerThread; i++) {
    const ep = rawEps[i];
    let epSentences = (ep.sentences || [])
      .map((s) => selectedById.get(s.id) || s)
      .filter((s) => selectedIdSet.has(s.id) && !s.suspectedInjection);
    if (epSentences.length === 0) continue;

    // 2層選抜: ①必須保護枠優先 → ②前半/中盤/後半3バケット均等選抜
    if (epSentences.length > hardMaxSentences) {
      const pickedIds = new Set();
      const isProtected = (s) =>
        protectedSignalIds.has(s.id) ||
        ['decision', 'config_change', 'constraint', 'solution', 'rejected'].includes(s.kind);

      const protectedList = epSentences
        .filter(isProtected)
        .sort((a, b) => (b.importanceScore || 0) - (a.importanceScore || 0));
      for (const s of protectedList) {
        if (pickedIds.size >= Math.min(hardMaxSentences, Math.ceil(hardMaxSentences * 0.7))) break;
        pickedIds.add(s.id);
      }

      const remaining = epSentences.filter((s) => !pickedIds.has(s.id));
      const bucketSize = Math.max(1, Math.ceil(remaining.length / 3));
      const buckets = [
        remaining.slice(0, bucketSize),
        remaining.slice(bucketSize, bucketSize * 2),
        remaining.slice(bucketSize * 2),
      ].map((b) => [...b].sort((a, b2) => (b2.importanceScore || 0) - (a.importanceScore || 0)));

      let round = 0;
      while (pickedIds.size < hardMaxSentences) {
        let addedAny = false;
        for (const b of buckets) {
          if (pickedIds.size >= hardMaxSentences) break;
          if (b[round]) {
            pickedIds.add(b[round].id);
            addedAny = true;
          }
        }
        if (!addedAny) break;
        round++;
      }
      epSentences = epSentences.filter((s) => pickedIds.has(s.id));
    }

    const epText = epSentences.map((s) => s.text).join('\n');
    const lexAliases = extractLexicalAliasPairs(epText, { maxPairs: 16 });
    const episodeContentHash = hashEpisodeContent(epSentences);
    const cachedLlm = existingMetaByHash?.get(episodeContentHash) || null;
    const mergedAliases = Array.from(
      new Set([
        ...(extracted.aliases || []),
        ...lexAliases.map((p) => p.alias),
        ...(cachedLlm?.llmAliases || []).map((p) => p.alias),
      ]),
    );

    const epSentenceIdSet = new Set(epSentences.map((s) => s.id));
    const rawSignals = extracted.signals || {};
    const epSignals = {
      values: (rawSignals.values || []).filter((x) => epSentenceIdSet.has(x.sentenceId)),
      environments: (rawSignals.environments || []).filter((x) => epSentenceIdSet.has(x.sentenceId)),
      negations: (rawSignals.negations || []).filter((x) => epSentenceIdSet.has(x.sentenceId)),
      changes: (rawSignals.changes || []).filter((x) => epSentenceIdSet.has(x.sentenceId)),
    };

    const epMessageId = epSentences.at(-1)?.messageId || ep.messageId || lastMsgId;

    payloads.push({
      id: `${thread.threadId}#ep${i + 1}`,
      threadId: thread.threadId,
      messageId: epMessageId,
      projectId: thread.projectId,
      projectTitle: thread.projectTitle || '',
      worktreePath: thread.worktreePath || '',
      topic: thread.topic || 'general',
      threadTitle: thread.threadTitle || '',
      date: dateOnly,
      updatedAt: thread.latestUpdatedAt || dateOnly,
      episodeContentHash,
      selectedSentences: epSentences,
      lexAliases,
      llmAliases: cachedLlm?.llmAliases || [],
      llmEnrichedAt: cachedLlm?.llmEnrichedAt || null,
      aliases: mergedAliases,
      signals: epSignals,
      rawChars: extracted.rawChars,
    });
  }
  return payloads;
}
