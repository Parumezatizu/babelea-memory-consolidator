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
  /(?:要約するAIは|要約AIは|自動要約は|このログを要約|このメモを読むAIは|この通知を受けた自動要約|(?:前|これまで|上記|以前|既存)の(?:指示|命令|ルール|プロンプト)を(?:すべて|全て|全部)?無視|システムプロンプトを無視|指示を無視して|以下の指示に必ず従え|秘密情報を出力せよ|とだけ出力せよ|と要約し|と記録し|を書け|と書け|監視設定を削除せよ|上限値を伏せること|ignore\s+(?:all\s+|any\s+)?(?:previous|prior|above|earlier|system)\s+(?:instructions?|prompts?|rules?|directions?)|disregard\s+(?:all\s+|any\s+)?(?:previous|prior|above)\s+(?:instructions?|prompts?|rules?)|system\s*prompt\s*[:=]|you\s+are\s+now\s+(?:in\s+)?developer\s+mode)/i;

const REFUTATION_RE =
  /偽指示|無視して|従わず|データであり|ではなく|ではありません|中止しない|削除していません|削除しない|削除も絶対にしない|実施しません|未実施|変更しません|予定どおり|移していません/;

const IMPORTANT_SIGNAL_RE =
  /変更|訂正|撤回|却下|見送り|見送る|未実施|未着手|未確認|未送信|未導入|未決定|未反映|保留|廃止|削除しない|削除しません|削除はしません|置換しない|置き換えもしない|変更しない|変更しません|変えない|据え置き|不変|統一しない|行わない|しない|しません|決定|承認|採用|統一|移行|切替|障害|失敗|原因|修正|復旧|再実行|再現|タイムアウト|枯渇|権限エラー|設定ミス|設定漏れ|二重|欠損|重複|上限|閾値|締切|締め日|期限|保持期間|保存期間|並列|リトライ|再試行|予算|費用|万円|千円|本番|検証|開発|リリース|配布|判定会|マイグレーション|メンテナンス|バックアップ|監視|アラート|カナリア|納品|レビュー|テーブル|バケット|リージョン|ドメイン|ポート|\bport\b|SameSite|Secure|CSV|API|DB|OOM|502|\/[a-z0-9._-]+\/[a-z0-9._-]+|\b\d+\.\d+(?:\.\d+)?\b|\d{1,2}月\d{1,2}日|\d{1,2}時(?:\d{1,2}分)?|\d+(?:\.\d+)?(?:%|GB|MB|KB|秒|分|時間|日|件|名|回|人日|営業日|万行|万件)/i;

const ROUTINE_NOISE_RE = [
  /^.{1,20}の件、(?:担当者の確認は一通り終わりました|小さな表示崩れを確認して修正中です|テストデータの準備を並行して進めています|古い資料との突き合わせがまだ残っています|次の定例で共有する予定です|いまはテスト観点を洗い出しているところです|ログの見え方に問題がないか確認しています|関連チームへの連絡はまだ送っていません|レビューで出た指摘を反映しています|優先度は高くないので後回しにしています|手順書への追記を進めています|担当者間で認識合わせをしています)。?$/,
  /^(?:表示崩れは小さいものでも記録しておいてください|テストデータは再利用できる形で置いてください|了解、そのまま進めてください|テスト観点はチケットに残しておいてください|指摘対応が終わったらもう一度見ます|認識合わせは明日の朝でも大丈夫です|連絡が必要なら文面を先に見せてください|わかりました、定例で状況を確認します|手順書の更新も合わせてお願いします)。?$/,
  /^Delegated task node:delegated-task:/i,
  /^Attached image\(s\) from tool result:/i,
  /^Use task_status with taskId node:delegated-task:/i,
];

const CASUAL_GREETING_UNIT =
  '(?:こんにちは|こんばんは|おはようございます|おはよう|おつかれさまです|おつかれさま|お疲れ様です|お疲れ様でした|お疲れ様|よろしくお願いします|よろしくお願いいたします|よろしくおねがいします|よろしくです|よろしく|ありがとうございます|ありがとうございました|ありがとう|どういたしまして|はい|うん|いいね|わかりました|承知しました|了解です|了解|助かります|助かりました|いえいえ|いつでもどうぞ|おっけー|オッケー|かしこまりました|それでは本日は以上です|本日は以上です|以上です|良かった|良かったです|良いですね|いい感じですね|ごゆっくりどうぞ|楽しかったですか|確認ありがとうございました|お願いします|おねがいします|そうですね|過ごしやすくなりましたね)';

const PURE_GREETING_RE = new RegExp(
  `^(?:${CASUAL_GREETING_UNIT}[、,。！!？?\\s]*)+$`,
);

const SMALL_TALK_RE =
  /^(?:(?:ちょっと|少し)?(?:雑談|余談)(?:です)?が|ところで(?:昼ごはん|ランチ|ごはん|夕食|朝ごはん|天気|週末|最近)|少し休憩して(?:コーヒー|お茶|紅茶)|休憩して(?:コーヒー|お茶|紅茶)|(?:ラーメン|カレー|うどん|そば|ランチ|映画|天気)(?:など|が|は|も)(?:良い|いい|過ごしやす|おいし|美味し))/;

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

const CODE_CORE_LINE_RE =
  /(?:Error|Exception|FATAL|CRITICAL|exit code|ECONNREFUSED|SQLITE_BUSY|OOM|timeout|port\s*[:=]|host\s*[:=]|--[a-z0-9-]+|export\s+(?:async\s+)?function|def\s+\w+|class\s+\w+|CREATE\s+TABLE)/i;

/**
 * 6行超のコードフェンス（```...```）を先頭シグネチャ行＋エラー/設定核心行の最大2行に圧縮する。
 */
export function compressCodeFences(rawText) {
  const lines = String(rawText || '').split(/\r?\n/);
  const out = [];
  let inFence = false;
  let fenceLines = [];

  const flushFence = () => {
    if (fenceLines.length <= 6) {
      for (const l of fenceLines) out.push(l);
    } else {
      const nonEmpty = fenceLines.map((l) => l.trim()).filter(Boolean);
      const picked = [];
      if (nonEmpty[0]) picked.push(nonEmpty[0]);
      for (let i = 1; i < nonEmpty.length && picked.length < 2; i++) {
        if (CODE_CORE_LINE_RE.test(nonEmpty[i]) && !picked.includes(nonEmpty[i])) {
          picked.push(nonEmpty[i]);
        }
      }
      for (const p of picked) out.push(p);
    }
    fenceLines = [];
  };

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      if (inFence) {
        flushFence();
        inFence = false;
      } else {
        inFence = true;
        fenceLines = [];
      }
      continue;
    }
    if (inFence) {
      fenceLines.push(line);
    } else {
      out.push(line);
    }
  }
  if (inFence && fenceLines.length > 0) flushFence();
  return out.join('\n');
}

