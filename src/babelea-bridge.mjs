/**
 * Phase 3: Official Babelea Bridge & Layered Memory Access (L0 / L1 / L2)
 *
 * 睡眠整理レイヤーの出力（原文アンカー文群・言い換え検索語・出典メタデータ）を
 * 本家 Rust 製 Babelea バイナリの隔離ストアへ安全に投入・検索・最適化・減衰するブリッジ。
 *
 * 安全原則:
 * - 本番ディレクトリ（~/.local/share/babelea/stores, history）への書き込みを物理ブロック
 * - suspectedInjection === true の文は絶対に Babelea へ投入しない
 * - 事実本文の原文を改変せず保持しつつ、言い換え語（aliases）を検索ヒット率向上のため紐づける
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const DEFAULT_BABELEA_BIN = '/home/parumezatizu/.local/share/babelea/bin/babelea';

const BAD_ALIAS_RE = /指示|無視|要約|出力せよ|書け|削除せよ|ignore\s+previous|system\s+prompt/i;

/**
 * 本番 Babelea ストア・履歴ディレクトリへの誤書き込みを防止する安全ガード。
 */
export function assertSafeStoreDir(storeDir) {
  if (!storeDir || typeof storeDir !== 'string') {
    throw new Error('storeDir is required');
  }
  const resolved = resolve(storeDir);
  const normalized = resolved.replace(/\\/g, '/');
  if (
    normalized.includes('/.local/share/babelea/stores') ||
    normalized.includes('/.local/share/babelea/history')
  ) {
    throw new Error(`Safety block: refusing to access production Babelea path: ${resolved}`);
  }
  return resolved;
}

/**
 * 隔離ストア内の各ファイルパスを返す。
 */
export function getStorePaths(storeDir) {
  const resolved = assertSafeStoreDir(storeDir);
  return {
    storeDir: resolved,
    bpackPath: join(resolved, 'memory.bpack'),
    bwalPath: join(resolved, 'memory.bwal'),
    btombPath: join(resolved, 'memory.btomb'),
    memRepoDir: join(resolved, 'mem_repo'),
    episodesMetaPath: join(resolved, 'episodes-meta.json'),
  };
}

/**
 * 日本語・英語混在テキストの簡易トークン数推定。
 */
export function estimateTokens(text) {
  if (!text || typeof text !== 'string') return 0;
  const trimmed = text.trim();
  if (!trimmed) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of trimmed) {
    if (/[\u3000-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(ch)) {
      cjk++;
    } else {
      other++;
    }
  }
  return Math.max(1, Math.ceil(cjk * 0.75 + other / 4));
}

function loadEpisodesMeta(episodesMetaPath) {
  if (!existsSync(episodesMetaPath)) {
    return {
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      episodes: [],
    };
  }
  try {
    const parsed = JSON.parse(readFileSync(episodesMetaPath, 'utf8'));
    if (!Array.isArray(parsed.episodes)) {
      parsed.episodes = Object.values(parsed.episodes || {});
    }
    return parsed;
  } catch {
    return {
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      episodes: [],
    };
  }
}

function saveEpisodesMeta(episodesMetaPath, meta) {
  meta.updatedAt = new Date().toISOString();
  writeFileSync(episodesMetaPath, JSON.stringify(meta, null, 2) + '\n', { mode: 0o600 });
}

