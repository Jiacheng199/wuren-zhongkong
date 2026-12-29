/**
 * 开播自检的检查逻辑：纯函数，不依赖 electron。
 * 输入页面快照、本场配置、引擎状态、语音识别和快捷键的情况，输出逐项结果。
 * 需求文档 F0 的验收标准：登录失效、元素找不到（关掉对应功能，其余照常）、排品对不上、
 * 福袋和券找不到、麦克风没信号、快捷键没注册、有没处理的告警；另外两条提醒不拦开播。
 */
import type { PageSnapshot } from '@shared/adapter'
import type { SessionProductsView } from '@shared/productCatalog'
import type { Alert, AlertCode, CartReadStatus, EngineState, PageWindowState, SessionConfig } from '@shared/types'
import type { PageSnapshotEx } from '../../preload/page/protocol'
import { titlesMatch } from '../executor/flash'
import { DEFAULT_MIC_ALERT_KEY } from '../voice/devices'
import type { AsrStatus, AsrTestResult, CheckItem, CheckRow, CheckStatus, FeatureLevels, HotkeyStatus, LevelValue, LeveledFeature, SelfCheckReport } from './types'

export interface SelfCheckInput {
  now: number
  /** 读不到页面时为 undefined，原因写在 snapshotError */
  snapshot?: PageSnapshot
  snapshotError?: string
  config: SessionConfig
  engine: EngineState
  asr: AsrStatus
  hotkey: HotkeyStatus
  /**
   * 现在下发给页面的规则里有哪些 key（PageRules.rules 的 key）。
   * 规则里根本没写的列表（例如真实页面的草稿规则还没有福袋、券），不会出现在 missing 里，
   * 页面上读出来是空的；有了这个才分得清“规则还没写”和“页面上真没有”。不传 = 不知道，按规则都写了算
   */
  ruleKeys?: readonly string[]
  /** 百应页面在哪（独立窗口 / 收在后台 / 还在不在刷新）。不传 = 嵌在主窗口左边，不出“百应页面窗口”这一项 */
  pageWindow?: PageWindowState
  /** 运营点“开播自检”时做的一次语音识别连接测试（测完就断开）。不传 = 没测，只看配置 */
  asrTest?: AsrTestResult
  /** 本场商品挂上了哪些产品信息。手动商品表空着时用；不传 = 不知道，只说按页面来 */
  sessionProducts?: SessionProductsView
  /** 页面商品列表读全了没有。不传 = 按快照里估的总数猜 */
  cartRead?: CartReadStatus
}

export const FEATURE_NAMES: Record<LeveledFeature, string> = { F1: '秒杀改价', F2: '讲解', F3: '福袋和券' }
export const LEVEL_NAMES: Record<LevelValue, string> = { hint: '提示', confirm: '确认', auto: '自动', off: '关闭' }
const FEATURES: LeveledFeature[] = ['F1', 'F2', 'F3']

export interface MissingInfo {
  /** 找不到的是什么 */
  name: string
  /** 缺了它，哪些功能做不了（会被关掉） */
  features: LeveledFeature[]
  /** 给人看：哪个功能要用它 */
  usedBy: string
}

/** missing 里的 key（见 src/preload/page/rules.ts 的 RULE_KEYS）→ 是什么、哪个功能要用 */
const MISSING_INFO: Record<string, MissingInfo> = {
  rules: { name: '页面规则', features: ['F1', 'F2', 'F3'], usedBy: '所有页面操作' },
  cart: { name: '购物车列表', features: ['F1', 'F2'], usedBy: '讲解、秒杀改价' },
  'cart.index': { name: '购物车里的商品序号', features: ['F1', 'F2'], usedBy: '讲解、秒杀改价（按序号找商品）' },
  'cart.editPrice': { name: '商品的改价入口', features: ['F1'], usedBy: '秒杀改价' },
  priceForm: { name: '改价窗口', features: ['F1'], usedBy: '秒杀改价' },
  luckyBag: { name: '福袋列表', features: ['F3'], usedBy: '发福袋' },
  'luckyBag.name': { name: '福袋名称', features: ['F3'], usedBy: '发福袋' },
  coupon: { name: '优惠券列表', features: ['F3'], usedBy: '发券' },
  'coupon.name': { name: '优惠券名称', features: ['F3'], usedBy: '发券' },
  onlineCount: { name: '在线人数', features: [], usedBy: '按在线人数触发的脚本' },
  liveElapsed: { name: '已开播时长', features: [], usedBy: '按开播分钟触发的脚本' },
  comments: { name: '评论列表', features: [], usedBy: '评论助手' }
}

