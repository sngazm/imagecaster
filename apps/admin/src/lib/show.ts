/**
 * いま扱っている番組
 *
 * もとからある番組は `/api/...`、あとから作った番組は `/api/shows/{番組ID}/...` に同じ API が
 * 出ている。画面の側は番組を意識せず `/api/...` と書き、ここで行き先を番組のものに変える。
 *
 * 選んだ番組はブラウザに覚えておく。切り替えたら画面を読み直す（どの画面も、開いたときに
 * 読んだ番組のデータを持っているため）。
 */

const STORAGE_KEY = "imagecaster.show";

/** あとから作った番組の ID。もとからある番組なら空 */
export function getCurrentShow(): string {
  try {
    return localStorage.getItem(STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

/** 番組を切り替えて、エピソードの一覧から読み直す */
export function switchShow(id: string): void {
  try {
    if (id) localStorage.setItem(STORAGE_KEY, id);
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // 覚えておけなくても、もとの番組として動く
  }
  window.location.assign("/");
}

/**
 * `/api/...` を、いまの番組の行き先にする
 *
 * 番組の一覧・作成・廃止（/api/shows）と、Worker 全体のもの（/api/debug）はそのまま。
 */
export function apiPath(path: string): string {
  const show = getCurrentShow();
  if (!show || !path.startsWith("/api/")) return path;
  if (path === "/api/shows" || path.startsWith("/api/shows/") || path.startsWith("/api/debug/")) {
    return path;
  }
  return `/api/shows/${show}${path.slice("/api".length)}`;
}
