/** OBS 画面（RD-0088）：有人在看时向 OBS 要某个场景或来源的截图。只读，不切场景、不改来源、不动推流。 */
import type { ObsPictureFrame, ObsPictureStatus, ObsSourceList, PrompterScreenConfig } from '@shared/prompterScreen'
import type { ObsService } from '../media/obs/service'

export interface ObsPicture {
  getStatus(): ObsPictureStatus
  setConfig(config: PrompterScreenConfig['obs']): void
  /** 有没有提词屏正在显示 OBS 画面 */
  setWatching(watching: boolean): void
  /** OBS 连接状态、场景变了（media/app.ts 转告） */
  obsChanged(): void
  listSources(): Promise<ObsSourceList>
  dispose(): void
}

/** 只用到 OBS 服务里“读”的部分 */
export type ObsReader = Pick<ObsService, 'connection' | 'view'>

export function createObsPicture(_options: {
  /** 素材模块还没装好时是 undefined */
  getObs(): ObsReader | undefined
  onStatus(status: ObsPictureStatus): void
  onFrame(frame: ObsPictureFrame): void
}): ObsPicture {
  return {
    getStatus: () => ({ state: 'off' }),
    setConfig: () => {},
    setWatching: () => {},
    obsChanged: () => {},
    listSources: async () => ({ ok: false, message: '还没接上', scenes: [], inputs: [] }),
    dispose: () => {}
  }
}
