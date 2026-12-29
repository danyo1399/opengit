import { useEffect, useRef, useState } from 'react'
import {
  ArchiveRestore,
  ArrowLeft,
  Bot,
  Check,
  ChevronDown,
  CircleHelp,
  Folder,
  GitFork,
  LoaderCircle,
  Pencil,
  Plus,
  Trash2,
} from 'lucide-react'
import { IconButton } from '@renderer/ui/Button'
import { cx } from '@renderer/util/cx'
import {
  filterChatSessions,
  formatSessionDateBucket,
  formatSessionRelativeTime,
  sessionRelativeFolder,
  type AgentModelInfo,
  type AgentSessionSummary,
  type DetachedSessionOrigin,
} from '@shared/agentChat'

export interface ChatSessionSwitcherProps {
  activeSession: {
    id: string
    title: string
    busy: boolean
    waitingApproval: boolean
    model: AgentModelInfo | null
    detached?: DetachedSessionOrigin
    folder?: string | null
    cwd?: string
  }
  sessions: readonly AgentSessionSummary[]
  showBack: boolean
  onBack: () => void
  onSelect: (sessionId: string) => void
  onNewSession: () => void
  /** Copy a session, with its history, into this checkout or another one. */
  onFork: (sessionId: string) => Promise<void> | void
  onRename: (sessionId: string, title: string) => Promise<void> | void
  onArchive: (sessionId: string, archived: boolean) => Promise<void> | void
  onDelete: (sessionId: string) => Promise<void> | void
}

