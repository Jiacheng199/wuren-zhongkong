/**
 * 粗量资源占用：假页面场景下跑 40 秒（评论在刷、在线人数在跳、语音回放在说、脚本在走、有确认和点击），
 * 每 5 秒读一次 Electron 自己报的各进程 CPU 和内存。
 * 需求：直播中 CPU ≤ 15%、内存 ≤ 1.5GB。
 *
 * 注意这是下限：窗口没有显示（不画界面），假页面也比真实的百应页面轻得多。真实数字要在 Windows 直播电脑上、
 * 开着真实页面量。结果打印在测试输出里。
 */
import { cpus } from 'node:os'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { launchApp, sleep, type App } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

interface Metric {
  type: string
  cpu: number
  memoryKb: number
}

describe.skipIf(!enabled)('联调：内存和 CPU 占用（粗量）', () => {
  let app: App
  let k: ReturnType<typeof kit>

  beforeAll(async () => {
    requireBuild()
    const base = mockConfig()
    app = await launchApp({
      config: {
        ...base,
        levels: { F1: 'confirm', F2: 'confirm', F3: 'confirm' },
        limits: { ...base.limits, explainDedupeSec: 0 },
        timeline: [
          { id: 'notice', name: '提醒', enabled: true, trigger: { type: 'atMinute', minute: 13 }, action: { kind: 'prompterNotice', notice: '提醒大家点关注' } },
          { id: 'bag', name: '整点福袋', enabled: true, trigger: { type: 'atMinute', minute: 13 }, action: { kind: 'grantLuckyBag', targetName: '整点福袋' } }
        ]
      },
      replay: Array.from({ length: 9 }, (_, i) => `00:${String(8 + i * 5).padStart(2, '0')} 讲解${(i % 12) + 1}号链接`).join('\n')
    })
    k = kit(app)
    await k.resume()
    // 三个界面都开着
    await k.clickConsole('footer button:nth-of-type(1)')
    await k.clickConsole('footer button:nth-of-type(2)')
  })
  afterAll(async () => {
    await app?.close()
  })

  it('40 秒里：总内存不超过 1.5GB，平均 CPU 不超过整机的 15%', async () => {
    const read = (): Promise<Metric[]> => app.run('return h.electron.app.getAppMetrics().map((m) => ({ type: m.type + (m.name ? ":" + m.name : ""), cpu: m.cpu.percentCPUUsage, memoryKb: m.memory.workingSetSize }))')
    await read() // 第一次读只是起个头：CPU 百分比是“距上次读取以来”的
    const samples: Metric[][] = []
    const end = Date.now() + 40_000
    while (Date.now() < end) {
      await sleep(5000)
      // 有待确认的就确认掉，让软件真的去点页面
      for (const p of (await k.state()).pending) await k.confirm(p).catch(() => undefined)
      samples.push(await read())
    }
    const cores = cpus().length
    const cpuPerSample = samples.map((s) => s.reduce((sum, m) => sum + m.cpu, 0))
    const memPerSample = samples.map((s) => s.reduce((sum, m) => sum + m.memoryKb, 0) / 1024)
    const avgCpuOneCore = cpuPerSample.reduce((a, b) => a + b, 0) / cpuPerSample.length
    const maxCpuOneCore = Math.max(...cpuPerSample)
    const maxMem = Math.max(...memPerSample)
    const last = samples[samples.length - 1]!
    console.log(
      [
        `【资源占用（假页面、窗口不显示、${cores} 核）】`,
        `进程数 ${last.length}：` + last.map((m) => `${m.type} ${Math.round(m.memoryKb / 1024)}MB`).join('，'),
        `内存合计：最高 ${Math.round(maxMem)} MB`,
        `CPU 合计（按单核算）：平均 ${avgCpuOneCore.toFixed(1)}%，最高 ${maxCpuOneCore.toFixed(1)}%；折合整机 平均 ${(avgCpuOneCore / cores).toFixed(2)}%，最高 ${(maxCpuOneCore / cores).toFixed(2)}%`
      ].join('\n')
    )
    expect(maxMem).toBeLessThan(1536)
    expect(avgCpuOneCore / cores).toBeLessThan(15)
    // 这 40 秒里软件确实在干活
    expect((await k.page()).clicks).toBeGreaterThan(2)
  }, 70_000)
})
