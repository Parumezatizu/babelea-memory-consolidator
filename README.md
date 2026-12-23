# Babelea Memory Consolidator (v1.0)

[日本語版 README (README.ja.md)](./README.ja.md)

**Zero-hallucination local 3-tier long-term memory for AI coding harnesses (Claude Code, Pi, Codex CLI, Cursor, Windsurf, OpenCode, T3 Code) — with Turn-1 cheat-sheet auto-injection (`<= 300 tokens` / `0 tokens` when unrelated), instant incremental sync, and a built-in browser dashboard.**

- **Zero Hallucination (Extractive-First Highlighter Design)**: Small LLMs never rewrite or summarize your facts. They only pick verbatim sentence IDs, classify fixed tags, and suggest search aliases — achieving **0.0% contamination (0/24)** and **100.0% recall** in our 24-case regression suite.
- **Turn-1 Cheat-Sheet Auto-Injection**: Injects a compact `<= 300`-token SSOT digest only on Turn 1 of a session (protecting KV cache on Turn 2+), and injects **0 tokens** when the prompt is unrelated.
- **Zero npm Dependencies / Zero API Billing / No Docker**: Runs directly on Node.js 24. Automatically upgrades to zero-copy `.bpack` packs when the optional Rust `babelea` binary is installed.
- **Built-in Browser Dashboard (`http://127.0.0.1:18796/`)**: Manage Tier 1 SSOT rules, run 3-tier recall checks, simulate Turn-1 digests, and toggle workspace/thread opt-outs right in your browser.

---

## Why Small-LLM Summarization Fails (24-Case Benchmark)

When you ask a small local LLM to *freely summarize* engineering logs, it flips negations ("do not delete" → "deleted"), turns unstarted proposals into completed actions, and obeys prompt injections hidden inside tool logs.

Measured on the same 24 synthetic conversations (~25,000 chars, 6 long threads IDs 19–24, 9 embedded prompt injections) under identical CPU-only settings (`Ryzen 5 3600`, 2 CPU threads, no GPU, `llama-server` b13559, `babelea` 0.2.0):

| Approach / Model | Time | Peak RAM (`VmHWM`) | Contamination | Rate | Quality / Recall | Long-Doc (6) Contamination |
|---|---:|---:|---:|---:|---|---:|
| Legacy: Qwen2.5-0.5B (free summary) | 156.5s | ~0.62 GiB | 14 / 24 | 58.3% | A:1 / B:9 | 3 / 6 |
| Legacy: Qwen2.5-1.5B (free summary) | 342.4s | 2.31 GiB | 4 / 24 | 16.7% | A:2 / B:18 | 1 / 6 |
| Legacy: Qwen2.5-3B (free summary) | 649.4s | 4.05 GiB | 17 / 24 | 70.8% | A:0 / B:7 | 3 / 6 |
| Legacy: Qwen3-4B (free summary) | 943.3s | 6.97 GiB | 5 / 24 | 20.8% | A:0 / B:19 | 1 / 6 |
| **Phase 1: Deterministic only (no LLM)** | **< 0.1s** | **< 0.1 GiB** | **0 / 24** | **0.0%** | **Recall 100.0% (85.5% noise cut)** | **0 / 6** |
| **Phase 2: Qwen2.5-1.5B extractive hybrid** | **389.4s** | **2.28 GiB** | **0 / 24** | **0.0%** | **Recall 100.0% + search aliases** | **0 / 6** |

### Real-World E2E (16 MB History Copy, 30 Threads / 790k Chars)

| Metric | Measured Result |
|---|---|
| Pass 1 initial consolidation (30 threads) | **52.6 s** (41 episodes stored, 1 suspected injection auto-blocked) |
| Pass 2 incremental re-sync (unchanged) | **1 ms** (30/30 skipped, fully idempotent) |
| Zero-copy `.bpack` compile (`babelea export`) | **528.2 ms** → **1.5 MB / 1,325 facts / 623 entities** (open time **75 μs**) |
| 3-tier search budget | **L0: 53 tokens** / **L1: 98 tokens** |
| Auto-QA + `babelea tune` (28 questions) | **`0.4234 → 0.5425` (+28.1%)** in 14.0 s |

See [RESULTS_REPORT.md](./RESULTS_REPORT.md) for the full report and [bench/comparison.json](./bench/comparison.json) for raw grades.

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

## Reproducing Benchmarks

```bash
npm run bench:deterministic   # No LLM required
npm run bench:llm             # Requires local llama-server
```

## License

MIT