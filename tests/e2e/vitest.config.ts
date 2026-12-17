/**
 * 联调测试专用的 vitest 配置：先把软件构建到 out-e2e/（只构建一次），再跑 tests/e2e/ 下的测试。
 * 运行：cross-env WZK_E2E=1 vitest run --config tests/e2e/vitest.config.ts
 */
import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'
import { LongestFirst } from './sequencer'

const root = resolve(__dirname, '../..')

export default defineConfig({
  root,
  resolve: { alias: { '@shared': resolve(root, 'src/shared') } },
  test: {
    include: ['tests/e2e/**/*.test.ts'],
    environment: 'node',
    globalSetup: [resolve(__dirname, 'globalSetup.ts')],
    // GitHub 的机器时快时慢，等待时间放宽（和 app.ts 的 PATIENCE 一起看）
    testTimeout: process.env['CI'] ? 180_000 : 60_000,
    hookTimeout: process.env['CI'] ? 180_000 : 60_000,
    // 每个测试文件各启动一份软件，互不相干，可以同时跑；同时开太多会互相拖慢
    maxWorkers: Number(process.env['WZK_E2E_WORKERS']) || 3,
    // 慢的先跑；--shard 分组时按用时分匀，不按文件名
    sequence: { sequencer: LongestFirst }
  }
})
