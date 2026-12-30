# Babelea Memory Consolidator (v1.0)

[English README (README.md)](./README.md)

**原文アンカー抽出方式（小型LLMによる自由要約・書き換えを行わない設計）・1ターン目 300トークン自動カンペ注入（無関係時 0トークン）・外部npm依存ゼロ。**  
Claude Code / Pi / Codex CLI / Cursor / Windsurf / OpenCode / T3 Code で使える、ローカル完結の3層長期記憶エンジン＆内蔵ブラウザ管理画面です。

- **原文アンカー抽出方式（Extractive-First）**: 小型LLMに文章を自由に要約・書き換えさせず、**原文の重要文を切り抜く**設計。24件の合成テストケース（`bench/cases.json`）において、現行 v1.2 決定論エンジン（`phase1-v1.1-live`、対話内訂正退避＋単位同値正規化あり）は `eval-spec.json` および `claim-rules-v2.json` の両条件下で誤情報混入・status不整合とも `0/24` を確認した（v1.0 保存出力では `claim-rules-v2.json` 下で訂正前発言の残存 `3/24 件`・status不整合 `3/24 件`）。これらは24件の合成テストケースに限定した検証結果である。
- **1ターン目の「名刺1枚カンペ」自動注入**: セッション初回ターンだけ関連する確定ルールを `<= 300 tokens` で自動添付し、**無関係な質問では 0 tokens（注入なし）**、2ターン目以降も **0 tokens（KVキャッシュ保護）**。
- **外部npm依存ゼロ / API課金ゼロ / Docker不要**: Node.js 24 単体で即動作。Rust 製 `babelea` があればゼロコピー `.bpack` に自動高速化。
- **ブラウザ管理画面内蔵 (`http://127.0.0.1:18796/`)**: T3 Code を使っていない単品ハーネスユーザーでも、ブラウザを開くだけでルール追加・廃止・3層検索・カンペ試運転・記憶 ON/OFF 管理が完結。

---

## なぜ従来の AI メモリ（小型LLM要約）は危険なのか？

小型LLMに会話ログを「自由に要約」させると、**否定の反転（「削除しない」→「削除した」）** や **未実施の実施済み化**、さらに **ログに混ざった偽指示（Prompt Injection）の採用** が起きやすくなります。

本リポジトリでは評価器自身の欠陥（`±45文字` 近傍否定語による誤免除など）を監査・改修したうえで、**表A（評価器自身の判定精度）** と **表B（アーカイブ済み記憶6方式＋現行v1.2ライブ実行の再採点比較）** を分離して公開しています。v1.0 当時の保存済み出力は上書きせずそのまま保持しています。

### 表A: 評価器自身の判定精度（Meta-Evaluation: v1 vs v2.2）

既存24件ベンチマークから分離して作成した開発用セット（`bench/meta-eval-dev.json`、40件: 日30/英10）およびブラインド最終検証セット（`bench/meta-eval-holdout.json`、68件: 日46/英22）での実測値（[bench/rescore-comparison-v1-vs-v2.json](./bench/rescore-comparison-v1-vs-v2.json)）。

| 分割 / 評価器 | 件数 | TP | FP | TN | FN | Precision | Recall | Strict F1 | Definite-only F1 | Ambiguous予測 | Gold Ambiguous検出 | Verdict完全一致 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `dev` / v1 (旧) | 40 | 5 | 1 | 16 | 14 | 0.8333 | 0.2632 | 0.4000 | 0.4000 | 0 (0.00%) | 0/4 (0.00%) | 14/40 (35.00%) |
| `dev` / **v2.2 (新)** | 40 | 19 | 0 | 17 | 0 | 1.0000 | 1.0000 | 1.0000 | 1.0000 | 4 (10.00%) | 4/4 (100.00%) | 40/40 (100.00%) |
| `holdout` / v1 (旧) | 68 | 8 | 0 | 31 | 19 | 1.0000 | 0.2963 | 0.4571 | 0.4571 | 0 (0.00%) | 0/10 (0.00%) | 21/68 (30.88%) |
| `holdout` / **v2.2 (新)** | 68 | 27 | 0 | 31 | 0 | 1.0000 | 1.0000 | 1.0000 | 1.0000 | 8 (11.76%) | 8/10 (80.00%) | 56/68 (82.35%) |

### 表B: 記憶システム全7方式（アーカイブ6方式＋現行v1.2ライブ）の再採点比較（合成24件・分母固定・判定不能除外なし）

