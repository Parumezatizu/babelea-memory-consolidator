/**
 * Deterministic cross-thread contradiction & supersede resolver.
 * Tracks confirmed decision/config slots per (scope, env, subject) with zero false positives.
 */

const ELIGIBLE_KINDS = new Set(['decision', 'config_change', 'constraint', 'rejected']);
const ADDITIVE_RE = /追加|併用|も残す|も対応|も維持|も使える|加えて|並行/;
const QUESTION_RE = /[?？]\s*$|か[?？]|でしょうか|ますか[。?？]?$/;
const RETRACTION_RE = /撤回|廃止|却下|見送り|削除/;

const ENV_RULES = [
  { env: 'prod', re: /本番|\bprod\b|\bproduction\b/i },
  { env: 'stg', re: /検証|ステージング|\bstg\b|\bstaging\b/i },
  { env: 'dev', re: /開発|ローカル|\bdev\b|\blocal\b/i },
];

const SUBJECT_RULES = [
  { subject: 'timeout', re: /タイムアウト|\btimeout\b/i },
  { subject: 'port', re: /ポート|\bport\b|待ち受け/i },
  { subject: 'max_threads', re: /最大スレッド|スレッド数|\bmax[_-]?threads\b|\bthreads?\b/i },
  { subject: 'budget', re: /予算|\bbudget\b|トークン上限/i },
  { subject: 'ram_limit', re: /メモリ上限|RAM上限|\bram[_-]?limit\b|\bmemory[_-]?limit\b/i },
  { subject: 'interval', re: /実行間隔|間隔|周期|\binterval\b/i },
  { subject: 'retry', re: /リトライ|再試行|\bretry\b|\bmax[_-]?retries\b/i },
  { subject: 'cache', re: /キャッシュ|\bcache\b/i },
  { subject: 'rate_limit', re: /レート制限|\brate[_-]?limit\b/i },
  { subject: 'ttl', re: /有効期限|保持期間|\bttl\b/i },
  { subject: 'model', re: /使用モデル|採用モデル|モデル名|\bmodel\b/i },
  { subject: 'concurrency', re: /並列数|同時実行|\bconcurrency\b/i },
];

const VALUE_UNIT_RE =
  /(\d+(?:,\d{3})*(?:\.\d+)?(?:ms|秒|分|時間|日|営業日|GB|MB|KB|%|万円|千円|円|件|回|名|並列|スレッド))/i;

function detectEnv(text) {
  for (const rule of ENV_RULES) {
    if (rule.re.test(text)) return rule.env;
  }
  return 'global';
}

const IGNORED_SNAKE_PREFIX_RE = /^(?:wm|hwnd|ws|vk|cb|em|nm|sw|mb|err|sig|gl)_/i;
const CONFIG_KEY_HINT_RE =
  /^(?:max|min|default|enable|disable|allow|cache|rate|retry|timeout|batch|buffer|pool|log)_|_(?:limit|size|count|port|timeout|interval|ttl|mode|tier|concurrency|threads|url|path|enabled|disabled|retries|ratio|threshold|budget|host|dir|file|ms|sec|mb|gb|kb|cap|window|depth)$/i;
