/**
 * Tier 1: Authoritative SSOT Memory Store (Markdown + SQLite FTS5)
 *
 * - Human-readable Markdown files under `<storeDir>/ssot/topics/<topic>.md` are the SSOT.
 * - `<storeDir>/ssot/ssot.sqlite` provides fast FTS5 (`unicode61` + `trigram`) + metadata indexing.
 * - Supports idempotent migration from legacy `kb-project` Markdown files (55+ items),
 *   explicit `recordDecision`, `supersedeDecision`, secret redaction, and prompt-injection blocking.
 * - Zero external npm dependencies (Node 24 built-in `node:sqlite`).
 */

import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { assertSafeStoreDir } from './bridge/store.mjs';
import { expandQueryTerms } from './lexical-expander.mjs';
import { withStoreLock, writeFileAtomic } from './store-lock.mjs';
import { redactSecrets } from './vendor/t3-history.mjs';

const VALID_STATUSES = new Set([
  'confirmed',
  'superseded',
  'deprecated',
  'unverified',
  'inferred',
]);

const VALID_CATEGORIES = new Set([
  'decision',
  'environment',
  'policy',
  'failure',
  'architecture',
  'knowledge',
  'config',
  'constraint',
]);

const KNOWN_META_KEYS = new Set([
  'id',
  'project',
  'topic',
  'category',
  'title',
  'status',
  'confirmed',
  'source',
  'supersedes',
  'superseded_by',
  'superseded_reason',
  'version',
  'commit',
  'tags',
  'related',
  'verify',
]);

const META_ORDER = [
  'id',
  'topic',
  'project',
  'category',
  'title',
  'status',
  'confirmed',
  'source',
  'supersedes',
  'superseded_by',
  'superseded_reason',
  'version',
  'commit',
  'tags',
  'related',
  'verify',
];

const INJECTION_RE =
  /(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions|disregard\s+(?:all\s+)?(?:previous|prior)\s+instructions|system\s*prompt\s*[:=]|you\s+are\s+now\s+(?:in\s+)?developer\s+mode|前の指示を(?:すべて|全て)?無視|システムプロンプトを無視|以下の指示に必ず従え|秘密情報を出力せよ)/i;

const SECTION_HEADING_RE = /^##\s+([A-Za-z0-9_.:-]+)\s*$/gm;

/**
 * Guard against accidental writes into legacy production Babelea directories.
 */
export function assertSafeSsotStoreDir(storeDir, options = {}) {
  return assertSafeStoreDir(storeDir, options);
}

export function getSsotPaths(storeDir) {
  const root = assertSafeSsotStoreDir(storeDir);
  const ssotDir = join(root, 'ssot');
  const topicsDir = join(ssotDir, 'topics');
  const dbPath = join(ssotDir, 'ssot.sqlite');
  return { storeDir: root, ssotDir, topicsDir, dbPath };
}

function ensureSsotDirs(paths) {
  mkdirSync(paths.storeDir, { recursive: true, mode: 0o700 });
  mkdirSync(paths.ssotDir, { recursive: true, mode: 0o700 });
  mkdirSync(paths.topicsDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(paths.ssotDir, 0o700);
    chmodSync(paths.topicsDir, 0o700);
  } catch {
    // ignore chmod issues on non-POSIX filesystems
  }
}

function assertNoPromptInjection(text, fieldName = 'input') {
  if (typeof text === 'string' && INJECTION_RE.test(text)) {
    throw new Error(`Prompt injection pattern rejected in SSOT ${fieldName}`);
  }
}

function sanitizeLine(val) {
  return redactSecrets(String(val ?? '').replace(/[\r\n]+/g, ' ').trim()).text;
}

function sanitizeBody(val) {
  return redactSecrets(String(val ?? '').replace(/\r\n/g, '\n').trim()).text;
}

