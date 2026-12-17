/**
 * 打包流程里用：等同一次运行里的检查（“检查 / ……”那几项）全部通过。有一项没通过、或者等太久就报错退出，后面的上传都不做。
 * 环境变量由 GitHub Actions 提供：GITHUB_REPOSITORY、GITHUB_RUN_ID、GH_TOKEN。
 */
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

export const PREFIX = '检查 / '
/** 至少要有这几项：基本检查 1 项 + 联调两组。少了说明检查没跑全，不能当作通过 */
export const MIN_CHECKS = 3

/** 看一眼各项检查：'pass' 全过；'wait' 还没跑完；{ failed } 有没通过的 */
export function judge(jobs, prefix = PREFIX, min = MIN_CHECKS) {
  const checks = jobs.filter((j) => j.name.startsWith(prefix) && j.conclusion !== 'skipped')
  const failed = checks.filter((j) => j.status === 'completed' && j.conclusion !== 'success')
  if (failed.length > 0) return { failed: failed.map((j) => `${j.name}（${j.conclusion}）`) }
  return checks.length >= min && checks.every((j) => j.status === 'completed') ? 'pass' : 'wait'
}

async function main() {
  const { GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: run } = process.env
  if (!repo || !run) throw new Error('缺少 GITHUB_REPOSITORY / GITHUB_RUN_ID')
  const startedAt = Date.now()
  let errors = 0
  while (Date.now() - startedAt < 20 * 60_000) {
    let verdict = 'wait'
    try {
      const out = execFileSync('gh', ['api', `repos/${repo}/actions/runs/${run}/jobs?per_page=100&filter=latest`], { encoding: 'utf8' })
      verdict = judge(JSON.parse(out).jobs)
      errors = 0
    } catch (error) {
      // 偶尔读不到就再试；一直读不到不能当作通过
      if (++errors >= 10) throw error
    }
    if (verdict === 'pass') return console.log(`检查全部通过（等了 ${Math.round((Date.now() - startedAt) / 1000)} 秒）`)
    if (typeof verdict === 'object') throw new Error(`检查没通过，不上线：${verdict.failed.join('、')}`)
    await new Promise((r) => setTimeout(r, 5000))
  }
  throw new Error('等了 20 分钟检查还没跑完，不上线')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`::error::${error.message}`)
    process.exitCode = 1
  })
}
