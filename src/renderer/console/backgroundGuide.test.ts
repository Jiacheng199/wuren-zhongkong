import { describe, expect, it } from 'vitest'
import type { BackgroundWorkState } from '@shared/types'
import { backgroundGuideView } from './backgroundGuide'

const bg = (patch: Partial<BackgroundWorkState>): BackgroundWorkState => ({
  phase: 'visible',
  canEnterBrowse: false,
  hasBrowseCopy: false,
  ...patch
})

describe('后台运行引导条视图模型', () => {
  it('未开播、只读模式、无状态、ready 或 idle 时返回 null', () => {
    const visible = bg({ phase: 'visible', canEnterBrowse: true })
    expect(backgroundGuideView({ live: false, readOnly: false, background: visible })).toBeNull()
    expect(backgroundGuideView({ live: true, readOnly: true, background: visible })).toBeNull()
    expect(backgroundGuideView({ live: true, readOnly: false, background: undefined })).toBeNull()
    expect(backgroundGuideView({ live: true, readOnly: false, background: null })).toBeNull()
    expect(backgroundGuideView({ live: true, readOnly: false, background: bg({ phase: 'ready' }) })).toBeNull()
    expect(backgroundGuideView({ live: true, readOnly: false, background: bg({ phase: 'idle' }) })).toBeNull()
  })

  it('visible 且已有浏览副本：提示切回浏览页并提供“返回浏览页”按钮', () => {
    expect(
      backgroundGuideView({
        live: true,
        readOnly: false,
        background: bg({ phase: 'visible', hasBrowseCopy: true, canEnterBrowse: true })
      })
    ).toEqual({
      tone: 'warn',
      title: '原百应页当前在前台，软件不会直接点击',
      detail: '已打开直播浏览页，切回浏览页即可继续后台讲解与自动续弹。',
      actionLabel: '返回浏览页'
    })
  })

  it('visible 无浏览副本且可开启：说明这不是账号异常并提供“开启后台运行”按钮', () => {
    const view = backgroundGuideView({
      live: true,
      readOnly: false,
      background: bg({ phase: 'visible', hasBrowseCopy: false, canEnterBrowse: true })
    })
    expect(view).toEqual({
      tone: 'warn',
      title: '原百应页当前在前台，软件不会直接点击',
      detail: '这不是账号异常：为避免抢鼠标和遮挡，请点右侧“开启后台运行”，并在左侧顶部点一次“确认同一场”（或切到其他标签页）。',
      actionLabel: '开启后台运行'
    })
    expect(view?.detail).toContain('这不是账号异常')
  })

  it('visible 无浏览副本且暂不可开启：说明这不是账号异常且不提供按钮', () => {
    const view = backgroundGuideView({
      live: true,
      readOnly: false,
      background: bg({ phase: 'visible', hasBrowseCopy: false, canEnterBrowse: false })
    })
    expect(view).toEqual({
      tone: 'warn',
      title: '原百应页当前在前台，软件不会直接点击',
      detail: '这不是账号异常：等待百应直播页加载稳定后，可在顶部点“后台运行”或切到其他标签页后再操作。',
      actionLabel: undefined
    })
    expect(view?.detail).toContain('这不是账号异常')
  })

  it('confirmable：提示对照左侧两页确认同一场', () => {
    expect(backgroundGuideView({ live: true, readOnly: false, background: bg({ phase: 'confirmable' }) })).toEqual({
      tone: 'warn',
      title: '待确认同场',
      detail: '请对照左侧两页确认是同一场直播，然后点左侧顶部黄色栏里的“确认同一场”。'
    })
  })

  it('checking：info 提示正在核对同场状态', () => {
    expect(backgroundGuideView({ live: true, readOnly: false, background: bg({ phase: 'checking' }) })).toEqual({
      tone: 'info',
      title: '正在核对同场状态…',
      detail: '核对完成后即可在操作台直接点讲解和自动续弹。'
    })
  })

  it('paused：warn 提示后台同场核验已暂停', () => {
    expect(backgroundGuideView({ live: true, readOnly: false, background: bg({ phase: 'paused' }) })).toEqual({
      tone: 'warn',
      title: '后台同场核验已暂停',
      detail: '请关闭左侧“直播浏览”标签或返回原页核对后，再重新开启后台运行。'
    })
  })

  it('focused：info 提示原百应页当前持有输入焦点', () => {
    expect(backgroundGuideView({ live: true, readOnly: false, background: bg({ phase: 'focused' }) })).toEqual({
      tone: 'info',
      title: '原百应页当前持有输入焦点',
      detail: '请点一下控制台空白处或切到其他标签页移开焦点后再操作。'
    })
  })

  it('loading：info 提示百应直播页正在加载中', () => {
    expect(backgroundGuideView({ live: true, readOnly: false, background: bg({ phase: 'loading' }) })).toEqual({
      tone: 'info',
      title: '百应直播页正在加载中…',
      detail: '加载完成后即可开启后台运行或切页操作。'
    })
  })
})
