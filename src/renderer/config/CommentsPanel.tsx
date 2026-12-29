/** “评论回复”一页：回复方式、标准答案库、知识库（CLAUDE.md 第 9、14 条）。模型接口在“AI 模型”页，这里只显示状态 */
import type { ConfigSection } from '@shared/ipc'
import type { SessionConfig } from '@shared/types'
import { hasKnowledge } from '../../main/config/knowledge'
import { splitAliases } from '../../main/config/products'
import { ANSWER_MAX_CHARS, COMMENT_REPLY_RANGES, DEFAULT_COMMENT_REPLY, KNOWLEDGE_MAX_CHARS } from '../../main/config/sanitize'
import { Choice, Fold, NumberInput, Row, Section, TextInput, Toggle } from './fields'
import { KnowledgeImportButton } from './KnowledgeImport'
import { LimitRow } from './limits'
import { useModelApiStatus } from './ModelApiPanel'
import { modelApiLine } from './modelLine'
import { ANSWER_CATEGORIES, ANSWER_EXAMPLES, AUTO_REPLY_CONFIRM, KNOWLEDGE_PLACEHOLDER, checkAnswer, confirmToEnable, newAnswer, type StandardAnswer } from './logic'
import { useSessionProducts } from './useSessionProducts'

type Reply = NonNullable<SessionConfig['commentReply']>

