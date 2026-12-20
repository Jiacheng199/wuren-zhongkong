import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseBusinessFiles, readBusiness } from './business'

// 离线构造，不含真实场次或订单。开播时间、成交金额、成交件数、售出/库存、人均观看时长
// 在项目脱敏页面清单中可见。下播时间、时区和主体是核验条件，不假定所有导出都有这些列。
const from = Date.parse('2026-12-15T23:30:00+08:00')
const to = from + 3600000
const session = { id: '话术-20261215-2330', startedAt: from, endedAt: to, state: 'ended' as const }
const scope = {
  店铺ID: '0012', 抖音号ID: '831', 直播间ID: '1234567890123456789',
  '开播时间（北京时间）': '2026-12-15 23:30:00', 下播时间: '2026-12-16 00:30:00'
}
const summary = {
  ...scope, '成交金额（元）': '30.01', 成交订单数: '3', '客单价(元)': '15.01',
  观看人数: '70', 最高同时在线人数: '20', 人均观看时长: '1分09秒',
  商品曝光次数: '80', 商品点击次数: '20', 商品点击成交人数: '2', 商品点击人数: '10'
}
const item = {
  ...scope, 购物车序号: '2', 商品ID: '222', 成交件数: '1', '成交金额(分)': '2001', 商品点击次数: '3', 成交订单数: '1'
}
const second = { ...item, 购物车序号: '1', 商品ID: '111', 成交件数: '3', '成交金额(分)': '1000', 商品点击次数: '17', 成交订单数: '2' }
const point = {
  ...scope, 链接序号: '2', 商品ID: '222', 增量ID: 'a', 发生时间: String(from),
  点击次数增量: '1', 成交订单数增量: '0', '成交金额增量(元)': '0.10'
}
type Row = Record<string, string>
function csv(...rows: Row[]) {
  const keys = Object.keys(rows[0]!)
  const lines = [keys, ...rows.map(r => keys.map(k => r[k] ?? ''))]
  return { name: '任意原文件名.CSV', bytes: Buffer.from('\uFEFF' + lines.map(line =>
    line.map(s => '"' + s.replaceAll('"', '""') + '"').join(',')).join('\r\n')) }
}

function workbook(row: Row, extra = '', files: Record<string, Buffer> = {}) {
  const body = [Object.keys(row), Object.values(row)].map((values, i) => '<row r="' + (i + 1) + '">' +
    values.map((v, j) => '<c r="' + String.fromCharCode(65 + j) + (i + 1) + '" t="inlineStr"><is><t>' + v + '</t></is></c>').join('') + '</row>').join('')
  return { name: '另一个文件.xlsx', bytes: Buffer.from(zipSync({
    '[Content_Types].xml': Buffer.from('<Types><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>'),
    'xl/workbook.xml': Buffer.from('<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="数据" sheetId="1" r:id="rId1"/></sheets></workbook>'),
    'xl/_rels/workbook.xml.rels': Buffer.from('<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'),
    'xl/worksheets/sheet1.xml': Buffer.from('<worksheet><sheetData>' + body + extra + '</sheetData></worksheet>'),
    ...files
  })) }
}

