function showAtlas(root, raw) {
  let group, current, mapped = false, filter = '', selected = ''
  const items = []
  for (const row of raw.trim().split('\n')) {
    if (row.startsWith('#')) { group = row.slice(1); continue }
    const [name, input, gate, yes, result, no, example, source, status] = row.split('|')
    items.push({ name, group, input, gate, yes, result, no, example, source, status, row })
  }
  const groups = [...new Set(items.map(i => i.group))]
  const el = s => root.querySelector(s)
  const link = (name, label = name) => '<button data-page="'+name+'">'+label+'</button>'
  root.innerHTML = `
    <div class="bar"><strong>无人中控台　<span>/　功能架构</span></strong>
    <small>Windows 0.1.123　·　Mac 0.1.121　·　只读图解</small>
    ${root.close ? '<button id="leave">返回设备管理 ×</button>' : ''}</div>
    <div class="layout"><nav aria-label="功能索引">
    <button data-page="" class="home">⌂　直播全链路</button>
    <button id="systems">⇄　系统数据流</button>
    <input type="search" placeholder="搜索功能或问题" aria-label="搜索功能或问题">
    <select aria-label="分类"><option value="">全部分类 · ${items.length} 项</option>${groups.map(g=>'<option>'+g+'</option>').join('')}</select>
    <div class="list"></div></nav>
    <article tabindex="-1" aria-live="polite"></article></div>`
  const nav = el('nav'), article = el('article'), list = el('.list')
  const mobile = () => matchMedia('(max-width:760px)').matches
  const normalize = s => s.toLowerCase().replace(/\s/g,'')
  function index() {
    const aliases = {
      '同屏评论重绘防重复':'同屏重绘 评论重绘 评论防重复',

      '百应网页多标签与返回直播':'网页标签 多标签页 返回原页',
      '直播浏览副本':'后台运行 浏览页',
      '同场自动核对与一次确认':'同场确认 确认同一场 人工确认',
      '严格隐藏执行':'严格后台执行 隐藏工作页 窄屏布局',
      '模型不回复的具体原因':'模型不回原因 不回理由 未回复原因',
      '下播评论分类':'下播分类 评论归类 下播归类',
      '8 号独立后台执行':'滚动保护 8号续弹',
      '商品变动与重连':'同场补读 连续续弹 断点续读',
      '评论重放去重':'评论重复 评论回看重复 重复评论 同人同文',
      '自动读取商品列':'自动读商品 自动读取商品列表 51件 自动补读 读全部商品'
    }
    const matches = items.filter(i => (!selected || selected === i.group) &&
      normalize(i.group+i.row+(aliases[i.name] || '')).includes(normalize(filter)))
    list.innerHTML = groups.map(g => {
      const rows = matches.filter(i => i.group === g)
      return rows.length ? '<div class="category">'+g+' · '+rows.length+'</div>'+rows.map(i=>link(i.name)).join('') : ''
    }).join('') || '<p>没有匹配项</p><button id="atlasClear">清空筛选</button>'
    for (const b of nav.querySelectorAll('[data-page]')) if (!mapped && b.dataset.page === (current?.name || '')) b.setAttribute('aria-current','page')
    else b.removeAttribute('aria-current')
  }
  function reset() {
    selected = filter = el('input').value = el('select').value = ''
    index()
  }
  function map() {
    const routes = [
      ['现场与 Windows',[
        ['百应登录与识别','百应直播间','商品、评论、直播状态','评论采集','Windows 页面读取'],
        ['麦克风信号','麦克风','音频帧','语音识别与重连','百炼语音识别'],
        ['语音识别与重连','百炼语音识别','分句文字','分句与去重','Windows 口令与素材'],
        ['开播配置与草稿','开播配置','商品、档位、脚本','安全拦截','Windows 动作引擎']]],
      ['模型判断和现场执行',[
        ['模型复核','口令复核','候选与上下文 ⇄ 判断','AI 模型与接口','文字模型服务'],
        ['知识库与商品资料','评论助手','问题与资料 ⇄ 草稿','模型生成回复','回复模型'],
        ['安全拦截','动作引擎','授权后操作 ⇄ 页面回读','严格隐藏执行','隐藏工作页'],
        ['直播浏览副本','直播浏览副本','同场核对与人工接管信号','同场自动核对与一次确认','工作页执行保护'],
        ['手动播放与停止','素材调度','播放或切场 ⇄ 状态','OBS 切场与还原','播放窗口 / OBS'],
        ['高频问题','评论与讲解状态','只显示，不代发','主播提词屏','主播屏']]],
      ['本机管理与外部存储',[
        ['设备配对与解除','Windows 设备','加密状态 ⇄ 配置回执','后台配置下发','配对 Mac'],
        ['提交反馈与日志','Windows 反馈','选定文字与日志','反馈重试与导出','飞书反馈群'],
        ['截图上传','Windows 截图','经配对 Mac 逐张转发','反馈重试与导出','飞书反馈群'],
        ['反馈进度同步','飞书反馈池','人工同步到 Mac → 按编号查询','反馈进度同步','Windows 反馈历史'],
        ['反馈云端存档','本机反馈','私有性检查后上传','云端备份','自有云端 OSS'],
        ['话术与场次','本场运行记录','启用后按场追加','云端备份','自有云端 OSS'],
        ['Tibo 进度','Mac 独立巡检','核实并合并开发进展','Tibo 进度','本人飞书私信']]]
    ]
    return '<h1>系统与数据流向</h1><p>点击两端查看原理。箭头表示数据方向，双向表示请求与返回。架构页本身不发起这些操作。</p>'+
      routes.map(([title,rows])=>'<div class="board routes"><b>'+title+'</b>'+rows.map(([a,x,via,b,y])=>
        '<div>'+link(a,x)+'<span>'+via+'<i>'+(via.includes('⇄')?'⇄':'→')+'</i></span>'+link(b,y)+'</div>').join('')+'</div>').join('')+
      '<p>管理页只在 Mac 本机开放。配对通道仅服务已验证的设备，配置下发还要检查直播和编辑状态。模型与备份各用独立配置。</p>'
  }
  function overview() {
    const stage = (number,title,names) => '<div class="stage"><b>'+number+'　'+title+'</b><div class="links">'+names.map(n=>link(n)).join('')+'</div></div>'
    return `<div class="eyebrow">运行总览　 /　${groups.length} 类 · ${items.length} 项</div>
    <h1>一场直播如何运转</h1>
    <p>点击节点查看流程。Windows 0.1.123 已发布，现场效果待真机验证。开发版条目尚未发布。</p>
    <div class="quick">${link('7 号预告','为什么不切 7 号？')}${link('重复 5 号','0.8 秒重复说 5 号')}${link('自动评论为何没回','评论没回怎么查？')}${link('截图上传','截图发到哪里？')}${link('同屏评论重绘防重复','为什么评论重复？')}${link('自动读取商品列','51 件商品如何读全？')}${link('百应网页多标签与返回直播','如何返回直播？')}</div>
    <div class="board">
    ${stage('01','准备工作区',['启动与版本更新','开播配置与草稿','百应登录与识别','开播自检'])}
    <div class="arrow">↓　直播状态与场次</div>
    <div class="lanes">${[
      ['主播口令','麦克风信号','分句与去重','模型复核','直接讲解'],
      ['观众互动','评论采集','标准答案匹配','回复节流与昵称','确认与自动发送'],
      ['现场画面','触发词与回声','素材意图复核','手动播放与停止','OBS 切场与还原']
    ].map(([title,...names])=>'<div class="lane"><b>'+title+'</b>'+names.map(n=>link(n)).join('<i>↓</i>')+'</div>').join('')}</div>
    <div class="arrow">↓　各路按配置执行，接管可中断</div>
    ${stage('02','运行保护与现场控制',['安全拦截','一键接管','接管与恢复','主播提词屏'])}
    <div class="arrow">↓　按场次留存</div>
    ${stage('03','记录与回查',['话术与场次','正式版下播报表','提交反馈与日志','云端备份'])}
    </div><p>三路可以并行。素材有独立调度，货号与 OBS 都是可选路径。Mac 管理与备份按需配置，不参与直播决策。</p>`
  }
  function detail(i) {
    const related = {
      '同屏评论重绘防重复':['评论采集','评论重放去重','历史评论合并','回复节流与昵称'],
      '百应网页多标签与返回直播':['直播浏览副本','同场自动核对与一次确认','统一导航'],
      '直播浏览副本':['百应网页多标签与返回直播','同场自动核对与一次确认','严格隐藏执行','人工接管与同步保护'],
      '同场自动核对与一次确认':['直播浏览副本','严格隐藏执行','人工接管与同步保护','百应登录与识别'],
      '严格隐藏执行':['直播浏览副本','同场自动核对与一次确认','人工接管与同步保护','8 号独立后台执行','安全拦截'],
      '人工接管与同步保护':['严格隐藏执行','同场自动核对与一次确认','一键接管','接管与恢复'],
      '评论昵称与消息类型':['评论回看','下播评论分类','历史评论合并'],
      '下播评论分类':['评论昵称与消息类型','AI 模型与接口','评论回看'],
      '模型不回复的具体原因':['未回原因缺失与超时','自动评论为何没回','评论回看','模型生成回复'],
      '未回原因缺失与超时':['模型不回复的具体原因','模型请求限流','自动评论为何没回'],
      '模型生成回复':['模型不回复的具体原因','回复节流与昵称','确认与自动发送'],
      '7 号预告':['回应与改口','模型复核','重复 5 号'],
      '重复 5 号':['分句与去重','模型复核','直接讲解','安全拦截'],
      '自动评论为何没回':['模型不回复的具体原因','未回原因缺失与超时','评论采集','标准答案匹配','模型生成回复','回复节流与昵称','确认与自动发送'],
      '截图上传':['提交反馈与日志','设备配对与解除','反馈进度同步'],
      '持续讲解':['再弹一次','刚动过页面','接管与恢复','8 号独立后台执行'],
      '刚动过页面':['持续讲解','接管与恢复','8 号独立后台执行'],
      '8 号独立后台执行':['严格隐藏执行','人工接管与同步保护','刚动过页面','手动切品','持续讲解'],
      '百应登录与识别':['百应网页多标签与返回直播','直播浏览副本','开播自检','直播状态与校时','读全部商品','评论采集'],
      '直接讲解':['提示、确认与倒数','安全拦截','手动切品','持续讲解'],
      '模型复核':['7 号预告','重复 5 号','直接讲解','AI 模型与接口'],
      '提交反馈与日志':['截图上传','反馈云端存档','反馈重试与导出','反馈进度同步'],
      '设备配对与解除':['后台配置下发','截图上传','反馈进度同步'],
      '读全部商品':['0.1.122 商品列读取','自动读取商品列','商品跨页核对','搜索与折叠'],
      '0.1.122 商品列读取':['读全部商品','只读与页面授权','自动读取商品列'],
      '自动读取商品列':['0.1.122 商品列读取','商品跨页核对','商品变动与重连','读全部商品'],
      '商品跨页核对':['自动读取商品列','商品变动与重连','8 号独立后台执行'],
      '商品变动与重连':['自动读取商品列','商品跨页核对','刚动过页面'],
      '评论回看':['评论昵称与消息类型','下播评论分类','模型不回复的具体原因','评论采集','评论重放去重','历史评论合并','正式版下播报表'],
      '评论重放去重':['同屏评论重绘防重复','评论采集','评论回看','历史评论合并','回复节流与昵称'],
      '历史评论合并':['评论回看','评论重放去重','正式版下播报表'],
      '评论采集':['同屏评论重绘防重复','评论回看','评论重放去重','高频问题','自动评论为何没回','正式版下播报表'],
      '标准答案匹配':['回复节流与昵称','确认与自动发送','自动评论为何没回'],
      '触发词与回声':['素材意图复核','货号素材','播放窗口与声音','OBS 切场与还原'],
      '开播配置与草稿':['商品表导入','直接讲解','标准答案匹配','素材管理与合成','脚本模板与定时','AI 模型与接口','只读与页面授权'],
      '正式版下播报表':['评论回看','疑似漏切与误切','三段报表','经营与成交数据','千川消耗与投产']
    }
    const lines = {
      '直播浏览副本':['原页点后台运行','核验浏览副本','同场就绪'],
      '严格隐藏执行':['检查隐藏状态','执行前复核','原页回读'],
      '人工接管与同步保护':['人工操作','撤销旧请求','回原页核对'],
      '下播评论分类':['下播写完','分批归类','按场回看'],
      '模型不回复的具体原因':['同次模型判断','校验原因短句','只记录，不发送'],
      '8 号独立后台执行':['8 号离开视野','滚回并核对','同商品才续弹'],
      '商品变动与重连':['暂停补读','续弹优先','核对后接着读'],
      '评论重放去重':['原始 4 条','重放后仍 4 条','另发两次后共 6 条'],
      '历史评论合并':['按场读原文件','核对消息标识','合并后分页'],
      '自动读取商品列':['首尾已见 20 件','还缺 31 件','补齐后核实 51 件'],
      '商品跨页核对':['先核同场','再比商品','仅提交已核实的行'],
      '重复 5 号':['0 秒 · 首次请求','0.8 秒 · 更新句子','1.5 秒 · 原截止点'],
      '7 号预告':['当前讲 1 号','提到稍后讲 7 号','保留 1 号'],
      '自动评论为何没回':['查采集','查判断原因','查发送回执'],
      '截图上传':['Windows 选图','配对 Mac 转发','反馈群回执'],
      'OBS 切场与还原':['记住原场景','切到素材','结束后切回'],
      '接管与恢复':['暂停续弹','核实当前号','等一个完整间隔']
    }
    const checks = {
      '百应网页多标签与返回直播':[['窄屏为何也能操作','工作区宽度不足 1024 或高度不足 720 像素时，隐藏原页至少按 1280 × 800 排版，避免裁掉回复框或续弹按钮。返回时恢复当前窗口的可见尺寸。','严格隐藏执行'],['固定页和业务标签','直播原页保留，普通标签只供浏览。需要在另一页查看同场直播时用后台运行入口。','直播浏览副本']],
      '同场自动核对与一次确认':[['完整一致 · 自动通过','不用点确认。切换普通标签后，原绑定未失效就继续使用。','直播浏览副本'],['标识缺失 · 人工核实','仅在出现可确认提示时，核对两页账号、店铺和场次。无法判断就取消，不沿用到下一场。','直播浏览副本'],['明确冲突 · 暂停','同一账号也可能对应不同店铺。已知不一致不能人工绕过，返回原页核对。','人工接管与同步保护']],
      '严格隐藏执行':[['切到配置后刷新慢','Windows 检查中曾从每秒 65 帧降到 1 帧或 5 帧，按原标准复测为每秒 44 帧。长时刷新仍待真机验证。','异常告警'],['窗口过窄怎么办','隐藏原页保留桌面操作布局，返回时按可见区域恢复。不会把浏览窗口一起放大。','百应网页多标签与返回直播'],['能否直接操作前台','不可以。缺少可用隐藏页时保留提示，不把自动动作转到可见页。','直播浏览副本'],['可以人工接管吗','人工切品、回复和接管优先。已取消的动作不会在恢复后补发。','人工接管与同步保护']],
      '下播评论分类':[['哪些数据发给模型','不单独发送昵称或原始消息编号，正文处理后最多保留 300 个字符。自动遮蔽可能遗漏敏感内容。','评论昵称与消息类型'],['有哪些分类','吐槽、好评、提问、催发货、询价、优惠、求讲解、下单反馈、物流查询、售后、建议、互动、广告、其他。','评论回看'],['为何只有部分标签','重复或越界的编号、未知分类不能直接采纳。未分类的发言仍可回看。','评论回看']],
      '模型不回复的具体原因':[['没有给出原因','模型明确不回，但未说明理由。界面只显示未提供具体原因。','未回原因缺失与超时'],['原因不合规','只接收允许的短句，不把自由文本、联系方式或模型分析作为理由展示。','未回原因缺失与超时'],['超时或旧记录','超时未得到有效判断。旧记录没有存下原因，不能追溯出具体理由。','未回原因缺失与超时']],
      '评论重放去重':[['重排后混入新行','之前记录甲、乙，现在读到乙、丙、甲。若是整屏重放，抵扣已见的乙、甲，只新增丙。','评论回看'],['同人同文又问一次','隔 5 秒或 3 分钟看到旧屏重放不多记。同一观众 3 分钟后新追加“有大码吗”应再记一条。记录两条不代表会连续回复两次。','回复节流与昵称'],['旧记录没有编号','无法仅凭文字证明是同一条。历史文件会保留这些行，重放时缺乏可用身份也有误判可能。','历史评论合并']],
      '自动读取商品列':[['只看见首屏','虚拟列表只显示当前位置附近的行。原页在前台时先收集可见部分，切走并空闲后再自动补读。','0.1.122 商品列读取'],['两页能否合并','账号、店铺、场次和商品身份都要核对。原页行标识不能拿来跨页比对。','商品跨页核对'],['补读时换场','丢弃迟到的上一场结果，按当前场次重新收集。','商品变动与重连']],
      '自动评论为何没回':[['没有采到','回百应看评论区是否加载。先恢复采集，再用一条新问题验证。','评论采集'],['有记录没建议','先排除旧批次、暂停和超龄，再检查关键词、链接号与多答案冲突。','标准答案匹配'],['有建议没发出','看是否还在等确认，再查倒数、发送间隔、上限和只读状态。','确认与自动发送']],
      '7 号预告':[['讲完再讲','7 号是预告，不会在 1 号讲完时自动执行。','分句与去重'],['现在讲 7 号','新的明确命令重新识别，再按讲解设置决定是否确认。','直接讲解']],
      '重复 5 号':[['复核超时','按最新有效规则提交一次，仍须通过页面检查。','安全拦截'],['明确否决','本次结束，不使用超时回退。','模型复核'],['中途改号','撤销旧复核，重新判断新号，旧结果不补切。','回应与改口']],
      '持续讲解':[['按钮灰','没有点击，不累计实点失败，等下轮。','再弹一次'],['需要滚屏','核对隐藏工作页与当前商品，不能安全操作就先停手。','严格隐藏执行'],['已接管','等人工恢复并核实当前讲解号。','接管与恢复']],
      '截图上传':[['尚未配对','先核对同一局域网与配对状态。','设备配对与解除'],['文字到了，图片不明','先按反馈编号和张次核对群记录，避免重复发送。','反馈重试与导出'],['查云端','另看 OSS 配置与存档回执。','反馈云端存档']]
    }[i.name]
    const peers = items.filter(x=>x.group===i.group)
    const next = related[i.name] || [1,2,3].slice(0,peers.length-1).map(d=>peers[(peers.indexOf(i)+d)%peers.length].name)
    return `<div class="eyebrow">${link('','总览')}　/　${i.group}</div>
    <h1>${i.name}</h1>
    <div class="legend"><strong class="${i.status && !i.status.includes('已发布')?'warn':''}">${i.status ? (i.source.startsWith('RD-')?i.source+' · ':'')+i.status : (i.source.startsWith('@')?'Mac 本机':'正式版 · 按配置生效')}</strong>
    <span>◆ 判断</span><span>↓ 通过</span><span class="warn">↳ 其他情况</span></div>
    ${lines[i.name]?'<div class="strip">'+lines[i.name].map(x=>'<b>'+x+'</b>').join('<i>→</i>')+'</div>':''}
    <div class="board flow">
    <div class="node"><small>起点</small>${i.input}</div>
    <i>↓</i><div class="node gate">◆　${i.gate}</div>
    <div class="fork"><div><i>↓ 是</i><div class="node good">${i.yes}</div>
    <i>↓</i><div class="node"><small>结果与核对</small>${i.result}</div></div>
    <div><i class="warn">↓ 否 / 异常</i><div class="node other">${i.no}</div></div></div></div>
    ${checks?'<div class="checks">'+checks.map(([question,answer,target])=>'<details><summary>'+question+'</summary><p>'+answer+'</p>'+link(target)+'</details>').join('')+'</div>':''}
    <div class="case"><b>现场示例</b>　${i.example}</div>
    <div class="category">关联流程</div><div class="links">${next.map(n=>link(n)).join('')}</div>`
  }
  function show(name) {
    mapped = name === '@map'
    el('#systems').setAttribute('aria-pressed',String(mapped))
    current = items.find(i=>i.name===name)
    if (current && ![...list.querySelectorAll('button')].some(b=>b.dataset.page===name)) reset()
    index()
    nav.classList.remove('open')
    article.innerHTML = (mapped ? map() : current ? detail(current) : overview()) +
      '<footer>依据 Windows 0.1.123 · 684d375 和 Mac 0.1.121 · 6aba403。切到开播配置后曾出现后台刷新变慢，复测通过，长时间运行仍待真机验证。图解不读取现场数据，不执行操作。</footer>'
    article.scrollTop = 0
    if (!mobile()) el('[aria-current]')?.scrollIntoView({block:'nearest'})
    if (name !== undefined) article.focus({preventScroll:true})
  }
  function search() {
    filter = el('input').value
    selected = el('select').value
    index()
    list.scrollTop = 0
    nav.classList.add('open')
  }
  el('input').oninput = el('select').onchange = search
  el('input').onfocus = el('input').onclick = () => nav.classList.add('open')
  el('input').onkeydown = e => { if(e.key==='Enter') list.querySelector('[data-page]')?.click() }
  root.onclick = e => {
    const b = e.target.closest('button')
    if (!nav.contains(e.target)) nav.classList.remove('open')
    if (!b) return
    if (b.id==='systems') show('@map')
    if (b.id==='leave') root.close()
    if (b.id==="atlasClear") reset()
    if (b.hasAttribute('data-page')) {if (!b.dataset.page) reset(); show(b.dataset.page)}
  }
  show()
}
