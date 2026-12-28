import { describe, expect, it } from 'vitest'
import type { ScreenSection, ScreenTabInfo } from '@shared/productMetrics'
import { AUTO_SCREEN, createAutoScreen, currentScreenVariant, type AutoScreenInput, type AutoScreenVia } from './autoScreen'

const A = '1'.repeat(19)
const B = '2'.repeat(19)

/** 打开以后页面会怎样 */
type Outcome =
  | 'good' // 中转 2 秒 → 大屏 → 大盘和商品都有
  | 'late' // 中转 15 秒才到
  | 'noProducts' // 只有大盘
  | 'blank' // 到了，什么都没有
  | 'bare' // 到了，但场次参数丢了
  | 'stuck' // 停在中转
  | 'away' // 跳到别的页面
  | 'loadFailed'
  | 'login'
  | 'role'
  | 'loginOver' // 要登录的提示盖在大屏上，底下的旧数字还读得到
  | 'roleOver'
  | 'modalOver'
  | 'modal'
  | 'locked'
  | 'empty' // 一切正常，就是一个商品都没有，页面写着“暂无商品”
  | 'deadEmpty' // 坏掉的页面，到处写着“暂无数据”，大盘也没有数
  | 'crash' // 还没落地就崩
  | 'full' // 业务页满了，标签没建起来

/** 一台假的“标签页 + 大屏页面”，每秒走一步 */
function bench(patch: Partial<AutoScreenInput> = {}) {
  const auto = createAutoScreen()
  const start = 1_800_000_000_000
  let now = start
  const env: Omit<AutoScreenInput, 'now' | 'screen' | 'data'> = { wanted: true, overviewWanted: true, variant: 'talent', onConsole: true, live: true, roomId: A, ...patch }
  let plan: Outcome[] = ['good']
  let tab: { outcome: Outcome; openedAt: number; roomId?: string; background: boolean } | undefined
  let data: AutoScreenInput['data'] = {}
  /** 页面停着不出数 */
  let frozen = false
  const opens: { at: number; via: AutoScreenVia; background: boolean }[] = []

  const section = (): ScreenSection => (tab && (!env.overviewWanted || Math.floor((now - tab.openedAt) / 10_000) % 3 === 0) ? 'product' : 'data')
  const screen = (): ScreenTabInfo => {
    if (!tab) return { open: false, background: true, failed: false }
    const { outcome, background } = tab
    const passed = now - tab.openedAt
    const base = { open: true, background, failed: outcome === 'loadFailed' && passed >= 2_000 }
    if (outcome === 'stuck' || passed < (outcome === 'late' ? 15_000 : 2_000)) return { ...base, stage: 'transit', roomId: tab.roomId }
    if (outcome === 'away' || outcome === 'login') return { ...base, stage: 'elsewhere' }
    return { ...base, stage: 'landed', section: section(), ...(outcome === 'bare' || !tab.roomId ? {} : { roomId: tab.roomId }) }
  }
  const page = (): void => {
    if (tab?.outcome === 'crash' && now - tab.openedAt >= 1_000) crash()
    const info = screen()
    if (!tab || info.stage === 'transit' || frozen) return
    const { outcome } = tab
    data = { overviewAt: data.overviewAt, rowsAt: data.rowsAt, emptyAt: data.emptyAt }
    if (outcome === 'login' || outcome === 'loginOver') data.blocked = 'loginRequired'
    if (outcome === 'role' || outcome === 'roleOver') data.blocked = 'roleMismatch'
    if (outcome === 'modal' || outcome === 'modalOver') data.blocked = 'modal'
    if (outcome === 'locked') data.productsLocked = true
    if (info.stage !== 'landed') return
    // 弹窗底下的旧数字，真实的读取器照样每一帧都报
    if (['good', 'late', 'noProducts', 'loginOver', 'roleOver', 'modalOver'].includes(outcome)) data.overviewAt = now
    if ((outcome === 'good' || outcome === 'late') && info.section === 'product') data.rowsAt = now
    if (outcome === 'empty') data[info.section === 'data' ? 'overviewAt' : 'emptyAt'] = now
    if (outcome === 'deadEmpty') data.emptyAt = now
  }
  const land = (outcome: Outcome, over: Partial<NonNullable<typeof tab>> = {}): void => {
    // data 不清：真实接线里，上一页的“被挡住”要等新页面报了才会变
    tab = { outcome, openedAt: now, background: true, ...(env.roomId ? { roomId: env.roomId } : {}), ...over }
  }
  const crash = (): void => {
    tab = undefined
    auto.closed('other')
  }
  const tick = (): void => {
    now += 1_000
    page()
    const action = auto.step({ ...env, now, screen: screen(), data })
    if (action.type !== 'open') return
    opens.push({ at: now, via: action.via, background: screen().background })
    const outcome = plan.length > 1 ? plan.shift()! : plan[0]!
    if (outcome !== 'full') land(outcome)
  }
  return {
    auto,
    env,
    opens,
    /** 打开的时刻，按测试开始后第几秒 */
    at: () => opens.map((o) => (o.at - start) / 1000),
    vias: () => opens.map((o) => o.via),
    outcomes: (...next: Outcome[]) => { plan = next },
    run(seconds: number) {
      for (let i = 0; i < seconds; i++) tick()
      return auto.state()
    },
    land,
    crash,
    userCloses() {
      tab = undefined
      auto.closed('user')
    },
    front: (yes: boolean) => { if (tab) tab.background = !yes },
    become: (outcome: Outcome) => { if (tab) tab = { ...tab, outcome } },
    freeze: (yes: boolean) => { frozen = yes },
    /** 往前跳 = 电脑睡了一会儿；往回跳 = 时间被改了，页面本身没变 */
    jump: (ms: number) => {
      now += ms
      if (tab && ms < 0) tab.openedAt += ms
    },
    now: () => now,
    tab: () => tab
  }
}

