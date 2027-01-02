'use strict'
const $ = id => document.getElementById(id)
const text = (id, value) => { $(id).textContent = value }
const el = (tag, value) => Object.assign(document.createElement(tag), { textContent: value })
const number = n => n.toLocaleString('zh-CN')
const clock = n => new Date(n).toLocaleString('zh-CN', { hour12: false })
if (location.hash) {
  sessionStorage.setItem('access', location.hash.slice(1))
  history.replaceState(null, '', '/')
}
let selected, device, revision, dirty, sequence = 0, acceptanceRefreshing = false, lastAcceptance = null
function renderAcceptance(a) {
  if (!a) return
  if (typeof a.total === 'number') lastAcceptance = a
  const busy = acceptanceRefreshing || !!a.syncing
  $('refreshAcceptance').disabled = busy
  text('refreshAcceptance', busy ? '刷新中…' : '刷新验收清单')
  if (busy) {
    text('acceptanceMeta', '正在同步飞书验收清单…')
  } else if (a.syncedAt) {
    text('acceptanceMeta', '待验证 ' + number(a.pendingCount) + ' 项 · 较早版本已收起 ' + number(a.staleCount) + ' 项 · 共 ' + number(a.total) + ' 项 · 最近同步 ' + clock(a.syncedAt))
  } else {
    text('acceptanceMeta', '尚未同步 · 点击右侧刷新拉取飞书任务')
  }
  $('acceptanceError').hidden = !a.error
  text('acceptanceError', a.error || '')
}
let productsRefreshing = false
function renderProducts(p) {
  if (!p) return
  const busy = productsRefreshing || p.syncing
  $('refreshProducts').disabled = busy
  text('refreshProducts', busy ? '刷新中…' : '刷新产品信息表')
  text('productMeta', p.syncedAt
    ? number(p.products) + ' 个商品 · 已上架没填抖店商品ID ' + number(p.listedWithoutId) + ' 行 · 最近同步 ' + clock(p.syncedAt)
    : '尚未同步')
  const notes = [p.error, p.missingColumns.length ? '飞书里没找到这几列：' + p.missingColumns.join('、') : ''].filter(Boolean)
  $('productError').hidden = !notes.length
  text('productError', notes.join('；'))
}
function mediaSize(bytes) {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 ** 2) return (bytes / 1024).toFixed(1) + ' KB'
  if (bytes < 1024 ** 3) return (bytes / 1024 ** 2).toFixed(1) + ' MB'
  return (bytes / 1024 ** 3).toFixed(1) + ' GB'
}

let lastLibrary, mediaRevision = 0, mediaBusy = false
function renderMediaLibrary(library) {
  if (!library) return
  lastLibrary = library
  $('mediaBar').hidden = false
  const { folder, state, files, bytes, scannedAt, error } = library
  const scanning = state === 'scanning'
  $('chooseMediaFolder').disabled = mediaBusy || scanning
  $('rescanMedia').disabled = mediaBusy || scanning || !folder
  text('mediaMeta', state === 'ready' || scannedAt ? number(files) + ' 个文件　' + mediaSize(bytes) : '')
  text('mediaFolder', folder || '选择一个货号素材文件夹，内容变动后自动同步到已配对的直播电脑。')
  $('mediaScan').className = state === 'unavailable' ? 'err' : ''
  if (scanning) text('mediaScan', '正在扫描…')
  else if (state === 'unavailable') text('mediaScan', '扫描失败，' + (error || '请检查文件夹后重新扫描'))
  else text('mediaScan', scannedAt ? '最近扫描 ' + clock(scannedAt) : '')
}

for (const action of ['chooseMediaFolder', 'rescanMedia']) {
  $(action).onclick = async () => {
    mediaBusy = true
    renderMediaLibrary(lastLibrary)
    $('mediaResult').className = ''
    text('mediaResult', action === 'chooseMediaFolder' ? '请在访达中选择货号素材文件夹…' : '正在扫描…')
    try {
      const result = await api(action)
      text('mediaResult', '')
      if (result.mediaLibrary) {
        ++mediaRevision
        lastLibrary = result.mediaLibrary
      }
    } catch (err) {
      $('mediaResult').className = 'err'
      text('mediaResult', err.message)
    } finally {
      mediaBusy = false
      renderMediaLibrary(lastLibrary)
    }
  }
}

