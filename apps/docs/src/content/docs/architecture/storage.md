---
title: ストレージ (R2)
description: Cloudflare R2 のバケット構造とデータ形式
sidebar:
  order: 2
---

Imagecaster はデータベースを使わず、すべてのデータを **Cloudflare R2** に保存します。

## バケット構造

```
podcast-bucket/
├── index.json              # Podcast 全体のインデックス
├── feed.xml                # RSS フィード（生成済み）
├── templates/
│   └── descriptions.json   # 概要欄テンプレート一覧
├── shows.json              # あとから作った番組の一覧
├── shows/
│   └── {番組ID}/           # あとから作った番組。中は直下と同じ構造（index.json / feed.xml / episodes/ …）
├── assets/
│   └── artwork.jpg         # Podcast カバーアート
└── episodes/
    └── {storageKey}/            # 例: episode-title-abc123
        ├── meta.json            # エピソードメタデータ
        ├── audio.mp3            # 音声ファイル
        ├── tracks.zip           # 話者ごとに分かれた音声トラック（任意）
        ├── transcript.whisper.json # Whisper の直出力（何も足していない控え）
        ├── transcript.raw.json  # 文字起こしマシンの出力（整形の入力）
        ├── transcript.json      # 整形済み（統合・誤字修正後）
        ├── transcript.vtt       # 字幕（公開サイトが読む）
        ├── glossary.json        # その回の用語集（通読が集めたもの）
        ├── review-cards.json    # 確認カード（機械が決められなかった箇所と、人が決めた結果）
        ├── artwork.jpg          # エピソード固有のアートワーク（任意）
        └── clips/               # 切り抜き動画（任意）
            ├── index.json       # この回の切り抜き一覧
            └── {clipId}/
                ├── meta.json    # 状態・版の一覧・投稿の予定と結果
                ├── draft.json   # 下書き。プレビューと編集の対象
                └── v{n}/
                    ├── portrait.mp4  # 1080x1920
                    ├── landscape.mp4 # 1920x1080
                    ├── square.mp4    # 1080x1080
                    ├── story-1.mp4   # ストーリー用に縦を 60 秒以内へ分けたもの（story-2.mp4 …）
                    ├── draft.json    # 描いたときの下書きの控え
                    └── manifest.json # 画像の出どころ
```

粗編集の前の取捨選択は、エピソードとは別に `editing/{回の番号}-{token}/` に置きます
（`candidates.json` / `decisions.json` / `build.json` / `audio/` / `files/`）。公開ドメインから一覧が取れないことを頼りに、
推測できない token を名前に混ぜています。詳しくは [編集の削除候補 API](/api/editing/) を参照してください。

メインエージェントに渡す出来事は `events/open/{id}.json`（未処理）と `events/closed/{id}.json`（済み）、
最後に起こした結果は `events/wake.json` に置きます。詳しくは [出来事 API](/api/events/) を参照してください。

### 番組を増やしたときの置き場所

もとからある番組は直下に置いたまま動かしません。`index.json` も `feed.xml` も `episodes/` も、
URL は今までどおりです。あとから作る番組は `shows/{番組ID}/` の下に、直下と同じ構造で入ります。

```
shows.json                          # { "shows": [{ "id": "lab", "title": "ラボ", "createdAt": "…" }] }
shows/lab/index.json
shows/lab/feed.xml
shows/lab/episodes/{storageKey}/…
```

Worker の処理は番組を意識しません。番組を扱うときは、鍵の頭に `shows/{番組ID}/` を付けて
読み書きするバケットと、その番組の URL を入れた env を作って渡します（`services/shows.ts` の
`envForShow`）。詳しくは [番組 API](/api/shows/) を参照してください。

### 文字起こしの 3 つのファイル

`transcript.raw.json` は文字起こしマシンが送ってきたデータで、整形をやり直すための入力として
残しておきます。「生」と名乗っていますが、Whisper のあとトラック補完・穴埋め・句読点・
話者分離・聞き分け・読み物として整える、まで通った状態です。

`transcript.whisper.json` は**何も足していない Whisper の直出力**です。読む側はいません。
認識の精度が上がったとき、あるいは話者分離や句読点のやり方を替えたときに、**音声から
やり直さずにここから作り直す**ために残しています。セグメントごとの統計（自信・無音らしさ・
繰り返しの多さ）も入っています。統合の条件や誤字の辞書を変えたときに、文字起こしを実行し直さずに
`transcript.json` と `transcript.vtt` を作り直せるのはこのためです。

`transcript.json` が**完成版**です。整形（統合・相槌・辞書）と校正の置換規則がすべて
当たった状態で、切り抜き動画もここを読みます。置換規則を自分で当て直す必要はありません。

公開済みの回は、文字起こしをしたときの判断で確定しています。辞書に規則を足しても過去回は
変わりません（管理画面の「全エピソードを再処理」を押したときだけ遡ります）。整形をやり直すと、
本文に `refinedAt` と `appliedRules` が記録され、前の本文と何行違うかが API の返り値に載ります。

配信を移す前の回（`audioUrl` が空のもの）は、ふだん `audio.mp3` がありません。切り抜きを作るときに `ops/bin/clip-refresh.py` が写し、描画と管理画面のプレビューが読みます。

`tracks.zip` は話者判定にのみ使うので、文字起こしが済んだら削除してかまいません。

`glossary.json` は、校正の前に文字起こしを通して読んで集めた、その回に出てくる
固有名詞です。綴りは Web で確かめたものだけが入っています。校正に渡すために
作るものですが、番組の用語辞典の材料にもなるので残しています。本文には触らないので、
置換規則のような承認は挟みません（読み物として出すときに人が選びます）。

