/**
 * Remote Web Notifications screen (`/notifications` and `/notifications/:notificationId`).
 * Strict CSP compliance: zero inline styles.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  ArrowLeft,
  Bell,
  Bot,
  BotMessageSquare,
  Check,
  CheckCheck,
  Clock,
  Database,
  ExternalLink,
  Monitor,
  Terminal,
  Trash2,
  X,
} from 'lucide-react'
import type { NotificationCategory, NotificationKind } from '@shared/notifications'
import type { RemoteWebAppNotification } from '@shared/remoteWeb'
import { cx } from '@renderer/util/cx'
import { fullDateTime, relativeTime } from '@renderer/util/format'
import { useRemoteBots } from '../store'

type FilterMode = 'all' | 'unread'

function kindIcon(item: RemoteWebAppNotification) {
  if (item.source.kind === 'database') return Database
  if (item.source.kind === 'agent-chat') return Bot
  if (item.kind === 'team-card-reminder' || item.source.kind === 'team-card') return Clock
  if (item.kind === 'bot-notification') return Bell
  if (item.source.kind === 'bot') return BotMessageSquare
  return Terminal
}

function kindLabel(kind: NotificationKind): string {
  switch (kind) {
    case 'bot-notification':
      return 'Bot notification'
    case 'bot-message':
      return 'Bot reply'
    case 'team-card-reminder':
      return 'Card reminder'
    case 'agent-complete':
      return 'CLI agent'
    case 'agent-chat-complete':
      return 'Agent chat'
    case 'database':
      return 'Database'
  }
}

function categoryLabel(category: NotificationCategory | undefined): string | null {
  switch (category) {
    case 'user-initiated':
      return 'User-initiated'
    case 'bot-notification':
      return 'Explicit notification'
    case 'team-card-reminder':
      return 'Card reminder'
    case 'system-warning-error':
      return 'Warning / error'
    case 'routine-success':
      return 'Routine'
    case 'automated-completion':
      return 'Automated'
    default:
      return null
  }
}

function isDesktopOnlySource(source: RemoteWebAppNotification['source']): boolean {
  return source.kind === 'agent-terminal' || source.kind === 'agent-chat' || source.kind === 'database'
}

function sourceSummary(item: RemoteWebAppNotification, botNamesById: ReadonlyMap<string, string>): string {
  switch (item.source.kind) {
    case 'bot': {
      const name = botNamesById.get(item.source.botId)
      return name ? `Bot · ${name}` : `Bot · ${item.source.botId}`
    }
    case 'team-card': {
      const name = botNamesById.get(item.source.teamId)
      return name ? `Team board · ${name}` : `Team board · ${item.source.teamId}`
    }
    case 'agent-terminal':
      return `CLI agent · ${item.source.agentName} (Desktop only)`
    case 'agent-chat':
      return 'Agent chat (Desktop only)'
    case 'database':
      return `Database · ${item.source.database} (Desktop only)`
  }
}

export function NotificationsView({ onBack }: { onBack: () => void }) {
  const notifications = useRemoteBots((s) => s.notifications)
  const notificationsLoaded = useRemoteBots((s) => s.notificationsLoaded)
  const notificationsLoading = useRemoteBots((s) => s.notificationsLoading)
  const selectedId = useRemoteBots((s) => s.selectedNotificationId)
  const missingNotificationId = useRemoteBots((s) => s.missingNotificationId)
  const bots = useRemoteBots((s) => s.bots)
  const loadNotifications = useRemoteBots((s) => s.loadNotifications)
  const selectNotification = useRemoteBots((s) => s.selectNotification)
  const dismissMissingNotification = useRemoteBots((s) => s.dismissMissingNotification)
  const markNotificationRead = useRemoteBots((s) => s.markNotificationRead)
  const markAllNotificationsRead = useRemoteBots((s) => s.markAllNotificationsRead)
  const removeNotification = useRemoteBots((s) => s.removeNotification)
  const clearNotifications = useRemoteBots((s) => s.clearNotifications)
  const openBot = useRemoteBots((s) => s.openBot)

  const [filter, setFilter] = useState<FilterMode>('all')
  const [now, setNow] = useState(() => Date.now())
  const [sourceUnavailable, setSourceUnavailable] = useState<string | null>(null)
  const [openingSource, setOpeningSource] = useState(false)
  const listRef = useRef<HTMLDivElement>(null)

  const botNamesById = useMemo(() => new Map(bots.map((b) => [b.id, b.name])), [bots])

  useEffect(() => {
    if (!notificationsLoaded && !notificationsLoading) {
      void loadNotifications()
    }
  }, [notificationsLoaded, notificationsLoading, loadNotifications])

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [])

  useEffect(() => {
    setSourceUnavailable(null)
  }, [selectedId])

  useEffect(() => {
    if (!selectedId) return
    const target = notifications.find((item) => item.id === selectedId)
    if (target && target.read && filter === 'unread') {
      setFilter('all')
    }
  }, [selectedId, notifications, filter])

  useEffect(() => {
    if (!selectedId || !listRef.current) return
    const escaped =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(selectedId)
        : selectedId.replace(/"/g, '\\"')
    const row = listRef.current.querySelector<HTMLElement>(`[data-notification-id="${escaped}"]`)
    if (row && typeof row.scrollIntoView === 'function') {
      row.scrollIntoView({ block: 'nearest' })
    }
  }, [selectedId, notifications.length, filter])

  const unreadCount = useMemo(
    () => notifications.reduce((count, item) => (item.read ? count : count + 1), 0),
    [notifications],
  )
  const visible = useMemo(
    () => (filter === 'all' ? notifications : notifications.filter((item) => !item.read)),
    [notifications, filter],
  )
  const selected = useMemo(
    () => (selectedId ? (notifications.find((item) => item.id === selectedId) ?? null) : null),
    [notifications, selectedId],
  )

  const handleOpenSource = async () => {
    if (!selected || openingSource) return
    setSourceUnavailable(null)
    const source = selected.source
    if (isDesktopOnlySource(source)) {
      setSourceUnavailable('This notification source can only be opened in OpenGit Desktop.')
      return
    }
    setOpeningSource(true)
    try {
      if (source.kind === 'bot') {
        const exists = bots.some((b) => b.id === source.botId)
        if (!exists) {
          setSourceUnavailable('This bot is no longer available.')
          return
        }
        await openBot(source.botId, {
          subView: 'chat',
          ...(source.messageId ? { messageId: source.messageId } : {}),
          ...(source.notificationId
            ? { notificationId: source.notificationId }
            : selected.kind === 'bot-notification'
              ? { notificationId: selected.id }
              : {}),
        })
        return
      }
      if (source.kind === 'team-card') {
        const exists = bots.some((b) => b.id === source.teamId)
        if (!exists) {
          setSourceUnavailable('This team is no longer available.')
          return
        }
        await openBot(source.teamId, {
          subView: 'boards',
          boardId: source.boardId,
          cardId: source.cardId,
        })
      }
    } finally {
      setOpeningSource(false)
    }
  }

  return (
    <section className="rw-notifs" data-testid="notifications-screen" aria-label="Notifications">
      <header className="rw-notifs__header">
        <div className="rw-notifs__header-left">
          <button
            type="button"
            className="rw-icon-btn rw-notifs__back"
            aria-label="Back to bots"
            title="Back"
            data-testid="notifications-back"
            onClick={onBack}
          >
            <ArrowLeft className="rw-icon" aria-hidden />
          </button>
          <Bell className="rw-icon rw-notifs__icon" aria-hidden />
          <h1 className="rw-notifs__title">Notifications</h1>
          {unreadCount > 0 && (
            <span className="rw-notifs__unread-pill" data-testid="notifications-screen-unread-count">
              {unreadCount} unread
            </span>
          )}
        </div>

        <div className="rw-notifs__controls">
          <div className="rw-notifs__filters" role="tablist" aria-label="Filter notifications">
            <button
              type="button"
              role="tab"
              aria-selected={filter === 'all'}
              className={cx('rw-notifs__filter-btn', filter === 'all' && 'rw-notifs__filter-btn--active')}
              data-testid="notifications-filter-all"
              onClick={() => setFilter('all')}
            >
              All ({notifications.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={filter === 'unread'}
              className={cx('rw-notifs__filter-btn', filter === 'unread' && 'rw-notifs__filter-btn--active')}
              data-testid="notifications-filter-unread"
              onClick={() => setFilter('unread')}
            >
              Unread ({unreadCount})
            </button>
          </div>

          <div className="rw-notifs__bulk-actions">
            {unreadCount > 0 && (
              <button
                type="button"
                className="rw-btn rw-btn--sm"
                data-testid="notifications-screen-mark-all-read"
                onClick={() => void markAllNotificationsRead()}
              >
                <CheckCheck className="rw-icon-xs" aria-hidden />
                <span>Mark all read</span>
              </button>
            )}
            {notifications.length > 0 && (
              <button
                type="button"
                className="rw-btn rw-btn--sm"
                data-testid="notifications-screen-clear-all"
                onClick={() => void clearNotifications()}
              >
                <Trash2 className="rw-icon-xs" aria-hidden />
                <span>Clear all</span>
              </button>
            )}
          </div>
        </div>
      </header>

      {missingNotificationId && (
        <div
          className="rw-notifs__notice"
          role="status"
          data-testid="notification-unavailable-notice"
          data-missing-id={missingNotificationId}
        >
          <AlertCircle className="rw-icon rw-notifs__notice-icon" aria-hidden />
          <div className="rw-notifs__notice-text">
            <strong>This notification is no longer available</strong>
            <span>It may have been deleted or pruned from notification history.</span>
          </div>
          <button
            type="button"
            className="rw-icon-btn rw-icon-btn--sm"
            aria-label="Dismiss notice"
            data-testid="notification-unavailable-dismiss"
            onClick={dismissMissingNotification}
          >
            <X className="rw-icon-xs" aria-hidden />
          </button>
        </div>
      )}

      <div className="rw-notifs__body">
        <div className="rw-notifs__list-pane" aria-label="Notification history">
          <div ref={listRef} className="rw-notifs__list" data-testid="notifications-list">
            {notificationsLoading && !notificationsLoaded && notifications.length === 0 ? (
              <div className="rw-empty" data-testid="notifications-loading">
                Loading notifications…
              </div>
            ) : visible.length === 0 ? (
              <div className="rw-empty" data-testid="notifications-empty">
                <strong>
                  {filter === 'unread' && notifications.length > 0
                    ? 'No unread notifications'
                    : 'No notifications yet'}
                </strong>
                <p>
                  {filter === 'unread' && notifications.length > 0
                    ? 'Switch to All to browse read notifications.'
                    : 'Notifications from bots, team card reminders, and alerts appear here.'}
                </p>
              </div>
            ) : (
              visible.map((item) => {
                const SourceIcon = kindIcon(item)
                const isSelected = selected?.id === item.id
                return (
                  <div
                    key={item.id}
                    className={cx(
                      'rw-notifs-row',
                      item.read && 'rw-notifs-row--read',
                      isSelected && 'rw-notifs-row--selected',
                    )}
                    data-testid="notifications-list-item"
                    data-notification-id={item.id}
                    data-read={String(item.read)}
                    data-selected={String(isSelected)}
                    data-kind={item.kind}
                  >
                    <button
                      type="button"
                      className="rw-notifs-row__main"
                      data-testid="notifications-list-item-open"
                      onClick={() => selectNotification(item.id)}
                    >
                      <span className="rw-notifs-row__glyph" aria-hidden>
                        {!item.read && <span className="rw-notifs-row__dot" />}
                        <SourceIcon className="rw-icon-xs" />
                      </span>
                      <span className="rw-notifs-row__content">
                        <span className="rw-notifs-row__top">
                          <span className="rw-notifs-row__title">{item.title}</span>
                          <span className="rw-notifs-row__time" title={fullDateTime(item.createdAt)}>
                            {relativeTime(item.createdAt, now)}
                          </span>
                        </span>
                        {item.context && <span className="rw-notifs-row__context">{item.context}</span>}
                        {item.body && <span className="rw-notifs-row__body">{item.body}</span>}
                      </span>
                    </button>
                    <div className="rw-notifs-row__actions">
                      {!item.read && (
                        <button
                          type="button"
                          className="rw-icon-btn rw-icon-btn--sm"
                          aria-label="Mark as read"
                          title="Mark as read"
                          data-testid="notifications-row-mark-read"
                          onClick={() => void markNotificationRead(item.id)}
                        >
                          <Check className="rw-icon-xs" aria-hidden />
                        </button>
                      )}
                      <button
                        type="button"
                        className="rw-icon-btn rw-icon-btn--sm"
                        aria-label="Remove notification"
                        title="Remove"
                        data-testid="notifications-row-remove"
                        onClick={() => void removeNotification(item.id)}
                      >
                        <Trash2 className="rw-icon-xs" aria-hidden />
                      </button>
                    </div>
                  </div>
                )
              })
            )}
          </div>
        </div>

        <div className="rw-notifs__detail-pane" aria-label="Notification detail" data-testid="notification-detail">
          {selected ? (
            <article className="rw-notifs-detail" data-notification-id={selected.id} data-kind={selected.kind}>
              <div className="rw-notifs-detail__meta-row">
                <span className="rw-notifs-detail__badge" data-testid="notification-detail-kind">
                  {kindLabel(selected.kind)}
                </span>
                {categoryLabel(selected.category) && (
                  <span className="rw-notifs-detail__badge rw-notifs-detail__badge--subtle">
                    {categoryLabel(selected.category)}
                  </span>
                )}
                <span
                  className={cx(
                    'rw-notifs-detail__status',
                    selected.read ? 'rw-notifs-detail__status--read' : 'rw-notifs-detail__status--unread',
                  )}
                  data-testid="notification-detail-read-state"
                >
                  {selected.read ? 'Read' : 'Unread'}
                </span>
              </div>

              <h2 className="rw-notifs-detail__title" data-testid="notification-detail-title">
                {selected.title}
              </h2>

              <div className="rw-notifs-detail__submeta">
                {selected.context && (
                  <span data-testid="notification-detail-context">{selected.context}</span>
                )}
                <span data-testid="notification-detail-time">{fullDateTime(selected.createdAt)}</span>
              </div>

              <div className="rw-notifs-detail__source" data-testid="notification-detail-source">
                <span className="rw-notifs-detail__source-label">Source</span>
                <span className="rw-notifs-detail__source-value">{sourceSummary(selected, botNamesById)}</span>
              </div>

              <div className="rw-notifs-detail__body" data-testid="notification-detail-body">
                {selected.body || 'No additional details.'}
              </div>

              {sourceUnavailable && (
                <div
                  className="rw-notifs-detail__unavailable"
                  role="status"
                  data-testid="notification-source-unavailable"
                >
                  <AlertCircle className="rw-icon-xs rw-notifs__notice-icon" aria-hidden />
                  <span>{sourceUnavailable}</span>
                </div>
              )}

              <div className="rw-notifs-detail__actions">
                {isDesktopOnlySource(selected.source) ? (
                  <span
                    className="rw-notifs-detail__desktop-only"
                    data-testid="notification-desktop-only-label"
                  >
                    <Monitor className="rw-icon-xs" aria-hidden />
                    <span>Open source available on Desktop only</span>
                  </span>
                ) : (
                  <button
                    type="button"
                    className="rw-btn rw-btn--primary rw-btn--sm"
                    disabled={openingSource}
                    data-testid="notification-open-source"
                    onClick={() => void handleOpenSource()}
                  >
                    <ExternalLink className="rw-icon-xs" aria-hidden />
                    <span>Open source</span>
                  </button>
                )}
                <button
                  type="button"
                  className="rw-btn rw-btn--sm"
                  data-testid="notification-detail-remove"
                  onClick={() => void removeNotification(selected.id)}
                >
                  <Trash2 className="rw-icon-xs" aria-hidden />
                  <span>Remove</span>
                </button>
              </div>
            </article>
          ) : (
            <div className="rw-empty" data-testid="notification-detail-empty">
              <Bell className="rw-icon-lg rw-notifs-detail__empty-icon" aria-hidden />
              <strong>Select a notification</strong>
              <p>Pick a notification from the list to view full details or jump to its source.</p>
            </div>
          )}
        </div>
      </div>
    </section>
  )
}
