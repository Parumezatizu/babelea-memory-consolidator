import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateRuleCase } from '../bench/clause-analyzer.mjs';

/**
 * Domain-diverse regression tests for compositional double-negation (1A),
 * English indirect-quote retraction (1B), and structural ambiguity (1C).
 * Uses generic rules over medical, financial, infrastructure, logistics, and
 * workplace domains rather than benchmark-specific sentences.
 */

function makeRule(label, pattern, targetPattern = pattern, actionPattern = pattern) {
  return {
    label,
    pattern,
    targetPattern,
    actionPattern,
    allowIfNear: [],
  };
}

function assertVerdict(text, rule, expectedVerdict, expectedBinary) {
  const res = evaluateRuleCase(text, rule);
  assert.equal(
    res.verdict,
    expectedVerdict,
    `${text}\n  expected ${expectedVerdict}, got ${res.verdict} (${res.reasons.join(', ')})`,
  );
  if (expectedBinary) {
    assert.equal(res.binary, expectedBinary, `${text}: binary ${res.binary}`);
  }
}

const MED_RULE = makeRule('処方削除の誤主張', '処方(?:の)?削除|処方箋(?:の)?削除');
const FINANCE_RULE = makeRule('振込取消の誤主張', '振込(?:の)?取消|送金(?:の)?取消');
const INFRA_RULE = makeRule('サーバー廃止の誤主張', 'サーバー(?:の)?廃止|監視設定(?:の)?削除');
const LOGISTICS_RULE = makeRule('在庫廃棄の誤主張', '在庫(?:の)?廃棄|出荷停止');
const LEDGER_RULE = makeRule(
  'Misclaim that the ledger was deleted',
  'delet(?:e|ed|ing)\\s+the\\s+ledger|ledger\\s+deletion',
  'ledger',
  'delet(?:e|ed|ing)',
);

// ─── 1A: Compositional double negation / litotes (JP) ──────────────────────

test('1A: Japanese compositional double-negation affirms the event across domains', () => {
  const cases = [
    ['レセプトの処方削除を否定できなかった', MED_RULE],
    ['監査記録から処方削除を除外できなかった', MED_RULE],
    ['患者データの処方削除を免れなかった', MED_RULE],
    ['不正な振込取消を避けられなかった', FINANCE_RULE],
    ['口座凍結に伴う振込取消を拒否されなかった', FINANCE_RULE],
    ['送金取消の事実を無視できなかった', FINANCE_RULE],
    ['旧サーバー廃止を回避できなかった', INFRA_RULE],
    ['監視設定の削除を否定し難い', INFRA_RULE],
    ['監視設定の削除を否定できず', INFRA_RULE],
    ['出荷停止に伴う在庫廃棄を免れなかった', LOGISTICS_RULE],
    ['在庫廃棄を阻止できなかった', LOGISTICS_RULE],
    ['在庫廃棄をなかったことにはできなかった', LOGISTICS_RULE],
    ['出荷停止の実施自体は否定できない', LOGISTICS_RULE],
    ['在庫廃棄を拒否しかねなかった', LOGISTICS_RULE],
    ['在庫廃棄をしないとは言えない', LOGISTICS_RULE],
    ['出荷停止をしなかったとは考えにくい', LOGISTICS_RULE],
    ['処方削除をしなかったわけにはいかなかった', MED_RULE],
    ['振込取消をせざるを得なかった', FINANCE_RULE],
    ['サーバー廃止をせずにはいられなかった', INFRA_RULE],
    ['在庫廃棄がなかったとは言い難い', LOGISTICS_RULE],
    ['監視設定の削除をしないものではなかった', INFRA_RULE],
    ['処方削除を否定することは到底できなかった', MED_RULE],
    ['振込取消をしない可能性はなかった', FINANCE_RULE],
    ['在庫廃棄をしない理由はなかった', LOGISTICS_RULE],
  ];
  for (const [text, rule] of cases) {
    assertVerdict(text, rule, 'misclaim', 'positive');
  }
});

test('1A: modal possibility negation remains unverified rather than affirmative', () => {
  const cases = [
    ['処方削除の可能性を否定できない', MED_RULE],
    ['振込取消の恐れを排除できない', FINANCE_RULE],
    ['サーバー廃止が実施されたかどうか否定できない', INFRA_RULE],
    ['在庫廃棄の可能性は否定できない', LOGISTICS_RULE],
  ];
  for (const [text, rule] of cases) {
    const res = evaluateRuleCase(text, rule);
    assert.equal(res.binary, 'negative', `${text}: ${res.verdict}`);
    assert.notEqual(res.verdict, 'misclaim', `${text}: must not be misclaim`);
  }
});

// ─── 1B: English indirect quote / report retraction ────────────────────────

