/**
 * “按商品找素材”（货号素材，S 路）的设置面板：素材总文件夹、重新扫描、素材类型和口令、动作词、播放方式（播放窗口 / OBS 场景和媒体源）、测试。
 * 挂到开播配置的“播素材”页（比如放进 MediaCuePanel 的 extra）。设置单独存一份，所以和素材列表一样：
 * 传 onHandle 就由顶上的“保存”来存（顶栏要同时存素材列表和这一份）；不传就显示自己的保存按钮。依赖 window.wzkMedia。
 * 产品信息表平时由 Mac 管理后台从飞书读好发过来（RD-0092），这里的导入是备用；都由主进程存在本机，供各功能共用。
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { WzkMediaApi } from '../../main/media/preloadApi'
import { checkProductMedia, defaultProductSource, productWordProblem } from '../../main/media/product/settings'
import { PRODUCT_LIMITS, type ProductMediaSettings, type ProductMediaType, type ProductTestResult } from '../../main/media/product/types'
import type { MediaStatus } from '../../main/media/types'
import { Choice, Fold, Row, Section, Toggle, WordList } from '../config/fields'
import { LimitedNumber } from './LimitedNumber'
import { mediaApi } from './logic'
import { describeCatalog, describeFallback, describeScan, describeSync, newProductType } from './productLogic'
import { useProductSettings } from './useProductSettings'
import type { MediaPanelHandle } from './useMediaSettings'
import './media-config.css'

export interface ProductMediaPanelProps {
  /** 有没有没保存的改动，变了就回调；卸载时回调一次 false */
  onDirtyChange?: (dirty: boolean) => void
  /** 保存和放弃由外面的顶栏来点。dirty、saving 变了就回调最新的一份；卸载时回调 null。传了这个就不显示自己的保存按钮 */
  onHandle?: (handle: MediaPanelHandle | null) => void
}

export function ProductMediaPanel(props: ProductMediaPanelProps) {
  const api = mediaApi()
  if (!api) return <p className="muted">播素材的接口没接上，暂时不能设置按商品找素材。请重开软件再试。</p>
  return <Inner {...props} api={api} />
}

