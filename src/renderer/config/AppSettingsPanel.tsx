/**
 * 这台电脑的设置：允许软件在百应页面上操作、语音服务密钥（CLAUDE.md 第 11 条）。
 * 自己保存（改了就存），和顶上的“保存开播配置”分开；两项都是重开软件后生效。
 * 密钥只写不读：界面上只知道“填没填”。
 */
import { useEffect, useState } from 'react'
import type { AppSettingsStatus } from '@shared/types'
import {
  ALLOW_PAGE_ACTIONS_CONFIRM,
  appSettingsNeedAttention,
  appSettingsSummary,
  buildAsrKeyInput,
  hasAppSettingsApi,
  ipcErrorText,
  pageActionsText,
  type KeyMode
} from './logic'

type Note = { kind: 'ok' | 'error' | 'warn'; text: string }

export function AppSettingsPanel() {
  const available = hasAppSettingsApi(window)
  const [status, setStatus] = useState<AppSettingsStatus | null>(null)
  const [open, setOpen] = useState<boolean | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [keyMode, setKeyMode] = useState<KeyMode>('keep')
  const [keyText, setKeyText] = useState('')
  const [note, setNote] = useState<Note | null>(null)

  useEffect(() => {
    if (!available) return
    void window.wzk.getAppSettings().then(
      (s) => {
        setStatus(s)
        setOpen((o) => o ?? appSettingsNeedAttention(s))
      },
      (e) => setNote({ kind: 'error', text: `读不到这台电脑的设置：${ipcErrorText(e)}` })
    )
  }, [available])

  if (!available) return null
  if (!status) return note ? <div className="pc-settings attention"><span className="error">{note.text}</span></div> : null

  const save = async (input: Parameters<typeof window.wzk.setAppSettings>[0], okText: string): Promise<boolean> => {
    setBusy(true)
    setNote(null)
    try {
      const next = await window.wzk.setAppSettings(input)
      setStatus(next)
      setNote({ kind: 'ok', text: okText + (next.needsRestart ? '，重开软件后生效' : '') })
      return true
    } catch (e) {
      setNote({ kind: 'error', text: ipcErrorText(e) })
      return false
    } finally {
      setBusy(false)
    }
  }

  const relaunch = async (): Promise<void> => {
    setBusy(true)
    try {
      const r = await window.wzk.relaunchApp()
      if (!r.ok) setNote({ kind: 'warn', text: r.message ?? '没能重开，请手动关掉软件再打开' })
    } catch (e) {
      setNote({ kind: 'error', text: ipcErrorText(e) })
    } finally {
      setBusy(false)
    }
  }

  const attention = appSettingsNeedAttention(status)
  return (
    <div className={attention ? 'pc-settings attention' : 'pc-settings'}>
      <div className="pc-summary">
        <b>这台电脑的设置</b>
        <span className={status.pageActionsActive ? 'muted' : 'warn'}>{appSettingsSummary(status)}</span>
        <button className="link" onClick={() => setOpen(!open)}>
          {open ? '收起' : '展开设置'}
        </button>
      </div>

      {open && (
        <div className="pc-body">
          <p className="hint">这里的设置存在这台电脑上，改了就存，不用点顶上的“保存”；两项都是重开软件后生效。</p>

          <div className="pc-row">
            <label className="nowrap">
              <input
                type="checkbox"
                disabled={busy}
                checked={status.allowPageActions}
                onChange={(e) => {
                  if (e.target.checked) setConfirming(true)
                  else void save({ allowPageActions: false }, '已关闭“允许软件在百应页面上操作”')
                }}
              />{' '}
              <b>允许软件在百应页面上操作</b>
            </label>
            <span className={status.pageActionsActive ? 'ok' : 'warn'}>{pageActionsText(status)}</span>
          </div>
          <p className="hint pc-indent">关着时软件在真实中控台上只读：只提示、不点击。打开后你点“确认”的动作才会真的在页面上执行。</p>

          <div className="pc-row">
            <b className="nowrap">语音服务密钥（阿里云百炼）</b>
            {!status.canStoreKey ? (
              <span className="warn">这台电脑不能加密保存密钥（系统的加密存储用不了），所以不保存。</span>
            ) : keyMode === 'set' ? (
              <span className="nowrap">
                <input type="password" autoComplete="off" spellCheck={false} value={keyText} placeholder="粘贴密钥" style={{ width: 300 }} onChange={(e) => setKeyText(e.target.value)} />{' '}
                <button
                  className="primary"
                  disabled={busy || !keyText.trim()}
                  onClick={() =>
                    void save(buildAsrKeyInput('set', keyText)!, '已保存语音服务密钥').then((ok) => {
                      if (ok) {
                        setKeyMode('keep')
                        setKeyText('')
                      }
                    })
                  }
                >
                  保存密钥
                </button>{' '}
                <button
                  onClick={() => {
                    setKeyMode('keep')
                    setKeyText('')
                  }}
                >
                  取消
                </button>
              </span>
            ) : status.asrKeySource === 'saved' ? (
              <span className="nowrap">
                <span className="ok">已填写（不显示）</span> <button onClick={() => setKeyMode('set')}>重新填写</button>{' '}
                <button
                  className="danger"
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm('清除已保存的语音服务密钥？清除后语音识别和文字合成都用不了（重开软件后生效）。')) void save(buildAsrKeyInput('clear', '')!, '已清除语音服务密钥')
                  }}
                >
                  清除
                </button>
              </span>
            ) : (
              <span className="nowrap">
                <span className="muted">{status.asrKeySource === 'env' ? '当前用的是环境变量里的密钥（开发用）' : '还没填'}</span> <button onClick={() => setKeyMode('set')}>填写</button>
              </span>
            )}
          </div>
          <p className="hint pc-indent">语音识别和文字合成共用；加密保存在这台电脑上；重开软件后生效。</p>

          {status.needsRestart && (
            <p className="warn">
              改过的设置重开软件后生效。{' '}
              <button className="primary" disabled={busy} onClick={() => void relaunch()}>
                现在重开
              </button>
            </p>
          )}
          {note && <p className={note.kind}>{note.text}</p>}
        </div>
      )}

      {confirming && (
        <div className="modal-mask">
          <div className="modal" role="alertdialog" aria-label="打开页面操作">
            <h2>允许软件在百应页面上操作？</h2>
            <p>{ALLOW_PAGE_ACTIONS_CONFIRM}</p>
            <div className="row-actions">
              <button
                className="primary"
                onClick={() => {
                  setConfirming(false)
                  void save({ allowPageActions: true }, '已打开“允许软件在百应页面上操作”')
                }}
              >
                确认打开
              </button>
              <button onClick={() => setConfirming(false)}>取消</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
