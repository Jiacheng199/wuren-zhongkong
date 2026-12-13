/**
 * 链路 14：话术记录（CLAUDE.md 第 15 条）。
 * - 开播状态下回放几句话 → 用户数据目录的 transcripts 下出现 话术-*.csv：开头有场次信息行，
 *   每句一行，有“时间”（真实时间）和“开播时长”两列。
 * - 重启软件（30 分钟内）→ 接着写同一个文件，不另开一个。
 * - 页面变成没开播 → 文件写一行“下播”收尾，这之后说的话不记。
 * 回放脚本每 2 秒说一句带编号的话，一直说到测试结束；不对时间点，只等文件里出现内容。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { launchApp, until, type App } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

/** 每 2 秒一句，句子里带这一轮的名字和编号 */
function script(name: string): string {
  const lines: string[] = []
  for (let i = 0; i < 600; i++) {
    const at = 2 + i * 2
    lines.push(`${String(Math.floor(at / 60)).padStart(2, '0')}:${String(at % 60).padStart(2, '0')} 这是${name}的话术编号${i + 1}`)
  }
  return lines.join('\n')
}

describe.skipIf(!enabled)('联调：话术记录', { timeout: 120_000 }, () => {
  let app: App | undefined
  let dataRoot: string | undefined
  let dir = ''
  let firstFile = ''

  const files = (): string[] => (existsSync(dir) ? readdirSync(dir).filter((f) => /^话术-.*\.csv$/.test(f)) : [])
  const read = (file: string): string => readFileSync(join(dir, file), 'utf8')
  /** 文件里记下的话术编号（某一轮的） */
  const numbers = (text: string, name: string): number[] => [...text.matchAll(new RegExp(`这是${name}的话术编号(\\d+)`, 'g'))].map((m) => Number(m[1]))

  afterAll(async () => {
    await app?.close()
  })

  it('开播状态下回放：transcripts 下出现 话术-*.csv，有场次信息行、时间和开播时长两列、这几句话', async () => {
    requireBuild()
    app = await launchApp({ config: mockConfig(), replay: script('第一轮') })
    dataRoot = app.dataRoot
    dir = join(app.userData, 'transcripts')
    const k = kit(app)
    // 假页面显示“已开播 12 分半”
    await until('软件读到开播时间', async () => (await k.state()).liveStartedAt !== undefined)
    firstFile = await until('出现话术文件，里面有 3 句以上', async () => {
      const f = files()[0]
      return f && numbers(read(f), '第一轮').length >= 3 ? f : undefined
    }, 40_000)
    expect(files()).toEqual([firstFile])
    const lines = read(firstFile).replace(/^﻿/, '').split(/\r?\n/).filter(Boolean)
    // 表头
    expect(lines[0]).toBe('时间,开播时长,内容,备注')
    // 开头有场次信息行（开播时间和来源）
    expect(lines[1]).toContain('开播')
    expect(lines[1]).toContain('页面读到的开播时间')
    // 每句一行：真实时间（今天）、开播时长（假页面已开播 12 分多）、内容
    const today = new Date()
    const ymd = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
    const said = lines.filter((l) => l.includes('这是第一轮的话术编号'))
    expect(said.length).toBeGreaterThanOrEqual(3)
    for (const l of said) {
      const [time, duration, text] = l.split(',')
      expect(time).toContain(ymd)
      expect(time).toMatch(/\d{2}:\d{2}:\d{2}/)
      expect(duration).toMatch(/^00:1[2-9]:\d{2}$/)
      expect(text).toMatch(/^这是第一轮的话术编号\d+$/)
    }
    // 编号连着，没有漏句、没有重复
    const ns = numbers(read(firstFile), '第一轮')
    expect(ns).toEqual(ns.map((_, i) => ns[0]! + i))
    // 只记文字：目录里没有任何音频文件
    expect(readdirSync(dir).filter((f) => /\.(wav|mp3|pcm|ogg|webm|m4a)$/i.test(f))).toEqual([])
    await app.close({ keepData: true })
    app = undefined
  })

  it('重启软件：接着写同一个文件，不另开；重启前记下的都还在', async () => {
    const before = numbers(read(firstFile), '第一轮')
    app = await launchApp({ dataRoot, replay: script('第二轮') })
    const k = kit(app)
    await until('软件读到开播时间', async () => (await k.state()).liveStartedAt !== undefined)
    await until('同一个文件里出现重启后的话', async () => numbers(read(firstFile), '第二轮').length >= 2, 40_000)
    expect(files()).toEqual([firstFile])
    const text = read(firstFile)
    // 退出时把攒着的写完了：重启前记下的一句不少
    expect(numbers(text, '第一轮').slice(0, before.length)).toEqual(before)
    // 表头只有一行
    expect(text.split('时间,开播时长,内容,备注').length - 1).toBe(1)
  })

  it('页面变成没开播：写一行“下播”收尾；之后说的话不记', async () => {
    const k = kit(app!)
    // 贴近真实的“没开播”页面：没有讲解按钮、没有开播时长
    await k.switchPage('variant=real', { waitRead: false })
    await until('软件认定已下播', async () => (await k.state()).liveStartedAt === undefined, 30_000)
    await until('文件里写了下播', async () => read(firstFile).includes('下播'), 20_000)
    const ended = read(firstFile)
    expect(ended).toMatch(/下播 .*本场总时长/)
    // 下播后回放还在说：用操作不到的办法知道“又说了几句”——等软件运行时间再过 3 句的工夫（每 2 秒一句）
    const t0 = await k.uptime()
    await until('下播后又说了至少 3 句', async () => (await k.uptime()) - t0 > 7, 30_000)
    expect(read(firstFile)).toBe(ended)
    expect(files()).toEqual([firstFile])
  })

  it('主进程没有报错，全程没有往外发请求', async () => {
    const k = kit(app!)
    const p = await k.problems()
    expect(p.blocked).toEqual([])
    expect(p.mainErrors).toEqual([])
  })
})
