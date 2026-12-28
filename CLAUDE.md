# AI開発ガイドライン

このファイルはAIアシスタント向けの開発ガイドラインです。人間向けの仕様書は `README.md` を参照してください。

## プロジェクト概要

セルフホスト型 Podcast 配信システム。Turborepo モノレポ構成。

## ディレクトリ構成

```
podcast-platform/
├── apps/
│   ├── admin/          # 管理画面（React + Vite + Tailwind）
│   ├── web/            # 公開サイト（Astro SSG + Tailwind）
│   ├── worker/         # API + Cron（Cloudflare Workers + Hono）
│   └── docs/           # ドキュメントサイト（Astro Starlight）
├── ops/                # メインエージェントの手順書（PLAYBOOK.md・handlers/・bin/）
├── packages/
│   ├── shared/         # 共通型定義 ※未実装
│   └── rss-generator/  # RSSフィード生成 ※未実装
├── docs/
│   └── SETUP.md        # セットアップ手順
├── turbo.json
├── pnpm-workspace.yaml
└── package.json
```

## 開発方針

### コミットメッセージ・PRは日本語で

コミットメッセージおよびプルリクエストのタイトル・本文は**日本語**で記述すること。

### 文字起こしを変更したら公開サイトを読み返す

**テストが通っただけで完了としないこと。** 最終成果物は公開サイトであり、
そこに何が出ているかを読み返すまで、直ったかどうかは分からない。

```bash
node scripts/audit-site.mjs            # 既知の形を機械的に検出
node scripts/read-back.mjs             # Claude に読ませて引っかかる箇所を出す
```

`audit-site.mjs` はハルシネーションの残存、出演者名の誤認識、相槌の過剰な繰り返し、
VTTタグの露出、置換の行き過ぎを検出する。指摘があれば終了コード1を返す。

`read-back.mjs` はローカルの `claude` に文字起こしを読ませ、「切層もない」
（→節操もない）「短期に」（→短気に）のような、**パターンでは書けない誤り**を
報告させる。直さない。人が見るための一覧を出すだけ。

**両方を通してから完了とすること。** audit が 0 件でも read-back が拾うことがある。

過去に、ユニットテストは通るのに保存経路がパイプラインを通っておらず、883件の
ハルシネーションが公開サイトに残ったままだったことがある。R2のデータだけを見て
完了と判断したのが原因だった。

### 変更時のテスト実行

**`apps/worker` を変更したらテストを実行すること。**

※ `apps/web` や `apps/admin` にはテストがないため、これらのみの変更時はテスト不要。

```bash
# Worker API のテスト
cd apps/worker && pnpm test

# または、プロジェクトルートから
pnpm test
```

### テストファイルの場所

- Worker API: `apps/worker/src/__tests__/`
  - `index.test.ts` - 基本的なヘルスチェック、404ハンドラ
  - `episodes.test.ts` - エピソードCRUD、文字起こし完了
  - `upload.test.ts` - アップロード関連
  - `settings.test.ts` - 設定管理
  - `templates.test.ts` - テンプレートCRUD
  - `import.test.ts` - RSSインポート、デプロイ状況
  - `clip-posts.test.ts` / `clip-post-bluesky.test.ts` / `clip-post-instagram.test.ts` / `clip-post-discord.test.ts` - 切り抜きの投稿（骨組み・手で出す投稿先・Bluesky・Instagram・Discord）
  - `bluesky.test.ts` - エピソードの Bluesky への投稿（ページが出てから、OGP 画像を付けて出す）
  - `post-text.test.ts` - 投稿文を改行なしの 1 行にする
  - `discord.test.ts` / `patreon.test.ts` - Discord への告知（新着エピソード・Patreon の投稿）
  - `review-cards.test.ts` - 確認カード（受け取り、決める、取り消す、取り直しで戻ってくる）
  - `editing.test.ts` - 編集の削除候補（置き場所の token、決める、置き直しで結果が残る、音声の Range）
  - `events.test.ts` - 出来事（積む・取りかかる・閉じる、エージェントを起こす）
  - `shows.test.ts` - 番組（作る・廃止する、番組ごとに置き場所が分かれる、Cron が全番組を回す）
  - `show-domains.test.ts` - 番組をサブドメインで出す（route を足す・消す、来た要求を番組のページへ渡す）

### 新機能追加時

