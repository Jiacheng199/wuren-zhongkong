/**
 * 链路 7：重启以后一律是“已暂停”。
 * - 正常退出再启动：已暂停（原因：刚启动），不会接着上次的“运行中”。
 * - 运行中被直接杀掉（模拟崩溃、断电）再启动：已暂停（原因：崩溃后重启）并告警，等运营点“恢复”。
 * - 配置（档位、商品表）和操作日志都还在。
 */
import { afterAll, describe, expect, it } from 'vitest'
import { launchApp, sleep, until, type App } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

describe.skipIf(!enabled)('联调：重启后保持暂停', () => {
  let app: App | undefined
  let dataRoot: string | undefined

  afterAll(async () => {
    await app?.close()
  })

  it('第一次启动：恢复成运行中，然后正常退出', async () => {
    requireBuild()
    app = await launchApp({ config: mockConfig({ levels: { F1: 'hint', F2: 'confirm', F3: 'hint' } }) })
    dataRoot = app.dataRoot
    const k = kit(app)
    await k.resume()
    expect((await k.state()).mode).toBe('running')
    await app.close({ keepData: true })
    app = undefined
  })

  it('正常退出后再启动：已暂停（刚启动），没有“异常退出”的告警；配置和日志还在', async () => {
    app = await launchApp({ dataRoot })
    const k = kit(app)
    const s = await k.state()
    expect(s.mode).toBe('paused')
    expect(s.pausedBy).toBe('startup')
    expect(s.alerts.filter((a) => a.code === 'crashRecovery')).toEqual([])
    expect(s.levels.F2).toBe('confirm')
    expect(app.logs().some((l) => l['kind'] === 'resume')).toBe(true)
    // 再恢复成运行中，然后直接杀掉
    await k.resume()
    await sleep(1500)
    await app.kill({ keepData: true })
    app = undefined
  })

  it('运行中被杀掉后再启动：已暂停（崩溃后重启）并告警，不会自己恢复', async () => {
    app = await launchApp({ dataRoot })
    const k = kit(app)
    const s = await until('读到状态', async () => {
      const now = await k.state()
      return now.alerts.some((a) => a.code === 'crashRecovery') ? now : undefined
    })
    expect(s.mode).toBe('paused')
    expect(s.pausedBy).toBe('crashRecovery')
    await until('控制台显示已暂停', async () => (await k.consoleText()).includes('已暂停'))
    await sleep(3000)
    expect((await k.state()).mode).toBe('paused')
    expect((await k.page()).clicks).toBe(0)
    // 运营点“恢复”才恢复
    await k.resume()
    expect((await k.state()).mode).toBe('running')
  })
})
