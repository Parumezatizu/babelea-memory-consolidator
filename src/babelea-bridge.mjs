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
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { writeJsonAtomic } from './store-lock.mjs';
import {
  expandQueryTerms,
  extractLexicalAliasPairs,
  formatAliasPairsForBfacts,
} from './lexical-expander.mjs';
import { resolveCrossThreadSupersedes } from './supersede-resolver.mjs';
import { searchHistory } from './vendor/t3-history.mjs';

export const DEFAULT_BABELEA_BIN =
  process.env.BABELEA_BIN || join(homedir(), '.local', 'share', 'babelea', 'bin', 'babelea');
export const DEFAULT_MANUAL_SEARCH_BIN =
  process.env.BABELEA_MANUAL_SEARCH_BIN || join(homedir(), '.local', 'share', 'babelea', 'bin', 'babelea-memory-search');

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
    tuningProfilePath: join(resolved, 'tuning-profile.json'),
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
  writeJsonAtomic(episodesMetaPath, meta, { mode: 0o600 });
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
  const preferred =
    safeSentences.find((s) => {
      const t = String(s.text || '').trim();
      if (!t || /^#{1,6}\s+/.test(t) || /^\|.*\|$/.test(t)) return false;
      return ['decision', 'config_change', 'solution', 'constraint', 'problem'].includes(s.kind);
    }) ||
    safeSentences.find((s) => {
      const t = String(s.text || '').trim();
      return t && !/^#{1,6}\s+/.test(t) && !/^\|.*\|$/.test(t);
    }) ||
    safeSentences[0];
  const first = preferred?.text || '';
  const flat = first.replace(/\s+/g, ' ').trim();
  if (!flat) return episode.id || 'episode';
  return flat.length > 60 ? `${flat.slice(0, 60)}…` : flat;
}

/**
 * 本家 Babelea の prefetch 出力（packText）から、エピソードIDごとのヒット原文を抽出する。
 */
