/** 播中控制台（F5）。布局：顶部状态 + 一键接管（固定）→ 待确认（固定、最醒目）→ 告警（固定）→ 可滚动的操作台、素材、即将执行和最近操作 → 给主播发消息 → 底部入口。窗口矮的时候接管、停止和待确认挪到最上面（console.css） */
import { useEffect, useRef, useState } from 'react'
import type { ActionRecord, Alert, EngineState, LogEntry, TakeoverHotkeyState, TimelineRule, UpcomingItem } from '@shared/types'
import type { PanelState } from '@shared/ipc'
import {
  ALERT_CODE_LABEL,
  FEATURE_NAME,
  KIND_LABEL,
  actionStatusLabel,
  formatAgo,
  formatClock,
  formatUntil,
  headline,
  micLabel,
  reasonLabel,
  remainingRatio,
  remainingSec,
  resumeClick,
  upcomingWithin
} from './format'
import { CommentActivity } from './CommentActivity'
import { ExplainInfoTag } from './ExplainInfoTag'
import { LiveRoi } from './LiveRoi'
import { LiveClockNote } from './LiveClockNote'
import { keepExplainView, keepResumeEntry, type KeepResumeEntry } from './keepExplain'
import { showDismissAll, summarizeDismissAll, type DismissResult } from './alerts'
import { isReply, recentLines, replyCardView, sortPending } from './reply'
import { mediaLogLabel, mediaLogLines, mergeMediaRows } from './media'
import { MediaSection } from './MediaSection'
import { LiveScreenBar } from './LiveScreenBar'
import { OperatorPanel } from './OperatorPanel'
import { PrompterMessageBar } from './PrompterMessageBar'
import { backgroundGuideView, type BackgroundGuideView } from './backgroundGuide'
import { pageBarView } from './pageWindow'
import { NO_PANELS, footerMark, loadPanels } from './panels'
import type { MediaSource, PageWindowControl } from './source'
import { cardMode, directExplainResult, isDirectExplain } from './direct'
import { runningDetail, statusTiles, type ModeConfig } from './tiles'
import { alertFocus, alertSection, backupNotice, plainText, upcomingMode } from './notices'
import { BackupNotice, BackupStatusBadge, useBackupStatus } from '../backup-config/BackupStatusBadge'
import { READ_ONLY_CONFIRM_LABEL, READ_ONLY_COUNTDOWN_NOTE, appModeBanner, confirmBlocked, isReadOnly, type AppMode } from './readOnly'
import { liveClockView } from './liveClock'
import { takeoverHint } from './takeoverKey'
import { SelfCheckPanel } from './selfcheck/SelfCheckPanel'
import type { SelfCheckSource } from './selfcheck/source'
import { useNow, type ConsoleActions, type ConsoleSource } from './source'

const RESUME_WINDOW_MS = 3000

