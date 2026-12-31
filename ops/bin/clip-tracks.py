#!/usr/bin/env python3
"""過去回の切り抜きを作る前に、字の時刻を揃え、話者を話者別トラックの音量で確かめる。

imagecaster-video のフォルダで、その環境の Python で動かす（numpy と ffmpeg を使う）:

    uv run python ../imagecaster/ops/bin/clip-tracks.py <回> [4:58-6:24 11:07-12:05 …]

- 道具の cache/<storageKey>/transcript.json を書き直す。公開中の文字起こしは、長い行の字の時刻が
  先頭しか無いことがあるので、整形前（transcript.raw.json）の時刻を当て、文ごとの行に割る。
  文字は変えない。このあと `clip subs` / `clip draft` が書き直したものを読む
- 渡した区間を 1 文ずつ出す。[話者] の横の数字は、あずまの声が鉄塔より何 dB 大きいか。
  文字起こしの話者と音量が食い違う行に !! が付く（2 人が同時に喋ると付くことがある）
- 話者別トラックが無い回は、clip-refresh.py がモデルで分けて置いた tracks.zip の声を使う
"""

import difflib
import json
import subprocess
import sys
import urllib.request
import zipfile
from pathlib import Path

import numpy as np

PUBLIC = "https://cast-bucket.image.club/episodes"
RATE = 8000
CACHE = Path("cache")
SENTENCE_END = "。？！"


def fetch(url: str) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": "imagecaster-ops/1"})
    return urllib.request.urlopen(req, timeout=120).read()


def separated(folder: Path, base: str, labels: list[dict]) -> dict[str, str]:
    """tracks.zip（Track1.m4a …）を取り出して、話者名 → ファイル。"""
    zipped = folder / "tracks.zip"
    if not zipped.exists():
        zipped.write_bytes(fetch(f"{base}/tracks.zip"))
    with zipfile.ZipFile(zipped) as z:
        return {t["label"]: z.extract(f"Track{t['track']}.m4a", folder / "tracks") for t in labels}


def samples(url: str) -> np.ndarray:
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", url, "-ac", "1", "-ar", str(RATE), "-f", "s16le", "-"],
        check=True, capture_output=True,
    ).stdout
    return np.frombuffer(raw, np.int16).astype(np.float32)


def offset(mix: np.ndarray, track: np.ndarray) -> float:
    """公開の音声の時刻に足すと、トラックの時刻になる秒数。3 か所で測って真ん中を取る。"""
    found = []
    for part in (0.25, 0.5, 0.75):
        at = int(len(mix) * part)
        a = mix[at : at + 30 * RATE]
        lo = max(0, at - 15 * RATE)
        b = track[lo : at + 45 * RATE]
        n = 1 << (len(a) + len(b)).bit_length()
        corr = np.fft.irfft(np.fft.rfft(b, n) * np.conj(np.fft.rfft(a, n)), n)
        k = int(np.argmax(np.abs(corr[: len(b) - len(a) + 1])))
        found.append((lo + k - at) / RATE)
    if max(found) - min(found) > 0.2:
        raise SystemExit(f"トラックと公開の音声が揃いません（ずれ {found}）。この回は使わない")
    return sorted(found)[1]


def level(track: np.ndarray, start: float, end: float) -> float:
    x = track[max(0, int(start * RATE)) : int(end * RATE)]
    return 10 * np.log10(float((x**2).mean()) + 1) if len(x) else 0.0