const mediaRows = new Map()
const mediaPhases = {
  unpaired: '尚未配对', local: '使用本地文件夹', offline: '连接中断', waiting: '等待素材', checking: '正在核对',
  ready: '同步完成', unsupported: '请升级管理后台'
}
function createMediaRow({ id, name }) {
  const row = el('div', '')
  const status = el('span', '')
  status.className = 'media-sync'
  const retry = el('button', '重新同步')
  retry.setAttribute('aria-label', '重新同步' + name + '的素材')
  const notice = el('small', '')
  notice.setAttribute('role', 'status')
  retry.onclick = async () => {
    retry.disabled = true
    try {
      const result = await api('retryMedia', { id })
      notice.className = 'ok'
      notice.textContent = result.queued ? '上线后将重新同步' : '已请求重新同步'
    } catch (err) {
      notice.className = 'err'
      notice.textContent = err.message
    } finally { retry.disabled = false }
  }
  row.append(el('b', name), status, retry, notice)
  $('mediaDevices').append(row)
  return { row, status, retry, notice }
}

function renderMediaDevices(devices) {
  for (const [id, { row }] of mediaRows) {
    if (!devices.some(d => d.id === id)) { row.remove(); mediaRows.delete(id) }
  }
  for (const d of devices) {
    if (!mediaRows.has(d.id)) mediaRows.set(d.id, createMediaRow(d))
    const { status, retry, notice } = mediaRows.get(d.id)
    if (d.online && notice.className === 'ok') notice.textContent = ''
    const sync = d.data?.mediaSync
    const phase = sync?.phase
    retry.hidden = !d.seen || !Number.isSafeInteger(sync?.files) || ['local', 'unpaired', 'unsupported'].includes(phase)
    if (!d.seen) { status.textContent = '等待连接'; continue }
    if (!Number.isSafeInteger(sync?.files)) { status.textContent = d.online ? '请升级 Windows 客户端' : '离线，缓存状态未知'; continue }
    if (retry.hidden) { status.textContent = (d.online ? '' : '离线，') + mediaPhases[phase]; continue }
    const cached = '已缓存 ' + number(sync.files) + ' 个文件'
    if (!d.online) { status.textContent = '离线，' + cached; continue }
    if (phase === 'downloading' && Number.isSafeInteger(sync.done) && Number.isSafeInteger(sync.total) && sync.total > 0) {
      const progress = el('progress', '')
      progress.setAttribute('aria-label', d.name + '的素材同步进度')
      progress.max = sync.total
      progress.value = sync.done
      status.replaceChildren(progress, Math.floor(100 * sync.done / sync.total) + '%　' + mediaSize(sync.done) + ' / ' + mediaSize(sync.total), el('small', cached))
    } else if (phase === 'error') {
      const failure = el('span', sync.error)
      failure.className = 'err'
      status.replaceChildren(failure, el('small', cached))
    } else {
      status.textContent = (mediaPhases[phase] || '等待同步') + '，' + cached
    }
  }
}

async function api(action, fields = {}) {
  const res = await fetch('/api', {
    method: 'POST', headers: { Authorization: 'Bearer ' + sessionStorage.getItem('access'), 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, ...fields })
  })
  if (!res.ok) throw Error('请从 Mac 的启动文件重新打开后台')
  const data = await res.json()
  if (action === 'saveReplyBook' && data.bindingReview) return data
  if (data.error) throw Error(data.error)
  return data
}
const RENDERING_LABELS = { ok: '正常', stalled: '停刷新', unknown: '未测量' }
const BG_PHASE_LABELS = {
  ready: '后台就绪',
  visible: '原页在前台',
  confirmable: '浏览页待确认同场', // 只有 0.1.143 及更早的版本会报
  checking: '正在核验同场',
  paused: '后台已暂停',
  loading: '页面加载中',
  focused: '原页持有焦点',
  idle: '未启用/未开播'
}
const PROBE_STAGE_LABELS = {
  waitingReady: '等待页面就绪',
  rulesPending: '等待规则识别',
  loginPage: '停在登录页',
  pageOther: '不在中控台页',
  notLiveYet: '尚未开播',
  browsingFlagMissing: '缺少浏览标记',
  urlMismatch: '地址不一致',
  mainFrameLoading: '主框架加载中',
  homeLoading: '首页加载中',
  syncMismatch: '同场身份不匹配',
  ok: '核验通过'
}
const MISSING_FIELD_LABELS = { account: '账号', shop: '店铺', room: '场次' }
const VOICE_CODE_LABELS = {
  notLive: '未开播待机',
  paused: '暂停断开',
  silent: '静音休眠',
  connecting: '连接中',
  listening: '监听中',
  reconnecting: '重连中',
  fatal: '语音异常',
  replay: '回放模式',
  stopped: '已停止',
  off: '未启动',
  disabled: '已禁用',
  idle: '空闲',
  error: '出错',
  noKey: '未填密钥',
  unknown: '未知'
}
const PAGE_LABELS = { liveConsole: '中控台', login: '登录页', other: '其他页', unknown: '未知' }

