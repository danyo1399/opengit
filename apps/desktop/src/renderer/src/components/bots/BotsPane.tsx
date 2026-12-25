/**
 * Right-side Bots pane: profile-scoped list of persistent AI assistants and
 * Teams/WhatsApp-style chat view with quote replies and shared transcript items.
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  BookOpen,
  BotMessageSquare,
  ChevronDown,
  Clock,
  CornerDownRight,
  EllipsisVertical,
  Eye,
  EyeOff,
  FileText,
  FolderOpen,
  Info,
  LoaderCircle,
  Minimize2,
  Paperclip,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Reply,
  Search,
  Send,
  Settings,
  Square,
  Trash2,
  X,
} from 'lucide-react'
import {
  formatSessionRelativeTime,
  transcriptItemKey,
  visibleBotTranscriptItems,
  type AgentModelInfo,
  type AgentTranscriptItem,
  type BotTranscriptProjection,
  type MessageQuote,
} from '@shared/agentChat'
import {
  botAvatarColor,
  botInitials,
  formatBotMessageTime,
  formatPinAttributionLabel,
  makeQuoteExcerpt,
  type BotAttachmentRecord,
  type BotMessagePin,
  type BotMessageSearchHit,
  type BotSummary,
} from '@shared/bots'
import {
  AI_REASONING_EFFORT_LABELS,
  clampReasoningEffort,
  modelReasoningLevels,
  modelRefKey,
  parseModelRefKey,
  validReasoningEffort,
} from '@shared/settings'
import { api, errorMessage } from '@renderer/api/client'
import { useApp } from '@renderer/state/appStore'
import { useBots } from '@renderer/state/botStore'
import { openContextMenu, openDropdown, type MenuItem } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { ImagePreviewModal, type ImagePreviewItem } from '@renderer/ui/ImagePreviewModal'
import { Banner, EmptyState } from '@renderer/ui/Misc'
import { MarkdownView } from '@renderer/components/code/MarkdownView'
import { ChatComposerGhost } from '@renderer/components/chat/ChatComposerGhost'
import { releasePendingAttachments, useFileAttachments } from '@renderer/components/chat/useFileAttachments'
import { useMessageHistoryRecall } from '@renderer/components/chat/useMessageHistoryRecall'
import { useTranscriptAutoScroll, type AutoScrollSnapshot } from '@renderer/components/chat/useTranscriptAutoScroll'
import {
  ApprovalItem,
  Attachments,
  CopyButton,
  ThinkingBlock,
  ToolItem,
  TranscriptActivity,
  activeTranscriptStatus,
} from '@renderer/components/chat/ChatTranscriptItems'
import { cx } from '@renderer/util/cx'
import { joinPath } from '@renderer/util/paths'
import { platform } from '@renderer/util/platform'
import { BotAttachmentsView } from './BotAttachmentsView'
import { BotKnowledgeView } from './BotKnowledgeView'
import { confirmDeleteBot, openCompactBotDialog, openCreateBotDialog, openEditBotDialog } from './botDialogs'
import '../../styles/agentChat.css'
import '../../styles/bots.css'

const SEARCH_DEBOUNCE_MS = 200
const EMPTY_PINS: BotMessagePin[] = []

function parseNumericMessageId(id: string | undefined): number | null {
  if (!id) return null
  const num = Number(id)
  return Number.isInteger(num) && num > 0 ? num : null
}

/** Split an excerpt into plain and matched segments for case-insensitive search term highlighting. */
export function highlightSearchExcerpt(
  excerpt: string,
  query: string,
): Array<{ text: string; match: boolean }> {
  if (!excerpt) return []
  const tokens: string[] = []
  const tokenPattern = /"([^"]+)"|(\S+)/g
  let m: RegExpExecArray | null
  while ((m = tokenPattern.exec(query)) !== null) {
    const raw = (m[1] ?? m[2] ?? '').trim()
    if (!raw || !/[\p{L}\p{N}]/u.test(raw)) continue
    tokens.push(raw)
  }
  if (tokens.length === 0) return [{ text: excerpt, match: false }]
  const unique = [...new Set(tokens)].sort((a, b) => b.length - a.length)
  const escaped = unique.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const regex = new RegExp(`(${escaped.join('|')})`, 'gi')
  const parts: Array<{ text: string; match: boolean }> = []
  let lastIndex = 0
  let hit: RegExpExecArray | null
  while ((hit = regex.exec(excerpt)) !== null) {
    if (hit.index > lastIndex) {
      parts.push({ text: excerpt.slice(lastIndex, hit.index), match: false })
    }
    if (hit[0]) {
      parts.push({ text: hit[0], match: true })
    }
    lastIndex = regex.lastIndex
  }
  if (lastIndex < excerpt.length) {
    parts.push({ text: excerpt.slice(lastIndex), match: false })
  }
  return parts.length > 0 ? parts : [{ text: excerpt, match: false }]
}

/** Circular initials avatar for a bot, with an optional busy/approval indicator badge. */
function BotAvatar({
  bot,
  size = 'md',
}: {
  bot: Pick<BotSummary, 'id' | 'name' | 'busy' | 'waitingApproval'>
  size?: 'sm' | 'md' | 'lg'
}) {
  return (
    <span
      className={cx('og-bot-avatar', `og-bot-avatar--${size}`)}
      style={{ '--og-bot-avatar-bg': botAvatarColor(bot.id) } as React.CSSProperties}
      aria-hidden
    >
      <span className="og-bot-avatar__initials">{botInitials(bot.name)}</span>
      {bot.busy && (
        <span className="og-bot-avatar__status og-bot-avatar__status--busy" data-testid="bot-working-indicator">
          <LoaderCircle className="og-chat__spin" />
        </span>
      )}
      {!bot.busy && bot.waitingApproval && (
        <span className="og-bot-avatar__status og-bot-avatar__status--waiting" data-testid="bot-waiting-indicator" />
      )}
    </span>
  )
}

function QuoteBlock({
  quote,
  botName,
  onJump,
}: {
  quote: MessageQuote
  botName: string
  onJump?: (messageId: string) => void
}) {
  const authorLabel = quote.author === 'user' ? 'You' : botName
  return (
    <button
      type="button"
      className="og-bots__quote-block"
      data-testid="bot-message-quote"
      data-quote-message-id={quote.messageId}
      data-quote-author={quote.author}
      onClick={() => onJump?.(quote.messageId)}
    >
      <span className="og-bots__quote-author">{authorLabel}</span>
      <span className="og-bots__quote-excerpt">{quote.excerpt}</span>
    </button>
  )
}