describe('手选单场直播经营报表', () => {
  it('文档名、次序不参与匹配。跨午夜汇总、链接两种排名输入及点增量独立去重，按分相加', async () => {
    const other = { ...point, 增量ID: 'b', '成交金额增量(元)': '0.20' }
    const files = [csv(item, second, item), csv(summary, summary), csv(point, point, other)]
    const result = await parseBusinessFiles(session, files)
    expect(result.identity).toEqual({
      startedAt: from, endedAt: to, timezone: 'Asia/Shanghai', shopId: '0012', roomId: scope.直播间ID, awemeId: '831'
    })
    expect(result.data).toMatchObject({
      sessionId: session.id, from, to, status: 'ok', gmvYuan: 30.01, orders: 3, averageOrderYuan: 15.01,
      viewers: 70, peakOnline: 20, averageStaySec: 69, exposures: 80, clickRate: 0.25, conversionRate: 0.2,
      products: [
        { cartIndex: 1, units: 3, salesYuan: 10, clicks: 17, orders: 2 },
        { cartIndex: 2, units: 1, salesYuan: 20.01, clicks: 3, orders: 1 }
      ],
      events: [{ at: from, cartIndex: 2, clicks: 2, orders: 0, salesYuan: 0.3 }]
    })
    expect(result.data.note).toContain('商品点击次数÷商品曝光次数')
    expect(result.data.note).toContain('商品点击成交人数÷商品点击人数')
    expect(JSON.stringify(result.data)).not.toContain(scope.直播间ID)
    expect(await parseBusinessFiles(session, files.reverse())).toEqual(result)
    expect(await parseBusinessFiles(session, [workbook(summary)])).toEqual(await parseBusinessFiles(session, [csv(summary)]))
  })

  it('只有足够的店铺和抖音号名称也能交由预览，保留有依据的零和平台率值', async () => {
    const identity = { 店铺名称: '示例店', 抖音昵称: '示例号', 开播时间: new Date(from).toISOString(), 下播时间: new Date(to).toISOString() }
    const { identity: b, data } = await parseBusinessFiles(session, [csv({
      ...identity, 成交金额: '¥0.00', 商品曝光次数: '0', 成交订单数: '0', 观看人数: '0', 商品点击率: '0%', 商品点击成交率: '12.5%'
    })])
    expect(b).toEqual({ startedAt: from, endedAt: to, timezone: 'UTC', shopName: '示例店', awemeName: '示例号' })
    expect(data).toMatchObject({ gmvYuan: 0, orders: 0, viewers: 0, clickRate: 0, conversionRate: 0.125, exposures: 0 })
    expect(data.note).not.toContain('推算')
    expect(data.averageOrderYuan).toBeUndefined()
  })

  it('人次不算人数，均值不算峰值，用户、次数和转化分母不混用，不从件数或未标单位的数字猜成交', async () => {
    const { data } = await parseBusinessFiles(session, [csv({
      ...scope, 成交金额: '12345', 观看人次: '800', 平均在线人数: '50', 累计成交件数: '9',
      商品曝光次数: '0', 商品点击次数: '0', 商品点击人数: '0', 商品点击成交人数: '0',
      曝光成交率: '12%', 观看成交率: '15%', 成交转化率: '35%', 成交人数: '7', 人均观看时长: '00:00:00'
    })])
    expect(data.exposures).toBe(0)
    expect(data.averageStaySec).toBe(0)
    for (const key of ['gmvYuan', 'orders', 'viewers', 'peakOnline', 'conversionRate', 'clickRate', 'averageOrderYuan']) {
      expect(data).not.toHaveProperty(key, expect.any(Number))
    }
    expect(data.note).toContain('口径不明')
  })

  it('识别明确金额单位、千位分隔、售出/库存，不将无效百分比算作零', async () => {
    const { data } = await parseBusinessFiles(session, [csv({
      ...scope, 'GMV(元)': '1,234.56', 商品点击率: '42', '商品点击成交率(0-1)': '1.2'
    }), csv({ ...scope, 统计范围: '本场', 链接序号: '1', 商品ID: '888', '售出/库存': '0 / 100', 成交金额: '￥0.00' })])
    expect(data.gmvYuan).toBe(1234.56)
    expect(data.products).toMatchObject([{ cartIndex: 1, salesYuan: 0, units: 0 }])
    expect(data.clickRate).toBeUndefined()
    expect(data.conversionRate).toBeUndefined()
  })

  it('不使用重复冲突、换品、累计值、分钟值、越界或缺失编号的增量', async () => {
    const changed = { ...item, 商品ID: '333' }
    const { data } = await parseBusinessFiles(session, [csv(item, changed, second), csv(point)])
    expect(data.products).toMatchObject([{ cartIndex: 1 }])
    expect(data.events).toBeUndefined()
    for (const r of [
      { ...point, 发生时间: String(to) }, { ...point, 发生时间: String(from - 1) }, { ...point, 增量ID: '' }, { ...point, 发生时间: '2026-12-15 23:30' },
      { ...scope, 商品ID: '222', 链接序号: '2', 发生时间: String(from), 增量ID: 'x', 分钟商品点击次数: '12', 累计成交金额: '¥888.98' }
    ]) expect((await parseBusinessFiles(session, [csv(summary), csv(r)])).data.events).toBeUndefined()
    const dup = await parseBusinessFiles(session, [csv(summary), csv(point, { ...point, 点击次数增量: '2' })])
    expect(dup.data.events).toBeUndefined()
    expect(dup.data.note).toContain('冲突')
  })

  it('不接受跨店跨场、全日、日期溢出、时区缺失、提前截止、敏感订单或含糊列名', async () => {
    for (const patch of [
      { 店铺ID: '9' }, { 抖音号ID: '4' }, { 直播间ID: '987' }, { '开播时间（北京时间）': '2026-12-15 23:30:01' },
      { 下播时间: '2026-12-16 00:30:01' }, { 下播时间: '2026-02-30 00:30:00' },
      { 统计截止时间: String(to - 1) }, { 时区: 'UTC' }, { 统计范围: '今日' }, { 日期: '2026-12-16' },
      { '成交金额(元)': '99' }, { 订单号: 'PRIVATE' }, { 手机号: 'PRIVATE' }, { 整体消耗: '1' }
    ] as Row[]) await expect(parseBusinessFiles(session, [csv(summary), csv({ ...item, ...patch })])).rejects.toThrow(/^(?!.*PRIVATE).+/)
    await expect(parseBusinessFiles(session, [csv({ 开播时间: '2026-12-15 23:30:00', 下播时间: scope.下播时间, 店铺ID: '1', 观看人数: '1' })])).rejects.toThrow('时区')
    await expect(parseBusinessFiles(session, [csv(summary, { ...summary, 观看人数: '1' })])).rejects.toThrow('不同')
    await expect(parseBusinessFiles(session, [csv(summary, { ...summary, 店铺ID: '9' })])).rejects.toThrow('不同')
    await expect(parseBusinessFiles(session, [csv({ ...summary, 店铺ID: '', 抖音号ID: '' })])).rejects.toThrow('店铺')
    await expect(parseBusinessFiles(session, [csv({ ...scope, 商品ID: '888', 序号: '1', 成交件数: '99' })])).rejects.toThrow('行号')
    await expect(parseBusinessFiles({ ...session, startedAt: to + 1, endedAt: to + 60000 }, [csv(summary)])).rejects.toThrow('时间')
    for (const state of ['live', 'cut'] as const) await expect(parseBusinessFiles({ ...session, state }, [csv(summary)])).rejects.toThrow('下播')
  })

  it('拒绝全表和列头单位冲突，不从库存、未注明范围的售出数、分时累计或产品行号推算本场', async () => {
    for (const row of [
      { ...summary, 金额单位: '分' }, { ...scope, 金额单位: '分', 成交金额: '￥1.01' }, { ...summary, 金额单位: '万元' }
    ]) await expect(parseBusinessFiles(session, [csv(row)])).rejects.toThrow('金额单位')
    await expect(parseBusinessFiles(session, [csv({ ...scope, 商品序号: '1', '成交金额(元)': '9' })])).rejects.toThrow('链接')
    const { data } = await parseBusinessFiles(session, [csv({
      ...scope, 购物车序号: '1', 商品ID: '222', '售出/库存': '3/44', 商品点击次数: '0'
    })])
    expect(data.products?.[0]?.units).toBeUndefined()
    expect(data.products?.[0]?.clicks).toBe(0)
    expect(data.gmvYuan).toBeUndefined()
  })

  it('拒绝错表、恶意内容、超限和损坏输入，错误不带原文', async () => {
    const book = workbook(summary)
    const large = { name: 'PRIVATE.csv', bytes: Buffer.alloc(8 * 1024 * 1024) }
    for (const selected of [
      [], [book, book, book, book], [large, large, book], [{ name: 'PRIVATE.csv', bytes: Buffer.alloc(large.bytes.length + 1) }],
      [{ name: 'PRIVATE.xls', bytes: book.bytes }], [{ name: 'PRIVATE.xlsx', bytes: Buffer.from('not zip') }],
      [csv({ ...summary, 备注: '=PRIVATE()' })], [csv({ ...summary, 备注: 'https://PRIVATE' })],
      [workbook(summary, '<row><c r="A3"><f>PRIVATE()</f><v>1</v></c></row>')],
      [workbook(summary, '', { 'xl/vbaProject.bin': Buffer.from('PRIVATE') })],
      [workbook(summary, '', { 'xl/externalLinks/externalLink1.xml': Buffer.from('PRIVATE') })],
      [workbook(summary, '', { 'xl/sharedStrings.xml': Buffer.alloc(16 * 1024 * 1024, 65) })],
      [csv({ 商品ID: '1', 售价: '5' })], [csv({ ...scope, 小时: '1', 消耗: '2' })]
    ]) await expect(parseBusinessFiles(session, selected)).rejects.toThrow(/^(?!.*PRIVATE).*[\u4e00-\u9fff]/)
  })
})