/** 说出“缺的是哪个功能要用的元素”。不认识的 key 按前缀找，再找不到就原样说 */
export function describeMissing(key: string): MissingInfo {
  const known = MISSING_INFO[key]
  if (known) return known
  const prefix = MISSING_INFO[key.split('.')[0] ?? '']
  if (prefix) return { ...prefix, name: `${prefix.name}里的“${key.split('.').slice(1).join('.')}”` }
  return { name: `“${key}”`, features: [], usedBy: '暂不影响自动操作' }
}

/** 自检要关掉的功能 → 原因。配置里本来就是“关闭”的不算 */
export function featuresToDisable(missing: readonly string[], levels: FeatureLevels): Partial<Record<LeveledFeature, string>> {
  const reasons: Partial<Record<LeveledFeature, string[]>> = {}
  for (const key of missing) {
    const info = describeMissing(key)
    for (const f of info.features) {
      if (levels[f] === 'off') continue
      ;(reasons[f] ??= []).push(info.name)
    }
  }
  const out: Partial<Record<LeveledFeature, string>> = {}
  for (const f of FEATURES) {
    const names = reasons[f]
    if (names) out[f] = `找不到${[...new Set(names)].join('、')}`
  }
  return out
}

/** 把自检关掉的功能叠到配置的档位上 */
export function applyDisabled(levels: FeatureLevels, disabled: Partial<Record<LeveledFeature, string>>): FeatureLevels {
  return { F1: disabled.F1 ? 'off' : levels.F1, F2: disabled.F2 ? 'off' : levels.F2, F3: disabled.F3 ? 'off' : levels.F3 }
}

const squash = (s: string | undefined): string => (s ?? '').replace(/\s+/g, '')

/** 页面在哪：嵌在主窗口时是“左边的页面”，放进独立窗口后是“百应页面” */
export function pageWhere(pw: PageWindowState | undefined): { page: string; at: string; open: string; summonFirst: string } {
  if (!pw?.separate) return { page: '左边的页面', at: '左边', open: '在左边', summonFirst: '' }
  return { page: '百应页面', at: '百应页面窗口里', open: '在百应页面窗口里', summonFirst: pw.summoned ? '' : '先在控制台点“查看百应页面”把页面调出来，再' }
}
const onConsole = (snap: PageSnapshot | undefined): snap is PageSnapshot => !!snap && snap.page === 'liveConsole' && snap.loggedIn

function rowsStatus(rows: CheckRow[]): CheckStatus {
  if (rows.some((r) => r.severity === 'fail')) return 'fail'
  return rows.length ? 'warn' : 'pass'
}

// ───────────────────────── 1. 登录 ─────────────────────────

export function checkLogin(input: Pick<SelfCheckInput, 'snapshot' | 'snapshotError' | 'pageWindow'>): CheckItem {
  const base = { id: 'login', title: '百应登录' } as const
  const snap = input.snapshot
  const w = pageWhere(input.pageWindow)
  if (!snap) {
    return {
      ...base,
      status: 'fail',
      summary: `读不到${w.page}`,
      details: [input.snapshotError ? `原因：${input.snapshotError}` : '页面没有回应'],
      advice: `${w.summonFirst}等${w.page}加载完再点“重新检查”；还不行就刷新${w.page}`
    }
  }
  if (snap.page === 'login' || !snap.loggedIn) {
    return { ...base, status: 'fail', summary: '百应登录已失效', details: [`页面地址：${snap.url}`], advice: `${w.summonFirst}${w.open}扫码重新登录，登录后点“重新检查”` }
  }
  if (snap.page !== 'liveConsole') {
    return {
      ...base,
      status: 'fail',
      summary: snap.page === 'shopAdmin' ? `${w.at}打开的是抖店后台，不是中控台` : `${w.at}打开的不是直播中控台`,
      details: [`页面地址：${snap.url}`],
      advice: `${w.summonFirst}${w.open}打开巨量百应的直播中控台页面，再点“重新检查”`
    }
  }
  return { ...base, status: 'pass', summary: '已登录，中控台已打开', details: [] }
}

