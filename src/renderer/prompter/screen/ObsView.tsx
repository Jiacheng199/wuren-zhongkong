/** 提词屏上的 OBS 画面（RD-0088） */
import type { ObsPictureStatus, PrompterScreenConfig } from '@shared/prompterScreen'

export interface ObsViewProps {
  config: PrompterScreenConfig['obs']
  status: ObsPictureStatus | undefined
  /** 演示模式：不打开摄像头、不连 OBS，画一个会动的假画面 */
  demo?: boolean
}

export function ObsView(_props: ObsViewProps) {
  return null
}
