/**
 * 合并前在本机跑全部检查：npm run verify
 * 先同时跑类型检查和单元测试；过了再同时跑冒烟和联调（都只对假页面）。
 * 不改写 out/ 里正在用的程序：联调构建到 out-e2e/，冒烟构建到 out/smoke/。语音、模型这些密钥不带进测试。
 */
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(import.meta.url), '../..')
const logs = join(root, 'out-e2e', 'verify-logs')
mkdirSync(logs, { recursive: true })

const env = { ...process.env }
for (const key of ['DASHSCOPE_API_KEY', 'WZK_ASR_URL', 'WZK_ALLOW_REAL_CLICKS', 'WZK_PROBE', 'WZK_LLM_URL', 'WZK_LLM_MODEL', 'WZK_LLM_KEY', 'WZK_PAGE_WINDOW']) delete env[key]
// 联调每个文件各开一份软件：核多就多开几份
env.WZK_E2E_WORKERS ??= String(Math.min(5, Math.max(3, Math.floor(availableParallelism() / 2))))

const seconds = (from) => `${Math.round((Date.now() - from) / 1000)} 秒`
const plain = (text) => text.replace(/\x1b\[[0-9;]*m/g, '')

function run(name, script) {
  const from = Date.now()
  return new Promise((done) => {
    const child = spawn('npm', ['run', '-s', script], { cwd: root, env, shell: process.platform === 'win32', stdio: ['ignore', 'pipe', 'pipe'] })
    const chunks = []
    child.stdout.on('data', (c) => chunks.push(c))
    child.stderr.on('data', (c) => chunks.push(c))
    child.on('error', (error) => chunks.push(Buffer.from(String(error))))
    child.on('close', (code) => {
      const text = plain(Buffer.concat(chunks).toString('utf8'))
      const file = join(logs, `${script.replace(':', '-')}.log`)
      writeFileSync(file, text)
      const count = text.match(/^\s*Tests\s+(.+)$/m)?.[1] ?? ''
      console.log(`${code === 0 ? '通过' : '没过'}  ${name}  ${seconds(from)}  ${count}`)
      if (code !== 0) {
        const bad = text.split('\n').filter((l) => /^\s*×|AssertionError|error TS|^Error:/.test(l)).slice(0, 20)
        console.log((bad.length > 0 ? bad : text.split('\n').slice(-20)).join('\n'))
        console.log(`完整输出：${file}`)
      }
      done(code === 0)
    })
  })
}

const startedAt = Date.now()
const stages = [
  [['类型检查', 'typecheck'], ['单元测试', 'test']],
  [['冒烟', 'test:smoke'], ['联调', 'test:e2e']]
]
let ok = true
for (const stage of stages) {
  const results = await Promise.all(stage.map(([name, script]) => run(name, script)))
  ok = results.every(Boolean)
  if (!ok) {
    if (stage.some(([, s]) => s === 'test:smoke') && !results[0]) console.log('只重跑没过的冒烟：npm run test:smoke -- -t "用例名"')
    break
  }
}
console.log(`${ok ? '全部通过' : '有没过的'}，共 ${seconds(startedAt)}`)
process.exitCode = ok ? 0 : 1
