/**
 * 这台电脑的设置：允许软件在百应页面上操作、语音服务密钥（CLAUDE.md 第 11 条）。
 * 自己保存（改了就存），和顶上的“保存开播配置”分开；两项都是重开软件后生效。
 * 密钥只写不读：界面上只知道“填没填”。
 */
import { useEffect, useRef, useState } from 'react'
import type { AppSettingsStatus, UpdateInfo } from '@shared/types'
import {
  INITIAL_DISMISSALS,
  LIVE_WARNING_TEXT,
  createUpdatePoller,
  dismissError,
  dismissLive,
  observeLive,
  resetErrorDismissal,
  runInstall,
  showLiveWarning,
  showUpdateError,
  updateButtons,
  updateStatusText,
  versionSummary,
  type InstallConfirm,
  type WarningDismissals
} from './update'
import {
  ALLOW_PAGE_ACTIONS_CONFIRM,
  PAGE_WINDOW_CONFIRM,
  PAGE_WINDOW_NOTE,
  confirmToEnable,
  pageWindowText,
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
  // 软件版本和在线升级
  const updateAvailable = available && typeof (window.wzk as { getUpdateInfo?: unknown }).getUpdateInfo === 'function'
  const [update, setUpdate] = useState<UpdateInfo | null>(null)
  const [updateNote, setUpdateNote] = useState<Note | null>(null)
  const [updateBusy, setUpdateBusy] = useState(false)
  const [installAsk, setInstallAsk] = useState<InstallConfirm | null>(null)
  const installAnswer = useRef<((yes: boolean) => void) | null>(null)
  const [, setTick] = useState(0)
  // 点掉的警告：只在这次打开窗口期间有效
  const [dismissed, setDismissed] = useState<WarningDismissals>(INITIAL_DISMISSALS)
  const liveNow = update?.liveNow
  useEffect(() => setDismissed((d) => observeLive(d, liveNow)), [liveNow])

  // 摘要里的版本号：打开配置窗口时读一次
  useEffect(() => {
    if (!updateAvailable) return
    void window.wzk.getUpdateInfo().then(setUpdate, () => undefined)
  }, [updateAvailable])

  // 面板打开时每 2 秒读一次，关掉或卸载就停
  useEffect(() => {
    if (!updateAvailable || !open) return
    const poller = createUpdatePoller({
      read: () => window.wzk.getUpdateInfo(),
      onInfo: (i) => {
        setUpdate(i)
        setTick((t) => t + 1) // 让“N 分钟前”跟着走
      }
    })
    poller.start()
    return () => poller.stop()
  }, [updateAvailable, open])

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
        {update && <span className="muted">· {versionSummary(update)}</span>}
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
            <label className="nowrap">
              <input
                type="checkbox"
                disabled={busy}
                checked={status.pageWindow === true}
                onChange={(e) => {
                  const next = e.target.checked
                  if (!confirmToEnable(next, () => window.confirm(PAGE_WINDOW_CONFIRM))) return
                  void save({ pageWindow: next }, next ? '已打开“百应页面放进独立窗口”' : '已关闭“百应页面放进独立窗口”')
                }}
              />{' '}
              <b>百应页面放进独立窗口（试验）</b>
            </label>
            <span className="muted">{pageWindowText(status)}</span>
          </div>
          <p className="hint pc-indent">{PAGE_WINDOW_NOTE}</p>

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

          {updateAvailable && update && (
            <div className="pc-version">
              <div className="pc-row">
                <b className="nowrap">软件版本</b>
                <span>{update.currentVersion}</span>
                <span className={update.phase === 'ready' || update.phase === 'postponed' || update.phase === 'prompting' ? 'ok' : 'muted'}>{updateStatusText(update, Date.now())}</span>
                <button
                  disabled={updateBusy || !updateButtons(update).canCheck}
                  onClick={() => {
                    setUpdateBusy(true)
                    setUpdateNote(null)
                    setDismissed(resetErrorDismissal)
                    window.wzk
                      .checkForUpdate()
                      .then(
                        (r) => r.message && setUpdateNote({ kind: r.ok ? 'ok' : 'warn', text: r.message }),
                        (e) => setUpdateNote({ kind: 'error', text: ipcErrorText(e) })
                      )
                      .finally(() => {
                        setUpdateBusy(false)
                        void window.wzk.getUpdateInfo().then(setUpdate, () => undefined)
                      })
                  }}
                >
                  检查更新
                </button>
                {updateButtons(update).showInstall && (
                  <button
                    className="primary"
                    disabled={updateBusy || !updateButtons(update).canInstall}
                    onClick={() => {
                      setUpdateBusy(true)
                      setUpdateNote(null)
                      void runInstall(
                        (confirm) =>
                          new Promise<boolean>((resolve) => {
                            installAnswer.current = resolve
                            setInstallAsk(confirm)
                          }),
                        () => window.wzk.installUpdate(),
                        update
                      )
                        .then(
                          (r) => r && !r.ok && setUpdateNote({ kind: 'error', text: r.message ?? '没能安装' }),
                          (e) => setUpdateNote({ kind: 'error', text: ipcErrorText(e) })
                        )
                        .finally(() => setUpdateBusy(false))
                    }}
                  >
                    现在安装
                  </button>
                )}
              </div>
              {showLiveWarning(dismissed, update) && (
                <p className="warn pc-indent dismissable">
                  ⚠ {LIVE_WARNING_TEXT}
                  <button className="link" onClick={() => setDismissed(dismissLive)}>
                    知道了
                  </button>
                </p>
              )}
              {showUpdateError(dismissed, update) && (
                <p className="error pc-indent dismissable">
                  ⚠ {update.lastError}
                  <button className="link" onClick={() => setDismissed((d) => dismissError(d, update.lastError ?? ''))}>
                    知道了
                  </button>
                </p>
              )}
              {updateNote && (
                <p className={`${updateNote.kind} pc-indent dismissable`}>
                  {updateNote.text}
                  <button className="link" onClick={() => setUpdateNote(null)}>
                    知道了
                  </button>
                </p>
              )}
            </div>
          )}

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

      {installAsk && (
        <div className="modal-mask">
          <div className={installAsk.danger ? 'modal danger-modal' : 'modal'} role="alertdialog" aria-label="现在安装新版">
            <h2>
              {installAsk.danger ? '⚠ ' : ''}现在安装新版{update?.newVersion ? ` ${update.newVersion}` : ''}？
            </h2>
            <p>{installAsk.text}</p>
            <div className="row-actions">
              <button
                className={installAsk.danger ? 'danger-solid' : 'primary'}
                autoFocus={!installAsk.danger}
                onClick={() => {
                  setInstallAsk(null)
                  installAnswer.current?.(true)
                  installAnswer.current = null
                }}
              >
                {installAsk.confirmLabel}
              </button>
              <button
                autoFocus={installAsk.danger}
                onClick={() => {
                  setInstallAsk(null)
                  installAnswer.current?.(false)
                  installAnswer.current = null
                }}
              >
                取消
              </button>
            </div>
          </div>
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
