import { describe, expect, it } from 'vitest'
import type { ProductInfoStatus, SessionProductsView } from '@shared/productCatalog'
import type { Alert, CartReadStatus } from '@shared/types'
import {
  checkAlerts,
  checkAsr,
  checkElements,
  checkGrants,
  checkHotkey,
  checkLogin,
  checkMic,
  checkPageWindow,
  checkProducts,
  describeMissing,
  featuresToDisable,
  remindLevels,
  remindOtherConsole,
  runChecks
} from './checks'
import { fakeConfig, fakeInput, fakeSnapshot } from './testkit'

const alert = (code: Alert['code'], message: string): Alert => ({ id: code, code, message, at: 1 })
const LEVELS = { F1: 'confirm', F2: 'confirm', F3: 'hint' } as const

describe('1. 百应登录', () => {
  it('已登录且打开了中控台：通过', () => {
    expect(checkLogin({ snapshot: fakeSnapshot() }).status).toBe('pass')
  })
  it('登录失效：不通过，让运营重新扫码', () => {
    const item = checkLogin({ snapshot: fakeSnapshot({ page: 'login', loggedIn: false }) })
    expect(item).toMatchObject({ status: 'fail', summary: '百应登录已失效' })
    expect(item.advice).toContain('扫码重新登录')
  })
  it('loggedIn 为 false（页面上出现“登录已失效”）也算失效', () => {
    expect(checkLogin({ snapshot: fakeSnapshot({ loggedIn: false }) }).summary).toBe('百应登录已失效')
  })
  it('打开的是抖店后台：不通过，说清楚开错了页面', () => {
    expect(checkLogin({ snapshot: fakeSnapshot({ page: 'shopAdmin' }) })).toMatchObject({ status: 'fail', summary: '左边打开的是抖店后台，不是中控台' })
  })
  it('读不到页面：不通过，带上原因', () => {
    const item = checkLogin({ snapshotError: '页面没有回应' })
    expect(item.status).toBe('fail')
    expect(item.details[0]).toContain('页面没有回应')
  })
})

describe('2. 页面元素', () => {
  it('都找到了：通过', () => {
    expect(checkElements(fakeSnapshot(), LEVELS).status).toBe('pass')
  })
  it('找不到福袋列表：不通过，说出是“发福袋”要用的，并关闭福袋和券，其余照常', () => {
    const item = checkElements(fakeSnapshot({ missing: ['luckyBag'] }), LEVELS)
    expect(item.status).toBe('fail')
    expect(item.details).toContain('找不到福袋列表（发福袋要用）')
    expect(item.details.at(-1)).toBe('已关闭：福袋和券。其余功能照常')
  })
  it('找不到改价入口：只关秒杀改价', () => {
    expect(featuresToDisable(['cart.editPrice'], LEVELS)).toEqual({ F1: '找不到商品的改价入口' })
  })
  it('找不到购物车：讲解和改价都关', () => {
    expect(featuresToDisable(['cart'], LEVELS)).toEqual({ F1: '找不到购物车列表', F2: '找不到购物车列表' })
  })
  it('本来就关着的功能不算“自检关掉的”', () => {
    expect(featuresToDisable(['cart'], { ...LEVELS, F1: 'off' })).toEqual({ F2: '找不到购物车列表' })
  })
  it('只缺在线人数、评论：只提醒，不关功能', () => {
    const item = checkElements(fakeSnapshot({ missing: ['comments', 'onlineCount'] }), LEVELS)
    expect(item.status).toBe('warn')
    expect(featuresToDisable(['comments', 'onlineCount'], LEVELS)).toEqual({})
  })
  it('不认识的 key 按前缀找功能，再不认识就原样说', () => {
    expect(describeMissing('coupon.price')).toMatchObject({ features: ['F3'], name: '优惠券列表里的“price”' })
    expect(describeMissing('weird')).toMatchObject({ features: [], name: '“weird”' })
  })
  it('中控台没打开：没法检查', () => {
    expect(checkElements(fakeSnapshot({ page: 'login', loggedIn: false }), LEVELS).status).toBe('skip')
  })
})

