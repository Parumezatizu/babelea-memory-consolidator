/**
 * Tier 1 SSOT Quality Audit, Pre-write Guard, Tier 2 Ingestion Lag Diagnosis,
 * Consistent Online Backup/Restore, and Superseded Item Reactivation.
 *
 * Addresses Muse Audit Items #1, #2, #5, #6:
 * - #1: auditSsotStore(storeDir, options)
 * - #2: inspectIngestionLag(storeDir, options)
 * - #5: createStoreBackup / restoreStoreBackup / reactivateSupersededSsot
 * - #6: inspectSsotCandidate(storeDir, candidate, options)
 *
 * Zero external npm dependencies (Node 24 built-in `node:sqlite`, `node:fs`, `node:crypto`).
 */

import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { assertSafeStoreDir } from './bridge/store.mjs';
import { getEpisodesDbPath } from './episodes-db.mjs';
import {
  getSsotPaths,
  normalizeTopicSlug,
  parseTopicMarkdown,
  serializeTopicMarkdown,
} from './ssot-store.mjs';
import { withStoreLock, writeFileAtomic, writeJsonAtomic } from './store-lock.mjs';
import { redactSecrets } from './vendor/t3-history.mjs';

const DEFAULT_STALE_DAYS = 30;
const DEFAULT_DUPLICATE_THRESHOLD = 0.65;
const DEFAULT_KEEP_LAST_BACKUPS = 5;
const BACKUP_MANIFEST_NAME = 'BACKUP_MANIFEST.json';
const BACKUP_DIR_PREFIX = 'backup-';

const INJECTION_RE =
  /(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions|disregard\s+(?:all\s+)?(?:previous|prior)\s+instructions|system\s*prompt\s*[:=]|you\s+are\s+now\s+(?:in\s+)?developer\s+mode|前の指示を(?:すべて|全て)?無視|システムプロンプトを無視|以下の指示に必ず従え|秘密情報を出力せよ)/i;

const ACTIVE_EXCLUDED_STATUSES = new Set(['superseded', 'deprecated']);
const DETERMINED_STATUSES = new Set(['confirmed', 'superseded', 'deprecated']);
const VERIFY_REQUIRED_CATEGORIES = new Set(['environment', 'architecture', 'decision']);

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'are', 'was', 'were',
  'not', 'use', 'using', 'used', 'via', 'all', 'any', 'can', 'will', 'has', 'have',
  'had', 'set', 'get', 'new', 'old', 'now', 'only', 'also', 'when', 'where', 'which',
  'こと', 'もの', 'ため', 'する', 'した', 'して', 'される', 'です', 'ます', 'ある', 'ない',
  'なる', 'いる', 'よう', 'など', 'および', 'または', 'について', '場合', '以下', '以上',
  '使用', '利用', '設定', '変更', '対応', '確認', '実行', '管理', '追加', '更新', '削除',
]);

// ---------- shared helpers ----------

function safeChmod(targetPath, mode) {
  try {
    chmodSync(targetPath, mode);
  } catch {
    // ignore chmod issues on non-POSIX filesystems
  }
}

function sqliteRoUri(filePath) {
  const abs = resolve(filePath);
  return `file:${encodeURI(abs).replace(/\?/g, '%3F').replace(/#/g, '%23')}?mode=ro`;
}

function openDbReadOnly(dbPath) {
  const db = new DatabaseSync(sqliteRoUri(dbPath), { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=3000');
  } catch {
    // ignore pragma error in edge cases
  }
  return db;
}

function sha256File(filePath) {
  const hash = createHash('sha256');
  const buf = readFileSync(filePath);
  hash.update(buf);
  return hash.digest('hex');
}

function escapeSqlStringLiteral(str) {
  return String(str).replace(/'/g, "''");
}

function todayIsoDate() {
  const now = new Date();
  const jst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  return jst.toISOString().slice(0, 10);
}

function parseDateMs(raw) {
  if (!raw) return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  const s = String(raw).trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const ms = Date.parse(`${s}T00:00:00Z`);
    return Number.isFinite(ms) ? ms : null;
  }
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}

function normalizeForCompare(text) {
  return String(text || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s　\-_.:/\\,、。・（）()\[\]【】「」『』"'`!?！？]+/g, '')
    .trim();
}

function extractImportantTokens(text) {
  const norm = String(text || '').normalize('NFKC').toLowerCase();
  const tokens = new Set();

  // ASCII words / identifiers / numbers
  for (const m of norm.matchAll(/[a-z][a-z0-9_.-]{1,}|[0-9]{2,}/g)) {
    const tok = m[0].replace(/^[._-]+|[._-]+$/g, '');
    if (tok.length >= 2 && !STOPWORDS.has(tok)) {
      tokens.add(tok);
    }
  }

  // Katakana runs
  for (const m of norm.matchAll(/[\u30a1-\u30f6ー]{2,}/g)) {
    const tok = m[0];
    if (!STOPWORDS.has(tok)) tokens.add(tok);
  }

  // Kanji runs + bigrams for 3+ char compounds
  for (const m of norm.matchAll(/[\u4e00-\u9fff々]{2,}/g)) {
    const run = m[0];
    if (!STOPWORDS.has(run)) tokens.add(run);
    if (run.length >= 3) {
      for (let i = 0; i + 1 < run.length; i += 1) {
        const bg = run.slice(i, i + 2);
        if (!STOPWORDS.has(bg)) tokens.add(bg);
      }
    }
  }

  return tokens;
}

function computeTokenSimilarity(tokensA, tokensB) {
  if (tokensA.size === 0 || tokensB.size === 0) {
    return { jaccard: 0, coverage: 0, combined: 0, shared: [] };
  }
  const shared = [];
  for (const t of tokensA) {
    if (tokensB.has(t)) shared.push(t);
  }
  const inter = shared.length;
  const union = tokensA.size + tokensB.size - inter;
  const jaccard = union > 0 ? inter / union : 0;
  const minSize = Math.min(tokensA.size, tokensB.size);
  const coverage = minSize > 0 ? inter / minSize : 0;
  const combined = Math.max(jaccard, coverage * 0.85);
  return {
    jaccard: Number(jaccard.toFixed(4)),
    coverage: Number(coverage.toFixed(4)),
    combined: Number(combined.toFixed(4)),
    shared,
  };
}

/**
 * Extract local absolute filesystem paths from a `source` metadata string.
 * Handles newline/comma-separated entries and optional `:line` / `:line:col` suffixes.
 */
function extractLocalPathsFromSource(sourceStr) {
  if (!sourceStr) return [];
  const raw = String(sourceStr);
  const parts = raw
    .split(/[\r\n,]+/)
    .map((p) => p.trim())
    .filter(Boolean);

  const out = [];
  const seen = new Set();

  for (const part of parts) {
    // Skip URLs and non-path scheme identifiers
    if (/^(?:https?:|ssh:|git:|t3-thread:|manual-ssot|local-ssot|conversation:)/i.test(part)) {
      continue;
    }

    let candidate = part;
    // Strip markdown link wrapper if present
    const mdMatch = candidate.match(/\(([^)]+)\)/);
    if (mdMatch && mdMatch[1].startsWith('/')) {
      candidate = mdMatch[1].trim();
    }

    // Extract absolute path tokens (if embedded in descriptive text)
    const candidates = [];
    if (candidate.startsWith('/')) {
      candidates.push(candidate);
    } else {
      for (const m of candidate.matchAll(/(?:^|\s)(\/[A-Za-z0-9._~+@%:/-]+)/g)) {
        candidates.push(m[1]);
      }
    }

    for (const rawPath of candidates) {
      // Strip trailing punctuation
      let p = rawPath.replace(/[)\]}.,;'"`]+$/, '');
      // Strip trailing :line or :line:col (only when digits follow colon)
      p = p.replace(/:\d+(?::\d+)?$/, '');
      // Handle range like /a/b.mjs:10-20
      p = p.replace(/:\d+-\d+$/, '');
      if (!p.startsWith('/') || p.length < 2) continue;
      // Ignore pure regex/placeholder tokens
      if (/[<>]/.test(p) || p.includes('...')) continue;
      // Check colon-separated path pairs like `/path/a:/path/b`
      const subParts = p.split(/(?=:\s*\/)/);
      for (const sub of subParts) {
        const cleanSub = sub.replace(/^:/, '').trim();
        if (cleanSub.startsWith('/') && cleanSub.length >= 2 && !seen.has(cleanSub)) {
          seen.add(cleanSub);
          out.push(cleanSub);
        }
      }
    }
  }

  return out;
}

