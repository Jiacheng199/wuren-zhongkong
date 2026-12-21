import type { ActionKind, ActionRecord, TriggerReason } from '@shared/types'
import type { PageSnapshotEx } from '../../preload/page/protocol'
import { liveKey } from './pairedExplain'

export type IdentityField = 'account' | 'shop' | 'room'
export type IdentityState = 'complete' | 'partial' | 'missing' | 'conflict'
export type WorkPageState = 'ready' | 'visible' | 'focused' | 'loading' | 'detached'
export type BrowseStatus = 'checking' | 'ready' | 'paused' | 'confirmable'

export interface BrowseGuardInfo {
  attached: boolean
  status: 'none' | BrowseStatus
  loading: boolean
  conflict: boolean
  stopReason?: string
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

const ALL_FIELDS: readonly IdentityField[] = ['account', 'shop', 'room']
const FIELD_LABEL: Record<IdentityField, string> = {
  account: '账号',
  shop: '店铺',
  room: '直播场次'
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

export function classifyBackgroundGuard(input: {
  snap?: PageSnapshotEx
  workState: WorkPageState
  browse: BrowseGuardInfo
  hasIndependentPage: boolean
  blocked: boolean
  readOnly: boolean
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
    if (browse.status === 'confirmable') {
      const missingLabel = formatMissingIdentity(missing)
      return {
        blockKey: 'browse:confirmable',
        actionMessage: `浏览页待确认同场（页面缺少${missingLabel}，未自动操作）。请在顶部“待确认同场”栏对照两页后点“确认同一场”，或点“取消”返回原页`,
        cartMessage: `未自动补读商品列表：浏览页待确认同场（缺少${missingLabel}），请先在顶部点“确认同一场”`,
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
      actionMessage: `无法核实${missingLabel}，且原直播页当前在前台显示（未隐藏），前台不会自动点击或滚动。请点顶部“后台运行”核对同场，或切到其他标签隐藏原页`,
      cartMessage: `未自动补读商品列表：无法核实${missingLabel}，且原直播页当前在前台显示（未隐藏）。请点顶部“后台运行”核对同场，或切到其他标签隐藏原页后自动补读（也可手动滚动列表）`,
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
