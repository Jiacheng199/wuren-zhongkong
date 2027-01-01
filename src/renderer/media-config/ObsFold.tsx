/** OBS 连接：地址跟着“保存”走；密码单独存（只写不读），点了就存；测试连接 */
import { useState } from 'react'
import { obsUrlProblem } from '../../main/media/obs/url'
import type { WzkMediaApi } from '../../main/media/preloadApi'
import type { ObsSettings, ObsStatusView, ObsTestResult } from '../../main/media/types'
import { Fold } from '../config/fields'

const STATE_LABEL: Record<ObsStatusView['state'], string> = {
  off: '没打开',
  connecting: '正在连接…',
  connected: '已连上',
  reconnecting: '没连上，正在重连',
  authFailed: '没连上'
}

/** 折叠标题旁的一句：没选 OBS、选了还没保存、连没连上 */
export function obsSummary(value: ObsSettings, status: ObsStatusView | undefined): string {
  if (!value.enabled) return status?.enabled ? '保存后断开' : '没打开'
  if (obsUrlProblem(value.url)) return '地址不对'
  if (!status?.enabled) return '保存后连接'
  if (status.url !== value.url) return '保存后重连'
  return STATE_LABEL[status.state]
}

export function ObsFold(props: { api: WzkMediaApi; value: ObsSettings; status: ObsStatusView | undefined; onChange(v: ObsSettings): void; onScenes(scenes: string[]): void }) {
  const { api, value, status } = props
  const [password, setPassword] = useState('')
  const [pwNote, setPwNote] = useState<{ ok: boolean; text: string } | null>(null)
  const [testing, setTesting] = useState(false)
  const [result, setResult] = useState<ObsTestResult | null>(null)
  const urlProblem = obsUrlProblem(value.url)
  const connected = status?.state === 'connected'

  const savePassword = async (pw: string): Promise<void> => {
    try {
      const r = await api.obsSetPassword(pw)
      setPwNote(r.ok ? { ok: true, text: pw ? '密码已保存' : '密码已清空' } : { ok: false, text: `密码没保存：${r.message ?? '未知原因'}` })
      if (r.ok) setPassword('')
    } catch (e) {
      setPwNote({ ok: false, text: `密码没保存：${e instanceof Error ? e.message : String(e)}` })
    }
  }
  const test = async (): Promise<void> => {
    setTesting(true)
    setResult(null)
    try {
      const r = await api.obsTest(value.url)
      setResult(r)
      if (r.scenes) props.onScenes(r.scenes)
    } catch (e) {
      setResult({ ok: false, message: `测试没成功：${e instanceof Error ? e.message : String(e)}` })
    } finally {
      setTesting(false)
    }
  }

  return (
    <Fold title="OBS 连接" summary={obsSummary(value, status)}>
      <p className="hint">OBS 切场景不会改变推流设置。密码点了就存，测试马上连一次。改地址或切换播放方式后要点“保存”。</p>
      <div className="mc-field">
        <label htmlFor="mc-obs-url">地址</label>
        <div>
          <input id="mc-obs-url" className={urlProblem ? 'mc-wide invalid' : 'mc-wide'} value={value.url} placeholder="ws://127.0.0.1:4455" onChange={(e) => props.onChange({ ...value, url: e.target.value.trim() })} />
          <p className={urlProblem ? 'error' : 'hint'}>{urlProblem ?? 'OBS 在这台电脑上就不用改。端口在 OBS 的“工具 → WebSocket 服务器设置”里看。'}</p>
        </div>
      </div>
      <div className="mc-field">
        <label htmlFor="mc-obs-password">密码</label>
        <div>
          <div className="mc-inline">
            <span className={status?.hasPassword ? 'ok nowrap' : 'muted nowrap'}>{status?.hasPassword ? '已填' : '没填'}</span>
            <input id="mc-obs-password" type="password" className="mc-wide" autoComplete="off" value={password} placeholder={status?.hasPassword ? '要换密码就在这里重新填' : 'OBS 里“启用身份验证”时填那里的密码'} onChange={(e) => setPassword(e.target.value)} />
            <button disabled={!password || status?.canStorePassword === false} onClick={() => void savePassword(password)}>
              保存密码
            </button>
            <button disabled={!status?.hasPassword} onClick={() => void savePassword('')}>
              清空
            </button>
          </div>
          <p className="hint">加密存在这台电脑上，保存后看不到原文。</p>
          {status?.canStorePassword === false && <p className="warn">这台电脑现在不能加密保存密码。</p>}
          {pwNote && <p className={pwNote.ok ? 'ok' : 'error'}>{pwNote.text}</p>}
        </div>
      </div>
      <div className="mc-field">
        <span className="mc-label">状态</span>
        <div>
          <div className="mc-inline">
            <span className={connected ? 'ok' : status?.enabled ? 'warn' : 'muted'}>
              {STATE_LABEL[status?.state ?? 'off']}
              {connected && status.obsVersion ? `（OBS ${status.obsVersion}）` : ''}
              {!connected && status?.message ? `：${status.message}` : ''}
            </span>
            <button disabled={testing || !!urlProblem} onClick={() => void test()}>
              {testing ? '测试中…' : '测试连接'}
            </button>
          </div>
          {result && (
            <p className={result.ok ? 'ok' : 'error'}>
              {result.message}
              {result.obsVersion ? `；OBS ${result.obsVersion}` : ''}
              {result.scenes ? `；场景：${result.scenes.join('、') || '（没有）'}` : ''}
              {result.currentScene ? `；现在在“${result.currentScene}”` : ''}
            </p>
          )}
        </div>
      </div>
    </Fold>
  )
}
