import { AwsClient } from "aws4fetch";
import { isShowsKey } from "./shows";
import type { Env, PodcastIndex, EpisodeMeta, TemplatesIndex, DescriptionTemplate, PublishStatus, TranscribeStatus } from "../types";

/**
 * R2 オブジェクトへの Presigned URL を発行する
 *
 * ブラウザや文字起こしワーカーが Worker を経由せず R2 と直接やり取りするために使う。
 * 音声や話者トラックの zip は数百 MB になるため、Worker を通すとリソース制限に当たる。
 */
export async function createPresignedUrl(
  env: Env,
  key: string,
  options: { method: "GET" | "PUT"; contentType?: string; expiresIn?: number }
): Promise<{ url: string; expiresIn: number }> {
  const expiresIn = options.expiresIn ?? 3600;

  const r2 = new AwsClient({
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
  });

  const url = new URL(
    `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${env.R2_BUCKET_NAME}/${env.R2_KEY_PREFIX ?? ""}${key}`
  );
  url.searchParams.set("X-Amz-Expires", String(expiresIn));

  const signed = await r2.sign(
    new Request(url, {
      method: options.method,
      headers: options.contentType ? { "Content-Type": options.contentType } : undefined,
    }),
    { aws: { signQuery: true } }
  );

  return { url: signed.url, expiresIn };
}

/**
 * storageKey 用のランダム文字列を生成（8文字の英数小文字）
 */
export function generateStorageToken(): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  const array = new Uint8Array(8);
  crypto.getRandomValues(array);
  return Array.from(array, (byte) => chars[byte % chars.length]).join("");
}

/**
 * slug から storageKey を生成
 */
export function generateStorageKey(slug: string): string {
  return `${slug}-${generateStorageToken()}`;
}

/**
 * デフォルトの Podcast インデックス
 */
function createDefaultIndex(env: Env): PodcastIndex {
  return {
    podcast: {
      title: env.PODCAST_TITLE || "Podcast",
      description: "",
      author: "",
      email: "",
      language: "ja",
      category: "Technology",
      artworkUrl: "",
      websiteUrl: env.WEBSITE_URL || "",
      explicit: false,
      applePodcastsId: null,
      applePodcastsAutoFetch: false,
    },
    episodes: [],
  };
}

/**
 * index.json を取得（公開用: published エピソードのみ）
 */
/**
 * 保存されている index.json を、いまの形に読み替える
 *
 * 「後処理」を「整形」に改めたときに、設定キーも `transcriptPostProcess` から
 * `transcriptRefine` にした。R2 には旧キーで入っているので、読むときに移す。
 * 次に saveIndex が走った時点で新しい形に書き戻り、旧キーは消える。
 *
 * 移し替えるだけで中身は触らない。両方あるときは新しいほうを採る。
 */
function migrateIndex(index: PodcastIndex): PodcastIndex {
  // podcast が入っていない index.json もある（古い回のテストデータなど）
  if (!index?.podcast) {
    return index;
  }

  const podcast = index.podcast as PodcastIndex["podcast"] & {
    transcriptPostProcess?: PodcastIndex["podcast"]["transcriptRefine"];
  };

  if (podcast.transcriptPostProcess !== undefined) {
    if (podcast.transcriptRefine === undefined) {
      podcast.transcriptRefine = podcast.transcriptPostProcess;
    }
    delete podcast.transcriptPostProcess;
  }

  return index;
}

export async function getIndex(env: Env): Promise<PodcastIndex> {
  const obj = await env.R2_BUCKET.get("index.json");

  if (!obj) {
    return createDefaultIndex(env);
  }

  const text = await obj.text();
  return migrateIndex(JSON.parse(text) as PodcastIndex);
}

/**
 * index.json を保存（公開用: published エピソードのみ）
 */
export async function saveIndex(env: Env, index: PodcastIndex): Promise<void> {
  await env.R2_BUCKET.put("index.json", JSON.stringify(index, null, 2), {
    httpMetadata: {
      contentType: "application/json",
    },
  });
}

/**
 * feed.xml の再生成が必要であることを記録する
 *
 * フィード再生成は published エピソード全件の meta.json を読むため CPU を大量に
 * 消費し、リクエスト中に実行すると Worker のリソース制限 (Error 1102) に達する
 * ことがある。フラグだけ立てて Cron に処理させることで、リクエスト側は軽く保つ。
 */
export async function markFeedDirty(env: Env): Promise<void> {
  const index = await getIndex(env);

  if (index.feedDirty) {
    return;
  }

  index.feedDirty = true;
  await saveIndex(env, index);
}

