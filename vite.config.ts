import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const api = process.env.API_URL ?? 'http://localhost:8787';

export default defineConfig({
  root: 'web',
  // Relative asset URLs, so the app also works under a sub-path (e.g. behind another site's /lab/ proxy).
  base: './',
  plugins: [react()],
  build: { outDir: '../dist/web', emptyOutDir: true },
  server: {
    port: 5173,
    host: true,
    proxy: { '/api': { target: api, changeOrigin: true } },
  },
});
