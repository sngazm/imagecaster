# rx.done → 削除候補

RX 後の `_de.mp3` を文字起こしし、粗編集で切る候補を選んで管理画面（`/editing/<回>`）に置き、
Discord の回スレッドにリンクを貼る。選ぶのは人（あずまさん・鉄塔さん）。

## 手順

1. 収録フォルダ（出来事の `data.dir`、無ければ最新の収録日フォルダ）から `0xxx_{azuma,tettou771}_de.mp3` を取る
   （`scripts/roughcut/nextcloud.py` の `download`）。録音が分かれた回はパートごと。
2. 話者ごとに ElevenLabs Scribe で単語の時刻つき文字起こしを取る:
   `python3 scripts/candidates/scribe.py <mp3> /tmp/cand/<回>/stt_<part>_<azuma|tettou>.json "{'diarize': False}"`
3. 2 人分を時刻順に並べた台本（`[mm:ss.s-ss.s] あ: …` / `て: …`）を作って通しで読み、候補を選ぶ。
   選び方（#286〜#295 の編集から測った傾向）:
   - 切るのは **文以上のまとまり**。フィラー単体や短い言いよどみは選ばない（粗編集の間詰めが受け持つ）。
   - よく切られるもの: 収録の段取り、調べ物・思い出す間、言い直しの前半、本筋から外れて戻ってこない脱線、聞き取れない雑談。
   - 2 秒未満は選ばない。迷うものは `rec: "maybe"`。
   - `[{"id", "reason", "rec": "cut|maybe", "s", "e", "part"?}]`（s/e はそのファイルの頭からの秒）を
     `/tmp/cand/<回>/cands.json` に書く。
4. `parts.json`（`[{"azuma": mp3, "tettou": mp3, "stt": {"azuma": json, "tettou": json}}]`）を書き、
   `python3 scripts/candidates/mkcand.py <回> parts.json cands.json /tmp/cand/<回>/out`
5. `python3 scripts/candidates/push.py <回> /tmp/cand/<回>/out --parts parts.json --dir <Nextcloud の収録フォルダ>`
   （source と文字起こしも一緒に置く。粗編集を作るときに要る）
6. Discord の回スレッドに「#<回> の削除候補を N 件出しました。https://caster.image.club/editing/<回> で選んで送信してください」。
7. `done "候補 N 件"` で閉じる。
