# Multi-Harness Integrations

各 AI コーディングハーネス（Claude Code / Pi / Codex CLI / Cursor / Windsurf / Cline / OpenCode / T3 Code）から **Babelea Memory Consolidator** の **3層長期記憶**・**Turn-1 カンペ自動注入（<= 300 tokens / 無関係時 0 tokens）**・**即時差分同期**・**ローカルブラウザ管理画面 (`http://127.0.0.1:18796/`)** を使うための設定テンプレート集です。

## 対応ハーネス一覧

| ハーネス / OS | Turn-1 カンペ自動注入 | 会話完了時の即時同期 | MCP ツール | テンプレート |
|---|---|---|---|---|
| **Claude Code** | `UserPromptSubmit` (`turn1-digest-hook.mjs`) | `Stop` (`stop-sync-hook.mjs`) | `babelea-memory` | [claude-code/settings.example.json](./claude-code/settings.example.json) |
| **Pi Coding Agent** | `t3-memory-guard.ts` (`before_agent_start`) | `t3-memory-guard.ts` (`agent_settled`) | `babelea-memory` | [pi/t3-memory-guard.ts](./pi/t3-memory-guard.ts) / [pi/mcp.example.json](./pi/mcp.example.json) |
| **Codex CLI** | `AGENTS.md` 規約 + `memory_recall` | `daemon` / `watch` / systemd | `babelea_memory` | [codex/config.example.toml](./codex/config.example.toml) |
| **Cursor / Windsurf / Cline** | 規約スニペット + `memory_recall` | `daemon` / `watch` / systemd | `babelea-memory` | [cursor-windsurf/mcp.example.json](./cursor-windsurf/mcp.example.json) |
| **OpenCode** | `AGENTS.md` 規約 + `memory_recall` | `daemon` / `watch` / systemd | `babelea-memory` | [opencode/opencode.example.json](./opencode/opencode.example.json) |
| **共通ルール規約** | 任意ハーネスの `AGENTS.md` / `CLAUDE.md` に貼付 | — | 4+1ツール運用指針 | [policy/AGENTS.memory-snippet.md](./policy/AGENTS.memory-snippet.md) |
| **Linux (systemd デーモン)** | `:18796` `/api/digest` 常駐提供 | `:18796` `/api/sync` 即時同期 | — | [systemd/babelea-memory-daemon.service](./systemd/babelea-memory-daemon.service) |
| **Linux (systemd タイマー)** | — | 5分ごとの増分 `sync` / 30分ごとの `enrich` | — | [systemd/babelea-consolidate.service](./systemd/babelea-consolidate.service) / [.timer](./systemd/babelea-consolidate.timer) |
| **Windows (Task Scheduler)** | — | 5分ごとの増分 `sync` | — | [windows/register-task.ps1](./windows/register-task.ps1) |

## セットアップ手順

### 1. ローカルデーモン＆ブラウザ管理画面を起動（推奨）

```bash
node /ABS/PATH/TO/babelea-memory-consolidator/src/cli.mjs daemon \
  --store "$HOME/.local/share/babelea-consolidated/default" \
  --port 18796
```

起動したらブラウザで `http://127.0.0.1:18796/` を開くと、Tier 1 確定ルール管理・3層横断検索・Turn-1 カンペ試運転・記憶 ON/OFF 管理がそのまま使えます。

### 2. Claude Code（Level 4 フック込み）

[claude-code/settings.example.json](./claude-code/settings.example.json) を `~/.claude/settings.json` にマージし、パスを環境に合わせて書き換えてください。

- `turn1-digest-hook.mjs` (`UserPromptSubmit`):
  - 初回ターンのみ `POST http://127.0.0.1:18796/api/digest` を呼び出し、関連ルールがあるときだけ `<memory_ssot_digest>...</memory_ssot_digest>` を標準出力へ返します（無関係時は出力ゼロ＝**0 tokens**）。
  - 同一 `session_id` の 2 ターン目以降は `${TMPDIR}/babelea-cc-turn1-<hash>.flag` により即 `exit 0`（0 bytes）し、KV キャッシュを壊しません。
  - `#no-memory` / `/no-memory` が含まれると `POST /api/thread-policy` (`disabled: true`) を通知して出力ゼロで終了します。
  - デーモン未起動やタイムアウト（350ms）時はエラーを出さず fail-open（`exit 0`）します。
- `stop-sync-hook.mjs` (`Stop`):
  - まず `POST /api/sync` (`wait: false`, timeout 400ms) を試し、デーモン未起動時はデタッチされたバックグラウンド `cli.mjs sync` を起動して即終了します。

### 3. Pi Coding Agent

1. [pi/t3-memory-guard.ts](./pi/t3-memory-guard.ts) を `~/.pi/agent/extensions/t3-memory-guard.ts` に配置します。
2. [pi/mcp.example.json](./pi/mcp.example.json) の内容を `~/.pi/agent/mcp.json` にマージします。
3. 必要に応じて環境変数でパスを上書きできます:
   - `BABELEA_STORE_DIR`（既定: `~/.local/share/babelea-consolidated/default`）
   - `BABELEA_DAEMON_URL`（既定: `http://127.0.0.1:18796`）

### 4. 複数ハーネスでの記憶共有

すべてのハーネスで同じストア（例: `$HOME/.local/share/babelea-consolidated/default`）を指定すると、**「Claude Code で記録した設計決定」を Pi や Codex CLI、Cursor からそのまま検索・Turn-1 注入**できます。
