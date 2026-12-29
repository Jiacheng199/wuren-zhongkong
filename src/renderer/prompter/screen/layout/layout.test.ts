/**
 * 提词屏排版测试：用 Electron 隐藏窗口按真实的窗口大小画出来，量每一块露出多少。
 * 默认跳过（要打包、要启动 Electron，二三十秒）。运行：
 *
 *   WZK_SMOKE=1 npx vitest run src/renderer/prompter/screen/layout
 *
 * 加 WZK_LAYOUT_SHOTS=<目录> 会把每个场景存成图片。
 */
import { execFile } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import type { Scene, Seen } from './page'

const enabled = process.env['WZK_SMOKE'] === '1'

const LANDSCAPE = [[1920, 1080], [1536, 864], [1366, 768], [1280, 720]] as const
const PORTRAIT = [[720, 900], [1080, 1920], [720, 1280]] as const
const PICTURES = [undefined, 'tall', 'wide'] as const

const SHORT = ['回复“小白鞋偏码吗？平时穿 38”：不偏码，按平时的码拍', '该切到 5 号了（托特包）', '发福袋：粉丝专属福袋']
const LONG = [
  '回复“这个鞋子平时穿三十八码的话需要拍大一…”：不偏码，按平时的码拍就可以，脚背高的…',
  '该切到 3 号了（经典款百搭小白鞋透气板鞋女2026春季新款休闲运动鞋软底防滑厚底增高学生情侣款）？（拿不准：在回应观众，请确认）'
]
const NOTICE = '提醒大家点关注，关注后再领券，今天下单都送运费险'
const LONG_NOTICE = '提醒大家点关注，关注后再领券，今天下单的都送运费险，七天无理由退换，介绍一下尺码，鞋码偏大半码，脚背高的朋友拍大一码'
const MEDIA = '小白鞋上脚效果展示视频第二版（竖屏）'
const LONG_MEDIA = `${MEDIA}慢动作加细节特写加尺码说明最终版`
const ORDER = { orders: 2, amountYuan: 398, cartIndexes: [3] }

const scenes: Scene[] = []
/** 同样的内容在几种窗口大小、几种画面下各来一遍 */
function each(label: string, sizes: readonly (readonly [number, number])[], content: Partial<Scene>, pictures: readonly Scene['obs'][] = PICTURES): Scene[] {
  const made = sizes.flatMap(([w, h]) => pictures.map((obs): Scene => ({ name: `${label}-${w}x${h}-${obs ?? '没开画面'}`, w, h, obs, ...content })))
  scenes.push(...made)
  return made
}

const ALL = [...LANDSCAPE, ...PORTRAIT]
const calm = each('平常', ALL, {})
const two = each('两条等确认', ALL, { pending: SHORT.slice(0, 2) })
const three = each('三条等确认', ALL, { pending: SHORT })
const long = each('两条长的等确认', ALL, { pending: LONG, notices: [NOTICE], order: ORDER })
const busy = each('两条提醒', ALL, { pending: SHORT.slice(0, 2), notices: [NOTICE, NOTICE], order: { orders: 1 } })
const wordy = each('一条长提醒', ALL, { pending: SHORT.slice(0, 1), notices: [LONG_NOTICE], order: { orders: 1 } })
const packed = each('最挤', ALL, { pending: SHORT.slice(0, 2), notices: [NOTICE, LONG_NOTICE], order: ORDER, media: LONG_MEDIA, flags: 2, paused: true })
const media = each('素材快播完', ALL, { media: MEDIA })
const longMedia = each('素材名很长', ALL, { media: LONG_MEDIA, pending: SHORT.slice(0, 2), order: ORDER })
each('商品资料很长', ALL, { details: ['跟高', '内里材料', '鞋面材料', '大底材料', '卖点'].map((label) => ({ label, value: '黑色 3.5 厘米，棕色 4 厘米'.repeat(9) })) })
each('没查到资料', ALL, { details: null, order: ORDER })
each('没有商品榜', ALL, { rank: false, order: ORDER, media: MEDIA })
each('五列商品榜', ALL, { wideRank: true, pending: SHORT.slice(0, 2), notices: [NOTICE] })
each('读不到成交数', ALL, { noData: true })
each('小窗口', [[360, 640], [500, 500], [560, 700], [1080, 1080]], { pending: SHORT.slice(0, 1), order: ORDER })

