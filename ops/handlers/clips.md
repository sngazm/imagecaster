# clip.approved / clip.post_failed

## clip.approved

切り抜きに OK が付いた（`data.clipId` / `data.revision`）。付けるのはふつう [cg.md](cg.md) の `clip-approve.mjs` で、
あずまさんが管理画面で出すこともある。下書きのとおりに描いて上げる。
区切りも文字も決め直さない。判断は要らない。

書体（じゅん501、2026-12-22 決定）は MeltaMacStudio にだけ入っている。サーバーで使うのは別契約なのでクラウドへは写さず、描くのは Mac。
クラウドは頼むところと登録するところを受け持つ。Mac に管理画面の鍵は渡さない。

**Mac は公開の置き場所（R2）に上げない。描いた動画は Nextcloud の受け渡し用フォルダ（あずまさん自身の領域の
`clip-transfer/<回>/clips/`）に rclone で置き、R2 に上げるのはクラウド**（2027-01-01。Mac から R2 に直に上げる形は、
Mac の自動の確認が毎回止める。GitHub のブランチで渡す形は履歴に溜まる）。

1. `VIDEO=$(ops/bin/setup-video.sh)`。先に、前の実行が頼んだぶんが届いていないかを見る（下の「受け取る」）。
   届いていれば登録されて `rendered` になる（→ 3 へ）。「まだ届いていません」（終了コード 2）なら 2 へ。
2. `cd $VIDEO && uv run clip handoff <episodeId> --clip <clipId>` が、Mac で動かすコマンドを出す。
   MeltaMacStudio の Remote Control（`environment_id` は `env_01BWPRpYxUV4dy45rJ8hgK5e`、フォルダ
   `/Users/sngazm/dev`）に、下の「Mac への頼み方」に入れて渡す。何本かあれば 1 回にまとめる。
   - 待つ間は「受け取る」を 1 分おきくらいに試し、届いたら登録する。報告が来るのを待たない（3 本で 5 分前後）
   - **受け取る**（`<受け取り先>` は手元の空のフォルダ。何度動かしても、新しいぶんだけ取る）:
     ```bash
     python3 ops/bin/clip-inbox.py get <回> clips <受け取り先>
     cd $VIDEO && uv run clip finish <episodeId> --clip cN --from <受け取り先>
     ```
     `finish` は、いまの下書きで描いた 3 本がそろっているときだけ R2 に上げて登録する。
   - 登録できたら `python3 ops/bin/clip-movies.py <回> cN …` で、鉄塔さんの Nextcloud の、その回の音声データと同じ
     フォルダ（`record_<年>/<収録日>/shorts/`）に残す（2027-01-01 あずまさん「鉄塔さんのネクストクラウドに
     それぞれの回の音声データとかあるから、それと同じフォルダに…ローカルには入れないようにしておく」）。
     収録日が 1 つに決まらないと言われたら、候補の中から公開日の少し前のものを `--folder` で指定する。
     元からあるファイルには触らない
   - 頼んだ分をすべて残し終えたら、受け渡し用フォルダを空にする: `python3 ops/bin/clip-inbox.py clear <回> clips`
   - **Mac に届かない**: 出来事は閉じない。取りかかりの印は 2 時間で外れ、次の見回りが 1 から拾い直す。
     Discord の回スレッドに「cN は Mac に届かないので、次の見回りで描きます」と 1 回だけ書く。クラウドの
     Noto Sans JP で描いて出すことはしない（道具も止める）
   - 「OK が出ていません」「版と下書きが違います」: 描いている間か前に OK が取り消された。
     `skipped "OK が取り消された"` で閉じる（次に OK が出れば、また来る）
   - 「いまの書き起こしと合いません」: 下書きのあとで文字起こしが取り直された。下書きを作り直す必要がある。
     `failed` で閉じ、Discord の回スレッドに「cN は文字起こしが変わったので下書きを作り直します」と書いて、
     [transcript.md](transcript.md) の手順 4 でその 1 本だけ作り直して同じ番号に置く（`--clip cN`）
3. 横長の 1 本（`https://cast-bucket.image.club/episodes/<storageKey>/clips/<clipId>/v<n>/landscape.mp4`）から
   数枚切り出して見る（字幕が丸ゴシックの じゅん501 か・画像と CG が出ているか・字幕が切れていないか）。
   だめなら `PUT …/status` に `{"status":"draft"}` で OK を取り消し（予定の時刻は残る）、下書きを直して
   `node ops/bin/clip-approve.mjs <episodeId> cN` で同じ時刻のまま OK を付け直し、描き直す。
4. 投稿の予定は `clip-approve.mjs` が入れてある。管理画面で予定なしの OK が出たものだけ、下の「投稿の枠」で時刻を決め、`PUT /api/episodes/<id>/clips/<clipId>/status`
   ではなく R2 の `episodes/<storageKey>/clips/<clipId>/meta.json` の `publishAt` を書き換える（status に OK を
   出し直すと `clip.approved` がまた積まれて描き直しになる）。投稿先は Bluesky・Discord を横長で、投稿文は
   見出し 2 行を詰めた 1 行＋空白＋回 URL。Instagram（ストーリー、2026-12-27 あずまさん「次はインスタグラムに
   投稿するのを自動で」）も縦で有効にする（`posts.instagram` の `enabled: true`・`layout: "portrait"`）。ただし Worker に
   `INSTAGRAM_ACCESS_TOKEN` が入っていて、版の `storyParts` が 1 以上のときだけ。無ければ `enabled: false` にする
   （secret の名前は Cloudflare API の `/accounts/<id>/workers/scripts/imagecaster-api/secrets` で見える）。