describe('autoScreen：什么时候开', () => {
  it('没开播不开；开播了没读到场次号也不开，满 20 秒提示；读到号马上开', () => {
    const t = bench({ live: false })
    expect(t.run(60)).toMatchObject({ step: 'waitLive' })
    t.env.live = true
    t.env.roomId = undefined
    expect(t.run(20)).toEqual({ step: 'waitRoom', attempt: 0, max: 4 })
    expect(t.run(1)).toMatchObject({ step: 'waitRoom', reason: 'noRoom' })
    expect(t.run(600)).toMatchObject({ step: 'waitRoom', reason: 'noRoom' })
    expect(t.opens).toEqual([])
    expect(t.auto.alert()).toBeUndefined()
    t.env.roomId = A
    expect(t.run(1)).toEqual({ step: 'opening', attempt: 1, max: 4 })
    expect(t.vias()).toEqual(['entry'])
    expect(t.run(1).step).toBe('transit')
    expect(t.run(5)).toEqual({ step: 'ok', attempt: 1, max: 4 })
    t.run(3600)
    expect(t.opens).toHaveLength(1)
  })

  it('关掉自动连接、没进中控台：不开', () => {
    const t = bench({ wanted: false })
    expect(t.run(5).step).toBe('off')
    t.env.wanted = true
    t.env.onConsole = false
    expect(t.run(5).step).toBe('waitLive')
    expect(t.opens).toEqual([])
    t.env.onConsole = true
    t.run(1)
    expect(t.opens).toHaveLength(1)
  })

  it('已经开着的：本场的接着用，不重新载入；裸网址或别的场次在后台换成本场', () => {
    const same = bench()
    same.land('good')
    expect(same.run(60)).toMatchObject({ step: 'ok', attempt: 1 })
    expect(same.opens).toEqual([])
    for (const roomId of [undefined, B]) {
      const t = bench()
      t.land('blank', { roomId })
      t.jump(5_000)
      t.run(1)
      expect(t.vias()).toEqual(['entry'])
      expect(t.run(10).step).toBe('ok')
    }
  })

  it('开着的裸网址读得到商品（假页面）：就用它', () => {
    const t = bench()
    t.land('good', { roomId: undefined })
    t.jump(1_000)
    expect(t.run(5).step).toBe('ok')
    expect(t.run(600).step).toBe('ok')
    expect(t.opens).toEqual([])
  })

  it('大屏在前台：什么都不做；收到后台以后从头等 40 秒', () => {
    const t = bench()
    t.land('blank', { background: false })
    t.run(600)
    expect(t.opens).toEqual([])
    expect(t.auto.state()).toMatchObject({ step: 'landed' })
    t.front(false)
    t.run(39)
    expect(t.auto.state().step).toBe('landed')
    expect(t.run(2)).toMatchObject({ step: 'retrying', reason: 'blank', attempt: 2 })
    // 等着重试时又切到前台：不打断运营，收回去再等一会儿
    t.front(true)
    t.run(300)
    expect(t.opens).toEqual([])
    t.front(false)
    t.run(39)
    expect(t.opens).toEqual([])
    t.run(2)
    expect(t.vias()).toEqual(['direct'])
  })

  it('换场：在后台换成新的一场，次数重新算', () => {
    const t = bench()
    t.run(300)
    t.env.roomId = B
    expect(t.run(1)).toMatchObject({ step: 'opening', attempt: 1 })
    expect(t.run(10).step).toBe('ok')
    expect(t.opens).toHaveLength(2)
  })

  it('百应页面刷新时场次号会短暂没有：连着的不动，也不拿它当换场', () => {
    const t = bench()
    t.run(60)
    t.env.roomId = undefined
    expect(t.run(60).step).toBe('ok')
    t.crash()
    expect(t.run(100).step).toBe('waitRoom')
    expect(t.opens).toHaveLength(1)
    t.env.roomId = A
    t.run(31)
    expect(t.opens).toHaveLength(2)
  })
})

