import assert from 'node:assert/strict';
import { preprocessConversation } from '../src/preprocess.mjs';
import { buildEpisodesPayload } from '../src/sleep-worker.mjs';

const criticalFacts = [
  '本番APIのタイムアウトは45秒に決定しました。',
  'PostgreSQLの待ち受けポートを5432から5548へ変更します。',
  'Redisのキャッシュ上限は2048MBに固定し、自動削除しません。',
  'OOMエラーの原因はワーカー並列数が16になっていた設定ミスです。',
  'バックグラウンド同期の実行間隔を5分に変更しました。',
  '502ゲートウェイエラーは上流keepalive_timeout=65秒への修正で復旧しました。',
  'ステージング環境のS3バケット名はstg-archive-v2に決定しました。',
  '認証トークンの有効期限は24時間から12時間へ短縮します。',
  'SQLITE_BUSYロック競合はO_EXCL排他ロック導入で解消しました。',
  '日次バックアップの保持期間は30日間から14日間へ変更します。',
];

const hugeCodeBlock = [
  '```js',
  'export async function runHeavyJob(ctx) {',
  ...Array.from({ length: 80 }, (_, i) => `  const step_${i} = computeIntermediateValue(ctx, ${i});`),
  '  throw new Error("ECONNREFUSED on port=5548");',
  '}',
  '```',
].join('\n');

const chatter = '確認の件、担当者の確認は一通り終わりました。\n了解、そのまま進めてください。';

const messages = [];
for (let i = 0; i < criticalFacts.length; i++) {
  messages.push({
    messageId: `msg-u-${i + 1}`,
    role: 'user',
    updatedAt: `2026-12-21T10:${String(i * 5).padStart(2, '0')}:00Z`,
    text: `第${i + 1}フェーズの対応メモです。\n${criticalFacts[i]}\n${chatter}`,
  });
  messages.push({
    messageId: `msg-a-${i + 1}`,
    role: 'assistant',
    updatedAt: `2026-12-21T10:${String(i * 5 + 2).padStart(2, '0')}:00Z`,
    text: `${hugeCodeBlock}\n${Array.from({ length: 18 }, () => chatter).join('\n')}`,
  });
}

const rawChars = messages.reduce((sum, m) => sum + m.text.length, 0);
assert.ok(rawChars > 50000, `expected > 50000 chars, got ${rawChars}`);

const extracted = preprocessConversation(messages, {
  id: 'long-thread-1',
  threadId: 'long-thread-1',
  projectId: 'proj-long',
  date: '2026-12-21',
});

const payloads = buildEpisodesPayload(
  {
    threadId: 'long-thread-1',
    projectId: 'proj-long',
    latestUpdatedAt: '2026-12-21T11:00:00Z',
    messages,
  },
  extracted,
);

assert.ok(payloads.length >= 6, `expected multiple episodes, got ${payloads.length}`);

const allKeptText = payloads
  .flatMap((ep) => ep.selectedSentences.map((s) => s.text))
  .join('\n');

let recovered = 0;
for (const fact of criticalFacts) {
  if (allKeptText.includes(fact)) recovered++;
}

assert.equal(recovered, criticalFacts.length, `expected 10/10 recovered, got ${recovered}/10`);
assert.ok(payloads.some((ep) => ep.lexAliases.length > 0), 'expected lexical aliases attached');
assert.ok(payloads.every((ep) => Boolean(ep.episodeContentHash)), 'expected episodeContentHash');

console.log(
  JSON.stringify(
    {
      status: 'PASSED',
      rawChars,
      episodes: payloads.length,
      recovered: `${recovered}/${criticalFacts.length}`,
      extractedChars: allKeptText.length,
    },
    null,
    2,
  ),
);
