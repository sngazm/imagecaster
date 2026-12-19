import type { Episode, PodcastIndex, TranscriptSegment } from "./types";

/**
 * VTTのvoiceタグ（<v 話者名>本文</v>）から話者名と本文を取り出す
 *
 * 終了タグは省略されることがあるため、あってもなくても扱えるようにする。
 * タグが無い場合は話者未指定として本文をそのまま返す。
 */
function extractVoice(text: string): { speaker?: string; text: string } {
  const match = text.match(/^<v\s+([^>]+)>([\s\S]*)$/);
  if (!match) {
    return { text };
  }

  const speaker = match[1].trim();
  const body = match[2].replace(/<\/v>\s*$/, "");

  return speaker ? { speaker, text: body } : { text: body };
}

/**
 * VTT形式の文字起こしをパースしてセグメント配列に変換
 *
 * 終了時刻と秒未満まで残す。プレイヤー下の字幕が、キューの中のどこを
 * 喋っているかを文字数で按分するのに要る。
 */
export function parseVttToSegments(vtt: string): TranscriptSegment[] {
  const lines = vtt.split("\n");
  const segments: TranscriptSegment[] = [];
  let currentStart = "";
  let currentEnd = "";
  let currentTextLines: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();

    // WEBVTT ヘッダー、キュー番号をスキップ
    if (trimmed.startsWith("WEBVTT") || /^\d+$/.test(trimmed)) {
      continue;
    }

    // タイムスタンプ行から開始・終了時刻を抽出
    const timestampMatch = trimmed.match(
      /^(\d{2}:\d{2}:\d{2}\.\d{3})\s*-->\s*(\d{2}:\d{2}:\d{2}\.\d{3})/
    );
    if (timestampMatch) {
      currentStart = timestampMatch[1];
      currentEnd = timestampMatch[2];
      continue;
    }

    // 空行はキューの区切り
    if (trimmed === "") {
      if (currentStart && currentTextLines.length > 0) {
        segments.push({
          start: currentStart,
          end: currentEnd,
          ...extractVoice(currentTextLines.join(" ")),
        });
        currentStart = "";
        currentEnd = "";
        currentTextLines = [];
      }
      continue;
    }

    currentTextLines.push(trimmed);
  }

  // 最後のセグメントを追加
  if (currentStart && currentTextLines.length > 0) {
    segments.push({
      start: currentStart,
      end: currentEnd,
      ...extractVoice(currentTextLines.join(" ")),
    });
  }

  return segments;
}

/**
 * セグメント配列からプレーンテキストを抽出（検索用）
 */
export function segmentsToText(segments: TranscriptSegment[]): string {
  return segments.map((s) => s.text).join(" ");
}

/**
 * 文字起こしセグメントを取得
 */
export async function getTranscriptSegments(
  transcriptUrl: string
): Promise<TranscriptSegment[]> {
  try {
    const res = await fetch(transcriptUrl);
    if (!res.ok) return [];
    const vtt = await res.text();
    return parseVttToSegments(vtt);
  } catch {
    return [];
  }
}

// あとから作った番組のデータは shows/{番組ID}/ の下に、直下と同じ構造で入っている
const R2_ROOT_URL = process.env.R2_PUBLIC_URL || "";
const R2_PUBLIC_URL = process.env.SHOW_ID
  ? `${R2_ROOT_URL}/shows/${process.env.SHOW_ID}`
  : R2_ROOT_URL;

// ビルド時キャッシュ（同じデータを何度も取得しないようにする）
let cachedPodcastIndex: PodcastIndex | null = null;
let cachedPublishedEpisodes: Episode[] | null = null;

/**
 * R2が空の場合のデフォルトインデックス
 */
function getDefaultPodcastIndex(): PodcastIndex {
  return {
    podcast: {
      title: "Podcast",
      description: "",
      author: "",
      email: "",
      language: "ja",
      category: "Technology",
      artworkUrl: "",
      websiteUrl: "",
      explicit: false,
    },
    episodes: [],
  };
}

