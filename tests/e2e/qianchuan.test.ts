import { expect, it } from 'vitest'
import { launchApp, until } from './app'
import { enabled, mockConfig, requireBuild } from './kit'

it.skipIf(!enabled)('未配置千川授权时直接提示，不发请求', async () => {
  requireBuild()
  const app = await launchApp({ config: mockConfig() })
  try {
    await app.run('globalThis.queries = 0; globalThis.fetch = async () => { globalThis.queries++; throw Error() }')
    await app.js('console', "window.wzk.openWindow('config', 'computer')")
    await until('配置页加载完成', async () => app.js<boolean>('config', '!!window.queryQianchuanAccounts').catch(() => false), 10000)
    expect(await app.js('config', 'window.queryQianchuanAccounts(1)')).toMatchObject({
      ok: false, message: expect.stringContaining('尚未授权')
    })
    expect(await app.run('return globalThis.queries')).toBe(0)
  } finally {
    await app.close()
  }
})

it.skipIf(!enabled)('千川测试账户仅从配置页手动查询，翻页失败后清除旧数据', async () => {
  requireBuild()
  const token = 'fake-e2e-qianchuan'
  const app = await launchApp({ config: mockConfig(), env: {
    WZK_QIANCHUAN_TEST_SHOP_ID: '123', WZK_QIANCHUAN_TEST_ACCESS_TOKEN: token
  } })
  try {
    await app.run(`
      globalThis.queries = 0
      globalThis.fetch = async (url) => {
        globalThis.queries++
        return Response.json(new URL(url).searchParams.get('page') === '1'
          ? { code: 0, data: { list: [789], page_info: { page: 1, total_page: 2 } } }
          : { code: 40002, message: arg })
      }
    `, token)
    expect(await app.js('console', 'typeof window.queryQianchuanAccounts')).toBe('undefined')
    await app.js('console', "window.wzk.openWindow('config', 'computer')")
    const text = () => app.js<string>('config', 'document.body.innerText').catch(() => '')
    const click = (label: string) => app.js('config', `[...document.querySelectorAll('button')].find(b => b.textContent === '${label}').click()`)
    await until('出现查询入口', async () => (await text()).includes('查询账户'), 10000)
    expect(await app.run('return globalThis.queries')).toBe(0)
    await click('查询账户')
    await until('显示第一页', async () => (await text()).includes('ID 789'), 5000)
    await click('下一页')
    await until('提示权限不足', async () => (await text()).includes('权限不足'), 5000)
    expect(await text()).not.toContain('ID 789')
    expect(await text()).not.toContain(token)
    expect(app.output()).not.toContain(token)
    expect(await app.run('return globalThis.queries')).toBe(2)
  } finally {
    await app.close()
  }
})
