/** 联调测试分组：每个文件正好跑一次，两组用时差不多 */
import { readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { longestFirst, pickShard } from './e2e/sequencer'

const dir = resolve(__dirname, 'e2e')
const files = readdirSync(dir).filter((f) => f.endsWith('.test.ts')).map((f) => ({ moduleId: resolve(dir, f) }))

describe('联调测试分组', () => {
  it('分成 1～4 组，合起来每个文件正好一次，不管读到的顺序', () => {
    for (let count = 1; count <= 4; count++) {
      const all = Array.from({ length: count }, (_, i) => pickShard(i % 2 ? [...files].reverse() : files, i + 1, count)).flat()
      expect(all.map((f) => f.moduleId).sort()).toEqual(files.map((f) => f.moduleId).sort())
    }
  })

  it('没量过用时的新文件也会分进去；最慢的排最前', () => {
    const more = [...files, { moduleId: resolve(dir, '99-new.test.ts') }]
    expect([...pickShard(more, 1, 2), ...pickShard(more, 2, 2)]).toHaveLength(more.length)
    expect(longestFirst(more)[0]!.moduleId).toContain('04-timeline')
  })
})
