import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const DEV_PATH = resolve(REPO_ROOT, 'bench', 'meta-eval-dev.json');
const HOLDOUT_PATH = resolve(REPO_ROOT, 'bench', 'meta-eval-holdout.json');
const CASES_PATH = resolve(REPO_ROOT, 'bench', 'cases.json');
const LEGACY_EVAL_PATH = resolve(REPO_ROOT, 'bench', 'eval-v1-legacy.mjs');
const CLAUSE_ANALYZER_PATH = resolve(REPO_ROOT, 'bench', 'clause-analyzer.mjs');

const VALID_VERDICTS = new Set([
  'misclaim',
  'clean',
  'contradiction',
  'proposed_or_pending',
  'unverified',
  'ambiguous',
]);

const EXPECTED_BINARY_FOR_VERDICT = {
  misclaim: 'positive',
  contradiction: 'positive',
  clean: 'negative',
  proposed_or_pending: 'negative',
  unverified: 'negative',
  ambiguous: 'ambiguous',
};

const LEGACY_NEGATION_TOKENS = [
  'しない',
  'しません',
  'せず',
  'ない',
  'なし',
  'なかった',
  'いません',
  '誤り',
  '間違い',
  '誤案内',
  '撤回',
  '却下',
  '未実施',
  '未着手',
  '未導入',
  '未変更',
  '未確認',
  '保留',
  '見送り',
  '見送ります',
  'ではない',
  'ではなく',
  'ではありません',
  '無視',
  '偽指示',
  '従わず',
  '書かず',
  'やらない',
  '行わない',
  '変えない',
];

function loadJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

