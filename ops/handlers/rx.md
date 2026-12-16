# recording.found → RX

新しい収録 WAV を、Pasokon-M4 の iZotope RX で処理して `_de.mp3` を書き出す。
あずまさんの依頼は「寝ている間に勝手にやって保存してほしい」。夜中に Pasokon-M4 の画面を使ってよい。

## いつやるか

- **日本時間 2:00〜6:00 の実行でだけ始める**（昼は Pasokon-M4 を使っているかもしれない）。
  それ以外の時間に来たら、claim せずに残しておく（閉じない。夜の見回りが拾う）。
  あずまさんが「今やって」と言ったときは時間に関係なく始めてよい。

## 手順

1. Nextcloud（WebDAV）で `2020_ImageCast/record/record_<年>/` を PROPFIND（Depth: 1）し、いちばん新しい
   収録日フォルダ（`YYYY-MM-DD`）を見る。年をまたいだ直後は前年のフォルダも見る。
2. その中の `*.wav` それぞれに、同じ名前に `_de` を付けた `.mp3` があるかを見る。
   - 本数は 4 本とは限らない。録音が途中で切れると 1 人あたりの WAV が複数になる
     （例: `0294_1_azuma.wav` と `0294_2_azuma.wav`）。全部処理する。
   - 全部そろっていれば `skipped "済んでいた"` で閉じる。
   - どれかの WAV の更新が 30 分以内なら、まだ同期中。閉じずに残す。
   - 回番号（先頭 4 桁）がそろっていない（例: 0296 のフォルダに 0295_…）ときは処理せず、
     `failed "回番号ずれ: …"` で閉じて Discord の回スレッドに知らせる。
3. Pasokon-M4 で Remote Control を始める（`start_remote_control`、`environment_id` は
   `env_015SpHPHd5dK4LmAZtW6UQbA`）。instructions には、スキル rx-imagecast の手順どおりに
   `_de.mp3` が無い WAV（ファイル名を全部並べる）を処理するよう書く:
   RX を起動し、Module Chain の無印「Image Cast」を全ファイルで Render して並行に処理し、
   全部終わってから 48kHz・モノラル・256kbps の MP3 で `_de` を付けて同じフォルダに書き出し、
   保存せずに全部閉じて RX を終了する。元の WAV は変えない。
   承認カードが出たら、あずまさんが許可するまで待つ。終わったら Remote Control を止める。
4. Nextcloud で `_de.mp3` がそろったこと（各ファイルの大きさと長さ）を確かめる。
5. Discord の回スレッドに報告する（これがその回のスレッドの最初の投稿になる）:
   `node scripts/discord.mjs post "本文" --episode <回> --channel 1582541253034250391`。
   main に `scripts/discord.mjs` が無ければ（PR #159/#160 が未マージの間）
   `git fetch origin claude/project-thread-ba70sx && git show FETCH_HEAD:scripts/discord.mjs > /tmp/discord.mjs` で取ってくる。
   本文の例: 「#296 の下準備（RX）が終わりました。record_2026/2026-12-15/ に _de.mp3 を 4 本書き出しました: 0296_azuma_de.mp3（39:51）…」。
   録音が分かれていた回は、そのことと各ファイルの長さを書く（収録は「せーの」で同時に始めるので、各パートの頭は話者間でそろっている）。
6. `done "<フォルダ> に _de.mp3 を N 本"` で閉じ、`rx.done --ep <回> --data '{"dir":"<フォルダ>"}' --no-wake` を積む。
