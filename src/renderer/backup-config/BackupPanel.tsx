/**
 * “云端备份”：放在开播配置“这台电脑”一页。自己读写、自己保存，马上生效，不用重开软件。
 * 平时只看开关、状态、上次成功和出错原因；地域、桶名、密钥这些收在“连接设置”里，没填全时默认展开。
 * 两项密钥只写不读：界面上只知道“填没填”。打开开关时二次确认，写明会上传什么。
 * 预加载脚本没接上 window.wzkBackup 时什么都不显示。
 */
import { useEffect, useState } from 'react'
import type { BackupSettingsInput, BackupSettingsStatus, BackupStatus } from '../../main/backup/types'
import type { Note } from '../config/computer'
import { Fold, Section, Toggle } from '../config/fields'
import { KeyField } from '../config/KeyField'
import {
  ADVICE,
  ENABLE_CONFIRM_NEVER,
  ENABLE_CONFIRM_NOTE,
  ENABLE_CONFIRM_TITLE,
  ENABLE_CONFIRM_UPLOADS,
  backupApi,
  changedFields,
  connectionSummary,
  fieldsFrom,
  ipcErrorText,
  panelStatus,
  pathExample,
  type TextFields
} from './logic'
import './backup-config.css'

type Where = 'switch' | 'connection'
type KeyName = 'accessKeyId' | 'accessKeySecret'
const KEY_LABEL: Record<KeyName, string> = { accessKeyId: 'AccessKey ID', accessKeySecret: 'AccessKey Secret' }

