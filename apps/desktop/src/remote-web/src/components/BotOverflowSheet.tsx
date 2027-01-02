/**
 * Grouped Bot Overflow Sheet for the Remote Web open-bot view.
 * Organizes controls into three scannable groups:
 *   1. Views — compact 2-column tile grid with counts, active highlight, and live Team/Tasks status
 *   2. Chat & Bot — trace toggle, Mark as read, Pin/Unpin, Move to section, Compact, Edit, divider, New conversation, Delete
 *   3. Device & App — DisplayZoomControl, Notifications on this device (On/Off), Theme toggle, conditional Install app, divider, Sign out
 *
 * Strictly CSP-safe (`style-src 'self'`, zero inline style attributes) with
 * Escape/backdrop dismissal and trigger focus restoration.
 */
import { useEffect, useId, useRef } from 'react'
import {
  Bell,
  BellRing,
  BookOpen,
  CalendarClock,
  CheckCheck,
  Download,
  Eye,
  EyeOff,
  FolderInput,
  Kanban,
  ListTodo,
  LogOut,
  MessagesSquare,
  Minimize2,
  Moon,
  Paperclip,
  PauseCircle,
  Pencil,
  Pin,
  PinOff,
  Play,
  RotateCcw,
  Sun,
  Trash2,
  Users,
  Workflow,
  X,
} from 'lucide-react'
import type { RemoteWebBotSummary } from '@shared/remoteWeb'
import type { ThemeId } from '@shared/types'
import { cx } from '@renderer/util/cx'
import type { RemoteBotSubView } from '../chatHeader'
import { DisplayZoomControl } from './DisplayZoomControl'

export interface BotOverflowSheetProps {
  bot: RemoteWebBotSummary
  isSubBot: boolean
  isCliBot: boolean
  degraded: boolean
  activeSubView: RemoteBotSubView
  teamMemberCount: number
  teamActiveMemberCount: number
  hasTeamActivity: boolean
  activeTasksCount: number
  storedAttachmentCount: number
  storedKnowledgeCount: number
  storedRoutinesCount: number
  storedWorkflowsCount: number
  pinnedCount: number
  showThinkingAndTools: boolean
  hiddenCount: number
  canCompact: boolean
  canStartNewConversation: boolean
  pushDeviceActive: boolean
  effectiveTheme: ThemeId
  canInstall: boolean
  onSelectSubView: (view: RemoteBotSubView) => void
  onOpenPinnedMessages: () => void
  onToggleTraces: () => void
  onMarkRead: () => void
  onTogglePin: () => void
  onToggleDisabled?: () => void
  onMoveToSection: () => void
  onCompact: () => void
  onEdit: () => void
  onNewConversation: () => void
  onDelete: () => void
  onOpenPush: () => void
  onToggleTheme: () => void
  onInstall: () => void
  onLogout: () => void
  onClose: (options?: { restoreFocus?: boolean }) => void
}

