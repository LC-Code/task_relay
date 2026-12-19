import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * Vite 构建/开发配置。/api 代理到 Hub（默认 127.0.0.1:8080，HUB_PORT），
 * ws: true 使 /api/ws 升级请求一并代理（开发期免 CORS）。
 */
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: process.env.HUB_ORIGIN ?? 'http://127.0.0.1:8080',
        changeOrigin: true,
        ws: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
  },
});