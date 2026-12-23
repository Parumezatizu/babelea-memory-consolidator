/**
 * Self-contained local browser dashboard for Babelea Memory Consolidator.
 * Zero external CDN, font, or JS dependencies. Safe against XSS via strict escaping
 * and textContent-only DOM updates for server-returned strings.
 */

function escapeHtmlAttr(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Renders the single-page local web dashboard HTML.
 * @param {{ title?: string, lang?: "ja" | "en", daemonLabel?: string }} [options]
 * @returns {string}
 */
export function renderDashboardHtml(options = {}) {
  const initialLang = options.lang === "en" ? "en" : "ja";
  const pageTitle = escapeHtmlAttr(
    options.title || "Babelea Memory Console"
  );

  return `<!DOCTYPE html>
<html lang="${initialLang}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="light dark" />
  <title>${pageTitle}</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f6f7f9;
      --surface: #ffffff;
      --surface-2: #eef1f5;
      --border: #d5dbe3;
      --text: #161b22;
      --muted: #57606a;
      --accent: #0f62fe;
      --accent-hover: #0043ce;
      --accent-soft: #e8f0fe;
      --ok: #1a7f37;
      --ok-soft: #e6f4ea;
      --warn: #9a6700;
      --warn-soft: #fff8c5;
      --danger: #cf222e;
      --danger-soft: #ffebe9;
      --radius: 8px;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Noto Sans JP", sans-serif;
    }

    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0d1117;
        --surface: #161b22;
        --surface-2: #1f2630;
        --border: #30363d;
        --text: #e6edf3;
        --muted: #8b949e;
        --accent: #4c8dff;
        --accent-hover: #70a5ff;
        --accent-soft: rgba(76, 141, 255, 0.16);
        --ok: #3fb950;
        --ok-soft: rgba(63, 185, 80, 0.15);
        --warn: #d29922;
        --warn-soft: rgba(210, 153, 34, 0.16);
        --danger: #f85149;
        --danger-soft: rgba(248, 81, 73, 0.16);
      }
    }

    * { box-sizing: border-box; }

    body {
      margin: 0;
      font-family: var(--sans);
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
      font-size: 14px;
    }

    .app {
      max-width: 1120px;
      margin: 0 auto;
      padding: 16px;
    }

    header.topbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 14px 16px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      margin-bottom: 12px;
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      min-width: 0;
    }

    .brand-mark {
      width: 28px;
      height: 28px;
      border-radius: 6px;
      background: var(--text);
      color: var(--surface);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-family: var(--mono);
      font-weight: 700;
      font-size: 13px;
      flex-shrink: 0;
    }

    .brand h1 {
      margin: 0;
      font-size: 16px;
      font-weight: 700;
      letter-spacing: -0.01em;
    }

    .brand .subtitle {
      font-size: 12px;
      color: var(--muted);
    }

    .topbar-actions {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }

    .status-grid {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 10px;
      margin-bottom: 12px;
    }

    .stat-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 12px 14px;
    }

    .stat-label {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--muted);
      margin-bottom: 4px;
    }

    .stat-value {
      font-family: var(--mono);
      font-size: 18px;
      font-weight: 700;
      display: flex;
      align-items: center;
      gap: 6px;
      word-break: break-word;
    }

    .badge {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      font-family: var(--mono);
      border: 1px solid transparent;
    }

    .badge-ok { background: var(--ok-soft); color: var(--ok); border-color: var(--ok); }
    .badge-warn { background: var(--warn-soft); color: var(--warn); border-color: var(--warn); }
    .badge-danger { background: var(--danger-soft); color: var(--danger); border-color: var(--danger); }
    .badge-neutral { background: var(--surface-2); color: var(--muted); border-color: var(--border); }
    .badge-accent { background: var(--accent-soft); color: var(--accent); border-color: var(--accent); }

    nav.tabs {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-bottom: 12px;
    }

    button, input, select, textarea {
      font-family: inherit;
      font-size: 14px;
      color: inherit;
    }

    .btn {
      min-height: 44px;
      padding: 0 14px;
      border-radius: var(--radius);
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      font-weight: 600;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      transition: background 0.12s ease, border-color 0.12s ease;
    }

    .btn:hover:not(:disabled) { background: var(--surface-2); }
    .btn:disabled { opacity: 0.55; cursor: not-allowed; }

    .btn-primary {
      background: var(--accent);
      border-color: var(--accent);
      color: #ffffff;
    }

    .btn-primary:hover:not(:disabled) {
      background: var(--accent-hover);
      border-color: var(--accent-hover);
    }

    .btn-danger {
      background: var(--danger-soft);
      border-color: var(--danger);
      color: var(--danger);
    }

    .btn-sm {
      min-height: 44px;
      padding: 0 12px;
      font-size: 13px;
    }

    .tab-btn {
      min-height: 44px;
      padding: 0 14px;
      border-radius: var(--radius);
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--muted);
      font-weight: 600;
      cursor: pointer;
    }

    .tab-btn[aria-selected="true"] {
      background: var(--text);
      border-color: var(--text);
      color: var(--surface);
    }

    .panel {
      display: none;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 16px;
    }

    .panel.active { display: block; }

    .section-head {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-bottom: 12px;
    }

    .section-head h2 {
      margin: 0;
      font-size: 15px;
      font-weight: 700;
    }

    .controls-row {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
      margin-bottom: 12px;
    }

    .input, .select, .textarea {
      min-height: 44px;
      padding: 8px 12px;
      border: 1px solid var(--border);
      border-radius: var(--radius);
      background: var(--bg);
      color: var(--text);
      width: 100%;
    }

    .textarea {
      min-height: 84px;
      resize: vertical;
      font-family: var(--mono);
      font-size: 13px;
    }

    .input-grow { flex: 1 1 220px; }

    .check-label {
      min-height: 44px;
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 0 10px;
      border: 1px solid var(--border);
      border-radius: var(--radius);
      background: var(--bg);
      cursor: pointer;
      user-select: none;
    }

    .check-label input { width: 18px; height: 18px; margin: 0; }

    .pill-row {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-bottom: 12px;
    }

    .pill {
      min-height: 44px;
      padding: 0 12px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--muted);
      font-size: 12px;
      font-family: var(--mono);
      font-weight: 600;
      cursor: pointer;
    }

    .pill.active {
      background: var(--accent-soft);
      color: var(--accent);
      border-color: var(--accent);
    }

    .form-card {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 14px;
      margin-bottom: 14px;
    }

    .form-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 10px;
    }

    .form-field { display: flex; flex-direction: column; gap: 4px; }
    .form-field.full { grid-column: 1 / -1; }
    .form-field label { font-size: 12px; font-weight: 600; color: var(--muted); }

    .card-list { display: flex; flex-direction: column; gap: 10px; }

    .rule-card {
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 14px;
      background: var(--bg);
    }

    .rule-card.superseded { opacity: 0.72; }

    .rule-head {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: flex-start;
      gap: 8px;
      margin-bottom: 6px;
    }

    .rule-title { font-weight: 700; font-size: 15px; }
    .rule-meta { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
    .rule-summary { margin: 6px 0; white-space: pre-wrap; word-break: break-word; }
    .rule-id { font-family: var(--mono); font-size: 12px; color: var(--muted); }

    .supersede-bar {
      margin-top: 10px;
      padding: 10px;
      border: 1px dashed var(--danger);
      border-radius: var(--radius);
      background: var(--danger-soft);
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .split-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 14px;
    }

    .subpanel {
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 14px;
      background: var(--bg);
    }

    .subpanel h3 { margin: 0 0 10px 0; font-size: 14px; }

    pre.output {
      margin: 10px 0 0 0;
      padding: 12px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      font-family: var(--mono);
      font-size: 12px;
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 360px;
      overflow: auto;
    }

    .toast {
      position: fixed;
      right: 16px;
      bottom: 16px;
      padding: 10px 14px;
      border-radius: var(--radius);
      background: var(--text);
      color: var(--surface);
      font-size: 13px;
      font-weight: 600;
      max-width: 360px;
      opacity: 0;
      pointer-events: none;
      transition: opacity 0.15s ease;
      z-index: 100;
    }

    .toast.show { opacity: 1; }
    .empty { color: var(--muted); font-size: 13px; padding: 14px 0; }
    .hidden { display: none !important; }

    .policy-item {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 10px 12px;
      border: 1px solid var(--border);
      border-radius: var(--radius);
      background: var(--bg);
    }

    @media (max-width: 767px) {
      .app { padding: 10px; }
      .status-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .form-grid, .split-grid { grid-template-columns: 1fr; }
    }
  </style>
</head>
<body>
  <div class="app">
    <header class="topbar">
      <div class="brand">
        <div class="brand-mark">BM</div>
        <div>
          <h1>${pageTitle}</h1>
          <div class="subtitle" data-i18n="subtitle">ローカル3層長期記憶ダッシュボード</div>
        </div>
      </div>
      <div class="topbar-actions">
        <button id="langToggle" class="btn btn-sm" type="button">JA / EN</button>
        <button id="syncBtn" class="btn btn-primary" type="button" data-i18n="syncNow">今すぐ同期</button>
      </div>
    </header>

    <section class="status-grid" aria-label="Status">
      <div class="stat-card">
        <div class="stat-label" data-i18n="statEngine">エンジン</div>
        <div class="stat-value"><span id="engineBadge" class="badge badge-neutral">checking...</span></div>
      </div>
      <div class="stat-card">
        <div class="stat-label" data-i18n="statTier1">Tier 1 確定ルール</div>
        <div class="stat-value" id="tier1Count">-</div>
      </div>
      <div class="stat-card">
        <div class="stat-label" data-i18n="statTier2">Tier 2 エピソード</div>
        <div class="stat-value" id="tier2Count">-</div>
      </div>
      <div class="stat-card">
        <div class="stat-label" data-i18n="statTier3">Tier 3 生履歴</div>
        <div class="stat-value" id="tier3Count">-</div>
      </div>
    </section>

    <nav class="tabs" role="tablist">
      <button class="tab-btn" role="tab" aria-selected="true" data-tab="ssot" type="button" data-i18n="tabSsot">Tier 1 確定ルール</button>
      <button class="tab-btn" role="tab" aria-selected="false" data-tab="recall" type="button" data-i18n="tabRecall">横断検索 &amp; カンペ試運転</button>
      <button class="tab-btn" role="tab" aria-selected="false" data-tab="policy" type="button" data-i18n="tabPolicy">記憶 ON/OFF 管理</button>
    </nav>

    <!-- Tab 1: SSOT Rules -->
    <section id="panel-ssot" class="panel active" role="tabpanel">
      <div class="section-head">
        <h2 data-i18n="ssotHeading">Tier 1 確定ルール (SSOT)</h2>
        <button id="toggleAddRule" class="btn btn-primary btn-sm" type="button" data-i18n="addRule">＋ ルールを追加</button>
      </div>

      <form id="addRuleForm" class="form-card hidden">
        <div class="form-grid">
          <div class="form-field">
            <label for="ruleTitle" data-i18n="lblTitle">タイトル *</label>
            <input id="ruleTitle" class="input" required maxlength="200" />
          </div>
          <div class="form-field">
            <label for="ruleTopic" data-i18n="lblTopic">トピック</label>
            <input id="ruleTopic" class="input" placeholder="general" maxlength="128" />
          </div>
          <div class="form-field">
            <label for="ruleCategory" data-i18n="lblCategory">カテゴリ</label>
            <select id="ruleCategory" class="select">
              <option value="decision">decision</option>
              <option value="architecture">architecture</option>
              <option value="config">config</option>
              <option value="constraint">constraint</option>
              <option value="failure">failure</option>
            </select>
          </div>
          <div class="form-field">
            <label for="ruleTags" data-i18n="lblTags">タグ (カンマ区切り)</label>
            <input id="ruleTags" class="input" placeholder="db, port, production" />
          </div>
          <div class="form-field full">
            <label for="ruleSummary" data-i18n="lblSummary">要約 / 確定仕様 *</label>
            <textarea id="ruleSummary" class="textarea" required></textarea>
          </div>
          <div class="form-field full">
            <label for="ruleDetails" data-i18n="lblDetails">詳細・補足 (任意)</label>
            <textarea id="ruleDetails" class="textarea"></textarea>
          </div>
        </div>
        <div class="controls-row" style="margin-top:10px;margin-bottom:0;">
          <button type="submit" class="btn btn-primary" data-i18n="saveRule">保存</button>
          <button type="button" id="cancelAddRule" class="btn" data-i18n="cancel">キャンセル</button>
        </div>
      </form>

      <div class="controls-row">
        <input id="ssotSearch" class="input input-grow" type="search" data-i18n-placeholder="phSearchRules" placeholder="キーワード検索..." />
        <label class="check-label">
          <input id="includeSuperseded" type="checkbox" />
          <span data-i18n="showSuperseded">廃止済みも表示</span>
        </label>
      </div>

      <div id="topicPills" class="pill-row"></div>
      <div id="ssotList" class="card-list"></div>
    </section>

    <!-- Tab 2: Recall & Digest Simulator -->
    <section id="panel-recall" class="panel" role="tabpanel">
      <div class="split-grid">
        <div class="subpanel">
          <h3 data-i18n="recallHeading">3層メモリ横断検索テスト</h3>
          <div class="form-field" style="margin-bottom:8px;">
            <label for="recallQuery" data-i18n="lblQuery">検索クエリ</label>
            <input id="recallQuery" class="input" data-i18n-placeholder="phRecall" placeholder="例: DBポート設定" />
          </div>
          <div class="controls-row">
            <select id="recallDepth" class="select" style="width:auto;min-width:140px;">
              <option value="brief">brief</option>
              <option value="standard" selected>standard</option>
              <option value="deep">deep</option>
            </select>
            <button id="runRecallBtn" class="btn btn-primary" type="button" data-i18n="runRecall">検索実行</button>
          </div>
          <div id="recallOutput" class="empty" data-i18n="recallHint">クエリを入力して Tier 1 / 2 / 3 の検索結果を確認できます。</div>
        </div>

        <div class="subpanel">
          <h3 data-i18n="digestHeading">Turn-1 カンペ試運転 (300 tokens 上限)</h3>
          <div class="form-field" style="margin-bottom:8px;">
            <label for="digestPrompt" data-i18n="lblPrompt">質問文 (prompt)</label>
            <textarea id="digestPrompt" class="textarea" data-i18n-placeholder="phPrompt" placeholder="例: このリポジトリのテスト実行コマンドとDB設定を教えて"></textarea>
          </div>
          <div class="form-field" style="margin-bottom:8px;">
            <label for="digestCwd" data-i18n="lblCwd">作業フォルダ (cwd, 任意)</label>
            <input id="digestCwd" class="input" placeholder="/path/to/project" />
          </div>
          <div class="controls-row">
            <button id="runDigestBtn" class="btn btn-primary" type="button" data-i18n="runDigest">カンペ生成</button>
            <span id="digestTokens" class="badge badge-neutral">0 tokens</span>
          </div>
          <pre id="digestOutput" class="output"></pre>
        </div>
      </div>
    </section>

    <!-- Tab 3: Opt-Out Policy -->
    <section id="panel-policy" class="panel" role="tabpanel">
      <div class="section-head">
        <h2 data-i18n="policyHeading">ワークスペース / スレッド記憶 ON・OFF 管理</h2>
      </div>

      <form id="addPolicyForm" class="form-card">
        <div class="form-grid">
          <div class="form-field">
            <label for="policyCwd" data-i18n="lblPolicyCwd">フォルダパス (cwd)</label>
            <input id="policyCwd" class="input" placeholder="/path/to/private-project" />
          </div>
          <div class="form-field">
            <label for="policyThreadId" data-i18n="lblPolicyThread">スレッド / セッションID</label>
            <input id="policyThreadId" class="input" placeholder="session-or-thread-id" />
          </div>
        </div>
        <div class="controls-row" style="margin-top:10px;margin-bottom:0;">
          <button type="submit" class="btn btn-danger" data-i18n="addOptOut">記憶 OFF に追加</button>
        </div>
      </form>

      <h3 style="font-size:13px;color:var(--muted);margin:14px 0 8px;" data-i18n="disabledWorktrees">記憶 OFF ワークスペース</h3>
      <div id="disabledWorktreesList" class="card-list"></div>

      <h3 style="font-size:13px;color:var(--muted);margin:14px 0 8px;" data-i18n="disabledThreads">記憶 OFF スレッド</h3>
      <div id="disabledThreadsList" class="card-list"></div>
    </section>
  </div>

  <div id="toast" class="toast" role="status" aria-live="polite"></div>

  <script>
    (function () {
      "use strict";

      const I18N = {
        ja: {
          subtitle: "ローカル3層長期記憶ダッシュボード",
          syncNow: "今すぐ同期",
          syncing: "同期中...",
          statEngine: "エンジン",
          statTier1: "Tier 1 確定ルール",
          statTier2: "Tier 2 エピソード",
          statTier3: "Tier 3 生履歴",
          tabSsot: "Tier 1 確定ルール",
          tabRecall: "横断検索 & カンペ試運転",
          tabPolicy: "記憶 ON/OFF 管理",
          ssotHeading: "Tier 1 確定ルール (SSOT)",
          addRule: "＋ ルールを追加",
          lblTitle: "タイトル *",
          lblTopic: "トピック",
          lblCategory: "カテゴリ",
          lblTags: "タグ (カンマ区切り)",
          lblSummary: "要約 / 確定仕様 *",
          lblDetails: "詳細・補足 (任意)",
          saveRule: "保存",
          cancel: "キャンセル",
          phSearchRules: "キーワード検索...",
          showSuperseded: "廃止済みも表示",
          supersede: "廃止",
          confirmSupersede: "廃止を確定",
          reasonPh: "廃止・変更理由 *",
          replacedByPh: "置き換え先ID (任意)",
          allTopics: "すべて",
          noRules: "一致する確定ルールはありません。",
          recallHeading: "3層メモリ横断検索テスト",
          lblQuery: "検索クエリ",
          phRecall: "例: DBポート設定",
          runRecall: "検索実行",
          recallHint: "クエリを入力して Tier 1 / 2 / 3 の検索結果を確認できます。",
          digestHeading: "Turn-1 カンペ試運転 (300 tokens 上限)",
          lblPrompt: "質問文 (prompt)",
          phPrompt: "例: このリポジトリのテスト実行コマンドとDB設定を教えて",
          lblCwd: "作業フォルダ (cwd, 任意)",
          runDigest: "カンペ生成",
          noInjection: "0 tokens — 注入なし",
          policyHeading: "ワークスペース / スレッド記憶 ON・OFF 管理",
          lblPolicyCwd: "フォルダパス (cwd)",
          lblPolicyThread: "スレッド / セッションID",
          addOptOut: "記憶 OFF に追加",
          disabledWorktrees: "記憶 OFF ワークスペース",
          disabledThreads: "記憶 OFF スレッド",
          enableAgain: "記憶 ON に戻す",
          noneDisabled: "現在 OFF に設定されている項目はありません。",
          syncDone: "同期が完了しました",
          saved: "ルールを保存しました",
          supersededOk: "ルールを廃止しました",
          policyUpdated: "記憶ポリシーを更新しました",
          offline: "デーモン未応答",
        },
        en: {
          subtitle: "Local 3-Tier Long-Term Memory Dashboard",
          syncNow: "Sync Now",
          syncing: "Syncing...",
          statEngine: "Engine",
          statTier1: "Tier 1 SSOT Rules",
          statTier2: "Tier 2 Episodes",
          statTier3: "Tier 3 Raw History",
          tabSsot: "Tier 1 SSOT Rules",
          tabRecall: "Recall & Turn-1 Simulator",
          tabPolicy: "Opt-Out Policy",
          ssotHeading: "Tier 1 SSOT Rules",
          addRule: "+ Add Rule",
          lblTitle: "Title *",
          lblTopic: "Topic",
          lblCategory: "Category",
          lblTags: "Tags (comma-separated)",
          lblSummary: "Summary / Verified Rule *",
          lblDetails: "Details (optional)",
          saveRule: "Save",
          cancel: "Cancel",
          phSearchRules: "Filter by keyword...",
          showSuperseded: "Include superseded",
          supersede: "Supersede",
          confirmSupersede: "Confirm Supersede",
          reasonPh: "Reason for superseding *",
          replacedByPh: "Replacement ID (optional)",
          allTopics: "all",
          noRules: "No matching SSOT rules found.",
          recallHeading: "3-Tier Federated Recall",
          lblQuery: "Query",
          phRecall: "e.g. DB port setting",
          runRecall: "Run Recall",
          recallHint: "Enter a query to inspect hits across Tier 1, Tier 2, and Tier 3.",
          digestHeading: "Turn-1 Cheat-Sheet Simulator (<= 300 tokens)",
          lblPrompt: "Prompt",
          phPrompt: "e.g. What test command and DB port does this repo use?",
          lblCwd: "Working directory (cwd, optional)",
          runDigest: "Simulate Digest",
          noInjection: "0 tokens — no injection",
          policyHeading: "Workspace / Thread Memory Opt-Out",
          lblPolicyCwd: "Folder path (cwd)",
          lblPolicyThread: "Thread / Session ID",
          addOptOut: "Disable Memory",
          disabledWorktrees: "Disabled Workspaces",
          disabledThreads: "Disabled Threads",
          enableAgain: "Re-enable",
          noneDisabled: "No workspaces or threads are currently disabled.",
          syncDone: "Sync completed",
          saved: "Rule saved",
          supersededOk: "Rule superseded",
          policyUpdated: "Policy updated",
          offline: "daemon unreachable",
        },
      };

      const state = {
        lang: document.documentElement.lang === "en" ? "en" : "ja",
        rules: [],
        selectedTopic: "all",
        openSupersedeId: null,
        policy: { disabledThreads: {}, disabledWorktrees: {} },
      };

      try {
        const stored = localStorage.getItem("babelea_dashboard_lang");
        if (stored === "ja" || stored === "en") state.lang = stored;
      } catch (_) {}

      function t(key) {
        const dict = I18N[state.lang] || I18N.ja;
        return dict[key] || I18N.en[key] || key;
      }

      function esc(value) {
        return String(value ?? "")
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
          .replace(/'/g, "&#39;");
      }

      function el(tag, attrs, text) {
        const node = document.createElement(tag);
        if (attrs) {
          for (const key of Object.keys(attrs)) {
            if (key === "className") node.className = attrs[key];
            else node.setAttribute(key, String(attrs[key]));
          }
        }
        if (text !== undefined && text !== null) node.textContent = String(text);
        return node;
      }

      let toastTimer = null;
      function showToast(msg) {
        const toast = document.getElementById("toast");
        toast.textContent = String(msg);
        toast.classList.add("show");
        if (toastTimer) clearTimeout(toastTimer);
        toastTimer = setTimeout(function () {
          toast.classList.remove("show");
        }, 2800);
      }

      function estimateTokens(text) {
        if (!text || !text.trim()) return 0;
        const ascii = (text.match(/[\x00-\x7F]/g) || []).length;
        const nonAscii = text.length - ascii;
        return Math.ceil(ascii / 4 + nonAscii / 1.5);
      }

      async function api(path, opts) {
        const res = await fetch(path, opts);
        let data = {};
        try {
          data = await res.json();
        } catch (_) {
          data = {};
        }
        if (!res.ok) {
          const msg = data && data.error ? String(data.error) : "HTTP " + res.status;
          throw new Error(msg);
        }
        return data;
      }

      function applyI18n() {
        document.documentElement.lang = state.lang;
        const nodes = document.querySelectorAll("[data-i18n]");
        for (const node of nodes) {
          node.textContent = t(node.getAttribute("data-i18n"));
        }
        const phs = document.querySelectorAll("[data-i18n-placeholder]");
        for (const node of phs) {
          node.setAttribute("placeholder", t(node.getAttribute("data-i18n-placeholder")));
        }
        renderTopicPills();
        renderRules();
        renderPolicy();
      }

      async function loadStatus() {
        const badge = document.getElementById("engineBadge");
        try {
          const [health, st] = await Promise.all([
            api("/api/health").catch(function () { return {}; }),
            api("/api/state").catch(function () { return {}; }),
          ]);
          const engine = st.engine || health.engine || "sqlite-fts5";
          badge.textContent = engine;
          badge.className = "badge " + (engine.indexOf("bpack") >= 0 ? "badge-ok" : "badge-accent");

          const counts = st.counts || st.stats || {};
          const t1 = counts.tier1 ?? counts.ssot ?? st.ssotCount ?? "-";
          const t2 = counts.tier2 ?? counts.episodes ?? st.episodeCount ?? "-";
          const t3 = counts.tier3 ?? counts.rawMessages ?? counts.messages ?? st.rawCount ?? "-";
          document.getElementById("tier1Count").textContent = String(t1);
          document.getElementById("tier2Count").textContent = String(t2);
          document.getElementById("tier3Count").textContent = String(t3);

          state.policy = {
            disabledThreads: (st.policy && st.policy.disabledThreads) || st.disabledThreads || {},
            disabledWorktrees: (st.policy && st.policy.disabledWorktrees) || st.disabledWorktrees || {},
          };
          renderPolicy();
        } catch (_) {
          badge.textContent = t("offline");
          badge.className = "badge badge-warn";
        }
      }

      async function loadRules() {
        const include = document.getElementById("includeSuperseded").checked;
        const url = include ? "/api/ssot?includeSuperseded=1" : "/api/ssot";
        try {
          const data = await api(url);
          const list = data.items || data.rules || data.ssot || (Array.isArray(data) ? data : []);
          state.rules = Array.isArray(list) ? list : [];
          renderTopicPills();
          renderRules();
        } catch (err) {
          const container = document.getElementById("ssotList");
          container.replaceChildren(el("div", { className: "empty" }, err.message));
        }
      }

      function renderTopicPills() {
        const container = document.getElementById("topicPills");
        const topics = new Set(["all"]);
        for (const r of state.rules) {
          if (r && typeof r.topic === "string" && r.topic.trim()) topics.add(r.topic.trim());
        }
        container.replaceChildren();
        for (const topic of topics) {
          const label = topic === "all" ? t("allTopics") : topic;
          const btn = el("button", {
            type: "button",
            className: "pill" + (state.selectedTopic === topic ? " active" : ""),
          }, label);
          btn.addEventListener("click", function () {
            state.selectedTopic = topic;
            renderTopicPills();
            renderRules();
          });
          container.appendChild(btn);
        }
      }

      function renderRules() {
        const container = document.getElementById("ssotList");
        const q = (document.getElementById("ssotSearch").value || "").trim().toLowerCase();
        const filtered = state.rules.filter(function (r) {
          if (!r) return false;
          if (state.selectedTopic !== "all" && (r.topic || "general") !== state.selectedTopic) return false;
          if (!q) return true;
          const hay = [r.id, r.title, r.summary, r.details, r.topic, r.category, (r.tags || []).join(" ")]
            .join(" ")
            .toLowerCase();
          return hay.indexOf(q) >= 0;
        });

        container.replaceChildren();
        if (filtered.length === 0) {
          container.appendChild(el("div", { className: "empty" }, t("noRules")));
          return;
        }

        for (const rule of filtered) {
          const isSup = rule.status === "superseded" || rule.superseded === true;
          const card = el("article", { className: "rule-card" + (isSup ? " superseded" : "") });

          const head = el("div", { className: "rule-head" });
          head.appendChild(el("div", { className: "rule-title" }, rule.title || rule.id || "(untitled)"));

          const meta = el("div", { className: "rule-meta" });
          if (rule.topic) meta.appendChild(el("span", { className: "badge badge-neutral" }, rule.topic));
          if (rule.category) meta.appendChild(el("span", { className: "badge badge-accent" }, rule.category));
          if (isSup) meta.appendChild(el("span", { className: "badge badge-warn" }, "superseded"));
          head.appendChild(meta);
          card.appendChild(head);

          if (rule.id) card.appendChild(el("div", { className: "rule-id" }, rule.id));
          card.appendChild(el("div", { className: "rule-summary" }, rule.summary || ""));
          if (rule.details) {
            card.appendChild(el("div", { className: "rule-id", style: "margin-top:4px;white-space:pre-wrap;" }, rule.details));
          }

          if (!isSup && rule.id) {
            const actions = el("div", { style: "margin-top:10px;display:flex;gap:8px;flex-wrap:wrap;" });
            const supBtn = el("button", { type: "button", className: "btn btn-danger btn-sm" }, t("supersede"));
            supBtn.addEventListener("click", function () {
              state.openSupersedeId = state.openSupersedeId === rule.id ? null : rule.id;
              renderRules();
            });
            actions.appendChild(supBtn);
            card.appendChild(actions);

            if (state.openSupersedeId === rule.id) {
              const bar = el("div", { className: "supersede-bar" });
              const reasonInput = el("input", {
                className: "input",
                type: "text",
                placeholder: t("reasonPh"),
              });
              const replInput = el("input", {
                className: "input",
                type: "text",
                placeholder: t("replacedByPh"),
              });
              const btnRow = el("div", { style: "display:flex;gap:8px;flex-wrap:wrap;" });
              const confirmBtn = el("button", { type: "button", className: "btn btn-danger btn-sm" }, t("confirmSupersede"));
              const cancelBtn = el("button", { type: "button", className: "btn btn-sm" }, t("cancel"));

              confirmBtn.addEventListener("click", async function () {
                const reason = reasonInput.value.trim();
                if (!reason) {
                  reasonInput.focus();
                  return;
                }
                confirmBtn.disabled = true;
                try {
                  await api("/api/ssot/supersede", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({
                      id: rule.id,
                      reason: reason,
                      supersededBy: replInput.value.trim() || undefined,
                    }),
                  });
                  state.openSupersedeId = null;
                  showToast(t("supersededOk"));
                  await Promise.all([loadRules(), loadStatus()]);
                } catch (err) {
                  showToast(err.message);
                } finally {
                  confirmBtn.disabled = false;
                }
              });

              cancelBtn.addEventListener("click", function () {
                state.openSupersedeId = null;
                renderRules();
              });

              btnRow.appendChild(confirmBtn);
              btnRow.appendChild(cancelBtn);
              bar.appendChild(reasonInput);
              bar.appendChild(replInput);
              bar.appendChild(btnRow);
              card.appendChild(bar);
            }
          }

          container.appendChild(card);
        }
      }

      function renderPolicy() {
        const wtContainer = document.getElementById("disabledWorktreesList");
        const thContainer = document.getElementById("disabledThreadsList");
        wtContainer.replaceChildren();
        thContainer.replaceChildren();

        const wts = Object.keys(state.policy.disabledWorktrees || {}).filter(function (k) {
          return Boolean(state.policy.disabledWorktrees[k]);
        });
        const ths = Object.keys(state.policy.disabledThreads || {}).filter(function (k) {
          const v = state.policy.disabledThreads[k];
          return v === true || (v && v.disabled === true);
        });

        if (wts.length === 0) {
          wtContainer.appendChild(el("div", { className: "empty" }, t("noneDisabled")));
        } else {
          for (const cwd of wts) {
            const row = el("div", { className: "policy-item" });
            row.appendChild(el("span", { className: "rule-id", style: "color:var(--text);" }, cwd));
            const btn = el("button", { type: "button", className: "btn btn-sm" }, t("enableAgain"));
            btn.addEventListener("click", function () {
              updatePolicy({ cwd: cwd, disabled: false });
            });
            row.appendChild(btn);
            wtContainer.appendChild(row);
          }
        }

        if (ths.length === 0) {
          thContainer.appendChild(el("div", { className: "empty" }, t("noneDisabled")));
        } else {
          for (const tid of ths) {
            const row = el("div", { className: "policy-item" });
            row.appendChild(el("span", { className: "rule-id", style: "color:var(--text);" }, tid));
            const btn = el("button", { type: "button", className: "btn btn-sm" }, t("enableAgain"));
            btn.addEventListener("click", function () {
              updatePolicy({ threadId: tid, disabled: false });
            });
            row.appendChild(btn);
            thContainer.appendChild(row);
          }
        }
      }

      async function updatePolicy(payload) {
        try {
          await api("/api/thread-policy", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          });
          showToast(t("policyUpdated"));
          await loadStatus();
        } catch (err) {
          showToast(err.message);
        }
      }

      // Tabs
      const tabBtns = document.querySelectorAll(".tab-btn");
      for (const btn of tabBtns) {
        btn.addEventListener("click", function () {
          const target = btn.getAttribute("data-tab");
          for (const b of tabBtns) {
            b.setAttribute("aria-selected", b === btn ? "true" : "false");
          }
          for (const p of document.querySelectorAll(".panel")) {
            p.classList.toggle("active", p.id === "panel-" + target);
          }
        });
      }

      document.getElementById("langToggle").addEventListener("click", function () {
        state.lang = state.lang === "ja" ? "en" : "ja";
        try {
          localStorage.setItem("babelea_dashboard_lang", state.lang);
        } catch (_) {}
        applyI18n();
      });

      document.getElementById("syncBtn").addEventListener("click", async function (ev) {
        const btn = ev.currentTarget;
        btn.disabled = true;
        btn.textContent = t("syncing");
        try {
          await api("/api/sync", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ reason: "web-dashboard", wait: true }),
          });
          showToast(t("syncDone"));
          await Promise.all([loadStatus(), loadRules()]);
        } catch (err) {
          showToast(err.message);
        } finally {
          btn.disabled = false;
          btn.textContent = t("syncNow");
        }
      });

      document.getElementById("toggleAddRule").addEventListener("click", function () {
        document.getElementById("addRuleForm").classList.toggle("hidden");
      });

      document.getElementById("cancelAddRule").addEventListener("click", function () {
        document.getElementById("addRuleForm").classList.add("hidden");
      });

      document.getElementById("addRuleForm").addEventListener("submit", async function (ev) {
        ev.preventDefault();
        const tagsRaw = document.getElementById("ruleTags").value;
        const tags = tagsRaw.split(",").map(function (s) { return s.trim(); }).filter(Boolean);
        const payload = {
          title: document.getElementById("ruleTitle").value.trim(),
          topic: document.getElementById("ruleTopic").value.trim() || "general",
          category: document.getElementById("ruleCategory").value,
          summary: document.getElementById("ruleSummary").value.trim(),
          details: document.getElementById("ruleDetails").value.trim() || undefined,
          tags: tags,
        };
        try {
          await api("/api/ssot/record", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          });
          ev.currentTarget.reset();
          ev.currentTarget.classList.add("hidden");
          showToast(t("saved"));
          await Promise.all([loadRules(), loadStatus()]);
        } catch (err) {
          showToast(err.message);
        }
      });

      document.getElementById("ssotSearch").addEventListener("input", renderRules);
      document.getElementById("includeSuperseded").addEventListener("change", loadRules);

      document.getElementById("runRecallBtn").addEventListener("click", async function () {
        const query = document.getElementById("recallQuery").value.trim();
        const depth = document.getElementById("recallDepth").value;
        const out = document.getElementById("recallOutput");
        if (!query) return;
        out.textContent = "...";
        try {
          const data = await api("/api/recall", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ query: query, depth: depth }),
          });
          const pre = el("pre", { className: "output" });
          pre.textContent = typeof data.text === "string"
            ? data.text
            : JSON.stringify(data, null, 2);
          out.className = "";
          out.replaceChildren(pre);
        } catch (err) {
          out.className = "empty";
          out.textContent = err.message;
        }
      });

      document.getElementById("runDigestBtn").addEventListener("click", async function () {
        const prompt = document.getElementById("digestPrompt").value;
        const cwd = document.getElementById("digestCwd").value.trim();
        const badge = document.getElementById("digestTokens");
        const out = document.getElementById("digestOutput");
        try {
          const data = await api("/api/digest", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ prompt: prompt, cwd: cwd || undefined, maxTokens: 300 }),
          });
          const digest = typeof data.digest === "string" ? data.digest.trim() : "";
          const tokens = typeof data.tokens === "number" ? data.tokens : estimateTokens(digest);
          if (!digest || data.disabled === true) {
            badge.textContent = t("noInjection");
            badge.className = "badge badge-neutral";
            out.textContent = data.disabled === true ? "[disabled by opt-out policy]" : "";
          } else {
            badge.textContent = "~" + tokens + " tokens";
            badge.className = "badge badge-ok";
            out.textContent = digest;
          }
        } catch (err) {
          badge.textContent = "error";
          badge.className = "badge badge-danger";
          out.textContent = err.message;
        }
      });

      document.getElementById("addPolicyForm").addEventListener("submit", async function (ev) {
        ev.preventDefault();
        const cwd = document.getElementById("policyCwd").value.trim();
        const threadId = document.getElementById("policyThreadId").value.trim();
        if (!cwd && !threadId) return;
        await updatePolicy({
          cwd: cwd || undefined,
          threadId: threadId || undefined,
          disabled: true,
          reason: "web-dashboard",
        });
        ev.currentTarget.reset();
      });

      applyI18n();
      void loadStatus();
      void loadRules();
      void esc;
    })();
  </script>
</body>
</html>
`;
}