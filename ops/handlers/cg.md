# clip.cg_needed → CG のカットインを描いて下書きに足し、OK と投稿の予定を付ける

[transcript.md](transcript.md) が切り抜きの下書きを置いたあとに積む。`data.clips` は 1 本ずつの CG の計画:

```json
{"clips": [{"id": "c1", "at": 21.5, "line": "千行のコードをパッとテスト用に書いて", "scene": "…", "color": "red"}]}
```

- `at`: クリップの頭（`clip draft` の `--cg` と同じ、切れ目に寄せたあとの頭）から何秒目に出すか。その情景を語るセリフの頭
- `scene`: 描く情景。場所・人物・**動作 1 つ**・小物（何を見せれば話が伝わるか）
- `color`: 話の主。鉄塔さんの話なら `red`、あずまさんの話なら `green`

あずまさんの言葉（2026-12-20）: 「CG あった方がいい」「クラウドで完結させる必要はない」。
描くのは MeltaMacStudio の Blender（Remote Control）。道具は imagecaster-video の `cg/`（README に見た目の決まり）。

## 手順

1. **もう届いていないか先に見る**（前の実行が頼んだ分が届いていることがある）:
   `git ls-remote https://github.com/sngazm/imagecaster-transcriber claude/cg-transfer-<回>` があれば取ってきて
   `transfer/<回>/cg/cN.mp4` を探す。全部そろっていれば 4 へ。
2. MeltaMacStudio に頼む。`start_remote_control`（`environment_id` は `env_01BWPRpYxUV4dy45rJ8hgK5e`、
   フォルダ `/Users/sngazm/dev`、`model` は `claude-opus-5-6`）に、下の「Mac への頼み方」を埋めて渡す。
   CG の場面を書く担当は Claude Opus 5.6（2026-12-23 あずまさん「gpt astra から opus 5.6 に引き継いで」）。
   `model` を省くと別のモデルが書くことがあるので、必ず付ける。Codex には書かせない。
   - **Mac に届かない（寝ている・承認が出ない）**: 出来事は**閉じない**。取りかかりの印は 2 時間で外れるので、
     次の見回り（1 日 4 回）がまた拾って頼み直す。下書きは CG なしのまま見られる。Discord の回スレッドに
     「CG は Mac に届かないので、次の見回りで描きます」と 1 回だけ書く（前に書いていれば書かない）。
   - 頼めたら、この実行はそこで終えてよい（出来事は閉じない）。Remote Control の報告で起こされたら 3 から続ける。
     報告が来ないまま実行が終わっても、印が外れたあとの見回りが 1 で拾う。
3. 届いたものを見る: `cN_mid.png`（真ん中のコマ）を Read で開いて、計画どおりの情景か、人物が崩れていないか、
   頭が上 25% に掛かっていないか（横長では見出しの札に隠れる。#297 c2 で起きた）を見る。
   だめなら、どこを直すかを書いてその 1 本だけ頼み直す。
4. 1 本ずつ R2 に置いて下書きに足す:
   - `URL=$(ops/bin/r2-put.sh cN.mp4 episodes/<storageKey>/cg/<回>-cN-$(date +%Y%m%d%H%M).mp4)`
   - 管理画面の切り抜きが `draft` のままなら、いまの下書き（`GET …/clips/cN/draft`。人が直していればその内容）に
     `cgs: [{"at": <エピソードの上の秒>, "video": URL, "length": 6}]` を足して、`PUT /api/episodes/<回>/clips/cN`
     （`{"label": いまのラベル, "draft": 足したもの}`）で置き直す。エピソードの上の秒は、下書きの
     `spans[0].start` から計画の `at` を足すのではなく、**`clip draft` を同じ引数で `--cg <at>:<URL> --out` して
     出た `cgs[0].at` を使う**（頭の寄せ方を揃えるため）
   - すでに OK が出ている（`approved` / `rendered`）ものには足さない。Discord に「cN は先に OK が出ていたので
     CG なしのまま」と書く（あずまさんが OK を取り消せば足せる）
   - 頼んだ分をすべて R2 に置いたら、受け渡しのブランチを消す:
     `git push https://github.com/sngazm/imagecaster-transcriber --delete claude/cg-transfer-<回>`
