import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: { alias: { '@shared': resolve(__dirname, 'src/shared') } },
  // 机器同时在跑别的检查时，头一条测试光加载就可能超过默认的 5 秒；超时的那条还会接着拨假时钟，把后面的也带坏
  test: { testTimeout: 20_000, include: ['src/**/*.test.ts', 'tests/**/*.test.ts', 'scripts/**/*.test.ts'], environment: 'node' }
})
