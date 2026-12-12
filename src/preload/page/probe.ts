/**
 * 页面探查：把当前页面的“按钮和结构清单”整理出来，用来给真实中控台写规则。只在开发时用，对页面只读。
 *
 * 不导出的内容：cookie、本地存储、网址里的参数、图片和链接地址。
 * 输入框里的值只导出形状（比如序号框是“9”），密码框连形状也不导出。
 * 页面上的文字只有“界面文字”原样保留：按钮、标题、表头、标签；在页面上重复出现 3 次以上的短文字
 * （比如“库存”“讲解中”）；以及完全由下面的“界面词表”拼成的短文字（比如只出现一次的“在线人数”“已开播”）。
 * 其余文字（商品名、用户名、评论、手机号……）只保留形状：
 * 汉字换成“汉”、字母换成“a”，数字一律换成 9。
 */
import { collectChunks, isDisabled, type Chunk } from './dom'
import type { Geometry } from './geometry'
import { squash } from './text'

export interface ProbeNode {
  tag: string
  role?: string
  /** 这个元素直接包含的文字（已脱敏） */
  text?: string
  /** 属性的名字（不带值；class、style 不列）。用来找 data-xxx、aria-xxx 这类稳定的记号 */
  attrs?: string[]
  /** data-xxx 属性的值的形状（汉 / a / 9，不是原值）。用来看哪个属性里像是放着商品 ID */
  dataShapes?: Record<string, string>
  /** 输入框：类型 */
  type?: string
  /** 输入框：当前值的形状（汉 / a / 9），密码框不导出 */
  valueShape?: string
  /** 输入框的提示文字、元素的 aria-label / title（已脱敏） */
  hint?: string
  /** 是否被禁用 */
  disabled?: true
  children?: ProbeNode[]
}

export interface ProbeButton {
  /** 按钮文字（界面文字，数字已换成 9） */
  text: string
  count: number
  disabledCount: number
  tag: string
  role?: string
  /** 从 body 到按钮的层级：标签名（带 role 和“第几个同类”） */
  path: string
  /** 离它最近的区域标题 */
  nearestHeading?: string
  /** 它所在的“一行”的结构（最多给 2 个例子） */
  rowSamples: ProbeNode[]
}

/** 页面上“一排长得一样的东西”（商品行、评论行……）：不靠按钮，按“同一种子元素重复很多次”找出来 */
export interface ProbeRepeat {
  /** 容器的层级 */
  path: string
  /** 重复的子元素是什么标签（带 role） */
  child: string
  count: number
  nearestHeading?: string
  /** 前 2 个子元素的完整结构 */
  samples: ProbeNode[]
}

export interface PageInventory {
  /** 清单格式版本 */
  format: 2
  at: string
  /** 只有协议、域名和路径，不带参数 */
  url: string
  title: string
  viewport: { width: number; height: number }
  /** 像标题的文字，按页面顺序 */
  headings: string[]
  buttons: ProbeButton[]
  /** 重复的行（最多 12 组，按重复次数从多到少） */
  repeats: ProbeRepeat[]
  /** 输入框：只有类型和旁边的提示文字，没有值 */
  inputs: { type: string; label?: string; path: string }[]
  /** 页面里有没有 iframe（预加载脚本读不到 iframe 里面） */
  iframes: number
  /** 用当前规则读到了几条评论（只有数量；由预加载脚本填） */
  commentCount?: number
  notes: string[]
}

const INTERACTIVE = 'button, a, [role="button"], [role="tab"], [role="menuitem"], [role="switch"], [role="checkbox"]'
const HEADING = 'h1, h2, h3, h4, h5, h6, [role="heading"], [role="tab"], th, label, legend'
const MAX_BUTTON_GROUPS = 200
const MAX_UI_TEXT = 12
/** 一个例子里最多导出多少层、每层多少个子元素、一共多少个元素（商品行要能完整导出来） */
const MAX_DEPTH = 24
const MAX_CHILDREN = 40
const MAX_NODES = 800
const MAX_REPEATS = 12
const MIN_REPEAT = 3
/**
 * 界面词表：中控台界面上常见的词。一段短文字去掉这些词、数字和标点之后什么都不剩，就当它是界面文字原样保留。
 * 必须“完全由词表拼成”才算，所以评论“有福袋吗”、昵称、商品名不会因为带了某个词就被原样导出。
 */
