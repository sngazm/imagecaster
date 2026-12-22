import type { Env, ShowEntry } from "../types";
import { findShow } from "./shows";

/**
 * あとから作った番組をサブドメインで出す（{番組ID}.{SHOW_DOMAIN}）
 *
 * 公開サイトは Cloudflare Pages にあり、Pages にはワイルドカードのドメインを付けられない。
 * 代わりに、番組を作ったときにその番組のホストだけをこの Worker に向ける route を
 * Cloudflare の API で足し、来た要求を Pages にあるその番組のページ（/_shows/{id}/）へ渡す。
 * 廃止で route を消す。
 *
 * `*.{SHOW_DOMAIN}` を丸ごと Worker に通す方法は採らない。同じドメインのほかのサイトや
 * 音声の配信まで Worker を経由することになり、Worker の不具合が全部に響く。
 *
 * SHOW_DOMAIN が無ければ何もしない。番組は今までどおり {WEBSITE_URL}/{番組ID}/ に出る。
 */

const CF_API = "https://api.cloudflare.com/client/v4";

/** route の行き先にする Worker の名前（wrangler.toml の name） */
const DEFAULT_WORKER_NAME = "imagecaster-api";

/** Pages の中で、サブドメインで出す番組のページを置く場所 */
export const SHOW_SITE_DIR = "_shows";

/**
 * まだ誰も使っていないサブドメインに来たときに、元のサーバーが返すページの目印
 *
 * image.club はワイルドカードの DNS で、名前の付いていないサブドメインもこのページを
 * 200 で返す。これが返ってくるうちは空いている。別の中身が返るなら、すでに何かが動いている。
 */
const UNUSED_HOST_MARKER = "無効なURLです";

/**
 * サブドメインとして使わせない名前
 *
 * このシステム自身が使っているものと、メールや DNS でよく使われるもの。ここに無くても、
 * すでに何かが動いているホストは作る前に確かめて断る（isHostInUse）。
 */
const RESERVED_HOSTS = new Set([
  "cast",
  "caster",
  "cast-bucket",
  "cast-bucket-dev",
  "www",
  "mail",
  "smtp",
  "pop",
  "imap",
  "ftp",
  "ns1",
  "ns2",
  "mx",
  "autoconfig",
  "autodiscover",
]);

export function showDomain(env: Env): string | null {
  const domain = env.SHOW_DOMAIN?.trim().toLowerCase();
  return domain ? domain : null;
}

/** この番組を出すホスト。サブドメインで出さない設定なら null */
export function hostForNewShow(env: Env, id: string): string | null {
  const domain = showDomain(env);
  return domain ? `${id}.${domain}` : null;
}

export function validateShowHost(env: Env, id: string): string | null {
  if (!showDomain(env)) return null;
  if (RESERVED_HOSTS.has(id)) {
    return `"${id}" はすでに使っているサブドメインと重なるので使えません`;
  }
  return null;
}

/**
 * そのホストで、すでに何かが動いているか
 *
 * 動いているサイトの前に route を置くと、そのサイトを番組のページで隠してしまう。
 * 確かめられなかったとき（通信の失敗）は動いているものとして断る。作り直せば済む。
 */
export async function isHostInUse(host: string): Promise<boolean> {
  try {
    const res = await fetch(`https://${host}/`, { redirect: "manual" });
    if (res.status >= 300 && res.status < 400) return true;
    const body = await res.text();
    if (!res.ok) return false;
    return !body.includes(UNUSED_HOST_MARKER);
  } catch (err) {
    console.error(`[shows] ${host} が空いているか確かめられなかった:`, err);
    return true;
  }
}

// ---------------------------------------------------------------------------
// route の登録・削除
// ---------------------------------------------------------------------------

export type RouteResult = { ok: true } | { ok: false; error: string };

interface CfResponse<T> {
  success: boolean;
  errors?: { code: number; message: string }[];
  result?: T;
}

async function cf<T>(env: Env, path: string, init: RequestInit = {}): Promise<CfResponse<T>> {
  const res = await fetch(`${CF_API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}`,
      "Content-Type": "application/json",
    },
  });
  try {
    return (await res.json()) as CfResponse<T>;
  } catch {
    return { success: false, errors: [{ code: res.status, message: `HTTP ${res.status}` }] };
  }
}

function describeErrors(res: CfResponse<unknown>): string {
  return (res.errors ?? []).map((e) => `${e.message} (${e.code})`).join(", ") || "不明なエラー";
}

async function zoneId(env: Env, domain: string): Promise<string | null> {
  const res = await cf<{ id: string }[]>(env, `/zones?name=${encodeURIComponent(domain)}`);
  return res.success ? (res.result?.[0]?.id ?? null) : null;
}

const routePattern = (host: string) => `${host}/*`;

/** route がすでにあるときの Cloudflare のエラーコード */
const ROUTE_EXISTS = 10020;

