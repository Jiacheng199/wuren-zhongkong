/**
 * 素材设置里的“货号素材”一块（S 路）。
 * 设置（开关、文件夹、类型、动作词、播放方式……）随“保存素材”一起保存；导入产品信息表、扫描、测试是马上做的。
 */
import { useEffect, useState } from 'react'
import type { WzkMediaApi } from '../../main/media/preloadApi'
import { productWordProblem } from '../../main/media/product/settings'
import {
  PRODUCT_COLUMN_LABEL,
  PRODUCT_LIMITS,
  type ProductColumnField,
  type ProductColumnMap,
  type ProductImportResult,
  type ProductMediaSettings,
  type ProductMediaType,
  type ProductMediaView,
  type ProductTestResult
} from '../../main/media/product/types'
import { describeScan, describeTable, formatTriggers, newProductType, parseWords, sameJson } from './logic'

export interface ProductMediaSectionProps {
  api: WzkMediaApi
  value: ProductMediaSettings
  /** 已保存的设置（扫描用的是已保存的文件夹） */
  savedFolder: string
  status: ProductMediaView | undefined
  obsEnabled: boolean
  onChange(v: ProductMediaSettings): void
}

function WordsInput(props: { words: string[]; placeholder?: string; onChange(words: string[]): void }) {
  const [text, setText] = useState(formatTriggers(props.words))
  useEffect(() => {
    if (!sameJson(parseWords(text), props.words)) setText(formatTriggers(props.words))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.words])
  const bad = props.words.some((w) => productWordProblem(w))
  return (
    <input
      className={bad ? 'mc-wide invalid' : 'mc-wide'}
      placeholder={props.placeholder}
      value={text}
      onChange={(e) => {
        setText(e.target.value)
        props.onChange(parseWords(e.target.value))
      }}
    />
  )
}

const FIELDS: ProductColumnField[] = ['productId', 'spu', 'sku', 'title']

/** 列名认不出来时让运营指定 */
function ColumnMapper(props: { need: NonNullable<ProductImportResult['needsMapping']>; busy: boolean; onApply(columns: ProductColumnMap): void; onCancel(): void }) {
  const [cols, setCols] = useState<ProductColumnMap>(props.need.detected)
  const ok = !!cols.productId && (!!cols.spu || !!cols.sku)
  return (
    <div className="mc-mapper">
      <p className="warn">
        {props.need.fileName}：{props.need.missing}。请指定哪一列是什么（“商品 ID”必选，“SPU 货号”和“SKU 货号”至少选一个）：
      </p>
      {FIELDS.map((f) => (
        <label key={f} className="mc-inline">
          <span className="mc-map-label">{PRODUCT_COLUMN_LABEL[f]}</span>
          <select value={cols[f] ?? ''} onChange={(e) => setCols({ ...cols, [f]: e.target.value })}>
            <option value="">（没有这一列）</option>
            {props.need.headers.map((h) => (
              <option key={h} value={h}>
                {h}
              </option>
            ))}
          </select>
        </label>
      ))}
      <div className="mc-inline">
        <button className="primary" disabled={!ok || props.busy} onClick={() => props.onApply(cols)}>
          按这样导入
        </button>
        <button onClick={props.onCancel}>不导了</button>
      </div>
    </div>
  )
}

