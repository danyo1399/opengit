/**
 * Shared Bot chat transcript row renderer and metadata helpers used by both
 * the main Bot chat view (`BotsPane`) and the read-only Team participant
 * transcript drawer (`BotTeamView`).
 */
import { memo } from 'react'
import {
  ArrowUpRight,
  Bell,
  CalendarClock,
  CheckCheck,
  ChevronRight,
  Clock,
  Info,
  Pin,
  PinOff,
  Reply,
  Terminal,
} from 'lucide-react'
import type { AgentTranscriptItem, MessageQuote } from '@shared/agentChat'
import {
  fallbackBotAvatarColor,
  formatAttachmentSummaryPreview,
  formatBotMessageTime,
  formatPinAttributionLabel,
  isQuoteJumpableInBot,
  makeQuoteExcerpt,
  resolveQuoteAuthorLabel,
  type BotAttachmentRecord,
  type BotMessagePin,
  type BotSummary,
  type BotToolOutputDetail,
} from '@shared/bots'
import { formatLocalDateTime, formatLocalDateTimeWithZone } from '@shared/routines'
import { buildMessageCollapseResetKey } from '@shared/messageCollapse'
import type { ImagePreviewItem } from '@renderer/ui/ImagePreviewModal'
import { MarkdownView } from '@renderer/components/code/MarkdownView'
import {
  ApprovalItem,
  Attachments,
  CopyButton,
  ThinkingBlock,
  ToolItem,
} from '@renderer/components/chat/ChatTranscriptItems'
import { CollapsibleMessageBody } from '@renderer/components/chat/CollapsibleMessageBody'
import { cx } from '@renderer/util/cx'
import { BotAvatar, type BotAvatarSubject } from './BotAvatar'
import '../../styles/agentChat.css'
import '../../styles/bots.css'

/** Parse a persisted string message ID into a positive integer row ID. */
export function parseNumericMessageId(id: string | undefined): number | null {
  if (!id) return null
  const num = Number(id)
  return Number.isInteger(num) && num > 0 ? num : null
}

/**
 * Derive attachment lookup structures (`liveAttachmentIds`, `deletedAttachmentIds`,
 * `attachmentRecordsById`) consistently from either full loaded attachments or
 * page-referenced attachment metadata.
 */
export function deriveBotTranscriptAttachments(input: {
  attachmentsLoaded: boolean
  storedAttachments?: readonly BotAttachmentRecord[]
  referencedAttachments?: Readonly<Record<string, BotAttachmentRecord | null>>
}): {
  liveAttachmentIds: ReadonlySet<string> | undefined
  deletedAttachmentIds: ReadonlySet<string> | undefined
  attachmentRecordsById: ReadonlyMap<string, BotAttachmentRecord> | undefined
} {
  const { attachmentsLoaded, storedAttachments, referencedAttachments } = input
  const liveAttachmentIds = attachmentsLoaded
    ? new Set((storedAttachments ?? []).map((item) => item.id))
    : undefined

  let deletedAttachmentIds: ReadonlySet<string> | undefined
  if (!attachmentsLoaded && referencedAttachments) {
    const deleted = new Set<string>()
    for (const [id, record] of Object.entries(referencedAttachments)) {
      if (record === null) deleted.add(id)
    }
    if (deleted.size > 0) deletedAttachmentIds = deleted
  }

  let attachmentRecordsById: ReadonlyMap<string, BotAttachmentRecord> | undefined
  if (attachmentsLoaded && storedAttachments) {
    attachmentRecordsById = new Map(storedAttachments.map((item) => [item.id, item]))
  } else if (referencedAttachments) {
    const map = new Map<string, BotAttachmentRecord>()
    for (const [id, record] of Object.entries(referencedAttachments)) {
      if (record) map.set(id, record)
    }
    if (map.size > 0) attachmentRecordsById = map
  }

  return { liveAttachmentIds, deletedAttachmentIds, attachmentRecordsById }
}

/** Derive a `messageId -> BotMessagePin` lookup map from loaded or page-referenced pins. */
export function deriveBotTranscriptPinMap(input: {
  pinsLoaded: boolean
  pinnedMessages?: readonly BotMessagePin[]
  referencedPins?: Readonly<Record<number, BotMessagePin>>
}): Map<number, BotMessagePin> {
  const list = input.pinsLoaded ? (input.pinnedMessages ?? []) : Object.values(input.referencedPins ?? {})
  return new Map<number, BotMessagePin>(list.map((pin) => [pin.messageId, pin]))
}