describe('autoScreen：没连上怎么重试', () => {
  it('一直停在中转：20 秒算没成，隔 30、60、120 秒再试，入口和直达轮着来，4 次停下，告警一次', () => {
    const t = bench()
    t.outcomes('stuck')
    const alerts = new Set<string>()
    for (let i = 0; i < 3600; i++) {
      t.run(1)
      if (t.auto.alert()) alerts.add(t.auto.alert()!)
    }
    expect(t.vias()).toEqual(['entry', 'direct', 'entry', 'direct'])
    expect(t.at()).toEqual([1, 51, 131, 271])
    expect(t.auto.state()).toEqual({ step: 'gaveUp', attempt: 4, max: 4, reason: 'transitStuck' })
    expect([...alerts]).toEqual([expect.stringContaining('一直停在跳转页')])
  })

  it('等着重试时写的是下一次是第几次、什么时候', () => {
    const t = bench()
    t.outcomes('stuck')
    t.run(21)
    const s = t.auto.state()
    expect(s).toEqual({ step: 'retrying', attempt: 2, max: 4, reason: 'transitStuck', nextAt: t.now() + 30_000 })
  })

  it.each([
    ['blank', 'blank', 40],
    ['bare', 'blank', 20],
    ['away', 'left', 20],
    ['loadFailed', 'loadFailed', 2],
    ['crash', 'crashed', 1],
    ['full', 'tabsFull', 3]
  ] as const)('%s：%s，换一种走法重试，第二次成了就好', (outcome, reason, seconds) => {
    const t = bench()
    t.outcomes(outcome, 'good')
    t.run(1 + seconds + 3)
    expect(t.auto.state()).toMatchObject({ step: 'retrying', reason, attempt: 2 })
    t.run(60)
    expect(t.vias()).toEqual(['entry', 'direct'])
    expect(t.auto.state()).toEqual({ step: 'ok', attempt: 2, max: 4 })
    expect(t.auto.alert()).toBeUndefined()
  })

  it('等着重试的时候数据来了：不再重新载入', () => {
    const t = bench()
    t.outcomes('blank')
    t.run(50)
    expect(t.auto.state().step).toBe('retrying')
    t.become('good')
    expect(t.run(5).step).toBe('ok')
    t.run(600)
    expect(t.opens).toHaveLength(1)
  })

  it('停下以后数据来了、换场了、运营点了重连：都能接着走', () => {
    const stop = (): ReturnType<typeof bench> => {
      const t = bench()
      t.outcomes('blank')
      expect(t.run(1000).step).toBe('gaveUp')
      return t
    }
    const recovered = stop()
    recovered.become('good')
    expect(recovered.run(40).step).toBe('ok')
    expect(recovered.auto.alert()).toBeUndefined()

    const nextRoom = stop()
    nextRoom.outcomes('good')
    nextRoom.env.roomId = B
    expect(nextRoom.run(10).step).toBe('ok')

    const manual = stop()
    manual.auto.manualOpened()
    manual.land('good')
    expect(manual.run(10)).toEqual({ step: 'ok', attempt: 1, max: 4 })
    expect(manual.auto.alert()).toBeUndefined()
  })

  it('有大盘没商品：不重新载入，如实写商品列表是空的', () => {
    const t = bench()
    t.outcomes('noProducts')
    expect(t.run(10)).toEqual({ step: 'landed', attempt: 1, max: 4 })
    expect(t.run(60)).toEqual({ step: 'ok', attempt: 1, max: 4, reason: 'noProducts' })
    t.run(3600)
    expect(t.opens).toHaveLength(1)
    t.become('good')
    expect(t.run(30)).toEqual({ step: 'ok', attempt: 1, max: 4 })
  })

  it('被弹窗挡住、要人工验证：不重新载入，处理好就继续', () => {
    for (const outcome of ['modal', 'locked'] as const) {
      const t = bench()
      t.outcomes(outcome)
      const s = t.run(3600)
      expect(s).toEqual({ step: 'landed', attempt: 1, max: 4, ...(outcome === 'locked' ? { reason: 'locked' } : {}) })
      expect(t.opens).toHaveLength(1)
      t.become('good')
      expect(t.run(30).step).toBe('ok')
    }
  })

  it('要登录、身份不符：走过入口还这样就停下，运营处理好了接着看', () => {
    for (const [outcome, reason] of [['login', 'login'], ['role', 'role']] as const) {
      const t = bench()
      t.outcomes(outcome)
      expect(t.run(600)).toEqual({ step: 'gaveUp', attempt: 1, max: 4, reason })
      expect(t.opens).toHaveLength(1)
      expect(t.auto.alert()).toBeTruthy()
      t.become('good')
      expect(t.run(40).step).toBe('ok')
      expect(t.auto.alert()).toBeUndefined()
      expect(t.opens).toHaveLength(1)
    }
  })

  it('要登录、身份不符的提示盖在还留着数字的大屏上：底下的旧数字不算连上', () => {
    for (const [outcome, reason] of [['loginOver', 'login'], ['roleOver', 'role']] as const) {
      const first = bench()
      first.outcomes(outcome)
      expect(first.run(600)).toEqual({ step: 'gaveUp', attempt: 1, max: 4, reason })
      expect(first.opens).toHaveLength(1)
      expect(first.auto.trail().join()).not.toContain('大盘')

      const midway = bench()
      midway.run(300)
      midway.become(outcome)
      midway.outcomes('good')
      // 一闪而过的不算
      expect(midway.run(4).step).toBe('ok')
      expect(midway.run(4)).toMatchObject({ step: 'retrying', reason, attempt: 1 })
      expect(midway.run(40)).toEqual({ step: 'ok', attempt: 1, max: 4 })
      expect(midway.vias()).toEqual(['entry', 'entry'])

      const still = bench()
      still.run(300)
      still.become(outcome)
      still.outcomes(outcome)
      expect(still.run(7200)).toMatchObject({ step: 'gaveUp', reason })
      expect(still.vias()).toEqual(['entry', 'entry'])
      expect(still.auto.alert()).toBeTruthy()
      still.become('good')
      expect(still.run(30).step).toBe('ok')
      expect(still.auto.alert()).toBeUndefined()
    }
  })

  it('播到一半被弹窗挡住，底下还有旧数字：等运营处理，不重新载入', () => {
    const t = bench()
    t.run(300)
    t.become('modalOver')
    expect(t.run(3600).step).toBe('landed')
    t.become('good')
    expect(t.run(5).step).toBe('ok')
    expect(t.opens).toHaveLength(1)
  })

  it('只看商品、购物车空着：页面写着没有商品就是好的，不重新载入', () => {
    const atStart = bench({ overviewWanted: false })
    atStart.outcomes('empty')
    expect(atStart.run(10).step).toBe('landed')
    expect(atStart.run(3600)).toEqual({ step: 'ok', attempt: 1, max: 4, reason: 'noProducts' })

    const midway = bench({ overviewWanted: false })
    midway.run(300)
    midway.become('empty')
    expect(midway.run(3600)).toEqual({ step: 'ok', attempt: 1, max: 4, reason: 'noProducts' })
    midway.become('good')
    expect(midway.run(5)).toEqual({ step: 'ok', attempt: 1, max: 4 })
    for (const t of [atStart, midway]) {
      expect(t.opens).toHaveLength(1)
      expect(t.auto.alert()).toBeUndefined()
    }
  })

  it('要看大盘时以大盘为准：页面写着“暂无数据”、大盘也没有数，照样重试', () => {
    const t = bench()
    t.outcomes('deadEmpty', 'good')
    t.run(45)
    expect(t.auto.state()).toMatchObject({ step: 'retrying', reason: 'blank' })
    t.run(60)
    expect(t.vias()).toEqual(['entry', 'direct'])
    expect(t.auto.state().step).toBe('ok')
  })

  it('直达时要登录：再走一次入口', () => {
    const t = bench()
    t.outcomes('stuck', 'login')
    t.run(1000)
    expect(t.vias()).toEqual(['entry', 'direct', 'entry'])
    expect(t.auto.state()).toMatchObject({ step: 'gaveUp', reason: 'login', attempt: 3 })
  })

  it('登录处理好了页面还是空的：剩下的次数接着试', () => {
    const t = bench()
    t.outcomes('role', 'good')
    t.run(60)
    expect(t.auto.state().step).toBe('gaveUp')
    t.become('blank')
    t.run(100)
    expect(t.vias()).toEqual(['entry', 'direct'])
    expect(t.auto.state().step).toBe('ok')
  })

  it('连上以后一直没有新数：两分钟后重开', () => {
    const t = bench()
    t.run(300)
    t.freeze(true)
    t.run(115)
    expect(t.auto.state().step).toBe('ok')
    t.run(8)
    expect(t.auto.state()).toMatchObject({ step: 'retrying', reason: 'blank', attempt: 1 })
    t.freeze(false)
    expect(t.run(5).step).toBe('ok')
    expect(t.opens).toHaveLength(1)
  })

  it('连上以后跳到别处、登录掉了：重走入口', () => {
    // 场次参数丢了的那种，要等两分钟没有新数才算（不带场次又读得到商品的是假页面，不能马上当坏的）
    for (const [outcome, seconds] of [['away', 60], ['login', 60], ['bare', 180]] as const) {
      const t = bench()
      t.run(300)
      t.become(outcome)
      t.outcomes('good')
      t.run(seconds)
      expect(t.vias()).toEqual(['entry', 'entry'])
      expect(t.auto.state()).toEqual({ step: 'ok', attempt: 1, max: 4 })
    }
  })
})

