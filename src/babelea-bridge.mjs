/**
 * Official Babelea Bridge & Layered Memory Access (L0 / L1 / L2)
 *
 * Re-exports the modular bridge implementation under ./bridge/:
 * - ./bridge/store.mjs   : safety path guard, metadata persistence, store initialization
 * - ./bridge/compile.mjs : episode formatting, WAL ingestion, .bfacts -> .bpack compilation
 * - ./bridge/search.mjs  : layered (L0/L1/L2) & federated search (sync + async)
 * - ./bridge/tune.mjs    : babelea tune & mem-decay wrappers
 */

export {
  DEFAULT_BABELEA_BIN,
  DEFAULT_MANUAL_SEARCH_BIN,
  DEFAULT_PROTECTED_PATH_PATTERNS,
  assertSafeStoreDir,
  getStorePaths,
  estimateTokens,
  initIsolatedStore,
} from './bridge/store.mjs';

export {
  formatEpisodeForBabelea,
  ingestEpisodes,
  compileStoreToBpack,
} from './bridge/compile.mjs';

export {
  searchLayered,
  searchLayeredAsync,
  searchFederated,
  searchFederatedAsync,
} from './bridge/search.mjs';

export {
  runBabeleaTune,
  runBabeleaDecay,
} from './bridge/tune.mjs';
