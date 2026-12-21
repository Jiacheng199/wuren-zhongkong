import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { PageComment } from '@shared/adapter'
import type { SessionReport } from '@shared/recap'
import { createCommentAssistant } from '../../src/main/comments/assistant'
import { classificationPath } from '../../src/main/comments/classification'
import { formatLocalTime, recordFileName } from '../../src/main/comments/csv'
import { readCommentHistory } from '../../src/main/comments/history'
import { createLimitedModel, type ReplyModelOutput } from '../../src/main/comments/model'
import { createCommentRecorder } from '../../src/main/comments/recorder'
import { createReplyProposer } from '../../src/main/comments/replies'
import { createRecapService } from '../../src/main/recap'
import { launchApp, until, type App } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

describe.skipIf(!enabled)('离线联调：复盘手选官方报表', () => {
  let app: App
  afterAll(async () => { await app?.close() })
  const js = (code: string) => app.js<boolean>('recap', code)
  const narrowClick = async (name: string) => {
    // Windows 下隐藏且开启后台节流时，缩放和弹窗滚动不会提交合成帧，导致 sendInputEvent 命中旧位置或异步关闭被节流。
    // 保持透明、穿透且不抢焦点，等待视口跟随缩放并在两帧绘制后再按真实坐标点击。
    await app.run(`
      const wc = h.need('recap')
      wc.setBackgroundThrottling(false)
      const host = h.electron.BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === wc))
      host.setOpacity(0)
      host.setIgnoreMouseEvents(true)
      host.showInactive()
    `)
    const point = await until('放大后可滚动并点击' + name, () => app.run<{ x: number; y: number } | null>(`
      const wc = h.need('recap')
      const host = h.electron.BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === wc))
      const view = host.contentView.children.find(v => v.webContents === wc).getBounds()
      const z = wc.getZoomFactor()
      const hit = await h.js('recap', \`new Promise(resolve => {
        const modal = document.querySelector('dialog[open]')
        if (!modal || innerWidth > 700 || Math.abs(innerWidth * \${z} - \${view.width}) > 2 || modal.scrollHeight <= modal.clientHeight) return resolve(null)
        modal.scrollTop = modal.scrollHeight
        requestAnimationFrame(() => requestAnimationFrame(() => {
          const button = [...modal.querySelectorAll('button')].find(b => b.textContent === \${JSON.stringify(arg)} && !b.disabled)
          if (!button || modal.scrollTop === 0) return resolve(null)
          const r = button.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2
          if (r.top < 0 || r.bottom > innerHeight || r.left < 0 || r.right > innerWidth) return resolve(null)
          resolve(document.elementFromPoint(x, y) === button ? { x, y } : null)
        }))
      })\`)
      return hit ? { x: Math.round(hit.x * z), y: Math.round(hit.y * z) } : null
    `, name))
    await app.run("await h.mouseClick('recap', arg.x, arg.y)", point)
  }
  const click = (name: string) => until(name, () => js(`(() => {
    const button = [...document.querySelectorAll('button')].find(b => b.textContent === '${name}' && !b.disabled)
    if (!button) return false
    button.click()
    return true
  })()`))
  const has = (text: string) => until(text, () => js(`document.body.innerText.includes(${JSON.stringify(text)})`))
  const choose = async (...files: string[]) => {
    // 只替换系统对话框的选择结果。复盘界面、预览、IPC、解析、确认和落盘均走真实代码。
    await app.run('h.electron.dialog.showOpenDialog = async () => ({ canceled: !arg.length, filePaths: arg })', files)
  }
  const select = async (id: string) => {
    await until('场次列表就绪', () => js(`(() => {
      const box = document.querySelector('[aria-label="选择场次"]')
      if (!box || !Array.from(box.options).some(o => o.value === '${id}')) return false
      box.value = '${id}'
      box.dispatchEvent(new Event('change', { bubbles: true }))
      return true
    })()`))
    await has(id === first ? '模拟午间场' : '模拟下午场')
  }
  const first = '话术-20261216-1000'
  const second = '话术-20261216-1300'
  const start = Date.parse('2026-12-16T10:00:00+08:00')
  const end = start + 3600000
  const date = '2026-12-16 10:00:00,2026-12-16 11:00:00'
  const open = async () => {
    await app.js('console', "window.wzk.openWindow('recap')")
    await select(first)
  }

  it('预览、取消、确认、覆盖、跨场拒绝和复制', { timeout: 90000 }, async () => {
    requireBuild()
    app = await launchApp({ config: mockConfig() })
    const dir = join(app.userData, 'transcripts')
    mkdirSync(dir, { recursive: true })
    const comments = join(app.userData, 'comments')
    mkdirSync(comments, { recursive: true })
    for (const [id, offset] of [[first, 0], [second, 3 * 3600000]] as const) {
      const hour = id === first ? '10' : '13'
      const commentFile = '评论-2026-12-16-' + hour + '00.csv'
      const comment = id === first ? '午间场提问,已发送' : '下午场提问,仅采集'
      writeFileSync(join(comments, commentFile), '时间,开播后第几分钟,内容,回复状态\n2026-12-16 ' + hour + ':01:00,1,' + comment)
      const saved: SessionReport = {
        session: { id, startedAt: start + offset, endedAt: end + offset, state: 'ended' },
        talks: id === first ? { starts: [{ cartIndex: 5, from: start, to: start + 60000 }], interrupted: false } : undefined,
        source: 'page', commentFile, comments: 1, replies: null, explains: null, products: null,
        summary: id === first ? '模拟午间场 · 本场时长 1 小时。' : '模拟下午场 · 本场时长 1 小时。'
      }
      writeFileSync(join(dir, id + '.json'), JSON.stringify(saved))
    }
    await open()
    await choose()
    await click('选择千川报表')
    await until('系统取消', () => js("!document.querySelector('.rc-import button').disabled && !document.querySelector('dialog[open]')"))
    const spend = join(app.dataRoot, '原始下载.csv')
    const csv = (cost: number) => '开播时间,下播时间,店铺ID,抖音号ID,直播间ID,整体消耗,净成交金额,净成交ROI\n' +
      date + ',1234,4567,7890,' + cost + ',' + cost * 2 + ',2'
    writeFileSync(spend, csv(50))
    await choose(spend)
    await click('选择千川报表')
    await has('核对千川报表')
    await has('7890')
    await app.run("h.need('recap').setZoomFactor(2.5)")
    await narrowClick('取消')
    await until('预览取消', () => js("!document.querySelector('dialog[open]')"))
    await click('选择千川报表')
    await narrowClick('确认导入')
    await has('50.00 元')
    await app.run("h.need('recap').setZoomFactor(1)")
    await has('2.00 倍')
    writeFileSync(spend, csv(80))
    await click('选择千川报表')
    await has('确认替换')
    await click('确认替换')
    await has('80.00 元')
    const summary = join(app.dataRoot, '场次.csv')
    const products = join(app.dataRoot, '商品.csv')
    const events = join(app.dataRoot, '分时.csv')
    const header = '开播时间,下播时间,时区,店铺ID,抖音号ID,直播间ID,'
    const row = date + ',北京时间,1234,4567,7890,'
    const overview = header + '成交金额(元),成交订单数,观看人数,峰值在线人数,人均观看时长,商品曝光次数,商品点击次数,商品点击成交人数,商品点击人数\n' +
      row + '246.68,3,120,45,1分12秒,400,60,3,50'
    writeFileSync(summary, overview.replace('7890', '9876'))
    await choose(summary)
    await click('选择经营报表')
    await has('直播间 ID 与已确认的本场报表不符')
    writeFileSync(summary, overview)
    writeFileSync(products, header + '链接序号,商品ID,成交件数,成交金额(元),商品点击次数,成交订单数\n' + row + '5,4488,4,246.68,60,3')
    writeFileSync(events, header + '链接序号,商品ID,增量ID,发生时间,点击次数增量,成交订单数增量,成交金额增量(元)\n' +
      row + '5,4488,12345,2026-12-16 10:00:20,11,2,98.56')
    await choose(summary, products, events)
    await click('选择经营报表')
    await has('核对经营报表')
    await click('确认导入')
    await until('确认窗口关闭', () => js("!document.querySelector('dialog[open]')"))
    await has('246.68 元')
    await has('98.56 元')
    await choose(spend)
    await select(second)
    await has('缺少可核实的讲解记录')
    await click('选择千川报表')
    await until('拒绝其他场次', () => js("!!document.querySelector('.rc-import [role=alert]')"))
    expect(await js("document.body.innerText.includes('80.00 元')")).toBe(false)
    await select(first)
    await has('80.00 元')
    // 不改动操作员的系统剪贴板。
    await js("Object.defineProperty(navigator, 'clipboard', {value:{writeText: async text => {window.copied = text}}}); true")
    await click('复制文字版')
    await until('复制含来源和指标', () => js("window.copied?.includes('手动导入') && window.copied.includes('千川消耗：80.00 元') && !window.copied.includes('7890')"))
    expect(await js("window.copied.includes('GMV：246.68 元') && window.copied.includes('11 次\\t2 单\\t98.56 元') && window.copied.includes('自动读取未接入')")).toBe(true)
    expect(await kit(app).problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  })

  it('重启后只在原场次看到手选数据', async () => {
    const { dataRoot } = app
    await app.close({ keepData: true })
    app = await launchApp({ dataRoot })
    await open()
    await has('80.00 元')
    await has('246.68 元')
    await has('98.56 元')
    await click('评论回看')
    await has('午间场提问')
    await has('已发送')
    expect(await js("document.body.innerText.includes('下午场提问')")).toBe(false)
    await click('返回复盘')
    await has('246.68 元')
    await select(second)
    expect(await js("document.body.innerText.includes('手动导入')")).toBe(false)
    await click('评论回看')
    await has('下午场提问')
    await has('仅采集')
    expect(await js("document.body.innerText.includes('午间场提问')")).toBe(false)
    await click('返回复盘')
    await has('模拟下午场')
    expect(await js("document.body.innerText.includes('246.68 元')")).toBe(false)
    expect(await kit(app).problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  })

  it('旧评论记录与两类报表共存，重启后原场回读 246.68 元、复制一致且不改动原评论文件', { timeout: 90000 }, async () => {
    requireBuild()
    await app?.close()
    const dataRoot = mkdtempSync(join(tmpdir(), 'wzk-e2e-recap-legacy-'))
    const userData = join(dataRoot, 'user-data')
    const transcriptDir = join(userData, 'transcripts')
    const commentDir = join(userData, 'comments')
    mkdirSync(transcriptDir, { recursive: true })
    mkdirSync(commentDir, { recursive: true })
    const firstCommentFile = '评论-2026-12-16-1000.csv'
    const secondCommentFile = '评论-2026-12-16-1300.csv'
    // 兼容旧版评论 CSV（缺少“回复状态”列与带旧“回复状态”列）
    const firstCsv = '时间,开播后第几分钟,内容\n2026-12-16 10:01:00,1,这款鞋码怎么选\n2026-12-16 10:02:00,2,老客回购怎么拍'
    const secondCsv = '时间,开播后第几分钟,内容,回复状态\n2026-12-16 13:01:00,1,下午场旧提问,仅采集'
    writeFileSync(join(commentDir, firstCommentFile), firstCsv)
    writeFileSync(join(commentDir, secondCommentFile), secondCsv)
    const firstSaved: SessionReport = {
      session: { id: first, startedAt: start, endedAt: end, state: 'ended' },
      talks: { starts: [{ cartIndex: 5, from: start, to: start + 60000 }], interrupted: false },
      source: 'page', commentFile: firstCommentFile, comments: 2, replies: 0, explains: 1, products: 1,
      summary: '模拟午间场 · 本场时长 01:00:00，记录到 2 条可见观众评论。'
    }
    const secondSaved: SessionReport = {
      session: { id: second, startedAt: start + 3 * 3600000, endedAt: end + 3 * 3600000, state: 'ended' },
      source: 'page', commentFile: secondCommentFile, comments: 1, replies: null, explains: null, products: null,
      summary: '模拟下午场 · 本场时长 01:00:00，记录到 1 条可见观众评论。'
    }
    const firstJson = JSON.stringify(firstSaved)
    writeFileSync(join(transcriptDir, first + '.json'), firstJson)
    writeFileSync(join(transcriptDir, second + '.json'), JSON.stringify(secondSaved))
    const spend = join(dataRoot, '千川.csv')
    const business = join(dataRoot, '经营.csv')
    writeFileSync(spend, '开播时间,下播时间,店铺ID,抖音号ID,直播间ID,整体消耗,净成交金额,净成交ROI\n' + date + ',1234,4567,7890,80,160,2')
    writeFileSync(business, '开播时间,下播时间,时区,店铺ID,抖音号ID,直播间ID,成交金额(元),成交订单数,观看人数,峰值在线人数,人均观看时长,商品曝光次数,商品点击次数,商品点击成交人数,商品点击人数\n' +
      date + ',北京时间,1234,4567,7890,246.68,3,120,45,1分12秒,400,60,3,50')
    try {
      app = await launchApp({ dataRoot, config: mockConfig() })
      await open()
      await has('记录到 2 条可见观众评论')
      for (const [kind, path, value] of [['千川', spend, '80.00 元'], ['经营', business, '246.68 元']] as const) {
        await choose(path)
        await click('选择' + kind + '报表')
        await has('核对' + kind + '报表')
        await click('确认导入')
        await until('确认窗口关闭', () => js("!document.querySelector('dialog[open]')"))
        await has(value)
      }
      await app.close({ keepData: true })
      app = await launchApp({ dataRoot, config: mockConfig() })
      await open()
      await has('246.68 元')
      await has('80.00 元')
      await has('记录到 2 条可见观众评论')
      expect(await app.js('recap', "Array.from(document.querySelectorAll('.rc-part'), h => h.textContent)")).toEqual(['直播经营', '主播表现', '中控台运行复盘'])
      expect(await app.js('recap', "document.querySelector('.rc-stat-value').textContent")).toBe('2 条')
      await js("Object.defineProperty(navigator, 'clipboard', {value:{writeText: async text => {window.copied = text}}}); true")
      await click('复制文字版')
      await until('三段与评论统计都保留', () => js("['GMV：246.68 元','千川消耗：80.00 元','主播表现','记录到 2 条可见观众评论'].every(s => window.copied?.includes(s))"))
      expect(await js("!/这款鞋码怎么选|老客回购怎么拍|7890/.test(window.copied)")).toBe(true)
      await click('评论回看')
      await has('共 2 条')
      await has('这款鞋码怎么选')
      await has('未记录处理结果')
      await js("(() => { const s = document.querySelector('[aria-label=\"选择评论场次\"]'); s.value = '" + secondCommentFile + "'; s.dispatchEvent(new Event('change', { bubbles: true })); return true })()")
      await has('下午场旧提问')
      await has('仅采集')
      await click('返回复盘')
      await has('246.68 元')
      await has('80.00 元')
      expect(readFileSync(join(transcriptDir, first + '.json'), 'utf8')).toBe(firstJson)
      expect(readFileSync(join(commentDir, firstCommentFile), 'utf8')).toBe(firstCsv)
      expect(readFileSync(join(commentDir, secondCommentFile), 'utf8')).toBe(secondCsv)
      expect(await kit(app).problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app?.close()
      rmSync(dataRoot, { recursive: true, force: true })
    }
  })

  it('同场五条评论在下播归类、手选两类报表和重启后保持逐条时间、分类和未回原因', { timeout: 90000 }, async () => {
    requireBuild()
    await app?.close()
    const dataRoot = mkdtempSync(join(tmpdir(), 'wzk-e2e-recap-joint-'))
    const userData = join(dataRoot, 'user-data')
    const dir = join(userData, 'comments')
    const transcriptDir = join(userData, 'transcripts')
    const rows = [
      [10, '模拟观众甲', '这款鞋码怎么选', '评论', '提问', '问了鞋码，知识库没有这款的尺码表'],
      [15, '模拟观众甲', '这款鞋码怎么选', '评论', '提问', '问尺码，资料没有选码建议'],
      [41, '模拟观众乙', '这双穿起来很舒服', '观众回复', '好评', '只是夸奖，没有提问'],
      [96, '模拟观众丙', '为什么一直不发货，能催一下吗', '评论', '催发货', '问发货时间，资料没有说明'],
      [195, '模拟观众丁', '这款做工太糙了', '评论', '吐槽', '含辱骂或负面情绪']
    ] as const
    let at = start
    let emit!: (comment: PageComment & { type?: string; appended?: boolean }) => void
    const pending: ((o: ReplyModelOutput) => void)[] = []
    const submit = vi.fn()
    const rec = createCommentRecorder({ dir, now: () => at, heartbeatMs: 0, flushMs: 60_000 })
    const assistant = createCommentAssistant({
      now: () => at, tickMs: 0, initialBatchMs: 0, startupGraceMs: 0,
      recorder: rec, onComment: (cb) => { emit = cb; return () => undefined },
      replier: createReplyProposer({
        now: () => at,
        engine: { getState: () => ({ mode: 'running', liveStartedAt: start, pending: [], recent: [] }), submit },
        model: createLimitedModel({ configured: true, draft: async () => new Promise<ReplyModelOutput>((resolve) => pending.push(resolve)) }, { now: () => at }),
        getConfig: () => ({ enabled: true, level: 'auto', minIntervalSec: 30, maxPerSession: 60, source: 'model' }),
        getContext: () => ({ knowledge: '模拟资料，仅有款名和材质' })
      })
    })
    const classify = vi.fn(async (texts: string[]) => JSON.stringify(texts.map((text, id) => ({
      id, category: rows.find((r) => r[2] === text)?.[4]
    })).reverse()))
    rec.setClassifier!(() => classify)
    try {
      rec.setLive(start, 'page')
      await rec.flush()
      let seq = 0
      const say = (i: number, snapshotIndex?: number) => {
        const [, user, text, type] = rows[i]!
        emit({
          id: 'read' + ++seq, at, user, text, type, messageId: 'msg' + i,
          ...(snapshotIndex === undefined ? { appended: true } : { snapshotIndex })
        })
      }
      for (const [i, row] of rows.entries()) {
        at = start + row[0] * 1000
        say(i)
        await new Promise((resolve) => setImmediate(resolve))
        if (i % 2 || i === rows.length - 1) {
          for (const j of i % 2 ? [i, i - 1] : [i]) pending[j]!({ reply: false, why: rows[j]![5] })
          await new Promise((resolve) => setImmediate(resolve))
        }
      }
      assistant.refresh()
      expect(assistant.getState().recentCount).toBe(5)
      for (let i = 0; i < 100; i++) {
        at += 5000
        const order = i % 2 ? [0, 1, 2, 3, 4] : [4, 1, 3, 0, 2]
        order.forEach(say)
      }
      expect(pending).toHaveLength(5)
      expect(submit).not.toHaveBeenCalled()
      await rec.flush()
      const file = join(dir, recordFileName(start))
      const before = readFileSync(file)
      const states = rows.map((r) => '模型判断不回 · ' + r[5])
      expect((await readCommentHistory(dir)).rows.map((r) => r.status)).toEqual(states)
      expect(classify).not.toHaveBeenCalled()
      const service = createRecapService({ transcriptDir, logDir: join(userData, 'logs'), liveFile: () => undefined })
      at = end
      await service.finish(Promise.resolve({
        file: first + '.csv', source: 'page', startedAt: start, endedAt: end,
        talks: { starts: [{ cartIndex: 5, from: start, to: start + 60000 }], interrupted: false }
      }), rec.setLive(undefined))
      await rec.stop()
      assistant.stop()
      expect(submit).not.toHaveBeenCalled()
      expect(classify).toHaveBeenCalledTimes(1)
      expect(classify.mock.calls[0]?.[0]).toEqual([...new Set(rows.map((r) => r[2]))])
      expect(readFileSync(file)).toEqual(before)
      const legacy = '评论-2026-12-15-1000.csv'
      const older = '时间,开播后第几分钟,内容,回复状态\n2026-12-15 10:00:20,1,旧场模拟提问,模型判断不回（模型起草）'
      writeFileSync(join(dir, legacy), older)
      const categories = readFileSync(classificationPath(file))
      const saved = readFileSync(join(transcriptDir, first + '.json'))
      expect(JSON.parse(String(saved)).comments).toBe(5)
      const expected = rows.map(([seconds, user, text, type, category], i) => ({
        time: formatLocalTime(start + seconds * 1000), minute: Math.floor(seconds / 60) + 1, user, text, type, category, status: states[i]
      }))
      expect((await readCommentHistory(dir, recordFileName(start))).rows).toEqual(expected)

      const openSession = async () => {
        app = await launchApp({ dataRoot, config: mockConfig() })
        await app.js('console', "window.wzk.openWindow('recap')")
        await until('选中本地模拟场次', () => js("(() => {const s=document.querySelector('[aria-label=\"选择场次\"]'); if (!s || ![...s.options].some(o=>o.value==='" + first + "')) return false;s.value='" + first + "';s.dispatchEvent(new Event('change',{bubbles:true}));return true})()").catch(() => false))
        await has('记录到 5 条可见观众评论')
        expect(await app.js('recap', "document.querySelector('.rc-stat-value').textContent")).toBe('5 条')
      }
      const verify = async (checkLegacy: boolean) => {
        await click('评论回看')
        await has('共 5 条')
        await has('观众留言已由评论回复模型归类')
        expect(await app.js('recap', "Array.from(document.querySelectorAll('[aria-label=\"整场评论\"] li'),li=>[li.querySelector('.rc-when').firstChild.textContent,li.querySelector('.rc-author strong').textContent,li.querySelector('.rc-author span').textContent,li.querySelector('.rc-category').textContent,li.querySelector('.rc-comment').childNodes[1].textContent,li.querySelector('.rc-comment small').textContent])"))
          .toEqual(expected.map((r) => [r.time, r.user, r.type, r.category, r.text, r.status]))
        if (checkLegacy) {
          await js("(() => {const s = document.querySelector('[aria-label=\"选择评论场次\"]'); s.value='" + legacy + "';s.dispatchEvent(new Event('change',{bubbles:true}));return true})()")
          await has('旧记录未保存具体原因')
          await has('共 1 条')
          await has('昵称未记录')
          await has('类型未记录')
          expect(await js("!!document.querySelector('.rc-category') || /模拟观众甲|已由评论回复模型归类/.test(document.body.innerText)")).toBe(false)
          expect(readFileSync(join(dir, legacy), 'utf8')).toBe(older)
        }
        await click('返回复盘')
        await has('记录到 5 条可见观众评论')
        expect(readFileSync(file)).toEqual(before)
        expect(readFileSync(classificationPath(file))).toEqual(categories)
        expect(readFileSync(join(transcriptDir, first + '.json'))).toEqual(saved)
        expect(await kit(app).problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
      }

      await openSession()
      await verify(false)
      const spend = join(dataRoot, '千川.csv')
      const business = join(dataRoot, '经营.csv')
      writeFileSync(spend, '开播时间,下播时间,店铺ID,抖音号ID,直播间ID,整体消耗,净成交金额,净成交ROI\n' + date + ',1234,4567,7890,80,160,2')
      writeFileSync(business, '开播时间,下播时间,时区,店铺ID,抖音号ID,直播间ID,成交金额(元),成交订单数,观看人数,峰值在线人数,人均观看时长,商品曝光次数,商品点击次数,商品点击成交人数,商品点击人数\n' +
        date + ',北京时间,1234,4567,7890,246.68,3,120,45,1分12秒,400,60,3,50')
      for (const [kind, path, value] of [['千川', spend, '80.00 元'], ['经营', business, '246.68 元']] as const) {
        await choose(path)
        await click('选择' + kind + '报表')
        await has('核对' + kind + '报表')
        await click('确认导入')
        await until('确认窗口关闭', () => js("!document.querySelector('dialog[open]')"))
        await has(value)
      }
      await verify(false)
      await app.close({ keepData: true })
      await openSession()
      await has('246.68 元')
      await has('80.00 元')
      expect(await app.js('recap', "Array.from(document.querySelectorAll('.rc-part'), h => h.textContent)")).toEqual(['直播经营', '主播表现', '中控台运行复盘'])
      await js("Object.defineProperty(navigator, 'clipboard', {value:{writeText: async text => {window.copied = text}}}); true")
      await click('复制文字版')
      await until('三段与评论统计都保留', () => js("['GMV：246.68 元','千川消耗：80.00 元','主播表现','记录到 5 条可见观众评论'].every(s => window.copied?.includes(s))"))
      expect(await js("!/模拟观众|模型判断不回|这款鞋码怎么选/.test(window.copied)")).toBe(true)
      await verify(true)
      await has('80.00 元')
      await has('246.68 元')
      expect((await readCommentHistory(dir, recordFileName(start))).rows).toEqual(expected)
      expect(app.logs().some((r) => r.kind === 'replyComment')).toBe(false)
      expect(submit).not.toHaveBeenCalled()
    } finally {
      await rec.stop().catch(() => undefined)
      assistant.stop()
      await app?.close()
      rmSync(dataRoot, { recursive: true, force: true })
    }
  })
})