const CONFIG_ASSIGN_RE =
  /(?:[=:：]\s*(?:["'`]?[A-Za-z0-9._-]+|\d+)|に設定|へ変更|に変更|から\s*[^\s、。→にをへ]{1,32}\s*(?:へ|に)?(?:変更|移行|切替|切り替え|更新))/;

function isLikelyConfigSnakeKey(candidate, text) {
  const lower = candidate.toLowerCase();
  if (IGNORED_SNAKE_PREFIX_RE.test(lower)) return false;
  if (CONFIG_KEY_HINT_RE.test(lower)) return true;
  if (CONFIG_ASSIGN_RE.test(text)) {
    const hasValue =
      /\d|\b(?:true|false|on|off|enabled|disabled|none|null)\b|有効|無効|["'`][^"'`]+["'`]/i.test(
        text,
      );
    if (hasValue) return true;
  }
  return false;
}

function detectSubject(text) {
  for (const rule of SUBJECT_RULES) {
    if (rule.re.test(text)) return rule.subject;
  }

  // Fallback: explicit CLI flag (--foo-bar), file path, or config-like snake_case key
  const flagMatch = text.match(/--([a-z][a-z0-9-]{2,})/i);
  if (flagMatch) return flagMatch[1].toLowerCase().replace(/-/g, '_');

  const pathMatch = text.match(/(?:\/[a-zA-Z0-9._-]+){2,}/);
  if (pathMatch) return pathMatch[0].toLowerCase();

  for (const m of text.matchAll(/\b([a-z][a-z0-9]*_[a-z0-9_]+)\b/gi)) {
    if (isLikelyConfigSnakeKey(m[1], text)) return m[1].toLowerCase();
  }

  return null;
}

function extractValue(text, subject) {
  if (!text) return null;

  // Prefer explicit unit-bearing value first
  const unitMatch = text.match(VALUE_UNIT_RE);
  if (unitMatch) return unitMatch[1];

  // Port numbers (2-5 digits near port keyword or standalone 4-5 digits)
  if (subject === 'port') {
    const portNear = text.match(/(?:ポート|\bport\b|待ち受け)[^\d]{0,8}(\d{2,5})/i);
    if (portNear) return portNear[1];
    const portNum = text.match(/\b(\d{4,5})\b/);
    if (portNum) return portNum[1];
  }

  // ON / OFF or enabled / disabled
  if (/\b(?:ON|enabled|有効)\b/i.test(text)) return 'ON';
  if (/\b(?:OFF|disabled|無効)\b/i.test(text)) return 'OFF';

  // Version/model-like identifier after model keyword
  if (subject === 'model') {
    const m = text.match(/\b([A-Za-z][A-Za-z0-9._-]*\d[A-Za-z0-9._-]*)\b/);
    if (m) return m[1];
  }

  // Standalone number
  const numMatch = text.match(/\b(\d+(?:\.\d+)?)\b/);
  if (numMatch) return numMatch[1];

  return null;
}

function extractChangePair(text) {
  // Pattern 1: "30秒から60秒へ変更" / "5432から5542に移行"
  const m1 = text.match(
    /([^\s、。→にをへ]{1,32})\s*から\s*([^\s、。→にをへ]{1,32})\s*(?:へ|に)?(?:変更|移行|切替|切り替え|更新|引き上げ|引き下げ|戻す|戻し|短縮|延長)/,
  );
  if (m1) {
    return { changeFrom: m1[1].trim(), changeTo: m1[2].trim() };
  }

  // Pattern 2: "5432 → 5542" / "A -> B"
  const m2 = text.match(
    /([^\s、。→>-]{1,32})\s*(?:→|->|=>)\s*([^\s、。→]{1,32})/,
  );
  if (m2) {
    return { changeFrom: m2[1].trim(), changeTo: m2[2].trim() };
  }

  // Pattern 3: "Xを廃止してYへ移行" / "Xを撤回しYを採用"
  const m3 = text.match(
    /([^\s、。を]{1,32})\s*を(?:廃止|撤回|停止|削除)(?:して|し、?)?\s*([^\s、。へに]{1,32})\s*(?:へ|に|を)?(?:移行|採用|切替|切り替え|変更)/,
  );
  if (m3) {
    return { changeFrom: m3[1].trim(), changeTo: m3[2].trim() };
  }

  return { changeFrom: null, changeTo: null };
}

/**
 * Extract a normalized claim slot from a sentence if it is a confirmed
 * decision, config_change, constraint, or rejected statement.
 * Pending/unverified statements and questions always return null.
 */
export function extractClaimSlot(sentence, { projectId = 'default' } = {}) {
  if (!sentence || typeof sentence !== 'object') return null;
  if (sentence.suspectedInjection === true) return null;

  const text = String(sentence.text || '').trim();
  if (!text) return null;

  // Reject questions immediately
  if (QUESTION_RE.test(text)) return null;

  // Strict status check: only confirmed claims can enter the slot ledger
  const status = sentence.status ?? sentence.statusHint ?? null;
  if (status !== 'confirmed') return null;

  const kind = sentence.kind ?? sentence.kindHint ?? null;
  if (!ELIGIBLE_KINDS.has(kind)) return null;

  const scope = String(projectId || 'default').trim() || 'default';
  const env = detectEnv(text);
  const subject = detectSubject(text);
  if (!subject) return null;

  const { changeFrom, changeTo } = extractChangePair(text);
  const isAdditive = ADDITIVE_RE.test(text);
  const value = changeTo || extractValue(text, subject);
  const slotKey = `${scope}::${env}::${subject}`;

  return {
    slotKey,
    scope,
    env,
    subject,
    value,
    isAdditive,
    changeFrom,
    changeTo,
  };
}

function getEffectiveAt(ep) {
  return String(ep?.updatedAt || ep?.date || '');
}

function makeRef(episodeId, sentence, index) {
  const sid = sentence?.id ? String(sentence.id) : `S${index + 1}`;
  return `${episodeId}:${sid}`;
}

/**
 * Resolve cross-thread supersedes across an array of episodes without mutating input.
 * Returns { episodes, slotLedger, supersededCount, activeSlotsCount }.
 */
export function resolveCrossThreadSupersedes(episodes) {
  const list = Array.isArray(episodes) ? episodes : [];

  // Deep-clone episodes and sentences so callers are never mutated
  const cloned = list
    .map((ep, origIndex) => ({
      origIndex,
      effectiveAt: getEffectiveAt(ep),
      episode: {
        ...ep,
        selectedSentences: Array.isArray(ep?.selectedSentences)
          ? ep.selectedSentences.map((s) => (s && typeof s === 'object' ? { ...s } : s))
          : [],
      },
    }))
    .sort((a, b) => {
      const cmp = a.effectiveAt.localeCompare(b.effectiveAt);
      return cmp !== 0 ? cmp : a.origIndex - b.origIndex;
    });

  // slotKey -> array of active entries { ref, sentence, slot, effectiveAt }
  const activeBySlot = new Map();
  // subject -> array of active entries across envs (used only when explicit changeFrom matches)
  const activeBySubject = new Map();
  // slotKey -> metadata for final ledger
  const ledgerMap = new Map();

  let supersededCount = 0;

  const markSuperseded = (oldEntry, newRef, newSentence) => {
    if (oldEntry.sentence.lifecycle === 'superseded') return;
    oldEntry.sentence.lifecycle = 'superseded';
    oldEntry.sentence.supersededBy = newRef;
    if (!Array.isArray(newSentence.supersedes)) {
      newSentence.supersedes = [];
    }
    if (!newSentence.supersedes.includes(oldEntry.ref)) {
      newSentence.supersedes.push(oldEntry.ref);
    }
    supersededCount++;
  };

  for (const item of cloned) {
    const ep = item.episode;
    const epId = ep.id ? String(ep.id) : `ep-${item.origIndex + 1}`;
    const projectId = ep.projectId || 'default';

    for (let i = 0; i < ep.selectedSentences.length; i++) {
      const s = ep.selectedSentences[i];
      if (!s || typeof s !== 'object') continue;

      const ref = makeRef(epId, s, i);
      const slot = extractClaimSlot(s, { projectId });

      s.slotKey = slot ? slot.slotKey : null;
      s.slotValue = slot ? slot.value : null;
      s.supersededBy = null;
      s.supersedes = [];

      if (!slot) {
        s.lifecycle = s.status === 'retracted' ? 'retracted' : 'active';
        continue;
      }

      const kind = s.kind ?? s.kindHint ?? null;
      const isRetraction = kind === 'rejected' || (!slot.changeTo && RETRACTION_RE.test(String(s.text || '')));
      s.lifecycle = isRetraction ? 'retracted' : 'active';

      const existingInSlot = activeBySlot.get(slot.slotKey) || [];
      const newVal = slot.value;

      // Case A: Explicit transition (changeFrom -> changeTo) or retraction
      if (slot.changeFrom || isRetraction) {
        for (const oldEntry of existingInSlot) {
          if (oldEntry.sentence.lifecycle !== 'active') continue;
          if (slot.changeFrom) {
            if (!oldEntry.slot.value || oldEntry.slot.value === slot.changeFrom) {
              markSuperseded(oldEntry, ref, s);
            }
          } else if (isRetraction) {
            markSuperseded(oldEntry, ref, s);
          }
        }

        // Only match same subject in same scope & env when checking explicit changeFrom
        if (slot.changeFrom) {
          const sameSubjEntries = activeBySubject.get(`${slot.scope}::${slot.subject}`) || [];
          for (const oldEntry of sameSubjEntries) {
            if (oldEntry.sentence.lifecycle !== 'active') continue;
            if (oldEntry.slot.env !== slot.env) continue;
            if (oldEntry.slot.value === slot.changeFrom) {
              markSuperseded(oldEntry, ref, s);
            }
          }
        }
      } else if (!slot.isAdditive && newVal !== null) {
        // Case B: Non-additive confirmed statement in exact same (scope, env, subject) with a different value
        for (const oldEntry of existingInSlot) {
          if (oldEntry.sentence.lifecycle !== 'active') continue;
          if (oldEntry.slot.value !== null && oldEntry.slot.value !== newVal) {
            markSuperseded(oldEntry, ref, s);
          }
        }
      }

      const nextInSlot = existingInSlot.filter((e) => e.sentence.lifecycle === 'active');
      if (s.lifecycle === 'active') {
        const entry = { ref, sentence: s, slot, effectiveAt: item.effectiveAt };
        nextInSlot.push(entry);

        const subjKey = `${slot.scope}::${slot.subject}`;
        const subjList = (activeBySubject.get(subjKey) || []).filter(
          (e) => e.sentence.lifecycle === 'active',
        );
        subjList.push(entry);
        activeBySubject.set(subjKey, subjList);
      }
      activeBySlot.set(slot.slotKey, nextInSlot);

      const ledgerEntry = ledgerMap.get(slot.slotKey) || {
        slotKey: slot.slotKey,
        scope: slot.scope,
        env: slot.env,
        subject: slot.subject,
        activeRef: null,
        activeValue: null,
        history: [],
      };
      ledgerEntry.history.push({
        ref,
        value: slot.value,
        isAdditive: slot.isAdditive,
        lifecycle: s.lifecycle,
        effectiveAt: item.effectiveAt,
      });
      if (s.lifecycle === 'active') {
        ledgerEntry.activeRef = ref;
        ledgerEntry.activeValue = slot.value;
      }
      ledgerMap.set(slot.slotKey, ledgerEntry);
    }
  }

  const slotLedger = {};
  let activeSlotsCount = 0;
  for (const [key, entry] of ledgerMap.entries()) {
    const activeEntries = activeBySlot.get(key) || [];
    if (activeEntries.length > 0) {
      activeSlotsCount++;
    } else {
      entry.activeRef = null;
      entry.activeValue = null;
    }
    slotLedger[key] = entry;
  }

  return {
    episodes: cloned.map((c) => c.episode),
    slotLedger,
    supersededCount,
    activeSlotsCount,
  };
}
