/**
 * 链路 38：中控在控制台给主播发一句话，显示在提词屏上（反馈 20261228-235642-0b3b）。
 *
 * 1. 主进程：提词屏没开不收；开着就收，撤回就没了；一键接管暂停中照样收。
 * 2. 界面：点预设、打字都在 1 秒内上屏，控制台写还剩几秒；紧急和普通样式不同；窗口最小时“一键接管”也完整可见。
 *
 * 两条都查：引擎和告警没受影响，百应页面没收到任何输入，临时打的字不进日志。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEFAULT_PROMPTER_PRESETS, type PrompterMessageInput, type PrompterMessagesState, type PrompterSendResult } from '@shared/prompterMessage'
import type { EngineState } from '@shared/types'
import { launchApp, until, type App } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

const BAR = '.pmsg'
const SENT = '.pmsg-sent'
const MESSAGE = '[data-testid="prompter-operator-messages"] [data-message-id]'

/** 别处不会出现的字，最后拿来搜日志 */
const TYPED = '琉璃瓦暗号先停一下'
const NORMAL = DEFAULT_PROMPTER_PRESETS.find((p) => p.level === 'normal')!
const URGENT = DEFAULT_PROMPTER_PRESETS.find((p) => p.level === 'urgent')!

function messageKit(app: App) {
  const k = kit(app)
  const api = <T>(call: string): Promise<T> => app.js('console', `window.wzkPrompter.messages.${call}`)
  const send = (input: PrompterMessageInput): Promise<PrompterSendResult> => api(`send(${JSON.stringify(input)})`)
  const state = (): Promise<PrompterMessagesState> => api('get()')
  /** 提词屏加载好以后关掉后台节流，不然隐藏的窗口不出帧（同链路 37） */
  async function ready(): Promise<void> {
    await until('提词屏打开', () => app.js('prompter', "!!document.querySelector('.pp-top')"))
    await app.run("h.need('prompter').setBackgroundThrottling(false)")
    await until('主进程知道提词屏开着', async () => (await state()).screenOpen)
  }
  /** 引擎照样是原来的样子，百应页面什么都没收到，临时打的字没留下来 */
  async function expectUntouched(before: EngineState): Promise<void> {
    const now = await k.state()
    expect(now.alerts).toEqual(before.alerts)
    expect(now.pending).toEqual(before.pending)
    expect(now.recent).toEqual(before.recent)
    expect(await k.inputs()).toEqual([])
    expect(await app.js('page', '({ clicks: __mock.state.clicks, replies: __mock.state.replies, host: __mock.state.hostMessages, box: __mock.replyBox()?.value || "", hostBox: __mock.hostBox()?.value || "" })')).toEqual({ clicks: 0, replies: [], host: [], box: '', hostBox: '' })
    const dir = join(app.userData, 'logs')
    const logs = readdirSync(dir).map((name) => readFileSync(join(dir, name), 'utf8')).join('')
    const mine = app.logs().filter((l) => l['kind'] === 'prompterMessage').map((l) => String(l['summary']))
    expect(mine.some((s) => s.includes(`临时打的 ${TYPED.length} 个字`))).toBe(true)
    expect(mine.some((s) => s.includes(`预设：${URGENT.text}`))).toBe(true)
    for (const text of [logs, app.output(), JSON.stringify(now)]) expect(text).not.toContain('琉璃瓦')
    expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  }
  /** static=1：假页面自己不刷评论 */
  async function start(): Promise<EngineState> {
    await k.switchPage('static=1')
    await k.recordInput()
    await k.resume()
    return k.state()
  }
  async function takeover(): Promise<void> {
    await k.takeover()
    await until('已经暂停', async () => (await k.state()).mode === 'paused')
  }
  return { k, send, state, api, ready, expectUntouched, start, takeover }
}

