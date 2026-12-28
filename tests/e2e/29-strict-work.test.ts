import { workPageMinimum } from '../../src/shared/webTabs'
import { expect, it } from 'vitest'
import { BAIYING_RULES } from '../../src/preload/page/defaultRules'
import { join } from 'node:path'
import { launchApp, until, outDir, type App } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

const levels = { F1: 'hint', F2: 'confirm', F3: 'hint' } as const
async function prepare(app: App) {
  const k = kit(app)
  await app.run(`
    const wc = h.need('page')
    const host = h.electron.BaseWindow.getAllWindows().find(w=>w.contentView.children.some(v=>v.webContents===wc))
    host.setOpacity(0); host.setIgnoreMouseEvents(true); host.setContentSize(1024,720); host.showInactive()
    const view = host.contentView.children.find(v=>v.webContents===wc)
    const send = wc.send.bind(wc)
    wc.send = (name, msg) => {
      if (name === 'page:setRules') msg.payload = {...msg.payload, rules:arg}
      if (name === 'page:expectClick' && h.hold && !msg.payload.wheel) {
        h.hold = false
        h.release = () => send(name,msg)
        return
      }
      send(name,msg)
    }
    h.visible = () => view.getVisible()
    h.show = () => h.electron.webContents.getAllWebContents().find(w=>w.getURL().includes('/webTabs/index.html')).executeJavaScript("document.querySelector('#home').click()",true)
    h.actions = []
    const input = wc.sendInputEvent.bind(wc)
    wc.sendInputEvent = e => { h.actions.push([e.type, view.getVisible()]); input(e) }
  `, BAIYING_RULES.rules)
  await k.switchPage('?variant=real&live=1&static=1&rowKeys=1&listHeight=420&rowHeight=147&count=51',{waitRead:false})
  const first = await until('原工作页取得行标识', async () => (await k.state()).cart?.find(r=>r.pageRowId))
  expect(first.productId).toBeUndefined()
  await k.resume()
  return k
}

it.skipIf(!enabled)('普通页面只有拖拽行号，原页隐藏后独立补读和讲解，返回前中止旧点击', {timeout:80000}, async () => {
  requireBuild()
  const app = await launchApp({config: mockConfig({levels,products:[],keepExplain:{enabled:true,intervalSec:10}}),replay:'01:59 欢迎大家'})
  try {
    const k = await prepare(app)
    const read = () => app.js<{complete:boolean;known:number}>('console','window.wzk.getCartRead()')
    const explain = (n: number) => app.js('console', 'window.wzk.explainNow('+n+')')
    await app.js('page', "(()=>{const a=document.createElement('a');a.href='screen.html';a.target='_blank';document.body.append(a);a.click()})()")
    await until('打开大屏并隐藏原页',()=>app.run('return !h.visible()'))
    await until('后台读全 51 件', async () => (await read()).complete && (await read()).known === 51, 38000)
    expect(await explain(8)).toMatchObject({ok:true})
    const first = await k.waitRecent('8 号讲解', r => r.cartIndex === 8 && r.status !== 'executing')
    expect(first).toMatchObject({status:'succeeded'})
    await until('后台续弹一次', async () => (await k.state()).keepExplain?.count === 1, 18000)
    await app.run('h.hold=true')
    expect(await explain(2)).toMatchObject({ok:true})
    await until('等待点击', () => app.run('return !!h.release'))
    await app.run('await h.show()')
    await until('返回原页',()=>app.run('return h.visible()'))
    await app.run('h.release();await h.wait(1000)')
    expect(await app.run('return h.actions.filter(([,visible])=>visible)')).toEqual([])
    expect(await app.js('page','__mock.listScrollTop()')).toBe(0)
    expect(await k.page()).toMatchObject({clicks:2,explaining:8,pops:[8]})
    expect(await app.run('return !!h.find("background")')).toBe(false)
    expect(await k.problems()).toEqual({blocked:[],mainErrors:[],uiErrors:[]})
  } catch (err) {
    const state = await kit(app).state()
    console.log(await app.js('console','window.wzk.getCartRead()'),state.mode,state.alerts.slice(0,2),state.recent.slice(0,2),await app.run('return h.actions?.slice(-4)'))
    throw err
  } finally { await app.close() }
})

