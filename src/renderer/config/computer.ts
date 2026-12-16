/** “这台电脑”一页的判断和文字：开关存的是什么、现在生效的是什么、要不要重开。纯函数，不碰 DOM。 */
import type { AppSettingsStatus } from '@shared/types'

export type Tone = 'ok' | 'warn' | 'error' | 'muted'
export type Note = { kind: 'ok' | 'warn' | 'error'; text: string }

/**
 * “允许软件在百应页面上操作”下面那句话。开关显示的是存下来的设置，这里写现在实际会怎样；
 * 两个不一样时把原因写出来：要么改了还没重开，要么是开发版启动时另外放开的。
 */
export function pageActionsView(s: AppSettingsStatus, devBuild = false): { tone: Tone; now: string; why: string } {
  const now = s.pageActionsActive ? '现在会在页面上操作' : '现在是只读'
  if (s.allowPageActions && s.pageActionsActive) return { tone: 'ok', now, why: '你点“确认”的动作会真的执行。' }
  if (s.allowPageActions) return { tone: 'warn', now, why: '开关已经打开，重开软件后才会操作页面。在那之前点“确认”不会有动作。' }
  if (!s.pageActionsActive) return { tone: 'warn', now, why: '软件只提示，点“确认”也不会有动作。' }
  // 关着却在操作。安装版只有一种可能：这次打开软件以后才关的
  if (s.needsRestart && !devBuild) return { tone: 'warn', now, why: '开关已经关掉，重开软件后才变成只读。' }
  return { tone: 'warn', now, why: '开关是关的，但这次运行的是开发版，启动时另外放开了操作，所以和开关不一样。安装版只看这个开关。' }
}

/** “百应页面放进独立窗口”折叠标题旁边的字 */
export function pageWindowSummary(s: AppSettingsStatus): string {
  const saved = s.pageWindow === true
  const active = s.pageWindowActive === true
  const now = active ? '现在：独立窗口' : '现在：嵌在左边'
  if (saved === active) return now
  if (s.needsRestart) return `${now}，重开后改成${saved ? '独立窗口' : '嵌在左边'}`
  return `${now}（开发版启动时另外设的）`
}

/** 语音服务密钥现在怎样 */
export function asrKeyView(source: AppSettingsStatus['asrKeySource']): { tone: Tone; text: string } {
  if (source === 'saved') return { tone: 'ok', text: '已填写' }
  if (source === 'env') return { tone: 'muted', text: '没填，用的是开发版自带的' }
  return { tone: 'warn', text: '还没填' }
}

/** 重开前的提醒：没保存的会丢（重开时不再问）、重开后是已暂停 */
export function restartWarning(liveNow: boolean | undefined): string {
  return `${liveNow ? '正在直播：' : ''}重开后是“已暂停”，要手动恢复；还没保存的修改会丢，先点“保存”。`
}

export const CLEAR_ASR_KEY_CONFIRM = '清除已保存的语音服务密钥？清除后语音识别和文字合成都用不了（重开软件后生效）。“AI 模型”如果也在用它，同样会用不了。'
