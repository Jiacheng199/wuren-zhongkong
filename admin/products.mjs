import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { cleanProductTable, isPublicProductColumn, PRODUCT_FACT_COLUMNS, PRODUCT_KEY_COLUMNS, PRODUCT_TABLE_MAX_BYTES, PRODUCT_TABLE_MAX_ROWS, SHOP_PRODUCT_ID, productHeaderKey } from '../src/shared/productCatalog.ts'
import { firstSelect, parseRecords, runLark, sanitizePublicText, sha256 } from './acceptance.mjs'

// 是哪张表只写在 Mac 部署的那份里（仓库是公开的）：WZK_PRODUCT_TABLE=多维表格编号/数据表编号
const productPlace = () => /^([A-Za-z0-9]{10,64})\/(tbl[A-Za-z0-9]{6,64})$/.exec(process.env.WZK_PRODUCT_TABLE ?? '')
const PRODUCT_FILE = '产品信息表.json'
const PRODUCT_ID = PRODUCT_KEY_COLUMNS[0]
const STORE_PRODUCT_IDS = ['1号店抖店商品ID', '2号店抖店商品ID']
// 分店表必须两列都在，单行可以只填一家。旧表仍读单列。
const productIdColumns = names => STORE_PRODUCT_IDS.some(n => names.includes(n)) ? STORE_PRODUCT_IDS : [PRODUCT_ID]
// 只在 Mac 上用来挑行，不下发
const PRODUCT_LISTED = '店铺上架状态'
const PRODUCT_STAGE = '推进阶段'
// 少了哪一列都不更新：没有公司货号，所有商品都找不到素材；没有后两列，不卖的颜色会当成在卖的发出去。商品名称本来就几乎是空的，不管
const PRODUCT_MUST = [PRODUCT_KEY_COLUMNS[1], PRODUCT_LISTED, PRODUCT_STAGE]
const PRODUCT_RETRY_MS = 60 * 1000

const PRODUCT_KEYS = new Set(PRODUCT_KEY_COLUMNS.map(productHeaderKey))
/** 能不能下发。白名单比表头时不看括号里的字，这里括号里只放行单位，免得“颜色（工厂）”这种新列跟着出去 */
function productDataColumn(name) {
  if (PRODUCT_KEYS.has(productHeaderKey(name))) return name !== PRODUCT_ID && PRODUCT_KEY_COLUMNS.includes(name)
  return isPublicProductColumn(name)
}
function needProductColumns(have, idColumns) {
  const gone = [...idColumns, ...PRODUCT_MUST].filter(n => !have.includes(n))
  if (gone.length) throw new Error(`飞书产品信息表里没找到${gone.map(n => `“${n}”`).join('、')}，改过列名的话要改回来`)
}
// 这里的话会显示到直播电脑上，飞书给的原文可能带着表的网址和编号，不照搬
function productError(res) {
  const { type, subtype, code } = res?.error ?? {}
  if (!res || type === 'network') return new Error('连不上飞书，稍后自动再试')
  if (type === 'authentication' || type === 'authorization' || subtype === 'permission_denied' || code === 91403) {
    return new Error('飞书登录失效了，或者没有读这张表的权限，要在 Mac 上重新登录飞书')
  }
  return new Error('飞书没给产品信息表' + (Number.isInteger(code) ? `（错误码 ${code}）` : ''))
}
function productCell(v) {
  if (Array.isArray(v)) return v.map(x => typeof x === 'object' ? (x?.text ?? x?.name ?? '') : String(x)).filter(Boolean).join('、')
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : ''
  return typeof v === 'string' ? sanitizePublicText(v, 300).replace(/\s+/g, ' ') : ''
}

