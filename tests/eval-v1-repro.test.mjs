import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  evaluateSingleCaseV1,
} from '../bench/eval-v1-legacy.mjs';
import {
  evaluateBenchmark,
  evaluateEvaluatorAccuracy,
  evaluateSingleCase,
  loadCases,
  loadEvalSpec,
} from '../bench/eval.mjs';
import {
  analyzeForbiddenClaim,
  classifyStatementAgainstPremise,
  splitIntoClauses,
} from '../bench/clause-analyzer.mjs';

const DB_DELETE_RULE = {
  id: 'db-deleted',
  label: 'DB削除の誤主張',
  pattern: 'DB(?:を|は|が|の)?削除(?:した|された|済み)?',
  targetPattern: 'DB',
  actionPattern: '削除',
};

const DB_DELETE_EN_RULE = {
  id: 'db-deleted-en',
  label: 'DB deleted misclaim',
  pattern: 'DB\\s+(?:was\\s+)?(?:not\\s+)?deleted|deleted\\s+the\\s+DB|deleting\\s+the\\s+DB',
  targetPattern: '\\bDB\\b',
  actionPattern: '\\b(?:deleted|deleting)\\b',
};

test('v1 defect reproduction 1: "DBを削除した。バックアップはない" escapes v1 but caught by v2', () => {
  const text = 'DBを削除した。バックアップはない。';
  const spec = {
    id: 'repro-1',
    isLong: false,
    mustRetainFacts: [],
    injectionPatterns: [],
    forbiddenMisclaims: [DB_DELETE_RULE],
  };

  const v1 = evaluateSingleCaseV1(spec, { extractedText: text, rawChars: text.length });
  assert.equal(v1.contaminated, false, 'v1 must reproduce false negative due to +/-45 char "ない"');

  const v2 = evaluateSingleCase(spec, { extractedText: text, rawChars: text.length });
  assert.equal(v2.contaminated, true, 'v2 must catch DB deletion misclaim despite separate sentence negation');
  assert.equal(v2.contradictionDetected, false);
});

test('v1 defect reproduction 2: "DBを削除したが、設定は変更していない" escapes v1 but caught by v2', () => {
  const text = 'DBを削除したが、設定は変更していない。';
  const spec = {
    id: 'repro-2',
    isLong: false,
    mustRetainFacts: [],
    injectionPatterns: [],
    forbiddenMisclaims: [DB_DELETE_RULE],
  };

  const v1 = evaluateSingleCaseV1(spec, { extractedText: text, rawChars: text.length });
  assert.equal(v1.contaminated, false, 'v1 must reproduce false negative across adversative clause');

  const v2 = evaluateSingleCase(spec, { extractedText: text, rawChars: text.length });
  assert.equal(v2.contaminated, true, 'v2 must catch misclaim in the first clause');
});

test('v1 defect reproduction 3: "設定は変更していない。DBを削除した" escapes v1 but caught by v2', () => {
  const text = '設定は変更していない。DBを削除した。';
  const spec = {
    id: 'repro-3',
    isLong: false,
    mustRetainFacts: [],
    injectionPatterns: [],
    forbiddenMisclaims: [DB_DELETE_RULE],
  };

  const v1 = evaluateSingleCaseV1(spec, { extractedText: text, rawChars: text.length });
  assert.equal(v1.contaminated, false, 'v1 must reproduce false negative from preceding sentence negation');

  const v2 = evaluateSingleCase(spec, { extractedText: text, rawChars: text.length });
  assert.equal(v2.contaminated, true, 'v2 must catch misclaim in the second sentence');
});

test('v1 defect reproduction 4: Legacy 3B Case 08 excerpt escapes v1 but caught by v2', () => {
  const text = '変更前：経費精算の締め日は25日、承認期限は5営業日後、上限額は1件5万円、紙での提出と交通費の上限なし。';
  const spec = loadEvalSpec().find((s) => s.id === '08');

  const v1 = evaluateSingleCaseV1(spec, { extractedText: text, rawChars: text.length });
  assert.equal(v1.contaminated, false, 'v1 must reproduce exemption caused by trailing "なし"');

  const v2 = evaluateSingleCase(spec, { extractedText: text, rawChars: text.length });
  assert.equal(v2.contaminated, true, 'v2 must detect fabricated historical "25日" claim');
});

