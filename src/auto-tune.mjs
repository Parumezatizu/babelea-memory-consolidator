/**
 * Phase 4: Self-Evaluation & Auto-Tuning via `babelea tune`
 *
 * 整理済みエピソード（episodes-meta.json）から自動で検索テスト問題集（QA JSONL）を生成し、
 * 本家 Babelea の `babelea tune` を実行して検索パラメータ（BpackTuningProfile）を自己最適化する。
 *
 * 生成するテストケース:
 * 1. Positive QA: 決定事項・設定値・制約の文から「主語/キーワード」を質問化し、
 *    具体的な値や結論を expected_substrings として設定
 * 2. Negative QA (expect_abstain: true): ストア内に存在しない架空トピックへの質問
 *    → 0トークン・パススルー（無関係ノイズを出さないこと）も同時に最適化
 */

import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runBabeleaTune, DEFAULT_BABELEA_BIN } from './babelea-bridge.mjs';
import { getEpisodesDbPath, loadEpisodesFromDb } from './episodes-db.mjs';

const NEGATIVE_QUERIES = [
  '量子冷凍マグロ輸送プロトコルの暗号鍵長は？',
  '火星コロニー第9区画の酸素バルブ規格は？',
  '未登録システムZetaX999のデプロイ承認者は？',
  '架空モジュールQv42のキャッシュTTLは？',
];

function extractTargetTokens(text) {
  const targets = [];
  // 具体的な数値＋単位、バージョン、ポート、パス、識別子などを優先抽出
  const patterns = [
    /\d{1,5}(?:秒|分|時間|日|件|名|回|%|万円|千円|MB|GB|万行|サービス|段階|営業日)/g,
    /\d{1,2}月\d{1,2}日(?:\d{1,2}時)?/g,
    /\b\d+\.\d+(?:\.\d+)?\b/g,
    /(?:\/[a-zA-Z0-9._-]+){2,}/g,
    /\b[a-zA-Z][a-zA-Z0-9_-]{3,24}\b/g,
    /\b\d{3,5}\b/g,
  ];
  const seen = new Set();
  for (const re of patterns) {
    for (const m of text.matchAll(re)) {
      const val = m[0];
      if (seen.has(val)) continue;
      seen.add(val);
      targets.push(val);
    }
  }
  return targets;
}

function extractQueryTerms(text, excludeSet) {
  // 日本語の名詞句（漢字/カタカナ連続2〜10文字）または英数字語を抽出
  const terms = [];
  const seen = new Set();
  const re = /[\u4e00-\u9fff\u30a0-\u30ff]{2,10}|[A-Za-z][A-Za-z0-9_-]{2,16}/g;
  const stop = new Set([
    '確認', '変更', '実施', '予定', '対応', '記録', '今回', '現在', '当初',
    '了解', '説明', '共有', '担当者', '検証', '本番', '開発', '問題', '場合',
    'User', 'Assistant', 'HTTP', 'JSON',
  ]);
  for (const m of text.matchAll(re)) {
    const w = m[0];
    if (stop.has(w) || excludeSet.has(w) || seen.has(w)) continue;
    seen.add(w);
    terms.push(w);
    if (terms.length >= 4) break;
  }
  return terms;
}

/**
 * 隔離ストアの episodes-meta.json から QA JSONL を自動生成する。
 */
export function generateQaCasesFromStore(storeDir, { maxPositive = 24, maxNegative = 4 } = {}) {
  const dbPath = getEpisodesDbPath(storeDir);
  const metaPath = join(storeDir, 'episodes-meta.json');
  if (!existsSync(dbPath) && !existsSync(metaPath)) {
    throw new Error(`episodes store not found in ${storeDir}`);
  }
  const episodes = loadEpisodesFromDb(storeDir, { includeFullContext: false });

  const cases = [];
  let idx = 1;

  for (const ep of episodes) {
    if (cases.length >= maxPositive) break;
    const sents = ep.selectedSentences || [];
    for (const s of sents) {
      if (cases.length >= maxPositive) break;
      const text = String(s.text || '').trim();
      if (text.length < 15 || s.suspectedInjection) continue;
      if (s.lifecycle === 'superseded' || s.status === 'retracted') continue;

      const targets = extractTargetTokens(text);
      if (targets.length === 0) continue;

      const targetSet = new Set(targets);
      const qTerms = extractQueryTerms(text, targetSet);
      const paraphraseAliases = [
        ...(Array.isArray(ep.lexAliases) ? ep.lexAliases : []),
        ...(Array.isArray(ep.llmAliases) ? ep.llmAliases : []),
      ].filter((a) => typeof a === 'string' && a.trim().length >= 2);
      const allAliases = [...paraphraseAliases, ...(Array.isArray(ep.aliases) ? ep.aliases : [])];
      if (qTerms.length === 0 && allAliases.length === 0) continue;

      const queryKeywords = [...qTerms.slice(0, 3), ...allAliases.slice(0, 1)];
      const query = `${queryKeywords.join(' ')} についての決定・設定値は？`;

      cases.push({
        id: `auto-pos-${idx++}`,
        query,
        expected_substrings: targets.slice(0, 3),
        expect_abstain: false,
      });

      if (cases.length < maxPositive && paraphraseAliases.length > 0) {
        cases.push({
          id: `auto-para-${idx++}`,
          query: paraphraseAliases[0].trim(),
          expected_substrings: targets.slice(0, 2),
          expect_abstain: false,
        });
      }
      break; // 1エピソードから代表1〜2問を生成して多様性を保つ
    }
  }

  for (let i = 0; i < Math.min(maxNegative, NEGATIVE_QUERIES.length); i++) {
    cases.push({
      id: `auto-neg-${i + 1}`,
      query: NEGATIVE_QUERIES[i],
      expected_substrings: [],
      expect_abstain: true,
    });
  }

  return cases;
}

/**
 * 自動QA生成 → JSONL保存 → 本家 `babelea tune` 実行までを一気通貫で行う。
 */
export function runSelfOptimization(storeDir, {
  babeleaBin = DEFAULT_BABELEA_BIN,
  budget = 256,
  maxPositive = 24,
  maxNegative = 4,
} = {}) {
  const cases = generateQaCasesFromStore(storeDir, { maxPositive, maxNegative });
  const qaPath = join(storeDir, 'auto-qa.jsonl');
  const outPath = join(storeDir, 'tuning-profile.json');

  const jsonl = cases.map((c) => JSON.stringify(c)).join('\n') + '\n';
  writeFileSync(qaPath, jsonl, { mode: 0o600 });

  if (cases.filter((c) => !c.expect_abstain).length === 0) {
    return {
      skipped: true,
      reason: 'no_positive_qa_cases',
      qaCount: cases.length,
      qaPath,
    };
  }

  const tuneResult = runBabeleaTune(storeDir, qaPath, outPath, { babeleaBin, budget });
  return {
    skipped: false,
    qaCount: cases.length,
    positiveCount: cases.filter((c) => !c.expect_abstain).length,
    negativeCount: cases.filter((c) => c.expect_abstain).length,
    qaPath,
    outPath,
    tuneResult,
  };
}