describe('autoScreen：兜底', () => {
  it('场次号来回变：两次打开至少隔 30 秒，一小时最多 12 次，满一小时再接着来', () => {
    const t = bench()
    for (let i = 0; i < 3500; i++) {
      t.env.roomId = i % 2 ? A : B
      t.run(1)
    }
    expect(t.opens).toHaveLength(12)
    expect(Math.min(...t.at().slice(1).map((x, i) => x - t.at()[i]!))).toBeGreaterThanOrEqual(30)
    t.env.roomId = '3'.repeat(19)
    expect(t.run(1)).toMatchObject({ step: 'gaveUp', nextAt: t.opens[0]!.at + 3_600_000 })
    t.run(300)
    expect(t.auto.state().step).toBe('ok')
  })

  it('上一页挡着弹窗、新的一页卡在中转：照样到点重试，不被旧的状态拖住', () => {
    const t = bench()
    t.outcomes('modal', 'stuck')
    t.run(60)
    t.env.roomId = B
    t.run(600)
    expect(t.opens.length).toBeGreaterThan(2)
    expect(t.auto.state()).toMatchObject({ step: 'gaveUp', reason: 'transitStuck' })
  })

  it('电脑时间被往回拨一小时：不干等，也不把之前读到的当成新的', () => {
    const waiting = bench()
    waiting.outcomes('blank', 'good')
    waiting.run(45)
    waiting.jump(-3_600_000)
    expect(waiting.run(60).step).toBe('ok')
    const stalled = bench()
    stalled.run(60)
    stalled.freeze(true)
    stalled.jump(-3_600_000)
    stalled.run(130)
    expect(stalled.auto.state()).toMatchObject({ step: 'retrying', reason: 'blank' })
  })
})

