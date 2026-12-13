# 后台操作页验证：Windows 实机测试说明（给 Windows 上的 agent）

背景（2026-12-13 定的方向）：百应页面只留一份，平时退到后台由软件独占（超高视口、不显示），运营看的是软件自己的操作台；需要时把百应页面“调出来”给运营看，看完收回。这次测的就是“看不见的页面能不能可靠地被点击、照常刷新”，以及“调出 / 收回来回切换后还稳不稳”。

你要做的：在一台 Windows 10 / 11 电脑上，把仓库里现成的验证脚本跑几遍，把结果文件交回来。**不写代码、不改代码**（脚本跑不起来时只修脚本本身，并在汇报里说明改了什么）。验证要回答的问题和 Mac 上的结果见 `docs/后台操作页-验证报告.md`（可能还在写）和 `spike/hidden-page/README.md`。

全程大约 70～90 分钟，其中第 5 步（锁屏）需要有人在电脑前操作约 10 分钟。

## 一、先读、必须遵守

1. 先读仓库根目录的 `CLAUDE.md`。回复和汇报都用中文。
2. **不打开任何真实网站**：不打开巨量百应、抖店、抖音的任何页面。脚本只打开仓库里的假页面，并把所有网络请求拦掉；每次结果里都有一行“被拦下的网络请求：N 个”，正常应该是 0。
3. **不要在直播进行中跑。** 脚本会在屏幕右下角弹出小窗口、占用 CPU。拿不准有没有在直播，就先问用户。
4. **不碰用户正在用的软件**：不要在已安装的“无人中控台”目录里操作，不要动它的用户数据目录（`%APPDATA%\无人中控台`）。脚本自己每次新建 `wzk-spike-*` 临时目录当用户数据目录，跑完删掉。
5. 不合并 main、不改 main。只往 `claude/q-hidden-page-277120` 分支加结果文件（见第七步）。
6. 跑的过程中不要操作那几个测试窗口（不要点、不要拖），除了第 5 步要求的锁屏。

## 二、需要的资源

| 项目 | 要求 |
|---|---|
| 电脑 | Windows 10 或 11，64 位。最好就是直播用的那台或同型号（有独立显卡/核显的真实机器，不要用远程桌面里的虚拟机——远程桌面断开时窗口状态会不一样） |
| 内存 / 硬盘 | 空闲内存 ≥ 4 GB；硬盘空闲 ≥ 3 GB（依赖和 Electron 约 1 GB） |
| 软件 | Git；Node.js 22（`node -v` 显示 v22.x）；能访问 GitHub 和 npm 源 |
| 账号 | 能拉取 GitHub 仓库 `Jiacheng199/wuren-zhongkong` 的权限（`gh auth login` 或 HTTPS 凭据）；推结果回去要有推送权限 |
| 人 | 第 5 步需要有人按 Win+L 锁屏、再解锁；第 4 步如果要测真实的系统缩放，需要有人改“显示设置”里的缩放 |
| 时间 | 60～80 分钟 |

国内网络下载 Electron 慢或失败时，先设镜像再装依赖：

```powershell
$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
```

## 三、准备

在一个新文件夹里（不要放在已安装软件的目录里）：

```powershell
git clone https://github.com/Jiacheng199/wuren-zhongkong.git wzk-spike
cd wzk-spike
git checkout claude/q-hidden-page-277120
git pull
npm ci
node node_modules/electron-vite/bin/electron-vite.js build --config spike/hidden-page/electron.vite.config.ts
```

最后一步打印 `out/spike-hidden/preload/page.js` 之类的内容就是构建成功。

先快速试跑一次（约 1 分钟），确认能启动：

```powershell
node spike/hidden-page/run.mjs --skip-build --suites clicks --clicks 10 --states fg
```

结尾会打印一张表，最后一行“被拦下的网络请求：0 个”。

## 四、要跑的几组（按顺序）

每组跑完会在终端打印 Markdown 表格，结果 JSON 存到 `spike/hidden-page/results/<名字>.json`。名字里的 `实机` 用来和 GitHub 机器上跑的结果区分，请照抄。

### 想最快拿到关键结论：先跑这一条（约 8 分钟）

```powershell
node spike/hidden-page/run.mjs --skip-build --suites clicks,toggle --modes A-under,B-hiddenWindow,C2-offscreen-5fps,D2-hiddenBaseWindow-kick,D2-reparent,E-transparentWindow --save windows-实机-快速
```

跑完先把这一份交回（见第七步），再接着跑下面几组。

### 第 1 组：全部实验，系统缩放 100%（约 30～40 分钟）

先确认“设置 → 系统 → 屏幕 → 缩放”是 100%（不是就记下现在是多少，名字里改成对应数字）。

```powershell
node spike/hidden-page/run.mjs --skip-build --save windows-实机-全部-缩放100
```

### 第 2 组：主窗口从头到尾不显示（约 10 分钟）

```powershell
node spike/hidden-page/run.mjs --skip-build --start-hidden --suites clicks,toggle,executor --save windows-实机-主窗口不显示
```

