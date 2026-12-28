/** “直播脚本”一页：规则编辑、脚本模板、暂缓的几项（改价、秒杀、福袋、优惠券）怎么执行 */
import { useState } from 'react'
import type { ConfigSection } from '@shared/ipc'
import type { ActionKind, Product, SessionConfig, TimelineRule, TimelineTrigger } from '@shared/types'
import { Choice, Fold, NumberInput, Section, TextInput } from './fields'
import { LimitRow } from './limits'
import {
  applyTemplate,
  autoLevelConfirm,
  byCart,
  confirmToEnable,
  explainMode,
  LEVEL_LABEL,
  makeTemplate,
  newRule,
  PAUSED_LIMITS,
  pausedRuleCount,
  RULE_ACTIONS,
  ruleProblem,
  type ScriptTemplate
} from './logic'
import { deleteTemplate, loadTemplates, saveTemplate } from './templates'

const TRIGGERS: { type: TimelineTrigger['type']; label: string }[] = [
  { type: 'atMinute', label: '开播后第 N 分钟' },
  { type: 'everyMinutes', label: '每隔 N 分钟' },
  { type: 'onlineAbove', label: '在线人数超过 N' },
  { type: 'onProduct', label: '讲到某个商品' }
]


function defaultTrigger(type: TimelineTrigger['type'], products: Product[]): TimelineTrigger {
  switch (type) {
    case 'atMinute':
      return { type, minute: 10 }
    case 'everyMinutes':
      return { type, minutes: 15 }
    case 'onlineAbove':
      return { type, count: 500 }
    case 'onProduct':
      return { type, productId: [...products].sort(byCart)[0]?.id ?? '' }
  }
}

function ProductSelect(props: { value: string | undefined; products: Product[]; onChange: (id: string) => void }) {
  const known = props.products.some((p) => p.id === props.value)
  return (
    <select value={props.value ?? ''} className={known ? undefined : 'invalid'} onChange={(e) => props.onChange(e.target.value)}>
      {!known && <option value={props.value ?? ''}>{props.value ? `（本场没有：${props.value}）` : '选商品'}</option>}
      {[...props.products].sort(byCart).map((p) => (
        <option key={p.id} value={p.id}>
          {p.cartIndex} 号 {p.shortName ?? p.title}
        </option>
      ))}
    </select>
  )
}