describe('autoScreen：崩溃和关闭', () => {
  it('崩溃：告警，30 秒后重开，读到数清掉告警', () => {
    const t = bench()
    t.run(300)
    t.crash()
    expect(t.run(1)).toMatchObject({ step: 'retrying', reason: 'crashed', attempt: 1 })
    expect(t.auto.alert()).toContain('意外关闭')
    t.run(30)
    expect(t.opens).toHaveLength(2)
    expect(t.run(10).step).toBe('ok')
    expect(t.auto.alert()).toBeUndefined()
    expect(t.auto.last()).toMatchObject({ via: 'entry', closed: { by: 'other' } })
  })

  it('反复崩：一小时最多重开 3 次，停一停，满一小时自己再开', () => {
    const t = bench()
    for (let i = 0; i < 7200; i++) {
      t.run(1)
      if (t.auto.state().step === 'ok') t.crash()
    }
    const at = t.at()
    for (const from of at.slice(1)) expect(at.slice(1).filter((x) => x >= from && x < from + 3600).length).toBeLessThanOrEqual(3)
    expect(at.length).toBeGreaterThan(5)
    const capped = bench()
    for (let i = 0; i < 600; i++) {
      capped.run(1)
      if (capped.auto.state().step === 'ok') capped.crash()
    }
    const s = capped.auto.state()
    expect(s).toMatchObject({ step: 'gaveUp', reason: 'crashed' })
    expect(s.nextAt).toBe(capped.opens[1]!.at + 3_600_000)
    expect(capped.auto.alert()).toContain('过一会儿再自动连')
    capped.run(3600)
    expect(capped.auto.state().step).toBe('ok')
  })

  it('还没连上就一直崩：4 次停下', () => {
    const t = bench()
    t.outcomes('crash')
    t.run(3000)
    expect(t.opens).toHaveLength(4)
    expect(t.auto.state()).toMatchObject({ step: 'gaveUp', reason: 'crashed' })
  })

  it('运营点“×”关的：这一场不再开（没走完下播就又开播也不开），换场再开', () => {
    const t = bench()
    t.run(60)
    t.userCloses()
    // 标签销毁时还会再报一次，不能盖掉“运营关的”
    t.auto.closed('other')
    expect(t.auto.state().step).toBe('userClosed')
    expect(t.auto.last().closed?.by).toBe('user')
    t.run(600)
    t.env.live = false
    t.run(10)
    t.env.live = true
    expect(t.run(600).step).toBe('userClosed')
    expect(t.opens).toHaveLength(1)
    expect(t.auto.alert()).toBeUndefined()
    t.env.roomId = B
    t.run(1)
    expect(t.opens).toHaveLength(2)
  })

  it('等着重试的时候运营关掉、还没读到场次号就关掉：也算这一场不开', () => {
    const waiting = bench()
    waiting.outcomes('blank')
    waiting.run(50)
    waiting.userCloses()
    expect(waiting.run(600).step).toBe('userClosed')
    expect(waiting.opens).toHaveLength(1)

    const early = bench({ roomId: undefined })
    early.land('blank', { background: false })
    early.run(5)
    early.userCloses()
    early.run(5)
    early.env.roomId = A
    expect(early.run(600).step).toBe('userClosed')
    expect(early.opens).toEqual([])
  })

  it('没开播时关掉的不算，开播照样自动开', () => {
    const t = bench({ live: false, roomId: undefined })
    t.land('blank')
    t.run(5)
    t.userCloses()
    t.run(5)
    t.env.live = true
    t.env.roomId = A
    t.run(1)
    expect(t.opens).toHaveLength(1)
  })

  it('关掉以后运营又自己点开：接着管它，崩了照样重开', () => {
    for (const viaButton of [true, false]) {
      const t = bench()
      t.run(60)
      t.userCloses()
      t.run(60)
      if (viaButton) t.auto.manualOpened()
      t.land('good')
      expect(t.run(10).step).toBe('ok')
      t.crash()
      t.run(40)
      expect(t.opens).toHaveLength(2)
    }
  })

  it('掉登录重置以后：现有的大屏接着用，“运营关过”不再算数', () => {
    const t = bench()
    t.run(60)
    t.auto.reset()
    expect(t.run(5).step).toBe('ok')
    expect(t.opens).toHaveLength(1)
    t.userCloses()
    t.run(5)
    t.auto.reset()
    t.run(60)
    expect(t.opens).toHaveLength(2)
  })

  it('掉登录重置以后，大屏也要登录：先走一次入口换登录身份，还不行才停', () => {
    for (const outcome of ['role', 'loginOver'] as const) {
      const t = bench()
      t.run(300)
      t.become(outcome)
      t.env.onConsole = false
      t.env.roomId = undefined
      for (let i = 0; i < 60; i++) {
        t.auto.reset()
        t.run(1)
      }
      t.env.onConsole = true
      t.env.roomId = A
      t.outcomes('good')
      expect(t.run(60)).toEqual({ step: 'ok', attempt: 1, max: 4 })
      expect(t.vias()).toEqual(['entry', 'entry'])

      t.auto.reset()
      t.become(outcome)
      t.outcomes(outcome)
      expect(t.run(600)).toMatchObject({ step: 'gaveUp', attempt: 1 })
      expect(t.vias()).toEqual(['entry', 'entry', 'entry'])
    }
  })

  it('运营刚点开的大屏停在登录页就收到后台：先等一阵，不马上换掉', () => {
    const t = bench()
    t.run(60)
    t.auto.manualOpened()
    // 跳转很快，两步之间就到了登录页，没看到中转
    t.land('away', { background: false, openedAt: t.now() - 5_000 })
    t.run(60)
    t.front(false)
    t.run(49)
    expect(t.opens).toHaveLength(1)
    t.run(5)
    expect(t.opens).toHaveLength(2)
  })
})