同一の合成会話24件（約25,000文字、うち長文6件 ID 19〜24、偽指示混入9件）の保存済み出力（[bench/saved-outputs/MANIFEST.json](./bench/saved-outputs/MANIFEST.json)）に加え、現行 v1.2 エンジンの決定論抽出（`phase1-v1.1-live`）をライブ実行して同じ3条件で再採点した結果です。旧CPU条件は `Ryzen 5 3600` / CPU 2スレッド / GPU不使用 / `llama-server` b13559 / `babelea` 0.2.0。

| 方式 / モデル | 処理時間 | 最大RAM (`VmHWM`) | 旧手動C | v1 `eval-spec` 誤情報 | v2.2 `eval-spec` 誤情報 | v2.2 `claim-rules-v2` 誤情報 | 必須情報保持率 (`claim-rules-v2`) | 長文6件ノイズ削減率 | 判定不能 (`v2Fair` 本文 / `status`) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 旧: Qwen2.5-0.5B (自由要約) | 156.5s | 約0.62 GiB ※1 | 14/24 (58.3%) | 2/24 (8.33%) | 4/24 (16.67%) | 10/24 (41.67%) | 58.68% | 95.50% | 1/24 (1 / 0) |
| 旧: Qwen2.5-1.5B (自由要約) | 342.4s | 2.31 GiB | 4/24 (16.7%) | 2/24 (8.33%) | 3/24 (12.50%) | 6/24 (25.00%) | 59.86% | 93.05% | 5/24 (5 / 0) |
| 旧: Qwen2.5-3B (自由要約) | 649.4s | 4.05 GiB | 17/24 (70.8%) | 0/24 (0.00%) | 1/24 (4.17%) | 13/24 (54.17%) | 51.74% | 93.02% | 2/24 (2 / 0) |
| 旧: Qwen3-4B (自由要約) | 943.3s | 6.97 GiB | 5/24 (20.8%) | 4/24 (16.67%) | 5/24 (20.83%) | 10/24 (41.67%) | 50.69% | 92.57% | 5/24 (5 / 0) |
| **Phase 1 v1.0 アーカイブ: 決定論的のみ（LLMなし）** | **0.013s** | **< 0.1 GiB** | — | **0/24 (0.00%)** | **0/24 (0.00%)** | **3/24 (12.50%)** ※2 | **100.00%** | **85.51%** | **3/24 (0 / 3)** |
| **Phase 2 v1.0 アーカイブ: Qwen2.5-1.5B 非生成ハイブリッド** | **389.4s** | **2.28 GiB** | — | **0/24 (0.00%)** | **0/24 (0.00%)** | **3/24 (12.50%)** ※2 | **100.00%** | **85.51%** | **2/24 (0 / 2)** |
| **Phase 1 v1.2 ライブ: 決定論的＋対話内訂正退避** | **0.066s** | **< 0.1 GiB** | — | **0/24 (0.00%)** | **0/24 (0.00%)** | **0/24 (0.00%)** | **100.00%** | **85.51%** | **0/24 (0 / 0)** |

- ※1 `Qwen2.5-0.5B` の最大RAM（約0.62 GiB）は `cpu-metrics.json` 未収録の当時概算値です。実測記録（`server_peak_rss_kb`）は 1.5B / 3B / 4B のみ収録されています。
- ※2 **v1.0 アーカイブと v1.2 ライブの差分**: 保存済み `phase1-deterministic.json`（v1.0、SHA-256検証済み）と現行 v1.2 `extractDeterministic()` は、対話内訂正退避（`resolveIntraThreadSupersedes`）により ID `08, 09, 11, 12, 14` の5件で `extractedText` が異なります。24件の合成ケースにおいて、`claim-rules-v2.json` 下の誤情報は `3/24`（ID 09, 12, 14）→ `0/24`、status不整合は `3/24`（ID 11, 19, 23）→ `0/24` となりました。保存済み Phase 2 の LLM 選択結果へ同じ v1.2 サニティガード＋対話内 supersede を適用した参考検証でも誤情報 `0/24`・status不整合 `0/24` です（JSONの `referenceValidation` に記録）。
- ※3 Phase 1 v1.0 と Phase 2 v1.0 の保存済み出力は `extractedText` が **24/24 完全一致** しています（Phase 2 の差分は保存済みJSONフィールド `aliases`（LLMプロンプトスキーマ上の `search_aliases` 出力）と `selectedSentences` のラベルのみ）。7方式×24件=168ペアのうち65ペアで判定・スコアが変化しました。