const UI_WORDS = [
  '在线', '实时', '累计', '观看', '人数', '人次', '人气', '进入', '离开', '直播间', '直播', '未开播', '已开播', '开播', '已播', '下播', '关播', '结束', '暂停',
  '时长', '时间', '开始', '小时', '分钟', '今日', '昨日', '本场', '场次', '当前', '平均', '停留', '看播', '用户', '观众', '新客', '老客', '会员', '入会', '加团', '粉丝团', '灯牌',
  '超级福袋', '普通福袋', '福袋', '优惠券', '红包', '抽奖', '发放', '发券', '领取', '已领', '剩余', '讲解卡', '讲解', '取消', '弹出', '评论', '互动', '工具', '粉丝', '新增', '关注', '点赞', '分享',
  '转化', '点击', '曝光', '成交', '订单', '金额', '销售额', '销量', '千次', '价值', '流量', '来源', '环比', '同比', '数据', '更多', '全部', '问询', '设置', '管理', '营销', '活动', '玩法',
  '商品', '库存', '售出', '到手价', '价格', '改价', '闪购', '秒杀', '限时', '限量', '上架', '下架', '预热', '置顶', '发布', '公告', '提词', '卖点', '看板', '主播', '助播', '中控台', '中控',
  '计划', '关联', '货盘', '分组', '搭配', '筛选', '添加', '删除', '保存', '确定', '确认', '修改', '编辑', '回复', '发送', '带货', '排名', '口碑', '体验', '违规', '提醒', '提示', '通知', '消息',
  '任务', '奖励', '权益', '等级', '诊断', '建议', '大屏', '画面', '预览', '推流', '码率', '卡顿', '网络', '良好', '正常', '异常', '开启', '关闭', '打开', '收起', '展开', '查看', '详情',
  '一键', '创建', '新建', '暂无', '没有', '加载', '输入', '搜索', '选择', '状态', '数量', '次数', '件数', '单数', '客单价', '退款', '支付', '下单', '加购', '橱窗', '小店', '店铺', '达人', '账号',
  'GPM', 'UV', 'PV', 'ID',
  '已', '未', '中', '后', '前', '总', '数', '率', '额', '量', '的', '和', '与', '及', '或', '人', '共', '第', '近', '本', '均', '分', '秒', '天', '场', '张', '个', '件', '单', '次', '元', '券', '榜', '名', '请', '可', '不', '无', '去', '待', '新', '等'
].sort((a, b) => b.length - a.length)
const MAX_VOCAB_TEXT = 20

/** 是不是完全由界面词表拼成的短文字（数字和标点不算） */
export function isUiVocabulary(text: string): boolean {
  let rest = squash(text)
  if (!rest || rest.length > MAX_VOCAB_TEXT) return false
  if (!/[一-鿿A-Za-z]/.test(rest)) return false
  for (const word of UI_WORDS) rest = rest.split(word).join('\u0000')
  return /^[\u0000\d.,:：，。、/|()（）%¥￥+\-~≥≤<>·万亿wk…!！?？]*$/i.test(rest)
}

const SKIP_ATTRS = new Set(['class', 'style', 'id', 'href', 'src', 'srcset', 'value', 'd', 'points', 'viewbox', 'xmlns', 'fill', 'stroke', 'width', 'height'])

/** 数字一律换成 9（序号、价格、人数、手机号都不原样导出） */
const maskDigits = (text: string): string => text.replace(/\d/g, '9')

/** 只保留形状：汉字 → 汉，字母 → a，数字 → 9，标点和货币符号保留 */
export function maskText(text: string): string {
  const shaped = text.replace(/[一-鿿]/g, '汉').replace(/[A-Za-z]/g, 'a').replace(/\d/g, '9')
  return shaped.length > 24 ? `${shaped.slice(0, 24)}…（共 ${shaped.length} 字）` : shaped
}

function describe(el: Element): string {
  const role = el.getAttribute('role')
  const tag = el.tagName.toLowerCase()
  const parent = el.parentElement
  let nth = ''
  if (parent) {
    const same = Array.from(parent.children).filter((c) => c.tagName === el.tagName)
    if (same.length > 1) nth = `:nth(${same.indexOf(el) + 1}/${same.length})`
  }
  return `${tag}${role ? `[role=${role}]` : ''}${nth}`
}

function pathOf(el: Element): string {
  const parts: string[] = []
  for (let node: Element | null = el; node && node.tagName !== 'BODY' && node.tagName !== 'HTML'; node = node.parentElement) parts.unshift(describe(node))
  return parts.slice(-10).join(' > ')
}

