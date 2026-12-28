/**
 * 认出“同一条评论又报了一遍”。评论记录和提词屏共用，纯逻辑。
 * 有消息编号按编号；没有编号时，只在整屏重读期间核对，平常追加的一律算新的。
 * 整屏重读先按收到的先后对，连着对到最后一条之后的都是新的；对不上时核对“这种发言出现过几次”，每次最多抵消一条。
 */
interface Occurrences {
  total: number
  unidentified: number
}

export interface SeenComments {
  remember(key: string, id: string | undefined): void
  /** 接着上一次运行：见到上次最后一条之前，尾部出现的不一定是新评论 */
  resume(): void
  /** 是新评论返回 true（并记住），是旧的返回 false */
  accept(key: string, id: string | undefined, row: { snapshotIndex?: number; appended?: boolean; history?: boolean }): boolean
}

/** 按先后对的时候只看最近这么多条，比一屏多得多就行 */
const ORDER_KEEP = 500

/**
 * rereadMs：整屏重读开始这么久以后，不带行号的一律算新的。提词屏用；评论记录不设，要等到出现一条没见过的发言才结束核对
 */
export function createSeenComments({ rereadMs = Infinity, now = Date.now }: { rereadMs?: number; now?: () => number } = {}): SeenComments {
  const ids = new Set<string>()
  const counts = new Map<string, Occurrences>()
  /** 正在重读：每种发言还剩几条旧的没对上 */
  let replay: Map<string, Occurrences> | undefined
  let replayAt = 0
  let last: string | undefined
  let resumeTail: string | undefined
  /** 最近收到的，按先后排。运营翻出来的旧评论不算 */
  let order: string[] = []
  /** 重读时没见过、又没对上先后的行，等来了追加的再排进 order；后面又连着对上了，说明它们更早，不排 */
  let loose: string[] = []
  /** 这一遍重读：上一行可能对在 order 的哪几处，连着对上了几行，是不是已经过了最后一条 */
  let spots: number[] = []
  let run = 0
  let past = false

  const follow = (key: string): void => {
    const next = spots.map((p) => p + 1).filter((p) => order[p] === key)
    // 只对上一行可能是碰巧
    const sure = Math.min(2, order.length)
    if (!next.length && run >= sure && spots.includes(order.length - 1)) {
      past = true
      return
    }
    spots = next.length ? next : order.flatMap((k, p) => (k === key ? [p] : []))
    run = next.length ? run + 1 : Math.min(1, spots.length)
    if (run >= sure) loose = []
  }

  const push = (key: string): void => {
    order.push(...loose, key)
    loose = []
    if (order.length > 2 * ORDER_KEEP) order = order.slice(-ORDER_KEEP)
  }

  const remember = (key: string, id: string | undefined): void => {
    const count = counts.get(key) ?? { total: 0, unidentified: 0 }
    count.total++
    if (id) ids.add(id)
    else count.unidentified++
    counts.set(key, count)
    last = key
  }

  return {
    remember(key, id) {
      remember(key, id)
      push(key)
    },
    resume: () => { resumeTail = last },
    accept(key, id, row) {
      if (row.snapshotIndex === 0) {
        replay = counts.size ? new Map() : undefined
        replayAt = now()
        spots = []
        run = 0
        past = false
      }
      if ((row.appended && !resumeTail) || (row.snapshotIndex === undefined && now() - replayAt >= rereadMs)) replay = undefined
      const ordered = !!replay && row.snapshotIndex !== undefined && !row.history
      if (ordered && !past) follow(key)
      const known = !!id && ids.has(id)
      if (replay && !(ordered && past && !id)) {
        const left = replay.get(key) ?? { ...(counts.get(key) ?? { total: 0, unidentified: 0 }) }
        replay.set(key, left)
        // 已有编号不与不同编号合并；旧行没有编号时可在重读中补认一个。
        if (left.total > 0 && (!id || known || left.unidentified > 0)) {
          left.total--
          if (resumeTail === key && left.total === 0) resumeTail = undefined
          if (id && !known) {
            left.unidentified--
            counts.get(key)!.unidentified--
            ids.add(id)
          }
          return false
        }
        if (row.snapshotIndex === undefined && !known) replay = undefined
      }
      if (known) return false
      resumeTail = undefined
      remember(key, id)
      if (ordered && !past) loose.push(key)
      else if (!row.history) push(key)
      return true
    }
  }
}