it.skipIf(!enabled)('RD-0085：隐藏原页的行都不在可视区、没有东西挡着时，续弹用页面内滚动找回 1 号，不暂停', {timeout:90000}, async () => {
  requireBuild()
  const app = await launchApp({config: mockConfig({levels,products:[],keepExplain:{enabled:true,intervalSec:10}}),replay:'01:59 欢迎大家'})
  try {
    const k = await prepare(app)
    const read = () => app.js<{complete:boolean;known:number}>('console','window.wzk.getCartRead()')
    await app.js('page', "(()=>{const a=document.createElement('a');a.href='screen.html';a.target='_blank';document.body.append(a);a.click()})()")
    await until('打开大屏并隐藏原页',()=>app.run('return !h.visible()'))
    await until('后台读全 51 件', async () => (await read()).complete, 38000)
    expect(await app.js('console', 'window.wzk.explainNow(1)')).toMatchObject({ok:true})
    expect(await k.waitRecent('1 号讲解', r => r.cartIndex === 1 && r.status !== 'executing')).toMatchObject({status:'succeeded'})
    await until('先正常续弹一次', async () => (await k.state()).keepExplain?.count === 1, 18000)
    // 列表换了位置，但页面漏掉了这次滚动、没重画：画出来的行全在可视区外，也没有东西挡着
    const drifted = await app.js<{drawn:number[];inside:number}>('page', `(async () => {
      const box = document.querySelector('.rl-vscroll')
      const frame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
      const drop = e => e.stopImmediatePropagation()
      addEventListener('scroll', drop, true)
      __mock.scrollListTo(1500); box.scrollTop = 4000
      await frame()
      removeEventListener('scroll', drop, true)
      const area = box.getBoundingClientRect()
      const rows = [...box.querySelectorAll('[role="button"][style]')]
      return { drawn: rows.map(r => Number(r.querySelector('input').value)), inside: rows.filter(r => { const b = r.getBoundingClientRect(); return b.bottom > area.top && b.top < area.bottom }).length }
    })()`)
    expect(drifted.drawn).not.toContain(1)
    expect(drifted.inside).toBe(0)
    await until('照样续弹 1 号', async () => (await k.state()).keepExplain?.count === 2, 20000)
    const state = await k.state()
    expect(state.mode).toBe('running')
    expect(state.alerts).toEqual([])
    expect(await k.page()).toMatchObject({clicks:3,explaining:1,pops:[1,1]})
    expect(await app.run("return h.actions.filter(([type,visible])=>visible||type==='mouseWheel')")).toEqual([])
    expect(await k.problems()).toEqual({blocked:[],mainErrors:[],uiErrors:[]})
  } finally { await app.close() }
})

it.skipIf(!enabled)('RD-0087：点击前一刻商品列表空了一下，等它回来照常点一次；一直空着只算这一次没成；真下播才停掉全部', {timeout:90000}, async () => {
  requireBuild()
  const app = await launchApp({config: mockConfig({levels,products:[],keepExplain:{enabled:false,intervalSec:10}}),replay:'01:59 欢迎大家'})
  try {
    const k = await prepare(app)
    await app.js('page', "(()=>{const a=document.createElement('a');a.href='screen.html';a.target='_blank';document.body.append(a);a.click()})()")
    await until('打开大屏并隐藏原页',()=>app.run('return !h.visible()'))
    await until('后台读全 51 件', async () => (await app.js<{complete:boolean}>('console','window.wzk.getCartRead()')).complete, 38000)
    const pull = "window.list=document.querySelector('.rl-vscroll');window.box=list.parentElement;list.remove();true"
    const putBack = 'box.appendChild(list);__mock.scrollListTo(0);true'
    /** 讲 n 号，在按钮已经定位、还没点的那一刻先做 before，再放行 */
    const explainWith = async (n: number, before: string) => {
      const old = (await k.state()).recent.map(r => r.id)
      await app.run('h.release=null;h.hold=true')
      expect(await app.js('console', `window.wzk.explainNow(${n})`)).toMatchObject({ok:true})
      await until(`${n} 号已定位`, () => app.run('return !!h.release'))
      await app.js('page', before)
      await app.run('h.release()')
      return () => k.waitRecent(`${n} 号讲解`, r => !old.includes(r.id) && r.cartIndex === n && r.status !== 'executing')
    }

    const blink = await explainWith(1, pull)
    await app.run('await h.wait(400)')
    await app.js('page', putBack)
    expect(await blink()).toMatchObject({status:'succeeded'})
    expect(await k.page()).toMatchObject({clicks:1,explaining:1})
    expect((await k.state()).alerts).toEqual([])

    const gone = await explainWith(2, pull)
    const failed = await gone()
    expect(failed).toMatchObject({status:'failed'})
    expect(failed.detail).toContain('没读全')
    expect((await k.state()).mode).toBe('running')
    expect(await k.page()).toMatchObject({clicks:1,explaining:1})
    await app.js('page', putBack)
    await until('重新读到 2 号', async () => (await k.state()).cart?.some(r => r.cartIndex === 2))
    expect(await (await explainWith(2, 'true'))()).toMatchObject({status:'succeeded'})
    expect(await k.page()).toMatchObject({clicks:2,explaining:2})
    expect((await k.state()).mode).toBe('running')

    // RD-0086：点之前那一刻按钮往下挪了一点、挪出了屏幕、挪出了列表的边：都按新位置重新找，只点一次
    for (const [n, js] of [
      [3, "document.querySelector('.rl-main').style.marginTop='37px';true"],
      [4, "document.querySelector('.rl-main').style.marginTop='2000px';true"],
      [5, "list.style.height='100px';true"]
    ] as const) {
      expect(await (await explainWith(n, js))()).toMatchObject({status:'succeeded'})
      expect(await k.page()).toMatchObject({clicks:n,explaining:n})
    }

    await explainWith(1, "[...document.querySelectorAll('span')].find(e=>e.textContent==='直播中').textContent='已下播';true")
    await until('真下播：停掉全部', async () => (await k.state()).mode === 'paused')
    await app.run('await h.wait(1000)')
    expect(await k.page()).toMatchObject({clicks:5,explaining:5})
    expect(await app.run('return h.actions.filter(([,visible])=>visible)')).toEqual([])
    expect(await k.problems()).toEqual({blocked:[],mainErrors:[],uiErrors:[]})
  } catch (err) {
    const state = await kit(app).state()
    console.log(state.mode,state.alerts.slice(0,3),state.recent.slice(0,3))
    throw err
  } finally { await app.close() }
})

