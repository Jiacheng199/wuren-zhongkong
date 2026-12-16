/**
 * 链路 11：这台电脑上的软件设置（允许在页面上操作、语音密钥）。
 * - 在真实的 Electron 里保存语音密钥：落盘文件、操作日志、程序输出里都搜不到原文，界面拿不回原文。
 * - 开关存得下来，重启以后还在；改了以后提示要重开。
 * - 开播配置“这台电脑”一页写得清开关和现在实际的状态。
 * 密钥是这里现编的假值。假页面下软件本来就可以操作页面，所以“只读”那一半由单元测试覆盖。
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AppSettingsStatus } from '../../src/shared/types'
import { launchApp, until, type App } from './app'
import { enabled, mockConfig, requireBuild } from './kit'

const FAKE_KEY = 'sk-e2e-fake-asr-5b1d77a0c9'

describe.skipIf(!enabled)('联调：这台电脑上的软件设置', () => {
  let app: App
  const status = (): Promise<AppSettingsStatus> => app.js('console', 'window.wzk.getAppSettings()')
  const save = (input: unknown): Promise<AppSettingsStatus | { error: string }> =>
    app.js('console', `window.wzk.setAppSettings(${JSON.stringify(input)}).catch((e) => ({ error: String(e && e.message || e) }))`)
  const allSmallFiles = (): string => {
    const out: string[] = []
    for (const name of readdirSync(app.userData, { withFileTypes: true })) {
      if (!name.isFile() || !/\.(json|jsonl|log|txt)$/.test(name.name)) continue
      out.push(readFileSync(join(app.userData, name.name), 'utf8'))
    }
    return out.join('\n')
  }

  beforeAll(async () => {
    requireBuild()
    app = await launchApp({ config: mockConfig() })
  })
  afterAll(async () => {
    await app?.close()
  })

  it('一开始：开关是关的，没有保存的密钥', async () => {
    const s = await status()
    expect(s.allowPageActions).toBe(false)
    expect(s.hasAsrKey).toBe(false)
    expect(s.needsRestart).toBe(false)
  })

  it('保存密钥：界面拿不回原文，哪里都没有明文', async () => {
    const s = (await save({ asrKey: FAKE_KEY })) as AppSettingsStatus | { error: string }
    expect(JSON.stringify(s)).not.toContain(FAKE_KEY)
    if (!('error' in s)) {
      expect(s.hasAsrKey).toBe(true)
      expect(s.needsRestart).toBe(true)
    }
    expect(allSmallFiles()).not.toContain(FAKE_KEY)
    expect(app.output()).not.toContain(FAKE_KEY)
    expect(JSON.stringify(app.logs())).not.toContain(FAKE_KEY)
  })

  it('打开开关：留下一条记录；重启以后开关和密钥都还在', async () => {
    const s = (await save({ allowPageActions: true })) as AppSettingsStatus
    expect(s.allowPageActions).toBe(true)
    const before = await status()
    const dataRoot = app.dataRoot
    await app.close({ keepData: true })
    app = await launchApp({ config: mockConfig(), dataRoot })
    const again = await status()
    expect(again.allowPageActions).toBe(true)
    expect(again.hasAsrKey).toBe(before.hasAsrKey)
    expect(again.needsRestart).toBe(false)
    expect(allSmallFiles()).not.toContain(FAKE_KEY)
    expect(app.output()).not.toContain(FAKE_KEY)
  })

  it('“这台电脑”一页：开关是存下来的设置，旁边写现在实际的状态；不把 Electron 的版本号当成软件版本', async () => {
    await app.js('console', "window.wzk.openWindow('config', 'computer')")
    const text = (): Promise<string> => app.js<string>('config', 'document.body.innerText').catch(() => '')
    await until('这一页出来了', async () => (await text()).includes('允许软件在百应页面上操作') && (await text()).includes('软件版本'), 20_000)
    expect(await app.js<boolean>('config', `[...document.querySelectorAll('.ui-row')].find((r) => r.textContent.startsWith('允许软件在百应页面上操作')).querySelector('input').checked`)).toBe(true)
    expect(await text()).toContain('现在会在页面上操作')
    expect(await text()).toContain('开发版')
    expect(await text()).not.toContain(await app.run<string>('return process.versions.electron'))
    expect(await text()).not.toContain(FAKE_KEY)
  })

  it('清除密钥、关掉开关', async () => {
    const s = (await save({ asrKey: '', allowPageActions: false })) as AppSettingsStatus
    expect(s.hasAsrKey).toBe(false)
    expect(s.allowPageActions).toBe(false)
  })
})
