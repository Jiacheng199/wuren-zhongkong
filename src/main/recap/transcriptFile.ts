/** 读话术记录（src/main/voice/transcript.ts 写的 CSV），取出复盘要用的东西。格式改了两边要一起改 */
import { parseCsv, parseLocalTime } from '../comments/csv'

export interface TranscriptData {
  /** 开播时间（中途校正过的取最后一次） */
  startedAt?: number
  /** 记到的下播时间；后面又接着记了就不算 */
  endedAt?: number
  /** 最后一行的时间 */
  lastAt?: number
  sentences: number
  /** 提到了“N 号链接”，但判断不是要讲 */
  ignored: { at: number; text: string; cartIndex?: number; why: string }[]
  /** 听到了、也可能要讲，但没提交：等模型时运营自己动手了、改口了…… */
  unsent: { at: number; text: string; cartIndex: number; why: string }[]
  /** 说了“N 号”但没带“链接”、也没有动作词：软件完全没当口令，话术记录里没有备注。只拿来找疑似漏触发 */
  bare: { at: number; text: string }[]
  judge: { total: number; vetoed: number; rescued: number; failed: number }
  /** “软件重新打开，接着记这一场”的时间 */
  restarts: number[]
}

const STARTED = /开播时间(?:校正为)? (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/
/** 主播一口气说很久时，一句里能有好几条备注；离说完超过 3 秒的，前面写着号码是几点说的（voice/index.ts 的 finalNote） */
const CLOCK = '(?:(\\d{2}:\\d{2}:\\d{2}) )?'
const IGNORED = new RegExp(`${CLOCK}提到 (\\d+) 号链接，没触发讲解（(.*?)）(?=；|$)`, 'g')
const UNSENT = new RegExp(`${CLOCK}(?:模型复核：(\\d+) 号没提交（(.*?)）|提到 (\\d+) 号链接以后(运营自己动手了)，没有再切)(?=；|$)`, 'g')
const BARE = /(?:\d{1,3}|[一二两三四五六七八九十百]{1,5}) ?号/
const JUDGED = new RegExp(`${CLOCK}模型：(要讲 \\d+ 号|不讲)（((?:(?!），规则：).)*)），规则：(要讲 (\\d+) 号|不讲)`, 'g')

/** 备注里的几点几分几秒 → 时间戳。这句话说完的时间是 end，跨零点的往前一天 */
function clockBefore(end: number, clock: string | undefined): number {
  if (!clock) return end
  const [h, m, s] = clock.split(':').map(Number) as [number, number, number]
  const at = new Date(end).setHours(h, m, s, 0)
  return at > end ? new Date(at).setDate(new Date(at).getDate() - 1) : at
}

/** 同一场的几个文件（超过大小上限会换文件）按先后传进来 */
export function parseTranscript(contents: readonly string[]): TranscriptData {
  const data: TranscriptData = { sentences: 0, ignored: [], unsent: [], bare: [], judge: { total: 0, vetoed: 0, rescued: 0, failed: 0 }, restarts: [] }
  for (const content of contents) {
    for (const [time = '', , text = '', note = ''] of parseCsv(content)) {
      const at = parseLocalTime(time)
      if (at === undefined) continue
      data.lastAt = Math.max(data.lastAt ?? at, at)
      if (text === '') {
        const started = STARTED.exec(note)?.[1]
        if (started) data.startedAt = parseLocalTime(started) ?? data.startedAt
        if (note.startsWith('软件重新打开')) data.restarts.push(at)
        if (note.startsWith('下播 ')) data.endedAt = at
        else if (!note.startsWith('（')) delete data.endedAt
        continue
      }
      delete data.endedAt
      data.sentences++
      for (const m of note.matchAll(IGNORED)) data.ignored.push({ at: clockBefore(at, m[1]), text, cartIndex: Number(m[2]), why: m[3]! })
      for (const m of note.matchAll(UNSENT)) data.unsent.push({ at: clockBefore(at, m[1]), text, cartIndex: Number(m[2] ?? m[4]), why: (m[3] ?? m[5])! })
      if (note === '' && BARE.test(text) && !/[月礼拜周]\S{0,4}号/.test(text)) data.bare.push({ at, text })
      const failed = note.split('模型复核没成').length - 1
      data.judge.total += failed
      data.judge.failed += failed
      for (const judged of note.matchAll(JUDGED)) {
        data.judge.total++
        const modelYes = judged[2] !== '不讲'
        const ruleYes = judged[4] !== '不讲'
        if (modelYes && !ruleYes) data.judge.rescued++
        if (!modelYes) {
          if (ruleYes) data.judge.vetoed++
          const ruleIndex = judged[5]
          data.ignored.push({ at: clockBefore(at, judged[1]), text, ...(ruleIndex ? { cartIndex: Number(ruleIndex) } : {}), why: `模型：${judged[3]}` })
        }
      }
    }
  }
  return data
}
