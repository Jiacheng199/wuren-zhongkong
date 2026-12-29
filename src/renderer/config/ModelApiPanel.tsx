/**
 * “保存接口和模型”分别保存语音识别和文字模型设置。读列表和试用只涉及文字接口。
 * 密钥只写不读：界面上只知道“填没填”，从来拿不到原文。
 */
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { ASR_MODELS, type AppSettingsStatus, type ModelApiStatus, type ModelHealth, type ModelPurpose } from '@shared/types'
import { isDeepSeek } from '@shared/deepseek'
import { Choice, Row, Section, Toggle } from './fields'
import {
  BAILIAN_MODEL,
  asrKeyAllowed,
  asrKeyUsable,
  buildAiInput,
  changeUrl,
  formDirty,
  formFromStatus,
  formProblem,
  formUrl,
  healthNotes,
  listNote as listResultNote,
  modelFor,
  modelOptions,
  needsSave,
  ownKeyKept,
  refreshForm,
  switchProvider,
  testNote,
  willHaveKey,
  type AiForm,
  type KeySource,
  type Provider,
  type ResultNote
} from './aiLogic'
import { hasAppSettingsApi, hasModelApi, ipcErrorText } from './logic'
import './ai.css'

/** 读模型接口的状态；没有 window.wzk.getModelApi 时返回 'unavailable' */
export function useModelApiStatus(): [ModelApiStatus | null | 'unavailable', (s: ModelApiStatus) => void] {
  const available = hasModelApi(window)
  const [status, setStatus] = useState<ModelApiStatus | null>(null)
  useEffect(() => {
    if (!available) return
    let alive = true
    window.wzk.getModelApi().then(
      (s) => alive && setStatus(s),
      () => undefined
    )
    return () => {
      alive = false
    }
  }, [available])
  return [available ? status : 'unavailable', setStatus]
}

/** 每次切回这一页重新读语音模型和密钥状态 */
function useSpeechSettings(active: boolean) {
  const [settings, setSettings] = useState<AppSettingsStatus | null | 'unavailable'>(null)
  useEffect(() => {
    if (!active) return
    if (!hasAppSettingsApi(window)) return setSettings('unavailable')
    let alive = true
    window.wzk.getAppSettings().then(
      (s) => alive && setSettings(s),
      () => alive && setSettings((s) => s ?? 'unavailable')
    )
    return () => {
      alive = false
    }
  }, [active])
  return [settings, setSettings] as const
}

/** 直播里最近答得怎么样：看得见这一页时每 3 秒读一次，也可以叫它马上读一次。旧版主程序没有这个，一直是 undefined */
function useModelHealth(active: boolean) {
  const [health, setHealth] = useState<ModelHealth>()
  const read = useCallback(async (): Promise<void> => {
    try {
      const h = await window.wzk?.getModelHealth?.()
      if (h) setHealth(h)
    } catch {
      // 读不到就先显示上一次的
    }
  }, [])
  useEffect(() => {
    if (!active || typeof window.wzk?.getModelHealth !== 'function') return
    void read()
    const timer = setInterval(() => void read(), 3000)
    return () => clearInterval(timer)
  }, [active, read])
  return [health, read] as const
}