5. **見直す**。あずまさんの OK は待たない（2026-12-28 決定）ので、ここが投稿前の最後の目になる。1 本ずつ、いまの下書き
   （`GET …/clips/cN/draft`）で確かめる:
   - 話者が合っているか。話の内容と噛み合わなければ、話者別トラック（Nextcloud の収録フォルダ）の音量で確かめる
     （#297 で 2 人が丸ごと逆だったことがある）
   - 字幕の誤字・言い直しの残り・語の途中の改行。見出しと投稿文（見出し 2 行を詰めたもの）が読めるか
   - 頭と末尾が文の途中で切れていないか。画像と CG が、出る時刻のセリフと合っているか
   直せるものは `PUT …/clips/cN/draft` で直す（`rows` は変えてよい。`of` は変えない）。直しきれない 1 本は OK を付けずに
   残し、Discord の回スレッドに理由を書く。ほかの本は進める
6. OK と投稿の予定を付ける: `node ops/bin/clip-approve.mjs <episodeId> c1 c2 …`（見直しを通ったものだけ並べる。先に
   `--dry-run` で日時と投稿文を見る。過去回は `--past`）。枠の空き・投稿先・投稿文は道具が決める。積まれた `clip.approved` には
   取りかかりの印まで付くので、別の実行と重ならない
7. この出来事を `done "CG c1〜c5 を足して OK"` で閉じ、**この実行のまま** [clips.md](clips.md) に進んで描く
   （印は自分で付けたものなので、409 で飛ばさない）
8. 描いて登録まで済んだら、Discord の回スレッドに 1 件で知らせる:
   「#<回> の切り抜きを予約しました。c1 <日時>・c2 <日時>…。止めたいものは管理画面で OK を取り消してください」

## Mac への頼み方（Remote Control に渡す文）

```
MeltaMacStudio で Image Cast #<回> の切り抜き用 CG（6 秒）を <本数> 本描いて、クラウドに渡せるように git で push してください。途中で止めないでください。

1. ~/dev/imagecaster-video を最新にする（無ければ git clone https://github.com/sngazm/imagecaster-video ~/dev/imagecaster-video）。cg/README.md を読む（見た目の決まりと手順）。
2. cg/bin/new.sh <回> で作業場所を作り、~/dev/imagecaster-cg/<回>/scenes.py に次の場面を関数 c1, c2 … として、Codex などに渡さず自分で書く。見本は cg/examples/s296.py と cg/examples/s295_opus.py、人物の組み方は cg/lib/parts.py。
   - cN（床の色 <color>）: <scene>（セリフ「<line>」の情景）
   …
3. 1 本ずつ cg/bin/mid.sh <回> cN 0,90,179 <color> で試し描きし、work/mid/cN_*.png を自分の目で見る。何の場面か一目で分かるか、動作が 1 つか、頭・手・要の小物が上から 25%〜82% に収まっているか（上は見出しの札、下は字幕に隠れる）、腕や脚が崩れていないかを確かめ、だめなら直して描き直す。
4. cg/bin/render.sh <回> cN <color> で本番を描く（3 本ずつ並べてよい）。最後に "cN DONE" が出れば完了。FAIL ならログを見て直す。
5. 1 本できるごとに、video/cN.mp4 と video/cN_mid.png を imagecaster-transcriber のブランチ claude/cg-transfer-<回>（origin にあればそれ、無ければ main から作る）に transfer/<回>/cg/ として commit して push する。~/dev のクローンは使わず、/tmp の新しいフォルダに git clone --depth 1 したものから push する。受け渡し専用でマージしない。描画を裏で走らせても、全部終わるまでターンを終えない。
6. git ls-remote で origin のブランチが push したコミットになっているのを確かめたら、~/dev/imagecaster-cg/<回>/work/（今回の描画で溜まった作業ファイル。作り直せる）と /tmp のクローンを消す。scenes.py と video/ は残し、ほかの回のフォルダには触らない。
7. push したコミットの hash と、各本の所要時間を報告する。
```
