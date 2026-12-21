# Babelea Memory Consolidator (v2 — OSS Edition)

**AIとの会話ログ（Claude Code / Codex CLI / T3 / 汎用JSONL / Markdown）を、ウソ・偽指示ゼロで自動整理して本家 Rust 製 Babelea（`.bpack`）へ定着させるローカル完結OSS。**

- **都度同期（`sync`）は AIなし・0.1秒級**: 夜間バッチを待たず、会話の区切りやフックで都度実行してもCPU負荷ほぼゼロ。
- **空き時間補強（`enrich` / `auto-tune`）は任意オプション**: PCが空いたときだけ、CPU専用軽量LLM（`Qwen2.5-1.5B`）で「言い換え検索語（例: `OOM → メモリ不足`）」を後付け補強し、自動QA生成＋`babelea tune` で検索設定を自己最適化。
- **原文アンカー型（Extractive-First）**: 軽量LLMに文章の要約・書き換えをさせず、JSON Schema / GBNF 制約で「重要文IDの選択・固定タグ分類・言い換え語展開」のみを実行 → **24件実機ベンチマークで記憶汚染率 0.0%（0/24）・重要事実回収率 100.0% を実証**。
- **GPU不要 / 外部API課金なし / 外部npm依存ゼロ / Linux・Windows対応（Node.js 24）**

---

## 2段階アーキテクチャ（都度同期 ＋ 空き時間補強）

```text
会話ログ（Claude Code / Codex CLI / T3 SQLite / 汎用JSONL / Markdown）
        │
        ▼
【1. 都度同期: sync】（AIなし・0.1秒級・毎回実行OK）
  ・秘密情報マスク / 偽指示(Prompt Injection)隔離
  ・反復ノイズ・雑談を約85%カット / 話題セグメント化
  ・本家 Babelea (.bpack) へ即時定着（増分スキップは1ms）
        │
        ▼ （任意：PCが空いているときだけ裏で実行）
【2. 空き時間補強: enrich & auto-tune】（CPU軽量LLM / 自己最適化）
  ・Qwen2.5-1.5B (GBNF制約) で言い換え検索語と詳細タグを後付け
  ・過去エピソードから自動でQAテスト生成 → `babelea tune` で検索精度を自己改善
        │
        ▼
【3. 3階層記憶検索: search / MCP】（ミリ秒・厳密トークン予算）
  ・L0: 見出し・タグ・出典IDのみ（超省トークン）
  ・L1: Babelea トークン予算内パック＋原文アンカー
  ・L2: 元エピソードの全文コンテキスト
```

---

## クイックスタート（Node.js 24）

```bash
# 全テスト一括実行（外部npm依存ゼロ）
npm test

# 1. 都度同期（Claude Code / Codex / T3 / JSONL / Markdown を自動判別）
node src/cli.mjs sync --input ~/.claude/projects/my-app/ --store ./my-babelea-store
node src/cli.mjs sync --input ./t3-history-copy.sqlite --store ./my-babelea-store

# 2. 3階層記憶検索（L0: 索引 / L1: 原文アンカー / L2: 詳細）
node src/cli.mjs search --store ./my-babelea-store --query "DBポート設定" --level L1 --budget 256

# 3. 空き時間の軽量LLM補強（任意: ローカル llama-server 起動時）
node src/cli.mjs enrich --input ./t3-history-copy.sqlite --store ./my-babelea-store --port 8080 --model qwen2.5-1.5b-instruct-q4_k_m.gguf

# 4. 自己評価（自動QA生成）＆本家 babelea tune による自己最適化（任意）
node src/cli.mjs auto-tune --store ./my-babelea-store --budget 256

# 5. 読み取り専用 3階層 MCP サーバー起動
node src/mcp-server.mjs ./my-babelea-store
```

---

## 対応ログ形式（`src/adapters/index.mjs`）

| `--format` | 対象ツール・形式 |
|---|---|
| `auto`（既定） | 拡張子・ファイル内容から自動判別 |
| `claude-code` | Claude Code セッション JSONL（ファイルまたはディレクトリ） |
| `codex` | Codex CLI セッション JSONL |
| `gemini-cli` / `cursor` / `cline` / `json` | Gemini CLI / Cursor / Cline / OpenCode 互換 JSON 会話ログ |
| `t3-sqlite` | T3 会話履歴 SQLite（`messages` テーブル） |
| `jsonl` | 汎用 JSONL（`{ threadId?, role, text\|content, timestamp? }`） |
| `markdown` | Markdown / テキスト会話ログ（`.md` / `.txt`） |

### 各ハーネス・OS 向け設定テンプレート

[integrations/README.md](./integrations/README.md) に、**Claude Code / Codex CLI / Cursor / Windsurf / Cline / Linux systemd / Windows Task Scheduler** 向けのコピペ用テンプレートを収録しています。全ハーネスで同じ `--store` を指すことで、ハーネスをまたいだ長期記憶共有が可能です。

また、常駐で定期同期したい場合は `watch` コマンドも使えます：

```bash
node src/cli.mjs watch --input ~/.claude/projects --store ./my-babelea-store --interval 300
```

---

## 実機検証サマリ（詳細: [RESULTS_REPORT.md](./RESULTS_REPORT.md)）

- **24件回帰ベンチマーク（Ryzen 5 3600・CPU 2スレッド・GPU不使用）**:
  - 旧 1.5B 自由要約: 誤情報 **4/24 (16.7%)** / 342.4s
  - 新 `sync`（AIなし）: 誤情報 **0/24 (0.0%)** / 重要事実回収 **100.0%** / 長文ノイズ削減 **85.5%** / **< 0.1s**
  - 新 `enrich`（1.5B 非生成ハイブリッド）: 誤情報 **0/24 (0.0%)** / 回収 **100.0%** / 言い換え語自動展開 / ピークRAM **2.28 GiB**
- **16MB 実会話履歴コピー E2E**:
  - 30スレッド（79万文字）→ **1,325 facts / 1.5 MB `.bpack`**（オープン **75 μs**）、増分再実行 **1 ms**
  - 自動QA 28問 → `babelea tune` 自己最適化で検索スコア **0.4234 → 0.5425（+28.1% 改善）**
