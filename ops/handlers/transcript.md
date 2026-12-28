# transcription.completed → 切り抜きの下書き

完成版の文字起こしが終わった（WSL の GPU で文字起こしし、Worker が整形して保存済み）。
予約公開の回は、この時点で「予約中」になっている。

あずまさんの依頼（2026-12-20）: 「最新話が公開予約されて、自動で文字起こしが終わったら、次は動画作成が
開始するようにしたい」。ここで切り抜きを選んで下書きを管理画面に置く。CG を足して見直したら、
[cg.md](cg.md) の最後でこちらが OK と投稿の予定を付け、[clips.md](clips.md) が描いて上げる。**あずまさんの OK は
待たない**（2026-12-28 決定）。人の目を通らずに投稿されるので、下の見直しは省かない。

切り抜きの道具は imagecaster-video（`ops/bin/setup-video.sh` でクラウドに用意できる）。選び方の正本は
imagecaster-video の `.claude/skills/clip/SKILL.md`（手順 1〜3 と 5）。ただしそこに書いてある
`ssh wsl` ・Claude in Chrome・Mac の Nextcloud への納品はここでは使わない。全部このコンテナでやる。

## やるかどうか

次の全部を満たすときだけ作る。満たさなければ `skipped "<理由>"` で閉じる。

- `GET /api/episodes/<episodeId>` の `publishStatus` が `scheduled` か `published`（下書きの回は作らない。
  あとで予約されたら見回りが積み直すので、`skipped` で閉じてよい）
- その回が最新（`GET /api/episodes` で `draft` 以外のうち番号がいちばん大きい）。取り直しや整形のやり直しで
  古い回の出来事が来ても作らない
- `GET /api/episodes/<episodeId>/clips` が空（もう作ってあれば重ねない。取り直しで 2 回来ても 1 回だけ）
- 番組をまたいだ id（`show~id`）ではない（あとから作った番組は出来事を止めている）

## 手順

1. `VIDEO=$(ops/bin/setup-video.sh)`。以下 `cd $VIDEO` で `uv run clip …`（`./run.sh` でもよい）。
2. 通しで読む: `uv run clip lines <回> --start 0:00 --duration 4000 --pad 0`（長い回は 20 分ずつ）。
3. 区間を **5 本くらい**選ぶ（2026-12-20 あずまさん「おもろいところは 5 箇所ぐらい」。弱いものを数合わせで入れない）。60〜90 秒、単体で成立するもの（話の落ちがある・言い切っている・前提の説明が要らない）。
   前提（「何が届いたか」など）が欠けるなら、その発言から始める。各区間の理由を一行で書いておく。
4. 1 本ずつ:
   1. `uv run clip subs <回> --start <mm:ss> --end <mm:ss> --pad 0 > /tmp/clip/<回>/cN.turns.json` を読み、
      字幕の区切りを `/tmp/clip/<回>/cN.subs.json` に書く（SKILL.md の手順 3。1 枚 2 行まで・各行
      `budget_per_row` 以内・句点で切る・語の途中で折らない・**文字は変えない**。誤認識は `of` で申告）。
   2. 画像を決めて `/tmp/clip/<回>/cN.cards.json`（`[{"at": 秒, "word": "…", "image": "https://…"}]`、
      `at` はクリップの頭からの秒）。**話の理解を助ける絵だけ**（何が届いたか・比較・元ネタ）。製品・店・作品は
      写真を入れる。ロゴの繰り返し、字面どおりの絵、別物の機材、無関係な人物、子どもの写真は入れない。
      画像は公式サイトの `og:image` を優先して curl で取り、**Read で開いて目で見る**。描くときに取り直すので、
      URL は https で、そのまま取れるもの。Wikimedia（upload.wikimedia.org）はこのコンテナからだと 429 で
      断られることが多い（サムネイルの URL は 400）。取れなかったものは使わない。合うものが無ければ入れない
      （無理に埋めない）。
   3. 見出しを 2 行で決める（番組の概要文のユーモアの調子。固有名は入れる。各行 15 字くらいまで）。
   4. 下書きを作って確かめる:
      `uv run clip draft <回> --start … --end … --pad 0 --subs-file … --cards-file … --heading "1 行目/2 行目" --out /tmp/clip/<回>/cN.draft.json`
      `uv run clip render <回> --draft /tmp/clip/<回>/cN.draft.json --layouts portrait`
      できた動画から数枚（字幕の頭・画像が出ている所・最後）を `ffmpeg -ss` で切り出して見る。
      `subs` と `draft` は同じ `--start` / `--end` / `--pad` で呼ぶ（範囲がずれると「元の文字と合いません」で止まる）。
      幅に入らない行があれば `render` が出すので、区切りを直す。SKILL.md の手順 5 の見直し（頭と末尾が文の途中で切れていないか、1 枚に 2 人混ざっていないか、
      折り方、誤認識、画像の中身、重なり）を通し、だめなら原因の工程に戻る。
   5. 置く: 上の `draft` に `--publish --label "<一覧に出す短い名前>"` を足してもう一度。番号（c1…）は
      空いているものが自動で付く。
   6. CG の計画を 1 本につき 1 つ決める: その話の情景を**語っているセリフ**の頭（クリップの頭からの秒 `at`）、
      そのセリフ `line`、描く情景 `scene`（場所・人物・動作 1 つ・小物。「セリフの内容をより面白く伝える再現V」）、
      話の主 `color`（鉄塔さんの話は `red`、あずまさんの話は `green`）。字面どおりの絵ではなく、話が伝わる場面にする。
5. CG を頼む: `node ops/bin/events.mjs add clip.cg_needed --ep <回> --episode <episodeId> --no-wake --data '{"clips":[…]}'`
   で出来事を積み、**この実行のまま** [cg.md](cg.md) に進む（Mac に頼む。届かなければ見回りが拾い直す）。
   下書きは CG なしで先に見られる。CG が付くまで OK は付けない（CG なしで出さない）。
6. Discord の #編集 の回スレッドに 1 件で知らせる（[review.md](review.md) の手順 3 と同じ道具）:

   ```
   #<回> の切り抜きの下書きを <本数> 本置きました。CG のカットインを足したら、そのまま描いて予約します（OK は要りません。直したいところがあれば、いまのうちに管理画面で直せます）。
   ・<見出し 1 行> <https://caster.image.club/episodes/<回>/clips/c1>
   ```

7. この出来事（transcription.completed）は `done "下書き c1〜cN、CG は clip.cg_needed へ"` で閉じる。途中で止まったら、どこまで置いたかを書いて `failed`。

## 決まりごと（あずまさんの好み）

- 下書きの段階では投稿の予定は入れない。CG が付いたあと `ops/bin/clip-approve.mjs` が OK と一緒に入れる。
- CG のカットインは入れる（2026-12-20「CG あった方がいい」）。描くのは Mac の Blender なので、出来事 `clip.cg_needed` に分けて [cg.md](cg.md) で扱う。
  あずまさんが先に管理画面で OK を出した切り抜きには後から足さない。
- 文字起こしの誤字は動画の字幕だけ `of` で直す。目立つものは Discord の知らせに「辞書に回したい」と添える。
