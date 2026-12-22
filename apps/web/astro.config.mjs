import { defineConfig } from 'astro/config';
import tailwindcss from '@tailwindcss/vite';

// あとから作った番組は、番組ごとにビルドして出す（scripts/build.mjs）。
// もとからある番組では SHOW_ID が無く、今までどおりサイトの根に出る。
// サブドメインで出す番組（SHOW_HOST あり）は、そのホストの根に出るのでリンクに頭を付けない。
// パスで出す番組は /{番組ID}/ の下に出る
const showId = process.env.SHOW_ID || '';
const showHost = process.env.SHOW_HOST || '';

export default defineConfig({
  ...(showId ? { outDir: `./dist-shows/${showId}` } : {}),
  ...(showId && !showHost ? { base: `/${showId}` } : {}),
  site: process.env.SITE_URL || 'http://localhost:4321',
  // 開発時はSSR、本番は静的生成
  output: process.env.NODE_ENV === 'development' ? 'server' : 'static',
  vite: {
    plugins: [tailwindcss()],
  },
});
