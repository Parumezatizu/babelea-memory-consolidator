import test from 'node:test';
import assert from 'node:assert/strict';

import {
  extractLexicalAliasPairs,
  expandQueryTerms,
  formatAliasPairsForBfacts,
  THESAURUS_TERM_COUNT,
} from '../src/lexical-expander.mjs';

import {
  extractClaimSlot,
  resolveCrossThreadSupersedes,
} from '../src/supersede-resolver.mjs';

test('lexical-expander: dictionary has 150+ terms and OOM yields メモリ不足', () => {
  assert.ok(THESAURUS_TERM_COUNT >= 150, `Expected >= 150 terms, got ${THESAURUS_TERM_COUNT}`);

  const pairs = extractLexicalAliasPairs('Worker crashed with OOM during batch import');
  assert.ok(
    pairs.some((p) => p.surface.toLowerCase() === 'oom' && p.alias === 'メモリ不足'),
    `Expected OOM -> メモリ不足 in ${JSON.stringify(pairs)}`,
  );
});

test('lexical-expander: RAM matches メモリ but VRAM does not falsely trigger RAM', () => {
  const ramPairs = extractLexicalAliasPairs('System RAM usage spiked to 95%');
  assert.ok(
    ramPairs.some((p) => p.surface.toUpperCase() === 'RAM' && p.alias === 'メモリ'),
    `Expected RAM -> メモリ in ${JSON.stringify(ramPairs)}`,
  );

  const vramPairs = extractLexicalAliasPairs('Model requires 16GB VRAM on RX 9060 XT');
  assert.ok(
    !vramPairs.some((p) => p.surface.toUpperCase() === 'RAM'),
    `VRAM must not trigger RAM alias: ${JSON.stringify(vramPairs)}`,
  );
  assert.ok(
    vramPairs.some((p) => p.surface.toUpperCase() === 'VRAM' && p.alias === 'ビデオメモリ'),
    `Expected VRAM -> ビデオメモリ in ${JSON.stringify(vramPairs)}`,
  );
});

test('lexical-expander: decomposes camelCase, PascalCase, snake_case, and kebab-case/dotted identifiers', () => {
  const text = 'Call runSleepConsolidation and inspect t3-history.sqlite and max_retry_count.';
  const pairs = extractLexicalAliasPairs(text);

  assert.ok(
    pairs.some((p) => p.surface === 'runSleepConsolidation' && p.alias === 'sleep consolidation'),
    `Expected runSleepConsolidation -> sleep consolidation in ${JSON.stringify(pairs)}`,
  );
  assert.ok(
    pairs.some((p) => p.surface === 't3-history.sqlite' && p.alias === 't3 history sqlite'),
    `Expected t3-history.sqlite -> t3 history sqlite in ${JSON.stringify(pairs)}`,
  );
  assert.ok(
    pairs.some((p) => p.surface === 'max_retry_count' && p.alias === 'max retry count'),
    `Expected max_retry_count -> max retry count in ${JSON.stringify(pairs)}`,
  );
});

test('lexical-expander: formatAliasPairsForBfacts escapes forbidden delimiters', () => {
  const formatted = formatAliasPairsForBfacts([
    { surface: 'OOM\t', alias: 'メモリ::不足' },
    { surface: '502\n', alias: '接続||エラー' },
    { surface: 'OOM', alias: 'メモリ 不足' },
  ]);
  assert.equal(formatted, 'OOM::メモリ 不足||502::接続 エラー');
  assert.ok(!formatted.includes('\t'));
  assert.ok(!formatted.includes('\n'));
});

test('lexical-expander: expandQueryTerms keeps originals and respects maxExtra', () => {
  const expanded = expandQueryTerms('OOM timeout deploy', { maxExtra: 2 });
  assert.ok(expanded.includes('OOM'));
  assert.ok(expanded.includes('timeout'));
  assert.ok(expanded.includes('deploy'));
  assert.equal(expanded.length, 5);
});

