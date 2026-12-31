/**
 * Read-only Desktop Bot Team sub-view for a top-level bot (team leader).
 *
 * Displays:
 * - Team roster (team leader + direct team members + optional left/deleted members)
 *   with avatars, current names, active/waiting/idle/left status, high-water marks,
 *   solo-team empty state, and per-member actions (open, preview transcript, stop, delete).
 * - Search bar and message vs lifecycle activity filters.
 * - Chronological, live-updating, paginated stream of immutable team activity events
 *   (`team.created`, `bot.joined`, `bot.left`, `bot.renamed`, `message.posted`, `bot.turn.settled`),
 *   projecting mentions using current bot names with `nameAtSend` fallback.
 * - Read-only participant transcript drawer reusing the shared Bot chat transcript
 *   renderer (`BotTranscriptItem`) and `botStore` live/paginated transcript pipeline.
 */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowUpRight,
  CheckCircle2,
  CornerDownRight,
  FileText,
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
import type { AgentTranscriptItem } from '@shared/agentChat'
import {
  activeTranscriptStatusFromProjection,
  projectBotTranscriptIncremental,
  type IncrementalBotTranscriptProjection,
} from '@shared/transcriptProjection'
import {
  cliBotHarnessDisplayName,
  fallbackBotAvatarColor,
  fallbackBotAvatarEmoji,
  formatBotActiveTasksTooltip,
  formatBotMessageTime,
  projectTeamMessageText,
  resolveQuoteAuthorLabel,
  resolveTeamDisplayName,
  resolveTeamEventMentionsForDisplay,
  selectTeamRosterParticipants,
  type BotAvatarColorId,
  type BotMessagePin,
  type BotSummary,
  type BotTeamEvent,
  type BotTeamEventFilter,
  type BotTeamParticipant,
} from '@shared/bots'
import { api, errorMessage } from '@renderer/api/client'
import { useBots } from '@renderer/state/botStore'
import { openContextMenu, toast, type MenuItem } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { ImagePreviewModal, type ImagePreviewItem } from '@renderer/ui/ImagePreviewModal'
import { EmptyState } from '@renderer/ui/Misc'
import { MarkdownView } from '@renderer/components/code/MarkdownView'
import { TranscriptActivity } from '@renderer/components/chat/ChatTranscriptItems'
import { useTranscriptAutoScroll } from '@renderer/components/chat/useTranscriptAutoScroll'
import { useTranscriptVirtualizer, VirtualTranscriptRow } from '@renderer/components/chat/useTranscriptVirtualizer'
import { cx } from '@renderer/util/cx'
import { BOTS_CLOSE_OVERLAY_EVENT } from '@renderer/util/windowNavigation'
import { createMarkdownLinkActions } from '@renderer/util/markdownLinkActions'
import { combineLinkAndMessageMenuItems, consumeLinkContextMenuItems } from '@renderer/util/markdownLinks'
import { joinPath } from '@renderer/util/paths'
import { BotAvatar, type BotAvatarSubject } from './BotAvatar'
import {
  BotTranscriptItem,
  buildBotOriginDirectory,
  deriveBotTranscriptAttachments,
  deriveBotTranscriptPinMap,
  parseNumericMessageId,
} from './BotTranscriptItem'
import { confirmDeleteBot, confirmNewConversation } from './botDialogs'

const SEARCH_DEBOUNCE_MS = 200
const EMPTY_TRANSCRIPT_ITEMS: readonly AgentTranscriptItem[] = []
const EMPTY_PINS: BotMessagePin[] = []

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

