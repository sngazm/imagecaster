#!/usr/bin/env python3
"""登録済みの切り抜き動画を、鉄塔さんの Nextcloud の、その回の音声データと同じフォルダに残す。

    python3 ops/bin/clip-movies.py <回> [c1 c2 …] [--folder record_2026/2026-12-15] [--dry-run]

- 置き場所は 2020_ImageCast/record/record_<年>/<収録日>/shorts/<回>-cN-<レイアウト>.mp4
  （2027-01-01 あずまさん「鉄塔さんのネクストクラウドに…音声データとかあるから、それと同じフォルダに」）
- 収録日のフォルダは、中の音声ファイルの番号（0253_azuma.wav など）で探す。2020〜2022 年は収録日ごとの
  zip なので、zip の中の名前で探し、zip の隣に同じ名前のフォルダを作る。zip には触らない
- 1 つに決まらなければ何も置かずに候補を出す。見て --folder で指定する
- すでにあるファイルは上書きしない。大きさが同じなら済みとみなし、違えば名前に版（-v2 など）を付ける
- 回の番号だけを渡すと、登録されている切り抜きをすべて置く。何度動かしてもよい

環境変数: CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET、NEXTCLOUD_URL / NEXTCLOUD_USER / NEXTCLOUD_APP_PASSWORD
"""

import argparse
import io
import json
import os
import re
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts/roughcut"))
import nextcloud  # noqa: E402

API = os.environ.get("IMAGECASTER_API", "https://caster.image.club/api")
RECORD = f"{nextcloud.ROOT}/record"
AUDIO = re.compile(r"\.(wav|mp3|m4a|aac|flac|aif|aiff)$", re.I)


def api(path: str) -> dict:
    req = urllib.request.Request(API + path, headers={
        "CF-Access-Client-Id": os.environ["CF_ACCESS_CLIENT_ID"],
        "CF-Access-Client-Secret": os.environ["CF_ACCESS_CLIENT_SECRET"],
        "User-Agent": "imagecaster-ops/1",
    })
    return json.load(urllib.request.urlopen(req, timeout=60))


def listing(path: str) -> list[tuple[str, bool, int]]:
    """フォルダの中身を (名前, フォルダか, 大きさ) で返す。フォルダが無ければ空。"""
    try:
        with urllib.request.urlopen(nextcloud._req("PROPFIND", path, headers={"Depth": "1"}), timeout=120) as r:
            text = r.read().decode()
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return []
        raise
    out = []
    for part in text.split("<d:response>")[2:]:  # 先頭はフォルダ自身
        href = urllib.parse.unquote(re.search("<d:href>(.*?)</d:href>", part)[1])
        size = re.search("<d:getcontentlength>(\\d+)<", part)
        out.append((href.rstrip("/").split("/")[-1], href.endswith("/"), int(size[1]) if size else 0))
    return out


class Remote(io.RawIOBase):
    """Nextcloud のファイルを必要なところだけ読む（zip の目次を見るのに、全体を取らない）。"""

    def __init__(self, path: str, size: int):
        self.path, self.size, self.pos = path, size, 0

    def seekable(self):
        return True

    def readable(self):
        return True

    def tell(self):
        return self.pos

    def seek(self, offset, whence=0):
        self.pos = offset + (0, self.pos, self.size)[whence]
        return self.pos

    def readinto(self, buf):
        n = min(len(buf), self.size - self.pos)
        if n <= 0:
            return 0
        head = {"Range": f"bytes={self.pos}-{self.pos + n - 1}"}
        with urllib.request.urlopen(nextcloud._req("GET", self.path, headers=head), timeout=120) as r:
            if r.status != 206:
                raise OSError("Range で読めません")
            data = r.read()
        if len(data) != n:
            raise OSError("途中で切れました")
        buf[: len(data)] = data
        self.pos += len(data)
        return len(data)


def names_in(path: str, is_dir: bool, size: int) -> list[str]:
    if is_dir:
        return [n for n, d, _ in listing(path) if not d]
    for left in (2, 1, 0):  # 混んでいると読み損ねることがある
        try:
            with zipfile.ZipFile(io.BufferedReader(Remote(path, size), 1 << 18)) as z:
                return [i.filename.split("/")[-1] for i in z.infolist() if "__MACOSX" not in i.filename]
        except (OSError, zipfile.BadZipFile):
            if not left:
                raise
            time.sleep(3)
    return []


