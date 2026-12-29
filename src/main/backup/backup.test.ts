/**
 * 云端备份整条流程：假时钟、假的 OSS 服务（内存里）、真的临时目录。不连网。
 */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EngineState } from '@shared/types'
import { createEngine } from '../engine'
import { createCloudBackup, type CloudBackup, type CloudBackupOptions } from './backup'
import { createBackupSettingsStore, type BackupSettingsStore } from './settings'
import { dayKey } from './tail'
import { TEST_KEY_ID, TEST_SECRET, createFakeOss, fakeSafeStorage, type FakeOss } from './testkit'
import type { BackupStatus } from './types'

const START = new Date(2026, 11, 14, 20, 30, 5).getTime()
const DIR = 'wzk-backup/2026-12-14/直播电脑/20-30-05'
const MODEL_KEY = 'model-key-abcdef-0123456789'
/** 样子像密钥的假字符串，拼出来的，免得代码扫描把测试数据当成真密钥 */
const FAKE_SK = ['sk', 'abcdefghijklmnopqrstuvwx'].join('-')

let root: string
let logDir: string
let transcript: string
let comments: string
let oss: FakeOss
let settings: BackupSettingsStore
let alerts: string[]
let recovered: number
let made: CloudBackup[]

const engineState = (patch: Partial<EngineState> = {}): EngineState => ({
  mode: 'running',
  levels: { F1: 'confirm', F2: 'confirm', F3: 'confirm' },
  upcoming: [],
  pending: [],
  recent: [],
  alerts: [],
  mic: { ok: true, level: 0.2, speaking: false },
  ...patch
})
const liveState = (patch: Partial<EngineState> = {}): EngineState => engineState({ liveStartedAt: START, liveStartSource: 'seen', ...patch })

/** 往操作日志里写一条（时间是现在） */
const log = (summary: string, extra: Record<string, unknown> = {}): string => {
  const at = Date.now()
  const line = JSON.stringify({ id: `log-${at}`, at, feature: 'F2', kind: 'explain', summary, ...extra }) + '\n'
  mkdirSync(logDir, { recursive: true })
  appendFileSync(join(logDir, `${dayKey(at)}.jsonl`), line)
  return line
}
const say = (text: string): string => {
  const line = `2026-12-14 20:31:00,00:00:55,${text},\r\n`
  appendFileSync(transcript, line)
  return line
}
const comment = (text: string): string => {
  const line = `2026-12-14 20:31:00,1,观众甲,${text},,其他,否,,,\r\n`
  appendFileSync(comments, line)
  return line
}

const make = (extra: Partial<CloudBackupOptions> = {}): CloudBackup => {
  const b = createCloudBackup({
    queueDir: join(root, 'backup-queue'),
    settings,
    realPage: true,
    sources: { logDir, transcriptFile: () => (existsSync(transcript) ? transcript : undefined), commentFile: () => (existsSync(comments) ? comments : undefined) },
    getConfig: () => ({ products: [{ id: 'p1', cartIndex: 3, title: '小白鞋' }], levels: { F2: 'confirm' }, modelApi: { url: 'https://example.invalid/v1', apiKey: MODEL_KEY } }),
    getRuntime: () => ({ modules: { voice: 'connected', readOnly: false } }),
    getEnvironment: () => ({ 系统: 'Windows_NT 10.0.19045（x64）' }),
    extraSecrets: () => [MODEL_KEY],
    appVersion: '0.1.99',
    fetch: oss.fetch,
    onAlert: (m) => alerts.push(m),
    onRecovered: () => recovered++,
    ...extra
  })
  made.push(b)
  return b
}

const tick = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms)
const lines = (key: string): Array<Record<string, unknown>> =>
  oss
    .text(key)
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>)
const info = (dir = DIR): Record<string, unknown> => JSON.parse(oss.text(`${dir}/场次信息.json`)) as Record<string, unknown>
const queueDirs = (): string[] => (existsSync(join(root, 'backup-queue')) ? readdirSync(join(root, 'backup-queue')) : [])

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(START)
  root = mkdtempSync(join(tmpdir(), 'wzk-backup-'))
  logDir = join(root, 'logs')
  transcript = join(root, 'transcripts', '话术-20261214-2030.csv')
  comments = join(root, 'comments', '评论-20261214-2030.csv')
  mkdirSync(join(root, 'transcripts'))
  mkdirSync(join(root, 'comments'))
  oss = createFakeOss()
  settings = createBackupSettingsStore({ dir: root, safeStorage: fakeSafeStorage(), hostName: () => '直播电脑' })
  settings.set({ endpoint: 'cn-test', bucket: 'test-bucket', accessKeyId: TEST_KEY_ID, accessKeySecret: TEST_SECRET, enabled: true })
  alerts = []
  recovered = 0
  made = []
})
afterEach(() => {
  for (const b of made) b.stop()
  vi.useRealTimers()
  rmSync(root, { recursive: true, force: true })
})

