/**
 * 脚本模板存在哪：现在先放在配置窗口的 localStorage 里（存在 userData，重启还在）。
 * window.wzk 还没有模板的通道；集成时加上 config:listTemplates 等通道后，只改这个文件。
 */
import { parseTemplates, type ScriptTemplate } from './logic'

const KEY = 'wzk.scriptTemplates.v1'

export function loadTemplates(): ScriptTemplate[] {
  return parseTemplates(localStorage.getItem(KEY))
}

export function saveTemplate(tpl: ScriptTemplate): ScriptTemplate[] {
  const list = [tpl, ...loadTemplates()]
  localStorage.setItem(KEY, JSON.stringify(list))
  return list
}

export function deleteTemplate(id: string): ScriptTemplate[] {
  const list = loadTemplates().filter((t) => t.id !== id)
  localStorage.setItem(KEY, JSON.stringify(list))
  return list
}
