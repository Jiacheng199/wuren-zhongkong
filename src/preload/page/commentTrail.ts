/**
 * 这个页面上读到过的评论，按显示顺序排成一条，记着当前这一屏在哪一段。
 * 运营往回翻、再翻回来时，靠位置认出哪些行读过。不按文字认：同一个人又说一遍同样的话，排在最后面，照样算没读过。
 */
export interface ScreenPlace {
  /** 这一屏最上面、最下面各有几行没读过 */
  above: number
  below: number
  /** 运营跳到了没读过的一段，和读过的接不上 */
  adrift?: boolean
}

export interface CommentTrail {
  /**
   * 换了一屏。moved = 比上一屏往下挪了几行，对不出来就不给；jumped = 这一屏的行全是新画的。
   * 接不上又不是运营跳过去的（比如中间删了一条），从这一屏重新记，返回 undefined
   */
  move(keys: string[], moved: number | undefined, scrolling: boolean, jumped: boolean): ScreenPlace | undefined
  /** 当前这一屏原来有 count 行，删掉几行后剩下这些 */
  replace(count: number, keys: string[]): void
  clear(): void
}

export function createCommentTrail(): CommentTrail {
  let rows: string[] = []
  let at = 0
  let adrift = false

  const fits = (keys: string[], p: number): boolean => p < rows.length && p > -keys.length && keys.every((k, i) => rows[p + i] === undefined || rows[p + i] === k)

  /** 重合最多的位置，一样多取靠后的。只重合一行可能是碰巧，不算 */
  const find = (keys: string[]): number | undefined => {
    let best: number | undefined
    let most = Math.min(keys.length, 2) - 1
    for (let p = rows.length - 1; p > -keys.length; p--) {
      const overlap = Math.min(rows.length, p + keys.length) - Math.max(0, p)
      if (overlap > most && fits(keys, p)) {
        best = p
        most = overlap
      }
    }
    return best
  }

  return {
    move(keys, moved, scrolling, jumped) {
      const p = !adrift && moved !== undefined && fits(keys, at + moved) ? at + moved : find(keys)
      adrift = p === undefined && scrolling && (adrift || jumped) && rows.length > 0
      if (adrift) return { above: 0, below: 0, adrift }
      if (p === undefined) {
        rows = [...keys]
        at = 0
        return undefined
      }
      const above = Math.max(0, -p)
      const below = Math.max(0, p + keys.length - rows.length)
      rows.unshift(...keys.slice(0, above))
      rows.push(...keys.slice(keys.length - below))
      at = p + above
      // 一场下来有几万条，离这一屏很远的旧行不留
      if (at > 4000) {
        rows.splice(0, 2000)
        at -= 2000
      }
      return { above, below }
    },
    replace(count, keys) {
      if (!adrift) rows.splice(at, count, ...keys)
    },
    clear() {
      rows = []
      at = 0
      adrift = false
    }
  }
}
