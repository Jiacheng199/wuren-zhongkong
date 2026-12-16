import { describe, expect, it, vi } from 'vitest'
import type { Product, TimelineRule } from '@shared/types'
import { defaultConfig } from '../../main/config/sanitize'
import { adjustedOnSave, dirtySections, modelApiLine, pausedRuleCount, sameValue, sectionNames, PAGE_WINDOW_CONFIRM, PAGE_WINDOW_NOTE, pageWindowText, TRANSCRIPT_NOTE, hasTranscriptApi, transcriptFolderError, ALLOW_PAGE_ACTIONS_CONFIRM, INTENT_MODEL_CONFIRM, appSettingsNeedAttention, appSettingsSummary, buildAsrKeyInput, hasAppSettingsApi, pageActionsText, buildModelApiInput, hasModelApi, ipcErrorText, modelApiReady, KNOWLEDGE_PLACEHOLDER, unsavedOnClose, hasMediaApi, ANSWER_CATEGORIES, ANSWER_EXAMPLES, RULE_ACTIONS, applyTemplate, checkAnswer, newAnswer, AUTO_REPLY_CONFIRM, DIRECT_EXPLAIN_CONFIRM, autoLevelConfirm, directExplainHint, confirmToEnable, makeTemplate, moveProduct, nextCartIndex, parseOptionalNumber, parseTemplates, renumber, ruleProblem } from './logic'

const p = (id: string, cartIndex: number): Product => ({ id, cartIndex, title: id, aliases: [] })

describe('排品', () => {
  it('上移下移是和相邻商品互换序号', () => {
    const list = [p('a', 1), p('b', 3), p('c', 7)]
    expect(moveProduct(list, 'c', -1).map((x) => [x.id, x.cartIndex])).toEqual([
      ['a', 1],
      ['b', 7],
      ['c', 3]
    ])
    expect(moveProduct(list, 'a', -1)).toBe(list)
    expect(moveProduct(list, 'c', 1)).toBe(list)
  })
  it('重排成 1..N，保持顺序', () => {
    expect(renumber([p('c', 9), p('a', 2), p('b', 5)]).map((x) => [x.id, x.cartIndex])).toEqual([
      ['c', 3],
      ['a', 1],
      ['b', 2]
    ])
    expect(nextCartIndex([p('a', 4), p('b', 2)])).toBe(5)
    expect(nextCartIndex([])).toBe(1)
  })
})

describe('规则检查', () => {
  const config = { ...defaultConfig(), products: [{ ...p('a', 1), price: 100 }] }
  const rule = (action: TimelineRule['action']): TimelineRule => ({ id: 'r', name: 'r', enabled: true, trigger: { type: 'atMinute', minute: 1 }, action })
  it('说出配错的地方', () => {
    expect(ruleProblem(rule({ kind: 'grantLuckyBag' }), config)).toBe('没填要发的福袋名称')
    expect(ruleProblem(rule({ kind: 'grantLuckyBag', targetName: '福袋' }), config)).toBeUndefined()
    expect(ruleProblem(rule({ kind: 'flashStart', productId: 'a', toPrice: 50 }), config)).toContain('不会自动结束')
    expect(ruleProblem(rule({ kind: 'flashStart', productId: 'a', toPrice: 50, durationMinutes: 5 }), config)).toBeUndefined()
  })
})

