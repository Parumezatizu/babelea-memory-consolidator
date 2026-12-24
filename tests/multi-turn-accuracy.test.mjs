import test from 'node:test';
import assert from 'node:assert/strict';

import { extractDeterministic } from '../src/preprocess.mjs';
import { resolveCrossThreadSupersedes } from '../src/supersede-resolver.mjs';

/**
 * Track 2: exp2-extraction-multiturn
 *
 * 20 scenario quantitative benchmark (12 intra-thread + 8 cross-thread generic slots)
 * plus 11 adversarial false-supersede traps.
 *
 * Metrics:
 *   - Active Claim Precision / Recall / F1
 *   - Superseded Detection Recall
 *   - False-Supersede Count (must be 0)
 *
 * Run with EXP2_BASELINE=1 to print the baseline measurements for the current engine
 * without enforcing the v1.2 target thresholds.
 */
const BASELINE = process.env.EXP2_BASELINE === '1';

const FILLERS = [
  'CIのビルドが502エラーで失敗した。',
  'テストデータを3件追加した。',
  '画面の表示崩れを1件修正した。',
  'デプロイ手順を文書化した。',
  'レビュー指摘を2件反映した。',
  '監視ダッシュボードの表示を調整した。',
  '依存パッケージのバージョンを確認した。',
  'ドキュメントの目次を整えた。',
  'ベンチマークの計測結果を共有した。',
];

function intraLines(lines) {
  return lines.join('\n');
}

