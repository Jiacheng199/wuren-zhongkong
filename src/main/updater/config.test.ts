import { describe, expect, it } from 'vitest'
import { isLanHttpUrl, isPrivateLanHost, LAN_UPDATE_PORT, normalizeUrl, parseBakedUrl, resolveUpdateSource } from './config'

const none = () => null
/** electron-builder 生成的 app-update.yml 的样子 */
const yml = (url: string) => `provider: generic\nurl: ${url}\nupdaterCacheDirName: wuren-zhongkong-updater\n`
const BAKED = yml('https://wzk-update.oss-cn-hangzhou.aliyuncs.com/u-8f3k2x/')
const PLACEHOLDER = yml('https://update.invalid/wuren-zhongkong/')

describe('升级地址的优先级：环境变量 > update.json > 打进安装包的地址', () => {
  it('什么都没配：不检查', () => {
    expect(resolveUpdateSource({ env: {}, readConfigFile: none, readBakedConfig: none })).toBeNull()
  })

  it('打包时没配地址（占位的 update.invalid）：不检查', () => {
    expect(resolveUpdateSource({ env: {}, readConfigFile: none, readBakedConfig: () => PLACEHOLDER })).toBeNull()
  })

  it('只有打进安装包的地址：用它', () => {
    expect(resolveUpdateSource({ env: {}, readConfigFile: none, readBakedConfig: () => BAKED })).toEqual({
      url: 'https://wzk-update.oss-cn-hangzhou.aliyuncs.com/u-8f3k2x/',
      from: 'baked'
    })
  })

  it('update.json 优先于安装包里的地址', () => {
    const src = resolveUpdateSource({
      env: {},
      readConfigFile: () => JSON.stringify({ url: 'https://example.com/u/', headers: { Referer: 'x', bad: 1 } }),
      readBakedConfig: () => BAKED
    })
    expect(src).toEqual({ url: 'https://example.com/u/', headers: { Referer: 'x' }, from: 'update.json' })
  })

  it('环境变量最优先，末尾补斜杠', () => {
    const src = resolveUpdateSource({ env: { WZK_UPDATE_URL: 'https://example.com/wzk' }, readConfigFile: () => '{"url":"https://other.example.com/"}', readBakedConfig: () => BAKED })
    expect(src).toEqual({ url: 'https://example.com/wzk/', from: 'env' })
  })

  it('环境变量不是 https：不检查（不往下找）', () => {
    const warns: string[] = []
    expect(resolveUpdateSource({ env: { WZK_UPDATE_URL: 'http://example.com/' }, readConfigFile: none, readBakedConfig: () => BAKED, warn: (m) => warns.push(m) })).toBeNull()
    expect(warns).toHaveLength(1)
  })

  it('空的环境变量当没配', () => {
    expect(resolveUpdateSource({ env: { WZK_UPDATE_URL: '  ' }, readConfigFile: none, readBakedConfig: () => BAKED })?.from).toBe('baked')
  })

  it('update.json 只写 headers：用安装包里的地址加这些请求头', () => {
    const src = resolveUpdateSource({ env: {}, readConfigFile: () => '{"headers":{"Referer":"https://secret.example/"}}', readBakedConfig: () => BAKED })
    expect(src).toEqual({ url: 'https://wzk-update.oss-cn-hangzhou.aliyuncs.com/u-8f3k2x/', headers: { Referer: 'https://secret.example/' }, from: 'baked' })
  })

  it('update.json 写了 disabled：这台电脑不检查', () => {
    expect(resolveUpdateSource({ env: {}, readConfigFile: () => '{"disabled":true}', readBakedConfig: () => BAKED })).toBeNull()
  })

  it('update.json 的 url 不是 https、文件坏了、url 空着：改用安装包里的地址', () => {
    const warns: string[] = []
    const base = { env: {}, readBakedConfig: () => BAKED, warn: (m: string) => warns.push(m) }
    expect(resolveUpdateSource({ ...base, readConfigFile: () => '{"url":"http://x.example.com/"}' })?.from).toBe('baked')
    expect(resolveUpdateSource({ ...base, readConfigFile: () => '{坏的' })?.from).toBe('baked')
    expect(resolveUpdateSource({ ...base, readConfigFile: () => '{"url":""}' })?.from).toBe('baked')
    expect(resolveUpdateSource({ ...base, readConfigFile: () => 'null' })?.from).toBe('baked')
    expect(warns).toHaveLength(2)
  })

  it('update.json 或 app-update.yml 读不了：不报错', () => {
    const boom = () => {
      throw new Error('EACCES')
    }
    expect(resolveUpdateSource({ env: {}, readConfigFile: boom, readBakedConfig: () => BAKED })?.from).toBe('baked')
    expect(resolveUpdateSource({ env: {}, readConfigFile: none, readBakedConfig: boom })).toBeNull()
  })

  it('不传 readBakedConfig（老的调用方式）也能用', () => {
    expect(resolveUpdateSource({ env: {}, readConfigFile: none })).toBeNull()
  })
})

