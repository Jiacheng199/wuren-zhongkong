# 后台操作页验证（spike，不是正式功能）

验证“软件另开一份看不见的中控台页面专门给自己操作”这条路走不走得通。结论和数字见 `docs/后台操作页-验证报告.md`。

## 安全

- 只打开仓库里的假页面：`pages/probe.html`（探针页）和 `mock/zhongkong/index.html`（假中控台）。所有网络请求一律拦掉，结果里会写“被拦下的网络请求：0 个”。
- 用户数据目录是 `run.mjs` 每次新建的 `wzk-spike-*` 临时目录，跑完删掉；主进程不是这个目录就拒绝启动。不碰用户正在用的软件和登录状态。
- 构建产物在 `out/spike-hidden/`（不进仓库）。不要在主目录 `/Users/jc/Desktop/wuren-zhongkong` 里跑（会构建），在自己的 worktree 里跑。
- 跑的时候屏幕右下角会出现一个 900×600 的小窗口和一块深灰色的遮挡窗口（测“主窗口在前台 / 被挡住 / 最小化”要用），都不抢键盘焦点；E 做法还有一个完全透明、不拦鼠标的窗口。

## 怎么跑

```bash
export PATH=/Users/jc/.nvm/versions/node/v22.23.2/bin:$PATH
node spike/hidden-page/run.mjs                                   # 全部实验，Mac 上约 20 分钟
node spike/hidden-page/run.mjs --suites clicks --clicks 20       # 只跑问题 1，快速看一眼
node spike/hidden-page/run.mjs --start-hidden --suites clicks    # 主窗口从头到尾不显示
node spike/hidden-page/run.mjs --scale 1.25 --suites viewport    # 强制显示缩放（Windows 有效，macOS 忽略）
node spike/hidden-page/run.mjs --summarize spike/hidden-page/results/mac-全部.json   # 把已有结果打印成表
```

其他参数：`--save <名字>`（结果另存到 `results/<名字>.json`）、`--modes`、`--states`、`--heights`、`--tall`、`--skip-build`。

Windows：`.github/workflows/spike-hidden-page.yml`，推送到 `claude/q-hidden-page-*` 分支时在 `windows-latest` 上跑，数字表在运行页面的 Summary 里，JSON 在 Artifacts 里。

## 文件

- `main.ts`：实验本体（Electron 主进程）。五组：`clicks`（问题 1）、`viewport`（问题 2）、`cost`（问题 3）、`faults`（问题 4）、`executor`（问题 5，把现有的 `src/main/executor` 页面桥和执行器原样接到后台页上）。
- `pages/probe.html`：探针页。几种虚拟列表写法（列表高跟视口走 / 固定高 / 整页滚动 / IntersectionObserver）、定时器 / rAF / IO 计数、点击记录（isTrusted、坐标）、键盘输入框、一个固定高的滚动列表（测“自己滚动找行”）。
- `run.mjs`：构建、建临时目录、启动、打印表格。
- `electron.vite.config.ts`：只打包 `main.ts` 和 `src/preload/page.ts`。
- `results/`：实测结果 JSON（Mac、Windows）。

## 几种“看不见的页面”做法

| 代号 | 做法 |
|---|---|
| A-offwin | WebContentsView 加在主窗口里，放在窗口可见区域之外 |
| A-under | WebContentsView 加在主窗口最底层，被用户看的页面完全盖住 |
| A-setVisibleFalse | WebContentsView 加在主窗口里，`setVisible(false)` |
| B-hiddenWindow | 单独的 `BrowserWindow`，`show: false`（`paintWhenInitiallyHidden` 默认 true） |
| B2-hiddenWindow-noPaint | 同上，`paintWhenInitiallyHidden: false` |
| C-offscreen | 离屏渲染 `webPreferences.offscreen: true`，默认 60 帧 |
| C2-offscreen-5fps | 离屏渲染，`setFrameRate(5)` |
| D-hiddenBaseWindow | 单独的 `BaseWindow`（`show: false`，400×300）里放一个超大的 WebContentsView |
| E-transparentWindow | 显示出来但完全透明、不拦鼠标、不抢焦点、不进任务栏的窗口 |

所有做法都用同一个 session（`partition: 'persist:shop-spike'`），`backgroundThrottling: false`，沙箱、上下文隔离和正式版一样。
