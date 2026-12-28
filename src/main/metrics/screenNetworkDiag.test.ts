import { describe, expect, it, vi } from 'vitest'
import {
  attachSessionScreenNetworkDiag,
  createScreenNetworkDiagTracker,
  sanitizeDiagnosticUrl,
  type PassiveWebRequestLike
} from './screenNetworkDiag'

describe('screenNetworkDiag (RD-0075)', () => {
  it('sanitizeDiagnosticUrl 脱敏查询参数与长数字 ID，并过滤静态资源与非受信任域名', () => {
    expect(
      sanitizeDiagnosticUrl(
        'https://compass.jinritemai.com/compass_api/shop/live/123456789/product_list?room_id=998877&token=secret#tab'
      )
    ).toBe('compass.jinritemai.com/compass_api/shop/live/:id/product_list')

    expect(
      sanitizeDiagnosticUrl('wss://compass.jinritemai.com/ws/live/987654321?sign=abc')
    ).toBe('compass.jinritemai.com/ws/live/:id')

    expect(sanitizeDiagnosticUrl('https://compass.jinritemai.com/static/chunk.abc.js')).toBeNull()
    expect(sanitizeDiagnosticUrl('https://compass.jinritemai.com/assets/logo.png')).toBeNull()
    expect(sanitizeDiagnosticUrl('https://evil.example.com/compass_api/list')).toBeNull()
    expect(sanitizeDiagnosticUrl('not-a-url')).toBeNull()
  })

  it('createScreenNetworkDiagTracker 汇总 2xx/4xx/网络错误，忽略 ERR_ABORTED，并按最近时间保留 Top 5 错误', () => {
    let t = 1_000_000
    const changes: Array<ReturnType<typeof tracker.getSnapshot>> = []
    const tracker = createScreenNetworkDiagTracker({
      now: () => t,
      onChange: (snap) => changes.push(snap)
    })

    expect(tracker.getSnapshot()).toBeUndefined()

    // 正常 XHR 计数
    tracker.recordCompleted({
      url: 'https://compass.jinritemai.com/compass_api/shop/overview?shop_id=123456',
      statusCode: 200,
      resourceType: 'xhr'
    })
    expect(tracker.getSnapshot()).toMatchObject({ okCount: 1, failCount: 0, recentErrors: [] })

    // ERR_ABORTED 被忽略
    tracker.recordError({
      url: 'https://compass.jinritemai.com/compass_api/shop/trend',
      error: 'net::ERR_ABORTED',
      resourceType: 'xhr'
    })
    expect(tracker.getSnapshot()?.failCount).toBe(0)

    // 重复 403 聚合计数
    t += 1_000
    tracker.recordCompleted({
      url: 'https://compass.jinritemai.com/compass_api/shop/live/product_list?room_id=778899',
      statusCode: 403,
      resourceType: 'xhr'
    })
    t += 500
    tracker.recordCompleted({
      url: 'https://compass.jinritemai.com/compass_api/shop/live/product_list?room_id=112233',
      statusCode: 403,
      resourceType: 'xhr'
    })

    // 底层网络错误
    t += 500
    tracker.recordError({
      url: 'wss://compass.jinritemai.com/ws/live/99887766',
      error: 'net::ERR_CONNECTION_CLOSED',
      resourceType: 'webSocket'
    })

    const snap = tracker.getSnapshot()
    expect(snap).toMatchObject({
      okCount: 1,
      failCount: 3
    })
    expect(snap?.recentErrors).toHaveLength(2)
    expect(snap?.recentErrors[0]).toMatchObject({
      path: 'compass.jinritemai.com/ws/live/:id',
      netError: 'net::ERR_CONNECTION_CLOSED',
      resourceType: 'websocket',
      count: 1
    })
    expect(snap?.recentErrors[1]).toMatchObject({
      path: 'compass.jinritemai.com/compass_api/shop/live/product_list',
      statusCode: 403,
      resourceType: 'xhr',
      count: 2
    })

    // 超过 5 条不同路径错误只保留最新 5 条
    for (let i = 1; i <= 5; i++) {
      t += 100
      tracker.recordCompleted({
        url: `https://compass.jinritemai.com/compass_api/ep_${i}`,
        statusCode: 500,
        resourceType: 'fetch'
      })
    }
    expect(tracker.getSnapshot()?.recentErrors).toHaveLength(5)
    expect(tracker.getSnapshot()?.recentErrors[0]?.path).toBe('compass.jinritemai.com/compass_api/ep_5')

    tracker.reset()
    expect(tracker.getSnapshot()).toBeUndefined()
    expect(changes.at(-1)).toBeUndefined()
  })

  it('记下概况、成交、商品三个接口各自最近一次成功的时间，失败和名字相近的接口不算（RD-0082）', () => {
    let t = 1_000
    const tracker = createScreenNetworkDiagTracker({ now: () => t })
    const hit = (path: string, statusCode = 200, resourceType = 'xhr'): void =>
      tracker.recordCompleted({ url: `https://compass.jinritemai.com/compass_api/live_screen/${path}?room_id=1`, statusCode, resourceType })
    hit('product')
    hit('label_product_list')
    hit('product_list_after_live')
    expect(tracker.getSnapshot()).not.toHaveProperty('lastOk')
    hit('live_base_info')
    t = 2_000
    hit('core_data')
    t = 3_000
    hit('product_list')
    hit('live_base_info', 500)
    expect(tracker.getSnapshot()?.lastOk).toEqual({ base: 1_000, core: 2_000, products: 3_000 })
    t = 4_000
    hit('core_data')
    const snap = tracker.getSnapshot()!
    expect(snap.lastOk).toEqual({ base: 1_000, core: 4_000, products: 3_000 })
    snap.lastOk!.core = 0
    expect(tracker.getSnapshot()?.lastOk?.core).toBe(4_000)
    tracker.reset()
    hit('product')
    expect(tracker.getSnapshot()?.lastOk).toBeUndefined()
  })

  it('attachSessionScreenNetworkDiag 仅观测指定大屏 webContentsId，绝不记录百应原页且支持清理', () => {
    type CompletedFn = (d: { url: string; statusCode: number; resourceType?: string; webContentsId?: number }) => void
    type ErrorFn = (d: { url: string; error: string; resourceType?: string; webContentsId?: number }) => void
    const hooks: { completed: CompletedFn | null; error: ErrorFn | null } = { completed: null, error: null }
    const webRequest: PassiveWebRequestLike = {
      onCompleted: vi.fn((_filter, cb) => { hooks.completed = cb }),
      onErrorOccurred: vi.fn((_filter, cb) => { hooks.error = cb })
    }
    const tracker = createScreenNetworkDiagTracker()
    const detach = attachSessionScreenNetworkDiag(webRequest, (id) => id === 202, tracker)

    // 百应原页（id = 100）被忽略
    hooks.completed?.({
      url: 'https://buyin.jinritemai.com/api/live/cart',
      statusCode: 403,
      resourceType: 'xhr',
      webContentsId: 100
    })
    expect(tracker.getSnapshot()).toBeUndefined()

    // 目标大屏标签（id = 202）被被动记录
    hooks.completed?.({
      url: 'https://compass.jinritemai.com/compass_api/shop/live/products?a=1',
      statusCode: 401,
      resourceType: 'xhr',
      webContentsId: 202
    })
    hooks.error?.({
      url: 'https://compass.jinritemai.com/compass_api/shop/income',
      error: 'net::ERR_FAILED',
      resourceType: 'fetch',
      webContentsId: 202
    })
    expect(tracker.getSnapshot()?.failCount).toBe(2)

    detach()
    expect(hooks.completed).toBeNull()
    expect(hooks.error).toBeNull()
  })
})
