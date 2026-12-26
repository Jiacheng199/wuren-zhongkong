/** “讲解”一页：听到“N 号链接”以后怎么做、持续讲解、口令词、让模型判断（只显示状态）、话术记录 */
import { useState } from 'react'
import type { ConfigSection } from '@shared/ipc'
import {
  DEFAULT_PRODUCT_COLLECT_FIELDS,
  DEFAULT_PROMPTER_PRODUCT_RANK,
  PROMPTER_PRODUCT_RANK_TOP_N,
  type LiveScreenVariant,
  type ProductCollectFields,
  type ProductRankSortBy
} from '@shared/productMetrics'
import type { SessionConfig } from '@shared/types'
import { DEFAULT_KEEP_EXPLAIN, KEEP_EXPLAIN_INTERVAL } from '../../main/config/sanitize'
import { Choice, Fold, NumberInput, Row, Section, Toggle, WordList } from './fields'
import { LimitRow, limitText } from './limits'
import {
  EXPLAIN_LIMITS,
  TRANSCRIPT_NOTE,
  confirmToEnable,
  directExplainHint,
  directExplainUnused,
  explainMode,
  explainModeConfirm,
  explainModePatch,
  hasTranscriptApi,
  ipcErrorText,
  transcriptFolderError,
  type ExplainMode
} from './logic'
import { useModelApiStatus } from './ModelApiPanel'
import { modelApiLine } from './modelLine'

interface Props {
  config: SessionConfig
  onPatch: (p: Partial<SessionConfig>) => void
  onGo: (section: ConfigSection) => void
}

export function ExplainPanel({ config, onPatch, onGo }: Props) {
  return (
    <>
      <ModeSection config={config} onPatch={onPatch} />
      <KeepSection config={config} onPatch={onPatch} />
      <PrompterRankSection config={config} onPatch={onPatch} />
      <WordsSection config={config} onPatch={onPatch} onGo={onGo} />
      <TranscriptSection />
    </>
  )
}

export function ModeSection({ config, onPatch }: Pick<Props, 'config' | 'onPatch'>) {
  const mode = explainMode(config)
  const { limits } = config
  const sec = limits.autoCountdownSec
  const overrideManual = config.overrideManualWhileRunning !== false
  const scriptExplains = config.timeline.some((r) => r.enabled && r.action.kind === 'explain')
  const setLimits = (next: SessionConfig['limits']): void => onPatch({ limits: next })
  // 倒数秒数紧跟在“倒数后自动讲”下面；没选它的时候收在“间隔和限制”里，照样能改
  const folded = EXPLAIN_LIMITS.filter((k) => mode !== 'auto' || k !== 'autoCountdownSec')
  const countdownDesc = '填 0 就是不倒数，直接讲。评论回复也用这个数。'
  return (
    <Section title="听到“N 号链接”以后">
      <Choice<ExplainMode>
        name="explainMode"
        label="听到“N 号链接”以后"
        value={mode === 'off' ? undefined : mode}
        options={[
          { value: 'hint', label: '只提示', desc: '控制台提醒该讲几号，你自己去点。' },
          { value: 'confirm', label: '我确认后再讲', desc: '控制台弹出卡片，你点确认，软件去点讲解。' },
          { value: 'auto', label: '倒数后自动讲', desc: sec > 0 ? `倒数 ${sec} 秒后自己讲，倒数时可以取消。` : '现在倒数填的是 0 秒，会直接讲。' },
          { value: 'direct', label: '听到就直接讲', desc: '马上讲，不倒数，也不用你确认。' }
        ]}
        onChange={(next) => {
          const text = explainModeConfirm(next)
          if (confirmToEnable(text !== null, () => window.confirm(text ?? ''))) onPatch(explainModePatch(config, next))
        }}
      />
      {mode === 'off' && <p className="warn note">讲解现在是关着的，听到口令什么都不做。选上面一项就会打开。</p>}
      {mode === 'auto' && <LimitRow limitKey="autoCountdownSec" limits={limits} onChange={setLimits} desc={countdownDesc} />}
      {(mode === 'auto' || mode === 'direct') && (
        <p className="hint note">
          认不准是哪个商品时，仍然弹出卡片等你确认。{mode === 'direct' && '听着像在回应观众的话，只提示。'}
          {mode === 'direct' && scriptExplains && '直播脚本里的讲解，也等你确认。'}
        </p>
      )}
      {(mode === 'auto' || mode === 'direct') && directExplainHint(config.products) && <p className="warn note">{directExplainHint(config.products)}</p>}
      {directExplainUnused(config) && mode !== 'off' && <p className="hint note">以前打开过“听到就直接讲”，但没有起作用，现在按上面选中的来。想直接讲，选最后一项。</p>}
      <Toggle
        label="接管中允许覆盖我在百应页面上的手动操作"
        desc="默认开启：运行中讲解状态变化不退出接管，自动讲解与续弹可直接覆盖你在百应页面上的点击，直到你主动点「一键接管 / 暂停」。关闭后恢复“手动点过后让 10 秒”。"
        checked={overrideManual}
        onChange={(next) => onPatch({ overrideManualWhileRunning: next })}
      />
      <Fold
        title="间隔和限制"
        summary={`同一个商品 ${limitText(limits, 'explainDedupeSec')}内不重复 · 卡片 ${limitText(limits, 'confirmExpireSec')}作废 · ${overrideManual ? '运行中直接覆盖手动操作' : `你点过后让 ${limitText(limits, 'manualPrioritySec')}`} · 点击隔 ${limitText(limits, 'minClickIntervalMs')}`}
      >
        {folded.map((k) => (
          <LimitRow key={k} limitKey={k} limits={limits} onChange={setLimits} desc={k === 'autoCountdownSec' ? `自动讲解、自动发评论回复时用。填 0 就是不倒数。` : undefined} />
        ))}
      </Fold>
    </Section>
  )
}

