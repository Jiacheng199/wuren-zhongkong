import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { launchApp, until, type App } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

// BaseWindow 没有 capturePage，按真实布局采集本次模拟窗口内各 WebContentsView。
async function capture(app: App, name: string) {
  const folder = process.env['WZK_TAB_SHOTS']
  if (!folder) return
  const image = await app.run<string>(`
    const {width,height} = h.host.contentView.getBounds()
    const data = Buffer.alloc(width * height * 4)
    await h.wait(400)
    for (const view of h.host.contentView.children) {
      const wc = view.webContents
      if (!wc || wc.isOffscreen() || !view.getVisible()) continue
      const r = view.getBounds()
      const img = await wc.capturePage()
      const bytes = img.resize({width:r.width,height:r.height}).toBitmap()
      for(let y = 0; y < r.height; y++) bytes.copy(data, ((r.y+y)*width+r.x)*4, y*r.width*4, (y+1)*r.width*4)
    }
    return h.electron.nativeImage.createFromBitmap(data,{width,height}).toPNG().toString('base64')
  `)
  writeFileSync(join(folder, name + '.png'), Buffer.from(image,'base64'))
}

it.skipIf(!enabled)('百应网页标签保留工作页，支持跳转与历史，辅助页没有控制权限', {timeout:60000}, async () => {
  requireBuild()
  const app = await launchApp({config:mockConfig(),replay:'01:59 欢迎大家'})
  try {
    const k = kit(app)
    await k.switchPage('?static=1')
    await app.run(`
      h.home = h.need('page')
      h.host = h.electron.BaseWindow.getAllWindows().find(w=>w.contentView.children.some(v=>v.webContents===h.home))
      h.host.setOpacity(0)
      h.host.setIgnoreMouseEvents(true)
      h.host.setContentSize(1400,800)
      h.host.showInactive()
      await h.wait(650)
      h.bar = h.electron.webContents.getAllWebContents().find(w=>w.getURL().includes('/webTabs/index.html'))
      h.screen = () => h.electron.webContents.getAllWebContents().filter(w=>w.getURL().includes('/zhongkong/screen.html'))
      h.view = h.host.contentView.children.find(v=>v.webContents===h.home)
      h.transitions = []
      h.home.on('wzk-work-page-visibility', (visible,waitUntil)=>{
        h.transitions.push([visible,h.view.getVisible()])
        if (visible && h.delay) waitUntil(new Promise(resolve=>{h.release=resolve}))
      })
      h.click = selector => h.bar.executeJavaScript('document.querySelector('+JSON.stringify(selector)+').click()',true)
    `)
    const bar = <T = boolean>(code:string) => app.run<T>('return h.bar.executeJavaScript(arg,true)',code)
    const click = (selector:string) => app.run('return h.click(arg)', selector)
    const count = async (n:number) => until('业务标签数 ' + n, () => bar('document.querySelectorAll(".tab").length === ' + n))
    await app.js('page', `(() => {
      const field=document.querySelector('textarea[placeholder^=回复观众]')
      field.id='draft'; field.value='未提交的备注'
      const list=document.querySelector('.ls_77a')
      list.style.maxHeight='240px'; list.style.overflow='auto'; list.scrollTop=100
      const a=document.createElement('a'); a.href='screen.html'; a.target='_blank'; a.textContent='主播大屏'; a.id='screen'
      document.body.append(a); a.click()
    })()`)
    await count(1)
    await until('主播大屏标题',()=>bar("document.querySelector('.tab')?.title==='主播大屏'"))
    expect(await app.run(`
      const child=h.screen()[0]
      return [child.session===h.home.session, await child.executeJavaScript('[typeof window.wzk, typeof require, typeof process]'),
        child.ipc.listenerCount('page:comment'),child.ipc.listenerCount('page:snapshotChanged'),child.isOffscreen()]
    `)).toEqual([true,['undefined','undefined','undefined'],0,0,false])
    const hidden = await app.run(`
      const v = h.host.contentView.children.find(v=>v.webContents===h.home)
      await h.js('page','window.framesSeen=0; requestAnimationFrame(function beat(){framesSeen++; requestAnimationFrame(beat)}); __mock.setOnline(1276)')
      await h.wait(1300)
      return [v.getVisible(),h.home.isFocused(),await h.js('page','framesSeen'),await h.js('console','window.wzk.getState().then(s=>s.onlineCount)')]
    `)
    expect(await app.run('return h.view.getBounds().width')).toBeGreaterThanOrEqual(1280)
    expect(await app.run('return h.view.getBounds().width > h.host.contentView.children.find(v=>v.webContents===h.bar).getBounds().width')).toBe(true)
    console.log('隐藏工作页',hidden)
    expect(hidden).toEqual([false,false,expect.any(Number),1276])
    expect((hidden as number[])[2]).toBeGreaterThan(2)
    await app.run('await h.screen()[0].executeJavaScript(\'document.querySelector("a").click()\',true)')
    await until('明细',()=>bar("document.querySelector('.tab').title==='商品明细' && !document.querySelector('#back').disabled"))
    await click('#back')
    await until('后退',()=>bar("document.querySelector('.tab').title==='主播大屏' && !document.querySelector('#forward').disabled"))
    await click('#forward')
    await until('前进',()=>bar("document.querySelector('.tab').title==='商品明细'"))
    await click('#reload')
    await until('刷新',()=>app.run('return !h.screen()[0].isLoading()'))
    await app.js('navigation', "document.querySelector('[data-nav=recap]').click()")
    await until('切到复盘',()=>app.run('return !h.host.contentView.children.find(v=>v.webContents===h.bar).getVisible()'))
    await app.js('navigation', "document.querySelector('[data-nav=live]').click()")
    await until('切回原标签',()=>app.run('return h.host.contentView.children.some(v=>v.webContents===h.screen()[0] && v.getVisible())'))
    await click('#home')
    await until('返回原页',()=>bar("!!document.querySelector('#home[aria-current]')"))
    await until('原页恢复浏览尺寸',()=>app.run('return h.view.getVisible() && h.view.getBounds().width===h.host.contentView.children.find(v=>v.webContents===h.bar).getBounds().width'))
    expect(await app.js('page',"[document.querySelector('#draft').value,document.querySelector('.ls_77a').scrollTop]")).toEqual(['未提交的备注',100])
    await app.js('page',"location.href='screen.html?other';true")
    await count(2)
    await app.js('page',"for(let i=0;i<5;i++)window.open('screen.html?other'); true")
    await app.run('await h.wait(200)')
    await count(2)
    await app.js('page',"const link=document.querySelector('#screen'); link.target='_self'; link.click()")
    await count(3)
    await until('普通链接保留原页',()=>bar("document.querySelector('.tab[aria-current]')?.title==='主播大屏'"))
    await app.js('page','__mock.setOnline(1284)')
    await app.run('await h.wait(750)')
    await capture(app,'百应网页标签')
    await app.run("h.host.setContentSize(960,640); h.bar.setZoomFactor(1.5); await h.wait(300)")
    expect(await bar("document.querySelector('#home').getBoundingClientRect().right < innerWidth && document.querySelector('.tab[aria-current]').getBoundingClientRect().right <= innerWidth")).toBe(true)
    await capture(app,'百应窄屏导航')
    expect(await bar("!document.querySelector('#all').hidden && document.querySelector('#all').options.length===3")).toBe(true)
    for (const i of [0,2]) {
      await bar("(()=>{const all=document.querySelector('#all');all.selectedIndex="+i+";all.dispatchEvent(new Event('change'))})()")
      await until('下拉切换',()=>bar("document.querySelectorAll('.tab')["+i+"].matches('[aria-current]:not([hidden])')"))
    }
    await click('.tab[aria-current] button:last-child')
    await count(2)
    await click('.tab:first-child button:first-child')
    await click('.tab:last-child button:last-child')
    await count(1)
    await click('.tab button:last-child')
    await count(0)
    await until('释放全部业务网页',()=>app.run('return !h.screen().length'))
    await app.js('page',"window.open('https://example.invalid/test');true")
    await until('拦截提示',()=>bar("document.querySelector('#notice').textContent.includes('拦截')"))
    await app.js('page',"location.href='file:///not-a-page';true")
    await app.js('page',"history.pushState({},'', '#/screen');true")
    await until('单页跳转',()=>bar("!document.querySelector('#home[aria-current]')"))
    await click('#home')
    await until('原页历史返回',()=>app.js('page',"location.hash==='' && document.querySelector('#draft').value==='未提交的备注'"))
    expect(await app.run("return h.home===h.need('page')")).toBe(true)
    await app.run('h.delay=true')
    const nav = (key:string) => app.js('navigation', "document.querySelector('[data-nav="+key+"]').click()")
    await nav('config')
    await until('配置时工作页隐藏',()=>app.run('return !h.view.getVisible()'))
    await nav('live')
    await until('同步注册清理',()=>app.run('return !!h.release'))
    expect(await app.run('return h.view.getVisible()')).toBe(false)
    await nav('recap')
    await app.run('h.release(); h.release=null; await h.wait(180)')
    expect(await app.run('return h.view.getVisible()')).toBe(false)
    await nav('baiying')
    await until('再次登记',()=>app.run('return !!h.release'))
    await app.run('await h.wait(250)')
    expect(await app.run('return h.view.getVisible()')).toBe(false)
    await until('等待有上限',()=>app.run('return h.view.getVisible()'),1200)
    expect(await app.run('return h.transitions.every(([,visible])=>!visible)')).toBe(true)
    await app.run('h.release();h.delay=false')
    const integrated = await app.run<boolean>("return h.home.listenerCount('wzk-browse-confirm') > 0")
    if (!integrated) await until('未核验时不开放副本',()=>bar("document.querySelector('#browse').hidden"))
    await app.run(`
      h.host.setContentSize(1400,800); h.bar.setZoomFactor(1)
      h.started=0
      h.home.on('wzk-browse-page', wc=>{
        h.copy=wc
        if (!wc) return
        h.started++
        h.signals=[]
        wc.ipc.on('page:comment',()=>h.signals.push('comment'))
        wc.ipc.on('page:ready',()=>h.signals.push('ready'))
        wc.ipc.on('page:reply',(_,reply)=>h.signals.push(reply.id))
      })
    `)
    if (!integrated) await app.run("h.home.emit('wzk-browse-ready',true)")
    await until('后台入口',()=>bar("!document.querySelector('#browse').hidden"))
    await capture(app,'后台运行入口')
    await bar("for(let i=0;i<4;i++) document.querySelector('#browse').click()")
    await until('独立浏览副本',()=>app.run('return !!h.copy && !h.copy.isLoading() && h.copy.getURL()===h.home.getURL()'))
    expect(await app.run(`return [h.started,h.view.getVisible(),h.home.session===h.copy.session,h.signals.includes('comment'),await h.copy.executeJavaScript('typeof window.wzk')]`)).toEqual([1,false,true,false,'undefined'])
    const status=(value:string)=>until(value,()=>bar("document.querySelector('#browse').textContent.includes('"+value+"')"))
    if (!integrated) await status('核验中')
    await until('已加载副本预加载脚本',()=>app.run("return h.signals.includes('ready')"))
    await app.run(`
      h.copy.send('page:probe',{id:400})
      h.copy.send('page:snapshot',{id:401})
    `)
    await until('只回应状态请求',()=>app.run("return h.signals.includes(401)"))
    expect(await app.run('return h.signals.includes(400)')).toBe(false)
    if (integrated) {
      await until('普通页面等待本人核对',()=>bar("!document.querySelector('#check').hidden"))
      await capture(app,'确认同一场')
      await click('#compare')
      await until('查看原工作页',()=>app.run('return h.view.getVisible()'))
      await click('#compare')
      await until('再看浏览页',()=>app.run('return !h.view.getVisible()'))
      await click('#confirm')
      await status('后台就绪')
      await nav('config')
      await nav('baiying')
      await status('后台就绪')
      expect(await app.run("return h.signals.includes('comment')")).toBe(false)
      await click('.tab button:last-child')
      await until('释放副本',()=>app.run('return h.copy===null && h.view.getVisible()'))
      expect(await k.problems()).toEqual({blocked:[],mainErrors:[],uiErrors:[]})
      return
    }
    // 独立分支用执行端事件模拟缺失标识、明确冲突及乱序回调。
    await app.run(`
      h.home.emit('wzk-browse-status',h.copy,'ready')
      await h.copy.executeJavaScript("document.querySelector('textarea[placeholder^=回复观众]').value='草稿'; window.open(location.href); true")
    `)
    await status('后台就绪')
    await count(1)
    await capture(app,'直播浏览')
    await app.run("h.home.emit('wzk-browse-status',h.copy,'paused')")
    await status('已暂停')
    expect(await bar("document.querySelector('#check').hidden")).toBe(true)
    await click('#browse')
    await until('原页可见',()=>app.run('return h.view.getVisible()'))
    expect(await app.run(`return h.home.executeJavaScript("document.querySelector('#draft').value")`)).toBe('未提交的备注')
    await click('#browse')
    await until('副本复用',()=>app.run('return !h.view.getVisible()'))
    expect(await app.run(`return h.copy.executeJavaScript("document.querySelector('textarea[placeholder^=回复观众]').value")`)).toBe('草稿')
    await app.run("h.old=h.copy")
    await click('.tab button:last-child')
    await until('副本销毁',()=>app.run('return h.copy===null && h.old.isDestroyed() && h.view.getVisible()'))
    await click('#browse')
    await until('新副本',()=>app.run("return h.started===2 && !!h.copy && !h.copy.isLoading()"))
    await app.run("h.home.emit('wzk-browse-status',h.old,'ready')")
    await status('核验中')
    await app.run(`
      h.confirmed=[]
      h.home.on('wzk-browse-confirm',wc=>h.confirmed.push(wc.id))
      h.home.emit('wzk-browse-status',h.copy,'confirmable')
    `)
    const prompt = () => until('仅缺少标识可确认',()=>bar("!document.querySelector('#check').hidden"))
    await prompt()
    await capture(app,'确认同一场')
    const previous = await bar<number>("Number(document.querySelector('#confirm').value)")
    expect(previous).toBeGreaterThan(0)
    const lateConfirm = () => app.run("return h.bar.ipc.emit('tabs:command',{senderFrame:h.bar.mainFrame},'confirm',arg)",previous)
    await click('#compare')
    await until('查看原页',()=>app.run('return h.view.getVisible()'))
    await until('可查看浏览页',()=>bar("document.querySelector('#compare').textContent==='查看浏览页'"))
    await click('#compare')
    await until('查看浏览页',()=>app.run('return !h.view.getVisible()'))
    await lateConfirm()
    await app.run('await h.wait(100)')
    expect(await app.run("return h.confirmed.length")).toBe(0)
    await bar("document.querySelector('#confirm').click(); document.querySelector('#confirm').click()")
    await until('同一副本只确认一次',()=>app.run('return h.confirmed.length===1 && h.confirmed[0]===h.copy.id'))
    await app.run("h.home.emit('wzk-browse-status',h.copy,'ready')")
    await status('后台就绪')
    await nav('config')
    await nav('baiying')
    expect(await bar("document.querySelector('#check').hidden")).toBe(true)
    await click('.tab button:last-child')
    await until('原页再次可见',()=>app.run('return h.copy===null && h.view.getVisible()'))
    await click('#browse')
    await until('再次自动核对',()=>app.run("return h.started===3 && !!h.copy && !h.copy.isLoading()"))
    await app.run("h.home.emit('wzk-browse-status',h.copy,'confirmable')")
    await prompt()
    await click('#cancel')
    await until('取消后关闭副本',()=>app.run('return h.copy===null && h.view.getVisible()'))
    await click('#browse')
    await until('重建后原确认作废',()=>app.run("return h.started===4 && !!h.copy && !h.copy.isLoading()"))
    await app.run("h.home.emit('wzk-browse-status',h.copy,'confirmable')")
    await prompt()
    await app.run("h.home.emit('wzk-browse-ready',false);h.home.emit('wzk-browse-status',h.copy,'ready')")
    await until('身份变化不能确认',()=>bar("document.querySelector('#check').hidden"))
    await lateConfirm()
    await click('#confirm')
    expect(await app.run("return h.confirmed.length")).toBe(1)
    await status('已暂停')
    expect(await k.problems()).toEqual({blocked:[],mainErrors:[],uiErrors:[]})
  } finally { await app.close() }
})

