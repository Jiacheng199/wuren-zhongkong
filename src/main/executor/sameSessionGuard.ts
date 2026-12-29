import type { ActionKind, ActionRecord, BackgroundWorkPhase, BackgroundWorkState, BrowseProbeStage, TriggerReason } from '@shared/types'
import type { PageSnapshotEx } from '../../preload/page/protocol'
import { liveKey } from './pairedExplain'

export type IdentityField = 'account' | 'shop' | 'room'
export type IdentityState = 'complete' | 'partial' | 'missing' | 'conflict'
export type WorkPageState = 'ready' | 'visible' | 'focused' | 'loading' | 'detached'
export type BrowseStatus = 'checking' | 'ready' | 'paused'

export interface BrowseGuardInfo {
  attached: boolean
  status: 'none' | BrowseStatus
  loading: boolean
  conflict: boolean
  stopReason?: string
  probeStage?: BrowseProbeStage
  missingFields: IdentityField[]
}

export interface GuardVerdict {
  blockKey: string
  actionMessage: string
  cartMessage: string
  identityState: IdentityState
  missingFields: IdentityField[]
}

/** 脱敏动作关联诊断：严禁包含账号、店铺、房间原值、Cookie、评论原文、商品名或语音原话。 */
export interface SameSessionDiag {
  at: number
  actionId: string
  kind: ActionKind
  cartIndex?: number
  trigger: TriggerReason['type']
  identityState: IdentityState
  missingIdentityFields: IdentityField[]
  workPageVisible: boolean
  workPageLoading: boolean
  workPageFocused: boolean
  browseConfirmState: 'none' | BrowseStatus
  inputSent: boolean
  readbackResult: 'none' | 'verified' | 'mismatch' | 'unchanged' | 'error'
  cancelReason?: string
}

export interface BackgroundExplainState {
  workState: WorkPageState
  browse: BrowseGuardInfo
  hasIndependentPage: boolean
  blocked: boolean
  readOnly: boolean
  snapLive: boolean
  identityState: IdentityState
  missingFields: IdentityField[]
  lastBlockKey?: string
}

export interface BackgroundTabSummary {
  shown?: boolean
  active?: number
  hasBrowse: boolean
  canBrowse: boolean
  status?: BrowseStatus
  away?: boolean
  available?: boolean
  loading?: boolean
  isHome?: boolean
  reason?: string
}

const ALL_FIELDS: readonly IdentityField[] = ['account', 'shop', 'room']
const FIELD_LABEL: Record<IdentityField, string> = {
  account: '账号',
  shop: '店铺',
  room: '直播场次'
}
const ALLOWED_REASON_RE = /^[a-zA-Z0-9:_-]{1,48}$/
const PROBE_STAGES: ReadonlySet<BrowseProbeStage> = new Set<BrowseProbeStage>([
  'waitingReady',
  'rulesPending',
  'loginPage',
  'pageOther',
  'notLiveYet',
  'browsingFlagMissing',
  'urlMismatch',
  'mainFrameLoading',
  'homeLoading',
  'syncMismatch',
  'ok'
])
const sanitizeReason = (raw?: string): string | undefined => (raw && ALLOWED_REASON_RE.test(raw) ? raw : undefined)
const sanitizeProbeStage = (raw?: string): BrowseProbeStage | undefined =>
  raw && PROBE_STAGES.has(raw as BrowseProbeStage) ? (raw as BrowseProbeStage) : undefined
const sanitizeFields = (fields?: readonly IdentityField[]): IdentityField[] =>
  (fields ?? []).filter((f): f is IdentityField => f === 'account' || f === 'shop' || f === 'room')

const identityOf = (s?: PageSnapshotEx): Partial<Record<IdentityField, string>> => s?.observedIdentity ?? s?.liveIdentity ?? {}

/** 同一页前后两次读取：已经读到的字段换了值、或又读不到了，才算变化；原来读不到、后来补上的不算。 */
export function identityChanged(prev: PageSnapshotEx | undefined, next: PageSnapshotEx | undefined): boolean {
  const a = identityOf(prev)
  const b = identityOf(next)
  return ALL_FIELDS.some((f) => !!a[f] && a[f] !== b[f])
}

