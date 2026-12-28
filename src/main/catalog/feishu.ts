/**
 * 飞书“商品资料总库”的行 → 产品信息表的行。
 * 飞书里一行是一个颜色（一个公司货号），同一个抖店商品 ID 下面有 1–8 行；软件按商品 ID 查，所以按 ID 合成一款，
 * 公司货号当作这一款下面的 SKU（货号素材照旧能按货号找文件）。没有商品 ID 的行对不上直播间的商品，丢掉。
 */
import { splitAliases, type SheetRows } from '../config/products'

const ID = '抖店商品ID'
const STYLE = '公司货号'
const TITLE = '商品名称'
/** 和 buildTable 认货号的比法一样，不然全角半角、大小写不同的两个会让整张表用不了 */
const codeKey = (c: string): string => c.normalize('NFKC').trim().toLowerCase()
/** buildTable 会把“88E12”这种当成 Excel 弄坏的数字，整张表不收；一个怪货号不值得赔上全部商品 */
const looksBroken = (c: string): boolean => /^\d+(\.\d+)?e[+-]?\d+$/i.test(c)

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
    // 两个商品共用一个公司货号时归先出现的那个
    const codes = group.map((r) => splitAliases(r[STYLE] ?? '').filter((c) => !usedCode.has(codeKey(c)) && !looksBroken(c)))
    for (const c of codes.flat()) usedCode.add(codeKey(c))
    const style = codes.flat()[0] ?? `ID${id}`
    group.forEach((r, i) => rows.push([style, codes[i]!.join('、'), id, (r[TITLE] ?? '').trim(), ...names.map((n) => (r[n] ?? '').trim())]))
  }
  return { rows, skipped }
}
