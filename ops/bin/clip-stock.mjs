#!/usr/bin/env node
// 過去回の切り抜きの在庫を見て、投稿の枠が空く前に次の回を作り始める出来事（clip.stock_low）を積む。
// 見回りのたびに走らせる。何度走らせても、作っている途中なら積まない。
//
//   node ops/bin/clip-stock.mjs [--add]     --add を付けなければ見るだけ
//
// 先に、最新回が尽きた朝 8:00（3 日先まで）の空きへ、いちばん先の予約になっている過去回の 1 本を移す。
// 移さずに新しく作ると、朝が 1 つ空くたびに 1 回ぶん作ることになり、昼の予約だけが伸びていく。
// この先 4 日の過去回の枠（昼 12:00 と、最新回が尽きた朝 8:00）に空きがあれば「少ない」。
// 作るのは 1 回ぶんずつ。次の回は、切り抜きをまだ出していない過去回のうち番号の大きい順で、
// ゲスト回でないもの。話者別トラックの無い回も選ぶ（clip-refresh.py がモデルで声を分けて名前を付ける）。
//
// 環境変数: CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET、CLOUDFLARE_API_TOKEN（予約の時刻を書き換える）

import {
  DAY,
  HOUR,
  LEAD,
  MORNING,
  PAST_MORNING_AHEAD,
  allClips,
  call,
  jst,
  latestEpisode,
  pastSlots,
  takenSlots,
} from "./clip-slots.mjs";

const OBJECTS = `https://api.cloudflare.com/client/v4/accounts/${
  process.env.CF_ACCOUNT_ID ?? "f79879b4bd3520260744db022329425d"
}/r2/buckets/podcast-bucket/objects`;

const HORIZON = 4 * DAY;
const HOSTS = ["あずま", "鉄塔"];
/**
 * 話者別トラックが無い回のうち、2 人以外の声が入っているもの。声を分けるモデルは 2 人の声しか知らないので出さない。
 * 2026-12-29 に題名と概要から拾った。作り始めてからゲスト回だと分かったら、ここに足す（足さないとまた選ばれる）
 */
const GUESTS = new Set([
  28, 29, 34, 45, 52, 64, 66, 77, 78, 125, 133, 157, 165, 186, 206, 231, 261, 264, 279, 280,
]);

const add = process.argv.includes("--add");
const { episodes } = await call("GET", "/episodes");
const latest = latestEpisode(episodes);
const byEpisode = await allClips(episodes);
const taken = takenSlots(byEpisode);
const now = Date.now();
const past = episodes.filter((e) => /^\d+$/.test(e.id) && e.id !== latest.id);

const isMorning = (t) => ((t + 9 * HOUR) % DAY) / HOUR === MORNING;
for (const t of pastSlots(latest, now)) {
  if (t > now + PAST_MORNING_AHEAD) break;
  if (!isMorning(t) || taken.has(t)) continue;
  const last = past
    .flatMap((e) => byEpisode.get(e.id).map((m) => ({ e, m })))
    .filter(({ m }) => m.status === "rendered" && Date.parse(m.publishAt ?? "") > t)
    .sort((a, b) => Date.parse(b.m.publishAt) - Date.parse(a.m.publishAt))[0];
  if (!last) break;
  const from = Date.parse(last.m.publishAt);
  console.log(`朝の空きへ移す: #${last.e.id} ${last.m.id} ${jst(from)} → ${jst(t)}${add ? "" : "（--add で実行）"}`);
  if (add) await reschedule(last.e.id, last.m.id, t);
  last.m.publishAt = new Date(t).toISOString();
  taken.delete(from);
  taken.add(t);
}

const free = [];
for (const t of pastSlots(latest, now)) {
  if (t > now + LEAD + HORIZON) break;
  if (!taken.has(t)) free.push(t);
}
if (free.length === 0) {
  console.log("在庫あり（この先 4 日の過去回の枠は埋まっている）");
  process.exit(0);
}
console.log(`空いている枠: ${free.map(jst).join("、")}`);

const { events } = await call("GET", "/events?status=open&limit=100");
const open = events.find(
  (e) =>
    e.type === "clip.stock_low" ||
    ((e.type === "clip.cg_needed" || e.type === "clip.approved") && past.some((p) => p.id === e.episodeId)),
);
if (open) {
  console.log(`作っている途中: ${open.type} #${open.episodeId}（${open.id}）`);
  process.exit(0);
}

/** 下書きのまま、一度も描かれず予定も無いもの（予定が残った下書きは OK を取り消したものなので数えない） */
const unfinished = (m) => m.status === "draft" && !m.latest && !m.publishAt;
const used = (m) => Boolean(m.publishAt) || m.status === "published";

const stuck = past.find((e) => {
  const clips = byEpisode.get(e.id);
  return clips.some(unfinished) && !clips.some(used);
});
const next = stuck ?? (await firstEligible());
if (!next) {
  console.log("次に作れる過去回がありません。あずまさんに、どの回から出すかを聞いてください");
  process.exit(1);
}
console.log(`次に作る回: #${next.id} ${next.title}${stuck ? "（下書きの途中で止まっている）" : ""}`);
if (add) {
  const { id } = await call("POST", "/events", {
    type: "clip.stock_low",
    ep: Number(next.id),
    episodeId: next.id,
    by: "agent",
    data: { free: free.map((t) => new Date(t).toISOString()) },
    wake: false,
  });
  console.log(`clip.stock_low を積んだ: ${id}`);
}

/** 予約の時刻だけを変える。status に OK を出し直すと描き直しになるので、R2 の meta.json を直に書く */
async function reschedule(episodeId, clipId, at) {
  const { storageKey } = await call("GET", `/episodes/${episodeId}`);
  const url = `${OBJECTS}/episodes/${storageKey ?? episodeId}/clips/${clipId}/meta.json`;
  const headers = { Authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}` };
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`meta.json を読めません: ${res.status}`);
  const meta = await res.json();
  if (meta.status !== "rendered") throw new Error(`#${episodeId} ${clipId} はもう予約中ではありません`);
  meta.publishAt = new Date(at).toISOString();
  const put = await fetch(url, {
    method: "PUT",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(meta),
  });
  if (!put.ok) throw new Error(`meta.json を書けません: ${put.status}`);
}

async function firstEligible() {
  const candidates = past
    .filter((e) => e.publishStatus === "published" && ["completed", "skipped"].includes(e.transcribeStatus))
    .filter((e) => !GUESTS.has(Number(e.id)))
    .filter((e) => byEpisode.get(e.id).length === 0 || !byEpisode.get(e.id).some(used))
    .sort((a, b) => Number(b.id) - Number(a.id));
  for (const e of candidates) {
    const { speakerTrackFiles } = await call("GET", `/episodes/${e.id}`);
    const labels = (speakerTrackFiles ?? []).map((t) => t.label);
    if (labels.length === 0 || (labels.length === HOSTS.length && HOSTS.every((h) => labels.includes(h)))) return e;
  }
  return null;
}
