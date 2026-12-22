/**
 * Wrappers for official `babelea tune` and `babelea mem-decay`.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_BABELEA_BIN, getStorePaths } from './store.mjs';

/**
 * 本家 `babelea tune` を呼び出すラッパー。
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
 * 本家 `babelea mem-decay` を呼び出すラッパー（mem_repo が存在する場合）。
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
