import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadWindowState, parseWindowState, saveWindowState, visibleOn } from './windowState'

describe('播放窗口位置', () => {
  it('解析存的位置，坏的丢掉', () => {
    expect(parseWindowState({ bounds: { x: 10, y: 20, width: 540, height: 960 }, alwaysOnTop: true })).toEqual({ bounds: { x: 10, y: 20, width: 540, height: 960 }, alwaysOnTop: true })
    expect(parseWindowState({ bounds: { x: 'a', y: 0, width: 1, height: 1 } })).toEqual({ alwaysOnTop: false })
    expect(parseWindowState({ bounds: { x: 0, y: 0, width: 10, height: 10 } })).toEqual({ alwaysOnTop: false })
    expect(parseWindowState(null)).toEqual({ alwaysOnTop: false })
  })
  it('位置落在某块屏幕上才用（拔了副屏不能开到看不见的地方）', () => {
    const screens = [{ x: 0, y: 0, width: 1920, height: 1040 }]
    expect(visibleOn({ x: 100, y: 100, width: 540, height: 960 }, screens)).toBe(true)
    expect(visibleOn({ x: 2000, y: 0, width: 540, height: 960 }, screens)).toBe(false)
    expect(visibleOn({ x: 1900, y: 0, width: 540, height: 960 }, screens)).toBe(false)
    expect(visibleOn({ x: -1000, y: 0, width: 540, height: 960 }, [...screens, { x: -1920, y: 0, width: 1920, height: 1040 }])).toBe(true)
  })
  it('存了再读一样；文件坏了给默认', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wzk-media-win-'))
    try {
      const p = join(dir, 'w.json')
      saveWindowState(p, { bounds: { x: 1, y: 2, width: 300, height: 400 }, alwaysOnTop: true })
      expect(loadWindowState(p)).toEqual({ bounds: { x: 1, y: 2, width: 300, height: 400 }, alwaysOnTop: true })
      writeFileSync(p, '坏')
      expect(loadWindowState(p)).toEqual({ alwaysOnTop: false })
      expect(loadWindowState(join(dir, 'none.json'))).toEqual({ alwaysOnTop: false })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
