import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'
import type { ScreenOverviewMetrics } from '@shared/productMetrics'
import { readLiveScreenSample, readScreenOverview } from './reader'

/** 常见指标卡的写法和该读出来的数。真实大屏改版以后拿不准时，把那种结构加一行进来 */
type Card = [name: string, html: string, expected: ScreenOverviewMetrics | undefined]

const div = (...inner: string[]): string => `<div>${inner.join('')}</div>`
const span = (text: string): string => `<span>${text}</span>`
/** 标签在前的普通卡片 */
const card = (name: string, ...rest: string[]): string => div(div(name), ...rest.map((r) => div(r)))
/** 标签在后的卡片 */
const tail = (value: string, name: string, ...rest: string[]): string => div(div(value), div(name), ...rest.map((r) => div(r)))
/** 罗盘大屏现在用的小卡：标签包两层，和数值放在同一层；对比另起一块，先名字后数 */
const compass = (name: string, value: string, change = ''): string =>
  div(div(div(div(div(span(name)), div(value)))), `<div class="descs">${change && div(span('环比'), `<span><svg></svg><span>${change}</span></span>`)}</div>`)
const HIDDEN = 'style="visibility: hidden"'
/** 滚动数字组件停住时的样子：每一位有一个看不见的 8 占位 */
const odometer = (value: string): string =>
  `<div class="odometer"><div>${[...value]
    .map((c) => (/\d/.test(c) ? `<span><span ${HIDDEN}>8</span><span><span><span><span>${c}</span></span></span></span></span>` : span(c)))
    .join('')}</div></div>`
/** 数值块里的小指标，名字在前 */
const sub = (name: string, value: string): string => div(span(name), span(value))
/** 小指标，数在前 */
const subTail = (value: string, name: string): string => div(`<b>${value}</b>`, span(name))
/** 罗盘趋势图上方的指标选项：一个圆点加名字，没有数 */
const option = (name: string): string => `<div class="indicator"><div class="point"></div>${span(name)}</div>`
const column = (digits: string): string => `<div class="col">${[...digits].map((d) => div(d)).join('')}</div>`

const orders = { orderCount: 61 }
const online = { onlineCount: 1284 }
const gmv = { gmvYuan: 12345 }
const fans = card('新增粉丝', '56')

