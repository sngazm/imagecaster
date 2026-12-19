import { describe, it, expect } from "vitest";
import { SELF, env } from "cloudflare:test";
import { runAllShows } from "../index";
import { envForShow, scopeBucket, validateShowId } from "../services/shows";
import type { Env, EpisodeMeta, PodcastIndex } from "../types";

const json = (body: unknown, method = "POST") => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

async function createShow(id: string, title = "実験の番組") {
  const res = await SELF.fetch("http://localhost/api/shows", json({ id, title }));
  expect(res.status).toBe(201);
  return res.json() as Promise<{ id: string; websiteUrl: string; feedUrl: string; apiBase: string }>;
}

async function keys(prefix = ""): Promise<string[]> {
  const listed = await env.R2_BUCKET.list({ prefix });
  return listed.objects.map((o) => o.key).sort();
}

describe("番組の ID", () => {
  it("英小文字・数字・ハイフンを通す", () => {
    expect(validateShowId("lab")).toBeNull();
    expect(validateShowId("night-talk-2")).toBeNull();
  });

  it("URL に置けない形を弾く", () => {
    for (const id of ["", "a", "Lab", "1st", "lab_", "lab-", "a/b", "lab.xml", "あ", "x".repeat(33), 5, null]) {
      expect(validateShowId(id), String(id)).not.toBeNull();
    }
  });

  it("公開サイトのパスと重なる名前を弾く", () => {
    for (const id of ["episodes", "page", "about", "search", "og", "assets", "api", "shows", "default"]) {
      expect(validateShowId(id), id).not.toBeNull();
    }
  });
});

describe("番組を作る", () => {
  it("作ると一覧に出て、置き場所に空の index.json ができる", async () => {
    const show = await createShow("lab", "ラボ");
    expect(show.apiBase).toBe("/api/shows/lab");
    expect(show.websiteUrl.endsWith("/lab")).toBe(true);
    expect(show.feedUrl.endsWith("/lab/feed.xml")).toBe(true);

    const list = (await (await SELF.fetch("http://localhost/api/shows")).json()) as {
      default: { apiBase: string };
      shows: Array<{ id: string; title: string }>;
    };
    expect(list.default.apiBase).toBe("/api");
    expect(list.shows.map((s) => s.id)).toEqual(["lab"]);
    expect(list.shows[0].title).toBe("ラボ");

    const index = (await (await env.R2_BUCKET.get("shows/lab/index.json"))!.json()) as PodcastIndex;
    expect(index.podcast.title).toBe("ラボ");
    expect(index.episodes).toEqual([]);

    const one = await SELF.fetch("http://localhost/api/shows/lab");
    expect(one.status).toBe(200);
  });

  it("同じ ID・使えない ID・タイトルなしは作れない", async () => {
    await createShow("lab");
    expect((await SELF.fetch("http://localhost/api/shows", json({ id: "lab", title: "x" }))).status).toBe(409);
    expect((await SELF.fetch("http://localhost/api/shows", json({ id: "episodes", title: "x" }))).status).toBe(400);
    expect((await SELF.fetch("http://localhost/api/shows", json({ id: "ok-id", title: " " }))).status).toBe(400);
  });

  it("無い番組は 404", async () => {
    expect((await SELF.fetch("http://localhost/api/shows/nope")).status).toBe(404);
    expect((await SELF.fetch("http://localhost/api/shows/nope/episodes")).status).toBe(404);
  });
});