// ───────────────────────── 1b. 百应页面刷新 ─────────────────────────

export function checkPageWindow(pw: PageWindowState): CheckItem {
  const base = { id: 'pageWindow', title: '百应页面窗口' } as const
  if (pw.rendering === 'stalled') {
    return {
      ...base,
      status: 'fail',
      summary: '百应页面停止刷新了',
      details: ['页面不刷新时，软件读到的可能是旧内容，也滚不动列表、点不准'],
      advice: pw.separate
        ? '在控制台点“查看百应页面”把页面调出来，确认内容在动以后再收到后台，然后点“重新检查”。反复出现就让页面一直显示着'
        : '在顶部点“百应”，再点标签栏的“直播中控台”，确认页面恢复刷新后回到“直播控制”，再点“重新检查”。'
    }
  }
  if (!pw.separate) return { ...base, status: 'pass', summary: '嵌在主窗口里', details: [] }
  if (pw.summoned) return { ...base, status: 'pass', summary: '在独立窗口里，正在显示', details: [] }
  if (pw.rendering === 'ok') return { ...base, status: 'pass', summary: '收在后台，页面在正常刷新', details: ['收在后台时软件照常读页面和点击'] }
  return {
    ...base,
    status: 'info',
    summary: '收在后台，还没确认页面在刷新',
    details: ['软件还没量到页面的刷新状态'],
    advice: '开播前可以在控制台点“查看百应页面”看一眼页面是否正常，再收到后台'
  }
}

// ───────────────────────── 2. 页面元素 ─────────────────────────

export function checkElements(snapshot: PageSnapshot | undefined, configLevels: FeatureLevels, pageWindow?: PageWindowState): CheckItem {
  const base = { id: 'elements', title: '页面元素' } as const
  if (!onConsole(snapshot)) return { ...base, status: 'skip', summary: '中控台没打开，没法检查', details: [], advice: '先处理“百应登录”这一项' }
  const missing = [...new Set(snapshot.missing)]
  if (!missing.length) return { ...base, status: 'pass', summary: '需要的按钮和列表都找到了', details: [] }

  const disabled = featuresToDisable(missing, configLevels)
  const details = missing.map((key) => {
    const info = describeMissing(key)
    return `找不到${info.name}（${info.usedBy}要用）`
  })
  const offs = FEATURES.filter((f) => disabled[f]).map((f) => FEATURE_NAMES[f])
  if (offs.length) details.push(`已关闭：${offs.join('、')}。其余功能照常`)
  const affects = missing.some((k) => describeMissing(k).features.length > 0)
  return {
    ...base,
    // 缺的元素影响自动操作：不通过（已经关掉对应功能）；只影响提醒类的（在线人数、评论）：只提醒
    status: affects ? 'fail' : 'warn',
    summary: `有 ${missing.length} 个元素找不到${offs.length ? `，已关闭${offs.join('、')}` : ''}`,
    details,
    advice: `可能是平台改版了，或者页面没加载完。先刷新${pageWhere(pageWindow).page}再点“重新检查”；还找不到就把这一项截图发给技术同事。关掉的功能请在中控台手动操作`
  }
}

// ───────────────────────── 3. 排品 ─────────────────────────