async function attachCopy(app: App, paired = true) {
  const k = kit(app)
  await k.switchPage(paired ? '?static=1&pair=1' : '?static=1&sync=1')
  await app.run(`
    const home = h.home = h.need('page')
    const host = h.electron.BaseWindow.getAllWindows().find(w=>w.contentView.children.some(v=>v.webContents===home))
    const original = host.contentView.children.find(v=>v.webContents===home)
    host.setOpacity(0);host.setIgnoreMouseEvents(true);host.showInactive()
    await home.executeJavaScript("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))")
    const view = new h.electron.WebContentsView({webPreferences:{
      session:home.session, preload:arg.preload, additionalArguments:['--wzk-browse-only'], contextIsolation:true, sandbox:true
    }})
    const copy = h.copy = view.webContents
    host.contentView.addChildView(view)
    view.setBounds(original.getBounds())
    h.stats = {events:[],comments:0,states:[],cart:0}
    home.on('wzk-browse-status',(_,s)=>h.stats.states.push(s))
    copy.ipc.on('page:comment',()=>h.stats.comments++)
    copy.ipc.on('page:snapshotChanged',(_,s)=>h.stats.cart+=s.cart.length)
    h.user = copy.sendInputEvent.bind(copy)
    copy.sendInputEvent = e => {h.stats.events.push(e.type);h.user(e)}
    const insert = copy.insertText.bind(copy)
    copy.insertText = t => {h.stats.events.push('text');return insert(t)}
    h.original=original
    h.view=view
    h.detach = () => {
      home.emit('wzk-browse-page',null)
      host.contentView.removeChildView(view)
      copy.close()
    }
    home.emit('wzk-browse-page',copy)
    // 此处手工装配双页，工作页与安装版采用相同的最小布局，浏览副本保留主窗原尺寸。
    const rect = original.getBounds()
    original.setBounds({...rect,width:Math.max(rect.width,arg.size.width),height:Math.max(rect.height,arg.size.height)})
    original.setVisible(false)
    home.emit('wzk-work-page-visibility',false)
    await copy.loadURL(home.getURL())
  `, {preload:join(outDir,'preload/page.js'),size:workPageMinimum})
  if (paired) await until('两页身份核实', () => app.run('return h.stats.states.at(-1)==="ready"'))
  await k.resume()
  return k
}

const config = mockConfig({
  levels, keepExplain:{enabled:true,intervalSec:10}, voiceDirectExplain:{enabled:true},
  commentReply:{enabled:true,level:'auto',minIntervalSec:10,maxPerSession:60},
  comments:{answers:[{id:'invoice',keywords:['开票'],answer:'可以备注抬头'}]}
})

