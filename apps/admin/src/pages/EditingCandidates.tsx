import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import {
  api,
  editingAudioUrl,
  type EditingBuild,
  type EditingCandidate,
  type EditingChoice,
  type EditingEpisode,
} from "../lib/api";

const CHOICES: { v: EditingChoice; label: string }[] = [
  { v: "cut", label: "切る" },
  { v: "keep", label: "残す" },
  { v: "adjust", label: "範囲を直す" },
];

function fmt(t: number): string {
  const s = Math.max(0, Math.round(t));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
  return `${h > 0 ? `${h}:` : ""}${mm}:${String(sec).padStart(2, "0")}`;
}

/** 送信したあとの状況。送信していなければ null */
function statusLabel(submittedAt?: string, build?: EditingBuild): string | null {
  if (!submittedAt) return null;
  if (!build || build.submittedAt !== submittedAt) return "送信済み・粗編集を待っています";
  if (build.status === "building") return "粗編集を作っています";
  if (build.status === "done") return "粗編集ができました";
  return "粗編集を作れませんでした";
}

function when(iso: string): string {
  return new Date(iso).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** 候補のある回の一覧 */
export function EditingList() {
  const [items, setItems] = useState<Array<{
    ep: number;
    total: number;
    decided: number;
    submittedAt?: string;
    build?: EditingBuild;
  }> | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .getEditingEpisodes()
      .then((r) => setItems(r.episodes))
      .catch((e: Error) => setError(e.message));
  }, []);

  return (
    <div className="mx-auto max-w-3xl">
      <h1 className="mb-1 text-2xl font-bold">削除候補</h1>
      <p className="mb-5 text-sm text-[var(--color-text-muted)]">
        粗編集の前に、切るかどうかを回ごとに選びます。選んだ内容で粗編集（Ferrite のアーカイブ）が作られます。
      </p>
      {error && <p className="text-sm text-[var(--color-error)]">{error}</p>}
      {items === null && !error && <p className="text-sm text-[var(--color-text-muted)]">読み込み中…</p>}
      {items?.length === 0 && <div className="card p-6 text-center">候補はまだありません</div>}
      <div className="grid gap-2">
        {items?.map((it) => (
          <Link key={it.ep} to={`/editing/${it.ep}`} className="card flex items-center justify-between p-4">
            <span className="text-lg font-bold">#{it.ep}</span>
            <span className="text-sm text-[var(--color-text-muted)]">
              {statusLabel(it.submittedAt, it.build) ??
                (it.decided === it.total ? "選び終わり" : `${it.total} 件中 ${it.decided} 件を選択`)}
            </span>
          </Link>
        ))}
      </div>
    </div>
  );
}

