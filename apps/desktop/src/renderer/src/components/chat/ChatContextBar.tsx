/** Render-time filtered bar showing undelivered git attachments queued for the next message. */
import {
  CircleDot,
  FileCode,
  FileDiff,
  Folder,
  FolderTree,
  GitBranch,
  GitCommitHorizontal,
  Paperclip,
  Tag,
  Terminal,
  X,
} from 'lucide-react'
import { cx } from '@renderer/util/cx'
import {
  gitContextDetail,
  gitContextKey,
  gitContextLabel,
  type AgentGitContext,
  type AgentGitContextKind,
} from '@shared/agentChat'
import { unsentChatContext } from '@renderer/components/chat/chatContextDelivery'

/** Icon representing each git context attachment kind. */
export function gitContextIcon(kind: AgentGitContextKind) {
  switch (kind) {
    case 'commit':
      return GitCommitHorizontal
    case 'branch':
      return GitBranch
    case 'tag':
      return Tag
    case 'worktree':
      return FolderTree
    case 'file':
      return FileDiff
    case 'folder':
      return Folder
    case 'diff':
      return FileCode
    case 'terminal':
      return Terminal
    case 'issue':
      return CircleDot
  }
}

export interface ChatContextBarProps {
  items: readonly AgentGitContext[]
  sentKeys: readonly string[]
  onRemove: (key: string) => void
  onClear: () => void
}

/** Displays undelivered git attachments above the chat composer, hidden once delivered. */
export function ChatContextBar({ items, sentKeys, onRemove, onClear }: ChatContextBarProps) {
  const unsent = unsentChatContext(items, sentKeys)
  if (unsent.length === 0) return null

  return (
    <section className="og-chat__context" aria-label="Attachments" data-testid="chat-context">
      <div className="og-chat__context-head">
        <span className="og-chat__context-label">
          <Paperclip className="og-chat__context-pin" aria-hidden />
          Attachments
          <span className="og-chat__context-count">{unsent.length}</span>
        </span>
        {unsent.length > 1 && (
          <button type="button" className="og-chat__context-clear" onClick={onClear} data-testid="chat-context-clear">
            Clear
          </button>
        )}
      </div>
      <div className="og-chat__context-list">
        {unsent.map((item) => {
          const key = gitContextKey(item)
          const label = gitContextLabel(item)
          const Icon = gitContextIcon(item.kind)
          return (
            <span
              key={key}
              className={cx('og-chat__chip', 'og-chat__chip--git', `og-chat__chip--${item.kind}`)}
              data-testid="chat-context-chip"
              data-context-kind={item.kind}
              title={gitContextDetail(item)}
            >
              <Icon className="og-btn__icon" aria-hidden />
              <span className="og-chat__chip-name">{label}</span>
              <button type="button" className="og-chat__chip-remove" aria-label={`Remove ${label}`} onClick={() => onRemove(key)}>
                <X aria-hidden />
              </button>
            </span>
          )
        })}
      </div>
    </section>
  )
}