/** 两页都读到了同一个字段、但值不同。 */
export function identityConflict(work: PageSnapshotEx, copy: PageSnapshotEx): boolean {
  const a = identityOf(work)
  const b = identityOf(copy)
  return ALL_FIELDS.some((f) => !!a[f] && !!b[f] && a[f] !== b[f])
}

export function analyzeIdentity(snap?: PageSnapshotEx, conflict = false): { state: IdentityState; missingFields: IdentityField[] } {
  if (snap && liveKey(snap)) {
    return { state: conflict ? 'conflict' : 'complete', missingFields: [] }
  }
  const observed = snap?.observedIdentity ?? snap?.liveIdentity
  const missingFields = ALL_FIELDS.filter((f) => !observed?.[f])
  if (conflict) return { state: 'conflict', missingFields }
  if (!observed || missingFields.length === ALL_FIELDS.length) {
    return { state: 'missing', missingFields: [...ALL_FIELDS] }
  }
  if (missingFields.length === 0) {
    // 三个字段都有值但未通过 liveKey 严格校验（如非纯数字或未开播）
    return { state: 'missing', missingFields: [...ALL_FIELDS] }
  }
  return { state: 'partial', missingFields }
}

export function formatMissingIdentity(missingFields: readonly IdentityField[]): string {
  if (missingFields.length === 0 || missingFields.length === ALL_FIELDS.length) return '账号、店铺或直播场次'
  return missingFields.map((f) => FIELD_LABEL[f]).join('、')
}

export const STALLED_KEY = 'work:stalled'

