// 切り抜きの投稿の枠（朝 8:00・昼 12:00・夕方 18:00 JST）の数え方。clip-approve.mjs と clip-stock.mjs が使う。
// 枠の決まりは ops/handlers/clips.md の「投稿の枠」。
//
// 環境変数: CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET

const API = process.env.IMAGECASTER_API ?? "https://caster.image.club/api";
export const HOUR = 3600_000;
export const DAY = 24 * HOUR;
export const MORNING = 8;
export const NOON = 12;
export const EVENING = 18;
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

/** 過去回を入れてよい枠を早い順に。昼と夕方は毎日、朝は最新回の 5 日を除いた、この先 3 日まで */
export function* pastSlots(latest, now, lead = LEAD) {
  const from = now + lead;
  const published = Date.parse(latest?.publishAt ?? "");
  const first = Number.isNaN(published) ? Infinity : nextAt(MORNING, published);
  const reserved = (t) => t >= first && t < first + MORNINGS * DAY;
  const next = [MORNING, NOON, EVENING].map((hour) => nextAt(hour, from));
  for (;;) {
    const i = next.indexOf(Math.min(...next));
    const t = next[i];
    next[i] += DAY;
    if (i !== 0 || (t <= now + PAST_MORNING_AHEAD && !reserved(t))) yield t;
  }
}

/** 過去回 1 回から作る本数。減らすと、回ごとにかかる文字起こしの取り直し（ElevenLabs）が月の枠に収まらない */
export const CLIPS_PER_EPISODE = 4;
/** 同じ回を出してよい間隔（日）。2 なら、同じ日にも続く日にも並ばない */
const GAP_DAYS = 2;
/** 枠がこの先これだけ埋まっていなければ、次の回を作り始める。作るのは半日ほどだが、Mac が寝ている日に備える */
const STOCK = 4 * DAY;
/** 予約がこれだけあれば、間隔が取れずに空いた枠があっても作り足さない（1 週間ぶんほど） */
const STOCK_MAX = 20;
/** 空いた枠がここまで迫ったら、続く日に同じ回になっても手持ちの 1 本で埋める。同じ日には重ねない */
const RESCUE = 12 * HOUR;
/** これより近い予約は動かさない */
const HOLD = HOUR;

const dayOf = (t) => Math.floor((t + 9 * HOUR) / DAY);
/** その回のほかの投稿と、いちばん近いもので何日離れるか */
const apart = (t, times) => Math.min(Infinity, ...times.map((o) => Math.abs(dayOf(t) - dayOf(o))));

/**
 * 過去回の予約を並べ直し、同じ回が続かないように散らす。
 *
 * clips は出した・これから出す過去回の切り抜き { episode, id, at, movable }、taken は最新回の予約の時刻。
 * 早い枠から順に、2 日以上空く回のうち残りの多いものを入れる。どの回も間隔が取れない枠は空けておき（次の回を
 * 作れば埋まる）、12 時間以内に迫ったら続く日の同じ回でも埋める（同じ日には重ねない）。
 * moves は動かすもの、free はこの先 4 日の空き。low なら次の回を作る
 */
export function spreadPast(latest, now, clips, taken) {
  const left = new Map();
  const times = new Map();
  const busy = new Set(taken);
  for (const c of clips) {
    if (!left.has(c.episode)) {
      left.set(c.episode, []);
      times.set(c.episode, []);
    }
    // 手で決めた枠の外の時刻は、そのままにする
    const ours = [MORNING, NOON, EVENING].some((hour) => nextAt(hour, c.at - 1) === c.at);
    if (c.movable && ours && c.at > now + HOLD) {
      left.get(c.episode).push(c);
    } else {
      times.get(c.episode).push(c.at);
      busy.add(c.at);
    }
  }
  for (const list of left.values()) list.sort((a, b) => a.at - b.at);
  const stock = [...left.values()].flat().length;
  let rest = stock;
  const moves = [];
  const free = [];
  for (const t of pastSlots(latest, now, HOLD)) {
    if (rest === 0 && t > now + STOCK) break;
    if (busy.has(t)) continue;
    const [best] = [...left]
      .filter(([, list]) => list.length > 0)
      .map(([episode, list]) => ({ list, times: times.get(episode), gap: apart(t, times.get(episode)) }))
      .sort(
        (a, b) =>
          Math.min(b.gap, GAP_DAYS) - Math.min(a.gap, GAP_DAYS) || b.list.length - a.list.length || b.gap - a.gap,
      );
    if (!best || best.gap < (t > now + RESCUE ? GAP_DAYS : 1)) {
      if (t <= now + STOCK) free.push(t);
      continue;
    }
    const clip = best.list.shift();
    best.times.push(t);
    rest--;
    if (clip.at !== t) moves.push({ clip, to: t });
  }
  return { moves, free, low: free.length > 0 && stock < STOCK_MAX };
}

/** 過去回の 1 本を新しく入れる枠。times は同じ回のほかの投稿の時刻 */
export function pastSlotFor(latest, now, taken, times) {
  for (const t of pastSlots(latest, now)) {
    if (!taken.has(t) && apart(t, times) >= GAP_DAYS) return t;
  }
}

export function jst(t) {
  return new Date(t).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", dateStyle: "short", timeStyle: "short" });
}