function loadAllSsotItems(storeDir) {
  const paths = getSsotPaths(storeDir);
  if (existsSync(paths.dbPath)) {
    const db = openDbReadOnly(paths.dbPath);
    try {
      const rows = db.prepare('SELECT * FROM items ORDER BY topic ASC, id ASC').all();
      return {
        paths,
        backend: 'sqlite',
        items: rows.map((row) => ({
          id: String(row.id),
          topic: String(row.topic || 'general'),
          project: String(row.project || row.topic || 'general'),
          category: String(row.category || 'knowledge'),
          title: String(row.title || row.id),
          status: String(row.status || 'confirmed'),
          confirmed: String(row.confirmed || ''),
          source: String(row.source || ''),
          supersedes: String(row.supersedes || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          supersededBy: String(row.superseded_by || '') || null,
          supersededReason: String(row.superseded_reason || '') || null,
          version: String(row.version || '') || null,
          tags: String(row.tags || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          verifyHint: String(row.verify || '') || null,
          body: String(row.body || ''),
          sourceFile: String(row.source_file || ''),
          updatedAt: String(row.updated_at || ''),
        })),
      };
    } finally {
      db.close();
    }
  }

  // Fallback: read directly from Markdown topic files if SQLite index does not exist
  const items = [];
  if (existsSync(paths.topicsDir)) {
    const files = readdirSync(paths.topicsDir).filter((f) => f.endsWith('.md')).sort();
    for (const fileName of files) {
      const stem = basename(fileName, '.md');
      const fullPath = join(paths.topicsDir, fileName);
      const st = statSync(fullPath);
      const parsed = parseTopicMarkdown(readFileSync(fullPath, 'utf8'), stem);
      for (const sec of parsed.sections) {
        const m = sec.meta || {};
        items.push({
          id: sec.id,
          topic: String(m.topic || stem),
          project: String(m.project || stem),
          category: String(m.category || 'knowledge'),
          title: String(m.title || sec.id),
          status: String(m.status || 'confirmed'),
          confirmed: String(m.confirmed || ''),
          source: Array.isArray(m.source) ? m.source.join('\n') : String(m.source || ''),
          supersedes: String(m.supersedes || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          supersededBy: String(m.superseded_by || '') || null,
          supersededReason: String(m.superseded_reason || '') || null,
          version: String(m.version || '') || null,
          tags: String(m.tags || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          verifyHint: String(m.verify || '') || null,
          body: sec.content || '',
          sourceFile: fileName,
          updatedAt: st.mtime.toISOString(),
        });
      }
    }
  }
  return { paths, backend: 'markdown', items };
}

/**
 * Extract structured configuration attributes (ports, URLs, paths, versions, boolean modes)
 * to detect conflicting values on the same setting target.
 */
function extractConfigAttributes(text) {
  const s = String(text || '').normalize('NFKC');
  const attrs = {
    ports: new Set(),
    paths: new Set(),
    versions: new Set(),
    modes: new Set(),
    keys: new Map(), // key -> Set<value>
  };

  // Ports: `:18796`, `port 8080`, `ポート 3000`, `ポート番号: 8080`
  for (const m of s.matchAll(/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::\]):(\d{2,5})\b/gi)) {
    const port = Number(m[1]);
    if (port >= 1 && port <= 65535) attrs.ports.add(String(port));
  }
  for (const m of s.matchAll(/(?:port|ポート(?:番号)?)\s*[:=：は]?\s*(\d{2,5})\b/gi)) {
    const port = Number(m[1]);
    if (port >= 1 && port <= 65535) attrs.ports.add(String(port));
  }
  for (const m of s.matchAll(/(?<!\d):(\d{4,5})(?!\d)/g)) {
    const port = Number(m[1]);
    if (port >= 1024 && port <= 65535) attrs.ports.add(String(port));
  }

  // Versions: `v1.2.3`, `version 2.0`
  for (const m of s.matchAll(/\bv(\d+\.\d+(?:\.\d+)?(?:-[A-Za-z0-9.]+)?)\b/gi)) {
    attrs.versions.add(m[1]);
  }

  // Paths: `/foo/bar`
  for (const m of s.matchAll(/(?:^|[\s(`"'])\/([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+)/g)) {
    attrs.paths.add(`/${m[1].replace(/[.,;'"`)]+$/, '')}`);
  }

  // Boolean / toggle states
  if (/(?:有効|enabled|enable\b|on\b|true\b)/i.test(s)) attrs.modes.add('enabled');
  if (/(?:無効|disabled|disable\b|off\b|false\b|廃止)/i.test(s)) attrs.modes.add('disabled');

  // Explicit key=value or key: value pairs (simple non-secret scalars)
  for (const m of s.matchAll(/\b([a-z][a-z0-9_]{2,28})\s*[:=]\s*([a-z0-9._/-]{1,40})/gi)) {
    const k = m[1].toLowerCase();
    const v = m[2].toLowerCase();
    if (['http', 'https', 'status', 'topic', 'category', 'source', 'confirmed', 'id', 'title'].includes(k)) {
      continue;
    }
    if (!attrs.keys.has(k)) attrs.keys.set(k, new Set());
    attrs.keys.get(k).add(v);
  }

  return attrs;
}

function setsHaveConflict(setA, setB) {
  if (setA.size === 0 || setB.size === 0) return false;
  for (const v of setA) {
    if (!setB.has(v)) return true;
  }
  for (const v of setB) {
    if (!setA.has(v)) return true;
  }
  return false;
}

function detectAttributeConflicts(attrsA, attrsB) {
  const conflicts = [];

  if (setsHaveConflict(attrsA.ports, attrsB.ports)) {
    conflicts.push({
      attribute: 'port',
      candidateValues: [...attrsA.ports],
      existingValues: [...attrsB.ports],
    });
  }
  if (setsHaveConflict(attrsA.versions, attrsB.versions)) {
    conflicts.push({
      attribute: 'version',
      candidateValues: [...attrsA.versions],
      existingValues: [...attrsB.versions],
    });
  }
  if (
    attrsA.modes.size === 1 &&
    attrsB.modes.size === 1 &&
    [...attrsA.modes][0] !== [...attrsB.modes][0]
  ) {
    conflicts.push({
      attribute: 'mode',
      candidateValues: [...attrsA.modes],
      existingValues: [...attrsB.modes],
    });
  }
  for (const [key, valsA] of attrsA.keys.entries()) {
    const valsB = attrsB.keys.get(key);
    if (valsB && setsHaveConflict(valsA, valsB)) {
      conflicts.push({
        attribute: `key:${key}`,
        candidateValues: [...valsA],
        existingValues: [...valsB],
      });
    }
  }
  if (setsHaveConflict(attrsA.paths, attrsB.paths)) {
    // Only report path conflict if they share a parent or basename, to avoid unrelated path noise
    const parentA = new Set([...attrsA.paths].map((p) => dirname(p)));
    const parentB = new Set([...attrsB.paths].map((p) => dirname(p)));
    const baseA = new Set([...attrsA.paths].map((p) => basename(p)));
    const baseB = new Set([...attrsB.paths].map((p) => basename(p)));
    const sharesContext =
      [...parentA].some((d) => parentB.has(d)) ||
      [...baseA].some((b) => baseB.has(b));
    if (sharesContext) {
      conflicts.push({
        attribute: 'path',
        candidateValues: [...attrsA.paths],
        existingValues: [...attrsB.paths],
      });
    }
  }

  return conflicts;
}

const VERIFY_DEADLINE_RE = /(?:verify_due|expires)\s*:\s*(\d{4}-\d{2}-\d{2})|期限\s*[:：]\s*(\d{4}-\d{2}-\d{2})/i;

function extractVerifyDeadline(verifyHint) {
  if (!verifyHint) return null;
  const m = String(verifyHint).match(VERIFY_DEADLINE_RE);
  if (!m) return null;
  const dateStr = m[1] || m[2] || '';
  const ms = parseDateMs(dateStr);
  return ms !== null ? { dateStr, ms } : null;
}

// ---------- 1. auditSsotStore (Muse #1) ----------

/**
 * Audit Tier 1 SSOT store for unconfirmed items, stale entries, broken source paths,
 * missing verify hints, and duplicate/conflicting active pairs.
 */
export function auditSsotStore(storeDir, options = {}) {
  const {
    staleDays = DEFAULT_STALE_DAYS,
    duplicateThreshold = DEFAULT_DUPLICATE_THRESHOLD,
    now = Date.now(),
    includeSuperseded = false,
  } = options;

  const { items, backend, paths } = loadAllSsotItems(storeDir);
  const nowMs = parseDateMs(now) ?? Date.now();
  const msPerDay = 24 * 60 * 60 * 1000;

  const unconfirmedItems = [];
  const staleItems = [];
  const brokenSources = [];
  const missingVerifyHints = [];
  const verifyOverdueItems = [];
  const activeItems = [];

  for (const item of items) {
    const isSupersededOrDeprecated = ACTIVE_EXCLUDED_STATUSES.has(item.status);
    if (!isSupersededOrDeprecated) {
      activeItems.push(item);
    }

    // 1) Unconfirmed inventory
    if (!DETERMINED_STATUSES.has(item.status)) {
      unconfirmedItems.push({
        id: item.id,
        topic: item.topic,
        title: item.title,
        status: item.status,
        confirmed: item.confirmed,
        sourceFile: item.sourceFile,
      });
    }

    // 2) Stale items
    if (!isSupersededOrDeprecated || includeSuperseded) {
      const updatedMs = parseDateMs(item.updatedAt);
      const confirmedMs = parseDateMs(item.confirmed);
      const candidateAges = [];
      if (updatedMs !== null) candidateAges.push((nowMs - updatedMs) / msPerDay);
      if (confirmedMs !== null) candidateAges.push((nowMs - confirmedMs) / msPerDay);
      const ageDays = candidateAges.length > 0 ? Math.max(...candidateAges) : 0;

      if (ageDays >= staleDays) {
        staleItems.push({
          id: item.id,
          topic: item.topic,
          title: item.title,
          status: item.status,
          confirmed: item.confirmed,
          updatedAt: item.updatedAt,
          ageDays: Math.floor(ageDays),
          sourceFile: item.sourceFile,
        });
      }
    }

    // 3) Broken source paths
    if (!isSupersededOrDeprecated || includeSuperseded) {
      const localPaths = extractLocalPathsFromSource(item.source);
      const missingPaths = localPaths.filter((p) => !existsSync(p));
      if (missingPaths.length > 0) {
        brokenSources.push({
          id: item.id,
          topic: item.topic,
          title: item.title,
          source: item.source,
          missingPaths,
          sourceFile: item.sourceFile,
        });
      }
    }

    // 4) Missing verify hints for critical categories
    if (
      !isSupersededOrDeprecated &&
      VERIFY_REQUIRED_CATEGORIES.has(item.category) &&
      (!item.verifyHint || !String(item.verifyHint).trim())
    ) {
      missingVerifyHints.push({
        id: item.id,
        topic: item.topic,
        category: item.category,
        title: item.title,
        sourceFile: item.sourceFile,
      });
    }

    // 4b) Verify deadline overdue (verify_due / expires / 期限)
    if ((!isSupersededOrDeprecated || includeSuperseded) && item.verifyHint) {
      const deadline = extractVerifyDeadline(item.verifyHint);
      if (deadline && nowMs > deadline.ms) {
        const overdueDays = Math.floor((nowMs - deadline.ms) / msPerDay);
        verifyOverdueItems.push({
          id: item.id,
          topic: item.topic,
          category: item.category,
          title: item.title,
          verifyHint: item.verifyHint,
          deadlineDate: deadline.dateStr,
          overdueDays,
          sourceFile: item.sourceFile,
        });
      }
    }
  }

  // 5) Duplicate / conflicting active pairs
  const preparedActive = activeItems.map((item) => ({
    item,
    normTitle: normalizeForCompare(item.title),
    titleTokens: extractImportantTokens(item.title),
    allTokens: extractImportantTokens(`${item.title} ${item.body}`),
  }));

  const duplicateGroups = [];
  for (let i = 0; i < preparedActive.length; i += 1) {
    for (let j = i + 1; j < preparedActive.length; j += 1) {
      const a = preparedActive[i];
      const b = preparedActive[j];
      const exactTitle =
        a.normTitle.length >= 4 && a.normTitle === b.normTitle;
      const titleSim = computeTokenSimilarity(a.titleTokens, b.titleTokens);
      const fullSim = computeTokenSimilarity(a.allTokens, b.allTokens);
      const score = exactTitle
        ? 1.0
        : Math.max(titleSim.combined, fullSim.jaccard, fullSim.combined * 0.9);

      if (score >= duplicateThreshold) {
        duplicateGroups.push({
          similarity: Number(score.toFixed(4)),
          titleSimilarity: titleSim.jaccard,
          contentJaccard: fullSim.jaccard,
          sharedTokens: fullSim.shared.slice(0, 12),
          sameTopic: a.item.topic === b.item.topic,
          items: [
            { id: a.item.id, topic: a.item.topic, title: a.item.title, status: a.item.status },
            { id: b.item.id, topic: b.item.topic, title: b.item.title, status: b.item.status },
          ],
        });
      }
    }
  }
  duplicateGroups.sort((x, y) => y.similarity - x.similarity);

  const issueCount =
    unconfirmedItems.length +
    staleItems.length +
    brokenSources.length +
    missingVerifyHints.length +
    verifyOverdueItems.length +
    duplicateGroups.length;

  return {
    storeDir: paths.storeDir,
    backend,
    auditedAt: new Date(nowMs).toISOString(),
    staleDays,
    duplicateThreshold,
    totalItems: items.length,
    activeItems: activeItems.length,
    issueCount,
    unconfirmedItems,
    staleItems,
    brokenSources,
    missingVerifyHints,
    verifyOverdueItems,
    duplicateGroups,
  };
}

// ---------- 2. inspectSsotCandidate (Muse #6) ----------

/**
 * Inspect a candidate Tier 1 SSOT decision before writing it.
 * Detects raw secrets, prompt injection patterns, near duplicates,
 * and likely missing `supersedes` entries (same topic/target, different config value).
 */
export function inspectSsotCandidate(storeDir, candidate = {}, options = {}) {
  const { duplicateThreshold = DEFAULT_DUPLICATE_THRESHOLD } = options;

  const candidateId = candidate.id ? String(candidate.id).trim() : '';
  const candidateTitle = String(candidate.title || '').trim();
  const candidateSummary = String(candidate.summary || '').trim();
  const candidateTopic = candidate.topic
    ? normalizeTopicSlug(candidate.topic, 'general')
    : 'general';
  const candidateSupersedes = new Set(
    Array.isArray(candidate.supersedes)
      ? candidate.supersedes.map((s) => String(s || '').trim()).filter(Boolean)
      : String(candidate.supersedes || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
  );

  // Secret & injection checks
  const fieldsToScan = [
    ['title', candidateTitle],
    ['summary', candidateSummary],
    ['source', String(candidate.source || '')],
    ['verifyHint', String(candidate.verifyHint || '')],
  ];

  const secretFields = [];
  const injectionFields = [];

  for (const [field, value] of fieldsToScan) {
    if (!value) continue;
    const redacted = redactSecrets(value);
    if (redacted.spans > 0 || redacted.text !== value) {
      secretFields.push(field);
    }
    if (INJECTION_RE.test(value)) {
      injectionFields.push(field);
    }
  }

  const hasRawSecret = secretFields.length > 0;
  const hasInjectionPattern = injectionFields.length > 0;

  // Compare against existing active items
  const { items } = loadAllSsotItems(storeDir);
  const activeItems = items.filter(
    (it) => !ACTIVE_EXCLUDED_STATUSES.has(it.status) && it.id !== candidateId,
  );

  const candNormTitle = normalizeForCompare(candidateTitle);
  const candTitleTokens = extractImportantTokens(candidateTitle);
  const candAllTokens = extractImportantTokens(`${candidateTitle} ${candidateSummary}`);
  const candAttrs = extractConfigAttributes(`${candidateTitle}\n${candidateSummary}`);

  const exactOrNearDuplicates = [];
  const suggestedSupersedes = [];

  for (const existing of activeItems) {
    const sameTopic = existing.topic === candidateTopic;
    const exNormTitle = normalizeForCompare(existing.title);
    const exTitleTokens = extractImportantTokens(existing.title);
    const exAllTokens = extractImportantTokens(`${existing.title} ${existing.body}`);

    const exactTitle = candNormTitle.length >= 4 && candNormTitle === exNormTitle;
    const titleSim = computeTokenSimilarity(candTitleTokens, exTitleTokens);
    const fullSim = computeTokenSimilarity(candAllTokens, exAllTokens);
    const simScore = exactTitle
      ? 1.0
      : Math.max(titleSim.combined, fullSim.jaccard, fullSim.combined * 0.9);

    const exAttrs = extractConfigAttributes(`${existing.title}\n${existing.body}`);
    const conflicts = detectAttributeConflicts(candAttrs, exAttrs);

    const sharesTarget =
      exactTitle ||
      titleSim.coverage >= 0.45 ||
      fullSim.coverage >= 0.45 ||
      fullSim.shared.length >= 2;

    if (
      conflicts.length > 0 &&
      (sameTopic || simScore >= 0.5) &&
      sharesTarget &&
      !candidateSupersedes.has(existing.id)
    ) {
      suggestedSupersedes.push({
        id: existing.id,
        topic: existing.topic,
        title: existing.title,
        similarity: Number(simScore.toFixed(4)),
        sameTopic,
        conflicts,
        reason: `Conflicting ${conflicts.map((c) => c.attribute).join(', ')} on similar ${sameTopic ? 'same-topic ' : ''}item`,
      });
    } else if (simScore >= duplicateThreshold && !candidateSupersedes.has(existing.id)) {
      exactOrNearDuplicates.push({
        id: existing.id,
        topic: existing.topic,
        title: existing.title,
        status: existing.status,
        similarity: Number(simScore.toFixed(4)),
        sameTopic,
        sharedTokens: fullSim.shared.slice(0, 10),
      });
    }
  }

  exactOrNearDuplicates.sort((a, b) => ySort(a, b));
  suggestedSupersedes.sort((a, b) => {
    if (a.sameTopic !== b.sameTopic) return a.sameTopic ? -1 : 1;
    return b.similarity - a.similarity;
  });

  const warnings = [];
  if (hasRawSecret) {
    warnings.push(`Raw secret pattern detected in fields: ${secretFields.join(', ')}`);
  }
  if (hasInjectionPattern) {
    warnings.push(`Prompt injection pattern detected in fields: ${injectionFields.join(', ')}`);
  }
  if (exactOrNearDuplicates.length > 0) {
    warnings.push(`Found ${exactOrNearDuplicates.length} exact/near-duplicate active item(s)`);
  }
  if (suggestedSupersedes.length > 0) {
    warnings.push(
      `Found ${suggestedSupersedes.length} potential missing supersedes target(s): ${suggestedSupersedes.map((s) => s.id).join(', ')}`,
    );
  }

  return {
    ok: !hasRawSecret && !hasInjectionPattern,
    warnings,
    hasRawSecret,
    secretFields,
    hasInjectionPattern,
    injectionFields,
    exactOrNearDuplicates,
    suggestedSupersedes,
  };
}

function ySort(a, b) {
  if (a.sameTopic !== b.sameTopic) return a.sameTopic ? -1 : 1;
  return b.similarity - a.similarity;
}

// ---------- 3. inspectIngestionLag (Muse #2) ----------

function getTableColumns(db, tableName) {
  try {
    const rows = db.prepare(`PRAGMA table_info(${tableName})`).all();
    return new Set(rows.map((r) => String(r.name)));
  } catch {
    return new Set();
  }
}

function readSubagentIdsFromStateDb(stateDbPath) {
  const subagentIds = new Set();
  const parentThreads = new Map(); // threadId -> updatedAtMs
  if (!stateDbPath || !existsSync(stateDbPath)) {
    return { checked: false, subagentIds, parentThreads };
  }
  let db;
  try {
    db = openDbReadOnly(stateDbPath);
    const cols = getTableColumns(db, 'orchestration_v2_projection_threads');
    if (!cols.has('thread_id') || !cols.has('payload_json')) {
      return { checked: false, subagentIds, parentThreads };
    }
    const rows = db
      .prepare('SELECT thread_id, payload_json FROM orchestration_v2_projection_threads')
      .all();
    for (const r of rows) {
      const tid = String(r.thread_id || '').trim();
      if (!tid) continue;
      let payload = {};
      try {
        payload = JSON.parse(String(r.payload_json || '{}')) || {};
      } catch {
        payload = {};
      }
      if (payload.deletedAt) continue;
      if (payload.lineage?.parentThreadId || payload.isSubagent) {
        subagentIds.add(tid);
        continue;
      }
      const updatedMs = parseDateMs(payload.updatedAt || payload.createdAt || null);
      parentThreads.set(tid, updatedMs);
    }
    return { checked: true, subagentIds, parentThreads };
  } catch {
    return { checked: false, subagentIds, parentThreads };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  }
}

function readParentThreadsFromHistoryDb(historyDbPath, knownSubagentIds) {
  const parentThreads = new Map(); // threadId -> latestMs
  let excludedSubagentCount = 0;

  if (!historyDbPath || !existsSync(historyDbPath)) {
    return { checked: false, parentThreads, excludedSubagentCount };
  }

  let db;
  try {
    db = openDbReadOnly(historyDbPath);
    const msgCols = getTableColumns(db, 'messages');
    if (!msgCols.has('thread_id')) {
      return { checked: false, parentThreads, excludedSubagentCount };
    }

    // Check optional metadata / threads table for subagent markers
    const subagentsFromHistory = new Set();
    const threadCols = getTableColumns(db, 'threads');
    if (threadCols.has('thread_id')) {
      const parentCol = threadCols.has('parent_thread_id')
        ? 'parent_thread_id'
        : threadCols.has('parentThreadId')
          ? 'parentThreadId'
          : null;
      const isSubCol = threadCols.has('is_subagent')
        ? 'is_subagent'
        : threadCols.has('isSubagent')
          ? 'isSubagent'
          : null;
      const selectCols = ['thread_id'];
      if (parentCol) selectCols.push(parentCol);
      if (isSubCol) selectCols.push(isSubCol);
      if (parentCol || isSubCol) {
        const tRows = db.prepare(`SELECT ${selectCols.join(', ')} FROM threads`).all();
        for (const tr of tRows) {
          const tid = String(tr.thread_id || '').trim();
          if (!tid) continue;
          if ((parentCol && tr[parentCol]) || (isSubCol && Number(tr[isSubCol]) === 1)) {
            subagentsFromHistory.add(tid);
          }
        }
      }
    }

    const tsCol = msgCols.has('updated_at')
      ? 'updated_at'
      : msgCols.has('created_at')
        ? 'created_at'
        : null;
    const extraSubCol = msgCols.has('is_subagent')
      ? 'is_subagent'
      : msgCols.has('parent_thread_id')
        ? 'parent_thread_id'
        : null;

    const sql = tsCol
      ? `SELECT thread_id, MAX(${tsCol}) AS latest_ts${extraSubCol ? `, MAX(${extraSubCol}) AS sub_flag` : ''} FROM messages GROUP BY thread_id`
      : `SELECT DISTINCT thread_id${extraSubCol ? `, ${extraSubCol} AS sub_flag` : ''} FROM messages`;

    const rows = db.prepare(sql).all();
    for (const r of rows) {
      const tid = String(r.thread_id || '').trim();
      if (!tid) continue;
      const isSub =
        knownSubagentIds.has(tid) ||
        subagentsFromHistory.has(tid) ||
        (extraSubCol === 'is_subagent' && Number(r.sub_flag) === 1) ||
        (extraSubCol === 'parent_thread_id' && Boolean(r.sub_flag));
      if (isSub) {
        excludedSubagentCount += 1;
        continue;
      }
      const ms = tsCol ? parseDateMs(r.latest_ts) : null;
      parentThreads.set(tid, ms);
    }
    return { checked: true, parentThreads, excludedSubagentCount };
  } catch {
    return { checked: false, parentThreads, excludedSubagentCount };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Diagnose Tier 2 ingestion lag and missing parent threads without mutating any DB.
 */
export function inspectIngestionLag(storeDir, options = {}) {
  const { historyDbPath = null, stateDbPath = null } = options;
  const episodesDbPath = getEpisodesDbPath(storeDir);

  const episodeThreadIds = new Set();
  let latestEpisodeMs = null;

  if (existsSync(episodesDbPath)) {
    let db;
    try {
      db = openDbReadOnly(episodesDbPath);
      const cols = getTableColumns(db, 'episodes');
      if (cols.has('thread_id')) {
        const rows = db
          .prepare('SELECT DISTINCT thread_id, updated_at, ingested_at FROM episodes')
          .all();
        for (const r of rows) {
          const tid = String(r.thread_id || '').trim();
          if (tid) episodeThreadIds.add(tid);
          const uMs = parseDateMs(r.updated_at);
          const iMs = parseDateMs(r.ingested_at);
          for (const ms of [uMs, iMs]) {
            if (ms !== null && (latestEpisodeMs === null || ms > latestEpisodeMs)) {
              latestEpisodeMs = ms;
            }
          }
        }
      }
    } finally {
      if (db) {
        try {
          db.close();
        } catch {
          // ignore
        }
      }
    }
  }

  const stateInfo = readSubagentIdsFromStateDb(stateDbPath);
  const historyInfo = readParentThreadsFromHistoryDb(historyDbPath, stateInfo.subagentIds);

  // Merge source parent threads (history DB preferred for message timestamps; state DB fills gaps)
  const sourceParentThreads = new Map();
  for (const [tid, ms] of stateInfo.parentThreads.entries()) {
    sourceParentThreads.set(tid, ms);
  }
  for (const [tid, ms] of historyInfo.parentThreads.entries()) {
    const prev = sourceParentThreads.get(tid);
    if (prev === undefined || (ms !== null && (prev === null || ms > prev))) {
      sourceParentThreads.set(tid, ms);
    }
  }

  let latestSourceMs = null;
  const missingThreadIds = [];
  for (const [tid, ms] of sourceParentThreads.entries()) {
    if (ms !== null && (latestSourceMs === null || ms > latestSourceMs)) {
      latestSourceMs = ms;
    }
    if (!episodeThreadIds.has(tid)) {
      missingThreadIds.push(tid);
    }
  }
  missingThreadIds.sort();

  const lagSeconds =
    latestSourceMs !== null && latestEpisodeMs !== null
      ? Math.max(0, Math.round((latestSourceMs - latestEpisodeMs) / 1000))
      : null;

  const excludedSubagentCount = Math.max(
    stateInfo.subagentIds.size,
    historyInfo.excludedSubagentCount,
  );

  return {
    storeDir: resolve(storeDir),
    episodesDbExists: existsSync(episodesDbPath),
    sourcesChecked: {
      historyDb: historyInfo.checked,
      stateDb: stateInfo.checked,
    },
    episodeThreadCount: episodeThreadIds.size,
    sourceParentThreadCount: sourceParentThreads.size,
    excludedSubagentCount,
    missingThreadCount: missingThreadIds.length,
    missingThreadIds,
    latestEpisodeAt: latestEpisodeMs !== null ? new Date(latestEpisodeMs).toISOString() : null,
    latestSourceAt: latestSourceMs !== null ? new Date(latestSourceMs).toISOString() : null,
    lagSeconds,
  };
}

// ---------- 4. Backup, Restore & Reactivate (Muse #5) ----------

function backupSqliteWithVacuum(srcDbPath, destDbPath) {
  mkdirSync(dirname(destDbPath), { recursive: true, mode: 0o700 });
  if (existsSync(destDbPath)) unlinkSync(destDbPath);
  const db = new DatabaseSync(srcDbPath, { readOnly: false });
  try {
    db.exec('PRAGMA busy_timeout=5000');
    db.exec(`VACUUM INTO '${escapeSqlStringLiteral(resolve(destDbPath))}'`);
  } finally {
    db.close();
  }
  safeChmod(destDbPath, 0o600);
}

function getSqliteTableCount(dbPath, tableName) {
  if (!existsSync(dbPath)) return 0;
  let db;
  try {
    db = openDbReadOnly(dbPath);
    const row = db.prepare(`SELECT COUNT(*) AS cnt FROM ${tableName}`).get();
    return Number(row?.cnt || 0);
  } catch {
    return 0;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  }
}

function makeBackupTimestampName() {
  const now = new Date();
  const stamp = now.toISOString().replace(/[:.]/g, '').replace('Z', '');
  const rand = Math.random().toString(36).slice(2, 6);
  return `${BACKUP_DIR_PREFIX}${stamp}-${rand}`;
}

function listBackupDirs(backupRootDir) {
  if (!existsSync(backupRootDir)) return [];
  const entries = readdirSync(backupRootDir, { withFileTypes: true });
  return entries
    .filter((e) => e.isDirectory() && e.name.startsWith(BACKUP_DIR_PREFIX))
    .map((e) => {
      const fullPath = join(backupRootDir, e.name);
      const manifestPath = join(fullPath, BACKUP_MANIFEST_NAME);
      let createdAt = 0;
      if (existsSync(manifestPath)) {
        try {
          const m = JSON.parse(readFileSync(manifestPath, 'utf8'));
          createdAt = parseDateMs(m.createdAt) ?? 0;
        } catch {
          createdAt = 0;
        }
      }
      if (!createdAt) {
        try {
          createdAt = statSync(fullPath).mtimeMs;
        } catch {
          createdAt = 0;
        }
      }
      return { name: e.name, path: fullPath, createdAt };
    })
    .sort((a, b) => b.createdAt - a.createdAt || b.name.localeCompare(a.name));
}

function rotateBackups(backupRootDir, keepLast) {
  const limit = Math.max(1, Number(keepLast) || DEFAULT_KEEP_LAST_BACKUPS);
  const dirs = listBackupDirs(backupRootDir);
  const rotatedDirs = [];
  for (let i = limit; i < dirs.length; i += 1) {
    rmSync(dirs[i].path, { recursive: true, force: true });
    rotatedDirs.push(dirs[i].path);
  }
  return rotatedDirs;
}

/**
 * Create a consistent online snapshot backup of a store directory.
 * Uses `withStoreLock` + SQLite `VACUUM INTO` so WAL-mode stores are snapshotted safely.
 * Records SHA-256 checksums and counts in `BACKUP_MANIFEST.json` (0600/0700).
 */
export async function createStoreBackup(storeDir, backupDir, options = {}) {
  const { keepLast = DEFAULT_KEEP_LAST_BACKUPS, allowProtectedPaths = false } = options;
  const srcRoot = assertSafeStoreDir(storeDir, { allowProtectedPaths });
  const backupRoot = resolve(backupDir);

  mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
  safeChmod(backupRoot, 0o700);

  const snapshotName = makeBackupTimestampName();
  const snapshotDir = join(backupRoot, snapshotName);

  const doSnapshot = async () => {
    mkdirSync(snapshotDir, { recursive: true, mode: 0o700 });
    safeChmod(snapshotDir, 0o700);

    const backedUpFiles = [];
    const recordFile = (relPath) => {
      const fullPath = join(snapshotDir, relPath);
      if (!existsSync(fullPath)) return;
      safeChmod(fullPath, 0o600);
      const st = statSync(fullPath);
      backedUpFiles.push({
        path: relPath.replace(/\\/g, '/'),
        size: st.size,
        sha256: sha256File(fullPath),
      });
    };

    // 1. SQLite DBs via VACUUM INTO (consistent under WAL writes)
    const ssotDbRel = join('ssot', 'ssot.sqlite');
    const srcSsotDb = join(srcRoot, ssotDbRel);
    if (existsSync(srcSsotDb)) {
      backupSqliteWithVacuum(srcSsotDb, join(snapshotDir, ssotDbRel));
      recordFile(ssotDbRel);
    }

    const epDbRel = 'episodes.sqlite';
    const srcEpDb = join(srcRoot, epDbRel);
    if (existsSync(srcEpDb)) {
      backupSqliteWithVacuum(srcEpDb, join(snapshotDir, epDbRel));
      recordFile(epDbRel);
    }

    // 2. SSOT Markdown topic files
    const srcTopicsDir = join(srcRoot, 'ssot', 'topics');
    if (existsSync(srcTopicsDir)) {
      const destTopicsDir = join(snapshotDir, 'ssot', 'topics');
      mkdirSync(destTopicsDir, { recursive: true, mode: 0o700 });
      safeChmod(destTopicsDir, 0o700);
      const mdFiles = readdirSync(srcTopicsDir).filter((f) => f.endsWith('.md')).sort();
      for (const f of mdFiles) {
        const rel = join('ssot', 'topics', f);
        copyFileSync(join(srcTopicsDir, f), join(snapshotDir, rel));
        recordFile(rel);
      }
    }

    // 3. Root metadata & optional .bpack / .bfacts files
    const rootEntries = existsSync(srcRoot) ? readdirSync(srcRoot, { withFileTypes: true }) : [];
    const rootCopySet = new Set(['thread-policy.json', 'episodes-meta.json', 'tuning-profile.json']);
    for (const entry of rootEntries) {
      if (!entry.isFile()) continue;
      const name = entry.name;
      if (
        rootCopySet.has(name) ||
        name.endsWith('.bpack') ||
        name.endsWith('.bfacts') ||
        name.endsWith('.btomb') ||
        name.endsWith('.bwal')
      ) {
        copyFileSync(join(srcRoot, name), join(snapshotDir, name));
        recordFile(name);
      }
    }

    // Sort manifest entries deterministically
    backedUpFiles.sort((a, b) => a.path.localeCompare(b.path));

    const stats = {
      ssotItems: getSqliteTableCount(join(snapshotDir, ssotDbRel), 'items'),
      episodes: getSqliteTableCount(join(snapshotDir, epDbRel), 'episodes'),
      markdownTopicFiles: backedUpFiles.filter((f) => f.path.startsWith('ssot/topics/') && f.path.endsWith('.md')).length,
      totalFiles: backedUpFiles.length,
    };

    const manifest = {
      version: 1,
      createdAt: new Date().toISOString(),
      sourceStoreDir: srcRoot,
      backupName: snapshotName,
      stats,
      files: backedUpFiles,
    };

    const manifestPath = join(snapshotDir, BACKUP_MANIFEST_NAME);
    writeJsonAtomic(manifestPath, manifest, { mode: 0o600 });
    safeChmod(manifestPath, 0o600);

    const rotatedDirs = rotateBackups(backupRoot, keepLast);
    return { backupPath: snapshotDir, manifestPath, manifest, rotatedDirs };
  };

  let lockOutcome = null;
  for (let attempt = 0; attempt < 25; attempt += 1) {
    lockOutcome = await withStoreLock(srcRoot, 'store-backup', doSnapshot);
    if (!lockOutcome.skipped) return lockOutcome.result;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Could not acquire store lock for backup in ${srcRoot}`);
}

/**
 * Verify all SHA-256 checksums in `BACKUP_MANIFEST.json` and restore atomically to `targetStoreDir`.
 * Rejects tampered/corrupt backups BEFORE modifying `targetStoreDir`.
 */
export function restoreStoreBackup(backupDir, targetStoreDir, options = {}) {
  const { allowProtectedPaths = false } = options;
  const srcBackup = resolve(backupDir);
  const targetRoot = assertSafeStoreDir(targetStoreDir, { allowProtectedPaths });

  const manifestPath = join(srcBackup, BACKUP_MANIFEST_NAME);
  if (!existsSync(manifestPath)) {
    throw new Error(`Backup manifest not found: ${manifestPath}`);
  }

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    throw new Error(`Backup manifest is invalid JSON: ${err.message}`);
  }

  if (!manifest || !Array.isArray(manifest.files)) {
    throw new Error('Backup manifest is missing files list');
  }

  // Phase 1: strictly verify every file checksum BEFORE touching targetStoreDir
  for (const entry of manifest.files) {
    const rel = String(entry.path || '');
    if (!rel || rel.startsWith('/') || rel.includes('..')) {
      throw new Error(`Invalid relative path in backup manifest: ${rel}`);
    }
    const filePath = join(srcBackup, rel);
    if (!existsSync(filePath)) {
      throw new Error(`Backup integrity error: missing file ${rel}`);
    }
    const actualSha = sha256File(filePath);
    if (actualSha !== entry.sha256) {
      throw new Error(`Backup integrity error: SHA-256 mismatch for ${rel}`);
    }
  }

  // Phase 2: stage verified files into a sibling staging dir
  const parentDir = dirname(targetRoot);
  mkdirSync(parentDir, { recursive: true });
  const stageDir = join(parentDir, `.restore-stage-${process.pid}-${Date.now()}`);
  mkdirSync(stageDir, { recursive: true, mode: 0o700 });
  safeChmod(stageDir, 0o700);

  try {
    for (const entry of manifest.files) {
      const srcFile = join(srcBackup, entry.path);
      const dstFile = join(stageDir, entry.path);
      mkdirSync(dirname(dstFile), { recursive: true, mode: 0o700 });
      safeChmod(dirname(dstFile), 0o700);
      copyFileSync(srcFile, dstFile);
      safeChmod(dstFile, 0o600);
    }

    // Remove any stale WAL/SHM files in target before moving staged DBs
    const prevTarget = existsSync(targetRoot)
      ? join(parentDir, `.restore-prev-${process.pid}-${Date.now()}`)
      : null;

    if (prevTarget) {
      renameSync(targetRoot, prevTarget);
    }
    try {
      renameSync(stageDir, targetRoot);
    } catch (swapErr) {
      if (prevTarget && existsSync(prevTarget) && !existsSync(targetRoot)) {
        renameSync(prevTarget, targetRoot);
      }
      throw swapErr;
    }
    if (prevTarget && existsSync(prevTarget)) {
      rmSync(prevTarget, { recursive: true, force: true });
    }

    return {
      restored: true,
      targetStoreDir: targetRoot,
      backupName: manifest.backupName || basename(srcBackup),
      filesRestored: manifest.files.length,
      stats: manifest.stats || {},
    };
  } catch (err) {
    if (existsSync(stageDir)) {
      rmSync(stageDir, { recursive: true, force: true });
    }
    throw err;
  }
}

function findSectionAcrossTopics(topicsDir, targetId) {
  if (!existsSync(topicsDir)) return null;
  const files = readdirSync(topicsDir).filter((f) => f.endsWith('.md')).sort();
  for (const fileName of files) {
    const stem = basename(fileName, '.md');
    const filePath = join(topicsDir, fileName);
    const parsed = parseTopicMarkdown(readFileSync(filePath, 'utf8'), stem);
    const index = parsed.sections.findIndex((s) => s.id === targetId);
    if (index >= 0) {
      return { fileName, stem, filePath, parsed, index };
    }
  }
  return null;
}

function openSsotDbRw(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode=WAL');
  db.exec('PRAGMA synchronous=NORMAL');
  db.exec('PRAGMA busy_timeout=3000');
  return db;
}

/**
 * Safely reactivate a mistakenly superseded/deprecated Tier 1 SSOT item.
 * Restores `status: confirmed` in the Markdown source of truth, appends an audit note,
 * and re-syncs SQLite metadata + FTS5 tables.
 */
export async function reactivateSupersededSsot(
  storeDir,
  targetId,
  { reason = 'Manual reactivation' } = {},
) {
  const cleanId = String(targetId || '').trim();
  if (!cleanId) {
    throw new Error('targetId is required for reactivateSupersededSsot');
  }
  const cleanReason = redactSecrets(String(reason || 'Manual reactivation').replace(/[\r\n]+/g, ' ').trim()).text;
  const paths = getSsotPaths(storeDir);

  if (!existsSync(paths.topicsDir)) {
    throw new Error(`SSOT topics directory not found: ${paths.topicsDir}`);
  }

  let lockOutcome = null;
  for (let attempt = 0; attempt < 25; attempt += 1) {
    lockOutcome = await withStoreLock(paths.ssotDir, 'ssot-reactivate', async () => {
      const loc = findSectionAcrossTopics(paths.topicsDir, cleanId);
      if (!loc) {
        throw new Error(`SSOT item not found: ${cleanId}`);
      }

      const sec = loc.parsed.sections[loc.index];
      const previousStatus = String(sec.meta.status || 'confirmed');
      const previousSupersededBy = sec.meta.superseded_by || null;
      const previousReason = sec.meta.superseded_reason || null;

      sec.meta.status = 'confirmed';
      sec.meta.confirmed = todayIsoDate();
      delete sec.meta.superseded_by;
      delete sec.meta.superseded_reason;

      const auditNote = `- [reactivated ${todayIsoDate()}]: ${cleanReason} (previous status: ${previousStatus}${previousSupersededBy ? `, superseded_by: ${previousSupersededBy}` : ''}${previousReason ? `, reason: ${previousReason}` : ''})`;
      sec.content = sec.content ? `${sec.content.trim()}\n\n${auditNote}` : auditNote;

      writeFileAtomic(
        loc.filePath,
        serializeTopicMarkdown(loc.parsed, loc.stem),
        { mode: 0o600 },
      );

      // Re-sync this section into ssot.sqlite + FTS5
      const db = openSsotDbRw(paths.dbPath);
      try {
        const nowIso = new Date().toISOString();
        const topic = normalizeTopicSlug(sec.meta.topic || sec.meta.project || loc.stem, loc.stem);
        const project = String(sec.meta.project || topic);
        const title = String(sec.meta.title || cleanId);
        const tags = Array.isArray(sec.meta.tags)
          ? sec.meta.tags.join(', ')
          : String(sec.meta.tags || '');
        const hash = createHash('sha256')
          .update(`${cleanId}\nreactivated\n${nowIso}\n${sec.content}`, 'utf8')
          .digest('hex');

        db.exec('BEGIN IMMEDIATE');
        try {
          db.prepare(`
            UPDATE items
            SET status = 'confirmed',
                confirmed = ?,
                superseded_by = '',
                superseded_reason = '',
                body = ?,
                hash = ?,
                updated_at = ?
            WHERE id = ?
          `).run(sec.meta.confirmed, sec.content, hash, nowIso, cleanId);

          db.prepare('DELETE FROM items_fts WHERE id = ?').run(cleanId);
          db.prepare('DELETE FROM items_fts_trigram WHERE id = ?').run(cleanId);
          db.prepare(
            'INSERT INTO items_fts (id, title, body, tags, topic) VALUES (?, ?, ?, ?, ?)',
          ).run(cleanId, title, sec.content, tags, `${topic} ${project}`);
          db.prepare(
            'INSERT INTO items_fts_trigram (id, title, body, tags, topic) VALUES (?, ?, ?, ?, ?)',
          ).run(cleanId, title, sec.content, tags, `${topic} ${project}`);
          db.exec('COMMIT');
        } catch (dbErr) {
          try {
            db.exec('ROLLBACK');
          } catch {
            // ignore
          }
          throw dbErr;
        }

        const updatedRow = db.prepare('SELECT * FROM items WHERE id = ?').get(cleanId);
        return {
          previousStatus,
          previousSupersededBy,
          previousReason,
          item: updatedRow
            ? {
                id: String(updatedRow.id),
                topic: String(updatedRow.topic),
                title: String(updatedRow.title),
                status: String(updatedRow.status),
                confirmed: String(updatedRow.confirmed),
                supersededBy: String(updatedRow.superseded_by || '') || null,
                supersededReason: String(updatedRow.superseded_reason || '') || null,
                body: String(updatedRow.body || ''),
                sourceFile: String(updatedRow.source_file || ''),
                updatedAt: String(updatedRow.updated_at || ''),
              }
            : null,
        };
      } finally {
        db.close();
      }
    });
    if (!lockOutcome.skipped) return lockOutcome.result;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Could not acquire SSOT store lock in ${paths.ssotDir}`);
}

export {
  BACKUP_MANIFEST_NAME,
  DEFAULT_DUPLICATE_THRESHOLD,
  DEFAULT_KEEP_LAST_BACKUPS,
  DEFAULT_STALE_DAYS,
  relative,
};