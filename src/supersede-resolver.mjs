/**
 * Deterministic cross-thread contradiction & supersede resolver.
 * Tracks confirmed decision/config slots per (scope, env, subject) with zero false positives.
 */

const ELIGIBLE_KINDS = new Set(['decision', 'config_change', 'constraint', 'rejected']);
const ADDITIVE_RE =
  /追加|併用|も残す|も対応|も維持|も使える|加えて|に加え|並行|\b(?:also|in addition|as well)\b/i;
const QUESTION_RE = /[?？]\s*$|か[?？]|でしょうか|ますか[。?？]?$/;
const RETRACTION_RE = /撤回|廃止|却下|見送り|削除/;
const NON_COMMITTAL_RE =
  /(?:検討中|未確定|提案だけ|提案のみ|まだ変更しない|変更しない|変更なし|見送|却下|保留|未実施|未着手|\bpending\b|\bproposal\b)/i;

const ENV_RULES = [
  { env: 'prod', re: /本番|\bprod\b|\bproduction\b/i },
  { env: 'stg', re: /検証|ステージング|\bstg\b|\bstaging\b/i },
  { env: 'dev', re: /開発|ローカル|\bdev\b|\blocal\b/i },
  {
    env: 'test',
    re: /テスト(?:環境|系)|QA(?:環境)?|\bqa\b|\bin\s+test(?:ing)?\b|\btest(?:ing)?\s+env(?:ironment)?\b/i,
  },
];

const SUBJECT_RULES = [
  { subject: 'ttl', re: /有効期限|保持期間|\bttl\b/i },
  { subject: 'max_size', re: /最大サイズ|上限サイズ|\bmax[_-]?size\b|\bsize[_-]?limit\b/i },
  { subject: 'timeout', re: /タイムアウト|\btimeout\b/i },
  { subject: 'port', re: /ポート|\bport\b|待ち受け/i },
  { subject: 'max_threads', re: /最大スレッド|スレッド数|\bmax[_-]?threads\b|\bthreads?\b/i },
  { subject: 'budget', re: /予算|\bbudget\b|トークン上限/i },
  { subject: 'ram_limit', re: /メモリ上限|RAM上限|\bram[_-]?limit\b|\bmemory[_-]?limit\b/i },
  { subject: 'interval', re: /実行間隔|間隔|周期|\binterval\b/i },
  { subject: 'retry', re: /リトライ|再試行|\bretry\b|\bmax[_-]?retries\b/i },
  { subject: 'rate_limit', re: /レート制限|\brate[_-]?limit\b/i },
  { subject: 'model', re: /使用モデル|採用モデル|モデル名|\bmodel\b/i },
  { subject: 'concurrency', re: /並列数|同時実行|\bconcurrency\b/i },
  { subject: 'cache', re: /キャッシュ|\bcache\b/i },
];

const STRUCTURED_SUBJECT_SET = new Set(SUBJECT_RULES.map((r) => r.subject));

const ENV_QUALIFIER_IGNORE_RE =
  /^(?:開発(?:環境|系)?|検証(?:環境|系)?|ステージング|本番(?:環境|系)?|テスト(?:環境|系)|qa(?:環境)?|dev|development|stg|staging|prod|production|local|global|default|設定|構成|全体|今回|現行|現在|既存|最新|最終|新しい|古い|the|a|an|this|that)$/i;

const SINGLE_VALUE_ATTR_NOUN_RE =
  /(?:数|上限|下限|閾値|しきい値|サイズ|容量|期間|間隔|周期|時刻|日時|期限|ポート|タイムアウト|方式|保存先|通知先|接続先|宛先|既定値|設定値|値|バージョン|リージョン|モデル|比率|割合|頻度|件数|回数|人数|日数|秒数|分数|時間|\b(?:count|size|limit|timeout|port|ttl|region|default|method|mode|host|url|path|version|ratio|interval|retries|concurrency|cap|budget|threshold)\b)$/i;

const VALUE_UNIT_RE =
  /(\d+(?:,\d{3})*(?:\.\d+)?(?:ms|sec|secs|min|mins|hr|hrs|秒|分|時間|日|営業日|KiB|MiB|GiB|TiB|PiB|GB|MB|KB|TB|PB|B|h|s|%|万円|千円|円|件|回|名|並列|スレッド))(?![A-Za-z])/i;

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

