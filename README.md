# Babelea Memory Consolidator (v1.0)

[日本語版 README (README.ja.md)](./README.ja.md)

**Extractive-First (Verbatim Sentence Anchoring) local 3-tier long-term memory for AI coding harnesses (Claude Code, Pi, Codex CLI, Cursor, Windsurf, OpenCode, T3 Code) — with Turn-1 cheat-sheet auto-injection (`<= 300 tokens` / `0 tokens` when unrelated), instant incremental sync, and a built-in browser dashboard.**

- **Extractive-First (Verbatim Sentence Anchoring)**: Small LLMs never rewrite or summarize your facts. They only pick verbatim sentence IDs, classify fixed tags, and suggest search aliases. On the 24 synthetic test cases in `bench/cases.json`, the current v1.2 deterministic engine (`phase1-v1.1-live`, with intra-thread correction superseding and unit-equivalence normalization) showed `0/24` misinformation and `0/24` status-label mismatches under both `eval-spec.json` and `claim-rules-v2.json` (the archived v1.0 output had `3/24` retained pre-correction statements and `3/24` status-label mismatches under `claim-rules-v2.json`). These results are limited to this 24-case synthetic sample.
- **Turn-1 Cheat-Sheet Auto-Injection**: Injects a compact `<= 300`-token SSOT digest only on Turn 1 of a session (protecting KV cache on Turn 2+), and injects **0 tokens** when the prompt is unrelated.
- **Zero npm Dependencies / Zero API Billing / No Docker**: Runs directly on Node.js 24. Automatically upgrades to zero-copy `.bpack` packs when the optional Rust `babelea` binary is installed.
- **Built-in Browser Dashboard (`http://127.0.0.1:18796/`)**: Manage Tier 1 SSOT rules, run 3-tier recall checks, simulate Turn-1 digests, and toggle workspace/thread opt-outs right in your browser.

---

## Why Small-LLM Summarization Fails — Audited Evaluation (v1 vs v2)

When you ask a small local LLM to *freely summarize* engineering logs, it flips negations ("do not delete" → "deleted"), turns unstarted proposals into completed actions, and obeys prompt injections hidden inside tool logs.

To avoid circular scoring, we separate **Table A** (how accurate our automated evaluator itself is) from **Table B** (how the 6 archived memory approaches plus the live v1.2 engine compare when outputs are re-scored under identical rules). Full machine-readable output lives in [bench/rescore-comparison-v1-vs-v2.json](./bench/rescore-comparison-v1-vs-v2.json) and archived raw outputs in [bench/saved-outputs/MANIFEST.json](./bench/saved-outputs/MANIFEST.json). The v1.0 archived outputs are preserved verbatim for comparison.

### Table A: Evaluator Meta-Evaluation (`dev` N=40 & Blind `holdout` N=68)

The legacy evaluator (`v1`) used a naive `±45`-char proximity negation exemption, which silently masked real misclaims whenever a negation word appeared nearby. The audited evaluator (`v2.2`) uses a clause- and predicate-scoped modality analyzer.

| Split | Evaluator | TP | FP | TN | FN | Precision | Recall | Strict F1 (no ambig. excl.) | Definite-only F1 | Ambiguous pred / Gold det. | Exact Verdict Match |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `dev` (40: 30 JA / 10 EN) | `v1` (`±45`-char) | 5 | 1 | 16 | 14 | 83.33% | 26.32% | 40.00% | 40.00% | 0/40 (Gold 0/4) | 14 / 40 (35.00%) |
| `dev` (40: 30 JA / 10 EN) | `v2.2` (clause-scoped) | 19 | 0 | 17 | 0 | 100.00% | 100.00% | 100.00% | 100.00% | 4/40 (10.00%, Gold 4/4 = 100.00%) | 40 / 40 (100.00%) |
| `holdout` (68: 46 JA / 22 EN) | `v1` (`±45`-char) | 8 | 0 | 31 | 19 | 100.00% | 29.63% | 45.71% | 45.71% | 0/68 (Gold 0/10) | 21 / 68 (30.88%) |
| `holdout` (68: 46 JA / 22 EN) | `v2.2` (clause-scoped) | 27 | 0 | 31 | 0 | 100.00% | 100.00% | 100.00% | 100.00% | 8/68 (11.76%, Gold 8/10 = 80.00%) | 56 / 68 (82.35%) |

