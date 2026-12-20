#!/bin/bash
# r2-put.sh <ファイル> <鍵> [Content-Type] : 本番の R2（podcast-bucket）に置き、公開 URL を 1 行出す。
# Cloudflare の API（CLOUDFLARE_API_TOKEN）で直に置く。Worker も Presigned URL も通らない。
# 鍵は既存のものと重ねない（上書きになる）。切り抜きの CG は episodes/<storageKey>/cg/<回>-<cN>-<日時>.mp4
set -euo pipefail
file="$1"; key="$2"; type="${3:-video/mp4}"
account="${CF_ACCOUNT_ID:-f79879b4bd3520260744db022329425d}"
bucket="${R2_BUCKET:-podcast-bucket}"
public="${R2_PUBLIC_BASE:-https://cast-bucket.image.club}"
res=$(curl -sS -X PUT -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "Content-Type: $type" \
  --data-binary @"$file" "https://api.cloudflare.com/client/v4/accounts/$account/r2/buckets/$bucket/objects/$key")
echo "$res" | grep -q '"success":true' || { echo "R2 に置けませんでした: $res" >&2; exit 1; }
echo "$public/$key"
