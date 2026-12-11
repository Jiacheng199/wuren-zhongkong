import { createRequire } from 'node:module'
import { buildApp } from './app'

/** 所有联调测试开始前做一次：准备好 Electron 程序、构建软件 */
export default function setup(): void {
  if (process.env['WZK_E2E'] !== '1') return
  // Electron 的程序文件是第一次用到时才下载的（npm ci 之后还没有）。在这里先取一次，
  // 免得几个测试文件同时去下载、互相删对方下到一半的文件（Windows 上会报“拒绝访问”）
  createRequire(import.meta.url)('electron')
  buildApp()
}