### 第 3 组：强制缩放 125% 和 150%（各约 5 分钟）

```powershell
node spike/hidden-page/run.mjs --skip-build --scale 1.25 --suites clicks,viewport --clicks 50 --states fg,minimized --heights 6000,16384,45000 --save windows-实机-强制缩放125
node spike/hidden-page/run.mjs --skip-build --scale 1.5 --suites clicks,viewport --clicks 50 --states fg,minimized --heights 6000,16384,45000 --save windows-实机-强制缩放150
```

### 第 4 组（可选，有人在场时做）：真实的系统缩放 125% / 150%

`--scale` 是 Chromium 的强制参数，和系统真实缩放不完全一样。有人在场时：把“显示设置”里的缩放改成 125%，等屏幕稳定后跑：

```powershell
node spike/hidden-page/run.mjs --skip-build --suites clicks,viewport --clicks 50 --states fg,minimized --heights 6000,16384,45000 --save windows-实机-系统缩放125
```

再改成 150% 跑一遍（名字改成 `系统缩放150`），最后**把缩放改回原来的值**。

### 第 5 组：锁屏和显示器休眠（需要有人在电脑前，约 10 分钟）

这一组脚本会连续观察 8 分钟，每隔几秒记一次后台页还在不在渲染、能不能点、能不能自己滚动。

```powershell
node spike/hidden-page/run.mjs --skip-build --suites watch --minutes 8 --save windows-实机-锁屏
```

终端打印“开始观察 8 分钟”后，请人这样做：

1. 等 1 分钟（先记一段正常的数据）；
2. 按 **Win+L 锁屏**，保持锁屏 3 分钟；
3. 解锁，等它跑完。

如果还想测“显示器自动关闭”：跑之前把“设置 → 系统 → 电源 → 屏幕关闭时间”临时改成 1 分钟，开始后不碰鼠标键盘 4 分钟，然后动一下鼠标唤醒；跑完把设置改回去。用 `--save windows-实机-显示器休眠` 另存一份。

## 五、怎么判断（汇报时照这几点写）

看第 1 组打印的表：

1. **问题 1 表**：每一行“点击成功”是不是 200/200、“isTrusted 全真”是不是“是”；`rAF 次/秒` 大于 0 说明页面还在渲染；“自己滚动找第 150 行”是不是成功。重点看 `E-transparentWindow`（Mac 上唯一全部通过的）、`A-under`、`B-hiddenWindow`、`C2-offscreen-5fps` 四种做法在 `fg / covered / minimized / hidden` 四种主窗口状态下的结果，**和 Mac 不一样的格子要单独列出来**。
2. **问题 2 表**：“实际视口高”有没有被截短（要的 45000，实际是不是 45000）；“能点到的行”是不是 200；有没有出错。Windows 上窗口高度可能被系统限制，这正是要测的。
3. **问题 3 表**：多一个后台页时 CPU 和内存涨了多少；“用户页面帧间隔 p95”有没有明显变大。
4. **问题 4**：崩溃、卡死、加载失败、跳走、白屏、登录失效、弹窗挡住这几行，每行有没有读到对应的现象。
5. **单页方案切换表**（“同一个页面在后台 / 调出 / 再收回之间切换”）：“收回瞬间就点 45 号”有几次成功；“收回到能点 ms”每次多少；收回后 rAF 是否大于 0、连点 20 次是否全成功、“自己滚动找第 120 行”是否成功；主窗口最小化那一行是否也都成功。
6. **问题 5 表**：`讲解（列表全排出来）` 是不是 5/5，`要滚动找` 是不是 2/2，`回复评论` 是不是“是”。
7. **锁屏组**：锁屏那 3 分钟里，各做法的 rAF、点击、滚动找行还正不正常；解锁后有没有恢复。
8. 每组最后一行“被拦下的网络请求”是不是 0。

## 六、出问题时

- `npm ci` 卡在下载 Electron：设上面的 `ELECTRON_MIRROR` 再试。
- 某一组中途崩溃、没有结果文件：把终端最后 50 行贴进汇报，接着跑下一组。
- 杀毒软件拦 Electron：允许 `node_modules\electron\dist\electron.exe` 运行。
- 屏幕上闪出小窗口、深灰色方块：正常，是测试用的主窗口和遮挡窗口，不要关。
- 跑完 `spike/hidden-page/results/` 里没有文件：检查命令里有没有 `--save`。

## 七、交回结果

```powershell
git pull --rebase
git add spike/hidden-page/results/windows-实机-*.json
git commit -m "验证：后台操作页 Windows 实机结果"
git push
```

只提交 `results/` 下面的 JSON，不提交别的改动。推不上去（没有权限）就把这几个 JSON 文件交给用户。

汇报里写清楚：电脑型号、Windows 版本（`winver`）、显卡、系统缩放、跑了哪几组、每组按第五节的 8 点写结论，以及和 Mac 结果不一样的地方。
