/**
 * Remote Web Team sub-view for a top-level bot (team leader).
 *
 * Provides leader-accessible navigation to direct team members (open full member
 * detail view, stop, new conversation, delete) alongside a live-updating,
 * searchable, filterable read-only stream of team activity events.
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
  RefreshCw,
  RotateCcw,
  Search,
  Square,
  Terminal,
  Trash2,
  UserMinus,
  UserPlus,
  Users,
  X,
} from 'lucide-react'
import {
  cliBotHarnessDisplayName,
  fallbackBotAvatarColor,
  fallbackBotAvatarEmoji,
  formatBotActiveTasksTooltip,
  formatBotMessageTime,
  projectTeamMessageText,
  resolveTeamDisplayName,
  resolveTeamEventMentionsForDisplay,
  selectTeamRosterParticipants,
  type BotAvatarColorId,
  type BotTeamEvent,
  type BotTeamEventFilter,
  type BotTeamParticipant,
} from '@shared/bots'
import type { RemoteWebBotSummary } from '@shared/remoteWeb'
import { cx } from '@renderer/util/cx'
import { useRemoteBots } from '../store'
import { MarkdownContent } from './MarkdownContent'
import { BotAvatar, type RemoteBotAvatarSubject } from './TranscriptView'

const SEARCH_DEBOUNCE_MS = 200

function statusLabel(status: BotTeamParticipant['status']): string {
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

function participantAvatarSubject(p: BotTeamParticipant): RemoteBotAvatarSubject {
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
  participantsById: ReadonlyMap<string, BotTeamParticipant>,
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

export function TeamSubView({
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
  const detail = useRemoteBots((state) => state.teamsById[bot.id] ?? null)
  const loading = useRemoteBots((state) => Boolean(state.teamLoadingById[bot.id]))
  const error = useRemoteBots((state) => state.teamErrorById[bot.id] ?? null)
  const { loadTeam, markTeamViewed, abortBot, openBot } = useRemoteBots.getState()

  const [filter, setFilter] = useState<BotTeamEventFilter>('all')
  const [searchInput, setSearchInput] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [showDeletedTeamId, setShowDeletedTeamId] = useState<string | null>(null)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const participantListId = useId()

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(searchInput.trim()), SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [searchInput])

  useEffect(() => {
    void loadTeam(bot.id, { filter, query: debouncedSearch || undefined })
  }, [bot.id, filter, debouncedSearch, loadTeam])

  const membersSignature = useMemo(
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
  const prevSigRef = useRef(membersSignature)
  useEffect(() => {
    if (prevSigRef.current === membersSignature) return
    prevSigRef.current = membersSignature
    void loadTeam(bot.id, { filter, query: debouncedSearch || undefined })
  }, [membersSignature, bot.id, filter, debouncedSearch, loadTeam])

  useEffect(() => {
    if (detail) {
      markTeamViewed(bot.id, detail.latestSeq)
    }
  }, [bot.id, detail?.latestSeq, markTeamViewed])

  useEffect(() => {
    setFilter('all')
    setSearchInput('')
    setDebouncedSearch('')
    setShowDeletedTeamId(null)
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
  const showDeletedForTeam = showDeletedTeamId === bot.id
  const roster = useMemo(
    () => selectTeamRosterParticipants(participants, { showDeleted: showDeletedForTeam }),
    [participants, showDeletedForTeam],
  )
  const showDeleted = showDeletedForTeam && roster.hasDeleted
  const hasLiveMembers = useMemo(
    () => participants.some((p) => p.role === 'member' && p.status !== 'left'),
    [participants],
  )

  useEffect(() => {
    if (detail && !roster.hasDeleted && showDeletedTeamId === bot.id) {
      setShowDeletedTeamId(null)
    }
  }, [bot.id, detail, roster.hasDeleted, showDeletedTeamId])

  const handleLoadOlder = useCallback(async () => {
    if (!detail || !detail.hasMore || detail.oldestSeq === null || loadingOlder) return
    setLoadingOlder(true)
    try {
      await loadTeam(bot.id, {
        beforeSeq: detail.oldestSeq,
        filter,
        query: debouncedSearch || undefined,
        appendOlder: true,
      })
    } finally {
      setLoadingOlder(false)
    }
  }, [bot.id, detail, filter, debouncedSearch, loadingOlder, loadTeam])

  const handleStopMember = useCallback(
    async (participant: BotTeamParticipant) => {
      if (participant.role !== 'member' || participant.status === 'left') return
      await abortBot(participant.botId)
      await loadTeam(bot.id, { filter, query: debouncedSearch || undefined })
    },
    [abortBot, bot.id, filter, debouncedSearch, loadTeam],
  )

  const renderEvent = (ev: BotTeamEvent) => {
    const timeText = formatBotMessageTime(ev.at)
    switch (ev.type) {
      case 'message.posted': {
        const senderName = resolveTeamDisplayName(
          ev.payload.senderBotId,
          ev.payload.senderNameAtSend,
          currentNameById,
        )
        const senderDeleted = !currentNameById.has(ev.payload.senderBotId)
        const displayMentions = resolveTeamEventMentionsForDisplay(ev.payload)
        const hasReply = typeof ev.payload.replyToSeq === 'number'
        const replyAuthorBotId = ev.payload.replyToAuthorBotId
        const replyAuthorName = replyAuthorBotId
          ? resolveTeamDisplayName(
              replyAuthorBotId,
              ev.payload.replyToAuthorNameAtSend ?? replyAuthorBotId,
              currentNameById,
            )
          : ev.payload.replyToAuthorNameAtSend?.trim() || ''
        const replyAuthorDeleted = Boolean(replyAuthorBotId && !currentNameById.has(replyAuthorBotId))
        const projectedText = projectTeamMessageText(ev.payload.text, ev.payload.mentions, currentNameById)
        const senderAvatar = avatarForBotId(ev.payload.senderBotId, senderName, participantsById, botsById)
        return (
          <li
            key={ev.seq}
            className="rw-team__event rw-team__event--message"
            data-testid="bot-team-event"
            data-seq={String(ev.seq)}
            data-event-type={ev.type}
          >
            <div className="rw-team__event-head">
              <BotAvatar bot={senderAvatar} size="sm" />
              <span className="rw-team__event-actor" data-deleted={senderDeleted ? 'true' : 'false'}>
                {senderName}
              </span>
              {displayMentions.length > 0 && (
                <>
                  <span className="rw-team__event-arrow" aria-hidden>
                    →
                  </span>
                  {displayMentions.map((mention) => {
                    const recipientName = resolveTeamDisplayName(
                      mention.botId,
                      mention.nameAtSend,
                      currentNameById,
                    )
                    const recipientDeleted = !currentNameById.has(mention.botId)
                    return (
                      <span
                        key={mention.botId}
                        className={cx(
                          'rw-team__mention-chip',
                          recipientDeleted && 'rw-team__mention-chip--deleted',
                        )}
                        data-testid="bot-team-mention"
                        data-bot-id={mention.botId}
                        data-deleted={recipientDeleted ? 'true' : 'false'}
                      >
                        @{recipientName}
                      </span>
                    )
                  })}
                </>
              )}
              <span className="rw-team__event-meta">
                <span className="rw-team__seq">#{ev.seq}</span>
                <span className="rw-team__time">{timeText}</span>
              </span>
            </div>
            {hasReply && (
              <div
                className="rw-team__reply-context"
                data-testid="bot-team-reply-context"
                data-reply-to-seq={String(ev.payload.replyToSeq)}
              >
                <CornerDownRight className="rw-icon-xs rw-team__reply-icon" aria-hidden />
                <span className="rw-team__reply-ref">
                  Replying to <span className="rw-team__seq">#{ev.payload.replyToSeq}</span>
                  {replyAuthorName && (
                    <>
                      {' · '}
                      <span
                        className={cx(
                          'rw-team__reply-author',
                          replyAuthorDeleted && 'rw-team__reply-author--deleted',
                        )}
                        data-deleted={replyAuthorDeleted ? 'true' : 'false'}
                      >
                        {replyAuthorName}
                      </span>
                    </>
                  )}
                </span>
                {ev.payload.replyToPreview && (
                  <span className="rw-team__reply-preview" data-testid="bot-team-reply-preview">
                    {ev.payload.replyToPreview}
                  </span>
                )}
              </div>
            )}
            {projectedText && (
              <div className="rw-team__event-body" data-testid="bot-team-event-text">
                <MarkdownContent source={projectedText} />
              </div>
            )}
            {ev.payload.attachments && ev.payload.attachments.length > 0 && (
              <div className="rw-team__event-atts">
                {ev.payload.attachments.map((att, index) => (
                  <span key={`${att.name}-${index}`} className="rw-team__att-pill">
                    {att.name}
                  </span>
                ))}
              </div>
            )}
          </li>
        )
      }
      case 'bot.turn.settled': {
        const botName = resolveTeamDisplayName(ev.payload.botId, ev.payload.botNameAtSend, currentNameById)
        const isError = ev.payload.status === 'error'
        const botAvatar = avatarForBotId(ev.payload.botId, botName, participantsById, botsById)
        return (
          <li
            key={ev.seq}
            className={cx(
              'rw-team__event rw-team__event--settled',
              isError && 'rw-team__event--error',
            )}
            data-testid="bot-team-event"
            data-seq={String(ev.seq)}
            data-event-type={ev.type}
          >
            <div className="rw-team__event-head">
              <BotAvatar bot={botAvatar} size="sm" />
              <span className="rw-team__event-actor">{botName}</span>
              <span
                className={cx(
                  'rw-team__badge',
                  isError ? 'rw-team__badge--error' : 'rw-team__badge--ok',
                )}
              >
                {isError ? (
                  <AlertTriangle className="rw-icon-xs" aria-hidden />
                ) : (
                  <CheckCircle2 className="rw-icon-xs" aria-hidden />
                )}
                {isError ? 'Error' : 'Settled'}
              </span>
              <span className="rw-team__event-meta">
                <span className="rw-team__seq">#{ev.seq}</span>
                <span className="rw-team__time">{timeText}</span>
              </span>
            </div>
            <div className="rw-team__event-body" data-testid="bot-team-event-text">
              {ev.payload.summary}
            </div>
          </li>
        )
      }
      case 'team.created': {
        const leaderName = resolveTeamDisplayName(
          ev.payload.leaderBotId,
          ev.payload.leaderName,
          currentNameById,
        )
        return (
          <li
            key={ev.seq}
            className="rw-team__event rw-team__event--lifecycle"
            data-testid="bot-team-event"
            data-seq={String(ev.seq)}
            data-event-type={ev.type}
          >
            <Hash className="rw-icon-xs rw-team__lifecycle-icon" aria-hidden />
            <span className="rw-team__lifecycle-text">
              Team created by <strong>{leaderName}</strong>
            </span>
            <span className="rw-team__event-meta">
              <span className="rw-team__seq">#{ev.seq}</span>
              <span className="rw-team__time">{timeText}</span>
            </span>
          </li>
        )
      }
      case 'bot.joined': {
        const memberName = resolveTeamDisplayName(ev.payload.botId, ev.payload.botName, currentNameById)
        return (
          <li
            key={ev.seq}
            className="rw-team__event rw-team__event--lifecycle"
            data-testid="bot-team-event"
            data-seq={String(ev.seq)}
            data-event-type={ev.type}
          >
            <UserPlus className="rw-icon-xs rw-team__lifecycle-icon" aria-hidden />
            <span className="rw-team__lifecycle-text">
              <strong>{memberName}</strong> joined{ev.payload.role === 'leader' ? ' as team leader' : ' the team'}
            </span>
            <span className="rw-team__event-meta">
              <span className="rw-team__seq">#{ev.seq}</span>
              <span className="rw-team__time">{timeText}</span>
            </span>
          </li>
        )
      }
      case 'bot.left': {
        const memberName = resolveTeamDisplayName(ev.payload.botId, ev.payload.botName, currentNameById)
        return (
          <li
            key={ev.seq}
            className="rw-team__event rw-team__event--lifecycle"
            data-testid="bot-team-event"
            data-seq={String(ev.seq)}
            data-event-type={ev.type}
          >
            <UserMinus className="rw-icon-xs rw-team__lifecycle-icon" aria-hidden />
            <span className="rw-team__lifecycle-text">
              <strong>{memberName}</strong> left the team ({ev.payload.reason})
            </span>
            <span className="rw-team__event-meta">
              <span className="rw-team__seq">#{ev.seq}</span>
              <span className="rw-team__time">{timeText}</span>
            </span>
          </li>
        )
      }
      case 'bot.renamed': {
        return (
          <li
            key={ev.seq}
            className="rw-team__event rw-team__event--lifecycle"
            data-testid="bot-team-event"
            data-seq={String(ev.seq)}
            data-event-type={ev.type}
          >
            <Pencil className="rw-icon-xs rw-team__lifecycle-icon" aria-hidden />
            <span className="rw-team__lifecycle-text">
              <strong>{ev.payload.previousName}</strong> renamed to <strong>{ev.payload.newName}</strong>
            </span>
            <span className="rw-team__event-meta">
              <span className="rw-team__seq">#{ev.seq}</span>
              <span className="rw-team__time">{timeText}</span>
            </span>
          </li>
        )
      }
    }
  }

  const events = detail?.events ?? []

  return (
    <div className="rw-subview rw-team" data-testid="bot-team-view" data-team-id={bot.id}>
      <div className="rw-subview__head">
        <button
          type="button"
          className="rw-icon-btn"
          aria-label="Back to chat"
          data-testid="bot-team-back"
          onClick={onBack}
        >
          <ArrowLeft className="rw-icon" aria-hidden />
        </button>
        <h2 className="rw-subview__title">
          <Users className="rw-icon" aria-hidden />
          <span>Team</span>
        </h2>
        <button
          type="button"
          className="rw-icon-btn"
          aria-label="Refresh team"
          data-testid="bot-team-refresh"
          onClick={() => void loadTeam(bot.id, { filter, query: debouncedSearch || undefined })}
        >
          <RefreshCw className="rw-icon" aria-hidden />
        </button>
      </div>

      {/* Team roster */}
      <section
        className="rw-team__roster"
        aria-label="Team roster"
        data-testid="bot-team-participants"
      >
        <div className="rw-team__roster-head">
          <span>Team ({roster.liveCount})</span>
          <div className="rw-team__roster-meta">
            <span className="rw-team__roster-hint">Tap a team member to open</span>
            {roster.hasDeleted && (
              <button
                type="button"
                className={cx(
                  'rw-team__roster-toggle',
                  showDeleted && 'rw-team__roster-toggle--active',
                )}
                aria-pressed={showDeleted}
                aria-controls={participantListId}
                data-testid="bot-team-show-deleted-toggle"
                onClick={() => setShowDeletedTeamId((cur) => (cur === bot.id ? null : bot.id))}
              >
                Show deleted bots ({roster.deletedCount})
              </button>
            )}
          </div>
        </div>
        <ul id={participantListId} className="rw-team__participant-list">
          {roster.visibleParticipants.map((p) => {
            const isLeft = p.status === 'left'
            const isMemberParticipant = p.role === 'member'
            const summary = botsById.get(p.botId)
            const isCliParticipant = summary?.backend === 'cli-agent'
            const unreadCount = summary?.unread ?? 0
            const queuedCount = summary?.queuedCount ?? p.queuedCount
            const canOpen = isMemberParticipant && !isLeft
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
                  'rw-team__participant',
                  isLeft && 'rw-team__participant--left',
                )}
                data-testid="bot-team-participant"
                data-bot-id={p.botId}
                data-role={p.role}
                data-status={p.status}
              >
                <button
                  type="button"
                  className="rw-team__participant-btn"
                  disabled={!canOpen}
                  title={
                    isLeft
                      ? `${p.name} left the team`
                      : isMemberParticipant
                        ? `Open ${p.name}`
                        : `${p.name} (team leader)`
                  }
                  onClick={() => {
                    if (canOpen) void openBot(p.botId)
                  }}
                >
                  <BotAvatar bot={participantAvatarSubject(p)} size="sm" />
                  <span className="rw-team__participant-info">
                    <span className="rw-team__participant-name">{p.name}</span>
                    <span className="rw-team__participant-meta">
                      <span className="rw-team__role-tag">
                        {p.role === 'leader' ? 'Team leader' : 'Team member'}
                      </span>
                      {isCliParticipant && !isLeft && (
                        <span className="rw-team__cli-tag">
                          <Terminal className="rw-icon-xs" aria-hidden />
                          <span>{summary?.cliModel || cliBotHarnessDisplayName(summary?.cliHarnessId)}</span>
                        </span>
                      )}
                      <span className={cx('rw-team__status', `rw-team__status--${p.status}`)}>
                        {statusLabel(p.status)}
                      </span>
                      {!isLeft && (p.activeTasks?.activeCount ?? summary?.activeTasks?.activeCount ?? 0) > 0 && (() => {
                        const activeTasksSummary = p.activeTasks ?? summary?.activeTasks ?? null
                        const count = activeTasksSummary?.activeCount ?? 0
                        return (
                          <span
                            className="rw-team__tasks-pill"
                            data-testid="team-participant-active-tasks"
                            data-active-tasks={String(count)}
                            title={formatBotActiveTasksTooltip(activeTasksSummary)}
                          >
                            <Hourglass className="rw-icon-xs" aria-hidden />
                            <span>{count} {count === 1 ? 'task' : 'tasks'}</span>
                          </span>
                        )
                      })()}
                      {queuedCount > 0 && !isLeft && (
                        <span className="rw-team__queued-pill">
                          <Clock className="rw-icon-xs" aria-hidden />
                          <span>{queuedCount}</span>
                        </span>
                      )}
                      {unreadCount > 0 && !isLeft && (
                        <span className="rw-team__unread-pill" data-testid="team-member-unread">
                          {unreadCount > 99 ? '99+' : unreadCount} unread
                        </span>
                      )}
                      {p.highWaterMark !== null && (
                        <span className="rw-team__hwm">seq #{p.highWaterMark}</span>
                      )}
                    </span>
                  </span>
                </button>
                {canOpen && (
                  <div className="rw-team__participant-actions">
                    <button
                      type="button"
                      className="rw-icon-btn"
                      aria-label={`Open ${p.name}`}
                      title={`Open ${p.name}`}
                      data-testid="team-member-open"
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
                      data-testid="team-member-stop"
                      onClick={() => void handleStopMember(p)}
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
                        data-testid="team-member-new-conversation"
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
                        data-testid="team-member-delete"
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
        {detail && !hasLiveMembers && (
          <p className="rw-team__empty-members" data-testid="bot-team-empty-members">
            No team members yet.
          </p>
        )}
      </section>

      {/* Search & filter toolbar */}
      <div className="rw-team__toolbar" data-testid="bot-team-toolbar">
        <div className="rw-search-box rw-team__search">
          <Search className="rw-icon" aria-hidden />
          <input
            type="text"
            className="rw-search-box__input"
            placeholder="Search team activity…"
            aria-label="Search team activity"
            data-testid="bot-team-search"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
          />
          {searchInput && (
            <button
              type="button"
              className="rw-icon-btn"
              aria-label="Clear team activity search"
              onClick={() => setSearchInput('')}
            >
              <X className="rw-icon" aria-hidden />
            </button>
          )}
        </div>
        <div className="rw-filter-chips" role="group" aria-label="Filter team activity">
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
              data-testid={`bot-team-filter-${chip.id}`}
              onClick={() => setFilter(chip.id)}
            >
              {chip.id === 'messages' && <MessageSquare className="rw-icon-xs" aria-hidden />}
              <span>{chip.label}</span>
            </button>
          ))}
        </div>
      </div>

      {/* Team activity stream */}
      <div className="rw-team__stream" data-testid="bot-team-events">
        {error && (
          <div className="rw-banner rw-banner--danger">
            <span>{error}</span>
            <button
              type="button"
              className="rw-btn rw-btn--sm"
              onClick={() => void loadTeam(bot.id, { filter, query: debouncedSearch || undefined })}
            >
              Retry
            </button>
          </div>
        )}
        {loading && !detail ? (
          <div className="rw-empty">
            <LoaderCircle className="rw-icon rw-spin" aria-hidden />
            <span>Loading team…</span>
          </div>
        ) : events.length === 0 ? (
          <div className="rw-empty">
            <strong>{debouncedSearch || filter !== 'all' ? 'No matching activity' : 'No team activity yet'}</strong>
            <p>
              {debouncedSearch || filter !== 'all'
                ? 'Try clearing your search or switching activity filters.'
                : 'Team members and team activity for this bot will appear here live.'}
            </p>
          </div>
        ) : (
          <>
            {detail?.hasMore && (
              <div className="rw-team__more">
                <button
                  type="button"
                  className="rw-btn rw-btn--sm"
                  disabled={loadingOlder}
                  data-testid="bot-team-load-older"
                  onClick={() => void handleLoadOlder()}
                >
                  {loadingOlder ? 'Loading older…' : 'Load older activity'}
                </button>
              </div>
            )}
            <ul className="rw-team__event-list">{events.map(renderEvent)}</ul>
          </>
        )}
      </div>
    </div>
  )
}
