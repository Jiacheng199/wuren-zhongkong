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
      actionLabel: '返回浏览页',
      actionKind: 'enter'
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
      actionLabel: '开启后台运行',
      actionKind: 'enter'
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
      actionLabel: undefined,
      actionKind: undefined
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

  it('checking：info 提示正在核对同场状态，加载/等待阶段给出安抚文案', () => {
    expect(backgroundGuideView({ live: true, readOnly: false, background: bg({ phase: 'checking' }) })).toEqual({
      tone: 'info',
      title: '正在核对同场状态…',
      detail: '核对完成后即可在操作台直接点讲解和自动续弹。'
    })
    expect(backgroundGuideView({ live: true, readOnly: false, background: bg({ phase: 'checking', probeStage: 'ok' }) })).toEqual({
      tone: 'info',
      title: '正在核对同场状态…',
      detail: '核对完成后即可在操作台直接点讲解和自动续弹。'
    })
    for (const probeStage of ['mainFrameLoading', 'notLiveYet', 'waitingReady', 'rulesPending'] as const) {
      expect(backgroundGuideView({ live: true, readOnly: false, background: bg({ phase: 'checking', probeStage }) })).toEqual({
        tone: 'info',
        title: '正在核对同场状态…',
        detail: '百应浏览页正在加载并核对同场状态，请稍候；核对完成后即可直接点讲解和自动续弹。'
      })
    }
  })

  it('paused 无浏览副本：warn 提示核对原页后点恢复，不提供按钮', () => {
    expect(backgroundGuideView({ live: true, readOnly: false, background: bg({ phase: 'paused', hasBrowseCopy: false }) })).toEqual({
      tone: 'warn',
      title: '后台同场核验已暂停',
      detail: '请核对左侧百应页面后点“恢复”，再开启后台运行。'
    })
  })

  it('paused 有浏览副本：提供“关闭浏览页返回原页”按钮并按 probeStage 提示', () => {
    const base = {
      tone: 'warn' as const,
      title: '后台同场核验已暂停',
      actionLabel: '关闭浏览页返回原页',
      actionKind: 'close' as const
    }

    for (const probeStage of ['mainFrameLoading', 'homeLoading'] as const) {
      expect(backgroundGuideView({ live: true, readOnly: false, background: bg({ phase: 'paused', hasBrowseCopy: true, probeStage }) })).toEqual({
        ...base,
        detail: '页面资源加载较慢，已暂停核验。请点右侧“关闭浏览页返回原页”清理后，再重新开启后台运行。'
      })
    }
    for (const probeStage of ['waitingReady', 'rulesPending'] as const) {
      expect(backgroundGuideView({ live: true, readOnly: false, background: bg({ phase: 'paused', hasBrowseCopy: true, probeStage }) })).toEqual({
        ...base,
        detail: '浏览页尚未完成响应，已暂停核验。请点右侧“关闭浏览页返回原页”清理后，再重新开启后台运行。'
      })
    }
    expect(backgroundGuideView({ live: true, readOnly: false, background: bg({ phase: 'paused', hasBrowseCopy: true, probeStage: 'notLiveYet' }) })).toEqual({
      ...base,
      detail: '浏览页暂未读到“直播中”状态，已暂停核验。请点右侧“关闭浏览页返回原页”核对原页后，再重新开启后台运行。'
    })
    for (const probeStage of ['loginPage', 'pageOther', 'urlMismatch'] as const) {
      expect(backgroundGuideView({ live: true, readOnly: false, background: bg({ phase: 'paused', hasBrowseCopy: true, probeStage }) })).toEqual({
        ...base,
        detail: '浏览页地址或登录状态与原页不一致，已暂停核验。请点右侧“关闭浏览页返回原页”核对原页后，再重新开启后台运行。'
      })
    }
    for (const probeStage of [undefined, 'syncMismatch', 'browsingFlagMissing'] as const) {
      expect(backgroundGuideView({ live: true, readOnly: false, background: bg({ phase: 'paused', hasBrowseCopy: true, probeStage }) })).toEqual({
        ...base,
        detail: '请点右侧“关闭浏览页返回原页”清理旧浏览页并核对原页后，再重新开启后台运行。'
      })
    }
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
