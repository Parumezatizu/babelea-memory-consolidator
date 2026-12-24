// Auxiliary SQLite FTS index support for T3 conversation history.
// Shared by the indexer CLI and the search entrypoints. Never logs text or secrets.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const DEFAULT_T3_STATE_DB =
  process.env.T3_STATE_DB || path.join(os.homedir(), ".t3", "userdata", "statev2.sqlite");
export const HISTORY_SUBDIR = "history";
export const HISTORY_DB_NAME = "t3-history.sqlite";
export const HISTORY_SCHEMA_VERSION = "1";

export function historyPaths(root) {
  const dir = path.join(root, HISTORY_SUBDIR);
  const db = path.join(dir, HISTORY_DB_NAME);
  return { dir, db, prev: `${db}.prev`, lock: path.join(dir, "index.lock") };
}

// ---------- normalization and tokenization ----------

const CJK_RE =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\u3005\u3006\uf900-\ufaff]/;

export function normalizeText(text) {
  return text.normalize("NFKC").toLowerCase();
}

function isCjk(ch) {
  return CJK_RE.test(ch);
}

function isAlnum(ch) {
  return /[a-z0-9]/.test(ch);
}

function isHiragana(ch) {
  return ch >= "\u3040" && ch <= "\u309f";
}

// Builds tokens suited to FTS5 unicode61:
// - ASCII/digit runs (length >= 2)
// - overlapping bigrams for CJK runs (length >= 2), unigram for length 1
function tokenList(normalized) {
  const tokens = [];
  let mode = 0; // 0 none, 1 alnum, 2 cjk
  let run = "";
  const flush = () => {
    if (!run) return;
    if (mode === 1) {
      if (run.length >= 2) tokens.push(run);
    } else if (mode === 2) {
      if (run.length === 1) {
        if (!isHiragana(run)) tokens.push(run);
      } else {
        for (let i = 0; i + 1 < run.length; i += 1) {
          const pair = run.slice(i, i + 2);
          // Pure hiragana bigrams (particles/auxiliaries) add noise; substring
          // fallback covers all-hiragana queries.
          if (isHiragana(pair[0]) && isHiragana(pair[1])) continue;
          tokens.push(pair);
        }
      }
    }
    run = "";
    mode = 0;
  };
  for (const ch of normalized) {
    if (isAlnum(ch)) {
      if (mode !== 1) flush();
      mode = 1;
      run += ch;
    } else if (isCjk(ch)) {
      if (mode !== 2) flush();
      mode = 2;
      run += ch;
    } else {
      flush();
    }
  }
  flush();
  return tokens;
}

export function tokenizeForIndex(text) {
  return tokenList(normalizeText(text));
}

export function tokenizeQuery(query, maxTokens = 96) {
  const normalized = normalizeText(query);
  const seen = new Set();
  const tokens = [];
  for (const t of tokenList(normalized)) {
    if (seen.has(t)) continue;
    seen.add(t);
    tokens.push(t);
    if (tokens.length >= maxTokens) break;
  }
  return { normalized, tokens };
}

// ---------- secret redaction ----------

const REDACTED = "[REDACTED]";

const SENSITIVE_KEY =
  String.raw`[A-Za-z0-9_.-]*?(?:api[_-]?key|apikey|access[_-]?key|secret[_-]?key|private[_-]?key|client[_-]?secret|webhook[_-]?secret|webhook[_-]?url|webhook|password|passwd|passphrase|pwd|token|credential|cookie|authorization|auth[_-]?key|x-api-key)[A-Za-z0-9_.-]*`;

