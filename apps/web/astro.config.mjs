import { defineConfig } from 'astro/config';
import tailwindcss from '@tailwindcss/vite';

// あとから作った番組は、番組ごとにビルドして /{番組ID}/ の下に出す（scripts/build.mjs）。
// もとからある番組では SHOW_ID が無く、今までどおりサイトの根に出る
const showId = process.env.SHOW_ID || '';

export default defineConfig({
  ...(showId ? { base: `/${showId}`, outDir: `./dist-shows/${showId}` } : {}),
  site: process.env.SITE_URL || 'http://localhost:4321',
  // 開発時はSSR、本番は静的生成
  output: process.env.NODE_ENV === 'development' ? 'server' : 'static',
  vite: {
    plugins: [tailwindcss()],
  },
});
