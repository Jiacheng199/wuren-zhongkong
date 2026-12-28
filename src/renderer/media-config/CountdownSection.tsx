/** 提词屏倒计时：素材播放中，主播在提词屏上看得到还剩多久 */
import { COUNTDOWN_CHOICES, COUNTDOWN_SEC, DEFAULT_COUNTDOWN, type CountdownSettings } from '../../main/media/countdown'
import type { MediaCueSettings } from '../../main/media/types'
import { Row, Section, Toggle } from '../config/fields'

/** 可选的秒数；存着的值不在里面（手改过配置）也列出来 */
export function countdownOptions(value?: number): number[] {
  return [...new Set([...COUNTDOWN_CHOICES, ...(value ? [value] : [])])].sort((a, b) => a - b)
}

export function CountdownSection(props: { draft: MediaCueSettings; onPatch(p: Partial<MediaCueSettings>): void }) {
  const cd = props.draft.countdown ?? DEFAULT_COUNTDOWN
  const lastSec = cd.lastSec ?? COUNTDOWN_SEC
  const set = (p: Partial<CountdownSettings>): void => props.onPatch({ countdown: { ...cd, ...p } })
  return (
    <Section title="提词屏倒计时" hint="素材播放时，主播在提词屏上看得到还剩多久。读不到时长的只显示“正在播”，不显示时间。">
      <Toggle label="视频素材" desc="短视频和 OBS 切场景：从头到尾显示还剩多久，最后几秒放大数数。" checked={cd.video} onChange={(video) => set({ video })} />
      <Toggle label="声音素材" desc="音频文件和文字合成的声音。一般很短，默认不显示。" checked={cd.audio} onChange={(audio) => set({ audio })} />
      <Row label="最后几秒放大数数" desc="某条素材想不一样，点开那条单独设。">
        <select aria-label="最后几秒放大数数" value={lastSec} onChange={(e) => set({ lastSec: Number(e.target.value) })}>
          {countdownOptions(lastSec).map((n) => (
            <option key={n} value={n}>
              最后 {n} 秒
            </option>
          ))}
        </select>
      </Row>
    </Section>
  )
}
