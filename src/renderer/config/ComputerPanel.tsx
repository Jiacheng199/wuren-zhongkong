/** “这台电脑”一页：页面操作、语音密钥、云端备份、反馈、软件升级。都是改了就存，不归顶上的“保存”管。 */
import { BackupPanel } from '../backup-config/BackupPanel'
import { FeedbackSettings } from '../feedback/FeedbackSettings'
import { AppSettingsPanel } from './AppSettingsPanel'

export function ComputerPanel() {
  return (
    <>
      <AppSettingsPanel />
      <BackupPanel />
      <FeedbackSettings />
    </>
  )
}