function showDiagnostics(live, diag) {
  if (!diag) {
    text('diagUpdated', '')
    $('diagnostics').replaceChildren(el('p', '当前设备尚未上报实时诊断（请确认 Windows 客户端已升级）'))
    return
  }
  text('diagUpdated', diag.collectedAt ? '采集于 ' + clock(diag.collectedAt) : '')
  const grid = el('div', '')
  grid.className = 'diag-grid'
  const addItem = (label, value, cls = '') => {
    const item = el('div', '')
    item.className = 'diag-item'
    item.append(el('small', label))
    const v = el('b', value)
    if (cls) v.className = cls
    item.append(v)
    grid.append(item)
  }
  const liveText = live
    ? (typeof diag.liveElapsedMin === 'number' ? '直播中 · 已播 ' + number(diag.liveElapsedMin) + ' 分钟' : '直播中 · 时长未知')
    : '未开播'
  addItem('开播状态与时长', liveText, live ? 'ok' : '')
  addItem('页面操作模式', diag.readOnly ? '只读' : '可操作', diag.readOnly ? 'warn' : 'ok')
  const renderLabel = RENDERING_LABELS[diag.pageRendering] ?? '未测量'
  addItem('百应帧心跳', renderLabel, diag.pageRendering === 'ok' ? 'ok' : diag.pageRendering === 'stalled' ? 'warn' : '')
  const cartKnown = typeof diag.cart?.known === 'number' ? number(diag.cart.known) : '0'
  const cartTotal = typeof diag.cart?.total === 'number' ? number(diag.cart.total) : '未知'
  const cartSuffix = diag.cart?.complete ? '（已读全）' : (typeof diag.cart?.total === 'number' ? '（估计总数）' : '')
  addItem('商品读数', cartKnown + ' / ' + cartTotal + cartSuffix)
  const bg = diag.background
  if (bg) {
    const phaseText = (BG_PHASE_LABELS[bg.phase] ?? bg.phase) +
      ' · 入口' + (bg.canEnterBrowse ? '可用' : '不可用') +
      ' · 副本' + (bg.hasBrowseCopy ? '已打开' : '无') +
      (bg.reason ? '（' + bg.reason + '）' : '')
    addItem('后台工作页阶段', phaseText, bg.phase === 'ready' ? 'ok' : bg.phase === 'paused' ? 'warn' : '')
    const stageText = bg.probeStage ? ((PROBE_STAGE_LABELS[bg.probeStage] ?? bg.probeStage) + ' (' + bg.probeStage + ')') : '—'
    addItem('核验阶段 (probeStage)', stageText, bg.probeStage === 'ok' ? 'ok' : '')
    const missingText = Array.isArray(bg.missingFields) && bg.missingFields.length
      ? bg.missingFields.map(f => MISSING_FIELD_LABELS[f] ?? f).join('、')
      : '无'
    addItem('缺失身份字段', missingText, Array.isArray(bg.missingFields) && bg.missingFields.length ? 'warn' : 'ok')
  } else {
    addItem('后台工作页阶段', '未上报')
    addItem('核验阶段 (probeStage)', '—')
    addItem('缺失身份字段', '—')
  }
  const voiceCode = diag.voice?.code ?? 'unknown'
  const voiceText = (VOICE_CODE_LABELS[voiceCode] ?? voiceCode) + (diag.voice?.mic ? ' · 麦克风：' + diag.voice.mic : '')
  addItem('语音与麦克风状态', voiceText, voiceCode === 'listening' ? 'ok' : (voiceCode === 'fatal' || voiceCode === 'error') ? 'warn' : '')

  const recentBox = el('div', '')
  recentBox.className = 'diag-recent'
  recentBox.append(el('small', '最近脱敏诊断码（最多 5 条）'))
  const codes = Array.isArray(diag.recentDiag) ? diag.recentDiag.slice(-5) : []
  if (codes.length) {
    const list = el('ul', '')
    for (const c of codes) {
      const li = el('li', '')
      li.append(el('code', c))
      list.append(li)
    }
    recentBox.append(list)
  } else {
    recentBox.append(el('p', '暂无诊断码'))
  }
  $('diagnostics').replaceChildren(grid, recentBox)
}

