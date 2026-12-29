/** 当前商品的五项公开资料（RD-0109），大卡收起后照常显示。 */
import { productDetails, type ScreenProduct } from '@shared/prompterScreen'
import { ProductValue } from './ProductCardView'

const EMPTY = productDetails([])

export function ProductDetails({ product }: { product: ScreenProduct | null }) {
  return (
    <section className="pp-card ps-product" aria-label="当前商品资料" data-testid="prompter-product-details">
      <dl>
        {Object.entries(product?.details ?? EMPTY).map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd className={value ? undefined : 'ps-missing'}>
              {value ? <ProductValue text={value} /> : product ? '未填写' : '暂无资料'}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  )
}
