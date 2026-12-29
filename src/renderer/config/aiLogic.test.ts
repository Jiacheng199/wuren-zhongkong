import { describe, expect, it } from 'vitest'
import type { ModelApiStatus, ModelUseHealth } from '@shared/types'
import {
  BAILIAN_MODEL,
  BAILIAN_URL,
  MEDIA_INTENT_CONFIRM,
  asrKeyUsable,
  changeUrl,
  buildAiInput,
  formDirty,
  formFromStatus,
  formProblem,
  formUrl,
  healthNotes,
  isBailianHost,
  isBailianUrl,
  listNote,
  modelFor,
  modelOptions,
  needsSave,
  nextIntent,
  ownKeyKept,
  purposeReady,
  refreshForm,
  switchProvider,
  testNote,
  willHaveKey
} from './aiLogic'

const OTHER = 'https://llm.example.test/v1'
const INTL = 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1'
const none: ModelApiStatus = { url: '', model: '', hasKey: false, canStoreKey: true, source: 'none' }
const saved = (x: Partial<ModelApiStatus> = {}): ModelApiStatus => ({ url: OTHER, model: 'm1', hasKey: true, canStoreKey: true, source: 'saved', ...x })

describe('认服务商', () => {
  it('只有百炼的兼容地址才算百炼', () => {
    expect(isBailianUrl(BAILIAN_URL)).toBe(true)
    expect(isBailianUrl(`${BAILIAN_URL}/chat/completions`)).toBe(true)
    expect(isBailianUrl('http://dashscope.aliyuncs.com/compatible-mode/v1')).toBe(false)
    expect(isBailianUrl('https://dashscope.aliyuncs.com.evil.test/compatible-mode/v1')).toBe(false)
    expect(isBailianUrl('https://dashscope.aliyuncs.com:8443/compatible-mode/v1')).toBe(false)
    expect(isBailianUrl(OTHER)).toBe(false)
    expect(isBailianUrl('乱写')).toBe(false)
  })
  it('借用语音密钥：要是百炼，并且那把密钥填了', () => {
    expect(asrKeyUsable({ provider: 'bailian', otherUrl: '' }, none, true)).toBe(true)
    expect(asrKeyUsable({ provider: 'bailian', otherUrl: '' }, saved({ canUseAsrKey: true }), false)).toBe(true)
    expect(asrKeyUsable({ provider: 'bailian', otherUrl: '' }, none, false)).toBe(false)
    expect(asrKeyUsable({ provider: 'other', otherUrl: OTHER }, saved({ canUseAsrKey: true }), true)).toBe(false)
  })
  it('百炼国际站归到“其他”，也可以借用；改成别家地址就不再借用', () => {
    expect(isBailianHost(INTL)).toBe(true)
    expect(isBailianHost('https://dashscope-intl.aliyuncs.com.evil.test/v1')).toBe(false)
    expect(isBailianHost(INTL.replace('https', 'http'))).toBe(false)
    const s = saved({ url: INTL, useAsrKey: true, canUseAsrKey: true })
    const f = formFromStatus(s, true)
    expect(f).toMatchObject({ provider: 'other', keySource: 'asr' })
    expect(buildAiInput(f, s)).toEqual({ url: INTL, model: 'm1', intentModel: '', useAsrKey: true })
    expect(changeUrl(f, `${INTL}/chat/completions`, s).keySource).toBe('asr')
    const moved = changeUrl(f, OTHER, s)
    expect(moved.keySource).toBe('own')
    expect(formProblem(moved, s, true)).toMatch(/填上密钥/)
    expect(buildAiInput(moved, s)).toMatchObject({ useAsrKey: false, key: '' })
  })
})

