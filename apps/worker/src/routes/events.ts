import { Hono } from "hono";
import type { Env } from "../types";
import {
  claimEvent,
  closeEvent,
  getEvent,
  isEventType,
  lastWake,
  listEvents,
  recordEvent,
  type EventType,
} from "../services/events";

/**
 * 出来事（/api/events/* にマウント）
 *
 * Worker・管理画面・手元の道具・エージェント自身が「何が起きたか」を積み、
 * メインエージェントが拾って結果を付ける。何をするかはエージェント側（ops/PLAYBOOK.md）が決める。
 */
export const events = new Hono<{ Bindings: Env }>();

function parseEp(raw: unknown): number | undefined | null {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 && n < 100000 ? n : null;
}

/** 一覧。?status=open|closed|all（既定 open）・?ep=・?episodeId=・?type=・?limit= */
events.get("/", async (c) => {
  const status = c.req.query("status") ?? "open";
  if (status !== "open" && status !== "closed" && status !== "all") {
    return c.json({ error: "status must be open, closed or all" }, 400);
  }
  const ep = parseEp(c.req.query("ep"));
  if (ep === null) return c.json({ error: "Invalid ep" }, 400);
  const type = c.req.query("type");
  if (type !== undefined && !isEventType(type)) return c.json({ error: "Unknown type" }, 400);
  const limitRaw = c.req.query("limit");
  const limit = limitRaw ? Number(limitRaw) : undefined;
  if (limit !== undefined && !(Number.isInteger(limit) && limit > 0)) {
    return c.json({ error: "Invalid limit" }, 400);
  }
  const list = await listEvents(c.env, {
    status,
    ep,
    episodeId: c.req.query("episodeId") || undefined,
    type: type as EventType | undefined,
    limit,
  });
  return c.json({ events: list, wake: await lastWake(c.env) });
});

/** 出来事を積む。wake: false なら起こさない（エージェントが自分で積んで続けて拾うとき） */
events.post("/", async (c) => {
  let body: { type?: unknown; ep?: unknown; episodeId?: unknown; data?: unknown; by?: unknown; wake?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON" }, 400);
  }
  if (!isEventType(body.type)) return c.json({ error: "Unknown type" }, 400);
  const ep = parseEp(body.ep);
  if (ep === null) return c.json({ error: "Invalid ep" }, 400);
  if (body.episodeId !== undefined && typeof body.episodeId !== "string") {
    return c.json({ error: "episodeId must be a string" }, 400);
  }
  if (body.data !== undefined && (typeof body.data !== "object" || body.data === null || Array.isArray(body.data))) {
    return c.json({ error: "data must be an object" }, 400);
  }
  const ev = await recordEvent(
    c.env,
    {
      type: body.type,
      ep,
      episodeId: body.episodeId as string | undefined,
      by: typeof body.by === "string" && body.by ? body.by : "api",
      data: body.data as Record<string, unknown> | undefined,
    },
    { wake: body.wake !== false }
  );
  if (!ev) return c.json({ error: "Failed to record event" }, 500);
  return c.json(ev, 201);
});

events.get("/:id", async (c) => {
  const found = await getEvent(c.env, c.req.param("id"));
  if (!found) return c.json({ error: "Not found" }, 404);
  return c.json(found.ev);
});

/** 取りかかる印。別の実行が付けていれば 409 */
events.post("/:id/claim", async (c) => {
  let by = "agent";
  try {
    const body = (await c.req.json()) as { by?: unknown };
    if (typeof body.by === "string" && body.by) by = body.by;
  } catch {
    // 本文なしでもよい
  }
  const r = await claimEvent(c.env, c.req.param("id"), by);
  if (r.ok) return c.json(r.ev);
  if (r.reason === "not_found") return c.json({ error: "Not found" }, 404);
  return c.json({ error: r.reason === "closed" ? "Already closed" : "Claimed by another run", event: r.ev }, 409);
});

/** 結果を付けて閉じる */
events.put("/:id", async (c) => {
  let body: { status?: unknown; note?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON" }, 400);
  }
  if (body.status !== "done" && body.status !== "failed" && body.status !== "skipped") {
    return c.json({ error: "status must be done, failed or skipped" }, 400);
  }
  if (body.note !== undefined && typeof body.note !== "string") {
    return c.json({ error: "note must be a string" }, 400);
  }
  const ev = await closeEvent(c.env, c.req.param("id"), body.status, body.note as string | undefined);
  if (!ev) return c.json({ error: "Not found" }, 404);
  return c.json(ev);
});
