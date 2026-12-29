import { EventEmitter } from 'node:events'
import { expect, it, vi } from 'vitest'
import { PROMPTER_SCREEN_IPC } from '@shared/prompterScreen'
import type { EngineState } from '@shared/types'
import { buildTable } from '../catalog/table'
import { pickProductCard } from './cardProduct'
import { installPrompterScreen } from './index'

vi.mock('electron', () => ({ BrowserWindow: {} }))

it('打开时取现款，产品表更新时同步，同号换款或列表矛盾时不沿用旧值', () => {
  const table = (value: string) => buildTable([
    ['货号', '商品ID', '商品名称', '颜色', '跟高（cm）', '已确认卖点', '库存'],
    ['A', '10003', '款甲', '黑', '3.5', value, '7821'],
    ['A', '10003', '款甲', '白', '4', value, '7821'],
    ['B', '10005', '款乙', '灰', '6', '', '7822']
  ])
  let data = table('透气')
  const state: Pick<EngineState, 'cart' | 'currentExplain'> = { currentExplain: { cartIndex: 3, productId: '10003' } }
  const catalog = { list: () => data.items, resolve: (q: Parameters<typeof data.resolve>[0]) => data.resolve(q, () => []) }
  const ipcMain = { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn(), removeListener: vi.fn() }
  const sender = Object.assign(new EventEmitter(), { send: vi.fn(), isDestroyed: () => false })
  const screen = installPrompterScreen({
    ipcMain,
    getObs: () => undefined,
    pickCard: () => pickProductCard({ explain: state.currentExplain, cart: state.cart, catalog, products: [], now: Date.now() })
  })
  try {
    const subscribe = ipcMain.handle.mock.calls.find(([channel]) => channel === PROMPTER_SCREEN_IPC.subscribe)![1]
    const initial = subscribe({ sender })
    expect(initial.product.details).toEqual({ 跟高: '黑 3.5 厘米；白 4 厘米', 内里: '', 鞋面: '', 鞋底: '', 卖点: '透气' })
    expect(JSON.stringify(initial)).not.toMatch(/7821|库存/)
    data = table('轻便')
    screen.refreshProduct()
    expect(sender.send).toHaveBeenLastCalledWith(PROMPTER_SCREEN_IPC.product, expect.objectContaining({ details: { ...initial.product.details, 卖点: '轻便' } }))
    state.currentExplain = { cartIndex: 3, productId: '10005' }
    screen.noteExplain(state)
    expect(screen.getState().product?.details).toEqual({ 跟高: '6 厘米', 内里: '', 鞋面: '', 鞋底: '', 卖点: '' })
    state.cart = [{ cartIndex: 3, productId: '10003', title: '款甲', explaining: true }]
    screen.noteExplain(state)
    expect(sender.send).toHaveBeenLastCalledWith(PROMPTER_SCREEN_IPC.product, null)
  } finally {
    screen.dispose()
  }
})
