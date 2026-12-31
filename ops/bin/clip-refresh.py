#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy", "torch"]
#
# [tool.uv.sources]
# torch = { index = "pytorch-cpu" }
#
# [[tool.uv.index]]
# name = "pytorch-cpu"
# url = "https://download.pytorch.org/whl/cpu"
# explicit = true
# ///
"""過去回を切り抜きにする前に、文字起こしを ElevenLabs で取り直し、話者名を付ける。

    uv run ops/bin/clip-refresh.py <回>            取り直して、公開サイトのその回も新しくする
    uv run ops/bin/clip-refresh.py <回> --check    要るかどうかを見るだけ

- 話者別トラックがある回はそれを、無い回は完成版の音声を専用のモデルであずまと鉄塔に分けたものを、
  トラックの zip として上げる。そのうえで取り直しを頼むと、WSL の文字起こしマシンがいつもの手順
  （Scribe → 話者名 → 読み物として整える）で起こし、公開の文字起こしを置き換える
- 配信を移す前の回は、音声が移す前の置き場所にしか無い。描く道具と管理画面のプレビューが読めるよう、
  episodes/<storageKey>/audio.mp3 に写す（配信で使う URL は変えない）
- 前の文字起こしは KEEP に残す。ElevenLabs の消費は 39 分の回で約 810 クレジット
- トラックが無い回は、声を分けるのに音声の長さの半分くらいの時間がかかる。前面で動かすと時間切れに
  なるので、裏で動かして待つ。途中で止まっても、もう一度動かせば続きから進む
- もう Scribe で起こして話者名も付いている回と、切り抜きの下書きがある回では何もしない

環境変数: CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET、CLOUDFLARE_API_TOKEN、
NEXTCLOUD_URL / NEXTCLOUD_USER / NEXTCLOUD_APP_PASSWORD（モデルを取るときだけ）
"""

import base64
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve()
API = os.environ.get("IMAGECASTER_API", "https://caster.image.club/api")
PUBLIC = "https://cast-bucket.image.club"
MODEL = "2020_ImageCast/voice-separation/run2/model.pt"
TRANSCRIBER = Path(os.environ.get("TRANSCRIBER_DIR", HERE.parents[3] / "imagecaster-transcriber"))
WORK = Path(os.environ.get("CLIP_REFRESH_DIR", Path.home() / ".cache/clip-refresh"))
KEEP = Path("/mnt/project-files/transcription/before-refresh")
HOSTS = ["あずま", "鉄塔"]
#: 本番の文字起こしを Scribe に切り替えた日（2026-12-13）のあと、Scribe で初めて通ったのは 12-18
SCRIBE_SINCE = "2026-12-18"
#: 続きから進められるよう、この長さ（秒）ごとに分けた声を置く
PIECE = 300
WAIT = 90 * 60


def request(method: str, url: str, headers: dict, body: bytes | None = None, timeout: int = 300):
    headers = {"User-Agent": "imagecaster-ops/1", **headers}
    return urllib.request.urlopen(
        urllib.request.Request(url, data=body, headers=headers, method=method), timeout=timeout
    )


def call(method: str, path: str, body: dict | None = None) -> dict:
    headers = {
        "CF-Access-Client-Id": os.environ["CF_ACCESS_CLIENT_ID"],
        "CF-Access-Client-Secret": os.environ["CF_ACCESS_CLIENT_SECRET"],
        "Content-Type": "application/json",
    }
    data = None if body is None else json.dumps(body).encode()
    return json.load(request(method, f"{API}{path}", headers, data))


def download(url: str, dest: Path, headers: dict | None = None) -> Path:
    if not dest.exists():
        part = dest.with_suffix(dest.suffix + ".part")
        with request("GET", url, headers or {}) as res, part.open("wb") as f:
            while chunk := res.read(1 << 20):
                f.write(chunk)
        part.rename(dest)
    return dest


