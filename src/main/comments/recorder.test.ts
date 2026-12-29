import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CSV_BOM, csvLine, escapeCell, formatLocalTime, guardFormula, parseCsv, parseLocalTime, recordFileName } from './csv'
import { createCommentRecorder, type CommentRecorderOptions, type RecordEntry, type RecorderFs } from './recorder'
import type { PageComment } from '@shared/adapter'
import { createCommentAssistant } from './assistant'
import { createReplyProposer } from './replies'
import { correctedViewerCount, readCommentHistory } from './history'
import * as fsp from 'node:fs/promises'

const MIN = 60_000
// 2026-12-12 13:26:00（本地时间）
const START = new Date(2026, 11, 12, 13, 26, 0).getTime()

let dir: string
let t: number

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'wzk-comments-'))
  t = START
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

function make(opts: Partial<CommentRecorderOptions> = {}) {
  return createCommentRecorder({ dir, now: () => t, flushMs: 60_000, heartbeatMs: 0, ...opts })
}

const entry = (user: string, text: string, extra: Partial<RecordEntry> = {}): RecordEntry => ({ at: t, user, text, category: 'other', reasons: [], ...extra })

async function rows(file: string): Promise<string[][]> {
  return parseCsv(await readFile(join(dir, file), 'utf8'))
}

async function csvFiles(): Promise<string[]> {
  return (await readdir(dir)).filter((n) => n.endsWith('.csv')).sort()
}

describe('CSV 格式', () => {
  it('转义逗号、引号、换行', () => {
    expect(escapeCell('普通')).toBe('普通')
    expect(escapeCell('a,b')).toBe('"a,b"')
    expect(escapeCell('说"好"')).toBe('"说""好"""')
    expect(escapeCell('两\n行')).toBe('"两\n行"')
    expect(csvLine(['a', 'b,c'])).toBe('a,"b,c"\r\n')
  })

  it('防公式注入：= + - @ 开头加单引号', () => {
    expect(guardFormula('=1+1')).toBe("'=1+1")
    expect(guardFormula('+86 123')).toBe("'+86 123")
    expect(guardFormula('-1')).toBe("'-1")
    expect(guardFormula('@测试')).toBe("'@测试")
    expect(guardFormula('1+1=2')).toBe('1+1=2')
  })

  it('能读回自己写的内容', () => {
    const line = csvLine(['a,b', '说"好"', '两\r\n行', ''])
    expect(parseCsv(CSV_BOM + line + line)).toEqual([
      ['a,b', '说"好"', '两\r\n行', ''],
      ['a,b', '说"好"', '两\r\n行', '']
    ])
  })

  it('本地时间和文件名', () => {
    const at = new Date(2026, 11, 12, 13, 26, 5).getTime()
    expect(formatLocalTime(at)).toBe('2026-12-12 13:26:05')
    expect(parseLocalTime('2026-12-12 13:26:05')).toBe(at)
    expect(recordFileName(at)).toBe('评论-2026-12-12-1326.csv')
    expect(recordFileName(at, 1)).toBe('评论-2026-12-12-1326-2.csv')
  })
})

describe('分场', () => {
  it('开播开新文件：BOM、表头、\\r\\n、各列', async () => {
    const r = make()
    r.setLive(START, 'seen')
    t += 90_000
    r.record(entry('测试用户A', '偏码吗', { category: 'size' }))
    r.record(entry('测试用户B', '骗子', { reasons: ['敏感词：骗子'], type: '问询' }))
    await r.flush()
    expect(await csvFiles()).toEqual(['评论-2026-12-12-1326.csv'])
    const raw = await readFile(join(dir, '评论-2026-12-12-1326.csv'), 'utf8')
    expect(raw.startsWith(CSV_BOM + '时间,开播后第几分钟,昵称,内容,类型,归类,是否标红,标红原因,软件回复,回复状态,评论标识\r\n')).toBe(true)
    expect(raw.endsWith('\r\n')).toBe(true)
    expect(raw.replace(/\r\n/g, '')).not.toContain('\n')
    expect((await rows('评论-2026-12-12-1326.csv')).slice(1)).toEqual([
      ['2026-12-12 13:27:30', '2', '测试用户A', '偏码吗', '评论', '尺码', '', '', '', '', ''],
      ['2026-12-12 13:27:30', '2', '测试用户B', '骗子', '问询', '其他', '是', '敏感词：骗子', '', '', '']
    ])
    expect(r.getInfo()).toEqual({ path: join(dir, '评论-2026-12-12-1326.csv'), count: 2, failing: false })
  })

  it('没开播时不记录', async () => {
    const r = make()
    r.record(entry('测试用户A', '你好'))
    await r.flush()
    expect(await csvFiles()).toEqual([])
    expect(r.getInfo()).toBeNull()
  })

  it('校正开播时间不换文件，之后按新的开播时间算分钟', async () => {
    const r = make()
    r.setLive(START, 'seen')
    t += 5 * MIN
    r.record(entry('测试用户A', '第一条'))
    await r.flush()
    r.setLive(START - 20 * MIN, 'manual')
    r.setLive(START - 30 * MIN, 'manual')
    r.record(entry('测试用户B', '第二条'))
    await r.flush()
    expect(await csvFiles()).toEqual(['评论-2026-12-12-1326.csv'])
    expect((await rows('评论-2026-12-12-1326.csv')).slice(1).map((x) => x[1])).toEqual(['6', '36'])
  })

  it('旧场次只有模型不回状态时明确标注原因未保存', async () => {
    const file = recordFileName(START)
    await fsp.writeFile(join(dir, file), '时间,开播后第几分钟,内容,回复状态\n' +
      formatLocalTime(START) + ',1,你好,模型判断不回（模型起草）\n')
    expect((await readCommentHistory(dir, file)).rows[0]?.status).toBe('模型判断不回 · 旧记录未保存具体原因')
  })

  it('下播收尾，再开播是新文件；同一分钟就加后缀，不覆盖', async () => {
    const r = make()
    r.setLive(START, 'seen')
    r.record(entry('测试用户A', '第一场'))
    r.setLive(undefined)
    await r.flush()
    expect(r.getInfo()).toBeNull()
    r.setLive(START + 10_000, 'seen')
    r.record(entry('测试用户A', '第二场'))
    await r.flush()
    expect(await csvFiles()).toEqual(['评论-2026-12-12-1326-2.csv', '评论-2026-12-12-1326.csv'])
    expect((await rows('评论-2026-12-12-1326.csv')).slice(1).map((x) => x[3])).toEqual(['第一场'])
    expect((await rows('评论-2026-12-12-1326-2.csv')).slice(1).map((x) => x[3])).toEqual(['第二场'])
  })
})