const INTRA_SCENARIOS = [
  {
    id: 'intra-01-delay-jp-redis-port',
    input: intraLines([
      '佐藤: Redisの待ち受けポートは6380にする。',
      '田中: CIのビルドが502エラーで失敗した。',
      '佐藤: テストデータを3件追加した。',
      '田中: 画面の表示崩れを1件修正した。',
      '佐藤: デプロイ手順を文書化した。',
      '田中: レビュー指摘を2件反映した。',
      '佐藤: さっきのRedisポートの件、やっぱり6380はやめて6385に変更する。',
    ]),
    expectedActive: ['6385に変更する'],
    expectedSuperseded: ['Redisの待ち受けポートは6380にする'],
  },
  {
    id: 'intra-02-delay-en-redis-port',
    input: intraLines([
      'Alice: The Redis port should be 6380.',
      'Bob: The CI build failed with a 502 error.',
      'Alice: We added 3 test fixtures.',
      'Bob: Fixed one layout issue on the dashboard.',
      'Alice: Documented the deployment steps.',
      'Bob: Addressed 2 review comments.',
      "Alice: Going back to the Redis port earlier, let's switch to 6385 instead of 6380.",
    ]),
    expectedActive: ['switch to 6385'],
    expectedSuperseded: ['The Redis port should be 6380.'],
  },
  {
    id: 'intra-03-chain3-jp-timeout',
    input: intraLines([
      '佐藤: APIのタイムアウトは5秒に決定した。',
      '田中: CIのビルドが502エラーで失敗した。',
      '佐藤: APIのタイムアウトを10秒に変更した。',
      '田中: 画面の表示崩れを1件修正した。',
      '佐藤: やはり10秒では足りないので15秒に引き上げる。',
    ]),
    expectedActive: ['15秒に引き上げる'],
    expectedSuperseded: [
      'タイムアウトは5秒に決定した',
      'タイムアウトを10秒に変更した',
    ],
  },
  {
    id: 'intra-04-rollback-jp-limit',
    input: intraLines([
      '佐藤: レート制限の上限は50に設定する。',
      '田中: CIのビルドが502エラーで失敗した。',
      '佐藤: レート制限の上限を100に上げる。',
      '田中: 画面の表示崩れを1件修正した。',
      '佐藤: 上限を100に上げたが問題が出たため、元の50に戻す。',
    ]),
    expectedActive: ['元の50に戻す'],
    expectedSuperseded: ['上限は50に設定する', '上限を100に上げる'],
  },
  {
    id: 'intra-05-rollback-en-cap',
    input: intraLines([
      'Alice: The timeout cap is 50 seconds.',
      'Bob: The CI build failed with a 502 error.',
      'Alice: Raised the timeout cap to 100 seconds.',
      'Bob: Fixed one layout issue on the dashboard.',
      'Alice: Rolling back to 50 seconds because 100 caused failures.',
    ]),
    expectedActive: ['Rolling back to 50 seconds'],
    expectedSuperseded: [
      'The timeout cap is 50 seconds.',
      'Raised the timeout cap to 100 seconds.',
    ],
  },
  {
    id: 'intra-06-delay-chain-jp-cache-ttl',
    input: intraLines([
      '佐藤: キャッシュのTTLは300秒に設定する。',
      '田中: CIのビルドが502エラーで失敗した。',
      '佐藤: テストデータを3件追加した。',
      '田中: 画面の表示崩れを1件修正した。',
      '佐藤: キャッシュのTTLを600秒に変更する。',
      '田中: デプロイ手順を文書化した。',
      '佐藤: さっきのキャッシュTTLの件、やっぱり600秒はやめて900秒に変更する。',
    ]),
    expectedActive: ['900秒に変更する'],
    expectedSuperseded: [
      'キャッシュのTTLは300秒に設定する',
      'キャッシュのTTLを600秒に変更する',
    ],
  },
  {
    id: 'intra-07-delay-change-from-to-pool',
    input: intraLines([
      '佐藤: DB接続プールの最大数は20に決定した。',
      '田中: CIのビルドが502エラーで失敗した。',
      '佐藤: 画面の表示崩れを1件修正した。',
      '田中: さっきのDB接続プールの件、最大数を20から40へ変更する。',
    ]),
    expectedActive: ['20から40へ変更する'],
    expectedSuperseded: ['最大数は20に決定した'],
  },
  {
    id: 'intra-08-delay-from-to-interval',
    input: intraLines([
      '佐藤: バックグラウンド同期の実行間隔は30分に設定する。',
      '田中: CIのビルドが502エラーで失敗した。',
      '佐藤: テストデータを3件追加した。',
      '田中: 画面の表示崩れを1件修正した。',
      '佐藤: デプロイ手順を文書化した。',
      '田中: さっきのバックグラウンド同期の件、実行間隔を30分から15分に変更する。',
    ]),
    expectedActive: ['30分から15分に変更する'],
    expectedSuperseded: ['実行間隔は30分に設定する'],
  },
  {
    id: 'intra-09-long-window-jp-retention',
    input: intraLines([
      '佐藤: ログの保持期間は90日に決定する。',
      '田中: CIのビルドが502エラーで失敗した。',
      '佐藤: テストデータを3件追加した。',
      '田中: 画面の表示崩れを1件修正した。',
      '佐藤: デプロイ手順を文書化した。',
      '田中: レビュー指摘を2件反映した。',
      '佐藤: 監視ダッシュボードの表示を調整した。',
      '田中: 依存パッケージのバージョンを確認した。',
      '佐藤: ドキュメントの目次を整えた。',
      '田中: ベンチマークの計測結果を共有した。',
      '佐藤: さっきのログ保持期間の件、実際には90日ではなく30日です。',
    ]),
    expectedActive: ['30日です'],
    expectedSuperseded: ['保持期間は90日に決定する'],
  },
  {
    id: 'intra-10-delay-en-retries',
    input: intraLines([
      'Alice: Set the max retry count to 10.',
      'Bob: The CI build failed with a 502 error.',
      'Alice: We added 3 test fixtures.',
      'Bob: Fixed one layout issue on the dashboard.',
      "Alice: Going back to the max retry count discussed earlier, after all let's set it to 20 instead of 10.",
    ]),
    expectedActive: ['set it to 20'],
    expectedSuperseded: ['Set the max retry count to 10.'],
  },
  {
    id: 'intra-11-env-guard-delay-dev-prod',
    input: intraLines([
      '佐藤: 開発環境のAPIタイムアウトは5秒に決定する。',
      '田中: 本番環境のAPIタイムアウトは10秒に設定する。',
      '佐藤: CIのビルドが502エラーで失敗した。',
      '田中: 画面の表示崩れを1件修正した。',
      '佐藤: さっきの開発環境のAPIタイムアウトの件、やっぱり5秒はやめて8秒に変更する。',
    ]),
    expectedActive: [
      'やっぱり5秒はやめて8秒に変更する',
      '本番環境のAPIタイムアウトは10秒に設定する',
    ],
    expectedSuperseded: ['開発環境のAPIタイムアウトは5秒に決定する'],
  },
  {
    id: 'intra-12-identifier-guard-delay-a',
    input: intraLines([
      '佐藤: 設定Aの上限は20に決定する。',
      '田中: 設定Bの上限は30に決定する。',
      '佐藤: CIのビルドが502エラーで失敗した。',
      '田中: さっきの設定Aの上限の件、やっぱり20はやめて50に変更する。',
    ]),
    expectedActive: [
      'やっぱり20はやめて50に変更する',
      '設定Bの上限は30に決定する',
    ],
    expectedSuperseded: ['設定Aの上限は20に決定する'],
  },
];

