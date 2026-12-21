import { expect, it } from 'vitest'
import { BAIYING_RULES } from '../../src/preload/page/defaultRules'
import { launchApp, until } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

const levels = { F1: 'hint', F2: 'confirm', F3: 'hint' } as const

it.skipIf(!enabled)('缺身份前台拦截不刷屏、5→6→1状态回读可追溯，后台运行一次确认/取消与切页恢复正常', { timeout: 95_000 }, async () => {
  requireBuild()
  const app = await launchApp({
    config: mockConfig({
      levels,
      products: [],
      keepExplain: { enabled: true, intervalSec: 10 },
      voiceDirectExplain: { enabled: true }
    }),
    replay: '01:59 欢迎大家'
  })
  try {
    const k = kit(app)
    await app.run(`
      const home = h.home = h.need('page')
      const host = h.host = h.electron.BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === home))
      host.setOpacity(0); host.setIgnoreMouseEvents(true); host.setContentSize(1400, 800); host.showInactive()
      h.view = host.contentView.children.find(v => v.webContents === home)
      h.bar = h.electron.webContents.getAllWebContents().find(w => w.getURL().includes('/webTabs/index.html'))
      const hook = wc => {
        const send = wc.send.bind(wc)
        wc.send = (name, msg) => {
          if (name === 'page:setRules') msg.payload = { ...msg.payload, rules: arg }
          send(name, msg)
        }
      }
      hook(home)
      h.frontInputs = []
      const homeSend = home.sendInputEvent.bind(home)
      home.sendInputEvent = e => { h.frontInputs.push([e.type, h.view.getVisible()]); homeSend(e) }
      h.copyInputs = []
      home.on('wzk-browse-page', wc => {
        h.copy = wc
        if (!wc) return
        hook(wc)
        const copySend = wc.sendInputEvent.bind(wc)
        wc.sendInputEvent = e => { h.copyInputs.push(e.type); copySend(e) }
      })
      h.jsBar = s => h.bar.executeJavaScript(s, true)
    `, BAIYING_RULES.rules)

    // 真实规则 + 无 liveIdentity + 行标识（还原 0.1.124 真实百应缺身份场景，使用真实 147px 行高）
    await k.switchPage('?variant=real&live=1&static=1&rowKeys=1&sync=1&listHeight=420&rowHeight=147&count=12', { waitRead: false })
    await until('原页取得首屏行标识', async () => (await k.state()).cart?.some(r => r.cartIndex === 1 && r.pageRowId))
    // 模拟开播前运营浏览过 1~6 号，目录已记录行标识（不发任何点击）
    await app.js('page', '__mock.scrollListTo(520); true')
    await until('目录已记录 5 号与 6 号行标识', async () => {
      const cart = (await k.state()).cart ?? []
      return [1, 2, 5, 6].every(n => cart.some(r => r.cartIndex === n && r.pageRowId))
    })
    await k.resume()

    // 模拟页面当前正在讲解 5 号（无自动点击），启动 10 秒持续讲解
    await app.js('page', `(() => {
      const btn = [...document.querySelectorAll('button')].find(b => b.textContent === '讲解' && b.closest('[role="button"]')?.querySelector('input')?.getAttribute('value') === '5')
      btn?.click()
      return __mock.state.explaining
    })()`)
    await until('页面回读到 5 号正在讲解并开启持续讲解', async () => (await k.state()).keepExplain?.cartIndex === 5)

    // 等待第 1 轮 10 秒续弹被拦下
    await until('首次续弹被拦下并出现精确原因告警', async () => {
      const st = await k.state()
      return st.alerts.some(a => a.code === 'backgroundUnavailable' && a.message.includes('无法核实账号、店铺或直播场次') && a.message.includes('前台显示')) &&
        app.logs().some(l => l.kind === 'explainPop' && l.status === 'blocked' && l.cartIndex === 5)
    }, 18_000)

    // 关掉告警并再等超过一个 10 秒续弹周期：不应刷出第 2 条同因拦截日志，也不应反复弹出同一告警
    const bgAlert = (await k.state()).alerts.find(a => a.code === 'backgroundUnavailable')!
    await app.js('console', `window.wzk.dismissAlert(${JSON.stringify(bgAlert.id)})`)
    await app.run('await h.wait(11500)')
    const pop5Blocks = app.logs().filter(l => l.kind === 'explainPop' && l.status === 'blocked' && l.cartIndex === 5)
    expect(pop5Blocks).toHaveLength(1)
    expect((await k.state()).alerts.some(a => a.code === 'backgroundUnavailable')).toBe(false)

    // 5 → 6 → 1：前台未隐藏时分别尝试讲解 6 号、1 号，必须失败且绝不把 1 号标成成功、前台零自动输入
    const explain = (n: number) => app.js('console', `window.wzk.explainNow(${n})`)
    expect(await explain(6)).toMatchObject({ ok: true })
    const r6 = await k.waitRecent('6 号被前台保护拦下', r => r.kind === 'explain' && r.cartIndex === 6 && r.status !== 'executing')
    expect(r6.status).toBe('failed')
    expect(r6.detail).toContain('前台显示')
    await app.run('await h.wait(1200)')
    expect(await explain(1)).toMatchObject({ ok: true })
    const r1 = await k.waitRecent('1 号被前台保护拦下', r => r.kind === 'explain' && r.cartIndex === 1 && r.status !== 'executing')
    expect(r1.status).toBe('failed')
    expect((await k.state()).currentExplain?.cartIndex).toBe(5)
    expect((await k.state()).keepExplain?.cartIndex).toBe(5)
    expect(await app.run('return h.frontInputs.filter(([, visible]) => visible)')).toEqual([])

    // 模拟人工另处切到 1 号（不经软件点击）：持续讲解切换到 1 号且可追溯，旧的 1 号失败记录不变
    await app.js('page', '__mock.scrollListTo(0); true')
    await until('1 号按钮已画在列表里', () => app.js('page', `Boolean([...document.querySelectorAll('button')].find(b => b.textContent === '讲解' && b.closest('[role="button"]')?.querySelector('input')?.getAttribute('value') === '1'))`))
    await app.js('page', `(() => {
      const btn = [...document.querySelectorAll('button')].find(b => b.textContent === '讲解' && b.closest('[role="button"]')?.querySelector('input')?.getAttribute('value') === '1')
      btn?.click()
      return __mock.state.explaining
    })()`)
    await until('页面回读切到 1 号并更新持续讲解目标', async () => (await k.state()).keepExplain?.cartIndex === 1)
    expect((await k.state()).recent.find(r => r.id === r1.id)?.status).toBe('failed')
    expect(app.logs().some(l => l.kind === 'explainPop' && String(l.summary ?? '').includes('开始持续讲解 1 号') && String(l.detail ?? '').includes('页面回读'))).toBe(true)

    // 点“后台运行”进入待确认同场 → 先点“取消”，确认回到原页且关闭副本、不残留旧指令
    await until('显示后台运行入口', () => app.run("return h.jsBar(\"!document.querySelector('#browse').hidden\")"))
    await app.run("await h.jsBar(\"document.querySelector('#browse').click()\")")
    await until('出现待确认同场条', () => app.run("return h.jsBar(\"!document.querySelector('#check').hidden\")"))
    // 待确认期间发起 2 号操作：明确提示“浏览页待确认同场”，零点击
    expect(await explain(2)).toMatchObject({ ok: true })
    const r2Before = await k.waitRecent('待确认前拦截 2 号', r => r.kind === 'explain' && r.cartIndex === 2 && r.status !== 'executing')
    expect(r2Before.status).toBe('failed')
    expect(r2Before.detail).toContain('确认同一场')

    await app.run("await h.jsBar(\"document.querySelector('#cancel').click()\")")
    await until('取消后关闭副本并回到原页', () => app.run('return h.copy === null && h.view.getVisible()'))

    // 再次点“后台运行” → 点“确认同一场” → 后台就绪、告警清除、1 号续弹在隐藏原页成功执行
    await app.run("await h.jsBar(\"document.querySelector('#browse').click()\")")
    await until('再次出现待确认同场条', () => app.run("return h.jsBar(\"!document.querySelector('#check').hidden\")"))
    await app.run("await h.jsBar(\"document.querySelector('#confirm').click()\")")
    await until('确认后后台就绪且清掉等待告警', async () =>
      (await app.run("return h.jsBar(\"document.querySelector('#browse').dataset.status === 'ready'\")")) &&
      !(await k.state()).alerts.some(a => a.code === 'backgroundUnavailable')
    )
    await until('隐藏原页完成 1 号续弹', async () => (await k.state()).keepExplain?.count === 1, 20_000)
    expect(await app.run('return h.copyInputs')).toEqual([])
    expect(await app.run('return h.frontInputs.filter(([, visible]) => visible)')).toEqual([])
    expect(await app.run('return h.home.executeJavaScript("__mock.state.pops")')).toEqual([1])
    expect(await app.run('return h.copy.executeJavaScript("__mock.state.pops")')).toEqual([])

    // 关闭浏览副本 → 切到主播大屏（隐藏原页）→ 仍可在隐藏原页正常执行 2 号讲解
    await app.run("await h.jsBar(\"document.querySelector('.tab button:last-child').click()\")")
    await until('关闭副本返回原页', () => app.run('return h.copy === null && h.view.getVisible()'))
    await app.js('page', "(()=>{const a=document.createElement('a');a.href='screen.html';a.target='_blank';document.body.append(a);a.click()})()")
    await until('切到主播大屏隐藏原页', () => app.run('return !h.view.getVisible()'))
    expect(await explain(2)).toMatchObject({ ok: true })
    const r2Ok = await k.waitRecent('切页后隐藏原页讲 2 号成功', r => r.kind === 'explain' && r.cartIndex === 2 && r.id !== r2Before.id && r.status !== 'executing')
    expect(r2Ok.status).toBe('succeeded')
    expect(await app.run('return h.frontInputs.filter(([, visible]) => visible)')).toEqual([])
    expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  } catch (err) {
    const st = await kit(app).state()
    console.log('E2E-1 诊断:', {
      mode: st.mode,
      pausedBy: st.pausedBy,
      keepExplain: st.keepExplain,
      currentExplain: st.currentExplain,
      alerts: st.alerts.slice(0, 3),
      recent: st.recent.slice(0, 5).map(r => [r.kind, r.cartIndex, r.status, r.detail]),
      page: await app.js('page', '__mock.state').catch(() => null),
      cartRead: await app.js('console', 'window.wzk.getCartRead()').catch(() => null),
      visible: await app.run('return h.view?.getVisible()').catch(() => null),
      focused: await app.run('return h.home?.isFocused()').catch(() => null)
    })
    throw err
  } finally {
    await app.close()
  }
})