describe('按场回看', () => {
  it('重启后整屏都是旧行，首批保护从看到首屏计时，后续第一条新提问可回复', async () => {
    const a = make()
    a.setLive(START)
    a.record(entry('观众', '还有货吗', { messageId: 'old' }))
    await a.stop()
    const recorder = make()
    recorder.setLive(START)
    const submit = vi.fn()
    const replier = createReplyProposer({
      now: () => t,
      engine: { getState: () => ({ mode: 'running', liveStartedAt: START, pending: [], recent: [] }), submit },
      getConfig: () => ({ enabled: true, level: 'auto', minIntervalSec: 10, maxPerSession: 60 })
    })
    submit.mockImplementation((req) => ({ ...req, id: 'action', status: 'succeeded', statusAt: t, createdAt: t }))
    let say!: (c: PageComment) => void
    const assistant = createCommentAssistant({
      now: () => t, tickMs: 0, recorder, replier,
      onComment(listener) { say = listener; return () => undefined },
      getAnswers: () => [{ id: 'a', keywords: ['还有货'], answer: '请看商品页库存' }]
    })
    const old = { user: '观众', text: '还有货吗', id: 'read1', at: t, messageId: 'old', snapshotIndex: 0 }
    say(old)
    await recorder.flush()
    expect(submit).not.toHaveBeenCalled()
    t += 6000
    say({ id: 'read2', user: '观众', text: old.text, messageId: 'new', at: t })
    say({ ...old, id: 'read3', at: t })
    t += 180_000
    say({ ...old, id: 'read4', at: t, messageId: 'new' })
    expect(assistant.getState().recentCount).toBe(1)
    await recorder.stop()
    assistant.stop()
    expect(submit).toHaveBeenCalledTimes(1)
    expect((await readCommentHistory(dir)).rows.map((r) => r.status)).toEqual([undefined, '已发送'])
  })

  it('重启恢复前先去重，旧评论不再触发判断，回看只增加处理状态', async () => {
    const a = make()
    a.setLive(START)
    a.record(entry('测试昵称', '有几种颜色？', { messageId: 'old', skipReason: '未命中可用的标准答案' }))
    await a.stop()
    const b = make()
    const accepted = vi.fn()
    b.setLive(START)
    b.record(entry('测试昵称', '有几种颜色？', { messageId: 'old', snapshotIndex: 0 }), accepted)
    await b.flush()
    b.record(entry('测试昵称', '有几种颜色？', { messageId: 'old' }), accepted)
    b.record(entry('测试昵称', '有几种颜色？', {
      messageId: 'new', reply: { text: '这是回复原文', getStatus: () => ({ label: '已发送', final: true }) }
    }), accepted)
    await b.stop()
    expect(accepted).toHaveBeenCalledTimes(1)
    const history = await readCommentHistory(dir)
    expect(history.rows.map((row) => row.status)).toEqual(['未命中可用的标准答案', '已发送'])
    expect(history.rows[0]?.user).toBe('测试昵称')
    expect(JSON.stringify(history)).not.toMatch(/回复原文|old|new/)
  })

  it('评论回看标注本机昵称与消息类型，自己的回复和观众同文分开', async () => {
    const r = make()
    r.setLive(START)
    r.record(entry('@甲', '好'))
    r.record(entry('乙', '好', { type: '观众回复' }))
    r.record(entry('店铺', '好', { own: true }))
    await r.stop()
    expect((await readCommentHistory(dir)).rows.map(({ user, type }) => [user, type])).toEqual([
      ['@甲', '评论'], ['乙', '观众回复'], ['店铺', '软件回复']
    ])
  })

  it('没有状态列的旧场次仍能回看，不推测未回复的原因', async () => {
    await writeFile(join(dir, recordFileName(START)), csvLine(['时间', '开播后第几分钟', '内容']) + csvLine([formatLocalTime(START), '1', '这是什么颜色']))
    expect((await readCommentHistory(dir)).rows).toEqual([{ time: formatLocalTime(START), minute: 1, text: '这是什么颜色' }])
  })

  it('不用话术记录也能分场，按时间升序，同秒保留采集顺序和昵称', async () => {
    const r = make()
    r.setLive(START, 'seen')
    r.record(entry('昵称', '跨天', { at: START + 12 * 60 * MIN }))
    r.record(entry('昵称', '@同秒第一条', { messageId: '123' }))
    r.record(entry('昵称', '第二条,"内容"\n换行'))
    r.setLive(undefined)
    r.setLive(START + 10_000, 'seen')
    r.record(entry('昵称', '第二场'))
    r.setLive(undefined)
    await r.flush()
    const latest = await readCommentHistory(dir)
    expect(latest.files).toEqual([recordFileName(START, 1), recordFileName(START)])
    expect(latest.rows.map((row) => row.text)).toEqual(['第二场'])
    expect((await readCommentHistory(dir, recordFileName(START - MIN))).rows).toEqual([])
    const first = await readCommentHistory(dir, recordFileName(START))
    expect(first.rows).toMatchObject([
      { time: '2026-12-12 13:26:00', minute: 1, text: '@同秒第一条' },
      { time: '2026-12-12 13:26:00', minute: 1, text: '第二条,"内容"\n换行' },
      { time: '2026-12-13 01:26:00', minute: 721, text: '跨天' }
    ])
  })

  it('历史文件同编号跨页只展示一次，采用实际处理结果，保留无编号同秒连发与不同编号，不改文件', async () => {
    const name = recordFileName(START)
    const id = 'm' + 'a'.repeat(32)
    const line = (key: string, status: string, at = START) => csvLine([formatLocalTime(at), '1', '甲', '同文', status, key])
    const raw = CSV_BOM + csvLine(['时间', '开播后第几分钟', '昵称', '内容', '回复状态', '评论标识']) +
      line(id, '页面重读，仅记录') + line('', '').repeat(98) + line('m' + 'b'.repeat(32), '已暂停') +
      line(id, '已发送（模型起草）', START + 2000) + line(id, '首批评论，仅记录', START + 3000)
    await writeFile(join(dir, name), raw)
    for (let i = 0; i < 2; i++) {
      const h = await readCommentHistory(dir, name)
      expect(h.rows).toHaveLength(100)
      expect(h.rows[0]).toEqual({ time: formatLocalTime(START), minute: 1, text: '同文', user: '甲', status: '已发送（模型起草）' })
      expect(h.rows.at(-1)?.status).toBe('已暂停')
    }
    expect(await readFile(join(dir, name), 'utf8')).toBe(raw)
  })

  it('RD-0104：同一条评论有好几行时，“没发出去”比没提回复的原因更明确', async () => {
    const name = recordFileName(START)
    const line = (status: string) => csvLine([formatLocalTime(START), '1', '甲', '同文', status, 'm' + 'a'.repeat(32)])
    await writeFile(join(dir, name), CSV_BOM + csvLine(['时间', '开播后第几分钟', '昵称', '内容', '回复状态', '评论标识']) + line('未识别为问题') + line('没发出去，原因不知道（运营手动）'))
    expect((await readCommentHistory(dir, name)).rows.map((r) => r.status)).toEqual(['没发出去，原因不知道（运营手动）'])
  })

  it('历史文件无编号或占位编号（0/-/null/undefined）与同文行绝不合并，原始文件不变', async () => {
    const name = recordFileName(START)
    const raw = CSV_BOM + csvLine(['时间', '开播后第几分钟', '昵称', '内容', '回复状态', '评论标识']) +
      csvLine([formatLocalTime(START), '1', '甲', '同文', '已发送', '0']) +
      csvLine([formatLocalTime(START + 1000), '1', '甲', '同文', '已暂停', '-']) +
      csvLine([formatLocalTime(START + 2000), '1', '甲', '同文', '', 'null']) +
      csvLine([formatLocalTime(START + 3000), '1', '甲', '同文', '', 'undefined']) +
      csvLine([formatLocalTime(START + 4000), '1', '甲', '同文', '', ''])
    await writeFile(join(dir, name), raw)
    expect(await correctedViewerCount(dir, name)).toBeUndefined()
    const history = await readCommentHistory(dir, name)
    expect(history.rows).toHaveLength(5)
    expect(await readFile(join(dir, name), 'utf8')).toBe(raw)
  })

  it('没有评论时为空，忽略其他文件，不接受路径或非字符串', async () => {
    await writeFile(join(dir, '其他.csv'), '与本场无关')
    expect(await readCommentHistory(dir)).toEqual({ files: [], selected: null, rows: [] })
    await expect(readCommentHistory(dir, '../' + recordFileName(START))).rejects.toThrow('评论场次无效')
    await expect(readCommentHistory(dir, {})).rejects.toThrow('评论场次无效')
  })
})

