/**
 * 切り抜きの左上の見出し（白い帯に 2 行まで、下にティールの線）と、右端の回番号のタブ
 * （白地に「Image Cast」小・「#番号」大）を、動画と同じ置き方で描く。
 *
 * 式は生成側（imagecaster-video の render.py の _build_chrome）と揃えてある。片方だけ
 * 変えないこと。字幕と違って 1 字ずつは置かない（帯の幅が数 px 違っても見た目は変わらない）。
 */
import type { ClipLayout, ClipMetrics } from "./clipGlyphs";
import { SUBTITLE_FONT_FAMILY, rgb } from "./clipGlyphs";

const font = (size: number, weight: number) => `${weight} ${size}px "${SUBTITLE_FONT_FAMILY}"`;

export function drawHeading(
  ctx: CanvasRenderingContext2D,
  metrics: ClipMetrics,
  layout: ClipLayout,
  heading: string[],
  number: string
): void {
  const rows = heading.filter((r) => r.trim()).slice(0, 2);
  const fs = layout.head_size;
  const lh = Math.floor(fs * 1.3);
  const padX = Math.floor(fs * 0.6);
  const padY = Math.floor(fs * 0.3);
  const y0 = layout.head_y;
  const bandH = lh * 2 + 2 * padY;
  const c = metrics.head;

  ctx.save();
  ctx.font = font(fs, 900);
  const bandW = rows.length
    ? Math.floor(Math.max(...rows.map((r) => ctx.measureText(r).width))) + 2 * padX + 24
    : 0;
  const tabH = bandH;
  const tabY = layout.head_tab_below && rows.length ? y0 + bandH + 16 : y0;
  const num = number ? `#${number}` : "";
  const numFont = font(Math.floor(tabH * 0.48), 900);
  const subFont = font(Math.floor(tabH * 0.2), 800);
  ctx.font = numFont;
  const numW = ctx.measureText(num).width;
  ctx.font = subFont;
  const subW = ctx.measureText("Image Cast").width;
  const tabW = Math.floor(Math.max(numW, subW)) + Math.floor(tabH * 0.9);
  const tabX = layout.width - tabW;
  const skew = Math.floor(tabH * 0.3);

  // 影（動画ではぼかした黒を少しずらして敷いている）
  ctx.shadowColor = "rgba(0,0,0,0.3)";
  ctx.shadowBlur = Math.max(1, Math.floor(fs / 6)) * 2;
  ctx.shadowOffsetX = 8;
  ctx.shadowOffsetY = 10;
  ctx.fillStyle = rgb(c.bg);
  if (rows.length) ctx.fillRect(0, y0, bandW, bandH);
  if (num) {
    ctx.beginPath();
    ctx.moveTo(tabX - skew, tabY);
    ctx.lineTo(layout.width, tabY);
    ctx.lineTo(layout.width, tabY + tabH);
    ctx.lineTo(tabX, tabY + tabH);
    ctx.closePath();
    ctx.fill();
  }
  ctx.shadowColor = "transparent";

  if (rows.length) {
    const line = Math.floor((12 * fs) / 60);
    ctx.fillStyle = rgb(c.line);
    ctx.fillRect(0, y0 + bandH - line, bandW, line);
    ctx.font = font(fs, 900);
    ctx.fillStyle = rgb(c.ink);
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    const top = y0 + padY + (rows.length === 1 ? Math.floor(lh / 2) : 0);
    rows.forEach((row, i) => {
      ctx.fillText(row, padX + Math.floor((20 * fs) / 60), top + lh * i + Math.floor(lh / 2) - Math.floor((4 * fs) / 60));
    });
  }
  if (num) {
    const cx = tabX + tabW / 2 - skew * 0.1;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = subFont;
    ctx.fillStyle = rgb(c.sub);
    ctx.fillText("Image Cast", cx, tabY + tabH * 0.25);
    ctx.font = numFont;
    ctx.fillStyle = rgb(c.ink);
    ctx.fillText(num, cx, tabY + tabH * 0.66);
  }
  ctx.restore();
}
