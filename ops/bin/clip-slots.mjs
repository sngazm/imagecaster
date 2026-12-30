// 切り抜きの投稿の枠（朝 8:00・昼 12:00 JST）の数え方。clip-approve.mjs と clip-stock.mjs が使う。
// 枠の決まりは ops/handlers/clips.md の「投稿の枠」。
//
// 環境変数: CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET

const API = process.env.IMAGECASTER_API ?? "https://caster.image.club/api";
export const HOUR = 3600_000;
export const DAY = 24 * HOUR;
export const MORNING = 8;
export const NOON = 12;
/** 最新回が朝の枠を使う日数 */
export const MORNINGS = 5;
/** 描いて登録するまでの余裕。これより近い枠には入れない */
export const LEAD = 3 * HOUR;
/** 過去回を朝に入れてよいのはこの先まで。遠くまで埋めると、次の最新回の朝とぶつかる */
export const PAST_MORNING_AHEAD = 3 * DAY;

export async function call(method, path, body) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      "CF-Access-Client-Id": process.env.CF_ACCESS_CLIENT_ID ?? "",
      "CF-Access-Client-Secret": process.env.CF_ACCESS_CLIENT_SECRET ?? "",
      "User-Agent": "imagecaster-ops/1",
      ...(body && { "Content-Type": "application/json" }),
    },
    body: body && JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

/** 全回の切り抜きの meta。1 回でも読めなければ止める（枠の重なりを見落とすため） */
export async function allClips(episodes) {
  const byEpisode = new Map();
  const queue = [...episodes];
  await Promise.all(
    Array.from({ length: 24 }, async () => {
      for (let ep = queue.shift(); ep; ep = queue.shift()) {
        const { clips } = await call("GET", `/episodes/${ep.id}/clips`);
        const metas = await Promise.all(clips.map((c) => call("GET", `/episodes/${ep.id}/clips/${c.id}`)));
        byEpisode.set(ep.id, metas);
      }
    }),
  );
  return byEpisode;
}

/** これから出る（OK 済みの）切り抜きの時刻 */
export function takenSlots(byEpisode) {
  const live = [...byEpisode.values()].flat().filter((m) => m.status === "approved" || m.status === "rendered");
  return new Set(live.filter((m) => m.publishAt).map((m) => Date.parse(m.publishAt)));
}

/** from より後の、JST で hour 時ちょうど */
export function nextAt(hour, from) {
  const base = Math.floor((from + 9 * HOUR) / DAY) * DAY - 9 * HOUR + hour * HOUR;
  return base > from ? base : base + DAY;
}

/** 番号つきの、予約中か公開済みの回のうち番号がいちばん大きいもの */
export function latestEpisode(episodes) {
  return episodes
    .filter((e) => /^\d+$/.test(e.id) && (e.publishStatus === "scheduled" || e.publishStatus === "published"))
    .reduce((a, b) => (a && Number(a.id) > Number(b.id) ? a : b), null);
}

/** 過去回を入れてよい枠を早い順に。昼は毎日、朝は最新回の 5 日を除いた、この先 3 日まで */
export function* pastSlots(latest, now) {
  const from = now + LEAD;
  const published = Date.parse(latest?.publishAt ?? "");
  const first = Number.isNaN(published) ? Infinity : nextAt(MORNING, published);
  const reserved = (t) => t >= first && t < first + MORNINGS * DAY;
  let morning = nextAt(MORNING, from);
  let noon = nextAt(NOON, from);
  for (;;) {
    if (morning < noon) {
      if (morning <= now + PAST_MORNING_AHEAD && !reserved(morning)) yield morning;
      morning += DAY;
    } else {
      yield noon;
      noon += DAY;
    }
  }
}

/** 過去回 1 回から昼に出す本数。2 日ごとに回が変わる（2026-12-29 あずまさん「1 つの回から 2 本ずつ」） */
export const NOONS_PER_EPISODE = 2;
/** 昼がこの先これだけ埋まっていなければ、次の回を作り始める。作るのは半日ほどだが、Mac が寝ている日に備える */
const NOON_STOCK = 4 * DAY;
/** 空いた朝がここまで迫ったら、昼が足りていても作り始める。長くすると 2 日より短い間隔で回を使ってしまう */
const MORNING_STOCK = 36 * HOUR;
/** 空いた朝がここまで迫っても埋まっていなければ、予約済みの 1 本を移す */
const MORNING_RESCUE = 12 * HOUR;

export const isMorning = (t) => ((t + 9 * HOUR) % DAY) / HOUR === MORNING;

/**
 * 過去回の在庫。low なら次の回を count 本作る。昼の 2 本に、いま空いている朝のぶんを同じ回から足す。
 * 朝のぶんを別の回から作ると、文字起こしの取り直し（ElevenLabs）が増える。rescue は、作るのが間に合わない朝
 */
export function pastStock(latest, now, taken) {
  const mornings = [];
  const noons = [];
  for (const t of pastSlots(latest, now)) {
    if (t > now + LEAD + NOON_STOCK) break;
    if (!taken.has(t)) (isMorning(t) ? mornings : noons).push(t);
  }
  return {
    free: [...mornings, ...noons].sort((a, b) => a - b),
    low: noons.length > 0 || mornings.some((t) => t <= now + MORNING_STOCK),
    count: NOONS_PER_EPISODE + mornings.length,
    rescue: mornings.filter((t) => t <= now + MORNING_RESCUE),
  };
}

/** 過去回の 1 本を入れる枠。昼に noonsUsed 本入れた回の残りは、空いている朝へ。朝が無ければ昼 */
export function pastSlotFor(latest, now, taken, noonsUsed) {
  let noon;
  for (const t of pastSlots(latest, now)) {
    if (taken.has(t)) continue;
    if (isMorning(t)) {
      if (noonsUsed >= NOONS_PER_EPISODE) return t;
    } else {
      noon ??= t;
      if (noonsUsed < NOONS_PER_EPISODE || t > now + PAST_MORNING_AHEAD) return noon;
    }
  }
}

export function jst(t) {
  return new Date(t).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", dateStyle: "short", timeStyle: "short" });
}
