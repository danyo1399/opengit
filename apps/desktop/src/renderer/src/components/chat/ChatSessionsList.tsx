import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import {
  ArchiveRestore,
  Bot,
  Check,
  CircleHelp,
  Folder,
  GitBranch,
  GitFork,
  ListFilter,
  LoaderCircle,
  Pencil,
  Search,
  SquarePen,
  Trash2,
  X,
} from 'lucide-react'
import { openContextMenu, openDropdown } from '@renderer/state/uiStore'
import { IconButton } from '@renderer/ui/Button'
import { cx } from '@renderer/util/cx'
import {
  filterChatSessions,
  formatSessionRelativeTime,
  sessionRelativeFolder,
  type AgentSessionSummary,
  type ChatSessionFilter,
} from '@shared/agentChat'

export interface ChatSessionsListProps {
  variant: 'home' | 'sidebar'
  sessions: readonly AgentSessionSummary[]
  activeSessionId: string | null
  onSelect: (sessionId: string) => void
  onNewSession?: () => void
  /** Copy the session, with its history, into this checkout or another one. */
  onFork?: (sessionId: string) => Promise<void> | void
  onRename: (sessionId: string, title: string) => Promise<void> | void
  onArchive: (sessionId: string, archived: boolean) => Promise<void> | void
  onSetUnread: (sessionId: string, unread: boolean) => Promise<void> | void
  onDelete: (sessionId: string) => Promise<void> | void
}

