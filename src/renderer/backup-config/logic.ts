/**
 * 云端备份面板和状态小组件的判断逻辑。纯函数，不碰 React、不碰 window（除了 backupApi 取接口）。
 */
import type { WzkBackupApi } from '../../main/backup/preloadApi'
import type { BackupSettingsInput, BackupSettingsStatus, BackupStatus } from '../../main/backup/types'

/** 取 window.wzkBackup；没接上（老版本、演示）返回 undefined */
export function backupApi(win: unknown): WzkBackupApi | undefined {
  const api = (win as { wzkBackup?: Partial<WzkBackupApi> } | undefined)?.wzkBackup
  return api && typeof api.getSettings === 'function' && typeof api.getStatus === 'function' ? (api as WzkBackupApi) : undefined
}

export function ipcErrorText(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e)
  return raw.replace(/^Error invoking remote method '[^']*':\s*/, '').replace(/^Error:\s*/, '')
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} 字节`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

const pad = (n: number): string => String(n).padStart(2, '0')

/** 今天的只写时分秒；不是今天的带上月日 */
export function clockText(at: number, now: number): string {
  const d = new Date(at)
  const t = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  const n = new Date(now)
  const sameDay = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()
  return sameDay ? t : `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${t}`
}

export type Tone = 'ok' | 'warn' | 'error' | 'muted'

export interface StatusView {
  tone: Tone
  /** 短的：控制台上一直显示的那几个字 */
  label: string
  /** 长的：鼠标停上去、或者面板里显示的一句话 */
  detail: string
}

/** 备份状态怎么显示：没开 / 正在备份（最近一次成功时间）/ 断线补传中（排队多少）/ 失败（原因） */
export function statusView(status: BackupStatus | null | undefined, now: number): StatusView {
  if (!status) return { tone: 'muted', label: '云备份：读不到状态', detail: '读不到云端备份的状态' }
  const last = status.lastSuccessAt !== undefined ? `最近一次成功 ${clockText(status.lastSuccessAt, now)}` : '还没成功传过'
  const queued = status.queuedChunks > 0 ? `本机排队 ${formatBytes(status.queuedBytes)}（${status.queuedChunks} 批）` : ''
  const dropped = status.droppedBytes > 0 ? `排队超过上限，已丢掉最旧的 ${formatBytes(status.droppedBytes)}` : ''
  const join = (...parts: string[]): string => parts.filter(Boolean).join('；')
  switch (status.phase) {
    case 'unavailable':
      return { tone: 'muted', label: '云备份：假页面不传', detail: '现在是假页面模式（开发、测试用），不备份、不连云端' }
    case 'off':
      return { tone: 'muted', label: '云备份：没开', detail: join('云端备份没开。到“开播配置 → 这台电脑”里打开', queued && `${queued}，打开后会补传`) }
    case 'notConfigured':
      return { tone: 'warn', label: '云备份：没填全', detail: '云端备份开着，但地域、桶名或密钥没填全（或者换了电脑密钥解不开），现在不会上传。到开播配置里重新填' }
    case 'idle':
      return { tone: 'muted', label: '云备份：已开，开播后开始', detail: join('云端备份已打开，现在没开播，不上传', status.lastSuccessAt !== undefined ? last : '', dropped) }
    case 'backingUp':
      return { tone: 'ok', label: `云备份：正在备份 · ${status.lastSuccessAt !== undefined ? clockText(status.lastSuccessAt, now) : '刚开始'}`, detail: join('正在备份这场直播', last, status.sessionPath ? `云端目录 ${status.sessionPath}` : '', dropped) }
    case 'catchingUp':
      return {
        tone: 'warn',
        label: `云备份：断线补传中 · 排队 ${formatBytes(status.queuedBytes)}`,
        detail: join(status.live ? '上传跟不上或者断线了，内容先留在这台电脑上，通了会自动补传' : '正在补传之前没传完的内容', queued, status.lastError ? `上一次失败：${status.lastError}` : '', last, dropped)
      }
    case 'failed':
      return { tone: 'error', label: '云备份：失败', detail: join(status.lastError ?? '上传失败', queued, last, dropped, '直播不受影响') }
  }
}

export interface PanelStatus {
  tone: Tone
  /** 现在怎样，几个字 */
  state: string
  /** 上次成功的时间；没开也没传过时不显示 */
  last?: string
  /** 出错的原因 */
  error?: string
  /** 排队、丢掉的内容 */
  queue?: string
}

/** 设置页开关下面的几行：状态、上次成功、出错原因。status 是 null = 还没读到 */
export function panelStatus(settings: BackupSettingsStatus, status: BackupStatus | null, now: number): PanelStatus {
  const success = status?.lastSuccessAt !== undefined ? clockText(status.lastSuccessAt, now) : undefined
  const queue =
    [
      status && status.queuedBytes > 0 ? `${formatBytes(status.queuedBytes)} 还在这台电脑上${!settings.enabled ? '，打开后会补传' : status.phase === 'failed' ? '，修好后会补传' : '，会自动补传'}` : '',
      status && status.droppedBytes > 0 ? `排队太多，已丢掉最旧的 ${formatBytes(status.droppedBytes)}` : ''
    ]
      .filter(Boolean)
      .join('；') || undefined
  if (!settings.enabled) return { tone: 'muted', state: settings.configured ? '没开，连接已经填好，可以打开' : '没开', last: success, queue }
  const base = { last: success ?? '还没成功传过', queue }
  switch (status?.phase) {
    case undefined:
      return { tone: 'muted', state: '正在读取状态…' }
    case 'unavailable':
      return { tone: 'muted', state: '现在是假页面，不备份' }
    case 'off':
    case 'idle':
      return { ...base, tone: 'ok', state: '已开，开播后自动开始', error: status?.lastError }
    case 'notConfigured':
      return { ...base, tone: 'warn', state: '没在备份', error: '连接设置没填全，或者换了电脑、密钥要重新填' }
    case 'backingUp':
      return { ...base, tone: 'ok', state: '正在备份这场直播', error: status?.lastError }
    case 'catchingUp':
      return { ...base, tone: 'warn', state: status?.live ? '传得慢或断线了，通了自动补传' : '正在补传之前没传完的', error: status?.lastError }
    case 'failed':
      return { ...base, tone: 'error', state: '没传上去，直播不受影响', error: status?.lastError ?? '点下面的“测试上传”看原因' }
  }
}

/** “连接设置”折叠标题旁边：填好了写传到哪，没填全写还差什么 */
export function connectionSummary(s: BackupSettingsStatus): string {
  const missing = [!s.region && '地域', !s.bucket && '桶名', !s.hasAccessKeyId && 'AccessKey ID', !s.hasAccessKeySecret && 'AccessKey Secret'].filter(Boolean)
  return missing.length ? `还没填：${missing.join('、')}` : `已填好：${s.bucket}（${s.region}）`
}

export interface TextFields {
  endpoint: string
  bucket: string
  prefix: string
  deviceName: string
}

/** 表单的初始值：地域显示成 cn-hangzhou；设备名没自己填过就留空（用电脑名） */
export function fieldsFrom(settings: BackupSettingsStatus): TextFields {
  return { endpoint: settings.region, bucket: settings.bucket, prefix: settings.prefix, deviceName: settings.deviceNameCustom ? settings.deviceName : '' }
}

/** 只提交改过的项；都没改返回 null */
export function changedFields(form: TextFields, settings: BackupSettingsStatus): BackupSettingsInput | null {
  const base = fieldsFrom(settings)
  const out: BackupSettingsInput = {}
  for (const k of ['endpoint', 'bucket', 'prefix', 'deviceName'] as const) {
    if (form[k].trim() !== base[k]) out[k] = form[k].trim()
  }
  return Object.keys(out).length ? out : null
}

/** 备份在桶里的位置，给运营看的例子 */
export function pathExample(settings: BackupSettingsStatus): string {
  return `${settings.prefix}/日期/${settings.deviceName}/开播时间/`
}

export const ENABLE_CONFIRM_TITLE = '打开云端备份？'
export const ENABLE_CONFIRM_UPLOADS = [
  '操作日志：每个动作的时间、触发原因、动作、结果；告警、暂停和恢复、设置变化',
  '话术记录：主播说的每句话的文字（不含声音）',
  '评论记录：观众的评论（含昵称）和软件的回复',
  '素材播放记录',
  '运行情况和报错：软件版本、系统版本、屏幕和缩放、各模块状态、内存占用',
  '本场配置：商品表、各功能怎么执行、各项限制和开关'
]
export const ENABLE_CONFIRM_NEVER = '不会上传：任何密钥、账号密码、Cookie 和登录信息；直播的声音；素材文件本身。'
export const ENABLE_CONFIRM_NOTE = '内容只传到你自己填的这个阿里云 OSS 桶里，软件的开发者看不到。只在真实开播时上传；会产生很少的阿里云费用（十小时的直播大约十几 MB）。'

export const ADVICE = [
  '单独建一个私有的桶（读写权限选“私有”）。不要用放升级包的那个桶——那里公开可读。',
  '单独建一个 RAM 子账号，只给它这个桶的写入权限（oss:PutObject），把它的 AccessKey 填在这里。不要填主账号的 AccessKey。',
  '桶不要开“合规保留”，开了以后文件不能往后追加。'
]
