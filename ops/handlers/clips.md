# clip.approved / clip.post_failed

## clip.approved

管理画面で切り抜きに OK が出た。描画はいまのところ MeltaMacStudio の定期実行が `/api/clips/pending` を
1 時間おきに拾っている。いまは `done "手元の定期実行が拾う"` で閉じる。

## clip.post_failed

予約投稿が失敗した（`data.target / attempts / error`）。

1. `GET /api/episodes/<episodeId>/clips/<clipId>` で投稿先の状態と `error` を見る。
2. 直せるもの（Instagram のトークン切れ、動画の形式など）は原因を書いてあずまさんに知らせる。
   Bluesky・Instagram に手で出し直すのは、あずまさんの言葉があってから。
3. `failed` / `done` と原因の一行で閉じる。
