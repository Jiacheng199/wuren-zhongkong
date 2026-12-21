/**
 * 链路 31：主窗口「反馈 → 测试验收」（RD-0061）。
 * 验证：在主窗口反馈面板展示按版本分组的 RD 验收清单（当前版本置顶）→ 二次确认提交“测试通过”与“测试失败（附带脱敏运行日志与截图）”
 * → 关联反馈自动送达并支持一键跳转「以前提交的」→ 重启后验收清单与本机实际测试结果保留 → 全程不新开窗口、不干扰直播运行、无密钥泄露。
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AcceptanceState } from '@shared/acceptance'
import type { FeedbackRecord } from '@shared/feedback'
import { launchWithScreen, until, type App } from './app'
import { cycleScript, enabled, kit, mockConfig, requireBuild } from './kit'

const TOKEN = 'e2efake1-aaaa-bbbb-cccc-dddddddddddd'
const HOOK = `https://open.feishu.cn/open-apis/bot/v2/hook/${TOKEN}`

describe.skipIf(!enabled)('联调：主窗口测试验收（RD-0061）', { timeout: 120_000 }, () => {
  let app: App
  let k: ReturnType<typeof kit>
  let server: Server
  let appVersion = '0.1.0'
  const received: Array<{ to: string; body: string }> = []

  const envOf = () => ({ WZK_FEEDBACK_SINK: `http://127.0.0.1:${(server.address() as AddressInfo).port}` })
  const ui = <T>(code: string): Promise<T> => app.js<T>('feedback', code)
  const text = (): Promise<string> => ui<string>('document.body.innerText').catch(() => '')
  const clickText = (label: string, scope = ''): Promise<boolean> =>
    ui(
      `(() => {
        const root = ${scope ? `document.querySelector(${JSON.stringify(scope)})` : 'document'}
        if (!root) return false
        const b = [...root.querySelectorAll('button')].find((x) => !x.disabled && x.textContent.trim() === ${JSON.stringify(label)})
        if (!b) return false
        b.click()
        return true
      })()`
    )
  const fillTextarea = (scope: string, value: string): Promise<boolean> =>
    ui(
      `(() => {
        const t = document.querySelector(${JSON.stringify(scope)} + ' textarea')
        if (!t) return false
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(t, ${JSON.stringify(value)})
        t.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      })()`
    )

  beforeAll(async () => {
    requireBuild()
    server = createServer((req, res) => {
      let body = ''
      req.setEncoding('utf8')
      req.on('data', (c: string) => (body += c))
      req.on('end', () => {
        received.push({ to: new URL(req.url ?? '', 'http://x').searchParams.get('to') ?? '', body })
        res.end('{"code":0,"msg":"success"}')
      })
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const base = mockConfig()
    app = await launchWithScreen({
      config: { ...base, levels: { ...base.levels, F2: 'auto' } },
      replay: cycleScript(['欢迎大橙子，讲解3号链接'], 8),
      env: envOf()
    })
    appVersion = await app.run<string>('return h.electron.app.getVersion()')
    // 写入脱敏验收清单缓存后重启，验证真实磁盘加载路径（当前版本 RD 置顶于更早版本之前）
    const fbDir = join(app.userData, 'feedback')
    mkdirSync(fbDir, { recursive: true })
    writeFileSync(
      join(fbDir, 'acceptance-catalog.json'),
      JSON.stringify({
        rev: 'e2e-rev-001',
        syncedAt: Date.now() - 60_000,
        items: [
          {
            rdId: 'RD-0058',
            title: '1124×773 视口隐藏工作页右侧讲解按钮越界修复',
            type: 'Bug',
            priority: 'P1 高',
            status: '待验证',
            releaseVersions: ['0.1.125'],
            acceptanceCriteria: '1124×773 视口下 1 号续弹与 6 号讲解一次命中且不暂停',
            updatedAt: '2026-12-21T10:00:00.000+08:00'
          },
          {
            rdId: 'RD-0061',
            title: '反馈面板内置测试验收页签并回写实际测试结果',
            type: '需求',
            priority: 'P1 高',
            status: '待验证',
            releaseVersions: [appVersion],
            acceptanceCriteria: '当前版本 RD 置顶，支持测试通过与测试失败附带日志截图',
            latestResult: { summary: 'Mac 离线单测与联调通过，待真机实测', updatedAt: '2026-12-21T18:00:00.000+08:00' },
            updatedAt: '2026-12-21T18:00:00.000+08:00'
          },
          {
            rdId: 'RD-0050',
            title: '评论回看重复记录修复',
            type: 'Bug',
            priority: 'P1 高',
            status: '已完成',
            releaseVersions: ['0.1.125'],
            acceptanceCriteria: '列表重绘与重放只保留一条记录',
            updatedAt: '2026-12-21T12:00:00.000+08:00'
          }
        ]
      }),
      'utf8'
    )
    const { dataRoot } = app
    await app.close({ keepData: true })
    app = await launchWithScreen({
      dataRoot,
      replay: cycleScript(['欢迎大橙子，讲解3号链接'], 8),
      env: envOf()
    })
    k = kit(app)
  })

  afterAll(async () => {
    await app?.close()
    server?.close()
  })

  it('主窗口反馈面板展示测试验收页签，当前版本置顶，且切页不丢反馈草稿', async () => {
    await k.resume()
    await k.waitRecent('讲解 3 号', (r) => r.kind === 'explain' && r.status === 'succeeded', 60_000)
    const windowsBefore = await app.run<number>('return h.windows().length')
    expect(await k.clickFooter('反馈')).toBe(true)
    await until('反馈面板打开', async () => (await text()).includes('提交反馈'), 15_000)
    expect(await app.run<number>('return h.windows().length')).toBe(windowsBefore)

    // 先在提交反馈写一半草稿，切到测试验收再验证
    await ui(`(() => { const t = document.querySelector('textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(t, '写到一半的草稿'); t.dispatchEvent(new Event('input', { bubbles: true })) })()`)

    await until('出现测试验收页签', () => ui(`(() => { const b = [...document.querySelectorAll('.fb-tab')].find(x => x.textContent.includes('测试验收')); if (!b) return false; b.click(); return true })()`))
    await until('当前版本分组置顶显示', async () => (await text()).includes(`当前版本 ${appVersion} 待验收`), 10_000)

    const order = await ui<string[]>(`[...document.querySelectorAll('.ac-card')].map(el => el.getAttribute('data-rd-id'))`)
    expect(order).toEqual(['RD-0061', 'RD-0058'])

    // 切回提交反馈确认草稿未丢，再切回测试验收
    await until('切回提交反馈', () => clickText('提交反馈'))
    expect(await ui<string>('document.querySelector("textarea").value')).toBe('写到一半的草稿')
    await ui(`(() => { [...document.querySelectorAll('.fb-tab')].find(x => x.textContent.includes('测试验收')).click() })()`)
    await until('回到测试验收', async () => (await text()).includes('RD-0061'))
  })

  it('RD-0061 二次确认提交测试通过，不因单点误提交且可生成脱敏复制文本', async () => {
    const scope = '[data-rd-id="RD-0061"]'
    expect(await clickText('测试通过', scope)).toBe(true)
    await until('展开二次确认', async () => (await text()).includes('确认测试通过'))
    // 单点后尚未写入任何提交记录
    expect((await ui<AcceptanceState>('window.wzkFeedback.getAcceptance()')).submissions).toHaveLength(0)

    expect(await fillTextarea(scope, '主窗口内验收集成通过')).toBe(true)
    expect(await clickText('确认测试通过', scope)).toBe(true)
    await until('记录测试通过', async () => (await ui<AcceptanceState>('window.wzkFeedback.getAcceptance()')).submissions.some((s) => s.rdId === 'RD-0061' && s.outcome === 'passed'))

    const state = await ui<AcceptanceState>('window.wzkFeedback.getAcceptance()')
    const sub = state.submissions.find((s) => s.rdId === 'RD-0061')!
    expect(sub.note).toBe('主窗口内验收集成通过')
    expect(sub.appVersion).toBe(appVersion)
    expect(sub.syncStatus).toBe('localOnly')

    const copyText = await ui<string>(`window.wzkFeedback.acceptanceText(${JSON.stringify(sub.submissionId)})`)
    expect(copyText).toContain('RD-0061')
    expect(copyText).toContain('测试通过')
    expect(copyText).toContain('主窗口内验收集成通过')
  })

  it('RD-0058 测试失败校验空备注并联动脱敏运行日志与截图上报，支持点击跳转关联反馈', async () => {
    const setRes = await ui<{ hasWebhook?: boolean; error?: string }>(`window.wzkFeedback.setWebhook(${JSON.stringify(HOOK)}).catch(e => ({ error: String(e.message) }))`)
    const hasHook = !!setRes.hasWebhook

    const scope = '[data-rd-id="RD-0058"]'
    expect(await clickText('测试失败', scope)).toBe(true)
    await until('日志预览读完', () => ui(`(() => { const box = document.querySelector('${scope} .ac-preview'); return !!box && box.textContent.includes('操作日志') && !box.textContent.includes('正在读') })()`), 20_000)

    // 空备注被拦住
    expect(await clickText('确认提交测试失败', scope)).toBe(true)
    await until('提示填写异常现象', async () => (await text()).includes('请填写实际测试中看到的异常现象'))

    // 选一张截图并填问题说明（保持默认勾选“同时附带脱敏运行日志与截图”）
    const png = join(app.dataRoot, '测试失败截图.png')
    writeFileSync(png, Buffer.from(await app.run<string>(`return h.electron.nativeImage.createFromBitmap(Buffer.alloc(32 * 24 * 4, 180), { width: 32, height: 24 }).toPNG().toString('base64')`), 'base64'))
    await app.run('h.electron.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [arg] })', png)
    expect(await clickText('选图片', scope)).toBe(true)
    await until('缩略图显示', () => ui(`!!document.querySelector('${scope} .fb-image img')`))

    expect(await fillTextarea(scope, '125% 缩放下 6 号讲解按钮仍偶发偏右')).toBe(true)
    expect(await clickText('确认提交测试失败', scope)).toBe(true)
    await until('记录测试失败并关联反馈', async () => (await ui<AcceptanceState>('window.wzkFeedback.getAcceptance()')).submissions.some((s) => s.rdId === 'RD-0058' && s.outcome === 'failed' && !!s.feedbackId), 15_000)

    const state = await ui<AcceptanceState>('window.wzkFeedback.getAcceptance()')
    const failedSub = state.submissions.find((s) => s.rdId === 'RD-0058')!
    expect(failedSub.feedbackId).toMatch(/^\d{8}-\d{6}-[0-9a-f]{4}$/)

    const records = await ui<FeedbackRecord[]>('window.wzkFeedback.list()')
    const linked = records.find((r) => r.id === failedSub.feedbackId)
    expect(linked).toBeDefined()
    expect(linked!.description).toContain('[RD-0058 测试失败')
    expect(linked!.imageCount).toBe(1)
    expect(linked!.attached).toEqual(expect.arrayContaining(['软件和运行状态', '操作日志']))
    expect(linked!.attached).not.toContain('口令原话')
    expect(existsSync(join(app.userData, 'feedback', linked!.id, '截图1.jpg'))).toBe(true)

    if (hasHook) {
      await until('模拟飞书群收到关联失败反馈', async () => received.some((x) => x.body.includes(linked!.id)), 15_000)
      const body = received.find((x) => x.body.includes(linked!.id))!.body
      expect(body).toContain('RD-0058 测试失败')
      expect(body).not.toContain('大橙子')
      expect(body).not.toContain(TOKEN)
    }

    // 点卡片上的“关联反馈 <id>”跳转到“以前提交的”页签并高亮对应记录
    expect(await clickText(`关联反馈 ${linked!.id}`, scope)).toBe(true)
    await until('跳转到关联反馈记录', () => ui(`document.querySelector('.fb-list')?.innerText.includes(${JSON.stringify(linked!.id)})`))
  })

  it('重启软件后保留验收清单与全部本机实际测试结果，且全程未打断直播', async () => {
    const { dataRoot } = app
    await app.close({ keepData: true })
    app = await launchWithScreen({
      dataRoot,
      replay: cycleScript(['欢迎大橙子，讲解3号链接'], 8),
      env: envOf()
    })
    k = kit(app)
    await k.resume()
    expect(await k.clickFooter('反馈')).toBe(true)
    await until('重启后读出验收状态', async () => (await ui<AcceptanceState>('window.wzkFeedback.getAcceptance()')).submissions.length === 2, 15_000)
    const state = await ui<AcceptanceState>('window.wzkFeedback.getAcceptance()')
    expect(state.items.map((x) => x.rdId)).toEqual(['RD-0058', 'RD-0061', 'RD-0050'])
    expect(state.submissions.map((s) => `${s.rdId}:${s.outcome}`).sort()).toEqual(['RD-0058:failed', 'RD-0061:passed'])
    expect(readFileSync(join(app.userData, 'feedback', 'acceptance-results.json'), 'utf8')).not.toContain(TOKEN)
    expect((await k.state()).mode).toBe('running')
    expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  })
})