describe('已保存的设置和表单', () => {
  it('没填过：先选百炼和推荐模型，不算改过，但要保存才生效', () => {
    const f = formFromStatus(none, true)
    expect(f).toMatchObject({ provider: 'bailian', keySource: 'asr', model: BAILIAN_MODEL, intentSame: true })
    expect(formDirty(f, none, true)).toBe(false)
    expect(needsSave(f, none, true)).toBe(true)
    expect(formFromStatus(none, false).keySource).toBe('own')
  })
  it('环境变量里的不填进表单', () => {
    const env = saved({ source: 'env' })
    expect(formFromStatus(env, false).provider).toBe('bailian')
    expect(needsSave(formFromStatus(env, false), env, false)).toBe(true)
  })
  it('旧设置打开后原样：地址写法不变、没有改动', () => {
    for (const s of [saved(), saved({ url: `${BAILIAN_URL}/chat/completions` }), saved({ url: BAILIAN_URL, useAsrKey: true, intentModel: 'm2' })]) {
      const f = formFromStatus(s, true)
      expect(needsSave(f, s, true)).toBe(false)
      expect(formProblem(f, s, true)).toBeNull()
      expect(buildAiInput(f, s)).toEqual({ url: s.url, model: s.model, intentModel: s.intentModel ?? '', useAsrKey: s.useAsrKey === true })
    }
  })
  it('改了任何一样都算没保存', () => {
    const s = saved()
    const f = formFromStatus(s, true)
    expect(formDirty({ ...f, model: 'm9' }, s, true)).toBe(true)
    expect(formDirty({ ...f, intentSame: false, intentModel: 'm2' }, s, true)).toBe(true)
    expect(formDirty({ ...f, keyMode: 'clear' }, s, true)).toBe(true)
    expect(formDirty({ ...f, keyMode: 'set', keyText: ' ' }, s, true)).toBe(false)
    expect(formDirty({ ...f, keyMode: 'set', keyText: 'fake' }, s, true)).toBe(true)
    expect(formDirty(switchProvider(f, 'bailian', s, true), s, true)).toBe(true)
  })
})

describe('重新读到状态', () => {
  it('没改过的跟着走；有没保存的修改就原样留着', () => {
    const before = { status: none, hasAsrKey: false }
    const after = { status: none, hasAsrKey: true }
    expect(refreshForm(formFromStatus(none, false), before, after).keySource).toBe('asr')
    const draft = { ...formFromStatus(none, false), keyMode: 'set' as const, keyText: 'fake' }
    expect(refreshForm(draft, before, after)).toBe(draft)
  })
  it('状态没变：表单还是同一份', () => {
    const f = formFromStatus(saved(), false)
    expect(refreshForm(f, { status: saved(), hasAsrKey: false }, { status: saved(), hasAsrKey: false })).toBe(f)
  })
})

describe('保存请求', () => {
  it('用语音服务的密钥：不带密钥', () => {
    const f = { ...formFromStatus(none, true), keyMode: 'set' as const, keyText: 'fake' }
    expect(buildAiInput(f, none)).toEqual({ url: BAILIAN_URL, model: BAILIAN_MODEL, intentModel: '', useAsrKey: true })
  })
  it('单独填：带新密钥；清除是空字符串', () => {
    const s = saved()
    const f = formFromStatus(s, false)
    expect(buildAiInput({ ...f, keyMode: 'set', keyText: ' fake ', intentSame: false, intentModel: ' m2 ' }, s)).toEqual({ url: OTHER, model: 'm1', key: 'fake', intentModel: 'm2', useAsrKey: false })
    expect(buildAiInput({ ...f, keyMode: 'clear' }, s).key).toBe('')
  })
})

describe('密钥不跟着换地址走', () => {
  it('换了服务器：旧密钥不算数，要重新填才能保存', () => {
    const s = saved()
    const f = { ...formFromStatus(s, false), otherUrl: 'https://another.example.test/v1' }
    expect(ownKeyKept(f, s)).toBe(false)
    expect(willHaveKey(f, s, false)).toBe(false)
    expect(formProblem(f, s, false)).toMatch(/密钥要重新填/)
    expect(formProblem({ ...f, keyMode: 'set', keyText: 'fake' }, s, false)).toBeNull()
    expect(formProblem({ ...f, keyMode: 'clear' }, s, false)).toBeNull()
  })
  it('没填新密钥就换了服务器：保存时把旧的一起清掉', () => {
    const s = saved({ hasKey: false })
    expect(buildAiInput({ ...formFromStatus(s, false), otherUrl: 'https://another.example.test/v1' }, s).key).toBe('')
    expect(buildAiInput(formFromStatus(s, false), s).key).toBeUndefined()
  })
  it('同一台服务器只改路径：不用重填', () => {
    const s = saved()
    expect(formProblem({ ...formFromStatus(s, false), otherUrl: `${OTHER}/chat/completions` }, s, false)).toBeNull()
  })
  it('从借用语音密钥改成别的服务商：一定要单独填', () => {
    const s = saved({ url: BAILIAN_URL, useAsrKey: true, canUseAsrKey: true })
    const f = { ...switchProvider(formFromStatus(s, true), 'other', s, true), otherUrl: OTHER }
    expect(f.keySource).toBe('own')
    expect(formProblem(f, s, true)).toMatch(/填上密钥/)
    expect(switchProvider(f, 'bailian', s, true).keySource).toBe('asr')
  })
})

