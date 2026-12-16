import { Hono } from "hono";
import type { Env } from "../types";

/**
 * 編集の削除候補（/api/editing/* にマウント）
 *
 * 荒編集を作る前に、文字起こしから「切るかどうか」の候補を出して、人が取捨選択する。
 * 候補を作るのは手元（Claude）、選ぶのは管理画面。結果を読んで荒編集（Ferrite の
 * アーカイブ）を作るのも手元。エピソードを作る前の段階なので、回の番号で持つ。
 *
 * R2 は公開ドメインから読めるので、回ごとの置き場所の名前に推測できない token を混ぜる
 * （editing/{ep}-{token}/）。公開ドメインは一覧を出さないので、token を知らなければ
 * 中身（切る予定の発言や音声）に届かない。Worker は一覧から token を引く。
 */
export const editing = new Hono<{ Bindings: Env }>();

export interface EditingLine {
  sp: string;
  s: number;
  e: number;
  t: string;
  cut: boolean;
}

export interface EditingCandidate {
  id: number;
  reason: string;
  /** cut = 切るのをおすすめ、maybe = 迷う */
  rec: "cut" | "maybe";
  /** 収録が複数ファイルに分かれた回で、何番目のファイルか（0 始まり） */
  part?: number;
  /** 編集前の時刻（そのファイルの頭からの秒） */
  s: number;
  e: number;
  /** 音声に入れた前後込みの範囲 */
  ctx: [number, number];
  lines: EditingLine[];
}

export interface EditingCandidates {
  ep: number;
  /** 編集前のファイル名（パート順） */
  parts?: string[];
  cands: EditingCandidate[];
  createdAt: string;
}

export type Choice = "cut" | "keep" | "adjust";

export interface EditingDecision {
  v: Choice | null;
  note: string;
  at: string;
  by?: string;
}

export interface EditingDecisions {
  decisions: Record<string, EditingDecision>;
  note: string;
  noteAt?: string;
}

const CHOICES: Choice[] = ["cut", "keep", "adjust"];
const AUDIO_NAME = /^[A-Za-z0-9_-]{1,64}\.mp3$/;

function parseEp(raw: string): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 && n < 100000 ? n : null;
}

