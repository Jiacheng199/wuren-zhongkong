/**
 * 开播配置“规则与界面热更新”纯视图模型：文案格式化、按钮可用性判断与灰度分组预设。
 * 不碰 DOM 或 IPC，方便单元测试。
 */
import type { HotfixStatus, HotfixTrackStatus } from '@shared/hotfix'
import { agoText } from './update'

export interface HotfixChannelPreset {
  readonly value: string
  readonly label: string
}

/** 常用灰度分组预设 */
export const HOTFIX_CHANNEL_PRESETS: readonly HotfixChannelPreset[] = [
  { value: 'stable', label: '正式 (stable)' },
  { value: 'canary', label: '灰测 (canary)' },
  { value: 'shop-2', label: '二店测试 (shop-2)' }
] as const

export const CUSTOM_CHANNEL_VALUE = '__custom__'

export const HOTFIX_ROLLBACK_CONFIRM_TEXT =
  '确定将百应读取规则和前端界面全部回退到安装包内置版吗？这会清理本地暂存的热更新版本。'

const CHANNEL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/

/** 判断单个轨道是否存在与当前生效版本不同的待应用暂存版本 */
export function hasStagedHotfixVersion(track: HotfixTrackStatus): boolean {
  return Boolean(track.stagedVersion && track.stagedVersion !== track.activeVersion)
}

export interface FormattedHotfixTrack {
  badge: string
  detail: string
  hasStaged: boolean
  isHotfix: boolean
}

/** 格式化单条热更新轨道（百应读取规则 / 前端界面）的徽章与详情文案 */
export function formatHotfixTrack(label: string, track: HotfixTrackStatus, now = Date.now()): FormattedHotfixTrack {
  const isHotfix = track.activeSource === 'hotfix'
  const badge = isHotfix ? `热更新 ${track.activeVersion}` : `内置版 ${track.activeVersion}`
  const hasStaged = hasStagedHotfixVersion(track)

  const parts: string[] = [label]
  if (hasStaged) parts.push(`待应用版本 ${track.stagedVersion}`)
  if (track.lastCheckedAt !== undefined) {
    parts.push(`最近检查：${agoText(track.lastCheckedAt, now)}`)
  } else {
    parts.push('尚未检查')
  }
  if (track.blacklistedCount && track.blacklistedCount > 0) {
    parts.push(`已自动拦截 ${track.blacklistedCount} 个异常版本并回落内置`)
  }
  if (track.lastError) {
    parts.push(`错误：${track.lastError}`)
  }

  return {
    badge,
    detail: parts.join(' · '),
    hasStaged,
    isHotfix
  }
}

/** 能否点击“应用暂存热更新”：规则或 UI 有待应用暂存版本且当前未在直播 */
export function canApplyHotfix(status: HotfixStatus | null): boolean {
  if (!status || status.liveNow) return false
  return hasStagedHotfixVersion(status.rules) || hasStagedHotfixVersion(status.ui)
}

/** “应用暂存热更新”被禁用时给运营看的原因 */
export function applyHotfixDisabledReason(status: HotfixStatus | null): string | undefined {
  if (!status) return '正在读取热更新状态'
  if (status.liveNow) return '正在直播中，禁止应用热更新以免刷新页面中断直播'
  if (!hasStagedHotfixVersion(status.rules) && !hasStagedHotfixVersion(status.ui)) {
    return '当前没有待应用的暂存版本'
  }
  return undefined
}

/** 能否点击“一键回退内置版”：规则或 UI 任一处于热更新生效态或存在暂存版本 */
export function canRollbackHotfix(status: HotfixStatus | null): boolean {
  if (!status) return false
  const trackRollbackable = (t: HotfixTrackStatus): boolean => t.activeSource === 'hotfix' || Boolean(t.stagedVersion)
  return trackRollbackable(status.rules) || trackRollbackable(status.ui)
}

/** 判断分组值是否属于常用预设 */
export function isPresetHotfixChannel(channel: string): boolean {
  return HOTFIX_CHANNEL_PRESETS.some((p) => p.value === channel)
}

/** 规范化并校验灰度分组短标识；非法时返回空字符串 */
export function normalizeHotfixChannel(raw: string): string {
  const trimmed = raw.trim()
  return CHANNEL_ID_RE.test(trimmed) ? trimmed : ''
}
