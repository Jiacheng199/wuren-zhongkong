/**
 * 链路 18：反馈（CLAUDE.md 第 27 条）。
 * 控制台点“反馈”打开窗口 → 看得到自动带上的内容 → 没配去处时提交只存本机 → 配了飞书群机器人以后重新发送、再提交一条带截图的。
 * 请求都转到本机的假服务器（WZK_FEEDBACK_SINK），不连外网；飞书地址是这里现编的。全程不往假页面上点，不影响运行状态。
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { appendFileSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dayKey } from '../../src/main/store'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FeedbackRecord, FeedbackSettingsStatus } from '@shared/feedback'
import { launchWithScreen, until, type App } from './app'
import { cycleScript, enabled, kit, mockConfig, requireBuild } from './kit'

const TOKEN = 'e2efake0-1111-2222-3333-444455556666'
const HOOK = `https://open.feishu.cn/open-apis/bot/v2/hook/${TOKEN}`

describe.skipIf(!enabled)('联调：反馈', { timeout: 120_000 }, () => {
  let app: App
  let k: ReturnType<typeof kit>
  let server: Server
  const received: Array<{ to: string; body: string }> = []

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
      env: { WZK_FEEDBACK_SINK: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
    })
    k = kit(app)
  })
  afterAll(async () => {
    await app?.close()
    server?.close()
  })

  const ui = <T>(code: string): Promise<T> => app.js<T>('feedback', code)
  const text = (): Promise<string> => ui<string>('document.body.innerText').catch(() => '')
  const click = (label: string): Promise<boolean> =>
    ui(`(() => { const b = [...document.querySelectorAll('button')].find((x) => !x.disabled && x.textContent.trim() === ${JSON.stringify(label)}); if (!b) return false; b.click(); return true })()`)
  const write = (value: string): Promise<void> =>
    ui(`(() => { const t = document.querySelector('textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(t, ${JSON.stringify(value)}); t.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  const records = (): Promise<FeedbackRecord[]> => ui('window.wzkFeedback.list()')

  it('直播中打开，看得到会带上的内容；口令原话默认不带', async () => {
    await k.resume()
    await k.waitRecent('讲解 3 号', (r) => r.kind === 'explain' && r.status === 'succeeded', 60_000)
    expect(await k.clickFooter('反馈')).toBe(true)
    await until('窗口读出日志', async () => (await text()).includes('操作日志') && !(await text()).includes('正在读'), 20_000)
    const p = await ui<{ sections: Array<{ id: string; text: string; defaultOn: boolean }> }>('window.wzkFeedback.preview()')
    const by = Object.fromEntries(p.sections.map((s) => [s.id, s]))
    expect(by['basic']!.text).toContain('直播中')
    expect(by['basic']!.text).toContain('讲解 自动')
    expect(by['log']!.text).toContain('口令触发')
    expect(p.sections.filter((s) => s.defaultOn).map((s) => s.text).join()).not.toContain('大橙子')
    expect(by['speech']!.text).toContain('大橙子')
    expect(by['speech']!.defaultOn).toBe(false)
  })

  it('没配去处：提交后只存本机，说得清楚，一个请求都没发', async () => {
    expect(await text()).toContain('还没配置送到哪里')
    await write('主播说了 3 号链接，没有出卡片')
    await until('能点核对', () => click('核对提交内容'))
    await until('已更新预览', async () => (await text()).includes('已重新采集'))
    expect(await records()).toHaveLength(0)
    expect(await text()).toContain('采集时间')
    // 窗口重新得到焦点时会重新采集、要再核对一次，和人操作时一样
    await until('确认提交', async () => (await click('确认提交')) || ((await click('核对提交内容')), false))
    await until('存好了', async () => (await text()).includes('只存在这台电脑上（提交时还没配置送到哪里）'))
    const [r] = await records()
    expect(r!.attached).toEqual(expect.arrayContaining(['软件和运行状态', '操作日志']))
    expect(r!.attached).not.toContain('口令原话')
    expect(readFileSync(join(app.userData, 'feedback', r!.id, '反馈.txt'), 'utf8')).toContain('没有出卡片')
    expect(received).toEqual([])
  })

  it('配了飞书群：重新发送能送到；再提交一条带截图的；地址哪里都没有明文', async () => {
    const s = await ui<FeedbackSettingsStatus | { error: string }>(`window.wzkFeedback.setWebhook(${JSON.stringify(HOOK)}).catch((e) => ({ error: String(e.message) }))`)
    if ('error' in s) {
      // 这台机器不能加密保存：必须拒绝保存，不能存明文
      expect(s.error).toContain('没有保存')
      return
    }
    expect(s.hasWebhook).toBe(true)
    expect(await click('重新发送')).toBe(true)
    await until('送到了', async () => (await text()).includes('已送到飞书群'))
    expect(received).toHaveLength(1)
    expect(received[0]!.to).toBe(HOOK)
    expect(received[0]!.body).toContain('没有出卡片')
    expect(received[0]!.body).toContain('操作日志')
    expect(received[0]!.body).not.toContain('大橙子')

    // 选图框换成直接返回一张图
    const png = join(app.dataRoot, '张三的截图.png')
    writeFileSync(png, Buffer.from(await app.run<string>(`return h.electron.nativeImage.createFromBitmap(Buffer.alloc(40 * 30 * 4, 200), { width: 40, height: 30 }).toPNG().toString('base64')`), 'base64'))
    await app.run('h.electron.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [arg] })', png)
    await click('提需求')
    await write('希望讲解卡弹出时有提示音')
    await click('选图片')
    await until('出现小图', () => ui('!!document.querySelector(".fb-image img") && document.querySelector(".fb-image img").naturalWidth > 0'))
    expect(await text()).toContain('选中的 1 张截图会经配对的 Mac 发到无人中控台BUG反馈群')
    await until('能点提交', () => click('提交'))
    await until('第二条送到', async () => received.length === 2)
    expect(received[1]!.body).toContain('提示音')
    expect(received[1]!.body).not.toContain('操作日志')
    expect(received[1]!.body).not.toContain('张三')
    const [r] = await records()
    expect(existsSync(join(app.userData, 'feedback', r!.id, '截图1.jpg'))).toBe(true)

    const files = (dir: string): string[] => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? files(join(dir, n)) : [join(dir, n)]))
    const ours = [...files(join(app.userData, 'feedback')), ...files(join(app.userData, 'logs')), join(app.userData, 'feedback-settings.json')]
    expect(ours.map((f) => readFileSync(f, 'utf8')).join()).not.toContain(TOKEN)
    expect(app.output()).not.toContain(TOKEN)
  })

  it('上一条提交后新出现的切品失败进入下一条，核对后的操作不悄悄追加', async () => {
    await click('上报 bug')
    const addLog = (summary: string) => {
      const at = Date.now()
      const item = { id: summary, at, feature: 'F2', kind: 'explain', summary, status: 'failed', reason: { type: 'manual', by: 'operator' } }
      appendFileSync(join(app.userData, 'logs', dayKey(at) + '.jsonl'), JSON.stringify(item) + '\n')
    }
    const post = async (description: string) => {
      await write(description)
      await until('核对本次内容', () => click('核对提交内容'))
      await until('显示新预览', async () => (await text()).includes('已重新采集'))
    }
    const before = (await records()).length
    await post('第一条连续上报')
    await click('确认提交')
    await until('第一条存好', async () => (await records()).length === before + 1)
    await until('新表单读完', () => ui("document.querySelector('textarea').value === '' && !document.body.innerText.includes('正在读')"))
    addLog('第二条才有的五号失败')
    await post('第二条连续上报')
    expect(await records()).toHaveLength(before + 1)
    addLog('确认前的新事件')
    await click('确认提交')
    await until('第二条存好', async () => (await records()).length === before + 2)
    const all = await records()
    const local = (r: FeedbackRecord) => readFileSync(join(app.userData, 'feedback', r.id, '反馈.txt'), 'utf8')
    const second = all.find(r => r.description === '第二条连续上报')!
    expect(local(all.find(r => r.description === '第一条连续上报')!)).not.toContain('第二条才有的五号失败')
    expect(local(second)).toContain('第二条才有的五号失败｜失败｜手动操作')
    expect(local(second)).not.toContain('确认前的新事件')
    if (second.delivery.feishu.status !== 'none') {
      await until('模拟群收到第二条', async () => received.some(x => x.body.includes(second.id)))
      const matches = received.filter(x => x.body.includes(second.id))
      expect(matches).toHaveLength(1)
      expect(matches[0]!.body).toContain('第二条才有的五号失败')
      expect(matches[0]!.body).not.toContain('确认前的新事件')
    }
  })

  it('进度更新后，历史记录在对应编号下显示状态和发布版本', async () => {
    const list = await records()
    const r = list[0]!
    r.tracking = { status: r.kind === 'bug' ? '已解决' : '已实现', progress: '验收通过', releaseVersion: '0.1.999', updatedAt: new Date().toISOString() }
    await app.run("h.need('feedback').send('feedback:changed', arg)", list)
    expect(await click(`以前提交的（${list.length}）`)).toBe(true)
    await until('显示处理进度', async () => (await text()).includes('发布版本 0.1.999'))
    const item = await ui<string>("document.querySelector('.fb-list .fb-tracking').closest('li').innerText")
    expect(item).toContain(r.id)
    expect(item).toContain(r.tracking.status)
    expect(item).toContain('验收通过')
  })

  it('全程没打断直播：还在运行中，没报错，没往外网发', async () => {
    expect((await k.state()).mode).toBe('running')
    const p = await k.problems()
    expect(p.blocked).toEqual([])
    expect(p.mainErrors).toEqual([])
    expect(p.uiErrors).toEqual([])
  })
})
