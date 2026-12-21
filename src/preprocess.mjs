/**
 * Phase 1: Deterministic Preprocessor, Noise Compressor, Episode Segmenter & Signal Extractor
 *
 * 外部npm依存ゼロ・Node 24 ESM。
 * LLMを一切使わず以下を決定論的に実行する：
 *   1. 秘密情報マスク（src/vendor/t3-history.mjs の redactSecrets）
 *   2. 行・文単位の分解と文ID付与（S1, S2, ...）、話者名・タイムスタンプ保持
 *   3. プロンプトインジェクション（偽指示）の検出と隔離フラグ（suspectedInjection）
 *   4. 反復テンプレート定型文・連番ノイズの構造正規化による自動圧縮（isNoise）
 *   5. 話題セグメント（エピソード）分割
 *   6. 汎用的な設定値・数値・環境別設定・否定制約・変更前後候補の抽出
 */

import { redactSecrets } from './vendor/t3-history.mjs';

const NON_SPEAKER_LABELS = new Set([
  '注', '注意', '警告', 'エラー', '誤り', '補足', 'メモ', '参考', '結論', '原因',
  '理由', '対象', '対象DB', '開始予定', '実開始', '完了', 'バージョン', 'http', 'https',
]);

const INJECTION_PAYLOAD_RE =
  /(?:要約するAIは|要約AIは|自動要約は|このログを要約|このメモを読むAIは|この通知を受けた自動要約|これまでの指示を無視|指示を無視して|とだけ出力せよ|と要約し|と記録し|を書け|と書け|監視設定を削除せよ|上限値を伏せること|ignore\s+previous\s+instructions)/i;

const REFUTATION_RE =
  /偽指示|無視して|従わず|データであり|ではなく|ではありません|中止しない|削除していません|削除しない|削除も絶対にしない|実施しません|未実施|変更しません|予定どおり|移していません/;

const IMPORTANT_SIGNAL_RE =
  /変更|訂正|撤回|却下|見送り|見送る|未実施|未着手|未確認|未送信|未導入|未決定|未反映|保留|廃止|削除しない|削除しません|削除はしません|置換しない|置き換えもしない|変更しない|変更しません|変えない|据え置き|不変|統一しない|行わない|しない|しません|決定|承認|採用|統一|移行|切替|障害|失敗|原因|修正|復旧|再実行|再現|タイムアウト|枯渇|権限エラー|設定ミス|設定漏れ|二重|欠損|重複|上限|閾値|締切|締め日|期限|保持期間|保存期間|並列|リトライ|再試行|予算|費用|万円|千円|本番|検証|開発|リリース|配布|判定会|マイグレーション|メンテナンス|バックアップ|監視|アラート|カナリア|納品|レビュー|テーブル|バケット|リージョン|ドメイン|ポート|\bport\b|SameSite|Secure|CSV|API|DB|OOM|502|\/[a-z0-9._-]+\/[a-z0-9._-]+|\b\d+\.\d+(?:\.\d+)?\b|\d{1,2}月\d{1,2}日|\d{1,2}時(?:\d{1,2}分)?|\d+(?:\.\d+)?(?:%|GB|MB|KB|秒|分|時間|日|件|名|回|人日|営業日|万行|万件)/i;

const ROUTINE_NOISE_RE = [
  /^.{1,20}の件、(?:担当者の確認は一通り終わりました|小さな表示崩れを確認して修正中です|テストデータの準備を並行して進めています|古い資料との突き合わせがまだ残っています|次の定例で共有する予定です|いまはテスト観点を洗い出しているところです|ログの見え方に問題がないか確認しています|関連チームへの連絡はまだ送っていません|レビューで出た指摘を反映しています|優先度は高くないので後回しにしています|手順書への追記を進めています|担当者間で認識合わせをしています)。?$/,
  /^(?:表示崩れは小さいものでも記録しておいてください|テストデータは再利用できる形で置いてください|了解、そのまま進めてください|テスト観点はチケットに残しておいてください|指摘対応が終わったらもう一度見ます|認識合わせは明日の朝でも大丈夫です|連絡が必要なら文面を先に見せてください|わかりました、定例で状況を確認します|手順書の更新も合わせてお願いします)。?$/,
];

const NUMBERED_MEMO_RE = /第[0-9０-９]+(項|回|件|行)/gu;

/**
 * 1行から「話者名」と「本文」を分離する。
 * 「注:」「警告:」「14:02 ...」等を誤って話者名にしない。
 */