/** 一つの回の候補 */
export function EditingCandidates() {
  const ep = Number(useParams<{ ep: string }>().ep);
  const [data, setData] = useState<EditingEpisode | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [noteState, setNoteState] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const noteTimer = useRef<number>();

  const load = useCallback(() => {
    setError(null);
    api
      .getEditing(ep)
      .then((d) => {
        setData(d);
        setNote(d.note ?? "");
      })
      .catch((e: Error) => setError(e.message));
  }, [ep]);

  useEffect(load, [load]);

  const decided = data ? data.cands.filter((c) => data.decisions[String(c.id)]?.v).length : 0;

  async function decide(id: number, body: { v?: EditingChoice | null; note?: string }) {
    if (!data) return;
    const prev = data.decisions[String(id)];
    // 先に画面へ出して、失敗したら戻す
    setData({
      ...data,
      decisions: {
        ...data.decisions,
        [id]: { v: body.v !== undefined ? body.v : (prev?.v ?? null), note: body.note ?? prev?.note ?? "", at: new Date().toISOString() },
      },
    });
    try {
      const r = await api.decideEditing(ep, id, body);
      setData((d) => (d ? { ...d, decisions: { ...d.decisions, [id]: r.decision } } : d));
    } catch (e) {
      setData((d) => (d ? { ...d, decisions: { ...d.decisions, [id]: prev } } : d));
      setError(`保存できませんでした: ${(e as Error).message}`);
    }
  }

  async function submit() {
    if (!data) return;
    const left = data.cands.length - decided;
    if (left > 0 && !window.confirm(`まだ選んでいない候補が ${left} 件あります。選んでいないものは残して粗編集を作ります。よろしいですか？`)) return;
    setSubmitting(true);
    try {
      // 打ちかけの全体メモを先に保存する
      window.clearTimeout(noteTimer.current);
      if (note !== data.note) await api.putEditingNote(ep, note);
      const r = await api.submitEditing(ep);
      setData((d) => (d ? { ...d, note, submittedAt: r.submittedAt } : d));
    } catch (e) {
      setError(`送信できませんでした: ${(e as Error).message}`);
    } finally {
      setSubmitting(false);
    }
  }

  function onNote(v: string) {
    setNote(v);
    setNoteState("");
    window.clearTimeout(noteTimer.current);
    noteTimer.current = window.setTimeout(() => {
      api
        .putEditingNote(ep, v)
        .then(() => setNoteState("保存しました"))
        .catch(() => setNoteState("保存できませんでした"));
    }, 800);
  }

  // 同時に鳴るのは 1 本だけ
  useEffect(() => {
    const onPlay = (e: Event) => {
      document.querySelectorAll("audio").forEach((a) => {
        if (a !== e.target) a.pause();
      });
    };
    document.addEventListener("play", onPlay, true);
    return () => document.removeEventListener("play", onPlay, true);
  }, []);

  return (
    <div className="mx-auto max-w-3xl">
      <div className="mb-1 text-sm">
        <Link to="/editing" className="text-[var(--color-text-muted)] hover:underline">
          ← 削除候補
        </Link>
      </div>
      <h1 className="mb-1 text-2xl font-bold">#{ep} 削除候補</h1>
      <p className="mb-3 text-sm text-[var(--color-text-muted)]">
        前後の文字起こしを読み、元の音声と切った後の音声を聞き比べて選んでください。選ぶとその場で保存されます。
      </p>
      {data && (
        <div className="mb-5">
          <div className="mb-1 flex gap-1" aria-hidden="true">
            {data.cands.map((c) => {
              const v = data.decisions[String(c.id)]?.v;
              const bg = v === "cut" ? "var(--color-error)" : v === "keep" ? "var(--color-text-primary)" : v === "adjust" ? "var(--color-warning, #ffb400)" : "var(--color-border)";
              return <span key={c.id} className="h-2 flex-1 rounded" style={{ background: bg }} />;
            })}
          </div>
          <p className="text-sm">
            {data.cands.length} 件中 {decided} 件を選びました
          </p>
        </div>
      )}
      {error && (
        <div className="mb-3 rounded border border-[var(--color-error)] bg-[var(--color-error-muted)] p-2 text-sm text-[var(--color-error)]">
          {error}{" "}
          <button type="button" className="underline" onClick={load}>
            読み込み直す
          </button>
        </div>
      )}
      {!data && !error && <p className="text-sm text-[var(--color-text-muted)]">読み込み中…</p>}

      {data?.cands.map((c) => (
        <CandidateCard
          key={c.id}
          ep={ep}
          cand={c}
          parts={data.parts}
          choice={data.decisions[String(c.id)]?.v ?? null}
          note={data.decisions[String(c.id)]?.note ?? ""}
          by={data.decisions[String(c.id)]?.by}
          onDecide={(body) => void decide(c.id, body)}
        />
      ))}

      {data && (
        <section className="card mt-6 p-4">
          <h2 className="mb-1 font-bold">ほかに切りたいところ・全体へのメモ</h2>
          <p className="mb-2 text-sm text-[var(--color-text-muted)]">
            候補にない箇所を切りたいときは、だいたいの時刻と内容を書いてください。
          </p>
          <textarea
            className="input w-full"
            rows={3}
            value={note}
            onChange={(e) => onNote(e.target.value)}
            placeholder="例: 31:40 あたりの「なんだろうな」が続くところも詰めたい"
          />
          <p className="mt-1 h-4 text-xs text-[var(--color-text-muted)]">{noteState}</p>
        </section>
      )}
      {data && (
        <section className="card mt-6 p-4">
          <h2 className="mb-1 font-bold">この内容で粗編集を作る</h2>
          <p className="mb-3 text-sm text-[var(--color-text-muted)]">
            送信すると、「切る」にした候補を切った粗編集（Ferrite のアーカイブ）が作られ、収録フォルダに保存されて
            Discord の回のスレッドに知らせが届きます。「範囲を直す」とメモは読んで反映します。選び直して送り直すと作り直します。
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <button type="button" className="btn btn-primary" disabled={submitting} onClick={() => void submit()}>
              {submitting ? "送信中…" : data.submittedAt ? "選び直した内容で送り直す" : "送信して粗編集を作る"}
            </button>
            {data.submittedAt && (
              <span className="text-sm">
                {when(data.submittedAt)} に送信 — {statusLabel(data.submittedAt, data.build)}
              </span>
            )}
          </div>
          {data.build && data.build.submittedAt === data.submittedAt && (data.build.file || data.build.message) && (
            <p className="mt-2 text-sm text-[var(--color-text-muted)]">
              {data.build.file && <span className="break-all">{data.build.file}</span>}
              {data.build.message && <span className="block">{data.build.message}</span>}
            </p>
          )}
        </section>
      )}
      <p className="mt-4 text-xs text-[var(--color-text-muted)]">
        時刻は編集前の音声の時刻です。文字起こしには聞き間違いがあります。境目は粗編集で聞いて直してください。
      </p>
    </div>
  );
}