function RuleRow(props: { rule: TimelineRule; config: SessionConfig; onChange: (r: TimelineRule | null) => void }) {
  const { rule, config } = props
  const { products } = config
  const t = rule.trigger
  const a = rule.action
  const setTrigger = (trigger: TimelineTrigger): void => props.onChange({ ...rule, trigger })
  const setAction = (patch: Partial<TimelineRule['action']>): void => {
    const action = { ...a, ...patch }
    for (const k of Object.keys(action) as (keyof typeof action)[]) if (action[k] === undefined || action[k] === '') delete action[k]
    props.onChange({ ...rule, action })
  }
  const problem = rule.enabled ? ruleProblem(rule, config) : undefined
  const needsProduct = a.kind === 'explain' || a.kind === 'flashStart' || a.kind === 'flashEnd'

  return (
    <div className={rule.enabled ? 'rule' : 'rule disabled'}>
      <div className="rule-line">
        <label className="nowrap" title="停用的规则不会执行">
          <input type="checkbox" checked={rule.enabled} onChange={(e) => props.onChange({ ...rule, enabled: e.target.checked })} /> 启用
        </label>
        <TextInput ariaLabel="规则名称" value={rule.name} width={130} placeholder="规则名称" onCommit={(name) => props.onChange({ ...rule, name: name.trim() || '未命名规则' })} />
        <span className="label">当</span>
        <select aria-label="什么时候" value={t.type} onChange={(e) => setTrigger(defaultTrigger(e.target.value as TimelineTrigger['type'], products))}>
          {TRIGGERS.map((x) => (
            <option key={x.type} value={x.type}>
              {x.label}
            </option>
          ))}
        </select>
        {t.type === 'atMinute' && (
          <>
            N = <NumberInput value={t.minute} width={56} onCommit={(v) => setTrigger({ ...t, minute: Math.max(0, v ?? 0) })} /> 分钟
          </>
        )}
        {t.type === 'everyMinutes' && (
          <>
            N = <NumberInput value={t.minutes} width={56} onCommit={(v) => setTrigger({ ...t, minutes: Math.max(1, v ?? 1) })} /> 分钟，从第
            <NumberInput value={t.startMinute} width={56} placeholder={String(t.minutes)} onCommit={(v) => setTrigger(v === undefined ? { type: t.type, minutes: t.minutes } : { ...t, startMinute: Math.max(0, v) })} />
            分钟起
          </>
        )}
        {t.type === 'onlineAbove' && (
          <>
            N = <NumberInput value={t.count} width={70} onCommit={(v) => setTrigger({ ...t, count: Math.max(1, Math.round(v ?? 1)) })} /> 人
          </>
        )}
        {t.type === 'onProduct' && <ProductSelect value={t.productId} products={products} onChange={(productId) => setTrigger({ ...t, productId })} />}
        <button className="icon danger push-right" title="删掉这条规则" aria-label="删掉这条规则" onClick={() => props.onChange(null)}>
          ×
        </button>
      </div>
      <div className="rule-line">
        <span className="label indent">就</span>
        <select
          aria-label="做什么"
          value={a.kind}
          onChange={(e) => {
            const kind = e.target.value as ActionKind
            props.onChange({ ...rule, action: { kind, ...(a.productId ? { productId: a.productId } : {}) } })
          }}
        >
          {RULE_ACTIONS.map((x) => (
            <option key={x.kind} value={x.kind}>
              {x.label}
            </option>
          ))}
        </select>
        {needsProduct && <ProductSelect value={a.productId} products={products} onChange={(productId) => setAction({ productId })} />}
        {(a.kind === 'grantLuckyBag' || a.kind === 'grantCoupon') && (
          <TextInput
            value={a.targetName ?? ''}
            width={200}
            placeholder={a.kind === 'grantLuckyBag' ? '福袋在中控台里的名称' : '券在中控台里的名称'}
            onCommit={(v) => setAction({ targetName: v.trim() || undefined })}
          />
        )}
        {a.kind === 'flashStart' && (
          <>
            秒杀价 <NumberInput value={a.toPrice} width={64} placeholder="同商品表" onCommit={(v) => setAction({ toPrice: v })} /> 元，库存
            <NumberInput value={a.toStock} width={56} placeholder="同商品表" onCommit={(v) => setAction({ toStock: v })} />，持续
            <NumberInput value={a.durationMinutes} width={48} onCommit={(v) => setAction({ durationMinutes: v })} /> 分钟后恢复原价
          </>
        )}
        {a.kind === 'prompterNotice' && <TextInput value={a.notice ?? ''} width={340} placeholder="提词屏上显示的话" onCommit={(v) => setAction({ notice: v.trim() || undefined })} />}
      </div>
      {problem && <div className="rule-problem">⚠ {problem}</div>}
    </div>
  )
}

/** 脚本到点讲解时怎么做：只看讲解那一档。“听到就直接讲”只管口令，脚本里的照样要确认 */
const SCRIPT_EXPLAIN: Record<ReturnType<typeof explainMode>, string> = {
  off: '讲解关着，到点什么都不做',
  hint: '到点只提示',
  confirm: '到点等你确认',
  direct: '到点等你确认',
  auto: '到点倒数后自动讲'
}

