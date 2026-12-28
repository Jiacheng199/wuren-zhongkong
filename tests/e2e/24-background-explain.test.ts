import { expect, it } from 'vitest'
import { launchApp, until, type App } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

const levels = { F1: 'hint', F2: 'confirm', F3: 'hint' } as const
const keepExplain = { enabled: true, intervalSec: 10 }

// 把点击登记的应答留到人工操作之后，覆盖已经定位完按钮的最后一刻。
async function holdClick(app: App) {
  await app.run(`
    const wc = h.need('background')
    const send = wc.send.bind(wc)
    h.release = null
    wc.send = (name, msg) => {
      if (name !== 'page:expectClick' || msg.payload.wheel) return send(name, msg)
      wc.send = send
      h.release = () => send(name, msg)
    }
  `)
}

it.skipIf(!enabled)('前台持续滚动，后台只讲 8 号一次并续弹一次，不抢视图、焦点或评论', { timeout: 75_000 }, async () => {
  requireBuild()
  const app = await launchApp({
    config: mockConfig({ levels, keepExplain, voiceDirectExplain: { enabled: true } }),
    replay: '00:14 现在讲解8号链接\n01:10 欢迎大家'
  })
  try {
    const k = kit(app)
    await k.switchPage('?pair=1&static=1')
    const windows = await app.run('return h.windows().length')
    await app.run(`
      const front = h.need('page')
      const host = h.electron.BaseWindow.getAllWindows().find(w=>w.contentView.children.some(v=>v.webContents===front))
      host.setOpacity(0)
      host.setIgnoreMouseEvents(true)
      host.showInactive()
      await h.wait(450)
      const {x,y} = await h.js('page', \`(() => {
        const list = document.querySelector('.ls_77a')
        const r = list.getBoundingClientRect()
        window.wheels = []
        window.positions = []
        list.addEventListener('scroll', () => positions.push(list.scrollTop))
        window.addEventListener('wheel', e => window.wheels.push(e.deltaY), true)
        return {x:Math.round(r.x+80),y:Math.round(r.y+70)}
      })()\`)
      const send = front.sendInputEvent.bind(front)
      h.automatic = []
      front.sendInputEvent = event => {h.automatic.push(event.type);send(event)}
      let count = 0
      h.browse = setInterval(() => send({type:'mouseWheel', x,y, deltaX:0, deltaY:++count%2 ? -45 : 45, canScroll:true}), 220)
    `)
    await k.resume()
    const event = await k.waitRecent('8 号首讲', r => r.kind === 'explain' && r.cartIndex === 8 && r.status !== 'executing', 22_000)
    expect(event, JSON.stringify((await k.state()).alerts)).toMatchObject({ status: 'succeeded', reason: { type: 'voice' } })
    await app.run(`
      h.comments = []
      for (const name of ['page','background']) {
        h.need(name).ipc.on('page:comment', (_, msg) => { if(msg.text === '联调评论') h.comments.push(name) })
        await h.js(name, '__mock.addComment("测试观众", "联调评论")')
      }
    `)
    await until('后台续弹一次', async () => (await k.state()).keepExplain?.count === 1, 22_000)
    await app.run('clearInterval(h.browse)')
    await holdClick(app)
    await until('第二轮已经定位到按钮', () => app.run('return !!h.release'), 18_000)
    expect(await k.clickConsole('.keep-stop')).toBe(true)
    await until('停止续弹', async () => !(await k.state()).keepExplain)
    await app.run('h.release();await h.wait(800)')
    expect(await app.run('return h.comments')).toEqual(['page'])
    const data = await app.run(`
      const back=h.need('background'), front=h.need('page')
      const sample=await h.js('background', '({clicks:__mock.state.clicks,pops:__mock.state.pops,width:innerWidth,height:innerHeight})')
      const memory = h.electron.app.getAppMetrics().find(m=>m.pid===back.getOSProcessId())?.memory.workingSetSize
      return {...sample,memoryKiB:memory,offscreen:back.isOffscreen(),same:back.session===front.session,focus:back.isFocused(),windows:h.windows().length,
        pages:h.electron.webContents.getAllWebContents().filter(w=>w.getURL()===front.getURL()).length}
    `)
    expect(data).toMatchObject({ clicks: 2, pops: [8], offscreen: true, same: true, focus: false, windows, pages: 2 })
    expect(await k.page()).toMatchObject({ clicks: 0, explaining: 8, pops: [] })
    const shifts = await app.js<number[]>('page', '[wheels.length,positions.length,Math.max(...positions), ...new Set(wheels)]')
    console.log('前台滚轮与位移', shifts, data)
    expect(shifts[0]).toBeGreaterThan(25)
    expect(shifts[1]).toBeGreaterThan(20)
    expect(shifts[2]).toBeLessThan(100)
    expect(await app.run('return h.automatic')).toEqual([])
    expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  } catch (e) {
    console.log('界面检查', await app.run('return [h.windows(),h.mainErrors,h.uiErrors,h.blocked,h.find("background")?.getURL()]'))
    console.log('动作', app.logs().slice(-6).map(l => [l.summary,l.detail]))
    throw e
  } finally { await app.close() }
})

