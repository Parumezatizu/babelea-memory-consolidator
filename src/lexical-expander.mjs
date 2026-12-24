/**
 * Deterministic technical thesaurus & identifier decomposition module.
 * Zero external dependencies, sub-millisecond execution.
 */

const LEADING_VERBS = new Set([
  'run', 'get', 'set', 'fetch', 'load', 'save', 'build', 'create',
  'update', 'delete', 'check', 'parse', 'format', 'compute', 'resolve',
  'extract', 'expand', 'init', 'start', 'stop', 'handle', 'make', 'find',
  'read', 'write', 'send', 'recv', 'open', 'close', 'call', 'exec',
]);

// Bidirectional technical thesaurus groups.
// Each entry maps canonical terms (lowercase keys or Japanese strings) to related aliases.
// Word boundaries are enforced for ASCII-only terms to prevent false positives (e.g. RAM vs VRAM).
const THESAURUS_GROUPS = [
  ['OOM', 'メモリ不足', 'out of memory', 'メモリ枯渇'],
  ['VRAM', 'ビデオメモリ', 'GPUメモリ'],
  ['RAM', 'memory', 'メモリ', '主記憶'],
  ['502', '504', '接続エラー', 'ゲートウェイタイムアウト', 'bad gateway', 'gateway timeout'],
  ['500', 'サーバーエラー', '内部エラー', 'internal server error'],
  ['404', '見つからない', 'not found'],
  ['401', '403', '権限エラー', 'アクセス拒否', 'unauthorized', 'forbidden'],
  ['429', 'レート制限', 'rate limit', 'throttle', 'スロットル', '呼び出し上限'],
  ['port', 'ポート', '待ち受け', 'listen'],
  ['timeout', 'タイムアウト', '時間切れ', '応答なし'],
  ['retry', 'リトライ', '再試行', 'やり直し'],
  ['backoff', 'バックオフ', '待機間隔'],
  ['cache', 'キャッシュ', '一時保存'],
  ['auth', 'token', '認証', 'トークン', 'ログイン'],
  ['OAuth', '認可', '外部認証'],
  ['JWT', 'アクセストークン', '署名トークン'],
  ['session', 'セッション', '接続状態'],
  ['cookie', 'クッキー', 'ブラウザ保存'],
  ['lock', 'mutex', 'SQLITE_BUSY', 'ロック競合', '排他制御', 'ロック待ち'],
  ['deadlock', 'デッドロック', '相互待ち'],
  ['race condition', '競合状態', 'レースコンディション'],
  ['cron', 'systemd', 'timer', '定期実行', '自動実行', 'スケジュール'],
  ['daemon', 'service', 'systemd', '常駐', '常駐プロセス', 'サービス'],
  ['latency', 'slow', '遅延', '重い', '高速化', 'レイテンシ'],
  ['throughput', 'スループット', '処理量'],
  ['congestion', 'bottleneck', '輻輳', '詰まり', 'ボトルネック'],
  ['idempotent', 'idempotency', '冪等', '冪等性', 'べき等'],
  ['fallback', 'フォールバック', '代替手段', '切り戻し先'],
  ['tombstone', 'supersede', 'revoke', 'expire', '失効', '上書き', '廃止', '無効化', '墓石'],
  ['retract', '撤回', '取り消し'],
  ['benchmark', 'ベンチマーク', '性能測定', '計測'],
  ['profile', 'プロファイル', 'ボトルネック解析'],
  ['deploy', '配備', 'デプロイ', '反映', 'リリース'],
  ['rollback', 'ロールバック', '切り戻し', '復元'],
  ['hotfix', '緊急修正', 'ホットフィックス'],
  ['patch', 'パッチ', '修正差分'],
  ['migrate', 'migration', 'マイグレーション', '移行', 'スキーマ変更'],
  ['backup', 'バックアップ', '退避'],
  ['restore', 'リストア', '復旧'],
  ['snapshot', 'スナップショット', '時点保存'],
  ['archive', 'アーカイブ', '長期保存'],
  ['compact', 'compaction', 'コンパクション', '圧縮整理'],
  ['decay', '減衰', '忘却'],
  ['prune', '枝刈り', '削減'],
  ['evict', '退避', '追い出し', '削除'],
  ['dedup', 'dedupe', '重複排除', '名寄せ'],
  ['alias', 'エイリアス', '別名', '言い換え'],
  ['thesaurus', 'シソーラス', '類義語辞書'],
  ['index', 'インデックス', '索引'],
  ['query', 'クエリ', '検索語'],
  ['search', 'retrieval', '検索', '取得'],
  ['recall', '再現率', '取りこぼし防止'],
  ['precision', '適合率', '誤爆防止'],
  ['false positive', '偽陽性', '誤検出'],
  ['false negative', '偽陰性', '検出漏れ'],
  ['budget', '予算', 'トークン上限'],
  ['quota', 'クオータ', '利用枠'],
  ['limit', 'threshold', '上限', '閾値', 'しきい値'],
  ['config', 'configuration', '設定', '構成'],
  ['env', 'environment', '環境変数', '環境'],
  ['prod', 'production', '本番', '本番環境'],
  ['stg', 'staging', '検証', 'ステージング'],
  ['dev', 'development', '開発', '開発環境'],
  ['local', 'ローカル', '手元環境'],
  ['default', 'デフォルト', '既定値'],
  ['override', 'オーバーライド', '上書き指定'],
  ['flag', 'option', 'フラグ', 'オプション'],
  ['arg', 'param', '引数', 'パラメータ'],
  ['secret', 'credential', '秘密情報', '認証情報'],
  ['key', 'APIキー', '秘密鍵'],
  ['cert', 'certificate', '証明書'],
  ['TLS', 'SSL', 'HTTPS', '暗号化通信'],
  ['DNS', '名前解決', 'ドメイン'],
  ['proxy', 'reverse proxy', 'プロキシ', '中継'],
  ['nginx', 'リバースプロキシ', 'Webサーバー'],
  ['firewall', 'ファイアウォール', '通信制限'],
  ['SSH', 'リモート接続', '鍵認証'],
  ['docker', 'container', 'コンテナ', 'Docker'],
  ['image', 'コンテナイメージ', 'イメージ'],
  ['volume', 'ボリューム', '永続領域'],
  ['network', 'ネットワーク', '通信'],
  ['socket', 'ソケット', '通信端点'],
  ['IPC', 'プロセス間通信', 'ソケット通信'],
  ['webhook', 'ウェブフック', '通知コールバック'],
  ['endpoint', 'エンドポイント', '接続先'],
  ['route', 'routing', 'ルーティング', '経路'],
  ['middleware', 'ミドルウェア', '中間処理'],
  ['plugin', 'extension', 'プラグイン', '拡張機能'],
  ['adapter', 'アダプタ', '変換層'],
  ['bridge', 'ブリッジ', '連携層'],
  ['parser', 'パーサ', '構文解析'],
  ['serializer', 'シリアライザ', '直列化'],
  ['validator', 'バリデータ', '検証器'],
  ['sanitizer', 'サニタイザ', '無害化'],
  ['injection', 'インジェクション', '偽指示'],
  ['CORS', 'クロスオリジン', 'オリジン制約'],
  ['CSRF', 'クロスサイトリクエスト', '偽造要求'],
  ['XSS', 'クロスサイトスクリプティング', 'スクリプト注入'],
  ['hash', 'ハッシュ', 'ダイジェスト'],
  ['encrypt', 'decrypt', '暗号化', '復号'],
  ['permission', 'chmod', '権限', 'パーミッション'],
  ['batch', 'バッチ', '一括処理'],
  ['queue', 'キュー', '待ち行列'],
  ['worker', 'ワーカー', '実行プロセス'],
  ['thread', 'スレッド', '並列実行'],
  ['process', 'プロセス', '実行単位'],
  ['async', '非同期', '並列'],
  ['sync', '同期', '順次実行'],
  ['concurrency', 'parallel', '並列数', '同時実行'],
  ['disk', 'storage', 'ディスク', 'ストレージ', '容量'],
  ['SSD', '高速ストレージ', 'フラッシュ'],
  ['CPU', 'プロセッサ', '演算負荷'],
  ['GPU', 'グラフィック', 'アクセラレータ'],
  ['heap', 'ヒープ', '動的メモリ'],
  ['leak', 'メモリリーク', '解放漏れ'],
  ['GC', 'garbage collection', 'ガベージコレクション'],
  ['buffer', 'バッファ', '緩衝領域'],
  ['stream', 'ストリーム', '逐次処理'],
  ['pipe', 'パイプ', '標準入出力連結'],
  ['log', 'logging', 'ログ', '記録'],
  ['metric', 'metrics', 'メトリクス', '指標'],
  ['trace', 'tracing', 'トレース', '追跡'],
  ['alert', 'アラート', '警告通知'],
  ['monitor', 'monitoring', '監視', 'ヘルスチェック'],
  ['healthcheck', 'health check', 'heartbeat', 'ping', '疎通', '疎通確認', '死活監視', 'ヘルスチェック'],
  ['uptime', '稼働率', '可用性'],
  ['downtime', 'outage', '停止時間', '障害停止'],
  ['crash', 'panic', 'クラッシュ', '異常終了'],
  ['exception', 'error', '例外', 'エラー'],
  ['bug', 'defect', '不具合', 'バグ'],
  ['fix', 'repair', '修正', '解消'],
  ['debug', 'デバッグ', '原因調査'],
  ['test', 'unit test', 'テスト', '単体テスト'],
  ['mock', 'stub', 'モック', '代替テスト'],
  ['lint', 'linter', '静的解析', 'リント'],
  ['build', 'compile', 'ビルド', 'コンパイル'],
  ['dependency', 'dep', '依存関係', 'パッケージ'],
  ['schema', 'スキーマ', 'データ構造'],
  ['DB', 'database', 'データベース'],
  ['SQL', 'クエリ言語', 'リレーショナル'],
  ['SQLite', 'ローカルDB', '組み込みDB'],
  ['WAL', '先行書き込みログ', 'トランザクションログ'],
  ['transaction', 'トランザクション', '原子処理'],
  ['commit', 'コミット', '確定'],
  ['branch', 'ブランチ', '作業分岐'],
  ['merge', 'マージ', '統合'],
  ['rebase', 'リベース', '履歴付け替え'],
  ['diff', '差分', '変更点'],
  ['conflict', 'コンフリクト', '競合'],
  ['review', 'レビュー', '確認'],
  ['encoding', 'UTF-8', '文字コード', '文字化け', 'mojibake'],
  ['CLI', 'コマンドライン', '端末実行'],
  ['SDK', '開発キット', 'ライブラリ'],
  ['MCP', 'モデルコンテキストプロトコル', 'ツール連携'],
  ['JSON', 'JSON形式', '構造化データ'],
  ['TSV', 'タブ区切り', '表形式'],
  ['CSV', 'カンマ区切り', '表形式'],
  ['YAML', '設定ファイル形式', 'YAML'],
  ['token count', 'トークン数', '文字量'],
  ['prompt', 'プロンプト', '指示文'],
  ['context', 'コンテキスト', '文脈'],
  ['model', 'LLM', 'モデル', '言語モデル'],
  ['quantize', 'quantization', '量子化', '軽量化'],
  ['inference', '推論', '生成'],
  ['embedding', 'vector', '埋め込み', 'ベクトル'],
  ['TTL', '有効期限', '保持期間'],
  ['interval', '実行間隔', '周期'],
  ['startup', 'boot', '起動', '立ち上げ'],
  ['shutdown', '停止', '終了処理'],
  ['restart', 'reload', '再起動', '再読み込み'],
  ['upgrade', 'update', '更新', 'アップグレード'],
  ['downgrade', '版戻し', 'ダウングレード'],
  ['export', 'エクスポート', '書き出し'],
  ['import', 'インポート', '読み込み'],
  ['sync', '同期', '反映'],
  ['filter', 'フィルタ', '絞り込み'],
  ['sort', 'ソート', '並び替え'],
  ['pagination', 'ページング', '分割取得'],
  ['E2E', 'エンドツーエンド', 'エンド・ツー・エンド', 'end-to-end', 'end to end'],
  // Frequent Japanese kanji/kana/okurigana orthography variants
  ['切替', '切り替え', '切り換え', '切換え'],
  ['引継ぎ', '引き継ぎ', '引継'],
  ['紐付け', '紐づけ', 'ひも付け'],
  ['見積り', '見積もり', '見積'],
  ['振込', '振り込み'],
  ['取込', '取り込み'],
  ['書込', '書き込み'],
  ['読込', '読み込み'],
  ['組込', '組み込み'],
  ['割当', '割り当て'],
  ['呼出', '呼び出し'],
  ['差替', '差し替え'],
  ['突合', '突き合わせ'],
  ['引っ越し', '引越し'],
  ['問い合わせ', '問合せ'],
  ['打ち合わせ', '打合せ'],
];

