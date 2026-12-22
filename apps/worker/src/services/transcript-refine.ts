/**
 * 文字起こしの整形パイプライン
 *
 * Whisper の生出力（transcript.raw.json）を入力に、公開用の transcript.json を
 * 組み立てる。整形を文字起こしから切り離してここに置くことで、Whisper を
 * 再実行せずに何度でも適用し直せる。修正ルールを育てたときに過去のエピソードへ
 * 一括で反映できるのはこの分離のため。
 */

import type {
  BackchannelSettings,
  CorrectionProposal,
  FillerSettings,
  CorrectionAnchor,
  CorrectionRule,
  CorrectionSource,
  Env,
  EpisodeCorrectionRule,
  EpisodeMeta,
  HallucinationSettings,
  MergeSettings,
  SpeakerIcon,
  SpeakerTrackAssignment,
  TranscriptData,
  TranscriptRefineSettings,
  TranscriptSegment,
} from "../types";
import { convertToVtt, validateTranscriptData } from "./vtt";

/**
 * セグメント統合の設定
 *
 * Whisper は音響的な切れ目でセグメントを分けるため、同じ人の続きの発話が
 * 複数のチャンクに割れる。話者が同じで間が短いものをまとめて読みやすくする。
 */
export const DEFAULT_MERGE_OPTIONS: MergeSettings = {
  enabled: true,
  maxGapSec: null,
  maxDurationSec: 10,
  maxChars: 200,
};

/** どのルールが何回効いたか。辞書を育てるための手がかりにする */
export interface AppliedCorrection {
  from: string;
  to: string;
  count: number;
}

export interface CorrectionResult {
  segments: TranscriptSegment[];
  applied: AppliedCorrection[];
}

export interface RefineOptions {
  merge?: Partial<MergeSettings>;
  corrections?: CorrectionRule[];
  hallucination?: Partial<HallucinationSettings>;
  backchannel?: Partial<BackchannelSettings>;
  /** この回かぎりの修正。番組全体の辞書のあとに、場所を決めて当てる */
  episodeCorrections?: EpisodeCorrectionRule[];
  filler?: Partial<FillerSettings>;
}

/**
 * 相槌の整形の既定値
 *
 * 実データでは 3 回の繰り返し（「はいはいはい」など）が最も多く、日本語として自然。
 * 5 回以上は稀（最新10話で 6 件）で、文字で読むとくどいので 3 回で頭打ちにする。
 */
/**
 * 話者交代を疑わしいと見なす間の上限（秒）
 *
 * 実データではこの種の交代は 62 件すべてが 0.00 秒だった。少し余裕を持たせている。
 */
export const SPURIOUS_SWITCH_MAX_GAP_SEC = 0.05;

/**
 * 言いよどみの既定
 *
 * 音で聞くと自然でも、文字で読むと目に付く。「AIが、その、効率化するってことを、
 * あの、ゴールにしちゃうと」のような行を読みやすくする。
 *
 * 読点で挟まれているか行頭にあるものだけを落とすので、「なんか変だよね」の
 * 「なんか」のように意味を持っているものは残る。
 */
export const DEFAULT_FILLER_SETTINGS: FillerSettings = {
  enabled: true,
  words: [
    "えー", "えーと", "ええと", "えっと", "えと",
    "あの", "あのー", "あのう", "あーの",
    "その", "そのー",
    "まあ", "まー", "まぁ",
    "なんか", "なんていうか", "なんつうか",
    "こう", "こー",
    "ほら", "ね",
    "うーんと", "んー",
  ],
};

/** 疑問符が誤って付く言いよどみ。「えー、で、」が「え?で、」になる */
const MISHEARD_FILLERS = ["え", "えー", "あ", "あー", "ま", "まあ"];

export const DEFAULT_BACKCHANNEL_SETTINGS: BackchannelSettings = {
  enabled: true,
  units: [
    "うん", "はい", "そう", "ええ", "へえ", "へー", "ああ", "あー", "なるほど",
    "ふん", "ふーん", "はぁ", "はあ", "ほう", "ほー", "うーん", "いや", "まあ",
    "うむ", "むむ", "ふむ", "へえ", "ほお", "おお", "おー",
    // 笑い声。文字で読むと意味を持たない。「うふふふ」は「ふんふんふん」の
    // 聞き取りで、笑い声として出てくることもある
    "は", "ハ", "ふ", "フ", "え", "へ", "う", "ウ", "あ", "ア",
  ],
  maxRepeat: 3,
  dropStandalone: true,
  // 実データ（公開済み6本・8291セグメント）を分類して選んだ。
  // 相槌だけで1セグメントを占めており、消しても前後の文意が変わらないもの。
  standalonePhrases: [
    "はい", "うん", "ええ", "ああ", "あー", "うーん", "ふーん", "へー", "へえ",
    "なるほど", "そう", "そうそう", "そうですね", "そうですか", "そうなんですね",
    "確かに", "確かにね", "はいはい", "うんうん", "そうそうそう",
    "はいはいはい", "うんうんうん", "なるほどね", "そうなんだ",
  ],
};

/**
 * ハルシネーション除去の既定値
 *
 * Whisper は無音や環境音に対して、学習データにあった定型句を出力することがある。
 * 番組の実データ（公開済み26本・約60万字）を調べて確認できたものを既定に入れている。
 */
export const DEFAULT_HALLUCINATION_SETTINGS: HallucinationSettings = {
  // 行頭の架空の話者ラベル。#286 の取り直しで 61 行が「深井 」で始まり、
  // 以前は「ヤンヤン」が 883 件出た。文字起こし側が見つけたものが登録されて育つ
  leadingLabels: ["深井", "ヤンヤン"],
  phrases: [
    // 番組の実データで確認したもの
    "ヤンヤン",
    "ご視聴ありがとうございました",
    "ご視聴ありがとうございます",
    "最後までご視聴いただきありがとうございました",
    "チャンネル登録お願いします",
    "チャンネル登録よろしくお願いします",
    "高評価とチャンネル登録をお願いします",
  ],
  // 相槌や擬音は正当に繰り返される。実データでは「ピピピピピピピン」の 7 回が最多で、
  // 6 回以下は「うんうんうんうんうんうん」など全て正常だった。壊さないよう高めにする。
  maxRepeat: 10,
  // 同じ文が続くこと自体はある（「さよなら」を 2 人が言う等）。3 回までは許す。
  maxConsecutive: 4,
};

/** 日本語の文字（かな・漢字・全角記号）。空白で区切ると語が割れて見える */
const JAPANESE_END = /[\u3000-\u30ff\u3400-\u9fff\uff01-\uff60]$/;
const JAPANESE_START = /^[\u3000-\u30ff\u3400-\u9fff\uff01-\uff60]/;

/**
 * 句読点を付ける文字起こしか
 *
 * 半分以上の行に句読点があれば、句読点の無い切れ目は文の途中と見なせる。
 * 句読点を付けない設定で起こした回は、切れ目が発話の区切りなので空白を残す
 */
export function isPunctuated(segments: TranscriptSegment[]): boolean {
  if (segments.length === 0) return false;
  const withPunctuation = segments.filter((s) => /[。、！？!?]/.test(s.text)).length;
  return withPunctuation * 2 >= segments.length;
}

/** 文の切れ目を示す文字。これで終わっていれば区切りを足さなくてよい */
const SENTENCE_END = /[。．！？!?、，,…」』）)\]]$/;

/**
 * 2 つのセグメントのテキストを連結する
 *
 * 句読点で終わっていれば、日本語は区切り文字を挟まずに繋ぐ。句読点が無い場合は
 * 空白を入れる。文字起こしには句読点が付かない設定もあり、そのまま繋ぐと
 * 別々の発話が一続きの文に見えてしまうため。
 *
 * ただし間が空いていない場合は空白を入れない。Whisper の単語境界は語の途中に
 * 落ちることがあり（「多いかもし」「れないけど」）、そこに空白を入れると語が割れる。
 * 英数字同士だけは例外で、繋ぐと 1 語になってしまうため必ず空白を入れる。
 */
function joinText(
  left: string,
  right: string,
  gapSec: number = Infinity,
  punctuated: boolean = false
): string {
  const a = left.trimEnd();
  const b = right.trimStart();

  if (!a) return b;
  if (!b) return a;

  // 句読点で終わっているなら、そのまま繋いで文の切れ目が読み取れる
  if (SENTENCE_END.test(a)) {
    return `${a}${b}`;
  }

  // 句読点を付ける文字起こしなら、句読点の無い切れ目は文の途中の息継ぎ。
  // 日本語同士に空白を入れると「使いどころないな と思って」「三大美徳であるところの
  // 怠惰」のように語の間が割れて見える（#295 を Scribe で取り直したとき 39 行）
  if (punctuated && JAPANESE_END.test(a) && JAPANESE_START.test(b)) {
    return `${a}${b}`;
  }

  // 英数字同士は繋ぐと 1 語になってしまうので、必ず空白で分ける
  const latinBoundary = /[A-Za-z0-9]$/.test(a) && /^[A-Za-z0-9]/.test(b);

  // 間が無いなら 1 つの語が割れているだけなので、そのまま繋ぐ
  if (!latinBoundary && gapSec <= SPURIOUS_SWITCH_MAX_GAP_SEC) {
    return `${a}${b}`;
  }

  return `${a} ${b}`;
}

