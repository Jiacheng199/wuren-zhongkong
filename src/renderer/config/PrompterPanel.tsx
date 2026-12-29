/** “提词屏”一页：主播副屏上显示什么（RD-0088～0090）。商品榜也在这一页 */
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  DEFAULT_PRODUCT_COLLECT_FIELDS,
  DEFAULT_PROMPTER_PRODUCT_RANK,
  PROMPTER_PRODUCT_RANK_TOP_N,
  type LiveScreenVariant,
  type ProductCollectFields,
  type ProductRankSortBy
} from '@shared/productMetrics'
import { DEFAULT_PRODUCT_CARD, PRODUCT_CARD_SECONDS, type ProductCardConfig } from '@shared/productCard'
import { DEFAULT_PROMPTER_PRESETS, PROMPTER_MESSAGE_MAX, PROMPTER_MESSAGE_MS, PROMPTER_PRESETS_MAX, type PrompterMessageLevel } from '@shared/prompterMessage'
import { DEFAULT_PROMPTER_SCREEN, OBS_PICTURE_FPS, type ObsPictureMode, type ObsSourceList, type PrompterScreenConfig } from '@shared/prompterScreen'
import type { SessionConfig } from '@shared/types'
import { Choice, NumberInput, Row, Section, Toggle } from './fields'
import { hasPrompterScreenApi, ipcErrorText, obsFpsOptions, obsSourceOptions } from './logic'
import { addPreset, cleanPresetText, editPreset, fitPresetText, movePreset } from './prompterPresets'
import './prompter.css'

interface Props {
  config: SessionConfig
  onPatch(patch: Partial<SessionConfig>): void
  onGo(section: 'media'): void
}

export function PrompterPanel({ config, onPatch, onGo }: Props) {
  const screen = config.prompterScreen ?? DEFAULT_PROMPTER_SCREEN
  const ready = hasPrompterScreenApi()
  const update = (patch: Partial<PrompterScreenConfig>): void => onPatch({ prompterScreen: { ...screen, ...patch } })
  return (
    <div className="prompter-page">
      <ShowSection config={config} screen={screen} ready={ready} onChange={update} onGo={onGo} />
      <MessagesSection messages={screen.messages} onChange={(messages) => update({ messages })} />
      <ProductCardSection card={screen.productCard} onChange={(productCard) => update({ productCard })} />
      <ObsSection obs={screen.obs} ready={ready} onChange={(obs) => update({ obs })} onGo={onGo} />
      <PrompterRankSection config={config} onPatch={onPatch} />
    </div>
  )
}

function ShowSection({ config, screen, ready, onChange, onGo }: { config: SessionConfig; screen: PrompterScreenConfig; ready: boolean; onChange(patch: Partial<PrompterScreenConfig>): void; onGo: Props['onGo'] }) {
  const { liveComments, orderAlert } = screen
  const rank = config.prompterProductRank
  const autoConnect = rank?.autoConnect !== false
  return (
    <Section title="提词屏">
      <Row label="给主播看的窗口" desc="拖到主播面前的屏幕上，双击或按 F11 全屏。软件会记住放在哪。">
        <button onClick={() => void window.wzk.openWindow('prompter')}>打开提词屏</button>
      </Row>
      {!ready && <p className="warn note">现在装的这一版还没有实时评论、下单提示和 OBS 画面，升级软件后才能用。</p>}
      <Toggle
        label="实时评论"
        desc="开播后，观众的新评论滚动显示在提词屏上。"
        checked={liveComments.enabled}
        disabled={!ready}
        onChange={(enabled) => onChange({ liveComments: { ...liveComments, enabled } })}
      />
      <Toggle
        label="评论前面显示昵称"
        checked={liveComments.showUser}
        disabled={!ready || !liveComments.enabled}
        onChange={(showUser) => onChange({ liveComments: { ...liveComments, showUser } })}
      />
      <Toggle
        label="下单提示"
        desc="要接通直播大屏才有：大屏上的成交数涨了才提示。"
        checked={orderAlert.enabled}
        disabled={!ready}
        onChange={(enabled) => onChange({ orderAlert: { enabled } })}
      />
      <Row label="素材倒计时" desc="播素材时显示还剩多久，最后几秒放大数数。">
        <button onClick={() => onGo('media')}>去“播素材”设置</button>
      </Row>
      {ready && orderAlert.enabled && !autoConnect && <p className="warn note">下面关了自动连接，软件不会自己连直播大屏。要你自己打开直播大屏，才有下单提示。</p>}
    </Section>
  )
}

