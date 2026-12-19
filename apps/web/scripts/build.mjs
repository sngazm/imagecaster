#!/usr/bin/env node
/**
 * 公開サイトをビルドする
 *
 * 1. もとからある番組をサイトの根に出す（今までの `astro build && pagefind --site dist` と同じ）
 * 2. あとから作った番組（R2 の shows.json）を 1 つずつビルドして、dist/{番組ID}/ に置く
 *
 * 番組ごとにビルドを分けるのは、ページの作りを 1 つのまま使い回すため。SHOW_ID を入れて
 * ビルドすると、データは shows/{番組ID}/ から読み、リンクは /{番組ID}/ から始まる
 * （astro.config.mjs の base）。検索の索引も番組ごとに分かれる。
 *
 * あとから作った番組のビルドが失敗しても、もとの番組のサイトは出す。実験の番組のせいで
 * 本編のサイトが更新されなくなるのを避ける。
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
const showsOut = join(root, "dist-shows");

/** Worker の services/shows.ts と同じ形 */
const ID_PATTERN = /^[a-z][a-z0-9-]{0,30}[a-z0-9]$/;

function run(command, args, env = {}) {
  const result = spawnSync("pnpm", ["exec", command, ...args], {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, ...env },
  });
  return result.status === 0;
}

async function fetchShows() {
  const base = process.env.R2_PUBLIC_URL;
  if (!base) return [];
  try {
    const res = await fetch(`${base}/shows.json`);
    if (res.status === 404) return [];
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    return Array.isArray(data?.shows) ? data.shows : [];
  } catch (err) {
    console.error("[build] 番組の一覧を読めなかった。もとの番組だけ出す:", err);
    return [];
  }
}

// 1. もとからある番組
if (!run("astro", ["build"]) || !run("pagefind", ["--site", "dist"])) {
  process.exit(1);
}

// 2. あとから作った番組
rmSync(showsOut, { recursive: true, force: true });
const failed = [];

for (const show of await fetchShows()) {
  const id = show?.id;
  if (typeof id !== "string" || !ID_PATTERN.test(id)) {
    console.error(`[build] 番組 ID の形が違うので飛ばす: ${JSON.stringify(id)}`);
    continue;
  }
  const target = join(dist, id);
  if (existsSync(target)) {
    console.error(`[build] /${id}/ はもとの番組のページと重なるので飛ばす`);
    failed.push(id);
    continue;
  }

  console.log(`\n[build] 番組 ${id} をビルドする`);
  const env = { SHOW_ID: id, SITE_TITLE: typeof show.title === "string" ? show.title : id };
  const out = join(showsOut, id);
  if (run("astro", ["build"], env) && run("pagefind", ["--site", out], env)) {
    cpSync(out, target, { recursive: true });
  } else {
    console.error(`[build] 番組 ${id} のビルドに失敗した。この番組だけ出さない`);
    failed.push(id);
  }
}

rmSync(showsOut, { recursive: true, force: true });

if (failed.length > 0) {
  console.error(`\n[build] 出せなかった番組: ${failed.join(", ")}`);
}
