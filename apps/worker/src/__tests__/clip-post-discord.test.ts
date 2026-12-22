import { describe, it, expect, afterEach, vi } from "vitest";
import { env } from "cloudflare:test";
import { buildClipMessage, postClipToDiscord, suppressEmbeds } from "../services/clip-post-discord";
import type { PostContext } from "../services/clip-posts";

/**
 * 切り抜きを Discord の番組チャンネルに出す。動画はファイルで上げず、R2 の URL を貼って
 * Discord に埋め込ませる。本文のエピソードの URL はカードにしない。
 */
describe("Discord への切り抜きの投稿", () => {
  afterEach(() => vi.unstubAllGlobals());

  const videoUrl = "https://r2.example/episodes/k/clips/c1/v1/landscape.mp4";
  const context = (webhook?: string): PostContext => ({
    env: { ...env, DISCORD_WEBHOOK_URL: webhook },
    clip: { id: "c1", episodeId: "295" } as PostContext["clip"],
    episode: { id: "295", storageKey: "k" } as PostContext["episode"],
    videoKey: "episodes/k/clips/c1/v1/landscape.mp4",
    videoUrl,
    text: "#295 DJ の話\nhttps://cast.image.club/episodes/295/",
    state: undefined,
  });

  it("本文の URL は <> で囲み、動画の URL だけを最後に裸で置く", () => {
    expect(buildClipMessage("#295 DJ の話\nhttps://cast.image.club/episodes/295/", videoUrl)).toBe(
      `#295 DJ の話\n<https://cast.image.club/episodes/295/>\n${videoUrl}`
    );
    // 既に囲まれているものは二重にしない
    expect(suppressEmbeds("見て <https://a.example/x> と https://b.example/y")).toBe(
      "見て <https://a.example/x> と <https://b.example/y>"
    );
  });

  it("長すぎる本文は詰めて、動画の URL は切らない", () => {
    const message = buildClipMessage("あ".repeat(3000), videoUrl);
    expect(message.length).toBeLessThanOrEqual(2000);
    expect(message.endsWith(`\n${videoUrl}`)).toBe(true);
  });

  it("Webhook に wait=true で出し、出たメッセージへのリンクを返す", async () => {
    const calls: Array<{ url: string; body: { content: string; allowed_mentions: unknown } }> = [];
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      calls.push({ url: input, body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ id: "m1", channel_id: "ch1", guild_id: "g1" }), { status: 200 });
    });
    const result = await postClipToDiscord(context("https://discord.com/api/webhooks/1/secret"));
    expect(result).toEqual({ done: true, url: "https://discord.com/channels/g1/ch1/m1" });
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0].url).searchParams.get("wait")).toBe("true");
    expect(calls[0].body.content.endsWith(videoUrl)).toBe(true);
    expect(calls[0].body.allowed_mentions).toEqual({ parse: [] });
  });

  it("返事にサーバーの id が無ければ、Webhook を GET して補う", async () => {
    vi.stubGlobal("fetch", async (_input: string, init?: RequestInit) =>
      init?.method === "POST"
        ? new Response(JSON.stringify({ id: "m1", channel_id: "ch1" }), { status: 200 })
        : new Response(JSON.stringify({ guild_id: "g9", channel_id: "ch1" }), { status: 200 })
    );
    const result = await postClipToDiscord(context("https://discord.com/api/webhooks/1/secret"));
    expect(result).toEqual({ done: true, url: "https://discord.com/channels/g9/ch1/m1" });
  });

  it("失敗は例外で知らせ、Webhook の URL を含めない", async () => {
    vi.stubGlobal("fetch", async () => new Response("bad", { status: 400 }));
    await expect(postClipToDiscord(context("https://discord.com/api/webhooks/1/secret"))).rejects.toThrow(/400/);
    await expect(postClipToDiscord(context("https://discord.com/api/webhooks/1/secret"))).rejects.not.toThrow(/secret/);
  });

  it("Webhook が無ければ出さない", async () => {
    await expect(postClipToDiscord(context(undefined))).rejects.toThrow(/DISCORD_WEBHOOK_URL/);
  });
});
