#!/usr/bin/env node
/**
 * `babelea-mem` — Cross-Harness Unified 3-Tier Memory CLI Entrypoint
 */

import { runCli } from '../src/cli.mjs';

runCli().catch((err) => {
  process.stderr.write(`babelea-mem error: ${err?.message || err}\n`);
  process.exit(1);
});
