// @vitest-environment jsdom
/** 提词屏上中控发来的话（RD-0095）：没有消息时和原来一样；哪种排版都看得到；真的画出来了才回报 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PROMPTER_MESSAGE_MAX, visibleMessages, type PrompterMessage, type PrompterMessagesState } from '@shared/prompterMessage'
import { DEMO_CONFIG, demoProductMetrics, demoPrompterMessages, demoPrompterScreen, demoState } from '../demo'
import { Prompter } from '../Prompter'
import { OperatorMessages } from './OperatorMessages'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const AT = 1_700_000_000_000
const msg = (id: string, text: string, level: PrompterMessage['level'] = 'normal', more: Partial<PrompterMessage> = {}): PrompterMessage => ({ id, text, level, at: AT, until: AT + 20_000, ...more })
const NORMAL = msg('n', '语速放慢一点')
const URGENT = msg('u', '价格说错了，先更正', 'urgent')
const LONG = msg('l', '字'.repeat(PROMPTER_MESSAGE_MAX), 'urgent')

/** old = 三块都没开的原来的排版 */
function show(messages: PrompterMessage[] | PrompterMessagesState | null | undefined, old = false, now = AT + 1000): string {
  return renderToStaticMarkup(
    h(Prompter, {
      state: demoState(AT, now),
      config: DEMO_CONFIG,
      comments: null,
      productMetrics: demoProductMetrics(AT, now),
      screen: old ? null : demoPrompterScreen(AT, now),
      ...(messages === undefined ? {} : { messages: Array.isArray(messages) ? { screenOpen: true, messages } : messages }),
      now,
      demo: true
    })
  )
}
const words = (html: string): string => html.replace(/<[^>]*>/g, ' ')

