/** 把同一个商品的几行（一行一个颜色）合成一份能给回复模型看的资料。只认白名单里的列。 */
import { PRODUCT_FACT_COLUMNS, type ProductFact } from '@shared/productCatalog'

/** 单元格里这些写法等于没填：不给模型，免得它照着念“未定” */
const EMPTY = /^(无|没有|未定|待定|不填写?|未填写?|暂无|未知|不详|待(核实|确认|补充)|n\/?a|[-—_/\\.。、]+)$/i
/** 同一款鞋不分颜色的几项：有一行写了就算整款的。别的（材料、加绒、跟高……）只写了部分颜色时，没写的颜色就是不知道 */
const WHOLE_STYLE = new Set(['品牌', '尺码范围', '尺码建议'])
/** 表头比的时候会去掉括号里的说明；“材质（内部编码）”这种，不能因为括号外面像“材质”就放出去 */
const INTERNAL_HEADER = /价|成本|ROI|库存|ERP|内部|编码|货号/i
const MAX_VALUE = 120
const MAX_SELLING = 300
const MAX_GROUPS = 4

const headerKey = (s: string): string => s.normalize('NFKC').replace(/[(【[].*?[)】\]]/g, '').replace(/[\s*:_-]/g, '').toUpperCase()

export function cleanCell(raw: string | undefined): string {
  const t = (raw ?? '').replace(/[<>]/g, ' ').replace(/\s+/g, ' ').trim()
  return EMPTY.test(t) ? '' : t
}

const clip = (s: string, max: number): string => (Array.from(s).length > max ? Array.from(s).slice(0, max).join('') + '…' : s)

function shape(label: string, value: string, unit?: string): string {
  if (label === '内里加绒') return value === '是' ? '加绒' : value === '否' ? '不加绒' : value
  return unit && /^[\d.\s~～—-]+$/.test(value) ? `${value} ${unit}` : value
}

/** rows：表头 → 原文。同一列各颜色一样就写一个值；不一样、或者只写了部分颜色，就按颜色分开写；分不清是哪个颜色的就不给 */
export function mergeFacts(rows: readonly Readonly<Record<string, string>>[]): ProductFact[] {
  const table = rows.map((r) => new Map(Object.entries(r).filter(([k]) => !INTERNAL_HEADER.test(k)).map(([k, v]) => [headerKey(k), cleanCell(v)])))
  const read = (row: Map<string, string>, names: readonly string[]): string => names.map((n) => row.get(headerKey(n)) ?? '').find(Boolean) ?? ''
  const allColors = [...new Set(table.map((row) => read(row, ['颜色'])))]
  const out: ProductFact[] = []
  for (const { label, columns, unit } of PRODUCT_FACT_COLUMNS) {
    const cells = table.map((row) => ({ color: read(row, ['颜色']), value: read(row, columns) })).filter((c) => c.value)
    const distinct = [...new Set(cells.map((c) => c.value))]
    const partial = !WHOLE_STYLE.has(label) && allColors.some((color) => !cells.some((c) => c.color === color))
    if (distinct.length === 0) continue
    let value: string
    if (label === '颜色') value = distinct.join('、')
    else if (distinct.length === 1 && !partial) value = shape(label, distinct[0]!, unit)
    else {
      const colors = new Map(distinct.map((v) => [v, [...new Set(cells.filter((c) => c.value === v).map((c) => c.color))]]))
      const all = [...colors.values()].flat()
      if (distinct.length > MAX_GROUPS || all.some((c) => !c) || new Set(all).size !== all.length) continue
      value = distinct.map((v) => `${colors.get(v)!.join('、')} ${shape(label, v, unit)}`).join('；')
    }
    out.push({ label, value: clip(value, label === '卖点' ? MAX_SELLING : MAX_VALUE) })
  }
  return out
}
