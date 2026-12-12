import { join } from 'node:path'
import readXlsxFile from 'read-excel-file/node'
import { describe, expect, it } from 'vitest'
import type { Product, SessionConfig } from '@shared/types'
import { formatKnowledgeIssue, hasKnowledge, mergeKnowledge, parseKnowledgeWorkbook, type SheetLike } from './knowledge'
import { defaultConfig, sanitizeConfig } from './sanitize'

const fixtures = join(__dirname, 'fixtures')
const read = async (name: string): Promise<SheetLike[]> => (await readXlsxFile(join(fixtures, name))) as SheetLike[]

describe('parseKnowledgeWorkbook：飞书导出的模版（只有说明行和示例）', () => {
  it('说明行和两条示例行都跳过，结果是 0 个商品、0 条规则、0 条问答', async () => {
    const r = parseKnowledgeWorkbook(await read('知识库模版-飞书导出.xlsx'))
    expect(r.missingSheets).toEqual([])
    expect(r.products).toEqual([])
    expect(r.rulesText).toBe('')
    expect(r.rulesCount).toBe(0)
    expect(r.answers).toEqual([])
    expect(r.issues).toEqual([])
    const skipped = r.skipped.map(formatKnowledgeIssue)
    expect(skipped.filter((s) => s.startsWith('「商品知识」'))).toHaveLength(3)
    expect(skipped).toContain('「商品知识」 第 2 行：序号“怎么填 →”不是正整数（说明行、示例行会这样跳过）')
    expect(skipped).toContain('「商品知识」 第 3 行：序号“示例”不是正整数（说明行、示例行会这样跳过）')
    expect(skipped).toContain('「通用问答」 第 2 行：填写说明行')
    expect(skipped).toContain('「通用问答」 第 3 行：示例行')
    expect(skipped).toContain('「通用问答」 第 4 行：示例行')
  })
})

describe('parseKnowledgeWorkbook：填了 3 个商品的表', () => {
  it('商品：按表头认列、跳过说明 / 示例 / 重复 / 没标题 / 小数序号，价格只取数字，别名拆开，格内换行保留', async () => {
    const r = parseKnowledgeWorkbook(await read('知识库-填了3个商品.xlsx'))
    expect(r.products!.map((p) => [p.id, p.cartIndex, p.title, p.price])).toEqual([
      ['kb-1', 1, '冬季加厚小白鞋 女款', 199],
      ['kb-3', 3, '羊毛混纺高领毛衣', 229],
      ['kb-5', 5, '保温杯 500ml', undefined]
    ])
    const shoe = r.products![0]!
    expect(shoe).toMatchObject({ shortName: '小白鞋', aliases: ['白鞋', '板鞋', '小白'] })
    expect(shoe.knowledge).toEqual({
      material: '鞋面超纤皮；内里加绒',
      sizing: '偏小，拍大一码',
      colors: '白色、米色',
      season: '冬季，日常通勤',
      sellingPoints: '加绒保暖\n防滑耐磨',
      faq: '问：掉色吗 答：不掉色\n问：臭脚吗 答：不闷',
      avoid: '不说“最低价”'
    })
    // 备注和自己加的列不读
    expect(JSON.stringify(shoe)).not.toContain('给自己看')
    expect(JSON.stringify(shoe)).not.toContain('80')
    expect(r.products![1]!.knowledge).toEqual({ material: '羊毛 30%' })
    expect(Array.from(r.products![2]!.knowledge!.sellingPoints!)).toHaveLength(1000)

    const issues = r.issues.map(formatKnowledgeIssue)
    expect(issues).toContain('「商品知识」 第 6 行 「价格」：“面议”里没有有效的价格数字，价格没导入')
    expect(issues).toContain('「商品知识」 第 6 行 「卖点」：超过 1000 字，已截掉后面的部分')
    const skipped = r.skipped.filter((s) => s.sheet === '商品知识').map(formatKnowledgeIssue)
    expect(skipped).toEqual([
      '「商品知识」 第 2 行：序号“怎么填 →”不是正整数（说明行、示例行会这样跳过）',
      '「商品知识」 第 3 行：序号“示例”不是正整数（说明行、示例行会这样跳过）',
      '「商品知识」 第 8 行：序号 3 和第 5 行重复',
      '「商品知识」 第 9 行：7 号没填标题',
      '「商品知识」 第 10 行：序号“2.5”不是正整数（说明行、示例行会这样跳过）'
    ])
  })

  it('全店规则：只读“内容”非空的行，拼成“项目：内容”', async () => {
    const r = parseKnowledgeWorkbook(await read('知识库-填了3个商品.xlsx'))
    expect(r.rulesCount).toBe(2)
    expect(r.rulesText).toBe('发货时间：下单后 48 小时内发货\n退换货：七天无理由\n不影响二次销售可退')
  })

  it('通用问答：关键词拆开，说明 / 示例 / 超过 100 字 / 重复的跳过，没关键词的提醒', async () => {
    const r = parseKnowledgeWorkbook(await read('知识库-填了3个商品.xlsx'))
    expect(r.answers).toEqual([
      { keywords: ['尺码', '多大码', '码数'], answer: '亲，按平时的码拍就行' },
      { keywords: [], answer: '没有关键词的回答' }
    ])
    const skipped = r.skipped.filter((s) => s.sheet === '通用问答').map((s) => s.reason)
    expect(skipped).toEqual(['填写说明行', '示例行', '标准回答 101 字，超过 100 字，没导入（请在飞书里改短）', '和表里前面的回答一字不差，重复'])
    expect(r.issues.map(formatKnowledgeIssue)).toContain('「通用问答」 第 7 行 「关键词」：没填关键词，很难匹配到这条回答')
  })

  it('缺哪张表跳过哪张并提示；缺必需的列整张表不导入', () => {
    const r = parseKnowledgeWorkbook([{ sheet: '通用问答', data: [['关键词', '标准回答'], ['发货', '亲，48 小时发货']] }, { sheet: 'Sheet1', data: [] }])
    expect(r.missingSheets).toEqual(['商品知识', '全店规则'])
    expect(r.products).toBeUndefined()
    expect(r.rulesText).toBeUndefined()
    expect(r.answers).toHaveLength(1)
    const r2 = parseKnowledgeWorkbook([{ sheet: '商品知识', data: [['链接', '标题'], [1, '鞋']] }])
    expect(r2.products).toEqual([])
    expect(r2.issues.map((i) => i.message)).toEqual(['缺少「序号」列，这张表没有导入。表头要和模版一致'])
  })

  it('有商品ID列时用表里的 ID', () => {
    const r = parseKnowledgeWorkbook([{ sheet: '商品知识', data: [['序号', '商品ID', '标题'], [2, '3701', '鞋'], [4, '', '袜']] }])
    expect(r.products!.map((p) => p.id)).toEqual(['3701', 'kb-4'])
  })
})