describe('3. 排品对应', () => {
  it('一一对应：通过', () => {
    expect(checkProducts(fakeSnapshot(), fakeConfig())).toMatchObject({ status: 'pass', summary: '3 个商品和购物车一一对应' })
  })
  it('没有商品 ID 时按标题比，页面标题被截断也算对上', () => {
    const snap = fakeSnapshot({ cart: fakeSnapshot().cart.map((c) => ({ ...c, productId: undefined, title: c.title.replace(' ', '') })) })
    expect(checkProducts(snap, fakeConfig()).status).toBe('pass')
  })
  it('序号对应的商品不一样：列出哪个序号、配置里是什么、页面上是什么', () => {
    const snap = fakeSnapshot()
    snap.cart[1] = { cartIndex: 2, title: '冰丝防晒衣', explaining: false }
    const item = checkProducts(snap, fakeConfig())
    expect(item.status).toBe('fail')
    expect(item.rows).toEqual([{ label: '2 号', expected: '纯棉白T恤', actual: '冰丝防晒衣', problem: '标题对不上，可能不是同一个商品', severity: 'fail' }])
  })
  it('商品 ID 不一样：不通过', () => {
    const snap = fakeSnapshot()
    snap.cart[0] = { ...snap.cart[0]!, productId: '9999' }
    expect(checkProducts(snap, fakeConfig()).rows?.[0]).toMatchObject({ label: '1 号', problem: '商品 ID 对不上，不是同一个商品' })
  })
  it('配置里的序号购物车里没有：不通过', () => {
    const snap = fakeSnapshot({ cart: fakeSnapshot().cart.slice(0, 2) })
    expect(checkProducts(snap, fakeConfig()).rows).toEqual([expect.objectContaining({ label: '3 号', actual: '（没有这个序号）', severity: 'fail' })])
  })
  it('配置里两个商品同一个序号：不通过', () => {
    const config = fakeConfig()
    config.products[1] = { ...config.products[1]!, cartIndex: 1 }
    const item = checkProducts(fakeSnapshot(), config)
    expect(item.status).toBe('fail')
    expect(item.rows?.[0]).toMatchObject({ label: '1 号', problem: '配置里有 2 个商品都是 1 号' })
  })
  it('购物车多出来的商品：只提醒', () => {
    const snap = fakeSnapshot()
    snap.cart.push({ cartIndex: 4, title: '帆布包', explaining: false })
    const item = checkProducts(snap, fakeConfig())
    expect(item.status).toBe('warn')
    expect(item.rows?.[0]).toMatchObject({ label: '4 号', actual: '帆布包', severity: 'warn' })
  })
  it('没填手动商品表：不叫人导入，报产品信息挂上了几个，没挂上的只提醒', () => {
    const empty = fakeConfig({ products: [] })
    const view = (infos: ProductInfoStatus[], count = 5): SessionProductsView => ({
      rows: infos.map((info, i) => ({ cartIndex: i + 1, title: `商品${i + 1}`, info })),
      linked: infos.filter((i) => i === 'linked').length,
      catalog: { count }
    })
    expect(checkProducts(fakeSnapshot(), empty, view(['linked', 'linked']))).toEqual({ id: 'products', title: '排品对应', status: 'pass', summary: '按页面商品列表，产品信息挂上 2/2 个', details: [] })
    expect(checkProducts(fakeSnapshot(), empty, view(['linked', 'notFound', 'ambiguous', 'notFound']))).toMatchObject({
      status: 'info',
      summary: '按页面商品列表，产品信息挂上 1/4 个',
      details: ['产品信息表里没有：2、4 号', '对上不止一个，没挂：3 号'],
      advice: expect.stringContaining('不影响讲解')
    })
    expect(checkProducts(fakeSnapshot(), empty, view(['empty', 'empty'], 0))).toMatchObject({ status: 'info', summary: '按页面商品列表，读到 2 个；产品信息表还是空的' })
    expect(checkProducts(fakeSnapshot(), empty, view([]))).toMatchObject({ status: 'warn', summary: '页面上还没读到商品' })
    expect(checkProducts(fakeSnapshot(), empty)).toMatchObject({ status: 'pass', summary: '按页面商品列表，不用填商品表' })
    expect(checkProducts(fakeSnapshot({ cart: [] }), empty).status).toBe('warn')
  })
  it('没填手动商品表、页面商品没读全：不能报“都挂上了”，写明只读到几个', () => {
    const empty = fakeConfig({ products: [] })
    const view: SessionProductsView = { rows: [1, 2].map((cartIndex) => ({ cartIndex, title: `商品${cartIndex}`, info: 'linked' as const })), linked: 2, catalog: { count: 5 } }
    const partial = (live: boolean, cartTotalEstimate = 60) => ({ ...fakeSnapshot({ live }), cartPartial: true, cartTotalEstimate })
    expect(checkProducts(partial(false), empty, view)).toMatchObject({ status: 'info', summary: '按页面商品列表，只读到 2 个（一共约 60 个），产品信息挂上 2 个', advice: expect.stringContaining('开播后软件会接着读') })
    expect(checkProducts(partial(true), empty, view).advice).toContain('读全部商品')
    expect(checkProducts(partial(true), empty, { ...view, catalog: { count: 0 } }).summary).toBe('按页面商品列表，只读到 2 个（一共约 60 个）；产品信息表还是空的')
    // 滚一遍读全以后，页面一屏仍然只画几行
    expect(checkProducts(partial(true, 2), empty, view).status).toBe('pass')
    // 总数只是按高度估的：软件说读全了就算读全
    const read: CartReadStatus = { known: 2, total: 2, totalConfirmed: true, missing: 0, complete: true, state: 'idle', manual: false }
    expect(checkProducts(partial(true, 3), empty, view, read).status).toBe('pass')
    expect(runChecks(fakeInput({ config: empty, snapshot: partial(true, 2), sessionProducts: view, cartRead: { ...read, total: 9, complete: false } })).items.find((i) => i.id === 'products')?.summary).toContain('只读到 2 个（一共约 9 个）')
  })
  it('自检把本场商品交给这一项', () => {
    const report = runChecks(fakeInput({ config: fakeConfig({ products: [] }), sessionProducts: { rows: [{ cartIndex: 1, title: '小白鞋', info: 'linked' }], linked: 1, catalog: { count: 1 } } }))
    expect(report.items.find((i) => i.id === 'products')?.summary).toBe('按页面商品列表，产品信息挂上 1/1 个')
  })
  it('读不出购物车：没法核对', () => {
    expect(checkProducts(fakeSnapshot({ missing: ['cart'] }), fakeConfig()).status).toBe('skip')
  })
})

