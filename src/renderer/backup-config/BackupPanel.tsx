/**
 * “云端备份”设置面板：放在开播配置的“这台电脑的设置”下面（<BackupPanel />，不用传任何东西）。
 * 自己读写、自己保存（改了就存），和顶上的“保存开播配置”分开；改了马上生效，不用重开软件。
 * 两项密钥只写不读：界面上只知道“填没填”。打开开关时二次确认，写明会上传什么。
 * 预加载脚本没接上 window.wzkBackup 时什么都不显示。
 */
import { useEffect, useState } from 'react'
import type { BackupSettingsInput, BackupSettingsStatus, BackupStatus } from '../../main/backup/types'
import {
  ADVICE,
  ENABLE_CONFIRM_NEVER,
  ENABLE_CONFIRM_NOTE,
  ENABLE_CONFIRM_TITLE,
  ENABLE_CONFIRM_UPLOADS,
  PANEL_INTRO,
  backupApi,
  changedFields,
  fieldsFrom,
  ipcErrorText,
  needsAttention,
  pathExample,
  settingsSummary,
  statusView,
  type TextFields
} from './logic'
import './backup-config.css'

type Note = { kind: 'ok' | 'error' | 'warn'; text: string }
type KeyName = 'accessKeyId' | 'accessKeySecret'
const KEY_LABEL: Record<KeyName, string> = { accessKeyId: 'AccessKey ID', accessKeySecret: 'AccessKey Secret' }

