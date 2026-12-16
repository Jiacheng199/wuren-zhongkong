import { useState } from 'react'
import { NumberInput } from '../config/fields'

/** 有范围的数字：超出范围的夹到边上，清空了就恢复原来的值 */
export function LimitedNumber(props: { value: number; min: number; max: number; title: string; width?: number; onCommit(v: number): void }) {
  const [reset, setReset] = useState(0)
  return (
    <NumberInput
      key={reset}
      title={props.title}
      width={props.width ?? 72}
      value={props.value}
      onCommit={(v) => {
        const next = v === undefined ? props.value : Math.min(props.max, Math.max(props.min, v))
        if (next !== props.value) props.onCommit(next)
        // 输入框里的字和实际的值对不上时，重建一次让它显示实际的值
        if (next !== v) setReset((n) => n + 1)
      }}
    />
  )
}
