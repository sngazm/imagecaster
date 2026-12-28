import type { Env } from "../types";

/**
 * 出来事（events/）
 *
 * Worker は「何が起きたか」を記録して、メインエージェント（Claude Code の定期実行）を
 * 起こすだけにする。何をするかは決めない。決めるのはエージェントで、手順はリポジトリの
 * ops/PLAYBOOK.md にある。出来事は起こすきっかけと履歴であって、状態の正本ではない
 * （エージェントは実際の状態を確かめてから動き、取りこぼしは 1 時間おきの見回りが拾う）。
 *
 * 置き場所は状態で分ける。未処理（取りかかり中を含む）は events/open/、
 * 済んだもの（done / failed / skipped）は events/closed/。未処理の一覧は open/ を
 * 読むだけで済む。回と種類は customMetadata に入れ、一覧から中身を読まずに絞れる。
 */

export const EVENT_TYPES = [
  "recording.found",
  "rx.done",
  "editing.submitted",
  "roughcut.done",
  "episode.audio_uploaded",
  "transcription.completed",
  "review.ready",
  "episode.published",
  "clip.approved",
  "clip.post_failed",
  "clip.cg_needed",
  "clip.stock_low",
  "discord.command",
] as const;

export type EventType = (typeof EVENT_TYPES)[number];
export type EventStatus = "open" | "done" | "failed" | "skipped";

export interface AgentEvent {
  id: string;
  type: EventType;
  /** 回の番号（編集の段階はエピソードより前なので番号で持つ） */
  ep?: number;
  /** エピソードの slug（エピソードがあるとき） */
  episodeId?: string;
  at: string;
  /** 出した側（admin / worker / agent / wsl など） */
  by: string;
  data?: Record<string, unknown>;
  status: EventStatus;
  claimedAt?: string;
  claimedBy?: string;
  closedAt?: string;
  note?: string;
}

/** 取りかかりの印が外れるまで（その間に終わらなければ、次に起きたものが拾い直す） */
export const CLAIM_TTL_MS = 2 * 60 * 60 * 1000;
/** 同じ間に何度も起こさない（起きた側は未処理をまとめて拾うので、抜けはしない） */
export const WAKE_DEBOUNCE_MS = 2 * 60 * 1000;

const OPEN = "events/open/";
const CLOSED = "events/closed/";
const WAKE_KEY = "events/wake.json";

export function isEventType(x: unknown): x is EventType {
  return typeof x === "string" && (EVENT_TYPES as readonly string[]).includes(x);
}

function newId(now: Date): string {
  const stamp = now.toISOString().replace(/[-:.]/g, "");
  const bytes = new Uint8Array(3);
  crypto.getRandomValues(bytes);
  return `${stamp}-${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function validId(id: string): boolean {
  return /^[0-9TZ]+-[0-9a-f]{6}$/.test(id);
}

async function put(env: Env, prefix: string, ev: AgentEvent): Promise<void> {
  const customMetadata: Record<string, string> = { type: ev.type, status: ev.status };
  if (ev.ep !== undefined) customMetadata.ep = String(ev.ep);
  if (ev.episodeId) customMetadata.episodeId = ev.episodeId;
  await env.R2_BUCKET.put(`${prefix}${ev.id}.json`, JSON.stringify(ev), {
    httpMetadata: { contentType: "application/json" },
    customMetadata,
  });
}

async function read(env: Env, key: string): Promise<AgentEvent | null> {
  const obj = await env.R2_BUCKET.get(key);
  if (!obj) return null;
  try {
    return (await obj.json()) as AgentEvent;
  } catch {
    return null;
  }
}

export interface NewEvent {
  type: EventType;
  ep?: number;
  episodeId?: string;
  by: string;
  data?: Record<string, unknown>;
}

/**
 * 出来事を積んで、エージェントを起こす。
 *
 * 呼んだ側の処理（送信・公開など）は既に済んでいるので、ここでの失敗は投げずに記録だけする。
 * 積めなくても見回りが実際の状態から拾う。
 */
export async function recordEvent(
  env: Env,
  input: NewEvent,
  opts: { wake?: boolean; now?: Date } = {}
): Promise<AgentEvent | null> {
  // あとから作った番組は、メインエージェントの流れ（収録から編集まで）に乗せていない。
  // 積んでも誰も拾わないので積まない
  if (env.SHOW_ID) return null;

  const now = opts.now ?? new Date();
  const ev: AgentEvent = {
    id: newId(now),
    type: input.type,
    ...(input.ep !== undefined ? { ep: input.ep } : {}),
    ...(input.episodeId ? { episodeId: input.episodeId } : {}),
    at: now.toISOString(),
    by: input.by,
    ...(input.data ? { data: input.data } : {}),
    status: "open",
  };
  try {
    await put(env, OPEN, ev);
  } catch (err) {
    console.error(`[events] ${ev.type} を積めなかった:`, err);
    return null;
  }
  if (opts.wake !== false) {
    await wakeAgent(env, ev, now);
  }
  return ev;
}

export interface WakeState {
  at: string;
  eventId?: string;
  ok: boolean;
  status?: number;
  error?: string;
}

/**
 * メインエージェント（定期実行）を HTTP で起こす。
 * AGENT_FIRE_URL / AGENT_FIRE_TOKEN が無ければ何もしない（見回りだけで回る）。
 * 2 分以内に起こしていれば省く。
 */
export async function wakeAgent(env: Env, ev?: AgentEvent, now: Date = new Date()): Promise<WakeState | null> {
  if (!env.AGENT_FIRE_URL || !env.AGENT_FIRE_TOKEN) return null;

  const last = await env.R2_BUCKET.get(WAKE_KEY);
  if (last) {
    try {
      const prev = (await last.json()) as WakeState;
      if (prev.ok && now.getTime() - Date.parse(prev.at) < WAKE_DEBOUNCE_MS) return null;
    } catch {
      // 読めなければ起こす
    }
  }

  const text = ev
    ? `event ${ev.id} ${ev.type}${ev.ep !== undefined ? ` #${ev.ep}` : ""}${ev.episodeId ? ` ${ev.episodeId}` : ""}`
    : "wake";
  const state: WakeState = { at: now.toISOString(), ...(ev ? { eventId: ev.id } : {}), ok: false };
  try {
    const res = await fetch(env.AGENT_FIRE_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.AGENT_FIRE_TOKEN}`,
        "anthropic-version": "2026-10-21",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(10_000),
    });
    state.ok = res.ok;
    state.status = res.status;
    if (!res.ok) state.error = (await res.text()).slice(0, 500);
  } catch (err) {
    state.error = err instanceof Error ? err.message : String(err);
  }
  if (!state.ok) console.error(`[events] エージェントを起こせなかった: ${state.status ?? ""} ${state.error ?? ""}`);
  await env.R2_BUCKET.put(WAKE_KEY, JSON.stringify(state), {
    httpMetadata: { contentType: "application/json" },
  });
  return state;
}