export function BackupPanel() {
  const api = backupApi(window)
  const [settings, setSettings] = useState<BackupSettingsStatus | null>(null)
  const [status, setStatus] = useState<BackupStatus | null>(null)
  const [open, setOpen] = useState<boolean | null>(null)
  const [form, setForm] = useState<TextFields>({ endpoint: '', bucket: '', prefix: '', deviceName: '' })
  const [editingKey, setEditingKey] = useState<KeyName | null>(null)
  const [keyText, setKeyText] = useState('')
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [testing, setTesting] = useState(false)
  const [note, setNote] = useState<Note | null>(null)
  const [, setTick] = useState(0)

  useEffect(() => {
    if (!api) return
    void api.getSettings().then(
      (s) => {
        setSettings(s)
        setForm(fieldsFrom(s))
      },
      (e) => setNote({ kind: 'error', text: `读不到云端备份的设置：${ipcErrorText(e)}` })
    )
    return api.onStatus(setStatus)
    // api 来自 window，整个窗口期间不变
  }, [])

  // 第一次拿到设置和状态时决定要不要默认展开
  useEffect(() => {
    if (settings && open === null) setOpen(needsAttention(settings, status))
  }, [settings, status, open])

  // 展开时每 10 秒刷一下
  useEffect(() => {
    if (!open) return
    const timer = setInterval(() => setTick((t) => t + 1), 10_000)
    return () => clearInterval(timer)
  }, [open])

  if (!api) return null
  if (!settings) return note ? <div className="bk-panel attention"><span className="bk-error">{note.text}</span></div> : null

  const save = async (input: BackupSettingsInput, okText: string): Promise<boolean> => {
    setBusy(true)
    setNote(null)
    try {
      const next = await api.setSettings(input)
      setSettings(next)
      setForm(fieldsFrom(next))
      setNote({ kind: 'ok', text: okText })
      return true
    } catch (e) {
      setNote({ kind: 'error', text: ipcErrorText(e) })
      return false
    } finally {
      setBusy(false)
    }
  }

  const test = async (): Promise<void> => {
    setTesting(true)
    setNote(null)
    try {
      const r = await api.testUpload()
      setNote({ kind: r.ok ? 'ok' : 'error', text: r.message + (r.ok && r.ms !== undefined ? `（用了 ${r.ms} 毫秒）` : '') })
    } catch (e) {
      setNote({ kind: 'error', text: ipcErrorText(e) })
    } finally {
      setTesting(false)
    }
  }

  const now = Date.now()
  const summary = settingsSummary(settings, status, now)
  const view = statusView(status, now)
  const dirty = changedFields(form, settings)
  const attention = needsAttention(settings, status)
  const field = (key: keyof TextFields, placeholder: string) => (
    <input
      value={form[key]}
      placeholder={placeholder}
      spellCheck={false}
      autoComplete="off"
      aria-label={key}
      onChange={(e) => setForm({ ...form, [key]: e.target.value })}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && dirty && !busy) void save(dirty, '已保存')
      }}
    />
  )

  const keyRow = (name: KeyName) => {
    const has = name === 'accessKeyId' ? settings.hasAccessKeyId : settings.hasAccessKeySecret
    return (
      <div className="bk-row" key={name}>
        <b>{KEY_LABEL[name]}</b>
        {!settings.canStoreKey ? (
          <span className="bk-warn">这台电脑不能加密保存密钥（系统的加密存储用不了），所以不保存。</span>
        ) : editingKey === name ? (
          <span>
            <input type="password" autoComplete="off" spellCheck={false} value={keyText} placeholder={`粘贴 ${KEY_LABEL[name]}`} aria-label={KEY_LABEL[name]} style={{ width: 300 }} onChange={(e) => setKeyText(e.target.value)} />{' '}
            <button
              className="primary"
              disabled={busy || !keyText.trim()}
              onClick={() =>
                void save({ [name]: keyText.trim() }, `已保存 ${KEY_LABEL[name]}`).then((ok) => {
                  if (ok) {
                    setEditingKey(null)
                    setKeyText('')
                  }
                })
              }
            >
              保存
            </button>{' '}
            <button
              onClick={() => {
                setEditingKey(null)
                setKeyText('')
              }}
            >
              取消
            </button>
          </span>
        ) : has ? (
          <span>
            <span className="bk-ok">已填写（不显示）</span>{' '}
            <button
              onClick={() => {
                setEditingKey(name)
                setKeyText('')
              }}
            >
              重新填写
            </button>{' '}
            <button
              className="danger"
              disabled={busy}
              onClick={() => {
                if (window.confirm(`清除已保存的 ${KEY_LABEL[name]}？清除后云端备份会停掉。`)) void save({ [name]: '' }, `已清除 ${KEY_LABEL[name]}${settings.enabled ? '，云端备份已关闭' : ''}`)
              }}
            >
              清除
            </button>
          </span>
        ) : (
          <span>
            <span className="bk-muted">还没填</span>{' '}
            <button
              onClick={() => {
                setEditingKey(name)
                setKeyText('')
              }}
            >
              填写
            </button>
          </span>
        )}
      </div>
    )
  }

  return (
    <div className={attention ? 'bk-panel attention' : 'bk-panel'}>
      <div className="bk-summary">
        <b>云端备份</b>
        <span className={`bk-${summary.tone}`}>{summary.text}</span>
        <button className="link" onClick={() => setOpen(!open)}>
          {open ? '收起' : '展开设置'}
        </button>
      </div>

      {open && (
        <div className="bk-body">
          <p className="bk-hint">{PANEL_INTRO}</p>

          <div className="bk-row">
            <label>
              <input
                type="checkbox"
                disabled={busy}
                checked={settings.enabled}
                onChange={(e) => {
                  if (e.target.checked) {
                    if (!settings.configured) setNote({ kind: 'warn', text: '先把下面的地域、桶名、AccessKey ID 和 AccessKey Secret 填好并保存，点“测试上传”通过后，再打开' })
                    else setConfirming(true)
                  } else void save({ enabled: false }, '已关闭云端备份')
                }}
              />{' '}
              <b>开播时备份到云端</b>
            </label>
            <span className={`bk-${view.tone}`} title={view.detail}>
              {view.label.replace(/^云备份：/, '')}
            </span>
          </div>
          {status && status.phase !== 'off' && status.phase !== 'unavailable' && <p className="bk-hint bk-indent">{view.detail}</p>}
          {status?.phase === 'unavailable' && <p className="bk-hint bk-indent">{view.detail}。设置可以先填好。</p>}

          <div className="bk-box">
            <div className="bk-grid">
              <b>地域</b>
              {field('endpoint', '例如 cn-hangzhou')}
              <span className="bk-tip">{settings.endpoint ? `访问域名 ${settings.endpoint}` : '桶所在的地域；把控制台里的 Endpoint 整个贴进来也行'}</span>
              <b>桶名</b>
              {field('bucket', '只填桶的名字')}
              <span className="bk-tip">Bucket 的名字，不带域名</span>
              <b>目录前缀</b>
              {field('prefix', 'wzk-backup')}
              <span className="bk-tip">备份放在桶里的 {pathExample(settings)}</span>
              <b>设备名</b>
              {field('deviceName', settings.deviceNameCustom ? '' : settings.deviceName)}
              <span className="bk-tip">不填就用这台电脑的名字（{settings.deviceNameCustom ? '现在是自己填的' : settings.deviceName}）；有几台直播电脑时好区分</span>
            </div>
            <div className="bk-row">
              <button className="primary" disabled={busy || !dirty} onClick={() => dirty && void save(dirty, '已保存')}>
                保存
              </button>
              {dirty && <span className="bk-warn">有没保存的修改</span>}
            </div>

            {keyRow('accessKeyId')}
            {keyRow('accessKeySecret')}
            <p className="bk-hint">两项密钥加密保存在这台电脑上，只能重新填、不能查看；不进配置文件、不进日志。</p>

            <div className="bk-row">
              <button disabled={testing || busy || !settings.configured || !!dirty} onClick={() => void test()} title={!settings.configured ? '先把地域、桶名和两项密钥填好并保存' : dirty ? '先保存上面的修改' : '往桶里的“连接测试”目录写一行，看通不通、位置是不是私有的'}>
                {testing ? '正在测试…' : '测试上传'}
              </button>
              <span className="bk-muted">往“{settings.prefix}/连接测试/”里写一行文字，顺便检查这个位置是不是私有的</span>
            </div>
            {note && <p className={`bk-${note.kind}`} role="status">{note.text}</p>}
          </div>

          <div className="bk-box">
            <b>建议</b>
            <ol className="bk-advice">
              {ADVICE.map((a) => (
                <li key={a}>{a}</li>
              ))}
            </ol>
          </div>
        </div>
      )}

      {confirming && (
        <div className="bk-mask">
          <div className="bk-modal" role="alertdialog" aria-label={ENABLE_CONFIRM_TITLE}>
            <h2>{ENABLE_CONFIRM_TITLE}</h2>
            <p>
              打开后，每次真实开播，软件会把下面这些内容传到阿里云 OSS 的桶 <b>{settings.bucket}</b>（{settings.region}）里：
            </p>
            <ul>
              {ENABLE_CONFIRM_UPLOADS.map((u) => (
                <li key={u}>{u}</li>
              ))}
            </ul>
            <p>{ENABLE_CONFIRM_NEVER}</p>
            <p>{ENABLE_CONFIRM_NOTE}</p>
            <div className="bk-actions">
              <button
                className="primary"
                onClick={() => {
                  setConfirming(false)
                  void save({ enabled: true }, '已打开云端备份：下次开播（或者现在正在直播）就开始上传')
                }}
              >
                确认打开
              </button>
              <button autoFocus onClick={() => setConfirming(false)}>
                取消
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
