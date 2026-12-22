/**
 * Episode formatting, WAL ingestion, and zero-copy .bpack compilation via .bfacts.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  extractLexicalAliasPairs,
  formatAliasPairsForBfacts,
} from '../lexical-expander.mjs';
import { resolveCrossThreadSupersedes } from '../supersede-resolver.mjs';
import {
  DEFAULT_BABELEA_BIN,
  deriveEpisodeTitle,
  getEpisodeAllAliases,
  getStorePaths,
  initIsolatedStore,
  isActiveSentence,
  loadEpisodesMeta,
  sanitizeAliases,
  saveEpisodesMeta,
} from './store.mjs';

/**
 * 睡眠整理レイヤーの出力エピソードを、本家 Babelea が高精度にインデックスできる
 * テキスト群へ変換する。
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
 * エピソード群を本家 Babelea（hook ingest --wal）へ投入し、
 * L0/L1/L2 階層参照用のメタインデックス（episodes-meta.json）を更新する。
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
      try {
        if (existsSync(paths.btombPath) && statSync(paths.btombPath).size === 0) {
          rmSync(paths.btombPath, { force: true });
        }
      } catch {
        // ignore
      }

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

/**
 * 隔離ストア内の整理済みエピソードを `babelea export` でゼロコピー `.bpack` へコンパイルする。
 */
export function compileStoreToBpack(storeDir, options = {}) {
  const { babeleaBin = DEFAULT_BABELEA_BIN, packName = 'sleep' } = options;
  const paths = getStorePaths(storeDir);
  const meta = loadEpisodesMeta(paths.episodesMetaPath);

  const resolved = resolveCrossThreadSupersedes(meta.episodes);
  meta.episodes = resolved.episodes;
  meta.slotLedger = resolved.slotLedger;
  saveEpisodesMeta(paths.episodesMetaPath, meta);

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
