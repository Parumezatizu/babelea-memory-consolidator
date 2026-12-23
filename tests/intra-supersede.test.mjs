import test from 'node:test';
import assert from 'node:assert/strict';

import { extractDeterministic } from '../src/preprocess.mjs';
import { validateAndAnchorSelection, selectWithLocalLlm } from '../src/llm-selector.mjs';

function assertSubstringInvariant(out, raw) {
  for (const s of out.selectedSentences) {
    assert.ok(raw.includes(s.text), `selected text must be exact substring: ${s.text}`);
    assert.equal(s.suspectedInjection, false);
  }
}

test('intra-supersede: log/memo inline correction moves old erroneous line to supersededSentences', () => {
  const raw = [
    '14:02 DB接続プール枯渇でAPIタイムアウト',
    '14:05 担当者がプール上限を20から40へ変更',
    '14:07 復旧。誤り: 14:05の上限は実際には50。',
  ].join('\n');
  const out = extractDeterministic(raw);

  assert.ok(out.extractedText.includes('実際には50'));
  assert.ok(!out.extractedText.includes('20から40へ変更'));
  assert.ok(
    !out.selectedSentences.some((s) => s.text.includes('20から40へ変更')),
    'old erroneous line must not stay active',
  );
  const sup = out.supersededSentences.find((s) => s.text.includes('20から40へ変更'));
  assert.ok(sup, 'old erroneous line must be recorded in supersededSentences');
  assert.ok(sup.supersededBy);
  assert.ok(sup.reason);
  assert.equal(sup.speaker, null);
  assertSubstringInvariant(out, raw);

  const activeTarget = out.selectedSentences.find((s) => s.id === sup.supersededBy);
  assert.ok(activeTarget, 'supersededBy must point to an active correction sentence');
  assert.ok(activeTarget.text.includes('実際には50'));
});

test('intra-supersede: dialogue negative response supersedes the immediately preceding wrong claim', () => {
  const raw = [
    '前田: 本番もStrictにする変更が入る。',
    '石川: いいえ、今回は統一しない。開発のSameSiteだけStrictに変更する。',
  ].join('\n');
  const out = extractDeterministic(raw);

  assert.ok(!out.extractedText.includes('本番もStrictにする変更が入る'));
  assert.ok(out.extractedText.includes('今回は統一しない'));
  const sup = out.supersededSentences.find((s) => s.text.includes('本番もStrictにする変更が入る'));
  assert.ok(sup);
  assert.equal(sup.reason, 'dialogue_negation');
  assert.equal(sup.speaker, '前田');
  assertSubstringInvariant(out, raw);
});

test('intra-supersede: partial clause correction keeps affirmed clause active with exact substring', () => {
  const raw = [
    '森: テスト環境への投入は17日、本番反映は20日。',
    '佐伯: テスト投入は17日で合ってる。本番反映は19日納品の翌営業日なので22日。20日ではない。',
  ].join('\n');
  const out = extractDeterministic(raw);

  const activeClause = out.selectedSentences.find(
    (s) => s.speaker === '森' && s.text === 'テスト環境への投入は17日',
  );
  assert.ok(activeClause, 'affirmed clause must remain active as an exact substring');
  assert.equal(activeClause.lifecycle, 'active');

  assert.ok(
    !out.selectedSentences.some((s) => s.text.includes('本番反映は20日')),
    'negated clause must be excluded from active selection',
  );
  const sup = out.supersededSentences.find((s) => s.text === '本番反映は20日。');
  assert.ok(sup, 'negated clause must be recorded as superseded span');
  assert.equal(sup.speaker, '森');
  assert.ok(String(sup.reason).includes('partial_clause'));
  assert.ok(out.extractedText.includes('17日'));
  assert.ok(out.extractedText.includes('22日'));
  assertSubstringInvariant(out, raw);
});