describe('mergeKnowledge', () => {
  const old = (x: Partial<Product>): Product => ({ id: 'x', cartIndex: 1, title: '旧标题', aliases: ['旧别名'], ...x })
  const base = (): SessionConfig => ({
    ...defaultConfig(),
    products: [
      old({ id: '3701', cartIndex: 1, shortName: '旧短名', price: 299, priceMin: 99, priceMax: 399, flashPrice: 149, flashStock: 20, stock: 500, skuId: 'sku-1' }),
      old({ id: 'kb-3', cartIndex: 2, title: '表里没有的旧商品' })
    ],
    comments: { answers: [{ id: 'a0', answer: '亲，按平时的码拍就行', keywords: ['码'] }], knowledge: { text: '旧的知识库' } }
  })

  it('按序号合并：保留编号和改价字段，用表里的标题、短名、别名、价格、知识覆盖；新序号加进来；旧的默认保留', async () => {
    const imp = parseKnowledgeWorkbook(await read('知识库-填了3个商品.xlsx'))
    const { config, summary } = mergeKnowledge(base(), imp, { newAnswerId: () => 'new' })
    expect(summary).toMatchObject({ productsUpdated: 1, productsAdded: 2, productsKept: 1, productsRemoved: 0, answersAdded: 1, answersDuplicate: 1, rulesApplied: 'append' })
    expect(config.products.map((p) => [p.id, p.cartIndex, p.title])).toEqual([
      ['3701', 1, '冬季加厚小白鞋 女款'],
      ['kb-3', 2, '表里没有的旧商品'],
      // 表里 3 号生成的 kb-3 和旧商品的编号撞了，换成 kb-3-2
      ['kb-3-2', 3, '羊毛混纺高领毛衣'],
      ['kb-5', 5, '保温杯 500ml']
    ])
    expect(config.products[0]).toMatchObject({ shortName: '小白鞋', aliases: ['白鞋', '板鞋', '小白'], price: 199, priceMin: 99, priceMax: 399, flashPrice: 149, flashStock: 20, stock: 500, skuId: 'sku-1' })
    expect(config.products[0]!.knowledge?.material).toBe('鞋面超纤皮；内里加绒')
    // 已有的回答原文相同就不重复加
    expect(config.comments!.answers.map((a) => a.answer)).toEqual(['亲，按平时的码拍就行', '没有关键词的回答'])
    expect(config.comments!.answers[1]).toEqual({ id: 'new', answer: '没有关键词的回答', category: 'other' })
    expect(config.comments!.knowledge!.text).toBe('旧的知识库\n\n发货时间：下单后 48 小时内发货\n退换货：七天无理由\n不影响二次销售可退')
  })

  it('选了删掉表里没有的旧商品、知识库替换', async () => {
    const imp = parseKnowledgeWorkbook(await read('知识库-填了3个商品.xlsx'))
    const { config, summary } = mergeKnowledge(base(), imp, { removeMissingProducts: true, rulesMode: 'replace' })
    expect(summary).toMatchObject({ productsRemoved: 1, productsKept: 0, rulesApplied: 'replace' })
    expect(config.products.map((p) => p.cartIndex)).toEqual([1, 3, 5])
    expect(config.comments!.knowledge!.text.startsWith('发货时间')).toBe(true)
  })

  it('表里空着的短名、价格、知识清掉（产品信息以飞书为准）', () => {
    const cfg: SessionConfig = { ...defaultConfig(), products: [old({ cartIndex: 1, shortName: '旧', price: 10, knowledge: { material: '旧材质' } })] }
    const { config } = mergeKnowledge(cfg, parseKnowledgeWorkbook([{ sheet: '商品知识', data: [['序号', '标题'], [1, '新标题']] }]))
    expect(config.products).toEqual([{ id: 'x', cartIndex: 1, title: '新标题', aliases: [] }])
  })

  it('原来没有知识库文字时直接用表里的；缺的表不动对应的配置', () => {
    const cfg: SessionConfig = { ...defaultConfig(), products: [old({})] }
    const r = mergeKnowledge(cfg, parseKnowledgeWorkbook([{ sheet: '全店规则', data: [['项目', '内容'], ['发货', '48 小时']] }]))
    expect(r.summary.rulesApplied).toBe('set')
    expect(r.config.comments).toEqual({ answers: [], knowledge: { text: '发货：48 小时' } })
    expect(r.config.products).toEqual(cfg.products)
  })

  it('合并后再过 sanitize：knowledge 保留下来', async () => {
    const imp = parseKnowledgeWorkbook(await read('知识库-填了3个商品.xlsx'))
    const { config } = mergeKnowledge(defaultConfig(), imp)
    const { config: clean, problems } = sanitizeConfig(config)
    expect(problems).toEqual([])
    // 合并出来的就是存盘后的样子：保存时不会提示“被改过”
    expect(clean).toEqual(config)
    expect(clean.products.find((p) => p.cartIndex === 1)!.knowledge?.faq).toBe('问：掉色吗 答：不掉色\n问：臭脚吗 答：不闷')
  })
})

