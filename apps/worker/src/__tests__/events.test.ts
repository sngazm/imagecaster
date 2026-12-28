import { describe, it, expect, afterEach, vi } from "vitest";
import { SELF, env } from "cloudflare:test";
import { recordEvent, wakeAgent, claimEvent, WAKE_DEBOUNCE_MS } from "../services/events";
import type { Env } from "../types";

type Ev = { id: string; type: string; ep?: number; status: string; claimedBy?: string; note?: string; data?: Record<string, unknown> };

function post(body: unknown) {
  return SELF.fetch("http://localhost/api/events", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function list(q = "") {
  return (await (await SELF.fetch(`http://localhost/api/events${q}`)).json()) as { events: Ev[] };
}

function claim(id: string, by: string) {
  return SELF.fetch(`http://localhost/api/events/${id}/claim`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ by }),
  });
}

function close(id: string, body: unknown) {
  return SELF.fetch(`http://localhost/api/events/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("出来事を積む・拾う・閉じる", () => {
  it("積んだものが未処理の一覧に古い順で出て、回で絞れる", async () => {
    expect((await post({ type: "recording.found", ep: 297, by: "agent" })).status).toBe(201);
    expect((await post({ type: "editing.submitted", ep: 296 })).status).toBe(201);
    const all = await list();
    expect(all.events.map((e) => e.type)).toEqual(["recording.found", "editing.submitted"]);
    const only = await list("?ep=296");
    expect(only.events).toHaveLength(1);
    expect(only.events[0]).toMatchObject({ type: "editing.submitted", ep: 296, status: "open", by: "api" });
  });

  it("切り抜きの CG 待ち（エージェントが積む）を受け取る", async () => {
    const res = await post({ type: "clip.cg_needed", episodeId: "297", by: "agent", data: { clips: [{ id: "c1" }] } });
    expect(res.status).toBe(201);
    expect(((await res.json()) as Ev).type).toBe("clip.cg_needed");
  });

  it("過去回の切り抜きの在庫切れ（見回りが積む）を受け取る", async () => {
    const res = await post({ type: "clip.stock_low", ep: 292, episodeId: "292", by: "agent" });
    expect(res.status).toBe(201);
    expect(((await res.json()) as Ev).type).toBe("clip.stock_low");
  });

  it("知らない種類や壊れた値は断る", async () => {
    expect((await post({ type: "nope" })).status).toBe(400);
    expect((await post({ type: "rx.done", ep: "abc" })).status).toBe(400);
    expect((await post({ type: "rx.done", data: [1] })).status).toBe(400);
    expect((await SELF.fetch("http://localhost/api/events?status=weird")).status).toBe(400);
  });

  it("別の実行が取りかかっていれば断り、同じ実行なら取り直せる", async () => {
    const ev = (await (await post({ type: "rx.done", ep: 297 })).json()) as Ev;
    const first = await claim(ev.id, "run-a");
    expect(first.status).toBe(200);
    expect(((await first.json()) as Ev).claimedBy).toBe("run-a");
    expect((await claim(ev.id, "run-b")).status).toBe(409);
    expect((await claim(ev.id, "run-a")).status).toBe(200);
  });

  it("取りかかりの印は 2 時間で外れる", async () => {
    const ev = await recordEvent(env as Env, { type: "rx.done", ep: 297, by: "agent" }, { wake: false });
    const t0 = new Date("2026-12-16T00:00:00Z");
    expect((await claimEvent(env as Env, ev!.id, "run-a", t0)).ok).toBe(true);
    expect((await claimEvent(env as Env, ev!.id, "run-b", new Date(t0.getTime() + 60 * 60 * 1000))).ok).toBe(false);
    expect((await claimEvent(env as Env, ev!.id, "run-b", new Date(t0.getTime() + 2 * 60 * 60 * 1000))).ok).toBe(true);
  });

  it("閉じると未処理から消え、済んだほうに結果つきで残る", async () => {
    const ev = (await (await post({ type: "editing.submitted", ep: 296 })).json()) as Ev;
    const res = await close(ev.id, { status: "done", note: "0296_rough_2 — Archive.zip を置いた" });
    expect(res.status).toBe(200);
    expect((await list()).events).toHaveLength(0);
    const closed = await list("?status=closed");
    expect(closed.events[0]).toMatchObject({ id: ev.id, status: "done", note: "0296_rough_2 — Archive.zip を置いた" });
    expect((await claim(ev.id, "run-a")).status).toBe(409);
    expect((await SELF.fetch(`http://localhost/api/events/${ev.id}`)).status).toBe(200);
  });

  it("閉じる値が違えば断り、無い id は 404", async () => {
    const ev = (await (await post({ type: "rx.done" })).json()) as Ev;
    expect((await close(ev.id, { status: "open" })).status).toBe(400);
    expect((await close("20261216T000000000Z-abcdef", { status: "done" })).status).toBe(404);
    expect((await SELF.fetch("http://localhost/api/events/../../index")).status).toBe(404);
  });

  it("削除候補の送信で editing.submitted が積まれる", async () => {
    await SELF.fetch("http://localhost/api/editing/296/candidates", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cands: [{ id: 1, reason: "段取り", rec: "cut", s: 1, e: 2, ctx: [0, 3], lines: [] }],
      }),
    });
    const res = await SELF.fetch("http://localhost/api/editing/296/submit", { method: "POST" });
    expect(res.status).toBe(200);
    const { submittedAt } = (await res.json()) as { submittedAt: string };
    const evs = (await list("?type=editing.submitted")).events;
    expect(evs).toHaveLength(1);
    expect(evs[0]).toMatchObject({ ep: 296, data: { submittedAt } });
  });
});