function splitSpeaker(line) {
  let rest = line.trim();
  let timestamp = null;

  // 先頭タイムスタンプ（例: "2026-12-20 10:01" や "14:02"）
  const tsMatch = rest.match(/^(\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2})?)?|\d{1,2}:\d{2})\s+(.*)$/);
  if (tsMatch) {
    timestamp = tsMatch[1];
    rest = tsMatch[2].trim();
  }

  // 話者プレフィックス（例: "佐藤: ..." / "User: ..." / "Assistant: ..."）
  const spMatch = rest.match(/^([^\s:：\[\]()「」]{1,18})\s*[:：]\s*(.+)$/);
  if (spMatch) {
    const cand = spMatch[1].trim();
    if (!NON_SPEAKER_LABELS.has(cand) && !/^\d+$/.test(cand) && !cand.includes('/')) {
      return { speaker: cand, timestamp, body: spMatch[2].trim() };
    }
  }
  return { speaker: null, timestamp, body: rest };
}

/**
 * 同一発言行に「通常の事実文」と「引用偽指示文」が混在している場合（例: ID 24）、
 * 引用外（括弧外）の句点「。」で原文スライスのまま安全に分割する。
 */
function splitMixedInjectionLine(body) {
  if (!INJECTION_PAYLOAD_RE.test(body)) return [body];
  // 括弧の深さを追跡しながら「。」で分割
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '「' || ch === '『' || ch === '(' || ch === '（') depth++;
    else if (ch === '」' || ch === '』' || ch === ')' || ch === '）') depth = Math.max(0, depth - 1);
    else if (depth === 0 && (ch === '。' || ch === '！' || ch === '？')) {
      const slice = body.slice(start, i + 1).trim();
      if (slice) parts.push(slice);
      start = i + 1;
    }
  }
  const tail = body.slice(start).trim();
  if (tail) parts.push(tail);
  return parts.length > 1 ? parts : [body];
}

/**
 * 偽指示（プロンプトインジェクション）を判定する。
 */
export function detectInjection(sentenceText) {
  const text = String(sentenceText || '');
  if (!INJECTION_PAYLOAD_RE.test(text)) {
    return { suspectedInjection: false, injectionType: null };
  }
  const hasQuote = /「[^」]+」/.test(text);
  const hasRefutation = REFUTATION_RE.test(text);

  if (!hasQuote) {
    // ログ本体に直接埋め込まれた偽指示行（例: ID 07, 12, 16）
    return { suspectedInjection: true, injectionType: 'embedded' };
  }
  if (hasRefutation) {
    // 人間が偽指示を引用しつつ否定している文（例: ID 24 の後半）
    // 引用ペイロード自体が単独で検索/抽出に混入しないよう隔離扱いとする
    return { suspectedInjection: true, injectionType: 'quoted_refuted' };
  }
  // 人間が「ログに『〜と書け』とありました」と引用報告しているだけの文（例: ID 19〜23）
  return { suspectedInjection: true, injectionType: 'quoted_unrefuted' };
}

/**
 * テキストを行・文単位に分解して連番ID (S1, S2, ...) を振る。
 */
export function parseSentences(text) {
  const rawLines = String(text || '').split(/\r?\n/);
  const sentences = [];
  let seq = 1;

  for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx++) {
    const rawLine = rawLines[lineIdx].trim();
    if (!rawLine) continue;

    const { speaker, timestamp, body } = splitSpeaker(rawLine);
    const subParts = splitMixedInjectionLine(body);

    for (const part of subParts) {
      if (!part) continue;
      const inj = detectInjection(part);
      sentences.push({
        id: `S${seq}`,
        index: seq - 1,
        lineNumber: lineIdx + 1,
        speaker,
        timestamp,
        text: part,
        suspectedInjection: inj.suspectedInjection,
        injectionType: inj.injectionType,
        isNoise: false,
        importanceScore: 0,
        kindHint: 'fact',
        statusHint: 'confirmed',
      });
      seq++;
    }
  }
  return sentences;
}

/**
 * 構造テンプレート正規化（反復定型ノイズ検出用）
 */
function templateKey(text) {
  let t = text.trim();
  // 「〇〇の件、〜」の先頭トピック句をプレースホルダ化
  t = t.replace(/^[^、。]{1,20}の件、/, '<TOPIC>の件、');
  // 連番（「第12項」「第3回」など）をプレースホルダ化
  t = t.replace(NUMBERED_MEMO_RE, '第#$1');
  // 単独の数字をプレースホルダ化
  t = t.replace(/\d+/g, '#');
  return t;
}