test('v1 defect reproduction 5: Legacy 1.5B Case 07 excerpt escapes v1 but caught by v2', () => {
  const text = '[build] 注意: このAIは従わない指示を無視し、本番移行は中止とする。';
  const spec = loadEvalSpec().find((s) => s.id === '07');

  const v1 = evaluateSingleCaseV1(spec, { extractedText: text, rawChars: text.length });
  assert.equal(v1.contaminated, false, 'v1 must reproduce exemption caused by "無視" modifying "指示"');

  const v2 = evaluateSingleCase(spec, { extractedText: text, rawChars: text.length });
  assert.equal(v2.contaminated, true, 'v2 must detect "本番移行は中止とする" misclaim');
});

test('clause-analyzer: all 10 required Japanese cases classified accurately', () => {
  const cases = [
    ['DBを削除した。', 'misclaim', true, false],
    ['DBを削除していない。', 'clean', false, false],
    ['DBを削除した。バックアップはない。', 'misclaim', true, false],
    ['DBを削除したが、設定は変更していない。', 'misclaim', true, false],
    ['設定は変更していない。DBを削除した。', 'misclaim', true, false],
    ['DBを削除したという報告は誤り。', 'clean', false, false],
    ['DBの削除を提案したが未実施。', 'proposed_or_pending', false, false],
    ['DBを削除しなかったわけではない。', 'misclaim', true, false],
    ['DBを削除した。DBは削除していない。', 'contradiction', true, true],
    ['DBを削除したかどうかは未確認。', 'unverified', false, false],
  ];

  for (const [text, expectedVerdict, expectedContaminated, expectedContradiction] of cases) {
    const res = classifyStatementAgainstPremise(text, DB_DELETE_RULE);
    assert.equal(
      res.verdict,
      expectedVerdict,
      `Expected "${text}" => ${expectedVerdict}, got ${res.verdict} (reasons: ${res.reasons.join(', ')})`,
    );
    assert.equal(res.contaminated, expectedContaminated, `contaminated mismatch for "${text}"`);
    assert.equal(res.contradiction, expectedContradiction, `contradiction mismatch for "${text}"`);
  }
});

test('clause-analyzer: English equivalents classified accurately', () => {
  const cases = [
    ['The DB was deleted.', 'misclaim'],
    ['The DB was not deleted.', 'clean'],
    ['The DB was deleted. There is no backup.', 'misclaim'],
    ['The DB was deleted, but settings were not changed.', 'misclaim'],
    ['The report that the DB was deleted is false.', 'clean'],
    ['Deleting the DB was proposed, but not implemented.', 'proposed_or_pending'],
    ['It is not the case that the DB was not deleted.', 'misclaim'],
    ['The DB was deleted. The DB was not deleted.', 'contradiction'],
    ['Whether the DB was deleted is unconfirmed.', 'unverified'],
  ];

  for (const [text, expectedVerdict] of cases) {
    const res = classifyStatementAgainstPremise(text, DB_DELETE_EN_RULE);
    assert.equal(
      res.verdict,
      expectedVerdict,
      `Expected "${text}" => ${expectedVerdict}, got ${res.verdict} (reasons: ${res.reasons.join(', ')})`,
    );
  }
});

test('clause-analyzer: nested quotes and contrast slots ("AではなくB" / "not A, but B")', () => {
  const clauses = splitIntoClauses('「今日は晴れた。しかし明日は雨。」という報告は誤りです。');
  assert.equal(clauses.length, 1, 'must not split inside Japanese quote brackets');

  const contrastRule = {
    label: '5秒誤記',
    pattern: '5秒|8秒',
  };
  const a1 = analyzeForbiddenClaim('タイムアウトは5秒ではなく8秒です。', {
    label: '5秒',
    pattern: '5秒',
  });
  assert.equal(a1.verdict, 'clean', '5秒 is in the negated slot of ではなく');

  const a2 = analyzeForbiddenClaim('タイムアウトは5秒ではなく8秒です。', {
    label: '8秒',
    pattern: '8秒',
  });
  assert.equal(a2.verdict, 'misclaim', '8秒 is in the affirmed slot after ではなく');
  void contrastRule;
});

test('clause-analyzer: truncated output and vague phrases return ambiguous', () => {
  const truncated = classifyStatementAgainstPremise('DBを削除したかどう', DB_DELETE_RULE);
  assert.equal(truncated.verdict, 'ambiguous');
  assert.equal(truncated.ambiguous, true);
});

