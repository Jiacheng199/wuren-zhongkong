/**
 * 飞书“商品资料总库”的行 → 产品信息表的行。
 * 飞书里一行是一个颜色（一个公司货号），同一个抖店商品 ID 下面有 1–8 行；软件按商品 ID 查，所以按 ID 合成一款，
 * 公司货号当作这一款下面的 SKU（货号素材照旧能按货号找文件）。没有商品 ID 的行对不上直播间的商品，丢掉。
 */
import type { SheetRows } from '../config/products'

const ID = '抖店商品ID'
const STYLE = '公司货号'
const TITLE = '商品名称'

export function feishuRows(records: readonly Readonly<Record<string, string>>[]): { rows: SheetRows; skipped: number } {
  const names = [...new Set(records.flatMap((r) => Object.keys(r)))].filter((n) => n !== ID && n !== STYLE && n !== TITLE)
  const byId = new Map<string, Readonly<Record<string, string>>[]>()
  let skipped = 0
  for (const r of records) {
    const ids = (r[ID] ?? '').match(/\d{15,22}/g) ?? []
    if (ids.length !== 1) {
      skipped++
      continue
    }
    byId.set(ids[0]!, [...(byId.get(ids[0]!) ?? []), r])
  }
  const usedCode = new Set<string>()
  const rows: SheetRows = [['货号', 'SKU货号', '商品ID', '商品标题', ...names]]
  for (const [id, group] of byId) {
    const codes = group.map((r) => (r[STYLE] ?? '').trim()).map((c) => (c && !usedCode.has(c.toLowerCase()) ? c : ''))
    for (const c of codes) if (c) usedCode.add(c.toLowerCase())
    const style = codes.find(Boolean) ?? `ID${id}`
    group.forEach((r, i) => rows.push([style, codes[i] ?? '', id, (r[TITLE] ?? '').trim(), ...names.map((n) => (r[n] ?? '').trim())]))
  }
  return { rows, skipped }
}