export function ConsoleApp({ source, selfCheck, demo }: { source: ConsoleSource; selfCheck: SelfCheckSource; demo: boolean }) {
  const now = useNow(200)
  const { state, actions } = source
  const backup = useBackupStatus()
  const panels = usePanels(demo)
  const [showSelfCheck, setShowSelfCheck] = useState(false)
  // 上一次自检有不通过的项：入口按钮上挂一个提醒
  const selfCheckFailed = selfCheck.report ? !selfCheck.report.ok : false
  const openSelfCheck = (): void => {
    setShowSelfCheck(true)
    // 打开就跑一次：开播前点一下就出结果
    selfCheck.run()
  }
  if (!state) return <div className="wzk-loading">正在连接引擎…</div>
  const readOnly = isReadOnly(source.appSettings)
  const bgGuide = backgroundGuideView({
    live: state.liveStartedAt !== undefined,
    readOnly,
    background: source.pageWindow.state?.background
  })
  return (
    <div className={`wzk ${state.mode === 'paused' ? 'is-paused' : ''}`}>
      <div className="wzk-fixed">
        <AppModeBar mode={source.appSettings} actions={actions} />
        <StatusPanel state={state} now={now} demo={demo} actions={actions} config={source.config} media={source.media} readOnly={readOnly} />
        <TakeoverButton state={state} actions={actions} now={now} hotkey={source.appSettings?.takeoverHotkey} />
        <PendingPanel pending={state.pending} actions={actions} now={now} mode={source.appSettings} page={source.pageWindow.state} />
        <AlertsPanel alerts={state.alerts} now={now} actions={actions} bgGuide={bgGuide} pageWindow={source.pageWindow} />
        <BackupNotice view={backupNotice(backup, state.alerts, now)} onClick={() => actions.openWindow('config', 'computer')} />
        {!demo && <LiveRoi live={state.liveStartedAt !== undefined} />}
      </div>
      <div className="wzk-scroll">
        <OperatorPanel state={state} page={source.pageWindow.state} pageControl={source.pageWindow} actions={actions} readOnly={readOnly} now={now} cartRead={source.cartRead} />
        <MediaSection media={source.media} onOpenSettings={() => actions.openWindow('config', 'media')} />
        {!demo && (
          <LiveScreenBar
            enabled={source.config?.prompterProductRank?.enabled !== false}
            allowDisabledBar
            config={source.sessionConfig ?? null}
            onConfigChange={source.onConfigChange}
            now={now}
          />
        )}
        {showSelfCheck && <SelfCheckPanel source={selfCheck} onClose={() => setShowSelfCheck(false)} />}
        <UpcomingPanel items={state.upcoming} timeline={source.config?.timeline} actions={actions} now={now} />
        <RecentPanel records={state.recent} mediaLogs={source.mediaLogs} now={now}>
          {!demo && (
            <CommentActivity live={state.liveStartedAt !== undefined} paused={state.mode === 'paused'} stalled={source.pageWindow.state?.rendering === 'stalled'} mentionAuthor={source.config?.commentReply?.mentionAuthor === true} />
          )}
        </RecentPanel>
      </div>
      <PrompterMessageBar {...source.prompterMessages} card={source.productCard} now={now} onOpenPrompter={() => actions.openWindow('prompter')} onEditPresets={() => actions.openWindow('config', 'prompter')} />
      <PageBar control={source.pageWindow} />
      <footer className="wzk-footer">
        <button className={`btn btn-ghost btn-selfcheck${selfCheckFailed ? ' has-problem' : ''}`} onClick={openSelfCheck} title={selfCheckFailed ? '上一次自检有没通过的项' : '开播前检查登录、页面元素、排品、麦克风、快捷键'}>
          开播自检{selfCheckFailed ? ' ●' : ''}
        </button>
        <button className={`btn btn-ghost${footerMark(panels, 'config').className}`} onClick={() => actions.openWindow('config')} title={`切换到开播配置${footerMark(panels, 'config').note}`}>
          开播配置
        </button>
        <button className="btn btn-ghost" onClick={() => actions.openWindow('prompter')} title="给主播看的，单独一个窗口，可以拖到主播面前的显示器上">
          提词屏
        </button>
        <button className={`btn btn-ghost${footerMark(panels, 'recap').className}`} onClick={() => actions.openWindow('recap')} title={`看每一场的口令、漏触发、误触发、人工干预和告警；直播中也能看${footerMark(panels, 'recap').note}`}>
          复盘
        </button>
        <button className={`btn btn-ghost${footerMark(panels, 'feedback').className}`} onClick={() => actions.openWindow('feedback')} title={`上报 bug、提需求；直播中也能用，不影响自动功能${footerMark(panels, 'feedback').note}`}>
          反馈
        </button>
      </footer>
    </div>
  )
}

/** 主窗口里开着哪些面板（演示模式没有主进程，一个都不算开） */
function usePanels(demo: boolean): PanelState {
  const [panels, setPanels] = useState<PanelState>(NO_PANELS)
  useEffect(() => {
    if (demo || typeof window.wzk?.onPanels !== 'function') return
    void loadPanels(window.wzk).then(setPanels)
    return window.wzk.onPanels(setPanels)
  }, [demo])
  return panels
}

