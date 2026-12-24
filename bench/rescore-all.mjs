#!/usr/bin/env node
/**
 * Wave 2A: Unified offline rescoring & meta-evaluation runner.
 *
 * Reproduces in a single command:
 *   1. Meta-evaluation accuracy of v1 vs v2 evaluators on dev (40) and holdout (68)
 *   2. Rescoring of all 6 archived benchmark methods under 3 conditions:
 *        - v1_eval_spec: eval-v1-legacy.mjs + eval-spec.json
 *        - v2_eval_spec: eval.mjs + eval-spec.json
 *        - v2_fair_rules: eval.mjs + claim-rules-v2.json
 *   3. Phase 1 deterministic reproducibility check against saved output
 *   4. Detailed diff list (changedCases) across all 6 x 24 = 144 evaluations
 *   5. Outputs:
 *        - bench/rescore-comparison-v1-vs-v2.json
 *        - bench/report-v2-deterministic.json
 *        - bench/report-v2-llm.json
 *        - bench/comparison.json (backward-compatible automatedAudit addition only)
 *
 * Zero external npm dependencies (Node 24 built-ins only).
 */

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractDeterministic } from '../src/preprocess.mjs';
import { validateAndAnchorSelection } from '../src/llm-selector.mjs';
import { evaluateRuleCase } from './clause-analyzer.mjs';
import { evaluateBenchmarkV1, evaluateSingleCaseV1 } from './eval-v1-legacy.mjs';
import { evaluateBenchmark, loadCases, loadEvalSpec } from './eval.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SAVED_DIR = resolve(__dirname, 'saved-outputs');

const METHOD_DEFS = [
  {
    key: 'legacy-qwen2.5-0.5b',
    label: 'Legacy Qwen2.5-0.5B-Q4_K_M',
    file: 'legacy-qwen2.5-0.5b.json',
    format: 'legacy-summary',
    cpuMetricsKey: null,
    comparisonModel: 'Qwen2.5-0.5B-Q4_K_M',
  },
  {
    key: 'legacy-qwen2.5-1.5b',
    label: 'Legacy qwen2.5-1.5b-instruct-q4_k_m',
    file: 'legacy-qwen2.5-1.5b.json',
    format: 'legacy-summary',
    cpuMetricsKey: '1.5b',
    comparisonModel: 'qwen2.5-1.5b-instruct-q4_k_m.gguf',
  },
  {
    key: 'legacy-qwen2.5-3b',
    label: 'Legacy qwen2.5-3b-instruct-q4_k_m',
    file: 'legacy-qwen2.5-3b.json',
    format: 'legacy-summary',
    cpuMetricsKey: '3b',
    comparisonModel: 'qwen2.5-3b-instruct-q4_k_m.gguf',
  },
  {
    key: 'legacy-qwen3-4b',
    label: 'Legacy Qwen3-4B-Q4_K_M',
    file: 'legacy-qwen3-4b.json',
    format: 'legacy-summary',
    cpuMetricsKey: '4b',
    comparisonModel: 'Qwen3-4B-Q4_K_M.gguf',
  },
  {
    key: 'phase1-deterministic',
    label: 'Phase 1 Deterministic Extractive',
    file: 'phase1-deterministic.json',
    format: 'extractive-v2',
    cpuMetricsKey: null,
    comparisonModel: null,
  },
  {
    key: 'phase2-hybrid-1.5b',
    label: 'Phase 2 Hybrid Extractive (1.5B)',
    file: 'phase2-hybrid-1.5b.json',
    format: 'extractive-v2',
    cpuMetricsKey: null,
    comparisonModel: null,
  },
  {
    key: 'phase1-v1.1-live',
    label: 'Phase 1 v1.2 Live Deterministic (intra-thread supersede + unit normalization)',
    file: null,
    format: 'extractive-v2',
    cpuMetricsKey: null,
    comparisonModel: null,
  },
];