describe('脚本模板', () => {
  const rules: TimelineRule[] = [
    { id: 'r1', name: '秒杀', enabled: true, trigger: { type: 'atMinute', minute: 10 }, action: { kind: 'flashStart', productId: 'old-shoe', durationMinutes: 5 } },
    { id: 'r2', name: '讲杯子提醒', enabled: true, trigger: { type: 'onProduct', productId: 'old-cup' }, action: { kind: 'prompterNotice', notice: '送杯套' } },
    { id: 'r3', name: '福袋', enabled: true, trigger: { type: 'everyMinutes', minutes: 15 }, action: { kind: 'grantLuckyBag', targetName: '福袋' } }
  ]
  it('存模板记下商品序号；下一场按序号对到新商品，换新的规则编号', () => {
    const tpl = makeTemplate('  周末专场 ', rules, [p('old-shoe', 1), p('old-cup', 3), p('other', 2)], 123)
    expect(tpl).toMatchObject({ name: '周末专场', savedAt: 123, productHints: { 'old-shoe': 1, 'old-cup': 3 } })

    const { rules: next, unresolved } = applyTemplate(tpl, [p('new-shoe', 1), p('new-x', 2)])
    expect(next[0]!.action.productId).toBe('new-shoe')
    expect(next[1]!.trigger).toEqual({ type: 'onProduct', productId: 'old-cup' })
    expect(unresolved).toEqual(['「讲杯子提醒」用到的商品 old-cup 本场没有'])
    expect(next.map((r) => r.id)).not.toContain('r1')
    // 不改到模板本身
    expect(tpl.rules[0]!.action.productId).toBe('old-shoe')
  })
  it('读模板容错', () => {
    expect(parseTemplates(null)).toEqual([])
    expect(parseTemplates('{坏的')).toEqual([])
    expect(parseTemplates(JSON.stringify([{ id: 't', name: 'x', rules: [] }, { name: '缺编号' }]))).toEqual([{ id: 't', name: 'x', rules: [], productHints: {} }])
  })
})

it('数字输入框', () => {
  expect(parseOptionalNumber(' ')).toBeUndefined()
  expect(parseOptionalNumber('12.5')).toBe(12.5)
  expect(parseOptionalNumber('abc')).toBeUndefined()
})

it('直播脚本的动作下拉里没有“续弹讲解卡”和“回复评论”', () => {
  expect(RULE_ACTIONS.map((a) => a.kind)).not.toContain('explainPop')
  expect(RULE_ACTIONS.map((a) => a.kind)).not.toContain('replyComment')
  expect(RULE_ACTIONS).toHaveLength(6)
})

describe('标准答案', () => {
  const products = [p('a', 1), p('b', 3)]
  const ans = (x: Partial<ReturnType<typeof newAnswer>>) => ({ ...newAnswer(), keywords: ['尺码'], answer: '看详情页尺码表', ...x })
  it('新加的一条：空回答、分类“其他”、编号各不相同', () => {
    const a = newAnswer()
    expect(a).toMatchObject({ answer: '', keywords: [], category: 'other' })
    expect(newAnswer().id).not.toBe(a.id)
  })
  it('正常的一条没有提示', () => {
    expect(checkAnswer(ans({ cartIndex: 3 }), products, 100)).toEqual({ errors: [], warnings: [] })
  })
  it('空的、超长的：保存时会被丢掉或截掉', () => {
    expect(checkAnswer(ans({ answer: '   ' }), products, 100).errors).toEqual(['回答是空的，保存时会丢掉这一条'])
    expect(checkAnswer(ans({ answer: '好'.repeat(101) }), products, 100).errors).toEqual(['回答 101 字，超过 100 字，保存时会截掉后面的部分'])
    // 表情算一个字
    expect(checkAnswer(ans({ answer: '😀'.repeat(100) }), products, 100).errors).toEqual([])
  })
  it('提醒：没填关键词、本场没有这个序号、像联系方式或站外链接（只提醒，不算错）', () => {
    expect(checkAnswer(ans({ keywords: [] }), products, 100).warnings).toEqual(['没填“观众会怎么问”，很难匹配到这条回答'])
    expect(checkAnswer(ans({ cartIndex: 9 }), products, 100).warnings).toEqual(['本场商品表里没有 9 号'])
    for (const text of ['加我微信详聊', '打 13812345678', '去 www.example.com 看', '私聊发你', '淘宝搜店名', 'VX 同号']) {
      const c = checkAnswer(ans({ answer: text }), products, 100)
      expect(c.errors).toEqual([])
      expect(c.warnings).toEqual(['回答里像是有联系方式或站外链接，平台可能判违规'])
    }
    expect(checkAnswer(ans({ answer: '下单后 48 小时内发货，3-5 天到' }), products, 100).warnings).toEqual([])
  })
  it('分类六种，示例 3–4 条且都标了“例如”', () => {
    expect(ANSWER_CATEGORIES.map((c) => c.label)).toEqual(['尺码', '发货', '价格', '优惠', '售后', '其他'])
    expect(ANSWER_EXAMPLES.length).toBeGreaterThanOrEqual(3)
    expect(ANSWER_EXAMPLES.length).toBeLessThanOrEqual(4)
    expect(ANSWER_EXAMPLES.every((e) => e.answer.startsWith('例如'))).toBe(true)
  })
})

