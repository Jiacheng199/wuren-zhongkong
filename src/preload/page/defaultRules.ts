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
const mockCartRule: ListRule = { ...cartRule, buttons: { editPrice: { text: { equals: ['改价'] }, required: true } } }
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
  }
}

export const MOCK_RULES: PageRules = {
  version: 'mock-2',
  // 以 * 开头表示“网址里包含后面这一段”（假页面是本地文件，路径前缀每台电脑不一样）
  urlPatterns: { liveConsole: ['*/mock/zhongkong/'], shopAdmin: [], login: [] },
  rules: mockRuleSet
}

/**
 * 真实百应中控台的规则。按 2026-12-12 在【没开播】状态下只读探查的结果写的，只写了看得准的部分：
 * - 认页面：网址；登录失效：登录页网址或页面上的登录字样。
 * - 购物车列表：每一行都有“ID”这个标签，按它切行；序号是行首那个输入框里的数字；
 *   标题是行里最长的一段文字；价格是行里第一个 ¥ 金额（它下面写着“到手价”）；
 *   库存是“售出/库存”那一格里斜杠后面的数。
 *
 * 下面这些没开播时页面上没有，【需要开播状态的探查】，所以故意空着，没有靠猜：
 * - live（“直播中”标记）、onlineCount（在线人数）、liveElapsed（已开播时长）
 * - cart.anchor 里的“讲解 / 取消讲解”按钮文字是沿用的猜测，没开播时行里没有这个按钮，没验证过；
 *   explaining（讲解中标记）同理
 * - luckyBag（福袋）、coupon（优惠券）、comments（评论）
 * - cart.buttons.editPrice 和 priceForm（改价入口和改价窗口）
 * - cart 的 productId：行里只有“ID”两个字，数字不在页面文字里（可能要鼠标移上去才出来），读不到
 * - cart.emptyText：没见过空列表的样子。所以一行都读不到时会报“找不到购物车”，不会悄悄当成空
 * 没有对应规则时，读出来就是“没有 / 找不到”，执行器会直接返回失败，不会点任何东西。
 */
export const BAIYING_RULES: PageRules = {
  version: 'baiying-1-not-live',
  urlPatterns: {
    liveConsole: ['https://buyin.jinritemai.com/dashboard/live/control'],
    shopAdmin: ['https://fxg.jinritemai.com/'],
    login: ['https://buyin.jinritemai.com/mpa/account/login', 'https://fxg.jinritemai.com/login', 'https://www.douyinec.com/']
  },
  rules: {
    login: { kind: 'flag', text: { contains: ['扫码登录', '验证码登录', '登录已失效'] } },
    cart: {
      kind: 'list',
      required: true,
      row: { text: { equals: ['ID'] } },
      anchor: { text: { equals: ['讲解', '取消讲解'] } },
      fields: {
        index: { selector: 'input[type="text"], input:not([type])', attr: 'value', regex: '^\\s*(\\d+)\\s*$' },
        title: { pick: 'longest' },
        price: { regex: '[¥￥]\\s*([\\d,]+(?:\\.\\d+)?)' },
        // “3 /120”下面写着“售出/库存”：斜杠后面那个数是库存
        stock: { regex: '/\\s*([\\d,.]+\\s*万?)\\s*售出\\s*/\\s*库存' }
      },
      requiredFields: ['index'],
      flags: {
        explaining: { mode: 'any', anchorText: { equals: ['取消讲解'] }, rowText: { equals: ['讲解中'] } }
      }
    }
  } satisfies RuleSet
}

/** 旧名字，主程序还在用；集成时改成 BAIYING_RULES 后可以删 */
export const BAIYING_RULES_DRAFT = BAIYING_RULES
