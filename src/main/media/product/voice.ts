/**
 * 货号素材的语音命中（S 路）。调度（controller.ts）在素材触发词都没命中时调 match：
 * - 命中“动作词 + 类型”并且现在讲解的商品有这一类的素材：返回一条现做的素材条目（id 是“product:货号|类型”，
 *   文件名是扫描时起的随机名字，本机素材服务认得），调度照普通素材的语音路径走：暂停、等模型判断、冷却（同一货号同一类）、
 *   回声保护、同一时间只播一条、开始播放，全部复用，不另起一条播放的路。
 * - 没有素材：不交给调度，自己在状态里放一条提示（给主播大屏，几秒后消失），记一条日志，不告警。暂停中只记日志、不提示。
 *
 * 轮播：说了哪一类时，同一货号同一类按文件名顺序轮着播；真播了（日志里是播完或中途停止，不是判断、不是拦下）才换下一个。
 * 没说哪一类：播文件名排第一的。
 *
 * 这里所有对外回调都包了 try/catch：主进程里没人接的异常会触发一键接管。
 */
import type { Timers } from '../controller'
import { realTimers, type MediaLogEntry, type VoiceMatch } from '../controller'
import type { CueAsrResult } from '../trigger'
import type { MediaCue, MediaCueSettings } from '../types'
import { intentLabel, matchProductIntent } from './intent'
import { linkLabel, type ProductResolution } from './resolver'
import { createProductTrigger } from './trigger'
import type { ProductHint, ProductLogInfo, ProductMediaSettings, ProductMediaType } from './types'

export interface ProductVoiceOptions {
  getSettings(): ProductMediaSettings
  /** 素材那边的设置：语音触发总开关、中间结果提前触发、素材自己说的话（防回声） */
  getCueSettings(): MediaCueSettings
  isPaused(): boolean
  resolve(type: ProductMediaType | undefined): ProductResolution
  log(entry: MediaLogEntry & { product?: ProductLogInfo }): void
  /** 提示变了（调度那边推一次状态） */
  onChange(): void
  timers?: Timers
}

export interface ProductVoice {
  /** 调度在素材触发词处理完以后调；taken：这句话已经命中了别的素材 */
  match(result: CueAsrResult, info: { guarded: boolean; taken: boolean }): VoiceMatch | null
  /** 现在要在主播大屏上显示的提示 */
  hint(): ProductHint | undefined
  /** 这条日志是货号素材的：补上哪号链接、商品 ID、货号、文件 */
  infoFor(cueId: string): ProductLogInfo | undefined
  /** 每条日志都过一下：真播了才换下一个文件 */
  onLog(entry: MediaLogEntry): void
  dispose(): void
}

export const PRODUCT_CUE_PREFIX = 'product:'

