import { expect, it } from 'vitest'
import { BAIYING_RULES } from '../../src/preload/page/defaultRules'
import { launchApp, until, sleep } from './app'
import { enabled, kit, mockConfig, renderWorkPage, requireBuild } from './kit'

for (const [count, height] of [[51, 96], [54, 96], [54, 147]] as const) {
  it.skipIf(!enabled)(`前台浏览 ${count} 件、行高 ${height}，后台补读和讲解期间只收一条提问、只回复一次`, { timeout: 80000 }, async () => {
    requireBuild()
    const app = await launchApp({
      config: mockConfig({
        levels: { F1: 'hint', F2: 'confirm', F3: 'hint' },
        voiceDirectExplain: { enabled: true }, keepExplain: { enabled: true, intervalSec: 10 },
        commentReply: { enabled: true, level: 'auto', minIntervalSec: 10, maxPerSession: 60 },
        comments: { answers: [{ id: 'invoice', keywords: ['开票'], answer: '可备注抬头' }] }
      }),
      replay: '00:25 现在讲解8号链接\n01:30 欢迎大家'
    })
    try {
      const k = kit(app)
      await renderWorkPage(app)
      // 虚拟商品页的评论区采用百应结构。前后台用相同的评论规则，仍只访问本地假页面。
      await app.run(`
        const install = wc => {
          const send = wc.send.bind(wc)
          wc.send = (name, msg) => {
            if (name === 'page:setRules') msg.payload = {...msg.payload, rules:{...msg.payload.rules, comments:arg}}
            send(name,msg)
          }
        }
        install(h.need('page'))
        h.electron.app.on('web-contents-created', (_, wc) => install(wc))
      `, BAIYING_RULES.rules.comments)
      await until('过启动宽限期', async () => (await k.uptime()) > 9, 16000)
      await k.switchPage('?variant=real&live=1&pair=1&static=1&listHeight=420&rowHeight=' + height + '&count=' + count, { waitRead: false })
      await app.js('page', 'window.turns=0; window.browse=setInterval(()=>__mock.scrollListTo((++turns*97)%2200),160); true')
      await k.resume()
      const read = () => app.js<{state:string;known:number;complete:boolean}>('console', 'window.wzk.getCartRead()')
      await until('后台正在补读', async () => (await read()).state === 'reading' &&
        app.run<boolean>("return !!h.find('background') && await h.js('background','!!window.__mock')"), 15000)
      // 页面刚打开 3 秒内到的都按首屏算，只记录不回复
      await sleep(3000)
      await app.run(`
        h.collected = []
        h.snapshots = []
        for (const name of ['page','background']) {
          h.need(name).ipc.on('page:comment', (_, msg) => {
            if (msg.text !== '可以开票吗') return
            if (msg.snapshotIndex === undefined) h.collected.push(name)
            else h.snapshots.push(name)
          })
          await h.js(name, '__mock.addComment("双页观众","可以开票吗")')
        }
      `)
      await until('进入自动回复倒数', async () => (await k.state()).pending.some(r=>r.kind==='replyComment' && r.status==='countdown'))
      await app.js('page', `(() => {
        const box = document.querySelector('[data-type=chat]').parentElement
        box.replaceChildren(...Array.from(box.children, r => r.cloneNode(true)).reverse())
      })()`)
      await k.waitRecent('回复成功', r => r.kind === 'replyComment' && r.status === 'succeeded')
      // 读全和首讲并行核对。即使补读被反复中断，也要验证实际点击与回复。
      const full = until('补读完成', async () => (await read()).complete, 38000)
        .then(async () => (await k.state()).cart?.map(r => r.cartIndex))
        .catch((error: Error) => error)
      const first = await k.waitRecent('语音首讲', r => r.kind === 'explain' && r.status !== 'executing', 24000)
      expect(first).toMatchObject({cartIndex:8,status:'succeeded',reason:{type:'voice'}})
      await until('一次续弹', async () => (await k.state()).keepExplain?.count === 1, 22000)
      // 乱序后的整屏重读也要观察，只有前台可上报，两者在历史里只能留下一条。
      expect(await app.run('return h.collected')).toEqual(['page'])
      expect(await app.run('return h.snapshots')).toEqual(['page'])
      expect(await app.js('page', 'turns')).toBeGreaterThan(50)
      expect(await k.page()).toMatchObject({clicks:0,pops:[],replies:[]})
      expect(await app.run('return h.js("background","__mock.state")')).toMatchObject({clicks:2,pops:[8],replies:['可备注抬头']})
      expect(await app.js('console', 'window.wzk.getCommentHistory().then(h=>h.rows.filter(r=>r.text==="可以开票吗").map(r=>r.status))')).toEqual(['已发送'])
      expect(await k.problems()).toEqual({blocked:[],mainErrors:[],uiErrors:[]})
      const indices = await full
      if (indices instanceof Error) throw new Error(indices.message + JSON.stringify(await read()))
      expect(indices).toEqual(Array.from({ length: count }, (_, i) => i + 1))
    } finally { await app.close() }
  })
}