/** 旧版（0.1.145）读对的，新版必须照样读对 */
const KEEP: Card[] = [
  // 标签和数值的位置
  ['标签在前', card('成交订单数', '61'), orders],
  ['标签在后', tail('61', '成交订单数'), orders],
  ['标题包一层', div(div(span('成交订单数')), div('61')), orders],
  ['标题和数值都包一层', div(div(span('成交订单数')), div(div('61'))), orders],
  ['数值在前，都包一层', div(div('<b>61</b>'), div(span('成交订单数'))), orders],
  ['罗盘现在的小卡，一排几张', div(compass('实时在线人数', '1,284'), compass('成交订单数', '61'), compass('观看成交率', '3.2%')), { ...online, ...orders }],
  ['罗盘小卡带环比', div(compass('实时在线人数', '1,284', '持平'), compass('成交订单数', '61', '12.5%'), compass('成交人数', '56', '-')), { ...online, ...orders }],
  ['dl 平铺', '<dl><dt>实时在线</dt><dd>1,284</dd><dt>成交订单</dt><dd>61</dd></dl>', { ...online, ...orders }],
  ['dl 平铺，数值里有前缀', '<dl><dt>实时在线</dt><dd><span>当前</span><b>1,284</b></dd><dt>成交订单</dt><dd>61</dd></dl>', { ...online, ...orders }],
  ['平铺，标签在前', div(span('成交人数'), '<b>56</b>', span('成交订单数'), '<b>61</b>'), orders],
  ['平铺，标签在后', div('<b>56</b>', span('成交人数'), '<b>61</b>', span('成交订单数')), orders],
  ['标签直接写在容器里', '<section>成交订单数<strong>61</strong></section>', orders],
  ['标签直接写在容器里，数值在前', '<section><strong>61</strong>成交订单数</section>', orders],
  ['数值直接写在容器里', div(span('成交订单数'), '61'), orders],
  ['数值直接写在容器里，数值在前', div('61', span('成交订单数')), orders],
  ['一行写完', div(div('在线人数：1,284'), div('成交金额 ¥12,345')), { ...online, ...gmv }],
  ['列表', '<ul><li><span>实时在线</span><b>1,284</b></li><li><span>成交订单</span><b>61</b></li></ul>', { ...online, ...orders }],
  ['直接放在 body 里', '<p>成交订单数</p><p>61</p>', orders],
  ['数值前面有不带数字的说明', div(div(span('成交订单数')), div('今日累计'), div('61')), orders],
  ['名字带单位', card('累计成交金额（元）', '12,345'), gmv],
  ['数值是 0', card('成交订单数', '0'), { orderCount: 0 }],
  // 问号图标
  ['问号图标', div(div(span('成交订单数'), '<i>?</i>'), div('61')), orders],
  ['问号图标和数值平铺', div(span('成交订单数'), '<i>?</i>', '<b>61</b>'), orders],
  ['图标没有文字', div(div('成交订单数', '<i class="help"></i>'), div('61')), orders],
  ['svg 图标', div(div(span('成交订单数'), '<svg><path d="M0 0h8"></path></svg>'), div('61')), orders],
  // 环比
  ['下面有对比', card('成交订单数', '61', '较昨日 +3'), orders],
  ['数值块里有对比', card('成交订单数', '61 <small>较昨日 +3</small>'), orders],
  ['一段文字里有对比', card('成交订单数', '61 较昨日 +3'), orders],
  ['对比拆成几个 span', card('成交订单数', '<b>61</b><small>较昨日</small><small>↑</small><small>3</small>'), orders],
  ['百分比排在数值前面', card('成交订单数', '+12.5%', '61'), orders],
  ['对比排在数值前面', card('成交订单数', '较昨日 +3', '61'), orders],
  ['对比在标题行右边', div(div(span('成交订单数'), span('较昨日 +3')), div('61')), orders],
  ['数值在前，下面是近几场的均值', div(div('<b>61</b>'), div(span('成交订单数')), div(span('近7场均值'), span('180'))), orders],
  ['数值、对比、标签', div(div('61'), div('较昨日 +3'), div('成交订单数')), orders],
  ['旁边是别的卡片', div(card('成交人数', '56'), card('成交订单数', '61', '昨日 206'), card('退款金额', '¥200')), orders],
  // 对比值还没有
  ['标题包一层，对比是“--”', div(div(span('成交订单数')), div('61'), div('--')), orders],
  ['标题包一层，对比是“暂无”', div(div(span('成交订单数')), div('61'), div('暂无')), orders],
  ['“--”排在“较上场”前面', div(div(span('成交订单数')), div('61'), div('--'), div('较上场')), orders],
  ['“较上场”和“--”拆开，排在数值前面', div(div(span('成交订单数')), div(span('较上场'), span('--')), div('61')), orders],
  ['数值在前，对比是“--”', tail('61', '成交订单数', '--'), orders],
  ['数值在前，隔着说明，对比是“--”', div(div('61'), div('较昨日 +3'), div('成交订单数'), div('--')), orders],
  ['标签写在容器里，对比是“--”', '<section>成交订单数<strong>61</strong><em>--</em></section>', orders],
  ['标题行右边是“--”', div(div(span('成交订单数'), span('--')), div('61')), orders],
  ['标题行右边是“--”，数值是 0', div(div(span('成交订单数'), span('--')), div('0')), { orderCount: 0 }],
  ['标题行右边是“--”，数值块里带小指标', div(div(span('成交订单数'), span('--')), div('<b>61</b><span>成交人数</span><i>56</i>')), orders],
  // 数值块里带小指标
  ['带成交人数', card('成交订单数', '<div>61</div><div><span>成交人数</span><span>56</span></div>'), orders],
  ['带累计观看人数', card('实时在线人数', '<div>1,284</div><div><span>累计观看人数</span><span>9.8万</span></div>'), online],
  ['带退款金额', card('成交金额', '<div>¥12,345</div><div><span>退款金额</span><span>¥200</span></div>'), gmv],
  ['带商品点击人数', card('商品点击次数', '<div>3,716</div><div><span>商品点击人数</span><span>800</span></div>'), { productClicks: 3716 }],
  ['带比率', card('成交订单数', '<div>61</div><div><span>点击成交率</span><span>3.2%</span></div>'), orders],
  ['带两个小指标', card('成交订单数', '<b>61</b><span>成交人数</span><i>56</i><span>点击成交率</span><i>3.2%</i>'), orders],
  ['小指标数在前', card('成交订单数', '<div>61</div><div><b>56</b><span>成交人数</span></div>'), orders],
  ['小指标数在前，中间隔着涨幅', card('成交订单数', '<div>61</div><div>8.2%</div><div><b>56</b><span>成交人数</span></div>'), orders],
  ['小指标没有数', card('成交订单数', '<div>61</div><div><span>成交人数</span><span>--</span></div>'), orders],
  ['小指标写成一串', card('成交订单数', '<div>61</div><div>成交人数 56</div>'), orders],
  ['小指标带对比', card('成交订单数', '<div>61</div><div><span>成交人数</span><span>56</span><span>较昨日</span><span>+3</span></div>'), orders],
  ['标题包一层，带小指标', div(div(span('成交订单数')), div('<div>61</div><div><span>成交人数</span><span>56</span></div>')), orders],
  ['标签写在容器里，带小指标', '<section>成交订单数<div><b>61</b><span>成交人数</span><i>56</i></div></section>', orders],
  // 小指标的值不是单纯的正数
  ['小指标是时长', card('实时在线人数', div('1,284') + sub('人均观看时长', '3分20秒')), online],
  ['小指标是时长，拆开写', card('实时在线人数', div('1,284') + div(span('人均观看时长'), '<b>3</b>分<b>20</b>秒')), online],
  ['小指标带正号', card('实时在线人数', div('1,284') + sub('进入人数', '+56')), online],
  ['小指标带负号', card('实时在线人数', div('1,284') + sub('离开人数', '-20')), online],
  ['小指标是负的金额', card('成交金额', div('¥12,345') + sub('退款金额', '-¥200')), gmv],
  ['小指标的比率没写百分号', card('成交金额', div('¥12,345') + sub('退款率', '0')), gmv],
  ['小指标数在前，带正号', card('实时在线人数', div('1,284') + subTail('+56', '进入人数')), online],
  ['小指标带正号，旁边的卡片名字认不出来', div(card('实时在线人数', div('1,284') + sub('进入人数', '+56')), fans), online],
  ['小指标是负的金额，旁边是 GPM', div(card('成交金额', div('¥12,345') + sub('退款金额', '-¥200')), card('GPM', '¥800')), gmv],
  ['涨幅的词写在后面，再跟着小指标', card('成交订单数', div('61') + div('+3 较昨日') + subTail('56', '成交人数')), orders],
  // 刚开播，都是一位数
  ...Array.from({ length: 10 }, (_, n): Card => [`${n} 单，小指标数在前`, card('成交订单数', div(String(n)) + subTail('3', '成交人数')), { orderCount: n }]),
  ['一位数，标签写在容器里', '<section>成交订单数<div><b>5</b><i>3</i><span>成交人数</span></div></section>', { orderCount: 5 }],
  ['一位数，几个元素一样', card('成交订单数', span('5') + span('3') + span('成交人数')), { orderCount: 5 }],
  ['一位数，旁边是没写正负的变化', card('成交订单数', div('5') + div('<svg></svg><b>3</b><small>较昨日</small>')), { orderCount: 5 }],
  ['点击次数一位数，不能读成点击人数', card('商品点击次数', div('8') + subTail('6', '商品点击人数')), { productClicks: 8 }],
  // 对比词自己没有数
  ...['较昨日 持平', '较昨日 无变化', '目标 未设置', '较上场'].map((text): Card => [`“${text}”排在数值前面`, card('成交订单数', text, '61'), orders]),
  ['“较昨日 持平”拆开，旁边的卡片有数', div(card('成交订单数', span('较昨日') + span('持平'), '61'), fans), orders],
  ['“较昨日 持平”，标签写在容器里', '<section>成交订单数<em>较昨日 持平</em><strong>61</strong></section>', orders],
  ['平铺，中间有个“对比”按钮', div(span('成交金额'), '<button>对比</button>', '<b>¥12,345</b>'), gmv],
  ['数值前面只有一个箭头', card('成交订单数', '<i>↑</i><b>61</b>'), orders],
  ['数值前面只有箭头，后面有名字认不出来的小指标', card('成交订单数', '↑', '61', sub('转粉', '12')), orders],
  ['“环比”后面是图标', card('成交订单数', '<span>环比</span><svg></svg><b>61</b>'), orders],
  ['跌幅的负号拆开写', card('成交订单数', '<span>-</span><span>12%</span>', '61'), orders],
  ['数值、“--”、标签', div(div('61'), div('--'), div('成交订单数')), orders],
  ['数值在前，标题行右边是“--”', div(div('61'), div(span('成交订单数'), span('--'))), orders],
  // 单位是“人次”
  ['人次，一段文字', card('商品点击次数', '3,716 人次'), { productClicks: 3716 }],
  ['人次单独一个元素', card('商品点击次数', '<b>3,716</b><small>人次</small>'), { productClicks: 3716 }],
  ['人次，平铺', div(span('实时观看人数'), '<b>1,284</b>', span('人次')), online],
  ['万人次', card('商品点击次数', '<b>9.8万</b><small>人次</small>'), { productClicks: 98000 }],
  // 对主数字的说明，看着像指标名
  ...['高于同行均值', '已达历史峰值', '已扣退款人数'].map((text): Card => [`数值块里有“${text}”`, card('实时在线人数', `<b>1,284</b><small>${text}</small>`), online]),
  // 平铺，数在前，后一个指标的名字认不出来
  ['平铺，数在前，带对比，后面是“转粉”', div('<b>61</b>', span('成交订单数'), '<em>较昨日 +3</em>', '<b>56</b>', span('转粉')), orders],
  ['平铺，数在前，带对比，后面是“新增粉丝”', div(div('61'), div('成交订单数'), div('较昨日 +3'), div('56'), div('新增粉丝')), orders],
  // 空的元素是图标，不是没画出来的数值
  ['标签前面是圆点', div('<div class="point"></div>', div('成交订单数'), div('61')), orders],
  ['标签后面是空的图标', div(div('成交订单数', '<span class="tip-icon"></span>'), div('<em>全店</em><b>61</b>')), orders],
  ['标签后面是看不出用途的空元素', div(div('成交订单数', '<div class="x1"></div>'), div('61')), orders],
  // 件数在没有单数时顶上；趋势图的选项不算有单数
  ['成交件数，趋势图上有“成交订单数”选项', div(card('成交件数', '61'), option('成交订单数'), option('成交人数')), orders],
  ['数值块里有“含预售金额”的说明', card('成交金额', '<b>¥12,345</b><small>含预售金额</small>'), gmv],
  // 数值拆开
  ['货币符号单独一个 span', card('成交金额', '<span>¥</span><span>12,345</span>'), gmv],
  ['货币符号和数值平铺', div(span('成交金额'), span('¥'), span('12,345')), gmv],
  ['货币符号后面有空格', card('成交金额', '¥ 12,345 较昨日 +3%'), gmv],
  ['单位单独一个 span', card('成交金额', '<span>¥</span><span>1.2</span><span>万</span>'), { gmvYuan: 12000 }],
  ['数字后面带单位', card('成交订单数', '61单'), orders],
  ['单位和数字隔开', card('成交订单数', '<b>61</b> <small>单</small>'), orders],
  ['逗号单独一个 span', card('在线人数', '<span>1</span><span>,</span><span>284</span>'), online],
  ['一位一个 span', card('在线人数', [...'1,284'].map(span).join('')), online],
  ['一位一个 div', card('在线人数', [...'1,284'].map((c) => div(c)).join('')), online],
  // 滚动数字
  ['滚动数字组件停住', card('在线人数', odometer('1,284')), online],
  ['滚动数字组件，带货币符号', card('成交金额', span('¥') + odometer('12,345')), gmv],
  ['滚动列只露出当前这一位', card('成交订单数', `${span('6')}<span ${HIDDEN}>7</span>${span('1')}<span ${HIDDEN}>2</span>`), orders],
  // 干扰项
  ['藏起来的卡片', div(`<div hidden>${card('成交订单数', '999')}</div>`, card('成交订单数', '61')), orders],
  ['藏起来的旧数', card('成交订单数', `<span style="display: none">60</span><span>61</span>`), orders]
]

