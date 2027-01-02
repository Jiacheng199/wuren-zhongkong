import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dialog, type IpcMainInvokeEvent } from 'electron'
import { IPC } from '@shared/ipc'
import { sentinelOrigin } from '@shared/liveRoi'
import type { MainWindow } from '../windows'
import type { PageSnapshotEx } from '../../preload/page/protocol'
import { createRoiMonitor } from './roiMonitor'
import { createSentinelSession } from './sentinel'

function savedOrigin(file: string) {
  try {
    if (statSync(file).size <= 300) return sentinelOrigin(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

export function installConsoleRoi(
  main: MainWindow,
  dir: string,
  liveStart: () => number | undefined,
  currentRoom: (after: number) => string | undefined
) {
  const wc = main.console.webContents
  const file = join(dir, 'sentinel-origin.txt')
  const staff = createSentinelSession()
  const monitor = createRoiMonitor({
    read: staff.read,
    onChange(view) {
      if (!wc.isDestroyed()) wc.send(IPC.liveRoiChanged, view)
    }
  })
  let origin = savedOrigin(file)
  let confirming = false
  let onPage = false
  let identity: PageSnapshotEx['observedIdentity']
  let live: number | undefined
  let enteredAt = 0

  function step() {
    const start = onPage ? liveStart() : undefined
    const now = Date.now()
    if (live !== start) {
      live = start
      enteredAt = now
    }
    const room = origin && live !== undefined ? currentRoom(Math.max(enteredAt, now - 60_000)) : undefined
    const matched = !identity?.room || identity.room === room
    monitor.step(origin, live, matched ? room : undefined, staff.ready)
  }

  const fromConsole = (e: IpcMainInvokeEvent) => !wc.isDestroyed() && e.senderFrame === wc.mainFrame
  wc.ipc.handle(IPC.liveRoiGet, (e) => {
    if (!fromConsole(e)) return { status: 'off' }
    step()
    return monitor.get()
  })
  wc.ipc.handle(IPC.liveRoiConnect, async (e, raw?: unknown) => {
    if (!fromConsole(e) || confirming) return false
    try {
      if (raw === null) {
        rmSync(file, { force: true })
        origin = undefined
        staff.dispose()
        monitor.reset()
        return true
      }
      const address = raw === undefined ? origin : typeof raw === 'string' && sentinelOrigin(raw)
      if (!address || (origin && origin !== address)) return false
      confirming = true
      const { response } = await dialog.showMessageBox(main.window, {
        type: 'question', buttons: ['取消', '继续登录'], defaultId: 0, cancelId: 0,
        message: '确认这是公司的千川哨兵地址吗？',
        detail: address + '\n只读取本场投放数据。这台电脑仅保存站点地址，重启软件后需重新登录。'
      })
      if (response !== 1 || !fromConsole(e)) return false
      if (!origin) {
        writeFileSync(file + '.tmp', address, { mode: 0o600 })
        renameSync(file + '.tmp', file)
        origin = address
      }
      monitor.reset()
      staff.login(address, () => {
        monitor.reset()
        step()
      })
      step()
      return true
    } catch {
      return false
    } finally {
      confirming = false
    }
  })

  wc.once('destroyed', () => {
    origin = undefined
    staff.dispose()
    monitor.reset()
  })
  return {
    step,
    setLivePage(value: boolean, current?: PageSnapshotEx['observedIdentity']) {
      const next = value ? current : undefined
      if (onPage === value && next?.account === identity?.account && next?.shop === identity?.shop && next?.room === identity?.room) return
      identity = next
      onPage = value
      enteredAt = Date.now()
      step()
    }
  }
}
