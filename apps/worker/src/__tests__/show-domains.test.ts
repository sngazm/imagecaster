import { afterEach, describe, it, expect, vi } from "vitest";
import { env } from "cloudflare:test";
import { shows } from "../routes/shows";
import { envForShow, getShows } from "../services/shows";
import { clearShowHostCache, handleShowHost } from "../services/showDomains";
import type { Env } from "../types";

/** サブドメインで出す設定を入れた env */
const domainEnv = (): Env => ({
  ...(env as unknown as Env),
  SHOW_DOMAIN: "image.club",
  WEBSITE_URL: "https://cast.image.club",
  CLOUDFLARE_API_TOKEN: "test-token",
});

const UNUSED_PAGE = "<html><title>無効なURLです</title></html>";

interface Call {
  url: string;
  method: string;
  body?: unknown;
  auth?: string | null;
}

/**
 * 外への通信を差し替える。Cloudflare の API（ゾーン・route）と、ホストが空いているかの確認と、
 * Pages への取り次ぎを 1 つの fetch で受ける
 */
function stubNetwork(options: {
  routes?: { id: string; pattern: string }[];
  hostPages?: Record<string, string>;
  routeError?: { code: number; message: string };
  pages?: (url: URL, init: RequestInit) => Response;
} = {}) {
  const calls: Call[] = [];
  const routes = options.routes ?? [];

  vi.stubGlobal("fetch", async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    calls.push({
      url: url.toString(),
      method,
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      auth: headers.get("authorization"),
    });

    if (url.hostname === "api.cloudflare.com") {
      if (url.pathname.endsWith("/zones")) {
        return Response.json({ success: true, result: [{ id: "zone-1" }] });
      }
      if (url.pathname.endsWith("/workers/routes") && method === "POST") {
        if (options.routeError) {
          return Response.json({ success: false, errors: [options.routeError] }, { status: 403 });
        }
        const body = JSON.parse(init.body as string) as { pattern: string };
        routes.push({ id: `route-${routes.length + 1}`, pattern: body.pattern });
        return Response.json({ success: true, result: routes[routes.length - 1] });
      }
      if (url.pathname.endsWith("/workers/routes")) {
        return Response.json({ success: true, result: routes });
      }
      if (method === "DELETE") {
        const id = url.pathname.split("/").pop();
        const at = routes.findIndex((r) => r.id === id);
        if (at >= 0) routes.splice(at, 1);
        return Response.json({ success: true, result: { id } });
      }
    }

    if (url.hostname === "cast.image.club" && options.pages) return options.pages(url, init);

    // ホストが空いているかの確認
    return new Response(options.hostPages?.[url.hostname] ?? UNUSED_PAGE, { status: 200 });
  });

  return { calls, routes };
}

const post = (body: unknown) => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

afterEach(() => {
  vi.unstubAllGlobals();
  clearShowHostCache();
});