describe("番組ごとに中身が分かれる", () => {
  it("番組のエピソードは shows/{id}/ の下に入り、もとの番組には出ない", async () => {
    await createShow("lab");
    const created = await SELF.fetch(
      "http://localhost/api/shows/lab/episodes",
      json({ title: "ラボ 1", slug: "lab-1" })
    );
    expect(created.status).toBe(201);

    const inShow = (await (await SELF.fetch("http://localhost/api/shows/lab/episodes")).json()) as {
      episodes: Array<{ id: string }>;
    };
    expect(inShow.episodes.map((e) => e.id)).toEqual(["lab-1"]);

    const inDefault = (await (await SELF.fetch("http://localhost/api/episodes")).json()) as {
      episodes: Array<{ id: string }>;
    };
    expect(inDefault.episodes).toEqual([]);
    expect((await SELF.fetch("http://localhost/api/episodes/lab-1")).status).toBe(404);

    expect(await keys("episodes/")).toEqual([]);
    const showKeys = await keys("shows/lab/episodes/");
    expect(showKeys).toHaveLength(1);
    expect(showKeys[0]).toMatch(/^shows\/lab\/episodes\/lab-1-[a-z0-9]{8}\/meta\.json$/);
  });

  it("同じ slug を、もとの番組と番組とで別々に持てる", async () => {
    await createShow("lab");
    expect((await SELF.fetch("http://localhost/api/episodes", json({ title: "本編", slug: "ep-1" }))).status).toBe(201);
    expect(
      (await SELF.fetch("http://localhost/api/shows/lab/episodes", json({ title: "ラボ", slug: "ep-1" }))).status
    ).toBe(201);

    const a = (await (await SELF.fetch("http://localhost/api/episodes/ep-1")).json()) as EpisodeMeta;
    const b = (await (await SELF.fetch("http://localhost/api/shows/lab/episodes/ep-1")).json()) as EpisodeMeta;
    expect(a.title).toBe("本編");
    expect(b.title).toBe("ラボ");
  });

  it("番組の設定を変えても、もとの番組の index.json は変わらない", async () => {
    await SELF.fetch("http://localhost/api/settings", json({ title: "Image Cast" }, "PUT"));
    const before = await (await env.R2_BUCKET.get("index.json"))!.text();

    await createShow("lab");
    const res = await SELF.fetch(
      "http://localhost/api/shows/lab/settings",
      json({ title: "ラボ（改）", description: "実験" }, "PUT")
    );
    expect(res.status).toBe(200);

    expect(await (await env.R2_BUCKET.get("index.json"))!.text()).toBe(before);
    const index = (await (await env.R2_BUCKET.get("shows/lab/index.json"))!.json()) as PodcastIndex;
    expect(index.podcast.title).toBe("ラボ（改）");
  });

  it("テンプレートも番組ごと", async () => {
    await createShow("lab");
    await SELF.fetch("http://localhost/api/shows/lab/templates", json({ name: "t", content: "c" }));
    expect(await env.R2_BUCKET.head("shows/lab/templates/descriptions.json")).not.toBeNull();
    expect(await env.R2_BUCKET.head("templates/descriptions.json")).toBeNull();
  });

  it("アップロード先の URL と公開 URL に番組の置き場所が入る", async () => {
    await createShow("lab");
    await SELF.fetch("http://localhost/api/shows/lab/episodes", json({ title: "ラボ 1", slug: "lab-1" }));

    const res = await SELF.fetch(
      "http://localhost/api/shows/lab/episodes/lab-1/upload-url",
      json({ contentType: "audio/mpeg", fileSize: 1000 })
    );
    expect(res.status).toBe(200);
    const { uploadUrl } = (await res.json()) as { uploadUrl: string };
    expect(new URL(uploadUrl).pathname).toMatch(
      /^\/test-bucket\/shows\/lab\/episodes\/lab-1-[a-z0-9]{8}\/audio\.mp3$/
    );

    const done = await SELF.fetch(
      "http://localhost/api/shows/lab/episodes/lab-1/upload-complete",
      json({ duration: 60 })
    );
    expect(done.status).toBe(200);
    const meta = (await (await SELF.fetch("http://localhost/api/shows/lab/episodes/lab-1")).json()) as EpisodeMeta;
    expect(meta.audioUrl).toMatch(
      /^https:\/\/test-bucket\.example\.com\/shows\/lab\/episodes\/lab-1-[a-z0-9]{8}\/audio\.mp3$/
    );
  });

  it("もとの番組のアップロード先は今までどおり", async () => {
    await SELF.fetch("http://localhost/api/episodes", json({ title: "本編", slug: "ep-1" }));
    const res = await SELF.fetch(
      "http://localhost/api/episodes/ep-1/upload-url",
      json({ contentType: "audio/mpeg", fileSize: 1000 })
    );
    const { uploadUrl } = (await res.json()) as { uploadUrl: string };
    expect(new URL(uploadUrl).pathname).toMatch(/^\/test-bucket\/episodes\/ep-1-[a-z0-9]{8}\/audio\.mp3$/);
  });
});