5. `node ops/bin/clip-schedule.mjs` で、公開予定の一覧（プロジェクトのページ）を新しくする。
6. `done "v<n> を上げた、<日時> に予約"` で閉じる。報告は要らない（管理画面に出る）。

## 投稿の枠（2026-12-20 あずまさん決定）

あずまさんの言葉: 「配信日から 5 日連続で朝はその 5 本、昼は過去回から順繰りに出していって、最新回が尽きたら
過去回を使う」「朝 8 時が最新回、お昼 12 時に過去回」。この決まりで出すことは、あずまさんの言葉として扱ってよい。

- 朝 8:00 JST: 最新回の切り抜き。配信（23:00 公開）の翌朝から 5 日続けて 1 本ずつ、c1 から順に。
- 昼 12:00 と夕方 18:00 JST: 過去回の切り抜きを 1 本ずつ（2027-01-01 あずまさん「もうちょいばらけさせたいな。
  一日3本にするか」。18:00 は私が置いた時刻で、言われれば変える）。最新回が尽きた朝も、次の回が出るまで過去回で埋める。
- 過去回は 1 回につき 4 本作り、同じ回は 2 日以上空けて、ほかの回と混ぜて出す。どの回かはくじで決める
  （2026-12-31 あずまさん「もっとランダムで昔の回が出るように」）。並べるのは見回りの `clip-stock.mjs` で、次の回が
  できるたびに予約を並べ直す。管理画面で枠の外の時刻（9:30 など）にしたものは動かさない。
- 最新回で 6 本目以降があれば、朝の 5 日が終わったあとの昼に回す。
- 1 つの枠に 2 本入れない。空いている枠は、全回の `meta.json` の `publishAt` を見て決める
  （`GET /api/episodes/<id>/clips/<clipId>` に出る。一覧には出ない）。
- ゲスト回は字幕の質が怪しいのでまだ出さない。過去回は話者別トラック（Nextcloud の record_<年>/<収録日>/）が
  ある回から作り、話者をトラックで確かめてから描く。

OK と一緒に枠を入れるのは `node ops/bin/clip-approve.mjs`。過去回は `--past` を付ける（昼・夕方の枠と、
最新回が尽きた朝）。枠が切れる前に次の回を作り始めるのは、見回りの `ops/bin/clip-stock.mjs` と [stock.md](stock.md)。

予約を足した・時刻を変えた・取り下げたときも、最後に `node ops/bin/clip-schedule.mjs` を走らせる。

### Mac への頼み方（Remote Control に渡す文）

```
MeltaMacStudio で Image Cast の切り抜き動画を描いて、Nextcloud の受け渡し用フォルダに置いてください。途中で止めないでください。

1. ~/dev/imagecaster-video を main の最新にする（git fetch して git merge --ff-only origin/main。手元に変更があれば触らずに報告）。
2. ~/.local/share/fonts/NotoSansJP.ttf が無ければ https://raw.githubusercontent.com/google/fonts/main/ofl/notosansjp/NotoSansJP%5Bwght%5D.ttf を置く。
3. ~/dev/imagecaster-video で次を実行する。動画は手元のフォルダに出るだけで、どこにも上がらない。
   <clip handoff の出力。<渡し用のフォルダ> は ~/dev/imagecaster-clips/<回>/clips にする>
4. 「cN DONE」が出たら、1 本ごとに rclone で受け渡し用フォルダに置く（この Mac の rclone に nextcloud という接続がある）。
   rclone copy ~/dev/imagecaster-clips/<回>/clips/cN nextcloud:clip-transfer/<回>/clips/cN
   2020_ImageCast（鉄塔さんとの共有）にも、公開の置き場所にも書かない（そこへ置くのは頼んだ側）。
5. rclone check ~/dev/imagecaster-clips/<回>/clips nextcloud:clip-transfer/<回>/clips --size-only --one-way で
   そろっているのを確かめたら、今回自分で作った ~/dev/imagecaster-clips/<回>/ を消す（動画を手元に残さない決まり）。
   頼んだ側が先に受け取って消していて check に出ないものは、置いたときに成功していれば消してよい。ほかのフォルダは消さない。
   描画は ~/dev/imagecaster-video/out/ にも同じ動画（<回>-cN-…）を残すので、今回描いたぶんだけそれも消す。ほかの回のものには触らない。
6. 置けたものと、DONE にならなかったものがあればエラーをそのまま報告する。
```

WSL のタイマー（`scripts/watch.py --fix-only`）は、じゅん501 が無いので描けずに止まる。使わない。

## clip.post_failed

予約投稿が失敗した（`data.target / attempts / error`）。

1. `GET /api/episodes/<episodeId>/clips/<clipId>` で投稿先の状態と `error` を見る。
2. 直せるもの（動画の形式など）は直して `POST …/clips/<clipId>/posts/<target>` の `retry` で出し直す（切り抜きは OK を
   待たなくてよい）。先に投稿先を見て、実は出ていないかを確かめる（二重に出さない）。
   Instagram のトークン切れのように鍵が要るものは、原因を書いてあずまさんに知らせる。
3. `failed` / `done` と原因の一行で閉じる。