describe("番組をサブドメインで出す", () => {
  it("作ると、そのホストだけを Worker に向ける route が足され、URL がサブドメインになる", async () => {
    const net = stubNetwork();
    const e = domainEnv();

    const res = await shows.request("/", post({ id: "lab", title: "実験" }), e);
    expect(res.status).toBe(201);
    const show = (await res.json()) as { websiteUrl: string; feedUrl: string; warning?: string };
    expect(show.websiteUrl).toBe("https://lab.image.club");
    expect(show.feedUrl).toBe("https://lab.image.club/feed.xml");
    expect(show.warning).toBeUndefined();

    expect(net.routes).toEqual([{ id: "route-1", pattern: "lab.image.club/*" }]);
    const created = net.calls.find((c) => c.method === "POST" && c.url.includes("/workers/routes"));
    expect(created?.body).toEqual({ pattern: "lab.image.club/*", script: "imagecaster-api" });
    expect(created?.auth).toBe("Bearer test-token");

    // 一覧にホストが残り、公開サイトのビルドと番組の env がそれを使う
    const [entry] = (await getShows(e)).shows;
    expect(entry.host).toBe("lab.image.club");
    expect(envForShow(e, entry).WEBSITE_URL).toBe("https://lab.image.club");
    const index = (await (await e.R2_BUCKET.get("shows/lab/index.json"))!.json()) as {
      podcast: { websiteUrl: string };
    };
    expect(index.podcast.websiteUrl).toBe("https://lab.image.club");
  });

  it("すでに何かが動いているホストと、このシステムが使っている名前では作らない", async () => {
    const net = stubNetwork({ hostPages: { "blog.image.club": "<html>誰かのブログ</html>" } });
    const e = domainEnv();

    const taken = await shows.request("/", post({ id: "blog", title: "x" }), e);
    expect(taken.status).toBe(409);
    for (const id of ["cast", "caster", "cast-bucket", "www"]) {
      expect((await shows.request("/", post({ id, title: "x" }), e)).status, id).toBe(400);
    }

    expect((await getShows(e)).shows).toEqual([]);
    expect(net.routes).toEqual([]);
  });

  it("空いているか確かめられないときは作らない", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new Error("network down");
    });
    const res = await shows.request("/", post({ id: "lab", title: "x" }), domainEnv());
    expect(res.status).toBe(409);
  });

  it("route を足せなくても番組は作り、開けないことを知らせる", async () => {
    stubNetwork({ routeError: { code: 10000, message: "Authentication error" } });
    const e = domainEnv();

    const res = await shows.request("/", post({ id: "lab", title: "実験" }), e);
    expect(res.status).toBe(201);
    const show = (await res.json()) as { warning?: string };
    expect(show.warning).toContain("Authentication error");
    expect((await getShows(e)).shows).toHaveLength(1);
  });

  it("廃止すると route も消える。ほかの route には触らない", async () => {
    const net = stubNetwork({ routes: [{ id: "api", pattern: "caster.image.club/api/*" }] });
    const e = domainEnv();
    await shows.request("/", post({ id: "lab", title: "実験" }), e);
    expect(net.routes).toHaveLength(2);

    const res = await shows.request("/lab?confirm=lab", { method: "DELETE" }, e);
    expect(res.status).toBe(200);
    expect(net.routes).toEqual([{ id: "api", pattern: "caster.image.club/api/*" }]);
  });

  it("SHOW_DOMAIN が無ければ今までどおりパスで出し、外へは何も聞かない", async () => {
    const net = stubNetwork();
    const e = { ...domainEnv(), SHOW_DOMAIN: "" };

    const res = await shows.request("/", post({ id: "lab", title: "実験" }), e);
    const show = (await res.json()) as { websiteUrl: string };
    expect(show.websiteUrl).toBe("https://cast.image.club/lab");
    expect((await getShows(e)).shows[0].host).toBeUndefined();
    expect(net.calls).toEqual([]);
  });
});

describe("番組のホストに来た要求", () => {
  async function setup(pages: (url: URL, init: RequestInit) => Response) {
    const e = domainEnv();
    stubNetwork();
    await shows.request("/", post({ id: "lab", title: "実験" }), e);
    vi.unstubAllGlobals();
    return { e, net: stubNetwork({ pages }) };
  }

  it("Pages にあるその番組のページへ渡す", async () => {
    const { e, net } = await setup((url) => new Response(`page ${url.pathname}${url.search}`));

    const res = await handleShowHost(new Request("https://lab.image.club/episodes/1/?x=1"), e);
    expect(await res!.text()).toBe("page /_shows/lab/episodes/1/?x=1");

    const feed = await handleShowHost(new Request("https://lab.image.club/feed.xml"), e);
    expect(await feed!.text()).toBe("page /_shows/lab/feed.xml");
    expect(net.calls.every((c) => c.url.startsWith("https://cast.image.club/_shows/lab/"))).toBe(true);
  });

  it("Pages の転送を、番組のホストから見た場所に直す", async () => {
    const { e } = await setup(
      (url) => new Response(null, { status: 308, headers: { Location: `${url.pathname}/` } })
    );
    const res = await handleShowHost(new Request("https://lab.image.club/about"), e);
    expect(res!.status).toBe(308);
    expect(res!.headers.get("location")).toBe("/about/");
  });

  it("読む以外の要求は受けない", async () => {
    const { e, net } = await setup(() => new Response("x"));
    const res = await handleShowHost(new Request("https://lab.image.club/api/episodes", { method: "POST" }), e);
    expect(res!.status).toBe(405);
    expect(net.calls).toEqual([]);
  });

  it("番組でないホスト（管理画面・無い番組）は素通しして API に任せる", async () => {
    const { e } = await setup(() => new Response("x"));
    expect(await handleShowHost(new Request("https://caster.image.club/api/episodes"), e)).toBeNull();
    expect(await handleShowHost(new Request("https://nope.image.club/"), e)).toBeNull();
    expect(await handleShowHost(new Request("https://a.lab.image.club/"), e)).toBeNull();
    expect(await handleShowHost(new Request("https://lab.example.com/"), e)).toBeNull();
  });

  it("SHOW_DOMAIN が無ければ何もしない", async () => {
    const { e } = await setup(() => new Response("x"));
    expect(await handleShowHost(new Request("https://lab.image.club/"), { ...e, SHOW_DOMAIN: "" })).toBeNull();
  });
});
