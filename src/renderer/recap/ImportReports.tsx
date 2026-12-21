import { useEffect, useRef, useState } from 'react'
import type { ImportApi, ImportKind, RecapReport, ReportPreview } from '@shared/recap'
import { reportTime } from './view'

export function ImportReports({ report, source, refresh }: { report: RecapReport; source: ImportApi; refresh: () => Promise<void> }) {
  const [preview, setPreview] = useState<ReportPreview>()
  const [working, setWorking] = useState(false)
  const [error, setError] = useState('')
  const modal = useRef<HTMLDialogElement>(null)
  const id = report.session.id
  useEffect(() => {
    const dialog = modal.current
    if (!dialog) return
    if (preview) {
      if (!dialog.open) dialog.showModal()
      dialog.scrollTop = 0
    } else if (dialog.open) {
      dialog.close()
    }
  }, [preview])

  async function choose(kind: ImportKind) {
    setError('')
    setWorking(true)
    try {
      const result = await source.chooseReport(id, kind)
      if (result && 'error' in result) setError(result.error)
      else if (result) setPreview(result)
    } catch {
      setError('选择报表失败，请重试。')
    } finally {
      setWorking(false)
    }
  }
  async function finish(confirm: boolean) {
    if (!preview || working) return
    setWorking(true)
    try {
      const result = await source.finishImport(id, preview.token, confirm)
      if (result.error) setError(result.error)
      else if (confirm) await refresh()
    } catch {
      setError('无法确认导入结果，请刷新本场报表。')
    } finally {
      setPreview(undefined)
      setWorking(false)
    }
  }
  return (
    <div className="rc-import">
      <button disabled={working} onClick={() => void choose('business')}>选择经营报表</button>
      <button disabled={working} onClick={() => void choose('spend')}>选择千川报表</button>
      <small>请选择官方导出的本场报表，核对后保存到本机。</small>
      {error && <p role="alert" className="rc-error">{error}</p>}
      <dialog ref={modal} aria-labelledby="rc-import-title" onCancel={(event) => { event.preventDefault(); void finish(false) }}>
        {preview && <>
          <h2 id="rc-import-title">核对{preview.kind === 'business' ? '经营' : '千川'}报表</h2>
          <dl>
            <div><dt>本机场次</dt><dd>{reportTime(report)}</dd></div>
            <div><dt>报表范围</dt><dd>{preview.range}</dd></div>
            <div><dt>报表主体</dt><dd>{preview.identity}</dd></div>
            <div><dt>数据来源</dt><dd>{preview.source}</dd></div>
            {preview.figures && <div><dt>本场数据</dt><dd>{preview.figures}</dd></div>}
            {preview.note && <div><dt>统计口径</dt><dd>{preview.note}</dd></div>}
          </dl>
          <p>请确认账号、店铺和起止时间属于本场直播。{preview.replacing && '本次会替换已导入的同类报表，不会累加。'}</p>
          <footer>
            <button disabled={working} onClick={() => void finish(false)}>取消</button>
            <button disabled={working} onClick={() => void finish(true)}>{preview.replacing ? '确认替换' : '确认导入'}</button>
          </footer>
        </>}
      </dialog>
    </div>
  )
}
