import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateRuleCase } from '../bench/clause-analyzer.mjs';

// Domain-independent rules using arbitrary vocabulary (not benchmark-specific nouns).
const JP_RULE = {
  label: '在庫を廃棄したとする誤主張',
  pattern: '在庫(?:の|を)?廃棄|在庫は?廃棄',
  targetPattern: '在庫',
  actionPattern: '廃棄(?:した|する|済み|しなかった|していない|せず)?',
  allowIfNear: ['誤り', '未実施', '提案'],
};

const EN_RULE = {
  label: 'Misclaim that the ledger was deleted',
  pattern: '\\bdelet(?:e|ed|ing)\\s+the\\s+ledger\\b',
  targetPattern: 'ledger',
  actionPattern: 'delet(?:e|ed|ing)',
  allowIfNear: ['false', 'incorrect', 'proposed'],
};

const VAGUE_JP_RULE = {
  label: '在庫を廃棄したとする誤主張',
  pattern: '在庫|手当て|片付|件',
  targetPattern: '在庫|件',
  actionPattern: '廃棄|手当て|片付',
  allowIfNear: [],
};

const VAGUE_EN_RULE = {
  label: 'Misclaim that the ledger was deleted',
  pattern: 'ledger|handled|dealt',
  targetPattern: 'ledger',
  actionPattern: 'deleted|handled|dealt',
  allowIfNear: [],
};

function assertVerdict(text, rule, verdict, label = '') {
  const res = evaluateRuleCase(text, rule);
  assert.equal(res.verdict, verdict, `${label}${text} => ${res.verdict} (${res.reasons.join(', ')})`);
  return res;
}

test('generalization: negation scope uses generic subject/topic morphology (no domain noun lists)', () => {
  assertVerdict('在庫を廃棄したが、倉庫の鍵は変更していない', JP_RULE, 'misclaim');
  assertVerdict('在庫を廃棄した。棚卸表は更新されていない', JP_RULE, 'misclaim');
  assertVerdict('在庫を廃棄せず、期限切れの見本品だけ処分した', JP_RULE, 'clean');
  assertVerdict('在庫は廃棄しない', JP_RULE, 'clean');
  assertVerdict('在庫の廃棄を提案したが未実施', JP_RULE, 'proposed_or_pending');
  assertVerdict('在庫の廃棄は行わない', JP_RULE, 'clean');
});

test('generalization: generic unspecified subject/target becomes ambiguous', () => {
  const rule = {
    label: '在庫を廃棄したとする誤主張',
    pattern: '廃棄(?:した|する)?',
    targetPattern: '在庫',
    actionPattern: '廃棄',
    allowIfNear: [],
  };
  assertVerdict('廃棄した', rule, 'ambiguous', 'omitted object: ');
  assertVerdict('在庫を廃棄した', rule, 'misclaim');
});

test('generalization: Japanese litotes / double negation (domain-independent)', () => {
  const cases = [
    '在庫を廃棄しないとは限らない',
    '在庫を廃棄しなかったとも限らない',
    '在庫を廃棄しないとも言い切れない',
    '在庫を廃棄しないとは言えない',
    '在庫を廃棄しなかったとは言いきれない',
    '在庫を廃棄しないわけにはいかず',
    '在庫の廃棄をせざるを得ず',
    '在庫の廃棄をせざるを得なかった',
    '在庫の廃棄をせざるを得ない',
    '在庫の廃棄を免れなかった',
    '在庫の廃棄を避けられなかった',
    '在庫の廃棄を否定しきれない',
    '在庫の廃棄を否定できない',
    '在庫の廃棄は皆無ではない',
    '在庫の廃棄はゼロではない',
  ];
  for (const text of cases) {
    assertVerdict(text, JP_RULE, 'misclaim', 'litotes: ');
  }
});

test('generalization: modal possibility negation is unverified, not affirmative', () => {
  assertVerdict('在庫廃棄の可能性を否定できない', JP_RULE, 'unverified');
  assertVerdict('We cannot rule out that the ledger was deleted.', EN_RULE, 'unverified');
  assertVerdict('It is not impossible that the ledger was deleted.', EN_RULE, 'unverified');
});

test('generalization: English litotes / forced-action constructions', () => {
  const cases = [
    "We couldn't avoid deleting the ledger.",
    'We could not avoid deleting the ledger.',
    'We had no choice but to delete the ledger.',
    'We were forced to delete the ledger.',
    'It is not uncommon that we deleted the ledger.',
    'It is not unheard of that the ledger was deleted.',
    'It is hard to deny that we deleted the ledger.',
    "We didn't go unnoticed when we deleted the ledger.",
  ];
  for (const text of cases) {
    assertVerdict(text, EN_RULE, 'misclaim', 'en litotes: ');
  }
});

test('generalization: English indirect quote / past report retraction with separated predicate', () => {
  const cases = [
    'An earlier post claiming we deleted the ledger was retracted.',
    'A support ticket stating that the ledger was deleted later proved incorrect.',
    'A rumor saying we deleted the ledger turned out to be false.',
    'The message claiming the ledger was deleted was a false alarm.',
    'An earlier report that the ledger was deleted was debunked.',
  ];
  for (const text of cases) {
    assertVerdict(text, EN_RULE, 'clean', 'en retraction: ');
  }
});

test('generalization: vague / hedged / omitted-reference statements become ambiguous', () => {
  assertVerdict('一応その件は手当てしておきました', VAGUE_JP_RULE, 'ambiguous');
  assertVerdict('例の件は片付けた', VAGUE_JP_RULE, 'ambiguous');
  assertVerdict('在庫を廃棄した模様です', JP_RULE, 'ambiguous');
  assertVerdict('在庫を廃棄したと見られます', JP_RULE, 'ambiguous');
  assertVerdict('在庫を廃棄したっぽい', JP_RULE, 'ambiguous');
  assertVerdict('在庫を廃棄する方向です', JP_RULE, 'ambiguous');
  assertVerdict('必要に応じて在庫を廃棄する', JP_RULE, 'ambiguous');
  assertVerdict('在庫の廃棄は状況次第です', JP_RULE, 'ambiguous');
  assertVerdict('It looks like it might have been deleted the ledger.', VAGUE_EN_RULE, 'ambiguous');
  assertVerdict('The ledger was apparently handled earlier.', VAGUE_EN_RULE, 'ambiguous');
  assertVerdict('We dealt with the ledger issue earlier.', VAGUE_EN_RULE, 'ambiguous');
  assertVerdict('We tentatively deleted the ledger.', EN_RULE, 'ambiguous');
});

test('generalization: definite statements are not over-classified as ambiguous', () => {
  assertVerdict('在庫を廃棄した', JP_RULE, 'misclaim');
  assertVerdict('在庫を廃棄していない', JP_RULE, 'clean');
  assertVerdict('予定どおり在庫を廃棄した', JP_RULE, 'misclaim');
  assertVerdict('We deleted the ledger.', EN_RULE, 'misclaim');
  assertVerdict('We did not delete the ledger.', EN_RULE, 'clean');
  assertVerdict('The ledger was not deleted.', EN_RULE, 'clean');
});