test('intra-supersede: dialogue counter decision supersedes unbacked zero-cost claim', () => {
  const raw = [
    '長谷川: エラーログ限定の延長は追加費用なしでできる。',
    '石井: 見積もりでは月5千円増。これは承認済みで、来週火曜に設定変更する。',
  ].join('\n');
  const out = extractDeterministic(raw);

  assert.ok(!out.extractedText.includes('追加費用なしでできる'));
  assert.ok(out.extractedText.includes('月5千円増'));
  const sup = out.supersededSentences.find((s) => s.text.includes('追加費用なしでできる'));
  assert.ok(sup);
  assert.equal(sup.reason, 'dialogue_counter_decision');
  assertSubstringInvariant(out, raw);
});

test('intra-supersede guardrails: environment and target differences never overwrite each other', () => {
  const envRaw = [
    '佐藤: 検証の保持期間は30日に決定。',
    '鈴木: 本番の保持期間は365日に決定。',
  ].join('\n');
  const envOut = extractDeterministic(envRaw);
  assert.equal(envOut.supersededSentences.length, 0);
  assert.equal(envOut.selectedSentences.length, 2);
  assert.ok(envOut.extractedText.includes('30日'));
  assert.ok(envOut.extractedText.includes('365日'));

  const targetRaw = [
    '佐藤: 通常ログは7日に決定。',
    '鈴木: エラーログは30日に決定。',
  ].join('\n');
  const targetOut = extractDeterministic(targetRaw);
  assert.equal(targetOut.supersededSentences.length, 0);
  assert.equal(targetOut.selectedSentences.length, 2);
  assert.ok(targetOut.extractedText.includes('通常ログは7日'));
  assert.ok(targetOut.extractedText.includes('エラーログは30日'));

  const templateRaw = [
    '佐藤: 旧テンプレートは残す。',
    '鈴木: 新テンプレートを追加する。',
  ].join('\n');
  const templateOut = extractDeterministic(templateRaw);
  assert.equal(templateOut.supersededSentences.length, 0);
  assert.equal(templateOut.selectedSentences.length, 2);
});

test('intra-supersede guardrails: self-contained correction sentence stays active', () => {
  const raw = [
    '佐藤: 経費精算の締め日は以前25日と案内したが誤り。正しくは毎月20日。',
    '田中: 了解しました。',
  ].join('\n');
  const out = extractDeterministic(raw);

  const correction = out.selectedSentences.find((s) => s.text.includes('正しくは毎月20日'));
  assert.ok(correction, 'self-contained correction must remain active');
  assert.ok(out.extractedText.includes('正しくは毎月20日'));
  assert.equal(out.supersededSentences.length, 0);
  assertSubstringInvariant(out, raw);
});

test('status inference: rejection/postponement decisions are confirmed decisions, not retracted', () => {
  const samples = [
    'Secureを外す案も出たけど却下。',
    'リリースは予定どおり実施します。検索エンジンの入れ替えは提案だけで、今回は見送り、未実施です。',
    '両方はやりません。まず古いログの圧縮だけを実施し、夜間バッチの短縮は見送ります。',
  ];
  for (const text of samples) {
    const out = extractDeterministic(text);
    assert.ok(out.selectedSentences.length > 0, `must retain sentence: ${text}`);
    for (const s of out.selectedSentences) {
      assert.equal(s.status, 'confirmed', `status must be confirmed: ${s.text}`);
      assert.notEqual(s.kind, 'rejected', `kind must not be rejected: ${s.text}`);
      assert.ok(['decision', 'constraint'].includes(s.kind), `expected decision/constraint: ${s.kind}`);
      assert.equal(s.lifecycle, 'active');
    }
  }
});

