/**
 * 控制台上各种提示点了去哪、没内容时占不占位置、引擎给的原因怎么写得让人看懂。
 * 纯函数，不碰 React、不碰 window。
 */
import type { ConfigFocus, ConfigSection } from '@shared/ipc'
import type { Alert, AlertCode, TimelineRule, UpcomingItem } from '@shared/types'
import type { BackupStatus } from '../../main/backup/types'
import { statusView, type StatusView } from '../backup-config/logic'

/** 这几种告警到开播配置里能处理：点“去设置”打开哪一页。其余告警没有按钮 */
const ALERT_SECTION: Partial<Record<AlertCode, ConfigSection>> = {
  asrError: 'computer',
  backupFailed: 'computer',
  mediaPlayFailed: 'media',
  voiceJudgeDown: 'ai'
}

export function alertSection(code: AlertCode): ConfigSection | undefined {
  return ALERT_SECTION[code]
}

/** “去设置”还要指到那一页的哪一格 */
export function alertFocus(code: AlertCode): ConfigFocus | undefined {
  return code === 'voiceJudgeDown' ? 'intentModel' : undefined
}

/**
 * 引擎写进日志的原因、告警里有几个内部说法，显示时换成运营看得懂的。
 * 只换商品名里不会出现的词；口令原话、评论原文不要经过这里。
 */
export function plainText(text: string): string {
  return text
    .replace(/续弹讲解卡/g, '再弹讲解卡')
    .replace(/续弹/g, '再弹')
    .replace(/回读|回查/g, '核对')
    .replace(/F1 ?(?=功能|改成|已关闭)/g, '改价')
    .replace(/F2 ?(?=功能|改成|已关闭)/g, '讲解')
    .replace(/F3 ?(?=功能|改成|已关闭)/g, '福袋和券')
}

/** “即将执行”怎么显示：有动作列出来；没动作但脚本开着，占一行；脚本一条都没开，不占位置 */
export function upcomingMode(list: UpcomingItem[], timeline: TimelineRule[] | undefined): 'list' | 'line' | 'hidden' {
  if (list.length > 0) return 'list'
  return timeline?.some((r) => r.enabled) ? 'line' : 'hidden'
}

/**
 * 云端备份要不要展开说：正常、没开、没开播都只有一个小点；没填全、断线补传、失败才展开。
 * 已经有一条“云端备份没传上去”的告警时不重复说。
 */
export function backupNotice(status: BackupStatus | null | undefined, alerts: Pick<Alert, 'code'>[], now: number): StatusView | null {
  if (!status || alerts.some((a) => a.code === 'backupFailed')) return null
  const view = statusView(status, now)
  return view.tone === 'warn' || view.tone === 'error' ? view : null
}
