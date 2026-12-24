import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { initSsotStore, recordDecision, searchSsot } from '../src/ssot-store.mjs';
import { upsertEpisodesInDb, searchEpisodesRanked, searchEpisodeCandidatesFts } from '../src/episodes-db.mjs';
import { buildTurn1SsotDigest } from '../src/thread-policy.mjs';

// ---------------------------------------------------------------------------
// Synthetic corpus: 35 active Tier 1 SSOT items + 5 superseded (40 total)
// ---------------------------------------------------------------------------
const ACTIVE_RULES = [
  {
    id: 'prod-db-timeout',
    topic: 'database',
    category: 'config',
    title: '本番データベース接続タイムアウト 15秒',
    summary: '本番データベースへの接続タイムアウトは15秒に設定し、connection_timeout=15000ms とする。',
    tags: ['database', 'timeout', 'production'],
  },
  {
    id: 'db-max-connections',
    topic: 'database',
    category: 'config',
    title: 'PostgreSQL max_connections 上限 200',
    summary: '本番 PostgreSQL の max_connections は 200、接続プールサイズは 20。',
    tags: ['postgresql', 'max_connections', 'pool'],
  },
  {
    id: 'db-pool-exhaustion',
    topic: 'database',
    category: 'failure',
    title: 'DB接続プール枯渇の再発防止',
    summary: 'DB pool exhaustion 発生時は idle timeout 30秒で接続を解放し、プール監視を有効化する。',
    tags: ['db', 'pool', 'exhaustion'],
  },
  {
    id: 'windows-ssh-ip',
    topic: 'infra',
    category: 'environment',
    title: 'Windows常用PC SSH接続 IPアドレス',
    summary: 'Windows常用PCへSSH接続するときのIPは 192.0.2.126。Tailscale 経由で接続する。',
    tags: ['windows', 'ssh', 'ip'],
  },
  {
    id: 'monitor-alert-retention',
    topic: 'ops',
    category: 'policy',
    title: '監視アラートの保持期間 30日',
    summary: '監視アラートのログ保持期間は30日とし、古いアラートは自動アーカイブする。',
    tags: ['monitor', 'alert', 'retention'],
  },
  {
    id: 'oom-limit',
    topic: 'backend',
    category: 'failure',
    title: 'OOM crash メモリ上限 2GB',
    summary: 'OOM crash を防ぐため、ワーカーのメモリ limit は 2GB に制限し、超過時は再起動する。',
    tags: ['oom', 'crash', 'memory'],
  },
  {
    id: 'cookie-samesite',
    topic: 'security',
    category: 'policy',
    title: 'Cookie SameSite Lax 設定',
    summary: 'セッション Cookie の SameSite 属性は Lax、HttpOnly を必須とする。',
    tags: ['cookie', 'samesite', 'csrf'],
  },
  {
    id: 'auth-token-ttl',
    topic: 'security',
    category: 'policy',
    title: 'アクセストークン有効期限 60分',
    summary: 'JWT アクセストークンの TTL は60分、リフレッシュトークンは7日。',
    tags: ['jwt', 'token', 'ttl'],
  },
  {
    id: 'notify-template-old',
    topic: 'backend',
    category: 'decision',
    title: '古い通知テンプレート削除方針',
    summary: '古い通知テンプレートは削除してよい。現行テンプレートは v2 のみ利用する。',
    tags: ['notification', 'template', 'legacy'],
  },
  {
    id: 'notify-template-v2',
    topic: 'backend',
    category: 'config',
    title: '通知テンプレート v2 標準',
    summary: '通知テンプレートは v2 を標準とし、Slack 通知に利用する。',
    tags: ['notification', 'template', 'v2'],
  },
  {
    id: 'api-json-error',
    topic: 'backend',
    category: 'policy',
    title: 'APIエラー応答のJSON形式',
    summary: 'API のエラー応答は JSON 形式で {error, code} を返す。配列は返さない。',
    tags: ['api', 'json', 'error'],
  },
  {
    id: 'nginx-504-timeout',
    topic: 'infra',
    category: 'config',
    title: 'Nginx リバースプロキシ 504 タイムアウト 60秒',
    summary: 'Nginx の proxy_read_timeout は60秒、504 ゲートウェイタイムアウト時は再試行しない。',
    tags: ['nginx', '504', 'timeout'],
  },
  {
    id: 'ssh-listen-port',
    topic: 'infra',
    category: 'environment',
    title: 'SSH 待ち受けポート 2222',
    summary: 'SSH サーバーの待ち受けポートは 2222 に変更した。',
    tags: ['ssh', 'port'],
    supersedes: ['old-ssh-port-22'],
  },
  {
    id: 'session-cache-ttl',
    topic: 'backend',
    category: 'config',
    title: 'セッションキャッシュ TTL 1800秒',
    summary: 'Redis のセッションキャッシュは TTL 1800秒で失効する。',
    tags: ['session', 'cache', 'ttl'],
    supersedes: ['old-session-cache-ttl'],
  },
  {
    id: 'nginx-gzip',
    topic: 'infra',
    category: 'config',
    title: 'Nginx gzip 圧縮設定',
    summary: '静的ファイルは gzip 圧縮し、圧縮レベルは 5 とする。',
    tags: ['nginx', 'gzip'],
  },
  {
    id: 'log-rotation',
    topic: 'ops',
    category: 'config',
    title: 'ログローテーション日次実行 7世代',
    summary: 'アプリログは毎日 03:00 に logrotate で7世代保持する。',
    tags: ['log', 'logrotate'],
  },
  {
    id: 'ci-node-version',
    topic: 'ops',
    category: 'config',
    title: 'CI Node.js バージョン 24.24.0',
    summary: 'CI は Node.js v24.24.0 を使用し、nvm で固定する。',
    tags: ['ci', 'node'],
  },
  {
    id: 'docker-memory-limit',
    topic: 'infra',
    category: 'config',
    title: 'Docker コンテナ メモリ上限 4GB',
    summary: 'Docker コンテナのメモリ上限は 4GB、CPU 上限は 2 コア。',
    tags: ['docker', 'memory', 'container'],
  },
  {
    id: 'slack-webhook-retry',
    topic: 'backend',
    category: 'config',
    title: 'Slack Webhook リトライ 3回',
    summary: 'Slack Webhook 通知は失敗時に3回リトライし、バックオフは指数増加。',
    tags: ['slack', 'webhook', 'retry'],
  },
  {
    id: 'api-rate-limit',
    topic: 'backend',
    category: 'policy',
    title: 'API レート制限 429 対応 600req',
    summary: 'レート制限 429 を返す上限は 1分あたり 600 リクエスト。',
    tags: ['api', 'rate-limit', '429'],
  },
  {
    id: 'backup-snapshot',
    topic: 'ops',
    category: 'policy',
    title: 'バックアップ スナップショット毎日 04:00 14日保持',
    summary: '本番ボリュームのスナップショットを毎日 04:00 に取得し、14日保持する。',
    tags: ['backup', 'snapshot'],
  },
  {
    id: 'tls-cert-renew',
    topic: 'security',
    category: 'config',
    title: 'TLS 証明書 自動更新 30日前',
    summary: "TLS 証明書は Let's Encrypt で自動更新し、残り30日で更新する。",
    tags: ['tls', 'certificate', 'renew'],
  },
  {
    id: 'mcp-local-port',
    topic: 'infra',
    category: 'environment',
    title: 'MCPサーバー ローカルポート 18796',
    summary: 'MCP サーバーは 127.0.0.1:18796 で待ち受ける。',
    tags: ['mcp', 'port'],
  },
  {
    id: 'rustxng-search-port',
    topic: 'infra',
    category: 'environment',
    title: 'RustXNG 検索ポート 8888',
    summary: 'ローカル検索 RustXNG は 127.0.0.1:8888/search で待ち受ける。',
    tags: ['rustxng', 'search', 'port'],
  },
  {
    id: 'sqlite-wal',
    topic: 'database',
    category: 'policy',
    title: 'SQLite WAL モード必須',
    summary: 'SQLite は WAL モードと busy_timeout 3000ms を必須とする。',
    tags: ['sqlite', 'wal'],
  },
  {
    id: 'vram-limit',
    topic: 'infra',
    category: 'environment',
    title: 'GPU VRAM 割り当て 12GB',
    summary: 'GPU の VRAM は 12GB 割り当てる。',
    tags: ['gpu', 'vram'],
  },
  {
    id: 'host-ram',
    topic: 'infra',
    category: 'environment',
    title: 'システム RAM 上限 16GB',
    summary: 'ホストの RAM 合計は 16GB、スワップは 4GB。',
    tags: ['ram', 'memory'],
  },
  {
    id: 'timezone-jst',
    topic: 'ops',
    category: 'policy',
    title: 'タイムゾーン JST 固定',
    summary: '日時表示は JST (UTC+9) 固定とし、ISO8601 で記録する。',
    tags: ['timezone', 'jst'],
  },
  {
    id: 'prompt-injection-guard',
    topic: 'security',
    category: 'policy',
    title: 'プロンプトインジェクション遮断',
    summary: 'SSOT への記録時はプロンプトインジェクションを遮断し機密情報をマスクする。',
    tags: ['security', 'injection'],
  },
  {
    id: 'tdd-test-policy',
    topic: 'dev',
    category: 'policy',
    title: 'テスト方針 単体テスト必須',
    summary: '変更時は単体テストを追加し、ビルドと lint を通す。',
    tags: ['test', 'tdd', 'lint'],
  },
  // Replacement items for 5 superseded predecessors
  {
    id: 'db-port-5542',
    topic: 'database',
    category: 'environment',
    title: 'PostgreSQL 接続ポート 5542',
    summary: 'PostgreSQL の接続ポートは 5542 に変更した。',
    tags: ['postgresql', 'port'],
    supersedes: ['old-db-port-5432'],
  },
  {
    id: 'api-version-v2',
    topic: 'backend',
    category: 'decision',
    title: 'APIバージョン v2 標準',
    summary: '外部 API は v2 を標準とし、v1 は廃止予定。',
    tags: ['api', 'version'],
    supersedes: ['old-api-version-v1'],
  },
  {
    id: 'deploy-canary',
    topic: 'ops',
    category: 'decision',
    title: 'デプロイ手順 canary 標準',
    summary: '本番デプロイは canary 方式を標準とし、5% から段階的に展開する。',
    tags: ['deploy', 'canary'],
    supersedes: ['old-deploy-bluegreen'],
  },
  {
    id: 'access-log-retention',
    topic: 'ops',
    category: 'policy',
    title: 'アクセスログ保持期間 90日',
    summary: 'アクセスログの保持期間は90日間とする。',
    tags: ['access-log', 'retention'],
  },
  {
    id: 'turn1-budget',
    topic: 'ops',
    category: 'policy',
    title: 'Turn-1 SSOT 予算 300トークン',
    summary: 'Turn-1 SSOT ダイジェストは最大 300 トークンに制限する。',
    tags: ['turn1', 'budget'],
  },
];