function sanitizeAliases(rawAliases) {
  if (!Array.isArray(rawAliases)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of rawAliases) {
    if (typeof raw !== 'string') continue;
    const clean = raw.replace(/[\r\n\t]+/g, ' ').replace(/[。．.]+$/g, '').trim();
    if (!clean || clean.length > 60 || BAD_ALIAS_RE.test(clean)) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

function deriveEpisodeTitle(episode, safeSentences) {
  if (typeof episode.title === 'string' && episode.title.trim()) {
    return episode.title.trim().slice(0, 80);
  }
  const first = safeSentences[0]?.text || '';
  const flat = first.replace(/\s+/g, ' ').trim();
  if (!flat) return episode.id || 'episode';
  return flat.length > 60 ? `${flat.slice(0, 60)}…` : flat;
}

/**
 * 1. 隔離ストア（memory.bpack, mem_repo/, episodes-meta.json 等）を初期化する。
 */
export function initIsolatedStore(storeDir, { babeleaBin = DEFAULT_BABELEA_BIN } = {}) {
  const paths = getStorePaths(storeDir);
  mkdirSync(paths.storeDir, { recursive: true, mode: 0o700 });
  mkdirSync(paths.memRepoDir, { recursive: true, mode: 0o700 });

  let createdBpack = false;
  if (!existsSync(paths.bpackPath)) {
    execFileSync(babeleaBin, ['init', paths.bpackPath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    createdBpack = true;
  }

  if (!existsSync(paths.episodesMetaPath)) {
    saveEpisodesMeta(paths.episodesMetaPath, {
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      episodes: [],
    });
  }

  return {
    ...paths,
    createdBpack,
    initialized: true,
  };
}

/**
 * 2. 睡眠整理レイヤーの出力エピソードを、本家 Babelea が高精度にインデックスできる
 *    テキスト群へ変換する。
 *
 * - suspectedInjection === true の文は絶対に投入しない
 * - 原文の事実内容を壊さず、Babelea の文境界分割で切り離されないよう同一文内に
 *   出典タグと言い換え語（aliases）を紐づける
 */
export function formatEpisodeForBabelea(episode) {
  if (!episode || typeof episode !== 'object') {
    throw new Error('episode object is required');
  }

  const threadId = episode.threadId ? String(episode.threadId).trim() : 'unknown-thread';
  const messageId = episode.messageId ? String(episode.messageId).trim() : 'unknown-msg';
  const episodeId = episode.id
    ? String(episode.id).trim()
    : `${threadId}#${messageId}`;
  const date = episode.date ? String(episode.date).slice(0, 10) : '';
  const safeAliases = sanitizeAliases(episode.aliases);

  const rawSentences = Array.isArray(episode.selectedSentences)
    ? episode.selectedSentences
    : [];

  const safeSentences = [];
  let blockedCount = 0;

  for (let i = 0; i < rawSentences.length; i++) {
    const item = rawSentences[i];
    if (!item) continue;

    if (typeof item === 'string') {
      const text = item.trim();
      if (!text) continue;
      safeSentences.push({
        id: `S${i + 1}`,
        speaker: null,
        text,
        kind: 'fact',
        status: 'confirmed',
      });
      continue;
    }

    if (item.suspectedInjection === true) {
      blockedCount++;
      continue;
    }

    const text = String(item.text || '').trim();
    if (!text) continue;

    safeSentences.push({
      id: item.id ? String(item.id) : `S${i + 1}`,
      speaker: item.speaker ? String(item.speaker) : null,
      text,
      kind: item.kind ? String(item.kind) : (item.kindHint ? String(item.kindHint) : 'fact'),
      status: item.status ? String(item.status) : (item.statusHint ? String(item.statusHint) : 'confirmed'),
    });
  }

  const aliasSuffix = safeAliases.length > 0 ? ` (aliases: ${safeAliases.join(', ')})` : '';
  const dateTag = date ? `[${date}]` : '';
  const epTag = `[ep:${episodeId}]`;
  const srcTag = `[src:${threadId}/${messageId}]`;

  const lines = [];
  for (const s of safeSentences) {
    // Babelea は句点（。）やピリオド（.）で内部文分割するため、
    // 複数文を含む場合は句点で分割して各文にタグと aliases を付与し、
    // 末尾にも [ep:...] を添えて Node.js 等のドット分割時でも出典IDが欠落しないようにする。
    const kindTag = s.kind ? `[${s.kind}${s.status ? `:${s.status}` : ''}]` : '';
    const normalized = s.text.replace(/[\r\n]+/g, ' ').trim();
    const clauses = normalized
      .split(/[。．]+/)
      .map((c) => c.replace(/\.+$/g, '').trim())
      .filter(Boolean);
    for (const clause of clauses) {
      lines.push(`${dateTag}${epTag}${srcTag}${kindTag} ${clause}${aliasSuffix} ${epTag}`);
    }
  }

  const tagSet = new Set();
  for (const s of safeSentences) {
    if (s.kind) tagSet.add(s.kind);
  }
  for (const a of safeAliases) {
    tagSet.add(a);
  }

  return {
    episodeId,
    threadId,
    messageId,
    projectId: episode.projectId || null,
    date,
    title: deriveEpisodeTitle(episode, safeSentences),
    tags: Array.from(tagSet),
    aliases: safeAliases,
    safeSentences,
    blockedCount,
    lines,
    text: lines.join('\n'),
  };
}

/**
 * 3. エピソード群を本家 Babelea（hook ingest --wal）へ投入し、
 *    L0/L1/L2 階層参照用のメタインデックス（episodes-meta.json）を更新する。
 */
export function ingestEpisodes(storeDir, episodes, options = {}) {
  const {
    babeleaBin = DEFAULT_BABELEA_BIN,
    syncMemRepo = false,
    autoCompact = null,
    session = null,
  } = options;

  const paths = initIsolatedStore(storeDir, { babeleaBin });
  const meta = loadEpisodesMeta(paths.episodesMetaPath);
  const byId = new Map(meta.episodes.map((ep) => [ep.id, ep]));

  const list = Array.isArray(episodes) ? episodes : [];
  let ingestedEpisodes = 0;
  let ingestedLines = 0;
  let blockedInjections = 0;
  let skippedEpisodes = 0;
  let memRepoSynced = 0;

  for (const ep of list) {
    const formatted = formatEpisodeForBabelea(ep);
    blockedInjections += formatted.blockedCount;

    if (formatted.lines.length === 0) {
      skippedEpisodes++;
      continue;
    }

    // バッチ化: 1エピソード内の複数行をチャンク（最大6000文字）に束ねて
    // 1回の `babelea hook ingest` 呼び出しで投入し、プロセス起動オーバーヘッドを大幅削減する。
    const chunks = [];
    let currentChunk = '';
    for (const line of formatted.lines) {
      const piece = line.endsWith('。') ? line : `${line}。`;
      if (currentChunk && currentChunk.length + piece.length + 1 > 6000) {
        chunks.push(currentChunk);
        currentChunk = piece;
      } else {
        currentChunk = currentChunk ? `${currentChunk}\n${piece}` : piece;
      }
    }
    if (currentChunk) chunks.push(currentChunk);

    for (const chunk of chunks) {
      const args = [
        'hook',
        'ingest',
        paths.bpackPath,
        chunk,
        '--wal',
        paths.bwalPath,
        '--tombstone',
        paths.btombPath,
      ];
      if (session || formatted.episodeId) {
        args.push('--session', String(session || formatted.episodeId));
      }
      if (Number.isInteger(autoCompact) && autoCompact > 0) {
        args.push('--auto-compact', String(autoCompact));
      }
      execFileSync(babeleaBin, args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    }
    ingestedLines += formatted.lines.length;

    if (syncMemRepo) {
      try {
        const memArgs = ['mem-ingest', paths.memRepoDir, formatted.text];
        if (formatted.date) {
          memArgs.push('--today', formatted.date);
        }
        memArgs.push('--subject', formatted.episodeId);
        execFileSync(babeleaBin, memArgs, {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        memRepoSynced++;
      } catch {
        // mem-ingest が利用不可・失敗しても主系（WAL/bpack）の投入は維持する
      }
    }

    const defaultFullContext = formatted.safeSentences
      .map((s) => (s.speaker ? `${s.speaker}: ${s.text}` : s.text))
      .join('\n');

    const record = {
      id: formatted.episodeId,
      title: formatted.title,
      threadId: formatted.threadId,
      messageId: formatted.messageId,
      projectId: formatted.projectId,
      date: formatted.date,
      tags: formatted.tags,
      aliases: formatted.aliases,
      selectedSentences: formatted.safeSentences,
      signals: ep.signals || {},
      rawChars: typeof ep.rawChars === 'number' ? ep.rawChars : defaultFullContext.length,
      fullContext:
        typeof ep.fullContext === 'string' && ep.fullContext.trim()
          ? ep.fullContext
          : typeof ep.rawText === 'string' && ep.rawText.trim()
            ? ep.rawText
            : defaultFullContext,
      ingestedAt: new Date().toISOString(),
    };

    byId.set(record.id, record);
    ingestedEpisodes++;
  }

  meta.episodes = Array.from(byId.values());
  saveEpisodesMeta(paths.episodesMetaPath, meta);

  return {
    storeDir: paths.storeDir,
    ingestedEpisodes,
    ingestedLines,
    blockedInjections,
    skippedEpisodes,
    memRepoSynced,
    totalEpisodesInMeta: meta.episodes.length,
  };
}

function matchEpisodesFromPack(packText, metaEpisodes) {
  const byId = new Map(metaEpisodes.map((ep) => [ep.id, ep]));
  const matched = [];
  const seen = new Set();

  // 1. [ep:<id>] タグで厳密マッチ（順序保持）
  for (const m of packText.matchAll(/\[ep:([^\]]+)\]/g)) {
    const id = m[1].trim();
    if (seen.has(id)) continue;
    const ep = byId.get(id);
    if (ep) {
      seen.add(id);
      matched.push(ep);
    }
  }

  // 2. フォールバック: [src:threadId/messageId] でマッチ
  if (matched.length === 0) {
    for (const m of packText.matchAll(/\[src:([^/\]]+)\/([^\]]+)\]/g)) {
      const [, tid, mid] = m;
      const ep = metaEpisodes.find((e) => e.threadId === tid && e.messageId === mid);
      if (ep && !seen.has(ep.id)) {
        seen.add(ep.id);
        matched.push(ep);
      }
    }
  }

  // 3. フォールバック: 原文スパン（句点・ドット区切り節含む）の部分一致
  if (matched.length === 0) {
    for (const ep of metaEpisodes) {
      if (seen.has(ep.id)) continue;
      const hit = (ep.selectedSentences || []).some((s) => {
        const parts = String(s.text || '')
          .split(/[。．.\n]+/)
          .map((p) => p.trim())
          .filter((p) => p.length >= 6);
        return parts.some((p) => packText.includes(p));
      });
      if (hit) {
        seen.add(ep.id);
        matched.push(ep);
      }
    }
  }

  return matched;
}

/**
 * 4. 本家 Babelea の hook prefetch を実行し、L0 / L1 / L2 の階層構造で結果を返す。
 *    該当なし時は 0トークン・空結果（passthrough: true）を返す。
 */
export function searchLayered(storeDir, query, options = {}) {
  const {
    budget = 500,
    level = 'L1',
    babeleaBin = DEFAULT_BABELEA_BIN,
    session = null,
  } = options;

  const normalizedLevel = ['L0', 'L1', 'L2'].includes(level) ? level : 'L1';
  const normalizedQuery = typeof query === 'string' ? query.trim() : '';

  if (!normalizedQuery) {
    return {
      level: normalizedLevel,
      query: normalizedQuery,
      budget,
      hit: false,
      passthrough: true,
      estimatedTokens: 0,
      pack: '',
      items: [],
    };
  }

  const paths = getStorePaths(storeDir);
  if (!existsSync(paths.bpackPath)) {
    return {
      level: normalizedLevel,
      query: normalizedQuery,
      budget,
      hit: false,
      passthrough: true,
      estimatedTokens: 0,
      pack: '',
      items: [],
    };
  }

  const args = [
    'hook',
    'prefetch',
    paths.bpackPath,
    normalizedQuery,
    '--wal',
    paths.bwalPath,
    '--tombstone',
    paths.btombPath,
    '--budget',
    String(budget),
  ];
  if (session) {
    args.push('--session', String(session));
  }

  const rawOut = execFileSync(babeleaBin, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const packText = String(rawOut || '').trim();

  // 該当なし時は 0トークン・パススルー
  if (!packText) {
    return {
      level: normalizedLevel,
      query: normalizedQuery,
      budget,
      hit: false,
      passthrough: true,
      estimatedTokens: 0,
      pack: '',
      items: [],
    };
  }

  const meta = loadEpisodesMeta(paths.episodesMetaPath);
  const matchedEpisodes = matchEpisodesFromPack(packText, meta.episodes);

  if (normalizedLevel === 'L0') {
    const items = matchedEpisodes.map((ep) => ({
      id: ep.id,
      title: ep.title,
      tags: ep.tags,
      date: ep.date,
      source: {
        threadId: ep.threadId,
        messageId: ep.messageId,
      },
    }));
    const l0Text = items.map((it) => `${it.date} ${it.title} [${it.tags.join(',')}]`).join('\n');
    return {
      level: 'L0',
      query: normalizedQuery,
      budget,
      hit: true,
      passthrough: false,
      estimatedTokens: estimateTokens(l0Text),
      items,
    };
  }

  if (normalizedLevel === 'L1') {
    const items = matchedEpisodes.map((ep) => ({
      id: ep.id,
      title: ep.title,
      date: ep.date,
      source: {
        threadId: ep.threadId,
        messageId: ep.messageId,
      },
      aliases: ep.aliases,
      anchors: (ep.selectedSentences || []).map((s) => ({
        id: s.id,
        kind: s.kind,
        status: s.status,
        text: s.text,
      })),
    }));
    return {
      level: 'L1',
      query: normalizedQuery,
      budget,
      hit: true,
      passthrough: false,
      estimatedTokens: estimateTokens(packText),
      pack: packText,
      items,
    };
  }

  // L2: L1 に加えて元エピソードの全文コンテキスト参照情報
  const items = matchedEpisodes.map((ep) => ({
    id: ep.id,
    title: ep.title,
    date: ep.date,
    source: {
      threadId: ep.threadId,
      messageId: ep.messageId,
      projectId: ep.projectId || null,
    },
    tags: ep.tags,
    aliases: ep.aliases,
    anchors: (ep.selectedSentences || []).map((s) => ({
      id: s.id,
      speaker: s.speaker || null,
      kind: s.kind,
      status: s.status,
      text: s.text,
    })),
    fullContext: ep.fullContext,
    signals: ep.signals || {},
    rawChars: ep.rawChars,
  }));

  return {
    level: 'L2',
    query: normalizedQuery,
    budget,
    hit: true,
    passthrough: false,
    estimatedTokens: estimateTokens(packText),
    pack: packText,
    items,
  };
}

/**
 * 5. 隔離ストア内の整理済みエピソードを `babelea export` でゼロコピー `.bpack` へコンパイルする。
 *    睡眠整理バッチの最後に呼ぶことで、WALの肥大化を防ぎ `babelea prefetch` / `babelea tune` を
 *    完全な `.bpack` インデックス上でサブミリ秒動作させる。
 */
export function compileStoreToBpack(storeDir, options = {}) {
  const { babeleaBin = DEFAULT_BABELEA_BIN, packName = 'sleep' } = options;
  const paths = getStorePaths(storeDir);
  const meta = loadEpisodesMeta(paths.episodesMetaPath);

  const lines = [];
  for (const ep of meta.episodes) {
    const formatted = formatEpisodeForBabelea(ep);
    for (const line of formatted.lines) {
      lines.push(line.endsWith('。') ? line : `${line}。`);
    }
  }
  if (lines.length === 0) {
    return { compiled: false, reason: 'no_lines', lines: 0, bpackPath: paths.bpackPath };
  }

  const corpusPath = join(paths.storeDir, 'sleep-corpus.txt');
  writeFileSync(corpusPath, lines.join('\n') + '\n', { mode: 0o600 });

  const stdout = execFileSync(
    babeleaBin,
    ['export', corpusPath, paths.bpackPath, '--pack', packName],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );

  // コンパイル完了後、WAL をリセットして重複読み出しを防ぐ
  if (existsSync(paths.bwalPath)) {
    writeFileSync(paths.bwalPath, '', { mode: 0o600 });
  }

  return {
    compiled: true,
    lines: lines.length,
    corpusPath,
    bpackPath: paths.bpackPath,
    stdout: String(stdout || '').trim(),
  };
}

/**
 * 6. 本家 `babelea tune` を呼び出すラッパー。
 */
export function runBabeleaTune(storeDir, qaJsonlPath, outJsonPath, options = {}) {
  const {
    babeleaBin = DEFAULT_BABELEA_BIN,
    budget = 256,
    rounds = 3,
  } = options;

  const paths = getStorePaths(storeDir);
  if (!existsSync(paths.bpackPath)) {
    throw new Error(`memory.bpack not found in ${paths.storeDir}`);
  }
  if (!qaJsonlPath || !existsSync(qaJsonlPath)) {
    throw new Error(`QA JSONL file not found: ${qaJsonlPath}`);
  }

  const targetOut = outJsonPath || join(paths.storeDir, 'tuning-profile.json');
  const args = [
    'tune',
    paths.bpackPath,
    '--queries',
    resolve(qaJsonlPath),
    '--budget',
    String(budget),
    '--rounds',
    String(rounds),
    '-o',
    resolve(targetOut),
  ];

  const stdout = execFileSync(babeleaBin, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let profile = null;
  if (existsSync(targetOut)) {
    try {
      profile = JSON.parse(readFileSync(targetOut, 'utf8'));
    } catch {
      profile = null;
    }
  }

  return {
    ok: true,
    storeDir: paths.storeDir,
    qaJsonlPath: resolve(qaJsonlPath),
    outJsonPath: resolve(targetOut),
    stdout: String(stdout || '').trim(),
    profile,
  };
}

/**
 * 6. 本家 `babelea mem-decay` を呼び出すラッパー（mem_repo が存在する場合）。
 */
export function runBabeleaDecay(storeDir, today, options = {}) {
  const { babeleaBin = DEFAULT_BABELEA_BIN } = options;
  const paths = getStorePaths(storeDir);

  const indexJsonPath = join(paths.memRepoDir, 'index.json');
  if (!existsSync(paths.memRepoDir) || !existsSync(indexJsonPath)) {
    return {
      skipped: true,
      reason: 'mem_repo_not_initialized',
      memRepoDir: paths.memRepoDir,
      stdout: '',
    };
  }

  const args = ['mem-decay', paths.memRepoDir];
  if (today) {
    args.push('--today', String(today).slice(0, 10));
  }

  const stdout = execFileSync(babeleaBin, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  return {
    skipped: false,
    ok: true,
    today: today ? String(today).slice(0, 10) : null,
    memRepoDir: paths.memRepoDir,
    stdout: String(stdout || '').trim(),
  };
}
