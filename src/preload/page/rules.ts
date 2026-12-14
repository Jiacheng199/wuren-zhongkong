/**
 * 页面元素规则的格式（PageRules.rules 里的 JSON）。
 *
 * 思路：不认样式名，只认“页面上写着什么字”和“谁挨着谁”。
 * - 列表（购物车、福袋、券）：先找每一行里都有的那个按钮（按文字），
 *   再从按钮往上找“只包含这一个按钮的最大一层”，那一层就是这一行。
 * - 区域（“直播商品”“福袋”“优惠券”“实时评论”）：先找标题文字，
 *   再从标题往上找“不包含别的标题的最大一层”，那一层就是这个区域。
 * - 行里的字段（序号、标题、价格、库存）：在这一行的文字里用正则取。
 * 平台改版换了样式名、换了层级，只要文字和相邻关系没变，规则就不用改。
 */
import type { PageRules } from '@shared/adapter'
import { compileRegex } from './text'

/** 文字匹配。比较前去掉全部空白；几个条件之间是“或”。 */
export interface TextMatch {
  equals?: string[]
  startsWith?: string[]
  contains?: string[]
  regex?: string
}

/** 用标题文字圈出一个区域 */
export interface RegionQuery {
  heading: TextMatch
  /** 可选：只在符合这个选择器的元素里找标题（只写标签、role 这类稳定的东西） */
  selector?: string
}

/**
 * 行内字段怎么取。取值来源三选一：
 * - selector：行内符合选择器的元素，读 attr（'value' 读输入框当前值）或它的文字；
 * - pick：行内第一段 / 最后一段 / 最长的一段文字；'match' 是第一个“自己直接包含的文字”符合 regex 的元素（必须写 regex）；
 * - 都不写：整行文字（各段用空格连起来）。
 * 然后用 regex 取第 1 个捕获组（没写 regex 就取整段）。
 */
export interface FieldRule {
  selector?: string
  /** 行内必须有且只有一个匹配元素，避免把嵌套列表的标识认成商品行。 */
  unique?: boolean
  attr?: string
  pick?: 'first' | 'last' | 'longest' | 'match'
  regex?: string
}

/** 行上的开关（“讲解中”“可发放”）。条件默认要全部满足；mode 为 any 时满足一个即可。 */
export interface FlagCondition {
  /** 行里那个按钮上的文字 */
  anchorText?: TextMatch
  /** 行里任意一段文字 */
  rowText?: TextMatch
  /** 行里那个按钮是否可点（没被禁用） */
  anchorEnabled?: boolean
  mode?: 'all' | 'any'
}

export interface ListRule {
  kind: 'list'
  /** 没找到时是否写进 PageSnapshot.missing */
  required?: boolean
  within?: RegionQuery
  /**
   * 行标记：每一行里都有、而且什么状态下都在的东西（一段固定的文字，或者一个选择器，至少写一个）。
   * 写了它，行就按它来切（从标记往上，只包含这一个标记的最大一层），anchor 变成“行里可能有、也可能没有的按钮”：
   * 没开播时行里没有“讲解”按钮，列表照样读得出来，只是点不了。不能和 repeat 一起用。
   * 只写选择器时，符合选择器的元素本身就是一行（套在另一个符合的元素里面的不算）。
   */
  row?: { text?: TextMatch; selector?: string }
  /** 每一行里的那个按钮。没写 row 时行就靠它来切，这时和 repeat 二选一 */
  anchor?: { text: TextMatch; selector?: string }
  /** 没有按钮的列表（评论）：取区域里“同类子元素最多”的那个容器，每个子元素算一行 */
  repeat?: boolean
  /** 列表确实为空时页面上会显示的文字（“暂无商品”）。有它才认“空”，否则 required 的列表一行都没有就算找不到 */
  emptyText?: TextMatch
  /** 字段名 → 取法；写成数组表示按顺序试，第一个取到的算数 */
  fields: Record<string, FieldRule | FieldRule[]>
  /** 缺了就丢掉这一行、并把 “规则名.字段名” 写进 missing 的字段 */
  requiredFields?: string[]
  flags?: Record<string, FlagCondition>
  /**
   * 行里除了锚点之外的其他按钮（比如购物车每一行的“改价”）。
   * required 为 true 时，有哪一行找不到它，就把 “规则名.按钮名” 写进 missing。
   */
  buttons?: Record<string, { text: TextMatch; required?: boolean }>
  /** 新的在最上面（评论流有的是倒序）。默认新的在最下面 */
  newestFirst?: boolean
}