const SUPERSEDED_OLD_RULES = [
  {
    id: 'old-db-port-5432',
    topic: 'database',
    category: 'environment',
    title: 'PostgreSQL 接続ポート 5432',
    summary: 'PostgreSQL の接続ポートは 5432。',
    tags: ['postgresql', 'port'],
  },
  {
    id: 'old-api-version-v1',
    topic: 'backend',
    category: 'decision',
    title: 'APIバージョン v1 非推奨',
    summary: '外部 API は v1 を利用する。',
    tags: ['api', 'version'],
  },
  {
    id: 'old-session-cache-ttl',
    topic: 'backend',
    category: 'config',
    title: 'セッションキャッシュ TTL 300秒',
    summary: 'Redis のセッションキャッシュは TTL 300秒で失効する。',
    tags: ['session', 'cache', 'ttl'],
  },
  {
    id: 'old-ssh-port-22',
    topic: 'infra',
    category: 'environment',
    title: 'SSH 待ち受けポート 22',
    summary: 'SSH サーバーの待ち受けポートは 22 を使用する。',
    tags: ['ssh', 'port'],
  },
  {
    id: 'old-deploy-bluegreen',
    topic: 'ops',
    category: 'decision',
    title: 'デプロイ手順 blue-green 旧方式',
    summary: '本番デプロイは blue-green 方式を利用する。',
    tags: ['deploy', 'blue-green'],
  },
];