describe('什么时候不传', () => {
  it('没开播：一个请求都不发，本机也不排队', async () => {
    const b = make()
    b.start()
    b.observe(engineState())
    log('没开播时的操作')
    b.recordError({ source: 'main', level: 'error', message: '没开播时的报错' })
    await tick(10 * 60_000)
    expect(oss.requests).toEqual([])
    expect(queueDirs()).toEqual([])
    expect(b.getStatus()).toMatchObject({ phase: 'idle', live: false, queuedBytes: 0 })
  })

  it('假页面模式、自动化测试：开播了也不传、不连网，连排队目录都不建；测试上传也不发请求', async () => {
    const b = make({ realPage: false })
    b.start()
    b.observe(liveState())
    log('假页面上的操作')
    await tick(5 * 60_000)
    b.observe(engineState())
    await tick(60_000)
    expect(oss.requests).toEqual([])
    expect(existsSync(join(root, 'backup-queue'))).toBe(false)
    expect(b.getStatus().phase).toBe('unavailable')
    expect(await b.testUpload()).toMatchObject({ ok: false, message: expect.stringMatching(/假页面/) })
    expect(oss.requests).toEqual([])
  })

  it('开关关着：开播了也不传', async () => {
    settings.set({ enabled: false })
    const b = make()
    b.start()
    b.observe(liveState())
    await tick(5 * 60_000)
    expect(oss.requests).toEqual([])
    expect(queueDirs()).toEqual([])
    expect(b.getStatus().phase).toBe('off')
  })

  it('密钥解不开（换了电脑）：算没填全，不传', async () => {
    settings = createBackupSettingsStore({ dir: root, safeStorage: fakeSafeStorage(false), hostName: () => '直播电脑' })
    const b = make()
    b.observe(liveState())
    await tick(60_000)
    expect(oss.requests).toEqual([])
    expect(b.getStatus().phase).toBe('notConfigured')
  })
})