/**
 * 2 つのセグメントが同じ話者のものか
 *
 * 話者が分かっていて一致する場合だけ true。統合は「同じ人の続きの発話をまとめる」
 * 処理なので、誰が喋っているか分からないセグメントは対象にしない。
 *
 * 未判定同士を同一扱いにすると、話者分離をしていないエピソードで全セグメントが
 * 繋がってしまう。実際、話者情報の無い回に適用したところ「ありがとうございます
 * あずまです鉄塔です…」のように 2 人の発話が 1 つの塊になった。細切れのまま残る
 * ほうが、誤って混ぜるより読み手を惑わせない。
 */
function isSameSpeaker(a: TranscriptSegment, b: TranscriptSegment): boolean {
  return Boolean(a.speaker) && a.speaker === b.speaker;
}

/** 日本語の文字の後に続く言い直しの印（Scribe の「長い-- 長い時間」「管理を- して」） */
// 後ろは英字でもよい（「ミット-- BANT」）。英数字に挟まれたハイフンは前が英数字なので当たらない
const RESTART_MARK_INNER = /([^\x00-\x7f])\s*-{1,2}\s*(?=\S)/g;
const RESTART_MARK_END = /([^\x00-\x7f])\s*-{1,2}\s*$/;
const RESTART_MARK_START = /^\s*-{1,2}\s*(?=[^\x00-\x7f])/;

/**
 * 言い直し・言いさしの印を日本語の書き方に直す
 *
 * ElevenLabs Scribe は言い直しを「--」、言いさしを「-」で書く。英語の書き方なので、
 * 日本語の文に残ると「じっくり長い-- 長い時間」「動か--動けません」と読みづらい。
 * 文中は読点、行末は「…」にする。英数字に挟まれたハイフン（T-shirt、GPT-4）は触らない
 */
export function normalizeRestartMarks(
  segments: TranscriptSegment[]
): { segments: TranscriptSegment[]; changed: number } {
  let changed = 0;
  const result = segments.map((segment) => {
    const text = segment.text
      .replace(RESTART_MARK_START, "")
      .replace(RESTART_MARK_INNER, (_m, head: string) => (/[、。…，,]/.test(head) ? head : `${head}、`))
      .replace(RESTART_MARK_END, (_m, head: string) => (/[、。…]/.test(head) ? head : `${head}…`));
    if (text === segment.text) return segment;
    changed++;
    return { ...segment, text };
  });
  return { segments: result, changed };
}

/**
 * 同一話者の連続セグメントを統合する
 */
export function mergeSegments(
  segments: TranscriptSegment[],
  options: Partial<MergeSettings> = {}
): TranscriptSegment[] {
  const opts: MergeSettings = { ...DEFAULT_MERGE_OPTIONS, ...options };

  if (!opts.enabled || segments.length === 0) {
    return segments.map((seg) => ({ ...seg }));
  }

  const merged: TranscriptSegment[] = [{ ...segments[0] }];
  const punctuated = isPunctuated(segments);

  for (let i = 1; i < segments.length; i++) {
    const current = segments[i];
    const previous = merged[merged.length - 1];

    const gap = current.start - previous.end;
    const mergedText = joinText(previous.text, current.text, gap, punctuated);
    const mergedDuration = current.end - previous.start;

    const withinGap = opts.maxGapSec === null || gap <= opts.maxGapSec;

    // 上限に達していても、文の途中なら繋ぐ。
    //
    // 上限をそのまま切れ目にすると「だんだん良くなってきて、だ」「いぶ周りに…」
    // のように語の途中で割れる。上限は「このくらいで区切りたい」という目安で
    // あって、語を割ってよいという意味ではない。切るのは句読点のある位置だけ。
    const atSentenceEnd = SENTENCE_END.test(previous.text.trimEnd());
    const withinLimits =
      mergedDuration <= opts.maxDurationSec && mergedText.length <= opts.maxChars;

    const canMerge =
      isSameSpeaker(previous, current) &&
      withinGap &&
      (withinLimits || !atSentenceEnd);

    if (canMerge) {
      previous.end = current.end;
      previous.text = mergedText;
    } else {
      merged.push({ ...current });
    }
  }

  return merged;
}

/**
 * 文字列中の出現箇所をすべて置換し、置換回数も返す
 *
 * 正規表現ではなく単純な文字列一致にしている。辞書を書くのは人であり、
 * 正規表現の書き損じで本文が壊れるほうが、拾えない誤字が残るより害が大きい。
 */
function replaceAll(text: string, from: string, to: string): { text: string; count: number } {
  if (!from) {
    return { text, count: 0 };
  }

  let count = 0;
  let result = "";
  let index = 0;

  for (;;) {
    const found = text.indexOf(from, index);
    if (found === -1) {
      result += text.slice(index);
      break;
    }

    result += text.slice(index, found) + to;
    index = found + from.length;
    count++;
  }

  return { text: result, count };
}

/**
 * 置換を繰り返す上限
 *
 * 規則が連鎖するので 1 周では足りない。一方で「A → B」「B → A」のような
 * 循環があると止まらないため、変化が無くなるか、この回数で打ち切る。
 */
const CORRECTION_MAX_PASSES = 3;

/**
 * 辞書による誤字修正を適用する
 */
export function applyCorrections(
  segments: TranscriptSegment[],
  corrections: CorrectionRule[]
): CorrectionResult {
  // 長い規則から先に当てる。短い規則が先に当たると、それを含む長い規則が
  // 二度と一致しなくなる。「バント → 番頭」が「バントウ」に当たって
  // 「番頭ウ」になり、「バントウ → 番頭」が効かなくなっていた。
  const active = corrections
    .filter((rule) => rule.enabled && rule.from)
    .sort((a, b) => b.from.length - a.from.length);

  if (active.length === 0) {
    return { segments: segments.map((seg) => ({ ...seg })), applied: [] };
  }

  const counts = new Map<CorrectionRule, number>();

  const replaced = segments.map((segment) => {
    let text = segment.text;

    // 変化がなくなるまで繰り返す。規則は連鎖することがある。
    //
    // 「テンプ → 天賦」と「…私の天賦のさえだったかも… → …天賦の才…」が
    // 並んでいると、長い規則を先に当てても本文はまだ「テンプ」なので
    // 一致しない。そのあと「テンプ → 天賦」が当たり、長いほうは二度と
    // 見られない。#281 で校正が見つけた修正が丸ごと効いていなかった。
    for (let pass = 0; pass < CORRECTION_MAX_PASSES; pass++) {
      const before = text;

      for (const rule of active) {
        const result = replaceAll(text, rule.from, rule.to);
        if (result.count > 0) {
          text = result.text;
          counts.set(rule, (counts.get(rule) ?? 0) + result.count);
        }
      }

      if (text === before) break;
    }

    return { ...segment, text };
  });

  const applied: AppliedCorrection[] = active
    .filter((rule) => counts.has(rule))
    .map((rule) => ({
      from: rule.from,
      to: rule.to,
      count: counts.get(rule) ?? 0,
    }));

  return { segments: replaced, applied };
}

/** from の前後から控えておく文字数 */
const ANCHOR_CONTEXT_CHARS = 8;

/**
 * 場所つきの修正を探すとき、行の時刻のずれをどこまで許すか（秒）
 *
 * 設定を変えると統合の境界が動き、取り直すと Whisper の時刻が少しずれる。
 * 前後の文字まで一致しないと当てないので、広めに取っても別の箇所には当たらない。
 */
const ANCHOR_TIME_TOLERANCE_SEC = 2;

export interface EpisodeCorrectionResult {
  segments: TranscriptSegment[];
  /** 場所つきに直した規則。古い形は変換済みなので、meta にはこれを書き戻す */
  rules: EpisodeCorrectionRule[];
  /** 当たった数 */
  applied: number;
  /** 本文が合わず当たらなかった規則 */
  unmatched: EpisodeCorrectionRule[];
}

/** 登録に届いた修正。at があればその時刻の行だけ、無ければいまの本文で当たる全箇所 */
export interface IncomingCorrection {
  from: string;
  to: string;
  note?: string;
  source?: CorrectionSource;
  at?: { start: number; end: number };
}

function overlapsInTime(
  segment: TranscriptSegment,
  range: { start: number; end: number }
): boolean {
  return (
    segment.end >= range.start - ANCHOR_TIME_TOLERANCE_SEC &&
    segment.start <= range.end + ANCHOR_TIME_TOLERANCE_SEC
  );
}

/**
 * 指定された時刻にいちばん長く重なる行
 *
 * 登録のときは、時刻のずれの余裕（ANCHOR_TIME_TOLERANCE_SEC）を使わない。送り手は
 * いまの本文の行の時刻をそのまま送ってくるので、ずれは無い。余裕を持たせると、時刻が
 * 隣り合う行にも当たる。#281 で「リアクションで悲劇か悲劇か」の行を直す修正が、直前の
 * 行の正しい「悲劇になっちゃう」まで「喜劇」に変えた。
 */