it.skipIf(!enabled)('配置页补读期间语音讲解 8 号，续弹和评论只在隐藏原页执行', async () => {
  requireBuild()
  const app = await launchApp({
    config: { ...config, products: [] }, env: { WZK_WINDOW: 'inactive' },
    replay: '00:08 现在讲解8号链接\n01:59 欢迎大家'
  })
  try {
    const k = await prepare(app)
    expect(await k.clickFooter('开播配置')).toBe(true)
    await until('配置打开原页隐藏', () => app.run('return !h.visible()'))
    const first = await k.waitRecent('语音讲解 8 号', r => r.kind === 'explain' && r.status !== 'executing', 18000)
    expect(first).toMatchObject({ cartIndex: 8, status: 'succeeded', reason: { type: 'voice' } })
    await app.js('page', '__mock.addComment("观众","能开票吗")')
    await k.waitRecent('回复', r => r.kind === 'replyComment' && r.status === 'succeeded')
    await until('后台续弹', async () => (await k.state()).keepExplain?.count === 1, 18000)
    expect(await k.page()).toMatchObject({ clicks: 2, explaining: 8, pops: [8], replies: ['可以备注抬头'] })
    expect(await app.run('return h.actions.filter(([,visible])=>visible)')).toEqual([])
    expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  } finally { await app.close() }
})

it.skipIf(!enabled)('同场浏览副本没有商品、评论或自动输入，原页首讲、回复和续弹各一次', {timeout:60000}, async () => {
  requireBuild()
  const app = await launchApp({config,replay:'00:12 现在讲解8号链接\n01:59 欢迎大家'})
  try {
    const k = await attachCopy(app)
    await app.run(`
      await h.copy.executeJavaScript("window.list = document.querySelector('.ls_77a'); list.scrollTop=60; __mock.hostBox().focus(); __mock.hostBox().value='人工草稿'; true")
      h.cursor=h.electron.screen.getCursorScreenPoint()
      h.top=await h.copy.executeJavaScript('list.scrollTop')
    `)
    const first = await k.waitRecent('首讲',r=>r.kind==='explain' && r.status!=='executing',18000)
    expect(first).toMatchObject({cartIndex:8,status:'succeeded'})
    await app.run(`
      for (const wc of [h.home,h.copy]) await wc.executeJavaScript('__mock.addComment("观众","能开票吗")')
    `)
    await k.waitRecent('回复',r=>r.kind==='replyComment' && r.status==='succeeded',15000)
    await until('续弹',async ()=>(await k.state()).keepExplain?.count === 1,18000)
    const stats = await app.run(`
      return {...h.stats, motion:JSON.stringify(h.cursor)===JSON.stringify(h.electron.screen.getCursorScreenPoint()),
        work:await h.home.executeJavaScript('[__mock.state.clicks,__mock.state.pops,__mock.state.replies]'),
        view:await h.copy.executeJavaScript('[__mock.state.clicks,__mock.state.explaining,__mock.state.replies,document.activeElement===__mock.hostBox(),__mock.hostBox().value,list.scrollTop]'),top:h.top}
    `)
    console.log('浏览副本',stats)
    expect(stats).toMatchObject({events:[],comments:0,cart:0,work:[2,[8],['可以备注抬头']],view:[0,8,[],true,'人工草稿',60],top:60})
    expect(await k.problems()).toEqual({blocked:[],mainErrors:[],uiErrors:[]})
  } catch(err) {
    const s=await kit(app).state()
    console.log(s.mode,s.alerts.slice(0,2),s.recent.slice(0,3),await app.run('return h.stats'))
    throw err
  } finally { await app.run('h.detach?.()'); await app.close() }
})

it.skipIf(!enabled)('没有跨页标识也自动就绪，切回保留绑定，断网重连后不自己恢复',async()=>{
  requireBuild()
  const app = await launchApp({config:mockConfig({levels}),replay:'01:59 欢迎大家'})
  try {
    const k=await attachCopy(app,false)
    const status=()=>app.run('return h.stats.states.at(-1)')
    await until('自动就绪',async()=>await status()==='ready')
    await app.run(`
      h.home.emit('wzk-work-page-visibility',true)
      h.original.setVisible(true);h.view.setVisible(false)
      h.original.setVisible(false);h.home.emit('wzk-work-page-visibility',false);h.view.setVisible(true)
    `)
    expect(await status()).toBe('ready')
    await app.js('console','window.wzk.explainNow(8)')
    await k.waitRecent('就绪后只点一次',r=>r.cartIndex===8 && r.status==='succeeded')
    expect(await app.run('return h.home.executeJavaScript("__mock.state.clicks")')).toBe(1)
    await app.run(`await h.copy.executeJavaScript("window.dispatchEvent(new Event('offline'))")`)
    await until('断网失效',async()=>await status()==='paused' && (await k.state()).mode==='paused')
    await app.run(`
      await h.copy.executeJavaScript("window.dispatchEvent(new Event('online'))")
      await h.wait(400)
    `)
    expect(await status()).toBe('paused')
    expect(await app.run('return h.stats.states')).toEqual(['checking','ready','paused'])
  } finally { await app.run('h.detach?.()'); await app.close() }
})

