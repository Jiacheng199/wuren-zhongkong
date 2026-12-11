import { useEffect, useState } from 'react'
import type { EngineState } from '@shared/types'

/** 订阅引擎状态。三个界面都用这一个钩子。 */
export function useEngineState(): EngineState | null {
  const [state, setState] = useState<EngineState | null>(null)
  useEffect(() => {
    void window.wzk.getState().then(setState)
    return window.wzk.onState(setState)
  }, [])
  return state
}
