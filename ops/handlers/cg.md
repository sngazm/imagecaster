# clip.cg_needed → CG のカットインを描いて下書きに足す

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
   `git ls-remote https://github.com/sngazm/imagecaster-transcriber cg-transfer` があれば取ってきて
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
3. 届いたものを見る: `cN_mid.png`（真ん中のコマ）を Read で開いて、計画どおりの情景か、人物が崩れていないかを見る。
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
5. Discord の回スレッドに「#<回> の切り抜きに CG を足しました（c1〜c3）。管理画面で確かめて OK を出してください」。
6. `done "CG c1〜c3 を足した"` で閉じる。

## Mac への頼み方（Remote Control に渡す文）

```
MeltaMacStudio で Image Cast #<回> の切り抜き用 CG（6 秒）を <本数> 本描いて、クラウドに渡せるように git で push してください。途中で止めないでください。

1. ~/dev/imagecaster-video を最新にする（無ければ git clone https://github.com/sngazm/imagecaster-video ~/dev/imagecaster-video）。cg/README.md を読む（見た目の決まりと手順）。
2. cg/bin/new.sh <回> で作業場所を作り、~/dev/imagecaster-cg/<回>/scenes.py に次の場面を関数 c1, c2 … として、Codex などに渡さず自分で書く。見本は cg/examples/s296.py と cg/examples/s295_opus.py、人物の組み方は cg/lib/parts.py。
   - cN（床の色 <color>）: <scene>（セリフ「<line>」の情景）
   …
3. 1 本ずつ cg/bin/mid.sh <回> cN 0,90,179 <color> で試し描きし、work/mid/cN_*.png を自分の目で見る。何の場面か一目で分かるか、動作が 1 つか、腕や脚が崩れていないかを確かめ、だめなら直して描き直す。
4. cg/bin/render.sh <回> cN <color> で本番を描く（3 本ずつ並べてよい）。最後に "cN DONE" が出れば完了。FAIL ならログを見て直す。
5. 全部できたら video/cN.mp4 と video/cN_mid.png を、~/dev/imagecaster-transcriber のブランチ cg-transfer（無ければ origin/main から作る）に transfer/<回>/cg/ として commit して push する。受け渡し専用でマージしない。
6. push したコミットの hash と、各本の所要時間を報告する。
```
