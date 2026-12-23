/**
 * Thread Classification & Automatic Topic Inference (OSS Generic Edition)
 *
 * Solves two structural issues in multi-harness coding agent logs:
 * 1. Delegated subagent / worker child threads duplicate parent context and pollute episodic recall.
 * 2. Ephemeral scratch / untitled workspaces collapse project-based memory scoping unless inferred.
 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { basename, resolve } from 'node:path';

const SUBAGENT_PROMPT_HEAD_RE =
  /^\s*(?:\[T3 Code:\s*the agent in\b|Act as the [^\n]{1,80} sub-agent for this task\.|あなたは(?:実装|調査|評価|設計|テスト|レビュー|監査)担当(?:の)?(?:サブ)?エージェントです)/i;

const GENERIC_PROJECT_TITLES = new Set([
  '',
  'default',
  'no project',
  'project',
  'projects',
  'scratch',
  'unknown',
  'workspace',
  'workspaces',
  'repos',
  'repo',
  'src',
  'app',
  'tmp',
  'temp',
]);

const BUILTIN_TOPIC_RULES = [
  {
    topic: 'babelea',
    re: /\bbabelea\b|babelea-consolidated|babelea-memory|長期記憶システム|睡眠整理|episodes-meta|\bbabelea-mem\b|\bt3-mem\b/i,
  },
  {
    topic: 't3code',
    re: /\bt3code\b|\bt3-code\b|t3\s*code|harness-policy|subagent-roster|t3-memory-plugin/i,
  },
];

const BASE_STOP_TOKENS = new Set([
  'https',
  'http',
  'github',
  'com',
  'home',
  'users',
  'user',
  'root',
  'project',
  'projects',
  'workspace',
  'workspaces',
  'repos',
  'repo',
  'scratch',
  'pasted',
  'text',
  'txt',
  'image',
  'png',
  'linux',
  'windows',
  'macos',
  'google',
  'api',
  'oss',
  'cpu',
  'gpu',
  'ai',
  'cli',
  'ui',
  'pr',
  'task',
  'code',
]);

function buildDynamicStopTokens() {
  const set = new Set(BASE_STOP_TOKENS);
  try {
    const homeBase = basename(homedir()).toLowerCase();
    if (homeBase) set.add(homeBase);
  } catch {
    // ignore
  }
  try {
    const uname = String(userInfo()?.username || '').trim().toLowerCase();
    if (uname) set.add(uname);
  } catch {
    // ignore
  }
  return set;
}

const SCRATCH_STOP_TOKENS = buildDynamicStopTokens();

let cachedCustomRulesPath = null;
let cachedCustomRules = [];

function loadCustomTopicRules() {
  const customPath = process.env.BABELEA_TOPIC_RULES_JSON || '';
  if (!customPath) return [];
  const abs = resolve(customPath);
  if (abs === cachedCustomRulesPath) return cachedCustomRules;
  cachedCustomRulesPath = abs;
  cachedCustomRules = [];
  if (!existsSync(abs)) return cachedCustomRules;
  try {
    const parsed = JSON.parse(readFileSync(abs, 'utf8'));
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (!item || typeof item.topic !== 'string' || typeof item.pattern !== 'string') continue;
        cachedCustomRules.push({
          topic: normalizeTopic(item.topic, 'general'),
          re: new RegExp(item.pattern, typeof item.flags === 'string' ? item.flags : 'i'),
        });
      }
    }
  } catch {
    cachedCustomRules = [];
  }
  return cachedCustomRules;
}

function getActiveTopicRules() {
  const custom = loadCustomTopicRules();
  return custom.length > 0 ? [...custom, ...BUILTIN_TOPIC_RULES] : BUILTIN_TOPIC_RULES;
}

/**
 * Normalize a raw topic string into a clean lowercase slug.
 */