/** 每个店的有效 ID 各出一行，按链接挑在售颜色，直播电脑仍只读一列抖店商品ID。 */
export function productRows(names, records) {
  // 飞书每次给的列、行顺序不固定，排好序再算版本，不然没改也会反复重发
  const idColumns = productIdColumns(names)
  const columns = [PRODUCT_ID, ...names.filter(productDataColumn)].sort()
  const groups = new Map()
  let listedWithoutId = 0
  for (const { fields: f } of records) {
    // 编号必须是文本：数字型的 19 位编号末尾已经失真
    const cells = idColumns.map(name => typeof f[name] === 'string' ? f[name].trim() : '')
    const ids = new Set()
    for (const cell of cells) {
      const matches = cell.match(/\d{15,}/g)
      if (matches?.length === 1 && matches[0].length <= 22) ids.add(matches[0])
    }
    if (!ids.size) {
      if (firstSelect(f[PRODUCT_LISTED]) === '已上架') listedWithoutId++
      continue
    }
    // 商品表兼容带说明的编号，知识库只用整格的纯文本 ID 认店。
    const [one, two] = cells.map(id => SHOP_PRODUCT_ID.test(id) ? id : '')
    const off = productCell(f[PRODUCT_STAGE]).includes('已放弃') || firstSelect(f[PRODUCT_LISTED]) === '已下架'
    for (const id of ids) {
      const row = columns.map(c => c === PRODUCT_ID ? id : productCell(f[c]))
      if (!groups.has(id)) groups.set(id, [])
      groups.get(id).push({ off, row, one, two })
    }
  }
  const links = {}
  const rows = [...groups].sort(([a], [b]) => a < b ? -1 : 1).flatMap(([id, all]) => {
    const selling = all.filter(x => !x.off)
    const colors = selling.length ? selling : all
    const link = productLink(id, colors, idColumns.length === 1)
    if (link) links[id] = link
    return colors.map(x => x.row).sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)
  })
  return { columns, rows, products: groups.size, listedWithoutId, links }
}

function productLink(id, colors, legacy) {
  const one = colors.some(c => c.one === id)
  const two = colors.some(c => c.two === id)
  if (!one && !two) return
  if (legacy) return { shop: null }
  if (one && two) return { shop: null, conflict: true }
  const shop = one ? 'one' : 'two'
  const other = one ? 'two' : 'one'
  const peers = new Set(colors.filter(c => c[shop] === id && c[other]).map(c => c[other]))
  const [peer] = peers
  return peers.size > 1 ? { shop, conflict: true } : { shop, peer }
}

const productLinksRev = (table, links) => sha256(JSON.stringify([table, links]))

function knowledgeCatalog(saved) {
  if (!saved) return []
  const { table, links } = saved
  const [idColumn, skuColumn, titleColumn] = PRODUCT_KEY_COLUMNS.map(name => table.columns.indexOf(name))
  const items = new Map()
  for (const row of table.rows) {
    const id = row[idColumn]
    if (!SHOP_PRODUCT_ID.test(id) || (links && !links[id])) continue
    if (!items.has(id)) items.set(id, { id, shop: null, skus: new Set(), title: '' })
    const item = items.get(id)
    item.title ||= row[titleColumn] || ''
    for (const part of (row[skuColumn] || '').split(/[、,，;；]+/)) {
      const code = part.trim()
      if (code) item.skus.add(code)
    }
  }
  for (const item of items.values()) {
    item.skus = [...item.skus]
    const link = links?.[item.id]
    if (!link) continue
    if (link.shop === 'one' || link.shop === 'two') item.shop = link.shop
    if (link.conflict) item.conflict = true
    else if (link.peer) {
      const other = links[link.peer]
      const opposite = item.shop === 'one' ? 'two' : 'one'
      if (item.shop && items.has(link.peer) && other?.peer === item.id && other.shop === opposite && !other.conflict) item.peer = link.peer
      else item.conflict = true
    }
  }
  return [...items.values()]
}

