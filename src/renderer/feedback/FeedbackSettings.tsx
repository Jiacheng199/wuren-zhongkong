/**
 * “反馈”设置：放在开播配置“云端备份”下面。只有一项，飞书群机器人的地址；阿里云用云端备份那一份设置。
 * 地址等同密钥，只写不读。样子沿用云端备份的面板。预加载脚本没接上时什么都不显示。
 */
import { useEffect, useState } from 'react'
import type { FeedbackSettingsStatus } from '@shared/feedback'
import '../backup-config/backup-config.css'
import { errorText } from './view'

export function FeedbackSettings() {
  const api = window.wzkFeedback
  const [settings, setSettings] = useState<FeedbackSettingsStatus | null>(null)
  const [open, setOpen] = useState(false)
  const [editing, setEditing] = useState(false)
  const [url, setUrl] = useState('')
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null)

  useEffect(() => {
    if (!api) return
    // 展开时重新读：阿里云那几项可能刚在上面填好
    void api.getSettings().then(setSettings, () => undefined)
  }, [api, open])
  if (!api || !settings) return null

  const run = async (work: () => Promise<{ ok: boolean; text: string }>): Promise<void> => {
    setBusy(true)
    setNote(null)
    setNote(await work().catch((e: unknown) => ({ ok: false, text: errorText(e) })))
    setBusy(false)
  }
  const save = (value: string, done: string): Promise<void> =>
    run(async () => {
      setSettings(await api.setWebhook(value))
      setEditing(false)
      setUrl('')
      return { ok: true, text: done }
    })

  return (
    <div className="bk-panel">
      <div className="bk-summary">
        <b>反馈</b>
        <span className="bk-muted">
          飞书群：{settings.hasWebhook ? '已填' : '没填'}，阿里云：{settings.ossReady ? '可用' : '没配'}
        </span>
        <button className="link" onClick={() => setOpen(!open)}>
          {open ? '收起' : '展开设置'}
        </button>
      </div>
      {open && (
        <div className="bk-body">
          <p className="bk-hint">控制台底部的“反馈”可以上报 bug、提需求。这里定提交后送到哪里：飞书群收到一条消息，截图和全文传到阿里云。填了哪个送哪个，都不填就只存在这台电脑上。只在点“提交”时才往外发。</p>
          <div className="bk-row">
            <b>飞书群机器人地址</b>
            {!settings.canStoreKey ? (
              <span className="bk-warn">这台电脑不能加密保存（系统的加密存储用不了），所以不保存。</span>
            ) : editing ? (
              <span>
                <input type="password" autoComplete="off" spellCheck={false} aria-label="飞书群机器人地址" placeholder="粘贴 Webhook 地址" style={{ width: 300 }} value={url} onChange={(e) => setUrl(e.target.value)} />{' '}
                <button className="primary" disabled={busy || !url.trim()} onClick={() => void save(url, '已保存。点“发一条测试消息”看看通不通')}>
                  保存
                </button>{' '}
                <button
                  onClick={() => {
                    setEditing(false)
                    setUrl('')
                  }}
                >
                  取消
                </button>
              </span>
            ) : (
              <span>
                <span className={settings.hasWebhook ? 'bk-ok' : 'bk-muted'}>{settings.hasWebhook ? '已填写（不显示）' : '还没填'}</span>{' '}
                <button onClick={() => setEditing(true)}>{settings.hasWebhook ? '重新填写' : '填写'}</button>{' '}
                {settings.hasWebhook && (
                  <>
                    <button disabled={busy} onClick={() => void run(() => api.testWebhook().then((r) => ({ ok: r.ok, text: r.message ?? '' })))}>
                      发一条测试消息
                    </button>{' '}
                    <button className="danger" disabled={busy} onClick={() => window.confirm('清除已保存的飞书群机器人地址？清除后反馈不再发到飞书群。') && void save('', '已清除')}>
                      清除
                    </button>
                  </>
                )}
              </span>
            )}
          </div>
          {note && (
            <p className={note.ok ? 'bk-ok' : 'bk-error'} role="status">
              {note.text}
            </p>
          )}
          <p className="bk-hint">怎么拿到地址：飞书群 → 设置 → 群机器人 → 添加机器人 → 自定义机器人。安全设置选“自定义关键词”，填“反馈”，再把 Webhook 地址复制到这里。地址等同密钥，不要发给别人；加密保存在这台电脑上，只能重新填、不能查看。</p>
          <p className="bk-hint">阿里云用上面“云端备份”里填的地域、桶名和密钥，放在同一个目录前缀下的“反馈”文件夹里。云端备份的开关不用打开，没开播时提交反馈也会传。</p>
        </div>
      )}
    </div>
  )
}