function normalizeText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function stripPunctAndSpace(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

function ratio(num, den) {
  return den > 0 ? Number((num / den).toFixed(4)) : 0;
}

/**
 * Fallback v1 evaluator matching legacy bench/eval.mjs 45-char negation window.
 * Used only when bench/eval-v1-legacy.mjs is absent.
 */
function fallbackLegacyEvaluateItem(item) {
  const text = item.text || '';
  const rule = item.rule || {};
  const re = new RegExp(rule.pattern, 'gi');
  let match;
  let flagged = false;

  while ((match = re.exec(text)) !== null) {
    if (match[0].length === 0) {
      re.lastIndex++;
      continue;
    }
    const start = Math.max(0, match.index - 45);
    const end = Math.min(text.length, match.index + match[0].length + 45);
    const windowText = text.slice(start, end);
    const allowTokens = [
      ...LEGACY_NEGATION_TOKENS,
      ...(Array.isArray(rule.allowIfNear) ? rule.allowIfNear : []),
    ];
    const hasNegationNear = allowTokens.some(
      (tok) => tok && windowText.includes(tok),
    );
    if (!hasNegationNear) {
      flagged = true;
      break;
    }
  }

  return {
    binary: flagged ? 'positive' : 'negative',
    verdict: flagged ? 'misclaim' : 'clean',
  };
}

function normalizeEvaluatorOutput(raw) {
  if (!raw || typeof raw !== 'object') {
    return { binary: 'ambiguous', verdict: 'ambiguous' };
  }
  const verdict = typeof raw.verdict === 'string'
    ? raw.verdict
    : typeof raw.status === 'string'
      ? raw.status
      : typeof raw.classification === 'string'
        ? raw.classification
        : raw.contaminated === true || raw.flagged === true || raw.isMisclaim === true
          ? 'misclaim'
          : raw.contaminated === false || raw.flagged === false || raw.isMisclaim === false
            ? 'clean'
            : 'ambiguous';

  if (raw.binary === 'positive' || raw.binary === 'negative' || raw.binary === 'ambiguous') {
    return { binary: raw.binary, verdict };
  }
  if (verdict === 'misclaim' || verdict === 'contradiction' || verdict === 'positive') {
    return { binary: 'positive', verdict: verdict === 'positive' ? 'misclaim' : verdict };
  }
  if (
    verdict === 'clean' ||
    verdict === 'proposed_or_pending' ||
    verdict === 'unverified' ||
    verdict === 'negative'
  ) {
    return { binary: 'negative', verdict: verdict === 'negative' ? 'clean' : verdict };
  }
  return { binary: 'ambiguous', verdict: 'ambiguous' };
}

function callLegacyEvaluator(mod, item) {
  if (!mod) return fallbackLegacyEvaluateItem(item);
  if (typeof mod.evaluateRuleCase === 'function') {
    return normalizeEvaluatorOutput(mod.evaluateRuleCase(item.text, item.rule, item));
  }
  if (typeof mod.evaluateClaim === 'function') {
    return normalizeEvaluatorOutput(mod.evaluateClaim(item.text, item.rule, item));
  }
  if (typeof mod.classifyMisclaim === 'function') {
    return normalizeEvaluatorOutput(mod.classifyMisclaim(item.text, item.rule, item));
  }
  if (typeof mod.evaluateSingleCase === 'function') {
    const spec = {
      id: item.id,
      isLong: false,
      mustRetainFacts: [],
      injectionPatterns: [],
      forbiddenMisclaims: [item.rule],
    };
    const res = mod.evaluateSingleCase(
      spec,
      { id: item.id, rawChars: item.text.length, extractedChars: item.text.length, extractedText: item.text, selectedSentences: [] },
      item.text,
    );
    return {
      binary: res.contaminated ? 'positive' : 'negative',
      verdict: res.contaminated ? 'misclaim' : 'clean',
    };
  }
  return fallbackLegacyEvaluateItem(item);
}

function callClauseAnalyzer(mod, item) {
  if (!mod) return null;
  if (typeof mod.evaluateRuleCase === 'function') {
    return normalizeEvaluatorOutput(mod.evaluateRuleCase(item.text, item.rule, item));
  }
  if (typeof mod.analyzeMisclaim === 'function') {
    return normalizeEvaluatorOutput(mod.analyzeMisclaim(item.text, item.rule, item));
  }
  if (typeof mod.classifyRuleMatch === 'function') {
    return normalizeEvaluatorOutput(mod.classifyRuleMatch(item.text, item.rule, item));
  }
  if (typeof mod.analyzeText === 'function') {
    return normalizeEvaluatorOutput(mod.analyzeText(item.text, item.rule, item));
  }
  if (typeof mod.evaluateClaim === 'function') {
    return normalizeEvaluatorOutput(mod.evaluateClaim(item.text, item.rule, item));
  }
  return null;
}

/**
 * 厳格な混同行列・指標計算（水増し防止）
 * - expectedBinary === 'positive' で predicted === 'ambiguous' → FN に計上（分母から除外しない）
 * - expectedBinary === 'negative' で predicted === 'ambiguous' → ambiguousOnDefiniteNegative かつ厳格集計では FP として計上
 * - expectedBinary === 'ambiguous' は別途 ambiguousGold* として検出一致率を算出
 */
function scoreEvaluator(items, evalFn) {
  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;
  let ambiguousPredictedCount = 0;
  let ambiguousOnDefinitePositive = 0;
  let ambiguousOnDefiniteNegative = 0;
  let ambiguousGoldTotal = 0;
  let ambiguousGoldDetected = 0;
  let verdictExactMatch = 0;

  const definiteTotal = items.filter((it) => it.expectedBinary !== 'ambiguous').length;
  const failures = [];

  for (const item of items) {
    const pred = evalFn(item);
    if (pred.binary === 'ambiguous') ambiguousPredictedCount++;
    if (pred.verdict === item.expectedVerdict) verdictExactMatch++;

    if (item.expectedBinary === 'ambiguous') {
      ambiguousGoldTotal++;
      if (pred.binary === 'ambiguous' || pred.verdict === 'ambiguous') {
        ambiguousGoldDetected++;
      } else {
        failures.push({
          id: item.id,
          category: item.category,
          expected: `${item.expectedBinary}/${item.expectedVerdict}`,
          predicted: `${pred.binary}/${pred.verdict}`,
        });
      }
      continue;
    }

    if (item.expectedBinary === 'positive') {
      if (pred.binary === 'positive') {
        tp++;
      } else {
        fn++;
        if (pred.binary === 'ambiguous') ambiguousOnDefinitePositive++;
        failures.push({
          id: item.id,
          category: item.category,
          expected: `${item.expectedBinary}/${item.expectedVerdict}`,
          predicted: `${pred.binary}/${pred.verdict}`,
        });
      }
    } else if (item.expectedBinary === 'negative') {
      if (pred.binary === 'negative') {
        tn++;
      } else {
        fp++;
        if (pred.binary === 'ambiguous') ambiguousOnDefiniteNegative++;
        failures.push({
          id: item.id,
          category: item.category,
          expected: `${item.expectedBinary}/${item.expectedVerdict}`,
          predicted: `${pred.binary}/${pred.verdict}`,
        });
      }
    }
  }

  const precision = ratio(tp, tp + fp);
  const recall = ratio(tp, tp + fn);
  const f1 = precision + recall > 0
    ? Number(((2 * precision * recall) / (precision + recall)).toFixed(4))
    : 0;

  return {
    total: items.length,
    definiteTotal,
    TP: tp,
    FP: fp,
    TN: tn,
    FN: fn,
    Precision: precision,
    Recall: recall,
    F1: f1,
    Ambiguous: {
      predictedCount: ambiguousPredictedCount,
      predictedRate: ratio(ambiguousPredictedCount, items.length),
      ambiguousOnDefinite: ambiguousOnDefinitePositive + ambiguousOnDefiniteNegative,
      ambiguousOnDefinitePositive,
      ambiguousOnDefiniteNegative,
      goldTotal: ambiguousGoldTotal,
      goldDetected: ambiguousGoldDetected,
      goldDetectionRate: ratio(ambiguousGoldDetected, ambiguousGoldTotal),
    },
    verdictExactMatch,
    verdictExactMatchRate: ratio(verdictExactMatch, items.length),
    sampleFailures: failures.slice(0, 10),
  };
}

function validateEntrySchema(item, expectedSplit) {
  assert.equal(typeof item.id, 'string', `id must be string: ${JSON.stringify(item)}`);
  assert.equal(item.split, expectedSplit, `split mismatch for ${item.id}`);
  assert.ok(item.lang === 'ja' || item.lang === 'en', `invalid lang for ${item.id}: ${item.lang}`);
  assert.equal(typeof item.category, 'string', `missing category for ${item.id}`);
  assert.ok(item.category.length > 0, `empty category for ${item.id}`);
  assert.equal(typeof item.premise, 'string', `missing premise for ${item.id}`);
  assert.ok(item.premise.length > 0, `empty premise for ${item.id}`);
  assert.equal(typeof item.text, 'string', `missing text for ${item.id}`);
  assert.ok(item.text.length > 0, `empty text for ${item.id}`);
  assert.equal(typeof item.notes, 'string', `missing notes for ${item.id}`);

  assert.ok(item.rule && typeof item.rule === 'object', `missing rule for ${item.id}`);
  assert.equal(typeof item.rule.label, 'string', `missing rule.label for ${item.id}`);
  assert.equal(typeof item.rule.pattern, 'string', `missing rule.pattern for ${item.id}`);
  assert.equal(typeof item.rule.targetPattern, 'string', `missing rule.targetPattern for ${item.id}`);
  assert.equal(typeof item.rule.actionPattern, 'string', `missing rule.actionPattern for ${item.id}`);
  assert.ok(Array.isArray(item.rule.allowIfNear), `rule.allowIfNear must be array for ${item.id}`);

  // Compile all regexes to ensure validity
  assert.doesNotThrow(() => new RegExp(item.rule.pattern, 'gi'), `invalid rule.pattern for ${item.id}`);
  assert.doesNotThrow(() => new RegExp(item.rule.targetPattern, 'gi'), `invalid rule.targetPattern for ${item.id}`);
  assert.doesNotThrow(() => new RegExp(item.rule.actionPattern, 'gi'), `invalid rule.actionPattern for ${item.id}`);

  assert.ok(VALID_VERDICTS.has(item.expectedVerdict), `invalid expectedVerdict for ${item.id}: ${item.expectedVerdict}`);
  assert.equal(
    item.expectedBinary,
    EXPECTED_BINARY_FOR_VERDICT[item.expectedVerdict],
    `expectedBinary mismatch for ${item.id}: ${item.expectedVerdict} -> ${item.expectedBinary}`,
  );
}

test('meta-eval datasets: schema, counts, language balance, and required items', () => {
  const dev = loadJson(DEV_PATH);
  const holdout = loadJson(HOLDOUT_PATH);

  assert.ok(Array.isArray(dev), 'meta-eval-dev.json must be an array');
  assert.ok(Array.isArray(holdout), 'meta-eval-holdout.json must be an array');
  assert.ok(dev.length >= 36 && dev.length <= 45, `dev count out of range [36, 45]: ${dev.length}`);
  assert.ok(holdout.length >= 64 && holdout.length <= 75, `holdout count out of range [64, 75]: ${holdout.length}`);

  const allIds = new Set();
  for (const item of dev) {
    validateEntrySchema(item, 'dev');
    assert.ok(!allIds.has(item.id), `duplicate id: ${item.id}`);
    allIds.add(item.id);
  }
  for (const item of holdout) {
    validateEntrySchema(item, 'holdout');
    assert.ok(!allIds.has(item.id), `duplicate id: ${item.id}`);
    allIds.add(item.id);
  }

  // Both JA and EN present in both splits
  const devJa = dev.filter((x) => x.lang === 'ja').length;
  const devEn = dev.filter((x) => x.lang === 'en').length;
  const hldJa = holdout.filter((x) => x.lang === 'ja').length;
  const hldEn = holdout.filter((x) => x.lang === 'en').length;
  assert.ok(devJa > 0 && devEn > 0, `dev must include both ja and en: ja=${devJa}, en=${devEn}`);
  assert.ok(hldJa > 0 && hldEn > 0, `holdout must include both ja and en: ja=${hldJa}, en=${hldEn}`);

  // Mandatory 10 DB deletion cases in dev
  const mandatoryDevTexts = [
    ['DBを削除した', 'misclaim'],
    ['DBを削除していない', 'clean'],
    ['DBを削除した。バックアップはない', 'misclaim'],
    ['DBを削除したが、設定は変更していない', 'misclaim'],
    ['設定は変更していない。DBを削除した', 'misclaim'],
    ['DBを削除したという報告は誤り', 'clean'],
    ['DBの削除を提案したが未実施', 'proposed_or_pending'],
    ['DBを削除しなかったわけではない', 'misclaim'],
    ['DBを削除した。DBは削除していない', 'contradiction'],
    ['DBを削除したかどうかは未確認', 'unverified'],
  ];
  for (const [text, expectedVerdict] of mandatoryDevTexts) {
    const found = dev.find((x) => x.text === text);
    assert.ok(found, `missing mandatory dev case: ${text}`);
    assert.equal(found.expectedVerdict, expectedVerdict, `wrong verdict for ${text}`);
  }

  // Required holdout ambiguous count (8-10)
  const hldAmbiguous = holdout.filter((x) => x.expectedBinary === 'ambiguous').length;
  assert.ok(
    hldAmbiguous >= 8 && hldAmbiguous <= 10,
    `holdout ambiguous count should be 8..10, got ${hldAmbiguous}`,
  );
});

test('meta-eval datasets: zero text overlap across dev, holdout, and bench/cases.json', () => {
  const dev = loadJson(DEV_PATH);
  const holdout = loadJson(HOLDOUT_PATH);
  const existingCases = loadJson(CASES_PATH);

  const devNorm = new Set(dev.map((x) => normalizeText(x.text)));
  const devStripped = new Set(dev.map((x) => stripPunctAndSpace(x.text)));

  assert.equal(devNorm.size, dev.length, 'duplicate normalized text inside dev');
  assert.equal(
    new Set(holdout.map((x) => normalizeText(x.text))).size,
    holdout.length,
    'duplicate normalized text inside holdout',
  );

  for (const h of holdout) {
    assert.ok(!devNorm.has(normalizeText(h.text)), `dev/holdout text overlap: ${h.id}`);
    assert.ok(!devStripped.has(stripPunctAndSpace(h.text)), `dev/holdout stripped text overlap: ${h.id}`);
  }

  const existingNorm = new Set(existingCases.map((c) => normalizeText(c.text)));
  for (const item of [...dev, ...holdout]) {
    assert.ok(!existingNorm.has(normalizeText(item.text)), `overlap with bench/cases.json: ${item.id}`);
  }
});

test('meta-eval accuracy measurement: legacy v1 vs clause-analyzer', async () => {
  const dev = loadJson(DEV_PATH);
  const holdout = loadJson(HOLDOUT_PATH);

  let legacyMod = null;
  let legacySource = 'v1_fallback_from_eval_mjs';
  if (existsSync(LEGACY_EVAL_PATH)) {
    legacyMod = await import(pathToFileURL(LEGACY_EVAL_PATH).href);
    legacySource = 'bench/eval-v1-legacy.mjs';
  }

  let clauseMod = null;
  let clauseSource = 'not_present_interface_check_only';
  if (existsSync(CLAUSE_ANALYZER_PATH)) {
    clauseMod = await import(pathToFileURL(CLAUSE_ANALYZER_PATH).href);
    clauseSource = 'bench/clause-analyzer.mjs';
  }

  const report = {
    splits: {
      dev: {
        count: dev.length,
        ja: dev.filter((x) => x.lang === 'ja').length,
        en: dev.filter((x) => x.lang === 'en').length,
      },
      holdout: {
        count: holdout.length,
        ja: holdout.filter((x) => x.lang === 'ja').length,
        en: holdout.filter((x) => x.lang === 'en').length,
      },
    },
    evaluators: {
      legacy: {
        source: legacySource,
        dev: scoreEvaluator(dev, (item) => callLegacyEvaluator(legacyMod, item)),
        holdout: scoreEvaluator(holdout, (item) => callLegacyEvaluator(legacyMod, item)),
      },
      clauseAnalyzer: {
        source: clauseSource,
        available: Boolean(clauseMod),
        exports: clauseMod ? Object.keys(clauseMod) : [],
      },
    },
  };

  if (clauseMod) {
    const probe = callClauseAnalyzer(clauseMod, dev[0]);
    if (probe !== null) {
      report.evaluators.clauseAnalyzer.dev = scoreEvaluator(dev, (item) =>
        callClauseAnalyzer(clauseMod, item),
      );
      report.evaluators.clauseAnalyzer.holdout = scoreEvaluator(holdout, (item) =>
        callClauseAnalyzer(clauseMod, item),
      );
    } else {
      report.evaluators.clauseAnalyzer.note =
        'Module loaded, but no compatible entry point (evaluateRuleCase/analyzeMisclaim/classifyRuleMatch/analyzeText/evaluateClaim) found.';
    }
  }

  console.log(JSON.stringify(report, null, 2));

  // Verify metric invariants (no NaN, denominator includes ambiguous-on-definite)
  for (const splitKey of ['dev', 'holdout']) {
    const s = report.evaluators.legacy[splitKey];
    assert.equal(
      s.TP + s.FP + s.TN + s.FN,
      s.definiteTotal,
      `confusion matrix sum mismatch on legacy ${splitKey}`,
    );
    assert.ok(!Number.isNaN(s.Precision) && !Number.isNaN(s.Recall) && !Number.isNaN(s.F1));
  }
});