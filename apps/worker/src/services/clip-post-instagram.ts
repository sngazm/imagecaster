import type { Env } from "../types";
import { PartialPostError, type PostContext, type Poster, type PostResult } from "./clip-posts";

/**
 * 切り抜きを Instagram のストーリーに投稿する。
 *
 * ストーリーに API から出せる動画は 1 本 60 秒まで。切り抜きはそれより長いので、登録のときに
 * 道具が縦長の動画を話の切れ目で分けて置いてある（v{n}/story-1.mp4 …）。それを順に出す。
 *
 * 手順は公式の Content Publishing のとおり（Instagram Login の系統、graph.instagram.com）：
 *   1. 本数ぶんのコンテナを作る（media_type=STORIES、video_url）。動画は向こうが video_url から
 *      取りに来るので、こちらからは送らない。R2 の公開 URL をそのまま渡す
 *   2. 全部のコンテナの status_code が FINISHED になるのを待つ。Cron は 5 分おきなので、
 *      ここでは待たずに次の回へ回す。揃ってから出すのは、1 本目だけ先に出て間が空くのを防ぐため
 *   3. 順に media_publish で公開する
 *
 * ストーリーには本文を付けられず、リンクのスタンプも API からは貼れない（公式の制限）。投稿文は使わない。
 *
 * 自分のアカウントにだけ出すので、アプリ審査もビジネス認証も要らない（Standard Access）。
 * プロアカウント（ビジネス / クリエイター）であること。
 */

const GRAPH = "https://graph.instagram.com";
const TOKEN_KEY = "instagram-token";

/** これだけ待っても処理が終わらなければ、失敗として作り直す。コンテナは 24 時間で失効する */
const GIVE_UP_AFTER_MS = 60 * 60 * 1000;
/** トークンは 60 日で切れる。余裕を持って週に 1 度は更新する。発行から 24 時間は更新できない */
const REFRESH_EVERY_MS = 7 * 24 * 60 * 60 * 1000;

interface State {
  userId: string;
  createdAt: number;
  /** 分けた動画 1 本ごとのコンテナ。空なら、作り直しが要る */
  containers: string[];
  /** もう公開した本数。失敗してやり直すとき、ここから続ける */
  published: number;
  /** 1 本目の URL */
  url: string | null;
}

interface StoredToken {
  token: string;
  refreshedAt: number;
  /** どの secret から始めたか。発行し直した secret が入ったら、覚えているほうを捨てる */
  origin?: string;
}

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const json = (await res.json().catch(() => ({}))) as T & { error?: { message?: string; code?: number } };
  if (!res.ok || json.error) {
    const detail = json.error?.message ?? `HTTP ${res.status}`;
    // 190 はトークンが無効。放置して切れたトークンは更新できず、人が発行し直すしかない
    const hint = json.error?.code === 190 ? "（トークンが無効です。発行し直してください）" : "";
    throw new Error(`Instagram: ${detail}${hint}`);
  }
  return json;
}

