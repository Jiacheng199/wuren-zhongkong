import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'
import {
  detectScreenBlocked,
  detectScreenEmpty,
  detectScreenTab,
  extractRecommendTags,
  findShopLiveScreenHref,
  isBlankScreenDocument,
  matchOverviewMetricKey,
  matchScreenColumn,
  normalizeHeaderText,
  parseProductTitleCell,
  parseScreenMoney,
  parseScreenNumber,
  parseScreenPercent,
  readLiveScreenSample,
  readScreenOverview
} from './reader'

function makeDoc(html: string): Document {
  return new JSDOM(`<!doctype html><html lang="zh-CN"><body>${html}</body></html>`).window.document
}

describe('screen/reader 纯只读解析辅助函数', () => {
  it('normalizeHeaderText 与 matchScreenColumn 正确区分点击率与点击-成交转化率及排除干扰列', () => {
    expect(normalizeHeaderText('曝光—点击 转化率')).toBe('曝光-点击转化率')
    expect(normalizeHeaderText('点击－成交\n转化率')).toBe('点击-成交转化率')

    expect(matchScreenColumn('序号')).toBe('index')
    expect(matchScreenColumn('排序')).toBeUndefined()
    expect(matchScreenColumn('商品信息')).toBe('product')
    expect(matchScreenColumn('商品')).toBe('product')
    expect(matchScreenColumn('推荐原因')).toBe('recommend')
    expect(matchScreenColumn('库存')).toBe('stock')
    expect(matchScreenColumn('活动库存')).toBeUndefined()
    expect(matchScreenColumn('近5分钟商品点击次数')).toBe('clicks5m')
    expect(matchScreenColumn('近 5 分钟点击')).toBe('clicks5m')
    expect(matchScreenColumn('曝光-点击转化率')).toBe('clickRate')
    expect(matchScreenColumn('曝光—点击转化率')).toBe('clickRate')
    expect(matchScreenColumn('商品点击率')).toBe('clickRate')
    expect(matchScreenColumn('点击率')).toBe('clickRate')
    // 绝不能把点击-成交转化率误识别成点击率
    expect(matchScreenColumn('点击-成交转化率')).toBe('clickConvertRate')
    expect(matchScreenColumn('点击—成交转化率')).toBe('clickConvertRate')
    expect(matchScreenColumn('商品点击成交率')).toBe('clickConvertRate')
    expect(matchScreenColumn('曝光-成交转化率')).toBe('exposureConvertRate')
    expect(matchScreenColumn('累计成交金额')).toBe('gmv')
    expect(matchScreenColumn('成交金额')).toBe('gmv')
    expect(matchScreenColumn('分钟最高成交金额')).toBeUndefined()
    expect(matchScreenColumn('近5分钟成交金额')).toBeUndefined()
    expect(matchScreenColumn('操作')).toBe('action')
  })

  it('数值/百分比/金额解析：占位符返回 undefined，绝不误算为 0，支持千分位/万/货币符号', () => {
    for (const empty of ['', ' ', '-', '--', '—', '暂无', '暂无数据', '--%']) {
      expect(parseScreenNumber(empty)).toBeUndefined()
      expect(parseScreenPercent(empty)).toBeUndefined()
      expect(parseScreenMoney(empty)).toBeUndefined()
    }

    expect(parseScreenNumber('0')).toBe(0)
    expect(parseScreenNumber('1,234')).toBe(1234)
    expect(parseScreenNumber('1.2万')).toBe(12000)
    expect(parseScreenNumber('2.5w')).toBe(25000)

    expect(parseScreenPercent('0%')).toBe(0)
    expect(parseScreenPercent('0.62%')).toBe(0.62)
    expect(parseScreenPercent('12.5％')).toBe(12.5)
    expect(parseScreenPercent('3.45')).toBe(3.45)

    expect(parseScreenMoney('¥0.00')).toBe(0)
    expect(parseScreenMoney('¥12,345.67')).toBe(12345.67)
    expect(parseScreenMoney('￥1.2万')).toBe(12000)
  })

  it('parseProductTitleCell 剥离尾部讲解次数并保留干净标题', () => {
    expect(parseProductTitleCell('透气百搭小白鞋 女款 讲解 3 次')).toEqual({
      title: '透气百搭小白鞋 女款',
      explainCount: 3
    })
    expect(parseProductTitleCell('夏季真丝连衣裙讲解12次')).toEqual({
      title: '夏季真丝连衣裙',
      explainCount: 12
    })
    expect(parseProductTitleCell('纯棉基础款 T 恤')).toEqual({
      title: '纯棉基础款 T 恤'
    })
  })

  it('extractRecommendTags 抽取并去重推荐标签', () => {
    expect(extractRecommendTags('推荐引流 推荐转化 推荐引流')).toEqual(['推荐引流', '推荐转化'])
    expect(extractRecommendTags('推荐留存推荐转化')).toEqual(['推荐留存', '推荐转化'])
    expect(extractRecommendTags('-')).toEqual([])
  })
})

