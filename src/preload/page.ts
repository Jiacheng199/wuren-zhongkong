/**
 * 页面适配层：只在内置浏览器里的百应中控台 / 抖店后台页面运行。
 * 骨架里只上报“页面已就绪”。D 路会补上：按规则读页面、找元素位置、发现人工点击。
 * 约定见 @shared/adapter。只读页面、不调用 element.click()；点击由主进程按坐标发出。
 */
import { ipcRenderer } from 'electron'
import { PAGE_EVENTS } from '@shared/adapter'

window.addEventListener('DOMContentLoaded', () => {
  ipcRenderer.send(PAGE_EVENTS.ready, { url: location.href, title: document.title })
})
