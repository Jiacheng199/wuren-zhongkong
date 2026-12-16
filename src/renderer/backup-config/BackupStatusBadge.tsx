/**
 * 云端备份在控制台上的显示。正常、没开、没开播都只有一个小圆点（鼠标停上去看详情）；
 * 没填全、断线补传、失败时另外展开一行写清楚（要不要展开由控制台的 notices.ts 判断）。
 * 点了打开开播配置里的“这台电脑”。预加载脚本没接上 window.wzkBackup 时什么都不显示。
 */
import { useEffect, useState } from 'react'
import type { BackupStatus } from '../../main/backup/types'
import { backupApi, statusView, type StatusView } from './logic'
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

/** 一直在的小圆点：绿 正在备份，灰 没开或没开播，黄 补传中或没填全，红 失败 */
export function BackupStatusBadge(props: {
  /** 点了以后做什么（比如打开开播配置）；不传就只是显示 */
  onClick?: () => void
  /** 只要圆点不要字（控制台用）；字放在鼠标停上去的说明里 */
  dotOnly?: boolean
}) {
  const status = useBackupStatus()
  if (!status) return null
  const view = statusView(status, Date.now())
  const content = (
    <>
      <span className="bk-dot" aria-hidden="true" />
      {!props.dotOnly && <span>{view.label}</span>}
    </>
  )
  const common = { className: `bk-badge bk-${view.tone}`, title: props.dotOnly ? `${view.label}\n${view.detail}` : view.detail, 'aria-label': props.dotOnly ? view.label : undefined }
  return props.onClick ? (
    <button type="button" {...common} onClick={props.onClick}>
      {content}
    </button>
  ) : (
    <span {...common} role="status">
      {content}
    </span>
  )
}

/** 出了问题才有的一行：怎么了 + 去设置 */
export function BackupNotice(props: { view: StatusView | null; onClick: () => void }) {
  const { view } = props
  if (!view) return null
  return (
    <div className={`bk-notice bk-notice-${view.tone}`} role="status">
      <div className="bk-notice-main">
        <b>{view.label}</b>
        <div>{view.detail}</div>
      </div>
      <button type="button" className="btn btn-small" onClick={props.onClick}>
        去设置
      </button>
    </div>
  )
}
