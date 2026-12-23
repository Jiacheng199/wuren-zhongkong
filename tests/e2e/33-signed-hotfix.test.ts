/**
 * 链路 33：阿里云 OSS Ed25519 签名热更新闭环 + 直播期隔离 + 5 秒白屏熔断看门狗（RD-0065）。
 *
 * 全部走真实 Electron 主进程与界面：
 * 1. 本机 127.0.0.1 临时 HTTP 服务承载由 scripts/hotfix-publish.mjs 签发的 Ed25519 规则包与纯静态前端包；
 * 2. 在「开播配置 → 这台电脑 → 规则与界面热更新」切换灰度分组 canary → 检查热更新 → 规则自动生效、前端暂存
 *    → 点击「应用暂存热更新」激活前端热更新（页面切到热更新缓存目录并带热更新标记）→ 一键回退内置版；
 * 3. 直播期间检查热更新只暂存不热切、不刷新页面、应用按钮与 IPC 均拒绝；
 * 4. 下发一份签名完全合法但 console/index.html 空白的故障前端热更新包 → 应用后 5 秒白屏看门狗自动熔断拉黑并
 *    立即回落内置版控制台，且触发运营告警。
 */
import { generateKeyPairSync } from 'node:crypto'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { HotfixStatus } from '@shared/hotfix'
import { BAIYING_RULES_DRAFT } from '../../src/main/executor'
import { buildRulesHotfix, buildUiHotfix } from '../../scripts/hotfix-publish.mjs'
import { launchApp, outDir, until } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

const tempDirs: string[] = []
const servers: Server[] = []

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(d)
  return d
}