/** 手动商品表空着：讲解按页面上的商品来，这里只看产品信息挂上了几个。没挂上不影响讲解，所以只提醒 */
function checkPageProducts(snapshot: PageSnapshotEx, view: SessionProductsView | undefined, read: CartReadStatus | undefined): CheckItem {
  const base: Pick<CheckItem, 'id' | 'title' | 'details'> = { id: 'products', title: '排品对应', details: [] }
  const total = view?.rows.length ?? snapshot.cart.length
  if (!total) return { ...base, status: 'warn', summary: '页面上还没读到商品', advice: '先在百应中控台把商品加进购物车；已经加了的，到操作台点“读全部商品”' }
  if (!view) return { ...base, status: 'pass', summary: '按页面商品列表，不用填商品表' }
  // 真实百应一屏只画几行：没读全时光写“挂上 6/6 个”，会让人以为都好了
  const all = read?.total ?? snapshot.cartTotalEstimate
  const partial = read ? !read.complete : snapshot.cartPartial === true && (all ?? 0) > total
  const count = partial ? `只读到 ${total} 个${all ? `（一共约 ${all} 个）` : ''}` : `读到 ${total} 个`
  const more = partial ? [`${snapshot.live ? '到操作台点“读全部商品”，读全了' : '开播后软件会接着读，读全了'}再点“重新检查”`] : []
  if (!view.catalog.count) return { ...base, status: 'info', summary: `按页面商品列表，${count}；产品信息表还是空的`, advice: ['不影响讲解。模型回复评论时只能靠知识库和标准答案', ...more].join('。') }
  const group = (info: string, label: string): string[] => {
    const indexes = view.rows.filter((r) => r.info === info).map((r) => r.cartIndex)
    return indexes.length ? [`${label}：${indexes.join('、')} 号`] : []
  }
  const unlinked = view.linked < total
  const advice = [...(unlinked ? ['不影响讲解。模型回复评论时没有这几个商品的资料，要用就在产品信息表里补上'] : []), ...more].join('。')
  return {
    ...base,
    status: unlinked || partial ? 'info' : 'pass',
    summary: partial ? `按页面商品列表，${count}，产品信息挂上 ${view.linked} 个` : `按页面商品列表，产品信息挂上 ${view.linked}/${total} 个`,
    details: [...group('notFound', '产品信息表里没有'), ...group('noId', '没读到商品编号，没挂'), ...group('ambiguous', '对上不止一个，没挂')],
    ...(advice ? { advice } : {})
  }
}

