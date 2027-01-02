/**
 * Remote Web Team messages sub-view for a top-level bot (team leader).
 *
 * Provides a live-updating, searchable, filterable read-only stream of team
 * activity events (`team.created`, `bot.joined`, `bot.left`, `bot.renamed`,
 * `message.posted`, `bot.turn.settled`) with participant-backed sender names,
 * avatars, reply context, and mention attribution.
 *
 * Team roster management lives in `MembersSubView`.
 * Zero inline styles (strict `style-src 'self'` CSP compliance).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  CornerDownRight,
  Hash,
  LoaderCircle,
  Megaphone,
  MessageSquare,
  MessagesSquare,
  Pencil,
  RefreshCw,
  Search,
  UserMinus,
  UserPlus,
  X,
} from 'lucide-react'
import {
  deriveBotNameSlug,
  fallbackBotAvatarColor,
  fallbackBotAvatarEmoji,
  findTeamNameCollisions,
  formatBotMessageTime,
  isReservedTeamMemberSlug,
  projectTeamMessageText,
  resolveTeamEventMentionsForDisplay,
  resolveTeamMemberAttribution,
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
}: {
  bot: RemoteWebBotSummary
  onBack: () => void
}) {
  const allBots = useRemoteBots((state) => state.bots)
  const detail = useRemoteBots((state) => state.teamsById[bot.id] ?? null)
  const loading = useRemoteBots((state) => Boolean(state.teamLoadingById[bot.id]))
  const error = useRemoteBots((state) => state.teamErrorById[bot.id] ?? null)
  const { loadTeam, markTeamViewed } = useRemoteBots.getState()

  const [filter, setFilter] = useState<BotTeamEventFilter>('all')
  const [searchInput, setSearchInput] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [loadingOlder, setLoadingOlder] = useState(false)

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
            `${b.id}:${b.name}:${b.disabled ? 1 : 0}:${b.busy ? 1 : 0}:${b.compacting ? 1 : 0}:${b.cliManualControl ? 1 : 0}:${b.waitingApproval ? 1 : 0}:${b.queuedCount ?? 0}:${b.unread}:${b.backend ?? 'pi'}:${b.cliModel ?? ''}`,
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
  const teamCollisions = useMemo(() => {
    if (detail?.nameCollisions && detail.nameCollisions.length > 0) {
      return detail.nameCollisions
    }
    const liveMembers = participants
      .filter((p) => p.status !== 'left')
      .map((p) => ({ id: p.botId, name: p.name }))
    if (liveMembers.length === 0) return []
    return findTeamNameCollisions(liveMembers).issues
  }, [detail?.nameCollisions, participants])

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

  const renderEvent = (ev: BotTeamEvent) => {
    const timeText = formatBotMessageTime(ev.at)
    switch (ev.type) {
      case 'message.posted': {
        const senderAttr = resolveTeamMemberAttribution(
          ev.payload.senderBotId,
          ev.payload.senderNameAtSend,
          currentNameById,
        )
        const displayMentions = resolveTeamEventMentionsForDisplay(ev.payload)
        const isBroadcast = ev.payload.mentionAll === true
        const resolvedRecipients = displayMentions.map((mention) => ({
          mention,
          attr: resolveTeamMemberAttribution(mention.botId, mention.nameAtSend, currentNameById),
        }))
        const broadcastCountLabel = `${resolvedRecipients.length} ${resolvedRecipients.length === 1 ? 'member' : 'members'}`
        const broadcastRecipientNames = resolvedRecipients
          .map(({ attr }) =>
            attr.slug
              ? `${attr.mention} (${attr.displayName}${attr.deleted ? ', removed' : ''})`
              : `${attr.displayName}${attr.deleted ? ' (removed)' : ''}`,
          )
          .join(', ')
        const broadcastAriaLabel =
          resolvedRecipients.length > 0
            ? `Broadcast to all (${broadcastCountLabel}): ${broadcastRecipientNames}`
            : 'Broadcast to all team members'
        const hasReply = typeof ev.payload.replyToSeq === 'number'
        const replyAuthorBotId = ev.payload.replyToAuthorBotId
        const replyAuthorAttr = replyAuthorBotId
          ? resolveTeamMemberAttribution(
              replyAuthorBotId,
              ev.payload.replyToAuthorNameAtSend ?? replyAuthorBotId,
              currentNameById,
            )
          : null
        const replyAuthorFallback = ev.payload.replyToAuthorNameAtSend?.trim() || ''
        const projectedText = projectTeamMessageText(ev.payload.text, ev.payload.mentions, currentNameById)
        const senderAvatar = avatarForBotId(
          ev.payload.senderBotId,
          senderAttr.displayName,
          participantsById,
          botsById,
        )
        return (
          <li
            key={ev.seq}
            className={cx(
              'rw-team__event rw-team__event--message',
              isBroadcast && 'rw-team__event--broadcast',
            )}
            data-testid="bot-team-event"
            data-seq={String(ev.seq)}
            data-event-type={ev.type}
            data-mention-all={isBroadcast ? 'true' : 'false'}
          >
            <div className="rw-team__event-head">
              <BotAvatar bot={senderAvatar} size="sm" />
              <span
                className="rw-team__event-actor"
                data-deleted={senderAttr.deleted ? 'true' : 'false'}
                data-slug={senderAttr.slug ?? ''}
                title={senderAttr.displayName}
              >
                {senderAttr.mention}
              </span>
              {senderAttr.slug && (
                <span className="rw-team__event-display-name" title={senderAttr.displayName}>
                  {senderAttr.displayName}
                </span>
              )}
              {isBroadcast ? (
                <>
                  <span className="rw-team__event-arrow" aria-hidden>
                    →
                  </span>
                  <span
                    className="rw-team__broadcast-badge"
                    data-testid="bot-team-broadcast-badge"
                    aria-label={broadcastAriaLabel}
                    title={broadcastAriaLabel}
                  >
                    <Megaphone className="rw-icon-xs rw-team__broadcast-icon" aria-hidden />
                    <span>@all</span>
                    {resolvedRecipients.length > 0 && (
                      <span className="rw-team__broadcast-count">· {broadcastCountLabel}</span>
                    )}
                  </span>
                </>
              ) : (
                resolvedRecipients.length > 0 && (
                  <>
                    <span className="rw-team__event-arrow" aria-hidden>
                      →
                    </span>
                    {resolvedRecipients.map(({ mention, attr: recipientAttr }) => (
                      <span
                        key={mention.botId}
                        className={cx(
                          'rw-team__mention-chip',
                          recipientAttr.deleted && 'rw-team__mention-chip--deleted',
                        )}
                        data-testid="bot-team-mention"
                        data-bot-id={mention.botId}
                        data-slug={recipientAttr.slug ?? ''}
                        data-deleted={recipientAttr.deleted ? 'true' : 'false'}
                        title={recipientAttr.displayName}
                      >
                        {recipientAttr.mention}
                      </span>
                    ))}
                  </>
                )
              )}
              <span className="rw-team__event-meta">
                <span className="rw-team__seq">#{ev.seq}</span>
                <span className="rw-team__time">{timeText}</span>
              </span>
            </div>
            {isBroadcast && resolvedRecipients.length > 0 && (
              <details
                className="rw-team__broadcast-recipients"
                data-testid="bot-team-broadcast-recipients"
              >
                <summary
                  className="rw-team__broadcast-summary"
                  data-testid="bot-team-broadcast-recipients-toggle"
                >
                  Sent to {broadcastCountLabel}
                </summary>
                <div
                  className="rw-team__broadcast-list"
                  role="list"
                  aria-label={`Expanded @all recipients (${broadcastCountLabel})`}
                >
                  {resolvedRecipients.map(({ mention, attr: recipientAttr }) => (
                    <span
                      key={mention.botId}
                      role="listitem"
                      className={cx(
                        'rw-team__mention-chip',
                        recipientAttr.deleted && 'rw-team__mention-chip--deleted',
                      )}
                      data-testid="bot-team-mention"
                      data-bot-id={mention.botId}
                      data-slug={recipientAttr.slug ?? ''}
                      data-deleted={recipientAttr.deleted ? 'true' : 'false'}
                      title={
                        recipientAttr.deleted
                          ? `${recipientAttr.displayName} (removed)`
                          : recipientAttr.displayName
                      }
                    >
                      <span>{recipientAttr.mention}</span>
                      {recipientAttr.slug && (
                        <span className="rw-team__mention-name">
                          ({recipientAttr.displayName}
                          {recipientAttr.deleted ? ' · removed' : ''})
                        </span>
                      )}
                      {!recipientAttr.slug && recipientAttr.deleted && (
                        <span className="rw-team__mention-name">(removed)</span>
                      )}
                    </span>
                  ))}
                </div>
              </details>
            )}
            {hasReply && (
              <div
                className="rw-team__reply-context"
                data-testid="bot-team-reply-context"
                data-reply-to-seq={String(ev.payload.replyToSeq)}
              >
                <CornerDownRight className="rw-icon-xs rw-team__reply-icon" aria-hidden />
                <span className="rw-team__reply-ref">
                  Replying to <span className="rw-team__seq">#{ev.payload.replyToSeq}</span>
                  {(replyAuthorAttr || replyAuthorFallback) && (
                    <>
                      {' · '}
                      <span
                        className={cx(
                          'rw-team__reply-author',
                          replyAuthorAttr?.deleted && 'rw-team__reply-author--deleted',
                        )}
                        data-deleted={replyAuthorAttr?.deleted ? 'true' : 'false'}
                        data-slug={replyAuthorAttr?.slug ?? ''}
                        title={replyAuthorAttr?.displayName ?? replyAuthorFallback}
                      >
                        {replyAuthorAttr ? replyAuthorAttr.mention : replyAuthorFallback}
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
        const botAttr = resolveTeamMemberAttribution(ev.payload.botId, ev.payload.botNameAtSend, currentNameById)
        const isError = ev.payload.status === 'error'
        const botAvatar = avatarForBotId(ev.payload.botId, botAttr.displayName, participantsById, botsById)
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
              <span
                className="rw-team__event-actor"
                data-slug={botAttr.slug ?? ''}
                title={botAttr.displayName}
              >
                {botAttr.mention}
              </span>
              {botAttr.slug && (
                <span className="rw-team__event-display-name" title={botAttr.displayName}>
                  {botAttr.displayName}
                </span>
              )}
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
        const leaderAttr = resolveTeamMemberAttribution(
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
              Team created by <strong title={leaderAttr.displayName}>{leaderAttr.mention}</strong>
              {leaderAttr.slug ? ` (${leaderAttr.displayName})` : ''}
            </span>
            <span className="rw-team__event-meta">
              <span className="rw-team__seq">#{ev.seq}</span>
              <span className="rw-team__time">{timeText}</span>
            </span>
          </li>
        )
      }
      case 'bot.joined': {
        const memberAttr = resolveTeamMemberAttribution(ev.payload.botId, ev.payload.botName, currentNameById)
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
              <strong title={memberAttr.displayName}>{memberAttr.mention}</strong>
              {memberAttr.slug ? ` (${memberAttr.displayName})` : ''} joined
              {ev.payload.role === 'leader' ? ' as team leader' : ' the team'}
            </span>
            <span className="rw-team__event-meta">
              <span className="rw-team__seq">#{ev.seq}</span>
              <span className="rw-team__time">{timeText}</span>
            </span>
          </li>
        )
      }
      case 'bot.left': {
        const memberAttr = resolveTeamMemberAttribution(ev.payload.botId, ev.payload.botName, currentNameById)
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
              <strong title={memberAttr.displayName}>{memberAttr.mention}</strong>
              {memberAttr.slug ? ` (${memberAttr.displayName})` : ''} left the team ({ev.payload.reason})
            </span>
            <span className="rw-team__event-meta">
              <span className="rw-team__seq">#{ev.seq}</span>
              <span className="rw-team__time">{timeText}</span>
            </span>
          </li>
        )
      }
      case 'bot.renamed': {
        const prevSlug = deriveBotNameSlug(ev.payload.previousName)
        const nextSlug = deriveBotNameSlug(ev.payload.newName)
        const prevValidSlug = prevSlug && !isReservedTeamMemberSlug(prevSlug) ? `@${prevSlug}` : null
        const nextValidSlug = nextSlug && !isReservedTeamMemberSlug(nextSlug) ? `@${nextSlug}` : null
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
              <strong>{ev.payload.previousName}</strong>
              {prevValidSlug ? ` (${prevValidSlug})` : ''} renamed to <strong>{ev.payload.newName}</strong>
              {nextValidSlug ? ` (${nextValidSlug})` : ''}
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
          <MessagesSquare className="rw-icon" aria-hidden />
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
        {teamCollisions.length > 0 && (
          <div
            className="rw-team__collision-banner"
            role="alert"
            data-testid="bot-team-name-collision-banner"
          >
            <AlertTriangle className="rw-icon-sm rw-team__collision-icon" aria-hidden />
            <div className="rw-team__collision-body">
              <strong>Team member @slug conflict</strong>
              <ul className="rw-team__collision-list">
                {teamCollisions.map((issue, idx) => (
                  <li key={`${issue.botId}-${issue.kind}-${idx}`}>{issue.message}</li>
                ))}
              </ul>
            </div>
          </div>
        )}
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
                : 'Team messages, member joins/leaves, renames, and settle summaries will appear here live.'}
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