/** 能选也能手填的模型框。箭头键选、回车定、Esc 收起 */
function ModelBox(props: { label: string; value: string; models: string[]; provider: Provider; placeholder?: string; onChange: (v: string) => void }) {
  const id = useId()
  const [open, setOpen] = useState(false)
  // 刚点开时列出全部，打了字才按字筛
  const [typed, setTyped] = useState(false)
  const [at, setAt] = useState(-1)
  const listRef = useRef<HTMLUListElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const options = modelOptions(props.models, props.provider, typed ? props.value : '')

  const show = (): void => {
    setTyped(false)
    setAt(-1)
    setOpen(true)
  }
  const pick = (m: string): void => {
    props.onChange(m)
    setOpen(false)
  }
  useEffect(() => {
    if (open && at >= 0) listRef.current?.children[at]?.scrollIntoView?.({ block: 'nearest' })
  }, [open, at])

  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      if (!open) return show()
      if (options.length) setAt((i) => (e.key === 'ArrowDown' ? (i + 1) % options.length : i <= 0 ? options.length - 1 : i - 1))
    } else if (e.key === 'Enter' && open) {
      const m = options[at]
      if (m) pick(m)
      else setOpen(false)
    } else if (e.key === 'Escape' && open) {
      e.stopPropagation()
      setOpen(false)
    }
  }

  return (
    <span className="ai-combo" onBlur={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setOpen(false)}>
      <input
        ref={inputRef}
        role="combobox"
        aria-label={props.label}
        aria-expanded={open}
        aria-controls={`${id}-list`}
        aria-activedescendant={open && at >= 0 ? `${id}-${at}` : undefined}
        aria-autocomplete="list"
        value={props.value}
        placeholder={props.placeholder ?? '选一个，或照服务商的写法填'}
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => {
          props.onChange(e.target.value)
          setTyped(true)
          setAt(-1)
          setOpen(true)
        }}
        onKeyDown={onKey}
      />
      <button
        type="button"
        className="ai-combo-btn"
        aria-label={`${props.label}：展开可选的模型`}
        tabIndex={-1}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          inputRef.current?.focus()
          if (open) setOpen(false)
          else show()
        }}
      >
        ▾
      </button>
      {open && (options.length > 0 || !typed) && (
        <ul className="ai-combo-list" id={`${id}-list`} role="listbox" ref={listRef}>
          {options.map((m, i) => (
            <li
              key={m}
              id={`${id}-${i}`}
              role="option"
              aria-selected={m === props.value}
              className={i === at ? 'at' : undefined}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(m)}
            >
              {m}
              {props.provider === 'bailian' && m === BAILIAN_MODEL && <small>推荐</small>}
            </li>
          ))}
          {!options.length && <li className="ai-combo-empty">还没有可选的，点“读取可选模型”，或直接填</li>}
        </ul>
      )}
    </span>
  )
}

type Busy = 'save' | 'list' | ModelPurpose

export interface ModelApiPanelProps {
  status: ModelApiStatus | null | 'unavailable'
  onStatus: (s: ModelApiStatus) => void
  /** 这一页现在看不看得见（默认看得见）。重新看见时再读一次语音密钥填没填 */
  active?: boolean
  /** 接口和模型有没有没保存的修改；变了才回调，卸载时回调 false */
  onDirtyChange?: (dirty: boolean) => void
  /** 见 AiPanelProps.focus */
  focus?: number
}

export function ModelApiPanel(props: ModelApiPanelProps) {
  const active = props.active !== false
  const [settings, setSettings] = useSpeechSettings(active)
  if (props.status === 'unavailable') {
    return (
      <Section title="接口">
        <p className="muted">这里读不到接口设置，请在软件里打开开播配置。</p>
      </Section>
    )
  }
  if (!props.status || settings === null) {
    return (
      <Section title="接口">
        <p className="muted">正在读取…</p>
      </Section>
    )
  }
  return <ModelApiForm {...props} status={props.status} active={active} speech={settings === 'unavailable' ? undefined : settings} onSpeech={setSettings} />
}