/**
 * R2 から Podcast インデックスを取得
 * R2が空（404）の場合はデフォルト値を返す
 * ビルド時は結果をキャッシュして429エラーを防ぐ
 */
export async function getPodcastIndex(): Promise<PodcastIndex> {
  if (cachedPodcastIndex) {
    return cachedPodcastIndex;
  }

  const url = `${R2_PUBLIC_URL}/index.json`;

  try {
    const res = await fetch(url);

    if (!res.ok) {
      if (res.status === 404) {
        console.warn("[getPodcastIndex] Podcast index not found (404), using default empty index");
        cachedPodcastIndex = getDefaultPodcastIndex();
        return cachedPodcastIndex;
      }
      throw new Error(`Failed to fetch podcast index: ${res.status}`);
    }

    const data: PodcastIndex = await res.json();
    cachedPodcastIndex = data;
    return data;
  } catch (error) {
    console.error("[getPodcastIndex] Fetch error:", error);
    cachedPodcastIndex = getDefaultPodcastIndex();
    return cachedPodcastIndex;
  }
}

/**
 * R2 からエピソードメタデータを取得
 * @param storageKey R2ディレクトリ名（storageKey）
 */
export async function getEpisode(storageKey: string): Promise<Episode> {
  const url = `${R2_PUBLIC_URL}/episodes/${storageKey}/meta.json`;
  const res = await fetch(url);

  if (!res.ok) {
    throw new Error(`Failed to fetch episode ${storageKey}: ${res.status}`);
  }

  return res.json();
}

/**
 * slug から storageKey を解決してエピソードを取得
 * SSRモード（開発時）で URL パラメータの slug からエピソードを取得する際に使用
 */
export async function getEpisodeBySlug(slug: string): Promise<Episode> {
  const index = await getPodcastIndex();
  const epRef = index.episodes.find((ep) => ep.id === slug);
  if (!epRef) {
    throw new Error(`Episode not found: ${slug}`);
  }
  return getEpisode(epRef.storageKey);
}

/**
 * 公開済みエピソードを全て取得（新しい順）
 * ビルド時は結果をキャッシュして429エラーを防ぐ
 */
export async function getPublishedEpisodes(): Promise<Episode[]> {
  if (cachedPublishedEpisodes) {
    return cachedPublishedEpisodes;
  }

  const index = await getPodcastIndex();

  const episodes = await Promise.all(
    index.episodes.map(async (ep) => {
      try {
        return await getEpisode(ep.storageKey);
      } catch {
        return null;
      }
    })
  );

  cachedPublishedEpisodes = episodes
    .filter((ep): ep is Episode => ep !== null && ep.publishStatus === "published")
    .sort((a, b) => new Date(b.publishAt).getTime() - new Date(a.publishAt).getTime());

  return cachedPublishedEpisodes;
}

/**
 * 秒数を "MM:SS" または "HH:MM:SS" 形式に変換
 */
export function formatDuration(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;

  if (h > 0) {
    return `${h}:${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`;
  }
  return `${m}:${s.toString().padStart(2, "0")}`;
}

/**
 * 日付を "YYYY年MM月DD日" 形式に変換（JSTで表示）
 */
export function formatDate(dateString: string): string {
  const date = new Date(dateString);
  return date.toLocaleDateString("ja-JP", {
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: "Asia/Tokyo",
  });
}

/**
 * ファイルサイズを人間が読みやすい形式に変換
 */
export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * HTMLタグを除去してプレーンテキストに変換
 */
