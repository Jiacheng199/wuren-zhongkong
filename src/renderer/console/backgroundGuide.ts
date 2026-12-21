/**
 * 控制台“后台运行”引导条的纯视图模型。
 * 根据是否开播、是否只读以及主窗内嵌百应页的脱敏后台状态，决定是否提示以及提示什么。
 * 纯函数，不碰 React、不碰 window。
 */
import type { BackgroundWorkState, BrowseProbeStage } from '@shared/types'

export interface BackgroundGuideView {
  tone: 'warn' | 'info'
  title: string
  detail: string
  /** 有值时渲染一键按钮（如“开启后台运行”“返回浏览页”或“关闭浏览页返回原页”） */
  actionLabel?: string
  /** 按钮动作类型：enter = 开启/返回浏览页，close = 关闭浏览页返回原页 */
  actionKind?: 'enter' | 'close'
}

function pausedBrowseCopyDetail(stage?: BrowseProbeStage): string {
  switch (stage) {
    case 'mainFrameLoading':
    case 'homeLoading':
      return '页面资源加载较慢，已暂停核验。请点右侧“关闭浏览页返回原页”清理后，再重新开启后台运行。'
    case 'waitingReady':
    case 'rulesPending':
      return '浏览页尚未完成响应，已暂停核验。请点右侧“关闭浏览页返回原页”清理后，再重新开启后台运行。'
    case 'notLiveYet':
      return '浏览页暂未读到“直播中”状态，已暂停核验。请点右侧“关闭浏览页返回原页”核对原页后，再重新开启后台运行。'
    case 'loginPage':
    case 'pageOther':
    case 'urlMismatch':
      return '浏览页地址或登录状态与原页不一致，已暂停核验。请点右侧“关闭浏览页返回原页”核对原页后，再重新开启后台运行。'
    default:
      return '请点右侧“关闭浏览页返回原页”清理旧浏览页并核对原页后，再重新开启后台运行。'
  }
}

function checkingDetail(stage?: BrowseProbeStage): string {
  switch (stage) {
    case 'mainFrameLoading':
    case 'notLiveYet':
    case 'waitingReady':
    case 'rulesPending':
      return '百应浏览页正在加载并核对同场状态，请稍候；核对完成后即可直接点讲解和自动续弹。'
    default:
      return '核对完成后即可在操作台直接点讲解和自动续弹。'
  }
}

export function backgroundGuideView(input: {
  live: boolean
  readOnly: boolean
  background?: BackgroundWorkState | null
}): BackgroundGuideView | null {
  const { live, readOnly, background } = input
  if (!live || readOnly || !background) return null

  switch (background.phase) {
    case 'ready':
    case 'idle':
      return null
    case 'visible':
      if (background.hasBrowseCopy) {
        return {
          tone: 'warn',
          title: '原百应页当前在前台，软件不会直接点击',
          detail: '已打开直播浏览页，切回浏览页即可继续后台讲解与自动续弹。',
          actionLabel: '返回浏览页',
          actionKind: 'enter'
        }
      }
      return {
        tone: 'warn',
        title: '原百应页当前在前台，软件不会直接点击',
        detail: background.canEnterBrowse
          ? '这不是账号异常：为避免抢鼠标和遮挡，请点右侧“开启后台运行”，并在左侧顶部点一次“确认同一场”（或切到其他标签页）。'
          : '这不是账号异常：等待百应直播页加载稳定后，可在顶部点“后台运行”或切到其他标签页后再操作。',
        actionLabel: background.canEnterBrowse ? '开启后台运行' : undefined,
        actionKind: background.canEnterBrowse ? 'enter' : undefined
      }
    case 'confirmable':
      return {
        tone: 'warn',
        title: '待确认同场',
        detail: '请对照左侧两页确认是同一场直播，然后点左侧顶部黄色栏里的“确认同一场”。'
      }
    case 'checking':
      return {
        tone: 'info',
        title: '正在核对同场状态…',
        detail: checkingDetail(background.probeStage)
      }
    case 'paused':
      if (background.hasBrowseCopy) {
        return {
          tone: 'warn',
          title: '后台同场核验已暂停',
          detail: pausedBrowseCopyDetail(background.probeStage),
          actionLabel: '关闭浏览页返回原页',
          actionKind: 'close'
        }
      }
      return {
        tone: 'warn',
        title: '后台同场核验已暂停',
        detail: '请核对左侧百应页面后点“恢复”，再开启后台运行。'
      }
    case 'focused':
      return {
        tone: 'info',
        title: '原百应页当前持有输入焦点',
        detail: '请点一下控制台空白处或切到其他标签页移开焦点后再操作。'
      }
    case 'loading':
      return {
        tone: 'info',
        title: '百应直播页正在加载中…',
        detail: '加载完成后即可开启后台运行或切页操作。'
      }
  }
}