it.skipIf(!enabled)('后台已就绪时，前台人工切号和接管中断旧点击，失去同场身份后暂停并可重建', { timeout: 80_000 }, async () => {
  requireBuild()
  const app = await launchApp({
    config: mockConfig({
      overrideManualWhileRunning: false,
      levels, commentReply: { enabled: true, level: 'auto', minIntervalSec: 10, maxPerSession: 60 },
      comments: { answers: [{ id: 'invoice', keywords: ['开票'], answer: '下单后可申请开票' }] }
    }),
    replay: '01:59 欢迎大家'
  })
  try {
    const k = kit(app)
    const explain = (n: number) => app.js('console', `window.wzk.explainNow(${n})`)
    await k.switchPage('?pair=1&static=1')
    await k.resume()
    expect(await explain(3)).toMatchObject({ ok: true })
    const first = await k.waitRecent('首次讲解', r => r.cartIndex === 3 && r.status !== 'executing')
    expect(first, JSON.stringify((await k.state()).alerts)).toMatchObject({ status: 'succeeded' })
    const start = await app.run('return h.need("background").id')
    for (const trigger of ['manual', 'takeover']) {
      await holdClick(app)
      expect(await explain(8)).toMatchObject({ ok: true })
      await until('8 号已定位', () => app.run('return !!h.release'))
      if (trigger === 'manual') {
        await k.operatorClicksExplain(4)
        await until('人工切到 4 号', async () => (await k.page()).explaining === 4)
      } else {
        await k.takeover()
        await until('已暂停', async () => (await k.state()).mode === 'paused')
      }
      await app.run('h.release();await h.wait(1000)')
      expect(await app.run('return h.js("background", "[__mock.state.clicks,__mock.state.explaining]")')).toEqual([1,4])
      expect((await k.page()).explaining).toBe(4)
    }
    await k.resume()
    await app.run('await h.js("background", "document.documentElement.dataset.roomId=\'other-room\'")')
    await until('后台串场立即退出', async () => (await k.state()).mode === 'paused' && await app.run('return !h.find("background")'))
    expect((await k.state()).alerts.some(a => a.message.includes('场次变化'))).toBe(true)
    await k.resume()
    expect(await explain(2)).toMatchObject({ ok: true })
    expect(await k.waitRecent('同场恢复', r => r.cartIndex === 2 && r.status !== 'executing')).toMatchObject({ status: 'succeeded' })
    expect(await app.run('return h.need("background").id')).not.toBe(start)
    expect(await app.run('return h.js("background","__mock.state.clicks")')).toBe(1)
    await until('过启动评论宽限期', async () => (await k.uptime()) > 10)
    await app.run(`
      for (const name of ['page','background']) await h.js(name, '__mock.addComment("联调观众", "可以开票吗")')
    `)
    await k.waitRecent('后台只回复一次', r => r.kind === 'replyComment' && r.status === 'succeeded')
    expect(await app.js('page', '__mock.state.replies')).toEqual([])
    expect(await app.run('return h.js("background","__mock.state.replies")')).toEqual(['下单后可申请开票'])
    expect(await app.run('return h.js("background","__mock.state.clicks")')).toBe(1)
    await app.run('h.need("background").close()')
    await until('后台关闭立即暂停', async () => (await k.state()).mode === 'paused')
    expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  } catch (e) {
    console.log('接管', app.logs().slice(-8).map(l => [l.summary,l.detail]))
    throw e
  } finally { await app.close() }
})

