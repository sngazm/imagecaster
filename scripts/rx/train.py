"""Leveler の代わり（leveler.npz）を、RX で書き出した _de.mp3 を手本に学ばせる。

    python train.py collect 作業フォルダ 0296_azuma.wav 0296_azuma_de.mp3 [WAV MP3 ...]
    python train.py fit 作業フォルダ --hold 0297 --steps 2400

collect は元の WAV に EQ を通したものと手本の音量を 10 ms ごとに比べ、音量の動きを取り出す。
fit は --hold で始まる名前を学習に使わず、手本との差（dB）を測るのに使う。torch が要る。
"""

import argparse
import subprocess
from pathlib import Path

import numpy as np

import chain


def read(path):
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", str(path), "-f", "f32le", "-ar", str(chain.RATE), "-ac", "1", "-"],
        capture_output=True, check=True,
    ).stdout
    return np.frombuffer(raw, np.float32)


def collect(work, files):
    work.mkdir(parents=True, exist_ok=True)
    for wav, mp3 in zip(files[::2], files[1::2], strict=True):
        x = read(wav)
        y = np.pad(read(mp3), (1, 0))[: len(x)]  # RX の書き出しは 1 サンプル早い
        x = x[: len(y)]
        parts = []
        for i in range(0, len(x), chain.RATE * 600):  # メモリを食わないよう 10 分ずつ
            if len(x) - i < chain.RATE * 5:
                break
            s = slice(i, i + chain.RATE * 600)
            bands, peak = chain.frame_levels(chain.equalize(x[s]))
            parts.append((bands, chain.frame_levels(y[s])[0], peak))
        bands, target, peak = (np.concatenate(p, axis=-1) for p in zip(*parts))
        np.savez(work / f"{Path(wav).stem}.npz", bands=bands, target=target, peak=peak)
        print(Path(wav).stem, len(peak) / 6000, "分", flush=True)


def fit(work, hold, steps):
    import torch
    from torch import nn

    torch.manual_seed(0)
    rng = np.random.default_rng(0)

    def load(path):
        d = np.load(path)
        a, b = (chain.db((10 ** (d[k] / 10)).sum(0)) for k in ("bands", "target"))
        ref = chain.speech_level(a)
        # 静かな所は Voice De-noise が下げているので、発話の所だけを手本にする
        w = 1 / (1 + np.exp(-(a - max(ref - 26, np.percentile(a, 10) + 22)) / 2.5))
        gain = np.where(w > 0.02, b - a, 0)
        gain = gain - (gain * w).sum() / w.sum()  # 全体の音量は Loudness Control で合わせる
        x = chain.leveler_features(d["bands"], d["peak"])
        return tuple(torch.tensor(v.astype(np.float32)) for v in (x, gain, w))

    class Net(nn.Module):
        def __init__(self, c=32):
            super().__init__()
            self.i = nn.Conv1d(16, c, 5, padding=2)
            self.l = nn.ModuleList(nn.Conv1d(c, c, 3, padding=2**i, dilation=2**i) for i in range(10))
            self.o = nn.Conv1d(c, 1, 1)

        def forward(self, x):
            h = self.i(x)
            for layer in self.l:
                h = h + nn.functional.leaky_relu(layer(h), 0.1)
            return self.o(h)[:, 0]

    paths = sorted(work.glob("*.npz"))
    data = [load(p) for p in paths if not (hold and p.stem.startswith(hold))]
    test = {p.stem: load(p) for p in paths if hold and p.stem.startswith(hold)}
    share = np.array([d[0].shape[1] for d in data], float)
    net = Net()
    opt = torch.optim.AdamW(net.parameters(), 3e-3, weight_decay=1e-3)
    schedule = torch.optim.lr_scheduler.OneCycleLR(opt, 6e-3, steps)
    size = 3000
    for step in range(1, steps + 1):
        batch = []
        for k in rng.choice(len(data), 12, p=share / share.sum()):
            x, gain, w = data[k]
            i = rng.integers(0, x.shape[1] - size)
            w = w[i : i + size].clone()
            w[:300] = w[-300:] = 0
            batch.append((x[:, i : i + size] + rng.normal() * 0.07, gain[i : i + size], w))
        x, gain, w = (torch.stack(v).float() for v in zip(*batch))
        loss = (nn.functional.smooth_l1_loss(net(x), gain, reduction="none") * w).sum() / w.sum()
        opt.zero_grad()
        loss.backward()
        nn.utils.clip_grad_norm_(net.parameters(), 1.0)
        opt.step()
        schedule.step()
        if step % 300 == 0 or step == steps:
            print(step, f"loss {loss.item():.3f}", flush=True)
    with torch.no_grad():
        for name, (x, gain, w) in test.items():
            e = gain - net(x[None])[0]
            e = e - (e * w).sum() / w.sum()
            print(f"{name}: 手本との差 {((e**2 * w).sum() / w.sum()) ** 0.5:.2f} dB"
                  f"（何もしないと {((gain**2 * w).sum() / w.sum()) ** 0.5:.2f} dB）")
    np.savez(Path(__file__).with_name("leveler.npz"), **{k: v.numpy() for k, v in net.state_dict().items()})


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("collect")
    c.add_argument("work", type=Path)
    c.add_argument("files", nargs="+")
    f = sub.add_parser("fit")
    f.add_argument("work", type=Path)
    f.add_argument("--hold", default="")
    f.add_argument("--steps", type=int, default=2400)
    args = ap.parse_args()
    if args.cmd == "collect":
        collect(args.work, args.files)
    else:
        fit(args.work, args.hold, args.steps)
