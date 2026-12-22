/**
 * 切り抜きの字幕を、動画と同じ座標に置く。
 *
 * 行をまるごと fillText に渡してはいけない。ブラウザは約物の連続を勝手に詰め、
 * 行の幅を整数に丸め、その挙動がブラウザごとに違う。動画を描く Pillow とも合わない
 * （「（笑）。、。」「」で 170px ずれる）。だから字の位置をエンジンに決めさせない。
 * フォントの送り幅表から x を出し、1 字ずつそこへ置く。
 *
 * 式は生成側（imagecaster-video の glyphs.py と render.py の _subtitle）と揃えてある。
 * 片方だけ変えないこと。変えたら向こうの scripts/glyph-parity.py で差分を見る。
 * 数値は向こうの `clip metrics` が書き出した clip-metrics.json から読む。書き写さない。
 */

export interface ClipLayout {
  width: number;
  height: number;
  char_size: number;
  char_bottom: number;
  char_cx_left: number;
  char_cx_right: number;
  card_cx: number;
  card_cy: number;
  card_w: number;
  card_h: number;
  card_radius: number;
  card_pad: number;
  /** 0 でなければカードの上端をここに揃える */
  card_top: number;
  /** 画像をこの倍率までは拡大する */
  card_upscale: number;
  /** 左上の見出しと右端の回番号のタブ */
  head_y: number;
  head_size: number;
  head_tab_below: boolean;
  /** CG のカットイン（白い縁の内側の位置と大きさ） */
  cg_x: number;
  cg_y: number;
  cg_w: number;
  cg_h: number;
  /** CG が出ている間、字幕を下げる量 */
  cg_sub_shift: number;
  sub_center_y: number;
  sub_bottom: number;
  sub_bottom_min: number;
  /** 0 でなければ、字幕の上端をカードの下端＋これに置く（下端は sub_bottom_min〜sub_bottom） */
  sub_card_gap: number;
  sub_max_w: number;
  sub_size: number;
  sub_line_gap: number;
  /** 話者色のフチ */
  sub_stroke: number;
  /** その外側の白い細線 */
  sub_outline: number;
  /** 字幕の箱の余白 */
  sub_pad: number;
}

export interface ClipMetrics {
  units: number;
  ascent: number;
  maxEm: number;
  /** 漢字・英数字と、かなの大きさ（sub_size に対する千分率） */
  scale: number;
  smallScale: number;
  /** かなとして小さく置く字。コードポイントの範囲 [lo, hi] */
  small: [number, number][];
  /** 漢字 1 字分の送り幅（大きさの差と字間を含む）と、それで送る字の範囲 */
  fullWidth: number;
  full: [number, number][];
  /** それ以外の字。コードポイント → 送り幅 */
  other: Record<string, number>;
  /** 詰めるときに字を左右へずらす量。コードポイント → 量 */
  shift: Record<string, number>;
  text: number[];
  speakers: Record<string, number[]>;
  unknownSpeaker: number[];
  /** 背景の上端と下端の色 */
  background: number[][];
  card: { bg: number[]; edge: number[] };
  /** 見出しとタブの色 */
  head: { bg: number[]; ink: number[]; sub: number[]; line: number[] };
  /** 出入りの秒数 */
  timing: {
    subHold: number;
    cardIn: number;
    cardHold: number;
    cardOut: number;
    /** 末尾の暗転 */
    fade: number;
    /** 冒頭の暗転。0 ならいきなり始める（2026-12 決定） */
    fadeIn?: number;
    /** 本編のあとに出す、サムネイルとエピソード名のカードの長さ */
    endCard: number;
    /** CG の出入り。動画が終わったら最後のコマで cgTail 秒止めてから消す */
    cgIn: number;
    cgOut: number;
    cgTail: number;
  };
  layouts: Record<string, ClipLayout>;
}

export type Rgb = readonly number[];

const ATTACHES = /^[\p{Mn}\p{Me}\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}]$/u;

/**
 * 画面の上で 1 字として置く単位に分ける。結合文字と異体字セレクタは前の字に付ける。
 *
 * Intl.Segmenter に任せない。絵文字の連結など、生成側で再現しきれない規則まで
 * 入ってきて、分け方が食い違う。
 */
