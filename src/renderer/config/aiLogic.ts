/** “AI 模型”一页的逻辑：表单和保存请求互转、能不能试、试完怎么说、两个开关怎么合并。不碰界面 */
import { isDeepSeek } from '@shared/deepseek'
import type { ModelApiInput, ModelApiStatus, ModelApiTestResult, ModelHealth, ModelListResult, ModelPurpose, ModelUse, SessionConfig } from '@shared/types'
import { buildModelApiInput, type KeyMode } from './logic'

export type Provider = 'bailian' | 'other'
export type KeySource = 'asr' | 'own'
type IntentSetting = NonNullable<SessionConfig['voiceIntentModel']>

export const BAILIAN_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
/** 百炼的推荐值，没填过模型时先替用户填上 */
export const BAILIAN_MODEL = 'qwen-flash'
/** 超过这个时间没答，软件就不等了：判断主播意思 1.5 秒（voice/intentJudge.ts），评论回复 4 秒（comments/model.ts） */
export const SLOW_MS: Record<ModelPurpose, number> = { intent: 1500, reply: 4000 }

export interface AiForm {
  provider: Provider
  /** 选“其他”时填的地址；选百炼时留着，切回来不用重填 */
  otherUrl: string
  keySource: KeySource
  keyMode: KeyMode
  keyText: string
  model: string
  /** 判断主播意思和回复评论用同一个模型 */
  thinking?: boolean
  intentSame: boolean
  intentModel: string
}

function parseUrl(raw: string): URL | undefined {
  try {
    return new URL(raw.trim())
  } catch {
    return undefined
  }
}

/** 能不能把语音服务的密钥发到这个地址：只认百炼（含国际站）的主机名，和主进程 config/modelApi.ts 的判断一致 */
export function isBailianHost(raw: string): boolean {
  const u = parseUrl(raw)
  return !!u && u.protocol === 'https:' && ['dashscope.aliyuncs.com', 'dashscope-intl.aliyuncs.com'].includes(u.hostname)
}

/** 是不是百炼的 OpenAI 兼容地址（填到 /v1 或填完整都算） */
export function isBailianUrl(raw: string): boolean {
  const u = parseUrl(raw)
  return !!u && u.protocol === 'https:' && u.host === 'dashscope.aliyuncs.com' && /^\/compatible-mode\/v1(\/chat\/completions)?\/?$/.test(u.pathname)
}

const savedOf = (status: ModelApiStatus | null): ModelApiStatus | null => (status?.source === 'saved' ? status : null)

type Target = Pick<AiForm, 'provider' | 'otherUrl'>

/** 现在这个地址可不可以借用语音服务的密钥（不管那把密钥填没填） */
export function asrKeyAllowed(form: Target, status: ModelApiStatus | null): boolean {
  return isBailianHost(formUrl(form, status))
}

/** 语音服务的密钥能不能借来用：地址是百炼的，并且那把密钥已经填了 */
export function asrKeyUsable(form: Target, status: ModelApiStatus | null, hasAsrKey: boolean): boolean {
  return asrKeyAllowed(form, status) && (hasAsrKey || status?.canUseAsrKey === true)
}

/** 已保存的设置 → 表单。没填过的先选百炼和推荐模型；环境变量里的（开发用）不填进来 */
export function formFromStatus(status: ModelApiStatus | null, hasAsrKey: boolean): AiForm {
  const saved = savedOf(status)
  if (!saved) {
    return {
      provider: 'bailian',
      otherUrl: '',
      keySource: asrKeyUsable({ provider: 'bailian', otherUrl: '' }, status, hasAsrKey) ? 'asr' : 'own',
      keyMode: 'keep',
      keyText: '',
      model: BAILIAN_MODEL,
      intentSame: true,
      intentModel: ''
    }
  }
  const provider: Provider = isBailianUrl(saved.url) ? 'bailian' : 'other'
  return {
    provider,
    otherUrl: provider === 'other' ? saved.url : '',
    keySource: saved.useAsrKey === true ? 'asr' : 'own',
    keyMode: 'keep',
    keyText: '',
    model: saved.model,
    thinking: saved.thinking === true,
    intentSame: !saved.intentModel,
    intentModel: saved.intentModel ?? ''
  }
}

