#!/usr/bin/env python3
"""Mac が Nextcloud の受け渡し用フォルダに置いた動画と CG を受け取る。

    python3 ops/bin/clip-inbox.py get <回> clips|cg <受け取り先>   いまあるものを取ってくる
    python3 ops/bin/clip-inbox.py clear <回> clips|cg              受け取り終えたら消す

- 置き場所は、あずまさん自身の領域の clip-transfer/<回>/clips/cN/<レイアウト>.mp4 と clip-transfer/<回>/cg/。
  鉄塔さんの共有フォルダ（2020_ImageCast）は通さない。残すのは clip-movies.py で収録日のフォルダに置く
- get は、受け取り先に同じ大きさのものがあれば取らない。待っている間に何度動かしてもよい。
  何も届いていなければ終了コード 2

環境変数: NEXTCLOUD_URL / NEXTCLOUD_USER / NEXTCLOUD_APP_PASSWORD
"""

import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts/roughcut"))
import nextcloud  # noqa: E402

INBOX = "clip-transfer"


def files(path: str) -> list[tuple[str, int]]:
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
        child = f"{path}/{href.rstrip('/').split('/')[-1]}"
        if href.endswith("/"):
            out += files(child)
        else:
            out.append((child, int(re.search(r"<d:getcontentlength>(\d+)<", part)[1])))
    return out


def remove(path: str) -> None:
    try:
        urllib.request.urlopen(nextcloud._req("DELETE", path), timeout=120).close()
    except urllib.error.HTTPError as e:
        if e.code != 404:
            raise


def main() -> int:
    args = sys.argv[1:]
    ok = len(args) == {"get": 4, "clear": 3}.get(args[0] if args else "", 0)
    if not ok or not re.fullmatch(r"[\w-]+", args[1]) or args[2] not in ("clips", "cg"):
        print(__doc__, file=sys.stderr)
        return 1
    base = f"{INBOX}/{args[1]}/{args[2]}"
    if args[0] == "clear":
        remove(base)
        if not files(f"{INBOX}/{args[1]}"):
            remove(f"{INBOX}/{args[1]}")
        print(f"{base} を消した")
        return 0
    found = files(base)
    if not found:
        print("まだ届いていません")
        return 2
    for path, size in found:
        dest = Path(args[3]) / path.removeprefix(f"{base}/")
        if not (dest.is_file() and dest.stat().st_size == size):
            dest.parent.mkdir(parents=True, exist_ok=True)
            nextcloud.download(path, dest)
            if dest.stat().st_size != size:
                raise SystemExit(f"{path} を最後まで取れませんでした")
        print(f"{dest}（{size / 1e6:.1f}MB）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