function AnswerRow(props: { a: StandardAnswer; config: SessionConfig; onChange: (a: StandardAnswer | null) => void }) {
  const { a } = props
  const check = checkAnswer(a, props.config.products, ANSWER_MAX_CHARS)
  const len = Array.from(a.answer.trim()).length
  const set = (patch: Partial<StandardAnswer>): void => {
    const next: StandardAnswer = { ...a, ...patch }
    for (const k of Object.keys(next) as (keyof StandardAnswer)[]) if (next[k] === undefined) delete next[k]
    props.onChange(next)
  }
  const enabled = a.enabled !== false
  return (
    <div className={enabled ? 'rule' : 'rule disabled'}>
      <div className="answer-grid">
        <label className="nowrap answer-on" title="停用的回答不会拿来用">
          <input type="checkbox" checked={enabled} onChange={(e) => set({ enabled: e.target.checked ? undefined : false })} /> 启用
        </label>
        <div className="answer-q">
          <div className="muted small">观众会怎么问（多个用顿号或逗号隔开）</div>
          <TextInput ariaLabel="观众会怎么问" value={(a.keywords ?? []).join('、')} width="100%" placeholder="多大码、尺码、身高体重" onCommit={(v) => set({ keywords: splitAliases(v) })} />
        </div>
        <div className="answer-a">
          <div className="muted small">
            回答（{ANSWER_MAX_CHARS} 字以内）<span className={len > ANSWER_MAX_CHARS ? 'error' : ''}> · {len} / {ANSWER_MAX_CHARS} 字</span>
          </div>
          <textarea
            aria-label="回答"
            className={check.errors.length ? 'invalid' : undefined}
            rows={2}
            value={a.answer}
            placeholder="发到评论区的原文"
            onChange={(e) => set({ answer: e.target.value })}
          />
        </div>
        <div>
          <div className="muted small">分类</div>
          <select aria-label="分类" value={a.category ?? 'other'} onChange={(e) => set({ category: e.target.value as StandardAnswer['category'] })}>
            {ANSWER_CATEGORIES.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </select>
        </div>
        <div>
          <div className="muted small">关联商品序号</div>
          <NumberInput ariaLabel="关联商品序号" value={a.cartIndex} width={64} placeholder="可不填" onCommit={(v) => set({ cartIndex: v === undefined ? undefined : Math.round(v) })} />
        </div>
        <button className="icon danger answer-x" title="删掉这条回答" aria-label="删掉这条回答" onClick={() => props.onChange(null)}>
          ×
        </button>
      </div>
      {[...check.errors.map((m) => ['error', m]), ...check.warnings.map((m) => ['warn', m])].map(([cls, m]) => (
        <div key={m} className={`answer-note ${cls}`}>
          ⚠ {m}
        </div>
      ))}
    </div>
  )
}

/** 知识库、标准答案、手动商品表里都没有资料时才用：本场商品有产品信息，模型就有依据，不提醒 */
function NoMaterialNote() {
  const { ref, data, problem } = useSessionProducts<HTMLDivElement>()
  const none = data ? (data.rows.length ? !data.rows.some((r) => r.facts) : !data.catalog.count) : !!problem
  return <div ref={ref}>{none && <p className="warn note">⚠ 知识库、标准答案库、商品表和产品信息里都没有能用的资料，模型没有依据，不会有回复。</p>}</div>
}

export function CommentsPanel(props: {
  config: SessionConfig
  onAnswers: (answers: StandardAnswer[]) => void
  onKnowledge: (text: string) => void
  onReply: (r: Reply) => void
  onLimits: (l: SessionConfig['limits']) => void
  onKnowledgeImport?: (next: SessionConfig, message: string) => void
  onGo: (section: ConfigSection) => void
}) {
  const { config } = props
  const answers = config.comments?.answers ?? []
  const reply = config.commentReply ?? DEFAULT_COMMENT_REPLY
  const r = COMMENT_REPLY_RANGES
  const setReply = (patch: Partial<Reply>): void => props.onReply({ ...reply, ...patch })
  const useModel = reply.source === 'model'
  const auto = reply.level === 'auto'
  const sec = config.limits.autoCountdownSec
  const [modelStatus] = useModelApiStatus()
  const line = modelApiLine(modelStatus, 'reply')
  const knowledge = config.comments?.knowledge?.text ?? ''
  const knowledgeLen = Array.from(knowledge.trim()).length
  const knowledgeOver = knowledgeLen > KNOWLEDGE_MAX_CHARS
  const usableAnswers = answers.some((a) => a.enabled !== false && a.answer.trim())
  const productFacts = config.products.some((p) => hasKnowledge(p) || p.price !== undefined)

  const range = (key: 'minIntervalSec' | 'maxPerSession', label: string, desc: string, unit: string) => {
    const out = reply[key] < r[key].min || reply[key] > r[key].max || !Number.isInteger(reply[key])
    return (
      <Row label={label} desc={out ? <span className="warn">超出能填的范围，保存时会自动改到范围内。</span> : desc}>
        <NumberInput ariaLabel={label} value={reply[key]} width={72} invalid={out} onCommit={(n) => n !== undefined && setReply({ [key]: n })} />
        <span className="unit">{unit}</span>
        <span className="range">
          {r[key].min}–{r[key].max}
        </span>
      </Row>
    )
  }

  const knowledgeEditor = (
    <>
      <textarea
        aria-label="知识库"
        className={knowledgeOver ? 'invalid knowledge' : 'knowledge'}
        rows={12}
        value={knowledge}
        placeholder={KNOWLEDGE_PLACEHOLDER}
        onChange={(e) => props.onKnowledge(e.target.value)}
      />
      <div className={knowledgeOver ? 'error small' : 'muted small'}>
        {knowledgeLen} / {KNOWLEDGE_MAX_CHARS} 字{knowledgeOver && '，保存时会截掉后面的部分'}
      </div>
    </>
  )

  return (
    <>
      <Section title="怎么回复">
        <Toggle label="回复观众评论" desc="打开后，能回答的评论会准备好一条回复。" checked={reply.enabled} onChange={(enabled) => setReply({ enabled })} />
        <div className="ui-row">
          <b className="ui-title">怎么发出去</b>
          <Choice
            name="replyLevel"
            label="怎么发出去"
            value={reply.level}
            options={[
              { value: 'confirm', label: '我确认后再发', desc: '控制台弹出建议回复，你点确认才发。' },
              { value: 'auto', label: '倒数后自动发', desc: sec > 0 ? `倒数 ${sec} 秒后自己发，倒数时可以取消。` : '现在倒数填的是 0 秒，会直接发。' }
            ]}
            onChange={(level) => {
              if (level === 'confirm' || confirmToEnable(true, () => window.confirm(AUTO_REPLY_CONFIRM))) setReply({ level })
            }}
          />
          {auto && (
            <>
              <LimitRow limitKey="autoCountdownSec" limits={config.limits} onChange={props.onLimits} desc="填 0 就是不倒数，直接发。讲解也用这个数。" />
              <p className="warn auto-banner">⚠ 现在是自动发送，不会再一条条问你。要停就按一键接管。</p>
            </>
          )}
        </div>
        <div className="ui-row">
          <b className="ui-title">回复内容从哪来</b>
          <Choice
            name="replySource"
            label="回复内容从哪来"
            value={useModel ? 'model' : 'answers'}
            options={[
              { value: 'answers', label: '标准答案库', desc: '评论里有填好的问法，就发对应回答的原文。' },
              { value: 'model', label: '让模型起草', desc: '模型只按知识库、标准答案、商品表和产品信息写，没有的不编。' }
            ]}
            onChange={(source) => setReply({ source })}
          />
          {reply.enabled && useModel && !knowledge.trim() && !usableAnswers && !productFacts && <NoMaterialNote />}
          {useModel && (
            <Row label="AI 模型" desc="每条评论的文字会发给模型，不带观众昵称。">
              {line && <span className={line.ready ? 'ok' : 'warn'}>{line.ready ? line.text : `⚠ ${line.text}，现在不会有回复`}</span>}
              <button className="link" onClick={() => props.onGo('ai')}>
                去“AI 模型”页
              </button>
            </Row>
          )}
          {reply.enabled && !useModel && !usableAnswers && <p className="warn note">⚠ 标准答案库里还没有能用的回答，现在不会有回复。</p>}
        </div>
        <Toggle label="回复前面加上 @昵称" desc="读不到昵称的评论就不回复。昵称里有一长串数字的不带 @，只发正文。" checked={reply.mentionAuthor === true} onChange={(mentionAuthor) => setReply({ mentionAuthor })} />
        <Fold title="间隔和上限" summary={`两条至少隔 ${reply.minIntervalSec} 秒 · 一场最多 ${reply.maxPerSession} 条`}>
          {range('minIntervalSec', '两条回复至少隔多久', '没隔够时间的评论，先不回复。', '秒')}
          {range('maxPerSession', '一场最多发几条', '发满以后这一场不再回复。', '条')}
        </Fold>
      </Section>

      <Section
        title="标准答案库"
        hint={`${useModel ? '模型会参考这里的回答。' : '观众问到这些，就用对应的回答。'}不要写联系方式和站外链接，平台可能判违规。`}
        actions={
          <>
            {props.onKnowledgeImport && !useModel && <KnowledgeImportButton config={config} onApply={props.onKnowledgeImport} />}
            <button onClick={() => props.onAnswers([...answers, newAnswer()])}>+ 添加回答</button>
          </>
        }
      >
        {answers.map((a) => (
          <AnswerRow
            key={a.id}
            a={a}
            config={config}
            onChange={(next) => props.onAnswers(next ? answers.map((x) => (x.id === a.id ? next : x)) : answers.filter((x) => x.id !== a.id))}
          />
        ))}
        {!answers.length && (
          <>
            <p className="empty">还没有回答。点“添加回答”，按自己店里的实际情况写。</p>
            <Fold title="看几个填法示例">
              <table className="grid examples">
                <thead>
                  <tr>
                    <th>观众会怎么问</th>
                    <th>回答</th>
                    <th>分类</th>
                  </tr>
                </thead>
                <tbody>
                  {ANSWER_EXAMPLES.map((e) => (
                    <tr key={e.keywords}>
                      <td>{e.keywords}</td>
                      <td>{e.answer}</td>
                      <td>{e.category}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Fold>
          </>
        )}
      </Section>

      {useModel ? (
        <Section
          title="知识库"
          hint="给模型看的资料：发货、退换、尺码、说话要求。支持直接粘贴文字，或点右侧导入 Excel 知识库表格（含全店规则、通用问答和商品知识）。表里有商品时会填进“商品”页的手动商品表，讲解就只认那张表。"
          actions={props.onKnowledgeImport ? <KnowledgeImportButton primary config={config} onApply={props.onKnowledgeImport} /> : undefined}
        >
          {knowledgeEditor}
        </Section>
      ) : (
        <div className="section-fold">
          <Fold
            title="知识库"
            summary={
              <>
                选了“让模型起草”才会用到，现在用不到。
                {knowledgeLen > 0 ? <b className="ok"> 已写的 {knowledgeLen} 字都还在，点开能看。</b> : '还没写。'}
                {knowledgeOver && <span className="error"> 超过 {KNOWLEDGE_MAX_CHARS} 字。</span>}
              </>
            }
          >
            {props.onKnowledgeImport && (
              <Row label="导入知识库表格" desc="飞书导出的 .xlsx，一次导入全店规则、通用问答和商品知识，要点“保存”才生效。">
                <KnowledgeImportButton config={config} onApply={props.onKnowledgeImport} />
              </Row>
            )}
            {knowledgeEditor}
          </Fold>
        </div>
      )}
    </>
  )
}