describe('sanitize：商品知识', () => {
  it('每个字段去首尾空白，空的不留，超过 1000 字截断并说明，不认识的字段丢掉', () => {
    const { config, problems } = sanitizeConfig({
      products: [{ id: 'a', cartIndex: 2, title: '鞋', aliases: [], knowledge: { material: '  牛皮  ', sizing: '   ', faq: '问'.repeat(1001), other: '乱写', colors: 3 } }]
    })
    expect(config.products[0]!.knowledge).toEqual({ material: '牛皮', faq: '问'.repeat(1000) })
    expect(problems).toEqual(['2 号的「常见问答」超过 1000 字，已截掉后面的部分'])
  })
  it('格式不对丢掉；全空的不留', () => {
    expect(sanitizeConfig({ products: [{ id: 'a', cartIndex: 1, title: '鞋', knowledge: '牛皮' }] }).problems).toEqual(['1 号的商品知识格式不对，已丢掉'])
    expect(sanitizeConfig({ products: [{ id: 'a', cartIndex: 1, title: '鞋', knowledge: { material: ' ' } }] }).config.products[0]!.knowledge).toBeUndefined()
  })
  it('hasKnowledge', () => {
    expect(hasKnowledge({ id: 'a', cartIndex: 1, title: 't', aliases: [] })).toBe(false)
    expect(hasKnowledge({ id: 'a', cartIndex: 1, title: 't', aliases: [], knowledge: { material: '牛皮' } })).toBe(true)
  })
})
