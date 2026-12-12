/**
 * 真实合成一次（默认跳过）。手动跑：
 *   WZK_TTS_LIVE=1 DASHSCOPE_API_KEY=… npx vitest run src/main/media/tts.live.test.ts
 * 合成结果写到 WZK_TTS_LIVE_OUT 指的目录（不填不写）。不打印密钥。
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { synthesizeSpeech, ttsConfigFromEnv } from './tts'
import { TTS_VOICES } from './types'

const live = process.env['WZK_TTS_LIVE'] === '1'

describe.skipIf(!live)('真实语音合成', () => {
  for (const v of TTS_VOICES) {
    it(`合成“已备注加急”：${v.label}`, async () => {
      const cfg = ttsConfigFromEnv(process.env)
      expect(cfg.available).toBe(true)
      const t0 = Date.now()
      const audio = await synthesizeSpeech({ apiKey: cfg.apiKey!, text: '已备注加急', voice: v.id, model: cfg.model, url: cfg.url })
      const ms = Date.now() - t0
      console.log(`[tts] ${v.id} ${audio.length} 字节，用时 ${ms} 毫秒，开头 ${audio.subarray(0, 3).toString('hex')}`)
      expect(audio.length).toBeGreaterThan(1000)
      const out = process.env['WZK_TTS_LIVE_OUT']
      if (out) writeFileSync(join(out, `${v.id}.mp3`), audio)
    }, 30_000)
  }
})