describe('一场直播', () => {
  it('开播后先传场次信息、确认位置是私有的，再分批追加；下播收尾后本机不留', async () => {
    vi.setSystemTime(START - 15 * 60_000)
    log('开播前 15 分钟：不带')
    vi.setSystemTime(START - 5 * 60_000)
    const early = log('开播前 5 分钟：带上')
    vi.setSystemTime(START)

    const b = make()
    b.start()
    b.observe(liveState())
    expect(b.getStatus()).toMatchObject({ phase: 'backingUp', live: true, sessionPath: DIR })
    await tick(3000)

    // 顺序：场次信息 → 不带签名读一下 → 各类记录
    expect(oss.requests[0]).toMatchObject({ method: 'PUT', key: `${DIR}/场次信息.json` })
    expect(oss.requests[1]).toMatchObject({ method: 'HEAD', key: `${DIR}/场次信息.json` })
    expect(oss.requests[1]!.headers['authorization']).toBeUndefined()
    expect(oss.requests.slice(2).every((r) => r.method === 'POST')).toBe(true)
    expect(info()).toMatchObject({ 软件版本: '0.1.99', 设备名: '直播电脑', 系统: 'Windows_NT 10.0.19045（x64）', 开播时间: '2026-12-14 20:30:05', 状态: '直播中（文件还在往后写）' })
    expect(oss.text(`${DIR}/操作日志.jsonl`)).toBe(early)
    expect(lines(`${DIR}/运行情况.jsonl`).map((l) => l['type'])).toEqual(['start', 'snapshot'])
    expect(lines(`${DIR}/本场配置.jsonl`)[0]).toMatchObject({ reason: 'start', config: { products: [{ id: 'p1', cartIndex: 3, title: '小白鞋' }] } })

    // 新内容每 15 秒传一批
    const l1 = log('讲解 3 号链接')
    const t1 = say('来看一下 3 号链接')
    const c1 = comment('多少钱')
    const before = oss.requests.length
    // 第一批在开播后 3 秒，之后每 15 秒一批：下一批在第 15 秒
    await tick(11_000)
    expect(oss.requests.length).toBe(before)
    await tick(1000)
    expect(oss.text(`${DIR}/操作日志.jsonl`)).toBe(early + l1)
    expect(oss.text(`${DIR}/话术记录.csv`)).toBe(t1)
    expect(oss.text(`${DIR}/评论记录.csv`)).toBe(c1)
    expect(b.getStatus()).toMatchObject({ phase: 'backingUp', queuedBytes: 0, lastSuccessAt: Date.now() })

    // 运行情况每分钟一条
    await tick(120_000)
    const snaps = lines(`${DIR}/运行情况.jsonl`).filter((l) => l['type'] === 'snapshot')
    expect(snaps.length).toBe(3)
    expect(snaps.at(-1)).toMatchObject({ liveMinutes: 2, engine: { mode: 'running', mic: { ok: true } }, modules: { voice: 'connected', readOnly: false } })

    // 下播：最后几行（包括没换行的半行）也带上
    const t2 = say('今天就到这里')
    appendFileSync(transcript, '下播,总时长 00:02:18')
    b.observe(engineState())
    expect(b.getStatus().live).toBe(false)
    await tick(5000)
    await b.settled()
    expect(oss.text(`${DIR}/话术记录.csv`)).toBe(t1 + t2 + '下播,总时长 00:02:18')
    expect(info()).toMatchObject({ 状态: '已结束', 收尾方式: '正常下播', 下播时间: '2026-12-14 20:32:20' })
    expect((info()['文件'] as Record<string, { 已上传字节: number }>)['话术记录.csv']!.已上传字节).toBe(Buffer.byteLength(t1 + t2 + '下播,总时长 00:02:18'))
    expect(queueDirs()).toEqual([])
    expect(b.getStatus()).toMatchObject({ phase: 'idle', queuedBytes: 0, queuedChunks: 0 })

    // 下播以后不再有任何请求
    const after = oss.requests.length
    log('下播后的操作')
    await tick(10 * 60_000)
    expect(oss.requests.length).toBe(after)
    expect(alerts).toEqual([])
  })

  it('每场一个目录：同一天第二场在另一个目录里', async () => {
    const b = make()
    b.observe(liveState())
    await tick(3000)
    b.observe(engineState())
    await tick(5000)
    vi.setSystemTime(new Date(2026, 11, 14, 22, 0, 0))
    b.observe(liveState({ liveStartedAt: Date.now() }))
    await tick(3000)
    expect(oss.keys().filter((k) => k.endsWith('场次信息.json'))).toEqual(['wzk-backup/2026-12-14/直播电脑/20-30-05/场次信息.json', 'wzk-backup/2026-12-14/直播电脑/22-00-00/场次信息.json'])
  })

  it('校正开播时间不是新的一场', async () => {
    const b = make()
    b.observe(liveState())
    await tick(3000)
    b.observe(liveState({ liveStartedAt: START - 20 * 60_000, liveStartSource: 'manual' }))
    await tick(15_000)
    expect(oss.keys().filter((k) => k.endsWith('场次信息.json'))).toEqual([`${DIR}/场次信息.json`])
    expect(info()).toMatchObject({ 开播时间: '2026-12-14 20:10:05', 开播时间来源: '运营校正的' })
    expect(lines(`${DIR}/运行情况.jsonl`).some((l) => l['event'] === 'liveStartCorrected')).toBe(true)
  })

  it('播放素材的记录另存一份；暂停、恢复、告警记进运行情况；改配置再记一份配置', async () => {
    const b = make()
    b.observe(liveState())
    await tick(3000)
    const m = log('播放素材“已备注加急”', { kind: 'mediaCue', feature: 'F5' })
    const other = log('讲解 5 号链接')
    b.observe(liveState({ mode: 'paused', pausedBy: 'hotkey' }))
    b.observe(liveState({ mode: 'paused', pausedBy: 'hotkey', alerts: [{ id: 'a1', code: 'micSilent', message: '麦克风没声音', at: Date.now() }] }))
    b.observe(liveState({ mode: 'running' }))
    b.noteConfigChanged()
    await tick(15_000)
    expect(oss.text(`${DIR}/素材播放.jsonl`)).toBe(m)
    expect(oss.text(`${DIR}/操作日志.jsonl`)).toBe(m + other)
    const events = lines(`${DIR}/运行情况.jsonl`).filter((l) => l['type'] === 'event')
    expect(events.map((e) => e['event'])).toEqual(['paused', 'alertRaised', 'resumed', 'alertCleared'])
    expect(events[0]).toMatchObject({ pausedBy: 'hotkey' })
    expect(events[1]).toMatchObject({ code: 'micSilent', message: '麦克风没声音' })
    expect(lines(`${DIR}/本场配置.jsonl`).map((l) => l['reason'])).toEqual(['start', 'changed'])
  })

  it('报错：直播中的记下来，量太大时限流', async () => {
    const b = make()
    b.observe(liveState())
    await tick(3000)
    b.recordError({ source: 'window', level: 'error', where: 'console', message: '界面报错', detail: 'App.tsx:12' })
    for (let i = 0; i < 300; i++) b.recordError({ source: 'main', level: 'error', message: `刷屏 ${i}` })
    await tick(60_000)
    b.recordError({ source: 'main', level: 'error', message: '一分钟后' })
    await tick(15_000)
    const errs = lines(`${DIR}/报错.jsonl`)
    expect(errs[0]).toMatchObject({ source: 'window', level: 'error', where: 'console', message: '界面报错', detail: 'App.tsx:12' })
    expect(errs.filter((e) => String(e['message']).startsWith('刷屏')).length).toBe(199)
    expect(errs.some((e) => e['message'] === '上一分钟报错太多，省略了 101 条')).toBe(true)
    expect(errs.at(-1)).toMatchObject({ message: '一分钟后' })
  })

  it('内存里攒够了就不等 15 秒', async () => {
    const b = make({ flushBytes: 2000 })
    b.observe(liveState())
    await tick(3000)
    for (let i = 0; i < 30; i++) b.recordError({ source: 'main', level: 'error', message: `第 ${i} 条 ${'x'.repeat(100)}` })
    await tick(0)
    await b.settled()
    expect(lines(`${DIR}/报错.jsonl`).length).toBeGreaterThanOrEqual(17)
  })

  it('直播中途打开开关：从这时候开始备份；中途关掉：停止上传，再打开后补完', async () => {
    settings.set({ enabled: false })
    const b = make()
    b.observe(liveState())
    await tick(60_000)
    expect(oss.requests).toEqual([])

    settings.set({ enabled: true })
    b.settingsChanged()
    await tick(3000)
    expect(oss.keys()).toContain(`${DIR}/场次信息.json`)
    const t1 = say('开着的时候说的')
    await tick(15_000)
    expect(oss.text(`${DIR}/话术记录.csv`)).toBe(t1)

    const t2 = say('关掉前最后一句')
    settings.set({ enabled: false })
    b.settingsChanged()
    const count = oss.requests.length
    say('关掉以后说的：不传')
    await tick(5 * 60_000)
    expect(oss.requests.length).toBe(count)
    expect(b.getStatus()).toMatchObject({ phase: 'off', live: false })

    // 关掉前已经收进队列的，再打开后补传完；之后算新的一场
    settings.set({ enabled: true })
    b.settingsChanged()
    await tick(3000)
    await b.settled()
    expect(oss.text(`${DIR}/话术记录.csv`)).toBe(t1 + t2)
    expect(info()).toMatchObject({ 状态: '已结束', 收尾方式: '运营中途关掉了云端备份' })
  })
})

