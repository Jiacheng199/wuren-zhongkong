/**
 * 把 electron-updater / 网络 / 文件系统的错误翻成运营看得懂的一句中文。
 * 只看错误代码和 HTTP 状态码，绝不带原始错误信息（里面可能有升级地址、请求头）。
 */
export type UpdateStage = 'check' | 'download'

interface ErrorLike {
  code?: unknown
  statusCode?: unknown
  message?: unknown
}

/** Chromium 的网络错误（Electron net 模块）写在 message 里，形如 net::ERR_NAME_NOT_RESOLVED；只取这个代码 */
function netErrorCode(message: string): string | undefined {
  return /net::(ERR_[A-Z_]+)/.exec(message)?.[1]
}

const NETWORK_CODES = new Set(['ENOTFOUND', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'ESOCKETTIMEDOUT'])

export function describeUpdateError(err: unknown, stage: UpdateStage): string {
  const e = (err && typeof err === 'object' ? err : {}) as ErrorLike
  const code = typeof e.code === 'string' ? e.code : undefined
  const message = typeof e.message === 'string' ? e.message : typeof err === 'string' ? err : ''
  const status = typeof e.statusCode === 'number' ? e.statusCode : Number(/^(\d{3}) /.exec(message)?.[1]) || undefined
  const net = netErrorCode(message)

  if (code === 'ERR_CHECKSUM_MISMATCH' || /checksum mismatch/i.test(message)) return '下载的新版安装包校验不一致，已丢弃，稍后会重新下载'
  if (code === 'ERR_UPDATER_INVALID_SIGNATURE') return '新版安装包的签名校验没通过，没有安装'
  if (code === 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND') return '升级服务器上找不到升级清单（latest.yml）'
  if (code === 'ERR_UPDATER_INVALID_UPDATE_INFO' || code === 'ERR_UPDATER_INVALID_VERSION' || code === 'ERR_UPDATER_NO_FILES_PROVIDED' || code === 'ERR_UPDATER_NO_CHECKSUM')
    return '升级清单（latest.yml）的内容不对，读不懂'
  if (code === 'ENOSPC') return '磁盘空间不够，下载不了新版'
  if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') return '没有权限写下载目录（可能被杀毒软件拦了），新版没下载成功'
  if (status === 403) return stage === 'check' ? '升级服务器拒绝读取升级清单（403），可能文件没设成公开读' : '升级服务器拒绝下载新版安装包（403），可能文件没设成公开读'
  if (status === 404) return stage === 'check' ? '升级服务器上找不到升级清单（latest.yml）' : '升级服务器上找不到新版安装包'
  if (status !== undefined && status >= 500) return `升级服务器出错了（${status}），稍后再试`
  if (net || (code && NETWORK_CODES.has(code))) {
    const which = net ?? code
    if (which === 'ERR_CERT_AUTHORITY_INVALID' || which?.startsWith('ERR_CERT_') || which?.startsWith('ERR_SSL_')) return `连升级服务器时证书有问题（${which}），检查电脑时间是否准确`
    if (which === 'ERR_INTERNET_DISCONNECTED') return '电脑没联网，连不上升级服务器'
    return `连不上升级服务器（${which}），检查网络`
  }
  if (status !== undefined) return `${stage === 'check' ? '检查更新' : '下载新版'}失败（服务器返回 ${status}）`
  return `${stage === 'check' ? '检查更新失败' : '下载新版失败'}${code ? `（${code}）` : ''}`
}
