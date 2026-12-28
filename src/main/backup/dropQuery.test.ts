import { expect, it } from 'vitest'
import { dropQuery } from './scrub'
it('网址参数去掉，别的不动', () => {
  const a = '(node:1) electron: Failed to load URL: https://compass.jinritemai.com/screen/live/talent?live_room_id=7450000000000000001&live_app_id=1128#product with error: ERR_EMPTY_RESPONSE\n(Use'
  const b = 'electron: Failed to load URL: https://compass.jinritemai.com/business_api/home/buyin_redirect/15101?params=%7B%22live_room_id%22%3A%227450000000000000001%22%7D with error: X'
  for (const t of [a, b]) { expect(dropQuery(t)).not.toMatch(/\d{15,}/); expect(dropQuery(t)).toContain('with error:') }
  expect(dropQuery('at f (file:///C:/app/out/main/index.js:12:3) 为什么? 见 https://x.cn/a')).toBe('at f (file:///C:/app/out/main/index.js:12:3) 为什么? 见 https://x.cn/a')
})