describe('不能保存的原因', () => {
  it('缺地址、缺语音密钥不能存；模型名可以先空着', () => {
    const f = formFromStatus(none, true)
    expect(formProblem(f, none, true)).toBeNull()
    expect(formProblem({ ...f, model: ' ', intentSame: false }, none, true)).toBeNull()
    expect(formProblem(f, none, false)).toMatch(/这台电脑/)
    expect(formProblem(switchProvider(f, 'other', none, true), none, true)).toMatch(/接口地址/)
  })
  it('这台电脑存不了密钥：不拦着存地址和模型', () => {
    const s = saved({ canStoreKey: false, hasKey: false })
    expect(formProblem({ ...formFromStatus(s, false), otherUrl: 'https://another.example.test/v1' }, s, false)).toBeNull()
  })
})

describe('换服务商', () => {
  it('模型名和填了一半的密钥不带到别家；切回已保存的那家，用存过的', () => {
    const s = saved({ intentModel: 'm2' })
    const bailian = switchProvider({ ...formFromStatus(s, false), keyMode: 'set', keyText: 'fake' }, 'bailian', s, false)
    expect(bailian).toMatchObject({ model: BAILIAN_MODEL, intentSame: true, keyMode: 'keep', keyText: '', keySource: 'own' })
    expect(switchProvider(bailian, 'other', s, false)).toEqual(formFromStatus(s, false))
    expect(switchProvider(formFromStatus(none, true), 'other', none, true)).toMatchObject({ model: '', keySource: 'own' })
  })
  it('切到百炼时，语音密钥填过就直接借用', () => {
    expect(switchProvider(formFromStatus(saved(), true), 'bailian', saved(), true).keySource).toBe('asr')
  })
})

describe('每件事用哪个模型', () => {
  it('判断主播意思没选就用回复评论的', () => {
    expect(modelFor('intent', { model: 'a', intentModel: 'b' })).toBe('b')
    expect(modelFor('intent', { model: 'a', intentModel: 'b', intentSame: true })).toBe('a')
    expect(modelFor('intent', { model: 'a' })).toBe('a')
    expect(modelFor('reply', { model: ' ', intentModel: 'b' })).toBe('')
  })
  it('够不够用按用途分开看', () => {
    expect(purposeReady(saved({ model: '', intentModel: 'b' }), 'intent')).toBe(true)
    expect(purposeReady(saved({ model: '', intentModel: 'b' }), 'reply')).toBe(false)
    expect(purposeReady(saved({ hasKey: false }), 'intent')).toBe(false)
    expect(purposeReady(none, 'intent')).toBe(false)
  })
})