/** 一个数值：先找标签文字，再在它附近（自己、往上最多 3 层）用正则取值 */
export interface ValueRule {
  kind: 'value'
  required?: boolean
  label: TextMatch
  regex: string
}

/** 页面级开关：页面上有没有这些字（“直播中”“扫码登录”） */
export interface FlagRule {
  kind: 'flag'
  required?: boolean
  text: TextMatch
  within?: RegionQuery
}

/** 单个元素（给 LocateTarget { type: 'rule' } 用） */
export interface ElementRule {
  kind: 'element'
  required?: boolean
  text: TextMatch
  selector?: string
  within?: RegionQuery
  /** 有多个符合时取第几个，默认 0 */
  nth?: number
}

/** 表单里的一个输入框：按旁边的标签文字找，或者按输入框自己的提示文字（placeholder / aria-label）找 */
export interface FormFieldRule {
  label?: TextMatch
  placeholder?: TextMatch
}

/**
 * 一个表单 / 弹窗（比如改价窗口）。用标题文字圈出范围；标题在页面上找得到，就算“窗口开着”。
 */
export interface FormRule {
  kind: 'form'
  required?: boolean
  within: RegionQuery
  /** 输入框。改价窗口约定用 price、stock */
  fields: Record<string, FormFieldRule>
  /** 按钮。改价窗口约定用 save、cancel */
  buttons: Record<string, { text: TextMatch }>
  /** 窗口里显示的“正在改哪个商品”，用来在填写前核对。约定用 index、title */
  info?: Record<string, FieldRule | FieldRule[]>
}

/**
 * 一个单独的输入框（评论回复框）。按输入框自己的提示文字（placeholder / aria-label）认。
 * 页面上符合的输入框不是正好一个，就当没找到——宁可不填，不能填错地方。
 */
export interface InputRule {
  kind: 'input'
  required?: boolean
  placeholder: TextMatch
  /** 提示文字符合这一条的不算（把旁边别的输入框排除掉） */
  not?: TextMatch
  within?: RegionQuery
}

export type Rule = ListRule | ValueRule | FlagRule | ElementRule | FormRule | InputRule

/**
 * 整套规则。下面这些 key 有固定含义，其余 key 是自定义的元素规则。
 * - login        出现就算“登录失效 / 登录页”
 * - live         出现就算“正在直播”
 * - onlineCount  在线人数
 * - liveElapsed  已开播时长（时:分:秒）
 * - cart         购物车列表。字段 index、title、price、stock、productId、pageRowId；开关 explaining；按钮 editPrice（改价入口）
 * - priceForm    改价窗口（表单）。输入框 price、stock；按钮 save、cancel；信息 index、title
 * - luckyBag     福袋列表。字段 name；开关 available
 * - coupon       优惠券列表。字段 name；开关 available
 * - comments     评论列表。字段 user、text
 * - commentInput      评论回复框（输入框规则）。回复评论只往这个框里填字
 * - hostMessageInput  “给主播发消息”的输入框（输入框规则）。只用来防填错：软件绝不往这里填字
 */
export type RuleSet = Record<string, Rule>

export const RULE_KEYS = {
  login: 'login',
  live: 'live',
  onlineCount: 'onlineCount',
  liveElapsed: 'liveElapsed',
  cart: 'cart',
  luckyBag: 'luckyBag',
  coupon: 'coupon',
  comments: 'comments',
  commentInput: 'commentInput',
  hostMessageInput: 'hostMessageInput',
  priceForm: 'priceForm'
} as const

/** 购物车每一行里“改价”入口的按钮名 */
export const CART_EDIT_PRICE = 'editPrice'
/** 购物车行里“弹出讲解卡”按钮在规则 cart.buttons 里的名字（只有正在讲解的那一行有这个按钮） */
export const CART_EXPLAIN_POP = 'explainPop'

function checkText(match: unknown, where: string, errors: string[]): void {
  if (!match || typeof match !== 'object') {
    errors.push(`${where}：缺少文字匹配条件`)
    return
  }
  const m = match as TextMatch
  for (const k of ['equals', 'startsWith', 'contains'] as const) {
    const v = m[k]
    if (v !== undefined && !(Array.isArray(v) && v.every((s) => typeof s === 'string'))) errors.push(`${where}.${k}：应该是字符串数组`)
  }
  if (m.regex !== undefined && compileRegex(m.regex) === null) errors.push(`${where}.regex：正则写错了`)
  if (!m.equals?.length && !m.startsWith?.length && !m.contains?.length && !m.regex) errors.push(`${where}：至少要写一个条件`)
}

