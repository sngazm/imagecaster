#!/usr/bin/env node
// これから出る切り抜きの一覧（プロジェクトの「公開予定のショート動画」ページ）の中身を書き出す。
// ページは置き場所の schedule.json とサムネイルを開くたびに読むので、これを走らせれば一覧が新しくなる。
//
//   node ops/bin/clip-schedule.mjs [置き場所]   既定 /mnt/project-files/clips/schedule
//
// 載せるのは OK 済み（approved / rendered）で、publishAt がこれからのもの。下書きは予定日時が
// 残っていても出ないので載せない。全回の切り抜きを見る（過去回からも出すため）。
//
// 環境変数: CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET。サムネイルに ffmpeg を使う（無ければ画像なし）

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, copyFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const API = process.env.IMAGECASTER_API ?? "https://caster.image.club/api";
const OUT = process.argv[2] ?? "/mnt/project-files/clips/schedule";

async function get(path) {
  const res = await fetch(`${API}${path}`, {
    headers: {
      "CF-Access-Client-Id": process.env.CF_ACCESS_CLIENT_ID ?? "",
      "CF-Access-Client-Secret": process.env.CF_ACCESS_CLIENT_SECRET ?? "",
      "User-Agent": "imagecaster-ops/1",
    },
  });
  if (!res.ok) throw new Error(`GET ${path} → ${res.status}`);
  return res.json();
}

/** 順番を保ったまま n 本ずつ並べて回す */
async function mapLimit(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

/** 3 秒おきの場面のうち、JPEG がいちばん大きいもの（写真か CG が出ている場面）を選ぶ */
async function thumbnail(videoUrl, dest) {
  const dir = mkdtempSync(join(tmpdir(), "clip-thumb-"));
  try {
    const res = await fetch(videoUrl);
    if (!res.ok) throw new Error(`${videoUrl} → ${res.status}`);
    const video = join(dir, "clip.mp4");
    writeFileSync(video, Buffer.from(await res.arrayBuffer()));
    await run("ffmpeg", ["-v", "error", "-i", video, "-vf", "fps=1/3,scale=720:-2", "-q:v", "4", join(dir, "f%03d.jpg")]);
    const frames = readdirSync(dir).filter((f) => f.endsWith(".jpg"));
    const size = (f) => statSync(join(dir, f)).size;
    const best = frames.reduce((a, b) => (size(b) > size(a) ? b : a));
    copyFileSync(join(dir, best), dest);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

mkdirSync(OUT, { recursive: true });
const { episodes } = await get("/episodes");
const now = Date.now();

// 1 回でも読めなければ書き出さない。欠けた一覧で上書きすると、予定が消えたように見える
const perEpisode = await mapLimit(episodes, 24, async (ep) => {
  const { clips } = await get(`/episodes/${ep.id}/clips`);
  const live = clips.filter((c) => c.status === "approved" || c.status === "rendered");
  const metas = await Promise.all(live.map((c) => get(`/episodes/${ep.id}/clips/${c.id}`)));
  return metas.filter((m) => m.publishAt && Date.parse(m.publishAt) > now).map((m) => ({ ep, m }));
});

const upcoming = perEpisode.flat().sort((a, b) => Date.parse(a.m.publishAt) - Date.parse(b.m.publishAt));

const clips = await mapLimit(upcoming, 3, async ({ ep, m }) => {
  const layouts = m.versions.find((v) => v.n === m.latest)?.layouts ?? [];
  const videos = Object.fromEntries(layouts.map((l) => [l, `${m.baseUrl}/v${m.latest}/${l}.mp4`]));
  const source = videos.landscape ?? Object.values(videos)[0];
  let thumb = null;
  if (source) {
    thumb = `${ep.id}-${m.id}-v${m.latest}.jpg`;
    if (!existsSync(join(OUT, thumb))) {
      try {
        await thumbnail(source, join(OUT, thumb));
      } catch (e) {
        console.error(`サムネイルなし ${ep.id} ${m.id}: ${e.message}`);
        thumb = null;
      }
    }
  }
  return {
    episodeId: ep.id,
    episodeTitle: ep.title,
    clipId: m.id,
    label: m.label,
    status: m.status,
    publishAt: m.publishAt,
    postText: m.postText,
    targets: Object.entries(m.posts).filter(([, p]) => p.enabled).map(([name]) => name),
    videos,
    thumb,
  };
});

// 空いている枠に入る予定の、いま作っている回
const { events } = await get("/events?status=open&limit=100");
const making = new Map();
for (const e of events.filter((e) => ["clip.stock_low", "clip.cg_needed", "clip.approved"].includes(e.type))) {
  const ep = episodes.find((x) => x.id === e.episodeId);
  if (!ep || clips.some((c) => c.episodeId === ep.id)) continue;
  making.set(ep.id, { episodeId: ep.id, title: ep.title, count: e.data?.count ?? making.get(ep.id)?.count ?? null });
}

const body = { generatedAt: new Date().toISOString(), clips, making: [...making.values()] };
writeFileSync(join(OUT, "schedule.json"), JSON.stringify(body, null, 1));
for (const c of clips) console.log(`${c.publishAt}  #${c.episodeId} ${c.clipId}  ${c.label}`);
console.log(`${clips.length} 本 → ${join(OUT, "schedule.json")}`);