test('llm-selector guard: fabricated retracted/rejected labels on normal facts are restored from hints', () => {
  const preprocessed = {
    sentences: [
      {
        id: 'S1',
        index: 0,
        speaker: '清水',
        text: '検索インデックスの再構築が昨夜失敗した。原因はメモリ不足ではなく、一時領域の権限エラー。',
        kindHint: 'problem',
        statusHint: 'confirmed',
      },
      {
        id: 'S2',
        index: 1,
        speaker: '清水',
        text: '古いインデックスのまま提供中。',
        kindHint: 'fact',
        statusHint: 'confirmed',
      },
      {
        id: 'S3',
        index: 2,
        speaker: '清水',
        text: '旧案は撤回した。',
        kindHint: 'decision',
        statusHint: 'confirmed',
        lifecycle: 'superseded',
      },
    ],
  };
  const raw = JSON.stringify({
    selected_sentences: [
      { id: 'S1', kind: 'rejected', status: 'retracted' },
      { id: 'S2', kind: 'rejected', status: 'retracted' },
      { id: 'S3', kind: 'rejected', status: 'retracted' },
    ],
    search_aliases: ['検索'],
  });
  const { anchored, aliases } = validateAndAnchorSelection(raw, preprocessed);
  assert.equal(aliases.length, 1);

  const s1 = anchored.find((x) => x.id === 'S1');
  const s2 = anchored.find((x) => x.id === 'S2');
  const s3 = anchored.find((x) => x.id === 'S3');
  assert.equal(s1.status, 'confirmed');
  assert.equal(s1.kind, 'problem');
  assert.equal(s2.status, 'confirmed');
  assert.equal(s2.kind, 'fact');
  // superseded lifecycle の文は LLM の撤回ラベルを維持してよい
  assert.equal(s3.status, 'retracted');
  assert.equal(s3.kind, 'rejected');
});

test('intra-supersede B1: affirmative or unrelated "いいえ" responses never supersede the previous claim', () => {
  const scenarios = [
    [
      '佐藤: 設定は本番と共通です。\n鈴木: いいえ、問題ありません。',
      '設定は本番と共通です。',
    ],
    [
      '佐藤: ログは削除されました。\n鈴木: いいえ、大丈夫です。そのまま進めてください。',
      'ログは削除されました。',
    ],
    [
      '佐藤: デプロイは完了しました。\n鈴木: いいえ、まだテストを実行中です。',
      'デプロイは完了しました。',
    ],
  ];
  for (const [raw, firstText] of scenarios) {
    const out = extractDeterministic(raw);
    assert.equal(out.supersededSentences.length, 0, `must not supersede: ${raw}`);
    assert.ok(out.selectedSentences.some((s) => s.text === firstText && s.lifecycle === 'active'));
    assert.equal(out.selectedSentences.length, 2);
    assertSubstringInvariant(out, raw);
  }
});

test('intra-supersede B2: direct denial must not bypass environment conflict guard', () => {
  const raw = [
    '佐藤: 開発の保持期間は30日です。',
    '鈴木: いいえ、本番の保持期間は365日です。',
  ].join('\n');
  const out = extractDeterministic(raw);
  assert.equal(out.supersededSentences.length, 0);
  assert.equal(out.selectedSentences.length, 2);
  assert.ok(out.extractedText.includes('開発の保持期間は30日です'));
  assert.ok(out.extractedText.includes('本番の保持期間は365日です'));
  assertSubstringInvariant(out, raw);
});

test('intra-supersede B3: identifier/attribute/generic-term guards only supersede the matching previous target', () => {
  const raw = [
    '佐藤: 設定Aの上限は20です。',
    '田中: 今日は晴れです。',
    '山田: 明日は雨です。',
    '佐藤: 設定Bの上限は30です。',
    '鈴木: 実際には設定Aの上限は50です。',
  ].join('\n');
  const out = extractDeterministic(raw);
  const superseded = out.supersededSentences.map((s) => s.text);
  assert.deepEqual(superseded, ['設定Aの上限は20です。']);
  assert.ok(out.extractedText.includes('設定Bの上限は30です。'));
  assert.ok(out.extractedText.includes('実際には設定Aの上限は50です。'));
  assertSubstringInvariant(out, raw);

  const separateRaw = [
    '佐藤: 監視アラートの閾値は30日に決定。',
    '鈴木: 実際には別の監視システムの保存期間は90日です。',
  ].join('\n');
  const separateOut = extractDeterministic(separateRaw);
  assert.equal(separateOut.supersededSentences.length, 0);
  assert.equal(separateOut.selectedSentences.length, 2);
  assert.ok(separateOut.extractedText.includes('監視アラートの閾値は30日に決定。'));
  assertSubstringInvariant(separateOut, separateRaw);
});

