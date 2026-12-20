// 只生成待上传的策略。打包、草稿和普通发布都不调用这里。
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { buildNumber, manifest, parsePolicy, validTarget } from '../src/main/updater/policy.ts'

const { GITHUB_REF, GITHUB_EVENT_NAME, GITHUB_REPOSITORY, GITHUB_RUN_ID, UPDATE_BASE_URL: base, ACTION, VERSION } = process.env
if (GITHUB_REF !== 'refs/heads/main' || GITHUB_EVENT_NAME !== 'workflow_dispatch') throw Error('仅允许从 main 手动操作')
if (buildNumber(VERSION) <= 0 || !['启用', '撤回'].includes(ACTION)) throw Error('请明确选择操作并填写正式版本号')
if (!base || !base.startsWith('https://') || !base.endsWith('/')) throw Error('正式升级地址无效')

const get = async (file) => {
  const response = await fetch(base + file, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(90000) })
  if (!response.ok) throw Error(file + ' 读取失败')
  return response
}
const revision = Number(GITHUB_RUN_ID)
let policy = { schema: 1, revision, minimum: null }
if (ACTION === '撤回') {
  const active = parsePolicy(await (await get('important-update.json')).text())
  if (active?.minimum !== VERSION || active.revision >= revision) throw Error('待撤回的版本和当前策略不一致')
} else {
  const runs = JSON.parse(execFileSync('gh', ['api', 'repos/' + GITHUB_REPOSITORY + '/actions/workflows/windows-pack.yml/runs?branch=main&per_page=100'], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }))
  const run = runs.workflow_runs.find(r => r.run_number === buildNumber(VERSION))
  if (run?.head_branch !== 'main' || run.status !== 'completed' || run.conclusion !== 'success' || !['push', 'workflow_dispatch'].includes(run.event)) {
    throw Error('找不到该版本成功结束的 main 正式打包记录')
  }
  const latest = await (await get('latest.yml')).text()
  const { version, file, sha512 } = manifest(latest)
  policy = { schema: 1, revision, minimum: VERSION, sha512 }
  if (version !== VERSION || !validTarget(policy, version, file, sha512)) throw Error('所选版本不是线上最新正式版')
  const hash = createHash('sha512')
  for await (const chunk of (await get(file)).body) hash.update(chunk)
  if (hash.digest('base64') !== sha512 || (await get(file + '.blockmap')).headers.get('content-length') === '0') throw Error('线上安装包校验失败')
  if (latest !== await (await get('latest.yml')).text()) throw Error('校验期间线上版本发生变化')
}
const text = JSON.stringify(policy)
if (!parsePolicy(text)) throw Error('策略校验失败')
writeFileSync('important-update.json', text, { flag: 'wx' })
console.log(ACTION + '重要更新 ' + VERSION + ' 的检查通过')