function CandidateCard({
  ep,
  cand: c,
  parts,
  choice,
  note,
  by,
  onDecide,
}: {
  ep: number;
  cand: EditingCandidate;
  parts?: string[];
  choice: EditingChoice | null;
  note: string;
  by?: string;
  onDecide: (body: { v?: EditingChoice | null; note?: string }) => void;
}) {
  const before = useRef<HTMLAudioElement>(null);
  const [now, setNow] = useState<number | null>(null);
  const [draft, setDraft] = useState(note);
  const timer = useRef<number>();

  useEffect(() => setDraft(note), [note]);

  function playFrom(raw: number) {
    const a = before.current;
    if (!a) return;
    a.currentTime = Math.max(0, raw - c.ctx[0]);
    void a.play().catch(() => undefined);
  }

  function onDraft(v: string) {
    setDraft(v);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => onDecide({ note: v }), 800);
  }

  const current = now === null ? null : [...c.lines].reverse().find((l) => l.s <= now);
  const partLabel = parts && parts.length > 1 && c.part !== undefined ? `ファイル ${c.part + 1}・` : "";

  return (
    <article className="card mb-5 overflow-hidden" id={`c${c.id}`}>
      <div className="flex flex-wrap items-start gap-3 p-4 pb-2">
        <span className="w-8 text-2xl font-extrabold text-[var(--color-accent)]">{c.id}</span>
        <h2 className="min-w-0 flex-1 text-lg font-bold leading-snug">{c.reason}</h2>
        <span
          className={`whitespace-nowrap rounded-full border px-2 text-xs ${c.rec === "cut" ? "border-[var(--color-error)] text-[var(--color-error)]" : "border-[var(--color-border)] text-[var(--color-text-muted)]"}`}
        >
          {c.rec === "cut" ? "切るのをおすすめ" : "迷う"}
        </span>
        <div className="w-full pl-11 text-sm text-[var(--color-text-muted)]">
          {partLabel}
          {fmt(c.s)}〜{fmt(c.e)}（約 {Math.round(c.e - c.s)} 秒）・前後 {Math.round(c.s - c.ctx[0])} 秒つき
        </div>
      </div>

      <div className="grid gap-2 px-4 pb-3 sm:grid-cols-2">
        <div className="rounded-lg bg-[var(--color-bg-subtle,var(--color-bg-base))] p-3">
          <b className="mb-1 block text-sm">元の音声</b>
          <audio
            ref={before}
            controls
            preload="none"
            className="w-full"
            src={editingAudioUrl(ep, `${c.id}_before.mp3`)}
            onTimeUpdate={(e) => setNow(c.ctx[0] + e.currentTarget.currentTime)}
          />
          <button type="button" className="mt-1 min-h-11 text-sm text-[var(--color-accent)]" onClick={() => playFrom(c.s)}>
            切る区間の頭から再生
          </button>
        </div>
        <div className="rounded-lg bg-[var(--color-bg-subtle,var(--color-bg-base))] p-3">
          <b className="mb-1 block text-sm">切った後</b>
          <audio controls preload="none" className="w-full" src={editingAudioUrl(ep, `${c.id}_after.mp3`)} />
        </div>
      </div>

      <div className="max-h-80 overflow-auto border-y border-[var(--color-border)] py-2">
        {c.lines.map((l, i) => (
          <button
            type="button"
            key={i}
            onClick={() => playFrom(l.s)}
            className={`grid w-full grid-cols-[4.2em_3.6em_1fr] gap-2 px-4 py-1 text-left text-[15px] ${l.cut ? "bg-[var(--color-error-muted)]" : ""} ${current === l ? "outline outline-2 -outline-offset-2 outline-[var(--color-accent)]" : ""}`}
          >
            <span className="pt-0.5 text-xs tabular-nums text-[var(--color-text-muted)]">{fmt(l.s)}</span>
            <span className={`pt-0.5 text-xs font-bold ${l.sp === "あずま" ? "text-[var(--color-accent)]" : "text-[var(--color-success,#00a05a)]"}`}>
              {l.sp}
            </span>
            <span className={l.cut ? "line-through decoration-[var(--color-error)] decoration-2" : ""}>{l.t}</span>
          </button>
        ))}
      </div>

      <div className="flex flex-wrap gap-2 px-4 pt-3">
        {CHOICES.map((x) => (
          <button
            type="button"
            key={x.v}
            className={`btn ${choice === x.v ? "btn-primary" : "btn-secondary"} min-h-11 px-5`}
            aria-pressed={choice === x.v}
            onClick={() => onDecide({ v: choice === x.v ? null : x.v })}
          >
            {x.label}
          </button>
        ))}
      </div>
      <div className="px-4 pb-4 pt-2">
        <textarea
          className="input w-full"
          rows={1}
          value={draft}
          onChange={(e) => onDraft(e.target.value)}
          placeholder="メモ（範囲の直し方など。任意）"
        />
        {by && choice && <p className="mt-1 text-xs text-[var(--color-text-muted)]">{by} が選択</p>}
      </div>
    </article>
  );
}