export function classifyBackgroundGuard(input: {
  snap?: PageSnapshotEx
  workState: WorkPageState
  browse: BrowseGuardInfo
  hasIndependentPage: boolean
  blocked: boolean
  readOnly: boolean
  /** 藏着的原页停止刷新了（RD-0026） */
  stalled?: boolean
}): GuardVerdict | undefined {
  const { snap, workState, browse, hasIndependentPage, blocked, readOnly } = input
  const identity = analyzeIdentity(snap, browse.conflict)
  const missing = browse.missingFields.length > 0 && identity.missingFields.length === 0 ? browse.missingFields : identity.missingFields

  if (blocked) {
    const reason = '后台工作页因异常已暂停，请核对百应后手动恢复'
    return {
      blockKey: 'guard:blocked',
      actionMessage: reason,
      cartMessage: `未自动补读商品列表：${reason}`,
      identityState: identity.state,
      missingFields: missing
    }
  }
  if (readOnly) {
    const reason = '当前为只读模式，未在页面执行操作'
    return {
      blockKey: 'guard:readOnly',
      actionMessage: reason,
      cartMessage: `未自动补读商品列表：${reason}`,
      identityState: identity.state,
      missingFields: missing
    }
  }
  if (browse.attached && browse.status !== 'ready') {
    if (browse.status === 'paused') {
      const why = browse.stopReason || '状态已变化'
      return {
        blockKey: 'browse:paused',
        actionMessage: `浏览页同场核验已暂停（${why}），已停止自动操作。请关闭浏览页或返回原页核对后再点“后台运行”`,
        cartMessage: `未自动补读商品列表：浏览页同场核验已暂停（${why}），请关闭浏览页或返回原页核对`,
        identityState: browse.conflict ? 'conflict' : identity.state,
        missingFields: missing
      }
    }
    if (browse.loading) {
      return {
        blockKey: 'browse:loading',
        actionMessage: '直播页或浏览页正在加载中，暂未操作，请等页面加载完成',
        cartMessage: '未自动补读商品列表：直播页或浏览页正在加载中，加载完成后自动补读',
        identityState: identity.state,
        missingFields: missing
      }
    }
    if (browse.status === 'checking') {
      return {
        blockKey: 'browse:checking',
        actionMessage: '正在核对浏览页与原页是否为同一场直播，暂未操作，请稍候',
        cartMessage: '未自动补读商品列表：正在核对浏览页与原页是否同场，请稍候',
        identityState: identity.state,
        missingFields: missing
      }
    }
    return {
      blockKey: 'browse:detached',
      actionMessage: '浏览页已关闭或断开，已停止自动操作。请返回原页核对后再继续',
      cartMessage: '未自动补读商品列表：浏览页已断开，请返回原页核对',
      identityState: identity.state,
      missingFields: missing
    }
  }

  if (hasIndependentPage) {
    return {
      blockKey: 'work:independentBusy',
      actionMessage: '正在切换后台工作页，暂未操作，请稍候重试',
      cartMessage: '未自动补读商品列表：正在切换后台工作页，请稍候',
      identityState: identity.state,
      missingFields: missing
    }
  }

  if (workState === 'ready' && input.stalled) {
    return {
      blockKey: STALLED_KEY,
      actionMessage: '百应原页没有在刷新，看到的位置可能是旧的，没有操作。等它恢复，或者点“查看百应页面”看一眼',
      cartMessage: '未自动补读商品列表：百应原页没有在刷新，恢复后自动补读',
      identityState: identity.state,
      missingFields: missing
    }
  }
  if (workState !== 'ready') {
    if (workState === 'loading') {
      return {
        blockKey: 'work:loading',
        actionMessage: '原直播工作页正在加载中，暂未操作，请等页面加载完成',
        cartMessage: '未自动补读商品列表：原直播工作页正在加载中，加载完成后自动补读',
        identityState: identity.state,
        missingFields: missing
      }
    }
    if (workState === 'focused') {
      return {
        blockKey: 'work:focused',
        actionMessage: '原直播工作页仍持有输入焦点，为避免干扰人工操作暂未执行。请切到其他标签或点击控制台移开焦点',
        cartMessage: '未自动补读商品列表：原直播工作页仍持有输入焦点，移开焦点后自动补读',
        identityState: identity.state,
        missingFields: missing
      }
    }
    if (workState === 'detached') {
      return {
        blockKey: 'work:detached',
        actionMessage: '原直播工作页未就绪或已关闭，暂未执行。请返回直播中控台检查页面状态',
        cartMessage: '未自动补读商品列表：原直播工作页未就绪，请检查中控台页面',
        identityState: identity.state,
        missingFields: missing
      }
    }
    // workState === 'visible'
    if (browse.attached || identity.state === 'complete') {
      return {
        blockKey: 'work:visible:bound',
        actionMessage: '原直播页当前在前台显示，前台不会自动点击或滚动。请点顶部“返回浏览页”或切到其他标签隐藏原页后继续',
        cartMessage: '未自动补读商品列表：原直播页当前在前台显示，点“返回浏览页”或切到其他标签隐藏原页后自动补读',
        identityState: identity.state,
        missingFields: missing
      }
    }
    const missingLabel = formatMissingIdentity(identity.missingFields)
    return {
      blockKey: `work:visible:${identity.state}`,
      actionMessage: `原直播页当前在前台显示（未隐藏），前台不会自动点击或滚动；百应页面暂未提供自动核验所需的${missingLabel}（无法核实${missingLabel}）。请点“开启后台运行”，或切到其他标签隐藏原页`,
      cartMessage: `未自动补读商品列表：原直播页当前在前台显示（未隐藏）；百应页面暂未提供自动核验所需的${missingLabel}（无法核实${missingLabel}）。请点“开启后台运行”，或切到其他标签隐藏原页后自动补读（也可手动滚动列表）`,
      identityState: identity.state,
      missingFields: identity.missingFields
    }
  }
  return undefined
}

