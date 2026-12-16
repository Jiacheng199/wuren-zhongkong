/**
 * “反馈”：放在开播配置“这台电脑”一页。飞书群机器人的地址在这里填（等同密钥，只写不读）；
 * 阿里云用云端备份那一份连接设置，这里只显示能不能用。预加载脚本没接上时什么都不显示。
 */
import { useEffect, useState } from 'react'
import type { FeedbackSettingsStatus } from '@shared/feedback'
import { Fold, Row, Section } from '../config/fields'
import { KeyField } from '../config/KeyField'
import { errorText } from './view'

export function FeedbackSettings(props: { /** 变了就重新读：阿里云那几项刚在上面改过 */ reloadKey?: number }) {
  const api = window.wzkFeedback
  const [settings, setSettings] = useState<FeedbackSettingsStatus | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null)

  useEffect(() => {
    if (!api) return
    void api.getSettings().then(setSettings, (e) => setLoadError(`读不到反馈的设置：${errorText(e)}`))
  }, [api, props.reloadKey])
  if (!api) return null
  if (!settings) return loadError ? <Section title="反馈"><p className="cp-line cp-error">{loadError}</p></Section> : null

  const run = async (work: () => Promise<{ ok: boolean; text: string }>): Promise<boolean> => {
    setBusy(true)
    setNote(null)
    const r = await work().catch((e: unknown) => ({ ok: false, text: errorText(e) }))
    setNote(r)
    setBusy(false)
    return r.ok
  }
  const save = (value: string, done: string): Promise<boolean> =>
    run(async () => {
      setSettings(await api.setWebhook(value))
      return { ok: true, text: done }
    })

  return (
    <Section title="反馈" hint="在控制台点“反馈”提交后，会送到这两处。都没配就只存在这台电脑上。">
      <KeyField
        label="飞书群机器人地址"
        desc="提交后飞书群里收到一条消息。"
        has={settings.hasWebhook}
        canStore={settings.canStoreKey}
        busy={busy}
        placeholder="粘贴 Webhook 地址"
        saveLabel="保存地址"
        clearConfirm="清除已保存的飞书群机器人地址？清除后反馈不再发到飞书群。"
        onSave={(url) => save(url, '已保存。点“发测试消息”看看通不通')}
        onClear={() => void save('', '已清除')}
        extra={
          <button type="button" disabled={busy} onClick={() => void run(() => api.testWebhook().then((r) => ({ ok: r.ok, text: r.message ?? (r.ok ? '已发出，到飞书群里看看' : '没发出去') })))}>
            发测试消息
          </button>
        }
      />
      {note && (
        <p className={`cp-line ${note.ok ? 'cp-ok' : 'cp-error'}`} role="status">
          {note.text}
        </p>
      )}
      <Row label="阿里云" desc="放全文和截图。用云端备份的连接设置，不用打开备份开关。">
        <span className={settings.ossReady ? 'cp-ok' : 'cp-muted'}>{settings.ossReady ? '可以用' : '还不能用，先填云端备份的连接设置'}</span>
      </Row>
      <Fold title="怎么拿到飞书群机器人地址">
        <ol className="cp-tips">
          <li>打开飞书群，点“设置 → 群机器人 → 添加机器人 → 自定义机器人”。</li>
          <li>安全设置选“自定义关键词”，填“反馈”。</li>
          <li>把 Webhook 地址复制到这里。地址等同密钥，不要发给别人。</li>
        </ol>
      </Fold>
    </Section>
  )
}