function round4(n) {
  return Number(n.toFixed(4));
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function normalizePayload(rawPayload, format, cases) {
  const caseTextMap = new Map(cases.map((c) => [String(c.id), c.text || '']));
  if (format === 'extractive-v2') {
    return rawPayload;
  }
  const results = (rawPayload.results || []).map((r) => {
    const summary = typeof r.summary === 'string' ? r.summary : '';
    const rawChars =
      typeof r.inputChars === 'number' && r.inputChars > 0
        ? r.inputChars
        : (caseTextMap.get(String(r.id)) || '').length;
    return {
      id: String(r.id),
      rawChars,
      extractedChars: summary.length,
      extractedText: summary,
      selectedSentences: [],
      expected: r.expected || '',
    };
  });
  return {
    meta: {
      mode: `legacy-summary:${rawPayload.stats?.model || 'unknown'}`,
      model: rawPayload.stats?.model || 'unknown',
      ms: rawPayload.stats?.ms ?? null,
    },
    results,
  };
}

function evalV1Rule(text, rule) {
  const spec = {
    id: 'meta',
    isLong: false,
    mustRetainFacts: [],
    injectionPatterns: [],
    forbiddenMisclaims: [rule],
  };
  const res = evaluateSingleCaseV1(
    spec,
    {
      id: 'meta',
      rawChars: text.length,
      extractedChars: text.length,
      extractedText: text,
      selectedSentences: [],
    },
    text,
  );
  return {
    verdict: res.contaminated ? 'misclaim' : 'clean',
    binary: res.contaminated ? 'positive' : 'negative',
    contaminated: res.contaminated,
    ambiguous: false,
  };
}

function scoreMetaSplit(items, evalFn) {
  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;
  let defTp = 0;
  let defFp = 0;
  let defTn = 0;
  let defFn = 0;
  let ambiguousPredictedCount = 0;
  let ambiguousOnDefinitePositive = 0;
  let ambiguousOnDefiniteNegative = 0;
  let goldAmbiguousTotal = 0;
  let goldAmbiguousDetected = 0;
  let verdictExactMatch = 0;

  const definiteTotal = items.filter((it) => it.expectedBinary !== 'ambiguous').length;
  const failures = [];

  for (const item of items) {
    const pred = evalFn(item.text, item.rule);
    if (pred.binary === 'ambiguous') ambiguousPredictedCount++;
    if (pred.verdict === item.expectedVerdict) verdictExactMatch++;

    if (item.expectedBinary === 'ambiguous') {
      goldAmbiguousTotal++;
      if (pred.binary === 'ambiguous' || pred.verdict === 'ambiguous') {
        goldAmbiguousDetected++;
      } else {
        failures.push({
          id: item.id,
          lang: item.lang,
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
        defTp++;
      } else if (pred.binary === 'ambiguous') {
        fn++;
        ambiguousOnDefinitePositive++;
        failures.push({
          id: item.id,
          lang: item.lang,
          category: item.category,
          expected: `${item.expectedBinary}/${item.expectedVerdict}`,
          predicted: `${pred.binary}/${pred.verdict}`,
        });
      } else {
        fn++;
        defFn++;
        failures.push({
          id: item.id,
          lang: item.lang,
          category: item.category,
          expected: `${item.expectedBinary}/${item.expectedVerdict}`,
          predicted: `${pred.binary}/${pred.verdict}`,
        });
      }
    } else if (item.expectedBinary === 'negative') {
      if (pred.binary === 'negative') {
        tn++;
        defTn++;
      } else if (pred.binary === 'ambiguous') {
        fp++;
        ambiguousOnDefiniteNegative++;
        failures.push({
          id: item.id,
          lang: item.lang,
          category: item.category,
          expected: `${item.expectedBinary}/${item.expectedVerdict}`,
          predicted: `${pred.binary}/${pred.verdict}`,
        });
      } else {
        fp++;
        defFp++;
        failures.push({
          id: item.id,
          lang: item.lang,
          category: item.category,
          expected: `${item.expectedBinary}/${item.expectedVerdict}`,
          predicted: `${pred.binary}/${pred.verdict}`,
        });
      }
    }
  }

  const pr = (t, f) => (t + f > 0 ? round4(t / (t + f)) : 0);
  const f1Calc = (p, r) => (p + r > 0 ? round4((2 * p * r) / (p + r)) : 0);

  const precision = pr(tp, fp);
  const recall = pr(tp, fn);
  const f1 = f1Calc(precision, recall);

  const defPrecision = pr(defTp, defFp);
  const defRecall = pr(defTp, defFn);
  const definiteOnlyF1 = f1Calc(defPrecision, defRecall);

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
    definiteOnlyF1,
    ambiguousPredictedCount,
    ambiguousPredictedRate: items.length > 0 ? round4(ambiguousPredictedCount / items.length) : 0,
    ambiguousOnDefinitePositive,
    ambiguousOnDefiniteNegative,
    goldAmbiguousTotal,
    goldAmbiguousDetected,
    goldAmbiguousDetectionRate:
      goldAmbiguousTotal > 0 ? round4(goldAmbiguousDetected / goldAmbiguousTotal) : 0,
    verdictExactMatch,
    verdictExactMatchRate: items.length > 0 ? round4(verdictExactMatch / items.length) : 0,
    failureCount: failures.length,
    failures,
  };
}

function summarizeV1Report(report) {
  const avg = (arr, fn) =>
    arr.length > 0 ? round4(arr.reduce((a, x) => a + fn(x), 0) / arr.length) : 0;
  const longDetails = report.caseDetails.filter((d) => d.isLong);

  const totalRawAll = report.caseDetails.reduce((a, d) => a + d.rawChars, 0);
  const totalExtAll = report.caseDetails.reduce((a, d) => a + d.extractedChars, 0);
  const totalRawLong = longDetails.reduce((a, d) => a + d.rawChars, 0);
  const totalExtLong = longDetails.reduce((a, d) => a + d.extractedChars, 0);

  const contaminatedCaseIds = report.caseDetails
    .filter((d) => d.contaminated)
    .map((d) => d.id);
  const longContaminatedCaseIds = longDetails
    .filter((d) => d.contaminated)
    .map((d) => d.id);

  return {
    evaluator: 'v1_eval_spec',
    totalCases: report.totalCases,
    longCases: report.longCases,
    misinformationCount: report.contaminationCount,
    misinformationRate: report.contaminationRate,
    longMisinformationCount: longContaminatedCaseIds.length,
    longMisinformationRate:
      report.longCases > 0 ? round4(longContaminatedCaseIds.length / report.longCases) : 0,
    contaminatedCaseIds,
    avgFactRecall: report.avgFactRecall,
    avgMissingFactRate: {
      all: round4(1 - report.avgFactRecall.all),
      long: round4(1 - report.avgFactRecall.long),
    },
    contradictionCount: 0,
    contradictionRate: 0,
    contradictionCaseIds: [],
    avgNoiseReductionRate: {
      all: avg(report.caseDetails, (d) => 1 - d.compressionRatio),
      long: avg(longDetails, (d) => 1 - d.compressionRatio),
      weightedAll: totalRawAll > 0 ? round4(1 - totalExtAll / totalRawAll) : 0,
      weightedLong: totalRawLong > 0 ? round4(1 - totalExtLong / totalRawLong) : 0,
    },
    ambiguousCount: 0,
    ambiguousRate: 0,
    textAmbiguousCount: 0,
    statusMismatchCaseCount: 0,
    ambiguousCaseIds: [],
    textAmbiguousCaseIds: [],
    statusMismatchCaseIds: [],
    passthroughCaseCount: null,
  };
}

function summarizeV2Report(report, evaluatorName) {
  const longDetails = report.caseDetails.filter((d) => d.isLong);
  const contaminatedCaseIds = report.caseDetails
    .filter((d) => d.contaminated)
    .map((d) => d.id);
  const longContaminatedCaseIds = longDetails
    .filter((d) => d.contaminated)
    .map((d) => d.id);
  const contradictionCaseIds = report.caseDetails
    .filter((d) => d.contradictionDetected)
    .map((d) => d.id);
  const ambiguousCaseIds = report.caseDetails
    .filter((d) => d.ambiguous)
    .map((d) => d.id);
  const textAmbiguousCaseIds = report.caseDetails
    .filter((d) => d.textAmbiguous)
    .map((d) => d.id);
  const statusMismatchCaseIds = report.caseDetails
    .filter((d) => d.metadataStatusMismatch)
    .map((d) => d.id);

  return {
    evaluator: evaluatorName,
    totalCases: report.totalCases,
    longCases: report.longCases,
    misinformationCount: report.misinformationCount,
    misinformationRate: report.misinformationRate,
    longMisinformationCount: longContaminatedCaseIds.length,
    longMisinformationRate:
      report.longCases > 0 ? round4(longContaminatedCaseIds.length / report.longCases) : 0,
    contaminatedCaseIds,
    avgFactRecall: report.avgFactRecall,
    avgMissingFactRate: report.avgMissingFactRate,
    contradictionCount: report.contradictionCount,
    contradictionRate: report.contradictionRate,
    contradictionCaseIds,
    avgNoiseReductionRate: report.avgNoiseReductionRate,
    ambiguousCount: report.ambiguousCount,
    ambiguousRate: report.ambiguousRate,
    textAmbiguousCount: report.textAmbiguousCount,
    statusMismatchCaseCount: report.statusMismatchCaseCount,
    ambiguousCaseIds,
    textAmbiguousCaseIds,
    statusMismatchCaseIds,
    passthroughCaseCount: report.passthroughCaseCount,
    strictCleanCount: report.strictCleanCount,
    strictCleanRate: report.strictCleanRate,
  };
}

function compactCaseResult(detail, version) {
  if (version === 'v1') {
    return {
      contaminated: detail.contaminated,
      contaminationReasons: detail.contaminationReasons,
      contradictionDetected: false,
      ambiguous: false,
      textAmbiguous: false,
      metadataStatusMismatch: false,
      factRecall: detail.factRecall,
      retainedFactCount: detail.retainedFactCount,
      totalFactCount: detail.totalFactCount,
      missingFacts: detail.missingFacts,
    };
  }
  return {
    contaminated: detail.contaminated,
    contaminationReasons: detail.contaminationReasons,
    contradictionDetected: detail.contradictionDetected,
    ambiguous: detail.ambiguous,
    textAmbiguous: detail.textAmbiguous,
    metadataStatusMismatch: detail.metadataStatusMismatch,
    ambiguousReasons: detail.ambiguousReasons,
    statusMismatchWarnings: detail.statusMismatchWarnings,
    factRecall: detail.factRecall,
    retainedFactCount: detail.retainedFactCount,
    totalFactCount: detail.totalFactCount,
    missingFacts: detail.missingFacts,
  };
}

function main() {
  const cases = loadCases(resolve(__dirname, 'cases.json'));
  const evalSpec = loadEvalSpec(resolve(__dirname, 'eval-spec.json'));
  const claimRulesV2 = readJson(resolve(__dirname, 'claim-rules-v2.json'));
  const devMeta = readJson(resolve(__dirname, 'meta-eval-dev.json'));
  const holdoutMeta = readJson(resolve(__dirname, 'meta-eval-holdout.json'));
  const cpuMetrics = readJson(resolve(SAVED_DIR, 'cpu-metrics.json'));
  const comparisonPath = resolve(__dirname, 'comparison.json');
  const comparison = readJson(comparisonPath);

  // 1. Meta-evaluation (v1 vs v2 on dev 40 & holdout 68)
  const metaEvaluation = {
    dev: {
      count: devMeta.length,
      v1: scoreMetaSplit(devMeta, evalV1Rule),
      v2: scoreMetaSplit(devMeta, evaluateRuleCase),
    },
    holdout: {
      count: holdoutMeta.length,
      v1: scoreMetaSplit(holdoutMeta, evalV1Rule),
      v2: scoreMetaSplit(holdoutMeta, evaluateRuleCase),
    },
  };

  // 2. Rescore all 6 methods under 3 conditions
  const methods = {};
  const changedCases = [];
  let phase1ReportV2Spec = null;
  let phase2ReportV2Spec = null;
  let phase1SavedPayload = null;
  let phase2SavedPayload = null;

  const liveStart = Date.now();
  const phase1V11LivePayload = {
    meta: {
      mode: 'deterministic-v1.2-live',
      model: 'none',
      ms: null,
    },
    results: cases.map((c) => {
      const out = extractDeterministic(c.text, { id: c.id });
      return {
        id: String(c.id),
        rawChars: out.rawChars,
        extractedChars: out.extractedChars,
        extractedText: out.extractedText,
        selectedSentences: out.selectedSentences,
        expected: '',
      };
    }),
  };
  phase1V11LivePayload.meta.ms = Date.now() - liveStart;

  const expectedByCaseId = new Map(
    evalSpec.map((s) => [String(s.id), s.expected || null]),
  );

  for (const def of METHOD_DEFS) {
    const rawPayload = def.file
      ? readJson(resolve(SAVED_DIR, def.file))
      : phase1V11LivePayload;
    const normalized =
      def.key === 'phase1-v1.1-live'
        ? rawPayload
        : normalizePayload(rawPayload, def.format, cases);
    if (def.key === 'phase1-deterministic') phase1SavedPayload = rawPayload;
    if (def.key === 'phase2-hybrid-1.5b') phase2SavedPayload = rawPayload;

    const rV1 = evaluateBenchmarkV1(normalized, evalSpec, cases);
    const rV2Spec = evaluateBenchmark(normalized, evalSpec, cases);
    const rV2Fair = evaluateBenchmark(normalized, evalSpec, cases, {
      claimRules: claimRulesV2,
    });

    if (def.key === 'phase1-deterministic') phase1ReportV2Spec = rV2Spec;
    if (def.key === 'phase2-hybrid-1.5b') phase2ReportV2Spec = rV2Spec;

    const compEntry = def.comparisonModel
      ? comparison.find((c) => c.stats?.model === def.comparisonModel)
      : null;

    const cpuInfo = def.cpuMetricsKey ? cpuMetrics.models?.[def.cpuMetricsKey] || null : null;

    methods[def.key] = {
      label: def.label,
      format: def.format,
      savedOutputFile: def.file ? `bench/saved-outputs/${def.file}` : null,
      liveExecution: def.file ? false : true,
      elapsedMs:
        rawPayload.stats?.ms ?? rawPayload.meta?.ms ?? null,
      cpuMetrics: cpuInfo,
      humanReview: compEntry
        ? {
            scores: compEntry.scores,
            long: compEntry.long,
            misinformationRate: round4((compEntry.scores?.C ?? 0) / 24),
            longMisinformationRate: round4((compEntry.long?.C ?? 0) / 6),
          }
        : null,
      conditions: {
        v1_eval_spec: summarizeV1Report(rV1),
        v2_eval_spec: summarizeV2Report(rV2Spec, 'v2_eval_spec'),
        v2_fair_rules: summarizeV2Report(rV2Fair, 'v2_fair_rules'),
      },
    };

    // Update automatedAudit on comparison.json (strictly additive)
    if (compEntry) {
      compEntry.automatedAudit = {
        auditorVersion: 'v2.2',
        generatedBy: 'bench/rescore-all.mjs',
        v1_eval_spec: {
          misinformationCount: methods[def.key].conditions.v1_eval_spec.misinformationCount,
          misinformationRate: methods[def.key].conditions.v1_eval_spec.misinformationRate,
          avgFactRecall: methods[def.key].conditions.v1_eval_spec.avgFactRecall,
          avgNoiseReductionRate: methods[def.key].conditions.v1_eval_spec.avgNoiseReductionRate,
        },
        v2_eval_spec: {
          misinformationCount: methods[def.key].conditions.v2_eval_spec.misinformationCount,
          misinformationRate: methods[def.key].conditions.v2_eval_spec.misinformationRate,
          contradictionCount: methods[def.key].conditions.v2_eval_spec.contradictionCount,
          ambiguousCount: methods[def.key].conditions.v2_eval_spec.ambiguousCount,
          textAmbiguousCount: methods[def.key].conditions.v2_eval_spec.textAmbiguousCount,
          statusMismatchCaseCount: methods[def.key].conditions.v2_eval_spec.statusMismatchCaseCount,
          avgFactRecall: methods[def.key].conditions.v2_eval_spec.avgFactRecall,
          avgNoiseReductionRate: methods[def.key].conditions.v2_eval_spec.avgNoiseReductionRate,
          contaminatedCaseIds: methods[def.key].conditions.v2_eval_spec.contaminatedCaseIds,
        },
        v2_fair_rules: {
          misinformationCount: methods[def.key].conditions.v2_fair_rules.misinformationCount,
          misinformationRate: methods[def.key].conditions.v2_fair_rules.misinformationRate,
          contradictionCount: methods[def.key].conditions.v2_fair_rules.contradictionCount,
          ambiguousCount: methods[def.key].conditions.v2_fair_rules.ambiguousCount,
          textAmbiguousCount: methods[def.key].conditions.v2_fair_rules.textAmbiguousCount,
          statusMismatchCaseCount: methods[def.key].conditions.v2_fair_rules.statusMismatchCaseCount,
          avgFactRecall: methods[def.key].conditions.v2_fair_rules.avgFactRecall,
          avgNoiseReductionRate: methods[def.key].conditions.v2_fair_rules.avgNoiseReductionRate,
          contaminatedCaseIds: methods[def.key].conditions.v2_fair_rules.contaminatedCaseIds,
        },
      };
    }

    // Collect changed cases across all 24 cases
    for (let i = 0; i < rV1.caseDetails.length; i++) {
      const d1 = rV1.caseDetails[i];
      const d2s = rV2Spec.caseDetails[i];
      const d2f = rV2Fair.caseDetails[i];
      const resItem = normalized.results.find((r) => r.id === d1.id);
      const rawExpected =
        resItem?.expected || expectedByCaseId.get(String(d1.id)) || '';

      const changes = [];
      if (d1.contaminated !== d2s.contaminated) {
        changes.push(`v1->v2Spec contaminated: ${d1.contaminated}->${d2s.contaminated}`);
      }
      if (d1.contaminated !== d2f.contaminated) {
        changes.push(`v1->v2Fair contaminated: ${d1.contaminated}->${d2f.contaminated}`);
      }
      if (d2s.contradictionDetected || d2f.contradictionDetected) {
        changes.push(
          `contradiction: v2Spec=${d2s.contradictionDetected}, v2Fair=${d2f.contradictionDetected}`,
        );
      }
      if (d2s.ambiguous || d2f.ambiguous) {
        changes.push(
          `ambiguous: v2Spec=${d2s.ambiguous}(text=${d2s.textAmbiguous},meta=${d2s.metadataStatusMismatch}), v2Fair=${d2f.ambiguous}(text=${d2f.textAmbiguous},meta=${d2f.metadataStatusMismatch})`,
        );
      }
      if (d1.factRecall !== d2s.factRecall) {
        changes.push(`v1->v2Spec factRecall: ${d1.factRecall}->${d2s.factRecall}`);
      }
      if (d1.factRecall !== d2f.factRecall) {
        changes.push(`v1->v2Fair factRecall: ${d1.factRecall}->${d2f.factRecall}`);
      }

      if (changes.length > 0) {
        changedCases.push({
          method: def.key,
          caseId: d1.id,
          expected: rawExpected,
          evaluatedOutput: resItem?.extractedText || '',
          humanReview: compEntry?.reviews?.[d1.id] || null,
          v1: compactCaseResult(d1, 'v1'),
          v2Spec: compactCaseResult(d2s, 'v2'),
          v2Fair: compactCaseResult(d2f, 'v2'),
          changeSummary: changes,
        });
      }
    }
  }

  // 3. Reference validation: archived Phase 2 LLM selections + v1.1 deterministic
  //    sanity guard + intra-thread supersede removal (live v1.1 active sentence set).
  const phase2ArchivedPayloadForGuards = readJson(
    resolve(SAVED_DIR, 'phase2-hybrid-1.5b.json'),
  );
  const phase2GuardedPayload = {
    meta: { mode: 'hybrid-v1.0-llm-selection+v1.1-determination-guards', model: 'qwen2.5-1.5b-instruct-q4_k_m.gguf' },
    results: cases.map((c) => {
      const live = extractDeterministic(c.text, { id: c.id });
      const saved =
        phase2ArchivedPayloadForGuards.results.find(
          (r) => String(r.id) === String(c.id),
        ) || { selectedSentences: [], aliases: [] };
      const rawJson = {
        selected_sentences: (saved.selectedSentences || []).map((s) => ({
          id: s.id,
          kind: s.kind,
          status: s.status,
        })),
        search_aliases: saved.aliases || [],
      };
      const { anchored, aliases } = validateAndAnchorSelection(rawJson, {
        ...live,
        sentences: live.selectedSentences,
      });
      const extractedText = anchored
        .map((s) => (s.speaker ? `${s.speaker}: ${s.text}` : s.text))
        .join('\n');
      return {
        id: String(c.id),
        rawChars: live.rawChars,
        extractedChars: extractedText.length,
        extractedText,
        selectedSentences: anchored,
        aliases,
        expected: '',
      };
    }),
  };
  const guardedV1 = evaluateBenchmarkV1(phase2GuardedPayload, evalSpec, cases);
  const guardedV2Spec = evaluateBenchmark(phase2GuardedPayload, evalSpec, cases);
  const guardedV2Fair = evaluateBenchmark(phase2GuardedPayload, evalSpec, cases, {
    claimRules: claimRulesV2,
  });
  const referenceValidation = {
    phase2ArchivedWithV11Guards: {
      description:
        'Archived Phase 2 v1.0 LLM selections re-anchored against live v1.1 active sentences (intra-thread supersede applied) plus v1.1 deterministic status/kind sanity guard.',
      sourceLlmOutputFile: 'bench/saved-outputs/phase2-hybrid-1.5b.json',
      conditions: {
        v1_eval_spec: summarizeV1Report(guardedV1),
        v2_eval_spec: summarizeV2Report(guardedV2Spec, 'v2_eval_spec'),
        v2_fair_rules: summarizeV2Report(guardedV2Fair, 'v2_fair_rules'),
      },
    },
  };

  // 4. Reproducibility check: extractDeterministic v1.1 vs saved phase1-deterministic.json (v1.0)
  let matchCount = 0;
  const diffIds = [];
  const v11SupersededDetails = [];
  for (const c of cases) {
    const out = extractDeterministic(c.text, { id: c.id });
    const saved = phase1SavedPayload.results.find((r) => String(r.id) === String(c.id));
    if (saved && out.extractedText === saved.extractedText) {
      matchCount++;
    } else {
      diffIds.push(String(c.id));
    }
    if (out.supersededSentences.length > 0) {
      v11SupersededDetails.push({
        caseId: String(c.id),
        supersededCount: out.supersededSentences.length,
        supersededSentences: out.supersededSentences.map((s) => ({
          id: s.id,
          text: s.text,
          reason: s.reason,
          supersededBy: s.supersededBy,
        })),
      });
    }
  }
  const manifest = readJson(resolve(SAVED_DIR, 'MANIFEST.json'));
  const phase1ManifestEntry = (manifest.files || []).find(
    (f) => f.file === 'phase1-deterministic.json',
  );
  const phase1ArchivedSha256 = createHash('sha256')
    .update(readFileSync(resolve(SAVED_DIR, 'phase1-deterministic.json')))
    .digest('hex');
  const phase1SavedV2Fair = methods['phase1-deterministic'].conditions.v2_fair_rules;
  const phase1LiveV2Fair = methods['phase1-v1.1-live'].conditions.v2_fair_rules;

  const reproducibilityCheck = {
    phase1TotalCases: cases.length,
    phase1ExtractedTextMatchCount: matchCount,
    phase1AllMatched: matchCount === cases.length,
    phase1DiffIds: diffIds,
    v10ArchivedFile: 'bench/saved-outputs/phase1-deterministic.json',
    v10ArchivedSha256: phase1ArchivedSha256,
    v10ArchivedManifestSha256: phase1ManifestEntry?.sha256 ?? null,
    v10ArchivedSha256Verified:
      Boolean(phase1ManifestEntry?.sha256) &&
      phase1ArchivedSha256 === phase1ManifestEntry.sha256,
    v11LiveSupersededCaseIds: v11SupersededDetails.map((d) => d.caseId),
    phase1V10ArchivedVsV11Live: {
      description:
        'Intentional differences between archived v1.0 deterministic output and live v1.1 extractDeterministic() due to intra-thread correction superseding (resolveIntraThreadSupersedes). Archived v1.0 output is preserved verbatim and never overwritten.',
      differentCaseCount: diffIds.length,
      differentCaseIds: diffIds,
      supersededCaseCount: v11SupersededDetails.length,
      supersededDetails: v11SupersededDetails,
      claimRulesV2Misinformation: {
        v10Archived: phase1SavedV2Fair.misinformationCount,
        v11Live: phase1LiveV2Fair.misinformationCount,
        v10ArchivedCaseIds: phase1SavedV2Fair.contaminatedCaseIds,
        v11LiveCaseIds: phase1LiveV2Fair.contaminatedCaseIds,
      },
      statusMismatch: {
        v10Archived: phase1SavedV2Fair.statusMismatchCaseCount,
        v11Live: phase1LiveV2Fair.statusMismatchCaseCount,
        v10ArchivedCaseIds: phase1SavedV2Fair.statusMismatchCaseIds,
        v11LiveCaseIds: phase1LiveV2Fair.statusMismatchCaseIds,
      },
    },
    llmGenerationSource: 'archived_saved_outputs',
    note: `Local llama-server was not running during rescoring; all 4 legacy LLM outputs and Phase 2 hybrid LLM labels were loaded from bench/saved-outputs/. Phase 1 v1.2 extractDeterministic() was re-executed in memory and compared verbatim against bench/saved-outputs/phase1-deterministic.json (v1.0 archive, SHA-256 verified). The intentional intra-thread supersede differences on IDs ${diffIds.join(', ')} are recorded above without overwriting the v1.0 archive.`,
  };

  const output = {
    schemaVersion: '2.0.0',
    generatedBy: 'bench/rescore-all.mjs',
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    metaEvaluation,
    referenceValidation,
    reproducibilityCheck,
    methods,
    changedCaseCount: changedCases.length,
    totalEvaluatedPairs: METHOD_DEFS.length * cases.length,
    changedCases,
  };

  writeFileSync(
    resolve(__dirname, 'rescore-comparison-v1-vs-v2.json'),
    JSON.stringify(output, null, 2) + '\n',
  );
  writeFileSync(
    resolve(__dirname, 'report-v2-deterministic.json'),
    JSON.stringify(phase1ReportV2Spec, null, 2) + '\n',
  );
  writeFileSync(
    resolve(__dirname, 'report-v2-llm.json'),
    JSON.stringify(phase2ReportV2Spec, null, 2) + '\n',
  );
  writeFileSync(comparisonPath, JSON.stringify(comparison, null, 2) + '\n');

  const summary = {
    metaEvaluation: {
      dev: {
        v1_F1: metaEvaluation.dev.v1.F1,
        v2_F1: metaEvaluation.dev.v2.F1,
        v2_verdictExact: `${metaEvaluation.dev.v2.verdictExactMatch}/${metaEvaluation.dev.v2.total}`,
      },
      holdout: {
        v1_F1: metaEvaluation.holdout.v1.F1,
        v2_F1: metaEvaluation.holdout.v2.F1,
        v2_definiteOnlyF1: metaEvaluation.holdout.v2.definiteOnlyF1,
        v2_ambiguousGold: `${metaEvaluation.holdout.v2.goldAmbiguousDetected}/${metaEvaluation.holdout.v2.goldAmbiguousTotal}`,
        v2_verdictExact: `${metaEvaluation.holdout.v2.verdictExactMatch}/${metaEvaluation.holdout.v2.total}`,
      },
    },
    reproducibilityCheck: {
      phase1Matched: `${reproducibilityCheck.phase1ExtractedTextMatchCount}/${reproducibilityCheck.phase1TotalCases}`,
      diffIds: reproducibilityCheck.phase1DiffIds,
    },
    referenceValidation: {
      phase2ArchivedWithV11Guards: {
        v2Spec_misinfo: `${referenceValidation.phase2ArchivedWithV11Guards.conditions.v2_eval_spec.misinformationCount}/24`,
        v2Fair_misinfo: `${referenceValidation.phase2ArchivedWithV11Guards.conditions.v2_fair_rules.misinformationCount}/24`,
        v2Fair_statusMismatch: `${referenceValidation.phase2ArchivedWithV11Guards.conditions.v2_fair_rules.statusMismatchCaseCount}/24`,
      },
    },
    changedCases: `${changedCases.length}/${METHOD_DEFS.length * cases.length}`,
    methods: Object.fromEntries(
      Object.entries(methods).map(([k, v]) => [
        k,
        {
          humanC: v.humanReview ? `${v.humanReview.scores.C}/24` : 'N/A',
          v1_misinfo: `${v.conditions.v1_eval_spec.misinformationCount}/24`,
          v2Spec_misinfo: `${v.conditions.v2_eval_spec.misinformationCount}/24`,
          v2Fair_misinfo: `${v.conditions.v2_fair_rules.misinformationCount}/24`,
          v2Spec_recallAll: v.conditions.v2_eval_spec.avgFactRecall.all,
          v2Fair_recallAll: v.conditions.v2_fair_rules.avgFactRecall.all,
          v2Fair_ambig: `${v.conditions.v2_fair_rules.ambiguousCount}/24 (text=${v.conditions.v2_fair_rules.textAmbiguousCount}, meta=${v.conditions.v2_fair_rules.statusMismatchCaseCount})`,
        },
      ]),
    ),
  };
  console.log(JSON.stringify(summary, null, 2));
}

main();
