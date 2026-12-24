#!/usr/bin/env node
/**
 * Babelea Memory Consolidator Unified CLI (v1.0.0 - OSS Edition)
 *
 * Commands:
 *   1. Instant Sync & Idle Enrich:
 *      sync       --input <path> [--store <dir>] [--format auto|t3-sqlite|claude-code|codex|jsonl|json|markdown]
 *      watch      --input <path> [--store <dir>] [--interval 300]
 *      enrich     --input <path> [--store <dir>] [--port 8080] [--model <name>]
 *      auto-tune  [--store <dir>] [--budget 256]
 *   2. Local HTTP Daemon & Standalone Management Console (:18796):
 *      daemon     [--store <dir>] [--port 18796] [--host 127.0.0.1] [--input <logs>]
 *   3. 3-Tier Unified Memory Operations:
 *      recall     <query> [--store <dir>] [--topic <t>] [--depth brief|standard|deep] [--json]
 *      record     --title <t> --summary <s> [--store <dir>] [--topic <t>] [--category <cat>] [--json]
 *      supersede  <targetId> --reason <text> [--by <replacementId>] [--store <dir>] [--json]
 *      context    <threadId> [--message <mid>] [--query <q>] [--window <n>] [--json]
 *      policy     <status|on|off> [--thread <id>] [--cwd <dir>] [--store <dir>] [--json]
 *      digest     [--prompt <text>] [--cwd <dir>] [--thread <id>] [--max-tokens 300] [--store <dir>] [--json]
 *      stats      [--store <dir>]
 *      search     --store <dir> --query <text> [--budget 500] [--level L0|L1|L2]
 *      bench-24   [--mode deterministic|llm]
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { runSelfOptimization } from './auto-tune.mjs';
import { searchLayered } from './babelea-bridge.mjs';
import { selectWithLocalLlm } from './llm-selector.mjs';
import { DAEMON_VERSION, DEFAULT_STORE_DIR, startMemoryDaemon } from './memory-daemon.mjs';
import { extractDeterministic } from './preprocess.mjs';
import { runSleepConsolidation } from './sleep-worker.mjs';
import { DEFAULT_HISTORY_DB_PATH } from './thread-context.mjs';
import {
  buildTurn1SsotDigest,
  isMemoryDisabledForContext,
  setThreadMemoryDisabled,
} from './thread-policy.mjs';
import {
  auditSsotStore,
  createStoreBackup,
  getMemoryStats,
  getMemoryThreadContext,
  inspectIngestionLag,
  migrateLegacyKbToSsot,
  reactivateSupersededSsot,
  recallMemory,
  recordMemoryDecision,
  restoreStoreBackup,
  supersedeMemoryDecision,
} from './unified-memory.mjs';

export function parseCliArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') {
      args.help = true;
    } else if (a.startsWith('--')) {
      const eqIdx = a.indexOf('=');
      if (eqIdx > 2) {
        args[a.slice(2, eqIdx)] = a.slice(eqIdx + 1);
      } else {
        const key = a.slice(2);
        const next = argv[i + 1];
        if (!next || next.startsWith('--')) {
          args[key] = true;
        } else {
          args[key] = next;
          i++;
        }
      }
    } else {
      args._.push(a);
    }
  }
  return args;
}

const USAGE = [
  'Usage: babelea-consolidate <command> [options]',
  '   or: babelea-mem <command> [options]',
  '',
  'Core Commands:',
  '  daemon     [--store <dir>] [--port 18796] [--host 127.0.0.1] [--input <logs>]',
  '  sync       --input <path> [--store <dir>] [--format auto|claude-code|codex|jsonl|json|markdown|t3-sqlite] [--prune]',
  '  recall     <query> [--topic <t>] [--depth brief|standard|deep] [--budget <n>] [--include-raw] [--include-superseded] [--json]',
  '  record     --title <t> --summary <s> [--topic <top>] [--category <cat>] [--id <id>] [--tags a,b] [--supersedes id1,id2] [--json]',
  '  supersede  <targetId> --reason <text> [--by <replacementId>] [--json]',
  '  digest     [--prompt <text>] [--cwd <dir>] [--thread <id>] [--max-tokens 300] [--json]',
  '  policy     <status|on|off> [--thread <id>] [--cwd <dir>] [--reason <r>] [--json]',
  '  context    <threadId> [--message <mid>] [--query <q>] [--window <n>] [--json]',
  '  audit      [--stale-days 30] [--history-db <path>] [--state-db <path>] [--json]',
  '  backup     [--out <backupRootDir>] [--keep 5] [--json]',
  '  restore    <snapshotDir> [--json]',
  '  reactivate <targetId> [--reason <text>] [--json]',
  '  stats      [--store <dir>]',
  '  watch      --input <path> [--store <dir>] [--interval 300]',
  '  enrich     --input <path> [--store <dir>] [--port 8080] [--model <name>]',
  '  search     --store <dir> --query <text> [--budget 500] [--level L0|L1|L2]',
  '  auto-tune  --store <dir> [--budget 256]',
  '  bench-24   [--mode deterministic|llm]',
].join('\n');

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

  const ms = Date.now();
  const elapsed = ms - t0;
  const payload = {
    meta: {
      mode: mode === 'llm' ? `hybrid-extractive:${model}` : 'deterministic-only',
      model: mode === 'llm' ? model : 'none',
      ms: elapsed,
      llmUsedCount,
      llmErrorCount,
    },
    results,
  };

  const outPath = resolve(args.out || `bench/results-v2-${mode}.json`);
  writeFileSync(outPath, JSON.stringify(payload, null, 2) + '\n');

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
    console.log(JSON.stringify({ saved: outPath, ms: elapsed, llmUsedCount, llmErrorCount }, null, 2));
    if (err.stderr) console.error(String(err.stderr));
  }
}

export async function runCli(rawArgv = process.argv.slice(2)) {
  const args = parseCliArgs(rawArgv);
  const [cmd, ...rest] = args._;

  if (args.help || !cmd || cmd === 'help') {
    process.stdout.write(`${USAGE}\n`);
    return;
  }

  const storeDir = resolve(
    String(
      args.store ||
        DEFAULT_STORE_DIR ||
        join(homedir(), '.local', 'share', 'babelea-consolidated', 'default'),
    ),
  );
  const historyDbPath = args['history-db']
    ? resolve(String(args['history-db']))
    : DEFAULT_HISTORY_DB_PATH;
  const asJson = Boolean(args.json);
  const ignorePolicy = Boolean(args['ignore-policy']);
  const policyBlockedMessage =
    'このスレッドでは長期記憶がOFFに設定されています (Web UI または #no-memory)。';

  const checkPolicyOrOutput = () => {
    if (ignorePolicy) return false;
    const policyCheck = isMemoryDisabledForContext({
      storeDir,
      threadId: args.thread ? String(args.thread) : process.env.T3_THREAD_ID,
      cwd: args.cwd ? resolve(String(args.cwd)) : process.cwd(),
    });
    if (policyCheck.disabled) {
      const blocked = {
        disabled: true,
        blocked: true,
        message: policyBlockedMessage,
        matchedBy: policyCheck.matchedBy || null,
        threadId: policyCheck.threadId || null,
      };
      process.stdout.write(asJson ? `${JSON.stringify(blocked, null, 2)}\n` : `${policyBlockedMessage}\n`);
      return true;
    }
    return false;
  };

  if (cmd === 'daemon') {
    const clientDirs = args['client-dirs']
      ? String(args['client-dirs'])
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
    const daemon = await startMemoryDaemon({
      storeDir,
      port: args.port !== undefined ? Number(args.port) : undefined,
      host: args.host ? String(args.host) : undefined,
      inputPath: args.input ? String(args.input) : null,
      inputFormat: args.format ? String(args.format) : 'auto',
      historyDbPath,
      historyIndexerPath: args['history-indexer'] ? String(args['history-indexer']) : undefined,
      stateDbPath: args['state-db'] ? String(args['state-db']) : undefined,
      clientDirs,
      debounceMs: args['debounce-ms'] !== undefined ? Number(args['debounce-ms']) : undefined,
    });
    process.stdout.write(
      JSON.stringify({
        ok: true,
        service: 'memory-daemon',
        version: DAEMON_VERSION,
        engine: daemon.engine,
        host: daemon.host,
        port: daemon.port,
        url: `http://${daemon.host === '0.0.0.0' ? '127.0.0.1' : daemon.host}:${daemon.port}/`,
        storeDir: daemon.storeDir,
      }) + '\n',
    );
    await new Promise((resolveStop) => {
      const shutdown = () => {
        daemon.close().finally(resolveStop);
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    });
    return;
  }

  if (cmd === 'sync' || cmd === 'enrich' || cmd === 'sleep-run') {
    const isEnrich = cmd === 'enrich' || Boolean(args.llm);
    const res = await runSleepConsolidation({
      inputPath: args.input || args.history,
      format: args.format || 'auto',
      storeDir,
      projectId: args.project || null,
      maxThreads: args['max-threads'] !== undefined ? Number(args['max-threads']) : 0,
      excludeSubagents: !args['include-subagents'],
      pruneDeletedThreads: Boolean(args.prune),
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
    const query = args.query ? String(args.query) : rest.join(' ').trim();
    const res = searchLayered(storeDir, query, {
      budget: args.budget ? Number(args.budget) : 500,
      level: args.level || 'L1',
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'recall') {
    if (checkPolicyOrOutput()) return;
    const query = args.query ? String(args.query) : rest.join(' ').trim();
    if (!query) throw new Error('recall requires a <query>');
    const res = recallMemory(storeDir, {
      query,
      topic: args.topic ? String(args.topic) : null,
      depth: args.depth ? String(args.depth) : 'standard',
      budget: args.budget ? Number(args.budget) : null,
      includeRawHistory: Boolean(args['include-raw']),
      includeSuperseded: Boolean(args['include-superseded']),
      historyDbPath,
    });
    process.stdout.write(asJson ? `${JSON.stringify(res, null, 2)}\n` : `${res.formatted}\n`);
    return;
  }

  if (cmd === 'record') {
    if (checkPolicyOrOutput()) return;
    const title = args.title ? String(args.title) : '';
    const summary = args.summary ? String(args.summary) : rest.join(' ').trim();
    const res = await recordMemoryDecision(storeDir, {
      id: args.id ? String(args.id) : null,
      title,
      summary,
      topic: args.topic ? String(args.topic) : 'general',
      category: args.category ? String(args.category) : 'decision',
      sourceThreadId: args.thread ? String(args.thread) : null,
      source: args.source ? String(args.source) : null,
      verifyHint: args.verify ? String(args.verify) : null,
      tags: args.tags ? String(args.tags).split(',').map((s) => s.trim()).filter(Boolean) : [],
      supersedes: args.supersedes
        ? String(args.supersedes).split(',').map((s) => s.trim()).filter(Boolean)
        : [],
    });
    process.stdout.write(asJson ? `${JSON.stringify(res, null, 2)}\n` : `${res.notice}\n`);
    return;
  }

  if (cmd === 'supersede') {
    if (checkPolicyOrOutput()) return;
    const targetId = args.id ? String(args.id) : rest[0] || '';
    const reason = args.reason ? String(args.reason) : '';
    const replacementId = args.by ? String(args.by) : null;
    const res = await supersedeMemoryDecision(storeDir, {
      targetId,
      reason,
      replacementId,
    });
    process.stdout.write(asJson ? `${JSON.stringify(res, null, 2)}\n` : `${res.notice}\n`);
    return;
  }

  if (cmd === 'policy') {
    const sub = rest[0] || 'status';
    const threadId = args.thread ? String(args.thread) : process.env.T3_THREAD_ID || null;
    const cwd = args.cwd ? resolve(String(args.cwd)) : process.cwd();
    if (sub === 'status') {
      const status = isMemoryDisabledForContext({ storeDir, threadId, cwd });
      process.stdout.write(
        asJson
          ? `${JSON.stringify(status, null, 2)}\n`
          : `${status.disabled ? 'OFF' : 'ON'}${status.matchedBy ? ` (${status.matchedBy})` : ''}\n`,
      );
      return;
    }
    if (sub === 'off' || sub === 'on') {
      const res = setThreadMemoryDisabled({
        storeDir,
        threadId,
        cwd,
        title: args.title ? String(args.title) : null,
        disabled: sub === 'off',
        reason: args.reason ? String(args.reason) : 'cli',
      });
      process.stdout.write(
        asJson
          ? `${JSON.stringify(res, null, 2)}\n`
          : `記憶ポリシー更新: ${res.threadId} -> ${res.disabled ? 'OFF' : 'ON'}\n`,
      );
      return;
    }
    throw new Error(`Unknown policy action: ${sub} (expected status|on|off)`);
  }

  if (cmd === 'digest') {
    const res = buildTurn1SsotDigest({
      storeDir,
      threadId: args.thread ? String(args.thread) : process.env.T3_THREAD_ID,
      cwd: args.cwd ? resolve(String(args.cwd)) : process.cwd(),
      prompt: args.prompt ? String(args.prompt) : rest.join(' ').trim(),
      maxTokens: args['max-tokens'] !== undefined ? Number(args['max-tokens']) : 300,
    });
    process.stdout.write(asJson ? `${JSON.stringify(res, null, 2)}\n` : `${res.digest}${res.digest ? '\n' : ''}`);
    return;
  }

  if (cmd === 'context') {
    const threadId = args.thread ? String(args.thread) : rest[0] || '';
    const res = getMemoryThreadContext({
      threadId,
      messageId: args.message ? String(args.message) : null,
      query: args.query ? String(args.query) : null,
      window: args.window !== undefined ? Number(args.window) : 2,
      historyDbPath,
    });
    if (asJson) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else if (!res.found) {
      process.stdout.write(`未検出 (${res.reason}): ${threadId}\n`);
    } else {
      process.stdout.write(
        `# Thread ${res.threadId}${res.title ? ` (${res.title})` : ''} [${res.range.fromOrdinal}-${res.range.toOrdinal}/${res.totalMessagesInThread}]\n`,
      );
      for (const m of res.messages) {
        process.stdout.write(
          `\n[#${m.ordinal}${m.isAnchor ? ' ★' : ''} | ${m.createdAtJst} | ${m.role} | ${m.messageId}]\n${m.text}\n`,
        );
      }
    }
    return;
  }

  if (cmd === 'audit') {
    const staleDays = args['stale-days'] !== undefined ? Number(args['stale-days']) : 30;
    const stateDbPath = args['state-db'] ? resolve(String(args['state-db'])) : null;
    const audit = auditSsotStore(storeDir, { staleDays });
    const ingestionLag = inspectIngestionLag(storeDir, { historyDbPath, stateDbPath });
    const payload = { ok: true, audit, ingestionLag };
    if (asJson) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      process.stdout.write(
        `SSOT Audit: total=${audit.totalItems} active=${audit.activeItems} issues=${audit.issueCount} ` +
          `(unconfirmed=${audit.unconfirmedItems.length}, stale=${audit.staleItems.length}, ` +
          `brokenSources=${audit.brokenSources.length}, missingVerify=${audit.missingVerifyHints.length}, ` +
          `duplicates=${audit.duplicateGroups.length})\n` +
          `Ingestion Lag: episodes=${ingestionLag.episodeThreadCount} missing=${ingestionLag.missingThreadCount} ` +
          `lagSeconds=${ingestionLag.lagSeconds ?? 'n/a'}\n`,
      );
    }
    return;
  }

  if (cmd === 'backup') {
    const backupRoot = args.out ? resolve(String(args.out)) : resolve(storeDir, '..', 'backups');
    const keepLast = args.keep !== undefined ? Number(args.keep) : 5;
    const res = await createStoreBackup(storeDir, backupRoot, { keepLast });
    const payload = { ok: true, ...res };
    process.stdout.write(
      asJson
        ? `${JSON.stringify(payload, null, 2)}\n`
        : `Backup created: ${res.backupPath} (files=${res.manifest.stats.totalFiles}, rotated=${res.rotatedDirs.length})\n`,
    );
    return;
  }

  if (cmd === 'restore') {
    const snapshotDir = rest[0] || (args.from ? String(args.from) : '');
    if (!snapshotDir) throw new Error('restore requires a <snapshotDir>');
    const res = restoreStoreBackup(resolve(snapshotDir), storeDir);
    const payload = { ok: true, ...res };
    process.stdout.write(
      asJson
        ? `${JSON.stringify(payload, null, 2)}\n`
        : `Backup restored: ${res.backupName} -> ${res.targetStoreDir} (files=${res.filesRestored})\n`,
    );
    return;
  }

  if (cmd === 'reactivate') {
    const targetId = args.id ? String(args.id) : rest[0] || '';
    if (!targetId) throw new Error('reactivate requires a <targetId>');
    const reason = args.reason ? String(args.reason) : 'Manual reactivation';
    const res = await reactivateSupersededSsot(storeDir, targetId, { reason });
    const payload = { ok: true, ...res };
    process.stdout.write(
      asJson
        ? `${JSON.stringify(payload, null, 2)}\n`
        : `Reactivated: ${targetId} (${res.previousStatus} -> ${res.item?.status || 'confirmed'})\n`,
    );
    return;
  }

  if (cmd === 'stats') {
    const res = getMemoryStats(storeDir, { historyDbPath });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  if (cmd === 'import-kb') {
    if (!args.dir) throw new Error('import-kb requires --dir <markdownDir>');
    const res = await migrateLegacyKbToSsot(storeDir, resolve(String(args.dir)));
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  if (cmd === 'auto-tune') {
    const res = runSelfOptimization(storeDir, {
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
        storeDir,
        projectId: args.project || null,
        maxThreads: args['max-threads'] !== undefined ? Number(args['max-threads']) : 0,
        excludeSubagents: !args['include-subagents'],
        pruneDeletedThreads: Boolean(args.prune),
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

  throw new Error(`Unknown command: ${cmd}\n\n${USAGE}`);
}

const isDirectRun =
  process.argv[1] &&
  resolve(process.argv[1]).endsWith('cli.mjs');

if (isDirectRun) {
  runCli().catch((err) => {
    console.error(`babelea-consolidate error: ${err.message || err}`);
    process.exit(1);
  });
}