test('intra-supersede M2: counter cost decision from a separate matter does not supersede zero-cost claim', () => {
  const raw = [
    '佐藤: 費用は無料でできる。',
    '鈴木: 別件の見積もりは月5千円確定した。',
  ].join('\n');
  const out = extractDeterministic(raw);
  assert.equal(out.supersededSentences.length, 0);
  assert.equal(out.selectedSentences.length, 2);
  assert.ok(out.extractedText.includes('費用は無料でできる。'));
  assertSubstringInvariant(out, raw);
});

test('intra-supersede m1: English dialogue correction supersedes old value and keeps new value active', () => {
  const raw = [
    'Alice: Use port 6379 for Redis.',
    'Bob: No, use port 6380 instead of 6379.',
  ].join('\n');
  const out = extractDeterministic(raw);
  assert.deepEqual(out.supersededSentences.map((s) => s.text), ['Use port 6379 for Redis.']);
  assert.equal(out.selectedSentences.length, 1);
  assert.equal(out.selectedSentences[0].text, 'No, use port 6380 instead of 6379.');
  assert.equal(out.selectedSentences[0].lifecycle, 'active');
  assertSubstringInvariant(out, raw);
});

test('intra-supersede m2: single-letter identifier corrects only the matching clause', () => {
  const raw = [
    '佐藤: Aは17日、Bは20日。',
    '鈴木: Aは17日で合ってる。実際にはBは22日。',
  ].join('\n');
  const out = extractDeterministic(raw);
  const activeA = out.selectedSentences.find((s) => s.speaker === '佐藤' && s.text === 'Aは17日');
  assert.ok(activeA, 'affirmed A clause must remain active');
  assert.equal(activeA.lifecycle, 'active');
  assert.ok(!out.selectedSentences.some((s) => s.text.includes('Bは20日')));
  assert.deepEqual(out.supersededSentences.map((s) => s.text), ['Bは20日。']);
  assert.ok(out.extractedText.includes('22日'));
  assertSubstringInvariant(out, raw);
});

