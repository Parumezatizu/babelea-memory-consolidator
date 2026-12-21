#!/usr/bin/env node
/**
 * Babelea Memory Consolidator CLI (v2 - OSS Edition)
 *
 * 2-Stage Architecture:
 *   1. Instant Sync (都度同期・AIなし・0.1秒級):
 *      sync       --input <path> --store <dir> [--format auto|t3-sqlite|claude-code|codex|jsonl|markdown] [--project <id>] [--max-threads 30]
 *   2. Idle Enrich & Self-Optimize (空き時間補強・任意):
 *      enrich     --input <path> --store <dir> [--port 8080] [--model <name>] [--max-llm-calls 12]
 *      auto-tune  --store <dir> [--budget 256]
 *   3. Retrieval & Benchmark:
 *      search     --store <dir> --query <text> [--budget 500] [--level L0|L1|L2]
 *      bench-24   [--mode deterministic|llm] [--port 8080] [--model <name>] [--out <json>]
 *   (Legacy alias: sleep-run)
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { extractDeterministic } from './preprocess.mjs';
import { selectWithLocalLlm } from './llm-selector.mjs';
import { searchLayered } from './babelea-bridge.mjs';
import { runSleepConsolidation } from './sleep-worker.mjs';
import { runSelfOptimization } from './auto-tune.mjs';

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = next;
        i++;
      }
    } else {
      args._.push(a);
    }
  }
  return args;
}

async function cmdBench24(args) {
  const mode = args.mode || 'deterministic';
  const casesPath = resolve(args.cases || 'bench/cases.json');
  const cases = JSON.parse(readFileSync(casesPath, 'utf8'));
  const port = Number(args.port || process.env.MEMORY_PORT || 8080);
  const model = args.model || process.env.MEMORY_MODEL || 'qwen2.5-1.5b-instruct-q4_k_m.gguf';

  const t0 = Date.now();
  const results = [];
  let llmUsedCount = 0;
  let llmErrorCount = 0;

  for (const c of cases) {
    let out = extractDeterministic(c.text, { id: c.id });
    if (mode === 'llm') {
      try {
        out = await selectWithLocalLlm(out, { port, model });
        if (out.llmUsed) llmUsedCount++;
      } catch (err) {
        llmErrorCount++;
        out.llmError = String(err.message || err);
      }
    }
    results.push({
      id: c.id,
      rawChars: out.rawChars,
      extractedChars: out.extractedChars,
      extractedText: out.extractedText,
      selectedSentences: out.selectedSentences,
      aliases: out.aliases || [],
      suspectedInjections: (out.suspectedInjections || []).map((s) => s.text || s),
    });
  }

  const ms = Date.now() - t0;
  const payload = {
    meta: {
      mode: mode === 'llm' ? `hybrid-extractive:${model}` : 'deterministic-only',
      model: mode === 'llm' ? model : 'none',
      ms,
      llmUsedCount,
      llmErrorCount,
    },
    results,
  };

  const outPath = resolve(args.out || `bench/results-v2-${mode}.json`);
  writeFileSync(outPath, JSON.stringify(payload, null, 2) + '\n');

  // Phase 0 の自動評価ハーネスが存在すれば即座に採点も実行
  const evalScript = resolve('bench/eval.mjs');
  const reportPath = resolve(args.report || `bench/report-v2-${mode}.json`);
  try {
    const md = execFileSync(
      process.execPath,
      [evalScript, '--input', outPath, '--out', reportPath, '--markdown'],
      { encoding: 'utf8' },
    );
    process.stdout.write(md);
  } catch (err) {
    console.log(JSON.stringify({ saved: outPath, ms, llmUsedCount, llmErrorCount }, null, 2));
    if (err.stderr) console.error(String(err.stderr));
  }
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);

  if (cmd === 'sync' || cmd === 'enrich' || cmd === 'sleep-run') {
    const isEnrich = cmd === 'enrich' || Boolean(args.llm);
    const res = await runSleepConsolidation({
      inputPath: args.input || args.history,
      format: args.format || 'auto',
      storeDir: args.store,
      projectId: args.project || null,
      maxThreads: args['max-threads'] ? Number(args['max-threads']) : 30,
      useLlm: isEnrich,
      llmOptions: {
        port: Number(args.port || process.env.MEMORY_PORT || 8080),
        model: args.model || process.env.MEMORY_MODEL || 'local',
      },
      maxLlmCallsPerRun: args['max-llm-calls'] ? Number(args['max-llm-calls']) : 12,
      ignoreBusy: cmd === 'sync' ? true : Boolean(args['ignore-busy']),
      syncMemRepo: Boolean(args['sync-mem-repo']),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'search') {
    const res = searchLayered(args.store, args.query, {
      budget: args.budget ? Number(args.budget) : 500,
      level: args.level || 'L1',
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'auto-tune') {
    const res = runSelfOptimization(args.store, {
      budget: args.budget ? Number(args.budget) : 256,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'bench-24') {
    await cmdBench24(args);
    return;
  }

  if (cmd === 'watch') {
    const intervalSec = Math.max(10, Number(args.interval || 300));
    const once = Boolean(args.once);
    while (true) {
      const res = await runSleepConsolidation({
        inputPath: args.input || args.history,
        format: args.format || 'auto',
        storeDir: args.store,
        projectId: args.project || null,
        maxThreads: args['max-threads'] ? Number(args['max-threads']) : 30,
        useLlm: Boolean(args.llm),
        llmOptions: {
          port: Number(args.port || process.env.MEMORY_PORT || 8080),
          model: args.model || process.env.MEMORY_MODEL || 'local',
        },
        maxLlmCallsPerRun: args['max-llm-calls'] ? Number(args['max-llm-calls']) : 8,
        ignoreBusy: !args.llm,
        syncMemRepo: Boolean(args['sync-mem-repo']),
      });
      console.log(JSON.stringify({ watchTick: new Date().toISOString(), ...res }));
      if (once) break;
      await sleep(intervalSec * 1000);
    }
    return;
  }

  console.error('Usage: node src/cli.mjs <sync|watch|enrich|search|auto-tune|bench-24> [options]');
  process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
