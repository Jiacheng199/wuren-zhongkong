/** 别的页上显示的一行模型状态：填好了说用的哪个，没填好说缺什么 */
import type { ModelApiStatus, ModelPurpose } from '@shared/types'
import { modelFor, purposeReady } from './aiLogic'

/** null：还没读到 */
export function modelApiLine(status: ModelApiStatus | null | 'unavailable', purpose: ModelPurpose): { ready: boolean; text: string } | null {
  if (status === null) return null
  if (status === 'unavailable') return { ready: false, text: '这里读不到模型设置' }
  if (purposeReady(status, purpose)) return { ready: true, text: `已经填好，用的是 ${modelFor(purpose, status)}` }
  if (status.source === 'none' || !status.url) return { ready: false, text: '还没填模型接口' }
  if (!status.hasKey) return { ready: false, text: '模型接口还没填密钥' }
  return { ready: false, text: '还没选用哪个模型' }
}
