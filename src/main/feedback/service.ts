/**
 * 反馈的总控：运营点“提交” → 先存这台电脑 → 再送阿里云和飞书群。不依赖 Electron。
 *
 * - 只有运营点过“提交”的才往外发。没送成是网络问题的过会儿自动再试；地址、密钥不对这类要先改的，等运营点“重新发送”。
 * - 两处互不依赖，填了哪个送哪个；都没填就只存本机。
 * - 送出去的自动内容就是运营在界面上看到的那一份（按 previewId 取），不重新读。
 * - 先传阿里云再发飞书：群里的消息要写清楚截图和全文在不在阿里云上。
 * - 阿里云的位置先写一个没有内容的小文件，不带密钥去读；读得到说明位置公开，就不传。
 */
import { createHash, randomBytes } from 'node:crypto'
import { copyFile, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PREVIEW_MAX_AGE_MS } from '@shared/feedback'
import type { FeedbackChannel, FeedbackDelivery, FeedbackInput, FeedbackPreview, FeedbackProgress, FeedbackRecord, FeedbackResult, FeedbackSection } from '@shared/feedback'
import type { OssClient, OssCredentials, OssResult } from '../backup/oss'
import { MAX_JPEG, type FeedbackImageReport, type ImageReceipt } from '../admin/wire'
import { feishuBody, sendToFeishu, testBody, type FeishuFetch } from './feishu'
import { scrubSecrets } from './redact'
import { fullText, type Attached, type ReportHead } from './report'

export const RETENTION_MS = 90 * 24 * 60 * 60_000
export const MAX_IMAGES = 4
export const MAX_DESCRIPTION = 2000
export const MAX_DOING = 300
const MINUTE = 60_000
const RETRY_MS = [MINUTE, 5 * MINUTE, 15 * MINUTE, 30 * MINUTE, 60 * MINUTE]
const START_DELAY_MS = 30_000
const ID = /^\d{8}-\d{6}-[0-9a-f]{4}$/
const TEXT_FILE = '反馈.txt'
const imageFile = (n: number): string => `截图${n}.jpg`
const CHANNELS: FeedbackChannel[] = ['oss', 'feishu']
const digest = (jpeg: Buffer) => createHash('sha256').update(jpeg).digest('hex')

/** 存盘的样子（每条反馈一个文件夹：record.json、反馈.txt、截图N.jpg） */
interface Stored {
  head: ReportHead
  tracking?: FeedbackProgress
  attached: Attached[]
  delivery: Record<FeedbackChannel, FeedbackDelivery>
  groupImages?: FeedbackRecord['groupImages']
  groupPeer?: string
  shotHashes?: string[]
  /** 在桶里的目录。第一次传时定下来，重试还写同一处 */
  ossDir?: string
}

export interface OssTarget {
  creds: OssCredentials
  prefix: string
  device: string
}

export interface FeedbackServiceOptions {
  dir: string
  version: string
  /** 现读一份自动带上的内容 */
  collect(happenedAt: number | undefined, now: number): Promise<FeedbackSection[]>
  webhook(): string | undefined
  ossTarget(): OssTarget | undefined
  secrets(): string[]
  oss: OssClient
  fetch: FeishuFetch
  imageRelay?: {
    peerId(): string | undefined
    send(peerId: string, report: FeedbackImageReport): Promise<ImageReceipt>
  }
  /** false：假页面模式，只存本机，不往外发 */
  online: boolean
  onChange(records: FeedbackRecord[]): void
  now?: () => number
}

export interface FeedbackService {
  trackingIds(): string[]
  updateTracking(rows: unknown[]): void
  preview(happenedAt?: number): Promise<FeedbackPreview>
  /** 收下一张已经转好的 JPEG，返回编号 */
  addImage(jpeg: Buffer): string
  removeImage(id: string): void
  submit(input: unknown): Promise<FeedbackResult & { record?: FeedbackRecord }>
  list(): Promise<FeedbackRecord[]>
  retry(id: string): Promise<FeedbackResult>
  text(id: string): Promise<string>
  exportTo(id: string, folder: string): Promise<string>
  testWebhook(): Promise<FeedbackResult>
  /** 启动后过一会儿：清掉 90 天前的，把上次没送成的再送一次 */
  start(): void
  stop(): void
  /** 等正在发的告一段落（测试用） */
  settled(): Promise<void>
}

const pad = (n: number): string => String(n).padStart(2, '0')