describe('提词屏上显示中控的话', () => {
  it('没有消息、过期了、旧版主程序没有这个接口：和原来完全一样', () => {
    for (const old of [false, true]) {
      const before = show(undefined, old)
      expect(before).not.toMatch(/class="[^"]*\bpm/)
      for (const none of [null, [], [msg('x', '过期了', 'urgent', { until: AT + 1000 })]]) expect(show(none, old)).toBe(before)
    }
  })

  it('三块都没开的原来的排版也显示，还是原来的排版', () => {
    const html = show([NORMAL], true)
    expect(html).toContain('class="pp"')
    expect(words(html)).toMatch(/中控\s+语速放慢一点/)
  })

  it('放在顶栏里，在暂停标记后面、正在讲解前面；紧急的排前面', () => {
    const html = show([NORMAL, URGENT])
    expect(words(html)).toMatch(/自动运行中.*紧急\s+价格说错了，先更正\s+中控\s+语速放慢一点.*正在讲解/)
    expect(html.indexOf('data-testid="prompter-operator-messages"')).toBeLessThan(html.indexOf('</header>'))
  })

  it('文字原样显示，不当成网页代码；最后半秒淡出', () => {
    const html = show([msg('a', '<b>慢点</b>')])
    expect(html).toContain('&lt;b&gt;慢点&lt;/b&gt;')
    expect(html).not.toContain('pm-leaving')
    expect(show([NORMAL], false, NORMAL.until - 400)).toContain('pm-leaving')
  })

  it('紧急的话太长时字小一档；刚好放得下的预设不算长', () => {
    expect(show([URGENT])).not.toContain('pm-long')
    expect(show([LONG])).toContain('pm-urgent pm-long')
  })

  it('样式都带着 .pm，没有消息时不影响排版；只有原来那种排版的素材倒计时例外，它没有消息也不能盖住提醒', () => {
    const css = readFileSync(join(import.meta.dirname, 'operatorMessages.css'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/@keyframes[^{]*\{(?:[^{}]*\{[^}]*\})*\s*\}/g, '')
    const selectors = [...css.matchAll(/([^{}]+)\{/g)].map((m) => m[1]!.trim()).filter((s) => !s.startsWith('@'))
    expect(selectors.length).toBeGreaterThan(10)
    // 选择器里有带逗号的 :has()，按行拆
    const always = selectors.flatMap((s) => s.split(/,\n/)).filter((line) => !/\.pm\b/.test(line))
    expect(always.length).toBeGreaterThan(0)
    for (const line of always) expect(line).toMatch(/^\.pp(\.pp-no-rank)?:not\(\.pp-screen\)( > \.pp-media-countdown( \.pp-media-countdown-num)?)?$/)
  })
})

/**
 * 小窗口里只发一条短消息，下面的提醒和等确认也不能被盖住、挤出去。
 * 这里只看样式有没有生效（jsdom 不排版、不看窗口大小，短竖屏那一段当成生效）；真的量位置在 layout/layout.test.ts。
 */
describe('只有一条短消息也要给等确认让地方', () => {
  const style = document.createElement('style')
  style.textContent = readFileSync(join(import.meta.dirname, 'operatorMessages.css'), 'utf8').replace(/@media \(min-aspect-ratio[^{]*\{([\s\S]*?\n)\}/g, '$1')
  const message = renderToStaticMarkup(h(OperatorMessages, { messages: [NORMAL], now: AT }))
  const look = (html: string, selector: string): CSSStyleDeclaration => {
    document.body.innerHTML = html
    return getComputedStyle(document.querySelector(selector)!)
  }
  beforeEach(() => document.head.append(style))
  afterEach(() => {
    style.remove()
    document.body.innerHTML = ''
  })

  it('三块全关的短竖屏：有等确认时先不显示商品榜，素材倒计时用空出来的那一行', () => {
    const page = (said: string, pending: string): string =>
      `<main class="pp"><header class="pp-top">${said}</header><section class="pp-rank"></section><div class="pp-media-countdown"></div><aside class="pp-side">${pending}</aside></main>`
    const waiting = '<section class="pp-pending"></section>'
    expect(look(page(message, waiting), '.pp-rank').display).toBe('none')
    expect(look(page(message, waiting), '.pp-media-countdown').position).toBe('static')
    expect(look(page(message, ''), '.pp-rank').display).not.toBe('none')
    expect(look(page('', waiting), '.pp-rank').display).not.toBe('none')
  })

  it('不看评论、没有商品榜、画面是横的：放不下时缩的是画面', () => {
    const page = (said: string): string =>
      `<main class="pp pp-screen pp-no-rank ps-obs-wide"><header class="pp-top">${said}</header><div class="ps-hero"><div class="ps-pendings"></div><div class="ps-obs"></div></div></main>`
    expect(look(page(message), '.ps-hero').display).toBe('flex')
    expect(Number(look(page(message), '.ps-obs').flexShrink)).toBeGreaterThan(1000)
    expect(look(page(message), '.ps-pendings').order).toBe('1')
    expect(look(page(''), '.ps-hero').display).not.toBe('flex')
  })
})

describe('画出来以后回报', () => {
  let frames: (() => void)[]
  let root: Root
  const onShown = vi.fn()
  const render = (messages: PrompterMessage[], now = AT): void => act(() => root.render(h(OperatorMessages, { messages, now, onShown })))
  /** 出一帧 */
  const frame = (): void => act(() => frames.splice(0).forEach((f) => f()))

  beforeEach(() => {
    frames = []
    onShown.mockClear()
    vi.stubGlobal('requestAnimationFrame', (f: () => void) => {
      frames.push(f)
      return f
    })
    vi.stubGlobal('cancelAnimationFrame', (f: () => void) => {
      frames = frames.filter((x) => x !== f)
    })
    root = createRoot(document.createElement('div'))
  })
  afterEach(() => {
    act(() => root.unmount())
    vi.unstubAllGlobals()
  })

  it('过两帧才报，只报没报过的，重画不重复报', () => {
    render([URGENT, { ...NORMAL, shownAt: AT }])
    expect(onShown).not.toHaveBeenCalled()
    frame()
    render([URGENT, { ...NORMAL, shownAt: AT }], AT + 250)
    expect(onShown).not.toHaveBeenCalled()
    frame()
    expect(onShown.mock.calls).toEqual([[['u']]])
    render([{ ...URGENT, shownAt: AT + 40 }, { ...NORMAL, shownAt: AT }], AT + 500)
    expect(frames).toEqual([])
    expect(onShown).toHaveBeenCalledTimes(1)
  })

  it('窗口不出帧（最小化、被整个盖住）就不报；还没画出来就撤回的也不报', () => {
    render([NORMAL])
    render([NORMAL], AT + 5000)
    expect(onShown).not.toHaveBeenCalled()
    render([])
    expect(frames).toEqual([])
  })

  it('没有消息时什么都不排', () => {
    render([])
    expect(frames).toEqual([])
  })
})

describe('演示用的中控的话', () => {
  it('同一时刻结果相同；两分钟里普通的、紧急的、两条一起都出现过', () => {
    expect(demoPrompterMessages(AT, AT + 70_000)).toEqual(demoPrompterMessages(AT, AT + 70_000))
    const at = (sec: number): string => visibleMessages(demoPrompterMessages(AT, AT + sec * 1000).messages, AT + sec * 1000).map((m) => m.level).join()
    expect([0, 15, 35, 50, 65, 100, 110, 135].map(at)).toEqual(['', 'normal', '', 'urgent', 'urgent,normal', 'urgent', '', 'normal'])
  })
})