describe('重启续写', () => {
  async function firstRun() {
    const r = make()
    r.setLive(START, 'seen')
    r.setLive(START - 10 * MIN, 'manual')
    t += MIN
    r.record(entry('测试用户A', '重启前'))
    await r.stop()
  }

  it('没下播、30 分钟内重开：接着写同一个文件，表头不重复，分钟按原来的开播时间', async () => {
    await firstRun()
    t += 5 * MIN
    const r = make()
    // 重启后页面读不到时长，开播时间从这次看到“直播中”起算（偏晚）
    r.setLive(t, 'seen')
    await r.flush()
    expect(r.getInfo()?.count).toBe(1)
    r.record(entry('测试用户B', '重启后'))
    // 重启前那条又从页面上读到了，不重复写
    r.record(entry('测试用户A', '重启前', { snapshotIndex: 0 }))
    await r.flush()
    expect(await csvFiles()).toEqual(['评论-2026-12-12-1316.csv'])
    const all = await rows('评论-2026-12-12-1316.csv')
    expect(all.filter((x) => x[0] === '时间')).toHaveLength(1)
    expect(all.slice(1).map((x) => [x[3], x[1]])).toEqual([
      ['重启前', '12'],
      ['重启后', '17']
    ])
    expect(r.getInfo()?.count).toBe(2)
  })

  it('关掉超过 30 分钟再开：新文件', async () => {
    await firstRun()
    t += 31 * MIN
    const r = make()
    r.setLive(t, 'seen')
    r.record(entry('测试用户B', '新的'))
    await r.flush()
    expect(await csvFiles()).toHaveLength(2)
  })

  it('页面读到的开播时间晚于上一场最后活动：新的一场', async () => {
    await firstRun()
    t += 5 * MIN
    const r = make()
    r.setLive(t - MIN, 'page')
    r.record(entry('测试用户B', '新的'))
    await r.flush()
    expect(await csvFiles()).toHaveLength(2)
  })

  it('上一场正常下播了：新文件', async () => {
    const a = make()
    a.setLive(START, 'seen')
    a.record(entry('测试用户A', '一'))
    a.setLive(undefined)
    await a.stop()
    t += 2 * MIN
    const b = make()
    b.setLive(t, 'seen')
    b.record(entry('测试用户A', '二'))
    await b.flush()
    expect(await csvFiles()).toEqual(['评论-2026-12-12-1326.csv', '评论-2026-12-12-1328.csv'])
  })
})