describe("全部消す・廃止する", () => {
  it("もとの番組を全部消しても、番組は残る", async () => {
    await createShow("lab");
    await SELF.fetch("http://localhost/api/shows/lab/episodes", json({ title: "ラボ 1", slug: "lab-1" }));
    await SELF.fetch("http://localhost/api/episodes", json({ title: "本編", slug: "ep-1" }));

    const res = await SELF.fetch("http://localhost/api/podcast/reset", { method: "DELETE" });
    expect(res.status).toBe(200);

    expect(await keys("episodes/")).toEqual([]);
    expect(await env.R2_BUCKET.head("shows.json")).not.toBeNull();
    expect(await keys("shows/lab/episodes/")).toHaveLength(1);
  });

  it("番組を全部消しても、もとの番組とほかの番組は残る", async () => {
    await createShow("lab");
    await createShow("lab2");
    await SELF.fetch("http://localhost/api/shows/lab/episodes", json({ title: "ラボ 1", slug: "lab-1" }));
    await SELF.fetch("http://localhost/api/shows/lab2/episodes", json({ title: "ラボ 2", slug: "lab-1" }));
    await SELF.fetch("http://localhost/api/episodes", json({ title: "本編", slug: "ep-1" }));

    const res = await SELF.fetch("http://localhost/api/shows/lab/podcast/reset", { method: "DELETE" });
    expect(res.status).toBe(200);

    expect(await keys("shows/lab/")).toEqual([]);
    expect(await keys("shows/lab2/episodes/")).toHaveLength(1);
    expect(await keys("episodes/")).toHaveLength(1);
  });

  it("廃止は ID の確認が要る。廃止すると置き場所ごと消えて一覧から外れる", async () => {
    await createShow("lab");
    await createShow("lab2");
    await SELF.fetch("http://localhost/api/shows/lab/episodes", json({ title: "ラボ 1", slug: "lab-1" }));
    await SELF.fetch("http://localhost/api/episodes", json({ title: "本編", slug: "ep-1" }));

    expect((await SELF.fetch("http://localhost/api/shows/lab", { method: "DELETE" })).status).toBe(400);
    expect((await SELF.fetch("http://localhost/api/shows/lab?confirm=lab2", { method: "DELETE" })).status).toBe(400);
    expect(await keys("shows/lab/")).not.toEqual([]);

    const res = await SELF.fetch("http://localhost/api/shows/lab?confirm=lab", { method: "DELETE" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { deletedCount: number }).deletedCount).toBe(2);

    expect(await keys("shows/lab/")).toEqual([]);
    expect(await env.R2_BUCKET.head("shows/lab2/index.json")).not.toBeNull();
    expect(await keys("episodes/")).toHaveLength(1);
    expect((await SELF.fetch("http://localhost/api/shows/lab/episodes")).status).toBe(404);
    expect((await SELF.fetch("http://localhost/api/shows/lab?confirm=lab", { method: "DELETE" })).status).toBe(404);
  });
});