for (const trigger of ['人工回复','人工切品','换场'] as const) {
  it.skipIf(!enabled)(trigger+'取消已排队的操作，之后不补发',async()=>{
    requireBuild()
    // 人工回复/人工切品验证关闭覆盖开关（overrideManualWhileRunning: false）的传统护栏；换场在默认开启覆盖（true）下也必须立刻暂停
    const app=await launchApp({config: { ...config, overrideManualWhileRunning: trigger === '换场' }, replay:'01:59 欢迎大家'})
    try {
      const k=await attachCopy(app)
      if (trigger==='人工回复') {
        await k.untilUptime(10)
        await app.run(`
          const send=h.home.send.bind(h.home)
          h.home.send=(name,msg)=>{
            if(name==='page:expectClick' && msg.payload.keys) {h.release=()=>send(name,msg);return}
            send(name,msg)
          }
          await h.home.executeJavaScript('__mock.addComment("观众","能开票吗")')
        `)
        await until('等待发送回车',()=>app.run('return !!h.release'),14000)
        await app.run(`
          await h.copy.executeJavaScript("__mock.replyBox().focus();__mock.replyBox().value='已人工回复'")
          h.user({type:'keyDown',keyCode:'Enter'});h.user({type:'keyUp',keyCode:'Enter'})
        `)
      } else {
        await app.run(`
          const send=h.home.send.bind(h.home)
          h.home.send=(name,msg)=>{
            if(name==='page:expectClick'&&!msg.payload.wheel){h.release=()=>send(name,msg);return}
            send(name,msg)
          }
        `)
        expect(await app.js('console','window.wzk.explainNow(8)')).toMatchObject({ok:true})
        await until('点击已登记',async()=>{
          if (await app.run('return !!h.release')) return true
          const s=await k.state()
          if (s.mode==='paused') throw Error(JSON.stringify([s.mode,s.recent[0]?.detail,s.alerts[0]?.message]))
          return false
        })
        if(trigger==='人工切品') await app.run(`
          const pt=await h.copy.executeJavaScript(\`(()=>{const el=[...document.querySelectorAll('button')].filter(b=>b.textContent==='讲解')[1];el.scrollIntoView({block:'center'});const r=el.getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()\`)
          for (const type of ['mouseDown','mouseUp']) h.user({type,...pt,button:'left',clickCount:1})
        `)
        else await app.run(`await h.copy.executeJavaScript("document.documentElement.dataset.roomId='other'")`)
      }
      await until('人工优先或换场暂停',async()=>(await k.state()).mode==='paused')
      await app.run("h.release();await h.wait(650)")
      expect(await app.run('return h.stats.states.at(-1)')).toBe('paused')
      expect(await app.run('return h.home.executeJavaScript("[__mock.state.clicks,__mock.state.replies]")')).toEqual([0,[]])
      if(trigger==='人工回复') expect(await app.run('return h.copy.executeJavaScript("__mock.state.replies")')).toEqual(['已人工回复'])
      if(trigger==='人工切品') expect(await app.run('return h.home.executeJavaScript("__mock.state.explaining")')).toBe(2)
    } finally {await app.run('h.detach?.()');await app.close()}
  })
}

