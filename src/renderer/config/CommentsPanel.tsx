/** “评论回复”一页：回复方式、标准答案库、知识库（CLAUDE.md 第 9、14 条）。模型接口在“AI 模型”页，这里只显示状态 */
import type { ConfigSection } from '@shared/ipc'
import type { ReplyBookStatus } from '@shared/productCatalog'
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
type Comments = NonNullable<SessionConfig['comments']>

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

function sourceStatus(book: ReplyBookStatus, savedSource: ReplyBookStatus['source']) {
  if (savedSource === 'local') return '正在使用本机知识库'
  if (!book.paired) return '正在使用本机知识库。到“这台电脑”页配对后可同步共享库。'
  if (book.updatedAt === undefined) return '共享知识库待同步，正在使用本机知识库'
  if (!book.online) return 'Mac 离线，使用离线缓存'
  if (book.error) return '继续使用上次同步的共享知识库'
  return '共享知识库已生效'
}

export function CommentsPanel(props: {
  config: SessionConfig
  savedSource: ReplyBookStatus['source']
  onComments: (comments: Comments) => void
  onReply: (r: Reply) => void
  onLimits: (l: SessionConfig['limits']) => void
  onKnowledgeImport?: (next: SessionConfig, message: string) => void
  onGo: (section: ConfigSection) => void
}) {
  const { config } = props
  const { ref, data, problem } = useSessionProducts<HTMLDivElement>()
  const book = data?.replyBook
  const source = config.comments?.knowledgeSource ?? 'admin'
  const shared = props.savedSource === 'admin' && book?.updatedAt !== undefined
  const answers = config.comments?.answers ?? []
  const setComments = (patch: Partial<Comments>) => props.onComments({ answers, ...config.comments, ...patch })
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
  const usableAnswers = shared ? book.count > 0 : answers.some(
    (a) => a.enabled !== false && a.answer.trim() && (useModel || a.keywords?.some((k) => k.trim()))
  )
  const hasText = shared ? book.hasText : knowledgeLen > 0
  const productFacts = config.products.some((p) => p.price !== undefined || (!shared && hasKnowledge(p)))
  const noFacts = data && (data.rows.length ? !data.rows.some((r) => r.facts?.length) : !data.catalog.count)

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
        onChange={(e) => setComments({ knowledge: { text: e.target.value } })}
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
        <div className="ui-row" ref={ref}>
          <b className="ui-title">知识库来源</b>
          <Choice
            name="knowledgeSource"
            label="知识库来源"
            value={source}
            options={[
              { value: 'admin', label: 'Mac 共享知识库', desc: '发布后自动更新。首次同步前用本机，断网用上次同步的内容。' },
              { value: 'local', label: '本机知识库', desc: '用本机填写或导入的资料。共享库继续同步，随时可以切回。' }
            ]}
            onChange={(knowledgeSource) => setComments({ knowledgeSource })}
          />
          <div className="note" role="status">
            {problem ? '暂时读不到知识库状态，稍后自动重试。' : book && (
              <>
                {sourceStatus(book, props.savedSource)}
                {book.updatedAt !== undefined && (
                  <div className="hint">共享库更新于 {new Date(book.updatedAt).toLocaleString('zh-CN', { hour12: false })} · {book.count} 条问答 · {book.products} 款商品</div>
                )}
                {book.error && <div className="warn">同步失败。{book.error}</div>}
              </>
            )}
            {source !== props.savedSource && <div className="warn">{source === 'local' ? '保存后改用本机知识库。' : '保存后优先使用 Mac 共享知识库。'}</div>}
          </div>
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
          {reply.enabled && useModel && !problem && !hasText && !usableAnswers && !productFacts && noFacts && (
            <p className="warn note">⚠ 知识库、标准答案库、商品表和产品信息里都没有能用的资料，模型没有依据，不会有回复。</p>
          )}
          {useModel && (
            <Row label="AI 模型" desc="每条评论的文字会发给模型，不带观众昵称。">
              {line && <span className={line.ready ? 'ok' : 'warn'}>{line.ready ? line.text : `⚠ ${line.text}，现在不会有回复`}</span>}
              <button className="link" onClick={() => props.onGo('ai')}>
                去“AI 模型”页
              </button>
            </Row>
          )}
          {reply.enabled && !useModel && !problem && data && !usableAnswers && (
            <p className="warn note">⚠ {shared ? '共享知识库' : '本机标准答案库'}里还没有能用的回答，现在不会有回复。</p>
          )}
        </div>
        <Toggle label="回复前面加上 @昵称" desc="读不到昵称的评论就不回复。昵称里有一长串数字的不带 @，只发正文。" checked={reply.mentionAuthor === true} onChange={(mentionAuthor) => setReply({ mentionAuthor })} />
        <Fold title="间隔和上限" summary={`两条至少隔 ${reply.minIntervalSec} 秒 · 一场最多 ${reply.maxPerSession} 条`}>
          {range('minIntervalSec', '两条回复至少隔多久', '没隔够时间的评论，先不回复。', '秒')}
          {range('maxPerSession', '一场最多发几条', '发满以后这一场不再回复。', '条')}
        </Fold>
      </Section>

      <Section
        title="本机标准答案库"
        hint={shared ? '共享库生效时不使用这里的回答。切回本机后可以继续用。' : '不要写联系方式和站外链接，平台可能判违规。'}
        actions={
          <>
            {props.onKnowledgeImport && !useModel && <KnowledgeImportButton config={config} onApply={props.onKnowledgeImport} />}
            <button onClick={() => setComments({ answers: [...answers, newAnswer()] })}>+ 添加回答</button>
          </>
        }
      >
        {answers.map((a) => (
          <AnswerRow
            key={a.id}
            a={a}
            config={config}
            onChange={(next) => setComments({ answers: next ? answers.map((x) => (x.id === a.id ? next : x)) : answers.filter((x) => x.id !== a.id) })}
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
          title="本机知识库"
          hint="可以粘贴发货、退换、尺码等资料。使用共享库时仍保留本机的“不能说”。导入 Excel 会更新本机资料，表里有商品时也会填进手动商品表，讲解就只认那张表。"
          actions={props.onKnowledgeImport ? <KnowledgeImportButton primary config={config} onApply={props.onKnowledgeImport} /> : undefined}
        >
          {knowledgeEditor}
        </Section>
      ) : (
        <div className="section-fold">
          <Fold
            title="本机知识库"
            summary={
              <>
                标准答案模式不靠正文起草。共享库仍遵守本机的“不能说”。
                {knowledgeLen > 0 ? <b className="ok"> 已写的 {knowledgeLen} 字都还在，点开能看。</b> : '还没写。'}
                {knowledgeOver && <span className="error"> 超过 {KNOWLEDGE_MAX_CHARS} 字。</span>}
              </>
            }
          >
            {props.onKnowledgeImport && (
              <Row label="导入知识库表格" desc="导入全店规则、通用问答和商品知识，点“保存”后只更新本机。">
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