/** 只读模式 / 设置待重开：常驻在最上面，醒目但比红色接管按钮低一级 */
function AppModeBar({ mode, actions }: { mode: AppMode | null; actions: ConsoleActions }) {
  const banner = appModeBanner(mode)
  if (!banner) return null
  return (
    <div className={`appmode appmode-${banner.kind}`} role="status">
      <div className="appmode-main">
        <div className="appmode-title">{banner.title}</div>
        <div className="appmode-detail">{banner.detail}</div>
      </div>
      {banner.openConfig && (
        <button className="btn btn-small appmode-btn" onClick={() => actions.openWindow('config', 'computer')}>
          打开开播配置
        </button>
      )}
    </div>
  )
}

/** 百应页面在独立窗口里时：显示中 / 在后台，一个按钮切换。页面嵌在主窗口里时不显示 */
function PageBar({ control }: { control: PageWindowControl }) {
  const v = pageBarView(control.state)
  if (!v) return null
  return (
    <div className={`pagebar${v.summoned ? ' is-summoned' : ''}`}>
      <div className="pagebar-main">
        <div className="pagebar-status">
          <span className="pagebar-dot" aria-hidden />
          {v.status}
        </div>
        {control.error ? <div className="pagebar-error">{control.error}</div> : v.hint && <div className="pagebar-hint">{v.hint}</div>}
      </div>
      <button className="btn btn-small pagebar-btn" disabled={control.busy} onClick={() => control.toggle(v.target)}>
        {control.busy ? '请稍候…' : v.button}
      </button>
    </div>
  )
}

function StatusPanel({ state, now, demo, actions, config, media, readOnly }: { state: EngineState; now: number; demo: boolean; actions: ConsoleActions; config: ModeConfig | null; media: MediaSource; readOnly: boolean }) {
  const tiles = statusTiles({ levels: state.levels, degraded: state.degraded, keepExplain: state.keepExplain, keepWaiting: state.keepWaiting, config, media: media.settings, judging: media.status?.judging })
  const head = headline(state, runningDetail(tiles, readOnly))
  const clock = liveClockView(state, now)
  const mic = micLabel(state.mic)
  // 点了“停止”“不接了”，同一个位置马上换成“接上持续讲解”，或者整条没了、“一键接管”移上来：1 秒内原地留着、不能点，免得双击点错
  const [justStopped, setJustStopped] = useState(false)
  const resumeEntry = keepResumeFor(state, config?.keepExplain?.enabled, readOnly, justStopped)
  useEffect(() => {
    if (!justStopped) return
    const timer = window.setTimeout(() => setJustStopped(false), 1000)
    return () => window.clearTimeout(timer)
  }, [justStopped])
  const stopKeep = (): void => {
    setJustStopped(true)
    actions.stopKeepExplain()
  }
  const micBody = (
    <>
      <span className="mic-bars" aria-hidden>
        {[0.15, 0.35, 0.55, 0.75].map((t) => (
          <i key={t} className={state.mic.ok && state.mic.level >= t ? 'on' : ''} />
        ))}
      </span>
      {mic.text}
    </>
  )
  return (
    <section className="status">
      <div className="status-head">
        <span className={`dot tone-${head.tone}`} />
        <span className={`status-title tone-${head.tone}`}>{head.text}</span>
        {demo && <span className="tag tag-demo">演示</span>}
        <span className="status-meta">
          {clock.text}
          {state.onlineCount !== undefined && ` · 在线 ${state.onlineCount}`}
        </span>
        <BackupStatusBadge dotOnly onClick={() => actions.openWindow('config', 'computer')} />
      </div>
      <p className="status-detail">{head.detail}</p>
      <div className="tiles">
        {tiles.map((t) => (
          <button key={t.key} type="button" className={`tile tone-border-${t.tone}`} title={`${t.title}。点一下去设置`} onClick={() => actions.openWindow('config', t.section)}>
            <span className="tile-name">{t.name}</span>
            <span className={`tile-value tone-${t.tone}`}>{t.value}</span>
            {t.note && <span className="tile-note">{t.note}</span>}
          </button>
        ))}
      </div>
      <div className="status-row">
        <div className={`mic tone-${mic.tone}`} title="麦克风">
          {micBody}
        </div>
        <LiveClockNote view={clock} liveStartedAt={state.liveStartedAt} now={now} onCorrect={actions.setLiveElapsedMinutes} />
        {/* 下面的持续讲解条、“接上持续讲解”已经写了是哪个商品，就不再重复 */}
        {state.currentExplain && !resumeEntry && state.keepExplain?.cartIndex !== state.currentExplain.cartIndex && (
          <div className="explaining">
            <span className="explaining-text">
              正在讲解 <b>{state.currentExplain.cartIndex} 号</b>
              {state.currentExplain.title && ` ${state.currentExplain.title}`}
            </span>
            <ExplainInfoTag state={state} cartIndex={state.currentExplain.cartIndex} />
          </div>
        )}
      </div>
      <KeepExplainBar state={state} now={now} onStop={stopKeep} />
      <KeepResumeBar state={state} entry={resumeEntry} actions={actions} onStop={stopKeep} />
    </section>
  )
}

