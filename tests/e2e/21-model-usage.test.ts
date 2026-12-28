import { mkdtempSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { usageMeter } from '../../src/main/admin/usage'
import { launchApp, until } from './app'
import { enabled, mockConfig, requireBuild } from './kit'

describe.skipIf(!enabled)('联调：AI 模型用量与费用', () => {
  it('本机历史经 IPC 显示，切换维度和日期，刷新后计入本次模拟连接测试', async () => {
    requireBuild()
    const dataRoot = mkdtempSync(join(tmpdir(), 'wzk-e2e-'))
    const dir = join(dataRoot, 'user-data')
    mkdirSync(dir)
    const meter = usageMeter(dir)
    const days = meter.recent().days
    const sample = { prompt_tokens: 600, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 0 } }
    const date = (i: number) => vi.setSystemTime(new Date(days.at(i) + 'T00:00:00+08:00'))
    vi.useFakeTimers()
    try {
      for (const i of [-10, -5, -3]) {
        date(i)
        meter.add('deepseek-flash', sample, i === -3 ? 'explain' : 'reply', 'https://api.deepseek.com')
      }
      date(-2)
      meter.add('qwen-flash', sample, 'reply', 'https://dashscope.aliyuncs.com/compatible-mode/v1')
      date(-1)
      meter.add('other', sample, 'media', 'https://example.test')
      meter.addSpeech({ task: 'mock', model: 'paraformer-realtime-v2', url: 'wss://dashscope.aliyuncs.com/api-ws/v1/inference', feature: 'asr', amount: 11_520 })
      meter.flush()
    } finally {
      vi.useRealTimers()
    }
    const app = await launchApp({ dataRoot, config: mockConfig(), env: {
      WZK_LLM_URL: 'https://example.test', WZK_LLM_MODEL: 'other', WZK_LLM_KEY: 'mock-usage'
    } })
    try {
      await app.run(`globalThis.fetch = async () => new Response(JSON.stringify({
        choices: [{ message: { content: 'OK' } }], usage: { prompt_tokens: 80, completion_tokens: 20 }
      }))`)
      await app.js('console', "window.wzk.openWindow('config', 'ai')")
      const ui = <T>(code: string) => app.js<T>('config', code)
      const click = (text: string) => ui(`[...document.querySelectorAll('.usage button')].find(b => b.textContent === '${text}').click()`)
      const total = () => ui<string>("document.querySelector('.usage tbody tr').innerText")
      await until('用量入口', () => ui<boolean>("document.querySelector('.usage')?.innerText.includes('2,800 Token，3 小时 12 分')"))
      await ui("document.querySelector('.usage .ui-fold-head').click()")
      expect(await total()).toContain('¥2.76704*')
      expect(await ui("document.querySelectorAll('.usage-days button').length")).toBe(7)
      await click('deepseek-flash')
      expect(await ui("document.querySelectorAll('.usage-days i').length")).toBe(4)
      await click('按功能')
      expect(await total()).toContain('2,800')
      const speech = await ui<string>("[...document.querySelectorAll('.usage tbody tr')].find(r => r.innerText.includes('语音识别')).innerText")
      expect(speech.split(/\s*\t\s*/).map(s => s.trim())).toEqual(['语音识别', '1', '—', '—', '3 小时 12 分', '¥2.7648'])
      await click('语音识别')
      expect(await ui("document.querySelector('.usage-axis').innerText")).toContain('时长')
      expect(await ui("document.querySelectorAll('.usage-days i').length")).toBe(2)
      await click('评论回复')
      expect(await ui("document.querySelector('.usage-trend').innerText")).toContain('评论回复的逐日趋势')
      await ui(`(() => { const s = document.querySelector('.usage select'); s.value = '30'; s.dispatchEvent(new Event('change', {bubbles:true})) })()`)
      expect(await total()).toContain('3,500')
      expect(await ui("document.querySelectorAll('.usage-days button').length")).toBe(30)
      expect(await ui("window.wzk.testModelApi('reply')")).toMatchObject({ ok: true })
      await click('刷新')
      await until('本次响应已计入', async () => (await total()).includes('3,600'))
      expect(await ui("document.querySelector('.usage tbody').innerText")).toContain('接口测试')
      expect(await ui("window.wzk.getModelUsage().then(JSON.stringify)")).not.toContain('mock-usage')
      expect(await app.run('return h.blocked')).toEqual([])
    } finally {
      await app.close()
    }
  })
})
