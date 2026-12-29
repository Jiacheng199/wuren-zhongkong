/**
 * 链路 53：主播一口气说一分多钟不断句，号码说出来就换，不等这句说完（RD-0106）。
 * 打开“讲解口令用模型判断”和“听到口令直接讲解”。回放按真人语速（每秒 5 个字）吐中间结果，这句话说完之前一直没有最终结果：
 * - 说到 7 号：3 秒内交给引擎，假页面切到 7 号，这时话术记录里还没有这句话（还没说完）；
 * - 感谢下单提到 3 号：不切；又说到 8 号：再切一次；不到一分钟又说回 7 号：换回来；
 * - 说了一分多钟以后喊“停一下”：不等说完就接管，后面再说 5 号也不点。
 * 模型是测试里装的假的（固定半秒答），不连网。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ActionRecord } from '@shared/types'
import { launchWithScreen, until, type App } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

const TALK = [
  '天气越来越冷了，出门走一走脚底下一定要暖和，这双里面摸上去是软软的，手伸进去就能感觉到那个厚度，灰的配牛仔裤，黑的配什么都行，平时开车也好，接孩子也好，穿起来都很轻，走一天不会累，',
  '这款就挂在小黄车七号链接，这一双是高帮的，脚踝这里包得住，下雨天踩在瓷砖上面也很稳，久站不会疼，边上的走线也很密，鞋面沾了灰拿湿毛巾擦一下就干净了，',
  '感谢小满拍的三号链接，仓库下午就能给你发，收到以后在家里地板上走两圈，觉得不合适随时退回来，运费我们来出，大家放心去试就好，',
  '接着看八号链接，这一双是低帮的，春天秋天都能穿，后跟这里多垫了一层，尺码拿不准的把平时穿多大告诉我，我帮你看，',
  '那我们还是回来看七号链接，刚才有朋友说想看一下鞋底，拿近一点给大家看，底子是防滑的，弯折起来也很软，',
  '说了这么久我先喝口水，停一下，大家不要走开，我喝完水再给大家看五号链接，那一双是加绒的，里面更厚一点'
].join('')
const SPEED = 5
const START_SEC = 12
/** 整句说完是启动后第几秒 */
const END_SEC = START_SEC + [...TALK].length / SPEED

describe.skipIf(!enabled)('联调：一口气说很久不断句', { timeout: 150_000 }, () => {
  let app: App
  let k: ReturnType<typeof kit>

  beforeAll(async () => {
    requireBuild()
    const base = mockConfig()
    app = await launchWithScreen({
      config: { ...base, levels: { F1: 'confirm', F2: 'confirm', F3: 'confirm' }, voiceDirectExplain: { enabled: true }, voiceIntentModel: { enabled: true } },
      env: { WZK_LLM_URL: 'https://llm.example.test/v1', WZK_LLM_MODEL: 'fake-flash', WZK_LLM_KEY: 'e2e-fake-key' },
      replay: `${START_SEC} [${SPEED}字/秒] ${TALK}`
    })
    await app.run(`
      globalThis.__asked = []
      globalThis.fetch = async (_url, init) => {
        const user = JSON.parse(init.body).messages.at(-1).content
        const said = /^这句话.*$/m.exec(user)?.[0] ?? ''
        globalThis.__asked.push({ said, length: user.length })
        await new Promise((done) => setTimeout(done, 500))
        const n = Number(/^候选号码：(.*)$/m.exec(user)?.[1].split('、').at(-1))
        const explain = !(n === 3 || said.includes('再给大家看'))
        return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(explain ? { explain, cartIndex: n, why: '在介绍' } : { explain, why: '不是要讲' }) } }] }))
      }
    `)
    k = kit(app)
    await k.recordInput()
    await k.resume()
  })
  afterAll(async () => {
    await app?.close()
  })

  const spoken = (r: ActionRecord): number => (r.reason as { spokenAt: number }).spokenAt
  /** 话术记录里有没有这句话（说完了才写） */
  const written = (): boolean => {
    const dir = join(app.userData, 'transcripts')
    return existsSync(dir) && readdirSync(dir).some((f) => f.endsWith('.csv') && readFileSync(join(dir, f), 'utf8').includes('天气越来越冷了'))
  }
  const clicksAt = async (): Promise<number[]> => (await k.inputs()).filter((e) => e.type === 'mousedown').map((e) => e.at)
  const explains = async (): Promise<ActionRecord[]> => (await k.state()).recent.filter((r) => r.kind === 'explain')

  it('说到 7 号就换过去，这时这句话还没说完', async () => {
    const done = await k.waitRecent('讲解 7 号', (r) => r.kind === 'explain' && r.cartIndex === 7 && r.status !== 'executing', 60_000)
    expect(done.status).toBe('succeeded')
    expect(await k.uptime()).toBeLessThan(END_SEC - 20)
    expect(written()).toBe(false)
    expect(done.createdAt - spoken(done)).toBeLessThanOrEqual(3000)
    expect((await k.page()).explaining).toBe(7)
    // 日志里看得出一共用了多久
    const log = await until('日志写下来', async () => app.logs().find((l) => l['actionId'] === done.id && l['status'] === 'succeeded'))
    expect(String(log['detail'])).toMatch(/从说出号码算起 \d+\.\d 秒/)
  })

  it('同一句里感谢下单提到 3 号不切；又说到 8 号再切一次', async () => {
    const done = await k.waitRecent('讲解 8 号', (r) => r.kind === 'explain' && r.cartIndex === 8 && r.status !== 'executing', 60_000)
    expect(done.status).toBe('succeeded')
    expect(written()).toBe(false)
    expect(done.createdAt - spoken(done)).toBeLessThanOrEqual(3000)
    expect((await k.page()).explaining).toBe(8)
    expect((await explains()).map((r) => r.cartIndex).sort()).toEqual([7, 8])
    expect(await clicksAt()).toHaveLength(2)
  })

  it('不到一分钟又说回 7 号：换回来，不停在 8 号', async () => {
    const eight = (await explains()).find((r) => r.cartIndex === 8)!
    const done = await k.waitRecent('再讲解 7 号', (r) => r.kind === 'explain' && r.cartIndex === 7 && r.createdAt > eight.createdAt && r.status !== 'executing', 60_000)
    expect(done.status).toBe('succeeded')
    expect(written()).toBe(false)
    expect(done.createdAt - spoken(done)).toBeLessThanOrEqual(3000)
    expect((await k.page()).explaining).toBe(7)
    expect(await clicksAt()).toHaveLength(3)
  })

  it('说了一分多钟时喊“停一下”：不等说完就接管，后面再说到 5 号也不点', async () => {
    await until('已接管', async () => (await k.state()).mode === 'paused', 40_000)
    expect(written()).toBe(false)
    await until('这句话说完，写进话术记录', async () => written(), 40_000)
    expect((await explains()).map((r) => r.cartIndex).sort()).toEqual([7, 7, 8])
    expect(await clicksAt()).toHaveLength(3)
    expect((await k.page()).explaining).toBe(7)
  })

  it('送给模型的只有号码附近的一段；主进程没有报错，没有往外发请求', async () => {
    const asked = await app.run<Array<{ said: string; length: number }>>('return globalThis.__asked')
    expect(asked.length).toBeGreaterThanOrEqual(3)
    for (const a of asked) expect(a.said.length).toBeLessThan(125)
    const p = await k.problems()
    expect(p.blocked).toEqual([])
    expect(p.mainErrors).toEqual([])
  })
})