export function BackupPanel(props: { /** 存了一次设置（反馈那一块要跟着重新读） */ onSaved?: () => void }) {
  const api = backupApi(window)
  const [settings, setSettings] = useState<BackupSettingsStatus | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [status, setStatus] = useState<BackupStatus | null>(null)
  const [form, setForm] = useState<TextFields>({ endpoint: '', bucket: '', prefix: '', deviceName: '' })
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [testing, setTesting] = useState(false)
  const [note, setNote] = useState<(Note & { where: Where }) | null>(null)
  /** 没填全就去打开开关：把“连接设置”展开给他看（换 key 让折叠块重新按展开来） */
  const [unfold, setUnfold] = useState(0)

  useEffect(() => {
    if (!api) return
    void api.getSettings().then(
      (s) => {
        setSettings(s)
        setForm(fieldsFrom(s))
      },
      (e) => setLoadError(`读不到云端备份的设置：${ipcErrorText(e)}`)
    )
    return api.onStatus(setStatus)
    // api 来自 window，整个窗口期间不变
  }, [])

  if (!api) return null
  if (!settings) return loadError ? <Section title="云端备份"><p className="cp-line cp-error">{loadError}</p></Section> : null

  /** resetForm：存的是表单那几项。只存开关或密钥时不动表单，免得冲掉没保存的修改 */
  const save = async (where: Where, input: BackupSettingsInput, okText: string, resetForm = false): Promise<boolean> => {
    setBusy(true)
    setNote(null)
    try {
      const next = await api.setSettings(input)
      setSettings(next)
      if (resetForm) setForm(fieldsFrom(next))
      if (okText) setNote({ where, kind: 'ok', text: okText })
      props.onSaved?.()
      return true
    } catch (e) {
      setNote({ where, kind: 'error', text: ipcErrorText(e) })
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
      setNote({ where: 'connection', kind: r.ok ? 'ok' : 'error', text: r.message + (r.ok && r.ms !== undefined ? `（用了 ${r.ms} 毫秒）` : '') })
    } catch (e) {
      setNote({ where: 'connection', kind: 'error', text: ipcErrorText(e) })
    } finally {
      setTesting(false)
    }
  }

  const view = panelStatus(settings, status, Date.now())
  const dirty = changedFields(form, settings)
  const saveForm = (): void => {
    if (dirty && !busy) void save('connection', dirty, '已保存', true)
  }
  const field = (key: keyof TextFields, label: string, placeholder: string, tip: string) => (
    <>
      <label htmlFor={`backup-${key}`}>{label}</label>
      <input
        id={`backup-${key}`}
        value={form[key]}
        placeholder={placeholder}
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => setForm({ ...form, [key]: e.target.value })}
        onKeyDown={(e) => e.key === 'Enter' && saveForm()}
      />
      <small>{tip}</small>
    </>
  )
  const keyField = (name: KeyName) => (
    <KeyField
      label={KEY_LABEL[name]}
      has={name === 'accessKeyId' ? settings.hasAccessKeyId : settings.hasAccessKeySecret}
      canStore={settings.canStoreKey}
      busy={busy}
      placeholder={`粘贴 ${KEY_LABEL[name]}`}
      clearConfirm={`清除已保存的 ${KEY_LABEL[name]}？清除后云端备份会停掉，反馈也不再传到阿里云。`}
      onSave={(text) => save('connection', { [name]: text }, `已保存 ${KEY_LABEL[name]}`)}
      onClear={() => void save('connection', { [name]: '' }, `已清除 ${KEY_LABEL[name]}${settings.enabled ? '，云端备份已关闭' : ''}`)}
    />
  )
  const noteAt = (where: Where) =>
    note?.where === where && (
      <p className={`cp-line cp-${note.kind}`} role="status">
        {note.text}
      </p>
    )

  return (
    <Section title="云端备份">
      <Toggle
        label="开播时备份到云端"
        desc="真实开播时，把运行记录传到你自己的阿里云，出了问题好查。"
        checked={settings.enabled}
        onChange={(next) => {
          if (busy) return
          if (!next) void save('switch', { enabled: false }, '已关闭云端备份')
          else if (settings.configured) setConfirming(true)
          else {
            setUnfold((n) => n + 1)
            setNote({ where: 'switch', kind: 'warn', text: '先填好下面的连接设置，点“测试上传”通过后再打开。' })
          }
        }}
      >
        <dl className="cp-facts">
          <dt>现在</dt>
          <dd className={`cp-${view.tone}`}>{view.state}</dd>
          {view.last && (
            <>
              <dt>上次成功</dt>
              <dd>{view.last}</dd>
            </>
          )}
          {view.error && (
            <>
              <dt>出错原因</dt>
              <dd className={view.tone === 'error' ? 'cp-error' : 'cp-warn'}>{view.error}</dd>
            </>
          )}
          {view.queue && (
            <>
              <dt>没传完的</dt>
              <dd>{view.queue}</dd>
            </>
          )}
        </dl>
        {noteAt('switch')}
      </Toggle>

      <Fold key={unfold} title="连接设置" summary={connectionSummary(settings)} defaultOpen={!settings.configured || unfold > 0}>
        <div className="cp-form">
          {field('endpoint', '地域', '例如 cn-hangzhou', settings.endpoint ? `访问域名 ${settings.endpoint}` : '桶所在的地域，也可以把 Endpoint 整个贴进来')}
          {field('bucket', '桶名', '只填桶的名字', '不带域名')}
          {field('prefix', '目录前缀', 'wzk-backup', `放在 ${pathExample(settings)}`)}
          {field('deviceName', '设备名', settings.deviceNameCustom ? '' : settings.deviceName, '不填就用这台电脑的名字，有几台电脑时好区分')}
          <div className="cp-form-actions">
            <button type="button" className={dirty ? 'primary' : undefined} disabled={busy || !dirty} onClick={saveForm}>
              保存这几项
            </button>
            {dirty && <span className="cp-warn">改了还没保存</span>}
          </div>
        </div>
        {keyField('accessKeyId')}
        {keyField('accessKeySecret')}
        <div className="ui-row">
          <div className="ui-row-main cp-wrap">
            <span className="ui-row-text">
              <b>测试上传</b>
              <small>往桶里写一行字，看通不通，顺便检查是不是私有的。</small>
            </span>
            <span className="ui-row-ctl">
              <button type="button" disabled={testing || busy || !settings.configured || !!dirty} onClick={() => void test()} title={!settings.configured ? '先把地域、桶名和两项密钥填好并保存' : dirty ? '先保存上面的修改' : undefined}>
                {testing ? '正在测试…' : '测试上传'}
              </button>
            </span>
          </div>
          {noteAt('connection')}
        </div>
        <ul className="cp-tips">
          {ADVICE.map((a) => (
            <li key={a}>{a}</li>
          ))}
        </ul>
      </Fold>

      {confirming && (
        <div className="bk-mask" onKeyDown={(e) => e.key === 'Escape' && setConfirming(false)}>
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
                  void save('switch', { enabled: true }, '已打开云端备份：下次开播（或者现在正在直播）就开始上传')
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
    </Section>
  )
}
