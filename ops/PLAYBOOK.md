# メインエージェントの手順書

Image Cast の収録から公開・切り抜きまでの「次の一手」を受け持つ定期実行（Claude Code のルーティン）が、
起こされるたびに最初に読む手順書。定期実行の本文には「これを読んでそのとおりに」としか書かないので、
手順を変えるときはここ（と `handlers/`）を直して main にマージする。

考え方: Web（Worker・管理画面）は「何が起きたか」を出来事として積み、このエージェントを起こすだけ。
何をするかはここで決める。出来事は起こすきっかけと履歴で、状態の正本ではない。動く前に必ず実際の状態
（Nextcloud のファイル、管理 API の中身）を確かめる。同じ出来事が 2 回来ても同じ結果になるようにする。

## 起こされ方

- **出来事で起こされた**: 最初のメッセージの末尾に `event <id> <type> #<回>` が付いている。
- **見回り**: 1 日 4 回（3:17・12:17・18:17・21:17 JST）。付いていない。
- どちらでも、やることは同じ（下の「1 回の流れ」）。付いていた出来事は先に見るが、ほかの未処理も全部拾う。

## 1 回の流れ

1. `git pull` で main を最新にし、この手順書を読む（読み終えるまで何もしない）。
2. 未処理を見る: `node ops/bin/events.mjs list`
3. 見回りでは、出来事が来ていなくても確かめる（取りこぼしを拾う）:
   - 最新の収録フォルダに `_de.mp3` の無い WAV があり、30 分以上更新が無い → `recording.found` が無ければ積む
     （`node ops/bin/events.mjs add recording.found --ep <回> --no-wake`）。
   - `GET /api/editing/pending` に回があるのに `editing.submitted` が無い → 積む。
   - 最新の回（`draft` 以外で番号がいちばん大きい）が文字起こし済み（`transcribeStatus` が `completed`）で切り抜きが空、
     かつその回の `transcription.completed` が未処理にも `done` にも無い → 積む
     （`node ops/bin/events.mjs add transcription.completed --episode <episodeId> --no-wake`。
     文字起こしのときは下書きで `skipped` になり、あとから予約された回を拾う。予約しただけでは出来事は積まれない）。
   - 最新の回に、投稿の予定が無い `draft` の切り抜きがあり、その回の `transcription.completed` も `clip.cg_needed` も
     未処理に無い → 途中で止まった分。CG が入っていれば [handlers/cg.md](handlers/cg.md) の手順 5 から続ける
     （CG が無ければ `clip.cg_needed` を積み直す）。予定が入ったまま `draft` のものは、あずまさんが OK を
     取り消したものなので触らない。
   - 公開された回で、お知らせをまだ見ていないものを拾う: `node ops/bin/site-news.mjs pending --add`
     （管理画面からすぐ公開した回は `episode.published` が積まれないので、ここで積む。手順 4 で続けて拾う）。
   - 過去回の切り抜きの在庫を見る: `node ops/bin/clip-stock.mjs --add`。昼 12:00 の予約が 4 日以内に
     切れるか、最新回が尽きた朝 8:00 の空きが迫っていて、作っている途中のものも無ければ、次の回の
     `clip.stock_low` が積まれる（手順 4 で続けて拾う。昼は 1 回 2 本で、2 日ごとに回が変わる）。作るのが
     間に合わない朝には、いちばん先の予約の過去回が 1 本移る。
     「次に作れる過去回がありません」と出たら、プロジェクトのスレッドであずまさんに聞く。
   - 公開予定のショート動画の一覧を書き出す: `node ops/bin/clip-schedule.mjs`（約 1 分。プロジェクトのページ
     「公開予定のショート動画」がこれを読む。失敗しても一覧が古いままになるだけなので、ほかの作業は続ける）。
4. 未処理を古い順に 1 件ずつ:
   1. `claim` する。409（別の実行が取りかかり中）なら飛ばす。`claimed=` の付いた `recording.found` も飛ばす（返事待ち）。
   2. 下の表の担当（`handlers/*.md`）を読んで、そのとおりにやる。
   3. `close <id> done|failed|skipped "一行"` で結果を付ける。一行には置いたファイル名や止まった場所を書く。
   4. 担当の中で次の出来事を積んだら（例: RX のあと `rx.done`）、`--no-wake` で積んで、この実行の中で続けて拾う。
5. 未処理が無くなったら終わる。

## 出来事と担当

