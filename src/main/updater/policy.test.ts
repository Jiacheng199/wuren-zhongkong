import { describe, expect, it, vi } from 'vitest'
import { parsePolicy, required, startupPolicy, validTarget, type RequiredUpdate } from './policy'

const active: RequiredUpdate = { schema: 1, revision: 10, minimum: '0.1.100', sha512: 'A'.repeat(86) + '==' }
const withdrawn = { schema: 1, revision: 11, minimum: null } as const
const file = (version: string) => 'wuren-zhongkong-Setup-' + version + '.exe'
const feed = (policy: unknown, version = '0.1.100', hash = active.sha512) =>
  vi.fn(async (name: string) => name === 'important-update.json' ? JSON.stringify(policy) :
    `version: ${version}\npath: ${file(version)}\nsha512: ${hash}\n`)

describe('重要修复仅在启动时检查', () => {
  it('普通更新、未上架、只有安装包、无效策略都放行', async () => {
    for (const policy of [null, {}, { important: true }, { ...active, minimum: '0.1.101-beta' },
      { ...active, revision: -1 }, { ...active, schema: 2 }, { ...active, sha512: 'x' }]) {
      expect(await startupPolicy('0.1.99', undefined, feed(policy))).toBeUndefined()
    }
    expect(parsePolicy('<html>404</html>')).toBeUndefined()
    expect(await startupPolicy('0.1.99', undefined, feed(active, '0.1.99'))).toBeUndefined()
    expect(await startupPolicy('0.1.99', undefined, feed(active, '0.1.100', 'B'.repeat(86) + '=='))).toBeUndefined()
    expect(await startupPolicy('0.1.99', undefined, (name, method) => {
      if (method === 'HEAD') throw Error('安装包已撤下')
      return feed(active)(name)
    })).toBeUndefined()
  })

  it('只拦低于修复门槛的旧版，普通版上架后门槛不变', async () => {
    for (const latest of ['0.1.100', '0.1.102']) {
      const policy = await startupPolicy('0.1.99', undefined, feed(active, latest))
      expect(required('0.1.99', policy)).toBe(true)
      expect(required('0.1.100', policy)).toBe(false)
      expect(required('0.1.101', policy)).toBe(false)
      expect(validTarget(active, latest, file(latest), active.sha512)).toBe(true)
    }
    expect(validTarget(active, '0.1.99', file('0.1.99'), active.sha512)).toBe(false)
    expect(validTarget(active, '0.1.100', 'https://example.org/setup.exe', active.sha512)).toBe(false)
  })

  it('第一次离线不锁，已确认后重启、回滚、网络失败和旧撤回通知不能绕过', async () => {
    const offline = async () => { throw new Error('offline') }
    expect(await startupPolicy('0.1.99', undefined, offline)).toBeUndefined()
    const saved = parsePolicy(JSON.stringify(active))
    expect(await startupPolicy('0.1.99', saved, offline)).toEqual(active)
    expect(await startupPolicy('0.1.99', saved, feed({ ...withdrawn, revision: 9 }))).toEqual(active)
    expect(await startupPolicy('0.1.99', saved, feed({ ...active, revision: 12 }, '0.1.90'))).toEqual(active)
    const cleared = await startupPolicy('0.1.99', saved, feed(withdrawn))
    expect(required('0.1.99', cleared)).toBe(false)
    expect(await startupPolicy('0.1.99', cleared, feed(active))).toEqual(withdrawn)
  })
})