export function bestOverlapping(
  segments: TranscriptSegment[],
  range: { start: number; end: number }
): TranscriptSegment | null {
  let best: TranscriptSegment | null = null;
  let bestOverlap = 0;

  for (const segment of segments) {
    const overlap = Math.min(segment.end, range.end) - Math.max(segment.start, range.start);
    if (overlap > bestOverlap) {
      best = segment;
      bestOverlap = overlap;
    }
  }

  return best;
}

function anchorAt(segment: TranscriptSegment, index: number, length: number): CorrectionAnchor {
  return {
    start: segment.start,
    end: segment.end,
    before: segment.text.slice(Math.max(0, index - ANCHOR_CONTEXT_CHARS), index),
    after: segment.text.slice(index + length, index + length + ANCHOR_CONTEXT_CHARS),
  };
}

function replaceAt(text: string, index: number, from: string, to: string): string {
  return text.slice(0, index) + to + text.slice(index + from.length);
}

/**
 * 行の中で実際に変わった範囲を取り出す
 *
 * 両端の共通部分を除いた真ん中。1 行に離れた直しが 2 つあると間も含むが、
 * その行のその形にしか当たらなくなるだけで、結果は変わらない。
 */
function changedSpan(
  before: string,
  after: string
): { index: number; from: string; to: string } | null {
  if (before === after) {
    return null;
  }

  const max = Math.min(before.length, after.length);

  let head = 0;
  while (head < max && before[head] === after[head]) head++;

  let tail = 0;
  while (
    tail < max - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  ) {
    tail++;
  }

  // 挿入だけ・削除だけの直しは from か to が空になる。空の from は場所が定まらず、
  // 空の to は登録の検査を通らないので、隣の文字を含める
  while (
    (before.length - tail - head === 0 || after.length - tail - head === 0) &&
    (head > 0 || tail > 0)
  ) {
    if (head > 0) head--;
    else tail--;
  }

  // サロゲートペアの途中で切らない
  const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
  if (head > 0 && isHigh(before.charCodeAt(head - 1))) head--;
  if (tail > 0 && isHigh(before.charCodeAt(before.length - tail - 1))) tail--;

  const from = before.slice(head, before.length - tail);
  const to = after.slice(head, after.length - tail);

  return from && to ? { index: head, from, to } : null;
}

/**
 * 行の直しを、行の中でちょうど 1 箇所に決まる形にする
 *
 * 変わった範囲から始めて、行の中で 1 回しか現れない形になるまで前後の文字を含める。
 * 「悲劇か悲劇か」→「喜劇か悲劇か」を `悲劇 → 喜劇` にすると、行の中の両方が変わって
 * 「喜劇か喜劇か」になる（#281 で実際に起きた）。行まるごとにもしない。整形が変わって
 * 行の区切りが動くと、行まるごとの修正はどの行にも一致しなくなる。
 */
export function pinnedSpan(
  before: string,
  after: string
): { from: string; to: string } | null {
  const span = changedSpan(before, after);
  if (!span) return null;

  let head = span.index;
  let tail = before.length - (span.index + span.from.length);

  for (;;) {
    const from = before.slice(head, before.length - tail);
    if (before.split(from).length - 1 === 1 || (head === 0 && tail === 0)) {
      return { from, to: after.slice(head, after.length - tail) };
    }

    if (head > 0) head--;
    if (tail > 0) tail--;
  }
}

/**
 * 古い形（回全体に当たる）の規則を、いま実際に変えている箇所への修正に書き直す
 *
 * 古い規則を当てた結果をそのまま写すので、本文は 1 文字も変わらない。変わるのは
 * これから先で、取り直しで本文が変わった箇所には当たらなくなり、別の取り直しで
 * 入った逆向きの規則と打ち消し合うこともなくなる。
 */
export function anchorLegacyCorrections(
  segments: TranscriptSegment[],
  legacy: EpisodeCorrectionRule[]
): EpisodeCorrectionRule[] {
  if (legacy.length === 0) {
    return [];
  }

  const { segments: replaced } = applyCorrections(segments, legacy);
  const anchored: EpisodeCorrectionRule[] = [];

  segments.forEach((segment, i) => {
    const span = changedSpan(segment.text, replaced[i].text);
    if (!span) return;

    // 理由は、この行に当たった規則のものを引き継ぐ。連鎖の 2 段目（高山 → 高地）は
    // 元の本文に from が無いので、直したあとの本文に to があるかでも探す
    const fired =
      legacy.find((rule) => segment.text.includes(rule.from)) ??
      legacy.find((rule) => replaced[i].text.includes(rule.to));

    anchored.push({
      from: span.from,
      to: span.to,
      enabled: true,
      note: fired?.note,
      source: fired?.source,
      anchor: anchorAt(segment, span.index, span.from.length),
    });
  });

  return anchored;
}

/** 場所つきの修正が当たる行と位置を探す。時刻が近い行から見て、前後の文字まで一致する最初の箇所 */
function findAnchored(
  segments: TranscriptSegment[],
  rule: EpisodeCorrectionRule & { anchor: CorrectionAnchor }
): { segment: number; index: number } | null {
  const { anchor } = rule;
  const needle = anchor.before + rule.from + anchor.after;

  const candidates = segments
    .map((segment, i) => ({ segment, i }))
    .filter(({ segment }) => overlapsInTime(segment, anchor))
    .sort(
      (a, b) =>
        Math.abs(a.segment.start - anchor.start) - Math.abs(b.segment.start - anchor.start)
    );

  for (const { segment, i } of candidates) {
    const found = segment.text.indexOf(needle);
    if (found !== -1) {
      return { segment: i, index: found + anchor.before.length };
    }
  }

  return null;
}

/**
 * この回かぎりの修正を当てる
 *
 * 保存されている順に、それぞれ決まった 1 箇所だけに当てる。順に当てるので、前の修正が
 * 作った本文をさらに直す連鎖（鉱山 → 高山 → 高地）はそのまま動く。前後の文字まで
 * 一致しない修正は当てない。その判断の対象だった本文がもう無いということなので。
 */
export function applyEpisodeCorrections(
  segments: TranscriptSegment[],
  rules: EpisodeCorrectionRule[]
): EpisodeCorrectionResult {
  const working = segments.map((segment) => ({ ...segment }));

  const legacy = rules.filter((rule) => !rule.anchor && rule.enabled && rule.from);
  const ordered = [
    ...anchorLegacyCorrections(working, legacy),
    ...rules.filter((rule) => !legacy.includes(rule)),
  ];

  const unmatched: EpisodeCorrectionRule[] = [];
  let applied = 0;

  for (const rule of ordered) {
    if (!rule.enabled || !rule.anchor) continue;

    const hit = findAnchored(working, { ...rule, anchor: rule.anchor });
    if (!hit) {
      unmatched.push(rule);
      continue;
    }

    const target = working[hit.segment];
    target.text = replaceAt(target.text, hit.index, rule.from, rule.to);
    applied++;
  }

  return { segments: working, rules: ordered, applied, unmatched };
}

/**
 * 届いた修正に場所を付ける
 *
 * `segments` は、既にある修正まで当てた**いまの本文**。校正はこの本文を読んで直しを
 * 挙げてくるので、from はここから探す。
 *
 * at のある修正は、その時刻にいちばん長く重なる 1 行の中だけで探す（行の中に複数あれば
 * 全部）。at の無い修正は、いまの本文で当たる全箇所に展開する。「経電数 → ケイデンス」を
 * 1 行で見つければ同じ回の 10 箇所が直る、という利点は残しつつ、次の取り直しの
 * 本文には持ち越さない。
 *
 * 長い修正から当て、変化がなくなるまで繰り返すのは applyCorrections と同じ理由。
 */
export function anchorIncomingCorrections(
  segments: TranscriptSegment[],
  incoming: IncomingCorrection[]
): { segments: TranscriptSegment[]; rules: EpisodeCorrectionRule[]; unmatched: IncomingCorrection[] } {
  const working = segments.map((segment) => ({ ...segment }));
  const sorted = [...incoming].sort((a, b) => b.from.length - a.from.length);

  const rules: EpisodeCorrectionRule[] = [];
  const matched = new Set<IncomingCorrection>();

  for (let pass = 0; pass < CORRECTION_MAX_PASSES; pass++) {
    const before = rules.length;

    for (const correction of sorted) {
      // to が from を含む修正は、自分の直した結果にもう一度当たる
      if (pass > 0 && correction.to.includes(correction.from)) continue;

      const only = correction.at ? bestOverlapping(working, correction.at) : null;
      if (correction.at && !only) continue;

      for (const segment of only ? [only] : working) {

        let index = segment.text.indexOf(correction.from);
        while (index !== -1) {
          rules.push({
            from: correction.from,
            to: correction.to,
            enabled: true,
            note: correction.note,
            source: correction.source,
            anchor: anchorAt(segment, index, correction.from.length),
          });
          matched.add(correction);

          segment.text = replaceAt(segment.text, index, correction.from, correction.to);
          index = segment.text.indexOf(correction.from, index + correction.to.length);
        }
      }
    }

    if (rules.length === before) break;
  }

  return {
    segments: working,
    rules,
    unmatched: sorted.filter((correction) => !matched.has(correction)),
  };
}