describe('4. 福袋和券', () => {
  it('脚本用到的都能找到、都可发放：通过', () => {
    expect(checkGrants(fakeSnapshot(), fakeConfig())).toMatchObject({ status: 'pass', summary: '脚本用到的 2 个福袋和券都能发' })
  })
  it('脚本里没用到：通过', () => {
    expect(checkGrants(fakeSnapshot(), fakeConfig({ timeline: [] })).status).toBe('pass')
  })
  it('名称中间多了空格也算找到（和执行器一样按去掉空白比）', () => {
    const snap = fakeSnapshot({ grants: [{ kind: 'luckyBag', name: '整点 福袋', available: true }, { kind: 'coupon', name: '满99减10', available: true }] })
    expect(checkGrants(snap, fakeConfig()).status).toBe('pass')
  })
  it('中控台里找不到：不通过，说出是哪条脚本用的', () => {
    const item = checkGrants(fakeSnapshot({ grants: [{ kind: 'coupon', name: '满99减10', available: true }] }), fakeConfig())
    expect(item.status).toBe('fail')
    expect(item.rows?.[0]).toMatchObject({ label: '福袋：整点福袋', expected: '脚本“整点发福袋”', actual: '（没找到）' })
  })
  it('同名的是券不是福袋：也算找不到', () => {
    const snap = fakeSnapshot({ grants: [{ kind: 'coupon', name: '整点福袋', available: true }, { kind: 'coupon', name: '满99减10', available: true }] })
    expect(checkGrants(snap, fakeConfig()).status).toBe('fail')
  })
  it('找到了但不可发放：只提醒', () => {
    const snap = fakeSnapshot({ grants: [{ kind: 'luckyBag', name: '整点福袋', available: false }, { kind: 'coupon', name: '满99减10', available: true }] })
    expect(checkGrants(snap, fakeConfig())).toMatchObject({ status: 'warn', rows: [expect.objectContaining({ actual: '不可发放' })] })
  })
  it('停用的脚本不检查', () => {
    const config = fakeConfig()
    config.timeline = config.timeline.map((r) => ({ ...r, enabled: false }))
    expect(checkGrants(fakeSnapshot({ grants: [] }), config).status).toBe('pass')
  })
  it('脚本没填名称：不通过', () => {
    const config = fakeConfig()
    config.timeline[1] = { ...config.timeline[1]!, action: { kind: 'grantCoupon', targetName: ' ' } }
    expect(checkGrants(fakeSnapshot(), config).rows?.[0]?.problem).toBe('脚本里没填名称，到点时没法发')
  })
  it('福袋和券的列表都读不出来：没法核对', () => {
    expect(checkGrants(fakeSnapshot({ missing: ['coupon', 'luckyBag'] }), fakeConfig()).status).toBe('skip')
  })
})