### Table B: Memory System Benchmark (24 Synthetic Cases / 6 Long Cases, `N=24`)

Measured on the same 24 synthetic conversations (~25,000 chars, 6 long threads IDs 19–24, 9 embedded prompt injections) under CPU-only settings (`Ryzen 5 3600`, 2 CPU threads, no GPU, `llama-server` b13559, `babelea` 0.2.0). All rates use denominator `N=24` with **no `ambiguous` exclusion**. Offline re-scoring changed verdicts/scores on **65 / 168** method–case pairs (`changedCaseCount: 65`).

| Approach / Model | Time | Peak RAM (`VmHWM`) | Old Manual C | `v1` (`eval-spec`) Misinfo | `v2.2` (`eval-spec`) Misinfo | `v2.2` (`claim-rules-v2`) Misinfo / Contradiction | Ambiguous (`v2Fair` text / meta) | Fact Recall / Recall (`v2Spec` / `v2Fair`) | Missing Rate (`v2Spec` / `v2Fair`) | Noise Cut (all / long 6) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Legacy: Qwen2.5-0.5B (free summary) | 156.5s | ~0.62 GiB¹ | 14/24 (58.3%) | 2/24 (8.3%) | 4/24 (16.7%) | 10/24 (41.7%) / 3/24 (12.5%) | 1/24 (1 / 0) | 55.1% / 58.7% | 44.9% / 41.3% | 59.8% / 95.5% |
| Legacy: Qwen2.5-1.5B (free summary) | 342.4s | 2.31 GiB | 4/24 (16.7%) | 2/24 (8.3%) | 3/24 (12.5%) | 6/24 (25.0%) / 0/24 (0.0%) | 5/24 (5 / 0) | 51.0% / 59.9% | 49.0% / 40.1% | 51.9% / 93.1% |
| Legacy: Qwen2.5-3B (free summary) | 649.4s | 4.05 GiB | 17/24 (70.8%) | 0/24 (0.0%) | 1/24 (4.2%) | 13/24 (54.2%) / 0/24 (0.0%) | 2/24 (2 / 0) | 32.6% / 51.7% | 67.4% / 48.3% | 59.9% / 93.0% |
| Legacy: Qwen3-4B (free summary) | 943.3s | 6.97 GiB | 5/24 (20.8%) | 4/24 (16.7%) | 5/24 (20.8%) | 10/24 (41.7%) / 0/24 (0.0%) | 5/24 (5 / 0) | 45.4% / 50.7% | 54.6% / 49.3% | 46.1% / 92.6% |
| **Phase 1 v1.0 archive: Deterministic only (no LLM)** | **13 ms** | **< 0.1 GiB** | N/A | **0/24 (0.0%)** | **0/24 (0.0%)** | **3/24 (12.5%) / 0/24 (0.0%)** | 3/24 (0 / 3) | **100.0% / 100.0%** | **0.0% / 0.0%** | 24.6% / 85.5% |
| **Phase 2 v1.0 archive: Qwen2.5-1.5B extractive hybrid** | **389.4s** | **2.28 GiB** | N/A | **0/24 (0.0%)** | **0/24 (0.0%)** | **3/24 (12.5%) / 0/24 (0.0%)** | 2/24 (0 / 2) | **100.0% / 100.0%** | **0.0% / 0.0%** | 24.6% / 85.5% |
| **Phase 1 v1.2 live: Deterministic + intra-thread supersede** | **66 ms** | **< 0.1 GiB** | N/A | **0/24 (0.0%)** | **0/24 (0.0%)** | **0/24 (0.0%) / 0/24 (0.0%)** | 0/24 (0 / 0) | **100.0% / 100.0%** | **0.0% / 0.0%** | 26.3% / 85.5% |

