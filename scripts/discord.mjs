#!/usr/bin/env node
/**
 * 編集・動画の Discord チャンネルに、Claude が報告を流し、削除候補をメンバーに選んでもらう道具。
 *
 * Bot のトークンだけで動く（Worker の改修もデプロイも要らない）。選ぶのはリアクションで、
 * 結果は Claude が荒編集を作るときにこの道具で読みに行く。Discord 側から何かを呼び出す
 * 受け口は持たない。
 *
 *   DISCORD_BOT_TOKEN   … Bot のトークン（必須）
 *   DISCORD_CHANNEL_ID  … 投稿先のチャンネル（無ければ setup で調べる）
 *
 *   node scripts/discord.mjs setup
 *       Bot の名前、招待 URL、入っているサーバーとテキストチャンネルの一覧を出す
 *   node scripts/discord.mjs thread <回番号> [--channel ID]
 *       その回のスレッド（名前は「#297」）の id を出す。無ければ立てる
 *   node scripts/discord.mjs post "本文" [--file a.mp4 ...] [--channel ID] [--thread ID | --episode 回番号]
 *       報告を 1 件流す。ファイルを付けられる（合計 10MB まで: Bot の上限）。
 *       --episode を付けると、その回のスレッドに流す（無ければ立てる）
 *   node scripts/discord.mjs candidates <data.json> <audioDir> [--state out.json] [--title 見出し]
 *       削除候補を 1 回分、その回のスレッドに流す（下準備の報告と同じスレッド。無ければ立てる）。
 *       data.json は削除候補の確認画面と同じ形
 *       （{ep, cands:[{id, reason, s, e, rec, lines:[{sp,t,cut}]}]}）、音声は
 *       <audioDir>/{id}_before.mp3 と {id}_after.mp3。流したメッセージの id を state に控える
 *   node scripts/discord.mjs decisions <state.json>
 *       リアクションと返信を読んで、候補ごとの決定を JSON で出す
 *       （v = cut / keep / adjust、note = 返信の文面、by = 選んだ人）
 */

import { readFile, writeFile } from "node:fs/promises";
import { basename } from "node:path";

const API = process.env.DISCORD_API ?? "https://discord.com/api/v10";

/** 選び方。リアクションの絵文字と決定の対応 */
export const CHOICES = [
  { emoji: "✂️", v: "cut", label: "切る" },
  { emoji: "⭕", v: "keep", label: "残す" },
  { emoji: "🤔", v: "adjust", label: "調整（返信で指示）" },
];

/** 本文の上限 */
const CONTENT_LIMIT = 2000;

/** Bot の招待に付ける権限: チャンネルを見る・送る・ファイル・履歴・リアクション・スレッド */
const PERMISSIONS =
  (1n << 10n) | // VIEW_CHANNEL
  (1n << 11n) | // SEND_MESSAGES
  (1n << 15n) | // ATTACH_FILES
  (1n << 16n) | // READ_MESSAGE_HISTORY
  (1n << 6n) | // ADD_REACTIONS
  (1n << 35n) | // CREATE_PUBLIC_THREADS
  (1n << 38n); // SEND_MESSAGES_IN_THREADS

export function inviteUrl(applicationId) {
  return `https://discord.com/oauth2/authorize?client_id=${applicationId}&scope=bot&permissions=${PERMISSIONS}`;
}

function token() {
  const t = process.env.DISCORD_BOT_TOKEN;
  if (!t) throw new Error("DISCORD_BOT_TOKEN がありません");
  return t;
}

/** Discord の REST。429 は言われた分だけ待ってやり直す */
export async function api(method, path, { json, form } = {}, fetchImpl = fetch) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const headers = { Authorization: `Bot ${token()}`, "User-Agent": "DiscordBot (imagecaster, 1.0)" };
    let body;
    if (json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(json);
    } else if (form) {
      body = form;
    }
    const res = await fetchImpl(`${API}${path}`, { method, headers, body });
    if (res.status === 429) {
      const wait = Number((await res.json().catch(() => ({}))).retry_after ?? 1);
      await new Promise((r) => setTimeout(r, Math.ceil(wait * 1000) + 100));
      continue;
    }
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
    return res.status === 204 ? null : res.json();
  }
  throw new Error(`${method} ${path}: 429 が続いた`);
}

/** メッセージを送る。ファイルがあれば multipart にする。誰にも通知を飛ばさない */
export async function send(channelId, content, files = [], extra = {}, fetchImpl = fetch) {
  const payload = { content: clip(content), allowed_mentions: { parse: [] }, ...extra };
  if (files.length === 0) return api("POST", `/channels/${channelId}/messages`, { json: payload }, fetchImpl);
  const form = new FormData();
  payload.attachments = files.map((f, i) => ({ id: i, filename: basename(f) }));
  form.append("payload_json", JSON.stringify(payload));
  for (const [i, f] of files.entries()) {
    form.append(`files[${i}]`, new Blob([await readFile(f)]), basename(f));
  }
  return api("POST", `/channels/${channelId}/messages`, { form }, fetchImpl);
}

