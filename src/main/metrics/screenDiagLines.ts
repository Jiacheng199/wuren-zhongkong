/**
 * 反馈和云端备份里的两行大屏诊断：没连上时一眼看出卡在哪一步（RD-0082 返工）。
 * 只写走到哪一步、有没有带场次、次数和几秒前；不写网址参数的值、场次号、标题、金额。
 */
import type { LiveScreenVariant, ScreenAutoState, ScreenNetworkDiagnostic, ScreenTabInfo } from '@shared/productMetrics'
import { SCREEN_AUTO_REASON_TEXT, type AutoScreen, type AutoScreenInput } from './autoScreen'
import { LIVE_ROOM_API, type LiveRoomDiag } from './liveRoom'

export interface ScreenDiagInput {
  now: number
  /** autoScreen.state() */
  auto: ScreenAutoState
  /** autoScreen.trail() */
  trail: readonly string[]
  /** autoScreen.last() */
  last: ReturnType<AutoScreen['last']>
  /** 现在开着的是哪一版（ProductMetricsState.screenVariant） */
  variant?: LiveScreenVariant
  /** main.getLiveScreenInfo() */
  screen: ScreenTabInfo
  /** liveRoomWatch.getDiag() */
  room: LiveRoomDiag
  /** screenNetworkDiag.getSnapshot()?.lastOk */
  lastOk?: ScreenNetworkDiagnostic['lastOk']
  /** 和喂给 autoScreen.step 的是同一份，另加最近一帧读到的商品行数 */
  data: AutoScreenInput['data'] & { rows?: number }
  /** 下单提示现在怎么样，一两个词，例如“在盯”“关着”“没在盯” */
  orderAlert: string
}

const STEP_TEXT: Record<ScreenAutoState['step'], string> = {
  off: '没开（设置里关着）',
  waitLive: '等开播',
  waitRoom: '等场次号',
  opening: '正在打开',
  transit: '在中转',
  landed: '到大屏了，数还没齐',
  ok: '成功',
  retrying: '等着重试',
  gaveUp: '停下了',
  userClosed: '运营关掉了，这一场不再开'
}

function ago(now: number, at: number | undefined, none = '没有过'): string {
  if (at === undefined) return none
  const sec = Math.max(0, Math.round((now - at) / 1000))
  return sec < 120 ? `${sec} 秒前` : sec < 7200 ? `${Math.round(sec / 60)} 分钟前` : `${Math.round(sec / 3600)} 小时前`
}

/** 第一行：自动连走到哪一步、每一步用了多久。云端备份每分钟的模块状态也带这一行 */
export function screenAutoLine(i: Pick<ScreenDiagInput, 'now' | 'auto' | 'trail' | 'last'>): string {
  const { auto, last } = i
  const what = auto.reason === 'noProducts' || auto.reason === 'locked'
    ? `连上了，${SCREEN_AUTO_REASON_TEXT[auto.reason]}`
    : `${STEP_TEXT[auto.step]}${auto.reason ? `（${SCREEN_AUTO_REASON_TEXT[auto.reason]}）` : ''}`
  const parts = [what]
  if (auto.attempt > 0) parts.push(`第 ${auto.attempt}/${auto.max} 次`)
  if (auto.nextAt !== undefined) parts.push(`${Math.max(0, Math.round((auto.nextAt - i.now) / 1000))} 秒后再试`)
  // 等着重试时写的是下一次是第几次，走法是上一次的
  if (last.via) parts.push(`${auto.step === 'retrying' ? '上次' : ''}${last.via === 'entry' ? '走入口' : '直达'}`)
  return `大屏自动进入：${parts.join('，')}${i.trail.length ? `；${i.trail.join(' → ')}` : ''}`
}

function whereText({ screen, variant }: ScreenDiagInput): string {
  if (!screen.open) return '没打开'
  const page = screen.stage === 'landed' ? (variant ? `/screen/live/${variant}` : '大屏') : screen.stage === 'elsewhere' ? '跳到别处了' : '停在中转'
  const section = screen.section === undefined ? '' : `，停在 ${{ data: '数据', product: '商品', other: '别的屏' }[screen.section]}`
  return `${page}，带场次 ${screen.roomId !== undefined ? '是' : '否'}${section}，${screen.background ? '后台' : '前台'}${screen.failed ? '，载入失败' : ''}`
}

function roomText(now: number, { seen, roomAt }: LiveRoomDiag): string {
  const main = seen.find((s) => s.name === LIVE_ROOM_API)
  const others = seen.filter((s) => s !== main).map((s) => `${s.name} ${s.withRoom ? '有' : '无'}`)
  return [
    main ? `${LIVE_ROOM_API} ${main.withRoom ? '有' : '无'}（上次读到 ${ago(now, roomAt)}，共 ${main.count} 次）` : `${LIVE_ROOM_API} 没见过`,
    ...others
  ].join('、')
}

/** 两行一起，直接展开进反馈的运行状态 */
export function screenDiagLines(i: ScreenDiagInput): [string, string] {
  const { now, data, lastOk, last } = i
  const blocked = data.blocked ? `，${{ modal: '弹窗挡着', loginRequired: '要登录', roleMismatch: '身份不符', loadFailed: '载入失败' }[data.blocked]}` : ''
  return [
    screenAutoLine(i),
    `大屏诊断：${[
      whereText(i),
      `场次号接口 ${roomText(now, i.room)}`,
      `接口最近成功 概况 ${ago(now, lastOk?.base)} / 成交 ${ago(now, lastOk?.core)} / 商品 ${ago(now, lastOk?.products)}`,
      `大盘 ${ago(now, data.overviewAt)}，商品 ${data.rows ?? 0} 行 ${ago(now, data.rowsAt)}${data.productsLocked ? '，需验证' : ''}${blocked}`,
      `下单提示 ${i.orderAlert}`,
      `上次关闭 ${last.closed ? `${last.closed.by === 'user' ? '运营关的' : '自己断的'}，${ago(now, last.closed.at)}` : '无'}`
    ].join('；')}`
  ]
}