function ModelApiForm(props: ModelApiPanelProps & { status: ModelApiStatus; active: boolean; speech?: AppSettingsStatus; onSpeech: (s: AppSettingsStatus) => void }) {
  const { status, speech } = props
  const hasAsrKey = speech?.hasAsrKey === true
  const [asrDraft, setAsrDraft] = useState<string>()
  const asrDirty = asrDraft !== undefined && asrDraft !== speech?.asrModel
  const [form, setForm] = useState<AiForm>(() => formFromStatus(status, hasAsrKey))
  // 切回这一页时状态会重新读：没改过的表单跟着更新，改了没保存的留着
  const [seen, setSeen] = useState({ status, hasAsrKey })
  if (seen.status !== status || seen.hasAsrKey !== hasAsrKey) {
    setSeen({ status, hasAsrKey })
    setForm(refreshForm(form, seen, { status, hasAsrKey }))
  }
  const [busy, setBusy] = useState<Busy | null>(null)
  const [saveNote, setSaveNote] = useState<ResultNote | null>(null)
  const [listNote, setListNote] = useState<ResultNote | null>(null)
  const [results, setResults] = useState<Partial<Record<ModelPurpose, ResultNote>>>({})
  const [models, setModels] = useState<string[]>([])
  // 改过表单就加一：还在路上的结果对不上现在的设置，回来了也不显示
  const version = useRef(0)

  const change = (next: AiForm): void => {
    version.current++
    setForm(next)
    setSaveNote(null)
    setListNote(null)
    setResults({})
  }
  const set = (p: Partial<AiForm>): void => change({ ...form, ...p })

  const unsaved = needsSave(form, status, hasAsrKey)
  const apiDirty = formDirty(form, status, hasAsrKey)
  const dirty = apiDirty || asrDirty
  // 只改语音时不能把未保存的推荐值写入评论接口，尤其是从环境变量读取的配置。
  const speechOnly = asrDirty && !apiDirty
  const { active, focus } = props
  const [health, readHealth] = useModelHealth(active)
  const intentRow = useRef<HTMLDivElement>(null)
  const [lit, setLit] = useState(false)
  const loaded = health !== undefined
  // 最近的情况晚一步读到，会把这一格撑高：读到以后再滚一次，免得下半截被保存条挡住
  useEffect(() => {
    if (!focus) return
    intentRow.current?.scrollIntoView?.({ block: 'center' })
    setLit(true)
    const timer = setTimeout(() => setLit(false), 6000)
    return () => clearTimeout(timer)
  }, [focus, loaded])
  // 离开过这一页，密钥可能在别处换过：以前试出来的结果不再算数
  useEffect(() => {
    if (!active) setResults({})
  }, [active])

  const onDirtyRef = useRef(props.onDirtyChange)
  onDirtyRef.current = props.onDirtyChange
  const reported = useRef(false)
  useEffect(() => {
    if (dirty === reported.current) return
    reported.current = dirty
    onDirtyRef.current?.(dirty)
  }, [dirty])
  useEffect(
    () => () => {
      reported.current = false
      onDirtyRef.current?.(false)
    },
    []
  )

  const problem = formProblem(form, status, hasAsrKey)
  const keyReady = willHaveKey(form, status, hasAsrKey)
  const canStoreKey = status.canStoreKey !== false
  const asrUsable = asrKeyUsable(form, status, hasAsrKey)
  const keyKept = ownKeyKept(form, status)
  // 读列表只要地址和密钥；试一下还要选好模型
  const readBlocked = busy !== null || (unsaved && problem !== null) || !keyReady

  /** 保存；成功返回 true */
  const saveApi = async (): Promise<boolean> => {
    setSaveNote(null)
    const v = version.current
    try {
      const next = await window.wzk.setModelApi(buildAiInput(form, status))
      props.onStatus(next)
      // 保存的这一会儿又改了：留着新改的，不用存下来的盖掉
      if (version.current !== v) return false
      // “用同一个”刚取消、还没选模型时，别因为保存又勾回去
      setForm({ ...formFromStatus(next, hasAsrKey), intentSame: form.intentSame })
      setSaveNote(next.hasKey ? { kind: 'ok', text: '已保存' } : { kind: 'warn', text: '已保存，但还没有密钥，模型用不了' })
      return true
    } catch (e) {
      setSaveNote({ kind: 'error', text: `没保存：${ipcErrorText(e)}` })
      return false
    }
  }

  const run = async (what: Busy, job?: (stale: () => boolean) => Promise<void>): Promise<void> => {
    setBusy(what)
    const v = version.current
    try {
      const writeApi = what === 'save' ? !speechOnly : unsaved
      if (writeApi && !(await saveApi())) return
      if (what === 'save' && asrDirty) {
        try {
          props.onSpeech(await window.wzk.setAppSettings({ asrModel: asrDraft }))
          setAsrDraft(undefined)
          if (speechOnly) setSaveNote({ kind: 'ok', text: '语音识别模型已保存' })
        } catch (e) {
          setSaveNote({ kind: 'error', text: `${apiDirty ? '评论接口已保存，' : ''}语音识别模型没保存：${ipcErrorText(e)}` })
        }
      }
      await job?.(() => version.current !== v)
    } finally {
      setBusy(null)
    }
  }

  const test = (purpose: ModelPurpose): Promise<void> =>
    run(purpose, async (stale) => {
      setResults((r) => ({ ...r, [purpose]: undefined }))
      let note: ResultNote
      try {
        note = testNote(purpose, await window.wzk.testModelApi(purpose), purpose === 'reply' && !!form.thinking && isDeepSeek(formUrl(form, status)))
      } catch (e) {
        note = { kind: 'error', text: `没试成：${ipcErrorText(e)}` }
      }
      // 试通过了，下面那行“已经连着几次没答上来”要一起换掉，不能和“通了”同时挂着
      await readHealth()
      if (!stale()) setResults((r) => ({ ...r, [purpose]: note }))
    })

  const readModels = (): Promise<void> =>
    run('list', async (stale) => {
      setListNote(null)
      let note: ResultNote
      let got: string[] = []
      try {
        const r = await window.wzk.listModels()
        got = r.ok ? r.models.filter((name) => !ASR_MODELS.includes(name)) : []
        note = listResultNote({ ...r, models: got })
      } catch (e) {
        note = { kind: 'warn', text: `没读到：${ipcErrorText(e)}。可以直接手填` }
      }
      if (stale()) return
      setModels(got)
      setListNote(note)
    })

  const tryRow = (purpose: ModelPurpose): ReactNode => {
    const note = results[purpose]
    const missing = !modelFor(purpose, form)
    return (
      <>
        <button disabled={readBlocked || missing} onClick={() => void test(purpose)}>
          {busy === purpose ? '正在试…' : unsaved ? '保存并试一下' : '试一下'}
        </button>
        {missing && <p className="ai-result warn">{purpose === 'reply' ? '还没选模型，评论回复用不了模型起草' : '还没选模型，会按原来的规则走'}</p>}
        {note && (
          <p className={`ai-result ${note.kind}`} role="status">
            {note.text}
          </p>
        )}
        {health &&
          !missing &&
          healthNotes(purpose, health, form.intentSame).map((n) => (
            <p key={n.text} className={`ai-result ai-health ${n.kind}`}>
              {n.text}
            </p>
          ))}
      </>
    )
  }

  return (
    <div className="ai-api">
      <Section title="语音识别" hint="直播中切换模型会短暂重连。未开播时只保存选择。">
        {speech?.asrModel ? (
          <div className="ai-model">
            <div className="ai-model-name">
              <b>阿里云百炼</b>
              <small>当前模型：{speech.asrModel}</small>
            </div>
            <div className="ai-model-ctl">
              <select
                aria-label="语音识别用的模型"
                value={asrDraft ?? speech.asrModel}
                disabled={busy !== null}
                onChange={(e) => {
                  setAsrDraft(e.target.value === speech.asrModel ? undefined : e.target.value)
                  setSaveNote(null)
                }}
              >
                {!ASR_MODELS.includes(speech.asrModel) && <option>{speech.asrModel}</option>}
                {ASR_MODELS.map((name) => <option key={name}>{name}</option>)}
              </select>
              {speech.asrKeySource === 'none' && <span className="warn">还没填语音密钥，可在“这台电脑”里设置</span>}
            </div>
          </div>
        ) : <p className="warn">未能读取语音识别设置</p>}
      </Section>

      <Section
        title="每件事用哪个模型"
        hint="在模型框里选或手填，再点“试一下”：通没通、要多久，会写在旁边。地址和密钥在下面的“模型接口”里填。"
        actions={
          <button disabled={readBlocked} onClick={() => void readModels()}>
            {busy === 'list' ? '正在读…' : unsaved ? '保存并读取可选模型' : '读取可选模型'}
          </button>
        }
      >
        {listNote && (
          <p className={`ai-list-note ${listNote.kind}`} role="status">
            {listNote.text}
          </p>
        )}
        {isDeepSeek(formUrl(form, status)) && (
          <Toggle label="深度思考" desc="只管评论回复。默认关闭，开启后可能更慢、消耗更多 Token。判断口令和播素材要在 1.5 秒内答完，一直不用。" checked={!!form.thinking} disabled={busy !== null} onChange={(thinking) => set({ thinking })} />
        )}
        <div className="ai-model">
          <div className="ai-model-name">
            <b>评论回复</b>
            <small>当前模型：{status.model || '未设置'}{status.model && !status.hasKey && '（缺少密钥）'}</small>
          </div>
          <div className="ai-model-ctl">
            <ModelBox label="回复评论用的模型" value={form.model} models={models} provider={form.provider} onChange={(model) => set({ model })} />
            {tryRow('reply')}
          </div>
        </div>
        <div className={lit ? 'ai-model lit' : 'ai-model'} ref={intentRow}>
          <div className="ai-model-name">
            <b>判断口令和播素材</b>
            <small>当前模型：{modelFor('intent', status) || '未设置'}{modelFor('intent', status) && !status.hasKey && '（缺少密钥）'}</small>
            <small>主播说到“N 号链接”或素材触发词时，由它判断是不是真的要讲、要播。1.5 秒没答完就按规则走</small>
          </div>
          <div className="ai-model-ctl">
            <label className="ai-same">
              <input type="checkbox" checked={form.intentSame} onChange={(e) => set({ intentSame: e.target.checked, intentModel: !e.target.checked && !form.intentModel ? form.model : form.intentModel })} />
              和评论回复用同一个
            </label>
            {form.intentSame ? (
              <span className="ai-combo ai-same-name muted">{form.model.trim() || '还没选'}</span>
            ) : (
              <ModelBox label="判断主播意思用的模型" placeholder="没选就用评论回复的那个" value={form.intentModel} models={models} provider={form.provider} onChange={(intentModel) => set({ intentModel })} />
            )}
            {tryRow('intent')}
          </div>
        </div>
      </Section>

      <Section title="模型接口（地址和密钥）" hint="上面的模型都从这里连：选服务商、填密钥，点“保存接口和模型”，再到上面点“试一下”。">
        {status.source === 'env' && <p className="warn">现在用的是开发用的设置（{status.model}）。保存接口和模型后，改用这里填的。</p>}
        <Choice<Provider>
          name="ai-provider"
          value={form.provider}
          options={[
            { value: 'bailian', label: '阿里云百炼', desc: '地址已经填好，只要密钥' },
            { value: 'other', label: '其他（OpenAI 兼容）', desc: '自己填服务商给的地址和密钥' }
          ]}
          onChange={(p) => {
            setModels([])
            change(switchProvider(form, p, status, hasAsrKey))
          }}
        />
        {form.provider === 'other' && (
          <Row label="接口地址" desc="照服务商给的填，以 https:// 开头">
            <input className="ai-wide" aria-label="接口地址" value={form.otherUrl} placeholder="https://服务商给的地址/v1" spellCheck={false} onChange={(e) => change(changeUrl(form, e.target.value, status))} />
          </Row>
        )}
        {asrKeyAllowed(form, status) && (
          <div className="ai-key-source">
            <Choice<KeySource>
              name="ai-key-source"
              value={form.keySource}
              options={[
                { value: 'asr', label: '用语音服务的密钥', desc: asrUsable ? '已经填过，不用再填' : '还没填，先到“这台电脑”页填', disabled: !asrUsable && form.keySource !== 'asr' },
                { value: 'own', label: '单独填一份密钥', desc: '给模型单独用一把密钥' }
              ]}
              onChange={(keySource) => set({ keySource, keyMode: 'keep', keyText: '' })}
            />
            {form.keySource === 'asr' && !asrUsable && <p className="warn">语音服务的密钥还没填。先到“这台电脑”页填，或者改成单独填一份。</p>}
          </div>
        )}
        {form.keySource === 'own' && (
          <Row label="密钥" desc="加密保存在这台电脑上，保存后不再显示">
            {!canStoreKey ? (
              <span className="warn">这台电脑不能加密保存密钥，所以填不了</span>
            ) : form.keyMode === 'clear' ? (
              <>
                <span className="warn">保存后清除</span>
                <button onClick={() => set({ keyMode: 'keep' })}>不清除了</button>
              </>
            ) : form.keyMode === 'keep' && keyKept ? (
              <>
                <span className="ok">已填</span>
                <button onClick={() => set({ keyMode: 'set' })}>更换</button>
                <button className="danger" onClick={() => set({ keyMode: 'clear' })}>
                  清除
                </button>
              </>
            ) : (
              <>
                {!form.keyText.trim() && <span className="muted">{keyKept ? '填新的' : '没填'}</span>}
                <input
                  className="ai-key"
                  type="password"
                  aria-label="密钥"
                  autoComplete="off"
                  spellCheck={false}
                  value={form.keyText}
                  placeholder="粘贴密钥"
                  onChange={(e) => set({ keyMode: 'set', keyText: e.target.value })}
                />
                {keyKept && <button onClick={() => set({ keyMode: 'keep', keyText: '' })}>不换了</button>}
              </>
            )}
          </Row>
        )}
      </Section>

      <div className="ai-save">
        <span role="status">
          {busy === 'save' ? (
            <span className="muted">正在保存…</span>
          ) : !speechOnly && unsaved && problem ? (
            <span className="warn">{problem}</span>
          ) : asrDirty && saveNote?.kind !== 'error' ? (
            <span className="warn">语音识别模型还没保存</span>
          ) : saveNote ? (
            <span className={saveNote.kind}>{saveNote.text}</span>
          ) : !keyReady ? (
            <span className="warn">模型接口还没填密钥，模型用不了</span>
          ) : dirty ? (
            <span className="warn">接口和模型有没保存的修改</span>
          ) : unsaved ? (
            <span className="warn">还没保存过，保存后才能用</span>
          ) : (
            <span className="muted">接口和模型已保存</span>
          )}
        </span>
        {dirty && (
          <button disabled={busy !== null} onClick={() => {
            setAsrDraft(undefined)
            change(formFromStatus(status, hasAsrKey))
          }}>
            取消修改
          </button>
        )}
        <button className="primary" disabled={busy !== null || (!speechOnly && (!unsaved || problem !== null))} onClick={() => void run('save')}>
          保存接口和模型
        </button>
      </div>
    </div>
  )
}
