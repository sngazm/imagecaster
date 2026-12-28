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

export function jst(t) {
  return new Date(t).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", dateStyle: "short", timeStyle: "short" });
}
