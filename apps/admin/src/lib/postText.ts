/**
 * SNS に出す投稿文を 1 行にする。
 *
 * apps/worker/src/services/post-text.ts と同じもの。変えたら両方直す。
 *
 * 投稿文は改行なしで出す（Bluesky などのタイムラインで、短い文が縦に伸びて見えるのを避ける）。
 * 下書きやテンプレートに改行が入っていても、出す直前にここで 1 行にする。
 *
 * つなぎ方は、改行の前後がどちらも日本語の文字なら詰め、それ以外（URL・英数字の前後）は
 * 空白 1 つ。URL の前に空白が無いと、前の文字と続けて読まれてリンクにならないため。
 */
export function flattenPostText(text: string): string {
  return text
    .replace(/[ \t\u3000]*(?:\r\n|\r|\n)+[ \t\u3000]*/g, (_m, offset: number, whole: string) => {
      const before = whole[offset - 1];
      const after = whole[offset + _m.length];
      if (before === undefined || after === undefined) return "";
      return isWide(before) && isWide(after) ? "" : " ";
    })
    .trim();
}

/** 前後に空白を入れずに詰めてよい文字（かな・漢字・全角の記号） */
function isWide(ch: string): boolean {
  return /[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(ch);
}
