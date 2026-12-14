/** 号码口令模板、档位、各项限制 */
import type { SessionConfig, VoiceCommandTemplate } from '@shared/types'
import { DEFAULT_KEEP_EXPLAIN, KEEP_EXPLAIN_INTERVAL, LIMIT_RULES } from '../../main/config/sanitize'
import { NumberInput, Section, WordList } from './fields'
import { useState } from 'react'
import { DIRECT_EXPLAIN_CONFIRM, INTENT_MODEL_CONFIRM, autoLevelConfirm, TRANSCRIPT_NOTE, confirmToEnable, directExplainHint, hasTranscriptApi, ipcErrorText, transcriptFolderError } from './logic'

export function VoicePanel(props: {
  voice: VoiceCommandTemplate
  onChange: (v: VoiceCommandTemplate) => void
  directExplain: boolean
  onDirectExplain: (enabled: boolean) => void
  intentModel: boolean
  onIntentModel: (enabled: boolean) => void
  productCount: number
}) {
  const { voice } = props
  const example = voice.explainVerbs[0] ?? '讲解'
  return (
    <Section
      title="号码口令"
      hint={
        <>
          主播说到“N 号链接”就认，不要求固定格式（“{example} 3 号链接”“我现在给大家介绍一下 3 号链接”都算）；只说“3 号”不带“链接”时要带下面的动作词。明确是否定、已经讲完、卖完的不算。不按商品名识别。
        </>
      }
    >
      <div className="field">
        <label>动作词</label>
        <WordList words={voice.explainVerbs} minCount={1} placeholder="输入后回车添加" onChange={(explainVerbs) => props.onChange({ ...voice, explainVerbs })} />
      </div>
      <div className="field">
        <label>停止口令</label>
        <div>
          <WordList words={voice.stopWords} minCount={1} placeholder="输入后回车添加" onChange={(stopWords) => props.onChange({ ...voice, stopWords })} />
          <p className="hint">说出停止口令等同按“一键接管”：立刻停下全部自动操作。至少要留一个。</p>
        </div>
      </div>
      <div className="field">
        <label>直接讲解</label>
        <div>
          <label className="nowrap">
            <input
              type="checkbox"
              checked={props.directExplain}
              onChange={(e) => {
                const next = e.target.checked
                if (confirmToEnable(next, () => window.confirm(DIRECT_EXPLAIN_CONFIRM))) props.onDirectExplain(next)
              }}
            />{' '}
            <b>听到口令直接讲解（不用点确认）</b>
          </label>
          <p className="hint">主播说到“N 号链接”，能通过商品表或页面核对商品时，软件直接点讲解；拿不准时仍然出卡片等确认。一键接管后不执行。</p>
          {props.productCount === 0 && <p className="warn">{directExplainHint([])}</p>}
        </div>
      </div>
      <div className="field">
        <label>模型复核</label>
        <div>
          <label className="nowrap">
            <input
              type="checkbox"
              checked={props.intentModel}
              onChange={(e) => {
                const next = e.target.checked
                if (confirmToEnable(next, () => window.confirm(INTENT_MODEL_CONFIRM))) props.onIntentModel(next)
              }}
            />{' '}
            <b>提到“N 号链接”时让模型判断是不是真要讲</b>
          </label>
          <p className="hint">
            “感谢下单 8 号链接”“你问的是 8 号链接吗”这类不是要讲解的话，规则拿不准时由模型来判断。用的是“评论回复”里填的模型接口；模型超时或出错时按规则判断。每次复核大约多等半秒到一秒。
          </p>
        </div>
      </div>
      <TranscriptRow />
    </Section>
  )
}

const FEATURES: { key: 'F1' | 'F2' | 'F3'; name: string; desc: string }[] = [
  { key: 'F2', name: '讲解', desc: '听到号码口令后讲解对应商品' },
  { key: 'F1', name: '改价和秒杀', desc: '按脚本开始、结束秒杀' },
  { key: 'F3', name: '福袋和优惠券', desc: '按脚本发放已建好的福袋和券' }
]

