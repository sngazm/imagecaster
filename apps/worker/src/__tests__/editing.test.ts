import { describe, it, expect } from "vitest";
import { SELF, env } from "cloudflare:test";

const cand = (id: number, extra: Record<string, unknown> = {}) => ({
  id,
  reason: "収録の段取り",
  rec: "cut",
  s: 10 + id,
  e: 20 + id,
  ctx: [2 + id, 28 + id],
  lines: [{ sp: "あずま", s: 11, e: 12, t: "遅くなってすいません", cut: true }],
  ...extra,
});

function putCands(ep: number, cands: unknown[], parts?: string[]) {
  return SELF.fetch(`http://localhost/api/editing/${ep}/candidates`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cands, parts }),
  });
}

function decide(ep: number, id: number, body: unknown, email?: string) {
  return SELF.fetch(`http://localhost/api/editing/${ep}/decisions/${id}`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      ...(email ? { "Cf-Access-Authenticated-User-Email": email } : {}),
    },
    body: JSON.stringify(body),
  });
}

async function getEp(ep: number) {
  return (await (await SELF.fetch(`http://localhost/api/editing/${ep}`)).json()) as {
    cands: { id: number; part?: number }[];
    decisions: Record<string, { v: string | null; note: string; by?: string }>;
    note: string;
    parts?: string[];
  };
}

describe("編集の削除候補", () => {
  it("候補を置くと、推測できない名前の場所に保存される", async () => {
    const res = await putCands(901, [cand(1), cand(2)]);
    expect(res.status).toBe(200);

    const listed = await env.R2_BUCKET.list({ prefix: "editing/901-" });
    const keys = listed.objects.map((o) => o.key);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^editing\/901-[0-9a-f]{32}\/candidates\.json$/);
  });

  it("選択を保存して読み返せる。選んだ人も残る", async () => {
    await putCands(902, [cand(1), cand(2)]);
    expect((await decide(902, 1, { v: "cut" }, "a@example.com")).status).toBe(200);
    expect((await decide(902, 2, { v: "keep", note: "残す" })).status).toBe(200);

    const data = await getEp(902);
    expect(data.decisions["1"]).toMatchObject({ v: "cut", by: "a@example.com" });
    expect(data.decisions["2"]).toMatchObject({ v: "keep", note: "残す" });
  });

  it("メモだけ変えても選択は残り、選択だけ変えてもメモは残る", async () => {
    await putCands(903, [cand(1)]);
    await decide(903, 1, { v: "adjust", note: "頭を 1 秒残す" });
    await decide(903, 1, { v: "cut" });
    expect((await getEp(903)).decisions["1"]).toMatchObject({ v: "cut", note: "頭を 1 秒残す" });
  });

  it("候補を置き直しても、決めた選択は消えない", async () => {
    await putCands(904, [cand(1), cand(2)]);
    await decide(904, 1, { v: "cut" });
    await putCands(904, [cand(1), cand(2), cand(3)]);

    const data = await getEp(904);
    expect(data.cands).toHaveLength(3);
    expect(data.decisions["1"].v).toBe("cut");
    // 置き場所は増えない
    const listed = await env.R2_BUCKET.list({ prefix: "editing/904-", delimiter: "/" });
    expect(listed.delimitedPrefixes).toHaveLength(1);
  });

  it("複数ファイルの回は part とファイル名を持てる", async () => {
    await putCands(905, [cand(1, { part: 0 }), cand(2, { part: 1 })], ["0905_1_azuma_de.mp3", "0905_2_azuma_de.mp3"]);
    const data = await getEp(905);
    expect(data.cands.map((c) => c.part)).toEqual([0, 1]);
    expect(data.parts).toEqual(["0905_1_azuma_de.mp3", "0905_2_azuma_de.mp3"]);
  });

  it("おかしな入力は断る", async () => {
    expect((await putCands(906, [{ id: 1 }])).status).toBe(400);
    expect((await putCands(906, [cand(1), cand(1)])).status).toBe(400);
    await putCands(906, [cand(1)]);
    expect((await decide(906, 1, { v: "maybe" })).status).toBe(400);
    expect((await decide(906, 9, { v: "cut" })).status).toBe(404);
    expect((await SELF.fetch("http://localhost/api/editing/abc")).status).toBe(400);
    expect((await SELF.fetch("http://localhost/api/editing/907")).status).toBe(404);
  });

  it("音声を置いて、全体と範囲指定で読める", async () => {
    await putCands(908, [cand(1)]);
    const bytes = new Uint8Array(100).map((_, i) => i);
    const put = await SELF.fetch("http://localhost/api/editing/908/audio/1_before.mp3", {
      method: "PUT",
      body: bytes,
    });
    expect(put.status).toBe(200);

    const whole = await SELF.fetch("http://localhost/api/editing/908/audio/1_before.mp3");
    expect(whole.status).toBe(200);
    expect(whole.headers.get("Content-Type")).toBe("audio/mpeg");
    expect(new Uint8Array(await whole.arrayBuffer())).toHaveLength(100);

    const part = await SELF.fetch("http://localhost/api/editing/908/audio/1_before.mp3", {
      headers: { Range: "bytes=10-19" },
    });
    expect(part.status).toBe(206);
    expect(part.headers.get("Content-Range")).toBe("bytes 10-19/100");
    expect([...new Uint8Array(await part.arrayBuffer())]).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);

    expect((await SELF.fetch("http://localhost/api/editing/908/audio/..%2Fx.mp3")).status).toBe(400);
  });

  it("全体へのメモと、回の一覧", async () => {
    await putCands(909, [cand(1), cand(2)]);
    await decide(909, 2, { v: "keep" });
    const res = await SELF.fetch("http://localhost/api/editing/909/note", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ note: "31:40 も詰めたい" }),
    });
    expect(res.status).toBe(200);
    expect((await getEp(909)).note).toBe("31:40 も詰めたい");

    const list = (await (await SELF.fetch("http://localhost/api/editing")).json()) as {
      episodes: { ep: number; total: number; decided: number }[];
    };
    expect(list.episodes.find((e) => e.ep === 909)).toMatchObject({ total: 2, decided: 1 });
  });
});