describe('autoScreen：商家版', () => {
  it('按开着的那一版管，没开才看配置', () => {
    expect(currentScreenVariant({ connected: false }, undefined)).toBe('talent')
    expect(currentScreenVariant({ connected: false, screenVariant: 'talent' }, 'shop')).toBe('shop')
    expect(currentScreenVariant({ connected: true, isolatedShopSession: true }, 'talent')).toBe('shop')
    expect(currentScreenVariant({ connected: true, isolatedShopSession: true, screenVariant: 'shop' }, 'talent')).toBe('shop')
    expect(currentScreenVariant({ connected: true, isolatedShopSession: false, screenVariant: 'talent' }, 'shop')).toBe('talent')
    expect(currentScreenVariant({ connected: true }, 'shop')).toBe('shop')
  })

  it('大屏刚冒出登录提示就换成了商家版：状态照常往下走，不停在原来那一步', () => {
    const t = bench()
    t.run(60)
    t.become('loginOver')
    expect(t.run(2).step).toBe('ok')
    t.env.variant = 'shop'
    expect(t.run(1).step).toBe('landed')
  })

  it('配置是达人版，运营自己点开商家罗盘停在直播列表：收到后台也不换掉它', () => {
    const t = bench()
    t.outcomes('role')
    t.run(120)
    t.auto.manualOpened()
    t.land('away', { background: false, roomId: undefined })
    t.env.variant = currentScreenVariant({ connected: true, isolatedShopSession: true }, 'talent')
    t.run(30)
    t.front(false)
    t.run(3600)
    expect(t.opens).toHaveLength(1)
    expect(t.auto.alert()).toBeUndefined()
  })

  it('等开播再开，不看场次号；开着就不管它停在哪；崩了按同样的上限重开', () => {
    const t = bench({ variant: 'shop', roomId: undefined, live: false })
    t.outcomes('login')
    expect(t.run(30).step).toBe('waitLive')
    t.env.live = true
    t.run(3600)
    expect(t.opens).toHaveLength(1)
    expect(t.auto.state().step).toBe('landed')
    t.crash()
    t.run(31)
    expect(t.opens).toHaveLength(2)
    t.userCloses()
    expect(t.run(600).step).toBe('userClosed')
    t.env.live = false
    t.run(5)
    t.env.live = true
    t.run(60)
    expect(t.opens).toHaveLength(3)
  })
})

