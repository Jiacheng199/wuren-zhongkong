import { expect, it } from 'vitest'
import { launchApp, until } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

it.skipIf(!enabled)('4 号续弹后列表临时消失，恢复后优先讲 5 号，补读不中断切品', { timeout: 90000 }, async () => {
  requireBuild()
  const app = await launchApp({
    config: mockConfig({
      levels: { F1: 'hint', F2: 'confirm', F3: 'hint' },
      voiceDirectExplain: { enabled: true }, keepExplain: { enabled: true, intervalSec: 10 }
    }),
    replay: '00:12 现在讲解4号链接\n00:30 现在讲解5号链接\n01:40 欢迎大家'
  })
  const k = kit(app)
  const read = () => app.js<{known:number; complete:boolean}>('console', 'window.wzk.getCartRead()')
  const back = () => app.run('return h.js("background","[__mock.state.clicks,__mock.state.pops,__mock.state.explaining]")')
  try {
    await app.run(`
      const home=h.need('page')
      const host=h.electron.BaseWindow.getAllWindows().find(w=>w.contentView.children.some(v=>v.webContents===home))
      host.setOpacity(0); host.setIgnoreMouseEvents(true); host.showInactive()
      h.ev=[]
      for(const name of ['did-start-loading','did-stop-loading','did-finish-load','did-navigate-in-page','wzk-work-page-visibility'])home.on(name,()=>h.ev.push([Date.now(),name]))
      home.ipc.on('page:snapshotChanged',(_,s)=>h.ev.push([Date.now(),s.page,s.live,s.cart.length,s.currentExplainCartIndex,s.cart[0]?.cartIndex,s.cartPartial,s.missing.slice(0,2)]))
    `)
    await k.switchPage('?variant=real&live=1&pair=1&static=1&listHeight=420&count=54', { waitRead: false })
    await app.js('page', 'window.moves=0; window.browse=setInterval(()=>__mock.scrollListTo((++moves*97)%1100),160); true')
    await k.resume()
    const waitVoice = (n: number) => k.waitRecent('语音首讲 ' + n, r => r.kind === 'explain' && r.cartIndex === n && r.status !== 'executing', 22000)
    expect(await waitVoice(4)).toMatchObject({status: 'succeeded', reason: {type:'voice'}})
    await until('4 号续弹', async () => (await k.state()).keepExplain?.count === 1, 18000)
    expect(await back()).toEqual([2,[4],4])
    await app.js('page', "window.list=document.querySelector('.rl-vscroll'); window.parentBox=list.parentElement; list.remove(); true")
    await until('列表丢失，旧目录撤销', async () => (await read()).known === 0)
    expect(await back()).toEqual([2,[4],4])
    await app.js('page', 'parentBox.appendChild(list); __mock.scrollListTo(0); true')
    await until('重新读取商品', async () => (await read()).known > 0)
    expect(await waitVoice(5)).toMatchObject({status:'succeeded',reason:{type:'voice'}})
    expect(await back()).toEqual([3,[4],5])
    await until('5 号续弹', async () => (await k.state()).keepExplain?.count === 1, 18000)
    expect(await back()).toEqual([4,[4,5],5])
    expect(await k.page()).toMatchObject({clicks:0,pops:[]})
    expect(await app.js('page','moves')).toBeGreaterThan(100)
    await until('完整补读 54 件', async () => { const s=await read(); return s.complete && s.known === 54 }, 38000)
    expect(await k.problems()).toEqual({blocked:[],mainErrors:[],uiErrors:[]})
  } catch (error) {
    const s = await k.state()
    console.log(await k.uptime(),await read(),await back().catch(()=>null),s.mode,s.alerts.slice(-2),s.recent.slice(0,2))
    throw error
  } finally {const state=await kit(app).state();console.log('after',state.mode,state.alerts.slice(-2),await app.js('console','window.wzk.getCartRead()'),await app.run('return h.ev.slice(-12)')); await app.close() }
})

it.skipIf(!enabled)('4 号到期时列表仍不可用，不盲点，恢复后只执行新的 5 号口令', async () => {
  requireBuild()
  const app = await launchApp({
    config: mockConfig({
      levels: { F1: 'hint', F2: 'confirm', F3: 'hint' },
      voiceDirectExplain: { enabled: true }, keepExplain: { enabled: true, intervalSec: 10 }
    }),
    replay: '00:08 现在讲解4号链接\n00:30 现在讲解5号链接\n01:10 欢迎大家'
  })
  try {
    const k = kit(app)
    await app.run(`
      const home=h.need('page')
      const host=h.electron.BaseWindow.getAllWindows().find(w=>w.contentView.children.some(v=>v.webContents===home))
      host.setOpacity(0); host.setIgnoreMouseEvents(true); host.showInactive()
      h.ev=[]
      for(const name of ['did-start-loading','did-stop-loading','did-finish-load','did-navigate-in-page','wzk-work-page-visibility'])home.on(name,()=>h.ev.push([Date.now(),name]))
      home.ipc.on('page:snapshotChanged',(_,s)=>h.ev.push([Date.now(),s.page,s.live,s.cart.length,s.currentExplainCartIndex,s.cart[0]?.cartIndex,s.cartPartial,s.missing.slice(0,2)]))
    `)
    await k.switchPage('?pair=1&static=1')
    await k.resume()
    const voice = (n: number) => k.waitRecent('讲解 ' + n, r => r.kind === 'explain' && r.cartIndex === n && r.status !== 'executing', 23000)
    expect(await voice(4)).toMatchObject({ status: 'succeeded', reason: { type: 'voice' } })
    await app.run(`
      h.seenClicks = []
      const observe = wc => {
        const send = wc.sendInputEvent.bind(wc)
        wc.sendInputEvent = e => { if (e.type === 'mouseDown') h.seenClicks.push(wc.isOffscreen()); send(e) }
      }
      observe(h.need('background'))
      h.electron.app.on('web-contents-created', (_, wc) => { if (wc.isOffscreen()) observe(wc) })
    `)
    await app.js('page', "window.list=document.querySelector('.ls_77a'); window.holder=list.parentElement; list.remove(); true")
    await until('旧目录清空', () => app.js('console', 'window.wzk.getCartRead().then(s=>s.known===0)'))
    await k.untilUptime(23)
    expect(await app.run('return h.seenClicks')).toEqual([])
    const paused = (await k.state()).mode === 'paused'
    console.log('列表丢失时是否暂停', paused)
    await app.js('page', 'holder.appendChild(list); true')
    console.log('DOM',await app.js('page','[document.querySelectorAll(".ls_77a").length,list.isConnected,list.children.length,document.visibilityState]'))
    await until('列表恢复', () => app.js('console', 'window.wzk.getCartRead().then(s=>s.known===12)'))
    if (paused) await k.resume()
    expect(await voice(5)).toMatchObject({ status: 'succeeded', reason: { type: 'voice' } })
    expect(await app.run('return h.seenClicks')).toEqual([true])
    expect(await k.page()).toMatchObject({ clicks: 0, explaining: 5, pops: [] })
    expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  } finally {const state=await kit(app).state();console.log('after',state.mode,state.alerts.slice(-2),await app.js('console','window.wzk.getCartRead()'),await app.run('return h.ev.slice(-12)')); await app.close() }
})
