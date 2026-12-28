import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import type { ClipListEntry } from "../lib/api";
import { CLIP_STATUS } from "../lib/clipStatus";
import { clipThumb } from "../lib/clipThumb";
import type { ClipThumb } from "../lib/clipThumb";

/**
 * この回の切り抜きを、CG が流れている場面のサムネイルで並べる。押すとビューワーへ。
 *
 * 下書きを作るのも描くのも手元の道具（imagecaster-video）。ここは並べるだけで、
 * 確かめて直すのは押した先の画面。1 本も無い回のほうが多いので、無ければ何も出さない。
 */
export function ClipsPanel({ episodeId }: { episodeId: string }) {
  const [clips, setClips] = useState<ClipListEntry[]>([]);

  useEffect(() => {
    let alive = true;
    setClips([]);
    api
      .getClips(episodeId)
      .then((r) => alive && setClips(r.clips))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [episodeId]);

  if (clips.length === 0) return null;

  return (
    <div className="card p-6">
      <h2 className="text-sm font-medium text-[var(--color-text-secondary)] mb-4 flex items-center gap-2">
        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 10l4.55-2.28A1 1 0 0121 8.62v6.76a1 1 0 01-1.45.9L15 14M5 18h8a2 2 0 002-2V8a2 2 0 00-2-2H5a2 2 0 00-2 2v8a2 2 0 002 2z" />
        </svg>
        切り抜き動画
        <span className="text-xs text-[var(--color-text-muted)]">{clips.length} 本</span>
      </h2>
      <ul className="grid grid-cols-2 sm:grid-cols-3 gap-x-3 gap-y-5">
        {clips.map((c) => (
          <li key={c.id} className="min-w-0">
            <Link to={`/episodes/${episodeId}/clips/${c.id}`} className="group block">
              <Thumb episodeId={episodeId} clipId={c.id} />
              <span className="mt-2 block text-sm leading-snug break-words text-[var(--color-text-primary)] group-hover:underline">
                {c.label}
              </span>
              <span className={`mt-1.5 ${CLIP_STATUS[c.status].badgeClass}`}>{CLIP_STATUS[c.status].label}</span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Thumb({ episodeId, clipId }: { episodeId: string; clipId: string }) {
  // undefined: 読み込み中 / null: 出せる場面がまだ無い
  const [thumb, setThumb] = useState<ClipThumb | null | undefined>(undefined);

  useEffect(() => {
    let alive = true;
    Promise.all([api.getClip(episodeId, clipId), api.getClipDraft(episodeId, clipId)])
      .then(([clip, draft]) => alive && setThumb(clipThumb(clip, draft)))
      .catch(() => alive && setThumb(null));
    return () => {
      alive = false;
    };
  }, [episodeId, clipId]);

  return (
    <span className="flex aspect-video items-center justify-center overflow-hidden rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-elevated)]">
      {thumb ? (
        // 再生はしない。URL の #t= で、その時刻のコマだけを出す（iOS もこの形なら読み込む）
        <video
          src={`${thumb.src}#t=${thumb.at.toFixed(2)}`}
          preload="metadata"
          muted
          playsInline
          tabIndex={-1}
          aria-hidden="true"
          className="pointer-events-none h-full w-full object-contain"
        />
      ) : (
        <span className="text-xs text-[var(--color-text-muted)]">{thumb === null ? "CG はまだありません" : ""}</span>
      )}
    </span>
  );
}
