import { BrowserWindow } from 'electron'

/** 独立沙箱，没有业务 preload、菜单或跳过入口。 */
export async function updatePrompt(current: string, minimum: string) {
  const win = new BrowserWindow({
    title: '无人中控台', width: 496, height: 320, useContentSize: true,
    resizable: false, maximizable: false, show: false, backgroundColor: '#ffffff',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: false }
  })
  win.removeMenu()
  const wc = win.webContents
  wc.setWindowOpenHandler(() => ({ action: 'deny' }))
  wc.on('will-navigate', event => event.preventDefault())
  wc.on('render-process-gone', () => win.destroy())
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(`<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><title>无人中控台</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
*{box-sizing:border-box}body{font:14px/1.6 "Microsoft YaHei UI","PingFang SC",sans-serif;color:#192739;margin:0;padding:30px 34px}
header,footer{display:flex;align-items:center;gap:12px}
header{font-weight:600;color:#10604e}svg{background:#e2f6ed;border-radius:12px;padding:9px}
h1{font-size:24px;line-height:1.4;margin:16px 0 6px}
p{color:#516071;margin:0}#status{margin-top:10px;font-size:13px;color:#52637b}
footer{position:absolute;bottom:26px;left:34px;right:34px;justify-content:flex-end;border-top:1px solid #e3e9ee;padding-top:18px}
button{font:inherit;font-weight:600;cursor:pointer;padding:8px 21px;color:#344056;border:1px solid #d4dbe2;background:white;border-radius:8px}
#update{background:#116550;color:white;border-color:#116550;min-width:118px}button:hover{filter:brightness(.93)}
button:focus-visible{outline:3px solid #4899fa;outline-offset:3px}button:disabled{opacity:.65;cursor:wait}
</style>
<header><svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5"/></svg>重要更新</header>
<h1>你需要更新之后再使用</h1>
<p>当前版本 ${current}，请更新至 ${minimum} 或更高版本。</p>
<p id="status" role="status">点击更新后，将下载安装包并自动重新打开软件。</p>
<footer><button id="exit">退出</button><button id="update">立即更新</button></footer></html>`))
  await wc.executeJavaScript("document.getElementById('exit').onclick = () => window.close(); void 0")
  win.show()
  return {
    win,
    async wait(error: string) {
      return wc.executeJavaScript(`new Promise(resolve => {
        const button = document.getElementById('update')
        button.disabled = false
        if (${!!error}) {
          document.getElementById('status').textContent = ${JSON.stringify(error)}
          button.textContent = '重试'
        }
        button.onclick = () => { button.disabled = true; button.textContent = '更新中…'; resolve(true) }
      })`)
    },
    status(message: string) {
      if (!win.isDestroyed()) void wc.executeJavaScript(`document.getElementById('status').textContent = ${JSON.stringify(message)}`).catch(() => {})
    }
  }
}