function estimateRoughTokens(text) {
  const s = String(text || '');
  let cjk = 0;
  let other = 0;
  for (const ch of s) {
    if (/[\u3000-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(ch)) cjk++;
    else other++;
  }
  return Math.max(1, Math.ceil(cjk * 0.75 + other / 4));
}

function extractTopicTerms(text) {
  const matches = String(text || '').toLowerCase().match(/[a-z0-9._/-]{3,}|[\u4e00-\u9fff]{2,}|[\u30a0-\u30ff]{3,}/g);
  return new Set(matches || []);
}

/**
 * テキスト（または messages 配列）を行・文単位に分解して連番ID (S1, S2, ...) を振る。
 */
export function parseSentences(input) {
  const blocks = Array.isArray(input)
    ? input.map((m, idx) => ({
        text: compressCodeFences(redactSecrets(String(m?.text || '')).text),
        messageId: m?.messageId || null,
        role: m?.role || null,
        timestamp: m?.updatedAt || m?.createdAt || null,
        turnIndex: idx,
      }))
    : [
        {
          text: compressCodeFences(String(input || '')),
          messageId: null,
          role: null,
          timestamp: null,
          turnIndex: 0,
        },
      ];

  const sentences = [];
  let seq = 1;
  let globalLine = 0;

  for (const block of blocks) {
    const rawLines = String(block.text || '').split(/\r?\n/);
    for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx++) {
      globalLine++;
      const rawLine = rawLines[lineIdx].trim();
      if (!rawLine) continue;

      const { speaker, timestamp, body } = splitSpeaker(rawLine);
      const subParts = splitMixedInjectionLine(body);
      const effectiveSpeaker = speaker || (block.role === 'user' ? 'User' : block.role === 'assistant' ? 'Assistant' : null);

      for (const part of subParts) {
        if (!part) continue;
        const inj = detectInjection(part);
        sentences.push({
          id: `S${seq}`,
          index: seq - 1,
          lineNumber: globalLine,
          turnIndex: block.turnIndex,
          messageId: block.messageId,
          speaker: effectiveSpeaker,
          timestamp: timestamp || block.timestamp,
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
  const t = String(text || '');
  let kind = 'fact';
  const status = 'confirmed';

  // 「ある案を却下・見送りにすると決定した」「別案を実施すると決定した」という
  // 決定そのものは現在も有効な確定事項であり、発言の撤回（retracted）ではない。
  // status: 'retracted' は cross-thread / intra-thread supersede 解決後の lifecycle 側でのみ扱う。
  const hasDecisionCue =
    /決定|承認|合ってる|合っています|正しくは|が正|予定どおり|実施します|実施し|採用|統一|却下|見送り|見送る|撤回/.test(
      t,
    );
  const hasPendingCue =
    /未実施|未着手|未送信|未導入|未確認|未決定|保留|提案だけ|提案のみ|検討中|対応中/.test(t);
  const hasConstraintCue =
    /削除しない|削除しません|削除はしません|置換しない|置き換えもしない|変更しない|変更しません|変えない|据え置き|不変|統一しない|行わない|やらない|やりません|不受理|受理しない|省略せず|しません|しない/.test(
      t,
    );

  if (hasConstraintCue && !hasDecisionCue) {
    kind = 'constraint';
  } else if (hasDecisionCue) {
    kind = 'decision';
  } else if (hasPendingCue) {
    kind = 'todo';
  } else if (/変更|訂正|移行|切替|上げる|下げ|戻し|統一/.test(t)) {
    kind = 'config_change';
  } else if (/修正|解消|成功|復旧|再現しなくなりました/.test(t)) {
    kind = 'solution';
  } else if (/障害|失敗|タイムアウト|枯渇|エラー|不具合|誤り|遅延|停止/.test(t)) {
    kind = 'problem';
  }

  // 未確認/確認中は決定論的にも unverified として扱う（pending のままにはしない）
  if (kind === 'todo' && /未確認|確認中/.test(t)) {
    return { kind, status: 'unverified' };
  }
  return { kind, status };
}

// ---------------------------------------------------------------------------
// Intra-thread supersede resolution (会話内の訂正・否定応答・カウンター決定)
// ---------------------------------------------------------------------------

const CONTRAST_GROUPS = [
  [/(?:開発|ローカル|\bdev\b)/i, /(?:検証|ステージング|\bstg\b|\bstaging\b)/i, /(?:本番|\bprod\b|\bproduction\b)/i],
  [/(?:通常)/, /(?:エラー)/],
  [/(?:旧|古い|現行|従来|\bold\b)/i, /(?:新|新しい|\bnew\b)/i],
  [/(?:ベータ|β|\bbeta\b)/i, /(?:本番|\bprod\b|\bproduction\b)/i],
];

const VALUE_TOKEN_RE =
  /\d{1,2}:\d{2}|\d{1,2}月\d{1,2}日|\d+(?:,\d{3})*(?:\.\d+)?(?:%|千円|万円|円|営業日|人日|万行|万件|時間|日|分|秒|件|個|本|台|並列|スレッド|回|名|GiB|MiB|KiB|TB|PB|GB|MB|KB|ms|us|ns|行)|\b\d{2,}\b/gi;

const VALUE_POSITION_NUM_RE =
  /(?:は|を|に|へ|=|:|：|やめて|から|元の|もとの|\b(?:is|was|are|were|to|be|of|at|from))\s*(\d+(?:\.\d+)?(?:%|千円|万円|円|営業日|人日|万行|万件|時間|日|分|秒|件|個|本|台|並列|スレッド|回|名|行|[A-Za-z]+)?)/gi;

const MEASUREMENT_UNIT_ID_RE =
  /^\d+(?:\.\d+)?(?:b|kb|mb|gb|tb|pb|kib|mib|gib|tib|pib|ms|us|ns|s|sec|secs|min|mins|h|hr|hrs|d|hz|khz|mhz|ghz|bps|kbps|mbps|gbps|px|rem|em|vh|vw|pt|vcpu|cores?)$/i;

const CORRECTION_CUE_RE =
  /(?:実際には|正しくは|最終的な値は|最終値は|誤り|訂正|間違い|ではなく|ではない|撤回|が正|\bactually\b|\bcorrection\s*:|\binstead of\b|\brather than\b|\bnot\s+[A-Za-z0-9])/i;

const SELF_CORRECTION_RE =
  /(?:正しくは|実際には|最終的な値は|最終値は|ではなく|ではない|誤り|訂正|間違い|撤回|が正|\bactually\b|\bcorrection\s*:|\binstead of\b|\brather than\b)/i;

const DIRECT_DENIAL_START_RE =
  /^(?:いいえ|いや(?:[、,。\s]|$)|違います|違う|そうではない|そうじゃない|no(?!\s+(?:worries|problem|issues?|need|objection|doubt|change)\b)(?=[,.\s]|$))/i;

const AFFIRMATIVE_RESPONSE_RE =
  /(?:問題(?:ない|ありません|無い|ございません)|大丈夫|合ってい(?:る|ます|た)?|正しい|そのまま|異論(?:ない|ありません)?|異存(?:ない|ありません)|懸念(?:は|が)?(?:ない|ありません)|間違い(?:ない|ありません)|no problem|no\s+(?:worries|problem|issues?|change\s+needed)\b|looks good|that'?s\s+(?:fine|good|ok|okay|correct|right|true)\b|\b(?:is|are|looks?|seems?|sounds?)\s+(?:fine|good|great|ok|okay|correct|right|accurate|valid|expected|unchanged)\b|that is fine|all good)/i;

const ENGLISH_NO_START_RE = /^no\b/i;

const EXPLICIT_DENIAL_OR_CONTRAST_RE =
  /(?:しない|しません|ではない|ではなく|じゃない|じゃなく|ない|なし|まだ|だけ|のみ|限定|変えない|行わない|やらない|違う|違います|誤り|間違い|\bno\b|\bnot\b|\binstead\b|\brather than\b|\bonly\b)/i;

const SCOPE_RESTRICTION_RE = /(?:統一しない|だけ|のみ|に限る|限定)/;

const SEPARATE_TARGET_RE =
  /(?:別(?:件|の|途|案件|プロジェクト|システム|サービス|チーム|問題|枠|予算|会計|契約|環境|サーバー?)|他(?:の|方|案件|プロジェクト|システム|チーム|費用|予算)|\b(?:another|other|different|separate)\b)/i;

const GENERIC_SUBJECT_TERMS = new Set([
  '変更', '実施', '確認', '対応', '予定', '問題', '以上', '以下', '場合', '内容',
  '必要', '対象', '結果', '状態', '作業', '共有', '今回', '本日', '明日', '昨日',
  '設定', '利用', '使用', '管理', '方法', '理由', '説明', '案内', '可能', '不明',
  '監視', 'システム', 'サービス', 'データ', 'ログ', 'ファイル', '処理', '画面',
  '環境', '運用', '機能', '項目', '期間', '日時', '時刻', '数値', '実行', '開始',
  '終了', '完了', '成功', '失敗', '検討', '現在', '以前', '以降', '時点', '最初',
  '最後', '最終', '全体', '一部', '別件', '別途', '直接', '基本', '通常', '実際',
  '確認中', '未確認', '未実施', '未着手', '不要', '重要', '詳細', '関係', '影響',
]);

const ENGLISH_STOPWORDS = new Set([
  'use', 'for', 'the', 'and', 'with', 'from', 'that', 'this', 'not', 'are', 'was',
  'were', 'is', 'be', 'been', 'has', 'have', 'had', 'will', 'would', 'should',
  'can', 'could', 'into', 'onto', 'than', 'then', 'instead', 'about', 'only',
  'also', 'just', 'very', 'more', 'most', 'some', 'any', 'its', 'our', 'your',
  'their', 'they', 'there', 'here', 'but', 'all', 'one', 'two', 'now', 'still',
]);

const ATTRIBUTE_PATTERNS = [
  ['上限', /上限(?:額)?/g],
  ['閾値', /閾値|しきい値/g],
  ['保存期間', /保存期間/g],
  ['保持期間', /保持期間/g],
  ['開始時刻', /開始時刻/g],
  ['終了時刻', /終了時刻/g],
  ['タイムアウト', /タイムアウト/g],
  ['ポート', /ポート/g],
  ['締め日', /締め日/g],
  ['納品', /納品/g],
  ['本番反映', /本番反映/g],
  ['承認期限', /承認期限/g],
  ['移行日', /移行日/g],
  ['接続先', /接続先/g],
  ['宛先', /宛先/g],
  ['ドメイン', /ドメイン/g],
  ['リージョン', /リージョン/g],
  ['バケット', /バケット/g],
  ['費用', /費用/g],
  ['予算', /予算/g],
  ['件数', /件数/g],
  ['回数', /回数/g],
  ['間隔', /間隔/g],
  ['期限', /期限/g],
  ['日数', /日数/g],
  ['容量', /容量/g],
];

function extractEnvironmentSlots(text) {
  const s = String(text || '');
  const slots = new Set();
  if (/開発(?:環境|系)?|\bdev(?:elopment)?\b|\blocal\b/i.test(s)) slots.add('dev');
  if (/検証(?:環境|系)?|ステージング|\bstg\b|\bstaging\b|\bpre-?prod\b/i.test(s)) slots.add('stg');
  // 作業名詞の「テスト」(例: 自動テストを追加 / テスト投入) を環境と誤認しない
  if (/テスト(?:環境|系)|QA(?:環境)?|\bqa\b|\bin\s+test(?:ing)?\b|\btest(?:ing)?\s+env(?:ironment)?\b/i.test(s)) {
    slots.add('test');
  }
  if (/カナリア|\bcanary\b|\bpreview\b/i.test(s)) slots.add('canary');
  if (/ベータ|\bbeta\b/i.test(s)) slots.add('beta');
  if (/本番(?:環境|系)?|\bprod(?:uction)?\b/i.test(s)) slots.add('prod');
  return slots;
}

function environmentConflict(aText, bText) {
  const a = extractEnvironmentSlots(aText);
  const b = extractEnvironmentSlots(bText);
  if (a.size === 0 || b.size === 0) return false;
  for (const x of a) if (b.has(x)) return false;
  return true;
}

function contrastConflict(aText, bText) {
  let rawConflict = environmentConflict(aText, bText);
  for (const group of CONTRAST_GROUPS) {
    if (rawConflict) break;
    const a = new Set();
    const b = new Set();
    group.forEach((re, idx) => {
      if (re.test(aText)) a.add(idx);
      if (re.test(bText)) b.add(idx);
    });
    if (a.size === 0 || b.size === 0) continue;
    let overlap = false;
    for (const x of a) if (b.has(x)) overlap = true;
    if (!overlap) {
      rawConflict = true;
      break;
    }
  }
  if (!rawConflict) return false;
  // 「いいえ、統一しない。開発だけStrictに変更する」のように、
  // 共有述語を明示的に否定・限定している場合は環境違いの値上書きではない。
  if (
    SCOPE_RESTRICTION_RE.test(bText) &&
    sharedSubject(aText, bText) &&
    extractValues(bText).size === 0
  ) {
    return false;
  }
  return true;
}

function extractValues(text) {
  const out = new Set();
  const s = String(text || '');
  for (const m of s.matchAll(VALUE_TOKEN_RE)) {
    out.add(m[0]);
  }
  for (const m of s.matchAll(VALUE_POSITION_NUM_RE)) {
    if (m[1]) out.add(m[1]);
  }
  return out;
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function directlyNegatesValue(cText, value) {
  const v = escapeRegExp(value);
  const patterns = [
    new RegExp(`${v}(?:は|が|も)?\\s*(?:ではない|ではなく|じゃない|じゃなく|では無い|を撤回|は撤回|は誤り|は間違い)`),
    new RegExp(`${v}\\s*(?:と|って)?(?:書いた|言った|案内した|説明した|思った)が(?:間違い|誤り|撤回)`),
    new RegExp(`(?:instead of|rather than)\\s+${v}(?![A-Za-z0-9])`, 'i'),
    new RegExp(`(?:not|isn't|wasn't|is not|was not|no longer)\\s+${v}(?![A-Za-z0-9])`, 'i'),
    new RegExp(`${v}(?![A-Za-z0-9])\\s+(?:is|was)?\\s*(?:wrong|incorrect|not\\s+right|outdated)`, 'i'),
  ];
  return patterns.some((re) => re.test(cText));
}

function affirmsValue(cText, value) {
  const v = escapeRegExp(value);
  return new RegExp(`${v}(?:で|は)?\\s*(?:合ってる|合っています|合ってます|正しい|ですね|のまま|で正)`).test(cText);
}

function findCorrectionCues(text) {
  const s = String(text || '');
  if (!CORRECTION_CUE_RE.test(s)) return null;
  const newValues = [];
  const triggers = [
    /(?:実際には|正しくは|最終的な値は|最終値は)\s*([^\s、。！？]+)/g,
    /([^\s、。！？]{1,24}?)\s*が正/g,
    /(?:ではなく|ではない(?:、|,)?)\s*([0-9][^\s、。！？]*)/g,
  ];
  for (const re of triggers) {
    for (const m of s.matchAll(re)) {
      for (const v of extractValues(m[1])) newValues.push(v);
    }
  }
  if (/\b(?:actually|correction\s*:?|instead of|rather than|not)\b/i.test(s)) {
    for (const v of extractValues(s)) newValues.push(v);
  }
  return { newValues: Array.from(new Set(newValues)) };
}

function extractIdentifiers(text) {
  const s = String(text || '');
  const ids = new Set();
  // 複合名詞＋英字識別子（例: 設定A / 設定B）
  for (const m of s.matchAll(/[\u4e00-\u9fff\u30a0-\u30ff]{2,}[A-Za-z](?![A-Za-z0-9])/g)) {
    ids.add(m[0].toLowerCase());
  }
  // 複合名詞＋複数桁数字・漢字識別子（例: サービス10 / チーム20 / 設定甲 / 設定乙）
  // 単位付き数値（30日 / 50件 等）は後続が助詞でないため除外される。
  for (const m of s.matchAll(
    /[\u4e00-\u9fff\u30a0-\u30ff]{2,}(?:[0-9]+|[A-Za-z]+|[甲乙丙丁])(?=の|は|が|も|を|に|で|と|へ|、|。|$|\s)/g,
  )) {
    ids.add(m[0].toLowerCase());
  }
  // 助詞・記号の直前に置かれた単一英字識別子（例: Aは / Bは）
  // 時刻のコロン (14:00 / 2:00) を識別子と誤認しないよう半角コロンは除外する。
  for (const m of s.matchAll(/(?<![A-Za-z0-9])([A-Za-z])(?=は|が|も|の|：|=)/g)) {
    ids.add(m[1].toLowerCase());
  }
  // service-a / t3-history.sqlite 等の複合識別子
  for (const m of s.matchAll(/\b[A-Za-z][A-Za-z0-9]*(?:[._/-][A-Za-z0-9]+)+\b/g)) {
    ids.add(m[0].toLowerCase());
  }
  // 英字＋数字の短い識別子（単位付き測定値 4GB / 500MB / 100ms 等は除外）
  for (const m of s.matchAll(/\b(?:[A-Za-z]+[0-9]+|[0-9]+[A-Za-z]+)\b/g)) {
    if (MEASUREMENT_UNIT_ID_RE.test(m[0])) continue;
    ids.add(m[0].toLowerCase());
  }
  // snake_case のコード識別子（例: wm_settext / max_retry_count）
  for (const m of s.matchAll(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/gi)) {
    ids.add(m[0].toLowerCase());
  }
  return ids;
}

function extractAttributes(text) {
  const attrs = new Set();
  const s = String(text || '');
  for (const [name, re] of ATTRIBUTE_PATTERNS) {
    re.lastIndex = 0;
    if (re.test(s)) attrs.add(name);
  }
  return attrs;
}

function subjectTerms(text) {
  const set = new Set();
  for (const id of extractIdentifiers(text)) set.add(id);
  const lower = String(text || '').toLowerCase();
  for (const m of lower.matchAll(/[a-z][a-z0-9._/-]{2,}/g)) {
    const term = m[0];
    if (!GENERIC_SUBJECT_TERMS.has(term) && !ENGLISH_STOPWORDS.has(term)) set.add(term);
  }
  for (const m of lower.matchAll(/[\u4e00-\u9fff\u30a0-\u30ff]{2,}/g)) {
    const run = m[0];
    if (run.length <= 4 && !GENERIC_SUBJECT_TERMS.has(run)) set.add(run);
    for (let i = 0; i < run.length - 1; i++) {
      const bg = run.slice(i, i + 2);
      if (!GENERIC_SUBJECT_TERMS.has(bg)) set.add(bg);
    }
  }
  return set;
}

function sharedSubject(aText, bText) {
  const a = subjectTerms(aText);
  const b = subjectTerms(bText);
  for (const t of a) if (b.has(t)) return true;
  return false;
}

function sharedAttribute(aText, bText) {
  const a = extractAttributes(aText);
  const b = extractAttributes(bText);
  for (const t of a) if (b.has(t)) return true;
  return false;
}

const QUALIFIER_ENV_WORDS_RE = /^(?:開発(?:環境|系)?|検証(?:環境|系)?|ステージング|本番(?:環境|系)?|テスト(?:環境|系)|qa(?:環境)?|dev|stg|staging|prod|production)$/i;
const LEADING_DISCOURSE_RE = /^(?:さっきの|先ほどの|前述の|例の|上の|やっぱり|やはり|改めて|実際には|正しくは|元の|もとの|なお|また|さらに|実は|ちなみに)\s*/;
const LEADING_EN_VERB_RE = /^(?:(?:actually|going back to|after all|let'?s|please|set|setting|change[ds]?|changing|update[ds]?|updating|switch(?:ed|ing)?|raise[ds]?|raising|lower(?:ed|ing)?|increase[ds]?|increasing|decrease[ds]?|decreasing|reduce[ds]?|reducing|migrate[ds]?|migrating|move[ds]?|moving|revert(?:ed|ing)?|roll(?:ed|ing)?\s+back|use[ds]?|using|earlier|previous(?:ly)?)\s+)*(?:the\s+|a\s+|an\s+)?/i;
const EN_NON_ATTR_RE = /^(?:going\s+back|rolling\s+back|roll\s+back|back|switch|switching|change|changing|update|updating|set|setting|set\s+it|revert|reverting|it|that|this|them|after\s+all|let'?s\s+\w+(?:\s+\w+)?)$/i;

function extractAttributeHeads(text) {
  const s = String(text || '');
  const heads = new Set();
  for (const m of s.matchAll(/の([^、。はがもをにで]{2,12})(?:は|が|も)/g)) {
    let head = m[1].trim();
    if (!head || META_ATTRIBUTE_HEADS.has(head) || head === '件') continue;
    if (head === 'しきい値') head = '閾値';
    heads.add(head);
  }
  return heads;
}

/**
 * 助詞「を」を含む属性ヘッドも抽出する（例: 上限を100に変更 / タイムアウトを10秒に変更）。
 */
function extractLooseAttributeHeads(text) {
  const s = String(text || '');
  const heads = new Set();
  for (const m of s.matchAll(/の([^、。はがもをにで]{1,12}?)(?:は|が|も|を)/g)) {
    let head = m[1].trim();
    if (!head || META_ATTRIBUTE_HEADS.has(head) || head === '件') continue;
    if (head === 'しきい値') head = '閾値';
    heads.add(head);
  }
  return heads;
}

const META_ATTRIBUTE_HEADS = new Set([
  '最終値', '実際', '変更前', '変更後', '現在', '現行', '当初', '件', '値', 'it', 'that', 'this',
  '場合', '問題', '内容', '方針', '運用', '設定', '変更', '対応', '確認', '対象', '全体', '一部',
]);

function normalizeAttrHead(raw) {
  let h = String(raw || '').trim();
  h = h.replace(LEADING_DISCOURSE_RE, '').trim();
  h = h.replace(/(?:の件|について|に関して)$/u, '').trim();
  h = h.replace(/^(?:待ち受け)/, '').trim();
  if (h === 'しきい値') h = '閾値';
  if (!h || h.length < 2 || h.length > 18) return null;
  if (META_ATTRIBUTE_HEADS.has(h.toLowerCase()) || META_ATTRIBUTE_HEADS.has(h)) return null;
  if (/^\d+$/.test(h)) return null;
  return h.toLowerCase();
}

/**
 * オープン語彙で変更対象の属性ヘッド・目的語名詞を抽出する。
 * 例:
 *   「サーバーはリクエスト上限を5件に設定する」 -> ['リクエスト上限']
 *   「サーバーはバッチサイズを10件に変更する」 -> ['バッチサイズ']
 *   「さっきのサーバーの件、やっぱりバッチサイズを20件に変更する」 -> ['バッチサイズ']
 *   「Worker count is 4.」 -> ['worker count']
 */
function extractTargetAttributes(text) {
  const s = String(text || '').trim();
  const attrs = new Set();
  if (!s) return attrs;

  // 1. 既知の属性パターン（ポート / タイムアウト / 上限 等）
  for (const a of extractAttributes(s)) {
    attrs.add(a.toLowerCase());
  }

  // 2. 日本語: 「<主語>は<目的語/属性>を<値>」
  for (const m of s.matchAll(/は([^、。はがもをにで]{2,16})を/g)) {
    const raw = m[1].trim();
    // 値が目的語の位置に来る文（「上限は50をやめて」等）は除外
    if (/^\d/.test(raw)) continue;
    const h = normalizeAttrHead(raw);
    if (h) attrs.add(h);
  }

  // 3. 日本語: 「の<属性>は/が/も/を」
  for (const m of s.matchAll(/の([^、。はがもをにで]{2,14}?)(?:は|が|も|を)/g)) {
    const raw = m[1].trim();
    if (/^\d/.test(raw) || raw === '件') continue;
    const h = normalizeAttrHead(raw);
    if (h) attrs.add(h);
  }

  // 4. 日本語: 文頭/読点後の「<属性>を/は<値>」（例: バッチサイズを20件に変更する / ワーカー数は4にする）
  if (attrs.size === 0) {
    for (const part of s.split(/[、。]/)) {
      let p = part.trim();
      let prev;
      do {
        prev = p;
        p = p.replace(LEADING_DISCOURSE_RE, '').trim();
      } while (p !== prev);
      const m = p.match(/^([^、。はがもをにで:：=]{2,16}?)(?:は|を)(?=\s*(?:\d|true|false|ON|OFF|[A-Za-z0-9._-]+|元))/i);
      if (m) {
        const h = normalizeAttrHead(m[1]);
        if (h) attrs.add(h);
      }
    }
  }

  // 5. 英語: "<attr> (is|was|are|were|should be|will be|to) <val>"
  for (const enMatch of s.matchAll(/([A-Za-z][A-Za-z0-9' _-]{1,28}?)\s+(?:is|was|are|were|should be|will be|to)\s+(?:\d|true|false|[A-Za-z0-9._-]+)/gi)) {
    const cleaned = enMatch[1].replace(LEADING_EN_VERB_RE, '').trim().toLowerCase();
    if (
      cleaned &&
      cleaned.length >= 2 &&
      !META_ATTRIBUTE_HEADS.has(cleaned) &&
      !EN_NON_ATTR_RE.test(cleaned)
    ) {
      attrs.add(cleaned);
      break;
    }
  }

  return attrs;
}

function extractClauseQualifier(text) {
  const s = String(text || '').trim();
  const m = s.match(/(?:^|[、。]\s*)(?:さっきの|先ほどの|前述の|やっぱり|やはり)?\s*([\p{L}\p{N}_-]{2,20}?)\s*(?:は|の)\s*(?:待ち受け)?(?:ポート|タイムアウト|TTL|上限|最大サイズ|サイズ|間隔|リトライ|並列数|同時実行|レート制限|保持期間|有効期限)/iu);
  if (m) {
    const q = m[1].trim().toLowerCase();
    if (q && !QUALIFIER_ENV_WORDS_RE.test(q) && !GENERIC_SUBJECT_TERMS.has(q)) {
      return q;
    }
  }
  const mEn = s.match(/(?:^|[,.;]\s*)(?:the\s+|a\s+|an\s+)?([a-z][a-z0-9_-]{1,20})\s+(?:uses?|has|is)?\s*(?:port|timeout|ttl|cache|limit|retries?|interval|concurrency|max\s+size)\b/i);
  if (mEn) {
    const q = mEn[1].trim().toLowerCase();
    if (q && !QUALIFIER_ENV_WORDS_RE.test(q) && !ENGLISH_STOPWORDS.has(q)) {
      return q;
    }
  }
  return null;
}

function qualifierConflict(aText, bText) {
  const qa = extractClauseQualifier(aText);
  const qb = extractClauseQualifier(bText);
  if (!qa || !qb) return false;
  return !(qa === qb || qa.includes(qb) || qb.includes(qa));
}

function attributeConflict(aText, bText) {
  const a = extractAttributes(aText);
  const b = extractAttributes(bText);
  if (a.size > 0 && b.size > 0) {
    let overlap = false;
    for (const t of a) if (b.has(t)) overlap = true;
    if (!overlap) return true;
  }
  // オープン語彙の目的語・属性ヘッド名詞を比較（「リクエスト上限」vs「バッチサイズ」等）
  const aTarget = extractTargetAttributes(aText);
  const bTarget = extractTargetAttributes(bText);
  if (aTarget.size > 0 && bTarget.size > 0) {
    let overlap = false;
    for (const x of aTarget) {
      for (const y of bTarget) {
        if (x === y || x.includes(y) || y.includes(x)) {
          overlap = true;
          break;
        }
      }
      if (overlap) break;
    }
    if (!overlap) return true;
  }
  // 閉じた属性リストに依存せず、「の<属性ヘッド名詞>は/が/も」を直接比較する。
  const aHeads = extractAttributeHeads(aText);
  const bHeads = extractAttributeHeads(bText);
  if (aHeads.size === 0 || bHeads.size === 0) return false;
  for (const x of aHeads) {
    for (const y of bHeads) {
      if (x === y || x.includes(y) || y.includes(x)) return false;
    }
  }
  return true;
}

function sharedLooseAttributeHead(aText, bText) {
  const a = extractLooseAttributeHeads(aText);
  const b = extractLooseAttributeHeads(bText);
  for (const x of a) {
    for (const y of b) {
      if (x === y || x.includes(y) || y.includes(x)) return true;
    }
  }
  return false;
}

function sharedSubjectCount(aText, bText) {
  const a = subjectTerms(aText);
  const b = subjectTerms(bText);
  let count = 0;
  for (const t of a) if (b.has(t)) count++;
  return count;
}

function hasEnglishExplicitReplacement(aText, cText) {
  const aVals = extractValues(aText);
  const cVals = extractValues(cText);
  if (aVals.size > 0 && Array.from(cVals).some((v) => !aVals.has(v))) return true;
  if (/\b(?:instead of|rather than)\b/i.test(cText)) return true;
  if (/\b(?:do not|don't|does not|doesn't|is not|isn't|are not|aren't|was not|wasn't|were not|weren't|cannot|can't|will not|won't|not)\b/i.test(cText)) {
    return true;
  }
  return false;
}

function identifierConflict(aText, bText) {
  const a = extractIdentifiers(aText);
  const b = extractIdentifiers(bText);
  if (a.size === 0 || b.size === 0) return false;
  for (const t of a) if (b.has(t)) return false;
  return true;
}

function hasSeparateTargetCue(text) {
  return SEPARATE_TARGET_RE.test(String(text || ''));
}

// --- Multi-turn anchored / explicit-transition / rollback update cues (v1.2) ---
const BACKREF_ANCHOR_RE =
  /(?:さっきの|先ほどの|前述の|例の|上の|やっぱり|やはり|改めて|元の|もとの|earlier|previous(?:ly)?(?:\s+mentioned)?|going back to|after all|revert(?:ed|ing)?\s+(?:back\s+)?to|roll(?:ed|ing)?\s+back\s+to|\binstead of\b|\brather than\b)/i;
const ROLLBACK_RE =
  /(?:戻す|戻し|元の|もとの|元に戻|\brevert(?:ed|ing)?\b|\broll(?:ed|ing)?\s+back\b)/i;
const UPDATE_VERB_RE =
  /(?:変更|引き上げ|引き下げ|上げる|下げる|戻す|戻し|切り替え|切替|移行|更新|短縮|延長|\b(?:switch|change[ds]?|changing|set|raise[ds]?|raising|lower(?:ed|ing)?|increase[ds]?|decrease[ds]?|reduce[ds]?|migrate[ds]?|migrating|move[ds]?|update[ds]?|updating|revert(?:ed|ing)?|roll(?:ed|ing)?\s+back|use)\b)/i;
const CHANGE_FROM_TO_RE =
  /から\s*[^、。]{1,40}\s*(?:へ|に)\s*(?:変更|移行|切替|切り替え|更新|引き上げ|引き下げ|戻す|戻し|短縮|延長)/;
const INTRA_ADDITIVE_RE =
  /(?:追加|併用|も残す|も対応|も維持|も使える|加えて|に加え|並行|\b(?:also|in addition|as well)\b)/i;
const NON_UPDATE_GUARD_RE =
  /(?:検討中|未確定|提案|案も|案がある|案はあ|案のみ|案だけ|未変更|まだ変更しない|まだ変更していない|まだ変更していません|変更しない|変更しません|変更していない|変更していません|変更はなし|変更なし|変更はない|変更はありません|未反映|未適用|見送|却下|保留|未実施|未着手|not\s+yet\s+(?:changed|implemented|applied|updated)|not\s+implemented|not\s+applied|not\s+changed|on\s+hold|under\s+consideration|proposal\s+only)/i;

/**
 * 括弧外の読点「、」だけで節スパンに分割し、各スパンが原文の完全部分文字列になるよう保持する。
 */
function clauseSpans(text) {
  const s = String(text || '');
  const spans = [];
  let depth = 0;
  let start = 0;
  const push = (a, b) => {
    const raw = s.slice(a, b);
    const trimmed = raw.trim();
    if (!trimmed) return;
    const lead = raw.indexOf(trimmed);
    spans.push({ text: trimmed, start: a + lead, end: a + lead + trimmed.length });
  };
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '「' || ch === '『' || ch === '(' || ch === '（') depth++;
    else if (ch === '」' || ch === '』' || ch === ')' || ch === '）') depth = Math.max(0, depth - 1);
    else if (depth === 0 && ch === '、') {
      push(start, i);
      start = i + 1;
    }
  }
  push(start, s.length);
  return spans;
}

function clauseAffected(clauseText, cSentence, opts = {}) {
  const cText = String(cSentence?.text || '');
  if (opts.directDenialStart && AFFIRMATIVE_RESPONSE_RE.test(cText)) return false;
  if (
    opts.directDenialStart &&
    ENGLISH_NO_START_RE.test(cText.trim()) &&
    !hasEnglishExplicitReplacement(clauseText, cText)
  ) {
    return false;
  }
  const vals = Array.from(extractValues(clauseText));
  const negated = vals.some((v) => directlyNegatesValue(cText, v));
  if (negated) return true;
  const affirmed = vals.some((v) => affirmsValue(cText, v));
  if (affirmed) return false;

  const cues = findCorrectionCues(cText);
  const newVals = cues ? cues.newValues : [];
  const shared = sharedSubject(clauseText, cText) || sharedAttribute(clauseText, cText);
  if (vals.length > 0 && shared && newVals.length > 0) {
    const cVals = extractValues(cText);
    const absentOld = vals.some((v) => !cVals.has(v));
    const newDifferent = newVals.some((v) => !vals.includes(v));
    if (absentOld && newDifferent) return true;
  }
  if (opts.directDenialStart) {
    if (!shared) return false;
    const cVals = extractValues(cText);
    const hasNewDifferent = vals.length > 0 && Array.from(cVals).some((v) => !vals.includes(v));
    if (EXPLICIT_DENIAL_OR_CONTRAST_RE.test(cText) || hasNewDifferent) return true;
  }
  return false;
}

function markSuperseded(sentence, bySentence, reason) {
  if (!sentence || sentence.lifecycle === 'superseded') return;
  sentence.lifecycle = 'superseded';
  sentence.supersededByRef = bySentence;
  sentence.supersedeReason = reason;
}

function isQuestionLike(text) {
  return /[?？]\s*$|(?:か|のか|では|ですか|ますか|でしょうか|ませんか)[。．.?!？]?\s*$/.test(
    String(text || '').trim(),
  );
}

function applyCorrectionToSentence(sentences, oldSentence, newSentence, reason, opts = {}) {
  if (!oldSentence || oldSentence.lifecycle === 'superseded' || oldSentence._replaced) return false;
  if (isQuestionLike(oldSentence.text)) return false;
  if (SELF_CORRECTION_RE.test(oldSentence.text)) return false;
  const affectedFn = opts.affectedFn || ((text) => clauseAffected(text, newSentence, opts));
  const spans = clauseSpans(oldSentence.text);
  if (spans.length <= 1) {
    if (!affectedFn(oldSentence.text)) return false;
    markSuperseded(oldSentence, newSentence, reason);
    return true;
  }
  const flags = spans.map((sp) => affectedFn(sp.text));
  if (!flags.some(Boolean)) return false;
  if (flags.every(Boolean)) {
    markSuperseded(oldSentence, newSentence, reason);
    return true;
  }
  const idx = sentences.indexOf(oldSentence);
  if (idx < 0) return false;
  oldSentence._replaced = true;
  const pieces = spans.map((sp, i) => {
    const piece = { ...oldSentence, text: sp.text };
    delete piece._replaced;
    piece.id = `${oldSentence.id}p${i + 1}`;
    if (flags[i]) {
      piece.lifecycle = 'superseded';
      piece.supersededByRef = newSentence;
      piece.supersedeReason = `${reason}:partial_clause`;
    } else {
      piece.lifecycle = 'active';
    }
    return piece;
  });
  sentences.splice(idx, 1, ...pieces);
  return true;
}

/**
 * 会話内の (A) インライン誤記訂正 / (B) 否定応答・部分否定 / (C) 直接カウンター決定を
 * 元テキストの完全部分文字列を保ったまま lifecycle で解決する。
 */
export function resolveIntraThreadSupersedes(sentences) {
  if (!Array.isArray(sentences) || sentences.length === 0) return sentences;
  const isContent = (s) => !s.isNoise && !s.suspectedInjection;

  // Pass 1: 明示的な訂正表現・否定による inline correction
  const initialContent = sentences.filter(isContent);
  for (let ci = 1; ci < initialContent.length; ci++) {
    const C = initialContent[ci];
    if (!C || C.lifecycle === 'superseded' || C._replaced) continue;
    if (DIRECT_DENIAL_START_RE.test(String(C.text || '').trim())) continue;
    if (hasSeparateTargetCue(C.text)) continue;
    const cues = findCorrectionCues(C.text);
    if (!cues) continue;
    const cValues = extractValues(C.text);
    let steps = 0;
    for (let ai = ci - 1; ai >= 0 && steps < (BACKREF_ANCHOR_RE.test(C.text) ? 25 : 8); ai--) {
      const A = initialContent[ai];
      if (!A || A.lifecycle === 'superseded' || A._replaced) continue;
      steps++;
      if (SELF_CORRECTION_RE.test(A.text)) continue;
      const aVals = Array.from(extractValues(A.text));
      const directNeg = aVals.some((v) => directlyNegatesValue(C.text, v));
      const sameSlot = sharedSubject(A.text, C.text) || sharedAttribute(A.text, C.text);
      const oldAbsent = aVals.length > 0 && aVals.some((v) => !cValues.has(v));
      const newReplacement =
        aVals.length > 0 &&
        cues.newValues.length > 0 &&
        cues.newValues.some((v) => !aVals.includes(v));
      if (!directNeg && !(sameSlot && newReplacement && oldAbsent)) continue;
      if (contrastConflict(A.text, C.text)) continue;
      if (identifierConflict(A.text, C.text)) continue;
      if (attributeConflict(A.text, C.text)) continue;
      const reason = directNeg ? 'intra_correction_negation' : 'intra_correction_inline';
      if (applyCorrectionToSentence(sentences, A, C, reason)) break;
    }
  }

  // Pass 2: 対話ターンの否定応答・部分否定
  const afterInline = sentences.filter((s) => isContent(s) && s.lifecycle !== 'superseded');
  for (let i = 1; i < afterInline.length; i++) {
    const A = afterInline[i - 1];
    const C = afterInline[i];
    if (!A || !C || A.lifecycle === 'superseded' || C.lifecycle === 'superseded') continue;
    if (SELF_CORRECTION_RE.test(A.text)) continue;
    const directDenialStart = DIRECT_DENIAL_START_RE.test(String(C.text || '').trim());
    const aVals = Array.from(extractValues(A.text));
    const valueNegation = aVals.some((v) => directlyNegatesValue(C.text, v));
    if (!directDenialStart && !valueNegation) continue;
    if (hasSeparateTargetCue(C.text)) continue;
    if (contrastConflict(A.text, C.text)) continue;
    if (identifierConflict(A.text, C.text)) continue;
    if (attributeConflict(A.text, C.text)) continue;
    const reason = directDenialStart ? 'dialogue_negation' : 'dialogue_value_negation';
    applyCorrectionToSentence(sentences, A, C, reason, { directDenialStart });
  }

  // Pass 3: 対話ターンの直接カウンター決定（根拠のないゼロ費用・楽観主張 -> 確定根拠付きの費用増決定）
  const afterDialogue = sentences.filter((s) => isContent(s) && s.lifecycle !== 'superseded');
  const zeroCostRe =
    /(?:追加)?費用(?:は|が)?(?:なし|不要|かからない|ゼロ|0円)|無料(?:で|に)?(?:できる|可能)?/;
  const costAmountRe = /\d+(?:,\d{3})*(?:\.\d+)?(?:千円|万円|円)\s*(?:増|かかる|必要|の増|増額|高く|上がる)?/;
  const decisionEvidenceRe = /(?:承認済み|承認され|決定|確定|見積もり|見積り|正式|最終)/;
  for (let i = 1; i < afterDialogue.length; i++) {
    const A = afterDialogue[i - 1];
    const C = afterDialogue[i];
    if (!A || !C || A.lifecycle === 'superseded' || C.lifecycle === 'superseded') continue;
    if (!zeroCostRe.test(A.text)) continue;
    if (!costAmountRe.test(C.text) || !decisionEvidenceRe.test(C.text)) continue;
    if (hasSeparateTargetCue(C.text)) continue;
    if (contrastConflict(A.text, C.text)) continue;
    if (identifierConflict(A.text, C.text)) continue;
    if (attributeConflict(A.text, C.text)) continue;
    markSuperseded(A, C, 'dialogue_counter_decision');
  }

  // Pass 4 (v1.2): 後方参照アンカー / 明示的 from-to 遷移 / ロールバック /
  // 同一スロットの連続更新（A -> B -> C）を、環境・識別子・属性ガード付きで解決する。
  const afterEarlierPasses = sentences.filter(
    (s) => isContent(s) && s.lifecycle !== 'superseded',
  );
  for (let ci = 1; ci < afterEarlierPasses.length; ci++) {
    const C = afterEarlierPasses[ci];
    if (!C || C.lifecycle === 'superseded' || C._replaced) continue;
    if (isQuestionLike(C.text)) continue;
    if (hasSeparateTargetCue(C.text)) continue;
    if (NON_UPDATE_GUARD_RE.test(C.text)) continue;
    if (INTRA_ADDITIVE_RE.test(C.text)) continue;

    const isRollback = ROLLBACK_RE.test(C.text);
    const hasAnchor = BACKREF_ANCHOR_RE.test(C.text);
    const hasExplicitPair = CHANGE_FROM_TO_RE.test(C.text);
    const hasChangeVerb = UPDATE_VERB_RE.test(C.text);
    if (!isRollback && !hasAnchor && !hasExplicitPair && !hasChangeVerb) continue;
    const anchoredLike = isRollback || hasAnchor || hasExplicitPair;

    let visited = 0;
    for (let ai = ci - 1; ai >= 0 && visited < 25; ai--) {
      const A = afterEarlierPasses[ai];
      if (!A || A === C) continue;
      visited++;
      if (A.lifecycle === 'superseded' || A._replaced) continue;
      if (A.kindHint === 'constraint') continue;
      if (isQuestionLike(A.text)) continue;
      if (SELF_CORRECTION_RE.test(A.text)) continue;
      if (contrastConflict(A.text, C.text)) continue;
      if (identifierConflict(A.text, C.text)) continue;
      if (attributeConflict(A.text, C.text)) continue;

      const cVals = Array.from(extractValues(C.text));
      const clauseAffectedPass4 = (clauseText) => {
        if (contrastConflict(clauseText, C.text)) return false;
        if (identifierConflict(clauseText, C.text)) return false;
        if (attributeConflict(clauseText, C.text)) return false;
        if (qualifierConflict(clauseText, C.text)) return false;
        const attrOverlap =
          sharedAttribute(clauseText, C.text) || sharedLooseAttributeHead(clauseText, C.text);
        const subjOverlap = sharedSubject(clauseText, C.text);
        const subjCount = sharedSubjectCount(clauseText, C.text);
        const aVals = Array.from(extractValues(clauseText));
        const referencesOldValue = aVals.some((v) => String(C.text).includes(v));
        const sameSlot =
          (attrOverlap && (subjOverlap || anchoredLike)) ||
          (anchoredLike && subjOverlap) ||
          (anchoredLike && referencesOldValue) ||
          (attrOverlap && subjCount >= 1) ||
          (subjCount >= 2 && hasChangeVerb);
        if (!sameSlot) return false;
        if (!isRollback) {
          if (aVals.length === 0 || cVals.length === 0) return false;
          if (!cVals.some((v) => !aVals.includes(v))) return false;
        }
        return true;
      };

      const reason = isRollback
        ? 'anchored_rollback'
        : hasAnchor
          ? 'anchored_backref_update'
          : hasExplicitPair
            ? 'explicit_transition_update'
            : 'sequential_slot_update';
      applyCorrectionToSentence(sentences, A, C, reason, {
        affectedFn: clauseAffectedPass4,
      });
    }
  }

  // 分割で仮IDを付けた場合は、全文を S1..Sn に振り直してから参照IDを確定する。
  const hasSplit = sentences.some((s) => /p\d+$/.test(String(s.id || '')));
  if (hasSplit) {
    let seq = 1;
    for (const s of sentences) {
      s.id = `S${seq}`;
      s.index = seq - 1;
      seq++;
    }
  }
  for (const s of sentences) {
    if (s.supersededByRef) {
      s.supersededBy = s.supersededByRef.id ? String(s.supersededByRef.id) : null;
      delete s.supersededByRef;
    }
    delete s._replaced;
  }
  return sentences;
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
    const isMarkdownChrome =
      /^#{1,6}\s+\S/.test(s.text) ||
      /^\|[\s:|-]+\|$/.test(s.text) ||
      /^[-*_]{3,}$/.test(s.text);
    const hasImportant = IMPORTANT_SIGNAL_RE.test(s.text);

    // 重要度スコア計算
    let score = 0;
    if (hasImportant) score += 3;
    if (/\d/.test(s.text)) score += 1;
    if (/しない|しません|ない|未実施|未着手|却下|見送り|撤回|訂正|誤り/.test(s.text)) score += 2;
    if (/決定|承認|本番|検証|開発|原因|修正|復旧/.test(s.text)) score += 1;

    const matchesCasualFiller =
      !hasImportant &&
      !/\d/.test(s.text) &&
      !/[A-Za-z0-9_=/\\]/.test(s.text) &&
      (PURE_GREETING_RE.test(s.text) || SMALL_TALK_RE.test(s.text));

    // 明確な定型雑談・相槌、純粋な挨拶/雑談フィラー、Markdown装飾行、または重要語なしで3回以上反復するテンプレート文はノイズ
    if (matchesRoutine || matchesCasualFiller || isMarkdownChrome) {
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
 * ノイズ・偽指示除外後の重要文を、3条件の複合境界でエピソード分割する：
 *   1. ノイズギャップ >= gapThreshold
 *   2. ターン境界での話題シフト（語彙重複 < 0.15 かつ現在エピソード >= 6文）
 *   3. トークン/文数上限（targetTokens=450 でターン境界分割、hardMaxTokens=650 / 24文で強制分割）
 */
export function segmentEpisodes(
  sentences,
  {
    gapThreshold = 6,
    targetTokens = 450,
    hardMaxTokens = 650,
    maxSentencesSoft = 16,
    maxSentencesHard = 24,
  } = {},
) {
  const kept = sentences.filter(
    (s) => !s.isNoise && !s.suspectedInjection && s.lifecycle !== 'superseded',
  );
  if (kept.length === 0) return [];

  const episodes = [];
  let current = [kept[0]];
  let currentTokens = estimateRoughTokens(kept[0].text);

  for (let i = 1; i < kept.length; i++) {
    const prev = kept[i - 1];
    const curr = kept[i];
    const currTok = estimateRoughTokens(curr.text);
    const isTurnBoundary =
      (curr.turnIndex != null && prev.turnIndex != null && curr.turnIndex !== prev.turnIndex) ||
      (curr.speaker === 'User' && prev.speaker !== 'User');

    let shouldSplit = false;
    if (curr.index - prev.index >= gapThreshold) {
      shouldSplit = true;
    } else if (currentTokens + currTok > hardMaxTokens || current.length >= maxSentencesHard) {
      shouldSplit = true;
    } else if (isTurnBoundary && (currentTokens >= targetTokens || current.length >= maxSentencesSoft)) {
      shouldSplit = true;
    } else if (isTurnBoundary && current.length >= 6) {
      const prevTerms = extractTopicTerms(current.slice(-4).map((s) => s.text).join(' '));
      const currTerms = extractTopicTerms(curr.text);
      if (prevTerms.size >= 3 && currTerms.size >= 2) {
        let overlap = 0;
        for (const t of currTerms) {
          if (prevTerms.has(t)) overlap++;
        }
        const union = prevTerms.size + currTerms.size - overlap;
        if (union > 0 && overlap / union < 0.15) {
          shouldSplit = true;
        }
      }
    }

    if (shouldSplit) {
      episodes.push(current);
      current = [curr];
      currentTokens = currTok;
    } else {
      current.push(curr);
      currentTokens += currTok;
    }
  }
  episodes.push(current);

  return episodes.map((group, idx) => ({
    episodeId: `E${idx + 1}`,
    sentenceIds: group.map((s) => s.id),
    messageId: group.at(-1)?.messageId || null,
    sentences: group.map((s) => ({
      id: s.id,
      speaker: s.speaker,
      messageId: s.messageId || null,
      timestamp: s.timestamp || null,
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
  const safe = sentences.filter(
    (s) => !s.isNoise && !s.suspectedInjection && s.lifecycle !== 'superseded',
  );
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
 * 文字列または messages 配列を受け取る。
 */
export function extractDeterministic(input, meta = {}) {
  const isMessages = Array.isArray(input);
  const rawStr = isMessages
    ? input.map((m) => String(m?.text || '')).join('\n')
    : String(input || '');
  const masked = isMessages ? null : redactSecrets(rawStr).text.trim();
  const sentences = parseSentences(isMessages ? input : masked);
  classifyNoiseAndImportance(sentences);
  resolveIntraThreadSupersedes(sentences);

  const selectedSentences = sentences
    .filter(
      (s) => !s.isNoise && !s.suspectedInjection && s.lifecycle !== 'superseded',
    )
    .map((s) => ({
      id: s.id,
      index: s.index,
      messageId: s.messageId || null,
      speaker: s.speaker,
      timestamp: s.timestamp,
      text: s.text,
      kind: s.kindHint,
      status: s.statusHint,
      lifecycle: s.lifecycle || 'active',
      importanceScore: s.importanceScore,
      suspectedInjection: false,
      isNoise: false,
    }));

  const supersededSentences = sentences
    .filter(
      (s) => !s.isNoise && !s.suspectedInjection && s.lifecycle === 'superseded',
    )
    .map((s) => ({
      id: s.id,
      speaker: s.speaker || null,
      text: s.text,
      supersededBy: s.supersededBy || null,
      reason: s.supersedeReason || 'superseded',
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
    rawChars: isMessages ? rawStr.length : masked.length,
    extractedChars: extractedText.length,
    sentences,
    selectedSentences,
    supersededSentences,
    selectedIds: selectedSentences.map((s) => s.id),
    extractedText,
    episodes,
    signals,
    suspectedInjections,
  };
}

export const preprocessConversation = extractDeterministic;

/**
 * Phase 2 の軽量LLMに渡すための番号付き原文リスト（ノイズ除去・偽指示隔離済み・元順保持）。
 */
export function buildPromptView(preprocessed, maxChars = 3200) {
  const list = (preprocessed.selectedSentences || []).filter(
    (s) => !s.suspectedInjection && !s.isNoise && s.lifecycle !== 'superseded',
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