describe('5. 麦克风和语音识别', () => {
  it('有信号：通过', () => {
    expect(checkMic({ ok: true, level: 0.4, speaking: true }, { configured: true }, 'confirm')).toMatchObject({ status: 'pass', details: ['音量 40%'] })
  })
  it('没信号：不通过，告诉运营去检查设备', () => {
    const item = checkMic({ ok: false, level: 0, speaking: false }, { configured: true }, 'confirm')
    expect(item).toMatchObject({ status: 'fail', summary: '麦克风没有信号' })
    expect(item.advice).toContain('Windows 设置')
  })
  it('讲解关掉时没信号：只提醒', () => {
    expect(checkMic({ ok: false, level: 0, speaking: false }, { configured: true }, 'off').status).toBe('warn')
  })
  it('语音识别没配置：麦克风这项不重复报', () => {
    expect(checkMic({ ok: false, level: 0, speaking: false }, { configured: false }, 'confirm').status).toBe('skip')
  })
  it('语音识别配置好了：通过', () => {
    expect(checkAsr({ configured: true }, [], 'confirm').status).toBe('pass')
  })
  it('没有密钥：不通过，带上原因', () => {
    expect(checkAsr({ configured: false, detail: '没有配置语音识别密钥' }, [], 'confirm')).toMatchObject({ status: 'fail', details: ['没有配置语音识别密钥'] })
  })
  it('有识别出错的告警：不通过', () => {
    expect(checkAsr({ configured: true }, [alert('asrError', '语音识别断线')], 'confirm')).toMatchObject({ status: 'fail', details: ['语音识别断线'] })
  })
})

describe('6. 快捷键和告警', () => {
  it('快捷键注册了：通过', () => {
    expect(checkHotkey({ key: 'F12', registered: true }).status).toBe('pass')
  })
  it('快捷键没注册：不通过，让运营先用控制台按钮', () => {
    const item = checkHotkey({ key: 'F12', registered: false })
    expect(item).toMatchObject({ status: 'fail', summary: 'F12 没有注册成功' })
    expect(item.advice).toContain('一键接管')
  })
  it('没有告警：通过', () => {
    expect(checkAlerts([], { key: 'F12', registered: true }).status).toBe('pass')
  })
  it('改价未恢复、上次异常退出：不通过，列出告警并给处理办法', () => {
    const item = checkAlerts([alert('flashNotRestored', '3 号还是秒杀价'), alert('crashRecovery', '上次异常退出')], { key: 'F12', registered: true })
    expect(item).toMatchObject({ status: 'fail', details: ['3 号还是秒杀价', '上次异常退出'] })
    expect(item.advice).toContain('改回原价')
  })
  it('其他检查项已经说过的告警（登录、元素、语音）和快捷键被占用的告警不重复列', () => {
    const alerts = [alert('loginExpired', 'x'), alert('elementMissing', 'y'), alert('asrError', 'z'), alert('other', '一键接管快捷键 F12 被其他程序占用')]
    expect(checkAlerts(alerts, { key: 'F12', registered: false }).status).toBe('pass')
  })
  it('一般的“其他”告警：只提醒', () => {
    expect(checkAlerts([alert('other', '页面规则有 1 处写错了')], { key: 'F12', registered: true }).status).toBe('warn')
  })
})

