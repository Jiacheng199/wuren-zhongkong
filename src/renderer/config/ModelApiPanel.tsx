/**
 * “AI 模型”页的前两块：接口（服务商、地址、密钥）和用哪个模型。两块一起用“保存接口和模型”保存，和顶上的“保存”分开。
 * 密钥只写不读：界面上只知道“填没填”，从来拿不到原文。
 */
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import type { ModelApiStatus, ModelPurpose } from '@shared/types'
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

/** 语音服务的密钥填了没有；还没读到是 null。每次切到这一页都重新读 */
function useHasAsrKey(active: boolean): boolean | null {
  const [has, setHas] = useState<boolean | null>(null)
  useEffect(() => {
    if (!active) return
    if (!hasAppSettingsApi(window)) return setHas(false)
    let alive = true
    window.wzk.getAppSettings().then(
      (s) => alive && setHas(s.hasAsrKey),
      () => alive && setHas((h) => h ?? false)
    )
    return () => {
      alive = false
    }
  }, [active])
  return has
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
}

export function ModelApiPanel(props: ModelApiPanelProps) {
  const active = props.active !== false
  const hasAsrKey = useHasAsrKey(active)
  if (props.status === 'unavailable') {
    return (
      <Section title="接口">
        <p className="muted">这里读不到接口设置，请在软件里打开开播配置。</p>
      </Section>
    )
  }
  if (!props.status || hasAsrKey === null) {
    return (
      <Section title="接口">
        <p className="muted">正在读取…</p>
      </Section>
    )
  }
  return <ModelApiForm status={props.status} hasAsrKey={hasAsrKey} onStatus={props.onStatus} active={active} onDirtyChange={props.onDirtyChange} />
}

function ModelApiForm(props: { status: ModelApiStatus; hasAsrKey: boolean; onStatus: (s: ModelApiStatus) => void; active: boolean; onDirtyChange?: (dirty: boolean) => void }) {
  const { status, hasAsrKey } = props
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
  const dirty = formDirty(form, status, hasAsrKey)
  const { active } = props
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
  const save = async (): Promise<boolean> => {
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
      if ((what === 'save' || unsaved) && !(await save())) return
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
        note = testNote(purpose, await window.wzk.testModelApi(purpose))
      } catch (e) {
        note = { kind: 'error', text: `没试成：${ipcErrorText(e)}` }
      }
      if (!stale()) setResults((r) => ({ ...r, [purpose]: note }))
    })

  const readModels = (): Promise<void> =>
    run('list', async (stale) => {
      setListNote(null)
      let note: ResultNote
      let got: string[] = []
      try {
        const r = await window.wzk.listModels()
        got = r.ok ? r.models : []
        note = listResultNote(r)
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
      </>
    )
  }

  return (
    <div className="ai-api">
      <Section title="接口" hint="评论回复和判断主播意思共用这一个接口。">
        {status.source === 'env' && <p className="warn">现在用的是开发用的设置（{status.model}）。在下面保存后，改用这里填的。</p>}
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

      <Section
        title="用哪个模型"
        hint="要选不带思考过程的快模型。判断主播意思超过 1.5 秒，就按原来的规则走。"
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
          <Toggle label="深度思考" desc="DeepSeek 回复评论、判断口令和测试连接共用。默认关闭，开启后可能更慢、消耗更多 Token。" checked={!!form.thinking} disabled={busy !== null} onChange={(thinking) => set({ thinking })} />
        )}
        <div className="ai-model">
          <div className="ai-model-name">
            <b>回复评论</b>
            <small>看评论、查知识库、写回复</small>
          </div>
          <div className="ai-model-ctl">
            <ModelBox label="回复评论用的模型" value={form.model} models={models} provider={form.provider} onChange={(model) => set({ model })} />
            {tryRow('reply')}
          </div>
        </div>
        <div className="ai-model">
          <div className="ai-model-name">
            <b>判断主播意思</b>
            <small>看主播是不是真要讲、真要播</small>
          </div>
          <div className="ai-model-ctl">
            <label className="ai-same">
              <input type="checkbox" checked={form.intentSame} onChange={(e) => set({ intentSame: e.target.checked, intentModel: !e.target.checked && !form.intentModel ? form.model : form.intentModel })} />
              和回复评论用同一个
            </label>
            {form.intentSame ? (
              <span className="ai-combo ai-same-name muted">{form.model.trim() || '还没选'}</span>
            ) : (
              <ModelBox label="判断主播意思用的模型" placeholder="没选就用回复评论的那个" value={form.intentModel} models={models} provider={form.provider} onChange={(intentModel) => set({ intentModel })} />
            )}
            {tryRow('intent')}
          </div>
        </div>
      </Section>

      <div className="ai-save">
        <span role="status">
          {busy === 'save' ? (
            <span className="muted">正在保存…</span>
          ) : unsaved && problem ? (
            <span className="warn">{problem}</span>
          ) : saveNote ? (
            <span className={saveNote.kind}>{saveNote.text}</span>
          ) : !keyReady ? (
            <span className="warn">还没填密钥，模型用不了</span>
          ) : dirty ? (
            <span className="warn">接口和模型有没保存的修改</span>
          ) : unsaved ? (
            <span className="warn">还没保存过，保存后才能用</span>
          ) : (
            <span className="muted">接口和模型已保存</span>
          )}
        </span>
        {dirty && (
          <button disabled={busy !== null} onClick={() => change(formFromStatus(status, hasAsrKey))}>
            取消修改
          </button>
        )}
        <button className="primary" disabled={busy !== null || !unsaved || problem !== null} onClick={() => void run('save')}>
          保存接口和模型
        </button>
      </div>
    </div>
  )
}
