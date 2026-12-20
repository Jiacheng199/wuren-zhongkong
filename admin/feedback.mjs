import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { MAX_JPEG } from '../src/main/admin/wire.ts'

const hash = text => createHash('sha256').update(text).digest('hex')
const groupHash = '31191d135b6ae07bbb1452d0670b09c80cd701e027a792dfee337e175fa7e985'

// 凭据只由 Mac 的专用配置读取。图片走标准输入，命令和错误输出不进日志。
function runBot(args, jpeg) {
  return new Promise(resolve => {
    const child = execFile('lark-cli', args, { timeout: 20000, maxBuffer: 256 * 1024 }, (_, stdout, stderr) => {
      try { resolve(JSON.parse(stdout || stderr)) } catch { resolve(null) }
    })
    child.stdin.on('error', () => {})
    child.stdin.end(jpeg)
  })
}

function feedbackBot() {
  const group = process.env.WZK_FEEDBACK_CHAT_ID ?? ''
  return { run: runBot, group: hash(group) === groupHash ? group : '' }
}

export function feedbackSender(dir, { run, group } = feedbackBot(), test = false) {
  const receipts = join(dir, 'feedback-receipts')
  const bot = ['--as', 'bot', '--profile', 'FeedbackBot', '--format', 'json']
  return async (device, { id, index, count, jpeg }, paired) => {
    if (!group || !paired() || typeof id !== 'string' || !/^\d{8}-\d{6}-[0-9a-f]{4}$/.test(id) ||
        !Number.isInteger(index) || !Number.isInteger(count) || index < 1 || count > 4 || index > count ||
        typeof jpeg !== 'string' || jpeg.length > MAX_JPEG * 4 / 3 || !jpeg.startsWith('/9j/')) return 'failed'
    const bytes = Buffer.from(jpeg, 'base64')
    if (bytes.toString('base64') !== jpeg || bytes.at(-2) !== 255 || bytes.at(-1) !== 217) return 'failed'
    const key = hash([device, id, index].join('/')).slice(0, 40)
    const file = join(receipts, key)
    try {
      const state = await readFile(file, 'utf8').catch(e => { if (e.code !== 'ENOENT') throw e })
      if (state !== undefined) return state === 'sent' ? 'sent' : 'unknown'
      await mkdir(receipts, { recursive: true, mode: 0o700 })
      if (!paired()) return 'failed'
      const up = await run(['im', 'images', 'create', ...bot, '--data', '{"image_type":"message"}', '--file', 'image=-'], bytes)
      const imageKey = up?.data?.image_key ?? up?.data?.data?.image_key
      if (!up) return 'waiting'
      if (!up.ok || up.identity !== 'bot' || typeof imageKey !== 'string' || !/^img_[a-zA-Z0-9_-]{5,192}$/.test(imageKey)) return 'failed'
      const title = `${test ? '反馈截图测试，无需处理' : '反馈截图'} · ${id} · ${index}/${count}`
      const content = { zh_cn: { title, content: [[{ tag: 'img', image_key: imageKey }]] } }
      // 飞书可能已经接收但回执丢失。先独占登记，未知结果不盲目重发。
      await writeFile(file, 'pending', { flag: 'wx', mode: 0o600 })
      if (!paired()) {
        await unlink(file)
        return 'failed'
      }
      const sent = await run(['im', '+messages-send', ...bot, '--chat-id', group, '--msg-type', 'post',
        '--content', JSON.stringify(content), '--idempotency-key', key])
      if (sent?.ok === false && Number(sent.error?.code) > 0) {
        await unlink(file)
        return 'failed'
      }
      if (!sent?.ok || sent.identity !== 'bot' || sent.data?.chat_id !== group || !sent.data.message_id) return 'unknown'
      await writeFile(file, 'sent', { mode: 0o600 })
      return 'sent'
    } catch { return 'waiting' }
  }
}
