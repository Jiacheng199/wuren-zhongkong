import { useEffect, useState } from 'react'
import { Section } from './fields'

export function AdminPanel() {
  const [status, setStatus] = useState<{ address: string; online: boolean }>()
  const [code, setCode] = useState('')
  const [error, setError] = useState('')
  useEffect(() => {
    if (!window.wzk?.adminPair) return
    const read = () => void window.wzk.adminPair?.().then(setStatus, () => setError('暂时读不到连接状态'))
    read()
    const timer = setInterval(read, 5000)
    return () => clearInterval(timer)
  }, [])
  if (!status) return null
  async function save(value: string) {
    try {
      setStatus(await window.wzk.adminPair!(value))
      setCode('')
      setError('')
    } catch {
      setError('保存失败，请检查配对码和本机加密存储')
    }
  }
  return (
    <Section title="Mac 管理后台" hint="仅限可信局域网。配对后会同步版本、告警、模型用量和评论知识库，允许后台更换 DeepSeek 密钥和模型、修改评论配置。已有密钥不会回传。还会自动收到飞书的产品信息表，情况在“商品”页看。">
      {status.address ? (
        <div className="cp-line">
          {status.address} · {status.online ? '已连接' : '正在重连，请检查 Mac 地址和配对码'}　
          <button onClick={() => void save('')}>解除配对</button>
        </div>
      ) : (
        <div className="cp-line">
          <input type="password" autoComplete="off" aria-label="Mac 配对码" placeholder="粘贴 Mac 上的配对码" value={code} maxLength={100} onChange={e => setCode(e.target.value)} />　
          <button disabled={!code.trim()} onClick={() => void save(code.trim())}>配对</button>
        </div>
      )}
      <p className="cp-line">在 Mac 上下发设置前，请结束直播并关闭开播配置；产品信息表直播中也会更新。解除配对后停止同步，已保存的设置和产品信息表仍然有效。</p>
      {error && <p className="cp-line cp-warn">{error}</p>}
    </Section>
  )
}
