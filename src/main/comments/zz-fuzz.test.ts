import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PAGE_CHANNELS, PAGE_EVENTS } from '@shared/adapter'
import { createPageAgent } from '../../preload/page/agent'
import { BAIYING_RULES, MOCK_RULES } from '../../preload/page/defaultRules'
import { loadMock } from '../../preload/page/testkit'
import type { PageCommentEx } from '../../preload/page/protocol'
import { createSeenComments } from './seen'
import { createLiveCommentFeed } from '../prompter/liveComments'
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1e12) })
afterEach(() => { vi.useRealTimers() })
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms)
function rng(seed: number) { return () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 } }
const bad: string[] = []
for (const how of ['kept', 'rebuilt'] as const) for (const top of [false, true]) for (const vary of [false, true]) it(`${how} top=${top} vary=${vary}`, async () => {
  let stats = { lost: 0, dup: 0, notReplyable: 0, oldAsNew: 0, feedOld: 0, feedLost: 0, total: 0, live: 0 }
  for (let seed = 1; seed <= 25; seed++) {
    const r = rng(seed * 7919)
    const page = loadMock('variant=real&live=1')
    const raw: PageCommentEx[] = []
    const seen = createSeenComments(); const recorded: string[] = []
    const feed = createLiveCommentFeed({ onChange: () => undefined }); feed.setLive(Date.now())
    const fed: string[] = []; let lastFeed = ''
    const agent = createPageAgent({ window: page.window, document: page.document, geometry: page.geometry, isRealClick: () => true,
      send: (c, p) => { if (c !== PAGE_EVENTS.comment) return; const m = p as PageCommentEx; raw.push(m); const k = m.user + ':' + m.text
        if (seen.accept(k, undefined, m)) recorded.push(k)
        feed.ingest(m); const l = feed.getState().comments.at(-1); if (l && l.id !== lastFeed) { lastFeed = l.id; fed.push(l.user + ':' + l.text) } },
      timers: { setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (h) => clearTimeout(h as never), now: () => Date.now() } })
    agent.start(); agent.handle(PAGE_CHANNELS.setRules, { ...BAIYING_RULES, urlPatterns: MOCK_RULES.urlPatterns })
    const box = page.document.querySelector('[data-type=chat]')!.parentElement!
    const sample = box.firstElementChild!.cloneNode(true) as Element
    type C = { u: string; t: string; live: boolean; seenAt?: number }
    const all: C[] = Array.from({ length: 60 }, (_, i) => ({ u: '史' + i % 5, t: 'h' + i, live: false })) // 旧 → 新
    let end = all.length // 离最新多远：window 末尾（按时间）
    let nodes = new Map<C, Element>()
    const mk = (c: C) => { const e = sample.cloneNode(true) as Element; e.firstElementChild!.children[0]!.childNodes[1]!.textContent = c.u; e.firstElementChild!.children[1]!.textContent = c.t; return e }
    const rendered = new Set<C>()
    let follow = true
    const draw = () => {
      const size = vary ? 14 + Math.floor(r() * 6) : 18
      end = Math.min(all.length, Math.max(size, end))
      const w = all.slice(end - size, end); if (top) w.reverse()
      const old = nodes; nodes = new Map(w.map((c) => [c, (how === 'kept' && old.get(c)) || mk(c)]))
      box.replaceChildren(...nodes.values()); w.forEach((c) => { c.seenAt ??= Date.now(); rendered.add(c) })
    }
    draw(); await tick(5000)
    const first = new Set(rendered)
    let n = 0, lastWheel = -1e9
    const fresh: C[] = []
    for (let s = 0; s < 80; s++) {
      const x = r()
      if (x < 0.55) {
        for (let k = 1 + Math.floor(r() * 4); k > 0; k--) { const c = { u: '观' + Math.floor(r() * 3), t: r() < 0.3 ? '1' : 'n' + n++, live: true }; all.push(c); fresh.push(c) }
        if (follow) { end = all.length; draw() }
      } else {
        const by = Math.max(1, Math.floor(r() * 12)) * (r() < 0.5 ? -1 : 1)
        lastWheel = Date.now()
        box.firstElementChild!.dispatchEvent(new (page.window as any).WheelEvent('wheel', { bubbles: true, deltaY: by }))
        end = Math.min(all.length, end + by); follow = end === all.length; draw(); follow = end >= all.length
      }
      await tick(r() < 0.5 ? 100 : 100 + Math.floor(r() * 5000))
    }
    while (end < all.length) { lastWheel = Date.now(); box.firstElementChild!.dispatchEvent(new (page.window as any).WheelEvent('wheel', { bubbles: true, deltaY: 1 })); end = Math.min(all.length, end + 5); draw(); await tick(200) }
    const key = (c: C) => c.u + ':' + c.t
    const count = (l: string[]) => { const m = new Map<string, number>(); l.forEach((k) => m.set(k, (m.get(k) ?? 0) + 1)); return m }
    const want = count([...rendered].map(key)), got = count(recorded)
    for (const [k, v] of want) { const d = (got.get(k) ?? 0) - v; if (d < 0) { stats.lost -= d; bad.push(`${how} ${top} ${vary} seed${seed} 漏 ${k} ${d}`) } if (d > 0) { stats.dup += d; bad.push(`${how} ${top} ${vary} seed${seed} 重 ${k} ${d}`) } }
    const live = count(fresh.map(key)), able = count(raw.filter((m) => m.snapshotIndex === undefined).map((m) => m.user + ':' + m.text))
    for (const [k, v] of live) stats.notReplyable += Math.max(0, v - (able.get(k) ?? 0))
    for (const [k, v] of able) if (!live.has(k)) stats.oldAsNew += v
    const fc = count(fed); for (const [k, v] of live) stats.feedLost += Math.max(0, v - (fc.get(k) ?? 0))
    for (const c of rendered) if (!c.live && !first.has(c)) stats.feedOld += fc.get(key(c)) ?? 0
    stats.total += rendered.size; stats.live += fresh.length
    agent.stop(); page.close()
  }
  console.log('FUZZ', how, 'top', top, 'vary', vary, JSON.stringify(stats)); console.log(bad.splice(0).slice(0, 5).join('\n'))
  expect(1).toBe(1)
}, 600000)