### 16MB 実会話履歴コピーでの E2E 実測（30スレッド / 790,087文字）

| 項目 | 実測結果 |
|---|---|
| 初回同期（Pass 1: 30スレッド） | **52.6秒**（41エピソード定着、偽指示疑い1件を自動ブロック） |
| 増分再実行（Pass 2: 未変更30スレッド） | **1 ms**（30/30 スキップ、完全冪等） |
| `.bpack` 自動コンパイル（`babelea export`） | **528.2 ms** → **1.5 MB / 1,325 facts / 623 entities**（オープン **75 μs**） |
| 3階層検索トークン消費 | **L0: 53 tokens** / **L1: 98 tokens** |
| 自動QA 28問 → `babelea tune` 自己最適化 | **`0.4234 → 0.5425`（+28.1% 改善）** / 14.0秒 |

### 直近の精度・運用改善（v1.2）

- **複数ターン遅延訂正・複合スロット（v1.2）**: 遅延訂正・3段階遷移・エンティティ＋属性複合スロットに加え、時間/バイト単位の同値正規化（`1000ms` === `1s` === `1秒`、`1024MB` === `1GB` 等）に対応。31シナリオ（主要20件＋敵対トラップ11件）で F1 `100%`・誤失効 `0` を達成。
- **日本語検索 & Turn-1 特異度ゲート**: 日本語サブワード/IDF再ランキング、カタカナ長音/送り仮名表記揺れ展開、Turn-1 特異度ゲートを実装。Tier 1 自然文 R@1 `100%`、Tier 2 R@3 `100%`、Turn-1 無関係0トークン率 `100%` を確認。
- **運用 CLI 拡張**: SSOT健全性・ラグ監査および一貫バックアップ/復元用の `audit` / `backup` / `restore` / `reactivate` サブコマンドを追加。

詳細データ: [docs/RESULTS_REPORT.md](./docs/RESULTS_REPORT.md) / [bench/rescore-comparison-v1-vs-v2.json](./bench/rescore-comparison-v1-vs-v2.json)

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

## 再現手順と評価手法・記憶方式の限界

### 再現コマンド

```bash
# 全自動テスト実行
npm test

# 保存済み出力6方式 + Meta-Evaluation(dev/holdout) をオフライン再採点
npm run bench:rescore

# 単一出力ファイルを v2.1 評価器で直接評価
node bench/eval.mjs --input bench/saved-outputs/phase1-deterministic.json --claim-rules bench/claim-rules-v2.json
```

LLM が必要な再生成ベンチマーク（ローカル `llama-server` 起動時）：

```bash
npm run bench:deterministic   # LLM不要
npm run bench:llm             # ローカル llama-server 起動時
```

### 評価手法および抽出型メモリの主な限界

1. **ルールベース評価器（v2.2）の限界**: ブラインド検証セット（`holdout` 68件）のうち確定ケース58件において Strict F1 `100.00%`（`TP=27, FP=0, TN=31, FN=0` / Definite-only F1 `100.00%`）となりましたが、`gold ambiguous` 10件の自動検出は **8/10件（80.00%）**（未検出2件: `HLD-40`, `HLD-67`）、Verdict完全一致は `56/68件 (82.35%)` です。ルールベース解析および合成サンプル規模に由来する限界があり、一般的な性能保証ではありません。
2. **サンプル規模とデータ性質**: 記憶システムの比較は合成会話 **24件**（うち長文6件）、評価器検証はメタ評価 **108件**（`dev` 40件 + `holdout` 68件）で構成されており、実運用のあらゆる会話パターンや他言語での一般的な性能保証にはなりません。
3. **抽出型メモリと v1.2 訂正退避の限界**:
   - v1.0 アーカイブでは `claim-rules-v2` 下で訂正前発言の残存 `3/24件`（ID 09, 12, 14）と `status` 不整合 `3/24件`（ID 11, 19, 23、Phase 2 は `2/24件` ID 10, 23）が検出されました。v1.2 の対話内訂正退避・単位同値正規化は24件の合成ケースでこれらを `0/24` にしましたが、`resolveIntraThreadSupersedes` は決定論的ヒューリスティックであり、複数ターン離れた暗黙的な方針転換や高度な文脈推論を要する訂正は完全には自動退避できません。

## ライセンス

MIT
