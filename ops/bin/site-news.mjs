#!/usr/bin/env node
// image.club（WordPress）のお知らせを読み書きする。episode.published の担当（ops/handlers/published.md）が使う。
//
//   node ops/bin/site-news.mjs pending [--add]     お知らせをまだ見ていない公開済みの回（--add で出来事を積む）
//   node ops/bin/site-news.mjs list                載っているお知らせ（新しい順。重なりを確かめる）
//   node ops/bin/site-news.mjs post --ep N --key KEY --text "本文" [--date YYYY-MM-DD] [--dry-run]
//                                                  公開する。本文のリンクは [文字](https://…)
//   node ops/bin/site-news.mjs remove ID           ゴミ箱へ入れる
//   node ops/bin/site-news.mjs report --ep N       標準入力の文を Discord の回スレッドに流す
//
// KEY は英小文字・数字・ハイフンで、その活動の名前（例 sate-release）。同じ回の同じ KEY は、
// 消したあとでも二度と載せない（消されたお知らせを次の実行が戻さないため）。
//
// image.club の認証は、環境の Network secret がヘッダーを自動で付ける（環境変数には無い）。付くのはプロキシを
// 通ったときだけで、Node の fetch は既定では通らないので、NODE_USE_ENV_PROXY を付けて起動し直す。
// 環境変数: CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET（管理 API）、DISCORD_BOT_TOKEN（report）

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const NEWS = process.env.SITE_NEWS_API ?? "https://image.club/wp-json/wp/v2/news";
const DAYS = 14;

/** 本文を HTML にする。リンク以外の記号はすべて文字として出す */
export function toHtml(text) {
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  let html = "";
  let at = 0;
  for (const m of text.matchAll(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g)) {
    html += `${esc(text.slice(at, m.index))}<a href="${esc(m[2])}">${esc(m[1])}</a>`;
    at = m.index + m[0].length;
  }
  return `<p>${html}${esc(text.slice(at))}</p>`;
}

/** お知らせをまだ見ていない回。公開から 14 日以内で文字起こしが済み、episode.published が未処理にも done にも無い */
export function pendingEpisodes(episodes, events, now) {
  const seen = new Set(
    events
      .filter((e) => e.type === "episode.published" && (e.status === "open" || e.status === "done"))
      .map((e) => String(e.episodeId ?? e.ep)),
  );
  return episodes.filter(
    (e) =>
      e.publishStatus === "published" &&
      e.transcribeStatus === "completed" &&
      now - Date.parse(e.publishedAt) < DAYS * 86400000 &&
      !seen.has(String(e.id)),
  );
}

async function wp(method, path, body) {
  const res = await fetch(`${NEWS}${path}`, {
    method,
    headers: { "User-Agent": "imagecaster-ops/1", ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${NEWS}${path} → ${res.status} ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const opt = (name) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined);

  if (cmd === "pending") {
    const { call } = await import("./clip-slots.mjs");
    const { episodes } = await call("GET", "/episodes");
    const { events } = await call("GET", "/events?status=all&type=episode.published&limit=100");
    const found = pendingEpisodes(episodes, events, Date.now());
    if (!found.length) console.log("（なし）");
    for (const e of found) {
      console.log(`#${e.id} ${e.title}`);
      if (rest.includes("--add")) {
        await call("POST", "/events", { type: "episode.published", episodeId: e.id, by: "agent", wake: false });
      }
    }
  } else if (cmd === "list") {
    for (const n of await wp("GET", "?per_page=100")) {
      const text = n.content.rendered.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
      const urls = [...n.content.rendered.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
      console.log(`${n.id} ${n.date.slice(0, 10)} ${text} ${urls.join(" ")}`);
    }
  } else if (cmd === "post") {
    const [ep, key, text, date] = ["--ep", "--key", "--text", "--date"].map(opt);
    if (!/^[\d-]+$/.test(ep ?? "") || !/^[a-z0-9-]+$/.test(key ?? "") || !text) {
      throw new Error("--ep N --key 英小文字-と数字 --text 本文 が要ります");
    }
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("--date は YYYY-MM-DD");
    const slug = `cast-${ep}-${key}`;
    // ゴミ箱に入れると slug の末尾に __trashed が付く
    for (const [s, status] of [[slug, "any"], [`${slug}__trashed`, "trash"]]) {
      const [hit] = await wp("GET", `?slug=${s}&status=${status}`);
      if (hit) {
        console.log(`載せない: ${slug} は${status === "trash" ? "消されている" : "もうある"}（ID ${hit.id}）`);
        return;
      }
    }
    const body = {
      status: "publish",
      slug,
      title: `Image Cast #${ep}: ${key}`,
      content: toHtml(text),
      ...(date ? { date: `${date}T12:00:00` } : {}),
    };
    if (rest.includes("--dry-run")) {
      console.log(JSON.stringify(body, null, 2));
      return;
    }
    const n = await wp("POST", "", body);
    if (n.status !== "publish") throw new Error(`公開になっていません: ID ${n.id} は ${n.status}`);
    console.log(`公開: ID ${n.id} ${n.date.slice(0, 10)} ${n.link}`);
  } else if (cmd === "remove") {
    if (!/^\d+$/.test(rest[0] ?? "")) throw new Error("ID が要ります");
    await wp("DELETE", `/${rest[0]}`);
    console.log(`ゴミ箱へ: ID ${rest[0]}`);
  } else if (cmd === "report") {
    // Discord の回スレッドを探す・立てる処理は粗編集の道具と同じものを使う
    const dir = new URL("../../scripts/roughcut/", import.meta.url).pathname;
    const code =
      "import sys, build; th = build.episode_thread(sys.argv[1]); " +
      "th or sys.exit('DISCORD_BOT_TOKEN がありません'); " +
      "build.discord('POST', f'/channels/{th}/messages', {'content': sys.stdin.read()[:2000], 'allowed_mentions': {'parse': []}})";
    const r = spawnSync("python3", ["-c", code, opt("--ep")], { cwd: dir, input: readFileSync(0), encoding: "utf8" });
    if (r.status !== 0) throw new Error(`Discord に流せませんでした: ${r.stderr.slice(-300)}`);
    console.log("Discord に流しました");
  } else {
    console.error("使い方: pending [--add] | list | post | remove ID | report（先頭のコメントを見る）");
    process.exit(2);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  if (!process.env.NODE_USE_ENV_PROXY) {
    const r = spawnSync(process.execPath, ["--no-warnings", ...process.argv.slice(1)], {
      stdio: "inherit",
      env: { ...process.env, NODE_USE_ENV_PROXY: "1" },
    });
    process.exit(r.status ?? 1);
  }
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