export function buildSameSessionDiag(input: {
  at: number
  record: Pick<ActionRecord, 'id' | 'kind' | 'cartIndex' | 'reason'>
  snap?: PageSnapshotEx
  workState: WorkPageState
  browse: BrowseGuardInfo
  inputSent: boolean
  readbackResult: SameSessionDiag['readbackResult']
  cancelReason?: string
}): SameSessionDiag {
  const identity = analyzeIdentity(input.snap, input.browse.conflict)
  return {
    at: input.at,
    actionId: input.record.id,
    kind: input.record.kind,
    ...(input.record.cartIndex !== undefined ? { cartIndex: input.record.cartIndex } : {}),
    trigger: input.record.reason.type,
    identityState: identity.state,
    missingIdentityFields: identity.missingFields,
    workPageVisible: input.workState === 'visible',
    workPageLoading: input.workState === 'loading' || input.browse.loading,
    workPageFocused: input.workState === 'focused',
    browseConfirmState: input.browse.status,
    inputSent: input.inputSent,
    readbackResult: input.readbackResult,
    ...(input.cancelReason ? { cancelReason: input.cancelReason } : {})
  }
}

export function createDiagnosticLog(limit = 50) {
  const items: SameSessionDiag[] = []
  return {
    push(entry: SameSessionDiag): void {
      items.push(entry)
      if (items.length > limit) items.splice(0, items.length - limit)
    },
    recent: (): SameSessionDiag[] => items.slice(),
    clear: (): void => { items.length = 0 }
  }
}

export function summarizeBackgroundState(input: {
  bgState?: BackgroundExplainState
  tabState?: BackgroundTabSummary
}): BackgroundWorkState {
  const { bgState, tabState } = input
  const hasBrowseCopy = Boolean(tabState?.hasBrowse || bgState?.browse.attached)
  const canEnterBrowse = Boolean(tabState?.canBrowse)
  const missingFields = sanitizeFields(bgState?.missingFields)
  const probeStage = hasBrowseCopy ? sanitizeProbeStage(bgState?.browse.probeStage) : undefined
  const withMissing = (base: Omit<BackgroundWorkState, 'missingFields' | 'probeStage'>): BackgroundWorkState => ({
    ...base,
    ...(probeStage ? { probeStage } : {}),
    ...(missingFields.length > 0 ? { missingFields } : {})
  })

  if (!bgState) {
    if (tabState?.loading) {
      return { phase: 'loading', canEnterBrowse, hasBrowseCopy, reason: sanitizeReason(tabState.reason) ?? 'tab:loading' }
    }
    return { phase: 'idle', canEnterBrowse, hasBrowseCopy, reason: sanitizeReason(tabState?.reason) ?? 'background:uninstalled' }
  }

  if (bgState.readOnly) {
    return withMissing({ phase: 'idle', canEnterBrowse, hasBrowseCopy, reason: 'guard:readOnly' })
  }
  if (bgState.workState === 'loading' || bgState.browse.loading || tabState?.loading) {
    const reason = bgState.browse.loading ? 'browse:loading' : 'work:loading'
    return withMissing({ phase: 'loading', canEnterBrowse, hasBrowseCopy, reason })
  }
  if (bgState.blocked) {
    return withMissing({ phase: 'paused', canEnterBrowse, hasBrowseCopy, reason: 'guard:blocked' })
  }
  if (!bgState.snapLive || bgState.workState === 'detached') {
    const reason = bgState.workState === 'detached' ? 'work:detached' : (sanitizeReason(tabState?.reason) ?? 'live:idle')
    return withMissing({ phase: 'idle', canEnterBrowse, hasBrowseCopy, reason })
  }

  if (hasBrowseCopy) {
    const bStatus: 'none' | BrowseStatus = bgState.browse.attached
      ? bgState.browse.status
      : (tabState?.status ?? 'checking')
    if (bStatus === 'paused') {
      return withMissing({
        phase: 'paused',
        canEnterBrowse,
        hasBrowseCopy,
        reason: bgState.browse.conflict ? 'browse:conflict' : 'browse:paused'
      })
    }
    if (bStatus === 'checking') {
      return withMissing({ phase: 'checking', canEnterBrowse, hasBrowseCopy, reason: 'browse:checking' })
    }
    if (bStatus === 'ready') {
      if (bgState.workState === 'focused') {
        return withMissing({ phase: 'focused', canEnterBrowse, hasBrowseCopy, reason: 'work:focused' })
      }
      if (bgState.workState === 'visible') {
        return withMissing({ phase: 'visible', canEnterBrowse, hasBrowseCopy, reason: 'work:visible:bound' })
      }
      return withMissing({ phase: 'ready', canEnterBrowse, hasBrowseCopy, reason: 'browse:ready' })
    }
  }

  if (bgState.hasIndependentPage) {
    return withMissing({ phase: 'ready', canEnterBrowse, hasBrowseCopy, reason: 'independent:ready' })
  }
  if (bgState.workState === 'ready') {
    return withMissing({ phase: 'ready', canEnterBrowse, hasBrowseCopy, reason: 'work:ready' })
  }
  if (bgState.workState === 'focused') {
    return withMissing({ phase: 'focused', canEnterBrowse, hasBrowseCopy, reason: 'work:focused' })
  }
  const visibleReason = bgState.identityState === 'complete' ? 'work:visible:bound' : `work:visible:${bgState.identityState}`
  return withMissing({ phase: 'visible', canEnterBrowse, hasBrowseCopy, reason: visibleReason })
}