/** 旧版会读错的，还有自己没有数、不能拿旁边的数顶上的 */
const FIXED: Card[] = [
  // 自己的位置上是“-”
  ['“-”，旁边是成交人数', div(card('成交订单数', '-'), card('成交人数', '56')), undefined],
  ['“-”，旁边的卡片数在前', div(tail('56', '成交人数'), tail('-', '成交订单数')), undefined],
  ['“-”，旁边的卡片名字认不出来', div(card('成交订单数', '-'), card('新增粉丝', '56')), undefined],
  ['罗盘小卡是“-”', div(compass('成交订单数', '-'), compass('成交人数', '56'), compass('UV价值', '¥12')), undefined],
  ['“-”，标题包一层带问号', div(div(div(span('成交订单数'), '<i>?</i>'), div('-')), card('成交人数', '56')), undefined],
  ['“-”，下面昨日的数写成一串', card('成交订单数', '-', '昨日 206'), undefined],
  ['“-”，下面昨日的数拆开', card('成交订单数', '-', '<span>昨日</span><span>206</span>'), undefined],
  ['“-”和昨日的数在一个块里', card('成交订单数', '<b>-</b><small>昨日</small><small>206</small>'), undefined],
  ['“-”在前，后面是昨日的数', tail('-', '成交订单数', '<span>昨日</span><span>206</span>'), undefined],
  ['“-”，块里有小指标', card('成交订单数', '<div>-</div><div><span>成交人数</span><span>56</span></div>'), undefined],
  ['“-”在前，后面是近几场的均值', tail('-', '成交订单数', '<span>近7场均值</span><span>180</span>'), undefined],
  ['“-”，块里小指标带正号，旁边的卡片有数', div(card('成交订单数', div('-') + sub('成交人数', '+56')), fans), undefined],
  ['“-”在前，后面是“含退款 12”', tail('-', '成交订单数', '<span>含退款</span><span>12</span>'), undefined],
  ['“-”，前面是没写正负的变化', card('成交订单数', '<i>↑</i><b>3</b>', '-'), undefined],
  ['“-”，前面有个“对比”按钮，旁边的卡片有数', div(card('成交订单数', '<button>对比</button>', '-'), fans), undefined],
  ['平铺，“-”在前，后面是“转粉”', div('<b>-</b>', span('成交订单数'), '<b>56</b>', span('转粉')), undefined],
  ['“-”在前，后面的说明带数', tail('-', '成交订单数', '<span>其中直播间</span><span>56</span>'), undefined],
  ['“¥--”', div(card('成交金额', '<span>¥</span><span>--</span>'), card('客单价', '¥200')), undefined],
  ['“--单”', div(card('成交订单数', '--单'), card('成交人数', '56')), undefined],
  ['dl 平铺，后一个有数', '<dl><dt>成交订单数</dt><dd>-</dd><dt>成交人数</dt><dd>56</dd></dl>', undefined],
  ['dl 平铺，前一个有数', '<dl><dt>成交人数</dt><dd>56</dd><dt>成交订单数</dt><dd>-</dd></dl>', undefined],
  ['dl 平铺，前一个的名字认不出来', '<dl><dt>新增粉丝</dt><dd>56</dd><dt>成交订单数</dt><dd>-</dd></dl>', undefined],
  ['平铺，标签在后，是“-”', div('<b>56</b>', span('成交人数'), '<b>-</b>', span('成交订单数')), undefined],
  ['标签写在容器里，是“暂无”', '<section>成交订单数<strong>暂无</strong><em>206</em></section>', undefined],
  // 还没画出来
  ['数值还没画出来', div(card('成交订单数', ''), card('成交人数', '56')), undefined],
  ['数值还没画出来，旁边的卡片数在前', div(tail('', '成交订单数'), tail('56', '成交人数')), undefined],
  ['数值还没画出来，旁边的卡片数在前，带昨日', div(tail('', '成交订单数'), tail('56', '成交人数', '<span>昨日</span><span>206</span>')), undefined],
  ['数值还没画出来，旁边的卡片是一串', div(card('成交订单数', ''), div('56 成交人数 昨日 206')), undefined],
  ['数值还没画出来，旁边是两张数在前的卡', div(tail('', '成交订单数'), div(tail('56', '成交人数'), tail('12', '退款人数'))), undefined],
  ['数值还没画出来，旁边的卡片带涨幅', div(tail('', '成交订单数'), tail('56', '成交人数', '+12%')), undefined],
  ['罗盘小卡还没画出来', div(compass('成交订单数', ''), compass('UV价值', '12'), compass('成交人数', '56')), undefined],
  ['dl 平铺，自己的还没画出来', '<dl><dt>成交人数</dt><dd>56</dd><dt>成交订单数</dt><dd></dd></dl>', undefined],
  ...[fans, card('转粉', '56'), tail('56', '新增粉丝'), tail('56', '成交人数', '+3')].flatMap((other, i): Card[] => [
    [`骨架，旁边的卡片名字认不出来 ${i + 1}`, div(card('成交订单数', '<i class="skeleton"></i>'), other), undefined],
    [`数在前的骨架，旁边的卡片名字认不出来 ${i + 1}`, div(tail('<i class="skeleton"></i>', '成交订单数'), other), undefined]
  ]),
  ['骨架，对比已经有了，旁边的卡片有数', div(card('成交订单数', '<div class="skeleton"></div><div>昨日 206</div>'), fans), undefined],
  ['骨架，标签写在容器里', div('<section>成交订单数<strong></strong></section>', '<section>新增粉丝<strong>56</strong></section>'), undefined],
  ['空的 span', div(div(span('成交订单数'), span('')), div(span('新增粉丝'), span('56'))), undefined],
  ['dl 平铺，自己的还没画出来，后一个名字认不出来', '<dl><dt>成交订单数</dt><dd></dd><dt>新增粉丝</dt><dd>56</dd></dl>', undefined],
  ['dl 平铺，自己的还没画出来，前一个名字认不出来', '<dl><dt>新增粉丝</dt><dd>56</dd><dt>成交订单数</dt><dd></dd></dl>', undefined],
  ['写着加载中', div(card('成交订单数', '加载中...'), card('新增粉丝', '56')), undefined],
  ['数值还没画出来，下面有近几场的均值', card('成交订单数', '', '<span>近7场均值</span><span>180</span>'), undefined],
  ['整屏都是骨架', div(...['实时在线人数', '成交订单数', '成交金额'].map((n) => card(n, '<i class="skeleton"></i>'))), undefined],
  // 滚到一半、整列数字
  ['滚动列把 0 到 9 全放在页面上', card('成交订单数', column('0123456789') + column('0123456789')), undefined],
  ['滚动列一列一段文字', card('成交订单数', span('0123456789') + span('0123456789')), undefined],
  ['滚到一半，逗号后面不止三位', card('在线人数', [...'1,28456'].map(span).join('')), undefined],
  ['滚到一半，旁边的卡片有数', div(card('在线人数', [...'1,28456'].map(span).join('')), card('新增粉丝', '56')), undefined],
  // 数在前的平铺，不能认到下一个指标的数
  ['平铺，数在前，几个大盘指标', div('<b>1,284</b>', span('实时在线'), '<b>61</b>', span('成交订单'), '<b>¥12,345</b>', span('成交金额')), { ...online, ...orders, ...gmv }],
  ['平铺，数在前，后面是别的指标', div('<b>61</b>', span('成交订单数'), '<b>56</b>', span('成交人数')), orders],
  ['平铺，数在前，带昨日的数', div('<b>1,284</b>', span('实时在线'), span('昨日'), span('206'), '<b>61</b>', span('成交订单')), { ...online, ...orders }],
  ['平铺，数在前，中间一个是“-”', div('<b>1,284</b>', span('实时在线'), '<b>-</b>', span('成交订单'), '<b>56</b>', span('成交人数')), online],
  // 用户支付金额跟成交金额不是一个数
  ['用户支付金额排在成交金额前面', div(card('用户支付金额', '¥11,000'), card('成交金额', '¥12,345')), gmv],
  ['用户支付金额排在成交金额后面', div(card('成交金额', '¥12,345'), card('直播间用户支付金额', '¥11,000')), gmv],
  ['成交金额暂时是“-”，不换成用户支付金额', div(card('成交金额', '-'), card('用户支付金额', '¥11,000')), undefined],
  ['成交金额写成一行，是“--”', div(div('成交金额：--'), div('用户支付金额：¥11,000')), undefined],
  ['成交金额写成一行，是“--”，没有冒号', div(div('成交金额 --'), card('用户支付金额', '¥11,000')), undefined],
  ['成交金额还没画出来，不换成用户支付金额', div(card('成交金额', ''), card('用户支付金额', '¥11,000')), undefined],
  ['成交订单数写成一行，是“--”，不换成件数', div(div('成交订单数：--'), div('成交件数：70')), undefined],
  ['都写成一行', div(div('用户支付金额：¥11,000'), div('成交金额：¥12,345')), gmv],
  ['趋势图上有“成交金额”选项，照样用用户支付金额', div(compass('用户支付金额', '¥11,000')) + div(option('成交金额'), option('在线人数'), option('成交人数')), { gmvYuan: 11000 }],
  ['趋势图的选项在前面，圆点没有名字', div('<div><div></div><span>成交金额</span></div>', '<div><div></div><span>成交人数</span></div>') + card('用户支付金额', '¥11,000'), { gmvYuan: 11000 }],
  ['只有用户支付金额', card('用户支付金额', '¥11,000'), { gmvYuan: 11000 }],
  // 其他
  ['数值在前，下面是昨日的数', tail('61', '成交订单数', '<span>昨日</span><span>206</span>'), orders],
  ['两个数紧挨着，不能连成一个', card('成交订单数', '<div>61</div><div>206</div>'), orders],
  ['平铺，标签后面有图标', div(span('实时在线'), '<i>?</i>', '<b>1,284</b>', span('成交订单'), '<i>?</i>', '<b>61</b>'), { ...online, ...orders }],
  ['平铺，数在前，后面是“新增粉丝”', div(div('61'), div('成交订单数'), div('56'), div('新增粉丝')), orders],
  ['没写正负的变化排在数值前面', card('成交订单数', '<span>较昨日</span><span>↑</span><span>3</span>', '61'), orders],
  ['没写正负的变化在标题行右边', div(div(span('成交订单数'), span('↑'), span('3')), div('61')), orders],
  ['目标排在数值前面', card('成交订单数', sub('目标值', '10,000'), '61'), orders],
  ['几分钟前更新', card('成交订单数', '3 分钟前更新', '61'), orders],
  ['标签下面是商品表', div(div('成交金额'), '<div class="table-wrapper"><table><tr><td>1</td><td>88</td></tr></table></div>'), undefined],
  ['标签下面是图表', div(div('成交金额'), '<div><svg><text>100</text><text>200</text></svg></div>'), undefined]
]

