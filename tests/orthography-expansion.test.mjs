import test from 'node:test';
import assert from 'node:assert/strict';

import {
  extractLexicalAliasPairs,
  expandQueryTerms,
  formatAliasPairsForBfacts,
  THESAURUS_TERM_COUNT,
} from '../src/lexical-expander.mjs';

test('orthography: JIS katakana trailing long-vowel bidirectional expansion', () => {
  const cases = [
    ['サーバー', 'サーバ'],
    ['ユーザー', 'ユーザ'],
    ['コンテナー', 'コンテナ'],
    ['ブラウザー', 'ブラウザ'],
    ['プロバイダー', 'プロバイダ'],
    ['パラメーター', 'パラメータ'],
    ['ディレクトリー', 'ディレクトリ'],
    ['メモリー', 'メモリ'],
    ['カテゴリー', 'カテゴリ'],
    ['セキュリティー', 'セキュリティ'],
    ['クエリー', 'クエリ'],
    ['エントリー', 'エントリ'],
    ['ライブラリー', 'ライブラリ'],
    ['バイナリー', 'バイナリ'],
    ['リポジトリー', 'リポジトリ'],
    ['バッファー', 'バッファ'],
  ];

  for (const [withChoon, withoutChoon] of cases) {
    const pairsFromLong = extractLexicalAliasPairs(`${withChoon}の設定`, { maxPairs: 32 });
    assert.ok(
      pairsFromLong.some((p) => p.surface === withChoon && p.alias === withoutChoon),
      `Expected ${withChoon} -> ${withoutChoon}, got ${JSON.stringify(pairsFromLong)}`,
    );

    const pairsFromShort = extractLexicalAliasPairs(`${withoutChoon}の設定`, { maxPairs: 32 });
    assert.ok(
      pairsFromShort.some((p) => p.surface === withoutChoon && p.alias === withChoon),
      `Expected ${withoutChoon} -> ${withChoon}, got ${JSON.stringify(pairsFromShort)}`,
    );
  }
});

test('orthography: short and non-applicable katakana words are NOT corrupted', () => {
  const protectedWords = [
    'キー',
    'ツリー',
    'エラー',
    'コピー',
    'ミラー',
    'カバー',
    'テスト',
    'テキスト',
    'システム',
    'プロセス',
    'スレッド',
    'モジュール',
    'メッセージ',
    'パッケージ',
    'コンポーネント',
    'スキーマ',
    'テーマ',
    'デプロイ',
    'リトライ',
  ];

  for (const word of protectedWords) {
    const pairs = extractLexicalAliasPairs(`${word}`, { maxPairs: 32 });
    const badChoon = pairs.filter((p) => {
      if (p.surface !== word) return false;
      return p.alias === `${word}ー` || (word.endsWith('ー') && p.alias === word.slice(0, -1));
    });
    assert.deepEqual(badChoon, [], `Must not alter long vowel of ${word}: ${JSON.stringify(badChoon)}`);
  }

  // Compound katakana ending with エラー must not strip エラー to エラ
  const compoundPairs = extractLexicalAliasPairs('サーバーエラー', { maxPairs: 32 });
  assert.ok(
    !compoundPairs.some((p) => p.alias === 'サーバーエラ'),
    `Must not strip エラー in サーバーエラー: ${JSON.stringify(compoundPairs)}`,
  );
});

test('orthography: middle-dot compound katakana normalization and E2E linking', () => {
  const e2eTerms = expandQueryTerms('エンド・ツー・エンドテスト', { maxExtra: 6 });
  assert.ok(
    e2eTerms.includes('エンドツーエンド'),
    `Expected エンドツーエンド in ${JSON.stringify(e2eTerms)}`,
  );
  assert.ok(
    e2eTerms.includes('E2E'),
    `Expected E2E in ${JSON.stringify(e2eTerms)}`,
  );

  const e2eFromEn = expandQueryTerms('E2E', { maxExtra: 6 });
  assert.ok(
    e2eFromEn.includes('エンドツーエンド'),
    `Expected エンドツーエンド from E2E in ${JSON.stringify(e2eFromEn)}`,
  );

  const backupDot = extractLexicalAliasPairs('バック・アップ手順', { maxPairs: 16 });
  assert.ok(
    backupDot.some((p) => p.surface === 'バック・アップ' && p.alias === 'バックアップ'),
    `Expected バック・アップ -> バックアップ in ${JSON.stringify(backupDot)}`,
  );
});

test('orthography: kanji/kana/okurigana bidirectional groups', () => {
  const okuriganaCases = [
    ['しきい値', '閾値'],
    ['しきい値', 'threshold'],
    ['切替', '切り替え'],
    ['切り替え', '切り換え'],
    ['切換え', '切替'],
    ['引継ぎ', '引き継ぎ'],
    ['引き継ぎ', '引継'],
    ['紐付け', '紐づけ'],
    ['紐づけ', 'ひも付け'],
    ['見積り', '見積もり'],
    ['見積もり', '見積'],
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

  for (const [src, target] of okuriganaCases) {
    const pairs = extractLexicalAliasPairs(src, { maxPairs: 16 });
    assert.ok(
      pairs.some((p) => p.alias.toLowerCase() === target.toLowerCase()),
      `Expected ${src} -> ${target}, got ${JSON.stringify(pairs)}`,
    );
  }
});

test('orthography: expanded practical engineering synonyms (JA <-> EN)', () => {
  assert.ok(THESAURUS_TERM_COUNT >= 180, `Expected expanded dictionary >= 180 terms, got ${THESAURUS_TERM_COUNT}`);

  const synonymCases = [
    ['冪等', 'idempotent'],
    ['疎通', 'healthcheck'],
    ['疎通', 'ping'],
    ['常駐', 'daemon'],
    ['常駐', 'systemd'],
    ['失効', 'supersede'],
    ['失効', 'revoke'],
    ['失効', 'expire'],
    ['退避', 'evict'],
    ['退避', 'backup'],
    ['輻輳', 'congestion'],
    ['詰まり', 'bottleneck'],
    ['文字化け', 'encoding'],
    ['文字化け', 'mojibake'],
    ['排他制御', 'lock'],
    ['排他制御', 'mutex'],
    ['死活監視', 'healthcheck'],
    ['死活監視', 'heartbeat'],
    ['環境変数', 'env'],
  ];

  for (const [src, target] of synonymCases) {
    const pairs = extractLexicalAliasPairs(src, { maxPairs: 24 });
    assert.ok(
      pairs.some((p) => p.alias.toLowerCase() === target.toLowerCase()),
      `Expected ${src} -> ${target}, got ${JSON.stringify(pairs)}`,
    );
  }
});

test('orthography: anti-false-positive guards (RAM vs VRAM, maxExtra, bfacts escaping)', () => {
  const vramPairs = extractLexicalAliasPairs('VRAM 16GB', { maxPairs: 32 });
  assert.ok(!vramPairs.some((p) => p.surface.toUpperCase() === 'RAM'), 'VRAM must not trigger RAM');

  const capped = expandQueryTerms('サーバー 切替 引継ぎ 紐付け', { maxExtra: 2 });
  assert.equal(capped.length, 6, `4 originals + maxExtra(2) = 6, got ${JSON.stringify(capped)}`);

  const escaped = formatAliasPairsForBfacts([
    { surface: 'エンド・ツー・エンド\t', alias: 'E2E::test||v1\n' },
  ]);
  assert.equal(escaped, 'エンド・ツー・エンド::E2E test v1');
});