describe.skipIf(!enabled)('联调：中控给主播发消息', { timeout: 120_000 }, () => {
  it('主进程：提词屏没开不收，开着就收，撤回就没了，暂停中照样收', async () => {
    requireBuild()
    const app = await launchApp({ config: mockConfig(), replay: '01:59 欢迎大家' })
    try {
      const m = messageKit(app)
      const before = await m.start()
      const typed: PrompterMessageInput = { text: TYPED, level: 'normal' }
      const preset: PrompterMessageInput = { text: URGENT.text, level: 'urgent', presetId: URGENT.id }

      expect(await m.send(typed)).toMatchObject({ ok: false, reason: 'closed' })
      expect(await m.state()).toEqual({ screenOpen: false, messages: [] })

      await app.js('console', "window.wzk.openWindow('prompter')")
      await m.ready()
      const first = await m.send(typed)
      expect(first).toMatchObject({ ok: true })
      expect((await m.state()).messages).toMatchObject([{ text: TYPED, level: 'normal' }])
      // 提词屏拿到的是同一份
      expect(await app.js('prompter', 'window.wzkPrompter.messages.get()')).toMatchObject({ screenOpen: true, messages: [{ text: TYPED }] })
      await m.api(`withdraw(${JSON.stringify(first.ok && first.id)})`)
      expect((await m.state()).messages).toEqual([])
      expect((await m.k.state()).mode).toBe('running')

      await m.takeover()
      const second = await m.send(preset)
      expect(second).toMatchObject({ ok: true })
      expect((await m.state()).messages).toMatchObject([{ text: URGENT.text, level: 'urgent' }])
      await m.api(`withdraw(${JSON.stringify(second.ok && second.id)})`)

      await app.js('console', "window.wzk.closeWindow('prompter')")
      await until('主进程知道提词屏关了', async () => !(await m.state()).screenOpen)
      expect(await m.send(typed)).toMatchObject({ ok: false, reason: 'closed' })
      await m.expectUntouched(before)
    } finally {
      await app.close()
    }
  })

  it('界面：1 秒内上屏并写还剩几秒，紧急更醒目，能撤回，暂停中照样发，最小的窗口里“一键接管”完整可见', async () => {
    requireBuild()
    const app = await launchApp({ config: mockConfig(), replay: '01:59 欢迎大家' })
    try {
      const m = messageKit(app)
      const click = (text: string, within = BAR): Promise<unknown> =>
        until(`控制台上点“${text}”`, () =>
          app.js<boolean>('console', `(() => { const b = [...document.querySelectorAll(${JSON.stringify(`${within} button`)})].find((x) => x.textContent.trim() === ${JSON.stringify(text)} && !x.disabled); if (!b) return false; b.click(); return true })()`)
        )
      const type = (text: string): Promise<unknown> =>
        until('打字框里填上字', () =>
          app.js<boolean>('console', `(() => {
            const input = document.querySelector('${BAR} input')
            if (!input) return false
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(text)})
            input.dispatchEvent(new Event('input', { bubbles: true }))
            return true
          })()`)
        )
      const barText = (): Promise<string> => app.js('console', `document.querySelector('${BAR}')?.innerText ?? ''`)
      /** 控制台上写的“剩 N 秒”；还没显示出来就没有 */
      const left = (text: string): Promise<number | undefined> =>
        app.js<string>('console', `[...document.querySelectorAll('${SENT}')].find((x) => x.innerText.includes(${JSON.stringify(text)}))?.innerText ?? ''`)
          .then((t) => Number(/剩\s*(\d+)\s*秒/.exec(t)?.[1]) || undefined)
      /** 提词屏上从上到下的消息；没画在屏幕里的不算 */
      const shown = (): Promise<Array<{ text: string; urgent: boolean; background: string; size: number }>> =>
        app.js('prompter', `[...document.querySelectorAll('${MESSAGE}')]
          .filter((el) => { const r = el.getBoundingClientRect(); return r.height > 0 && r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth })
          .map((el) => ({ text: el.textContent, urgent: el.classList.contains('pm-urgent'), background: getComputedStyle(el).backgroundColor, size: parseFloat(getComputedStyle(el).fontSize) }))`)
      const onScreen = (text: string): Promise<{ urgent: boolean; background: string; size: number }> =>
        until(`“${text}”1 秒内上屏`, async () => (await shown()).find((x) => x.text.includes(text)), 1_000)
      /** “一键接管”整个在窗口里，没有被别的东西盖住 */
      const expectTakeoverVisible = async (): Promise<void> => {
        expect(await app.js('console', `(() => {
          const b = document.querySelector('button.takeover')
          const r = b.getBoundingClientRect()
          const x = r.x + r.width / 2, y = r.y + r.height / 2
          return { inside: r.height > 0 && r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth,
            open: [[x, y], [x, r.top + 3], [x, r.bottom - 3], [r.left + 6, y], [r.right - 6, y]].every(([px, py]) => b.contains(document.elementFromPoint(px, py))) }
        })()`)).toEqual({ inside: true, open: true })
      }

      const before = await m.start()
      // 全程用主窗口允许的最小尺寸
      await app.run(`
        const wc = h.need('console')
        wc.setBackgroundThrottling(false)
        h.electron.BaseWindow.getAllWindows().find((w) => w.contentView.children.some((v) => v.webContents === wc)).setSize(960, 640)
      `)
      await until('窗口变小', () => app.js<boolean>('console', 'innerHeight <= 640'))

      // 没开：说明白，没有能发的按钮
      await until('控制台写着提词屏没开', async () => (await barText()).includes('提词屏没开'))
      expect(await barText()).not.toContain(NORMAL.text)
      await expectTakeoverVisible()
      await click('打开提词屏')
      await m.ready()

      await click(NORMAL.text)
      const normal = await onScreen(NORMAL.text)
      expect(normal.urgent).toBe(false)
      // 要等提词屏真的画出两帧才回报；测试里窗口藏着，Windows 上一秒只出一帧
      const seconds = await until('控制台写还剩几秒', () => left(NORMAL.text), 3_000)
      // 普通 20 秒；控制台的时钟最多晚 0.2 秒，刚发出去时可能算成 21
      expect(seconds).toBeLessThanOrEqual(21)
      await until('剩余秒数在减少', async () => ((await left(NORMAL.text)) ?? 99) < seconds, 3_000)

      await click('打字')
      await type(TYPED)
      await click('紧急')
      const urgent = await onScreen(TYPED)
      expect(urgent.urgent).toBe(true)
      expect(urgent.background).not.toBe(normal.background)
      expect(urgent.size).toBeGreaterThan(normal.size)
      expect((await shown()).map((x) => x.urgent)).toEqual([true, false])
      expect(await until('紧急的也写还剩几秒', () => left(TYPED), 3_000)).toBeGreaterThan(21)
      // 打字的地方展开着、又有两条已发的，占得最多
      await expectTakeoverVisible()

      await until('点“撤回”', () =>
        app.js<boolean>('console', `(() => { const b = [...document.querySelectorAll('${SENT}')].find((x) => x.innerText.includes(${JSON.stringify(NORMAL.text)}))?.querySelector('button'); b?.click(); return !!b })()`)
      )
      await until('撤回的 1 秒内从两边消失', async () => !(await shown()).some((x) => x.text.includes(NORMAL.text)) && (await left(NORMAL.text)) === undefined, 1_000)
      expect((await shown()).map((x) => x.text).join()).toContain(TYPED)
      expect((await m.k.state()).mode).toBe('running')

      await m.takeover()
      expect((await shown()).map((x) => x.text).join()).toContain(TYPED)
      await click(URGENT.text)
      await onScreen(URGENT.text)
      const paused = await m.k.state()
      expect(paused).toMatchObject({ mode: 'paused', pausedBy: 'button' })
      await until('画出来的都记成功', async () => app.logs().filter((l) => l['kind'] === 'prompterMessage' && l['status'] === 'succeeded').length === 3)
      await m.expectUntouched(before)
    } finally {
      await app.close()
    }
  })
})