export function LevelsPanel(props: { levels: SessionConfig['levels']; onChange: (l: SessionConfig['levels']) => void }) {
  return (
    <Section title="各功能档位" hint="提示档：软件只提醒，由人在中控台里点。确认档：软件准备好，由人一键确认后执行。自动档：倒数几秒后软件自己执行，倒数时可以取消；默认不选，要用自己选。倒数几秒在下面“各项限制”里改。">
      <table className="grid levels">
        <tbody>
          {FEATURES.map((f) => {
            const cur = props.levels[f.key]
            return (
              <tr key={f.key}>
                <td className="feature">
                  <b>{f.name}</b>
                  <div className="muted">{f.desc}</div>
                </td>
                <td>
                  <div className="radios">
                    {(
                      [
                        ['hint', '提示'],
                        ['confirm', '确认']
                      ] as const
                    ).map(([v, label]) => (
                      <label key={v} className={cur === v ? 'radio on' : 'radio'}>
                        <input type="radio" name={f.key} checked={cur === v} onChange={() => props.onChange({ ...props.levels, [f.key]: v })} />
                        {label}
                      </label>
                    ))}
                    <label className={cur === 'auto' ? 'radio on' : 'radio'} title="倒数后自己执行，倒数时可以取消">
                      <input
                        type="radio"
                        name={f.key}
                        checked={cur === 'auto'}
                        onChange={() => {
                          if (cur !== 'auto' && confirmToEnable(true, () => window.confirm(autoLevelConfirm(f.key)))) props.onChange({ ...props.levels, [f.key]: 'auto' })
                        }}
                      />
                      自动 <span className="muted">（倒数后自己执行）</span>
                    </label>
                    {cur === 'off' && <span className="warn">开播自检把这个功能关了</span>}
                  </div>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </Section>
  )
}

type LimitKey = keyof SessionConfig['limits']
const LIMIT_ORDER: LimitKey[] = ['autoCountdownSec', 'grantMinIntervalMin', 'grantMaxPerSession', 'explainDedupeSec', 'priceChangeConfirmRatio', 'manualPrioritySec', 'confirmExpireSec', 'minClickIntervalMs']

export function LimitsPanel(props: { limits: SessionConfig['limits']; onChange: (l: SessionConfig['limits']) => void }) {
  return (
    <Section title="各项限制" hint="超出范围的数会在保存时自动改到范围内。">
      <table className="grid limits">
        <tbody>
          {LIMIT_ORDER.map((key) => {
            const rule = LIMIT_RULES[key]
            const v = props.limits[key]
            const out = v < rule.min || v > rule.max || (rule.integer && !Number.isInteger(v))
            return (
              <tr key={key}>
                <td>{rule.label}</td>
                <td className="nowrap">
                  <NumberInput value={v} width={90} invalid={out} onCommit={(n) => n !== undefined && props.onChange({ ...props.limits, [key]: n })} /> <span className="muted">{rule.unit}</span>
                </td>
                <td className="muted">
                  范围 {rule.min}–{rule.max}
                  {key === 'priceChangeConfirmRatio' ? `（${Math.round(v * 100)}%）` : ''}
                  {rule.note ? `。${rule.note}` : ''}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </Section>
  )
}

type KeepExplain = NonNullable<SessionConfig['keepExplain']>

/** 持续讲解：确认一次讲解后，自动续弹“弹出讲解卡”（CLAUDE.md 第 8 条，唯一的自动例外） */
export function KeepExplainPanel(props: { value: KeepExplain | undefined; f2Level: SessionConfig['levels']['F2']; onChange: (v: KeepExplain) => void }) {
  const v = props.value ?? DEFAULT_KEEP_EXPLAIN
  const usable = props.f2Level === 'confirm' || props.f2Level === 'auto'
  const { min, max } = KEEP_EXPLAIN_INTERVAL
  const out = !Number.isInteger(v.intervalSec) || v.intervalSec < min || v.intervalSec > max
  const why = props.f2Level === 'off' ? '讲解（F2）被开播自检关掉了' : '讲解（F2）现在是提示档，要先在上面改成确认档或自动档'
  return (
    <Section
      title="持续讲解"
      hint="讲解成功后，软件每隔这么多秒自动点一次“弹出讲解卡”，不再逐次确认；换品、手动取消讲解、一键接管、下播或点“停止”时结束。需要讲解（F2）在确认档或自动档。"
    >
      <div className={usable ? 'keep-explain' : 'keep-explain disabled'}>
        <label className="nowrap" title={usable ? undefined : why}>
          <input type="checkbox" disabled={!usable} checked={v.enabled} onChange={(e) => props.onChange({ ...v, enabled: e.target.checked })} /> 持续讲解
        </label>
        <span className="nowrap">
          间隔 <NumberInput value={v.intervalSec} width={70} invalid={out} disabled={!usable} onCommit={(n) => n !== undefined && props.onChange({ ...v, intervalSec: n })} /> 秒
        </span>
        <span className="muted">
          范围 {min}–{max} 秒的整数，默认 {DEFAULT_KEEP_EXPLAIN.intervalSec} 秒
        </span>
      </div>
      {!usable && <p className="warn">现在用不了：{why}。{v.enabled ? '已经打开的开关在 F2 改回确认档前不起作用。' : ''}</p>}
    </Section>
  )
}

/** 话术记录：说明 + 打开文件夹 */
function TranscriptRow() {
  const [error, setError] = useState<string | null>(null)
  const available = hasTranscriptApi(window)
  return (
    <div className="field">
      <label>话术记录</label>
      <div>
        <p className="hint" style={{ marginTop: 5 }}>{TRANSCRIPT_NOTE}</p>
        {available ? (
          <button
            style={{ marginTop: 6 }}
            onClick={() => {
              setError(null)
              window.wzk.openTranscriptFolder().then(
                (r) => setError(transcriptFolderError(r)),
                (e) => setError(ipcErrorText(e))
              )
            }}
          >
            打开话术记录文件夹
          </button>
        ) : (
          <p className="muted">这个环境里打不开文件夹，请在软件里打开开播配置。</p>
        )}
        {error && <p className="error">{error}</p>}
      </div>
    </div>
  )
}