it('没有 window.wzkMedia 时不渲染素材面板', () => {
  expect(hasMediaApi(undefined)).toBe(false)
  expect(hasMediaApi({})).toBe(false)
  expect(hasMediaApi({ wzkMedia: {} })).toBe(false)
  expect(hasMediaApi({ wzkMedia: { getSettings: () => Promise.resolve({}) } })).toBe(true)
  // 单元测试环境（node）的全局对象上没有
  expect(hasMediaApi()).toBe(false)
})

it('关窗口前的提醒：说清楚是哪几页没保存', () => {
  expect(unsavedOnClose(null)).toBeNull()
  expect(unsavedOnClose(sectionNames(['explain', 'media']))).toBe('“讲解”、“播素材”有没保存的修改（点右上角的“保存”），现在关掉会全部丢掉。')
})

it('知识库占位示例只是示例：以“例如”开头，没有联系方式', () => {
  expect(KNOWLEDGE_PLACEHOLDER.startsWith('例如')).toBe(true)
  expect(KNOWLEDGE_PLACEHOLDER).not.toMatch(/1[3-9]\d{9}|微信|http/)
})

describe('模型接口', () => {
  const st = (x: object) => ({ url: 'https://a.example.com/v1', model: 'm', hasKey: true, canStoreKey: true, source: 'saved' as const, ...x })
  it('没有 window.wzk.getModelApi 时不读写', () => {
    expect(hasModelApi(undefined)).toBe(false)
    expect(hasModelApi({ wzk: {} })).toBe(false)
    expect(hasModelApi({ wzk: { getModelApi: () => 0, setModelApi: () => 0 } })).toBe(true)
    expect(hasModelApi()).toBe(false)
  })
  it('配好了没有：要有地址、模型名和密钥', () => {
    expect(modelApiReady(null)).toBe(false)
    expect(modelApiReady(st({}))).toBe(true)
    expect(modelApiReady(st({ source: 'env' }))).toBe(true)
    expect(modelApiReady(st({ hasKey: false }))).toBe(false)
    expect(modelApiReady(st({ source: 'none', url: '', model: '' }))).toBe(false)
  })
  it('按用途看：判断主播意思单独填了模型就看那个，没单独填就看回复评论的', () => {
    expect(modelApiReady(st({}), 'intent')).toBe(true)
    expect(modelApiReady(st({ model: '', intentModel: 'x' }), 'intent')).toBe(true)
    expect(modelApiReady(st({ model: '', intentModel: 'x' }), 'reply')).toBe(false)
    expect(modelApiReady(st({ model: '', intentModel: '' }), 'intent')).toBe(false)
  })
  it('别的页上的一行状态：填好了说用的哪个，没填好说缺什么', () => {
    expect(modelApiLine(null)).toBeNull()
    expect(modelApiLine('unavailable')?.ready).toBe(false)
    expect(modelApiLine(st({}))).toEqual({ ready: true, text: '已经填好，用的是 m' })
    expect(modelApiLine(st({ intentModel: 'x' }), 'intent')).toEqual({ ready: true, text: '已经填好，用的是 x' })
    expect(modelApiLine(st({ intentModel: 'x' }), 'reply')?.text).toContain('用的是 m')
    expect(modelApiLine(st({ source: 'none', url: '', model: '', hasKey: false }))).toEqual({ ready: false, text: '还没填模型接口' })
    expect(modelApiLine(st({ hasKey: false }))).toEqual({ ready: false, text: '模型接口还没填密钥' })
    expect(modelApiLine(st({ model: '' }))).toEqual({ ready: false, text: '还没选用哪个模型' })
  })
  it('表单变成保存请求：不改、清除、新填', () => {
    expect(buildModelApiInput(' https://a/v1 ', ' m ', 'keep', '')).toEqual({ url: 'https://a/v1', model: 'm' })
    expect(buildModelApiInput('https://a/v1', 'm', 'clear', 'whatever')).toEqual({ url: 'https://a/v1', model: 'm', key: '' })
    expect(buildModelApiInput('https://a/v1', 'm', 'set', ' sk-1 ')).toEqual({ url: 'https://a/v1', model: 'm', key: 'sk-1' })
    // 点了“填写”但没填：当作不改，不会把已保存的密钥清掉
    expect(buildModelApiInput('https://a/v1', 'm', 'set', '  ')).toEqual({ url: 'https://a/v1', model: 'm' })
  })
  it('去掉 IPC 错误的前缀，只留给运营看的话', () => {
    expect(ipcErrorText(new Error("Error invoking remote method 'modelApi:set': Error: 没填模型名"))).toBe('没填模型名')
    expect(ipcErrorText('没填接口地址')).toBe('没填接口地址')
  })
})

