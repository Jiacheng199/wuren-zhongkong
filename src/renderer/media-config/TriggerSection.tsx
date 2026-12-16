/** 触发和停止：语音触发开关、停止口令、什么时候播，不常改的收起来 */
import { triggerProblem } from '../../main/media/match'
import { CUE_LIMITS, type MediaCueSettings } from '../../main/media/types'
import { Choice, Fold, Row, Section, Toggle, WordList } from '../config/fields'
import { LimitedNumber } from './LimitedNumber'

export function TriggerSection(props: { draft: MediaCueSettings; onPatch(p: Partial<MediaCueSettings>): void }) {
  const { draft, onPatch } = props
  const echoSec = draft.echoGuardMs / 1000
  return (
    <Section title="触发和停止">
      <Toggle label="语音触发" desc="主播说到触发词就自动播；关掉后只能手动点“播放”。" checked={draft.voiceTrigger} onChange={(voiceTrigger) => onPatch({ voiceTrigger })} />
      <div className="mc-block">
        <b>停止播放口令</b>
        <p className="hint">正在播时主播说到其中一个就停，一键接管中也有效。</p>
        <WordList words={draft.stopWords} placeholder="输入后按回车添加" onChange={(words) => onPatch({ stopWords: words.slice(0, CUE_LIMITS.maxStopWords) })} />
        {draft.stopWords.length === 0 && <p className="warn">没有停止口令，只能点“停止播放”或一键接管来停。</p>}
        {draft.stopWords.map((w) => {
          const p = triggerProblem(w)
          return p ? (
            <p key={w} className="error">
              “{w}”：{p.replace('触发词', '口令')}
            </p>
          ) : null
        })}
      </div>
      <div className="mc-block" role="group" aria-label="什么时候播">
        <b>什么时候播</b>
        <Choice
          name="mc-when"
          value={draft.stableInterims > 0 ? 'early' : 'final'}
          options={[
            { value: 'early', label: '说到就播', desc: '更快，听到触发词马上播。' },
            { value: 'final', label: '说完这句再播', desc: '更稳，等主播停顿一下再播。' }
          ]}
          onChange={(v) => onPatch({ stableInterims: v === 'early' ? CUE_LIMITS.defaultStableInterims : 0 })}
        />
      </div>
      <Fold title="间隔和时长" summary={`播完 ${echoSec} 秒内不触发，循环最长 ${draft.maxLoopMinutes} 分钟`}>
        <Row label="播完后多久不触发" desc="免得麦克风收到素材的声音又触发一次。播放当中也不触发。">
          <LimitedNumber title="播完后几秒内不触发" value={echoSec} min={0} max={CUE_LIMITS.maxEchoGuardMs / 1000} onCommit={(v) => onPatch({ echoGuardMs: Math.round(v * 1000) })} />
          秒
        </Row>
        <Row label="循环最长" desc={`循环播放到这么久还没停，就自动停下并提醒（${CUE_LIMITS.minLoopMinutes}–${CUE_LIMITS.maxLoopMinutes} 分钟）。`}>
          <LimitedNumber title="循环最长几分钟" value={draft.maxLoopMinutes} min={CUE_LIMITS.minLoopMinutes} max={CUE_LIMITS.maxLoopMinutes} onCommit={(v) => onPatch({ maxLoopMinutes: Math.round(v) })} />
          分钟
        </Row>
      </Fold>
    </Section>
  )
}