function makeEpisode(index, title, topic, project, sentences, aliases = []) {
  return {
    id: `ep-${String(index).padStart(2, '0')}`,
    threadId: `thread-${String(index).padStart(2, '0')}`,
    messageId: `msg-${String(index).padStart(2, '0')}`,
    projectId: project,
    topic,
    title,
    threadTitle: title,
    date: `2026-12-${String((index % 20) + 1).padStart(2, '0')}`,
    updatedAt: `2026-12-${String((index % 20) + 1).padStart(2, '0')}T10:00:00Z`,
    tags: [topic, project],
    aliases,
    selectedSentences: sentences.map((text, i) => ({
      id: `S${i + 1}`,
      kind: i === 0 ? 'decision' : 'fact',
      status: 'active',
      lifecycle: 'active',
      text,
    })),
  };
}

const EPISODES = [
  makeEpisode(1, 'DB pool exhaustion 対応', 'database', 'backend', [
    'DB pool exhaustion で接続待ちが発生した。pool size を 20 に増やし、idle timeout を 30秒に設定して解消した。',
  ]),
  makeEpisode(2, 'OOM crash 原因とメモリ limit', 'backend', 'backend', [
    'OOM crash は memory limit 2GB 超過が原因だった。heap 使用量を監視して再起動する。',
  ]),
  makeEpisode(3, 'Nginx 504 ゲートウェイタイムアウト調査', 'infra', 'backend', [
    'Nginx が 504 を返した原因は upstream のタイムアウトだった。proxy_read_timeout を 60秒に延長した。',
  ]),
  makeEpisode(4, 'Windows常用PC SSH 接続設定', 'infra', 'backend', [
    'Windows常用PC には Tailscale 経由で 192.0.2.126 に SSH 接続する。',
  ]),
  makeEpisode(5, 'Cookie SameSite Lax 適用', 'security', 'backend', [
    'セッション Cookie に SameSite=Lax と HttpOnly を設定して CSRF を防いだ。',
  ]),
  makeEpisode(6, 'JWT トークン TTL 調整', 'security', 'backend', [
    'JWT アクセストークンの TTL を60分に変更し、リフレッシュトークンを7日にした。',
  ]),
  makeEpisode(7, '古い通知テンプレート削除', 'backend', 'backend', [
    '古い通知テンプレートを削除し、Slack 通知は v2 テンプレートに統一した。',
  ]),
  makeEpisode(8, 'SQLite WAL と busy_timeout', 'database', 'backend', [
    'SQLite のロック競合を減らすため WAL モードと busy_timeout 3000ms を設定した。',
  ]),
  makeEpisode(9, '429 レート制限 対応', 'backend', 'backend', [
    'API のレート制限 429 が多発したため、上限を 1分 600 リクエストに調整した。',
  ]),
  makeEpisode(10, 'バックアップ スナップショット取得', 'ops', 'backend', [
    '本番ボリュームのスナップショットを毎日 04:00 に取得し、14日保持するようにした。',
  ]),
  makeEpisode(11, 'TLS 証明書 自動更新', 'security', 'backend', [
    "Let's Encrypt の TLS 証明書を自動更新し、残り30日で更新する cron を設定した。",
  ]),
  makeEpisode(12, 'ログローテーション設定', 'ops', 'backend', [
    'アプリログを毎日 03:00 に logrotate で7世代保持するよう設定した。',
  ]),
  makeEpisode(13, 'Docker コンテナ メモリ制限', 'infra', 'backend', [
    'Docker コンテナのメモリ上限を 4GB、CPU を 2 コアに制限した。',
  ]),
  makeEpisode(14, 'CI Node.js バージョン固定', 'ops', 'backend', [
    'CI の Node.js を v24.24.0 に固定し、nvm で管理した。',
  ]),
  makeEpisode(15, 'Slack Webhook リトライ実装', 'backend', 'backend', [
    'Slack Webhook 通知に3回のリトライと指数バックオフを実装した。',
  ]),
  makeEpisode(16, 'セッションキャッシュ TTL 延長', 'backend', 'backend', [
    'Redis のセッションキャッシュ TTL を1800秒に延長した。',
  ]),
  makeEpisode(17, 'PostgreSQL ポート変更', 'database', 'backend', [
    'PostgreSQL の接続ポートを 5542 に変更した。',
  ]),
  makeEpisode(18, 'API エラー JSON 応答統一', 'backend', 'backend', [
    'API のエラー応答を JSON 形式 {error, code} に統一し、配列を返さないようにした。',
  ]),
  makeEpisode(19, 'canary デプロイ手順', 'ops', 'backend', [
    '本番デプロイを canary 方式に変更し、5% から段階的に展開した。',
  ]),
  makeEpisode(20, 'タイムゾーン JST 固定', 'ops', 'backend', [
    '日時は JST (UTC+9) の ISO8601 で記録するよう統一した。',
  ]),
  makeEpisode(21, 'プロンプトインジェクション対策', 'security', 'backend', [
    'SSOT 記録時にプロンプトインジェクションを遮断し、機密情報をマスクする処理を追加した。',
  ]),
  makeEpisode(22, 'GPU VRAM 割り当て', 'infra', 'backend', [
    'GPU の VRAM を 12GB 割り当てた。',
  ]),
  makeEpisode(23, 'ホスト RAM 増設', 'infra', 'backend', [
    'ホストの RAM を 16GB に増設し、スワップを 4GB にした。',
  ]),
  makeEpisode(24, 'MCP サーバー ポート 18796', 'infra', 'backend', [
    'MCP サーバーを 127.0.0.1:18796 で待ち受けるよう設定した。',
  ]),
  makeEpisode(25, 'RustXNG 検索ポート 8888', 'infra', 'backend', [
    'ローカル検索 RustXNG を 127.0.0.1:8888/search で起動した。',
  ]),
  makeEpisode(26, 'Nginx gzip 圧縮有効化', 'infra', 'backend', [
    'Nginx で静的ファイルを gzip 圧縮し、圧縮レベルを 5 にした。',
  ]),
  makeEpisode(27, 'PostgreSQL max_connections 調整', 'database', 'backend', [
    'PostgreSQL の max_connections を 200 に増やし、接続プールを 20 にした。',
  ]),
  makeEpisode(28, '監視アラート アーカイブ', 'ops', 'backend', [
    '監視アラートのログ保持期間を30日にし、古いアラートを自動アーカイブした。',
  ]),
  makeEpisode(29, 'SSH 待ち受けポート変更', 'infra', 'backend', [
    'SSH サーバーの待ち受けポートを 2222 に変更した。',
  ]),
  makeEpisode(30, 'JSON スキーマ検証追加', 'backend', 'backend', [
    '設定 JSON をスキーマ検証するバリデータを追加した。',
  ]),
].map((ep) => ({ ...ep, id: ep.id }));

