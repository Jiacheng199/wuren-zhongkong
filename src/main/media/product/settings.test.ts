import { describe, expect, it } from 'vitest'
import { checkSettings, sanitizeSettings } from '../settings'
import { defaultMediaSettings } from '../types'
import { sanitizeProductMedia } from './settings'
import { defaultProductMediaSettings } from './types'

describe('货号素材设置的整理', () => {
  it('老配置没有这一块：给默认值（默认关，三类素材、四个动作词）', () => {
    const s = sanitizeSettings({ version: 1, cues: [] })
    expect(s.productMedia).toEqual(defaultProductMediaSettings())
    expect(s.productMedia.enabled).toBe(false)
    expect(s.productMedia.types.map((t) => t.name)).toEqual(['上脚效果', '细节', '整体'])
    expect(s.productMedia.actionWords).toEqual(['看一下', '给大家看', '展示一下', '播一下'])
  })
  it('数字夹到范围内，认不出的值换成默认，类型 id 重复或缺了就新起', () => {
    const s = sanitizeProductMedia({ enabled: true, cooldownSec: 0, hintSec: 999, maxPlaySec: 1, volume: 150, playMode: 'xx', types: [{ id: 'a', name: '上脚', words: ['试穿', '试穿'] }, { id: 'a', name: '细节' }, {}] })
    expect(s).toMatchObject({ enabled: true, cooldownSec: 3, hintSec: 30, maxPlaySec: 5, volume: 100, playMode: 'window' })
    expect(s.types[0]).toEqual({ id: 'a', name: '上脚', words: ['试穿'] })
    expect(new Set(s.types.map((t) => t.id)).size).toBe(3)
  })
})

describe('货号素材设置的校验', () => {
  const withPm = (patch: Partial<ReturnType<typeof defaultProductMediaSettings>>) => ({ ...defaultMediaSettings(), cues: [], productMedia: { ...defaultProductMediaSettings(), ...patch } })
  it('口令词、动作词至少 2 个字；类型名不能空、不能重名', () => {
    const r = checkSettings(withPm({ actionWords: ['看'], types: [{ id: 'a', name: '', words: ['上'] }, { id: 'b', name: '细节', words: [] }, { id: 'c', name: '细节', words: [] }] }))
    const msg = r.errors.map((e) => e.message).join('\n')
    expect(msg).toContain('动作词“看”至少 2 个字')
    expect(msg).toContain('第 1 类素材没填名字')
    expect(msg).toContain('口令词“上”至少 2 个字')
    expect(msg).toContain('有两类都叫“细节”')
  })
  it('选了 OBS 要填场景和媒体源；OBS 连接没开时提醒', () => {
    const r = checkSettings(withPm({ enabled: true, folder: '/x', playMode: 'obs' }))
    expect(r.errors.map((e) => e.message).join()).toContain('要填切到哪个场景')
    expect(r.errors.map((e) => e.message).join()).toContain('媒体源的名字')
    expect(r.warnings.map((e) => e.message).join()).toContain('OBS 连接没打开')
  })
  it('打开了但没选文件夹：提醒', () => {
    const r = checkSettings(withPm({ enabled: true }))
    expect(r.errors).toEqual([])
    expect(r.warnings.map((e) => e.message).join()).toContain('还没选素材总文件夹')
  })
  it('默认设置没有错', () => {
    expect(checkSettings(defaultMediaSettings()).errors).toEqual([])
  })
})
