/**
 * 大屏的商品区有时被平台盖住，写着“此处数据涉及敏感信息，需验证查看”和“立即验证”，只有运营自己能点。
 * 只读文字，不点。这不是整页被挡：大盘数字照常能读，所以不放进 blockedReason。
 */
const LOCKED_TEXT = '需验证查看'
const VERIFY_TEXT = '立即验证'

function isShown(el: Element | null): boolean {
  for (let cur = el; cur; cur = cur.parentElement) {
    if (cur.hasAttribute('hidden')) return false
    const style = cur.ownerDocument.defaultView?.getComputedStyle(cur)
    if (style?.display === 'none' || style?.visibility === 'hidden') return false
  }
  return el !== null
}

/** 一行商品都没读到、又看得到这两句话才算；读到了商品就说明没被盖住 */
export function detectProductsLocked(doc: Document, rowCount: number): boolean {
  if (rowCount > 0 || !doc.body) return false
  const walker = doc.createTreeWalker(doc.body, 4 /* NodeFilter.SHOW_TEXT */)
  let locked = false
  let verify = false
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = (node.nodeValue ?? '').replace(/\s+/g, '')
    const hitLocked = !locked && text.endsWith(LOCKED_TEXT)
    const hitVerify = !verify && text === VERIFY_TEXT
    if (!(hitLocked || hitVerify) || !isShown(node.parentElement)) continue
    if (hitLocked) locked = true
    else verify = true
    if (locked && verify) return true
  }
  return false
}