// Ordered from specific/structured secrets to broader assignments.
const SECRET_PATTERNS = [
  // PEM private key blocks (complete or truncated).
  {
    name: "private_key",
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  },
  {
    name: "private_key_header",
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  // Webhook / bot URLs.
  {
    name: "webhook_url",
    re: /https?:\/\/[^\s"'<>]*(?:discord(?:app)?\.com\/api\/webhooks|hooks\.slack\.com\/services|api\.telegram\.org\/bot[0-9]+:|[^\s"'<>]*\/webhooks?(?:\/|$|\?))[^\s"'<>]*/gi,
  },
  {
    name: "webhook_url_generic",
    re: /https?:\/\/[^\s"'<>]*(?:webhook|hooks\.slack)[^\s"'<>]*/gi,
  },
  // Well-known token formats.
  {
    name: "openai_key",
    re: /\bsk-(?:proj-|svcacct-|admin-|ant-)?[A-Za-z0-9_-]{16,}\b/g,
  },
  {
    name: "github_token",
    re: /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{16,}\b/g,
  },
  {
    name: "slack_token",
    re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  },
  {
    name: "aws_access_key",
    re: /\b(?:AKIA|ASIA|AIDA|AROA)[0-9A-Z]{16}\b/g,
  },
  {
    name: "google_api_key",
    re: /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  },
  {
    name: "google_oauth",
    re: /\bya29\.[0-9A-Za-z_-]{16,}\b/g,
  },
  {
    name: "stripe_key",
    re: /\b(?:sk|rk)_live_[0-9A-Za-z]{12,}\b/g,
  },
  {
    name: "tailscale_key",
    re: /\btskey-[A-Za-z0-9_-]{10,}\b/g,
  },
  {
    name: "npm_token",
    re: /\bnpm_[A-Za-z0-9]{16,}\b/g,
  },
  {
    name: "jwt",
    re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  },
  {
    name: "bearer",
    re: /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  },
  // URI userinfo password (http/https, postgres/postgresql, mysql, mariadb, mongodb, redis, amqp, etc.).
  {
    name: "url_credentials",
    re: /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:)(?!\[REDACTED\]@)[^\s@]+@/gi,
    replace: (m, prefix) => `${prefix}${REDACTED}@`,
  },
  // Query string or key=value assignments whose key looks sensitive.
  {
    name: "query_secret",
    re: /([?&](?:[A-Za-z0-9_.-]*?(?:token|key|secret|password|passwd|signature|sig|auth|webhook)[A-Za-z0-9_.-]*)=)[^&\s"'<>#]+/gi,
    replace: (m, prefix) => `${prefix}${REDACTED}`,
  },
  {
    name: "key_value_secret",
    re: new RegExp(
      String.raw`((?:["']?${SENSITIVE_KEY}["']?)\s*(?:=|:)\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;}\]]+)`,
      "gi"
    ),
    replace: (m, prefix) => `${prefix}${REDACTED}`,
  },
  // CLI flags such as --token VALUE / --api-key=VALUE.
  {
    name: "cli_flag_secret",
    re: /(--?(?:token|api-key|apikey|password|passwd|secret|client-secret|webhook-secret|access-token|auth-token)(?:=|\s+))(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi,
    replace: (m, prefix) => `${prefix}${REDACTED}`,
  },
  // Cookie / Set-Cookie header lines.
  {
    name: "cookie_header",
    re: /((?:^|\n)\s*(?:cookie|set-cookie)\s*:\s*)[^\n]+/gi,
    replace: (m, prefix) => `${prefix}${REDACTED}`,
  },
  {
    name: "localized_credentials",
    re: /((?:パスワード|パスフレーズ|暗証番号|APIキー|アクセスキー|秘密鍵|トークン|認証コード|ワンタイムコード|password|api[_ -]?key|secret)\s*(?:は|が|[:：=]|です[。:：])\s*)[^\n。]+/gi,
    replace: (m, prefix) => prefix + REDACTED,
  },
  // High-entropy-looking bare tokens (mixed case + digit, >= 32 alphanumerics).
  // Avoid matching paths/SRI strings/identifiers with separators.
  {
    name: "high_entropy",
    re: /\b(?=[A-Za-z0-9]{32,}={0,2}\b)(?=[^\s]*[A-Z])(?=[^\s]*[a-z])(?=[^\s]*[0-9])[A-Za-z0-9]{32,}={0,2}\b/g,
  },
];

export function redactSecrets(text, detail) {
  let out = String(text);
  let spans = 0;
  for (const p of SECRET_PATTERNS) {
    p.re.lastIndex = 0;
    if (p.replace) {
      out = out.replace(p.re, (...args) => {
        spans += 1;
        return p.replace(...args);
      });
    } else {
      out = out.replace(p.re, () => {
        spans += 1;
        return REDACTED;
      });
    }
    if (detail) {
      const hits = spans - (detail._prev || 0);
      if (hits > 0) detail[p.name] = (detail[p.name] || 0) + hits;
      detail._prev = spans;
    }
  }
  if (detail) delete detail._prev;
  return { text: out, spans };
}

// ---------- index schema ----------

export const INDEX_SCHEMA_SQL = `
PRAGMA journal_mode=DELETE;
PRAGMA synchronous=NORMAL;
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE messages (
  id INTEGER PRIMARY KEY,
  message_id TEXT NOT NULL UNIQUE,
  thread_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  project_title TEXT NOT NULL,
  role TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  text TEXT NOT NULL,
  norm_text TEXT NOT NULL,
  char_count INTEGER NOT NULL
);
CREATE INDEX idx_messages_thread ON messages(thread_id);
CREATE INDEX idx_messages_created ON messages(created_at);
CREATE TABLE token_df (
  token TEXT PRIMARY KEY,
  df INTEGER NOT NULL
) WITHOUT ROWID;
CREATE VIRTUAL TABLE messages_fts USING fts5(
  text_tokens,
  meta_tokens,
  content='',
  contentless_delete=1,
  tokenize='unicode61 remove_diacritics 0'
);
`;

// ---------- search ----------

function escapeFtsToken(t) {
  return `"${t.replace(/"/g, '""')}"`;
}

function sqliteFileUri(p) {
  return `file:${encodeURI(p).replace(/\?/g, "%3F").replace(/#/g, "%23")}`;
}

function isRegularFile(p) {
  try {
    const st = fs.lstatSync(p);
    return st.isFile() && !st.isSymbolicLink();
  } catch (err) {
    if (err && err.code === "ENOENT") return false;
    throw err;
  }
}

function makeHistoryError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export function historyDbExists(root) {
  const { db } = historyPaths(root);
  return isRegularFile(db);
}

function queryCandidates(db, tokens, limit) {
  if (tokens.length === 0) return [];
  const expr = tokens.map(escapeFtsToken).join(" OR ");
  const stmt = db.prepare(
    `SELECT m.id, m.message_id, m.thread_id, m.project_id, m.project_title,
            m.role, m.created_at, m.updated_at, m.text, m.norm_text,
            bm25(messages_fts, 1.0, 0.25) AS rank
     FROM messages_fts
     JOIN messages m ON m.id = messages_fts.rowid
     WHERE messages_fts MATCH ?
     ORDER BY rank
     LIMIT ?`
  );
  return stmt.all(expr, limit);
}

function querySubstring(db, normalizedQuery, limit) {
  if (!normalizedQuery) return [];
  const stmt = db.prepare(
    `SELECT m.id, m.message_id, m.thread_id, m.project_id, m.project_title,
            m.role, m.created_at, m.updated_at, m.text, m.norm_text,
            0.0 AS rank
     FROM messages m
     WHERE instr(m.norm_text, ?) > 0
     ORDER BY m.updated_at DESC
     LIMIT ?`
  );
  return stmt.all(normalizedQuery, limit);
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while (count < 20) {
    const idx = haystack.indexOf(needle, pos);
    if (idx < 0) break;
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

export function searchHistory({
  root,
  query,
  limit = 80,
  maxMatches = 8,
  timeoutMs = 5000,
}) {
  const { db: dbPath } = historyPaths(root);
  if (!isRegularFile(dbPath)) {
    return { available: false, matches: [] };
  }

  let db;
  try {
    db = new DatabaseSync(`${sqliteFileUri(dbPath)}?mode=ro`, {
      readOnly: true,
    });
    db.exec(`PRAGMA busy_timeout=${Number.isFinite(timeoutMs) ? Math.max(100, timeoutMs) : 5000}`);

    const metaStmt = db.prepare("SELECT value FROM meta WHERE key = ?");
    const schemaRow = metaStmt.get("schema_version");
    if (!schemaRow || String(schemaRow.value) !== HISTORY_SCHEMA_VERSION) {
      throw makeHistoryError(
        "history_incompatible",
        "会話履歴インデックスの形式が対応していません"
      );
    }
    const docsRow = metaStmt.get("message_count");
    const totalDocs = Math.max(1, Number(docsRow?.value || 1));

    const { normalized, tokens: queryTokens } = tokenizeQuery(query);
    const dfStmt = db.prepare("SELECT df FROM token_df WHERE token = ?");
    const tokenInfo = queryTokens.map((token) => {
      const row = dfStmt.get(token);
      const df = row ? Number(row.df) : 0;
      const idf =
        df > 0
          ? Math.log(1 + totalDocs / df)
          : Math.log(1 + totalDocs) * 1.5;
      return { token, df, idf };
    });
    const presentTokens = tokenInfo.filter((t) => t.df > 0);
    const totalWeight = tokenInfo.reduce((sum, t) => sum + t.idf, 0) || 1;
    const tokenWeights = new Map(tokenInfo.map((t) => [t.token, t]));

    let rows = [];
    if (presentTokens.length > 0) {
      rows = queryCandidates(
        db,
        presentTokens.map((t) => t.token),
        limit
      );
    }
    const collapsed = normalized.replace(/\s+/g, " ").trim();
    if (rows.length === 0 && collapsed) {
      rows = querySubstring(db, collapsed, limit);
      if (rows.length === 0 && collapsed.length > 1 && presentTokens.length > 0) {
        // Tokenized forms sometimes differ around punctuation; try plain substring.
        const compact = collapsed.replace(/[?？。！!、,，.「」『』"'()（）]/g, " ").replace(/\s+/g, " ").trim();
        if (compact && compact !== collapsed) {
          rows = querySubstring(db, compact, limit);
        }
      }
    }

    if (rows.length === 0) {
      return { available: true, matches: [] };
    }

    const phraseCandidates = [];
    if (collapsed.length >= 3) {
      phraseCandidates.push(collapsed);
      const stripped = collapsed
        .replace(/[?？。！!、,，.]+$/g, "")
        .trim();
      if (stripped.length >= 3 && stripped !== collapsed) phraseCandidates.push(stripped);
    }

    const rankValues = rows.map((r) => Math.max(0, -Number(r.rank || 0)));
    const maxRank = Math.max(1e-9, ...rankValues);

    const scored = [];
    for (const row of rows) {
      const normText = String(row.norm_text || "");
      const titleNorm = normalizeText(String(row.project_title || ""));
      const combined = `${normText}\n${titleNorm}`;
      let matchedWeight = 0;
      let matchedCount = 0;
      let bestToken = null;
      for (const info of tokenInfo) {
        if (info.df > 0 && combined.includes(info.token)) {
          matchedWeight += info.idf;
          matchedCount += 1;
          if (!bestToken || info.idf > bestToken.idf) bestToken = info;
        }
      }
      const coverage = matchedWeight / totalWeight;
      const exactPhrase = phraseCandidates.some((p) => combined.includes(p));
      if (presentTokens.length > 0 && coverage < 0.1 && !exactPhrase) {
        continue;
      }
      const rankScore = Math.max(0, -Number(row.rank || 0));
      const rankNorm = rankScore / maxRank;
      const roleBoost = row.role === "user" ? 0.01 : 0;
      let score =
        coverage * 0.62 +
        rankNorm * 0.26 +
        (exactPhrase ? 0.12 : 0) +
        roleBoost;
      if (presentTokens.length === 0) {
        const occ = countOccurrences(normText, collapsed);
        score = Math.min(1, 0.5 + occ * 0.1);
      }
      const updatedMs = Date.parse(row.updated_at || row.created_at || "") || 0;
      scored.push({
        message_id: String(row.message_id),
        thread_id: String(row.thread_id),
        project_id: String(row.project_id),
        project_title: String(row.project_title || row.project_id),
        role: String(row.role),
        created_at: String(row.created_at),
        updated_at: String(row.updated_at),
        text: String(row.text),
        norm_text: normText,
        score,
        coverage,
        matchedCount,
        presentTokenCount: presentTokens.length,
        exactPhrase,
        bestToken: bestToken ? bestToken.token : null,
        updatedMs,
      });
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.updatedMs !== a.updatedMs) return b.updatedMs - a.updatedMs;
      return a.message_id < b.message_id ? -1 : a.message_id > b.message_id ? 1 : 0;
    });

    const seen = new Set();
    const matches = [];
    for (const item of scored) {
      if (seen.has(item.message_id)) continue;
      seen.add(item.message_id);
      matches.push(item);
      if (matches.length >= maxMatches) break;
    }
    return { available: true, matches };
  } catch (err) {
    if (err && String(err.code || "").startsWith("history_")) throw err;
    throw makeHistoryError(
      "history_error",
      "会話履歴インデックスを読み込めませんでした"
    );
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore close errors
      }
    }
  }
}

// ---------- formatting helpers ----------

export function estimateTokens(text) {
  let cjk = 0;
  let ascii = 0;
  let other = 0;
  for (const ch of String(text)) {
    const cp = ch.codePointAt(0);
    if (cp <= 0x7f) ascii += 1;
    else if (
      (cp >= 0x3040 && cp <= 0x30ff) ||
      (cp >= 0x3400 && cp <= 0x4dbf) ||
      (cp >= 0x4e00 && cp <= 0x9fff) ||
      (cp >= 0xff00 && cp <= 0xffef)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.ceil(cjk * 1.0 + other * 0.7 + ascii / 3.2);
}

export function formatJst(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 32);
  const jst = new Date(d.getTime() + 9 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${jst.getUTCFullYear()}-${pad(jst.getUTCMonth() + 1)}-${pad(jst.getUTCDate())} ` +
    `${pad(jst.getUTCHours())}:${pad(jst.getUTCMinutes())}:${pad(jst.getUTCSeconds())} JST`
  );
}

export function sanitizeInline(text, maxChars = 120) {
  const s = String(text || "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(1, maxChars - 1))}…`;
}

export function makeExcerpt(match, maxChars) {
  const text = String(match.text || "");
  if (text.length <= maxChars) return sanitizeInline(text, maxChars);
  const lower = text.toLowerCase();
  let pos = -1;
  const candidates = [];
  if (match.bestToken) candidates.push(match.bestToken);
  for (const t of tokenizeQuery(match.norm_text || "").tokens) {
    if (candidates.length > 24) break;
    candidates.push(t);
  }
  for (const tok of candidates) {
    if (!tok) continue;
    const idx = lower.indexOf(tok);
    if (idx >= 0 && (pos < 0 || idx < pos)) {
      pos = idx;
      break;
    }
  }
  let start = 0;
  if (pos >= 0) {
    start = Math.max(0, pos - Math.floor(maxChars / 3));
  }
  let end = Math.min(text.length, start + maxChars);
  start = Math.max(0, end - maxChars);
  // Avoid splitting surrogate pairs.
  if (start > 0 && /[\udc00-\udfff]/.test(text[start])) start -= 1;
  if (end < text.length && /[\ud800-\udbff]/.test(text[end - 1])) end += 1;
  let excerpt = text.slice(start, end).replace(/[\u0000-\u001f\u007f]+/g, " ");
  excerpt = excerpt.replace(/[ \t]+/g, " ").trim();
  if (start > 0) excerpt = `…${excerpt}`;
  if (end < text.length) excerpt = `${excerpt}…`;
  return excerpt;
}

export function citationFor(match) {
  return (
    `日時: ${formatJst(match.created_at)} / ` +
    `プロジェクト: ${sanitizeInline(match.project_title, 80)} / ` +
    `thread_id: ${sanitizeInline(match.thread_id, 128)} / ` +
    `message_id: ${sanitizeInline(match.message_id, 128)}`
  );
}

export function formatHistoryMatches(matches, budget, { header } = {}) {
  if (!matches || matches.length === 0) return { text: "", used: 0, results: 0 };
  const budgetTokens = Math.max(8, budget);
  const headerText = header === undefined ? "[T3会話履歴]" : header;
  let remaining = headerText ? budgetTokens - estimateTokens(headerText) : budgetTokens;
  const blocks = [];
  let used = 0;
  const maxResults = matches.length;
  for (let i = 0; i < maxResults; i += 1) {
    const m = matches[i];
    const citation = `[${i + 1}] ${citationFor(m)}`;
    const citationTokens = estimateTokens(citation);
    // Need room for citation plus at least a short excerpt; reserve some for separation.
    const minimumExcerptTokens = i === 0 ? 12 : 18;
    if (remaining < citationTokens + minimumExcerptTokens) {
      if (blocks.length > 0) break;
      // Even at very small budgets, return citation + minimal excerpt if it fits at all.
      if (remaining < citationTokens + 4) {
        if (blocks.length === 0 && remaining > 0) {
          const tinyExcerpt = makeExcerpt(m, 24);
          const block = `${citation}\n${tinyExcerpt}`;
          blocks.push(block);
          used += estimateTokens(block);
        }
        break;
      }
    }
    const allocated = remaining - citationTokens;
    // Convert token allocation into approximate character length.
    const maxChars = Math.max(24, Math.min(320, Math.floor(allocated * 1.05)));
    let excerpt = makeExcerpt(m, maxChars);
    let block = `${citation}\n${excerpt}`;
    let blockTokens = estimateTokens(block);
    while (blockTokens > remaining && excerpt.length > 16) {
      excerpt = makeExcerpt(m, Math.max(16, excerpt.length - 16));
      block = `${citation}\n${excerpt}`;
      blockTokens = estimateTokens(block);
    }
    if (blockTokens > remaining) {
      if (blocks.length > 0) break;
      // Last resort: truncate excerpt further.
      excerpt = makeExcerpt(m, 12);
      block = `${citation}\n${excerpt}`;
      blockTokens = estimateTokens(block);
    }
    blocks.push(block);
    used += blockTokens + (blocks.length > 1 ? 1 : 0);
    remaining -= blockTokens + (blocks.length > 1 ? 1 : 0);
    if (remaining < 24) break;
  }
  if (blocks.length === 0) return { text: "", used: 0, results: 0 };
  const body = blocks.join("\n\n");
  const text = headerText ? `${headerText}\n${body}` : body;
  return { text, used: estimateTokens(text), results: blocks.length };
}