it.skipIf(!enabled)('关闭浏览副本后解除原页绑定限制，已知场次冲突强制暂停且迟到确认无效', { timeout: 75_000 }, async () => {
  requireBuild()
  const app = await launchApp({
    config: mockConfig({ levels }),
    replay: '01:59 欢迎大家'
  })
  try {
    const k = kit(app)
    await app.run(`
      const home = h.home = h.need('page')
      const host = h.host = h.electron.BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === home))
      host.setOpacity(0); host.setIgnoreMouseEvents(true); host.setContentSize(1400, 800); host.showInactive()
      h.view = host.contentView.children.find(v => v.webContents === home)
      h.bar = h.electron.webContents.getAllWebContents().find(w => w.getURL().includes('/webTabs/index.html'))
      home.on('wzk-browse-page', wc => { h.copy = wc })
      h.jsBar = s => h.bar.executeJavaScript(s, true)
    `)
    await k.switchPage('?pair=1&static=1')
    await k.resume()

    // 打开“后台运行”自动匹配同场 → 关闭浏览副本 → 确认 bound 已解除，独立离屏后台讲解仍可重建并工作
    await until('显示后台运行按钮', () => app.run("return h.jsBar(\"!document.querySelector('#browse').hidden\")"))
    await app.run("await h.jsBar(\"document.querySelector('#browse').click()\")")
    await until('带完整身份自动就绪', () => app.run("return h.jsBar(\"document.querySelector('#browse').dataset.status === 'ready'\")"))
    await app.run("await h.jsBar(\"document.querySelector('.tab button:last-child').click()\")")
    await until('关闭浏览副本', () => app.run('return h.copy === null && h.view.getVisible()'))

    expect(await app.js('console', 'window.wzk.explainNow(3)')).toMatchObject({ ok: true })
    const ok3 = await k.waitRecent('解除绑定后独立离屏讲解 3 号成功', r => r.kind === 'explain' && r.cartIndex === 3 && r.status !== 'executing')
    expect(ok3.status).toBe('succeeded')
    expect((await k.page()).clicks).toBe(0)

    // 再次打开浏览副本并注入场次冲突：必须立即暂停且迟到确认无效
    await app.run("await h.jsBar(\"document.querySelector('#browse').click()\")")
    await until('浏览副本就绪', () => app.run("return h.jsBar(\"document.querySelector('#browse').dataset.status === 'ready'\")"))
    await app.run(`await h.copy.executeJavaScript("document.documentElement.dataset.shopId='conflict-shop'")`)
    await until('场次冲突强制暂停', async () =>
      (await k.state()).mode === 'paused' &&
      (await app.run("return h.jsBar(\"document.querySelector('#browse').dataset.status === 'paused' && document.querySelector('#check').hidden\")"))
    )
    await app.run('h.home.emit("wzk-browse-confirm", h.copy); await h.wait(300)')
    expect((await k.state()).mode).toBe('paused')
    expect(await app.run("return h.jsBar(\"document.querySelector('#browse').dataset.status\")")).toBe('paused')
    expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  } catch (err) {
    const st = await kit(app).state()
    console.log('E2E-1 诊断:', {
      mode: st.mode,
      pausedBy: st.pausedBy,
      keepExplain: st.keepExplain,
      currentExplain: st.currentExplain,
      alerts: st.alerts.slice(0, 3),
      recent: st.recent.slice(0, 5).map(r => [r.kind, r.cartIndex, r.status, r.detail]),
      page: await app.js('page', '__mock.state').catch(() => null),
      cartRead: await app.js('console', 'window.wzk.getCartRead()').catch(() => null),
      visible: await app.run('return h.view?.getVisible()').catch(() => null),
      focused: await app.run('return h.home?.isFocused()').catch(() => null)
    })
    throw err
  } finally {
    await app.close()
  }
})