def ffmpeg(*args: str | Path) -> None:
    subprocess.run(["ffmpeg", "-v", "error", "-y", *map(str, args)], check=True)


def split_voices(meta: dict, work: Path) -> list[Path]:
    """完成版の音声を [あずま, 鉄塔] の 2 本に分ける。"""
    out = [work / "1.m4a", work / "2.m4a"]
    if all(p.exists() for p in out):
        return out

    import numpy as np
    import torch

    if not TRANSCRIBER.exists():
        subprocess.run(
            ["git", "clone", "-q", "--depth", "1",
             "https://github.com/sngazm/imagecaster-transcriber.git", str(TRANSCRIBER)],
            check=True,
        )
    sys.path.insert(0, str(TRANSCRIBER / "scripts/voice_separation"))
    from model import RATE, load
    from separate import MARGIN, read, separate

    user = os.environ["NEXTCLOUD_USER"]
    base = os.environ["NEXTCLOUD_URL"].rstrip("/")
    if "remote.php" not in base:
        base += f"/remote.php/dav/files/{user}"
    token = base64.b64encode(f"{user}:{os.environ['NEXTCLOUD_APP_PASSWORD']}".encode()).decode()
    weights = download(f"{base}/{MODEL}", WORK / "model.pt", {"Authorization": f"Basic {token}"})

    torch.set_num_threads(os.cpu_count() or 4)
    model = load(str(weights))
    audio = read(str(download(meta["audioUrl"] or meta["sourceAudioUrl"], work / "audio.mp3")))
    pieces = []
    for start in range(0, len(audio), PIECE * RATE):
        path = work / f"voices-{start // RATE:05d}.npy"
        if not path.exists():
            end = min(len(audio), start + PIECE * RATE)
            left = max(0, start - MARGIN)
            voices = separate(model, audio[left : min(len(audio), end + MARGIN)], "cpu")
            part = path.with_suffix(".part.npy")
            np.save(part, voices[:, start - left : end - left])
            part.rename(path)
            print(f"声を分けた: {end // RATE} / {len(audio) // RATE} 秒", flush=True)
        pieces.append(path)
    voices = np.concatenate([np.load(p) for p in pieces], axis=1)
    voices /= max(1.0, float(np.abs(voices).max()) / 0.98)
    for path, voice in zip(out, voices, strict=True):
        raw = path.with_suffix(".f32")
        raw.write_bytes(voice.astype(np.float32).tobytes())
        part = path.with_suffix(".part.m4a")
        ffmpeg("-f", "f32le", "-ar", str(RATE), "-ac", "1", "-i", raw, "-c:a", "aac", "-b:a", "96k", part)
        part.rename(path)
        raw.unlink()
    return out


def upload_tracks(number: str, meta: dict, work: Path) -> None:
    files = meta.get("speakerTrackFiles") or []
    if files:
        tracks = {f["track"]: f["label"] for f in files}
        paths = {
            f["track"]: download(urllib.request.quote(f["url"], safe=":/%"), work / f"track-{f['track']}.m4a")
            for f in files
        }
    else:
        tracks = {1: HOSTS[0], 2: HOSTS[1]}
        paths = dict(enumerate(split_voices(meta, work), 1))

    zipped = work / "tracks.zip"
    with zipfile.ZipFile(zipped, "w", zipfile.ZIP_STORED) as z:
        for track, path in paths.items():
            z.write(path, f"Track{track}.m4a")
    put(zipped, f"episodes/{meta['storageKey']}/tracks.zip", "application/zip")
    speakers = [{"track": t, "label": label} for t, label in tracks.items()]
    for _ in range(5):
        try:
            call("POST", f"/episodes/{number}/tracks/upload-complete", {"speakerTracks": speakers})
            return
        except urllib.error.HTTPError as e:
            if e.code != 503:
                raise
            time.sleep(5)
    raise SystemExit("トラックの zip が見えません。もう一度動かす")


