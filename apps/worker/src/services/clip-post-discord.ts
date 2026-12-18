import type { Poster, PostContext, PostResult } from "./clip-posts";
import { CONTENT_LIMIT } from "./discord";

/**
 * 切り抜きを Discord の番組チャンネルに出す。新着エピソードの告知と同じ Webhook を使う。
 *
 * 動画はファイルとして上げず、R2 の公開 URL を本文に貼る。Discord はファイルを上げると
 * サーバーのブーストに応じた上限（ブーストなしで 10MB）があり、切り抜きは 15〜20MB ある。
 * 一方 mp4 の URL を貼れば、Discord がその場で再生できる動画として埋め込む（2026-12-17 に
 * 実際の切り抜きで確かめた。1920x1080 の video 埋め込みになる）。
 *
 * 本文に入っているエピソードの URL はカードにしない（<> で囲む）。カードが並ぶと動画が
 * 下に押し出されるため。
 */

/** 本文の URL を、埋め込みを作らない形にする。既に <> で囲まれているものはそのまま */
export function suppressEmbeds(text: string): string {
  return text.replace(/(^|[^<])(https?:\/\/[^\s<>]+)/g, (_, pre: string, url: string) => `${pre}<${url}>`);
}

export function buildClipMessage(text: string, videoUrl: string): string {
  const body = suppressEmbeds(text.trim());
  // 動画の URL は切らない。長すぎるときは本文の方を詰める
  const room = CONTENT_LIMIT - videoUrl.length - 1;
  const head = body.length > room ? `${body.slice(0, room - 1)}…` : body;
  return head ? `${head}\n${videoUrl}` : videoUrl;
}

interface Message {
  id?: string;
  channel_id?: string;
  guild_id?: string;
}

/**
 * 出たメッセージへのリンク。Webhook の投稿の返事にはサーバーの id が入っていない
 * （2026-12-18 に実際の投稿で確かめた）。Webhook 自体を GET すると guild_id が返るので、それで補う
 */
async function messageUrl(webhookUrl: string, message: Message): Promise<string | null> {
  if (!message.id || !message.channel_id) return null;
  let guild = message.guild_id;
  if (!guild) {
    const res = await fetch(webhookUrl).catch(() => null);
    if (res?.ok) guild = ((await res.json().catch(() => ({}))) as { guild_id?: string }).guild_id;
  }
  if (!guild) return null;
  return `https://discord.com/channels/${guild}/${message.channel_id}/${message.id}`;
}

export const postClipToDiscord: Poster = async (ctx: PostContext): Promise<PostResult> => {
  const webhookUrl = ctx.env.DISCORD_WEBHOOK_URL;
  if (!webhookUrl) throw new Error("DISCORD_WEBHOOK_URL が設定されていません");

  // wait=true にすると、出たメッセージが返ってくる（リンクを残すため）
  const url = new URL(webhookUrl);
  url.searchParams.set("wait", "true");
  const response = await fetch(url.toString(), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      content: buildClipMessage(ctx.text, ctx.videoUrl),
      // 本文に @everyone などが紛れていても、誰にも通知を飛ばさない
      allowed_mentions: { parse: [] },
    }),
  });
  if (!response.ok) {
    // Webhook の URL はそれ自体が鍵なので、エラーに含めない
    throw new Error(`Discord への投稿に失敗: ${response.status} ${(await response.text()).slice(0, 200)}`);
  }
  const message = (await response.json().catch(() => ({}))) as Message;
  // リンクが作れなくても投稿は済んでいる。やり直すと二重に出るので、失敗にはしない
  return { done: true, url: await messageUrl(webhookUrl, message).catch(() => null) };
};