export function graphemes(text: string): string[] {
  const out: string[] = [];
  for (const ch of text) {
    if (out.length && ATTACHES.test(ch)) out[out.length - 1] += ch;
    else out.push(ch);
  }
  return out;
}

export class GlyphTable {
  private readonly other: Map<number, number>;

  constructor(readonly metrics: ClipMetrics) {
    this.other = new Map(Object.entries(metrics.other).map(([cp, w]) => [Number(cp), w]));
  }

  /** フォントにある字の送り幅。無ければ undefined */
  private lookup(g: string): number | undefined {
    const cp = g.codePointAt(0)!;
    const w = this.other.get(cp);
    if (w !== undefined) return w;
    const full = this.metrics.full;
    let lo = 0;
    let hi = full.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (cp < full[mid][0]) hi = mid - 1;
      else if (cp > full[mid][1]) lo = mid + 1;
      else return this.metrics.fullWidth;
    }
    return undefined;
  }

  /** 1 字の送り幅。表に無い字は漢字 1 字分として置く */
  advance(g: string): number {
    return this.lookup(g) ?? this.metrics.fullWidth;
  }

  /** その字を sub_size の何千分のいくつで描くか */
  scale(g: string): number {
    const cp = g.codePointAt(0)!;
    const m = this.metrics;
    return m.small.some(([lo, hi]) => lo <= cp && cp <= hi) ? m.smallScale : m.scale;
  }

  /** フォントに無い字。環境によって別のフォントで描かれ、見た目が揃わない */
  missing(text: string): string[] {
    return graphemes(text).filter((g) => this.lookup(g) === undefined);
  }

  /** 行の幅（em）。レイアウトに依らない */
  rowEm(row: string): number {
    let sum = 0;
    for (const g of graphemes(row)) sum += this.advance(g);
    return sum / this.metrics.units;
  }

  overflows(row: string): boolean {
    return this.rowEm(row) > this.metrics.maxEm;
  }

  /** 幅 width の中央に寄せたときの、各字と x */
  place(row: string, size: number, width: number): [string, number][] {
    const gs = graphemes(row);
    const units = this.metrics.units;
    let sum = 0;
    for (const g of gs) sum += this.advance(g);
    let x = (width - (sum * size) / units) / 2;
    const out: [string, number][] = [];
    for (const g of gs) {
      const shift = this.metrics.shift[g.codePointAt(0)!] ?? 0;
      out.push([g, x + (shift * size) / units]);
      x += (this.advance(g) * size) / units;
    }
    return out;
  }
}

/** これから読む字の色。フチの色に字の色を 175/255 だけ混ぜた、不透明な色 */
export function dimColor(edge: Rgb, text: Rgb): number[] {
  return edge.map((e, i) => pyRound(e + ((text[i] - e) * 175) / 255));
}

/** Python の round()（偶数丸め）。色や座標の丸めを向こうと 1 も違えないため */
export function pyRound(v: number): number {
  const f = Math.floor(v);
  const d = v - f;
  if (d < 0.5) return f;
  if (d > 0.5) return f + 1;
  return f % 2 === 0 ? f : f + 1;
}

export const rgb = (c: Rgb) => `rgb(${c[0]},${c[1]},${c[2]})`;

/**
 * 動画の書体は じゅん501。サイトから配るのは別の契約になるので、見ている端末に入っていれば
 * それを使い（ClipStage の @font-face の local()）、無ければ Noto Sans JP で見せる。
 * 字の位置は送り幅表で決めるので、どちらで見ても同じ。
 */
export const BRAND_FONT_FAMILY = "Image Cast Jun501";
export const SUBTITLE_FONT_FAMILY = `"${BRAND_FONT_FAMILY}", "Noto Sans JP"`;

export function subtitleFont(size: number, weight: number): string {
  return `${weight} ${size}px ${SUBTITLE_FONT_FAMILY}`;
}