function keepResumeFor(state: EngineState, keepEnabled: boolean | undefined, readOnly: boolean, justStopped: boolean): KeepResumeEntry | null {
  const row = state.cart?.find((r) => r.explaining)
  return keepResumeEntry({
    keepExplain: state.keepExplain,
    keepWaiting: state.keepWaiting,
    explainingIndex: row?.cartIndex ?? state.currentExplain?.cartIndex,
    explainingTitle: row?.title ?? state.currentExplain?.title,
    keepEnabled,
    paused: state.mode === 'paused',
    readOnly,
    justStopped
  })
}

/** 有商品在讲解、但没在持续讲解时：一个明显的“接上持续讲解”（等于在操作台点这一行）。恢复后在等着自己接上时，写明在等什么，可以不接 */
function KeepResumeBar({ state, entry, actions, onStop }: { state: EngineState; entry: KeepResumeEntry | null; actions: ConsoleActions; onStop: () => void }) {
  const [busy, setBusy] = useState(false)
  /** 点按钮留下的说明：点的是几号、什么时候点的 */
  const [msg, setMsg] = useState<{ text: string; ok: boolean; cartIndex: number; at: number } | null>(null)
  const waiting = entry?.waitingFor !== undefined
  const keeping = state.keepExplain !== undefined
  // 这一号后来有结果了：“去找了”“正在执行”都过时了，没成的原因告警里有
  const settled = msg !== null && state.recent.some((r) => (r.kind === 'explain' || r.kind === 'explainPop') && r.cartIndex === msg.cartIndex && r.statusAt >= msg.at && (r.status === 'succeeded' || r.status === 'failed'))
  // 开始等、不等了、接上了、有结果了：上一次点按钮留下的话都不能再挂着
  useEffect(() => setMsg(null), [waiting, keeping, settled])
  // 接上以后入口就消失了，说明留在持续讲解条上意义不大，这里只在失败时留着
  if (!entry) return msg && !msg.ok ? <div className="keep-resume-msg is-error">{msg.text}</div> : null
  const { cartIndex, waitingFor } = entry
  const onClick = (): void => {
    if (cartIndex === undefined) return
    const at = Date.now()
    setBusy(true)
    setMsg(null)
    void actions.explainNow(cartIndex).then((r) => {
      setBusy(false)
      // 成功但没带说明：只是开始到页面上找，还没接上。接上了这一条自己会换成“正在持续讲解”
      setMsg(r.ok && !r.message ? null : { ok: r.ok, text: r.message ?? '没接上', cartIndex, at })
    })
  }
  return (
    <div className="keep-resume" role={waitingFor && 'status'}>
      <div className="keep-resume-main">
        <div className="keep-resume-text">
          <span>{entry.text}</span>
          {!waitingFor && cartIndex !== undefined && <ExplainInfoTag state={state} cartIndex={cartIndex} />}
        </div>
        {entry.disabledReason ? <div className="keep-resume-sub">{entry.disabledReason}</div> : msg ? <div className={`keep-resume-sub${msg.ok ? '' : ' is-error'}`}>{msg.text}</div> : waitingFor && <div className="keep-resume-sub">{waitingFor}</div>}
      </div>
      {cartIndex !== undefined && (
        <button className="btn keep-resume-btn" disabled={busy || !!entry.disabledReason} onClick={onClick} title={waitingFor ? '软件到页面上找到这一行：还在讲解就再弹一次讲解卡，接上持续讲解；不在讲解就不点' : '再弹一次讲解卡，并接上持续讲解'}>
          {busy ? '正在接…' : entry.label}
        </button>
      )}
      {waitingFor && (
        <button className="btn keep-stop" onClick={onStop} title="不再等着接持续讲解；页面上的讲解不动">
          不接了
        </button>
      )}
    </div>
  )
}

