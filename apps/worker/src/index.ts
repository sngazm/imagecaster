import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { createRemoteJWKSet, jwtVerify } from "jose";
import type { Env, EpisodeMeta, ShowEntry } from "./types";
import { episodes } from "./routes/episodes";
import { upload } from "./routes/upload";
import { settings } from "./routes/settings";
import { templates } from "./routes/templates";
import { importRoutes } from "./routes/import";
import { deployments } from "./routes/deployments";
import { podcast } from "./routes/podcast";
import { backup } from "./routes/backup";
import { spotify } from "./routes/spotify";
import { debug } from "./routes/debug";
import { transcriptionQueue, transcriptionEpisodes } from "./routes/transcription";
import { clips, pendingClips } from "./routes/clips";
import { handleClipPosts, registerPoster } from "./services/clip-posts";
import { postClipToBluesky } from "./services/clip-post-bluesky";
import { postClipToInstagram } from "./services/clip-post-instagram";
import { postClipToDiscord } from "./services/clip-post-discord";
import { reviewCards, pendingReviewCards } from "./routes/review-cards";
import { editing } from "./routes/editing";
import { events } from "./routes/events";
import { shows } from "./routes/shows";
import { findShow, getShows, loadShowEnv, parseEpisodeRef } from "./services/shows";
import { recordEvent } from "./services/events";
import { getIndex, saveIndex, findEpisodeBySlug, saveEpisodeMeta, syncPublishedIndex } from "./services/r2";
import { regenerateFeed } from "./services/feed";
import { queueBlueskyPost, handleBlueskyPosts } from "./services/bluesky";
import { queueDiscordAnnouncement, handleDiscordAnnouncements } from "./services/discord";
import { handlePatreonWebhook } from "./services/patreon";
import { triggerWebRebuild } from "./services/deploy";
import { handleShowHost } from "./services/showDomains";
import { refineAndSave } from "./services/transcript-refine";

// 切り抜きの投稿先のうち、Worker から出すもの
registerPoster("bluesky", postClipToBluesky);
registerPoster("instagram", postClipToInstagram);
registerPoster("discord", postClipToDiscord);

const app = new Hono<{ Bindings: Env }>();

// CORS 設定
// 注: 本番環境では Worker が同一ドメイン (caster.image.club/api/*) にルーティングされるため、
//     同一オリジンのリクエストには CORS ヘッダーは不要。
//     ただし、プレビュー環境やローカル開発ではクロスオリジンになるため CORS 設定を維持。
const ALLOWED_ORIGINS = [
  "http://localhost:5173",
  "http://localhost:4321",
  "https://caster.image.club",
];

app.use(
  "*",
  cors({
    origin: (origin) => {
      // 同一オリジン（Origin ヘッダーなし）の場合は CORS 不要
      if (!origin) return "";
      // 開発環境 or *.pages.dev or image.club ドメインを許可
      if (
        ALLOWED_ORIGINS.includes(origin) ||
        origin.endsWith(".pages.dev") ||
        origin.endsWith(".image.club")
      ) {
        return origin;
      }
      return "";
    },
    allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Cf-Access-Jwt-Assertion"],
    credentials: true,
  })
);

// ヘルスチェック（認証不要）
app.get("/api/health", (c) => {
  return c.json({ status: "ok" });
});

// Patreon の Webhook（Access の認証は通らないので、署名で確かめる）
//
// caster.image.club は丸ごと Access の内側にあり、Patreon からは届かない。
// 登録するのは workers.dev の方の URL。
app.post("/api/webhooks/patreon", async (c) => {
  const result = await handlePatreonWebhook(
    c.env,
    c.req.header("X-Patreon-Event"),
    c.req.header("X-Patreon-Signature"),
    await c.req.text()
  );
  if (result.status === "error") {
    return c.json({ error: result.message }, result.httpStatus);
  }
  return c.json({ status: result.status });
});

// API ルート（認証必要）
const api = new Hono<{ Bindings: Env }>();

// 必須環境変数のリスト
const REQUIRED_ENV_VARS = [
  "PODCAST_TITLE",
  "WEBSITE_URL",
  "R2_ACCOUNT_ID",
  "R2_BUCKET_NAME",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
  "R2_PUBLIC_URL",
  "CF_ACCESS_TEAM_DOMAIN",
  "CF_ACCESS_AUD",
] as const;

// 環境変数チェックミドルウェア（認証ミドルウェアの前に配置）
api.use("*", async (c, next) => {
  // 開発モードではスキップ
  if (c.env.IS_DEV === "true") {
    await next();
    return;
  }

  const missingVars: string[] = [];

  for (const varName of REQUIRED_ENV_VARS) {
    if (!c.env[varName as keyof Env]) {
      missingVars.push(varName);
    }
  }

  if (missingVars.length > 0) {
    console.error(
      `Missing required environment variables: ${missingVars.join(", ")}`
    );
    return c.json(
      {
        error: "Server configuration error",
        message: `Missing required environment variables: ${missingVars.join(", ")}`,
      },
      500
    );
  }

  await next();
});

