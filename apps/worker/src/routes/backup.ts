import { Hono } from "hono";
import { AwsClient } from "aws4fetch";
import type { Env, EpisodeMeta, DescriptionTemplate } from "../types";
import {
  getIndex,
  saveIndex,
  getEpisodeMeta,
  saveEpisodeMeta,
  getTemplatesIndex,
  saveTemplatesIndex,
  listAllEpisodes,
  findEpisodeBySlug,
  generateStorageKey,
  syncPublishedIndex,
} from "../services/r2";
import { regenerateFeed } from "../services/feed";

/**
 * エクスポートマニフェストの型定義
 */
export interface ExportManifest {
  version: number;
  exportedAt: string;
  podcast: {
    title: string;
    description: string;
    author: string;
    email: string;
    language: string;
    category: string;
    explicit: boolean;
  };
  templates: DescriptionTemplate[];
  episodes: Array<{
    meta: EpisodeMeta;
    files: {
      audio?: { key: string; url: string };
      transcript?: { key: string; url: string };
      artwork?: { key: string; url: string };
    };
  }>;
  assets: {
    artwork?: { key: string; url: string };
  };
}

/**
 * インポートリクエストの型定義
 */
export interface ImportBackupRequest {
  podcast: {
    title: string;
    description: string;
    author: string;
    email: string;
    language: string;
    category: string;
    explicit: boolean;
  };
  templates: DescriptionTemplate[];
  episodes: Array<{
    meta: Omit<EpisodeMeta, "audioUrl" | "transcriptUrl" | "artworkUrl"> & {
      audioUrl?: string;
      transcriptUrl?: string;
      artworkUrl?: string;
    };
    hasAudio: boolean;
    hasTranscript: boolean;
    hasArtwork: boolean;
  }>;
  hasArtwork: boolean;
}

/**
 * インポートレスポンスの型定義
 */
export interface ImportBackupResponse {
  success: boolean;
  uploadUrls: {
    episodes: Array<{
      id: string;
      audio?: string;
      transcript?: string;
      artwork?: string;
    }>;
    assets: {
      artwork?: string;
    };
  };
}

const backup = new Hono<{ Bindings: Env }>();

/**
 * presigned URL for GET（ダウンロード用）を生成
 */
async function generateDownloadUrl(
  env: Env,
  key: string
): Promise<string | null> {
  // ファイルが存在するか確認
  const obj = await env.R2_BUCKET.head(key);
  if (!obj) {
    return null;
  }

  const r2 = new AwsClient({
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
  });

  const url = new URL(
    `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${env.R2_BUCKET_NAME}/${env.R2_KEY_PREFIX ?? ""}${key}`
  );
  url.searchParams.set("X-Amz-Expires", "3600");

  const signed = await r2.sign(
    new Request(url, { method: "GET" }),
    { aws: { signQuery: true } }
  );

  return signed.url;
}

/**
 * presigned URL for PUT（アップロード用）を生成
 */
async function generateUploadUrl(
  env: Env,
  key: string,
  contentType: string
): Promise<string> {
  const r2 = new AwsClient({
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
  });

  const url = new URL(
    `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${env.R2_BUCKET_NAME}/${env.R2_KEY_PREFIX ?? ""}${key}`
  );
  url.searchParams.set("X-Amz-Expires", "3600");

  const signed = await r2.sign(
    new Request(url, {
      method: "PUT",
      headers: { "Content-Type": contentType },
    }),
    { aws: { signQuery: true } }
  );

  return signed.url;
}

/**
 * GET /api/backup/export - エクスポートマニフェスト取得
 */
