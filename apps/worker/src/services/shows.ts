import type { Env, PodcastIndex, ShowEntry, ShowsIndex } from "../types";

/**
 * 番組を増やす
 *
 * もとからある番組（Image Cast）は R2 の直下に置いたまま動かさない。RSS も音声も、いまの
 * URL のまま出続ける。あとから作る番組だけを `shows/{id}/` の下に、直下と同じ構造で置く。
 *
 * 既存の処理は `env.R2_BUCKET` に `index.json` や `episodes/...` という鍵でそのまま
 * 読み書きしている。番組ごとに書き分ける代わりに、鍵の頭に `shows/{id}/` を付ける
 * バケットと、番組の URL を入れた env を作って渡す（envForShow）。処理の側は、自分が
 * どの番組を扱っているかを知らなくてよい。
 */

const SHOWS_KEY = "shows.json";
const SHOWS_PREFIX = "shows/";

/**
 * 番組 ID に使えないもの
 *
 * 番組 ID は公開サイトのパス（cast.image.club/{id}/）になる。もとからある番組のページや
 * 置き場所と同じ名前を許すと、どちらかが見えなくなる。
 */
const RESERVED_IDS = new Set([
  "about",
  "admin",
  "api",
  "assets",
  "clips",
  "default",
  "editing",
  "episodes",
  "events",
  "feed",
  "fonts",
  "images",
  "og",
  "page",
  "pagefind",
  "search",
  "shows",
  "transcripts",
]);

/** 英小文字で始まり、英小文字・数字・ハイフン。2〜32 文字。ハイフンで終わらない */
const ID_PATTERN = /^[a-z][a-z0-9-]{0,30}[a-z0-9]$/;

export function validateShowId(id: unknown): string | null {
  if (typeof id !== "string" || !ID_PATTERN.test(id)) {
    return "id は英小文字で始まる 2〜32 文字（英小文字・数字・ハイフン）にしてください";
  }
  if (RESERVED_IDS.has(id)) {
    return `"${id}" は公開サイトのパスと重なるので使えません`;
  }
  return null;
}

/**
 * 番組をまたいでエピソードを指す名前: 「番組ID~エピソードID」
 *
 * 文字起こしマシンのように全番組を相手にするものが、番組ごとに URL を組み替えずに済むよう、
 * /api/episodes/{番組ID}~{エピソードID}/... でその番組のエピソードに届くようにしてある。
 * 番組 ID にもエピソードの slug にも ~ は入らない。
 */
const REF_SEPARATOR = "~";

export function episodeRef(showId: string, episodeId: string): string {
  return `${showId}${REF_SEPARATOR}${episodeId}`;
}

export function parseEpisodeRef(ref: string): { showId: string; episodeId: string } | null {
  const at = ref.indexOf(REF_SEPARATOR);
  if (at <= 0 || at === ref.length - 1) return null;
  return { showId: ref.slice(0, at), episodeId: ref.slice(at + 1) };
}

export function showPrefix(id: string): string {
  return `${SHOWS_PREFIX}${id}/`;
}

/** 鍵が、あとから作った番組の持ち物かどうか（直下の番組を丸ごと消すときに避ける） */
export function isShowsKey(key: string): boolean {
  return key === SHOWS_KEY || key.startsWith(SHOWS_PREFIX);
}

export async function getShows(env: Env): Promise<ShowsIndex> {
  const obj = await env.R2_BUCKET.get(SHOWS_KEY);
  if (!obj) return { shows: [] };
  try {
    const data = (await obj.json()) as ShowsIndex;
    return { shows: Array.isArray(data?.shows) ? data.shows : [] };
  } catch {
    return { shows: [] };
  }
}

async function saveShows(env: Env, index: ShowsIndex): Promise<void> {
  await env.R2_BUCKET.put(SHOWS_KEY, JSON.stringify(index, null, 2), {
    httpMetadata: { contentType: "application/json" },
  });
}

export async function findShow(env: Env, id: string): Promise<ShowEntry | null> {
  const { shows } = await getShows(env);
  return shows.find((s) => s.id === id) ?? null;
}

// ---------------------------------------------------------------------------
// 番組用のバケットと env
// ---------------------------------------------------------------------------