describe('7. 提醒项', () => {
  it('提醒关掉别处的中控台：只是提醒，不拦开播', () => {
    expect(remindOtherConsole().status).toBe('info')
  })
  it('列出各功能档位，自检关掉的写明原因，自动档说明按确认执行', () => {
    const item = remindLevels({ F1: 'auto', F2: 'confirm', F3: 'hint' }, { F3: '找不到福袋列表' }, 'paused')
    expect(item.status).toBe('info')
    expect(item.summary).toBe('秒杀改价自动，讲解确认，福袋和券关闭')
    expect(item.details).toEqual([
      '秒杀改价：自动（倒数后自己执行，倒数时可以取消）',
      '讲解：确认',
      '福袋和券：关闭（自检关掉的，原来是提示；找不到福袋列表）',
      '自动操作现在是“已暂停”，开播后在控制台点“恢复”才会开始'
    ])
  })
})

describe('汇总', () => {
  it('全部正常：ok，只有通过和提醒', () => {
    const report = runChecks(fakeInput())
    expect(report.ok).toBe(true)
    expect(report.counts).toEqual({ pass: 8, fail: 0, warn: 0, info: 2, skip: 0 })
    expect(report.items.map((i) => i.id)).toEqual(['login', 'elements', 'products', 'grants', 'mic', 'asr', 'hotkey', 'alerts', 'otherConsole', 'levels'])
    expect(report.levels).toEqual(report.configLevels)
  })
  it('元素找不到：关掉对应功能，档位里体现出来，麦克风降级按讲解关闭算', () => {
    const report = runChecks(fakeInput({ snapshot: fakeSnapshot({ missing: ['cart'] }), engine: { ...fakeInput().engine, mic: { ok: false, level: 0, speaking: false } } }))
    expect(report.ok).toBe(false)
    expect(report.disabled).toEqual({ F1: '找不到购物车列表', F2: '找不到购物车列表' })
    expect(report.levels).toEqual({ F1: 'off', F2: 'off', F3: 'hint' })
    expect(report.items.find((i) => i.id === 'mic')?.status).toBe('warn')
  })
  it('登录失效：不关功能（页面没打开时不判断元素），页面相关的项都标“没法检查”', () => {
    const report = runChecks(fakeInput({ snapshot: fakeSnapshot({ page: 'login', loggedIn: false, missing: ['cart'] }) }))
    expect(report.disabled).toEqual({})
    expect(report.items.filter((i) => i.status === 'skip').map((i) => i.id)).toEqual(['elements', 'products', 'grants'])
  })
})

describe('误报：规则里还没写福袋和券的列表（真实页面的草稿规则）', () => {
  const draftKeys = ['login', 'cart']
  it('以前会说“中控台里没有叫这个名字的福袋”；现在说规则还没有、没法核对，不算不通过', () => {
    const snap = fakeSnapshot({ grants: [] })
    expect(checkGrants(snap, fakeConfig()).status).toBe('fail')
    const item = checkGrants(snap, fakeConfig(), draftKeys)
    expect(item).toMatchObject({ status: 'skip', summary: '页面规则里还没有福袋和券，没法核对' })
    expect(item.rows?.[0]).toMatchObject({ label: '福袋：整点福袋', actual: '（还没有规则）', severity: 'warn' })
    expect(item.advice).toContain('手动发')
  })
  it('只有福袋没规则：福袋这行没法核对，券照常核对', () => {
    const item = checkGrants(fakeSnapshot(), fakeConfig(), ['cart', 'coupon'])
    expect(item.status).toBe('warn')
    expect(item.rows).toHaveLength(1)
    expect(item.rows?.[0]?.label).toBe('福袋：整点福袋')
  })
  it('规则都有、页面上真没有：照样不通过', () => {
    expect(checkGrants(fakeSnapshot({ grants: [] }), fakeConfig(), ['cart', 'luckyBag', 'coupon']).status).toBe('fail')
  })
  it('汇总里也用上规则：真实草稿规则下整份自检不因福袋和券不通过', () => {
    const report = runChecks(fakeInput({ snapshot: fakeSnapshot({ grants: [] }), ruleKeys: draftKeys }))
    expect(report.ok).toBe(true)
  })
})