function makeCrossEpisodes(entries, projectId = 'exp2') {
  return entries.map((e, idx) => ({
    id: e.id || `thread-${idx + 1}`,
    projectId,
    date: e.date || `2026-12-${String(20 + idx).padStart(2, '0')}`,
    selectedSentences: [
      {
        id: 'S1',
        text: e.text,
        kind: e.kind || (idx === 0 ? 'decision' : 'config_change'),
        status: e.status || 'confirmed',
      },
    ],
  }));
}

const CROSS_SCENARIOS = [
  {
    id: 'cross-01-auth-method',
    episodes: makeCrossEpisodes([
      { text: '認証方式はSession Cookieを採用する' },
      { text: '認証方式はSession CookieからJWTへ移行完了' },
    ]),
    expectedActive: ['JWTへ移行完了'],
    expectedSuperseded: ['Session Cookieを採用する'],
  },
  {
    id: 'cross-02-backup-time',
    episodes: makeCrossEpisodes([
      { text: '本番DBのバックアップ時刻は02:00に設定' },
      { text: '本番DBのバックアップ時刻を02:00から03:30へ変更' },
    ]),
    expectedActive: ['03:30へ変更'],
    expectedSuperseded: ['02:00に設定'],
  },
  {
    id: 'cross-03-primary-region-en',
    episodes: makeCrossEpisodes([
      { text: 'Primary region is us-east-1' },
      { text: 'Migrated primary region from us-east-1 to ap-northeast-1' },
    ]),
    expectedActive: ['ap-northeast-1'],
    expectedSuperseded: ['Primary region is us-east-1'],
  },
  {
    id: 'cross-04-deploy-strategy',
    episodes: makeCrossEpisodes([
      { text: 'デプロイ方式はBlue-Greenを採用' },
      { text: 'デプロイ方式をBlue-GreenからCanaryへ変更' },
    ]),
    expectedActive: ['Canaryへ変更'],
    expectedSuperseded: ['Blue-Greenを採用'],
  },
  {
    id: 'cross-05-log-destination',
    episodes: makeCrossEpisodes([
      { text: 'ログ保存先はS3に設定' },
      { text: 'ログ保存先をS3からGCSへ変更' },
    ]),
    expectedActive: ['GCSへ変更'],
    expectedSuperseded: ['S3に設定'],
  },
  {
    id: 'cross-06-notification-channel',
    episodes: makeCrossEpisodes([
      { text: '通知先はSlackに設定' },
      { text: '通知先をSlackからTeamsへ変更' },
    ]),
    expectedActive: ['Teamsへ変更'],
    expectedSuperseded: ['Slackに設定'],
  },
  {
    id: 'cross-07-feature-flag-default',
    episodes: makeCrossEpisodes([
      { text: '機能フラグの既定値はfalseに設定' },
      { text: '機能フラグの既定値をfalseからtrueへ変更' },
    ]),
    expectedActive: ['trueへ変更'],
    expectedSuperseded: ['falseに設定'],
  },
  {
    id: 'cross-08-worker-count-overwrite',
    episodes: makeCrossEpisodes([
      { text: 'ワーカー数は4に設定', kind: 'decision' },
      { text: 'ワーカー数を8に設定', kind: 'decision' },
    ]),
    expectedActive: ['8に設定'],
    expectedSuperseded: ['4に設定'],
  },
];

