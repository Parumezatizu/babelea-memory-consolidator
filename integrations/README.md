# Multi-Harness Integrations

各 AI コーディングハーネスから **Babelea Memory Consolidator** をそのまま使うための設定テンプレート集です。

| ハーネス / OS | 自動同期（`sync`） | 3階層記憶検索（MCP） | 設定テンプレート |
|---|---|---|---|
| **Claude Code** | `Stop` フックで会話終了時に即 `sync`（0.3秒） | `mcpServers` に `babelea-memory-mcp` 登録 | [claude-code/settings.example.json](./claude-code/settings.example.json) |
| **Codex CLI** | `watch` または systemd / タスクスケジューラ | `[mcp_servers.babelea_memory]` 登録 | [codex/config.example.toml](./codex/config.example.toml) |
| **Cursor / Windsurf / Cline** | `watch` または定期 `sync` | `mcp.json` に `babelea-memory-mcp` 登録 | [cursor-windsurf/mcp.example.json](./cursor-windsurf/mcp.example.json) |
| **T3 Code** | `t3-history.sqlite` のコピーを定期 `sync` | `t3_mcp_server_update` で `src/mcp-server.mjs` を登録 | 本書・ルート `README.md` 参照 |
| **Linux (systemd)** | 5分ごとの増分 `sync`（変更なし時は 1ms で終了） | 任意のハーネスから共通ストアを参照 | [systemd/babelea-consolidate.service](./systemd/babelea-consolidate.service) / [.timer](./systemd/babelea-consolidate.timer) |
| **Windows (Task Scheduler)** | 5分ごとの増分 `sync` | 任意のハーネスから共通ストアを参照 | [windows/register-task.ps1](./windows/register-task.ps1) |

## 複数ハーネスでの記憶共有パターン

すべてのハーネスで **`--store ~/.babelea-consolidated/default`** のように同じストアディレクトリを指定すると、
**「Claude Code で決めた設計」を Codex CLI や Cursor からそのまま 3階層検索（L0/L1/L2）できる**ようになります。