// Resolve episode ids to deterministic names expected by the test cases.
const EPISODE_ID_RENAMES = {
  'ep-01': 'ep-pool-exhaustion',
  'ep-02': 'ep-oom-heap',
  'ep-03': 'ep-nginx-504',
  'ep-04': 'ep-ssh-ip',
  'ep-05': 'ep-cookie-samesite',
  'ep-06': 'ep-jwt-expiry',
  'ep-07': 'ep-notify-template',
  'ep-08': 'ep-sqlite-wal',
  'ep-09': 'ep-rate-limit',
  'ep-10': 'ep-backup-volume',
  'ep-11': 'ep-tls-renew',
  'ep-12': 'ep-logrotate',
  'ep-13': 'ep-docker-limit',
  'ep-14': 'ep-ci-node',
  'ep-15': 'ep-slack-retry',
  'ep-16': 'ep-redis-cache',
  'ep-17': 'ep-db-port',
  'ep-18': 'ep-api-json',
  'ep-19': 'ep-deploy-canary',
  'ep-20': 'ep-timezone',
  'ep-21': 'ep-prompt-injection',
  'ep-22': 'ep-vram',
  'ep-23': 'ep-ram',
  'ep-24': 'ep-mcp-port',
  'ep-25': 'ep-rustxng-port',
  'ep-26': 'ep-nginx-gzip',
  'ep-27': 'ep-pg-max-conn',
  'ep-28': 'ep-alert-retention',
  'ep-29': 'ep-windows-ssh-port',
  'ep-30': 'ep-json-schema-validate',
};
for (const ep of EPISODES) {
  if (EPISODE_ID_RENAMES[ep.id]) ep.id = EPISODE_ID_RENAMES[ep.id];
}

// ---------------------------------------------------------------------------
// Benchmark query sets
// ---------------------------------------------------------------------------
const JA_NATURAL_CASES = [
  { query: '本番データベースの接続タイムアウトは何秒？', expectedId: 'prod-db-timeout' },
  { query: '古い通知テンプレートは削除していいんだっけ？', expectedId: 'notify-template-old' },
  { query: 'Windows常用PCへSSH接続するときのIPは？', expectedId: 'windows-ssh-ip' },
  { query: '監視アラートの保持期間について教えて', expectedId: 'monitor-alert-retention' },
  { query: 'CookieのSameSite属性は何に設定すべき？', expectedId: 'cookie-samesite' },
  { query: 'アクセストークンの有効期限はどれくらい？', expectedId: 'auth-token-ttl' },
  { query: 'Nginxが504を返すときのタイムアウト設定は？', expectedId: 'nginx-504-timeout' },
  { query: 'セッションキャッシュのTTLは何秒？', expectedId: 'session-cache-ttl' },
  { query: 'ログローテーションはいつ実行される？', expectedId: 'log-rotation' },
  { query: 'バックアップのスナップショットはいつ取得する？', expectedId: 'backup-snapshot' },
  { query: 'MCPサーバーはどのポートで待ち受ける？', expectedId: 'mcp-local-port' },
  { query: 'Dockerコンテナのメモリ上限はいくつ？', expectedId: 'docker-memory-limit' },
];

const CROSS_LINGUAL_CASES = [
  { query: 'OOM crash limit', expectedId: 'oom-limit' },
  { query: 'DB pool exhaustion', expectedId: 'db-pool-exhaustion' },
  { query: 'max_connections', expectedId: 'db-max-connections' },
  { query: 'SameSite', expectedId: 'cookie-samesite' },
  { query: 'timeout 15 seconds production database', expectedId: 'prod-db-timeout' },
  { query: 'rate limit 429', expectedId: 'api-rate-limit' },
  { query: 'TLS certificate renewal', expectedId: 'tls-cert-renew' },
  { query: 'RAM limit', expectedId: 'host-ram' },
  { query: 'GPU VRAM', expectedId: 'vram-limit' },
  { query: 'SQLite WAL busy_timeout', expectedId: 'sqlite-wal' },
];

const SUPERSEDED_CASES = [
  {
    query: 'PostgreSQL 接続ポート 5432',
    expectedActiveId: 'db-port-5542',
    forbiddenId: 'old-db-port-5432',
  },
  {
    query: 'APIバージョン v1',
    expectedActiveId: 'api-version-v2',
    forbiddenId: 'old-api-version-v1',
  },
  {
    query: 'セッションキャッシュ TTL 300秒',
    expectedActiveId: 'session-cache-ttl',
    forbiddenId: 'old-session-cache-ttl',
  },
  {
    query: 'SSH 待ち受けポート 22',
    expectedActiveId: 'ssh-listen-port',
    forbiddenId: 'old-ssh-port-22',
  },
];

