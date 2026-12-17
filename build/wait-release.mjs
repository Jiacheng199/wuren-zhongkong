/**
 * 推送 main 之后等新版上线：npm run release:wait [提交号]
 * 一上传到在线升级地址就告诉你，不等后面的草稿 Release。需要本机登录过 gh。
 */
import { execFileSync } from 'node:child_process'

const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8' }).trim()
const UPLOAD = '上传到阿里云 OSS（在线升级）'
const sha = execFileSync('git', ['rev-parse', process.argv[2] ?? 'origin/main'], { encoding: 'utf8' }).trim()
const repo = gh('repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner')
const startedAt = Date.now()
let last = ''

while (Date.now() - startedAt < 30 * 60_000) {
  let run, jobs
  try {
    run = JSON.parse(gh('api', `repos/${repo}/actions/workflows/windows-pack.yml/runs?head_sha=${sha}&per_page=1`)).workflow_runs[0]
    jobs = run ? JSON.parse(gh('api', `repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`)).jobs : []
  } catch {
    jobs = [] // 偶尔连不上，下一轮再看
  }
  const steps = jobs.flatMap((j) => (j.steps ?? []).map((s) => ({ ...s, job: j.name })))
  if (steps.find((s) => s.name === UPLOAD)?.conclusion === 'success') {
    const base = gh('variable', 'get', 'UPDATE_BASE_URL', '--repo', repo)
    const version = (await (await fetch(`${base}latest.yml`, { cache: 'no-store' })).text()).match(/^version: (.+)$/m)?.[1]?.trim()
    const expected = `0.1.${run.run_number}`
    if (version !== expected) {
      console.error(`已上传，但线上是 ${version}，不是 ${expected}（可能又有更新的版本）`)
      process.exit(1)
    }
    console.log(`${version} 已上线（从打包开始 ${Math.round((Date.now() - Date.parse(run.created_at)) / 1000)} 秒）：${run.html_url}`)
    process.exit(0)
  }
  const bad = jobs.filter((j) => j.status === 'completed' && !['success', 'skipped'].includes(j.conclusion))
  if (bad.length > 0 || run?.status === 'completed') {
    console.error(`没有上线：${bad.map((j) => `${j.name}（${j.conclusion}）`).join('、') || run.conclusion}：${run.html_url}`)
    process.exit(1)
  }
  const doing = jobs.map((j) => `${j.name}：${j.status === 'completed' ? '通过' : ((j.steps ?? []).find((s) => s.status === 'in_progress')?.name ?? j.status)}`).join('；')
  if (doing !== last) console.log(doing || '等 GitHub 开始')
  last = doing
  await new Promise((r) => setTimeout(r, 10_000))
}
console.error('等了 30 分钟还没上线')
process.exit(1)
