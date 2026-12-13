import { describe, expect, it } from 'vitest'
import { describeUpdateError } from './errors'
import { createUpdaterLog, scrub } from './logFile'

describe('updater.log', () => {
  it('带时间、只留最近 N 行、接着旧文件写', () => {
    let file: string | null = 'old1\r\nold2\r\n'
    const log = createUpdaterLog({ fs: { read: () => file, write: (t) => (file = t) }, now: () => new Date(2026, 11, 13, 9, 5, 7).getTime(), maxLines: 3 })
    log('a')
    log('b')
    expect(file).toBe('old2\r\n2026-12-13 09:05:07 a\r\n2026-12-13 09:05:07 b\r\n')
  })

  it('抹掉请求头的值，多行压成一行', () => {
    let file: string | null = null
    const log = createUpdaterLog({ fs: { read: () => null, write: (t) => (file = t) }, now: () => 0, secrets: () => ['Bearer abc123'] })
    log('请求头 Bearer abc123\n第二行')
    expect(file).not.toContain('abc123')
    expect(file).toContain('*** ⏎ 第二行')
  })

  it('读写出错不抛', () => {
    const log = createUpdaterLog({
      fs: {
        read: () => {
          throw new Error('x')
        },
        write: () => {
          throw new Error('y')
        }
      }
    })
    expect(() => log('a')).not.toThrow()
  })

  it('scrub 不抹太短的字符串', () => {
    expect(scrub('abc abc', ['ab'])).toBe('abc abc')
  })
})

describe('升级错误翻成中文', () => {
  const cases: [unknown, 'check' | 'download', string][] = [
    [Object.assign(new Error('x'), { code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' }), 'check', '升级服务器上找不到升级清单（latest.yml）'],
    [Object.assign(new Error('x'), { code: 'ERR_UPDATER_INVALID_UPDATE_INFO' }), 'check', '升级清单（latest.yml）的内容不对，读不懂'],
    [Object.assign(new Error('404 Not Found'), { statusCode: 404 }), 'download', '升级服务器上找不到新版安装包'],
    [Object.assign(new Error('x'), { statusCode: 503 }), 'check', '升级服务器出错了（503），稍后再试'],
    [new Error('net::ERR_INTERNET_DISCONNECTED'), 'check', '电脑没联网，连不上升级服务器'],
    [new Error('net::ERR_CERT_DATE_INVALID'), 'check', '连升级服务器时证书有问题（ERR_CERT_DATE_INVALID），检查电脑时间是否准确'],
    [Object.assign(new Error('x'), { code: 'ECONNRESET' }), 'download', '连不上升级服务器（ECONNRESET），检查网络'],
    [Object.assign(new Error('x'), { code: 'ENOSPC' }), 'download', '磁盘空间不够，下载不了新版'],
    [Object.assign(new Error('x'), { code: 'EPERM' }), 'download', '没有权限写下载目录（可能被杀毒软件拦了），新版没下载成功'],
    [Object.assign(new Error('x'), { code: 'ERR_UPDATER_INVALID_SIGNATURE' }), 'download', '新版安装包的签名校验没通过，没有安装'],
    [new Error('随便什么 https://a.example/u-x/'), 'check', '检查更新失败'],
    [Object.assign(new Error('x'), { code: 'ERR_UPDATER_INACTIVE' }), 'check', '检查更新失败（ERR_UPDATER_INACTIVE）'],
    ['字符串错误', 'download', '下载新版失败']
  ]
  it.each(cases)('%#', (err, stage, want) => {
    const got = describeUpdateError(err, stage)
    expect(got).toBe(want)
    expect(got).not.toContain('http')
  })
})
