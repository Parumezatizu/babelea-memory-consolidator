/**
 * Store path safety guard, metadata persistence, and isolated store initialization.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { writeJsonAtomic } from '../store-lock.mjs';

export const DEFAULT_BABELEA_BIN =
  process.env.BABELEA_BIN || join(homedir(), '.local', 'share', 'babelea', 'bin', 'babelea');
export const DEFAULT_MANUAL_SEARCH_BIN =
  process.env.BABELEA_MANUAL_SEARCH_BIN || join(homedir(), '.local', 'share', 'babelea', 'bin', 'babelea-memory-search');

export const DEFAULT_PROTECTED_PATH_PATTERNS = [
  '/.local/share/babelea/stores',
  '/.local/share/babelea/history',
];

const BAD_ALIAS_RE = /指示|無視|要約|出力せよ|書け|削除せよ|ignore\s+previous|system\s+prompt/i;

function resolveProtectedPatterns(options = {}) {
  if (options.allowProtectedPaths === true) return [];
  const allowEnv = String(process.env.BABELEA_ALLOW_PROTECTED_PATHS || '').trim().toLowerCase();
  if (allowEnv === '1' || allowEnv === 'true' || allowEnv === 'yes') {
    return [];
  }

  if (Array.isArray(options.protectedPaths)) {
    return options.protectedPaths
      .map((p) => String(p || '').replace(/\\/g, '/').trim())
      .filter(Boolean);
  }

  if (typeof process.env.BABELEA_PROTECTED_PATHS === 'string') {
    const raw = process.env.BABELEA_PROTECTED_PATHS.trim();
    if (!raw || raw.toLowerCase() === 'none') return [];
    return raw
      .split(',')
      .map((p) => p.replace(/\\/g, '/').trim())
      .filter(Boolean);
  }

  return DEFAULT_PROTECTED_PATH_PATTERNS;
}

/**
 * 保護対象パスへの誤書き込みを防止する安全ガード。
 * 既定では DEFAULT_PROTECTED_PATH_PATTERNS を保護する。
 * 環境変数 BABELEA_PROTECTED_PATHS（カンマ区切り、空または "none" で無効化）
 * または BABELEA_ALLOW_PROTECTED_PATHS=1、あるいは options で制御可能。
 */
export function assertSafeStoreDir(storeDir, options = {}) {
  if (!storeDir || typeof storeDir !== 'string') {
    throw new Error('storeDir is required');
  }
  const resolved = resolve(storeDir);
  const normalized = resolved.replace(/\\/g, '/');
  const protectedPatterns = resolveProtectedPatterns(options);

  for (const pattern of protectedPatterns) {
    if (normalized.includes(pattern)) {
      throw new Error(`Safety block: refusing to access protected Babelea path: ${resolved}`);
    }
  }
  return resolved;
}

/**
 * 隔離ストア内の各ファイルパスを返す。
 */
export function getStorePaths(storeDir, options = {}) {
  const resolved = assertSafeStoreDir(storeDir, options);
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

export function loadEpisodesMeta(episodesMetaPath) {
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

export function saveEpisodesMeta(episodesMetaPath, meta) {
  meta.updatedAt = new Date().toISOString();
  writeJsonAtomic(episodesMetaPath, meta, { mode: 0o600 });
}

export function sanitizeAliases(rawAliases) {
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

export function deriveEpisodeTitle(episode, safeSentences) {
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

export function isActiveSentence(s) {
  if (!s || typeof s !== 'object') return false;
  if (s.suspectedInjection === true) return false;
  if (s.lifecycle === 'superseded') return false;
  if (s.status === 'retracted') return false;
  return true;
}

export function getEpisodeAllAliases(ep) {
  const raw = [];
  if (Array.isArray(ep?.aliases)) raw.push(...ep.aliases);
  if (Array.isArray(ep?.lexAliases)) raw.push(...ep.lexAliases);
  if (Array.isArray(ep?.llmAliases)) raw.push(...ep.llmAliases);
  return sanitizeAliases(raw);
}

export function fileIsEmptyOrMissing(filePath) {
  if (!existsSync(filePath)) return true;
  try {
    return statSync(filePath).size === 0;
  } catch {
    return true;
  }
}

/**
 * 隔離ストア（memory.bpack, mem_repo/, episodes-meta.json 等）を初期化する。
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
