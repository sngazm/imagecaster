#!/usr/bin/env node
// 過去回の切り抜きの在庫を見て、投稿の枠が空く前に次の回を作り始める出来事（clip.stock_low）を積む。
// 見回りのたびに走らせる。何度走らせても、作っている途中なら積まない。
//
//   node ops/bin/clip-stock.mjs [--add]     --add を付けなければ見るだけ
//
// 枠は昼 12:00 と夕方 18:00 の毎日と、最新回が尽きた朝 8:00（2027-01-01 あずまさん「もうちょいばらけさせたいな。
// 一日3本にするか」）。まず予約済みの過去回を並べ直し、同じ回が同じ日・続く日に出ないように散らす。そのうえで
// この先 4 日に空きが残れば「少ない」。並べ方と数え方は clip-slots.mjs の spreadPast。
// 作るのは 1 回ぶんずつ。次の回は、切り抜きをまだ出していない過去回の中から毎回くじで選ぶ
// （2026-12-31 あずまさん「過去回はもっとランダムで昔の回が出るようにしたいな」）。ゲスト回は出さない。
// 話者別トラックの無い昔の回も選ぶ（clip-refresh.py が 2 人の声を分けるモデルで名前を付ける）。
//
// 環境変数: CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET、CLOUDFLARE_API_TOKEN（予約の時刻を書き換える）

import { CLIPS_PER_EPISODE, allClips, call, jst, latestEpisode, spreadPast, takenSlots } from "./clip-slots.mjs";

const OBJECTS = `https://api.cloudflare.com/client/v4/accounts/${
  process.env.CF_ACCOUNT_ID ?? "f79879b4bd3520260744db022329425d"
}/r2/buckets/podcast-bucket/objects`;

const HOSTS = ["あずま", "鉄塔"];
/**
 * 話者別トラックが無い回のうち、2 人以外の声が入っているもの。声を分けるモデルは 2 人の声しか知らないので出さない。
 * 2026-12-29 に題名と概要から拾った。作り始めてからゲスト回だと分かったら、ここに足す（足さないとまた選ばれる）
 */
const GUESTS = new Set([
  28, 29, 34, 45, 52, 64, 66, 77, 78, 100, 125, 133, 157, 165, 186, 206, 231, 261, 264, 279, 280,
]);

const add = process.argv.includes("--add");
const { episodes } = await call("GET", "/episodes");
const latest = latestEpisode(episodes);
const byEpisode = await allClips(episodes);
const now = Date.now();
const past = episodes.filter((e) => /^\d+$/.test(e.id) && e.id !== latest.id);

// 番号の無い回（特別回など）の予約も、過去回ではないものとして避ける
const taken = takenSlots(new Map([...byEpisode].filter(([id]) => !past.some((e) => e.id === id))));
const posted = past.flatMap((e) =>
  byEpisode
    .get(e.id)
    .filter((m) => m.publishAt && ["approved", "rendered", "published"].includes(m.status))
    .map((m) => ({ episode: e.id, id: m.id, at: Date.parse(m.publishAt), movable: m.status === "rendered" })),
);
const { moves, free, low } = spreadPast(latest, now, posted, taken);
for (const { clip, to } of moves) {
  console.log(`並べ直す: #${clip.episode} ${clip.id} ${jst(clip.at)} → ${jst(to)}${add ? "" : "（--add で実行）"}`);
}
// 早い時刻から書く。途中で止まっても、次の見回りが続きを直す
if (add) for (const { clip, to } of moves) await reschedule(clip.episode, clip.id, to);

const count = CLIPS_PER_EPISODE;
if (free.length > 0) console.log(`空いている枠: ${free.map(jst).join("、")}`);
if (!low) {
  console.log("在庫あり");
  process.exit(0);
}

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
const next = stuck ?? (await drawEpisode());
if (!next) {
  console.log("次に作れる過去回がありません。あずまさんに、どの回から出すかを聞いてください");
  process.exit(1);
}
console.log(`次に作る回: #${next.id} ${next.title}、${count} 本${stuck ? "（下書きの途中で止まっている）" : ""}`);
if (add) {
  const { id } = await call("POST", "/events", {
    type: "clip.stock_low",
    ep: Number(next.id),
    episodeId: next.id,
    by: "agent",
    data: { count, free: free.map((t) => new Date(t).toISOString()) },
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

/** 出していない過去回から 1 つ引く。積んだ出来事に回が入るので、引き直しで変わるのは積む前だけ */
async function drawEpisode() {
  const candidates = past
    .filter((e) => e.publishStatus === "published" && ["completed", "skipped"].includes(e.transcribeStatus))
    .filter((e) => !GUESTS.has(Number(e.id)))
    .filter((e) => byEpisode.get(e.id).length === 0 || !byEpisode.get(e.id).some(used))
    .map((e) => ({ e, lot: Math.random() }))
    .sort((a, b) => a.lot - b.lot);
  console.log(`候補: ${candidates.length} 回`);
  for (const { e } of candidates) {
    const { speakerTrackFiles } = await call("GET", `/episodes/${e.id}`);
    const labels = (speakerTrackFiles ?? []).map((t) => t.label);
    if (labels.length === 0 || (labels.length === HOSTS.length && HOSTS.every((h) => labels.includes(h)))) return e;
  }
  return null;
}
