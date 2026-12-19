---
title: 番組 API
description: 番組を作る・廃止する。番組ごとの API の出し方
sidebar:
  order: 10
---

1 つの Worker・1 つのバケットで、いくつもの番組を持てます。

もとからある番組（R2 の直下に置いてある番組）は何も変わりません。`/api/episodes` も
`feed.xml` の場所も今までどおりです。あとから作る番組だけが `shows/{id}/` の下に、直下と
同じ構造で入ります。

## エンドポイント一覧

| メソッド | パス | 説明 |
|--------|------|------|
| `GET` | `/api/shows` | もとからある番組と、あとから作った番組の一覧 |
| `POST` | `/api/shows` | 番組を作る |
| `GET` | `/api/shows/:show` | 番組 1 つ |
| `DELETE` | `/api/shows/:show?confirm={id}` | 番組を廃止する（置き場所ごと消す） |
| `*` | `/api/shows/:show/...` | その番組の API。`/api/...` と同じものが出る |

---

## 番組ごとの API

`/api/...` にあるものは、頭に `/api/shows/:show` を付ければその番組のものになります。

```
GET  /api/episodes                    もとからある番組のエピソード
GET  /api/shows/lab/episodes          番組 lab のエピソード
PUT  /api/shows/lab/settings          番組 lab の設定
POST /api/shows/lab/episodes/:id/upload-url
```

エピソードの slug は番組ごとに別です。同じ slug を 2 つの番組が持てます。

## あとから作った番組でやらないこと

| こと | 理由 |
|------|------|
| Bluesky・Discord・Instagram への投稿、Patreon の告知 | 鍵が Worker 全体で 1 組しかなく、もとからある番組のアカウントのものだから。付けたまま動かすと、そのアカウントに出てしまう |
| 出来事を積む・メインエージェントを起こす | 収録から編集までの流れに乗せていないから |

予約公開・フィードの生成・文字起こしの整形・公開サイトの作り直しは、どの番組でも動きます。
Cron はもとからある番組を先に回し、続いて `shows.json` の番組を順に回します。

---

## GET /api/shows

```json
{
  "default": {
    "title": "Image Cast",
    "websiteUrl": "https://cast.image.club",
    "feedUrl": "https://cast.image.club/feed.xml",
    "apiBase": "/api"
  },
  "shows": [
    {
      "id": "lab",
      "title": "ラボ",
      "createdAt": "2026-12-19T15:00:00.000Z",
      "websiteUrl": "https://cast.image.club/lab",
      "feedUrl": "https://cast.image.club/lab/feed.xml",
      "apiBase": "/api/shows/lab"
    }
  ]
}
```

## POST /api/shows

```json
{ "id": "lab", "title": "ラボ" }
```

`id` は公開サイトのパスと R2 の置き場所になります。あとから変えられません。

- 英小文字で始まる 2〜32 文字。英小文字・数字・ハイフン。ハイフンでは終われない
- `episodes`・`page`・`about`・`search`・`og`・`assets`・`api`・`shows` など、公開サイトの
  パスと重なる名前は使えない

| ステータス | 場合 |
|-----------|------|
| `201` | 作った。`shows/{id}/index.json` に空の設定が置かれる |
| `400` | `id` の形が違う・使えない名前・`title` がない |
| `409` | 同じ `id` の番組がある |

## DELETE /api/shows/:show?confirm={id}

`shows/{id}/` の下（音声・文字起こし・フィード・設定）を全部消して、一覧から外します。
取り消せないので、`confirm` に同じ ID を書かないと `400` を返します。

```json
{ "success": true, "deletedCount": 42 }
```

終わると公開サイトを作り直します。

`DELETE /api/podcast/reset`（もとからある番組を全部消す）は、`shows/` と `shows.json` には
触りません。`DELETE /api/shows/:show/podcast/reset` は、その番組の下だけを空にします
（番組は一覧に残ります）。