describe('最近答得怎么样', () => {
  const at = (h: number, m: number): number => new Date(2026, 11, 29, h, m).getTime()
  const use = (p: Partial<ModelUseHealth>): ModelUseHealth => ({ model: 'm', host: 'a.example.com', since: at(16, 0), ok: 0, failed: 0, failStreak: 0, oftenSlow: false, ...p })
  const slow = { at: at(16, 58), why: '没按时答，等了 1.5 秒还没答完（上限 1.5 秒）', fix: '多半是这个模型太慢，换个快的' }

  it('没用过：不说通也不说不通', () => {
    expect(healthNotes('intent', {}, false)).toEqual([{ kind: 'muted', text: '这次打开软件后还没用过它。点“试一下”，看通没通、要多久' }])
    // 只有评论回复用过，判断口令这一格照样算没用过
    expect(healthNotes('intent', { reply: use({ ok: 1, lastOk: { at: 1, ms: 1 } }) }, true)[0]!.kind).toBe('muted')
  })
  it('没答上来：几点、连着几次、为什么、怎么办；和评论回复同一个时说可以单独选', () => {
    const [note] = healthNotes('intent', { explain: use({ failed: 12, failStreak: 12, lastFail: slow }) }, true)
    expect(note).toEqual({ kind: 'error', text: '讲解口令：16:58 没答上来，已经连着 12 次。原因：没按时答，等了 1.5 秒还没答完（上限 1.5 秒）。多半是这个模型太慢，换个快的。现在和评论回复用的是同一个，可以取消勾选，在这里单独选一个快的' })
    expect(healthNotes('intent', { explain: use({ failed: 1, failStreak: 1, lastFail: slow }) }, false)[0]).toMatchObject({ kind: 'warn', text: expect.not.stringContaining('同一个') })
    // 不是慢的问题，换不换单独的模型都没用
    expect(healthNotes('intent', { media: use({ failed: 1, failStreak: 1, lastFail: { ...slow, why: '密钥不对' } }) }, true)[0]!.text).not.toContain('同一个')
  })
  it('答上来了：写用了多久；经常太慢的照说；两件事各写一行', () => {
    const lastOk = { at: at(16, 47), ms: 812 }
    expect(healthNotes('reply', { reply: use({ ok: 1, lastOk }) }, true)).toEqual([{ kind: 'ok', text: '16:47 答上来了，用了 0.8 秒' }])
    expect(healthNotes('intent', { explain: use({ ok: 1, lastOk }), media: use({ ok: 1, lastOk, oftenSlow: true }) }, false).map((n) => n.kind)).toEqual(['ok', 'warn'])
  })
  it('经常太慢、开着“深度思考”：说先关它，不说换模型', () => {
    const fix = '先关掉上面的“深度思考”，还慢再换个快的模型'
    const reply = use({ ok: 5, failed: 5, oftenSlow: true, lastOk: { at: at(16, 59), ms: 3000 }, lastFail: { ...slow, fix } })
    expect(healthNotes('reply', { reply }, false)).toEqual([{ kind: 'warn', text: `最近经常没按时答完，${fix}` }])
    expect(healthNotes('reply', { reply: { ...reply, lastFail: slow } }, false)[0]!.text).toBe('最近经常没按时答完，这个模型太慢，换个快的')
  })
  it('试一下通过以后、直播里还没再用到：如实说', () => {
    expect(healthNotes('intent', { explain: use({ failed: 3, lastFail: slow }) }, false)).toEqual([{ kind: 'muted', text: '讲解口令：16:58 没答上来过，之后还没再用到' }])
  })
  it('有一句被内容审核拦了：写清不是模型的问题，不标红', () => {
    const lastFail = { at: at(16, 58), why: '这句话被服务商的内容审核拦了（HTTP 400）', fix: '不用改设置' }
    expect(healthNotes('reply', { reply: use({ ok: 2, failed: 1, lastOk: { at: at(16, 50), ms: 800 }, lastFail }) }, false)).toEqual([{ kind: 'muted', text: '16:58 有一句没答：这句话被服务商的内容审核拦了（HTTP 400）。不用改设置' }])
  })
})

