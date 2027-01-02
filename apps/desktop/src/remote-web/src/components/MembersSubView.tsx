/**
 * Remote Web Members sub-view for a top-level bot (team leader).
 *
 * Displays the complete team participant roster (team leader + direct team members
 * + optional historical left/deleted members behind the local default-off
 * `Show deleted bots (N)` toggle), live statuses/tasks/unread/queued/high-water-mark
 * badges, solo-team empty state, and per-member actions (open full detail view, stop,
 * new conversation, delete).
 *
 * Loads live team state on mount, refresh, and live `membersSignature` changes without
 * calling `markTeamViewed` so unseen Team activity indicators stay intact until the
 * Team messages screen is opened.
 * Zero inline styles (strict `style-src 'self'` CSP compliance).
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  Clock,
  Hourglass,
  LoaderCircle,
  PauseCircle,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Square,
  Terminal,
  Trash2,
  Users,
} from 'lucide-react'
import {
  cliBotHarnessDisplayName,
  deriveBotNameSlug,
  findTeamNameCollisions,
  formatBotActiveTasksTooltip,
  isReservedTeamMemberSlug,
  selectTeamRosterParticipants,
  type BotAvatarColorId,
  type BotTeamParticipant,
} from '@shared/bots'
import type { RemoteWebBotSummary } from '@shared/remoteWeb'
import { cx } from '@renderer/util/cx'
import { useRemoteBots } from '../store'
import { BotAvatar, type RemoteBotAvatarSubject } from './TranscriptView'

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

export function MembersSubView({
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
  const { loadTeam, abortBot, openBot } = useRemoteBots.getState()

  const [showDeletedTeamId, setShowDeletedTeamId] = useState<string | null>(null)
  const participantListId = useId()

  // Direct-entry live loading: never calls markTeamViewed so unseen Team activity stays preserved.
  useEffect(() => {
    void loadTeam(bot.id)
  }, [bot.id, loadTeam])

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
    void loadTeam(bot.id)
  }, [membersSignature, bot.id, loadTeam])

  useEffect(() => {
    setShowDeletedTeamId(null)
  }, [bot.id])

  const botsById = useMemo(() => new Map(allBots.map((b) => [b.id, b])), [allBots])
  const participants = detail?.participants ?? []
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
  const collisionsByBotId = useMemo(() => {
    const map = new Map<string, string>()
    for (const issue of teamCollisions) {
      const prev = map.get(issue.botId)
      map.set(issue.botId, prev ? `${prev} ${issue.message}` : issue.message)
    }
    return map
  }, [teamCollisions])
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

  const handleStopMember = useCallback(
    async (participant: BotTeamParticipant) => {
      if (participant.role !== 'member' || participant.status === 'left') return
      await abortBot(participant.botId)
      await loadTeam(bot.id)
    },
    [abortBot, bot.id, loadTeam],
  )

  return (
    <div className="rw-subview rw-members" data-testid="bot-members-view" data-team-id={bot.id}>
      <div className="rw-subview__head">
        <button
          type="button"
          className="rw-icon-btn"
          aria-label="Back to team"
          data-testid="bot-members-back"
          onClick={onBack}
        >
          <ArrowLeft className="rw-icon" aria-hidden />
        </button>
        <h2 className="rw-subview__title">
          <Users className="rw-icon" aria-hidden />
          <span>{detail ? `Members (${roster.liveCount})` : 'Members'}</span>
        </h2>
        <button
          type="button"
          className="rw-icon-btn"
          aria-label="Refresh members"
          data-testid="bot-members-refresh"
          onClick={() => void loadTeam(bot.id)}
        >
          <RefreshCw className="rw-icon" aria-hidden />
        </button>
      </div>

      <section
        className="rw-team__roster rw-members__body"
        aria-label="Team members"
        data-testid="bot-team-participants"
      >
        {teamCollisions.length > 0 && (
          <div
            className="rw-team__collision-banner"
            role="alert"
            data-testid="bot-members-name-collision-banner"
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
              onClick={() => void loadTeam(bot.id)}
            >
              Retry
            </button>
          </div>
        )}
        {loading && !detail ? (
          <div className="rw-empty">
            <LoaderCircle className="rw-icon rw-spin" aria-hidden />
            <span>Loading members…</span>
          </div>
        ) : (
          <>
            <div className="rw-team__roster-head">
              <span>Members ({roster.liveCount})</span>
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
            <ul id={participantListId} className="rw-team__participant-list" data-testid="bot-members-list">
              {roster.visibleParticipants.map((p) => {
                const isLeft = p.status === 'left'
                const isMemberParticipant = p.role === 'member'
                const summary = botsById.get(p.botId)
                const isDisabled = !isLeft && Boolean(summary?.disabled ?? p.disabled)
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
                const collisionWarning = !isLeft
                  ? (p.nameCollisionWarning ?? collisionsByBotId.get(p.botId) ?? null)
                  : null
                const memberMention = (() => {
                  if (p.mention !== undefined) return p.mention
                  if (collisionWarning) return null
                  const derived = deriveBotNameSlug(p.name)
                  return derived && !isReservedTeamMemberSlug(derived) ? `@${derived}` : null
                })()
                return (
                  <li
                    key={p.botId}
                    className={cx(
                      'rw-team__participant',
                      isLeft && 'rw-team__participant--left',
                      isDisabled && 'rw-team__participant--disabled',
                    )}
                    data-testid="bot-team-participant"
                    data-bot-id={p.botId}
                    data-role={p.role}
                    data-status={p.status}
                    data-disabled={isDisabled ? 'true' : 'false'}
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
                        if (canOpen) void openBot(p.botId, { origin: 'members' })
                      }}
                    >
                      <BotAvatar bot={participantAvatarSubject(p)} size="sm" />
                      <span className="rw-team__participant-info">
                        <span className="rw-team__participant-name-row">
                          <span className="rw-team__participant-name">{p.name}</span>
                          {memberMention && (
                            <span
                              className="rw-team__participant-slug"
                              data-testid="team-participant-slug"
                            >
                              {memberMention}
                            </span>
                          )}
                          {collisionWarning && (
                            <span
                              className="rw-team__participant-slug-warning"
                              data-testid="team-participant-slug-warning"
                              title={collisionWarning}
                            >
                              <AlertTriangle className="rw-icon-2xs" aria-hidden />
                              <span>Rename needed</span>
                            </span>
                          )}
                        </span>
                        <span className="rw-team__participant-meta">
                          <span className="rw-team__role-tag">
                            {p.role === 'leader' ? 'Team leader' : 'Team member'}
                          </span>
                          {summary?.adminAccess && !isLeft && (
                            <span
                              className="rw-admin-badge rw-team__admin-tag"
                              data-testid="bot-admin-badge"
                              title="Admin access granted"
                            >
                              <ShieldCheck className="rw-icon-2xs" aria-hidden />
                              <span>Admin</span>
                            </span>
                          )}
                          {isCliParticipant && !isLeft && (
                            <span className="rw-team__cli-tag">
                              <Terminal className="rw-icon-xs" aria-hidden />
                              <span>{summary?.cliModel || cliBotHarnessDisplayName(summary?.cliHarnessId)}</span>
                            </span>
                          )}
                          {isDisabled ? (
                            <span
                              className="rw-disabled-badge"
                              data-testid="bot-disabled-badge"
                              title="Bot is disabled — routines are paused and incoming messages are queued until enabled"
                            >
                              <PauseCircle className="rw-icon-2xs" aria-hidden />
                              <span>Disabled</span>
                            </span>
                          ) : (
                            <span className={cx('rw-team__status', `rw-team__status--${p.status}`)}>
                              {statusLabel(p.status)}
                            </span>
                          )}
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
                          onClick={() => void openBot(p.botId, { origin: 'members' })}
                        >
                          <ArrowUpRight className="rw-icon" aria-hidden />
                        </button>
                        <button
                          type="button"
                          className="rw-icon-btn"
                          aria-label={isDisabled ? `Enable ${p.name}` : `Disable ${p.name}`}
                          title={isDisabled ? `Enable ${p.name}` : `Disable ${p.name}`}
                          disabled={Boolean(degraded)}
                          data-testid="team-member-toggle-disabled"
                          onClick={() => void useRemoteBots.getState().setBotDisabled(p.botId, !isDisabled)}
                        >
                          {isDisabled ? <Play className="rw-icon" aria-hidden /> : <PauseCircle className="rw-icon" aria-hidden />}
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
          </>
        )}
      </section>
    </div>
  )
}