function detectSubjectInfo(text) {
  for (const rule of SUBJECT_RULES) {
    if (rule.re.test(text)) return { subject: rule.subject, isStructured: true };
  }

  // Fallback: explicit CLI flag (--foo-bar), file path, or config-like snake_case key
  const flagMatch = text.match(/--([a-z][a-z0-9-]{2,})/i);
  if (flagMatch) return { subject: flagMatch[1].toLowerCase().replace(/-/g, '_'), isStructured: true };

  const pathMatch = text.match(/(?:\/[a-zA-Z0-9._-]+){2,}/);
  if (pathMatch) return { subject: pathMatch[0].toLowerCase(), isStructured: true };

  for (const m of text.matchAll(/\b([a-z][a-z0-9]*_[a-z0-9_]+)\b/gi)) {
    if (isLikelyConfigSnakeKey(m[1], text)) {
      return { subject: m[1].toLowerCase(), isStructured: true };
    }
  }

  const generic = detectGenericSubject(text);
  if (generic) return { subject: generic, isStructured: false };

  return null;
}

function extractValueDimension(value) {
  const s = String(value ?? '').trim();
  if (!s) return null;
  if (/^\d{1,2}:\d{2}(?::\d{2})?$/.test(s)) return 'clock';
  if (/^\d+(?:,\d{3})*(?:\.\d+)?(?:ms|us|ns|秒|分|時間|日|営業日|sec|secs|min|mins|hr|hrs|h|d)$/i.test(s)) {
    return 'duration';
  }
  if (/^\d+(?:,\d{3})*(?:\.\d+)?(?:b|kb|mb|gb|tb|pb|kib|mib|gib|tib|pib)$/i.test(s)) {
    return 'bytes';
  }
  if (/^\d+(?:,\d{3})*(?:\.\d+)?(?:万円|千円|円)$/.test(s)) return 'currency';
  if (/^\d+(?:,\d{3})*(?:\.\d+)?%$/.test(s)) return 'percent';
  if (/^\d+(?:,\d{3})*(?:\.\d+)?(?:件|個|本|台|回|名|並列|スレッド)$/.test(s)) return 'count';
  if (/^(?:true|false|on|off)$/i.test(s)) return 'bool';
  if (/^\d+(?:,\d{3})*(?:\.\d+)?$/.test(s)) return 'number';
  return 'text';
}

function valueDimensionsCompatible(dimA, dimB) {
  if (!dimA || !dimB || dimA === dimB) return true;
  const pair = new Set([dimA, dimB]);
  if (pair.has('number') && pair.has('count')) return true;
  return false;
}

function cleanQualifier(raw) {
  let q = String(raw || '')
    .toLowerCase()
    .replace(/^(?:開発|検証|ステージング|本番|テスト)(?:環境|系)?の?/i, '')
    .replace(/^(?:dev|stg|staging|prod|production|the|a|an)\s+/i, '')
    .replace(/(?:の件|について|に関して|サーバー?|サービス)$/u, (m) => (m === 'サーバー' || m === 'サーバ' || m === 'サービス' ? m : ''))
    .trim();
  if (!q || q.length < 2 || q.length > 28) return null;
  if (ENV_QUALIFIER_IGNORE_RE.test(q)) return null;
  if (GENERIC_SUBJECT_BLOCKLIST.has(q)) return null;
  return q;
}

/**
 * Extract the component/entity qualifier modifying a structured subject.
 * e.g.
 *   「フロントエンドはポート3000で動かす」 -> 'フロントエンド'
 *   「Frontend uses port 3000」 -> 'frontend'
 *   「APIタイムアウトは5秒に決定」 -> 'api'
 *   「WebSocketタイムアウトは10秒に変更」 -> 'websocket'
 *   「キャッシュのTTLは300秒に設定」 -> 'キャッシュ'
 */
