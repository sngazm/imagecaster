---
title: 編集の削除候補 API
description: 荒編集を作る前に、切るかどうかを人が聞いて決める
sidebar:
  order: 8
---

本編の荒編集（Ferrite のアーカイブ）を作る前に、収録の文字起こしから「切るかどうか」の
候補を出して、人が取捨選択するための API です。候補を作り、結果を読んで荒編集を作るのは
手元（Claude）、選ぶのは人です。管理画面では上のナビの **「編集」**（`/editing`）から開けます。

エピソードを作る前の段階なので、エピソードの id ではなく **回の番号**（`:ep`、例: `296`）で持ちます。

## 置き場所と見えかた

R2 の `editing/{ep}-{token}/` に置きます。`token` は候補を初めて置いたときに Worker が作る
ランダムな 32 桁の 16 進数です。

R2 は公開ドメイン（`cast-bucket.image.club`）から読めます。公開ドメインは一覧を返さないので、
token を知らなければ切る予定の発言や音声には届きません。Worker は `list()` で token を引きます。
（非公開のバケットに分けるほうが筋は良いので、量が増えたら移します。）

```
editing/{ep}-{token}/
├── candidates.json   # 候補（手元が置く）
├── decisions.json    # 人が決めた結果と全体メモ、送信した時刻
├── build.json        # 荒編集づくりの状況（手元が書く）
├── audio/            # 候補ごとの前後の音声（{id}_before.mp3 / {id}_after.mp3）
└── files/            # 荒編集の材料（文字起こしの JSON。stt_{part}_{speaker}.json）、
                      # 荒編集で切った区間 cuts.json、切った後の文字起こし edited_transcript.json
```

## 候補の形

```typescript
interface EditingCandidates {
  ep: number;
  parts?: string[];        // 収録が複数ファイルに分かれた回の、ファイル名（順番どおり）
  source?: {               // 荒編集の素材の在りか（Nextcloud）
    dir: string;           // 例: 2020_ImageCast/record/record_2026/2026-12-15
    parts: Record<string, string>[]; // ファイル順に { azuma: "0296_azuma_de.mp3", tettou: "..." }
  };
  cands: EditingCandidate[];
  createdAt: string;
}

interface EditingCandidate {
  id: number;
  reason: string;          // なぜ候補にしたか（段取り、言い直しの前半、脇道 など）
  rec: "cut" | "maybe";    // 切るのをおすすめ / 迷う
  part?: number;           // 何番目のファイルか（0 始まり）
  s: number; e: number;    // 切る範囲（そのファイルの頭からの秒）
  ctx: [number, number];   // 音声に入れた前後込みの範囲
  lines: { sp: string; s: number; e: number; t: string; cut: boolean }[];
}

interface EditingDecision {
  v: "cut" | "keep" | "adjust" | null; // 切る / 残す / 範囲を直す / 未定
  note: string;
  at: string;
  by?: string;             // Cf-Access-Authenticated-User-Email
}
```

## エンドポイント

| Method | Path | 説明 |
|--------|------|------|
| GET | /api/editing | 候補がある回の一覧（候補数と決めた数） |
| GET | /api/editing/:ep | 候補・決めた結果・全体メモ |
| PUT | /api/editing/:ep/candidates | 候補を置く（手元から）。決めた結果は残す |
| PUT | /api/editing/:ep/audio/:name | 候補の音声を置く（`audio/mpeg`、名前は英数字と `_-` の `.mp3`） |
| GET | /api/editing/:ep/audio/:name | 候補の音声（`Range` に対応） |
| PUT | /api/editing/:ep/decisions/:id | 1 件決める（`{ v, note }`。`note` を省くと前のメモを残す） |
| PUT | /api/editing/:ep/note | 回全体のメモ（`{ note }`） |
| POST | /api/editing/:ep/submit | 「この内容で荒編集を作る」。押し直すと、その時点の選択で作り直す |
| GET | /api/editing/pending | 送信されて荒編集を待っている回（手元が拾う） |
| PUT | /api/editing/:ep/build | 荒編集づくりの状況（`{ submittedAt, status: building / done / failed, file?, message? }`） |
| PUT | /api/editing/:ep/files/:name | 荒編集の材料（`.json`）を置く |
| GET | /api/editing/:ep/files/:name | 荒編集の材料を読む |

候補を置き直しても、同じ `id` の決めた結果は消えません。候補を足すときは新しい `id` を使ってください。

## 送信してから荒編集ができるまで

1. 管理画面で「送信して荒編集を作る」を押す（`POST /submit`。`decisions.json` に `submittedAt` が付く。同時に `editing.submitted` の[出来事](/api/events/)が積まれ、メインエージェントがすぐ起こされる）
2. メインエージェント（`ops/handlers/roughcut.md`）が拾い、`scripts/roughcut/build.py` で荒編集を作る。
   「切る」の候補を切り、「範囲を直す」やメモがあれば読んで区間を直してから作る
3. できたアーカイブを Nextcloud の収録フォルダに `0xxx_rough — Archive.zip` で置く（上書きしない。あれば `_2`）
4. Discord の #編集 の回のスレッド（「#296」）に知らせ、`PUT /build` で管理画面に結果を出す
5. 切った区間を `files/cuts.json` に残し、`roughcut.done` を積む。メインエージェントが荒編集の上の文字起こし
   （`files/edited_transcript.json`）を作り、新しい回を下書きで作って参考リンクの候補（用語集）を入れる（`ops/handlers/draft.md`）

送信後に選び直して送り直すと `submittedAt` が新しくなり、もう一度拾われる。