describe("エージェントを起こす", () => {
  const withFire = { ...(env as Env), AGENT_FIRE_URL: "https://fire.test/v1/claude_code/routines/trig_x/fire", AGENT_FIRE_TOKEN: "tok" };

  it("入口が無ければ何もしない", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    expect(await wakeAgent(env as Env)).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("出来事を添えて起こし、2 分以内の 2 回目は省く", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response("{}", { status: 200 });
    });
    const t0 = new Date("2026-12-16T03:00:00Z");
    const ev = await recordEvent(withFire, { type: "editing.submitted", ep: 296, by: "admin" }, { now: t0 });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(withFire.AGENT_FIRE_URL);
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer tok");
    expect(headers["anthropic-version"]).toBeTruthy();
    expect(JSON.parse(calls[0].init.body as string).text).toBe(`event ${ev!.id} editing.submitted #296`);

    await recordEvent(withFire, { type: "rx.done", ep: 297, by: "agent" }, { now: new Date(t0.getTime() + 60_000) });
    expect(calls).toHaveLength(1);
    await recordEvent(withFire, { type: "rx.done", ep: 297, by: "agent" }, { now: new Date(t0.getTime() + WAKE_DEBOUNCE_MS + 1) });
    expect(calls).toHaveLength(2);
  });

  it("起こせなかったら記録して、次はすぐ起こし直す", async () => {
    let n = 0;
    vi.stubGlobal("fetch", async () => {
      n++;
      return new Response("rate limited", { status: n === 1 ? 429 : 200 });
    });
    const t0 = new Date("2026-12-16T04:00:00Z");
    const first = await wakeAgent(withFire, undefined, t0);
    expect(first).toMatchObject({ ok: false, status: 429 });
    const second = await wakeAgent(withFire, undefined, new Date(t0.getTime() + 1000));
    expect(second).toMatchObject({ ok: true });
    const shown = (await (await SELF.fetch("http://localhost/api/events")).json()) as { wake: { ok: boolean } };
    expect(shown.wake.ok).toBe(true);
  });
});
