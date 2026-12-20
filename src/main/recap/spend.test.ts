import { expect, it } from 'vitest'
import { zipSync } from 'fflate'
import { parseSpendFiles, readSpend, type SpendEvidence } from './spend'

// 合成哨兵总览，账户日汇总、平台展示 ROI、全场 GMV 均故意与下播净结算不同。
const from = Date.parse('2026-01-01T12:00:00.000Z')
const to = from + 3600000
const iso = (ms: number) => new Date(ms).toISOString()
const session = { id: 'local-1', state: 'ended' as const, startedAt: from, endedAt: to }
const binding = {
  sessionId: session.id, from, to, startedAt: from, endedAt: to, timezone: 'Asia/Shanghai',
  shopId: '11', accountId: 'internal', advertiserId: '9007199254740993', roomId: '33', awemeId: '44'
}
const account = {
  id: binding.accountId, advertiserId: binding.advertiserId, authStatus: 'authorized', accessRole: 'operator',
  spendToday: 800, revenue: 2400
}
const room = {
  accountId: account.id, roomId: binding.roomId, awemeId: binding.awemeId, startedAt: iso(from), endedAt: iso(to),
  roomStatus: 'FINISH', isLive: false, metricsAvailable: true, performanceSource: 'net_settlement',
  sourceFreshnessAt: iso(to + 1000), spendToday: 12.5, revenue: 50, roi: 9, gmv: 10000
}
const evidence: SpendEvidence = {
  scope: { shopId: binding.shopId, advertiserId: account.advertiserId },
  overview: { generatedAt: iso(to + 2000), accounts: [account], liveRooms: [room] }
}
const input = { ...session, binding, spendEvidence: evidence }
const read = (data: Parameters<typeof readSpend>[0]) => readSpend(data, '')
type Room = SpendEvidence['overview']['liveRooms'][number]
const withRooms = (...liveRooms: Room[]) =>
  read({ ...input, spendEvidence: { ...evidence, overview: { ...evidence.overview, liveRooms } } })
const noValues = { spendYuan: null, roi: null }

// 联调方法：按哨兵 c46581b 的 room.start_time/end_time、room_id、aweme_id 与
// stat_cost_for_roi2、total_order_settle_amount_for_roi2_1h 构造脱敏单场数据。
// 金额列名参考巨量引擎开放平台 1804363488115850、1844129152007108。非后台原表。
const header = ['开播时间', '下播时间', '抖音号ID', '直播间ID', '账户ID', '整体消耗(元)', '净成交金额(元)', '净成交ROI']
const values = ['2026-01-01 20:00:00', '2026-01-01 21:00:00', '44', '33', binding.advertiserId, '12.50', '50', '4.00']
function csv(columns = header, data = values) {
  return { name: '原文件.csv', bytes: Buffer.from('\uFEFF' + columns.join(',') + '\r\n' + data.join(',')) }
}
function xlsx(extra = '', entries: Record<string, Uint8Array> = {}) {
  const namespace = 'http://schemas.openxmlformats.org'
  const sheet = namespace + '/spreadsheetml/2006/main'
  const rel = namespace + '/officeDocument/2006/relationships'
  const data = [header, values].map((row, i) => `<row r="${i + 1}">` + row.map((v, j) =>
    `<c r="${String.fromCharCode(65 + j)}${i + 1}" t="inlineStr"><is><t>${v}</t></is></c>`).join('') + '</row>').join('')
  return { name: '原文件.xlsx', bytes: Buffer.from(zipSync({
    '[Content_Types].xml': Buffer.from(`<Types xmlns="${namespace}/package/2006/content-types"><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>`),
    'xl/workbook.xml': Buffer.from(`<workbook xmlns="${sheet}" xmlns:r="${rel}"><sheets><sheet name="直播" sheetId="1" r:id="rId1"/></sheets></workbook>`),
    'xl/_rels/workbook.xml.rels': Buffer.from(`<Relationships xmlns="${namespace}/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`),
    'xl/worksheets/sheet1.xml': Buffer.from(`<worksheet xmlns="${sheet}"><sheetData>${data}${extra}</sheetData></worksheet>`),
    ...entries
  })) }
}

