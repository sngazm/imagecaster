import type { ClipDetail, ClipDraft } from "./api";
import { buildTimeline, toTau } from "./clipTimeline";

/** サムネイルにする動画と、その中の秒 */
export interface ClipThumb {
  src: string;
  at: number;
}

/**
 * 切り抜きのサムネイルに使う場面。CG が流れているところを出す。
 *
 * 画像は作り置かず、置いてある動画の 1 コマをブラウザに出させる。作り置くと、CG が届いた
 * ときと描いたときに作り直す手順が増え、忘れると古い絵が残る。
 *
 * - 描いてあれば、描いた動画の CG が流れているところ
 * - まだなら、下書きに付いた CG の動画そのもの
 * - どちらも無ければ null（CG がまだ届いていない）
 */
export function clipThumb(clip: ClipDetail, draft: ClipDraft | null): ClipThumb | null {
  const cg = draft?.cgs?.[0];
  const version = clip.versions.find((v) => v.n === clip.latest);
  // OK 前の下書きは、前に描いた版とは中身が変わっていることがある
  const rendered = clip.status === "rendered" || clip.status === "published";

  if (cg && !rendered) return { src: cg.video, at: cg.length / 2 };
  if (!version) return null;

  // 下書きより前の版は clip.mp4 が 1 本あるだけ
  const layouts = version.layouts ?? [];
  const name = layouts.includes("landscape") ? "landscape" : (layouts[0] ?? "clip");
  const src = `${clip.baseUrl}/v${version.n}/${name}.mp4`;

  // 下書きに cgs が付く前に手で CG を入れた版は、時刻が版に控えてある
  if (version.thumbAt !== undefined) return { src, at: version.thumbAt };

  const seconds = (t: number) => {
    const tau = draft && toTau(buildTimeline(draft), t);
    return tau == null || !draft ? null : tau / draft.speed;
  };
  const cgStart = cg ? seconds(cg.at) : null;
  if (cg && cgStart !== null) return { src, at: cgStart + cg.length / 2 };

  // CG の無い版は、最初の画像が出ているところ。それも無ければ冒頭の暗転を避けて数秒後
  const card = draft?.cards.length ? seconds(Math.min(...draft.cards.map((c) => c.at))) : null;
  return { src, at: (card ?? 2) + 1 };
}
