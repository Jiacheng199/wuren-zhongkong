import { mkdtempSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { usageMeter } from '../../src/main/admin/usage'
import { launchApp, until } from './app'
import { enabled, mockConfig, requireBuild } from './kit'

describe.skipIf(!enabled)('联调：AI 模型用量与费用', () => {
  it('本机历史经 IPC 显示，切换维度和日期，本次模拟连接测试自动计入', async () => {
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
      const total = () => ui<string>("document.querySelector('.usage table:not(.usage-overview) tbody tr').innerText")
      /** 每天的用量图：语音识别在前，对话模型在后 */
      const trend = <T>(i: number, code: string) => ui<T>(`(t => ${code})(document.querySelectorAll('.usage-trend')[${i}])`)
      await until('用量入口', () => ui<boolean>("document.querySelector('.usage')?.innerText.includes('语音识别 3 小时 12 分，约 ¥2.76　对话模型 700 Token')"))
      await ui("document.querySelector('.usage .ui-fold-head').click()")
      const overview = await ui<string>("document.querySelector('.usage-overview tbody').innerText")
      expect(overview).toContain('2,800 Token')
      expect(overview).toContain('不到 ¥0.01（有一部分算不出钱）')
      expect(overview).not.toContain('素材配音')
      await ui("[...document.querySelectorAll('.usage summary')].find(s => s.innerText === '每天的明细').click()")
      expect(await total()).toContain('¥0.00224*')
      expect(await trend(0, "[t.innerText.includes('语音识别每天的用量'), t.querySelector('.usage-axis').innerText.includes('时长'), t.querySelectorAll('button').length, t.querySelectorAll('i').length]")).toEqual([true, true, 7, 2])
      await click('deepseek-flash')
      expect(await trend(1, "t.querySelectorAll('i').length")).toBe(4)
      await click('按功能')
      expect(await total()).toContain('2,400')
      expect(await ui("document.querySelector('.usage table:not(.usage-overview)').innerText")).not.toContain('语音识别')
      await click('评论回复')
      expect(await trend(1, 't.innerText')).toContain('评论回复每天的用量')
      await ui(`(() => { const s = document.querySelector('.usage select'); s.value = '30'; s.dispatchEvent(new Event('change', {bubbles:true})) })()`)
      expect(await total()).toContain('3,000')
      expect(await trend(1, "t.querySelectorAll('button').length")).toBe(30)
      expect(await ui("window.wzk.testModelApi('reply')")).toMatchObject({ ok: true })
      await until('本次响应自动计入', async () => (await total()).includes('3,080'))
      expect(await ui("document.querySelector('.usage table:not(.usage-overview) tbody').innerText")).toContain('接口测试')
      expect(await ui("window.wzk.getModelUsage().then(JSON.stringify)")).not.toContain('mock-usage')
      expect(await app.run('return h.blocked')).toEqual([])
    } finally {
      await app.close()
    }
  })
})
