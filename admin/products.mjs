import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { cleanProductTable, isPublicProductColumn, PRODUCT_FACT_COLUMNS, PRODUCT_KEY_COLUMNS, PRODUCT_TABLE_MAX_BYTES, productHeaderKey } from '../src/shared/productCatalog.ts'
import { errorMessage, firstSelect, parseRecords, runLark, sanitizePublicText, sha256 } from './acceptance.mjs'

// 是哪张表只写在 Mac 部署的那份里（仓库是公开的）：WZK_PRODUCT_TABLE=多维表格编号/数据表编号
const productPlace = () => /^([A-Za-z0-9]{10,64})\/(tbl[A-Za-z0-9]{6,64})$/.exec(process.env.WZK_PRODUCT_TABLE ?? '')
const PRODUCT_FILE = '产品信息表.json'
const PRODUCT_ID = PRODUCT_KEY_COLUMNS[0]
// 只在 Mac 上用来挑行，不下发
const PRODUCT_LISTED = '店铺上架状态'
const PRODUCT_STAGE = '推进阶段'
const PRODUCT_RETRY_MS = 60 * 1000

// 断网、超时的原文里带着表的网址，不往直播电脑上显示
function productError(res) {
  return new Error(!res || res.error?.type === 'network' ? '连不上飞书，稍后自动再试' : errorMessage(res, '读取飞书产品信息表失败'))
}
function productCell(v) {
  if (Array.isArray(v)) return v.map(x => typeof x === 'object' ? (x?.text ?? x?.name ?? '') : String(x)).filter(Boolean).join('、')
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : ''
  return typeof v === 'string' ? sanitizePublicText(v, 300).replace(/\s+/g, ' ') : ''
}

/** 飞书记录 → 下发的表：只留白名单列；没有唯一商品 ID 的行、已放弃或已下架的颜色（同一商品还有别的颜色在卖时）不要 */
export function productRows(names, records) {
  // 飞书每次给的列、行顺序不固定，排好序再算版本，不然没改也会反复重发
  const columns = names.filter(isPublicProductColumn).sort()
  const groups = new Map()
  let listedWithoutId = 0
  for (const { fields: f } of records) {
    // 编号必须是文本：数字型的 19 位编号末尾已经失真
    const ids = typeof f[PRODUCT_ID] === 'string' ? f[PRODUCT_ID].match(/\d{15,22}/g) ?? [] : []
    if (ids.length !== 1) {
      if (firstSelect(f[PRODUCT_LISTED]) === '已上架') listedWithoutId++
      continue
    }
    const off = productCell(f[PRODUCT_STAGE]).includes('已放弃') || firstSelect(f[PRODUCT_LISTED]) === '已下架'
    const row = columns.map(c => c === PRODUCT_ID ? ids[0] : productCell(f[c]))
    ;(groups.get(ids[0]) ?? groups.set(ids[0], []).get(ids[0])).push({ off, row })
  }
  const rows = [...groups].sort(([a], [b]) => a < b ? -1 : 1).flatMap(([, all]) => {
    const selling = all.filter(x => !x.off)
    return (selling.length ? selling : all).map(x => x.row).sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)
  })
  return { columns, rows, products: groups.size, listedWithoutId }
}