describe('readLiveScreenSample DOM 结构适配与只读采集', () => {
  it('标准 table：完整解析各列、千分位/万/破折号非零、正在讲解与跳过无效行', () => {
    const doc = makeDoc(`
      <div class="tabs">
        <button role="tab" aria-selected="true">当前购物车商品</button>
        <button role="tab" aria-selected="false">商品推荐</button>
      </div>
      <table>
        <thead>
          <tr>
            <th>序号</th>
            <th>商品信息</th>
            <th>库存</th>
            <th>活动库存</th>
            <th>近5分钟商品点击次数</th>
            <th>曝光—点击转化率</th>
            <th>点击-成交转化率</th>
            <th>曝光-成交转化率</th>
            <th>累计成交金额</th>
            <th>分钟最高成交金额</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr class="ant-table-measure-row"><td>1</td><td>测量行</td><td>10</td><td>5</td><td>99</td><td>50%</td><td>10%</td><td>5%</td><td>¥100</td><td>¥50</td><td>讲解</td></tr>
          <tr style="display: none"><td>99</td><td>隐藏行</td><td>10</td><td>5</td><td>99</td><td>50%</td><td>10%</td><td>5%</td><td>¥100</td><td>¥50</td><td>讲解</td></tr>
          <tr aria-hidden="true"><td>98</td><td>不可见行</td><td>10</td><td>5</td><td>99</td><td>50%</td><td>10%</td><td>5%</td><td>¥100</td><td>¥50</td><td>讲解</td></tr>
          <tr><td>合计</td><td>汇总</td><td>-</td><td>-</td><td>200</td><td>-</td><td>-</td><td>-</td><td>-</td><td>-</td><td>-</td></tr>
          <tr><td>0</td><td>非法序号零</td><td>10</td><td>5</td><td>20</td><td>10%</td><td>2%</td><td>1%</td><td>¥100</td><td>¥10</td><td>讲解</td></tr>
          <tr>
            <td>1</td>
            <td><div>透气百搭小白鞋</div><div>讲解 3 次</div></td>
            <td>1,200</td>
            <td>50</td>
            <td>19</td>
            <td>12.5%</td>
            <td>3.45%</td>
            <td>0.62%</td>
            <td>¥1.2万</td>
            <td>¥9,999</td>
            <td><button>取消讲解</button></td>
          </tr>
          <tr data-explaining="true">
            <td>2</td>
            <td>冰丝防晒衣 讲解0次</td>
            <td>-</td>
            <td>20</td>
            <td>1.2万</td>
            <td>--</td>
            <td>暂无</td>
            <td>0.45%</td>
            <td>￥3,450.50</td>
            <td>¥100</td>
            <td><button>讲解</button></td>
          </tr>
          <tr>
            <td>3</td>
            <td>基础白T</td>
            <td>0</td>
            <td>0</td>
            <td>0</td>
            <td>0%</td>
            <td>0%</td>
            <td>0%</td>
            <td>¥0</td>
            <td>¥0</td>
            <td><button>讲解</button></td>
          </tr>
        </tbody>
      </table>
    `)

    const sample = readLiveScreenSample(doc, 123456)
    expect(sample.at).toBe(123456)
    expect(sample.tab).toBe('cart')
    expect(sample.blocked).toBeUndefined()
    expect(sample.explicitlyEmpty).toBeUndefined()
    expect(sample.columns).toEqual({
      hasClicks5m: true,
      hasClickRate: true,
      hasClickConvertRate: true,
      hasExposureConvertRate: true
    })
    expect(sample.rows).toEqual([
      {
        cartIndex: 1,
        title: '透气百搭小白鞋',
        explaining: true,
        explainCount: 3,
        stock: 1200,
        clicks5m: 19,
        clickRatePct: 12.5,
        clickConvertRatePct: 3.45,
        exposureConvertRatePct: 0.62,
        gmvYuan: 12000
      },
      {
        cartIndex: 2,
        title: '冰丝防晒衣',
        explaining: true,
        explainCount: 0,
        clicks5m: 12000,
        exposureConvertRatePct: 0.45,
        gmvYuan: 3450.5
      },
      {
        cartIndex: 3,
        title: '基础白T',
        stock: 0,
        clicks5m: 0,
        clickRatePct: 0,
        clickConvertRatePct: 0,
        exposureConvertRatePct: 0,
        gmvYuan: 0
      }
    ])
  })

  it('分体 header + body 表格（.arco-table-header / .arco-table-body）与商品推荐子标签', () => {
    const doc = makeDoc(`
      <div class="nav">
        <span class="tab">当前购物车商品</span>
        <span class="tab tab-active">商品推荐</span>
      </div>
      <div class="arco-table">
        <div class="arco-table-header">
          <table>
            <thead>
              <tr>
                <th>序号</th>
                <th>商品信息</th>
                <th>推荐原因</th>
                <th>近5分钟点击</th>
                <th>曝光-成交转化率</th>
              </tr>
            </thead>
          </table>
        </div>
        <div class="arco-table-body">
          <table>
            <tbody>
              <tr>
                <td>5</td>
                <td>显瘦高腰牛仔裤</td>
                <td><span>推荐引流</span><span>推荐转化</span><span>推荐引流</span></td>
                <td>28</td>
                <td>0.85%</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    `)

    const sample = readLiveScreenSample(doc, 2000)
    expect(sample.tab).toBe('recommend')
    expect(sample.columns).toEqual({
      hasClicks5m: true,
      hasClickRate: false,
      hasClickConvertRate: false,
      hasExposureConvertRate: true
    })
    expect(sample.rows).toEqual([
      {
        cartIndex: 5,
        title: '显瘦高腰牛仔裤',
        clicks5m: 28,
        exposureConvertRatePct: 0.85,
        recommendTags: ['推荐引流', '推荐转化']
      }
    ])
  })

  it('固定列与滚动主体拆表：按 cartIndex 与 data-row-key 去重合并非 undefined 字段', () => {
    const doc = makeDoc(`
      <div class="ant-table">
        <div class="ant-table-fixed-left">
          <div class="ant-table-header">
            <table><thead><tr><th>序号</th><th>商品信息</th></tr></thead></table>
          </div>
          <div class="ant-table-body">
            <table>
              <tbody>
                <tr data-row-key="p-1"><td>1</td><td>云朵凉拖 讲解 2 次</td></tr>
                <tr data-row-key="p-2"><td>2</td><td>纯棉防臭袜</td></tr>
              </tbody>
            </table>
          </div>
        </div>
        <div class="ant-table-scroll">
          <div class="ant-table-header">
            <table><thead><tr><th>序号</th><th>近5分钟商品点击次数</th><th>商品点击率</th><th>点击-成交转化率</th></tr></thead></table>
          </div>
          <div class="ant-table-body">
            <table>
              <tbody>
                <tr data-row-key="p-1"><td>1</td><td>32</td><td>14.2%</td><td>4.1%</td></tr>
                <tr data-row-key="p-2"><td>2</td><td>11</td><td>8.5%</td><td>1.2%</td></tr>
              </tbody>
            </table>
          </div>
        </div>
        <div class="ant-table-fixed-right">
          <div class="ant-table-header">
            <table><thead><tr><th>操作</th></tr></thead></table>
          </div>
          <div class="ant-table-body">
            <table>
              <tbody>
                <tr data-row-key="p-1"><td><button>取消讲解</button></td></tr>
                <tr data-row-key="p-2"><td><button>讲解</button></td></tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    `)

    const sample = readLiveScreenSample(doc, 3000)
    expect(sample.tab).toBe('cart')
    expect(sample.rows).toEqual([
      {
        cartIndex: 1,
        title: '云朵凉拖',
        explaining: true,
        explainCount: 2,
        clicks5m: 32,
        clickRatePct: 14.2,
        clickConvertRatePct: 4.1
      },
      {
        cartIndex: 2,
        title: '纯棉防臭袜',
        clicks5m: 11,
        clickRatePct: 8.5,
        clickConvertRatePct: 1.2
      }
    ])
  })

  it('ARIA role="table" 与推荐原因列兜底识别 tab=recommend', () => {
    const doc = makeDoc(`
      <div role="table">
        <div role="row">
          <div role="columnheader">序号</div>
          <div role="columnheader">商品信息</div>
          <div role="columnheader">推荐原因</div>
          <div role="columnheader">近5分钟点击</div>
        </div>
        <div role="row">
          <div role="cell">7</div>
          <div role="cell">防滑瑜伽垫 讲解中</div>
          <div role="cell">推荐留存</div>
          <div role="cell">16</div>
        </div>
      </div>
    `)

    const sample = readLiveScreenSample(doc, 4000)
    expect(sample.tab).toBe('recommend')
    expect(sample.rows).toEqual([
      {
        cartIndex: 7,
        title: '防滑瑜伽垫 讲解中',
        explaining: true,
        clicks5m: 16,
        recommendTags: ['推荐留存']
      }
    ])
  })

  it('弹窗遮挡与登录失效只读检测：仅返回布尔值 blocked，隐藏弹窗不误报', () => {
    const hiddenModalDoc = makeDoc(`
      <div class="auxo-modal-wrap" style="display: none">
        <div role="dialog">检测到您长时间未操作，已触发保护机制，点击恢复</div>
      </div>
    `)
    expect(detectScreenBlocked(hiddenModalDoc)).toBe(false)

    const visibleIdleModalDoc = makeDoc(`
      <div class="arco-modal-wrapper">
        <div role="dialog">检测到您长时间未操作，系统已启动保护机制，请点击恢复查看</div>
      </div>
    `)
    const idleSample = readLiveScreenSample(visibleIdleModalDoc, 5000)
    expect(idleSample.blocked).toBe(true)
    expect(JSON.stringify(idleSample)).not.toContain('检测到您长时间未操作')

    const loginDoc = makeDoc(`<div class="login-box">登录已失效，请使用抖音 App 扫码登录</div>`)
    expect(detectScreenBlocked(loginDoc)).toBe(true)
    expect(readLiveScreenSample(loginDoc, 6000).blocked).toBe(true)
  })

  it('空表检测：有空提示且无商品行时返回 explicitlyEmpty=true，有行时不误报', () => {
    const emptyDoc = makeDoc(`
      <table>
        <thead><tr><th>序号</th><th>商品信息</th><th>近5分钟商品点击</th></tr></thead>
        <tbody><tr class="ant-table-placeholder"><td colspan="3">暂未查询到符合条件的商品</td></tr></tbody>
      </table>
    `)
    expect(detectScreenEmpty(emptyDoc)).toBe(true)
    const sample = readLiveScreenSample(emptyDoc, 7000)
    expect(sample.explicitlyEmpty).toBe(true)
    expect(sample.rows).toEqual([])
    expect(sample.columns.hasClicks5m).toBe(true)

    const nonEmptyDoc = makeDoc(`
      <div>图表区：暂无数据</div>
      <table>
        <thead><tr><th>序号</th><th>商品信息</th><th>近5分钟商品点击</th></tr></thead>
        <tbody><tr><td>1</td><td>爆款卫衣</td><td>12</td></tr></tbody>
      </table>
    `)
    const nonEmptySample = readLiveScreenSample(nonEmptyDoc, 8000)
    expect(nonEmptySample.rows).toHaveLength(1)
    expect(nonEmptySample.explicitlyEmpty).toBeUndefined()
  })

  it('RD-0074：兼容新版“全部商品”标签、商家版无独立序号列（商品信息内嵌角标）、带环比副文本指标列及 DIV 虚拟表', () => {
    // 1. 新版“全部商品”空表：识别为 cart 而非 unknown（避免控制台误提示“请切到商品页”）
    const newEmptyDoc = makeDoc(`
      <div class="tabs">
        <div role="tab" aria-selected="true">全部商品</div>
        <div role="tab" aria-selected="false">直播间订单</div>
      </div>
      <div>暂未查询到符合条件的商品</div>
    `)
    const newEmpty = readLiveScreenSample(newEmptyDoc, 9000)
    expect(newEmpty.tab).toBe('cart')
    expect(newEmpty.explicitlyEmpty).toBe(true)

    // 2. 商家版 / 新版：无独立“序号”列（序号在商品信息角标中）、指标格含环比副文本、“讲解成交”列
    const shopDoc = makeDoc(`
      <div class="tabs">
        <button role="tab" aria-selected="true">全部商品</button>
      </div>
      <table>
        <thead>
          <tr>
            <th>商品信息</th>
            <th>商品点击次数(近5分钟)</th>
            <th>商品曝光-点击率</th>
            <th>点击成交率</th>
            <th>讲解成交</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td><span class="goods-index-badge">5</span><div>德训复古男鞋 讲解 2 次</div></td>
            <td><div>24</div><div>较上5分 +6</div></td>
            <td><div>11.8%</div><div>↑1.2%</div></td>
            <td><div>3.5%</div><div>环比+0.4%</div></td>
            <td><div>¥409</div><div>环比+20%</div></td>
          </tr>
          <tr>
            <td><div>12 胎甩牛皮短靴</div></td>
            <td>9 +2</td>
            <td>8.4% ↑0.5%</td>
            <td>2.1%</td>
            <td>¥1,299</td>
          </tr>
        </tbody>
      </table>
    `)
    const shopSample = readLiveScreenSample(shopDoc, 9100)
    expect(shopSample.tab).toBe('cart')
    expect(shopSample.columns).toEqual({
      hasClicks5m: true,
      hasClickRate: true,
      hasClickConvertRate: true,
      hasExposureConvertRate: false
    })
    expect(shopSample.rows).toEqual([
      {
        cartIndex: 5,
        title: '德训复古男鞋',
        explainCount: 2,
        clicks5m: 24,
        clickRatePct: 11.8,
        clickConvertRatePct: 3.5,
        gmvYuan: 409
      },
      {
        cartIndex: 12,
        title: '胎甩牛皮短靴',
        clicks5m: 9,
        clickRatePct: 8.4,
        clickConvertRatePct: 2.1,
        gmvYuan: 1299
      }
    ])

    // 3. DIV 虚拟列表表格（非 table / 非 role=table）
    const divTableDoc = makeDoc(`
      <div class="compass-table-container">
        <div class="compass-table-header">
          <div class="header-cell">序号</div>
          <div class="header-cell">商品信息</div>
          <div class="header-cell">近5分钟点击</div>
          <div class="header-cell">曝光-成交转化率</div>
        </div>
        <div class="compass-table-body">
          <div class="compass-table-row">
            <div>3</div>
            <div>围缝套脚休闲鞋</div>
            <div>15</div>
            <div>1.45%</div>
          </div>
        </div>
      </div>
    `)
    const divSample = readLiveScreenSample(divTableDoc, 9200)
    expect(divSample.tab).toBe('cart')
    expect(divSample.rows).toEqual([
      {
        cartIndex: 3,
        title: '围缝套脚休闲鞋',
        clicks5m: 15,
        exposureConvertRatePct: 1.45
      }
    ])
  })

  it('RD-0075：细分识别身份不符（roleMismatch）、待登录（loginRequired）、加载失败（loadFailed）与保护弹窗（modal）', () => {
    const roleDoc = makeDoc(`
      <div class="arco-modal-wrapper">
        <div role="dialog">
          <h3>当前账号类型不支持访问直播大屏</h3>
          <p>身份不符，商家请访问罗盘·经营版大屏，达人请访问罗盘·达人版大屏</p>
          <button>返回首页</button>
        </div>
      </div>
    `)
    expect(readLiveScreenSample(roleDoc, 9300)).toMatchObject({
      blocked: true,
      blockedReason: 'roleMismatch',
      rows: []
    })

    const loginDoc = makeDoc(`
      <div>
        <h2>抖店商家登录</h2>
        <button>手机验证码登录</button>
      </div>
    `)
    expect(readLiveScreenSample(loginDoc, 9301)).toMatchObject({
      blocked: true,
      blockedReason: 'loginRequired',
      rows: []
    })

    const loadFailDoc = makeDoc(`
      <div>
        <div>收支概况</div>
        <div>加载失败</div>
        <button>重新加载</button>
      </div>
    `)
    expect(readLiveScreenSample(loadFailDoc, 9302)).toMatchObject({
      blocked: true,
      blockedReason: 'loadFailed',
      rows: []
    })

    // 已有有效商品行时，旁侧小卡片出现“加载失败 重新加载”不应误阻断提词屏榜单
    const partialLoadFailWithRows = makeDoc(`
      <div>
        <div>收支概况 加载失败 重新加载</div>
        <table>
          <thead><tr><th>序号</th><th>商品信息</th><th>近5分钟商品点击次数</th></tr></thead>
          <tbody><tr><td>8</td><td>复古小黑鞋</td><td>19</td></tr></tbody>
        </table>
      </div>
    `)
    const withRows = readLiveScreenSample(partialLoadFailWithRows, 9303)
    expect(withRows.blocked).toBeUndefined()
    expect(withRows.blockedReason).toBeUndefined()
    expect(withRows.rows).toHaveLength(1)
  })

  it('RD-0078：全空白 DOM、空壳骨架表、非激活 class（inactive/interactive/unselected）绝不误判为 tab=cart', () => {
    // 1. 完全空白页面或仅空 #root / script / 隐藏元素
    for (const html of [
      '',
      '   ',
      '<div id="root"></div>',
      '<script>window.__boot = 1</script><style>body{background:#fff}</style><div id="app"></div>',
      '<div style="opacity: 0"><span class="active">当前购物车商品</span></div>'
    ]) {
      const blankDoc = makeDoc(html)
      expect(isBlankScreenDocument(blankDoc)).toBe(true)
      const sample = readLiveScreenSample(blankDoc, 9400)
      expect(sample.tab).toBe('unknown')
      expect(sample.rows).toEqual([])
      expect(sample.blocked).toBeUndefined()
      expect(sample.columns).toEqual({
        hasClicks5m: false,
        hasClickRate: false,
        hasClickConvertRate: false,
        hasExposureConvertRate: false
      })
    }

    // 2. inactive / interactive / unselected / aria-selected="false" 不能误判为已激活商品标签
    const inactiveDoc = makeDoc(`
      <div class="interactive-panel">
        <div class="tab-inactive">当前购物车商品</div>
        <div class="tab-unselected">全部商品</div>
        <button role="tab" class="active" aria-selected="false">直播间商品</button>
        <div data-active="false" class="selected">挂车商品</div>
      </div>
    `)
    expect(isBlankScreenDocument(inactiveDoc)).toBe(false)
    expect(detectScreenTab(inactiveDoc, false, false, false)).toBe('unknown')
    expect(readLiveScreenSample(inactiveDoc, 9401).tab).toBe('unknown')

    // 3. 空骨架表（仅有“序号+商品信息”且无任何点击/转化指标列、无商品行、无 explicitlyEmpty）绝不误判为 cart
    const skeletonTableDoc = makeDoc(`
      <table>
        <thead><tr><th>序号</th><th>商品信息</th></tr></thead>
        <tbody></tbody>
      </table>
    `)
    const skeletonSample = readLiveScreenSample(skeletonTableDoc, 9402)
    expect(skeletonSample.tab).toBe('unknown')
    expect(skeletonSample.rows).toEqual([])

    // 4. 罗盘风控/网络异常页（无商品行 + 稍后重试/点击重试）准确识别为 loadFailed
    const riskDoc = makeDoc(`
      <div class="error-page">
        <p>当前环境存在风险，请稍后重试</p>
      </div>
    `)
    expect(readLiveScreenSample(riskDoc, 9403)).toMatchObject({
      tab: 'unknown',
      blocked: true,
      blockedReason: 'loadFailed',
      rows: []
    })
  })

  it('RD-0082：readScreenOverview 从 mock/zhongkong/screen.html 与真实罗盘卡片提取大盘概况，严格排除表格与干扰项', () => {
    // 1. 直接解析仓库内的离线模拟页 mock/zhongkong/screen.html
    const mockHtml = readFileSync(join(__dirname, '../../../mock/zhongkong/screen.html'), 'utf-8')
    const mockDom = new JSDOM(mockHtml, { runScripts: 'dangerously' })
    const mockSample = readLiveScreenSample(mockDom.window.document, 10_000)
    expect(mockSample.overview).toEqual({
      onlineCount: 1284,
      productClicks: 3716,
      orderCount: 206
    })
    // 商品表中的累计成交金额绝不会被误当全直播间大盘 gmvYuan
    expect(mockSample.overview?.gmvYuan).toBeUndefined()
    expect(mockSample.rows.length).toBeGreaterThanOrEqual(6)

    // 2. 模拟真实抖音罗盘卡片（含千分位、¥、万/w 单位、嵌套标签、数值在前、隐藏卡片、干扰指标与商品表）
    const compassDoc = makeDoc(`
      <div class="overview-grid">
        <div class="kpi-card">
          <div class="kpi-header"><span>实时在线</span><i class="help">?</i></div>
          <div class="kpi-val">2,450</div>
          <div class="kpi-sub">较上分 +8%</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">累计观看人数</div>
          <div class="kpi-val">98,000</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">人均观看时长</div>
          <div class="kpi-val">185</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">累计商品点击次数</div>
          <div class="kpi-val">1.35万</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-val">418单</div>
          <div class="kpi-label">有效订单数</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">累计成交金额（元）</div>
          <div class="kpi-val"><span>¥</span><span>12.8万</span></div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">分钟最高成交金额</div>
          <div class="kpi-val">¥99,999</div>
        </div>
        <div class="kpi-card" style="display: none">
          <div class="kpi-label">在线人数</div>
          <div class="kpi-val">999,999</div>
        </div>
      </div>
      <table>
        <thead>
          <tr><th>序号</th><th>商品信息</th><th>近5分钟商品点击次数</th><th>累计成交金额</th></tr>
        </thead>
        <tbody>
          <tr><td>1</td><td>单品A</td><td>55</td><td>¥88,888</td></tr>
        </tbody>
      </table>
    `)
    const compassSample = readLiveScreenSample(compassDoc, 10_100)
    expect(compassSample.overview).toEqual({
      onlineCount: 2450,
      productClicks: 13500,
      orderCount: 418,
      gmvYuan: 128000
    })

    // 3. 仅有商品表（含“累计成交金额”“近5分钟商品点击次数”）或 ARIA/DIV 虚拟表，无表外大盘卡 → overview 必须为 undefined
    const tableOnlyDoc = makeDoc(`
      <div role="table">
        <div role="row">
          <div role="columnheader">序号</div>
          <div role="columnheader">商品信息</div>
          <div role="columnheader">商品点击</div>
          <div role="columnheader">成交金额</div>
        </div>
        <div role="row">
          <div role="cell">1</div>
          <div role="cell">单品B</div>
          <div role="cell">999</div>
          <div role="cell">¥66,666</div>
        </div>
      </div>
    `)
    expect(readScreenOverview(tableOnlyDoc)).toBeUndefined()
    expect(readLiveScreenSample(tableOnlyDoc, 10_200).overview).toBeUndefined()

    // 4. 占位符 "-" / "--" / "暂无" 省略对应字段，0 正常保留；4 字段全无时返回 undefined
    const placeholderDoc = makeDoc(`
      <div class="card"><div>当前在线</div><div>--</div></div>
      <div class="card"><div>成交GMV</div><div>￥0.00</div></div>
      <div class="card"><div>商品点击人数</div><div>暂无</div></div>
      <div class="card"><div>成交件数</div><div>-</div></div>
    `)
    expect(readScreenOverview(placeholderDoc)).toEqual({ gmvYuan: 0 })

    const allEmptyDoc = makeDoc(`
      <dl>
        <dt>在线人数</dt><dd>--</dd>
        <dt>成交订单</dt><dd>暂无</dd>
      </dl>
    `)
    expect(readScreenOverview(allEmptyDoc)).toBeUndefined()

    // 5. 纯“数据概览页”（有 overview 数值但暂无商品表）：isBlankScreenDocument 为 false，且旁侧小卡片报错不误阻断
    const overviewOnlyDoc = makeDoc(`
      <div class="panel">
        <div class="item">在线人数：860</div>
        <div class="item">支付金额 ￥3.5w</div>
        <div class="side-widget">流量来源 加载失败 重新加载</div>
      </div>
    `)
    expect(isBlankScreenDocument(overviewOnlyDoc)).toBe(false)
    const overviewOnlySample = readLiveScreenSample(overviewOnlyDoc, 10_300)
    expect(overviewOnlySample.overview).toEqual({
      onlineCount: 860,
      gmvYuan: 35000
    })
    expect(overviewOnlySample.rows).toEqual([])
    expect(overviewOnlySample.blocked).toBeUndefined()

    // 6. 标签匹配负例校验
    expect(matchOverviewMetricKey('累计观看人数')).toBeUndefined()
    expect(matchOverviewMetricKey('观看人数')).toBeUndefined()
    expect(matchOverviewMetricKey('人均观看时长')).toBeUndefined()
    expect(matchOverviewMetricKey('近5分钟商品点击次数')).toBeUndefined()
    expect(matchOverviewMetricKey('分钟最高成交金额')).toBeUndefined()
    expect(matchOverviewMetricKey('成交GMV')).toBe('gmvYuan')
  })

  it('RD-0082：findShopLiveScreenHref 仅在 /shop/live-list 纯只读识别带参商家直播大屏链接并优先直播中场次', () => {
    const listDoc = makeDoc(`
      <div class="live-row">
        <span>已结束</span>
        <a href="/screen/live/shop?live_room_id=1001">查看大屏</a>
      </div>
      <div class="live-row">
        <span>直播中</span>
        <a href="https://compass.jinritemai.com/screen/live/shop?live_room_id=2002">进入直播大屏</a>
      </div>
      <div class="live-row" style="display: none">
        <span>直播中</span>
        <a href="/screen/live/shop?live_room_id=3003">进入直播大屏</a>
      </div>
    `)
    expect(findShopLiveScreenHref(listDoc, 'https://compass.jinritemai.com/shop/live-list')).toBe(
      'https://compass.jinritemai.com/screen/live/shop?live_room_id=2002'
    )
    // 非 /shop/live-list 页面不触发
    expect(findShopLiveScreenHref(listDoc, 'https://compass.jinritemai.com/screen/live/shop?live_room_id=2002')).toBeUndefined()

    // 仅有裸地址（无 live_room_id 查询参数）不触发自动跟随
    const bareDoc = makeDoc(`<a href="/screen/live/shop">直播大屏</a>`)
    expect(findShopLiveScreenHref(bareDoc, 'https://compass.jinritemai.com/shop/live-list')).toBeUndefined()
  })
})

