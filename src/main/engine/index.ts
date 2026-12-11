/**
 * 引擎的占位实现：只有“一键接管 / 恢复”和状态广播，够界面和骨架跑起来。
 * A 路会把它换成完整实现（档位、倒数、确认、去重、限频、人工优先、日志），接口见 @shared/engine。
 */
import type { ActionExecutor, Engine } from '@shared/engine'
import type { ActionKind, ActionRecord, ActionRequest, Alert, EngineState, SessionConfig, TakeoverSource } from '@shared/types'

let seq = 0
const nextId = (prefix: string): string => `${prefix}-${Date.now().toString(36)}-${(seq++).toString(36)}`

export function createEngine(now: () => number = Date.now): Engine {
  // 启动时一律是“已暂停”，必须由运营点“恢复”
  let state: EngineState = {
    mode: 'paused',
    pausedBy: 'startup',
    pausedAt: now(),
    levels: { F1: 'hint', F2: 'hint', F3: 'hint' },
    upcoming: [],
    pending: [],
    recent: [],
    alerts: [],
    mic: { ok: false, level: 0, speaking: false }
  }
  const listeners = new Set<(s: EngineState) => void>()
  const emit = (): void => listeners.forEach((l) => l(state))
  const set = (patch: Partial<EngineState>): void => {
    state = { ...state, ...patch }
    emit()
  }
  const pushRecent = (record: ActionRecord): void => set({ recent: [record, ...state.recent].slice(0, 20) })

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    submit(request: ActionRequest): ActionRecord {
      const at = now()
      const record: ActionRecord = {
        ...request,
        id: nextId('act'),
        createdAt: at,
        statusAt: at,
        status: state.mode === 'paused' ? 'blocked' : 'hinted',
        detail: state.mode === 'paused' ? '已暂停' : undefined
      }
      pushRecent(record)
      return record
    },
    confirm() {},
    cancel() {},
    setUpcoming(items) {
      const skipped = new Set(state.upcoming.filter((u) => u.skipped).map((u) => u.id))
      set({ upcoming: items.map((u) => (skipped.has(u.id) ? { ...u, skipped: true } : u)) })
    },
    skipUpcoming(id) {
      set({ upcoming: state.upcoming.map((u) => (u.id === id ? { ...u, skipped: true } : u)) })
    },
    takeover(source: TakeoverSource) {
      const at = now()
      const cancelled = state.pending.map((p) => ({ ...p, status: 'cancelled' as const, statusAt: at, detail: '一键接管' }))
      set({ mode: 'paused', pausedBy: source, pausedAt: at, pending: [], recent: [...cancelled, ...state.recent].slice(0, 20) })
    },
    resume() {
      set({ mode: 'running', pausedBy: undefined, pausedAt: undefined })
    },
    noteManualAction(_kind: ActionKind) {},
    reportPage(patch) {
      set(patch)
    },
    reportMic(mic) {
      set({ mic })
    },
    raiseAlert(alert) {
      const full: Alert = { ...alert, id: nextId('alert'), at: now() }
      set({ alerts: [full, ...state.alerts.filter((a) => a.code !== alert.code)] })
    },
    clearAlert(code) {
      set({ alerts: state.alerts.filter((a) => a.code !== code) })
    },
    setConfig(config: SessionConfig) {
      set({ levels: config.levels })
    },
    setExecutor(_executor: ActionExecutor) {}
  }
}