describe("番組用の env とバケット", () => {
  const show = { id: "lab", title: "ラボ", createdAt: "2026-01-01T00:00:00.000Z" };

  it("外へ投稿する鍵とエージェントを起こす入口を外す", () => {
    const base = {
      ...env,
      WEBSITE_URL: "https://cast.example.com",
      BLUESKY_IDENTIFIER: "x",
      BLUESKY_PASSWORD: "x",
      DISCORD_WEBHOOK_URL: "x",
      PATREON_WEBHOOK_SECRET: "x",
      INSTAGRAM_ACCESS_TOKEN: "x",
      AGENT_FIRE_URL: "x",
      AGENT_FIRE_TOKEN: "x",
    } as unknown as Env;
    const scoped = envForShow(base, show);

    expect(scoped.BLUESKY_IDENTIFIER).toBeUndefined();
    expect(scoped.BLUESKY_PASSWORD).toBeUndefined();
    expect(scoped.DISCORD_WEBHOOK_URL).toBeUndefined();
    expect(scoped.PATREON_WEBHOOK_SECRET).toBeUndefined();
    expect(scoped.INSTAGRAM_ACCESS_TOKEN).toBeUndefined();
    expect(scoped.CLIP_SECRETS).toBeUndefined();
    expect(scoped.AGENT_FIRE_URL).toBeUndefined();
    expect(scoped.AGENT_FIRE_TOKEN).toBeUndefined();

    expect(scoped.WEBSITE_URL).toBe("https://cast.example.com/lab");
    expect(scoped.R2_PUBLIC_URL).toBe("https://test-bucket.example.com/shows/lab");
    expect(scoped.PODCAST_TITLE).toBe("ラボ");
    // もとの env は変えない
    expect(base.BLUESKY_IDENTIFIER).toBe("x");
    expect(base.WEBSITE_URL).toBe("https://cast.example.com");
  });

  it("list は頭を外して返し、外のものは見えない", async () => {
    const bucket = scopeBucket(env.R2_BUCKET, "shows/lab/");
    await env.R2_BUCKET.put("episodes/outside/meta.json", "{}");
    await bucket.put("episodes/a-1/meta.json", "{}");
    await bucket.put("episodes/b-1/meta.json", "{}");
    await bucket.put("index.json", "{}");

    const all = await bucket.list();
    expect(all.objects.map((o) => o.key).sort()).toEqual([
      "episodes/a-1/meta.json",
      "episodes/b-1/meta.json",
      "index.json",
    ]);

    const dirs = await bucket.list({ prefix: "episodes/", delimiter: "/" });
    expect(dirs.delimitedPrefixes.sort()).toEqual(["episodes/a-1/", "episodes/b-1/"]);

    const got = await bucket.get("index.json");
    expect(got!.key).toBe("index.json");
    expect(await got!.text()).toBe("{}");
    expect((await bucket.head("index.json"))!.key).toBe("index.json");
    expect(await bucket.get("episodes/outside/meta.json")).toBeNull();

    await bucket.delete(["episodes/a-1/meta.json", "index.json"]);
    expect(await keys("shows/lab/")).toEqual(["shows/lab/episodes/b-1/meta.json"]);
    expect(await env.R2_BUCKET.head("episodes/outside/meta.json")).not.toBeNull();
  });
});

describe("Cron は全番組を回す", () => {
  async function schedule(base: string, slug: string) {
    await SELF.fetch(`http://localhost${base}/episodes`, json({ title: slug, slug, skipTranscription: true }));
    const detail = (await (await SELF.fetch(`http://localhost${base}/episodes/${slug}`)).json()) as EpisodeMeta;
    return detail;
  }

  it("番組の予約公開が出て、フィードは番組の置き場所にだけできる", async () => {
    await createShow("lab");
    const detail = await schedule("/api/shows/lab", "lab-1");

    // 予約の時刻を過ぎた状態を直に置く
    const past = new Date(Date.now() - 60_000).toISOString();
    await env.R2_BUCKET.put(
      `shows/lab/episodes/${detail.storageKey}/meta.json`,
      JSON.stringify({
        ...detail,
        publishStatus: "scheduled",
        publishAt: past,
        audioUrl: "https://test-bucket.example.com/shows/lab/a.mp3",
        blueskyPostEnabled: true,
        blueskyPostText: "出ました",
      })
    );
    const index = (await (await env.R2_BUCKET.get("shows/lab/index.json"))!.json()) as PodcastIndex;
    index.scheduledEpisodeIds = ["lab-1"];
    await env.R2_BUCKET.put("shows/lab/index.json", JSON.stringify(index));

    await runAllShows({ ...env, BLUESKY_IDENTIFIER: "ic", BLUESKY_PASSWORD: "pw" } as unknown as Env);

    const meta = (await (
      await env.R2_BUCKET.get(`shows/lab/episodes/${detail.storageKey}/meta.json`)
    )!.json()) as EpisodeMeta;
    expect(meta.publishStatus).toBe("published");
    // Image Cast の鍵では投稿しない
    expect(meta.blueskyPostedAt ?? null).toBeNull();

    const feed = await env.R2_BUCKET.get("shows/lab/feed.xml");
    expect(feed).not.toBeNull();
    expect(await feed!.text()).toContain("lab-1");
    expect(await env.R2_BUCKET.head("feed.xml")).toBeNull();

    // 出来事は積まない（メインエージェントの流れに乗せていない）
    expect(await keys("shows/lab/events/")).toEqual([]);
    expect(await keys("events/")).toEqual([]);
  });
});

