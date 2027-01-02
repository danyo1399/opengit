import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Bell, Bot, BotMessageSquare, Check, Clock, Database, Terminal } from 'lucide-react'
import { filterNotifications, unreadNotificationCount } from '@shared/notifications'
import { useApp } from '@renderer/state/appStore'
import { useNotifications } from '@renderer/state/notificationsStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { Toggle } from '@renderer/ui/Field'
import { cx } from '@renderer/util/cx'
import { fullDateTime, relativeTime } from '@renderer/util/format'
import '../styles/notifications.css'

interface PopoverPosition {
  top: number
  right: number
}

/** Top-right notification bell with a popover for unread/all notifications and OS notification toggle. */
export function NotificationBell() {
  const items = useNotifications((state) => state.items)
  const showAll = useNotifications((state) => state.showAll)
  const setShowAll = useNotifications((state) => state.setShowAll)
  const markRead = useNotifications((state) => state.markRead)
  const markAllRead = useNotifications((state) => state.markAllRead)
  const systemNotifications = useApp((state) => state.settings.systemNotifications)
  const updateSettings = useApp((state) => state.updateSettings)

  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<PopoverPosition>({ top: 42, right: 8 })
  const [now, setNow] = useState(() => Date.now())
  const bellRef = useRef<HTMLButtonElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)

  const unreadCount = unreadNotificationCount(items)
  const visible = filterNotifications(items, showAll)

  const updatePosition = useCallback(() => {
    const rect = bellRef.current?.getBoundingClientRect()
    if (!rect) return
    setPos({
      top: Math.round(rect.bottom + 4),
      right: Math.max(8, Math.round(window.innerWidth - rect.right)),
    })
  }, [])

  useEffect(() => {
    if (!open) return
    updatePosition()
    setNow(Date.now())

    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (popoverRef.current?.contains(target) || bellRef.current?.contains(target)) return
      setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    const onResize = () => updatePosition()

    document.addEventListener('mousedown', onMouseDown)
    document.addEventListener('keydown', onKeyDown)
    window.addEventListener('resize', onResize)
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)

    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      document.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('resize', onResize)
      window.clearInterval(timer)
    }
  }, [open, updatePosition])

  const label = unreadCount > 0 ? `Notifications (${unreadCount} unread)` : 'Notifications'

  return (
    <span className="og-notif-bell">
      <button
        ref={bellRef}
        type="button"
        className={cx('og-icon-btn', 'og-notif-bell__btn', open && 'og-icon-btn--open')}
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-tip={label}
        data-testid="notification-bell"
        onClick={() => setOpen((was) => !was)}
      >
        <Bell className="og-btn__icon" aria-hidden />
        {unreadCount > 0 && (
          <span className="og-notif-bell__badge" data-testid="notification-badge">
            {unreadCount > 99 ? '99+' : unreadCount}
          </span>
        )}
      </button>

      {open &&
        createPortal(
          <div
            ref={popoverRef}
            className="og-notif-popover"
            role="dialog"
            aria-label="Notifications"
            data-testid="notification-popover"
            style={{ top: pos.top, right: pos.right }}
          >
            <div className="og-notif-popover__header">
              <div className="og-notif-popover__heading">
                <span className="og-notif-popover__title">Notifications</span>
                {unreadCount > 0 && <span className="og-notif-popover__count">{unreadCount}</span>}
              </div>
              <div className="og-notif-popover__toggle">
                <span className="og-notif-popover__toggle-label">Show all</span>
                <Toggle
                  checked={showAll}
                  onChange={setShowAll}
                  label="Show all notifications"
                  testId="notifications-show-all"
                />
              </div>
            </div>

            <div className="og-notif-popover__list">
              {visible.length === 0 ? (
                <div className="og-notif-popover__empty">
                  <div className="og-notif-popover__empty-title">
                    {!showAll && items.length > 0 ? 'No unread notifications' : 'No notifications yet'}
                  </div>
                  <div className="og-notif-popover__empty-hint">
                    {!showAll && items.length > 0
                      ? 'Turn on Show all to view read notifications.'
                      : 'Completions from AI agents and Agent chat will appear here.'}
                  </div>
                </div>
              ) : (
                visible.map((item) => {
                  const SourceIcon =
                    item.source.kind === 'database'
                      ? Database
                      : item.source.kind === 'agent-chat'
                        ? Bot
                        : item.kind === 'team-card-reminder' || item.source.kind === 'team-card'
                          ? Clock
                          : item.kind === 'bot-notification'
                            ? Bell
                            : item.source.kind === 'bot'
                              ? BotMessageSquare
                              : Terminal
                  return (
                    <div
                      key={item.id}
                      className={cx('og-notif', item.read && 'og-notif--read')}
                      data-testid="notification-item"
                      data-notification-id={item.id}
                      data-read={String(item.read)}
                      data-kind={item.kind}
                    >
                      <button
                        type="button"
                        className="og-notif__main"
                        data-testid="notification-open"
                        onClick={() => {
                          setOpen(false)
                          useApp.getState().showNotifications(item.id)
                        }}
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
                      {!item.read && (
                        <div className="og-notif__actions">
                          <IconButton
                            icon={Check}
                            label="Mark as read"
                            tip="Mark as read"
                            size="sm"
                            data-testid="notification-mark-read"
                            onClick={() => markRead(item.id)}
                          />
                        </div>
                      )}
                    </div>
                  )
                })
              )}
            </div>

            <div className="og-notif-popover__footer">
              <div className="og-notif-popover__toggle">
                <span className="og-notif-popover__toggle-label">OS notifications</span>
                <Toggle
                  checked={systemNotifications}
                  onChange={(next) => void updateSettings({ systemNotifications: next })}
                  label="OS notifications"
                  testId="notifications-system-toggle"
                />
              </div>
              <div className="og-notif-popover__footer-actions">
                {unreadCount > 0 && (
                  <Button size="sm" variant="ghost" data-testid="notifications-mark-all-read" onClick={markAllRead}>
                    Mark all read
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  data-testid="notifications-view-all"
                  onClick={() => {
                    setOpen(false)
                    useApp.getState().showNotifications()
                  }}
                >
                  View all
                </Button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </span>
  )
}
