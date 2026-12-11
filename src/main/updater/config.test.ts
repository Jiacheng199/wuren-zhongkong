import { describe, expect, it } from 'vitest'
import { normalizeUrl, resolveUpdateSource } from './config'

const none = () => null

describe('升级地址', () => {
  it('什么都没配：不检查', () => {
    expect(resolveUpdateSource({ env: {}, readConfigFile: none })).toBeNull()
  })

  it('环境变量优先，末尾补斜杠', () => {
    const src = resolveUpdateSource({ env: { WZK_UPDATE_URL: 'https://example.com/wzk' }, readConfigFile: () => '{"url":"https://other.example.com/"}' })
    expect(src).toEqual({ url: 'https://example.com/wzk/' })
  })

  it('读 update.json，带请求头', () => {
    const src = resolveUpdateSource({
      env: {},
      readConfigFile: () => JSON.stringify({ url: 'https://example.com/u/', headers: { Authorization: 'Bearer x', bad: 1 } })
    })
    expect(src).toEqual({ url: 'https://example.com/u/', headers: { Authorization: 'Bearer x' } })
  })

  it('不是 https 一律不检查', () => {
    const warns: string[] = []
    expect(resolveUpdateSource({ env: { WZK_UPDATE_URL: 'http://example.com/' }, readConfigFile: none, warn: (m) => warns.push(m) })).toBeNull()
    expect(resolveUpdateSource({ env: {}, readConfigFile: () => '{"url":"ftp://x/"}', warn: (m) => warns.push(m) })).toBeNull()
    expect(warns).toHaveLength(2)
  })

  it('文件坏了、url 空着：不检查，不报错', () => {
    expect(resolveUpdateSource({ env: {}, readConfigFile: () => '{坏的' })).toBeNull()
    expect(resolveUpdateSource({ env: {}, readConfigFile: () => '{"url":""}' })).toBeNull()
    expect(resolveUpdateSource({ env: {}, readConfigFile: () => 'null' })).toBeNull()
    expect(
      resolveUpdateSource({
        env: {},
        readConfigFile: () => {
          throw new Error('EACCES')
        }
      })
    ).toBeNull()
  })

  it('空的环境变量当没配', () => {
    expect(resolveUpdateSource({ env: { WZK_UPDATE_URL: '  ' }, readConfigFile: () => '{"url":"https://a.example.com/x/"}' })).toEqual({ url: 'https://a.example.com/x/' })
  })

  it('normalizeUrl', () => {
    expect(normalizeUrl('not a url')).toBeNull()
    expect(normalizeUrl(42)).toBeNull()
    expect(normalizeUrl(' https://a.example.com/b/ ')).toBe('https://a.example.com/b/')
  })
})
