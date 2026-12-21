/**
 * 控制台“后台运行”引导条的纯视图模型。
 * 根据是否开播、是否只读以及主窗内嵌百应页的脱敏后台状态，决定是否提示以及提示什么。
 * 纯函数，不碰 React、不碰 window。
 */
import type { BackgroundWorkState } from '@shared/types'

export interface BackgroundGuideView {
  tone: 'warn' | 'info'
  title: string
  detail: string
  /** 有值时渲染一键按钮（如“开启后台运行”或“返回浏览页”） */
  actionLabel?: string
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
          actionLabel: '返回浏览页'
        }
      }
      return {
        tone: 'warn',
        title: '原百应页当前在前台，软件不会直接点击',
        detail: background.canEnterBrowse
          ? '这不是账号异常：为避免抢鼠标和遮挡，请点右侧“开启后台运行”，并在左侧顶部点一次“确认同一场”（或切到其他标签页）。'
          : '这不是账号异常：等待百应直播页加载稳定后，可在顶部点“后台运行”或切到其他标签页后再操作。',
        actionLabel: background.canEnterBrowse ? '开启后台运行' : undefined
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
        detail: '核对完成后即可在操作台直接点讲解和自动续弹。'
      }
    case 'paused':
      return {
        tone: 'warn',
        title: '后台同场核验已暂停',
        detail: '请关闭左侧“直播浏览”标签或返回原页核对后，再重新开启后台运行。'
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
