/** 上线前的拦截：检查没全部通过，绝不能当作通过 */
import { describe, expect, it } from 'vitest'
// @ts-expect-error 打包流程用的脚本，没有类型声明
import { judge } from '../build/wait-checks.mjs'

const job = (name: string, conclusion: string | null) => ({ name, status: conclusion === null ? 'in_progress' : 'completed', conclusion })
const all = (a: string | null, b: string | null, c: string | null, d: string | null = 'success') => [job('pack', null), job('检查 / 和 main 比对', 'skipped'), job('检查 / check', a), job('检查 / e2e (1)', b), job('检查 / e2e (2)', c), job('检查 / e2e (3)', d)]

describe('打包流程：等检查全部通过才上线', () => {
  it('四项都通过才放行', () => {
    expect(judge(all('success', 'success', 'success'))).toBe('pass')
  })
  it('还有没跑完的：接着等；有一项没过：不等别的，马上拦下', () => {
    expect(judge(all('success', 'success', null))).toBe('wait')
    expect(judge(all(null, 'failure', null))).toEqual({ failed: ['检查 / e2e (1)（failure）'] })
    for (const bad of ['cancelled', 'timed_out', 'startup_failure']) expect(judge(all('success', 'success', bad))).toHaveProperty('failed')
  })
  it('检查被跳过、少了一项、一项都没有：不算通过', () => {
    expect(judge(all('success', 'success', 'skipped'))).toBe('wait')
    expect(judge(all('success', 'success', 'success').slice(0, 5))).toBe('wait')
    expect(judge([job('pack', 'success')])).toBe('wait')
  })
})