1. 機能を実装
2. 対応するテストを追加（`apps/worker/src/__tests/` 配下）
3. `pnpm test` で全テストが通ることを確認
4. 対応するドキュメントを更新（下記「ドキュメント更新ルール」を参照）
5. コミット

### ドキュメント更新ルール

`apps/docs/src/content/docs/` 配下のドキュメントは、常に実装と同期させること。

| 変更内容 | 更新すべきドキュメント |
|---------|----------------------|
| API エンドポイントの追加・変更・削除 | `api/` 配下の対応するページ |
| 新しいエンドポイントのカテゴリ追加 | `api/` に新規ページを作成し、`astro.config.mjs` のサイドバーに追加 |
| `types.ts` の型定義変更 | 関連する `api/` や `architecture/` のページ |
| エピソードのステータス遷移変更 | `architecture/episode-lifecycle.md` |
| 環境変数の追加・変更 | `deployment/env-vars.md` |
| R2 バケット構造の変更 | `architecture/storage.md` |
| 認証まわりの変更 | `architecture/auth.md` |
| 新機能追加（Bluesky・Spotify等） | `features/` に対応するページを作成または更新 |
| デプロイ手順の変更 | `deployment/guide.md` |
| 開発コマンドの変更 | `development/local.md` |
| テストファイルの追加 | `development/testing.md` |
| 話者分離・整形の変更 | `features/speaker-separation.md` |

## 技術スタック

| レイヤー | 技術 |
|---------|------|
| パッケージ管理 | pnpm + Turborepo |
| API | Cloudflare Workers + Hono |
| 公開サイト | Astro (SSG) |
| 管理画面 | React + Vite + Tailwind CSS |
| ストレージ | Cloudflare R2 |
| 認証 | Cloudflare Access (JWT) |
| ホスティング | Cloudflare Pages |
| テスト | Vitest + @cloudflare/vitest-pool-workers |

## 認証方式

**Cloudflare Access** に一元化。APIキーは使わない。

### Worker側の検証
```typescript
import { createRemoteJWKSet, jwtVerify } from 'jose';

const JWKS = createRemoteJWKSet(
  new URL(`https://${TEAM_DOMAIN}/cdn-cgi/access/certs`)
);

