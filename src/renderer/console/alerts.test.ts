import { describe, expect, it, vi } from 'vitest'
import { appModeBanner } from './readOnly'
import { dismissAlert, showDismissAll, summarizeDismissAll } from './alerts'
import { afterExplainNow, explainButton, REPOP_LABEL, REPOP_TITLE } from './operator'
import { keepResumeEntry } from './keepExplain'
import { createDemo } from './demo'
import { createLiveActions } from './source'

const T = 1_765_000_000_000

describe('关掉告警', () => {
  it('调 dismissAlert，传的是告警 id', async () => {
    const api = { dismissAlert: vi.fn().mockResolvedValue({ ok: true }) }
    await expect(dismissAlert(api, 'alert-7')).resolves.toEqual({ ok: true })
    expect(api.dismissAlert).toHaveBeenCalledWith('alert-7')
  })

  it('引擎还没实现时回 ok:false 和一句话：原样显示', async () => {
    const api = { dismissAlert: vi.fn().mockResolvedValue({ ok: false, message: '引擎还不支持关掉告警' }) }
    await expect(dismissAlert(api, 'a')).resolves.toEqual({ ok: false, message: '引擎还不支持关掉告警' })
  })

  it('没有接口、抛错、没给说明：都给一句话，不报错', async () => {
    await expect(dismissAlert(undefined, 'a')).resolves.toEqual({ ok: false, message: '这个版本还不能关掉告警' })
    await expect(dismissAlert({ dismissAlert: vi.fn().mockRejectedValue(new Error('断开了')) }, 'a')).resolves.toEqual({ ok: false, message: '没能关掉这条告警：断开了' })
    await expect(dismissAlert({ dismissAlert: vi.fn().mockResolvedValue({ ok: false }) }, 'a')).resolves.toEqual({ ok: false, message: '没能关掉这条告警' })
  })

  it('正式运行的动作也走这一套', async () => {
    const api = { dismissAlert: vi.fn().mockResolvedValue({ ok: true }) }
    await expect(createLiveActions(() => api as never).dismissAlert('x')).resolves.toEqual({ ok: true })
    await expect(createLiveActions(() => ({}) as never).dismissAlert('x')).resolves.toMatchObject({ ok: false })
  })

  it('3 条以上才出现“全部关掉”', () => {
    expect(showDismissAll(2)).toBe(false)
    expect(showDismissAll(3)).toBe(true)
  })

  it('“全部关掉”的结果：全成功不提示；同样的失败原因只说一次', () => {
    expect(summarizeDismissAll([{ ok: true }, { ok: true }])).toBeNull()
    expect(summarizeDismissAll([{ ok: false, message: '引擎还不支持' }, { ok: false, message: '引擎还不支持' }])).toBe('一条都没关掉：引擎还不支持')
    expect(summarizeDismissAll([{ ok: true }, { ok: false, message: 'x' }, { ok: false, message: 'y' }])).toBe('有 2 条没关掉：x；y')
  })

  it('只读提示条不是告警：和告警无关，一直在', () => {
    expect(appModeBanner({ pageActionsActive: false, needsRestart: false })?.kind).toBe('readOnly')
  })

  it('演示：关掉后不再显示；关两次说明已经没有了', async () => {
    const demo = createDemo(T)
    const act = demo.actions(() => T)
    const id = demo.getState().alerts[0]!.id
    await expect(act.dismissAlert(id)).resolves.toEqual({ ok: true })
    expect(demo.getState().alerts.some((a) => a.id === id)).toBe(false)
    await expect(act.dismissAlert(id)).resolves.toMatchObject({ ok: false })
  })
})

