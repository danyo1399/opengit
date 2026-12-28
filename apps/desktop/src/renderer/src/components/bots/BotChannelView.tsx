/**
 * Read-only Desktop Bot Channel sub-view for a top-level bot.
 *
 * Displays:
 * - Participant strip/list (owner + direct sub-bots + left/deleted participants)
 *   with avatars, current names, active/waiting/idle/left status, high-water marks,
 *   and per-sub-bot actions (open transcript, stop, delete).
 * - Search bar and message vs lifecycle event filters.
 * - Chronological, live-updating, paginated stream of immutable channel events
 *   (`channel.created`, `bot.joined`, `bot.left`, `bot.renamed`, `message.posted`, `bot.turn.settled`),
 *   projecting mentions using current bot names with `nameAtSend` fallback.
 * - Read-only/debug participant transcript drawer when clicking any live participant.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  FileText,
  Hash,
  LoaderCircle,
  MessageSquare,
  Pencil,
  Radio,
  RefreshCw,
  RotateCcw,
  Search,
  Square,
  Trash2,
  UserMinus,
  UserPlus,
  X,
} from 'lucide-react'
import type { AgentTranscriptItem } from '@shared/agentChat'
import {
  fallbackBotAvatarColor,
  fallbackBotAvatarEmoji,
  formatBotMessageTime,
  projectChannelMessageText,
  resolveChannelDisplayName,
  type BotAvatarColorId,
  type BotChannelEvent,
  type BotChannelEventFilter,
  type BotChannelParticipant,
  type BotSummary,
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
import { confirmDeleteBot, confirmNewConversation } from './botDialogs'

const SEARCH_DEBOUNCE_MS = 200

function participantAvatarSubject(p: BotChannelParticipant): BotAvatarSubject {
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
  participantsById: ReadonlyMap<string, BotChannelParticipant>,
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

function statusLabel(status: BotChannelParticipant['status']): string {
  switch (status) {
    case 'active':
      return 'Active'
    case 'waiting':
      return 'Waiting'
    case 'left':
      return 'Left'
    default:
      return 'Idle'
  }
}

function ParticipantTranscriptDrawer({
  participant,
  homeDir,
  onClose,
}: {
  participant: BotChannelParticipant
  homeDir: string
  onClose: () => void
}) {
  const [items, setItems] = useState<AgentTranscriptItem[]>([])
  const [hasMore, setHasMore] = useState(false)
  const [oldestId, setOldestId] = useState<number | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const loadLatest = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const page = await api.bots.listMessagesPage(participant.botId, { limit: 60 })
      setItems(page.items)
      setHasMore(page.page.hasMore)
      setOldestId(page.page.oldestMessageId)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setLoading(false)
    }
  }, [participant.botId])

  const conversationClearedAt = useBots((state) => state.conversationClearedAtByBot[participant.botId] ?? null)

  useEffect(() => {
    void loadLatest()
  }, [loadLatest])

  useEffect(() => {
    if (conversationClearedAt === null) return
    setItems([])
    setHasMore(false)
    setOldestId(null)
  }, [conversationClearedAt])

  const loadOlder = useCallback(async () => {
    if (!hasMore || oldestId === null || loadingOlder) return
    setLoadingOlder(true)
    try {
      const page = await api.bots.listMessagesPage(participant.botId, {
        beforeMessageId: oldestId,
        limit: 60,
      })
      setItems((prev) => [...page.items, ...prev])
      setHasMore(page.page.hasMore)
      setOldestId(page.page.oldestMessageId)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setLoadingOlder(false)
    }
  }, [participant.botId, hasMore, oldestId, loadingOlder])

  return (
    <aside
      className="og-bots__channel-drawer"
      aria-label={`Transcript for ${participant.name}`}
      data-testid="bot-channel-transcript-drawer"
      data-bot-id={participant.botId}
    >
      <div className="og-bots__channel-drawer-head">
        <div className="og-bots__channel-drawer-title">
          <BotAvatar bot={participantAvatarSubject(participant)} size="sm" />
          <div className="og-bots__channel-drawer-meta">
            <span className="og-bots__channel-drawer-name" data-testid="bot-channel-drawer-name">
              {participant.name}
            </span>
            <span className="og-bots__channel-drawer-sub">
              {participant.role === 'owner' ? 'Owner' : 'Sub-bot'} · {statusLabel(participant.status)} · Read-only transcript
            </span>
          </div>
        </div>
        <div className="og-bots__channel-drawer-actions">
          <IconButton
            icon={RefreshCw}
            label="Refresh transcript"
            tip="Refresh transcript"
            size="sm"
            onClick={() => void loadLatest()}
          />
          <IconButton
            icon={X}
            label="Close transcript drawer"
            tip="Close transcript drawer"
            size="sm"
            onClick={onClose}
            data-testid="bot-channel-drawer-close"
          />
        </div>
      </div>

      <div className="og-bots__channel-drawer-body" data-testid="bot-channel-drawer-messages">
        {loading ? (
          <div className="og-bots__channel-empty">
            <LoaderCircle className="og-spin" aria-hidden /> Loading transcript…
          </div>
        ) : error ? (
          <div className="og-chat__notice og-chat__notice--error">
            {error}{' '}
            <button type="button" className="og-link-btn" onClick={() => void loadLatest()}>
              Retry
            </button>
          </div>
        ) : items.length === 0 ? (
          <div className="og-bots__channel-empty" data-testid="bot-channel-drawer-empty">
            No transcript messages yet for {participant.name}.
          </div>
        ) : (
          <>
            {hasMore && (
              <div className="og-bots__channel-more">
                <Button size="sm" disabled={loadingOlder} onClick={() => void loadOlder()}>
                  {loadingOlder ? 'Loading older…' : 'Load older messages'}
                </Button>
              </div>
            )}
            <ul className="og-bots__channel-drawer-list">
              {items.map((item, idx) => {
                const key =
                  ('id' in item && item.id) || ('requestId' in item && item.requestId) || `item-${idx}`
                if (item.kind === 'user') {
                  const originLabel =
                    item.origin?.kind === 'bot'
                      ? `From ${item.origin.botName || item.origin.botId}`
                      : item.origin?.kind === 'system'
                        ? item.origin.label || 'System'
                        : 'User'
                  return (
                    <li
                      key={key}
                      className="og-bots__channel-debug-item og-bots__channel-debug-item--user"
                      data-testid="bot-channel-drawer-item"
                      data-kind="user"
                    >
                      <div className="og-bots__channel-debug-head">
                        <span className="og-bots__channel-debug-role">{originLabel}</span>
                        {item.at !== undefined && (
                          <span className="og-bots__channel-debug-time">{formatBotMessageTime(item.at)}</span>
                        )}
                      </div>
                      <div className="og-bots__channel-debug-text selectable">{item.text}</div>
                    </li>
                  )
                }
                if (item.kind === 'assistant') {
                  return (
                    <li
                      key={key}
                      className="og-bots__channel-debug-item og-bots__channel-debug-item--assistant"
                      data-testid="bot-channel-drawer-item"
                      data-kind="assistant"
                    >
                      <div className="og-bots__channel-debug-head">
                        <span className="og-bots__channel-debug-role">{participant.name}</span>
                        {item.at !== undefined && (
                          <span className="og-bots__channel-debug-time">{formatBotMessageTime(item.at)}</span>
                        )}
                      </div>
                      {item.text ? (
                        <div className="og-bots__channel-debug-text selectable">
                          <MarkdownView
                            source={item.text}
                            path=""
                            repoPath={homeDir}
                            onOpenFile={(rel) =>
                              void api.app.openPath(joinPath(homeDir, rel)).catch((cause) => {
                                toast('error', 'Could not open file', errorMessage(cause))
                              })
                            }
                            copyCodeBlocks
                          />
                        </div>
                      ) : null}
                      {item.error ? (
                        <div className="og-chat__notice og-chat__notice--error">{item.error}</div>
                      ) : null}
                    </li>
                  )
                }
                if (item.kind === 'tool') {
                  return (
                    <li
                      key={key}
                      className={cx(
                        'og-bots__channel-debug-item og-bots__channel-debug-item--tool',
                        item.status === 'error' && 'og-bots__channel-debug-item--error',
                      )}
                      data-testid="bot-channel-drawer-item"
                      data-kind="tool"
                    >
                      <div className="og-bots__channel-debug-head">
                        <span className="og-bots__channel-debug-role">
                          Tool · {item.name}
                          {item.summary ? ` (${item.summary})` : ''}
                        </span>
                        <span className="og-bots__channel-debug-time">{item.status}</span>
                      </div>
                      {item.output ? (
                        <pre className="og-bots__channel-debug-pre selectable">{item.output}</pre>
                      ) : null}
                    </li>
                  )
                }
                if (item.kind === 'notice' || item.kind === 'notification') {
                  const body = item.kind === 'notification' ? item.message : item.text
                  return (
                    <li
                      key={key}
                      className="og-bots__channel-debug-item og-bots__channel-debug-item--notice"
                      data-testid="bot-channel-drawer-item"
                      data-kind={item.kind}
                    >
                      <div className="og-bots__channel-debug-head">
                        <span className="og-bots__channel-debug-role">
                          {item.kind === 'notification' ? item.title || 'Notification' : 'Notice'}
                        </span>
                        {item.at !== undefined && (
                          <span className="og-bots__channel-debug-time">{formatBotMessageTime(item.at)}</span>
                        )}
                      </div>
                      <div className="og-bots__channel-debug-text selectable">{body}</div>
                    </li>
                  )
                }
                return null
              })}
            </ul>
          </>
        )}
      </div>
    </aside>
  )
}

export function BotChannelView({ bot, onBack }: { bot: BotSummary; onBack: () => void }) {
  const allBots = useBots((state) => state.bots)
  const degraded = useBots((state) => state.degraded)
  const detail = useBots((state) => state.channelsById[bot.id] ?? null)
  const loading = useBots((state) => Boolean(state.channelLoadingById[bot.id]))
  const error = useBots((state) => state.channelErrorById[bot.id] ?? null)
  const { loadChannel, markChannelViewed, abortBot } = useBots.getState()

  const [filter, setFilter] = useState<BotChannelEventFilter>('all')
  const [searchInput, setSearchInput] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [drawerBotId, setDrawerBotId] = useState<string | null>(null)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const streamRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(searchInput.trim()), SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [searchInput])

  useEffect(() => {
    void loadChannel(bot.id, { filter, query: debouncedSearch || undefined })
  }, [bot.id, filter, debouncedSearch, loadChannel])

  // Refresh participant status when bot summaries update (busy/idle/name changes).
  const subBotsSignature = useMemo(
    () =>
      allBots
        .filter((b) => b.id === bot.id || b.parentBotId === bot.id)
        .map((b) => `${b.id}:${b.name}:${b.busy ? 1 : 0}:${b.waitingApproval ? 1 : 0}:${b.queuedCount ?? 0}`)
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

  // Reset drawer when switching bots.
  useEffect(() => {
    setDrawerBotId(null)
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
  const drawerParticipant = drawerBotId
    ? (participants.find((p) => p.botId === drawerBotId && p.status !== 'left') ?? null)
    : null

  useEffect(() => {
    if (drawerBotId && !drawerParticipant) {
      setDrawerBotId(null)
    }
  }, [drawerBotId, drawerParticipant])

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

  const handleDeleteSubBot = useCallback(
    async (participant: BotChannelParticipant) => {
      if (degraded || participant.role !== 'sub-bot' || participant.status === 'left') return
      const deleted = await confirmDeleteBot({
        id: participant.botId,
        name: participant.name,
        parentBotId: bot.id,
        channel: null,
      })
      if (deleted) {
        if (drawerBotId === participant.botId) setDrawerBotId(null)
        await loadChannel(bot.id, { filter, query: debouncedSearch || undefined })
      }
    },
    [bot.id, degraded, drawerBotId, filter, debouncedSearch, loadChannel],
  )

  const handleStopSubBot = useCallback(
    async (participant: BotChannelParticipant) => {
      if (participant.role !== 'sub-bot' || participant.status === 'left') return
      await abortBot(participant.botId)
      await loadChannel(bot.id, { filter, query: debouncedSearch || undefined })
    },
    [abortBot, bot.id, filter, debouncedSearch, loadChannel],
  )

  const handleNewSubBotConversation = useCallback(
    async (participant: BotChannelParticipant) => {
      if (degraded || participant.role !== 'sub-bot' || participant.status === 'left' || participant.busy) return
      const summary = botsById.get(participant.botId)
      await confirmNewConversation(
        summary ?? {
          id: participant.botId,
          name: participant.name,
        },
      )
    },
    [botsById, degraded],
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
        const mention = ev.payload.mentions[0]
        const recipientBotId = mention?.botId ?? ev.payload.recipientBotId
        const recipientFallback = mention?.nameAtSend ?? ev.payload.recipientBotId
        const recipientName = resolveChannelDisplayName(recipientBotId, recipientFallback, currentNameById)
        const recipientDeleted = !currentNameById.has(recipientBotId)
        const projectedText = projectChannelMessageText(ev.payload.text, ev.payload.mentions, currentNameById)
        const senderAvatar = avatarForBotId(
          ev.payload.senderBotId,
          senderName,
          participantsById,
          botsById,
        )
        return (
          <li
            key={ev.seq}
            className="og-bots__channel-event og-bots__channel-event--message"
            data-testid="bot-channel-event"
            data-seq={String(ev.seq)}
            data-event-type={ev.type}
          >
            <div className="og-bots__channel-event-head">
              <BotAvatar bot={senderAvatar} size="sm" />
              <span className="og-bots__channel-event-actor" data-deleted={senderDeleted ? 'true' : 'false'}>
                {senderName}
              </span>
              <span className="og-bots__channel-event-arrow" aria-hidden>
                →
              </span>
              <span
                className={cx(
                  'og-bots__channel-mention-chip',
                  recipientDeleted && 'og-bots__channel-mention-chip--deleted',
                )}
                data-testid="bot-channel-mention"
                data-bot-id={recipientBotId}
                data-deleted={recipientDeleted ? 'true' : 'false'}
              >
                @{recipientName}
              </span>
              <span className="og-bots__channel-event-meta">
                <span className="og-bots__channel-seq">#{ev.seq}</span>
                <span className="og-bots__channel-time">{timeText}</span>
              </span>
            </div>
            {projectedText && (
              <div className="og-bots__channel-event-body selectable" data-testid="bot-channel-event-text">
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
              <div className="og-bots__channel-event-atts">
                {ev.payload.attachments.map((att, index) => (
                  <span key={`${att.name}-${index}`} className="og-bots__channel-att-pill">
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
              'og-bots__channel-event og-bots__channel-event--settled',
              isError && 'og-bots__channel-event--error',
            )}
            data-testid="bot-channel-event"
            data-seq={String(ev.seq)}
            data-event-type={ev.type}
          >
            <div className="og-bots__channel-event-head">
              <BotAvatar bot={botAvatar} size="sm" />
              <span className="og-bots__channel-event-actor">{botName}</span>
              <span className={cx('og-bots__channel-badge', isError ? 'og-bots__channel-badge--error' : 'og-bots__channel-badge--ok')}>
                {isError ? <AlertTriangle aria-hidden /> : <CheckCircle2 aria-hidden />}
                {isError ? 'Error' : 'Settled'}
              </span>
              <span className="og-bots__channel-event-meta">
                <span className="og-bots__channel-seq">#{ev.seq}</span>
                <span className="og-bots__channel-time">{timeText}</span>
              </span>
            </div>
            <div className="og-bots__channel-event-body selectable" data-testid="bot-channel-event-text">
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
            className="og-bots__channel-event og-bots__channel-event--lifecycle"
            data-testid="bot-channel-event"
            data-seq={String(ev.seq)}
            data-event-type={ev.type}
          >
            <Hash className="og-bots__channel-lifecycle-icon" aria-hidden />
            <span className="og-bots__channel-lifecycle-text">
              Channel created by <strong>{ownerName}</strong>
            </span>
            <span className="og-bots__channel-event-meta">
              <span className="og-bots__channel-seq">#{ev.seq}</span>
              <span className="og-bots__channel-time">{timeText}</span>
            </span>
          </li>
        )
      }
      case 'bot.joined': {
        const memberName = resolveChannelDisplayName(ev.payload.botId, ev.payload.botName, currentNameById)
        return (
          <li
            key={ev.seq}
            className="og-bots__channel-event og-bots__channel-event--lifecycle"
            data-testid="bot-channel-event"
            data-seq={String(ev.seq)}
            data-event-type={ev.type}
          >
            <UserPlus className="og-bots__channel-lifecycle-icon" aria-hidden />
            <span className="og-bots__channel-lifecycle-text">
              <strong>{memberName}</strong> joined{ev.payload.role === 'owner' ? ' as owner' : ' the channel'}
            </span>
            <span className="og-bots__channel-event-meta">
              <span className="og-bots__channel-seq">#{ev.seq}</span>
              <span className="og-bots__channel-time">{timeText}</span>
            </span>
          </li>
        )
      }
      case 'bot.left': {
        const memberName = resolveChannelDisplayName(ev.payload.botId, ev.payload.botName, currentNameById)
        return (
          <li
            key={ev.seq}
            className="og-bots__channel-event og-bots__channel-event--lifecycle"
            data-testid="bot-channel-event"
            data-seq={String(ev.seq)}
            data-event-type={ev.type}
          >
            <UserMinus className="og-bots__channel-lifecycle-icon" aria-hidden />
            <span className="og-bots__channel-lifecycle-text">
              <strong>{memberName}</strong> left the channel ({ev.payload.reason})
            </span>
            <span className="og-bots__channel-event-meta">
              <span className="og-bots__channel-seq">#{ev.seq}</span>
              <span className="og-bots__channel-time">{timeText}</span>
            </span>
          </li>
        )
      }
      case 'bot.renamed': {
        return (
          <li
            key={ev.seq}
            className="og-bots__channel-event og-bots__channel-event--lifecycle"
            data-testid="bot-channel-event"
            data-seq={String(ev.seq)}
            data-event-type={ev.type}
          >
            <Pencil className="og-bots__channel-lifecycle-icon" aria-hidden />
            <span className="og-bots__channel-lifecycle-text">
              <strong>{ev.payload.previousName}</strong> renamed to <strong>{ev.payload.newName}</strong>
            </span>
            <span className="og-bots__channel-event-meta">
              <span className="og-bots__channel-seq">#{ev.seq}</span>
              <span className="og-bots__channel-time">{timeText}</span>
            </span>
          </li>
        )
      }
    }
  }

  const events = detail?.events ?? []

  return (
    <div className="og-bots__subview og-bots__channel" data-testid="bot-channel-view" data-channel-id={bot.id}>
      <div className="og-bots__subview-head">
        <IconButton
          icon={ArrowLeft}
          label="Back to chat"
          tip="Back to chat"
          size="sm"
          onClick={onBack}
          data-testid="bot-channel-back"
        />
        <span className="og-bots__subview-title">
          <Radio className="og-bots__subview-title-icon" aria-hidden />
          Channel
        </span>
        <span className="og-bots__channel-readonly-pill" data-testid="bot-channel-readonly-badge">
          Read-only
        </span>
        <div className="og-bots__subview-head-actions">
          <IconButton
            icon={RefreshCw}
            label="Refresh channel"
            tip="Refresh channel"
            size="sm"
            onClick={() => void loadChannel(bot.id, { filter, query: debouncedSearch || undefined })}
            data-testid="bot-channel-refresh"
          />
        </div>
      </div>

      {/* Participant roster */}
      <section className="og-bots__channel-roster" aria-label="Channel participants" data-testid="bot-channel-participants">
        <div className="og-bots__channel-roster-head">
          <span>Participants ({participants.filter((p) => p.status !== 'left').length})</span>
          <span className="og-bots__channel-roster-hint">Prompt via {bot.name}’s chat</span>
        </div>
        <ul className="og-bots__channel-participant-list">
          {participants.map((p) => {
            const isLeft = p.status === 'left'
            const isSelected = drawerBotId === p.botId
            return (
              <li
                key={p.botId}
                className={cx(
                  'og-bots__channel-participant',
                  isLeft && 'og-bots__channel-participant--left',
                  isSelected && 'og-bots__channel-participant--selected',
                )}
                data-testid="bot-channel-participant"
                data-bot-id={p.botId}
                data-role={p.role}
                data-status={p.status}
              >
                <button
                  type="button"
                  className="og-bots__channel-participant-btn"
                  disabled={isLeft}
                  title={isLeft ? `${p.name} left the channel` : `Inspect ${p.name}’s transcript`}
                  onClick={() => {
                    if (!isLeft) setDrawerBotId((cur) => (cur === p.botId ? null : p.botId))
                  }}
                >
                  <BotAvatar bot={participantAvatarSubject(p)} size="sm" />
                  <span className="og-bots__channel-participant-info">
                    <span className="og-bots__channel-participant-name">{p.name}</span>
                    <span className="og-bots__channel-participant-meta">
                      <span className="og-bots__channel-role-tag">
                        {p.role === 'owner' ? 'Owner' : 'Sub-bot'}
                      </span>
                      <span className={cx('og-bots__channel-status', `og-bots__channel-status--${p.status}`)}>
                        {statusLabel(p.status)}
                      </span>
                      {p.highWaterMark !== null && (
                        <span className="og-bots__channel-hwm" title={`High-water mark seq #${p.highWaterMark}`}>
                          seq #{p.highWaterMark}
                        </span>
                      )}
                    </span>
                  </span>
                </button>
                {p.role === 'sub-bot' && !isLeft && (
                  <div className="og-bots__channel-participant-actions">
                    <IconButton
                      icon={FileText}
                      label={`Open transcript for ${p.name}`}
                      tip="Open transcript"
                      size="sm"
                      active={isSelected}
                      onClick={() => setDrawerBotId((cur) => (cur === p.botId ? null : p.botId))}
                      data-testid="channel-subbot-transcript"
                    />
                    <IconButton
                      icon={Square}
                      label={`Stop ${p.name}`}
                      tip={p.busy ? `Stop ${p.name}` : `${p.name} is idle`}
                      size="sm"
                      disabled={!p.busy}
                      onClick={() => void handleStopSubBot(p)}
                      data-testid="channel-subbot-stop"
                    />
                    <IconButton
                      icon={RotateCcw}
                      label={`New conversation for ${p.name}`}
                      tip="New conversation…"
                      size="sm"
                      disabled={Boolean(degraded) || p.busy || Boolean(botsById.get(p.botId)?.compacting) || Boolean(botsById.get(p.botId)?.cliManualControl)}
                      onClick={() => void handleNewSubBotConversation(p)}
                      data-testid="channel-subbot-new-conversation"
                    />
                    <IconButton
                      icon={Trash2}
                      label={`Delete ${p.name}`}
                      tip={`Delete ${p.name}`}
                      size="sm"
                      disabled={Boolean(degraded)}
                      onClick={() => void handleDeleteSubBot(p)}
                      data-testid="channel-subbot-delete"
                    />
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      </section>

      {/* Search & filter controls */}
      <div className="og-bots__channel-toolbar" data-testid="bot-channel-toolbar">
        <div className="og-bots__channel-search">
          <Search className="og-bots__channel-search-icon" aria-hidden />
          <input
            type="text"
            className="og-bots__channel-search-input"
            placeholder="Search channel events…"
            aria-label="Search channel events"
            data-testid="bot-channel-search"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
          />
          {searchInput && (
            <button
              type="button"
              className="og-bots__search-clear"
              aria-label="Clear channel search"
              onClick={() => setSearchInput('')}
            >
              <X aria-hidden />
            </button>
          )}
        </div>
        <div className="og-bots__channel-filters" role="group" aria-label="Filter channel events">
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
              data-testid={`bot-channel-filter-${chip.id}`}
              onClick={() => setFilter(chip.id)}
            >
              {chip.id === 'messages' && <MessageSquare className="og-bots__filter-chip-icon" aria-hidden />}
              {chip.label}
            </button>
          ))}
        </div>
      </div>

      {/* Event stream & optional read-only participant transcript drawer */}
      <div className="og-bots__channel-main">
        {drawerParticipant ? (
          <ParticipantTranscriptDrawer
            participant={drawerParticipant}
            homeDir={botsById.get(drawerParticipant.botId)?.homeDir ?? bot.homeDir}
            onClose={() => setDrawerBotId(null)}
          />
        ) : (
          <div ref={streamRef} className="og-bots__channel-stream" data-testid="bot-channel-events">
            {error && (
              <div className="og-chat__notice og-chat__notice--error">
                {error}{' '}
                <button
                  type="button"
                  className="og-link-btn"
                  onClick={() => void loadChannel(bot.id, { filter, query: debouncedSearch || undefined })}
                >
                  Retry
                </button>
              </div>
            )}
            {loading && !detail ? (
              <div className="og-bots__channel-empty">
                <LoaderCircle className="og-spin" aria-hidden /> Loading channel…
              </div>
            ) : events.length === 0 ? (
              <EmptyState
                title={debouncedSearch || filter !== 'all' ? 'No matching events' : 'No channel events yet'}
              >
                {debouncedSearch || filter !== 'all'
                  ? 'Try clearing your search or switching event filters.'
                  : 'Channel messages, sub-bot joins/leaves, renames, and settle summaries will appear here live.'}
              </EmptyState>
            ) : (
              <>
                {detail?.hasMore && (
                  <div className="og-bots__channel-more">
                    <Button
                      size="sm"
                      disabled={loadingOlder}
                      onClick={() => void handleLoadOlder()}
                      data-testid="bot-channel-load-older"
                    >
                      {loadingOlder ? 'Loading older…' : 'Load older events'}
                    </Button>
                  </div>
                )}
                <ul className="og-bots__channel-event-list">{events.map(renderEvent)}</ul>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
