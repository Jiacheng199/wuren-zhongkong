import { useEffect, useState } from 'react'
import type { PrompterScreenState } from '@shared/prompterScreen'

/** 订阅 OBS 画面状态、下单提示、当前商品资料。旧版主程序没有这个接口时一直是 null，界面不显示这几块 */
export function usePrompterScreen(): PrompterScreenState | null {
  const [state, setState] = useState<PrompterScreenState | null>(null)
  useEffect(() => {
    const api = window.wzkPrompter
    if (!api) return
    let alive = true
    /** 订阅返回之前先到的推送比返回值新，不能被盖掉 */
    let early: Partial<PrompterScreenState> = {}
    const put = (part: Partial<PrompterScreenState>): void => {
      if (!alive) return
      early = { ...early, ...part }
      setState((s) => (s ? { ...s, ...part } : s))
    }
    const offs = [api.onOrders((orders) => put({ orders })), api.onProduct?.((product) => put({ product })), api.onObsStatus((obs) => put({ obs }))]
    void api
      .subscribe()
      .then((s) => {
        if (alive) setState({ ...s, ...early })
      })
      .catch(() => undefined)
    return () => {
      alive = false
      for (const off of offs) off?.()
    }
  }, [])
  return state
}