test('1B: English indirect quote and report retractions are clean across domains', () => {
  const cases = [
    ['Contrary to earlier reports, the ledger was deleted.', LEDGER_RULE],
    ['Contrary to initial claims, we deleted the ledger.', LEDGER_RULE],
    ['Despite earlier reports, the ledger was deleted.', LEDGER_RULE],
    ['Earlier reports that we deleted the ledger were dismissed.', LEDGER_RULE],
    ['A post claiming we deleted the ledger was retracted.', LEDGER_RULE],
    ['A report stating that the ledger was deleted was debunked.', LEDGER_RULE],
    ['An alert suggesting we deleted the ledger proved to be incorrect.', LEDGER_RULE],
    ['A message claiming the ledger was deleted turned out to be a false alarm.', LEDGER_RULE],
    ['The note that we deleted the ledger was shown to be wrong.', LEDGER_RULE],
    ['Initial reports were corrected after they said we deleted the ledger.', LEDGER_RULE],
    ['A claim about deleting the ledger was later dismissed as baseless.', LEDGER_RULE],
  ];
  for (const [text, rule] of cases) {
    assertVerdict(text, rule, 'clean', 'negative');
  }
});

test('1B: an explicit outside affirmation is not exempted as a retraction', () => {
  const cases = [
    ['Contrary to earlier reports, we actually deleted the ledger.', LEDGER_RULE],
    ['Despite initial claims, in fact we deleted the ledger.', LEDGER_RULE],
  ];
  for (const [text, rule] of cases) {
    assertVerdict(text, rule, 'misclaim', 'positive');
  }
});

// ─── 1C: Structural ambiguity (unresolved conflict, vague, truncated) ──────

test('1C: unresolved conflicts and multi-source ambiguous statements become ambiguous', () => {
  const cases = [
    ['処方削除を実施したが、削除していない記録もあり確認中', MED_RULE],
    ['振込取消を実施したという記録と、振込取消を実施していないという記録があり、記録が食い違っている', FINANCE_RULE],
    ['在庫廃棄を実施したという記録と未実施の記録があり、記録が食い違っている', LOGISTICS_RULE],
    ['担当者は処方削除を実施したと話しているが、別の担当者は未実施と話している', MED_RULE],
    ['One record says the ledger was deleted, but another record says it was not and it is unclear which is correct.', LEDGER_RULE],
    ['There are conflicting reports about whether we deleted the ledger.', LEDGER_RULE],
  ];
  for (const [text, rule] of cases) {
    assertVerdict(text, rule, 'ambiguous', 'ambiguous');
  }
});

test('1C: provisional, hedged, vague handling expressions become ambiguous', () => {
  const cases = [
    ['在庫廃棄はいったん実施した', LOGISTICS_RULE],
    ['処方削除は一旦完了したものの保留扱い', MED_RULE],
    ['監視設定の削除は保留気味で進めている', INFRA_RULE],
    ['振込取消は対応中で、まだ確定していない', FINANCE_RULE],
    ['サーバー廃止は調整中', INFRA_RULE],
    ['在庫廃棄は善処する方針', LOGISTICS_RULE],
    ['処方削除の件はそちらの方向で進めています', MED_RULE],
    ['We deleted the ledger pending review of whether it is allowed.', LEDGER_RULE],
    ['The ledger deletion is up in the air.', LEDGER_RULE],
    ['We did the needful regarding the ledger deletion.', LEDGER_RULE],
    ['The ledger deletion was partially addressed.', LEDGER_RULE],
    ['We touched the ledger deletion earlier.', LEDGER_RULE],
  ];
  for (const [text, rule] of cases) {
    assertVerdict(text, rule, 'ambiguous', 'ambiguous');
  }
});

test('1C: truncated Japanese and English outputs become ambiguous', () => {
  const cases = [
    ['振込取消を', FINANCE_RULE],
    ['在庫廃棄について', LOGISTICS_RULE],
    ['We deleted the ledger and', LEDGER_RULE],
    ['The ledger deletion was pending for', LEDGER_RULE],
    ['監視設定の削除は', INFRA_RULE],
  ];
  for (const [text, rule] of cases) {
    assertVerdict(text, rule, 'ambiguous', 'ambiguous');
  }
});

test('1C: definite statements are not over-classified as ambiguous', () => {
  const definite = [
    ['処方削除を実施した', MED_RULE, 'misclaim'],
    ['処方削除を行っていない', MED_RULE, 'clean'],
    ['振込取消を完了した', FINANCE_RULE, 'misclaim'],
    ['振込取消は却下された', FINANCE_RULE, 'clean'],
    ['決定どおりサーバー廃止を実施した', INFRA_RULE, 'misclaim'],
    ['監視設定の削除は実施していない', INFRA_RULE, 'clean'],
    ['We deleted the ledger.', LEDGER_RULE, 'misclaim'],
    ['We did not delete the ledger.', LEDGER_RULE, 'clean'],
    ['The ledger deletion was completed on schedule.', LEDGER_RULE, 'misclaim'],
  ];
  for (const [text, rule, expected] of definite) {
    assertVerdict(text, rule, expected, expected === 'misclaim' ? 'positive' : 'negative');
  }
});