function newId(at: number): string {
  const d = new Date(at)
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${randomBytes(2).toString('hex')}`
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

export function createFeedbackService(options: FeedbackServiceOptions): FeedbackService {
  const now = options.now ?? Date.now
  const previews = new Map<string, FeedbackPreview>()
  const images = new Map<string, Buffer>()
  const sending = new Set<string>()
  let records: Map<string, Stored> | undefined
  let loading: Promise<Map<string, Stored>> | undefined
  let chain: Promise<void> = Promise.resolve()
  let timer: NodeJS.Timeout | undefined
  let round = 0
  let stopped = false
  let offset = 0

  /** 只留最近的几份，窗口关了没提交的不会越积越多 */
  const keep = <T>(map: Map<string, T>, value: T, max: number, id = randomBytes(6).toString('hex')): string => {
    map.set(id, value)
    while (map.size > max) map.delete(map.keys().next().value!)
    return id
  }

  const load = (): Promise<Map<string, Stored>> =>
    (loading ??= (async () => {
      const map = new Map<string, Stored>()
      for (const id of (await readdir(options.dir).catch(() => [] as string[])).filter((n) => ID.test(n)).sort()) {
        try {
          const r = JSON.parse(await readFile(join(options.dir, id, 'record.json'), 'utf8')) as Stored
          if (now() - r.head.createdAt > RETENTION_MS) await rm(join(options.dir, id), { recursive: true, force: true })
          else map.set(id, r)
        } catch {
          // 写到一半断电留下的，读不了就跳过
        }
      }
      return (records = map)
    })())

  const save = async (r: Stored): Promise<void> => {
    const file = join(options.dir, r.head.id, 'record.json')
    await writeFile(`${file}.tmp`, JSON.stringify(r), 'utf8')
    await rename(`${file}.tmp`, file)
  }

  const view = ({ head, attached, delivery, tracking, groupImages }: Stored): FeedbackRecord => ({
    id: head.id,
    ...(tracking ? { tracking } : {}),
    kind: head.kind,
    createdAt: head.createdAt,
    ...(head.happenedAt !== undefined ? { happenedAt: head.happenedAt } : {}),
    ...(head.doing ? { doing: head.doing } : {}),
    description: head.description,
    imageCount: head.imageCount,
    ...(groupImages ? { groupImages } : {}),
    attached: attached.map((s) => s.title),
    delivery,
    ...(sending.has(head.id) ? { sending: true } : {})
  })
  const all = (): FeedbackRecord[] => [...(records?.values() ?? [])].map(view).sort((a, b) => b.createdAt - a.createdAt)
  const emit = (): void => options.onChange(all())

  const uploadToOss = async (r: Stored, target: OssTarget): Promise<FeedbackDelivery> => {
    const { creds, prefix, device } = target
    const id = r.head.id
    r.ossDir ??= `${prefix}/反馈/${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)}/${device}/${id}`
    const bad = (res: Extract<OssResult, { ok: false }>): FeedbackDelivery => ({ status: res.kind === 'network' || res.kind === 'timeout' || res.kind === 'server' ? 'waiting' : 'failed', message: res.message })
    const plain = 'text/plain; charset=utf-8'
    const probe = `${prefix}/反馈/位置检查.txt`
    const probed = await options.oss.put(creds, probe, Buffer.from('无人中控台用这个文件检查这里是不是私有的\n', 'utf8'), plain)
    if (!probed.ok) return bad(probed)
    const seen = await options.oss.headAnonymous(creds, probe)
    if (seen === undefined) return { status: 'waiting', message: '连不上阿里云，检查网络' }
    if (seen >= 200 && seen < 300) return { status: 'failed', message: '这个阿里云位置是公开的，不用密钥也能读到，所以没有上传。请把桶的读写权限改成“私有”' }
    const files: Array<[string, string]> = [[TEXT_FILE, plain], ...Array.from({ length: r.head.imageCount }, (_, i): [string, string] => [imageFile(i + 1), 'image/jpeg'])]
    for (const [name, type] of files) {
      const res = await options.oss.put(creds, `${r.ossDir}/${name}`, await readFile(join(options.dir, id, name)), type)
      if (!res.ok) return bad(res)
    }
    return { status: 'sent' }
  }

  const whereText = (r: Stored): string => {
    const oss = r.delivery.oss
    if (oss.status === 'sent') return `截图和全文在阿里云：${r.ossDir}`
    if (oss.status === 'none') return '截图和全文在提交的那台电脑上（没有配置阿里云）'
    return `截图和全文还没传到阿里云（${oss.message ?? '没传成'}），先在提交的那台电脑上${r.ossDir ? `。传上去后在：${r.ossDir}` : ''}`
  }

  const attempt = async (r: Stored, channel: FeedbackChannel): Promise<FeedbackDelivery> => {
    try {
      if (channel === 'oss') {
        const target = options.ossTarget()
        if (!target) return { status: 'none' }
        if (!options.online) return { status: 'failed', message: '假页面模式（开发、测试用）不往外发' }
        return await uploadToOss(r, target)
      }
      const url = options.webhook()
      if (!url) return { status: 'none' }
      if (!options.online) return { status: 'failed', message: '假页面模式（开发、测试用）不往外发' }
      const where = whereText(r) + (r.groupImages ? '\n所选截图由反馈机器人按编号另发，送达以群内图片为准。' : '')
      const res = await sendToFeishu(options.fetch, url, feishuBody(r.head, r.attached, where))
      return res.ok ? { status: 'sent' } : { status: res.again ? 'waiting' : 'failed', message: res.message }
    } catch (e) {
      return { status: 'failed', message: `没送成：${scrubSecrets(errText(e), options.secrets())}` }
    }
  }

  const sendImage = async (r: Stored, index: number): Promise<FeedbackDelivery> => {
    const relay = options.imageRelay
    const peer = relay?.peerId()
    if (!relay || !peer || (r.groupPeer && r.groupPeer !== peer)) return { status: 'failed', message: '请连接提交时的 Mac 管理后台，尚未配对请先配对' }
    const { id, imageCount: count } = r.head
    const shot = await readFile(join(options.dir, id, imageFile(index))).catch(() => undefined)
    if (!shot || shot.length > MAX_JPEG || digest(shot) !== r.shotHashes?.[index - 1]) {
      return { status: 'failed', message: '截图缺失、过大或已被替换，未发送' }
    }
    r.groupPeer = peer
    try {
      // 先存文字回执和原配对，重启后只补图。
      await save(r)
      const result = await relay.send(peer, { id, index, count, jpeg: shot.toString('base64') })
      if (result === 'sent') return { status: 'sent' }
      if (result === 'failed') return { status: 'failed', message: '请检查 Mac 上的反馈机器人和群设置' }
      if (result === 'unknown') return { status: 'failed', message: '群内送达情况不明，已停止自动发送，请按编号核对' }
    } catch { /* 保留原图，不向界面回传网络异常的内容 */ }
    return { status: 'waiting', message: '尚未收到截图回执，请保持已配对的 Mac 后台在线' }
  }

  const waiting = (r: Stored) => CHANNELS.some(c => r.delivery[c].status === 'waiting') ||
    (r.delivery.feishu.status === 'sent' && r.groupImages?.status === 'waiting')

  const schedule = (ms: number): void => {
    if (stopped) return
    clearTimeout(timer)
    timer = setTimeout(() => void load().then((map) => deliver([...map.values()].filter(waiting), (d) => d.status === 'waiting')), ms)
    timer.unref?.()
  }

  /** 一条一条地送，不同时送两条 */
  const deliver = (list: Stored[], want: (d: FeedbackDelivery) => boolean): Promise<void> => {
    for (const r of list) sending.add(r.head.id)
    if (list.length > 0) emit()
    chain = chain.then(async () => {
      for (const r of list) {
        for (const channel of CHANNELS) {
          if (stopped || r.delivery[channel].status === 'sent' || !want(r.delivery[channel])) continue
          const result = await attempt(r, channel)
          r.delivery[channel] = { ...result, ...(result.status === 'none' ? {} : { at: now() }) }
          await save(r).catch(() => undefined)
        }
        while (!stopped && options.online && r.delivery.feishu.status === 'sent' && r.groupImages &&
               r.groupImages.sent < r.head.imageCount && want(r.groupImages)) {
          const index = r.groupImages.sent + 1
          const result = await sendImage(r, index)
          const sent = result.status === 'sent' ? index : index - 1
          r.groupImages = { ...result, sent, at: now() }
          if (result.status === 'sent' && sent < r.head.imageCount) r.groupImages.status = 'waiting'
          await save(r).catch(() => undefined)
          if (result.status !== 'sent') break
        }
        sending.delete(r.head.id)
        emit()
      }
      if ([...(records?.values() ?? [])].some(waiting)) schedule(RETRY_MS[Math.min(round++, RETRY_MS.length - 1)]!)
      else round = 0
    })
    return chain
  }

  const readInput = (raw: unknown): { input: FeedbackInput; attached: Attached[]; shots: Buffer[]; preview?: FeedbackPreview } | string => {
    const i = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof FeedbackInput, unknown>>
    if (i.kind !== 'bug' && i.kind !== 'idea') return '先选是上报 bug 还是提需求'
    const description = typeof i.description === 'string' ? i.description.trim() : ''
    if (!description) return '先写一下是什么问题、想要什么'
    if (description.length > MAX_DESCRIPTION) return `写得太长了，最多 ${MAX_DESCRIPTION} 个字`
    const ids = Array.isArray(i.imageIds) ? i.imageIds : []
    if (ids.length > MAX_IMAGES) return `截图最多 ${MAX_IMAGES} 张`
    const shots = ids.map((id) => images.get(String(id)))
    if (shots.some((s) => !s)) return '有截图已经失效了，去掉重新选一次'
    const wanted = new Set(i.kind === 'bug' && Array.isArray(i.sections) ? i.sections : [])
    const preview = i.kind === 'bug' && i.previewId ? previews.get(String(i.previewId)) : undefined
    const happenedAt = i.kind === 'bug' && typeof i.happenedAt === 'number' && Number.isFinite(i.happenedAt) ? i.happenedAt : undefined
    const at = now()
    if (happenedAt !== undefined && happenedAt > at) return '发生时间不能晚于现在'
    if (i.kind === 'bug' && (wanted.size || i.previewId) &&
        (!preview || preview.happenedAt !== happenedAt || at < preview.at || at - preview.at >= PREVIEW_MAX_AGE_MS)) {
      return '采集时间或发生时间已变化，请重新核对后提交'
    }
    const doing = i.kind === 'bug' && typeof i.doing === 'string' ? i.doing.trim().slice(0, MAX_DOING) : ''
    return {
      input: { kind: i.kind, description, ...(happenedAt !== undefined ? { happenedAt } : {}), ...(doing ? { doing } : {}), imageIds: ids as string[], sendGroupImages: i.sendGroupImages === true, sections: [] },
      preview,
      attached: (preview?.sections ?? []).filter((s) => wanted.has(s.id) && s.text).map(({ id, title, text, logKinds, note }) =>
        ({ id, title, text, ...(id === 'log' ? { logKinds, note } : {}) })),
      shots: shots as Buffer[]
    }
  }

  return {
    async preview(happenedAt) {
      const at = now()
      if (happenedAt !== undefined && (!Number.isFinite(happenedAt) || happenedAt > at)) throw new Error('请检查发生时间')
      const sections = await options.collect(happenedAt, at)
      const p: FeedbackPreview = { id: randomBytes(6).toString('hex'), at, happenedAt, sections }
      keep(previews, p, 5, p.id)
      return p
    },

    addImage: (jpeg) => keep(images, jpeg, MAX_IMAGES * 3),
    removeImage: (id) => void images.delete(id),

    async submit(raw) {
      const read = readInput(raw)
      if (typeof read === 'string') return { ok: false, message: read }
      const { input, attached, shots, preview } = read
      // 在第一次异步写入前消费预览，重复点击不会生成两个编号。
      if (preview) previews.delete(preview.id)
      const secrets = options.secrets()
      const map = await load()
      const createdAt = now()
      const id = newId(createdAt)
      const head: ReportHead = {
        id,
        kind: input.kind,
        createdAt,
        ...(preview && attached.length ? { collectedAt: preview.at } : {}),
        ...(input.happenedAt !== undefined ? { happenedAt: input.happenedAt } : {}),
        ...(input.doing ? { doing: scrubSecrets(input.doing, secrets) } : {}),
        // 描述按运营写的原样发；只防手滑把密钥粘进来
        description: scrubSecrets(input.description, secrets),
        imageCount: shots.length,
        version: options.version
      }
      const first = (ready: boolean): FeedbackDelivery => ({ status: ready ? 'waiting' : 'none' })
      const r: Stored = { head, attached, delivery: { feishu: first(options.webhook() !== undefined), oss: first(options.ossTarget() !== undefined) } }
      // 仅本次明确选择且提交到群的截图建队列。旧记录、无图、仅本机保存均不补发。
      if (options.online && options.imageRelay && input.sendGroupImages && shots.length && r.delivery.feishu.status === 'waiting') {
        const peer = options.imageRelay.peerId()
        if (peer) r.groupPeer = peer
        r.shotHashes = shots.map(digest)
        r.groupImages = peer ? { sent: 0, status: 'waiting' } : { sent: 0, status: 'failed', message: '请先配对 Mac 管理后台，再点“重新发送”补图' }
      }
      try {
        const dir = join(options.dir, id)
        await mkdir(dir, { recursive: true })
        await writeFile(join(dir, TEXT_FILE), fullText(head, attached), 'utf8')
        for (const [n, shot] of shots.entries()) await writeFile(join(dir, imageFile(n + 1)), shot)
        await save(r)
      } catch (e) {
        return { ok: false, message: `没存下来，所以也没有往外发：${errText(e)}` }
      }
      map.set(id, r)
      for (const image of input.imageIds) images.delete(image)
      round = 0
      void deliver([r], d => d.status === 'waiting')
      return { ok: true, record: view(r) }
    },

    trackingIds() {
      if (!options.online || !records) return []
      const ids = [...records.values()].filter(r => r.delivery.feishu.status === 'sent').map(r => r.head.id)
      if (offset >= ids.length) offset = 0
      const batch = ids.slice(offset, offset + 32)
      offset += batch.length
      return batch
    },

    updateTracking(rows) {
      if (!options.online || !records || stopped || !rows.length) return
      // 和投递共用写队列，防止两个写入同时替换同一份 record.json。
      chain = chain.then(async () => {
        let changed = false
        for (const row of rows.slice(0, 32)) {
          if (!row || typeof row !== 'object') continue
          const { feedbackId, status, progress, releaseVersion, updatedAt } = row as Record<string, unknown>
          const r = typeof feedbackId === 'string' && records?.get(feedbackId)
          if (!r || r.delivery.feishu.status !== 'sent' || r.head.id !== feedbackId ||
              typeof status !== 'string' || !status.trim() || status.length > 32 ||
              typeof progress !== 'string' || progress.length > 1000 ||
              !(releaseVersion === null || (typeof releaseVersion === 'string' && releaseVersion.length <= 64)) ||
              typeof updatedAt !== 'string' || !Number.isFinite(Date.parse(updatedAt))) continue
          const prev = r.tracking
          if (prev && (Date.parse(updatedAt) < Date.parse(prev.updatedAt) ||
            (updatedAt === prev.updatedAt && status === prev.status && progress === prev.progress && releaseVersion === prev.releaseVersion))) continue
          const tracking = { status, progress, releaseVersion, updatedAt }
          try {
            await save({ ...r, tracking })
            r.tracking = tracking
            changed = true
          } catch { /* 下次收到同一进度时重试 */ }
        }
        if (changed && !stopped) emit()
      })
    },

    async list() {
      await load()
      return all()
    },

    async retry(id) {
      const r = (await load()).get(id)
      if (!r) return { ok: false, message: '找不到这条反馈' }
      if (sending.has(id)) return { ok: false, message: '正在发，等一下' }
      if (!options.webhook() && !options.ossTarget()) return { ok: false, message: '还没配置送到哪里，先到“开播配置”里填' }
      round = 0
      await deliver([r], d => !r.groupImages || d.status !== 'none')
      const left = CHANNELS.map((c) => r.delivery[c]).filter((d) => d.status === 'waiting' || d.status === 'failed')
      if (r.groupImages && r.delivery.feishu.status === 'sent' && r.groupImages.status !== 'sent') left.push(r.groupImages)
      return left.length > 0 ? { ok: false, message: left.map((d) => d.message).join('；') } : { ok: true }
    },

    async text(id) {
      const r = (await load()).get(id)
      return r ? fullText(r.head, r.attached) : ''
    },

    async exportTo(id, folder) {
      const r = (await load()).get(id)
      if (!r) throw new Error('找不到这条反馈')
      const out = join(folder, `反馈-${id}`)
      await mkdir(out, { recursive: true })
      for (const name of [TEXT_FILE, ...Array.from({ length: r.head.imageCount }, (_, i) => imageFile(i + 1))]) await copyFile(join(options.dir, id, name), join(out, name))
      return out
    },

    async testWebhook() {
      const url = options.webhook()
      if (!url) return { ok: false, message: '还没填飞书群机器人的地址' }
      if (!options.online) return { ok: false, message: '现在是假页面模式（开发、测试用），不往外发' }
      const res = await sendToFeishu(options.fetch, url, testBody(options.version))
      return res.ok ? { ok: true, message: '发出去了，到飞书群里看一下' } : { ok: false, message: res.message }
    },

    start: () => schedule(START_DELAY_MS),
    stop() {
      stopped = true
      clearTimeout(timer)
    },
    settled: async () => {
      let seen: Promise<void> | undefined
      while (seen !== chain) await (seen = chain)
    }
  }
}