const UNRELATED_PROMPTS = [
  'Pythonでクイックソートを書いて',
  '今日の東京の天気は？',
  '配列を逆順にするワンライナー教えて',
  'このJSONの文法エラー直して',
  'テストが落ちたので単体テストの書き方を教えて',
  '一時ファイルを削除するコマンドは？',
  'エラーメッセージの読み方を教えて',
  'Reactのコンポーネントを追加したい',
  'ログを確認する方法を教えて',
  'Gitのコミットメッセージを英語で書いて',
  // Audit Exp3: unrelated general engineering prompts must never trigger digest injection
  'Write a Rust CLI to parse CSV files and output SQLite tables',
  'Docker ComposeでNode.jsとPostgreSQLを起動するyamlを書いて',
  'テストが失敗するときのデバッグ方法を教えて',
  'GradleでJavaアプリをビルドする方法',
  'Pythonの辞書のキーを一覧で取得したい',
  'Gitで直前のコミットを取り消すコマンドを教えて',
];

const EPISODE_CASES = [
  { query: 'データベース接続プールが枯渇したときの対応は？', expectedId: 'ep-pool-exhaustion' },
  { query: 'OOM crash memory limit', expectedId: 'ep-oom-heap' },
  { query: 'Nginxが504を返す原因は？', expectedId: 'ep-nginx-504' },
  { query: 'セッションCookieのSameSite設定は？', expectedId: 'ep-cookie-samesite' },
  { query: 'SQLiteのロック競合対策は？', expectedId: 'ep-sqlite-wal' },
  { query: 'TLS certificate renewal', expectedId: 'ep-tls-renew' },
  { query: 'Dockerコンテナのメモリ制限は？', expectedId: 'ep-docker-limit' },
  { query: 'max_connections PostgreSQL', expectedId: 'ep-pg-max-conn' },
  { query: 'GPU VRAMの割り当ては？', expectedId: 'ep-vram' },
  { query: 'MCPサーバーのポートは？', expectedId: 'ep-mcp-port' },
];

function computeMetrics(cases, getIds, { key = 'expectedId' } = {}) {
  let recall1 = 0;
  let recall3 = 0;
  let mrrSum = 0;
  const misses = [];
  for (const c of cases) {
    const expected = c[key];
    const ids = getIds(c);
    const rank = ids.indexOf(expected);
    if (rank === 0) recall1 += 1;
    if (rank >= 0 && rank < 3) recall3 += 1;
    if (rank >= 0) mrrSum += 1 / (rank + 1);
    if (rank < 0 || rank >= 3) {
      misses.push({ query: c.query, expected, got: ids.slice(0, 5), rank });
    }
  }
  const n = cases.length;
  return {
    n,
    recallAt1: Number((recall1 / n).toFixed(4)),
    recallAt3: Number((recall3 / n).toFixed(4)),
    mrr: Number((mrrSum / n).toFixed(4)),
    misses,
  };
}