// Cloudflare Access JWT 認証
api.use("*", async (c, next) => {
  // ローカル開発時は認証スキップ
  if (c.env.IS_DEV === "true") {
    await next();
    return;
  }

  const jwt = c.req.header("Cf-Access-Jwt-Assertion");

  if (!jwt) {
    return c.json({ error: "Unauthorized: Missing Access token" }, 401);
  }

  try {
    const jwksUrl = new URL(
      `https://${c.env.CF_ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`
    );
    const JWKS = createRemoteJWKSet(jwksUrl);

    await jwtVerify(jwt, JWKS, {
      audience: c.env.CF_ACCESS_AUD,
    });
  } catch (err) {
    console.error("JWT verification failed:", err);
    return c.json({ error: "Unauthorized: Invalid token" }, 401);
  }

  await next();
});

/**
 * 番組 1 つぶんの API
 *
 * もとからある番組には `/api/...` で、あとから作った番組には `/api/shows/:show/...` で、
 * 同じものを出す。あとから作った番組のときは、置き場所と URL をその番組のものにした env を
 * 渡して呼ぶ（envForShow）。認証はどちらも外側の api で済んでいる。
 */
const routes = new Hono<{ Bindings: Env }>();

// エピソード関連のルートをマウント
routes.route("/episodes", episodes);

// アップロード関連のルートをマウント（/api/episodes/:id/upload-* の形式）
routes.route("/episodes", upload);

// 設定関連のルートをマウント
routes.route("/settings", settings);

// テンプレート関連のルートをマウント
routes.route("/templates", templates);

// インポート関連のルートをマウント
routes.route("/import", importRoutes);

// デプロイ状況確認のルートをマウント
routes.route("/deployments", deployments);

// Podcast 全体管理のルートをマウント
routes.route("/podcast", podcast);

// バックアップ（エクスポート/インポート）のルートをマウント
routes.route("/backup", backup);

// Spotify 関連のルートをマウント
routes.route("/spotify", spotify);

// デバッグ用のルートをマウント
routes.route("/debug", debug);

// 文字起こしキュー用のルートをマウント
routes.route("/transcription", transcriptionQueue);

// 文字起こしエピソード関連のルートをマウント（/api/episodes/:id/* の形式）
routes.route("/episodes", transcriptionEpisodes);

// 確認カード（人が音声を聞いて決める箇所）
routes.route("/episodes", reviewCards);
routes.route("/review-cards", pendingReviewCards);

// 編集の削除候補（粗編集の前の取捨選択）
routes.route("/editing", editing);

// 出来事（メインエージェントを起こす）
routes.route("/events", events);

// 切り抜き動画のルートをマウント（/api/episodes/:id/clips/* の形式）
routes.route("/episodes", clips);

// 未処理の指示を手元が拾うためのルート
routes.route("/clips", pendingClips);

// URLからタイトルを取得（microlink.io API経由）
routes.post("/fetch-link-title", async (c) => {
  const body = await c.req.json<{ url: string }>();

  if (!body.url) {
    return c.json({ error: "URL is required" }, 400);
  }

  try {
    // microlink.io API を呼び出し
    const microlinkUrl = `https://api.microlink.io?url=${encodeURIComponent(body.url)}`;
    const response = await fetch(microlinkUrl);
    const data = await response.json() as { status: string; data?: { title?: string } };

    if (data.status === "success" && data.data?.title) {
      return c.json({ title: data.data.title });
    }

    // フォールバック: 直接HTMLをフェッチしてtitleタグを抽出
    try {
      const pageResponse = await fetch(body.url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; PodcastBot/1.0)",
        },
      });
      const html = await pageResponse.text();
      const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
      if (titleMatch?.[1]) {
        return c.json({ title: titleMatch[1].trim() });
      }
    } catch {
      // 無視
    }

    return c.json({ title: "" });
  } catch (err) {
    console.error("Failed to fetch link title:", err);
    return c.json({ error: "Failed to fetch title" }, 500);
  }
});

routes.notFound((c) => c.json({ error: "Not Found" }, 404));
routes.onError((err, c) => {
  console.error("Error:", err);
  return c.json({ error: "Internal Server Error" }, 500);
});

// 番組の一覧・作る・廃止する
api.route("/shows", shows);

