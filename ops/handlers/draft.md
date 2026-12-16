# roughcut.done → 新しい回の下書き（参考リンクの候補つき）

荒編集ができた時点で、Imagecaster に新しい回を下書きとして作り、参考リンクの候補を入れておく。
あずまさんの依頼（12/16）: 「編集が終わったタイミングで、参考リンクが入った状態で下書き保存されているようにしたい」。
概要文はまだ作らない。

`roughcut.done` は `scripts/roughcut/build.py make` が荒編集を置いたあとに積む（`data.file` に置いたアーカイブ）。

## 手順

1. 荒編集の上の文字起こしを作る:
   `cd scripts/roughcut && python3 edited_transcript.py <回> --put > /tmp/draft/<回>.txt`
   収録の文字起こし（ElevenLabs Scribe）から、荒編集で切った区間（`files/cuts.json`）の発言を落としたもの。
   管理 API の `files/edited_transcript.json` にも置かれる。時刻は荒編集の上での目安。
2. 回が無ければ下書きを作る。`GET /api/episodes/<回>` が 404 なら
   `POST /api/episodes` に `{"title": "#<回>", "slug": "<回>", "publishAt": null}`。
   既にあれば **作り直さない・題名などを書き換えない**（あずまさんが先に作っていることがある）。
3. 通しで読み、参考リンクに載せる価値があるもの（作品、製品、サービス、店・場所、人、記事・動画、
   一般には知られていない用語）を拾う。一般名詞や、説明の要らない有名な言葉は拾わない。
   過去の回の参考リンク（`GET /api/episodes/<前の回>` の `referenceLinks`）の粒度に合わせる。
4. 1 件ずつ Web で確かめて URL を決める。公式のページ、無ければ Wikipedia、話題に出た記事そのもの、の順。
   確かめられなかったものは URL を付けない（候補に出さない）。文字起こしの綴りが怪しいものは正しい綴りに直す。
5. 用語集として置く（管理画面の「参考リンクの候補」に出る。足すか見送るかは人が決める）:
   `PUT /api/episodes/<回>/glossary` に
   `{"terms": [{"term", "kind", "note": "何か・どこで話に出たか（[mm:ss]）", "asWritten", "notable": true, "url", "evidence": "確かめたページ"}]}`。
   既に用語集があれば `GET` して、同じ語・同じ URL を重ねずに足してから置く（消さない）。
6. Discord の回スレッドに一言: 「#<回> の下書きを Imagecaster に作り、参考リンクの候補を N 件入れました: https://caster.image.club/episodes/<回>」。
   回が既にあって作らなかったときは「候補を N 件足しました」。
7. `done "下書き＋候補 N 件"` で閉じる。

完成版の音声を上げて文字起こしが済むと、文字起こし側の通読が用語集を置き直すことがある。
その前に「足す」を押したリンクは回の参考リンクとして残る。