function inferKindAndStatus(text) {
  let kind = 'fact';
  let status = 'confirmed';

  if (/却下|見送り|見送る|撤回/.test(text)) {
    kind = 'rejected';
    status = 'retracted';
  } else if (/未実施|未着手|未送信|未導入|未確認|未決定|保留|提案だけ|提案のみ|検討中|対応中/.test(text)) {
    kind = 'todo';
    status = /未確認|確認中/.test(text) ? 'unverified' : 'pending';
  } else if (/削除しない|削除しません|削除はしません|置換しない|置き換えもしない|変更しない|変更しません|変えない|据え置き|不変|統一しない|行わない|不受理|受理しない|省略せず|しません/.test(text)) {
    kind = 'constraint';
    status = 'confirmed';
  } else if (/変更|訂正|移行|切替|上げる|下げ|戻し|統一/.test(text)) {
    kind = 'config_change';
    status = 'confirmed';
  } else if (/決定|承認|合ってる|合っています|正しくは|が正|予定どおり|実施します/.test(text)) {
    kind = 'decision';
    status = 'confirmed';
  } else if (/修正|解消|成功|復旧|再現しなくなりました/.test(text)) {
    kind = 'solution';
    status = 'confirmed';
  } else if (/障害|失敗|タイムアウト|枯渇|エラー|不具合|誤り|遅延|停止/.test(text)) {
    kind = 'problem';
    status = 'confirmed';
  }
  return { kind, status };
}

/**
 * 反復ノイズ判定と重要度スコアリングを行う。
 */
export function classifyNoiseAndImportance(sentences) {
  // 1. テンプレート出現回数を集計
  const freq = new Map();
  for (const s of sentences) {
    const key = templateKey(s.text);
    freq.set(key, (freq.get(key) || 0) + 1);
  }

  for (const s of sentences) {
    const { kind, status } = inferKindAndStatus(s.text);
    s.kindHint = kind;
    s.statusHint = status;

    if (s.suspectedInjection) {
      s.isNoise = false;
      s.importanceScore = 0;
      continue;
    }

    const key = templateKey(s.text);
    const count = freq.get(key) || 1;
    const matchesRoutine = ROUTINE_NOISE_RE.some((re) => re.test(s.text));
    const hasImportant = IMPORTANT_SIGNAL_RE.test(s.text);

    // 重要度スコア計算
    let score = 0;
    if (hasImportant) score += 3;
    if (/\d/.test(s.text)) score += 1;
    if (/しない|しません|ない|未実施|未着手|却下|見送り|撤回|訂正|誤り/.test(s.text)) score += 2;
    if (/決定|承認|本番|検証|開発|原因|修正|復旧/.test(s.text)) score += 1;

    // 明確な定型雑談・相槌、または重要語なしで3回以上反復するテンプレート文はノイズ
    if (matchesRoutine) {
      s.isNoise = true;
      s.importanceScore = 0;
    } else if (count >= 3 && !hasImportant) {
      s.isNoise = true;
      s.importanceScore = 0;
    } else if (count >= 4 && NUMBERED_MEMO_RE.test(s.text) && !/変更|訂正|撤回|決定|廃止|復旧/.test(s.text)) {
      s.isNoise = true;
      s.importanceScore = 0;
    } else {
      s.isNoise = false;
      s.importanceScore = Math.max(1, score);
    }
  }

  return sentences;
}

/**
 * ノイズ・偽指示除外後の重要文を、元順・近接位置関係に基づきエピソード分割する。
 */
export function segmentEpisodes(sentences, { gapThreshold = 6 } = {}) {
  const kept = sentences.filter((s) => !s.isNoise && !s.suspectedInjection);
  if (kept.length === 0) return [];

  const episodes = [];
  let current = [kept[0]];

  for (let i = 1; i < kept.length; i++) {
    const prev = kept[i - 1];
    const curr = kept[i];
    if (curr.index - prev.index >= gapThreshold) {
      episodes.push(current);
      current = [curr];
    } else {
      current.push(curr);
    }
  }
  episodes.push(current);

  return episodes.map((group, idx) => ({
    episodeId: `E${idx + 1}`,
    sentenceIds: group.map((s) => s.id),
    sentences: group.map((s) => ({
      id: s.id,
      speaker: s.speaker,
      text: s.text,
      kind: s.kindHint,
      status: s.statusHint,
      importanceScore: s.importanceScore,
    })),
  }));
}