export const BotBubbleItem = memo(function BotBubbleItem({
  item,
  showThinking,
  botId,
  botName,
  botHomeDir,
  originBotName,
  pin,
  onTogglePin,
  onQuote,
  onJumpToMessage,
  onAnswerApproval,
  onPreviewImage,
  onOpenFile,
  onOpenFilePath,
  liveAttachmentIds,
  attachmentRecordsById,
  onInspectAttachment,
  highlighted,
}: {
  item: AgentTranscriptItem
  showThinking: boolean
  botId: string
  botName: string
  botHomeDir: string
  originBotName?: string
  pin?: BotMessagePin
  onTogglePin?: (messageId: number, pinned: boolean) => void
  onQuote: (quote: MessageQuote) => void
  onJumpToMessage: (messageId: string) => void
  onAnswerApproval: (requestId: string, answer: 'once' | 'always' | 'deny') => Promise<void>
  onPreviewImage: (items: ImagePreviewItem[], activeIndex: number) => void
  onOpenFile: (rel: string) => void
  onOpenFilePath?: (filePath: string) => void
  liveAttachmentIds?: ReadonlySet<string>
  attachmentRecordsById?: ReadonlyMap<string, BotAttachmentRecord>
  onInspectAttachment?: (attachmentId: string) => void
  highlighted: boolean
}) {
  const pinLabel = pin ? formatPinAttributionLabel(pin.pinnedBy) : null
  const isPinned = Boolean(pin)
  switch (item.kind) {
    case 'user': {
      const origin = item.origin
      if (origin?.kind === 'system') {
        const systemLabel = origin.label?.trim()
        return (
          <div
            className={cx('og-bots__row og-bots__row--origin-system', highlighted && 'og-bots__row--highlight')}
            data-testid="bot-message-system"
            data-origin="system"
            data-message-id={item.id ?? ''}
          >
            <div className="og-bots__bubble og-bots__bubble--origin-system selectable">
              <div className="og-bots__origin-header og-bots__origin-header--system" data-testid="bot-message-origin">
                <Info className="og-bots__origin-icon" aria-hidden />
                <span>{systemLabel ? `System · ${systemLabel}` : 'System'}</span>
              </div>
              {item.attachments?.length ? (
                <Attachments
                  items={item.attachments}
                  botId={botId}
                  onPreviewImage={onPreviewImage}
                  liveAttachmentIds={liveAttachmentIds}
                  attachmentRecordsById={attachmentRecordsById}
                  onInspectAttachment={onInspectAttachment}
                  onOpenFilePath={onOpenFilePath}
                />
              ) : null}
              {item.text && <div className="og-bots__bubble-text">{item.text}</div>}
              {item.at !== undefined && (
                <div className="og-bots__bubble-meta">
                  <time className="og-bots__timestamp" data-testid="bot-message-time">
                    {formatBotMessageTime(item.at)}
                  </time>
                </div>
              )}
              {item.text.trim() && (
                <div className="og-bots__bubble-actions">
                  <CopyButton text={item.text} className="og-bots__action-copy" testId="bot-copy-btn" />
                </div>
              )}
            </div>
          </div>
        )
      }

      if (origin?.kind === 'bot') {
        const senderName = originBotName ?? origin.botName ?? origin.botId
        const canQuote = Boolean(item.id && item.text.trim())
        const numericId = parseNumericMessageId(item.id)
        const canPin = Boolean(numericId && onTogglePin)
        return (
          <div
            className={cx('og-bots__row og-bots__row--origin-bot', highlighted && 'og-bots__row--highlight')}
            data-testid="bot-message-user"
            data-origin="bot"
            data-origin-bot-id={origin.botId}
            data-message-id={item.id ?? ''}
            data-pinned={isPinned ? 'true' : 'false'}
          >
            <span className="og-bots__origin-avatar" data-testid="bot-origin-avatar">
              <BotAvatar bot={{ id: origin.botId, name: senderName, busy: false, waitingApproval: false }} size="sm" />
            </span>
            <div
              className={cx('og-bots__bubble og-bots__bubble--origin-bot selectable', isPinned && 'og-bots__bubble--pinned')}
              style={{ '--og-origin-color': botAvatarColor(origin.botId) } as React.CSSProperties}
            >
              <div className="og-bots__origin-header" data-testid="bot-message-origin">
                <span>from {senderName}</span>
                {item.chain && <span className="og-bots__origin-hop">hop {item.chain.hops}</span>}
              </div>
              {item.quote && <QuoteBlock quote={item.quote} botName={botName} onJump={onJumpToMessage} />}
              {item.attachments?.length ? (
                <Attachments
                  items={item.attachments}
                  botId={botId}
                  onPreviewImage={onPreviewImage}
                  liveAttachmentIds={liveAttachmentIds}
                  attachmentRecordsById={attachmentRecordsById}
                  onInspectAttachment={onInspectAttachment}
                  onOpenFilePath={onOpenFilePath}
                />
              ) : null}
              {item.text && <div className="og-bots__bubble-text">{item.text}</div>}
              {(item.at !== undefined || pinLabel) && (
                <div className="og-bots__bubble-meta">
                  {pinLabel && pin && (
                    <span
                      className="og-bots__msg-pin-badge"
                      title={pinLabel}
                      data-tip={pinLabel}
                      aria-label={pinLabel}
                      data-testid="bot-message-pinned-indicator"
                      data-pinned-by-kind={pin.pinnedBy.kind}
                    >
                      <Pin className="og-bots__msg-pin-icon" aria-hidden />
                    </span>
                  )}
                  {item.at !== undefined && (
                    <time className="og-bots__timestamp" data-testid="bot-message-time">
                      {formatBotMessageTime(item.at)}
                    </time>
                  )}
                </div>
              )}
              {(canPin || canQuote || item.text.trim()) && (
                <div className="og-bots__bubble-actions">
                  {canPin && numericId !== null && (
                    <button
                      type="button"
                      className={cx('og-bots__action-btn', isPinned && 'og-bots__action-btn--active')}
                      aria-label={isPinned ? 'Unpin message' : 'Pin message'}
                      data-tip={isPinned ? 'Unpin message' : 'Pin message'}
                      data-testid="bot-pin-btn"
                      data-pinned={isPinned ? 'true' : 'false'}
                      onClick={() => onTogglePin!(numericId, !isPinned)}
                    >
                      {isPinned ? <PinOff className="og-btn__icon" aria-hidden /> : <Pin className="og-btn__icon" aria-hidden />}
                    </button>
                  )}
                  {canQuote && (
                    <button
                      type="button"
                      className="og-bots__action-btn"
                      aria-label="Quote message"
                      data-tip="Quote message"
                      data-testid="bot-quote-btn"
                      onClick={() =>
                        onQuote({
                          messageId: item.id!,
                          author: 'user',
                          excerpt: makeQuoteExcerpt(item.text),
                        })
                      }
                    >
                      <Reply className="og-btn__icon" aria-hidden />
                    </button>
                  )}
                  {item.text.trim() && <CopyButton text={item.text} className="og-bots__action-copy" testId="bot-copy-btn" />}
                </div>
              )}
            </div>
          </div>
        )
      }

      const canQuote = Boolean(item.id && item.text.trim())
      const numericId = parseNumericMessageId(item.id)
      const canPin = Boolean(numericId && onTogglePin)
      return (
        <div
          className={cx('og-bots__row og-bots__row--user', highlighted && 'og-bots__row--highlight')}
          data-testid="bot-message-user"
          data-origin="user"
          data-message-id={item.id ?? ''}
          data-pinned={isPinned ? 'true' : 'false'}
        >
          <div className={cx('og-bots__bubble og-bots__bubble--user selectable', isPinned && 'og-bots__bubble--pinned')}>
            {item.quote && <QuoteBlock quote={item.quote} botName={botName} onJump={onJumpToMessage} />}
            {item.attachments?.length ? (
              <Attachments
                items={item.attachments}
                botId={botId}
                onPreviewImage={onPreviewImage}
                liveAttachmentIds={liveAttachmentIds}
                attachmentRecordsById={attachmentRecordsById}
                onInspectAttachment={onInspectAttachment}
                onOpenFilePath={onOpenFilePath}
              />
            ) : null}
            {item.text && <div className="og-bots__bubble-text">{item.text}</div>}
            {(item.at !== undefined || pinLabel) && (
              <div className="og-bots__bubble-meta">
                {pinLabel && pin && (
                  <span
                    className="og-bots__msg-pin-badge"
                    title={pinLabel}
                    data-tip={pinLabel}
                    aria-label={pinLabel}
                    data-testid="bot-message-pinned-indicator"
                    data-pinned-by-kind={pin.pinnedBy.kind}
                  >
                    <Pin className="og-bots__msg-pin-icon" aria-hidden />
                  </span>
                )}
                {item.at !== undefined && (
                  <time className="og-bots__timestamp" data-testid="bot-message-time">
                    {formatBotMessageTime(item.at)}
                  </time>
                )}
              </div>
            )}
            {(canPin || canQuote || item.text.trim()) && (
              <div className="og-bots__bubble-actions">
                {canPin && numericId !== null && (
                  <button
                    type="button"
                    className={cx('og-bots__action-btn', isPinned && 'og-bots__action-btn--active')}
                    aria-label={isPinned ? 'Unpin message' : 'Pin message'}
                    data-tip={isPinned ? 'Unpin message' : 'Pin message'}
                    data-testid="bot-pin-btn"
                    data-pinned={isPinned ? 'true' : 'false'}
                    onClick={() => onTogglePin!(numericId, !isPinned)}
                  >
                    {isPinned ? <PinOff className="og-btn__icon" aria-hidden /> : <Pin className="og-btn__icon" aria-hidden />}
                  </button>
                )}
                {canQuote && (
                  <button
                    type="button"
                    className="og-bots__action-btn"
                    aria-label="Quote message"
                    data-tip="Quote message"
                    data-testid="bot-quote-btn"
                    onClick={() =>
                      onQuote({
                        messageId: item.id!,
                        author: 'user',
                        excerpt: makeQuoteExcerpt(item.text),
                      })
                    }
                  >
                    <Reply className="og-btn__icon" aria-hidden />
                  </button>
                )}
                {item.text.trim() && <CopyButton text={item.text} className="og-bots__action-copy" testId="bot-copy-btn" />}
              </div>
            )}
          </div>
        </div>
      )
    }
    case 'assistant': {
      const canQuote = Boolean(!item.streaming && item.id && item.text.trim())
      const numericId = !item.streaming ? parseNumericMessageId(item.id) : null
      const isTextAssistant = Boolean(item.text.trim() || item.error || item.attachments?.length)
      const canPin = Boolean(!item.streaming && numericId && isTextAssistant && onTogglePin)
      return (
        <div
          className={cx('og-bots__row og-bots__row--bot', highlighted && 'og-bots__row--highlight')}
          data-testid="bot-message-assistant"
          data-message-id={item.id ?? ''}
          data-pinned={isPinned ? 'true' : 'false'}
        >
          <BotAvatar bot={{ id: botId, name: botName, busy: false, waitingApproval: false }} size="sm" />
          <div className={cx('og-bots__bubble og-bots__bubble--bot selectable', isPinned && 'og-bots__bubble--pinned')}>
            {showThinking && <ThinkingBlock item={item} testIdPrefix="bot" />}
            {item.attachments?.length ? (
              <Attachments
                items={item.attachments}
                botId={botId}
                onPreviewImage={onPreviewImage}
                liveAttachmentIds={liveAttachmentIds}
                attachmentRecordsById={attachmentRecordsById}
                onInspectAttachment={onInspectAttachment}
                onOpenFilePath={onOpenFilePath}
              />
            ) : null}
            {item.text && (
              <MarkdownView
                source={item.text}
                path=""
                repoPath={botHomeDir}
                onOpenFile={onOpenFile}
                copyCodeBlocks
              />
            )}
            {item.error && <div className="og-chat__error selectable">{item.error}</div>}
            {!item.streaming && (item.at !== undefined || pinLabel) && (
              <div className="og-bots__bubble-meta">
                {pinLabel && pin && (
                  <span
                    className="og-bots__msg-pin-badge"
                    title={pinLabel}
                    data-tip={pinLabel}
                    aria-label={pinLabel}
                    data-testid="bot-message-pinned-indicator"
                    data-pinned-by-kind={pin.pinnedBy.kind}
                  >
                    <Pin className="og-bots__msg-pin-icon" aria-hidden />
                  </span>
                )}
                {item.at !== undefined && (
                  <time className="og-bots__timestamp" data-testid="bot-message-time">
                    {formatBotMessageTime(item.at)}
                  </time>
                )}
              </div>
            )}
            {!item.streaming && (canPin || canQuote || item.text.trim()) && (
              <div className="og-bots__bubble-actions">
                {canPin && numericId !== null && (
                  <button
                    type="button"
                    className={cx('og-bots__action-btn', isPinned && 'og-bots__action-btn--active')}
                    aria-label={isPinned ? 'Unpin message' : 'Pin message'}
                    data-tip={isPinned ? 'Unpin message' : 'Pin message'}
                    data-testid="bot-pin-btn"
                    data-pinned={isPinned ? 'true' : 'false'}
                    onClick={() => onTogglePin!(numericId, !isPinned)}
                  >
                    {isPinned ? <PinOff className="og-btn__icon" aria-hidden /> : <Pin className="og-btn__icon" aria-hidden />}
                  </button>
                )}
                {canQuote && (
                  <button
                    type="button"
                    className="og-bots__action-btn"
                    aria-label="Quote message"
                    data-tip="Quote message"
                    data-testid="bot-quote-btn"
                    onClick={() =>
                      onQuote({
                        messageId: item.id!,
                        author: 'bot',
                        excerpt: makeQuoteExcerpt(item.text),
                      })
                    }
                  >
                    <Reply className="og-btn__icon" aria-hidden />
                  </button>
                )}
                {item.text.trim() && <CopyButton text={item.text} className="og-bots__action-copy" testId="bot-copy-btn" />}
              </div>
            )}
          </div>
        </div>
      )
    }
    case 'tool':
      return <ToolItem item={item} actorLabel={botName} onAnswer={onAnswerApproval} testIdPrefix="bot" />
    case 'approval':
      return <ApprovalItem item={item} actorLabel={botName} onAnswer={onAnswerApproval} testIdPrefix="bot" />
    case 'notice':
      return (
        <div className={cx('og-chat__notice', item.tone === 'error' && 'og-chat__notice--error')} data-testid="bot-notice">
          {item.text}
        </div>
      )
  }
})