describe('断网和失败', () => {
  it('断网：在本机排队，告警一次、不抛错；恢复后按顺序补传，不丢不重', async () => {
    const b = make()
    b.observe(liveState())
    await tick(3000)
    const statuses: BackupStatus[] = []
    b.onChange((s) => statuses.push(s))

    oss.offline = true
    const expected: string[] = []
    for (let i = 0; i < 8; i++) {
      expected.push(say(`断网期间第 ${i} 句`))
      await tick(15_000)
    }
    expect(oss.text(`${DIR}/话术记录.csv`)).toBe('')
    const s = b.getStatus()
    expect(s.phase).toBe('failed')
    expect(s.failures).toBeGreaterThanOrEqual(3)
    expect(s.queuedBytes).toBeGreaterThan(0)
    expect(s.lastError).toMatch(/连不上阿里云/)
    expect(alerts.length).toBe(1)
    expect(alerts[0]).toMatch(/云端备份连续 3 次没传上去.*直播不受影响/)
    expect(statuses.some((x) => x.phase === 'catchingUp')).toBe(true)

    oss.offline = false
    expected.push(say('网络恢复后的一句'))
    await tick(5 * 60_000)
    await b.settled()
    expect(oss.text(`${DIR}/话术记录.csv`)).toBe(expected.join(''))
    expect(b.getStatus()).toMatchObject({ phase: 'backingUp', failures: 0, queuedBytes: 0 })
    expect(b.getStatus().lastError).toBeUndefined()
    expect(recovered).toBe(1)
    expect(alerts.length).toBe(1)
  })

  it('重试越来越慢：2 秒、4 秒、8 秒……最长 5 分钟', async () => {
    const b = make({ collectMs: 60 * 60_000, snapshotMs: 60 * 60_000 })
    oss.offline = true
    const attempts: number[] = []
    const origin = oss.fetch
    oss.fetch = (url, init) => {
      attempts.push(Date.now() - START)
      return origin(url, init)
    }
    const c = make({ fetch: (url, init) => oss.fetch(url, init), collectMs: 60 * 60_000, snapshotMs: 60 * 60_000 })
    b.stop()
    c.observe(liveState())
    await tick(30 * 60_000)
    expect(attempts.slice(0, 5)).toEqual([0, 2000, 6000, 14_000, 30_000])
    const gaps = attempts.slice(1).map((t, i) => t - attempts[i]!)
    expect(Math.max(...gaps)).toBe(5 * 60_000)
  })

  it('写进去了但回音丢了：重传时认出来，不写第二遍', async () => {
    const b = make()
    b.observe(liveState())
    await tick(3000)
    const t1 = say('这一句的回音会丢')
    oss.loseResponses = 1
    await tick(12_000)
    // 服务端已经有了，客户端以为失败
    expect(oss.text(`${DIR}/话术记录.csv`)).toBe(t1)
    expect(b.getStatus().failures).toBe(1)
    // 2 秒后重传：云端说“位置对不上，现在长度正好是上次位置 + 这一批”，就知道已经写进去了
    await tick(2000)
    expect(oss.text(`${DIR}/话术记录.csv`)).toBe(t1)
    expect(b.getStatus().failures).toBe(0)
    const t2 = say('下一句')
    await tick(15_000)
    await b.settled()
    expect(oss.text(`${DIR}/话术记录.csv`)).toBe(t1 + t2)
  })

  it('云端的文件被删了：换一段接着写，不覆盖、不丢', async () => {
    const b = make()
    b.observe(liveState())
    await tick(3000)
    const t1 = say('第一句')
    await tick(15_000)
    oss.objects.delete(`${DIR}/话术记录.csv`)
    const t2 = say('第二句')
    await tick(15_000)
    await b.settled()
    expect(oss.text(`${DIR}/话术记录.第2段.csv`)).toBe(t2)
    expect(oss.objects.has(`${DIR}/话术记录.csv`)).toBe(false)
    expect(t1.length).toBeGreaterThan(0)
    expect(alerts).toEqual([])
  })

  it('密钥不对：说清楚原因，告警；改对以后马上接着传', async () => {
    oss.failWith = { status: 403, code: 'SignatureDoesNotMatch' }
    const b = make()
    b.observe(liveState())
    await tick(60_000)
    expect(b.getStatus()).toMatchObject({ phase: 'failed', lastError: 'AccessKey Secret 不对（签名没通过）' })
    expect(alerts.length).toBe(1)
    expect(alerts[0]).not.toContain(TEST_SECRET)
    oss.failWith = undefined
    b.settingsChanged()
    await tick(0)
    await b.settled()
    expect(b.getStatus()).toMatchObject({ phase: 'backingUp', failures: 0 })
    expect(oss.keys()).toContain(`${DIR}/运行情况.jsonl`)
  })

  it('本机排队超过上限：丢最旧的，记下丢了多少', async () => {
    const b = make({ maxQueueBytes: 3000, maxBackoffMs: 10_000 })
    b.observe(liveState())
    await tick(3000)
    oss.offline = true
    for (let i = 0; i < 20; i++) {
      say(`第 ${String(i).padStart(2, '0')} 句 ${'很长的一句话'.repeat(20)}`)
      await tick(15_000)
    }
    const s = b.getStatus()
    expect(s.droppedBytes).toBeGreaterThan(0)
    expect(s.queuedBytes).toBeLessThanOrEqual(3000)

    oss.offline = false
    const last = say('恢复后的一句')
    await tick(30_000)
    await b.settled()
    const text = oss.text(`${DIR}/话术记录.csv`)
    // 最旧的丢了，最新的在
    expect(text).not.toContain('第 00 句')
    expect(text).toContain('第 19 句')
    expect(text.endsWith(last)).toBe(true)
    expect(lines(`${DIR}/报错.jsonl`).some((e) => /本机排队超过上限，丢掉了最旧的/.test(String(e['message'])))).toBe(true)
    b.observe(engineState())
    await tick(5000)
    await b.settled()
    expect(JSON.stringify(info())).toMatch(/因本机排队超过上限丢掉的字节/)
  })
})