function extractMatchedSnippetsByEpisode(packText) {
  const byEp = new Map();
  if (!packText) return byEp;

  const segments = String(packText)
    .split(/[。\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const seg of segments) {
    const epMatch = seg.match(/\[ep:([^\]]+)\]/);
    if (!epMatch) continue;
    const epId = epMatch[1].trim();
    // メタタグ [date][ep:...][src:...][kind:status] や末尾の [ep:...] を取り除き、純粋な原文だけを残す
    const clean = seg
      .replace(/\[[^\]]+\]/g, ' ')
      .replace(/\(aliases:[^)]*\)/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!clean || clean.length < 4 || /^\|.*\|$/.test(clean)) continue;
    if (!byEp.has(epId)) byEp.set(epId, []);
    const list = byEp.get(epId);
    if (!list.includes(clean)) list.push(clean);
  }
  return byEp;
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
    skipWalIngest = false,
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

    if (!skipWalIngest) {
      // 0 byte の破損 .btomb があれば削除（invalid .btomb header 防止）
      try {
        if (existsSync(paths.btombPath) && statSync(paths.btombPath).size === 0) {
          rmSync(paths.btombPath, { force: true });
        }
      } catch {
        // ignore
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

function isActiveSentence(s) {
  if (!s || typeof s !== 'object') return false;
  if (s.suspectedInjection === true) return false;
  if (s.lifecycle === 'superseded') return false;
  if (s.status === 'retracted') return false;
  return true;
}

function getEpisodeAllAliases(ep) {
  const raw = [];
  if (Array.isArray(ep?.aliases)) raw.push(...ep.aliases);
  if (Array.isArray(ep?.lexAliases)) raw.push(...ep.lexAliases);
  if (Array.isArray(ep?.llmAliases)) raw.push(...ep.llmAliases);
  return sanitizeAliases(raw);
}

function resolveMatchesFromPack(packText, metaEpisodes) {
  const byId = new Map(metaEpisodes.map((ep) => [ep.id, ep]));
  const matched = [];
  const seen = new Set();
  const snippetsByEp = new Map();

  const addMatch = (ep, snippetText) => {
    if (!ep) return;
    if (!seen.has(ep.id)) {
      seen.add(ep.id);
      matched.push(ep);
    }
    const clean = String(snippetText || '').trim();
    if (clean.length >= 4) {
      if (!snippetsByEp.has(ep.id)) snippetsByEp.set(ep.id, []);
      const arr = snippetsByEp.get(ep.id);
      if (!arr.includes(clean)) arr.push(clean);
    }
  };

  // 1. [ep:<id>] タグ付き（WAL由来）をランキング順で厳密マッチ
  const rawSegments = String(packText || '')
    .split(/[。\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  let foundTagged = false;
  for (const seg of rawSegments) {
    const epMatch = seg.match(/\[ep:([^\]]+)\]/);
    if (!epMatch) continue;
    const ep = byId.get(epMatch[1].trim());
    if (!ep) continue;
    foundTagged = true;
    const clean = seg
      .replace(/\[[^\]]+\]/g, ' ')
      .replace(/\(aliases:[^)]*\)/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    addMatch(ep, clean);
  }
  if (foundTagged) {
    return { matchedEpisodes: matched, snippetsByEp };
  }

  // 2. [src:threadId/messageId] フォールバック
  for (const m of packText.matchAll(/\[src:([^/\]]+)\/([^\]]+)\]/g)) {
    const [, tid, mid] = m;
    const ep = metaEpisodes.find((e) => e.threadId === tid && e.messageId === mid);
    if (ep) addMatch(ep, '');
  }
  if (matched.length > 0) {
    return { matchedEpisodes: matched, snippetsByEp };
  }

  // 3. .bfacts 由来（[ep:...] なし）: packText の各文（本家 Babelea のランキング順）ごとに
  //    最も長く一致する active 原文を持つエピソードを1対1で逆引きする（短い共通語誤爆を防止）
  const epIndex = metaEpisodes.map((ep) => ({
    ep,
    sentences: (ep.selectedSentences || [])
      .filter((s) => isActiveSentence(s))
      .map((s) => String(s.text || '').trim())
      .filter((t) => t.length >= 4),
  }));

  for (const seg of rawSegments) {
    const cleanSeg = seg
      .replace(/^(?:\[[^\]]*\]\s*)+/, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (cleanSeg.length < 6) continue;

    let bestEp = null;
    let bestSent = null;
    let bestScore = 0;

    for (const entry of epIndex) {
      for (const sent of entry.sentences) {
        const flatSent = sent.replace(/\s+/g, ' ').trim();
        let score = 0;
        if (flatSent === cleanSeg) {
          score = flatSent.length * 3;
        } else if (cleanSeg.length >= 10 && flatSent.includes(cleanSeg)) {
          score = cleanSeg.length * 2;
        } else if (flatSent.length >= 10 && cleanSeg.includes(flatSent)) {
          score = flatSent.length * 2;
        } else if (cleanSeg.length >= 16) {
          // 句点やピリオドで切られた先頭16文字以上のスパン一致
          const head = cleanSeg.slice(0, Math.min(24, cleanSeg.length));
          if (flatSent.includes(head)) score = head.length;
        }
        if (score > bestScore) {
          bestScore = score;
          bestEp = entry.ep;
          bestSent = flatSent;
        }
      }
    }

    if (bestEp && bestScore >= 10) {
      addMatch(bestEp, bestSent || cleanSeg);
    }
  }

  return { matchedEpisodes: matched, snippetsByEp };
}

function extractSupersededHistory(ep, metaEpisodes) {
  const refIndex = new Map();
  for (const e of metaEpisodes) {
    const sents = Array.isArray(e.selectedSentences) ? e.selectedSentences : [];
    for (let i = 0; i < sents.length; i++) {
      const s = sents[i];
      if (!s || typeof s !== 'object') continue;
      const sid = s.id ? String(s.id) : `S${i + 1}`;
      refIndex.set(`${e.id}:${sid}`, { ep: e, sentence: s });
    }
  }

  const history = [];
  const visited = new Set();
  const queue = [];

  for (const s of ep.selectedSentences || []) {
    if (s && Array.isArray(s.supersedes)) {
      for (const ref of s.supersedes) {
        if (!visited.has(ref)) {
          visited.add(ref);
          queue.push(ref);
        }
      }
    }
  }

  while (queue.length > 0) {
    const ref = queue.shift();
    const found = refIndex.get(ref);
    if (!found) continue;
    history.push({
      date: found.ep.date || '',
      text: String(found.sentence.text || '').trim(),
      threadId: found.ep.threadId || '',
      episodeId: found.ep.id || '',
      ref,
    });
    if (Array.isArray(found.sentence.supersedes)) {
      for (const prevRef of found.sentence.supersedes) {
        if (!visited.has(prevRef)) {
          visited.add(prevRef);
          queue.push(prevRef);
        }
      }
    }
  }

  return history;
}