const PHASE_LABEL: Record<BackgroundWorkPhase, string> = {
  ready: '后台就绪',
  visible: '原页在前台未隐藏',
  checking: '正在核验同场',
  paused: '同场核验或后台已暂停',
  loading: '页面加载中',
  focused: '原页持有输入焦点',
  idle: '未启用或未开播'
}

const BROWSE_STATUS_LABEL: Record<BrowseStatus, string> = {
  ready: '已就绪',
  checking: '核验中',
  paused: '已暂停'
}

/** 输出 1~2 行纯脱敏后台工作页反馈诊断，严禁包含任何 URL、query、账号/店铺/场次原值、商品名、评论或语音原文。 */
export function formatBackgroundFeedbackLines(input: {
  bgState?: BackgroundExplainState
  tabState?: BackgroundTabSummary
  diagnostics?: readonly SameSessionDiag[]
}): string[] {
  const summary = summarizeBackgroundState(input)
  const browseStatus = input.bgState?.browse.attached ? input.bgState.browse.status : input.tabState?.status
  const browseCopyLabel = !summary.hasBrowseCopy
    ? '无'
    : (browseStatus && browseStatus !== 'none' ? BROWSE_STATUS_LABEL[browseStatus] : '已打开')
  const entryLabel = summary.canEnterBrowse
    ? '可用'
    : input.tabState?.loading
      ? '不可用（加载中）'
      : input.tabState?.away
        ? '不可用（离开中控台）'
        : '不可用'

  const details = [`浏览副本：${browseCopyLabel}`, `后台运行入口：${entryLabel}`]
  if (summary.hasBrowseCopy && summary.probeStage) {
    details.push(`核验阶段：${summary.probeStage}`)
  }
  if (summary.missingFields && summary.missingFields.length > 0) {
    details.push(`缺失身份字段：${summary.missingFields.map((f) => FIELD_LABEL[f]).join('、')}`)
  }
  if (summary.reason) {
    details.push(`原因码：${summary.reason}`)
  }
  const lines = [`后台工作页：${PHASE_LABEL[summary.phase]}（${details.join('；')}）`]

  const recent = input.diagnostics?.slice(-5) ?? []
  if (recent.length > 0) {
    const tokens = recent.map((d) => {
      const idx = typeof d.cartIndex === 'number' && Number.isInteger(d.cartIndex) ? `#${d.cartIndex}` : ''
      const kind = sanitizeReason(d.kind) ?? 'action'
      const idState = sanitizeReason(d.identityState) ?? 'missing'
      const browse = sanitizeReason(d.browseConfirmState) ?? 'none'
      const readback = sanitizeReason(d.readbackResult) ?? 'none'
      const cancel = d.cancelReason ? `@${sanitizeReason(d.cancelReason) ?? 'other'}` : ''
      return `${kind}${idx}[id=${idState},v=${d.workPageVisible ? 1 : 0}l=${d.workPageLoading ? 1 : 0}f=${d.workPageFocused ? 1 : 0},b=${browse},in=${d.inputSent ? 1 : 0}/${readback}${cancel}]`
    })
    lines.push(`后台近5次诊断：${tokens.join(' | ')}`)
  }
  return lines
}
