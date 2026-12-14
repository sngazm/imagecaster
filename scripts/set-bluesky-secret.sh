#!/usr/bin/env bash
# Bluesky のアカウント名と App Password を 1Password から読み、Worker の secret に入れる。
# 値は画面にもシェルの履歴にも出さない（op read の出力をそのまま wrangler に渡す）。
#
#   scripts/set-bluesky-secret.sh                 # 既定の項目 "op://Private/Bluesky imagecaster"
#   OP_BLUESKY_ITEM="op://保管庫/項目名" scripts/set-bluesky-secret.sh
#
# 項目には username（@ なしのハンドル。例: xxx.bsky.social）と password（App Password）を入れておく。
set -euo pipefail
ITEM="${OP_BLUESKY_ITEM:-op://Private/Bluesky imagecaster}"
cd "$(dirname "$0")/../apps/worker"

command -v op >/dev/null || { echo "1Password CLI（op）がありません" >&2; exit 1; }

op read "$ITEM/username" | npx wrangler secret put BLUESKY_IDENTIFIER
op read "$ITEM/password" | npx wrangler secret put BLUESKY_PASSWORD
echo "入れ替えました。管理画面で失敗した投稿の「もう一度試す」を押してください。"
