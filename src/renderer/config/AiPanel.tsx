/**
 * “AI 模型”一页：接口（地址、密钥）、每件事用哪个模型、让模型判断主播意思的两个开关。
 * 接口和模型名自己保存；两个开关在本场配置里，跟着顶上的“保存”走。
 */
import { useEffect, useRef } from 'react'
import type { SessionConfig } from '@shared/types'
import { MEDIA_INTENT_CONFIRM, nextIntent, purposeReady } from './aiLogic'
import { Section, Toggle } from './fields'
import { INTENT_MODEL_CONFIRM, confirmToEnable } from './logic'
import { ModelApiPanel, useModelApiStatus } from './ModelApiPanel'
import { UsagePanel } from './UsagePanel'
import './ai.css'

export interface AiPanelProps {
  config: SessionConfig
  onIntent: (next: NonNullable<SessionConfig['voiceIntentModel']>) => void
  /** 这一页现在看不看得见，默认看得见。外面一直挂着、只是隐藏时用：重新看见会再读一次状态，不动没保存的修改 */
  active?: boolean
  /** 接口和模型有没有没保存的修改；变了才回调，卸载时回调 false。两个开关不算，它们跟着顶上的“保存”走 */
  onDirtyChange?: (dirty: boolean) => void
  /** 控制台告警点“去设置”过来的：每次加一，滚到判断口令用的模型那一格并亮一下 */
  focus?: number
}

export function AiPanel({ config, onIntent, active = true, onDirtyChange, focus }: AiPanelProps) {
  const [status, setStatus] = useModelApiStatus()
  const available = status !== 'unavailable'
  const wasActive = useRef(true) // 第一次由 useModelApiStatus 自己读
  useEffect(() => {
    const back = active && !wasActive.current
    wasActive.current = active
    if (!back || !available) return
    let alive = true
    window.wzk.getModelApi().then(
      (s) => alive && setStatus(s),
      () => undefined
    )
    return () => {
      alive = false
    }
  }, [active, available, setStatus])
  const intent = config.voiceIntentModel
  const notReady = status !== null && status !== 'unavailable' && !purposeReady(status, 'intent')
  const inactive = (on: boolean) => notReady && <span className={on ? 'ai-inactive warn' : 'ai-inactive'}>{on ? '接口或模型还没配好，现在不会生效' : '接口或模型还没配好，打开了也不会生效'}</span>

  return (
    <>
      <UsagePanel active={active} />
      <ModelApiPanel status={status} onStatus={setStatus} active={active} onDirtyChange={onDirtyChange} focus={focus} />
      <Section title="让模型判断主播的真实意思" hint="用的是上面“判断口令和播素材”选的模型。改了这两个开关，要点顶上的“保存”才生效。模型没答上来时，按原来的规则走。">
        <Toggle
          label="讲解口令"
          desc={
            <>
              “感谢下单 8 号链接”这种话，不会切到 8 号
              {inactive(intent?.enabled === true)}
            </>
          }
          checked={intent?.enabled === true}
          onChange={(next) => {
            if (confirmToEnable(next, () => window.confirm(INTENT_MODEL_CONFIRM))) onIntent(nextIntent(intent, { enabled: next }))
          }}
        />
        <Toggle
          label="播素材"
          desc={
            <>
              说到了触发词，但不是真的要播，就不播
              {inactive(intent?.media === true)}
            </>
          }
          checked={intent?.media === true}
          onChange={(next) => {
            if (confirmToEnable(next, () => window.confirm(MEDIA_INTENT_CONFIRM))) onIntent(nextIntent(intent, { media: next }))
          }}
        />
      </Section>
    </>
  )
}