// Cf-Access-Jwt-Assertion ヘッダーを検証
await jwtVerify(jwt, JWKS, { audience: ACCESS_AUD });
```

開発モードでは `IS_DEV=true` で認証をスキップする。

## API エンドポイント

### Episodes
| Method | Path | 説明 |
|--------|------|------|
| GET | /api/episodes | エピソード一覧 |
| GET | /api/episodes/:id | エピソード詳細 |
| POST | /api/episodes | 新規作成 |
| PUT | /api/episodes/:id | 更新 |
| DELETE | /api/episodes/:id | 削除 |

### Upload
| Method | Path | 説明 |
|--------|------|------|
| POST | /api/episodes/:id/upload-url | Presigned URL 発行 |
| POST | /api/episodes/:id/upload-complete | アップロード完了通知 |
| POST | /api/episodes/:id/upload-from-url | URL から取得 |
| POST | /api/episodes/:id/transcription-complete | 文字起こし完了 |
| POST | /api/episodes/:id/artwork/upload-url | アートワークURL発行 |
| POST | /api/episodes/:id/artwork/upload-complete | アートワーク完了通知 |
| POST | /api/episodes/:id/tracks/upload-url | 話者トラックzipのURL発行 |
| POST | /api/episodes/:id/tracks/upload-complete | 話者トラック完了通知 |
| DELETE | /api/episodes/:id/tracks | 話者トラック削除 |
| POST | /api/episodes/:id/transcript/reprocess | 整形のやり直し |
| POST | /api/episodes/:id/transcript/corrections | 校正で見つかった修正の登録 |
| DELETE | /api/episodes/:id/transcript/corrections | この回の置換規則を外す |
| POST | /api/episodes/:id/retranscribe | 音声から文字起こしをやり直す |
| PUT | /api/episodes/:id/glossary | その回の用語集を登録 |
| GET | /api/episodes/:id/glossary | その回の用語集 |
| POST | /api/episodes/:id/impression | Claudeの感想を生成 |
| DELETE | /api/episodes/:id/impression | Claudeの感想を削除 |

### Clips（切り抜き動画）
| Method | Path | 説明 |
|--------|------|------|
| GET | /api/episodes/:id/clips | この回の切り抜き一覧 |
| GET | /api/episodes/:id/clips/:clipId | 切り抜き 1 本分の meta |
| PUT | /api/episodes/:id/clips/:clipId | 下書きを置く（生成側から） |
| GET | /api/episodes/:id/clips/:clipId/draft | 下書き |
| PUT | /api/episodes/:id/clips/:clipId/draft | 下書きを保存する（管理画面から。of は変えられない） |
| PUT | /api/episodes/:id/clips/:clipId/status | OK（投稿の予定つき）/ 取り消し / ボツ |
| POST | /api/episodes/:id/clips/:clipId/upload-url | 動画を置く Presigned URL（レイアウトごと） |
| POST | /api/episodes/:id/clips/:clipId/versions | 描いた版を登録する（生成側から） |
| POST | /api/episodes/:id/clips/:clipId/posts/:target | 投稿先の結果を付ける（手で出した / もう一度試す） |
| GET | /api/clips/pending?font=brand | 描画待ちのもの（font=brand を付けないと空を返す） |

※ 描画は Worker ではできない（ffmpeg も素材も手元）。OK が付いた下書きだけを imagecaster-video が縦・横・正方形で描く。最新回の文字起こしが
済むとメインエージェントが下書きを 5 本くらい置き（`ops/handlers/transcript.md`）、CG のカットインは MeltaMacStudio の Blender に頼んで届きしだい下書きに足し、見直して OK と投稿の予定まで付ける（`ops/handlers/cg.md`・`ops/bin/clip-approve.mjs`。あずまさんの OK は待たない。管理画面では投稿前なら直す・取り消すができる）。続けて同じエージェントが
MeltaMacStudio に描かせて登録する（字幕の書体 じゅん501 が Mac にしか無い。`ops/handlers/clips.md`）。
字幕はプレビューと動画で同じ座標に出す（`clipGlyphs.ts` ⇔ 向こうの `glyphs.py`。変えたら
向こうの `scripts/glyph-parity.py` を通す）。詳細は `docs/clip-viewer-spec.md`

### Review Cards（確認カード）
| Method | Path | 説明 |
|--------|------|------|
| PUT | /api/episodes/:id/review-cards | 機械が決められなかった箇所を受け取る |
| GET | /api/episodes/:id/review-cards | 開いているカード（いまの本文つき） |
| POST | /api/episodes/:id/review-cards/:cardId/resolve | 人が決めた結果（keep / fix） |
| DELETE | /api/episodes/:id/review-cards/:cardId/resolution | 決めた結果を取り消す |
| GET | /api/review-cards/pending | 確認待ちのカードがある回の一覧 |

※ 人が確認した結果はカード（review-cards.json）に残す。修正規則は取り直しで失効するが、確認した
文面は消えないので、前回の判断を添えてカードが戻る。詳細は `apps/docs/.../api/review-cards.md`

### Editing（粗編集の前の削除候補）
| Method | Path | 説明 |
|--------|------|------|
| GET | /api/editing | 候補がある回の一覧 |
| GET | /api/editing/:ep | 候補・決めた結果・全体メモ（:ep は回の番号） |
| PUT | /api/editing/:ep/candidates | 候補を置く（手元から。決めた結果は残す） |
| PUT | /api/editing/:ep/audio/:name | 候補の音声を置く |
| GET | /api/editing/:ep/audio/:name | 候補の音声（Range 対応） |
| PUT | /api/editing/:ep/decisions/:id | 1 件決める（cut / keep / adjust / null とメモ） |
| PUT | /api/editing/:ep/note | 回全体のメモ |
| POST | /api/editing/:ep/submit | 「この内容で粗編集を作る」（押し直すと作り直す） |
| GET | /api/editing/pending | 送信されて粗編集待ちの回（手元が拾う） |
| PUT | /api/editing/:ep/build | 粗編集づくりの状況（building / done / failed） |
| PUT/GET | /api/editing/:ep/files/:name | 粗編集の材料（文字起こしの JSON） |

※ R2 は公開ドメインから読めるので、置き場所は `editing/{ep}-{token}/`（token は推測できない乱数）。
粗編集を作るのは `scripts/roughcut/build.py`（手元の定期実行が拾う）。詳細は `apps/docs/.../api/editing.md`

### Events（メインエージェントへの出来事）
| Method | Path | 説明 |
|--------|------|------|
| GET | /api/events | 一覧（?status=open\|closed\|all・?ep・?episodeId・?type） |
| POST | /api/events | 出来事を積む（積んだら定期実行を HTTP で起こす。2 分以内は省く） |
| GET | /api/events/:id | 1 件 |
| POST | /api/events/:id/claim | 取りかかる印（別の実行が 2 時間以内に付けていれば 409） |
| PUT | /api/events/:id | 結果を付けて閉じる（done / failed / skipped） |

※ Web は「何が起きたか」を積んで起こすだけ。何をするかはエージェントが `ops/PLAYBOOK.md` を見て決める。
予約公開・予約投稿のような時刻どおりの機械的な約束だけは Worker に残す。詳細は `apps/docs/.../features/main-agent.md`

### Shows（番組を増やす）
| Method | Path | 説明 |
|--------|------|------|
| GET | /api/shows | もとからある番組と、あとから作った番組の一覧 |
| POST | /api/shows | 番組を作る（id は公開サイトのサブドメイン `{id}.image.club` になる） |
| GET | /api/shows/:show | 番組 1 つ |
| DELETE | /api/shows/:show?confirm={id} | 番組を廃止する（置き場所ごと消す） |
| GET/PUT | /api/shows/:show/secrets | 番組ごとの外部連携の鍵（KV の SHOW_SECRETS。値は返さない） |
| * | /api/shows/:show/... | その番組の API。`/api/...` と同じものが出る |
| * | /api/episodes/{show}~{id}/... | 番組をまたいだ名前でエピソードを指す（文字起こしマシン用） |
| GET | /api/transcription/queue?shows=1 | 文字起こし待ちを全番組ぶん（番組のぶんは id が `{show}~{id}`） |

※ もとからある番組（Image Cast）は R2 の直下・`/api/...` のまま動かさない。あとから作る番組だけ
`shows/{id}/` に置く。処理の側は番組を意識せず、`services/shows.ts` の `envForShow` が作る env
（鍵の頭に `shows/{id}/` を付けるバケットと番組の URL）を受け取る。**R2 の鍵や URL を足すときは
`env.R2_BUCKET` / `env.R2_PUBLIC_URL` / `env.WEBSITE_URL` を通すこと**（Presigned URL を自分で組む
ときは `env.R2_KEY_PREFIX` を付ける）。あとから作った番組には Worker の secret を渡さない。外への投稿（Bluesky・Discord・
Instagram）は番組ごとに登録した鍵があるものだけ出し、Patreon と出来事は止めている。公開サイトは
`{id}.image.club`。番組を作ると、そのホストだけを Worker に向ける route を API で足し、Worker が
Pages の `/_shows/{id}/` へ渡す（`services/showDomains.ts`、`SHOW_DOMAIN`）。詳細は `apps/docs/.../api/shows.md`

### Settings
| Method | Path | 説明 |
|--------|------|------|
| GET | /api/settings | 設定取得 |
| PUT | /api/settings | 設定更新 |
| POST | /api/settings/artwork/upload-url | アートワークURL発行 |
| POST | /api/settings/artwork/upload-complete | アートワーク完了通知 |

### Templates
| Method | Path | 説明 |
|--------|------|------|
| GET | /api/templates | テンプレート一覧 |
| POST | /api/templates | テンプレート作成 |
| GET | /api/templates/:id | テンプレート詳細 |
| PUT | /api/templates/:id | テンプレート更新 |
| DELETE | /api/templates/:id | テンプレート削除 |

### Import / Other
| Method | Path | 説明 |
|--------|------|------|
| POST | /api/import/rss | RSSインポート |
| POST | /api/import/rss/preview | RSSプレビュー |
| POST | /api/transcription/reprocess-all | 全エピソードの整形やり直し |
| GET | /api/deployments | デプロイ状況 |
| GET | /api/health | ヘルスチェック（認証不要） |
| POST | /api/webhooks/patreon | Patreon の Webhook（署名で確認。workers.dev の URL で受ける） |

※ RSSフィード (`/feed.xml`) は Pages で静的配信（R2 から取得してビルド時に生成）

## エピソードのステータス遷移

```
文字起こしあり（skipTranscription: false）:
draft → uploading → transcribing → scheduled → published