describe('软件被强关或崩溃', () => {
  it('崩溃那一刻的报错马上落盘；下次启动把上一场没传完的补传完，不重复', async () => {
    const a = make()
    a.start()
    a.observe(liveState())
    await tick(3000)
    const t1 = say('崩溃前传上去的')
    const l1 = log('崩溃前的操作')
    await tick(15_000)
    expect(oss.text(`${DIR}/话术记录.csv`)).toBe(t1)

    // 断网 + 崩溃：崩溃的报错同步写进本机队列；之后写进文件的两行还没被读走
    oss.offline = true
    a.recordError({ source: 'main', level: 'uncaught', message: 'TypeError: 出错了', detail: 'at main.js:1', fatal: true })
    const t2 = say('崩溃前最后一句，没来得及读')
    const l2 = log('崩溃前最后一个操作')
    vi.setSystemTime(Date.now() + 30_000)
    // 不调 stop()：模拟进程直接没了
    made = made.filter((x) => x !== a)
    vi.clearAllTimers()

    // 一小时后重开，没有接着播
    vi.setSystemTime(START + 60 * 60_000)
    const late = log('一小时后重开软件：不属于上一场')
    oss.offline = false
    const b = make()
    b.start()
    await tick(1000)
    await b.settled()

    expect(oss.text(`${DIR}/话术记录.csv`)).toBe(t1 + t2)
    expect(oss.text(`${DIR}/操作日志.jsonl`)).toBe(l1 + l2)
    expect(oss.text(`${DIR}/操作日志.jsonl`)).not.toContain(late.trim())
    expect(lines(`${DIR}/报错.jsonl`)).toEqual([expect.objectContaining({ level: 'uncaught', message: 'TypeError: 出错了', detail: 'at main.js:1' })])
    expect(info()).toMatchObject({ 状态: '已结束', 收尾方式: expect.stringMatching(/异常退出/) })
    expect(queueDirs()).toEqual([])
    expect(b.getStatus()).toMatchObject({ phase: 'idle', live: false })
  })

  it('半小时内重开接着播：算同一场，接着往同一个目录里传', async () => {
    const a = make()
    a.observe(liveState())
    await tick(3000)
    const t1 = say('重开前')
    await tick(15_000)
    made = made.filter((x) => x !== a)
    vi.clearAllTimers()

    vi.setSystemTime(START + 10 * 60_000)
    const t2 = say('软件关着的时候没人读，重开后补上')
    const b = make()
    b.start()
    await tick(5000)
    // 页面上读不到开播时长：开播时间按“现在”算，但还是同一场
    b.observe(liveState({ liveStartedAt: Date.now(), liveStartSource: 'seen' }))
    await tick(3000)
    const t3 = say('重开后')
    await tick(15_000)
    await b.settled()

    expect(oss.keys().filter((k) => k.endsWith('场次信息.json'))).toEqual([`${DIR}/场次信息.json`])
    expect(oss.text(`${DIR}/话术记录.csv`)).toBe(t1 + t2 + t3)
    expect(lines(`${DIR}/运行情况.jsonl`).some((l) => l['event'] === 'resumed')).toBe(true)
    expect(info()).toMatchObject({ 状态: '直播中（文件还在往后写）' })
  })

  it('重开后半小时都没接着播：到点自动收尾', async () => {
    const a = make()
    a.observe(liveState())
    await tick(18_000)
    made = made.filter((x) => x !== a)
    vi.clearAllTimers()
    vi.setSystemTime(START + 5 * 60_000)
    const b = make()
    b.start()
    await tick(20 * 60_000)
    expect(info()['状态']).toBe('直播中（文件还在往后写）')
    await tick(10 * 60_000)
    await b.settled()
    expect(info()).toMatchObject({ 状态: '已结束' })
    expect(queueDirs()).toEqual([])
  })

  it('正常退出软件（没下播）：攒着的先落盘，下次接着传', async () => {
    const a = make()
    a.observe(liveState())
    await tick(3000)
    oss.offline = true
    const t1 = say('退出前说的')
    a.recordError({ source: 'main', level: 'error', message: '退出前的报错' })
    a.stop()
    expect(queueDirs().length).toBe(1)

    oss.offline = false
    vi.setSystemTime(START + 2 * 60_000)
    const b = make()
    b.start()
    await tick(1000)
    await b.settled()
    expect(oss.text(`${DIR}/话术记录.csv`)).toBe(t1)
    expect(lines(`${DIR}/报错.jsonl`)).toEqual([expect.objectContaining({ message: '退出前的报错' })])
  })

  it('排队里放了 7 天以上的场次：清掉', async () => {
    const a = make()
    oss.offline = true
    a.observe(liveState())
    await tick(18_000)
    made = made.filter((x) => x !== a)
    vi.clearAllTimers()
    vi.setSystemTime(START + 8 * 24 * 60 * 60_000)
    oss.offline = false
    const b = make()
    b.start()
    await tick(1000)
    expect(queueDirs()).toEqual([])
    expect(oss.requests).toEqual([])
    expect(b.getStatus().droppedBytes).toBeGreaterThan(0)
  })
})