// Build bidirectional lookup map: normalized term -> { display, aliases[] }
const TERM_MAP = new Map();
for (const group of THESAURUS_GROUPS) {
  const cleanGroup = group.map((t) => String(t || '').trim()).filter(Boolean);
  for (const term of cleanGroup) {
    const key = term.toLowerCase();
    const existing = TERM_MAP.get(key) || { term, aliases: [] };
    for (const other of cleanGroup) {
      if (other.toLowerCase() === key) continue;
      if (!existing.aliases.some((a) => a.toLowerCase() === other.toLowerCase())) {
        existing.aliases.push(other);
      }
    }
    TERM_MAP.set(key, existing);
  }
}

export const THESAURUS_TERM_COUNT = TERM_MAP.size;

function isAsciiWord(str) {
  return /^[a-z0-9_.\s-]+$/i.test(str);
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sanitizeField(str) {
  return String(str ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/::/g, ' ')
    .replace(/\|\|/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// JIS Z 8301 katakana final long-vowel ('ー') variation guards.
// Requires stem length >= 3 (protects キー, ツリー, エラー, コピー, ミラー, カバー etc.)
// and restricts stem endings to typical -er/-or/-ar/-y/-ty/-dy katakana syllables.
const JIS_LONG_VOWEL_STEM_RE = /(?:[カガサザタダナハバパマヤラワシリ]|ティ|ディ|ファ)$/;
const NON_LONG_VOWEL_SUFFIXES = [
  'エラー', 'コピー', 'ツリー', 'カバー', 'ホバー', 'ミラー',
  'スキーマ', 'テーマ', 'カメラ', 'キャラ', 'エリア', 'クリア', 'ドラマ',
];

function hasNonLongVowelSuffix(word) {
  return NON_LONG_VOWEL_SUFFIXES.some((sfx) => word.endsWith(sfx));
}

/**
 * Generate bidirectional Japanese orthography variants:
 * - Compound katakana with middle dot ('・') -> joined form (e.g. エンド・ツー・エンド -> エンドツーエンド)
 * - JIS katakana trailing long-vowel ('ー') <-> omitted (e.g. サーバー <-> サーバ, メモリー <-> メモリ)
 */
function extractOrthographyPairs(text) {
  const pairs = [];
  if (!text) return pairs;

  // 1. Middle-dot compound katakana normalization
  const dotMatches = text.match(/[ァ-ヴー]+(?:・[ァ-ヴー]+)+/g) || [];
  for (const surface of dotMatches) {
    const joined = surface.replace(/・/g, '');
    if (joined && joined !== surface) {
      pairs.push({ surface, alias: joined });
      const joinedEntry = TERM_MAP.get(joined.toLowerCase());
      if (joinedEntry) {
        for (const alias of joinedEntry.aliases) {
          if (alias !== surface) {
            pairs.push({ surface, alias });
          }
        }
      }
    }
  }

  // 2. JIS katakana final long-vowel bidirectional expansion
  const kataMatches = text.match(/[ァ-ヴー]+/g) || [];
  for (const word of kataMatches) {
    if (word.length < 3 || hasNonLongVowelSuffix(word)) continue;
    if (word.endsWith('ー')) {
      const stem = word.slice(0, -1);
      if (stem.length >= 3 && !stem.endsWith('ー') && JIS_LONG_VOWEL_STEM_RE.test(stem)) {
        pairs.push({ surface: word, alias: stem });
      }
    } else if (JIS_LONG_VOWEL_STEM_RE.test(word)) {
      pairs.push({ surface: word, alias: `${word}ー` });
    }
  }

  return pairs;
}

function findSurfaceMatch(text, term) {
  if (!text || !term) return null;
  if (isAsciiWord(term)) {
    const pattern = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(term)}(?![A-Za-z0-9_])`, 'i');
    const m = text.match(pattern);
    return m ? m[0] : null;
  }
  const idx = text.indexOf(term);
  return idx >= 0 ? text.slice(idx, idx + term.length) : null;
}

function decomposeIdentifier(ident) {
  // Split kebab-case, snake_case, dotted names, and camelCase/PascalCase boundaries
  const spaced = ident
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[._-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

  if (!spaced) return [];
  const tokens = spaced.split(' ').filter(Boolean);
  if (tokens.length < 2) return [];

  const results = [];
  if (tokens.length >= 3 && LEADING_VERBS.has(tokens[0])) {
    results.push(tokens.slice(1).join(' '));
  }
  results.push(tokens.join(' '));
  return Array.from(new Set(results));
}

function extractIdentifierPairs(text) {
  const pairs = [];
  const identRe = /\b(?:[A-Za-z][A-Za-z0-9]*(?:[-_.][A-Za-z0-9]+)+|[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*|[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*)\b/g;
  const matches = text.match(identRe) || [];

  for (const surface of matches) {
    if (surface.length < 4 || /^\d+(\.\d+)+$/.test(surface)) continue;
    const aliases = decomposeIdentifier(surface);
    for (const alias of aliases) {
      if (alias.toLowerCase() !== surface.toLowerCase()) {
        pairs.push({ surface, alias });
      }
    }
  }
  return pairs;
}

/**
 * Extract deterministic { surface, alias } pairs from text.
 */
export function extractLexicalAliasPairs(text, { maxPairs = 16 } = {}) {
  const input = String(text || '');
  if (!input.trim() || maxPairs <= 0) return [];

  const out = [];
  const seen = new Set();

  const pushPair = (rawSurface, rawAlias) => {
    if (out.length >= maxPairs) return false;
    const surface = sanitizeField(rawSurface);
    const alias = sanitizeField(rawAlias);
    if (!surface || !alias) return true;
    if (surface.toLowerCase() === alias.toLowerCase()) return true;
    const dedupKey = `${surface.toLowerCase()}::${alias.toLowerCase()}`;
    if (seen.has(dedupKey)) return true;
    seen.add(dedupKey);
    out.push({ surface, alias });
    return out.length < maxPairs;
  };

  // 1. Thesaurus lookup
  for (const [, entry] of TERM_MAP) {
    const surface = findSurfaceMatch(input, entry.term);
    if (!surface) continue;
    for (const alias of entry.aliases) {
      if (!pushPair(surface, alias)) return out;
    }
  }

  // 2. Japanese orthography variants (middle-dot katakana & JIS final long-vowel)
  const orthoPairs = extractOrthographyPairs(input);
  for (const p of orthoPairs) {
    if (!pushPair(p.surface, p.alias)) return out;
  }

  // 3. Identifier decomposition (camelCase / PascalCase / snake_case / kebab-case / dotted)
  const idPairs = extractIdentifierPairs(input);
  for (const p of idPairs) {
    if (!pushPair(p.surface, p.alias)) return out;
  }

  return out;
}

/**
 * Expand query terms with thesaurus aliases while preserving original terms.
 */
export function expandQueryTerms(query, { maxExtra = 4 } = {}) {
  const input = String(query || '').trim();
  if (!input) return [];

  const originals = input
    .split(/[\s、。,，/／()（）\[\]「」『』:：;；]+/)
    .map((t) => t.trim())
    .filter(Boolean);

  const out = [];
  const seen = new Set();
  for (const tok of originals) {
    const key = tok.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(tok);
    }
  }

  if (maxExtra <= 0) return out;

  const pairs = extractLexicalAliasPairs(input, { maxPairs: Math.max(16, maxExtra * 4) });
  let added = 0;
  for (const pair of pairs) {
    if (added >= maxExtra) break;
    const key = pair.alias.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(pair.alias);
    added++;
  }

  return out;
}

/**
 * Format { surface, alias } pairs into Babelea .bfacts TSV column 6 format:
 * surf1::alias1||surf2::alias2
 */
export function formatAliasPairsForBfacts(pairs) {
  if (!Array.isArray(pairs) || pairs.length === 0) return '';
  const seen = new Set();
  const formatted = [];

  for (const pair of pairs) {
    if (!pair || typeof pair !== 'object') continue;
    const surface = sanitizeField(pair.surface);
    const alias = sanitizeField(pair.alias);
    if (!surface || !alias) continue;
    if (surface.toLowerCase() === alias.toLowerCase()) continue;
    const key = `${surface.toLowerCase()}::${alias.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    formatted.push(`${surface}::${alias}`);
  }

  return formatted.join('||');
}