def retime(segments: list[dict], raw: list[dict]) -> list[dict]:
    marks = []
    for s in raw:
        for w in s.get("words") or []:
            step = (w["end"] - w["start"]) / max(1, len(w["text"]))
            marks += [
                (c, w["start"] + step * k, w["start"] + step * (k + 1))
                for k, c in enumerate(w["text"]) if c.strip()
            ]
    out = []
    for s in segments:
        chars = list(s["text"])
        near = [m for m in marks if s["start"] - 0.02 <= m[1] <= s["end"] + 0.02]
        times: list = [None] * len(chars)
        matcher = difflib.SequenceMatcher(None, chars, [m[0] for m in near], autojunk=False)
        for a, b, n in matcher.get_matching_blocks():
            for k in range(n):
                times[a + k] = near[b + k][1:]
        # 当たらなかった字は、前後の時刻の間に均等に置く
        k = 0
        while k < len(times):
            if times[k] is not None:
                k += 1
                continue
            m = k
            while m < len(times) and times[m] is None:
                m += 1
            lo = times[k - 1][1] if k else s["start"]
            hi = max(lo, times[m][0] if m < len(times) else s["end"])
            for q in range(k, m):
                times[q] = (lo + (hi - lo) * (q - k) / (m - k), lo + (hi - lo) * (q - k + 1) / (m - k))
            k = m
        head = 0
        for k, c in enumerate(chars):
            following = chars[k + 1] if k + 1 < len(chars) else ""
            if k < len(chars) - 1 and not (c in SENTENCE_END and following not in SENTENCE_END + "」』"):
                continue
            text = "".join(chars[head : k + 1])
            words = [
                {"start": round(times[i][0], 3), "end": round(times[i][1], 3), "text": chars[i]}
                for i in range(head, k + 1)
            ]
            lead = len(text) - len(text.lstrip())
            if text.strip():
                out.append({**s, "start": words[lead]["start"], "end": words[-1]["end"], "text": text, "words": words})
            head = k + 1
    return out


def seconds(text: str) -> float:
    total = 0.0
    for part in text.split(":"):
        total = total * 60 + float(part)
    return total


def main() -> None:
    if len(sys.argv) < 2:
        raise SystemExit(__doc__)
    number, *ranges = sys.argv[1:]
    # 道具に cache を作らせる（置き場所の名前もここで分かる）
    subprocess.run(
        ["uv", "run", "-q", "clip", "lines", number, "--start", "0:00", "--duration", "60", "--pad", "0"],
        check=True, capture_output=True,
    )
    [folder] = CACHE.glob(f"{number}-*")
    base = f"{PUBLIC}/{folder.name}"
    meta = json.loads(fetch(f"{base}/meta.json"))
    tracks = {t["label"]: t["url"] for t in meta.get("speakerTrackFiles") or []}
    if not tracks and meta.get("tracksUploadedAt"):
        tracks = separated(folder, base, meta.get("speakerTracks") or [])
    if set(tracks) != {"あずま", "鉄塔"}:
        raise SystemExit(f"話者別トラックが 2 人分ありません: {list(tracks)}")

    transcript = json.loads(fetch(f"{base}/transcript.json"))
    raw = json.loads(fetch(f"{base}/transcript.raw.json"))
    transcript["segments"] = retime(transcript["segments"], raw["segments"])
    (folder / "transcript.json").write_text(json.dumps(transcript, ensure_ascii=False), encoding="utf-8")

    mix = samples(f"{base}/audio.mp3")
    voice = {name: samples(url) for name, url in tracks.items()}
    shift = {name: offset(mix, v) for name, v in voice.items()}
    print("ずれ:", "、".join(f"{n} {s:+.2f}s" for n, s in shift.items()))

    spans = [tuple(seconds(t) for t in r.split("-")) for r in ranges]
    for s in transcript["segments"]:
        a, b = s["start"], max(s["end"], s["start"] + 0.1)
        if spans and not any(b > lo and a < hi for lo, hi in spans):
            continue
        diff = level(voice["あずま"], a + shift["あずま"], b + shift["あずま"]) - level(
            voice["鉄塔"], a + shift["鉄塔"], b + shift["鉄塔"]
        )
        louder = "あずま" if diff > 0 else "鉄塔"
        speaker = s.get("speaker") or "？"
        flag = " !!" if abs(diff) > 3 and louder != speaker else ""
        print(f"{a:.2f}-{s['end']:.2f} [{speaker}] {diff:+.0f}{flag} {s['text']}")


if __name__ == "__main__":
    main()
