/**
 * 换上热更规则以后一直盯着（RD-0028）：格式对、选择器写错的规则能通过校验，读不到东西时要自己退回去。
 *
 * 判断办法：在同一个页面、同一时刻，用热更规则和换之前的规则（启动时就带着热更规则的，还有内置规则）各读一遍，只比数量。
 * - 热更规则读不到、旧规则读得到，才算热更规则坏。两份都读不到（百应真改版、页面没画完、没开播本来就没有）不算。
 * - 热更规则也读到了旧规则读不到的东西：说不准谁好，不退，只告警。
 * - 只差评论、回复框：不退，只告警。没人说话时评论本来就是 0 条，旧规则读到的可能是别处的字。
 * - 连着几次都这样才退；退过的那一版记下来不再自动装，所以不会来回换。
 */
import type { PageRules } from '@shared/adapter'
import type { RuleVitals } from '../../preload/page/protocol'

export const RULES_WATCH_MS = 5_000
/** 连着这么多次都比旧规则差才算数（头尾隔 15 秒），中间有一次不差就重新数 */
export const RULES_WATCH_STRIKES = 4

export type RulesFallback = 'previous' | 'builtin'

/** 生效中的热更规则，和它读不到页面时能退回的规则（先换之前那份，再内置） */
export interface RulesTrial {
  rules: PageRules
  fallbacks: { to: RulesFallback; rules: PageRules }[]
}

/** 只差这几样不退回 */
const WARN_ONLY = ['评论', '大部分评论', '评论回复框']
const major = (items: string[]): string[] => items.filter((x) => !WARN_ONLY.includes(x))

/** 旧规则读得到、现在的规则读不到的东西，给运营看的名字。loginTrusted = 现在的规则以前读到过中控台 */
export function lostItems(cur: RuleVitals, old: RuleVitals, loginTrusted = false): string[] {
  // 旧规则认出要登录、现在的规则当成中控台却什么都没读到：认不出登录失效。读得到东西的，是旧规则认错了
  if (old.page === 'login' && cur.page === 'liveConsole') return cur.live + cur.cart + cur.comments + cur.replyInput === 0 ? ['登录状态'] : []
  if (old.page !== 'liveConsole') return []
  if (cur.page !== 'liveConsole') {
    // 旧规则也没读到商品，说明不了问题；以前读得到中控台、现在说要登录，那是真的要登录
    if (old.cart === 0 || (cur.page === 'login' && loginTrusted)) return []
    return [cur.page === 'login' ? '登录状态' : '直播中控台页面']
  }
  // 个别行读法不一样不算，少了一半以上才算读不到（比如只认得“取消讲解”，不认得“讲解”）
  const fewer = (key: 'cart' | 'ids' | 'explain' | 'pop' | 'comments'): boolean => cur[key] * 2 < old[key]
  const lost: string[] = []
  // 讲解按钮开播才有。没有它，旧规则说的“直播中”可能是别处的字，不能当真
  if (old.live && !cur.live && (old.explain > 0 || cur.explain > 0)) lost.push('直播状态')
  if (fewer('cart')) lost.push('商品列表')
  else {
    if (fewer('ids')) lost.push('商品编号')
    if (fewer('explain')) lost.push('讲解按钮')
    // 讲解中的只该有一行：一行都读不到、或者把好几行都当成讲解中，点完回读都对不上
    if (old.explaining === 1 && cur.explaining !== 1) lost.push('讲解中的商品')
    if (fewer('pop')) lost.push('“弹出讲解卡”按钮')
  }
  // 没开播时没有评论和回复框，不比
  if (old.live || cur.live) {
    if (fewer('comments')) lost.push(cur.comments ? '大部分评论' : '评论')
    if (old.replyInput && !cur.replyInput) lost.push('评论回复框')
  }
  return lost
}

export interface RulesWatchOptions {
  /** 用着内置规则时返回 undefined，什么都不做 */
  getTrial(): RulesTrial | undefined
  tryRules(rules: PageRules[]): Promise<RuleVitals[]>
  /** 有动作正在执行：等它做完再退 */
  isBusy(): boolean
  onBroken(to: RulesFallback, lost: string[]): void
  /** 有的读不到、有的比旧规则多读到，或者只差评论、回复框：不退，告诉人看一眼（每份规则只说一次） */
  onWarn(lost: string[], gained: string[]): void
}

export interface RulesWatch {
  start(): void
  stop(): void
  /** 看一次（平时由定时器调） */
  tick(): Promise<void>
}

export function createRulesWatch(options: RulesWatchOptions): RulesWatch {
  let timer: ReturnType<typeof setInterval> | undefined
  let watching: PageRules | undefined
  let asking = false
  let verdict: 'broken' | 'warn' | undefined
  let strikes = 0
  let consoleSeen = false
  let warned = false

  const tick = async (): Promise<void> => {
    const trial = options.getTrial()
    if (trial?.rules !== watching) {
      watching = trial?.rules
      verdict = undefined
      strikes = 0
      consoleSeen = false
      warned = false
    }
    if (!trial || asking) return
    asking = true
    try {
      const [cur, ...olds] = await options.tryRules([trial.rules, ...trial.fallbacks.map((f) => f.rules)])
      // 等页面回答的时候规则可能已经换了
      if (!cur || options.getTrial()?.rules !== trial.rules) return
      if (cur.page === 'liveConsole') consoleSeen = true
      const worse = trial.fallbacks
        .map((f, i) => ({ to: f.to, lost: lostItems(cur, olds[i]!, consoleSeen), gained: lostItems(olds[i]!, cur) }))
        .filter((x) => x.lost.length > 0)
      const broken = worse.find((x) => major(x.lost).length > 0 && major(x.gained).length === 0)
      const found = broken ?? worse[0]
      const next = broken ? 'broken' : found ? 'warn' : undefined
      strikes = next === verdict ? strikes + 1 : 1
      verdict = next
      if (!found || strikes < RULES_WATCH_STRIKES) return
      if (next === 'broken') {
        if (!options.isBusy()) options.onBroken(found.to, found.lost)
      } else if (!warned) {
        warned = true
        options.onWarn(found.lost, found.gained)
      }
    } catch {
      // 页面没回答（正在加载、刚崩）：不能算规则坏，重新数
      verdict = undefined
      strikes = 0
    } finally {
      asking = false
    }
  }

  return {
    tick,
    start() {
      timer ??= setInterval(() => void tick(), RULES_WATCH_MS)
      timer.unref?.()
    },
    stop() {
      clearInterval(timer)
      timer = undefined
    }
  }
}
