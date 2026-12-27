---
title: テスト
description: Worker API のテスト実行方法
sidebar:
  order: 2
---

## テストの実行

```bash
# Worker API のテスト
cd apps/worker && pnpm test

# または、プロジェクトルートから
pnpm test
```

`apps/web` と `apps/admin` にはテストがないため、Worker のみのテストとなります。

## テストファイルの場所

`apps/worker/src/__tests__/` 配下:

| ファイル | 内容 |
|---------|------|
| `index.test.ts` | ヘルスチェック、404 ハンドラー |
| `episodes.test.ts` | エピソード CRUD、文字起こし完了 |
| `upload.test.ts` | アップロード関連 |
| `settings.test.ts` | 設定管理 |
| `templates.test.ts` | テンプレート CRUD |
| `import.test.ts` | RSS インポート、デプロイ状況 |
| `transcription.test.ts` | 文字起こしキュー |
| `clips.test.ts` | 切り抜き動画（下書きの検算と保存、OK から描画待ち、版の登録） |
| `clip-posts.test.ts` | 切り抜きの投稿の骨組み（時刻、投稿先ごとの結果、失敗のやり直しと諦め、途中経過の持ち越し） |
| `clip-post-bluesky.test.ts` | Bluesky への動画つき投稿（サービス認証の宛先、処理待ちの持ち越し、本文の上限） |
| `clip-post-discord.test.ts` | Discord への切り抜きの投稿（動画は R2 の URL で埋め込ませる、本文の URL はカードにしない） |
| `clip-post-instagram.test.ts` | Instagram のストーリーへの投稿（分けた動画を順に出す、処理待ちの持ち越し、二重公開の防止、トークンの更新） |
| `bluesky.test.ts` | エピソードの Bluesky への投稿（ページが出るまで待つ、OGP 画像を付ける、失敗のやり直しと諦め） |
| `post-text.test.ts` | 投稿文を改行なしの 1 行にする（日本語は詰め、URL の前は空白） |
| `discord.test.ts` | Discord への新着エピソードの告知（ページが出るまで待つ、失敗のやり直しと諦め、初めての公開だけ） |
| `patreon.test.ts` | Patreon の投稿の告知（署名の検証、二重の告知の防止、id だけでも出せる） |
| `review-cards.test.ts` | 確認カード（受け取り、決める、取り消す、取り直しで戻ってくる、受け取ったら `review.ready` を積む） |
| `editing.test.ts` | 編集の削除候補（置き場所の token、決める、置き直しで結果が残る、音声の Range） |
| `events.test.ts` | 出来事（積む・取りかかる・閉じる、送信で積まれる、エージェントを起こす・2 分は省く・失敗したら起こし直す） |
| `shows.test.ts` | 番組（作る・廃止する、番組ごとに置き場所が分かれる、もとの番組が変わらない、Cron が全番組を回す、外への投稿の鍵を外す） |
| `show-domains.test.ts` | 番組をサブドメインで出す（route を足す・消す、使われているホストでは作らない、来た要求を番組のページへ渡す） |
| `audio.test.ts` | 音声処理 |
| `podcast.test.ts` | Podcast メタデータ |
| `feed.test.ts` | RSS フィード生成 |
| `spotify.test.ts` | Spotify 連携 |
| `backup.test.ts` | バックアップ |

## テスト環境

Vitest + `@cloudflare/vitest-pool-workers` を使用しています。Cloudflare Workers のランタイム環境でテストが実行されます。

## 新機能追加時

1. 機能を実装
2. `apps/worker/src/__tests__/` 配下に対応するテストを追加
3. `pnpm test` で全テストが通ることを確認
4. コミット