describe('这台电脑的设置', () => {
  const st = (x: object = {}) => ({ allowPageActions: false, pageActionsActive: false, hasAsrKey: false, asrKeySource: 'none' as const, canStoreKey: true, needsRestart: false, ...x })
  it('没有 window.wzk.getAppSettings 时不显示', () => {
    expect(hasAppSettingsApi(undefined)).toBe(false)
    expect(hasAppSettingsApi({ wzk: { getAppSettings: () => 0 } })).toBe(false)
    expect(hasAppSettingsApi({ wzk: { getAppSettings: () => 0, setAppSettings: () => 0 } })).toBe(true)
    expect(hasAppSettingsApi()).toBe(false)
  })
  it('显示这次运行的实际状态，不是保存的开关', () => {
    expect(pageActionsText(st({ allowPageActions: true, pageActionsActive: false }))).toBe('现在：只读，点确认不会有动作')
    expect(pageActionsText(st({ pageActionsActive: true }))).toBe('现在：会在页面上操作')
  })
  it('摘要和要不要提醒', () => {
    expect(appSettingsSummary(st())).toBe('页面操作：只读（点确认不会有动作） · 语音服务密钥：没填')
    expect(appSettingsSummary(st({ pageActionsActive: true, asrKeySource: 'saved', needsRestart: true }))).toBe('页面操作：会在页面上操作 · 语音服务密钥：已填写 · 改过的设置重开软件后生效')
    expect(appSettingsSummary(st({ asrKeySource: 'env' }))).toContain('环境变量（开发用）')
    expect(appSettingsNeedAttention(st({ pageActionsActive: true, asrKeySource: 'saved' }))).toBe(false)
    expect(appSettingsNeedAttention(st({ pageActionsActive: true, asrKeySource: 'saved', needsRestart: true }))).toBe(true)
    expect(appSettingsNeedAttention(st({ pageActionsActive: true }))).toBe(true)
    expect(appSettingsNeedAttention(st({ asrKeySource: 'saved' }))).toBe(true)
  })
  it('语音密钥：不改、清除、新填；点了填写没填当作不改', () => {
    expect(buildAsrKeyInput('keep', 'x')).toBeNull()
    expect(buildAsrKeyInput('clear', 'x')).toEqual({ asrKey: '' })
    expect(buildAsrKeyInput('set', ' sk-1 ')).toEqual({ asrKey: 'sk-1' })
    expect(buildAsrKeyInput('set', '  ')).toBeNull()
  })
  it('二次确认的文字写清楚会真的点、能接管、只在自己账号上用', () => {
    for (const w of ['真的点击、输入、发送', '持续讲解', 'F12 一键接管', '只在你自己的账号上用']) expect(ALLOW_PAGE_ACTIONS_CONFIRM).toContain(w)
  })
})

