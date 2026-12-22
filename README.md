# Babelea Memory Consolidator (v2 — OSS Edition)

[日本語版 README (README.ja.md)](./README.ja.md)

**A zero-dependency local memory consolidator that turns AI conversation logs (Claude Code, Codex CLI, Gemini CLI, Cursor, T3 SQLite, JSONL, Markdown) into verified long-term memory packs (`.bpack`) for [Babelea](https://github.com/Parumezatizu/babelea) with zero hallucination and zero prompt-injection leakage.**

- **Instant Deterministic Sync (`sync`, < 0.1s, no AI)**: Safe to run after every session or hook with negligible CPU overhead.
- **Optional Idle Enrichment (`enrich` / `auto-tune`)**: Runs an on-demand CPU-only small LLM (`Qwen2.5-1.5B` with GBNF / JSON Schema constraints) only when idle to add cross-lingual search aliases and auto-tune retrieval profiles.
- **Extractive-First Design**: Never lets a small LLM rewrite or summarize facts—only selects verbatim sentence IDs, classifies fixed tags, and expands search aliases. Verified at **0.0% contamination (0/24)** and **100.0% recall** on the 24-case regression suite.
- **Zero external npm dependencies / No GPU / No paid API / Linux & Windows (Node.js >= 24)**.

## Architecture

1. **Instant Sync (`sync`)**: Secret redaction, prompt-injection quarantine, code-block compression, turn-boundary episode chunking, cross-thread supersede resolution (with `prod`/`dev` isolation), bilingual technical thesaurus + identifier decomposition, and zero-copy `.bfacts` -> `.bpack` compilation.
2. **Idle Enrichment & Auto-Tune (`enrich` / `auto-tune`)**: Optional on-demand local LLM alias expansion (`llama-server`), automated QA generation, and `babelea tune` profile optimization.
3. **3-Tier Federated Search (`search` / MCP)**:
   - `L0`: Compact hit snippet, tags, and source IDs.
   - `L1`: Token-budgeted Babelea pack + prioritized verbatim anchors.
   - `L2`: Full episode context + `supersededHistory`.
   - Read-only stdio MCP server (`src/mcp-server.mjs`) with non-blocking async execution.

## Quick Start (Node.js >= 24)

```bash
# Run all tests (zero external dependencies)
npm test

# 1. Instant sync (auto-detects Claude Code, Codex, T3 SQLite, JSONL, Markdown)
node src/cli.mjs sync --input ~/.claude/projects/my-app/ --store ./my-babelea-store
node src/cli.mjs sync --input ./t3-history-copy.sqlite --store ./my-babelea-store

# 2. 3-tier memory search (L0 / L1 / L2)
node src/cli.mjs search --store ./my-babelea-store --query "DB port setting" --level L1 --budget 256

# 3. Optional idle LLM enrichment (when local llama-server is running)
node src/cli.mjs enrich --input ./t3-history-copy.sqlite --store ./my-babelea-store --port 8080 --model qwen2.5-1.5b-instruct-q4_k_m.gguf

# 4. Optional self-evaluation & babelea tune
node src/cli.mjs auto-tune --store ./my-babelea-store --budget 256

# 5. Read-only MCP server
node src/mcp-server.mjs ./my-babelea-store
```

## Supported Log Formats (`src/adapters/index.mjs`)

| `--format` | Target Tool / Format |
|---|---|
| `auto` (default) | Auto-detected from extension and content |
| `claude-code` | Claude Code session JSONL (file or directory) |
| `codex` | Codex CLI session JSONL |
| `gemini-cli` / `cursor` / `cline` / `json` | Gemini CLI / Cursor / Cline / OpenCode JSON logs |
| `t3-sqlite` | T3 conversation history SQLite (`messages` table) |
| `jsonl` | Generic JSONL (`{ threadId?, role, text\|content, timestamp? }`) |
| `markdown` | Markdown / plain text logs (`.md` / `.txt`) |

See [integrations/README.md](./integrations/README.md) for copy-paste templates for Claude Code, Codex CLI, Cursor, Windsurf, Cline, Linux `systemd`, and Windows Task Scheduler.

## Store Path Safety Guard

By default, `assertSafeStoreDir` blocks writes to `/.local/share/babelea/stores` and `/.local/share/babelea/history` to prevent accidental mutation of live stores. You can configure this via environment variables:

- `BABELEA_PROTECTED_PATHS`: Comma-separated protected path substrings (set to `none` or empty string to disable).
- `BABELEA_ALLOW_PROTECTED_PATHS=1`: Explicitly opt out of path blocking.

## Reproducing Benchmarks

Raw benchmark output logs (`bench/results-v2-*.json`) are excluded from Git and can be regenerated from `bench/cases.json` and `bench/eval-spec.json`:

```bash
# Deterministic mode (no LLM required)
npm run bench:deterministic

# Hybrid LLM mode (requires local llama-server)
npm run bench:llm
```

See [RESULTS_REPORT.md](./RESULTS_REPORT.md) for full benchmark results.

## License

MIT