describe("文字起こしの待ち行列を番組をまたいで出す", () => {
  async function queueEpisode(base: string, slug: string) {
    await SELF.fetch(`http://localhost${base}/episodes`, json({ title: slug, slug }));
    await SELF.fetch(
      `http://localhost${base}/episodes/${slug}/upload-url`,
      json({ contentType: "audio/mpeg", fileSize: 1000 })
    );
    const done = await SELF.fetch(`http://localhost${base}/episodes/${slug}/upload-complete`, json({ duration: 60 }));
    expect(done.status).toBe(200);
  }

  type Queue = { episodes: Array<{ id: string; show?: { id: string; title: string; websiteUrl: string } }> };

  it("頼まれなければ、もとの番組のぶんだけ出す", async () => {
    await createShow("lab");
    await queueEpisode("/api/shows/lab", "lab-1");
    await queueEpisode("/api", "ep-1");

    const res = await SELF.fetch("http://localhost/api/transcription/queue?limit=10");
    const queue = (await res.json()) as Queue;
    expect(queue.episodes.map((e) => e.id)).toEqual(["ep-1"]);
  });

  it("?shows=1 で、もとの番組に続けて番組のぶんを「番組ID~エピソードID」で出す", async () => {
    await createShow("lab", "ラボ");
    await queueEpisode("/api/shows/lab", "lab-1");
    await queueEpisode("/api", "ep-1");

    const res = await SELF.fetch("http://localhost/api/transcription/queue?limit=10&shows=1");
    const queue = (await res.json()) as Queue;
    expect(queue.episodes.map((e) => e.id)).toEqual(["ep-1", "lab~lab-1"]);
    expect(queue.episodes[0].show).toBeUndefined();
    expect(queue.episodes[1].show?.id).toBe("lab");
    expect(queue.episodes[1].show?.title).toBe("ラボ");
    expect(queue.episodes[1].show?.websiteUrl.endsWith("/lab")).toBe(true);

    // limit は全番組を合わせた数
    const one = (await (
      await SELF.fetch("http://localhost/api/transcription/queue?limit=1&shows=1")
    ).json()) as Queue;
    expect(one.episodes.map((e) => e.id)).toEqual(["ep-1"]);
  });

  it("「番組ID~エピソードID」で、その番組のエピソードに届く", async () => {
    await createShow("lab");
    await queueEpisode("/api/shows/lab", "lab-1");
    // 同じ slug がもとの番組にあっても混ざらない
    await SELF.fetch("http://localhost/api/episodes", json({ title: "本編の lab-1", slug: "lab-1" }));

    const got = await SELF.fetch("http://localhost/api/episodes/lab~lab-1");
    expect(got.status).toBe(200);
    expect(((await got.json()) as EpisodeMeta).title).toBe("lab-1");

    const lock = await SELF.fetch("http://localhost/api/episodes/lab~lab-1/transcription-lock", { method: "POST" });
    expect(lock.status).toBe(200);
    const inShow = (await (await SELF.fetch("http://localhost/api/shows/lab/episodes/lab-1")).json()) as EpisodeMeta;
    expect(inShow.transcribeStatus).toBe("transcribing");
    const inDefault = (await (await SELF.fetch("http://localhost/api/episodes/lab-1")).json()) as EpisodeMeta;
    expect(inDefault.transcribeStatus).toBe("none");

    const audio = await SELF.fetch("http://localhost/api/episodes/lab~lab-1/audio-url");
    const { downloadUrl } = (await audio.json()) as { downloadUrl: string };
    expect(new URL(downloadUrl).pathname).toMatch(/^\/test-bucket\/shows\/lab\/episodes\/lab-1-/);

    expect((await SELF.fetch("http://localhost/api/episodes/nope~lab-1")).status).toBe(404);
    expect((await SELF.fetch("http://localhost/api/episodes/lab~nope")).status).toBe(404);
  });
});
