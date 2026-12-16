/**
 * “AI 模型”一页：接口（地址、密钥）、每件事用哪个模型、让模型判断主播意思的两个开关。
 * 接口和模型名自己保存；两个开关在本场配置里，跟着顶上的“保存”走。
 */
import type { SessionConfig } from '@shared/types'
import { MEDIA_INTENT_CONFIRM, nextIntent, purposeReady } from './aiLogic'
import { Section, Toggle } from './fields'
import { INTENT_MODEL_CONFIRM, confirmToEnable } from './logic'
import { ModelApiPanel, useModelApiStatus } from './ModelApiPanel'
import './ai.css'

export interface AiPanelProps {
  config: SessionConfig
  onIntent: (next: NonNullable<SessionConfig['voiceIntentModel']>) => void
}

export function AiPanel({ config, onIntent }: AiPanelProps) {
  const [status, setStatus] = useModelApiStatus()
  const intent = config.voiceIntentModel
  const notReady = status !== null && status !== 'unavailable' && !purposeReady(status, 'intent')
  const inactive = (on: boolean) => notReady && <span className={on ? 'ai-inactive warn' : 'ai-inactive'}>{on ? '接口或模型还没配好，现在不会生效' : '接口或模型还没配好，打开了也不会生效'}</span>

  return (
    <>
      <ModelApiPanel status={status} onStatus={setStatus} />
      <Section title="让模型判断主播的真实意思" hint="改了这两个开关，要点顶上的“保存”才生效。模型没答上来时，按原来的规则走。">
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