/** 番組のホストをこの Worker に向ける。すでに向いていれば何もしない */
export async function registerShowRoute(env: Env, host: string): Promise<RouteResult> {
  const domain = showDomain(env);
  if (!domain) return { ok: false, error: "SHOW_DOMAIN が設定されていません" };
  if (!env.CLOUDFLARE_API_TOKEN) {
    return { ok: false, error: "CLOUDFLARE_API_TOKEN が設定されていません" };
  }
  try {
    const zone = await zoneId(env, domain);
    if (!zone) return { ok: false, error: `${domain} のゾーンが見つかりません（トークンの権限）` };

    const res = await cf(env, `/zones/${zone}/workers/routes`, {
      method: "POST",
      body: JSON.stringify({
        pattern: routePattern(host),
        script: env.WORKER_NAME || DEFAULT_WORKER_NAME,
      }),
    });
    if (res.success || res.errors?.some((e) => e.code === ROUTE_EXISTS)) return { ok: true };
    return { ok: false, error: describeErrors(res) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** 番組のホストの route を消す。無ければ何もしない */
export async function removeShowRoute(env: Env, host: string): Promise<RouteResult> {
  const domain = showDomain(env);
  if (!domain || !env.CLOUDFLARE_API_TOKEN) {
    return { ok: false, error: "SHOW_DOMAIN か CLOUDFLARE_API_TOKEN が設定されていません" };
  }
  try {
    const zone = await zoneId(env, domain);
    if (!zone) return { ok: false, error: `${domain} のゾーンが見つかりません（トークンの権限）` };

    const list = await cf<{ id: string; pattern: string }[]>(env, `/zones/${zone}/workers/routes`);
    if (!list.success) return { ok: false, error: describeErrors(list) };

    const route = list.result?.find((r) => r.pattern === routePattern(host));
    if (!route) return { ok: true };

    const res = await cf(env, `/zones/${zone}/workers/routes/${route.id}`, { method: "DELETE" });
    return res.success ? { ok: true } : { ok: false, error: describeErrors(res) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// ---------------------------------------------------------------------------
// 番組のホストに来た要求を、Pages にあるその番組のページへ渡す
// ---------------------------------------------------------------------------

/** 番組があるかを毎回 R2 に聞かないための控え。廃止が効くまでの遅れはこの長さ */
const SHOW_CACHE_MS = 30_000;
const showCache = new Map<string, { show: ShowEntry | null; at: number }>();

async function cachedShow(env: Env, id: string): Promise<ShowEntry | null> {
  const hit = showCache.get(id);
  if (hit && Date.now() - hit.at < SHOW_CACHE_MS) return hit.show;
  const show = await findShow(env, id);
  showCache.set(id, { show, at: Date.now() });
  return show;
}

/** テスト用: 控えを捨てる */
export function clearShowHostCache(): void {
  showCache.clear();
}

/** Pages に渡す要求ヘッダー。条件つきの取得と Range だけ通す */
const FORWARD_HEADERS = ["accept", "accept-language", "if-none-match", "if-modified-since", "range"];

/**
 * 番組のホストに来た要求なら応答を返す。そうでなければ null（ふつうの API として扱う）
 *
 * {番組ID}.{SHOW_DOMAIN}/path → {WEBSITE_URL}/_shows/{番組ID}/path
 */
export async function handleShowHost(request: Request, env: Env): Promise<Response | null> {
  const domain = showDomain(env);
  if (!domain || !env.WEBSITE_URL) return null;

  const url = new URL(request.url);
  const host = url.hostname.toLowerCase();
  if (!host.endsWith(`.${domain}`)) return null;

  const id = host.slice(0, -(domain.length + 1));
  // 番組のホストは 1 段だけ。管理画面のホスト（/api の route）もここを通るので、番組でなければ素通し
  if (id.includes(".") || RESERVED_HOSTS.has(id)) return null;
  const show = await cachedShow(env, id);
  if (!show || show.host !== host) return null;

  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
  }

  const origin = env.WEBSITE_URL.replace(/\/$/, "");
  const prefix = `/${SHOW_SITE_DIR}/${id}`;
  const headers = new Headers();
  for (const name of FORWARD_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }

  const upstream = await fetch(`${origin}${prefix}${url.pathname}${url.search}`, {
    method: request.method,
    headers,
    redirect: "manual",
  });

  // Pages は /about → /about/ のように自分の場所で転送を返す。番組のホストから見た場所に直す
  const responseHeaders = new Headers(upstream.headers);
  const location = responseHeaders.get("location");
  if (location) {
    let next = location.startsWith(origin) ? location.slice(origin.length) : location;
    if (next === prefix) next = "/";
    else if (next.startsWith(`${prefix}/`)) next = next.slice(prefix.length);
    responseHeaders.set("location", next);
  }

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  });
}
