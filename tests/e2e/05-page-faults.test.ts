/**
 * 链路 5：假页面的“改版”“点击没反应”“按钮改名”“登录失效”开关下，软件的表现要符合护栏：
 * 认得出来就照常做；认不出来、点了没反应、登录失效 → 告警、停掉自动执行，而不是乱点。
 *
 * 这一组不对“软件启动后第几秒”：语音回放脚本把“讲解 2 / 4 / 6 / 8 号链接”轮着说，每 3 秒一句，
 * 同一个号码每 12 秒再出现一次，一直说到测试结束。每一步都是：把页面切到对应的开关 → 等软件读到新页面
 * → 记下这一刻 → 等这之后出现的那个号码的口令 → 确认 → 等结果。机器再慢，也只是多等一轮口令。
 * 没人确认的口令 8 秒后自己作废，不会点页面。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { launchApp, until, type App } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

describe.skipIf(!enabled)('联调：页面改版、点击没反应、登录失效', () => {
  let app: App
  let k: ReturnType<typeof kit>

  beforeAll(async () => {
    requireBuild()
    const base = mockConfig()
    // 轮着说 20 分钟，足够慢机器跑完；测试结束时软件直接关掉
    const replay: string[] = []
    for (let i = 0; i < 400; i++) {
      const at = 3 + i * 3
      replay.push(`${String(Math.floor(at / 60)).padStart(2, '0')}:${String(at % 60).padStart(2, '0')} 讲解${[2, 4, 6, 8][i % 4]}号链接`)
    }
    app = await launchApp({
      config: { ...base, levels: { F1: 'confirm', F2: 'confirm', F3: 'confirm' }, limits: { ...base.limits, explainDedupeSec: 0, confirmExpireSec: 8 } },
      replay: replay.join('\n')
    })
    k = kit(app)
    await k.resume()
  })
  afterAll(async () => {
    await app?.close()
  })

  /**
   * 等“这一刻之后”说出来的某个号码的口令，返回它的最终记录；进了待确认就点确认。
   * 被挡掉的（上一句同号码的还没作废）和没来得及确认就作废的不算，接着等下一轮。
   */
  async function sayAndConfirm(cartIndex: number, after: number) {
    for (let round = 0; round < 6; round++) {
      const first = await until(
        `听到“讲解 ${cartIndex} 号”`,
        async () => {
          const s = await k.state()
          return [...s.pending, ...s.recent].find((r) => r.kind === 'explain' && r.cartIndex === cartIndex && r.createdAt > after && r.status !== 'blocked' && r.status !== 'expired')
        },
        40_000
      )
      if (first.status !== 'pendingConfirm') {
        if (first.status === 'executing') return k.waitRecent(`讲解 ${cartIndex} 号的结果`, (r) => r.id === first.id && r.status !== 'executing', 30_000)
        return first
      }
      // 点确认；点到之前它要是作废了，就不再点，等下一轮
      const done = await until(
        `讲解 ${cartIndex} 号确认后的结果`,
        async () => {
          const s = await k.state()
          if (s.pending.some((r) => r.id === first.id && r.status === 'pendingConfirm')) {
            await app.js(
              'console',
              `(() => { const card = [...document.querySelectorAll('.pcard')].find((c) => c.innerText.includes(${JSON.stringify(first.summary)})); const btn = card && card.querySelector('.btn-confirm'); if (btn) btn.click() })()`
            )
            return undefined
          }
          return s.recent.find((r) => r.id === first.id && r.status !== 'executing' && r.status !== 'pendingConfirm')
        },
        30_000
      )
      if (done.status !== 'expired') return done
      after = done.createdAt
    }
    throw new Error(`“讲解 ${cartIndex} 号”连着 6 轮都没来得及确认`)
  }
  const softwareClicks = async (): Promise<number> => (await k.inputs()).filter((e) => e.type === 'mousedown').length

  it('改版（样式名和层级全换，按钮文字不变）：照常认得出来，讲解 2 号成功', async () => {
    await k.switchPage('variant=v2')
    await k.recordInput()
    const t = Date.now()
    const done = await sayAndConfirm(2, t)
    expect(done.status).toBe('succeeded')
    expect((await k.page()).explaining).toBe(2)
    expect(await softwareClicks()).toBe(1)
    expect((await k.state()).alerts.filter((a) => a.code === 'elementMissing')).toEqual([])
  })

  it('点击没反应：只点一次，回读对不上 → 记失败、告警、停掉 4 号的自动执行', async () => {
    await k.switchPage('fault=noop')
    await k.recordInput()
    const t = Date.now()
    const done = await sayAndConfirm(4, t)
    expect(done.status).toBe('failed')
    expect(done.detail).toContain('已停止这个商品后续的自动执行')
    const s = await k.state()
    const alert = s.alerts.find((a) => a.code === 'pageActionFailed' || a.code === 'verifyMismatch')
    expect(alert?.feature).toBe('F2')
    await until('控制台显示告警', async () => (await k.consoleText()).includes('已停止这个商品后续的自动执行'))
    const page = await k.page()
    expect(page.explaining).toBe(0)
    // 页面收到 1 次点击（没反应），软件没有连点
    expect(page.clicks).toBe(1)
    expect(await softwareClicks()).toBe(1)
  })

  it('同一个商品再说一遍：降成“只提示”，不再进待确认，页面不再被点', async () => {
    const t = Date.now()
    const again = await sayAndConfirm(4, t)
    expect(again.status).toBe('hinted')
    expect(again.detail).toContain('之前操作失败，已停止自动执行')
    // 页面没有再被点：等到这之后又有一条 4 号的口令也只是提示（中间还穿插着别的号码）
    const later = await sayAndConfirm(4, again.createdAt)
    expect(later.status).toBe('hinted')
    expect(await softwareClicks()).toBe(1)
  })

  it('按钮文字被平台改了：找不到“讲解”按钮 → 一下都不点，记失败并告警', async () => {
    await k.switchPage('fault=renamed')
    await k.recordInput()
    const t = Date.now()
    const done = await sayAndConfirm(6, t)
    expect(done.status).toBe('failed')
    expect(await softwareClicks()).toBe(0)
    expect((await k.page()).clicks).toBe(0)
    expect((await k.state()).alerts.some((a) => a.code === 'pageActionFailed')).toBe(true)
  })

  it('登录失效：马上告警；这时的口令确认后一下都不点，记失败', async () => {
    await k.switchPage('fault=login', { waitRead: false })
    await k.recordInput()
    const alert = await until('登录失效告警', async () => (await k.state()).alerts.find((a) => a.code === 'loginExpired'))
    expect(alert.message).toContain('重新登录')
    await until('控制台显示登录失效', async () => (await k.consoleText()).includes('登录已失效'))
    const t = Date.now()
    const done = await sayAndConfirm(8, t)
    expect(done.status).toBe('failed')
    expect(await softwareClicks()).toBe(0)
  })

  it('页面恢复正常后：登录告警自动收掉；被停掉的商品仍然只提示，直到运营“接管 → 恢复”', async () => {
    await k.switchPage('')
    await k.recordInput()
    await until('登录失效告警收掉', async () => !(await k.state()).alerts.some((a) => a.code === 'loginExpired'))
    const t = Date.now()
    const still = await sayAndConfirm(4, t)
    expect(still.status).toBe('hinted')
    expect(await softwareClicks()).toBe(0)

    await k.takeover()
    await until('已暂停', async () => (await k.state()).mode === 'paused')
    await k.resume()
    const s = await k.state()
    expect(s.alerts.filter((a) => a.code === 'pageActionFailed' || a.code === 'verifyMismatch')).toEqual([])
  })

  it('主进程没有报错、没有没人接的异常，全程没有往外发请求', async () => {
    const p = await k.problems()
    expect(p.blocked).toEqual([])
    expect(p.mainErrors).toEqual([])
  })
})
