import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { checkProductMedia, sanitizeProductMedia } from './settings'
import { createProductSettingsStore } from './store'
import { defaultProductMediaSettings, type ProductMediaSettings } from './types'

describe('货号素材设置的整理', () => {
  it('没有设置时给默认值（默认关，三类素材、四个动作词）', () => {
    const s = sanitizeProductMedia(undefined)
    expect(s).toEqual(defaultProductMediaSettings())
    expect(s.enabled).toBe(false)
    expect(s.playMode).toBe('obs')
    expect(sanitizeProductMedia({ enabled: true }).playMode).toBe('window')
    expect(sanitizeProductMedia({ playMode: 'window' }).playMode).toBe('window')
    expect(s.types.map((t) => t.name)).toEqual(['上脚效果', '细节', '整体'])
    expect(s.actionWords).toEqual(['看一下', '给大家看', '展示一下', '播一下'])
  })
  it('新设置和旧设置都让客户端自动选来源，保留原来的本地文件夹', () => {
    for (const raw of [undefined, { folder: '/old' }, { source: 'other' }]) {
      const settings = sanitizeProductMedia(raw)
      expect(settings).not.toHaveProperty('source')
      expect(settings.liveLimitMBps).toBe(2)
    }
    expect(sanitizeProductMedia({ folder: '/old' }).folder).toBe('/old')
  })
  it('直播限速保留小数，限定在 0.5 到 20 MB/s，非法值用默认值', () => {
    for (const [liveLimitMBps, expected] of [[0, 0.5], [0.5, 0.5], [1.25, 1.25], [20, 20], [25, 20], [Infinity, 2], ['3', 2]]) {
      expect(sanitizeProductMedia({ liveLimitMBps }).liveLimitMBps).toBe(expected)
    }
  })
  it('数字夹到范围内，认不出的值换成默认，类型 id 重复或缺了就新起', () => {
    const s = sanitizeProductMedia({ enabled: true, cooldownSec: 0, hintSec: 999, maxPlaySec: 1, volume: 150, playMode: 'xx', types: [{ id: 'a', name: '上脚', words: ['试穿', '试穿'] }, { id: 'a', name: '细节' }, {}] })
    expect(s).toMatchObject({ version: 1, enabled: true, cooldownSec: 3, hintSec: 30, maxPlaySec: 5, volume: 100, playMode: 'window' })
    expect(s.types[0]).toEqual({ id: 'a', name: '上脚', words: ['试穿'] })
    expect(new Set(s.types.map((t) => t.id)).size).toBe(3)
  })
})

describe('货号素材设置的校验', () => {
  const pm = (patch: Partial<ProductMediaSettings>): ProductMediaSettings => ({ ...defaultProductMediaSettings(), ...patch })
  it('口令词、动作词至少 2 个字；类型名不能空、不能重名', () => {
    const r = checkProductMedia(pm({ actionWords: ['看'], types: [{ id: 'a', name: '', words: ['上'] }, { id: 'b', name: '细节', words: [] }, { id: 'c', name: '细节', words: [] }] }))
    const msg = r.errors.map((e) => e.message).join('\n')
    expect(msg).toContain('动作词“看”至少 2 个字')
    expect(msg).toContain('第 1 类素材没填名字')
    expect(msg).toContain('口令词“上”至少 2 个字')
    expect(msg).toContain('有两类都叫“细节”')
  })
  it('选了 OBS 要填场景和媒体源；OBS 连接没开时提醒', () => {
    const r = checkProductMedia(pm({ enabled: true, folder: '/x' }), { stopWords: [], obsEnabled: false })
    expect(r.errors.map((e) => e.message).join()).toContain('要填切到哪个场景')
    expect(r.errors.map((e) => e.message).join()).toContain('媒体源的名字')
    expect(r.warnings.map((e) => e.message).join()).toContain('OBS 连接没打开')
  })
  it('打开了但没选文件夹、动作词和停止口令重叠：提醒', () => {
    const r = checkProductMedia(pm({ enabled: true, playMode: 'window', actionWords: ['回来了'] }), { stopWords: ['我回来了'], obsEnabled: true })
    expect(r.errors).toEqual([])
    expect(r.warnings.map((e) => e.message).join()).toContain('还没选素材总文件夹')
    expect(r.warnings.map((e) => e.message).join()).toContain('和停止口令“我回来了”重叠')
  })
  it('选后台同步时不要求本地文件夹，切回本地后仍提醒', () => {
    const settings = pm({ enabled: true, source: 'admin', playMode: 'window' })
    expect(checkProductMedia(settings).warnings).toEqual([])
    const ctx = { stopWords: [], obsEnabled: true, usingCache: true }
    expect(checkProductMedia(pm({ enabled: true, playMode: 'window' }), ctx).warnings).toEqual([])
    expect(checkProductMedia({ ...settings, source: 'local' }, ctx).warnings[0]?.message).toContain('还没选素材总文件夹')
    expect(checkProductMedia({ ...settings, source: 'local' }).warnings[0]?.message).toContain('还没选素材总文件夹')
  })
  it('默认设置没有错', () => {
    expect(checkProductMedia(defaultProductMediaSettings()).errors).toEqual([])
  })
})

describe('货号素材设置单独存一份', () => {
  it('保存后重开还在；有错不保存；保存后通知', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wzk-pm-store-'))
    try {
      const ctx = () => ({ stopWords: [], obsEnabled: true })
      const store = createProductSettingsStore({ dir, context: ctx })
      const seen: boolean[] = []
      store.subscribe((s) => seen.push(s.enabled))
      expect(store.save({ ...defaultProductMediaSettings(), actionWords: ['看'] }).ok).toBe(false)
      expect(store.get().enabled).toBe(false)
      expect(store.save({ ...defaultProductMediaSettings(), enabled: true, playMode: 'window', folder: '/x' }).ok).toBe(true)
      expect(seen).toEqual([true])
      for (const source of ['admin', 'local']) {
        expect(store.save({ ...store.get(), source, liveLimitMBps: 0.5 }).ok).toBe(true)
        const loaded = createProductSettingsStore({ dir, context: ctx }).get()
        expect(loaded).toMatchObject({ enabled: true, playMode: 'window', folder: '/x', source, liveLimitMBps: 0.5 })
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