it.skipIf(!enabled)('默认工作页不能借用可见页讲解，隐藏后也不能执行无法核实的改价或发放', async () => {
  requireBuild()
  const app = await launchApp({
    config: mockConfig({
      levels: { F1: 'confirm', F2: 'confirm', F3: 'confirm' },
      timeline: [
        { id:'bag', name:'开场福袋', enabled:true, trigger:{type:'atMinute',minute:13}, action:{kind:'grantLuckyBag',targetName:'开场福袋'} },
        { id:'sale', name:'3 号秒杀', enabled:true, trigger:{type:'atMinute',minute:13}, action:{kind:'flashStart',productId:'10003',toPrice:99,toStock:20,durationMinutes:1} }
      ]
    }),
    replay: '01:59 欢迎大家'
  })
  try {
    const k = kit(app)
    await k.recordInput()
    await k.setLiveElapsed(9*60)
    await k.resume()
    expect(await app.js('console','window.wzk.explainNow(3)')).toMatchObject({ok:true})
    const explain = await k.waitRecent('可见页拒绝讲解',r=>r.kind==='explain' && r.status!=='executing')
    expect(explain.status).toBe('failed')
    expect(explain.detail).toContain('后台运行')
    await app.js('page', "(()=>{const a=document.createElement('a');a.href='screen.html';a.target='_blank';document.body.append(a);a.click()})()")
    await until('原工作页已隐藏',()=>app.run<boolean>(`
      const page=h.need('page')
      return h.electron.BaseWindow.getAllWindows().some(w=>w.contentView.children.some(v=>v.webContents===page&&!v.getVisible()))
    `))
    await k.setLiveElapsed(12*60+58)
    for (const kind of ['grantLuckyBag','flashStart']) {
      const action=await k.waitPending(kind,r=>r.kind===kind)
      await k.confirm(action)
      const result=await k.waitRecent(kind,r=>r.id===action.id&&r.status!=='executing')
      expect(result.status).toBe('failed')
      expect(result.detail).toContain('后台无法安全核对')
    }
    expect(await k.inputs()).toEqual([])
    expect((await k.page()).clicks).toBe(0)
    expect(await k.problems()).toEqual({blocked:[],mainErrors:[],uiErrors:[]})
  } finally { await app.close() }
})

it.skipIf(!enabled)('RD-0058：1124×773 默认视口隐藏工作页自动扩宽至容纳百应右侧按钮，6 号代点与 1 号续弹不暂停并还原原页尺寸', { timeout: 80000 }, async () => {
  requireBuild()
  const app = await launchApp({
    config: mockConfig({ levels, products: [], keepExplain: { enabled: true, intervalSec: 10 } }),
    replay: '01:59 欢迎大家'
  })
  try {
    const k = kit(app)
    await app.run(`
      const wc = h.need('page')
      const host = h.electron.BaseWindow.getAllWindows().find(w=>w.contentView.children.some(v=>v.webContents===wc))
      host.setOpacity(0); host.setIgnoreMouseEvents(true); host.setContentSize(1544, 875); host.showInactive()
      const view = host.contentView.children.find(v=>v.webContents===wc)
      const send = wc.send.bind(wc)
      wc.send = (name, msg) => {
        if (name === 'page:setRules') msg.payload = {...msg.payload, rules: arg}
        send(name, msg)
      }
      h.view = view
      h.visible = () => view.getVisible()
      h.show = () => h.electron.webContents.getAllWebContents().find(w=>w.getURL().includes('/webTabs/index.html')).executeJavaScript("document.querySelector('#home').click()", true)
      h.actions = []
      const input = wc.sendInputEvent.bind(wc)
      wc.sendInputEvent = e => { h.actions.push([e.type, view.getVisible()]); input(e) }
    `, BAIYING_RULES.rules)
    await k.switchPage('?variant=real&live=1&static=1&rowKeys=1&listHeight=420&rowHeight=96&count=10', { waitRead: false })
    await until('原工作页取得行标识', async () => (await k.state()).cart?.find(r => r.pageRowId))
    // 复现真实百应桌面行宽：视口 1124×773 时右侧按钮落在 x≈1300（超出 1124 与 1280），扩至 1500 后完整落入视口内
    await app.js('page', `(() => {
      const style = document.createElement('style')
      style.textContent = '.rl-body { width: 1390px; min-width: 1390px; } .rl-list [role="button"] { width: 970px; min-width: 970px; }'
      document.head.append(style)
      return true
    })()`)
    const beforeBounds = await app.run<{ width: number; height: number }>('return h.view.getBounds()')
    expect(beforeBounds.width).toBe(1124)
    expect(beforeBounds.height).toBe(773)
    const beforeRect = await app.js<{ x: number; right: number }>('page', `(() => {
      const btn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === '讲解' && b.closest('[role="button"]')?.querySelector('input')?.value === '6')
      const r = btn.getBoundingClientRect()
      return { x: Math.round(r.x), right: Math.round(r.right) }
    })()`)
    expect(beforeRect.right).toBeGreaterThan(1124)

    await k.resume()
    // 切到业务标签隐藏原页
    await app.js('page', "(()=>{const a=document.createElement('a');a.href='screen.html';a.target='_blank';document.body.append(a);a.click()})()")
    await until('打开大屏并隐藏原页', () => app.run('return !h.visible()'))
    const hiddenBounds = await app.run<{ width: number; height: number }>('return h.view.getBounds()')
    expect(hiddenBounds.width).toBeGreaterThanOrEqual(1500)
    expect(hiddenBounds.height).toBeGreaterThanOrEqual(800)

    // 操作台代点 6 号讲解：必须命中成功、不暂停
    expect(await app.js('console', 'window.wzk.explainNow(6)')).toMatchObject({ ok: true })
    const r6 = await k.waitRecent('6 号讲解', r => r.cartIndex === 6 && r.kind === 'explain' && r.status !== 'executing', 15000)
    expect(r6).toMatchObject({ status: 'succeeded' })
    expect((await k.state()).mode).toBe('running')

    // 切到 1 号并验证 1 号持续讲解续弹成功、不暂停
    expect(await app.js('console', 'window.wzk.explainNow(1)')).toMatchObject({ ok: true })
    const r1 = await k.waitRecent('1 号讲解', r => r.cartIndex === 1 && r.kind === 'explain' && r.status !== 'executing', 15000)
    expect(r1).toMatchObject({ status: 'succeeded' })
    await until('1 号后台续弹成功', async () => (await k.state()).keepExplain?.count === 1, 18000)
    expect((await k.state()).mode).toBe('running')
    expect(await k.page()).toMatchObject({ explaining: 1, pops: [1] })

    // 返回原页后恢复 1124×773 前台浏览尺寸，且期间前台可见态 0 次自动输入
    await app.run('await h.show()')
    await until('返回原页', () => app.run('return h.visible()'))
    const afterBounds = await app.run<{ width: number; height: number }>('return h.view.getBounds()')
    expect(afterBounds).toEqual(beforeBounds)
    expect(await app.run('return h.actions.filter(([, visible]) => visible)')).toEqual([])
    expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  } finally { await app.close() }
})

