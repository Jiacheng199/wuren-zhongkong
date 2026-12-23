/**
 * 开播自检、评论助手各自在模块里定义了一份 IPC 通道名，src/shared/ipc.ts 的 IPC 里也有一份（预加载脚本用）。
 * 两边必须是同一个字符串，否则界面调不通主进程。
 */
import { describe, expect, it } from 'vitest'
import { IPC } from '@shared/ipc'
import { PRODUCT_METRICS_IPC } from '@shared/productMetrics'
import { COMMENT_IPC } from '../src/main/comments/ipc'
import { SELF_CHECK_IPC } from '../src/main/selfcheck/types'

describe('IPC 通道名对得上', () => {
  it('开播自检', () => {
    expect([IPC.selfCheckRun, IPC.selfCheckLast, IPC.selfCheckChanged]).toEqual([SELF_CHECK_IPC.run, SELF_CHECK_IPC.last, SELF_CHECK_IPC.changed])
  })
  it('评论助手', () => {
    expect([IPC.commentsGetState, IPC.commentsChanged]).toEqual([COMMENT_IPC.getState, COMMENT_IPC.stateChanged])
  })
  it('直播大屏商品排行（RD-0068）', () => {
    expect([IPC.productMetricsGetState, IPC.productMetricsChanged, IPC.openLiveScreen]).toEqual([
      PRODUCT_METRICS_IPC.getState,
      PRODUCT_METRICS_IPC.stateChanged,
      PRODUCT_METRICS_IPC.openLiveScreen
    ])
  })
})