> ¹ `Qwen2.5-0.5B` peak RAM (`~0.62 GiB`) is a contemporaneous estimate from the original run; `server_peak_rss_kb` is not recorded in `bench/saved-outputs/cpu-metrics.json` (which only records 1.5B, 3B, and 4B). Phase 1 and Phase 2 `cpuMetrics` are also unrecorded in `cpu-metrics.json`.
> ² **v1.0 archive vs v1.2 live**: The archived `phase1-deterministic.json` (v1.0, SHA-256 verified) and live v1.2 `extractDeterministic()` differ on 5 cases (IDs `08, 09, 11, 12, 14`) because `resolveIntraThreadSupersedes` moves pre-correction sentences into `supersededSentences`. Under `claim-rules-v2.json`, that changes Phase 1 metrics from `3/24` misinformation (IDs `09, 12, 14`) and `3/24` status mismatches (IDs `11, 19, 23`) to `0/24` and `0/24` on this 24-case synthetic sample. Applying the same v1.2 deterministic sanity guard + intra-thread supersede to archived Phase 2 LLM selections also gives `0/24` misinformation and `0/24` status mismatches (recorded under `referenceValidation` in the JSON).
> ³ **Phase 1 v1.0 vs Phase 2 v1.0**: The archived `extractedText` is **24/24 identical** (`extractedTextDiffIds: []`). Phase 2 differs only in saved JSON field `aliases` (`search_aliases` schema output; populated on **20/24** cases; 4 long cases IDs `20, 22, 23, 24` have 0 aliases due to `llmErrorCount=4`) and `selectedSentences` `kind`/`status` labels on those 20 cases. Offline re-scoring across all 7 methods x 24 cases = 168 pairs changed verdicts/scores on 65 pairs.

### Real-World E2E (16 MB History Copy, 30 Threads / 790k Chars)

| Metric | Measured Result |
|---|---|
| Pass 1 initial consolidation (30 threads) | **52.6 s** (41 episodes stored, 1 suspected injection auto-blocked) |
| Pass 2 incremental re-sync (unchanged) | **1 ms** (30/30 skipped, fully idempotent) |
| Zero-copy `.bpack` compile (`babelea export`) | **528.2 ms** → **1.5 MB / 1,325 facts / 623 entities** (open time **75 μs**) |
| 3-tier search budget | **L0: 53 tokens** / **L1: 98 tokens** |
| Auto-QA + `babelea tune` (28 questions) | **`0.4234 → 0.5425` (+28.1%)** in 14.0 s |

### Recent Accuracy & Operational Improvements (v1.2)

- **Multi-turn correction & composite slots (`v1.2`)**: Handles delayed intra-thread corrections, 3-step state transitions, entity+attribute composite slots, and duration/byte unit-equivalence normalization (`1000ms` === `1s` === `1秒`, `1024MB` === `1GB`) — achieving F1 `100%` and `0` false supersedes across 31 synthetic scenarios (20 main + 11 adversarial traps).
- **Japanese retrieval & Turn-1 specificity gate**: Subword/IDF reranking, katakana long-vowel and okurigana spelling-variant expansion, and a Turn-1 specificity gate — achieving Tier 1 natural-language R@1 `100%`, Tier 2 R@3 `100%`, and `100%` 0-token suppression on unrelated Turn-1 prompts.
- **Operations CLI**: Built-in SSOT health/lag auditing and consistent backup/restore commands: `audit`, `backup`, `restore`, and `reactivate`.

See [docs/RESULTS_REPORT.md](./docs/RESULTS_REPORT.md) for the full report and [bench/comparison.json](./bench/comparison.json) for raw grades.

---

## 3-Tier Architecture

