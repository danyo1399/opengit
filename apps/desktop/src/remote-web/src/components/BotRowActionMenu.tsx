/**
 * Unified labeled bot row action menu for Remote Web.
 * Invoked identically from the desktop per-row `⋯` button, right-click context
 * menu, and keyboard activation, preserving all permissions, confirmation
 * flows, sub-bot restrictions, and degraded-DB guards.
 */
import { useEffect, useRef } from 'react'
import {
  BotMessageSquare,
  CheckCheck,
  FolderInput,
  Kanban,
  MessagesSquare,
  PauseCircle,
  Pencil,
  Pin,
  PinOff,
  Play,
  RotateCcw,
  Trash2,
  Users,
  X,
} from 'lucide-react'
import type { RemoteWebBotSummary } from '@shared/remoteWeb'

export interface BotRowActionMenuProps {
  bot: RemoteWebBotSummary
  degraded: boolean
  onOpenChat: (botId: string) => void
  onOpenTeam: (botId: string) => void
  onOpenBoards?: (botId: string) => void
  onOpenMembers: (botId: string) => void
  onMarkRead: (botId: string) => void
  onTogglePin: (bot: RemoteWebBotSummary) => void
  onToggleDisabled?: (bot: RemoteWebBotSummary) => void
  onMoveToSection: (bot: RemoteWebBotSummary) => void
  onEdit: (bot: RemoteWebBotSummary) => void
  onNewConversation: (bot: RemoteWebBotSummary) => void
  onDelete: (bot: RemoteWebBotSummary) => void
  onClose: (options?: { restoreFocus?: boolean }) => void
}