describe('去重', () => {
  it('同场反复乱序重绘 20 次，保留真实连发的次数、不同观众同文和新插入的评论', async () => {
    const r = make()
    r.setLive(START)
    await r.flush()
    const accepted = vi.fn()
    const screen = (users: string[]) => users.forEach((u, snapshotIndex) => r.record(entry(u, '有货吗', { snapshotIndex }), accepted))
    screen(['甲', '甲', '乙', '丙'])
    for (let i = 0; i < 20; i++) screen(i % 2 ? ['甲', '甲', '乙', '丙'] : ['丙', '乙', '甲', '甲'])
    screen(['乙', '丁', '甲', '丙', '甲', '甲'])
    await r.flush()
    expect((await rows(recordFileName(START))).slice(1).map((x) => x[2])).toEqual(['甲', '甲', '乙', '丙', '丁', '甲'])
    expect(accepted).toHaveBeenCalledTimes(6)
    expect(r.getInfo()?.count).toBe(6)
    await r.stop()
  })

  it('相隔 5 秒和 3 分钟旧批次反复重现，保留同一人新追加的同文，记录和回看计数一致', async () => {
    const r = make()
    r.setLive(START)
    await r.flush()
    const batch = (names: string[]) => names.forEach((name, snapshotIndex) => r.record(entry(name, '有货吗', { snapshotIndex })))
    batch(['甲', '乙', '丙'])
    t += 5000
    batch(['丙', '乙', '甲'])
    r.record(entry('甲', '有货吗', { appended: true }))
    await r.flush()
    expect(r.getInfo()?.count).toBe(4)
    for (let i = 0; i < 1000; i++) r.record(entry('路人', '内容' + i))
    t += 180_000
    for (let i = 0; i < 100; i++) batch(['丙', '乙', '甲'])
    r.record(entry('甲', '有货吗', { appended: true }))
    await r.flush()
    const history = await readCommentHistory(dir)
    expect(history.rows.filter((r) => r.text === '有货吗')).toHaveLength(5)
    expect(history.rows).toHaveLength(1005)
    expect(r.getInfo()?.count).toBe(1005)
    await r.stop()
  })

  it('跨批次相隔数分钟的旧消息以编号识别，同文新编号都保留', async () => {
    const r = make()
    r.setLive(START)
    for (const delay of [0, 5000, 180_000]) {
      t += delay
      r.record(entry('甲', '好', { messageId: '原消息', snapshotIndex: 0 }))
      if (delay) r.record(entry('甲', '好', { messageId: '又问' + delay, appended: true }))
    }
    await r.stop()
    expect((await readCommentHistory(dir)).rows.map((row) => row.time)).toEqual([START, START + 5000, START + 185_000].map(formatLocalTime))
  })

  it('整屏重读时编号消失或补齐都不重复，独立的消息编号不能合并', async () => {
    const r = make()
    r.setLive(START)
    const screen = (ids: (string | undefined)[]) => ids.forEach((messageId, snapshotIndex) => {
      r.record(entry('甲', '好', { snapshotIndex, messageId }))
    })
    screen(['a', undefined])
    screen([undefined, undefined])
    screen(['a', 'b'])
    screen(['b', 'a', 'c'])
    screen([undefined, 'a', 'c'])
    await r.stop()
    expect((await rows(recordFileName(START))).slice(1)).toHaveLength(3)
  })

  it('恢复时首屏顺序变化，新消息插入旧行之间，连续回放不重复', async () => {
    const a = make()
    a.setLive(START)
    for (const text of ['一', '二', '二', '三']) a.record(entry('甲', text))
    await a.stop()
    const b = make()
    b.setLive(START)
    const accepted = vi.fn()
    for (let i = 0; i < 12; i++) {
      for (const [snapshotIndex, text] of ['三', '二', '新', '一', '二'].entries()) b.record(entry('甲', text, { snapshotIndex }), accepted)
    }
    await b.flush()
    expect(accepted).toHaveBeenCalledTimes(1)
    expect(await b.setLive(undefined)).toMatchObject({ comments: 5 })
    await b.stop()
  })

  it('页面重叠、虚拟列表重复出现的同一条只记一次；不同的人说同样的话都记', async () => {
    const r = make()
    r.setLive(START, 'seen')
    r.record(entry('测试用户A', '已拍'))
    r.record(entry('测试用户B', '已拍'))
    r.record(entry('测试用户A', '已拍', { snapshotIndex: 0 }))
    await r.flush()
    t += 10 * MIN
    r.record(entry('测试用户A', ' 已拍 ', { snapshotIndex: 0 }))
    r.record(entry('测试用户C', '已拍'))
    await r.flush()
    expect((await rows('评论-2026-12-12-1326.csv')).slice(1).map((x) => x[2])).toEqual(['测试用户A', '测试用户B', '测试用户C'])
  })

  it('没有编号时，同一个人连续的两次发言都记；重启后分批重放旧列表，只追加新的一次', async () => {
    const a = make()
    a.setLive(START, 'seen')
    a.record(entry('甲', '好', { snapshotIndex: 0 }))
    a.record(entry('甲', '好'))
    a.record(entry('乙', '有货吗'))
    t += 50 * MIN
    await a.stop()
    const b = make()
    b.setLive(t, 'seen')
    b.record(entry('甲', '好', { snapshotIndex: 0 }))
    await b.flush()
    b.record(entry('甲', '好', { appended: true }))
    b.record(entry('乙', '有货吗', { appended: true }))
    b.record(entry('甲', '好', { appended: true }))
    b.setLive(undefined)
    await b.flush()
    expect((await rows(recordFileName(START))).slice(1).map((r) => r[3])).toEqual(['好', '好', '有货吗', '好'])
  })

  it('重连整屏重读时补上新出现的行，后面的旧行仍要去重', async () => {
    const r = make()
    r.setLive(START, 'seen')
    r.record(entry('甲', '第一条'))
    r.record(entry('乙', '第三条'))
    for (const [snapshotIndex, text] of ['第一条', '第二条', '第三条', '第三条'].entries()) {
      r.record(entry(snapshotIndex === 0 ? '甲' : '乙', text, { snapshotIndex }))
    }
    await r.flush()
    expect((await rows(recordFileName(START))).slice(1).map((r) => r[3])).toEqual(['第一条', '第三条', '第二条', '第三条'])
  })

  it('整场按消息编号去重，续写时不依赖首屏顺序，不把原始编号写入文件，不跨场去重', async () => {
    const a = make()
    const first = { messageId: 'message-001' }
    const second = { messageId: 'message-002' }
    a.setLive(START, 'seen')
    a.record(entry('甲', '好', first))
    a.record(entry('甲', '好', second))
    a.record(entry('甲', '好', first))
    t += 60 * MIN
    await a.stop()
    const b = make()
    b.setLive(t, 'seen')
    b.record(entry('甲', '好', second))
    b.record(entry('乙', '新消息'))
    b.record(entry('甲', '好', first))
    b.setLive(undefined)
    b.setLive(t + MIN, 'seen')
    b.record(entry('甲', '好', first))
    await b.flush()
    const all = await rows(recordFileName(START))
    expect(all.slice(1).map((r) => r[3])).toEqual(['好', '好', '新消息'])
    expect(JSON.stringify(all)).not.toContain('message-')
    expect((await rows(recordFileName(t + MIN))).slice(1).map((r) => r[3])).toEqual(['好'])
  })

  it('超过 30 分钟，同一个人同样的话再记一次', async () => {
    const r = make()
    r.setLive(START, 'seen')
    r.record(entry('测试用户A', '已拍'))
    await r.flush()
    t += 31 * MIN
    r.record(entry('测试用户A', '已拍'))
    await r.flush()
    expect(r.getInfo()?.count).toBe(2)
  })

  it('同一条评论经历百次重绘、滚动、重连、重启和回复状态变化后仅保留 1 条，同人隔秒/隔分连发、不同人同文与不同场次同文全部保留', async () => {
    let status = { label: '等运营确认', final: false }
    const a = make()
    a.setLive(START, 'page')
    await a.flush()
    // 第 1 条：带回复状态流转的原评论
    a.record(entry('甲', '可以开票吗', { messageId: 'm1', reply: { text: '可备注抬头', getStatus: () => status } }))
    // 百次重绘、滚动回放（在等运营确认与已发送两个状态之间反复出现）
    for (let i = 0; i < 60; i++) {
      a.record(entry('甲', '可以开票吗', { messageId: 'm1', snapshotIndex: 0 }))
    }
    status = { label: '已发送', final: true }
    for (let i = 0; i < 40; i++) {
      a.record(entry('甲', '可以开票吗', { messageId: 'm1', snapshotIndex: 0 }))
    }
    // 隔 5 秒同人真实同文连发 + 不同人同文
    t += 5_000
    a.record(entry('甲', '可以开票吗', { appended: true }))
    a.record(entry('乙', '可以开票吗', { appended: true }))
    await a.stop()

    // 模拟软件重启续写 + 重连整屏重放 + 隔 3 分钟同人真实同文连发
    t += 3 * MIN
    const b = make()
    b.setLive(START, 'page')
    for (let i = 0; i < 10; i++) {
      b.record(entry('甲', '可以开票吗', { messageId: 'm1', snapshotIndex: 0 }))
      b.record(entry('甲', '可以开票吗', { snapshotIndex: 1 }))
      b.record(entry('乙', '可以开票吗', { snapshotIndex: 2 }))
    }
    b.record(entry('甲', '可以开票吗', { appended: true }))
    const ended1 = await b.setLive(undefined)
    expect(ended1).toMatchObject({ comments: 4 })

    // 不同场次同人同文（甚至同 messageId）保留不跨场合并
    t += MIN
    b.setLive(t, 'page')
    b.record(entry('甲', '可以开票吗', { messageId: 'm1' }))
    const ended2 = await b.setLive(undefined)
    expect(ended2).toMatchObject({ comments: 1 })
    await b.stop()

    const session1 = await readCommentHistory(dir, recordFileName(START))
    expect(session1.rows).toHaveLength(4)
    expect(session1.rows.filter((r) => r.user === '甲')).toHaveLength(3)
    expect(session1.rows[0]?.status).toBe('已发送')
    const session2 = await readCommentHistory(dir, recordFileName(t))
    expect(session2.rows).toHaveLength(1)
  })

  it('防公式注入后的内容也能去重', async () => {
    const r = make()
    r.setLive(START, 'seen')
    r.record(entry('=测试', '-1'))
    await r.flush()
    r.record(entry('=测试', '-1', { snapshotIndex: 0 }))
    await r.flush()
    expect((await rows('评论-2026-12-12-1326.csv')).slice(1)[0]!.slice(2, 4)).toEqual(["'=测试", "'-1"])
    expect(r.getInfo()?.count).toBe(1)
  })
})

