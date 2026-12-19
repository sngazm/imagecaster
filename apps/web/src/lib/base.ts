/**
 * 番組ごとの置き場所
 *
 * もとからある番組はサイトの根（/）に出す。あとから作った番組は、同じページの作りを
 * 番組ごとにビルドして /{番組ID}/ の下に出す（scripts/build.mjs が SHOW_ID を入れて回す）。
 *
 * サイトの中へのリンクは、根から書かずに href() を通す。根のままだと、あとから作った
 * 番組のページから、もとの番組のページへ飛んでしまう。
 */

/** あとから作った番組の ID。もとからある番組では空 */
export const SHOW_ID: string = process.env.SHOW_ID || "";

/** "" か "/{番組ID}"。末尾に / は付かない */
const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

/** サイトの中のパス（"/" 始まり）を、この番組の置き場所のものにする */
export function href(path: string): string {
  return `${BASE}${path}`;
}

/** URL のパスから番組の置き場所を外す（いまどのページにいるかを見るため） */
export function stripBase(pathname: string): string {
  return BASE && pathname.startsWith(BASE) ? pathname.slice(BASE.length) || "/" : pathname;
}