def find_folder(number: str) -> list[str]:
    """番号の付いた音声がある収録日のフォルダ（zip は .zip を取った名前）。"""
    places = [
        (f"{RECORD}/{year}/{name}", is_dir, size)
        for year, d, _ in listing(RECORD) if d
        for name, is_dir, size in listing(f"{RECORD}/{year}") if is_dir or name.endswith(".zip")
    ]
    # 0253_azuma.wav / cast_0253.mp3。ZOOM0048.MP3 のような録音機の連番は拾わない
    want = re.compile(rf"^(?:cast[ _-]*)?0*{int(number)}(?!\d)", re.I)

    def hit(place):
        return any(AUDIO.search(n) and want.match(n) for n in names_in(*place))

    with ThreadPoolExecutor(8) as pool:
        found = [p for p, ok in zip(places, pool.map(hit, places), strict=True) if ok]
    return sorted({p.removeprefix(f"{RECORD}/").removesuffix(".zip") for p, _, _ in found})


def mkcol(path: str) -> None:
    try:
        urllib.request.urlopen(nextcloud._req("MKCOL", path), timeout=60).close()
    except urllib.error.HTTPError as e:
        if e.code != 405:  # 405 はもうある
            raise


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("number")
    ap.add_argument("clips", nargs="*")
    ap.add_argument("--folder", help="record_<年>/<収録日>。番号から決まらないとき")
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()

    clips = a.clips or [c["id"] for c in api(f"/episodes/{a.number}/clips")["clips"]]
    folders = [a.folder.strip("/")] if a.folder else find_folder(a.number)
    if len(folders) != 1:
        out = api(f"/episodes/{a.number}").get("publishAt")
        print(
            f"#{a.number} の収録日のフォルダが 1 つに決まりません: {folders}。"
            f"公開日 {out} の少し前のものを --folder で指定してください", file=sys.stderr)
        return 1
    day = f"{RECORD}/{folders[0]}"
    shorts = f"{day}/shorts"
    print(f"置き場所: {shorts}")
    have = {n: size for n, _, size in listing(shorts)}
    if not a.dry_run:
        mkcol(day)
        mkcol(shorts)

    for clip in clips:
        meta = api(f"/episodes/{a.number}/clips/{clip}")
        versions = [v for v in meta.get("versions") or [] if v["n"] == meta.get("latest")]
        if not versions:
            print(f"{clip}: 登録された動画がありません")
            continue
        n = versions[0]["n"]
        for layout in versions[0]["layouts"]:
            url = f"{meta['baseUrl']}/v{n}/{layout}.mp4"
            head = urllib.request.Request(url, method="HEAD", headers={"User-Agent": "imagecaster-ops/1"})
            size = int(urllib.request.urlopen(head, timeout=60).headers["Content-Length"])
            plain, versioned = (f"{a.number}-{clip}-{layout}{s}.mp4" for s in ("", f"-v{n}"))
            if size in (have.get(plain), have.get(versioned)):
                print(f"{clip} {layout}: もうある")
                continue
            name = versioned if plain in have else plain
            if a.dry_run:
                print(f"{clip} {layout}: {name}（{size / 1e6:.1f}MB）を置く")
                continue
            with tempfile.NamedTemporaryFile(suffix=".mp4") as tmp:
                get = urllib.request.Request(url, headers={"User-Agent": "imagecaster-ops/1"})
                with urllib.request.urlopen(get, timeout=600) as r:
                    while chunk := r.read(1 << 20):
                        tmp.write(chunk)
                tmp.flush()
                if os.path.getsize(tmp.name) != size:
                    raise SystemExit(f"{url} を最後まで取れませんでした")
                if not nextcloud.upload_new(f"{shorts}/{name}", tmp.name):
                    raise SystemExit(f"{name} はもうあり、大きさが違います。上書きしません")
            print(f"{clip} {layout}: {name}（{size / 1e6:.1f}MB）", flush=True)

    if not a.dry_run:
        have = {n: size for n, _, size in listing(shorts)}
        print(f"{shorts}: {len(have)} 本、{sum(have.values()) / 1e6:.0f}MB")
    return 0


if __name__ == "__main__":
    sys.exit(main())