文字起こしスキップ（skipTranscription: true）:
draft → uploading → scheduled → published
```

## 開発コマンド

```bash
pnpm install          # 依存関係インストール
pnpm dev              # 全体開発サーバー
pnpm dev:worker       # Worker（localhost:8787）
pnpm dev:admin        # 管理画面（localhost:5173）
pnpm dev:web          # 公開サイト（localhost:4321）
pnpm dev:docs         # ドキュメントサイト（localhost:4322）
pnpm build            # ビルド
pnpm test             # Worker API テスト
pnpm deploy:worker    # Worker デプロイ
```

## R2 バケット構造

```
podcast-bucket/
├── episodes/
│   └── {slug}/
│       ├── meta.json            # メタデータ
│       ├── audio.mp3            # 音声
│       ├── tracks.zip           # 話者トラック（任意・処理後は削除可）
│       ├── transcript.whisper.json # Whisperの直出力（何も足していない控え）
│       ├── transcript.raw.json  # 文字起こしマシンの出力（整形の入力）
│       ├── transcript.json      # 整形済み
│       ├── transcript.vtt       # 整形済みVTT（公開サイトが読む）
│       ├── glossary.json        # その回の用語集（通読が集めたもの）
│       ├── review-cards.json    # 確認カード（機械が決められなかった箇所と、人が決めた結果）
│       ├── artwork.jpg          # エピソードアートワーク（任意）
│       └── clips/               # 切り抜き動画（任意）
│           ├── index.json       # この回の切り抜き一覧
│           └── {clipId}/
│               ├── meta.json    # 状態・版の一覧・投稿の予定と結果
│               ├── draft.json   # 下書き（プレビューと編集の対象）
│               └── v{n}/        # portrait.mp4 / landscape.mp4 / square.mp4 / story-1.mp4…（ストーリー用に 60 秒以内へ分けた縦） / draft.json / manifest.json
├── editing/
│   └── {ep}-{token}/       # 粗編集の前の削除候補（candidates.json / decisions.json / build.json / audio/ / files/）
├── events/
│   ├── open/{id}.json      # メインエージェントの未処理の出来事
│   ├── closed/{id}.json    # 済んだ出来事（結果つき）
│   └── wake.json           # 最後に起こした結果
├── templates/descriptions.json # テンプレート一覧
├── shows.json              # あとから作った番組の一覧
├── shows/{id}/             # あとから作った番組（中は直下と同じ構造）
├── index.json              # エピソード一覧 + Podcast設定
├── feed.xml                # RSSフィード
└── assets/
    └── artwork.jpg         # Podcastアートワーク（OGP画像の左にも入る）
