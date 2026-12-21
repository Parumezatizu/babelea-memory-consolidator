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

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { availableParallelism, cpus, freemem } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { loadThreads } from './adapters/index.mjs';
import { extractDeterministic } from './preprocess.mjs';
import { selectWithLocalLlm } from './llm-selector.mjs';
import { initIsolatedStore, ingestEpisodes, compileStoreToBpack } from './babelea-bridge.mjs';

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
  writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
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
  maxThreads = 30,
  useLlm = false,
  llmOptions = {},
  maxLlmCallsPerRun = 12,
  ignoreBusy = false,
  babeleaBin = '/home/parumezatizu/.local/share/babelea/bin/babelea',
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

  const statePath = join(resolvedStore, 'sleep-state.json');
  const state = loadState(statePath);
  const threads = loadThreads(sourcePath, { format, projectId, maxThreads });

  const startedAt = Date.now();
  let processedThreads = 0;
  let skippedUnchanged = 0;
  let ingestedEpisodes = 0;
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

    // 1. 決定論的前処理（LLMなしでも完結）
    let extracted = extractDeterministic(thread.combinedText, {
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

    // 3. エピソード単位で本家 Babelea 隔離ストアへ投入
    const episodesToIngest = buildEpisodesPayload(thread, extracted);
    if (episodesToIngest.length > 0) {
      ingestEpisodes(resolvedStore, episodesToIngest, { babeleaBin, syncMemRepo });
      ingestedEpisodes += episodesToIngest.length;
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

  state.stats.totalRuns = (state.stats.totalRuns || 0) + 1;
  state.stats.totalEpisodes = (state.stats.totalEpisodes || 0) + ingestedEpisodes;
  state.stats.lastRunAt = new Date().toISOString();
  saveState(statePath, state);

  // 新規エピソードが投入された場合はゼロコピー .bpack へコンパイルして検索・tuneを高速化
  let compilation = null;
  if (ingestedEpisodes > 0) {
    compilation = compileStoreToBpack(resolvedStore, { babeleaBin });
  }

  return {
    elapsedMs: Date.now() - startedAt,
    scannedThreads: threads.length,
    processedThreads,
    skippedUnchanged,
    ingestedEpisodes,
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
}

function buildEpisodesPayload(thread, extracted, { maxSentencesPerEpisode = 16, maxEpisodesPerThread = 6 } = {}) {
  const safeSelected = (extracted.selectedSentences || []).filter(
    (s) => !s.suspectedInjection && s.text && s.text.length >= 6 && !/^```|^\|[-:\s|]+\|$/.test(s.text.trim()),
  );
  if (safeSelected.length === 0) return [];

  const dateOnly = String(thread.latestUpdatedAt || '').slice(0, 10) || '2026-01-01';
  const lastMsgId = thread.messages.at(-1)?.messageId || thread.threadId;

  // 複数エピソードに分かれている場合は分割して投入、なければ1エピソードとして投入
  const rawEps = Array.isArray(extracted.episodes) && extracted.episodes.length > 0
    ? extracted.episodes
    : [{ episodeId: `${thread.threadId}#ep1`, sentences: safeSelected }];

  const selectedIdSet = new Set(safeSelected.map((s) => s.id));
  const selectedById = new Map(safeSelected.map((s) => [s.id, s]));

  const payloads = [];
  for (let i = 0; i < rawEps.length && payloads.length < maxEpisodesPerThread; i++) {
    const ep = rawEps[i];
    let epSentences = (ep.sentences || [])
      .map((s) => selectedById.get(s.id) || s)
      .filter((s) => selectedIdSet.has(s.id) && !s.suspectedInjection);
    if (epSentences.length === 0) continue;

    // 長大なスレッドでは重要度スコア上位に厳選しつつ元の時系列順を保持する
    if (epSentences.length > maxSentencesPerEpisode) {
      const topIds = new Set(
        [...epSentences]
          .sort((a, b) => (b.importanceScore || 0) - (a.importanceScore || 0))
          .slice(0, maxSentencesPerEpisode)
          .map((s) => s.id),
      );
      epSentences = epSentences.filter((s) => topIds.has(s.id));
    }

    payloads.push({
      id: `${thread.threadId}#ep${i + 1}`,
      threadId: thread.threadId,
      messageId: lastMsgId,
      projectId: thread.projectId,
      date: dateOnly,
      selectedSentences: epSentences,
      aliases: extracted.aliases || [],
      signals: extracted.signals || {},
      rawChars: extracted.rawChars,
    });
  }
  return payloads;
}
