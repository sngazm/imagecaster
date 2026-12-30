#!/usr/bin/env node
// 見直しの済んだ切り抜きの下書きに OK を付け、空いている投稿の枠に予約する。
// あずまさんの OK は待たない（2026-12-28 決定）。中身の見直しは呼ぶ前に済ませておく。
//
//   node ops/bin/clip-approve.mjs <episodeId> [c1 c2 …] [--past] [--dry-run]
//
// 番号を省くと、その回の draft 全部を番号順に。すでに投稿の予定が入っている draft（OK を取り消したもの）と、
// ボツ・OK 済み・投稿済みは飛ばす。予定つきの draft は、番号で名指ししたときだけその時刻のまま OK にする。
//
// 枠: 朝 8:00 JST は最新回。公開の翌朝から 5 日、1 日 1 本。入りきらない分は、その 5 日のあとの昼 12:00。
//     --past は過去回用で、1 回につき 2 本を早い順に空いた昼 12:00 へ。3 本目からは最新回が尽きた
//     朝 8:00（3 日先まで）へ、朝が空いていなければ昼へ。
//     最新回でない回は、付け忘れても過去回として扱う。1 つの枠に 2 本入れない。
//
// OK を付けると clip.approved が積まれる。この実行が続けて描くので、取りかかりの印まで付けて id を出す。
//
// 環境変数: CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET。CLOUDFLARE_API_TOKEN があれば、
// Instagram のトークンが Worker に入っているかを見て、入っているときだけ Instagram も有効にする

import {
  DAY,
  LEAD,
  MORNING,
  MORNINGS,
  NOON,
  allClips,
  call,
  isMorning,
  jst,
  latestEpisode,
  nextAt,
  pastSlotFor,
  takenSlots,
} from "./clip-slots.mjs";

const SITE = process.env.WEBSITE_URL ?? "https://cast.image.club";
const ACCOUNT = process.env.CF_ACCOUNT_ID ?? "f79879b4bd3520260744db022329425d";

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith("--")));
const [episodeId, ...named] = args.filter((a) => !a.startsWith("--"));
const unknown = [...flags].filter((f) => f !== "--past" && f !== "--dry-run");
if (!episodeId || unknown.length > 0) {
  console.error("使い方: clip-approve.mjs <episodeId> [c1 c2 …] [--past] [--dry-run]");
  process.exit(2);
}
const dry = flags.has("--dry-run");

function freeSlot(hour, from, taken) {
  let t = nextAt(hour, from);
  while (taken.has(t)) t += DAY;
  taken.add(t);
  return t;
}

async function instagramReady() {
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!token) return false;
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/scripts/imagecaster-api/secrets`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  if (!res.ok) return false;
  const { result } = await res.json();
  return result.some((s) => s.name === "INSTAGRAM_ACCESS_TOKEN");
}

/**
 * OK で積まれた clip.approved に、すぐ取りかかる印を付ける。OK と同時に別の実行が起きるので、
 * 全部に OK を付け終わるまで待つと先に取られる
 */
async function claim(clipId) {
  const { events } = await call("GET", `/events?status=open&type=clip.approved&episodeId=${episodeId}&limit=100`);
  for (const ev of events.filter((e) => e.data?.clipId === clipId)) {
    try {
      await call("POST", `/events/${ev.id}/claim`, { by: process.env.CLAUDE_SESSION_ID ?? "clip-approve" });
      console.log(`    clip.approved ${ev.id}`);
    } catch (e) {
      console.error(`    ${clipId} は別の実行が取りかかっています: ${e.message}`);
    }
  }
}

const episode = await call("GET", `/episodes/${episodeId}`);
if (episode.publishStatus !== "scheduled" && episode.publishStatus !== "published") {
  console.error(`#${episodeId} は予約も公開もされていません（${episode.publishStatus}）`);
  process.exit(1);
}
const { clips } = await call("GET", `/episodes/${episodeId}/clips`);
const missing = named.filter((id) => !clips.some((c) => c.id === id));
if (missing.length > 0) {
  console.error(`ありません: ${missing.join(", ")}`);
  process.exit(1);
}

const targets = [];
for (const c of clips) {
  if (named.length > 0 && !named.includes(c.id)) continue;
  const meta = await call("GET", `/episodes/${episodeId}/clips/${c.id}`);
  if (meta.status !== "draft") {
    console.log(`${c.id}  飛ばす（${meta.status}）`);
  } else if (meta.publishAt && !named.includes(c.id)) {
    console.log(`${c.id}  飛ばす（OK が取り消されている。出すなら番号で指定）`);
  } else {
    targets.push(meta);
  }
}
targets.sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
if (targets.length === 0) process.exit(0);

const { episodes } = await call("GET", "/episodes");
const latest = latestEpisode(episodes);
const past = flags.has("--past") || (latest !== null && latest.id !== episodeId);
const [byEpisode, instagram] = await Promise.all([allClips(episodes), instagramReady()]);
const taken = takenSlots(byEpisode);
const earliest = Math.max(Date.now() + LEAD, Date.parse(episode.publishAt ?? "") || 0);
const lastMorning = nextAt(MORNING, Date.parse(episode.publishAt ?? "") || Date.now()) + (MORNINGS - 1) * DAY;

let noonsUsed = (byEpisode.get(episodeId) ?? []).filter(
  (m) => m.status !== "draft" && m.status !== "rejected" && m.publishAt && !isMorning(Date.parse(m.publishAt)),
).length;

for (const meta of targets) {
  const { heading } = await call("GET", `/episodes/${episodeId}/clips/${meta.id}/draft`);
  const title = (heading ?? []).join("").trim() || meta.label;
  let at;
  if (meta.publishAt && Date.parse(meta.publishAt) > Date.now() + LEAD) {
    at = Date.parse(meta.publishAt);
  } else if (past) {
    at = pastSlotFor(latest, Date.now(), taken, noonsUsed);
    taken.add(at);
    if (!isMorning(at)) noonsUsed++;
  } else {
    // 公開からしばらく経って下書きができたときも、朝の 5 本ぶんは確保する
    const until = Math.max(lastMorning, nextAt(MORNING, earliest) + (MORNINGS - 1) * DAY);
    let t = nextAt(MORNING, earliest);
    while (taken.has(t)) t += DAY;
    at = t <= until ? t : freeSlot(NOON, until, taken);
    taken.add(at);
  }
  const body = {
    status: "approved",
    publishAt: new Date(at).toISOString(),
    postText: meta.postText || `${title} ${SITE}/episodes/${episodeId}/`,
    posts: {
      bluesky: { enabled: true, layout: "landscape" },
      discord: { enabled: true, layout: "landscape" },
      instagram: { enabled: instagram, layout: "portrait" },
      x: { enabled: false },
      youtube: { enabled: false },
    },
  };
  console.log(`${meta.id}  ${jst(at)} JST  ${body.postText}`);
  if (dry) continue;
  await call("PUT", `/episodes/${episodeId}/clips/${meta.id}/status`, body);
  await claim(meta.id);
}
