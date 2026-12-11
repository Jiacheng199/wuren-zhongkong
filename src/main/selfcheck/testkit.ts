/** 自检测试用的假数据 */
import type { PageSnapshot } from '@shared/adapter'
import { DEFAULT_LIMITS, DEFAULT_VOICE, type EngineState, type SessionConfig } from '@shared/types'
import type { SelfCheckInput } from './checks'

export function fakeSnapshot(patch: Partial<PageSnapshot> = {}): PageSnapshot {
  return {
    at: 1000,
    url: 'file:///x/mock/zhongkong/index.html',
    page: 'liveConsole',
    loggedIn: true,
    live: false,
    cart: [
      { cartIndex: 1, productId: '1001', title: '小白鞋 经典款', explaining: false },
      { cartIndex: 2, productId: '1002', title: '纯棉白T恤', explaining: false },
      { cartIndex: 3, productId: '1003', title: '运动短袜 五双装', explaining: false }
    ],
    grants: [
      { kind: 'luckyBag', name: '整点福袋', available: true },
      { kind: 'coupon', name: '满99减10', available: true }
    ],
    missing: [],
    ...patch
  }
}

export function fakeConfig(patch: Partial<SessionConfig> = {}): SessionConfig {
  return {
    products: [
      { id: '1001', cartIndex: 1, title: '小白鞋 经典款', aliases: [] },
      { id: '1002', cartIndex: 2, title: '纯棉白T恤', aliases: [] },
      { id: '1003', cartIndex: 3, title: '运动短袜 五双装', aliases: [] }
    ],
    voice: DEFAULT_VOICE,
    timeline: [
      { id: 'r1', name: '整点发福袋', enabled: true, trigger: { type: 'everyMinutes', minutes: 60 }, action: { kind: 'grantLuckyBag', targetName: '整点福袋' } },
      { id: 'r2', name: '开播 10 分钟发券', enabled: true, trigger: { type: 'atMinute', minute: 10 }, action: { kind: 'grantCoupon', targetName: '满99减10' } }
    ],
    levels: { F1: 'confirm', F2: 'confirm', F3: 'hint' },
    limits: DEFAULT_LIMITS,
    ...patch
  }
}

export function fakeEngineState(patch: Partial<EngineState> = {}): EngineState {
  return {
    mode: 'paused',
    pausedBy: 'startup',
    levels: { F1: 'confirm', F2: 'confirm', F3: 'hint' },
    upcoming: [],
    pending: [],
    recent: [],
    alerts: [],
    mic: { ok: true, level: 0.3, speaking: false },
    ...patch
  }
}

export function fakeInput(patch: Partial<SelfCheckInput> = {}): SelfCheckInput {
  return {
    now: 5000,
    snapshot: fakeSnapshot(),
    config: fakeConfig(),
    engine: fakeEngineState(),
    asr: { configured: true },
    hotkey: { key: 'F12', registered: true },
    ...patch
  }
}