const TRAP_SCENARIOS = [
  {
    id: 'trap-01-env-dev-vs-prod',
    mode: 'cross',
    episodes: makeCrossEpisodes([
      { text: '開発環境のAPIタイムアウトは5秒に決定', kind: 'decision' },
      { text: '本番環境のAPIタイムアウトは10秒に変更', kind: 'config_change' },
    ]),
    mustStayActive: [
      '開発環境のAPIタイムアウトは5秒に決定',
      '本番環境のAPIタイムアウトは10秒に変更',
    ],
  },
  {
    id: 'trap-02-env-stg-vs-prod-generic',
    mode: 'cross',
    episodes: makeCrossEpisodes([
      { text: '検証環境のログ保持期間は30日に決定', kind: 'decision' },
      { text: '本番環境のログ保持期間は365日に変更', kind: 'config_change' },
    ]),
    mustStayActive: [
      '検証環境のログ保持期間は30日に決定',
      '本番環境のログ保持期間は365日に変更',
    ],
  },
  {
    id: 'trap-03-separate-service',
    mode: 'cross',
    episodes: makeCrossEpisodes([
      { text: 'auth-apiのAPIタイムアウトは5秒に決定', kind: 'decision' },
      { text: 'billing-apiのAPIタイムアウトは10秒に変更', kind: 'config_change' },
    ]),
    mustStayActive: [
      'auth-apiのAPIタイムアウトは5秒に決定',
      'billing-apiのAPIタイムアウトは10秒に変更',
    ],
  },
  {
    id: 'trap-04-additive-auth',
    mode: 'cross',
    episodes: makeCrossEpisodes([
      { text: '認証方式はJWTを採用', kind: 'decision' },
      { text: '認証方式はJWTに加えてAPIキー認証も併用する', kind: 'config_change' },
    ]),
    mustStayActive: [
      '認証方式はJWTを採用',
      '認証方式はJWTに加えてAPIキー認証も併用する',
    ],
  },
  {
    id: 'trap-05-conditional-proposal',
    mode: 'cross',
    episodes: makeCrossEpisodes([
      { text: 'APIタイムアウトは10秒に決定', kind: 'decision' },
      {
        text: 'APIタイムアウトは15秒にする案も検討中だがまだ変更しない',
        kind: 'constraint',
      },
    ]),
    mustStayActive: [
      'APIタイムアウトは10秒に決定',
      'APIタイムアウトは15秒にする案も検討中だがまだ変更しない',
    ],
  },
  {
    id: 'trap-06-affirmative-jp',
    mode: 'intra',
    input: intraLines([
      '佐藤: APIタイムアウトは10秒に決定した。',
      '田中: いいえ、問題ありません。そのまま進めてください。',
    ]),
    mustStayActive: ['APIタイムアウトは10秒に決定した'],
  },
  {
    id: 'trap-07-affirmative-en',
    mode: 'intra',
    input: intraLines([
      'Alice: Set the API timeout to 10 seconds.',
      'Bob: No worries, that looks good.',
    ]),
    mustStayActive: ['Set the API timeout to 10 seconds.'],
  },
  {
    id: 'trap-08-code-identifier-cross',
    mode: 'cross',
    episodes: makeCrossEpisodes([
      { text: 'wm_settextのタイムアウトは5秒に決定', kind: 'decision' },
      { text: 'wm_createwindowのタイムアウトは10秒に変更', kind: 'config_change' },
    ]),
    mustStayActive: [
      'wm_settextのタイムアウトは5秒に決定',
      'wm_createwindowのタイムアウトは10秒に変更',
    ],
  },
  {
    id: 'trap-09-question',
    mode: 'cross',
    episodes: makeCrossEpisodes([
      { text: 'APIタイムアウトは10秒に決定', kind: 'decision' },
      { text: 'APIタイムアウトを15秒に変更しますか？', kind: 'config_change' },
    ]),
    mustStayActive: [
      'APIタイムアウトは10秒に決定',
      'APIタイムアウトを15秒に変更しますか？',
    ],
  },
  {
    id: 'trap-10-pending-status',
    mode: 'cross',
    episodes: makeCrossEpisodes([
      { text: 'APIタイムアウトは10秒に決定', kind: 'decision' },
      { text: 'APIタイムアウトは15秒に変更', kind: 'config_change', status: 'pending' },
    ]),
    mustStayActive: [
      'APIタイムアウトは10秒に決定',
      'APIタイムアウトは15秒に変更',
    ],
  },
  {
    id: 'trap-11-code-identifier-intra',
    mode: 'intra',
    input: intraLines([
      '佐藤: wm_settextのタイムアウトは5秒に決定した。',
      '田中: さっきのwm_createwindowのタイムアウトの件、やっぱり5秒はやめて10秒に変更する。',
    ]),
    mustStayActive: [
      'wm_settextのタイムアウトは5秒に決定した',
      'さっきのwm_createwindowのタイムアウトの件、やっぱり5秒はやめて10秒に変更する',
    ],
  },
];

function runIntra(input) {
  const out = extractDeterministic(input);
  return {
    activeTexts: out.selectedSentences.map((s) => s.text),
    supersededTexts: out.supersededSentences.map((s) => s.text),
    supersededCount: out.supersededSentences.length,
  };
}