function randomToken(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** その回の置き場所（無ければ null） */
async function findBase(env: Env, ep: number): Promise<string | null> {
  const listed = await env.R2_BUCKET.list({ prefix: `editing/${ep}-`, delimiter: "/" });
  const prefix = listed.delimitedPrefixes[0];
  return prefix ?? null;
}

async function ensureBase(env: Env, ep: number): Promise<string> {
  return (await findBase(env, ep)) ?? `editing/${ep}-${randomToken()}/`;
}

async function readJson<T>(env: Env, key: string): Promise<T | null> {
  const obj = await env.R2_BUCKET.get(key);
  if (!obj) return null;
  try {
    return JSON.parse(await obj.text()) as T;
  } catch {
    return null;
  }
}

async function writeJson(env: Env, key: string, data: unknown): Promise<void> {
  await env.R2_BUCKET.put(key, JSON.stringify(data), {
    httpMetadata: { contentType: "application/json" },
  });
}

function emptyDecisions(): EditingDecisions {
  return { decisions: {}, note: "" };
}

function validCandidate(c: unknown): c is EditingCandidate {
  if (!c || typeof c !== "object") return false;
  const x = c as Record<string, unknown>;
  return (
    Number.isInteger(x.id) &&
    typeof x.reason === "string" &&
    (x.rec === "cut" || x.rec === "maybe") &&
    typeof x.s === "number" &&
    typeof x.e === "number" &&
    x.e > x.s &&
    Array.isArray(x.ctx) &&
    x.ctx.length === 2 &&
    Array.isArray(x.lines) &&
    (x.part === undefined || (Number.isInteger(x.part) && (x.part as number) >= 0))
  );
}

/** 候補のある回の一覧（新しい回から） */
editing.get("/", async (c) => {
  const listed = await c.env.R2_BUCKET.list({ prefix: "editing/", delimiter: "/" });
  const items = [];
  for (const prefix of listed.delimitedPrefixes) {
    const ep = parseEp(prefix.slice("editing/".length).split("-")[0]);
    if (!ep) continue;
    const cands = await readJson<EditingCandidates>(c.env, `${prefix}candidates.json`);
    if (!cands) continue;
    const dec = (await readJson<EditingDecisions>(c.env, `${prefix}decisions.json`)) ?? emptyDecisions();
    const decided = cands.cands.filter((x) => dec.decisions[String(x.id)]?.v).length;
    items.push({ ep, total: cands.cands.length, decided, createdAt: cands.createdAt });
  }
  items.sort((a, b) => b.ep - a.ep);
  return c.json({ episodes: items });
});

/** 候補と、これまでの選択 */
editing.get("/:ep", async (c) => {
  const ep = parseEp(c.req.param("ep"));
  if (!ep) return c.json({ error: "Invalid episode number" }, 400);
  const base = await findBase(c.env, ep);
  const cands = base ? await readJson<EditingCandidates>(c.env, `${base}candidates.json`) : null;
  if (!base || !cands) return c.json({ error: "Not found" }, 404);
  const dec = (await readJson<EditingDecisions>(c.env, `${base}decisions.json`)) ?? emptyDecisions();
  return c.json({ ...cands, decisions: dec.decisions, note: dec.note });
});

/**
 * 候補を置く（手元から）
 *
 * 置き直しても、すでに決めた選択は残す（同じ id の候補に効く）。消えた id の選択も
 * 消さずに残しておく。候補を出し直したときに、前の判断が分かるように。
 */
editing.put("/:ep/candidates", async (c) => {
  const ep = parseEp(c.req.param("ep"));
  if (!ep) return c.json({ error: "Invalid episode number" }, 400);
  let body: { cands?: unknown; parts?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON" }, 400);
  }
  if (!Array.isArray(body.cands) || !body.cands.every(validCandidate)) {
    return c.json({ error: "cands must be an array of candidates" }, 400);
  }
  const ids = body.cands.map((x) => x.id);
  if (new Set(ids).size !== ids.length) return c.json({ error: "Duplicate candidate id" }, 400);
  const parts = Array.isArray(body.parts) && body.parts.every((p) => typeof p === "string") ? (body.parts as string[]) : undefined;

  const base = await ensureBase(c.env, ep);
  const data: EditingCandidates = { ep, parts, cands: body.cands, createdAt: new Date().toISOString() };
  await writeJson(c.env, `${base}candidates.json`, data);
  return c.json({ success: true, total: data.cands.length });
});

/** 候補の音声を置く（手元から。{id}_before.mp3 と {id}_after.mp3） */
editing.put("/:ep/audio/:name", async (c) => {
  const ep = parseEp(c.req.param("ep"));
  const name = c.req.param("name");
  if (!ep || !AUDIO_NAME.test(name)) return c.json({ error: "Invalid path" }, 400);
  const base = await findBase(c.env, ep);
  if (!base) return c.json({ error: "Put candidates first" }, 404);
  const body = await c.req.arrayBuffer();
  if (body.byteLength === 0) return c.json({ error: "Empty body" }, 400);
  await c.env.R2_BUCKET.put(`${base}audio/${name}`, body, {
    httpMetadata: { contentType: "audio/mpeg" },
  });
  return c.json({ success: true });
});

/** 候補の音声（管理画面の再生用。Range にも応える） */
editing.get("/:ep/audio/:name", async (c) => {
  const ep = parseEp(c.req.param("ep"));
  const name = c.req.param("name");
  if (!ep || !AUDIO_NAME.test(name)) return c.json({ error: "Invalid path" }, 400);
  const base = await findBase(c.env, ep);
  if (!base) return c.json({ error: "Not found" }, 404);

  const key = `${base}audio/${name}`;
  const rangeHeader = c.req.header("Range");
  const m = rangeHeader?.match(/^bytes=(\d+)-(\d*)$/);
  if (m) {
    const head = await c.env.R2_BUCKET.head(key);
    if (!head) return c.json({ error: "Not found" }, 404);
    const start = Number(m[1]);
    const end = m[2] ? Math.min(Number(m[2]), head.size - 1) : head.size - 1;
    if (start >= head.size || end < start) {
      return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${head.size}` } });
    }
    const obj = await c.env.R2_BUCKET.get(key, { range: { offset: start, length: end - start + 1 } });
    if (!obj) return c.json({ error: "Not found" }, 404);
    return new Response(obj.body, {
      status: 206,
      headers: {
        "Content-Type": "audio/mpeg",
        "Content-Range": `bytes ${start}-${end}/${head.size}`,
        "Content-Length": String(end - start + 1),
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, max-age=3600",
      },
    });
  }
  const obj = await c.env.R2_BUCKET.get(key);
  if (!obj) return c.json({ error: "Not found" }, 404);
  return new Response(obj.body, {
    headers: {
      "Content-Type": "audio/mpeg",
      "Content-Length": String(obj.size),
      "Accept-Ranges": "bytes",
      "Cache-Control": "private, max-age=3600",
    },
  });
});

/** 一つの候補について選ぶ（管理画面から） */
editing.put("/:ep/decisions/:id", async (c) => {
  const ep = parseEp(c.req.param("ep"));
  const id = c.req.param("id");
  if (!ep || !/^\d+$/.test(id)) return c.json({ error: "Invalid path" }, 400);
  const base = await findBase(c.env, ep);
  const cands = base ? await readJson<EditingCandidates>(c.env, `${base}candidates.json`) : null;
  if (!base || !cands) return c.json({ error: "Not found" }, 404);
  if (!cands.cands.some((x) => String(x.id) === id)) return c.json({ error: "Unknown candidate" }, 404);

  let body: { v?: unknown; note?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON" }, 400);
  }
  const v = body.v === null || body.v === undefined ? null : body.v;
  if (v !== null && !CHOICES.includes(v as Choice)) return c.json({ error: "v must be cut, keep or adjust" }, 400);
  if (body.note !== undefined && typeof body.note !== "string") return c.json({ error: "note must be a string" }, 400);

  const key = `${base}decisions.json`;
  const dec = (await readJson<EditingDecisions>(c.env, key)) ?? emptyDecisions();
  const prev = dec.decisions[id];
  const by = c.req.header("Cf-Access-Authenticated-User-Email") ?? undefined;
  dec.decisions[id] = {
    v: v as Choice | null,
    note: typeof body.note === "string" ? body.note : (prev?.note ?? ""),
    at: new Date().toISOString(),
    ...(by ? { by } : {}),
  };
  await writeJson(c.env, key, dec);
  return c.json({ success: true, decision: dec.decisions[id] });
});

/** 候補にない箇所や全体へのメモ */
editing.put("/:ep/note", async (c) => {
  const ep = parseEp(c.req.param("ep"));
  if (!ep) return c.json({ error: "Invalid episode number" }, 400);
  const base = await findBase(c.env, ep);
  if (!base) return c.json({ error: "Not found" }, 404);
  let body: { note?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON" }, 400);
  }
  if (typeof body.note !== "string") return c.json({ error: "note must be a string" }, 400);
  const key = `${base}decisions.json`;
  const dec = (await readJson<EditingDecisions>(c.env, key)) ?? emptyDecisions();
  dec.note = body.note;
  dec.noteAt = new Date().toISOString();
  await writeJson(c.env, key, dec);
  return c.json({ success: true });
});
