/**
 * “AI 模型”一页：接口（地址、密钥）、每件事用哪个模型、让模型判断主播意思的两个开关。
 * 接口和模型名自己保存；两个开关在本场配置里，跟着顶上的“保存”走。
 */
import type { SessionConfig } from '@shared/types'
import { ModelApiPanel, useModelApiStatus } from './ModelApiPanel'

export interface AiPanelProps {
  config: SessionConfig
  onIntent: (next: NonNullable<SessionConfig['voiceIntentModel']>) => void
}

export function AiPanel(_props: AiPanelProps) {
  const [status, setStatus] = useModelApiStatus()
  return <ModelApiPanel status={status} onStatus={setStatus} />
}
