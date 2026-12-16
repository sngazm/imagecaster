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
├── decisions.json    # 人が決めた結果と全体メモ
└── audio/            # 候補ごとの前後の音声（{id}_before.mp3 / {id}_after.mp3）
```

## 候補の形

```typescript
interface EditingCandidates {
  ep: number;
  parts?: string[];        // 収録が複数ファイルに分かれた回の、ファイル名（順番どおり）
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

候補を置き直しても、同じ `id` の決めた結果は消えません。候補を足すときは新しい `id` を使ってください。