export function BotRowActionMenu({
  bot,
  degraded,
  onOpenChat,
  onOpenTeam,
  onOpenBoards,
  onOpenMembers,
  onMarkRead,
  onTogglePin,
  onToggleDisabled,
  onMoveToSection,
  onEdit,
  onNewConversation,
  onDelete,
  onClose,
}: BotRowActionMenuProps) {
  const sheetRef = useRef<HTMLDivElement>(null)
  const isSubBot = bot.parentBotId !== null
  const teamMemberCount = !isSubBot ? (bot.team?.memberCount ?? 0) : 0
  const disableNewConversation =
    degraded || bot.busy || bot.compacting || Boolean(bot.cliManualControl)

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

  return (
    <div
      className="rw-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`Actions for ${bot.name}`}
      data-testid="bot-row-context-menu"
      onClick={() => onClose({ restoreFocus: true })}
    >
      <div
        ref={sheetRef}
        className="rw-sheet rw-sheet--sm"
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
            aria-label="Close bot actions"
            onClick={() => onClose({ restoreFocus: true })}
          >
            <X className="rw-icon" aria-hidden />
          </button>
        </div>

        <div
          className="rw-sheet__body rw-menu-list"
          role="menu"
          aria-label={`Actions for ${bot.name}`}
        >
          <button
            type="button"
            role="menuitem"
            className="rw-menu-item"
            data-testid="bot-context-open"
            onClick={() => {
              onClose({ restoreFocus: false })
              onOpenChat(bot.id)
            }}
          >
            <BotMessageSquare className="rw-icon" aria-hidden />
            <span className="rw-menu-item__label">Open chat</span>
          </button>

          {!isSubBot && (
            <button
              type="button"
              role="menuitem"
              className="rw-menu-item"
              data-testid="bot-context-team"
              onClick={() => {
                onClose({ restoreFocus: false })
                onOpenTeam(bot.id)
              }}
            >
              <MessagesSquare className="rw-icon" aria-hidden />
              <span className="rw-menu-item__label">
                Team{teamMemberCount > 0 ? ` (${teamMemberCount})` : ''}
              </span>
            </button>
          )}

          {!isSubBot && (
            <button
              type="button"
              role="menuitem"
              className="rw-menu-item"
              data-testid="bot-context-boards"
              onClick={() => {
                onClose({ restoreFocus: false })
                onOpenBoards?.(bot.id)
              }}
            >
              <Kanban className="rw-icon" aria-hidden />
              <span className="rw-menu-item__label">Boards</span>
            </button>
          )}

          {!isSubBot && (
            <button
              type="button"
              role="menuitem"
              className="rw-menu-item"
              data-testid="bot-context-members"
              onClick={() => {
                onClose({ restoreFocus: false })
                onOpenMembers(bot.id)
              }}
            >
              <Users className="rw-icon" aria-hidden />
              <span className="rw-menu-item__label">
                Members{teamMemberCount > 0 ? ` (${teamMemberCount})` : ''}
              </span>
            </button>
          )}

          {bot.unread > 0 && (
            <button
              type="button"
              role="menuitem"
              className="rw-menu-item"
              disabled={degraded}
              data-testid="bot-context-mark-read"
              onClick={() => {
                onClose({ restoreFocus: true })
                onMarkRead(bot.id)
              }}
            >
              <CheckCheck className="rw-icon" aria-hidden />
              <span className="rw-menu-item__label">Mark as read</span>
            </button>
          )}

          {!isSubBot && (
            <button
              type="button"
              role="menuitem"
              className="rw-menu-item"
              disabled={degraded}
              data-testid="bot-context-pin"
              onClick={() => {
                onClose({ restoreFocus: true })
                onTogglePin(bot)
              }}
            >
              {bot.pinned ? <PinOff className="rw-icon" aria-hidden /> : <Pin className="rw-icon" aria-hidden />}
              <span className="rw-menu-item__label">
                {bot.pinned ? 'Unpin from top' : 'Pin to top'}
              </span>
            </button>
          )}

          {!isSubBot && (
            <button
              type="button"
              role="menuitem"
              className="rw-menu-item"
              disabled={degraded}
              data-testid="bot-context-move-section"
              onClick={() => {
                onClose({ restoreFocus: false })
                onMoveToSection(bot)
              }}
            >
              <FolderInput className="rw-icon" aria-hidden />
              <span className="rw-menu-item__label">Move to section…</span>
            </button>
          )}

          {onToggleDisabled && (
            <button
              type="button"
              role="menuitem"
              className="rw-menu-item"
              disabled={degraded}
              data-testid="bot-context-disabled"
              onClick={() => {
                onClose({ restoreFocus: true })
                onToggleDisabled(bot)
              }}
            >
              {bot.disabled ? <Play className="rw-icon" aria-hidden /> : <PauseCircle className="rw-icon" aria-hidden />}
              <span className="rw-menu-item__label">
                {bot.disabled ? 'Enable bot' : 'Disable bot'}
              </span>
            </button>
          )}

          <button
            type="button"
            role="menuitem"
            className="rw-menu-item"
            disabled={degraded}
            data-testid="bot-context-edit"
            onClick={() => {
              onClose({ restoreFocus: false })
              onEdit(bot)
            }}
          >
            <Pencil className="rw-icon" aria-hidden />
            <span className="rw-menu-item__label">{isSubBot ? 'Edit team member…' : 'Edit bot…'}</span>
          </button>

          <hr className="rw-menu-sep" />

          <button
            type="button"
            role="menuitem"
            className="rw-menu-item rw-menu-item--danger"
            disabled={disableNewConversation}
            data-testid="bot-context-new-conversation"
            onClick={() => {
              onClose({ restoreFocus: false })
              onNewConversation(bot)
            }}
          >
            <RotateCcw className="rw-icon" aria-hidden />
            <span className="rw-menu-item__label">New conversation…</span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="rw-menu-item rw-menu-item--danger"
            disabled={degraded}
            data-testid="bot-context-delete"
            onClick={() => {
              onClose({ restoreFocus: false })
              onDelete(bot)
            }}
          >
            <Trash2 className="rw-icon" aria-hidden />
            <span className="rw-menu-item__label">{isSubBot ? 'Delete team member…' : 'Delete bot…'}</span>
          </button>
        </div>
      </div>
    </div>
  )
}