export function createProductVoice(options: ProductVoiceOptions): ProductVoice {
  const timers = options.timers ?? realTimers
  const trigger = createProductTrigger()
  const rotation = new Map<string, number>()
  /** cueId → 这次交出去的是哪个文件（真播了以后据此轮到下一个） */
  const served = new Map<string, { key: string; typed: boolean; count: number; info: ProductLogInfo }>()
  let hint: ProductHint | undefined
  let hintTimer: unknown
  let hintSeq = 0

  const safe = <T>(where: string, fn: () => T, fallback: T): T => {
    try {
      return fn()
    } catch (e) {
      console.error(`[product-media] ${where} 出错:`, e)
      return fallback
    }
  }
  const changed = (): void => safe('通知', () => options.onChange(), undefined)

  const clearHint = (): void => {
    if (hintTimer !== undefined) timers.clearTimeout(hintTimer)
    hintTimer = undefined
    hint = undefined
  }
  const showHint = (text: string, reason: ProductHint['reason'], seconds: number): void => {
    clearHint()
    const now = timers.now()
    const h: ProductHint = { id: ++hintSeq, text, at: now, until: now + seconds * 1000, reason }
    hint = h
    hintTimer = timers.setTimeout(() => {
      if (hint !== h) return
      hint = undefined
      hintTimer = undefined
      changed()
    }, seconds * 1000)
    changed()
  }

  const nameOf = (cartIndex: number | undefined, type: ProductMediaType | undefined): string => `${cartIndex !== undefined ? linkLabel(cartIndex) : '货号素材'}${type ? ` · ${type.name}` : ''}`

  return {
    match(result, info) {
      return safe(
        '货号素材匹配',
        () => {
          const pm = options.getSettings()
          if (!pm.enabled) return null
          if (info.taken) {
            trigger.taint(result.sentenceId)
            return null
          }
          const cueSettings = options.getCueSettings()
          const hit = trigger.push(result, (t) => matchProductIntent(t, pm, cueSettings.cues), { guarded: info.guarded, stableInterims: cueSettings.stableInterims })
          if (!hit) return null
          const type = hit.type
          const label = hit.type ? `${hit.actionWord}+${hit.typeWord}` : hit.actionWord
          const res = options.resolve(type)
          const at = timers.now()
          if (!res.ok) {
            const paused = options.isPaused()
            options.log({
              at,
              cueId: `${PRODUCT_CUE_PREFIX}miss`,
              name: nameOf(res.cartIndex, type),
              kind: 'video',
              origin: { type: 'voice', text: result.text, trigger: label },
              status: 'blocked',
              detail: paused ? `${intentLabel(hit)}：已暂停（一键接管中），语音不触发` : `没有素材：${res.detail}`,
              product: { ...(res.cartIndex !== undefined ? { cartIndex: res.cartIndex } : {}), ...(res.productId ? { productId: res.productId } : {}), ...(res.code ? { code: res.code } : {}), ...(type ? { type: type.name } : {}) }
            })
            if (!paused) showHint(res.hint, res.reason, pm.hintSec)
            return null
          }
          const key = `${res.code.toLowerCase()}|${type?.id ?? '*'}`
          const n = type ? (rotation.get(key) ?? 0) % res.files.length : 0
          const file = res.files[n]!
          const id = `${PRODUCT_CUE_PREFIX}${key}`
          const product: ProductLogInfo = { cartIndex: res.cartIndex, ...(res.productId ? { productId: res.productId } : {}), code: res.code, file: file.rel, ...(type ? { type: type.name } : {}) }
          served.set(id, { key, typed: !!type, count: res.files.length, info: product })
          const cue: MediaCue = {
            id,
            name: nameOf(res.cartIndex, type),
            enabled: true,
            triggers: [],
            // file 是扫描时起的名字：app 层的 resolveFile / urlFor 认得它（只认扫描到的文件）
            source: { type: file.kind, file: file.token, originalName: file.rel },
            cooldownSec: pm.cooldownSec,
            volume: pm.volume,
            ...(pm.playMode === 'obs'
              ? { playMode: 'obs' as const, obs: { scene: pm.obs.scene, mediaInput: pm.obs.mediaInput, durationSec: pm.maxPlaySec, localFile: file.path } }
              : { unknownDurationSec: pm.maxPlaySec })
          }
          // 等模型时可能换品、换表或重新扫描。按本次命中的快照核对，不能按共享的 cueId 找回后来命中的商品。
          const stillCurrent = (): boolean => {
            const settings = options.getSettings()
            if (!settings.enabled || settings.playMode !== pm.playMode || settings.folder !== pm.folder || settings.source !== pm.source) return false
            const now = options.resolve(type)
            // 同内容的多个素材名共用物理文件和令牌，只接受同一版索引里的原条目。
            return now.ok && now.cartIndex === res.cartIndex && now.productId === res.productId && now.title === res.title &&
              now.item.styleNo === res.item.styleNo && now.code === res.code && now.files.includes(file)
          }
          return { cue, trigger: label, stillCurrent }
        },
        null
      )
    },
    hint: () => hint,
    infoFor: (cueId) => (cueId.startsWith(PRODUCT_CUE_PREFIX) ? served.get(cueId)?.info : undefined),
    onLog(entry) {
      safe(
        '货号素材轮播',
        () => {
          const s = served.get(entry.cueId)
          if (!s || !s.typed || entry.judge || entry.judgeCancelled) return
          if (entry.status !== 'succeeded' && entry.status !== 'cancelled') return
          rotation.set(s.key, ((rotation.get(s.key) ?? 0) + 1) % s.count)
        },
        undefined
      )
    },
    dispose() {
      clearHint()
      trigger.reset()
    }
  }
}