type MessagesConfig = PrompterScreenConfig['messages']

/** 中控发给主播的话：控制台上能直接点的几句。messages 没有 = 用自带的，空数组 = 自己删光了 */
function MessagesSection({ messages, onChange }: { messages: MessagesConfig; onChange(next: MessagesConfig): void }) {
  const presets = messages?.presets ?? DEFAULT_PROMPTER_PRESETS
  const set = (next: typeof presets): void => {
    if (next !== presets) onChange({ presets: [...next] })
  }
  const full = presets.length >= PROMPTER_PRESETS_MAX
  // 旧版主程序存盘时会把这几句丢掉，不能让人白改
  if (!window.wzkPrompter?.messages) {
    return (
      <Section title="中控发给主播的话">
        <p className="warn note">现在装的这一版还不能给主播发消息，升级软件后才能用。</p>
      </Section>
    )
  }
  return (
    <Section
      title="中控发给主播的话"
      hint={`在控制台上点一下，这句话就显示在提词屏上。排在最前面的两三条直接露在控制台上。普通的显示 ${PROMPTER_MESSAGE_MS.normal / 1000} 秒；紧急的是红底大字，显示 ${PROMPTER_MESSAGE_MS.urgent / 1000} 秒。`}
      actions={
        <button
          disabled={!messages}
          onClick={() => {
            if (presets.length === 0 || window.confirm(`换回自带的 ${DEFAULT_PROMPTER_PRESETS.length} 条，现在这 ${presets.length} 条会被换掉。确定？`)) onChange(undefined)
          }}
        >
          恢复自带的 {DEFAULT_PROMPTER_PRESETS.length} 条
        </button>
      }
    >
      {presets.length === 0 && <p className="hint note">一条都没有了，要发消息只能在控制台上临时打字。</p>}
      {presets.map((p, i) => (
        <div key={p.id} className="preset-row">
          <select
            aria-label={`第 ${i + 1} 条普通还是紧急`}
            className={p.level === 'urgent' ? 'is-urgent' : undefined}
            value={p.level}
            onChange={(e) => set(editPreset(presets, p.id, { level: e.target.value as PrompterMessageLevel }))}
          >
            <option value="normal">普通</option>
            <option value="urgent">紧急</option>
          </select>
          <PresetText label={`第 ${i + 1} 条`} value={p.text} onCommit={(text) => set(editPreset(presets, p.id, { text }))} />
          <button className="icon" disabled={i === 0} title="上移" aria-label={`第 ${i + 1} 条上移`} onClick={() => set(movePreset(presets, p.id, -1))}>
            ↑
          </button>
          <button className="icon" disabled={i === presets.length - 1} title="下移" aria-label={`第 ${i + 1} 条下移`} onClick={() => set(movePreset(presets, p.id, 1))}>
            ↓
          </button>
          <button className="danger" aria-label={`删除第 ${i + 1} 条`} onClick={() => set(presets.filter((x) => x !== p))}>
            删除
          </button>
        </div>
      ))}
      {full ? (
        <p className="hint note">最多 {PROMPTER_PRESETS_MAX} 条，要加新的先删掉一条。</p>
      ) : (
        <div className="preset-row">
          <span className="preset-add">加一句</span>
          <PresetText label="加一句" placeholder={`写好按回车，最多 ${PROMPTER_MESSAGE_MAX} 个字`} value="" onCommit={(text) => set(addPreset(presets, text))} />
        </div>
      )}
    </Section>
  )
}