/** Build stable origin-bot name and avatar maps from bot summaries (reusing unchanged avatar refs). */
export function buildBotOriginDirectory(
  bots: readonly BotSummary[],
  prevCache?: ReadonlyMap<string, BotAvatarSubject>,
): {
  botNameById: Map<string, string>
  originBotAvatarById: Map<string, BotAvatarSubject>
} {
  const botNameById = new Map<string, string>()
  const originBotAvatarById = new Map<string, BotAvatarSubject>()
  for (const candidate of bots) {
    botNameById.set(candidate.id, candidate.name)
    const prev = prevCache?.get(candidate.id)
    if (
      prev &&
      prev.name === candidate.name &&
      prev.avatarKind === candidate.avatarKind &&
      prev.avatarColor === candidate.avatarColor &&
      prev.avatarEmoji === candidate.avatarEmoji &&
      prev.avatarImageVersion === candidate.avatarImageVersion
    ) {
      originBotAvatarById.set(candidate.id, prev)
    } else {
      originBotAvatarById.set(candidate.id, {
        id: candidate.id,
        name: candidate.name,
        avatarKind: candidate.avatarKind,
        avatarColor: candidate.avatarColor,
        avatarEmoji: candidate.avatarEmoji,
        avatarImageVersion: candidate.avatarImageVersion,
      })
    }
  }
  return { botNameById, originBotAvatarById }
}

export function QuoteBlock({
  quote,
  botId,
  botName,
  authorLabel,
  onJump,
}: {
  quote: MessageQuote
  botId: string
  botName: string
  authorLabel?: string
  onJump?: (messageId: string) => void
}) {
  const resolvedAuthor = authorLabel ?? resolveQuoteAuthorLabel(quote, { currentBotName: botName })
  const jumpable = Boolean(onJump) && isQuoteJumpableInBot(quote, botId)
  if (!jumpable) {
    return (
      <div
        className="og-bots__quote-block og-bots__quote-block--static"
        data-testid="bot-message-quote"
        data-quote-message-id={quote.messageId}
        data-quote-author={quote.author}
        data-quote-source-bot-id={quote.sourceBotId ?? ''}
        data-quote-author-bot-id={quote.authorBotId ?? ''}
        data-quote-jumpable="false"
      >
        <span className="og-bots__quote-author">{resolvedAuthor}</span>
        <span className="og-bots__quote-excerpt">{quote.excerpt}</span>
      </div>
    )
  }
  return (
    <button
      type="button"
      className="og-bots__quote-block"
      data-testid="bot-message-quote"
      data-quote-message-id={quote.messageId}
      data-quote-author={quote.author}
      data-quote-jumpable="true"
      onClick={() => onJump?.(quote.messageId)}
    >
      <span className="og-bots__quote-author">{resolvedAuthor}</span>
      <span className="og-bots__quote-excerpt">{quote.excerpt}</span>
    </button>
  )
}

/** Shared Markdown body renderer for bot transcript items (assistant, system-origin, bot-origin, outgoing, notification). */
function BotMarkdownBody({
  source,
  botHomeDir,
  onOpenFile,
  streaming = false,
}: {
  source: string
  botHomeDir: string
  onOpenFile: (rel: string) => void
  streaming?: boolean
}) {
  return (
    <MarkdownView
      source={source}
      path=""
      repoPath={botHomeDir}
      onOpenFile={onOpenFile}
      copyCodeBlocks
      streaming={streaming}
    />
  )
}

export interface BotTranscriptItemProps {
  item: AgentTranscriptItem
  showThinking: boolean
  botId: string
  botName: string
  botAvatar?: BotAvatarSubject
  botHomeDir: string
  originBotName?: string
  originBotAvatar?: BotAvatarSubject
  targetBotName?: string
  targetBotAvatar?: BotAvatarSubject
  quoteAuthorLabel?: string
  pin?: BotMessagePin
  /** When true, suppresses mutating controls (pin/unpin, quote, approval actions) while keeping read-only interactions and badges. */
  readOnly?: boolean
  onTogglePin?: (messageId: number, pinned: boolean) => void
  onQuote?: (quote: MessageQuote) => void
  onJumpToMessage?: (messageId: string) => void
  onOpenCliSession?: (cliAgentId: string) => void
  onAnswerApproval?: (requestId: string, answer: 'once' | 'always' | 'deny') => Promise<void>
  onPreviewImage: (items: ImagePreviewItem[], activeIndex: number) => void
  onOpenFile: (rel: string) => void
  onOpenFilePath?: (filePath: string) => void
  liveAttachmentIds?: ReadonlySet<string>
  deletedAttachmentIds?: ReadonlySet<string>
  attachmentRecordsById?: ReadonlyMap<string, BotAttachmentRecord>
  onInspectAttachment?: (attachmentId: string) => void
  cachedToolOutput?: BotToolOutputDetail
  onLoadToolOutput?: (messageId: number) => Promise<BotToolOutputDetail | null>
  highlighted?: boolean
  highlightSeq?: number
  collapseSessionEpoch?: string | number | null
  messageCollapseMaxLines?: number
}