/** 持续讲解：醒目但比接管按钮低一级（蓝色、单行），一键停止 */
function KeepExplainBar({ state, now, onStop }: { state: EngineState; now: number; onStop: () => void }) {
  const view = keepExplainView(state.keepExplain, now)
  if (!view) return null
  return (
    <div className="keep" role="status" aria-label={view.line}>
      <span className="keep-dot" aria-hidden />
      <div className="keep-main">
        <div className="keep-title">{view.title}</div>
        <div className="keep-sub">
          {view.count}
          {view.next && <> · <b>{view.next}</b></>}
          {state.keepExplain && <ExplainInfoTag state={state} cartIndex={state.keepExplain.cartIndex} />}
        </div>
      </div>
      <button className="btn keep-stop" onClick={onStop} aria-label="停止持续讲解" title="不再自动弹讲解卡；页面上的讲解不动">
        停止
      </button>
    </div>
  )
}

function TakeoverButton({ state, actions, now, hotkey }: { state: EngineState; actions: ConsoleActions; now: number; hotkey: TakeoverHotkeyState | undefined }) {
  const [armedAt, setArmedAt] = useState<number | null>(null)
  const paused = state.mode === 'paused'
  // 状态一变（被接管、被恢复）就取消“待二次确认”
  useEffect(() => setArmedAt(null), [state.mode])
  const armed = armedAt !== null && now - armedAt <= RESUME_WINDOW_MS

  if (!paused) {
    const hint = takeoverHint(hotkey)
    return (
      <button className="takeover" onClick={actions.takeover}>
        <span className="takeover-main">一键接管</span>
        <span className="takeover-sub">{hint.main}</span>
        {hint.note && <span className="takeover-note">{hint.note}</span>}
      </button>
    )
  }
  const onResume = (): void => {
    const t = Date.now()
    if (resumeClick(armedAt, t, RESUME_WINDOW_MS) === 'resume') {
      setArmedAt(null)
      actions.resume()
    } else setArmedAt(t)
  }
  return (
    <button className={`resume ${armed ? 'is-armed' : ''}`} onClick={onResume}>
      {armed ? (
        <>
          <span className="takeover-main">再点一次，确认恢复</span>
          <span className="takeover-sub">{Math.max(1, Math.ceil((RESUME_WINDOW_MS - (now - armedAt)) / 1000))} 秒内有效 · 恢复后按上面写的方式工作</span>
        </>
      ) : (
        <>
          <span className="takeover-main">恢复</span>
          <span className="takeover-sub">要点两下 · 暂停期间软件不做任何操作</span>
        </>
      )}
    </button>
  )
}

function PendingPanel({ pending, actions, now, mode, page }: { pending: ActionRecord[]; actions: ConsoleActions; now: number; mode: AppMode | null; page: PageWindowControl['state'] }) {
  const list = sortPending(pending)
  const box = useRef<HTMLElement>(null)
  const known = useRef<string[]>([])
  const ids = list.map((p) => p.id).join()
  // 往下滚着看告警时来了新的：滚回最上面，不然它在看不见的地方等到作废。后面的顶上来不算，那时动了会点错
  useEffect(() => {
    const before = known.current
    known.current = ids.split(',')
    const fixed = box.current?.closest('.wzk-fixed')
    if (fixed && !before.includes(known.current[0]!)) fixed.scrollTop = 0
  }, [ids])
  if (list.length === 0) return <div className="pending-empty">没有等你处理的动作</div>
  return (
    <section className="pending" ref={box}>
      <h2 className="section-title tone-warn">
        等你处理 <span className="count">{list.length}</span>
      </h2>
      <div className="pending-list">
        {list.map((p) => (
          <PendingCard key={p.id} record={p} actions={actions} now={now} mode={mode} page={page} />
        ))}
      </div>
    </section>
  )
}

