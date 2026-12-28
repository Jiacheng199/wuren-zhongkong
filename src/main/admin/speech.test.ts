import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import { usageMeter } from './usage'
import { costText, trendUnit, usageSummary, usageText } from '../../renderer/config/usage'
import { createParaformerAsr, type AsrUsage, type MiniSocket } from '../voice/asr/paraformer'
import { synthesizeSpeech, type TtsSocket } from '../media/tts'

const url = 'wss://dashscope.aliyuncs.com/api-ws/v1/inference'
import { appendFileSync } from 'node:fs'
const log = (...a: unknown[]) => appendFileSync('/private/tmp/claude-501/s/191953288649/scratchpad/scout/asr-usage/out.log', a.join(' ') + '\n')
let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'wzk-sp-')); vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-28T15:59:00Z')) })
afterEach(() => { vi.useRealTimers(); rmSync(dir, { recursive: true, force: true }) })

class Sock implements MiniSocket {
  h: Record<string, ((...a: any[]) => void)[]> = {}
  closed = false; audio = 0; fail = false
  on(e: string, f: any) { (this.h[e] ??= []).push(f); return this }
  emit(e: string, ...a: unknown[]) { this.h[e]?.forEach(f => f(...a)) }
  send(d: string | Uint8Array, cb?: (e?: Error) => void) { if (typeof d !== 'string') { if (!this.fail) this.audio += d.length / 2; cb?.(this.fail ? new Error('x') : undefined) } }
  close() { if (!this.closed) { this.closed = true; this.emit('close') } }
  srv(event: string, payload: object = {}) { this.emit('message', JSON.stringify({ header: { event }, payload }), false) }
  say(duration: number) { this.srv('result-generated', { output: { sentence: { text: '一', sentence_end: true } }, usage: { duration } }) }
}
const setup = async () => {
  const socks: Sock[] = []; const used: AsrUsage[] = []
  const asr = createParaformerAsr({ apiKey: 'k', socketFactory: () => { const s = new Sock(); socks.push(s); return s }, onUsage: u => used.push(u) })
  const l = { onResult() {}, onError() {}, onState() {} }
  await asr.start(l)
  const open = (s: Sock) => { s.emit('open'); s.srv('task-started') }
  const talk = (sec: number) => { for (let i = 0; i < sec * 10; i++) asr.sendAudio(new Int16Array(1600)) }
  const total = () => used.reduce((n, u) => n + u.seconds, 0)
  return { asr, socks, used, open, talk, total, l }
}

it('连上没发音频、task-started 之前的音频都不算', async () => {
  const { asr, socks, used, open, talk } = await setup()
  talk(5); open(socks[0]!)
  const p = asr.stop(); socks[0]!.close(); await p
  expect(used).toEqual([])
})
it('一直没人说话按发出去的时长，每 60 秒一报，结束不足一秒进一', async () => {
  const { asr, socks, used, open, talk } = await setup()
  open(socks[0]!); talk(130.5)
  expect(used.map(u => u.seconds)).toEqual([60, 60])
  const p = asr.stop(); socks[0]!.close(); await p
  expect(used.map(u => u.seconds)).toEqual([60, 60, 11])
})
it('服务端累计值不重复相加，之后的尾巴按本机补；比已报的少就不倒扣', async () => {
  const { asr, socks, total, open, talk } = await setup()
  open(socks[0]!); talk(10); socks[0]!.say(10); talk(10); socks[0]!.say(20); talk(3)
  expect(total()).toBe(0)
  const p = asr.stop(); socks[0]!.close(); await p
  expect(total()).toBe(23)
})
it('断线重连：两个任务分开算，重连期间丢掉的不算，发送失败的不算', async () => {
  const { asr, socks, used, open, talk, total } = await setup()
  open(socks[0]!); talk(7); socks[0]!.fail = true; talk(30); socks[0]!.close()
  expect(total()).toBe(7)
  talk(20); await vi.advanceTimersByTimeAsync(1000)
  open(socks[1]!); talk(4); socks[1]!.close()
  expect(total()).toBe(11)
  expect(new Set(used.map(u => u.task)).size).toBe(2)
  await asr.stop()
})
it('stop 等 2 秒超时、之后才 close：不重复', async () => {
  const { asr, socks, open, talk, total } = await setup()
  open(socks[0]!); talk(7)
  const s = socks[0]!; const realClose = s.close.bind(s); s.close = () => {}
  const p = asr.stop(); s.say(9); await vi.advanceTimersByTimeAsync(2000); await p
  expect(total()).toBe(9); s.close = realClose; s.close(); expect(total()).toBe(9)
})