async function readProductTable(run) {
  const place = productPlace()
  if (!place) throw new Error('Mac 管理后台还没设置飞书产品信息表是哪一张')
  const where = ['--base-token', place[1], '--table-id', place[2], '--as', 'user', '--format', 'json']
  const list = await run(['base', '+field-list', ...where])
  if (!list || list.ok !== true || !Array.isArray(list.data?.fields)) throw productError(list)
  const all = list.data.fields.map(f => f?.name).filter(n => typeof n === 'string')
  const names = all.filter(isPublicProductColumn)
  if (!names.includes(PRODUCT_ID)) throw new Error(`飞书产品信息表里没有“${PRODUCT_ID}”这一列`)
  const have = new Set(names.map(productHeaderKey))
  // “材质”一栏是给别的表留的写法，这张表拆成了鞋面、内里、大底，不算缺
  const missingColumns = PRODUCT_FACT_COLUMNS.filter(c => c.label !== '材质' && !c.columns.some(n => have.has(productHeaderKey(n)))).map(c => c.columns[0])
  const asked = [...names, ...[PRODUCT_LISTED, PRODUCT_STAGE].filter(n => all.includes(n))]
  for (let attempt = 0; attempt < 3; attempt++) {
    const records = []
    let rev
    for (let page = 0; page < 20; page++) {
      const res = await run(['base', '+record-list', ...where, ...asked.flatMap(n => ['--field-id', n]), '--limit', '200', '--offset', String(records.length)])
      if (!res || res.ok !== true) throw productError(res)
      if (page === 0) rev = res.data?.rev
      else if (res.data?.rev !== rev) break // 翻页途中有人改了表，从头读
      const got = parseRecords(res)
      records.push(...got.records)
      if (!got.hasMore) return { names, records, missingColumns }
      if (!got.records.length) break
    }
  }
  throw new Error('飞书产品信息表正在被修改，稍后再试')
}

export function createProductBridge(dir, deps = {}) {
  const run = deps.run ?? runLark
  const now = deps.now ?? (() => Date.now())
  const file = join(dir, PRODUCT_FILE)
  let saved = null
  try {
    const raw = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
    const table = cleanProductTable(raw?.table)
    if (table && Number.isFinite(raw.syncedAt)) saved = { ...raw, table }
  } catch { /* 坏了就等下一次从飞书重读 */ }
  let error = ''
  let running = null
  let triedAt = -Infinity

  const status = () => ({
    rev: saved?.table.rev ?? '', syncedAt: saved?.syncedAt ?? null, products: saved?.products ?? 0,
    listedWithoutId: saved?.listedWithoutId ?? 0, missingColumns: saved?.missingColumns ?? [],
    syncing: !!running, ...(error ? { error } : {})
  })

  async function read(force) {
    triedAt = now()
    const { names, records, missingColumns } = await readProductTable(run)
    const { columns, rows, products, listedWithoutId } = productRows(names, records)
    const table = cleanProductTable({ rev: sha256(JSON.stringify([columns, rows])).slice(0, 16), columns, rows })
    if (!table) throw new Error('飞书产品信息表里没有填了抖店商品 ID 的商品')
    if (Buffer.byteLength(JSON.stringify(table)) > PRODUCT_TABLE_MAX_BYTES) throw new Error('飞书产品信息表太大，没有更新')
    const before = saved?.products ?? 0
    if (!force && before >= 10 && products < before / 2) throw new Error(`飞书里的商品从 ${before} 个变成 ${products} 个，少了一半以上，先没更新`)
    const next = { syncedAt: now(), products, listedWithoutId, missingColumns, table }
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`
    await writeFile(tmp, JSON.stringify(next), { mode: 0o600 })
    await rename(tmp, file)
    saved = next
  }
  function refresh(force = false) {
    running ??= read(force)
      .then(() => { error = '' }, e => { error = e?.message || '读取飞书产品信息表失败' })
      .finally(() => { running = null })
    return running.then(status)
  }
  return {
    table: () => saved?.table ?? null,
    status,
    refresh,
    /** 定时器每分钟叫一次：成功的隔 5 分钟读一次，失败的 1 分钟后就重试 */
    tick() { if (now() - triedAt >= (error ? PRODUCT_RETRY_MS : 5 * PRODUCT_RETRY_MS)) void refresh() },
    /** 直播电脑点了“马上同步”：30 秒内最多读一次飞书 */
    requested() { if (now() - triedAt >= PRODUCT_RETRY_MS / 2) void refresh() }
  }
}
