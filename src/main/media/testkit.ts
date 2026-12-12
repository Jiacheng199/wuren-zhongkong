/** 单元测试用的假时钟、假播放窗口、示例素材 */
import type { PlayerPort, Timers } from './controller'
import { defaultMediaSettings, type MediaCue, type MediaCueSettings, type PlayCommand } from './types'

export interface FakeTimers extends Timers {
  advance(ms: number): void
}

export function fakeTimers(start = 1_000_000): FakeTimers {
  let now = start
  let seq = 0
  const tasks = new Map<number, { at: number; fn: () => void }>()
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const id = ++seq
      tasks.set(id, { at: now + ms, fn })
      return id
    },
    clearTimeout(h) {
      tasks.delete(h as number)
    },
    advance(ms) {
      const end = now + ms
      for (;;) {
        const next = [...tasks.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
        if (!next) break
        tasks.delete(next[0])
        now = next[1].at
        next[1].fn()
      }
      now = end
    }
  }
}

export interface FakePlayer extends PlayerPort {
  plays: PlayCommand[]
  stops: Array<string | undefined>
  open: boolean
  failNext?: Error
}

export function fakePlayer(): FakePlayer {
  const p: FakePlayer = {
    plays: [],
    stops: [],
    open: true,
    play(cmd) {
      if (p.failNext) {
        const e = p.failNext
        p.failNext = undefined
        throw e
      }
      p.plays.push(cmd)
    },
    stop(id) {
      p.stops.push(id)
    },
    isOpen: () => p.open
  }
  return p
}

export function cue(partial: Partial<MediaCue> & { id: string }): MediaCue {
  return {
    name: partial.id,
    enabled: true,
    triggers: [],
    source: { type: 'audio', file: `audio-${partial.id}.mp3`, originalName: `${partial.id}.mp3` },
    cooldownSec: 20,
    volume: 100,
    ...partial
  }
}

export function settingsWith(cues: MediaCue[], patch: Partial<MediaCueSettings> = {}): MediaCueSettings {
  return { ...defaultMediaSettings(), cues, ...patch }
}
