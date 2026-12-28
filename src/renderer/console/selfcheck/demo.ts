/**
 * 自检界面的演示数据：一份“有问题”的结果、一份“全部通过”的结果。
 * 控制台的演示模式（?demo=1）和单元测试用；不连主进程。
 */
import type { CheckItem, CheckStatus, SelfCheckReport } from '../../../main/selfcheck/types'

function report(at: number, items: CheckItem[], extra: Pick<SelfCheckReport, 'disabled' | 'configLevels' | 'levels'>): SelfCheckReport {
  const counts: Record<CheckStatus, number> = { pass: 0, fail: 0, warn: 0, info: 0, skip: 0 }
  for (const i of items) counts[i.status]++
  return { at, ok: counts.fail === 0, counts, items, ...extra }
}

const otherConsole: CheckItem = {
  id: 'otherConsole',
  title: '关掉别处的中控台',
  status: 'info',
  summary: '请关掉其他浏览器、其他电脑上打开的百应中控台',
  details: ['两处同时操作同一个直播间，可能重复讲解、重复发福袋，软件也分不清是谁点的'],
  advice: '只留本软件左边这一个中控台；场控要看数据请用只读的大屏'
}

export function demoProblemReport(at: number): SelfCheckReport {
  return report(
    at,
    [
      { id: 'login', title: '百应登录', status: 'pass', summary: '已登录，中控台已打开', details: [] },
      {
        id: 'elements',
        title: '页面元素',
        status: 'fail',
        summary: '有 1 个元素找不到，已关闭福袋和券',
        details: ['找不到福袋列表（发福袋要用）', '已关闭：福袋和券。其余功能照常'],
        advice: '可能是平台改版了，或者页面没加载完。先刷新左边的页面再点“重新检查”；还找不到就把这一项截图发给技术同事。关掉的功能请在中控台手动操作'
      },
      {
        id: 'products',
        title: '排品对应',
        status: 'fail',
        summary: '有 2 处对不上',
        details: ['2 号：标题对不上，可能不是同一个商品', '5 号：中控台购物车里没有这个序号'],
        rows: [
          { label: '2 号', expected: '纯棉白T恤', actual: '冰丝防晒衣', problem: '标题对不上，可能不是同一个商品', severity: 'fail' },
          { label: '5 号', expected: '帆布托特包', actual: '（没有这个序号）', problem: '中控台购物车里没有这个序号', severity: 'fail' }
        ],
        advice: '按中控台购物车的实际顺序，到“开播配置”里改商品序号或标题；或者在中控台调整商品顺序。改完点“重新检查”'
      },
      {
        id: 'grants',
        title: '福袋和券',
        status: 'warn',
        summary: '有 1 个现在发不了',
        details: ['福袋：整点福袋：中控台的福袋列表读不出来，没法核对'],
        rows: [{ label: '福袋：整点福袋', expected: '脚本“整点发福袋”', actual: '（读不出列表）', problem: '中控台的福袋列表读不出来，没法核对', severity: 'warn' }],
        advice: '到中控台看一下这些福袋和券的状态；到点时还发不了，软件只会提示、不会点'
      },
      {
        id: 'mic',
        title: '麦克风',
        status: 'fail',
        summary: '麦克风没有信号',
        details: ['听不到主播说话，语音口令（讲解 N 号链接、停一下）都用不了'],
        advice: '检查麦克风有没有插好、是不是选对了设备（Windows 设置 → 系统 → 声音 → 输入），对着麦克风说句话再点“重新检查”'
      },
      { id: 'asr', title: '语音识别', status: 'pass', summary: '已配置，正在工作', details: [] },
      { id: 'hotkey', title: '一键接管快捷键', status: 'pass', summary: 'Ctrl + F12 已注册，软件不在前台也能用', details: ['单独按 F12 只在本软件窗口里管用：Windows 把它留给了调试程序，不是软件冲突'] },
      {
        id: 'alerts',
        title: '没处理的告警',
        status: 'fail',
        summary: '有 1 条告警要先处理',
        details: ['上次的秒杀改价还没恢复：3 号运动短袜现在是 9.9 元，原价 29.9 元'],
        advice: '到中控台核对这些商品的价格，手动改回原价。处理完后在控制台点“一键接管”再点“恢复”，告警会收掉'
      },
      otherConsole,
      {
        id: 'levels',
        title: '各功能怎么执行',
        status: 'info',
        summary: '秒杀改价确认，讲解确认，福袋和券关闭',
        details: ['秒杀改价：确认', '讲解：确认', '福袋和券：关闭（自检关掉的，原来是提示；找不到福袋列表）', '自动操作现在是“已暂停”，开播后在控制台点“恢复”才会开始'],
        advice: '要改，到“开播配置”里改'
      }
    ],
    { disabled: { F3: '找不到福袋列表' }, configLevels: { F1: 'confirm', F2: 'confirm', F3: 'hint' }, levels: { F1: 'confirm', F2: 'confirm', F3: 'off' } }
  )
}

export function demoPassReport(at: number): SelfCheckReport {
  return report(
    at,
    [
      { id: 'login', title: '百应登录', status: 'pass', summary: '已登录，中控台已打开', details: [] },
      { id: 'elements', title: '页面元素', status: 'pass', summary: '需要的按钮和列表都找到了', details: [] },
      { id: 'products', title: '排品对应', status: 'pass', summary: '5 个商品和购物车一一对应', details: [] },
      { id: 'grants', title: '福袋和券', status: 'pass', summary: '脚本用到的 2 个福袋和券都能发', details: [] },
      { id: 'mic', title: '麦克风', status: 'pass', summary: '有信号', details: ['音量 32%'] },
      { id: 'asr', title: '语音识别', status: 'pass', summary: '已配置，正在工作', details: [] },
      { id: 'hotkey', title: '一键接管快捷键', status: 'pass', summary: 'Ctrl + F12 已注册，软件不在前台也能用', details: ['单独按 F12 只在本软件窗口里管用：Windows 把它留给了调试程序，不是软件冲突'] },
      { id: 'alerts', title: '没处理的告警', status: 'pass', summary: '没有没处理的告警', details: [] },
      otherConsole,
      {
        id: 'levels',
        title: '各功能怎么执行',
        status: 'info',
        summary: '秒杀改价确认，讲解确认，福袋和券提示',
        details: ['秒杀改价：确认', '讲解：确认', '福袋和券：提示', '自动操作现在是“已暂停”，开播后在控制台点“恢复”才会开始'],
        advice: '要改，到“开播配置”里改'
      }
    ],
    { disabled: {}, configLevels: { F1: 'confirm', F2: 'confirm', F3: 'hint' }, levels: { F1: 'confirm', F2: 'confirm', F3: 'hint' } }
  )
}

/** 演示用的“主进程”：第一次检查有问题，之后每点一次“重新检查”在两份结果之间切换 */
export function createSelfCheckDemo(now: () => number = Date.now, delayMs = 600) {
  let n = 0
  return {
    run(): Promise<SelfCheckReport> {
      const r = n++ % 2 === 0 ? demoProblemReport(now()) : demoPassReport(now())
      return new Promise((resolve) => setTimeout(() => resolve(r), delayMs))
    }
  }
}