export async function lastWake(env: Env): Promise<WakeState | null> {
  const obj = await env.R2_BUCKET.get(WAKE_KEY);
  if (!obj) return null;
  try {
    return (await obj.json()) as WakeState;
  } catch {
    return null;
  }
}

export interface ListFilter {
  status?: "open" | "closed" | "all";
  ep?: number;
  episodeId?: string;
  type?: EventType;
  limit?: number;
}

/** 古い順。open は未処理だけ、closed は済んだもの、all は両方 */
export async function listEvents(env: Env, f: ListFilter = {}): Promise<AgentEvent[]> {
  const which = f.status ?? "open";
  const prefixes = which === "open" ? [OPEN] : which === "closed" ? [CLOSED] : [OPEN, CLOSED];
  const keys: string[] = [];
  for (const prefix of prefixes) {
    let cursor: string | undefined;
    do {
      // include は古い型定義に無いが、実行環境は受け付ける（無いと customMetadata が付かない）
      const listed = await env.R2_BUCKET.list({ prefix, cursor, include: ["customMetadata"] } as R2ListOptions);
      for (const obj of listed.objects) {
        const m = obj.customMetadata ?? {};
        if (f.ep !== undefined && m.ep !== String(f.ep)) continue;
        if (f.episodeId && m.episodeId !== f.episodeId) continue;
        if (f.type && m.type !== f.type) continue;
        keys.push(obj.key);
      }
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
  }
  // id は時刻から始まるので、名前順が時刻順
  keys.sort((a, b) => a.slice(a.lastIndexOf("/")).localeCompare(b.slice(b.lastIndexOf("/"))));
  const picked = f.limit ? keys.slice(-f.limit) : keys;
  const events: AgentEvent[] = [];
  for (const key of picked) {
    const ev = await read(env, key);
    if (ev) events.push(ev);
  }
  return events;
}

export async function getEvent(env: Env, id: string): Promise<{ ev: AgentEvent; open: boolean } | null> {
  if (!validId(id)) return null;
  const open = await read(env, `${OPEN}${id}.json`);
  if (open) return { ev: open, open: true };
  const closed = await read(env, `${CLOSED}${id}.json`);
  return closed ? { ev: closed, open: false } : null;
}

export type ClaimResult =
  | { ok: true; ev: AgentEvent }
  | { ok: false; reason: "not_found" | "closed" | "claimed"; ev?: AgentEvent };

/** 取りかかる印を付ける。別の実行が 2 時間以内に付けていれば断る */
export async function claimEvent(env: Env, id: string, by: string, now: Date = new Date()): Promise<ClaimResult> {
  const found = await getEvent(env, id);
  if (!found) return { ok: false, reason: "not_found" };
  if (!found.open) return { ok: false, reason: "closed", ev: found.ev };
  const ev = found.ev;
  if (ev.claimedAt && now.getTime() - Date.parse(ev.claimedAt) < CLAIM_TTL_MS && ev.claimedBy !== by) {
    return { ok: false, reason: "claimed", ev };
  }
  ev.claimedAt = now.toISOString();
  ev.claimedBy = by;
  await put(env, OPEN, ev);
  return { ok: true, ev };
}

/** 結果を付けて閉じる（done / failed / skipped） */
export async function closeEvent(
  env: Env,
  id: string,
  status: Exclude<EventStatus, "open">,
  note: string | undefined,
  now: Date = new Date()
): Promise<AgentEvent | null> {
  const found = await getEvent(env, id);
  if (!found) return null;
  const ev = found.ev;
  ev.status = status;
  ev.closedAt = now.toISOString();
  if (note !== undefined) ev.note = note;
  await put(env, CLOSED, ev);
  if (found.open) await env.R2_BUCKET.delete(`${OPEN}${id}.json`);
  return ev;
}
