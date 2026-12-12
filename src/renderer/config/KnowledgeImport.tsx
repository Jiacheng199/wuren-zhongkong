/**
 * 导入飞书导出的知识库表格（Excel）：选文件 → 预览 → 确认 → 放进草稿（还要点“保存”才生效）。
 * 在本窗口里读文件（浏览器版 read-excel-file），解析和合并用 src/main/config/knowledge.ts 的纯函数。
 */
import { useRef, useState } from 'react'
import readXlsxFile from 'read-excel-file/browser'
import type { SessionConfig } from '@shared/types'
import { formatKnowledgeIssue, mergeKnowledge, parseKnowledgeWorkbook, type KnowledgeImport, type SheetLike } from '../../main/config/knowledge'

/** 飞书里的模版（复制一份再填）。见 docs/知识库模版.md */
export const KNOWLEDGE_TEMPLATE_URL = 'https://qcne536c4qea.feishu.cn/sheets/JgucsQp1rhodRWtpEpjcG2SUnxf'

type Preview = { file: string; imp: KnowledgeImport }

export function KnowledgeImportButton(props: { config: SessionConfig; onApply: (next: SessionConfig, message: string) => void; primary?: boolean }) {
  const input = useRef<HTMLInputElement>(null)
  const [preview, setPreview] = useState<Preview | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [reading, setReading] = useState(false)
  const [removeMissing, setRemoveMissing] = useState(false)
  const [rulesMode, setRulesMode] = useState<'append' | 'replace'>('append')
  const [copied, setCopied] = useState(false)

  const pick = async (file: File): Promise<void> => {
    setReading(true)
    setError(null)
    try {
      if (!/\.xlsx$/i.test(file.name)) throw new Error('请选飞书“下载为 → Excel”得到的 .xlsx 文件')
      const sheets = (await readXlsxFile(file)) as SheetLike[]
      setRemoveMissing(false)
      setRulesMode('append')
      setPreview({ file: file.name, imp: parseKnowledgeWorkbook(sheets) })
    } catch (e) {
      setError(`文件读不出来：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setReading(false)
      if (input.current) input.current.value = ''
    }
  }

  const imp = preview?.imp
  const tableCarts = new Set(imp?.products?.map((p) => p.cartIndex) ?? [])
  const missingOld = imp?.products ? props.config.products.filter((p) => !tableCarts.has(p.cartIndex)) : []
  const hasOldText = !!props.config.comments?.knowledge?.text?.trim()
  const merged = imp ? mergeKnowledge(props.config, imp, { removeMissingProducts: removeMissing, rulesMode }) : null
  const nothing = !!imp && !imp.products?.length && !imp.rulesText && !imp.answers?.length

  return (
    <>
      <button className={props.primary ? 'primary' : undefined} disabled={reading} onClick={() => input.current?.click()}>
        {reading ? '正在读取…' : '导入知识库表格（飞书导出的 Excel）'}
      </button>
      <input ref={input} type="file" accept=".xlsx" style={{ display: 'none' }} onChange={(e) => e.target.files?.[0] && void pick(e.target.files[0])} />
      {error && <span className="error">{error}</span>}

      {preview && imp && merged && (
        <div className="modal-mask">
          <div className="modal wide" role="dialog" aria-label="导入知识库表格">
            <h2>导入知识库表格：{preview.file}</h2>
            {imp.missingSheets.length > 0 && <p className="warn">没找到这几张工作表，已跳过：{imp.missingSheets.map((s) => `「${s}」`).join('')}。工作表名字要和模版一致。</p>}
            <table className="grid">
              <tbody>
                <tr>
                  <td>商品知识</td>
                  <td>
                    {imp.products === undefined
                      ? '没有这张表'
                      : `${imp.products.length} 个商品（更新 ${merged.summary.productsUpdated} 个、新加 ${merged.summary.productsAdded} 个${merged.summary.productsRemoved ? `、删掉 ${merged.summary.productsRemoved} 个` : ''}），带知识的 ${imp.products.filter((p) => p.knowledge).length} 个`}
                  </td>
                </tr>
                <tr>
                  <td>全店规则</td>
                  <td>{imp.rulesText === undefined ? '没有这张表' : `${imp.rulesCount} 条`}</td>
                </tr>
                <tr>
                  <td>通用问答</td>
                  <td>{imp.answers === undefined ? '没有这张表' : `${imp.answers.length} 条（新加 ${merged.summary.answersAdded} 条${merged.summary.answersDuplicate ? `，${merged.summary.answersDuplicate} 条和已有的回答一样，不重复加` : ''}）`}</td>
                </tr>
                <tr>
                  <td>跳过的行</td>
                  <td>{imp.skipped.length} 行</td>
                </tr>
              </tbody>
            </table>

            {missingOld.length > 0 && (
              <div className="field-block">
                <b>表里没有的旧商品（{missingOld.map((p) => `${p.cartIndex} 号`).join('、')}）：</b>
                <label className="radio-inline">
                  <input type="radio" checked={!removeMissing} onChange={() => setRemoveMissing(false)} /> 保留
                </label>
                <label className="radio-inline">
                  <input type="radio" checked={removeMissing} onChange={() => setRemoveMissing(true)} /> 删掉
                </label>
              </div>
            )}
            {hasOldText && !!imp.rulesText && (
              <div className="field-block">
                <b>知识库里已经有文字：</b>
                <label className="radio-inline">
                  <input type="radio" checked={rulesMode === 'append'} onChange={() => setRulesMode('append')} /> 追加到后面
                </label>
                <label className="radio-inline">
                  <input type="radio" checked={rulesMode === 'replace'} onChange={() => setRulesMode('replace')} /> 替换
                </label>
              </div>
            )}

            {imp.issues.length > 0 && (
              <>
                <h3>有问题的格子（{imp.issues.length}）</h3>
                <ul className="problems">
                  {imp.issues.map((i, k) => (
                    <li key={k}>{formatKnowledgeIssue(i)}</li>
                  ))}
                </ul>
              </>
            )}
            {imp.skipped.length > 0 && (
              <details>
                <summary className="muted">跳过的行和原因（{imp.skipped.length}）</summary>
                <ul className="skipped">
                  {imp.skipped.map((s, k) => (
                    <li key={k}>{formatKnowledgeIssue(s)}</li>
                  ))}
                </ul>
              </details>
            )}
            {nothing && <p className="warn">表里没有可以导入的内容（说明行和示例行都会跳过）。填好后再导出一次。</p>}
            <p className="muted">确认后先放进这里的修改，商品和价格以表格为准（已有商品的价格上下限、秒杀设置保留）。还要点顶上的“保存”才生效。</p>
            <div className="row-actions">
              <button
                className="primary"
                disabled={nothing}
                onClick={() => {
                  const s = merged.summary
                  props.onApply(merged.config, `已导入知识库表格：商品更新 ${s.productsUpdated}、新加 ${s.productsAdded}${s.productsRemoved ? `、删掉 ${s.productsRemoved}` : ''}，问答新加 ${s.answersAdded}，全店规则 ${imp.rulesCount} 条。点“保存”才生效`)
                  setPreview(null)
                }}
              >
                确认导入
              </button>
              <button onClick={() => setPreview(null)}>取消</button>
            </div>
          </div>
        </div>
      )}
      <span className="muted small-inline">
        模版在飞书：复制一份填好，右上角「…」→ 下载为 → Excel，再在这里导入。
        <button
          className="link"
          onClick={() => {
            void navigator.clipboard?.writeText(KNOWLEDGE_TEMPLATE_URL).then(() => setCopied(true))
          }}
        >
          {copied ? '已复制模版链接' : '复制模版链接'}
        </button>
      </span>
    </>
  )
}