function PendingCard({ record, actions, now, mode, page }: { record: ActionRecord; actions: ConsoleActions; now: number; mode: AppMode | null; page: PageWindowControl['state'] }) {
  if (isReply(record)) return <ReplyCard record={record} actions={actions} now={now} mode={mode} />
  const blocked = confirmBlocked(record.kind, mode)
  const bg = page?.background
  const waiting = record.confirmInBackground && (bg?.phase !== 'ready' || page?.rendering === 'stalled')
  const sec = remainingSec(record.deadlineAt, now)
  const ratio = remainingRatio(record, now)
  const cm = cardMode(record)
  const isCountdown = cm === 'countdown'
  const direct = isDirectExplain(record)
  return (
    <div className={`pcard ${isCountdown ? 'pcard-countdown' : cm === 'executing' ? 'pcard-executing' : 'pcard-confirm'}`}>
      <div className="pcard-top">
        <span className="pcard-kind">
          {FEATURE_NAME[record.feature] === KIND_LABEL[record.kind] ? KIND_LABEL[record.kind] : `${FEATURE_NAME[record.feature]} · ${KIND_LABEL[record.kind]}`}
          {direct && <span className="tag-direct">{isCountdown ? '自动' : '直接执行'}</span>}
        </span>
        {cm === 'executing' ? (
          <span className="pcard-exec">执行中…</span>
        ) : (
          <span className="pcard-sec">
            {record.deadlineAt === undefined ? '' : sec > 0 ? `${sec}` : '0'}
            <small>{isCountdown ? ' 秒后执行' : ' 秒后作废'}</small>
          </span>
        )}
      </div>
      <div className="pcard-summary">{record.summary}</div>
      <div className="pcard-reason">{reasonLabel(record.reason)}</div>
      {waiting && (
        <div className="pcard-readonly">
          {bg?.phase === 'visible'
            ? `先点“${bg.hasBrowseCopy ? '返回浏览页' : '开启后台运行'}”或切到其他标签，再确认讲解。`
            : '等后台就绪后再确认讲解。'}
        </div>
      )}
      {cm !== 'executing' && (
        <div className="bar">
          <i style={{ width: `${ratio * 100}%` }} />
        </div>
      )}
      {blocked && record.status === 'countdown' && <div className="pcard-readonly">{READ_ONLY_COUNTDOWN_NOTE}</div>}
      {cm === 'executing' ? (
        <div className="pcard-execnote">{direct ? `${directExplainResult(record)}（没经过确认，听到口令直接执行；要停就点上面的一键接管）` : '正在页面上执行，等页面上出结果'}</div>
      ) : (
      <div className="pcard-actions">
        {isCountdown ? (
          <button className="btn btn-cancel btn-wide btn-cancel-auto" onClick={() => actions.cancel(record.id)}>
            取消
          </button>
        ) : (
          <>
            <button className={`btn btn-confirm${blocked ? ' is-blocked' : ''}`} disabled={blocked || waiting} aria-label={blocked ? READ_ONLY_CONFIRM_LABEL : undefined} onClick={() => actions.confirm(record.id)} title={blocked ? '只读模式：到开播配置里打开“允许软件在百应页面上操作”，再重开软件' : undefined}>
              {blocked ? READ_ONLY_CONFIRM_LABEL : waiting ? '等后台就绪' : '确认'}
            </button>
            <button className="btn btn-cancel" onClick={() => actions.cancel(record.id)}>
              取消
            </button>
          </>
        )}
      </div>
      )}
    </div>
  )
}

