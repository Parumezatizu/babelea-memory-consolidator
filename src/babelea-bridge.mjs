/**
 * Official Babelea Bridge & Layered Memory Access (L0 / L1 / L2)
 *
 * Supports dual-engine execution:
 * - `bpack+sqlite-fts5` when the optional Rust `babelea` binary is installed
 * - `sqlite-fts5` 100% standalone Node.js >= 24 fallback when `babelea` is absent
 */

export {
  DEFAULT_BABELEA_BIN,
  DEFAULT_MANUAL_SEARCH_BIN,
  DEFAULT_PROTECTED_PATH_PATTERNS,
  hasBabeleaBinary,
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