it('CSV 与单表 XLSX 交付同一份预览，原始标识只给确认步骤', async () => {
  const preview = await parseSpendFiles(session, [csv()])
  expect(preview.identity).toMatchObject({
    startedAt: from, endedAt: to, timezone: 'Asia/Shanghai', advertiserId: binding.advertiserId, roomId: '33', awemeId: '44'
  })
  expect(preview.data).toMatchObject({ sessionId: session.id, from, to, status: 'ok', spendYuan: 12.5, roi: 4 })
  expect(JSON.stringify(preview.data)).not.toContain(binding.advertiserId)
  expect(await parseSpendFiles(session, [xlsx()])).toEqual(preview)
})

it('只取千川明确归因的净成交，不用全场 GMV、普通支付或其他平台的 ROI', async () => {
  const cost = [...header.slice(0, 5), '千川消耗（元）']
  for (const column of ['成交金额', '支付GMV', '净成交金额', '整体成交金额', '目标ROI']) {
    const file = csv([...cost, column], values.slice(0, 7))
    expect((await parseSpendFiles(session, [file])).data).toMatchObject({ spendYuan: 12.5, roi: null })
  }
  const file = csv([...cost, '千川净成交金额'], values.slice(0, 7))
  expect((await parseSpendFiles(session, [file])).data.roi).toBe(4)
  const zero = csv(cost, [...values.slice(0, 5), '0'])
  expect((await parseSpendFiles(session, [zero])).data).toMatchObject({ spendYuan: 0, roi: null })
})

it('缺少部分 ID 时只传表内可核实的店铺与抖音号供人工核对；只有时间则拒绝', async () => {
  const columns = ['开播时间', '下播时间', '店铺名称', '抖音号名称', '千川消耗']
  const data = [...values.slice(0, 2), '测试店', '测试号', '"1,230.45"']
  const { identity, data: result } = await parseSpendFiles(session, [csv(columns, data)])
  expect(identity).toMatchObject({ shopName: '测试店', awemeName: '测试号' })
  expect(identity.roomId).toBeUndefined()
  expect(result).toMatchObject({ spendYuan: 1230.45, roi: null })
  await expect(parseSpendFiles(session, [csv([...columns.slice(0, 2), '千川消耗'], [...data.slice(0, 2), '12'])])).rejects.toThrow(/店铺或抖音号/)
})

it('拒绝歧义、日汇总、跨场、丢位标识、金额冲突和缺失', async () => {
  for (const file of [
    csv([...header, '整体消耗（元）']), csv([...header, '统计日期']), csv([...header, '计划ID']),
    csv([...header, '统计范围'], [...values, '日汇总']), csv([...header, '口径'], [...values, '全部账户']),
    csv(header, [...values.slice(0, 5), '0', '50', '4']), csv(header, [...values.slice(0, 7), '"4']),
    csv(header.slice(1), values.slice(1)), csv(header, [...values.slice(0, 7), '3.2']),
    csv(header, [...values.slice(0, 5), '--']), csv(header, [...values.slice(0, 4), '9.0072E+15', ...values.slice(5)]),
    csv(header, ['2026-02-30 20:00:00', ...values.slice(1)]), csv(header, [...values, '\n' + values.join(',')]),
    csv(header, values.map(v => v.replace('2026-01-01', '2026-01-03')))
  ]) await expect(parseSpendFiles(session, [file])).rejects.toThrow()
})

it('拒绝宏、公式、外链、稀疏巨表、多工作表与超限文件，错误不回显原文', async () => {
  const secret = 'PRIVATE_INPUT'
  const files = [
    csv([...header, '备注'], [...values, '=' + secret]), xlsx('<row><c r="I3"><f>1+1</f><v>2</v></c></row>'),
    xlsx('', { 'xl/vbaProject.bin': Buffer.from(secret) }),
    xlsx('', { 'xl/externalLinks/externalLink1.xml': Buffer.from(secret) }),
    xlsx('', { 'xl/worksheets/sheet2.xml': Buffer.from(secret) }),
    xlsx('<row><c r="XFD1048576"><v>1</v></c></row>'),
    xlsx('', { 'xl/sharedStrings.xml': Buffer.alloc(16 * 1024 * 1024, 65) }),
    { name: secret + '.xlsx', bytes: Buffer.from('bad zip') },
    { name: secret + '.csv', bytes: Buffer.alloc(8 * 1024 * 1024 + 1) }
  ]
  for (const selected of [[], [csv(), csv()], ...files.map(f => [f])]) {
    await expect(parseSpendFiles(session, selected)).rejects.toThrow(/^(?!.*PRIVATE_INPUT).*[\u4e00-\u9fff]/)
  }
})