export function stripHtml(html: string): string {
  return html
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * R2が空の場合の最小限のRSSフィード
 */
function getDefaultFeed(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
  <channel>
    <title>Podcast</title>
    <description></description>
    <language>ja</language>
  </channel>
</rss>`;
}

/**
 * R2 から RSS フィードを取得
 * R2が空（404）の場合はデフォルトの空フィードを返す
 */
export async function getFeed(): Promise<string> {
  const url = `${R2_PUBLIC_URL}/feed.xml`;
  const res = await fetch(url);

  if (!res.ok) {
    if (res.status === 404) {
      console.warn("Feed not found, using default empty feed");
      return getDefaultFeed();
    }
    throw new Error(`Failed to fetch feed: ${res.status}`);
  }

  return res.text();
}

/**
 * HTMLエスケープ
 */
function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

/**
 * 参考リンクをHTMLに変換
 */
function formatReferenceLinks(links: Episode["referenceLinks"]): string {
  if (!links || links.length === 0) {
    return "";
  }
  return links
    .map(
      (link) =>
        `<p>${escapeHtml(link.title)}<br><a href="${escapeHtml(link.url)}">${escapeHtml(link.url)}</a></p>`
    )
    .join("\n");
}

/**
 * 説明文を、参考リンクの置き場所（{{REFERENCE_LINKS}}）の前と後ろに分ける
 *
 * 公開サイトでは参考リンクを本文に流し込まず、表にして出す。そのために置き場所で
 * 本文を割り、直前にある「■参考リンク」の見出しも外す（表のほうに見出しがある）。
 * 置き場所が無い説明文なら null。
 */
export function splitDescriptionAtReferenceLinks(
  description: string
): { before: string; after: string } | null {
  const match = description.match(
    /(?:<(?:p|div)>\s*)?\{\{REFERENCE_LINKS\}\}(?:\s*<\/(?:p|div)>)?/
  );
  if (!match || match.index === undefined) return null;

  const before = description
    .slice(0, match.index)
    // 見出しだけの段落
    .replace(/<p>\s*<strong>[^<]*リンク[^<]*<\/strong>\s*<\/p>\s*$/, "")
    // 本文の段落の末尾に、改行して見出しを書いている形
    .replace(/(?:<br\s*\/?>\s*)*<strong>[^<]*リンク[^<]*<\/strong>\s*<\/p>\s*$/, "</p>");

  return { before, after: description.slice(match.index + match[0].length) };
}

/**
 * 説明文のプレースホルダーを置換
 * {{TRANSCRIPT_URL}} - 文字起こしへのリンク（エピソードページの文字起こしの見出し）
 * {{EPISODE_URL}} - エピソードページへのリンク
 * {{AUDIO_URL}} - 音声ファイルへのリンク
 * {{REFERENCE_LINKS}} - 参考リンク一覧
 */
export function processDescription(
  description: string,
  episode: Episode,
  websiteUrl: string
): string {
  const episodePageUrl = `${websiteUrl}/episodes/${episode.slug || episode.id}`;
  // 文字起こしはエピソードページの中にある（/transcript というページはない）
  const transcriptPageUrl = episode.transcriptUrl
    ? `${episodePageUrl}/#transcript`
    : "";

  let result = description
    .replace(/\{\{TRANSCRIPT_URL\}\}/g, transcriptPageUrl)
    .replace(/\{\{EPISODE_URL\}\}/g, episodePageUrl)
    .replace(/\{\{AUDIO_URL\}\}/g, episode.audioUrl || "");

  // {{REFERENCE_LINKS}} を変換
  if (episode.referenceLinks && episode.referenceLinks.length > 0) {
    result = result.replace(/\{\{REFERENCE_LINKS\}\}/g, formatReferenceLinks(episode.referenceLinks));
  } else {
    // リンクがない場合は、タグごと削除（<p>{{REFERENCE_LINKS}}</p> など）
    result = result.replace(/<p>\s*\{\{REFERENCE_LINKS\}\}\s*<\/p>\s*/gi, "");
    result = result.replace(/<div>\s*\{\{REFERENCE_LINKS\}\}\s*<\/div>\s*/gi, "");
    result = result.replace(/\{\{REFERENCE_LINKS\}\}/g, "");
  }

  return result;
}