/** 回复评论的待确认：和讲解区分开（紫色），观众原话和要发的全文都完整显示，按钮写全“确认发送” */
function ReplyCard({ record, actions, now, mode }: { record: ActionRecord; actions: ConsoleActions; now: number; mode: AppMode | null }) {
  const v = replyCardView(record, now)
  const blocked = confirmBlocked(record.kind, mode)
  const ratio = remainingRatio(record, now)
  return (
    <div className={`pcard pcard-reply${v.auto ? ' pcard-countdown' : ''}`}>
      <div className="pcard-top">
        <span className="pcard-kind">
          评论 · {KIND_LABEL[record.kind]}
          <span className={`reply-src reply-src-${v.source.kind}`}>{v.source.label}</span>
        </span>
        <span className="pcard-deadline">{record.deadlineAt === undefined ? '' : v.deadline}</span>
      </div>
      <div className="reply-q">
        <span className="reply-who">{v.nickname}</span> 问：<span className="reply-qtext">{v.question}</span>
      </div>
      <div className="reply-label">
        将发送到评论区
        <span className={`reply-len${v.tooLong ? ' tone-danger' : ''}`}>
          {v.length}
          {v.tooLong && '，超过 100 字'}
        </span>
      </div>
      {v.source.hint && <div className="reply-hint">{v.source.hint}</div>}
      <div className="reply-foot">
        <div className="reply-text">{v.replyText}</div>
        <div className="bar">
          <i style={{ width: `${ratio * 100}%` }} />
        </div>
        {blocked && record.status === 'countdown' && <div className="pcard-readonly">{READ_ONLY_COUNTDOWN_NOTE}</div>}
        <div className="pcard-actions">
          {v.auto ? (
            <button className="btn btn-cancel btn-wide btn-cancel-auto" onClick={() => actions.cancel(record.id)}>
              {v.cancelLabel}
            </button>
          ) : (
            <>
              <button className={`btn btn-confirm btn-send${blocked ? ' is-blocked' : ''}`} disabled={blocked} aria-label={blocked ? READ_ONLY_CONFIRM_LABEL : undefined} onClick={() => actions.confirm(record.id)} title={blocked ? '只读模式：到开播配置里打开“允许软件在百应页面上操作”，再重开软件' : undefined}>
                {blocked ? READ_ONLY_CONFIRM_LABEL : v.confirmLabel}
              </button>
              <button className="btn btn-cancel" onClick={() => actions.cancel(record.id)}>
                取消
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

/** 告警：每条右边一个“×”关掉（只是不再显示）；3 条以上多一个“全部关掉”。只读提示条不是告警，不受影响 */
function AlertsPanel({ alerts, now, actions, bgGuide, pageWindow }: { alerts: Alert[]; now: number; actions: ConsoleActions; bgGuide?: BackgroundGuideView | null; pageWindow?: PageWindowControl }) {
  const [busy, setBusy] = useState<Set<string>>(() => new Set())
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [allError, setAllError] = useState<string | null>(null)
  if (alerts.length === 0) return null

  const dismissOne = async (id: string): Promise<DismissResult> => {
    setBusy((b) => new Set(b).add(id))
    const r = await actions.dismissAlert(id)
    setBusy((b) => {
      const n = new Set(b)
      n.delete(id)
      return n
    })
    setErrors((e) => {
      const n = { ...e }
      if (r.ok) delete n[id]
      else n[id] = r.message ?? '没能关掉这条告警'
      return n
    })
    return r
  }
  const dismissAll = async (): Promise<void> => {
    setAllError(null)
    const results: DismissResult[] = []
    for (const a of alerts) results.push(await dismissOne(a.id))
    setAllError(summarizeDismissAll(results))
  }

  return (
    <section className="alerts">
      {showDismissAll(alerts.length) && (
        <div className="alerts-head">
          <span>{alerts.length} 条告警</span>
          <button className="btn btn-small alerts-all" onClick={() => void dismissAll()} title="只是不再显示；同样的问题再出现会重新告警">
            全部关掉
          </button>
        </div>
      )}
      {allError && <div className="alert-err">{allError}</div>}
      {alerts.map((a) => (
        <div key={a.id} className="alert">
          <span className="alert-icon" aria-hidden>
            !
          </span>
          <div className="alert-body">
            <div className="alert-title">
              {ALERT_CODE_LABEL[a.code]}
              {a.feature && <span className="alert-feature">{FEATURE_NAME[a.feature]}</span>}
              <span className="alert-time">{formatAgo(a.at, now)}</span>
            </div>
            <div className="alert-msg">
              {plainText(a.message)}
              {alertSection(a.code) && (
                <button className="alert-go" onClick={() => actions.openWindow('config', alertSection(a.code), alertFocus(a.code))}>
                  去设置
                </button>
              )}
            </div>
            {a.code === 'backgroundUnavailable' && bgGuide?.actionLabel && pageWindow?.enterBackground && (
              <div className="alert-actions">
                <button
                  type="button"
                  className="btn btn-small alert-bg-btn"
                  data-action="enter-background-browse"
                  disabled={pageWindow.busy}
                  onClick={() => pageWindow.enterBackground?.()}
                >
                  {pageWindow.busy ? '请稍候…' : bgGuide.actionLabel}
                </button>
                {pageWindow.error && <span className="alert-err">{pageWindow.error}</span>}
              </div>
            )}
            {errors[a.id] && <div className="alert-err">{errors[a.id]}</div>}
          </div>
          <button
            className="alert-x"
            disabled={busy.has(a.id)}
            onClick={() => void dismissOne(a.id)}
            aria-label={`关掉这条告警：${ALERT_CODE_LABEL[a.code]}`}
            title="关掉（只是不再显示；同样的问题再出现会重新告警）"
          >
            ×
          </button>
        </div>
      ))}
    </section>
  )
}

function UpcomingPanel({ items, timeline, actions, now }: { items: UpcomingItem[]; timeline: TimelineRule[] | undefined; actions: ConsoleActions; now: number }) {
  const list = upcomingWithin(items, now)
  const mode = upcomingMode(list, timeline)
  if (mode === 'hidden') return null
  return (
    <section className="panel">
      <h2 className="section-title">
        即将执行 <span className="hint">{mode === 'line' ? '5 分钟内没有脚本动作' : '未来 5 分钟的脚本'}</span>
      </h2>
      {mode === 'list' && (
        <ul className="rows">
          {list.map((u) => (
            <li key={u.id} className={`row ${u.skipped ? 'is-skipped' : ''}`}>
              <span className="row-when">{formatUntil(u.dueAt, now)}</span>
              <span className="row-text">{u.summary}</span>
              {u.skipped ? (
                <span className="tag tone-muted">已跳过</span>
              ) : (
                <button className="btn btn-small" onClick={() => actions.skipUpcoming(u.id)}>
                  跳过
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function RecentPanel({ records, mediaLogs, now, children }: { records: ActionRecord[]; mediaLogs: LogEntry[]; now: number; children: React.ReactNode }) {
  const rows = mergeMediaRows(records.slice(0, 20), mediaLogs)
  return (
    <section className="panel">
      <h2 className="section-title">最近操作 <span className="hint">{rows.length === 0 ? '还没有操作' : '最近 20 条'}</span></h2>
      {children}
      {rows.length > 0 && (
        <ul className="rows">
          {rows.map((row) => {
            if (row.type === 'media') {
              const e = row.entry
              const st = mediaLogLabel(e)
              const lines = mediaLogLines(e)
              return (
                <li key={`m-${e.id}`} className="row row-recent row-media">
                  <span className="row-when" title={formatAgo(e.at, now)}>
                    {formatClock(e.at)}
                  </span>
                  <div className="row-main">
                    <div className="row-text">{lines.text}</div>
                    <div className="row-sub">
                      {lines.sub}
                      {e.detail && <span className={`row-detail tone-${st.tone}`}> · {plainText(e.detail)}</span>}
                    </div>
                  </div>
                  <span className={`tag tag-fill tone-bg-${st.tone}`}>{st.text}</span>
                </li>
              )
            }
            const r = row.record
            const st = actionStatusLabel(r.status, r.checking, r.detail)
            const lines = recentLines(r)
            return (
              <li key={`${r.id}-${r.statusAt}`} className={`row row-recent${isReply(r) ? ' row-reply' : ''}${isDirectExplain(r) ? ' row-direct' : ''}`}>
                <span className="row-when" title={formatAgo(r.statusAt, now)}>
                  {formatClock(r.statusAt)}
                </span>
                <div className="row-main">
                  <div className="row-text">{lines.text}</div>
                  <div className="row-sub">
                    {lines.sub}
                    {r.detail && <span className={`row-detail tone-${st.tone}`}> · {plainText(r.detail)}</span>}
                  </div>
                </div>
                {(isDirectExplain(r) || (isReply(r) && r.level === 'auto')) && <span className="tag-direct">{isReply(r) ? '自动发送' : '直接执行'}</span>}
                <span className={`tag tag-fill tone-bg-${st.tone}`}>{st.text}</span>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
