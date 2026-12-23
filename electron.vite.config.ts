import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'

const alias = { '@shared': resolve(__dirname, 'src/shared') }

export default defineConfig({
  main: {
    resolve: { alias },
    build: { rollupOptions: { input: { index: resolve(__dirname, 'src/main/index.ts') } } }
  },
  preload: {
    resolve: { alias },
    build: {
      // 每个预加载脚本单独打成一个完整的文件。预加载脚本跑在沙箱里，不能 require 别的文件；
      // 不开这个的话，两个入口共用的代码会被拆到 chunks/ 里，窗口就起不来。
      isolatedEntries: true,
      rollupOptions: {
        input: {
          // console：给我们自己的三个界面用；page：注入百应中控台 / 抖店后台页面
          console: resolve(__dirname, 'src/preload/console.ts'),
          webTabs: resolve(__dirname, 'src/preload/webTabs.ts'),
          page: resolve(__dirname, 'src/preload/page.ts'),
          screen: resolve(__dirname, 'src/preload/screen.ts'),
          voice: resolve(__dirname, 'src/preload/voice.ts'),
          // P 路：素材播放窗口和素材设置窗口
          player: resolve(__dirname, 'src/preload/player.ts')
        }
      }
    }
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    resolve: { alias },
    plugins: [react()],
    build: {
      rollupOptions: {
        input: {
          console: resolve(__dirname, 'src/renderer/console/index.html'),
          webTabs: resolve(__dirname, 'src/renderer/webTabs/index.html'),
          navigation: resolve(__dirname, 'src/renderer/navigation/index.html'),
          config: resolve(__dirname, 'src/renderer/config/index.html'),
          prompter: resolve(__dirname, 'src/renderer/prompter/index.html'),
          recap: resolve(__dirname, 'src/renderer/recap/index.html'),
          feedback: resolve(__dirname, 'src/renderer/feedback/index.html'),
          voice: resolve(__dirname, 'src/renderer/voice/index.html'),
          // P 路：素材播放窗口、素材设置窗口（临时入口）
          player: resolve(__dirname, 'src/renderer/player/index.html'),
          'media-config': resolve(__dirname, 'src/renderer/media-config/index.html')
        }
      }
    }
  }
})
