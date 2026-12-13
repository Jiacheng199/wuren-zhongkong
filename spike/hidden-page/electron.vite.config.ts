/**
 * “后台操作页”验证专用的打包配置：只打包验证用的主进程入口和页面预加载脚本，输出到 out/spike-hidden/。
 * 不影响正式的 electron.vite.config.ts。由 run.mjs 调用。
 */
import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'

const root = resolve(__dirname, '../..')
const alias = { '@shared': resolve(root, 'src/shared') }

export default defineConfig({
  main: {
    root,
    resolve: { alias },
    build: { outDir: resolve(root, 'out/spike-hidden/main'), rollupOptions: { input: { index: resolve(__dirname, 'main.ts') } } }
  },
  preload: {
    root,
    resolve: { alias },
    build: { outDir: resolve(root, 'out/spike-hidden/preload'), rollupOptions: { input: { page: resolve(root, 'src/preload/page.ts') } } }
  }
})