it.skipIf(!enabled)('后台失效或出现遮挡时不改点前台，不残留旧页面或监听', { timeout: 70_000 }, async () => {
  requireBuild()
  const app = await launchApp({ config: mockConfig({ levels }), replay: '01:59 欢迎大家' })
  try {
    const k = kit(app)
    const explain = (n: number) => app.js('console', `window.wzk.explainNow(${n})`)
    const listeners = () => app.run(`return ['page:comment','page:manualAction','page:explainIntent'].map(c=>h.need('page').ipc.listenerCount(c))`)
    const paused = () => until('暂停并释放后台页', async () => (await k.state()).mode === 'paused' && await app.run('return !h.find("background")'))
    const before = await listeners()
    await k.resume()
    expect(await explain(8)).toMatchObject({ ok: true })
    await until('直播控制显示场次无法核实', async () => (await k.consoleText()).includes('无法核实账号、店铺或直播场次'))
    await k.switchPage('?static=1&pair=1')
    await app.js('page', `document.querySelectorAll('.mt_v3')[7].lastElementChild.textContent = '未提供编号'`)
    await k.resume()
    const afterMissingId = Date.now()
    expect(await explain(8)).toMatchObject({ ok: true })
    // RD-0081：单条商品缺少稳定编号属于非致命单次动作失败，拒点但保持接管运行中（不误退出接管）；
    // 下方的遮挡弹窗与登录失效等致命故障仍立即暂停并释放后台页
    const missingIdRes = await k.waitRecent('8 号缺少商品编号拒点', r => r.cartIndex === 8 && r.kind === 'explain' && r.createdAt >= afterMissingId && r.status !== 'executing')
    expect(missingIdRes.status).toBe('failed')
    expect(missingIdRes.detail).toContain('8 号缺少稳定商品编号')
    expect((await k.state()).mode).toBe('running')
    await until('直播控制显示缺少商品编号', async () => (await k.consoleText()).includes('8 号缺少稳定商品编号'))
    expect((await k.page()).clicks).toBe(0)
    await k.switchPage('?static=1&pair=1')
    await k.resume()
    expect(await explain(3)).toMatchObject({ ok: true })
    expect(await k.waitRecent('已讲 3 号', r => r.cartIndex === 3 && r.status !== 'executing')).toMatchObject({ status: 'succeeded' })
    await holdClick(app)
    expect(await explain(8)).toMatchObject({ ok: true })
    await until('8 号准备点击', () => app.run('return !!h.release'))
    await app.run(`
      const wc=h.need('background')
      h.sent=[]
      const send=wc.sendInputEvent.bind(wc)
      wc.sendInputEvent = event => {h.sent.push(event.type);send(event)}
      await h.js("background", "__mock.openOverlay()")
      h.release()
    `)
    await paused()
    expect(await app.run('return h.sent')).not.toContain('mouseDown')
    expect((await k.page()).explaining).toBe(3)
    await k.resume()
    expect(await explain(5)).toMatchObject({ ok: true })
    expect(await k.waitRecent('已讲 5 号', r => r.cartIndex === 5 && r.status !== 'executing')).toMatchObject({ status: 'succeeded' })
    await app.run(`
      const wc = h.need('background')
      await wc.loadURL(wc.getURL() + '&fault=login')
    `)
    await paused()
    expect(await listeners()).toEqual(before)
    expect((await k.page()).clicks).toBe(0)
    expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  } finally { await app.close() }
})

