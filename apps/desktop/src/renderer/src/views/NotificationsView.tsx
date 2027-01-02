import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  Bell,
  Bot,
  BotMessageSquare,
  Check,
  CheckCheck,
  Clock,
  Database,
  ExternalLink,
  Terminal,
  Trash2,
  X,
} from 'lucide-react'
import {
  filterNotifications,
  unreadNotificationCount,
  type AppNotification,
  type NotificationCategory,
  type NotificationKind,
} from '@shared/notifications'
import { useBots } from '@renderer/state/botStore'
import {
  openNotificationSource,
  useNotifications,
} from '@renderer/state/notificationsStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { cx } from '@renderer/util/cx'
import { baseName, fullDateTime, relativeTime } from '@renderer/util/format'
import '../styles/notifications.css'

type FilterMode = 'all' | 'unread'

function kindIcon(item: AppNotification) {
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

function sourceSummary(item: AppNotification, botNamesById: ReadonlyMap<string, string>): string {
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
      return `${item.source.agentName} · ${baseName(item.source.cwd || item.source.repoPath)}`
    case 'agent-chat':
      return `Agent chat · ${baseName(item.source.repoPath)}`
    case 'database':
      return `Database · ${item.source.database}`
  }
}

/** Profile-level durable Notifications screen inside the Desktop primary window. */
export function NotificationsView() {
  const items = useNotifications((state) => state.items)
  const hydrated = useNotifications((state) => state.hydrated)
  const loading = useNotifications((state) => state.loading)
  const selectedId = useNotifications((state) => state.selectedId)
  const missingNotificationId = useNotifications((state) => state.missingNotificationId)
  const selectNotification = useNotifications((state) => state.selectNotification)
  const dismissMissingNotice = useNotifications((state) => state.dismissMissingNotice)
  const markRead = useNotifications((state) => state.markRead)
  const markAllRead = useNotifications((state) => state.markAllRead)
  const remove = useNotifications((state) => state.remove)
  const clear = useNotifications((state) => state.clear)
  const hydrate = useNotifications((state) => state.hydrate)
  const bots = useBots((state) => state.bots)

  const [filter, setFilter] = useState<FilterMode>('all')
  const [now, setNow] = useState(() => Date.now())
  const [sourceOpening, setSourceOpening] = useState(false)
  const [sourceUnavailable, setSourceUnavailable] = useState<string | null>(null)
  const listRef = useRef<HTMLDivElement>(null)

  const botNamesById = useMemo(() => new Map(bots.map((b) => [b.id, b.name])), [bots])

  useEffect(() => {
    if (!hydrated) {
      void hydrate()
    }
  }, [hydrated, hydrate])

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [])

  // Clear stale source-unavailable banner when switching selection.
  useEffect(() => {
    setSourceUnavailable(null)
  }, [selectedId])

  // Ensure a deep-linked or newly selected notification is visible in the list even if filter was Unread.
  useEffect(() => {
    if (!selectedId) return
    const target = items.find((item) => item.id === selectedId)
    if (target && target.read && filter === 'unread') {
      setFilter('all')
    }
  }, [selectedId, items, filter])

  // Scroll the selected notification row into view when opened via deep link or selection.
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
  }, [selectedId, items.length, filter])

  const unreadCount = unreadNotificationCount(items)
  const visible = useMemo(() => filterNotifications(items, filter === 'all'), [items, filter])
  const selected = useMemo(
    () => (selectedId ? (items.find((item) => item.id === selectedId) ?? null) : null),
    [items, selectedId],
  )

  const handleOpenSource = async () => {
    if (!selected || sourceOpening) return
    setSourceOpening(true)
    setSourceUnavailable(null)
    try {
      const result = await openNotificationSource(selected)
      if (!result.ok) {
        setSourceUnavailable(result.unavailableMessage ?? 'This source is no longer available.')
      }
    } finally {
      setSourceOpening(false)
    }
  }

  return (
    <div className="og-notifs-screen" data-testid="notifications-screen">
      <header className="og-notifs-screen__header">
        <div className="og-notifs-screen__heading">
          <Bell className="og-notifs-screen__heading-icon" aria-hidden />
          <h1 className="og-notifs-screen__title">Notifications</h1>
          {unreadCount > 0 && (
            <span className="og-notifs-screen__unread-pill" data-testid="notifications-screen-unread-count">
              {unreadCount} unread
            </span>
          )}
        </div>

        <div className="og-notifs-screen__controls">
          <div className="og-notifs-screen__filters" role="tablist" aria-label="Filter notifications">
            <button
              type="button"
              role="tab"
              aria-selected={filter === 'all'}
              className={cx('og-notifs-screen__filter-btn', filter === 'all' && 'og-notifs-screen__filter-btn--active')}
              data-testid="notifications-filter-all"
              onClick={() => setFilter('all')}
            >
              All ({items.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={filter === 'unread'}
              className={cx('og-notifs-screen__filter-btn', filter === 'unread' && 'og-notifs-screen__filter-btn--active')}
              data-testid="notifications-filter-unread"
              onClick={() => setFilter('unread')}
            >
              Unread ({unreadCount})
            </button>
          </div>

          <div className="og-notifs-screen__bulk-actions">
            {unreadCount > 0 && (
              <Button
                size="sm"
                variant="ghost"
                data-testid="notifications-screen-mark-all-read"
                onClick={markAllRead}
              >
                <CheckCheck className="og-btn__icon" aria-hidden />
                <span>Mark all read</span>
              </Button>
            )}
            {items.length > 0 && (
              <Button
                size="sm"
                variant="ghost"
                data-testid="notifications-screen-clear-all"
                onClick={clear}
              >
                <Trash2 className="og-btn__icon" aria-hidden />
                <span>Clear all</span>
              </Button>
            )}
          </div>
        </div>
      </header>

      {missingNotificationId && (
        <div
          className="og-notifs-screen__notice"
          role="status"
          data-testid="notification-unavailable-notice"
          data-missing-id={missingNotificationId}
        >
          <AlertCircle className="og-notifs-screen__notice-icon" aria-hidden />
          <div className="og-notifs-screen__notice-text">
            <strong>This notification is no longer available</strong>
            <span>It may have been deleted or pruned from notification history.</span>
          </div>
          <IconButton
            icon={X}
            label="Dismiss notice"
            size="sm"
            data-testid="notification-unavailable-dismiss"
            onClick={dismissMissingNotice}
          />
        </div>
      )}

      <div className="og-notifs-screen__body">
        <section className="og-notifs-screen__list-pane" aria-label="Notification history">
          <div ref={listRef} className="og-notifs-screen__list" data-testid="notifications-list">
            {loading && !hydrated && items.length === 0 ? (
              <div className="og-notifs-screen__empty" data-testid="notifications-loading">
                Loading notifications…
              </div>
            ) : visible.length === 0 ? (
              <div className="og-notifs-screen__empty" data-testid="notifications-empty">
                <div className="og-notifs-screen__empty-title">
                  {filter === 'unread' && items.length > 0 ? 'No unread notifications' : 'No notifications yet'}
                </div>
                <div className="og-notifs-screen__empty-hint">
                  {filter === 'unread' && items.length > 0
                    ? 'Switch to All to browse read notifications.'
                    : 'Notifications from bots, team card reminders, agents, and database alerts appear here.'}
                </div>
              </div>
            ) : (
              visible.map((item) => {
                const SourceIcon = kindIcon(item)
                const isSelected = selected?.id === item.id
                return (
                  <div
                    key={item.id}
                    className={cx(
                      'og-notifs-row',
                      item.read && 'og-notifs-row--read',
                      isSelected && 'og-notifs-row--selected',
                    )}
                    data-testid="notifications-list-item"
                    data-notification-id={item.id}
                    data-read={String(item.read)}
                    data-selected={String(isSelected)}
                    data-kind={item.kind}
                  >
                    <button
                      type="button"
                      className="og-notifs-row__main"
                      data-testid="notifications-list-item-open"
                      onClick={() => selectNotification(item.id)}
                    >
                      <span className="og-notif__glyph" aria-hidden>
                        {!item.read && <span className="og-notif__dot" />}
                        <SourceIcon className="og-notif__icon" />
                      </span>
                      <span className="og-notif__content">
                        <span className="og-notif__top">
                          <span className="og-notif__title">{item.title}</span>
                          <span className="og-notif__time" data-tip={fullDateTime(item.createdAt)}>
                            {relativeTime(item.createdAt, now)}
                          </span>
                        </span>
                        {item.context && <span className="og-notif__context">{item.context}</span>}
                        {item.body && <span className="og-notif__body">{item.body}</span>}
                      </span>
                    </button>
                    <div className="og-notifs-row__actions">
                      {!item.read && (
                        <IconButton
                          icon={Check}
                          label="Mark as read"
                          tip="Mark as read"
                          size="sm"
                          data-testid="notifications-row-mark-read"
                          onClick={() => markRead(item.id)}
                        />
                      )}
                      <IconButton
                        icon={Trash2}
                        label="Remove notification"
                        tip="Remove"
                        size="sm"
                        data-testid="notifications-row-remove"
                        onClick={() => remove(item.id)}
                      />
                    </div>
                  </div>
                )
              })
            )}
          </div>
        </section>

        <section className="og-notifs-screen__detail-pane" aria-label="Notification detail" data-testid="notification-detail">
          {selected ? (
            <article className="og-notifs-detail" data-notification-id={selected.id} data-kind={selected.kind}>
              <div className="og-notifs-detail__meta-row">
                <span className="og-notifs-detail__badge" data-testid="notification-detail-kind">
                  {kindLabel(selected.kind)}
                </span>
                {categoryLabel(selected.category) && (
                  <span className="og-notifs-detail__badge og-notifs-detail__badge--subtle">
                    {categoryLabel(selected.category)}
                  </span>
                )}
                <span
                  className={cx(
                    'og-notifs-detail__status',
                    selected.read ? 'og-notifs-detail__status--read' : 'og-notifs-detail__status--unread',
                  )}
                  data-testid="notification-detail-read-state"
                >
                  {selected.read ? 'Read' : 'Unread'}
                </span>
              </div>

              <h2 className="og-notifs-detail__title selectable" data-testid="notification-detail-title">
                {selected.title}
              </h2>

              <div className="og-notifs-detail__submeta">
                {selected.context && (
                  <span className="og-notifs-detail__context" data-testid="notification-detail-context">
                    {selected.context}
                  </span>
                )}
                <span className="og-notifs-detail__time" data-testid="notification-detail-time">
                  {fullDateTime(selected.createdAt)}
                </span>
              </div>

              <div className="og-notifs-detail__source" data-testid="notification-detail-source">
                <span className="og-notifs-detail__source-label">Source</span>
                <span className="og-notifs-detail__source-value">{sourceSummary(selected, botNamesById)}</span>
              </div>

              <div className="og-notifs-detail__body selectable" data-testid="notification-detail-body">
                {selected.body || 'No additional details.'}
              </div>

              {sourceUnavailable && (
                <div
                  className="og-notifs-detail__unavailable"
                  role="status"
                  data-testid="notification-source-unavailable"
                >
                  <AlertCircle className="og-notifs-screen__notice-icon" aria-hidden />
                  <span>{sourceUnavailable}</span>
                </div>
              )}

              <div className="og-notifs-detail__actions">
                <Button
                  size="sm"
                  variant="primary"
                  disabled={sourceOpening}
                  data-testid="notification-open-source"
                  onClick={() => void handleOpenSource()}
                >
                  <ExternalLink className="og-btn__icon" aria-hidden />
                  <span>Open source</span>
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  data-testid="notification-detail-remove"
                  onClick={() => remove(selected.id)}
                >
                  <Trash2 className="og-btn__icon" aria-hidden />
                  <span>Remove</span>
                </Button>
              </div>
            </article>
          ) : (
            <div className="og-notifs-detail__empty" data-testid="notification-detail-empty">
              <Bell className="og-notifs-detail__empty-icon" aria-hidden />
              <div className="og-notifs-screen__empty-title">Select a notification</div>
              <div className="og-notifs-screen__empty-hint">
                Choose a notification from the list to read its full details or jump to its source.
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  )
}