describe('RD-0089：下单提示靠累计成交数，没有数时不能认成旁边别的数', () => {
  const read = (html: string) => {
    const doc = makeDoc(html)
    return readScreenOverview(doc)
  }
  const card = (name: string, value: string, sub = '') => `<div class="card"><div class="name">${name}</div><div class="value">${value}</div>${sub}</div>`

  it.each([
    ['旁边是成交人数', `<div>${card('成交订单数', '-')}${card('成交人数', '56')}</div>`],
    ['旁边是累计观看人数', `<div>${card('累计观看人数', '98,000')}${card('成交订单数', '--')}</div>`],
    ['主值是“-”，下面有昨日的数', card('成交订单数', '-', '<div class="sub">昨日 206</div>')],
    ['数值还没画出来，旁边卡片有数', `<div><div><span>成交订单数</span></div><div><span>成交人数</span><b>56</b></div></div>`],
    ['一排平铺，自己的位置是“-”', `<dl><dt>成交订单数</dt><dd>-</dd><dt>成交人数</dt><dd>56</dd></dl>`],
    ['标签直接写在容器里', `<section>成交订单数<strong>暂无</strong><em>昨日 206</em></section>`]
  ])('%s：算没读到', (_name, html) => expect(read(html)?.orderCount).toBeUndefined())

  it('有数时照常读，旁边的卡片和昨日对比不影响', () => {
    expect(read(`<div>${card('成交人数', '56')}${card('成交订单数', '61', '<div>昨日 206</div>')}</div>`)?.orderCount).toBe(61)
    expect(read(`<div><b>61</b><span>成交订单数</span></div>`)?.orderCount).toBe(61)
    expect(read(`<div><div><b>61</b></div><div><span>成交订单数</span></div></div>`)?.orderCount).toBe(61)
  })

  it.each(['成交订单数(近5分钟)', '成交金额（近5分钟）', '成交金额(退款)', '成交订单数（昨日）'])('“%s”不是本场累计', (name) => {
    expect(matchOverviewMetricKey(name)).toBeUndefined()
    expect(read(card(name, '88'))).toBeUndefined()
  })
  it('单位括号照样认；直播间、本场开头的写法也认', () => {
    expect(matchOverviewMetricKey('成交金额（元）')).toBe('gmvYuan')
    expect(matchOverviewMetricKey('直播间用户支付金额')).toBe('gmvYuan')
    expect(matchOverviewMetricKey('直播间成交订单数')).toBe('orderCount')
    expect(matchOverviewMetricKey('成交人数')).toBeUndefined()
  })

  it('订单数和件数都有时只认订单数；订单数临时没有数也不换成件数；只有件数时才用件数', () => {
    expect(read(card('成交件数', '90') + card('成交订单数', '61'))?.orderCount).toBe(61)
    expect(read(card('成交件数', '90') + card('成交订单数', '-'))?.orderCount).toBeUndefined()
    expect(read(card('成交件数', '90'))?.orderCount).toBe(90)
  })
})
