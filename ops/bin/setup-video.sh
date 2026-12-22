#!/bin/bash
# 切り抜きの道具（imagecaster-video）をクラウドのコンテナで使えるようにする。
# 何度呼んでもよい。最後に道具の場所を 1 行だけ出す（VIDEO=$(ops/bin/setup-video.sh)）。
#
#   - リポジトリ: 隣（../imagecaster-video）にあればそれを main に揃える。無ければ取ってくる
#   - ffmpeg / ffprobe: 道具は ~/.local/bin を見るので、そこへ symlink
#   - フォント: Noto Sans JP（可変）を ~/.local/share/fonts/NotoSansJP.ttf に置く
#   - Python: uv sync
set -euo pipefail

HERE="$(cd "$(dirname "$0")/../.." && pwd)"
VIDEO="${VIDEO_DIR:-$(dirname "$HERE")/imagecaster-video}"

if [ ! -d "$VIDEO/.git" ]; then
  git clone -q https://github.com/sngazm/imagecaster-video.git "$VIDEO" >&2
fi
git -C "$VIDEO" fetch -q origin main >&2
# 手元で何か変えていたら揃えない（作業中のものを消さない）
if git -C "$VIDEO" diff --quiet && git -C "$VIDEO" diff --cached --quiet; then
  git -C "$VIDEO" checkout -q main >&2 && git -C "$VIDEO" merge -q --ff-only origin/main >&2 || true
fi

mkdir -p "$HOME/.local/bin" "$HOME/.local/share/fonts"
for bin in ffmpeg ffprobe; do
  if [ ! -x "$HOME/.local/bin/$bin" ]; then
    src="$(command -v "$bin" || true)"
    if [ -z "$src" ]; then
      echo "$bin がありません（apt-get install -y ffmpeg）" >&2
      exit 1
    fi
    ln -sf "$src" "$HOME/.local/bin/$bin"
  fi
done

FONT="$HOME/.local/share/fonts/NotoSansJP.ttf"
if [ ! -s "$FONT" ] || [ "$(stat -c %s "$FONT")" -lt 1000000 ]; then
  curl -sfL -o "$FONT" \
    "https://raw.githubusercontent.com/google/fonts/main/ofl/notosansjp/NotoSansJP%5Bwght%5D.ttf"
fi

(cd "$VIDEO" && uv sync -q) >&2 2>/dev/null || (cd "$VIDEO" && uv sync) >&2
echo "$VIDEO"