/**
 * R2 binding の list() を使って全エピソードを列挙
 * index.json を使わず、R2のディレクトリ構造から直接取得
 */
export async function listAllEpisodes(env: Env): Promise<EpisodeMeta[]> {
  const storageKeys: string[] = [];
  let cursor: string | undefined;

  // ページネーション対応で全ディレクトリを取得
  do {
    const listed = await env.R2_BUCKET.list({
      prefix: "episodes/",
      delimiter: "/",
      cursor,
    });

    for (const prefix of listed.delimitedPrefixes) {
      // prefix = "episodes/ep-015-a7f3c2b1/"
      const key = prefix.replace("episodes/", "").replace(/\/$/, "");
      if (key) {
        storageKeys.push(key);
      }
    }

    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);

  // 各ディレクトリの meta.json を並列で読み込み
  const episodes = await Promise.all(
    storageKeys.map(async (key) => {
      try {
        return await getEpisodeMeta(env, key);
      } catch {
        return null;
      }
    })
  );

  return episodes.filter((ep): ep is EpisodeMeta => ep !== null);
}

/**
 * エピソードの meta.json を取得
 * @param storageKey R2ディレクトリ名（storageKey）
 */
export async function getEpisodeMeta(
  env: Env,
  storageKey: string
): Promise<EpisodeMeta> {
  const obj = await env.R2_BUCKET.get(`episodes/${storageKey}/meta.json`);

  if (!obj) {
    throw new Error(`Episode not found: ${storageKey}`);
  }

  const text = await obj.text();
  const data = JSON.parse(text);

  // 後方互換性のため、存在しないフィールドにデフォルト値を設定
  // 古いstatusフィールドからpublishStatus/transcribeStatusへの移行
  let publishStatus = data.publishStatus;
  let transcribeStatus = data.transcribeStatus;

  if (!publishStatus && data.status) {
    // 古いstatus形式からの移行
    const oldStatus = data.status as string;
    if (oldStatus === "transcribing") {
      publishStatus = "draft";
      transcribeStatus = "transcribing";
    } else if (["draft", "uploading", "scheduled", "published"].includes(oldStatus)) {
      publishStatus = oldStatus;
      // transcribeStatusを推測
      if (data.transcriptUrl) {
        transcribeStatus = "completed";
      } else if (data.skipTranscription) {
        transcribeStatus = "skipped";
      } else {
        transcribeStatus = "none";
      }
    } else {
      publishStatus = "new";
      transcribeStatus = "none";
    }
  }

  // デフォルト値
  if (!publishStatus) {
    publishStatus = "new";
  }
  if (!transcribeStatus) {
    if (data.transcriptUrl) {
      transcribeStatus = "completed";
    } else if (data.skipTranscription) {
      transcribeStatus = "skipped";
    } else {
      transcribeStatus = "none";
    }
  }

  return {
    ...data,
    storageKey: data.storageKey || storageKey,
    publishStatus,
    transcribeStatus,
    referenceLinks: data.referenceLinks ?? [],
    sourceGuid: data.sourceGuid ?? null,
  } as EpisodeMeta;
}

/**
 * エピソードの meta.json を保存
 * storageKey をディレクトリ名として使用
 */
export async function saveEpisodeMeta(
  env: Env,
  meta: EpisodeMeta
): Promise<void> {
  await env.R2_BUCKET.put(
    `episodes/${meta.storageKey}/meta.json`,
    JSON.stringify(meta, null, 2),
    {
      httpMetadata: {
        contentType: "application/json",
      },
    }
  );

  await syncTranscriptionQueueIndex(env, meta);
}

/**
 * 文字起こし待ちインデックスを meta の状態に合わせて更新する
 *
 * キュー取得のたびに全エピソードの meta.json を読むと Worker のリソース制限
 * (Error 1102) に達するため、待ち行列を index.json 側に持たせる。
 * transcribeStatus が変わる経路はロック取得・完了通知・リトライなど多岐にわたる
 * ので、取りこぼしを防ぐために meta 保存の共通処理として実行する。
 *
 * インデックス未構築 (undefined) の場合は何もしない。全件走査による初期化は
 * キュー取得側が担当する。
 */
