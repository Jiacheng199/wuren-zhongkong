/**
 * 云端备份的状态小组件：一个小圆点加几个字。控制台上一直显示，运营一眼看得出
 * 没开 / 正在备份（最近一次成功时间）/ 断线补传中（排队多少）/ 失败（原因）。鼠标停上去看详情。
 * 不依赖控制台的样式，哪个窗口都能直接放：<BackupStatusBadge onClick={() => window.wzk.openWindow('config')} />
 * 预加载脚本没接上 window.wzkBackup 时什么都不显示。
 */
import { useEffect, useState } from 'react'
import type { BackupStatus } from '../../main/backup/types'
import { backupApi, statusView } from './logic'
import './backup-config.css'

/** 订阅备份状态；没有接口时一直是 undefined */
export function useBackupStatus(): BackupStatus | null | undefined {
  const [status, setStatus] = useState<BackupStatus | null | undefined>(undefined)
  useEffect(() => {
    const api = backupApi(window)
    if (!api) return
    setStatus(null)
    return api.onStatus(setStatus)
  }, [])
  return status
}

export function BackupStatusBadge(props: { /** 点了以后做什么（比如打开开播配置）；不传就只是显示 */ onClick?: () => void }) {
  const status = useBackupStatus()
  if (status === undefined || status === null) return null
  const view = statusView(status, Date.now())
  const content = (
    <>
      <span className="bk-dot" aria-hidden="true" />
      <span>{view.label}</span>
    </>
  )
  const className = `bk-badge bk-${view.tone}`
  return props.onClick ? (
    <button type="button" className={className} title={view.detail} onClick={props.onClick}>
      {content}
    </button>
  ) : (
    <span className={className} title={view.detail} role="status">
      {content}
    </span>
  )
}