it.skipIf(!enabled)('后台续弹定位后，前台虚拟列表重新画出同一讲解商品，不误暂停', { timeout: 55_000 }, async () => {
  requireBuild()
  const app = await launchApp({ config: mockConfig({ levels, keepExplain }), replay: '01:59 欢迎大家' })
  try {
    const k = kit(app)
    await k.switchPage('?static=1&pair=1')
    await k.resume()
    expect(await app.js('console', 'window.wzk.explainNow(8)')).toMatchObject({ ok: true })
    await until('两页都在讲解 8 号', async () => {
      const state = await k.state()
      return state.keepExplain?.cartIndex === 8 && state.currentExplain?.cartIndex === 8
    })
    await holdClick(app)
    // 模拟虚拟列表卸载屏外商品，留下同高的占位，保留真实的读页和点击链路。
    await app.js('page', `(() => {
      const list = document.querySelector('.ls_77a')
      const tail = [...list.children].slice(5)
      const spacer = document.createElement('div')
      spacer.style.height = tail.reduce((h, row) => h + row.offsetHeight, 0) + 'px'
      list.scrollTop = 0
      tail.forEach(row => row.remove())
      list.append(spacer)
      window.restoreRows = () => {
        spacer.replaceWith(...tail)
        tail[2].scrollIntoView({block:'center'})
      }
    })()`)
    await until('前台暂时看不到正在讲解的行', async () => (await k.state()).currentExplain?.unverifiedSince)
    await until('后台已定位 8 号续弹按钮', () => app.run('return !!h.release'), 18_000)
    await app.run("await h.js('page', 'restoreRows()'); h.release()")
    const result = await until('续弹回读或误暂停', async () => {
      const state = await k.state()
      return state.mode === 'paused' || state.keepExplain?.count === 1 ? state : undefined
    })
    expect(result.mode, JSON.stringify(result.alerts)).toBe('running')
    expect(result.keepExplain).toMatchObject({ cartIndex: 8, count: 1 })
    expect(await app.run('return h.js("background", "__mock.state.pops")')).toEqual([8])
    expect((await k.page()).clicks).toBe(0)
    expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  } finally { await app.close() }
})

it.skipIf(!enabled).each([
  ['后台讲解页', '?pair=1&static=1&explainOverlap=600'],
  ['隐藏的原直播页', '?static=1&explainOverlap=600']
])('RD-0084：从 5 号切到 1 号，页面有 600 毫秒两行都显示讲解中，等只剩 1 号才算成功，只点一次：%s', { timeout: 55_000 }, async (where, search) => {
  requireBuild()
  const app = await launchApp({ config: mockConfig({ levels }), replay: '01:59 欢迎大家' })
  try {
    const k = kit(app)
    const explain = async (n: number) => {
      expect(await app.js('console', `window.wzk.explainNow(${n})`)).toMatchObject({ ok: true })
      return k.waitRecent(`讲解 ${n} 号`, r => r.kind === 'explain' && r.cartIndex === n && r.status !== 'executing')
    }
    await k.switchPage(search)
    const hidden = where === '隐藏的原直播页'
    if (hidden) {
      await app.js('page', "(()=>{const a=document.createElement('a');a.href='screen.html';a.target='_blank';document.body.append(a);a.click()})()")
      await until('打开大屏并隐藏原页', () => app.run(`
        const front = h.need('page')
        const host = h.electron.BaseWindow.getAllWindows().find(w=>w.contentView.children.some(v=>v.webContents===front))
        return !host.contentView.children.find(v=>v.webContents===front).getVisible()
      `))
    }
    await k.resume()
    const first = await explain(5)
    expect(first, first.detail).toMatchObject({ status: 'succeeded' })
    const second = await explain(1)
    expect(second, second.detail).toMatchObject({ status: 'succeeded', detail: '已点击 1 号“讲解”，页面显示讲解中' })
    expect(second.statusAt - second.createdAt).toBeGreaterThanOrEqual(600)
    const clicked = hidden ? 'page' : 'background'
    expect(await app.run(`return h.js('${clicked}', '[__mock.state.clicks,__mock.state.explaining,__mock.state.fading]')`)).toEqual([2, 1, 0])
    expect(await app.run('return !!h.find("background")')).toBe(!hidden)
    const state = await k.state()
    expect(state.mode).toBe('running')
    expect(state.alerts.filter(a => a.code === 'pageActionFailed')).toEqual([])
    expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  } finally { await app.close() }
})