export function probePage(doc: Document, location: { origin: string; pathname: string; protocol: string }, geometry: Geometry): PageInventory {
  const body = doc.body
  const chunks: Chunk[] = body ? collectChunks(body, geometry.rendered) : []

  // 界面文字 = 交互元素 / 标题上的字，或者重复出现 3 次以上的短文字
  const frequency = new Map<string, number>()
  for (const c of chunks) {
    const key = maskDigits(squash(c.text))
    frequency.set(key, (frequency.get(key) ?? 0) + 1)
  }
  const isUiText = (c: Chunk): boolean => {
    const key = maskDigits(squash(c.text))
    if (key.length > MAX_UI_TEXT) return isUiVocabulary(c.text)
    if (c.el.closest(INTERACTIVE) || c.el.closest(HEADING)) return true
    return (frequency.get(key) ?? 0) >= 3 || isUiVocabulary(c.text)
  }
  const safeText = (c: Chunk): string => (isUiText(c) ? maskDigits(c.text) : maskText(c.text))

  const safeByElement = new Map<Element, string[]>()
  for (const c of chunks) {
    const list = safeByElement.get(c.el) ?? []
    list.push(safeText(c))
    safeByElement.set(c.el, list)
  }

  /**
   * 属性里的提示文字。输入框的 placeholder 是界面文字，留着（数字换成 9）；
   * 按钮上很短的 aria-label 也留着；其余（title、链接上的 aria-label……可能是商品名）只留形状。
   */
  const hintOf = (el: Element): string | undefined => {
    const placeholder = squash(el.getAttribute('placeholder'))
    if (placeholder) return maskDigits(placeholder).slice(0, 40)
    const aria = squash(el.getAttribute('aria-label'))
    if (aria) return el.tagName !== 'A' && el.matches(INTERACTIVE) && aria.length <= MAX_UI_TEXT ? maskDigits(aria) : maskText(aria)
    const title = squash(el.getAttribute('title'))
    return title ? maskText(title) : undefined
  }

  const toNode = (el: Element, depth: number, budget: { left: number }): ProbeNode => {
    budget.left--
    const tag = el.tagName.toLowerCase()
    const node: ProbeNode = { tag }
    const role = el.getAttribute('role')
    if (role) node.role = role
    const text = safeByElement.get(el)
    if (text) node.text = text.join(' ')
    const attrs = el.getAttributeNames().filter((n) => !SKIP_ATTRS.has(n.toLowerCase()) && n !== 'role' && n !== 'type')
    if (attrs.length > 0) node.attrs = attrs.slice(0, 12)
    const dataAttrs = attrs.filter((n) => n.startsWith('data-')).slice(0, 8)
    if (dataAttrs.length > 0) node.dataShapes = Object.fromEntries(dataAttrs.map((n) => [n, maskText(el.getAttribute(n) ?? '')]))
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      const type = (el.getAttribute('type') ?? (tag === 'input' ? 'text' : tag)).toLowerCase()
      node.type = type
      // 值只留形状；密码框、隐藏框什么都不留
      if (!['password', 'hidden', 'file'].includes(type)) node.valueShape = maskText(String((el as HTMLInputElement).value ?? ''))
    }
    const hint = hintOf(el)
    if (hint) node.hint = hint
    if (isDisabled(el)) node.disabled = true
    // svg 里面是图形，不用往下看
    if (tag === 'svg') return node
    const kids = Array.from(el.children).filter((c) => geometry.rendered(c))
    if (kids.length > 0) {
      if (depth >= MAX_DEPTH || budget.left <= 0) node.children = [{ tag: `…（还有 ${kids.length} 个子元素）` }]
      else {
        node.children = []
        for (const k of kids.slice(0, MAX_CHILDREN)) {
          if (budget.left <= 0) break
          node.children.push(toNode(k, depth + 1, budget))
        }
        if (node.children.length < kids.length) node.children.push({ tag: `…（还有 ${kids.length - node.children.length} 个子元素）` })
      }
    }
    return node
  }
  const sample = (el: Element): ProbeNode => toNode(el, 0, { left: MAX_NODES })

  const headingEls = body ? Array.from(body.querySelectorAll(HEADING)).filter((el) => geometry.rendered(el)) : []
  const headingText = (el: Element): string => maskDigits(squash(el.textContent)).slice(0, MAX_UI_TEXT * 2)
  const headings = [...new Set(headingEls.map(headingText).filter(Boolean))].slice(0, 200)

  const nearestHeading = (el: Element): string | undefined => {
    // 文档顺序上排在它前面、离它最近的标题
    let best: Element | undefined
    for (const h of headingEls) {
      if (h === el || el.contains(h)) continue
      if (h.compareDocumentPosition(el) & 4) best = h
      else break
    }
    return best ? headingText(best) : undefined
  }

  const buttonEls = body ? Array.from(body.querySelectorAll(INTERACTIVE)).filter((el) => geometry.rendered(el)) : []
  const groups = new Map<string, { els: Element[]; disabled: number }>()
  for (const el of buttonEls) {
    const text = maskDigits(squash(el.textContent))
    if (!text || text.length > MAX_UI_TEXT * 2) continue
    const g = groups.get(text) ?? { els: [], disabled: 0 }
    g.els.push(el)
    if (isDisabled(el)) g.disabled++
    groups.set(text, g)
  }

  const rowOf = (el: Element, siblings: Element[]): Element => {
    let node = el
    for (;;) {
      const parent = node.parentElement
      if (!parent || parent.tagName === 'BODY') break
      if (siblings.some((s) => s !== el && parent.contains(s))) break
      // 只有一个这样的按钮时没法靠“别的同类按钮”截断，最多往上 4 层
      if (siblings.length === 1 && depthBetween(el, parent) > 4) break
      node = parent
    }
    return node
  }

  const buttons: ProbeButton[] = [...groups.entries()].slice(0, MAX_BUTTON_GROUPS).map(([text, g]) => {
    const first = g.els[0]!
    const role = first.getAttribute('role')
    const heading = nearestHeading(first)
    return {
      text,
      count: g.els.length,
      disabledCount: g.disabled,
      tag: first.tagName.toLowerCase(),
      ...(role ? { role } : {}),
      path: pathOf(first),
      ...(heading ? { nearestHeading: heading } : {}),
      rowSamples: g.els.slice(0, 2).map((el) => sample(rowOf(el, g.els)))
    }
  })

  // 重复的行：一个容器里同一种子元素（标签和 role 都一样）出现 3 次以上
  const repeatGroups: { parent: Element; kids: Element[] }[] = []
  for (const parent of body ? [body, ...Array.from(body.querySelectorAll('*'))] : []) {
    if (parent.closest('svg') || !geometry.rendered(parent)) continue
    const byKind = new Map<string, Element[]>()
    for (const child of Array.from(parent.children)) {
      if (!geometry.rendered(child)) continue
      const kind = `${child.tagName}|${child.getAttribute('role') ?? ''}`
      const list = byKind.get(kind) ?? []
      list.push(child)
      byKind.set(kind, list)
    }
    for (const kids of byKind.values()) {
      // 只有带子元素的才像“行”；纯文字的重复（面包屑、标签）不算
      if (kids.length >= MIN_REPEAT && kids.filter((k) => k.children.length > 0).length >= MIN_REPEAT) repeatGroups.push({ parent, kids })
    }
  }
  repeatGroups.sort((a, b) => b.kids.length - a.kids.length)
  const repeats: ProbeRepeat[] = repeatGroups.slice(0, MAX_REPEATS).map(({ parent, kids }) => {
    const first = kids[0]!
    const role = first.getAttribute('role')
    const heading = nearestHeading(first)
    return {
      path: pathOf(parent),
      child: `${first.tagName.toLowerCase()}${role ? `[role=${role}]` : ''}`,
      count: kids.length,
      ...(heading ? { nearestHeading: heading } : {}),
      samples: kids.slice(0, 2).map(sample)
    }
  })

  const inputs = (body ? Array.from(body.querySelectorAll('input, textarea, select')) : [])
    .filter((el) => geometry.rendered(el))
    .slice(0, 100)
    .map((el) => {
      const label = el.getAttribute('aria-label') ?? el.getAttribute('placeholder')
      return { type: el.getAttribute('type') ?? el.tagName.toLowerCase(), ...(label ? { label: maskDigits(label).slice(0, 24) } : {}), path: pathOf(el) }
    })

  const viewport = geometry.viewport()
  return {
    format: 2,
    at: new Date().toISOString(),
    url: location.protocol === 'file:' ? `file://…${location.pathname.split('/').slice(-3).join('/')}` : `${location.origin}${location.pathname}`,
    title: maskDigits(doc.title).slice(0, 60),
    viewport,
    headings,
    buttons,
    repeats,
    inputs,
    iframes: doc.querySelectorAll('iframe').length,
    notes: [
      '只导出了界面文字和结构；商品名、用户名、评论等内容只保留形状（汉 / a / 9）。',
      '没有导出 cookie、本地存储、网址参数；输入框的值只有形状，密码框没有导出。'
    ]
  }
}

function depthBetween(el: Element, ancestor: Element): number {
  let depth = 0
  for (let node: Element | null = el; node && node !== ancestor; node = node.parentElement) depth++
  return depth
}
