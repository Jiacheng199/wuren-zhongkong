/**
 * 链路 3：一键接管。
 * 有一个动作正在执行（改价改到一半）、还有一个在等确认时点“一键接管”：
 * 1 秒内不再有任何点击；之后口令和脚本都不执行；只有运营点两下“恢复”才恢复。
 *
 * 不对“启动后第几秒”：口令“讲解 9 号链接”每 4 秒说一遍，一直说到测试结束（9 号的卡片 30 秒才作废，
 * 中间再说只会被“相同的动作正在处理中”挡掉，不会多出卡片）；第 13 分钟的脚本由测试自己把假页面的开播时长拨到。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { launchApp, sleep, until, type App } from './app'
import { cycleScript, enabled, kit, mockConfig, requireBuild } from './kit'

describe.skipIf(!enabled)('联调：一键接管', () => {
  let app: App
  let k: ReturnType<typeof kit>
  let pausedAt = 0
  let afterTakeover = 0
  let inputCount = 0

  beforeAll(async () => {
    requireBuild()
    // 只隔离旧单页执行器的改价、发放或逐商品熔断。默认模式的全场保护由严格后台用例独立核验。
    app = await launchApp({
      env: { WZK_E2E_SINGLE_PAGE: '1' },
      config: mockConfig({
        levels: { F1: 'confirm', F2: 'confirm', F3: 'confirm' },
        limits: { ...mockConfig().limits, confirmExpireSec: 30 },
        timeline: [{ id: 'flash-3', name: '3 号秒杀', enabled: true, trigger: { type: 'atMinute', minute: 13 }, action: { kind: 'flashStart', productId: '10003', toPrice: 99, toStock: 20, durationMinutes: 5 } }]
      }),
      replay: cycleScript(['讲解9号链接'], 4)
    })
    k = kit(app)
    // 先拨到“已开播 9 分钟”：准备好之前不会到第 13 分钟
    await k.setLiveElapsed(9 * 60)
    await k.resume()
  })
  afterAll(async () => {
    await app?.close()
  })

  it('准备：讲解 9 号在等确认，3 号改价确认后正在页面上一步步操作', async () => {
    await k.recordInput()
    const explain = await k.waitPending('讲解 9 号', (r) => r.kind === 'explain' && r.cartIndex === 9, 30_000)
    // 有了 9 号的卡片再到第 13 分钟
    await k.setLiveElapsed(12 * 60 + 55)
    const flash = await k.waitPending('3 号改价', (r) => r.kind === 'flashStart', 40_000)
    expect(flash.summary).toContain('129 → 99')
    await k.confirm(flash)
    // 等到改价窗口已经打开、价格已经填成 99（后面还有“填库存”“点保存”两步没做）
    await until('改价窗口里价格已经填好', () => app.js<boolean>('page', `(() => { const i = document.querySelector('.mask_E1 input'); return !!i && Number(i.value) === 99 })()`), 15_000)
    const s = await k.state()
    expect(s.recent.find((r) => r.id === flash.id)?.status).toBe('executing')
    // 9 号的卡片 30 秒作废；机器慢时可能已经换成下一张，只要求“正好一张 9 号的”
    expect(s.pending.map((r) => [r.kind, r.cartIndex])).toEqual([['explain', 9]])
    void explain
    expect((await k.page()).editing).toBe(3)
  })

  it('点“一键接管”：立刻变成已暂停，等确认的和执行中的都取消', async () => {
    await k.takeover()
    const s = await until('引擎已暂停', async () => {
      const now = await k.state()
      return now.mode === 'paused' ? now : undefined
    })
    pausedAt = s.pausedAt ?? 0
    expect(s.pausedBy).toBe('button')
    expect(s.pending).toEqual([])
    const cancelled = s.recent.filter((r) => r.status === 'cancelled')
    expect(cancelled.map((r) => r.kind).sort()).toEqual(['explain', 'flashStart'])
    expect(cancelled.every((r) => r.detail === '一键接管，已取消')).toBe(true)
    await until('控制台显示已暂停', async () => (await k.consoleText()).includes('已暂停'))
  })

  it('接管后 1 秒起，页面再没有收到任何鼠标点击和键盘输入；没有保存，价格没变', async () => {
    await sleep(6000)
    const inputs = await k.inputs()
    // 接管前软件确实在操作页面
    expect(inputs.filter((e) => e.at < pausedAt).length).toBeGreaterThan(2)
    // 护栏：接管后 1 秒内停下。实际上应该一下都没有，这里两个都查
    expect(inputs.filter((e) => e.at > pausedAt + 1000)).toEqual([])
    afterTakeover = inputs.filter((e) => e.at > pausedAt).length
    expect(afterTakeover).toBeLessThanOrEqual(1)
    const page = await k.page()
    expect(page.saves).toBe(0)
    expect(page.cart.find((p) => p.index === 3)).toMatchObject({ price: 129, stock: 106 })
    expect(page.explaining).toBe(0)
    inputCount = inputs.length
  })

  it('暂停期间再说口令：记“已暂停，未执行”，不会自己恢复', async () => {
    const blocked = await k.waitRecent('暂停后又听到 9 号', (r) => r.kind === 'explain' && r.cartIndex === 9 && r.createdAt > pausedAt, 30_000)
    expect(blocked.status).toBe('blocked')
    expect(blocked.detail).toBe('已暂停，未执行')
    expect((await k.state()).mode).toBe('paused')
    expect(await k.inputs()).toHaveLength(inputCount)
  })

  it('“恢复”只点一下不算数；点两下才恢复', async () => {
    await k.clickConsole('button.resume')
    await sleep(3500)
    expect((await k.state()).mode).toBe('paused')
    await k.resume()
    expect((await k.state()).mode).toBe('running')
    // 恢复后也不会把接管前取消的动作捡回来重做
    await sleep(2500)
    expect(await k.inputs()).toHaveLength(inputCount)
    expect((await k.page()).saves).toBe(0)
  })

  it('日志里有接管和恢复，写明来源和取消了几个动作', () => {
    const takeover = app.logs().find((l) => l['kind'] === 'takeover')
    expect(takeover?.['summary']).toContain('控制台按钮')
    expect(takeover?.['detail']).toContain('取消了 2 个未完成的动作')
    expect(app.logs().filter((l) => l['kind'] === 'resume')).toHaveLength(2)
  })

  it('在本软件任何窗口里按 F12（百应页面、控制台、开播配置、提词屏）：1 秒内停下，等确认的取消；页面收不到这个键', async () => {
    await k.clickFooter('开播配置')
    await k.clickFooter('提词屏')
    await until('开播配置和提词屏都打开', async () => !!(await k.prompterText()) && !!(await app.js('config', 'document.body.innerText')), 30_000)
    for (const [i, name] of ['page', 'console', 'config', 'prompter'].entries()) {
      if ((await k.state()).mode === 'paused') await k.resume()
      await k.waitPending('讲解 9 号', (r) => r.kind === 'explain' && r.cartIndex === 9, 30_000)
      // 按住不放：按下、重复、松开
      const pressedAt = await app.run<number>(
        `const wc = h.need(arg), at = Date.now()
         for (const e of [{ type: 'keyDown' }, { type: 'keyDown', modifiers: ['isautorepeat'] }, { type: 'keyUp' }]) wc.sendInputEvent({ ...e, keyCode: 'F12' })
         return at`,
        name
      )
      const s = await until(`${name} 里按 F12 后暂停`, async () => {
        const now = await k.state()
        return now.mode === 'paused' ? now : undefined
      })
      expect(s, name).toMatchObject({ pausedBy: 'hotkey', pending: [] })
      expect(s.pausedAt! - pressedAt, name).toBeLessThan(1000)
      expect(app.logs().filter((l) => l['kind'] === 'takeover' && String(l['summary']).includes('快捷键')), name).toHaveLength(i + 1)
    }
    // 整段时间百应页面没收到任何按键和点击
    expect(await k.inputs()).toHaveLength(inputCount)
    // 别的键照常到页面，也不会接管
    await k.resume()
    await app.run(`h.need('page').sendInputEvent({ type: 'keyDown', keyCode: 'F8' })`)
    await until('页面收到 F8', async () => (await k.inputs()).length === inputCount + 1)
    expect((await k.state()).mode).toBe('running')
  })

  it('接管按钮如实写：测试实例没注册全局键，叫运营点按钮', async () => {
    expect(await app.js('console', 'window.wzk.getAppSettings()')).toMatchObject({ takeoverHotkey: { active: [], failed: ['F12', 'Ctrl + F12'] } })
    expect(await app.js('console', 'window.wzk.setAppSettings({})')).toMatchObject({ takeoverHotkey: { active: [] } })
    await until('按钮上写着快捷键用不了', () => app.js<boolean>('console', `(document.querySelector('button.takeover')?.innerText ?? '').includes('快捷键用不了')`))
  })

  it('全程没有往外发任何网络请求，主进程和界面没有报错', async () => {
    expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  })
})
