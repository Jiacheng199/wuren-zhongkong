import { BaseWindow, dialog, ipcMain } from 'electron'
import { IPC } from '@shared/ipc'
import { isRecapPanel } from '../windows'
import type { RecapService } from './index'
import { createReportImports, type Parsers } from './imports'

const problem = (e: unknown) => ({
  error: e instanceof Error && /^[^\\/\r\n]{1,180}$/.test(e.message) && /[\u4e00-\u9fa5]/.test(e.message)
    ? e.message : '无法读取报表，请核对文件格式和内容。'
})

export function registerReportImports(recap: RecapService, dir: string, parsers: Parsers) {
  const imports = createReportImports(dir, recap, parsers)
  ipcMain.handle(IPC.chooseReport, async ({ sender }, id, kind) => {
    if (!isRecapPanel(sender) || typeof id !== 'string' || (kind !== 'business' && kind !== 'spend')) return null
    const options: Electron.OpenDialogOptions = {
      title: kind === 'business' ? '选择同场经营和商品报表，最多 3 份' : '选择本场千川投放报表',
      properties: kind === 'business' ? ['openFile', 'multiSelections'] : ['openFile'],
      filters: [{ name: '官方导出报表', extensions: ['csv', 'xlsx'] }],
      buttonLabel: '预览核对'
    }
    try {
      const parent = BaseWindow.getFocusedWindow()
      const result = parent?.isVisible() ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options)
      if (result.canceled || !isRecapPanel(sender)) return null
      return await imports.preview(id, kind, result.filePaths)
    } catch (e) {
      return problem(e)
    }
  })
  ipcMain.handle(IPC.finishImport, async ({ sender }, id, token, confirm) => {
    if (!isRecapPanel(sender) || typeof id !== 'string' || typeof token !== 'string' || typeof confirm !== 'boolean') return { error: '无效的导入请求。' }
    try {
      await imports.finish(id, token, confirm)
      return {}
    } catch (e) {
      return problem(e)
    }
  })
}