backup.get("/export", async (c) => {
  const index = await getIndex(c.env);
  const templatesIndex = await getTemplatesIndex(c.env);

  // R2.list() で全エピソードを取得
  const allEpisodes = await listAllEpisodes(c.env);

  // 全エピソードのメタデータを取得
  const episodesWithFiles: ExportManifest["episodes"] = [];

  for (const meta of allEpisodes) {
    try {
      const files: ExportManifest["episodes"][0]["files"] = {};

      // 音声ファイル
      const audioKey = `episodes/${meta.storageKey}/audio.mp3`;
      const audioUrl = await generateDownloadUrl(c.env, audioKey);
      if (audioUrl) {
        files.audio = { key: audioKey, url: audioUrl };
      }

      // 文字起こし
      const transcriptKey = `episodes/${meta.storageKey}/transcript.vtt`;
      const transcriptUrl = await generateDownloadUrl(c.env, transcriptKey);
      if (transcriptUrl) {
        files.transcript = { key: transcriptKey, url: transcriptUrl };
      }

      // エピソードアートワーク（jpg/pngどちらかを確認）
      for (const ext of ["jpg", "png"]) {
        const artworkKey = `episodes/${meta.storageKey}/artwork.${ext}`;
        const artworkUrl = await generateDownloadUrl(c.env, artworkKey);
        if (artworkUrl) {
          files.artwork = { key: artworkKey, url: artworkUrl };
          break;
        }
      }

      episodesWithFiles.push({ meta, files });
    } catch {
      // エピソードが見つからない場合はスキップ
      continue;
    }
  }

  // アセットのURL取得
  const assets: ExportManifest["assets"] = {};

  // アートワーク
  for (const ext of ["jpg", "png"]) {
    const artworkKey = `assets/artwork.${ext}`;
    const artworkUrl = await generateDownloadUrl(c.env, artworkKey);
    if (artworkUrl) {
      assets.artwork = { key: artworkKey, url: artworkUrl };
      break;
    }
  }

  const manifest: ExportManifest = {
    version: 1,
    exportedAt: new Date().toISOString(),
    podcast: {
      title: index.podcast.title,
      description: index.podcast.description,
      author: index.podcast.author,
      email: index.podcast.email,
      language: index.podcast.language,
      category: index.podcast.category,
      explicit: index.podcast.explicit,
    },
    templates: templatesIndex.templates,
    episodes: episodesWithFiles,
    assets,
  };

  return c.json(manifest);
});

/**
 * POST /api/backup/import - バックアップからインポート開始
 *
 * クライアントはmanifest.jsonの内容を解析して送信する。
 * このエンドポイントは：
 * 1. Podcast設定を更新
 * 2. テンプレートをインポート
 * 3. エピソードのメタデータを作成
 * 4. 各ファイルのアップロードURLを返す
 */