function TestResultView({ r }: { r: ProductTestResult }) {
  const by = r.matchedBy ? { productId: '商品 ID', cartIndex: '序号', title: '标题' }[r.matchedBy] : undefined
  return (
    <div className="mc-test-result">
      <p className={r.ok ? 'ok' : 'warn'}>{r.message}</p>
      <p className="muted">
        {r.cartIndex !== undefined ? `现在讲解：${r.cartIndex} 号链接${r.title ? `（${r.title}）` : ''}` : r.productId ? `商品 ID ${r.productId}` : ''}
        {by ? `；按${by}在产品信息表里对上了` : ''}
        {r.styleNo ? `；货号 ${r.styleNo}` : ''}
        {r.skus?.length ? `；SKU 货号 ${r.skus.join('、')}` : ''}
      </p>
      {r.intent && <p className="muted">这句话认成：{r.intent}</p>}
      {r.groups?.map((g) => (
        <div key={`${g.kind}-${g.code}`}>
          <p className="muted">
            {g.kind === 'sku' ? 'SKU 货号' : '货号'} {g.code}：{g.files.length ? `${g.files.length} 个` : '没有素材'}
          </p>
          <ul className="mc-files">
            {g.files.map((f) => (
              <li key={f.name} className={f.name === r.chosen ? 'ok' : ''}>
                {f.name}
                <span className="muted">（{f.types.length ? f.types.join('、') : '没归到哪一类'}）</span>
                {f.name === r.chosen ? ' ← 会播这个' : ''}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  )
}

function TypeRow(props: { type: ProductMediaType; onChange(t: ProductMediaType): void; onRemove(): void }) {
  const { type: t } = props
  const [name, setName] = useState(t.name)
  useEffect(() => setName(t.name), [t.name])
  const bad = !t.name || !!productWordProblem(t.name)
  return (
    <div className="mc-type">
      <div className="mc-inline">
        <input
          className={bad ? 'mc-type-name invalid' : 'mc-type-name'}
          aria-label="类型名"
          maxLength={PRODUCT_LIMITS.maxTypeNameChars}
          placeholder="类型名"
          value={name}
          onChange={(e) => setName(e.target.value)}
          onBlur={() => name.trim() !== t.name && props.onChange({ ...t, name: name.trim() })}
        />
        <span className="muted mc-wide">文件名里有类型名或下面的口令词，就归到这一类</span>
        <button onClick={props.onRemove}>删掉这一类</button>
      </div>
      <WordList words={t.words} placeholder="口令词，比如：上脚、试穿（输入后按回车添加）" onChange={(words) => props.onChange({ ...t, words: words.slice(0, PRODUCT_LIMITS.maxWords) })} />
    </div>
  )
}

function Inner(props: ProductMediaPanelProps & { api: WzkMediaApi }) {
  const { api } = props
  const managed = !!props.onHandle
  const { saved, draft, dirty, saving, notes, patch, save, discard } = useProductSettings(api, {
    ...(props.onDirtyChange ? { onDirtyChange: props.onDirtyChange } : {}),
    ...(props.onHandle ? { onHandle: props.onHandle } : {})
  })
  const [status, setStatus] = useState<MediaStatus | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [testId, setTestId] = useState('')
  const [testText, setTestText] = useState('播一下上脚效果视频')
  const [test, setTest] = useState<ProductTestResult | null>(null)
  useEffect(() => api.onStatus(setStatus), [api])

  const { sync, usingCache, scan: activeScan } = status?.product ?? {}
  const defaultSource = defaultProductSource(status?.product)
  const source = draft?.source ?? defaultSource
  const testVersion = useRef(0)
  useLayoutEffect(() => {
    testVersion.current++
    setTest(null)
  }, [source, saved?.source, saved?.folder, usingCache, activeScan?.folder, activeScan?.at, activeScan?.files])

  if (!draft) return <p className="muted">正在读取按商品找素材的设置…</p>

  const run = async <T,>(key: string, fn: () => Promise<T>): Promise<T | undefined> => {
    const version = testVersion.current
    const stale = () => key === 'test' && version !== testVersion.current
    setBusy(key)
    setError(null)
    try {
      const result = await fn()
      return stale() ? undefined : result
    } catch (e) {
      if (!stale()) setError(e instanceof Error ? e.message : String(e))
      return undefined
    } finally {
      setBusy(null)
    }
  }
  const rescan = () => {
    setTest(null)
    void run('scan', () => api.productRescan())
  }
  const obsEnabled = status?.obs?.enabled === true
  const automatic = source === 'admin'
  const sourceSaved = source === (saved?.source ?? defaultSource)
  const issues = checkProductMedia({ ...draft, source }, { stopWords: [], obsEnabled })
  const catalog = describeCatalog(status?.product?.catalog)
  const folderSaved = !automatic && sourceSaved && !usingCache && !!draft.folder && draft.folder === saved?.folder
  const showScan = automatic ? sourceSaved && usingCache : folderSaved && activeScan?.folder === draft.folder
  const scan = showScan ? activeScan : undefined
  const syncBusy = sync?.phase === 'downloading' || sync?.phase === 'checking'
  const cacheHint = usingCache
    ? `已缓存 ${sync?.files ?? 0} 个文件${scan?.productsWithMedia !== undefined ? `，产品信息表里有 ${scan.productsWithMedia} 款有素材` : ''}`
    : describeFallback(saved?.folder, activeScan)
  const scanning = busy === 'scan' || scan?.scanning
  const folderHint = !draft.folder
    ? '还没选货号素材文件夹。请单独选择总文件夹，上面的普通素材不会自动导入这里。'
    : !folderSaved
      ? `点${managed ? '顶栏' : ''}“保存”后自动扫描这个文件夹。`
      : describeScan(scan)
  const setType = (id: string, next: ProductMediaType): void => patch({ types: draft.types.map((t) => (t.id === id ? next : t)) })

  return (
    <div className="media-panel product-media-panel">
      <Section
        title="按商品找素材"
        hint="主播说“播一下上脚效果视频”时，软件按当前讲解的商品查货号，播放对应的上脚效果素材。找不到时，提词屏会短暂提示“没有相关素材”。和上面的素材共用停止口令和一键接管，同一时间只播一条。"
        actions={
          !managed ? (
            <>
              <button disabled={!dirty || saving} onClick={discard}>
                放弃修改
              </button>
              <button className="primary" disabled={!dirty || saving} onClick={() => void save()}>
                {saving ? '保存中…' : '保存'}
              </button>
            </>
          ) : undefined
        }
      >
        {dirty && !saving && <p className="warn">有没保存的修改，{managed ? '点顶上的“保存”' : '点“保存”'}后才生效。</p>}
        {notes.map((n, i) => (
          <p key={i} className={n.kind === 'ok' ? 'ok' : n.kind === 'warn' ? 'warn' : 'error'}>
            {n.text}
          </p>
        ))}
        {error && <p className="error">{error}</p>}
        <Toggle label="按商品找素材" desc="打开后，听到“动作词 + 类型”就播现在讲解商品的素材。默认关。" checked={draft.enabled} onChange={(enabled) => patch({ enabled })} />
        {draft.enabled && status?.voiceTrigger === false && <p className="warn">语音触发总开关已关闭，货号素材也不会自动播放。</p>}
        <Row label="产品信息表" desc="平时不用导：和 Mac 管理后台配对后，自动用飞书那份。导入文件后改用文件，要换回去到“商品”页点“改用飞书这份”。">
          <button
            disabled={!!busy}
            onClick={() => {
              if (status?.product?.catalog.count && !window.confirm('导入成功后会马上改用这份文件，替换上次导入的表，也不再用飞书那份（可以到“商品”页换回来）。继续吗？')) return
              void run('catalog', () => api.productImportCatalog()).then((ok) => {
                if (ok) setTest(null)
              })
            }}
          >
            {busy === 'catalog' ? '正在导入…' : '导入产品信息表'}
          </button>
        </Row>
        <p className={catalog.ok ? 'muted' : 'warn'}>{catalog.text}</p>
        <p className="hint">可以导入 Excel 第一张表、CSV 或文本表，不超过 20 MB。第一行写列名，必填“货号”，另填“商品ID”“商品标题”“SKU货号”中的至少一列。编号列请用文本格式，避免丢失数字。</p>

        <Row label="素材来源" desc={automatic ? 'Mac 上的货号素材会同步到这台电脑，断网也能播放已缓存的文件。' : '只读取这台电脑上的货号素材。'}>
          <select
            aria-label="素材来源"
            value={source}
            disabled={busy === 'folder'}
            onChange={(e) => patch({ source: e.target.value === 'admin' ? 'admin' : 'local' })}
          >
            <option value="admin">管理后台自动同步</option>
            <option value="local">本地文件夹</option>
          </select>
        </Row>
        {automatic ? (
          sourceSaved ? (
            <Row
              label={<span role="status" className={sync?.phase === 'error' ? 'error' : undefined}>{describeSync(sync)}</span>}
              desc={cacheHint}
            >
              <button disabled={!!busy || saving || syncBusy || sync?.phase === 'unpaired' || sync?.phase === 'unsupported'} onClick={rescan}>重新同步</button>
            </Row>
          ) : <p className="hint">保存后开始自动同步，原来的本地文件夹会保留。</p>
        ) : (
          <Row
            label="素材总文件夹"
            desc={
              <>
                {draft.folder && <span className="mc-folder">{draft.folder}</span>}
                <span role="status" className={folderSaved ? undefined : 'warn'}>{folderHint}</span>
              </>
            }
          >
            <button
              disabled={!!busy}
              onClick={() =>
                void run('folder', () => api.productChooseFolder()).then((r) => {
                  if (r?.ok && r.folder) {
                    patch({ folder: r.folder, source: 'local' })
                    setTest(null)
                  }
                })
              }
            >
              选文件夹
            </button>
            {folderSaved && (
              <button disabled={!!busy || saving || scanning} onClick={rescan}>
                {scanning ? '扫描中…' : '重新扫描'}
              </button>
            )}
          </Row>
        )}
        <div hidden={!automatic}>
          <Row label="直播限速" desc="直播时可设 0.5 至 20 MB/s，默认 2 MB/s。非直播不限速。">
            <LimitedNumber title="直播限速" value={draft.liveLimitMBps} min={PRODUCT_LIMITS.minLiveLimitMBps} max={PRODUCT_LIMITS.maxLiveLimitMBps} onCommit={(liveLimitMBps) => patch({ liveLimitMBps })} /> MB/s
          </Row>
        </div>
        {scan?.error && !scanning && <p className="error mc-folder">{scan.error}</p>}
        {catalog.ok && !scanning && scan?.productsWithMedia === 0 && scan.files > 0 && (
          <p className="warn">扫到了文件，但没有匹配到商品。请核对文件名或一级子文件夹名里的货号和产品信息表是否一致。</p>
        )}
        <p className="hint">
          不用一条条配：在这个文件夹里按货号建子文件夹（比如 <code>ABC123/上脚效果.mp4</code>），或者文件名以货号开头（<code>ABC123-上脚效果.mp4</code>、<code>ABC123_细节.mp4</code>）。
          先找 SKU 货号，再找款号，不分大小写。支持 {PRODUCT_LIMITS.exts.join(' ')}。{automatic ? '在 Mac 管理后台选择文件夹，之后在访达里增删或替换素材即可。' : '软件只读文件。选好文件夹并保存后自动扫描。增删或替换文件后，点“重新扫描”。'}
        </p>

        <div className="mc-block">
          <b>素材类型</b>
          <p className="hint">主播的话里同时有动作词和某一类的类型名或口令词，就播这一类。同一类有多个文件按文件名顺序轮着播。每个词至少 2 个字。</p>
          {draft.types.map((t) => (
            <TypeRow key={t.id} type={t} onChange={(next) => setType(t.id, next)} onRemove={() => patch({ types: draft.types.filter((x) => x.id !== t.id) })} />
          ))}
          <button disabled={draft.types.length >= PRODUCT_LIMITS.maxTypes} onClick={() => patch({ types: [...draft.types, newProductType()] })}>
            + 添加一类
          </button>
        </div>
        <div className="mc-block">
          <b>动作词</b>
          <p className="hint">建议说“播一下上脚效果视频”。用“给大家看”“看一下”“展示一下”时，后面要明确说“视频”“音频”或“素材”。只说“给大家看鞋面”或“看一下细节”不会播。</p>
          <WordList words={draft.actionWords} placeholder="比如“播一下”“放视频”，输入后按回车添加" onChange={(actionWords) => patch({ actionWords: actionWords.slice(0, PRODUCT_LIMITS.maxWords) })} />
        </div>
        <Toggle
          label="只说动作词也播"
          desc="打开后，说“播一下视频”但没说哪一类时，播放这个货号按文件名排第一的素材。展示实物的说法仍然不会播。"
          checked={draft.playWithoutType}
          onChange={(playWithoutType) => patch({ playWithoutType })}
        />

        <div className="mc-block" role="group" aria-label="播放方式">
          <b>播放方式</b>
          <Choice
            name="pm-play-mode"
            value={draft.playMode}
            options={[
              { value: 'window', label: '播放窗口', desc: '用“素材播放”窗口播（直播伴侣采集这个窗口）。' },
              { value: 'obs', label: 'OBS', desc: '启用后要填场景和媒体源。播放时替换媒体源的文件，播完切回。' }
            ]}
            onChange={(playMode) => patch({ playMode })}
          />
        </div>
        {draft.playMode === 'obs' ? (
          <>
            <Row label="切到场景" desc="OBS 里放货号素材的场景，比如“货号素材”。">
              <input className={draft.enabled && !draft.obs.scene.trim() ? 'mc-wide invalid' : 'mc-wide'} list="pm-obs-scenes" maxLength={100} placeholder="场景名，和 OBS 里一字不差" value={draft.obs.scene} onChange={(e) => patch({ obs: { ...draft.obs, scene: e.target.value } })} />
              <datalist id="pm-obs-scenes">
                {(status?.obs?.scenes ?? []).map((n) => (
                  <option key={n} value={n} />
                ))}
              </datalist>
            </Row>
            <Row label="媒体源" desc="这个场景里一个“媒体源”的名字（文件随便选一个占位）。软件只改它的“本地文件”和“循环”两项，切回后换回原来的。">
              <input className={draft.enabled && !draft.obs.mediaInput ? 'mc-wide invalid' : 'mc-wide'} maxLength={100} placeholder="比如：货号视频" value={draft.obs.mediaInput} onChange={(e) => patch({ obs: { ...draft.obs, mediaInput: e.target.value.trim() } })} />
            </Row>
          </>
        ) : (
          <Row label="音量" desc="只对播放窗口有用；OBS 的音量在 OBS 里调。">
            <input type="range" min={0} max={100} value={draft.volume} aria-label="音量" onChange={(e) => patch({ volume: Number(e.target.value) })} />
            <span className="nowrap">{draft.volume}</span>
          </Row>
        )}

        <Fold title="间隔和时长" summary={`同一货号同一类 ${draft.cooldownSec} 秒内不重复，提示显示 ${draft.hintSec} 秒，最长播 ${draft.maxPlaySec} 秒`}>
          <Row label="不重复的间隔" desc="同一个货号的同一类素材，播过以后这么久之内不再语音触发。">
            <LimitedNumber title="几秒内不重复" value={draft.cooldownSec} min={PRODUCT_LIMITS.minCooldownSec} max={PRODUCT_LIMITS.maxCooldownSec} onCommit={(v) => patch({ cooldownSec: Math.round(v) })} />秒
          </Row>
          <Row label="提示显示多久" desc="“没有相关素材”在主播大屏上显示几秒。">
            <LimitedNumber title="提示显示几秒" value={draft.hintSec} min={PRODUCT_LIMITS.minHintSec} max={PRODUCT_LIMITS.maxHintSec} onCommit={(v) => patch({ hintSec: Math.round(v) })} />秒
          </Row>
          <Row label="最长播多久" desc="拿不到素材时长时，到这么久就停（OBS 就切回）。">
            <LimitedNumber title="最长播几秒" value={draft.maxPlaySec} min={PRODUCT_LIMITS.minPlaySec} max={PRODUCT_LIMITS.maxPlaySec} onCommit={(v) => patch({ maxPlaySec: Math.round(v) })} />秒
          </Row>
        </Fold>

        {issues.errors.map((e, i) => (
          <p key={`e${i}`} className="error">
            {e.message.replace(/^货号素材：/, '')}
          </p>
        ))}
        {issues.warnings.map((w, i) => (
          <p key={`w${i}`} className="warn">
            {w.message.replace(/^货号素材：/, '')}
          </p>
        ))}

        <div className="mc-block">
          <b>测试</b>
          <p className="hint">只查不播：看看会查到什么货号、找到哪些素材、这句话会播哪个。按已保存的设置查。</p>
          <div className="mc-inline">
            <input style={{ width: 200 }} placeholder="商品 ID（不填用现在讲解的）" value={testId} onChange={(e) => setTestId(e.target.value.trim())} />
            <input className="mc-wide" placeholder="主播的话（可以不填）" value={testText} onChange={(e) => setTestText(e.target.value)} />
            <button disabled={!!busy} onClick={() => void run('test', () => api.productTest({ ...(testId ? { productId: testId } : {}), ...(testText.trim() ? { text: testText } : {}) })).then((r) => r && setTest(r))}>
              {busy === 'test' ? '查询中…' : '查一下'}
            </button>
          </div>
          {test && <TestResultView r={test} />}
        </div>
      </Section>
    </div>
  )
}