it.skipIf(!enabled)('RD-0062：SPA 参数更新保持后台入口可用，操作台一键开启后台运行、确认同场后可讲解且反馈诊断严格脱敏', { timeout: 80_000 }, async () => {
  requireBuild()
  const app = await launchApp({
    config: mockConfig({ levels, products: [] }),
    replay: '01:59 欢迎大家'
  })
  try {
    const k = kit(app)
    await app.run(`
      const home = h.home = h.need('page')
      const host = h.host = h.electron.BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === home))
      host.setOpacity(0); host.setIgnoreMouseEvents(true); host.setContentSize(1400, 800); host.showInactive()
      h.view = host.contentView.children.find(v => v.webContents === home)
      h.bar = h.electron.webContents.getAllWebContents().find(w => w.getURL().includes('/webTabs/index.html'))
      const hook = wc => {
        const send = wc.send.bind(wc)
        wc.send = (name, msg) => {
          if (name === 'page:setRules') msg.payload = { ...msg.payload, rules: arg }
          send(name, msg)
        }
      }
      hook(home)
      h.frontInputs = []
      const homeSend = home.sendInputEvent.bind(home)
      home.sendInputEvent = e => { h.frontInputs.push([e.type, h.view.getVisible()]); homeSend(e) }
      home.on('wzk-browse-page', wc => {
        h.copy = wc
        if (wc) hook(wc)
      })
      h.jsBar = s => h.bar.executeJavaScript(s, true)
    `, BAIYING_RULES.rules)

    // 模拟真实百应无 liveIdentity 的开播页面
    await k.switchPage('?variant=real&live=1&static=1&rowKeys=1&sync=1&listHeight=420&rowHeight=147&count=8', { waitRead: false })
    await until('原页取得首屏行标识', async () => (await k.state()).cart?.some(r => r.cartIndex === 1 && r.pageRowId))
    await k.resume()

    // 模拟百应 SPA 站内更新查询参数（did-navigate-in-page）：不能让“后台运行”按钮消失
    await app.js('page', `history.replaceState({}, '', location.pathname + location.search + '&spa_room=SECRET_QUERY_9988'); true`)
    await until('SPA 参数变更后顶部后台运行仍可见且控制台展示引导条', async () => {
      const barReady = await app.run<boolean>("return h.jsBar(\"!document.querySelector('#browse').hidden\")")
      const guideText = await app.js<string>('console', "document.querySelector('.op-bg-guide')?.textContent ?? ''")
      const hasBtn = await app.js<boolean>('console', "!!document.querySelector('.op-bg-guide button[data-action=\"enter-background-browse\"]')")
      return barReady && hasBtn && guideText.includes('原百应页当前在前台') && guideText.includes('这不是账号异常')
    })

    // 前台未隐藏时先点一次讲解 1 号，验证告警内也有快捷按钮且前台零自动输入
    expect(await app.js('console', 'window.wzk.explainNow(1)')).toMatchObject({ ok: true })
    const failed1 = await k.waitRecent('前台拦阻 1 号', r => r.kind === 'explain' && r.cartIndex === 1 && r.status !== 'executing')
    expect(failed1.status).toBe('failed')
    expect(failed1.detail).toContain('原直播页当前在前台显示')
    expect(await app.run('return h.frontInputs.filter(([, visible]) => visible)')).toEqual([])
    await until('告警条出现开启后台运行快捷按钮', () => app.js<boolean>('console', "!!document.querySelector('.alerts button[data-action=\"enter-background-browse\"]')"))

    // 反馈预览附带脱敏的后台工作页诊断，严禁泄漏查询参数或敏感串
    const preview = await app.js<{ sections: Array<{ id: string; text: string }> }>('console', "window.wzkFeedback.preview({ kind: 'bug', description: '二店前台测试' })")
    const basicText = preview.sections.find(s => s.id === 'basic')?.text ?? ''
    expect(basicText).toContain('后台工作页：')
    expect(basicText).not.toContain('SECRET_QUERY_9988')
    expect(basicText).not.toContain('spa_room')

    // 直接在控制台操作台一键点“开启后台运行”：打开浏览副本、隐藏原页、进入待确认同场（不跳过人工确认）
    await app.js('console', "document.querySelector('.op-bg-guide button[data-action=\"enter-background-browse\"]').click(); true")
    await until('控制台一键开启后台运行后进入待确认同场', async () => {
      const checkVisible = await app.run<boolean>("return h.jsBar(\"!document.querySelector('#check').hidden\")")
      const hiddenWork = await app.run<boolean>('return !!h.copy && !h.view.getVisible()')
      const guideText = await app.js<string>('console', "document.querySelector('.op-bg-guide')?.textContent ?? ''")
      return checkVisible && hiddenWork && guideText.includes('待确认同场')
    })

    // 在左侧 webTabs 点“确认同一场”：控制台引导条自动消失、等待告警清除，随后 1 号讲解在隐藏原页成功执行
    await app.run("await h.jsBar(\"document.querySelector('#confirm').click()\")")
    await until('确认同场后后台就绪且引导条收起', async () => {
      const ready = await app.run<boolean>("return h.jsBar(\"document.querySelector('#browse').dataset.status === 'ready'\")")
      const guideGone = await app.js<boolean>('console', "!document.querySelector('.op-bg-guide')")
      const alertGone = !(await k.state()).alerts.some(a => a.code === 'backgroundUnavailable')
      return ready && guideGone && alertGone
    })
    expect(await app.js('console', 'window.wzk.explainNow(1)')).toMatchObject({ ok: true })
    const ok1 = await k.waitRecent('确认同场后 1 号讲解成功', r => r.kind === 'explain' && r.cartIndex === 1 && r.id !== failed1.id && r.status !== 'executing')
    expect(ok1.status).toBe('succeeded')
    expect(await app.run('return h.frontInputs.filter(([, visible]) => visible)')).toEqual([])
    expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  } catch (err) {
    console.log('RD-0062 E2E 诊断:', {
      url: await app.run('return h.home?.getURL()').catch(() => null),
      barBrowseHidden: await app.run("return h.jsBar(\"document.querySelector('#browse')?.hidden\")").catch(() => null),
      pageWindow: await app.js('console', 'window.wzk.getPageWindowState()').catch(() => null),
      guideText: await app.js('console', "document.querySelector('.op-bg-guide')?.textContent ?? null").catch(() => null),
      hasBtn: await app.js('console', "!!document.querySelector('.op-bg-guide button[data-action=\"enter-background-browse\"]')").catch(() => null),
      state: await kit(app).state().then(s => ({ mode: s.mode, liveStartedAt: s.liveStartedAt, alerts: s.alerts.slice(0, 3) })).catch(() => null)
    })
    throw err
  } finally {
    await app.close()
  }
})