describe('独立绑定后的本机历史读取', () => {
  let root: string
  let dir: string
  const binding = {
    sessionId: session.id, from, to, startedAt: from, endedAt: to, timezone: 'Asia/Shanghai',
    shopId: scope.店铺ID, awemeId: scope.抖音号ID, roomId: scope.直播间ID
  }
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'business-'))
    dir = join(root, 'business')
    mkdirSync(dir)
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('从不同账号和历史场次中按全绑定精确取本场。重启重读结果相同，源文件不变', async () => {
    writeFileSync(join(dir, '直播经营.csv'), csv(
      { ...summary, 店铺ID: '4', 观看人数: '80' },
      { ...summary, 直播间ID: '4', 观看人数: '70' },
      { ...summary, '开播时间（北京时间）': '2026-12-14 23:30:00', 下播时间: '2026-12-15 00:30:00', 观看人数: '900' },
      { ...summary, 观看人数: '0' }
    ).bytes)
    writeFileSync(join(dir, '商品成交.xlsx'), workbook(item).bytes)
    const first = await readBusiness({ ...session, binding }, root)
    expect(first).toMatchObject({ status: 'ok', viewers: 0, gmvYuan: 30.01, products: [{ cartIndex: 2, salesYuan: 20.01 }] })
    expect(await readBusiness({ ...session, binding: { ...binding } }, root)).toEqual(first)
    expect(readdirSync(dir).sort()).toEqual(['商品成交.xlsx', '直播经营.csv'].sort())
  })

  it('区分无来源、缺数和有效的零。不匹配不完整场次、无可信绑定、错时区或同名重启', async () => {
    expect((await readBusiness(session, root)).status).toBe('unavailable')
    expect((await readBusiness({ ...session, binding }, root)).status).toBe('unavailable')
    writeFileSync(join(dir, '直播经营.csv'), csv({ ...summary, '成交金额（元）': '0.00' }).bytes)
    expect((await readBusiness({ ...session, binding }, root)).gmvYuan).toBe(0)
    for (const patch of [
      { shopId: '2' }, { roomId: '7' }, { awemeId: '9' }, { externalSessionId: '1' }, { timezone: 'UTC' },
      { sessionId: session.id + '-2' }, { from: from + 1 }, { to: to - 1 }, { startedAt: from + 1000 }, { endedAt: to - 1 }
    ]) expect((await readBusiness({ ...session, binding: { ...binding, ...patch } }, root)).status).toBe('missing')
    for (const shopId of ['', '0', 'default', undefined]) {
      expect((await readBusiness({ ...session, binding: { ...binding, shopId } }, root)).status).toBe('unavailable')
    }
    expect((await readBusiness({ ...session, state: 'cut', binding }, root)).status).toBe('missing')
    writeFileSync(join(dir, '直播经营.xlsx'), workbook(summary).bytes)
    expect((await readBusiness({ ...session, binding }, root)).status).toBe('unavailable')
  })

  it('不扫描其他目录，不跟随目录链接', async () => {
    writeFileSync(join(root, '直播经营.csv'), csv(summary).bytes)
    expect((await readBusiness({ ...session, binding }, root)).status).toBe('unavailable')
    rmSync(dir, { recursive: true })
    symlinkSync(root, dir, 'junction')
    expect((await readBusiness({ ...session, binding }, root)).status).toBe('unavailable')
  })
})
