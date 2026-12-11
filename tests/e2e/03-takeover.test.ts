/**
 * 链路 3：一键接管。
 * 有一个动作正在执行（改价改到一半）、还有一个在等确认时点“一键接管”：
 * 1 秒内不再有任何点击；之后口令和脚本都不执行；只有运营点两下“恢复”才恢复。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { launchApp, sleep, until, type App } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

describe.skipIf(!enabled)('联调：一键接管', () => {
  let app: App
  let k: ReturnType<typeof kit>
  let pausedAt = 0
  let afterTakeover = 0
  let inputCount = 0

  beforeAll(async () => {
    requireBuild()
    app = await launchApp({
      config: mockConfig({
        levels: { F1: 'confirm', F2: 'confirm', F3: 'confirm' },
        limits: { ...mockConfig().limits, confirmExpireSec: 30 },
        // 假页面一打开就是“已开播 12 分 34 秒”，所以第 13 分钟 ≈ 启动后 26 秒
        timeline: [{ id: 'flash-3', name: '3 号秒杀', enabled: true, trigger: { type: 'atMinute', minute: 13 }, action: { kind: 'flashStart', productId: '10003', toPrice: 99, toStock: 20, durationMinutes: 5 } }]
      }),
      replay: ['00:20 讲解9号链接', '00:50 讲解 10 号链接'].join('\n')
    })
    k = kit(app)
    await k.resume()
  })
  afterAll(async () => {
    await app?.close()
  })

  it('准备：讲解 9 号在等确认，3 号改价确认后正在页面上一步步操作', async () => {
    await k.recordInput()
    const explain = await k.waitPending('讲解 9 号', (r) => r.kind === 'explain' && r.cartIndex === 9, 30_000)
    const flash = await k.waitPending('3 号改价', (r) => r.kind === 'flashStart', 40_000)
    expect(flash.summary).toContain('129 → 99')
    await k.confirm(flash)
    // 等到改价窗口已经打开、价格已经填成 99（后面还有“填库存”“点保存”两步没做）
    await until('改价窗口里价格已经填好', () => app.js<boolean>('page', `(() => { const i = document.querySelector('.mask_E1 input'); return !!i && Number(i.value) === 99 })()`), 15_000)
    const s = await k.state()
    expect(s.recent.find((r) => r.id === flash.id)?.status).toBe('executing')
    expect(s.pending.map((r) => r.id)).toEqual([explain.id])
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

  it('暂停期间再说口令：只记一条“已暂停，未执行”，不会自己恢复', async () => {
    const blocked = await k.waitRecent('10 号被拦下', (r) => r.kind === 'explain' && r.cartIndex === 10, 30_000)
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

  it('全程没有往外发任何网络请求，主进程和界面没有报错', async () => {
    expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  })
})
