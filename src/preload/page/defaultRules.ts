/**
 * 默认规则。
 * - MOCK_RULES：假中控台（mock/zhongkong/）用，两套样式（原版、改版）都适用。
 * - BAIYING_RULES：真实百应中控台。只有“没开播”状态下探查过的部分，其余要等开播状态的探查。
 */
import type { PageRules } from '@shared/adapter'
import type { FormRule, ListRule, RuleSet } from './rules'

const cartRule: ListRule = {
    kind: 'list',
    required: true,
    within: { heading: { equals: ['直播商品'] } },
    anchor: { text: { equals: ['讲解', '取消讲解'] } },
    // 持续讲解用：正在讲解的那一行多出来的“弹出讲解卡”按钮（别的行没有，所以不是必需的）
    buttons: { explainPop: { text: { equals: ['弹出讲解卡'] } } },
    emptyText: { contains: ['暂无商品'] },
    fields: {
      // 序号：有的版本是输入框，有的是行首的数字
      index: [{ selector: 'input', attr: 'value', regex: '^\\s*(\\d+)\\s*$' }, { regex: '^(\\d+)\\s' }],
      title: { pick: 'longest' },
      price: { regex: '[¥￥]\\s*([\\d,]+(?:\\.\\d+)?)' },
      stock: { regex: '库存\\s*[:：]?\\s*([\\d,]+)' },
      productId: { regex: 'ID\\s*[:：]\\s*(\\d+)' }
    },
    requiredFields: ['index'],
    flags: {
      explaining: { mode: 'any', anchorText: { equals: ['取消讲解'] }, rowText: { equals: ['讲解中'] } }
    }
}

/** 假页面的改价：每一行有“改价”按钮，点开是一个标题为“修改价格和库存”的窗口 */
const mockCartRule: ListRule = { ...cartRule, buttons: { ...cartRule.buttons, editPrice: { text: { equals: ['改价'] }, required: true } } }
const mockPriceForm: FormRule = {
  kind: 'form',
  within: { heading: { equals: ['修改价格和库存'] } },
  fields: {
    price: { label: { equals: ['价格'] }, placeholder: { contains: ['价格'] } },
    stock: { label: { equals: ['库存'] }, placeholder: { contains: ['库存'] } }
  },
  buttons: { save: { text: { equals: ['保存'] } }, cancel: { text: { equals: ['取消'] } } },
  info: {
    index: [{ regex: '序号\\s*(\\d+)' }, { regex: '(\\d+)\\s*号' }],
    title: { pick: 'longest' }
  }
}

const mockRuleSet: RuleSet = {
  login: { kind: 'flag', text: { contains: ['扫码登录', '登录已失效', '请重新登录'] } },
  live: { kind: 'flag', text: { equals: ['直播中'] } },
  onlineCount: { kind: 'value', required: true, label: { equals: ['在线人数'] }, regex: '(\\d[\\d,.]*\\s*万?)' },
  liveElapsed: { kind: 'value', label: { startsWith: ['已开播'] }, regex: '(\\d{1,3}:\\d{2}:\\d{2})' },
  cart: mockCartRule,
  priceForm: mockPriceForm,
  luckyBag: {
    kind: 'list',
    required: true,
    within: { heading: { equals: ['福袋'] } },
    anchor: { text: { equals: ['发放', '已发放'] } },
    emptyText: { contains: ['暂无福袋'] },
    fields: { name: { pick: 'first' } },
    requiredFields: ['name'],
    flags: { available: { anchorText: { equals: ['发放'] }, anchorEnabled: true } }
  },
  coupon: {
    kind: 'list',
    required: true,
    within: { heading: { equals: ['优惠券'] } },
    anchor: { text: { equals: ['发放', '已发放'] } },
    emptyText: { contains: ['暂无优惠券'] },
    fields: { name: { pick: 'first' } },
    requiredFields: ['name'],
    flags: { available: { anchorText: { equals: ['发放'] }, anchorEnabled: true } }
  },
  comments: {
    kind: 'list',
    within: { heading: { equals: ['实时评论'] } },
    repeat: true,
    fields: {
      user: { pick: 'first', regex: '^(.*?)[:：]?$' },
      text: { pick: 'last' }
    },
    requiredFields: ['user', 'text']
  },
  // 评论回复框：按提示语认；“给主播发消息”的输入框提示语里有“主播”，排除掉
  commentInput: { kind: 'input', placeholder: { contains: ['回复观众'] }, not: { contains: ['主播'] } },
  // “给主播发消息”的输入框：只用来防填错，软件绝不往这里填字
  hostMessageInput: { kind: 'input', placeholder: { contains: ['主播可在主播看板'] } }
}

