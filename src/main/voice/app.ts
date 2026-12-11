/**
 * 给主进程入口（src/main/index.ts，集成会话管）用的一行接入：
 *
 *   import { startVoiceForApp } from './voice/app'
 *   const voice = startVoiceForApp({ engine, getConfig: () => config.get() })
 *   app.on('will-quit', () => void voice?.stop())
 *
 * 选哪个识别：
 * - 环境变量 WZK_VOICE_REPLAY=<回放脚本路径>：用回放识别（不开麦克风），联调和录播回放用。
 * - 否则有 DASHSCOPE_API_KEY：阿里云 Paraformer 实时识别 + 麦克风。可选 WZK_ASR_URL、WZK_ASR_VOCABULARY_ID、WZK_ASR_MODEL、WZK_MIC_DEVICE、WZK_MIC_LABEL（麦克风设备名，例如“麦克风 (USB Audio Device)”）。
 * - 都没有：不启动语音，控制台出一条告警，其他功能照常。
 */
import { readFileSync } from 'node:fs'
import type { Engine } from '@shared/engine'
import type { SessionConfig } from '@shared/types'
import { createParaformerFromEnv } from './asr/paraformer'
import { createReplayAsr } from './asr/replay'
import { createElectronMicSource } from './electronMic'
import { createVoice, type Voice, type VoiceEvent } from './index'

export interface AppVoiceOptions {
  engine: Engine
  getConfig: () => SessionConfig
  env?: Record<string, string | undefined>
  onEvent?: (event: VoiceEvent) => void
}

const devLog = (event: VoiceEvent): void => {
  if (event.type === 'result') return
  console.log('[voice]', JSON.stringify(event))
}

export function startVoiceForApp(options: AppVoiceOptions): Voice | null {
  const env = options.env ?? process.env
  const onEvent = options.onEvent ?? (env['ELECTRON_RENDERER_URL'] ? devLog : undefined)
  const replayPath = env['WZK_VOICE_REPLAY']
  let voice: Voice
  if (replayPath) {
    voice = createVoice({ ...options, onEvent, provider: createReplayAsr({ script: readFileSync(replayPath, 'utf8') }) })
  } else {
    const provider = createParaformerFromEnv(env)
    if (!provider) {
      options.engine.raiseAlert({ code: 'other', feature: 'F2', message: '没有配置语音识别密钥（DASHSCOPE_API_KEY），语音口令不可用' })
      return null
    }
    voice = createVoice({ ...options, onEvent, provider, mic: createElectronMicSource(), device: { deviceId: env['WZK_MIC_DEVICE'] || undefined, label: env['WZK_MIC_LABEL'] || undefined } })
  }
  void voice.start().catch((err) => {
    options.engine.raiseAlert({ code: 'other', feature: 'F2', message: `语音启动失败：${String(err)}` })
  })
  return voice
}
