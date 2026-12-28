---
title: 出来事 API
description: Web は「何が起きたか」を積んでメインエージェントを起こすだけ。何をするかはエージェントが決める
sidebar:
  order: 9
---

Worker・管理画面・手元の道具が「何が起きたか」を積み、メインエージェント（Claude Code の定期実行）が
拾って結果を付けるための API です。出来事には **指示を書きません**。何をするかはエージェントが
リポジトリの `ops/PLAYBOOK.md` を見て決めます。手順を変えるときは `ops/` を直して
マージするだけで、Worker のデプロイは要りません（考え方は [メインエージェント](/features/main-agent/)）。

出来事は「起こすきっかけ」と「履歴」で、状態の正本ではありません。エージェントは Nextcloud や
各 API の実際の状態を確かめてから動き、取りこぼしは 1 時間おきの見回りが拾います。

## 種類

| 種類 | 出すところ | 中身 |
|------|-----------|------|
| `recording.found` | エージェント（見回り） | 新しい収録 WAV（`ep`） |
| `rx.done` | エージェント | RX の書き出しが揃った（`ep`） |
| `editing.submitted` | Worker（`POST /api/editing/:ep/submit`） | 削除候補の送信（`ep`、`data.submittedAt`） |
| `roughcut.done` | エージェント（`scripts/roughcut/build.py make`） | 粗編集を置いた（`ep`、`data.file`）。次は新しい回の下書きと参考リンクの候補 |
| `episode.audio_uploaded` | （予約） | 完成版の音声 |
| `transcription.completed` | Worker（文字起こし完了通知） | `episodeId` |
| `review.ready` | Worker（確認カードの受け取り。文字起こしのマシンが通読・校正のあと最後に送る） | `episodeId`、`data.received` / `data.open` |
| `episode.published` | Worker（予約公開・文字起こし完了時の公開） | `episodeId` |
| `clip.approved` | Worker（切り抜きに OK） | `episodeId`、`data.clipId` |
| `clip.post_failed` | Worker（切り抜きの予約投稿の失敗） | `episodeId`、`data.clipId / target / attempts / error` |
| `clip.cg_needed` | エージェント（切り抜きの下書きを置いたあと） | `episodeId`、`data.clips`（`[{id, at, line, scene, color}]`）。MeltaMacStudio で CG を描いて下書きに足す |
| `clip.stock_low` | エージェント（見回りの `ops/bin/clip-stock.mjs`） | `ep`・`episodeId`（次に切り抜きを作る過去回）、`data.free`（空いている枠）。過去回の切り抜きを 1 回ぶん作る |
| `discord.command` | （予約。Discord の Interactions の受け口） | |

## 置き場所

```
events/
├── open/{id}.json     # 未処理（取りかかり中を含む）
├── closed/{id}.json   # 済んだもの（done / failed / skipped）
└── wake.json          # 最後にエージェントを起こした結果
```

`id` は時刻＋6 桁の乱数（例: `20261216T023300123Z-a1b2c3`）で、名前順が時刻順です。
種類・回・エピソードは R2 の customMetadata にも入れてあり、一覧で中身を読まずに絞れます。
中身は回の番号やファイル名だけで、秘密は入れません（R2 は公開ドメインから読めるため）。

```json
{
  "id": "20261216T023300123Z-a1b2c3",
  "type": "editing.submitted",
  "ep": 296,
  "at": "2026-12-16T02:33:00.123Z",
  "by": "admin@example.com",
  "data": { "submittedAt": "2026-12-16T02:33:00.120Z" },
  "status": "open",
  "claimedAt": "2026-12-16T02:35:10.000Z",
  "claimedBy": "session_…"
}
```

## エンドポイント

| Method | Path | 説明 |
|--------|------|------|
| GET | `/api/events` | 一覧（古い順）。`?status=open`（既定）/ `closed` / `all`、`?ep=`、`?episodeId=`、`?type=`、`?limit=`（新しいほうから N 件）。`wake` に最後に起こした結果が付く |
| POST | `/api/events` | 積む。`{ type, ep?, episodeId?, data?, by?, wake? }`。`wake: false` なら起こさない（エージェントが自分で積んで続けて拾うとき） |
| GET | `/api/events/:id` | 1 件 |
| POST | `/api/events/:id/claim` | 取りかかる印。`{ by }`。別の実行が 2 時間以内に付けていれば 409、閉じていても 409 |
| PUT | `/api/events/:id` | 結果を付けて閉じる。`{ status: "done" \| "failed" \| "skipped", note? }` |

## エージェントを起こす

積んだ直後に、Worker が定期実行の HTTP の入口を叩きます
（[Trigger a routine through the API](https://platform.claude.com/docs/en/api/claude-code/routines-fire)）。

```
POST {AGENT_FIRE_URL}
Authorization: Bearer {AGENT_FIRE_TOKEN}
anthropic-version: 2026-10-21

{"text": "event 20261216T023300123Z-a1b2c3 editing.submitted #296"}
```

- `AGENT_FIRE_URL` / `AGENT_FIRE_TOKEN` が無ければ起こしません（見回りだけで回ります）。
- 最後に起こしてから 2 分以内なら省きます。起きた側は未処理をまとめて拾うので抜けません。
  起こせなかったとき（429 など）は省かず、次の出来事ですぐ起こし直します。
- 入口は 1 本あたり 1 時間 30 回まで。同じ要求を 2 回送ると 2 回起きます（冪等キーなし）。
- 起こせなくても、積んだ側の処理（送信・公開など）は失敗にしません。