/** 返ってきた R2 のオブジェクトの key から、付けた頭を外して見せる */
function unprefixed<T extends { key: string }>(obj: T, prefix: string): T {
  return new Proxy(obj, {
    get(target, prop) {
      if (prop === "key") {
        return target.key.startsWith(prefix) ? target.key.slice(prefix.length) : target.key;
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * 鍵の頭に prefix を付けて読み書きするバケット
 *
 * Worker が使っている get / head / put / delete / list だけを通す。list の結果は頭を外して
 * 返すので、呼ぶ側には直下のバケットと同じに見える。
 */
export function scopeBucket(bucket: R2Bucket, prefix: string): R2Bucket {
  const k = (key: string) => `${prefix}${key}`;

  const scoped = {
    async get(key: string, options?: R2GetOptions) {
      const obj = await bucket.get(k(key), options as R2GetOptions);
      return obj ? unprefixed(obj, prefix) : null;
    },
    async head(key: string) {
      const obj = await bucket.head(k(key));
      return obj ? unprefixed(obj, prefix) : null;
    },
    async put(key: string, value: Parameters<R2Bucket["put"]>[1], options?: R2PutOptions) {
      const obj = await bucket.put(k(key), value, options);
      return obj ? unprefixed(obj, prefix) : obj;
    },
    async delete(keys: string | string[]) {
      await bucket.delete(Array.isArray(keys) ? keys.map(k) : k(keys));
    },
    async list(options: R2ListOptions = {}) {
      const listed = await bucket.list({
        ...options,
        prefix: k(options.prefix ?? ""),
        ...(options.startAfter ? { startAfter: k(options.startAfter) } : {}),
      });
      return {
        ...listed,
        objects: listed.objects.map((o) => unprefixed(o, prefix)),
        delimitedPrefixes: listed.delimitedPrefixes.map((p) =>
          p.startsWith(prefix) ? p.slice(prefix.length) : p
        ),
      };
    },
    createMultipartUpload() {
      throw new Error("番組用のバケットでは multipart upload を使っていない");
    },
    resumeMultipartUpload() {
      throw new Error("番組用のバケットでは multipart upload を使っていない");
    },
  };

  return scoped as unknown as R2Bucket;
}

/**
 * 番組用の env
 *
 * 置き場所と URL を番組のものにし、外へ投稿するための鍵は外す。
 *
 * Worker の secret は全体で 1 組しかなく、どれも Image Cast のアカウントのもの。付けたまま
 * 渡すと、実験の番組の公開や切り抜きが Image Cast の Bluesky・Discord・Instagram に出てしまう。
 * 番組に鍵が登録してあれば（secrets）それを使い、無ければその番組は外へ何も出さない。
 * メインエージェント（収録から編集までの流れ）も Image Cast のものなので、起こさない。
 */
export function envForShow(env: Env, show: ShowEntry, secrets: ShowSecrets = {}): Env {
  const prefix = showPrefix(show.id);
  return {
    ...env,
    SHOW_ID: show.id,
    R2_BUCKET: scopeBucket(env.R2_BUCKET, prefix),
    R2_KEY_PREFIX: prefix,
    R2_PUBLIC_URL: `${env.R2_PUBLIC_URL}/${SHOWS_PREFIX}${show.id}`,
    WEBSITE_URL: show.host ? `https://${show.host}` : `${env.WEBSITE_URL}/${show.id}`,
    PODCAST_TITLE: show.title,
    // 番組に鍵が登録してあれば、その番組のものを使う。無ければ外す（Image Cast の鍵は渡さない）
    BLUESKY_IDENTIFIER: secrets.BLUESKY_IDENTIFIER || undefined,
    BLUESKY_PASSWORD: secrets.BLUESKY_PASSWORD || undefined,
    DISCORD_WEBHOOK_URL: secrets.DISCORD_WEBHOOK_URL || undefined,
    INSTAGRAM_ACCESS_TOKEN: secrets.INSTAGRAM_ACCESS_TOKEN || undefined,
    // Patreon の Webhook は Worker 全体で 1 つの入口。番組ごとには受けない
    PATREON_WEBHOOK_SECRET: undefined,
    // Instagram のトークンを更新して覚えておく置き場。番組のぶんは無い（切れたら登録し直す）
    CLIP_SECRETS: undefined,
    SHOW_SECRETS: undefined,
    AGENT_FIRE_URL: undefined,
    AGENT_FIRE_TOKEN: undefined,
  };
}

/** 鍵を読んで、番組用の env を作る。Cron や API が番組を扱うときはこれを通す */
export async function loadShowEnv(env: Env, show: ShowEntry): Promise<Env> {
  return envForShow(env, show, await getShowSecrets(env, show.id));
}

// ---------------------------------------------------------------------------
// 番組ごとの外部連携の鍵
// ---------------------------------------------------------------------------

/** 番組ごとに登録できる鍵 */
export const SHOW_SECRET_KEYS = [
  "BLUESKY_IDENTIFIER",
  "BLUESKY_PASSWORD",
  "DISCORD_WEBHOOK_URL",
  "INSTAGRAM_ACCESS_TOKEN",
] as const;

export type ShowSecretKey = (typeof SHOW_SECRET_KEYS)[number];
export type ShowSecrets = Partial<Record<ShowSecretKey, string>>;

/** 値を見せてよいもの（アカウントの名前で、鍵ではない） */
const VISIBLE_KEYS: ReadonlySet<ShowSecretKey> = new Set(["BLUESKY_IDENTIFIER"]);

const secretsKey = (id: string) => `shows/${id}`;

/**
 * 番組の鍵を読む。置き場（KV）が無い・読めないときは空。
 *
 * 読めないせいで公開や API まで止めない。鍵が無ければ、その番組が外へ出さないだけで済む。
 */
export async function getShowSecrets(env: Env, id: string): Promise<ShowSecrets> {
  if (!env.SHOW_SECRETS) return {};
  try {
    const stored = await env.SHOW_SECRETS.get<ShowSecrets>(secretsKey(id), "json");
    return stored && typeof stored === "object" ? stored : {};
  } catch (err) {
    console.error(`[shows] ${id} の鍵を読めなかった:`, err);
    return {};
  }
}

/**
 * 鍵を足す・差し替える・外す。値が null か空文字なら外す。触れなかった鍵はそのまま
 */
export async function updateShowSecrets(
  env: Env,
  id: string,
  changes: Partial<Record<ShowSecretKey, string | null>>
): Promise<ShowSecrets> {
  if (!env.SHOW_SECRETS) {
    throw new Error("鍵の置き場（SHOW_SECRETS）がありません");
  }
  const next: ShowSecrets = { ...(await getShowSecrets(env, id)) };
  for (const key of SHOW_SECRET_KEYS) {
    if (!(key in changes)) continue;
    const value = changes[key];
    if (typeof value === "string" && value.trim()) next[key] = value.trim();
    else delete next[key];
  }
  if (Object.keys(next).length === 0) {
    await env.SHOW_SECRETS.delete(secretsKey(id));
  } else {
    await env.SHOW_SECRETS.put(secretsKey(id), JSON.stringify(next));
  }
  return next;
}

/** 画面に返す形。鍵そのものは返さない（登録してあるかどうかだけ） */
export function describeShowSecrets(
  secrets: ShowSecrets
): Record<ShowSecretKey, { set: boolean; value?: string }> {
  const out = {} as Record<ShowSecretKey, { set: boolean; value?: string }>;
  for (const key of SHOW_SECRET_KEYS) {
    const value = secrets[key];
    out[key] = value
      ? { set: true, ...(VISIBLE_KEYS.has(key) ? { value } : {}) }
      : { set: false };
  }
  return out;
}

// ---------------------------------------------------------------------------
// 作る・廃止する
// ---------------------------------------------------------------------------

export type CreateShowResult =
  | { ok: true; show: ShowEntry }
  | { ok: false; status: 400 | 409; error: string };

export async function createShow(
  env: Env,
  input: { id: unknown; title: unknown; host?: string | null },
  now: Date = new Date()
): Promise<CreateShowResult> {
  const invalid = validateShowId(input.id);
  if (invalid) return { ok: false, status: 400, error: invalid };
  const id = input.id as string;

  const title = typeof input.title === "string" ? input.title.trim() : "";
  if (!title) return { ok: false, status: 400, error: "title は必須です" };

  const index = await getShows(env);
  if (index.shows.some((s) => s.id === id)) {
    return { ok: false, status: 409, error: `番組 "${id}" はすでにあります` };
  }

  const show: ShowEntry = {
    id,
    title,
    createdAt: now.toISOString(),
    ...(input.host ? { host: input.host } : {}),
  };

  // 公開サイトのビルドが読めるように、空の index.json を先に置く
  const showEnv = envForShow(env, show);
  const initial: PodcastIndex = {
    podcast: {
      title,
      description: "",
      author: "",
      email: "",
      language: "ja",
      category: "Technology",
      artworkUrl: "",
      websiteUrl: showEnv.WEBSITE_URL || "",
      explicit: false,
      applePodcastsId: null,
      applePodcastsAutoFetch: false,
      spotifyShowId: null,
      spotifyAutoFetch: false,
    },
    episodes: [],
  };
  await showEnv.R2_BUCKET.put("index.json", JSON.stringify(initial, null, 2), {
    httpMetadata: { contentType: "application/json" },
  });

  index.shows.push(show);
  await saveShows(env, index);
  return { ok: true, show };
}

/**
 * 番組を廃止する。`shows/{id}/` の下を全部消して、一覧から外す
 *
 * 一覧から外すのを先にする。消している途中で止まっても、Cron や API がこの番組を
 * 触りに行かない。残ったファイルは、同じ ID で作り直してもう一度廃止すれば消える。
 */
export async function deleteShow(
  env: Env,
  id: string
): Promise<{ deletedCount: number; show: ShowEntry } | null> {
  const index = await getShows(env);
  const show = index.shows.find((s) => s.id === id);
  if (!show) return null;

  index.shows = index.shows.filter((s) => s.id !== id);
  await saveShows(env, index);

  // 鍵も消す。同じ ID で作り直した番組が、前の番組のアカウントに投稿しないように
  if (env.SHOW_SECRETS) {
    await env.SHOW_SECRETS.delete(secretsKey(id));
  }

  const prefix = showPrefix(id);
  let deletedCount = 0;
  let cursor: string | undefined;
  do {
    const listed = await env.R2_BUCKET.list({ prefix, cursor, limit: 1000 });
    const keys = listed.objects.map((o) => o.key);
    if (keys.length > 0) {
      await env.R2_BUCKET.delete(keys);
      deletedCount += keys.length;
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);

  return { deletedCount, show };
}