it('只读绑定账户的同场下播净结算，金额为元、ROI 为倍数，不返回任何账户信息', async () => {
  const result = await withRooms({ ...room, accountId: 'other', spendToday: 200 }, room)
  expect(result).toEqual({
    sessionId: session.id, from, to, status: 'ok', source: '千川哨兵', note: expect.stringContaining('净成交额'),
    spendYuan: 12.5, roi: 4
  })
  expect(await read(input)).toEqual(result)
  expect(await read({ ...input, binding: { ...binding, accountId: undefined } })).toEqual(result)
})

it('区分未接入、暂无记录、零消耗、零净成交及缺少同口径分子', async () => {
  expect(await read(session)).toMatchObject({ status: 'unavailable', ...noValues })
  expect(await withRooms()).toMatchObject({ status: 'missing', ...noValues })
  expect(await withRooms({ ...room, spendToday: 0 })).toMatchObject({ status: 'ok', spendYuan: 0, roi: null })
  expect(await withRooms({ ...room, revenue: 0 })).toMatchObject({ status: 'ok', roi: 0 })
  expect(await withRooms({ ...room, revenue: null })).toMatchObject({ status: 'ok', spendYuan: 12.5, roi: null })
})

it('时间相同也须独立核实本地场次、店铺、账户、抖音号、房间与外部场次', async () => {
  expect(await read({ ...input, binding: undefined })).toMatchObject(noValues)
  for (const conflict of [
    { sessionId: 'local-2' }, { from: from + 1 }, { to: to - 1 }, { startedAt: from - 1 }, { endedAt: to + 1 },
    { timezone: 'UTC' }, { shopId: undefined }, { shopId: '12' }, { roomId: '34' }, { awemeId: '45' },
    { advertiserId: '9007199254740992' }, { accountId: 'other' }, { externalSessionId: 'other' },
    { accountId: undefined, advertiserId: undefined }
  ]) expect(await read({ ...input, binding: { ...binding, ...conflict } })).toMatchObject(noValues)
  for (const state of ['live', 'cut'] as const) expect(await read({ ...input, state })).toMatchObject(noValues)
})

it('拒绝授权失效、重复账户、同一内部标识对应两个投放账户', async () => {
  for (const accounts of [[{ ...account, authStatus: 'revoked' }], [account, account], [account, { ...account, advertiserId: '55' }]]) {
    const result = await read({ ...input, spendEvidence: { ...evidence, overview: { ...evidence.overview, accounts } } })
    expect(result).toMatchObject({ status: 'unavailable', ...noValues })
  }
})

it('不拼接重开场次，不累加重复或冲突的结算，不用旧数据或错误口径补数', async () => {
  expect(await withRooms(room, room)).toMatchObject(noValues)
  expect(await withRooms(room, { ...room, spendToday: 5 })).toMatchObject(noValues)
  for (const change of [
    { accountId: 'other' }, { roomId: '34' }, { awemeId: '45' }, { startedAt: iso(from + 1) }, { endedAt: iso(to - 1) },
    { roomStatus: 'LIVING' }, { isLive: true }, { metricsAvailable: false }, { sourceFreshnessAt: null },
    { sourceFreshnessAt: iso(to - 1) }, { sourceFreshnessAt: iso(to + 3000) }, { startedAt: '2026-01-01 20:00:00' },
    { spendToday: null }, { spendToday: -1 }, { spendToday: Infinity }, { spendToday: NaN },
    ...['live_plan_session_delta', 'live_room', 'uni_promotion_room', 'unavailable'].map(performanceSource => ({ performanceSource }))
  ]) expect(await withRooms({ ...room, ...change })).toMatchObject({ status: 'missing', ...noValues })
})

it('北京时间跨日，不能由一条总览证明分日完整', async () => {
  const end = Date.parse('2026-01-01T16:30:00.000Z')
  const result = await read({
    ...input, endedAt: end, binding: { ...binding, to: end, endedAt: end },
    spendEvidence: { ...evidence, overview: { ...evidence.overview, generatedAt: iso(end + 2000),
      liveRooms: [{ ...room, endedAt: iso(end), sourceFreshnessAt: iso(end + 1000) }] } }
  })
  expect(result).toMatchObject({ status: 'missing', note: expect.stringContaining('跨北京'), ...noValues })
})