export function ChatSessionsList({
  variant,
  sessions,
  activeSessionId,
  onSelect,
  onNewSession,
  onFork,
  onRename,
  onArchive,
  onSetUnread,
  onDelete,
}: ChatSessionsListProps) {
  const [searchOpen, setSearchOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<ChatSessionFilter>('active')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editValue, setEditValue] = useState('')
  const [now, setNow] = useState(() => Date.now())
  const searchInputRef = useRef<HTMLInputElement>(null)
  const renameInputRef = useRef<HTMLInputElement>(null)
  const cancelRenameRef = useRef(false)

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(id)
  }, [])

  useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus()
  }, [searchOpen])

  useEffect(() => {
    if (editingId) {
      cancelRenameRef.current = false
      renameInputRef.current?.focus()
      renameInputRef.current?.select()
    }
  }, [editingId])

  const filtered = filterChatSessions(sessions, { query, filter })
  const archivedCount = sessions.filter((item) => item.archived).length

  const startRename = (item: AgentSessionSummary) => {
    cancelRenameRef.current = false
    setEditingId(item.id)
    setEditValue(item.title)
  }

  const commitRename = (item: AgentSessionSummary) => {
    if (cancelRenameRef.current) {
      cancelRenameRef.current = false
      setEditingId(null)
      return
    }
    const next = editValue.trim()
    setEditingId(null)
    if (next && next !== item.title) {
      void onRename(item.id, next)
    }
  }

  const openFilterMenu = (anchor: HTMLElement) => {
    openDropdown(anchor, [
      { label: 'Active sessions', checked: filter === 'active', onSelect: () => setFilter('active') },
      { label: 'All sessions', checked: filter === 'all', onSelect: () => setFilter('all') },
      {
        label: archivedCount > 0 ? `Archived (${archivedCount})` : 'Archived',
        checked: filter === 'archived',
        onSelect: () => setFilter('archived'),
      },
    ])
  }

  const openRowContextMenu = (event: ReactMouseEvent<HTMLDivElement>, item: AgentSessionSummary) => {
    const isDetached = Boolean(item.detached)
    openContextMenu(event, [
      { label: 'Rename', icon: <Pencil />, onSelect: () => startRename(item) },
      ...(onFork
        ? [
            {
              label: isDetached ? 'Fork to a live checkout…' : 'Fork session…',
              icon: <GitFork />,
              disabled: item.busy,
              onSelect: () => void onFork(item.id),
            },
          ]
        : []),
      ...(!isDetached
        ? [
            {
              label: item.unread ? 'Mark as read' : 'Mark as unread',
              onSelect: () => void onSetUnread(item.id, !item.unread),
            },
            {
              label: item.archived ? 'Unarchive' : 'Archive',
              icon: item.archived ? <ArchiveRestore /> : <Check />,
              onSelect: () => void onArchive(item.id, !item.archived),
            },
          ]
        : []),
      { type: 'separator' },
      {
        label: 'Delete',
        icon: <Trash2 />,
        danger: true,
        onSelect: () => void onDelete(item.id),
      },
    ])
  }

  return (
    <section
      className={cx('og-chat__sessions', variant === 'sidebar' ? 'og-chat__sidebar' : 'og-chat__sessions--home')}
      aria-label="Chat sessions"
      data-testid={variant === 'sidebar' ? 'chat-sessions-sidebar' : 'chat-sessions-home'}
    >
      <div className="og-chat__sessions-head">
        <span className="og-chat__sessions-title">
          Sessions
          {sessions.length > 0 && <span className="og-chat__sessions-count">{filtered.length}</span>}
        </span>
        <div className="og-chat__sessions-actions">
          {variant === 'sidebar' && onNewSession && (
            <IconButton
              icon={SquarePen}
              label="New session"
              tip="New session"
              size="sm"
              onClick={onNewSession}
              data-testid="chat-sidebar-new"
            />
          )}
          <IconButton
            icon={Search}
            label="Search sessions"
            tip="Search sessions"
            size="sm"
            active={searchOpen || query.length > 0}
            onClick={() => {
              if (searchOpen && query) {
                setQuery('')
                searchInputRef.current?.focus()
              } else {
                setSearchOpen((prev) => !prev)
                if (searchOpen) setQuery('')
              }
            }}
            data-testid="chat-sessions-search-toggle"
          />
          <IconButton
            icon={ListFilter}
            label="Filter sessions"
            tip={`Filter: ${filter}`}
            size="sm"
            active={filter !== 'active'}
            onClick={(event) => openFilterMenu(event.currentTarget)}
            data-testid="chat-sessions-filter"
          />
        </div>
      </div>

      {searchOpen && (
        <div className="og-chat__sessions-search-wrap">
          <Search className="og-chat__sessions-search-icon" aria-hidden />
          <input
            ref={searchInputRef}
            type="text"
            className="og-chat__sessions-search"
            value={query}
            placeholder="Search sessions…"
            aria-label="Search sessions"
            data-testid="chat-sessions-search"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                setQuery('')
                setSearchOpen(false)
              }
            }}
          />
          {query && (
            <button
              type="button"
              className="og-chat__sessions-search-clear"
              aria-label="Clear search"
              onClick={() => {
                setQuery('')
                searchInputRef.current?.focus()
              }}
            >
              <X aria-hidden />
            </button>
          )}
        </div>
      )}

      <div className="og-chat__sessions-list" data-testid="chat-sessions-list">
        {filtered.length === 0 ? (
          <div className="og-chat__sessions-empty">
            <div>
              {query.trim()
                ? 'No matching sessions'
                : filter === 'archived'
                  ? 'No archived sessions'
                  : 'No active sessions'}
            </div>
            {!query.trim() && filter === 'active' && archivedCount > 0 && (
              <button
                type="button"
                className="og-chat__sessions-empty-btn"
                data-testid="chat-sessions-show-archived"
                onClick={() => setFilter('archived')}
              >
                {`Show archived (${archivedCount})`}
              </button>
            )}
          </div>
        ) : (
          filtered.map((item) => {
            const isActive = item.id === activeSessionId
            const isEditing = editingId === item.id
            const isDetached = Boolean(item.detached)
            const relativeFolder = sessionRelativeFolder(item)
            return (
              <div
                key={item.id}
                role="button"
                tabIndex={isEditing ? -1 : 0}
                className={cx(
                  'og-chat__session-row',
                  isActive && 'og-chat__session-row--active',
                  item.archived && 'og-chat__session-row--archived',
                  isDetached && 'og-chat__session-row--detached',
                )}
                data-testid="chat-session-item"
                data-session-id={item.id}
                data-active={isActive ? 'true' : 'false'}
                data-detached={isDetached ? 'true' : 'false'}
                onClick={() => {
                  if (!isEditing) onSelect(item.id)
                }}
                onKeyDown={(event) => {
                  if (isEditing) return
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    onSelect(item.id)
                  }
                }}
                onContextMenu={(event) => {
                  if (!isEditing) openRowContextMenu(event, item)
                }}
              >
                <span className="og-chat__session-status" aria-hidden>
                  {item.busy ? (
                    <LoaderCircle className="og-btn__icon og-chat__spin og-chat__active-icon" />
                  ) : item.waitingApproval ? (
                    <CircleHelp className="og-btn__icon og-chat__session-waiting" />
                  ) : (
                    <span className={cx('og-chat__session-dot', item.unread && 'og-chat__session-dot--unread')} />
                  )}
                </span>

                <div className="og-chat__session-main">
                  {isEditing ? (
                    <input
                      ref={renameInputRef}
                      type="text"
                      className="og-chat__rename-input"
                      value={editValue}
                      aria-label="Rename session"
                      data-testid="chat-session-rename-input"
                      onClick={(event) => event.stopPropagation()}
                      onContextMenu={(event) => event.stopPropagation()}
                      onChange={(event) => setEditValue(event.target.value)}
                      onBlur={() => commitRename(item)}
                      onKeyDown={(event) => {
                        event.stopPropagation()
                        if (event.key === 'Enter') {
                          event.preventDefault()
                          commitRename(item)
                        } else if (event.key === 'Escape') {
                          event.preventDefault()
                          cancelRenameRef.current = true
                          setEditingId(null)
                        }
                      }}
                    />
                  ) : (
                    <div className="og-chat__session-name" title={item.title}>
                      {item.title}
                    </div>
                  )}
                  <div className="og-chat__session-meta">
                    <Bot className="og-chat__session-bot" aria-hidden />
                    {item.model?.name && <span className="og-chat__session-model">{item.model.name}</span>}
                    {item.model?.name && <span aria-hidden>·</span>}
                    <span>{formatSessionRelativeTime(item.updatedAt, now)}</span>
                    {relativeFolder && (
                      <span
                        className="og-chat__session-folder"
                        data-testid="chat-session-folder"
                        data-folder={relativeFolder}
                        data-tip={`Folder: ${relativeFolder}\n${item.cwd}`}
                      >
                        <Folder className="og-chat__session-folder-icon" aria-hidden />
                        <span className="og-chat__session-folder-name">{relativeFolder}</span>
                      </span>
                    )}
                    {item.detached?.branch && (
                      <span
                        className="og-chat__session-origin"
                        data-testid="chat-session-origin-branch"
                        data-tip={`Original branch: ${item.detached.branch}\n${item.detached.cwd}`}
                      >
                        <GitBranch className="og-chat__session-origin-icon" aria-hidden />
                        <span className="og-chat__session-origin-name">{item.detached.branch}</span>
                      </span>
                    )}
                    {item.detached?.folder && (
                      <span
                        className="og-chat__session-folder og-chat__session-folder--detached"
                        data-testid="chat-session-origin-folder"
                        data-tip={`Original folder: ${item.detached.folder}\n${item.detached.cwd}`}
                      >
                        <Folder className="og-chat__session-folder-icon" aria-hidden />
                        <span className="og-chat__session-folder-name">{item.detached.folder}</span>
                      </span>
                    )}
                    {isDetached ? (
                      <span
                        className="og-chat__session-tag og-chat__session-tag--detached"
                        data-testid="chat-session-detached-tag"
                        data-tip={`Archived from removed worktree\n${item.detached!.cwd}`}
                      >
                        Detached
                      </span>
                    ) : (
                      item.archived && <span className="og-chat__session-tag">Archived</span>
                    )}
                  </div>
                </div>

                {!isEditing && (
                  <div className="og-chat__session-row-actions" onClick={(event) => event.stopPropagation()}>
                    <button
                      type="button"
                      className="og-chat__row-btn"
                      aria-label="Rename session"
                      data-tip="Rename session"
                      data-testid="chat-session-rename"
                      onClick={() => startRename(item)}
                    >
                      <Pencil aria-hidden />
                    </button>
                    {!isDetached && (
                      <button
                        type="button"
                        className="og-chat__row-btn"
                        aria-label={item.archived ? 'Unarchive session' : 'Archive session'}
                        data-tip={item.archived ? 'Unarchive session' : 'Archive session'}
                        data-testid="chat-session-archive"
                        onClick={() => void onArchive(item.id, !item.archived)}
                      >
                        {item.archived ? <ArchiveRestore aria-hidden /> : <Check aria-hidden />}
                      </button>
                    )}
                    {onFork && (
                      <button
                        type="button"
                        className="og-chat__row-btn"
                        aria-label={isDetached ? 'Fork to a live checkout' : 'Fork session'}
                        data-tip={
                          item.busy
                            ? 'Stop the run to fork this session'
                            : isDetached
                              ? 'Fork to a live checkout'
                              : 'Fork session'
                        }
                        data-testid="chat-session-fork"
                        disabled={item.busy}
                        onClick={() => void onFork(item.id)}
                      >
                        <GitFork aria-hidden />
                      </button>
                    )}
                    <button
                      type="button"
                      className="og-chat__row-btn og-chat__row-btn--danger"
                      aria-label="Delete session"
                      data-tip="Delete session"
                      data-testid="chat-session-delete"
                      onClick={() => void onDelete(item.id)}
                    >
                      <Trash2 aria-hidden />
                    </button>
                  </div>
                )}
              </div>
            )
          })
        )}
      </div>
    </section>
  )
}