test('supersede-resolver: explicit change supersedes old confirmed decision across threads', () => {
  const input = [
    {
      id: 'thread-1',
      projectId: 'babelea',
      date: '2026-12-20',
      selectedSentences: [
        {
          id: 'S1',
          text: 'APIタイムアウトを30秒に決定',
          kind: 'decision',
          status: 'confirmed',
        },
      ],
    },
    {
      id: 'thread-2',
      projectId: 'babelea',
      date: '2026-12-21',
      selectedSentences: [
        {
          id: 'S1',
          text: 'APIタイムアウトを30秒から60秒へ変更',
          kind: 'config_change',
          status: 'confirmed',
        },
      ],
    },
  ];

  const result = resolveCrossThreadSupersedes(input);
  const oldSentence = result.episodes[0].selectedSentences[0];
  const newSentence = result.episodes[1].selectedSentences[0];

  assert.equal(oldSentence.lifecycle, 'superseded');
  assert.equal(oldSentence.supersededBy, 'thread-2:S1');
  assert.equal(newSentence.lifecycle, 'active');
  assert.deepEqual(newSentence.supersedes, ['thread-1:S1']);
  assert.equal(result.supersededCount, 1);
  assert.equal(result.activeSlotsCount, 1);
  assert.equal(result.slotLedger['babelea::global::timeout'].activeValue, '60秒');

  assert.equal(input[0].selectedSentences[0].lifecycle, undefined);
});

test('supersede-resolver: prod and dev environments do NOT overwrite each other (0% false positive)', () => {
  const input = [
    {
      id: 'thread-1',
      projectId: 'api',
      date: '2026-12-20',
      selectedSentences: [
        {
          id: 'S1',
          text: '本番はポート8080に決定',
          kind: 'decision',
          status: 'confirmed',
        },
      ],
    },
    {
      id: 'thread-2',
      projectId: 'api',
      date: '2026-12-21',
      selectedSentences: [
        {
          id: 'S1',
          text: '開発はポート3000に決定',
          kind: 'decision',
          status: 'confirmed',
        },
      ],
    },
  ];

  const result = resolveCrossThreadSupersedes(input);
  assert.equal(result.episodes[0].selectedSentences[0].lifecycle, 'active');
  assert.equal(result.episodes[1].selectedSentences[0].lifecycle, 'active');
  assert.equal(result.supersededCount, 0);
  assert.equal(result.activeSlotsCount, 2);
});

test('supersede-resolver: pending, questions, and additive changes never supersede active claims', () => {
  const pendingSlot = extractClaimSlot(
    { text: 'タイムアウト60秒にする案を検討中', kind: 'decision', status: 'pending' },
    { projectId: 'api' },
  );
  assert.equal(pendingSlot, null);

  const questionSlot = extractClaimSlot(
    { text: 'タイムアウトを60秒に変更しますか？', kind: 'config_change', status: 'confirmed' },
    { projectId: 'api' },
  );
  assert.equal(questionSlot, null);

  const input = [
    {
      id: 'thread-1',
      projectId: 'api',
      date: '2026-12-20',
      selectedSentences: [
        {
          id: 'S1',
          text: 'APIタイムアウトを30秒に決定',
          kind: 'decision',
          status: 'confirmed',
        },
      ],
    },
    {
      id: 'thread-2',
      projectId: 'api',
      date: '2026-12-21',
      selectedSentences: [
        {
          id: 'S1',
          text: 'タイムアウト60秒にする案を検討中',
          kind: 'decision',
          status: 'pending',
        },
        {
          id: 'S2',
          text: '60秒も併用・追加するタイムアウト設定',
          kind: 'config_change',
          status: 'confirmed',
        },
      ],
    },
  ];

  const result = resolveCrossThreadSupersedes(input);
  assert.equal(result.episodes[0].selectedSentences[0].lifecycle, 'active');
  assert.equal(result.episodes[1].selectedSentences[1].lifecycle, 'active');
  assert.equal(result.supersededCount, 0);
});
