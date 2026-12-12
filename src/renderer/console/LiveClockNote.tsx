/** 已开播时长旁边的说明和“校正”入口：来源 seen 提醒可能偏晚，manual 显示已校正，page 不显示 */
import { useEffect, useRef, useState } from 'react'
import { elapsedMinutes, submitCorrection, type LiveClockView } from './liveClock'

export function LiveClockNote({
  view,
  liveStartedAt,
  now,
  onCorrect
}: {
  view: LiveClockView
  liveStartedAt: number | undefined
  now: number
  onCorrect: (minutes: number) => void
}) {
  const [editing, setEditing] = useState(false)
  // 下播了就收起输入框
  useEffect(() => {
    if (!view.canCorrect) setEditing(false)
  }, [view.canCorrect])

  if (!view.note && !view.canCorrect) return null
  return (
    <div className="liveclock">
      <div className="liveclock-row">
        {view.note && <span className={`liveclock-note liveclock-${view.noteKind ?? 'done'}`}>{view.note}</span>}
        {view.canCorrect && !editing && (
          <button className="btn btn-small liveclock-btn" onClick={() => setEditing(true)}>
            校正
          </button>
        )}
      </div>
      {editing && liveStartedAt !== undefined && (
        <CorrectionBox
          defaultMinutes={elapsedMinutes(liveStartedAt, now)}
          onSubmit={(m) => {
            onCorrect(m)
            setEditing(false)
          }}
          onCancel={() => setEditing(false)}
        />
      )}
    </div>
  )
}

function CorrectionBox({ defaultMinutes, onSubmit, onCancel }: { defaultMinutes: number; onSubmit: (minutes: number) => void; onCancel: () => void }) {
  // 默认值只在打开时取一次，不跟着时钟变，免得运营正在改的时候被覆盖
  const [value, setValue] = useState(() => String(defaultMinutes))
  const [error, setError] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [])

  const submit = (): void => setError(submitCorrection(value, onSubmit))

  return (
    <div className="liveclock-box" role="dialog" aria-label="校正开播时间">
      <label className="liveclock-label" htmlFor="wzk-live-minutes">
        现在已经播了多少分钟
      </label>
      <div className="liveclock-inputs">
        <input
          id="wzk-live-minutes"
          ref={inputRef}
          className={`liveclock-input${error ? ' has-error' : ''}`}
          type="text"
          inputMode="numeric"
          maxLength={4}
          value={value}
          onChange={(e) => {
            setValue(e.target.value)
            setError(null)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              submit()
            } else if (e.key === 'Escape') {
              e.preventDefault()
              onCancel()
            }
          }}
        />
        <span className="liveclock-unit">分钟</span>
        <button className="btn btn-small btn-primary" onClick={submit}>
          确定
        </button>
        <button className="btn btn-small" onClick={onCancel}>
          取消
        </button>
      </div>
      {error ? <div className="liveclock-error">{error}</div> : <div className="liveclock-hint">填 0–1440 的整数，回车确定，Esc 取消</div>}
    </div>
  )
}
