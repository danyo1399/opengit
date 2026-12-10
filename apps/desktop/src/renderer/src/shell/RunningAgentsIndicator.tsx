import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Bot, Check } from 'lucide-react'
import {
  runningAgentBadgeText,
  runningAgentCounts,
  runningAgentsSummaryLabel,
} from '@shared/runningAgents'
import { navigateToRunningAgent, useRunningAgents } from '@renderer/state/runningAgentsStore'
import { AgentIcon } from '@renderer/ui/AgentIcon'
import { cx } from '@renderer/util/cx'
import '../styles/running-agents.css'

interface PopoverPosition {
  top: number
  right: number
}

/**
 * Top-right global running-agents counter and popover across all repositories,
 * worktrees, and workspaces, so users can tell when it is safe to shut down.
 */
export function RunningAgentsIndicator() {
  const items = useRunningAgents()
  const counts = runningAgentCounts(items)
  const summaryLabel = runningAgentsSummaryLabel(items)

  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<PopoverPosition>({ top: 42, right: 8 })
  const btnRef = useRef<HTMLButtonElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)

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

  const hasRunning = counts.total > 0
  const onlyWaiting = hasRunning && counts.working === 0 && counts.waiting > 0
  const statusParts: string[] = []
  if (counts.working > 0) statusParts.push(`${counts.working} active`)
  if (counts.waiting > 0) statusParts.push(`${counts.waiting} waiting`)

  return (
    <span className="og-running-agents">
      <button
        ref={btnRef}
        type="button"
        className={cx(
          'og-running-agents__btn',
          hasRunning && (onlyWaiting ? 'og-running-agents__btn--waiting' : 'og-running-agents__btn--active'),
          open && 'og-running-agents__btn--open',
        )}
        aria-label={summaryLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-tip={summaryLabel}
        data-testid="running-agents-indicator"
        data-count={String(counts.total)}
        data-running={hasRunning ? 'true' : 'false'}
        onClick={() => setOpen((was) => !was)}
      >
        {hasRunning && <span className="og-running-agents__dot" aria-hidden />}
        <Bot className="og-running-agents__icon" aria-hidden />
        <span className="og-running-agents__count" data-testid="running-agents-count">
          {runningAgentBadgeText(counts.total)}
        </span>
      </button>

      {open &&
        createPortal(
          <div
            ref={popoverRef}
            className="og-running-agents-popover"
            role="dialog"
            aria-label="Running agents"
            data-testid="running-agents-popover"
            style={{ top: pos.top, right: pos.right }}
          >
            <div className="og-running-agents-popover__header">
              <div className="og-running-agents-popover__heading">
                <span className="og-running-agents-popover__title">Running agents</span>
                {hasRunning && <span className="og-running-agents-popover__count">{counts.total}</span>}
              </div>
              {hasRunning ? (
                <span
                  className={cx(
                    'og-running-agents-popover__status',
                    onlyWaiting ? 'og-running-agents-popover__status--waiting' : 'og-running-agents-popover__status--active',
                  )}
                  data-testid="running-agents-active"
                >
                  {statusParts.join(' · ')}
                </span>
              ) : (
                <span
                  className="og-running-agents-popover__status og-running-agents-popover__status--safe"
                  data-testid="running-agents-safe"
                >
                  <Check aria-hidden />
                  Safe to quit
                </span>
              )}
            </div>

            <div className="og-running-agents-popover__list">
              {!hasRunning ? (
                <div className="og-running-agents-popover__empty">
                  <div className="og-running-agents-popover__empty-title">No agents running</div>
                  <div className="og-running-agents-popover__empty-hint">
                    All repositories and workspaces are idle. It is safe to shut down opengit.
                  </div>
                </div>
              ) : (
                items.map((item) => {
                  const stateLabel = item.state === 'waiting' ? 'Waiting' : item.state === 'working' ? 'Working' : 'Running'
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className="og-running-agent"
                      data-testid="running-agent-item"
                      data-kind={item.source.kind}
                      data-state={item.state}
                      data-agent-id={item.id}
                      onClick={() => {
                        setOpen(false)
                        void navigateToRunningAgent(item)
                      }}
                    >
                      <span className="og-running-agent__glyph">
                        <span className={cx('og-running-agent__dot', `og-running-agent__dot--${item.state}`)} aria-hidden />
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
                          <span className={cx('og-running-agent__state', `og-running-agent__state--${item.state}`)}>
                            {stateLabel}
                          </span>
                        </span>
                        <span className="og-running-agent__context" data-tip={item.cwd}>
                          {item.workspaceName && <span className="og-running-agent__workspace">{item.workspaceName}</span>}
                          <span className="og-running-agent__repo">{item.context}</span>
                        </span>
                        {item.detail && <span className="og-running-agent__detail">{item.detail}</span>}
                      </span>
                    </button>
                  )
                })
              )}
            </div>

            {hasRunning && (
              <div className="og-running-agents-popover__footer">
                <span>Wait for active agents to finish before quitting.</span>
                <span>{`Across ${counts.repos} ${counts.repos === 1 ? 'repository' : 'repositories'}`}</span>
              </div>
            )}
          </div>,
          document.body,
        )}
    </span>
  )
}
