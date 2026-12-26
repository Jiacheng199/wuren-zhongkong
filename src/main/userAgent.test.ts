import { describe, expect, it } from 'vitest'
import { sanitizeAppUserAgent } from './userAgent'

describe('sanitizeAppUserAgent (RD-0075)', () => {
  it('仅将非 ASCII 中文产品名替换为本软件 ASCII 包名，完整保留 Electron 与 Chrome 真实标识', () => {
    const winUa =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) 无人中控台/0.1.140 Chrome/156.0.8078.129 Electron/45.7.0 Safari/537.36'
    const fixed = sanitizeAppUserAgent(winUa, '无人中控台', 'wuren-zhongkong')
    expect(fixed).toBe(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) wuren-zhongkong/0.1.140 Chrome/156.0.8078.129 Electron/45.7.0 Safari/537.36'
    )
    expect(fixed).toContain('Electron/45.7.0')
    expect(fixed).toContain('Chrome/156.0.8078.129')
    expect(/[^\x20-\x7E]/.test(fixed)).toBe(false)
  })

  it('已经是纯 ASCII 的 User-Agent 原样返回', () => {
    const asciiUa =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) wuren-zhongkong/0.1.141 Chrome/156.0.8078.129 Electron/45.7.0 Safari/537.36'
    expect(sanitizeAppUserAgent(asciiUa, 'wuren-zhongkong')).toBe(asciiUa)
  })

  it('未传 appName 时也能兜底清理非 ASCII 片段并防止非法替换词', () => {
    const raw = 'Mozilla/5.0 无人中控台/0.1.140 Electron/45.7.0'
    expect(sanitizeAppUserAgent(raw)).toBe('Mozilla/5.0 wuren-zhongkong/0.1.140 Electron/45.7.0')
    expect(sanitizeAppUserAgent(raw, '无人中控台', '非法 名字')).toBe('Mozilla/5.0 wuren-zhongkong/0.1.140 Electron/45.7.0')
  })
})
