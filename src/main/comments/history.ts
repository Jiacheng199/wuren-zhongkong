import { lstat, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ReviewedComments } from './types'
import { OWN_REPLY, parseRecording, parseLocalTime, RECORD_FILE_PATTERN } from './csv'
import { readClassification } from './classification'

async function readRows(dir: string, selected: string) {
  const csv = await readFile(join(dir, selected), 'utf8')
  return { ...parseRecording(csv), csv }
}

/** 只在选中旧报表且有确切重复记录时修正计数，不重写报告。 */
export async function correctedViewerCount(dir: string, file: string): Promise<number | undefined> {
  if (!RECORD_FILE_PATTERN.test(file) || !(await lstat(join(dir, file))).isFile()) return
  const { header, rows, merged } = await readRows(dir, file)
  const status = header.indexOf('回复状态')
  if (merged && status >= 0) return rows.filter((r) => r[status] !== OWN_REPLY).length
}

/** 只从本机评论目录的普通文件中选一场，昵称只用于本机回看，不传消息编号或软件回复原文。 */
export async function readCommentHistory(dir: string, file?: unknown): Promise<ReviewedComments> {
  const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const files = entries.filter((e) => e.isFile() && RECORD_FILE_PATTERN.test(e.name)).map((e) => e.name)
  files.sort((a, b) => b.slice(0, -4).localeCompare(a.slice(0, -4), 'zh-CN', { numeric: true }))
  // 已选报表明确没有评论文件，不能默认显示另一场。
  if (file === null) return { files, selected: null, rows: [] }
  if (file !== undefined && (typeof file !== 'string' || !RECORD_FILE_PATTERN.test(file))) throw new Error('评论场次无效')
  const selected = file === undefined ? files[0] ?? null : files.includes(file) ? file : null
  if (!selected) return { files, selected, rows: [] }

  const { header, rows: data, csv } = await readRows(dir, selected)
  const classification = await readClassification(join(dir, selected), csv)
  const time = header.indexOf('时间')
  const minute = header.indexOf('开播后第几分钟')
  const text = header.indexOf('内容')
  if (time < 0 || minute < 0 || text < 0) throw new Error('评论文件缺少必要的列')
  const state = header.indexOf('回复状态')
  const user = header.indexOf('昵称')
  const type = header.indexOf('类型')
  const rows: ReviewedComments['rows'] = []
  for (const [index, row] of data.entries()) {
    const at = row[time]
    const body = row[text]
    if (!at || parseLocalTime(at) === undefined || !body) continue
    // 去掉 CSV 为防止表格软件执行公式而加的前缀。只作纯文本展示。
    const status = row[state]
    const nickname = row[user]?.replace(/^'(?=[=+\-@\t\r])/, '')
    const kind = status === OWN_REPLY ? '软件回复' : row[type]
    const category = classification.labels?.[index]
    rows.push({
      ...(category ? { category } : {}),
      ...(nickname ? { user: nickname } : {}),
      ...(kind ? { type: kind } : {}),
      time: at, minute: Number(row[minute]), text: body.replace(/^'(?=[=+\-@\t\r])/, ''),
      ...(status ? { status: /^模型判断不回(?:复)?(?:（模型起草）)?$/.test(status)
        ? '模型判断不回 · 旧记录未保存具体原因'
        : status } : {})
    })
  }
  rows.sort((a, b) => a.time.localeCompare(b.time))
  return { files, selected, rows, ...(classification.status ? { classification: classification.status } : {}) }
}
