// @vitest-environment jsdom
/** 面板和状态小组件在真实 DOM 里渲染：没接口不报错、密钥只进不出、打开要二次确认、测试上传显示结果 */
import { act, createElement as h, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WzkBackupApi } from '../../main/backup/preloadApi'
import type { BackupSettingsInput, BackupSettingsStatus, BackupStatus } from '../../main/backup/types'
import { BackupPanel } from './BackupPanel'
import { BackupStatusBadge } from './BackupStatusBadge'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const SECRET = 'PanelTestSecret0123456789'
const baseSettings: BackupSettingsStatus = {
  enabled: false,
  region: '',
  endpoint: '',
  bucket: '',
  prefix: 'wzk-backup',
  deviceName: 'DESKTOP-TEST',
  deviceNameCustom: false,
  hasAccessKeyId: false,
  hasAccessKeySecret: false,
  canStoreKey: true,
  configured: false
}
const filled: BackupSettingsStatus = { ...baseSettings, region: 'cn-test', endpoint: 'oss-cn-test.aliyuncs.com', bucket: 'test-bucket', hasAccessKeyId: true, hasAccessKeySecret: true, configured: true }
const baseStatus: BackupStatus = { phase: 'off', live: false, queuedBytes: 0, queuedChunks: 0, failures: 0, droppedBytes: 0 }

interface Fake extends WzkBackupApi {
  saved: BackupSettingsInput[]
  push(status: BackupStatus): void
}