### 切り抜き動画の版

`clips/{clipId}/v{n}/` は**上書きしません**。OK を取り消して直し、描き直すと次の版に
なります。投稿済みの動画がどの下書きから描かれたかを、後から追えるようにするためです。
下書きの仕組みより前に作られた版には `clip.mp4` が 1 本あるだけです。

動画は Mac で描かれ、Nextcloud の受け渡し用フォルダを経てクラウドが受け取り、R2 に上げます。数十 MB を
Worker に流す理由がないので、Worker は通しません。読むときも公開 URL から直接です。

同じ動画を、鉄塔さんの Nextcloud の、その回の音声データと同じフォルダにも残します
（`2020_ImageCast/record/record_{年}/{収録日}/shorts/{回}-{clipId}-{レイアウト}.mp4`）。置くのは
`ops/bin/clip-movies.py` で、元からあるファイルは上書きしません。Mac には動画を残しません。

詳しくは [切り抜き動画 API](/api/clips/) を参照してください。

`review-cards.json` は、機械が「怪しいが決められない」とした行と、人が音声を聞いて決めた結果です。
**人の確認は取り直しをまたいで残します。** 修正規則（`meta.json` の `transcriptCorrections`）は
本文が変われば失効して消えますが、確認した行の全文はこちらに残るので、前回の判断を添えて
もう一度確認してもらえます。詳しくは [確認カード API](/api/review-cards/) を参照してください。

### storageKey について

`storageKey` は `{slug}-{ランダム文字列}` 形式のディレクトリ名です。slug だけではなくランダム文字列を付加することで、URL を知らない第三者がファイルパスを推測できないようにしています。

## index.json

Podcast 全体のインデックスファイル。公開済みエピソードの一覧と Podcast 設定を含みます。

```typescript
interface PodcastIndex {
  podcast: {
    title: string;
    description: string;
    author: string;
    email: string;
    language: string;
    category: string;
    artworkUrl: string;
    websiteUrl: string;
    explicit: boolean;
    applePodcastsId: string | null;
    applePodcastsAutoFetch: boolean;
    spotifyShowId: string | null;
    spotifyAutoFetch: boolean;
    applePodcastsUrl?: string;
    spotifyUrl?: string;
  };
  episodes: Array<{
    id: string;
    storageKey: string;
  }>;
  scheduledEpisodeIds?: string[];  // Cron 最適化用
  blueskyPostIds?: string[];       // Bluesky への投稿待ち（ページが出たら Cron が投稿）
  discordAnnounceIds?: string[];   // Discord への告知待ち（ページが出たら Cron が告知）
  patreonAnnouncedPostIds?: string[]; // Discord に告知済みの Patreon の投稿（直近のみ）
}
```

`episodes` 配列には **published** なエピソードのみ含まれます。`scheduledEpisodeIds` は Cron が確認すべきエピソードを絞り込むためのキャッシュです。

## meta.json（エピソード）

各エピソードディレクトリに存在するメタデータファイル。

```typescript
interface EpisodeMeta {
  id: string;
  slug: string;
  storageKey: string;
  title: string;
  description: string;       // HTML
  duration: number;          // 秒
  fileSize: number;          // バイト
  audioUrl: string;          // R2 パブリック URL
  sourceAudioUrl: string | null;
  sourceGuid: string | null;
  transcriptUrl: string | null;
  artworkUrl: string | null;
  skipTranscription: boolean;
  publishStatus: PublishStatus;
  transcribeStatus: TranscribeStatus;
  transcribedAt?: string | null; // 文字起こしが完了した日時（zip が後から置かれたときの判断に使う）
  createdAt: string;         // ISO 8601
  publishAt: string | null;
  publishedAt: string | null;
  blueskyPostText: string | null;
  blueskyPostEnabled: boolean;
  blueskyPostedAt: string | null;
  referenceLinks: ReferenceLink[];
  dismissedLinkProposals?: string[] | null; // 見送った参考リンクの提案（URL）
  applePodcastsUrl: string | null;
  spotifyUrl: string | null;
  transcriptionLockedAt?: string | null;
  transcriptionErrorMessage?: string | null;
}
```

## ステータス値

### publishStatus

| 値 | 説明 |
|----|------|
| `new` | 作成直後（音声なし） |
| `uploading` | 音声アップロード / ダウンロード中 |
| `draft` | 音声あり、公開予約なし |
| `scheduled` | 公開予約済み |
| `published` | 公開済み |

### transcribeStatus

| 値 | 説明 |
|----|------|
| `none` | 文字起こし未開始 |
| `pending` | キュー待ち |
| `transcribing` | 文字起こし中 |
| `completed` | 完了 |
| `failed` | 失敗 |
| `skipped` | スキップ（skipTranscription: true） |

## templates.json

```typescript
interface TemplatesIndex {
  templates: DescriptionTemplate[];
}

interface DescriptionTemplate {
  id: string;
  name: string;
  content: string;   // HTML
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}
```

## R2 アクセス方式

Worker は 2 つの方法で R2 にアクセスします。

| 用途 | 方式 |
|------|------|
| メタデータの読み書き | R2 Binding（`env.R2_BUCKET`） |
| 音声ファイルのアップロード | S3 API 経由の Presigned URL（ブラウザから直接アップロード） |

Presigned URL 方式では、音声ファイルは Worker を経由せず直接 R2 にアップロードされます。これにより Worker の CPU 時間とメモリ消費を最小化しています。
