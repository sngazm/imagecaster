"""RX の Module Chain「Image Cast」（無印）を、RX の画面を開かずに通す。

順番は RX と同じ:
    De-clip → EQ → Leveler → Loudness Control → Mouth De-click → Voice De-noise

De-clip・Mouth De-click・Voice De-noise は本物の RX 9 のプラグイン（VST3）を使う。
EQ・Leveler・Loudness Control はプラグインが無いので、RX の設定値と、RX で書き出した
_de.mp3 を手本にして作った代わりを使う（作り方は README.md）。

使い方:
    python chain.py 入力.wav 出力_de.mp3 [--no-rx]

--no-rx は RX の 3 段を飛ばす（RX の無い環境で代わりの 3 段だけを確かめるとき）。
出力がすでにあれば上書きせずに止まる。入力は読むだけ。
"""

import argparse
import subprocess
import sys
from pathlib import Path

import numpy as np
import pyloudnorm
import soundfile as sf
from scipy.ndimage import gaussian_filter1d
from scipy.signal import butter, lfilter, resample_poly, sosfiltfilt

RATE = 48000
HOP = 480  # 10 ms
BANDS = [(80, 300), (300, 1000), (1000, 3000), (3000, 5500), (5500, 10000), (10000, 16000)]
VST3 = Path("/Library/Audio/Plug-Ins/VST3")
TARGET_LUFS = -19.0  # Loudness Control の Loudness
CEILING_DB = -2.0  # Loudness Control の Margin

# Image Cast.xml から読んだ値
RX_STAGES = {
    "RX 9 De-clip.vst3": {
        "clipping_threshold": -1.03,
        "makeup_gain": -6.0,
        "quality": "Medium",
        "post_limiter": True,
        "enable_asymmetric": False,
    },
    "RX 9 Mouth De-click.vst3": {
        "sensitivity": 4.0,
        "frequency_skew": 0.0,
        "output_clicks_only": False,
    },
    "RX 9 Voice De-noise.vst3": {
        "master_threshold": -2.0,
        "reduction": 12.0,
        "adaptive_mode": True,
        "optimize_for": "Dialogue",
        "filter_type": "Gentle",
    },
}


def db(power):
    return 10 * np.log10(power + 1e-12)


def rx(name, audio):
    from pedalboard import load_plugin

    plugin = load_plugin(str(VST3 / name))
    for key, value in RX_STAGES[name].items():
        setattr(plugin, key, value)
    return plugin(audio.astype(np.float32), RATE, reset=True)


def biquad(kind, freq, gain, q):
    a = 10 ** (gain / 40)
    w = 2 * np.pi * freq / RATE
    alpha, c = np.sin(w) / 2 / q, np.cos(w)
    if kind == "bell":
        return [1 + alpha * a, -2 * c, 1 - alpha * a], [1 + alpha / a, -2 * c, 1 - alpha / a]
    s = 2 * np.sqrt(a) * alpha
    return (
        [a * ((a + 1) - (a - 1) * c + s), 2 * a * ((a - 1) - (a + 1) * c), a * ((a + 1) - (a - 1) * c - s)],
        [(a + 1) + (a - 1) * c + s, -2 * ((a - 1) + (a + 1) * c), (a + 1) + (a - 1) * c - s],
    )


def equalize(audio):
    """RX の Band 2（82 Hz -5.25 dB）は、実測では中心で -5.25 dB・底で約 -12 dB の低域シェルフ。"""
    for band in (("shelf", 77.6, -11.76, 0.676), ("bell", 4912.5, 6.75, 1.414)):
        audio = lfilter(*biquad(*band), audio)
    return audio.astype(np.float32)


def frame_levels(audio):
    """10 ms ごと（窓 20 ms）の帯域別の音量と、ピーク。"""
    n = len(audio) // HOP
    start = np.clip(np.arange(n) * HOP - HOP, 0, len(audio))
    end = np.clip(np.arange(n) * HOP + HOP, 0, len(audio))
    levels = []
    for lo, hi in BANDS:
        band = sosfiltfilt(butter(3, [lo, hi], "band", fs=RATE, output="sos"), audio)
        total = np.r_[0, np.cumsum(band**2)]
        levels.append(db((total[end] - total[start]) / (end - start)))
    peak = 20 * np.log10(np.abs(audio[: n * HOP]).reshape(n, HOP).max(1) + 1e-7)
    return np.array(levels), peak


def speech_level(level):
    power = 10 ** (level / 10)
    on = level > -60
    if not on.any():
        return None
    on = level > db(power[on].mean()) - 10
    return db(power[on].mean())


