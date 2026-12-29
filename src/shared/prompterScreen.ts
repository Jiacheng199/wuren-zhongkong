/**
 * 提词屏当“主播副屏”用：OBS 画面、下单提示、当前商品资料。
 *
 * - 三样都只显示，不碰百应页面，不发评论，不改 OBS。暂停中、只读模式下照常显示。
 * - 读不到就如实说读不到，不拿旧数据充数。
 */

import { pageProductId, type ProductFact } from './productCatalog'
import type { EngineState } from './types'
import type { ProductCardApi, ProductCardConfig } from './productCard'
import type { PrompterMessagesApi, PrompterPreset } from './prompterMessage'

/** OBS 画面从哪来：camera = OBS 的虚拟摄像头（流畅，是 OBS 输出的整个画面）；source = 软件向 OBS 要某个场景或来源的截图（可以只看一个动画来源） */
export type ObsPictureMode = 'camera' | 'source'

export interface PrompterScreenConfig {
  /** 直播大屏的成交数涨了，在提词屏上提示。默认开（没接通大屏时不提示） */
  orderAlert: { enabled: boolean }
  /** 接入 OBS 的画面。默认关 */
  obs: {
    enabled: boolean
    mode: ObsPictureMode
    /** mode 为 source 时看哪个场景或来源的名字；空字符串 = 跟着 OBS 现在的节目场景 */
    source: string
    /** mode 为 source 时每秒最多要几张，见 OBS_PICTURE_FPS */
    fps: number
  }
  /** 中控给主播发消息的预设。没有这一项 = 用 DEFAULT_PROMPTER_PRESETS；空数组 = 运营自己删光了 */
  messages?: { presets: PrompterPreset[] }
  /** 弹商品信息。没有这一项 = 用 DEFAULT_PRODUCT_CARD */
  productCard?: ProductCardConfig
}

export const OBS_PICTURE_FPS = { min: 2, max: 20, default: 10 } as const
export const OBS_SOURCE_NAME_MAX = 256

export const DEFAULT_PROMPTER_SCREEN: PrompterScreenConfig = {
  orderAlert: { enabled: true },
  obs: { enabled: false, mode: 'camera', source: '', fps: OBS_PICTURE_FPS.default }
}

// ───── 下单提示 ─────

/** 一次“成交数涨了”。orders 和 amountYuan 至少有一个 */
export interface OrderAlert {
  id: string
  at: number
  /** 新增几单；大屏上没有成交单数时没有 */
  orders?: number
  /** 新增成交额（元）；读不到时没有 */
  amountYuan?: number
  /** 经大屏商品行或百应原页成交数据核对的链接号，晚到时在原提示上补全 */
  cartIndexes?: number[]
}

export interface OrderAlertState {
  /**
   * off = 开关关着；noScreen = 没接通直播大屏，或刚接上还没轮到读成交数；noData = 接通了但读不到成交数，或读到的都带“万”没法盯；ready = 正在盯着
   */
  status: 'off' | 'noScreen' | 'noData' | 'ready'
  /** 大屏上现在的累计成交单数、成交额 */
  totalOrders?: number
  totalYuan?: number
  /** 本场最近的提示，新的在前，最多 ORDER_ALERT_KEEP 条 */
  recent: OrderAlert[]
  /** 大屏断过一阵、重新取了基准，中间可能有这么多单没提示到。本场内留着最近一次的，换场清掉 */
  missed?: { at: number; orders: number }
}
export const ORDER_ALERT_KEEP = 20

// ───── 当前商品资料 ─────

/** 引擎状态和商品资料分开推。序号相同也可能换了款，两边对上才显示。 */
export const explainKey = (ex: NonNullable<EngineState['currentExplain']>): string =>
  JSON.stringify([ex.cartIndex, pageProductId(ex), ex.title, ex.unverifiedSince])

/** 跟高和增高、鞋面材料和整鞋材质是不同的列，不能互相代替。 */
export function productDetails(facts: readonly ProductFact[]) {
  const values = new Map(facts.map((f) => [f.label, f.value]))
  const sole = (part: string) => {
    const value = values.get(part + '材料')
    return value && part + ' ' + value
  }
  return {
    跟高: values.get('跟高') ?? '',
    内里: ['内里材料', '内里加绒', '加绒克数'].map((label) => values.get(label)).filter(Boolean).join(' · '),
    鞋面: values.get('鞋面材料') ?? '',
    鞋底: [sole('大底'), sole('中底')].filter(Boolean).join(' · '),
    卖点: values.get('卖点') ?? ''
  }
}

export interface ScreenProduct {
  key: string
  name: string
  details: ReturnType<typeof productDetails>
  until?: number
}

// ───── OBS 画面 ─────

export interface ObsPictureStatus {
  /**
   * off = 没开；camera = 用虚拟摄像头（画面由提词屏自己打开，主进程不参与）；
   * notConnected = 没连上 OBS；sourceMissing = OBS 里没有这个场景或来源；
   * waiting = 连上了，还没收到第一张；ok = 正在收；slow = OBS 回得慢，已自动降低频率；
   * notShowing = 选的来源没在 OBS 的任何画面里显示，OBS 会停掉它的动画，要到的图是黑的或不动
   */
  state: 'off' | 'camera' | 'notConnected' | 'sourceMissing' | 'notShowing' | 'waiting' | 'ok' | 'slow'
  /** 给运营看的一句话（为什么没有画面、怎么办） */
  message?: string
  /** 现在看的是哪个场景或来源 */
  sourceName?: string
}

/** 一张画面。直接是图片文件的字节，界面用 Blob + createImageBitmap 画到 canvas 上 */
export interface ObsPictureFrame {
  at: number
  mime: string
  data: Uint8Array
}

export interface ObsSourceList {
  ok: boolean
  message?: string
  scenes: string[]
  inputs: string[]
}

export interface PrompterScreenState {
  orders: OrderAlertState
  product: ScreenProduct | null
  obs: ObsPictureStatus
}

export const PROMPTER_SCREEN_IPC = {
  /** 提词屏一打开就订阅：返回现在的全部状态，之后只往订阅过的窗口推 */
  subscribe: 'prompterScreen:subscribe',
  orders: 'prompterScreen:orders',
  product: 'prompterScreen:product',
  obsStatus: 'prompterScreen:obsStatus',
  obsFrame: 'prompterScreen:obsFrame',
  /** 提词屏上的 OBS 画面显示出来 / 收起来：没人看就不向 OBS 要图 */
  obsWatch: 'prompterScreen:obsWatch',
  /** 双击提词屏：切换全屏 */
  toggleFullScreen: 'prompterScreen:toggleFullScreen',
  /** 开播配置里选来源用 */
  obsSources: 'prompterScreen:obsSources'
} as const

/** window.wzkPrompter */
export interface PrompterScreenApi {
  subscribe(): Promise<PrompterScreenState>
  onOrders(listener: (state: OrderAlertState) => void): () => void
  onProduct?(listener: (product: ScreenProduct | null) => void): () => void
  onObsStatus(listener: (status: ObsPictureStatus) => void): () => void
  onObsFrame(listener: (frame: ObsPictureFrame) => void): () => void
  watchObs(on: boolean): void
  listObsSources(): Promise<ObsSourceList>
  toggleFullScreen(): void
  /** 中控给主播发消息。旧版主程序没有 */
  messages?: PrompterMessagesApi
  /** 弹商品信息。旧版主程序没有 */
  productCard?: ProductCardApi
}

declare global {
  interface Window {
    /** 旧版主程序配新界面（签名热更新）时可能没有，用之前先判断 */
    wzkPrompter?: PrompterScreenApi
  }
}
