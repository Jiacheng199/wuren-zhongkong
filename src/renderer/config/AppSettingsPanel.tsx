/**
 * “这台电脑”一页的前两块：页面操作、语音服务密钥（CLAUDE.md 第 11 条）。
 * 改了就存，重开软件后生效；改了还没重开时，顶上挂一条提醒和“现在重开软件”。
 * 密钥只写不读：界面上只知道“填没填”。
 */
import { useEffect, useState } from 'react'
import type { AppSettingsInput, AppSettingsStatus, UpdateInfo } from '@shared/types'
import { CLEAR_ASR_KEY_CONFIRM, asrKeyView, pageActionsView, restartWarning, type Note } from './computer'
import { Section, Toggle } from './fields'
import { KeyField } from './KeyField'
import { ALLOW_PAGE_ACTIONS_CONFIRM, hasAppSettingsApi, ipcErrorText } from './logic'
import { isDevBuild } from './update'
import './computer.css'

type Where = 'page' | 'key' | 'restart'

export function AppSettingsPanel({ update = null }: { update?: UpdateInfo | null }) {
  const available = hasAppSettingsApi(window)
  const [status, setStatus] = useState<AppSettingsStatus | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  /** 换了一份密钥：来源没变，主进程不会说“要重开”，这里自己记着 */
  const [keyReplaced, setKeyReplaced] = useState(false)
  const [note, setNote] = useState<(Note & { where: Where }) | null>(null)

  useEffect(() => {
    if (!available) return
    void window.wzk.getAppSettings().then(setStatus, (e) => setLoadError(`读不到这台电脑的设置：${ipcErrorText(e)}`))
  }, [available])

  if (!available) return null
  if (!status) return loadError ? <p className="cp-line cp-error">{loadError}</p> : null

  const save = async (where: Where, input: AppSettingsInput, okText: string): Promise<boolean> => {
    setBusy(true)
    setNote(null)
    try {
      setStatus(await window.wzk.setAppSettings(input))
      if (okText) setNote({ where, kind: 'ok', text: okText })
      return true
    } catch (e) {
      setNote({ where, kind: 'error', text: ipcErrorText(e) })
      return false
    } finally {
      setBusy(false)
    }
  }
  const relaunch = async (): Promise<void> => {
    setBusy(true)
    setNote(null)
    try {
      const r = await window.wzk.relaunchApp()
      if (!r.ok) setNote({ where: 'restart', kind: 'warn', text: r.message ?? '没能重开，请手动关掉软件再打开' })
    } catch (e) {
      setNote({ where: 'restart', kind: 'error', text: ipcErrorText(e) })
    } finally {
      setBusy(false)
    }
  }

  const noteAt = (where: Where) =>
    note?.where === where && (
      <p className={`cp-line cp-${note.kind}`} role="status">
        {note.text}
      </p>
    )
  const page = pageActionsView(status, isDevBuild(update))
  return (
    <>
      {(status.needsRestart || keyReplaced) && (
        <div className="cp-restart" role="status">
          <div className="cp-restart-text">
            <b>改过的设置已存好，重开软件后生效</b>
            {restartWarning(update?.liveNow)}
            {noteAt('restart')}
          </div>
          <button type="button" className="primary" disabled={busy} onClick={() => void relaunch()}>
            现在重开软件
          </button>
        </div>
      )}

      <Section title="页面操作">
        <Toggle
          label="允许软件在百应页面上操作"
          desc="打开后，软件会在百应页面上真的点击、输入、发送。关着时只提示。"
          checked={status.allowPageActions}
          onChange={(next) => {
            if (busy) return
            if (next) setConfirming(true)
            else void save('page', { allowPageActions: false }, '')
          }}
        >
          <div className={`cp-now is-${page.tone}`} role="status">
            <b className={`cp-${page.tone}`}>{page.now}</b>
            {page.why}
          </div>
          {noteAt('page')}
        </Toggle>
      </Section>

      <Section title="语音服务密钥">
        <KeyField
          label="阿里云百炼密钥"
          desc="语音识别和文字合成都用它，“AI 模型”也可以直接用这一份。"
          has={status.asrKeySource === 'saved'}
          state={asrKeyView(status.asrKeySource)}
          canStore={status.canStoreKey}
          busy={busy}
          placeholder="粘贴密钥"
          clearConfirm={CLEAR_ASR_KEY_CONFIRM}
          onSave={(asrKey) =>
            save('key', { asrKey }, '密钥已保存').then((ok) => {
              if (ok && status.asrKeySource === 'saved') setKeyReplaced(true)
              return ok
            })
          }
          onClear={() => void save('key', { asrKey: '' }, '密钥已清除')}
        />
        {noteAt('key')}
      </Section>

      {confirming && (
        <div className="modal-mask" onKeyDown={(e) => e.key === 'Escape' && setConfirming(false)}>
          <div className="modal" role="alertdialog" aria-label="打开页面操作">
            <h2>允许软件在百应页面上操作？</h2>
            <p>{ALLOW_PAGE_ACTIONS_CONFIRM}</p>
            <div className="row-actions">
              <button
                type="button"
                className="primary"
                onClick={() => {
                  setConfirming(false)
                  void save('page', { allowPageActions: true }, '')
                }}
              >
                确认打开
              </button>
              <button type="button" autoFocus onClick={() => setConfirming(false)}>
                取消
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
