import { ipcRenderer } from 'electron'
import type { TabState } from '../shared/webTabs'

window.addEventListener('DOMContentLoaded', () => {
  const button = (name: string) => document.getElementById(name) as HTMLButtonElement
  const list = document.getElementById('tabs')!
  let active = 0
  function mark(element: HTMLElement, selected: boolean) {
    if (selected) element.setAttribute('aria-current', 'page')
    else element.removeAttribute('aria-current')
  }
  const all = document.getElementById('all') as HTMLSelectElement
  function fit() {
    const tabs = Array.from(list.children) as HTMLElement[]
    all.hidden = true
    all.hidden = list.clientWidth >= tabs.length * 112
    const count = Math.max(1, Math.floor(list.clientWidth / 112))
    const start = Math.max(0, tabs.findIndex(t => t.id === String(active)) + 1 - count)
    tabs.forEach((item, i) => { item.hidden = i < start || i >= start + count })
  }
  window.addEventListener('resize', fit)
  const command = (action: string, id = active) => ipcRenderer.send('tabs:command', action, id)
  for (const action of ['back','forward','reload']) button(action).onclick = () => command(action)
  button('home').onclick = () => command('select', 0)
  all.onchange = () => {
    command('select', Number(all.value))
    all.selectedIndex = -1
  }
  ipcRenderer.on('tabs:state', (_, state: TabState) => {
    const browse = button('browse')
    const original = state.active === 0
    document.getElementById('check')!.hidden = !state.prompt
    button('compare').textContent = original ? '查看浏览页' : '查看原页'
    button('compare').onclick = () => command('select', original ? state.browse : 0)
    button('confirm').value = String(state.prompt)
    button('confirm').onclick = () => command('confirm', state.prompt)
    button('cancel').onclick = () => command('cancel', state.prompt)
    browse.hidden = !!state.prompt || (!state.browse && (!state.canBrowse || !original))
    browse.dataset.status = !state.browse || original ? '' : state.status
    browse.title = !state.browse ? '原页留在后台，打开独立直播浏览页' :
      original ? '回到直播浏览页，保留原页输入' : '查看原页，停止后台操作'
    browse.textContent = !state.browse ? '后台运行' : original ? '返回浏览页' :
      ({confirmable:'待确认同场',checking:'核验中',ready:'后台就绪',paused:'已暂停'})[state.status] + ' · 查看原页'
    browse.onclick = () => state.browse ? command('select', original ? state.browse : 0) : command('browse')
    button('back').disabled = !state.back
    button('forward').disabled = !state.forward
    mark(button('home'), !state.active && !state.away)
    document.getElementById('notice')!.textContent = state.notice
    const ids = new Set(state.tabs.map(t => String(t.id)))
    for (const item of Array.from(list.children)) if (!ids.has(item.id)) item.remove()
    for (const {id,title} of state.tabs) {
      let item = document.getElementById(String(id))
      if (!item) {
        item = document.createElement('div')
        item.id = String(id)
        item.className = 'tab'
        const toggle = document.createElement('button')
        toggle.append(document.createElement('span'))
        toggle.onclick = () => command('select', id)
        const close = document.createElement('button')
        close.textContent = '×'
        close.onclick = () => command('close', id)
        item.append(toggle, close)
        list.append(item)
      }
      item.title = title
      item.querySelector('span')!.textContent = title
      item.lastElementChild!.setAttribute('aria-label', '关闭 ' + title)
      mark(item, id === state.active)
    }
    all.replaceChildren(...state.tabs.map(t => new Option(t.title, String(t.id))))
    all.selectedIndex = -1
    active = state.active
    fit()
  })
})
