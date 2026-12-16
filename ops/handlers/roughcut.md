# editing.submitted → 荒編集

管理画面で「送信して荒編集を作る」が押された回の荒編集（Ferrite のアーカイブ）を作り、収録フォルダに置く。

## 手順

1. `cd scripts/roughcut && python3 build.py run`
   - 「荒編集待ちはありません」なら、出来事は `skipped "待ちなし"` で閉じる（送信し直し前に作り終わっていた等）。
   - 作れた回は、収録フォルダに `0xxx_rough —(NBSP)Archive.zip`（既にあれば `_2`…）が置かれ、
     Discord の回スレッドに知らせが出て、管理画面に結果が付く。
2. `NEEDS_JUDGMENT` と出た回は、`/tmp/roughcut/<回>/judge.json` のメモと「範囲を直す」を読んで
   `/tmp/roughcut/<回>/cuts.json`（`[[part, s, e], ...]`、編集前の秒）を直し、`python3 build.py make <回> --cuts /tmp/roughcut/<回>/cuts.json`。
   判断できないメモは **残す側** に倒し、Discord の回スレッドにそのことを一言添える。
3. `done "<置いたファイル名>"` で閉じる。`build.py make` は切った区間を `files/cuts.json` に残し、
   `roughcut.done` を積む（起こさない）。続けてそれを拾い、[draft.md](draft.md) に進む。
4. 失敗したら `failed "<止まった場所>"` で閉じ、Discord に短く知らせる。