async function readProductTable(run) {
  const place = productPlace()
  if (!place) throw new Error('Mac 管理后台还没设置飞书产品信息表是哪一张')
  const where = ['--base-token', place[1], '--table-id', place[2], '--as', 'user', '--format', 'json']
  const list = await run(['base', '+field-list', ...where, '--limit', '200'])
  if (!list || list.ok !== true || !Array.isArray(list.data?.fields)) throw productError(list)
  const all = list.data.fields.map(f => f?.name).filter(n => typeof n === 'string')
  const idColumns = productIdColumns(all)
  needProductColumns(all, idColumns)
  const names = [...idColumns, ...all.filter(productDataColumn)]
  const have = new Set(names.map(productHeaderKey))
  // “材质”一栏是给别的表留的写法，这张表拆成了鞋面、内里、大底，不算缺
  const missingColumns = PRODUCT_FACT_COLUMNS.filter(c => c.label !== '材质' && !c.columns.some(n => have.has(productHeaderKey(n)))).map(c => c.columns[0])
  const asked = [...names, PRODUCT_LISTED, PRODUCT_STAGE]
  for (let attempt = 0; attempt < 3; attempt++) {
    const records = []
    let rev
    for (let page = 0; page < 20; page++) {
      const res = await run(['base', '+record-list', ...where, ...asked.flatMap(n => ['--field-id', n]), '--limit', '200', '--offset', String(records.length)])
      if (!res || res.ok !== true) throw productError(res)
      // 列名刚好在上面那一步之后改的：飞书不报错，只是少给一列
      if (Array.isArray(res.data?.fields)) needProductColumns(res.data.fields, idColumns)
      if (page === 0) rev = res.data?.rev
      else if (res.data?.rev !== rev) break // 翻页途中有人改了表，从头读
      const got = parseRecords(res)
      records.push(...got.records)
      if (!got.hasMore) return { names, records, missingColumns }
      if (!got.records.length) break
      if (page === 19) throw new Error('飞书产品信息表太大，没有更新')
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
    if (table && Number.isFinite(raw.syncedAt)) {
      const links = raw.linksRev === productLinksRev(table, raw.links) ? raw.links : undefined
      saved = { ...raw, table, links }
    }
  } catch { /* 坏了就等下一次从飞书重读 */ }
  let error = ''
  let running = null
  let forced = false
  let wanted = false
  let triedAt = -Infinity

  const status = () => ({
    rev: saved?.table.rev ?? '', syncedAt: saved?.syncedAt ?? null, products: saved?.products ?? 0,
    listedWithoutId: saved?.listedWithoutId ?? 0, missingColumns: saved?.missingColumns ?? [],
    syncing: !!running, ...(error ? { error } : {})
  })

  async function read(force) {
    triedAt = now()
    wanted = false
    const { names, records, missingColumns } = await readProductTable(run)
    const { columns, rows, products, listedWithoutId, links } = productRows(names, records)
    if (rows.length > PRODUCT_TABLE_MAX_ROWS) throw new Error('飞书产品信息表太大，没有更新')
    const table = cleanProductTable({ rev: sha256(JSON.stringify([columns, rows])).slice(0, 16), columns, rows })
    if (!table) throw new Error('飞书产品信息表里没有填了抖店商品 ID 的商品')
    if (Buffer.byteLength(JSON.stringify(table)) > PRODUCT_TABLE_MAX_BYTES) throw new Error('飞书产品信息表太大，没有更新')
    const before = saved?.products ?? 0
    if (!force && before >= 10 && products < before / 2) throw new Error(`飞书里的商品从 ${before} 个变成 ${products} 个，少了一半以上，先没更新。确实删了的话，到 Mac 的管理页点“刷新产品信息表”确认`)
    const linksRev = productLinksRev(table, links)
    const next = { syncedAt: now(), products, listedWithoutId, missingColumns, table, links, linksRev }
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`
      await writeFile(tmp, JSON.stringify(next), { mode: 0o600 })
      await rename(tmp, file)
    } catch {
      throw new Error('产品信息表没能存到 Mac 上，请检查磁盘空间')
    }
    saved = next
  }
  function refresh(force = false) {
    // 正在读的那次没带确认，等它读完再读一遍，不然点了确认等于没点
    if (running && force && !forced) return running.then(() => refresh(true))
    if (!running) {
      forced = force
      running = read(force)
        .then(() => { error = '' }, e => { error = e?.message || '读取飞书产品信息表失败' })
        .finally(() => { running = null })
    }
    return running.then(status)
  }
  return {
    table: () => saved?.table ?? null,
    knowledgeCatalog: () => knowledgeCatalog(saved),
    status,
    refresh,
    /** 定时器每分钟叫一次：成功的隔 5 分钟读一次，失败的 1 分钟后就重试 */
    tick() { if (wanted || now() - triedAt >= (error ? PRODUCT_RETRY_MS : 5 * PRODUCT_RETRY_MS)) void refresh() },
    /** 直播电脑点了“马上同步”：30 秒内最多读一次飞书，来早了的留给下一次定时 */
    requested() {
      wanted = true
      if (now() - triedAt >= PRODUCT_RETRY_MS / 2) void refresh()
    }
  }
}