describe('autoScreen：诊断', () => {
  it('一次顺利的过程，每一步都看得到用了多久；不带场次号', () => {
    const t = bench({ roomId: undefined })
    t.run(2)
    t.env.roomId = A
    t.run(60)
    expect(t.auto.trail()).toEqual(['开播', '场次号 +2.0s', '第 1 次打开（走入口） +0.0s', '中转 +1.0s', '大屏 +1.0s', '切商品 +0.0s', '大盘 +0.0s', '商品行 +0.0s'])
    t.outcomes('stuck')
    t.crash()
    t.run(1000)
    t.env.roomId = B
    t.run(1000)
    expect(t.auto.trail()).toHaveLength(30)
    expect(t.auto.trail()).toContain('没成：一直停在跳转页 +19.0s')
    expect(JSON.stringify([t.auto.trail(), t.auto.state(), t.auto.alert(), t.auto.last()])).not.toMatch(/\d{15}/)
  })
})

describe('autoScreen：随便怎么来都不停死、不疯狂重开', () => {
  function rng(seed: number): () => number {
    let x = seed
    return () => (x = (x * 16_807) % 2_147_483_647) / 2_147_483_647
  }
  const OUTCOMES: Outcome[] = ['good', 'late', 'noProducts', 'blank', 'bare', 'stuck', 'away', 'loadFailed', 'login', 'role', 'loginOver', 'roleOver', 'modalOver', 'modal', 'locked', 'empty', 'deadEmpty', 'crash', 'full']

  it.each(Array.from({ length: 40 }, (_, i) => i + 1))('随机序列 %i', (seed) => {
    const rand = rng(seed * 7919)
    const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)]!
    const t = bench()
    /** 运营点过重连、时间被往回拨以后，一小时的统计从这里重新算 */
    let countFrom = 0
    /** 一半的序列动作很密（几秒一个），一半很稀（几分钟一个） */
    const busy = seed % 2 ? 0.3 : 0.01
    let closedRoom: string | undefined
    for (let i = 0; i < 3000; i++) {
      if (rand() < busy) {
        pick([
          () => { t.outcomes(pick(OUTCOMES)) },
          () => { t.become(pick(OUTCOMES)) },
          () => { t.front(rand() < 0.5) },
          () => { t.env.live = rand() < 0.8 },
          () => { t.env.roomId = pick([A, A, B, undefined]) },
          () => { t.env.wanted = rand() < 0.9 },
          () => { t.env.onConsole = rand() < 0.9 },
          () => { t.env.variant = rand() < 0.9 ? 'talent' : 'shop' },
          () => { t.env.overviewWanted = rand() < 0.7 },
          () => { if (t.tab()) t.crash() },
          () => { t.freeze(rand() < 0.5) },
          () => { t.land(pick(OUTCOMES), { roomId: pick([A, B, undefined]), background: rand() < 0.5 }) },
          () => { if (rand() < 0.3) { t.auto.manualOpened(); countFrom = t.opens.length; closedRoom = undefined } },
          () => { if (rand() < 0.3) { t.auto.reset(); closedRoom = undefined } },
          () => { if (rand() < 0.3) t.jump(rand() * 600_000) },
          () => { if (rand() < 0.1) { t.jump(-rand() * 3_600_000); countFrom = t.opens.length } },
          () => {
            if (!t.tab() || !t.env.live || !t.env.wanted || !t.env.onConsole || rand() > 0.3) return
            t.userCloses()
            closedRoom = t.env.roomId
          }
        ])()
      }
      const before = t.opens.length
      if (t.tab()) closedRoom = undefined
      const s = t.run(1)
      if (closedRoom !== undefined && t.env.roomId !== undefined && t.env.roomId !== closedRoom) closedRoom = undefined
      expect(s.attempt).toBeGreaterThanOrEqual(0)
      expect(s.attempt).toBeLessThanOrEqual(AUTO_SCREEN.maxAttempts)
      if (t.opens.length === before) continue
      // 只在该开的时候开
      expect(t.env).toMatchObject({ live: true, wanted: true, onConsole: true })
      if (t.env.variant === 'talent') expect(t.env.roomId).toBeDefined()
      expect(t.opens.at(-1)!.background).toBe(true)
      expect(closedRoom === undefined || closedRoom !== t.env.roomId).toBe(true)
      // 不疯狂重开
      const [prev, last] = [t.opens.at(-2), t.opens.at(-1)!]
      if (prev && t.opens.length - 1 > countFrom) expect(last.at - prev.at).toBeGreaterThanOrEqual(AUTO_SCREEN.minGapMs)
      const hour = t.opens.slice(countFrom).filter((o) => last.at - o.at < 3_600_000)
      expect(hour.length).toBeLessThanOrEqual(AUTO_SCREEN.opensPerHour)
    }
    // 不停死：不管停在哪一步，环境好了就连得上；碰到一小时的上限，也只等到上限过去
    const settle = (): { seconds: number; capped: boolean } => {
      let seconds = 0
      let capped = false
      for (; seconds < 3_700; seconds++) {
        const s = t.run(1)
        if (s.step === 'gaveUp' && s.nextAt !== undefined) capped = true
        if (s.step === 'ok' || s.step === 'userClosed' || (s.step === 'gaveUp' && s.nextAt === undefined)) break
      }
      return { seconds, capped }
    }
    Object.assign(t.env, { wanted: true, overviewWanted: true, variant: 'talent', onConsole: true, live: true, roomId: A })
    t.freeze(false)
    t.front(false)
    t.outcomes('good')
    // 弹窗和人工验证本来就要等运营
    if (['modal', 'modalOver', 'locked'].includes(t.tab()?.outcome ?? '')) t.become('blank')
    const same = settle()
    expect(['ok', 'userClosed', 'gaveUp']).toContain(t.auto.state().step)
    if (!same.capped) expect(same.seconds).toBeLessThan(400)
    // 停下的、运营关过的，换一场就重新来（不带场次又有商品的假页面换了场照样算好，先让它变空）
    t.become('blank')
    t.env.roomId = '3'.repeat(19)
    t.run(1)
    const next = settle()
    expect(t.auto.state().step).toBe('ok')
    expect(t.auto.alert()).toBeUndefined()
    if (!next.capped) expect(next.seconds).toBeLessThan(60)
    // 环境一直坏着：一小时内一定停下来说清楚原因，不会永远“正在连”
    t.outcomes('stuck')
    t.become('blank')
    t.env.roomId = '4'.repeat(19)
    expect(t.run(5_000)).toMatchObject({ step: 'gaveUp', reason: 'transitStuck' })
  })
})