function showProbes(probes) {
  const rows = Array.isArray(probes) ? probes : []
  if (!rows.length) {
    $('probes').replaceChildren(el('p', '暂未收到百应结构探针'))
    return
  }
  const table = el('table', '')
  const head = table.insertRow()
  for (const h of ['文件名', '时间', '版本', '页面 / 开播', '商品 / 按钮组 / 缺失']) head.append(el('th', h))
  for (const p of rows) {
    const tr = table.insertRow()
    tr.insertCell().textContent = p.file || '—'
    tr.insertCell().textContent = p.exportedAt ? clock(p.exportedAt) : '—'
    tr.insertCell().textContent = p.appVersion ? 'v' + p.appVersion : '—'
    tr.insertCell().textContent = (PAGE_LABELS[p.page] ?? p.page ?? '未知') + ' · ' + (p.live ? '直播中' : '未开播')
    tr.insertCell().textContent = number(p.cartCount ?? 0) + ' / ' + number(p.buttonGroups ?? 0) + ' / ' + number(p.missingCount ?? 0)
  }
  $('probes').replaceChildren(table)
}

function showUsage(rows) {
  const table = el('table', '')
  const head = table.insertRow()
  for (const h of ['模型', '次数', '输入 Token', '输出 Token', '语音用量', '缺用量']) head.append(el('th', h))
  for (const r of rows) {
    const tr = table.insertRow()
    const speech = r.seconds ? (r.seconds / 3600).toFixed(2) + ' 小时' : r.characters ? number(r.characters) + ' 字符' : '—'
    for (const v of [r.model, r.calls, r.input, r.output, speech, r.missing]) tr.insertCell().textContent = number(v)
  }
  $('usage').replaceChildren(rows.length ? table : el('p', '暂无用量记录'))
}
function read(s) {
  revision = s.revision
  dirty = false
  $('model').value = s.deepseek ? s.model : 'deepseek-flash'
  $('intent').value = s.deepseek ? s.intentModel : ''
  $('key').value = ''
  $('key').required = !(s.deepseek && s.hasKey)
  $('clear').disabled = $('key').required
  $('thinking').checked = s.deepseek && s.thinking
  $('source').value = s.source
  $('interval').value = s.minIntervalSec
  $('maximum').value = s.maxPerSession
  $('knowledge').value = s.knowledge
}
function reset(id) {
  $('models').reset()
  $('comments').reset()
  selected = id
  revision = null
  dirty = false
}
async function refresh() {
  const n = ++sequence
  const revisionAtStart = mediaRevision
  try {
    const { devices, ip, acceptance, products, mediaLibrary, replyBook } = await api('list')
    if (n !== sequence) return
    renderAcceptance(acceptance)
    renderProducts(products)
    if (revisionAtStart === mediaRevision) renderMediaLibrary(mediaLibrary)
    renderMediaDevices(devices)
    updateReplyBook(replyBook)
    text('network', '局域网　' + ip + '　·　' + devices.filter(d => d.online).length + ' 台在线')
    device = devices.find(d => d.id === selected) ?? devices[0]
    if (selected !== device?.id) reset(device?.id)
    $('devices').replaceChildren(...devices.map(d => {
      const button = el('button', d.name)
      if (d.id === selected) button.className = 'selected'
      const state = el('small', (d.online ? '● 在线' : d.seen ? '○ 离线' : '○ 等待连接') + (d.data ? '　v' + d.data.version : ''))
      if (d.online) state.className = 'ok'
      button.append(state)
      if (replyBook) button.append(el('small', '评论知识库 · ' + replyDeviceStatus(d, replyBook)))
      button.onclick = () => {
        if (selected !== d.id && (!dirty || confirm('放弃本页尚未下发的修改？'))) { reset(d.id); refresh() }
      }
      return button
    }))
    $('welcome').hidden = !!device
    $('detail').hidden = !device
    if (!device) return
    text('name', device.name)
    text('status', device.seen ? (device.online ? '在线' : '离线') + '　最近同步 ' + clock(device.seen) : '等待 Windows 连接，配对码遗失可移除此设备后重新添加。')
    text('result', device.pending ? '正在等待 Windows 确认…' : device.result || '')
    const s = device.data
    $('report').hidden = !s
    if (!s) return
    if (!dirty && revision !== s.revision) read(s)
    const lock = !device.online ? '离线时仅供查看' : device.pending ? '等待设备回执' : s.live ? '正在直播，暂停下发' : s.editing ? '请先关闭 Windows 开播配置窗口' : revision !== s.revision ? '配置已变化，请重新读取' : ''
    $('controls').disabled = !!lock
    text('lock', lock)
    const stats = [['版本',s.version],['直播',s.live ? '直播中' : '未开播'],['控制台',s.mode === 'paused' ? '暂停' : '运行中'],['当前告警',s.alerts.length]]
    $('stats').replaceChildren(...stats.map(([k,v]) => { const box = el('div',k); box.append(el('b',v)); return box }))
    showDiagnostics(s.live, s.diagnostics)
    showProbes(device.probes)
    showUsage(s.usage)
    $('alerts').replaceChildren(...(s.alerts.length ? s.alerts.map(a => el('p', clock(a.at) + '　' + a.code + '　' + a.message)) : [el('p','暂无告警')]))
    text('provider', '当前模型 ' + (s.model || '未配置') + ' · ' + (s.hasKey ? '已有密钥' : '未设置密钥') + (s.deepseek ? '' : ' · 下发将切换到 DeepSeek，影响评论回复、判断口令和播素材'))
    text('reply', (s.enabled ? '已开启' : '未开启') + ' · ' + (s.level === 'auto' ? '倒数后自动发' : '我确认后再发'))
  } catch { text('network', '后台连接中断，请重新打开启动文件'); $('controls').disabled = true }
}
$('controls').oninput = () => { dirty = true }
$('add').onclick = () => {
  if (dirty && !confirm('放弃尚未下发的修改？')) return
  $('create').hidden = false
  $('created').hidden = true
  $('label').value = ''
  text('copy','复制配对码')
  $('pair').showModal()
}
$('create').onsubmit = async e => {
  e.preventDefault()
  try {
    const r = await api('pair', { name: $('label').value })
    $('create').hidden = true
    $('created').hidden = false
    $('code').value = r.code
    reset(r.id)
    await refresh()
  } catch (err) { alert(err.message) }
}
$('close').onclick = () => $('pair').close()
$('pair').onclose = () => { $('code').value = '' }
for (const [button, id] of [['copy','code'],['copyKnowledge','knowledge']]) {
  $(button).onclick = async () => {
    try { await navigator.clipboard.writeText($(id).value); text(button,'已复制') }
    catch { $(id).select(); alert('请按 ⌘C 复制') }
  }
}
$('refresh').onclick = () => { if (!dirty || confirm('放弃本页尚未下发的修改？')) { reset(selected); refresh() } }
$('remove').onclick = async () => {
  if (!confirm('移除 ' + device.name + ' 并作废配对码？设备上的原配置仍保留。')) return
  try { await api('remove', { id: selected }); reset(); refresh() } catch (err) { alert(err.message) }
}
async function send(kind, message, values) {
  if (!confirm(device.name + ' · ' + message)) return
  try {
    await api('change', { id: selected, change: { kind, revision, ...values } })
    $('key').value = ''
    dirty = false
    revision = null
  } catch (err) { alert(err.message) }
  refresh()
}
$('models').onsubmit = e => {
  e.preventDefault()
  send('model', '将覆盖此设备的模型设置，并重新读取本页其他字段。确认下发？', {
    key: $('key').value.trim() || undefined, model: $('model').value.trim(), intentModel: $('intent').value.trim(), thinking: $('thinking').checked
  })
}
$('clear').onclick = () => send('clearKey', '确认清除此设备上的 DeepSeek 密钥？', {})
$('comments').onsubmit = e => {
  e.preventDefault()
  if (Array.from($('knowledge').value).length > 20000) return alert('知识库超过 2 万字')
  send('comments', '将替换评论配置和本机知识库正文，并重新读取本页其他字段。确认下发？', {
    source: $('source').value, knowledge: $('knowledge').value, minIntervalSec: Number($('interval').value), maxPerSession: Number($('maximum').value)
  })
}
$('refreshAcceptance').onclick = async () => {
  if (acceptanceRefreshing) return
  acceptanceRefreshing = true
  renderAcceptance({ ...(lastAcceptance ?? { total: 0, pendingCount: 0, syncedAt: null }), syncing: true, error: '' })
  try {
    const { acceptance } = await api('refreshAcceptance')
    acceptanceRefreshing = false
    renderAcceptance(acceptance)
  } catch (err) {
    acceptanceRefreshing = false
    renderAcceptance({ ...(lastAcceptance ?? { total: 0, pendingCount: 0, syncedAt: null }), syncing: false, error: err.message })
  }
}
$('refreshProducts').onclick = async () => {
  if (productsRefreshing) return
  productsRefreshing = true
  $('refreshProducts').disabled = true
  let next
  try {
    next = (await api('refreshProducts')).products
    if (next.error?.includes('少了一半以上') && confirm(next.error.split('，先没更新')[0] + '。确认飞书里是对的，照样更新？')) next = (await api('refreshProducts', { force: true })).products
  } catch (err) { alert(err.message) }
  productsRefreshing = false
  if (next) renderProducts(next)
  else $('refreshProducts').disabled = false
}