export function checkProducts(snapshot: PageSnapshot | undefined, config: SessionConfig, sessionProducts?: SessionProductsView, cartRead?: CartReadStatus): CheckItem {
  const base = { id: 'products', title: '排品对应' } as const
  if (!onConsole(snapshot)) return { ...base, status: 'skip', summary: '中控台没打开，没法核对', details: [], advice: '先处理“百应登录”这一项' }
  if (snapshot.missing.includes('cart') || snapshot.missing.includes('cart.index') || snapshot.missing.includes('rules')) {
    return { ...base, status: 'skip', summary: '读不出购物车，没法核对', details: [], advice: '见“页面元素”这一项' }
  }
  if (!config.products.length) return checkPageProducts(snapshot, sessionProducts, cartRead)

  const rows: CheckRow[] = []
  const byIndex = new Map<number, number>()
  for (const p of config.products) byIndex.set(p.cartIndex, (byIndex.get(p.cartIndex) ?? 0) + 1)
  for (const [index, count] of byIndex) {
    if (count > 1) {
      const titles = config.products.filter((p) => p.cartIndex === index).map((p) => p.title)
      rows.push({ label: `${index} 号`, expected: titles.join(' / '), problem: `配置里有 ${count} 个商品都是 ${index} 号`, severity: 'fail' })
    }
  }

  const cart = new Map(snapshot.cart.map((c) => [c.cartIndex, c]))
  const sorted = [...config.products].sort((a, b) => a.cartIndex - b.cartIndex)
  for (const p of sorted) {
    if ((byIndex.get(p.cartIndex) ?? 0) > 1) continue
    const item = cart.get(p.cartIndex)
    if (!item) {
      rows.push({ label: `${p.cartIndex} 号`, expected: p.title, actual: '（没有这个序号）', problem: '中控台购物车里没有这个序号', severity: 'fail' })
      continue
    }
    // 两边都有商品编号就按编号比（最可靠）；否则按标题比，规则和执行器改价前的核对一致
    const configId = p.id.trim()
    if (configId && item.productId) {
      if (configId === item.productId) continue
      rows.push({ label: `${p.cartIndex} 号`, expected: `${p.title}（ID ${configId}）`, actual: `${item.title}（ID ${item.productId}）`, problem: '商品 ID 对不上，不是同一个商品', severity: 'fail' })
      continue
    }
    if (titlesMatch(p.title, item.title)) continue
    rows.push({ label: `${p.cartIndex} 号`, expected: p.title, actual: item.title, problem: '标题对不上，可能不是同一个商品', severity: 'fail' })
  }
  const configured = new Set(config.products.map((p) => p.cartIndex))
  for (const item of [...snapshot.cart].sort((a, b) => a.cartIndex - b.cartIndex)) {
    if (!configured.has(item.cartIndex)) {
      rows.push({ label: `${item.cartIndex} 号`, expected: '（配置里没有）', actual: item.title, problem: '购物车里有，配置里没有；说到这个号码时软件只会提示', severity: 'warn' })
    }
  }

  const status = rowsStatus(rows)
  const fails = rows.filter((r) => r.severity === 'fail').length
  return {
    ...base,
    status,
    summary: status === 'pass' ? `${config.products.length} 个商品和购物车一一对应` : fails ? `有 ${fails} 处对不上` : `配置都对得上，购物车多了 ${rows.length} 个商品`,
    details: rows.map((r) => `${r.label}：${r.problem}`),
    rows,
    ...(status === 'pass'
      ? {}
      : { advice: fails ? '按中控台购物车的实际顺序，到“商品”页改手动商品表的序号或标题；或者清空手动商品表，改用页面上的商品。改完点“重新检查”' : '要讲这些商品，到“商品”页把它们补进手动商品表；或者清空手动商品表，改用页面上的商品' })
  }
}

// ───────────────────────── 4. 福袋和券 ─────────────────────────

interface GrantTarget {
  kind: 'luckyBag' | 'coupon'
  name: string
  rules: string[]
}

/** 直播脚本里用到的福袋和券（只看启用的规则），按名称去重 */
export function grantTargets(config: SessionConfig): GrantTarget[] {
  const out = new Map<string, GrantTarget>()
  for (const rule of config.timeline) {
    if (!rule.enabled) continue
    const kind = rule.action.kind === 'grantLuckyBag' ? 'luckyBag' : rule.action.kind === 'grantCoupon' ? 'coupon' : undefined
    const name = rule.action.targetName?.trim()
    if (!kind) continue
    const key = `${kind}:${squash(name)}`
    const target = out.get(key) ?? { kind, name: name ?? '', rules: [] }
    target.rules.push(rule.name)
    out.set(key, target)
  }
  return [...out.values()]
}