export function TimelinePanel(props: {
  config: SessionConfig
  onChange: (rules: TimelineRule[]) => void
  onPatch: (p: Partial<SessionConfig>) => void
  onGo: (section: ConfigSection) => void
}) {
  const { config } = props
  const rules = config.timeline
  const [templates, setTemplates] = useState<ScriptTemplate[]>(loadTemplates)
  const [tplName, setTplName] = useState('')
  const [notice, setNotice] = useState<string>()

  const use = (tpl: ScriptTemplate, mode: 'replace' | 'append'): void => {
    if (mode === 'replace' && rules.length && !window.confirm(`用模板「${tpl.name}」替换现在的 ${rules.length} 条规则？`)) return
    const { rules: next, unresolved } = applyTemplate(tpl, config.products)
    props.onChange(mode === 'replace' ? next : [...rules, ...next])
    setNotice(unresolved.length ? `已套用「${tpl.name}」，有几条要手动改：${unresolved.join('；')}` : `已套用「${tpl.name}」（${next.length} 条），记得保存`)
  }

  return (
    <>
    <Section
      title="直播脚本"
      hint="到点自动提醒或执行，时间从开播算起。控制台会提前 5 分钟列出来，可以跳过。"
      actions={<button onClick={() => props.onChange([...rules, newRule()])}>+ 添加规则</button>}
    >
      {rules.map((r) => (
        <RuleRow
          key={r.id}
          rule={r}
          config={config}
          onChange={(next) => props.onChange(next ? rules.map((x) => (x.id === r.id ? next : x)) : rules.filter((x) => x.id !== r.id))}
        />
      ))}
      {!rules.length && <p className="empty">还没有规则。点“添加规则”，或者从下面的模板套用。</p>}
      {rules.some((r) => r.enabled && r.trigger.type === 'onlineAbove') && (
        <p className="hint">在线人数从直播大屏的“数据”那一屏读，大屏没连上、或者你把它一直停在别的屏时，这类规则不会触发。要连续超过 30 秒才算，中间切屏、读不到时按上一个数算，最多 20 秒；大屏显示成“1.2万”这样时，会差几百人。</p>
      )}
      {rules.some((r) => r.enabled && r.action.kind === 'explain') && (
        <p className="hint">
          脚本里的讲解：{SCRIPT_EXPLAIN[explainMode(config)]}。
          <button className="link" onClick={() => props.onGo('explain')}>
            去“讲解”页改
          </button>
        </p>
      )}

      <div className="templates">
        <h3>脚本模板</h3>
        <div className="row-actions">
          <input aria-label="模板名称" value={tplName} placeholder="模板名称，例如“周末专场”" style={{ width: 220 }} onChange={(e) => setTplName(e.target.value)} />
          <button
            disabled={!rules.length}
            onClick={() => {
              setTemplates(saveTemplate(makeTemplate(tplName, rules, config.products)))
              setNotice(`已存成模板「${tplName.trim() || '未命名脚本'}」`)
              setTplName('')
            }}
          >
            把当前脚本存成模板
          </button>
        </div>
        {notice && <p className="notice">{notice}</p>}
        {templates.length > 0 && (
          <table className="grid">
            <tbody>
              {templates.map((tpl) => (
                <tr key={tpl.id}>
                  <td>{tpl.name}</td>
                  <td className="muted">
                    {tpl.rules.length} 条规则 · {new Date(tpl.savedAt).toLocaleString('zh-CN', { hour12: false })}
                  </td>
                  <td className="nowrap">
                    <button onClick={() => use(tpl, 'replace')}>套用（替换）</button> <button onClick={() => use(tpl, 'append')}>追加</button>{' '}
                    <button
                      className="danger"
                      onClick={() => {
                        if (window.confirm(`删掉模板「${tpl.name}」？`)) setTemplates(deleteTemplate(tpl.id))
                      }}
                    >
                      删除
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </Section>
      <PausedFold config={config} onPatch={props.onPatch} />
    </>
  )
}

const PAUSED_FEATURES = [
  { key: 'F1', name: '改价和秒杀', hint: '控制台提醒到点了，你自己去改价。' },
  { key: 'F3', name: '福袋和优惠券', hint: '控制台提醒到点了，你自己去发。' }
] as const

/** 暂缓的几项收在一起（CLAUDE.md 第 7、17 条）。脚本里用到了、或者改过设置，标题上看得出来 */
function PausedFold({ config, onPatch }: { config: SessionConfig; onPatch: (p: Partial<SessionConfig>) => void }) {
  const used = pausedRuleCount(config.timeline)
  const changed = PAUSED_FEATURES.some((f) => config.levels[f.key] !== 'hint')
  const levels = PAUSED_FEATURES.map((f) => `${f.name}：${LEVEL_LABEL[config.levels[f.key]]}`).join(' · ')
  return (
    <div className="section-fold">
      <Fold
        title="改价、秒杀、福袋、优惠券（暂缓）"
        summary={
          <span className={used || changed ? 'warn' : undefined}>
            {used > 0 && `脚本里有 ${used} 条用到 · `}
            {levels}
          </span>
        }
      >
        <p className="warn note">这几项还没有在真实的百应页面上验证过，建议先不要在正式直播里用。</p>
        {PAUSED_FEATURES.map((f) => {
          const cur = config.levels[f.key]
          return (
            <div className="ui-row" key={f.key}>
              <b className="ui-title">{f.name}</b>
              <Choice<'hint' | 'confirm' | 'auto'>
                name={f.key}
                label={f.name}
                value={cur === 'off' ? undefined : cur}
                options={[
                  { value: 'hint', label: LEVEL_LABEL.hint, desc: f.hint },
                  { value: 'confirm', label: LEVEL_LABEL.confirm, desc: '控制台弹出卡片，你点确认，软件去做。' },
                  { value: 'auto', label: LEVEL_LABEL.auto, desc: '倒数 3 秒后自己做，倒数时可以取消。' }
                ]}
                onChange={(level) => {
                  if (level !== 'auto' || confirmToEnable(true, () => window.confirm(autoLevelConfirm(f.key)))) onPatch({ levels: { ...config.levels, [f.key]: level } })
                }}
              />
              {cur === 'off' && <p className="warn note">现在是关着的，脚本到点什么都不做。选上面一项就会打开。</p>}
            </div>
          )
        })}
        {PAUSED_LIMITS.map((k) => (
          <LimitRow key={k} limitKey={k} limits={config.limits} onChange={(limits) => onPatch({ limits })} />
        ))}
      </Fold>
    </div>
  )
}
