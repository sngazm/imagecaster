# review.ready → 見直しの材料を Discord に流す

完成版の音声を保存すると、文字起こしのマシン（WSL）が文字起こしのあとに通して読み、
次の 3 つを Imagecaster に置く。最後に確認カードを置いた時点で Worker がこの出来事を積む。

- **参考リンクの候補**: 用語集（`GET /api/episodes/<id>/glossary`）のうち `notable` で `url` があるもの
- **文字起こしの修正の候補（確認カード）**: 機械が決められなかった行（`GET /api/episodes/<id>/review-cards` の `cards`）
- **辞書に入れたい置換規則**: `GET /api/settings` の `proposals` のうち `episodeId` がこの回のもの

あずまさんの依頼（12/18）: 「保存時の参考リンクの提案や文字起こしの修正サジェストも Discord に来てほしい」。
選ぶ・直すのは管理画面。Discord は知らせと入口だけにする。

## 手順

1. 上の 3 つを取る。参考リンクの候補からは、回の `referenceLinks` に既にある URL と、
   設定の `dismissedLinkProposals`（見送ったもの）を除く。
2. 3 つとも 0 件なら投稿しない。`done "見直すものなし"` で閉じる。
3. Discord の #編集 の回スレッド（「#<回>」）に 1 件で流す。題名などは書き換えない。
   `node scripts/discord.mjs post "本文" --episode <回> --channel 1582541253034250391`
   （main に `scripts/discord.mjs` が無ければ、[rx.md](rx.md) の手順 5 のとおり取ってくる）。
   本文の形（無いものの段は省く。それぞれ多ければ先頭 5 件と「ほか N 件」。URL は `<>` で囲みカードにしない）:

   ```
   #<回> の文字起こしの見直しが届きました。
   参考リンクの候補 N 件（足すか見送るかは回のページで）: <https://caster.image.club/episodes/<id>>
   ・Claude Duet <https://claude.com/...>
   文字起こしの確認 N 件（音声を聞いて決める）: <https://caster.image.club/episodes/<id>/review>
   ・[12:34] 「わー、コードだな。」→「わー、高度だな。」？
   辞書に入れたい置換 N 件（設定で承認）: <https://caster.image.club/settings>
   ・短期 → 短気（3 回）
   ```

   確認カードの時刻は `start` を mm:ss に、候補は `candidates` の先頭。
4. `done "リンク N・確認 N・置換 N を Discord に"` で閉じる。

取り直し（文字起こしのやり直し）でも同じ出来事が来る。前回と同じ内容でも、届いたこと自体を知らせてよい。