function extractQualifier(text, subject) {
  const s = String(text || '').trim();
  if (!s || !STRUCTURED_SUBJECT_SET.has(subject)) return null;

  // 1. Japanese: 「<entity>の<attr>」 or 「<entity>は<attr>」
  const mJpAttr = s.match(
    /(?:^|[、。]\s*)([A-Za-z0-9\u30a0-\u30ff\u4e00-\u9fff._-]{2,24}?)(?:は|の)\s*(?:待ち受け)?(?:タイムアウト|ポート|TTL|最大サイズ|上限サイズ|キャッシュ|レート制限|有効期限|保持期間|スレッド数|最大スレッド|メモリ上限|RAM上限|実行間隔|間隔|リトライ|再試行|並列数|同時実行|使用モデル|採用モデル|予算)/i,
  );
  if (mJpAttr) {
    const q = cleanQualifier(mJpAttr[1]);
    if (q) return q;
  }

  // 2. Japanese compound prefix directly attached to attribute noun: 「APIタイムアウト」「WebSocketタイムアウト」
  const mJpPrefix = s.match(
    /(?:^|[、。の\s])([A-Za-z0-9\u30a0-\u30ff\u4e00-\u9fff_-]{2,20}?)(?:タイムアウト|ポート|TTL|最大サイズ|上限サイズ|キャッシュ|レート制限|有効期限|保持期間)/i,
  );
  if (mJpPrefix) {
    const q = cleanQualifier(mJpPrefix[1]);
    if (q) return q;
  }

  // 3. English: "Frontend uses port 3000" / "API timeout is 5 seconds" / "WebSocket timeout is 10s"
  const mEn = s.match(
    /(?:^|[,.;]\s*)(?:the\s+|a\s+|an\s+)?([A-Za-z][A-Za-z0-9._-]{1,22})\s+(?:(?:uses?|has|sets?|keeps?|runs?|is|on)\s+)?(?:port|timeout|ttl|max[_ -]?size|cache|rate[_ -]?limit|retries?|interval|concurrency|threads?|budget|memory[_ -]?limit)\b/i,
  );
  if (mEn) {
    const q = cleanQualifier(mEn[1]);
    if (q) return q;
  }

  return null;
}

function hasSingleValueAttributeCue(text, subject) {
  if (SINGLE_VALUE_ATTR_NOUN_RE.test(String(subject || ''))) return true;
  if (/の[^、。はがもをにで]{1,14}(?:は|を|が)/.test(String(text || ''))) return true;
  if (/\b[a-z][a-z0-9_ -]{1,24}\s+(?:is|was|are|were|should be|will be)\b/i.test(String(text || ''))) {
    // Only treat English "X is Y" as single-value if X looks like a specific attribute
    const m = String(text || '').match(/^(.+?)\s+(?:is|was|are|were|should be|will be)\b/i);
    if (m && SINGLE_VALUE_ATTR_NOUN_RE.test(m[1].trim())) return true;
  }
  return false;
}

function isNonExclusiveAspectDecision(oldText, newText) {
  const verbRe = /([\u3040-\u309f\u4e00-\u9fff]{2,8}(?:する|化する|動かす|使う|立てる|置く|残す|入れる|起動する|常駐化する|配置する|デプロイする|実行する))/;
  const oldV = String(oldText || '').match(verbRe)?.[1] || null;
  const newV = String(newText || '').match(verbRe)?.[1] || null;
  if (oldV && newV && oldV !== newV) return true;
  return false;
}

const GENERIC_SUBJECT_BLOCKLIST = new Set([
  'これ', 'それ', 'あれ', 'ここ', 'そこ', '今回', '場合', '以上', '以下', '対象',
  '内容', '方法', '理由', '結果', '状態', '作業', '予定', '確認', '対応', '変更',
  '設定', '利用', '使用', '管理', '全部', '全体', '一部', '別件', '別途', '直接',
  '基本', '通常', '実際', '問題', '必要', '昨日', '今日', '明日', '本日', '現在',
  '以前', '以降', '時点', '最初', '最後', '最終', 'その他', 'もの', 'こと', 'ところ',
  'ため', 'this', 'that', 'it', 'they', 'we', 'you', 'there', 'here', 'issue',
]);

const ENGLISH_LEADING_VERB_RE =
  /^(?:(?:migrated?|moved?|changed?|updated?|switched?|set|raised?|lowered?|increased?|reduced?|rolled?\s+back|reverted?|use|using|change|update|configure|configured|enable|disable|enabled|disabled|migrate|move|switch|raise|lower|increase|reduce|revert|roll\s+back)\s+)+/i;