export function ChatSessionSwitcher({
  activeSession,
  sessions,
  showBack,
  onBack,
  onSelect,
  onNewSession,
  onFork,
  onRename,
  onArchive,
  onDelete,
}: ChatSessionSwitcherProps) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [showArchived, setShowArchived] = useState(false)
  const [highlighted, setHighlighted] = useState(0)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editValue, setEditValue] = useState('')
  const [now, setNow] = useState(() => Date.now())

  const containerRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const renameRef = useRef<HTMLInputElement>(null)
  const cancelRenameRef = useRef(false)

  const archivedCount = sessions.filter((item) => item.archived).length
  const visible = filterChatSessions(sessions, {
    query,
    filter: showArchived ? 'all' : 'active',
  })

  useEffect(() => {
    if (!open) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [open])

  useEffect(() => {
    if (!open) {
      setQuery('')
      setEditingId(null)
      return
    }
    const activeIndex = visible.findIndex((item) => item.id === activeSession.id)
    setHighlighted(activeIndex >= 0 ? activeIndex : 0)
    requestAnimationFrame(() => searchRef.current?.focus())
  }, [open])

  useEffect(() => {
    if (highlighted >= visible.length) {
      setHighlighted(Math.max(0, visible.length - 1))
    }
  }, [visible.length, highlighted])

  useEffect(() => {
    if (!open) return
    const onMouseDown = (event: MouseEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) {
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', onMouseDown)
    return () => document.removeEventListener('mousedown', onMouseDown)
  }, [open])

  useEffect(() => {
    if (editingId) {
      cancelRenameRef.current = false
      renameRef.current?.focus()
      renameRef.current?.select()
    }
  }, [editingId])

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

  const pickSession = (sessionId: string) => {
    setOpen(false)
    onSelect(sessionId)
  }

  return (
    <div ref={containerRef} className="og-chat__session-bar" data-testid="chat-session-bar">
      {showBack && (
        <IconButton
          icon={ArrowLeft}
          label="Back to sessions"
          tip="Back to sessions"
          size="sm"
          onClick={() => {
            setOpen(false)
            onBack()
          }}
          data-testid="chat-back-to-sessions"
        />
      )}

      <button
        type="button"
        className={cx('og-chat__session-trigger', open && 'og-chat__session-trigger--open')}
        aria-expanded={open}
        aria-haspopup="listbox"
        data-testid="chat-session-switcher"
        onClick={() => setOpen((prev) => !prev)}
      >
        {activeSession.busy ? (
          <LoaderCircle className="og-btn__icon og-chat__spin og-chat__active-icon" aria-hidden />
        ) : activeSession.waitingApproval ? (
          <CircleHelp className="og-btn__icon og-chat__session-waiting" aria-hidden />
        ) : null}
        {activeSession.model && (
          <>
            <span className="og-chat__session-trigger-model">{activeSession.model.name}</span>
            <span className="og-chat__session-trigger-sep" aria-hidden>
              ·
            </span>
          </>
        )}
        <span className="og-chat__session-trigger-title">{activeSession.title}</span>
        {activeSession.folder && (
          <span
            className="og-chat__session-folder"
            data-testid="chat-switcher-active-folder"
            data-folder={activeSession.folder}
            data-tip={activeSession.cwd ? `Folder: ${activeSession.folder}\n${activeSession.cwd}` : activeSession.folder}
          >
            <Folder className="og-chat__session-folder-icon" aria-hidden />
            <span className="og-chat__session-folder-name">{activeSession.folder}</span>
          </span>
        )}
        {activeSession.detached && <span className="og-chat__session-tag og-chat__session-tag--detached">Detached</span>}
        <ChevronDown className="og-chat__session-trigger-chevron" aria-hidden />
      </button>

      {open && (
        <div
          className="og-chat__switcher-popover"
          role="dialog"
          aria-label="Switch chat session"
          data-testid="chat-session-popover"
          onKeyDown={(event) => {
            if (editingId) return
            if (event.key === 'Escape') {
              event.preventDefault()
              setOpen(false)
            } else if (event.key === 'ArrowDown') {
              event.preventDefault()
              if (visible.length > 0) setHighlighted((prev) => (prev + 1) % visible.length)
            } else if (event.key === 'ArrowUp') {
              event.preventDefault()
              if (visible.length > 0) setHighlighted((prev) => (prev - 1 + visible.length) % visible.length)
            } else if (event.key === 'Enter') {
              const target = visible[highlighted]
              if (target) {
                event.preventDefault()
                pickSession(target.id)
              }
            }
          }}
        >
          <div className="og-chat__switcher-search-wrap">
            <input
              ref={searchRef}
              type="text"
              className="og-chat__switcher-search"
              value={query}
              placeholder="Search agent sessions by name"
              aria-label="Search agent sessions by name"
              data-testid="chat-switcher-search"
              onChange={(event) => {
                setQuery(event.target.value)
                setHighlighted(0)
              }}
            />
          </div>

          <div className="og-chat__switcher-list" role="listbox">
            {visible.length === 0 ? (
              <div className="og-chat__sessions-empty">
                {query.trim() ? 'No matching sessions' : 'No active sessions'}
              </div>
            ) : (
              visible.map((item, index) => {
                const isSelected = index === highlighted
                const isCurrent = item.id === activeSession.id
                const isEditing = editingId === item.id
                const relativeFolder = sessionRelativeFolder(item)
                return (
                  <div
                    key={item.id}
                    role="option"
                    aria-selected={isCurrent}
                    className={cx(
                      'og-chat__switcher-item',
                      isSelected && 'og-chat__switcher-item--highlighted',
                      isCurrent && 'og-chat__switcher-item--current',
                    )}
                    data-testid="chat-switcher-item"
                    data-session-id={item.id}
                    onMouseEnter={() => setHighlighted(index)}
                    onClick={() => {
                      if (!isEditing) pickSession(item.id)
                    }}
                  >
                    <span className="og-chat__switcher-icon" aria-hidden>
                      {item.busy ? (
                        <LoaderCircle className="og-btn__icon og-chat__spin" />
                      ) : item.waitingApproval ? (
                        <CircleHelp className="og-btn__icon og-chat__session-waiting" />
                      ) : (
                        <Bot className="og-btn__icon" />
                      )}
                    </span>

                    <div className="og-chat__switcher-main">
                      {isEditing ? (
                        <input
                          ref={renameRef}
                          type="text"
                          className="og-chat__rename-input"
                          value={editValue}
                          aria-label="Rename session"
                          data-testid="chat-session-rename-input"
                          onClick={(event) => event.stopPropagation()}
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
                        <div className="og-chat__switcher-line">
                          <span className="og-chat__switcher-title">{item.title}</span>
                          {relativeFolder && (
                            <span
                              className="og-chat__session-folder"
                              data-testid="chat-switcher-item-folder"
                              data-folder={relativeFolder}
                              data-tip={`Folder: ${relativeFolder}\n${item.cwd}`}
                            >
                              <Folder className="og-chat__session-folder-icon" aria-hidden />
                              <span className="og-chat__session-folder-name">{relativeFolder}</span>
                            </span>
                          )}
                          <span className="og-chat__switcher-sub">
                            {item.model?.name ? `${item.model.name} · ` : ''}
                            {item.detached?.branch ? `${item.detached.branch} · ` : ''}
                            {item.detached?.folder ? `${item.detached.folder} · ` : ''}
                            {formatSessionRelativeTime(item.updatedAt, now)}
                          </span>
                          {item.detached && <span className="og-chat__session-tag og-chat__session-tag--detached">Detached</span>}
                        </div>
                      )}
                    </div>

                    {!isEditing && (
                      <div className="og-chat__switcher-right" onClick={(event) => event.stopPropagation()}>
                        <span className="og-chat__switcher-date">{formatSessionDateBucket(item.updatedAt, now)}</span>
                        <button
                          type="button"
                          className="og-chat__row-btn"
                          aria-label="Rename session"
                          title="Rename session"
                          data-testid="chat-switcher-rename"
                          onClick={() => startRename(item)}
                        >
                          <Pencil aria-hidden />
                        </button>
                        {!item.detached && (
                          <button
                            type="button"
                            className="og-chat__row-btn"
                            aria-label={item.archived ? 'Unarchive session' : 'Archive session'}
                            title={item.archived ? 'Unarchive session' : 'Archive session'}
                            data-testid="chat-switcher-archive"
                            onClick={() => void onArchive(item.id, !item.archived)}
                          >
                            {item.archived ? <ArchiveRestore aria-hidden /> : <Check aria-hidden />}
                          </button>
                        )}
                        <button
                          type="button"
                          className="og-chat__row-btn"
                          aria-label={item.detached ? 'Fork to a live checkout' : 'Fork session'}
                          title={
                            item.busy
                              ? 'Stop the run to fork this session'
                              : item.detached
                                ? 'Fork to a live checkout'
                                : 'Fork session'
                          }
                          disabled={item.busy}
                          data-testid="chat-switcher-fork"
                          onClick={() => {
                            setOpen(false)
                            void onFork(item.id)
                          }}
                        >
                          <GitFork aria-hidden />
                        </button>
                        <button
                          type="button"
                          className="og-chat__row-btn og-chat__row-btn--danger"
                          aria-label="Delete session"
                          title="Delete session"
                          data-testid="chat-switcher-delete"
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

          <div className="og-chat__switcher-footer">
            <button
              type="button"
              className="og-chat__switcher-footer-btn"
              data-testid="chat-switcher-new"
              onClick={() => {
                setOpen(false)
                onNewSession()
              }}
            >
              <Plus className="og-btn__icon" aria-hidden />
              New session
            </button>
            {archivedCount > 0 && (
              <button
                type="button"
                className="og-chat__switcher-footer-btn"
                data-testid="chat-switcher-show-archived"
                onClick={() => setShowArchived((prev) => !prev)}
              >
                {showArchived ? 'Hide archived' : `Show archived (${archivedCount})`}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
