import assert from 'node:assert/strict';
import test from 'node:test';

import {
  STRATUM_ORDER,
  mulberry32,
  runStratifiedEval,
  wilson95,
} from '../bench/stratified-eval.mjs';
import { isDamerauLevenshteinAtMost1 } from '../src/episodes-db.mjs';

test('wilson95 computes exact bounded 95% confidence intervals', () => {
  assert.deepEqual(wilson95(0, 0), [0, 0]);
  const full = wilson95(14, 14);
  assert.equal(full[1], 1);
  assert.ok(full[0] > 0.78 && full[0] < 0.79, `unexpected lower bound for 14/14: ${full[0]}`);
  const zero = wilson95(0, 6);
  assert.equal(zero[0], 0);
  assert.ok(zero[1] > 0.38 && zero[1] < 0.4, `unexpected upper bound for 0/6: ${zero[1]}`);
});

test('mulberry32 produces identical deterministic sequence for identical seed', () => {
  const a = mulberry32(20261224);
  const b = mulberry32(20261224);
  const seqA = Array.from({ length: 10 }, () => a());
  const seqB = Array.from({ length: 10 }, () => b());
  assert.deepEqual(seqA, seqB);
});

test('isDamerauLevenshteinAtMost1 matches single edit and transposition only', () => {
  assert.equal(isDamerauLevenshteinAtMost1('postgresql', 'postgreql'), true);
  assert.equal(isDamerauLevenshteinAtMost1('samesite', 'samesiet'), true);
  assert.equal(isDamerauLevenshteinAtMost1('タイムアウト', 'タイムアウと'), true);
  assert.equal(isDamerauLevenshteinAtMost1('postgresql', 'postgre'), false);
  assert.equal(isDamerauLevenshteinAtMost1('samesite', 'same_site_2'), false);
});

test('stratified-eval dev suite covers all 10 strata and is seed-reproducible', async () => {
  const run1 = await runStratifiedEval({ split: 'dev', seed: 20261224 });
  const run2 = await runStratifiedEval({ split: 'dev', seed: 20261224 });

  assert.equal(run1.schemaVersion, '1.0.0');
  assert.equal(run1.split, 'dev');
  assert.equal(run1.seed, 20261224);
  assert.equal(run1.corpusStats.totalEpisodes, 1212);
  assert.equal(run1.strata.length, STRATUM_ORDER.length);
  assert.deepEqual(
    run1.strata.map((s) => s.stratum),
    STRATUM_ORDER,
  );

  // Reproducibility check across identical seed runs
  assert.deepEqual(run1.overall, run2.overall);
  assert.deepEqual(run1.corpusStats, run2.corpusStats);
  for (let i = 0; i < run1.strata.length; i += 1) {
    assert.equal(run1.strata[i].stratum, run2.strata[i].stratum);
    assert.equal(run1.strata[i].passed, run2.strata[i].passed);
    assert.equal(run1.strata[i].total, run2.strata[i].total);
    assert.deepEqual(run1.strata[i].ci95, run2.strata[i].ci95);
    assert.equal(run1.strata[i].falsePositives, run2.strata[i].falsePositives);
    assert.equal(run1.strata[i].falseNegatives, run2.strata[i].falseNegatives);
  }

  // Validate structural invariants & improved strata regression guards
  const byName = new Map(run1.strata.map((s) => [s.stratum, s]));
  for (const s of run1.strata) {
    assert.ok(s.total > 0, `${s.stratum} must have cases`);
    assert.ok(s.ci95[0] >= 0 && s.ci95[0] <= s.passRate && s.passRate <= s.ci95[1] && s.ci95[1] <= 1);
    assert.ok(s.latencyMs.p50 <= s.latencyMs.p95 && s.latencyMs.p95 <= s.latencyMs.max);
  }

  assert.equal(byName.get('S1_tier1_hit_and_neg').passRate, 1);
  assert.equal(byName.get('S2_ja_orthography_typo').passRate, 1);
  assert.equal(byName.get('S3_superseded_and_stale_audit').passRate, 1);
  assert.equal(byName.get('S4_tier2_1200_scale').passRate, 1);
  assert.equal(byName.get('S8_turn1_digest_gate').passRate, 1);
  assert.equal(byName.get('S9_misclaim_contradiction_modality').strictF1, 1);
  assert.equal(byName.get('S10_scale_latency_repro').passRate, 1);
});