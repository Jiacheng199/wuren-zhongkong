import { buildApp } from './app'

/** 所有联调测试开始前构建一次 */
export default function setup(): void {
  if (process.env['WZK_E2E'] === '1') buildApp()
}
