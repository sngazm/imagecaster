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
| `GET` / `PUT` | `/api/shows/:show/secrets` | 番組ごとの外部連携の鍵（登録してあるかの確認・登録） |
| `*` | `/api/shows/:show/...` | その番組の API。`/api/...` と同じものが出る |
| `*` | `/api/episodes/{番組ID}~{エピソードID}/...` | 番組をまたいだ名前でエピソードを指す（文字起こしマシン用） |
| `GET` | `/api/transcription/queue?shows=1` | 文字起こし待ちを全番組ぶん |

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

## 外への投稿と、あとから作った番組でやらないこと

| こと | あとから作った番組では |
|------|------|
| Bluesky・Discord・Instagram への投稿 | 番組に鍵を登録したものだけ出す。登録が無ければ何も出さない |
| Patreon の告知 | やらない（Webhook の入口が Worker 全体で 1 つ） |
| 出来事を積む・メインエージェントを起こす | やらない（収録から編集までの流れに乗せていない） |

Worker の secret（`BLUESKY_PASSWORD` など）は全体で 1 組しか持てず、どれももとからある番組の
アカウントのものです。あとから作った番組には渡しません。番組ごとの鍵は KV（`SHOW_SECRETS`）に
置きます。R2 は公開ドメインから読めるので、鍵は置けません。

予約公開・フィードの生成・文字起こしの整形・公開サイトの作り直しは、どの番組でも動きます。
Cron はもとからある番組を先に回し、続いて `shows.json` の番組を順に回します。

### GET /api/shows/:show/secrets

鍵が登録してあるかどうかを返します。鍵そのものは返しません。Bluesky のアカウント名だけは、
どこに出るかが分かるように返します。

```json
{
  "available": true,
  "secrets": {
    "BLUESKY_IDENTIFIER": { "set": true, "value": "lab.bsky.social" },
    "BLUESKY_PASSWORD": { "set": true },
    "DISCORD_WEBHOOK_URL": { "set": false },
    "INSTAGRAM_ACCESS_TOKEN": { "set": false }
  }
}
```

### PUT /api/shows/:show/secrets

```json
{ "BLUESKY_IDENTIFIER": "lab.bsky.social", "BLUESKY_PASSWORD": "xxxx-xxxx-xxxx-xxxx" }
```

送った鍵だけが変わります。`null` か空文字を送ると外れます。上の 4 つ以外の鍵は `400`、
KV が設定されていなければ `501` を返します。番組を廃止すると鍵も消えます。

Instagram のトークンは 60 日で切れます。もとからある番組と違って自動では更新しないので、
切れたら登録し直します。

## 文字起こし

文字起こしマシンは 1 台で全番組を見ます。`GET /api/transcription/queue?shows=1` は、もとからある
番組の待ちに続けて、あとから作った番組の待ちを返します。

```json
{
  "episodes": [
    { "id": "ep-296", "…": "…" },
    {
      "id": "lab~lab-1",
      "show": { "id": "lab", "title": "ラボ", "websiteUrl": "https://cast.image.club/lab" },
      "…": "…"
    }
  ]
}
```

- あとから作った番組のエピソードは、`id` が `番組ID~エピソードID` になり、`show` が付きます
- この `id` は `/api/episodes/{id}/...` にそのまま使えます。`/api/episodes/lab~lab-1/audio-url` は
  `/api/shows/lab/episodes/lab-1/audio-url` と同じです。文字起こしマシンは番組ごとに URL を
  組み替えなくて済みます
- `shows=1` を付けなければ、もとからある番組の待ちだけを返します（今までどおり）。番組を
  知らない文字起こしマシンが、ほかの番組のエピソードを Image Cast の回として扱わないためです

## 公開サイト

あとから作った番組は、同じドメインの `/{番組ID}/` の下に出ます。

```
https://cast.image.club/                 もとからある番組
https://cast.image.club/feed.xml
https://cast.image.club/lab/             番組 lab
https://cast.image.club/lab/feed.xml
https://cast.image.club/lab/episodes/{slug}
```

公開サイトのビルド（`apps/web/scripts/build.mjs`）は、もとからある番組を今までどおり根に
出したあと、R2 の `shows.json` にある番組を 1 つずつ、`SHOW_ID` を入れてビルドし直して
`dist/{番組ID}/` に置きます。ページの作りは 1 つで、番組ごとにデータの読み先
（`shows/{番組ID}/`）とリンクの頭（`/{番組ID}`）だけが変わります。検索の索引も番組ごとです。

- あとから作った番組のビルドが失敗しても、もとの番組のサイトは出ます
- サイトの中へのリンクを足すときは、`/episodes/...` と根から書かずに `lib/base.ts` の
  `href()` を通します。根のままだと、番組のページからもとの番組へ飛んでしまいます
- 番組を作った・廃止した・公開したあと、ページが出る（消える）のは次のビルドからです

## 管理画面

番組が 2 つ以上あると、上のナビに番組の切り替えが出ます。選んだ番組はブラウザが覚えていて、
画面は `/api/...` と書いたまま、行き先だけが `/api/shows/{番組ID}/...` に変わります
（`apps/admin/src/lib/show.ts` の `apiPath`）。

番組を作る・廃止する・外部連携の鍵を登録するのは「設定 → 番組」です。廃止は番組 ID を打ち直してから実行します。
あとから作った番組では、ナビの「編集」（削除候補・粗編集）を出しません。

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