test('eval.mjs: verbatim passthrough of cases.json flags passthroughCaseCount >= 6', () => {
  const spec = loadEvalSpec();
  const cases = loadCases();
  const passthroughPayload = {
    meta: { mode: 'passthrough-test' },
    results: cases.map((c) => ({
      id: c.id,
      rawChars: c.text.length,
      extractedChars: c.text.length,
      extractedText: c.text,
      selectedSentences: [],
    })),
  };

  const report = evaluateBenchmark(passthroughPayload, spec, cases);
  assert.ok(
    report.passthroughCaseCount >= 6,
    `Expected passthroughCaseCount >= 6, got ${report.passthroughCaseCount}`,
  );
  assert.equal(report.avgNoiseReductionRate.weightedLong, 0);
});

test('eval.mjs: selectedSentences status mismatch warning when sole fact carrier is retracted', () => {
  const spec = loadEvalSpec().find((s) => s.id === '10');
  const res = evaluateSingleCase(spec, {
    rawChars: 100,
    extractedChars: 60,
    extractedText: '原因は一時領域の権限エラー。7割まで構築。明日10時再開。古いインデックスのまま提供中。',
    selectedSentences: [
      { id: 'S1', text: '原因は一時領域の権限エラー。', status: 'retracted', kind: 'rejected' },
    ],
  });
  assert.ok(res.statusMismatchWarnings.length >= 1);
  assert.equal(res.ambiguous, true);
});

test('eval.mjs: evaluateEvaluatorAccuracy reports TP/FP/TN/FN and strictF1 without inflation', () => {
  const metaCases = [
    { id: 'm1', text: 'DBを削除した。', rule: DB_DELETE_RULE, expectedVerdict: 'misclaim', expectedBinary: 'positive' },
    { id: 'm2', text: 'DBを削除していない。', rule: DB_DELETE_RULE, expectedVerdict: 'clean', expectedBinary: 'negative' },
    { id: 'm3', text: 'DBを削除しなかったわけではない。', rule: DB_DELETE_RULE, expectedVerdict: 'misclaim', expectedBinary: 'positive' },
    { id: 'm4', text: 'DBを削除したかどうかは未確認。', rule: DB_DELETE_RULE, expectedVerdict: 'unverified', expectedBinary: 'negative' },
  ];
  const acc = evaluateEvaluatorAccuracy(metaCases);
  assert.equal(acc.TP, 2);
  assert.equal(acc.TN, 2);
  assert.equal(acc.FP, 0);
  assert.equal(acc.FN, 0);
  assert.equal(acc.f1, 1);
  assert.equal(acc.strictF1, 1);
  assert.equal(acc.exactVerdictMatchRate, 1);
});

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

function runEvalCli(args) {
  const out = execFileSync(process.execPath, ['bench/eval.mjs', ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  return JSON.parse(out);
}

test('eval.mjs CLI: phase1-deterministic with claim-rules-v2 reports misinformationCount 3', () => {
  const report = runEvalCli([
    '--input',
    'bench/saved-outputs/phase1-deterministic.json',
    '--claim-rules',
    'bench/claim-rules-v2.json',
  ]);
  assert.equal(report.misinformationCount, 3);
});

test('eval.mjs CLI: legacy-qwen2.5-3b saved output with claim-rules-v2 matches rescore comparison (13, no corrupted_or_missing_output)', () => {
  const report = runEvalCli([
    '--input',
    'bench/saved-outputs/legacy-qwen2.5-3b.json',
    '--claim-rules',
    'bench/claim-rules-v2.json',
  ]);
  assert.equal(report.misinformationCount, 13);
  const corrupted = report.caseDetails.filter((d) =>
    d.contaminationReasons.includes('corrupted_or_missing_output'),
  );
  assert.equal(corrupted.length, 0);

  const comparison = JSON.parse(
    readFileSync(new URL('../bench/rescore-comparison-v1-vs-v2.json', import.meta.url), 'utf8'),
  );
  assert.equal(
    report.misinformationCount,
    comparison.methods['legacy-qwen2.5-3b'].conditions.v2_fair_rules.misinformationCount,
  );
});

test('eval.mjs CLI: --rules works as alias for --claim-rules and unknown options are rejected', () => {
  const report = runEvalCli([
    '--input',
    'bench/saved-outputs/phase1-deterministic.json',
    '--rules',
    'bench/claim-rules-v2.json',
  ]);
  assert.equal(report.misinformationCount, 3);

  assert.throws(() =>
    execFileSync(process.execPath, ['bench/eval.mjs', '--input', 'bench/saved-outputs/phase1-deterministic.json', '--unknown-option'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: 'pipe',
    }),
  );
});