export const BotTranscriptItem = memo(function BotTranscriptItem({
  item,
  showThinking,
  botId,
  botName,
  botAvatar,
  botHomeDir,
  originBotName,
  originBotAvatar,
  targetBotName,
  targetBotAvatar,
  quoteAuthorLabel,
  pin,
  readOnly = false,
  onTogglePin,
  onQuote,
  onJumpToMessage,
  onOpenCliSession,
  onAnswerApproval,
  onPreviewImage,
  onOpenFile,
  onOpenFilePath,
  liveAttachmentIds,
  deletedAttachmentIds,
  attachmentRecordsById,
  onInspectAttachment,
  cachedToolOutput,
  onLoadToolOutput,
  highlighted = false,
  highlightSeq,
  collapseSessionEpoch,
  messageCollapseMaxLines,
}: BotTranscriptItemProps) {
  const allowMutations = !readOnly
  const pinLabel = pin ? formatPinAttributionLabel(pin.pinnedBy) : null
  const isPinned = Boolean(pin)
  const itemMessageId =
    item.kind === 'user' ||
    item.kind === 'assistant' ||
    item.kind === 'notification' ||
    item.kind === 'outgoing_bot_message' ||
    item.kind === 'outgoing_cli_agent_message'
      ? item.id
      : undefined
  const collapseResetKey = buildMessageCollapseResetKey(botId, itemMessageId, collapseSessionEpoch)
  switch (item.kind) {
    case 'user': {
      const origin = item.origin
      if (origin?.kind === 'system' && origin.source === 'routine') {
        const routineLabel =
          origin.routineName?.trim() || origin.label?.replace(/^Routine:\s*/i, '').trim() || 'Routine'
        const timeText =
          origin.scheduledFor !== undefined && origin.timezone
            ? formatLocalDateTime(origin.scheduledFor, origin.timezone)
            : item.at !== undefined
              ? formatBotMessageTime(item.at)
              : ''
        const triggerTag =
          origin.attempt !== undefined && origin.maxAttempts !== undefined && origin.attempt > 1
            ? `Retry ${origin.attempt}/${origin.maxAttempts}`
            : origin.triggerKind === 'catch-up'
              ? 'Catch-up'
              : origin.triggerKind === 'manual'
                ? 'Manual'
                : null
        const currentTimeText =
          origin.triggeredAt !== undefined
            ? origin.timezone
              ? formatLocalDateTimeWithZone(origin.triggeredAt, origin.timezone)
              : formatBotMessageTime(origin.triggeredAt)
            : null
        const nextScheduledText =
          origin.nextScheduledFor !== undefined
            ? origin.nextScheduledFor !== null
              ? `${origin.timezone ? formatLocalDateTimeWithZone(origin.nextScheduledFor, origin.timezone) : formatBotMessageTime(origin.nextScheduledFor)} (provisional)`
              : origin.scheduleLabel === 'Manual (run on demand)' ||
                  item.text?.includes('Next scheduled run: none (manual)')
                ? 'None (manual)'
                : origin.cronExpression || item.text?.includes('Next scheduled run: none (paused)')
                  ? 'None (paused)'
                  : 'None (one-off)'
            : null
        return (
          <div
            className={cx('og-bots__row og-bots__row--routine-trigger', highlighted && 'og-bots__row--highlight')}
            data-testid="bot-routine-trigger"
            data-origin="system"
            data-origin-source="routine"
            data-routine-id={origin.routineId ?? ''}
            data-run-id={origin.runId ?? ''}
            data-message-id={item.id ?? ''}
          >
            <details className="og-chat__thinking og-bots__routine-trigger">
              <summary className="og-chat__thinking-head og-bots__routine-trigger-head">
                <ChevronRight className="og-chat__chevron" aria-hidden />
                <CalendarClock className="og-bots__routine-trigger-icon" aria-hidden />
                <span className="og-chat__thinking-label">
                  Routine · {routineLabel}
                  {timeText ? ` · ${timeText}` : ''}
                </span>
                {triggerTag && <span className="og-bots__routine-trigger-badge">{triggerTag}</span>}
              </summary>
              <div className="og-bots__routine-trigger-body selectable">
                <dl className="og-bots__routine-trigger-meta">
                  {origin.routineId && (
                    <>
                      <dt>Routine ID</dt>
                      <dd>{origin.routineId}</dd>
                    </>
                  )}
                  {origin.runId && (
                    <>
                      <dt>Run</dt>
                      <dd>
                        {origin.runId}
                        {origin.attempt !== undefined && origin.maxAttempts !== undefined
                          ? ` (attempt ${origin.attempt} of ${origin.maxAttempts})`
                          : ''}
                      </dd>
                    </>
                  )}
                  {currentTimeText && (
                    <>
                      <dt>Current time</dt>
                      <dd data-testid="bot-routine-trigger-current-time">{currentTimeText}</dd>
                    </>
                  )}
                  {origin.scheduleLabel && (
                    <>
                      <dt>Schedule</dt>
                      <dd>{origin.scheduleLabel}</dd>
                    </>
                  )}
                  {origin.cronExpression && (
                    <>
                      <dt>Cron</dt>
                      <dd data-testid="bot-routine-trigger-cron">
                        <code>{origin.cronExpression}</code>
                      </dd>
                    </>
                  )}
                  {nextScheduledText && (
                    <>
                      <dt>Next scheduled run</dt>
                      <dd data-testid="bot-routine-trigger-next-run">{nextScheduledText}</dd>
                    </>
                  )}
                  {origin.timezone && (
                    <>
                      <dt>Timezone</dt>
                      <dd>{origin.timezone}</dd>
                    </>
                  )}
                </dl>
                {item.text && <div className="og-bots__routine-trigger-text">{item.text}</div>}
              </div>
            </details>
          </div>
        )
      }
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
                  deletedAttachmentIds={deletedAttachmentIds}
                  attachmentRecordsById={attachmentRecordsById}
                  onInspectAttachment={onInspectAttachment}
                  onOpenFilePath={onOpenFilePath}
                />
              ) : null}
              {item.text && (
                <CollapsibleMessageBody
                  resetKey={collapseResetKey}
                  variant="markdown"
                  autoExpand={highlighted}
                  autoExpandSeq={highlightSeq}
                  contentSignature={item.text}
                  maxLines={messageCollapseMaxLines}
                >
                  <BotMarkdownBody
                    source={item.text}
                    botHomeDir={botHomeDir}
                    onOpenFile={onOpenFile}
                  />
                </CollapsibleMessageBody>
              )}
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
        const senderAvatar: BotAvatarSubject = originBotAvatar
          ? { ...originBotAvatar, name: senderName, busy: false, waitingApproval: false }
          : { id: origin.botId, name: senderName, busy: false, waitingApproval: false }
        const originColor = originBotAvatar?.avatarColor ?? fallbackBotAvatarColor(origin.botId)
        const canQuote = allowMutations && Boolean(item.id && item.text.trim() && onQuote)
        const numericId = parseNumericMessageId(item.id)
        const canPin = allowMutations && Boolean(numericId && onTogglePin)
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
              <BotAvatar bot={senderAvatar} size="sm" />
            </span>
            <div
              className={cx('og-bots__bubble og-bots__bubble--origin-bot selectable', isPinned && 'og-bots__bubble--pinned')}
              data-avatar-color={originColor}
            >
              <div className="og-bots__origin-header" data-testid="bot-message-origin">
                <span>from {senderName}</span>
                {item.chain && <span className="og-bots__origin-hop">hop {item.chain.hops}</span>}
              </div>
              {item.quote && (
                <QuoteBlock
                  quote={item.quote}
                  botId={botId}
                  botName={botName}
                  authorLabel={quoteAuthorLabel}
                  onJump={onJumpToMessage}
                />
              )}
              {item.attachments?.length ? (
                <Attachments
                  items={item.attachments}
                  botId={botId}
                  onPreviewImage={onPreviewImage}
                  liveAttachmentIds={liveAttachmentIds}
                  deletedAttachmentIds={deletedAttachmentIds}
                  attachmentRecordsById={attachmentRecordsById}
                  onInspectAttachment={onInspectAttachment}
                  onOpenFilePath={onOpenFilePath}
                />
              ) : null}
              {item.text && (
                <CollapsibleMessageBody
                  resetKey={collapseResetKey}
                  variant="markdown"
                  autoExpand={highlighted}
                  autoExpandSeq={highlightSeq}
                  contentSignature={item.text}
                  maxLines={messageCollapseMaxLines}
                >
                  <BotMarkdownBody
                    source={item.text}
                    botHomeDir={botHomeDir}
                    onOpenFile={onOpenFile}
                  />
                </CollapsibleMessageBody>
              )}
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
                        onQuote!({
                          messageId: item.id!,
                          author: 'bot',
                          authorBotId: origin.botId,
                          authorBotName: senderName,
                          sourceBotId: botId,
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

      const canQuote = allowMutations && Boolean(item.id && item.text.trim() && onQuote)
      const numericId = parseNumericMessageId(item.id)
      const canPin = allowMutations && Boolean(numericId && onTogglePin)
      return (
        <div
          className={cx('og-bots__row og-bots__row--user', highlighted && 'og-bots__row--highlight')}
          data-testid="bot-message-user"
          data-origin="user"
          data-message-id={item.id ?? ''}
          data-pinned={isPinned ? 'true' : 'false'}
        >
          <div className={cx('og-bots__bubble og-bots__bubble--user selectable', isPinned && 'og-bots__bubble--pinned')}>
            {item.quote && (
              <QuoteBlock
                quote={item.quote}
                botId={botId}
                botName={botName}
                authorLabel={quoteAuthorLabel}
                onJump={onJumpToMessage}
              />
            )}
            {item.attachments?.length ? (
              <Attachments
                items={item.attachments}
                botId={botId}
                onPreviewImage={onPreviewImage}
                liveAttachmentIds={liveAttachmentIds}
                deletedAttachmentIds={deletedAttachmentIds}
                attachmentRecordsById={attachmentRecordsById}
                onInspectAttachment={onInspectAttachment}
                onOpenFilePath={onOpenFilePath}
              />
            ) : null}
            {item.text && (
              <CollapsibleMessageBody
                resetKey={collapseResetKey}
                variant="plain"
                autoExpand={highlighted}
                autoExpandSeq={highlightSeq}
                contentSignature={item.text}
                maxLines={messageCollapseMaxLines}
              >
                <div className="og-bots__bubble-text">{item.text}</div>
              </CollapsibleMessageBody>
            )}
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
                      onQuote!({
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
      const canQuote = allowMutations && Boolean(!item.streaming && item.id && item.text.trim() && onQuote)
      const numericId = !item.streaming ? parseNumericMessageId(item.id) : null
      const isTextAssistant = Boolean(item.text.trim() || item.error || item.attachments?.length)
      const canPin = allowMutations && Boolean(!item.streaming && numericId && isTextAssistant && onTogglePin)
      return (
        <div
          className={cx('og-bots__row og-bots__row--bot', highlighted && 'og-bots__row--highlight')}
          data-testid="bot-message-assistant"
          data-message-id={item.id ?? ''}
          data-pinned={isPinned ? 'true' : 'false'}
        >
          <BotAvatar
            bot={
              botAvatar
                ? { ...botAvatar, busy: false, waitingApproval: false }
                : { id: botId, name: botName, busy: false, waitingApproval: false }
            }
            size="sm"
          />
          <div className={cx('og-bots__bubble og-bots__bubble--bot selectable', isPinned && 'og-bots__bubble--pinned')}>
            {showThinking && <ThinkingBlock item={item} testIdPrefix="bot" />}
            {item.attachments?.length ? (
              <Attachments
                items={item.attachments}
                botId={botId}
                onPreviewImage={onPreviewImage}
                liveAttachmentIds={liveAttachmentIds}
                deletedAttachmentIds={deletedAttachmentIds}
                attachmentRecordsById={attachmentRecordsById}
                onInspectAttachment={onInspectAttachment}
                onOpenFilePath={onOpenFilePath}
              />
            ) : null}
            {item.text && (
              <CollapsibleMessageBody
                resetKey={collapseResetKey}
                variant="markdown"
                streaming={item.streaming}
                autoExpand={highlighted}
                autoExpandSeq={highlightSeq}
                contentSignature={item.text}
                maxLines={messageCollapseMaxLines}
              >
                <BotMarkdownBody
                  source={item.text}
                  botHomeDir={botHomeDir}
                  onOpenFile={onOpenFile}
                  streaming={item.streaming}
                />
              </CollapsibleMessageBody>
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
                      onQuote!({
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
      return (
        <ToolItem
          item={item}
          actorLabel={botName}
          onAnswer={allowMutations ? onAnswerApproval : undefined}
          readOnly={readOnly}
          cachedToolOutput={cachedToolOutput}
          onLoadToolOutput={onLoadToolOutput}
          enableToolInspection
          testIdPrefix="bot"
        />
      )
    case 'approval':
      return (
        <ApprovalItem
          item={item}
          actorLabel={botName}
          onAnswer={allowMutations ? onAnswerApproval : undefined}
          readOnly={readOnly}
          testIdPrefix="bot"
        />
      )
    case 'notice':
      return (
        <div className={cx('og-chat__notice', item.tone === 'error' && 'og-chat__notice--error')} data-testid="bot-notice">
          {item.text}
        </div>
      )
    case 'notification': {
      const senderName = botName || item.botName || item.botId
      const copyText = item.title ? `${item.title}\n\n${item.message}` : item.message
      return (
        <div
          className={cx('og-bots__row og-bots__row--notification', highlighted && 'og-bots__row--highlight')}
          data-testid="bot-message-notification"
          data-notification-id={item.notificationId}
          data-message-id={item.id ?? ''}
        >
          <BotAvatar
            bot={
              botAvatar
                ? { ...botAvatar, busy: false, waitingApproval: false }
                : { id: item.botId || botId, name: senderName, busy: false, waitingApproval: false }
            }
            size="sm"
          />
          <div
            className="og-bots__notification-card selectable"
            role="region"
            aria-label={item.title ? `Notification: ${item.title}` : `Notification from ${senderName}`}
          >
            <div className="og-bots__notification-head">
              <span className="og-bots__notification-badge">
                <Bell className="og-bots__notification-icon" aria-hidden />
                <span>Notification</span>
              </span>
              <span className="og-bots__notification-sender" data-testid="bot-notification-sender">
                {senderName}
              </span>
            </div>
            {item.title && (
              <div className="og-bots__notification-title" data-testid="bot-notification-title">
                {item.title}
              </div>
            )}
            <div className="og-bots__notification-body" data-testid="bot-notification-body">
              <CollapsibleMessageBody
                resetKey={collapseResetKey}
                variant="markdown"
                autoExpand={highlighted}
                autoExpandSeq={highlightSeq}
                contentSignature={item.message}
                maxLines={messageCollapseMaxLines}
              >
                <BotMarkdownBody
                  source={item.message}
                  botHomeDir={botHomeDir}
                  onOpenFile={onOpenFile}
                />
              </CollapsibleMessageBody>
            </div>
            {item.at !== undefined && (
              <div className="og-bots__bubble-meta">
                <time className="og-bots__timestamp" data-testid="bot-message-time">
                  {formatBotMessageTime(item.at)}
                </time>
              </div>
            )}
            <div className="og-bots__bubble-actions">
              <CopyButton text={copyText} className="og-bots__action-copy" testId="bot-copy-btn" />
            </div>
          </div>
        </div>
      )
    }
    case 'outgoing_bot_message': {
      const recipientName = targetBotName ?? item.targetBotName ?? item.targetBotId
      const recipientAvatar: BotAvatarSubject = targetBotAvatar
        ? { ...targetBotAvatar, name: recipientName, busy: false, waitingApproval: false }
        : { id: item.targetBotId, name: recipientName, busy: false, waitingApproval: false }
      const targetColor = targetBotAvatar?.avatarColor ?? fallbackBotAvatarColor(item.targetBotId)
      const numericId = parseNumericMessageId(item.id)
      const quoteSourceText = item.text.trim() || formatAttachmentSummaryPreview(item.attachments)
      const canQuote = allowMutations && Boolean(item.id && quoteSourceText && onQuote)
      const canPin = allowMutations && Boolean(numericId && onTogglePin)
      const roleTag =
        item.targetRole === 'sub-bot' ? 'Sub-bot' : item.targetRole === 'parent' ? 'Parent' : null
      const statusText = item.deliveryStatus === 'queued' ? 'Queued behind active run' : 'Delivered'
      const statusTip =
        item.deliveryStatus === 'queued'
          ? 'Queued behind target bot’s active run'
          : 'Delivered and woke target bot'
      return (
        <div
          className={cx('og-bots__row og-bots__row--outgoing-bot', highlighted && 'og-bots__row--highlight')}
          data-testid="bot-message-outgoing"
          data-target-bot-id={item.targetBotId}
          data-delivery-status={item.deliveryStatus}
          data-tool-name={item.toolName}
          data-message-id={item.id ?? ''}
          data-pinned={isPinned ? 'true' : 'false'}
        >
          <div
            className={cx(
              'og-bots__bubble og-bots__bubble--outgoing-bot selectable',
              isPinned && 'og-bots__bubble--pinned',
            )}
            data-avatar-color={targetColor}
          >
            <div className="og-bots__outgoing-header" data-testid="bot-outgoing-header">
              <span className="og-bots__outgoing-avatar" data-testid="bot-outgoing-avatar">
                <BotAvatar bot={recipientAvatar} size="sm" />
              </span>
              <span className="og-bots__outgoing-recipient" data-testid="bot-outgoing-recipient">
                To {recipientName}
              </span>
              {roleTag && <span className="og-bots__outgoing-role">{roleTag}</span>}
              {item.chain && <span className="og-bots__origin-hop">hop {item.chain.hops}</span>}
            </div>
            {item.quote && (
              <QuoteBlock
                quote={item.quote}
                botId={botId}
                botName={botName}
                authorLabel={quoteAuthorLabel}
                onJump={onJumpToMessage}
              />
            )}
            {item.attachments?.length ? (
              <Attachments
                items={item.attachments}
                botId={botId}
                onPreviewImage={onPreviewImage}
                liveAttachmentIds={liveAttachmentIds}
                deletedAttachmentIds={deletedAttachmentIds}
                attachmentRecordsById={attachmentRecordsById}
                onInspectAttachment={onInspectAttachment}
                onOpenFilePath={onOpenFilePath}
              />
            ) : null}
            {item.text && (
              <div className="og-bots__outgoing-body" data-testid="bot-outgoing-body">
                <CollapsibleMessageBody
                  resetKey={collapseResetKey}
                  variant="markdown"
                  autoExpand={highlighted}
                  autoExpandSeq={highlightSeq}
                  contentSignature={item.text}
                  maxLines={messageCollapseMaxLines}
                >
                  <BotMarkdownBody
                    source={item.text}
                    botHomeDir={botHomeDir}
                    onOpenFile={onOpenFile}
                  />
                </CollapsibleMessageBody>
              </div>
            )}
            <div className="og-bots__bubble-meta og-bots__outgoing-meta">
              <span
                className={cx(
                  'og-bots__outgoing-status',
                  item.deliveryStatus === 'queued'
                    ? 'og-bots__outgoing-status--queued'
                    : 'og-bots__outgoing-status--delivered',
                )}
                title={statusTip}
                data-tip={statusTip}
                data-testid="bot-outgoing-status"
                data-delivery-status={item.deliveryStatus}
              >
                {item.deliveryStatus === 'queued' ? (
                  <Clock className="og-bots__outgoing-status-icon" aria-hidden />
                ) : (
                  <CheckCheck className="og-bots__outgoing-status-icon" aria-hidden />
                )}
                <span>{statusText}</span>
              </span>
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
                      onQuote!({
                        messageId: item.id!,
                        author: 'bot',
                        authorBotId: botId,
                        authorBotName: botName,
                        sourceBotId: botId,
                        excerpt: makeQuoteExcerpt(quoteSourceText),
                      })
                    }
                  >
                    <Reply className="og-btn__icon" aria-hidden />
                  </button>
                )}
                {item.text.trim() && (
                  <CopyButton text={item.text} className="og-bots__action-copy" testId="bot-copy-btn" />
                )}
              </div>
            )}
          </div>
        </div>
      )
    }
    case 'outgoing_cli_agent_message': {
      const targetName = item.cliAgentName?.trim() || item.harnessName?.trim() || item.cliAgentId
      const numericId = parseNumericMessageId(item.id)
      const quoteSourceText = item.text.trim()
      const canQuote = allowMutations && Boolean(item.id && quoteSourceText && onQuote)
      const canPin = allowMutations && Boolean(numericId && onTogglePin)
      const statusText =
        item.deliveryKind === 'started'
          ? 'Started'
          : item.deliveryKind === 'resumed'
            ? 'Resumed'
            : 'Sent'
      const statusTip =
        item.deliveryKind === 'started'
          ? 'CLI agent session started with initial task'
          : item.deliveryKind === 'resumed'
            ? 'CLI agent session resumed with initial prompt'
            : 'Follow-up prompt sent to CLI agent session'
      const harnessBadge =
        item.templateName && item.harnessName && item.templateName !== item.harnessName
          ? `${item.templateName} · ${item.harnessName}`
          : item.templateName || item.harnessName || item.harnessId || null
      const contextParts = [item.repoLabel, item.worktreeLabel, item.branch].filter(
        (part): part is string => Boolean(part && part.trim()),
      )
      return (
        <div
          className={cx(
            'og-bots__row og-bots__row--outgoing-bot og-bots__row--outgoing-cli',
            highlighted && 'og-bots__row--highlight',
          )}
          data-testid="bot-message-outgoing-cli"
          data-cli-agent-id={item.cliAgentId}
          data-delivery-kind={item.deliveryKind}
          data-tool-name={item.toolName}
          data-message-id={item.id ?? ''}
          data-pinned={isPinned ? 'true' : 'false'}
        >
          <div
            className={cx(
              'og-bots__bubble og-bots__bubble--outgoing-cli selectable',
              isPinned && 'og-bots__bubble--pinned',
            )}
          >
            <div className="og-bots__outgoing-header og-bots__outgoing-cli-header" data-testid="bot-outgoing-cli-header">
              <span className="og-bots__outgoing-cli-icon" aria-hidden>
                <Terminal className="og-bots__outgoing-cli-icon-svg" aria-hidden />
              </span>
              <span
                className="og-bots__outgoing-recipient"
                data-testid="bot-outgoing-cli-recipient"
                title={`CLI agent session ${item.cliAgentId}`}
                data-tip={`CLI agent session ${item.cliAgentId}`}
              >
                To {targetName}
              </span>
              {harnessBadge && (
                <span className="og-bots__outgoing-role" data-testid="bot-outgoing-cli-harness">
                  {harnessBadge}
                </span>
              )}
              {item.cliAgentId && (
                <span
                  className="og-bots__outgoing-cli-id"
                  data-testid="bot-outgoing-cli-id"
                  title={item.cliAgentId}
                  data-tip={item.cliAgentId}
                >
                  {item.cliAgentId}
                </span>
              )}
              {contextParts.length > 0 && (
                <span className="og-bots__outgoing-cli-context" data-testid="bot-outgoing-cli-context">
                  {contextParts.join(' · ')}
                </span>
              )}
            </div>
            {item.text && (
              <div className="og-bots__outgoing-body" data-testid="bot-outgoing-cli-body">
                <CollapsibleMessageBody
                  resetKey={collapseResetKey}
                  variant="markdown"
                  autoExpand={highlighted}
                  autoExpandSeq={highlightSeq}
                  contentSignature={item.text}
                  maxLines={messageCollapseMaxLines}
                >
                  <BotMarkdownBody
                    source={item.text}
                    botHomeDir={botHomeDir}
                    onOpenFile={onOpenFile}
                  />
                </CollapsibleMessageBody>
              </div>
            )}
            <div className="og-bots__bubble-meta og-bots__outgoing-meta">
              <span
                className="og-bots__outgoing-status og-bots__outgoing-status--delivered"
                title={statusTip}
                data-tip={statusTip}
                data-testid="bot-outgoing-cli-status"
                data-delivery-kind={item.deliveryKind}
              >
                <CheckCheck className="og-bots__outgoing-status-icon" aria-hidden />
                <span>{statusText}</span>
              </span>
              {item.cliAgentId && onOpenCliSession && (
                <button
                  type="button"
                  className="og-bots__outgoing-cli-open"
                  data-testid="bot-outgoing-cli-open-btn"
                  title={`Open CLI session ${item.cliAgentId}`}
                  data-tip={`Open CLI session ${item.cliAgentId}`}
                  onClick={() => onOpenCliSession(item.cliAgentId)}
                >
                  <span>Open CLI session</span>
                  <ArrowUpRight className="og-bots__outgoing-cli-open-icon" aria-hidden />
                </button>
              )}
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
                      onQuote!({
                        messageId: item.id!,
                        author: 'bot',
                        authorBotId: botId,
                        authorBotName: botName,
                        sourceBotId: botId,
                        excerpt: makeQuoteExcerpt(quoteSourceText),
                      })
                    }
                  >
                    <Reply className="og-btn__icon" aria-hidden />
                  </button>
                )}
                {item.text.trim() && (
                  <CopyButton text={item.text} className="og-bots__action-copy" testId="bot-copy-btn" />
                )}
              </div>
            )}
          </div>
        </div>
      )
    }
  }
})

/** Backward-compatible alias for `BotTranscriptItem`. */
export const BotBubbleItem = BotTranscriptItem