/**
 * 本家 Babelea の prefetch が 0件（パススルー）を返した際のフォールバック検索。
 * - 整理済みインデックス（episodes-meta.json）の安全な原文（selectedSentences）と aliases のみを対象とする
 *   （fullContext は検索対象にしないため、隔離済みの偽指示が漏れることはない）
 * - ドット入り識別子（Qwen2.5 等）や複合語クエリ（gemini-web-bridge ツール承認 等）を取りこぼさない
 */
function tokenizeFallbackQuery(query) {
  const raw = String(query || '').trim();
  if (!raw) return [];
  const parts = raw
    .split(/[\s、。,，/／()（）\[\]「」『』:：;；]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
  const seen = new Set();
  const out = [];
  for (const p of parts) {
    const key = p.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(p);
    }
  }
  return out;
}

function clipSnippet(text, maxLen = 140) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  if (flat.length <= maxLen) return flat;
  return `${flat.slice(0, maxLen)}…`;
}

function matchesTerm(lowerText, lowerTerm) {
  // 英数字のみの短い語（例: RAM, 1.5B）は前後が英字とくっつく誤爆（VRAM等）を防ぐ
  if (/^[a-z0-9._-]+$/i.test(lowerTerm)) {
    const escaped = lowerTerm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, 'i');
    return re.test(lowerText);
  }
  return lowerText.includes(lowerTerm);
}

function computeFreshnessDecay(ep, nowMs) {
  const rawDate = ep?.date || ep?.updatedAt || ep?.ingestedAt || '';
  const parsed = rawDate ? Date.parse(rawDate) : NaN;
  const ageDays = Number.isFinite(parsed) ? Math.max(0, (nowMs - parsed) / 86400000) : 0;
  const hasConstraint = (ep?.selectedSentences || []).some(
    (s) => isActiveSentence(s) && s.kind === 'constraint',
  );
  return hasConstraint ? 1 / (1 + 0.005 * ageDays) : 1 / (1 + 0.015 * ageDays);
}