/** 表单现在指向的地址。已保存的就是百炼地址时原样留着，不改写法 */
export function formUrl(form: Target, status: ModelApiStatus | null): string {
  if (form.provider === 'other') return form.otherUrl.trim()
  const saved = savedOf(status)
  return saved && isBailianUrl(saved.url) ? saved.url : BAILIAN_URL
}

/** 换服务商。模型名各家不通用，不带过去：切回已保存的那家用存过的，切到百炼先填推荐值。填了一半的密钥也不带 */
export function switchProvider(form: AiForm, provider: Provider, status: ModelApiStatus | null, hasAsrKey: boolean): AiForm {
  if (form.provider === provider) return form
  const base = formFromStatus(status, hasAsrKey)
  if (base.provider === provider) return { ...base, otherUrl: form.otherUrl || base.otherUrl }
  return {
    provider,
    otherUrl: form.otherUrl,
    keySource: asrKeyUsable({ provider, otherUrl: form.otherUrl }, status, hasAsrKey) ? 'asr' : 'own',
    keyMode: 'keep',
    keyText: '',
    model: provider === 'bailian' ? BAILIAN_MODEL : '',
    intentSame: true,
    intentModel: ''
  }
}

/** 改接口地址。改成不是百炼的，就不能再借用语音服务的密钥 */
export function changeUrl(form: AiForm, otherUrl: string, status: ModelApiStatus | null): AiForm {
  const next: AiForm = { ...form, otherUrl }
  return next.keySource === 'asr' && !asrKeyAllowed(next, status) ? { ...next, keySource: 'own' } : next
}

/** 重新读到状态后表单怎么办：没改过的跟着新状态走，有没保存的修改就原样留着 */
export function refreshForm(form: AiForm, before: { status: ModelApiStatus; hasAsrKey: boolean }, after: { status: ModelApiStatus; hasAsrKey: boolean }): AiForm {
  const untouched = !formDirty(form, before.status, before.hasAsrKey)
  return untouched && formDirty(form, after.status, after.hasAsrKey) ? formFromStatus(after.status, after.hasAsrKey) : form
}

function sameServer(x: string, y: string): boolean {
  const a = parseUrl(x)
  const b = parseUrl(y)
  return !!a && !!b && a.origin === b.origin
}

/** 已保存的单独密钥还能不能接着用：换了服务器就不能，免得把密钥发到别处 */
export function ownKeyKept(form: AiForm, status: ModelApiStatus | null): boolean {
  const saved = savedOf(status)
  if (!saved?.hasKey || saved.useAsrKey) return false
  return sameServer(saved.url, formUrl(form, status))
}

/** 保存以后有没有密钥可用 */
export function willHaveKey(form: AiForm, status: ModelApiStatus | null, hasAsrKey: boolean): boolean {
  if (form.keySource === 'asr') return asrKeyUsable(form, status, hasAsrKey)
  if (form.keyMode === 'set' && form.keyText.trim()) return true
  return form.keyMode !== 'clear' && ownKeyKept(form, status)
}

/** 现在不能保存的原因；能保存返回 null。地址和模型名写得对不对由主进程再查一遍 */
export function formProblem(form: AiForm, status: ModelApiStatus | null, hasAsrKey: boolean): string | null {
  if (form.provider === 'other' && !form.otherUrl.trim()) return '还没填接口地址'
  if (form.keySource === 'asr' && !asrKeyUsable(form, status, hasAsrKey)) return '语音服务的密钥还没填，先到“这台电脑”页填，或者改成单独填一份'
  const saved = savedOf(status)
  // 原来有密钥、现在接不上的：一定要重新填，不能把旧的带到新地址去
  if (form.keySource === 'own' && saved?.hasKey && status?.canStoreKey !== false && form.keyMode !== 'clear' && !willHaveKey(form, status, hasAsrKey)) {
    return saved.useAsrKey ? '改成单独填一份，要先填上密钥' : '换了接口地址，密钥要重新填'
  }
  return null
}