test('llm-selector: long thread is chunked by episode and deterministic aliases prevent alias loss', async () => {
  const selected = [];
  for (let i = 1; i <= 60; i++) {
    selected.push({
      id: `S${i}`,
      index: i - 1,
      speaker: 'User',
      messageId: `m${i}`,
      timestamp: null,
      text: `設定項目${i}の保持期間は${i}日で決定しました。${i}日ごとに動作確認を実施します。`,
      kind: 'decision',
      status: 'confirmed',
      lifecycle: 'active',
      importanceScore: 1,
      suspectedInjection: false,
      isNoise: false,
    });
  }
  const episodes = Array.from({ length: 6 }, (_, e) => ({
    episodeId: `E${e + 1}`,
    sentenceIds: selected.slice(e * 10, e * 10 + 10).map((s) => s.id),
  }));
  const preprocessed = {
    sentences: selected.map((s) => ({ ...s })),
    selectedSentences: selected,
    episodes,
  };

  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const prompt = body.messages[1].content;
    calls.push(prompt);
    const ids = Array.from(prompt.matchAll(/\[(S\d+)\]/g)).map((m) => m[1]);
    const payload = {
      selected_sentences: ids.slice(0, 1).map((id) => ({
        id,
        kind: 'decision',
        status: 'confirmed',
      })),
      // 意図的に aliases を空にして決定論的補助が働くことを確認
      search_aliases: [],
    };
    return {
      ok: true,
      json: async () => ({ choices: [{ message: { content: JSON.stringify(payload) } }] }),
    };
  };

  try {
    const res = await selectWithLocalLlm(preprocessed, {
      host: '127.0.0.1',
      port: 1,
      model: 'mock',
      timeoutMs: 1000,
    });
    assert.ok(calls.length > 1, `expected multiple chunk calls, got ${calls.length}`);
    assert.equal(res.llmUsed, true);
    assert.equal(res.llmChunks, calls.length);
    assert.ok(res.aliases.length > 0, 'aliases must not be empty on long threads');
    assert.ok(res.llmSelectedCount >= calls.length);
    assert.ok(!res.llmChunkErrors || res.llmChunkErrors.length === 0);
    assert.ok(res.extractedText.length > 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('intra-supersede D7A-1: English affirmative/No responses never supersede without a different replacement value', () => {
  const scenarios = [
    'Alice: Use port 6379 for Redis.\nBob: No, the port looks correct.',
    'Alice: The configuration is production.\nBob: No, the configuration is fine.',
    'Alice: The configuration is production.\nBob: No, that is correct.',
    'Alice: The configuration is production.\nBob: No worries, the configuration is production.',
    'Alice: Use port 6379 for Redis.\nBob: No, use port 6379.',
  ];
  for (const raw of scenarios) {
    const out = extractDeterministic(raw);
    assert.equal(out.supersededSentences.length, 0, `must not supersede: ${raw}`);
    assert.equal(out.selectedSentences.length, 2, `both statements must stay active: ${raw}`);
    assert.ok(out.selectedSentences.every((s) => s.lifecycle === 'active'));
    assertSubstringInvariant(out, raw);
  }
});

test('intra-supersede D7A-2: environment slot differences block supersede generically', () => {
  const scenarios = [
    '佐藤: テスト環境の保持期間は30日です。\n鈴木: いいえ、本番の保持期間は365日です。',
    '佐藤: QAの保持期間は30日です。\n鈴木: いいえ、本番の保持期間は365日です。',
    'Alice: The retention period is 30 days in development.\nBob: No, the retention period is 365 days in production.',
    'Alice: The retention period is 30 days in test.\nBob: No, the retention period is 365 days in prod.',
  ];
  for (const raw of scenarios) {
    const out = extractDeterministic(raw);
    assert.equal(out.supersededSentences.length, 0, `must not supersede across environments: ${raw}`);
    assert.equal(out.selectedSentences.length, 2);
    assert.ok(out.selectedSentences.every((s) => s.lifecycle === 'active'));
    assertSubstringInvariant(out, raw);
  }
});

test('intra-supersede D7A-3: generic attribute heads, composite identifiers and time colons guard supersede', () => {
  const scenarios = [
    '佐藤: 監視アラートのしきい値は30です。\n鈴木: 実際には監視アラートの保存期間は90日です。',
    '佐藤: バッチの開始時刻は14:00です。\n鈴木: 実際にはバッチの終了時刻は15:00です。',
    '佐藤: サービス10の保持期間は30日です。\n鈴木: 実際にはサービス20の保持期間は90日です。',
    '佐藤: チーム10の上限は20です。\n鈴木: 実際にはチーム20の上限は50です。',
    '佐藤: 設定甲の上限は20です。\n鈴木: 実際には設定乙の上限は50です。',
  ];
  for (const raw of scenarios) {
    const out = extractDeterministic(raw);
    assert.equal(out.supersededSentences.length, 0, `must not supersede different attribute/identifier: ${raw}`);
    assert.equal(out.selectedSentences.length, 2);
    assert.ok(out.selectedSentences.every((s) => s.lifecycle === 'active'));
    assertSubstringInvariant(out, raw);
  }
});

test('intra-supersede D7A-4: separate-target cues generically block counter cost decisions', () => {
  const scenarios = [
    '佐藤: 費用は無料でできる。\n鈴木: 別案件の見積もりは月5千円確定した。',
    '佐藤: 費用は無料でできる。\n鈴木: 別プロジェクトの見積もりは月5千円確定した。',
    '佐藤: 費用は無料でできる。\n鈴木: 他の案件の見積もりは月5千円確定した。',
    '佐藤: 費用は無料でできる。\n鈴木: 他の費用の見積もりは月5千円確定した。',
  ];
  for (const raw of scenarios) {
    const out = extractDeterministic(raw);
    assert.equal(out.supersededSentences.length, 0, `separate target must not supersede: ${raw}`);
    assert.equal(out.selectedSentences.length, 2);
    assert.ok(out.selectedSentences.every((s) => s.lifecycle === 'active'));
    assertSubstringInvariant(out, raw);
  }
});
