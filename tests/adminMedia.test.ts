import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import { afterEach, expect, it, vi } from 'vitest'

const html = readFileSync('admin/index.html', 'utf8')
const js = readFileSync('admin/admin.js', 'utf8')
const library = { state: 'ready', folder: '/样例/货号素材', files: 8, bytes: 1024 ** 3, scannedAt: 1234 }
const snapshot = { revision: '1', usage: [], alerts: [], knowledge: '已保存' }
let dom: JSDOM
afterEach(() => dom.window.close())

async function openAdmin(list: Record<string, unknown>) {
  dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'outside-only' })
  const { window } = dom
  const { document } = window
  const calls: unknown[] = []
  const replies: Record<string, unknown> = { list: { devices: [], ...list } }
  window.fetch = async (_, options) => {
    const payload = JSON.parse(String(options?.body))
    calls.push(payload)
    return Response.json(replies[payload.action])
  }
  let refresh!: () => Promise<void>
  window.setInterval = (callback) => { refresh = callback as typeof refresh; return 1 }
  window.eval(js)
  await vi.waitFor(() => expect(document.getElementById('network')?.textContent).toContain('台在线'))
  const media = document.getElementById('mediaBar')!
  const button = (label: string) => Array.from(media.querySelectorAll('button')).find(b => b.textContent === label)!
  return { button, calls, replies, media, document, refresh }
}

it('未添加设备也能选文件夹，取消保留原目录，扫描失败可恢复', async () => {
  const { button, calls, replies, media } = await openAdmin({ mediaLibrary: { state: 'unset', folder: '', files: 0, bytes: 0 } })
  expect(media?.textContent).toContain('素材管理')
  expect(button('重新扫描').disabled).toBe(true)
  replies.chooseMediaFolder = { mediaLibrary: library }
  button('选择文件夹').click()
  await vi.waitFor(() => expect(media.textContent).toContain(library.folder))
  expect(calls[1]).toEqual({ action: 'chooseMediaFolder' })
  expect(media.textContent).toMatch(/8 个文件.*1(\.0)? GB/)
  replies.chooseMediaFolder = { cancelled: true }
  button('选择文件夹').click()
  await vi.waitFor(() => expect(button('选择文件夹').disabled).toBe(false))
  expect(media.textContent).toContain(library.folder)
  replies.rescanMedia = { mediaLibrary: { ...library, state: 'unavailable', error: '磁盘已断开' } }
  button('重新扫描').click()
  await vi.waitFor(() => expect(media.textContent).toContain('磁盘已断开'))
  expect(calls.at(-1)).toEqual({ action: 'rescanMedia' })
  replies.rescanMedia = { mediaLibrary: library }
  button('重新扫描').click()
  await vi.waitFor(() => expect(media.textContent).not.toContain('磁盘已断开'))
})

it('各机显示当前可用文件、进度及错误，重试发给离线的那台，刷新不覆盖未下发的配置', async () => {
  const device = (id: string, online: boolean, mediaSync?: unknown) => ({ id, name: id, online, seen: 1, data: { ...snapshot, mediaSync } })
  const downloading = { phase: 'downloading', done: 650, total: 1000, files: 3, bytes: 100 }
  const devices = [
    device('主机', true, downloading),
    device('备用机', false, downloading),
    device('旧版', true),
    device('本地', true, { phase: 'local', files: 0, bytes: 0 }),
    device('<img>', true, { phase: 'error', error: '缓存空间不足，请清理磁盘后重试', files: 2, bytes: 10 })
  ]
  const { media, calls, replies, document, refresh } = await openAdmin({ mediaLibrary: library, devices })
  expect(media?.querySelectorAll('progress')).toHaveLength(1)
  expect(media.textContent).toMatch(/65%.*650.*1000/s)
  expect(media.textContent).toMatch(/备用机.*离线.*已缓存 3 个文件/s)
  expect(media.textContent).toContain('升级')
  expect(media.textContent).toContain('本地文件夹')
  expect(media.textContent).toContain('缓存空间不足，请清理磁盘后重试')
  expect(media.querySelector('img')).toBeNull()
  replies.retryMedia = { ok: true, queued: true }
  const retry = media.querySelector<HTMLButtonElement>('button[aria-label*="备用机"]')!
  retry.focus()
  await refresh()
  expect(document.activeElement).toBe(retry)
  retry.click()
  await vi.waitFor(() => expect(media.textContent).toContain('上线后'))
  expect(calls.at(-1)).toEqual({ action: 'retryMedia', id: '备用机' })
  const input = document.querySelector('textarea')!
  input.focus()
  input.value = '未下发'
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  devices[0]!.data.revision = '2'
  downloading.done = 900
  await refresh()
  expect(media.textContent).toContain('90%')
  expect(input.value).toBe('未下发')
  expect(document.activeElement).toBe(input)
})

it('设备再次上线后更新缓存状态，不再显示排队提示。选目录失败仍可重试', async () => {
  const device = { id: 'a', name: '一号', seen: 1, online: false, data: { ...snapshot, mediaSync: { phase: 'ready', files: 1, bytes: 128 } } }
  const { button, replies, media, refresh } = await openAdmin({ mediaLibrary: library, devices: [device] })
  replies.retryMedia = { ok: true, queued: true }
  button('重新同步').click()
  await vi.waitFor(() => expect(media.textContent).toContain('上线后'))
  device.online = true
  device.data.mediaSync.files = 2
  await refresh()
  expect(media.textContent).toContain('已缓存 2 个文件')
  expect(media.textContent).not.toContain('上线后')
  replies.chooseMediaFolder = { error: '无法访问该文件夹' }
  button('选择文件夹').click()
  await vi.waitFor(() => expect(media.textContent).toContain('无法访问该文件夹'))
  expect(button('选择文件夹').disabled).toBe(false)
  expect(button('重新扫描').disabled).toBe(false)
  expect(media.textContent).toContain(library.folder)
})