describe('百应页面放进独立窗口 / 收到后台', () => {
  it('嵌在主窗口：通过，文字还是“左边”', () => {
    expect(checkPageWindow({ separate: false, summoned: true }).status).toBe('pass')
    expect(checkLogin({ snapshot: fakeSnapshot({ page: 'login', loggedIn: false }) }).advice).toContain('在左边扫码重新登录')
  })
  it('主窗口切页后百应停止刷新也应自检失败', () => {
    const item = checkPageWindow({ separate: false, summoned: false, rendering: 'stalled' })
    expect(item.status).toBe('fail')
    expect(item.advice).toContain('顶部点“百应”')
  })
  it('收在后台、页面在刷新：通过，读页面照常', () => {
    expect(checkPageWindow({ separate: true, summoned: false, rendering: 'ok' })).toMatchObject({ status: 'pass', summary: '收在后台，页面在正常刷新' })
    const report = runChecks(fakeInput({ pageWindow: { separate: true, summoned: false, rendering: 'ok' } }))
    expect(report.ok).toBe(true)
    expect(report.items.map((i) => i.id).slice(0, 3)).toEqual(['login', 'pageWindow', 'elements'])
  })
  it('页面停止刷新：不通过，让运营调出来看', () => {
    const item = checkPageWindow({ separate: true, summoned: false, rendering: 'stalled' })
    expect(item).toMatchObject({ status: 'fail', summary: '百应页面停止刷新了' })
    expect(item.advice).toContain('查看百应页面')
  })
  it('收在后台、还没量到刷新状态：只提醒', () => {
    expect(checkPageWindow({ separate: true, summoned: false, rendering: 'unknown' }).status).toBe('info')
    expect(checkPageWindow({ separate: true, summoned: false }).status).toBe('info')
  })
  it('页面在后台时登录失效：先让运营把页面调出来再扫码', () => {
    const item = checkLogin({ snapshot: fakeSnapshot({ page: 'login', loggedIn: false }), pageWindow: { separate: true, summoned: false } })
    expect(item.advice).toBe('先在控制台点“查看百应页面”把页面调出来，再在百应页面窗口里扫码重新登录，登录后点“重新检查”')
  })
  it('页面在后台时读不到页面：文字说“百应页面”，不说“左边”', () => {
    const item = checkLogin({ snapshotError: '超时', pageWindow: { separate: true, summoned: false } })
    expect(item.summary).toBe('读不到百应页面')
    expect(item.advice).not.toContain('左边')
  })
  it('pageStalled 告警：开播前必须处理，并给处理办法', () => {
    const item = checkAlerts([alert('pageStalled', '收在后台的百应页面停止刷新了，已自动调出')], { key: 'F12', registered: true })
    expect(item.status).toBe('fail')
    expect(item.advice).toContain('再收到后台')
  })
  it('页面现在还停着：pageStalled 告警归“百应页面窗口”那一项，不重复列', () => {
    const alerts = [alert('pageStalled', '停止刷新了')]
    expect(checkAlerts(alerts, { key: 'F12', registered: true }, { separate: true, summoned: true, rendering: 'stalled' }).status).toBe('pass')
    // 页面已经恢复刷新、告警还挂着：照样要处理
    expect(checkAlerts(alerts, { key: 'F12', registered: true }, { separate: true, summoned: true, rendering: 'ok' }).status).toBe('fail')
  })
})

describe('语音识别：没开播不连服务（CLAUDE.md 第 16 条）', () => {
  it('没做连接测试：只看配置，写明没测连接', () => {
    expect(checkAsr({ configured: true }, [], 'confirm')).toMatchObject({ status: 'pass', summary: '已配置' })
  })
  it('连接测试通过：通过', () => {
    expect(checkAsr({ configured: true }, [], 'confirm', { ok: true, detail: '已连上并断开' })).toMatchObject({ status: 'pass', summary: '已配置，连接测试通过', details: ['已连上并断开'] })
  })
  it('连接测试没通过：不通过，带上原因；讲解关掉时只提醒', () => {
    expect(checkAsr({ configured: true }, [], 'confirm', { ok: false, detail: '密钥无效' })).toMatchObject({ status: 'fail', summary: '语音识别连不上', details: ['密钥无效'] })
    expect(checkAsr({ configured: true }, [], 'off', { ok: false }).status).toBe('warn')
  })
})
