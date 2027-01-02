import { describe, expect, it, vi } from 'vitest'
import { LIVE_ROOM_FILTER, attachLiveRoomWatch, roomIdFromRequestUrl } from './liveRoom'

const A = '1'.repeat(19)
const B = '2'.repeat(19)
const api = (name: string, query = ''): string => `https://buyin.jinritemai.com/api/anchor/livepc/${name}${query}`
const promo = (room: string): string => api('promotions_v2', `?a=1&room_id=${room}&b=2`)

describe('roomIdFromRequestUrl', () => {
  it('只认 promotions_v2 里 15～20 位的场次号，0 表示没在播', () => {
    expect(roomIdFromRequestUrl(promo(A))).toBe(A)
    expect(roomIdFromRequestUrl(promo('1'.repeat(15)))).toBe('1'.repeat(15))
    expect(roomIdFromRequestUrl(promo('1'.repeat(20)))).toBe('1'.repeat(20))
    expect(roomIdFromRequestUrl(promo('0'))).toBeNull()
  })

  it('位数不对、不是数字、没有参数：当作没看到', () => {
    for (const bad of ['1'.repeat(14), '1'.repeat(21), 'abc', '', `${A}x`]) expect(roomIdFromRequestUrl(promo(bad))).toBeUndefined()
    expect(roomIdFromRequestUrl(api('promotions_v2'))).toBeUndefined()
  })

  it('别的接口带着号也不认（playinfo 会带别场的），别的域名、协议、乱写的网址也不认', () => {
    expect(roomIdFromRequestUrl(api('playinfo', `?room_id=${A}`))).toBeUndefined()
    expect(roomIdFromRequestUrl(api('playinfo', '?room_id=0'))).toBeUndefined()
    expect(roomIdFromRequestUrl(`https://evil.example.com/api/anchor/livepc/promotions_v2?room_id=${A}`)).toBeUndefined()
    expect(roomIdFromRequestUrl(`http://buyin.jinritemai.com/api/anchor/livepc/promotions_v2?room_id=${A}`)).toBeUndefined()
    expect(roomIdFromRequestUrl('不是网址')).toBeUndefined()
  })
})

describe('attachLiveRoomWatch', () => {
  function setup(onChange = vi.fn()) {
    let hook: ((d: { url: string; webContentsId?: number }) => void) | null = null
    const onSendHeaders = vi.fn((_filter: { urls: string[] }, listener: typeof hook) => { hook = listener })
    let t = 1_000
    const watch = attachLiveRoomWatch({ onSendHeaders }, (id) => id === undefined || id === 1, onChange, () => t)
    return { watch, onChange, onSendHeaders, send: (url: string, webContentsId?: number) => hook?.({ url, webContentsId }), hooked: () => hook, tick: (ms: number) => { t += ms } }
  }

  it('读到号通知一次，重复的不再通知；换场再通知；读到 0 清掉', () => {
    const { watch, onChange, onSendHeaders, send } = setup()
    expect(onSendHeaders.mock.calls[0]![0]).toEqual(LIVE_ROOM_FILTER)
    expect(watch.getRoomId()).toBeUndefined()
    send(promo('0'), 1)
    expect(onChange).not.toHaveBeenCalled()
    send(promo(A), 1)
    send(promo(A), 1)
    expect(watch.getRoomId()).toBe(A)
    send(promo(B), 1)
    send(promo('0'), 1)
    expect(watch.getRoomId()).toBeUndefined()
    expect(onChange.mock.calls).toEqual([[A], [B], [undefined]])
  })

  it('新场次只接受本次开播后重新读到的编号，重复读到也能续期', () => {
    const { watch, send, tick } = setup()
    send(promo(A), 1)
    expect(watch.getRoomId(1000)).toBeUndefined()
    expect(watch.getRoomId(1001)).toBeUndefined()
    expect(watch.getRoomId()).toBe(A)
    tick(10)
    send(promo(A), 1)
    expect(watch.getRoomId(1001)).toBe(A)
    expect(watch.getRoomId(1011)).toBeUndefined()
    send(promo('0'), 1)
    expect(watch.getRoomId(1001)).toBeUndefined()
  })

  it('没有 id 的请求算百应原页的，别的标签发的不算', () => {
    const { watch, send } = setup()
    send(promo(B), 2)
    expect(watch.getRoomId()).toBeUndefined()
    expect(watch.getDiag().seen).toEqual([])
    send(promo(A))
    expect(watch.getRoomId()).toBe(A)
  })

  it('诊断名单只有接口名、次数、带没带号，不含号本身；最多 12 个，要认的那个一定留得下', () => {
    const { watch, send, tick } = setup()
    for (let i = 0; i < 30; i++) send(api(`other_${i}`, `?room_id=${B}`), 1)
    send(api(`detail/${A}`), 1)
    tick(500)
    send(promo(A), 1)
    tick(500)
    send(promo('0'), 1)
    const diag = watch.getDiag()
    expect(diag.seen).toHaveLength(12)
    expect(diag.seen.at(-1)).toEqual({ name: 'promotions_v2', count: 2, withRoom: false })
    expect(diag.seen[0]).toEqual({ name: 'other_0', count: 1, withRoom: true })
    expect(diag.roomAt).toBe(1_500)
    expect(JSON.stringify(diag)).not.toMatch(/\d{15}/)
  })

  it('解除以后不再通知；重复解除没事', () => {
    const { watch, onChange, onSendHeaders, send, hooked } = setup()
    const old = hooked()
    watch.dispose()
    watch.dispose()
    expect(onSendHeaders).toHaveBeenCalledTimes(2)
    expect(hooked()).toBeNull()
    send(promo(A), 1)
    old?.({ url: promo(A), webContentsId: 1 })
    expect(onChange).not.toHaveBeenCalled()
  })

  it('没有 webRequest、挂监听报错、回调报错：都不往外抛（主进程没接住的异常会触发一键接管）', () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    expect(attachLiveRoomWatch(undefined, () => true, vi.fn()).getRoomId()).toBeUndefined()
    expect(() => attachLiveRoomWatch({ onSendHeaders: () => { throw new Error('会话没了') } }, () => true, vi.fn()).dispose()).not.toThrow()
    const { watch, send } = setup(vi.fn(() => { throw new Error('接线的错') }))
    expect(() => send(promo(A), 1)).not.toThrow()
    expect(watch.getRoomId()).toBe(A)
    // 报错里不能带出网址
    expect(JSON.stringify(quiet.mock.calls)).not.toMatch(/\d{15}/)
    quiet.mockRestore()
  })
})
