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
4. 投稿の予定が入っていなければ、下の「投稿の枠」で時刻を決め、`PUT /api/episodes/<id>/clips/<clipId>/status`
   ではなく R2 の `episodes/<storageKey>/clips/<clipId>/meta.json` の `publishAt` を書き換える（status に OK を
   出し直すと `clip.approved` がまた積まれて描き直しになる）。投稿先は Bluesky・Discord を横長で、投稿文は
   見出し 2 行を詰めた 1 行＋空白＋回 URL。
5. `node ops/bin/clip-schedule.mjs` で、公開予定の一覧（プロジェクトのページ）を新しくする。
6. `done "v<n> を上げた、<日時> に予約"` で閉じる。報告は要らない（管理画面に出る）。

## 投稿の枠（2026-12-20 あずまさん決定）

あずまさんの言葉: 「配信日から 5 日連続で朝はその 5 本、昼は過去回から順繰りに出していって、最新回が尽きたら
過去回を使う」「朝 8 時が最新回、お昼 12 時に過去回」。この決まりで出すことは、あずまさんの言葉として扱ってよい。

- 朝 8:00 JST: 最新回の切り抜き。配信（23:00 公開）の翌朝から 5 日続けて 1 本ずつ、c1 から順に。
- 昼 12:00 JST: 過去回の切り抜きを古い予約から順に 1 本ずつ。最新回で 6 本目以降があれば、朝の 5 日が
  終わったあとの昼に回す。
- 最新回が尽きた朝（次の回が出るまで）は、昼と同じ過去回の列から埋める。
- 1 つの枠に 2 本入れない。空いている枠は、全回の `meta.json` の `publishAt` を見て決める
  （`GET /api/episodes/<id>/clips/<clipId>` に出る。一覧には出ない）。
- ゲスト回は字幕の質が怪しいのでまだ出さない。過去回は話者別トラック（Nextcloud の record_<年>/<収録日>/）が
  ある回から作り、話者をトラックで確かめてから描く。

予約を足した・時刻を変えた・取り下げたときも、最後に `node ops/bin/clip-schedule.mjs` を走らせる。

以前は WSL のタイマー（`scripts/watch.py --fix-only`）が描く設計だったが、道具に `render` が無いまま
だったので動いていなかった。2026-12-20 からクラウドで描く。WSL のタイマーが新しい道具で動き出すと
二重に描きにいく（後から上げたほうは弾かれるだけで害は無い）。

## clip.post_failed

予約投稿が失敗した（`data.target / attempts / error`）。

1. `GET /api/episodes/<episodeId>/clips/<clipId>` で投稿先の状態と `error` を見る。
2. 直せるもの（Instagram のトークン切れ、動画の形式など）は原因を書いてあずまさんに知らせる。
   Bluesky・Instagram に手で出し直すのは、あずまさんの言葉があってから。
3. `failed` / `done` と原因の一行で閉じる。