/** 番組用の env で、番組 1 つぶんの API（routes）を呼ぶ */
async function forwardToShow(c: Context<{ Bindings: Env }>, show: ShowEntry, pathname: string) {
  const url = new URL(c.req.url);
  url.pathname = pathname || "/";

  let ctx: ExecutionContext | undefined;
  try {
    ctx = c.executionCtx;
  } catch {
    ctx = undefined;
  }
  return routes.fetch(new Request(url, c.req.raw), await loadShowEnv(c.env, show), ctx);
}

// あとから作った番組の中身
api.all("/shows/:show/*", async (c) => {
  const show = await findShow(c.env, c.req.param("show"));
  if (!show) {
    return c.json({ error: "Show not found" }, 404);
  }
  return forwardToShow(c, show, new URL(c.req.url).pathname.replace(/^\/api\/shows\/[^/]+/, ""));
});

// 番組をまたいだエピソードの名前（番組ID~エピソードID）で来たものを、その番組に回す
api.use("/episodes/*", async (c, next) => {
  const match = new URL(c.req.url).pathname.match(/^\/api\/episodes\/([^/]+)(\/.*)?$/);
  const ref = match ? parseEpisodeRef(decodeURIComponent(match[1])) : null;
  if (!match || !ref) {
    return next();
  }
  const show = await findShow(c.env, ref.showId);
  if (!show) {
    return c.json({ error: "Show not found" }, 404);
  }
  return forwardToShow(c, show, `/episodes/${encodeURIComponent(ref.episodeId)}${match[2] ?? ""}`);
});

// もとからある番組の中身
api.route("/", routes);

// API ルートをマウント
app.route("/api", api);

// 404 ハンドラ
app.notFound((c) => {
  return c.json({ error: "Not Found" }, 404);
});

// エラーハンドラ
app.onError((err, c) => {
  console.error("Error:", err);
  return c.json({ error: "Internal Server Error" }, 500);
});

/**
 * Cron 処理: 文字起こしの整形やり直しを少しずつ進める
 *
 * 辞書や統合条件を変えたあと、過去のエピソードへ一括で再適用するために使う。
 * 全件を 1 回のリクエストで回すと Worker のリソース制限（Error 1102）に当たるため、
 * index.json に積んだ対象を Cron が少しずつ消化する。
 */
async function handleTranscriptReprocess(env: Env): Promise<void> {
  const index = await getIndex(env);
  const pending = index.transcriptReprocessIds || [];

  if (pending.length === 0) {
    return;
  }

  const BATCH_SIZE = 10;
  const batch = pending.slice(0, BATCH_SIZE);
  const remaining = pending.slice(BATCH_SIZE);

  console.log(
    `[Transcript Reprocess] ${batch.length} episode(s) this run, ${remaining.length} remaining`
  );

  let processed = 0;

  for (const id of batch) {
    const meta = await findEpisodeBySlug(env, id);
    if (!meta) {
      continue;
    }

    const result = await refineAndSave(
      env,
      meta,
      index.podcast.transcriptRefine
    );

    if (result) {
      await saveEpisodeMeta(env, meta);
      processed++;
    }
  }

  // 消化中に他の更新が入っている可能性があるので、読み直してから残りを書き戻す
  const current = await getIndex(env);
  current.transcriptReprocessIds = remaining.length > 0 ? remaining : undefined;
  await saveIndex(env, current);

  console.log(`[Transcript Reprocess] Reprocessed ${processed} episode(s)`);

  // すべて終わったら公開サイトを作り直す（文字起こしはビルド時に埋め込まれるため）
  if (remaining.length === 0) {
    await triggerWebRebuild(env);
  }
}

/**
 * Cron 処理: 予約投稿をチェックして公開
 * index.json の scheduledEpisodeIds から対象エピソードのみ取得して公開
 */
async function handleScheduledPublish(env: Env): Promise<void> {
  console.log("[Scheduled Publish] Starting...");
  const now = new Date();

  const index = await getIndex(env);
  const scheduledIds = index.scheduledEpisodeIds || [];
  console.log(`[Scheduled Publish] ${scheduledIds.length} scheduled episode(s)`);

  if (scheduledIds.length === 0) {
    return;
  }

  let updated = false;

  for (const id of scheduledIds) {
    const meta = await findEpisodeBySlug(env, id);
    if (!meta) {
      console.warn(`[Scheduled Publish] Episode not found: ${id}, removing from scheduledEpisodeIds`);
      // 存在しないエピソードはリストから除去
      const currentIndex = await getIndex(env);
      currentIndex.scheduledEpisodeIds = (currentIndex.scheduledEpisodeIds || []).filter((sid) => sid !== id);
      await saveIndex(env, currentIndex);
      continue;
    }

    if (meta.publishStatus !== "scheduled" || !meta.publishAt || new Date(meta.publishAt) > now) {
      continue;
    }

    // 公開処理
    const firstPublished = !meta.publishedAt;
    meta.publishStatus = "published";
    meta.publishedAt = now.toISOString();

    // Bluesky への投稿を待ち行列に入れる（ページが出てから Cron が投稿する）
    await queueBlueskyPost(env, meta);

    await saveEpisodeMeta(env, meta);
    await syncPublishedIndex(env, meta);
    if (firstPublished) {
      await queueDiscordAnnouncement(env, meta.id);
      await recordEvent(env, { type: "episode.published", episodeId: meta.id, by: "worker" });
    }
    updated = true;

    console.log(`[Scheduled Publish] Published episode: ${meta.id}`);
  }

  if (updated) {
    await regenerateFeed(env);
    console.log("[Scheduled Publish] Feed regenerated");

    // Web サイトのリビルドをトリガー
    await triggerWebRebuild(env);
  }
}