function checkField(field: FieldRule, where: string, errors: string[]): void {
  if (field.unique !== undefined && typeof field.unique !== 'boolean') errors.push(`${where}.unique：必须是布尔值`)
  if (field.regex !== undefined && compileRegex(field.regex) === null) errors.push(`${where}.regex：正则写错了`)
  if (field.pick !== undefined && !['first', 'last', 'longest', 'match'].includes(field.pick)) errors.push(`${where}.pick：只能是 first / last / longest / match`)
  if (field.pick === 'match' && !field.regex) errors.push(`${where}：pick 是 match 时必须写 regex`)
}

/** 校验并取出规则。有错的规则会被丢掉（对应的 key 会进 missing），其余照常生效。 */
export function parseRuleSet(rules: PageRules): { ruleSet: RuleSet; errors: string[] } {
  const ruleSet: RuleSet = {}
  const errors: string[] = []
  for (const [key, raw] of Object.entries(rules.rules ?? {})) {
    const before = errors.length
    const rule = raw as Rule
    if (!rule || typeof rule !== 'object') {
      errors.push(`${key}：规则应该是一个对象`)
      continue
    }
    switch (rule.kind) {
      case 'list':
        if (rule.row) {
          if (rule.repeat) errors.push(`${key}：row 和 repeat 不能一起写`)
          if (!rule.row.text && !rule.row.selector) errors.push(`${key}.row：text 和 selector 至少写一个`)
          if (rule.row.text) checkText(rule.row.text, `${key}.row.text`, errors)
        } else if (!rule.anchor === !rule.repeat) errors.push(`${key}：anchor 和 repeat 必须写且只写一个`)
        if (rule.anchor) checkText(rule.anchor.text, `${key}.anchor.text`, errors)
        if (rule.within) checkText(rule.within.heading, `${key}.within.heading`, errors)
        if (rule.emptyText) checkText(rule.emptyText, `${key}.emptyText`, errors)
        for (const [name, field] of Object.entries(rule.fields ?? {})) {
          for (const f of Array.isArray(field) ? field : [field]) checkField(f, `${key}.fields.${name}`, errors)
        }
        for (const [name, flag] of Object.entries(rule.flags ?? {})) {
          if (flag.anchorText) checkText(flag.anchorText, `${key}.flags.${name}.anchorText`, errors)
          if (flag.rowText) checkText(flag.rowText, `${key}.flags.${name}.rowText`, errors)
        }
        for (const [name, button] of Object.entries(rule.buttons ?? {})) checkText(button?.text, `${key}.buttons.${name}.text`, errors)
        break
      case 'form':
        checkText(rule.within?.heading, `${key}.within.heading`, errors)
        for (const [name, field] of Object.entries(rule.fields ?? {})) {
          if (!field?.label && !field?.placeholder) errors.push(`${key}.fields.${name}：label 和 placeholder 至少写一个`)
          if (field?.label) checkText(field.label, `${key}.fields.${name}.label`, errors)
          if (field?.placeholder) checkText(field.placeholder, `${key}.fields.${name}.placeholder`, errors)
        }
        for (const [name, button] of Object.entries(rule.buttons ?? {})) checkText(button?.text, `${key}.buttons.${name}.text`, errors)
        for (const [name, field] of Object.entries(rule.info ?? {})) {
          for (const f of Array.isArray(field) ? field : [field]) checkField(f, `${key}.info.${name}`, errors)
        }
        break
      case 'value':
        checkText(rule.label, `${key}.label`, errors)
        if (typeof rule.regex !== 'string' || compileRegex(rule.regex) === null) errors.push(`${key}.regex：正则写错了`)
        break
      case 'input':
        checkText(rule.placeholder, `${key}.placeholder`, errors)
        if (rule.not) checkText(rule.not, `${key}.not`, errors)
        if (rule.within) checkText(rule.within.heading, `${key}.within.heading`, errors)
        break
      case 'flag':
      case 'element':
        checkText(rule.text, `${key}.text`, errors)
        if (rule.within) checkText(rule.within.heading, `${key}.within.heading`, errors)
        break
      default:
        errors.push(`${key}：不认识的规则类型 ${String((rule as { kind?: unknown }).kind)}`)
    }
    if (errors.length === before) ruleSet[key] = rule
  }
  return { ruleSet, errors }
}
