# 削除候補を作って管理画面に置く道具

メインエージェントが `rx.done` を受けて使う（手順は `ops/handlers/candidates.md`）。

- `scribe.py` … ElevenLabs Scribe で単語の時刻つき文字起こしを取る（`ELEVENLABS_API_KEY`）
- `mkcand.py` … 選んだ候補から、候補ごとの前後の音声と発言の並びを作る（ffmpeg）
- `push.py` … 候補・音声・素材の在りか（source）・文字起こしを `/api/editing/:ep` に置く
