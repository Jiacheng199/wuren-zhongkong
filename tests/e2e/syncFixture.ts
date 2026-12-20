import type { App } from './app'
import { kit } from './kit'
import { BAIYING_RULES } from '../../src/preload/page/defaultRules'

export const simulatedIdentity = { accountId: 'test-account', shopId: 'test-shop', roomId: 'test-room' }
type Surface = 'front' | 'peer'
type Frame = { explaining?: number; comment?: [string,string]; redraw?: boolean }

// 只更新业务显示。不得用输入事件实现平台同步；重复及迟到的画面都原样送到。
const render = `frame => {
  if (frame.explaining !== undefined) {
    __mock.state.explaining = frame.explaining
    __mock.scrollListTo(__mock.listScrollTop())
  }
  if (frame.comment) __mock.addComment(...frame.comment)
  if (frame.redraw) {
    const box = document.querySelector('[data-type=chat]').parentElement
    box.replaceChildren(...Array.from(box.children, row=>row.cloneNode(true)).reverse())
  }
}`
const view = `({
  active:__mock.state.explaining, clicks:__mock.state.clicks, replies:__mock.state.replies, pops:__mock.state.pops,
  top:__mock.listScrollTop(), draft:__mock.hostBox().value, focus:document.activeElement===__mock.hostBox(),
  ids:['accountId','shopId','roomId'].map(key=>document.documentElement.dataset[key]||null),
  messages:[...document.querySelectorAll('[data-type=chat]')].map(row=>row.lastChild.lastChild.textContent),
  products:/ID: [0-9]+/.test(document.querySelector('.rl-vscroll').textContent)
})`

// peer 是独立的模拟同步对端，不是产品的工作页。无应用预加载脚本，使用独立内存会话。
export async function setupSync(app: App, identified: boolean) {
  const k = kit(app)
  await app.run(`
    h.front = h.need('page')
    const send = h.front.send.bind(h.front)
    h.front.send = (name, msg) => {
      if (name === 'page:setRules') msg.payload = {...msg.payload, rules:arg}
      send(name,msg)
    }
  `, BAIYING_RULES.rules)
  await k.switchPage('variant=real&static=1&live=1&count=54&rowKeys=1&listHeight=420&rowHeight=147',{waitRead:false})
  await app.run(`
    const url = new URL(h.front.getURL())
    if (url.protocol !== 'file:' || !url.pathname.endsWith('/mock/zhongkong/index.html')) throw Error('只允许本地测试页')
    h.peerWindow = new h.electron.BrowserWindow({
      show:false, width:1500, height:900,
      webPreferences:{sandbox:true, contextIsolation:true, offscreen:true, partition:'fixture-peer', backgroundThrottling:false}
    })
    h.peer=h.peerWindow.webContents
    h.peer.setWindowOpenHandler(()=>({action:'deny'}))
    await h.peer.loadURL(url.href)
    h.inputs=[]
    h.deliveries=[]
    h.observe = wc => {
      const name = wc===h.front ? 'front' : wc===h.peer ? 'peer' : 'product-'+wc.id
      for (const method of ['sendInputEvent','insertText','focus']) {
        const orig = wc[method].bind(wc)
        wc[method] = (...args) => {
          h.inputs.push({name, event: method==='sendInputEvent' ? args[0].type : method})
          return orig(...args)
        }
      }
    }
    h.observe(h.front)
    h.observe(h.peer)
    for (const wc of h.electron.webContents.getAllWebContents()) {
      if (wc!==h.front && wc!==h.peer && wc.isOffscreen()) h.observe(wc)
    }
    h.electron.app.on('web-contents-created',(_,wc)=>h.observe(wc))
    if (arg) for (const wc of [h.front,h.peer]) {
      await wc.executeJavaScript('Object.assign(document.documentElement.dataset,'+JSON.stringify(arg)+');true')
    }
  `,identified ? simulatedIdentity : null)
  const deliver = (to: Surface, frame: Frame, delay = 0) => app.run(`
    const wc=h[arg.to]
    if (!wc || wc.isDestroyed()) throw Error('未绑定模拟页')
    if(arg.delay) await h.wait(arg.delay)
    const url = new URL(wc.getURL())
    if(url.protocol!=='file:' || !url.pathname.endsWith('/mock/zhongkong/index.html')) throw Error('只允许本地模拟页')
    await wc.executeJavaScript(arg.code)
    h.deliveries.push([arg.to,arg.frame.explaining ?? 'comment'])
  `,{to,frame,delay,code:'('+render+')('+JSON.stringify(frame)+')'})
  const snapshot = (name: Surface) => app.run<{
    active:number; clicks:number; replies:string[]; pops:number[]; top:number; draft:string; focus:boolean
    ids:(string|null)[]; messages:string[]; products:boolean
  }>('return h[arg.name].executeJavaScript(arg.view)', {name,view})
  return {deliver,snapshot,dispose:()=>app.run('h.peerWindow.destroy()')}
}
