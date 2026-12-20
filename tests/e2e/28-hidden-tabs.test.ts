import { BAIYING_RULES } from '../../src/preload/page/defaultRules'
import { expect, it } from 'vitest'
import { launchApp, until, type App } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

// 只对临时的本地 file: 模拟页观察，不用配对参数，不开启双页开发开关。
const env = { WZK_BACKGROUND_EXPLAIN: '', WZK_PAGE_URL: '' }
const clean = { blocked: [], mainErrors: [], uiErrors: [] }
const inspect = async (app: App) => app.run(`
  h.front = h.need("page")
  h.events = []
  h.external = 0
  h.electron.shell.openExternal = async () => { h.external++ }
  h.front.on("did-start-loading", () => h.events.push("load"))
  const watch = wc => {
    const owner = wc === h.front ? "front" : wc.isOffscreen() ? "hidden" : "other"
    const send = wc.sendInputEvent.bind(wc)
    wc.sendInputEvent = e => { h.events.push(owner + "." + e.type); return send(e) }
    const insert = wc.insertText.bind(wc)
    wc.insertText = value => { h.events.push(owner+".insertText"); return insert(value) }
    wc.on("focus", () => h.events.push(owner + ".focus"))
  }
  watch(h.front)
  h.electron.app.on("web-contents-created", (_,wc) => watch(wc))
`)
const read = (app: App) => app.run<{
  events: Record<string, number>; external: number; original: boolean; pages: number; path: string
}>(`
  const w = h.front
  return { events: h.events.reduce((all,x)=>{all[x]=(all[x]||0)+1;return all},{}), external:h.external,
    focused:w.isFocused(), pages:h.electron.webContents.getAllWebContents().filter(c=>c.getURL().includes("/mock/zhongkong/")).length,
    background:h.electron.webContents.getAllWebContents().filter(c=>c.isOffscreen()).length,
    original:await w.executeJavaScript("!!window.stillHere"), path:new URL(w.getURL()).search }
`)

it.skipIf(!enabled)('记录默认入口下无身份的首讲、续弹和评论输入去向', {timeout:50000}, async () => {
  requireBuild()
  const app = await launchApp({
    env, replay:'00:06 现在讲解8号链接\n01:30 欢迎大家',
    config:mockConfig({
      levels:{F1:'hint',F2:'confirm',F3:'hint'}, voiceDirectExplain:{enabled:true}, keepExplain:{enabled:true,intervalSec:10},
      commentReply:{enabled:true,level:'auto',minIntervalSec:10,maxPerSession:60},
      comments:{answers:[{id:'test',keywords:['开票'],answer:'可以备注抬头'}]}
    })
  })
  try {
    const k = kit(app)
    await k.switchPage('static=1')
    await inspect(app)
    const initial = await app.js('page', `(() => {
      window.stillHere=true
      const list=document.querySelector('.ls_77a')
      list.style.maxHeight='240px'
      list.scrollTop=0
      return {account:!!document.documentElement.dataset.accountId,shop:!!document.documentElement.dataset.shopId,room:!!document.documentElement.dataset.roomId,top:list.scrollTop}
    })()`)
    expect(initial).toEqual({account:false,shop:false,room:false,top:0})
    await k.resume()
    await k.untilUptime(10)
    const afterVoice = await read(app)
    expect(await app.js('page', '__mock.hostBox().focus(); document.activeElement===__mock.hostBox()')).toBe(true)
    await app.js('page', '__mock.addComment("测试观众", "可以开票吗")')
    await k.untilUptime(23)
    const state = await k.state()
    const front = await app.js('page', '({top:document.querySelector(".ls_77a").scrollTop,clicks:__mock.state.clicks,pops:__mock.state.pops,replyCount:__mock.state.replies.length,hostRetained:document.activeElement===__mock.hostBox(),replyFocused:document.activeElement===__mock.replyBox()})')
    const final = await read(app)
    console.log('ROUTE',JSON.stringify({initial,afterVoice,front,final,mode:state.mode,actions:state.recent.map(r=>[r.kind,r.status]),alerts:state.alerts.map(a=>a.code)}))
    expect(await k.problems()).toEqual(clean)
    expect.soft(Object.keys(final.events).filter(n => n.startsWith('front.'))).toEqual([])
    expect.soft(front).toMatchObject({ top:0, clicks:0, pops:[], replyCount:0, hostRetained:true })
    expect(state.mode === 'paused' || state.alerts.length > 0 ||
      state.recent.some(r => ['blocked','failed','cancelled'].includes(r.status))).toBe(true)
  } finally { await app.close() }
})