def put(path: Path, key: str, mime: str) -> None:
    subprocess.run([str(HERE.parent / "r2-put.sh"), str(path), key, mime], check=True, stdout=subprocess.DEVNULL)


def copy_audio(meta: dict, work: Path) -> None:
    if not meta["audioUrl"]:
        audio = download(meta["sourceAudioUrl"], work / "audio.mp3")
        put(audio, f"episodes/{meta['storageKey']}/audio.mp3", "audio/mpeg")


def keep_previous(meta: dict) -> None:
    folder = KEEP / meta["storageKey"]
    folder.mkdir(parents=True, exist_ok=True)
    for name in ("transcript.json", "transcript.raw.json", "transcript.vtt"):
        dest = folder / name
        if dest.exists():
            continue
        try:
            dest.write_bytes(request("GET", f"{PUBLIC}/episodes/{meta['storageKey']}/{name}", {}).read())
        except urllib.error.HTTPError as e:
            if e.code != 404:
                raise
    if not (folder / "meta.json").exists():
        (folder / "meta.json").write_text(json.dumps(meta, ensure_ascii=False, indent=1), encoding="utf-8")


def segments_of(meta: dict) -> list[dict]:
    url = f"{PUBLIC}/episodes/{meta['storageKey']}/transcript.json?t={int(time.time())}"
    return json.load(request("GET", url, {}))["segments"]


def main() -> None:
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    if len(args) != 1:
        raise SystemExit(__doc__)
    number = args[0]
    meta = call("GET", f"/episodes/{number}")
    labels = [t["label"] for t in meta.get("speakerTrackFiles") or []]
    if labels and set(labels) != set(HOSTS):
        raise SystemExit(f"2 人だけの回ではありません: {labels}")

    waiting = meta["transcribeStatus"] in ("pending", "transcribing")
    if not waiting:
        fresh = (meta.get("transcribedAt") or "") >= SCRIBE_SINCE
        if fresh and {s.get("speaker") for s in segments_of(meta)} >= set(HOSTS):
            print("済み: Scribe で起こして話者名も付いている")
            return
        clips = call("GET", f"/episodes/{number}/clips")["clips"]
        if any(c["status"] != "published" for c in clips):
            raise SystemExit("切り抜きの下書きか予約があります。取り直すと字幕と合わなくなるので、このまま進める")
        print("取り直す:", "トラックあり" if labels else "トラックが無いので、モデルで声を分ける", flush=True)
        if "--check" in sys.argv:
            return
        work = WORK / meta["storageKey"]
        work.mkdir(parents=True, exist_ok=True)
        keep_previous(meta)
        copy_audio(meta, work)
        upload_tracks(number, meta, work)
        call("POST", f"/episodes/{number}/retranscribe")
    print("文字起こしマシンを待つ", flush=True)

    until = time.time() + WAIT
    while time.time() < until:
        time.sleep(30)
        now = call("GET", f"/episodes/{number}")
        if now["transcribeStatus"] in ("pending", "transcribing"):
            continue
        if now["transcribeStatus"] != "completed":
            raise SystemExit(f"文字起こしに失敗: {now.get('transcriptionErrorMessage')}")
        segments = segments_of(now)
        count = {name: sum(s.get("speaker") == name for s in segments) for name in HOSTS}
        other = len(segments) - sum(count.values())
        print(f"できた: {len(segments)} 行、{count}、名前なし・ほか {other}")
        if not all(count.values()):
            raise SystemExit("話者名が 2 人ぶん付いていません。文字起こしマシンのログを見る")
        # 自分が上げた zip は、話者別トラックとして置き直されたら要らない
        if now.get("speakerTrackFiles") and now.get("tracksUploadedAt"):
            call("DELETE", f"/episodes/{number}/tracks")
        return
    raise SystemExit("文字起こしマシンが拾っていません（WSL が止まっている？）。もう一度動かすと続きから待つ")


if __name__ == "__main__":
    main()
