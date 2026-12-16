#!/usr/bin/env node
// 出来事（/api/events）を叩くだけの道具。メインエージェントが使う。
//
//   node ops/bin/events.mjs list [--status open|closed|all] [--ep N] [--type T] [--limit N]
//   node ops/bin/events.mjs add TYPE [--ep N] [--episode ID] [--data '{"k":1}'] [--no-wake]
//   node ops/bin/events.mjs claim ID [--by NAME]
//   node ops/bin/events.mjs close ID done|failed|skipped ["一行メモ"]
//
// 環境変数: CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET（Access のサービストークン）
// EVENTS_API で向き先を変えられる（既定 https://caster.image.club/api/events）

const API = process.env.EVENTS_API ?? "https://caster.image.club/api/events";
const [cmd, ...rest] = process.argv.slice(2);

function opt(name) {
  const i = rest.indexOf(name);
  return i >= 0 ? rest[i + 1] : undefined;
}
const positional = rest.filter((a, i) => !a.startsWith("--") && !(i > 0 && rest[i - 1].startsWith("--") && rest[i - 1] !== "--no-wake"));

async function call(method, path, body) {
  const headers = {
    "CF-Access-Client-Id": process.env.CF_ACCESS_CLIENT_ID ?? "",
    "CF-Access-Client-Secret": process.env.CF_ACCESS_CLIENT_SECRET ?? "",
    "User-Agent": "imagecaster-ops/1",
  };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${API}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text.slice(0, 300) };
  }
  if (!res.ok) {
    console.error(`${method} ${path} → ${res.status}`, JSON.stringify(json));
    process.exit(res.status === 409 ? 3 : 1);
  }
  return json;
}

function line(ev) {
  const who = [ev.ep !== undefined ? `#${ev.ep}` : "", ev.episodeId ?? ""].filter(Boolean).join(" ");
  const claim = ev.claimedAt ? ` claimed=${ev.claimedBy}@${ev.claimedAt}` : "";
  const note = ev.note ? ` note=${ev.note}` : "";
  return `${ev.id}  ${ev.status.padEnd(7)} ${ev.type.padEnd(24)} ${who}${claim}${note}${ev.data ? ` data=${JSON.stringify(ev.data)}` : ""}`;
}

switch (cmd) {
  case "list": {
    const q = new URLSearchParams();
    for (const k of ["status", "ep", "type", "limit"]) {
      const v = opt(`--${k}`);
      if (v) q.set(k, v);
    }
    const r = await call("GET", `?${q}`);
    if (!r.events.length) console.log("（なし）");
    for (const ev of r.events) console.log(line(ev));
    if (r.wake) console.log(`wake: ${JSON.stringify(r.wake)}`);
    break;
  }
  case "add": {
    const [type] = positional;
    const body = { type, by: opt("--by") ?? "agent" };
    if (opt("--ep")) body.ep = Number(opt("--ep"));
    if (opt("--episode")) body.episodeId = opt("--episode");
    if (opt("--data")) body.data = JSON.parse(opt("--data"));
    if (rest.includes("--no-wake")) body.wake = false;
    console.log(line(await call("POST", "", body)));
    break;
  }
  case "claim": {
    const [id] = positional;
    console.log(line(await call("POST", `/${id}/claim`, { by: opt("--by") ?? process.env.CLAUDE_SESSION_ID ?? "agent" })));
    break;
  }
  case "close": {
    const [id, status, note] = positional;
    console.log(line(await call("PUT", `/${id}`, { status, ...(note ? { note } : {}) })));
    break;
  }
  default:
    console.error("使い方: list | add TYPE | claim ID | close ID done|failed|skipped [note]");
    process.exit(2);
}