```

## 環境変数

### Worker (wrangler.toml)
- `IS_DEV` - 開発モード（認証スキップ）
- `WEBSITE_URL` - 公開サイトURL
- `R2_ACCOUNT_ID` - CloudflareアカウントID
- `R2_BUCKET_NAME` - R2バケット名
- `R2_PUBLIC_URL` - R2公開URL
- `CF_ACCESS_TEAM_DOMAIN` - Access チームドメイン
- `CF_ACCESS_AUD` - Access アプリケーションの AUD

### Worker (secrets)
- `ANTHROPIC_API_KEY` - Anthropic APIキー（LLM校正・感想生成）
- `R2_ACCESS_KEY_ID` - R2 APIキーID
- `R2_SECRET_ACCESS_KEY` - R2 APIシークレット
- `BLUESKY_IDENTIFIER` - Blueskyアカウント
- `BLUESKY_PASSWORD` - Blueskyアプリパスワード
- `DISCORD_WEBHOOK_URL` - Discord の Webhook URL（新しいエピソードと Patreon の投稿の告知、切り抜き動画の投稿）
- `PATREON_WEBHOOK_SECRET` - Patreon の Webhook の secret（署名の検証）
- `INSTAGRAM_ACCESS_TOKEN` - Instagram の長期トークン（切り抜きのストーリー投稿。60 日で切れるが、投稿のついでに更新する）
- `CLOUDFLARE_API_TOKEN` - CF API トークン
- `SHOW_DOMAIN` - あとから作った番組をサブドメインで出すときの親ドメイン（wrangler.toml の `[vars]`）
- `AGENT_FIRE_URL` / `AGENT_FIRE_TOKEN` - メインエージェント（定期実行）を起こす入口と専用トークン（無ければ見回りだけ）

### Admin
環境変数は不要（Vite プロキシと Worker routes で自動的に `/api/*` にルーティング）

## 注意事項

- **Admin と Worker は同一の Access アプリケーションに登録が必要**（別々だと AUD が異なり認証失敗）
- 詳細な設定手順は **[docs/SETUP.md](docs/SETUP.md)** を参照
