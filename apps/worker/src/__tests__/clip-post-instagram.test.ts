import { describe, it, expect, afterEach, vi } from "vitest";
import { env } from "cloudflare:test";
import { instagramToken, postClipToInstagram } from "../services/clip-post-instagram";
import { PartialPostError, type PostContext } from "../services/clip-posts";

/**
 * Instagram のストーリーへの投稿。向こうのサーバーは叩かず、やり取りの形を確かめる。
 *
 * 動画はこちらから送らない。公開 URL を渡して、向こうに取りに来てもらう。60 秒までしか
 * 出せないので、分けて置いてある story-1.mp4 … を順に出す。
 */
describe("Instagram への切り抜きの投稿", () => {
  afterEach(() => vi.unstubAllGlobals());

  const context = (state?: unknown, storyParts = 2): PostContext => ({
    env: { ...env, INSTAGRAM_ACCESS_TOKEN: "secret-token", SHOW_SECRETS: undefined },
    clip: {
      id: "c1",
      episodeId: "286",
      versions: [{ n: 1, createdAt: "", ...(storyParts && { storyParts }) }],
    } as unknown as PostContext["clip"],
    episode: { id: "286", storageKey: "k" } as PostContext["episode"],
    videoKey: "episodes/k/clips/c1/v1/portrait.mp4",
    videoUrl: "https://cast-bucket.example/episodes/k/clips/c1/v1/portrait.mp4",
    text: "基板を自作する話",
    state,
  });

  /** コンテナは cont1, cont2 … と増える。statuses は番号ごとの状態、failPublish は公開で失敗させるコンテナ */
  const stub = (statuses: Record<string, string> = {}, failPublish?: string) => {
    const calls: Array<{ url: URL; body: URLSearchParams }> = [];
    let made = 0;
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      const body = new URLSearchParams((init?.body as string) ?? "");
      calls.push({ url, body });
      const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
      if (url.pathname === "/me") return json({ user_id: "178" });
      if (url.pathname === "/178/media") return json({ id: `cont${++made}` });
      if (url.pathname.startsWith("/cont")) {
        return json({ status_code: statuses[url.pathname.slice(1)] ?? "FINISHED", status: "2207026" });
      }
      if (url.pathname === "/178/media_publish") {
        const id = body.get("creation_id")!;
        if (id === failPublish) return json({ error: { message: "try later", code: 2 } }, 500);
        return json({ id: `media-${id}` });
      }
      if (url.pathname.startsWith("/media-")) {
        return json({ permalink: `https://www.instagram.com/stories/me/${url.pathname.slice(7)}/` });
      }
      if (url.pathname === "/refresh_access_token") return json({ access_token: "fresh-token" });
      return json({ error: { message: "unknown", code: 100 } }, 400);
    });
    return calls;
  };
  const publishedIds = (calls: ReturnType<typeof stub>) =>
    calls.filter((c) => c.url.pathname.endsWith("media_publish")).map((c) => c.body.get("creation_id"));
  const waiting = (extra: Record<string, unknown> = {}) => ({
    userId: "178",
    createdAt: Date.now(),
    containers: ["cont1", "cont2"],
    published: 0,
    url: null,
    ...extra,
  });

  it("最初の回は、分けた本数ぶんのコンテナを作るだけ", async () => {
    const calls = stub();
    const result = await postClipToInstagram(context());

    expect(result).toMatchObject({ done: false, state: { containers: ["cont1", "cont2"], published: 0 } });
    const created = calls.filter((c) => c.url.pathname === "/178/media");
    expect(created[0].url.host).toBe("graph.instagram.com");
    expect(created.map((c) => c.body.get("media_type"))).toEqual(["STORIES", "STORIES"]);
    expect(created.map((c) => c.body.get("video_url")!.split("/v1/")[1])).toEqual(["story-1.mp4", "story-2.mp4"]);
    expect(publishedIds(calls)).toEqual([]);
  });

  it("分けた動画が無い版は、理由を添えて失敗にする", async () => {
    const calls = stub();
    await expect(postClipToInstagram(context(undefined, 0))).rejects.toThrow("ストーリー用の動画がありません");
    expect(calls).toHaveLength(0);
  });

  it("全部の処理が済んだら順に公開して、1 本目の URL を返す", async () => {
    const calls = stub();
    expect(await postClipToInstagram(context(waiting()))).toEqual({
      done: true,
      url: "https://www.instagram.com/stories/me/cont1/",
    });
    expect(publishedIds(calls)).toEqual(["cont1", "cont2"]);
  });

  it("1 本でも処理中なら、どれも公開せずに待つ。1 時間たっても終わらなければ失敗にする", async () => {
    const calls = stub({ cont2: "IN_PROGRESS" });
    expect((await postClipToInstagram(context(waiting()))).done).toBe(false);
    expect(publishedIds(calls)).toEqual([]);

    const old = waiting({ createdAt: Date.now() - 2 * 60 * 60 * 1000 });
    await expect(postClipToInstagram(context(old))).rejects.toThrow("1 時間");
  });

  it("処理に失敗したら、向こうの理由を添えて失敗にする", async () => {
    stub({ cont1: "ERROR" });
    await expect(postClipToInstagram(context(waiting()))).rejects.toThrow("2207026");
  });

  it("公開までは済んでいたものは、もう一度は公開しない", async () => {
    const calls = stub({ cont1: "PUBLISHED" });
    expect((await postClipToInstagram(context(waiting()))).done).toBe(true);
    expect(publishedIds(calls)).toEqual(["cont2"]);
  });

  it("2 本目で失敗しても、やり直しで 1 本目を二重に出さない", async () => {
    stub({}, "cont2");
    const error = await postClipToInstagram(context(waiting())).catch((e) => e);
    expect(error).toBeInstanceOf(PartialPostError);
    expect(error.state).toMatchObject({ published: 1, containers: [] });

    // 残りの 1 本だけコンテナを作り直して、続きから出す
    const calls = stub();
    const again = await postClipToInstagram(context(error.state));
    expect(calls.filter((c) => c.url.pathname === "/178/media").map((c) => c.body.get("video_url"))).toEqual([
      expect.stringContaining("story-2.mp4"),
    ]);
    if (again.done) throw new Error("まだ途中のはず");
    expect(await postClipToInstagram(context(again.state))).toEqual({
      done: true,
      url: "https://www.instagram.com/stories/me/cont1/",
    });
    expect(publishedIds(calls)).toHaveLength(1);
  });

  describe("トークン", () => {
    const kv = () => {
      const store = new Map<string, string>();
      return {
        store,
        get: async (key: string) => (store.has(key) ? JSON.parse(store.get(key)!) : null),
        put: async (key: string, value: string) => void store.set(key, value),
      } as unknown as KVNamespace & { store: Map<string, string> };
    };
    const WEEK = 7 * 24 * 60 * 60 * 1000;

    it("置き場が無ければ、secret のトークンをそのまま使う", async () => {
      const calls = stub();
      expect(await instagramToken({ ...env, INSTAGRAM_ACCESS_TOKEN: "secret-token", SHOW_SECRETS: undefined })).toBe("secret-token");
      expect(calls).toHaveLength(0);
    });

    it("置き場があれば、1 週間たったら更新して書き戻す", async () => {
      stub();
      const store = kv();
      const e = { ...env, INSTAGRAM_ACCESS_TOKEN: "secret-token", SHOW_SECRETS: store };

      expect(await instagramToken(e, 1000)).toBe("secret-token");
      expect(await instagramToken(e, 1000 + WEEK - 1)).toBe("secret-token");
      expect(await instagramToken(e, 1000 + WEEK + 1)).toBe("fresh-token");
      // 次からは secret ではなく、更新したほうを使う
      expect(await instagramToken(e, 1000 + WEEK + 2)).toBe("fresh-token");
    });

    it("発行し直した secret が入ったら、覚えているほうを捨ててそちらを使う", async () => {
      stub();
      const store = kv();
      await instagramToken({ ...env, INSTAGRAM_ACCESS_TOKEN: "expired", SHOW_SECRETS: store }, 1000);
      expect(await instagramToken({ ...env, INSTAGRAM_ACCESS_TOKEN: "reissued", SHOW_SECRETS: store }, 2000)).toBe(
        "reissued"
      );
    });

    it("更新に失敗しても、手元のトークンで投稿は続ける", async () => {
      vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: { message: "x" } }), { status: 400 }));
      const store = kv();
      const e = { ...env, INSTAGRAM_ACCESS_TOKEN: "secret-token", SHOW_SECRETS: store };
      await instagramToken(e, 1000);
      expect(await instagramToken(e, 1000 + WEEK + 1)).toBe("secret-token");
    });
  });
});
