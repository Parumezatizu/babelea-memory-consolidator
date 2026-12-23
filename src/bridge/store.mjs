/**
 * Store path safety guard, SQLite + optional `.bpack` persistence, and isolated store initialization.
 */

import { execFileSync } from 'node:child_process';
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { initEpisodesDb } from '../episodes-db.mjs';
import { writeJsonAtomic } from '../store-lock.mjs';

export const DEFAULT_BABELEA_BIN =
  process.env.BABELEA_BIN || join(homedir(), '.local', 'share', 'babelea', 'bin', 'babelea');
export const DEFAULT_MANUAL_SEARCH_BIN =
  process.env.BABELEA_MANUAL_SEARCH_BIN ||
  join(homedir(), '.local', 'share', 'babelea', 'bin', 'babelea-memory-search');

export const DEFAULT_PROTECTED_PATH_PATTERNS = [
  '/.local/share/babelea/stores',
  '/.local/share/babelea/history',
];

const BAD_ALIAS_RE = /指示|無視|要約|出力せよ|書け|削除せよ|ignore\s+previous|system\s+prompt/i;

/**
 * Check whether the optional Rust `babelea` binary is available and executable.
 * When false, the engine automatically operates in 100% standalone `sqlite-fts5` mode.
 */
export function hasBabeleaBinary(babeleaBin = DEFAULT_BABELEA_BIN) {
  if (!babeleaBin || typeof babeleaBin !== 'string') return false;
  const trimmed = babeleaBin.trim();
  if (!trimmed || trimmed === 'none' || trimmed === 'false' || trimmed === '0') return false;

  const isExecutableFile = (candidate) => {
    try {
      const st = statSync(candidate);
      if (!st.isFile()) return false;
      accessSync(candidate, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };

  if (isAbsolute(trimmed) || trimmed.includes('/') || trimmed.includes('\\')) {
    return isExecutableFile(resolve(trimmed));
  }

  const pathDirs = String(process.env.PATH || '')
    .split(delimiter)
    .filter(Boolean);
  for (const dir of pathDirs) {
    if (isExecutableFile(join(dir, trimmed))) return true;
  }
  return false;
}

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
 * Guard against accidental writes into protected directories.
 * Configurable via `BABELEA_PROTECTED_PATHS`, `BABELEA_ALLOW_PROTECTED_PATHS=1`, or options.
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
 * Return canonical file paths inside a memory store directory.
 */
export function getStorePaths(storeDir, options = {}) {
  const resolved = assertSafeStoreDir(storeDir, options);
  return {
    storeDir: resolved,
    bpackPath: join(resolved, 'memory.bpack'),
    bwalPath: join(resolved, 'memory.bwal'),
    btombPath: join(resolved, 'memory.btomb'),
    memRepoDir: join(resolved, 'mem_repo'),
    episodesDbPath: join(resolved, 'episodes.sqlite'),
    episodesMetaPath: join(resolved, 'episodes-meta.json'),
    tuningProfilePath: join(resolved, 'tuning-profile.json'),
  };
}

/**
 * Approximate token estimator for mixed CJK + ASCII text.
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
 * Initialize an isolated memory store (`episodes.sqlite`, `mem_repo/`, and optional `memory.bpack`).
 * Succeeds cleanly in `sqlite-fts5` standalone mode when the Rust `babelea` binary is not installed.
 */
export function initIsolatedStore(storeDir, { babeleaBin = DEFAULT_BABELEA_BIN } = {}) {
  const paths = getStorePaths(storeDir);
  mkdirSync(paths.storeDir, { recursive: true, mode: 0o700 });
  mkdirSync(paths.memRepoDir, { recursive: true, mode: 0o700 });

  initEpisodesDb(paths.storeDir);

  const binaryAvailable = hasBabeleaBinary(babeleaBin);
  let createdBpack = false;
  if (binaryAvailable && !existsSync(paths.bpackPath)) {
    execFileSync(babeleaBin, ['init', paths.bpackPath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    createdBpack = true;
  }

  try {
    if (existsSync(paths.bpackPath)) chmodSync(paths.bpackPath, 0o600);
    if (existsSync(`${paths.bpackPath}.lock`)) chmodSync(`${paths.bpackPath}.lock`, 0o600);
  } catch {
    // ignore chmod errors on non-POSIX platforms
  }

  return {
    ...paths,
    createdBpack,
    babeleaAvailable: binaryAvailable,
    engine: binaryAvailable ? 'bpack+sqlite-fts5' : 'sqlite-fts5',
    initialized: true,
  };
}