/**
 * 文字列の末尾の句読点や記号を落として比較用に整える
 */
function normalizeForMatch(text: string): string {
  return text.trim().replace(/[。、．，!！?？\s]+$/g, "");
}

/**
 * ハルシネーションを取り除く
 *
 * Whisper は無音区間や環境音に対して、学習データにあった語を出力することがある。
 *
 * 当初はセグメント全体が一致する場合だけ落としていたが、それでは足りなかった。
 * 実データでは 883 件のうち 831 件が「ヤンヤン この仕事体験、…」のように
 * **文頭に貼り付いて** おり、全体一致では 1 件も取れていなかった。
 *
 * そこで文頭・文末・単独のいずれでも落とす。ただし文中に埋もれているものは
 * 触らない。本当にその言葉を喋った可能性があり、前後の文を壊す危険があるため。
 */
/** 行頭のラベルとして受け付ける形。空白を含まず、長すぎない */
export function isLeadingLabel(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim() !== "" &&
    value.trim().length <= 8 &&
    !/[\s、。，．,!?！？]/.test(value.trim())
  );
}

/**
 * 行頭の架空の話者ラベルを剥がす
 *
 * Whisper は学習元の字幕の話者名（「深井」「ヤンヤン」）を行頭に書くことがある。
 * 「深井 はいはいはい。」のように、名前・空白・本文の形。名前だけを剥がすと相槌だけの
 * 行になり、あとの相槌の削除が受け持つ。空白が続くものだけを見る。「深井さんが」の
 * ような本文の中の語は触らない
 */
export function stripLeadingLabels(
  segments: TranscriptSegment[],
  labels: string[]
): { segments: TranscriptSegment[]; stripped: number } {
  const known = labels.map((l) => l.trim()).filter((l) => l !== "");
  if (known.length === 0) {
    return { segments: segments.map((s) => ({ ...s })), stripped: 0 };
  }

  let stripped = 0;
  const result: TranscriptSegment[] = [];

  for (const segment of segments) {
    let text = segment.text.trim();
    let hit = false;

    for (let pass = 0; pass < 3; pass++) {
      const before = text;
      for (const label of known) {
        if (text.startsWith(label) && /^[\s\u3000]/.test(text.slice(label.length))) {
          text = text.slice(label.length).replace(/^[\s\u3000]+/, "");
          hit = true;
        }
      }
      if (text === before) break;
    }

    if (hit) stripped += 1;
    if (text === "") continue;
    result.push(hit ? { ...segment, text } : { ...segment });
  }

  return { segments: result, stripped };
}

export function removeHallucinations(
  segments: TranscriptSegment[],
  phrases: string[]
): { segments: TranscriptSegment[]; removed: string[] } {
  const blocked = phrases.map((p) => p.trim()).filter((p) => p !== "");

  if (blocked.length === 0) {
    return { segments: segments.map((s) => ({ ...s })), removed: [] };
  }

  const removed: string[] = [];
  const result: TranscriptSegment[] = [];

  for (const segment of segments) {
    let text = segment.text.trim();
    let hit = false;

    // 文頭・文末から繰り返し剥がす（「ヤンヤン ヤンヤン そうですね」に備える）
    for (let pass = 0; pass < 5; pass++) {
      const before = text;

      for (const phrase of blocked) {
        // 文頭（後続の空白・句読点も一緒に落とす）
        if (text.startsWith(phrase)) {
          text = text.slice(phrase.length).replace(/^[\s、。,.]+/, "");
          hit = true;
        }
        // 文末。残った文の句読点は消さない（「そうですね。」を保つ）
        if (text.endsWith(phrase)) {
          text = text.slice(0, -phrase.length).replace(/[\s]+$/, "");
          hit = true;
        }
      }

      if (text === before) break;
    }

    if (hit) {
      removed.push(segment.text.trim());
    }

    // 剥がした結果が空になったらセグメントごと落とす
    if (text === "") {
      continue;
    }

    result.push({ ...segment, text });
  }

  return { segments: result, removed };
}

/**
 * セグメント内で同じ単位が過剰に繰り返される箇所を畳む
 *
 * 「うんうんうんうん」のような相槌や「ガタガタガタ」のような擬音は正当な発話なので、
 * 実データで確認できた範囲（最多 7 回）を超える回数だけを対象にする。
 */
function collapseInnerRepeats(text: string, maxRepeat: number): string {
  // 1〜12文字の単位が maxRepeat 回以上続く箇所を、maxRepeat 回に切り詰める
  const pattern = new RegExp(`(.{1,12}?)\\1{${maxRepeat - 1},}`, "g");

  return text.replace(pattern, (match, unit: string) =>
    unit.repeat(maxRepeat)
  );
}

/**
 * 繰り返しループを畳む
 *
 * Whisper が同じ言葉を延々と出力し続ける状態への対処。セグメント内の反復と、
 * 同一テキストのセグメントが続く場合の両方を見る。
 */
export function collapseRepetitions(
  segments: TranscriptSegment[],
  options: { maxRepeat: number; maxConsecutive: number }
): { segments: TranscriptSegment[]; collapsed: number } {
  let collapsed = 0;

  // セグメント内の反復
  const inner = segments.map((segment) => {
    const text = collapseInnerRepeats(segment.text, options.maxRepeat);
    if (text !== segment.text) {
      collapsed++;
    }
    return { ...segment, text };
  });

  // 同一テキストのセグメントが続く場合
  const result: TranscriptSegment[] = [];
  let runText: string | null = null;
  let runCount = 0;

  for (const segment of inner) {
    const key = normalizeForMatch(segment.text);

    if (key === runText) {
      runCount++;
      if (runCount > options.maxConsecutive) {
        // 直前のセグメントの終端だけ伸ばして、重複分は捨てる
        result[result.length - 1].end = segment.end;
        collapsed++;
        continue;
      }
    } else {
      runText = key;
      runCount = 1;
    }

    result.push(segment);
  }

  return { segments: result, collapsed };
}

/**
 * ハルシネーションの候補を探す
 *
 * 「毎回同じ場所に同じ語が出る」「1 エピソードに異常な数だけ出る」ものを拾う。
 * 自動では消さず、人が見て判断できるよう候補として返す。
 */
export function findHallucinationCandidates(
  segments: TranscriptSegment[],
  known: string[] = []
): Array<{ text: string; count: number; reason: string }> {
  const knownSet = new Set(known.map(normalizeForMatch));
  const counts = new Map<string, number>();

  for (const segment of segments) {
    const text = normalizeForMatch(segment.text);
    // 短い相槌は正当なので対象外。長すぎる文は偶然の一致がないので対象外。
    if (text.length < 4 || text.length > 40) continue;
    if (knownSet.has(text)) continue;

    counts.set(text, (counts.get(text) ?? 0) + 1);
  }

  const total = segments.length;
  const candidates: Array<{ text: string; count: number; reason: string }> = [];

  for (const [text, count] of counts) {
    // 1 エピソード内で同じ文が何十回も出るのは、喋っているのではなく機械が繰り返している
    if (count >= 20) {
      candidates.push({
        text,
        count,
        reason: `1エピソード内に${count}回出現（全${total}セグメント中）`,
      });
    }
  }

  return candidates.sort((a, b) => b.count - a.count).slice(0, 20);
}

/**
 * 読点の手前が、次の語に直接つながる形か
 *
 * 言いよどみを落としたあと読点を残すかの判断に使う。
 *
 * - 格助詞で終わる（「AIが、」「ことを、」）なら、次の語に直接つながる。
 *   読点は言いよどみを挟むために置かれただけなので、一緒に落とす
 * - 接続助詞で終わる（「言うし、」「〜ので、」）なら、そこが文の切れ目。
 *   読点を落とすと「言うしまあ一重しく」になって読めなくなる
 */
function bindsToNextWord(head: string): boolean {
  // 「ので」「んで」「から」「けど」は切れ目。「で」の判定より先に見る
  if (/(?:ので|んで|から|けど|けれど|のに|たら|れば|よう)$/.test(head)) {
    return false;
  }

  // 接続助詞。「言うし、」「やって、」のように、そこで文が切れている
  if (/(?:[^ま]し|って|んで|いで|えて|けて|せて|べて|めて|れて)$/.test(head)) {
    return false;
  }

  return /[がをにはもでとのへや]$/.test(head);
}

