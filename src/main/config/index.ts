/**
 * 本场配置（F0）：存盘、商品表导入。
 * 不传参数时存在 electron 的 userData 目录；文件选择框和导入结果提示用 electron 的 dialog。
 */
import { app, BaseWindow, dialog } from 'electron'
import { formatIssue } from './products'
import { createFileConfigStore, PRODUCT_FILE_EXTENSIONS, type ConfigStore, type ImportReport } from './store'

export type { ConfigStore, ImportReport } from './store'
export { defaultConfig } from './sanitize'

const MAX_LISTED = 40

async function pickProductFile(): Promise<string | null> {
  // 开播配置在主窗口里（CLAUDE.md 第 31 条），主窗口是 BaseWindow
  const parent = BaseWindow.getFocusedWindow()
  const opts: Electron.OpenDialogOptions = {
    title: '选择商品表',
    buttonLabel: '导入',
    properties: ['openFile'],
    filters: [{ name: '商品表（CSV / Excel）', extensions: PRODUCT_FILE_EXTENSIONS }]
  }
  const r = parent ? await dialog.showOpenDialog(parent, opts) : await dialog.showOpenDialog(opts)
  return r.canceled ? null : (r.filePaths[0] ?? null)
}

async function reportImport(report: ImportReport): Promise<void> {
  if (report.ok && !report.warnings.length) return
  const issues = report.ok ? report.warnings : report.errors
  const lines = issues.slice(0, MAX_LISTED).map(formatIssue)
  if (issues.length > MAX_LISTED) lines.push(`……还有 ${issues.length - MAX_LISTED} 处`)
  const opts: Electron.MessageBoxOptions = report.ok
    ? { type: 'info', title: '商品表已导入', message: `已导入 ${report.count} 个商品，有几处提醒：`, detail: lines.join('\n') }
    : { type: 'error', title: '商品表没有导入', message: `商品表有 ${report.errors.length} 处错误，改好后重新导入（这次一个都没导入）`, detail: lines.join('\n') }
  // 开播配置在主窗口里（CLAUDE.md 第 31 条），主窗口是 BaseWindow
  const parent = BaseWindow.getFocusedWindow()
  if (parent) await dialog.showMessageBox(parent, opts)
  else await dialog.showMessageBox(opts)
}

/** dir：存盘目录，默认 electron 的 userData */
export function createConfigStore(dir?: string): ConfigStore {
  return createFileConfigStore({
    dir: dir ?? (() => app.getPath('userData')),
    // 自动档 2026-12-14 起放开（CLAUDE.md 第 17 条）：运营选了“自动”就照存，不再降成“确认”
    allowAuto: true,
    pickProductFile,
    reportImport,
    onLoadProblems: (problems) => console.warn('[config] 读配置时修正了：\n' + problems.join('\n'))
  })
}
