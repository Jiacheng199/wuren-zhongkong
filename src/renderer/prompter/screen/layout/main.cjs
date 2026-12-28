// 排版测试用的 Electron 主进程：隐藏窗口，逐个场景量一遍，结果写成文件。由 layout.test.ts 启动
const { app, BrowserWindow } = require('electron')
const { mkdirSync, readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')

const dir = process.env.WZK_LAYOUT_DIR
const shots = process.env.WZK_LAYOUT_SHOTS
app.setPath('userData', join(dir, 'user-data'))
app.commandLine.appendSwitch('force-device-scale-factor', '1')
app.dock?.hide()

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, frame: false, useContentSize: true, enableLargerThanScreen: true, webPreferences: { offscreen: true, backgroundThrottling: false } })
  const page = win.webContents
  page.on('console-message', (e) => console.error(e.message))
  // 页面崩了的话下面的 executeJavaScript 永远等不到
  page.on('render-process-gone', (_e, details) => {
    console.error(`Error: 页面崩了：${details.reason}`)
    app.exit(1)
  })
  await win.loadFile(join(dir, 'page', 'index.html'))
  const results = {}
  for (const scene of JSON.parse(readFileSync(join(dir, 'scenes.json'), 'utf8'))) {
    win.setContentSize(scene.w, scene.h)
    while ((await page.executeJavaScript('innerWidth + "x" + innerHeight')) !== `${scene.w}x${scene.h}`) await sleep(10)
    await page.executeJavaScript(`show(${JSON.stringify(scene)})`)
    await sleep(40)
    results[scene.name] = await page.executeJavaScript('measure()')
    if (shots) {
      mkdirSync(shots, { recursive: true })
      await sleep(250)
      writeFileSync(join(shots, `${scene.name}.png`), (await page.capturePage()).toPNG())
    }
  }
  writeFileSync(join(dir, 'result.json'), JSON.stringify(results))
  // 正常退出时关这个隐藏窗口有时会卡住（macOS 上见过），结果已经写好了，直接结束自己
  process.kill(process.pid, 'SIGKILL')
}).catch((error) => {
  console.error(error)
  app.exit(1)
})