describe('读 app-update.yml', () => {
  it('普通写法、带引号、http、没有 url', () => {
    expect(parseBakedUrl(BAKED)).toBe('https://wzk-update.oss-cn-hangzhou.aliyuncs.com/u-8f3k2x/')
    expect(parseBakedUrl("provider: generic\nurl: 'https://a.example.com/x'\n")).toBe('https://a.example.com/x/')
    expect(parseBakedUrl('provider: generic\r\nurl: "https://a.example.com/x/"\r\n')).toBe('https://a.example.com/x/')
    expect(parseBakedUrl('url: http://a.example.com/x/\n')).toBeNull()
    expect(parseBakedUrl('provider: generic\n')).toBeNull()
    expect(parseBakedUrl(PLACEHOLDER)).toBeNull()
  })
})

describe('normalizeUrl', () => {
  it('各种输入', () => {
    expect(normalizeUrl('not a url')).toBeNull()
    expect(normalizeUrl(42)).toBeNull()
    expect(normalizeUrl(' https://a.example.com/b/ ')).toBe('https://a.example.com/b/')
    expect(normalizeUrl('https://update.invalid/x/')).toBeNull()
    expect(normalizeUrl('ftp://a.example.com/')).toBeNull()
    expect(normalizeUrl('http://8.8.8.8:18740/')).toBeNull()
    expect(normalizeUrl('http://172.32.0.1:18740/')).toBeNull()
    expect(normalizeUrl('http://127.0.0.1:18740/')).toBeNull()
    expect(normalizeUrl('http://192.168.31.64:18740')).toBe('http://192.168.31.64:18740/')
    expect(normalizeUrl('http://10.0.0.5:18740/u')).toBe('http://10.0.0.5:18740/u/')
    expect(normalizeUrl('http://172.16.1.2:18740/')).toBe('http://172.16.1.2:18740/')
  })
})

describe('RD-0071：局域网 Mac mini 升级源自动解析与私网白名单', () => {
  it('仅放行 RFC1918 私网 IPv4，拒绝公网和环回地址', () => {
    expect(isPrivateLanHost('192.168.31.64')).toBe(true)
    expect(isPrivateLanHost('10.1.2.3')).toBe(true)
    expect(isPrivateLanHost('172.16.0.1')).toBe(true)
    expect(isPrivateLanHost('172.31.255.254')).toBe(true)
    expect(isPrivateLanHost('172.15.0.1')).toBe(false)
    expect(isPrivateLanHost('172.32.0.1')).toBe(false)
    expect(isPrivateLanHost('127.0.0.1')).toBe(false)
    expect(isPrivateLanHost('8.8.8.8')).toBe(false)
    expect(isPrivateLanHost('example.com')).toBe(false)
    expect(isLanHttpUrl('http://192.168.31.64:18740/')).toBe(true)
    expect(isLanHttpUrl('https://192.168.31.64:18740/')).toBe(false)
    expect(isLanHttpUrl('http://example.com/')).toBe(false)
  })

  it('已配对 Mac 后台 IP 自动优先于内置 app-update.yml，但低于 update.json 与环境变量', () => {
    const lanSrc = resolveUpdateSource({
      env: {},
      readConfigFile: none,
      readAdminIp: () => '192.168.31.64',
      readBakedConfig: () => BAKED
    })
    expect(lanSrc).toEqual({ url: `http://192.168.31.64:${LAN_UPDATE_PORT}/`, from: 'lan-admin' })

    // update.json 显式指定地址时优先生效
    const override = resolveUpdateSource({
      env: {},
      readConfigFile: () => '{"url":"http://192.168.31.99:18740/"}',
      readAdminIp: () => '192.168.31.64',
      readBakedConfig: () => BAKED
    })
    expect(override).toEqual({ url: 'http://192.168.31.99:18740/', from: 'update.json' })

    // update.json disabled=true 即使已配对也不检查更新
    const disabled = resolveUpdateSource({
      env: {},
      readConfigFile: () => '{"disabled":true}',
      readAdminIp: () => '192.168.31.64',
      readBakedConfig: () => BAKED
    })
    expect(disabled).toBeNull()

    // 非私网 IP（异常值）安全忽略并回退到内置地址
    const fallback = resolveUpdateSource({
      env: {},
      readConfigFile: none,
      readAdminIp: () => '8.8.8.8',
      readBakedConfig: () => BAKED
    })
    expect(fallback?.from).toBe('baked')
  })
})
