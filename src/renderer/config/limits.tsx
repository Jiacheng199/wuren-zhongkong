/** 各项限制的一行：名字、一句话、输入框、能填的范围。讲解、评论回复、直播脚本三页共用 */
import type { SessionConfig } from '@shared/types'
import { LIMIT_RULES } from '../../main/config/sanitize'
import { NumberInput, Row } from './fields'

type Limits = SessionConfig['limits']
type LimitKey = keyof Limits

/** show / store：配置里存的数和界面上填的数换算（毫秒 → 秒、比例 → 百分之几） */
interface View {
  label: string
  desc?: string
  unit: string
  show?: (stored: number) => number
  store?: (shown: number) => number
}

const VIEW: Record<LimitKey, View> = {
  autoCountdownSec: { label: '倒数几秒', desc: '填 0 就是不倒数，直接做。', unit: '秒' },
  explainDedupeSec: { label: '同一个商品多久内不重复讲', desc: '这段时间里再听到同一个号，不会再讲一次。页面已经换到别的商品、主播又说回来的照样换。', unit: '秒' },
  confirmExpireSec: { label: '确认卡片多久没人点就作废', desc: '讲解、评论回复这些要确认的卡片都按这个数。', unit: '秒' },
  manualPrioritySec: { label: '你自己点过以后，多久内软件不抢', desc: '讲解、评论回复这些自动做的事都按这个数。', unit: '秒' },
  minClickIntervalMs: {
    label: '软件两次点击至少隔多久',
    desc: '软件在百应页面上的每次点击都按这个数。',
    unit: '秒',
    show: (ms) => ms / 1000,
    store: (sec) => Math.round(sec * 1000)
  },
  priceChangeConfirmRatio: {
    label: '改价超过多少一定要你确认',
    desc: '选了自动也一样，超过就等你点确认。',
    unit: '%',
    show: (ratio) => Math.round(ratio * 1000) / 10,
    store: (percent) => percent / 100
  },
  grantMinIntervalMin: { label: '同一个福袋或券多久内不重复发', unit: '分钟' },
  grantMaxPerSession: { label: '一场最多发几次福袋和券', desc: '发满以后只提醒，由你决定。', unit: '次' }
}

const shown = (key: LimitKey, stored: number): number => VIEW[key].show?.(stored) ?? stored

/** “60 秒”，折叠标题里用 */
export const limitText = (limits: Limits, key: LimitKey): string => {
  const { unit } = VIEW[key]
  return `${shown(key, limits[key])}${unit === '%' ? '' : ' '}${unit}`
}

export function LimitRow(props: { limitKey: LimitKey; limits: Limits; onChange: (l: Limits) => void; desc?: string }) {
  const { limitKey: key, limits } = props
  const rule = LIMIT_RULES[key]
  const view = VIEW[key]
  const v = limits[key]
  const out = v < rule.min || v > rule.max || (rule.integer && !Number.isInteger(v))
  return (
    <Row
      label={view.label}
      desc={
        <>
          {props.desc ?? view.desc}
          {out && <span className="warn"> 超出能填的范围，保存时会自动改到范围内。</span>}
        </>
      }
    >
      <NumberInput
        ariaLabel={view.label}
        value={shown(key, v)}
        width={72}
        invalid={out}
        onCommit={(n) => n !== undefined && props.onChange({ ...limits, [key]: view.store?.(n) ?? n })}
      />
      <span className="unit">{view.unit}</span>
      <span className="range">
        {shown(key, rule.min)}–{shown(key, rule.max)}
      </span>
    </Row>
  )
}