describe('操作台：正在讲解的那一行“再弹一次”', () => {
  const base = { cartIndex: 3, paused: false, readOnly: false, inflight: null }

  it('正在讲解的行写“再弹一次”，并说明会接上持续讲解；其他行不变', () => {
    expect(explainButton({ ...base, explaining: true })).toEqual({ label: REPOP_LABEL, disabled: false, title: REPOP_TITLE })
    expect(REPOP_TITLE).toBe('再弹一次讲解卡，并接上持续讲解')
    expect(explainButton({ ...base, explaining: false })).toEqual({ label: '讲解', disabled: false })
  })

  it('暂停、只读、正在点时照旧置灰', () => {
    expect(explainButton({ ...base, explaining: true, paused: true }).label).toBe('已暂停')
    expect(explainButton({ ...base, explaining: true, readOnly: true }).label).toBe('只读模式')
    expect(explainButton({ ...base, explaining: true, inflight: { cartIndex: 3, startedAt: T } }).label).toBe('正在点…')
    expect(explainButton({ ...base, explaining: true, inflight: { cartIndex: 8, startedAt: T } })).toMatchObject({ label: REPOP_LABEL, disabled: true })
  })

  it('explainNow 返回以后：再弹一次成功就结束，显示返回的说明（灰字）', () => {
    expect(afterExplainNow({ cartIndex: 3, startedAt: T, repop: true }, { ok: true, message: '已再弹一次讲解卡，持续讲解接上了' })).toEqual({
      keepWaiting: false,
      msg: { cartIndex: 3, text: '已再弹一次讲解卡，持续讲解接上了', tone: 'info' }
    })
    // 没有说明：这一行还没核对上，软件在页面上找，没弹也没接上，接着等结果
    expect(afterExplainNow({ cartIndex: 3, startedAt: T, repop: true }, { ok: true })).toEqual({ keepWaiting: true, msg: null })
  })

  it('失败：结束，红字显示 message', () => {
    expect(afterExplainNow({ cartIndex: 3, startedAt: T, repop: true }, { ok: false, message: '已经在讲解中' })).toEqual({ keepWaiting: false, msg: { cartIndex: 3, text: '已经在讲解中', tone: 'error' } })
  })

  it('普通讲解成功：继续从最近操作等结果；有说明先显示', () => {
    expect(afterExplainNow({ cartIndex: 5, startedAt: T }, { ok: true })).toEqual({ keepWaiting: true, msg: null })
    expect(afterExplainNow({ cartIndex: 5, startedAt: T }, { ok: true, message: '已点讲解，等页面确认' }).msg).toEqual({ cartIndex: 5, text: '已点讲解，等页面确认', tone: 'info' })
  })

  it('演示：讲解中的再点会续弹一次并接上持续讲解', async () => {
    const demo = createDemo(T)
    const act = demo.actions(() => T + 1000)
    act.stopKeepExplain()
    expect(demo.getState().keepExplain).toBeUndefined()
    await expect(act.explainNow(3)).resolves.toEqual({ ok: true, message: '已再弹一次讲解卡，持续讲解接上了' })
    expect(demo.getState().keepExplain).toMatchObject({ cartIndex: 3, count: 1, lastPopAt: T + 1000 })
    expect(demo.getState().recent[0]).toMatchObject({ kind: 'explainPop', cartIndex: 3, status: 'succeeded' })
  })
})

describe('“接上持续讲解”入口', () => {
  const base = { keepExplain: undefined, explainingIndex: 3, explainingTitle: '小白鞋', keepEnabled: true, paused: false, readOnly: false }

  it('有商品在讲解、没在持续讲解：显示', () => {
    expect(keepResumeEntry(base)).toEqual({ cartIndex: 3, text: '现在讲解 3 号 小白鞋，没在持续讲解', label: '接上持续讲解', disabledReason: undefined })
  })

  it('正在续弹、没有商品在讲解、配置里关了持续讲解：不显示', () => {
    expect(keepResumeEntry({ ...base, keepExplain: { cartIndex: 3, since: T, count: 1 } })).toBeNull()
    expect(keepResumeEntry({ ...base, explainingIndex: undefined })).toBeNull()
    expect(keepResumeEntry({ ...base, keepEnabled: false })).toBeNull()
  })

  it('恢复后在等着自己接上：写明在等什么；不知道在讲几号时没有序号（也就没有“现在接上”）；接上了、配置里关了就没有', () => {
    const away = { ...base, keepWaiting: { reason: 'rowAway' as const, cartIndex: 3 } }
    expect(keepResumeEntry(away)).toEqual({ cartIndex: 3, text: '等着续弹 3 号', waitingFor: '这一行读不到，读到就接', label: '现在接上' })
    const unread = keepResumeEntry({ ...base, explainingIndex: undefined, keepWaiting: { reason: 'unread' } })
    expect(unread).toMatchObject({ text: '等着续弹', waitingFor: '还没读到谁在讲解，读到就自动接' })
    expect(unread).not.toHaveProperty('cartIndex')
    expect(keepResumeEntry({ ...away, keepExplain: { cartIndex: 3, since: T, count: 0 } })).toBeNull()
    expect(keepResumeEntry({ ...away, keepEnabled: false })).toBeNull()
  })

  it('配置取不到时照样显示（由引擎决定能不能接）', () => {
    expect(keepResumeEntry({ ...base, keepEnabled: undefined })).not.toBeNull()
  })

  it('暂停、只读：显示但不能点，写明原因', () => {
    expect(keepResumeEntry({ ...base, paused: true })?.disabledReason).toBe('已暂停，先点“恢复”')
    expect(keepResumeEntry({ ...base, readOnly: true })?.disabledReason).toBe('只读模式，不能在页面上操作')
  })
})