export const MOCK_RULES: PageRules = {
  version: 'mock-2',
  // 以 * 开头表示“网址里包含后面这一段”（假页面是本地文件，路径前缀每台电脑不一样）
  urlPatterns: { liveConsole: ['*/mock/zhongkong/'], shopAdmin: [], login: [] },
  rules: mockRuleSet
}

/**
 * 真实百应中控台的规则。按两次只读探查的清单写的：2026-12-12 凌晨【没开播】、中午【开播中】。只写了看得准的部分。
 *
 * 已经有的：
 * - 认页面：网址；登录失效：登录页网址或页面上的登录字样。
 * - 购物车列表：每一行都有“ID”这个标签，按它切行；序号是行首那个输入框里的数字；
 *   标题是行里最长的一段文字；价格是行里第一个 ¥ 金额（它下面写着“到手价”）；
 *   库存是“售出/库存”那一格里斜杠后面的数。开播、没开播两种状态下都是 11 行全部读到。
 * - 讲解按钮：开播后每行多出“讲解”按钮；正在讲解的那一行，按钮变成“取消讲解”（旁边多一个“弹出讲解卡”）。
 *   “讲解中”：这一行的按钮是“取消讲解”，或者行里（商品图旁边）有“讲解中”这个标记，有一个就算。
 *   在真实页面上核对过：读到的讲解中序号和页面一致。
 * - 正在直播（live）：页面左上“直播中控”标题旁边写着“直播中”（开播清单里看到的）。
 *   没开播时那里写的是什么还没用新探查工具看过，下播后再导出一份确认它不是“直播中”。
 * - 评论：评论区每条是一个带 data-type 属性的 div，里面先是“昵称 ：”（昵称前面有“潜在新客”这类小标记），后面一格是内容。
 *   上一版在真实页面上只读到 7 条里的 1 条（昵称和冒号在页面上是分开的两段文字），这一版改过了，【还要再核对一次】。
 *   新评论在上面还是下面没看出来，先按“新的在最下面”。
 *
 * 下面这些【还空着】，没有靠猜：
 * - onlineCount（在线人数）：中控台页面上没有实时在线人数，只有数据卡片里的“平均在线人数”
 *   （旁边能切时间范围，最后一档是“累计”）。平均值不是实时人数，所以没有拿它顶替。真要用，规则是：
 *     onlineCount: { kind: 'value', label: { equals: ['平均在线人数'] }, regex: '(\\d[\\d,.]*\\s*万?)' }
 * - liveElapsed（已开播时长）：页面上没有这一项（形状像 (00:00:00) 的文字是讲解片段的时间，不是开播时长）。
 *   开播时间只能靠软件自己从“第一次读到直播中”记起。
 * - cart 的 productId：页面只显示“ID”标签，没有明确标出来。拖拽行的长数字是推广 ID，和抖店商品 ID 是同一个数
 *   （2026-12-29 核对过商品接口的缓存，自家店铺的商品全部相同；别家店铺的没有样本）。它仍只放进 pageRowId：
 *   可以拿去查产品资料（pageProductId），点击、续弹还是和这一行的标题一起核对，跨页核对不认它。
 * - cart.emptyText：没见过空列表的样子。所以一行都读不到时会报“找不到购物车”，不会悄悄当成空。
 * - 评论的类型：昵称前面的小标记看到过“潜在新客”，其他取值没见过；约定里评论也没有“类型”这一项，所以没读。
 * - 福袋、优惠券、改价：用户 2026-12-12 决定暂缓，不写。
 * 没有对应规则时，读出来就是“没有 / 找不到”，执行器会直接返回失败，不会点任何东西。
 */
