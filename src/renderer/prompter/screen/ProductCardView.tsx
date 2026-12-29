/**
 * 弹商品信息（RD-0103）：盖住整个提词屏，几秒后收起。底下的画面照常走，收起来就是原来的样子。
 * 中控的话和素材最后几秒的倒数由外面传进来，排在资料上面，不被盖住。
 */
import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react'
import type { ProductCard } from '@shared/productCard'
import type { ProductFact } from '@shared/productCatalog'
import { secondsLeft } from '../logic'
import { fitCard } from './fitCard'
import './productCard.css'

/** 数字连着单位、连着“35-44”这种范围算一块：不从中间折行 */
const NUMBER = /(\d+(?:\.\d+)?(?:\s*[-~～–—至到]\s*\d+(?:\.\d+)?)?\s*(?:(?:克|g)(?:\/(?:㎡|m²|m2|平方米))?|厘米|毫米|cm|mm|kg|斤|码|号|%|％)?)/i

/** 文字按数字切开，单数位是数字 */
export const splitNumbers = (text: string): string[] => text.split(new RegExp(NUMBER, 'gi'))

export function ProductValue({ text }: { text: string }) {
  return (
    <>
      {splitNumbers(text).map((part, i) =>
        i % 2 ? (
          <b key={i} className="pi-num">
            {part}
          </b>
        ) : (
          part
        )
      )}
    </>
  )
}

const Facts = ({ facts, className }: { facts: readonly ProductFact[]; className: string }) =>
  facts.length > 0 && (
    <dl className={className}>
      {facts.map((f) => (
        <div key={f.label} className="pi-fact">
          <dt>{f.label}</dt>
          <dd>
            <ProductValue text={f.value} />
          </dd>
        </div>
      ))}
    </dl>
  )

export interface ProductCardViewProps {
  card: ProductCard
  now: number
  paused?: boolean
  /** 中控的话 */
  messages?: ReactNode
  /** 素材最后几秒的倒数 */
  countdown?: ReactNode
  /** 真的画出来以后回报；要传固定的函数 */
  onShown?(id: string): void
}

export function ProductCardView({ card, now, paused, messages, countdown, onShown }: ProductCardViewProps) {
  const box = useRef<HTMLElement>(null)
  const body = useRef<HTMLDivElement>(null)
  /** 变了就整块重画：看得出是另一款。重画以后藏起来的那几项又会露出来，所以也要重新量 */
  const bodyKey = `${card.cartIndex} ${card.name}`

  // 每次画完都看一眼要不要重新量：内容、窗口大小、上面的话变了，留给资料的地方就变了
  const measured = useRef('')
  useLayoutEffect(() => {
    const [el, area] = [box.current, body.current]
    if (!el || !area) return
    const refit = (): void => {
      const more = [...area.querySelectorAll<HTMLElement>('.pi-more > .pi-fact')]
      const dropped = area.querySelector('.pi-dropped')!
      const draw = (px: number, keep: number): void => {
        el.style.setProperty('--pi', `${px}px`)
        more.forEach((f, i) => (f.hidden = i >= keep))
        dropped.textContent = keep < more.length ? `还有 ${more.length - keep} 项放不下` : ''
      }
      const best = fitCard(
        (px, keep) => {
          draw(px, keep)
          return [area, ...area.querySelectorAll('.pi-fact, .pi-title')].every((x) => x.scrollWidth <= x.clientWidth) && area.scrollHeight <= area.clientHeight
        },
        more.length,
        Math.min(el.clientWidth, el.clientHeight)
      )
      draw(best.px, best.keep)
    }
    const key = [card.id, bodyKey, el.clientWidth, el.clientHeight, el.querySelector('.pm')?.textContent ?? '', Boolean(countdown)].join('|')
    if (key === measured.current) return
    measured.current = key
    refit()
  })

  // 过两帧才算真的画出来：窗口最小化、被整个盖住时不出帧，就不会回报
  const waiting = card.shownAt === undefined ? card.id : undefined
  useEffect(() => {
    if (!waiting || !onShown) return
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => onShown(waiting))
    })
    return () => cancelAnimationFrame(frame)
  }, [waiting, onShown])

  // 界面的时钟最多晚 0.25 秒，刚弹出来别写成多一秒
  const total = card.until - card.at
  const left = Math.min(1, Math.max(0, (card.until - now) / total))
  return (
    <section ref={box} className={`pi${paused ? ' pp-paused' : ''}`} aria-label="正在讲解的商品信息" data-testid="prompter-product-card" data-card-id={card.id}>
      <i className="pi-bar" style={{ transform: `scaleX(${left})` }} aria-hidden />
      {messages}
      {countdown}
      <div ref={body} className="pi-body" key={bodyKey}>
        <header className="pi-head">
          <span className="pi-index">
            <span className="pp-num">{card.cartIndex}</span>
            <small>号</small>
          </span>
          <div className="pi-title">
            <div className="pi-name">{card.name}</div>
            {card.styleNo && <div className="pi-style">货号 {card.styleNo}</div>}
          </div>
          <div className="pi-left">
            <span className="pp-num">{secondsLeft(card.until, Math.max(now, card.at))} 秒</span>
            {/* 字由上面量的时候填 */}
            <span className="pi-dropped" />
          </div>
        </header>
        <div className="pi-facts">
          <Facts facts={card.key} className="pi-key" />
          <Facts facts={card.more} className="pi-more" />
        </div>
      </div>
    </section>
  )
}