describe("荒編集の送信と状況", () => {
  const source = { dir: "2020_ImageCast/record/record_2026/2026-12-15", parts: [{ azuma: "0296_azuma_de.mp3", tettou: "0296_tettou771_de.mp3" }] };

  it("素材の在りかを候補と一緒に置ける。形が違えば 400", async () => {
    const ok = await SELF.fetch("http://localhost/api/editing/601/candidates", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cands: [cand(1)], source }),
    });
    expect(ok.status).toBe(200);
    const got = (await (await SELF.fetch("http://localhost/api/editing/601")).json()) as { source: typeof source };
    expect(got.source).toEqual(source);
    const bad = await SELF.fetch("http://localhost/api/editing/601/candidates", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cands: [cand(1)], source: { dir: 1 } }),
    });
    expect(bad.status).toBe(400);
  });

  it("送信すると拾う番になり、できたと付けると外れる。送り直すとまた拾う", async () => {
    await putCands(602, [cand(1)]);
    const pending = async () =>
      ((await (await SELF.fetch("http://localhost/api/editing/pending")).json()) as { episodes: { ep: number; submittedAt: string }[] }).episodes.filter(
        (x) => x.ep === 602,
      );
    expect(await pending()).toHaveLength(0);

    const sub = await SELF.fetch("http://localhost/api/editing/602/submit", {
      method: "POST",
      headers: { "Cf-Access-Authenticated-User-Email": "a@example.com" },
    });
    expect(sub.status).toBe(200);
    const [p] = await pending();
    expect(p.submittedAt).toBeTruthy();

    const putBuild = (body: unknown) =>
      SELF.fetch("http://localhost/api/editing/602/build", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await putBuild({ submittedAt: p.submittedAt, status: "building" })).status).toBe(200);
    expect(await pending()).toHaveLength(1);
    expect((await putBuild({ submittedAt: p.submittedAt, status: "done", file: "x/0602_rough — Archive.zip" })).status).toBe(200);
    expect(await pending()).toHaveLength(0);

    const got = (await (await SELF.fetch("http://localhost/api/editing/602")).json()) as {
      submittedBy: string;
      build: { status: string; file: string };
    };
    expect(got.submittedBy).toBe("a@example.com");
    expect(got.build.status).toBe("done");

    await new Promise((r) => setTimeout(r, 5));
    await SELF.fetch("http://localhost/api/editing/602/submit", { method: "POST" });
    expect(await pending()).toHaveLength(1);

    expect((await putBuild({ status: "done" })).status).toBe(400);
    expect((await putBuild({ submittedAt: "x", status: "ok" })).status).toBe(400);
  });

  it("材料の JSON を置いて読める", async () => {
    await putCands(603, [cand(1)]);
    const put = await SELF.fetch("http://localhost/api/editing/603/files/stt_0_azuma.json", {
      method: "PUT",
      body: JSON.stringify({ words: [] }),
    });
    expect(put.status).toBe(200);
    const got = await SELF.fetch("http://localhost/api/editing/603/files/stt_0_azuma.json");
    expect(await got.json()).toEqual({ words: [] });
    expect((await SELF.fetch("http://localhost/api/editing/603/files/../x.json")).status).not.toBe(200);
    expect((await SELF.fetch("http://localhost/api/editing/603/files/a.mp3", { method: "PUT", body: "x" })).status).toBe(400);
  });
});