it.skipIf(!enabled)('RD-0058：超宽横向滚动容器隐藏页可安全滚入点击并完整还原横纵向滚动，不可横向滚动时严格拒点', { timeout: 80000 }, async () => {
  requireBuild()
  const app = await launchApp({
    config: mockConfig({ levels, products: [], keepExplain: { enabled: false, intervalSec: 10 } }),
    replay: '01:59 欢迎大家'
  })
  try {
    const k = kit(app)
    await app.run(`
      const wc = h.need('page')
      const host = h.electron.BaseWindow.getAllWindows().find(w=>w.contentView.children.some(v=>v.webContents===wc))
      host.setOpacity(0); host.setIgnoreMouseEvents(true); host.setContentSize(1544, 875); host.showInactive()
      const view = host.contentView.children.find(v=>v.webContents===wc)
      const send = wc.send.bind(wc)
      wc.send = (name, msg) => {
        if (name === 'page:setRules') msg.payload = {...msg.payload, rules: arg}
        send(name, msg)
      }
      h.view = view
      h.visible = () => view.getVisible()
      h.show = () => h.electron.webContents.getAllWebContents().find(w=>w.getURL().includes('/webTabs/index.html')).executeJavaScript("document.querySelector('#home').click()", true)
      h.actions = []
      const input = wc.sendInputEvent.bind(wc)
      wc.sendInputEvent = e => { h.actions.push([e.type, view.getVisible()]); input(e) }
    `, BAIYING_RULES.rules)
    await k.switchPage('?variant=real&live=1&static=1&rowKeys=1&listHeight=420&rowHeight=96&count=12', { waitRead: false })
    await until('原工作页取得行标识', async () => (await k.state()).cart?.find(r => r.pageRowId))
    // 构造即便在 1500px 宽下仍横向溢出的内层横向滚动容器（初始 scrollLeft=60, 列表 scrollTop=100）
    await app.js('page', `(() => {
      const style = document.createElement('style')
      style.id = 'rd58-hscroll'
      style.textContent = '.rl-list { overflow-x: auto !important; max-width: 900px !important; } .rl-vscroll { width: 1750px !important; min-width: 1750px !important; } .rl-list [role="button"] { width: 1720px !important; min-width: 1720px !important; }'
      document.head.append(style)
      const list = document.querySelector('.rl-list')
      list.scrollLeft = 60
      __mock.scrollListTo(100)
      return true
    })()`)
    await k.resume()
    await app.js('page', "(()=>{const a=document.createElement('a');a.href='screen.html';a.target='_blank';document.body.append(a);a.click()})()")
    await until('打开大屏并隐藏原页', () => app.run('return !h.visible()'))

    // 确认隐藏页下 6 号按钮初始确实落在视口右侧外，然后触发讲解应能安全横向滚入并成功点击
    expect(await app.js('console', 'window.wzk.explainNow(6)')).toMatchObject({ ok: true })
    const r6 = await k.waitRecent('超宽容器 6 号讲解', r => r.cartIndex === 6 && r.kind === 'explain' && r.status !== 'executing', 15000)
    expect(r6).toMatchObject({ status: 'succeeded' })
    expect((await k.page()).explaining).toBe(6)

    // 返回原页前必须还原横向 scrollLeft=60 与纵向 scrollTop=100
    await app.run('await h.show()')
    await until('返回原页', () => app.run('return h.visible()'))
    expect(await app.js('page', '[document.querySelector(".rl-list").scrollLeft, __mock.listScrollTop()]')).toEqual([60, 100])
    expect(await app.run('return h.actions.filter(([, visible]) => visible)')).toEqual([])

    // 高缩放 1.25（CSS 视口 1200px < 1390px 百应行宽）+ 浏览副本就绪：隐藏原页可横向滚入命中并零输入打到浏览副本
    await app.js('page', `(() => {
      document.getElementById('rd58-hscroll').textContent = '.rl-body { width: 1390px; min-width: 1390px; } .rl-list [role="button"] { width: 970px; min-width: 970px; }'
      window.scrollTo(0, 0)
      __mock.scrollListTo(0)
      return true
    })()`)
    await app.run(`
      const wc = h.home = h.need('page')
      wc.setZoomFactor(1.25)
      h.bar = h.electron.webContents.getAllWebContents().find(w=>w.getURL().includes('/webTabs/index.html'))
      h.browseInputs = []
      wc.on('wzk-browse-page', copy => {
        if (!copy) return
        h.copy = copy
        const send = copy.sendInputEvent.bind(copy)
        copy.sendInputEvent = e => { h.browseInputs.push(e.type); send(e) }
      })
    `)
    await until('后台运行按钮可用', () => app.run("return h.bar.executeJavaScript(\"!document.querySelector('#browse').hidden\", true)"))
    await app.run("return h.bar.executeJavaScript(\"document.querySelector('#browse').click()\", true)")
    await until('后台就绪', () => app.run("return h.bar.executeJavaScript(\"document.querySelector('#browse').textContent.includes('后台就绪')\", true)"))
    expect(await app.js('console', 'window.wzk.explainNow(4)')).toMatchObject({ ok: true })
    const r4 = await k.waitRecent('高缩放浏览副本下 4 号讲解', r => r.cartIndex === 4 && r.kind === 'explain' && r.status !== 'executing', 15000)
    expect(r4, JSON.stringify(r4)).toMatchObject({ status: 'succeeded' })
    expect(await app.run('return h.home.executeJavaScript("__mock.state.explaining")')).toBe(4)
    expect(await app.run('return h.copy.executeJavaScript("__mock.state.clicks")')).toBe(0)
    expect(await app.run('return h.browseInputs')).toEqual([])
    await app.run("return h.bar.executeJavaScript(\"[...document.querySelectorAll('.tab button:last-child')].at(-1)?.click(); document.querySelector('#home').click()\", true)")
    await until('关闭浏览副本并回到原页', () => app.run('return h.visible()'))
    expect(await app.js('page', '[document.scrollingElement.scrollLeft, __mock.listScrollTop()]')).toEqual([0, 0])
    await app.run("h.home.setZoomFactor(1)")

    // 切换为不可横向滚动（overflow-x: clip 禁止脚本与用户横向滚动），按钮仍在视口外：必须严格拒点（clicks 不增加）；
    // RD-0081 默认接管覆盖模式下，单次按钮不在屏幕内仅单条失败拒点，不误退出接管
    const clicksBefore = (await k.page()).clicks
    await app.js('page', `(() => {
      document.getElementById('rd58-hscroll').textContent = 'html, body { overflow-x: clip !important; } .rl-list { overflow-x: clip !important; max-width: 900px !important; } .rl-vscroll { width: 1750px !important; min-width: 1750px !important; } .rl-list [role="button"] { width: 1720px !important; min-width: 1720px !important; }'
      document.querySelector('.rl-list').scrollLeft = 0
      return true
    })()`)
    await app.js('page', "(()=>{const a=document.createElement('a');a.href='screen.html';a.target='_blank';document.body.append(a);a.click()})()")
    await until('再次隐藏原页', () => app.run('return !h.visible()'))
    expect(await app.js('console', 'window.wzk.explainNow(2)')).toMatchObject({ ok: true })
    const r2 = await k.waitRecent('不可横向滚动时严格拒点', r => r.cartIndex === 2 && r.kind === 'explain' && r.status !== 'executing', 15000)
    expect(r2.status).toBe('failed')
    expect(r2.detail).toContain('不在屏幕内')
    expect((await k.page()).clicks).toBe(clicksBefore)
    expect((await k.state()).mode).toBe('running')
  } finally { await app.close() }
})
