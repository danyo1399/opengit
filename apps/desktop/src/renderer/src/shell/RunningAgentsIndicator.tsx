import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Bot, Check, History } from 'lucide-react'
import {
  AGENT_ATTENTION_LABELS,
  agentAttentionReason,
  nextAttentionPulseDelayMs,
  partitionGlobalAgents,
  runningAgentBadgeText,
  runningAgentCounts,
  runningAgentsSummaryLabel,
  type RunningAgentItem,
} from '@shared/runningAgents'
import { useApp } from '@renderer/state/appStore'
import { navigateToRunningAgent, useRunningAgents } from '@renderer/state/runningAgentsStore'
import { AgentIcon } from '@renderer/ui/AgentIcon'
import { cx } from '@renderer/util/cx'
import '../styles/running-agents.css'

interface PopoverPosition {
  top: number
  right: number
}

/**
 * Top-right global agents indicator and popover across all repositories,
 * worktrees, and workspaces, surfacing both active runs and agents that need
 * user attention alongside independent quit-safety status.
 */
export function RunningAgentsIndicator() {
  const [open, setOpen] = useState(false)
  const [refreshKey, setRefreshKey] = useState(0)
  const [, setPulseTick] = useState(0)
  const [pos, setPos] = useState<PopoverPosition>({ top: 42, right: 8 })
  const btnRef = useRef<HTMLButtonElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)

  const items = useRunningAgents({ refreshKey })
  const { attention, running } = useMemo(() => partitionGlobalAgents(items), [items])
  const counts = runningAgentCounts(items)
  const summaryLabel = runningAgentsSummaryLabel(items)

  const pulseDelay = nextAttentionPulseDelayMs(attention, Date.now())
  const attentionEscalated = pulseDelay === 0

  useEffect(() => {
    if (pulseDelay === null || pulseDelay === 0) return
    const timer = window.setTimeout(() => setPulseTick((tick) => tick + 1), pulseDelay + 50)
    return () => window.clearTimeout(timer)
  }, [pulseDelay])

  const updatePosition = useCallback(() => {
    const rect = btnRef.current?.getBoundingClientRect()
    if (!rect) return
    setPos({
      top: Math.round(rect.bottom + 4),
      right: Math.max(8, Math.round(window.innerWidth - rect.right)),
    })
  }, [])

  useEffect(() => {
    if (!open) return
    updatePosition()

    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (popoverRef.current?.contains(target) || btnRef.current?.contains(target)) return
      setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    const onResize = () => updatePosition()

    document.addEventListener('mousedown', onMouseDown)
    document.addEventListener('keydown', onKeyDown)
    window.addEventListener('resize', onResize)

    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      document.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('resize', onResize)
    }
  }, [open, updatePosition])

  const hasRunning = counts.working > 0
  const hasAttention = counts.attention > 0
  const isSplit = hasRunning && hasAttention
  const onlyWaiting = !hasRunning && hasAttention && counts.waiting === counts.attention
  const primaryCount = hasRunning ? counts.working : hasAttention ? counts.attention : 0

  const renderAgentRow = (item: RunningAgentItem, isAttention: boolean) => {
    const reason = isAttention ? agentAttentionReason(item) : null
    const stateLabel = reason
      ? AGENT_ATTENTION_LABELS[reason]
      : item.state === 'working'
        ? 'Working'
        : 'Running'
    const cliAgentId = item.source.kind === 'agent-terminal' ? item.source.cliAgentId : undefined
    return (
      <div key={item.id} className="og-running-agent-row">
        <button
          type="button"
          className="og-running-agent"
          data-testid="running-agent-item"
          data-section={isAttention ? 'attention' : 'running'}
          data-attention-reason={reason ?? undefined}
          data-kind={item.source.kind}
          data-state={item.state}
          data-agent-id={item.id}
          onClick={() => {
            setOpen(false)
            void navigateToRunningAgent(item)
          }}
        >
          <span className="og-running-agent__glyph">
            <span
              className={cx(
                'og-running-agent__dot',
                isAttention ? 'og-running-agent__dot--attention' : `og-running-agent__dot--${item.state}`,
              )}
              aria-hidden
            />
            {item.source.kind === 'agent-chat' ? (
              <Bot className="og-running-agent__icon" aria-hidden />
            ) : (
              <AgentIcon
                agentId={item.source.agentId}
                agentName={item.source.agentName}
                className="og-running-agent__icon"
              />
            )}
          </span>
          <span className="og-running-agent__content">
            <span className="og-running-agent__top">
              <span className="og-running-agent__title">{item.title}</span>
              <span
                className={cx(
                  'og-running-agent__state',
                  isAttention ? 'og-running-agent__state--attention' : `og-running-agent__state--${item.state}`,
                )}
              >
                {stateLabel}
              </span>
            </span>
            <span className="og-running-agent__context" data-tip={item.cwd}>
              {item.workspaceName && <span className="og-running-agent__workspace">{item.workspaceName}</span>}
              <span className="og-running-agent__repo">{item.context}</span>
            </span>
            {item.detail && (
              <span className="og-running-agent__detail" data-tip={item.detail}>
                {item.detail}
              </span>
            )}
          </span>
        </button>
        {cliAgentId && (
          <button
            type="button"
            className="og-running-agent__inspect"
            aria-label={`Inspect ${item.title} in CLI Sessions`}
            data-tip="Inspect in CLI Sessions"
            data-testid="running-agent-inspect-session"
            onClick={() => {
              setOpen(false)
              useApp.getState().showCliSessions(cliAgentId)
            }}
          >
            <History aria-hidden />
          </button>
        )}
      </div>
    )
  }

  return (
    <span className="og-running-agents">
      <button
        ref={btnRef}
        type="button"
        className={cx(
          'og-running-agents__btn',
          open && 'og-running-agents__btn--open',
          hasRunning && 'og-running-agents__btn--active',
          onlyWaiting && 'og-running-agents__btn--waiting',
          hasAttention && 'og-running-agents__btn--attention',
          isSplit && 'og-running-agents__btn--split',
          attentionEscalated && 'og-running-agents__btn--attention-pulse',
        )}
        aria-label={summaryLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-tip={summaryLabel}
        data-testid="running-agents-indicator"
        data-count={String(counts.working)}
        data-attention-count={String(counts.attention)}
        data-running={hasRunning ? 'true' : 'false'}
        data-attention={hasAttention ? 'true' : 'false'}
        data-attention-pulse={attentionEscalated ? 'true' : undefined}
        onClick={() => {
          setOpen((was) => {
            if (!was) setRefreshKey((key) => key + 1)
            return !was
          })
        }}
      >
        {isSplit ? (
          <>
            <span className="og-running-agents__segment og-running-agents__segment--active">
              <span className="og-running-agents__dot og-running-agents__dot--active" aria-hidden />
              <Bot className="og-running-agents__icon" aria-hidden />
              <span className="og-running-agents__count" data-testid="running-agents-count">
                {runningAgentBadgeText(counts.working)}
              </span>
            </span>
            <span className="og-running-agents__segment og-running-agents__segment--attention">
              <span className="og-running-agents__dot og-running-agents__dot--attention" aria-hidden />
              <span
                className="og-running-agents__attention-count"
                data-testid="running-agents-attention-count"
                aria-hidden
              >
                {runningAgentBadgeText(counts.attention)}
              </span>
            </span>
          </>
        ) : (
          <>
            {(hasRunning || hasAttention) && (
              <span
                className={cx(
                  'og-running-agents__dot',
                  hasRunning ? 'og-running-agents__dot--active' : 'og-running-agents__dot--attention',
                )}
                aria-hidden
              />
            )}
            <Bot className="og-running-agents__icon" aria-hidden />
            <span
              className={cx('og-running-agents__count', !hasRunning && hasAttention && 'og-running-agents__count--attention')}
              data-testid="running-agents-count"
            >
              {runningAgentBadgeText(primaryCount)}
            </span>
          </>
        )}
      </button>

      {open &&
        createPortal(
          <div
            ref={popoverRef}
            className="og-running-agents-popover"
            role="dialog"
            aria-label="Agents"
            data-testid="running-agents-popover"
            style={{ top: pos.top, right: pos.right }}
          >
            <div className="og-running-agents-popover__header">
              <div className="og-running-agents-popover__heading">
                <span className="og-running-agents-popover__title">Agents</span>
                <button
                  type="button"
                  className="og-running-agents-popover__history-btn"
                  data-testid="running-agents-cli-sessions"
                  onClick={() => {
                    setOpen(false)
                    useApp.getState().showCliSessions()
                  }}
                >
                  <History aria-hidden />
                  <span>CLI Sessions</span>
                </button>
              </div>
              <div className="og-running-agents-popover__statuses">
                {hasAttention && (
                  <span
                    className="og-running-agents-popover__status og-running-agents-popover__status--attention"
                    data-testid="running-agents-attention"
                  >
                    {counts.attention === 1 ? '1 needs attention' : `${counts.attention} need attention`}
                  </span>
                )}
                {counts.safeToQuit ? (
                  <span
                    className="og-running-agents-popover__status og-running-agents-popover__status--safe"
                    data-testid="running-agents-safe"
                  >
                    <Check aria-hidden />
                    Safe to quit
                  </span>
                ) : hasRunning ? (
                  <span
                    className="og-running-agents-popover__status og-running-agents-popover__status--active"
                    data-testid="running-agents-active"
                  >
                    {`${counts.working} active`}
                  </span>
                ) : (
                  <span
                    className="og-running-agents-popover__status og-running-agents-popover__status--waiting"
                    data-testid="running-agents-active"
                  >
                    {`${counts.waiting} waiting`}
                  </span>
                )}
              </div>
            </div>

            <div className="og-running-agents-popover__list">
              {!hasAttention && !hasRunning ? (
                <div className="og-running-agents-popover__empty">
                  <div className="og-running-agents-popover__empty-title">No agents running</div>
                  <div className="og-running-agents-popover__empty-hint">
                    All repositories and workspaces are idle. It is safe to shut down opengit.
                  </div>
                </div>
              ) : (
                <>
                  {hasAttention && (
                    <div className="og-running-agents-popover__section" data-testid="running-agents-attention-section">
                      <div className="og-running-agents-popover__section-header og-running-agents-popover__section-header--attention">
                        <span>Needs attention</span>
                        <span className="og-running-agents-popover__section-count">{attention.length}</span>
                      </div>
                      {attention.map((item) => renderAgentRow(item, true))}
                    </div>
                  )}
                  {hasRunning && (
                    <div className="og-running-agents-popover__section" data-testid="running-agents-running-section">
                      {hasAttention && (
                        <div className="og-running-agents-popover__section-header og-running-agents-popover__section-header--running">
                          <span>Running</span>
                          <span className="og-running-agents-popover__section-count">{running.length}</span>
                        </div>
                      )}
                      {running.map((item) => renderAgentRow(item, false))}
                    </div>
                  )}
                </>
              )}
            </div>

            {(hasRunning || hasAttention) && (
              <div className="og-running-agents-popover__footer">
                <span>
                  {counts.safeToQuit
                    ? 'Safe to quit — unmerged changes stay on disk.'
                    : 'Wait for active agents to finish before quitting.'}
                </span>
                <span>{`Across ${counts.repos} ${counts.repos === 1 ? 'repository' : 'repositories'}`}</span>
              </div>
            )}
          </div>,
          document.body,
        )}
    </span>
  )
}