function normalizeGenericSubject(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/^[「『"'(\s]+|[」』"')\s]+$/g, '')
    .replace(/(?:の件|について|に関して)$/u, '')
    .trim();
}

function stripEnglishSubject(raw) {
  let s = String(raw || '').trim();
  s = s.replace(ENGLISH_LEADING_VERB_RE, '');
  s = s.replace(/^(?:the|a|an)\s+/i, '');
  return normalizeGenericSubject(s);
}

function isValidGenericSubject(subject) {
  if (!subject || subject.length < 2 || subject.length > 48) return false;
  if (GENERIC_SUBJECT_BLOCKLIST.has(subject)) return false;
  if (/^\d+$/.test(subject)) return false;
  if (/^(?:の|は|が|を|に|で|と|も)+$/.test(subject)) return false;
  return true;
}

/**
 * Fixed SUBJECT_RULES outside the list: extract a normalized generic subject
 * from `<subject>は/を<value>`, `<subject> is <value>`, or `from <old> to <new>`.
 */
function detectGenericSubject(text) {
  const t = String(text || '').trim();
  if (!t) return null;

  let m = t.match(/^(.+?)\s+(?:is|was|are|were|should be|will be)\s+/i);
  if (m) {
    const subj = stripEnglishSubject(m[1]);
    if (isValidGenericSubject(subj)) return subj;
  }

  m = t.match(/^(.+?)\s+from\s+.+?\s+to\s+/i);
  if (m) {
    const subj = stripEnglishSubject(m[1]);
    if (isValidGenericSubject(subj)) return subj;
  }

  m = t.match(/^(?:Set|Change|Update|Use|Configure|Enable|Disable)\s+(.+?)\s+(?:to|from)\b/i);
  if (m) {
    const subj = stripEnglishSubject(m[1]);
    if (isValidGenericSubject(subj)) return subj;
  }

  for (const mm of t.matchAll(/(?:^|[、。]\s*)([^\s、。はがもをにで:：=]{2,40})\s*(?:は|を)/g)) {
    const subj = normalizeGenericSubject(mm[1]);
    if (isValidGenericSubject(subj)) return subj;
  }
  return null;
}

function cleanChangeValue(raw) {
  return String(raw || '')
    .trim()
    .replace(/^["'`「『]+|["'`」』]+$/g, '')
    .trim();
}

function extractValue(text, subject) {
  if (!text) return null;

  // Time of day (e.g. 02:00 / 03:30)
  const timeMatch = text.match(/\b\d{1,2}:\d{2}(?::\d{2})?\b/);
  if (timeMatch) return timeMatch[0];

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

  // Boolean literals
  const boolMatch = text.match(/\b(true|false)\b/i);
  if (boolMatch) return boolMatch[1].toLowerCase();

  // Version/model-like identifier after model keyword
  if (subject === 'model') {
    const m = text.match(/\b([A-Za-z][A-Za-z0-9._-]*\d[A-Za-z0-9._-]*)\b/);
    if (m) return m[1];
  }

  const genericValue = extractGenericValue(text);
  if (genericValue) return genericValue;

  // Standalone number
  const numMatch = text.match(/\b(\d+(?:\.\d+)?)\b/);
  if (numMatch) return numMatch[1];

  return null;
}

function extractGenericValue(text) {
  const t = String(text || '').trim();
  if (!t) return null;

  // English: "Primary region is us-east-1"
  let m = t.match(/^.+?\s+(?:is|was|are|were|should be|will be)\s+(.+)$/i);
  if (m) {
    let v = m[1].trim();
    v = v.replace(/\s+(?:because|instead of|rather than)\b.*$/i, '');
    v = v.replace(/[.。]+$/, '').trim();
    if (v && v.length <= 64) return v;
  }

  // Japanese: value after the first は/を marker
  m = t.match(/^[^、。]*?(?:は|を)\s*(.+)$/u);
  if (m) {
    let rest = m[1].trim();
    const pair = rest.match(
      /^(.+?)\s*から\s*(.+?)\s*(?:へ|に)\s*(?:変更|移行|切替|切り替え|更新|引き上げ|引き下げ|戻す|戻し|短縮|延長|採用|設定|完了)/u,
    );
    if (pair) return cleanChangeValue(pair[2]);
    rest = rest.split(/[。；;、]/)[0].trim();
    rest = rest
      .replace(
        /\s*(?:を採用(?:する|した)?|を選択(?:する|した)?|に設定(?:する|した)?|に決定(?:する|した)?|に変更(?:する|した)?|へ変更(?:する|した)?|に移行(?:する|した)?|へ移行(?:する|した)?|に切り替え(?:る|た)?|へ切り替え(?:る|た)?|に固定(?:する|した)?|のまま|とする|にする|です|でした|ます|ました|した|する|完了|済み).*$/u,
        '',
      )
      .trim();
    if (rest && rest.length <= 64) return rest;
  }
  return null;
}

function extractChangePair(text) {
  const s = String(text || '');

  // Pattern 0: Japanese marker-aware (spaces/times/multiword values allowed)
  const m0 = s.match(
    /(?:は|を|:|：|=)\s*([^、。]{1,40}?)\s*から\s*([^、。]{1,40}?)\s*(?:へ|に)\s*(?:変更|移行|切替|切り替え|更新|引き上げ|引き下げ|戻す|戻し|短縮|延長|採用|設定|完了)/u,
  );
  if (m0) {
    return { changeFrom: cleanChangeValue(m0[1]), changeTo: cleanChangeValue(m0[2]) };
  }

  // Pattern 0b: English "from X to Y"
  const mEn = s.match(
    /\bfrom\s+(.+?)\s+to\s+(.+?)(?=\s+(?:because|instead|and|in|on|for)\b|[.,;]|$)/i,
  );
  if (mEn) {
    return { changeFrom: cleanChangeValue(mEn[1]), changeTo: cleanChangeValue(mEn[2]) };
  }

  // Pattern 0c: Japanese "XはやめてYに変更"
  const mY = s.match(
    /([^\s、。]{1,32}|[A-Za-z0-9._ -]{1,32}?)\s*(?:は|を)?\s*やめて\s*([^\s、。]{1,32}?)\s*(?:へ|に)\s*(?:変更|移行|切替|切り替え|更新|引き上げ|引き下げ|戻す|戻し|設定)/u,
  );
  if (mY) {
    return { changeFrom: cleanChangeValue(mY[1]), changeTo: cleanChangeValue(mY[2]) };
  }

  // Pattern 1: "30秒から60秒へ変更" / "5432から5542に移行"
  const m1 = s.match(
    /([^\s、。→にをへ]{1,32})\s*から\s*([^\s、。→にをへ]{1,32})\s*(?:へ|に)?(?:変更|移行|切替|切り替え|更新|引き上げ|引き下げ|戻す|戻し|短縮|延長)/,
  );
  if (m1) {
    return { changeFrom: cleanChangeValue(m1[1]), changeTo: cleanChangeValue(m1[2]) };
  }

  // Pattern 2: "5432 → 5542" / "A -> B"
  const m2 = s.match(/\s*(?:→|->|=>)\s*/);
  if (m2) {
    const pre = s.slice(0, m2.index).trim().match(/([^\s、。→>-]{1,32})$/);
    const post = s.slice(m2.index + m2[0].length).trim().match(/^([^\s、。→]{1,32})/);
    if (pre && post) {
      return { changeFrom: cleanChangeValue(pre[1]), changeTo: cleanChangeValue(post[1]) };
    }
  }

  // Pattern 3: "Xを廃止してYへ移行" / "Xを撤回しYを採用"
  const m3 = s.match(
    /([^\s、。を]{1,32})\s*を(?:廃止|撤回|停止|削除)(?:して|し、?)?\s*([^\s、。へに]{1,32})\s*(?:へ|に|を)?(?:移行|採用|切替|切り替え|変更)/,
  );
  if (m3) {
    return { changeFrom: cleanChangeValue(m3[1]), changeTo: cleanChangeValue(m3[2]) };
  }

  return { changeFrom: null, changeTo: null };
}

function extractCodeIds(text) {
  const ids = new Set();
  for (const m of String(text || '').matchAll(/\b[a-z][a-z0-9]*(?:[_-][a-z0-9]+)+\b/gi)) {
    ids.add(m[0].toLowerCase());
  }
  return Array.from(ids);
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

  // Reject conditional / pending / non-committal proposals immediately
  if (NON_COMMITTAL_RE.test(text)) return null;

  // Strict status check: only confirmed claims can enter the slot ledger
  const status = sentence.status ?? sentence.statusHint ?? null;
  if (status !== 'confirmed') return null;

  const kind = sentence.kind ?? sentence.kindHint ?? null;
  if (!ELIGIBLE_KINDS.has(kind)) return null;

  const scope = String(projectId || 'default').trim() || 'default';
  const env = detectEnv(text);
  const subjectInfo = detectSubjectInfo(text);
  if (!subjectInfo) return null;
  const { subject, isStructured } = subjectInfo;
  const qualifier = isStructured ? extractQualifier(text, subject) : null;

  const { changeFrom, changeTo } = extractChangePair(text);
  const isAdditive = ADDITIVE_RE.test(text);
  const value = changeTo || extractValue(text, subject);
  const valueDim = extractValueDimension(value);
  const isSingleValueAttr = isStructured || hasSingleValueAttributeCue(text, subject);
  const slotKey = `${scope}::${env}::${subject}`;

  return {
    slotKey,
    scope,
    env,
    qualifier,
    subject,
    isStructured,
    isSingleValueAttr,
    value,
    valueDim,
    isAdditive,
    changeFrom,
    changeTo,
    codeIds: extractCodeIds(text),
  };
}

const DURATION_UNIT_TO_MS = new Map([
  ['ms', 1],
  ['s', 1000],
  ['sec', 1000],
  ['secs', 1000],
  ['秒', 1000],
  ['min', 60 * 1000],
  ['mins', 60 * 1000],
  ['分', 60 * 1000],
  ['h', 60 * 60 * 1000],
  ['hr', 60 * 60 * 1000],
  ['hrs', 60 * 60 * 1000],
  ['時間', 60 * 60 * 1000],
]);

const BYTE_UNIT_TO_BYTES = new Map([
  ['b', 1],
  ['kb', 1024],
  ['kib', 1024],
  ['mb', 1024 ** 2],
  ['mib', 1024 ** 2],
  ['gb', 1024 ** 3],
  ['gib', 1024 ** 3],
  ['tb', 1024 ** 4],
  ['tib', 1024 ** 4],
  ['pb', 1024 ** 5],
  ['pib', 1024 ** 5],
]);

function parseNormalizedQuantity(value) {
  const s = String(value ?? '').trim().toLowerCase();
  if (!s) return null;
  const m = s.match(/^(\d+(?:,\d{3})*(?:\.\d+)?)\s*([a-z\u3040-\u30ff\u4e00-\u9fff]+)$/i);
  if (!m) return null;
  const num = Number(m[1].replace(/,/g, ''));
  if (!Number.isFinite(num)) return null;
  const unit = m[2].toLowerCase();
  if (DURATION_UNIT_TO_MS.has(unit)) {
    return { dimension: 'duration', magnitude: num * DURATION_UNIT_TO_MS.get(unit) };
  }
  if (BYTE_UNIT_TO_BYTES.has(unit)) {
    return { dimension: 'bytes', magnitude: num * BYTE_UNIT_TO_BYTES.get(unit) };
  }
  return null;
}

function valuesEqual(a, b) {
  const sa = String(a ?? '').trim().toLowerCase();
  const sb = String(b ?? '').trim().toLowerCase();
  if (sa === sb) return true;
  const qa = parseNormalizedQuantity(sa);
  const qb = parseNormalizedQuantity(sb);
  if (qa && qb && qa.dimension === qb.dimension) {
    return Math.abs(qa.magnitude - qb.magnitude) <= 1e-6 * Math.max(1, Math.abs(qa.magnitude), Math.abs(qb.magnitude));
  }
  return false;
}

function slotsConflict(oldEntry, newSlot) {
  const oldSlot = oldEntry?.slot;
  const a = oldSlot?.codeIds || [];
  const b = newSlot?.codeIds || [];
  if (a.length > 0 && b.length > 0) {
    const shared = a.some((x) => b.includes(x));
    if (!shared) return true;
  }
  if (oldSlot?.qualifier && newSlot?.qualifier && oldSlot.qualifier !== newSlot.qualifier) {
    return true;
  }
  if (oldSlot?.valueDim && newSlot?.valueDim && !valueDimensionsCompatible(oldSlot.valueDim, newSlot.valueDim)) {
    return true;
  }
  return false;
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
          if (slotsConflict(oldEntry, slot)) continue;
          if (slot.changeFrom) {
            if (!oldEntry.slot.value || valuesEqual(oldEntry.slot.value, slot.changeFrom)) {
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
            if (slotsConflict(oldEntry, slot)) continue;
            if (valuesEqual(oldEntry.slot.value, slot.changeFrom)) {
              markSuperseded(oldEntry, ref, s);
            }
          }
        }
      } else if (!slot.isAdditive && newVal !== null && slot.isSingleValueAttr) {
        // Case B: Non-additive confirmed statement in exact same (scope, env, qualifier, subject)
        // with a single-value attribute and a compatible value dimension.
        for (const oldEntry of existingInSlot) {
          if (oldEntry.sentence.lifecycle !== 'active') continue;
          if (!oldEntry.slot.isSingleValueAttr) continue;
          if (slotsConflict(oldEntry, slot)) continue;
          if (!slot.isStructured && isNonExclusiveAspectDecision(oldEntry.sentence.text, s.text)) {
            continue;
          }
          if (oldEntry.slot.value !== null && !valuesEqual(oldEntry.slot.value, newVal)) {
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