async function syncTranscriptionQueueIndex(
  env: Env,
  meta: EpisodeMeta
): Promise<void> {
  const index = await getIndex(env);

  if (index.transcriptionQueueIds === undefined) {
    return;
  }

  const shouldBeQueued =
    meta.transcribeStatus === "pending" || meta.transcribeStatus === "transcribing";
  const isQueued = index.transcriptionQueueIds.includes(meta.id);

  // 状態が変わっていなければ index.json を書き換えない
  if (shouldBeQueued === isQueued) {
    return;
  }

  index.transcriptionQueueIds = shouldBeQueued
    ? [...index.transcriptionQueueIds, meta.id]
    : index.transcriptionQueueIds.filter((id) => id !== meta.id);

  await saveIndex(env, index);
}

/**
 * 文字起こし待ちインデックスからエピソードIDを取り除く
 *
 * エピソード削除時に呼ぶ。meta.json が消えるため saveEpisodeMeta 経由では
 * 追随できない。
 */
export async function removeFromTranscriptionQueueIndex(
  env: Env,
  episodeId: string
): Promise<void> {
  const index = await getIndex(env);

  if (!index.transcriptionQueueIds?.includes(episodeId)) {
    return;
  }

  index.transcriptionQueueIds = index.transcriptionQueueIds.filter(
    (id) => id !== episodeId
  );
  await saveIndex(env, index);
}

/**
 * slug から storageKey を解決してエピソードを検索
 * R2.list() で prefix "episodes/{slug}-" を検索し、slug が一致するものを返す
 */
export async function findEpisodeBySlug(env: Env, slug: string): Promise<EpisodeMeta | null> {
  // まず prefix で絞り込み（slug- にマッチするディレクトリを検索）
  const listed = await env.R2_BUCKET.list({
    prefix: `episodes/${slug}-`,
    delimiter: "/",
  });

  for (const prefix of listed.delimitedPrefixes) {
    const storageKey = prefix.replace("episodes/", "").replace(/\/$/, "");
    try {
      const meta = await getEpisodeMeta(env, storageKey);
      if (meta.slug === slug || meta.id === slug) {
        return meta;
      }
    } catch {
      continue;
    }
  }

  return null;
}

/**
 * 公開用 index.json のエピソード部分を同期
 * published → episodes に追加、scheduled → scheduledEpisodeIds に追加、それ以外 → 両方から除去
 */
export async function syncPublishedIndex(
  env: Env,
  meta: EpisodeMeta
): Promise<void> {
  const index = await getIndex(env);
  const existingIdx = index.episodes.findIndex((ep) => ep.id === meta.id);

  // scheduledEpisodeIds の初期化（後方互換性）
  if (!index.scheduledEpisodeIds) {
    index.scheduledEpisodeIds = [];
  }

  if (meta.publishStatus === "published") {
    // 公開済 → episodes に追加 or 更新
    const entry = { id: meta.id, storageKey: meta.storageKey };
    if (existingIdx >= 0) {
      index.episodes[existingIdx] = entry;
    } else {
      index.episodes.push(entry);
    }
    // scheduledEpisodeIds から除去
    index.scheduledEpisodeIds = index.scheduledEpisodeIds.filter((id) => id !== meta.id);
  } else if (meta.publishStatus === "scheduled") {
    // 予約済 → scheduledEpisodeIds に追加（重複防止）
    if (!index.scheduledEpisodeIds.includes(meta.id)) {
      index.scheduledEpisodeIds.push(meta.id);
    }
    // episodes から除去
    if (existingIdx >= 0) {
      index.episodes.splice(existingIdx, 1);
    }
  } else {
    // その他 → 両方から除去
    if (existingIdx >= 0) {
      index.episodes.splice(existingIdx, 1);
    }
    index.scheduledEpisodeIds = index.scheduledEpisodeIds.filter((id) => id !== meta.id);
  }

  await saveIndex(env, index);
}

/**
 * エピソードを削除（R2からファイルを削除）
 * @param storageKey R2ディレクトリ名
 */
export async function deleteEpisode(env: Env, storageKey: string): Promise<void> {
  const prefix = `episodes/${storageKey}/`;

  // エピソードディレクトリ内のすべてのオブジェクトを一覧
  const listed = await env.R2_BUCKET.list({ prefix });

  // すべてのオブジェクトを削除
  const deletePromises = listed.objects.map((obj) =>
    env.R2_BUCKET.delete(obj.key)
  );

  await Promise.all(deletePromises);
}

/**
 * 音声ファイルを R2 に保存
 * @param storageKey R2ディレクトリ名
 */
export async function saveAudioFile(
  env: Env,
  storageKey: string,
  audioData: ArrayBuffer
): Promise<{ size: number }> {
  const key = `episodes/${storageKey}/audio.mp3`;

  await env.R2_BUCKET.put(key, audioData, {
    httpMetadata: {
      contentType: "audio/mpeg",
    },
  });

  return { size: audioData.byteLength };
}

