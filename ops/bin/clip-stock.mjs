#!/usr/bin/env node
// 過去回の切り抜きの在庫を見て、投稿の枠が空く前に次の回を作り始める出来事（clip.stock_low）を積む。
// 見回りのたびに走らせる。何度走らせても、作っている途中なら積まない。
//
//   node ops/bin/clip-stock.mjs [--add]     --add を付けなければ見るだけ
//
// この先 4 日の過去回の枠（昼 12:00 と、最新回が尽きた朝 8:00）に空きがあれば「少ない」。
// 作るのは 1 回ぶんずつ。次の回は、切り抜きをまだ出していない過去回のうち番号の大きい順で、
// 話者別トラックがあずま・鉄塔の 2 本だけの回（ゲスト回と、話者を確かめられない回は出さない）。
//
// 環境変数: CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET

import { DAY, LEAD, allClips, call, jst, latestEpisode, pastSlots, takenSlots } from "./clip-slots.mjs";

const HORIZON = 4 * DAY;
const HOSTS = ["あずま", "鉄塔"];

const add = process.argv.includes("--add");
const { episodes } = await call("GET", "/episodes");
const latest = latestEpisode(episodes);
const byEpisode = await allClips(episodes);
const taken = takenSlots(byEpisode);
const now = Date.now();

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
const past = episodes.filter((e) => /^\d+$/.test(e.id) && e.id !== latest.id);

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

async function firstEligible() {
  const candidates = past
    .filter((e) => e.publishStatus === "published" && e.transcribeStatus === "completed")
    .filter((e) => byEpisode.get(e.id).length === 0 || !byEpisode.get(e.id).some(used))
    .sort((a, b) => Number(b.id) - Number(a.id));
  for (const e of candidates) {
    const { speakerTrackFiles } = await call("GET", `/episodes/${e.id}`);
    const labels = (speakerTrackFiles ?? []).map((t) => t.label);
    if (labels.length === HOSTS.length && HOSTS.every((h) => labels.includes(h))) return e;
  }
  return null;
}