describe('写入', () => {
  function countingFs() {
    const state = { appends: 0, fail: undefined as string | undefined }
    /** 等下一次追加写真正落盘（不靠等多少毫秒） */
    let waiters: (() => void)[] = []
    const nextAppend = (): Promise<void> => new Promise((resolve) => waiters.push(resolve))
    const fs: RecorderFs = {
      mkdir: (p, o) => fsp.mkdir(p, o),
      appendFile: async (p, d) => {
        if (state.fail) throw Object.assign(new Error('写失败'), { code: state.fail })
        await fsp.appendFile(p, d, 'utf8')
        state.appends++
        const done = waiters
        waiters = []
        for (const w of done) w()
      },
      writeFile: (p, d) => fsp.writeFile(p, d, 'utf8'),
      readFile: (p, e) => fsp.readFile(p, e),
      stat: (p) => fsp.stat(p),
      readdir: (p) => fsp.readdir(p),
      unlink: (p) => fsp.unlink(p)
    }
    return { fs, state, nextAppend }
  }

  it('攒一批再写：到时间或攒够条数', async () => {
    // 只假 setTimeout：攒批的定时器由测试推进；文件读写是真的，用“等写入完成”而不是“等几毫秒”来同步
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { fs, state, nextAppend } = countingFs()
    const r = make({ fs, flushMs: 30, batchSize: 5 })
    try {
      r.setLive(START, 'seen')
      // 等场次打开（打开要读写文件，排在同一个队列里，flush 会等它做完）
      await r.flush()
      r.record(entry('测试用户A', '1'))
      r.record(entry('测试用户A', '2'))
      // 没到时间、没攒够：攒批定时器还挂着，没有写
      vi.advanceTimersByTime(29)
      expect(vi.getTimerCount()).toBe(1)
      expect(state.appends).toBe(0)

      // 到时间自己写：flushMs 一到，定时器把攒着的写掉（等这次写真正落盘）
      const timed = nextAppend()
      vi.advanceTimersByTime(1)
      expect(vi.getTimerCount()).toBe(0)
      await timed
      expect(state.appends).toBe(1)

      // 攒够 5 条立刻写，不等定时器
      const batched = nextAppend()
      for (let i = 0; i < 5; i++) r.record(entry(`测试用户${i}`, '凑够'))
      await batched
      expect(state.appends).toBe(2)
      // 条数在写完之后才更新：等队列做完再看；这时没有攒着的了，不会再写
      await r.flush()
      expect(state.appends).toBe(2)
      expect(r.getInfo()?.count).toBe(7)
    } finally {
      vi.useRealTimers()
      await r.stop()
    }
  })

  it('下播最后一批写失败，等待补写后只归类一次，保留本场开头和末尾', async () => {
    const { fs, state } = countingFs()
    const r = make({ fs, retryMs: 60_000 })
    const classify = vi.fn(async () => '[{"id":0,"category":"提问"},{"id":1,"category":"好评"}]')
    r.setClassifier!(() => classify)
    r.setLive(START)
    r.record(entry('甲', '有货吗'))
    await r.flush()
    state.fail = 'EBUSY'
    r.record(entry('乙', '满意'))
    await r.setLive(undefined)
    expect(classify).not.toHaveBeenCalled()
    state.fail = undefined
    await r.flush()
    await r.stop()
    expect(classify).toHaveBeenCalledTimes(1)
    expect((await readCommentHistory(dir)).rows.map((row) => row.category)).toEqual(['提问', '好评'])
  })

  it('追加已落盘但返回错误，重试不能重复追加无编号整批', async () => {
    const { fs } = countingFs()
    const append = fs.appendFile
    fs.appendFile = async (path, data) => {
      await append(path, data)
      fs.appendFile = append
      throw new Error('写完后关闭报错')
    }
    const r = make({ fs })
    r.setLive(START)
    for (let i = 0; i < 3; i++) r.record(entry('甲', '同文'))
    await Promise.all([r.flush(), r.flush()])
    await r.stop()
    expect((await rows(recordFileName(START))).slice(1)).toHaveLength(3)
  })

  it('写失败（文件被占用）：只告警一次，评论留着，能写了接着写', async () => {
    const { fs, state } = countingFs()
    const alerts: string[] = []
    let recovered = 0
    const r = make({ fs, onAlert: (m) => alerts.push(m), onRecovered: () => recovered++ })
    r.setLive(START, 'seen')
    state.fail = 'EBUSY'
    r.record(entry('测试用户A', '一'))
    await r.flush()
    r.record(entry('测试用户B', '二'))
    await r.flush()
    expect(alerts).toEqual(['评论记录写不进去（文件可能被 Excel 打开了，关掉后会接着写）'])
    expect(r.getInfo()).toMatchObject({ count: 0, failing: true })
    state.fail = undefined
    r.record(entry('测试用户C', '三'))
    await r.flush()
    expect(recovered).toBe(1)
    expect(r.getInfo()).toMatchObject({ count: 3, failing: false })
    expect((await rows('评论-2026-12-12-1326.csv')).slice(1).map((x) => x[3])).toEqual(['一', '二', '三'])
  })

  it('写失败时下播了：剩下的还写进那一场的文件，不串到下一场', async () => {
    const { fs, state } = countingFs()
    const r = make({ fs })
    r.setLive(START, 'seen')
    state.fail = 'ENOSPC'
    r.record(entry('测试用户A', '第一场'))
    await r.flush()
    r.setLive(undefined)
    t += 5 * MIN
    r.setLive(t, 'seen')
    r.record(entry('测试用户B', '第二场'))
    state.fail = undefined
    await r.flush()
    expect((await rows('评论-2026-12-12-1326.csv')).slice(1).map((x) => x[3])).toEqual(['第一场'])
    expect((await rows('评论-2026-12-12-1331.csv')).slice(1).map((x) => x[3])).toEqual(['第二场'])
  })

  it('回调出错不影响记录', async () => {
    const { fs, state } = countingFs()
    const r = make({
      fs,
      onAlert: () => {
        throw new Error('坏回调')
      },
      onChange: () => {
        throw new Error('坏回调')
      }
    })
    r.setLive(START, 'seen')
    state.fail = 'EIO'
    r.record(entry('测试用户A', '一'))
    await r.flush()
    state.fail = undefined
    await r.flush()
    expect(r.getInfo()?.count).toBe(1)
  })
})