describe('试一下的结果', () => {
  it('通了：带毫秒数，话里已经有的不重复', () => {
    expect(testNote('reply', { ok: true, message: '通了', ms: 420.4 })).toEqual({ kind: 'ok', text: '通了（用了 420 毫秒）' })
    expect(testNote('intent', { ok: true, message: '通了，答对了，用时 420 毫秒', ms: 420 })).toEqual({ kind: 'ok', text: '通了，答对了，用时 420 毫秒' })
  })
  it('太慢单独提醒：主进程说的，或者超过等待时间的', () => {
    expect(testNote('intent', { ok: false, message: '太慢：超过 1.5 秒没答', ms: 1500 }).kind).toBe('warn')
    expect(testNote('reply', { ok: true, message: '通了', ms: 4200 })).toMatchObject({ kind: 'warn', text: expect.stringMatching(/太慢.*4200 毫秒.*不提回复/) })
    expect(testNote('reply', { ok: true, message: '通了', ms: 1600 }).kind).toBe('ok')
  })
  it('评论回复开着“深度思考”试一下，慢了、超时了：说先关它', () => {
    expect(testNote('reply', { ok: true, message: '通了', ms: 6000 }, true).text).toMatch(/太慢.*不提回复。先关掉上面的“深度思考”再试$/)
    expect(testNote('reply', { ok: false, message: '超时：10 秒没有回应', ms: 10_000 }, true)).toEqual({ kind: 'error', text: '超时：10 秒没有回应。先关掉上面的“深度思考”再试' })
    // 不慢、不是超时、没开的，不提
    expect(testNote('reply', { ok: true, message: '通了', ms: 1600 }, true).text).not.toContain('深度思考')
    expect(testNote('reply', { ok: false, message: '密钥不对', ms: 90 }, true).text).toBe('密钥不对')
    expect(testNote('reply', { ok: true, message: '通了', ms: 6000 }).text).toMatch(/建议换个更快的模型$/)
  })
  it('没通：照实说', () => {
    expect(testNote('reply', { ok: false, message: '密钥不对', ms: 90 })).toEqual({ kind: 'error', text: '密钥不对' })
  })
})

describe('读模型列表的结果', () => {
  it('读到了又带说明的不算出错；没读到说可以手填，不说两遍', () => {
    expect(listNote({ ok: true, models: ['a'], message: '模型太多，只列出前 1 个' })).toEqual({ kind: 'ok', text: '读到 1 个，点模型框右边的箭头选。模型太多，只列出前 1 个' })
    expect(listNote({ ok: false, models: [], message: '密钥不对' })).toEqual({ kind: 'warn', text: '密钥不对。可以直接手填' })
    expect(listNote({ ok: false, models: [], message: '密钥不对，可以手动填模型名。' }).text).toBe('密钥不对，可以手动填模型名')
    expect(listNote({ ok: true, models: [] }).text).toMatch(/没读到.*手填/)
  })
})

describe('模型下拉', () => {
  it('去重、百炼带推荐值、按打的字筛', () => {
    expect(modelOptions(['b', BAILIAN_MODEL, ' b ', ''], 'bailian', '')).toEqual([BAILIAN_MODEL, 'b'])
    expect(modelOptions([], 'other', '')).toEqual([])
    expect(modelOptions(['Abc-1', 'xyz'], 'other', 'ABC')).toEqual(['Abc-1'])
  })
})

describe('两个开关各管各的', () => {
  it('改一个，另一个不变', () => {
    expect(nextIntent({ enabled: false, media: true }, { enabled: true })).toEqual({ enabled: true, media: true })
    expect(nextIntent({ enabled: true }, { media: true })).toEqual({ enabled: true, media: true })
    expect(nextIntent(undefined, { media: true })).toEqual({ enabled: false, media: true })
  })
  it('关掉播素材后不留字段，开了又关不会显示成“有修改”', () => {
    expect(nextIntent({ enabled: true, media: true }, { media: false })).toEqual({ enabled: true })
  })
  it('确认框里讲清后果', () => {
    for (const re of [/5 句/, /1\.5 秒/, /付费/, /直接播/, /昵称/, /没开播不调用/]) expect(MEDIA_INTENT_CONFIRM).toMatch(re)
  })
})

it('旧 DeepSeek 配置默认关闭思考，切换能保存并恢复', () => {
  const s = saved({ url: 'https://api.deepseek.com' })
  const f = formFromStatus(s, false)
  expect(f.thinking).toBe(false)
  f.thinking = true
  expect(formDirty(f, s, false)).toBe(true)
  expect(buildAiInput(f, s).thinking).toBe(true)
  const on = saved({ ...s, thinking: true })
  expect(formFromStatus(on, false).thinking).toBe(true)
  expect(buildAiInput({ ...f, thinking: false }, on).thinking).toBe(false)
})
