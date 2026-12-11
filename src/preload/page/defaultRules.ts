/**
 * 默认规则。
 * - MOCK_RULES：假中控台（mock/zhongkong/）用，两套样式（原版、改版）都适用。
 * - BAIYING_RULES_DRAFT：真实百应中控台的草稿，【没有在真实页面上验证过】。
 *   等用户在测试号上登录、用页面探查工具导出清单后再改。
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
 * 真实百应中控台的规则草稿（未验证）。
 * 只按“按钮上应该写着 讲解 / 取消讲解 / 讲解中”这些大概率不变的文字写了购物车；
 * 福袋、券、在线人数、评论、改价入口（cart.buttons.editPrice 和 priceForm）的位置和文字
 * 要等看到真实页面再补，所以这里没有写。没有改价规则时，执行器会直接返回“找不到改价入口”，不会点任何东西。
 */
export const BAIYING_RULES_DRAFT: PageRules = {
  version: 'baiying-draft-0',
  urlPatterns: {
    liveConsole: ['https://buyin.jinritemai.com/dashboard/live/control'],
    shopAdmin: ['https://fxg.jinritemai.com/'],
    login: ['https://buyin.jinritemai.com/mpa/account/login', 'https://fxg.jinritemai.com/login', 'https://www.douyinec.com/']
  },
  rules: {
    login: { kind: 'flag', text: { contains: ['扫码登录', '验证码登录', '登录已失效'] } },
    cart: { ...cartRule, within: undefined, emptyText: undefined }
  } satisfies RuleSet
}
