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

it.skipIf(!enabled)('没有跨页标识仅确认当前一对，切回保留绑定，断网重连旧确认不能补发',async()=>{
  requireBuild()
  const app = await launchApp({config:mockConfig({levels}),replay:'01:59 欢迎大家'})
  try {
    const k=await attachCopy(app,false)
    const status=()=>app.run('return h.stats.states.at(-1)')
    await until('可确认',async()=>await status()==='confirmable')
    await app.js('console','window.wzk.explainNow(3)')
    await k.waitRecent('确认前停手',r=>r.cartIndex===3 && r.status==='failed')
    await app.run('h.home.emit("wzk-browse-confirm",h.home)')
    expect(await status()).toBe('confirmable')
    await app.run('h.home.emit("wzk-browse-confirm",h.copy)')
    await until('同场',async()=>await status()==='ready')
    await app.run(`
      h.home.emit('wzk-work-page-visibility',true)
      h.original.setVisible(true);h.view.setVisible(false)
      h.original.setVisible(false);h.home.emit('wzk-work-page-visibility',false);h.view.setVisible(true)
    `)
    expect(await status()).toBe('ready')
    await app.js('console','window.wzk.explainNow(8)')
    await k.waitRecent('确认后只点一次',r=>r.cartIndex===8 && r.status==='succeeded')
    expect(await app.run('return h.home.executeJavaScript("__mock.state.clicks")')).toBe(1)
    await app.run(`await h.copy.executeJavaScript("window.dispatchEvent(new Event('offline'))")`)
    await until('断网失效',async()=>await status()==='paused' && (await k.state()).mode==='paused')
    await app.run(`
      await h.copy.executeJavaScript("window.dispatchEvent(new Event('online'))")
      h.home.emit('wzk-browse-confirm', h.copy)
      await h.wait(400)
    `)
    expect(await status()).toBe('paused')
    expect(await app.run('return h.stats.states')).toEqual(['checking','confirmable','checking','ready','paused'])
  } finally { await app.run('h.detach?.()'); await app.close() }
})

for (const trigger of ['人工回复','人工切品','换场'] as const) {
  it.skipIf(!enabled)(trigger+'取消已排队的操作，迟到确认不补发',async()=>{
    requireBuild()
    const app=await launchApp({config,replay:'01:59 欢迎大家'})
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
      await app.run("h.home.emit('wzk-browse-confirm',h.copy);h.release();await h.wait(650)")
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
