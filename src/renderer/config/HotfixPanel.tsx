/** 规则与界面热更新（Ed25519 签名校验）控制卡片 */
import { useCallback, useEffect, useState } from 'react'
import type { HotfixStatus } from '@shared/hotfix'
import type { Note } from './computer'
import { Section } from './fields'
import {
  CUSTOM_CHANNEL_VALUE,
  HOTFIX_CHANNEL_PRESETS,
  HOTFIX_ROLLBACK_CONFIRM_TEXT,
  applyHotfixDisabledReason,
  canApplyHotfix,
  canRollbackHotfix,
  formatHotfixTrack,
  isPresetHotfixChannel,
  normalizeHotfixChannel
} from './hotfix'
import { ipcErrorText } from './logic'
import './computer.css'

export function HotfixPanel() {
  const available = typeof window.wzk?.getHotfixStatus === 'function'
  const [status, setStatus] = useState<HotfixStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<Note | null>(null)
  const [channelMode, setChannelMode] = useState<string>('stable')
  const [customChannel, setCustomChannel] = useState('')

  const syncChannelDraft = useCallback((next: HotfixStatus) => {
    if (isPresetHotfixChannel(next.channel)) {
      setChannelMode(next.channel)
      setCustomChannel('')
    } else {
      setChannelMode(CUSTOM_CHANNEL_VALUE)
      setCustomChannel(next.channel)
    }
  }, [])

  const applyStatus = useCallback(
    (next: HotfixStatus) => {
      setStatus(next)
      syncChannelDraft(next)
    },
    [syncChannelDraft]
  )

  const refresh = useCallback(async () => {
    if (typeof window.wzk?.getHotfixStatus !== 'function') return
    const next = await window.wzk.getHotfixStatus()
    applyStatus(next)
  }, [applyStatus])

  useEffect(() => {
    if (!available) return
    let cancelled = false
    window.wzk.getHotfixStatus!().then(
      (next) => {
        if (!cancelled) applyStatus(next)
      },
      (e) => {
        if (!cancelled) setNote({ kind: 'error', text: ipcErrorText(e) })
      }
    )
    return () => {
      cancelled = true
    }
  }, [available, applyStatus])

  if (!available) return null

  const runAction = async (
    invoke: () => Promise<{ ok: boolean; message: string; status?: HotfixStatus }>,
    fallbackError: string
  ): Promise<void> => {
    setBusy(true)
    setNote(null)
    try {
      const result = await invoke()
      if (result.status) applyStatus(result.status)
      else await refresh().catch(() => undefined)
      setNote({ kind: result.ok ? 'ok' : 'warn', text: result.message || (result.ok ? '操作已完成' : fallbackError) })
    } catch (e) {
      setNote({ kind: 'error', text: ipcErrorText(e) })
    } finally {
      setBusy(false)
    }
  }

  const handleCheck = (): void => {
    if (typeof window.wzk?.checkHotfix !== 'function') return
    void runAction(() => window.wzk.checkHotfix!(), '检查热更新失败')
  }

  const handleApply = (): void => {
    if (typeof window.wzk?.applyHotfix !== 'function' || !canApplyHotfix(status)) return
    void runAction(() => window.wzk.applyHotfix!('all'), '应用暂存热更新失败')
  }

  const handleRollback = (): void => {
    if (typeof window.wzk?.rollbackHotfix !== 'function' || !canRollbackHotfix(status)) return
    if (!window.confirm(HOTFIX_ROLLBACK_CONFIRM_TEXT)) return
    void runAction(() => window.wzk.rollbackHotfix!('all'), '回退内置版失败')
  }

  const draftChannelRaw = channelMode === CUSTOM_CHANNEL_VALUE ? customChannel : channelMode
  const normalizedDraft = normalizeHotfixChannel(draftChannelRaw)
  const canSaveChannel = Boolean(status && normalizedDraft && normalizedDraft !== status.channel && !busy)

  const handleSaveChannel = (): void => {
    if (typeof window.wzk?.setHotfixChannel !== 'function' || !normalizedDraft) return
    void runAction(() => window.wzk.setHotfixChannel!(normalizedDraft), '保存灰度分组失败')
  }

  const rulesView = status ? formatHotfixTrack('百应读取规则', status.rules) : null
  const uiView = status ? formatHotfixTrack('前端界面', status.ui) : null
  const applyAllowed = canApplyHotfix(status)
  const applyReason = applyHotfixDisabledReason(status)
  const rollbackAllowed = canRollbackHotfix(status)

  const renderTrackRow = (label: string, view: ReturnType<typeof formatHotfixTrack>) => (
    <div className="ui-row">
      <div className="ui-row-main cp-wrap">
        <span className="ui-row-text">
          <span className="cp-hotfix-head">
            <b>{label}</b>
            <span className={`cp-badge ${view.isHotfix ? 'is-hotfix' : 'is-builtin'}`}>{view.badge}</span>
            {view.hasStaged && <span className="cp-badge is-staged">有待应用版本</span>}
          </span>
          <small>{view.detail}</small>
        </span>
      </div>
    </div>
  )

  return (
    <Section
      title="规则与界面热更新（签名校验）"
      hint="仅更新百应读取规则与纯静态界面，强制 Ed25519 数字签名校验；异常自动回落内置版，直播中不刷新页面。"
    >
      {status && rulesView && uiView ? (
        <>
          {renderTrackRow('百应读取规则', rulesView)}
          {renderTrackRow('前端界面', uiView)}

          <div className="ui-row">
            <div className="ui-row-main cp-wrap">
              <span className="ui-row-text">
                <b>灰度分组</b>
                <small>当前分组：{status.channel}（按门店或测试组接收签名清单）</small>
              </span>
              <span className="ui-row-ctl cp-hotfix-channel">
                <select
                  aria-label="灰度分组"
                  data-testid="hotfix-channel-select"
                  value={channelMode}
                  disabled={busy}
                  onChange={(e) => {
                    const next = e.target.value
                    setChannelMode(next)
                    if (next === CUSTOM_CHANNEL_VALUE && !customChannel && !isPresetHotfixChannel(status.channel)) {
                      setCustomChannel(status.channel)
                    }
                  }}
                >
                  {HOTFIX_CHANNEL_PRESETS.map((preset) => (
                    <option key={preset.value} value={preset.value}>
                      {preset.label}
                    </option>
                  ))}
                  <option value={CUSTOM_CHANNEL_VALUE}>自定义分组…</option>
                </select>
                {channelMode === CUSTOM_CHANNEL_VALUE && (
                  <input
                    type="text"
                    aria-label="自定义灰度分组"
                    placeholder="如 shop-3"
                    maxLength={32}
                    value={customChannel}
                    disabled={busy}
                    onChange={(e) => setCustomChannel(e.target.value)}
                  />
                )}
                <button type="button" data-testid="hotfix-channel-save" disabled={!canSaveChannel} onClick={handleSaveChannel}>
                  保存分组
                </button>
              </span>
            </div>
            {channelMode === CUSTOM_CHANNEL_VALUE && customChannel.trim() !== '' && !normalizedDraft && (
              <p className="cp-line cp-warn">分组名仅支持字母、数字、短横线或下划线（1–32 位，需以字母或数字开头）</p>
            )}
          </div>

          <div className="ui-row">
            <div className="ui-row-main cp-wrap">
              <span className="ui-row-text">
                <b>热更新操作</b>
                <small>{applyAllowed ? '已检测到验签通过的暂存版本，可立即应用。' : applyReason ?? '检查后会下载并校验签名包。'}</small>
              </span>
              <span className="ui-row-ctl cp-hotfix-actions">
                <button type="button" data-testid="hotfix-check" disabled={busy} onClick={handleCheck}>
                  检查热更新
                </button>
                <button
                  type="button"
                  className="primary"
                  data-testid="hotfix-apply"
                  disabled={busy || !applyAllowed}
                  title={applyReason}
                  onClick={handleApply}
                >
                  应用暂存热更新
                </button>
                <button
                  type="button"
                  data-testid="hotfix-rollback"
                  disabled={busy || !rollbackAllowed}
                  title={rollbackAllowed ? '将规则与前端界面回退到安装包内置版' : '当前已是内置版且无暂存版本'}
                  onClick={handleRollback}
                >
                  一键回退内置版
                </button>
              </span>
            </div>
            {!status.sourceConfigured && <p className="cp-line cp-warn">尚未配置热更新源地址，检查时可能无法拉取清单。</p>}
            {status.liveNow && <p className="cp-line cp-warn">正在直播中：检查热更新仅缓存暂存版本，不会刷新页面或中断直播。</p>}
            {note && (
              <p className={`cp-line cp-${note.kind}`} role="status">
                {note.text}
                <button type="button" className="link" onClick={() => setNote(null)}>
                  知道了
                </button>
              </p>
            )}
          </div>
        </>
      ) : (
        <div className="ui-row">
          <p className="cp-line cp-muted">正在读取热更新状态…</p>
          {note && (
            <p className={`cp-line cp-${note.kind}`} role="status">
              {note.text}
              <button type="button" className="link" onClick={() => setNote(null)}>
                知道了
              </button>
            </p>
          )}
        </div>
      )}
    </Section>
  )
}
