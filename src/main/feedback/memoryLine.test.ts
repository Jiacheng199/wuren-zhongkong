import { describe, expect, it } from 'vitest'
import { memoryLines, pickTrend, pushSample, summarizeMemory, type MemSample } from './memoryLine'

const MB = 1024
const free = { freeGB: 10.24, totalGB: 31.8 }

describe('谁占的', () => {
  it('Windows 用不共用的那部分，各进程直接相加的数也留着；同一个进程里的几个页面连着写', () => {
    const s = summarizeMemory(
      [
        { pid: 1, type: 'Browser', workingSetKB: 200 * MB, privateKB: 120 * MB },
        { pid: 2, type: 'GPU', workingSetKB: 380 * MB, privateKB: 300 * MB },
        { pid: 3, type: 'network.mojom.NetworkService', workingSetKB: 80 * MB, privateKB: 30 * MB },
        { pid: 4, type: 'Tab', workingSetKB: 1050 * MB, privateKB: 980 * MB },
        { pid: 5, type: 'Tab', workingSetKB: 790 * MB, privateKB: 720 * MB }
      ],
      [
        { pid: 4, label: '直播大屏' },
        { pid: 5, label: '百应原页' },
        { pid: 5, label: '浏览副本' }
      ]
    )
    expect(s).toEqual({
      ownMB: 2150,
      sumMB: 2500,
      screenMB: 980,
      top: [
        { label: '直播大屏', mb: 980 },
        { label: '百应原页+浏览副本', mb: 720 },
        { label: '显卡进程', mb: 300 },
        { label: '主进程', mb: 120 },
        { label: '网络', mb: 30 }
      ]
    })
    expect(memoryLines(s, [], free)).toEqual([
      '内存：软件自己占 2150 MB（各进程直接相加是 2500 MB，共用部分重复算了），电脑还剩 10.2 GB（共 32 GB）；最多的：直播大屏 980、百应原页+浏览副本 720、显卡进程 300、主进程 120、网络 30'
    ])
  })

  it('没有不共用的数（Mac）就用工作集；没对上页面、不认识的进程按类型写，同名的合在一起，只列前 5', () => {
    const s = summarizeMemory(
      [
        { pid: 1, type: 'Browser', workingSetKB: 100 * MB },
        { pid: 2, type: 'Tab', workingSetKB: 90 * MB },
        { pid: 3, type: 'Tab', workingSetKB: 60 * MB },
        { pid: 4, type: 'Utility', workingSetKB: 40 * MB },
        { pid: 5, type: 'storage.mojom.StorageService', workingSetKB: 30 * MB },
        { pid: 6, type: 'audio.mojom.AudioService', workingSetKB: 20 * MB },
        { pid: 7, type: 'GPU', workingSetKB: 50 * MB },
        { pid: 8, type: 'network.mojom.NetworkService', workingSetKB: 10 * MB }
      ],
      [{ pid: 99, label: '已经关掉的页面' }]
    )
    expect(s.top).toEqual([
      { label: '其他页面', mb: 150 },
      { label: '主进程', mb: 100 },
      { label: '辅助进程', mb: 70 },
      { label: '显卡进程', mb: 50 },
      { label: '声音', mb: 20 }
    ])
    expect(s).not.toHaveProperty('screenMB')
    expect(memoryLines(s, [], free)[0]).toContain('软件自己占 400 MB（各进程直接相加，共用部分重复算了）')
  })
})

describe('有没有在涨', () => {
  const samples = (n: number): MemSample[] => Array.from({ length: n }, (_, i) => ({ atMin: 3 + i * 10, mb: 2400 + i }))

  it('点少全列，点多均匀抽 12 个，头尾都在', () => {
    expect(pickTrend(samples(12))).toEqual(samples(12))
    const picked = pickTrend(samples(144)).map((s) => s.atMin)
    expect(picked).toHaveLength(12)
    expect([picked[0], picked.at(-1)]).toEqual([3, 1433])
    const gaps = picked.slice(1).map((m, i) => m - picked[i]!)
    expect(Math.max(...gaps) - Math.min(...gaps)).toBeLessThanOrEqual(10)
  })

  it('超过上限丢最早的', () => {
    const list: MemSample[] = []
    for (const s of samples(150)) pushSample(list, s)
    expect(list).toHaveLength(144)
    expect([list[0]!.atMin, list.at(-1)!.atMin]).toEqual([63, 1493])
  })

  it('写成一行，大屏开着时把大屏的数也带上', () => {
    const now = summarizeMemory([{ pid: 1, type: 'Browser', workingSetKB: MB }], [])
    expect(memoryLines(now, [{ atMin: 3, mb: 1500 }, { atMin: 13, mb: 2510, screenMB: 980 }], free)[1]).toBe('内存走势（每 10 分钟记一次，单位 MB）：3 分 1500｜13 分 2510（大屏 980）')
  })
})