/** 正規表現に埋め込める形にする */
function escapeRegExp(source: string): string {
  return source.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 言いよどみを落とす
 *
 * 音で聞くと自然でも、文字で読むと目に付く。次の 3 つの形だけを対象にする。
 *
 * | 形 | 例 |
 * |---|---|
 * | 読点で挟まれている | 「AIが、その、効率化する」→「AIが効率化する」 |
 * | 行頭にある | 「なんか、そうやって」→「そうやって」 |
 * | 接続詞が重なっている | 「で、で、Asana」→「で、Asana」 |
 *
 * 読点が付いていないものは残す。「なんか変だよね」の「なんか」は意味を持っていて、
 * 消すと文が変わる。判定に文脈が要る場合は LLM の校正が拾う。
 */
export function removeFillers(
  segments: TranscriptSegment[],
  settings: FillerSettings
): { segments: TranscriptSegment[]; removed: number } {
  if (!settings.enabled || settings.words.length === 0) {
    return { segments: segments.map((s) => ({ ...s })), removed: 0 };
  }

  const words = settings.words
    .map((w) => w.trim())
    .filter((w) => w !== "")
    .map(escapeRegExp)
    .sort((a, b) => b.length - a.length)
    .join("|");

  // 文の途中で読点に挟まれたもの。読点ごと落とす。
  // 「AIが、効率化する」より「AIが効率化する」のほうが自然で、元の読点は
  // 言いよどみを挟むために置かれたものでしかない。
  //
  // ただし落としたあとに読点が 1 つも無くなるなら、1 つ残す。
  // 「言うし、なんていうか、まあ一重しく」から両方の読点を取ると
  // 「言うしまあ一重しく」になって切れ目が読めなくなる。
  const enclosed = new RegExp(`(?<=[^、。\\s])、(?:(?:${words})、)+`, "g");

  // 行頭にあるもの。ここは読点ごと落とす
  const leading = new RegExp(`^(?:(?:${words})、)+`, "");

  // 行頭の言いよどみに疑問符が誤って付いたもの。
  // 「えー、で、」が「え?で、」になる。直後が接続詞のときだけ落とす。
  // 「え?本当に?」のような、本物の問いかけを消さないため。
  const misheard = new RegExp(
    `^(?:${MISHEARD_FILLERS.map(escapeRegExp).join("|")})[?？](?=(?:で|そう|だから|でも|それで)、)`,
    ""
  );

  // 行末にあるもの。手前の読点ごと落として、読点は 1 つだけ残す。
  // 読点は次の行に続く印なので消さない
  const trailing = new RegExp(`(?:、|^)(?:(?:${words})、)+$`, "");

  // 「で、で、」のような接続詞の重なり
  const doubled = /^(で|そう|だから|でも)、\1、/;

  let removed = 0;

  const cleaned = segments.map((segment) => {
    const before = segment.text;
    let text = before;

    // 落としたあとに新しく隣り合う形が現れるので、変化が止まるまで通す
    for (let pass = 0; pass < 4; pass++) {
      // 行頭と行末を先に片付ける。文中の処理を先にすると、行頭の
      // 言いよどみに付いた読点まで巻き込んでしまう
      const next = text
        .replace(misheard, "")
        .replace(leading, "")
        .replace(trailing, "、")
        // offset は置換中の文字列を基準にするので、text ではなく whole を見る
        .replace(enclosed, (_match, offset: number, whole: string) =>
          bindsToNextWord(whole.slice(0, offset)) ? "" : "、"
        )
        .replace(doubled, "$1、");

      if (next === text) break;
      text = next;
    }

    text = text.trim();

    if (text !== before) {
      removed += 1;
    }

    // 落とした結果が中身を失うなら、元のまま残す
    const empty = text.replace(/[、。．，,\s]/g, "") === "";
    return { ...segment, text: empty ? before : text };
  });

  return { segments: cleaned, removed };
}

/**
 * 文の途中に埋まった相槌を落とす
 *
 * 相槌が独立した行になっていれば `dropStandaloneBackchannels` が落とすが、
 * 話者判定が揺れると相手の相槌が長い発話の中に取り込まれる。
 *
 *     だからね、絶対忘れちゃうんですよ。うん。っていうことが私のずっと悩みでして。
 *
 * この「うん。」は鉄塔の相槌で、あずまの発言ではない。行全体としては相槌でないので
 * 従来の判定では見えなかった。
 *
 * **句点に挟まれたもの**だけを対象にする。「うん、そうだね」のように読点で
 * 続くものは文の一部で、消すと意味が変わる。
 */
export function removeEmbeddedBackchannels(
  segments: TranscriptSegment[],
  settings: BackchannelSettings
): { segments: TranscriptSegment[]; removed: number } {
  if (!settings.dropStandalone || settings.standalonePhrases.length === 0) {
    return { segments: segments.map((s) => ({ ...s })), removed: 0 };
  }

  const phrases = settings.standalonePhrases
    .map((p) => p.trim())
    .filter((p) => p !== "")
    .map(escapeRegExp)
    .sort((a, b) => b.length - a.length)
    .join("|");

  // 句点のあとに来て、句点で終わるもの。行頭のものは残す
  // （行頭は「その行が相槌で始まる」だけで、次に本文が続くとは限らない）
  const embedded = new RegExp(`(?<=[。．！？!?])(?:(?:${phrases})[。．]\\s*)+`, "g");

  let removed = 0;

  const cleaned = segments.map((segment) => {
    const before = segment.text;
    const text = before.replace(embedded, "").trim();

    if (text === before) {
      return { ...segment };
    }

    // 全部消えるなら元のまま残す。行全体が相槌なら別の処理が落とす
    if (text === "") {
      return { ...segment };
    }

    removed += 1;
    return { ...segment, text };
  });

  return { segments: cleaned, removed };
}

/**
 * 相槌だけで構成されるセグメントを落とす
 *
 * 「はい。」「なるほど。」のように、それだけで1つのセグメントになっているものを消す。
 * 実際に発話されていても、文字で読むと相槌が並ぶだけで読みにくい。
 *
 * 消さないものが2つある。
 *
 * - 読点で終わるもの（「なんか、」「でも、」）。相槌ではなく**次の発話の一部**が
 *   切れているだけで、消すと文が壊れる。実データでは 14 文字以下のセグメント
 *   5312 件のうち 2252 件が読点終わりだった
 * - 直前が疑問文のもの。「汚い手?」→「はい。」の「はい」は相槌ではなく**返事**で、
 *   消すと問いが宙に浮く
 */
export function dropStandaloneBackchannels(
  segments: TranscriptSegment[],
  settings: BackchannelSettings
): { segments: TranscriptSegment[]; dropped: string[] } {
  if (!settings.dropStandalone || settings.standalonePhrases.length === 0) {
    return { segments: segments.map((s) => ({ ...s })), dropped: [] };
  }

  const phrases = new Set(settings.standalonePhrases.map((p) => p.trim()));
  const dropped: string[] = [];

  // 相槌の語の繰り返しだけで出来た行も落とす。
  //
  // 「ふんふんふん。」を消すのに、語形を1つずつ登録していくときりがない。
  // 対象の語の並びだけで出来ているかを見れば、繰り返しの回数によらず拾える。
  const units = settings.units
    .map((u) => u.trim())
    .filter((u) => u !== "")
    .map(escapeRegExp)
    .sort((a, b) => b.length - a.length);
  const alternation = units.join("|");
  const repeated = units.length > 0 ? new RegExp(`^(?:${alternation})+$`) : null;

  // 同じ語を 2 回以上繰り返したもの。返事ではなく相槌の勢い
  const emphatic =
    units.length > 0
      ? new RegExp(`^(?:${alternation})(?:${alternation})+$`)
      : null;

  // 相槌の語だけを数える。「はい、はい、はい、」が 3 語以上の連なりかを見る
  const unitPattern = units.length > 0 ? new RegExp(alternation, "g") : null;

  const kept: TranscriptSegment[] = [];

  for (const segment of segments) {
    const text = segment.text.trim();

    // 読点で終わるものは次に続く断片なので触らない。
    //
    // ただし「はい、はい、はい、」のように相槌の語が 3 つ以上並ぶだけの行は、次の
    // 発話の断片ではなく相槌の勢い（同じ人が続けていれば文字起こし側が繋いでいる）。
    // 読点で終わるというだけで残ると、監査に「同じ字が並ぶだけの行」として残る。
    // 「そうそう、」（2 語）は「そうそう、それで…」の頭のことがあるので触らない
    if (/[、，,]$/.test(text)) {
      const compactAll = text.replace(/[、，,っッー\s。．！？!?]/g, "");
      const burst =
        compactAll.length >= 2 &&
        (repeated?.test(compactAll) ?? false) &&
        (compactAll.match(unitPattern!) ?? []).length >= 3;
      if (!burst) {
        kept.push(segment);
        continue;
      }
    }

    // 句点・感嘆符などを外した中身が相槌そのものか
    const core = text.replace(/[。．！？!?\s]+$/g, "");

    // 区切りを詰めてから判定する。「はい、はい、はい。」「はっはっはっ。」は
    // 読点や促音を挟むだけで、相槌や笑い声であることに変わりはない
    const compact = core.replace(/[、，,っッー\s]/g, "");

    const isBackchannel =
      core !== "" &&
      (phrases.has(core) ||
        (repeated?.test(core) ?? false) ||
        (compact.length >= 2 && (repeated?.test(compact) ?? false)));

    if (!isBackchannel) {
      kept.push(segment);
      continue;
    }

    // 直前が疑問文なら、これは相槌ではなく**返事**。消すと問いが宙に浮く。
    //
    // ただし同じ語を繰り返しただけのもの（「そうそうそう」）は除く。返事としては
    // 1 回で足り、繰り返しは相槌の勢いでしかない。
    const prev = kept[kept.length - 1];
    const isEmphatic =
      (emphatic?.test(core) ?? false) || (emphatic?.test(compact) ?? false);

    if (prev && /[？?]\s*$/.test(prev.text.trim()) && !isEmphatic) {
      kept.push(segment);
      continue;
    }

    dropped.push(text);
  }

  return { segments: kept.map((s) => ({ ...s })), dropped };
}

/**
 * 相槌の繰り返し回数を抑える
 *
 * 実際にそう喋っていても、文字で読むとくどい。読みやすさのために回数を揃える。
 * 対象は相槌として使われる語に限る。擬音（「ガタガタガタ」など）は意味が変わるので
 * 触らない。
 */
export function normalizeBackchannels(
  segments: TranscriptSegment[],
  settings: BackchannelSettings
): { segments: TranscriptSegment[]; normalized: number } {
  if (!settings.enabled || settings.units.length === 0) {
    return { segments: segments.map((s) => ({ ...s })), normalized: 0 };
  }

  // 長い単位から先に見ないと、「なるほど」が別の単位に割れてしまう
  const units = [...settings.units].sort((a, b) => b.length - a.length);
  const escaped = units.map((u) => u.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = new RegExp(`(${escaped.join("|")})\\1{${settings.maxRepeat},}`, "g");

  let normalized = 0;

  const result = segments.map((segment) => {
    const text = segment.text.replace(pattern, (_match, unit: string) => {
      normalized++;
      return unit.repeat(settings.maxRepeat);
    });
    return { ...segment, text };
  });

  return { segments: result, normalized };
}

/**
 * 整形パイプラインを適用する
 *
 * 統合してから置換する。セグメントをまたいで分断されていた誤字も、
 * 統合後なら 1 つの文字列として拾える。
 */
export function refine(
  data: TranscriptData,
  options: RefineOptions = {}
): TranscriptData {
  return refineDetailed(data, options).data;
}

/**
 * 整形して、この回かぎりの修正がどう当たったかも返す
 *
 * `episode.segments` は、この回かぎりの修正まで当てた本文（相槌だけの行を最後に
 * 落とす前）。新しく届いた修正は、この本文から from を探して場所を決める。
 */
export function refineDetailed(
  data: TranscriptData,
  options: RefineOptions = {}
): { data: TranscriptData; episode: EpisodeCorrectionResult } {
  const hallucination = {
    ...DEFAULT_HALLUCINATION_SETTINGS,
    ...options.hallucination,
  };

  // ノイズを先に落とす。統合してからでは、まとまった文の一部になって取り除けない
  const { segments: unmarked } = normalizeRestartMarks(data.segments);
  const { segments: unlabeled } = stripLeadingLabels(
    unmarked,
    hallucination.leadingLabels ?? []
  );
  const { segments: cleaned } = removeHallucinations(unlabeled, hallucination.phrases);
  const { segments: collapsed } = collapseRepetitions(cleaned, hallucination);

  const backchannel = {
    ...DEFAULT_BACKCHANNEL_SETTINGS,
    ...options.backchannel,
  };

  // 回数を抑えてから、相槌だけのセグメントを落とす。順序が逆だと
  // 「うんうんうんうんうん」が対象語に一致せず残ってしまう
  // 言いよどみを先に落とす。「なんか、」が消えると相槌だけの行になることがある
  const { segments: deflated } = removeFillers(collapsed, {
    ...DEFAULT_FILLER_SETTINGS,
    ...options.filler,
  });

  const { segments: tidied } = normalizeBackchannels(deflated, backchannel);

  // 統合の**前**に落とす。ここは省けない。統合は「同じ話者の隣り合う行を繋ぐ」
  // ので、間に相手の相槌が挟まっていると前後が繋がらない。4 本（#281 #283 #285
  // #286）で測ると、これを省いて最後の 1 回だけにした場合、行が 562→578、
  // 634→775、372→474、452→533 と増えた（繋がるはずの行が分かれたまま残る）
  const { segments: withoutFillers } = dropStandaloneBackchannels(tidied, backchannel);

  // 以前はここで話者の境界を直していた（repairSpeakerBoundaries）。音量判定の
  // ぶれで語の途中に落ちた境界を、塊の中で最も長く喋っている話者に寄せる処理で、
  // 音量だけで話者を決めていた頃には要った。
  //
  // いまは文字起こし側が単語の割れを繋ぎ、怪しい区間は聞き分けてから送ってくる。
  // その生データにこれを当てると、相手の短い発言（「お、ようこそ」「単純に愛を
  // そこに」）を長い側に吸わせるだけになる。#281 の正解データで測ると、話者の
  // 一致（重なり許容）が 97.4% から 92.2% に落ち、本文は変わらなかった。外した。
  const merged = mergeSegments(withoutFillers, options.merge);

  // 統合してから、文の途中に埋まった相槌を落とす。話者判定が揺れると
  // 相手の相槌が長い発話の中に取り込まれ、行全体としては相槌でなくなる
  const { segments: cleared } = removeEmbeddedBackchannels(merged, backchannel);

  // ここには以前、相槌だけの行を落とす処理が 2 回あった（統合の直後と、文中の
  // 相槌を落とした直後）。「そう」＋「そうそう」が繋がって「そうそうそう」に
  // なる、「はい、はい。なるほど。」から「なるほど。」が消えて相槌だけになる、
  // という理由で置いていたが、**どちらも最後の 1 回で落ちる**。
  //
  // この先に来るのは removeEmbeddedBackchannels と applyCorrections で、
  // どちらも行ごとの処理。行が残っているかどうかが結果を変えない。4 本で測って
  // 1 文字も変わらなかったので外した。行をまたぐ処理（統合）の前と、読者が見る
  // 最終形の 2 回だけにする
  // 番組全体の辞書を当ててから、この回かぎりの修正を当てる。
  // 全体の辞書に入れると誤爆するものを、ここで拾う。辞書はどこにでも当たるが、
  // この回かぎりの修正は決まった 1 箇所にだけ当たる
  const { segments: corrected } = applyCorrections(cleared, options.corrections ?? []);
  const episode = applyEpisodeCorrections(corrected, options.episodeCorrections ?? []);
  const replaced = episode.segments;
  // 読者が見る最終形で落とす。ここまでの各段が新しく「相槌だけの行」を生む。
  // 置換で行頭の幻覚（「深井 はいはいはい。」の「深井 」）が剥がれると残るのが
  // 相槌だけになり、#286 ではこれが「はいはいはい。」として公開まで通った
  const { segments } = dropStandaloneBackchannels(replaced, backchannel);

  return {
    data: { ...data, segments },
    episode,
  };
}

/**
 * 整形設定の既定値
 */
export const DEFAULT_REFINE_SETTINGS: TranscriptRefineSettings = {
  speakerDefaults: [],
  merge: DEFAULT_MERGE_OPTIONS,
  corrections: [],
  // 既定では同時発話を検出しない。会話中の相槌のかぶりまで拾うと誤検出が多すぎるため
  simultaneousUntilSec: null,
  hallucination: DEFAULT_HALLUCINATION_SETTINGS,
  backchannel: DEFAULT_BACKCHANNEL_SETTINGS,
};

function toFiniteNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * 話者割り当ての配列を正規化する
 *
 * label は空文字を null（非発話トラック）として扱う。管理画面のテキスト入力を
 * 空にしたときに「BGM なので判定から外す」を表現できるようにするため。
 */
export function sanitizeSpeakerTracks(input: unknown): SpeakerTrackAssignment[] {
  if (!Array.isArray(input)) {
    return [];
  }

  const seen = new Set<number>();
  const result: SpeakerTrackAssignment[] = [];

  for (const item of input) {
    if (typeof item !== "object" || item === null) continue;

    const entry = item as Record<string, unknown>;
    const track = entry.track;

    if (typeof track !== "number" || !Number.isInteger(track) || track < 1) continue;
    if (seen.has(track)) continue;

    seen.add(track);

    const rawLabel = entry.label;
    const label =
      typeof rawLabel === "string" && rawLabel.trim() !== "" ? rawLabel.trim() : null;

    result.push({ track, label });
  }

  return result.sort((a, b) => a.track - b.track);
}

function sanitizeCorrections(input: unknown): CorrectionRule[] {
  if (!Array.isArray(input)) {
    return [];
  }

  const result: CorrectionRule[] = [];

  for (const item of input) {
    if (typeof item !== "object" || item === null) continue;

    const entry = item as Record<string, unknown>;
    const from = typeof entry.from === "string" ? entry.from : "";
    const to = typeof entry.to === "string" ? entry.to : "";

    if (from === "") continue;

    const rule: CorrectionRule = {
      from,
      to,
      enabled: entry.enabled !== false,
    };

    if (typeof entry.note === "string" && entry.note.trim() !== "") {
      rule.note = entry.note.trim();
    }

    result.push(rule);
  }

  return result;
}

function sanitizeMerge(input: unknown): MergeSettings {
  if (typeof input !== "object" || input === null) {
    return { ...DEFAULT_MERGE_OPTIONS };
  }

  const entry = input as Record<string, unknown>;
  const rawGap = entry.maxGapSec;

  return {
    enabled: entry.enabled !== false,
    // null は「間の長さを条件にしない」という意味なので、既定値で埋めずに保つ
    maxGapSec:
      rawGap === null
        ? null
        : typeof rawGap === "number" && Number.isFinite(rawGap)
          ? rawGap
          : DEFAULT_MERGE_OPTIONS.maxGapSec,
    maxDurationSec: toFiniteNumber(
      entry.maxDurationSec,
      DEFAULT_MERGE_OPTIONS.maxDurationSec
    ),
    maxChars: toFiniteNumber(entry.maxChars, DEFAULT_MERGE_OPTIONS.maxChars),
  };
}

function sanitizeHallucination(input: unknown): HallucinationSettings {
  if (typeof input !== "object" || input === null) {
    return { ...DEFAULT_HALLUCINATION_SETTINGS };
  }

  const entry = input as Record<string, unknown>;
  const rawPhrases = entry.phrases;

  const rawLabels = entry.leadingLabels;

  return {
    phrases: Array.isArray(rawPhrases)
      ? rawPhrases
          .filter((p): p is string => typeof p === "string" && p.trim() !== "")
          .map((p) => p.trim())
      : DEFAULT_HALLUCINATION_SETTINGS.phrases,
    // 既定のラベル（深井・ヤンヤン）は常に残す。保存された設定が既定より古くても効くように
    leadingLabels: [
      ...new Set([
        ...DEFAULT_HALLUCINATION_SETTINGS.leadingLabels,
        ...(Array.isArray(rawLabels) ? rawLabels.filter(isLeadingLabel).map((l) => l.trim()) : []),
      ]),
    ],
    // 低すぎる値は正常な相槌や擬音を壊すので下限を設ける
    maxRepeat: Math.max(
      8,
      toFiniteNumber(entry.maxRepeat, DEFAULT_HALLUCINATION_SETTINGS.maxRepeat)
    ),
    maxConsecutive: Math.max(
      3,
      toFiniteNumber(entry.maxConsecutive, DEFAULT_HALLUCINATION_SETTINGS.maxConsecutive)
    ),
  };
}

/** 文字列の配列が同じ中身か */
function sameStrings(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

/**
 * 語の一覧を正規化する。既定と同じなら保存しない
 *
 * 管理画面は設定を取得してそのまま送り返すので、そのときの既定値が保存に焼き付く。
 * すると**コード側の既定を更新しても効かなくなる**。実際に相槌の語を増やしても、
 * 保存された古い一覧が使われ続けた。既定と同じものは持たせない。
 */
function sanitizeWordList(
  input: unknown,
  defaults: string[]
): string[] | undefined {
  if (!Array.isArray(input)) {
    return undefined;
  }

  const words = input
    .filter((w): w is string => typeof w === "string" && w.trim() !== "")
    .map((w) => w.trim());

  return sameStrings(words, defaults) ? undefined : words;
}

function sanitizeBackchannel(input: unknown): Partial<BackchannelSettings> {
  if (typeof input !== "object" || input === null) {
    return {};
  }

  const entry = input as Record<string, unknown>;

  const settings: Partial<BackchannelSettings> = {
    enabled: entry.enabled !== false,
    // 1 回に潰すと不自然なので下限を 2 にする
    maxRepeat: Math.max(
      2,
      toFiniteNumber(entry.maxRepeat, DEFAULT_BACKCHANNEL_SETTINGS.maxRepeat)
    ),
    dropStandalone: entry.dropStandalone !== false,
  };

  const units = sanitizeWordList(entry.units, DEFAULT_BACKCHANNEL_SETTINGS.units);
  if (units) {
    settings.units = units;
  }

  const phrases = sanitizeWordList(
    entry.standalonePhrases,
    DEFAULT_BACKCHANNEL_SETTINGS.standalonePhrases
  );
  if (phrases) {
    settings.standalonePhrases = phrases;
  }

  return settings;
}

/**
 * 管理画面から届いた整形設定を、保存できる形に正規化する
 */
/**
 * 保存されている設定を整形のオプションに変換する
 *
 * 呼び出し側で項目を書き写していると、設定を足したときに写し忘れた経路だけ
 * 既定値で動く。実際に backchannel を足したときこれが起きたので関数にまとめた。
 */
/**
 * 保存された設定を、管理画面に見せる形にする
 *
 * 保存には既定と違う項目しか入っていない。画面で編集できるよう、既定を補って返す。
 */
export function withDefaults(
  settings: TranscriptRefineSettings | undefined | null
): TranscriptRefineSettings {
  const base = settings ?? DEFAULT_REFINE_SETTINGS;

  return {
    ...base,
    backchannel: { ...DEFAULT_BACKCHANNEL_SETTINGS, ...base.backchannel },
    hallucination: { ...DEFAULT_HALLUCINATION_SETTINGS, ...base.hallucination },
  };
}

export function toRefineOptions(
  settings: TranscriptRefineSettings | undefined | null,
  meta?: EpisodeMeta | null
): RefineOptions {
  return {
    merge: settings?.merge,
    corrections: settings?.corrections,
    hallucination: settings?.hallucination,
    backchannel: settings?.backchannel,
    episodeCorrections: meta?.transcriptCorrections ?? undefined,
  };
}

export function sanitizeRefineSettings(
  input: unknown
): TranscriptRefineSettings {
  if (typeof input !== "object" || input === null) {
    return { ...DEFAULT_REFINE_SETTINGS };
  }

  const entry = input as Record<string, unknown>;

  const rawUntil = entry.simultaneousUntilSec;

  return {
    speakerDefaults: sanitizeSpeakerTracks(entry.speakerDefaults),
    merge: sanitizeMerge(entry.merge),
    corrections: sanitizeCorrections(entry.corrections),
    // 0 以下は「検出しない」と同じ意味なので null に寄せる
    simultaneousUntilSec:
      typeof rawUntil === "number" && Number.isFinite(rawUntil) && rawUntil > 0
        ? rawUntil
        : null,
    hallucination: sanitizeHallucination(entry.hallucination),
    backchannel: sanitizeBackchannel(entry.backchannel),
    proposals: sanitizeProposals(entry.proposals),
    speakerIcons: sanitizeSpeakerIcons(entry.speakerIcons),
  };
}

/**
 * 話者のアイコンを正規化する
 *
 * 名前と URL の両方が要る。片方だけでは表示できない。
 */
export function sanitizeSpeakerIcons(input: unknown): SpeakerIcon[] {
  if (!Array.isArray(input)) {
    return [];
  }

  const seen = new Set<string>();

  return input
    .filter((entry): entry is Record<string, unknown> =>
      typeof entry === "object" && entry !== null
    )
    .map((entry) => ({
      name: typeof entry.name === "string" ? entry.name.trim() : "",
      url: typeof entry.url === "string" ? entry.url.trim() : "",
    }))
    .filter((icon) => {
      if (!icon.name || !icon.url || seen.has(icon.name)) {
        return false;
      }
      seen.add(icon.name);
      return true;
    });
}

/**
 * 校正からの提案を正規化する
 *
 * 落とすと、設定を保存するたびに提案が消える。管理画面は設定を取得して
 * そのまま送り返すので、承認の画面を開いただけで一覧が空になってしまう。
 */
function sanitizeProposals(input: unknown): CorrectionProposal[] {
  if (!Array.isArray(input)) {
    return [];
  }

  return input
    .filter((entry): entry is Record<string, unknown> =>
      typeof entry === "object" && entry !== null
    )
    .filter(
      (entry) =>
        typeof entry.from === "string" &&
        typeof entry.to === "string" &&
        entry.from.trim() !== "" &&
        entry.to.trim() !== ""
    )
    .map((entry) => ({
      from: String(entry.from).trim(),
      to: String(entry.to).trim(),
      note: typeof entry.note === "string" ? entry.note : undefined,
      episodeId: typeof entry.episodeId === "string" ? entry.episodeId : "",
      occurrences:
        typeof entry.occurrences === "number" && Number.isFinite(entry.occurrences)
          ? entry.occurrences
          : 0,
      proposedAt:
        typeof entry.proposedAt === "string"
          ? entry.proposedAt
          : new Date().toISOString(),
    }));
}

/**
 * エピソードに適用する話者割り当てを決める
 *
 * エピソード固有の設定があればそれを使い、無ければ番組の既定値にする。
 * ゲスト回でトラック構成が変わる場合にエピソード側で上書きできるようにするため。
 */
export function resolveSpeakerTracks(
  episodeTracks: SpeakerTrackAssignment[] | null | undefined,
  settings: TranscriptRefineSettings | undefined
): SpeakerTrackAssignment[] {
  if (episodeTracks && episodeTracks.length > 0) {
    return episodeTracks;
  }
  return settings?.speakerDefaults ?? [];
}

/**
 * R2 上の文字起こしファイルのキー
 */
export function transcriptKeys(storageKey: string) {
  return {
    /**
     * 文字起こしマシンが送ってきたもの（整形をやり直す入力）
     *
     * 「生」と名乗っているが、Whisper のあとトラック補完・穴埋め・句読点・
     * 話者分離・聞き分け・読み物として整える、まで通っている
     */
    raw: `episodes/${storageKey}/transcript.raw.json`,
    /**
     * Whisper の直出力（何も足していないもの）
     *
     * 話者分離も句読点も当てる前。認識の精度が上がったとき、あるいは工程の
     * どれかを別のやり方に替えたときに、**音声からやり直さずにここから作り直す**
     * ために残す。セグメントの統計（自信・無音らしさ・繰り返しの多さ）も入る
     */
    whisper: `episodes/${storageKey}/transcript.whisper.json`,
    /** 整形済み JSON */
    json: `episodes/${storageKey}/transcript.json`,
    /** 整形済み VTT（公開サイトが読む） */
    vtt: `episodes/${storageKey}/transcript.vtt`,
    /**
     * 人が直した正解（教師データ）
     *
     * 話者分離と整形を評価するための答え合わせ用。公開には使わない。
     * 推測でロジックを積み上げるのをやめ、正解との差で測るために置く。
     */
    truth: `episodes/${storageKey}/transcript.truth.json`,
    /**
     * トラックごとの音量（波形）
     *
     * 話者判定はこの数字を見て決めている。間違っているところを人が直すときも
     * 同じものが見えているのが早い。0.05 秒刻み・0〜255 に丸めて base64。
     */
    levels: `episodes/${storageKey}/levels.json`,
    /**
     * その回の用語集
     *
     * 校正の前に文字起こしを通して読んで集めた、この回に出てくる固有名詞。
     * 校正に渡すために作るものだが、番組の用語辞典の材料にもなるので残す。
     * 綴りは Web で確かめたものだけが入っている。
     */
    glossary: `episodes/${storageKey}/glossary.json`,
    /**
     * 確認カード
     *
     * 機械が決められなかった箇所と、人が音声を聞いて決めた結果。人の確認は取り直しを
     * またいで残す（修正規則は本文が変われば失効するが、こちらは消さない）
     */
    reviewCards: `episodes/${storageKey}/review-cards.json`,
  };
}

/**
 * 整形の入力になる生データを取得する
 *
 * 話者分離の導入前に作られたエピソードは、整形前のデータが transcript.json に
 * 入っている。その場合は一度だけ raw として複製し、以後の入力をそちらに寄せる。
 * こうしないと、整形済みの transcript.json を入力に再処理してしまい、
 * 統合や置換が二重にかかる。
 */
export async function getRawTranscript(
  env: Env,
  storageKey: string
): Promise<TranscriptData | null> {
  const keys = transcriptKeys(storageKey);

  const raw = await env.R2_BUCKET.get(keys.raw);
  if (raw) {
    return JSON.parse(await raw.text()) as TranscriptData;
  }

  const legacy = await env.R2_BUCKET.get(keys.json);
  if (!legacy) {
    return null;
  }

  const text = await legacy.text();
  await env.R2_BUCKET.put(keys.raw, text, {
    httpMetadata: { contentType: "application/json" },
  });

  return JSON.parse(text) as TranscriptData;
}

/**
 * 生データに整形をかけ、公開用の JSON と VTT を書き出す
 *
 * meta の transcriptUrl / transcriptRawUrl を書き換えるが、保存は呼び出し側で行う。
 */
/**
 * 前に公開していた本文と突き合わせて、何行変わったかを数える
 *
 * 整形は黙って上書きするので、やり直して何が変わったのか（あるいは何も変わって
 * いないのか）が分からなかった。実際に、校正が正しく直したはずの行が逆向きの
 * 置換規則に戻されていたのを、R2 を直接見るまで気づけなかったことがある。
 */
async function countChanges(
  env: Env,
  key: string,
  next: TranscriptSegment[]
): Promise<{ before: number; changed: number } | null> {
  const obj = await env.R2_BUCKET.get(key);
  if (!obj) {
    return null;
  }

  try {
    const previous = (JSON.parse(await obj.text()) as TranscriptData).segments;
    const lines = new Set(previous.map((s) => `${s.speaker ?? ""}\u0000${s.text}`));
    const changed = next.filter(
      (s) => !lines.has(`${s.speaker ?? ""}\u0000${s.text}`)
    ).length;

    return { before: previous.length, changed };
  } catch {
    return null;
  }
}

export async function saveRefined(
  env: Env,
  meta: EpisodeMeta,
  raw: TranscriptData,
  settings: TranscriptRefineSettings | undefined,
  options: {
    /**
     * 生データが新しく届いた（取り直し）
     *
     * この回かぎりの修正は前の本文についての判断なので、新しい本文で前後の文字まで
     * 一致するものだけを残す。古い形（回全体に当たる）の規則は、新しい本文のどこに
     * 当たるべきかが分からないので捨てる。取り直しのあとは校正がもう一度走る。
     */
    newRaw?: boolean;
  } = {}
): Promise<{
  segments: number;
  applied: AppliedCorrection[];
  changed: number | null;
  /** この回かぎりの修正のうち、本文が合わず当たらなかった数 */
  episodeUnmatched: number;
}> {
  const keys = transcriptKeys(meta.storageKey);

  if (options.newRaw && meta.transcriptCorrections) {
    const kept = meta.transcriptCorrections.filter((rule) => rule.anchor);
    const dropped = meta.transcriptCorrections.length - kept.length;
    if (dropped > 0) {
      console.log(`[refine] ${meta.id}: 取り直しのため、古い形の規則 ${dropped} 件を捨てます`);
    }
    meta.transcriptCorrections = kept.length > 0 ? kept : null;
  }

  // パイプライン全体を通す。ここで mergeSegments と applyCorrections だけを
  // 直接呼んでいたため、ハルシネーション除去と相槌の整形が効いていなかった。
  const { data: processed, episode } = refineDetailed(raw, toRefineOptions(settings, meta));

  // 古い形の規則は場所つきに書き直されているので、それを保存させる（保存は呼び出し側）。
  // 取り直しのときは、新しい本文に合わなかったものを失効させる
  const unmatched = new Set(episode.unmatched);
  const nextRules = options.newRaw
    ? episode.rules.filter((rule) => !unmatched.has(rule))
    : episode.rules;
  if (options.newRaw && unmatched.size > 0) {
    console.log(`[refine] ${meta.id}: 本文が変わったため、修正 ${unmatched.size} 件が失効しました`);
  }
  meta.transcriptCorrections = nextRules.length > 0 ? nextRules : null;

  // どの置換が何回効いたかは呼び出し側に返す（統合後のテキストに対して数える）
  const merged = mergeSegments(raw.segments, settings?.merge);
  const { applied } = applyCorrections(merged, settings?.corrections ?? []);
  const segments = processed.segments;

  // 上書きする前に、前の本文と比べる
  const diff = await countChanges(env, keys.json, segments);

  // いつ整形したか、何件の規則を当てたかを本文と一緒に残す。読む側が
  // 「この本文がどの設定で作られたか」を後から辿れる
  const stamped: TranscriptData = {
    ...processed,
    refinedAt: new Date().toISOString(),
    appliedRules: {
      dictionary: (settings?.corrections ?? []).filter((r) => r.enabled !== false)
        .length,
      episode: episode.applied,
      episodeUnmatched: options.newRaw ? 0 : episode.unmatched.length,
    },
  };

  await env.R2_BUCKET.put(keys.json, JSON.stringify(stamped), {
    httpMetadata: { contentType: "application/json" },
  });

  await env.R2_BUCKET.put(keys.vtt, convertToVtt(stamped), {
    httpMetadata: { contentType: "text/vtt" },
  });

  meta.transcriptRawUrl = `${env.R2_PUBLIC_URL}/${keys.raw}`;
  meta.transcriptUrl = `${env.R2_PUBLIC_URL}/${keys.vtt}`;

  if (diff && diff.changed > 0) {
    console.log(
      `[refine] ${meta.id}: ${diff.before} -> ${segments.length} 行、` +
        `${diff.changed} 行が前と違う`
    );
  }

  return {
    segments: segments.length,
    applied,
    changed: diff?.changed ?? null,
    episodeUnmatched: episode.unmatched.length,
  };
}

/**
 * 生データを読み直して整形をかける
 *
 * 辞書や統合条件を変えたあとに、文字起こしをやり直さずに適用し直すために使う。
 */
export async function refineAndSave(
  env: Env,
  meta: EpisodeMeta,
  settings: TranscriptRefineSettings | undefined
): Promise<{
  segments: number;
  applied: AppliedCorrection[];
  changed: number | null;
  episodeUnmatched: number;
} | null> {
  const raw = await getRawTranscript(env, meta.storageKey);

  if (!raw || !validateTranscriptData(raw)) {
    return null;
  }

  return saveRefined(env, meta, raw, settings);
}