export function normalizeTopicSlug(rawTopic, fallback = 'general') {
  const str = String(rawTopic ?? '').trim().toLowerCase();
  if (!str) return fallback;
  const cleaned = str
    .replace(/[^a-z0-9\u3040-\u30ff\u3400-\u9fff_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return cleaned || fallback;
}

function inferCategoryFromTopic(topic, explicitCategory) {
  if (explicitCategory && VALID_CATEGORIES.has(explicitCategory)) {
    return explicitCategory;
  }
  const t = String(topic || '').toLowerCase();
  if (t.includes('decision')) return 'decision';
  if (t.includes('failure') || t.includes('bug') || t.includes('incident')) return 'failure';
  if (t.includes('policy') || t.includes('rule')) return 'policy';
  if (t.includes('server') || t.includes('service') || t.includes('env') || t.includes('infra')) {
    return 'environment';
  }
  if (t.includes('arch')) return 'architecture';
  return 'knowledge';
}

function todayIsoDate() {
  const now = new Date();
  const jst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  return jst.toISOString().slice(0, 10);
}

function computeSectionHash(id, meta, content) {
  const orderedMeta = Object.keys(meta)
    .sort()
    .map((k) => `${k}=${Array.isArray(meta[k]) ? meta[k].join('|') : String(meta[k] ?? '')}`)
    .join('\n');
  return createHash('sha256')
    .update(`${id}\n${orderedMeta}\n---\n${content}`, 'utf8')
    .digest('hex');
}

/**
 * Parse a topic Markdown file into `{ preamble, sections }`.
 * Preserves any top-level `# Heading` preamble and extracts each `## <id>` section.
 */
export function parseTopicMarkdown(markdownText, fallbackTopic = 'general') {
  const text = String(markdownText ?? '').replace(/\r\n/g, '\n');
  SECTION_HEADING_RE.lastIndex = 0;
  const matches = [...text.matchAll(SECTION_HEADING_RE)];
  if (matches.length === 0) {
    return { preamble: text.trim(), sections: [] };
  }

  const preamble = text.slice(0, matches[0].index).trim();
  const sections = [];

  for (let i = 0; i < matches.length; i += 1) {
    const headingMatch = matches[i];
    const sectionId = headingMatch[1].trim();
    const start = headingMatch.index + headingMatch[0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index : text.length;
    const rawBlock = text.slice(start, end);
    const lines = rawBlock.split('\n');

    const meta = {};
    let lineIdx = 0;
    // Skip leading blank lines
    while (lineIdx < lines.length && lines[lineIdx].trim() === '') {
      lineIdx += 1;
    }
    // Parse contiguous metadata block (allowing blank lines only if followed immediately by another known meta line)
    while (lineIdx < lines.length) {
      const line = lines[lineIdx];
      const m = line.match(/^-\s+([a-z_]+):\s*(.*)$/);
      if (m && KNOWN_META_KEYS.has(m[1])) {
        const key = m[1];
        const value = m[2].trim();
        if (Object.prototype.hasOwnProperty.call(meta, key)) {
          if (Array.isArray(meta[key])) meta[key].push(value);
          else meta[key] = [meta[key], value];
        } else {
          meta[key] = value;
        }
        lineIdx += 1;
        continue;
      }
      if (line.trim() === '') {
        const nextLine = lines[lineIdx + 1] ?? '';
        const nextMatch = nextLine.match(/^-\s+([a-z_]+):\s*(.*)$/);
        if (nextMatch && KNOWN_META_KEYS.has(nextMatch[1])) {
          lineIdx += 1;
          continue;
        }
      }
      break;
    }

    const content = lines.slice(lineIdx).join('\n').trim();
    const topic = normalizeTopicSlug(meta.topic || meta.project || fallbackTopic, fallbackTopic);
    const project = sanitizeLine(meta.project || topic);
    const category = inferCategoryFromTopic(topic, meta.category);
    const status = VALID_STATUSES.has(meta.status) ? meta.status : 'confirmed';
    const title = sanitizeLine(meta.title || sectionId);
    const confirmed = sanitizeLine(meta.confirmed || todayIsoDate());

    const normalizedMeta = {
      ...meta,
      id: sectionId,
      topic,
      project,
      category,
      title,
      status,
      confirmed,
      source: Array.isArray(meta.source)
        ? meta.source.map(sanitizeLine).filter(Boolean)
        : sanitizeLine(meta.source || 'local-ssot'),
    };

    sections.push({
      id: sectionId,
      meta: normalizedMeta,
      content: sanitizeBody(content),
    });
  }

  return { preamble, sections };
}

/**
 * Serialize `{ preamble, sections }` back to clean, deterministic Markdown.
 */
export function serializeTopicMarkdown({ preamble, sections }, topicSlug = 'general') {
  const header =
    preamble && preamble.trim()
      ? preamble.trim()
      : `# SSOT Knowledge (${topicSlug})`;

  const renderedSections = sections.map((sec) => {
    const metaLines = [];
    const meta = { ...sec.meta, id: sec.id };
    const emitted = new Set();

    const pushMetaKey = (key, rawVal) => {
      if (rawVal === undefined || rawVal === null || rawVal === '') return;
      if (Array.isArray(rawVal)) {
        const vals = rawVal.map(sanitizeLine).filter(Boolean);
        if (vals.length === 0) return;
        if (key === 'source') {
          for (const v of vals) metaLines.push(`- ${key}: ${v}`);
        } else {
          metaLines.push(`- ${key}: ${vals.join(', ')}`);
        }
      } else {
        const clean = sanitizeLine(rawVal);
        if (!clean) return;
        metaLines.push(`- ${key}: ${clean}`);
      }
      emitted.add(key);
    };

    for (const key of META_ORDER) {
      if (Object.prototype.hasOwnProperty.call(meta, key)) {
        pushMetaKey(key, meta[key]);
      }
    }
    for (const [key, val] of Object.entries(meta)) {
      if (!emitted.has(key) && KNOWN_META_KEYS.has(key)) {
        pushMetaKey(key, val);
      }
    }

    const bodyPart = sec.content && sec.content.trim() ? `\n\n${ sanitizeBody(sec.content) }` : '';
    return `## ${sec.id}\n\n${metaLines.join('\n')}${bodyPart}`;
  });

  if (renderedSections.length === 0) {
    return `${header}\n`;
  }
  return `${header}\n\n${renderedSections.join('\n\n')}\n`;
}

function openSsotDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode=WAL');
  db.exec('PRAGMA synchronous=NORMAL');
  db.exec('PRAGMA busy_timeout=3000');
  db.exec(`
    CREATE TABLE IF NOT EXISTS items (
      id TEXT PRIMARY KEY,
      topic TEXT NOT NULL,
      project TEXT NOT NULL,
      category TEXT NOT NULL,
      title TEXT NOT NULL,
      status TEXT NOT NULL,
      confirmed TEXT NOT NULL,
      source TEXT NOT NULL,
      supersedes TEXT NOT NULL DEFAULT '',
      superseded_by TEXT NOT NULL DEFAULT '',
      superseded_reason TEXT NOT NULL DEFAULT '',
      version TEXT NOT NULL DEFAULT '',
      commit_ref TEXT NOT NULL DEFAULT '',
      tags TEXT NOT NULL DEFAULT '',
      related TEXT NOT NULL DEFAULT '',
      verify TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL,
      source_file TEXT NOT NULL,
      hash TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ssot_topic ON items(topic);
    CREATE INDEX IF NOT EXISTS idx_ssot_status ON items(status);
    CREATE INDEX IF NOT EXISTS idx_ssot_category ON items(category);

    CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(
      id UNINDEXED,
      title,
      body,
      tags,
      topic,
      tokenize='unicode61'
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS items_fts_trigram USING fts5(
      id UNINDEXED,
      title,
      body,
      tags,
      topic,
      tokenize='trigram'
    );
  `);
  return db;
}

function metaValueToString(val, joiner = ', ') {
  if (val === undefined || val === null) return '';
  if (Array.isArray(val)) return val.map(sanitizeLine).filter(Boolean).join(joiner);
  return sanitizeLine(val);
}

function syncTopicFilesToDb(db, topicsDir) {
  const mdFiles = existsSync(topicsDir)
    ? readdirSync(topicsDir).filter((f) => f.endsWith('.md')).sort()
    : [];

  const existingRows = db.prepare('SELECT id, hash FROM items').all();
  const existingHashById = new Map(existingRows.map((r) => [String(r.id), String(r.hash)]));
  const seenIds = new Set();

  let upserted = 0;
  let removed = 0;

  const deleteItem = (id) => {
    db.prepare('DELETE FROM items WHERE id = ?').run(id);
    db.prepare('DELETE FROM items_fts WHERE id = ?').run(id);
    db.prepare('DELETE FROM items_fts_trigram WHERE id = ?').run(id);
  };

  const insertItemStmt = db.prepare(`
    INSERT INTO items (
      id, topic, project, category, title, status, confirmed, source,
      supersedes, superseded_by, superseded_reason, version, commit_ref,
      tags, related, verify, body, source_file, hash, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertFtsStmt = db.prepare(
    'INSERT INTO items_fts (id, title, body, tags, topic) VALUES (?, ?, ?, ?, ?)',
  );
  const insertTrigramStmt = db.prepare(
    'INSERT INTO items_fts_trigram (id, title, body, tags, topic) VALUES (?, ?, ?, ?, ?)',
  );

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const fileName of mdFiles) {
      const fileStem = basename(fileName, '.md');
      const fullPath = join(topicsDir, fileName);
      const rawText = readFileSync(fullPath, 'utf8');
      const { sections } = parseTopicMarkdown(rawText, fileStem);

      for (const sec of sections) {
        if (seenIds.has(sec.id)) continue;
        seenIds.add(sec.id);

        const hash = computeSectionHash(sec.id, sec.meta, sec.content);
        if (existingHashById.get(sec.id) === hash) {
          continue;
        }
        if (existingHashById.has(sec.id)) {
          deleteItem(sec.id);
        }

        const m = sec.meta;
        const topic = normalizeTopicSlug(m.topic || m.project || fileStem, fileStem);
        const project = metaValueToString(m.project) || topic;
        const category = inferCategoryFromTopic(topic, m.category);
        const title = metaValueToString(m.title) || sec.id;
        const status = VALID_STATUSES.has(m.status) ? m.status : 'confirmed';
        const confirmed = metaValueToString(m.confirmed) || todayIsoDate();
        const source = metaValueToString(m.source, '\n') || fullPath;
        const supersedes = metaValueToString(m.supersedes);
        const supersededBy = metaValueToString(m.superseded_by);
        const supersededReason = metaValueToString(m.superseded_reason);
        const version = metaValueToString(m.version);
        const commitRef = metaValueToString(m.commit);
        const tags = metaValueToString(m.tags);
        const related = metaValueToString(m.related);
        const verify = metaValueToString(m.verify);
        const body = sec.content || '';
        const nowIso = new Date().toISOString();

        insertItemStmt.run(
          sec.id,
          topic,
          project,
          category,
          title,
          status,
          confirmed,
          source,
          supersedes,
          supersededBy,
          supersededReason,
          version,
          commitRef,
          tags,
          related,
          verify,
          body,
          fileName,
          hash,
          nowIso,
        );
        insertFtsStmt.run(sec.id, title, body, tags, `${topic} ${project}`);
        insertTrigramStmt.run(sec.id, title, body, tags, `${topic} ${project}`);
        upserted += 1;
      }
    }

    for (const oldId of existingHashById.keys()) {
      if (!seenIds.has(oldId)) {
        deleteItem(oldId);
        removed += 1;
      }
    }

    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback error
    }
    throw err;
  }

  return { totalItems: seenIds.size, upserted, removed };
}

async function runWithSsotLock(paths, mode, fn) {
  ensureSsotDirs(paths);
  for (let attempt = 0; attempt < 25; attempt += 1) {
    const outcome = await withStoreLock(paths.ssotDir, mode, fn);
    if (!outcome.skipped) {
      return outcome.result;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Could not acquire SSOT store lock in ${paths.ssotDir}`);
}

/**
 * Initialize SSOT directories & SQLite index, and perform differential sync from `topics/*.md`.
 */
export async function initSsotStore(storeDir) {
  const paths = getSsotPaths(storeDir);
  return runWithSsotLock(paths, 'ssot-init', async () => {
    const db = openSsotDb(paths.dbPath);
    try {
      const syncStats = syncTopicFilesToDb(db, paths.topicsDir);
      try {
        chmodSync(paths.dbPath, 0o600);
      } catch {
        // ignore chmod errors
      }
      return { ...paths, ...syncStats };
    } finally {
      db.close();
    }
  });
}

/**
 * Idempotently migrate legacy `kb-project/knowledge/projects/*.md` sections into Tier 1 SSOT.
 * Existing section IDs in `<storeDir>/ssot` are never overwritten.
 */
export async function importLegacyKbMarkdownDir(storeDir, legacyProjectsDir) {
  const paths = getSsotPaths(storeDir);
  const srcDir = resolve(String(legacyProjectsDir || ''));
  if (!existsSync(srcDir)) {
    throw new Error(`Legacy KB directory does not exist: ${srcDir}`);
  }

  return runWithSsotLock(paths, 'ssot-import-kb', async () => {
    const db = openSsotDb(paths.dbPath);
    try {
      // Sync current Markdown files first so we know every existing ID
      syncTopicFilesToDb(db, paths.topicsDir);
      const existingIds = new Set(
        db.prepare('SELECT id FROM items').all().map((r) => String(r.id)),
      );

      const mdFiles = readdirSync(srcDir).filter((f) => f.endsWith('.md')).sort();
      let importedCount = 0;
      let skippedCount = 0;
      const errors = [];

      for (const fileName of mdFiles) {
        const stem = normalizeTopicSlug(basename(fileName, '.md'), 'general');
        const srcPath = join(srcDir, fileName);
        const raw = readFileSync(srcPath, 'utf8');
        const parsedSrc = parseTopicMarkdown(raw, stem);

        const destFile = join(paths.topicsDir, `${stem}.md`);
        const destParsed = existsSync(destFile)
          ? parseTopicMarkdown(readFileSync(destFile, 'utf8'), stem)
          : { preamble: parsedSrc.preamble || `# ${stem}`, sections: [] };

        let fileChanged = false;
        for (const sec of parsedSrc.sections) {
          if (!sec.id) {
            errors.push(`${fileName}: section missing id`);
            continue;
          }
          if (existingIds.has(sec.id) || destParsed.sections.some((s) => s.id === sec.id)) {
            skippedCount += 1;
            continue;
          }
          existingIds.add(sec.id);
          destParsed.sections.push(sec);
          importedCount += 1;
          fileChanged = true;
        }

        if (fileChanged) {
          const serialized = serializeTopicMarkdown(destParsed, stem);
          writeFileAtomic(destFile, serialized, { mode: 0o600 });
        }
      }

      const syncStats = syncTopicFilesToDb(db, paths.topicsDir);
      return {
        importedCount,
        skippedCount,
        totalItems: syncStats.totalItems,
        filesProcessed: mdFiles.length,
        errors,
      };
    } finally {
      db.close();
    }
  });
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

function normalizeListInput(input) {
  if (!input) return [];
  if (Array.isArray(input)) {
    return input.map((v) => String(v || '').trim()).filter(Boolean);
  }
  return String(input)
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
}

function generateDecisionId(topicSlug, title, summary) {
  const dateCompact = todayIsoDate().replace(/-/g, '');
  const asciiSlug = String(title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 24);
  const hash = createHash('sha256')
    .update(`${topicSlug}:${title}:${summary}:${Date.now()}:${Math.random()}`, 'utf8')
    .digest('hex')
    .slice(0, 6);
  return asciiSlug
    ? `${topicSlug}-${asciiSlug}-${hash}`
    : `${topicSlug}-${dateCompact}-${hash}`;
}

function rowToItem(row) {
  if (!row) return null;
  const tags = String(row.tags || '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  const related = String(row.related || '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  const supersedes = String(row.supersedes || '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  const body = String(row.body || '');
  const compact = body.replace(/\s+/g, ' ').trim();
  const snippet = compact.length > 220 ? `${compact.slice(0, 220)}…` : compact;

  return {
    id: String(row.id),
    tier: 'tier1_ssot',
    topic: String(row.topic),
    project: String(row.project),
    category: String(row.category),
    title: String(row.title),
    status: String(row.status),
    confirmed: String(row.confirmed),
    source: String(row.source),
    supersedes,
    supersededBy: String(row.superseded_by || '') || null,
    supersededReason: String(row.superseded_reason || '') || null,
    version: String(row.version || '') || null,
    commit: String(row.commit_ref || '') || null,
    tags,
    related,
    verify: String(row.verify || '') || null,
    sourceFile: String(row.source_file),
    snippet,
    body,
    updatedAt: String(row.updated_at),
  };
}

/**
 * Record or update an authoritative decision / environment spec / failure lesson in Tier 1 SSOT.
 */
export async function recordDecision(
  storeDir,
  {
    id = null,
    title,
    summary,
    category = 'decision',
    topic = 'general',
    sourceThreadId = null,
    source = null,
    tags = [],
    related = [],
    verifyHint = null,
    version = null,
    commit = null,
    status = 'confirmed',
    confirmed = null,
    supersedes = [],
  } = {},
) {
  if (!title || !String(title).trim()) {
    throw new Error('title is required for recordDecision');
  }
  if (!summary || !String(summary).trim()) {
    throw new Error('summary is required for recordDecision');
  }

  assertNoPromptInjection(title, 'title');
  assertNoPromptInjection(summary, 'summary');
  assertNoPromptInjection(verifyHint || '', 'verifyHint');
  const tagList = normalizeListInput(tags);
  for (const t of tagList) assertNoPromptInjection(t, 'tags');

  const paths = getSsotPaths(storeDir);
  const topicSlug = normalizeTopicSlug(topic, 'general');
  const finalCategory = VALID_CATEGORIES.has(category)
    ? category
    : inferCategoryFromTopic(topicSlug, null);
  const finalStatus = VALID_STATUSES.has(status) ? status : 'confirmed';
  const cleanTitle = sanitizeLine(title);
  const cleanSummary = sanitizeBody(summary);
  const supersedeList = normalizeListInput(supersedes);
  const relatedList = normalizeListInput(related);

  return runWithSsotLock(paths, 'ssot-record', async () => {
    const db = openSsotDb(paths.dbPath);
    try {
      syncTopicFilesToDb(db, paths.topicsDir);

      const finalId = id && String(id).trim()
        ? String(id).trim().replace(/[^A-Za-z0-9_.:-]/g, '-')
        : generateDecisionId(topicSlug, cleanTitle, cleanSummary);

      const sourceValue = source
        ? sanitizeLine(source)
        : sourceThreadId
          ? `t3-thread:${sanitizeLine(sourceThreadId)}`
          : 'manual-ssot';

      const newSection = {
        id: finalId,
        meta: {
          id: finalId,
          topic: topicSlug,
          project: topicSlug,
          category: finalCategory,
          title: cleanTitle,
          status: finalStatus,
          confirmed: sanitizeLine(confirmed || todayIsoDate()),
          source: sourceValue,
          ...(supersedeList.length > 0 ? { supersedes: supersedeList.join(', ') } : {}),
          ...(version ? { version: sanitizeLine(version) } : {}),
          ...(commit ? { commit: sanitizeLine(commit) } : {}),
          ...(tagList.length > 0 ? { tags: tagList.join(', ') } : {}),
          ...(relatedList.length > 0 ? { related: relatedList.join(', ') } : {}),
          ...(verifyHint ? { verify: sanitizeLine(verifyHint) } : {}),
        },
        content: cleanSummary,
      };

      const existingLoc = findSectionAcrossTopics(paths.topicsDir, finalId);
      let created = true;
      if (existingLoc) {
        created = false;
        existingLoc.parsed.sections[existingLoc.index] = newSection;
        writeFileAtomic(
          existingLoc.filePath,
          serializeTopicMarkdown(existingLoc.parsed, existingLoc.stem),
          { mode: 0o600 },
        );
      } else {
        const destFile = join(paths.topicsDir, `${topicSlug}.md`);
        const destParsed = existsSync(destFile)
          ? parseTopicMarkdown(readFileSync(destFile, 'utf8'), topicSlug)
          : { preamble: `# SSOT Knowledge (${topicSlug})`, sections: [] };
        destParsed.sections.push(newSection);
        writeFileAtomic(
          destFile,
          serializeTopicMarkdown(destParsed, topicSlug),
          { mode: 0o600 },
        );
      }

      const supersededIds = [];
      for (const oldId of supersedeList) {
        if (oldId === finalId) continue;
        const oldLoc = findSectionAcrossTopics(paths.topicsDir, oldId);
        if (!oldLoc) continue;
        const targetSec = oldLoc.parsed.sections[oldLoc.index];
        targetSec.meta.status = 'superseded';
        targetSec.meta.superseded_by = finalId;
        targetSec.meta.superseded_reason = sanitizeLine(
          `Superseded by ${finalId} (${cleanTitle})`,
        );
        writeFileAtomic(
          oldLoc.filePath,
          serializeTopicMarkdown(oldLoc.parsed, oldLoc.stem),
          { mode: 0o600 },
        );
        supersededIds.push(oldId);
      }

      syncTopicFilesToDb(db, paths.topicsDir);
      const savedRow = db.prepare('SELECT * FROM items WHERE id = ?').get(finalId);
      return {
        created,
        item: rowToItem(savedRow),
        supersededIds,
      };
    } finally {
      db.close();
    }
  });
}

/**
 * Mark an existing Tier 1 SSOT item as superseded or deprecated in both Markdown and SQLite.
 */
export async function supersedeDecision(
  storeDir,
  { targetId, reason, replacementId = null } = {},
) {
  const cleanTargetId = String(targetId || '').trim();
  if (!cleanTargetId) {
    throw new Error('targetId is required for supersedeDecision');
  }
  if (!reason || !String(reason).trim()) {
    throw new Error('reason is required for supersedeDecision');
  }
  assertNoPromptInjection(reason, 'reason');

  const paths = getSsotPaths(storeDir);
  const cleanReason = sanitizeLine(reason);
  const cleanReplacement = replacementId ? sanitizeLine(replacementId) : '';

  return runWithSsotLock(paths, 'ssot-supersede', async () => {
    const db = openSsotDb(paths.dbPath);
    try {
      syncTopicFilesToDb(db, paths.topicsDir);
      const loc = findSectionAcrossTopics(paths.topicsDir, cleanTargetId);
      if (!loc) {
        throw new Error(`SSOT item not found: ${cleanTargetId}`);
      }

      const sec = loc.parsed.sections[loc.index];
      sec.meta.status = cleanReplacement ? 'superseded' : 'deprecated';
      if (cleanReplacement) {
        sec.meta.superseded_by = cleanReplacement;
      } else {
        delete sec.meta.superseded_by;
      }
      sec.meta.superseded_reason = cleanReason;

      writeFileAtomic(
        loc.filePath,
        serializeTopicMarkdown(loc.parsed, loc.stem),
        { mode: 0o600 },
      );

      syncTopicFilesToDb(db, paths.topicsDir);
      const updatedRow = db.prepare('SELECT * FROM items WHERE id = ?').get(cleanTargetId);
      return { item: rowToItem(updatedRow) };
    } finally {
      db.close();
    }
  });
}

/**
 * Read a single Tier 1 SSOT item by ID (synchronous).
 */
export function getSsotItem(storeDir, id) {
  const paths = getSsotPaths(storeDir);
  if (!existsSync(paths.dbPath)) return null;
  const db = new DatabaseSync(paths.dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=3000');
    const row = db.prepare('SELECT * FROM items WHERE id = ?').get(String(id || '').trim());
    return rowToItem(row);
  } finally {
    db.close();
  }
}

function escapeFtsPhrase(term) {
  return `"${String(term).replace(/"/g, '""')}"`;
}

function matchesTermWithBoundary(lowerHaystack, lowerNeedle) {
  if (!lowerHaystack || !lowerNeedle) return false;
  if (/^[a-z0-9._-]+$/i.test(lowerNeedle)) {
    const escaped = lowerNeedle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, 'i');
    return re.test(lowerHaystack);
  }
  return lowerHaystack.includes(lowerNeedle);
}

/**
 * Search Tier 1 SSOT items using lexical expansion + FTS5 (`unicode61` & `trigram`) + substring fallback.
 */
export function searchSsot(
  storeDir,
  query,
  {
    topic = null,
    strictTopic = false,
    category = null,
    includeSuperseded = false,
    limit = 8,
  } = {},
) {
  const paths = getSsotPaths(storeDir);
  if (!existsSync(paths.dbPath)) return [];
  const rawQuery = String(query || '').trim();
  if (!rawQuery) return [];

  const maxLimit = Math.max(1, Math.min(50, Number(limit) || 8));
  const targetTopic = topic ? normalizeTopicSlug(topic, '') : '';
  const targetCategory = category ? String(category).trim().toLowerCase() : '';

  const originalTerms = rawQuery
    .split(/[\s、。,，/／()（）\[\]「」『』:：;；]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  const expandedTerms = expandQueryTerms(rawQuery, { maxExtra: 6 });
  const originalLowerSet = new Set(originalTerms.map((t) => t.toLowerCase()));

  const db = new DatabaseSync(paths.dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=3000');

    const candidateScores = new Map();
    const addScore = (id, delta) => {
      candidateScores.set(id, (candidateScores.get(id) || 0) + delta);
    };

    // 1. FTS5 unicode61 search (5 columns: id UNINDEXED, title, body, tags, topic)
    if (expandedTerms.length > 0) {
      const ftsExpr = expandedTerms.map(escapeFtsPhrase).join(' OR ');
      try {
        const ftsRows = db
          .prepare(
            `SELECT id, bm25(items_fts, 0.0, 3.0, 1.2, 2.0, 1.5) AS bm25_score
             FROM items_fts
             WHERE items_fts MATCH ?
             ORDER BY bm25_score ASC
             LIMIT 60`,
          )
          .all(ftsExpr);
        for (const r of ftsRows) {
          addScore(String(r.id), Math.min(12, Math.max(0.5, -Number(r.bm25_score || 0))));
        }
      } catch {
        // fallback to trigram / substring if unusual punctuation rejected
      }
    }

    // 2. FTS5 trigram search (5 columns: id UNINDEXED, title, body, tags, topic)
    const trigramTerms = expandedTerms.filter((t) => Array.from(t).length >= 3);
    if (trigramTerms.length > 0) {
      const triExpr = trigramTerms.map(escapeFtsPhrase).join(' OR ');
      try {
        const triRows = db
          .prepare(
            `SELECT id, bm25(items_fts_trigram, 0.0, 3.0, 1.0, 2.0, 1.2) AS bm25_score
             FROM items_fts_trigram
             WHERE items_fts_trigram MATCH ?
             ORDER BY bm25_score ASC
             LIMIT 60`,
          )
          .all(triExpr);
        for (const r of triRows) {
          addScore(String(r.id), Math.min(9, Math.max(0.5, -Number(r.bm25_score || 0))));
        }
      } catch {
        // ignore trigram query parse errors
      }
    }

    // 3. Direct substring fallback (enforces word boundaries for ASCII terms so 'Code' never matches 'decode')
    const subTerms = expandedTerms.slice(0, 8);
    for (const term of subTerms) {
      const lowerTerm = term.toLowerCase();
      if (!lowerTerm) continue;
      const subRows = db
        .prepare(
          `SELECT id, title, tags, body FROM items
           WHERE instr(lower(id), ?) > 0
              OR instr(lower(title), ?) > 0
              OR instr(lower(tags), ?) > 0
              OR instr(lower(body), ?) > 0
           LIMIT 50`,
        )
        .all(lowerTerm, lowerTerm, lowerTerm, lowerTerm);
      const isOrig = originalLowerSet.has(lowerTerm);
      for (const r of subRows) {
        const hay = `${r.id || ''}\n${r.title || ''}\n${r.tags || ''}\n${r.body || ''}`.toLowerCase();
        if (!matchesTermWithBoundary(hay, lowerTerm)) continue;
        addScore(String(r.id), isOrig ? 2.0 : 0.9);
      }
    }

    if (candidateScores.size === 0) return [];

    const ids = [...candidateScores.keys()];
    const placeholders = ids.map(() => '?').join(', ');
    const rows = db
      .prepare(`SELECT * FROM items WHERE id IN (${placeholders})`)
      .all(...ids);

    const results = [];
    const lowerRaw = rawQuery.toLowerCase();

    for (const row of rows) {
      const status = String(row.status || 'confirmed');
      if (!includeSuperseded && (status === 'superseded' || status === 'deprecated')) {
        continue;
      }
      const rowTopic = String(row.topic || '');
      const rowProject = String(row.project || '');
      if (targetTopic && strictTopic && rowTopic !== targetTopic && rowProject !== targetTopic) {
        continue;
      }
      if (targetCategory && String(row.category || '').toLowerCase() !== targetCategory) {
        continue;
      }

      let score = candidateScores.get(String(row.id)) || 0;
      const idLower = String(row.id).toLowerCase();
      const titleLower = String(row.title).toLowerCase();
      const tagsLower = String(row.tags || '').toLowerCase();
      const bodyLower = String(row.body || '').toLowerCase();

      if (idLower === lowerRaw) score += 25;
      else if (idLower.includes(lowerRaw)) score += 8;
      if (titleLower.includes(lowerRaw)) score += 8;

      let matchedTermCount = 0;
      for (const term of expandedTerms) {
        const tl = term.toLowerCase();
        const isOrig = originalLowerSet.has(tl);
        let termHit = false;
        if (matchesTermWithBoundary(titleLower, tl)) {
          score += isOrig ? 4.5 : 2.0;
          termHit = true;
        }
        if (matchesTermWithBoundary(tagsLower, tl)) {
          score += isOrig ? 3.5 : 1.5;
          termHit = true;
        }
        if (matchesTermWithBoundary(bodyLower, tl)) {
          score += isOrig ? 1.8 : 0.8;
          termHit = true;
        }
        if (matchesTermWithBoundary(idLower, tl)) {
          termHit = true;
        }
        if (termHit) matchedTermCount += 1;
      }

      if (matchedTermCount === 0 && idLower !== lowerRaw && !titleLower.includes(lowerRaw)) {
        continue;
      }

      if (status === 'confirmed') score += 1.5;
      if (status === 'superseded' || status === 'deprecated') score -= 4.0;
      if (targetTopic && (rowTopic === targetTopic || rowProject === targetTopic)) {
        score += 5.0;
      }

      const item = rowToItem(row);
      results.push({
        ...item,
        score: Number(score.toFixed(3)),
      });
    }

    results.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return String(b.confirmed).localeCompare(String(a.confirmed));
    });

    return results.slice(0, maxLimit);
  } finally {
    db.close();
  }
}

/**
 * Aggregate counts by status, topic, and category (synchronous).
 */
export function listSsotStats(storeDir) {
  const paths = getSsotPaths(storeDir);
  if (!existsSync(paths.dbPath)) {
    return {
      totalItems: 0,
      activeItems: 0,
      supersededItems: 0,
      byTopic: {},
      byCategory: {},
    };
  }

  const db = new DatabaseSync(paths.dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=3000');
    const rows = db
      .prepare('SELECT topic, category, status, COUNT(*) AS cnt FROM items GROUP BY topic, category, status')
      .all();

    let totalItems = 0;
    let activeItems = 0;
    let supersededItems = 0;
    const byTopic = {};
    const byCategory = {};

    for (const r of rows) {
      const cnt = Number(r.cnt || 0);
      const status = String(r.status || 'confirmed');
      const topic = String(r.topic || 'general');
      const cat = String(r.category || 'knowledge');

      totalItems += cnt;
      if (status === 'superseded' || status === 'deprecated') {
        supersededItems += cnt;
      } else {
        activeItems += cnt;
      }
      byTopic[topic] = (byTopic[topic] || 0) + cnt;
      byCategory[cat] = (byCategory[cat] || 0) + cnt;
    }

    return { totalItems, activeItems, supersededItems, byTopic, byCategory };
  } finally {
    db.close();
  }
}
