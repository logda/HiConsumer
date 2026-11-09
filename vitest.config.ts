import { defineConfig } from 'vitest/config'
import { fileURLToPath } from 'node:url'

export default defineConfig({
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts', 'tests/e2e/**/*.smoke.ts'],
    globals: true,
    // 默认登录身份（T1 起 /api/* 逐步加用户守卫）：所有测试默认 dev 模式 + 模拟工号 DEV001；
    // 文件内显式赋值 process.env 仍可覆盖（如 gateway 401 用例临时切换后恢复）。
    env: {
      AUTH_MODE: 'dev',
      DEV_USER_EMPNO: 'DEV001',
    },
  },
})