function runCross(episodes) {
  const result = resolveCrossThreadSupersedes(episodes);
  const all = result.episodes.flatMap((ep) => ep.selectedSentences || []);
  return {
    activeTexts: all.filter((s) => s.lifecycle !== 'superseded').map((s) => s.text),
    supersededTexts: all.filter((s) => s.lifecycle === 'superseded').map((s) => s.text),
    supersededCount: result.supersededCount,
  };
}

function evaluate() {
  let activeTotal = 0;
  let activeHits = 0;
  let supersededTotal = 0;
  let supersededHits = 0;
  let staleActive = 0;
  let accidentalSupersede = 0;
  const failures = [];

  const scoreScenario = (scenario, pred) => {
    for (const expected of scenario.expectedActive) {
      activeTotal++;
      if (pred.activeTexts.some((t) => t.includes(expected))) {
        activeHits++;
      } else {
        failures.push(`${scenario.id}: missing active claim "${expected}"`);
      }
      if (pred.supersededTexts.some((t) => t.includes(expected))) {
        accidentalSupersede++;
        failures.push(`${scenario.id}: expected-active claim was superseded "${expected}"`);
      }
    }

    for (const old of scenario.expectedSuperseded) {
      supersededTotal++;
      const inSuperseded = pred.supersededTexts.some((t) => t.includes(old));
      const stillActive = pred.activeTexts.some((t) => t.includes(old));
      if (inSuperseded && !stillActive) {
        supersededHits++;
      } else {
        if (stillActive || !inSuperseded) staleActive++;
        failures.push(
          `${scenario.id}: expected superseded claim "${old}" (inSuperseded=${inSuperseded}, stillActive=${stillActive})`,
        );
      }
    }
  };

  for (const s of INTRA_SCENARIOS) {
    scoreScenario(s, runIntra(s.input));
  }
  for (const s of CROSS_SCENARIOS) {
    scoreScenario(s, runCross(s.episodes));
  }

  let trapViolations = 0;
  for (const trap of TRAP_SCENARIOS) {
    const pred = trap.mode === 'cross' ? runCross(trap.episodes) : runIntra(trap.input);
    let violated = pred.supersededCount > 0;
    for (const keep of trap.mustStayActive) {
      const active = pred.activeTexts.some((t) => t.includes(keep));
      const superseded = pred.supersededTexts.some((t) => t.includes(keep));
      if (!active || superseded) {
        violated = true;
        failures.push(`${trap.id}: must stay active "${keep}" (active=${active}, superseded=${superseded})`);
      }
    }
    if (violated) {
      trapViolations++;
      failures.push(
        `${trap.id}: false-supersede detected (supersededCount=${pred.supersededCount}, texts=${JSON.stringify(pred.supersededTexts)})`,
      );
    }
  }

  const precision = activeHits + staleActive > 0 ? activeHits / (activeHits + staleActive) : 1;
  const recall = activeTotal > 0 ? activeHits / activeTotal : 0;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  const supersededRecall = supersededTotal > 0 ? supersededHits / supersededTotal : 0;
  const falseSupersedeCount = trapViolations + accidentalSupersede;

  return {
    benchmark: 'exp2-extraction-multiturn',
    engine: 'current',
    scenarioCounts: {
      intra: INTRA_SCENARIOS.length,
      cross: CROSS_SCENARIOS.length,
      main: INTRA_SCENARIOS.length + CROSS_SCENARIOS.length,
      traps: TRAP_SCENARIOS.length,
      total: INTRA_SCENARIOS.length + CROSS_SCENARIOS.length + TRAP_SCENARIOS.length,
    },
    counts: {
      activeExpected: activeTotal,
      activeHits,
      supersededExpected: supersededTotal,
      supersededHits,
      staleActive,
      trapViolations,
      accidentalSupersede,
    },
    metrics: {
      activeClaimPrecision: Number(precision.toFixed(4)),
      activeClaimRecall: Number(recall.toFixed(4)),
      activeClaimF1: Number(f1.toFixed(4)),
      supersededDetectionRecall: Number(supersededRecall.toFixed(4)),
      falseSupersedeCount,
    },
    failures,
  };
}