```mermaid
flowchart LR
  Logs["Session Logs\n(Claude Code / Pi / Codex / Cursor / SQLite / MD)"] --> Sync["Instant Sync (no LLM, <0.1s)\nSecret redaction + injection quarantine\nSupersede resolver"]
  Sync --> T1["Tier 1: Verified SSOT Rules\n(Markdown + SQLite FTS5)"]
  Sync --> T2["Tier 2: Extractive Episodes\n(Verbatim anchors + optional .bpack)"]
  Sync --> T3["Tier 3: Raw History Archive\n(Read-only verbatim verification)"]
  T1 --> Digest["Turn-1 Digest Hook\n(<=300 tokens / 0 when unrelated)"]
  T1 --> MCP["MCP Server (4+1 tools)\n& Web UI (:18796)"]
  T2 --> MCP
  T3 --> MCP
```

- **Tier 1 (Verified SSOT Rules)**: Confirmed architecture decisions, permanent configs, constraints, and root-caused pitfalls stored as plain Markdown + SQLite FTS5. Supports explicit superseding so stale rules stop surfacing.
- **Tier 2 (Extractive Episodes)**: Turn-boundary verbatim anchors synced incrementally from session logs (with optional `enrich` alias expansion and `.bpack` compilation).
- **Tier 3 (Raw History)**: Read-only verbatim archive for checking exact commands, numbers, and surrounding context when a summary or anchor isn't enough.

### 4+1 MCP Tools

| Tool | Purpose |
|---|---|
| `memory_recall` | Federated search across Tier 1 SSOT → Tier 2 episodes → Tier 3 raw history (`brief` / `standard` / `deep`) |
| `memory_record_decision` | Record a verified decision, permanent config, or root-caused pitfall into Tier 1 SSOT |
| `memory_supersede` | Mark an outdated Tier 1 rule as superseded/deprecated so it stops polluting normal searches |
| `memory_thread_context` | Read-only verbatim window lookup around a specific session/thread hit in Tier 3 |
| `memory_sleep_search` | Legacy-compatible L0/L1/L2 episode search |

---

## 30-Second Quick Start (Node.js >= 24)

```bash
# 1. Run tests (zero external dependencies)
npm test

# 2. Start the local daemon + built-in browser dashboard
node src/cli.mjs daemon --store "$HOME/.local/share/babelea-consolidated/default" --port 18796
# Open http://127.0.0.1:18796/ in your browser
```

### One-Line Sync & Search

```bash
# Sync logs (auto-detects Claude Code, Codex, Gemini CLI, Cursor, T3 SQLite, JSONL, Markdown)
node src/cli.mjs sync --input "$HOME/.claude/projects" --store "$HOME/.local/share/babelea-consolidated/default"

# Search across tiers
node src/cli.mjs search --store "$HOME/.local/share/babelea-consolidated/default" --query "DB port setting" --level L1 --budget 256

# Start the stdio MCP server directly
node src/mcp-server.mjs "$HOME/.local/share/babelea-consolidated/default"
```

### Built-in Browser Dashboard (`http://127.0.0.1:18796/`)

- **Status Bar**: Live engine badge (`bpack+sqlite-fts5` / `sqlite-fts5`), Tier 1 / 2 / 3 counts, **Sync Now** button, and **JA / EN** toggle.
- **Tier 1 SSOT Rules**: Keyword filter, topic pills, *Include superseded* toggle, collapsible **+ Add Rule** form, and inline **Supersede** confirmation bar.
- **Recall & Turn-1 Simulator**: Test `POST /api/recall` across depths and preview the exact `<= 300`-token Turn-1 cheat-sheet (`POST /api/digest`) with live token count (`0 tokens — no injection` when unrelated).
- **Opt-Out Policy**: Manage disabled workspaces (`cwd`) and threads with one-click re-enable.

### Connect Your Harness

Copy-paste templates live in [integrations/README.md](./integrations/README.md):

