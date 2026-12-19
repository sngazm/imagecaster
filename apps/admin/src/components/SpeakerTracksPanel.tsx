import { getCurrentShow } from "../lib/show";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import JSZip from "jszip";
import { api, uploadToR2 } from "../lib/api";
import type {
  SpeakerIcon,
  EpisodeDetail,
  SpeakerTrackAssignment,
  UploadProgress,
} from "../lib/api";
import { UploadProgressBar } from "./UploadProgressBar";
import { formatClock } from "./TranscriptViewer";

interface Props {
  episode: EpisodeDetail;
  /** 番組全体の既定の割り当て（エピソード固有の指定が無いときに使われる） */
  defaults: SpeakerTrackAssignment[];
  onUpdated: () => void;
}

/** zip 内で音声トラックとして扱う拡張子 */
const AUDIO_EXTENSIONS = [".wav", ".mp3", ".m4a", ".flac", ".aiff", ".aif", ".ogg"];

/** "cast_0285 - Track 2.wav" のようなファイル名からトラック番号を拾う */
const TRACK_NUMBER_PATTERN = /track[\s_-]*(\d+)/i;

interface DetectedTrack {
  track: number;
  /** zip 内のファイル名（何が入っているか分かるように見せる） */
  filename: string;
}

/**
 * zip を読んで、入っている音声トラックを列挙する
 *
 * 文字起こしワーカー側と同じ規則で番号を決める。番号が読めないファイルが混ざって
 * いる場合は、ワーカー側と同様にファイル名順の連番にフォールバックする。
 */
async function detectTracks(file: File): Promise<DetectedTrack[]> {
  const zip = await JSZip.loadAsync(file);

  const entries = Object.values(zip.files).filter((entry) => {
    if (entry.dir) return false;
    const name = entry.name;
    if (name.startsWith("__MACOSX/")) return false;

    const basename = name.split("/").pop() ?? "";
    if (basename.startsWith("._")) return false;

    return AUDIO_EXTENSIONS.some((ext) => basename.toLowerCase().endsWith(ext));
  });

  if (entries.length === 0) {
    throw new Error("zip の中に音声ファイルが見つかりません");
  }

  const numbers = entries.map((entry) => {
    const basename = entry.name.split("/").pop() ?? "";
    const match = basename.match(TRACK_NUMBER_PATTERN);
    return match ? parseInt(match[1], 10) : null;
  });

  const allNumbered = numbers.every((n) => n !== null);
  const unique = new Set(numbers).size === numbers.length;

  if (!allNumbered || !unique) {
    // ファイル名から番号を決められないのでファイル名順の連番にする
    return entries
      .slice()
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((entry, i) => ({
        track: i + 1,
        filename: entry.name.split("/").pop() ?? entry.name,
      }));
  }

  return entries
    .map((entry, i) => ({
      track: numbers[i] as number,
      filename: entry.name.split("/").pop() ?? entry.name,
    }))
    .sort((a, b) => a.track - b.track);
}

/**
 * 話者トラック（zip）のアップロードと、トラックへの話者の割り当て
 *
 * 話者ごとに分かれた音声があれば、区間ごとの音量を比べて誰が喋っているかを判定できる。
 * 番組の既定値で足りることが多いが、ゲスト回はトラック構成が変わるのでここで上書きする。
 */
