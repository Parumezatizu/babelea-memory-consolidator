/**
 * Layered (L0 / L1 / L2) and federated memory search (sync + async for MCP server).
 *
 * Operates seamlessly in both `bpack+sqlite-fts5` mode (when Rust `babelea` is installed)
 * and 100% standalone `sqlite-fts5` mode (Node.js >= 24 built-in `node:sqlite`).
 */

import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { promisify } from 'node:util';
import { loadEpisodesByIdsFromDb, loadEpisodesFromDb } from '../episodes-db.mjs';
import { expandQueryTerms } from '../lexical-expander.mjs';
import { normalizeTopic } from '../topic-inferrer.mjs';
import { searchHistory } from '../vendor/t3-history.mjs';
import {
  DEFAULT_BABELEA_BIN,
  DEFAULT_MANUAL_SEARCH_BIN,
  estimateTokens,
  fileIsEmptyOrMissing,
  getEpisodeAllAliases,
  getStorePaths,
  hasBabeleaBinary,
  isActiveSentence,
} from './store.mjs';

const execFileAsync = promisify(execFile);

function normalizeTopicFilter(topic) {
  if (!topic || typeof topic !== 'string') return null;
  const trimmed = topic.trim();
  if (!trimmed || trimmed === 'all' || trimmed === 'default') return null;
  return normalizeTopic(trimmed, trimmed);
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

  for (const m of packText.matchAll(/\[src:([^/\]]+)\/([^\]]+)\]/g)) {
    const [, tid, mid] = m;
    const ep = metaEpisodes.find((e) => e.threadId === tid && e.messageId === mid);
    if (ep) addMatch(ep, '');
  }
  if (matched.length > 0) {
    return { matchedEpisodes: matched, snippetsByEp };
  }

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
    const entries = item.sentenceHits.length > 0
      ? item.sentenceHits.slice(0, 2)
      : (ep.selectedSentences || [])
          .filter((s) => isActiveSentence(s))
          .slice(0, 2)
          .map((s) => ({ sentence: s, text: String(s.text || '').trim() }));

    for (const h of entries) {
      if (!h.text) continue;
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

function parseQueryPackOutput(raw) {
  const text = String(raw || '');
  const marker = 'pack text:';
  const idx = text.indexOf(marker);
  if (idx < 0) return '';
  return text.slice(idx + marker.length).trim();
}

function buildEmptyResult({ level, query, budget, project }) {
  const res = {
    level,
    query,
    budget,
    hit: false,
    passthrough: true,
    estimatedTokens: 0,
    pack: '',
    items: [],
  };
  if (project !== undefined) res.project = project;
  return res;
}

function formatLayeredResponse({
  storeDir,
  normalizedLevel,
  normalizedQuery,
  budget,
  withHistory,
  metaEpisodes,
  packText,
  searchEngine,
  fallbackEngineName = 'meta-fallback',
}) {
  let matchedEpisodes = [];
  let snippetsByEp = new Map();

  if (packText) {
    const resolved = resolveMatchesFromPack(packText, metaEpisodes);
    matchedEpisodes = resolved.matchedEpisodes;
    snippetsByEp = resolved.snippetsByEp;
  }

  if (matchedEpisodes.length === 0) {
    const fb = fallbackSearchMetaEpisodes(metaEpisodes, normalizedQuery, budget);
    if (fb.matchedEpisodes.length > 0) {
      matchedEpisodes = fb.matchedEpisodes;
      snippetsByEp = fb.snippetsByEp;
      if (!packText) packText = fb.packText;
      searchEngine = fallbackEngineName;
    }
  }

  if (!packText && matchedEpisodes.length === 0) {
    return buildEmptyResult({ level: normalizedLevel, query: normalizedQuery, budget });
  }

  if (normalizedLevel === 'L0') {
    const items = matchedEpisodes.slice(0, 5).map((ep) => {
      const matched = (snippetsByEp.get(ep.id) || []).slice(0, 2).map((s) => clipSnippet(s, 140));
      const base = {
        id: ep.id,
        date: ep.date,
        topic: ep.topic || 'general',
        threadTitle: ep.threadTitle || '',
        snippet: matched[0] || clipSnippet(ep.title, 140),
        matched,
        title: clipSnippet(ep.title, 100),
        tags: ep.tags || [],
        source: {
          threadId: ep.threadId,
          messageId: ep.messageId,
          topic: ep.topic || 'general',
        },
      };
      if (withHistory) {
        base.supersededHistory = extractSupersededHistory(ep, metaEpisodes);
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
        topic: ep.topic || 'general',
        threadTitle: ep.threadTitle || '',
        snippet: matched[0] || ep.title,
        title: ep.title,
        source: {
          threadId: ep.threadId,
          messageId: ep.messageId,
          topic: ep.topic || 'general',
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
        item.supersededHistory = extractSupersededHistory(ep, metaEpisodes);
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

  const fullById = loadEpisodesByIdsFromDb(
    storeDir,
    matchedEpisodes.map((ep) => ep.id),
    { includeFullContext: true },
  );

  const items = matchedEpisodes.map((ep) => ({
    id: ep.id,
    title: ep.title,
    date: ep.date,
    topic: ep.topic || 'general',
    threadTitle: ep.threadTitle || '',
    source: {
      threadId: ep.threadId,
      messageId: ep.messageId,
      projectId: ep.projectId || null,
      topic: ep.topic || 'general',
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
    supersededHistory: extractSupersededHistory(ep, metaEpisodes),
    fullContext: fullById.get(ep.id)?.fullContext ?? ep.fullContext ?? '',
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

function buildPrefetchArgs(paths, normalizedQuery, budget, session) {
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
  return args;
}

function buildQueryPackArgs(paths, normalizedQuery, budget) {
  return [
    'query-pack',
    paths.bpackPath,
    normalizedQuery,
    '--budget',
    String(budget),
    '--profile',
    paths.tuningProfilePath,
    '--show-pack',
  ];
}

/**
 * Synchronous layered search (L0 / L1 / L2).
 * Automatically falls back to `episodes.sqlite` when Rust `babelea` or `memory.bpack` is absent.
 */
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
    return buildEmptyResult({ level: normalizedLevel, query: normalizedQuery, budget });
  }

  const paths = getStorePaths(storeDir);
  const metaEpisodes = loadEpisodesFromDb(paths.storeDir, { includeFullContext: false });
  if (metaEpisodes.length === 0 && !existsSync(paths.bpackPath)) {
    return buildEmptyResult({ level: normalizedLevel, query: normalizedQuery, budget });
  }

  const binaryAvailable = hasBabeleaBinary(babeleaBin);
  const canUseBpack = binaryAvailable && existsSync(paths.bpackPath);

  let packText = '';
  let searchEngine = canUseBpack ? 'babelea' : 'sqlite-fts5';
  let usedQueryPack = false;

  if (canUseBpack) {
    const walEmpty = fileIsEmptyOrMissing(paths.bwalPath);
    if (existsSync(paths.tuningProfilePath) && walEmpty) {
      try {
        const rawQp = execFileSync(babeleaBin, buildQueryPackArgs(paths, normalizedQuery, budget), {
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
      try {
        const rawOut = execFileSync(
          babeleaBin,
          buildPrefetchArgs(paths, normalizedQuery, budget, session),
          {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        packText = String(rawOut || '').trim();
        searchEngine = 'babelea';
      } catch {
        packText = '';
      }
    }
  }

  return formatLayeredResponse({
    storeDir: paths.storeDir,
    normalizedLevel,
    normalizedQuery,
    budget,
    withHistory,
    metaEpisodes,
    packText,
    searchEngine,
    fallbackEngineName: canUseBpack ? 'meta-fallback' : 'sqlite-fts5',
  });
}

/**
 * Asynchronous layered search (non-blocking for MCP / HTTP servers).
 */
export async function searchLayeredAsync(storeDir, query, options = {}) {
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
    return buildEmptyResult({ level: normalizedLevel, query: normalizedQuery, budget });
  }

  const paths = getStorePaths(storeDir);
  const metaEpisodes = loadEpisodesFromDb(paths.storeDir, { includeFullContext: false });
  if (metaEpisodes.length === 0 && !existsSync(paths.bpackPath)) {
    return buildEmptyResult({ level: normalizedLevel, query: normalizedQuery, budget });
  }

  const binaryAvailable = hasBabeleaBinary(babeleaBin);
  const canUseBpack = binaryAvailable && existsSync(paths.bpackPath);

  let packText = '';
  let searchEngine = canUseBpack ? 'babelea' : 'sqlite-fts5';
  let usedQueryPack = false;

  if (canUseBpack) {
    const walEmpty = fileIsEmptyOrMissing(paths.bwalPath);
    if (existsSync(paths.tuningProfilePath) && walEmpty) {
      try {
        const { stdout: rawQp } = await execFileAsync(
          babeleaBin,
          buildQueryPackArgs(paths, normalizedQuery, budget),
          { encoding: 'utf8' },
        );
        packText = parseQueryPackOutput(rawQp);
        usedQueryPack = true;
        searchEngine = 'babelea-profile';
      } catch {
        usedQueryPack = false;
        packText = '';
      }
    }

    if (!usedQueryPack) {
      try {
        const { stdout: rawOut } = await execFileAsync(
          babeleaBin,
          buildPrefetchArgs(paths, normalizedQuery, budget, session),
          { encoding: 'utf8' },
        );
        packText = String(rawOut || '').trim();
        searchEngine = 'babelea';
      } catch {
        packText = '';
      }
    }
  }

  return formatLayeredResponse({
    storeDir: paths.storeDir,
    normalizedLevel,
    normalizedQuery,
    budget,
    withHistory,
    metaEpisodes,
    packText,
    searchEngine,
    fallbackEngineName: canUseBpack ? 'meta-fallback' : 'sqlite-fts5',
  });
}

function formatScopedMatch({
  storeDir,
  scopedEpisodes,
  allEpisodesForHistory,
  normalizedProject,
  normalizedTopic,
  normalizedLevel,
  normalizedQuery,
  budget,
  withHistory,
}) {
  const fb = fallbackSearchMetaEpisodes(scopedEpisodes, normalizedQuery, budget);
  if (fb.matchedEpisodes.length === 0) return null;

  const matchedEpisodes = fb.matchedEpisodes;
  const snippetsByEp = fb.snippetsByEp;
  const packText = fb.packText;
  const fullById =
    normalizedLevel === 'L2'
      ? loadEpisodesByIdsFromDb(
          storeDir,
          matchedEpisodes.map((ep) => ep.id),
          { includeFullContext: true },
        )
      : null;

  const historyPool = allEpisodesForHistory || scopedEpisodes;

  const items = matchedEpisodes.map((ep) => {
    const matched = snippetsByEp.get(ep.id) || [];
    const base = {
      id: ep.id,
      date: ep.date,
      topic: ep.topic || 'general',
      threadTitle: ep.threadTitle || '',
      title: ep.title,
      snippet: matched[0] || ep.title,
      source: {
        threadId: ep.threadId,
        messageId: ep.messageId,
        projectId: ep.projectId || null,
        topic: ep.topic || 'general',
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
      base.fullContext = fullById?.get(ep.id)?.fullContext ?? ep.fullContext ?? '';
      base.signals = ep.signals || {};
      base.rawChars = ep.rawChars;
    }
    if (withHistory) {
      base.supersededHistory = extractSupersededHistory(ep, historyPool);
    }
    return base;
  });

  const res = {
    level: normalizedLevel,
    project: normalizedProject,
    ...(normalizedTopic ? { topic: normalizedTopic } : {}),
    query: normalizedQuery,
    budget,
    hit: true,
    passthrough: false,
    searchEngine: normalizedProject !== 'default' ? 'babelea-project' : 'sqlite-topic',
    estimatedTokens: estimateTokens(packText),
    items,
  };
  if (normalizedLevel !== 'L0') res.pack = packText;
  return res;
}

function formatManualSearchOutput(raw, { normalizedLevel, normalizedProject, normalizedQuery, budget }) {
  const out = String(raw || '').trim();
  if (!out || out.startsWith('未一致:')) return null;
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

function searchRawHistoryFallback(historyDbPath, { normalizedLevel, normalizedProject, normalizedQuery, budget }) {
  if (!historyDbPath || typeof historyDbPath !== 'string' || !existsSync(historyDbPath)) {
    return null;
  }
  try {
    const dir = dirname(historyDbPath);
    const isStdLayout = basename(dir) === 'history' && basename(historyDbPath) === 't3-history.sqlite';
    if (!isStdLayout) return null;

    const root = dirname(dir);
    const hist = searchHistory({ root, query: normalizedQuery, maxMatches: 5 });
    if (!hist.available || hist.matches.length === 0) return null;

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
        title: m.project_title || m.project_id || 'History',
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
  } catch {
    return null;
  }
}

/**
 * Read-only federated search (synchronous).
 */
export function searchFederated(storeDir, query, options = {}) {
  const {
    project = 'default',
    topic = null,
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
  const normalizedTopic = normalizeTopicFilter(topic);
  const normalizedQuery = typeof query === 'string' ? query.trim() : '';
  const withHistory = normalizedLevel === 'L2' || includeHistory === true;

  if (!normalizedQuery) {
    return buildEmptyResult({
      level: normalizedLevel,
      project: normalizedProject,
      query: normalizedQuery,
      budget,
    });
  }

  const paths = getStorePaths(storeDir);

  if (normalizedProject !== 'default' || normalizedTopic) {
    const scopedEpisodes = loadEpisodesFromDb(paths.storeDir, {
      projectId: normalizedProject !== 'default' ? normalizedProject : null,
      topic: normalizedTopic,
      includeFullContext: false,
    });
    const allEpisodes = withHistory
      ? loadEpisodesFromDb(paths.storeDir, { includeFullContext: false })
      : scopedEpisodes;

    const scopedHit = formatScopedMatch({
      storeDir: paths.storeDir,
      scopedEpisodes,
      allEpisodesForHistory: allEpisodes,
      normalizedProject,
      normalizedTopic,
      normalizedLevel,
      normalizedQuery,
      budget,
      withHistory,
    });
    if (scopedHit) return scopedHit;

    if (normalizedProject !== 'default') {
      const candidateBin =
        manualSearchBin !== null
          ? manualSearchBin
          : existsSync(DEFAULT_MANUAL_SEARCH_BIN)
            ? DEFAULT_MANUAL_SEARCH_BIN
            : null;
      if (candidateBin && existsSync(candidateBin)) {
        try {
          const raw = execFileSync(
            candidateBin,
            ['--project', normalizedProject, '--budget', String(budget), normalizedQuery],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
          );
          const manualHit = formatManualSearchOutput(raw, {
            normalizedLevel,
            normalizedProject,
            normalizedQuery,
            budget,
          });
          if (manualHit) return manualHit;
        } catch {
          // ignore fallback error
        }
      }

      return buildEmptyResult({
        level: normalizedLevel,
        project: normalizedProject,
        query: normalizedQuery,
        budget,
      });
    }
  }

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

  const rawHit = searchRawHistoryFallback(historyDbPath, {
    normalizedLevel,
    normalizedProject,
    normalizedQuery,
    budget,
  });
  if (rawHit) return rawHit;

  return { ...primary, project: normalizedProject };
}

/**
 * Read-only federated search (asynchronous for MCP server).
 */
export async function searchFederatedAsync(storeDir, query, options = {}) {
  const {
    project = 'default',
    topic = null,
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
  const normalizedTopic = normalizeTopicFilter(topic);
  const normalizedQuery = typeof query === 'string' ? query.trim() : '';
  const withHistory = normalizedLevel === 'L2' || includeHistory === true;

  if (!normalizedQuery) {
    return buildEmptyResult({
      level: normalizedLevel,
      project: normalizedProject,
      query: normalizedQuery,
      budget,
    });
  }

  const paths = getStorePaths(storeDir);

  if (normalizedProject !== 'default' || normalizedTopic) {
    const scopedEpisodes = loadEpisodesFromDb(paths.storeDir, {
      projectId: normalizedProject !== 'default' ? normalizedProject : null,
      topic: normalizedTopic,
      includeFullContext: false,
    });
    const allEpisodes = withHistory
      ? loadEpisodesFromDb(paths.storeDir, { includeFullContext: false })
      : scopedEpisodes;

    const scopedHit = formatScopedMatch({
      storeDir: paths.storeDir,
      scopedEpisodes,
      allEpisodesForHistory: allEpisodes,
      normalizedProject,
      normalizedTopic,
      normalizedLevel,
      normalizedQuery,
      budget,
      withHistory,
    });
    if (scopedHit) return scopedHit;

    if (normalizedProject !== 'default') {
      const candidateBin =
        manualSearchBin !== null
          ? manualSearchBin
          : existsSync(DEFAULT_MANUAL_SEARCH_BIN)
            ? DEFAULT_MANUAL_SEARCH_BIN
            : null;
      if (candidateBin && existsSync(candidateBin)) {
        try {
          const { stdout: raw } = await execFileAsync(
            candidateBin,
            ['--project', normalizedProject, '--budget', String(budget), normalizedQuery],
            { encoding: 'utf8' },
          );
          const manualHit = formatManualSearchOutput(raw, {
            normalizedLevel,
            normalizedProject,
            normalizedQuery,
            budget,
          });
          if (manualHit) return manualHit;
        } catch {
          // ignore fallback error
        }
      }

      return buildEmptyResult({
        level: normalizedLevel,
        project: normalizedProject,
        query: normalizedQuery,
        budget,
      });
    }
  }

  const primary = await searchLayeredAsync(storeDir, normalizedQuery, {
    level: normalizedLevel,
    budget,
    babeleaBin,
    session,
    includeHistory: withHistory,
  });
  if (primary.hit) {
    return { ...primary, project: normalizedProject };
  }

  const rawHit = searchRawHistoryFallback(historyDbPath, {
    normalizedLevel,
    normalizedProject,
    normalizedQuery,
    budget,
  });
  if (rawHit) return rawHit;

  return { ...primary, project: normalizedProject };
}
