/**
 * GitHub 上跑一组联调：node build/e2e-ci.mjs 1/3
 * 没过的测试文件单独再跑一次（一次只开一份软件）。两次都没过才算没过；重跑才过的在运行页面上留一条提醒，
 * npm run release:wait 也会说出来——同一项反复出现就不是机器慢，要查。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(import.meta.url), '../..')
const shard = process.argv[2]
if (!/^\d+\/\d+$/.test(shard ?? '')) throw new Error('用法：node build/e2e-ci.mjs 1/3')
const report = join(root, 'out-e2e', 'report.json')

function run(args, extraEnv = {}) {
  rmSync(report, { force: true })
  const cli = join(root, 'node_modules', 'vitest', 'vitest.mjs')
  const done = spawnSync(process.execPath, [cli, 'run', '--config', 'tests/e2e/vitest.config.ts', '--reporter=default', '--reporter=json', `--outputFile=${report}`, ...args], {
    cwd: root, stdio: 'inherit', env: { ...process.env, WZK_E2E: '1', ...extraEnv }
  })
  const files = existsSync(report) ? JSON.parse(readFileSync(report, 'utf8')).testResults : []
  return { ok: done.status === 0, failed: files.filter((f) => f.status !== 'passed') }
}

const first = run([`--shard=${shard}`])
if (first.ok) process.exit(0)
// 说不清是哪个文件没过（比如构建就失败了）：不重跑，直接算没过
if (first.failed.length === 0) process.exit(1)

const names = first.failed.map((f) => relative(root, f.name).replaceAll('\\', '/'))
const what = first.failed.flatMap((f) => {
  const tests = f.assertionResults.filter((t) => t.status === 'failed').map((t) => t.title)
  return (tests.length > 0 ? tests : ['启动或收尾出错']).map((t) => `${relative(root, f.name).replaceAll('\\', '/').split('/').pop()}「${t}」`)
})
console.log(`\n第一次没过：${what.join('、')}。单独再跑一次\n`)
const second = run(names, { WZK_E2E_WORKERS: '1', WZK_E2E_SKIP_BUILD: '1' })
if (second.ok) console.log(`::warning title=联调重跑才过::${what.join('、')}。反复出现就要查`)
process.exit(second.ok ? 0 : 1)