/**
 * 音声ファイルを R2 から取得
 * @param storageKey R2ディレクトリ名
 */
export async function getAudioFile(
  env: Env,
  storageKey: string
): Promise<R2ObjectBody | null> {
  const key = `episodes/${storageKey}/audio.mp3`;
  return env.R2_BUCKET.get(key);
}

/**
 * 文字起こしファイル（VTT）を取得
 * @param storageKey R2ディレクトリ名
 */
export async function getTranscript(
  env: Env,
  storageKey: string
): Promise<string | null> {
  const obj = await env.R2_BUCKET.get(`episodes/${storageKey}/transcript.vtt`);

  if (!obj) {
    return null;
  }

  return obj.text();
}

/**
 * 公開済みエピソードの一覧を取得
 * index.json（published のみ）から storageKey を使って meta を取得
 */
export async function getPublishedEpisodes(env: Env): Promise<EpisodeMeta[]> {
  const index = await getIndex(env);

  const episodes = await Promise.all(
    index.episodes.map((ref) => getEpisodeMeta(env, ref.storageKey))
  );

  return episodes
    .filter((ep) => ep.publishStatus === "published")
    .sort(
      (a, b) =>
        new Date(b.publishedAt!).getTime() - new Date(a.publishedAt!).getTime()
    );
}

/**
 * テンプレートインデックスを取得
 */
export async function getTemplatesIndex(env: Env): Promise<TemplatesIndex> {
  const obj = await env.R2_BUCKET.get("templates/descriptions.json");

  if (!obj) {
    return { templates: [] };
  }

  const text = await obj.text();
  return JSON.parse(text) as TemplatesIndex;
}

/**
 * テンプレートインデックスを保存
 */
export async function saveTemplatesIndex(env: Env, index: TemplatesIndex): Promise<void> {
  await env.R2_BUCKET.put("templates/descriptions.json", JSON.stringify(index, null, 2), {
    httpMetadata: {
      contentType: "application/json",
    },
  });
}

/**
 * アートワークを保存
 */
export async function saveArtwork(
  env: Env,
  data: ArrayBuffer,
  contentType: string
): Promise<string> {
  const extension = contentType === "image/png" ? "png" : "jpg";
  const key = `assets/artwork.${extension}`;

  await env.R2_BUCKET.put(key, data, {
    httpMetadata: {
      contentType,
    },
  });

  // 公開URLを返す
  return `${env.WEBSITE_URL}/${key}`;
}

/**
 * R2バケット内の全データを削除
 */
export async function deleteAllData(env: Env): Promise<{
  deletedCount: number;
  deletedKeys: string[];
}> {
  const deletedKeys: string[] = [];
  let cursor: string | undefined;

  // 全オブジェクトを一覧して削除（ページネーション対応）
  do {
    const listed = await env.R2_BUCKET.list({ cursor, limit: 1000 });

    // あとから作った番組（shows/ と shows.json）は、この番組の持ち物ではないので残す。
    // 番組用のバケットから呼ばれたときは、そもそもその番組の下しか一覧に出ない
    const keys = listed.objects
      .map((obj) => obj.key)
      .filter((key) => env.R2_KEY_PREFIX || !isShowsKey(key));

    if (keys.length > 0) {
      deletedKeys.push(...keys);

      // バッチ削除
      await Promise.all(keys.map((key) => env.R2_BUCKET.delete(key)));
    }

    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);

  return {
    deletedCount: deletedKeys.length,
    deletedKeys,
  };
}

/**
 * エピソードを別のstorageKey（フォルダ）に移動
 */
export async function moveEpisode(
  env: Env,
  oldStorageKey: string,
  newStorageKey: string
): Promise<void> {
  const oldPrefix = `episodes/${oldStorageKey}/`;
  const newPrefix = `episodes/${newStorageKey}/`;

  // 古いフォルダ内のオブジェクトを一覧
  const listed = await env.R2_BUCKET.list({ prefix: oldPrefix });

  // 各オブジェクトをコピーして削除
  for (const obj of listed.objects) {
    const newKey = obj.key.replace(oldPrefix, newPrefix);
    const data = await env.R2_BUCKET.get(obj.key);
    if (data) {
      await env.R2_BUCKET.put(newKey, await data.arrayBuffer(), {
        httpMetadata: data.httpMetadata,
      });
      await env.R2_BUCKET.delete(obj.key);
    }
  }
}