const EMPTY_BOT_PROJECTION: BotTranscriptProjection = { entries: [], hiddenCount: 0 }

function BotListView({ onClose }: { onClose: () => void }) {
  const bots = useBots((state) => state.bots)
  const loaded = useBots((state) => state.loaded)
  const error = useBots((state) => state.error)
  const degraded = useBots((state) => state.degraded)
  const { openBot, setBotPinned } = useBots.getState()
  const showPreferences = useApp((state) => state.showPreferences)
  const showActivity = useApp((state) => state.showActivity)

  const degradedTitle =
    degraded?.reason === 'newer-version'
      ? `Bots database requires a newer version of opengit${degraded.currentVersion ? ` (v${degraded.currentVersion})` : ''}`
      : 'Bots database is unavailable'
  const degradedHint =
    degraded?.reason === 'newer-version'
      ? 'The database file was left untouched on disk. Upgrade opengit to resume using Bots safely. Changes are disabled.'
      : 'Automatic recovery could not restore the Bots database. Changes are disabled until the issue is resolved.'

  const openBotContextMenu = (event: ReactMouseEvent, bot: BotSummary) => {
    event.preventDefault()
    const items: MenuItem[] = [
      { label: 'Open chat', onSelect: () => void openBot(bot.id) },
      ...(bot.parentBotId === null
        ? [
            {
              label: bot.pinned ? 'Unpin from top' : 'Pin to top',
              icon: bot.pinned ? <PinOff /> : <Pin />,
              onSelect: () => void setBotPinned(bot.id, !bot.pinned),
            },
          ]
        : []),
      {
        label: 'Compact now…',
        icon: <Minimize2 />,
        disabled: bot.busy || bot.compacting || !bot.piSessionFile,
        onSelect: () => void openCompactBotDialog(bot),
      },
      { label: 'Edit bot…', icon: <Pencil />, onSelect: () => void openEditBotDialog(bot) },
      { label: 'Show home folder', icon: <FolderOpen />, onSelect: () => void api.app.showItemInFolder(bot.homeDir) },
      { type: 'separator' },
      { label: 'Delete bot…', icon: <Trash2 />, danger: true, onSelect: () => void confirmDeleteBot(bot) },
    ]
    openContextMenu(event, items)
  }

  return (
    <div className="og-side og-side--right og-bots" data-testid="bots-pane">
      <header className="og-bots__header">
        <span className="og-bots__title">
          <BotMessageSquare className="og-btn__icon" aria-hidden />
          Bots
        </span>
        <div className="og-bots__header-actions">
          <Button
            size="sm"
            variant="primary"
            icon={Plus}
            disabled={Boolean(degraded)}
            onClick={() => void openCreateBotDialog()}
            data-testid="bots-new"
          >
            New bot
          </Button>
          <IconButton
            icon={Settings}
            label="AI settings"
            tip="Configure AI providers and models"
            size="sm"
            onClick={() => showPreferences('ai')}
            data-testid="bots-settings"
          />
          <IconButton icon={X} label="Close bots" tip="Close bots" size="sm" onClick={onClose} data-testid="bots-close" />
        </div>
      </header>

      <div className="og-bots__list-body">
        {degraded && (
          <Banner
            tone="danger"
            icon={AlertTriangle}
            testId="bots-degraded-banner"
            className="og-bots__degraded-banner"
            actions={
              <Button size="sm" onClick={() => showActivity()} data-testid="bots-degraded-activity">
                View Activity log
              </Button>
            }
          >
            <div className="og-bots__degraded-title">{degradedTitle}</div>
            <div className="og-bots__degraded-detail">{degraded.message}</div>
            <div className="og-bots__degraded-hint">{degradedHint}</div>
          </Banner>
        )}
        {error && <div className="og-chat__notice og-chat__notice--error">{error}</div>}
        {degraded ? null : !loaded ? (
          <EmptyState title="Loading bots…" />
        ) : bots.length === 0 ? (
          <EmptyState
            title="No bots yet"
            actions={
              <Button variant="primary" size="sm" icon={Plus} onClick={() => void openCreateBotDialog()} data-testid="bots-empty-new">
                New bot
              </Button>
            }
          >
            Create a persistent AI assistant for this profile. Each bot keeps its own bot profile, home folder, and conversation history.
          </EmptyState>
        ) : (
          <ul className="og-bots__list" data-testid="bots-list">
            {bots.map((bot) => {
              const preview = bot.compacting
                ? 'Compacting…'
                : bot.waitingApproval
                  ? 'Waiting for approval…'
                  : bot.busy
                    ? 'Working…'
                    : bot.lastMessage || 'No messages yet'
              const timestamp = bot.lastMessageAt ?? bot.createdAt
              const parentName = bot.parentBotId
                ? (bots.find((candidate) => candidate.id === bot.parentBotId)?.name ?? bot.parentBotId)
                : null
              return (
                <li
                  key={bot.id}
                  className={cx('og-bots__list-item', bot.pinned && 'og-bots__list-item--pinned')}
                  data-testid="bot-row"
                  data-bot-id={bot.id}
                  data-parent-bot-id={bot.parentBotId ?? ''}
                  data-pinned={bot.pinned ? 'true' : 'false'}
                  data-busy={bot.busy ? 'true' : 'false'}
                  data-unread={String(bot.unread)}
                  onContextMenu={(event) => openBotContextMenu(event, bot)}
                >
                  <button
                    type="button"
                    className={cx('og-bots__row-btn', bot.unread > 0 && 'og-bots__row-btn--unread')}
                    onClick={() => void openBot(bot.id)}
                  >
                    <BotAvatar bot={bot} size="md" />
                    <span className="og-bots__row-content">
                      <span className="og-bots__row-top">
                        <span className="og-bots__row-name-wrap">
                          {bot.pinned && (
                            <Pin className="og-bots__pin-indicator" aria-label="Pinned" data-testid="bot-pin-indicator" />
                          )}
                          <span className="og-bots__row-name">{bot.name}</span>
                        </span>
                        <span className="og-bots__row-time">{formatSessionRelativeTime(timestamp)}</span>
                      </span>
                      {parentName && (
                        <span className="og-bots__parent-tag" data-testid="bot-parent-badge">
                          Sub-bot of {parentName}
                        </span>
                      )}
                      <span className="og-bots__row-bottom">
                        <span className={cx('og-bots__row-preview', (bot.busy || bot.waitingApproval) && 'og-bots__row-preview--active')}>
                          {preview}
                        </span>
                        {bot.unread > 0 && (
                          <span
                            className="og-bots__unread-badge"
                            data-testid="bot-unread-badge"
                            aria-label={`${bot.unread} unread`}
                          >
                            {bot.unread > 99 ? '99+' : bot.unread}
                          </span>
                        )}
                      </span>
                    </span>
                  </button>
                  <div className="og-bots__row-hover-actions">
                    {bot.parentBotId === null && (
                      <IconButton
                        icon={bot.pinned ? PinOff : Pin}
                        label={bot.pinned ? `Unpin ${bot.name}` : `Pin ${bot.name}`}
                        tip={bot.pinned ? 'Unpin from top' : 'Pin to top'}
                        size="sm"
                        data-testid="bot-row-pin-btn"
                        onClick={(event) => {
                          event.stopPropagation()
                          void setBotPinned(bot.id, !bot.pinned)
                        }}
                      />
                    )}
                    <IconButton
                      icon={Pencil}
                      label={`Edit ${bot.name}`}
                      tip="Edit bot"
                      size="sm"
                      onClick={(event) => {
                        event.stopPropagation()
                        void openEditBotDialog(bot)
                      }}
                    />
                    <IconButton
                      icon={Trash2}
                      label={`Delete ${bot.name}`}
                      tip="Delete bot"
                      size="sm"
                      onClick={(event) => {
                        event.stopPropagation()
                        void confirmDeleteBot(bot)
                      }}
                    />
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </div>
  )
}

function BotChatView({ bot, onClose }: { bot: BotSummary; onClose: () => void }) {
  const allBots = useBots((state) => state.bots)
  const models = useBots((state) => state.models)
  const defaultModel = useBots((state) => state.defaultModel)
  const defaultReasoningEffort = useBots((state) => state.defaultReasoningEffort)
  const transcript = useBots((state) => state.transcripts[bot.id] ?? null)
  const botModel = useBots((state) => (bot.id in state.botModels ? state.botModels[bot.id] : bot.resolvedModel))
  const botReasoning = useBots((state) => state.botReasoningEfforts[bot.id])
  const loadingBotId = useBots((state) => state.loadingBotId)
  const pendingQuote = useBots((state) => state.pendingQuotes[bot.id] ?? null)
  const draft = useBots((state) => state.drafts[bot.id] ?? '')
  const storedAttachments = useBots((state) => state.attachmentsByBot[bot.id])
  const attachmentsLoaded = useBots((state) => Boolean(state.attachmentsLoadedByBot[bot.id]))
  const storedKnowledgeCount = useBots((state) => state.knowledgeByBot[bot.id]?.length ?? 0)
  const pinnedMessages = useBots((state) => state.pinsByBot[bot.id] ?? EMPTY_PINS)
  const pinsLoaded = useBots((state) => Boolean(state.pinsLoadedByBot[bot.id]))
  const {
    showList,
    sendPrompt,
    steerQueuedMessage,
    removeQueuedMessage,
    abortBot,
    setBotModel,
    setBotReasoningEffort,
    setBotShowThinkingAndTools,
    answerApproval,
    setPendingQuote,
    setDraft,
    loadBotPins,
    setMessagePinned,
  } = useBots.getState()
  const showPreferences = useApp((state) => state.showPreferences)

  const [highlightedId, setHighlightedId] = useState<string | null>(null)
  const [activeSubView, setActiveSubView] = useState<'chat' | 'attachments' | 'knowledge'>('chat')
  const [pendingJumpMessageId, setPendingJumpMessageId] = useState<string | null>(null)
  const [pinsPopoverOpen, setPinsPopoverOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchCommittedQuery, setSearchCommittedQuery] = useState('')
  const [searchResults, setSearchResults] = useState<BotMessageSearchHit[]>([])
  const [searchLoading, setSearchLoading] = useState(false)
  const [searchError, setSearchError] = useState<string | null>(null)
  const [searchActiveIndex, setSearchActiveIndex] = useState(0)
  const [imagePreview, setImagePreview] = useState<
    | { kind: 'pending'; key: number }
    | { kind: 'message'; items: ImagePreviewItem[]; index: number }
    | null
  >(null)
  const paneRef = useRef<HTMLDivElement>(null)
  const scrollerRef = useRef<HTMLDivElement>(null)
  const queuedListRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const pinsAnchorRef = useRef<HTMLDivElement>(null)
  const searchSeqRef = useRef(0)
  const highlightTimerRef = useRef<number | null>(null)
  const activeSubViewRef = useRef<'chat' | 'attachments' | 'knowledge'>('chat')
  activeSubViewRef.current = activeSubView
  const prevSubViewRef = useRef<'chat' | 'attachments' | 'knowledge'>('chat')
  const botIdRef = useRef(bot.id)
  botIdRef.current = bot.id
  const savedScrollRef = useRef<(AutoScrollSnapshot & { botId: string }) | null>(null)
  const {
    pinned,
    isPinned,
    scheduleScroll,
    scrollToBottom,
    restore: restoreScroll,
    handleScroll,
    handleWheel,
  } = useTranscriptAutoScroll(scrollerRef)

  const switchSubView = useCallback(
    (
      next:
        | 'chat'
        | 'attachments'
        | 'knowledge'
        | ((prev: 'chat' | 'attachments' | 'knowledge') => 'chat' | 'attachments' | 'knowledge'),
    ) => {
      const prev = activeSubViewRef.current
      const target = typeof next === 'function' ? next(prev) : next
      if (prev === 'chat' && target !== 'chat') {
        const el = scrollerRef.current
        if (el) {
          savedScrollRef.current = {
            botId: botIdRef.current,
            scrollTop: el.scrollTop,
            pinned: isPinned(),
          }
        }
      }
      if (target === prev) return
      activeSubViewRef.current = target
      setActiveSubView(target)
    },
    [isPinned],
  )

  const effectiveModel = botModel ?? defaultModel
  const fileAttachments = useFileAttachments({
    scopeKey: bot.id,
    disabled: !effectiveModel,
    onDetach: (removedKey, replacementPreviewKey) => {
      setImagePreview((prev) => {
        if (prev?.kind !== 'pending' || prev.key !== removedKey) return prev
        return replacementPreviewKey !== null ? { kind: 'pending', key: replacementPreviewKey } : null
      })
    },
    onClear: () => setImagePreview((prev) => (prev?.kind === 'pending' ? null : prev)),
  })
  const { attached, dropping, pickerRef, pendingPreviewItems, detach } = fileAttachments
  const liveAttachmentIds = useMemo(() => {
    if (!attachmentsLoaded) return undefined
    return new Set((storedAttachments ?? []).map((item) => item.id))
  }, [attachmentsLoaded, storedAttachments])
  const attachmentRecordsById = useMemo(() => {
    if (!attachmentsLoaded || !storedAttachments) return undefined
    return new Map(storedAttachments.map((item) => [item.id, item]))
  }, [attachmentsLoaded, storedAttachments])
  const storedAttachmentCount = storedAttachments?.length ?? 0

  useEffect(() => {
    savedScrollRef.current = null
    activeSubViewRef.current = 'chat'
    setActiveSubView('chat')
    setImagePreview(null)
    setPendingJumpMessageId(null)
    setPinsPopoverOpen(false)
    setSearchOpen(false)
    setSearchQuery('')
    setSearchCommittedQuery('')
    setSearchResults([])
    setSearchLoading(false)
    setSearchError(null)
    setSearchActiveIndex(0)
  }, [bot.id])

  useEffect(() => {
    if (!pinsLoaded && loadingBotId !== bot.id) {
      void loadBotPins(bot.id)
    }
  }, [bot.id, pinsLoaded, loadingBotId, loadBotPins])

  useEffect(() => {
    if (activeSubView !== 'chat') {
      setPinsPopoverOpen(false)
      setSearchOpen(false)
    }
  }, [activeSubView])

  useEffect(() => {
    if (!pinsPopoverOpen) return
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target
      if (target instanceof Node && pinsAnchorRef.current?.contains(target)) return
      setPinsPopoverOpen(false)
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setPinsPopoverOpen(false)
      }
    }
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [pinsPopoverOpen])

  useEffect(() => {
    if (!searchOpen) {
      searchSeqRef.current++
      setSearchLoading(false)
      return
    }
    const trimmed = searchQuery.trim()
    if (!trimmed) {
      searchSeqRef.current++
      setSearchLoading(false)
      setSearchCommittedQuery('')
      setSearchResults([])
      setSearchError(null)
      setSearchActiveIndex(0)
      return
    }
    const seq = ++searchSeqRef.current
    setSearchLoading(true)
    setSearchError(null)
    const timer = window.setTimeout(() => {
      void api.bots
        .searchMessages(bot.id, { query: trimmed, limit: 50 })
        .then((hits) => {
          if (searchSeqRef.current !== seq) return
          setSearchResults(hits)
          setSearchCommittedQuery(trimmed)
          setSearchLoading(false)
          setSearchError(null)
          setSearchActiveIndex(0)
        })
        .catch((cause) => {
          if (searchSeqRef.current !== seq) return
          setSearchResults([])
          setSearchCommittedQuery(trimmed)
          setSearchLoading(false)
          setSearchError(errorMessage(cause))
          setSearchActiveIndex(0)
        })
    }, SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [bot.id, searchOpen, searchQuery])

  useEffect(
    () => () => {
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current)
    },
    [],
  )

  const showThinkingAndTools = bot.settings.showThinkingAndTools
  const { entries: visibleItems, hiddenCount } = useMemo(
    () => (transcript ? visibleBotTranscriptItems(transcript.items, showThinkingAndTools) : EMPTY_BOT_PROJECTION),
    [transcript?.items, showThinkingAndTools],
  )
  const botNameById = useMemo(() => new Map(allBots.map((candidate) => [candidate.id, candidate.name])), [allBots])
  const pinByMessageId = useMemo(
    () => new Map(pinnedMessages.map((pin) => [pin.messageId, pin])),
    [pinnedMessages],
  )
  const transcriptItemById = useMemo(() => {
    const map = new Map<string, AgentTranscriptItem>()
    for (const item of transcript?.items ?? []) {
      if ((item.kind === 'user' || item.kind === 'assistant') && item.id) {
        map.set(item.id, item)
      }
    }
    return map
  }, [transcript?.items])

  const resolveMessageAuthor = useCallback(
    (messageId: number, role: 'user' | 'assistant' | 'system'): string => {
      if (role === 'assistant') return bot.name
      const item = transcriptItemById.get(String(messageId))
      if (item?.kind === 'user' && item.origin?.kind === 'bot') {
        return botNameById.get(item.origin.botId) ?? item.origin.botName ?? item.origin.botId
      }
      return 'You'
    },
    [bot.name, botNameById, transcriptItemById],
  )

  const handleTogglePin = useCallback(
    (messageId: number, pinned: boolean) => {
      void setMessagePinned(bot.id, messageId, pinned)
    },
    [bot.id, setMessagePinned],
  )

  const openChatSearch = useCallback(() => {
    switchSubView('chat')
    setPinsPopoverOpen(false)
    setSearchOpen(true)
    requestAnimationFrame(() => {
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    })
  }, [switchSubView])

  const closeChatSearch = useCallback(() => {
    setSearchOpen(false)
  }, [])

  const toggleChatSearch = useCallback(() => {
    if (searchOpen) {
      closeChatSearch()
    } else {
      openChatSearch()
    }
  }, [searchOpen, closeChatSearch, openChatSearch])

  const openPinnedPopover = useCallback(() => {
    switchSubView('chat')
    setSearchOpen(false)
    setPinsPopoverOpen(true)
  }, [switchSubView])

  useEffect(() => {
    scheduleScroll()
  }, [transcript, scheduleScroll])

  useEffect(() => {
    scheduleScroll({ checkIfUnpinned: true })
  }, [showThinkingAndTools, bot.id, scheduleScroll])

  const syncInputHeight = () => {
    const el = inputRef.current
    if (!el) return
    const style = getComputedStyle(el)
    const borderY = (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.borderBottomWidth) || 0)
    const parsedMax = parseFloat(style.maxHeight)
    const maxHeight = Number.isFinite(parsedMax) ? parsedMax : Number.POSITIVE_INFINITY
    el.style.height = 'auto'
    const contentHeight = el.scrollHeight + borderY
    const nextHeight = Math.min(contentHeight, maxHeight)
    el.style.height = `${nextHeight}px`
    el.style.overflowY = contentHeight > maxHeight + 1 ? 'auto' : 'hidden'
  }

  useLayoutEffect(() => {
    syncInputHeight()
  }, [draft, pendingQuote, attached.length])

  useLayoutEffect(() => {
    const prevSubView = prevSubViewRef.current
    prevSubViewRef.current = activeSubView
    if (prevSubView === 'chat' || activeSubView !== 'chat') return
    const saved = savedScrollRef.current
    savedScrollRef.current = null
    if (pendingJumpMessageId) return
    if (saved && saved.botId === bot.id) {
      restoreScroll({ scrollTop: saved.scrollTop, pinned: saved.pinned })
    } else {
      scrollToBottom()
    }
  }, [activeSubView, bot.id, pendingJumpMessageId, restoreScroll, scrollToBottom])

  useEffect(() => {
    if (!pendingJumpMessageId || activeSubView !== 'chat') return
    const frame = requestAnimationFrame(() => {
      jumpToMessage(pendingJumpMessageId)
      setPendingJumpMessageId(null)
    })
    return () => cancelAnimationFrame(frame)
  }, [pendingJumpMessageId, activeSubView])

  useEffect(() => {
    requestAnimationFrame(() => inputRef.current?.focus())
  }, [bot.id])

  const handleQuote = useCallback(
    (quote: MessageQuote) => {
      setPendingQuote(bot.id, quote)
      requestAnimationFrame(() => inputRef.current?.focus())
    },
    [bot.id, setPendingQuote],
  )

  const jumpToMessage = useCallback((messageId: string) => {
    const container = scrollerRef.current
    if (!container) return
    const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(messageId) : messageId.replace(/"/g, '\\"')
    const target = container.querySelector<HTMLElement>(`[data-message-id="${escaped}"]`)
    if (!target) return
    target.scrollIntoView({ behavior: 'smooth', block: 'center' })
    setHighlightedId(messageId)
    if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current)
    highlightTimerRef.current = window.setTimeout(() => setHighlightedId(null), 1500)
  }, [])

  const jumpToMessageFromOverlay = useCallback(
    (messageId: number) => {
      const targetId = String(messageId)
      setPinsPopoverOpen(false)
      setSearchOpen(false)
      if (activeSubViewRef.current !== 'chat') {
        savedScrollRef.current = null
        switchSubView('chat')
        setPendingJumpMessageId(targetId)
      } else {
        jumpToMessage(targetId)
      }
    },
    [jumpToMessage, switchSubView],
  )

  const openMessageImagePreview = useCallback(
    (items: ImagePreviewItem[], index: number) => setImagePreview({ kind: 'message', items, index }),
    [],
  )

  const handleInspectAttachment = useCallback(() => switchSubView('attachments'), [switchSubView])

  const handleOpenBotFile = useCallback(
    (rel: string) => {
      void api.app.openPath(joinPath(bot.homeDir, rel))
    },
    [bot.homeDir],
  )

  const handleOpenAbsolutePath = useCallback((filePath: string) => {
    void api.app.openPath(filePath)
  }, [])

  const openTranscriptContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    const selected = window.getSelection()?.toString() ?? ''
    const rowEl = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-message-id]') : null
    const messageId = rowEl?.dataset.messageId ?? ''
    const isUser = rowEl?.dataset.testid === 'bot-message-user'
    const isBot = rowEl?.dataset.testid === 'bot-message-assistant'
    const matchedItem =
      messageId && transcript
        ? transcript.items.find(
            (item): item is Extract<AgentTranscriptItem, { kind: 'user' | 'assistant' }> =>
              (item.kind === 'user' || item.kind === 'assistant') && item.id === messageId,
          )
        : undefined
    const messageText = matchedItem?.text.trim() ?? ''
    const numericId = parseNumericMessageId(messageId)
    const isPinnable = Boolean(
      numericId &&
        matchedItem &&
        ((isUser && matchedItem.kind === 'user' && matchedItem.origin?.kind !== 'system') ||
          (isBot && matchedItem.kind === 'assistant' && !matchedItem.streaming && (matchedItem.text.trim() || matchedItem.error))),
    )
    if (!selected && !messageText && !isPinnable) return
    const items: MenuItem[] = [{ label: 'Copy', disabled: !selected, onSelect: () => void navigator.clipboard.writeText(selected) }]
    if (messageText) {
      items.push({ label: 'Copy message', onSelect: () => void navigator.clipboard.writeText(messageText) })
      if ((isUser || isBot) && messageId) {
        items.push({
          label: 'Quote message',
          icon: <Reply />,
          onSelect: () =>
            handleQuote({
              messageId,
              author: isUser ? 'user' : 'bot',
              excerpt: makeQuoteExcerpt(messageText),
            }),
        })
      }
    }
    if (isPinnable && numericId !== null) {
      const currentlyPinned = pinByMessageId.has(numericId)
      items.push({
        label: currentlyPinned ? 'Unpin message' : 'Pin message',
        icon: currentlyPinned ? <PinOff /> : <Pin />,
        onSelect: () => handleTogglePin(numericId, !currentlyPinned),
      })
    }
    openContextMenu(event, items)
  }

  const supportedEfforts = modelReasoningLevels(effectiveModel)
  const activeReasoning = clampReasoningEffort(
    botReasoning ?? bot.reasoningEffort ?? defaultReasoningEffort,
    supportedEfforts,
  )
  const recall = useMessageHistoryRecall({
    transcript,
    scopeKey: bot.id,
    value: draft,
    onAccept: (text) => setDraft(bot.id, text),
    textareaRef: inputRef,
    disabled: !effectiveModel,
    includeQueued: false,
  })
  const busy = Boolean(transcript?.busy || bot.busy || bot.compacting)
  const queuedMessages = transcript?.queued ?? []
  useLayoutEffect(() => {
    const el = queuedListRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [queuedMessages.length])
  const activity = activeTranscriptStatus(transcript, { hideThinkingAndTools: !showThinkingAndTools })
  const imagesUnsupported = Boolean(effectiveModel && !effectiveModel.images && fileAttachments.hasImages)
  const canSend = Boolean(
    effectiveModel && !recall.isActive && (draft.trim() || attached.length > 0) && !imagesUnsupported,
  )
  const canCompact = Boolean(!busy && effectiveModel && (bot.piSessionFile || (transcript && transcript.items.length > 0)))
  const paste = fileAttachments.createPasteHandler(inputRef)
  const activePendingPreviewIndex =
    imagePreview?.kind === 'pending'
      ? pendingPreviewItems.findIndex((item) => Number(item.key) === imagePreview.key)
      : -1

  const openBotHeaderMenu = (event: ReactMouseEvent<HTMLButtonElement>) => {
    const items: MenuItem[] = [
      {
        label: `Pinned messages (${pinnedMessages.length})`,
        icon: <Pin />,
        onSelect: () => openPinnedPopover(),
      },
      {
        label: storedAttachmentCount > 0 ? `Attachments (${storedAttachmentCount})` : 'Attachments',
        icon: <Paperclip />,
        checked: activeSubView === 'attachments',
        onSelect: () => switchSubView((prev) => (prev === 'attachments' ? 'chat' : 'attachments')),
      },
      {
        label: storedKnowledgeCount > 0 ? `Knowledge (${storedKnowledgeCount})` : 'Knowledge',
        icon: <BookOpen />,
        checked: activeSubView === 'knowledge',
        onSelect: () => switchSubView((prev) => (prev === 'knowledge' ? 'chat' : 'knowledge')),
      },
      {
        label: !showThinkingAndTools && hiddenCount > 0 ? `Show thinking & tool calls (${hiddenCount})` : 'Show thinking & tool calls',
        icon: showThinkingAndTools ? <Eye /> : <EyeOff />,
        checked: showThinkingAndTools,
        onSelect: () => void setBotShowThinkingAndTools(bot.id, !showThinkingAndTools),
      },
      { type: 'separator' },
      {
        label: 'Compact now…',
        icon: <Minimize2 />,
        disabled: !canCompact,
        onSelect: () => void openCompactBotDialog(bot),
      },
      { label: 'Edit bot…', icon: <Pencil />, onSelect: () => void openEditBotDialog(bot) },
      { label: 'Show home folder', icon: <FolderOpen />, onSelect: () => void api.app.showItemInFolder(bot.homeDir) },
      { type: 'separator' },
      { label: 'Delete bot…', icon: <Trash2 />, danger: true, onSelect: () => void confirmDeleteBot(bot) },
    ]
    openDropdown(event.currentTarget, items)
  }

  const providers = new Map<string, { label: string; models: AgentModelInfo[] }>()
  for (const model of models) {
    const group = providers.get(model.provider) ?? { label: model.providerName || model.provider, models: [] }
    group.models.push(model)
    providers.set(model.provider, group)
  }
  const selectedModelValue = bot.model ? modelRefKey(bot.model) : ''
  const overrideMissingFromList = Boolean(
    bot.model && !models.some((m) => m.provider === bot.model!.provider && m.id === bot.model!.id),
  )

  const handleSend = () => {
    if (!canSend) return
    recall.dismiss()
    const sendScopeVersion = fileAttachments.getScopeVersion()
    const sendingFiles = fileAttachments.takeForSend()
    setImagePreview((prev) => (prev?.kind === 'pending' ? null : prev))
    scrollToBottom()
    const sentText = draft
    void sendPrompt(
      bot.id,
      sentText,
      sendingFiles.length > 0 ? sendingFiles.map((item) => item.attachment) : undefined,
    ).then((ok) => {
      if (ok) releasePendingAttachments(sendingFiles)
      else fileAttachments.restore(sendingFiles, sendScopeVersion)
    })
  }

  const handlePaneKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return
    if (
      activeSubView === 'chat' &&
      (event.metaKey || event.ctrlKey) &&
      !event.altKey &&
      !event.shiftKey &&
      event.key.toLowerCase() === 'f'
    ) {
      event.preventDefault()
      event.stopPropagation()
      openChatSearch()
      return
    }
    if (event.key === 'Escape') {
      if (searchOpen) {
        event.preventDefault()
        event.stopPropagation()
        closeChatSearch()
        return
      }
      if (pinsPopoverOpen) {
        event.preventDefault()
        event.stopPropagation()
        setPinsPopoverOpen(false)
      }
    }
  }

  return (
    <div
      ref={paneRef}
      className="og-side og-side--right og-bots"
      data-testid="bots-pane"
      tabIndex={-1}
      onKeyDown={handlePaneKeyDown}
    >
      <header className="og-bots__header">
        <IconButton
          icon={ArrowLeft}
          label="Back to bots"
          tip="Back to bots list"
          size="sm"
          onClick={showList}
          data-testid="bot-back"
        />
        <BotAvatar bot={bot} size="sm" />
        <span className="og-bots__title" data-testid="bot-chat-title">
          {bot.name}
        </span>
        <div className="og-bots__header-actions">
          <IconButton
            icon={Search}
            label="Search messages"
            tip={platform() === 'darwin' ? 'Search messages (⌘F)' : 'Search messages (Ctrl+F)'}
            size="sm"
            active={searchOpen}
            aria-pressed={searchOpen}
            onClick={toggleChatSearch}
            data-testid="bot-search-toggle"
          />
          <IconButton
            icon={Paperclip}
            label={storedAttachmentCount > 0 ? `Attachments (${storedAttachmentCount})` : 'Attachments'}
            tip={storedAttachmentCount > 0 ? `Attachments (${storedAttachmentCount})` : 'View stored attachments'}
            size="sm"
            active={activeSubView === 'attachments'}
            aria-pressed={activeSubView === 'attachments'}
            onClick={() => switchSubView((prev) => (prev === 'attachments' ? 'chat' : 'attachments'))}
            data-testid="bot-attachments-toggle"
          />
          <IconButton
            icon={BookOpen}
            label={storedKnowledgeCount > 0 ? `Knowledge (${storedKnowledgeCount})` : 'Knowledge'}
            tip={storedKnowledgeCount > 0 ? `Knowledge (${storedKnowledgeCount})` : 'View knowledge (rules and skills)'}
            size="sm"
            active={activeSubView === 'knowledge'}
            aria-pressed={activeSubView === 'knowledge'}
            onClick={() => switchSubView((prev) => (prev === 'knowledge' ? 'chat' : 'knowledge'))}
            data-testid="bot-knowledge-toggle"
          />
          <IconButton
            icon={showThinkingAndTools ? Eye : EyeOff}
            label="Show thinking & tool calls"
            tip={
              showThinkingAndTools
                ? 'Hide thinking & tool calls'
                : hiddenCount > 0
                  ? `Show thinking & tool calls (${hiddenCount} hidden)`
                  : 'Show thinking & tool calls'
            }
            size="sm"
            active={showThinkingAndTools}
            aria-pressed={showThinkingAndTools}
            onClick={() => void setBotShowThinkingAndTools(bot.id, !showThinkingAndTools)}
            data-testid="bot-toggle-traces"
          />
          <IconButton
            icon={EllipsisVertical}
            label="Bot menu"
            tip="Bot actions (compact conversation, edit, delete)"
            size="sm"
            onClick={openBotHeaderMenu}
            data-testid="bot-menu"
          />
          <IconButton
            icon={Pencil}
            label="Edit bot"
            tip="Edit bot name, profile, or model"
            size="sm"
            onClick={() => void openEditBotDialog(bot)}
            data-testid="bot-edit"
          />
          <IconButton
            icon={FolderOpen}
            label="Show bot home folder"
            tip={`Show home folder\n${bot.homeDir}`}
            size="sm"
            onClick={() => void api.app.showItemInFolder(bot.homeDir)}
            data-testid="bot-open-folder"
          />
          <IconButton
            icon={Trash2}
            label="Delete bot"
            tip="Delete bot"
            size="sm"
            onClick={() => void confirmDeleteBot(bot)}
            data-testid="bot-delete"
          />
          <IconButton icon={X} label="Close bots" tip="Close bots" size="sm" onClick={onClose} data-testid="bots-close" />
        </div>
      </header>

      <div className="og-chat__controls">
        <select
          className="og-chat__model"
          aria-label="Bot model"
          data-testid="bot-model"
          value={selectedModelValue}
          disabled={busy || models.length === 0}
          onChange={(event) => {
            const raw = event.target.value
            void setBotModel(bot.id, raw ? parseModelRefKey(raw) : null)
          }}
        >
          <option value="">
            {defaultModel ? `App default (${defaultModel.name})` : 'No model configured'}
          </option>
          {overrideMissingFromList && bot.model && (
            <option value={modelRefKey(bot.model)}>
              {`${bot.model.provider}/${bot.model.id} (unavailable)`}
            </option>
          )}
          {[...providers].map(([providerId, group]) => (
            <optgroup key={providerId} label={group.label}>
              {group.models.map((model) => (
                <option key={modelRefKey(model)} value={modelRefKey(model)}>
                  {model.name}
                </option>
              ))}
            </optgroup>
          ))}
        </select>

        {effectiveModel?.reasoning && (
          <select
            className="og-chat__reasoning"
            aria-label="Bot reasoning effort"
            data-testid="bot-reasoning"
            data-tip="Reasoning effort for this bot"
            value={activeReasoning}
            disabled={busy || supportedEfforts.length <= 1}
            onChange={(event) => {
              const next = validReasoningEffort(event.target.value)
              if (next) void setBotReasoningEffort(bot.id, next)
            }}
          >
            {supportedEfforts.map((level) => (
              <option key={level} value={level}>
                {`Reasoning: ${AI_REASONING_EFFORT_LABELS[level]}`}
              </option>
            ))}
          </select>
        )}
      </div>

      {activeSubView === 'attachments' ? (
        <BotAttachmentsView
          bot={bot}
          onBack={() => switchSubView('chat')}
          onJumpToMessage={(messageId) => {
            savedScrollRef.current = null
            switchSubView('chat')
            setPendingJumpMessageId(String(messageId))
          }}
          onPreviewImage={(item) => setImagePreview({ kind: 'message', items: [item], index: 0 })}
        />
      ) : activeSubView === 'knowledge' ? (
        <BotKnowledgeView
          bot={bot}
          onBack={() => switchSubView('chat')}
          onJumpToMessage={(messageId) => {
            savedScrollRef.current = null
            switchSubView('chat')
            setPendingJumpMessageId(String(messageId))
          }}
        />
      ) : (
      <div className="og-chat__body">
        {searchOpen && (
          <section className="og-bots__search-panel" aria-label="Search messages" data-testid="bot-search-panel">
            <div className="og-bots__search-bar">
              <Search className="og-bots__search-icon" aria-hidden />
              <input
                ref={searchInputRef}
                type="text"
                className="og-bots__search-input"
                placeholder={`Search messages with ${bot.name}…`}
                aria-label="Search chat messages"
                data-testid="bot-search-input"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    event.stopPropagation()
                    closeChatSearch()
                    return
                  }
                  if (event.key === 'ArrowDown' && searchResults.length > 0) {
                    event.preventDefault()
                    setSearchActiveIndex((prev) => (prev + 1) % searchResults.length)
                    return
                  }
                  if (event.key === 'ArrowUp' && searchResults.length > 0) {
                    event.preventDefault()
                    setSearchActiveIndex((prev) => (prev - 1 + searchResults.length) % searchResults.length)
                    return
                  }
                  if (event.key === 'Enter' && searchResults.length > 0) {
                    event.preventDefault()
                    const target = searchResults[searchActiveIndex] ?? searchResults[0]
                    if (target) jumpToMessageFromOverlay(target.id)
                  }
                }}
              />
              {searchQuery && (
                <button
                  type="button"
                  className="og-bots__search-clear"
                  aria-label="Clear search"
                  data-testid="bot-search-clear"
                  onClick={() => {
                    setSearchQuery('')
                    searchInputRef.current?.focus()
                  }}
                >
                  <X aria-hidden />
                </button>
              )}
              <IconButton
                icon={X}
                label="Close search"
                tip="Close search (Esc)"
                size="sm"
                onClick={closeChatSearch}
                data-testid="bot-search-close"
              />
            </div>

            <div className="og-bots__search-body">
              {!searchQuery.trim() ? (
                <div className="og-bots__search-status" data-testid="bot-search-idle">
                  Type keywords to search persisted messages in this chat.
                </div>
              ) : searchLoading ? (
                <div className="og-bots__search-status" data-testid="bot-search-loading">
                  <LoaderCircle className="og-chat__spin og-bots__search-spinner" aria-hidden />
                  <span>Searching…</span>
                </div>
              ) : searchError ? (
                <div className="og-bots__search-status og-bots__search-status--error" data-testid="bot-search-error">
                  {searchError}
                </div>
              ) : searchCommittedQuery && searchResults.length === 0 ? (
                <div className="og-bots__search-status" data-testid="bot-search-empty">
                  No messages match &ldquo;{searchCommittedQuery}&rdquo;
                </div>
              ) : searchResults.length > 0 ? (
                <ul className="og-bots__search-results" role="listbox" data-testid="bot-search-results">
                  {searchResults.map((hit, index) => {
                    const authorLabel = resolveMessageAuthor(hit.id, hit.role)
                    const hitPin = pinByMessageId.get(hit.id)
                    const active = index === searchActiveIndex
                    const parts = highlightSearchExcerpt(hit.excerpt, searchCommittedQuery || searchQuery)
                    return (
                      <li key={hit.id} role="option" aria-selected={active}>
                        <button
                          type="button"
                          className={cx('og-bots__search-result', active && 'og-bots__search-result--active')}
                          data-testid="bot-search-result"
                          data-message-id={String(hit.id)}
                          data-active={active ? 'true' : 'false'}
                          onMouseEnter={() => setSearchActiveIndex(index)}
                          onClick={() => jumpToMessageFromOverlay(hit.id)}
                        >
                          <span className="og-bots__search-result-meta">
                            <span className="og-bots__search-result-author">{authorLabel}</span>
                            <span className="og-bots__search-result-right">
                              {hitPin && (
                                <Pin
                                  className="og-bots__search-result-pin"
                                  aria-label={formatPinAttributionLabel(hitPin.pinnedBy)}
                                  data-testid="bot-search-result-pin"
                                />
                              )}
                              <time className="og-bots__search-result-time">{formatBotMessageTime(hit.at)}</time>
                            </span>
                          </span>
                          <span className="og-bots__search-result-excerpt">
                            {parts.map((part, partIdx) =>
                              part.match ? (
                                <mark key={partIdx} className="og-bots__search-mark">
                                  {part.text}
                                </mark>
                              ) : (
                                <span key={partIdx}>{part.text}</span>
                              ),
                            )}
                          </span>
                        </button>
                      </li>
                    )
                  })}
                </ul>
              ) : null}
            </div>
          </section>
        )}

        {(pinnedMessages.length > 0 || pinsPopoverOpen) && (
          <div ref={pinsAnchorRef} className="og-bots__pinned-anchor">
            {pinnedMessages.length > 0 && (
              <button
                type="button"
                className={cx('og-bots__pinned-bar', pinsPopoverOpen && 'og-bots__pinned-bar--open')}
                aria-expanded={pinsPopoverOpen}
                data-testid="bot-pinned-bar"
                onClick={() => setPinsPopoverOpen((prev) => !prev)}
              >
                <Pin className="og-bots__pinned-bar-icon" aria-hidden />
                <span className="og-bots__pinned-bar-count" data-testid="bot-pinned-count">
                  {pinnedMessages.length}
                </span>
                <span className="og-bots__pinned-bar-excerpt" data-testid="bot-pinned-bar-excerpt">
                  {pinnedMessages[0].excerpt || 'Pinned message'}
                </span>
                <ChevronDown
                  className={cx('og-bots__pinned-bar-chevron', pinsPopoverOpen && 'og-bots__pinned-bar-chevron--open')}
                  aria-hidden
                />
              </button>
            )}

            {pinsPopoverOpen && (
              <div
                className="og-bots__pinned-popover"
                role="dialog"
                aria-label="Pinned messages"
                data-testid="bot-pinned-popover"
              >
                <div className="og-bots__pinned-popover-head">
                  <span className="og-bots__pinned-popover-title">
                    <Pin className="og-bots__pinned-bar-icon" aria-hidden />
                    Pinned messages ({pinnedMessages.length})
                  </span>
                  <IconButton
                    icon={X}
                    label="Close pinned messages"
                    tip="Close (Esc)"
                    size="sm"
                    onClick={() => setPinsPopoverOpen(false)}
                    data-testid="bot-pinned-popover-close"
                  />
                </div>
                {pinnedMessages.length === 0 ? (
                  <div className="og-bots__pinned-empty" data-testid="bot-pinned-empty">
                    No pinned messages yet.
                  </div>
                ) : (
                  <ul className="og-bots__pinned-list" data-testid="bot-pinned-list">
                    {pinnedMessages.map((pin) => {
                      const authorLabel = resolveMessageAuthor(pin.messageId, pin.role)
                      const attributionLabel = formatPinAttributionLabel(pin.pinnedBy)
                      return (
                        <li
                          key={pin.messageId}
                          className="og-bots__pinned-item"
                          data-testid="bot-pinned-item"
                          data-message-id={String(pin.messageId)}
                        >
                          <button
                            type="button"
                            className="og-bots__pinned-item-main"
                            data-testid="bot-pinned-item-jump"
                            onClick={() => jumpToMessageFromOverlay(pin.messageId)}
                          >
                            <span className="og-bots__pinned-item-top">
                              <span className="og-bots__pinned-item-author">{authorLabel}</span>
                              <time className="og-bots__pinned-item-time">{formatBotMessageTime(pin.at)}</time>
                            </span>
                            <span className="og-bots__pinned-item-excerpt">{pin.excerpt || '(no text)'}</span>
                            <span
                              className="og-bots__pinned-item-attribution"
                              data-testid="bot-pinned-item-attribution"
                            >
                              {attributionLabel}
                            </span>
                          </button>
                          <IconButton
                            icon={PinOff}
                            label="Unpin message"
                            tip="Unpin message"
                            size="sm"
                            onClick={() => handleTogglePin(pin.messageId, false)}
                            data-testid="bot-pinned-item-unpin"
                          />
                        </li>
                      )
                    })}
                  </ul>
                )}
              </div>
            )}
          </div>
        )}

        <div className="og-chat__transcript-wrap">
          <div
            ref={scrollerRef}
            className="og-chat__transcript og-bots__transcript"
            data-testid="bot-transcript"
            onScroll={handleScroll}
            onWheel={(event) => handleWheel(event.deltaY)}
            onContextMenu={openTranscriptContextMenu}
          >
            {loadingBotId === bot.id && !transcript ? (
              <EmptyState title={`Opening ${bot.name}…`} />
            ) : !effectiveModel && (!transcript || transcript.items.length === 0) ? (
              <EmptyState
                title="No AI model configured"
                actions={
                  <Button variant="primary" size="sm" onClick={() => showPreferences('ai')} data-testid="bots-configure-ai">
                    Configure AI…
                  </Button>
                }
              >
                Add an AI provider and model in Preferences to start chatting with {bot.name}.
              </EmptyState>
            ) : !transcript || transcript.items.length === 0 ? (
              <div className="og-bots__intro">
                <BotAvatar bot={bot} size="lg" />
                <div className="og-bots__intro-name">{bot.name}</div>
                {bot.parentBotId && (
                  <span className="og-bots__parent-tag" data-testid="bot-intro-parent">
                    Sub-bot of {allBots.find((candidate) => candidate.id === bot.parentBotId)?.name ?? bot.parentBotId}
                  </span>
                )}
                {bot.profile.trim() && (
                  <p className="og-bots__intro-profile">{bot.profile.trim()}</p>
                )}
                <p className="og-bots__intro-hint">
                  Send a message to start this conversation. Home folder: <code>{bot.homeDir}</code>
                </p>
              </div>
            ) : null}

            {visibleItems.map(({ item, index, showThinking }) => {
              const hasAttachments =
                (item.kind === 'user' || item.kind === 'assistant') && Boolean(item.attachments?.length)
              const originBotName =
                item.kind === 'user' && item.origin?.kind === 'bot'
                  ? (botNameById.get(item.origin.botId) ?? item.origin.botName ?? item.origin.botId)
                  : undefined
              const highlighted = Boolean(
                (item.kind === 'user' || item.kind === 'assistant') && item.id && highlightedId === item.id,
              )
              const numericMessageId =
                item.kind === 'user' || item.kind === 'assistant' ? parseNumericMessageId(item.id) : null
              const pin = numericMessageId !== null ? pinByMessageId.get(numericMessageId) : undefined
              return (
                <BotBubbleItem
                  key={`${bot.id}:${transcriptItemKey(item, index)}`}
                  item={item}
                  showThinking={showThinking}
                  botId={bot.id}
                  botName={bot.name}
                  botHomeDir={bot.homeDir}
                  originBotName={originBotName}
                  pin={pin}
                  onTogglePin={handleTogglePin}
                  onQuote={handleQuote}
                  onJumpToMessage={jumpToMessage}
                  onAnswerApproval={answerApproval}
                  onPreviewImage={openMessageImagePreview}
                  onOpenFile={handleOpenBotFile}
                  onOpenFilePath={handleOpenAbsolutePath}
                  liveAttachmentIds={hasAttachments ? liveAttachmentIds : undefined}
                  attachmentRecordsById={hasAttachments ? attachmentRecordsById : undefined}
                  onInspectAttachment={hasAttachments ? handleInspectAttachment : undefined}
                  highlighted={highlighted}
                />
              )
            })}

            {activity ? (
              <TranscriptActivity label={activity.label} since={activity.since} testIdPrefix="bot" />
            ) : bot.compacting ? (
              <TranscriptActivity label="Compacting…" testIdPrefix="bot" />
            ) : null}
          </div>

          {!pinned && (
            <button
              type="button"
              className="og-chat__jump"
              aria-label="Scroll to latest"
              title="Scroll to latest"
              data-testid="bot-scroll-bottom"
              onClick={scrollToBottom}
            >
              <ArrowDown className="og-btn__icon" aria-hidden />
            </button>
          )}
        </div>

        {queuedMessages.length > 0 && (
          <section className="og-chat__queued" aria-label="Queued messages" data-testid="bot-queued">
            <div className="og-chat__queued-head">
              <span className="og-chat__queued-label">
                <Clock className="og-chat__queued-icon" aria-hidden />
                Queued
                <span className="og-chat__queued-count">{queuedMessages.length}</span>
              </span>
            </div>
            <div ref={queuedListRef} className="og-chat__queued-list">
              {queuedMessages.map((item) => (
                <div
                  key={item.id}
                  className={cx('og-chat__queued-item', item.steering && 'og-chat__queued-item--steering')}
                  data-testid="bot-queued-item"
                  data-steering={item.steering ? 'true' : 'false'}
                >
                  <div className="og-chat__queued-content">
                    {item.attachments?.length ? (
                      <Attachments
                        items={item.attachments}
                        botId={bot.id}
                        onPreviewImage={openMessageImagePreview}
                        liveAttachmentIds={liveAttachmentIds}
                        attachmentRecordsById={attachmentRecordsById}
                        onInspectAttachment={handleInspectAttachment}
                        onOpenFilePath={handleOpenAbsolutePath}
                      />
                    ) : null}
                    {item.text && <div className="og-chat__queued-text selectable">{item.text}</div>}
                  </div>
                  <div className="og-chat__queued-actions">
                    <button
                      type="button"
                      className={cx('og-chat__steer-btn', item.steering && 'og-chat__steer-btn--active')}
                      disabled={item.steering || bot.compacting}
                      data-tip={
                        item.steering
                          ? 'Will steer the bot after the current step'
                          : bot.compacting
                            ? 'Waiting for compaction to finish'
                            : 'Steer the bot with this message now'
                      }
                      data-testid="bot-queued-steer"
                      onClick={() => void steerQueuedMessage(bot.id, item.id)}
                    >
                      {item.steering ? (
                        <LoaderCircle className="og-btn__icon og-chat__spin" aria-hidden />
                      ) : (
                        <CornerDownRight className="og-btn__icon" aria-hidden />
                      )}
                      <span>{item.steering ? 'Steering…' : 'Steer'}</span>
                    </button>
                    {!item.steering && (
                      <button
                        type="button"
                        className="og-chat__queued-remove"
                        aria-label="Remove queued message"
                        data-tip="Remove queued message"
                        data-testid="bot-queued-remove"
                        onClick={() => void removeQueuedMessage(bot.id, item.id)}
                      >
                        <X aria-hidden />
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        <div
          className={cx('og-chat__composer og-bots__composer', dropping && 'og-chat__composer--dropping')}
          data-testid="bot-composer"
          onDragOver={fileAttachments.onDragOver}
          onDragLeave={fileAttachments.onDragLeave}
          onDrop={fileAttachments.onDrop}
        >
          {pendingQuote && (
            <div className="og-bots__composer-quote" data-testid="bot-composer-quote">
              <div className="og-bots__composer-quote-body">
                <span className="og-bots__composer-quote-label">
                  Replying to {pendingQuote.author === 'user' ? 'You' : bot.name}
                </span>
                <span className="og-bots__composer-quote-excerpt">{pendingQuote.excerpt}</span>
              </div>
              <IconButton
                icon={X}
                label="Remove quote"
                tip="Remove quote"
                size="sm"
                onClick={() => setPendingQuote(bot.id, null)}
                data-testid="bot-composer-quote-clear"
              />
            </div>
          )}

          {attached.length > 0 && (
            <div className="og-chat__attachments og-chat__attachments--pending" data-testid="bot-attachments">
              {attached.map((item) =>
                item.preview ? (
                  <span
                    key={item.key}
                    className="og-chat__chip og-chat__chip--image og-chat__chip--previewable"
                    title={'path' in item.attachment ? item.attachment.path : item.name}
                  >
                    <button
                      type="button"
                      className="og-chat__chip-preview"
                      aria-label={`Preview ${item.name}`}
                      data-tip={`Preview ${item.name}`}
                      data-testid="bot-attachment-preview"
                      onClick={() => setImagePreview({ kind: 'pending', key: item.key })}
                    >
                      <img className="og-chat__chip-thumb" src={item.preview} alt="" />
                      <span className="og-chat__chip-name">{item.name}</span>
                    </button>
                    <button
                      type="button"
                      className="og-chat__chip-remove"
                      aria-label={`Take off ${item.name}`}
                      onClick={() => detach(item.key)}
                    >
                      <X aria-hidden />
                    </button>
                  </span>
                ) : (
                  <span key={item.key} className="og-chat__chip" title={'path' in item.attachment ? item.attachment.path : item.name}>
                    <FileText className="og-btn__icon" aria-hidden />
                    <span className="og-chat__chip-name">{item.name}</span>
                    <button
                      type="button"
                      className="og-chat__chip-remove"
                      aria-label={`Take off ${item.name}`}
                      onClick={() => detach(item.key)}
                    >
                      <X aria-hidden />
                    </button>
                  </span>
                ),
              )}
            </div>
          )}

          {imagesUnsupported && effectiveModel && (
            <div className="og-chat__composer-note" data-testid="bot-no-images">
              {effectiveModel.name} cannot be given images. Pick a model that can, or take the images off.
            </div>
          )}

          <div className="og-chat__input-wrap">
            <textarea
              ref={inputRef}
              className="og-chat__input"
              rows={2}
              placeholder={
                recall.isActive
                  ? ''
                  : !effectiveModel
                    ? 'Configure an AI model in Preferences to chat…'
                    : busy
                      ? `Queue a follow-up message for ${bot.name}…`
                      : `Message ${bot.name}… (paste or drop files to attach)`
              }
              aria-label={`Message ${bot.name}`}
              data-testid="bot-input"
              disabled={!effectiveModel}
              value={draft}
              onChange={(event) => setDraft(bot.id, event.target.value)}
              onBlur={recall.dismiss}
              onPaste={paste}
              onKeyDown={(event) => {
                if (recall.onKeyDown(event)) return
                if (event.key === 'Escape' && pendingQuote) {
                  event.preventDefault()
                  setPendingQuote(bot.id, null)
                  return
                }
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  handleSend()
                }
              }}
            />
            <ChatComposerGhost text={recall.ghostText} testIdPrefix="bot-input" />
          </div>

          <div className="og-chat__composer-actions">
            <input
              ref={pickerRef}
              type="file"
              multiple
              hidden
              data-testid="bot-file-input"
              onChange={fileAttachments.onFileInputChange}
            />
            <div className="og-chat__composer-left">
              <IconButton
                icon={Paperclip}
                label="Attach files"
                tip="Attach images, videos, or documents"
                size="sm"
                disabled={!effectiveModel}
                onClick={fileAttachments.openPicker}
                data-testid="bot-attach"
              />
            </div>
            {busy && (
              <Button
                size="sm"
                variant="danger"
                icon={Square}
                onClick={() => void abortBot(bot.id)}
                data-testid="bot-abort"
              >
                Stop
              </Button>
            )}
            <Button
              size="sm"
              variant="primary"
              icon={Send}
              disabled={!canSend}
              onClick={handleSend}
              data-testid="bot-send"
            >
              {busy ? 'Queue' : 'Send'}
            </Button>
          </div>
        </div>
      </div>
      )}
      {imagePreview?.kind === 'pending' && activePendingPreviewIndex >= 0 && (
        <ImagePreviewModal
          items={pendingPreviewItems}
          activeIndex={activePendingPreviewIndex}
          onSelect={(index) => {
            const next = pendingPreviewItems[index]
            if (next) setImagePreview({ kind: 'pending', key: Number(next.key) })
          }}
          onClose={() => setImagePreview(null)}
          onRemove={(item) => detach(Number(item.key))}
        />
      )}
      {imagePreview?.kind === 'message' && (
        <ImagePreviewModal
          items={imagePreview.items}
          activeIndex={imagePreview.index}
          onSelect={(index) => setImagePreview((prev) => (prev?.kind === 'message' ? { ...prev, index } : prev))}
          onClose={() => setImagePreview(null)}
        />
      )}
    </div>
  )
}

/** Right-side Bots pane, showing either the bot list or the active bot's chat conversation. */
export function BotsPane({ onClose }: { onClose: () => void }) {
  const bots = useBots((state) => state.bots)
  const activeBotId = useBots((state) => state.activeBotId)
  const loaded = useBots((state) => state.loaded)

  useEffect(() => {
    if (!loaded) void useBots.getState().hydrate()
  }, [loaded])

  const activeBot = activeBotId ? bots.find((bot) => bot.id === activeBotId) ?? null : null
  if (activeBot) return <BotChatView bot={activeBot} onClose={onClose} />
  return <BotListView onClose={onClose} />
}
