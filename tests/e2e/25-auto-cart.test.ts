import { BAIYING_RULES } from '../../src/preload/page/defaultRules'
import { expect, it } from 'vitest'
import { launchApp, until } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

it.skipIf(!enabled)('进入多屏直播间自动读全，不滚动前台或点击', { timeout: 90000 }, async () => {
  requireBuild()
  const app = await launchApp({ config: mockConfig() })
  try {
    const k = kit(app)
    for (const count of [51, 54]) {
      await k.switchPage('?variant=real&live=1&pair=1&static=1&listHeight=420&count=' + count, { waitRead: false })
      await app.js('page', 'window.actions=[]; for (const n of ["click","wheel"]) addEventListener(n,()=>actions.push(n),true); true')
      if (count === 54) await app.js('page', 'window.browse=setInterval(()=>__mock.scrollListTo((__mock.listScrollTop()+97)%3000),160); true')
      await until('自动读全', async () => {
        const status = await app.js<{complete:boolean;known:number}>('console', 'window.wzk.getCartRead()')
        return status.complete && status.known === count
      }, 38000).catch(async e => { throw Error(String(e) + JSON.stringify(await app.js('console','window.wzk.getCartRead()')) + JSON.stringify((await k.state()).cart?.slice(0,2))) })
      await app.js('page','clearInterval(window.browse)')
      expect((await k.state()).cart?.map(r => r.cartIndex)).toEqual(Array.from({ length: count }, (_, i) => i + 1))
      expect(await app.js('page','actions')).toEqual([])
      expect(await app.run("return h.js('background','__mock.state.clicks')")).toBe(0)
      expect(await app.run("return h.electron.webContents.getAllWebContents().filter(w=>w.isOffscreen()).length")).toBe(1)
    }
  } finally { await app.close() }
})

it.skipIf(!enabled)('正式规则只有行标识，原页被覆盖后自动补读', { timeout: 55000 }, async () => {
  requireBuild()
  const app = await launchApp({ config: mockConfig() })
  try {
    const k = kit(app)
    await app.run(`
      const wc = h.need('page')
      const host = h.electron.BaseWindow.getAllWindows().find(w=>w.contentView.children.some(v=>v.webContents===wc))
      host.setOpacity(0)
      host.setIgnoreMouseEvents(true)
      host.showInactive()
      const send = wc.send.bind(wc)
      wc.send = (name, msg) => {
        if (name === 'page:setRules') msg.payload = {...msg.payload, rules:arg}
        send(name,msg)
      }
    `, BAIYING_RULES.rules)
    await k.switchPage('?variant=real&live=1&rowKeys=1&static=1&listHeight=420&count=51', { waitRead: false })
    await until('读到行标识', async () => (await k.state()).cart?.[0]?.pageRowId)
    await k.resume()
    await app.js('console', "window.wzk.openWindow('config', 'computer')")
    await until('自动读到最后一行', async () => app.js<boolean>('console','window.wzk.getCartRead().then(s=>s.complete && s.known===51)'), 39000)
      .catch(async e => { throw Error(String(e) + JSON.stringify(await app.js('console','window.wzk.getCartRead()'))) })
    expect(await app.js('console','window.wzk.getCartRead()')).toMatchObject({complete:true, known:51})
    expect(await app.js('page','__mock.state.clicks')).toBe(0)
  } finally { await app.close() }
})