async function startLocalHotfixServer(files: Map<string, Buffer>): Promise<{ url: string; server: Server }> {
  const server = createServer((req, res) => {
    const pathname = (req.url || '/').split('?')[0]!
    const body = files.get(pathname)
    if (!body) {
      res.writeHead(404, { 'Content-Type': 'text/plain' })
      res.end('not found')
      return
    }
    res.writeHead(200, {
      'Content-Type': pathname.endsWith('.json') ? 'application/json' : 'application/octet-stream',
      'Content-Length': String(body.byteLength)
    })
    res.end(body)
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('无法监听本机测试端口')
  return { url: `http://127.0.0.1:${addr.port}/`, server }
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()!
    await new Promise<void>((resolve) => s.close(() => resolve()))
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe.skipIf(!enabled)('联调：Ed25519 签名热更新、直播隔离与 5 秒白屏熔断（RD-0065）', { timeout: 120_000 }, () => {
  it('完整闭环：分组切换 -> 验签检查 -> 规则+前端热更新 -> 一键回退 -> 直播隔离 -> 5 秒白屏自动熔断回落内置', async () => {
    requireBuild()

    // 1. 生成临时 Ed25519 密钥对并用 scripts/hotfix-publish.mjs 签发真实产物
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

    const workDir = makeTempDir('wzk-e2e-hf-')
    const rulesFileV1 = join(workDir, 'rules-v1.json')
    writeFileSync(rulesFileV1, JSON.stringify({ ...BAIYING_RULES_DRAFT, version: '20261222.10' }, null, 2), 'utf8')
    const rulesOutV1 = join(workDir, 'out-rules-v1')
    const builtRulesV1 = buildRulesHotfix({
      version: '20261222.10',
      minAppVersion: '0.1.0',
      channels: ['canary'],
      privateKeyPem,
      rulesFile: rulesFileV1,
      outDir: rulesOutV1,
      note: 'E2E 规则热更新'
    })

    // 复制真实 out-e2e/renderer 并在 console/index.html 注入无害版本属性标记，验证热更新真实替换了纯静态页面
    const uiSrcV1 = join(workDir, 'ui-src-v1')
    cpSync(join(outDir, 'renderer'), uiSrcV1, { recursive: true })
    const consoleHtmlPath = join(uiSrcV1, 'console', 'index.html')
    const origConsoleHtml = readFileSync(consoleHtmlPath, 'utf8')
    writeFileSync(consoleHtmlPath, origConsoleHtml.replace('<html', '<html data-wzk-hotfix="20261222.10"'), 'utf8')

    const uiOutV1 = join(workDir, 'out-ui-v1')
    const builtUiV1 = buildUiHotfix({
      version: '20261222.10',
      minAppVersion: '0.1.0',
      channels: ['canary'],
      privateKeyPem,
      rendererDir: uiSrcV1,
      outDir: uiOutV1,
      note: 'E2E 前端热更新'
    })

    const files = new Map<string, Buffer>([
      ['/hotfix/rules-manifest.json', readFileSync(builtRulesV1.manifestPath)],
      [`/hotfix/${builtRulesV1.envelope.manifest.artifact!.path}`, readFileSync(builtRulesV1.artifactPath!)],
      ['/hotfix/ui-manifest.json', readFileSync(builtUiV1.manifestPath)],
      [`/hotfix/${builtUiV1.envelope.manifest.artifact!.path}`, readFileSync(builtUiV1.artifactPath!)]
    ])

    const { url: hotfixBaseUrl } = await startLocalHotfixServer(files)

    const app = await launchApp({
      config: mockConfig({ products: [] }),
      env: {
        WZK_HOTFIX_URL: hotfixBaseUrl,
        WZK_HOTFIX_PUBLIC_KEY: publicKeyPem
      }
    })

    try {
      const k = kit(app)

      // 切换到未开播态（?variant=real），模拟播前维护时段
      await k.switchPage('?variant=real', { waitRead: false })
      await until('引擎确认当前未开播', async () => (await k.state()).liveStartedAt === undefined)

      // 打开「开播配置」并切到「这台电脑」
      await app.js('navigation', "document.querySelector('[data-nav=config]').click(); true")
      await until('配置页已加载并可见“这台电脑”分组', () =>
        app.js<boolean>('config', "!![...document.querySelectorAll('button')].find((b) => b.textContent?.includes('这台电脑'))")
      )
      await app.js('config', "[...document.querySelectorAll('button')].find((b) => b.textContent?.includes('这台电脑')).click(); true")
      await until('出现热更新面板与检查按钮', () =>
        app.js<boolean>('config', "!!document.querySelector('[data-testid=\"hotfix-check\"]')")
      )

      // 切到 canary 分组并保存
      await app.js(
        'config',
        `(() => {
          const sel = document.querySelector('[data-testid="hotfix-channel-select"]');
          const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
          setter.call(sel, 'canary');
          sel.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        })()`
      )
      await until('保存分组按钮可点击', () =>
        app.js<boolean>('config', "!document.querySelector('[data-testid=\"hotfix-channel-save\"]')?.disabled")
      )
      await app.js('config', "document.querySelector('[data-testid=\"hotfix-channel-save\"]').click(); true")
      await until('分组已切换为 canary', async () => (await app.js<HotfixStatus>('config', 'window.wzk.getHotfixStatus()')).channel === 'canary')

      // 点击「检查热更新」→ 规则立即生效（未开播），UI 暂存待应用
      await app.js('config', "document.querySelector('[data-testid=\"hotfix-check\"]').click(); true")
      await until('规则热更新已生效且 UI 热更新已暂存', async () => {
        const st = await app.js<HotfixStatus>('config', 'window.wzk.getHotfixStatus()')
        return st.rules.activeSource === 'hotfix' && st.rules.activeVersion === '20261222.10' && st.ui.stagedVersion === '20261222.10'
      })

      // 点击「应用暂存热更新」→ 控制台重新加载到热更新版本并带 data-wzk-hotfix 标记
      await until('应用按钮已启用', () =>
        app.js<boolean>('config', "!document.querySelector('[data-testid=\"hotfix-apply\"]')?.disabled")
      )
      await app.js('config', "document.querySelector('[data-testid=\"hotfix-apply\"]').click(); true")
      await until('控制台已切换到热更新 UI 20261222.10', async () => {
        const marker = await app.js<string | null>('console', 'document.documentElement.getAttribute("data-wzk-hotfix")').catch(() => null)
        return marker === '20261222.10'
      }, 15_000)

      // 确认配置页重载后自动回到「这台电脑」且回退按钮已挂载可用
      await until('配置页重载后停留在热更新卡片且 UI 处于 hotfix 状态', async () => {
        const ready = await app.js<boolean>('config', "(() => { const btn = document.querySelector('[data-testid=\"hotfix-rollback\"]'); return !!btn && !btn.disabled })()").catch(() => false)
        if (!ready) return false
        const st = await app.js<HotfixStatus>('config', 'window.wzk.getHotfixStatus()').catch(() => null)
        return Boolean(st && st.ui.activeSource === 'hotfix' && st.ui.activeVersion === '20261222.10')
      }, 15_000)

      // 点击「一键回退内置版」（stub window.confirm）→ 规则与 UI 均回退内置版
      await app.js('config', "window.confirm = () => true; document.querySelector('[data-testid=\"hotfix-rollback\"]').click(); true")
      await until('控制台已回落内置版且热更新标记消失', async () => {
        const ready = await app.js<boolean>('console', '!!document.querySelector(".wzk") && document.documentElement.getAttribute("data-wzk-hotfix") === null').catch(() => false)
        if (!ready) return false
        const st = await app.js<HotfixStatus>('console', 'window.wzk.getHotfixStatus()').catch(() => null)
        return Boolean(st && st.rules.activeSource === 'builtin' && st.ui.activeSource === 'builtin')
      }, 15_000)

      // --- 阶段 2：5 秒白屏看门狗自动熔断（合法签名但空白页面的故障 UI 包） ---
      const uiSrcBad = join(workDir, 'ui-src-bad')
      cpSync(join(outDir, 'renderer'), uiSrcBad, { recursive: true })
      // 合法 HTML、零 JS 报错，但完全白屏（无文本、无组件）
      writeFileSync(
        join(uiSrcBad, 'console', 'index.html'),
        '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Blank</title></head><body><div id="root"></div></body></html>',
        'utf8'
      )
      const builtUiBad = buildUiHotfix({
        version: '20261222.bad',
        minAppVersion: '0.1.0',
        channels: ['canary'],
        privateKeyPem,
        rendererDir: uiSrcBad,
        outDir: join(workDir, 'out-ui-bad'),
        note: '白屏故障演练包'
      })
      files.set('/hotfix/ui-manifest.json', readFileSync(builtUiBad.manifestPath))
      files.set(`/hotfix/${builtUiBad.envelope.manifest.artifact!.path}`, readFileSync(builtUiBad.artifactPath!))

      const badCheck = await app.js<{ ok: boolean; status?: HotfixStatus }>('console', 'window.wzk.checkHotfix()')
      expect(badCheck.ok).toBe(true)
      expect(badCheck.status?.ui.stagedVersion).toBe('20261222.bad')

      const badApply = await app.js<{ ok: boolean }>('console', 'window.wzk.applyHotfix("ui")')
      expect(badApply.ok).toBe(true)

      // 等待真实 5 秒白屏看门狗自动熔断拉黑并恢复内置版控制台（.wzk 恢复渲染）
      await until('5 秒白屏看门狗自动熔断拉黑并恢复内置版控制台', async () => {
        const hasConsoleUi = await app.js<boolean>('console', '!!document.querySelector(".wzk")').catch(() => false)
        if (!hasConsoleUi) return false
        const st = await app.js<HotfixStatus>('console', 'window.wzk.getHotfixStatus()').catch(() => null)
        return Boolean(st && st.ui.activeSource === 'builtin' && (st.ui.blacklistedCount ?? 0) >= 1)
      }, 20_000)

      // 验证引擎收到白屏自动回退告警，且再次检查同一故障包时被黑名单拒绝
      const afterWatchdogState = await k.state()
      expect(afterWatchdogState.alerts.some((a) => a.message.includes('20261222.bad') && a.message.includes('回退'))).toBe(true)
      const recheckBad = await app.js<{ ok: boolean; status?: HotfixStatus }>('console', 'window.wzk.checkHotfix()')
      expect(recheckBad.status?.ui.stagedVersion).toBeUndefined()
      expect(recheckBad.status?.ui.lastError).toContain('拉黑')

      // 回滚阶段 2 顺带检查拉取的规则热更新，为直播期隔离准备干净基线
      const preLiveRb = await app.js<{ ok: boolean }>('console', 'window.wzk.rollbackHotfix("rules")')
      expect(preLiveRb.ok).toBe(true)

      // --- 阶段 3：直播期严格隔离（只暂存、不热切、不刷新页面） ---
      await k.switchPage('?variant=real&live=1&static=1', { waitRead: false })
      await until('引擎进入直播中状态', async () => (await k.state()).liveStartedAt !== undefined)

      const rulesFileV2 = join(workDir, 'rules-v2.json')
      writeFileSync(rulesFileV2, JSON.stringify({ ...BAIYING_RULES_DRAFT, version: '20261222.11' }, null, 2), 'utf8')
      const builtRulesV2 = buildRulesHotfix({
        version: '20261222.11',
        minAppVersion: '0.1.0',
        channels: ['canary'],
        privateKeyPem,
        rulesFile: rulesFileV2,
        outDir: join(workDir, 'out-rules-v2')
      })
      files.set('/hotfix/rules-manifest.json', readFileSync(builtRulesV2.manifestPath))
      files.set(`/hotfix/${builtRulesV2.envelope.manifest.artifact!.path}`, readFileSync(builtRulesV2.artifactPath!))
      // 把 UI 远端恢复为健康的 20261222.10，验证直播期 UI 也只暂存不刷新
      files.set('/hotfix/ui-manifest.json', readFileSync(builtUiV1.manifestPath))
      files.set(`/hotfix/${builtUiV1.envelope.manifest.artifact!.path}`, readFileSync(builtUiV1.artifactPath!))

      await app.js('console', 'window.__liveGuardToken = "stay-alive"')
      const liveCheck = await app.js<{ ok: boolean; status?: HotfixStatus }>('console', 'window.wzk.checkHotfix()')
      expect(liveCheck.ok).toBe(true)
      expect(liveCheck.status?.liveNow).toBe(true)
      expect(liveCheck.status?.rules.activeSource).toBe('builtin')
      expect(liveCheck.status?.rules.stagedVersion).toBe('20261222.11')
      expect(liveCheck.status?.ui.activeSource).toBe('builtin')
      expect(liveCheck.status?.ui.stagedVersion).toBe('20261222.10')

      const liveApply = await app.js<{ ok: boolean; message: string }>('console', 'window.wzk.applyHotfix("all")')
      expect(liveApply.ok).toBe(false)
      expect(liveApply.message).toContain('直播')
      // 确认直播中控制台没有被刷新，且零外网拦截与零运行时异常
      expect(await app.js<string>('console', 'window.__liveGuardToken')).toBe('stay-alive')
      expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app.close()
    }
  })
})