function fallbackSearchMetaEpisodes(metaEpisodes, query, budget) {
  const originalTerms = tokenizeFallbackQuery(query);
  const expandedTerms = expandQueryTerms(query, { maxExtra: 6 }).filter(
    (t) => String(t || '').trim().length >= 2,
  );
  const terms = expandedTerms.length > 0 ? expandedTerms : originalTerms;
  if (terms.length === 0 || !Array.isArray(metaEpisodes) || metaEpisodes.length === 0) {
    return { matchedEpisodes: [], snippetsByEp: new Map(), packText: '' };
  }

  const lowerOriginal = new Set(originalTerms.map((t) => t.toLowerCase()));
  const lowerTerms = Array.from(new Set(terms.map((t) => t.toLowerCase())));
  const nowMs = Date.now();
  const scored = [];

  for (const ep of metaEpisodes) {
    const sentences = (ep.selectedSentences || []).filter((s) => {
      if (!isActiveSentence(s)) return false;
      const txt = String(s.text || '').trim();
      return txt && !/^#{1,6}\s+/.test(txt) && !/^\|[\s:|-]+\|$/.test(txt);
    });
    if (sentences.length === 0) continue;
    const allAliases = getEpisodeAllAliases(ep);
    const aliasesText = allAliases.join(' ').toLowerCase();

    const epMatchedTerms = new Set();
    const epMatchedOriginal = new Set();
    const sentenceHits = [];

    for (const s of sentences) {
      const text = String(s.text || '').trim();
      const lower = text.toLowerCase();
      let hitCount = 0;
      for (const lt of lowerTerms) {
        if (matchesTerm(lower, lt)) {
          hitCount++;
          epMatchedTerms.add(lt);
          if (lowerOriginal.has(lt)) epMatchedOriginal.add(lt);
        }
      }
      if (hitCount > 0) {
        sentenceHits.push({ sentence: s, text, hitCount });
      }
    }

    for (const lt of lowerTerms) {
      if (matchesTerm(aliasesText, lt)) {
        epMatchedTerms.add(lt);
        if (lowerOriginal.has(lt)) epMatchedOriginal.add(lt);
      }
    }

    if (epMatchedTerms.size === 0) continue;

    // 元の複数語クエリで1語しか一致しない場合、短すぎる汎用語（2文字以下）だけでの誤爆を防ぐ
    if (originalTerms.length >= 2 && epMatchedOriginal.size === 1 && epMatchedTerms.size === 1) {
      const onlyTerm = Array.from(epMatchedOriginal)[0];
      if (onlyTerm.length < 3) continue;
    }

    sentenceHits.sort((a, b) => b.hitCount - a.hitCount);
    const maxSingleSentenceHits = sentenceHits[0]?.hitCount || 0;
    const baseScore = epMatchedTerms.size * 10 + maxSingleSentenceHits * 5 + Math.min(sentenceHits.length, 5);
    const decay = computeFreshnessDecay(ep, nowMs);
    const score = baseScore * decay;

    scored.push({
      ep,
      score,
      matchedCount: epMatchedTerms.size,
      sentenceHits,
    });
  }

  if (scored.length === 0) {
    return { matchedEpisodes: [], snippetsByEp: new Map(), packText: '' };
  }

  scored.sort((a, b) => b.score - a.score || String(b.ep.date || '').localeCompare(String(a.ep.date || '')));
  const top = scored.slice(0, 5);

  const matchedEpisodes = top.map((t) => t.ep);
  const snippetsByEp = new Map();
  const packParts = [];
  let usedTokens = 0;

  for (const item of top) {
    const ep = item.ep;
    const hits = item.sentenceHits.slice(0, 3).map((h) => h.text);
    if (hits.length > 0) {
      snippetsByEp.set(ep.id, hits);
    }
    for (const h of item.sentenceHits.slice(0, 2)) {
      const kindTag = h.sentence.kind
        ? `[${h.sentence.kind}${h.sentence.status ? `:${h.sentence.status}` : ''}]`
        : '';
      const line = `[${ep.date || ''}][ep:${ep.id}]${kindTag} ${h.text}`;
      const tok = estimateTokens(line);
      if (packParts.length > 0 && usedTokens + tok > budget) break;
      packParts.push(line);
      usedTokens += tok;
    }
  }

  return {
    matchedEpisodes,
    snippetsByEp,
    packText: packParts.join('\n'),
  };
}

/**
 * 4. 本家 Babelea の hook prefetch を実行し、L0 / L1 / L2 の階層構造で結果を返す。
 *    本家 Babelea が空振りしたときのみ整理済みインデックスへ安全フォールバックし、
 *    それでも該当なし時は 0トークン・空結果（passthrough: true）を返す。
 */
function parseQueryPackOutput(raw) {
  const text = String(raw || '');
  const marker = 'pack text:';
  const idx = text.indexOf(marker);
  if (idx < 0) return '';
  return text.slice(idx + marker.length).trim();
}

function fileIsEmptyOrMissing(filePath) {
  if (!existsSync(filePath)) return true;
  try {
    return statSync(filePath).size === 0;
  } catch {
    return true;
  }
}