it.skipIf(!enabled)('共享会话的业务标签不接控制链，平台更新后原页保留状态，连续开关不残留', {timeout:45000}, async () => {
  requireBuild()
  const app = await launchApp({config:mockConfig(), replay:'01:59 欢迎大家'})
  try {
    const k = kit(app)
    await k.switchPage('?pair=1&static=1')
    await app.run(`
      h.home = h.need('page')
      h.host = h.electron.BaseWindow.getAllWindows().find(w=>w.contentView.children.some(v=>v.webContents===h.home))
      h.host.setOpacity(0); h.host.setIgnoreMouseEvents(true); h.host.showInactive()
      h.bar = h.electron.webContents.getAllWebContents().find(w=>w.getURL().includes('/webTabs/index.html'))
      h.screens=()=>h.electron.webContents.getAllWebContents().filter(c=>c.getURL().includes('screen.html'))
      h.count=()=>['page:comment','page:manualAction','tabs:link'].map(c=>h.home.ipc.listenerCount(c))
      h.before=h.count()
      await h.wait(650)
    `)
    await app.js('page',`window.pageMarker=true; window.loadFrames=0; requestAnimationFrame(function beat(){ loadFrames++;requestAnimationFrame(beat) }); window.open('screen.html'); true`)
    await until('出现辅助页',()=>app.run('return h.screens().length===1 && !h.screens()[0].isLoading()'))
    await app.run(`
      const extra=h.screens()[0]
      await extra.executeJavaScript("const sync=new BroadcastChannel('mock-live'); sync.postMessage(3); sync.postMessage(3); true")
      await h.wait(7000)
      h.mid=await h.js('page','loadFrames')
      await h.wait(500)
    `)
    expect(await app.js('page','[window.pageMarker,__mock.state.explaining,__mock.state.clicks]')).toEqual([true,3,0])
    expect(await app.run("return (await h.js('page','loadFrames'))>h.mid")).toBe(true)
    for(let i=0;i<4;i++){
      await app.run(`await h.bar.executeJavaScript("document.querySelector('.tab button:last-child').click()")`)
      await until('回收业务页',()=>app.run('return h.screens().length===0'))
      if(i===3) break
      await app.js('page',"window.open('screen.html'); true")
      await until('重开业务页',()=>app.run('return h.screens().length===1 && !h.screens()[0].isLoading()'))
    }
    expect(await app.run('return JSON.stringify(h.count())===JSON.stringify(h.before)')).toBe(true)
    expect(await k.problems()).toEqual({blocked:[],mainErrors:[],uiErrors:[]})
  } finally { await app.close() }
})