describe('直接讲解和回复评论自动档', () => {
  it('打开要先确认、取消就不改；关掉不用确认', () => {
    const ask = vi.fn(() => false)
    expect(confirmToEnable(true, ask)).toBe(false)
    expect(ask).toHaveBeenCalledTimes(1)
    expect(confirmToEnable(true, () => true)).toBe(true)
    const never = vi.fn(() => false)
    expect(confirmToEnable(false, never)).toBe(true)
    expect(never).not.toHaveBeenCalled()
  })
  it('二次确认的文字写明后果', () => {
    expect(DIRECT_EXPLAIN_CONFIRM).toContain('语音听错时会切到别的商品，再说一遍正确的序号可以切回来')
    expect(INTENT_MODEL_CONFIRM).toContain('不带音频、账号、店铺信息')
    expect(INTENT_MODEL_CONFIRM).toContain('按原来的规则判断')
    expect(AUTO_REPLY_CONFIRM).toContain('倒数后自己发出去')
    expect(AUTO_REPLY_CONFIRM).toContain('发送间隔和单场上限仍然生效')
  })
  it('各功能档位选“自动”前的确认：写明倒数后自己执行；改价、福袋和券写明真实页面没验证过', () => {
    for (const f of ['F1', 'F2', 'F3'] as const) {
      expect(autoLevelConfirm(f)).toMatch(/倒数( 3 秒)?后自己/)
      expect(autoLevelConfirm(f)).toContain('一键接管后不执行')
    }
    expect(autoLevelConfirm('F2')).toContain('商品表为空时会核对页面商品。无法确定时仍然出卡片')
    expect(autoLevelConfirm('F2')).not.toContain('还没有验证过')
    expect(autoLevelConfirm('F1')).toContain('改价和秒杀在真实的百应页面上还没有验证过')
    expect(autoLevelConfirm('F3')).toContain('福袋和优惠券在真实的百应页面上还没有验证过')
  })
  it('商品表是空的时候提示', () => {
    expect(directExplainHint([])).toContain('认不准就出确认卡片')
    expect(directExplainHint([{ id: 'a', cartIndex: 1, title: '鞋', aliases: [] }])).toBeNull()
  })
})

describe('话术记录', () => {
  it('说明写清楚每场一个文件、保留 90 天、不录音', () => {
    expect(TRANSCRIPT_NOTE).toBe('直播时说的每句话记成文字，每场一个文件，保留 90 天，不录音。')
  })
  it('没有 window.wzk.openTranscriptFolder 时不显示按钮', () => {
    expect(hasTranscriptApi(undefined)).toBe(false)
    expect(hasTranscriptApi({ wzk: {} })).toBe(false)
    expect(hasTranscriptApi({ wzk: { openTranscriptFolder: () => 0 } })).toBe(true)
    expect(hasTranscriptApi()).toBe(false)
  })
  it('成功不显示；失败显示返回的原因，没有原因时给一句默认的', () => {
    expect(transcriptFolderError({ ok: true })).toBeNull()
    expect(transcriptFolderError({ ok: false, message: '文件夹还没建好：还没有开过播' })).toBe('文件夹还没建好：还没有开过播')
    expect(transcriptFolderError({ ok: false })).toBe('没能打开话术记录文件夹')
    expect(transcriptFolderError(undefined)).toBe('没能打开话术记录文件夹')
  })
})

describe('百应页面放进独立窗口（试验）', () => {
  const st = (x: object = {}) => ({ allowPageActions: true, pageActionsActive: true, hasAsrKey: true, asrKeySource: 'saved' as const, canStoreKey: true, needsRestart: false, ...x })
  it('摘要：这次启动是独立窗口才带上', () => {
    expect(appSettingsSummary(st({ pageWindow: true, pageWindowActive: true }))).toBe('页面操作：会在页面上操作 · 独立窗口 · 语音服务密钥：已填写')
    // 保存了但还没重开：不带“独立窗口”，提示重开后生效
    expect(appSettingsSummary(st({ pageWindow: true, pageWindowActive: false, needsRestart: true }))).toBe('页面操作：会在页面上操作 · 语音服务密钥：已填写 · 改过的设置重开软件后生效')
    expect(appSettingsSummary(st())).not.toContain('独立窗口')
  })
  it('这次启动页面在哪', () => {
    expect(pageWindowText(st({ pageWindowActive: true }))).toBe('现在：独立窗口')
    expect(pageWindowText(st({ pageWindow: true }))).toBe('现在：嵌在左边')
  })
  it('说明和二次确认', () => {
    for (const w of ['收到后台', '照常读页面、照常点', '查看百应页面', '自动暂停', '重开软件后生效']) expect(PAGE_WINDOW_NOTE).toContain(w)
    expect(PAGE_WINDOW_CONFIRM).toBe('这是试验功能。打开并重开后，软件会变成两个窗口。发现任何不对，回到这里关掉并重开，就恢复成原来的样子。')
    // 打开要确认，关闭不用（沿用 confirmToEnable）
    expect(confirmToEnable(true, () => false)).toBe(false)
    expect(confirmToEnable(false, () => false)).toBe(true)
  })
})

