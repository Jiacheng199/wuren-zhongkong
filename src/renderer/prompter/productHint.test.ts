import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import type { ProductHint } from '../../main/media/product/types'
import { DEMO_CONFIG, demoState } from './demo'
import { Prompter } from './Prompter'

it('货号提示在提词屏上及时替换、清除和过期，保留常规提醒', () => {
  const at = 1_700_000_000_000
  const state = demoState(at, at)
  const hint: ProductHint = { id: 1, at, until: at + 5000, reason: 'noMedia', text: '1 号链接没有相关素材' }
  const show = (now: number, productHint?: ProductHint) => renderToStaticMarkup(h(Prompter, { state, config: DEMO_CONFIG, comments: null, now, productHint }))
  expect(show(at, hint)).toContain(hint.text)
  expect(show(at, hint)).toContain(state.recent[0]!.summary)
  const next = show(at + 1000, { ...hint, id: 2, text: '2 号链接没有相关素材' })
  expect(next).not.toContain(hint.text)
  expect(next).toContain('2 号链接没有相关素材')
  expect(show(at + 1200)).not.toContain('pp-notice-product')
  expect(show(hint.until, hint)).not.toContain(hint.text)
})