/** 这件事会用哪个模型；空的是还没选。模型名可以先空着保存：要先存地址和密钥才读得到列表 */
export function modelFor(purpose: ModelPurpose, x: { model: string; intentModel?: string; intentSame?: boolean }): string {
  const own = purpose === 'intent' && !x.intentSame ? (x.intentModel ?? '').trim() : ''
  return own || x.model.trim()
}

/** 已保存的设置够不够这件事用：地址、密钥、模型都有 */
export function purposeReady(status: ModelApiStatus, purpose: ModelPurpose): boolean {
  return status.source !== 'none' && !!status.url && status.hasKey && !!modelFor(purpose, status)
}

/** 表单 → 保存请求 */
export function buildAiInput(form: AiForm, status: ModelApiStatus | null): ModelApiInput {
  const asr = form.keySource === 'asr'
  const saved = savedOf(status)
  const input = buildModelApiInput(formUrl(form, status), form.model, asr ? 'keep' : form.keyMode, form.keyText)
  // 换了服务器又没填新密钥：连同主进程里可能留着的旧密钥一起清掉，不带到新地址去
  if (!asr && input.key === undefined && saved && (saved.useAsrKey || !sameServer(saved.url, input.url))) input.key = ''
  return {
    ...input,
    ...(isDeepSeek(input.url) ? { thinking: form.thinking === true } : {}),
    intentModel: form.intentSame ? '' : form.intentModel.trim(),
    useAsrKey: asr
  }
}

/** 和已保存的比，有没有改过。从没保存过的，和一打开时的样子比 */
export function formDirty(form: AiForm, status: ModelApiStatus | null, hasAsrKey: boolean): boolean {
  const base = formFromStatus(status, hasAsrKey)
  const keyChanged = form.keySource === 'own' && (form.keyMode === 'clear' || (form.keyMode === 'set' && !!form.keyText.trim()))
  return (
    keyChanged ||
    (isDeepSeek(formUrl(form, status)) && !!form.thinking !== !!base.thinking) ||
    form.keySource !== base.keySource ||
    formUrl(form, status) !== formUrl(base, status) ||
    form.model.trim() !== base.model ||
    (form.intentSame ? '' : form.intentModel.trim()) !== (base.intentSame ? '' : base.intentModel)
  )
}

/** 要不要先保存：改过，或者从没在这里保存过 */
export function needsSave(form: AiForm, status: ModelApiStatus | null, hasAsrKey: boolean): boolean {
  return !savedOf(status) || formDirty(form, status, hasAsrKey)
}

export interface ResultNote {
  kind: 'ok' | 'warn' | 'error'
  text: string
}

/** “试一下”的结果：主进程给的那句话已经说了通不通、哪里不对，这里补上毫秒数和是不是太慢。thinking：试的时候开着“深度思考” */
export function testNote(purpose: ModelPurpose, r: ModelApiTestResult, thinking = false): ResultNote {
  const ms = r.ms === undefined ? undefined : Math.round(r.ms)
  const text = ms === undefined || !r.ok || r.message.includes('毫秒') ? r.message : `${r.message}（用了 ${ms} 毫秒）`
  if (/^太慢/.test(r.message)) return { kind: 'warn', text }
  const thinkFirst = '先关掉上面的“深度思考”再试'
  if (!r.ok) return { kind: 'error', text: thinking && /^超时/.test(text) ? `${text}。${thinkFirst}` : text }
  if (ms === undefined || ms <= SLOW_MS[purpose]) return { kind: 'ok', text }
  const after = purpose === 'intent' ? '直播时超过 1.5 秒就按原来的规则走' : '直播时超过 4 秒就不等了，这条评论不提回复'
  return { kind: 'warn', text: `能通，但太慢：用了 ${ms} 毫秒。${after}${thinking ? `。${thinkFirst}` : '，建议换个更快的模型'}` }
}

const USES: Record<ModelPurpose, [ModelUse, string][]> = { reply: [['reply', '']], intent: [['explain', '讲解口令：'], ['media', '播素材：']] }
const clock = (at: number): string => new Date(at).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })

/** 模型框旁边那几行：直播里最近答得怎么样。same：判断主播意思和评论回复用的是同一个 */
export function healthNotes(purpose: ModelPurpose, health: ModelHealth, same: boolean): { kind: ResultNote['kind'] | 'muted'; text: string }[] {
  const notes = USES[purpose].flatMap(([use, label]): ReturnType<typeof healthNotes> => {
    const h = health[use]
    if (!h) return []
    const own = same && purpose === 'intent' ? '。现在和评论回复用的是同一个，可以取消勾选，在这里单独选一个快的' : ''
    if (h.failStreak > 0 && h.lastFail) {
      const { at, why, fix } = h.lastFail
      const slow = /没按时答/.test(why)
      return [{ kind: h.failStreak >= 3 ? 'error' : 'warn', text: `${label}${clock(at)} 没答上来${h.failStreak > 1 ? `，已经连着 ${h.failStreak} 次` : ''}。原因：${why}。${fix}${slow ? own : ''}` }]
    }
    if (h.oftenSlow) return [{ kind: 'warn', text: `${label}最近经常没按时答完，${/深度思考/.test(h.lastFail?.fix ?? '') ? h.lastFail!.fix : '这个模型太慢，换个快的'}${own}` }]
    if (h.lastOk && h.lastOk.at >= (h.lastFail?.at ?? 0)) return [{ kind: 'ok', text: `${label}${clock(h.lastOk.at)} 答上来了，用了 ${(h.lastOk.ms / 1000).toFixed(1)} 秒` }]
    if (h.lastFail && /内容审核/.test(h.lastFail.why)) return [{ kind: 'muted', text: `${label}${clock(h.lastFail.at)} 有一句没答：${h.lastFail.why}。${h.lastFail.fix}` }]
    return h.lastFail ? [{ kind: 'muted', text: `${label}${clock(h.lastFail.at)} 没答上来过，之后还没再用到` }] : []
  })
  return notes.length ? notes : [{ kind: 'muted', text: '这次打开软件后还没用过它。点“试一下”，看通没通、要多久' }]
}

/** “读取可选模型”的结果。读到了也可能带一句说明（太多，只列了一部分），不当成出错 */
export function listNote(r: ModelListResult): ResultNote {
  const extra = r.message ? r.message.replace(/。$/, '') : ''
  if (r.ok && r.models.length) return { kind: 'ok', text: `读到 ${r.models.length} 个，点模型框右边的箭头选${extra ? `。${extra}` : ''}` }
  return { kind: 'warn', text: `${extra || '没读到可选的模型'}${/手填|手动/.test(extra) ? '' : '。可以直接手填'}` }
}

/** 模型框下拉里显示哪些：去重；打了字就只留名字里有这几个字的 */
export function modelOptions(models: string[], provider: Provider, typed: string): string[] {
  const all = [...new Set([...(provider === 'bailian' ? [BAILIAN_MODEL] : []), ...models.map((m) => m.trim()).filter(Boolean)])]
  const q = typed.trim().toLowerCase()
  return q ? all.filter((m) => m.toLowerCase().includes(q)) : all
}

// ---------- 让模型判断主播的真实意思 ----------

/** 改其中一个开关，另一个原样保留。media 关着就不写，和读出来的配置一致 */
export function nextIntent(prev: IntentSetting | undefined, change: Partial<Pick<IntentSetting, 'enabled' | 'media'>>): IntentSetting {
  const { media, ...rest } = { enabled: false, ...prev, ...change }
  return media === true ? { ...rest, media: true } : rest
}

/** 打开“播素材”前的二次确认（CLAUDE.md 第 28 条） */
export const MEDIA_INTENT_CONFIRM =
  '打开后，主播的话里说到素材的触发词时，软件先把这句话和前面几句（最多 5 句）的文字发给你在这一页选的模型，让它判断是不是真要播；判断不是，就不播。\n\n要知道的：\n1. 每次播素材会多等大约半秒，最多 1.5 秒；按调用次数向模型服务商付费，只有说到触发词才调用，没开播不调用。\n2. 发出去的只有主播说的话的文字、素材名称和触发词，不带音频、账号、店铺信息；主播口头念出的观众昵称会在这段文字里。\n3. 模型超时、出错或没填接口时，照原来的规则直接播。'