describe('安全', () => {
  it('密钥不进备份：配置快照、报错、操作日志、场次信息里都没有任何密钥', async () => {
    const b = make()
    b.observe(liveState())
    await tick(3000)
    log(`回复模型出错 Authorization: Bearer ${MODEL_KEY}`)
    b.recordError({ source: 'main', level: 'error', message: `上传失败 secret=${TEST_SECRET} id=${TEST_KEY_ID}`, detail: `headers: {"authorization":"Bearer ${MODEL_KEY}"} ${FAKE_SK}` })
    say(`主播不小心念了密钥 ${MODEL_KEY}`)
    await tick(15_000)
    b.observe(engineState())
    await tick(5000)
    await b.settled()

    const everything = oss.keys().map((k) => oss.text(k)).join('\n')
    expect(everything).not.toContain(TEST_SECRET)
    expect(everything).not.toContain(TEST_KEY_ID)
    expect(everything).not.toContain(MODEL_KEY)
    expect(everything).not.toContain(FAKE_SK)
    expect(everything).not.toContain('apiKey')
    expect(everything).toContain('主播不小心念了密钥 ***')
    // 请求地址里也没有；签名头里只有 AccessKey ID（协议要求），没有 Secret
    for (const r of oss.requests) {
      expect(r.url).not.toContain(TEST_SECRET)
      expect(JSON.stringify(r.headers)).not.toContain(TEST_SECRET)
    }
    // 状态里也没有
    expect(JSON.stringify(b.getStatus())).not.toContain(TEST_SECRET)
  })

  it('备份位置公开可读：只传了场次信息就停，告警；改成私有并测试通过后接着传', async () => {
    oss.publicRead = true
    const b = make()
    b.observe(liveState())
    await tick(3000)
    say('不能传到公开的地方')
    await tick(5 * 60_000)
    expect(oss.keys()).toEqual([`${DIR}/场次信息.json`])
    expect(b.getStatus()).toMatchObject({ phase: 'failed', lastError: expect.stringMatching(/公开可读/) })
    expect(alerts).toEqual([expect.stringMatching(/云端备份已停止.*公开可读/)])

    expect(await b.testUpload()).toMatchObject({ ok: false, message: expect.stringMatching(/公开可读/) })
    expect(oss.keys().some((k) => k.endsWith('话术记录.csv'))).toBe(false)

    oss.publicRead = false
    expect(await b.testUpload()).toMatchObject({ ok: true })
    await tick(0)
    await b.settled()
    expect(oss.text(`${DIR}/话术记录.csv`)).toContain('不能传到公开的地方')
    expect(b.getStatus().phase).toBe('backingUp')
    expect(recovered).toBe(1)
  })

  describe('正挂着“通了会自动补传”，又发现位置公开可读、已经停传：告警换成已停止（真引擎）', () => {
    const wire = () => {
      const engine = createEngine({})
      return {
        shown: () => engine.getState().alerts.map((a) => a.message),
        hooks: {
          onAlert: (message: string) => engine.raiseAlert({ code: 'backupFailed', feature: 'F5', message }),
          onRecovered: () => engine.clearAlert('backupFailed')
        }
      }
    }

    it('自动重试时查出来的', async () => {
      const { shown, hooks } = wire()
      oss.publicRead = true
      let reachable = false
      // 场次信息传上去了，接着查公开不公开的那一步连不上
      const b = make({ ...hooks, fetch: ((url: string, init: { method?: string }) => (init.method === 'HEAD' && !reachable ? Promise.reject(new Error('net')) : oss.fetch(url, init as never))) as never })
      b.observe(liveState())
      await tick(60_000)
      expect(shown()).toEqual([expect.stringMatching(/通了会自动补传/)])
      reachable = true
      await tick(10 * 60_000)
      expect(b.getStatus().phase).toBe('failed')
      expect(shown()).toEqual([expect.stringMatching(/云端备份已停止.*公开可读/)])
    })

    it('运营点“测试上传”时查出来的；改成私有、测试通过后收掉', async () => {
      const { shown, hooks } = wire()
      const b = make(hooks)
      b.observe(liveState())
      await tick(30_000)
      oss.offline = true
      say('一句')
      await tick(120_000)
      expect(shown()).toEqual([expect.stringMatching(/通了会自动补传/)])
      oss.offline = false
      oss.publicRead = true
      expect((await b.testUpload()).ok).toBe(false)
      expect(shown()).toEqual([expect.stringMatching(/云端备份已停止.*公开可读/)])
      oss.publicRead = false
      expect((await b.testUpload()).ok).toBe(true)
      expect(shown()).toEqual([])
    })
  })

  it('只往填的那个桶的域名发请求', async () => {
    const b = make()
    b.observe(liveState())
    await tick(20_000)
    expect(oss.requests.length).toBeGreaterThan(3)
    for (const r of oss.requests) expect(new URL(r.url).host).toBe('test-bucket.oss-cn-test.aliyuncs.com')
  })
})