export function BotOverflowSheet({
  bot,
  isSubBot,
  isCliBot,
  degraded,
  activeSubView,
  teamMemberCount,
  teamActiveMemberCount,
  hasTeamActivity,
  activeTasksCount,
  storedAttachmentCount,
  storedKnowledgeCount,
  storedRoutinesCount,
  storedWorkflowsCount,
  pinnedCount,
  showThinkingAndTools,
  hiddenCount,
  canCompact,
  canStartNewConversation,
  pushDeviceActive,
  effectiveTheme,
  canInstall,
  onSelectSubView,
  onOpenPinnedMessages,
  onToggleTraces,
  onMarkRead,
  onTogglePin,
  onToggleDisabled,
  onMoveToSection,
  onCompact,
  onEdit,
  onNewConversation,
  onDelete,
  onOpenPush,
  onToggleTheme,
  onInstall,
  onLogout,
  onClose,
}: BotOverflowSheetProps) {
  const sheetRef = useRef<HTMLDivElement>(null)
  const viewsHeadingId = useId()
  const chatHeadingId = useId()
  const deviceHeadingId = useId()

  useEffect(() => {
    sheetRef.current?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      onClose({ restoreFocus: true })
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  const isRootBot = !isSubBot
  const teamLive = isRootBot && (hasTeamActivity || teamActiveMemberCount > 0)

  return (
    <div
      className="rw-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Bot menu"
      data-testid="bot-overflow-sheet"
      onClick={() => onClose({ restoreFocus: true })}
    >
      <div
        ref={sheetRef}
        className="rw-sheet rw-sheet--menu rw-sheet--bot-overflow"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="rw-sheet__head">
          <h2 className="rw-sheet__title-ellipsis" title={bot.name}>
            {bot.name}
          </h2>
          <button
            type="button"
            className="rw-icon-btn"
            aria-label="Close menu"
            data-testid="bot-menu-close"
            onClick={() => onClose({ restoreFocus: true })}
          >
            <X className="rw-icon" aria-hidden />
          </button>
        </div>

        <div className="rw-menu-list rw-overflow-body">
          {/* Group 1: Views */}
          <section
            className="rw-overflow-group"
            aria-labelledby={viewsHeadingId}
            data-testid="bot-overflow-group-views"
          >
            <h3 id={viewsHeadingId} className="rw-menu-section-label">
              Views
            </h3>
            <div className="rw-overflow-views-grid" data-testid="bot-overflow-views-grid">
              {isRootBot && (
                <button
                  type="button"
                  className={cx(
                    'rw-overflow-tile',
                    activeSubView === 'team' && 'rw-overflow-tile--active',
                  )}
                  aria-current={activeSubView === 'team' ? 'page' : undefined}
                  aria-label={
                    teamMemberCount > 0
                      ? `Team (${teamMemberCount}${teamLive ? ', live activity' : ''})`
                      : teamLive
                        ? 'Team (live activity)'
                        : 'Team'
                  }
                  data-testid="bot-menu-team"
                  data-active={activeSubView === 'team' ? 'true' : 'false'}
                  data-count={String(teamMemberCount)}
                  data-team-live={teamLive ? 'true' : 'false'}
                  onClick={() => {
                    onClose({ restoreFocus: false })
                    onSelectSubView(activeSubView === 'team' ? 'chat' : 'team')
                  }}
                >
                  <span className="rw-overflow-tile__top">
                    <MessagesSquare className="rw-icon" aria-hidden />
                    <span className="rw-overflow-tile__badges">
                      {teamLive && (
                        <span
                          className="rw-overflow-tile__dot rw-overflow-tile__dot--blue"
                          data-testid="bot-menu-team-activity-dot"
                          aria-hidden
                        />
                      )}
                      {teamMemberCount > 0 && (
                        <span
                          className={cx(
                            'rw-overflow-tile__count',
                            teamLive && 'rw-overflow-tile__count--blue',
                          )}
                        >
                          {teamMemberCount}
                        </span>
                      )}
                    </span>
                  </span>
                  <span className="rw-overflow-tile__label">Team</span>
                </button>
              )}

              {isRootBot && (
                <button
                  type="button"
                  className={cx(
                    'rw-overflow-tile',
                    activeSubView === 'boards' && 'rw-overflow-tile--active',
                  )}
                  aria-current={activeSubView === 'boards' ? 'page' : undefined}
                  aria-label="Boards"
                  data-testid="bot-menu-boards"
                  data-active={activeSubView === 'boards' ? 'true' : 'false'}
                  onClick={() => {
                    onClose({ restoreFocus: false })
                    onSelectSubView(activeSubView === 'boards' ? 'chat' : 'boards')
                  }}
                >
                  <span className="rw-overflow-tile__top">
                    <Kanban className="rw-icon" aria-hidden />
                  </span>
                  <span className="rw-overflow-tile__label">Boards</span>
                </button>
              )}

              {isRootBot && (
                <button
                  type="button"
                  className={cx(
                    'rw-overflow-tile',
                    activeSubView === 'members' && 'rw-overflow-tile--active',
                  )}
                  aria-current={activeSubView === 'members' ? 'page' : undefined}
                  aria-label={teamMemberCount > 0 ? `Members (${teamMemberCount})` : 'Members'}
                  data-testid="bot-menu-members"
                  data-active={activeSubView === 'members' ? 'true' : 'false'}
                  data-count={String(teamMemberCount)}
                  onClick={() => {
                    onClose({ restoreFocus: false })
                    onSelectSubView(activeSubView === 'members' ? 'chat' : 'members')
                  }}
                >
                  <span className="rw-overflow-tile__top">
                    <Users className="rw-icon" aria-hidden />
                    <span className="rw-overflow-tile__badges">
                      {teamMemberCount > 0 && (
                        <span className="rw-overflow-tile__count">{teamMemberCount}</span>
                      )}
                    </span>
                  </span>
                  <span className="rw-overflow-tile__label">Members</span>
                </button>
              )}

              <button
                type="button"
                className={cx(
                  'rw-overflow-tile',
                  activeSubView === 'tasks' && 'rw-overflow-tile--active',
                )}
                aria-current={activeSubView === 'tasks' ? 'page' : undefined}
                aria-label={activeTasksCount > 0 ? `Tasks (${activeTasksCount} active)` : 'Tasks'}
                data-testid="bot-menu-tasks"
                data-active={activeSubView === 'tasks' ? 'true' : 'false'}
                data-count={String(activeTasksCount)}
                onClick={() => {
                  onClose({ restoreFocus: false })
                  onSelectSubView(activeSubView === 'tasks' ? 'chat' : 'tasks')
                }}
              >
                <span className="rw-overflow-tile__top">
                  <ListTodo className="rw-icon" aria-hidden />
                  <span className="rw-overflow-tile__badges">
                    {activeTasksCount > 0 && (
                      <span
                        className="rw-overflow-tile__pill rw-overflow-tile__pill--amber"
                        data-testid="bot-menu-tasks-active-pill"
                      >
                        {activeTasksCount} active
                      </span>
                    )}
                  </span>
                </span>
                <span className="rw-overflow-tile__label">Tasks</span>
              </button>

              <button
                type="button"
                className={cx(
                  'rw-overflow-tile',
                  activeSubView === 'attachments' && 'rw-overflow-tile--active',
                )}
                aria-current={activeSubView === 'attachments' ? 'page' : undefined}
                aria-label={
                  storedAttachmentCount > 0 ? `Attachments (${storedAttachmentCount})` : 'Attachments'
                }
                data-testid="bot-menu-attachments"
                data-active={activeSubView === 'attachments' ? 'true' : 'false'}
                data-count={String(storedAttachmentCount)}
                onClick={() => {
                  onClose({ restoreFocus: false })
                  onSelectSubView(activeSubView === 'attachments' ? 'chat' : 'attachments')
                }}
              >
                <span className="rw-overflow-tile__top">
                  <Paperclip className="rw-icon" aria-hidden />
                  <span className="rw-overflow-tile__badges">
                    {storedAttachmentCount > 0 && (
                      <span className="rw-overflow-tile__count">{storedAttachmentCount}</span>
                    )}
                  </span>
                </span>
                <span className="rw-overflow-tile__label">Attachments</span>
              </button>

              <button
                type="button"
                className={cx(
                  'rw-overflow-tile',
                  activeSubView === 'knowledge' && 'rw-overflow-tile--active',
                )}
                aria-current={activeSubView === 'knowledge' ? 'page' : undefined}
                aria-label={
                  storedKnowledgeCount > 0 ? `Knowledge (${storedKnowledgeCount})` : 'Knowledge'
                }
                data-testid="bot-menu-knowledge"
                data-active={activeSubView === 'knowledge' ? 'true' : 'false'}
                data-count={String(storedKnowledgeCount)}
                onClick={() => {
                  onClose({ restoreFocus: false })
                  onSelectSubView(activeSubView === 'knowledge' ? 'chat' : 'knowledge')
                }}
              >
                <span className="rw-overflow-tile__top">
                  <BookOpen className="rw-icon" aria-hidden />
                  <span className="rw-overflow-tile__badges">
                    {storedKnowledgeCount > 0 && (
                      <span className="rw-overflow-tile__count">{storedKnowledgeCount}</span>
                    )}
                  </span>
                </span>
                <span className="rw-overflow-tile__label">Knowledge</span>
              </button>

              <button
                type="button"
                className={cx(
                  'rw-overflow-tile',
                  activeSubView === 'routines' && 'rw-overflow-tile--active',
                )}
                aria-current={activeSubView === 'routines' ? 'page' : undefined}
                aria-label={
                  storedRoutinesCount > 0 ? `Routines (${storedRoutinesCount})` : 'Routines'
                }
                data-testid="bot-menu-routines"
                data-active={activeSubView === 'routines' ? 'true' : 'false'}
                data-count={String(storedRoutinesCount)}
                onClick={() => {
                  onClose({ restoreFocus: false })
                  onSelectSubView(activeSubView === 'routines' ? 'chat' : 'routines')
                }}
              >
                <span className="rw-overflow-tile__top">
                  <CalendarClock className="rw-icon" aria-hidden />
                  <span className="rw-overflow-tile__badges">
                    {storedRoutinesCount > 0 && (
                      <span className="rw-overflow-tile__count">{storedRoutinesCount}</span>
                    )}
                  </span>
                </span>
                <span className="rw-overflow-tile__label">Routines</span>
              </button>

              <button
                type="button"
                className={cx(
                  'rw-overflow-tile',
                  activeSubView === 'workflows' && 'rw-overflow-tile--active',
                )}
                aria-current={activeSubView === 'workflows' ? 'page' : undefined}
                aria-label={
                  storedWorkflowsCount > 0 ? `Workflows (${storedWorkflowsCount})` : 'Workflows'
                }
                data-testid="bot-menu-workflows"
                data-active={activeSubView === 'workflows' ? 'true' : 'false'}
                data-count={String(storedWorkflowsCount)}
                onClick={() => {
                  onClose({ restoreFocus: false })
                  onSelectSubView(activeSubView === 'workflows' ? 'chat' : 'workflows')
                }}
              >
                <span className="rw-overflow-tile__top">
                  <Workflow className="rw-icon" aria-hidden />
                  <span className="rw-overflow-tile__badges">
                    {storedWorkflowsCount > 0 && (
                      <span className="rw-overflow-tile__count">{storedWorkflowsCount}</span>
                    )}
                  </span>
                </span>
                <span className="rw-overflow-tile__label">Workflows</span>
              </button>

              <button
                type="button"
                className="rw-overflow-tile"
                aria-label={`Pinned messages (${pinnedCount})`}
                data-testid="bot-menu-pins"
                data-count={String(pinnedCount)}
                onClick={() => {
                  onClose({ restoreFocus: false })
                  onOpenPinnedMessages()
                }}
              >
                <span className="rw-overflow-tile__top">
                  <Pin className="rw-icon" aria-hidden />
                  <span className="rw-overflow-tile__badges">
                    <span className="rw-overflow-tile__count">{pinnedCount}</span>
                  </span>
                </span>
                <span className="rw-overflow-tile__label">Pinned messages</span>
              </button>
            </div>
          </section>

          <hr className="rw-menu-sep" />

          {/* Group 2: Chat & Bot */}
          <section
            className="rw-overflow-group"
            aria-labelledby={chatHeadingId}
            data-testid="bot-overflow-group-chat"
          >
            <h3 id={chatHeadingId} className="rw-menu-section-label">
              Chat &amp; Bot
            </h3>

            <button
              type="button"
              className="rw-menu-item"
              data-testid="bot-toggle-traces"
              onClick={() => {
                onClose({ restoreFocus: true })
                onToggleTraces()
              }}
            >
              {showThinkingAndTools ? (
                <Eye className="rw-icon" aria-hidden />
              ) : (
                <EyeOff className="rw-icon" aria-hidden />
              )}
              <span className="rw-menu-item__label">
                {showThinkingAndTools
                  ? 'Hide thinking & tool calls'
                  : hiddenCount > 0
                    ? `Show thinking & tool calls (${hiddenCount})`
                    : 'Show thinking & tool calls'}
              </span>
            </button>

            {bot.unread > 0 && (
              <button
                type="button"
                className="rw-menu-item"
                disabled={degraded}
                data-testid="bot-menu-mark-read"
                onClick={() => {
                  onClose({ restoreFocus: true })
                  onMarkRead()
                }}
              >
                <CheckCheck className="rw-icon" aria-hidden />
                <span className="rw-menu-item__label">Mark as read</span>
              </button>
            )}

            {isRootBot && (
              <button
                type="button"
                className="rw-menu-item"
                disabled={degraded}
                data-testid="bot-menu-pin"
                onClick={() => {
                  onClose({ restoreFocus: true })
                  onTogglePin()
                }}
              >
                {bot.pinned ? (
                  <PinOff className="rw-icon" aria-hidden />
                ) : (
                  <Pin className="rw-icon" aria-hidden />
                )}
                <span className="rw-menu-item__label">
                  {bot.pinned ? 'Unpin from top' : 'Pin to top'}
                </span>
              </button>
            )}

            {isRootBot && (
              <button
                type="button"
                className="rw-menu-item"
                disabled={degraded}
                data-testid="bot-menu-move-section"
                onClick={() => {
                  onClose({ restoreFocus: false })
                  onMoveToSection()
                }}
              >
                <FolderInput className="rw-icon" aria-hidden />
                <span className="rw-menu-item__label">Move to section…</span>
              </button>
            )}

            {onToggleDisabled && (
              <button
                type="button"
                className="rw-menu-item"
                disabled={degraded}
                data-testid="bot-menu-disabled"
                onClick={() => {
                  onClose({ restoreFocus: true })
                  onToggleDisabled()
                }}
              >
                {bot.disabled ? (
                  <Play className="rw-icon" aria-hidden />
                ) : (
                  <PauseCircle className="rw-icon" aria-hidden />
                )}
                <span className="rw-menu-item__label">
                  {bot.disabled ? 'Enable bot' : 'Disable bot'}
                </span>
              </button>
            )}

            <button
              type="button"
              className="rw-menu-item"
              disabled={!canCompact || Boolean(bot.disabled) || degraded}
              data-testid="bot-menu-compact"
              onClick={() => {
                onClose({ restoreFocus: false })
                onCompact()
              }}
            >
              <Minimize2 className="rw-icon" aria-hidden />
              <span className="rw-menu-item__label">
                {isCliBot ? 'Compact conversation' : 'Compact conversation…'}
              </span>
            </button>

            <button
              type="button"
              className="rw-menu-item"
              disabled={degraded}
              data-testid="bot-edit"
              onClick={() => {
                onClose({ restoreFocus: false })
                onEdit()
              }}
            >
              <Pencil className="rw-icon" aria-hidden />
              <span className="rw-menu-item__label">
                {isSubBot ? 'Edit team member…' : 'Edit bot…'}
              </span>
            </button>

            <hr className="rw-menu-sep" />

            <button
              type="button"
              className="rw-menu-item rw-menu-item--danger"
              disabled={!canStartNewConversation || degraded}
              data-testid="bot-menu-new-conversation"
              onClick={() => {
                onClose({ restoreFocus: false })
                onNewConversation()
              }}
            >
              <RotateCcw className="rw-icon" aria-hidden />
              <span className="rw-menu-item__label">New conversation…</span>
            </button>

            <button
              type="button"
              className="rw-menu-item rw-menu-item--danger"
              disabled={degraded}
              data-testid="bot-delete"
              onClick={() => {
                onClose({ restoreFocus: false })
                onDelete()
              }}
            >
              <Trash2 className="rw-icon" aria-hidden />
              <span className="rw-menu-item__label">
                {isSubBot ? 'Delete team member…' : 'Delete bot…'}
              </span>
            </button>
          </section>

          <hr className="rw-menu-sep" />

          {/* Group 3: Device & App */}
          <section
            className="rw-overflow-group"
            aria-labelledby={deviceHeadingId}
            data-testid="bot-overflow-group-device"
          >
            <h3 id={deviceHeadingId} className="rw-menu-section-label">
              Device &amp; App
            </h3>

            <DisplayZoomControl variant="menu" />

            <button
              type="button"
              className="rw-menu-item"
              aria-label={
                pushDeviceActive
                  ? 'Notifications on this device: On'
                  : 'Notifications on this device: Off'
              }
              data-testid="bot-menu-push"
              data-push-enabled={pushDeviceActive ? 'true' : 'false'}
              onClick={() => {
                onClose({ restoreFocus: false })
                onOpenPush()
              }}
            >
              {pushDeviceActive ? (
                <BellRing className="rw-icon" aria-hidden />
              ) : (
                <Bell className="rw-icon" aria-hidden />
              )}
              <span className="rw-menu-item__label">Notifications on this device</span>
              <span
                className={cx('rw-menu-item__state', pushDeviceActive && 'rw-menu-item__state--active')}
                data-testid="bot-menu-push-status"
              >
                {pushDeviceActive ? 'On' : 'Off'}
              </span>
            </button>

            <button
              type="button"
              className="rw-menu-item"
              aria-label={
                effectiveTheme === 'dark'
                  ? 'Theme: Dark. Switch to light theme'
                  : 'Theme: Light. Switch to dark theme'
              }
              data-testid="bot-menu-theme"
              onClick={() => {
                onToggleTheme()
                onClose({ restoreFocus: true })
              }}
            >
              {effectiveTheme === 'dark' ? (
                <Sun className="rw-icon" aria-hidden />
              ) : (
                <Moon className="rw-icon" aria-hidden />
              )}
              <span className="rw-menu-item__label">Theme</span>
              <span className="rw-menu-item__state" data-testid="bot-menu-theme-state">
                {effectiveTheme === 'dark' ? 'Dark' : 'Light'}
              </span>
            </button>

            {canInstall && (
              <button
                type="button"
                className="rw-menu-item"
                data-testid="bot-menu-install"
                onClick={() => {
                  onClose({ restoreFocus: true })
                  onInstall()
                }}
              >
                <Download className="rw-icon" aria-hidden />
                <span className="rw-menu-item__label">Install app</span>
              </button>
            )}

            <hr className="rw-menu-sep" />

            <button
              type="button"
              className="rw-menu-item"
              data-testid="bot-menu-logout"
              onClick={() => {
                onClose({ restoreFocus: false })
                onLogout()
              }}
            >
              <LogOut className="rw-icon" aria-hidden />
              <span className="rw-menu-item__label">Sign out</span>
            </button>
          </section>
        </div>
      </div>
    </div>
  )
}