export function normalizeTopic(raw, fallback = 'general') {
  const s = String(raw || '').trim().toLowerCase();
  if (!s || GENERIC_PROJECT_TITLES.has(s)) return fallback;
  const slug = s
    .replace(/[^a-z0-9\u3040-\u30ff\u3400-\u9fff_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  if (!slug || GENERIC_PROJECT_TITLES.has(slug)) return fallback;
  return slug;
}

/**
 * Deterministically identify whether a thread is a delegated subagent / child worker thread.
 */
export function isSubagentThread({
  threadId = '',
  lineage = null,
  parentThreadId = null,
  relationshipToParent = null,
  createdBy = null,
  creationSource = null,
  firstUserText = '',
  title = '',
} = {}) {
  const tid = String(threadId || '').trim();
  if (tid.startsWith('thread:delegated-task:')) return true;

  const effParent = parentThreadId || lineage?.parentThreadId || null;
  const effRel = relationshipToParent || lineage?.relationshipToParent || null;
  if (effParent && String(effParent).trim() !== '') return true;
  if (effRel === 'subagent' || effRel === 'delegate') return true;

  if (createdBy === 'agent' && creationSource === 'mcp') return true;

  const head = String(firstUserText || '').slice(0, 400);
  if (SUBAGENT_PROMPT_HEAD_RE.test(head)) return true;

  const ttl = String(title || '').trim();
  if (
    /^(?:Helium|Carbon|Neon|DeepSeek|Subagent|Worker|task\s+[A-Za-z0-9_-]+)\s*:/i.test(ttl) &&
    createdBy === 'agent'
  ) {
    return true;
  }

  return false;
}

function extractScratchSlug(worktreePath) {
  const wp = String(worktreePath || '').replace(/\\/g, '/');
  const m = wp.match(/\/\.t3\/scratch\/\d{4}-\d{2}-\d{2}-(.+)-[0-9a-f]{8}(?:\/|$)/i);
  if (!m) return null;
  const tokens = m[1]
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3 && !SCRATCH_STOP_TOKENS.has(t) && !/^\d+$/.test(t));
  if (tokens.length === 0) return null;
  return tokens.slice(0, 2).join('-');
}

function extractWorktreeRepoSlug(worktreePath) {
  if (!worktreePath || typeof worktreePath !== 'string') return null;
  const norm = worktreePath.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!norm || norm === '/' || norm.includes('/.t3/scratch/')) return null;

  try {
    const homeNorm = homedir().replace(/\\/g, '/').replace(/\/+$/, '');
    if (norm === homeNorm) return null;
  } catch {
    // ignore
  }
  if (/^\/(?:tmp|var\/folders|private\/tmp)(?:\/|$)/i.test(norm)) return null;

  const base = basename(norm);
  const slug = normalizeTopic(base, '');
  if (!slug || SCRATCH_STOP_TOKENS.has(slug) || /^[0-9a-f-]{24,}$/i.test(slug)) {
    return null;
  }
  return slug;
}

/**
 * Infer a stable topic slug for a thread using project metadata, worktreePath, title, and message text.
 */
export function inferThreadTopic({
  projectId = '',
  projectTitle = '',
  worktreePath = '',
  title = '',
  sampleText = '',
} = {}) {
  const rules = getActiveTopicRules();
  const pTitle = String(projectTitle || '').trim();
  const pId = String(projectId || '').trim();

  // 1. Explicit named project (not 'No project' / 'default' / 'project' / UUID)
  if (
    pTitle &&
    !GENERIC_PROJECT_TITLES.has(pTitle.toLowerCase()) &&
    !/^[0-9a-f-]{24,}$/i.test(pTitle)
  ) {
    for (const rule of rules) {
      if (rule.re.test(pTitle)) return rule.topic;
    }
    return normalizeTopic(pTitle, 'general');
  }

  // 2. Match high-signal sources: title + worktreePath against configured rules
  const primarySignal = `${title || ''}\n${worktreePath || ''}`;
  for (const rule of rules) {
    if (rule.re.test(primarySignal)) return rule.topic;
  }

  // 3. Dedicated workspace / repository folder basename
  const wtRepoSlug = extractWorktreeRepoSlug(worktreePath);
  if (wtRepoSlug) return wtRepoSlug;

  // 4. Explicit repository path inside sampleText (e.g. ~/projects/<repo>, /Users/x/repos/<repo>)
  const repoPathMatch = String(sampleText || '').match(
    /(?:\/home\/[^/\s]+|\/Users\/[^/\s]+|~)\/(?:projects?|repos?|workspaces?|code|dev)\/(?:(?:projects|apps|packages|services)\/)?([A-Za-z0-9._\u3040-\u9fff-]+)/,
  );
  if (repoPathMatch && repoPathMatch[1]) {
    const repoName = repoPathMatch[1];
    if (!GENERIC_PROJECT_TITLES.has(repoName.toLowerCase()) && repoName !== 'else') {
      for (const rule of rules) {
        if (rule.re.test(repoName)) return rule.topic;
      }
      return normalizeTopic(repoName, 'general');
    }
  }

  // 5. Match sampleText (first ~1600 chars) against topic rules
  const clippedSample = String(sampleText || '').slice(0, 1600);
  for (const rule of rules) {
    if (rule.re.test(clippedSample)) return rule.topic;
  }

  // 6. Scratch directory slug fallback
  const scratchSlug = extractScratchSlug(worktreePath);
  if (scratchSlug) return scratchSlug;

  // 7. Named non-UUID projectId (e.g., synthetic tests passing projectId: 'alpha' or 'demo')
  if (
    pId &&
    !GENERIC_PROJECT_TITLES.has(pId.toLowerCase()) &&
    !/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(pId)
  ) {
    return normalizeTopic(pId, 'general');
  }

  return 'general';
}
