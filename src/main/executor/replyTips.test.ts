import { describe, expect, it } from 'vitest'
import { digestTips } from './replyTips'

const digest = (tips: string[], viewers: string[] = []) => digestTips(tips, '@小鹿爱吃糖 7号链接按皮鞋码拍', '7号链接按皮鞋码拍', viewers)

describe('平台提示整理成一句话（RD-0104）', () => {
  it.each(['评论失败', '内容包含敏感词，请修改', '操作太快了，请稍后再试', '您已被禁言', '审核不通过', '字数超出限制'])('不让发：%s', (tip) => {
    expect(digest([tip])).toEqual({ refused: true, accepted: false, text: `。平台提示：${tip}` })
  })

  it('收下了、在审核，和看不出意思的：照写，不当成不让发', () => {
    expect(digest(['发送成功'])).toEqual({ refused: false, accepted: true, text: '。平台提示：发送成功' })
    expect(digest(['请先绑定手机'])).toEqual({ refused: false, accepted: false, text: '。平台提示：请先绑定手机' })
    expect(digest([])).toEqual({ refused: false, accepted: false, text: '' })
  })

  it('说的是别的事、观众的动静：不算', () => {
    expect(digest(['讲解卡弹出失败', '优惠券已达上限', '小鹿爱吃糖 来了', '某某 关注了主播', '3 条新评论']).text).toBe('')
    expect(digest(['有 3 条新评论待审核', '您有 2 条新消息，评论审核中'])).toEqual({ refused: false, accepted: false, text: '' })
    expect(digest(['评论里不能带商品链接'])).toMatchObject({ refused: true })
  })

  it('不能肯定是说这条的：提到评论、发送的照算；别的只写出来，不据此下结论', () => {
    const late = (tips: string[], own: string[] = []) => digestTips(tips, '有货的', '有货的', [], own)
    expect(late(['发送太频繁，请稍后再试'])).toEqual({ refused: true, accepted: false, text: '。平台提示：发送太频繁，请稍后再试' })
    expect(late(['操作太频繁，请稍后再试', '讲解成功'])).toEqual({ refused: false, accepted: false, text: '。后来页面还弹过：操作太频繁，请稍后再试，不知道是不是说这条的' })
    expect(late(['操作太频繁'], ['操作太频繁'])).toEqual({ refused: true, accepted: false, text: '。平台提示：操作太频繁' })
  })

  it('引号里的整段换掉：可能是观众的评论、被截短的回复，里面自己还可能带引号；只有前一半引号的也换', () => {
    const tip = (t: string): string => digest([t]).text.replace('。平台提示：', '')
    expect(tip('评论“你家鞋是不是掉皮”已被屏蔽')).toBe('评论「…」已被屏蔽')
    expect(tip('评论"7号链接按…"发布失败')).toBe('评论「…」发布失败')
    expect(tip('评论「你家“真皮”鞋掉皮」含敏感词')).toBe('评论「…」含敏感词')
    expect(tip('评论‘这个“真皮”的吗’未通过')).toBe('评论「…」未通过')
    expect(tip('评论发送失败：“你家鞋是不是掉…')).toBe('评论发送失败：「…」')
    expect(tip('回复“@小明你家鞋掉皮吗”失败')).toBe('回复「…」失败')
  })

  it.each(['小明同学 刚刚下单', '小明同学已下单 1 件', '小明同学购买成功', '小明同学拍下 7 号链接', '恭喜小明同学中奖'])('带昵称的观众动静不收：%s', (tip) => {
    expect(digest([tip]).text).toBe('')
  })

  it('不让发的说法里正好提到下单、粉丝团的照收', () => {
    expect(digest(['未下单的用户不能评论'])).toMatchObject({ refused: true, text: '。平台提示：未下单的用户不能评论' })
    expect(digest(['还没加入粉丝团，暂时无法发言'])).toMatchObject({ refused: true })
  })

  it('昵称、发出去的原文、一长串数字都不带出来；引号换掉，太长截短', () => {
    const { text } = digest(['“7号链接按皮鞋码拍”含违规内容', '回复 @用户1234567890123 失败', '大橙子 的评论发送失败，编号 88888888', '失败'.repeat(40)], ['大橙子', '橙'])
    expect(text).not.toMatch(/小鹿|大橙子|皮鞋|1234567|8888|“|”/)
    expect(text).toContain('「这句话」含违规内容')
    expect(text).toContain('观众 的评论发送失败')
    expect(text.split('；').at(-1)).toHaveLength(41)
  })
})