function clip(s) {
  return s.length > CONTENT_LIMIT ? `${s.slice(0, CONTENT_LIMIT - 1)}…` : s;
}

/** 回ごとのスレッドの名前。「0297」「#297」「297」はどれも「#297」にそろえる */
export function episodeThreadName(ep) {
  const n = String(ep).replace(/^#/, "").replace(/^0+(?=\d)/, "");
  if (!/^\d+$/.test(n)) throw new Error(`回番号が数字ではありません: ${ep}`);
  return `#${n}`;
}

/**
 * その回のスレッドを探し、無ければ立てる。下準備の報告も削除候補も、回ごとにここへ流す。
 * 開いているスレッドと、アーカイブされた公開スレッドの両方から名前で探す
 * （アーカイブされたスレッドは、Bot が書き込めば開き直る）。
 */
export async function episodeThread(channelId, ep, fetchImpl = fetch) {
  const name = episodeThreadName(ep);
  const ch = await api("GET", `/channels/${channelId}`, {}, fetchImpl);
  const active = await api("GET", `/guilds/${ch.guild_id}/threads/active`, {}, fetchImpl);
  const found = (active.threads ?? []).find((t) => t.parent_id === channelId && t.name === name);
  if (found) return { id: found.id, name, created: false };
  let before;
  for (;;) {
    const q = before ? `?limit=100&before=${encodeURIComponent(before)}` : "?limit=100";
    const page = await api("GET", `/channels/${channelId}/threads/archived/public${q}`, {}, fetchImpl);
    const hit = (page.threads ?? []).find((t) => t.name === name);
    if (hit) return { id: hit.id, name, created: false };
    if (!page.has_more || (page.threads ?? []).length === 0) break;
    before = page.threads[page.threads.length - 1].thread_metadata?.archive_timestamp;
    if (!before) break;
  }
  const t = await api(
    "POST",
    `/channels/${channelId}/threads`,
    { json: { name, type: 11, auto_archive_duration: 10080 } },
    fetchImpl
  );
  return { id: t.id, name, created: true };
}

function mmss(sec) {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

/** 候補 1 件の本文。切る範囲の発言は取り消し線で見せる */
export function candidateText(ep, c) {
  const rec = c.rec === "cut" ? "おすすめ: 切る" : c.rec === "keep" ? "おすすめ: 残す" : "おすすめ: 迷う";
  const head = `**#${ep} 候補 ${c.id}**　${mmss(c.s)}〜${mmss(c.e)}（${(c.e - c.s).toFixed(1)} 秒）　${rec}\n${c.reason}`;
  const lines = (c.lines ?? []).map((l) => {
    const t = l.t.replace(/[~*_`|>]/g, (ch) => `\\${ch}`);
    return l.cut ? `> ${l.sp}: ~~${t}~~` : `> ${l.sp}: ${t}`;
  });
  const foot = CHOICES.map((ch) => `${ch.emoji} ${ch.label}`).join("　");
  // 文字起こしは長ければ前後から削る（見出しと選び方は必ず残す）
  let body = lines.join("\n");
  const room = CONTENT_LIMIT - head.length - foot.length - 4;
  if (body.length > room) body = `${body.slice(0, room - 2)}…`;
  return `${head}\n${body}\n${foot}`;
}

/** リアクションと返信から、候補 1 件の決定を出す。後から付いた選択を優先する */
export function decide(reactions, replies) {
  // reactions: [{v, users:[name]}]。複数付いていたら、付けた人が多い方。同数なら「調整」を優先
  const picked = reactions.filter((r) => r.users.length > 0);
  let v = null;
  let by = [];
  if (picked.length > 0) {
    const order = ["adjust", "cut", "keep"];
    picked.sort((a, b) => b.users.length - a.users.length || order.indexOf(a.v) - order.indexOf(b.v));
    v = picked[0].v;
    by = picked[0].users;
  }
  const note = replies.map((r) => `${r.author}: ${r.content}`).join("\n");
  if (!v && note) v = "adjust";
  return { v, note, by, conflict: picked.length > 1 };
}

async function cmdSetup() {
  const me = await api("GET", "/users/@me");
  const app = await api("GET", "/applications/@me");
  console.log(`Bot: ${me.username} (${me.id})`);
  console.log(`招待 URL: ${inviteUrl(app.id)}`);
  const guilds = await api("GET", "/users/@me/guilds");
  if (guilds.length === 0) console.log("まだどのサーバーにも入っていません。招待 URL から追加してください");
  for (const g of guilds) {
    console.log(`\nサーバー: ${g.name} (${g.id})`);
    const chans = await api("GET", `/guilds/${g.id}/channels`);
    for (const c of chans.filter((c) => c.type === 0 || c.type === 5)) console.log(`  #${c.name}  ${c.id}`);
  }
}

function opt(args, name) {
  const out = [];
  for (let i = 0; i < args.length; i++) if (args[i] === name) out.push(args[++i]);
  return out;
}

function positional(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith("--")) i++;
    else out.push(args[i]);
  }
  return out;
}

function channel(args) {
  const c = opt(args, "--channel")[0] ?? process.env.DISCORD_CHANNEL_ID;
  if (!c) throw new Error("投稿先がありません（--channel か DISCORD_CHANNEL_ID）");
  return c;
}

async function cmdThread(args) {
  const [ep] = positional(args);
  if (!ep) throw new Error("回番号がありません");
  console.log(JSON.stringify(await episodeThread(channel(args), ep)));
}

async function cmdPost(args) {
  const [text] = positional(args);
  const ep = opt(args, "--episode")[0];
  const target = opt(args, "--thread")[0] ?? (ep ? (await episodeThread(channel(args), ep)).id : channel(args));
  const msg = await send(target, text ?? "", opt(args, "--file"));
  console.log(JSON.stringify({ channel: target, message: msg.id }));
}

async function cmdCandidates(args) {
  const [dataPath, audioDir] = positional(args);
  const data = JSON.parse(await readFile(dataPath, "utf8"));
  const ch = channel(args);
  const title = opt(args, "--title")[0] ?? `#${data.ep} 削除候補の確認`;
  const intro = [
    `**${title}**（${data.cands.length} 件）`,
    "候補ごとに、切る前と切った後の音声を付けています。リアクションで選んでください。",
    CHOICES.map((c) => `${c.emoji} ${c.label}`).join("　"),
    "細かい指示は、その候補への返信で書いてください。",
  ].join("\n");
  // 下準備の報告と同じ、その回のスレッドに流す
  const thread = await episodeThread(ch, data.ep);
  const head = await send(thread.id, intro);
  const state = { ep: data.ep, channel: ch, thread: thread.id, head: head.id, cands: [] };
  for (const c of data.cands) {
    const files = [`${audioDir}/${c.id}_before.mp3`, `${audioDir}/${c.id}_after.mp3`];
    const msg = await send(thread.id, candidateText(data.ep, c), files);
    for (const choice of CHOICES) {
      await api("PUT", `/channels/${thread.id}/messages/${msg.id}/reactions/${encodeURIComponent(choice.emoji)}/@me`);
    }
    state.cands.push({ id: c.id, message: msg.id });
  }
  const out = opt(args, "--state")[0] ?? `${data.ep}_discord.json`;
  await writeFile(out, JSON.stringify(state, null, 2));
  console.log(JSON.stringify({ thread: thread.id, state: out }));
}

async function cmdDecisions(args) {
  const [statePath] = positional(args);
  const state = JSON.parse(await readFile(statePath, "utf8"));
  const me = await api("GET", "/users/@me");
  // スレッドの発言を全部読み、候補への返信を拾う
  const all = [];
  let before;
  for (;;) {
    const page = await api("GET", `/channels/${state.thread}/messages?limit=100${before ? `&before=${before}` : ""}`);
    all.push(...page);
    if (page.length < 100) break;
    before = page[page.length - 1].id;
  }
  // 同じスレッドには下準備の報告なども入っているので、削除候補の見出しより後の発言だけを見る
  const since = state.head ? BigInt(state.head) : 0n;
  const recent = all.filter((m) => BigInt(m.id) > since);
  const result = [];
  for (const c of state.cands) {
    const reactions = [];
    for (const choice of CHOICES) {
      const users = await api(
        "GET",
        `/channels/${state.thread}/messages/${c.message}/reactions/${encodeURIComponent(choice.emoji)}?limit=100`
      );
      reactions.push({ v: choice.v, users: users.filter((u) => u.id !== me.id).map((u) => u.global_name ?? u.username) });
    }
    const replies = recent
      .filter((m) => m.message_reference?.message_id === c.message && m.author.id !== me.id)
      .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1))
      .map((m) => ({ author: m.author.global_name ?? m.author.username, content: m.content }));
    result.push({ ep: state.ep, id: c.id, ...decide(reactions, replies) });
  }
  // 返信でない発言（全体への指示）もまとめて渡す
  const general = recent
    .filter((m) => m.author.id !== me.id && !state.cands.some((c) => c.message === m.message_reference?.message_id))
    .filter((m) => m.type === 0 || m.type === 19)
    .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1))
    .map((m) => `${m.author.global_name ?? m.author.username}: ${m.content}`);
  console.log(JSON.stringify({ ep: state.ep, decisions: result, notes: general }, null, 2));
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === "setup") return cmdSetup();
  if (cmd === "thread") return cmdThread(args);
  if (cmd === "post") return cmdPost(args);
  if (cmd === "candidates") return cmdCandidates(args);
  if (cmd === "decisions") return cmdDecisions(args);
  console.error("使い方: node scripts/discord.mjs setup | thread | post | candidates | decisions（先頭のコメントを参照）");
  process.exit(2);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