/** 中控发来的话（RD-0095）：最常用的单条短消息，加上最容易放不下的内容 */
const said: Scene[] = []
for (const [label, message] of [['普通', ['语速放慢一点', 'normal']], ['紧急', ['价格说错了，先更正', 'urgent']]] as const)
  for (const [w, h] of [[1920, 1080], [1080, 1920], [1366, 768], [720, 900]] as const)
    for (const [layout, over] of [['都开', {}], ['横的画面', { obs: 'wide' }], ['只有横的画面', { obs: 'wide', rank: false }], ['旧版主程序', { old: true }]] as const)
      for (const waiting of [1, 2])
        said.push({ name: `中控${label}一条-${w}x${h}-${layout}-等确认${waiting}`, w, h, messages: [[...message]], pending: SHORT.slice(0, waiting), notices: [NOTICE], order: ORDER, media: MEDIA, paused: true, ...over })
scenes.push(...said)
/** 旧版主程序的原来的排版：没有中控消息时，素材倒计时也不盖住提醒和等确认 */
const plain = [true, false].flatMap((rank) => each(`旧版主程序${rank ? '' : '没有商品榜'}`, ALL, { old: true, rank, pending: SHORT.slice(0, 2), notices: [NOTICE], media: MEDIA }, [undefined]))

/** 弹商品信息（RD-0103）。facts 里的数字、名称都是编的 */
const CARD = {
  name: '经典中帮德训牛反绒复古男鞋',
  styleNo: 'DX-2601 等 3 个',
  facts: Object.entries({ 跟高: '3.5 厘米', 内里材料: '猪皮', 内里加绒: '加绒', 加绒克数: '350g/㎡，毛高 8mm', 尺码建议: '按平时皮鞋的码拍，脚背高、脚宽的拍大一码', 尺码范围: '38-44', 鞋面材料: '头层牛反绒', 大底材料: '橡胶发泡', 中底材料: 'EVA', 颜色: '黑色、棕色、燕麦色', 特殊工艺: '手工缝线、做旧抛光', 卖点: '头层牛反绒，越穿越有味道；大底轻，久站不累；加绒款里外都是真皮' }).map(([label, value]) => ({ label, value }))
}
/** 每一项都填到收表时的上限（120 字，卖点 300 字） */
const HUGE = { ...CARD, name: CARD.name.repeat(4), facts: CARD.facts.map((f) => ({ ...f, value: '黑色、棕色 3.5 厘米；燕麦色 4 厘米；'.repeat(20).slice(0, f.label === '卖点' ? 300 : 120) })) }
const SMALL = [[360, 640], [500, 500], [360, 360]] as const
const card = each('商品信息', [...ALL, ...SMALL], { card: CARD }, [undefined, 'wide'])
const cardBusy = each('商品信息加两条中控的话和素材倒数', ALL, { card: CARD, messages: [['价格说错了，先更正', 'urgent'], ['再讲一遍尺码', 'normal']], media: LONG_MEDIA, paused: true }, [undefined, 'tall'])
const cardFew = each('商品信息只有两项', ALL, { card: { name: '圆头小皮鞋', facts: [{ label: '跟高', value: '4 厘米' }, { label: '尺码建议', value: '按皮鞋尺码拍' }] } }, [undefined])
const cardHuge = each('商品信息填得很满', [...ALL, ...SMALL], { card: HUGE }, [undefined])
const cardMoved = each('商品信息填得很满、弹着时改了序号', [...ALL, ...SMALL], { card: HUGE, moved: true }, [undefined])
const cards = [...card, ...cardBusy, ...cardFew, ...cardHuge, ...cardMoved]

let results: Record<string, Seen[]> = {}

function of(scene: Scene, what: string): Seen[] {
  return results[scene.name]!.filter((s) => s.what === what)
}
const shown = (scene: Scene, what: string): Seen[] => of(scene, what).filter((s) => s.seen > 0)

/** 几个像素的取整误差不算 */
const FULL = 98