function statusLabel(status: BotTeamParticipant['status']): string {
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

export function ParticipantTranscriptDrawer({
  participant,
  homeDir,
  onOpenMember,
  onClose,
}: {
  participant: BotTeamParticipant
  homeDir: string
  onOpenMember?: () => void
  onClose: () => void
}) {
  const botId = participant.botId
  const allBots = useBots((state) => state.bots)
  const transcript = useBots((state) => state.transcripts[botId] ?? null)
  const transcriptPagination = useBots((state) => state.transcriptPagination[botId] ?? null)
  const storedAttachments = useBots((state) => state.attachmentsByBot[botId])
  const attachmentsLoaded = useBots((state) => Boolean(state.attachmentsLoadedByBot[botId]))
  const referencedAttachments = useBots((state) => state.referencedAttachmentsByBot[botId])
  const pinnedMessages = useBots((state) => state.pinsByBot[botId] ?? EMPTY_PINS)
  const pinsLoaded = useBots((state) => Boolean(state.pinsLoadedByBot[botId]))
  const referencedPins = useBots((state) => state.referencedPinsByBot[botId])
  const toolOutputs = useBots((state) => state.toolOutputsByBot[botId])
  const conversationClearedAt = useBots((state) => state.conversationClearedAtByBot[botId] ?? null)
  const { loadLatestMessages, loadOlderMessages, loadToolOutput } = useBots.getState()

  const [imagePreview, setImagePreview] = useState<{ items: ImagePreviewItem[]; index: number } | null>(null)
  const scrollerRef = useRef<HTMLDivElement>(null)
  const pendingPrependAnchorRef = useRef<{
    botId: string
    prevPrependSeq: number
    anchorMessageId: string | null
    anchorOffsetBefore: number | null
    scrollHeightBefore: number
    scrollTopBefore: number
  } | null>(null)
  const originAvatarCacheRef = useRef<Map<string, BotAvatarSubject>>(new Map())
  const projectionRef = useRef<{ botId: string; value: IncrementalBotTranscriptProjection | null }>({
    botId,
    value: null,
  })

  const {
    pinned,
    isPinned,
    setPinned,
    scheduleScroll,
    scrollToBottom,
    adjustForPrepend,
    adjustScrollByDelta,
    notifyLayoutChange,
    handleScroll,
    handleWheel,
  } = useTranscriptAutoScroll(scrollerRef)

  const handleRefresh = useCallback(() => {
    pendingPrependAnchorRef.current = null
    void loadLatestMessages(botId, { silent: true })
  }, [botId, loadLatestMessages])

  useEffect(() => {
    setImagePreview(null)
    pendingPrependAnchorRef.current = null
    const state = useBots.getState()
    const existingTranscript = state.transcripts[botId]
    const existingPage = state.transcriptPagination[botId]
    // Preserve an already-loaded, non-detached transcript for the active leader bot so
    // inspecting the leader inside Team never discards its loaded scroll history.
    if (botId === state.activeBotId && existingTranscript && !existingPage?.hasNewer) {
      return
    }
    void loadLatestMessages(botId, { silent: true })
  }, [botId, loadLatestMessages])

  useEffect(() => {
    if (conversationClearedAt === null) return
    setImagePreview(null)
    pendingPrependAnchorRef.current = null
  }, [conversationClearedAt])

  const transcriptItems = transcript?.items ?? EMPTY_TRANSCRIPT_ITEMS
  const projection = useMemo(() => {
    const prev = projectionRef.current.botId === botId ? projectionRef.current.value : null
    // Full transcript visibility (thinking, tool cards, routine triggers, approvals, notices, notifications).
    const next = projectBotTranscriptIncremental(prev, transcriptItems, true, `drawer:${botId}`)
    projectionRef.current = { botId, value: next }
    return next
  }, [botId, transcriptItems])
  const visibleItems = projection.entries
  const visibleKeys = projection.keys
  const transcriptItemById = projection.itemById

  const { liveAttachmentIds, deletedAttachmentIds, attachmentRecordsById } = useMemo(
    () =>
      deriveBotTranscriptAttachments({
        attachmentsLoaded,
        storedAttachments,
        referencedAttachments,
      }),
    [attachmentsLoaded, storedAttachments, referencedAttachments],
  )

  const pinByMessageId = useMemo(
    () =>
      deriveBotTranscriptPinMap({
        pinsLoaded,
        pinnedMessages,
        referencedPins,
      }),
    [pinsLoaded, pinnedMessages, referencedPins],
  )

  const { botNameById, originBotAvatarById } = useMemo(() => {
    const dir = buildBotOriginDirectory(allBots, originAvatarCacheRef.current)
    originAvatarCacheRef.current = dir.originBotAvatarById
    return dir
  }, [allBots])

  const participantAvatar = useMemo<BotAvatarSubject>(
    () => ({
      id: participant.botId,
      name: participant.name,
      avatarKind: participant.avatarKind,
      avatarColor: participant.avatarColor as BotAvatarColorId,
      avatarEmoji: participant.avatarEmoji,
      avatarImageVersion: participant.avatarImageVersion,
      busy: participant.busy,
      waitingApproval: participant.waitingApproval,
    }),
    [
      participant.botId,
      participant.name,
      participant.avatarKind,
      participant.avatarColor,
      participant.avatarEmoji,
      participant.avatarImageVersion,
      participant.busy,
      participant.waitingApproval,
    ],
  )

  const {
    range: virtualRange,
    listRef: virtualListRef,
    observeItem: observeVirtualItem,
    handleVirtualScroll,
    syncToBottom: syncVirtualToBottom,
    getPrependedHeight,
  } = useTranscriptVirtualizer({
    scopeKey: `drawer:${botId}`,
    keys: visibleKeys,
    scrollerRef,
    isPinned,
    scheduleScroll,
    notifyLayoutChange,
    adjustScrollByDelta,
    gap: 10,
    detachedWindow: Boolean(transcriptPagination?.hasNewer),
    mountKey: 'team-drawer',
    cssVarPrefix: '--og-vlist-bots',
  })

  const prevBotIdRef = useRef(botId)
  useLayoutEffect(() => {
    if (prevBotIdRef.current === botId) return
    prevBotIdRef.current = botId
    setPinned(true)
    scrollToBottom()
    syncVirtualToBottom()
  }, [botId, setPinned, syncVirtualToBottom, scrollToBottom])

  useLayoutEffect(() => {
    const anchor = pendingPrependAnchorRef.current
    if (!anchor || anchor.botId !== botId) return
    const currentSeq = transcriptPagination?.prependSeq ?? 0
    if (currentSeq <= anchor.prevPrependSeq) return
    pendingPrependAnchorRef.current = null
    const el = scrollerRef.current
    if (el && anchor.anchorMessageId && anchor.anchorOffsetBefore !== null) {
      const escaped =
        typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(anchor.anchorMessageId)
          : anchor.anchorMessageId.replace(/"/g, '\\"')
      const anchorEl = el.querySelector<HTMLElement>(`[data-message-id="${escaped}"]`)
      if (anchorEl) {
        const nextOffset = anchorEl.getBoundingClientRect().top - el.getBoundingClientRect().top
        adjustScrollByDelta(nextOffset - anchor.anchorOffsetBefore)
        handleVirtualScroll()
        return
      }
    }
    const prependedHeight = getPrependedHeight()
    if (prependedHeight > 0) {
      adjustScrollByDelta(prependedHeight)
    } else {
      adjustForPrepend(anchor.scrollHeightBefore, anchor.scrollTopBefore)
    }
    handleVirtualScroll()
  }, [
    transcriptPagination?.prependSeq,
    botId,
    adjustForPrepend,
    adjustScrollByDelta,
    getPrependedHeight,
    handleVirtualScroll,
  ])

  useLayoutEffect(() => {
    if (pendingPrependAnchorRef.current) return
    if (transcriptPagination?.hasNewer) return
    if (!isPinned()) return
    notifyLayoutChange({ mayHaveClamped: true })
    scheduleScroll()
  }, [transcript, transcriptPagination?.hasNewer, isPinned, notifyLayoutChange, scheduleScroll])

  const handleLoadOlder = useCallback(() => {
    const el = scrollerRef.current
    const prevPrependSeq = useBots.getState().transcriptPagination[botId]?.prependSeq ?? 0
    if (el) {
      const containerRect = el.getBoundingClientRect()
      const rows = el.querySelectorAll<HTMLElement>('[data-message-id]')
      let anchorEl: HTMLElement | null = null
      for (const row of rows) {
        if (!row.dataset.messageId) continue
        if (row.getBoundingClientRect().bottom >= containerRect.top) {
          anchorEl = row
          break
        }
      }
      if (!anchorEl) {
        for (const row of rows) {
          if (row.dataset.messageId) {
            anchorEl = row
            break
          }
        }
      }
      pendingPrependAnchorRef.current = {
        botId,
        prevPrependSeq,
        anchorMessageId: anchorEl?.dataset.messageId ?? null,
        anchorOffsetBefore: anchorEl ? anchorEl.getBoundingClientRect().top - containerRect.top : null,
        scrollHeightBefore: el.scrollHeight,
        scrollTopBefore: el.scrollTop,
      }
    }
    setPinned(false)
    void loadOlderMessages(botId).finally(() => {
      const curAnchor = pendingPrependAnchorRef.current
      if (!curAnchor || curAnchor.botId !== botId || curAnchor.prevPrependSeq !== prevPrependSeq) return
      const nextSeq = useBots.getState().transcriptPagination[botId]?.prependSeq ?? 0
      if (nextSeq <= prevPrependSeq) {
        pendingPrependAnchorRef.current = null
      }
    })
  }, [botId, loadOlderMessages, setPinned])

  const handleScrollToLatest = useCallback(() => {
    pendingPrependAnchorRef.current = null
    if (useBots.getState().transcriptPagination[botId]?.hasNewer) {
      void loadLatestMessages(botId, { silent: true }).then((ok) => {
        if (ok) {
          requestAnimationFrame(() => {
            scrollToBottom()
            syncVirtualToBottom()
          })
        }
      })
    } else {
      scrollToBottom()
      syncVirtualToBottom()
    }
  }, [botId, loadLatestMessages, scrollToBottom, syncVirtualToBottom])

  const handleLoadToolOutput = useCallback(
    (messageId: number) => loadToolOutput(botId, messageId),
    [botId, loadToolOutput],
  )

  const openMessageImagePreview = useCallback(
    (items: ImagePreviewItem[], index: number) => setImagePreview({ items, index }),
    [],
  )

  const handleOpenBotFile = useCallback(
    (rel: string) => {
      void api.app.openPath(joinPath(homeDir, rel)).catch((cause) => {
        toast('error', 'Could not open file', errorMessage(cause))
      })
    },
    [homeDir],
  )

  const handleOpenAbsolutePath = useCallback((filePath: string) => {
    void api.app.openPath(filePath).catch((cause) => {
      toast('error', 'Could not open file', errorMessage(cause))
    })
  }, [])

  const handleInspectAttachment = useCallback(
    (attachmentId: string) => {
      const record = attachmentRecordsById?.get(attachmentId)
      if (record?.storedPath) {
        handleOpenAbsolutePath(record.storedPath)
        return
      }
      void api.bots
        .getAttachment(botId, attachmentId)
        .then((detail) => {
          if (detail?.storedPath) {
            handleOpenAbsolutePath(detail.storedPath)
          } else {
            toast('error', 'Attachment unavailable', 'That attachment is no longer stored on disk.')
          }
        })
        .catch((cause) => {
          toast('error', 'Could not open attachment', errorMessage(cause))
        })
    },
    [attachmentRecordsById, botId, handleOpenAbsolutePath],
  )

  const openDrawerContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    const linkItems = consumeLinkContextMenuItems(event, createMarkdownLinkActions(handleOpenBotFile))
    const selected = window.getSelection()?.toString() ?? ''
    const rowEl = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-message-id]') : null
    const messageId = rowEl?.dataset.messageId ?? ''
    const matchedRaw = messageId ? transcriptItemById.get(messageId) : undefined
    const matchedText =
      matchedRaw &&
      (matchedRaw.kind === 'user' || matchedRaw.kind === 'assistant' || matchedRaw.kind === 'outgoing_bot_message')
        ? matchedRaw.text.trim()
        : matchedRaw?.kind === 'notification'
          ? (matchedRaw.title ? `${matchedRaw.title}\n\n${matchedRaw.message}` : matchedRaw.message).trim()
          : ''
    const messageItems: MenuItem[] = []
    if (selected || matchedText) {
      messageItems.push({
        label: 'Copy',
        disabled: !selected,
        onSelect: () => void navigator.clipboard.writeText(selected),
      })
      if (matchedText) {
        messageItems.push({
          label: 'Copy message',
          onSelect: () => void navigator.clipboard.writeText(matchedText),
        })
      }
    }
    const items = combineLinkAndMessageMenuItems(linkItems, messageItems)
    if (items.length === 0) return
    openContextMenu(event, items)
  }

  const loadingLatest = Boolean(transcriptPagination?.loadingLatest)
  const loadError = transcriptPagination?.error ?? null
  const loadingInitial = !transcript && (loadingLatest || !loadError)
  const activity = activeTranscriptStatusFromProjection(transcript, projection, {
    hideThinkingAndTools: false,
  })

  return (
    <aside
      className="og-bots__team-drawer"
      aria-label={`Transcript for ${participant.name}`}
      data-testid="bot-team-transcript-drawer"
      data-bot-id={botId}
    >
      <div className="og-bots__team-drawer-head">
        <div className="og-bots__team-drawer-title">
          <BotAvatar bot={participantAvatar} size="sm" />
          <div className="og-bots__team-drawer-meta">
            <span className="og-bots__team-drawer-name" data-testid="bot-team-drawer-name">
              {participant.name}
            </span>
            <span className="og-bots__team-drawer-sub">
              {participant.role === 'leader' ? 'Team leader' : 'Team member'} · {statusLabel(participant.status)} · Transcript (read-only)
            </span>
          </div>
        </div>
        <div className="og-bots__team-drawer-actions">
          {participant.role === 'member' && onOpenMember && (
            <Button
              size="sm"
              icon={ArrowUpRight}
              onClick={onOpenMember}
              data-testid="bot-team-drawer-open-member"
            >
              Open member
            </Button>
          )}
          <IconButton
            icon={RefreshCw}
            label="Refresh transcript"
            tip="Refresh transcript"
            size="sm"
            disabled={loadingLatest}
            onClick={handleRefresh}
            data-testid="bot-team-drawer-refresh"
          />
          <IconButton
            icon={X}
            label="Close transcript drawer"
            tip="Close transcript drawer"
            size="sm"
            onClick={onClose}
            data-testid="bot-team-drawer-close"
          />
        </div>
      </div>

      <div className="og-chat__transcript-wrap og-bots__team-drawer-wrap">
        <div
          ref={scrollerRef}
          className="og-chat__transcript og-bots__transcript og-bots__team-drawer-body"
          data-testid="bot-team-drawer-messages"
          data-loaded-count={String(visibleItems.length)}
          onScroll={() => {
            handleScroll()
            handleVirtualScroll()
          }}
          onWheel={(event) => handleWheel(event.deltaY)}
          onContextMenu={openDrawerContextMenu}
        >
          {loadingInitial ? (
            <div className="og-bots__team-empty">
              <LoaderCircle className="og-spin" aria-hidden /> Loading transcript…
            </div>
          ) : loadError && !transcript ? (
            <div className="og-chat__notice og-chat__notice--error">
              {loadError}{' '}
              <button type="button" className="og-link-btn" onClick={handleRefresh}>
                Retry
              </button>
            </div>
          ) : (
            <>
              {loadError && (
                <div className="og-chat__notice og-chat__notice--error">
                  {loadError}{' '}
                  <button type="button" className="og-link-btn" onClick={handleRefresh}>
                    Retry
                  </button>
                </div>
              )}

              {transcriptPagination?.hasMore && (
                <div className="og-bots__load-older" data-testid="bot-load-older">
                  <button
                    type="button"
                    className="og-bots__load-older-btn"
                    data-testid="bot-load-older-btn"
                    disabled={
                      transcriptPagination.loadingOlder ||
                      transcriptPagination.loadingAround ||
                      transcriptPagination.loadingLatest
                    }
                    aria-busy={transcriptPagination.loadingOlder || undefined}
                    onClick={handleLoadOlder}
                  >
                    {transcriptPagination.loadingOlder ? (
                      <>
                        <LoaderCircle className="og-chat__spin og-bots__load-older-icon" aria-hidden />
                        <span>Loading older messages…</span>
                      </>
                    ) : (
                      <span>Load older messages</span>
                    )}
                  </button>
                </div>
              )}

              {visibleItems.length === 0 ? (
                <div className="og-bots__team-empty" data-testid="bot-team-drawer-empty">
                  {conversationClearedAt !== null
                    ? `New conversation started. No transcript messages yet for ${participant.name}.`
                    : `No transcript messages yet for ${participant.name}.`}
                </div>
              ) : (
                <div
                  ref={virtualListRef}
                  className="og-vlist og-vlist--bots"
                  data-testid="bot-transcript-list"
                  data-total-count={String(visibleItems.length)}
                  data-rendered-count={String(
                    virtualRange.endIndex >= virtualRange.startIndex
                      ? virtualRange.endIndex - virtualRange.startIndex + 1
                      : 0,
                  )}
                >
                  <div className="og-vlist__spacer og-vlist__spacer--top" aria-hidden="true" />
                  <div className="og-vlist__items">
                    {virtualRange.endIndex >= virtualRange.startIndex &&
                      visibleItems.slice(virtualRange.startIndex, virtualRange.endIndex + 1).map((entry, offset) => {
                        const visibleIdx = virtualRange.startIndex + offset
                        const { item, showThinking } = entry
                        const itemKey = visibleKeys[visibleIdx]
                        const hasAttachments =
                          (item.kind === 'user' || item.kind === 'assistant' || item.kind === 'outgoing_bot_message') &&
                          Boolean(item.attachments?.length)
                        const originBotAvatar =
                          item.kind === 'user' && item.origin?.kind === 'bot'
                            ? originBotAvatarById.get(item.origin.botId)
                            : undefined
                        const originBotName =
                          item.kind === 'user' && item.origin?.kind === 'bot'
                            ? (botNameById.get(item.origin.botId) ?? item.origin.botName ?? item.origin.botId)
                            : undefined
                        const targetBotAvatar =
                          item.kind === 'outgoing_bot_message'
                            ? originBotAvatarById.get(item.targetBotId)
                            : undefined
                        const targetBotName =
                          item.kind === 'outgoing_bot_message'
                            ? (botNameById.get(item.targetBotId) ?? item.targetBotName ?? item.targetBotId)
                            : undefined
                        const quoteAuthorLabel =
                          (item.kind === 'user' || item.kind === 'outgoing_bot_message') && item.quote
                            ? resolveQuoteAuthorLabel(item.quote, {
                                currentBotName: participant.name,
                                resolveBotName: (id) => botNameById.get(id),
                              })
                            : undefined
                        const numericMessageId =
                          item.kind === 'user' || item.kind === 'assistant' || item.kind === 'outgoing_bot_message'
                            ? parseNumericMessageId(item.id)
                            : null
                        const pin = numericMessageId !== null ? pinByMessageId.get(numericMessageId) : undefined
                        const toolMessageId = item.kind === 'tool' ? parseNumericMessageId(item.messageId) : null
                        const cachedToolOutput = toolMessageId !== null ? toolOutputs?.[toolMessageId] : undefined
                        return (
                          <VirtualTranscriptRow key={itemKey} itemKey={itemKey} observe={observeVirtualItem}>
                            <BotTranscriptItem
                              item={item}
                              showThinking={showThinking}
                              botId={botId}
                              botName={participant.name}
                              botAvatar={participantAvatar}
                              botHomeDir={homeDir}
                              originBotName={originBotName}
                              originBotAvatar={originBotAvatar}
                              targetBotName={targetBotName}
                              targetBotAvatar={targetBotAvatar}
                              quoteAuthorLabel={quoteAuthorLabel}
                              pin={pin}
                              readOnly
                              onPreviewImage={openMessageImagePreview}
                              onOpenFile={handleOpenBotFile}
                              onOpenFilePath={handleOpenAbsolutePath}
                              liveAttachmentIds={hasAttachments ? liveAttachmentIds : undefined}
                              deletedAttachmentIds={hasAttachments ? deletedAttachmentIds : undefined}
                              attachmentRecordsById={hasAttachments ? attachmentRecordsById : undefined}
                              onInspectAttachment={hasAttachments ? handleInspectAttachment : undefined}
                              cachedToolOutput={cachedToolOutput}
                              onLoadToolOutput={item.kind === 'tool' ? handleLoadToolOutput : undefined}
                              collapseSessionEpoch={conversationClearedAt}
                            />
                          </VirtualTranscriptRow>
                        )
                      })}
                  </div>
                  <div className="og-vlist__spacer og-vlist__spacer--bottom" aria-hidden="true" />
                </div>
              )}

              {activity ? (
                <TranscriptActivity label={activity.label} since={activity.since} testIdPrefix="bot" />
              ) : participant.compacting ? (
                <TranscriptActivity label="Compacting…" testIdPrefix="bot" />
              ) : null}
            </>
          )}
        </div>

        {!pinned && !loadingInitial && visibleItems.length > 0 && (
          <button
            type="button"
            className="og-chat__jump"
            aria-label="Scroll to latest"
            title="Scroll to latest"
            data-testid="bot-scroll-bottom"
            onClick={handleScrollToLatest}
          >
            <ArrowDown className="og-btn__icon" aria-hidden />
          </button>
        )}
      </div>

      {imagePreview && (
        <ImagePreviewModal
          items={imagePreview.items}
          activeIndex={imagePreview.index}
          onSelect={(index) => setImagePreview((prev) => (prev ? { ...prev, index } : prev))}
          onClose={() => setImagePreview(null)}
        />
      )}
    </aside>
  )
}