export function searchLayered(storeDir, query, options = {}) {
  const {
    budget = 500,
    level = 'L1',
    babeleaBin = DEFAULT_BABELEA_BIN,
    session = null,
    includeHistory = false,
  } = options;

  const normalizedLevel = ['L0', 'L1', 'L2'].includes(level) ? level : 'L1';
  const normalizedQuery = typeof query === 'string' ? query.trim() : '';
  const withHistory = normalizedLevel === 'L2' || includeHistory === true;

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

  const meta = loadEpisodesMeta(paths.episodesMetaPath);
  let packText = '';
  let searchEngine = 'babelea';
  let usedQueryPack = false;

  const walEmpty = fileIsEmptyOrMissing(paths.bwalPath);
  if (existsSync(paths.tuningProfilePath) && walEmpty) {
    try {
      const qpArgs = [
        'query-pack',
        paths.bpackPath,
        normalizedQuery,
        '--budget',
        String(budget),
        '--profile',
        paths.tuningProfilePath,
        '--show-pack',
      ];
      const rawQp = execFileSync(babeleaBin, qpArgs, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      packText = parseQueryPackOutput(rawQp);
      usedQueryPack = true;
      searchEngine = 'babelea-profile';
    } catch {
      usedQueryPack = false;
      packText = '';
    }
  }

  if (!usedQueryPack) {
    const args = [
      'hook',
      'prefetch',
      paths.bpackPath,
      normalizedQuery,
      '--wal',
      paths.bwalPath,
      '--budget',
      String(budget),
    ];
    if (!fileIsEmptyOrMissing(paths.btombPath)) {
      args.push('--tombstone', paths.btombPath);
    }
    if (session) {
      args.push('--session', String(session));
    }

    try {
      const rawOut = execFileSync(babeleaBin, args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      packText = String(rawOut || '').trim();
      searchEngine = 'babelea';
    } catch {
      packText = '';
    }
  }

  let matchedEpisodes = [];
  let snippetsByEp = new Map();

  if (packText) {
    const resolved = resolveMatchesFromPack(packText, meta.episodes);
    matchedEpisodes = resolved.matchedEpisodes;
    snippetsByEp = resolved.snippetsByEp;
  } else {
    // 本家 Babelea が空振りした場合は、整理済み安全インデックスからフォールバック検索
    const fb = fallbackSearchMetaEpisodes(meta.episodes, normalizedQuery, budget);
    if (fb.matchedEpisodes.length > 0) {
      matchedEpisodes = fb.matchedEpisodes;
      snippetsByEp = fb.snippetsByEp;
      packText = fb.packText;
      searchEngine = 'meta-fallback';
    }
  }

  // それでも該当なし時は 0トークン・パススルー
  if (!packText && matchedEpisodes.length === 0) {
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

  if (normalizedLevel === 'L0') {
    const items = matchedEpisodes.slice(0, 5).map((ep) => {
      const matched = (snippetsByEp.get(ep.id) || []).slice(0, 2).map((s) => clipSnippet(s, 140));
      const base = {
        id: ep.id,
        date: ep.date,
        snippet: matched[0] || clipSnippet(ep.title, 140),
        matched,
        title: clipSnippet(ep.title, 100),
        tags: ep.tags,
        source: {
          threadId: ep.threadId,
          messageId: ep.messageId,
        },
      };
      if (withHistory) {
        base.supersededHistory = extractSupersededHistory(ep, meta.episodes);
      }
      return base;
    });
    const l0Text = items
      .map((it) => `${it.date} ${it.snippet} [${it.tags.join(',')}]`)
      .join('\n');
    return {
      level: 'L0',
      query: normalizedQuery,
      budget,
      hit: true,
      passthrough: false,
      searchEngine,
      estimatedTokens: estimateTokens(l0Text),
      items,
    };
  }

  if (normalizedLevel === 'L1') {
    const items = matchedEpisodes.slice(0, 3).map((ep) => {
      const matched = snippetsByEp.get(ep.id) || [];
      const allAnchors = (ep.selectedSentences || []).filter((s) => isActiveSentence(s));
      // ヒットした原文を最優先し、残りは最大5件までにスリム化（見出し単体は除外）
      const prioritized = [];
      const seenIds = new Set();
      for (const s of allAnchors) {
        const txt = String(s.text || '').trim();
        if (!txt || /^#{1,6}\s+/.test(txt)) continue;
        const isHit = matched.some((m) => txt.includes(m) || m.includes(txt));
        if (isHit && !seenIds.has(s.id)) {
          seenIds.add(s.id);
          prioritized.push(s);
        }
      }
      for (const s of allAnchors) {
        if (prioritized.length >= 5) break;
        const txt = String(s.text || '').trim();
        if (!txt || /^#{1,6}\s+/.test(txt) || /^\|.*\|$/.test(txt)) continue;
        if (!seenIds.has(s.id)) {
          seenIds.add(s.id);
          prioritized.push(s);
        }
      }
      const item = {
        id: ep.id,
        date: ep.date,
        snippet: matched[0] || ep.title,
        title: ep.title,
        source: {
          threadId: ep.threadId,
          messageId: ep.messageId,
        },
        aliases: ep.aliases,
        anchors: prioritized.map((s) => ({
          id: s.id,
          kind: s.kind,
          status: s.status,
          text: s.text,
        })),
      };
      if (withHistory) {
        item.supersededHistory = extractSupersededHistory(ep, meta.episodes);
      }
      return item;
    });
    return {
      level: 'L1',
      query: normalizedQuery,
      budget,
      hit: true,
      passthrough: false,
      searchEngine,
      estimatedTokens: estimateTokens(packText),
      pack: packText,
      items,
    };
  }

  // L2: L1 に加えて元エピソードの全文コンテキスト参照情報と supersede 履歴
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
    anchors: (ep.selectedSentences || [])
      .filter((s) => isActiveSentence(s))
      .map((s) => ({
        id: s.id,
        speaker: s.speaker || null,
        kind: s.kind,
        status: s.status,
        text: s.text,
      })),
    supersededHistory: extractSupersededHistory(ep, meta.episodes),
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
    searchEngine,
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
function escapeTsvField(str) {
  return String(str ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\t/g, '\\t')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
}

function stripLeadingMetaTags(text) {
  return String(text || '')
    .replace(/^(?:\[[^\]]*\]\s*)+/, '')
    .replace(/\s*\[ep:[^\]]+\]\s*$/g, '')
    .replace(/\s*\(aliases:[^)]*\)\s*/g, ' ')
    .trim();
}

function buildBfactsAliasPairs(cleanStatement, ep) {
  const pairs = [...extractLexicalAliasPairs(cleanStatement, { maxPairs: 16 })];
  const extraAliases = getEpisodeAllAliases(ep);
  if (extraAliases.length > 0) {
    const fallbackSurface = cleanStatement.split(/[\s、。,.]+/).find((w) => w.length >= 2) || ep.id || 'fact';
    for (const alias of extraAliases) {
      const matchedPair = pairs.find((p) => p.alias.toLowerCase() === alias.toLowerCase());
      if (!matchedPair) {
        pairs.push({ surface: fallbackSurface, alias });
      }
    }
  }
  return pairs;
}

export function compileStoreToBpack(storeDir, options = {}) {
  const { babeleaBin = DEFAULT_BABELEA_BIN, packName = 'sleep' } = options;
  const paths = getStorePaths(storeDir);
  const meta = loadEpisodesMeta(paths.episodesMetaPath);

  // 1. クロススレッド矛盾解消を実行し、lifecycle/supersededBy/supersedes/slotKey を保存
  const resolved = resolveCrossThreadSupersedes(meta.episodes);
  meta.episodes = resolved.episodes;
  meta.slotLedger = resolved.slotLedger;
  saveEpisodesMeta(paths.episodesMetaPath, meta);

  // 2. .bfacts TSV 6列を生成（superseded / retracted / suspectedInjection は除外）
  const tsvLines = [];
  for (const ep of meta.episodes) {
    const episodeId = String(ep.id || `${ep.threadId || 'unknown'}#${ep.messageId || 'unknown'}`).trim();
    const sentences = Array.isArray(ep.selectedSentences) ? ep.selectedSentences : [];
    for (const s of sentences) {
      if (!isActiveSentence(s)) continue;
      const rawText = typeof s === 'string' ? s : String(s.text || '');
      const cleanStatement = stripLeadingMetaTags(rawText);
      if (!cleanStatement) continue;
      const aliasPairs = buildBfactsAliasPairs(cleanStatement, ep);
      const aliasesCol = formatAliasPairsForBfacts(aliasPairs);
      const row = [
        packName,
        escapeTsvField(episodeId),
        '0',
        '0',
        escapeTsvField(cleanStatement),
        escapeTsvField(aliasesCol),
      ].join('\t');
      tsvLines.push(row);
    }
  }

  if (tsvLines.length === 0) {
    return {
      compiled: false,
      reason: 'no_lines',
      lines: 0,
      bpackPath: paths.bpackPath,
      supersededCount: resolved.supersededCount,
      activeSlotsCount: resolved.activeSlotsCount,
    };
  }

  const corpusPath = join(paths.storeDir, 'sleep-corpus.bfacts');
  writeFileSync(corpusPath, tsvLines.join('\n') + '\n', { mode: 0o600 });

  const stdout = execFileSync(
    babeleaBin,
    ['export', corpusPath, paths.bpackPath, '--pack', packName],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );

  // コンパイル完了後、WAL を空リセットし古い tombstone は削除して dense_id ビットセット不整合と 0-byte header エラーを防ぐ
  writeFileSync(paths.bwalPath, '', { mode: 0o600 });
  rmSync(paths.btombPath, { force: true });

  return {
    compiled: true,
    lines: tsvLines.length,
    corpusPath,
    bpackPath: paths.bpackPath,
    supersededCount: resolved.supersededCount,
    activeSlotsCount: resolved.activeSlotsCount,
    stdout: String(stdout || '').trim(),
  };
}

/**
 * 読み取り専用フェデレーション検索。
 * - project !== 'default': 整理済みストア内の該当プロジェクト検索 → 未一致時は manualSearchBin フォールバック
 * - project === 'default': searchLayered 主系 → 未一致時のみ historyDbPath を読み取り専用検索
 */
export function searchFederated(storeDir, query, options = {}) {
  const {
    project = 'default',
    level = 'L1',
    budget = 500,
    includeHistory = false,
    babeleaBin = DEFAULT_BABELEA_BIN,
    historyDbPath = null,
    manualSearchBin = null,
    session = null,
  } = options;

  const normalizedLevel = ['L0', 'L1', 'L2'].includes(level) ? level : 'L1';
  const normalizedProject = typeof project === 'string' && project.trim() ? project.trim() : 'default';
  const normalizedQuery = typeof query === 'string' ? query.trim() : '';
  const withHistory = normalizedLevel === 'L2' || includeHistory === true;

  if (!normalizedQuery) {
    return {
      level: normalizedLevel,
      project: normalizedProject,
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
  const meta = loadEpisodesMeta(paths.episodesMetaPath);

  if (normalizedProject !== 'default') {
    const projectEpisodes = meta.episodes.filter((ep) => ep.projectId === normalizedProject);
    const fb = fallbackSearchMetaEpisodes(projectEpisodes, normalizedQuery, budget);
    if (fb.matchedEpisodes.length > 0) {
      const matchedEpisodes = fb.matchedEpisodes;
      const snippetsByEp = fb.snippetsByEp;
      const packText = fb.packText;
      const items = matchedEpisodes.map((ep) => {
        const matched = snippetsByEp.get(ep.id) || [];
        const base = {
          id: ep.id,
          date: ep.date,
          title: ep.title,
          snippet: matched[0] || ep.title,
          source: {
            threadId: ep.threadId,
            messageId: ep.messageId,
            projectId: ep.projectId || null,
          },
        };
        if (normalizedLevel === 'L0') {
          base.matched = matched.slice(0, 2).map((s) => clipSnippet(s, 140));
          base.tags = ep.tags || [];
        } else {
          base.aliases = ep.aliases || [];
          base.anchors = (ep.selectedSentences || [])
            .filter((s) => isActiveSentence(s))
            .slice(0, 5)
            .map((s) => ({
              id: s.id,
              kind: s.kind,
              status: s.status,
              text: s.text,
            }));
        }
        if (normalizedLevel === 'L2') {
          base.fullContext = ep.fullContext;
          base.signals = ep.signals || {};
          base.rawChars = ep.rawChars;
        }
        if (withHistory) {
          base.supersededHistory = extractSupersededHistory(ep, meta.episodes);
        }
        return base;
      });
      const res = {
        level: normalizedLevel,
        project: normalizedProject,
        query: normalizedQuery,
        budget,
        hit: true,
        passthrough: false,
        searchEngine: 'babelea-project',
        estimatedTokens: estimateTokens(packText),
        items,
      };
      if (normalizedLevel !== 'L0') res.pack = packText;
      return res;
    }

    const candidateBin = manualSearchBin !== null
      ? manualSearchBin
      : (existsSync(DEFAULT_MANUAL_SEARCH_BIN) ? DEFAULT_MANUAL_SEARCH_BIN : null);
    if (candidateBin && existsSync(candidateBin)) {
      try {
        const raw = execFileSync(
          candidateBin,
          ['--project', normalizedProject, '--budget', String(budget), normalizedQuery],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
        );
        const out = String(raw || '').trim();
        if (out && !out.startsWith('未一致:')) {
          const res = {
            level: normalizedLevel,
            project: normalizedProject,
            query: normalizedQuery,
            budget,
            hit: true,
            passthrough: false,
            searchEngine: 'manual-search-fallback',
            estimatedTokens: estimateTokens(out),
            items: [
              {
                id: `manual:${normalizedProject}`,
                date: '',
                title: `manual:${normalizedProject}`,
                snippet: clipSnippet(out, 140),
                source: { projectId: normalizedProject },
              },
            ],
          };
          if (normalizedLevel !== 'L0') res.pack = out;
          return res;
        }
      } catch {
        // manual search fallback error -> passthrough
      }
    }

    return {
      level: normalizedLevel,
      project: normalizedProject,
      query: normalizedQuery,
      budget,
      hit: false,
      passthrough: true,
      estimatedTokens: 0,
      pack: '',
      items: [],
    };
  }

  // project === 'default': 主系 searchLayered
  const primary = searchLayered(storeDir, normalizedQuery, {
    level: normalizedLevel,
    budget,
    babeleaBin,
    session,
    includeHistory: withHistory,
  });
  if (primary.hit) {
    return { ...primary, project: normalizedProject };
  }

  // 未一致時のみ historyDbPath（SQLite FTS5）を読み取り専用フォールバック
  if (historyDbPath && typeof historyDbPath === 'string' && existsSync(historyDbPath)) {
    try {
      const dir = dirname(historyDbPath);
      const isStdLayout = basename(dir) === 'history' && basename(historyDbPath) === 't3-history.sqlite';
      if (isStdLayout) {
        const root = dirname(dir);
        const hist = searchHistory({ root, query: normalizedQuery, maxMatches: 5 });
        if (hist.available && hist.matches.length > 0) {
          const packParts = [];
          let usedTokens = 0;
          const items = [];
          for (const m of hist.matches) {
            const snippet = clipSnippet(m.text, 180);
            const line = `[${String(m.created_at || '').slice(0, 10)}][raw:${m.thread_id}] ${snippet}`;
            const tok = estimateTokens(line);
            if (packParts.length > 0 && usedTokens + tok > budget) break;
            packParts.push(line);
            usedTokens += tok;
            const item = {
              id: `raw:${m.thread_id}#${m.message_id}`,
              date: String(m.created_at || '').slice(0, 10),
              title: m.project_title || m.project_id || 'T3履歴',
              snippet,
              source: {
                threadId: m.thread_id,
                messageId: m.message_id,
                projectId: m.project_id,
              },
            };
            if (normalizedLevel === 'L0') {
              item.matched = [snippet];
              item.tags = ['raw-history'];
            } else {
              item.anchors = [{ id: m.message_id, kind: 'raw', status: 'unverified', text: snippet }];
            }
            if (normalizedLevel === 'L2') {
              item.fullContext = m.text;
            }
            items.push(item);
          }
          const packText = packParts.join('\n');
          const res = {
            level: normalizedLevel,
            project: normalizedProject,
            query: normalizedQuery,
            budget,
            hit: true,
            passthrough: false,
            searchEngine: 'raw-history-fallback',
            estimatedTokens: estimateTokens(packText),
            items,
          };
          if (normalizedLevel !== 'L0') res.pack = packText;
          return res;
        }
      }
    } catch {
      // raw history fallback failure -> return primary miss
    }
  }

  return { ...primary, project: normalizedProject };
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
