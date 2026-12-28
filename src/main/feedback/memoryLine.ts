/**
 * 反馈里“软件和运行状态”的内存两行：谁占得多，这次打开以来有没有在涨。
 * 只写页面的叫法和数字，不写网址、标题。
 */
export interface ProcMem {
  pid: number
  /** Electron 给的进程类型；网络、声音这类辅助进程给 serviceName */
  type: string
  workingSetKB: number
  /** 不和别的进程共用的部分，只有 Windows 有 */
  privateKB?: number
}
export interface PageProc {
  pid: number
  label: string
}
export interface MemSample {
  /** 软件打开后第几分钟 */
  atMin: number
  mb: number
  screenMB?: number
}
export interface MemSummary {
  /** 软件自己占的：共用部分不重复算（Windows）；没有这个数的系统和 sumMB 一样 */
  ownMB: number
  /** 各进程的工作集直接相加：偏大，留着和以前的反馈比 */
  sumMB: number
  top: { label: string; mb: number }[]
  screenMB?: number
}

/** 大屏最重，走势里单独列；pageLabel 给大屏返回的要和这里一样 */
const SCREEN_LABEL = '直播大屏'
const TOP = 5
const TYPE_LABEL: Record<string, string> = {
  Browser: '主进程',
  GPU: '显卡进程',
  Tab: '其他页面',
  'network.mojom.NetworkService': '网络',
  'audio.mojom.AudioService': '声音'
}

const toMB = (kb: number): number => Math.round(kb / 1024)
const ownKB = (p: ProcMem): number => p.privateKB || p.workingSetKB

export function summarizeMemory(procs: readonly ProcMem[], pages: readonly PageProc[]): MemSummary {
  const byLabel = new Map<string, number>()
  let screenKB = 0
  for (const p of procs) {
    const labels = pages.filter((x) => x.pid === p.pid).map((x) => x.label)
    if (labels.includes(SCREEN_LABEL)) screenKB += ownKB(p)
    const label = labels.join('+') || (TYPE_LABEL[p.type] ?? '辅助进程')
    byLabel.set(label, (byLabel.get(label) ?? 0) + ownKB(p))
  }
  return {
    ownMB: toMB(procs.reduce((sum, p) => sum + ownKB(p), 0)),
    sumMB: toMB(procs.reduce((sum, p) => sum + p.workingSetKB, 0)),
    top: [...byLabel].sort((a, b) => b[1] - a[1]).slice(0, TOP).map(([label, kb]) => ({ label, mb: toMB(kb) })),
    ...(screenKB > 0 ? { screenMB: toMB(screenKB) } : {})
  }
}

/** 只留最近 max 个，默认 144 个（10 分钟一个，24 小时） */
export function pushSample(list: MemSample[], s: MemSample, max = 144): MemSample[] {
  list.push(s)
  if (list.length > max) list.splice(0, list.length - max)
  return list
}

/** 均匀抽 n 个，必含第一个和最后一个 */
export function pickTrend(list: readonly MemSample[], n = 12): MemSample[] {
  if (list.length <= n) return [...list]
  return Array.from({ length: n }, (_, i) => list[Math.round((i * (list.length - 1)) / (n - 1))]!)
}

export function memoryLines(now: MemSummary, trend: readonly MemSample[], free: { freeGB: number; totalGB: number }): string[] {
  const sum = now.sumMB === now.ownMB ? '各进程直接相加，共用部分重复算了' : `各进程直接相加是 ${now.sumMB} MB，共用部分重复算了`
  const top = now.top.map((t) => `${t.label} ${t.mb}`).join('、')
  const lines = [`内存：软件自己占 ${now.ownMB} MB（${sum}），电脑还剩 ${free.freeGB.toFixed(1)} GB（共 ${Math.round(free.totalGB)} GB）；最多的：${top}`]
  if (trend.length > 0) {
    const points = pickTrend(trend).map((s) => `${s.atMin} 分 ${s.mb}${s.screenMB !== undefined ? `（大屏 ${s.screenMB}）` : ''}`)
    lines.push(`内存走势（每 10 分钟记一次，单位 MB）：${points.join('｜')}`)
  }
  return lines
}
