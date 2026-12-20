import { describe, expect, it } from 'vitest'
import type { ActionRecord, LogEntry } from '@shared/types'
import type { MediaCue } from '../../main/media/types'
import { ALERT_CODE_LABEL, actionStatusLabel } from './format'
import { isMediaLog, mediaBarMode, mediaCompactText, mediaLogLabel, mediaLogLines, mergeMediaRows, recentMediaLogs } from './media'

const T = 1_765_000_000_000

const cue = (enabled: boolean, id = `c${Math.random()}`): MediaCue => ({
  id,
  name: '开场音效',
  enabled,
  triggers: ['欢迎来到'],
  source: { type: 'audio', file: 'a.mp3' } as MediaCue['source'],
  cooldownSec: 20,
  volume: 100
})

describe('快捷播放条显示方式', () => {
  it('没拿到设置（没有 window.wzkMedia、还在加载）时不显示', () => {
    expect(mediaBarMode(null, null, false)).toBe('hidden')
  })

  it('一条素材都没有：不占位置', () => {
    expect(mediaBarMode({ cues: [] }, null, false)).toBe('hidden')
    expect(mediaBarMode({ cues: [] }, null, true)).toBe('hidden')
  })

  it('素材都没启用：收成一行，点展开后完整显示', () => {
    const settings = { cues: [cue(false), cue(false)] }
    expect(mediaBarMode(settings, { playing: undefined }, false)).toBe('compact')
    expect(mediaCompactText(settings)).toBe('2 条素材，都没启用语音触发')
    expect(mediaBarMode(settings, null, true)).toBe('full')
  })

  it('有启用的素材：完整显示', () => {
    expect(mediaBarMode({ cues: [cue(false), cue(true)] }, null, false)).toBe('full')
  })

  it('正在播放时一定完整显示，“停止播放”要够得着', () => {
    const playing = { cueId: 'x', name: '开场音效', origin: { type: 'manual' } } as unknown as NonNullable<Parameters<typeof mediaBarMode>[1]>['playing']
    expect(mediaBarMode({ cues: [cue(false)] }, { playing }, false)).toBe('full')
  })
})

describe('操作日志里的播放记录', () => {
  let seq = 0
  const log = (at: number, patch: Partial<LogEntry> = {}): LogEntry => ({
    id: `l${++seq}`,
    at,
    feature: 'F5',
    kind: 'mediaCue',
    reason: { type: 'voice', text: '欢迎来到直播间', verb: '欢迎来到' },
    summary: '播放素材“开场音效”（语音“欢迎来到直播间”命中“欢迎来到”）：播完',
    status: 'succeeded',
    ...patch
  })
  const act = (at: number): ActionRecord => ({
    id: `a${++seq}`,
    kind: 'explain',
    feature: 'F2',
    level: 'confirm',
    cartIndex: 3,
    summary: '讲解 3 号',
    reason: { type: 'manual', by: 'operator' },
    createdAt: at,
    statusAt: at,
    status: 'succeeded'
  })

  it('只认 mediaCue', () => {
    expect(isMediaLog(log(T))).toBe(true)
    expect(isMediaLog(log(T, { kind: 'takeover' }))).toBe(false)
  })

  it('显示素材名、触发方式和结果；失败的结果和原因都能显示', () => {
    expect(mediaLogLines(log(T))).toEqual({ text: '播放素材“开场音效”（语音“欢迎来到直播间”命中“欢迎来到”）：播完', sub: '语音播素材 · 语音“欢迎来到直播间”' })
    const failed = log(T, { reason: { type: 'manual', by: 'operator' }, status: 'failed', summary: '播放素材“开场音效”（手动）：失败', detail: '输出设备找不到' })
    expect(mediaLogLines(failed).sub).toBe('语音播素材 · 运营手动')
    expect(actionStatusLabel(failed.status!)).toEqual({ text: '失败', tone: 'danger' })
    expect(actionStatusLabel('blocked').text).toBe('被拦下')
  })

  it('和动作记录按时间合在一起，新的在前，其他种类的日志不进来', () => {
    const rows = [act(T), act(T - 60_000)]
    const merged = mergeMediaRows(rows, [log(T - 30_000), log(T - 90_000), log(T - 10_000, { kind: 'takeover' })])
    expect(merged.map((r) => (r.type === 'media' ? `media@${(T - r.entry.at) / 1000}` : `act@${(T - (r.type === 'single' ? r.record.statusAt : 0)) / 1000}`))).toEqual([
      'act@0',
      'media@30',
      'act@60',
      'media@90'
    ])
  })

  it('最近 100 条日志全是自动续弹时，不挤掉已读的播放记录，轮询也不重复', () => {
    const played = log(T)
    const pops = Array.from({ length: 100 }, (_, i) => log(T + 100 - i, { kind: 'explainPop' }))
    expect(recentMediaLogs(pops, [played])).toEqual([played])
    const next = log(T + 101)
    expect(recentMediaLogs([next, played], [played])).toEqual([next, played])
  })

  it('同一商品连续两次人工再弹和之前的拦截各占一行，素材仍按时间穿插', () => {
    const manual = (at: number): ActionRecord => ({
      ...act(at), kind: 'explainPop', cartIndex: 3, reason: { type: 'manual', by: 'operator' }, status: 'succeeded'
    })
    const rows = [manual(T), manual(T - 1), { ...manual(T - 3), status: 'blocked' as const }]
    const cue = log(T - 2)
    expect(mergeMediaRows(rows, [cue]).map(r => r.type === 'single' ? r.record : r.entry)).toEqual([rows[0], rows[1], cue, rows[2]])
  })

  it('模型判断：要播的不显示（和播放记录重复），没播的、按规则播的照常显示', () => {
    const rows = mergeMediaRows([], [log(T, { mediaJudge: 'play' }), log(T - 1, { mediaJudge: 'skip', status: 'blocked' }), log(T - 2, { mediaJudge: 'cancelled' }), log(T - 3, { mediaJudge: 'rule' }), log(T - 4)])
    expect(rows.map((r) => r.type === 'media' && mediaLogLabel(r.entry).text)).toEqual(['没播', '没播', '按规则播', '成功'])
    expect(mediaLogLines(log(T, { mediaJudge: 'skip' })).sub).toBe('要不要播素材 · 语音“欢迎来到直播间”')
  })

  it('同一条日志不重复，最多 limit 行', () => {
    const e = log(T)
    expect(mergeMediaRows([], [e, e])).toHaveLength(1)
    const many = Array.from({ length: 40 }, (_, i) => log(T - i * 1000))
    expect(mergeMediaRows([], many, 25)).toHaveLength(25)
  })
})

describe('素材播放失败的告警', () => {
  it('告警码 mediaPlayFailed 有中文名', () => {
    expect(ALERT_CODE_LABEL.mediaPlayFailed).toBe('素材播放失败')
  })
})
