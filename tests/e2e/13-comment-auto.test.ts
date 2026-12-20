/**
 * 链路 13：回复评论的自动档（CLAUDE.md 第 14 条，commentReply.level 'auto'）。
 * - 假页面来一条能匹配标准答案的评论 → 进倒数（约 3 秒）→ 假页面的回复框收到文字并发出 → 回读成功。
 * - 倒数期间点“取消” → 不发。
 * - 倒数期间一键接管 → 不发。
 * 三条评论用三条不同的标准答案、三个不同的昵称（同一条答案、同一个昵称 120 秒内只提一次）。
 * 评论是假页面自己的测试接口加进去的，不是点击；全程不对时间点，只等状态。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ActionRecord } from '@shared/types'
import { launchWithScreen, until, type App } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

const ANSWERS = {
  warranty: '整机保修一年，有问题联系客服',
  invoice: '可以开发票，下单时备注抬头',
  gift: '今天下单都送一双袜子'
}

describe.skipIf(!enabled)('联调：回复评论自动发送', { timeout: 120_000 }, () => {
  let app: App
  let k: ReturnType<typeof kit>
  const viewerSays = (user: string, text: string): Promise<unknown> => app.js('page', `window.__mock.addComment(${JSON.stringify(user)}, ${JSON.stringify(text)})`)
  const summary = (): Promise<string> => app.js('console', "document.querySelector('.comment-activity')?.innerText || ''")
  const replies = (): Promise<string[]> => app.js('page', '[...window.__mock.state.replies]')
  const replyRecord = (text: string, timeoutMs = 30_000): Promise<ActionRecord> =>
    until(
      `提出回复「${text}」`,
      async () => {
        const s = await k.state()
        return [...s.pending, ...s.recent].find((r) => r.kind === 'replyComment' && r.replyText === text)
      },
      timeoutMs
    ).catch(async (error: unknown) => {
      // 偶发失败时带上现场：引擎状态、回复请求、评论助手读到了几条
      const s = await k.state().catch(() => undefined)
      const c = await app.js<{ recentCount: number }>('console', 'window.wzk.getComments()').catch(() => undefined)
      const replies = s ? [...s.pending, ...s.recent].filter((r) => r.kind === 'replyComment').map((r) => ({ 状态: r.status, 说明: r.detail, 内容: r.replyText })) : []
      throw new Error(`${error instanceof Error ? error.message : String(error)}\n引擎：${s ? `${s.mode}，开播时间${s.liveStartedAt ? '有' : '没有'}` : '?'}；评论助手内存里 ${c?.recentCount ?? '?'} 条\n回复请求：${JSON.stringify(replies)}`)
    })
  const finished = (id: string): Promise<ActionRecord> => k.waitRecent('这条回复的结果', (r) => r.id === id && r.status !== 'executing' && r.status !== 'countdown', 40_000)

  beforeAll(async () => {
    requireBuild()
    app = await launchWithScreen({
      config: {
        ...mockConfig(),
        commentReply: { enabled: true, level: 'auto', minIntervalSec: 10, maxPerSession: 60 },
        comments: {
          answers: [
            { id: 'warranty', answer: ANSWERS.warranty, keywords: ['保修'] },
            { id: 'invoice', answer: ANSWERS.invoice, keywords: ['发票'] },
            { id: 'gift', answer: ANSWERS.gift, keywords: ['赠品'] }
          ]
        }
      }
    }, true)
    k = kit(app)
    const startedAt = await k.uptime()
    await k.switchPage('static=1')
    await k.recordInput()
    // 与后面真正的新问同人同文。恢复不能补发，之后明确追加的新问仍应处理。
    await viewerSays('联调观众乙', '可以开发票吗')
    await until('暂停期间仅记录', async () => (await summary()).includes('已暂停'))
    await k.resume()
    // 评论助手把“启动后 5 秒内、以及第一条评论之后 3 秒内”到的评论都算作启动时页面上已有的，只记录不提回复。
    // 这是前提条件，不是对时间点：等软件再运行满 9 秒，之后加进去的评论才算新到的
    await until('过了评论助手的启动宽限期', async () => (await k.uptime()) - startedAt > 9, 30_000)
  })
  afterAll(async () => {
    await app?.close()
  })

  it('未匹配的评论显示处理原因，摘要可以缩放且不会带出原文或昵称', async () => {
    await viewerSays('联调观众零', '能刻字吗')
    await until('最近操作显示未命中', async () => (await summary()).includes('未命中可用的标准答案'))
    expect(await summary()).not.toMatch(/联调观众|刻字/)
    expect(await app.js('console', `(() => {
      const el = document.querySelector('.comment-activity')
      const before = el.style.cssText
      el.style.cssText = 'width:180px;font-size:20px'
      el.open = true
      const fits = el.scrollWidth <= el.clientWidth + 1
      el.open = false
      el.style.cssText = before
      return fits
    })()`)).toBe(true)
    expect(await replies()).toEqual([])
  })

  it('倒数期间点“取消”：不发，回复框里没有字，页面没有收到键盘输入', async () => {
    await viewerSays('联调观众甲', '这个有保修吗')
    const rec = await replyRecord(ANSWERS.warranty)
    expect(rec.status).toBe('countdown')
    expect(rec.level).toBe('auto')
    // 倒数约 3 秒
    expect((rec.deadlineAt ?? 0) - rec.createdAt).toBeGreaterThanOrEqual(2500)
    expect((rec.deadlineAt ?? 0) - rec.createdAt).toBeLessThanOrEqual(3500)
    await until('控制台上点到“取消”', () =>
      app.js<boolean>(
        'console',
        `(() => { const card = [...document.querySelectorAll('.pcard-reply')].find((c) => c.innerText.includes(${JSON.stringify(ANSWERS.warranty)})); const btn = card && card.querySelector('.btn-cancel'); if (!btn) return false; btn.click(); return true })()`
      )
    )
    const end = await finished(rec.id)
    expect(end.status).toBe('cancelled')
    // 过了原定的倒数时间，仍然没发
    await until('过了原定的倒数时间', async () => Date.now() > (rec.deadlineAt ?? 0) + 1500)
    expect(await replies()).toEqual([])
    expect((await k.inputs()).filter((e) => e.type === 'keydown')).toEqual([])
  })

  it('不取消：倒数完自动发，假页面的回复框收到文字并发出，回读成功，日志里有', async () => {
    await viewerSays('联调观众乙', '可以开发票吗')
    const rec = await replyRecord(ANSWERS.invoice)
    expect(rec.status).toBe('countdown')
    expect(rec.level).toBe('auto')
    // 倒数中列表重新挂载和排序，不多记、不多发，回看仍能等到原回复的最终状态。
    for (let i = 0; i < 2; i++) {
      await app.js('page', `(() => {
        const box = document.querySelector('.cl_w8')
        box.replaceChildren(...Array.from(box.children, (row) => row.cloneNode(true)).reverse())
      })()`)
    }
    const end = await finished(rec.id)
    expect(end.status).toBe('succeeded')
    await until('摘要显示已发送，自己的回显不冲掉处理结果', async () => (await summary()).includes('已发送'))
    await until('回看保留两条提问和各自的状态', async () => {
      const history = await app.js<{ rows: { text: string; status?: string }[] }>('console', 'window.wzk.getCommentHistory()')
      const matches = history.rows.filter((row) => row.text === '可以开发票吗')
      return matches.length === 2 && matches[0]?.status === '已暂停' && matches[1]?.status === '已发送'
    })
    // 没有提前发：发出去不早于倒数结束
    expect(end.statusAt).toBeGreaterThanOrEqual((rec.deadlineAt ?? 0) - 200)
    expect(await replies()).toEqual([ANSWERS.invoice])
    // 评论列表里多了自己发的这一条
    expect(await app.js<boolean>('page', `document.body.innerText.includes(${JSON.stringify(ANSWERS.invoice)})`)).toBe(true)
    const logs = app.logs().filter((l) => l['actionId'] === rec.id)
    expect(logs.some((l) => l['status'] === 'countdown')).toBe(true)
    expect(logs.some((l) => l['status'] === 'succeeded' && l['level'] === 'auto' && l['replyText'] === ANSWERS.invoice)).toBe(true)
    // 日志里不带观众昵称
    expect(JSON.stringify(logs)).not.toContain('联调观众乙')
  })

  it('倒数期间一键接管：不发；接管后来的评论也不提回复', async () => {
    // 两次发送至少隔 10 秒：等上一条发出去满 11 秒再来下一条评论
    const last = (await k.state()).recent.find((r) => r.kind === 'replyComment' && r.status === 'succeeded')
    await until('离上一条发送满 11 秒', async () => Date.now() - (last?.statusAt ?? 0) > 11_000, 30_000)
    await viewerSays('联调观众丙', '有赠品吗')
    const rec = await replyRecord(ANSWERS.gift)
    expect(rec.status).toBe('countdown')
    await k.takeover()
    await until('已暂停', async () => (await k.state()).mode === 'paused')
    const end = await finished(rec.id)
    expect(end.status).toBe('cancelled')
    await until('过了原定的倒数时间', async () => Date.now() > (rec.deadlineAt ?? 0) + 1500)
    expect(await replies()).toEqual([ANSWERS.invoice])
    // 暂停期间再来一条能匹配的评论：不提
    await viewerSays('联调观众丁', '保修多久呀')
    await until('接管后仍收到评论，显示已暂停', async () => (await summary()).includes('已暂停'), 20_000)
    const s = await k.state()
    expect([...s.pending, ...s.recent].filter((r) => r.kind === 'replyComment' && r.createdAt > end.statusAt)).toEqual([])
    expect(await replies()).toEqual([ANSWERS.invoice])
  })

  it('主进程没有报错，全程没有往外发请求', async () => {
    const p = await k.problems()
    expect(p.blocked).toEqual([])
    expect(p.mainErrors).toEqual([])
  })
})
