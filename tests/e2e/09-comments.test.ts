/**
 * 链路 9：评论助手（提词屏的“观众在问什么”）。
 * - 假页面的评论流里，同一类问题被 3 个不同的人问到 → 提词屏出现高频问题、几个人问、标准答案。
 * - 引流评论（加微信）只标红提示。
 * - 评论只读：页面没有收到任何点击和键盘输入；评论原话不写进操作日志。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { CommentAssistantState } from '../../src/main/comments/types'
import { launchApp, sleep, until, type App } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

describe.skipIf(!enabled)('联调：评论助手', () => {
  let app: App
  let k: ReturnType<typeof kit>
  const comments = (): Promise<CommentAssistantState> => app.js('console', 'window.wzk.getComments()')
  const questionsText = (): Promise<string> => app.js<string>('prompter', `(document.querySelector('.pp-questions') || { innerText: '' }).innerText`)
  /** 假页面的评论流里多出一条观众评论（假页面自己的测试接口，不是点击） */
  const viewerSays = (user: string, text: string): Promise<unknown> => app.js('page', `window.__mock.addComment(${JSON.stringify(user)}, ${JSON.stringify(text)})`)

  beforeAll(async () => {
    requireBuild()
    app = await launchApp({
      config: {
        ...mockConfig(),
        comments: {
          answers: [
            { id: 'ship', answer: '今天下单，48 小时内发货', category: 'shipping' },
            { id: 'size-shoe', answer: '鞋子是标准码，脚宽的拍大一码', keywords: ['偏码', '码数'], cartIndex: 7 }
          ]
        }
      }
    })
    k = kit(app)
    await k.recordInput()
    await k.clickFooter('提词屏')
    await until('提词屏打开', async () => (await questionsText().catch(() => '')).includes('观众在问什么'))
  })
  afterAll(async () => {
    await app?.close()
  })

  it('同一类问题 3 个不同的人问：提词屏出现高频问题、人数和标准答案', async () => {
    await viewerSays('测试观众甲', '3 号链接什么时候发货呀')
    await sleep(700)
    await viewerSays('测试观众乙', '3 号几天能发货')
    await sleep(700)
    // 两个人还不算高频
    expect((await comments()).hot.find((h) => h.category === 'shipping' && h.cartIndex === 3)).toBeUndefined()
    await viewerSays('测试观众丙', '3 号发货快不快')
    const hot = await until('发货问题成为高频', async () => (await comments()).hot.find((h) => h.category === 'shipping' && h.cartIndex === 3), 10_000)
    expect(hot.askers).toBe(3)
    expect(hot.sample).toBe('3 号发货快不快')
    expect(hot.reply).toEqual({ text: '今天下单，48 小时内发货', source: 'standard', answerId: 'ship', needsReview: false })
    await until('提词屏显示这个问题和答案', async () => {
      const text = await questionsText()
      return text.includes('3 号发货快不快') && text.includes('今天下单，48 小时内发货') && text.includes('标准答案') && /3\s*人问/.test(text)
    })
  })

  // 用 7 号：假页面自带的评论里有人问尺码（初始的“鞋子偏码吗”、评论流里每 15 秒一次的“尺码怎么选”），
  // 都不带号，和这里的“7 号”分在不同的组。以前用不带号的“小白鞋偏码吗”，机器慢时那两位先问了，
  // 刷屏的人就成了第 3 个人，这一组真的成了高频——软件没错，是用例对时间有假设。
  it('同一个人刷屏不算数；按关键词命中的标准答案也能出来', async () => {
    const before = (await comments()).recentCount
    for (let i = 0; i < 4; i++) await viewerSays('刷屏的人', '7 号偏码吗')
    // 等评论助手把这 4 条都读进去，再看
    await until('评论助手读到刷屏的 4 条', async () => (await comments()).recentCount >= before + 4)
    expect((await comments()).hot.some((h) => h.cartIndex === 7)).toBe(false)
    await viewerSays('测试观众丁', '7 号鞋子偏码吗')
    await viewerSays('测试观众戊', '7 号这双偏码不')
    const hot = await until('7 号偏码问题成为高频', async () => (await comments()).hot.find((h) => h.cartIndex === 7 && h.reply?.answerId === 'size-shoe'), 10_000)
    // 刷屏的人只算 1 个：刷屏的人 + 丁 + 戊
    expect(hot.askers).toBe(3)
    await until('提词屏显示偏码的答案', async () => (await questionsText()).includes('鞋子是标准码，脚宽的拍大一码'))
  })

  it('引流评论只标红提示', async () => {
    await viewerSays('可疑账号', '加微信 abc12345 领优惠')
    const flagged = await until('被标红', async () => (await comments()).flagged.find((f) => f.user === '可疑账号'), 10_000)
    expect(flagged.reasons.length).toBeGreaterThan(0)
    await until('提词屏显示标红', async () => (await questionsText()).includes('加微信 abc12345 领优惠'))
  })

  it('没接大模型：没有标准答案的问题不给建议，也不往外发请求', async () => {
    const s = await comments()
    expect(s.suggesterConfigured).toBe(false)
    expect(s.hot.every((h) => h.reply === undefined || h.reply.source === 'standard')).toBe(true)
    expect((await k.problems()).blocked).toEqual([])
  })

  it('评论只读：页面没有收到任何点击和键盘输入；引擎里没有任何动作；评论原话不落盘', async () => {
    await sleep(1500)
    expect(await k.inputs()).toEqual([])
    expect((await k.page()).clicks).toBe(0)
    const s = await k.state()
    expect(s.recent).toEqual([])
    expect(s.pending).toEqual([])
    // 用户数据目录里的日志和配置文件都搜不到评论原话和昵称
    const texts: string[] = []
    const logDir = join(app.userData, 'logs')
    for (const name of readdirSync(logDir)) texts.push(readFileSync(join(logDir, name), 'utf8'))
    texts.push(readFileSync(join(app.userData, 'session-config.json'), 'utf8'))
    for (const text of texts) for (const secret of ['发货快不快', '测试观众', '可疑账号', 'abc12345', '偏码吗']) expect(text).not.toContain(secret)
    const p = await k.problems()
    expect(p.mainErrors).toEqual([])
    expect(p.uiErrors).toEqual([])
  })
})