/** 弹商品信息（RD-0103）：控制台上的按钮弹出来显示几秒，换商品时要不要自己弹 */
function ProductCardSection({ card = DEFAULT_PRODUCT_CARD, onChange }: { card: ProductCardConfig | undefined; onChange(next: ProductCardConfig): void }) {
  // 旧版主程序存盘时会把这几项丢掉，不能让人白改
  if (!window.wzkPrompter?.productCard) {
    return (
      <Section title="弹商品信息">
        <p className="warn note">现在装的这一版还不能弹商品信息，升级软件后才能用。</p>
      </Section>
    )
  }
  const { min, max } = PRODUCT_CARD_SECONDS
  const out = !Number.isInteger(card.seconds) || card.seconds < min || card.seconds > max
  return (
    <Section title="弹商品信息" hint="在控制台上点“弹商品信息”，提词屏整屏换成正在讲解的那一款的跟高、内里、克重、尺码建议这些，过几秒回到原来的样子。内容来自产品信息表，没填的不显示。">
      <Row label="显示几秒" desc={out ? <span className="warn">超出能填的范围，保存时会自动改到范围内。</span> : `默认 ${PRODUCT_CARD_SECONDS.default} 秒。`}>
        <NumberInput ariaLabel="商品信息显示几秒" value={card.seconds} width={72} invalid={out} onCommit={(n) => n !== undefined && onChange({ ...card, seconds: n })} />
        <span className="unit">秒</span>
        <span className="range">
          {min}–{max}
        </span>
      </Row>
      <Toggle
        label="换商品时自动弹一次"
        desc="换了讲解的商品就自己弹。同一款反复弹讲解卡、一下子没读到，都不会重复弹。产品信息表里没有的弹不了，控制台上会写原因。"
        checked={card.autoOnSwitch}
        onChange={(autoOnSwitch) => onChange({ ...card, autoOnSwitch })}
      />
    </Section>
  )
}

/**
 * 左键按着时等松开再做：按下和松开之间下面的内容一移动，这一下就点不中了。
 * 松开在 click 之前，所以点的是“保存”也赶得上。
 */
function useAfterPress(): (run: () => void) => void {
  const press = useRef<{ down: boolean; run?: (() => void) | undefined }>({ down: false })
  useEffect(() => {
    const on = (e: PointerEvent): void => {
      const { run } = press.current
      // 下拉框一按就弹出来，松开不一定收得到，也不怕移动
      press.current = { down: e.type === 'pointerdown' && e.button === 0 && !(e.target instanceof HTMLSelectElement) }
      run?.()
    }
    const types = ['pointerdown', 'pointerup', 'pointercancel'] as const
    for (const t of types) window.addEventListener(t, on, true)
    return () => {
      for (const t of types) window.removeEventListener(t, on, true)
    }
  }, [])
  return useCallback((run) => {
    if (press.current.down) press.current.run = run
    else run()
  }, [])
}

/** 一句话的输入框：离开或回车才提交，满了字数就打不进去。value 是空的 = 用来加新的那一格，提交后清空 */
function PresetText({ label, value, placeholder, onCommit }: { label: string; value: string; placeholder?: string; onCommit(text: string): void }) {
  const [text, setText] = useState(value)
  const [cut, setCut] = useState(false)
  const afterPress = useAfterPress()
  useEffect(() => {
    setText(value)
    setCut(false)
  }, [value])
  const fit = (el: HTMLInputElement): void => {
    const next = fitPresetText(el.value, el.selectionEnd ?? el.value.length)
    if (next.cut) {
      // 先自己改好再交给 React，光标才不会跳到最后
      el.value = next.text
      el.setSelectionRange(next.caret, next.caret)
    }
    setText(next.text)
    setCut(next.cut)
  }
  const commit = (el: HTMLInputElement): void => {
    const next = cleanPresetText(el.value)
    setText(value && next)
    setCut(false)
    if (next !== value) onCommit(next)
  }
  const leave = (el: HTMLInputElement): void => {
    // 切到别的软件、点到别的窗口时光标还在这个框里，多半没写完：会增删一行的先不交，回来接着写
    const away = document.activeElement === el
    if (away && !(value && cleanPresetText(el.value))) return
    afterPress(() => commit(el))
  }
  return (
    <span className="preset-text">
      <input
        aria-label={label}
        placeholder={placeholder}
        value={text}
        // 拼音还没上屏时先不管字数，上屏了再算
        onChange={(e) => ((e.nativeEvent as InputEvent).isComposing ? setText(e.target.value) : fit(e.target))}
        onCompositionEnd={(e) => fit(e.currentTarget)}
        onBlur={(e) => leave(e.currentTarget)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) commit(e.currentTarget)
        }}
      />
      {cut && (
        <small className="warn" role="status">
          最多 {PROMPTER_MESSAGE_MAX} 个字，多出来的没加进去
        </small>
      )}
    </span>
  )
}

