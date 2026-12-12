/**
 * 模型接口：地址、模型名、API Key。自己保存（和顶上的“保存开播配置”分开）。
 * 密钥只写不读：界面上只知道“填没填”，从来拿不到原文。
 */
import { useEffect, useState } from 'react'
import type { ModelApiStatus, ModelApiTestResult } from '@shared/types'
import { Section } from './fields'
import { buildModelApiInput, hasModelApi, ipcErrorText, modelApiReady, type KeyMode } from './logic'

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

type Note = { kind: 'ok' | 'error'; text: string }

export function ModelApiPanel(props: { status: ModelApiStatus | null | 'unavailable'; onStatus: (s: ModelApiStatus) => void }) {
  const status = props.status === 'unavailable' ? null : props.status
  const [url, setUrl] = useState('')
  const [model, setModel] = useState('')
  const [keyMode, setKeyMode] = useState<KeyMode>('keep')
  const [keyText, setKeyText] = useState('')
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [note, setNote] = useState<Note | null>(null)

  // 已保存的地址和模型名填进表单；环境变量里的只做占位提示，不填进来
  const savedUrl = status?.source === 'saved' ? status.url : ''
  const savedModel = status?.source === 'saved' ? status.model : ''
  useEffect(() => {
    setUrl(savedUrl)
    setModel(savedModel)
  }, [savedUrl, savedModel])

  if (props.status === 'unavailable') {
    return (
      <Section title="模型接口">
        <p className="muted">这个环境里没有接口设置的通道（演示或测试环境），请在软件里打开开播配置填写。</p>
      </Section>
    )
  }

  const keyDirty = keyMode === 'clear' || (keyMode === 'set' && !!keyText.trim())
  const dirty = url.trim() !== savedUrl || model.trim() !== savedModel || keyDirty
  const canStoreKey = status?.canStoreKey !== false

  const save = async (): Promise<void> => {
    setSaving(true)
    setNote(null)
    try {
      const next = await window.wzk.setModelApi(buildModelApiInput(url, model, keyMode, keyText))
      props.onStatus(next)
      setKeyMode('keep')
      setKeyText('')
      setNote({ kind: 'ok', text: next.source === 'none' ? '已清除接口设置' : `已保存接口设置${next.hasKey ? '' : '（还没有密钥，不会提出回复）'}` })
    } catch (e) {
      setNote({ kind: 'error', text: ipcErrorText(e) })
    } finally {
      setSaving(false)
    }
  }

  const test = async (): Promise<void> => {
    setTesting(true)
    setNote(null)
    try {
      const r: ModelApiTestResult = await window.wzk.testModelApi()
      setNote({ kind: r.ok ? 'ok' : 'error', text: `${r.message}${r.ms !== undefined ? `（${r.ms} 毫秒）` : ''}` })
    } catch (e) {
      setNote({ kind: 'error', text: ipcErrorText(e) })
    } finally {
      setTesting(false)
    }
  }

  return (
    <Section
      title="模型接口"
      hint="填 OpenAI 兼容接口的地址（可以填到 /v1，也可以填完整的 /chat/completions）、模型名和 API Key。密钥加密保存在这台电脑上，保存后不再显示。这一块用“保存接口设置”单独保存，和顶上的“保存”互不相干。"
      actions={
        <>
          <button disabled={testing || dirty || !modelApiReady(status)} title={dirty ? '先保存再测试：测试用的是已保存的设置' : undefined} onClick={() => void test()}>
            {testing ? '测试中…' : '测试连接'}
          </button>
          <button className="primary" disabled={!dirty || saving} onClick={() => void save()}>
            {saving ? '保存中…' : '保存接口设置'}
          </button>
        </>
      }
    >
      {status?.source === 'env' && <p className="warn">当前用的是环境变量里的设置（开发用）：{status.url} · {status.model}。在下面填了并保存后，改用这里的设置。</p>}
      <table className="grid limits">
        <tbody>
          <tr>
            <td>接口地址</td>
            <td>
              <input value={url} placeholder="https://服务商给的地址/v1" style={{ width: '100%' }} spellCheck={false} onChange={(e) => setUrl(e.target.value)} />
            </td>
          </tr>
          <tr>
            <td>模型名</td>
            <td>
              <input value={model} placeholder="照服务商的写法填" style={{ width: 280 }} spellCheck={false} onChange={(e) => setModel(e.target.value)} />
            </td>
          </tr>
          <tr>
            <td>API Key</td>
            <td>
              {!canStoreKey ? (
                <span className="warn">这台电脑不能加密保存密钥（系统的加密存储用不了），所以不保存密钥。可以先用环境变量（开发用）。</span>
              ) : keyMode === 'set' ? (
                <span className="nowrap">
                  <input type="password" autoComplete="off" spellCheck={false} value={keyText} placeholder="粘贴 API Key" style={{ width: 320 }} onChange={(e) => setKeyText(e.target.value)} />{' '}
                  <button
                    onClick={() => {
                      setKeyMode('keep')
                      setKeyText('')
                    }}
                  >
                    取消
                  </button>
                </span>
              ) : keyMode === 'clear' ? (
                <span className="nowrap">
                  <span className="warn">保存后清除已填的密钥</span> <button onClick={() => setKeyMode('keep')}>不清除了</button>
                </span>
              ) : status?.source === 'saved' && status.hasKey ? (
                <span className="nowrap">
                  <span className="ok">已填写（不显示）</span> <button onClick={() => setKeyMode('set')}>重新填写</button>{' '}
                  <button className="danger" onClick={() => setKeyMode('clear')}>
                    清除
                  </button>
                </span>
              ) : (
                <span className="nowrap">
                  <span className="muted">还没填</span> <button onClick={() => setKeyMode('set')}>填写</button>
                </span>
              )}
            </td>
          </tr>
        </tbody>
      </table>
      {dirty && !saving && <p className="warn">接口设置有没保存的修改。</p>}
      {note && <p className={note.kind}>{note.text}</p>}
    </Section>
  )
}