it.skipIf(!enabled)('RD-0063：浏览副本 dom-ready 后慢子资源不阻断确认同场，暂停态控制台可一键关闭浏览页返回原页且反馈带核验阶段码', { timeout: 85_000 }, async () => {
  requireBuild()
  const app = await launchApp({
    config: mockConfig({ levels, products: [] }),
    replay: '01:59 欢迎大家'
  })
  try {
    const k = kit(app)
    await app.run(`
      const home = h.home = h.need('page')
      const host = h.host = h.electron.BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === home))
      host.setOpacity(0); host.setIgnoreMouseEvents(true); host.setContentSize(1400, 800); host.showInactive()
      h.view = host.contentView.children.find(v => v.webContents === home)
      h.bar = h.electron.webContents.getAllWebContents().find(w => w.getURL().includes('/webTabs/index.html'))
      const hook = wc => {
        const send = wc.send.bind(wc)
        wc.send = (name, msg) => {
          if (name === 'page:setRules') msg.payload = { ...msg.payload, rules: arg }
          send(name, msg)
        }
      }
      hook(home)
      h.frontInputs = []
      const homeSend = home.sendInputEvent.bind(home)
      home.sendInputEvent = e => { h.frontInputs.push([e.type, h.view.getVisible()]); homeSend(e) }
      home.on('wzk-browse-page', wc => {
        h.copy = wc
        if (!wc) return
        hook(wc)
        // 模拟真实百应含直播视频预览/慢 CDN 子资源：dom-ready 后 isLoadingMainFrame() 依然返回 true
        wc.isLoadingMainFrame = () => true
      })
      h.jsBar = s => h.bar.executeJavaScript(s, true)
    `, BAIYING_RULES.rules)

    await k.switchPage('?variant=real&live=1&static=1&rowKeys=1&sync=1&listHeight=420&rowHeight=147&count=8', { waitRead: false })
    await until('原页取得首屏行标识', async () => (await k.state()).cart?.some(r => r.cartIndex === 1 && r.pageRowId))
    await k.resume()

    // 1. 一键开启后台运行：即使浏览副本 isLoadingMainFrame() 恒为 true，dom-ready + 直播快照到达后必须正常进入待确认同场
    await until('操作台出现开启后台运行按钮', () => app.js<boolean>('console', "!!document.querySelector('.op-bg-guide button[data-action=\"enter-background-browse\"]')"))
    await app.js('console', "document.querySelector('.op-bg-guide button[data-action=\"enter-background-browse\"]').click(); true")
    await until('慢子资源场景下仍进入待确认同场（不 12s 卡死）', async () => {
      const checkVisible = await app.run<boolean>("return h.jsBar(\"!document.querySelector('#check').hidden\")")
      const status = await app.run<string>("return h.jsBar(\"document.querySelector('#browse').dataset.status\")")
      return checkVisible && status === 'confirmable'
    }, 15_000)

    // 2. 点击「确认同一场」不被慢子资源吞掉，确认后隐藏原页可正常讲解 1 号
    await app.run("await h.jsBar(\"document.querySelector('#confirm').click()\")")
    await until('慢子资源场景下确认同场后后台就绪', () => app.run<boolean>("return h.jsBar(\"document.querySelector('#browse').dataset.status === 'ready'\")"))
    expect(await app.js('console', 'window.wzk.explainNow(1)')).toMatchObject({ ok: true })
    const ok1 = await k.waitRecent('确认同场后 1 号讲解成功', r => r.kind === 'explain' && r.cartIndex === 1 && r.status !== 'executing')
    expect(ok1.status).toBe('succeeded')
    expect(await app.run('return h.frontInputs.filter(([, visible]) => visible)')).toEqual([])

    // 3. 模拟浏览副本异常断网进入暂停态：反馈诊断带核验阶段码，控制台出现“关闭浏览页返回原页”一键按钮并能清理返回原页
    await app.run(`await h.copy.mainFrame.executeJavaScript("window.dispatchEvent(new Event('offline'))")`)
    await until('副本离线后进入暂停态且控制台出现一键关闭浏览页按钮', async () => {
      const paused = (await k.state()).mode === 'paused'
      const hasCloseBtn = await app.js<boolean>('console', "!!document.querySelector('.op-bg-guide button[data-action=\"close-background-browse\"]')")
      return paused && hasCloseBtn
    })
    const preview = await app.js<{ sections: Array<{ id: string; text: string }> }>('console', "window.wzkFeedback.preview({ kind: 'bug', description: '二店暂停态诊断测试' })")
    const basicText = preview.sections.find(s => s.id === 'basic')?.text ?? ''
    expect(basicText).toContain('后台工作页：')
    expect(basicText).toContain('核验阶段：')
    expect(basicText).not.toContain('variant=real')

    await app.js('console', "document.querySelector('.op-bg-guide button[data-action=\"close-background-browse\"]').click(); true")
    await until('一键关闭浏览页后释放副本并返回原页', () => app.run<boolean>('return h.copy === null && h.view.getVisible()'))
    expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  } catch (err) {
    console.log('RD-0063 E2E 诊断:', {
      barStatus: await app.run("return h.jsBar(\"document.querySelector('#browse')?.dataset.status\")").catch(() => null),
      checkHidden: await app.run("return h.jsBar(\"document.querySelector('#check')?.hidden\")").catch(() => null),
      pageWindow: await app.js('console', 'window.wzk.getPageWindowState()').catch(() => null),
      guideText: await app.js('console', "document.querySelector('.op-bg-guide')?.textContent ?? null").catch(() => null),
      state: await kit(app).state().then(s => ({ mode: s.mode, alerts: s.alerts.slice(0, 3) })).catch(() => null)
    })
    throw err
  } finally {
    await app.close()
  }
})