export function checkGrants(snapshot: PageSnapshot | undefined, config: SessionConfig, ruleKeys?: readonly string[]): CheckItem {
  const base = { id: 'grants', title: '福袋和券' } as const
  const targets = grantTargets(config)
  if (!targets.length) return { ...base, status: 'pass', summary: '直播脚本里没有用到福袋和券', details: [] }
  if (!onConsole(snapshot)) return { ...base, status: 'skip', summary: '中控台没打开，没法核对', details: [], advice: '先处理“百应登录”这一项' }

  const kindName = { luckyBag: '福袋', coupon: '券' } as const
  const rows: CheckRow[] = []
  let unverifiable = 0
  for (const t of targets) {
    const label = `${kindName[t.kind]}：${t.name || '（没填名称）'}`
    const used = `脚本“${t.rules.join('”“')}”`
    if (!t.name) {
      rows.push({ label, expected: used, problem: '脚本里没填名称，到点时没法发', severity: 'fail' })
      continue
    }
    // 规则里还没写这个列表：页面上读出来一定是空的，不能说成“中控台里没有”（真实页面的草稿规则就是这样）
    if (ruleKeys && !ruleKeys.includes(t.kind)) {
      unverifiable++
      rows.push({ label, expected: used, actual: '（还没有规则）', problem: `页面规则里还没有${kindName[t.kind]}列表，软件读不了，没法核对；到点时只会提示`, severity: 'warn' })
      continue
    }
    if (snapshot.missing.includes(t.kind) || snapshot.missing.includes(`${t.kind}.name`) || snapshot.missing.includes('rules')) {
      unverifiable++
      rows.push({ label, expected: used, actual: '（读不出列表）', problem: `中控台的${kindName[t.kind]}列表读不出来，没法核对`, severity: 'warn' })
      continue
    }
    const found = snapshot.grants.filter((g) => g.kind === t.kind && squash(g.name) === squash(t.name))
    if (!found.length) {
      rows.push({ label, expected: used, actual: '（没找到）', problem: `中控台里没有叫这个名字的${kindName[t.kind]}`, severity: 'fail' })
    } else if (!found.some((g) => g.available)) {
      rows.push({ label, expected: used, actual: '不可发放', problem: '找到了，但现在不是可发放状态（可能已经发过、还没到开始时间或已经发完）', severity: 'warn' })
    }
  }

  if (unverifiable === targets.length) {
    const noRules = rows.some((r) => r.actual === '（还没有规则）')
    return {
      ...base,
      status: 'skip',
      summary: noRules ? '页面规则里还没有福袋和券，没法核对' : '读不出福袋和券的列表，没法核对',
      details: rows.map((r) => `${r.label}：${r.problem}`),
      rows,
      advice: noRules ? '软件现在不会替你发福袋和券，请在中控台手动发；到点时控制台会提示' : '见“页面元素”这一项'
    }
  }
  const status = rowsStatus(rows)
  const fails = rows.filter((r) => r.severity === 'fail').length
  return {
    ...base,
    status,
    summary: status === 'pass' ? `脚本用到的 ${targets.length} 个福袋和券都能发` : fails ? `有 ${fails} 个找不到` : `有 ${rows.length} 个现在发不了`,
    details: rows.map((r) => `${r.label}：${r.problem}`),
    rows,
    ...(status === 'pass'
      ? {}
      : {
          advice: fails
            ? '先在中控台把福袋和券建好（软件不会新建），名称要和直播脚本里写的完全一样；或者到“开播配置”里改脚本的名称。改完点“重新检查”'
            : '到中控台看一下这些福袋和券的状态；到点时还发不了，软件只会提示、不会点'
        })
  }
}

// ───────────────────────── 5. 麦克风和语音识别 ─────────────────────────

export function checkMic(mic: EngineState['mic'], asr: AsrStatus, f2: LevelValue): CheckItem {
  const base = { id: 'mic', title: '麦克风' } as const
  if (!asr.configured) return { ...base, status: 'skip', summary: '语音识别没配置，麦克风没有打开', details: [], advice: '见“语音识别”这一项' }
  if (mic.ok) return { ...base, status: 'pass', summary: mic.speaking ? '有信号，正在听到声音' : '有信号', details: [`音量 ${Math.round(mic.level * 100)}%`] }
  return {
    ...base,
    // 讲解关掉时，语音只用来“停一下”，不拦开播
    status: f2 === 'off' ? 'warn' : 'fail',
    summary: '麦克风没有信号',
    details: f2 === 'off' ? ['讲解已关闭；语音“停一下”也用不了，请用快捷键或控制台按钮接管'] : ['听不到主播说话，语音口令（讲解 N 号链接、停一下）都用不了'],
    advice: '检查麦克风有没有插好、是不是选对了设备（Windows 设置 → 系统 → 声音 → 输入），对着麦克风说句话再点“重新检查”'
  }
}

