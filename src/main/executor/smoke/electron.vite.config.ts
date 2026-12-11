/**
 * 冒烟测试专用的打包配置：只打包冒烟测试的主进程入口和页面预加载脚本，输出到 out/smoke/。
 * 不影响正式的 electron.vite.config.ts。由 smoke.test.ts 调用，不用手动跑。
 */
import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'

const root = resolve(__dirname, '../../../..')
const alias = { '@shared': resolve(root, 'src/shared') }

export default defineConfig({
  main: {
    root,
    resolve: { alias },
    build: { outDir: resolve(root, 'out/smoke/main'), rollupOptions: { input: { index: resolve(__dirname, 'main.ts') } } }
  },
  preload: {
    root,
    resolve: { alias },
    build: { outDir: resolve(root, 'out/smoke/preload'), rollupOptions: { input: { page: resolve(root, 'src/preload/page.ts') } } }
  }
})
