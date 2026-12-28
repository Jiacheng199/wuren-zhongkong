/** 声音和画面：声音输出到哪、画面怎么进直播间（播放窗口还是 OBS） */
import { useCallback, useEffect, useState } from 'react'
import type { WzkMediaApi } from '../../main/media/preloadApi'
import type { IdleLook, MediaCueSettings, MediaStatus, OutputDevice } from '../../main/media/types'
import { Choice, Fold, Row, Section } from '../config/fields'
import { ObsFold } from './ObsFold'

/** 播放窗口没在播时的样子。type 里的说明是写给开发看的长文，这里各写一句 */
const LOOKS: { value: IdleLook; label: string; desc: string }[] = [
  { value: 'black', label: '黑屏', desc: '没在播时是黑的，会挡住下面的摄像头。' },
  { value: 'transparent', label: '透明', desc: '没在播时看得到下面的摄像头。' },
  { value: 'hidden', label: '隐藏窗口', desc: '播视频时才出现，播完藏起来。' },
  { value: 'greenscreen', label: '绿幕', desc: '没在播时是纯绿色，在直播伴侣里抠掉。最稳。' }
]

export function OutputSection(props: { api: WzkMediaApi; draft: MediaCueSettings; status: MediaStatus | null; onPatch(p: Partial<MediaCueSettings>): void; onScenes(scenes: string[]): void }) {
  const { api, draft, status, onPatch } = props
  const [outputs, setOutputs] = useState<OutputDevice[] | null>(null)
  const refreshOutputs = useCallback(() => {
    setOutputs(null)
    void api.listOutputs().then(setOutputs, () => setOutputs([]))
  }, [api])
  useEffect(refreshOutputs, [refreshOutputs])

  const { deviceId, label } = draft.output
  const listed = !!outputs?.some((o) => o.deviceId === deviceId)
  const missing = !!deviceId && !!outputs?.length && !outputs.some((o) => o.deviceId === deviceId || o.label === label)
  const adjusting = status?.playerAdjusting === true
  const obsCues = draft.cues.filter((c) => c.playMode === 'obs').length

  return (
    <Section title="声音和画面">
      <Row label="声音输出到" desc="要让观众听到，选直播软件能收到的设备，比如虚拟声卡。">
        <select
          className="mc-output"
          aria-label="声音输出到"
          value={deviceId ?? ''}
          onChange={(e) => {
            const d = outputs?.find((o) => o.deviceId === e.target.value)
            onPatch({ output: d ? { deviceId: d.deviceId, label: d.label } : {} })
          }}
        >
          <option value="">系统默认输出设备</option>
          {deviceId && !listed && (
            <option value={deviceId}>
              {label ?? '已选的设备'}
              {missing ? '（现在找不到）' : ''}
            </option>
          )}
          {(outputs ?? []).map((o) => (
            <option key={o.deviceId} value={o.deviceId}>
              {o.label}
            </option>
          ))}
        </select>
        <button title="刚插上的设备没出现时点这里" onClick={refreshOutputs}>
          刷新
        </button>
      </Row>
      {missing && <p className="warn">选的输出设备现在找不到，播放时会改从系统默认设备出。</p>}

      <div className="mc-block" role="group" aria-label="画面怎么进直播间">
        <b>画面怎么进直播间</b>
        <Choice
          name="mc-route"
          value={draft.obs.enabled ? 'obs' : 'window'}
          options={[
            { value: 'window', label: '播放窗口', desc: '在直播伴侣里用“窗口采集”选“素材播放”窗口。' },
            { value: 'obs', label: '用 OBS', desc: '触发时 OBS 切到素材场景，停下时切回来。提词屏要看 OBS 里的场景或来源，也选这个。' }
          ]}
          onChange={(v) => onPatch({ obs: { ...draft.obs, enabled: v === 'obs' } })}
        />
        {draft.obs.enabled && (
          <p className={obsCues ? 'hint' : 'warn'}>
            {obsCues ? `${obsCues} 条素材用 OBS 切场景，其余的仍在播放窗口里播。` : '还没有素材用 OBS：要用 OBS 播素材，点开素材把“播放方式”改成“OBS 切场景”。只给提词屏看画面就不用管。'}
          </p>
        )}
      </div>

      <div className="mc-block">
        <Row label="播放窗口" desc={adjusting ? '拖最上面的蓝条移动，右键选大小，调好点“锁定”。' : '“透明”和“隐藏窗口”平时鼠标点不到，要挪动先点“调整”。'}>
          <button onClick={() => void api.openPlayer()}>打开播放窗口</button>
          <button className={adjusting ? 'primary' : ''} onClick={() => void api.adjustPlayer(!adjusting)}>
            {adjusting ? '锁定播放窗口' : '调整播放窗口'}
          </button>
        </Row>
      </div>
      <Fold title="播放窗口没在播时的样子" summary={LOOKS.find((l) => l.value === draft.idleLook)?.label}>
        <Choice name="idleLook" value={draft.idleLook} options={LOOKS} onChange={(idleLook) => onPatch({ idleLook })} />
        {status?.transparencyProblem && <p className="warn">这台电脑上“透明”很可能显示成黑的，请改用“绿幕”或“隐藏窗口”。</p>}
        <ul className="mc-tips">
          <li>“透明”和“隐藏窗口”要在直播伴侣里试过再用：看到黑块或停住的画面，就改用“绿幕”。</li>
          <li>“绿幕”要在直播伴侣里给这个来源加“抠图 / 色度键”。</li>
          <li>保存后马上换，不用重开软件。换成“透明”或从“透明”换走时，正在播的会停。</li>
          <li>调整播放窗口时，开始播放或过 3 分钟会自动锁定。</li>
        </ul>
      </Fold>
      <ObsFold api={api} value={draft.obs} status={status?.obs} onChange={(obs) => onPatch({ obs })} onScenes={props.onScenes} />
    </Section>
  )
}
