/**
 * 联调测试的排序和分组：慢的文件先跑，分到几台机器上时按用时分匀。
 * 用时是 2026-12-17 在 GitHub 的 Windows 机器上量的，只用来排队，不准也不影响结果；新加的文件按 20 秒算。
 */
import { basename } from 'node:path'
import { BaseSequencer, type TestSpecification } from 'vitest/node'

const SECONDS: Record<string, number> = {
  '01-startup-hint': 16, '02-confirm-explain': 39, '03-takeover': 35, '04-timeline': 97, '05-page-faults': 43, '06-resources': 42,
  '07-restart': 10, '08-selfcheck': 3, '09-comments': 11, '10-model-api': 4, '11-app-settings': 2, '12-voice-direct': 36,
  '13-comment-auto': 55, '14-transcript': 27, '15-page-window': 20, '16-level-auto': 54, '17-recap': 16, '18-feedback': 8,
  '19-product-media': 10, '20-product-obs': 5, '21-model-usage': 3, '22-panels': 14
}
const secondsOf = (path: string): number => SECONDS[basename(path).replace('.test.ts', '')] ?? 20

/** 慢的在前；一样慢的按文件名，保证每台机器排出来的顺序相同 */
export function longestFirst<T extends { moduleId: string }>(files: readonly T[]): T[] {
  return [...files].sort((a, b) => secondsOf(b.moduleId) - secondsOf(a.moduleId) || basename(a.moduleId).localeCompare(basename(b.moduleId), 'en'))
}

/** 分成 count 组，取第 index 组（从 1 数）：从慢到快，每个放进当时总用时最少的那组。每个文件正好在一组里 */
export function pickShard<T extends { moduleId: string }>(files: readonly T[], index: number, count: number): T[] {
  const groups = Array.from({ length: count }, () => ({ total: 0, files: [] as T[] }))
  for (const file of longestFirst(files)) {
    const least = groups.reduce((a, b) => (b.total < a.total ? b : a))
    least.files.push(file)
    least.total += secondsOf(file.moduleId)
  }
  return groups[index - 1]?.files ?? []
}

export class LongestFirst extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    return longestFirst(files)
  }
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const shard = this.ctx.config.shard
    return shard ? pickShard(files, shard.index, shard.count) : files
  }
}