for (const target of ['_blank','_self']) {
  it.skipIf(!enabled)('记录百应内离线网页跳转和主导航返回 '+target, async () => {
    requireBuild()
    const app=await launchApp({env,config:mockConfig()})
    try {
      const k=kit(app)
      await k.switchPage('static=1')
      await inspect(app)
      const nav = (key:string) => app.js('navigation', "document.querySelector('[data-nav="+key+"]').click()")
      await nav('baiying')
      await app.js('page', `(() => {
        window.stillHere=true
        const a=document.createElement("a")
        a.href=location.pathname+"?static=1&offline=screen"
        a.target='${target}'
        a.textContent="模拟主播大屏"
        document.body.append(a);a.click()
      })()`)
      await until('收到离线链接打开事件',()=>app.run('return h.electron.webContents.getAllWebContents().some(w=>w.getURL().includes("offline=screen"))'))
      await nav('live')
      await nav('baiying')
      await app.run('await h.wait(400)')
      const returned = await read(app)
      console.log('NAV',target,JSON.stringify(returned))
      expect.soft(returned.original).toBe(true)
      expect.soft(returned.path).toBe('?static=1')
      expect.soft(returned.events['load'] ?? 0).toBe(0)
      expect(returned.external).toBe(0)
      expect(await k.problems()).toEqual(clean)
    } finally { await app.close() }
  })
}

it.skipIf(!enabled)('正式读取规则仅含行标识，切到配置再返回检查原页滚轮',async()=>{
  requireBuild()
  const app=await launchApp({env,config:mockConfig()})
  try {
    const k = kit(app)
    await inspect(app)
    // 只把本地模拟页配到正式读取规则，不添加商品、用户、店铺或场次身份。
    await app.run(`
      const host=h.electron.BaseWindow.getAllWindows().find(w=>w.contentView.children.some(v=>v.webContents===h.front))
      host.setOpacity(0); host.setIgnoreMouseEvents(true); host.showInactive()
      const send=h.front.send.bind(h.front)
      h.front.send=(name,msg)=>{
        if (name==='page:setRules') msg.payload={...msg.payload,rules:arg}
        send(name,msg)
      }
    `,BAIYING_RULES.rules)
    await k.switchPage('?variant=real&live=1&static=1&rowKeys=1&listHeight=420&rowHeight=147&count=51',{waitRead:false})
    const row=await until('正式规则取得行标识',async()=>{
      const r=(await k.state()).cart?.[0]
      return r?.pageRowId ? r : undefined
    })
    expect(row.productId).toBeUndefined()
    await k.resume()
    const front=await read(app)
    await app.js('console',"window.wzk.openWindow('config','computer')")
    await until('配置覆盖列表',()=>app.js('console',"window.wzk.getPanels().then(p=>p.top==='config')"))
    await app.run(`
      const end=Date.now()+22000
      while(Date.now()<end && h.events.filter(x=>x==='front.mouseWheel').length<3) await h.wait(150)
    `)
    const under=await read(app)
    const pos=await app.js('page','__mock.listScrollTop()')
    await app.js('navigation',"document.querySelector('[data-nav=live]').click()")
    await app.run('await h.wait(1000)')
    const returned=await read(app)
    console.log('SWEEP',JSON.stringify({front,under,pos,returned,returnPos:await app.js('page','__mock.listScrollTop()')}))
    expect(await k.problems()).toEqual(clean)
    expect.soft(returned.events['front.mouseWheel'] ?? 0).toBe(0)
    expect.soft(pos).toBe(0)
    expect(await app.js('page','__mock.listScrollTop()')).toBe(0)
  } finally { await app.close() }
})