function fakeApi(initial: BackupSettingsStatus, status: BackupStatus = baseStatus): Fake {
  let current = initial
  let listener: ((s: BackupStatus) => void) | undefined
  const saved: BackupSettingsInput[] = []
  return {
    saved,
    push: (s) => listener?.(s),
    getSettings: vi.fn(async () => current),
    setSettings: vi.fn(async (input: BackupSettingsInput) => {
      saved.push(input)
      if (input.bucket === 'Bad_Bucket') throw new Error("Error invoking remote method 'backup:setSettings': Error: 桶名不对：只能有小写字母、数字和短横线")
      current = {
        ...current,
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.endpoint !== undefined ? { region: input.endpoint, endpoint: `oss-${input.endpoint}.aliyuncs.com` } : {}),
        ...(input.bucket !== undefined ? { bucket: input.bucket } : {}),
        ...(input.accessKeyId !== undefined ? { hasAccessKeyId: input.accessKeyId !== '' } : {}),
        ...(input.accessKeySecret !== undefined ? { hasAccessKeySecret: input.accessKeySecret !== '' } : {})
      }
      return current
    }),
    testUpload: vi.fn(async () => ({ ok: true, message: '测试通过：在桶 test-bucket 的 wzk-backup/连接测试/DESKTOP-TEST.txt 里写了一行。', ms: 120 })),
    getStatus: vi.fn(async () => status),
    onStatus: (l) => {
      listener = l
      l(status)
      return () => {
        listener = undefined
      }
    }
  }
}

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  delete (window as { wzkBackup?: unknown }).wzkBackup
})
const render = async (el: ReactElement): Promise<void> => {
  await act(async () => {
    root.render(el)
  })
  await act(async () => undefined)
}
const button = (text: string): HTMLButtonElement => {
  const b = [...host.querySelectorAll('button')].find((x) => x.textContent?.trim() === text)
  if (!b) throw new Error(`没找到按钮：${text}`)
  return b
}
const click = async (el: Element): Promise<void> => {
  await act(async () => {
    ;(el as HTMLElement).click()
  })
  await act(async () => undefined)
}
const type = async (input: HTMLInputElement, value: string): Promise<void> => {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
/** “连接设置”折叠块：没填全时本来就开着，填全了要点开 */
const open = async (): Promise<void> => {
  const head = host.querySelector('.ui-fold-head')!
  if (head.getAttribute('aria-expanded') !== 'true') await click(head)
}

describe('没有 window.wzkBackup', () => {
  it('面板和小组件都不显示、不报错', async () => {
    await render(h('div', null, h(BackupPanel), h(BackupStatusBadge)))
    expect(host.textContent).toBe('')
  })
})

describe('云端备份面板', () => {
  it('没填全：只说“没开”，连接设置默认展开，写着还差什么；有建议', async () => {
    window.wzkBackup = fakeApi(baseSettings)
    await render(h(BackupPanel))
    expect(host.textContent).toContain('没开')
    expect(host.querySelector('.ui-fold-head')!.getAttribute('aria-expanded')).toBe('true')
    expect(host.textContent).toContain('还没填：地域、桶名、AccessKey ID、AccessKey Secret')
    expect(host.textContent).toContain('单独建一个私有的桶')
    expect(host.textContent).toContain('RAM 子账号')
    expect(host.textContent).toContain('wzk-backup/日期/DESKTOP-TEST/开播时间/')
    expect(button('测试上传').disabled).toBe(true)
  })

  it('填全了：连接设置收起来，开关、状态、上次成功时间和出错原因一直看得到', async () => {
    window.wzkBackup = fakeApi({ ...filled, enabled: true }, { ...baseStatus, phase: 'catchingUp', live: true, lastSuccessAt: new Date().setHours(0, 0, 5, 0), queuedBytes: 4096, queuedChunks: 2, lastError: '连不上阿里云 OSS' })
    await render(h(BackupPanel))
    expect(host.querySelector('.ui-fold-head')!.getAttribute('aria-expanded')).toBe('false')
    expect(host.querySelector('#backup-bucket')).toBeNull()
    for (const t of ['已填好：test-bucket（cn-test）', '上次成功00:00:05', '出错原因连不上阿里云 OSS', '4.0 KB 还在这台电脑上']) expect(host.textContent).toContain(t)
  })

  it('没填全时勾开关：不保存，提示先填', async () => {
    const api = fakeApi(baseSettings)
    window.wzkBackup = api
    await render(h(BackupPanel))
    await open()
    await click(host.querySelector('input[type="checkbox"]')!)
    expect(api.saved).toEqual([])
    expect(host.textContent).toContain('先填好下面的连接设置')
    expect(host.querySelector('[role="alertdialog"]')).toBeNull()
  })

  it('填地域和桶名：只提交改过的项；主进程说不对就显示原因', async () => {
    const api = fakeApi(baseSettings)
    window.wzkBackup = api
    await render(h(BackupPanel))
    await open()
    await type(host.querySelector('#backup-endpoint')!, 'cn-test')
    await type(host.querySelector('#backup-bucket')!, 'test-bucket')
    expect(host.textContent).toContain('改了还没保存')
    await click(button('保存这几项'))
    expect(api.saved).toEqual([{ endpoint: 'cn-test', bucket: 'test-bucket' }])
    expect(host.textContent).toContain('已保存')
    expect(host.textContent).toContain('访问域名 oss-cn-test.aliyuncs.com')

    await type(host.querySelector('#backup-bucket')!, 'Bad_Bucket')
    await click(button('保存这几项'))
    expect(host.textContent).toContain('桶名不对：只能有小写字母、数字和短横线')
    expect(host.textContent).not.toContain('Error invoking')
  })

  it('密钥只进不出：填的时候是密码框，保存后只显示“已填写”，页面上找不到原文', async () => {
    const api = fakeApi({ ...baseSettings, region: 'cn-test', endpoint: 'oss-cn-test.aliyuncs.com', bucket: 'test-bucket', hasAccessKeyId: true })
    window.wzkBackup = api
    await render(h(BackupPanel))
    await open()
    await click(button('填写'))
    const input = host.querySelector('input[aria-label="AccessKey Secret"]') as HTMLInputElement
    expect(input.type).toBe('password')
    await type(input, `  ${SECRET} `)
    await click(button('保存密钥'))
    expect(api.saved).toEqual([{ accessKeySecret: SECRET }])
    expect(host.querySelector('input[type="password"]')).toBeNull()
    expect(host.innerHTML).not.toContain(SECRET)
    expect(host.textContent).toContain('已保存 AccessKey Secret')
    expect([...host.querySelectorAll('.cp-ok')].filter((e) => e.textContent === '已填写').length).toBe(2)
  })

  it('打开开关要二次确认，写明会上传什么、不会上传什么；取消就不开', async () => {
    const api = fakeApi(filled)
    window.wzkBackup = api
    await render(h(BackupPanel))
    await open()
    await click(host.querySelector('input[type="checkbox"]')!)
    const dialog = host.querySelector('[role="alertdialog"]')!
    expect(dialog.textContent).toContain('打开云端备份？')
    expect(dialog.textContent).toContain('test-bucket')
    expect(dialog.textContent).toContain('话术记录：主播说的每句话的文字')
    expect(dialog.textContent).toContain('观众的评论（含昵称）')
    expect(dialog.textContent).toContain('不会上传：任何密钥、账号密码、Cookie 和登录信息；直播的声音')
    await click(button('取消'))
    expect(api.saved).toEqual([])
    expect(host.querySelector('[role="alertdialog"]')).toBeNull()

    await click(host.querySelector('input[type="checkbox"]')!)
    await click(button('确认打开'))
    expect(api.saved).toEqual([{ enabled: true }])
    expect((host.querySelector('input[type="checkbox"]') as HTMLInputElement).checked).toBe(true)
  })

  it('关掉不用确认', async () => {
    const api = fakeApi({ ...filled, enabled: true }, { ...baseStatus, phase: 'idle' })
    window.wzkBackup = api
    await render(h(BackupPanel))
    await open()
    await click(host.querySelector('input[type="checkbox"]')!)
    expect(api.saved).toEqual([{ enabled: false }])
    expect(host.textContent).toContain('已关闭云端备份')
  })

  it('测试上传：显示结果', async () => {
    const api = fakeApi(filled)
    window.wzkBackup = api
    await render(h(BackupPanel))
    await open()
    await click(button('测试上传'))
    expect(api.testUpload).toHaveBeenCalledTimes(1)
    expect(host.textContent).toContain('测试通过：在桶 test-bucket 的 wzk-backup/连接测试/DESKTOP-TEST.txt 里写了一行。（用了 120 毫秒）')
  })

  it('开着但失败：不用展开就看得到原因（包括桶公开可读）；状态变了跟着变', async () => {
    const api = fakeApi({ ...filled, enabled: true }, { ...baseStatus, phase: 'failed', live: true, failures: 4, lastError: '备份位置是公开可读的：不用密钥也能读到里面的文件。已经停止上传。' })
    window.wzkBackup = api
    await render(h(BackupPanel))
    expect(host.querySelector('dd.cp-error')).not.toBeNull()
    expect(host.textContent).toContain('备份位置是公开可读的')
    await act(async () => api.push({ ...baseStatus, phase: 'backingUp', live: true, lastSuccessAt: Date.now() }))
    expect(host.textContent).toContain('正在备份')
    expect(host.querySelector('dd.cp-error')).toBeNull()
  })

  it('测试上传发现桶公开可读：原因照实显示成错误', async () => {
    const api = fakeApi(filled)
    api.testUpload = vi.fn(async () => ({ ok: false, message: '传上去了，但是这个位置公开可读' }))
    window.wzkBackup = api
    await render(h(BackupPanel))
    await open()
    await click(button('测试上传'))
    expect(host.querySelector('p.cp-error')!.textContent).toContain('公开可读')
  })

  it('存密钥时，地域和桶名里没保存的修改还在；存完告诉外面一声', async () => {
    window.wzkBackup = fakeApi(baseSettings)
    const onSaved = vi.fn()
    await render(h(BackupPanel, { onSaved }))
    await type(host.querySelector('#backup-bucket')!, 'half-typed')
    await click(button('填写'))
    await type(host.querySelector('input[type="password"]')!, SECRET)
    await click(button('保存密钥'))
    expect((host.querySelector('#backup-bucket') as HTMLInputElement).value).toBe('half-typed')
    expect(onSaved).toHaveBeenCalledTimes(1)
  })

  it('这台电脑不能加密保存：不给填密钥，说明原因', async () => {
    window.wzkBackup = fakeApi({ ...baseSettings, canStoreKey: false })
    await render(h(BackupPanel))
    await open()
    expect(host.textContent).toContain('这台电脑不能加密保存密钥')
    expect([...host.querySelectorAll('button')].some((b) => b.textContent?.trim() === '填写')).toBe(false)
  })
})

describe('状态小组件', () => {
  it('显示现在的状态，状态变了跟着变；鼠标停上去有详情', async () => {
    const api = fakeApi(filled, { ...baseStatus, phase: 'off' })
    window.wzkBackup = api
    await render(h(BackupStatusBadge))
    const badge = (): HTMLElement => host.querySelector('.bk-badge') as HTMLElement
    expect(badge().textContent).toBe('云备份：没开')
    await act(async () => api.push({ ...baseStatus, phase: 'catchingUp', live: true, queuedBytes: 4096, queuedChunks: 3, failures: 1, lastError: '连不上阿里云 OSS' }))
    expect(badge().textContent).toBe('云备份：断线补传中 · 排队 4.0 KB')
    expect(badge().className).toContain('bk-warn')
    expect(badge().title).toContain('连不上阿里云 OSS')
    await act(async () => api.push({ ...baseStatus, phase: 'failed', live: true, failures: 3, lastError: '没有权限' }))
    expect(badge().className).toContain('bk-error')
    expect(badge().title).toContain('没有权限')
  })

  it('传了 onClick 就是个按钮', async () => {
    window.wzkBackup = fakeApi(filled)
    const onClick = vi.fn()
    await render(h(BackupStatusBadge, { onClick }))
    await click(host.querySelector('button.bk-badge')!)
    expect(onClick).toHaveBeenCalledTimes(1)
  })
})