backup.post("/import", async (c) => {
  const body = await c.req.json<ImportBackupRequest>();

  // Podcast設定を更新
  const index = await getIndex(c.env);
  index.podcast = {
    ...index.podcast,
    title: body.podcast.title,
    description: body.podcast.description,
    author: body.podcast.author,
    email: body.podcast.email,
    language: body.podcast.language,
    category: body.podcast.category,
    explicit: body.podcast.explicit,
  };

  // テンプレートをインポート
  if (body.templates.length > 0) {
    await saveTemplatesIndex(c.env, { templates: body.templates });
  }

  // エピソードのアップロードURL
  const episodeUploadUrls: ImportBackupResponse["uploadUrls"]["episodes"] = [];

  for (const ep of body.episodes) {
    // storageKey を生成（バックアップデータにある場合はそれを使用、なければ新規生成）
    const slug = ep.meta.slug || ep.meta.id;
    const storageKey = ep.meta.storageKey || generateStorageKey(slug);

    const meta: EpisodeMeta = {
      id: ep.meta.id,
      slug: ep.meta.slug,
      storageKey,
      title: ep.meta.title,
      description: ep.meta.description,
      duration: ep.meta.duration,
      fileSize: ep.meta.fileSize,
      audioUrl: "",
      sourceAudioUrl: ep.meta.sourceAudioUrl,
      sourceGuid: ep.meta.sourceGuid ?? null,
      transcriptUrl: null,
      artworkUrl: null,
      skipTranscription: ep.meta.skipTranscription,
      publishStatus: "draft", // インポート時は常にdraft
      transcribeStatus: ep.meta.transcribeStatus || "none",
      createdAt: ep.meta.createdAt,
      publishAt: ep.meta.publishAt,
      publishedAt: null, // インポート時はリセット
      blueskyPostText: ep.meta.blueskyPostText,
      blueskyPostEnabled: ep.meta.blueskyPostEnabled,
      blueskyPostedAt: null, // インポート時はリセット
      referenceLinks: ep.meta.referenceLinks || [],
      applePodcastsUrl: null,
      spotifyUrl: null,
    };

    // メタデータを保存（draft なので index.json には追加しない）
    await saveEpisodeMeta(c.env, meta);

    // アップロードURLを生成
    const urls: (typeof episodeUploadUrls)[0] = { id: meta.id };

    if (ep.hasAudio) {
      urls.audio = await generateUploadUrl(
        c.env,
        `episodes/${storageKey}/audio.mp3`,
        "audio/mpeg"
      );
    }

    if (ep.hasTranscript) {
      urls.transcript = await generateUploadUrl(
        c.env,
        `episodes/${storageKey}/transcript.vtt`,
        "text/vtt"
      );
    }

    if (ep.hasArtwork) {
      // アートワークはjpgとして扱う（zipから展開時に拡張子を判定）
      urls.artwork = await generateUploadUrl(
        c.env,
        `episodes/${storageKey}/artwork.jpg`,
        "image/jpeg"
      );
    }

    episodeUploadUrls.push(urls);
  }

  // インデックスを保存
  await saveIndex(c.env, index);

  // アセットのアップロードURL
  const assetUrls: ImportBackupResponse["uploadUrls"]["assets"] = {};

  if (body.hasArtwork) {
    assetUrls.artwork = await generateUploadUrl(
      c.env,
      "assets/artwork.jpg",
      "image/jpeg"
    );
  }

  const response: ImportBackupResponse = {
    success: true,
    uploadUrls: {
      episodes: episodeUploadUrls,
      assets: assetUrls,
    },
  };

  return c.json(response);
});

/**
 * POST /api/backup/import/complete - インポート完了処理
 *
 * ファイルアップロード完了後に呼び出し、以下を行う：
 * 1. 各エピソードのaudioUrl等を更新
 * 2. フィードを再生成
 */
backup.post("/import/complete", async (c) => {
  const body = await c.req.json<{
    episodes: Array<{
      id: string;
      hasAudio: boolean;
      hasTranscript: boolean;
      hasArtwork: boolean;
      status: "draft" | "scheduled" | "published";
    }>;
    hasArtwork: boolean;
  }>();

  const index = await getIndex(c.env);

  // 各エピソードのURLを更新
  for (const ep of body.episodes) {
    try {
      const meta = await findEpisodeBySlug(c.env, ep.id);
      if (!meta) continue;

      if (ep.hasAudio) {
        meta.audioUrl = `${c.env.R2_PUBLIC_URL}/episodes/${meta.storageKey}/audio.mp3`;
      }

      if (ep.hasTranscript) {
        meta.transcriptUrl = `${c.env.R2_PUBLIC_URL}/episodes/${meta.storageKey}/transcript.vtt`;
      }

      if (ep.hasArtwork) {
        meta.artworkUrl = `${c.env.R2_PUBLIC_URL}/episodes/${meta.storageKey}/artwork.jpg`;
      }

      // ステータスを更新（音声がある場合のみ）
      if (ep.hasAudio) {
        meta.publishStatus = ep.status;
        if (ep.status === "published") {
          meta.publishedAt = meta.publishedAt || new Date().toISOString();
        }
      }

      await saveEpisodeMeta(c.env, meta);

      // index.json を同期（published なら追加、それ以外は除去）
      await syncPublishedIndex(c.env, meta);
    } catch {
      continue;
    }
  }

  // アセットURLを更新
  if (body.hasArtwork) {
    index.podcast.artworkUrl = `${c.env.R2_PUBLIC_URL}/assets/artwork.jpg`;
    await saveIndex(c.env, index);
  }

  // フィードを再生成
  await regenerateFeed(c.env);

  return c.json({ success: true });
});

export { backup };
