import { createHash } from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const { gh, write } = vi.hoisted(() => ({ gh: vi.fn(), write: vi.fn() }))
vi.mock('node:child_process', () => ({ execFileSync: gh }))
vi.mock('node:fs', () => ({ writeFileSync: write }))

const version = '0.1.150'
const sha512 = createHash('sha512').update('fixture').digest('base64')
const release = { run_number: 150, head_branch: 'main', event: 'push', status: 'completed', conclusion: 'success' }
const workflow = '../build/important-update.mjs'
const run = () => import(workflow)

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  vi.stubEnv('GITHUB_REF', 'refs/heads/main')
  vi.stubEnv('GITHUB_EVENT_NAME', 'workflow_dispatch')
  vi.stubEnv('GITHUB_RUN_ID', '20')
  vi.stubEnv('UPDATE_BASE_URL', 'https://example.org/')
  vi.stubEnv('VERSION', version)
  vi.stubEnv('ACTION', '启用')
  gh.mockReturnValue(JSON.stringify({ workflow_runs: [release] }))
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('important-update.json')) return Response.json({ schema: 1, revision: 19, minimum: version, sha512 })
    if (url.endsWith('latest.yml')) return new Response(`version: ${version}\npath: wuren-zhongkong-Setup-${version}.exe\nsha512: ${sha512}`)
    return new Response('fixture')
  }))
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

it.each([{ head_branch: 'test' }, { status: 'in_progress' }, { conclusion: 'failure' }, { run_number: 149 }])('不为试包、未完成或失败版本生成策略 %o', async patch => {
  gh.mockReturnValue(JSON.stringify({ workflow_runs: [{ ...release, ...patch }] }))
  await expect(run()).rejects.toThrow('成功结束')
  expect(write).not.toHaveBeenCalled()
})

it('普通推送不启用，只有手动指定并验证线上包后才能生成策略', async () => {
  vi.stubEnv('GITHUB_EVENT_NAME', 'push')
  await expect(run()).rejects.toThrow('手动')
  expect(write).not.toHaveBeenCalled()
})

it('安装包校验失败时不生成策略', async () => {
  vi.mocked(fetch).mockImplementationOnce(async () => new Response(`version: ${version}\npath: wuren-zhongkong-Setup-${version}.exe\nsha512: ${'A'.repeat(86)}==`))
  await expect(run()).rejects.toThrow('校验失败')
  expect(write).not.toHaveBeenCalled()
})

it.each(['启用', '撤回'])('显式%s会写入可回读的策略', async action => {
  vi.stubEnv('ACTION', action)
  await run()
  expect(write).toHaveBeenCalledOnce()
  const policy = JSON.parse(write.mock.calls[0]![1])
  expect(policy).toEqual(action === '启用' ? { schema: 1, revision: 20, minimum: version, sha512 } : { schema: 1, revision: 20, minimum: null })
})