type ObsConfig = PrompterScreenConfig['obs']

function ObsSection({ obs, ready, onChange, onGo }: { obs: ObsConfig; ready: boolean; onChange(next: ObsConfig): void; onGo: Props['onGo'] }) {
  return (
    <Section title="OBS 画面">
      <Toggle
        label="在提词屏上显示 OBS 的画面"
        desc="可以看整个直播画面，也可以只看一个动画。只是看，不会改 OBS。"
        checked={obs.enabled}
        disabled={!ready}
        onChange={(enabled) => onChange({ ...obs, enabled })}
      />
      {ready && obs.enabled && (
        <>
          <div className="ui-row">
            <b className="ui-title">看哪种画面</b>
            <Choice<ObsPictureMode>
              name="obsPictureMode"
              label="看 OBS 的哪种画面"
              value={obs.mode}
              options={[
                { value: 'camera', label: '整个直播画面', desc: '用 OBS 虚拟摄像头，流畅。' },
                { value: 'source', label: 'OBS 里的某个场景或来源', desc: '可以只看一个动画。软件要先连上 OBS，这个动画也要正在 OBS 里显示才会动。' }
              ]}
              onChange={(mode) => onChange({ ...obs, mode })}
            />
          </div>
          {obs.mode === 'camera' ? <p className="hint note">要在 OBS 里点“启动虚拟摄像机”，提词屏上才有画面。</p> : <SourceRows obs={obs} onChange={onChange} onGo={onGo} />}
        </>
      )}
    </Section>
  )
}

/**
 * OBS 里的场景和来源。连接状态或没连上的原因变了就自动重读：运营多半是去“播素材”页接好 OBS 再回来，这一页切走后还挂着。
 * off = OBS 连接没打开。
 */
function useObsSources(): { list: ObsSourceList | null; off: boolean; loading: boolean; reload(): void } {
  const [list, setList] = useState<ObsSourceList | null>(null)
  const [off, setOff] = useState(false)
  const [loading, setLoading] = useState(false)
  const turn = useRef(0)
  const reload = useCallback(() => {
    const api = window.wzkPrompter
    if (!api) return
    const mine = ++turn.current
    setLoading(true)
    void api
      .listObsSources()
      .catch((e: unknown): ObsSourceList => ({ ok: false, message: ipcErrorText(e), scenes: [], inputs: [] }))
      .then((next) => {
        if (mine !== turn.current) return
        setList(next)
        setLoading(false)
      })
  }, [])
  useEffect(() => {
    reload()
    let last: string | undefined
    const unsubscribe = window.wzkMedia?.onStatus(({ obs }) => {
      const now = `${obs?.state} ${obs?.message}`
      if (now === last) return
      last = now
      setOff(obs?.state === 'off')
      reload()
    })
    return () => {
      turn.current++
      unsubscribe?.()
    }
  }, [reload])
  return { list, off, loading, reload }
}