export function checkAsr(asr: AsrStatus, alerts: readonly Alert[], f2: LevelValue, test?: AsrTestResult): CheckItem {
  const base = { id: 'asr', title: '语音识别' } as const
  const soft = f2 === 'off'
  if (!asr.configured) {
    return {
      ...base,
      status: soft ? 'warn' : 'fail',
      summary: '语音识别没有配置好',
      details: [asr.detail ?? '没有语音识别服务的密钥'],
      advice: '请技术同事配置语音识别的密钥后重启软件。配置好之前，语音口令用不了，讲解请在中控台手动点'
    }
  }
  const error = alerts.find((a) => a.code === 'asrError')
  if (error) {
    return { ...base, status: soft ? 'warn' : 'fail', summary: '语音识别出错了', details: [error.message], advice: '检查网络；还不行就重启软件。恢复前语音口令用不了，讲解请在中控台手动点' }
  }
  if (test && !test.ok) {
    return {
      ...base,
      status: soft ? 'warn' : 'fail',
      summary: '语音识别连不上',
      details: [test.detail ?? '连接测试没有通过'],
      advice: '检查网络和语音识别的密钥是否有效（可能欠费或过期），改好后点“重新检查”。连上之前语音口令用不了，讲解请在中控台手动点'
    }
  }
  if (test) return { ...base, status: 'pass', summary: '已配置，连接测试通过', details: test.detail ? [test.detail] : [] }
  // 没开播时不连语音识别服务（CLAUDE.md 第 16 条），这里只看配置；开播后自动连上，连不上会告警
  return { ...base, status: 'pass', summary: '已配置', details: ['没有测试连接：开播后会自动连上，连不上控制台会告警'] }
}

// ───────────────────────── 6. 快捷键和告警 ─────────────────────────

export function checkHotkey(hotkey: HotkeyStatus): CheckItem {
  const base = { id: 'hotkey', title: '一键接管快捷键' } as const
  if (hotkey.registered) return { ...base, status: 'pass', summary: `${hotkey.key} 已注册，软件不在前台也能用`, details: hotkey.note ? [hotkey.note] : [] }
  return {
    ...base,
    status: 'fail',
    summary: `${hotkey.key} 没有注册成功`,
    details: ['单独的 F12 被 Windows 留给了调试程序；Ctrl + F12 可能被别的软件占用了（录屏软件、输入法、直播伴侣等）'],
    advice: '软件会每 10 秒自动再试，不用重开。在那之前，切到别的软件时按快捷键没反应，接管请点控制台上的“一键接管”大按钮'
  }
}

/** 其他检查项已经覆盖的告警，这里不重复说 */
const COVERED: readonly AlertCode[] = ['loginExpired', 'elementMissing', 'micSilent', 'asrError', 'takeoverHotkeyDown']
/** 开播前必须处理的告警 → 处理建议 */
const MUST_HANDLE: Partial<Record<AlertCode, string>> = {
  flashNotRestored: '到中控台核对这些商品的价格，手动改回原价',
  crashRecovery: '先看中控台上的价格、福袋和讲解状态是否正常',
  renderGone: '检查页面是否已经重新加载好，价格和讲解状态是否正常；反复崩溃、不再重新加载的，要关掉软件重新打开',
  pageActionFailed: '到中控台核对那次操作的结果',
  verifyMismatch: '到中控台核对那次操作的结果',
  priceOutOfRange: '到“开播配置”里检查价格上下限和秒杀价',
  offline: '检查网络连接',
  duplicateConsole: '关掉其他地方打开的中控台',
  pageStalled: '点标签栏的“直播中控台”看一下百应原页，确认内容在动，再切到别的标签（开着浏览页就点“返回浏览页”）；反复出现就在“反馈”里报给开发',
  pageBlocked: '百应页面弹出了“长时间未操作”保护弹窗或全屏遮罩：先在百应原页点弹窗里的“恢复”或关闭弹窗，再点控制台“恢复”'
}

