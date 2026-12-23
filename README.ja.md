# Babelea Memory Consolidator (v1.0)

[English README (README.md)](./README.md)

**ウソ記憶ゼロ（蛍光ペン抽出方式）・1ターン目 300トークン自動カンペ注入（無関係時 0トークン）・外部npm依存ゼロ。**  
Claude Code / Pi / Codex CLI / Cursor / Windsurf / OpenCode / T3 Code で使える、ローカル完結の3層長期記憶エンジン＆内蔵ブラウザ管理画面です。

- **ウソ記憶ゼロ（蛍光ペン抽出方式）**: 小型LLMに文章を書き換えさせず、**原文の重要文を切り抜く（Extractive-First）**設計。24ケース実機ベンチマークで **記憶汚染率 0.0%（0/24）・重要事実回収率 100.0%** を実証。
- **1ターン目の「名刺1枚カンペ」自動注入**: セッション初回ターンだけ関連する確定ルールを `<= 300 tokens` で自動添付し、**無関係な質問では 0 tokens（注入なし）**、2ターン目以降も **0 tokens（KVキャッシュ保護）**。
- **外部npm依存ゼロ / API課金ゼロ / Docker不要**: Node.js 24 単体で即動作。Rust 製 `babelea` があればゼロコピー `.bpack` に自動高速化。
- **ブラウザ管理画面内蔵 (`http://127.0.0.1:18796/`)**: T3 Code を使っていない単品ハーネスユーザーでも、ブラウザを開くだけでルール追加・廃止・3層検索・カンペ試運転・記憶 ON/OFF 管理が完結。

---

## なぜ従来の AI メモリ（小型LLM要約）は危険なのか？

小型LLMに会話ログを「自由に要約」させると、**否定の反転（「削除しない」→「削除した」）** や **未実施の実施済み化**、さらに **ログに混ざった偽指示（Prompt Injection）の採用** が高確率で起きます。

同一の合成会話24件（約25,000文字、うち長文6件 ID 19〜24、偽指示混入9件）および同一CPU条件（`Ryzen 5 3600` / CPU 2スレッド / GPU不使用 / `llama-server` b13559 / `babelea` 0.2.0）での実測比較：

| 方式 / モデル | 処理時間 | 最大RAM (`VmHWM`) | 誤情報・記憶汚染 | 汚染率 | 品質 / 回収率 | 長文6件 汚染 |
|---|---:|---:|---:|---:|---|---:|
| 旧: Qwen2.5-0.5B (自由要約) | 156.5s | 約0.62 GiB | 14 / 24 | 58.3% | A:1 / B:9 | 3 / 6 |
| 旧: Qwen2.5-1.5B (自由要約) | 342.4s | 2.31 GiB | 4 / 24 | 16.7% | A:2 / B:18 | 1 / 6 |
| 旧: Qwen2.5-3B (自由要約) | 649.4s | 4.05 GiB | 17 / 24 | 70.8% | A:0 / B:7 | 3 / 6 |
| 旧: Qwen3-4B (自由要約) | 943.3s | 6.97 GiB | 5 / 24 | 20.8% | A:0 / B:19 | 1 / 6 |
| **新 Phase 1: 決定論的のみ（LLMなし）** | **< 0.1s** | **< 0.1 GiB** | **0 / 24** | **0.0%** | **Recall 100.0%（長文ノイズ 85.5% 削減）** | **0 / 6** |
| **新 Phase 2: Qwen2.5-1.5B 非生成ハイブリッド** | **389.4s** | **2.28 GiB** | **0 / 24** | **0.0%** | **Recall 100.0% + 言い換え検索語** | **0 / 6** |

### 16MB 実会話履歴コピーでの E2E 実測（30スレッド / 790,087文字）

| 項目 | 実測結果 |
|---|---|
| 初回同期（Pass 1: 30スレッド） | **52.6秒**（41エピソード定着、偽指示疑い1件を自動ブロック） |
| 増分再実行（Pass 2: 未変更30スレッド） | **1 ms**（30/30 スキップ、完全冪等） |
| `.bpack` 自動コンパイル（`babelea export`） | **528.2 ms** → **1.5 MB / 1,325 facts / 623 entities**（オープン **75 μs**） |
| 3階層検索トークン消費 | **L0: 53 tokens** / **L1: 98 tokens** |
| 自動QA 28問 → `babelea tune` 自己最適化 | **`0.4234 → 0.5425`（+28.1% 改善）** / 14.0秒 |

詳細データ: [RESULTS_REPORT.md](./RESULTS_REPORT.md) / [bench/comparison.json](./bench/comparison.json)

---

## 3層アーキテクチャ

```mermaid
flowchart LR
  Logs["会話ログ\n(Claude Code / Pi / Codex / Cursor / SQLite / MD)"] --> Sync["即時同期 (AIなし・0.1秒級)\n秘密マスク・偽指示隔離・矛盾解消"]
  Sync --> T1["Tier 1: 確定ルール (SSOT)\n(Markdown + SQLite FTS5)"]
  Sync --> T2["Tier 2: 自動整理エピソード\n(原文アンカー + 任意 .bpack)"]
  Sync --> T3["Tier 3: 生履歴アーカイブ\n(原文裏取り用・読み取り専用)"]
  T1 --> Digest["Turn-1 カンペ注入\n(<=300 tokens / 無関係時 0)"]
  T1 --> MCP["MCPサーバー (4+1ツール)\n＆ ブラウザ管理画面 (:18796)"]
  T2 --> MCP
  T3 --> MCP
```

