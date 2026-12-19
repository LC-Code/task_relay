import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

/**
 * vitest 配置：jsdom 环境 + v8 覆盖率。
 * 门槛硬编码（team-lead Phase 3 验收）：lines/functions/statements 80、branches 75。
 * src/main.tsx 为浏览器引导入口（DOM 挂载一次性副作用），不计入覆盖率。
 */
export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    include: ['test/**/*.test.ts', 'test/**/*.test.tsx'],
    setupFiles: ['test/setup.ts'],
    clearMocks: true,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/main.tsx', 'src/vite-env.d.ts'],
      thresholds: { lines: 80, functions: 80, statements: 80, branches: 75 },
    },
  },
});