/**
 * Remote Web Channel & Sub-bots sub-view for a top-level bot.
 *
 * Provides parent-accessible navigation to direct sub-bots (open full sub-bot
 * detail view, stop, new conversation, delete) alongside a live-updating,
 * searchable, filterable read-only stream of channel events.
 * Zero inline styles (strict `style-src 'self'` CSP compliance).
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  CheckCircle2,
  Clock,
  CornerDownRight,
  Hash,
  Hourglass,
  LoaderCircle,
  MessageSquare,
  Pencil,
  Radio,
  RefreshCw,
  RotateCcw,
  Search,
  Square,
  Terminal,
  Trash2,
  UserMinus,
  UserPlus,
  X,
} from 'lucide-react'
import {
  cliBotHarnessDisplayName,
  fallbackBotAvatarColor,
  fallbackBotAvatarEmoji,
  formatBotActiveTasksTooltip,
  formatBotMessageTime,
  projectChannelMessageText,
  resolveChannelDisplayName,
  resolveChannelEventMentionsForDisplay,
  selectChannelRosterParticipants,
  type BotAvatarColorId,
  type BotChannelEvent,
  type BotChannelEventFilter,
  type BotChannelParticipant,
} from '@shared/bots'
import type { RemoteWebBotSummary } from '@shared/remoteWeb'
import { cx } from '@renderer/util/cx'
import { useRemoteBots } from '../store'
import { MarkdownContent } from './MarkdownContent'
import { BotAvatar, type RemoteBotAvatarSubject } from './TranscriptView'

const SEARCH_DEBOUNCE_MS = 200

function statusLabel(status: BotChannelParticipant['status']): string {
  switch (status) {
    case 'active':
      return 'Active'
    case 'waiting':
      return 'Waiting approval'
    case 'left':
      return 'Left'
    default:
      return 'Idle'
  }
}

function participantAvatarSubject(p: BotChannelParticipant): RemoteBotAvatarSubject {
  return {
    id: p.botId,
    name: p.name,
    avatarKind: p.avatarKind,
    avatarColor: p.avatarColor as BotAvatarColorId,
    avatarEmoji: p.avatarEmoji,
    avatarImageVersion: p.avatarImageVersion,
    busy: p.busy,
    waitingApproval: p.waitingApproval,
  }
}

function avatarForBotId(
  botId: string,
  name: string,
  participantsById: ReadonlyMap<string, BotChannelParticipant>,
  botsById: ReadonlyMap<string, RemoteWebBotSummary>,
): RemoteBotAvatarSubject {
  const bot = botsById.get(botId)
  if (bot) {
    return {
      id: bot.id,
      name: bot.name,
      avatarKind: bot.avatarKind,
      avatarColor: bot.avatarColor,
      avatarEmoji: bot.avatarEmoji,
      avatarImageVersion: bot.avatarImageVersion,
    }
  }
  const participant = participantsById.get(botId)
  if (participant) return participantAvatarSubject(participant)
  return {
    id: botId,
    name,
    avatarKind: 'emoji',
    avatarColor: fallbackBotAvatarColor(botId),
    avatarEmoji: fallbackBotAvatarEmoji(botId),
    avatarImageVersion: null,
  }
}

export function ChannelSubView({
  bot,
  onBack,
  onNewConversation,
  onDeleteBot,
}: {
  bot: RemoteWebBotSummary
  onBack: () => void
  onNewConversation: (target: RemoteWebBotSummary) => void
  onDeleteBot: (target: RemoteWebBotSummary) => void
}) {
  const allBots = useRemoteBots((state) => state.bots)
  const degraded = useRemoteBots((state) => state.degraded)
  const detail = useRemoteBots((state) => state.channelsById[bot.id] ?? null)
  const loading = useRemoteBots((state) => Boolean(state.channelLoadingById[bot.id]))
  const error = useRemoteBots((state) => state.channelErrorById[bot.id] ?? null)
  const { loadChannel, markChannelViewed, abortBot, openBot } = useRemoteBots.getState()

  const [filter, setFilter] = useState<BotChannelEventFilter>('all')
  const [searchInput, setSearchInput] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [showDeletedChannelId, setShowDeletedChannelId] = useState<string | null>(null)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const participantListId = useId()

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(searchInput.trim()), SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [searchInput])

  useEffect(() => {
    void loadChannel(bot.id, { filter, query: debouncedSearch || undefined })
  }, [bot.id, filter, debouncedSearch, loadChannel])

  const subBotsSignature = useMemo(
    () =>
      allBots
        .filter((b) => b.id === bot.id || b.parentBotId === bot.id)
        .map(
          (b) =>
            `${b.id}:${b.name}:${b.busy ? 1 : 0}:${b.compacting ? 1 : 0}:${b.cliManualControl ? 1 : 0}:${b.waitingApproval ? 1 : 0}:${b.queuedCount ?? 0}:${b.unread}:${b.backend ?? 'pi'}:${b.cliModel ?? ''}`,
        )
        .join('|'),
    [allBots, bot.id],
  )
  const prevSigRef = useRef(subBotsSignature)
  useEffect(() => {
    if (prevSigRef.current === subBotsSignature) return
    prevSigRef.current = subBotsSignature
    void loadChannel(bot.id, { filter, query: debouncedSearch || undefined })
  }, [subBotsSignature, bot.id, filter, debouncedSearch, loadChannel])

  useEffect(() => {
    if (detail) {
      markChannelViewed(bot.id, detail.latestSeq)
    }
  }, [bot.id, detail?.latestSeq, markChannelViewed])

  useEffect(() => {
    setFilter('all')
    setSearchInput('')
    setDebouncedSearch('')
    setShowDeletedChannelId(null)
  }, [bot.id])

  const botsById = useMemo(() => new Map(allBots.map((b) => [b.id, b])), [allBots])
  const currentNameById = useMemo(() => {
    const map = new Map<string, string>()
    for (const b of allBots) map.set(b.id, b.name)
    if (detail) {
      for (const p of detail.participants) {
        if (p.status !== 'left' && !map.has(p.botId)) {
          map.set(p.botId, p.name)
        }
      }
    }
    return map
  }, [allBots, detail])

  const participants = detail?.participants ?? []
  const participantsById = useMemo(() => new Map(participants.map((p) => [p.botId, p])), [participants])
  const showDeletedForChannel = showDeletedChannelId === bot.id
  const roster = useMemo(
    () => selectChannelRosterParticipants(participants, { showDeleted: showDeletedForChannel }),
    [participants, showDeletedForChannel],
  )
  const showDeleted = showDeletedForChannel && roster.hasDeleted

  useEffect(() => {
    if (detail && !roster.hasDeleted && showDeletedChannelId === bot.id) {
      setShowDeletedChannelId(null)
    }
  }, [bot.id, detail, roster.hasDeleted, showDeletedChannelId])

  const handleLoadOlder = useCallback(async () => {
    if (!detail || !detail.hasMore || detail.oldestSeq === null || loadingOlder) return
    setLoadingOlder(true)
    try {
      await loadChannel(bot.id, {
        beforeSeq: detail.oldestSeq,
        filter,
        query: debouncedSearch || undefined,
        appendOlder: true,
      })
    } finally {
      setLoadingOlder(false)
    }
  }, [bot.id, detail, filter, debouncedSearch, loadingOlder, loadChannel])

  const handleStopSubBot = useCallback(
    async (participant: BotChannelParticipant) => {
      if (participant.role !== 'sub-bot' || participant.status === 'left') return
      await abortBot(participant.botId)
      await loadChannel(bot.id, { filter, query: debouncedSearch || undefined })
    },
    [abortBot, bot.id, filter, debouncedSearch, loadChannel],
  )

  const renderEvent = (ev: BotChannelEvent) => {
    const timeText = formatBotMessageTime(ev.at)
    switch (ev.type) {
      case 'message.posted': {
        const senderName = resolveChannelDisplayName(
          ev.payload.senderBotId,
          ev.payload.senderNameAtSend,
          currentNameById,
        )
        const senderDeleted = !currentNameById.has(ev.payload.senderBotId)
        const displayMentions = resolveChannelEventMentionsForDisplay(ev.payload)
        const hasReply = typeof ev.payload.replyToSeq === 'number'
        const replyAuthorBotId = ev.payload.replyToAuthorBotId
        const replyAuthorName = replyAuthorBotId
          ? resolveChannelDisplayName(
              replyAuthorBotId,
              ev.payload.replyToAuthorNameAtSend ?? replyAuthorBotId,
              currentNameById,
            )
          : ev.payload.replyToAuthorNameAtSend?.trim() || ''
        const replyAuthorDeleted = Boolean(replyAuthorBotId && !currentNameById.has(replyAuthorBotId))
        const projectedText = projectChannelMessageText(ev.payload.text, ev.payload.mentions, currentNameById)
        const senderAvatar = avatarForBotId(ev.payload.senderBotId, senderName, participantsById, botsById)
        return (
          <li
            key={ev.seq}
            className="rw-channel__event rw-channel__event--message"
            data-testid="bot-channel-event"
            data-seq={String(ev.seq)}
            data-event-type={ev.type}
          >
            <div className="rw-channel__event-head">
              <BotAvatar bot={senderAvatar} size="sm" />
              <span className="rw-channel__event-actor" data-deleted={senderDeleted ? 'true' : 'false'}>
                {senderName}
              </span>
              {displayMentions.length > 0 && (
                <>
                  <span className="rw-channel__event-arrow" aria-hidden>
                    →
                  </span>
                  {displayMentions.map((mention) => {
                    const recipientName = resolveChannelDisplayName(
                      mention.botId,
                      mention.nameAtSend,
                      currentNameById,
                    )
                    const recipientDeleted = !currentNameById.has(mention.botId)
                    return (
                      <span
                        key={mention.botId}
                        className={cx(
                          'rw-channel__mention-chip',
                          recipientDeleted && 'rw-channel__mention-chip--deleted',
                        )}
                        data-testid="bot-channel-mention"
                        data-bot-id={mention.botId}
                        data-deleted={recipientDeleted ? 'true' : 'false'}
                      >
                        @{recipientName}
                      </span>
                    )
                  })}
                </>
              )}
              <span className="rw-channel__event-meta">
                <span className="rw-channel__seq">#{ev.seq}</span>
                <span className="rw-channel__time">{timeText}</span>
              </span>
            </div>
            {hasReply && (
              <div
                className="rw-channel__reply-context"
                data-testid="bot-channel-reply-context"
                data-reply-to-seq={String(ev.payload.replyToSeq)}
              >
                <CornerDownRight className="rw-icon-xs rw-channel__reply-icon" aria-hidden />
                <span className="rw-channel__reply-ref">
                  Replying to <span className="rw-channel__seq">#{ev.payload.replyToSeq}</span>
                  {replyAuthorName && (
                    <>
                      {' · '}
                      <span
                        className={cx(
                          'rw-channel__reply-author',
                          replyAuthorDeleted && 'rw-channel__reply-author--deleted',
                        )}
                        data-deleted={replyAuthorDeleted ? 'true' : 'false'}
                      >
                        {replyAuthorName}
                      </span>
                    </>
                  )}
                </span>
                {ev.payload.replyToPreview && (
                  <span className="rw-channel__reply-preview" data-testid="bot-channel-reply-preview">
                    {ev.payload.replyToPreview}
                  </span>
                )}
              </div>
            )}
            {projectedText && (
              <div className="rw-channel__event-body" data-testid="bot-channel-event-text">
                <MarkdownContent source={projectedText} />
              </div>
            )}
            {ev.payload.attachments && ev.payload.attachments.length > 0 && (
              <div className="rw-channel__event-atts">
                {ev.payload.attachments.map((att, index) => (
                  <span key={`${att.name}-${index}`} className="rw-channel__att-pill">
                    {att.name}
                  </span>
                ))}
              </div>
            )}
          </li>
        )
      }
      case 'bot.turn.settled': {
        const botName = resolveChannelDisplayName(ev.payload.botId, ev.payload.botNameAtSend, currentNameById)
        const isError = ev.payload.status === 'error'
        const botAvatar = avatarForBotId(ev.payload.botId, botName, participantsById, botsById)
        return (
          <li
            key={ev.seq}
            className={cx(
              'rw-channel__event rw-channel__event--settled',
              isError && 'rw-channel__event--error',
            )}
            data-testid="bot-channel-event"
            data-seq={String(ev.seq)}
            data-event-type={ev.type}
          >
            <div className="rw-channel__event-head">
              <BotAvatar bot={botAvatar} size="sm" />
              <span className="rw-channel__event-actor">{botName}</span>
              <span
                className={cx(
                  'rw-channel__badge',
                  isError ? 'rw-channel__badge--error' : 'rw-channel__badge--ok',
                )}
              >
                {isError ? (
                  <AlertTriangle className="rw-icon-xs" aria-hidden />
                ) : (
                  <CheckCircle2 className="rw-icon-xs" aria-hidden />
                )}
                {isError ? 'Error' : 'Settled'}
              </span>
              <span className="rw-channel__event-meta">
                <span className="rw-channel__seq">#{ev.seq}</span>
                <span className="rw-channel__time">{timeText}</span>
              </span>
            </div>
            <div className="rw-channel__event-body" data-testid="bot-channel-event-text">
              {ev.payload.summary}
            </div>
          </li>
        )
      }
      case 'channel.created': {
        const ownerName = resolveChannelDisplayName(
          ev.payload.ownerBotId,
          ev.payload.ownerName,
          currentNameById,
        )
        return (
          <li
            key={ev.seq}
            className="rw-channel__event rw-channel__event--lifecycle"
            data-testid="bot-channel-event"
            data-seq={String(ev.seq)}
            data-event-type={ev.type}
          >
            <Hash className="rw-icon-xs rw-channel__lifecycle-icon" aria-hidden />
            <span className="rw-channel__lifecycle-text">
              Channel created by <strong>{ownerName}</strong>
            </span>
            <span className="rw-channel__event-meta">
              <span className="rw-channel__seq">#{ev.seq}</span>
              <span className="rw-channel__time">{timeText}</span>
            </span>
          </li>
        )
      }
      case 'bot.joined': {
        const memberName = resolveChannelDisplayName(ev.payload.botId, ev.payload.botName, currentNameById)
        return (
          <li
            key={ev.seq}
            className="rw-channel__event rw-channel__event--lifecycle"
            data-testid="bot-channel-event"
            data-seq={String(ev.seq)}
            data-event-type={ev.type}
          >
            <UserPlus className="rw-icon-xs rw-channel__lifecycle-icon" aria-hidden />
            <span className="rw-channel__lifecycle-text">
              <strong>{memberName}</strong> joined{ev.payload.role === 'owner' ? ' as owner' : ' the channel'}
            </span>
            <span className="rw-channel__event-meta">
              <span className="rw-channel__seq">#{ev.seq}</span>
              <span className="rw-channel__time">{timeText}</span>
            </span>
          </li>
        )
      }
      case 'bot.left': {
        const memberName = resolveChannelDisplayName(ev.payload.botId, ev.payload.botName, currentNameById)
        return (
          <li
            key={ev.seq}
            className="rw-channel__event rw-channel__event--lifecycle"
            data-testid="bot-channel-event"
            data-seq={String(ev.seq)}
            data-event-type={ev.type}
          >
            <UserMinus className="rw-icon-xs rw-channel__lifecycle-icon" aria-hidden />
            <span className="rw-channel__lifecycle-text">
              <strong>{memberName}</strong> left the channel ({ev.payload.reason})
            </span>
            <span className="rw-channel__event-meta">
              <span className="rw-channel__seq">#{ev.seq}</span>
              <span className="rw-channel__time">{timeText}</span>
            </span>
          </li>
        )
      }
      case 'bot.renamed': {
        return (
          <li
            key={ev.seq}
            className="rw-channel__event rw-channel__event--lifecycle"
            data-testid="bot-channel-event"
            data-seq={String(ev.seq)}
            data-event-type={ev.type}
          >
            <Pencil className="rw-icon-xs rw-channel__lifecycle-icon" aria-hidden />
            <span className="rw-channel__lifecycle-text">
              <strong>{ev.payload.previousName}</strong> renamed to <strong>{ev.payload.newName}</strong>
            </span>
            <span className="rw-channel__event-meta">
              <span className="rw-channel__seq">#{ev.seq}</span>
              <span className="rw-channel__time">{timeText}</span>
            </span>
          </li>
        )
      }
    }
  }

  const events = detail?.events ?? []

  return (
    <div className="rw-subview rw-channel" data-testid="bot-channel-view" data-channel-id={bot.id}>
      <div className="rw-subview__head">
        <button
          type="button"
          className="rw-icon-btn"
          aria-label="Back to chat"
          data-testid="bot-channel-back"
          onClick={onBack}
        >
          <ArrowLeft className="rw-icon" aria-hidden />
        </button>
        <h2 className="rw-subview__title">
          <Radio className="rw-icon" aria-hidden />
          <span>Channel &amp; Sub-bots</span>
        </h2>
        <button
          type="button"
          className="rw-icon-btn"
          aria-label="Refresh channel"
          data-testid="bot-channel-refresh"
          onClick={() => void loadChannel(bot.id, { filter, query: debouncedSearch || undefined })}
        >
          <RefreshCw className="rw-icon" aria-hidden />
        </button>
      </div>

      {/* Participant roster */}
      <section
        className="rw-channel__roster"
        aria-label="Channel participants"
        data-testid="bot-channel-participants"
      >
        <div className="rw-channel__roster-head">
          <span>Participants ({roster.liveCount})</span>
          <div className="rw-channel__roster-meta">
            <span className="rw-channel__roster-hint">Tap a sub-bot to open</span>
            {roster.hasDeleted && (
              <button
                type="button"
                className={cx(
                  'rw-channel__roster-toggle',
                  showDeleted && 'rw-channel__roster-toggle--active',
                )}
                aria-pressed={showDeleted}
                aria-controls={participantListId}
                data-testid="bot-channel-show-deleted-toggle"
                onClick={() => setShowDeletedChannelId((cur) => (cur === bot.id ? null : bot.id))}
              >
                Show deleted bots ({roster.deletedCount})
              </button>
            )}
          </div>
        </div>
        <ul id={participantListId} className="rw-channel__participant-list">
          {roster.visibleParticipants.map((p) => {
            const isLeft = p.status === 'left'
            const isSubBotParticipant = p.role === 'sub-bot'
            const summary = botsById.get(p.botId)
            const isCliParticipant = summary?.backend === 'cli-agent'
            const unreadCount = summary?.unread ?? 0
            const queuedCount = summary?.queuedCount ?? p.queuedCount
            const canOpen = isSubBotParticipant && !isLeft
            const canReset =
              !degraded &&
              !p.busy &&
              !summary?.busy &&
              !summary?.compacting &&
              !summary?.cliManualControl
            return (
              <li
                key={p.botId}
                className={cx(
                  'rw-channel__participant',
                  isLeft && 'rw-channel__participant--left',
                )}
                data-testid="bot-channel-participant"
                data-bot-id={p.botId}
                data-role={p.role}
                data-status={p.status}
              >
                <button
                  type="button"
                  className="rw-channel__participant-btn"
                  disabled={!canOpen}
                  title={
                    isLeft
                      ? `${p.name} left the channel`
                      : isSubBotParticipant
                        ? `Open ${p.name}`
                        : `${p.name} (channel owner)`
                  }
                  onClick={() => {
                    if (canOpen) void openBot(p.botId)
                  }}
                >
                  <BotAvatar bot={participantAvatarSubject(p)} size="sm" />
                  <span className="rw-channel__participant-info">
                    <span className="rw-channel__participant-name">{p.name}</span>
                    <span className="rw-channel__participant-meta">
                      <span className="rw-channel__role-tag">
                        {p.role === 'owner' ? 'Owner' : 'Sub-bot'}
                      </span>
                      {isCliParticipant && !isLeft && (
                        <span className="rw-channel__cli-tag">
                          <Terminal className="rw-icon-xs" aria-hidden />
                          <span>{summary?.cliModel || cliBotHarnessDisplayName(summary?.cliHarnessId)}</span>
                        </span>
                      )}
                      <span className={cx('rw-channel__status', `rw-channel__status--${p.status}`)}>
                        {statusLabel(p.status)}
                      </span>
                      {!isLeft && (p.activeTasks?.activeCount ?? summary?.activeTasks?.activeCount ?? 0) > 0 && (() => {
                        const activeTasksSummary = p.activeTasks ?? summary?.activeTasks ?? null
                        const count = activeTasksSummary?.activeCount ?? 0
                        return (
                          <span
                            className="rw-channel__tasks-pill"
                            data-testid="channel-participant-active-tasks"
                            data-active-tasks={String(count)}
                            title={formatBotActiveTasksTooltip(activeTasksSummary)}
                          >
                            <Hourglass className="rw-icon-xs" aria-hidden />
                            <span>{count} {count === 1 ? 'task' : 'tasks'}</span>
                          </span>
                        )
                      })()}
                      {queuedCount > 0 && !isLeft && (
                        <span className="rw-channel__queued-pill">
                          <Clock className="rw-icon-xs" aria-hidden />
                          <span>{queuedCount}</span>
                        </span>
                      )}
                      {unreadCount > 0 && !isLeft && (
                        <span className="rw-channel__unread-pill" data-testid="channel-subbot-unread">
                          {unreadCount > 99 ? '99+' : unreadCount} unread
                        </span>
                      )}
                      {p.highWaterMark !== null && (
                        <span className="rw-channel__hwm">seq #{p.highWaterMark}</span>
                      )}
                    </span>
                  </span>
                </button>
                {canOpen && (
                  <div className="rw-channel__participant-actions">
                    <button
                      type="button"
                      className="rw-icon-btn"
                      aria-label={`Open ${p.name}`}
                      title={`Open ${p.name}`}
                      data-testid="channel-subbot-open"
                      onClick={() => void openBot(p.botId)}
                    >
                      <ArrowUpRight className="rw-icon" aria-hidden />
                    </button>
                    <button
                      type="button"
                      className="rw-icon-btn"
                      aria-label={`Stop ${p.name}`}
                      title={p.busy ? `Stop ${p.name}` : `${p.name} is idle`}
                      disabled={!p.busy && !summary?.busy}
                      data-testid="channel-subbot-stop"
                      onClick={() => void handleStopSubBot(p)}
                    >
                      <Square className="rw-icon" aria-hidden />
                    </button>
                    {summary && (
                      <button
                        type="button"
                        className="rw-icon-btn"
                        aria-label={`New conversation for ${p.name}`}
                        title="New conversation"
                        disabled={!canReset}
                        data-testid="channel-subbot-new-conversation"
                        onClick={() => onNewConversation(summary)}
                      >
                        <RotateCcw className="rw-icon" aria-hidden />
                      </button>
                    )}
                    {summary && (
                      <button
                        type="button"
                        className="rw-icon-btn rw-icon-btn--danger"
                        aria-label={`Delete ${p.name}`}
                        title={`Delete ${p.name}`}
                        disabled={Boolean(degraded)}
                        data-testid="channel-subbot-delete"
                        onClick={() => onDeleteBot(summary)}
                      >
                        <Trash2 className="rw-icon" aria-hidden />
                      </button>
                    )}
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      </section>

      {/* Search & filter toolbar */}
      <div className="rw-channel__toolbar" data-testid="bot-channel-toolbar">
        <div className="rw-search-box rw-channel__search">
          <Search className="rw-icon" aria-hidden />
          <input
            type="text"
            className="rw-search-box__input"
            placeholder="Search channel events…"
            aria-label="Search channel events"
            data-testid="bot-channel-search"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
          />
          {searchInput && (
            <button
              type="button"
              className="rw-icon-btn"
              aria-label="Clear channel search"
              onClick={() => setSearchInput('')}
            >
              <X className="rw-icon" aria-hidden />
            </button>
          )}
        </div>
        <div className="rw-filter-chips" role="group" aria-label="Filter channel events">
          {(
            [
              { id: 'all', label: 'All' },
              { id: 'messages', label: 'Messages' },
              { id: 'lifecycle', label: 'Lifecycle' },
            ] as const
          ).map((chip) => (
            <button
              key={chip.id}
              type="button"
              className={cx('rw-filter-chip', filter === chip.id && 'rw-filter-chip--active')}
              aria-pressed={filter === chip.id}
              data-testid={`bot-channel-filter-${chip.id}`}
              onClick={() => setFilter(chip.id)}
            >
              {chip.id === 'messages' && <MessageSquare className="rw-icon-xs" aria-hidden />}
              <span>{chip.label}</span>
            </button>
          ))}
        </div>
      </div>

      {/* Event stream */}
      <div className="rw-channel__stream" data-testid="bot-channel-events">
        {error && (
          <div className="rw-banner rw-banner--danger">
            <span>{error}</span>
            <button
              type="button"
              className="rw-btn rw-btn--sm"
              onClick={() => void loadChannel(bot.id, { filter, query: debouncedSearch || undefined })}
            >
              Retry
            </button>
          </div>
        )}
        {loading && !detail ? (
          <div className="rw-empty">
            <LoaderCircle className="rw-icon rw-spin" aria-hidden />
            <span>Loading channel…</span>
          </div>
        ) : events.length === 0 ? (
          <div className="rw-empty">
            <strong>{debouncedSearch || filter !== 'all' ? 'No matching events' : 'No channel events yet'}</strong>
            <p>
              {debouncedSearch || filter !== 'all'
                ? 'Try clearing your search or switching event filters.'
                : 'Sub-bots and channel activity for this bot will appear here live.'}
            </p>
          </div>
        ) : (
          <>
            {detail?.hasMore && (
              <div className="rw-channel__more">
                <button
                  type="button"
                  className="rw-btn rw-btn--sm"
                  disabled={loadingOlder}
                  data-testid="bot-channel-load-older"
                  onClick={() => void handleLoadOlder()}
                >
                  {loadingOlder ? 'Loading older…' : 'Load older events'}
                </button>
              </div>
            )}
            <ul className="rw-channel__event-list">{events.map(renderEvent)}</ul>
          </>
        )}
      </div>
    </div>
  )
}