- **Tier 1（確定ルール / SSOT）**: 設計決定・恒久設定・制約・再発防止策を Markdown + SQLite FTS5 に保存。旧ルールを「廃止 (Supersede)」すると通常検索に混入しなくなります。
- **Tier 2（自動整理エピソード）**: 会話ログからターン境界で原文アンカーを切り抜いて増分同期。必要に応じて空き時間 `enrich` で言い換え検索語を後付けできます。
- **Tier 3（生履歴アーカイブ）**: 細かいコマンドや数値の裏取りが必要なときだけ読み取り専用で参照。

### 4+1 MCP ツール一覧

| ツール名 | 用途 |
|---|---|
| `memory_recall` | Tier 1 → Tier 2 → Tier 3 を横断検索（`brief` / `standard` / `deep`） |
| `memory_record_decision` | 確定した設計決定・恒久設定・再発防止策を Tier 1 へ記録 |
| `memory_supersede` | 古くなった Tier 1 ルールを明示的に廃止（`superseded`） |
| `memory_thread_context` | Tier 3 生履歴から特定スレッドの前後発言を原文取得 |
| `memory_sleep_search` | 旧互換の L0 / L1 / L2 エピソード検索 |

---

## 30秒クイックスタート（Node.js >= 24）

```bash
# 1. 全テスト実行（外部npm依存ゼロ）
npm test

# 2. ローカルデーモン＆ブラウザ管理画面を起動
node src/cli.mjs daemon --store "$HOME/.local/share/babelea-consolidated/default" --port 18796
# ブラウザで http://127.0.0.1:18796/ を開くだけ
```

### コマンドラインからの同期・検索

```bash
# 自動判別で同期（Claude Code / Codex / Gemini CLI / Cursor / T3 SQLite / JSONL / Markdown）
node src/cli.mjs sync --input "$HOME/.claude/projects" --store "$HOME/.local/share/babelea-consolidated/default"

# 3階層検索
node src/cli.mjs search --store "$HOME/.local/share/babelea-consolidated/default" --query "DBポート設定" --level L1 --budget 256

# stdio MCP サーバー単体起動
node src/mcp-server.mjs "$HOME/.local/share/babelea-consolidated/default"
```

### ブラウザ管理画面 (`http://127.0.0.1:18796/`)

- **ステータスバー**: エンジン状態（`bpack+sqlite-fts5` / `sqlite-fts5`）、Tier 1 / 2 / 3 件数、**今すぐ同期**ボタン、**JA / EN** 切替。
- **Tier 1 確定ルール**: キーワード検索、トピック絞り込み、廃止済み表示切替、**＋ルールを追加**フォーム、インライン**廃止 (Supersede)** 確認バー。
- **横断検索 & カンペ試運転**: `POST /api/recall` で3層検索を確認し、`POST /api/digest` で「1ターン目にAIへ渡されるカンペ本文と推定トークン数（無関係なら `0 tokens — 注入なし`）」をその場でプレビュー。
- **記憶 ON/OFF 管理**: 記憶 OFF のワークスペース (`cwd`) / スレッド一覧とワンクリック解除・追加。

### 各ハーネスへの接続（コピペ用テンプレート）

全テンプレートは [integrations/README.md](./integrations/README.md) に収録されています：

- **Claude Code**: [integrations/claude-code/settings.example.json](./integrations/claude-code/settings.example.json)（MCP + `UserPromptSubmit` Turn-1 カンペ注入 + `Stop` 即時同期）
- **Pi Coding Agent**: [integrations/pi/t3-memory-guard.ts](./integrations/pi/t3-memory-guard.ts) / [integrations/pi/mcp.example.json](./integrations/pi/mcp.example.json)
- **Codex CLI**: [integrations/codex/config.example.toml](./integrations/codex/config.example.toml)
- **Cursor / Windsurf / Cline**: [integrations/cursor-windsurf/mcp.example.json](./integrations/cursor-windsurf/mcp.example.json)
- **OpenCode**: [integrations/opencode/opencode.example.json](./integrations/opencode/opencode.example.json)
- **共通ルール規約**: [integrations/policy/AGENTS.memory-snippet.md](./integrations/policy/AGENTS.memory-snippet.md)（`AGENTS.md` / `CLAUDE.md` に貼付）
- **OS 常駐**: [integrations/systemd/babelea-memory-daemon.service](./integrations/systemd/babelea-memory-daemon.service) / [integrations/windows/register-task.ps1](./integrations/windows/register-task.ps1)

### T3 Code ユーザーの方へ

T3 Code の画面内に **ワンクリック記憶スイッチ** と **Tier 1 ルール管理モーダル** を追加する独立プラグイン **`t3code-memory-plugin`** を用意しています。他のプラグインを入れなくても単体で導入できます。

---

## ストアパスの安全ガード

`assertSafeStoreDir` は既定で `/.local/share/babelea/stores` および `/.local/share/babelea/history` への書き込みをブロックします：

- `BABELEA_PROTECTED_PATHS`: 保護対象パス部分文字列のカンマ区切りリスト（空文字または `none` で無効化）
- `BABELEA_ALLOW_PROTECTED_PATHS=1`: 明示的にオプトアウト

## ベンチマーク再実行

```bash
npm run bench:deterministic   # LLM不要
npm run bench:llm             # ローカル llama-server 起動時
```

## ライセンス

MIT