export function SpeakerTracksPanel({ episode, defaults, onUpdated }: Props) {
  const [file, setFile] = useState<File | null>(null);
  const [detected, setDetected] = useState<DetectedTrack[] | null>(null);
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState<UploadProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [reprocessing, setReprocessing] = useState(false);
  const [icons, setIcons] = useState<SpeakerIcon[]>(episode.speakerIcons ?? []);
  const [uploadingIcon, setUploadingIcon] = useState<string | null>(null);

  /**
   * ゲストのアイコンを上げる。
   *
   * 番組の既定（あずま・鉄塔）は公開サイトに置いてあるので、ここで扱うのは
   * その回だけ出る人のぶん。
   */
  async function handleIconSelect(name: string, file: File): Promise<void> {
    setUploadingIcon(name);
    setError(null);

    try {
      const signed = await api.getSpeakerIconUploadUrl(
        episode.id,
        name,
        file.type,
        file.size
      );
      await uploadToR2(signed.uploadUrl, file);

      const next = [
        ...icons.filter((i) => i.name !== name),
        { name, url: signed.url },
      ];
      await api.saveSpeakerIcons(episode.id, next);
      setIcons(next);
      setMessage(`${name} のアイコンを保存しました`);
      onUpdated();
    } catch (err) {
      setError(err instanceof Error ? err.message : "アイコンの保存に失敗しました");
    } finally {
      setUploadingIcon(null);
    }
  }

  async function removeIcon(name: string): Promise<void> {
    const next = icons.filter((i) => i.name !== name);

    try {
      await api.saveSpeakerIcons(episode.id, next.length > 0 ? next : null);
      setIcons(next);
      onUpdated();
    } catch (err) {
      setError(err instanceof Error ? err.message : "アイコンの削除に失敗しました");
    }
  }
  const [deleting, setDeleting] = useState(false);
  const [retranscribing, setRetranscribing] = useState(false);

  // エピソード固有の指定が無ければ番組の既定値を編集の出発点にする
  const [tracks, setTracks] = useState<SpeakerTrackAssignment[]>(
    episode.speakerTracks && episode.speakerTracks.length > 0
      ? episode.speakerTracks
      : defaults
  );

  // 番組の既定値は設定から非同期に読み込まれる。useState の初期値は最初の
  // 一度しか評価されないので、あとから届いた分を取り込む。
  //
  // これが無いと、エピソード固有の割り当てが無い回で一覧が空のままになり、
  // 「割り当てを保存」ボタンごと画面に出なかった。
  useEffect(() => {
    if (tracks.length > 0 || defaults.length === 0) {
      return;
    }
    setTracks(defaults);
  }, [defaults, tracks.length]);

  const hasTracks = Boolean(episode.tracksUploadedAt);
  const usingDefaults = !episode.speakerTracks || episode.speakerTracks.length === 0;

  function addTrack(): void {
    const next = tracks.length > 0 ? Math.max(...tracks.map((t) => t.track)) + 1 : 1;
    setTracks([...tracks, { track: next, label: "" }]);
  }

  function removeTrack(index: number): void {
    setTracks(tracks.filter((_, i) => i !== index));
  }

  function updateTrack(index: number, patch: Partial<SpeakerTrackAssignment>) {
    setTracks((current) =>
      current.map((entry, i) => (i === index ? { ...entry, ...patch } : entry))
    );
  }

  /**
   * zip が選ばれたら中身を読んでトラックを並べる
   *
   * 手で 1 つずつ追加させると、zip に何本入っているかを人が数えることになる。
   * 名前は既にある割り当て（エピソード固有 → 番組の既定）から引き継ぐ。
   */
  async function handleFileSelect(selected: File | null) {
    setFile(selected);
    setDetected(null);
    setError(null);
    setMessage(null);

    if (!selected) return;

    try {
      const found = await detectTracks(selected);
      setDetected(found);

      const known = new Map(tracks.map((t) => [t.track, t.label]));
      setTracks(
        found.map((t) => ({
          track: t.track,
          label: known.get(t.track) ?? "",
        }))
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "zip を読めませんでした");
    }
  }

  async function handleUpload() {
    if (!file) return;

    setUploading(true);
    setError(null);
    setMessage(null);

    try {
      const { uploadUrl } = await api.getTracksUploadUrl(
        episode.id,
        file.type || "application/zip",
        file.size
      );

      await uploadToR2(uploadUrl, file, setProgress);
      await api.completeTracksUpload(episode.id, tracks);

      setFile(null);
      setDetected(null);
      setProgress(null);
      setMessage("話者トラックをアップロードしました");
      onUpdated();
    } catch (err) {
      setError(err instanceof Error ? err.message : "アップロードに失敗しました");
    } finally {
      setUploading(false);
    }
  }

  async function handleSaveAssignment() {
    setError(null);
    setMessage(null);

    try {
      // zip の有無に関わらず保存する。トラックは Nextcloud から自動で
      // 取ってくることが多く、その場合 R2 に zip が無い
      await api.saveSpeakerTracks(episode.id, tracks.length > 0 ? tracks : null);
      setMessage("割り当てを保存しました");
      onUpdated();
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存に失敗しました");
    }
  }

  async function handleDelete() {
    if (!confirm("アップロード済みの話者トラックを削除します。よろしいですか?")) {
      return;
    }

    setDeleting(true);
    setError(null);
    setMessage(null);

    try {
      await api.deleteTracks(episode.id);
      setMessage("話者トラックを削除しました");
      onUpdated();
    } catch (err) {
      setError(err instanceof Error ? err.message : "削除に失敗しました");
    } finally {
      setDeleting(false);
    }
  }

  async function handleRetranscribe() {
    if (
      !confirm(
        "音声から文字起こしをやり直します。\n" +
          "現在の文字起こしは新しい結果で置き換わります。よろしいですか?"
      )
    ) {
      return;
    }

    setRetranscribing(true);
    setError(null);
    setMessage(null);

    // 割り当てを先に保存する。
    //
    // 画面で変えただけで「保存」を押さずにやり直すと、古い割り当てのまま
    // 文字起こしが走る。ゲスト回でトラック3に名前を入れてやり直したのに
    // 話者が付かない、ということが実際に起きた。
    try {
      await api.saveSpeakerTracks(episode.id, tracks.length > 0 ? tracks : null);
    } catch (err) {
      setRetranscribing(false);
      setError(
        err instanceof Error
          ? `割り当ての保存に失敗しました: ${err.message}`
          : "割り当ての保存に失敗しました"
      );
      return;
    }

    try {
      await api.retranscribe(episode.id);
      setMessage(
        "文字起こしの待ち行列に入れました。ワーカーが取得すると処理が始まります。"
      );
      onUpdated();
    } catch (err) {
      setError(err instanceof Error ? err.message : "やり直しに失敗しました");
    } finally {
      setRetranscribing(false);
    }
  }

  async function handleReprocess() {
    setReprocessing(true);
    setError(null);
    setMessage(null);

    try {
      const result = await api.reprocessTranscript(episode.id);
      const applied = result.applied
        .map((rule) => `${rule.from}→${rule.to} ${rule.count}件`)
        .join("、");

      setMessage(
        `文字起こしを作り直しました（${result.segments} セグメント）` +
          (applied ? `。置き換え: ${applied}` : "")
      );
      onUpdated();
    } catch (err) {
      setError(err instanceof Error ? err.message : "再処理に失敗しました");
    } finally {
      setReprocessing(false);
    }
  }

  const isQueued =
    episode.transcribeStatus === "pending" ||
    episode.transcribeStatus === "transcribing";

  return (
    <div className="space-y-3">
      {message && (
        <div className="card p-3 border-[var(--color-success)]! bg-[var(--color-success-muted)]">
          <p className="text-sm text-[var(--color-success)]">{message}</p>
        </div>
      )}
      {error && (
        <div className="card p-3 border-[var(--color-error)]! bg-[var(--color-error-muted)]">
          <p className="text-sm text-[var(--color-error)]">{error}</p>
        </div>
      )}

      {hasTracks ? (
        <div className="flex items-center justify-between gap-3">
          <p className="text-sm text-[var(--color-text-secondary)]">
            アップロード済み（
            {new Date(episode.tracksUploadedAt!).toLocaleString("ja-JP")}）
          </p>
          <button
            type="button"
            onClick={handleDelete}
            disabled={deleting}
            className="btn btn-ghost text-[var(--color-error)]"
          >
            {deleting ? "削除中..." : "削除"}
          </button>
        </div>
      ) : (
        <p className="text-sm text-[var(--color-text-muted)]">
          話者ごとに分かれた音声トラックの zip
          をアップロードすると、文字起こしに話者名が付きます。
        </p>
      )}

      {/* zip の選択 */}
      <div className="space-y-2">
        <input
          type="file"
          accept=".zip,application/zip"
          onChange={(e) => handleFileSelect(e.target.files?.[0] ?? null)}
          className="text-sm"
        />

        {file && (
          <p className="text-sm text-[var(--color-text-secondary)]">
            {file.name}（{(file.size / 1024 / 1024).toFixed(1)} MB
            {detected && `・${detected.length} トラック`}）
          </p>
        )}
      </div>

      {/* トラックの割り当て */}
      {tracks.length > 0 && (
        <div className="space-y-2">
          <div className="flex items-baseline justify-between">
            <span className="label mb-0">話者の割り当て</span>
            {!detected && usingDefaults && (
              <span className="text-xs text-[var(--color-text-muted)]">
                番組の既定を使用中
              </span>
            )}
          </div>

          <p className="text-xs text-[var(--color-text-muted)]">
            {detected
              ? "zip の中身から検出しました。"
              : "この回の収録に参加した人を、トラックの順に並べます。"}
            喋っていないトラック（BGM など）は名前を空にしてください。
            ゲスト回で増える日や、片方いない日はここで変えます。
          </p>

          {tracks.map((entry, index) => (
            <div key={entry.track} className="flex items-center gap-2">
              <span className="shrink-0 w-28 text-xs text-[var(--color-text-muted)] truncate">
                {detected?.[index]?.filename ?? `トラック ${entry.track}`}
              </span>
              <div className="flex-1 min-w-0">
                <input
                  type="text"
                  value={entry.label ?? ""}
                  onChange={(e) => updateTrack(index, { label: e.target.value })}
                  placeholder="話者名（空欄で BGM 扱い）"
                  className="input"
                />
              </div>

              {/* アイコン。公開サイトで名前の代わりに出す */}
              {entry.label && (
                <IconSlot
                  name={entry.label}
                  url={icons.find((i) => i.name === entry.label)?.url}
                  uploading={uploadingIcon === entry.label}
                  onSelect={(file) => handleIconSelect(entry.label!, file)}
                  onRemove={() => removeIcon(entry.label!)}
                />
              )}
            </div>
          ))}

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              onClick={() => addTrack()}
              className="text-xs text-[var(--color-accent)] hover:underline"
            >
              + トラックを足す
            </button>

            {tracks.length > 1 && (
              <button
                type="button"
                onClick={() => removeTrack(tracks.length - 1)}
                className="text-xs text-[var(--color-text-muted)] hover:underline"
              >
                − 最後を消す
              </button>
            )}

            {!file && (
              <button
                type="button"
                onClick={handleSaveAssignment}
                className="btn btn-secondary ml-auto"
              >
                割り当てを保存
              </button>
            )}
          </div>
        </div>
      )}

      {/* アップロード */}
      {file && (
        <div className="space-y-2">
          <button
            type="button"
            onClick={handleUpload}
            disabled={uploading || !detected}
            className="btn btn-primary"
          >
            {uploading ? "アップロード中..." : "アップロード"}
          </button>
          {uploading && progress && <UploadProgressBar progress={progress} />}
        </div>
      )}

      {/* 確認カード。機械が決められなかった箇所を、音声を聞いて決める */}
      {episode.transcriptUrl && (
        <div className="border-t border-[var(--color-border)] pt-3">
          <Link to={`/episodes/${episode.id}/review`} className="btn btn-secondary">
            怪しい箇所を聞いて確かめる
          </Link>
          <p className="text-xs text-[var(--color-text-muted)] mt-2">
            機械が決められなかった行を、その区間の音を聞きながら 1 件ずつ決めます。
          </p>
        </div>
      )}

      {/* この回かぎりの修正 */}
      {episode.transcriptCorrections && episode.transcriptCorrections.length > 0 && (
        <div className="border-t border-[var(--color-border)] pt-3">
          <h3 className="text-sm font-medium mb-1">この回かぎりの修正</h3>
          <p className="text-xs text-[var(--color-text-muted)] mb-2">
            校正が見つけた、文脈に依る修正です。番組全体の辞書に入れると他の回で
            誤爆するため、このエピソードの、その時刻の 1 箇所にだけ当てています。
            取り直しで本文が変わった箇所の修正は失効します。
          </p>
          <ul className="space-y-1">
            {episode.transcriptCorrections.map((rule, index) => (
              <li
                key={`${rule.from}-${index}`}
                className="text-xs font-mono flex items-baseline gap-2"
              >
                {rule.anchor && (
                  <span className="text-[var(--color-text-muted)] tabular-nums">
                    {formatClock(rule.anchor.start)}
                  </span>
                )}
                <span className="text-[var(--color-text-muted)]">{rule.from}</span>
                <span className="text-[var(--color-text-muted)]">→</span>
                <span>{rule.to}</span>
                {rule.note && (
                  <span className="font-sans text-[var(--color-text-muted)]">
                    （{rule.note}）
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* やり直し */}
      {episode.transcriptUrl && (
        <div className="border-t border-[var(--color-border)] pt-3 space-y-4">
          <div>
            <button
              type="button"
              onClick={handleReprocess}
              disabled={reprocessing}
              className="btn btn-secondary"
            >
              {reprocessing ? "処理中..." : "整形だけやり直す"}
            </button>
            <p className="text-xs text-[var(--color-text-muted)] mt-2">
              文字起こしはそのままに、統合の条件と誤字の辞書だけを適用し直します。すぐ終わります。
            </p>
          </div>

          <div>
            <button
              type="button"
              onClick={handleRetranscribe}
              disabled={retranscribing || isQueued}
              className="btn btn-secondary"
            >
              {retranscribing ? "登録中..." : "音声から文字起こしをやり直す"}
            </button>
            <p className="text-xs text-[var(--color-text-muted)] mt-2">
              {isQueued
                ? "すでに待ち行列に入っています。"
                : "話者トラックを後から用意した場合はこちら。話者を付けるには音声から取り直す必要があります。上の割り当ては自動で保存されます。"}
            </p>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * 話者 1 人ぶんのアイコン
 *
 * あずまと鉄塔は公開サイトに置いてあるので、ここで足すのはゲストのぶん。
 * 既に用意がある人は、その旨を出して上書きも受け付ける。
 */
function IconSlot({
  name,
  url,
  uploading,
  onSelect,
  onRemove,
}: {
  name: string;
  url?: string;
  uploading: boolean;
  onSelect: (file: File) => void;
  onRemove: () => void;
}) {
  // 公開サイトに置いてあるのは Image Cast の 2 人のぶんだけ。あとから作った番組では、
  // 同じ名前の人がいてもアイコンは出ないので、用意済みとは見せない
  const builtIn = !getCurrentShow() && (name === "あずま" || name === "鉄塔");

  return (
    <div className="flex shrink-0 items-center gap-1.5">
      {url ? (
        <img
          src={url}
          alt={name}
          className="h-8 w-8 rounded-full object-cover"
        />
      ) : (
        <span
          className="flex h-8 w-8 items-center justify-center rounded-full border border-dashed border-[var(--color-border)] text-[10px] text-[var(--color-text-muted)]"
          title={builtIn ? "公開サイトに用意があります" : "アイコン未設定"}
        >
          {builtIn ? "既定" : "—"}
        </span>
      )}

      <label className="cursor-pointer text-xs text-[var(--color-accent)] hover:underline">
        {uploading ? "..." : url ? "変える" : "設定"}
        <input
          type="file"
          accept="image/jpeg,image/png"
          className="hidden"
          disabled={uploading}
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) onSelect(file);
            e.target.value = "";
          }}
        />
      </label>

      {url && (
        <button
          type="button"
          onClick={onRemove}
          className="text-xs text-[var(--color-text-muted)] hover:underline"
        >
          消す
        </button>
      )}
    </div>
  );
}