describe('有没有改动、在哪几页', () => {
  it('比较配置不看键的先后，值是 undefined 的键当作没有', () => {
    expect(sameValue({ a: 1, b: [1, { c: 2 }] }, { b: [1, { c: 2 }], a: 1 })).toBe(true)
    expect(sameValue({ a: 1, b: undefined }, { a: 1 })).toBe(true)
    expect(sameValue({ a: 1 }, { a: 1, b: false })).toBe(false)
    expect(sameValue([1, 2], [2, 1])).toBe(false)
    expect(sameValue([], {})).toBe(false)
    expect(sameValue(null, {})).toBe(false)
  })
  it('每一项设置改了，都算在它自己那一页', () => {
    const saved = { ...defaultConfig(), comments: { answers: [] } }
    const at = (patch: object, media = false): string[] => dirtySections({ ...saved, ...patch }, saved, media)
    expect(at({})).toEqual([])
    expect(at({ products: [p('a', 1)] })).toEqual(['products'])
    expect(at({ voice: { ...saved.voice, stopWords: ['停'] } })).toEqual(['explain'])
    expect(at({ levels: { ...saved.levels, F2: 'confirm' } })).toEqual(['explain'])
    expect(at({ voiceDirectExplain: { enabled: true } })).toEqual(['explain'])
    expect(at({ keepExplain: { enabled: true, intervalSec: 60 } })).toEqual(['explain'])
    expect(at({ commentReply: { ...saved.commentReply!, enabled: true } })).toEqual(['comments'])
    expect(at({ comments: { answers: [], knowledge: { text: 'x' } } })).toEqual(['comments'])
    expect(at({}, true)).toEqual(['media'])
    expect(at({ levels: { ...saved.levels, F1: 'confirm', F3: 'confirm' } })).toEqual(['script'])
    expect(at({ voiceIntentModel: { enabled: true } })).toEqual(['ai'])
    // 每一个限制都有归属，一个不漏；倒数秒数两页共用，两页都算
    for (const key of Object.keys(saved.limits) as (keyof typeof saved.limits)[]) {
      const pages = at({ limits: { ...saved.limits, [key]: saved.limits[key] + 1 } })
      expect(pages, key).toEqual(key === 'autoCountdownSec' ? ['explain', 'comments'] : /^grant|^price/.test(key) ? ['script'] : ['explain'])
    }
  })
  it('存完提不提“自动改好了”：超范围的提；只去掉空白、没填的项不提', () => {
    const base = defaultConfig()
    const answer = { id: 'x', answer: ' 好 ', keywords: [], category: 'other' as const }
    expect(adjustedOnSave({ ...base, comments: { answers: [answer], knowledge: { text: 'a\n' } } }, { ...base, comments: { answers: [{ id: 'x', answer: '好', category: 'other' }], knowledge: { text: 'a' } } })).toBe(false)
    expect(adjustedOnSave({ ...base, comments: { answers: [], knowledge: { text: ' ' } } }, { ...base, comments: { answers: [] } })).toBe(false)
    expect(adjustedOnSave({ ...base, limits: { ...base.limits, autoCountdownSec: 9 } }, base)).toBe(true)
    expect(adjustedOnSave({ ...base, comments: { answers: [{ ...answer, answer: ' ' }] } }, { ...base, comments: { answers: [] } })).toBe(true)
  })
  it('暂缓的动作在脚本里用了几条：只数启用的', () => {
    const r = (kind: TimelineRule['action']['kind'], enabled = true): TimelineRule => ({ id: kind, name: kind, enabled, trigger: { type: 'atMinute', minute: 1 }, action: { kind } })
    expect(pausedRuleCount([r('explain'), r('prompterNotice'), r('grantLuckyBag'), r('flashStart'), r('grantCoupon', false)])).toBe(2)
  })
})
