# 荒編集（Ferrite のアーカイブ）を作る道具

管理画面の「編集」で削除候補を選び「送信して荒編集を作る」を押すと、ここの `build.py` が拾って作る。

- `build.py` … 送信された回を拾い、Nextcloud の収録フォルダから素材を取り、荒編集を作って同じフォルダに
  `0xxx_rough — Archive.zip`（既にあれば `_2`, `_3`…。上書きしない）で置き、Discord の #編集 の回のスレッド
  （「#296」）に知らせ、管理画面に結果を付ける。
- `kit.py` … 土台。Nextcloud のテンプレート `resources/cast_02 — Archive.zip` と #292 のアーカイブから
  要る部分だけを `~/.cache/roughcut-kit` に取り出す（声のシーケンスの雛形とメタデータ。声の音声は持たない）。
- `ferrite.py` … アーカイブを書く本体。決まり（タイトルコールは鉄塔さんを 40ms 後ろ、OP は声の終わり +0.15 秒、
  本編は OP 開始 +7.8 秒、ED は最後の声 +2.5 秒で終わる、クリップの余白 150/135ms、声に 100ms のフェード）は
  完成版 #292/#294/#295 から測ったもの。収録が途中で切れて複数ファイルになった回は順に並べる。
- `audio.py` / `vad.py` / `tsaf.py` / `enc.py` … 音声の区間検出と、Ferrite の TSAF 形式の読み書き。

候補を置く側（手元）は、候補と一緒に素材の在りか `source: { dir, parts: [{ azuma, tettou }] }` を
`PUT /api/editing/:ep/candidates` に入れ、タイトルコールの位置合わせに使う文字起こし（ElevenLabs Scribe の
words）を `PUT /api/editing/:ep/files/stt_{part}_{speaker}.json` に置く。

「範囲を直す」やメモが付いた回は `run` が `NEEDS_JUDGMENT` と出して作らない。メモを読んで
`/tmp/roughcut/EP/cuts.json`（`[[part, s, e], ...]`、編集前の秒）を直してから `make EP --cuts …` で作る。

荒編集を置くと、`make` は切った区間を `files/cuts.json` に残し、メインエージェントに `roughcut.done` を積む。
`edited_transcript.py <回> --put` は、収録の文字起こしから切った区間の発言を落とした「荒編集の上の文字起こし」を作り、
`files/edited_transcript.json` に置く（新しい回の下書きで参考リンクの候補を拾うのに使う。`ops/handlers/draft.md`）。