function SourceRows({ obs, onChange, onGo }: { obs: ObsConfig; onChange(next: ObsConfig): void; onGo: Props['onGo'] }) {
  const { list, off, loading, reload } = useObsSources()
  const { unlisted, missing, groups } = obsSourceOptions(list, obs.source)
  const note = missing ? (
    <span className="warn">选的这个在 OBS 里没找到，提词屏上不会有画面。换一个，或者在 OBS 里把名字改回来。</span>
  ) : off || (list && !list.ok) ? (
    <span className="warn">
      {off ? 'OBS 连接没打开。在“播素材”页的“画面怎么进直播间”里选“用 OBS”，再点“保存”。' : list?.message || '没读到 OBS 里的场景和来源。'}
      <button className="link" onClick={() => onGo('media')}>
        去“播素材”页{off ? '打开' : '看'} OBS 连接
      </button>
    </span>
  ) : undefined
  return (
    <>
      <Row label="看哪一个" desc={note}>
        <select aria-label="看 OBS 的哪个场景或来源" style={{ width: 280 }} value={obs.source} onChange={(e) => onChange({ ...obs, source: e.target.value })}>
          <option value="">跟着 OBS 现在的场景</option>
          {unlisted && (
            <option value={obs.source}>
              {obs.source}
              {missing && '（OBS 里没找到）'}
            </option>
          )}
          {groups.map((g) => (
            <optgroup key={g.label} label={g.label}>
              {g.names.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
        <button disabled={loading} onClick={reload}>
          {loading ? '正在读…' : '重新读取'}
        </button>
      </Row>
      <Row label="每秒几帧" desc={`越高越流畅，OBS 的负担也越大。默认 ${OBS_PICTURE_FPS.default} 帧。`}>
        <div className="radios" role="radiogroup" aria-label="OBS 画面每秒几帧">
          {obsFpsOptions(obs.fps).map((n) => (
            <button key={n} type="button" role="radio" aria-checked={obs.fps === n} className={obs.fps === n ? 'primary' : undefined} onClick={() => onChange({ ...obs, fps: n })}>
              {n} 帧
            </button>
          ))}
        </div>
      </Row>
    </>
  )
}

const SOURCE_VARIANT_OPTIONS: readonly { value: LiveScreenVariant; label: string }[] = [
  { value: 'talent', label: '达人版' },
  { value: 'shop', label: '商家罗盘' }
]

const SORT_BY_OPTIONS: readonly { value: ProductRankSortBy; label: string }[] = [
  { value: 'clicks5m', label: '近 5 分钟点击' },
  { value: 'clickRate', label: '点击率' },
  { value: 'conversionRate', label: '转化率' },
  { value: 'gmv', label: '累计成交额' }
]

const COLLECT_FIELD_OPTIONS: readonly { key: keyof ProductCollectFields; label: string }[] = [
  { key: 'clicks5m', label: '近5分点击' },
  { key: 'clickRate', label: '点击率' },
  { key: 'conversionRate', label: '转化率' },
  { key: 'gmv', label: '成交额' },
  { key: 'stock', label: '库存' },
  { key: 'overview', label: '大盘实时概况' }
]

/** 提词屏“直播大屏后台采集”开关与展示设置（RD-0068 / RD-0082） */
export function PrompterRankSection({ config, onPatch }: Pick<Props, 'config' | 'onPatch'>) {
  const rank = {
    ...DEFAULT_PROMPTER_PRODUCT_RANK,
    ...config.prompterProductRank,
    autoConnect: config.prompterProductRank?.autoConnect ?? DEFAULT_PROMPTER_PRODUCT_RANK.autoConnect ?? true,
    sourceVariant: config.prompterProductRank?.sourceVariant ?? DEFAULT_PROMPTER_PRODUCT_RANK.sourceVariant ?? 'talent',
    sortBy: config.prompterProductRank?.sortBy ?? DEFAULT_PROMPTER_PRODUCT_RANK.sortBy ?? 'clicks5m',
    collectFields: {
      ...DEFAULT_PRODUCT_COLLECT_FIELDS,
      ...config.prompterProductRank?.collectFields
    }
  }
  const topNOptions = Array.from(
    { length: PROMPTER_PRODUCT_RANK_TOP_N.max - PROMPTER_PRODUCT_RANK_TOP_N.min + 1 },
    (_, i) => PROMPTER_PRODUCT_RANK_TOP_N.min + i
  )
  const update = (patch: Partial<NonNullable<SessionConfig['prompterProductRank']>>): void => {
    onPatch({ prompterProductRank: { ...rank, ...patch } })
  }
  // 商品榜关着，下单提示或直播脚本里的在线人数规则开着，也要连大屏
  const wantsScreen =
    rank.enabled ||
    (config.prompterScreen ?? DEFAULT_PROMPTER_SCREEN).orderAlert.enabled ||
    config.timeline.some((r) => r.enabled && r.trigger.type === 'onlineAbove')
  const activeFieldCount = COLLECT_FIELD_OPTIONS.filter((o) => rank.collectFields[o.key]).length
  const toggleField = (key: keyof ProductCollectFields, checked: boolean): void => {
    if (!checked && activeFieldCount <= 1) return
    update({ collectFields: { ...rank.collectFields, [key]: checked } })
  }
  return (
    <Section title="提词屏 · 直播大屏后台采集">
      <Toggle
        label="在提词屏显示近 5 分钟商品榜"
        desc="在主播提词屏左侧展示直播大屏商品排行、点击率、转化率与大盘实时概况。"
        checked={rank.enabled}
        onChange={(enabled) => update({ enabled })}
      />
      <Toggle
        label="开播后自动在后台连直播大屏"
        desc="开播后软件自己在后台打开大屏读数，不切走当前页面，也不点击。"
        checked={rank.autoConnect}
        disabled={!wantsScreen}
        onChange={(autoConnect) => update({ autoConnect })}
      />
      <Row label="默认大屏来源" desc="达人版复用百应登录；商家罗盘使用独立商家会话。">
        <div className="radios" role="radiogroup" aria-label="默认大屏来源">
          {SOURCE_VARIANT_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              role="radio"
              aria-checked={rank.sourceVariant === opt.value}
              className={rank.sourceVariant === opt.value ? 'primary' : undefined}
              disabled={!wantsScreen}
              onClick={() => update({ sourceVariant: opt.value })}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </Row>
      <Row label="展示条数">
        <div className="radios" role="radiogroup" aria-label="商品榜展示条数">
          {topNOptions.map((n) => (
            <button
              key={n}
              type="button"
              role="radio"
              aria-checked={rank.topN === n}
              className={rank.topN === n ? 'primary' : undefined}
              disabled={!rank.enabled}
              onClick={() => update({ topN: n })}
            >
              {n} 个
            </button>
          ))}
        </div>
      </Row>
      <Row label="排序口径">
        <div className="radios" role="radiogroup" aria-label="商品榜排序口径">
          {SORT_BY_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              role="radio"
              aria-checked={rank.sortBy === opt.value}
              className={rank.sortBy === opt.value ? 'primary' : undefined}
              disabled={!rank.enabled}
              onClick={() => update({ sortBy: opt.value })}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </Row>
      <Row label="采集与展示内容" desc="至少保留一项；勾选后提词屏与大屏采集同步生效。">
        <div className="radios" role="group" aria-label="采集与展示内容">
          {COLLECT_FIELD_OPTIONS.map((opt) => {
            const checked = rank.collectFields[opt.key]
            const lockedLast = checked && activeFieldCount <= 1
            return (
              <label key={opt.key} className={`radio${checked ? ' on' : ''}${!rank.enabled ? ' disabled' : ''}`} title={lockedLast ? '至少保留一项采集内容' : undefined}>
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={!rank.enabled || lockedLast}
                  onChange={(e) => toggleField(opt.key, e.target.checked)}
                />
                <span>{opt.label}</span>
              </label>
            )
          })}
        </div>
      </Row>
      <Toggle
        label="高亮「正在起量 / 点高转化低」提醒"
        desc="对点击突然上涨或点击高但转化偏低的商品做色条和胶囊高亮。"
        checked={rank.highlightSignals}
        disabled={!rank.enabled}
        onChange={(highlightSignals) => update({ highlightSignals })}
      />
      <p className="hint note">
        内置浏览器「直播大屏」标签采用纯只读采集（不点击、不修改页面）。也可以直接在主控制台「直播大屏状态条」随时切换采集内容、排序口径与前后台视图，无需进配置页。建议在大屏右上角「配置列表」勾选「曝光-点击转化率」和「点击-成交转化率」；未勾选点击转化时，提词屏会自动回退显示曝光-成交转化率。
      </p>
    </Section>
  )
}