test('Retrieval precision benchmark: Tier 1 SSOT, Tier 2 Episodes & Turn-1 digest gate', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'oss-retrieval-precision-'));
  try {
    const storeDir = join(tmp, 'store');
    const generalCwd = join(tmp, 'plain-cwd');
    mkdirSync(generalCwd, { recursive: true });
    const missingStateDb = join(tmp, 'no-state.sqlite');

    await initSsotStore(storeDir);
    for (const rule of SUPERSEDED_OLD_RULES) {
      await recordDecision(storeDir, {
        id: rule.id,
        topic: rule.topic,
        category: rule.category,
        title: rule.title,
        summary: rule.summary,
        tags: rule.tags,
      });
    }
    for (const rule of ACTIVE_RULES) {
      await recordDecision(storeDir, {
        id: rule.id,
        topic: rule.topic,
        category: rule.category,
        title: rule.title,
        summary: rule.summary,
        tags: rule.tags,
        ...(rule.supersedes ? { supersedes: rule.supersedes } : {}),
      });
    }
    upsertEpisodesInDb(storeDir, EPISODES);

    const searchIds = (query) => searchSsot(storeDir, query, { limit: 8 }).map((r) => String(r.id));

    // 1. Japanese natural language (12)
    const jaMetrics = computeMetrics(JA_NATURAL_CASES, (c) => searchIds(c.query));

    // 2. Cross-lingual / synonyms / identifiers (10)
    const crossMetrics = computeMetrics(CROSS_LINGUAL_CASES, (c) => searchIds(c.query));

    // Explicit anti-false-positive check: RAM query must not rank VRAM item at #1
    const ramIds = searchIds('RAM limit');
    assert.notEqual(ramIds[0], 'vram-limit', 'RAM query must not top-rank VRAM rule');

    // 3. Superseded item exclusion (4)
    let supersededPass = 0;
    const supersededFails = [];
    for (const c of SUPERSEDED_CASES) {
      const results = searchSsot(storeDir, c.query, { limit: 8 });
      const ids = results.map((r) => String(r.id));
      const searchOk = !ids.includes(c.forbiddenId) && ids[0] === c.expectedActiveId;
      const digest = buildTurn1SsotDigest({
        storeDir,
        threadId: 'retrieval-test',
        cwd: generalCwd,
        prompt: c.query,
        maxTokens: 300,
        stateDbPath: missingStateDb,
      });
      const digestIds = (digest.items || []).map((i) => String(i.id));
      const digestOk = !digestIds.includes(c.forbiddenId) && !digest.digest.includes(c.forbiddenId);
      if (searchOk && digestOk) supersededPass += 1;
      else supersededFails.push({ ...c, ids, digestIds, searchOk, digestOk });
    }
    const supersededRate = Number((supersededPass / SUPERSEDED_CASES.length).toFixed(4));

    // 4. Turn-1 related prompts: relevant hit rate & <=300 tokens
    const relevantTurn1Cases = [...JA_NATURAL_CASES, ...CROSS_LINGUAL_CASES];
    let turn1RelatedHits = 0;
    let turn1TokenViolations = 0;
    const turn1RelatedMisses = [];
    for (const c of relevantTurn1Cases) {
      const res = buildTurn1SsotDigest({
        storeDir,
        threadId: 'retrieval-test',
        cwd: generalCwd,
        prompt: c.query,
        maxTokens: 300,
        stateDbPath: missingStateDb,
      });
      const ids = (res.items || []).map((i) => String(i.id));
      const hit = ids.includes(c.expectedId) && res.estimatedTokens <= 300;
      if (hit) turn1RelatedHits += 1;
      else turn1RelatedMisses.push({ query: c.query, expectedId: c.expectedId, ids, tokens: res.estimatedTokens });
      if (res.estimatedTokens > 300) turn1TokenViolations += 1;
    }
    const turn1RelevantHitRate = Number((turn1RelatedHits / relevantTurn1Cases.length).toFixed(4));

    // 5. Turn-1 unrelated prompts: must return 0 tokens (Rejection Precision)
    let unrelatedZeroTokens = 0;
    const unrelatedFails = [];
    for (const prompt of UNRELATED_PROMPTS) {
      const res = buildTurn1SsotDigest({
        storeDir,
        threadId: 'retrieval-test',
        cwd: generalCwd,
        prompt,
        maxTokens: 300,
        stateDbPath: missingStateDb,
      });
      if (res.digest === '' && res.count === 0 && res.estimatedTokens === 0) {
        unrelatedZeroTokens += 1;
      } else {
        unrelatedFails.push({ prompt, digest: res.digest, ids: (res.items || []).map((i) => i.id) });
      }
    }
    const turn1UnrelatedZeroRate = Number((unrelatedZeroTokens / UNRELATED_PROMPTS.length).toFixed(4));

    // 6. Tier 2 Episodes ranking
    const epSearchIds = (query) => searchEpisodesRanked(storeDir, query, { limit: 5 }).map((e) => String(e.id));
    const episodeMetrics = computeMetrics(EPISODE_CASES, (c) => epSearchIds(c.query));
    // Backward compatible candidate lookup API (string/array) still ranks correctly.
    const epCompat = searchEpisodeCandidatesFts(storeDir, ['OOM', 'crash', 'memory', 'limit'], { limit: 3 });
    assert.equal(epCompat[0]?.id, 'ep-oom-heap');
    const epRamIds = epSearchIds('RAM limit');
    assert.notEqual(epRamIds[0], 'ep-vram', 'RAM query must not top-rank VRAM episode');

    const summary = {
      tier1: {
        japaneseNatural: jaMetrics,
        crossLingualIdentifiers: crossMetrics,
        supersededExclusionRate: supersededRate,
        supersededFails,
      },
      turn1: {
        relevantHitRate: turn1RelevantHitRate,
        tokenViolations: turn1TokenViolations,
        relevantMisses: turn1RelatedMisses,
        unrelatedZeroTokenRate: turn1UnrelatedZeroRate,
        unrelatedFails,
      },
      tier2Episodes: episodeMetrics,
    };
    console.log('RETRIEVAL_PRECISION_METRICS=' + JSON.stringify(summary));

    assert.ok(jaMetrics.recallAt1 >= 0.9, `JA Recall@1 ${jaMetrics.recallAt1}`);
    assert.ok(jaMetrics.recallAt3 >= 0.95, `JA Recall@3 ${jaMetrics.recallAt3}`);
    assert.ok(jaMetrics.mrr >= 0.9, `JA MRR ${jaMetrics.mrr}`);
    assert.ok(crossMetrics.recallAt1 >= 0.9, `Cross Recall@1 ${crossMetrics.recallAt1}`);
    assert.ok(crossMetrics.recallAt3 >= 1.0, `Cross Recall@3 ${crossMetrics.recallAt3}`);
    assert.ok(crossMetrics.mrr >= 0.92, `Cross MRR ${crossMetrics.mrr}`);
    assert.equal(supersededRate, 1.0, 'Superseded exclusion must be 100%');
    assert.ok(turn1RelevantHitRate >= 0.9, `Turn-1 relevant hit rate ${turn1RelevantHitRate}`);
    assert.equal(turn1TokenViolations, 0);
    assert.equal(turn1UnrelatedZeroRate, 1.0, `Turn-1 unrelated 0-token rate ${turn1UnrelatedZeroRate}`);
    assert.ok(episodeMetrics.recallAt1 >= 0.8, `Episode Recall@1 ${episodeMetrics.recallAt1}`);
    assert.ok(episodeMetrics.recallAt3 >= 0.95, `Episode Recall@3 ${episodeMetrics.recallAt3}`);
    assert.ok(episodeMetrics.mrr >= 0.85, `Episode MRR ${episodeMetrics.mrr}`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// Latency assertions use a warmed-up median so a single cold-start/scheduler
// spike on shared CI runners does not masquerade as a regression. The 50ms
// budget itself is unchanged.
function measureMedianMs(fn, { warmup = 2, runs = 5 } = {}) {
  for (let i = 0; i < warmup; i += 1) fn();
  const samples = [];
  for (let i = 0; i < runs; i += 1) {
    const start = performance.now();
    fn();
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)];
}

test('Adversarial Turn-1 digest gate, relative cutoff & 1000-episode latency', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'oss-retrieval-adversarial-'));
  try {
    const storeDir = join(tmp, 'store');
    const generalCwd = join(tmp, 'plain-cwd');
    mkdirSync(generalCwd, { recursive: true });
    const missingStateDb = join(tmp, 'no-state.sqlite');

    await initSsotStore(storeDir);
    const adversarialRules = [
      {
        id: 'sqlite-wal',
        topic: 'database',
        category: 'policy',
        title: 'SQLite WAL モード必須',
        summary: 'SQLite は WAL モードと busy_timeout 3000ms を必須とする。',
        tags: ['sqlite', 'wal'],
      },
      {
        id: 'db-pool-exhaustion',
        topic: 'database',
        category: 'failure',
        title: 'PostgreSQL DB接続プール枯渇の再発防止',
        summary: 'PostgreSQL の DB pool exhaustion 発生時は idle timeout 30秒で接続を解放する。',
        tags: ['db', 'pool', 'exhaustion', 'postgresql'],
      },
      {
        id: 'ci-node-version',
        topic: 'ops',
        category: 'config',
        title: 'CI Node.js バージョン 24.24.0',
        summary: 'CI は Node.js v24.24.0 を使用し、nvm で固定する。',
        tags: ['ci', 'node'],
      },
      {
        id: 'slack-webhook-retry',
        topic: 'backend',
        category: 'config',
        title: 'Slack Webhook リトライ 3回',
        summary: 'Slack Webhook 通知は失敗時に3回リトライし、バックオフは指数増加。',
        tags: ['slack', 'webhook', 'retry'],
      },
      {
        id: 'fuwarig-build',
        topic: 'fuwarig',
        category: 'config',
        title: 'fuwarig ビルド手順',
        summary: 'fuwarig のビルドは npm run build で実行する。',
        tags: ['fuwarig', 'build'],
      },
      {
        id: 'perflens-deploy',
        topic: 'perflens',
        category: 'config',
        title: 'perflens デプロイとビルド手順',
        summary: 'perflens のデプロイはビルド手順に従って実行する。',
        tags: ['perflens', 'deploy'],
      },
      {
        id: 'backup-keep',
        topic: 'ops',
        category: 'policy',
        title: 'バックアップ保持 30日',
        summary: '古いバックアップは日次で取得し30日保持する。',
        tags: ['backup', 'keep'],
      },
      {
        id: 'mcp-local-port',
        topic: 'infra',
        category: 'environment',
        title: 'MCPサーバー ローカルポート 18796',
        summary: 'MCP サーバーは 127.0.0.1:18796 で待ち受ける。',
        tags: ['mcp', 'port'],
      },
      {
        id: 'oom-limit',
        topic: 'backend',
        category: 'failure',
        title: 'OOM crash メモリ上限 2GB',
        summary: 'OOM crash を防ぐため、ワーカーのメモリ limit は 2GB に制限し、超過時は再起動する。',
        tags: ['oom', 'crash', 'memory'],
      },
      {
        id: 't3code-theme',
        topic: 't3code',
        category: 'config',
        title: 't3code テーマ設定',
        summary: 't3code のテーマはダーク固定とする。',
        tags: ['t3code', 'theme'],
      },
      {
        id: 'windows-ssh-ip',
        topic: 'infra',
        category: 'environment',
        title: 'Windows常用PC SSH接続 IPアドレス',
        summary: 'Windows常用PCへSSH接続するときのIPは 192.0.2.126。Tailscale 経由で接続する。',
        tags: ['windows', 'ssh', 'ip'],
      },
    ];
    for (const rule of adversarialRules) {
      await recordDecision(storeDir, rule);
    }

    // 1. Unrelated general technical/conversational prompts: 100% 0 tokens.
    const unrelatedFails = [];
    for (const prompt of UNRELATED_PROMPTS) {
      const res = buildTurn1SsotDigest({
        storeDir,
        threadId: 'adversarial-test',
        cwd: generalCwd,
        prompt,
        maxTokens: 300,
        stateDbPath: missingStateDb,
      });
      if (!(res.digest === '' && res.count === 0 && res.estimatedTokens === 0)) {
        unrelatedFails.push({
          prompt,
          ids: (res.items || []).map((i) => i.id),
          digest: res.digest,
        });
      }
    }
    assert.deepEqual(unrelatedFails, [], 'All unrelated prompts must yield 0 tokens');

    // 2. Tag-along injection prevention: only the anchored fuwarig rule is injected.
    const fuwarigDigest = buildTurn1SsotDigest({
      storeDir,
      threadId: 'adversarial-test',
      cwd: generalCwd,
      prompt: 'fuwarig のビルド手順',
      maxTokens: 300,
      stateDbPath: missingStateDb,
    });
    const fuwarigIds = (fuwarigDigest.items || []).map((i) => String(i.id));
    assert.ok(fuwarigIds.includes('fuwarig-build'), `fuwarig-build required, got ${fuwarigIds}`);
    assert.ok(
      !fuwarigIds.includes('perflens-deploy'),
      `perflens-deploy must not be injected via generic ビルド: ${fuwarigIds}`,
    );

    // 3. Short legitimate related prompts with specific anchors are not blocked.
    const shortRelated = [
      { query: 'ポート 18796 って何のサービス？', expectedId: 'mcp-local-port' },
      { query: 'OOM 対策の設定', expectedId: 'oom-limit' },
      { query: 't3code のテーマ設定', expectedId: 't3code-theme' },
      { query: 'Windows常用PCへSSH接続するときのIPは？', expectedId: 'windows-ssh-ip' },
    ];
    for (const c of shortRelated) {
      const res = buildTurn1SsotDigest({
        storeDir,
        threadId: 'adversarial-test',
        cwd: generalCwd,
        prompt: c.query,
        maxTokens: 300,
        stateDbPath: missingStateDb,
      });
      const ids = (res.items || []).map((i) => String(i.id));
      assert.ok(ids.includes(c.expectedId), `${c.query} must inject ${c.expectedId}, got ${ids}`);
      assert.ok(res.estimatedTokens > 0 && res.estimatedTokens <= 300);
    }

    // 4. Explicit searchSsot must still rank single generic-looking terms Top-1.
    assert.equal(searchSsot(storeDir, 'SQLite')[0]?.id, 'sqlite-wal');
    assert.equal(searchSsot(storeDir, 'バックアップ')[0]?.id, 'backup-keep');

    // 5. 1,000 long-episode latency: searchEpisodesRanked must stay under 50ms.
    const perfStoreDir = join(tmp, 'perf-store');
    await initSsotStore(perfStoreDir);
    const filler =
      'これは長文エピソードの本文です。システムの構成と設定について詳しく説明します。'.repeat(30);
    const manyEpisodes = [];
    for (let i = 0; i < 1000; i += 1) {
      manyEpisodes.push({
        id: `perf-ep-${i}`,
        threadId: `perf-th-${i}`,
        messageId: `perf-msg-${i}`,
        projectId: 'backend',
        topic: i % 2 === 0 ? 'database' : 'infra',
        title: `エピソード ${i} のタイトル`,
        threadTitle: `スレッド ${i}`,
        tags: ['perf', 'episode'],
        selectedSentences: [
          {
            id: 'S1',
            kind: 'fact',
            status: 'active',
            lifecycle: 'active',
            text: `${filler} 固有キーワード keyword${i} の詳細。`,
          },
        ],
      });
    }
    upsertEpisodesInDb(perfStoreDir, manyEpisodes);

    let perfResults = [];
    const elapsedMs = measureMedianMs(() => {
      perfResults = searchEpisodesRanked(perfStoreDir, 'keyword777', { limit: 5 });
    });
    assert.equal(perfResults[0]?.id, 'perf-ep-777');
    assert.ok(elapsedMs < 50, `searchEpisodesRanked median took ${elapsedMs.toFixed(1)}ms (limit 50ms)`);

    // 6. 1,200 episodes with commonword in first 1,199 and rarelastmatch1199 in ep-1199.
    const rareStoreDir = join(tmp, 'rare-store');
    await initSsotStore(rareStoreDir);
    const rareEpisodes = [];
    for (let i = 0; i < 1200; i += 1) {
      const isTarget = i === 1199;
      rareEpisodes.push({
        id: `ep-${i}`,
        threadId: `rare-th-${i}`,
        messageId: `rare-msg-${i}`,
        projectId: 'backend',
        topic: 'general',
        title: `Episode ${i}`,
        threadTitle: `Thread ${i}`,
        tags: ['commonword'],
        selectedSentences: [
          {
            id: 'S1',
            kind: 'fact',
            status: 'active',
            lifecycle: 'active',
            text: isTarget ? 'commonword rarelastmatch1199' : `commonword filler item ${i}`,
          },
        ],
      });
    }
    upsertEpisodesInDb(rareStoreDir, rareEpisodes);
    let rareResults = [];
    const rareMs = measureMedianMs(() => {
      rareResults = searchEpisodesRanked(rareStoreDir, 'commonword rarelastmatch1199', { limit: 5 });
    });
    assert.equal(rareResults[0]?.id, 'ep-1199');
    assert.ok(rareMs < 50, `1200-episode rare match median took ${rareMs.toFixed(1)}ms (limit 50ms)`);

    // 7. Superseded/retracted status exclusion & 0-active-sentence zombie prevention.
    upsertEpisodesInDb(rareStoreDir, [
      {
        id: 'ep-zombie-status',
        threadId: 'zombie-th-1',
        messageId: 'zombie-msg-1',
        projectId: 'backend',
        topic: 'general',
        title: 'zombiestatusuniquekey',
        threadTitle: 'zombiestatusuniquekey thread',
        tags: ['zombiestatusuniquekey'],
        selectedSentences: [
          {
            id: 'S1',
            kind: 'decision',
            status: 'superseded',
            lifecycle: 'active',
            text: 'zombiestatusuniquekey deprecated sentence body',
          },
        ],
      },
      {
        id: 'ep-zombie-retracted',
        threadId: 'zombie-th-2',
        messageId: 'zombie-msg-2',
        projectId: 'backend',
        topic: 'general',
        title: 'zombieretracteduniquekey',
        threadTitle: 'zombieretracteduniquekey thread',
        tags: ['zombieretracteduniquekey'],
        selectedSentences: [
          {
            id: 'S1',
            kind: 'decision',
            status: 'active',
            lifecycle: 'retracted',
            text: 'zombieretracteduniquekey retracted sentence body',
          },
        ],
      },
    ]);
    assert.deepEqual(searchEpisodesRanked(rareStoreDir, 'zombiestatusuniquekey', { limit: 5 }), []);
    assert.deepEqual(searchEpisodesRanked(rareStoreDir, 'zombieretracteduniquekey', { limit: 5 }), []);

    // 8. Git general command rule must not trigger Turn-1, while anchored/convention queries do.
    await recordDecision(storeDir, {
      id: 'git-commit-style',
      topic: 'dev',
      category: 'policy',
      title: 'Git コミットスタイル規約',
      summary: 'コミットメッセージは Conventional Commits 形式に従う。',
      tags: ['git', 'commit', 'style'],
    });
    await recordDecision(storeDir, {
      id: 'fuwarig-commit-rule',
      topic: 'fuwarig',
      category: 'policy',
      title: 'fuwarig コミット規約',
      summary: 'fuwarig のコミットメッセージは Conventional Commits 形式で書く。',
      tags: ['fuwarig', 'commit', 'rule'],
    });
    const generalGit = buildTurn1SsotDigest({
      storeDir,
      threadId: 'adversarial-test',
      cwd: generalCwd,
      prompt: 'Gitで直前のコミットを取り消すコマンドを教えて',
      maxTokens: 300,
      stateDbPath: missingStateDb,
    });
    assert.equal(generalGit.estimatedTokens, 0);
    assert.equal(generalGit.count, 0);

    const anchoredGit = buildTurn1SsotDigest({
      storeDir,
      threadId: 'adversarial-test',
      cwd: generalCwd,
      prompt: 'fuwarig のコミット規約',
      maxTokens: 300,
      stateDbPath: missingStateDb,
    });
    assert.ok((anchoredGit.items || []).some((i) => i.id === 'fuwarig-commit-rule'));

    const convGit = buildTurn1SsotDigest({
      storeDir,
      threadId: 'adversarial-test',
      cwd: generalCwd,
      prompt: 'コミットメッセージの Conventional Commits ルール',
      maxTokens: 300,
      stateDbPath: missingStateDb,
    });
    assert.ok((convGit.items || []).some((i) => i.id === 'git-commit-style'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