export function checkAlerts(alerts: readonly Alert[], pageWindow?: PageWindowState): CheckItem {
  const base = { id: 'alerts', title: '没处理的告警' } as const
  // 页面现在还停着刷新时，归“百应页面窗口”那一项
  const stalledNow = pageWindow?.rendering === 'stalled'
  // “已改用系统默认麦克风”有声音也要提：麦克风那一项只看有没有信号，看不出接错了
  const covered = (a: Alert): boolean => COVERED.includes(a.code) && a.key !== DEFAULT_MIC_ALERT_KEY
  const rest = alerts.filter((a) => !covered(a) && !(stalledNow && a.code === 'pageStalled'))
  if (!rest.length) return { ...base, status: 'pass', summary: '没有没处理的告警', details: [] }
  const serious = rest.filter((a) => MUST_HANDLE[a.code])
  const advice = [...new Set(serious.map((a) => MUST_HANDLE[a.code]!))]
  return {
    ...base,
    status: serious.length ? 'fail' : 'warn',
    summary: serious.length ? `有 ${serious.length} 条告警要先处理` : `有 ${rest.length} 条提醒`,
    details: rest.map((a) => a.message),
    advice: serious.length ? `${advice.join('；')}。处理完后在控制台点“一键接管”再点“恢复”，告警会收掉` : '看一下这些提醒，确认不影响开播'
  }
}

// ───────────────────────── 7. 提醒项（不拦开播） ─────────────────────────

export function remindOtherConsole(): CheckItem {
  return {
    id: 'otherConsole',
    title: '关掉别处的中控台',
    status: 'info',
    summary: '请关掉其他浏览器、其他电脑上打开的百应中控台',
    details: ['两处同时操作同一个直播间，可能重复讲解、重复发福袋，软件也分不清是谁点的'],
    advice: '只留本软件里这一个中控台；场控要看数据请用只读的大屏'
  }
}

export function remindLevels(configLevels: FeatureLevels, disabled: Partial<Record<LeveledFeature, string>>, mode: EngineState['mode']): CheckItem {
  const details = FEATURES.map((f) => {
    const level = configLevels[f]
    if (disabled[f]) return `${FEATURE_NAMES[f]}：关闭（自检关掉的，原来是${LEVEL_NAMES[level]}；${disabled[f]}）`
    if (level === 'auto') return `${FEATURE_NAMES[f]}：自动（倒数后自己执行，倒数时可以取消）`
    return `${FEATURE_NAMES[f]}：${LEVEL_NAMES[level]}`
  })
  if (mode === 'paused') details.push('自动操作现在是“已暂停”，开播后在控制台点“恢复”才会开始')
  return {
    id: 'levels',
    title: '各功能怎么执行',
    status: 'info',
    summary: FEATURES.map((f) => `${FEATURE_NAMES[f]}${LEVEL_NAMES[disabled[f] ? 'off' : configLevels[f]]}`).join('，'),
    details,
    advice: '要改，到“开播配置”里改'
  }
}

// ───────────────────────── 汇总 ─────────────────────────

export function runChecks(input: SelfCheckInput): SelfCheckReport {
  const configLevels = input.config.levels
  const snap = input.snapshot
  const disabled = onConsole(snap) ? featuresToDisable(snap.missing, configLevels) : {}
  const levels = applyDisabled(configLevels, disabled)

  const items: CheckItem[] = [
    checkLogin(input),
    ...(input.pageWindow ? [checkPageWindow(input.pageWindow)] : []),
    checkElements(snap, configLevels, input.pageWindow),
    checkProducts(snap, input.config, input.sessionProducts, input.cartRead),
    checkGrants(snap, input.config, input.ruleKeys),
    checkMic(input.engine.mic, input.asr, levels.F2),
    checkAsr(input.asr, input.engine.alerts, levels.F2, input.asrTest),
    checkHotkey(input.hotkey),
    checkAlerts(input.engine.alerts, input.pageWindow),
    remindOtherConsole(),
    remindLevels(configLevels, disabled, input.engine.mode)
  ]
  const counts: Record<CheckStatus, number> = { pass: 0, fail: 0, warn: 0, info: 0, skip: 0 }
  for (const item of items) counts[item.status]++
  return { at: input.now, ok: counts.fail === 0, counts, items, disabled, configLevels, levels }
}