describe('测试上传', () => {
  it('写一行到“连接测试”里，告诉运营写到哪了；再点一次接在后面', async () => {
    const b = make()
    const r1 = await b.testUpload()
    expect(r1).toMatchObject({ ok: true, message: expect.stringMatching(/测试通过：在桶 test-bucket 的 wzk-backup\/连接测试\/直播电脑\.txt 里写了一行.*私有/) })
    vi.setSystemTime(START + 60_000)
    expect(await b.testUpload()).toMatchObject({ ok: true })
    expect(oss.text('wzk-backup/连接测试/直播电脑.txt')).toBe('2026-12-14 20:30:05 无人中控台 0.1.99 测试上传\n2026-12-14 20:31:05 无人中控台 0.1.99 测试上传\n')
    expect(b.getStatus().lastSuccessAt).toBe(START + 60_000)
  })

  it('没开开关也能测；没填全时说明', async () => {
    settings.set({ enabled: false })
    expect(await make().testUpload()).toMatchObject({ ok: true })
    settings.set({ accessKeySecret: '' })
    expect(await make().testUpload()).toMatchObject({ ok: false, message: expect.stringMatching(/还没填全/) })
  })

  it('失败时说原因，不带密钥', async () => {
    oss.failWith = { status: 403, code: 'AccessDenied' }
    const r = await make().testUpload()
    expect(r).toMatchObject({ ok: false, message: expect.stringMatching(/没有权限/) })
    expect(JSON.stringify(r)).not.toContain(TEST_SECRET)
    oss.failWith = undefined
    oss.offline = true
    expect(await make().testUpload()).toMatchObject({ ok: false, message: expect.stringMatching(/连不上/) })
  })
})

describe('状态', () => {
  it('变了才通知；取消订阅后不再通知', async () => {
    const b = make()
    const seen: string[] = []
    const off = b.onChange((s) => seen.push(s.phase))
    b.observe(liveState())
    await tick(3000)
    expect(seen[0]).toBe('backingUp')
    const n = seen.length
    off()
    await tick(60_000)
    expect(seen.length).toBe(n)
  })

  it('收集时出错（文件读不了）不抛出来，下一批照常', async () => {
    const b = make({ getConfig: () => { throw new Error('配置读不了') }, getRuntime: () => { throw new Error('运行情况读不了') } })
    expect(() => b.observe(liveState())).not.toThrow()
    writeFileSync(transcript, '')
    rmSync(join(root, 'transcripts'), { recursive: true })
    await tick(20_000)
    expect(oss.keys()).toContain(`${DIR}/运行情况.jsonl`)
    expect(alerts).toEqual([])
  })
})