describe('过期清理', () => {
  it('启动时删掉 90 天前的记录文件，别的文件不动', async () => {
    const old = join(dir, '评论-2026-09-01-2000.csv')
    const recent = join(dir, '评论-2026-12-01-2000.csv')
    const other = join(dir, '别的文件.csv')
    for (const p of [old, recent, other]) await writeFile(p, 'x')
    const day = 24 * 60 * MIN
    const set = async (p: string, ago: number) => utimes(p, (t - ago) / 1000, (t - ago) / 1000)
    await set(old, 91 * day)
    await set(recent, 10 * day)
    await set(other, 200 * day)
    const r = make()
    // 创建时就会清理一次；再手动调一次确认结果
    await r.prune()
    expect((await readdir(dir)).sort()).toEqual(['评论-2026-12-01-2000.csv', '别的文件.csv'].sort())
  })
})

describe('假时钟下的心跳', () => {
  it('直播中定时记活动时间，供重启续写判断', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      const r = make({ heartbeatMs: MIN })
      r.setLive(START, 'seen')
      await r.flush()
      t += 20 * MIN
      vi.advanceTimersByTime(MIN)
      await r.flush()
      const marker = JSON.parse(await readFile(join(dir, 'current-session.json'), 'utf8')) as { lastActiveAt: number; ended: boolean }
      expect(marker).toMatchObject({ lastActiveAt: t, ended: false })
      await r.stop()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('软件回复列', () => {
  it('提了建议回复的评论：等有了结果再写，后面的行跟着等；记下回复原文和结果', async () => {
    const r = make()
    r.setLive(START, 'seen')
    let status = { label: '等运营确认', final: false }
    r.record(entry('测试用户A', '什么时候发货？', { messageId: 'shipping1', category: 'shipping', reply: { text: '48 小时内发', getStatus: () => status } }))
    r.record(entry('测试用户B', '好看'))
    await r.flush()
    expect(r.getInfo()?.count).toBe(0)
    r.record(entry('测试用户A', '什么时候发货？', { messageId: 'shipping1', snapshotIndex: 0 }))
    status = { label: '已发送', final: true }
    await r.flush()
    r.record(entry('测试用户A', '什么时候发货？', { messageId: 'shipping1' }))
    await r.flush()
    expect((await rows('评论-2026-12-12-1326.csv')).slice(1).map((x) => [x[3], x[8], x[9]])).toEqual([
      ['什么时候发货？', '48 小时内发', '已发送'],
      ['好看', '', '']
    ])
  })

  it('最多等 30 秒，到时间按当时的进展写', async () => {
    const r = make()
    r.setLive(START, 'seen')
    r.record(entry('测试用户A', '几天到？', { reply: { text: '两天到', getStatus: () => ({ label: '等运营确认', final: false }) } }))
    await r.flush()
    expect(r.getInfo()?.count).toBe(0)
    t += 31_000
    await r.flush()
    expect((await rows('评论-2026-12-12-1326.csv')).slice(1)[0]!.slice(8, 10)).toEqual(['两天到', '等运营确认'])
  })

  it('RD-0104：按过回车、还在看有没有出现的，过了 30 秒也等结论，免得写成“还在接着看”以后不再改', async () => {
    const r = make()
    r.setLive(START, 'seen')
    let status: { label: string; final: boolean; checking?: true } = { label: '发送后未能确认，还在接着看', final: false, checking: true }
    r.record(entry('测试用户A', '几天到？', { reply: { text: '两天到', getStatus: () => status } }))
    t += 31_000
    await r.flush()
    expect(r.getInfo()?.count).toBe(0)
    status = { label: '已发送', final: true }
    await r.flush()
    expect((await rows('评论-2026-12-12-1326.csv')).slice(1)[0]!.slice(8, 10)).toEqual(['两天到', '已发送'])
  })

  it('下播时不再等', async () => {
    const r = make()
    r.setLive(START, 'seen')
    r.record(entry('测试用户A', '几天到？', { reply: { text: '两天到', getStatus: () => undefined } }))
    r.setLive(undefined)
    await r.flush()
    expect((await rows('评论-2026-12-12-1326.csv')).slice(1)[0]!.slice(8, 10)).toEqual(['两天到', '已提出'])
  })

  it('还在看有没有出现时就下播、退出了：写下去就不会再改，不写“还在接着看”', async () => {
    const r = make()
    r.setLive(START, 'seen')
    const reply = (label: string) => ({ text: '两天到', getStatus: () => ({ label, final: false, checking: true as const }) })
    r.record(entry('测试用户A', '几天到？', { reply: reply('发送后未能确认，还在接着看') }))
    r.record(entry('测试用户B', '几天能到？', { reply: reply('发送后未能确认，还在接着看（运营手动）') }))
    r.setLive(undefined)
    await r.flush()
    expect((await rows('评论-2026-12-12-1326.csv')).slice(1).map((x) => x[9])).toEqual(['发送后未能确认', '发送后未能确认（运营手动）'])
  })

  it('软件自己发出去的回复读回来时标出来', async () => {
    const r = make()
    r.setLive(START, 'seen')
    r.record(entry('测试主播号', '两天到', { own: true }))
    await r.flush()
    expect((await rows('评论-2026-12-12-1326.csv')).slice(1)[0]!.slice(8, 10)).toEqual(['', '这条是软件发出的回复'])
  })

  it('续写旧版本的文件（没有新加的列）：按旧表头写，不破坏格式', async () => {
    const file = '评论-2026-12-12-1326.csv'
    const oldHeader = ['时间', '开播后第几分钟', '昵称', '内容', '类型', '归类', '是否标红', '标红原因']
    await writeFile(join(dir, file), CSV_BOM + csvLine(oldHeader) + csvLine(['2026-12-12 13:26:30', '1', '测试用户A', '旧的', '', '其他', '', '']))
    await writeFile(join(dir, 'current-session.json'), JSON.stringify({ file, liveStartedAt: START, lastActiveAt: t, ended: false }))
    t += MIN
    const r = make()
    r.setLive(t, 'seen')
    r.record(entry('测试用户B', '新的', { own: true }))
    await r.flush()
    const all = await rows(file)
    expect(all.map((x) => x.length)).toEqual([8, 8, 8])
    expect(all[2]!.slice(2, 4)).toEqual(['测试用户B', '新的'])
    expect((await readCommentHistory(dir, file)).rows.map((r) => r.text)).toEqual(['旧的', '新的'])
  })
})
