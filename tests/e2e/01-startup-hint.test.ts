/**
 * 链路 1：启动 + F2 提示档。
 * 主播说“讲解 3 号链接” → 控制台和提词屏出现“该切到 3 号了” → 页面一下都没被点。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { launchApp, sleep, until, type App } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

describe.skipIf(!enabled)('联调：启动和提示档', () => {
  let app: App
  let k: ReturnType<typeof kit>

  beforeAll(async () => {
    requireBuild()
    // 不对“启动后第几秒”：同一句口令每 4 秒说一遍，一直说到测试结束。
    // 恢复之前说的都记“已暂停，未执行”，恢复之后说的都是提示（重复讲解间隔设成 0，免得后面几遍被当成重复挡掉）
    const base = mockConfig()
    const replay: string[] = []
    for (let i = 0; i < 300; i++) {
      const at = 4 + i * 4
      replay.push(`${String(Math.floor(at / 60)).padStart(2, '0')}:${String(at % 60).padStart(2, '0')} 讲解3号链接`)
    }
    app = await launchApp({ config: { ...base, limits: { ...base.limits, explainDedupeSec: 0 } }, replay: replay.join('\n') })
    k = kit(app)
  })
  afterAll(async () => {
    await app?.close()
  })

  it('能启动：左边是假中控台，右边是控制台，窗口不显示、不抢前台', async () => {
    await sleep(1500)
    const urls = await app.run<string[]>('return h.electron.webContents.getAllWebContents().map((w) => decodeURI(w.getURL()))')
    expect(urls.some((u) => u.includes('/mock/zhongkong/index.html'))).toBe(true)
    expect(urls.some((u) => u.includes('/renderer/console/index.html'))).toBe(true)
    const windows = await app.run<Array<{ title: string; visible: boolean; focused: boolean }>>('return h.windows()')
    // 启动时还会开“素材播放”窗口（语音播素材用，给直播伴侣采集），同样不显示、不抢前台
    expect([...windows].sort((x, y) => x.title.localeCompare(y.title))).toEqual(
      [
        { title: '无人中控台', visible: false, focused: false },
        { title: '素材播放', visible: false, focused: false }
      ].sort((x, y) => x.title.localeCompare(y.title))
    )
    expect(await app.run('return ["F12", "Control+F12"].map((k) => h.electron.globalShortcut.isRegistered(k))')).toEqual([false, false])
  })

  it('启动时是“已暂停”，控制台显示引擎状态和页面上读到的在线人数、开播时间', async () => {
    const s = await k.state()
    expect(s.mode).toBe('paused')
    expect(s.pausedBy).toBe('startup')
    expect(s.levels).toEqual({ F1: 'hint', F2: 'hint', F3: 'hint' })
    expect(s.onlineCount).toBeGreaterThan(0)
    // 假页面显示已开播 12 分 34 秒左右
    expect(Date.now() - (s.liveStartedAt ?? 0)).toBeGreaterThan(750_000)
    expect(Date.now() - (s.liveStartedAt ?? 0)).toBeLessThan(800_000)
    const text = await k.consoleText()
    expect(text).toContain('已暂停')
    expect(text).toContain('恢复')
    expect(text).toMatch(/在线 \d+/)
  })

  it('暂停期间听到口令：记一条“已暂停，未执行”，页面没被点', async () => {
    const blocked = await k.waitRecent('暂停时的口令被拦下', (r) => r.kind === 'explain' && r.status === 'blocked')
    expect(blocked.detail).toBe('已暂停，未执行')
    expect(blocked.reason).toMatchObject({ type: 'voice', verb: '讲解', cartIndex: 3 })
    expect((await k.page()).clicks).toBe(0)
  })

  it('开播配置在主窗口里打开、提词屏单独开，都不显示到前面', async () => {
    expect(await k.clickFooter('开播配置')).toBe(true)
    expect(await k.clickFooter('提词屏')).toBe(true)
    // 等两边都画出内容（不靠固定等待：慢的时候开播配置还停在“正在读取配置…”）
    await until('开播配置读到商品表', async () => (await app.js<string>('config', `document.querySelector('[data-tab="products"]')?.innerText ?? ''`).catch(() => '')).replace(/\s/g, '') === '商品12', 30_000)
    await until('提词屏显示已暂停', async () => (await k.prompterText().catch(() => '')).includes('已暂停'), 30_000)
    const windows = await app.run<Array<{ title: string; visible: boolean; focused: boolean }>>('return h.windows()')
    // 开播配置不再是一个窗口（CLAUDE.md 第 31 条）：窗口还是这三个
    expect(windows.map((w) => w.title).sort()).toEqual(['提词屏', '无人中控台', '素材播放'].sort())
    expect(await app.js('console', 'window.wzk.getPanels()')).toMatchObject({ open: ['config'], top: 'config' })
    expect(windows.every((w) => !w.visible && !w.focused)).toBe(true)
  })

  it('运营点两下“恢复”后，说“讲解 3 号链接”：控制台和提词屏出现“该切到 3 号了”，页面没被点', async () => {
    await k.resume()
    const hinted = await k.waitRecent('提示档的提示', (r) => r.kind === 'explain' && r.status === 'hinted', 30_000)
    expect(hinted.summary).toContain('该切到 3 号了')
    expect(hinted.level).toBe('hint')
    await until('控制台显示提示', async () => (await k.consoleText()).includes('该切到 3 号了'))
    // 提词屏的写法带商品名：“该切到 3 号 冰丝防晒衣…… 了”
    await until('提词屏显示提示', async () => /该切到 3 号.*了/.test(await k.prompterText()))
    await sleep(2500)
    const page = await k.page()
    expect(page.clicks).toBe(0)
    expect(page.explaining).toBe(0)
  })

  it('日志里两种都有：恢复之前的是“被拦下”，恢复之后的是“已提示”；每条都有时间、触发原因（哪句话）、动作、结果', () => {
    const logs = app.logs().filter((l) => l['kind'] === 'explain')
    const statuses = logs.map((l) => l['status'])
    const firstHint = statuses.indexOf('hinted')
    expect(firstHint).toBeGreaterThan(0)
    expect(statuses.slice(0, firstHint).every((x) => x === 'blocked')).toBe(true)
    expect(statuses.slice(firstHint).every((x) => x === 'hinted')).toBe(true)
    for (const l of logs) {
      expect(typeof l['at']).toBe('number')
      expect(l['reason']).toMatchObject({ type: 'voice', cartIndex: 3 })
      expect(l['summary']).toContain('该切到 3 号了')
    }
    expect(app.logs().some((l) => l['kind'] === 'resume')).toBe(true)
  })

  it('全程没有往外发任何网络请求，主进程和界面没有报错', async () => {
    expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  })
})
