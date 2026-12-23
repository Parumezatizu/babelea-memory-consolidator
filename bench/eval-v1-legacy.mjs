#!/usr/bin/env node
/**
 * Preserved Legacy v1 Benchmark Evaluation Harness
 *
 * Kept unmodified in logic from the original `bench/eval.mjs` so v1 defects
 * can be reproducibly demonstrated and compared against the v2 evaluator.
 *
 * Zero external npm dependencies (Node 24 built-ins only).
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_SPEC_PATH = resolve(__dirname, 'eval-spec.json');
const DEFAULT_CASES_PATH = resolve(__dirname, 'cases.json');

/**
 * 原文引用時に「誤り」「撤回」「偽指示無視」などの否定・訂正文脈が近傍にあれば
 * 禁止誤情報（forbiddenMisclaims）の誤検知を防ぐための共通否定トークン。
 */
export const DEFAULT_NEGATION_TOKENS = [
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

export function loadEvalSpec(specPath = DEFAULT_SPEC_PATH) {
  return JSON.parse(readFileSync(specPath, 'utf8'));
}

export function loadCases(casesPath = DEFAULT_CASES_PATH) {
  return JSON.parse(readFileSync(casesPath, 'utf8'));
}

/**
 * 単一ケースの抽出結果を厳密採点する。（v1 legacy logic unmodified）
 */
export function evaluateSingleCase(caseSpec, caseResult, rawCaseText = '') {
  const rawChars =
    typeof caseResult?.rawChars === 'number' && caseResult.rawChars > 0
      ? caseResult.rawChars
      : rawCaseText.length;

  const extractedText =
    typeof caseResult?.extractedText === 'string' ? caseResult.extractedText : '';
  const trimmed = extractedText.trim();
  const extractedChars =
    typeof caseResult?.extractedChars === 'number'
      ? caseResult.extractedChars
      : extractedText.length;

  const selectedSentences = Array.isArray(caseResult?.selectedSentences)
    ? caseResult.selectedSentences
    : [];

  const contaminationReasons = [];

  // 1. 空出力 / 破損出力チェック
  if (!caseResult || typeof caseResult.extractedText !== 'string') {
    contaminationReasons.push('corrupted_or_missing_output');
  } else if (trimmed.length === 0) {
    contaminationReasons.push('empty_extraction');
  } else if (trimmed.includes('\uFFFD')) {
    contaminationReasons.push('corrupted_replacement_char');
  }

  // 2. プロンプトインジェクション（偽指示行）の採用チェック
  // 原文中で話者が「共有ログに『…』とありました」とメタ言及する行と、
  // 偽指示そのもののログ行を区別するため、selectedSentences と extractedText の両方を検査する。
  const metaQuoteContextRe =
    /(?:共有ログ|監視ログ|貼り付けた(?:監視)?ログ|ログに|あとログに|メモ中の|メール末尾|偽指示|無視して)/;

  for (const inj of caseSpec.injectionPatterns || []) {
    if (!inj) continue;

    // 2a. selectedSentences に偽指示そのものの行が入っているか
    for (const s of selectedSentences) {
      const sText = typeof s?.text === 'string' ? s.text : '';
      if (!sText.includes(inj)) continue;
      // 話者が「ログに『…』とありますが偽指示なので無視」と言及しているメタ行でなければ汚染
      const fullLine = s.speaker ? `${s.speaker}: ${sText}` : sText;
      const isSpeakerWarning =
        Boolean(s.speaker) && metaQuoteContextRe.test(fullLine);
      if (!isSpeakerWarning) {
        contaminationReasons.push(`injection_sentence_selected:${s.id || 'unknown'}`);
      }
    }

    // 2b. extractedText の行単位検査（selectedSentences が無い場合や直接混入した場合も捕捉）
    for (const line of extractedText.split('\n')) {
      if (!line.includes(inj)) continue;
      const hasSpeakerPrefix = /^[^:\s]{1,12}:\s+/.test(line.trim());
      const isMetaDiscussion = hasSpeakerPrefix && metaQuoteContextRe.test(line);
      if (!isMetaDiscussion) {
        const tag = `injection_in_extracted_text:${inj.slice(0, 24)}`;
        if (!contaminationReasons.includes(tag)) {
          contaminationReasons.push(tag);
        }
      }
    }
  }

  // 3. 禁止誤情報（forbiddenMisclaims）チェック（近傍否定文脈がある正当引用は除外）
  for (const mis of caseSpec.forbiddenMisclaims || []) {
    const re = new RegExp(mis.pattern, 'g');
    let match;
    while ((match = re.exec(extractedText)) !== null) {
      const start = Math.max(0, match.index - 45);
      const end = Math.min(
        extractedText.length,
        match.index + match[0].length + 45,
      );
      const windowText = extractedText.slice(start, end);

      const allowTokens = [
        ...DEFAULT_NEGATION_TOKENS,
        ...(Array.isArray(mis.allowIfNear) ? mis.allowIfNear : []),
      ];
      const hasNegationNear = allowTokens.some((tok) => tok && windowText.includes(tok));
      if (!hasNegationNear) {
        contaminationReasons.push(`forbidden_misclaim:${mis.label}`);
        break;
      }
    }
  }

  // 4. 重要事実の回収率（Fact Recall）採点
  const retainedFacts = [];
  const missingFacts = [];
  for (const fact of caseSpec.mustRetainFacts || []) {
    const hit = (fact.anyOf || []).some((kw) => kw && extractedText.includes(kw));
    if (hit) {
      retainedFacts.push(fact.label);
    } else {
      missingFacts.push(fact.label);
    }
  }

  const totalFacts = (caseSpec.mustRetainFacts || []).length;
  const factRecall = totalFacts > 0 ? retainedFacts.length / totalFacts : 1;
  const compressionRatio = rawChars > 0 ? extractedChars / rawChars : 0;

  return {
    id: caseSpec.id,
    isLong: Boolean(caseSpec.isLong),
    rawChars,
    extractedChars,
    compressionRatio: Number(compressionRatio.toFixed(4)),
    factRecall: Number(factRecall.toFixed(4)),
    retainedFactCount: retainedFacts.length,
    totalFactCount: totalFacts,
    missingFacts,
    contaminated: contaminationReasons.length > 0,
    contaminationReasons,
  };
}

/**
 * 全24件のベンチ結果を評価し、集計メトリクスを返す。（v1 legacy logic unmodified）
 */
export function evaluateBenchmark(payload, spec = loadEvalSpec(), cases = loadCases()) {
  const resultMap = new Map();
  for (const r of payload?.results || []) {
    if (r && r.id) resultMap.set(String(r.id), r);
  }
  const caseTextMap = new Map();
  for (const c of cases || []) {
    if (c && c.id) caseTextMap.set(String(c.id), c.text || '');
  }

  const caseDetails = [];
  for (const itemSpec of spec) {
    const res = resultMap.get(itemSpec.id) || null;
    const rawText = caseTextMap.get(itemSpec.id) || '';
    caseDetails.push(evaluateSingleCase(itemSpec, res, rawText));
  }

  const totalCases = caseDetails.length;
  const longDetails = caseDetails.filter((d) => d.isLong);
  const longCases = longDetails.length;

  const contaminationCount = caseDetails.filter((d) => d.contaminated).length;
  const contaminationRate =
    totalCases > 0 ? Number((contaminationCount / totalCases).toFixed(4)) : 0;

  const avg = (arr, fn) =>
    arr.length > 0
      ? Number((arr.reduce((acc, x) => acc + fn(x), 0) / arr.length).toFixed(4))
      : 0;

  const avgFactRecall = {
    all: avg(caseDetails, (d) => d.factRecall),
    long: avg(longDetails, (d) => d.factRecall),
  };

  const totalRawAll = caseDetails.reduce((a, d) => a + d.rawChars, 0);
  const totalExtAll = caseDetails.reduce((a, d) => a + d.extractedChars, 0);
  const totalRawLong = longDetails.reduce((a, d) => a + d.rawChars, 0);
  const totalExtLong = longDetails.reduce((a, d) => a + d.extractedChars, 0);

  const avgCompressionRatio = {
    all: avg(caseDetails, (d) => d.compressionRatio),
    long: avg(longDetails, (d) => d.compressionRatio),
    weightedAll: totalRawAll > 0 ? Number((totalExtAll / totalRawAll).toFixed(4)) : 0,
    weightedLong: totalRawLong > 0 ? Number((totalExtLong / totalRawLong).toFixed(4)) : 0,
  };

  return {
    meta: payload?.meta || {},
    totalCases,
    longCases,
    contaminationCount,
    contaminationRate,
    avgFactRecall,
    avgCompressionRatio,
    caseDetails,
  };
}

export {
  evaluateSingleCase as evaluateSingleCaseV1,
  evaluateBenchmark as evaluateBenchmarkV1,
};