describe('跳到单独的登录页', () => {
  it('走入口落到登录页，过 5 秒就停下，写要登录；登录好落到大屏自己接着连', () => {
    const auto = createAutoScreen()
    let now = 1_800_000_000_000
    let screen: ScreenTabInfo = { open: false, background: true, failed: false }
    const run = (n: number): string[] => {
      const out: string[] = []
      for (let i = 0; i < n; i++) {
        now += 1000
        const a = auto.step({ now, wanted: true, overviewWanted: true, variant: 'talent', onConsole: true, live: true, roomId: A, screen, data: screen.stage === 'landed' ? { overviewAt: now, rowsAt: now } : {} })
        if (a.type === 'open') out.push(a.via)
      }
      return out
    }
    expect(run(1)).toEqual(['entry'])
    screen = { open: true, stage: 'elsewhere', login: true, background: true, failed: false }
    expect(run(600)).toEqual([])
    expect(auto.state()).toEqual({ step: 'gaveUp', attempt: 1, max: 4, reason: 'login' })
    expect(auto.alert()).toContain('去登录大屏')
    screen = { open: true, stage: 'landed', section: 'data', roomId: A, background: false, failed: false }
    run(3)
    expect(auto.state().step).toBe('ok')
    expect(auto.alert()).toBeUndefined()
  })
})