def leveler_features(bands, peak):
    """ネットへの入力。発話の平均音量からの差で表すので、録音の大きさには左右されない。無音なら None。"""
    level = db((10 ** (bands / 10)).sum(0))
    ref = speech_level(level)
    if ref is None:
        return None
    power = 10 ** ((level - ref) / 10)
    rows = [bands - ref, level[None] - ref, peak[None] - ref - 10]
    for gate in (-30, -14):
        on = (level > ref + gate).astype(float)
        for sigma in (20, 60, 150, 400):
            count = gaussian_filter1d(on, sigma, truncate=3)
            mean = gaussian_filter1d(power * on, sigma, truncate=3)
            rows.append((10 * np.log10((mean + 1e-3 * 10**-0.5) / (count + 1e-3)))[None] - 5)
    return np.clip((np.vstack(rows) + 20) / 15, -4, 3).astype(np.float32)


def leveler_gain(audio, weights):
    """Leveler の音量の動き（dB、10 ms ごと）。手本から学んだ小さな畳み込みネットで出す。"""
    bands, peak = frame_levels(audio)
    x = leveler_features(bands, peak)
    if x is None:
        return np.zeros(len(peak))

    def conv(x, name, dilation=1):
        w, b = weights[f"{name}.weight"], weights[f"{name}.bias"]
        k = w.shape[2]
        pad = dilation * (k // 2)
        padded = np.pad(x, ((0, 0), (pad, pad)))
        out = sum(w[:, :, i] @ padded[:, i * dilation : i * dilation + x.shape[1]] for i in range(k))
        return out + b[:, None]

    h = conv(x, "i")
    for i in range(10):
        y = conv(h, f"l.{i}", 2**i)
        h = h + np.where(y > 0, y, 0.1 * y)
    return conv(h, "o")[0]


def limit(audio):
    """先読み 5 ms のリミッター。4 倍に上げて、サンプルの間のピークも見る。"""
    from scipy.ndimage import maximum_filter1d, uniform_filter1d

    ceiling = 10 ** (CEILING_DB / 20)
    block = RATE * 60
    peak = np.empty(len(audio), np.float32)
    for i in range(0, len(audio), block):
        a, b = max(0, i - 256), min(len(audio), i + block + 256)
        up = np.abs(resample_poly(audio[a:b], 4, 1))
        up = up[: (b - a) * 4].reshape(-1, 4).max(1)
        end = min(i + block, len(audio))
        peak[i:end] = up[i - a : end - a]
    reduction = np.maximum(peak / ceiling, 1.0)
    look = 2 * int(RATE * 0.005) + 1
    held = maximum_filter1d(reduction, look)
    return (audio / uniform_filter1d(held, look)).astype(np.float32)


def loudness(audio):
    return pyloudnorm.Meter(RATE).integrated_loudness(audio.astype(np.float64))


def loudness_control(audio):
    gain = 0.0
    out = audio
    for _ in range(3):  # リミッターで下がるぶんを取り戻す
        now = loudness(out)
        if not np.isfinite(now) or abs(TARGET_LUFS - now) < 0.1:
            break
        gain += TARGET_LUFS - now
        out = limit(audio * 10 ** (gain / 20))
    return out


def process(audio, use_rx=True):
    if use_rx:
        audio = rx("RX 9 De-clip.vst3", audio)
    audio = equalize(audio)
    with np.load(Path(__file__).with_name("leveler.npz"), allow_pickle=False) as f:
        weights = {k: f[k] for k in f.files}
    gain = leveler_gain(audio, weights)
    at = np.arange(len(audio))
    audio = audio * (10 ** (np.interp(at, np.arange(len(gain)) * HOP, gain) / 20)).astype(np.float32)
    audio = loudness_control(audio)
    if use_rx:
        audio = rx("RX 9 Mouth De-click.vst3", audio)
        audio = rx("RX 9 Voice De-noise.vst3", audio)
    return audio


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("input", type=Path)
    ap.add_argument("output", type=Path)
    ap.add_argument("--no-rx", action="store_true")
    args = ap.parse_args()
    if args.output.exists():
        sys.exit(f"もうあります（上書きしません）: {args.output}")
    audio, rate = sf.read(args.input, dtype="float32")
    if rate != RATE or audio.ndim != 1:
        sys.exit(f"48kHz・モノラルの WAV だけを受け付けます: {args.input}（{rate} Hz）")
    out = process(audio, use_rx=not args.no_rx)
    if len(out) != len(audio) or not np.isfinite(out).all():
        sys.exit("処理後の長さか中身がおかしいので、書き出しません")
    part = args.output.with_name(f".{args.output.name}.part")
    subprocess.run(
        ["ffmpeg", "-v", "error", "-y", "-f", "f32le", "-ar", str(RATE), "-ac", "1", "-i", "-",
         "-c:a", "libmp3lame", "-b:a", "256k", "-f", "mp3", str(part)],
        input=out.astype("<f4").tobytes(), check=True,
    )
    part.rename(args.output)
    peak = 20 * np.log10(np.abs(out).max() + 1e-9)
    print(f"{args.output.name}: {len(out) / RATE:.1f} 秒 {loudness(out):.1f} LUFS ピーク {peak:.1f} dB")


if __name__ == "__main__":
    main()
