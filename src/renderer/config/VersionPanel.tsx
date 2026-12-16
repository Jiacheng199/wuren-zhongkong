/** 软件版本和在线升级（CLAUDE.md 第 12 条）：直播中也能检查和安装，但要提醒、要更重的二次确认 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { UpdateInfo } from '@shared/types'
import type { Note } from './computer'
import { Section } from './fields'
import { ipcErrorText } from './logic'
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
  versionText,
  type InstallConfirm,
  type WarningDismissals
} from './update'
import './computer.css'

/** 版本和升级状态：这一页开着时每 2 秒读一次，离开就停。没有这个接口（演示、单元测试）时一直是 null */
export function useUpdateInfo(): { update: UpdateInfo | null; refresh: () => void } {
  const [update, setUpdate] = useState<UpdateInfo | null>(null)
  const available = typeof (window.wzk as { getUpdateInfo?: unknown } | undefined)?.getUpdateInfo === 'function'
  useEffect(() => {
    if (!available) return
    // 每次读回来的都是新对象，界面会重画，“N 分钟前”跟着走
    const poller = createUpdatePoller({ read: () => window.wzk.getUpdateInfo(), onInfo: setUpdate })
    poller.start()
    return () => poller.stop()
  }, [available])
  const refresh = useCallback(() => {
    if (available) void window.wzk.getUpdateInfo().then(setUpdate, () => undefined)
  }, [available])
  return { update, refresh }
}

export function VersionPanel({ update, refresh }: { update: UpdateInfo; refresh: () => void }) {
  const [note, setNote] = useState<Note | null>(null)
  const [busy, setBusy] = useState(false)
  const [ask, setAsk] = useState<InstallConfirm | null>(null)
  const answer = useRef<((yes: boolean) => void) | null>(null)
  // 点掉的警告：只在这次打开这一页期间有效
  const [dismissed, setDismissed] = useState<WarningDismissals>(INITIAL_DISMISSALS)
  const liveNow = update.liveNow
  useEffect(() => setDismissed((d) => observeLive(d, liveNow)), [liveNow])

  const reply = (yes: boolean): void => {
    setAsk(null)
    answer.current?.(yes)
    answer.current = null
  }
  const check = (): void => {
    setBusy(true)
    setNote(null)
    setDismissed(resetErrorDismissal)
    window.wzk
      .checkForUpdate()
      .then(
        (r) => r.message && setNote({ kind: r.ok ? 'ok' : 'warn', text: r.message }),
        (e) => setNote({ kind: 'error', text: ipcErrorText(e) })
      )
      .finally(() => {
        setBusy(false)
        refresh()
      })
  }
  const install = (): void => {
    setBusy(true)
    setNote(null)
    void runInstall(
      (confirm) =>
        new Promise<boolean>((resolve) => {
          answer.current = resolve
          setAsk(confirm)
        }),
      () => window.wzk.installUpdate(),
      update
    )
      .then(
        (r) => r && !r.ok && setNote({ kind: 'error', text: r.message ?? '没能安装' }),
        (e) => setNote({ kind: 'error', text: ipcErrorText(e) })
      )
      .finally(() => setBusy(false))
  }

  const buttons = updateButtons(update)
  const line = (kind: Note['kind'], text: string, onClose: () => void) => (
    <p className={`cp-line cp-${kind}`} role="status">
      {text}
      <button type="button" className="link" onClick={onClose}>
        知道了
      </button>
    </p>
  )
  return (
    <Section title="软件版本">
      <div className="ui-row">
        <div className="ui-row-main cp-wrap">
          <span className="ui-row-text">
            <b>{versionText(update)}</b>
            <small>{updateStatusText(update, Date.now())}</small>
          </span>
          <span className="ui-row-ctl">
            <button type="button" disabled={busy || !buttons.canCheck} onClick={check}>
              检查更新
            </button>
            {buttons.showInstall && (
              <button type="button" className="primary" disabled={busy || !buttons.canInstall} onClick={install}>
                现在安装
              </button>
            )}
          </span>
        </div>
        {showLiveWarning(dismissed, update) && line('warn', LIVE_WARNING_TEXT, () => setDismissed(dismissLive))}
        {showUpdateError(dismissed, update) && line('error', update.lastError ?? '', () => setDismissed((d) => dismissError(d, update.lastError ?? '')))}
        {note && line(note.kind, note.text, () => setNote(null))}
      </div>

      {ask && (
        <div className="modal-mask" onKeyDown={(e) => e.key === 'Escape' && reply(false)}>
          <div className={ask.danger ? 'modal danger-modal' : 'modal'} role="alertdialog" aria-label="现在安装新版">
            <h2>
              {ask.danger ? '⚠ ' : ''}现在安装新版{update.newVersion ? ` ${update.newVersion}` : ''}？
            </h2>
            <p>{ask.text}</p>
            <div className="row-actions">
              <button type="button" className={ask.danger ? 'danger-solid' : 'primary'} autoFocus={!ask.danger} onClick={() => reply(true)}>
                {ask.confirmLabel}
              </button>
              <button type="button" autoFocus={ask.danger} onClick={() => reply(false)}>
                取消
              </button>
            </div>
          </div>
        </div>
      )}
    </Section>
  )
}