function replyDeviceStatus(d, meta) {
  const info = d.data?.replyBook
  if (!info) return d.online ? '请升级 Windows 客户端' : '等待连接'
  if (info.error) return info.error
  if (info.source === 'local') return '使用本机'
  if (!meta.rev) return info.rev ? '使用上次同步的缓存版本' : '等待发布，暂用本机'
  return meta.rev === info.rev ? '已同步' : '待同步'
}

function setupReplyBook() {
  const fields = {
    material: '材质', sizing: '尺码建议', colors: '颜色款式', season: '季节场景',
    sellingPoints: '卖点', faq: '常见问答', avoid: '不能说'
  }
  const shops = { one: '1 店', two: '2 店' }
  let draft, scope, catalog, rev, latest, changed = false
  const editor = $('replyEditor')
  const dialog = $('replyDialog')

  function status(message) {
    const stale = draft && latest && latest.rev !== rev
    text('replyWarning', latest?.error || (stale ? '已发布的内容有更新。请先复制要保留的修改，再重新读取。' : ''))
    if (message) text('replyNotice', message)
    $('publishReplyBook').disabled = editor.disabled || (!changed && !rev) || stale || !!latest?.error
    text('publishReplyBook', rev && !changed ? '重新发布' : '发布知识库')
    text('replyMeta', changed ? '草稿未发布' : latest?.error || (latest?.updatedAt
      ? latest.count + ' 款商品 · 发布于 ' + clock(latest.updatedAt) : '尚未发布'))
  }
  function markChanged() {
    changed = true
    status('修改仅保留在本页，收起后可继续编辑。')
  }
  window.addEventListener('beforeunload', event => {
    if (changed) { event.preventDefault(); event.returnValue = true }
  })

  function productName(entry) {
    const items = [catalog.get(entry.one), catalog.get(entry.two)].filter(Boolean)
    const names = new Set(items.flatMap(item => [...item.skus, item.title]).filter(Boolean))
    return [...names].join(' · ')
  }
  function addProduct(ids) {
    const entry = { ...ids, knowledge: {}, answers: [] }
    draft.entries.push(entry)
    $('replySearch').value = ''
    markChanged()
    select(entry)
    $('replyEntries').lastElementChild.scrollIntoView?.({ block: 'nearest' })
  }
  function showProducts() {
    const query = $('replySearch').value.trim().toLowerCase()
    const used = new Set()
    text('replyCount', '商品 · ' + draft.entries.length)
    $('replyEntries').replaceChildren()
    for (const entry of draft.entries) {
      const ids = [entry.one, entry.two].filter(Boolean)
      ids.forEach(id => used.add(id))
      const name = productName(entry)
      if (![name, ...ids].some(s => s.toLowerCase().includes(query))) continue
      const button = el('button', name || '手动添加的商品')
      for (const key of Object.keys(shops)) {
        if (entry[key]) button.append(el('small', shops[key] + ' ' + entry[key]))
      }
      if (!ids.length) button.append(el('small', '待填商品 ID'))
      button.setAttribute('aria-current', entry === scope)
      button.onclick = () => select(entry)
      $('replyEntries').append(button)
    }
    const results = $('replyCatalog')
    results.replaceChildren()
    if (!query) return
    results.append(el('small', '从飞书添加'))
    for (const item of catalog.values()) {
      if (used.has(item.id) || ![item.id, item.title, ...item.skus].some(s => s.toLowerCase().includes(query))) continue
      const name = [...item.skus, item.title].filter(Boolean).join(' · ')
      if (!item.shop || item.conflict) {
        results.append(el('small', name + ' ' + item.id + (item.conflict ? ' 店铺冲突' : ' 店铺未知') + '，请核实后手动添加'))
        continue
      }
      const button = el('button', name)
      const ids = { [item.shop]: item.id }
      const peer = catalog.get(item.peer)
      if (peer?.peer === item.id && peer.shop && peer.shop !== item.shop && !peer.conflict && !used.has(peer.id)) {
        ids[peer.shop] = peer.id
        used.add(peer.id)
      }
      button.append(el('small', Object.entries(ids).map(([key, id]) => shops[key] + ' ' + id).join(' / ')))
      button.onclick = () => addProduct(ids)
      results.append(button)
    }
    if (results.childElementCount === 1) results.append(el('small', '没有可添加的匹配商品'))
  }
  function showBinding() {
    text('replyProductName', productName(scope) || '商品知识')
    $('replyConflict').hidden = ![scope.one, scope.two].some(id => {
      const item = catalog.get(id)
      return item?.conflict && !item.shop
    })
    showProducts()
  }
  function field(label, key, object, multiline = false) {
    const node = el('label', label)
    const input = document.createElement(multiline ? 'textarea' : 'input')
    input.name = key
    input.value = key === 'keywords' ? object.keywords.join('、') : object[key] || ''
    input.oninput = () => {
      if (key === 'keywords') object.keywords = input.value.split(/[、,，;；\n]+/).map(s => s.trim()).filter(Boolean)
      else if (input.value.trim() || key === 'answer') object[key] = input.value
      else delete object[key]
      markChanged()
    }
    node.append(input)
    return node
  }
  function showAnswers() {
    const { answers } = scope
    text('replyQuestions', (scope === draft ? '通用问答' : '商品问答') + ' · ' + answers.length + ' / 60')
    $('addReplyAnswer').disabled = answers.length >= 60
    $('replyAnswers').replaceChildren(...answers.map((qa, index) => {
      const row = el('div', '')
      row.className = 'reply-question'
      const head = el('div', '')
      head.className = 'row'
      const remove = el('button', '移除问答')
      remove.onclick = () => {
        if (!confirm('从草稿移除这条问答？')) return
        answers.splice(index, 1)
        markChanged()
        showAnswers()
      }
      head.append(el('b', '问题 ' + (index + 1)), remove)
      const main = el('div', '')
      main.className = 'two'
      main.append(field('关键词（用顿号或逗号分隔）', 'keywords', qa), field('共用回答', 'answer', qa))
      const overrides = el('details', '')
      overrides.open = !!(qa.one || qa.two)
      const pair = el('div', '')
      pair.className = 'two'
      pair.append(field('1 店回答', 'one', qa), field('2 店回答', 'two', qa))
      overrides.append(el('summary', '分店回答'), pair)
      row.append(head, main, overrides)
      return row
    }))
  }
  function select(next) {
    scope = next
    const common = scope === draft
    $('replyGeneral').hidden = !common
    $('replyProduct').hidden = common
    $('replyCommon').setAttribute('aria-current', common)
    if (common) {
      $('replyRules').value = draft.text
      showProducts()
    } else {
      $('replyOne').value = scope.one || ''
      $('replyTwo').value = scope.two || ''
      $('replyFields').replaceChildren(...Object.entries(fields).map(([key, label]) => field(label, key, scope.knowledge, true)))
      showBinding()
    }
    showAnswers()
    $('replyContent').scrollTop = 0
  }
  $('replySearch').oninput = showProducts
  $('replyCommon').onclick = () => select(draft)
  $('replyRules').oninput = () => { draft.text = $('replyRules').value; markChanged() }
  $('addReplyEntry').onclick = () => { addProduct({}); $('replyOne').focus() }
  for (const [key, id] of [['one', 'replyOne'], ['two', 'replyTwo']]) {
    $(id).oninput = () => {
      if ($(id).value.trim()) scope[key] = $(id).value.trim()
      else delete scope[key]
      markChanged()
      showBinding()
    }
  }
  $('removeReplyEntry').onclick = () => {
    if (!confirm('从草稿移除这款商品及其问答？飞书产品信息表不会变。')) return
    draft.entries.splice(draft.entries.indexOf(scope), 1)
    markChanged()
    select(draft)
  }
  $('addReplyAnswer').onclick = () => {
    scope.answers.push({ keywords: [], answer: '' })
    markChanged()
    showAnswers()
    $('replyAnswers').lastElementChild.querySelector('input').focus()
  }

  function validate() {
    const used = new Set()
    if (Array.from(draft.text).length > 6000) { select(draft); return '全店规则超过 6000 字' }
    for (const entry of [draft, ...draft.entries]) {
      if (entry !== draft) {
        if (!entry.one && !entry.two) { select(entry); return '请至少填写一家店的商品 ID' }
        for (const key of Object.keys(shops)) {
          const id = entry[key]
          if (!id) continue
          const shop = catalog.get(id)?.shop
          if (shop && shop !== key) { select(entry); return shops[key] + '商品 ID 在飞书中属于' + shops[shop] + '，请核对' }
          if (!/^[1-9]\d{14,21}$/.test(id)) { select(entry); return '商品 ID 应为 15 至 22 位数字，首位不能为 0' }
          if (used.has(id)) { select(entry); return '商品 ID 重复，请核对两个店铺及其他商品' }
          used.add(id)
        }
        for (const [key, value] of Object.entries(entry.knowledge)) {
          if (Array.from(value).length > 1000) {
            select(entry)
            $('replyKnowledge').open = true
            $('replyFields').querySelector('[name=' + key + ']').focus()
            return fields[key] + '超过 1000 字'
          }
        }
      }
      for (const [index, qa] of entry.answers.entries()) {
        const answers = [qa.answer, qa.one, qa.two].filter(s => s?.trim())
        let error
        if (!qa.keywords.length || qa.keywords.some(k => /[*＊]/.test(k))) error = '请填关键词，不能使用星号'
        else if (!answers.length) error = '请至少填一个回答'
        else if (answers.some(s => Array.from(s.trim()).length > 50 || /^[*＊]$/.test(s.trim()))) error = '回答限 50 字，不能只填星号'
        if (error) {
          select(entry)
          const row = $('replyAnswers').children[index]
          row.querySelector('details').open = true
          row.querySelector('input').focus()
          return '问题 ' + (index + 1) + ' · ' + error
        }
      }
    }
  }

  const review = $('replyBindingReview')
  $('cancelReplyBindings').onclick = () => review.close()
  $('keepReplyBindings').onclick = () => review.close('keep')
  function confirmBindings(conflicts) {
    text('replyBindingTitle', conflicts.length + ' 款商品的配对与飞书不同')
    $('replyBindingList').replaceChildren(...conflicts.map(({ one, two, expected }) => {
      const lines = [`草稿　1 店 ${one} ↔ 2 店 ${two}`]
      if (expected.two) lines.push(`飞书　1 店 ${one} ↔ 2 店 ${expected.two}`)
      if (expected.one) lines.push(`飞书　1 店 ${expected.one} ↔ 2 店 ${two}`)
      return el('li', lines.join('\n'))
    }))
    $('replyBindingList').scrollTop = 0
    review.returnValue = ''
    review.showModal()
    return new Promise(resolve => { review.onclose = () => resolve(review.returnValue === 'keep') })
  }

  async function request(publish) {
    editor.disabled = true
    $('reloadReplyBook').disabled = true
    status(publish ? '正在发布…' : '正在读取…')
    const index = publish ? draft.entries.indexOf(scope) : -1
    try {
      let data = publish ? await api('saveReplyBook', { rev, book: draft }) : await api('getReplyBook')
      while (publish && data.bindingReview) {
        const { conflicts, digest } = data.bindingReview
        if (!dialog.open || !(await confirmBindings(conflicts))) return status('已取消发布，请核对草稿中的商品 ID。')
        data = await api('saveReplyBook', { rev, book: draft, confirmBindings: digest })
      }
      catalog = new Map(data.catalog.map(item => [item.id, item]))
      rev = data.rev
      draft = data.book
      latest = { rev, updatedAt: data.updatedAt, count: draft.entries.length }
      changed = false
      $('replySearch').value = ''
      select(draft.entries[index] || draft)
      status(rev ? '已发布 · ' + clock(data.updatedAt) : '尚未发布。使用 Mac 知识库的电脑沿用缓存，首次同步前使用本机知识库。')
      if (publish) refresh()
    } catch (err) {
      status(err.message + (changed ? '。草稿已保留。' : ''))
    } finally {
      editor.disabled = !draft
      $('reloadReplyBook').disabled = false
      status()
    }
  }
  $('publishReplyBook').onclick = () => {
    const error = validate()
    if (error) return status(error)
    const empty = !draft.text.trim() && !draft.answers.length && !draft.entries.length
    if (confirm((empty ? '确认清空并发布知识库？' : '确认发布整份知识库？') + '使用 Mac 知识库的直播电脑同步后生效。')) request(true)
  }
  $('reloadReplyBook').onclick = () => {
    if (!changed || confirm('放弃本页未发布的修改，读取最新版？')) request(false)
  }
  $('openReplyBook').onclick = () => {
    dialog.showModal()
    if (!changed && !$('reloadReplyBook').disabled) request(false)
  }
  $('closeReplyBook').onclick = () => dialog.close()
  return meta => { latest = meta; status() }
}

const updateReplyBook = setupReplyBook()
refresh()
setInterval(refresh, 5000)
