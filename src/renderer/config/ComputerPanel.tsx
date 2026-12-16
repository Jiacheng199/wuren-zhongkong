/** “这台电脑”一页：页面操作、语音服务密钥、云端备份、反馈、软件版本。都不归顶上的“保存”管。 */
import { AdminPanel } from './AdminPanel'
import { QianchuanPanel } from './QianchuanPanel'
import { useCallback, useState } from 'react'
import { BackupPanel } from '../backup-config/BackupPanel'
import { FeedbackSettings } from '../feedback/FeedbackSettings'
import { AppSettingsPanel } from './AppSettingsPanel'
import { VersionPanel, useUpdateInfo } from './VersionPanel'
import './computer.css'

export function ComputerPanel() {
  const { update, refresh } = useUpdateInfo()
  // 反馈往阿里云送用的是云端备份那几项，那边存了这边要重新读
  const [backupSaves, setBackupSaves] = useState(0)
  const onBackupSaved = useCallback(() => setBackupSaves((n) => n + 1), [])
  return (
    <>
      <p className="cp-intro">这一页的设置只存在这台电脑上，不用点顶上的“保存”：开关改了就存，密钥和地址填完点旁边的保存。</p>
      <AppSettingsPanel update={update} />
      <QianchuanPanel />
      <BackupPanel onSaved={onBackupSaved} />
      <AdminPanel />
      <FeedbackSettings reloadKey={backupSaves} />
      {update && <VersionPanel update={update} refresh={refresh} />}
    </>
  )
}
