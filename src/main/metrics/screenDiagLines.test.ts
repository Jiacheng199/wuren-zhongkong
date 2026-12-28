import { describe, expect, it } from 'vitest'
import { screenAutoLine, screenDiagLines, type ScreenDiagInput } from './screenDiagLines'

const now = 1_800_000_000_000
const ROOM = '1'.repeat(19)
const sec = (n: number): number => now - n * 1000

const good: ScreenDiagInput = {
  now,
  auto: { step: 'ok', attempt: 1, max: 4 },
  trail: ['开播', '场次号 +2.0s', '第 1 次打开（走入口） +0.1s', '中转 +0.4s', '大屏 +1.9s', '切商品 +0.6s', '商品行 +1.4s'],
  last: { via: 'entry' },
  variant: 'talent',
  screen: { open: true, stage: 'landed', roomId: ROOM, section: 'product', background: true, failed: false },
  room: { seen: [{ name: 'playinfo', count: 90, withRoom: true }, { name: 'promotions_v2', count: 812, withRoom: true }], roomAt: sec(1) },
  lastOk: { base: sec(2), core: sec(9), products: sec(3) },
  data: { overviewAt: sec(9), rowsAt: sec(3), rows: 50 },
  orderAlert: '在盯'
}

describe('反馈里的两行大屏诊断', () => {
  it('连上了：每一步都写到，不带场次号', () => {
    const lines = screenDiagLines(good)
    expect(lines).toEqual([
      '大屏自动进入：成功，第 1/4 次，走入口；开播 → 场次号 +2.0s → 第 1 次打开（走入口） +0.1s → 中转 +0.4s → 大屏 +1.9s → 切商品 +0.6s → 商品行 +1.4s',
      '大屏诊断：/screen/live/talent，带场次 是，停在 商品，后台；场次号接口 promotions_v2 有（上次读到 1 秒前，共 812 次）、playinfo 有；接口最近成功 概况 2 秒前 / 成交 9 秒前 / 商品 3 秒前；大盘 9 秒前，商品 50 行 3 秒前；下单提示 在盯；上次关闭 无'
    ])
    expect(lines.join('\n')).not.toMatch(/\d{15}/)
  })

  it('什么都还没有：也写得出来，一眼看出是没见过那个接口', () => {
    expect(screenDiagLines({
      now,
      auto: { step: 'waitRoom', attempt: 0, max: 4, reason: 'noRoom' },
      trail: ['开播'],
      last: {},
      screen: { open: false, background: true, failed: false },
      room: { seen: [{ name: 'playinfo', count: 3, withRoom: false }] },
      data: {},
      orderAlert: '关着'
    })).toEqual([
      '大屏自动进入：等场次号（没读到这场的编号）；开播',
      '大屏诊断：没打开；场次号接口 promotions_v2 没见过、playinfo 无；接口最近成功 概况 没有过 / 成交 没有过 / 商品 没有过；大盘 没有过，商品 0 行 没有过；下单提示 关着；上次关闭 无'
    ])
  })

  it('卡住的几种都写得出卡在哪', () => {
    const retrying = screenAutoLine({ now, auto: { step: 'retrying', attempt: 2, max: 4, reason: 'transitStuck', nextAt: now + 29_600 }, trail: [], last: { via: 'direct' } })
    expect(retrying).toBe('大屏自动进入：等着重试（一直停在跳转页），第 2/4 次，30 秒后再试，上次直达')
    expect(screenAutoLine({ ...good, trail: [], auto: { step: 'ok', attempt: 1, max: 4, reason: 'noProducts' } })).toBe('大屏自动进入：连上了，商品列表是空的，第 1/4 次，走入口')

    const second = (patch: Partial<ScreenDiagInput>): string => screenDiagLines({ ...good, ...patch })[1]
    expect(second({ screen: { open: true, stage: 'landed', section: 'data', background: false, failed: false } })).toContain('/screen/live/talent，带场次 否，停在 数据，前台；')
    expect(second({ screen: { open: true, stage: 'transit', roomId: ROOM, background: true, failed: false } })).toContain('停在中转，带场次 是，后台；')
    expect(second({ screen: { open: true, stage: 'elsewhere', background: true, failed: true } })).toContain('跳到别处了，带场次 否，后台，载入失败；')
    expect(second({ data: { overviewAt: sec(300), productsLocked: true } })).toContain('大盘 5 分钟前，商品 0 行 没有过，需验证；')
    expect(second({ data: { blocked: 'loginRequired' } })).toContain('没有过，要登录；')
    expect(second({ last: { closed: { by: 'other', at: sec(40) } } })).toContain('上次关闭 自己断的，40 秒前')
    expect(second({ last: { closed: { by: 'user', at: sec(8000) } } })).toContain('上次关闭 运营关的，2 小时前')
    expect(second({ room: { seen: [{ name: 'promotions_v2', count: 5, withRoom: false }], roomAt: sec(35) } })).toContain('promotions_v2 无（上次读到 35 秒前，共 5 次）；')
  })
})
