# clip.approved / clip.post_failed

## clip.approved

管理画面で切り抜きに OK が出た（`data.clipId` / `data.revision`）。下書きのとおりに描いて上げる。
区切りも文字も決め直さない。判断は要らない。

1. `VIDEO=$(ops/bin/setup-video.sh)`
2. `cd $VIDEO && uv run clip render <episodeId> --clip <clipId>`
   縦・横・正方形の 3 本を描き（1 本 1〜2 分）、R2 に上げて版として登録する。これで `rendered` になり、
   投稿の予定があれば Worker の Cron が時刻どおりに出す。
   - 「OK が出ていません」「OK が出た版と下書きが違います」: 描いている間か前に OK が取り消された。
     `skipped "OK が取り消された"` で閉じる（次に OK が出れば、また来る）
   - 「いまの書き起こしと合いません」: 下書きのあとで文字起こしが取り直された。下書きを作り直す必要がある。
     `failed` で閉じ、Discord の回スレッドに「cN は文字起こしが変わったので下書きを作り直します」と書いて、
     [transcript.md](transcript.md) の手順 4 でその 1 本だけ作り直して同じ番号に置く（`--clip cN`）
3. 描けたら、横長の 1 本から数枚切り出して見る（画像が出ているか・字幕が切れていないか）。
4. `done "v<n> を上げた"` で閉じる。報告は要らない（管理画面に出る）。

以前は WSL のタイマー（`scripts/watch.py --fix-only`）が描く設計だったが、道具に `render` が無いまま
だったので動いていなかった。2026-12-20 からクラウドで描く。WSL のタイマーが新しい道具で動き出すと
二重に描きにいく（後から上げたほうは弾かれるだけで害は無い）。

## clip.post_failed

予約投稿が失敗した（`data.target / attempts / error`）。

1. `GET /api/episodes/<episodeId>/clips/<clipId>` で投稿先の状態と `error` を見る。
2. 直せるもの（Instagram のトークン切れ、動画の形式など）は原因を書いてあずまさんに知らせる。
   Bluesky・Instagram に手で出し直すのは、あずまさんの言葉があってから。
3. `failed` / `done` と原因の一行で閉じる。