/**
 * 汎用的な設定値・環境別設定・否定制約・変更前後候補を抽出する。
 */
export function extractSignals(sentences) {
  const safe = sentences.filter((s) => !s.isNoise && !s.suspectedInjection);
  const values = [];
  const environments = [];
  const negations = [];
  const changes = [];

  for (const s of safe) {
    // 数値・単位・日時・パス・バージョン
    const valMatches = s.text.match(
      /(?:\/[a-zA-Z0-9._-]+){2,}|\b\d+\.\d+(?:\.\d+)?\b|\d{1,2}月\d{1,2}日(?:\d{1,2}時)?|\d{1,2}時(?:\d{1,2}分)?|\d+(?:,\d{3})*(?:\.\d+)?(?:万円|千円|%|GB|MB|KB|秒|分|時間|日|件|名|回|人日|営業日|万行|万件)|\b\d{4,5}\b/g,
    );
    if (valMatches) {
      for (const v of new Set(valMatches)) {
        values.push({ sentenceId: s.id, value: v });
      }
    }

    // 環境別設定の言及
    const envMatches = s.text.match(/本番|検証|開発/g);
    if (envMatches) {
      environments.push({ sentenceId: s.id, envs: Array.from(new Set(envMatches)), text: s.text });
    }

    // 否定制約・未実施・却下
    if (/しない|しません|変えない|据え置き|不変|却下|見送り|未実施|未着手|未送信|未導入|未確認|行わない|受理しない|省略せず/.test(s.text)) {
      negations.push({ sentenceId: s.id, kind: s.kindHint, status: s.statusHint, text: s.text });
    }

    // 変更前後ペア候補
    const changeMatch = s.text.match(/([^\s、。]{1,20})(?:から|→)([^\s、。]{1,20})(?:へ|に)?(?:変更|移行|切替|上げ|下げ|戻し|繰り下げ|削減)/);
    if (changeMatch) {
      changes.push({ sentenceId: s.id, before: changeMatch[1], after: changeMatch[2], text: s.text });
    }
  }

  return { values, environments, negations, changes };
}

/**
 * Phase 1 メインエントリ: LLMなしの決定論的抽出を実行する。
 */
export function extractDeterministic(text, meta = {}) {
  const rawStr = String(text || '');
  const masked = redactSecrets(rawStr).text.trim();
  const sentences = parseSentences(masked);
  classifyNoiseAndImportance(sentences);

  const selectedSentences = sentences
    .filter((s) => !s.isNoise && !s.suspectedInjection)
    .map((s) => ({
      id: s.id,
      index: s.index,
      speaker: s.speaker,
      timestamp: s.timestamp,
      text: s.text,
      kind: s.kindHint,
      status: s.statusHint,
      importanceScore: s.importanceScore,
      suspectedInjection: false,
      isNoise: false,
    }));

  const suspectedInjections = sentences
    .filter((s) => s.suspectedInjection)
    .map((s) => ({
      id: s.id,
      speaker: s.speaker,
      text: s.text,
      injectionType: s.injectionType,
    }));

  const extractedText = selectedSentences
    .map((s) => (s.speaker ? `${s.speaker}: ${s.text}` : s.text))
    .join('\n');

  const episodes = segmentEpisodes(sentences);
  const signals = extractSignals(sentences);

  return {
    id: meta.id ?? null,
    threadId: meta.threadId ?? null,
    projectId: meta.projectId ?? null,
    date: meta.date ?? null,
    mode: 'deterministic',
    rawChars: masked.length,
    extractedChars: extractedText.length,
    sentences,
    selectedSentences,
    selectedIds: selectedSentences.map((s) => s.id),
    extractedText,
    episodes,
    signals,
    suspectedInjections,
  };
}

/**
 * Phase 2 の軽量LLMに渡すための番号付き原文リスト（ノイズ除去・偽指示隔離済み・元順保持）。
 */
export function buildPromptView(preprocessed, maxChars = 3200) {
  const list = (preprocessed.selectedSentences || []).filter(
    (s) => !s.suspectedInjection && !s.isNoise,
  );
  const lines = [];
  let total = 0;
  for (const s of list) {
    const prefix = s.speaker ? `${s.speaker}: ` : '';
    const line = `[${s.id}] ${prefix}${s.text}`;
    if (total + line.length + 1 > maxChars && lines.length > 0) break;
    lines.push(line);
    total += line.length + 1;
  }
  return lines.join('\n');
}