/**
 * feedDirty フラグが立っていれば feed.xml を再生成する
 *
 * フィード再生成は published エピソード全件の meta.json を読むため重く、
 * リクエスト中に実行すると Worker のリソース制限 (Error 1102) に達しうる。
 * 文字起こし完了通知などはフラグを立てるだけにして、実処理をここに集約する。
 */
/**
 * 公開サイトの作り直し待ちの旗が立っていれば、1 回だけ作り直す
 *
 * 確認カードを 1 枚決めるたびにビルドを走らせると、50 枚で 50 回走る。決めた側は旗を
 * 立てるだけにして、ここで 1 回にまとめる。
 */
async function handlePendingWebRebuild(env: Env): Promise<void> {
  const index = await getIndex(env);
  if (!index.webRebuildPending) return;

  // 先に旗を下ろす。作り直しの最中に決めた分は、次の回で拾う
  index.webRebuildPending = false;
  await saveIndex(env, index);

  await triggerWebRebuild(env);
  console.log("[Cron] Web rebuild triggered from webRebuildPending flag");
}

async function handleDirtyFeed(env: Env): Promise<void> {
  const index = await getIndex(env);

  if (!index.feedDirty) {
    return;
  }

  await regenerateFeed(env);
  await triggerWebRebuild(env);

  // 再生成中に別の更新でフラグが立て直された可能性があるため読み直す
  const current = await getIndex(env);
  current.feedDirty = false;
  await saveIndex(env, current);

  console.log("[Cron] Feed regenerated from feedDirty flag");
}

/**
 * Cron 処理: 番組 1 つぶん
 *
 * どれかが失敗しても、ほかは独立して試みる。
 */
async function runScheduledTasks(env: Env): Promise<void> {
  const tasks: Array<[string, (env: Env) => Promise<void>]> = [
    // 予約公開
    ["Scheduled publish", handleScheduledPublish],
    // フィードの作り直し
    ["Feed regeneration", handleDirtyFeed],
    // 文字起こしの整形やり直し
    ["Transcript reprocess", handleTranscriptReprocess],
    // 確認カードで直した分を公開サイトに反映する
    ["Web rebuild", handlePendingWebRebuild],
    // 公開サイトにページが出たエピソードを Bluesky に投稿する
    ["Bluesky posts", handleBlueskyPosts],
    // 公開サイトにページが出たエピソードを Discord に告知する
    ["Discord announcements", handleDiscordAnnouncements],
    // 描き終わった切り抜きを、予定の時刻に投稿する
    ["Clip posts", (e) => handleClipPosts(e)],
  ];

  const label = env.SHOW_ID ? `[Cron:${env.SHOW_ID}]` : "[Cron]";
  for (const [name, task] of tasks) {
    try {
      await task(env);
    } catch (err) {
      console.error(`${label} ${name} error:`, err);
    }
  }
}

/**
 * Cron 処理: もとからある番組、続いてあとから作った番組を順に回す
 *
 * 先に回すのはもとからある番組。あとから作った番組で何が起きても、そちらは済んでいる。
 */
export async function runAllShows(env: Env): Promise<void> {
  await runScheduledTasks(env);

  let list: Awaited<ReturnType<typeof getShows>>;
  try {
    list = await getShows(env);
  } catch (err) {
    console.error("[Cron] 番組の一覧を読めなかった:", err);
    return;
  }
  for (const show of list.shows) {
    await runScheduledTasks(await loadShowEnv(env, show));
  }
}

// Worker エクスポート
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // あとから作った番組のサブドメインに来たものは、その番組のページへ渡す
    const showPage = await handleShowHost(request, env);
    if (showPage) return showPage;
    return app.fetch(request, env, ctx);
  },

  async scheduled(
    _event: ScheduledEvent,
    env: Env,
    _ctx: ExecutionContext
  ): Promise<void> {
    console.log("Running scheduled task...");
    await runAllShows(env);
    console.log("[Cron] Scheduled task complete");
  },
};