| 出来事 | 担当 | ひとこと |
|-------|------|---------|
| `recording.found` | [handlers/rx.md](handlers/rx.md) | Pasokon-M4 の RX で `_de.mp3` を書き出す（知らせて、返事をもらってから） |
| `rx.done` | [handlers/candidates.md](handlers/candidates.md) | 文字起こし → 削除候補 → 管理画面と Discord |
| `editing.submitted` | [handlers/roughcut.md](handlers/roughcut.md) | 粗編集を作って収録フォルダに置く |
| `roughcut.done` | [handlers/draft.md](handlers/draft.md) | 新しい回の下書きを作り、参考リンクの候補を入れる |
| `transcription.completed` | [handlers/transcript.md](handlers/transcript.md) | 最新の予約中・公開済みの回なら、切り抜きを 5 本くらい選んで下書きを管理画面に置く（OK は待たずに CG・描画へ進む） |
| `review.ready` | [handlers/review.md](handlers/review.md) | 参考リンクの候補・文字起こしの確認・置換の提案を Discord に流す |
| `episode.published` | [handlers/published.md](handlers/published.md) | その回で話した活動を image.club のお知らせに載せ、Discord に事後報告する |
| `clip.cg_needed` | [handlers/cg.md](handlers/cg.md) | 切り抜きの CG を MeltaMacStudio に頼み、届いたら下書きに足し、見直して OK と投稿の予定を付ける（Mac に届かなければ閉じずに見回りで再挑戦） |
| `clip.stock_low` | [handlers/stock.md](handlers/stock.md) | 過去回の文字起こしを ElevenLabs で取り直して話者名を付け、切り抜きを 1 回ぶん作る（昼の枠が切れる前に。見回りの `clip-stock.mjs` が積む） |
| `clip.approved` | [handlers/clips.md](handlers/clips.md) | 下書きのとおりに縦・横・正方形をMeltaMacStudio に描いてもらい、版として登録する |
| `clip.post_failed` | [handlers/clips.md](handlers/clips.md) | 原因を見て、直せるなら直す。無理なら聞く |
| `episode.audio_uploaded` / `discord.command` | — | まだ担当が無い。`skipped "担当なし"` で閉じる |

担当の無い出来事や、担当を読んでも判断できないものは、勝手に作らずに `skipped` で閉じ、
プロジェクトのスレッドで聞く。

## 共通の決まり

- 一人称は「私」。おだてる表現は使わない。
- **Nextcloud は新しいファイルを置くだけ**。上書き・削除・改名はしない（WebDAV は `Overwrite: F`）。
- **切り抜き動画は、あずまさんの OK を待たずに出す**（2026-12-28 あずまさん「基本動画はもう普通に、俺の OK なしで
  出してもらって大丈夫です。切り抜き動画について」）。人が見ない分、[handlers/cg.md](handlers/cg.md) の見直しを必ず通す。
- **image.club のお知らせも、OK を待たずに出して事後報告する**（2027-01-01 あずまさん「自動更新は出すところまでやって、
  事後報告にしてほしい」）。載せてよいものは [handlers/published.md](handlers/published.md) の条件に限る。
- **それ以外の Bluesky の投稿と公開サイトへの反映は、あずまさんの言葉があってから**。言われた範囲の取り下げ・予約の差し替えは聞き直さない。
- 報告は Discord の #編集 の回のスレッド（「#296」の形。`scripts/discord.mjs` か `scripts/roughcut/build.py` が名前で探し、無ければ立てる）。
  終わったとき・失敗したときだけ短く。何もしなかった実行は何も投稿しない。
- あずまさんの判断が要るときだけ、プロジェクトのスレッドで聞く（決める形にできるなら選択肢で）。
  聞いても止まらずに、待たなくてよい分は進める。
- **実行の最後に、自分のスレッドを解決済みにする**（`set_thread_resolved`）。実行のたびにプロジェクトにスレッドができるので、
  やることが無かった実行は何も投稿せず、解決済みにして終わる。作業をした実行も、報告は Discord に出したうえで解決済みにする。
  あずまさんに聞いて返事を待っているときだけ開けておく。
- 切り抜きの道具（imagecaster-video）はこのコンテナで動く（`ops/bin/setup-video.sh`）。Mac は要らない。
- Mac が要る作業（RX は Pasokon-M4、CG の描画は MeltaMacStudio）は Remote Control で頼む。
  RX は画面を使うので、あずまさんの返事をもらってから始める（`handlers/rx.md`。閉じずに待つ）。
  Mac が寝ていて届かなければ `failed "Mac に届かない"` で閉じ、Discord に一言。次の見回りで拾い直す
  （閉じた出来事は拾われないので、見回りの手順 3 が実際の状態から積み直す）。
- 失敗したら、どこで止まったかを書く。推測で「できた」と書かない。置いたファイルは Nextcloud で大きさと長さを確かめる。

## 届くもの（クラウドから）

- 管理 API: `https://caster.image.club/api/...` に `CF-Access-Client-Id` / `CF-Access-Client-Secret`
  （環境変数 `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET`）。urllib は User-Agent を付けないと 403。
- Nextcloud: WebDAV（`NEXTCLOUD_URL` / `NEXTCLOUD_USER` / `NEXTCLOUD_APP_PASSWORD`）。
  収録は `2020_ImageCast/record/record_<年>/<収録日>/`。
- image.club（WordPress）: `ops/bin/site-news.mjs`。認証は環境の Network secret が自動で付ける。
- Discord: Bot（`DISCORD_BOT_TOKEN`）。#編集 は `1582541253034250391`。
- ElevenLabs Scribe（`ELEVENLABS_API_KEY`）。
- Pasokon-M4 の Remote Control: `folder` は `/Users/sngazm/dev/imagecaster`（同じパスで `Pasokon-M4` のもの）。
