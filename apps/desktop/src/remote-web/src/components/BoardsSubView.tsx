/**
 * Remote Web Trello-style Team Boards / Cards sub-view for a top-level bot (team leader).
 *
 * Responsive mobile-first + desktop layout with:
 * - Board selector, Create/Edit/Archive/Restore boards with fixed semantic palette tokens.
 * - Horizontal ordered columns: create, edit, reorder (accessible Move left/right), archive/restore.
 * - Ordered cards: HTML5 drag-and-drop paired with accessible touch/mobile/keyboard Move-up,
 *   Move-down, and Move-to-column controls (required for iOS Safari & ARIA accessibility).
 * - Card detail modal/sheet: GFM Markdown description, assignees (active team members + deleted-member
 *   `(deleted)` snapshot fallback), semantic-styled labels, comments, and paginated chronological
 *   Activity/History timeline.
 * - Live SSE `bots:team-cards` auto-refresh, search/assignee/label filters, Show archived toggle,
 *   and zero inline styles (strict `style-src 'self'` CSP compliance).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type FormEvent } from 'react'
import {
  AlignLeft,
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Bell,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Columns3,
  Eye,
  Kanban,
  LoaderCircle,
  Megaphone,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  Repeat,
  Search,
  Tag,
  Trash2,
  User,
  X,
} from 'lucide-react'
import {
  BOT_CARD_COLORS,
  BOT_CARD_MAX_REMINDERS,
  BOT_CARD_RECURRENCE_FREQUENCIES,
  BOT_CARD_RECURRENCE_MAX_INTERVAL,
  BOT_CARD_REMINDER_MAX_OFFSET_MINUTES,
  BOT_CARD_REMINDER_PRESETS,
  cardDetailToEditDraft,
  deriveCardDueStatus,
  formatBotMessageTime,
  formatCardRecurrenceLabel,
  formatCardReminderOffsetLabel,
  pickDefaultBoardLabelColor,
  projectTeamCardMention,
  projectTeamMessageText,
  reconcileCardDetailRefresh,
  resolveVerticalCardMoveAnchor,
  type BotCardColorToken,
  type BotCardRecurrenceFrequency,
  type BotTeamBoardColumnView,
  type BotTeamBoardDetail,
  type BotTeamBoardLabelView,
  type BotTeamBoardSummary,
  type BotTeamCardDetail,
  type BotTeamCardHistoryPage,
  type BotTeamCardSummary,
  type ProjectedTeamCardAssignee,
  type ProjectedTeamCardMention,
  type ProjectedTeamCardWatcher,
} from '@shared/bots'
import {
  formatLocalDateTime,
  formatLocalDateTimeWithZone,
  safeRoutineTimezone,
} from '@shared/routines'
import type { RemoteWebBotSummary } from '@shared/remoteWeb'
import { cx } from '@renderer/util/cx'
import { remoteApi } from '../api'
import { useRemoteBots } from '../store'
import { MarkdownContent } from './MarkdownContent'

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function ColorTokenPicker({
  value,
  onChange,
  label,
  allowNone = true,
}: {
  value: BotCardColorToken | null
  onChange: (next: BotCardColorToken | null) => void
  label: string
  allowNone?: boolean
}) {
  return (
    <div className="rw-cards-palette" role="radiogroup" aria-label={label}>
      {allowNone && (
        <button
          type="button"
          role="radio"
          aria-checked={value === null}
          className={cx(
            'rw-cards-swatch rw-cards-swatch--none',
            value === null && 'rw-cards-swatch--active',
          )}
          onClick={() => onChange(null)}
          data-testid="cards-color-none"
        >
          None
        </button>
      )}
      {BOT_CARD_COLORS.map((c) => (
        <button
          key={c.id}
          type="button"
          role="radio"
          aria-checked={value === c.id}
          aria-label={c.label}
          title={c.label}
          className={cx(
            'rw-cards-swatch',
            `rw-cards-swatch--${c.id}`,
            value === c.id && 'rw-cards-swatch--active',
          )}
          data-color-token={c.id}
          data-testid={`cards-color-${c.id}`}
          onClick={() => onChange(c.id)}
        />
      ))}
    </div>
  )
}

function AssigneePill({ assignee }: { assignee: ProjectedTeamCardAssignee }) {
  const label = assignee.deleted ? `${assignee.displayName} (deleted)` : assignee.mention
  return (
    <span
      className={cx('rw-cards-assignee-pill', assignee.deleted && 'rw-cards-assignee-pill--deleted')}
      data-bot-id={assignee.botId}
      data-deleted={assignee.deleted ? 'true' : 'false'}
      title={assignee.deleted ? `${assignee.displayName} (deleted)` : `${assignee.displayName} (${assignee.mention})`}
    >
      <User className="rw-icon-xs" aria-hidden />
      <span>{label}</span>
    </span>
  )
}

function WatcherPill({ watcher }: { watcher: ProjectedTeamCardWatcher }) {
  const label = watcher.deleted ? `${watcher.displayName} (deleted)` : watcher.mention
  return (
    <span
      className={cx('rw-cards-watcher-pill', watcher.deleted && 'rw-cards-watcher-pill--deleted')}
      data-testid="card-detail-watcher-pill"
      data-bot-id={watcher.botId}
      data-deleted={watcher.deleted ? 'true' : 'false'}
      title={watcher.deleted ? `${watcher.displayName} (deleted)` : `${watcher.displayName} (${watcher.mention})`}
    >
      <Eye className="rw-icon-xs" aria-hidden />
      <span>{label}</span>
    </span>
  )
}

function CommentMentionChip({ mention }: { mention: ProjectedTeamCardMention }) {
  const label = mention.deleted ? `${mention.displayName} (deleted)` : mention.mention
  return (
    <span
      className={cx(
        'rw-cards-comment__mention-chip',
        mention.deleted && 'rw-cards-comment__mention-chip--deleted',
      )}
      data-testid="card-comment-mention"
      data-bot-id={mention.botId}
      data-slug={mention.slug ?? ''}
      data-deleted={mention.deleted ? 'true' : 'false'}
      title={
        mention.deleted
          ? `${mention.displayName} (deleted)`
          : `${mention.displayName} (${mention.mention})`
      }
    >
      {label}
    </span>
  )
}

function DueBadge({
  card,
  timezone,
  detailed = false,
}: {
  card: Pick<BotTeamCardSummary, 'dueAt' | 'dueComplete' | 'dueStatus' | 'recurrence' | 'reminders'>
  timezone: string
  detailed?: boolean
}) {
  if (card.dueAt === null) return null
  const status = card.dueStatus ?? deriveCardDueStatus(card.dueAt, card.dueComplete) ?? 'future'
  const dueText = detailed
    ? formatLocalDateTimeWithZone(card.dueAt, timezone)
    : formatLocalDateTime(card.dueAt, timezone)
  const statusTitle =
    status === 'complete'
      ? 'Due complete'
      : status === 'overdue'
        ? 'Overdue'
        : status === 'due-soon'
          ? 'Due within 24 hours'
          : 'Upcoming due date'
  const recTitle = card.recurrence ? ` · ${formatCardRecurrenceLabel(card.recurrence)}` : ''
  const remTitle =
    card.reminders.length > 0
      ? ` · ${card.reminders.length} reminder${card.reminders.length === 1 ? '' : 's'}`
      : ''
  return (
    <span
      className={cx('rw-cards-due-badge', `rw-cards-due-badge--${status}`)}
      data-testid={detailed ? 'card-detail-due-badge' : 'card-due-badge'}
      data-due-status={status}
      data-recurring={card.recurrence ? 'true' : 'false'}
      title={`${statusTitle}: ${formatLocalDateTimeWithZone(card.dueAt, timezone)}${recTitle}${remTitle}`}
    >
      {status === 'complete' ? (
        <CheckCircle2 className="rw-icon-xs" aria-hidden />
      ) : (
        <Clock className="rw-icon-xs" aria-hidden />
      )}
      <span>{dueText}</span>
      {card.recurrence && <Repeat className="rw-icon-xs" aria-hidden />}
      {!detailed && card.reminders.length > 0 && (
        <span className="rw-cards-due-badge__rem">
          <Bell className="rw-icon-xs" aria-hidden />
          <span>{card.reminders.length}</span>
        </span>
      )}
    </span>
  )
}

export function BoardsSubView({
  bot,
  onBack,
}: {
  bot: RemoteWebBotSummary
  onBack: () => void
}) {
  const allBots = useRemoteBots((state) => state.bots)
  const degraded = useRemoteBots((state) => Boolean(state.degraded))
  const cardsRevision = useRemoteBots((state) => state.teamCardsRevisionByTeam[bot.id] ?? 0)
  const pendingBoardTarget = useRemoteBots((state) => state.pendingBoardTarget)
  const { consumePendingBoardTarget } = useRemoteBots.getState()
  const profileTimezone = useRemoteBots((state) => state.profileTimezone)
  const timezone = safeRoutineTimezone(profileTimezone)

  const teamMembers = useMemo(
    () =>
      allBots
        .filter((b) => b.id === bot.id || b.parentBotId === bot.id)
        .sort((a, b) => (a.id === bot.id ? -1 : b.id === bot.id ? 1 : a.name.localeCompare(b.name))),
    [allBots, bot.id],
  )
  const currentNameById = useMemo(
    () => new Map<string, string>(teamMembers.map((m) => [m.id, m.name])),
    [teamMembers],
  )

  const [boards, setBoards] = useState<BotTeamBoardSummary[]>([])
  const [selectedBoardId, setSelectedBoardId] = useState<string | null>(null)
  const [boardDetail, setBoardDetail] = useState<BotTeamBoardDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [showArchived, setShowArchived] = useState(false)

  // Filters
  const [searchQuery, setSearchQuery] = useState('')
  const [assigneeFilter, setAssigneeFilter] = useState('')
  const [labelFilter, setLabelFilter] = useState('')

  // Board dialog
  const [boardDialogMode, setBoardDialogMode] = useState<'create' | 'edit' | null>(null)
  const [boardNameInput, setBoardNameInput] = useState('')
  const [boardDescInput, setBoardDescInput] = useState('')
  const [boardColorInput, setBoardColorInput] = useState<BotCardColorToken | null>(null)
  const [boardSaving, setBoardSaving] = useState(false)

  // Column dialog
  const [colDialog, setColDialog] = useState<
    | { mode: 'create' }
    | { mode: 'edit'; column: BotTeamBoardColumnView }
    | null
  >(null)
  const [colNameInput, setColNameInput] = useState('')
  const [colColorInput, setColColorInput] = useState<BotCardColorToken | null>(null)
  const [colSaving, setColSaving] = useState(false)

  // Label manager dialog
  const [labelManagerOpen, setLabelManagerOpen] = useState(false)
  const [labelManagerError, setLabelManagerError] = useState<string | null>(null)
  const [newLabelName, setNewLabelName] = useState('')
  const [newLabelColor, setNewLabelColor] = useState<BotCardColorToken>('slate')
  const [labelSaving, setLabelSaving] = useState(false)
  const [editingLabelId, setEditingLabelId] = useState<string | null>(null)
  const [editLabelName, setEditLabelName] = useState('')
  const [editLabelColor, setEditLabelColor] = useState<BotCardColorToken>('slate')

  // Quick-add card
  const [addingCardColId, setAddingCardColId] = useState<string | null>(null)
  const [newCardTitle, setNewCardTitle] = useState('')
  const [creatingCard, setCreatingCard] = useState(false)

  // Drag-and-drop
  const [draggingCardId, setDraggingCardId] = useState<string | null>(null)
  const draggingCardIdRef = useRef<string | null>(null)
  const [dropColumnId, setDropColumnId] = useState<string | null>(null)
  const [dropBeforeCardId, setDropBeforeCardId] = useState<string | null>(null)

  // CSP-safe column & card action sheets
  const [columnMenu, setColumnMenu] = useState<{
    columnId: string
    triggerEl: HTMLButtonElement | null
  } | null>(null)
  const [cardMenu, setCardMenu] = useState<{
    columnId: string
    cardId: string
    triggerEl: HTMLButtonElement | null
  } | null>(null)
  const actionSheetRef = useRef<HTMLDivElement>(null)

  // Card detail sheet
  const [openCardId, setOpenCardId] = useState<string | null>(null)
  const [cardDetail, setCardDetail] = useState<BotTeamCardDetail | null>(null)
  const [cardLoading, setCardLoading] = useState(false)
  const [cardEditing, setCardEditing] = useState(false)
  const [cardTitleDraft, setCardTitleDraft] = useState('')
  const [cardDescDraft, setCardDescDraft] = useState('')
  const [cardLabelIdsDraft, setCardLabelIdsDraft] = useState<string[]>([])
  const [cardAssigneesDraft, setCardAssigneesDraft] = useState<string[]>([])
  const [cardDueLocalDraft, setCardDueLocalDraft] = useState('')
  const [cardDueCompleteDraft, setCardDueCompleteDraft] = useState(false)
  const [cardRecurrenceFreqDraft, setCardRecurrenceFreqDraft] = useState<'' | BotCardRecurrenceFrequency>('')
  const [cardRecurrenceIntervalDraft, setCardRecurrenceIntervalDraft] = useState('1')
  const [cardRemindersDraft, setCardRemindersDraft] = useState<number[]>([])
  const [reminderPresetDraft, setReminderPresetDraft] = useState<number>(10)
  const [reminderCustomDraft, setReminderCustomDraft] = useState('')
  const [editBaseVersion, setEditBaseVersion] = useState<number | null>(null)
  const [remoteChangedWhileEditing, setRemoteChangedWhileEditing] = useState(false)
  const [cardSaving, setCardSaving] = useState(false)
  const [restoreTargetColId, setRestoreTargetColId] = useState('')

  // Comments & History
  const [cardTab, setCardTab] = useState<'comments' | 'history'>('comments')
  const [commentDraft, setCommentDraft] = useState('')
  const [commentError, setCommentError] = useState<string | null>(null)
  const [commentSaving, setCommentSaving] = useState(false)
  const [cardHistory, setCardHistory] = useState<BotTeamCardHistoryPage | null>(null)
  const [historyLoading, setHistoryLoading] = useState(false)

  const selectedBoardIdRef = useRef(selectedBoardId)
  selectedBoardIdRef.current = selectedBoardId
  const boardDetailRef = useRef(boardDetail)
  boardDetailRef.current = boardDetail
  const openCardIdRef = useRef(openCardId)
  openCardIdRef.current = openCardId
  const cardDetailRef = useRef(cardDetail)
  cardDetailRef.current = cardDetail
  const cardEditingRef = useRef(cardEditing)
  cardEditingRef.current = cardEditing
  const editBaseVersionRef = useRef(editBaseVersion)
  editBaseVersionRef.current = editBaseVersion
  const cardDraftRef = useRef({
    title: cardTitleDraft,
    description: cardDescDraft,
    labelIds: cardLabelIdsDraft,
    assigneeBotIds: cardAssigneesDraft,
    dueLocalInput: cardDueLocalDraft,
    dueComplete: cardDueCompleteDraft,
    recurrenceFrequency: cardRecurrenceFreqDraft,
    recurrenceInterval: cardRecurrenceIntervalDraft,
    reminders: cardRemindersDraft,
  })
  cardDraftRef.current = {
    title: cardTitleDraft,
    description: cardDescDraft,
    labelIds: cardLabelIdsDraft,
    assigneeBotIds: cardAssigneesDraft,
    dueLocalInput: cardDueLocalDraft,
    dueComplete: cardDueCompleteDraft,
    recurrenceFrequency: cardRecurrenceFreqDraft,
    recurrenceInterval: cardRecurrenceIntervalDraft,
    reminders: cardRemindersDraft,
  }
  const lastHandledCardsRevisionRef = useRef(cardsRevision)

  const loadBoardsAndSelected = useCallback(
    async (opts?: { preferredBoardId?: string | null; silent?: boolean }): Promise<BotTeamBoardDetail | null> => {
      if (!opts?.silent) setLoading(true)
      setError(null)
      try {
        const res = await remoteApi.listTeamBoards(bot.id, { includeArchived: showArchived })
        setBoards(res.boards)
        if (res.degraded) {
          setBoardDetail(null)
          setError('Bots database is in degraded mode; team boards are temporarily unavailable.')
          return null
        }
        const preferred =
          opts?.preferredBoardId !== undefined ? opts.preferredBoardId : selectedBoardIdRef.current
        const nextBoardId =
          (preferred && res.boards.some((b) => b.id === preferred) ? preferred : null) ??
          res.boards[0]?.id ??
          null
        setSelectedBoardId(nextBoardId)
        if (nextBoardId) {
          const detail = await remoteApi.getTeamBoard(bot.id, nextBoardId, {
            includeArchived: showArchived,
          })
          setBoardDetail(detail)
          return detail
        }
        setBoardDetail(null)
        return null
      } catch (err) {
        setError(formatError(err))
        return null
      } finally {
        setLoading(false)
      }
    },
    [bot.id, showArchived],
  )

  const applyCardDraft = useCallback(
    (detail: BotTeamCardDetail) => {
      const draft = cardDetailToEditDraft(detail, timezone)
      setCardTitleDraft(draft.title)
      setCardDescDraft(draft.description)
      setCardLabelIdsDraft(draft.labelIds)
      setCardAssigneesDraft(draft.assigneeBotIds)
      setCardDueLocalDraft(draft.dueLocalInput)
      setCardDueCompleteDraft(draft.dueComplete)
      setCardRecurrenceFreqDraft(draft.recurrenceFrequency)
      setCardRecurrenceIntervalDraft(draft.recurrenceInterval)
      setCardRemindersDraft(draft.reminders)
    },
    [timezone],
  )

  const enterCardEditMode = useCallback(
    (detail: BotTeamCardDetail) => {
      applyCardDraft(detail)
      setEditBaseVersion(detail.version)
      setRemoteChangedWhileEditing(false)
      setCardEditing(true)
    },
    [applyCardDraft],
  )

  const closeCardModal = useCallback(() => {
    openCardIdRef.current = null
    setOpenCardId(null)
    setCardDetail(null)
    setCardEditing(false)
    setEditBaseVersion(null)
    setRemoteChangedWhileEditing(false)
  }, [])

  const closeColumnMenu = useCallback((opts?: { restoreFocus?: boolean }) => {
    setColumnMenu((prev) => {
      if (opts?.restoreFocus && prev?.triggerEl?.isConnected) {
        const el = prev.triggerEl
        queueMicrotask(() => {
          if (el.isConnected) el.focus()
        })
      }
      return null
    })
  }, [])

  const closeCardMenu = useCallback((opts?: { restoreFocus?: boolean }) => {
    setCardMenu((prev) => {
      if (opts?.restoreFocus && prev?.triggerEl?.isConnected) {
        const el = prev.triggerEl
        queueMicrotask(() => {
          if (el.isConnected) el.focus()
        })
      }
      return null
    })
  }, [])

  const loadCardDetailAndHistory = useCallback(
    async (
      cardId: string,
      opts?: {
        isLiveRefresh?: boolean
        validBoardLabelsForBoard?: { boardId: string; labelIds: ReadonlySet<string> }
        enterEditOnLoad?: boolean
      },
    ) => {
      if (!opts?.isLiveRefresh) setCardLoading(true)
      try {
        const detail = await remoteApi.getTeamCard(bot.id, cardId)
        if (!opts?.isLiveRefresh && openCardIdRef.current !== cardId) return
        const validBoardLabelIds =
          opts?.validBoardLabelsForBoard && opts.validBoardLabelsForBoard.boardId === detail.boardId
            ? opts.validBoardLabelsForBoard.labelIds
            : boardDetailRef.current?.board.id === detail.boardId
              ? new Set(boardDetailRef.current.labels.map((l) => l.id))
              : undefined
        const reconciled = reconcileCardDetailRefresh({
          incoming: detail,
          editing: Boolean(opts?.isLiveRefresh && cardEditingRef.current),
          currentDraft: cardDraftRef.current,
          editBaseVersion: editBaseVersionRef.current,
          validBoardLabelIds,
          timezone,
        })
        setCardDetail(reconciled.cardDetail)
        if (opts?.enterEditOnLoad && !degraded && !reconciled.cardDetail.archived) {
          enterCardEditMode(reconciled.cardDetail)
        } else if (!opts?.isLiveRefresh || !cardEditingRef.current) {
          setCardTitleDraft(reconciled.draft.title)
          setCardDescDraft(reconciled.draft.description)
          setCardLabelIdsDraft(reconciled.draft.labelIds)
          setCardAssigneesDraft(reconciled.draft.assigneeBotIds)
          setCardDueLocalDraft(reconciled.draft.dueLocalInput)
          setCardDueCompleteDraft(reconciled.draft.dueComplete)
          setCardRecurrenceFreqDraft(reconciled.draft.recurrenceFrequency)
          setCardRecurrenceIntervalDraft(reconciled.draft.recurrenceInterval)
          setCardRemindersDraft(reconciled.draft.reminders)
          setEditBaseVersion(reconciled.editBaseVersion)
          setRemoteChangedWhileEditing(reconciled.remoteChangedWhileEditing)
        } else {
          // Prune live-deleted board label IDs even while editing without clobbering other unsaved fields.
          setCardLabelIdsDraft(reconciled.draft.labelIds)
          setEditBaseVersion(reconciled.editBaseVersion)
          setRemoteChangedWhileEditing(reconciled.remoteChangedWhileEditing)
        }
        const hist = await remoteApi.getTeamCardHistory(bot.id, cardId, { limit: 50 })
        if (!opts?.isLiveRefresh && openCardIdRef.current !== cardId) return
        setCardHistory(hist)
      } catch (err) {
        if (!opts?.isLiveRefresh && openCardIdRef.current !== cardId) return
        setActionError(formatError(err))
        closeCardModal()
      } finally {
        setCardLoading(false)
      }
    },
    [bot.id, timezone, degraded, enterCardEditMode, closeCardModal],
  )

  const loadBoardsAndSelectedRef = useRef(loadBoardsAndSelected)
  loadBoardsAndSelectedRef.current = loadBoardsAndSelected
  const loadCardDetailAndHistoryRef = useRef(loadCardDetailAndHistory)
  loadCardDetailAndHistoryRef.current = loadCardDetailAndHistory

  useEffect(() => {
    lastHandledCardsRevisionRef.current = useRemoteBots.getState().teamCardsRevisionByTeam[bot.id] ?? 0
    openCardIdRef.current = null
    setSelectedBoardId(null)
    setBoardDetail(null)
    setColumnMenu(null)
    setCardMenu(null)
    setLabelManagerOpen(false)
    setLabelManagerError(null)
    setEditingLabelId(null)
    setOpenCardId(null)
    setCardDetail(null)
    setCardEditing(false)
    setEditBaseVersion(null)
    setRemoteChangedWhileEditing(false)
    setCardHistory(null)
    setSearchQuery('')
    setAssigneeFilter('')
    setLabelFilter('')
    setActionError(null)
  }, [bot.id])

  // Keep label filter, edited label row, and active card label draft consistent when board labels change
  useEffect(() => {
    if (!boardDetail) return
    const validIds = new Set(boardDetail.labels.map((l) => l.id))
    setLabelFilter((prev) => (prev && !validIds.has(prev) ? '' : prev))
    setEditingLabelId((prev) => (prev && !validIds.has(prev) ? null : prev))
    if (cardDetailRef.current?.boardId === boardDetail.board.id) {
      setCardLabelIdsDraft((prev) => {
        const pruned = prev.filter((id) => validIds.has(id))
        return pruned.length === prev.length ? prev : pruned
      })
    }
  }, [boardDetail])

  useEffect(() => {
    const initialTarget = consumePendingBoardTarget(bot.id)
    if (initialTarget) {
      void (async () => {
        await loadBoardsAndSelected({ preferredBoardId: initialTarget.boardId ?? null })
        if (initialTarget.cardId) {
          openCardIdRef.current = initialTarget.cardId
          setOpenCardId(initialTarget.cardId)
          setCardEditing(false)
          setEditBaseVersion(null)
          setRemoteChangedWhileEditing(false)
          setCardTab('comments')
          await loadCardDetailAndHistoryRef.current(initialTarget.cardId)
        }
      })()
      return
    }
    void loadBoardsAndSelected()
  }, [bot.id, consumePendingBoardTarget, loadBoardsAndSelected])

  useEffect(() => {
    if (!pendingBoardTarget || pendingBoardTarget.teamId !== bot.id) return
    const target = consumePendingBoardTarget(bot.id)
    if (!target) return
    void (async () => {
      await loadBoardsAndSelectedRef.current({ preferredBoardId: target.boardId ?? null })
      if (target.cardId) {
        openCardIdRef.current = target.cardId
        setOpenCardId(target.cardId)
        setCardEditing(false)
        setEditBaseVersion(null)
        setRemoteChangedWhileEditing(false)
        setCardTab('comments')
        await loadCardDetailAndHistoryRef.current(target.cardId)
      }
    })()
  }, [pendingBoardTarget, bot.id, consumePendingBoardTarget])

  // Live refresh ONLY when `cardsRevision` actually advances (never on openCardId/toggle changes)
  useEffect(() => {
    if (cardsRevision === 0 || cardsRevision === lastHandledCardsRevisionRef.current) return
    lastHandledCardsRevisionRef.current = cardsRevision
    void (async () => {
      const refreshedBoard = await loadBoardsAndSelectedRef.current({ silent: true })
      const currentOpenCardId = openCardIdRef.current
      if (currentOpenCardId) {
        const validBoardLabelsForBoard = refreshedBoard
          ? {
              boardId: refreshedBoard.board.id,
              labelIds: new Set(refreshedBoard.labels.map((l) => l.id)),
            }
          : undefined
        await loadCardDetailAndHistoryRef.current(currentOpenCardId, {
          isLiveRefresh: true,
          validBoardLabelsForBoard,
        })
      }
    })()
  }, [cardsRevision])

  const boardLabels = useMemo(() => boardDetail?.labels ?? [], [boardDetail])

  const cardMatchesFilters = useCallback(
    (card: BotTeamCardSummary): boolean => {
      const q = searchQuery.trim().toLowerCase()
      if (q) {
        const hitTitle = card.title.toLowerCase().includes(q)
        const hitLabel = card.labels.some((l) => l.name.toLowerCase().includes(q))
        const hitAssignee = card.assignees.some(
          (a) =>
            a.displayName.toLowerCase().includes(q) || a.mention.toLowerCase().includes(q),
        )
        if (!hitTitle && !hitLabel && !hitAssignee) return false
      }
      if (assigneeFilter && !card.assignees.some((a) => a.botId === assigneeFilter)) return false
      if (labelFilter && !card.labels.some((l) => l.id === labelFilter)) {
        return false
      }
      return true
    },
    [searchQuery, assigneeFilter, labelFilter],
  )

  const activeColumnMenuEntry = useMemo(() => {
    if (!columnMenu || !boardDetail) return null
    const colIdx = boardDetail.columns.findIndex((c) => c.id === columnMenu.columnId)
    if (colIdx < 0) return null
    return { column: boardDetail.columns[colIdx], colIdx }
  }, [columnMenu, boardDetail])

  const activeCardMenuEntry = useMemo(() => {
    if (!cardMenu || !boardDetail) return null
    const col = boardDetail.columns.find((c) => c.id === cardMenu.columnId)
    if (!col) return null
    const visibleCards = col.cards.filter(cardMatchesFilters)
    const cardIdx = visibleCards.findIndex((c) => c.id === cardMenu.cardId)
    if (cardIdx < 0) return null
    return { column: col, visibleCards, card: visibleCards[cardIdx], cardIdx }
  }, [cardMenu, boardDetail, cardMatchesFilters])

  // Clear stale action-sheet state if live SSE removes/archives/filters away the target column/card
  useEffect(() => {
    if (columnMenu && !activeColumnMenuEntry) setColumnMenu(null)
  }, [columnMenu, activeColumnMenuEntry])

  useEffect(() => {
    if (cardMenu && !activeCardMenuEntry) setCardMenu(null)
  }, [cardMenu, activeCardMenuEntry])

  useEffect(() => {
    if (activeColumnMenuEntry || activeCardMenuEntry) {
      actionSheetRef.current?.focus()
    }
  }, [activeColumnMenuEntry, activeCardMenuEntry])

  // Escape layering: close active column/card action sheet FIRST (restoring focus without closing underlying UI),
  // then close top-most local dialog/form in exact precedence order.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (activeCardMenuEntry) {
        e.preventDefault()
        e.stopPropagation()
        closeCardMenu({ restoreFocus: true })
      } else if (activeColumnMenuEntry) {
        e.preventDefault()
        e.stopPropagation()
        closeColumnMenu({ restoreFocus: true })
      } else if (labelManagerOpen) {
        e.stopPropagation()
        setLabelManagerOpen(false)
        setLabelManagerError(null)
        setEditingLabelId(null)
      } else if (openCardId) {
        e.stopPropagation()
        closeCardModal()
      } else if (colDialog) {
        e.stopPropagation()
        setColDialog(null)
      } else if (boardDialogMode) {
        e.stopPropagation()
        setBoardDialogMode(null)
      } else if (addingCardColId) {
        e.stopPropagation()
        setAddingCardColId(null)
        setNewCardTitle('')
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    activeCardMenuEntry,
    activeColumnMenuEntry,
    labelManagerOpen,
    openCardId,
    colDialog,
    boardDialogMode,
    addingCardColId,
    closeCardMenu,
    closeColumnMenu,
    closeCardModal,
  ])

  const handleSelectBoard = async (boardId: string) => {
    setColumnMenu(null)
    setCardMenu(null)
    setSelectedBoardId(boardId)
    setLoading(true)
    setActionError(null)
    try {
      const detail = await remoteApi.getTeamBoard(bot.id, boardId, {
        includeArchived: showArchived,
      })
      setBoardDetail(detail)
    } catch (err) {
      setActionError(formatError(err))
    } finally {
      setLoading(false)
    }
  }

  const openCreateBoardDialog = () => {
    setBoardNameInput('')
    setBoardDescInput('')
    setBoardColorInput(null)
    setActionError(null)
    setBoardDialogMode('create')
  }

  const openEditBoardDialog = () => {
    if (!boardDetail) return
    setBoardNameInput(boardDetail.board.name)
    setBoardDescInput(boardDetail.board.description)
    setBoardColorInput(boardDetail.board.color)
    setActionError(null)
    setBoardDialogMode('edit')
  }

  const handleSubmitBoardDialog = async (e: FormEvent) => {
    e.preventDefault()
    if (boardSaving) return
    const trimmed = boardNameInput.trim()
    if (!trimmed) {
      setActionError('Enter a board name.')
      return
    }
    setBoardSaving(true)
    setActionError(null)
    try {
      if (boardDialogMode === 'create') {
        const created = await remoteApi.createTeamBoard(bot.id, {
          name: trimmed,
          description: boardDescInput,
          color: boardColorInput,
        })
        setBoardDialogMode(null)
        setBoardDetail(created)
        setSelectedBoardId(created.board.id)
        await loadBoardsAndSelected({ preferredBoardId: created.board.id, silent: true })
      } else if (boardDialogMode === 'edit' && boardDetail) {
        await remoteApi.updateTeamBoard(bot.id, boardDetail.board.id, {
          name: trimmed,
          description: boardDescInput,
          color: boardColorInput,
          expectedVersion: boardDetail.board.version,
        })
        setBoardDialogMode(null)
        await loadBoardsAndSelected({ preferredBoardId: boardDetail.board.id, silent: true })
      }
    } catch (err) {
      setActionError(formatError(err))
    } finally {
      setBoardSaving(false)
    }
  }

  const handleToggleBoardArchived = async () => {
    if (!boardDetail) return
    setActionError(null)
    try {
      await remoteApi.setTeamBoardArchived(bot.id, boardDetail.board.id, {
        archived: !boardDetail.board.archived,
        expectedVersion: boardDetail.board.version,
      })
      await loadBoardsAndSelected({
        preferredBoardId: boardDetail.board.archived ? boardDetail.board.id : null,
        silent: true,
      })
    } catch (err) {
      setActionError(formatError(err))
    }
  }

  const openCreateColumnDialog = () => {
    setColNameInput('')
    setColColorInput(null)
    setActionError(null)
    setColDialog({ mode: 'create' })
  }

  const openEditColumnDialog = (column: BotTeamBoardColumnView) => {
    setColNameInput(column.name)
    setColColorInput(column.color)
    setActionError(null)
    setColDialog({ mode: 'edit', column })
  }

  const handleSubmitColumnDialog = async (e: FormEvent) => {
    e.preventDefault()
    if (!boardDetail || !colDialog || colSaving) return
    const trimmed = colNameInput.trim()
    if (!trimmed) {
      setActionError('Enter a column name.')
      return
    }
    setColSaving(true)
    setActionError(null)
    try {
      if (colDialog.mode === 'create') {
        await remoteApi.createTeamColumn(bot.id, boardDetail.board.id, {
          name: trimmed,
          color: colColorInput,
          expectedVersion: boardDetail.board.version,
        })
      } else {
        await remoteApi.updateTeamColumn(bot.id, colDialog.column.id, {
          name: trimmed,
          color: colColorInput,
          expectedVersion: colDialog.column.version,
        })
      }
      setColDialog(null)
      await loadBoardsAndSelected({ preferredBoardId: boardDetail.board.id, silent: true })
    } catch (err) {
      setActionError(formatError(err))
    } finally {
      setColSaving(false)
    }
  }

  const handleMoveColumn = async (column: BotTeamBoardColumnView, direction: 'left' | 'right') => {
    if (!boardDetail) return
    const cols = boardDetail.columns
    const idx = cols.findIndex((c) => c.id === column.id)
    const targetIdx = direction === 'left' ? idx - 1 : idx + 1
    if (idx < 0 || targetIdx < 0 || targetIdx >= cols.length) return
    const sibling = cols[targetIdx]
    setActionError(null)
    try {
      const updated = await remoteApi.moveTeamColumn(bot.id, column.id, {
        ...(direction === 'left' ? { beforeId: sibling.id } : { afterId: sibling.id }),
        expectedVersion: boardDetail.board.version,
        expectedColumnVersion: column.version,
        includeArchived: showArchived,
      })
      setBoardDetail(updated)
    } catch (err) {
      setActionError(formatError(err))
      await loadBoardsAndSelected({ preferredBoardId: boardDetail.board.id, silent: true })
    }
  }

  const handleSetColumnArchived = async (column: BotTeamBoardColumnView, archived: boolean) => {
    if (!boardDetail) return
    setActionError(null)
    try {
      await remoteApi.setTeamColumnArchived(bot.id, column.id, {
        archived,
        expectedVersion: column.version,
      })
      await loadBoardsAndSelected({ preferredBoardId: boardDetail.board.id, silent: true })
    } catch (err) {
      setActionError(formatError(err))
    }
  }

  const handleCreateCard = async (column: BotTeamBoardColumnView) => {
    if (!boardDetail || creatingCard) return
    const trimmed = newCardTitle.trim()
    if (!trimmed) return
    setCreatingCard(true)
    setActionError(null)
    try {
      await remoteApi.createTeamCard(bot.id, {
        boardId: boardDetail.board.id,
        columnId: column.id,
        title: trimmed,
        expectedVersion: column.version,
      })
      setNewCardTitle('')
      setAddingCardColId(null)
      await loadBoardsAndSelected({ preferredBoardId: boardDetail.board.id, silent: true })
    } catch (err) {
      setActionError(formatError(err))
    } finally {
      setCreatingCard(false)
    }
  }

  const handleMoveCard = async (
    card: BotTeamCardSummary | BotTeamCardDetail,
    targetColumnId: string,
    anchor?: { beforeId?: string; afterId?: string; position?: 'start' | 'end' },
  ) => {
    if (!boardDetail) return
    const targetCol = boardDetail.columns.find((c) => c.id === targetColumnId)
    setActionError(null)
    try {
      const moved = await remoteApi.moveTeamCard(bot.id, card.id, {
        columnId: targetColumnId,
        ...anchor,
        expectedVersion: card.version,
        ...(targetCol ? { expectedColumnVersion: targetCol.version } : {}),
      })
      if (openCardId === card.id) {
        setCardDetail(moved)
        const hist = await remoteApi.getTeamCardHistory(bot.id, card.id, { limit: 50 })
        setCardHistory(hist)
      }
      await loadBoardsAndSelected({ preferredBoardId: boardDetail.board.id, silent: true })
    } catch (err) {
      setActionError(formatError(err))
      await loadBoardsAndSelected({ preferredBoardId: boardDetail.board.id, silent: true })
    }
  }

  const handleMoveCardVertical = async (
    column: BotTeamBoardColumnView,
    visibleCards: readonly BotTeamCardSummary[],
    card: BotTeamCardSummary,
    direction: 'up' | 'down',
  ) => {
    const anchor = resolveVerticalCardMoveAnchor(visibleCards, card.id, direction)
    if (!anchor) return
    await handleMoveCard(card, column.id, anchor)
  }

  const handleCardDragStart = (e: DragEvent, cardId: string) => {
    draggingCardIdRef.current = cardId
    setDraggingCardId(cardId)
    setDropBeforeCardId(null)
    e.dataTransfer.setData('text/plain', cardId)
    e.dataTransfer.effectAllowed = 'move'
  }

  const handleCardDragEnd = () => {
    draggingCardIdRef.current = null
    setDraggingCardId(null)
    setDropColumnId(null)
    setDropBeforeCardId(null)
  }

  const handleColumnDragOver = (e: DragEvent, colId: string) => {
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    if (dropColumnId !== colId) setDropColumnId(colId)
    if (dropBeforeCardId !== null) setDropBeforeCardId(null)
  }

  const handleColumnDragLeave = (e: DragEvent, colId: string) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
    if (dropColumnId === colId) setDropColumnId(null)
  }

  const handleCardDragOver = (e: DragEvent, colId: string, cardId: string) => {
    e.preventDefault()
    e.stopPropagation()
    e.dataTransfer.dropEffect = 'move'
    if (dropColumnId !== colId) setDropColumnId(colId)
    const activeDrag = draggingCardIdRef.current ?? draggingCardId
    if (activeDrag && activeDrag !== cardId) {
      if (dropBeforeCardId !== cardId) setDropBeforeCardId(cardId)
    } else if (dropBeforeCardId !== null) {
      setDropBeforeCardId(null)
    }
  }

  const handleCardDragLeave = (e: DragEvent, cardId: string) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
    if (dropBeforeCardId === cardId) setDropBeforeCardId(null)
  }

  const handleColumnDrop = async (e: DragEvent, targetCol: BotTeamBoardColumnView, beforeCardId?: string) => {
    e.preventDefault()
    e.stopPropagation()
    const cardId = draggingCardIdRef.current || draggingCardId || e.dataTransfer.getData('text/plain')
    draggingCardIdRef.current = null
    setDraggingCardId(null)
    setDropColumnId(null)
    setDropBeforeCardId(null)
    if (!cardId || !boardDetail || beforeCardId === cardId) return
    let sourceCard: BotTeamCardSummary | undefined
    for (const col of boardDetail.columns) {
      const found = col.cards.find((c) => c.id === cardId)
      if (found) {
        sourceCard = found
        break
      }
    }
    if (!sourceCard) return
    await handleMoveCard(
      sourceCard,
      targetCol.id,
      beforeCardId ? { beforeId: beforeCardId } : { position: 'end' },
    )
  }

  const openCardModal = (cardId: string, opts?: { startEditing?: boolean }) => {
    openCardIdRef.current = cardId
    setOpenCardId(cardId)
    if (cardDetailRef.current?.id !== cardId) setCardDetail(null)
    setCardEditing(false)
    setEditBaseVersion(null)
    setRemoteChangedWhileEditing(false)
    setCardTab('comments')
    setCommentDraft('')
    setCommentError(null)
    setRestoreTargetColId(boardDetail?.columns[0]?.id ?? '')
    void loadCardDetailAndHistory(cardId, { enterEditOnLoad: opts?.startEditing })
  }

  const openLabelManager = () => {
    if (!boardDetail) return
    setNewLabelName('')
    setNewLabelColor(pickDefaultBoardLabelColor(boardDetail.labels.map((l) => l.color)))
    setEditingLabelId(null)
    setLabelManagerError(null)
    setActionError(null)
    setLabelManagerOpen(true)
  }

  const closeLabelManager = () => {
    setLabelManagerOpen(false)
    setLabelManagerError(null)
    setEditingLabelId(null)
  }

  const handleCreateBoardLabel = async (e: FormEvent) => {
    e.preventDefault()
    if (!boardDetail || labelSaving) return
    const trimmed = newLabelName.trim()
    if (!trimmed) {
      setLabelManagerError('Enter a label name.')
      return
    }
    setLabelSaving(true)
    setLabelManagerError(null)
    try {
      await remoteApi.createTeamLabel(bot.id, boardDetail.board.id, {
        name: trimmed,
        color: newLabelColor,
      })
      const refreshed = await loadBoardsAndSelected({
        preferredBoardId: boardDetail.board.id,
        silent: true,
      })
      setNewLabelName('')
      setNewLabelColor(
        pickDefaultBoardLabelColor((refreshed?.labels ?? boardDetail.labels).map((l) => l.color)),
      )
    } catch (err) {
      setLabelManagerError(formatError(err))
    } finally {
      setLabelSaving(false)
    }
  }

  const startEditBoardLabel = (lbl: BotTeamBoardLabelView) => {
    setLabelManagerError(null)
    setEditingLabelId(lbl.id)
    setEditLabelName(lbl.name)
    setEditLabelColor(lbl.color)
  }

  const handleSaveEditBoardLabel = async (lbl: BotTeamBoardLabelView) => {
    if (!boardDetail || labelSaving) return
    const trimmed = editLabelName.trim()
    if (!trimmed) {
      setLabelManagerError('Enter a label name.')
      return
    }
    setLabelSaving(true)
    setLabelManagerError(null)
    try {
      await remoteApi.updateTeamLabel(bot.id, lbl.id, {
        name: trimmed,
        color: editLabelColor,
        expectedVersion: lbl.version,
      })
      setEditingLabelId(null)
      const refreshed = await loadBoardsAndSelected({
        preferredBoardId: boardDetail.board.id,
        silent: true,
      })
      if (openCardId) {
        const validBoardLabelsForBoard = refreshed
          ? {
              boardId: refreshed.board.id,
              labelIds: new Set(refreshed.labels.map((l) => l.id)),
            }
          : undefined
        await loadCardDetailAndHistory(openCardId, {
          isLiveRefresh: true,
          validBoardLabelsForBoard,
        })
      }
    } catch (err) {
      setLabelManagerError(formatError(err))
    } finally {
      setLabelSaving(false)
    }
  }

  const handleDeleteBoardLabel = async (lbl: BotTeamBoardLabelView) => {
    if (!boardDetail || labelSaving) return
    setLabelSaving(true)
    setLabelManagerError(null)
    try {
      await remoteApi.deleteTeamLabel(bot.id, lbl.id, {
        expectedVersion: lbl.version,
      })
      if (editingLabelId === lbl.id) setEditingLabelId(null)
      const refreshed = await loadBoardsAndSelected({
        preferredBoardId: boardDetail.board.id,
        silent: true,
      })
      setNewLabelColor(
        pickDefaultBoardLabelColor((refreshed?.labels ?? []).map((l) => l.color)),
      )
      if (openCardId) {
        const validBoardLabelsForBoard = refreshed
          ? {
              boardId: refreshed.board.id,
              labelIds: new Set(refreshed.labels.map((l) => l.id)),
            }
          : undefined
        await loadCardDetailAndHistory(openCardId, {
          isLiveRefresh: true,
          validBoardLabelsForBoard,
        })
      }
    } catch (err) {
      setLabelManagerError(formatError(err))
    } finally {
      setLabelSaving(false)
    }
  }

  const addReminderOffsetToDraft = (offsetMinutes: number) => {
    if (
      !Number.isInteger(offsetMinutes) ||
      offsetMinutes < 0 ||
      offsetMinutes > BOT_CARD_REMINDER_MAX_OFFSET_MINUTES
    ) {
      setActionError(
        `Reminder offset must be an integer between 0 and ${BOT_CARD_REMINDER_MAX_OFFSET_MINUTES} minutes.`,
      )
      return
    }
    setCardRemindersDraft((prev) => {
      if (prev.includes(offsetMinutes)) return prev
      if (prev.length >= BOT_CARD_MAX_REMINDERS) {
        setActionError(`A card may have at most ${BOT_CARD_MAX_REMINDERS} reminders.`)
        return prev
      }
      return [...prev, offsetMinutes].sort((a, b) => a - b)
    })
  }

  const removeReminderOffsetFromDraft = (offsetMinutes: number) => {
    setCardRemindersDraft((prev) => prev.filter((item) => item !== offsetMinutes))
  }

  const handleToggleDueComplete = async (detail: BotTeamCardDetail) => {
    if (degraded || cardSaving || detail.dueAt === null) return
    setCardSaving(true)
    setActionError(null)
    try {
      const nextComplete = detail.recurrence ? true : !detail.dueComplete
      const updated = await remoteApi.updateTeamCard(bot.id, detail.id, {
        dueComplete: nextComplete,
        expectedVersion: detail.version,
      })
      setCardDetail(updated)
      const syncedDraft = cardDetailToEditDraft(updated, timezone)
      setCardDueLocalDraft(syncedDraft.dueLocalInput)
      setCardDueCompleteDraft(syncedDraft.dueComplete)
      setCardRecurrenceFreqDraft(syncedDraft.recurrenceFrequency)
      setCardRecurrenceIntervalDraft(syncedDraft.recurrenceInterval)
      setCardRemindersDraft(syncedDraft.reminders)
      const hist = await remoteApi.getTeamCardHistory(bot.id, updated.id, { limit: 50 })
      setCardHistory(hist)
      await loadBoardsAndSelected({ preferredBoardId: updated.boardId, silent: true })
    } catch (err) {
      setActionError(formatError(err))
    } finally {
      setCardSaving(false)
    }
  }

  const handleSaveCardEdits = async (e: FormEvent) => {
    e.preventDefault()
    if (!cardDetail || cardSaving) return
    const trimmedTitle = cardTitleDraft.trim()
    if (!trimmedTitle) {
      setActionError('Card title cannot be empty.')
      return
    }
    const trimmedDue = cardDueLocalDraft.trim()
    let recurrencePatch: { frequency: BotCardRecurrenceFrequency; interval: number } | null = null
    if (trimmedDue && cardRecurrenceFreqDraft) {
      const parsedInterval = Number.parseInt(cardRecurrenceIntervalDraft, 10)
      if (
        !Number.isInteger(parsedInterval) ||
        parsedInterval < 1 ||
        parsedInterval > BOT_CARD_RECURRENCE_MAX_INTERVAL
      ) {
        setActionError(
          `Recurrence interval must be an integer between 1 and ${BOT_CARD_RECURRENCE_MAX_INTERVAL}.`,
        )
        return
      }
      recurrencePatch = { frequency: cardRecurrenceFreqDraft, interval: parsedInterval }
    }

    setCardSaving(true)
    setActionError(null)
    try {
      const schedulingPatch = trimmedDue
        ? {
            dueAt: trimmedDue,
            dueComplete: recurrencePatch ? false : cardDueCompleteDraft,
            recurrence: recurrencePatch,
            reminders: cardRemindersDraft,
          }
        : {
            dueAt: null,
          }
      const updated = await remoteApi.updateTeamCard(bot.id, cardDetail.id, {
        title: trimmedTitle,
        description: cardDescDraft,
        labelIds: cardLabelIdsDraft,
        assigneeBotIds: cardAssigneesDraft,
        ...schedulingPatch,
        expectedVersion: editBaseVersion ?? cardDetail.version,
      })
      setCardDetail(updated)
      const syncedDraft = cardDetailToEditDraft(updated, timezone)
      setCardTitleDraft(syncedDraft.title)
      setCardDescDraft(syncedDraft.description)
      setCardLabelIdsDraft(syncedDraft.labelIds)
      setCardAssigneesDraft(syncedDraft.assigneeBotIds)
      setCardDueLocalDraft(syncedDraft.dueLocalInput)
      setCardDueCompleteDraft(syncedDraft.dueComplete)
      setCardRecurrenceFreqDraft(syncedDraft.recurrenceFrequency)
      setCardRecurrenceIntervalDraft(syncedDraft.recurrenceInterval)
      setCardRemindersDraft(syncedDraft.reminders)
      setCardEditing(false)
      setEditBaseVersion(null)
      setRemoteChangedWhileEditing(false)
      const hist = await remoteApi.getTeamCardHistory(bot.id, updated.id, { limit: 50 })
      setCardHistory(hist)
      await loadBoardsAndSelected({ preferredBoardId: updated.boardId, silent: true })
    } catch (err) {
      setActionError(formatError(err))
    } finally {
      setCardSaving(false)
    }
  }

  const handleArchiveOrRestoreCard = async (
    card: BotTeamCardDetail | BotTeamCardSummary,
    archived: boolean,
    columnIdOverride?: string,
  ) => {
    setActionError(null)
    try {
      const updated = await remoteApi.setTeamCardArchived(bot.id, card.id, {
        archived,
        ...(columnIdOverride ? { columnId: columnIdOverride } : {}),
        expectedVersion: card.version,
      })
      if (openCardId === card.id) {
        setCardDetail(updated)
        const hist = await remoteApi.getTeamCardHistory(bot.id, updated.id, { limit: 50 })
        setCardHistory(hist)
      }
      await loadBoardsAndSelected({ preferredBoardId: updated.boardId, silent: true })
    } catch (err) {
      setActionError(formatError(err))
    }
  }

  const handleAddComment = async (e: FormEvent) => {
    e.preventDefault()
    if (!cardDetail || commentSaving) return
    const body = commentDraft.trim()
    if (!body) return
    setCommentSaving(true)
    setCommentError(null)
    setActionError(null)
    try {
      const res = await remoteApi.addTeamCardComment(bot.id, cardDetail.id, { body })
      setCardDetail(res.card)
      setCommentDraft('')
      setCommentError(null)
      const hist = await remoteApi.getTeamCardHistory(bot.id, res.card.id, { limit: 50 })
      setCardHistory(hist)
      await loadBoardsAndSelected({ preferredBoardId: res.card.boardId, silent: true })
    } catch (err) {
      setCommentError(formatError(err))
    } finally {
      setCommentSaving(false)
    }
  }

  const handleLoadOlderHistory = async () => {
    if (!cardDetail || !cardHistory || !cardHistory.hasMore || !cardHistory.nextBeforeSeq || historyLoading) {
      return
    }
    setHistoryLoading(true)
    try {
      const older = await remoteApi.getTeamCardHistory(bot.id, cardDetail.id, {
        beforeSeq: cardHistory.nextBeforeSeq,
        limit: 50,
      })
      setCardHistory({
        ...older,
        events: [...older.events, ...cardHistory.events],
      })
    } catch (err) {
      setActionError(formatError(err))
    } finally {
      setHistoryLoading(false)
    }
  }

  const toggleDraftLabel = (labelId: string) => {
    setCardLabelIdsDraft((prev) =>
      prev.includes(labelId) ? prev.filter((id) => id !== labelId) : [...prev, labelId],
    )
  }

  const toggleDraftAssignee = (memberBotId: string) => {
    setCardAssigneesDraft((prev) =>
      prev.includes(memberBotId) ? prev.filter((id) => id !== memberBotId) : [...prev, memberBotId],
    )
  }

  return (
    <div className="rw-cards-view" data-testid="bot-boards-view">
      {/* Compact two-row header (+ optional subtitle row when description or archived is present) */}
      <header className="rw-cards-header">
        <div className="rw-cards-toolbar">
          <div className="rw-cards-toolbar__left">
            <button
              type="button"
              className="rw-icon-btn"
              aria-label="Back to chat"
              onClick={onBack}
              data-testid="boards-back-btn"
            >
              <ArrowLeft className="rw-icon" aria-hidden />
            </button>
            <Kanban className="rw-icon rw-cards-toolbar__icon" aria-hidden />
            {boardDetail ? (
              <div
                className={cx(
                  'rw-cards-board-selector-wrap',
                  boardDetail.board.color && `rw-cards-accent--${boardDetail.board.color}`,
                )}
                data-testid="boards-active-banner"
                data-board-color={boardDetail.board.color ?? ''}
              >
                {boardDetail.board.color && (
                  <span className="rw-cards-board-dot" data-testid="boards-color-dot" aria-hidden />
                )}
                {boards.length > 0 ? (
                  <select
                    className="rw-cards-select rw-cards-select--board"
                    aria-label="Select board"
                    data-testid="boards-selector"
                    value={selectedBoardId ?? ''}
                    onChange={(e) => void handleSelectBoard(e.target.value)}
                  >
                    {boards.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                        {b.archived ? ' [Archived]' : ''}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span className="rw-cards-toolbar__heading">{boardDetail.board.name}</span>
                )}
                <span className="rw-cards-sr-only">{boardDetail.board.name}</span>
              </div>
            ) : (
              <>
                <span className="rw-cards-toolbar__heading">Boards</span>
                {boards.length > 0 && (
                  <select
                    className="rw-cards-select rw-cards-select--board"
                    aria-label="Select board"
                    data-testid="boards-selector"
                    value={selectedBoardId ?? ''}
                    onChange={(e) => void handleSelectBoard(e.target.value)}
                  >
                    {boards.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                        {b.archived ? ' [Archived]' : ''}
                      </option>
                    ))}
                  </select>
                )}
              </>
            )}
          </div>

          <div className="rw-cards-toolbar__right">
            <button
              type="button"
              className="rw-btn rw-btn--primary rw-btn--sm"
              disabled={degraded}
              onClick={openCreateBoardDialog}
              data-testid="boards-create-btn"
            >
              <Plus className="rw-icon-xs" aria-hidden />
              <span>New board</span>
            </button>
            {boardDetail && (
              <>
                <button
                  type="button"
                  className="rw-btn rw-btn--sm"
                  onClick={openLabelManager}
                  data-testid="boards-labels-btn"
                >
                  <Tag className="rw-icon-xs" aria-hidden />
                  <span>Labels ({boardLabels.length})</span>
                </button>
                <button
                  type="button"
                  className="rw-icon-btn"
                  aria-label="Edit board"
                  disabled={degraded}
                  onClick={openEditBoardDialog}
                  data-testid="boards-edit-btn"
                >
                  <Pencil className="rw-icon" aria-hidden />
                </button>
                <button
                  type="button"
                  className="rw-icon-btn"
                  aria-label={boardDetail.board.archived ? 'Restore board' : 'Archive board'}
                  disabled={degraded}
                  onClick={() => void handleToggleBoardArchived()}
                  data-testid="boards-archive-toggle-btn"
                >
                  {boardDetail.board.archived ? (
                    <ArchiveRestore className="rw-icon" aria-hidden />
                  ) : (
                    <Archive className="rw-icon" aria-hidden />
                  )}
                </button>
              </>
            )}
            <button
              type="button"
              className="rw-icon-btn"
              aria-label="Refresh boards"
              onClick={() => void loadBoardsAndSelected()}
              data-testid="boards-refresh-btn"
            >
              <RefreshCw className="rw-icon" aria-hidden />
            </button>
          </div>
        </div>

        <div className="rw-cards-filters">
          <div className="rw-cards-search-wrap">
            <Search className="rw-icon-xs" aria-hidden />
            <input
              type="search"
              className="rw-cards-search"
              placeholder="Filter cards…"
              aria-label="Filter cards"
              data-testid="boards-search-input"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            {searchQuery && (
              <button
                type="button"
                className="rw-cards-clear-btn"
                aria-label="Clear filter"
                onClick={() => setSearchQuery('')}
              >
                <X className="rw-icon-xs" aria-hidden />
              </button>
            )}
          </div>

          <select
            className="rw-cards-select rw-cards-select--sm"
            aria-label="Filter by assignee"
            data-testid="boards-assignee-filter"
            value={assigneeFilter}
            onChange={(e) => setAssigneeFilter(e.target.value)}
          >
            <option value="">All assignees</option>
            {teamMembers.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>

          <select
            className="rw-cards-select rw-cards-select--sm"
            aria-label="Filter by label"
            data-testid="boards-label-filter"
            value={labelFilter}
            onChange={(e) => setLabelFilter(e.target.value)}
          >
            <option value="">All labels</option>
            {boardLabels.map((lbl) => (
              <option key={lbl.id} value={lbl.id}>
                {lbl.name}
              </option>
            ))}
          </select>

          <label className="rw-cards-archived-toggle">
            <input
              type="checkbox"
              checked={showArchived}
              onChange={(e) => setShowArchived(e.target.checked)}
              data-testid="boards-show-archived-toggle"
            />
            <span>Show archived</span>
          </label>
        </div>

        {boardDetail &&
          (boardDetail.board.description.trim().length > 0 || boardDetail.board.archived) && (
            <div className="rw-cards-board-subtitle" data-testid="boards-subtitle-row">
              <div className="rw-cards-board-subtitle__meta">
                {boardDetail.board.archived && (
                  <span className="rw-cards-badge rw-cards-badge--archived">Archived</span>
                )}
                {boardDetail.board.description.trim().length > 0 && (
                  <span className="rw-cards-board-subtitle__desc">
                    {boardDetail.board.description}
                  </span>
                )}
              </div>
              {boardDetail.board.archived && (
                <button
                  type="button"
                  className="rw-btn rw-btn--sm"
                  disabled={degraded}
                  onClick={() => void handleToggleBoardArchived()}
                  data-testid="boards-subtitle-restore-btn"
                >
                  Restore board
                </button>
              )}
            </div>
          )}
      </header>

      {actionError && (
        <div className="rw-banner rw-banner--danger" role="alert" data-testid="boards-error-banner">
          <span>{actionError}</span>
          <button
            type="button"
            className="rw-icon-btn"
            aria-label="Dismiss error"
            onClick={() => setActionError(null)}
          >
            <X className="rw-icon-xs" aria-hidden />
          </button>
        </div>
      )}

      {/* Body */}
      {loading && !boardDetail ? (
        <div className="rw-cards-empty">
          <LoaderCircle className="rw-icon rw-spin" aria-hidden />
          <span>Loading team boards…</span>
        </div>
      ) : error && !boardDetail ? (
        <div className="rw-cards-empty" role="alert">
          <span>{error}</span>
        </div>
      ) : !boardDetail ? (
        <div className="rw-cards-empty rw-cards-empty--stack" data-testid="boards-empty-state">
          <Kanban className="rw-cards-empty__icon" aria-hidden />
          <h3 className="rw-cards-empty__title">No team boards yet</h3>
          <p className="rw-cards-empty__desc">
            Create a board with default To do, Doing, and Done columns so your team bots and you can
            coordinate work together.
          </p>
          <button
            type="button"
            className="rw-btn rw-btn--primary"
            disabled={degraded}
            onClick={openCreateBoardDialog}
            data-testid="boards-empty-create-btn"
          >
            Create board
          </button>
        </div>
      ) : (
        <div className="rw-cards-canvas" data-testid="boards-canvas">
          <div className="rw-cards-columns">
            {boardDetail.columns.map((col) => {
              const visibleCards = col.cards.filter(cardMatchesFilters)
              const isFilteredCount = col.cards.length > 0 && visibleCards.length !== col.cards.length
              const isFilteredEmpty = col.cards.length > 0 && visibleCards.length === 0
              return (
                <section
                  key={col.id}
                  className={cx(
                    'rw-cards-column',
                    col.color && 'rw-cards-column--tinted',
                    col.color && `rw-cards-accent--${col.color}`,
                    dropColumnId === col.id && 'rw-cards-column--drop-target',
                  )}
                  aria-label={`Column ${col.name}`}
                  data-testid="boards-column"
                  data-column-id={col.id}
                  data-column-color={col.color ?? ''}
                  onDragOver={(e) => handleColumnDragOver(e, col.id)}
                  onDragLeave={(e) => handleColumnDragLeave(e, col.id)}
                  onDrop={(e) => void handleColumnDrop(e, col)}
                >
                  <header className="rw-cards-column__head">
                    <div className="rw-cards-column__title-row">
                      {col.color && (
                        <span
                          className="rw-cards-column__dot"
                          data-testid="column-color-dot"
                          aria-hidden
                        />
                      )}
                      <h3 className="rw-cards-column__title" title={col.name}>
                        {col.name}
                      </h3>
                      <span className="rw-cards-column__count" data-testid="column-card-count">
                        {isFilteredCount
                          ? `${visibleCards.length} / ${col.cards.length}`
                          : visibleCards.length}
                      </span>
                    </div>
                    <div className="rw-cards-column__actions">
                      <button
                        type="button"
                        className="rw-cards-column__menu-btn"
                        aria-label={`Column actions for ${col.name}`}
                        aria-haspopup="menu"
                        onClick={(e) => {
                          setCardMenu(null)
                          setColumnMenu({ columnId: col.id, triggerEl: e.currentTarget })
                        }}
                        data-testid="column-menu-btn"
                      >
                        <MoreHorizontal className="rw-icon-sm" aria-hidden />
                      </button>
                    </div>
                  </header>

                  <div className="rw-cards-column__list">
                    {isFilteredEmpty ? (
                      <p
                        className="rw-cards-column__filtered-empty"
                        data-testid="column-filtered-empty"
                      >
                        No matching cards
                      </p>
                    ) : (
                      visibleCards.map((card) => {
                        const hasLeftMeta =
                          card.dueAt !== null ||
                          card.hasDescription ||
                          card.commentCount > 0 ||
                          card.watchers.length > 0
                        const hasMetadata = hasLeftMeta || card.assignees.length > 0
                        return (
                          <article
                            key={card.id}
                            className={cx(
                              'rw-cards-card',
                              draggingCardId === card.id && 'rw-cards-card--dragging',
                              dropBeforeCardId === card.id &&
                                draggingCardId !== card.id &&
                                'rw-cards-card--drop-before',
                            )}
                            draggable={!degraded && !boardDetail.board.archived}
                            onDragStart={(e) => handleCardDragStart(e, card.id)}
                            onDragEnd={handleCardDragEnd}
                            onDragOver={(e) => handleCardDragOver(e, col.id, card.id)}
                            onDragLeave={(e) => handleCardDragLeave(e, card.id)}
                            onDrop={(e) => void handleColumnDrop(e, col, card.id)}
                            data-testid="boards-card"
                            data-card-id={card.id}
                          >
                            <div className="rw-cards-card__main">
                              <button
                                type="button"
                                className="rw-cards-card__body"
                                onClick={() => openCardModal(card.id)}
                                data-testid="boards-card-open-btn"
                              >
                                {card.labels.length > 0 && (
                                  <div className="rw-cards-labels" data-testid="card-zone-labels">
                                    {card.labels.map((lbl) => (
                                      <span
                                        key={lbl.id}
                                        className={cx(
                                          'rw-cards-label',
                                          `rw-cards-label--${lbl.color}`,
                                        )}
                                        data-testid="card-label-pill"
                                        data-label-id={lbl.id}
                                        data-label-color={lbl.color}
                                      >
                                        {lbl.name}
                                      </span>
                                    ))}
                                  </div>
                                )}

                                <div className="rw-cards-card__title-row">
                                  <div className="rw-cards-card__title">{card.title}</div>
                                </div>

                                {hasMetadata && (
                                  <div className="rw-cards-card__meta" data-testid="card-zone-meta">
                                    {hasLeftMeta && (
                                      <div className="rw-cards-card__meta-left">
                                        <DueBadge card={card} timezone={timezone} />
                                        {card.hasDescription && (
                                          <span className="rw-cards-meta-item" title="Has description">
                                            <AlignLeft className="rw-icon-xs" aria-hidden />
                                          </span>
                                        )}
                                        {card.commentCount > 0 && (
                                          <span
                                            className="rw-cards-meta-item"
                                            title={`${card.commentCount} comments`}
                                          >
                                            <MessageSquare className="rw-icon-xs" aria-hidden />
                                            <span>{card.commentCount}</span>
                                          </span>
                                        )}
                                        {card.watchers.length > 0 && (
                                          <span
                                            className="rw-cards-meta-item rw-cards-watcher-count"
                                            title={`${card.watchers.length} ${card.watchers.length === 1 ? 'watcher' : 'watchers'}: ${card.watchers.map((w) => (w.deleted ? `${w.displayName} (deleted)` : w.mention)).join(', ')}`}
                                            data-testid="card-watcher-count"
                                          >
                                            <Eye className="rw-icon-xs" aria-hidden />
                                            <span>{card.watchers.length}</span>
                                          </span>
                                        )}
                                      </div>
                                    )}
                                    {card.assignees.length > 0 && (
                                      <div className="rw-cards-card__meta-right">
                                        {card.assignees.map((a) => (
                                          <AssigneePill key={a.botId} assignee={a} />
                                        ))}
                                      </div>
                                    )}
                                  </div>
                                )}
                              </button>

                              <button
                                type="button"
                                className="rw-cards-card__menu-btn"
                                aria-label={`Card actions for ${card.title}`}
                                aria-haspopup="menu"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  setColumnMenu(null)
                                  setCardMenu({
                                    columnId: col.id,
                                    cardId: card.id,
                                    triggerEl: e.currentTarget,
                                  })
                                }}
                                data-testid="card-menu-btn"
                              >
                                <MoreHorizontal className="rw-icon-sm" aria-hidden />
                              </button>
                            </div>
                          </article>
                        )
                      })
                    )}
                  </div>

                  {!boardDetail.board.archived && (
                    <div className="rw-cards-column__foot">
                      {addingCardColId === col.id ? (
                        <form
                          className="rw-cards-add-card-form"
                          onSubmit={(e) => {
                            e.preventDefault()
                            void handleCreateCard(col)
                          }}
                        >
                          <input
                            type="text"
                            className="rw-input"
                            placeholder="Card title…"
                            aria-label="New card title"
                            autoFocus
                            value={newCardTitle}
                            onChange={(e) => setNewCardTitle(e.target.value)}
                            data-testid="column-new-card-input"
                          />
                          <div className="rw-cards-add-card-actions">
                            <button
                              type="submit"
                              className="rw-btn rw-btn--primary rw-btn--sm"
                              disabled={creatingCard || !newCardTitle.trim()}
                              data-testid="column-new-card-submit"
                            >
                              Add
                            </button>
                            <button
                              type="button"
                              className="rw-btn rw-btn--sm"
                              onClick={() => {
                                setAddingCardColId(null)
                                setNewCardTitle('')
                              }}
                            >
                              Cancel
                            </button>
                          </div>
                        </form>
                      ) : (
                        <button
                          type="button"
                          className="rw-cards-add-card-trigger"
                          disabled={degraded}
                          onClick={() => {
                            setAddingCardColId(col.id)
                            setNewCardTitle('')
                          }}
                          data-testid="column-add-card-btn"
                        >
                          <Plus className="rw-icon-xs" aria-hidden />
                          <span>Add card</span>
                        </button>
                      )}
                    </div>
                  )}
                </section>
              )
            })}

            {!boardDetail.board.archived && (
              <div className="rw-cards-add-column">
                <button
                  type="button"
                  className="rw-btn rw-btn--sm"
                  disabled={degraded}
                  onClick={openCreateColumnDialog}
                  data-testid="boards-add-column-btn"
                >
                  <Plus className="rw-icon-xs" aria-hidden />
                  <span>Add column</span>
                </button>
              </div>
            )}
          </div>

          {showArchived &&
            (boardDetail.archivedColumns.length > 0 || boardDetail.archivedCards.length > 0) && (
              <section className="rw-cards-archived-panel" data-testid="boards-archived-section">
                {boardDetail.archivedColumns.length > 0 && (
                  <div className="rw-cards-archived-group">
                    <h4>Archived columns ({boardDetail.archivedColumns.length})</h4>
                    <ul className="rw-cards-archived-list">
                      {boardDetail.archivedColumns.map((col) => (
                        <li key={col.id} className="rw-cards-archived-row">
                          <span>{col.name}</span>
                          <button
                            type="button"
                            className="rw-btn rw-btn--sm"
                            disabled={degraded}
                            onClick={() => void handleSetColumnArchived(col, false)}
                            data-testid="archived-column-restore-btn"
                          >
                            Restore
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {boardDetail.archivedCards.length > 0 && (
                  <div className="rw-cards-archived-group">
                    <h4>Archived cards ({boardDetail.archivedCards.length})</h4>
                    <ul className="rw-cards-archived-list">
                      {boardDetail.archivedCards.filter(cardMatchesFilters).map((card) => (
                        <li key={card.id} className="rw-cards-archived-row">
                          <button
                            type="button"
                            className="rw-cards-link-btn"
                            onClick={() => openCardModal(card.id)}
                          >
                            {card.title}
                          </button>
                          <button
                            type="button"
                            className="rw-btn rw-btn--sm"
                            disabled={degraded}
                            onClick={() =>
                              void handleArchiveOrRestoreCard(
                                card,
                                false,
                                boardDetail.columns.some((c) => c.id === card.columnId)
                                  ? undefined
                                  : boardDetail.columns[0]?.id,
                              )
                            }
                            data-testid="archived-card-restore-btn"
                          >
                            Restore
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </section>
            )}
        </div>
      )}

      {/* Board dialog */}
      {boardDialogMode && (
        <div
          className="rw-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={boardDialogMode === 'create' ? 'Create board' : 'Edit board'}
          data-testid="board-dialog"
          onClick={() => setBoardDialogMode(null)}
        >
          <form
            className="rw-sheet rw-sheet--sm"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => void handleSubmitBoardDialog(e)}
          >
            <div className="rw-sheet__head">
              <h2>{boardDialogMode === 'create' ? 'New team board' : 'Edit board'}</h2>
              <button
                type="button"
                className="rw-icon-btn"
                aria-label="Close"
                onClick={() => setBoardDialogMode(null)}
              >
                <X className="rw-icon" aria-hidden />
              </button>
            </div>
            <div className="rw-sheet__body rw-cards-form-body">
              <label className="rw-field">
                <span>Name</span>
                <input
                  type="text"
                  className="rw-input"
                  value={boardNameInput}
                  onChange={(e) => setBoardNameInput(e.target.value)}
                  placeholder="e.g. Sprint Roadmap"
                  autoFocus
                  required
                  data-testid="board-name-input"
                />
              </label>
              <label className="rw-field">
                <span>Description (optional)</span>
                <textarea
                  className="rw-textarea"
                  value={boardDescInput}
                  onChange={(e) => setBoardDescInput(e.target.value)}
                  placeholder="Board purpose or workflow notes…"
                  data-testid="board-description-input"
                />
              </label>
              <div className="rw-field">
                <span>Color accent</span>
                <ColorTokenPicker
                  value={boardColorInput}
                  onChange={setBoardColorInput}
                  label="Board color"
                />
              </div>
            </div>
            <div className="rw-sheet__foot">
              <button type="button" className="rw-btn" onClick={() => setBoardDialogMode(null)}>
                Cancel
              </button>
              <button
                type="submit"
                className="rw-btn rw-btn--primary"
                disabled={boardSaving || !boardNameInput.trim()}
                data-testid="board-dialog-submit"
              >
                {boardDialogMode === 'create' ? 'Create board' : 'Save changes'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Column dialog */}
      {colDialog && (
        <div
          className="rw-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={colDialog.mode === 'create' ? 'Add column' : 'Edit column'}
          data-testid="column-dialog"
          onClick={() => setColDialog(null)}
        >
          <form
            className="rw-sheet rw-sheet--sm"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => void handleSubmitColumnDialog(e)}
          >
            <div className="rw-sheet__head">
              <h2>{colDialog.mode === 'create' ? 'Add column' : 'Edit column'}</h2>
              <button
                type="button"
                className="rw-icon-btn"
                aria-label="Close"
                onClick={() => setColDialog(null)}
              >
                <X className="rw-icon" aria-hidden />
              </button>
            </div>
            <div className="rw-sheet__body rw-cards-form-body">
              <label className="rw-field">
                <span>Column name</span>
                <input
                  type="text"
                  className="rw-input"
                  value={colNameInput}
                  onChange={(e) => setColNameInput(e.target.value)}
                  placeholder="e.g. In Review"
                  autoFocus
                  required
                  data-testid="column-name-input"
                />
              </label>
              <div className="rw-field">
                <span>Color accent</span>
                <ColorTokenPicker
                  value={colColorInput}
                  onChange={setColColorInput}
                  label="Column color"
                />
              </div>
            </div>
            <div className="rw-sheet__foot">
              <button type="button" className="rw-btn" onClick={() => setColDialog(null)}>
                Cancel
              </button>
              <button
                type="submit"
                className="rw-btn rw-btn--primary"
                disabled={colSaving || !colNameInput.trim()}
                data-testid="column-dialog-submit"
              >
                {colDialog.mode === 'create' ? 'Add column' : 'Save'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Card Detail sheet */}
      {openCardId && (
        <div
          className="rw-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={cardDetail?.title ?? 'Card details'}
          data-testid="card-detail-dialog"
          onClick={closeCardModal}
        >
          <div className="rw-sheet rw-sheet--lg" onClick={(e) => e.stopPropagation()}>
            <div className="rw-sheet__head">
              <div className="rw-cards-detail-head-title">
                <h2>{cardDetail ? cardDetail.title : 'Loading card…'}</h2>
                {cardDetail && (
                  <span className="rw-cards-badge">
                    {cardDetail.columnName} · v{cardDetail.version}
                  </span>
                )}
                {cardDetail?.archived && (
                  <span className="rw-cards-badge rw-cards-badge--archived">Archived</span>
                )}
              </div>
              <div className="rw-cards-detail-head-actions">
                {cardDetail && !cardEditing && (
                  <button
                    type="button"
                    className="rw-btn rw-btn--sm"
                    disabled={degraded}
                    onClick={() => enterCardEditMode(cardDetail)}
                    data-testid="card-detail-edit-btn"
                  >
                    <Pencil className="rw-icon-xs" aria-hidden />
                    <span>Edit</span>
                  </button>
                )}
                <button
                  type="button"
                  className="rw-icon-btn"
                  aria-label="Close card dialog"
                  onClick={closeCardModal}
                  data-testid="card-detail-close-btn"
                >
                  <X className="rw-icon" aria-hidden />
                </button>
              </div>
            </div>

            {cardLoading && !cardDetail ? (
              <div className="rw-cards-empty">
                <LoaderCircle className="rw-icon rw-spin" aria-hidden />
                <span>Loading card…</span>
              </div>
            ) : cardDetail ? (
              <div className="rw-sheet__body rw-cards-detail-body">
                {cardEditing ? (
                  <form
                    className="rw-cards-form-body"
                    onSubmit={(e) => void handleSaveCardEdits(e)}
                  >
                    {remoteChangedWhileEditing && (
                      <div
                        className="rw-cards-edit-notice"
                        role="status"
                        data-testid="card-edit-remote-changed-banner"
                      >
                        This card was updated elsewhere (now v{cardDetail.version}). Your unsaved
                        draft is preserved; saving will check for version conflicts against v
                        {editBaseVersion ?? cardDetail.version}.
                      </div>
                    )}
                    <label className="rw-field">
                      <span>Title</span>
                      <input
                        type="text"
                        className="rw-input"
                        value={cardTitleDraft}
                        onChange={(e) => setCardTitleDraft(e.target.value)}
                        required
                        data-testid="card-edit-title-input"
                      />
                    </label>
                    <label className="rw-field">
                      <span>Description (Markdown)</span>
                      <textarea
                        className="rw-textarea"
                        value={cardDescDraft}
                        onChange={(e) => setCardDescDraft(e.target.value)}
                        placeholder="Add details using Markdown…"
                        data-testid="card-edit-description-input"
                      />
                    </label>
                    <div className="rw-field">
                      <div className="rw-cards-field__head">
                        <span>Labels</span>
                        {boardDetail && !boardDetail.board.archived && (
                          <button
                            type="button"
                            className="rw-cards-link-btn"
                            disabled={degraded}
                            onClick={openLabelManager}
                            data-testid="card-edit-manage-labels-btn"
                          >
                            Manage board labels
                          </button>
                        )}
                      </div>
                      <div
                        className="rw-cards-label-picker"
                        data-testid="card-edit-labels-picker"
                      >
                        {boardLabels.length === 0 ? (
                          <p className="rw-cards-muted">No board labels defined yet.</p>
                        ) : (
                          boardLabels.map((lbl) => {
                            const checked = cardLabelIdsDraft.includes(lbl.id)
                            return (
                              <label
                                key={lbl.id}
                                className={cx(
                                  'rw-cards-label-option',
                                  checked && 'rw-cards-label-option--selected',
                                )}
                                data-testid="card-label-option"
                                data-label-id={lbl.id}
                                data-label-name={lbl.name}
                                data-label-color={lbl.color}
                              >
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() => toggleDraftLabel(lbl.id)}
                                  data-testid={`card-label-checkbox-${lbl.id}`}
                                />
                                <span
                                  className={cx(
                                    'rw-cards-label',
                                    `rw-cards-label--${lbl.color}`,
                                  )}
                                >
                                  {lbl.name}
                                </span>
                              </label>
                            )
                          })
                        )}
                      </div>
                    </div>
                    <div className="rw-field">
                      <span>Assignees</span>
                      <div className="rw-cards-assignee-picker">
                        {teamMembers.map((m) => (
                          <label key={m.id} className="rw-cards-assignee-option">
                            <input
                              type="checkbox"
                              checked={cardAssigneesDraft.includes(m.id)}
                              onChange={() => toggleDraftAssignee(m.id)}
                              data-testid={`card-assignee-checkbox-${m.id}`}
                            />
                            <span>{m.name}</span>
                          </label>
                        ))}
                        {cardDetail.assignees
                          .filter((a) => a.deleted && cardAssigneesDraft.includes(a.botId))
                          .map((a) => (
                            <label
                              key={a.botId}
                              className="rw-cards-assignee-option rw-cards-assignee-option--deleted"
                            >
                              <input
                                type="checkbox"
                                checked
                                onChange={() => toggleDraftAssignee(a.botId)}
                              />
                              <span>{a.displayName} (deleted)</span>
                            </label>
                          ))}
                      </div>
                    </div>
                    <div className="rw-field">
                      <div className="rw-cards-field__head">
                        <span>Due date &amp; scheduling ({timezone})</span>
                        {cardDueLocalDraft && (
                          <button
                            type="button"
                            className="rw-cards-link-btn"
                            onClick={() => {
                              setCardDueLocalDraft('')
                              setCardDueCompleteDraft(false)
                              setCardRecurrenceFreqDraft('')
                              setCardRecurrenceIntervalDraft('1')
                              setCardRemindersDraft([])
                            }}
                            data-testid="card-edit-due-clear-btn"
                          >
                            Clear due date
                          </button>
                        )}
                      </div>
                      <div className="rw-cards-schedule-edit-grid">
                        <input
                          type="datetime-local"
                          className="rw-input"
                          aria-label="Due date and time"
                          value={cardDueLocalDraft}
                          onChange={(e) => {
                            const nextVal = e.target.value
                            setCardDueLocalDraft(nextVal)
                            if (!nextVal.trim()) {
                              setCardDueCompleteDraft(false)
                              setCardRecurrenceFreqDraft('')
                              setCardRecurrenceIntervalDraft('1')
                              setCardRemindersDraft([])
                            }
                          }}
                          data-testid="card-edit-due-input"
                        />
                        <label className="rw-cards-assignee-option">
                          <input
                            type="checkbox"
                            checked={cardDueCompleteDraft}
                            disabled={!cardDueLocalDraft.trim() || Boolean(cardRecurrenceFreqDraft)}
                            onChange={(e) => setCardDueCompleteDraft(e.target.checked)}
                            data-testid="card-edit-due-complete-checkbox"
                          />
                          <span>Complete</span>
                        </label>
                      </div>
                    </div>

                    <div className="rw-field">
                      <span>Recurrence</span>
                      <div className="rw-cards-schedule-edit-grid">
                        <select
                          className="rw-cards-select rw-cards-select--sm"
                          aria-label="Recurrence frequency"
                          disabled={!cardDueLocalDraft.trim()}
                          value={cardRecurrenceFreqDraft}
                          onChange={(e) => {
                            const val = e.target.value as '' | BotCardRecurrenceFrequency
                            setCardRecurrenceFreqDraft(val)
                            if (val) setCardDueCompleteDraft(false)
                          }}
                          data-testid="card-edit-recurrence-frequency"
                        >
                          <option value="">Does not repeat</option>
                          {BOT_CARD_RECURRENCE_FREQUENCIES.map((freq) => (
                            <option key={freq} value={freq}>
                              {freq.charAt(0).toUpperCase() + freq.slice(1)}
                            </option>
                          ))}
                        </select>
                        {cardRecurrenceFreqDraft && (
                          <label className="rw-cards-recurrence-interval">
                            <span>Every</span>
                            <input
                              type="number"
                              min={1}
                              max={BOT_CARD_RECURRENCE_MAX_INTERVAL}
                              className="rw-input rw-cards-input--narrow"
                              aria-label="Recurrence interval"
                              value={cardRecurrenceIntervalDraft}
                              onChange={(e) => setCardRecurrenceIntervalDraft(e.target.value)}
                              data-testid="card-edit-recurrence-interval"
                            />
                          </label>
                        )}
                      </div>
                    </div>

                    <div className="rw-field" data-testid="card-edit-reminders-editor">
                      <span>
                        Reminders ({cardRemindersDraft.length}/{BOT_CARD_MAX_REMINDERS})
                      </span>
                      {cardRemindersDraft.length > 0 && (
                        <div className="rw-cards-reminder-chips">
                          {cardRemindersDraft.map((offset) => (
                            <span
                              key={offset}
                              className="rw-cards-reminder-chip"
                              data-testid="card-edit-reminder-chip"
                              data-offset-minutes={offset}
                            >
                              <Bell className="rw-icon-xs" aria-hidden />
                              <span>{formatCardReminderOffsetLabel(offset)}</span>
                              <button
                                type="button"
                                className="rw-cards-clear-btn"
                                aria-label={`Remove reminder ${formatCardReminderOffsetLabel(offset)}`}
                                onClick={() => removeReminderOffsetFromDraft(offset)}
                                data-testid={`card-edit-reminder-remove-${offset}`}
                              >
                                <X className="rw-icon-xs" aria-hidden />
                              </button>
                            </span>
                          ))}
                        </div>
                      )}
                      <div className="rw-cards-reminder-controls">
                        <select
                          className="rw-cards-select rw-cards-select--sm"
                          aria-label="Reminder preset"
                          disabled={
                            !cardDueLocalDraft.trim() ||
                            cardRemindersDraft.length >= BOT_CARD_MAX_REMINDERS
                          }
                          value={String(reminderPresetDraft)}
                          onChange={(e) => setReminderPresetDraft(Number(e.target.value))}
                          data-testid="card-edit-reminder-preset"
                        >
                          {BOT_CARD_REMINDER_PRESETS.map((p) => (
                            <option key={p.offsetMinutes} value={p.offsetMinutes}>
                              {p.label}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          className="rw-btn rw-btn--sm"
                          disabled={
                            !cardDueLocalDraft.trim() ||
                            cardRemindersDraft.length >= BOT_CARD_MAX_REMINDERS ||
                            cardRemindersDraft.includes(reminderPresetDraft)
                          }
                          onClick={() => addReminderOffsetToDraft(reminderPresetDraft)}
                          data-testid="card-edit-reminder-add-preset-btn"
                        >
                          Add reminder
                        </button>
                        <input
                          type="number"
                          min={0}
                          max={BOT_CARD_REMINDER_MAX_OFFSET_MINUTES}
                          placeholder="Custom min"
                          aria-label="Custom reminder offset in minutes"
                          className="rw-input rw-cards-input--narrow"
                          disabled={
                            !cardDueLocalDraft.trim() ||
                            cardRemindersDraft.length >= BOT_CARD_MAX_REMINDERS
                          }
                          value={reminderCustomDraft}
                          onChange={(e) => setReminderCustomDraft(e.target.value)}
                          data-testid="card-edit-reminder-custom-input"
                        />
                        <button
                          type="button"
                          className="rw-btn rw-btn--sm"
                          disabled={
                            !cardDueLocalDraft.trim() ||
                            cardRemindersDraft.length >= BOT_CARD_MAX_REMINDERS ||
                            !reminderCustomDraft.trim()
                          }
                          onClick={() => {
                            const parsed = Number.parseInt(reminderCustomDraft.trim(), 10)
                            addReminderOffsetToDraft(parsed)
                            setReminderCustomDraft('')
                          }}
                          data-testid="card-edit-reminder-add-custom-btn"
                        >
                          Add min
                        </button>
                      </div>
                    </div>

                    <div className="rw-cards-edit-actions">
                      <button
                        type="submit"
                        className="rw-btn rw-btn--primary rw-btn--sm"
                        disabled={cardSaving}
                        data-testid="card-edit-save-btn"
                      >
                        Save changes
                      </button>
                      <button
                        type="button"
                        className="rw-btn rw-btn--sm"
                        onClick={() => {
                          setCardEditing(false)
                          setEditBaseVersion(null)
                          setRemoteChangedWhileEditing(false)
                          applyCardDraft(cardDetail)
                        }}
                      >
                        Cancel
                      </button>
                    </div>
                  </form>
                ) : (
                  <div className="rw-cards-detail-overview">
                    <div className="rw-cards-detail-bar">
                      {!cardDetail.archived && boardDetail && (
                        <label className="rw-cards-move-select-label">
                          <span>Column:</span>
                          <select
                            className="rw-cards-select rw-cards-select--sm"
                            aria-label="Move card to column"
                            data-testid="card-detail-column-select"
                            disabled={degraded || boardDetail.board.archived}
                            value={cardDetail.columnId}
                            onChange={(e) =>
                              void handleMoveCard(cardDetail, e.target.value, { position: 'end' })
                            }
                          >
                            {boardDetail.columns.map((c) => (
                              <option key={c.id} value={c.id}>
                                {c.name}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}

                      {cardDetail.archived ? (
                        <div className="rw-cards-restore-controls">
                          {cardDetail.columnArchived && boardDetail && boardDetail.columns.length > 0 && (
                            <select
                              className="rw-cards-select rw-cards-select--sm"
                              aria-label="Target column for restore"
                              value={restoreTargetColId || boardDetail.columns[0].id}
                              onChange={(e) => setRestoreTargetColId(e.target.value)}
                              data-testid="card-restore-column-select"
                            >
                              {boardDetail.columns.map((c) => (
                                <option key={c.id} value={c.id}>
                                  Restore to {c.name}
                                </option>
                              ))}
                            </select>
                          )}
                          <button
                            type="button"
                            className="rw-btn rw-btn--sm"
                            disabled={degraded}
                            onClick={() =>
                              void handleArchiveOrRestoreCard(
                                cardDetail,
                                false,
                                cardDetail.columnArchived
                                  ? restoreTargetColId || boardDetail?.columns[0]?.id
                                  : undefined,
                              )
                            }
                            data-testid="card-detail-restore-btn"
                          >
                            <ArchiveRestore className="rw-icon-xs" aria-hidden />
                            <span>Restore card</span>
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="rw-btn rw-btn--sm"
                          disabled={degraded}
                          onClick={() => void handleArchiveOrRestoreCard(cardDetail, true)}
                          data-testid="card-detail-archive-btn"
                        >
                          <Archive className="rw-icon-xs" aria-hidden />
                          <span>Archive card</span>
                        </button>
                      )}
                    </div>

                    <div className="rw-cards-detail-chips">
                      {cardDetail.labels.length > 0 && (
                        <div className="rw-cards-labels">
                          <Tag className="rw-icon-xs" aria-hidden />
                          {cardDetail.labels.map((lbl) => (
                            <span
                              key={lbl.id}
                              className={cx(
                                'rw-cards-label',
                                `rw-cards-label--${lbl.color}`,
                              )}
                              data-testid="card-detail-label-pill"
                              data-label-id={lbl.id}
                              data-label-color={lbl.color}
                            >
                              {lbl.name}
                            </span>
                          ))}
                        </div>
                      )}
                      {cardDetail.assignees.length > 0 && (
                        <div className="rw-cards-assignees" data-testid="card-detail-assignees">
                          {cardDetail.assignees.map((a) => (
                            <AssigneePill key={a.botId} assignee={a} />
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="rw-cards-schedule-section" data-testid="card-detail-schedule">
                      {cardDetail.dueAt !== null ? (
                        <>
                          <div className="rw-cards-schedule-row">
                            <button
                              type="button"
                              className={cx(
                                'rw-btn rw-btn--sm',
                                !cardDetail.dueComplete && 'rw-btn--primary',
                              )}
                              disabled={degraded || cardSaving}
                              onClick={() => void handleToggleDueComplete(cardDetail)}
                              data-testid="card-due-complete-toggle"
                            >
                              <CheckCircle2 className="rw-icon-xs" aria-hidden />
                              <span>
                                {cardDetail.recurrence
                                  ? 'Complete & advance'
                                  : cardDetail.dueComplete
                                    ? 'Mark incomplete'
                                    : 'Mark complete'}
                              </span>
                            </button>
                            <DueBadge card={cardDetail} timezone={timezone} detailed />
                            {cardDetail.recurrence && (
                              <span
                                className="rw-cards-recurrence-pill"
                                data-testid="card-detail-recurrence"
                              >
                                <Repeat className="rw-icon-xs" aria-hidden />
                                <span>{formatCardRecurrenceLabel(cardDetail.recurrence)}</span>
                              </span>
                            )}
                          </div>
                          {cardDetail.reminders.length > 0 && (
                            <div className="rw-cards-reminders-row" data-testid="card-detail-reminders">
                              <Bell className="rw-icon-xs" aria-hidden />
                              <span>
                                Reminders:{' '}
                                {cardDetail.reminders.map(formatCardReminderOffsetLabel).join(', ')}
                              </span>
                              {cardDetail.nextReminderAt !== null && (
                                <span
                                  className="rw-cards-muted"
                                  data-testid="card-detail-next-reminder"
                                >
                                  (next: {formatLocalDateTimeWithZone(cardDetail.nextReminderAt, timezone)})
                                </span>
                              )}
                            </div>
                          )}
                        </>
                      ) : (
                        <span className="rw-cards-muted">No due date set</span>
                      )}
                    </div>

                    <div className="rw-cards-watchers-section" data-testid="card-detail-watchers">
                      <span className="rw-cards-watchers-label">
                        <Eye className="rw-icon-xs" aria-hidden />
                        <span>Watchers ({cardDetail.watchers.length})</span>
                      </span>
                      {cardDetail.watchers.length > 0 ? (
                        <div className="rw-cards-watchers-list">
                          {cardDetail.watchers.map((w) => (
                            <WatcherPill key={w.botId} watcher={w} />
                          ))}
                        </div>
                      ) : (
                        <span className="rw-cards-watchers-empty">No watchers</span>
                      )}
                    </div>

                    <div className="rw-cards-detail-desc" data-testid="card-detail-description">
                      {cardDetail.description.trim() ? (
                        <MarkdownContent source={cardDetail.description} />
                      ) : (
                        <p className="rw-cards-muted">No description yet.</p>
                      )}
                    </div>
                  </div>
                )}

                <div className="rw-cards-detail-tabs" role="tablist">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={cardTab === 'comments'}
                    className={cx('rw-cards-tab', cardTab === 'comments' && 'rw-cards-tab--active')}
                    onClick={() => setCardTab('comments')}
                    data-testid="card-tab-comments"
                  >
                    <MessageSquare className="rw-icon-xs" aria-hidden />
                    <span>Comments ({cardDetail.comments.length})</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={cardTab === 'history'}
                    className={cx('rw-cards-tab', cardTab === 'history' && 'rw-cards-tab--active')}
                    onClick={() => setCardTab('history')}
                    data-testid="card-tab-history"
                  >
                    <Clock className="rw-icon-xs" aria-hidden />
                    <span>Activity ({cardHistory?.totalEvents ?? 0})</span>
                  </button>
                </div>

                {cardTab === 'comments' ? (
                  <div className="rw-cards-comments" data-testid="card-comments-panel">
                    {cardDetail.comments.length === 0 ? (
                      <p className="rw-cards-muted">No comments yet.</p>
                    ) : (
                      <ul className="rw-cards-comments-list">
                        {cardDetail.comments.map((c) => {
                          const authorLabel =
                            c.author.kind === 'user'
                              ? c.author.displayName
                              : c.author.deleted
                                ? `${c.author.displayName} (deleted)`
                                : `${c.author.mention ?? c.author.displayName}`
                          const commentMentions = Array.isArray(c.mentions) ? c.mentions : []
                          const projectedMentions =
                            currentNameById.size > 0
                              ? commentMentions.map((m) =>
                                  projectTeamCardMention(
                                    { botId: m.botId, nameAtSend: m.nameAtSend },
                                    currentNameById,
                                  ),
                                )
                              : commentMentions
                          const projectedSource =
                            currentNameById.size > 0 && commentMentions.length > 0
                              ? projectTeamMessageText(c.body, commentMentions, currentNameById)
                              : (c.projectedBody ?? c.body)
                          const hasMentionsSlot = Boolean(c.mentionAll || projectedMentions.length > 0)
                          return (
                            <li key={c.id} className="rw-cards-comment" data-testid="card-comment-item">
                              <div className="rw-cards-comment__head">
                                <span
                                  className={cx(
                                    'rw-cards-comment__author',
                                    c.author.deleted && 'rw-cards-comment__author--deleted',
                                  )}
                                >
                                  {authorLabel}
                                </span>
                                <span className="rw-cards-comment__time">
                                  {formatBotMessageTime(c.createdAt)}
                                </span>
                              </div>
                              {hasMentionsSlot && (
                                <div
                                  className="rw-cards-comment__mentions"
                                  data-testid="card-comment-mentions"
                                  data-mention-all={c.mentionAll ? 'true' : 'false'}
                                >
                                  {c.mentionAll && (
                                    <span
                                      className="rw-cards-comment__broadcast-badge"
                                      data-testid="card-comment-broadcast-badge"
                                      title="Mentioned all active team bots"
                                    >
                                      <Megaphone className="rw-icon-2xs" aria-hidden />
                                      <span>@all</span>
                                    </span>
                                  )}
                                  {projectedMentions.map((m) => (
                                    <CommentMentionChip key={m.botId} mention={m} />
                                  ))}
                                </div>
                              )}
                              <div className="rw-cards-comment__body">
                                <MarkdownContent source={projectedSource} />
                              </div>
                            </li>
                          )
                        })}
                      </ul>
                    )}

                    <form
                      className="rw-cards-comment-form"
                      onSubmit={(e) => void handleAddComment(e)}
                    >
                      <textarea
                        className={cx('rw-textarea', commentError && 'rw-cards-textarea--invalid')}
                        placeholder="Write a comment (Markdown supported; use @<slug> or @all to mention teammates)…"
                        aria-label="Add comment"
                        aria-invalid={commentError ? true : undefined}
                        aria-describedby={commentError ? 'rw-cards-comment-error' : undefined}
                        disabled={degraded}
                        value={commentDraft}
                        onChange={(e) => {
                          setCommentDraft(e.target.value)
                          if (commentError) setCommentError(null)
                        }}
                        data-testid="card-comment-input"
                      />
                      {commentError && (
                        <p
                          id="rw-cards-comment-error"
                          className="rw-cards-comment-error"
                          role="alert"
                          data-testid="card-comment-error"
                        >
                          {commentError}
                        </p>
                      )}
                      <div className="rw-cards-comment-form__foot">
                        <span className="rw-cards-comment-form__hint">
                          Use <code>@&lt;slug&gt;</code> or <code>@all</code> to notify teammates; wrap literal <code>@tokens</code> in backticks.
                        </span>
                        <button
                          type="submit"
                          className="rw-btn rw-btn--primary rw-btn--sm"
                          disabled={degraded || commentSaving || !commentDraft.trim()}
                          data-testid="card-comment-submit"
                        >
                          Add comment
                        </button>
                      </div>
                    </form>
                  </div>
                ) : (
                  <div className="rw-cards-history" data-testid="card-history-panel">
                    {cardHistory?.hasMore && (
                      <button
                        type="button"
                        className="rw-btn rw-btn--sm"
                        disabled={historyLoading}
                        onClick={() => void handleLoadOlderHistory()}
                        data-testid="card-history-load-older"
                      >
                        Load older events
                      </button>
                    )}
                    {!cardHistory || cardHistory.events.length === 0 ? (
                      <p className="rw-cards-muted">No recorded activity.</p>
                    ) : (
                      <ul className="rw-cards-history-list">
                        {cardHistory.events.map((ev) => {
                          const actorLabel =
                            ev.actor.kind === 'user'
                              ? ev.actor.displayName
                              : ev.actor.deleted
                                ? `${ev.actor.displayName} (deleted)`
                                : `${ev.actor.mention ?? ev.actor.displayName}`
                          return (
                            <li
                              key={ev.seq}
                              className="rw-cards-history-item"
                              data-testid="card-history-item"
                              data-event-type={ev.type}
                            >
                              <span className="rw-cards-history-seq">#{ev.seq}</span>
                              <span
                                className={cx(
                                  'rw-cards-history-actor',
                                  ev.actor.deleted && 'rw-cards-history-actor--deleted',
                                )}
                              >
                                {actorLabel}
                              </span>
                              <span className="rw-cards-history-summary">{ev.summary}</span>
                              <span className="rw-cards-history-time">
                                {formatBotMessageTime(ev.at)}
                              </span>
                            </li>
                          )
                        })}
                      </ul>
                    )}
                  </div>
                )}
              </div>
            ) : null}
          </div>
        </div>
      )}

      {/* Board Label Manager sheet (rendered after Card Detail so it stacks cleanly above it) */}
      {labelManagerOpen && boardDetail && (
        <div
          className="rw-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Manage board labels"
          data-testid="board-labels-dialog"
          onClick={closeLabelManager}
        >
          <div
            className="rw-sheet rw-sheet--sm"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="rw-sheet__head">
              <h2>Board labels</h2>
              <button
                type="button"
                className="rw-icon-btn"
                aria-label="Close labels dialog"
                onClick={closeLabelManager}
                data-testid="board-labels-close-btn"
              >
                <X className="rw-icon" aria-hidden />
              </button>
            </div>
            <div className="rw-sheet__body">
              {labelManagerError && (
                <div
                  className="rw-banner rw-banner--danger"
                  role="alert"
                  data-testid="board-labels-error-banner"
                >
                  <span>{labelManagerError}</span>
                  <button
                    type="button"
                    className="rw-icon-btn"
                    aria-label="Dismiss label error"
                    onClick={() => setLabelManagerError(null)}
                  >
                    <X className="rw-icon-xs" aria-hidden />
                  </button>
                </div>
              )}

              {boardDetail.board.archived && (
                <p className="rw-cards-muted">
                  This board is archived. Restore it to create, edit, or delete labels.
                </p>
              )}

              {!boardDetail.board.archived && (
                <form
                  className="rw-cards-label-create-form"
                  onSubmit={(e) => void handleCreateBoardLabel(e)}
                >
                  <label className="rw-field">
                    <span>New label</span>
                    <input
                      type="text"
                      className="rw-input"
                      placeholder="e.g. Bug, Urgent, Frontend"
                      maxLength={40}
                      value={newLabelName}
                      onChange={(e) => setNewLabelName(e.target.value)}
                      disabled={degraded || labelSaving}
                      data-testid="board-label-create-name"
                    />
                  </label>
                  <div className="rw-field">
                    <span>Color</span>
                    <ColorTokenPicker
                      value={newLabelColor}
                      onChange={(next) => {
                        if (next) setNewLabelColor(next)
                      }}
                      label="New label color"
                      allowNone={false}
                    />
                  </div>
                  <div className="rw-cards-label-create-actions">
                    <button
                      type="submit"
                      className="rw-btn rw-btn--primary rw-btn--sm"
                      disabled={degraded || labelSaving || !newLabelName.trim()}
                      data-testid="board-label-create-submit"
                    >
                      <Plus className="rw-icon-xs" aria-hidden />
                      <span>Add label</span>
                    </button>
                  </div>
                </form>
              )}

              {boardLabels.length === 0 ? (
                <p className="rw-cards-muted" data-testid="board-labels-empty">
                  No labels defined on this board yet.
                </p>
              ) : (
                <ul className="rw-cards-label-manager-list">
                  {boardLabels.map((lbl) => {
                    const isEditing = editingLabelId === lbl.id
                    return (
                      <li
                        key={lbl.id}
                        className="rw-cards-label-manager-row"
                        data-testid="board-label-row"
                        data-label-id={lbl.id}
                        data-label-color={lbl.color}
                      >
                        {isEditing ? (
                          <div className="rw-cards-label-edit-box">
                            <input
                              type="text"
                              className="rw-input"
                              aria-label="Edit label name"
                              maxLength={40}
                              value={editLabelName}
                              onChange={(e) => setEditLabelName(e.target.value)}
                              data-testid="board-label-edit-name"
                            />
                            <ColorTokenPicker
                              value={editLabelColor}
                              onChange={(next) => {
                                if (next) setEditLabelColor(next)
                              }}
                              label={`Color for ${lbl.name}`}
                              allowNone={false}
                            />
                            <div className="rw-cards-label-edit-actions">
                              <button
                                type="button"
                                className="rw-btn rw-btn--primary rw-btn--sm"
                                disabled={degraded || labelSaving || !editLabelName.trim()}
                                onClick={() => void handleSaveEditBoardLabel(lbl)}
                                data-testid="board-label-edit-save"
                              >
                                Save
                              </button>
                              <button
                                type="button"
                                className="rw-btn rw-btn--sm"
                                onClick={() => setEditingLabelId(null)}
                                data-testid="board-label-edit-cancel"
                              >
                                Cancel
                              </button>
                            </div>
                          </div>
                        ) : (
                          <>
                            <span
                              className={cx(
                                'rw-cards-label',
                                `rw-cards-label--${lbl.color}`,
                              )}
                            >
                              {lbl.name}
                            </span>
                            {!boardDetail.board.archived && (
                              <div className="rw-cards-label-manager-actions">
                                <button
                                  type="button"
                                  className="rw-icon-btn rw-icon-btn--sm"
                                  aria-label={`Edit label ${lbl.name}`}
                                  disabled={degraded || labelSaving}
                                  onClick={() => startEditBoardLabel(lbl)}
                                  data-testid="board-label-edit-btn"
                                >
                                  <Pencil className="rw-icon-xs" aria-hidden />
                                </button>
                                <button
                                  type="button"
                                  className="rw-icon-btn rw-icon-btn--sm"
                                  aria-label={`Delete label ${lbl.name}`}
                                  disabled={degraded || labelSaving}
                                  onClick={() => void handleDeleteBoardLabel(lbl)}
                                  data-testid="board-label-delete-btn"
                                >
                                  <Trash2 className="rw-icon-xs" aria-hidden />
                                </button>
                              </div>
                            )}
                          </>
                        )}
                      </li>
                    )
                  })}
                </ul>
              )}
            </div>
          </div>
        </div>
      )}

      {/* CSP-safe Column Action Sheet */}
      {activeColumnMenuEntry && boardDetail && (
        <div
          className="rw-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={`Column actions for ${activeColumnMenuEntry.column.name}`}
          data-testid="column-action-sheet"
          onClick={() => closeColumnMenu({ restoreFocus: true })}
        >
          <div
            ref={actionSheetRef}
            className="rw-sheet rw-sheet--sm"
            tabIndex={-1}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="rw-sheet__head">
              <h2
                className="rw-sheet__title-ellipsis"
                title={activeColumnMenuEntry.column.name}
              >
                {activeColumnMenuEntry.column.name}
              </h2>
              <button
                type="button"
                className="rw-icon-btn"
                aria-label="Close column actions"
                onClick={() => closeColumnMenu({ restoreFocus: true })}
              >
                <X className="rw-icon" aria-hidden />
              </button>
            </div>
            <div
              className="rw-sheet__body rw-menu-list"
              role="menu"
              aria-label={`Column actions for ${activeColumnMenuEntry.column.name}`}
            >
              <button
                type="button"
                role="menuitem"
                className="rw-menu-item"
                disabled={
                  degraded ||
                  boardDetail.board.archived ||
                  activeColumnMenuEntry.colIdx === 0
                }
                data-testid="column-menu-move-left"
                onClick={() => {
                  const col = activeColumnMenuEntry.column
                  closeColumnMenu({ restoreFocus: true })
                  void handleMoveColumn(col, 'left')
                }}
              >
                <ChevronLeft className="rw-icon" aria-hidden />
                <span className="rw-menu-item__label">Move left</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="rw-menu-item"
                disabled={
                  degraded ||
                  boardDetail.board.archived ||
                  activeColumnMenuEntry.colIdx === boardDetail.columns.length - 1
                }
                data-testid="column-menu-move-right"
                onClick={() => {
                  const col = activeColumnMenuEntry.column
                  closeColumnMenu({ restoreFocus: true })
                  void handleMoveColumn(col, 'right')
                }}
              >
                <ChevronRight className="rw-icon" aria-hidden />
                <span className="rw-menu-item__label">Move right</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="rw-menu-item"
                disabled={degraded}
                data-testid="column-menu-edit"
                onClick={() => {
                  const col = activeColumnMenuEntry.column
                  closeColumnMenu({ restoreFocus: false })
                  openEditColumnDialog(col)
                }}
              >
                <Pencil className="rw-icon" aria-hidden />
                <span className="rw-menu-item__label">Edit column</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="rw-menu-item rw-menu-item--danger"
                disabled={degraded}
                data-testid="column-menu-archive"
                onClick={() => {
                  const col = activeColumnMenuEntry.column
                  closeColumnMenu({ restoreFocus: true })
                  void handleSetColumnArchived(col, true)
                }}
              >
                <Archive className="rw-icon" aria-hidden />
                <span className="rw-menu-item__label">Archive column</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* CSP-safe Card Action Sheet */}
      {activeCardMenuEntry && boardDetail && (
        <div
          className="rw-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={`Card actions for ${activeCardMenuEntry.card.title}`}
          data-testid="card-action-sheet"
          onClick={() => closeCardMenu({ restoreFocus: true })}
        >
          <div
            ref={actionSheetRef}
            className="rw-sheet rw-sheet--sm"
            tabIndex={-1}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="rw-sheet__head">
              <h2
                className="rw-sheet__title-ellipsis"
                title={activeCardMenuEntry.card.title}
              >
                {activeCardMenuEntry.card.title}
              </h2>
              <button
                type="button"
                className="rw-icon-btn"
                aria-label="Close card actions"
                onClick={() => closeCardMenu({ restoreFocus: true })}
              >
                <X className="rw-icon" aria-hidden />
              </button>
            </div>
            <div
              className="rw-sheet__body rw-menu-list"
              role="menu"
              aria-label={`Card actions for ${activeCardMenuEntry.card.title}`}
            >
              <button
                type="button"
                role="menuitem"
                className="rw-menu-item"
                disabled={
                  degraded ||
                  boardDetail.board.archived ||
                  activeCardMenuEntry.cardIdx === 0
                }
                data-testid="card-menu-move-up"
                onClick={() => {
                  const { column, visibleCards, card } = activeCardMenuEntry
                  closeCardMenu({ restoreFocus: true })
                  void handleMoveCardVertical(column, visibleCards, card, 'up')
                }}
              >
                <ArrowUp className="rw-icon" aria-hidden />
                <span className="rw-menu-item__label">Move up</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="rw-menu-item"
                disabled={
                  degraded ||
                  boardDetail.board.archived ||
                  activeCardMenuEntry.cardIdx === activeCardMenuEntry.visibleCards.length - 1
                }
                data-testid="card-menu-move-down"
                onClick={() => {
                  const { column, visibleCards, card } = activeCardMenuEntry
                  closeCardMenu({ restoreFocus: true })
                  void handleMoveCardVertical(column, visibleCards, card, 'down')
                }}
              >
                <ArrowDown className="rw-icon" aria-hidden />
                <span className="rw-menu-item__label">Move down</span>
              </button>

              <div className="rw-cards-sheet-section" data-testid="card-menu-move-to-column">
                <p className="rw-menu-section-label">Move to column</p>
                {boardDetail.columns.map((targetCol) => {
                  const isCurrent = targetCol.id === activeCardMenuEntry.column.id
                  return (
                    <button
                      key={targetCol.id}
                      type="button"
                      role="menuitem"
                      className={cx('rw-menu-item', isCurrent && 'rw-menu-item--active')}
                      disabled={degraded || boardDetail.board.archived || isCurrent}
                      data-testid={`card-menu-move-to-col-${targetCol.id}`}
                      onClick={() => {
                        const { card } = activeCardMenuEntry
                        closeCardMenu({ restoreFocus: true })
                        void handleMoveCard(card, targetCol.id, { position: 'end' })
                      }}
                    >
                      {isCurrent ? (
                        <Check className="rw-icon" aria-hidden />
                      ) : (
                        <Columns3 className="rw-icon" aria-hidden />
                      )}
                      <span className="rw-menu-item__label">{targetCol.name}</span>
                      {isCurrent && (
                        <span className="rw-menu-item__state rw-menu-item__state--active">
                          Current
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>

              <button
                type="button"
                role="menuitem"
                className="rw-menu-item"
                disabled={degraded}
                data-testid="card-menu-edit"
                onClick={() => {
                  const { card } = activeCardMenuEntry
                  closeCardMenu({ restoreFocus: false })
                  openCardModal(card.id, { startEditing: true })
                }}
              >
                <Pencil className="rw-icon" aria-hidden />
                <span className="rw-menu-item__label">Edit</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="rw-menu-item rw-menu-item--danger"
                disabled={degraded || boardDetail.board.archived}
                data-testid="card-menu-archive"
                onClick={() => {
                  const { card } = activeCardMenuEntry
                  closeCardMenu({ restoreFocus: true })
                  void handleArchiveOrRestoreCard(card, true)
                }}
              >
                <Archive className="rw-icon" aria-hidden />
                <span className="rw-menu-item__label">Archive</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