/** 字幕 1 枚が占める箱。生成側が 1 枚の画像として作って貼るのと同じ形 */
export function subtitleBox(layout: ClipLayout, rowCount: number) {
  const rowH = layout.sub_size + layout.sub_line_gap;
  const pad = layout.sub_pad;
  const width = layout.sub_max_w + pad * 2;
  const height = rowH * rowCount + pad * 2;
  return { rowH, pad, width, height, left: Math.floor((layout.width - width) / 2) };
}

/**
 * 箱の上端。ふだんは画面の真ん中、画像カードが出ている間（shift = 1）は下へ避ける。
 * cardBottom はそのカードの下端（card_top のあるレイアウトだけ使う）。CG が出ている間は
 * 決まった量（cg_sub_shift × cg）だけ下げる
 */
export function subtitleTop(
  layout: ClipLayout,
  rowCount: number,
  shift: number,
  cardBottom: number | null = null,
  cg = 0
): number {
  const { height } = subtitleBox(layout, rowCount);
  const middle = layout.sub_center_y - Math.floor(height / 2);
  let bottom = layout.sub_bottom;
  if (layout.sub_card_gap && cardBottom !== null) {
    const want = cardBottom + layout.sub_card_gap + height;
    bottom = Math.min(layout.sub_bottom, Math.max(layout.sub_bottom_min, want));
  }
  const lowered = bottom - height;
  let top = pyRound(middle + (lowered - middle) * shift);
  if (cg > 0) top = pyRound(top + layout.cg_sub_shift * cg);
  return top;
}

export interface DrawSubtitleOptions {
  rows: string[];
  layout: ClipLayout;
  /** フチの色（話者の色） */
  edge: Rgb;
  /** 読み終えた文字数。rows を連ねた文字列の、コードポイントでの数 */
  spoken: number;
  /** 0 = 真ん中、1 = 画像カードを避けて下 */
  shift?: number;
  /** 出ている（直前まで出ていた）カードの下端 */
  cardBottom?: number | null;
  /** CG の出ている度合い（0〜1） */
  cg?: number;
}

/**
 * 字幕 1 枚を、レイアウトの原寸の座標で描く。縮めて見せるときは呼ぶ側が
 * ctx.scale を掛けておく。
 */
export function drawSubtitle(
  ctx: CanvasRenderingContext2D,
  table: GlyphTable,
  { rows, layout, edge, spoken, shift = 0, cardBottom = null, cg = 0 }: DrawSubtitleOptions,
): void {
  const m = table.metrics;
  const box = subtitleBox(layout, rows.length);
  const top = subtitleTop(layout, rows.length, shift, cardBottom, cg);
  const size = layout.sub_size;

  ctx.save();
  ctx.textBaseline = "alphabetic";
  ctx.textAlign = "left";
  ctx.fontKerning = "none";
  ctx.lineJoin = "round";

  const setFont = (g: string) => {
    ctx.font = subtitleFont((size * table.scale(g)) / m.units, 700);
  };

  const placed = rows.map((row, r) => ({
    base: top + box.pad + r * box.rowH + (m.ascent * size) / m.units,
    glyphs: table.place(row, size, box.width),
  }));

  // 外の白い細線 → 話者色のフチ → 本体の順に、全部の字のぶんを置いてから次へ移る。
  // 1 字ずつ交互に描くと、隣の字のフチが手前の字の本体に乗る
  const layers: [number, string][] = [
    [layout.sub_stroke + layout.sub_outline, rgb(m.text)],
    [layout.sub_stroke, rgb(edge)],
  ];
  for (const [width, color] of layers) {
    ctx.lineWidth = width * 2;
    ctx.strokeStyle = ctx.fillStyle = color;
    for (const { base, glyphs } of placed) {
      for (const [g, x] of glyphs) {
        setFont(g);
        ctx.strokeText(g, box.left + x, base);
        ctx.fillText(g, box.left + x, base);
      }
    }
  }

  // 結合文字を抱えた字は、全部読み終えてから白くする
  const bright = rgb(m.text);
  const dim = rgb(dimColor(edge, m.text));
  let idx = 0;
  for (const { base, glyphs } of placed) {
    for (const [g, x] of glyphs) {
      idx += [...g].length;
      setFont(g);
      ctx.fillStyle = idx <= spoken ? bright : dim;
      ctx.fillText(g, box.left + x, base);
    }
  }
  ctx.restore();
}
