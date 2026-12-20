/**
 * 链路 9：评论助手（提词屏的“观众在问什么”）。
 * - 假页面的评论流里，同一类问题被 3 个不同的人问到 → 提词屏出现高频问题、几个人问、标准答案。
 * - 引流评论（加微信）只标红提示。
 * - 评论只读：页面没有收到任何点击和键盘输入；评论原话不写进操作日志。
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { classifyRecording } from '../../src/main/comments/classification'
import { csvLine } from '../../src/main/comments/csv'
import type { CommentAssistantState } from '../../src/main/comments/types'
import type { CommentHistory } from '@shared/recap'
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

  it('评论只读：页面没有收到任何点击和键盘输入；引擎里没有任何动作；评论原话不进操作日志', async () => {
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

  it('开播首屏、同文连发、刷新重连、下播收尾都在同一场，复盘能逐条回看', { timeout: 120_000 }, async () => {
    const history = (): Promise<CommentHistory> => app.js('console', 'window.wzk.getCommentHistory()')
    // 关闭假页面定时发言，确保两次读取之间仅增加下面明确发送的评论。
    await k.switchPage('static=1')
    await until('开始采集首屏', async () => (await history()).rows.length >= 5)
    for (let i = 0; i < 4; i++) await viewerSays('测试观众', '连续发言')
    const first = await until('四次发言均已记录', async () => {
      const h = await history()
      return h.rows.filter((r) => r.text === '连续发言').length === 4 ? h : undefined
    })
    expect(first.rows[0]?.text).toBe('3 号链接多少钱')
    const recorded = (await comments()).recentCount
    for (let i = 0; i < 4; i++) {
      await app.js('page', `(() => {
        const box = document.querySelector('.cl_w8')
        box.replaceChildren(...Array.from(box.children, (row) => row.cloneNode(true)).reverse())
      })()`)
      await sleep(150)
    }
    expect((await comments()).recentCount).toBe(recorded)
    await k.switchPage('static=1')
    const before = (await comments()).recentCount
    for (let start = 0; start < 100; start += 20) {
      await app.js('page', `for (let i = ${start}; i < ${start + 20}; i++) window.__mock.addComment('测试观众', '滚动评论' + i)`)
    }
    await viewerSays('末位观众', '最后一条可见评论')
    await until('收到最后一条', async () => (await comments()).recentCount >= before + 101)
    // 在原页面下播，保留末屏，验证状态变化本身能结束记录。
    await app.js('page', `[...document.querySelectorAll('span')].find((e) => e.textContent === '直播中').textContent = '已下播'`)
    await until('下播', async () => (await k.state()).liveStartedAt === undefined, 40_000)
    await viewerSays('末位观众', '下播后不记录')
    const ended = await history()
    expect(ended.files).toEqual([first.selected])
    expect(ended.rows.slice(0, -101)).toEqual(first.rows)
    expect(ended.rows.slice(-101, -1).map((r) => r.text)).toEqual(Array.from({ length: 100 }, (_, i) => '滚动评论' + i))
    expect(ended.rows.at(-1)?.text).toBe('最后一条可见评论')
    const saved = await app.js<{comments: number; commentFile: string}>('console', '(async () => (await window.wzk.getRecap((await window.wzk.listRecaps())[0].id)).saved)()')
    expect(saved).toMatchObject({ comments: ended.rows.length, commentFile: first.selected })
    expect(await k.clickFooter('复盘')).toBe(true)
    await until('进入评论回看', () => app.js('recap', `(() => {
      const button = [...document.querySelectorAll('button')].find((b) => b.textContent === '评论回看')
      if (!button || button.disabled) return false
      button.click()
      return true
    })()`).catch(() => false), 30_000)
    const firstPage = await until('显示开播首屏', async () => {
      const body = await app.js<string>('recap', 'document.body.innerText')
      return body.includes('返回复盘') && !body.includes('正在读') ? body : undefined
    })
    expect(firstPage).toContain('3 号链接多少钱')
    expect(firstPage).toContain('下一页')
    await app.js('recap', `document.querySelector('[aria-label="评论翻页"] button:last-child').click()`)
    const text = await until('翻页看到下播前的评论', async () => {
      const body = await app.js<string>('recap', 'document.body.innerText')
      return body.includes('最后一条可见评论') ? body : undefined
    }, 30_000)
    expect(text).toContain('滚动评论99')
    expect(text).toContain('已暂停')
    expect(text).toContain('末位观众')
    expect(text).toContain('本场未归类')
    expect(await app.js('recap', `document.querySelector('[aria-label="整场评论"] li:last-child .rc-author span').textContent`)).toBe('评论')
    for (const tab of ['live', 'recap']) {
      await app.js('navigation', `document.querySelector('[data-nav="${tab}"]').click()`)
      await until('切到' + tab, () => app.js('navigation', `!!document.querySelector('[data-nav="${tab}"][aria-current="page"]')`))
    }
    expect(await app.js('recap', 'document.body.innerText')).toContain('最后一条可见评论')

    // 旧文件中有两条跨页的重读。仅在隔离的模拟应用目录中放入测试数据。
    const prior = '评论-2025-12-12-1300.csv'
    const path = join(app.userData, 'comments', prior)
    const line = (id: number, state: string) => csvLine(['2025-12-12 13:00:01', '1', '同文连发', state, 'm' + String(id).padStart(32, '0')])
    const raw = csvLine(['时间', '开播后第几分钟', '内容', '回复状态', '评论标识']) +
      Array.from({ length: 100 }, (_, i) => line(i, '首批评论，仅记录')).join('') + line(0, '已发送') + line(0, '页面重读，仅记录')
    writeFileSync(path, raw)
    await classifyRecording(path, async () => '[{"id":0,"category":"好评"}]', new AbortController().signal)
    const refresh = () => app.js('recap', `[...document.querySelectorAll('button')].find(b => b.textContent === '刷新').click()`)
    const select = (file: string) => app.js('recap', `(() => {
      const menu = document.querySelector('[aria-label="选择评论场次"]')
      menu.value = ${JSON.stringify(file)}
      menu.dispatchEvent(new Event('change', { bubbles: true }))
    })()`)
    await refresh()
    await until('可切到旧场次', () => app.js('recap', `!!document.querySelector('option[value="${prior}"]')`))
    await select(prior)
    for (let i = 0; i < 2; i++) {
      const body = await until('旧场次只显示去重后的一页', async () => {
        const text = await app.js<string>('recap', 'document.body.innerText')
        return text.includes('共 100 条') && !text.includes('正在读') ? text : undefined
      })
      expect(body).not.toContain('下一页')
      expect(body).toContain('已发送')
      expect(body).toContain('昵称未记录')
      expect(body).toContain('已由评论回复模型归类')
      expect(await app.js('recap', `document.querySelectorAll('.rc-category').length`)).toBe(100)
      expect(body).toContain('好评')
      expect(await app.js('recap', `document.querySelectorAll('[aria-label="整场评论"] li').length`)).toBe(100)
      if (i === 0) await refresh()
    }
    await select(first.selected!)
    await until('回到原场次，页数和条数恢复', async () => {
      const text = await app.js<string>('recap', 'document.body.innerText')
      return text.includes(`共 ${ended.rows.length} 条`) && text.includes('下一页') && !text.includes('同文连发')
    })
    expect(readFileSync(path, 'utf8')).toBe(raw)
    expect((await k.problems()).uiErrors).toEqual([])
    expect((await k.problems()).blocked).toEqual([])
  })
})