it.skipIf(!enabled)('RD-0069：主工作页与业务标签页静默拦截 iframe/主帧/弹窗中的 bytedance:// 外部协议且不误拦正常子框架', {timeout:45000}, async () => {
  requireBuild()
  const app = await launchApp({config:mockConfig(), replay:'01:59 欢迎大家'})
  try {
    const k = kit(app)
    await k.switchPage('?static=1')
    await app.run(`
      h.home = h.need('page')
      h.host = h.electron.BaseWindow.getAllWindows().find(w=>w.contentView.children.some(v=>v.webContents===h.home))
      h.host.setOpacity(0); h.host.setIgnoreMouseEvents(true); h.host.showInactive()
      h.bar = h.electron.webContents.getAllWebContents().find(w=>w.getURL().includes('/webTabs/index.html'))
      h.screens = () => h.electron.webContents.getAllWebContents().filter(c=>c.getURL().includes('screen.html'))
      h.homeEvents = []
      h.home.on('will-frame-navigate', e => h.homeEvents.push({ url: e.url, isMainFrame: e.isMainFrame, prevented: e.defaultPrevented }))
      await h.wait(500)
    `)
    const bar = <T = boolean>(code:string) => app.run<T>('return h.bar.executeJavaScript(arg,true)',code)

    // 主工作页：同时触发隐藏 iframe、window.open、location 跳转外部协议，以及一个正常的 data: 子框架
    await app.js('page', `(() => {
      window.__keepMarker = 'ok'
      const fExt = document.createElement('iframe')
      fExt.src = 'bytedance://detect-client?from=home'
      document.body.appendChild(fExt)
      const fOk = document.createElement('iframe')
      fOk.src = 'data:text/html,<span>safe-subframe</span>'
      document.body.appendChild(fOk)
      window.open('bytedance://open-desktop')
      setTimeout(() => { location.href = 'bytedance://direct-nav' }, 80)
      return true
    })()`)
    await until('主工作页拦截全部外部协议', () =>
      app.run('return h.homeEvents.some(e=>e.url==="bytedance://detect-client?from=home") && h.homeEvents.some(e=>e.url==="bytedance://direct-nav") && h.homeEvents.some(e=>e.url.startsWith("data:text/html"))')
    )
    const homeEvents = await app.run<Array<{ url: string; isMainFrame: boolean; prevented: boolean }>>('return h.homeEvents')
    expect(homeEvents.find((e) => e.url === 'bytedance://detect-client?from=home')).toEqual({
      url: 'bytedance://detect-client?from=home',
      isMainFrame: false,
      prevented: true
    })
    expect(homeEvents.find((e) => e.url === 'bytedance://direct-nav')).toEqual({
      url: 'bytedance://direct-nav',
      isMainFrame: true,
      prevented: true
    })
    expect(homeEvents.find((e) => e.url.startsWith('data:text/html'))?.prevented).toBe(false)
    expect(await bar("document.querySelector('#notice').textContent")).toBe('')
    expect(await app.js('page', 'window.__keepMarker')).toBe('ok')

    // 业务标签页（类似百应「达人首页」）：同样静默拦截隐藏 iframe 与弹窗中的 bytedance:// 协议
    await app.js('page', "window.open('screen.html'); true")
    await until('打开业务标签页', () => app.run('return h.screens().length===1 && !h.screens()[0].isLoading()'))
    await app.run(`
      h.child = h.screens()[0]
      h.childEvents = []
      h.child.on('will-frame-navigate', e => h.childEvents.push({ url: e.url, isMainFrame: e.isMainFrame, prevented: e.defaultPrevented }))
      await h.child.executeJavaScript(\`(() => {
        const f = document.createElement('iframe')
        f.src = 'bytedance://detect-client?from=dashboard'
        document.body.appendChild(f)
        window.open('bytedance://child-popup')
        return true
      })()\`, true)
    `)
    await until('业务标签页拦截外部协议', () =>
      app.run('return h.childEvents.some(e=>e.url==="bytedance://detect-client?from=dashboard")')
    )
    const childEvents = await app.run<Array<{ url: string; isMainFrame: boolean; prevented: boolean }>>('return h.childEvents')
    expect(childEvents.find((e) => e.url === 'bytedance://detect-client?from=dashboard')).toEqual({
      url: 'bytedance://detect-client?from=dashboard',
      isMainFrame: false,
      prevented: true
    })
    expect(await bar("document.querySelector('#notice').textContent")).toBe('')
    expect(await k.problems()).toEqual({blocked:[],mainErrors:[],uiErrors:[]})
  } finally { await app.close() }
})
