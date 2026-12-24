# RX の「Image Cast」を画面なしで通す（試作）

`chain.py` は、収録 WAV を iZotope RX の Module Chain「Image Cast」（無印）と同じ 6 段に通し、
`_de.mp3`（48kHz・モノラル・256kbps）を書き出す。RX の画面を使わないので、Mac の画面がロックされていても動く。
**いまの運用（`ops/handlers/rx.md`）はまだこれを使っていない。** 聴き比べで良いと決まってから切り替える。

| 段 | 何で動かすか |
|---|---|
| De-clip・Mouth De-click・Voice De-noise | 本物の RX 9 のプラグイン（VST3）を pedalboard で動かす |
| EQ | 自作。元の WAV と `_de.mp3` の差から測ったフィルタ |
| Leveler | 自作。過去回の元の WAV と `_de.mp3` の組から学ばせた小さなネット（`leveler.npz`） |
| Loudness Control | 自作。-19 LUFS にそろえ、-2 dB のリミッターをかける |

設定値は Pasokon-M4 の `~/Documents/iZotope/RX 9 Audio Editor/Presets/Module Chain/Image Cast.xml`
（中身は JSON、各段は Base64）から読んだもの。RX 側の設定を変えたら、`chain.py` の値も直し、
Leveler は `train.py` で学ばせ直す。

```bash
pip install -r requirements.txt        # ほかに ffmpeg
python chain.py 0297_azuma.wav 0297_azuma_de.mp3
```

- RX 9 のプラグインがあるのは Pasokon-M4 だけ。40 分の WAV で約 100 秒、メモリは最大 9 GB ほど使うので、1 本ずつ流す。
- 出力がすでにあれば上書きせずに止まる。
- `--no-rx` を付けると、RX の無い環境で自作の 3 段だけを確かめられる。