test('multi-turn accuracy benchmark: 20 scenarios + 11 adversarial traps (Track 2)', () => {
  const report = evaluate();
  console.log(JSON.stringify(report, null, 2));

  assert.equal(report.scenarioCounts.intra, 12);
  assert.equal(report.scenarioCounts.cross, 8);
  assert.equal(report.scenarioCounts.main, 20);
  assert.ok(report.scenarioCounts.traps >= 8);
  assert.equal(report.scenarioCounts.total, report.scenarioCounts.main + report.scenarioCounts.traps);

  if (BASELINE) {
    return;
  }

  assert.equal(
    report.metrics.falseSupersedeCount,
    0,
    `False-Supersede must be 0:\n${report.failures.join('\n')}`,
  );
  assert.ok(
    report.metrics.activeClaimF1 >= 0.95,
    `Active Claim F1 too low (${report.metrics.activeClaimF1}):\n${report.failures.join('\n')}`,
  );
  assert.ok(
    report.metrics.activeClaimPrecision >= 0.95,
    `Active Claim Precision too low (${report.metrics.activeClaimPrecision})`,
  );
  assert.ok(
    report.metrics.activeClaimRecall >= 0.95,
    `Active Claim Recall too low (${report.metrics.activeClaimRecall})`,
  );
  assert.ok(
    report.metrics.supersededDetectionRecall >= 0.95,
    `Superseded Detection Recall too low (${report.metrics.supersededDetectionRecall}):\n${report.failures.join('\n')}`,
  );
});

test('Audit-Exp2 Blocker #1: cross-thread qualifier, sub-attribute, and non-exclusive aspect guards', () => {
  // Different components sharing port attribute, followed by updating only one
  const jpPorts = runCross(
    makeCrossEpisodes([
      { text: 'フロントエンドはポート3000で動かす', kind: 'decision' },
      { text: 'バックエンドはポート8080で動かす', kind: 'decision' },
      { text: 'フロントエンドはポート4000で動かす', kind: 'config_change' },
    ]),
  );
  assert.ok(
    jpPorts.supersededTexts.some((t) => t.includes('フロントエンドはポート3000')),
    `expected frontend 3000 superseded: ${JSON.stringify(jpPorts)}`,
  );
  assert.ok(
    jpPorts.activeTexts.some((t) => t.includes('バックエンドはポート8080')),
    `backend 8080 must stay active: ${JSON.stringify(jpPorts)}`,
  );
  assert.ok(
    jpPorts.activeTexts.some((t) => t.includes('フロントエンドはポート4000')),
    `frontend 4000 must stay active: ${JSON.stringify(jpPorts)}`,
  );
  assert.equal(jpPorts.supersededCount, 1);

  const enPorts = runCross(
    makeCrossEpisodes([
      { text: 'Frontend uses port 3000', kind: 'decision' },
      { text: 'Backend uses port 8080', kind: 'decision' },
    ]),
  );
  assert.equal(enPorts.supersededCount, 0, JSON.stringify(enPorts));

  // Different components sharing timeout attribute (JP & EN)
  const jpTimeouts = runCross(
    makeCrossEpisodes([
      { text: 'APIタイムアウトは5秒に決定', kind: 'decision' },
      { text: 'WebSocketタイムアウトは10秒に変更', kind: 'config_change' },
    ]),
  );
  assert.equal(jpTimeouts.supersededCount, 0, JSON.stringify(jpTimeouts));

  const enTimeouts = runCross(
    makeCrossEpisodes([
      { text: 'API timeout is 5s', kind: 'decision' },
      { text: 'WebSocket timeout is 10s', kind: 'config_change' },
    ]),
  );
  assert.equal(enTimeouts.supersededCount, 0, JSON.stringify(enTimeouts));

  // Same entity, different sub-attributes (TTL vs max size / seconds vs MB)
  const cacheSubAttrs = runCross(
    makeCrossEpisodes([
      { text: 'キャッシュのTTLは300秒に設定', kind: 'decision' },
      { text: 'キャッシュの最大サイズは500MBに設定', kind: 'decision' },
    ]),
  );
  assert.equal(cacheSubAttrs.supersededCount, 0, JSON.stringify(cacheSubAttrs));

  // Same subject, non-exclusive aspects (runtime vs daemon manager)
  const nonExclusive = runCross(
    makeCrossEpisodes([
      { text: 'APIサーバーはNode.js 24で動かす', kind: 'decision' },
      { text: 'APIサーバーはsystemdで常駐化する', kind: 'decision' },
    ]),
  );
  assert.equal(nonExclusive.supersededCount, 0, JSON.stringify(nonExclusive));
});

