/**
 * 给主进程入口（src/main/index.ts，集成会话管）用的一行接入：
 *
 *   import { startVoiceForApp } from './voice/app'
 *   const voice = startVoiceForApp({ engine, getConfig: () => config.get() })
 *   app.on('will-quit', () => void voice?.stop())   // stop() 不会抛错
 *
 * 选哪个识别：
 * - 环境变量 WZK_VOICE_REPLAY=<回放脚本路径>：用回放识别（不开麦克风），联调和录播回放用。
 * - 否则有 DASHSCOPE_API_KEY：百炼实时识别 + 麦克风。可选 WZK_ASR_URL、WZK_ASR_VOCABULARY_ID、WZK_ASR_MODEL、WZK_MIC_DEVICE、WZK_MIC_LABEL（麦克风设备名，例如“麦克风 (USB Audio Device)”）。
 * - 都没有：不启动语音，控制台出一条告警，其他功能照常。
 * 安装版不认 WZK_VOICE_REPLAY，WZK_ASR_URL 只认阿里云地址（见 devEnv.ts）。
 */
import { readFileSync } from 'node:fs'
import { app } from 'electron'
import type { Engine, LogStore } from '@shared/engine'
import type { SessionConfig } from '@shared/types'
import { createParaformerFromEnv, type AsrUsage } from './asr/paraformer'
import { createReplayAsr } from './asr/replay'
import { filterEnv } from './devEnv'
import { createElectronMicSource } from './electronMic'
import { createVoice, type FinalSentence, type IntentJudgeOptions, type Voice, type VoiceEvent } from './index'

export interface AppVoiceOptions {
  engine: Engine
  asrModel?: string
  getConfig: () => SessionConfig
  env?: Record<string, string | undefined>
  onEvent?: (event: VoiceEvent) => void
  /** 是不是安装版，默认读 app.isPackaged。安装版不认只该开发时生效的环境变量（见 devEnv.ts） */
  isPackaged?: boolean
  /** 返回 true 时不提交讲解口令（素材播放和回声保护期），见 VoiceOptions.shouldIgnoreCommands */
  shouldIgnoreCommands?: () => boolean
  /**
   * 在不在直播：engine.getState().liveStartedAt !== undefined。没开播不连百炼语音识别、不上传音频，开播后马上连，下播断开。
   * 回放识别（WZK_VOICE_REPLAY）不管这个。不传按一直在直播
   */
  isLive?: () => boolean
  /** 发给识别服务的音频时长（记用量）。回放识别不发音频，不报 */
  onUsage?: (usage: AsrUsage) => void
  /** 口令复核模型，见 VoiceOptions.intentJudge。不传就只按规则 */
  intentJudge?: IntentJudgeOptions
  /** 每句话的最终结果（话术记录用），见 VoiceOptions.onFinalSentence */
  onFinalSentence?: (sentence: FinalSentence) => void
  /** 可选：将未进入引擎的关键口令复核/拦截线索写入脱敏操作日志 */
  logStore?: Pick<LogStore, 'append'>
}

const devLog = (event: VoiceEvent): void => {
  if (event.type === 'result') return
  console.log('[voice]', JSON.stringify(event))
}

export function startVoiceForApp(options: AppVoiceOptions): Voice | null {
  const isPackaged = options.isPackaged ?? app.isPackaged
  const { env, ignored } = filterEnv(options.env ?? process.env, isPackaged)
  if (ignored.length > 0) console.warn(`[voice] 安装版不认这些环境变量，已忽略：${ignored.join('、')}`)
  const onEvent = options.onEvent ?? (!isPackaged ? devLog : undefined)
  const replayPath = env['WZK_VOICE_REPLAY']
  let voice: Voice
  if (replayPath) {
    let script: string
    try {
      script = readFileSync(replayPath, 'utf8')
    } catch (err) {
      options.engine.raiseAlert({ code: 'asrError', feature: 'F2', message: `回放脚本读不了：${replayPath}（${err instanceof Error ? err.message : String(err)}）` })
      return null
    }
    voice = createVoice({ ...options, onEvent, provider: createReplayAsr({ script }) })
  } else {
    const provider = createParaformerFromEnv(env, options.onUsage)
    if (!provider) {
      // 没有密钥：到这里为止没建麦克风来源、没开采集窗口、没建任何网络连接
      options.engine.raiseAlert({ code: 'asrError', feature: 'F2', message: '还没填语音服务的密钥，听不到口令。到“开播配置 → 这台电脑”里填，再重开软件' })
      return null
    }
    voice = createVoice({ ...options, onEvent, provider, mic: createElectronMicSource({ isPackaged }), device: { deviceId: env['WZK_MIC_DEVICE'] || undefined, label: env['WZK_MIC_LABEL'] || undefined } })
  }
  voice.start().catch((err: unknown) => {
    try {
      options.engine.raiseAlert({ code: 'asrError', feature: 'F2', message: `语音启动失败：${err instanceof Error ? err.message : String(err)}` })
    } catch {
      // 告警本身出错也不能变成没人接的异常
    }
  })
  return voice
}
