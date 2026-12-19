import { Hono } from "hono";
import type { Env, ShowEntry } from "../types";
import {
  SHOW_SECRET_KEYS,
  createShow,
  deleteShow,
  describeShowSecrets,
  envForShow,
  findShow,
  getShowSecrets,
  getShows,
  updateShowSecrets,
  type ShowSecretKey,
} from "../services/shows";
import { getIndex } from "../services/r2";
import { triggerWebRebuild } from "../services/deploy";

/**
 * 番組の一覧・作る・廃止する
 *
 * 番組の中身（エピソードや設定）は `/api/shows/:show/...` で、もとからある `/api/...` と
 * 同じものが番組ごとに出る。そちらの振り分けは index.ts がやる。
 */
export const shows = new Hono<{ Bindings: Env }>();

function describe(env: Env, show: ShowEntry) {
  const showEnv = envForShow(env, show);
  return {
    ...show,
    websiteUrl: showEnv.WEBSITE_URL,
    feedUrl: `${showEnv.WEBSITE_URL}/feed.xml`,
    apiBase: `/api/shows/${show.id}`,
  };
}

/** GET /api/shows - もとからある番組と、あとから作った番組 */
shows.get("/", async (c) => {
  const [index, list] = await Promise.all([getIndex(c.env), getShows(c.env)]);
  return c.json({
    default: {
      title: index.podcast?.title ?? c.env.PODCAST_TITLE ?? "",
      websiteUrl: c.env.WEBSITE_URL,
      feedUrl: `${c.env.WEBSITE_URL}/feed.xml`,
      apiBase: "/api",
    },
    shows: list.shows.map((s) => describe(c.env, s)),
  });
});

/** POST /api/shows - 番組を作る */
shows.post("/", async (c) => {
  const body = await c.req.json<{ id?: unknown; title?: unknown }>().catch(() => null);
  if (!body) return c.json({ error: "Invalid JSON" }, 400);

  const result = await createShow(c.env, { id: body.id, title: body.title });
  if (!result.ok) return c.json({ error: result.error }, result.status);

  return c.json(describe(c.env, result.show), 201);
});

/** GET /api/shows/:show */
shows.get("/:show", async (c) => {
  const show = await findShow(c.env, c.req.param("show"));
  if (!show) return c.json({ error: "Show not found" }, 404);
  return c.json(describe(c.env, show));
});

/**
 * DELETE /api/shows/:show?confirm={id} - 番組を廃止する
 *
 * 音声も文字起こしもフィードも消える。取り消せないので、ID をもう一度書かせる。
 */
shows.delete("/:show", async (c) => {
  const id = c.req.param("show");
  if (c.req.query("confirm") !== id) {
    return c.json({ error: `取り消せません。?confirm=${id} を付けてください` }, 400);
  }

  const result = await deleteShow(c.env, id);
  if (!result) return c.json({ error: "Show not found" }, 404);

  // 公開サイトからページとフィードを外す
  await triggerWebRebuild(c.env);

  return c.json({ success: true, deletedCount: result.deletedCount });
});

/**
 * GET /api/shows/:show/secrets - 外部連携の鍵が登録してあるか
 *
 * 鍵そのものは返さない。Bluesky のアカウント名だけは、どこに出るかが分かるように返す。
 */
shows.get("/:show/secrets", async (c) => {
  const show = await findShow(c.env, c.req.param("show"));
  if (!show) return c.json({ error: "Show not found" }, 404);
  return c.json({
    available: Boolean(c.env.SHOW_SECRETS),
    secrets: describeShowSecrets(await getShowSecrets(c.env, show.id)),
  });
});

/**
 * PUT /api/shows/:show/secrets - 鍵を足す・差し替える・外す
 *
 * 送った鍵だけが変わる。null か空文字を送ると外れる。
 */
shows.put("/:show/secrets", async (c) => {
  const show = await findShow(c.env, c.req.param("show"));
  if (!show) return c.json({ error: "Show not found" }, 404);
  if (!c.env.SHOW_SECRETS) {
    return c.json({ error: "鍵の置き場（SHOW_SECRETS）が設定されていません" }, 501);
  }

  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== "object") return c.json({ error: "Invalid JSON" }, 400);

  const changes: Partial<Record<ShowSecretKey, string | null>> = {};
  for (const [key, value] of Object.entries(body)) {
    if (!(SHOW_SECRET_KEYS as readonly string[]).includes(key)) {
      return c.json({ error: `登録できない鍵です: ${key}` }, 400);
    }
    if (value !== null && typeof value !== "string") {
      return c.json({ error: `${key} は文字列か null にしてください` }, 400);
    }
    changes[key as ShowSecretKey] = value;
  }

  const next = await updateShowSecrets(c.env, show.id, changes);

  // Bluesky は片方だけでは投稿できない。気づけるように知らせる
  const incomplete = Boolean(next.BLUESKY_IDENTIFIER) !== Boolean(next.BLUESKY_PASSWORD);
  return c.json({
    available: true,
    secrets: describeShowSecrets(next),
    ...(incomplete ? { warning: "Bluesky はアカウントとアプリパスワードの両方が要ります" } : {}),
  });
});