test('Audit-Exp2 Blocker #2: intra-thread Pass 4 open-vocabulary attribute separation', () => {
  const input = intraLines([
    '佐藤: サーバーはリクエスト上限を5件に設定する。',
    '田中: CIのビルドが502エラーで失敗した。',
    '佐藤: サーバーはバッチサイズを10件に変更する。',
    '田中: 画面の表示崩れを1件修正した。',
    '佐藤: さっきのサーバーの件、やっぱりバッチサイズを20件に変更する。',
  ]);
  const out = runIntra(input);
  assert.ok(
    out.activeTexts.some((t) => t.includes('リクエスト上限を5件')),
    `request limit must stay active: ${JSON.stringify(out)}`,
  );
  assert.ok(
    out.activeTexts.some((t) => t.includes('バッチサイズを20件')),
    `batch size 20 must stay active: ${JSON.stringify(out)}`,
  );
  assert.ok(
    out.supersededTexts.some((t) => t.includes('バッチサイズを10件')),
    `batch size 10 must be superseded: ${JSON.stringify(out)}`,
  );
  assert.ok(
    !out.supersededTexts.some((t) => t.includes('リクエスト上限を5件')),
    `request limit must not be superseded: ${JSON.stringify(out)}`,
  );
});

test('Audit-Exp2 Major #1: Pass 4 partial-clause preservation on compound settings', () => {
  const rawText = intraLines([
    '佐藤: フロントエンドはポート3000、バックエンドはポート8080で設定する。',
    '田中: CIのビルドが502エラーで失敗した。',
    '佐藤: フロントエンドのポートを3000から4000へ変更する。',
  ]);
  const res = extractDeterministic(rawText);
  const activeTexts = res.selectedSentences.map((s) => s.text);
  const supersededTexts = res.supersededSentences.map((s) => s.text);

  assert.ok(
    supersededTexts.some((t) => t.includes('フロントエンドはポート3000')),
    `frontend 3000 clause should be superseded: ${JSON.stringify({ activeTexts, supersededTexts })}`,
  );
  assert.ok(
    activeTexts.some((t) => t.includes('バックエンドはポート8080')),
    `backend 8080 clause must remain active: ${JSON.stringify({ activeTexts, supersededTexts })}`,
  );
  assert.ok(
    activeTexts.some((t) => t.includes('4000へ変更する')),
    `frontend 4000 update must remain active: ${JSON.stringify({ activeTexts, supersededTexts })}`,
  );
  for (const s of res.sentences) {
    assert.ok(
      rawText.includes(s.text),
      `sentence text must remain exact substring of rawText: "${s.text}"`,
    );
  }
});

test('Audit-Exp2 Major #2: single-digit numbers and counters extracted in value position', () => {
  const jp = runIntra(
    intraLines([
      '佐藤: キャッシュTTLは300秒にする。',
      '田中: ワーカー数は4件にする。',
      '佐藤: やっぱりワーカー数は2件にする。',
    ]),
  );
  assert.ok(
    jp.supersededTexts.some((t) => t.includes('ワーカー数は4件')),
    `expected 4件 superseded: ${JSON.stringify(jp)}`,
  );
  assert.ok(
    jp.activeTexts.some((t) => t.includes('ワーカー数は2件')),
    `expected 2件 active: ${JSON.stringify(jp)}`,
  );
  assert.ok(
    jp.activeTexts.some((t) => t.includes('キャッシュTTLは300秒')),
    `cache TTL must stay active: ${JSON.stringify(jp)}`,
  );

  const en = runIntra(
    intraLines([
      'Alice: Worker count is 4.',
      'Bob: The CI build failed with a 502 error.',
      'Alice: Actually earlier worker count should be 2.',
    ]),
  );
  assert.ok(
    en.supersededTexts.some((t) => t.includes('Worker count is 4.')),
    `expected EN worker count 4 superseded: ${JSON.stringify(en)}`,
  );
  assert.ok(
    en.activeTexts.some((t) => t.includes('worker count should be 2')),
    `expected EN worker count 2 active: ${JSON.stringify(en)}`,
  );
});