describe('大盘指标卡对照表', () => {
  const doc = (html: string): Document => new JSDOM(`<!doctype html><body>${html}</body>`).window.document

  it.each(KEEP)('照常读：%s', (_name, html, expected) => expect(readScreenOverview(doc(html))).toEqual(expected))
  it.each(FIXED)('不再读错：%s', (_name, html, expected) => expect(readScreenOverview(doc(html))).toEqual(expected))

  it.each([
    ['正数', ['9.8万', '56', '¥200', '800']],
    ['带正负号、时长', ['+56', '-20', '-¥200', '3分20秒']]
  ])('一整屏都带小指标（%s）：四项全读到；旁边小卡片加载失败时，不会因为读不到大盘就把整页当成打不开', (_name, values) => {
    const cards = div(
      card('实时在线人数', div('1,284') + sub('进入人数', values[0]!)),
      card('成交订单数', div('61') + sub('成交人数', values[1]!)),
      card('成交金额', div('¥12,345') + sub('退款金额', values[2]!)),
      card('商品点击次数', div('3,716') + sub('人均停留时长', values[3]!))
    )
    const sample = readLiveScreenSample(doc(cards + div('流量来源 加载失败 重新加载')), 1000)
    expect(sample.overview).toEqual({ ...online, ...orders, ...gmv, productClicks: 3716 })
    expect(sample.blocked).toBeUndefined()
  })
})
