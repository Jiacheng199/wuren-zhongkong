/** 评论回复：标准答案库 + 回复评论的设置（CLAUDE.md 第 9 条） */
import type { SessionConfig } from '@shared/types'
import { splitAliases } from '../../main/config/products'
import { ANSWER_MAX_CHARS, COMMENT_REPLY_RANGES, DEFAULT_COMMENT_REPLY, KNOWLEDGE_MAX_CHARS } from '../../main/config/sanitize'
import { NumberInput, Section, TextInput } from './fields'
import { ModelApiPanel, useModelApiStatus } from './ModelApiPanel'
import { ANSWER_CATEGORIES, ANSWER_EXAMPLES, KNOWLEDGE_PLACEHOLDER, checkAnswer, modelApiReady, newAnswer, AUTO_REPLY_CONFIRM, confirmToEnable, type StandardAnswer } from './logic'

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
        <label className="nowrap" title="停用的回答不会拿来建议">
          <input type="checkbox" checked={enabled} onChange={(e) => set({ enabled: e.target.checked ? undefined : false })} /> 启用
        </label>
        <div>
          <div className="muted small">观众会怎么问（多个用顿号或逗号隔开）</div>
          <TextInput value={(a.keywords ?? []).join('、')} width="100%" placeholder="多大码、尺码、身高体重" onCommit={(v) => set({ keywords: splitAliases(v) })} />
        </div>
        <div>
          <div className="muted small">
            回答（{ANSWER_MAX_CHARS} 字以内）<span className={len > ANSWER_MAX_CHARS ? 'error' : ''}> · {len} / {ANSWER_MAX_CHARS} 字</span>
          </div>
          <textarea
            className={check.errors.length ? 'invalid' : undefined}
            rows={2}
            value={a.answer}
            placeholder="发到评论区的原文"
            onChange={(e) => set({ answer: e.target.value })}
          />
        </div>
        <div>
          <div className="muted small">分类</div>
          <select value={a.category ?? 'other'} onChange={(e) => set({ category: e.target.value as StandardAnswer['category'] })}>
            {ANSWER_CATEGORIES.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </select>
        </div>
        <div>
          <div className="muted small">关联商品序号</div>
          <NumberInput value={a.cartIndex} width={64} placeholder="可不填" onCommit={(v) => set({ cartIndex: v === undefined ? undefined : Math.round(v) })} />
        </div>
        <button className="icon danger" title="删掉这条回答" onClick={() => props.onChange(null)}>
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

export function CommentsPanel(props: { config: SessionConfig; onAnswers: (answers: StandardAnswer[]) => void; onKnowledge: (text: string) => void; onReply: (r: Reply) => void }) {
  const { config } = props
  const answers = config.comments?.answers ?? []
  const reply = config.commentReply ?? DEFAULT_COMMENT_REPLY
  const r = COMMENT_REPLY_RANGES
  const setReply = (patch: Partial<Reply>): void => props.onReply({ ...reply, ...patch })
  const useModel = reply.source === 'model'
  const [modelStatus, setModelStatus] = useModelApiStatus()
  const modelMissing = modelStatus !== 'unavailable' && modelStatus !== null && !modelApiReady(modelStatus)
  const knowledge = config.comments?.knowledge?.text ?? ''
  const knowledgeLen = Array.from(knowledge.trim()).length

  return (
    <>
      <Section
        title="标准答案库"
        hint={
          useModel
            ? '现在用模型起草：这里的回答也会作为资料给模型。回答里不要写联系方式、站外链接，平台可能判违规。'
            : '观众在评论里问到这些问题时，评论助手会把对应的回答作为建议回复，发出去的是原文。回答里不要写联系方式、站外链接，平台可能判违规。'
        }
        actions={<button onClick={() => props.onAnswers([...answers, newAnswer()])}>+ 添加回答</button>}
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
          <div className="examples">
            <p className="muted">还没有回答。下面是几个填法示例（灰色的只是示例，不会保存），点“添加回答”按自己店里的实际情况写：</p>
            <table className="grid">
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
          </div>
        )}
      </Section>

      <Section
        title="知识库"
        hint={
          <>
            给模型看的资料：店铺政策、尺码、发货、售后、话术要求等，直接写或粘贴；也可以在“商品与排品”页导入飞书的知识库表格，「全店规则」会进这里。模型只依据这里、标准答案库和本场商品表回答，这里没有的不会编。
            {!useModel && <b className="warn"> 选了“模型按知识库起草”才会用到。</b>}
          </>
        }
      >
        <div className="muted small">
          <span className={knowledgeLen > KNOWLEDGE_MAX_CHARS ? 'error' : ''}>
            {knowledgeLen} / {KNOWLEDGE_MAX_CHARS} 字
          </span>
          {knowledgeLen > KNOWLEDGE_MAX_CHARS && <span className="error">，保存时会截掉后面的部分</span>}
        </div>
        <textarea className={knowledgeLen > KNOWLEDGE_MAX_CHARS ? 'invalid knowledge' : 'knowledge'} rows={12} value={knowledge} placeholder={KNOWLEDGE_PLACEHOLDER} onChange={(e) => props.onKnowledge(e.target.value)} />
      </Section>

      <Section
        title="回复评论"
        hint={
          useModel
            ? '观众评论交给模型起草回复，控制台会弹出建议回复，你点确认后软件才发到评论区。'
            : '评论匹配到上面的回答时，控制台会弹出建议回复，你点确认后软件才发到评论区。发出去的是回答的原文。'
        }
      >
        <div className="keep-explain">
          <label className="nowrap">
            <input type="checkbox" checked={reply.enabled} onChange={(e) => setReply({ enabled: e.target.checked })} /> 回复评论
          </label>
          <div className="radios">
            <label className={reply.level === 'confirm' ? 'radio on' : 'radio'}>
              <input type="radio" name="replyLevel" checked={reply.level === 'confirm'} onChange={() => setReply({ level: 'confirm' })} />
              确认后发送
            </label>
            <label className={reply.level === 'auto' ? 'radio on' : 'radio'}>
              <input
                type="radio"
                name="replyLevel"
                checked={reply.level === 'auto'}
                onChange={() => {
                  if (confirmToEnable(true, () => window.confirm(AUTO_REPLY_CONFIRM))) setReply({ level: 'auto' })
                }}
              />
              自动发送（倒数后发，可取消）
            </label>
          </div>
        </div>
        {reply.level === 'auto' && <p className="warn auto-banner">⚠ 现在是自动发送：起草的回复倒数后自己发出去（倒数几秒在“各项限制”里改），倒数期间可以在控制台取消；一键接管后不发。</p>}
        <div className="reply-source">
          <span className="label">回复内容从哪来</span>
          <div className="radios">
            <label className={!useModel ? 'radio on' : 'radio'}>
              <input type="radio" name="replySource" checked={!useModel} onChange={() => setReply({ source: 'answers' })} />
              标准答案库（关键词命中发原文）
            </label>
            <label className={useModel ? 'radio on' : 'radio'}>
              <input type="radio" name="replySource" checked={useModel} onChange={() => setReply({ source: 'model' })} />
              模型按知识库起草
            </label>
            {useModel && modelMissing && <span className="warn">还没填模型接口，不会提出回复</span>}
          </div>
          {useModel && (
            <p className="hint">
              每条观众评论的文字会发给云端模型，不带昵称；模型只依据上面的知识库、标准答案库和本场商品表回答；你点确认才发。
            </p>
          )}
        </div>
        <div className="keep-explain" style={{ marginTop: 10 }}>
          <label className="nowrap">
            <input type="checkbox" checked={reply.mentionAuthor === true} onChange={(e) => setReply({ mentionAuthor: e.target.checked })} /> 回复时在前面加上 @昵称
          </label>
          <span className="muted">发出去的是“@昵称 + 标准答案原文”，读不到昵称的评论不回复。</span>
        </div>
        <table className="grid limits" style={{ marginTop: 10 }}>
          <tbody>
            <tr>
              <td>两次发送最小间隔</td>
              <td className="nowrap">
                <NumberInput value={reply.minIntervalSec} width={80} invalid={reply.minIntervalSec < r.minIntervalSec.min || reply.minIntervalSec > r.minIntervalSec.max} onCommit={(n) => n !== undefined && setReply({ minIntervalSec: n })} />{' '}
                <span className="muted">秒</span>
              </td>
              <td className="muted">
                范围 {r.minIntervalSec.min}–{r.minIntervalSec.max}，默认 {DEFAULT_COMMENT_REPLY.minIntervalSec}
              </td>
            </tr>
            <tr>
              <td>单场最多发几条</td>
              <td className="nowrap">
                <NumberInput value={reply.maxPerSession} width={80} invalid={reply.maxPerSession < r.maxPerSession.min || reply.maxPerSession > r.maxPerSession.max} onCommit={(n) => n !== undefined && setReply({ maxPerSession: n })} />{' '}
                <span className="muted">条</span>
              </td>
              <td className="muted">
                范围 {r.maxPerSession.min}–{r.maxPerSession.max}，默认 {DEFAULT_COMMENT_REPLY.maxPerSession}
              </td>
            </tr>
          </tbody>
        </table>
        {reply.enabled && !useModel && !answers.some((a) => a.enabled !== false && a.answer.trim()) && <p className="warn">还没有可用的回答，打开了也不会有建议回复。</p>}
        {reply.enabled && useModel && !knowledge.trim() && !answers.some((a) => a.enabled !== false && a.answer.trim()) && (
          <p className="warn">知识库和标准答案库都是空的，模型没有资料可依据，不会提出回复。</p>
        )}
      </Section>
      {useModel && <ModelApiPanel status={modelStatus} onStatus={setModelStatus} />}
    </>
  )
}
