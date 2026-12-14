/**
 * 云端备份（R 路，2026-12-14 用户定）：真实开播期间，把这场直播的运行记录准实时传到用户自己的阿里云 OSS 私有位置。
 * 这里是本模块对外的类型和 IPC 通道。集成时要搬进 src/shared/ 的见交接说明；在那之前界面直接从这里引用。
 */

/** 给界面看的设置。两项密钥只写不读：界面只知道“填没填” */
export interface BackupSettingsStatus {
  /** 开关，默认 false */
  enabled: boolean
  /** 地域，例如 cn-hangzhou；没填为空字符串 */
  region: string
  /** 按地域推出来的访问域名，例如 oss-cn-hangzhou.aliyuncs.com；没填为空字符串 */
  endpoint: string
  bucket: string
  /** 目录前缀，默认 wzk-backup */
  prefix: string
  /** 设备名（云端目录的一层）；没填时用这台电脑的名字 */
  deviceName: string
  /** deviceName 是不是运营自己填的 */
  deviceNameCustom: boolean
  hasAccessKeyId: boolean
  hasAccessKeySecret: boolean
  /** 这台电脑能不能加密保存密钥 */
  canStoreKey: boolean
  /** 地域、桶名、两项密钥都填了 */
  configured: boolean
}

export interface BackupSettingsInput {
  enabled?: boolean
  /** 地域或 Endpoint，怎么填都行：cn-hangzhou / oss-cn-hangzhou / oss-cn-hangzhou.aliyuncs.com / 带 https:// 的 */
  endpoint?: string
  bucket?: string
  prefix?: string
  /** 空字符串 = 用电脑名 */
  deviceName?: string
  /** 不传 = 不改；空字符串 = 清除 */
  accessKeyId?: string
  accessKeySecret?: string
}

/**
 * 备份现在的状态：
 * - unavailable  假页面模式或自动化测试：不传、不连网
 * - off          没开
 * - notConfigured 开了，但地域、桶名或密钥没填全
 * - idle         开着，现在没开播，也没有要补传的
 * - backingUp    正在备份（直播中，上传跟得上）
 * - catchingUp   断线补传中（有内容在本机排队）
 * - failed       连续失败，或者备份位置不安全（公开可读）
 */
export type BackupPhase = 'unavailable' | 'off' | 'notConfigured' | 'idle' | 'backingUp' | 'catchingUp' | 'failed'

export interface BackupStatus {
  phase: BackupPhase
  /** 现在有没有一场直播在备份 */
  live: boolean
  /** 最近一次上传成功的时间 */
  lastSuccessAt?: number
  /** 本机排队还没传上去的字节数、批数 */
  queuedBytes: number
  queuedChunks: number
  /** 最近一次失败的原因（中文，一句话，不含密钥）；上传成功后清掉 */
  lastError?: string
  /** 连续失败了几次 */
  failures: number
  /** 因为本机排队超过上限而丢掉的字节数（这次运行以来） */
  droppedBytes: number
  /** 这场直播在云端的目录（桶里的路径），没有在备份时没有 */
  sessionPath?: string
}

export interface BackupTestResult {
  ok: boolean
  /** 给运营看的一句话：通了（写到了哪里），或者哪里不对 */
  message: string
  ms?: number
}

export const BACKUP_IPC = {
  getSettings: 'backup:getSettings',
  setSettings: 'backup:setSettings',
  test: 'backup:test',
  getStatus: 'backup:getStatus',
  /** 主进程 → 界面：状态变了 */
  statusChanged: 'backup:statusChanged'
} as const

/** 每场直播在云端的目录里有这些文件 */
export type StreamId = 'log' | 'media' | 'transcript' | 'comments' | 'runtime' | 'errors' | 'config'

export const STREAMS: Record<StreamId, { name: string; ext: string; contentType: string; from: 'tail' | 'memory' }> = {
  log: { name: '操作日志', ext: 'jsonl', contentType: 'text/plain; charset=utf-8', from: 'tail' },
  media: { name: '素材播放', ext: 'jsonl', contentType: 'text/plain; charset=utf-8', from: 'tail' },
  transcript: { name: '话术记录', ext: 'csv', contentType: 'text/csv; charset=utf-8', from: 'tail' },
  comments: { name: '评论记录', ext: 'csv', contentType: 'text/csv; charset=utf-8', from: 'tail' },
  runtime: { name: '运行情况', ext: 'jsonl', contentType: 'text/plain; charset=utf-8', from: 'memory' },
  errors: { name: '报错', ext: 'jsonl', contentType: 'text/plain; charset=utf-8', from: 'memory' },
  config: { name: '本场配置', ext: 'jsonl', contentType: 'text/plain; charset=utf-8', from: 'memory' }
}

export const STREAM_IDS = Object.keys(STREAMS) as StreamId[]
export const INFO_OBJECT = '场次信息.json'

/** 第 1 段就叫“操作日志.jsonl”；云端那个文件接不上时换一段：“操作日志.第2段.jsonl” */
export function streamObjectName(id: StreamId, part: number): string {
  const s = STREAMS[id]
  return part <= 1 ? `${s.name}.${s.ext}` : `${s.name}.第${part}段.${s.ext}`
}