export function BotTeamView({ bot, onBack }: { bot: BotSummary; onBack: () => void }) {
  const allBots = useBots((state) => state.bots)
  const degraded = useBots((state) => state.degraded)
  const detail = useBots((state) => state.teamsById[bot.id] ?? null)
  const loading = useBots((state) => Boolean(state.teamLoadingById[bot.id]))
  const error = useBots((state) => state.teamErrorById[bot.id] ?? null)
  const { loadTeam, markTeamViewed, abortBot, openBot } = useBots.getState()

  const [filter, setFilter] = useState<BotTeamEventFilter>('all')
  const [searchInput, setSearchInput] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [drawerBotId, setDrawerBotId] = useState<string | null>(null)
  const [showDeletedTeamId, setShowDeletedTeamId] = useState<string | null>(null)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const participantListId = useId()
  const streamRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(searchInput.trim()), SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [searchInput])

  useEffect(() => {
    void loadTeam(bot.id, { filter, query: debouncedSearch || undefined })
  }, [bot.id, filter, debouncedSearch, loadTeam])

  // Refresh participant status when bot summaries update (busy/idle/name/backend/unread changes).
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
    if (!drawerBotId) return
    const onCloseOverlay = (event: Event) => {
      if (event.defaultPrevented) return
      event.preventDefault()
      setDrawerBotId(null)
    }
    window.addEventListener(BOTS_CLOSE_OVERLAY_EVENT, onCloseOverlay)
    return () => window.removeEventListener(BOTS_CLOSE_OVERLAY_EVENT, onCloseOverlay)
  }, [drawerBotId])

  useEffect(() => {
    if (detail) {
      markTeamViewed(bot.id, detail.latestSeq)
    }
  }, [bot.id, detail?.latestSeq, markTeamViewed])

  // Reset drawer and view-local controls when switching teams.
  useEffect(() => {
    setDrawerBotId(null)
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

  const handleDeleteMember = useCallback(
    async (participant: BotTeamParticipant) => {
      if (degraded || participant.role !== 'member' || participant.status === 'left') return
      const deleted = await confirmDeleteBot({
        id: participant.botId,
        name: participant.name,
        parentBotId: bot.id,
        team: null,
      })
      if (deleted) {
        if (drawerBotId === participant.botId) setDrawerBotId(null)
        await loadTeam(bot.id, { filter, query: debouncedSearch || undefined })
      }
    },
    [bot.id, degraded, drawerBotId, filter, debouncedSearch, loadTeam],
  )

  const handleStopMember = useCallback(
    async (participant: BotTeamParticipant) => {
      if (participant.role !== 'member' || participant.status === 'left') return
      await abortBot(participant.botId)
      await loadTeam(bot.id, { filter, query: debouncedSearch || undefined })
    },
    [abortBot, bot.id, filter, debouncedSearch, loadTeam],
  )

  const handleNewMemberConversation = useCallback(
    async (participant: BotTeamParticipant) => {
      if (degraded || participant.role !== 'member' || participant.status === 'left' || participant.busy) return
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
          <Users className="og-bots__subview-title-icon" aria-hidden />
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

      {/* Team roster */}
      <section className="og-bots__team-roster" aria-label="Team roster" data-testid="bot-team-participants">
        <div className="og-bots__team-roster-head">
          <span>Team ({roster.liveCount})</span>
          <div className="og-bots__team-roster-meta">
            <span className="og-bots__team-roster-hint">Select to preview · Open for full member view</span>
            {roster.hasDeleted && (
              <button
                type="button"
                className={cx(
                  'og-bots__team-roster-toggle',
                  showDeleted && 'og-bots__team-roster-toggle--active',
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
        <ul id={participantListId} className="og-bots__team-participant-list">
          {roster.visibleParticipants.map((p) => {
            const isLeft = p.status === 'left'
            const isSelected = drawerBotId === p.botId
            const summary = botsById.get(p.botId)
            const isCliParticipant = summary?.backend === 'cli-agent'
            const unreadCount = summary?.unread ?? 0
            return (
              <li
                key={p.botId}
                className={cx(
                  'og-bots__team-participant',
                  isLeft && 'og-bots__team-participant--left',
                  isSelected && 'og-bots__team-participant--selected',
                )}
                data-testid="bot-team-participant"
                data-bot-id={p.botId}
                data-role={p.role}
                data-status={p.status}
              >
                <button
                  type="button"
                  className="og-bots__team-participant-btn"
                  disabled={isLeft}
                  title={isLeft ? `${p.name} left the team` : `Inspect ${p.name}’s transcript`}
                  onClick={() => {
                    if (!isLeft) setDrawerBotId((cur) => (cur === p.botId ? null : p.botId))
                  }}
                >
                  <BotAvatar bot={participantAvatarSubject(p)} size="sm" />
                  <span className="og-bots__team-participant-info">
                    <span className="og-bots__team-participant-name">{p.name}</span>
                    <span className="og-bots__team-participant-meta">
                      <span className="og-bots__team-role-tag">
                        {p.role === 'leader' ? 'Team leader' : 'Team member'}
                      </span>
                      {isCliParticipant && !isLeft && (
                        <span className="og-bots__team-cli-tag" title={cliBotHarnessDisplayName(summary?.cliHarnessId)}>
                          <Terminal className="og-bots__team-cli-icon" aria-hidden />
                          {summary?.cliModel || cliBotHarnessDisplayName(summary?.cliHarnessId)}
                        </span>
                      )}
                      <span className={cx('og-bots__team-status', `og-bots__team-status--${p.status}`)}>
                        {statusLabel(p.status)}
                      </span>
                      {!isLeft && (p.activeTasks?.activeCount ?? summary?.activeTasks?.activeCount ?? 0) > 0 && (() => {
                        const activeTasksSummary = p.activeTasks ?? summary?.activeTasks ?? null
                        const count = activeTasksSummary?.activeCount ?? 0
                        return (
                          <span
                            className="og-bots__team-tasks-pill"
                            data-testid="team-participant-active-tasks"
                            data-active-tasks={String(count)}
                            title={formatBotActiveTasksTooltip(activeTasksSummary)}
                          >
                            <Hourglass className="og-bots__team-tasks-icon" aria-hidden />
                            <span>{count} {count === 1 ? 'task' : 'tasks'}</span>
                          </span>
                        )
                      })()}
                      {unreadCount > 0 && !isLeft && (
                        <span className="og-bots__team-unread-pill" data-testid="team-member-unread">
                          {unreadCount > 99 ? '99+' : unreadCount} unread
                        </span>
                      )}
                      {p.highWaterMark !== null && (
                        <span className="og-bots__team-hwm" title={`High-water mark seq #${p.highWaterMark}`}>
                          seq #{p.highWaterMark}
                        </span>
                      )}
                    </span>
                  </span>
                </button>
                {p.role === 'member' && !isLeft && (
                  <div className="og-bots__team-participant-actions">
                    <IconButton
                      icon={ArrowUpRight}
                      label={`Open ${p.name}`}
                      tip={`Open ${p.name} (chat, knowledge, routines, workflows, settings)`}
                      size="sm"
                      onClick={() => void openBot(p.botId)}
                      data-testid="team-member-open"
                    />
                    <IconButton
                      icon={FileText}
                      label={`Open transcript for ${p.name}`}
                      tip="Preview transcript"
                      size="sm"
                      active={isSelected}
                      onClick={() => setDrawerBotId((cur) => (cur === p.botId ? null : p.botId))}
                      data-testid="team-member-transcript"
                    />
                    <IconButton
                      icon={Square}
                      label={`Stop ${p.name}`}
                      tip={p.busy ? `Stop ${p.name}` : `${p.name} is idle`}
                      size="sm"
                      disabled={!p.busy}
                      onClick={() => void handleStopMember(p)}
                      data-testid="team-member-stop"
                    />
                    <IconButton
                      icon={RotateCcw}
                      label={`New conversation for ${p.name}`}
                      tip="New conversation…"
                      size="sm"
                      disabled={Boolean(degraded) || p.busy || Boolean(summary?.compacting) || Boolean(summary?.cliManualControl)}
                      onClick={() => void handleNewMemberConversation(p)}
                      data-testid="team-member-new-conversation"
                    />
                    <IconButton
                      icon={Trash2}
                      label={`Delete ${p.name}`}
                      tip={`Delete ${p.name}`}
                      size="sm"
                      disabled={Boolean(degraded)}
                      onClick={() => void handleDeleteMember(p)}
                      data-testid="team-member-delete"
                    />
                  </div>
                )}
              </li>
            )
          })}
        </ul>
        {detail && !hasLiveMembers && (
          <p className="og-bots__team-empty-members" data-testid="bot-team-empty-members">
            No team members yet.
          </p>
        )}
      </section>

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

      {/* Team activity stream & optional read-only participant transcript drawer */}
      <div className="og-bots__team-main">
        {drawerParticipant ? (
          <ParticipantTranscriptDrawer
            participant={drawerParticipant}
            homeDir={botsById.get(drawerParticipant.botId)?.homeDir ?? bot.homeDir}
            onOpenMember={
              drawerParticipant.role === 'member' ? () => void openBot(drawerParticipant.botId) : undefined
            }
            onClose={() => setDrawerBotId(null)}
          />
        ) : (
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
        )}
      </div>
    </div>
  )
}