export const BAIYING_RULES: PageRules = {
  version: 'baiying-5-cart-sales',
  urlPatterns: {
    liveConsole: ['https://buyin.jinritemai.com/dashboard/live/control'],
    shopAdmin: ['https://fxg.jinritemai.com/'],
    login: ['https://buyin.jinritemai.com/mpa/account/login', 'https://fxg.jinritemai.com/login', 'https://www.douyinec.com/']
  },
  rules: {
    login: { kind: 'flag', text: { contains: ['扫码登录', '验证码登录', '登录已失效'] } },
    live: { kind: 'flag', text: { equals: ['直播中'] } },
    cart: {
      kind: 'list',
      required: true,
      row: { text: { equals: ['ID'] } },
      anchor: { text: { equals: ['讲解', '取消讲解'] } },
        // 持续讲解用：正在讲解的那一行在“取消讲解”旁边多出一个“弹出讲解卡”。只定位这一个字样完全相等的按钮
        buttons: { explainPop: { text: { equals: ['弹出讲解卡'] } } },
      fields: {
        index: { selector: 'input[type="text"], input:not([type])', attr: 'value', regex: '^\\s*(\\d+)\\s*$' },
        // 只有明确标记的商品 ID 才可跨页使用。目前的百应样本未见此属性。
        productId: { selector: '[data-product-id]', attr: 'data-product-id', unique: true, regex: '^([1-9]\\d{14,21})$' },
        pageRowId: { selector: '[data-rbd-draggable-id]', attr: 'data-rbd-draggable-id', unique: true, regex: '^([1-9]\\d{14,21})$' },
        title: { pick: 'longest' },
        price: { regex: '[¥￥]\\s*([\\d,]+(?:\\.\\d+)?)' },
        // “3 /120”下面写着“售出/库存”：斜杠后面那个数是库存
        stock: { regex: '/\\s*([\\d,.]+\\s*万?)\\s*售出\\s*/\\s*库存' },
        sold: { regex: '(?:^|\\s)(\\d{1,3}(?:,\\d{3})*|\\d+)\\s*/\\s*[\\d,.]+\\s*万?\\s*售出\\s*/\\s*库存' },
        gmvYuan: { regex: '[¥￥]\\s*((?:\\d{1,3}(?:,\\d{3})*|\\d+)(?:\\.\\d{1,2})?)\\s*成交金额(?:\\s|$)' }
      },
      requiredFields: ['index'],
      flags: {
        explaining: { mode: 'any', anchorText: { equals: ['取消讲解'] }, rowText: { equals: ['讲解中'] } }
      }
    },
    comments: {
      kind: 'list',
      // 评论区：section > div > div 下面一排带 data-type 的 div（商品行里也有带 data-type 的格子，层级不一样，不会混）
      row: { selector: 'section > div > div > div[data-type]' },
      fields: {
        user: { pick: 'match', regex: '^(.+?)\\s*[:：]$' },
        text: { selector: 'div[data-type] > div > div:last-child' }
      },
      requiredFields: ['user', 'text']
    },
    // 评论回复框：按提示语认；“给主播发消息”的输入框提示语里有“主播”，排除掉
    commentInput: { kind: 'input', placeholder: { contains: ['回复观众'] }, not: { contains: ['主播'] } },
    // “给主播发消息”的输入框：只用来防填错，软件绝不往这里填字
    hostMessageInput: { kind: 'input', placeholder: { contains: ['主播可在主播看板'] } }
  } satisfies RuleSet
}

/** 旧名字，主程序还在用；集成时改成 BAIYING_RULES 后可以删 */
export const BAIYING_RULES_DRAFT = BAIYING_RULES
