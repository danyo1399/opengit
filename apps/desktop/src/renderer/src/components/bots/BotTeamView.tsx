/**
 * Read-only Desktop Bot Team messages sub-view for a top-level bot (team leader).
 *
 * Displays:
 * - Search bar and message vs lifecycle activity filters.
 * - Chronological, live-updating, paginated stream of immutable team activity events
 *   (`team.created`, `bot.joined`, `bot.left`, `bot.renamed`, `message.posted`, `bot.turn.settled`),
 *   projecting sender names, avatars, reply headers, and mentions using current bot names
 *   with `nameAtSend` fallback.
 *
 * Team roster management and participant transcript preview live in `BotMembersView`.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  CornerDownRight,
  Hash,
  LoaderCircle,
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
  fallbackBotAvatarColor,
  fallbackBotAvatarEmoji,
  formatBotMessageTime,
  projectTeamMessageText,
  resolveTeamDisplayName,
  resolveTeamEventMentionsForDisplay,
  type BotAvatarColorId,
  type BotSummary,
  type BotTeamEvent,
  type BotTeamEventFilter,
  type BotTeamParticipant,
} from '@shared/bots'
import { api, errorMessage } from '@renderer/api/client'
import { useBots } from '@renderer/state/botStore'
import { toast } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { EmptyState } from '@renderer/ui/Misc'
import { MarkdownView } from '@renderer/components/code/MarkdownView'
import { cx } from '@renderer/util/cx'
import { joinPath } from '@renderer/util/paths'
import { BotAvatar, type BotAvatarSubject } from './BotAvatar'

const SEARCH_DEBOUNCE_MS = 200

function participantAvatarSubject(p: BotTeamParticipant): BotAvatarSubject {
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
  fallbackName: string,
  participantsById: ReadonlyMap<string, BotTeamParticipant>,
  botsById: ReadonlyMap<string, BotSummary>,
): BotAvatarSubject {
  const p = participantsById.get(botId)
  if (p) return participantAvatarSubject(p)
  const b = botsById.get(botId)
  if (b) return b
  return {
    id: botId,
    name: fallbackName || botId,
    avatarKind: 'emoji',
    avatarColor: fallbackBotAvatarColor(botId),
    avatarEmoji: fallbackBotAvatarEmoji(botId),
    avatarImageVersion: null,
  }
}

export function BotTeamView({ bot, onBack }: { bot: BotSummary; onBack: () => void }) {
  const allBots = useBots((state) => state.bots)
  const detail = useBots((state) => state.teamsById[bot.id] ?? null)
  const loading = useBots((state) => Boolean(state.teamLoadingById[bot.id]))
  const error = useBots((state) => state.teamErrorById[bot.id] ?? null)
  const { loadTeam, markTeamViewed } = useBots.getState()

  const [filter, setFilter] = useState<BotTeamEventFilter>('all')
  const [searchInput, setSearchInput] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [loadingOlder, setLoadingOlder] = useState(false)
  const streamRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(searchInput.trim()), SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [searchInput])

  useEffect(() => {
    void loadTeam(bot.id, { filter, query: debouncedSearch || undefined })
  }, [bot.id, filter, debouncedSearch, loadTeam])

  // Refresh team data when bot summaries update (rename/delete/join/leave/status changes).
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

  // Reset search/filter controls when switching teams.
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
        const senderAvatar = avatarForBotId(
          ev.payload.senderBotId,
          senderName,
          participantsById,
          botsById,
        )
        return (
          <li
            key={ev.seq}
            className="og-bots__team-event og-bots__team-event--message"
            data-testid="bot-team-event"
            data-seq={String(ev.seq)}
            data-event-type={ev.type}
          >
            <div className="og-bots__team-event-head">
              <BotAvatar bot={senderAvatar} size="sm" />
              <span className="og-bots__team-event-actor" data-deleted={senderDeleted ? 'true' : 'false'}>
                {senderName}
              </span>
              {displayMentions.length > 0 && (
                <>
                  <span className="og-bots__team-event-arrow" aria-hidden>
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
                          'og-bots__team-mention-chip',
                          recipientDeleted && 'og-bots__team-mention-chip--deleted',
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
              <span className="og-bots__team-event-meta">
                <span className="og-bots__team-seq">#{ev.seq}</span>
                <span className="og-bots__team-time">{timeText}</span>
              </span>
            </div>
            {hasReply && (
              <div
                className="og-bots__team-reply-context"
                data-testid="bot-team-reply-context"
                data-reply-to-seq={String(ev.payload.replyToSeq)}
              >
                <CornerDownRight className="og-bots__team-reply-icon" aria-hidden />
                <span className="og-bots__team-reply-ref">
                  Replying to <span className="og-bots__team-seq">#{ev.payload.replyToSeq}</span>
                  {replyAuthorName && (
                    <>
                      {' · '}
                      <span
                        className={cx(
                          'og-bots__team-reply-author',
                          replyAuthorDeleted && 'og-bots__team-reply-author--deleted',
                        )}
                        data-deleted={replyAuthorDeleted ? 'true' : 'false'}
                      >
                        {replyAuthorName}
                      </span>
                    </>
                  )}
                </span>
                {ev.payload.replyToPreview && (
                  <span className="og-bots__team-reply-preview" data-testid="bot-team-reply-preview">
                    {ev.payload.replyToPreview}
                  </span>
                )}
              </div>
            )}
            {projectedText && (
              <div className="og-bots__team-event-body selectable" data-testid="bot-team-event-text">
                <MarkdownView
                  source={projectedText}
                  path=""
                  repoPath={bot.homeDir}
                  onOpenFile={(rel) =>
                    void api.app.openPath(joinPath(bot.homeDir, rel)).catch((cause) => {
                      toast('error', 'Could not open file', errorMessage(cause))
                    })
                  }
                  copyCodeBlocks
                />
              </div>
            )}
            {ev.payload.attachments && ev.payload.attachments.length > 0 && (
              <div className="og-bots__team-event-atts">
                {ev.payload.attachments.map((att, index) => (
                  <span key={`${att.name}-${index}`} className="og-bots__team-att-pill">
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
              'og-bots__team-event og-bots__team-event--settled',
              isError && 'og-bots__team-event--error',
            )}
            data-testid="bot-team-event"
            data-seq={String(ev.seq)}
            data-event-type={ev.type}
          >
            <div className="og-bots__team-event-head">
              <BotAvatar bot={botAvatar} size="sm" />
              <span className="og-bots__team-event-actor">{botName}</span>
              <span className={cx('og-bots__team-badge', isError ? 'og-bots__team-badge--error' : 'og-bots__team-badge--ok')}>
                {isError ? <AlertTriangle aria-hidden /> : <CheckCircle2 aria-hidden />}
                {isError ? 'Error' : 'Settled'}
              </span>
              <span className="og-bots__team-event-meta">
                <span className="og-bots__team-seq">#{ev.seq}</span>
                <span className="og-bots__team-time">{timeText}</span>
              </span>
            </div>
            <div className="og-bots__team-event-body selectable" data-testid="bot-team-event-text">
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
            className="og-bots__team-event og-bots__team-event--lifecycle"
            data-testid="bot-team-event"
            data-seq={String(ev.seq)}
            data-event-type={ev.type}
          >
            <Hash className="og-bots__team-lifecycle-icon" aria-hidden />
            <span className="og-bots__team-lifecycle-text">
              Team created by <strong>{leaderName}</strong>
            </span>
            <span className="og-bots__team-event-meta">
              <span className="og-bots__team-seq">#{ev.seq}</span>
              <span className="og-bots__team-time">{timeText}</span>
            </span>
          </li>
        )
      }
      case 'bot.joined': {
        const memberName = resolveTeamDisplayName(ev.payload.botId, ev.payload.botName, currentNameById)
        return (
          <li
            key={ev.seq}
            className="og-bots__team-event og-bots__team-event--lifecycle"
            data-testid="bot-team-event"
            data-seq={String(ev.seq)}
            data-event-type={ev.type}
          >
            <UserPlus className="og-bots__team-lifecycle-icon" aria-hidden />
            <span className="og-bots__team-lifecycle-text">
              <strong>{memberName}</strong> joined{ev.payload.role === 'leader' ? ' as team leader' : ' the team'}
            </span>
            <span className="og-bots__team-event-meta">
              <span className="og-bots__team-seq">#{ev.seq}</span>
              <span className="og-bots__team-time">{timeText}</span>
            </span>
          </li>
        )
      }
      case 'bot.left': {
        const memberName = resolveTeamDisplayName(ev.payload.botId, ev.payload.botName, currentNameById)
        return (
          <li
            key={ev.seq}
            className="og-bots__team-event og-bots__team-event--lifecycle"
            data-testid="bot-team-event"
            data-seq={String(ev.seq)}
            data-event-type={ev.type}
          >
            <UserMinus className="og-bots__team-lifecycle-icon" aria-hidden />
            <span className="og-bots__team-lifecycle-text">
              <strong>{memberName}</strong> left the team ({ev.payload.reason})
            </span>
            <span className="og-bots__team-event-meta">
              <span className="og-bots__team-seq">#{ev.seq}</span>
              <span className="og-bots__team-time">{timeText}</span>
            </span>
          </li>
        )
      }
      case 'bot.renamed': {
        return (
          <li
            key={ev.seq}
            className="og-bots__team-event og-bots__team-event--lifecycle"
            data-testid="bot-team-event"
            data-seq={String(ev.seq)}
            data-event-type={ev.type}
          >
            <Pencil className="og-bots__team-lifecycle-icon" aria-hidden />
            <span className="og-bots__team-lifecycle-text">
              <strong>{ev.payload.previousName}</strong> renamed to <strong>{ev.payload.newName}</strong>
            </span>
            <span className="og-bots__team-event-meta">
              <span className="og-bots__team-seq">#{ev.seq}</span>
              <span className="og-bots__team-time">{timeText}</span>
            </span>
          </li>
        )
      }
    }
  }

  const events = detail?.events ?? []

  return (
    <div className="og-bots__subview og-bots__team" data-testid="bot-team-view" data-team-id={bot.id}>
      <div className="og-bots__subview-head">
        <IconButton
          icon={ArrowLeft}
          label="Back to chat"
          tip="Back to chat"
          size="sm"
          onClick={onBack}
          data-testid="bot-team-back"
        />
        <span className="og-bots__subview-title">
          <MessagesSquare className="og-bots__subview-title-icon" aria-hidden />
          Team
        </span>
        <span className="og-bots__team-readonly-pill" data-testid="bot-team-readonly-badge">
          Read-only
        </span>
        <div className="og-bots__subview-head-actions">
          <IconButton
            icon={RefreshCw}
            label="Refresh team"
            tip="Refresh team"
            size="sm"
            onClick={() => void loadTeam(bot.id, { filter, query: debouncedSearch || undefined })}
            data-testid="bot-team-refresh"
          />
        </div>
      </div>

      {/* Team activity search & filter controls */}
      <div className="og-bots__team-toolbar" data-testid="bot-team-toolbar">
        <div className="og-bots__team-search">
          <Search className="og-bots__team-search-icon" aria-hidden />
          <input
            type="text"
            className="og-bots__team-search-input"
            placeholder="Search team activity…"
            aria-label="Search team activity"
            data-testid="bot-team-search"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
          />
          {searchInput && (
            <button
              type="button"
              className="og-bots__search-clear"
              aria-label="Clear team activity search"
              onClick={() => setSearchInput('')}
            >
              <X aria-hidden />
            </button>
          )}
        </div>
        <div className="og-bots__team-filters" role="group" aria-label="Filter team activity">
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
              className={cx('og-bots__filter-chip', filter === chip.id && 'og-bots__filter-chip--active')}
              aria-pressed={filter === chip.id}
              data-testid={`bot-team-filter-${chip.id}`}
              onClick={() => setFilter(chip.id)}
            >
              {chip.id === 'messages' && <MessageSquare className="og-bots__filter-chip-icon" aria-hidden />}
              {chip.label}
            </button>
          ))}
        </div>
      </div>

      {/* Team activity stream */}
      <div className="og-bots__team-main">
        <div ref={streamRef} className="og-bots__team-stream" data-testid="bot-team-events">
          {error && (
            <div className="og-chat__notice og-chat__notice--error">
              {error}{' '}
              <button
                type="button"
                className="og-link-btn"
                onClick={() => void loadTeam(bot.id, { filter, query: debouncedSearch || undefined })}
              >
                Retry
              </button>
            </div>
          )}
          {loading && !detail ? (
            <div className="og-bots__team-empty">
              <LoaderCircle className="og-spin" aria-hidden /> Loading team…
            </div>
          ) : events.length === 0 ? (
            <EmptyState
              title={debouncedSearch || filter !== 'all' ? 'No matching activity' : 'No team activity yet'}
            >
              {debouncedSearch || filter !== 'all'
                ? 'Try clearing your search or switching activity filters.'
                : 'Team messages, member joins/leaves, renames, and settle summaries will appear here live.'}
            </EmptyState>
          ) : (
            <>
              {detail?.hasMore && (
                <div className="og-bots__team-more">
                  <Button
                    size="sm"
                    disabled={loadingOlder}
                    onClick={() => void handleLoadOlder()}
                    data-testid="bot-team-load-older"
                  >
                    {loadingOlder ? 'Loading older…' : 'Load older activity'}
                  </Button>
                </div>
              )}
              <ul className="og-bots__team-event-list">{events.map(renderEvent)}</ul>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