/** 持续讲解：讲解成功后自动续弹讲解卡（CLAUDE.md 第 8 条） */
function KeepSection({ config, onPatch }: Pick<Props, 'config' | 'onPatch'>) {
  const keep = config.keepExplain ?? DEFAULT_KEEP_EXPLAIN
  const { min, max } = KEEP_EXPLAIN_INTERVAL
  const out = !Number.isInteger(keep.intervalSec) || keep.intervalSec < min || keep.intervalSec > max
  const mode = explainMode(config)
  const usable = mode !== 'hint' && mode !== 'off'
  return (
    <Section title="持续讲解">
      <Toggle
        label="隔一会儿自动再弹一次讲解卡"
        desc="讲解成功后开始，换商品、取消讲解、一键接管或下播就停。"
        checked={keep.enabled}
        disabled={!usable}
        onChange={(enabled) => onPatch({ keepExplain: { ...keep, enabled } })}
      />
      <Row label="隔多久弹一次" desc={out ? <span className="warn">超出能填的范围，保存时会自动改到范围内。</span> : undefined}>
        <NumberInput
          ariaLabel="隔多久弹一次讲解卡"
          value={keep.intervalSec}
          width={72}
          invalid={out}
          disabled={!usable}
          onCommit={(n) => n !== undefined && onPatch({ keepExplain: { ...keep, intervalSec: n } })}
        />
        <span className="unit">秒</span>
        <span className="range">
          {min}–{max}
        </span>
      </Row>
      {!usable && (
        <p className="warn note">
          现在用不了：上面选的是{mode === 'off' ? '关着' : '“只提示”'}，要先换成另外三项之一。{keep.enabled && '开关还留着，换了以后就起作用。'}
        </p>
      )}
    </Section>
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
        label="进入中控台后自动后台连接直播大屏"
        desc="进入百应直播中控台后自动在后台静默连接大屏数据页并保活采数，不切走当前操作页面。"
        checked={rank.autoConnect}
        disabled={!rank.enabled}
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
              disabled={!rank.enabled}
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

function WordsSection({ config, onPatch, onGo }: Props) {
  const { voice } = config
  const example = voice.explainVerbs[0] ?? '讲解'
  const judging = config.voiceIntentModel?.enabled === true
  const [status] = useModelApiStatus()
  const line = modelApiLine(status, 'intent')
  return (
    <Section title="口令">
      <div className="ui-row">
        <div className="ui-row-text">
          <b>讲解的口令词</b>
          <small>只说“3 号”、不带“链接”时，要有这些词才算。至少留一个。</small>
        </div>
        <div className="ui-row-extra">
          <WordList words={voice.explainVerbs} minCount={1} ariaLabel="添加讲解的口令词" placeholder="输入后回车添加" onChange={(explainVerbs) => onPatch({ voice: { ...voice, explainVerbs } })} />
        </div>
      </div>
      <div className="ui-row">
        <div className="ui-row-text">
          <b>停止口令</b>
          <small>说出来等同按“一键接管”，马上停下全部自动操作。至少留一个。</small>
        </div>
        <div className="ui-row-extra">
          <WordList words={voice.stopWords} minCount={1} ariaLabel="添加停止口令" placeholder="输入后回车添加" onChange={(stopWords) => onPatch({ voice: { ...voice, stopWords } })} />
        </div>
      </div>
      <Row
        label="让模型判断是不是真要讲"
        desc={
          judging && line && !line.ready ? (
            <span className="warn">{line.text}，现在还是按原来的规则判断。</span>
          ) : (
            '提到“N 号链接”时，分清是要讲，还是在回应观众。'
          )
        }
      >
        <span className={judging ? 'ok' : 'muted'}>{judging ? '开着' : '关着'}</span>
        <button className="link" onClick={() => onGo('ai')}>
          去“AI 模型”页改
        </button>
      </Row>
      <Fold title="哪些话算口令" summary="说到“N 号链接”就算">
        <ul className="tips">
          <li>说到“N 号链接”就算，不要求固定说法，比如“{example} 3 号链接”“我现在给大家介绍一下 3 号链接”。</li>
          <li>说“不讲”“讲完了”“卖完了”这类的不算。</li>
          <li>感谢下单、向观众确认、复述观众提问的不算。</li>
          <li>只认号码，不认商品名。</li>
        </ul>
      </Fold>
    </Section>
  )
}

/** 话术记录：说明 + 打开文件夹 */
function TranscriptSection() {
  const [error, setError] = useState<string | null>(null)
  const available = hasTranscriptApi(window)
  return (
    <Section title="话术记录">
      <Row label="主播说过的话" desc={TRANSCRIPT_NOTE}>
        {available ? (
          <button
            onClick={() => {
              setError(null)
              window.wzk.openTranscriptFolder().then(
                (r) => setError(transcriptFolderError(r)),
                (e) => setError(ipcErrorText(e))
              )
            }}
          >
            打开文件夹
          </button>
        ) : (
          <span className="muted">请在软件里打开</span>
        )}
      </Row>
      {error && <p className="error">{error}</p>}
    </Section>
  )
}