async function fingerprint(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * いま使うトークン。置き場（KV の SHOW_SECRETS）があれば、古くなっていたら更新して書き戻す。
 *
 * 更新に失敗しても、手元のトークンがまだ生きていれば投稿はできる。更新の失敗で投稿まで
 * 止めない。ただし黙ってもいない（ログに残す）。
 */
export async function instagramToken(env: Env, now = Date.now()): Promise<string> {
  const secret = env.INSTAGRAM_ACCESS_TOKEN;
  if (!secret) throw new Error("Instagram のトークン（INSTAGRAM_ACCESS_TOKEN）がありません");
  const kv = env.SHOW_SECRETS;
  if (!kv) return secret;

  const origin = await fingerprint(secret);
  const stored = await kv.get<StoredToken>(TOKEN_KEY, "json");

  // 何も無いか、secret が入れ替わっていれば、secret のトークンを「いま発行された」ものとして覚える
  if (!stored || stored.origin !== origin) {
    await kv.put(TOKEN_KEY, JSON.stringify({ token: secret, refreshedAt: now, origin } satisfies StoredToken));
    return secret;
  }
  if (now - stored.refreshedAt < REFRESH_EVERY_MS) return stored.token;

  try {
    const fresh = await call<{ access_token: string }>(
      `${GRAPH}/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(stored.token)}`
    );
    await kv.put(
      TOKEN_KEY,
      JSON.stringify({ token: fresh.access_token, refreshedAt: now, origin } satisfies StoredToken)
    );
    return fresh.access_token;
  } catch (e) {
    console.error(`[instagram] トークンを更新できませんでした: ${e instanceof Error ? e.message : e}`);
    return stored.token;
  }
}

const form = (fields: Record<string, string>) => ({
  method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(fields).toString(),
});

/** 分けた動画の公開 URL。順番どおり */
function storyUrls(ctx: PostContext): string[] {
  const version = ctx.clip.versions[ctx.clip.versions.length - 1];
  const count = version?.storyParts ?? 0;
  if (count === 0) {
    throw new Error("Instagram: ストーリー用の動画がありません（60 秒以内に分けた story-1.mp4 が要ります）");
  }
  const dir = ctx.videoUrl.slice(0, ctx.videoUrl.lastIndexOf("/"));
  return Array.from({ length: count }, (_, i) => `${dir}/story-${i + 1}.mp4`);
}

/** まだ公開していない本のコンテナを作る。公開済みのところは空文字で埋めて、番号を揃える */
async function createContainers(urls: string[], published: number, userId: string, token: string): Promise<string[]> {
  const containers: string[] = [];
  for (const [i, url] of urls.entries()) {
    if (i < published) {
      containers.push("");
      continue;
    }
    const { id } = await call<{ id: string }>(
      `${GRAPH}/${userId}/media`,
      form({ media_type: "STORIES", video_url: url, access_token: token })
    );
    containers.push(id);
  }
  return containers;
}

export const postClipToInstagram: Poster = async (ctx): Promise<PostResult> => {
  const previous = ctx.state as State | undefined;
  const urls = storyUrls(ctx);
  const token = await instagramToken(ctx.env);

  if (!previous || previous.containers.length === 0) {
    const published = previous?.published ?? 0;
    try {
      const userId =
        previous?.userId ??
        (await call<{ user_id: string }>(`${GRAPH}/me?fields=user_id&access_token=${encodeURIComponent(token)}`))
          .user_id;
      const containers = await createContainers(urls, published, userId, token);
      const state: State = { userId, createdAt: Date.now(), containers, published, url: previous?.url ?? null };
      return { done: false, state };
    } catch (e) {
      if (previous) throw new PartialPostError(e, previous);
      throw e;
    }
  }

  const state: State = { ...previous, containers: [...previous.containers] };
  try {
    const statuses: string[] = [];
    for (const id of state.containers.slice(state.published)) {
      const status = await call<{ status_code: string; status?: string }>(
        `${GRAPH}/${id}?fields=status_code,status&access_token=${encodeURIComponent(token)}`
      );
      if (status.status_code === "ERROR" || status.status_code === "EXPIRED") {
        throw new Error(`Instagram: 動画の処理に失敗しました（${status.status ?? status.status_code}）`);
      }
      statuses.push(status.status_code);
    }
    if (statuses.some((s) => s !== "FINISHED" && s !== "PUBLISHED")) {
      if (Date.now() - state.createdAt > GIVE_UP_AFTER_MS) {
        throw new Error("Instagram: 動画の処理が 1 時間たっても終わりません");
      }
      return { done: false, state };
    }

    for (const status of statuses) {
      // PUBLISHED は、前の回が公開までは済ませたのに、結果を残す前に落ちた場合。
      // もう一度公開すると二重に出る
      if (status !== "PUBLISHED") {
        const media = await call<{ id: string }>(
          `${GRAPH}/${state.userId}/media_publish`,
          form({ creation_id: state.containers[state.published], access_token: token })
        );
        if (state.url === null) {
          const link = await call<{ permalink?: string }>(
            `${GRAPH}/${media.id}?fields=permalink&access_token=${encodeURIComponent(token)}`
          ).catch(() => ({ permalink: undefined }));
          state.url = link.permalink ?? null;
        }
      }
      state.published += 1;
    }
    return { done: true, url: state.url };
  } catch (e) {
    // 1 本でも出ていたら、やり直しで同じものを二重に出さないよう、どこまで出たかを残す
    if (state.published > 0) throw new PartialPostError(e, { ...state, containers: [] } satisfies State);
    throw e;
  }
};
