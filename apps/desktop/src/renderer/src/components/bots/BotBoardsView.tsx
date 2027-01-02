/**
 * Desktop Trello-style Team Boards / Cards sub-view for a top-level bot (team leader).
 *
 * Features:
 * - Board selector, Create/Edit/Archive/Restore boards with fixed semantic palette tokens.
 * - Horizontal ordered columns: create, edit, reorder (accessible Move left/right), archive/restore.
 * - Ordered cards: drag-and-drop moves paired with accessible keyboard/button Move-up,
 *   Move-down, and Move-to-column controls.
 * - Card Detail dialog: GFM Markdown description, assignees (active team members + deleted-member
 *   `(deleted)` snapshot fallback), semantic-styled labels, comments, and paginated chronological
 *   Activity/History timeline.
 * - Search, assignee/label filters, Show archived toggle, live `bots:team-cards` auto-refresh,
 *   and zero inline styles (strict `style-src 'self'` CSP).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import {
  AlignLeft,
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Bell,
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
  type BotSummary,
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
import { api, errorMessage } from '@renderer/api/client'
import { useApp } from '@renderer/state/appStore'
import { useBots } from '@renderer/state/botStore'
import { openContextMenu, openDropdown, toast, useUi, type MenuItem } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { MarkdownView } from '@renderer/components/code/MarkdownView'
import { cx } from '@renderer/util/cx'
import { joinPath } from '@renderer/util/paths'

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
    <div className="og-cards-palette" role="radiogroup" aria-label={label}>
      {allowNone && (
        <button
          type="button"
          role="radio"
          aria-checked={value === null}
          className={cx(
            'og-cards-swatch og-cards-swatch--none',
            value === null && 'og-cards-swatch--active',
          )}
          onClick={() => onChange(null)}
          title="Default color"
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
            'og-cards-swatch',
            `og-cards-swatch--${c.id}`,
            value === c.id && 'og-cards-swatch--active',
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
      className={cx('og-cards-assignee-pill', assignee.deleted && 'og-cards-assignee-pill--deleted')}
      data-bot-id={assignee.botId}
      data-deleted={assignee.deleted ? 'true' : 'false'}
      title={assignee.deleted ? `${assignee.displayName} (deleted)` : `${assignee.displayName} (${assignee.mention})`}
    >
      <User className="og-cards-icon-xs" aria-hidden />
      <span>{label}</span>
    </span>
  )
}

function WatcherPill({ watcher }: { watcher: ProjectedTeamCardWatcher }) {
  const label = watcher.deleted ? `${watcher.displayName} (deleted)` : watcher.mention
  return (
    <span
      className={cx('og-cards-watcher-pill', watcher.deleted && 'og-cards-watcher-pill--deleted')}
      data-testid="card-detail-watcher-pill"
      data-bot-id={watcher.botId}
      data-deleted={watcher.deleted ? 'true' : 'false'}
      title={watcher.deleted ? `${watcher.displayName} (deleted)` : `${watcher.displayName} (${watcher.mention})`}
    >
      <Eye className="og-cards-icon-xs" aria-hidden />
      <span>{label}</span>
    </span>
  )
}

function CommentMentionChip({ mention }: { mention: ProjectedTeamCardMention }) {
  const label = mention.deleted ? `${mention.displayName} (deleted)` : mention.mention
  return (
    <span
      className={cx(
        'og-cards-comment__mention-chip',
        mention.deleted && 'og-cards-comment__mention-chip--deleted',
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
      className={cx('og-cards-due-badge', `og-cards-due-badge--${status}`)}
      data-testid={detailed ? 'card-detail-due-badge' : 'card-due-badge'}
      data-due-status={status}
      data-recurring={card.recurrence ? 'true' : 'false'}
      title={`${statusTitle}: ${formatLocalDateTimeWithZone(card.dueAt, timezone)}${recTitle}${remTitle}`}
    >
      {status === 'complete' ? (
        <CheckCircle2 className="og-cards-icon-xs" aria-hidden />
      ) : (
        <Clock className="og-cards-icon-xs" aria-hidden />
      )}
      <span>{dueText}</span>
      {card.recurrence && <Repeat className="og-cards-icon-xs" aria-hidden />}
      {!detailed && card.reminders.length > 0 && (
        <span className="og-cards-due-badge__rem">
          <Bell className="og-cards-icon-xs" aria-hidden />
          <span>{card.reminders.length}</span>
        </span>
      )}
    </span>
  )
}

export function BotBoardsView({ bot, onBack }: { bot: BotSummary; onBack: () => void }) {
  const allBots = useBots((state) => state.bots)
  const degraded = useBots((state) => Boolean(state.degraded))
  const cardsRevision = useBots((state) => state.teamCardsRevisionByTeam[bot.id] ?? 0)
  const pendingBoardTarget = useBots((state) => state.pendingBoardTarget)
  const { consumePendingBoardTarget } = useBots.getState()
  const userTimezone = useApp((state) => state.settings.userContext.timezone)
  const timezone = safeRoutineTimezone(userTimezone)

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
  const [showArchived, setShowArchived] = useState(false)

  // Filters
  const [searchQuery, setSearchQuery] = useState('')
  const [assigneeFilter, setAssigneeFilter] = useState<string>('')
  const [labelFilter, setLabelFilter] = useState<string>('')

  // Board dialog state
  const [boardDialogMode, setBoardDialogMode] = useState<'create' | 'edit' | null>(null)
  const [boardNameInput, setBoardNameInput] = useState('')
  const [boardDescInput, setBoardDescInput] = useState('')
  const [boardColorInput, setBoardColorInput] = useState<BotCardColorToken | null>(null)
  const [boardSaving, setBoardSaving] = useState(false)

  // Column dialog state
  const [colDialog, setColDialog] = useState<
    | { mode: 'create' }
    | { mode: 'edit'; column: BotTeamBoardColumnView }
    | null
  >(null)
  const [colNameInput, setColNameInput] = useState('')
  const [colColorInput, setColColorInput] = useState<BotCardColorToken | null>(null)
  const [colSaving, setColSaving] = useState(false)

  // Label manager dialog state
  const [labelManagerOpen, setLabelManagerOpen] = useState(false)
  const [newLabelName, setNewLabelName] = useState('')
  const [newLabelColor, setNewLabelColor] = useState<BotCardColorToken>('slate')
  const [labelSaving, setLabelSaving] = useState(false)
  const [editingLabelId, setEditingLabelId] = useState<string | null>(null)
  const [editLabelName, setEditLabelName] = useState('')
  const [editLabelColor, setEditLabelColor] = useState<BotCardColorToken>('slate')

  // Quick-add card per column
  const [addingCardColId, setAddingCardColId] = useState<string | null>(null)
  const [newCardTitle, setNewCardTitle] = useState('')
  const [creatingCard, setCreatingCard] = useState(false)

  // Drag-and-drop state
  const [draggingCardId, setDraggingCardId] = useState<string | null>(null)
  const draggingCardIdRef = useRef<string | null>(null)
  const [dropColumnId, setDropColumnId] = useState<string | null>(null)
  const [dropBeforeCardId, setDropBeforeCardId] = useState<string | null>(null)

  // Card detail modal state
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
  const [restoreTargetColId, setRestoreTargetColId] = useState<string>('')

  // Comments & History inside Card Detail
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
        const res = await api.bots.listTeamBoards(bot.id, { includeArchived: showArchived })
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
          const detail = await api.bots.getTeamBoard(bot.id, nextBoardId, {
            includeArchived: showArchived,
          })
          setBoardDetail(detail)
          return detail
        }
        setBoardDetail(null)
        return null
      } catch (err) {
        setError(errorMessage(err))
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
        const detail = await api.bots.getTeamCard(bot.id, cardId)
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
        const hist = await api.bots.getTeamCardHistory(bot.id, cardId, { limit: 50 })
        if (!opts?.isLiveRefresh && openCardIdRef.current !== cardId) return
        setCardHistory(hist)
      } catch (err) {
        if (!opts?.isLiveRefresh && openCardIdRef.current !== cardId) return
        toast('error', errorMessage(err))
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

  // Reset local selection when switching team leader bot
  useEffect(() => {
    lastHandledCardsRevisionRef.current = useBots.getState().teamCardsRevisionByTeam[bot.id] ?? 0
    openCardIdRef.current = null
    setSelectedBoardId(null)
    setBoardDetail(null)
    setLabelManagerOpen(false)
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

  // Escape layering: bail when a MenuHost menu is open; otherwise close top-most local UI in order
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (useUi.getState().menu) return
      if (labelManagerOpen) {
        e.stopPropagation()
        setLabelManagerOpen(false)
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
  }, [labelManagerOpen, openCardId, colDialog, boardDialogMode, addingCardColId, closeCardModal])

  const boardLabels = useMemo(() => boardDetail?.labels ?? [], [boardDetail])

  const cardMatchesFilters = useCallback(
    (card: BotTeamCardSummary): boolean => {
      const q = searchQuery.trim().toLowerCase()
      if (q) {
        const hitTitle = card.title.toLowerCase().includes(q)
        const hitLabel = card.labels.some((l) => l.name.toLowerCase().includes(q))
        const hitAssignee = card.assignees.some(
          (a) =>
            a.displayName.toLowerCase().includes(q) ||
            a.mention.toLowerCase().includes(q),
        )
        if (!hitTitle && !hitLabel && !hitAssignee) return false
      }
      if (assigneeFilter) {
        if (!card.assignees.some((a) => a.botId === assigneeFilter)) return false
      }
      if (labelFilter) {
        if (!card.labels.some((l) => l.id === labelFilter)) return false
      }
      return true
    },
    [searchQuery, assigneeFilter, labelFilter],
  )

  const handleSelectBoard = async (boardId: string) => {
    setSelectedBoardId(boardId)
    setLoading(true)
    try {
      const detail = await api.bots.getTeamBoard(bot.id, boardId, {
        includeArchived: showArchived,
      })
      setBoardDetail(detail)
    } catch (err) {
      toast('error', errorMessage(err))
    } finally {
      setLoading(false)
    }
  }

  const openCreateBoardDialog = () => {
    setBoardNameInput('')
    setBoardDescInput('')
    setBoardColorInput(null)
    setBoardDialogMode('create')
  }

  const openEditBoardDialog = () => {
    if (!boardDetail) return
    setBoardNameInput(boardDetail.board.name)
    setBoardDescInput(boardDetail.board.description)
    setBoardColorInput(boardDetail.board.color)
    setBoardDialogMode('edit')
  }

  const handleSubmitBoardDialog = async (e: React.FormEvent) => {
    e.preventDefault()
    if (boardSaving) return
    const trimmed = boardNameInput.trim()
    if (!trimmed) {
      toast('error', 'Enter a board name.')
      return
    }
    setBoardSaving(true)
    try {
      if (boardDialogMode === 'create') {
        const created = await api.bots.createTeamBoard(bot.id, {
          name: trimmed,
          description: boardDescInput,
          color: boardColorInput,
        })
        setBoardDialogMode(null)
        setBoardDetail(created)
        setSelectedBoardId(created.board.id)
        await loadBoardsAndSelected({ preferredBoardId: created.board.id, silent: true })
      } else if (boardDialogMode === 'edit' && boardDetail) {
        await api.bots.updateTeamBoard(bot.id, boardDetail.board.id, {
          name: trimmed,
          description: boardDescInput,
          color: boardColorInput,
          expectedVersion: boardDetail.board.version,
        })
        setBoardDialogMode(null)
        await loadBoardsAndSelected({ preferredBoardId: boardDetail.board.id, silent: true })
      }
    } catch (err) {
      toast('error', errorMessage(err))
    } finally {
      setBoardSaving(false)
    }
  }

  const handleToggleBoardArchived = async () => {
    if (!boardDetail) return
    try {
      await api.bots.setTeamBoardArchived(bot.id, boardDetail.board.id, {
        archived: !boardDetail.board.archived,
        expectedVersion: boardDetail.board.version,
      })
      await loadBoardsAndSelected({
        preferredBoardId: boardDetail.board.archived ? boardDetail.board.id : null,
        silent: true,
      })
    } catch (err) {
      toast('error', errorMessage(err))
    }
  }

  const openCreateColumnDialog = () => {
    setColNameInput('')
    setColColorInput(null)
    setColDialog({ mode: 'create' })
  }

  const openEditColumnDialog = (column: BotTeamBoardColumnView) => {
    setColNameInput(column.name)
    setColColorInput(column.color)
    setColDialog({ mode: 'edit', column })
  }

  const handleSubmitColumnDialog = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!boardDetail || !colDialog || colSaving) return
    const trimmed = colNameInput.trim()
    if (!trimmed) {
      toast('error', 'Enter a column name.')
      return
    }
    setColSaving(true)
    try {
      if (colDialog.mode === 'create') {
        await api.bots.createTeamColumn(bot.id, boardDetail.board.id, {
          name: trimmed,
          color: colColorInput,
          expectedVersion: boardDetail.board.version,
        })
      } else {
        await api.bots.updateTeamColumn(bot.id, colDialog.column.id, {
          name: trimmed,
          color: colColorInput,
          expectedVersion: colDialog.column.version,
        })
      }
      setColDialog(null)
      await loadBoardsAndSelected({ preferredBoardId: boardDetail.board.id, silent: true })
    } catch (err) {
      toast('error', errorMessage(err))
    } finally {
      setColSaving(false)
    }
  }

  const handleMoveColumn = async (column: BotTeamBoardColumnView, direction: 'left' | 'right') => {
    if (!boardDetail) return
    const cols = boardDetail.columns
    const idx = cols.findIndex((c) => c.id === column.id)
    if (idx < 0) return
    const targetIdx = direction === 'left' ? idx - 1 : idx + 1
    if (targetIdx < 0 || targetIdx >= cols.length) return
    const sibling = cols[targetIdx]
    try {
      const updated = await api.bots.moveTeamColumn(bot.id, column.id, {
        ...(direction === 'left' ? { beforeId: sibling.id } : { afterId: sibling.id }),
        expectedVersion: boardDetail.board.version,
        expectedColumnVersion: column.version,
        includeArchived: showArchived,
      })
      setBoardDetail(updated)
    } catch (err) {
      toast('error', errorMessage(err))
      await loadBoardsAndSelected({ preferredBoardId: boardDetail.board.id, silent: true })
    }
  }

  const handleSetColumnArchived = async (column: BotTeamBoardColumnView, archived: boolean) => {
    if (!boardDetail) return
    try {
      await api.bots.setTeamColumnArchived(bot.id, column.id, {
        archived,
        expectedVersion: column.version,
      })
      await loadBoardsAndSelected({ preferredBoardId: boardDetail.board.id, silent: true })
    } catch (err) {
      toast('error', errorMessage(err))
    }
  }

  const handleCreateCard = async (column: BotTeamBoardColumnView) => {
    if (!boardDetail || creatingCard) return
    const trimmed = newCardTitle.trim()
    if (!trimmed) return
    setCreatingCard(true)
    try {
      await api.bots.createTeamCard(bot.id, {
        boardId: boardDetail.board.id,
        columnId: column.id,
        title: trimmed,
        expectedVersion: column.version,
      })
      setNewCardTitle('')
      setAddingCardColId(null)
      await loadBoardsAndSelected({ preferredBoardId: boardDetail.board.id, silent: true })
    } catch (err) {
      toast('error', errorMessage(err))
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
    try {
      const moved = await api.bots.moveTeamCard(bot.id, card.id, {
        columnId: targetColumnId,
        ...anchor,
        expectedVersion: card.version,
        ...(targetCol ? { expectedColumnVersion: targetCol.version } : {}),
      })
      if (openCardId === card.id) {
        setCardDetail(moved)
        const hist = await api.bots.getTeamCardHistory(bot.id, card.id, { limit: 50 })
        setCardHistory(hist)
      }
      await loadBoardsAndSelected({ preferredBoardId: boardDetail.board.id, silent: true })
    } catch (err) {
      toast('error', errorMessage(err))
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
    if (!cardId || !boardDetail) return
    if (beforeCardId === cardId) return
    let sourceCard: BotTeamCardSummary | undefined
    for (const col of boardDetail.columns) {
      const found = col.cards.find((c) => c.id === cardId)
      if (found) {
        sourceCard = found
        break
      }
    }
    if (!sourceCard) return
    if (beforeCardId) {
      await handleMoveCard(sourceCard, targetCol.id, { beforeId: beforeCardId })
    } else {
      await handleMoveCard(sourceCard, targetCol.id, { position: 'end' })
    }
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

  const buildColumnMenuItems = (col: BotTeamBoardColumnView, colIdx: number): MenuItem[] => {
    const boardArchived = Boolean(boardDetail?.board.archived)
    const totalCols = boardDetail?.columns.length ?? 0
    return [
      {
        label: 'Move left',
        icon: <ChevronLeft className="og-cards-icon-xs" aria-hidden />,
        testId: 'column-menu-move-left',
        disabled: degraded || boardArchived || colIdx === 0,
        onSelect: () => void handleMoveColumn(col, 'left'),
      },
      {
        label: 'Move right',
        icon: <ChevronRight className="og-cards-icon-xs" aria-hidden />,
        testId: 'column-menu-move-right',
        disabled: degraded || boardArchived || colIdx === totalCols - 1,
        onSelect: () => void handleMoveColumn(col, 'right'),
      },
      { type: 'separator' },
      {
        label: 'Edit column',
        icon: <Pencil className="og-cards-icon-xs" aria-hidden />,
        testId: 'column-menu-edit',
        disabled: degraded,
        onSelect: () => openEditColumnDialog(col),
      },
      {
        label: 'Archive column',
        icon: <Archive className="og-cards-icon-xs" aria-hidden />,
        testId: 'column-menu-archive',
        danger: true,
        disabled: degraded,
        onSelect: () => void handleSetColumnArchived(col, true),
      },
    ]
  }

  const buildCardMenuItems = (
    col: BotTeamBoardColumnView,
    visibleCards: readonly BotTeamCardSummary[],
    card: BotTeamCardSummary,
    cardIdx: number,
  ): MenuItem[] => {
    const boardArchived = Boolean(boardDetail?.board.archived)
    const allColumns = boardDetail?.columns ?? []
    return [
      {
        label: 'Move up',
        icon: <ArrowUp className="og-cards-icon-xs" aria-hidden />,
        testId: 'card-menu-move-up',
        disabled: degraded || boardArchived || cardIdx === 0,
        onSelect: () => void handleMoveCardVertical(col, visibleCards, card, 'up'),
      },
      {
        label: 'Move down',
        icon: <ArrowDown className="og-cards-icon-xs" aria-hidden />,
        testId: 'card-menu-move-down',
        disabled: degraded || boardArchived || cardIdx === visibleCards.length - 1,
        onSelect: () => void handleMoveCardVertical(col, visibleCards, card, 'down'),
      },
      {
        label: 'Move to column',
        icon: <Columns3 className="og-cards-icon-xs" aria-hidden />,
        testId: 'card-menu-move-to-column',
        disabled: degraded || boardArchived,
        submenu: allColumns.map((targetCol) => ({
          label: targetCol.name,
          testId: `card-menu-move-to-col-${targetCol.id}`,
          checked: targetCol.id === col.id,
          disabled: degraded || boardArchived || targetCol.id === col.id,
          onSelect: () => void handleMoveCard(card, targetCol.id, { position: 'end' }),
        })),
      },
      { type: 'separator' },
      {
        label: 'Edit',
        icon: <Pencil className="og-cards-icon-xs" aria-hidden />,
        testId: 'card-menu-edit',
        disabled: degraded,
        onSelect: () => openCardModal(card.id, { startEditing: true }),
      },
      {
        label: 'Archive',
        icon: <Archive className="og-cards-icon-xs" aria-hidden />,
        testId: 'card-menu-archive',
        danger: true,
        disabled: degraded || boardArchived,
        onSelect: () => void handleArchiveOrRestoreCard(card, true),
      },
    ]
  }

  const openLabelManager = () => {
    if (!boardDetail) return
    setNewLabelName('')
    setNewLabelColor(pickDefaultBoardLabelColor(boardDetail.labels.map((l) => l.color)))
    setEditingLabelId(null)
    setLabelManagerOpen(true)
  }

  const handleCreateBoardLabel = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!boardDetail || labelSaving) return
    const trimmed = newLabelName.trim()
    if (!trimmed) {
      toast('error', 'Enter a label name.')
      return
    }
    setLabelSaving(true)
    try {
      await api.bots.createTeamLabel(bot.id, boardDetail.board.id, {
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
      toast('error', errorMessage(err))
    } finally {
      setLabelSaving(false)
    }
  }

  const startEditBoardLabel = (lbl: BotTeamBoardLabelView) => {
    setEditingLabelId(lbl.id)
    setEditLabelName(lbl.name)
    setEditLabelColor(lbl.color)
  }

  const handleSaveEditBoardLabel = async (lbl: BotTeamBoardLabelView) => {
    if (!boardDetail || labelSaving) return
    const trimmed = editLabelName.trim()
    if (!trimmed) {
      toast('error', 'Enter a label name.')
      return
    }
    setLabelSaving(true)
    try {
      await api.bots.updateTeamLabel(bot.id, lbl.id, {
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
      toast('error', errorMessage(err))
    } finally {
      setLabelSaving(false)
    }
  }

  const handleDeleteBoardLabel = async (lbl: BotTeamBoardLabelView) => {
    if (!boardDetail || labelSaving) return
    setLabelSaving(true)
    try {
      await api.bots.deleteTeamLabel(bot.id, lbl.id, {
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
      toast('error', errorMessage(err))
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
      toast(
        'error',
        `Reminder offset must be an integer between 0 and ${BOT_CARD_REMINDER_MAX_OFFSET_MINUTES} minutes.`,
      )
      return
    }
    setCardRemindersDraft((prev) => {
      if (prev.includes(offsetMinutes)) return prev
      if (prev.length >= BOT_CARD_MAX_REMINDERS) {
        toast('error', `A card may have at most ${BOT_CARD_MAX_REMINDERS} reminders.`)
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
    try {
      const nextComplete = detail.recurrence ? true : !detail.dueComplete
      const updated = await api.bots.updateTeamCard(bot.id, detail.id, {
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
      const hist = await api.bots.getTeamCardHistory(bot.id, updated.id, { limit: 50 })
      setCardHistory(hist)
      await loadBoardsAndSelected({ preferredBoardId: updated.boardId, silent: true })
    } catch (err) {
      toast('error', errorMessage(err))
    } finally {
      setCardSaving(false)
    }
  }

  const handleSaveCardEdits = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!cardDetail || cardSaving) return
    const trimmedTitle = cardTitleDraft.trim()
    if (!trimmedTitle) {
      toast('error', 'Card title cannot be empty.')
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
        toast('error', `Recurrence interval must be an integer between 1 and ${BOT_CARD_RECURRENCE_MAX_INTERVAL}.`)
        return
      }
      recurrencePatch = { frequency: cardRecurrenceFreqDraft, interval: parsedInterval }
    }

    setCardSaving(true)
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
      const updated = await api.bots.updateTeamCard(bot.id, cardDetail.id, {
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
      const hist = await api.bots.getTeamCardHistory(bot.id, updated.id, { limit: 50 })
      setCardHistory(hist)
      await loadBoardsAndSelected({ preferredBoardId: updated.boardId, silent: true })
    } catch (err) {
      toast('error', errorMessage(err))
    } finally {
      setCardSaving(false)
    }
  }

  const handleArchiveOrRestoreCard = async (
    card: BotTeamCardDetail | BotTeamCardSummary,
    archived: boolean,
    columnIdOverride?: string,
  ) => {
    try {
      const updated = await api.bots.setTeamCardArchived(bot.id, card.id, {
        archived,
        ...(columnIdOverride ? { columnId: columnIdOverride } : {}),
        expectedVersion: card.version,
      })
      if (openCardId === card.id) {
        setCardDetail(updated)
        const hist = await api.bots.getTeamCardHistory(bot.id, updated.id, { limit: 50 })
        setCardHistory(hist)
      }
      await loadBoardsAndSelected({ preferredBoardId: updated.boardId, silent: true })
    } catch (err) {
      toast('error', errorMessage(err))
    }
  }

  const handleAddComment = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!cardDetail || commentSaving) return
    const body = commentDraft.trim()
    if (!body) return
    setCommentSaving(true)
    setCommentError(null)
    try {
      const res = await api.bots.addTeamCardComment(bot.id, cardDetail.id, {
        body,
      })
      setCardDetail(res.card)
      setCommentDraft('')
      setCommentError(null)
      const hist = await api.bots.getTeamCardHistory(bot.id, res.card.id, { limit: 50 })
      setCardHistory(hist)
      await loadBoardsAndSelected({ preferredBoardId: res.card.boardId, silent: true })
    } catch (err) {
      setCommentError(errorMessage(err))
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
      const older = await api.bots.getTeamCardHistory(bot.id, cardDetail.id, {
        beforeSeq: cardHistory.nextBeforeSeq,
        limit: 50,
      })
      setCardHistory({
        ...older,
        events: [...older.events, ...cardHistory.events],
      })
    } catch (err) {
      toast('error', errorMessage(err))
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
    <div className="og-cards-view" data-testid="bot-boards-view">
      {/* Compact two-row header (+ optional subtitle row when description or archived is present) */}
      <header className="og-cards-header">
        <div className="og-cards-toolbar">
          <div className="og-cards-toolbar__left">
            <IconButton
              icon={ArrowLeft}
              label="Back to chat"
              tip="Back to chat"
              size="sm"
              onClick={onBack}
              data-testid="boards-back-btn"
            />
            <Kanban className="og-cards-icon-sm og-cards-toolbar__icon" aria-hidden />
            {boardDetail ? (
              <div
                className={cx(
                  'og-cards-board-selector-wrap',
                  boardDetail.board.color && `og-cards-accent--${boardDetail.board.color}`,
                )}
                data-testid="boards-active-banner"
                data-board-color={boardDetail.board.color ?? ''}
              >
                {boardDetail.board.color && (
                  <span className="og-cards-board-dot" data-testid="boards-color-dot" aria-hidden />
                )}
                {boards.length > 0 ? (
                  <select
                    className="og-cards-select og-cards-select--board"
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
                  <span className="og-cards-toolbar__heading">{boardDetail.board.name}</span>
                )}
                <span className="og-cards-sr-only">{boardDetail.board.name}</span>
              </div>
            ) : (
              <>
                <span className="og-cards-toolbar__heading">Boards</span>
                {boards.length > 0 && (
                  <select
                    className="og-cards-select og-cards-select--board"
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

          <div className="og-cards-toolbar__right">
            <Button
              size="sm"
              variant="primary"
              disabled={degraded}
              onClick={openCreateBoardDialog}
              data-testid="boards-create-btn"
            >
              <Plus className="og-cards-icon-xs" aria-hidden />
              <span>New board</span>
            </Button>
            {boardDetail && (
              <>
                <Button
                  size="sm"
                  variant="default"
                  onClick={openLabelManager}
                  data-testid="boards-labels-btn"
                >
                  <Tag className="og-cards-icon-xs" aria-hidden />
                  <span>Labels ({boardLabels.length})</span>
                </Button>
                <IconButton
                  icon={Pencil}
                  label="Edit board"
                  tip="Edit board"
                  size="sm"
                  disabled={degraded}
                  onClick={openEditBoardDialog}
                  data-testid="boards-edit-btn"
                />
                <IconButton
                  icon={boardDetail.board.archived ? ArchiveRestore : Archive}
                  label={boardDetail.board.archived ? 'Restore board' : 'Archive board'}
                  tip={boardDetail.board.archived ? 'Restore board' : 'Archive board'}
                  size="sm"
                  disabled={degraded}
                  onClick={() => void handleToggleBoardArchived()}
                  data-testid="boards-archive-toggle-btn"
                />
              </>
            )}
            <IconButton
              icon={RefreshCw}
              label="Refresh boards"
              tip="Refresh boards"
              size="sm"
              onClick={() => void loadBoardsAndSelected()}
              data-testid="boards-refresh-btn"
            />
          </div>
        </div>

        <div className="og-cards-filters">
          <div className="og-cards-search-wrap">
            <Search className="og-cards-icon-xs" aria-hidden />
            <input
              type="search"
              className="og-cards-search"
              placeholder="Filter cards by title, label, or assignee…"
              aria-label="Filter cards"
              data-testid="boards-search-input"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            {searchQuery && (
              <button
                type="button"
                className="og-cards-clear-btn"
                aria-label="Clear filter"
                onClick={() => setSearchQuery('')}
              >
                <X className="og-cards-icon-xs" aria-hidden />
              </button>
            )}
          </div>

          <select
            className="og-cards-select og-cards-select--sm"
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
            className="og-cards-select og-cards-select--sm"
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

          <label className="og-cards-archived-toggle">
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
            <div className="og-cards-board-subtitle" data-testid="boards-subtitle-row">
              <div className="og-cards-board-subtitle__meta">
                {boardDetail.board.archived && (
                  <span className="og-cards-badge og-cards-badge--archived">Archived</span>
                )}
                {boardDetail.board.description.trim().length > 0 && (
                  <span className="og-cards-board-subtitle__desc">
                    {boardDetail.board.description}
                  </span>
                )}
              </div>
              {boardDetail.board.archived && (
                <Button
                  size="sm"
                  variant="default"
                  disabled={degraded}
                  onClick={() => void handleToggleBoardArchived()}
                  data-testid="boards-subtitle-restore-btn"
                >
                  Restore board
                </Button>
              )}
            </div>
          )}
      </header>

      {/* Body */}
      {loading && !boardDetail ? (
        <div className="og-cards-empty">
          <LoaderCircle className="og-cards-spin" aria-hidden />
          <span>Loading team boards…</span>
        </div>
      ) : error && !boardDetail ? (
        <div className="og-cards-empty" role="alert">
          <span>{error}</span>
        </div>
      ) : !boardDetail ? (
        <div className="og-cards-empty og-cards-empty--stack" data-testid="boards-empty-state">
          <Kanban className="og-cards-empty__icon" aria-hidden />
          <h3 className="og-cards-empty__title">No team boards yet</h3>
          <p className="og-cards-empty__desc">
            Create a board with default To do, Doing, and Done columns so your team bots and you can
            track work together.
          </p>
          <Button
            variant="primary"
            disabled={degraded}
            onClick={openCreateBoardDialog}
            data-testid="boards-empty-create-btn"
          >
            Create board
          </Button>
        </div>
      ) : (
        <div className="og-cards-canvas" data-testid="boards-canvas">
          <div className="og-cards-columns">
            {boardDetail.columns.map((col, colIdx) => {
              const visibleCards = col.cards.filter(cardMatchesFilters)
              const isFilteredCount = col.cards.length > 0 && visibleCards.length !== col.cards.length
              const isFilteredEmpty = col.cards.length > 0 && visibleCards.length === 0
              return (
                <section
                  key={col.id}
                  className={cx(
                    'og-cards-column',
                    col.color && 'og-cards-column--tinted',
                    col.color && `og-cards-accent--${col.color}`,
                    dropColumnId === col.id && 'og-cards-column--drop-target',
                  )}
                  aria-label={`Column ${col.name}`}
                  data-testid="boards-column"
                  data-column-id={col.id}
                  data-column-color={col.color ?? ''}
                  onDragOver={(e) => handleColumnDragOver(e, col.id)}
                  onDragLeave={(e) => handleColumnDragLeave(e, col.id)}
                  onDrop={(e) => void handleColumnDrop(e, col)}
                >
                  <header className="og-cards-column__head">
                    <div className="og-cards-column__title-row">
                      {col.color && (
                        <span
                          className="og-cards-column__dot"
                          data-testid="column-color-dot"
                          aria-hidden
                        />
                      )}
                      <h3 className="og-cards-column__title" title={col.name}>
                        {col.name}
                      </h3>
                      <span className="og-cards-column__count" data-testid="column-card-count">
                        {isFilteredCount
                          ? `${visibleCards.length} / ${col.cards.length}`
                          : visibleCards.length}
                      </span>
                    </div>
                    <div className="og-cards-column__actions">
                      <button
                        type="button"
                        className="og-cards-column__menu-btn"
                        aria-label={`Column actions for ${col.name}`}
                        aria-haspopup="menu"
                        title={`Column actions for ${col.name}`}
                        onClick={(e) =>
                          openDropdown(e.currentTarget, buildColumnMenuItems(col, colIdx))
                        }
                        data-testid="column-menu-btn"
                      >
                        <MoreHorizontal className="og-cards-icon-sm" aria-hidden />
                      </button>
                    </div>
                  </header>

                  <div className="og-cards-column__list">
                    {isFilteredEmpty ? (
                      <p
                        className="og-cards-column__filtered-empty"
                        data-testid="column-filtered-empty"
                      >
                        No matching cards
                      </p>
                    ) : (
                      visibleCards.map((card, cardIdx) => {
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
                              'og-cards-card',
                              draggingCardId === card.id && 'og-cards-card--dragging',
                              dropBeforeCardId === card.id &&
                                draggingCardId !== card.id &&
                                'og-cards-card--drop-before',
                            )}
                            draggable={!degraded && !boardDetail.board.archived}
                            onDragStart={(e) => handleCardDragStart(e, card.id)}
                            onDragEnd={handleCardDragEnd}
                            onDragOver={(e) => handleCardDragOver(e, col.id, card.id)}
                            onDragLeave={(e) => handleCardDragLeave(e, card.id)}
                            onDrop={(e) => void handleColumnDrop(e, col, card.id)}
                            onContextMenu={(e) =>
                              openContextMenu(e, buildCardMenuItems(col, visibleCards, card, cardIdx))
                            }
                            data-testid="boards-card"
                            data-card-id={card.id}
                          >
                            <div className="og-cards-card__main">
                              <button
                                type="button"
                                className="og-cards-card__body"
                                onClick={() => openCardModal(card.id)}
                                data-testid="boards-card-open-btn"
                              >
                                {card.labels.length > 0 && (
                                  <div className="og-cards-labels" data-testid="card-zone-labels">
                                    {card.labels.map((lbl) => (
                                      <span
                                        key={lbl.id}
                                        className={cx(
                                          'og-cards-label',
                                          `og-cards-label--${lbl.color}`,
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

                                <div className="og-cards-card__title-row">
                                  <div className="og-cards-card__title">{card.title}</div>
                                </div>

                                {hasMetadata && (
                                  <div className="og-cards-card__meta" data-testid="card-zone-meta">
                                    {hasLeftMeta && (
                                      <div className="og-cards-card__meta-left">
                                        <DueBadge card={card} timezone={timezone} />
                                        {card.hasDescription && (
                                          <span className="og-cards-meta-item" title="Has description">
                                            <AlignLeft className="og-cards-icon-xs" aria-hidden />
                                          </span>
                                        )}
                                        {card.commentCount > 0 && (
                                          <span
                                            className="og-cards-meta-item"
                                            title={`${card.commentCount} comments`}
                                          >
                                            <MessageSquare className="og-cards-icon-xs" aria-hidden />
                                            <span>{card.commentCount}</span>
                                          </span>
                                        )}
                                        {card.watchers.length > 0 && (
                                          <span
                                            className="og-cards-meta-item og-cards-watcher-count"
                                            title={`${card.watchers.length} ${card.watchers.length === 1 ? 'watcher' : 'watchers'}: ${card.watchers.map((w) => (w.deleted ? `${w.displayName} (deleted)` : w.mention)).join(', ')}`}
                                            data-testid="card-watcher-count"
                                          >
                                            <Eye className="og-cards-icon-xs" aria-hidden />
                                            <span>{card.watchers.length}</span>
                                          </span>
                                        )}
                                      </div>
                                    )}
                                    {card.assignees.length > 0 && (
                                      <div className="og-cards-card__meta-right">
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
                                className="og-cards-card__menu-btn"
                                aria-label={`Card actions for ${card.title}`}
                                aria-haspopup="menu"
                                title={`Card actions for ${card.title}`}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  openDropdown(
                                    e.currentTarget,
                                    buildCardMenuItems(col, visibleCards, card, cardIdx),
                                  )
                                }}
                                data-testid="card-menu-btn"
                              >
                                <MoreHorizontal className="og-cards-icon-sm" aria-hidden />
                              </button>
                            </div>
                          </article>
                        )
                      })
                    )}
                  </div>

                  {/* Quick-add card footer */}
                  {!boardDetail.board.archived && (
                    <div className="og-cards-column__foot">
                      {addingCardColId === col.id ? (
                        <form
                          className="og-cards-add-card-form"
                          onSubmit={(e) => {
                            e.preventDefault()
                            void handleCreateCard(col)
                          }}
                        >
                          <input
                            type="text"
                            className="og-cards-input"
                            placeholder="Card title…"
                            aria-label="New card title"
                            autoFocus
                            value={newCardTitle}
                            onChange={(e) => setNewCardTitle(e.target.value)}
                            data-testid="column-new-card-input"
                          />
                          <div className="og-cards-add-card-actions">
                            <Button
                              size="sm"
                              variant="primary"
                              type="submit"
                              disabled={creatingCard || !newCardTitle.trim()}
                              data-testid="column-new-card-submit"
                            >
                              Add
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              type="button"
                              onClick={() => {
                                setAddingCardColId(null)
                                setNewCardTitle('')
                              }}
                            >
                              Cancel
                            </Button>
                          </div>
                        </form>
                      ) : (
                        <button
                          type="button"
                          className="og-cards-add-card-trigger"
                          disabled={degraded}
                          onClick={() => {
                            setAddingCardColId(col.id)
                            setNewCardTitle('')
                          }}
                          data-testid="column-add-card-btn"
                        >
                          <Plus className="og-cards-icon-xs" aria-hidden />
                          <span>Add card</span>
                        </button>
                      )}
                    </div>
                  )}
                </section>
              )
            })}

            {/* Add column button */}
            {!boardDetail.board.archived && (
              <div className="og-cards-add-column">
                <Button
                  size="sm"
                  variant="default"
                  disabled={degraded}
                  onClick={openCreateColumnDialog}
                  data-testid="boards-add-column-btn"
                >
                  <Plus className="og-cards-icon-xs" aria-hidden />
                  <span>Add column</span>
                </Button>
              </div>
            )}
          </div>

          {/* Archived drawer when Show archived is active */}
          {showArchived &&
            (boardDetail.archivedColumns.length > 0 || boardDetail.archivedCards.length > 0) && (
              <section className="og-cards-archived-panel" data-testid="boards-archived-section">
                {boardDetail.archivedColumns.length > 0 && (
                  <div className="og-cards-archived-group">
                    <h4>Archived columns ({boardDetail.archivedColumns.length})</h4>
                    <ul className="og-cards-archived-list">
                      {boardDetail.archivedColumns.map((col) => (
                        <li key={col.id} className="og-cards-archived-row">
                          <span>{col.name}</span>
                          <Button
                            size="sm"
                            variant="default"
                            disabled={degraded}
                            onClick={() => void handleSetColumnArchived(col, false)}
                            data-testid="archived-column-restore-btn"
                          >
                            Restore
                          </Button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {boardDetail.archivedCards.length > 0 && (
                  <div className="og-cards-archived-group">
                    <h4>Archived cards ({boardDetail.archivedCards.length})</h4>
                    <ul className="og-cards-archived-list">
                      {boardDetail.archivedCards.filter(cardMatchesFilters).map((card) => (
                        <li key={card.id} className="og-cards-archived-row">
                          <button
                            type="button"
                            className="og-cards-link-btn"
                            onClick={() => openCardModal(card.id)}
                          >
                            {card.title}
                          </button>
                          <Button
                            size="sm"
                            variant="default"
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
                          </Button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </section>
            )}
        </div>
      )}

      {/* Create / Edit Board dialog */}
      {boardDialogMode && (
        <div
          className="og-cards-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={boardDialogMode === 'create' ? 'Create board' : 'Edit board'}
          data-testid="board-dialog"
          onClick={() => setBoardDialogMode(null)}
        >
          <form
            className="og-cards-modal og-cards-modal--sm"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => void handleSubmitBoardDialog(e)}
          >
            <div className="og-cards-modal__head">
              <h3>{boardDialogMode === 'create' ? 'New team board' : 'Edit board'}</h3>
              <IconButton
                icon={X}
                label="Close"
                size="sm"
                onClick={() => setBoardDialogMode(null)}
              />
            </div>
            <div className="og-cards-modal__body">
              <label className="og-cards-field">
                <span>Name</span>
                <input
                  type="text"
                  className="og-cards-input"
                  value={boardNameInput}
                  onChange={(e) => setBoardNameInput(e.target.value)}
                  placeholder="e.g. Sprint Roadmap"
                  autoFocus
                  required
                  data-testid="board-name-input"
                />
              </label>
              <label className="og-cards-field">
                <span>Description (optional)</span>
                <textarea
                  className="og-textarea og-cards-textarea"
                  value={boardDescInput}
                  onChange={(e) => setBoardDescInput(e.target.value)}
                  placeholder="Board purpose or workflow notes…"
                  data-testid="board-description-input"
                />
              </label>
              <div className="og-cards-field">
                <span>Color accent</span>
                <ColorTokenPicker
                  value={boardColorInput}
                  onChange={setBoardColorInput}
                  label="Board color"
                />
              </div>
            </div>
            <div className="og-cards-modal__foot">
              <Button type="button" variant="ghost" onClick={() => setBoardDialogMode(null)}>
                Cancel
              </Button>
              <Button
                type="submit"
                variant="primary"
                disabled={boardSaving || !boardNameInput.trim()}
                data-testid="board-dialog-submit"
              >
                {boardDialogMode === 'create' ? 'Create board' : 'Save changes'}
              </Button>
            </div>
          </form>
        </div>
      )}

      {/* Create / Edit Column dialog */}
      {colDialog && (
        <div
          className="og-cards-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={colDialog.mode === 'create' ? 'Add column' : 'Edit column'}
          data-testid="column-dialog"
          onClick={() => setColDialog(null)}
        >
          <form
            className="og-cards-modal og-cards-modal--sm"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => void handleSubmitColumnDialog(e)}
          >
            <div className="og-cards-modal__head">
              <h3>{colDialog.mode === 'create' ? 'Add column' : 'Edit column'}</h3>
              <IconButton icon={X} label="Close" size="sm" onClick={() => setColDialog(null)} />
            </div>
            <div className="og-cards-modal__body">
              <label className="og-cards-field">
                <span>Column name</span>
                <input
                  type="text"
                  className="og-cards-input"
                  value={colNameInput}
                  onChange={(e) => setColNameInput(e.target.value)}
                  placeholder="e.g. In Review"
                  autoFocus
                  required
                  data-testid="column-name-input"
                />
              </label>
              <div className="og-cards-field">
                <span>Color accent</span>
                <ColorTokenPicker
                  value={colColorInput}
                  onChange={setColColorInput}
                  label="Column color"
                />
              </div>
            </div>
            <div className="og-cards-modal__foot">
              <Button type="button" variant="ghost" onClick={() => setColDialog(null)}>
                Cancel
              </Button>
              <Button
                type="submit"
                variant="primary"
                disabled={colSaving || !colNameInput.trim()}
                data-testid="column-dialog-submit"
              >
                {colDialog.mode === 'create' ? 'Add column' : 'Save'}
              </Button>
            </div>
          </form>
        </div>
      )}

      {/* Card Detail dialog */}
      {openCardId && (
        <div
          className="og-cards-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={cardDetail?.title ?? 'Card details'}
          data-testid="card-detail-dialog"
          onClick={closeCardModal}
        >
          <div
            className="og-cards-modal og-cards-modal--lg"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="og-cards-modal__head">
              <div className="og-cards-modal__head-title">
                <h3>{cardDetail ? cardDetail.title : 'Loading card…'}</h3>
                {cardDetail && (
                  <span className="og-cards-badge">
                    {cardDetail.columnName} · v{cardDetail.version}
                  </span>
                )}
                {cardDetail?.archived && (
                  <span className="og-cards-badge og-cards-badge--archived">Archived</span>
                )}
              </div>
              <div className="og-cards-modal__head-actions">
                {cardDetail && !cardEditing && (
                  <Button
                    size="sm"
                    variant="default"
                    disabled={degraded}
                    onClick={() => enterCardEditMode(cardDetail)}
                    data-testid="card-detail-edit-btn"
                  >
                    <Pencil className="og-cards-icon-xs" aria-hidden />
                    <span>Edit</span>
                  </Button>
                )}
                <IconButton
                  icon={X}
                  label="Close card dialog"
                  size="sm"
                  onClick={closeCardModal}
                  data-testid="card-detail-close-btn"
                />
              </div>
            </div>

            {cardLoading && !cardDetail ? (
              <div className="og-cards-empty">
                <LoaderCircle className="og-cards-spin" aria-hidden />
                <span>Loading card…</span>
              </div>
            ) : cardDetail ? (
              <div className="og-cards-modal__body og-cards-detail-body">
                {cardEditing ? (
                  <form
                    className="og-cards-edit-form"
                    onSubmit={(e) => void handleSaveCardEdits(e)}
                  >
                    {remoteChangedWhileEditing && (
                      <div
                        className="og-cards-edit-notice"
                        role="status"
                        data-testid="card-edit-remote-changed-banner"
                      >
                        This card was updated elsewhere (now v{cardDetail.version}). Your unsaved
                        draft is preserved; saving will check for version conflicts against v
                        {editBaseVersion ?? cardDetail.version}.
                      </div>
                    )}
                    <label className="og-cards-field">
                      <span>Title</span>
                      <input
                        type="text"
                        className="og-cards-input"
                        value={cardTitleDraft}
                        onChange={(e) => setCardTitleDraft(e.target.value)}
                        required
                        data-testid="card-edit-title-input"
                      />
                    </label>
                    <label className="og-cards-field">
                      <span>Description (Markdown)</span>
                      <textarea
                        className="og-textarea og-cards-textarea"
                        value={cardDescDraft}
                        onChange={(e) => setCardDescDraft(e.target.value)}
                        placeholder="Add details using Markdown…"
                        data-testid="card-edit-description-input"
                      />
                    </label>
                    <div className="og-cards-field">
                      <div className="og-cards-field__head">
                        <span>Labels</span>
                        {boardDetail && !boardDetail.board.archived && (
                          <button
                            type="button"
                            className="og-cards-link-btn"
                            disabled={degraded}
                            onClick={openLabelManager}
                            data-testid="card-edit-manage-labels-btn"
                          >
                            Manage board labels
                          </button>
                        )}
                      </div>
                      <div
                        className="og-cards-label-picker"
                        data-testid="card-edit-labels-picker"
                      >
                        {boardLabels.length === 0 ? (
                          <p className="og-cards-muted">
                            No board labels defined yet.
                          </p>
                        ) : (
                          boardLabels.map((lbl) => {
                            const checked = cardLabelIdsDraft.includes(lbl.id)
                            return (
                              <label
                                key={lbl.id}
                                className={cx(
                                  'og-cards-label-option',
                                  checked && 'og-cards-label-option--selected',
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
                                    'og-cards-label',
                                    `og-cards-label--${lbl.color}`,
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
                    <div className="og-cards-field">
                      <span>Assignees</span>
                      <div className="og-cards-assignee-picker">
                        {teamMembers.map((m) => {
                          const checked = cardAssigneesDraft.includes(m.id)
                          return (
                            <label key={m.id} className="og-cards-assignee-option">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => toggleDraftAssignee(m.id)}
                                data-testid={`card-assignee-checkbox-${m.id}`}
                              />
                              <span>{m.name}</span>
                            </label>
                          )
                        })}
                        {cardDetail.assignees
                          .filter((a) => a.deleted && cardAssigneesDraft.includes(a.botId))
                          .map((a) => (
                            <label key={a.botId} className="og-cards-assignee-option og-cards-assignee-option--deleted">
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
                    <div className="og-cards-field">
                      <div className="og-cards-field__head">
                        <span>Due date &amp; scheduling ({timezone})</span>
                        {cardDueLocalDraft && (
                          <button
                            type="button"
                            className="og-cards-link-btn"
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
                      <div className="og-cards-schedule-edit-grid">
                        <input
                          type="datetime-local"
                          className="og-cards-input"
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
                        <label className="og-cards-assignee-option">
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

                    <div className="og-cards-field">
                      <span>Recurrence</span>
                      <div className="og-cards-schedule-edit-grid">
                        <select
                          className="og-cards-select og-cards-select--sm"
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
                          <label className="og-cards-recurrence-interval">
                            <span>Every</span>
                            <input
                              type="number"
                              min={1}
                              max={BOT_CARD_RECURRENCE_MAX_INTERVAL}
                              className="og-cards-input og-cards-input--narrow"
                              aria-label="Recurrence interval"
                              value={cardRecurrenceIntervalDraft}
                              onChange={(e) => setCardRecurrenceIntervalDraft(e.target.value)}
                              data-testid="card-edit-recurrence-interval"
                            />
                          </label>
                        )}
                      </div>
                    </div>

                    <div className="og-cards-field" data-testid="card-edit-reminders-editor">
                      <span>
                        Reminders ({cardRemindersDraft.length}/{BOT_CARD_MAX_REMINDERS})
                      </span>
                      {cardRemindersDraft.length > 0 && (
                        <div className="og-cards-reminder-chips">
                          {cardRemindersDraft.map((offset) => (
                            <span
                              key={offset}
                              className="og-cards-reminder-chip"
                              data-testid="card-edit-reminder-chip"
                              data-offset-minutes={offset}
                            >
                              <Bell className="og-cards-icon-xs" aria-hidden />
                              <span>{formatCardReminderOffsetLabel(offset)}</span>
                              <button
                                type="button"
                                className="og-cards-clear-btn"
                                aria-label={`Remove reminder ${formatCardReminderOffsetLabel(offset)}`}
                                onClick={() => removeReminderOffsetFromDraft(offset)}
                                data-testid={`card-edit-reminder-remove-${offset}`}
                              >
                                <X className="og-cards-icon-xs" aria-hidden />
                              </button>
                            </span>
                          ))}
                        </div>
                      )}
                      <div className="og-cards-reminder-controls">
                        <select
                          className="og-cards-select og-cards-select--sm"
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
                        <Button
                          type="button"
                          size="sm"
                          variant="default"
                          disabled={
                            !cardDueLocalDraft.trim() ||
                            cardRemindersDraft.length >= BOT_CARD_MAX_REMINDERS ||
                            cardRemindersDraft.includes(reminderPresetDraft)
                          }
                          onClick={() => addReminderOffsetToDraft(reminderPresetDraft)}
                          data-testid="card-edit-reminder-add-preset-btn"
                        >
                          Add reminder
                        </Button>
                        <input
                          type="number"
                          min={0}
                          max={BOT_CARD_REMINDER_MAX_OFFSET_MINUTES}
                          placeholder="Custom min"
                          aria-label="Custom reminder offset in minutes"
                          className="og-cards-input og-cards-input--narrow"
                          disabled={
                            !cardDueLocalDraft.trim() ||
                            cardRemindersDraft.length >= BOT_CARD_MAX_REMINDERS
                          }
                          value={reminderCustomDraft}
                          onChange={(e) => setReminderCustomDraft(e.target.value)}
                          data-testid="card-edit-reminder-custom-input"
                        />
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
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
                        </Button>
                      </div>
                    </div>

                    <div className="og-cards-edit-actions">
                      <Button
                        type="submit"
                        size="sm"
                        variant="primary"
                        disabled={cardSaving}
                        data-testid="card-edit-save-btn"
                      >
                        Save changes
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          setCardEditing(false)
                          setEditBaseVersion(null)
                          setRemoteChangedWhileEditing(false)
                          applyCardDraft(cardDetail)
                        }}
                      >
                        Cancel
                      </Button>
                    </div>
                  </form>
                ) : (
                  <div className="og-cards-detail-overview">
                    {/* Accessible Move-to-column & Archive/Restore controls */}
                    <div className="og-cards-detail-bar">
                      {!cardDetail.archived && boardDetail && (
                        <label className="og-cards-move-select-label">
                          <span>Column:</span>
                          <select
                            className="og-cards-select og-cards-select--sm"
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
                        <div className="og-cards-restore-controls">
                          {cardDetail.columnArchived && boardDetail && boardDetail.columns.length > 0 && (
                            <select
                              className="og-cards-select og-cards-select--sm"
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
                          <Button
                            size="sm"
                            variant="default"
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
                            <ArchiveRestore className="og-cards-icon-xs" aria-hidden />
                            <span>Restore card</span>
                          </Button>
                        </div>
                      ) : (
                        <Button
                          size="sm"
                          variant="default"
                          disabled={degraded}
                          onClick={() => void handleArchiveOrRestoreCard(cardDetail, true)}
                          data-testid="card-detail-archive-btn"
                        >
                          <Archive className="og-cards-icon-xs" aria-hidden />
                          <span>Archive card</span>
                        </Button>
                      )}
                    </div>

                    {/* Labels & Assignees */}
                    <div className="og-cards-detail-chips">
                      {cardDetail.labels.length > 0 && (
                        <div className="og-cards-labels">
                          <Tag className="og-cards-icon-xs" aria-hidden />
                          {cardDetail.labels.map((lbl) => (
                            <span
                              key={lbl.id}
                              className={cx(
                                'og-cards-label',
                                `og-cards-label--${lbl.color}`,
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
                        <div className="og-cards-assignees" data-testid="card-detail-assignees">
                          {cardDetail.assignees.map((a) => (
                            <AssigneePill key={a.botId} assignee={a} />
                          ))}
                        </div>
                      )}
                    </div>

                    {/* Due date, completion toggle, recurrence & reminders */}
                    <div className="og-cards-schedule-section" data-testid="card-detail-schedule">
                      {cardDetail.dueAt !== null ? (
                        <>
                          <div className="og-cards-schedule-row">
                            <Button
                              size="sm"
                              variant={cardDetail.dueComplete ? 'default' : 'primary'}
                              disabled={degraded || cardSaving}
                              onClick={() => void handleToggleDueComplete(cardDetail)}
                              data-testid="card-due-complete-toggle"
                            >
                              <CheckCircle2 className="og-cards-icon-xs" aria-hidden />
                              <span>
                                {cardDetail.recurrence
                                  ? 'Complete & advance'
                                  : cardDetail.dueComplete
                                    ? 'Mark incomplete'
                                    : 'Mark complete'}
                              </span>
                            </Button>
                            <DueBadge card={cardDetail} timezone={timezone} detailed />
                            {cardDetail.recurrence && (
                              <span
                                className="og-cards-recurrence-pill"
                                data-testid="card-detail-recurrence"
                              >
                                <Repeat className="og-cards-icon-xs" aria-hidden />
                                <span>{formatCardRecurrenceLabel(cardDetail.recurrence)}</span>
                              </span>
                            )}
                          </div>
                          {cardDetail.reminders.length > 0 && (
                            <div className="og-cards-reminders-row" data-testid="card-detail-reminders">
                              <Bell className="og-cards-icon-xs" aria-hidden />
                              <span>
                                Reminders:{' '}
                                {cardDetail.reminders.map(formatCardReminderOffsetLabel).join(', ')}
                              </span>
                              {cardDetail.nextReminderAt !== null && (
                                <span
                                  className="og-cards-muted"
                                  data-testid="card-detail-next-reminder"
                                >
                                  (next: {formatLocalDateTimeWithZone(cardDetail.nextReminderAt, timezone)})
                                </span>
                              )}
                            </div>
                          )}
                        </>
                      ) : (
                        <span className="og-cards-muted">No due date set</span>
                      )}
                    </div>

                    {/* Read-only Watchers roster */}
                    <div className="og-cards-watchers-section" data-testid="card-detail-watchers">
                      <span className="og-cards-watchers-label">
                        <Eye className="og-cards-icon-xs" aria-hidden />
                        <span>Watchers ({cardDetail.watchers.length})</span>
                      </span>
                      {cardDetail.watchers.length > 0 ? (
                        <div className="og-cards-watchers-list">
                          {cardDetail.watchers.map((w) => (
                            <WatcherPill key={w.botId} watcher={w} />
                          ))}
                        </div>
                      ) : (
                        <span className="og-cards-watchers-empty">No watchers</span>
                      )}
                    </div>

                    {/* Description */}
                    <div className="og-cards-detail-desc" data-testid="card-detail-description">
                      {cardDetail.description.trim() ? (
                        <MarkdownView
                          source={cardDetail.description}
                          path=""
                          repoPath={bot.homeDir}
                          onOpenFile={(rel) =>
                            void api.app.openPath(joinPath(bot.homeDir, rel)).catch((cause) => {
                              toast('error', 'Could not open file', errorMessage(cause))
                            })
                          }
                          copyCodeBlocks
                        />
                      ) : (
                        <p className="og-cards-muted">No description yet.</p>
                      )}
                    </div>
                  </div>
                )}

                {/* Comments / Activity tabs */}
                <div className="og-cards-detail-tabs" role="tablist">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={cardTab === 'comments'}
                    className={cx('og-cards-tab', cardTab === 'comments' && 'og-cards-tab--active')}
                    onClick={() => setCardTab('comments')}
                    data-testid="card-tab-comments"
                  >
                    <MessageSquare className="og-cards-icon-xs" aria-hidden />
                    <span>Comments ({cardDetail.comments.length})</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={cardTab === 'history'}
                    className={cx('og-cards-tab', cardTab === 'history' && 'og-cards-tab--active')}
                    onClick={() => setCardTab('history')}
                    data-testid="card-tab-history"
                  >
                    <Clock className="og-cards-icon-xs" aria-hidden />
                    <span>Activity ({cardHistory?.totalEvents ?? 0})</span>
                  </button>
                </div>

                {cardTab === 'comments' ? (
                  <div className="og-cards-comments" data-testid="card-comments-panel">
                    {cardDetail.comments.length === 0 ? (
                      <p className="og-cards-muted">No comments yet.</p>
                    ) : (
                      <ul className="og-cards-comments-list">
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
                            <li key={c.id} className="og-cards-comment" data-testid="card-comment-item">
                              <div className="og-cards-comment__head">
                                <span
                                  className={cx(
                                    'og-cards-comment__author',
                                    c.author.deleted && 'og-cards-comment__author--deleted',
                                  )}
                                >
                                  {authorLabel}
                                </span>
                                <span className="og-cards-comment__time">
                                  {formatBotMessageTime(c.createdAt)}
                                </span>
                              </div>
                              {hasMentionsSlot && (
                                <div
                                  className="og-cards-comment__mentions"
                                  data-testid="card-comment-mentions"
                                  data-mention-all={c.mentionAll ? 'true' : 'false'}
                                >
                                  {c.mentionAll && (
                                    <span
                                      className="og-cards-comment__broadcast-badge"
                                      data-testid="card-comment-broadcast-badge"
                                      title="Mentioned all active team bots"
                                    >
                                      <Megaphone className="og-cards-icon-xs" aria-hidden />
                                      <span>@all</span>
                                    </span>
                                  )}
                                  {projectedMentions.map((m) => (
                                    <CommentMentionChip key={m.botId} mention={m} />
                                  ))}
                                </div>
                              )}
                              <div className="og-cards-comment__body">
                                <MarkdownView
                                  source={projectedSource}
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
                            </li>
                          )
                        })}
                      </ul>
                    )}

                    <form
                      className="og-cards-comment-form"
                      onSubmit={(e) => void handleAddComment(e)}
                    >
                      <textarea
                        className={cx(
                          'og-textarea og-cards-textarea og-cards-textarea--comment',
                          commentError && 'og-cards-textarea--invalid',
                        )}
                        placeholder="Write a comment (Markdown supported; use @<slug> or @all to mention teammates)…"
                        aria-label="Add comment"
                        aria-invalid={commentError ? true : undefined}
                        aria-describedby={commentError ? 'og-cards-comment-error' : undefined}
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
                          id="og-cards-comment-error"
                          className="og-cards-comment-error"
                          role="alert"
                          data-testid="card-comment-error"
                        >
                          {commentError}
                        </p>
                      )}
                      <div className="og-cards-comment-form__foot">
                        <span className="og-cards-comment-form__hint">
                          Use <code>@&lt;slug&gt;</code> or <code>@all</code> to notify teammates; wrap literal <code>@tokens</code> in backticks.
                        </span>
                        <Button
                          type="submit"
                          size="sm"
                          variant="primary"
                          disabled={degraded || commentSaving || !commentDraft.trim()}
                          data-testid="card-comment-submit"
                        >
                          Add comment
                        </Button>
                      </div>
                    </form>
                  </div>
                ) : (
                  <div className="og-cards-history" data-testid="card-history-panel">
                    {cardHistory?.hasMore && (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={historyLoading}
                        onClick={() => void handleLoadOlderHistory()}
                        data-testid="card-history-load-older"
                      >
                        Load older events
                      </Button>
                    )}
                    {!cardHistory || cardHistory.events.length === 0 ? (
                      <p className="og-cards-muted">No recorded activity.</p>
                    ) : (
                      <ul className="og-cards-history-list">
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
                              className="og-cards-history-item"
                              data-testid="card-history-item"
                              data-event-type={ev.type}
                            >
                              <span className="og-cards-history-seq">#{ev.seq}</span>
                              <span
                                className={cx(
                                  'og-cards-history-actor',
                                  ev.actor.deleted && 'og-cards-history-actor--deleted',
                                )}
                              >
                                {actorLabel}
                              </span>
                              <span className="og-cards-history-summary">{ev.summary}</span>
                              <span className="og-cards-history-time">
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

      {/* Board Label Manager dialog (rendered after Card Detail so it stacks cleanly above it) */}
      {labelManagerOpen && boardDetail && (
        <div
          className="og-cards-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Manage board labels"
          data-testid="board-labels-dialog"
          onClick={() => {
            setLabelManagerOpen(false)
            setEditingLabelId(null)
          }}
        >
          <div
            className="og-cards-modal og-cards-modal--sm"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="og-cards-modal__head">
              <h3>Board labels</h3>
              <IconButton
                icon={X}
                label="Close labels dialog"
                size="sm"
                onClick={() => {
                  setLabelManagerOpen(false)
                  setEditingLabelId(null)
                }}
                data-testid="board-labels-close-btn"
              />
            </div>
            <div className="og-cards-modal__body">
              {boardDetail.board.archived && (
                <p className="og-cards-muted">
                  This board is archived. Restore it to create, edit, or delete labels.
                </p>
              )}

              {!boardDetail.board.archived && (
                <form
                  className="og-cards-label-create-form"
                  onSubmit={(e) => void handleCreateBoardLabel(e)}
                >
                  <label className="og-cards-field">
                    <span>New label</span>
                    <input
                      type="text"
                      className="og-cards-input"
                      placeholder="e.g. Bug, Urgent, Frontend"
                      maxLength={40}
                      value={newLabelName}
                      onChange={(e) => setNewLabelName(e.target.value)}
                      disabled={degraded || labelSaving}
                      data-testid="board-label-create-name"
                    />
                  </label>
                  <div className="og-cards-field">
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
                  <div className="og-cards-label-create-actions">
                    <Button
                      type="submit"
                      size="sm"
                      variant="primary"
                      disabled={degraded || labelSaving || !newLabelName.trim()}
                      data-testid="board-label-create-submit"
                    >
                      <Plus className="og-cards-icon-xs" aria-hidden />
                      <span>Add label</span>
                    </Button>
                  </div>
                </form>
              )}

              {boardLabels.length === 0 ? (
                <p className="og-cards-muted" data-testid="board-labels-empty">
                  No labels defined on this board yet.
                </p>
              ) : (
                <ul className="og-cards-label-manager-list">
                  {boardLabels.map((lbl) => {
                    const isEditing = editingLabelId === lbl.id
                    return (
                      <li
                        key={lbl.id}
                        className="og-cards-label-manager-row"
                        data-testid="board-label-row"
                        data-label-id={lbl.id}
                        data-label-color={lbl.color}
                      >
                        {isEditing ? (
                          <div className="og-cards-label-edit-box">
                            <input
                              type="text"
                              className="og-cards-input"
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
                            <div className="og-cards-label-edit-actions">
                              <Button
                                type="button"
                                size="sm"
                                variant="primary"
                                disabled={degraded || labelSaving || !editLabelName.trim()}
                                onClick={() => void handleSaveEditBoardLabel(lbl)}
                                data-testid="board-label-edit-save"
                              >
                                Save
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                onClick={() => setEditingLabelId(null)}
                                data-testid="board-label-edit-cancel"
                              >
                                Cancel
                              </Button>
                            </div>
                          </div>
                        ) : (
                          <>
                            <span
                              className={cx(
                                'og-cards-label',
                                `og-cards-label--${lbl.color}`,
                              )}
                            >
                              {lbl.name}
                            </span>
                            {!boardDetail.board.archived && (
                              <div className="og-cards-label-manager-actions">
                                <IconButton
                                  icon={Pencil}
                                  label={`Edit label ${lbl.name}`}
                                  tip="Edit label"
                                  size="sm"
                                  disabled={degraded || labelSaving}
                                  onClick={() => startEditBoardLabel(lbl)}
                                  data-testid="board-label-edit-btn"
                                />
                                <IconButton
                                  icon={Trash2}
                                  label={`Delete label ${lbl.name}`}
                                  tip="Delete label"
                                  size="sm"
                                  disabled={degraded || labelSaving}
                                  onClick={() => void handleDeleteBoardLabel(lbl)}
                                  data-testid="board-label-delete-btn"
                                />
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
    </div>
  )
}