function TestResultView({ r }: { r: ProductTestResult }) {
  return (
    <div className="mc-test-result">
      <p className={r.ok ? 'ok' : 'warn'}>{r.message}</p>
      <p className="muted">
        {r.cartIndex !== undefined ? `现在讲解：${r.cartIndex} 号链接${r.title ? `（${r.title}）` : ''}；` : ''}
        {r.productId ? `商品 ID ${r.productId}${r.productIdFrom ? `（来自${r.productIdFrom}）` : ''}` : ''}
        {r.spu ? `；SPU 货号 ${r.spu}` : ''}
        {r.skus?.length ? `；SKU 货号 ${r.skus.join('、')}` : ''}
      </p>
      {r.intent && <p className="muted">这句话认成：{r.intent}</p>}
      {r.groups?.map((g) => (
        <div key={`${g.kind}-${g.code}`}>
          <p className="muted">
            {g.kind === 'sku' ? 'SKU' : 'SPU'} 货号 {g.code}：{g.files.length ? `${g.files.length} 个` : '没有素材'}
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

export function ProductMediaSection(props: ProductMediaSectionProps) {
  const { api, value, status } = props
  const set = (patch: Partial<ProductMediaSettings>): void => props.onChange({ ...value, ...patch })
  const setType = (id: string, next: ProductMediaType): void => set({ types: value.types.map((t) => (t.id === id ? next : t)) })
  const [tableNote, setTableNote] = useState<{ ok: boolean; text: string } | null>(null)
  const [need, setNeed] = useState<ProductImportResult['needsMapping'] | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [testId, setTestId] = useState('')
  const [testText, setTestText] = useState('给大家看一下上脚效果')
  const [test, setTest] = useState<ProductTestResult | null>(null)

  const onImport = (r: ProductImportResult): void => {
    if (r.ok) {
      setNeed(null)
      setTableNote({ ok: true, text: `导入好了${r.message ? `。${r.message}` : ''}` })
    } else if (r.needsMapping) {
      setNeed(r.needsMapping)
      setTableNote(null)
    } else if (r.message) setTableNote({ ok: false, text: r.message })
  }
  const run = async <T,>(key: string, fn: () => Promise<T>): Promise<T | undefined> => {
    setBusy(key)
    try {
      return await fn()
    } catch (e) {
      setTableNote({ ok: false, text: e instanceof Error ? e.message : String(e) })
      return undefined
    } finally {
      setBusy(null)
    }
  }
  const table = status?.table
  const folderDirty = value.folder !== props.savedFolder

  return (
    <section className="section">
      <div className="section-head">
        <div>
          <h2>货号素材</h2>
          <p className="hint">
            主播说“给大家看一下这双鞋的上脚效果”时，软件看现在讲解的是几号链接，查出商品 ID 和货号，在素材文件夹里找这个货号的“上脚效果”素材直接播；
            没有就在提词屏上提示一句（几秒后消失，不告警）。和上面的素材共用播放窗口、停止口令和一键接管，同一时间只播一条。
          </p>
        </div>
      </div>
      <div className="mc-field">
        <label>打开</label>
        <label className="mc-check">
          <input type="checkbox" checked={value.enabled} onChange={(e) => set({ enabled: e.target.checked })} />
          听到“动作词 + 类型”就播现在讲解商品的素材（点“保存素材”后生效）
        </label>
      </div>

      <div className="mc-field">
        <label>产品信息表</label>
        <div>
          <div className="mc-inline">
            <span className={table ? '' : 'muted'}>{describeTable(table)}</span>
          </div>
          <div className="mc-inline">
            <button disabled={!!busy} onClick={() => void run('table', () => api.productChooseTable()).then((r) => r && onImport(r))}>
              {busy === 'table' ? '导入中…' : table ? '换一个文件' : '选文件导入'}
            </button>
            <button disabled={!table || !!busy} title="改了表格以后点这里，从原来选的文件再读一次" onClick={() => void run('reimport', () => api.productReimport()).then((r) => r && onImport(r))}>
              {busy === 'reimport' ? '导入中…' : '重新导入'}
            </button>
          </div>
          {need && <ColumnMapper need={need} busy={!!busy} onApply={(c) => void run('map', () => api.productApplyColumns(c)).then((r) => r && onImport(r))} onCancel={() => setNeed(null)} />}
          {tableNote && <p className={tableNote.ok ? 'ok' : 'error'}>{tableNote.text}</p>}
          {status?.tableProblem && <p className="error">{status.tableProblem}</p>}
          {table?.warnings.map((w, i) => (
            <p key={i} className="warn">
              {w}
            </p>
          ))}
          <p className="hint">
            Excel（.xlsx）或 CSV。至少要有“商品 ID”列和“SPU 货号”或“SKU 货号”列（列名写“商品ID / 抖音商品ID”“款号 / 货号 / 商家编码”“SKU / 规格编码”这类都认得，认不出会让你指定）。
            一个商品多个 SKU：一行一个 SKU，或者一个格子里用逗号隔开都行。商品 ID 那一列要设成“文本”格式，不然 Excel 会把 19 位的 ID 后几位变成 0。
            软件会复制一份存在这台电脑上，启动时读进内存，查的时候不联网。
          </p>
        </div>
      </div>

      <div className="mc-field">
        <label>素材总文件夹</label>
        <div>
          <div className="mc-inline">
            <span className={value.folder ? 'mc-file' : 'muted'}>{value.folder || '还没选'}</span>
            <button
              disabled={!!busy}
              onClick={() =>
                void run('folder', () => api.productChooseFolder()).then((r) => {
                  if (r?.ok && r.folder) set({ folder: r.folder })
                })
              }
            >
              选文件夹
            </button>
            <button disabled={!props.savedFolder || folderDirty || !!busy || status?.scan?.scanning} onClick={() => void run('scan', () => api.productRescan())}>
              {status?.scan?.scanning ? '扫描中…' : '重新扫描'}
            </button>
          </div>
          {folderDirty ? <p className="warn">换了文件夹，点“保存素材”后扫描新文件夹。</p> : <p className={status?.scan?.error ? 'error' : 'muted'}>{describeScan(status?.scan)}</p>}
          <p className="hint">
            不用一条条配：在这个文件夹里按货号建子文件夹（比如 <code>ABC123/上脚效果.mp4</code>），或者文件名以货号开头（<code>ABC123-上脚效果.mp4</code>、<code>ABC123_细节.mp4</code>）。
            先找 SKU 货号的，再找 SPU 货号的；货号不分大小写。支持 {PRODUCT_LIMITS.exts.join(' ')}。软件只读文件，不改、不搬。加了新素材点“重新扫描”。
          </p>
        </div>
      </div>

      <div className="mc-field">
        <label>素材类型</label>
        <div>
          {value.types.map((t) => (
            <div key={t.id} className="mc-inline mc-type">
              <input className={t.name && !productWordProblem(t.name) ? 'mc-type-name' : 'mc-type-name invalid'} maxLength={PRODUCT_LIMITS.maxTypeNameChars} placeholder="类型名" value={t.name} onChange={(e) => setType(t.id, { ...t, name: e.target.value.trim() })} />
              <WordsInput words={t.words} placeholder="口令词，比如：上脚、试穿（用顿号隔开）" onChange={(words) => setType(t.id, { ...t, words })} />
              <button className="icon" title="删掉这一类" onClick={() => set({ types: value.types.filter((x) => x.id !== t.id) })}>
                ✕
              </button>
            </div>
          ))}
          <button disabled={value.types.length >= PRODUCT_LIMITS.maxTypes} onClick={() => set({ types: [...value.types, newProductType()] })}>
            + 添加一类
          </button>
          <p className="hint">文件名（含子文件夹名）里有类型名或其中一个口令词，就归到这一类。主播的话里同时有动作词和某一类的类型名或口令词，就播这一类。同一类有多个文件按文件名顺序轮着播。每个词至少 2 个字。</p>
        </div>
      </div>
      <div className="mc-field">
        <label>动作词</label>
        <div>
          <WordsInput words={value.actionWords} placeholder="比如：看一下、给大家看、展示一下、播一下" onChange={(actionWords) => set({ actionWords })} />
          <label className="mc-check">
            <input type="checkbox" checked={value.playWithoutType} onChange={(e) => set({ playWithoutType: e.target.checked })} />
            只说了动作词、没说哪一类时也播（这个货号只有一个素材就播它，有多个就播文件名排第一的）
          </label>
        </div>
      </div>
      <div className="mc-field">
        <label>限制</label>
        <div className="mc-inline mc-wrap">
          <span>同一货号同一类</span>
          <input type="number" min={PRODUCT_LIMITS.minCooldownSec} max={PRODUCT_LIMITS.maxCooldownSec} value={value.cooldownSec} style={{ width: 70 }} onChange={(e) => set({ cooldownSec: Number(e.target.value || 0) })} />
          <span>秒内不重复；没有素材的提示显示</span>
          <input type="number" min={PRODUCT_LIMITS.minHintSec} max={PRODUCT_LIMITS.maxHintSec} value={value.hintSec} style={{ width: 56 }} onChange={(e) => set({ hintSec: Number(e.target.value || 0) })} />
          <span>秒；最长播</span>
          <input type="number" min={PRODUCT_LIMITS.minPlaySec} max={PRODUCT_LIMITS.maxPlaySec} value={value.maxPlaySec} style={{ width: 70 }} onChange={(e) => set({ maxPlaySec: Number(e.target.value || 0) })} />
          <span>秒（拿不到素材时长时，到这么久就停 / 切回）</span>
        </div>
      </div>
      <div className="mc-field">
        <label>播放方式</label>
        <div>
          <div className="mc-inline">
            <label className="mc-check">
              <input type="radio" name="pmPlayMode" checked={value.playMode === 'window'} onChange={() => set({ playMode: 'window' })} />
              播放窗口
            </label>
            <label className="mc-check">
              <input type="radio" name="pmPlayMode" checked={value.playMode === 'obs'} onChange={() => set({ playMode: 'obs' })} />
              OBS
            </label>
            {value.playMode === 'window' && (
              <>
                <span className="mc-spacer-s" />
                <input type="range" min={0} max={100} value={value.volume} onChange={(e) => set({ volume: Number(e.target.value) })} />
                <span className="nowrap">音量 {value.volume}</span>
              </>
            )}
          </div>
          {value.playMode === 'obs' && (
            <>
              <div className="mc-inline">
                <span className="mc-map-label">切到场景</span>
                <input className={value.obs.scene ? 'mc-wide' : 'mc-wide invalid'} list="mc-obs-scenes" maxLength={100} placeholder="比如：货号素材" value={value.obs.scene} onChange={(e) => set({ obs: { ...value.obs, scene: e.target.value } })} />
              </div>
              <div className="mc-inline">
                <span className="mc-map-label">媒体源</span>
                <input className={value.obs.mediaInput ? 'mc-wide' : 'mc-wide invalid'} maxLength={100} placeholder="这个场景里一个“媒体源”的名字，比如：货号视频" value={value.obs.mediaInput} onChange={(e) => set({ obs: { ...value.obs, mediaInput: e.target.value.trim() } })} />
              </div>
              {!props.obsEnabled && <p className="warn">上面的 OBS 连接没打开，触发时画面不会切。</p>}
              <p className="hint">
                触发时软件把这个媒体源的文件换成找到的素材（只改它的“本地文件”和“循环”两项），切到这个场景从头播；播完、停止口令、一键接管时切回原来的场景，再把媒体源的文件换回原来的。在 OBS 里先建好这个场景和媒体源（文件随便选一个占位）。
              </p>
            </>
          )}
          {value.playMode === 'window' && <p className="hint">用上面的“素材播放”窗口播（直播伴侣采集这个窗口）。</p>}
        </div>
      </div>

      <div className="mc-field">
        <label>测试</label>
        <div>
          <div className="mc-inline">
            <input style={{ width: 200 }} placeholder="商品 ID（不填用现在讲解的）" value={testId} onChange={(e) => setTestId(e.target.value.trim())} />
            <input className="mc-wide" placeholder="主播的话（可以不填）" value={testText} onChange={(e) => setTestText(e.target.value)} />
            <button disabled={!!busy} onClick={() => void run('test', () => api.productTest({ ...(testId ? { productId: testId } : {}), ...(testText.trim() ? { text: testText } : {}) })).then((r) => r && setTest(r))}>
              {busy === 'test' ? '查询中…' : '查一下'}
            </button>
          </div>
          <p className="hint">只查不播：看看会查到什么货号、找到哪些素材、这句话会播哪个。按已保存的类型和文件夹查。</p>
          {test && <TestResultView r={test} />}
        </div>
      </div>
    </section>
  )
}
