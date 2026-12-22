/**
 * Exclusive Store Lock & Atomic File I/O Helpers (Zero dependencies, Node 24)
 *
 * - withStoreLock(storeDir, mode, fn, { staleMs })
 *   O_EXCL ('wx') based lock file (consolidator.lock) with PID liveness check
 *   and stale lock recovery.
 * - writeFileAtomic(filePath, content, { mode })
 *   Write to sibling temp file -> fsync -> close -> rename.
 * - writeJsonAtomic(filePath, data, { mode })
 *   JSON wrapper over writeFileAtomic.
 */

import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

const DEFAULT_STALE_MS = 30 * 60 * 1000;

function readLockHolder(lockPath) {
  try {
    const raw = readFileSync(lockPath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'ESRCH') return false;
    // EPERM means the process exists but is owned by another user.
    if (err && err.code === 'EPERM') return true;
    return false;
  }
}

function isStaleLock(lockPath, holder, staleMs) {
  const now = Date.now();
  if (holder) {
    if (typeof holder.pid === 'number' && !isPidAlive(holder.pid)) {
      return true;
    }
    if (typeof holder.startedAt === 'string') {
      const startedMs = Date.parse(holder.startedAt);
      if (Number.isFinite(startedMs) && now - startedMs > staleMs) {
        return true;
      }
    }
    return false;
  }

  // Corrupt or empty lock file: only treat as stale if older than staleMs
  // so we don't steal a lock that another process just opened with 'wx'.
  try {
    const st = statSync(lockPath);
    return now - st.mtimeMs > staleMs;
  } catch {
    return false;
  }
}

function tryAcquireLock(lockPath, payload) {
  const fd = openSync(lockPath, 'wx', 0o600);
  try {
    const buf = Buffer.from(JSON.stringify(payload, null, 2) + '\n', 'utf8');
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function safeUnlink(filePath) {
  try {
    unlinkSync(filePath);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
}

/**
 * Acquire an exclusive store lock and run `fn()`.
 * Never throws when another valid process holds the lock; returns
 * `{ locked: false, skipped: true, reason: 'locked_by_other_run', holder }`.
 */
export async function withStoreLock(storeDir, mode, fn, { staleMs = DEFAULT_STALE_MS } = {}) {
  mkdirSync(storeDir, { recursive: true });
  const lockPath = join(storeDir, 'consolidator.lock');
  const myPayload = {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    mode: String(mode || 'unknown'),
  };

  let acquired = false;
  try {
    tryAcquireLock(lockPath, myPayload);
    acquired = true;
  } catch (err) {
    if (!err || err.code !== 'EEXIST') throw err;

    const holder = readLockHolder(lockPath);
    if (isStaleLock(lockPath, holder, staleMs)) {
      safeUnlink(lockPath);
      try {
        tryAcquireLock(lockPath, myPayload);
        acquired = true;
      } catch (retryErr) {
        if (!retryErr || retryErr.code !== 'EEXIST') throw retryErr;
        return {
          locked: false,
          skipped: true,
          reason: 'locked_by_other_run',
          holder: readLockHolder(lockPath) || holder,
        };
      }
    } else {
      return {
        locked: false,
        skipped: true,
        reason: 'locked_by_other_run',
        holder,
      };
    }
  }

  try {
    const result = await fn();
    return { locked: true, skipped: false, result };
  } finally {
    if (acquired) {
      const current = readLockHolder(lockPath);
      if (!current || (current.pid === myPayload.pid && current.startedAt === myPayload.startedAt)) {
        safeUnlink(lockPath);
      }
    }
  }
}

/**
 * Atomically write a string or Buffer to `filePath`.
 */
export function writeFileAtomic(filePath, content, { mode = 0o600 } = {}) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.${basename(filePath)}.tmp-${process.pid}-${Date.now()}`);
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');

  let fd;
  try {
    fd = openSync(tmpPath, 'w', mode);
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error during rollback
      }
    }
    safeUnlink(tmpPath);
    throw err;
  }
}

/**
 * Atomically write JSON data to `filePath`.
 */
export function writeJsonAtomic(filePath, data, { mode = 0o600 } = {}) {
  const json = JSON.stringify(data, null, 2) + '\n';
  writeFileAtomic(filePath, json, { mode });
}