it('跨天各记一次，费用按整数入账，重启后还在，旧版本读新文件不坏', () => {
  writeFileSync(join(dir, 'model-usage.json'), JSON.stringify([['qwen-flash', { calls: 3, input: 30, output: 3, missing: 1 }]]))
  writeFileSync(join(dir, 'model-usage-daily.json'), JSON.stringify([{ day: '2026-12-28', model: 'qwen-flash', feature: 'reply', calls: 1, input: 10, output: 1, missing: 0, priced: 1, costE8: 5 }]))
  const m = usageMeter(dir)
  const asr = { task: 't1', model: 'paraformer-realtime-v2', url, feature: 'asr' as const }
  m.addSpeech({ ...asr, amount: 60 }); m.addSpeech({ ...asr, amount: 60 })
  vi.setSystemTime(new Date('2026-12-28T16:00:30Z'))
  m.addSpeech({ ...asr, amount: 3480 })
  m.addSpeech({ task: 'a', model: 'cosyvoice-v3-flash', url, feature: 'tts', amount: 22 })
  m.addSpeech({ task: 'b', model: 'cosyvoice-v3-flash', url, feature: 'tts' })
  m.addSpeech({ task: 'c', model: '别的', url, feature: 'asr', amount: 5 })
  m.addSpeech({ task: 'd', model: 'paraformer-realtime-v2', url: url.replace('dashscope.', 'dashscope-intl.'), feature: 'asr', amount: 5 })
  m.flush()
  const again = usageMeter(dir)
  expect(again.recent()).toEqual(m.recent())
  const { all, groups } = usageSummary(again.recent(), 7, 'feature')
  expect(groups.get('语音识别')!.daily.slice(-2)).toMatchObject([{ calls: 1, seconds: 120, costE8: 2_880_000 }, { calls: 3, seconds: 3490, priced: 1, costE8: 3480 * 24000 }])
  expect(groups.get('素材配音')!.total).toMatchObject({ calls: 2, missing: 1, characters: 22, costE8: 220000 })
  log([...groups.values(), all].map(g => [g.name, usageText(g.total), costText(g.total), trendUnit(g.total).label].join(' | ')).join('\n'))
  // 旧版本按这个样子读：文字模型的行格式不变，不多带字段
  const reply = JSON.parse(readFileSync(join(dir, 'model-usage-daily.json'), 'utf8')).find((r: { feature: string }) => r.feature === 'reply')
  expect(reply).toEqual({ day: '2026-12-28', model: 'qwen-flash', feature: 'reply', calls: 1, input: 10, output: 1, missing: 0, priced: 1, costE8: 5 })
})

it('合成：task-finished 的累计值，不加；失败但文字已发出算一次缺用量；没发出不算', async () => {
  vi.useRealTimers()
  const run = (script: (s: any, a: string) => void) => {
    const got: unknown[] = []
    const s: any = { h: {}, on(e: string, f: any) { (s.h[e] ??= []).push(f) }, close() {}, emit(e: string, ...a: any[]) { s.h[e]?.forEach((f: any) => f(...a)) },
      ev(event: string, payload = {}) { s.emit('message', JSON.stringify({ header: { event }, payload }), false) }, send(d: string) { queueMicrotask(() => script(s, JSON.parse(d).header.action)) } }
    setTimeout(() => s.emit('open'))
    return synthesizeSpeech({ apiKey: 'k', text: '你好', voice: 'v', socketFactory: () => s as TtsSocket, onUsage: u => got.push(u.characters) }).then(() => got, () => got)
  }
  expect(await run((s, a) => { if (a === 'run-task') s.ev('task-started'); if (a === 'finish-task') { s.ev('result-generated', { usage: { characters: 2 } }); s.emit('message', Buffer.from('x'), true); s.ev('task-finished', { usage: { characters: 4 } }) } })).toEqual([4])
  expect(await run((s, a) => { if (a === 'run-task') s.ev('task-started'); if (a === 'finish-task') s.ev('task-failed') })).toEqual([undefined])
  expect(await run((s, a) => { if (a === 'run-task') s.ev('task-failed') })).toEqual([])
})

it('真的 ws 库：对方断开前发出去的才回调成功', async () => {
  vi.useRealTimers()
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  let got = 0
  await new Promise(r => server.once('listening', r))
  server.on('connection', c => c.on('message', (d: Buffer, bin) => {
    if (!bin) return c.send(JSON.stringify({ header: { event: 'task-started' } }))
    got += d.length / 2
    if (got === 16000) c.terminate()
  }))
  const used: AsrUsage[] = []
  const asr = createParaformerAsr({ apiKey: 'k', url: `ws://127.0.0.1:${(server.address() as any).port}`, reconnectBaseMs: 60000, onUsage: u => used.push(u) })
  let state = ''
  await asr.start({ onResult() {}, onError() {}, onState: s => { state = s } })
  await vi.waitFor(() => expect(state).toBe('open'))
  for (let i = 0; i < 40; i++) { asr.sendAudio(new Int16Array(1600)); await new Promise(r => setTimeout(r, 5)) }
  await vi.waitFor(() => expect(state).toBe('reconnecting'))
  await asr.stop(); server.close()
  log('服务端收到秒', got / 16000, '本机记', used.map(u => u.seconds))
  expect(used.reduce((n, u) => n + u.seconds, 0)).toBeLessThanOrEqual(2)
})
