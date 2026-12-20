import { extname } from 'node:path'
import { unzipSync, zipSync } from 'fflate'
import { readSheet } from 'read-excel-file/node'
import { decodeText, parseCsv, type SheetRows } from '../config/products'

const MiB = 1024 * 1024

// 解包前限制各项声明大小。只把检查后的普通 XML 交给表格库，不再解压原始包。
async function workbook(bytes: Buffer) {
  const seen = new Set<string>()
  let total = 0
  let sheets = 0
  const parts = unzipSync(bytes, { filter(entry) {
    const name = entry.name.toLowerCase()
    total += entry.originalSize
    if (seen.size >= 128 || total > 16 * MiB || !Number.isSafeInteger(total) ||
        (entry.compression === 0 && entry.size !== entry.originalSize) ||
        seen.has(name) || /(^\/|\.\.|\\|:|externallinks|macrosheets|embeddings|connections|activex|vbaproject)/.test(name) ||
        !/(\/|\.xml|\.rels)$/.test(name)) throw new Error()
    seen.add(name)
    if (/^xl\/worksheets\/[^/]+\.xml$/.test(name)) sheets++
    return true
  } })
  if (sheets !== 1 || !parts['xl/workbook.xml'] || !parts['[Content_Types].xml']) throw new Error()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  for (const [name, part] of Object.entries(parts)) {
    const xml = decoder.decode(part)
    if (/\0|<!DOCTYPE|<!ENTITY|macroEnabled|TargetMode\s*=|<(?:[\w.-]+:)?(?:f|formula\d*|definedName|externalReference|hyperlink|oleObject|ddeLink)\b/i.test(xml)) throw new Error()
    if (/\.rels$/i.test(name) && /\bTarget\s*=\s*["'][^"']*[:&#]/i.test(xml)) throw new Error()
    if (name === 'xl/workbook.xml' && (xml.match(/<(?:[\w.-]+:)?sheet\b/gi)?.length !== 1 ||
        /\bstate\s*=\s*["'](?:hidden|veryHidden)["']/i.test(xml))) throw new Error()
    if (!/^xl\/worksheets\/[^/]+\.xml$/i.test(name)) continue
    if (/\b(?:hidden|veryHidden)\s*=\s*["'](?:1|true)["']|<mergeCell\b/i.test(xml)) throw new Error()
    const addresses = new Set<string>()
    for (const cell of xml.matchAll(/<(?:[\w.-]+:)?c\b[^>]*>/gi)) {
      const address = /\sr\s*=\s*["']([A-Z]{1,2}[1-9]\d{0,2})["']/.exec(cell[0])?.[1]
      if (!address || addresses.has(address) || addresses.size >= 65536) throw new Error()
      addresses.add(address)
    }
  }
  return readSheet(Buffer.from(zipSync(parts, { level: 0 })))
}

export async function readSpendFile({ name, bytes }: { name: string; bytes: Buffer }): Promise<SheetRows> {
  const ext = extname(name).toLowerCase()
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > 8 * MiB) throw new Error('报表为空或超过 8 MB。')
  let rows: SheetRows
  if (ext === '.csv') {
    const text = decodeText(bytes)
    if (/[\0\uFFFD]/.test(text) || text.split(/[\r\n,\t]/, 65537).length > 65536) {
      throw new Error('单场 CSV 编码异常或数据过多。')
    }
    // 通用 CSV 解析器会容忍残缺的引号，投放数据必须拒绝可能错列的文件。
    let start = 0
    let quoted = false
    for (let i = 0; i < text.length; i++) {
      const c = text[i]!
      if (i - start > 8192) throw new Error('CSV 单元格过长。')
      if (quoted) {
        if (c !== '"') continue
        if (text[i + 1] === '"') i++
        else {
          if (i + 1 < text.length && !/[,\t\r\n]/.test(text[i + 1]!)) throw new Error('CSV 列分隔异常。')
          quoted = false
        }
      } else if (c === '"') {
        if (i !== start) throw new Error('CSV 引号位置异常。')
        quoted = true
      } else if (/[,\t\r\n]/.test(c)) start = i + 1
    }
    if (quoted) throw new Error('CSV 引号不完整，请重新导出。')
    rows = parseCsv(text)
  } else if (ext === '.xlsx') {
    try { rows = await workbook(bytes) } catch {
      throw new Error('请选择不含公式、宏或外链的单工作表 XLSX，检查文件是否损坏或解压后过大。')
    }
  } else throw new Error('请选 CSV 或 XLSX 报表。')
  for (const row of rows) {
    if (row.length > 512) throw new Error('报表列数过多。')
    for (const cell of row) {
      if (typeof cell === 'string' && (cell.length > 4096 || /^(?:[=+@]|-(?!-?$)|\\\\)|(?:https?|file|ftp):\/\//i.test(cell.trim()))) {
        throw new Error('请使用不含公式、外链或异常长文本的原始报表。')
      }
    }
  }
  return rows
}
