import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ipcMain } from 'electron'
import { queryShopAccounts } from './accounts'
import { ACCOUNT_CHANNEL, type AccountResult } from './types'

export function registerTestAccounts(): void {
  const shopId = process.env['WZK_QIANCHUAN_TEST_SHOP_ID']
  const token = process.env['WZK_QIANCHUAN_TEST_ACCESS_TOKEN']
  delete process.env['WZK_QIANCHUAN_TEST_ACCESS_TOKEN']
  delete process.env['WZK_QIANCHUAN_TEST_SHOP_ID']
  const dev = process.env['ELECTRON_RENDERER_URL']
  if (dev && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(dev)) return
  const configUrl = dev ? `${dev}/config/index.html` : pathToFileURL(join(__dirname, '../renderer/config/index.html')).href
  ipcMain.handle(ACCOUNT_CHANNEL, (event, page: unknown): Promise<AccountResult> | AccountResult => {
    if (event.senderFrame !== event.sender.mainFrame || event.senderFrame?.url !== configUrl) {
      return { ok: false, message: '请从开播配置查询千川测试账户。' }
    }
    return queryShopAccounts(shopId, token, page)
  })
}