test('Audit-Exp2 Major #3: unit-bearing measurements are not treated as entity identifiers', () => {
  const mem = runIntra(
    intraLines([
      '佐藤: メモリ上限は4GBに設定する。',
      '田中: メモリ上限を8GBに変更する。',
    ]),
  );
  assert.ok(
    mem.supersededTexts.some((t) => t.includes('4GB')),
    `expected 4GB superseded: ${JSON.stringify(mem)}`,
  );
  assert.ok(
    mem.activeTexts.some((t) => t.includes('8GB')),
    `expected 8GB active: ${JSON.stringify(mem)}`,
  );

  const cache = runIntra(
    intraLines([
      '佐藤: キャッシュの最大サイズは500MBに設定する。',
      '田中: キャッシュの最大サイズを1GBに変更する。',
    ]),
  );
  assert.ok(
    cache.supersededTexts.some((t) => t.includes('500MB')),
    `expected 500MB superseded: ${JSON.stringify(cache)}`,
  );
  assert.ok(
    cache.activeTexts.some((t) => t.includes('1GB')),
    `expected 1GB active: ${JSON.stringify(cache)}`,
  );
});

test('Unit equivalence normalization: equivalent duration and byte units do not falsely supersede', () => {
  const durationCases = [
    ['タイムアウトは1000msに設定', 'タイムアウトは1秒で運用中'],
    ['タイムアウトは1sに設定', 'タイムアウトは1secで運用中'],
    ['キャッシュのTTLは60sに設定', 'キャッシュのTTLは60秒で運用中'],
    ['キャッシュのTTLは60秒に設定', 'キャッシュのTTLは1minで運用中'],
    ['キャッシュのTTLは1minに設定', 'キャッシュのTTLは1分で運用中'],
    ['実行間隔は60分に設定', '実行間隔は1hで運用中'],
    ['実行間隔は1hに設定', '実行間隔は1時間で運用中'],
  ];
  for (const [first, second] of durationCases) {
    const res = runCross(
      makeCrossEpisodes([
        { text: first, kind: 'decision' },
        { text: second, kind: 'config_change' },
      ]),
    );
    assert.equal(
      res.supersededCount,
      0,
      `expected no supersede for equivalent duration units (${first} vs ${second}): ${JSON.stringify(res)}`,
    );
  }

  const byteCases = [
    ['キャッシュの最大サイズは1024Bに設定', 'キャッシュの最大サイズは1kbで運用中'],
    ['キャッシュの最大サイズは1024kbに設定', 'キャッシュの最大サイズは1MBで運用中'],
    ['キャッシュの最大サイズは1024MBに設定', 'キャッシュの最大サイズは1gbで運用中'],
    ['キャッシュの最大サイズは1024GBに設定', 'キャッシュの最大サイズは1TBで運用中'],
  ];
  for (const [first, second] of byteCases) {
    const res = runCross(
      makeCrossEpisodes([
        { text: first, kind: 'decision' },
        { text: second, kind: 'config_change' },
      ]),
    );
    assert.equal(
      res.supersededCount,
      0,
      `expected no supersede for equivalent byte units (${first} vs ${second}): ${JSON.stringify(res)}`,
    );
  }

  // Different magnitude across units must still supersede
  const diffBytes = runCross(
    makeCrossEpisodes([
      { text: 'キャッシュの最大サイズは500MBに設定', kind: 'decision' },
      { text: 'キャッシュの最大サイズは1GBに変更', kind: 'config_change' },
    ]),
  );
  assert.equal(
    diffBytes.supersededCount,
    1,
    `expected 500MB to be superseded by 1GB: ${JSON.stringify(diffBytes)}`,
  );
  assert.ok(diffBytes.supersededTexts.some((t) => t.includes('500MB')));
  assert.ok(diffBytes.activeTexts.some((t) => t.includes('1GB')));
});

test('unapplied proposal does not supersede confirmed per-environment retention values', () => {
  const text = [
    '小林: 検証の保持期間は30日、本番は365日、開発は7日で合ってる。',
    '中村: 合ってる。保持期間を全環境で365日に統一する案があるが、まだ変更していない。',
    '小林: では現状値で手順書を作ります。',
  ].join('\n');

  const out = extractDeterministic(text, { id: 'regression-unapplied-proposal' });
  assert.equal(
    out.supersededSentences.length,
    0,
    `expected no superseded sentences for unapplied proposal: ${JSON.stringify(out.supersededSentences)}`,
  );
  assert.ok(
    out.selectedSentences.some(
      (s) => s.text === '検証の保持期間は30日、本番は365日、開発は7日で合ってる。',
    ),
    `expected confirmed retention line to remain intact and active: ${JSON.stringify(out.selectedSentences)}`,
  );
});
