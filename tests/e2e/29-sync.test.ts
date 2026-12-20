import { expect, it } from 'vitest'
import { launchApp, until } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'
import { setupSync, simulatedIdentity } from './syncFixture'

for (const identified of [false,true]) for (const pause of [true,false]) {
  const label = identified ? '模拟同场标识' : '仅普通可见字段'
  it.skipIf(!enabled)(label+(pause ? '：同场双向展示、乱序和暂停接管' : '：人工已回复，未按暂停也不得补发'), async () => {
    requireBuild()
    const app = await launchApp({
      env: { WZK_BACKGROUND_EXPLAIN: '', WZK_PAGE_URL: '' },
      replay: '01:30 欢迎大家',
      config:mockConfig({
        levels:{F1:'hint',F2:'confirm',F3:'hint'}, keepExplain:{enabled:pause,intervalSec:10},
        commentReply:{enabled:true,level:'auto',minIntervalSec:10,maxPerSession:60},
        comments:{answers:[{id:'invoice',keywords:['开票'],answer:'自动答复样本'}]}
      })
    })
    try {
      const k = kit(app)
      const { deliver, snapshot, dispose } = await setupSync(app,identified)
      const identity = identified ? Object.values(simulatedIdentity) : [null,null,null]
      for (const name of ['front','peer'] as const) expect(await snapshot(name)).toMatchObject({ids:identity,products:false})
      await k.resume()
      await app.js('navigation',"document.querySelector('[data-nav=baiying]').click()")
      await app.js('page',`
        __mock.scrollListTo(294)
        const box=__mock.hostBox()
        box.value=${pause ? "'前台未发送草稿'" : "''"}
        box.focus()
        true
      `)
      const initial = await snapshot('front')
      expect(initial).toMatchObject({top:294,focus:true})
      // 将另一台的讲解与回复同步到可见页。人工已改讲 5 号，迟到的 4 号画面也会送达。
      await deliver('peer',{explaining:4})
      await deliver('peer',{explaining:5})
      await deliver('front',{explaining:5})
      await deliver('front',{explaining:4},250)
      await deliver('front',{explaining:5})
      await deliver('front',{explaining:5})
      await deliver('peer',{comment:['我的小店','人工答复甲']})
      await deliver('front',{comment:['我的小店','人工答复甲']},120)
      // 反向同步也只改变画面。两个页面不得收到任何输入来模拟平台回显。
      await deliver('front',{explaining:6,comment:['我的小店','人工答复乙']})
      await deliver('peer',{explaining:6,comment:['我的小店','人工答复乙']},180)
      await deliver('front',{redraw:true})
      await deliver('front',{redraw:true})
      for (const name of ['front','peer'] as const) {
        const page = await snapshot(name)
        expect(page).toMatchObject({active:6,clicks:0,replies:[],pops:[]})
        expect(page.messages.slice(-2)).toEqual(['人工答复甲','人工答复乙'])
      }
      const before = await snapshot('front')
      expect(before).toMatchObject({focus:true,draft:initial.draft,top:initial.top})
      await k.untilUptime(10)
      const observed = (await k.state()).currentExplain?.cartIndex ?? null
      const q = '这次可以开票吗'
      await deliver('peer',{comment:['模拟观众',q]})
      await deliver('front',{comment:['模拟观众',q]})
      await app.run('await h.wait(600)')
      const pending = (await k.state()).pending.filter(r=>r.kind==='replyComment')
      // 对照组只同步人工回复，不用暂停、切品或草稿阻止发评。
      const change = pause ? {explaining:7} : {}
      await deliver('peer',{...change,comment:['我的小店','人工已答开票问题']})
      await deliver('front',{...change,comment:['我的小店','人工已答开票问题']},100)
      if (pause) {
        await app.js('navigation',"document.querySelector('.stop').click()")
        await until('接管生效',async()=>(await k.state()).mode==='paused')
        await deliver('front',{explaining:6,redraw:true},200)
        await deliver('front',{explaining:7,redraw:true})
      }
      await app.run('await h.wait(4200)')
      if (pending[0]) await k.waitRecent('同步人工回复后的最终状态', r=>r.id===pending[0]?.id && r.status!=='executing')
      const recent = (await k.state()).recent.map(r=>[r.kind,r.status,r.detail])
      const inputs = await app.run('return h.inputs')
      const history=await app.js<string[]>('console', 'window.wzk.getCommentHistory().then(h=>h.rows.filter(r=>r.text==="这次可以开票吗").map(r=>r.status))')
      const final=await snapshot('front')
      console.log('SYNC',label,JSON.stringify({pause,observed,recent,pending:pending.map(r=>r.status),history,inputs,replies:final.replies,deliveries:await app.run('return h.deliveries.length'),active:final.active}))
      expect(await app.run('return h.deliveries.slice(0,6)')).toEqual([['peer',4],['peer',5],['front',5],['front',4],['front',5],['front',5]])
      expect(observed).toBe(6)
      expect(pending.map(r=>r.status)).toEqual(['countdown'])
      expect(inputs).toEqual([])
      expect(final).toMatchObject({active:pause ? 7 : 6,top:initial.top,draft:initial.draft,focus:true,clicks:0,replies:[],pops:[]})
      expect((await k.state()).pending).toHaveLength(0)
      expect(history).toHaveLength(1)
      expect(history).not.toContain('已发送')
      expect(await k.problems()).toEqual({blocked:[],mainErrors:[],uiErrors:[]})
      await dispose()
    } finally { await app.close() }
  })
}