describe.skipIf(!enabled)('提词屏排版：Electron 里真画出来量', () => {
  beforeAll(async () => {
    const { build } = await import('vite')
    const react = (await import('@vitejs/plugin-react')).default
    const dir = mkdtempSync(join(tmpdir(), 'wzk-layout-'))
    try {
      await build({
        configFile: false,
        logLevel: 'error',
        root: __dirname,
        base: './',
        plugins: [react()],
        resolve: {
          alias: [
            { find: '@shared', replacement: resolve(__dirname, '../../../../shared') },
            { find: './screen/ObsView', replacement: join(__dirname, 'FakeObs.tsx') }
          ]
        },
        build: { outDir: join(dir, 'page'), minify: false }
      })
      writeFileSync(join(dir, 'scenes.json'), JSON.stringify(scenes))
      // 单独放一份：在仓库目录里启动会按仓库的 package.json 找软件的入口
      copyFileSync(join(__dirname, 'main.cjs'), join(dir, 'main.cjs'))
      const electron = createRequire(import.meta.url)('electron') as unknown as string
      // 它量完就结束自己，退出码不算数，看有没有写出结果
      const run = await new Promise<string>((done) => {
        execFile(electron, [join(dir, 'main.cjs')], { env: { ...process.env, WZK_LAYOUT_DIR: dir, ELECTRON_RUN_AS_NODE: '' }, timeout: 150_000, killSignal: 'SIGKILL' }, (_error, _stdout, stderr) => done(stderr))
      })
      if (!existsSync(join(dir, 'result.json'))) throw new Error(`没有量出结果：${run}`)
      results = JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8')) as typeof results
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 180_000)

  it.each(cards.map((s) => [s.name, s] as const))('%s：盖住整个窗口，露出来的每一项都完整，数字没被切，中控的话和倒数在上面', (_name, scene) => {
    const [box] = of(scene, 'card')
    expect(box!.box).toEqual({ left: 0, top: 0, right: scene.w, bottom: scene.h })
    const parts = ['cardHead', 'cardKey', 'cardMore', 'cardNumber', 'message', 'countdown'].flatMap((what) => of(scene, what))
    expect(parts.filter((s) => s.seen < FULL).map((s) => `${s.what}「${s.text.slice(0, 12)}」只露出 ${s.seen}%`)).toEqual([])
    const blocks = ['message', 'countdown', 'cardHead', 'cardKey', 'cardMore'].flatMap((what) => of(scene, what))
    for (const [i, a] of blocks.entries())
      for (const b of blocks.slice(i + 1)) {
        const x = Math.min(a.box.right, b.box.right) - Math.max(a.box.left, b.box.left)
        const y = Math.min(a.box.bottom, b.box.bottom) - Math.max(a.box.top, b.box.top)
        expect(x > 1 && y > 1, `${a.what} 和 ${b.what} 压在一起`).toBe(false)
      }
    expect(of(scene, 'message')).toHaveLength(scene.messages?.length ?? 0)
    expect(of(scene, 'countdown')).toHaveLength(scene.media ? 1 : 0)
  })

  it.each([...card, ...cardBusy, ...cardFew].filter((s) => s.h >= 700).map((s) => [s.name, s] as const))('%s：重点列一项不少，字够大，比其余的醒目', (_name, scene) => {
    const keys = of(scene, 'cardKey')
    const more = of(scene, 'cardMore')
    expect(keys).toHaveLength(scene.card === CARD ? 6 : 2)
    expect(more).toHaveLength(scene.card === CARD ? 6 : 0)
    // 短边的 4.6%：1080 的屏上约 50 像素
    expect(keys[0]!.px).toBeGreaterThanOrEqual(Math.min(scene.w, scene.h) * 0.046)
    for (const m of more) expect(keys[0]!.px).toBeGreaterThan(m.px * 1.5)
  })

  it.each([...cardHuge, ...cardMoved].map((s) => [s.name, s] as const))('%s：重点列都在，放不下的其余几项整项不显示', (_name, scene) => {
    expect(of(scene, 'cardKey')).toHaveLength(6)
    const dropped = 6 - of(scene, 'cardMore').length
    expect(of(scene, 'cardHead')[0]!.text.includes(`还有 ${dropped} 项放不下`)).toBe(dropped > 0)
  })

  it.each(scenes.filter((s) => !s.old && !s.card).map((s) => [s.name, s] as const))('%s：该看到的都完整，没有半截的，也没有互相压住', (_name, scene) => {
    const bad = results[scene.name]!.filter((s) => (['top', 'message', 'current', 'pending', 'notice', 'order', 'countdown'].includes(s.what) ? s.seen < FULL : s.seen > 0 && s.seen < FULL))
    expect(bad.map((s) => `${s.what}「${s.text.slice(0, 12)}」只露出 ${s.seen}%`)).toEqual([])
    if (shown(scene, 'product').length) expect(shown(scene, 'detail')).toHaveLength(5)
    if (shown(scene, 'rank').length) expect(shown(scene, 'rankRow').length).toBeGreaterThan(0)
    const blocks = ['top', 'current', 'pending', 'notice', 'order', 'obs', 'product', 'rank', 'questions', 'next'].flatMap((what) => shown(scene, what))
    for (const [i, a] of blocks.entries())
      for (const b of blocks.slice(i + 1)) {
        const x = Math.min(a.box.right, b.box.right) - Math.max(a.box.left, b.box.left)
        const y = Math.min(a.box.bottom, b.box.bottom) - Math.max(a.box.top, b.box.top)
        expect(x > 1 && y > 1, `${a.what} 和 ${b.what} 压在一起`).toBe(false)
      }
  })

  it.each([...two, ...three, ...long].map((s) => [s.name, s] as const))('%s：等确认一张都不少', (_name, scene) => {
    expect(shown(scene, 'pending')).toHaveLength(scene.pending!.length)
  })

  it.each(said.map((s) => [s.name, s] as const))('%s：消息、提醒、等确认都完整，倒计时不盖住它们', (_name, scene) => {
    const must = ['message', 'current', 'notice', 'pending'].flatMap((what) => of(scene, what))
    expect(must.filter((s) => s.seen < FULL).map((s) => `${s.what}「${s.text.slice(0, 12)}」只露出 ${s.seen}%`)).toEqual([])
    expect(must).toHaveLength(3 + scene.pending!.length)
    const [card] = of(scene, 'countdown')
    for (const s of must) expect(card!.box.bottom <= s.box.top + 1 || card!.box.top >= s.box.bottom - 1 || card!.box.right <= s.box.left || card!.box.left >= s.box.right, `倒计时压住 ${s.what}`).toBe(true)
  })

  it.each(plain.map((s) => [s.name, s] as const))('%s：素材倒计时不盖住提醒和等确认', (_name, scene) => {
    const [card] = of(scene, 'countdown')
    expect(card!.seen).toBeGreaterThanOrEqual(FULL)
    for (const s of [...shown(scene, 'notice'), ...shown(scene, 'pending')]) expect(card!.box.bottom <= s.box.top + 1 || card!.box.top >= s.box.bottom - 1 || card!.box.right <= s.box.left || card!.box.left >= s.box.right, `倒计时压住 ${s.what}`).toBe(true)
  })

  it.each([...busy, ...wordy, ...packed].map((s) => [s.name, s] as const))('%s：排在后面的先让', (_name, scene) => {
    const order = ['rank', 'questions', 'next'].map((what) => (of(scene, what).length === 0 ? undefined : shown(scene, what).length > 0)).filter((x) => x !== undefined)
    // 前面的没露出来，后面的也不该露出来
    expect(order).toEqual([...order].sort((a, b) => Number(b) - Number(a)))
    if (shown(scene, 'questions').length) expect(shown(scene, 'flag')).toHaveLength(scene.flags ?? 1)
  })

  it.each([...three, ...busy, ...wordy].filter((s) => s.h > s.w * 1.5).map((s) => [s.name, s] as const))('%s：够高的竖屏上还看得到标红评论', (_name, scene) => {
    expect(shown(scene, 'flag')).toHaveLength(1)
  })

  it.each([...media, ...longMedia].map((s) => [s.name, s] as const))('%s：素材倒计时在画面或商品资料的范围里，名字放不下用省略号', (_name, scene) => {
    const [card] = of(scene, 'countdown')
    const [host] = of(scene, scene.obs ? 'obs' : 'product')
    expect(card!.seen).toBeGreaterThanOrEqual(FULL)
    expect(card!.box.left).toBeGreaterThanOrEqual(host!.box.left)
    expect(card!.box.right).toBeLessThanOrEqual(host!.box.right)
  })

  it.each(calm.map((s) => [s.name, s] as const))('%s：每一块都看得到，商品资料五项齐全', (_name, scene) => {
    for (const what of ['obs', 'product', 'rank', 'questions', 'flag', 'next']) expect(shown(scene, what).length, what).toBe(what === 'obs' && !scene.obs ? 0 : 1)
    expect(shown(scene, 'detail')).toHaveLength(5)
    expect(shown(scene, 'detail')[0]!.px).toBeGreaterThanOrEqual(Math.min(scene.w, scene.h) * 0.022)
  })
})