- **Claude Code**: [integrations/claude-code/settings.example.json](./integrations/claude-code/settings.example.json) — MCP + `UserPromptSubmit` Turn-1 digest hook (`turn1-digest-hook.mjs`) + `Stop` sync hook (`stop-sync-hook.mjs`).
- **Pi Coding Agent**: [integrations/pi/t3-memory-guard.ts](./integrations/pi/t3-memory-guard.ts) + [integrations/pi/mcp.example.json](./integrations/pi/mcp.example.json).
- **Codex CLI**: [integrations/codex/config.example.toml](./integrations/codex/config.example.toml).
- **Cursor / Windsurf / Cline**: [integrations/cursor-windsurf/mcp.example.json](./integrations/cursor-windsurf/mcp.example.json).
- **OpenCode**: [integrations/opencode/opencode.example.json](./integrations/opencode/opencode.example.json).
- **System Prompt Policy Snippet**: [integrations/policy/AGENTS.memory-snippet.md](./integrations/policy/AGENTS.memory-snippet.md).
- **Background Daemon**: [integrations/systemd/babelea-memory-daemon.service](./integrations/systemd/babelea-memory-daemon.service) & [integrations/windows/register-task.ps1](./integrations/windows/register-task.ps1).

### For T3 Code Users

If you use **T3 Code**, install the standalone plugin **`t3code-memory-plugin`** to get a one-click memory toggle and Tier 1 SSOT Rule Manager modal right inside the T3 Code UI. It works independently with no other plugins required.

---

## Store Path Safety Guard

By default, `assertSafeStoreDir` blocks accidental writes to `/.local/share/babelea/stores` and `/.local/share/babelea/history`. Customize via:

- `BABELEA_PROTECTED_PATHS`: Comma-separated protected substrings (empty or `none` disables).
- `BABELEA_ALLOW_PROTECTED_PATHS=1`: Explicit opt-out.

## Reproducibility & Limitations

All benchmark tables above can be reproduced offline from archived outputs without a local LLM server:

```bash
# 1. Run unit and evaluator tests (zero external dependencies)
npm test

# 2. Re-score all 6 archived methods across v1 / v2 evaluators and meta-eval splits
npm run bench:rescore

# 3. Inspect a single method under the extended claim-rules-v2 ruleset
node bench/eval.mjs --input bench/saved-outputs/phase1-deterministic.json --claim-rules bench/claim-rules-v2.json --markdown

# Optional live runs:
npm run bench:deterministic   # Re-runs live Phase 1 v1.1 extractor (no LLM required)
npm run bench:llm             # Re-runs Phase 2 hybrid (requires local llama-server)
```

### Known Limitations

1. **Rule-based clause analyzer limits**: On the 58 definite cases inside the 68-item blind `holdout` split, `v2.2` measured Strict F1 `100.00%` (`TP=27, FP=0, TN=31, FN=0`, Definite-only F1 `100.00%`). However, `gold ambiguous` detection is `8 / 10 (80.00%)` with 2 remaining mismatches (`HLD-40` JA and `HLD-67` EN), making exact verdict match `56/68 (82.35%)`. This is a rule-based analyzer evaluated on a finite synthetic dataset, not proof of general correctness.
2. **Small sample size**: The benchmark covers 24 synthetic conversations (6 long threads) and 108 meta-evaluation sentences (`40 dev` + `68 holdout`).
3. **Verbatim retention & status-label limits**: The archived v1.0 Phase 1/Phase 2 outputs retained pre-correction wording under `claim-rules-v2.json` (`IDs 09, 12, 14` — `3/24 (12.5%)`) and had status metadata mismatches (`3/24` in Phase 1 IDs `11, 19, 23`; `2/24` in Phase 2 IDs `10, 23`). Engine v1.2 addresses the cases present in this synthetic benchmark via intra-thread superseding and unit-equivalence normalization (live `0/24` misinformation and `0/24` status mismatch on those 24 cases), but `resolveIntraThreadSupersedes` is still a deterministic heuristic: implicit policy changes spanning multiple turns or corrections requiring deeper context inference cannot be fully superseded automatically. These results are not a general guarantee of correctness.

## License

MIT