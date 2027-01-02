/**
 * Right-side Bots pane: profile-scoped list of persistent AI assistants and
 * Teams/WhatsApp-style chat view with quote replies and shared transcript items.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  BarChart3,
  BookMarked,
  BookOpen,
  BotMessageSquare,
  CalendarClock,
  ChevronDown,
  ChevronRight,
  Clock,
  CornerDownRight,
  EllipsisVertical,
  Eye,
  EyeOff,
  FileText,
  FolderInput,
  FolderOpen,
  FolderPlus,
  GripVertical,
  Hourglass,
  Kanban,
  ListTodo,
  LoaderCircle,
  MessagesSquare,
  Minimize2,
  Paperclip,
  PauseCircle,
  Pencil,
  Pin,
  PinOff,
  Play,
  Plus,
  Reply,
  RotateCcw,
  Search,
  Send,
  Settings,
  ShieldCheck,
  Square,
  Terminal,
  Trash2,
  Users,
  Workflow,
  X,
} from 'lucide-react'
import {
  applySidebarWidthPropertyForVar,
  BOTS_SIDEBAR_DEFAULT_WIDTH,
  clampSidebarWidth,
  computeKeyboardSidebarWidth,
  DESKTOP_BOTS_SIDEBAR_CSS_VAR,
  DESKTOP_BOTS_SIDEBAR_STORAGE_KEY,
  getSidebarWidthBounds,
  readStoredSidebarWidthForKey,
  writeStoredSidebarWidthForKey,
} from '@shared/botsSidebarWidth'
import { deriveBotsWorkspaceLayout, type BotSubView } from '@shared/botsWindow'
import {
  formatSessionRelativeTime,
  type AgentModelInfo,
  type AgentTranscriptItem,
  type MessageQuote,
} from '@shared/agentChat'
import {
  activeTranscriptStatusFromProjection,
  projectBotTranscriptIncremental,
  type IncrementalBotTranscriptProjection,
} from '@shared/transcriptProjection'
import {
  BOT_GROUP_NAME_MAX_CHARS,
  botGroupNameError,
  buildBotListViewModel,
  BUILTIN_BOT_GROUP_PINNED,
  BUILTIN_BOT_GROUP_UNGROUPED,
  cliBotHarnessDisplayName,
  formatBotActiveTasksTooltip,
  formatBotMessageTime,
  formatPinAttributionLabel,
  formatQueuedOriginLabel,
  makeQuoteExcerpt,
  moveBotGroupInOrder,
  reorderBotGroupIds,
  resolveQuoteAuthorLabel,
  transcriptHasMessageId,
  type BotChildActivitySummary,
  type BotGroup,
  type BotMessagePin,
  type BotMessageSearchHit,
  type BotRenderRow,
  type BotRenderSection,
  type BotSummary,
} from '@shared/bots'
import {
  AI_REASONING_EFFORT_LABELS,
  clampReasoningEffort,
  modelReasoningLevels,
  modelRefKey,
  parseModelRefKey,
  validReasoningEffort,
} from '@shared/settings'
import { api, errorMessage } from '@renderer/api/client'
import { useApp } from '@renderer/state/appStore'
import { useBots } from '@renderer/state/botStore'
import { useWorkflows } from '@renderer/state/workflowsStore'
import { openContextMenu, openDropdown, toast, type MenuItem } from '@renderer/state/uiStore'
import {
  BOTS_CLOSE_OVERLAY_EVENT,
  navigateToActivity,
  navigateToBotsDashboard,
  navigateToCliSessions,
  navigateToPreferences,
} from '@renderer/util/windowNavigation'
import { Button, IconButton } from '@renderer/ui/Button'
import { ImagePreviewModal, type ImagePreviewItem } from '@renderer/ui/ImagePreviewModal'
import { Banner, EmptyState } from '@renderer/ui/Misc'
import { ChatComposerGhost } from '@renderer/components/chat/ChatComposerGhost'
import { releasePendingAttachments, useFileAttachments } from '@renderer/components/chat/useFileAttachments'
import { useMessageHistoryRecall } from '@renderer/components/chat/useMessageHistoryRecall'
import { useTranscriptAutoScroll, type AutoScrollSnapshot } from '@renderer/components/chat/useTranscriptAutoScroll'
import { useTranscriptVirtualizer, VirtualTranscriptRow } from '@renderer/components/chat/useTranscriptVirtualizer'
import { Attachments, TranscriptActivity } from '@renderer/components/chat/ChatTranscriptItems'
import { cx } from '@renderer/util/cx'
import { createMarkdownLinkActions } from '@renderer/util/markdownLinkActions'
import { combineLinkAndMessageMenuItems, consumeLinkContextMenuItems } from '@renderer/util/markdownLinks'
import { joinPath } from '@renderer/util/paths'
import { platform } from '@renderer/util/platform'
import { BotAttachmentsView } from './BotAttachmentsView'
import { BotAvatar, type BotAvatarSubject } from './BotAvatar'
import { BotBoardsView } from './BotBoardsView'
import { BotMembersView } from './BotMembersView'
import { BotTeamView } from './BotTeamView'
import { BotKnowledgeView } from './BotKnowledgeView'
import { SkillLibraryView } from './SkillLibraryView'
import { BotRoutinesView } from './BotRoutinesView'
import { BotTasksView } from './BotTasksView'
import {
  BotBubbleItem,
  BotTranscriptItem,
  buildBotOriginDirectory,
  deriveBotTranscriptAttachments,
  deriveBotTranscriptPinMap,
  parseNumericMessageId,
} from './BotTranscriptItem'
import { BotWorkflowsView } from './BotWorkflowsView'
import {
  confirmDeleteBot,
  confirmDeleteBotGroup,
  confirmNewConversation,
  openCompactBotDialog,
  openCreateBotDialog,
  openEditBotDialog,
} from './botDialogs'
import { BotCliTerminalView } from './BotCliTerminalView'
import '../../styles/agentChat.css'
import '../../styles/bots.css'

export { BotBubbleItem, BotTranscriptItem }

const SEARCH_DEBOUNCE_MS = 200
const EMPTY_PINS: BotMessagePin[] = []

/** Split an excerpt into plain and matched segments for case-insensitive search term highlighting. */
export function highlightSearchExcerpt(
  excerpt: string,
  query: string,
): Array<{ text: string; match: boolean }> {
  if (!excerpt) return []
  const tokens: string[] = []
  const tokenPattern = /"([^"]+)"|(\S+)/g
  let m: RegExpExecArray | null
  while ((m = tokenPattern.exec(query)) !== null) {
    const raw = (m[1] ?? m[2] ?? '').trim()
    if (!raw || !/[\p{L}\p{N}]/u.test(raw)) continue
    tokens.push(raw)
  }
  if (tokens.length === 0) return [{ text: excerpt, match: false }]
  const unique = [...new Set(tokens)].sort((a, b) => b.length - a.length)
  const escaped = unique.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const regex = new RegExp(`(${escaped.join('|')})`, 'gi')
  const parts: Array<{ text: string; match: boolean }> = []
  let lastIndex = 0
  let hit: RegExpExecArray | null
  while ((hit = regex.exec(excerpt)) !== null) {
    if (hit.index > lastIndex) {
      parts.push({ text: excerpt.slice(lastIndex, hit.index), match: false })
    }
    if (hit[0]) {
      parts.push({ text: hit[0], match: true })
    }
    lastIndex = regex.lastIndex
  }
  if (lastIndex < excerpt.length) {
    parts.push({ text: excerpt.slice(lastIndex), match: false })
  }
  return parts.length > 0 ? parts : [{ text: excerpt, match: false }]
}

const EMPTY_TRANSCRIPT_ITEMS: readonly AgentTranscriptItem[] = []
const EMPTY_EXPANDED_PARENTS: Record<string, true> = {}

function formatCollapsedSubBotActivityLabel(activity: BotChildActivitySummary): string {
  const parts: string[] = []
  if (activity.hasBusy) parts.push('working')
  else if (activity.hasWaitingApproval) parts.push('waiting for approval')
  if (activity.unreadCount > 0) parts.push(`${activity.unreadCount} unread`)
  return parts.length > 0 ? `Team members: ${parts.join(', ')}` : 'Team members'
}

const BOT_DRAG_MIME = 'application/x-opengit-bot-id'
const GROUP_DRAG_MIME = 'application/x-opengit-bot-group-id'

type ActiveBotDrag =
  | { kind: 'bot'; botId: string; pinned: boolean; currentGroupId: string | null }
  | { kind: 'group'; groupId: string }

export function BotListView({
  activeBotId = null,
  skillLibraryOpen = false,
}: {
  activeBotId?: string | null
  skillLibraryOpen?: boolean
} = {}) {
  const bots = useBots((state) => state.bots)
  const groups = useBots((state) => state.groups)
  const builtinGroupCollapsed = useBots((state) => state.builtinGroupCollapsed)
  const teamLastViewedSeqById = useBots((state) => state.teamLastViewedSeqById)
  const expandedParentIds = useBots((state) => state.expandedParentIds) ?? EMPTY_EXPANDED_PARENTS
  const loaded = useBots((state) => state.loaded)
  const error = useBots((state) => state.error)
  const degraded = useBots((state) => state.degraded)
  const {
    openBot,
    toggleParentExpanded,
    setBotPinned,
    setBotDisabled,
    createGroup,
    renameGroup,
    reorderGroups,
    setGroupCollapsed,
    setBotGroup,
  } = useBots.getState()

  const [renamingGroupId, setRenamingGroupId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const renameInputRef = useRef<HTMLInputElement>(null)
  const renameCommitGuardRef = useRef(false)

  const activeDragRef = useRef<ActiveBotDrag | null>(null)
  const [dropTargetSectionId, setDropTargetSectionId] = useState<string | null>(null)
  const [groupDropIndicator, setGroupDropIndicator] = useState<{
    groupId: string
    placement: 'before' | 'after'
  } | null>(null)

  const viewModel = useMemo(
    () => buildBotListViewModel(bots, groups, builtinGroupCollapsed),
    [bots, groups, builtinGroupCollapsed],
  )
  const botNameById = useMemo(() => new Map(bots.map((candidate) => [candidate.id, candidate.name])), [bots])

  useEffect(() => {
    if (!renamingGroupId) return
    const input = renameInputRef.current
    if (!input) return
    input.focus()
    input.select()
  }, [renamingGroupId])

  useEffect(() => {
    if (renamingGroupId && !groups.some((g) => g.id === renamingGroupId)) {
      setRenamingGroupId(null)
      setRenameDraft('')
    }
  }, [groups, renamingGroupId])

  const beginInlineRename = useCallback((group: BotGroup) => {
    renameCommitGuardRef.current = false
    setRenamingGroupId(group.id)
    setRenameDraft(group.name)
  }, [])

  const cancelInlineRename = useCallback(() => {
    renameCommitGuardRef.current = true
    setRenamingGroupId(null)
    setRenameDraft('')
  }, [])

  const commitInlineRename = useCallback(
    async (group: BotGroup, fromBlur = false) => {
      if (renameCommitGuardRef.current) return
      renameCommitGuardRef.current = true
      const trimmed = renameDraft.trim()
      setRenamingGroupId(null)
      setRenameDraft('')
      if (!trimmed) {
        if (!fromBlur) {
          toast('error', 'Could not rename section', 'Enter a name for the section.')
        }
        return
      }
      if (trimmed === group.name) return
      const validationError = botGroupNameError(trimmed)
      if (validationError) {
        toast('error', 'Could not rename section', validationError)
        return
      }
      await renameGroup(group.id, trimmed)
    },
    [renameDraft, renameGroup],
  )

  const handleCreateSection = useCallback(async () => {
    if (degraded) return
    const created = await createGroup()
    if (created) {
      beginInlineRename(created)
    }
  }, [degraded, createGroup, beginInlineRename])

  const handleMoveGroup = useCallback(
    async (groupId: string, direction: 'up' | 'down') => {
      const orderedIds = moveBotGroupInOrder(groups, groupId, direction)
      if (!orderedIds) return
      await reorderGroups(orderedIds)
    },
    [groups, reorderGroups],
  )

  const buildGroupMenuItems = (section: BotRenderSection<BotSummary>, customIndex: number, customTotal: number): MenuItem[] => {
    const group = section.group
    if (!group) return []
    return [
      {
        label: 'Rename',
        icon: <Pencil />,
        disabled: Boolean(degraded),
        onSelect: () => beginInlineRename(group),
      },
      {
        label: 'Move up',
        icon: <ArrowUp />,
        disabled: Boolean(degraded) || customIndex <= 0,
        onSelect: () => void handleMoveGroup(group.id, 'up'),
      },
      {
        label: 'Move down',
        icon: <ArrowDown />,
        disabled: Boolean(degraded) || customIndex >= customTotal - 1,
        onSelect: () => void handleMoveGroup(group.id, 'down'),
      },
      { type: 'separator' },
      {
        label: 'Delete section…',
        icon: <Trash2 />,
        danger: true,
        disabled: Boolean(degraded),
        onSelect: () => void confirmDeleteBotGroup(group, Math.max(section.assignedCount, section.topLevelCount)),
      },
    ]
  }

  const clearDragState = () => {
    activeDragRef.current = null
    setDropTargetSectionId(null)
    setGroupDropIndicator(null)
  }

  const readActiveDrag = (event: ReactDragEvent): ActiveBotDrag | null => {
    if (activeDragRef.current) return activeDragRef.current
    const types = Array.from(event.dataTransfer?.types ?? [])
    if (types.includes(GROUP_DRAG_MIME)) {
      const groupId = event.dataTransfer.getData(GROUP_DRAG_MIME)
      if (groupId) return { kind: 'group', groupId }
      return { kind: 'group', groupId: '' }
    }
    if (types.includes(BOT_DRAG_MIME)) {
      const botId = event.dataTransfer.getData(BOT_DRAG_MIME)
      const found = bots.find((candidate) => candidate.id === botId)
      if (found) {
        return { kind: 'bot', botId: found.id, pinned: found.pinned, currentGroupId: found.groupId }
      }
      return { kind: 'bot', botId: botId || '', pinned: false, currentGroupId: null }
    }
    return null
  }

  const handleBotDragStart = (event: ReactDragEvent, bot: BotSummary) => {
    if (degraded || bot.parentBotId !== null) {
      event.preventDefault()
      return
    }
    activeDragRef.current = {
      kind: 'bot',
      botId: bot.id,
      pinned: bot.pinned,
      currentGroupId: bot.groupId,
    }
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData(BOT_DRAG_MIME, bot.id)
    event.dataTransfer.setData('text/plain', bot.id)
  }

  const handleGroupDragStart = (event: ReactDragEvent, group: BotGroup) => {
    if (degraded || renamingGroupId === group.id) {
      event.preventDefault()
      return
    }
    activeDragRef.current = { kind: 'group', groupId: group.id }
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData(GROUP_DRAG_MIME, group.id)
    event.dataTransfer.setData('text/plain', group.id)
  }

  const handleSectionDragOver = (event: ReactDragEvent, section: BotRenderSection<BotSummary>) => {
    if (degraded) return
    const drag = readActiveDrag(event)
    if (!drag) return
    if (drag.kind === 'bot') {
      event.preventDefault()
      event.dataTransfer.dropEffect = 'move'
      if (dropTargetSectionId !== section.id) setDropTargetSectionId(section.id)
      if (groupDropIndicator !== null) setGroupDropIndicator(null)
      return
    }
    if (drag.kind === 'group' && section.kind === 'custom' && section.id !== drag.groupId) {
      event.preventDefault()
      event.dataTransfer.dropEffect = 'move'
      const rect = event.currentTarget.getBoundingClientRect()
      const placement: 'before' | 'after' = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
      if (
        groupDropIndicator?.groupId !== section.id ||
        groupDropIndicator?.placement !== placement
      ) {
        setGroupDropIndicator({ groupId: section.id, placement })
      }
      if (dropTargetSectionId !== null) setDropTargetSectionId(null)
    }
  }

  const handleSectionDrop = async (event: ReactDragEvent, section: BotRenderSection<BotSummary>) => {
    if (degraded) return
    const drag = readActiveDrag(event)
    if (!drag) return
    event.preventDefault()
    event.stopPropagation()

    if (drag.kind === 'bot') {
      const botId = drag.botId || event.dataTransfer.getData(BOT_DRAG_MIME)
      clearDragState()
      if (!botId) return
      const bot = bots.find((candidate) => candidate.id === botId)
      if (!bot || bot.parentBotId !== null) return
      if (section.kind === 'pinned') {
        if (!bot.pinned) {
          await setBotPinned(bot.id, true)
        }
        return
      }
      const targetGroupId = section.kind === 'custom' ? section.id : null
      if (bot.pinned) {
        await setBotGroup(bot.id, targetGroupId, { unpin: true })
      } else if (bot.groupId !== targetGroupId) {
        await setBotGroup(bot.id, targetGroupId)
      }
      return
    }

    if (drag.kind === 'group' && section.kind === 'custom') {
      const sourceGroupId = drag.groupId || event.dataTransfer.getData(GROUP_DRAG_MIME)
      const rect = event.currentTarget.getBoundingClientRect()
      const placement: 'before' | 'after' =
        groupDropIndicator?.groupId === section.id
          ? groupDropIndicator.placement
          : event.clientY < rect.top + rect.height / 2
            ? 'before'
            : 'after'
      clearDragState()
      if (!sourceGroupId || sourceGroupId === section.id) return
      const orderedIds = reorderBotGroupIds(groups, sourceGroupId, section.id, placement)
      if (orderedIds) {
        await reorderGroups(orderedIds)
      }
    }
  }

  const degradedTitle =
    degraded?.reason === 'newer-version'
      ? `Bots database requires a newer version of opengit${degraded.currentVersion ? ` (v${degraded.currentVersion})` : ''}`
      : 'Bots database is unavailable'
  const degradedHint =
    degraded?.reason === 'newer-version'
      ? 'The database file was left untouched on disk. Upgrade opengit to resume using Bots safely. Changes are disabled.'
      : 'Automatic recovery could not restore the Bots database. Changes are disabled until the issue is resolved.'

  const openBotContextMenu = (event: ReactMouseEvent, bot: BotSummary) => {
    event.preventDefault()
    const moveSubmenu: MenuItem[] =
      bot.parentBotId === null
        ? [
            ...groups.map((group) => ({
              label: group.name,
              checked: bot.groupId === group.id,
              disabled: Boolean(degraded) || bot.groupId === group.id,
              onSelect: () => void setBotGroup(bot.id, group.id),
            })),
            ...(groups.length > 0 ? [{ type: 'separator' as const }] : []),
            {
              label: 'Ungrouped',
              checked: bot.groupId === null,
              disabled: Boolean(degraded) || bot.groupId === null,
              onSelect: () => void setBotGroup(bot.id, null),
            },
          ]
        : []

    const isSubBot = bot.parentBotId !== null
    const items: MenuItem[] = [
      { label: 'Open chat', onSelect: () => void openBot(bot.id, { origin: 'list' }) },
      ...(!isSubBot
        ? [
            {
              label: 'Open team',
              icon: <MessagesSquare />,
              onSelect: () => void openBot(bot.id, { subView: 'team' }),
            },
            {
              label: 'Boards',
              icon: <Kanban />,
              onSelect: () => void openBot(bot.id, { subView: 'boards' }),
            },
            {
              label: 'Members',
              icon: <Users />,
              onSelect: () => void openBot(bot.id, { subView: 'members' }),
            },
            {
              label: bot.pinned ? 'Unpin from top' : 'Pin to top',
              icon: bot.pinned ? <PinOff /> : <Pin />,
              disabled: Boolean(degraded),
              onSelect: () => void setBotPinned(bot.id, !bot.pinned),
            },
            {
              label: 'Move to section',
              icon: <FolderInput />,
              disabled: Boolean(degraded),
              submenu: moveSubmenu,
            },
          ]
        : []),
      ...(bot.backend === 'cli-agent'
        ? [
            {
              label: 'Open terminal',
              icon: <Terminal />,
              disabled: Boolean(degraded) || bot.cliHarnessAvailable === false,
              onSelect: () => void openBot(bot.id, { subView: 'terminal', origin: 'list' }),
            },
            {
              label: 'Compact conversation',
              icon: <Minimize2 />,
              disabled:
                Boolean(degraded) ||
                Boolean(bot.disabled) ||
                bot.cliHarnessAvailable === false ||
                bot.busy ||
                bot.compacting ||
                Boolean(bot.cliManualControl) ||
                (bot.queuedCount ?? 0) > 0 ||
                !bot.cliHasCompactableHistory,
              onSelect: () => void openCompactBotDialog(bot),
            },
          ]
        : [
            {
              label: 'Compact now…',
              icon: <Minimize2 />,
              disabled: Boolean(degraded) || Boolean(bot.disabled) || bot.busy || bot.compacting || !bot.piSessionFile,
              onSelect: () => void openCompactBotDialog(bot),
            },
          ]),
      {
        label: bot.disabled ? 'Enable bot' : 'Disable bot',
        icon: bot.disabled ? <Play /> : <PauseCircle />,
        disabled: Boolean(degraded),
        onSelect: () => void setBotDisabled(bot.id, !bot.disabled),
      },
      {
        label: 'New conversation…',
        icon: <RotateCcw />,
        danger: true,
        disabled:
          Boolean(degraded) ||
          bot.busy ||
          bot.compacting ||
          Boolean(bot.cliManualControl),
        onSelect: () => void confirmNewConversation(bot),
      },
      {
        label: isSubBot ? 'Edit team member…' : 'Edit bot…',
        icon: <Pencil />,
        disabled: Boolean(degraded),
        onSelect: () => void openEditBotDialog(bot),
      },
      { label: 'Show home folder', icon: <FolderOpen />, onSelect: () => void api.app.showItemInFolder(bot.homeDir) },
      { type: 'separator' },
      {
        label: isSubBot ? 'Delete team member…' : 'Delete bot…',
        icon: <Trash2 />,
        danger: true,
        disabled: Boolean(degraded),
        onSelect: () => void confirmDeleteBot(bot),
      },
    ]
    openContextMenu(event, items)
  }

  const renderBotRow = (row: BotRenderRow<BotSummary>) => {
    const { bot, depth, children, childActivity } = row
    const queuedCount = bot.queuedCount ?? 0
    const preview = bot.disabled
      ? queuedCount > 0
        ? `Disabled · ${queuedCount} queued`
        : 'Disabled'
      : bot.compacting
        ? 'Compacting…'
        : bot.cliManualControl
          ? 'Manual terminal control…'
          : bot.waitingApproval
            ? 'Waiting for approval…'
            : bot.busy
              ? 'Working…'
              : bot.lastMessage || 'No messages yet'
    const timestamp = bot.lastMessageAt ?? bot.createdAt
    const parentName =
      row.parentName !== null
        ? row.parentName
        : bot.parentBotId
          ? (botNameById.get(bot.parentBotId) ?? bot.parentBotId)
          : null
    const isSubBot = bot.parentBotId !== null
    const hasChildren = !isSubBot && children.length > 0
    const isExpanded = hasChildren && Boolean(expandedParentIds[bot.id])
    const subListDomId = hasChildren ? `og-bot-sublist-${bot.id}` : undefined
    const hasCollapsedChildActivity =
      hasChildren &&
      !isExpanded &&
      (childActivity.hasBusy || childActivity.hasWaitingApproval || childActivity.unreadCount > 0)
    const collapsedChildActivityLabel = hasCollapsedChildActivity
      ? formatCollapsedSubBotActivityLabel(childActivity)
      : ''
    const memberCount = bot.team?.memberCount ?? 0
    const activeMemberCount = bot.team?.activeMemberCount ?? 0
    const teamLatestSeq = bot.team?.latestSeq ?? 0
    const teamLastViewedSeq = teamLastViewedSeqById?.[bot.id] ?? 0
    const hasTeamUnseen = !isSubBot && teamLatestSeq > Math.max(2, teamLastViewedSeq)
    const hasTeamActivity = !isSubBot && (activeMemberCount > 0 || hasTeamUnseen)
    const showTeamPill = !isSubBot && (memberCount > 0 || hasTeamActivity)
    const isActiveRow = !skillLibraryOpen && activeBotId === bot.id
    const rowClassName = cx(
      'og-bots__list-item',
      bot.pinned && 'og-bots__list-item--pinned',
      bot.disabled && 'og-bots__list-item--disabled',
      isActiveRow && 'og-bots__list-item--active',
      hasChildren && 'og-bots__list-item--parent',
      isExpanded && 'og-bots__list-item--parent-expanded',
      depth > 0 && 'og-bots__list-item--sub-bot',
      depth > 1 && 'og-bots__list-item--sub-bot-deep',
    )
    const rowProps = {
      className: rowClassName,
      'data-testid': 'bot-row',
      'data-bot-id': bot.id,
      'data-active': isActiveRow ? 'true' : 'false',
      'data-bot-backend': bot.backend ?? 'pi',
      'data-cli-harness': bot.cliHarnessId ?? '',
      'data-parent-bot-id': bot.parentBotId ?? '',
      'data-group-id': bot.groupId ?? '',
      'data-sub-bot': isSubBot ? 'true' : 'false',
      'data-member-count': String(memberCount),
      'data-team-activity': hasTeamActivity ? 'true' : 'false',
      'data-pinned': bot.pinned ? 'true' : 'false',
      'data-disabled': bot.disabled ? 'true' : 'false',
      'data-busy': bot.busy ? 'true' : 'false',
      'data-unread': String(bot.unread),
      'data-queued-count': String(queuedCount),
      draggable: !degraded && !isSubBot,
      onDragStart: !isSubBot ? (event: ReactDragEvent) => handleBotDragStart(event, bot) : undefined,
      onDragEnd: !isSubBot ? clearDragState : undefined,
      onContextMenu: (event: ReactMouseEvent) => openBotContextMenu(event, bot),
    }

    const rowInner = (
      <>
        {hasChildren && (
          <button
            type="button"
            className="og-bots__expand-btn"
            data-testid="bot-row-expand-toggle"
            aria-expanded={isExpanded}
            aria-controls={subListDomId}
            aria-label={`${isExpanded ? 'Collapse' : 'Expand'} ${children.length} ${children.length === 1 ? 'team member' : 'team members'} of ${bot.name}`}
            title={`${isExpanded ? 'Collapse' : 'Expand'} ${children.length} ${children.length === 1 ? 'team member' : 'team members'}`}
            onClick={(event) => {
              event.stopPropagation()
              toggleParentExpanded(bot.id)
            }}
          >
            {isExpanded ? (
              <ChevronDown className="og-bots__expand-chevron" aria-hidden />
            ) : (
              <ChevronRight className="og-bots__expand-chevron" aria-hidden />
            )}
          </button>
        )}
        <button
          type="button"
          className={cx(
            'og-bots__row-btn',
            bot.unread > 0 && 'og-bots__row-btn--unread',
            isActiveRow && 'og-bots__row-btn--active',
          )}
          aria-current={isActiveRow ? 'true' : undefined}
          onClick={() => void openBot(bot.id, { origin: 'list' })}
        >
          <BotAvatar bot={bot} size="md" />
          <span className="og-bots__row-content">
            <span className="og-bots__row-top">
              <span className="og-bots__row-name-wrap">
                {bot.pinned && (
                  <Pin className="og-bots__pin-indicator" aria-label="Pinned" data-testid="bot-pin-indicator" />
                )}
                <span className="og-bots__row-name">{bot.name}</span>
                {bot.disabled && (
                  <span
                    className="og-bots__disabled-badge"
                    data-testid="bot-disabled-badge"
                    title="Bot is disabled — routines are paused and incoming messages are queued until enabled"
                  >
                    <PauseCircle className="og-bots__disabled-badge-icon" aria-hidden />
                    <span>Disabled</span>
                  </span>
                )}
                {bot.adminAccess && (
                  <span
                    className="og-bots__admin-badge"
                    data-testid="bot-admin-badge"
                    title="Admin access granted — can manage profile templates, text-only managed skills, and MCP servers"
                  >
                    <ShieldCheck className="og-bots__admin-badge-icon" aria-hidden />
                    <span>Admin</span>
                  </span>
                )}
                {bot.backend === 'cli-agent' && (
                  <span
                    className={cx(
                      'og-bots__cli-badge',
                      bot.cliHarnessAvailable === false && 'og-bots__cli-badge--unavailable',
                    )}
                    data-testid="bot-cli-badge"
                    title={
                      bot.cliHarnessAvailable === false
                        ? bot.cliHarnessUnavailableReason || 'Antigravity CLI unavailable'
                        : `${cliBotHarnessDisplayName(bot.cliHarnessId)}${bot.cliModel ? ` · ${bot.cliModel}` : ''}`
                    }
                  >
                    <Terminal className="og-bots__cli-badge-icon" aria-hidden />
                    <span>{bot.cliModel || cliBotHarnessDisplayName(bot.cliHarnessId)}</span>
                  </span>
                )}
              </span>
              <span className="og-bots__row-time">{formatSessionRelativeTime(timestamp)}</span>
            </span>
            {parentName && (
              <span className="og-bots__parent-tag" data-testid="bot-parent-badge">
                Team member of {parentName}
              </span>
            )}
            <span className="og-bots__row-bottom">
              <span className={cx('og-bots__row-preview', (bot.busy || bot.waitingApproval) && 'og-bots__row-preview--active')}>
                {preview}
              </span>
              {(showTeamPill || hasCollapsedChildActivity || queuedCount > 0 || (bot.activeTasks?.activeCount ?? 0) > 0 || bot.unread > 0) && (
                <span className="og-bots__row-badges">
                  {(bot.activeTasks?.activeCount ?? 0) > 0 && (
                    <span
                      className={cx(
                        'og-bots__tasks-badge',
                        !bot.busy && 'og-bots__tasks-badge--waiting',
                      )}
                      data-testid="bot-active-tasks-badge"
                      data-active-tasks={String(bot.activeTasks!.activeCount)}
                      data-idle-waiting={!bot.busy ? 'true' : 'false'}
                      title={formatBotActiveTasksTooltip(bot.activeTasks)}
                      aria-label={formatBotActiveTasksTooltip(bot.activeTasks)}
                    >
                      <Hourglass className="og-bots__tasks-badge-icon" aria-hidden />
                      <span>{bot.activeTasks!.activeCount > 99 ? '99+' : bot.activeTasks!.activeCount}</span>
                    </span>
                  )}
                  {showTeamPill && (
                    <span
                      className={cx(
                        'og-bots__team-pill',
                        activeMemberCount > 0 && 'og-bots__team-pill--active',
                        hasTeamUnseen && 'og-bots__team-pill--unseen',
                      )}
                      data-testid="bot-row-team-indicator"
                      data-member-count={String(memberCount)}
                      data-active-members={String(activeMemberCount)}
                      title={
                        bot.team?.latestEventPreview
                          ? `Team (${memberCount} ${memberCount === 1 ? 'team member' : 'team members'}) · ${bot.team.latestEventPreview}`
                          : `Team (${memberCount} ${memberCount === 1 ? 'team member' : 'team members'})`
                      }
                    >
                      <Users className="og-bots__team-pill-icon" aria-hidden />
                      <span>{memberCount > 0 ? `Team (${memberCount})` : 'Team'}</span>
                      {hasTeamActivity && <span className="og-bots__team-activity-dot" aria-hidden />}
                    </span>
                  )}
                  {hasCollapsedChildActivity && (
                    <span
                      className={cx(
                        'og-bots__subbot-activity',
                        childActivity.hasBusy && 'og-bots__subbot-activity--busy',
                        !childActivity.hasBusy && childActivity.hasWaitingApproval && 'og-bots__subbot-activity--waiting',
                      )}
                      data-testid="bot-row-subbot-activity"
                      data-child-unread={String(childActivity.unreadCount)}
                      data-child-busy={childActivity.hasBusy ? 'true' : 'false'}
                      data-child-waiting={childActivity.hasWaitingApproval ? 'true' : 'false'}
                      title={collapsedChildActivityLabel}
                      aria-label={collapsedChildActivityLabel}
                    >
                      {childActivity.hasBusy && (
                        <LoaderCircle
                          className="og-bots__subbot-activity-icon og-chat__spin"
                          data-testid="bot-row-subbot-busy"
                          aria-hidden
                        />
                      )}
                      {!childActivity.hasBusy && childActivity.hasWaitingApproval && (
                        <span
                          className="og-bots__subbot-activity-dot"
                          data-testid="bot-row-subbot-waiting"
                          aria-hidden
                        />
                      )}
                      {childActivity.unreadCount > 0 && (
                        <span
                          className="og-bots__subbot-activity-unread"
                          data-testid="bot-row-subbot-unread"
                        >
                          {childActivity.unreadCount > 99 ? '99+' : childActivity.unreadCount}
                        </span>
                      )}
                    </span>
                  )}
                  {queuedCount > 0 && (
                    <span
                      className={cx(
                        'og-bots__queued-badge',
                        bot.disabled && 'og-bots__queued-badge--paused',
                        !bot.disabled && bot.queueBlockedReason && 'og-bots__queued-badge--blocked',
                      )}
                      data-testid="bot-queued-badge"
                      data-count={String(queuedCount)}
                      data-paused={bot.disabled ? 'true' : 'false'}
                      data-blocked={!bot.disabled && bot.queueBlockedReason ? 'true' : 'false'}
                      title={
                        bot.disabled
                          ? `${queuedCount} queued · Paused while bot is disabled`
                          : bot.queueBlockedReason
                            ? `${queuedCount} queued · ${bot.queueBlockedReason}`
                            : `${queuedCount} queued`
                      }
                      aria-label={bot.disabled ? `${queuedCount} queued (paused)` : `${queuedCount} queued`}
                    >
                      <Clock className="og-bots__queued-badge-icon" aria-hidden />
                      <span>{queuedCount > 99 ? '99+' : queuedCount}</span>
                    </span>
                  )}
                  {bot.unread > 0 && (
                    <span
                      className="og-bots__unread-badge"
                      data-testid="bot-unread-badge"
                      aria-label={`${bot.unread} unread`}
                    >
                      {bot.unread > 99 ? '99+' : bot.unread}
                    </span>
                  )}
                </span>
              )}
            </span>
          </span>
        </button>
        <div className="og-bots__row-hover-actions">
          {!isSubBot && (
            <IconButton
              icon={MessagesSquare}
              label={`Open ${bot.name} team`}
              tip={memberCount > 0 ? `Open team (${memberCount} ${memberCount === 1 ? 'team member' : 'team members'})` : 'Open team'}
              size="sm"
              data-testid="bot-row-team-btn"
              onClick={(event) => {
                event.stopPropagation()
                void openBot(bot.id, { subView: 'team' })
              }}
            />
          )}
          {!isSubBot && (
            <IconButton
              icon={Users}
              label={`Open ${bot.name} members`}
              tip={memberCount > 0 ? `Members (${memberCount} ${memberCount === 1 ? 'team member' : 'team members'})` : 'Open members'}
              size="sm"
              data-testid="bot-row-members-btn"
              onClick={(event) => {
                event.stopPropagation()
                void openBot(bot.id, { subView: 'members' })
              }}
            />
          )}
          {!isSubBot && (
            <IconButton
              icon={bot.pinned ? PinOff : Pin}
              label={bot.pinned ? `Unpin ${bot.name}` : `Pin ${bot.name}`}
              tip={bot.pinned ? 'Unpin from top' : 'Pin to top'}
              size="sm"
              disabled={Boolean(degraded)}
              data-testid="bot-row-pin-btn"
              onClick={(event) => {
                event.stopPropagation()
                void setBotPinned(bot.id, !bot.pinned)
              }}
            />
          )}
          <IconButton
            icon={Pencil}
            label={isSubBot ? `Edit team member ${bot.name}` : `Edit ${bot.name}`}
            tip={isSubBot ? 'Edit team member' : 'Edit bot'}
            size="sm"
            disabled={Boolean(degraded)}
            onClick={(event) => {
              event.stopPropagation()
              void openEditBotDialog(bot)
            }}
          />
          <IconButton
            icon={Trash2}
            label={isSubBot ? `Delete team member ${bot.name}` : `Delete ${bot.name}`}
            tip={isSubBot ? 'Delete team member' : 'Delete bot'}
            size="sm"
            disabled={Boolean(degraded)}
            onClick={(event) => {
              event.stopPropagation()
              void confirmDeleteBot(bot)
            }}
          />
        </div>
      </>
    )

    if (hasChildren) {
      return (
        <li
          key={bot.id}
          className={cx(
            'og-bots__parent-group',
            isExpanded && 'og-bots__parent-group--expanded',
          )}
          data-testid="bot-parent-group"
          data-parent-bot-id={bot.id}
          data-expanded={isExpanded ? 'true' : 'false'}
          data-child-count={String(children.length)}
        >
          <div {...rowProps}>{rowInner}</div>
          {isExpanded && (
            <ul
              id={subListDomId}
              className="og-bots__sublist"
              data-testid="bot-sublist"
              data-parent-bot-id={bot.id}
              aria-label={`Team members of ${bot.name}`}
            >
              {children.map((childRow) => renderBotRow(childRow))}
            </ul>
          )}
        </li>
      )
    }

    return (
      <li key={bot.id} {...rowProps}>
        {rowInner}
      </li>
    )
  }

  const customSections = viewModel.sections.filter((section) => section.kind === 'custom')

  return (
    <div className="og-side og-bots og-bots__list-shell" data-testid="bot-list-view">
      <header className="og-bots__header">
        <span className="og-bots__title">
          <BotMessageSquare className="og-btn__icon" aria-hidden />
          Bots
        </span>
        <div className="og-bots__header-actions">
          <IconButton
            icon={BookMarked}
            label="Skill Library"
            tip="Skill Library"
            size="sm"
            active={skillLibraryOpen}
            aria-pressed={skillLibraryOpen}
            onClick={() => useBots.getState().openSkillLibrary(null)}
            data-testid="bots-open-skill-library"
          />
          <IconButton
            icon={BarChart3}
            label="Bots Dashboard"
            tip="Bots Dashboard"
            size="sm"
            onClick={() => navigateToBotsDashboard()}
            data-testid="bots-open-dashboard"
          />
          <IconButton
            icon={FolderPlus}
            label="New section"
            tip="New section"
            size="sm"
            disabled={Boolean(degraded)}
            onClick={() => void handleCreateSection()}
            data-testid="bot-new-section"
          />
          <Button
            size="sm"
            variant="primary"
            icon={Plus}
            disabled={Boolean(degraded)}
            onClick={() => void openCreateBotDialog()}
            data-testid="bots-new"
          >
            New bot
          </Button>
          <IconButton
            icon={Settings}
            label="AI settings"
            tip="Configure AI providers and models"
            size="sm"
            onClick={() => navigateToPreferences('ai')}
            data-testid="bots-settings"
          />
        </div>
      </header>

      <div className="og-bots__list-body">
        {degraded && (
          <Banner
            tone="danger"
            icon={AlertTriangle}
            testId="bots-degraded-banner"
            className="og-bots__degraded-banner"
            actions={
              <Button size="sm" onClick={() => navigateToActivity()} data-testid="bots-degraded-activity">
                View Activity log
              </Button>
            }
          >
            <div className="og-bots__degraded-title">{degradedTitle}</div>
            <div className="og-bots__degraded-detail">{degraded.message}</div>
            <div className="og-bots__degraded-hint">{degradedHint}</div>
          </Banner>
        )}
        {error && <div className="og-chat__notice og-chat__notice--error">{error}</div>}
        {degraded ? null : !loaded ? (
          <EmptyState title="Loading bots…" />
        ) : bots.length === 0 && groups.length === 0 ? (
          <EmptyState
            title="No bots yet"
            actions={
              <Button variant="primary" size="sm" icon={Plus} onClick={() => void openCreateBotDialog()} data-testid="bots-empty-new">
                New bot
              </Button>
            }
          >
            Create a persistent AI assistant for this profile. Each bot keeps its own About description, home folder, and conversation history.
          </EmptyState>
        ) : viewModel.isFlat ? (
          <ul className="og-bots__list" data-testid="bots-list">
            {viewModel.flatRows.map((row) => renderBotRow(row))}
          </ul>
        ) : (
          <div className="og-bots__sections" data-testid="bots-list">
            {viewModel.sections.map((section) => {
              const isCustom = section.kind === 'custom' && section.group !== null
              const customIndex = isCustom ? customSections.findIndex((s) => s.id === section.id) : -1
              const isRenaming = isCustom && renamingGroupId === section.id
              const listDomId = `og-bot-group-list-${section.id}`
              const isDropTarget = dropTargetSectionId === section.id
              const dropPlacement = groupDropIndicator?.groupId === section.id ? groupDropIndicator.placement : null

              return (
                <section
                  key={section.id}
                  className={cx(
                    'og-bots__group',
                    section.collapsed && 'og-bots__group--collapsed',
                    isDropTarget && 'og-bots__group--drop-target',
                    dropPlacement === 'before' && 'og-bots__group--drop-before',
                    dropPlacement === 'after' && 'og-bots__group--drop-after',
                  )}
                  data-testid="bot-group"
                  data-group-id={section.id}
                  {...(section.builtin ? { 'data-builtin-group': section.builtin } : {})}
                  data-collapsed={section.collapsed ? 'true' : 'false'}
                  data-bot-count={String(section.topLevelCount)}
                  data-drop-target={isDropTarget ? 'true' : 'false'}
                  aria-label={section.name}
                  onDragOver={(event) => handleSectionDragOver(event, section)}
                  onDragLeave={(event) => {
                    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                      if (dropTargetSectionId === section.id) setDropTargetSectionId(null)
                      if (groupDropIndicator?.groupId === section.id) setGroupDropIndicator(null)
                    }
                  }}
                  onDrop={(event) => void handleSectionDrop(event, section)}
                >
                  <div
                    className="og-bots__group-header"
                    data-testid="bot-group-header"
                    onContextMenu={
                      isCustom
                        ? (event) => {
                            event.preventDefault()
                            openContextMenu(event, buildGroupMenuItems(section, customIndex, customSections.length))
                          }
                        : undefined
                    }
                  >
                    {isCustom && (
                      <span
                        className="og-bots__group-drag-handle"
                        data-testid="bot-group-drag-handle"
                        role="button"
                        tabIndex={0}
                        aria-label={`Reorder section ${section.name}`}
                        title="Drag to reorder section"
                        draggable={!degraded && !isRenaming}
                        onDragStart={(event) => handleGroupDragStart(event, section.group!)}
                        onDragEnd={clearDragState}
                        onKeyDown={(event: ReactKeyboardEvent) => {
                          if (degraded) return
                          if (event.key === 'ArrowUp' && customIndex > 0) {
                            event.preventDefault()
                            void handleMoveGroup(section.id, 'up')
                          } else if (event.key === 'ArrowDown' && customIndex < customSections.length - 1) {
                            event.preventDefault()
                            void handleMoveGroup(section.id, 'down')
                          }
                        }}
                      >
                        <GripVertical aria-hidden />
                      </span>
                    )}
                    {isRenaming && section.group ? (
                      <div className="og-bots__group-rename-wrap">
                        <input
                          ref={renameInputRef}
                          type="text"
                          className="og-bots__group-rename-input"
                          data-testid="bot-group-rename-input"
                          aria-label="Rename section"
                          value={renameDraft}
                          maxLength={BOT_GROUP_NAME_MAX_CHARS}
                          onChange={(event) => setRenameDraft(event.target.value)}
                          onBlur={() => void commitInlineRename(section.group!, true)}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') {
                              event.preventDefault()
                              void commitInlineRename(section.group!, false)
                            } else if (event.key === 'Escape') {
                              event.preventDefault()
                              cancelInlineRename()
                            }
                          }}
                        />
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="og-bots__group-toggle"
                        data-testid="bot-group-collapse"
                        aria-expanded={!section.collapsed}
                        aria-controls={listDomId}
                        aria-label={`${section.collapsed ? 'Expand' : 'Collapse'} ${section.name}`}
                        disabled={Boolean(degraded)}
                        onClick={() => void setGroupCollapsed(section.id, !section.collapsed)}
                      >
                        {section.collapsed ? (
                          <ChevronRight className="og-bots__group-chevron" aria-hidden />
                        ) : (
                          <ChevronDown className="og-bots__group-chevron" aria-hidden />
                        )}
                        {section.builtin === BUILTIN_BOT_GROUP_PINNED && (
                          <Pin className="og-bots__group-pin-icon" aria-hidden />
                        )}
                        <span className="og-bots__group-name" data-testid="bot-group-name">
                          {section.name}
                        </span>
                        <span className="og-bots__group-count" data-testid="bot-group-count">
                          {section.topLevelCount}
                        </span>
                        {section.hasBusy && (
                          <span
                            className="og-bots__group-status og-bots__group-status--busy"
                            data-testid="bot-group-busy"
                            aria-label="Working"
                            title="Working"
                          >
                            <LoaderCircle className="og-chat__spin" aria-hidden />
                          </span>
                        )}
                        {!section.hasBusy && section.hasWaitingApproval && (
                          <span
                            className="og-bots__group-status og-bots__group-status--waiting"
                            data-testid="bot-group-waiting"
                            aria-label="Waiting for approval"
                            title="Waiting for approval"
                          />
                        )}
                        {section.unreadCount > 0 && (
                          <span
                            className="og-bots__group-unread"
                            data-testid="bot-group-unread"
                            aria-label={`${section.unreadCount} unread`}
                          >
                            {section.unreadCount > 99 ? '99+' : section.unreadCount}
                          </span>
                        )}
                      </button>
                    )}

                    {isCustom && !isRenaming && (
                      <div className="og-bots__group-actions">
                        <IconButton
                          icon={ArrowUp}
                          label={`Move ${section.name} up`}
                          tip="Move up"
                          size="sm"
                          disabled={Boolean(degraded) || customIndex <= 0}
                          data-testid="bot-group-move-up"
                          onClick={(event) => {
                            event.stopPropagation()
                            void handleMoveGroup(section.id, 'up')
                          }}
                        />
                        <IconButton
                          icon={ArrowDown}
                          label={`Move ${section.name} down`}
                          tip="Move down"
                          size="sm"
                          disabled={Boolean(degraded) || customIndex >= customSections.length - 1}
                          data-testid="bot-group-move-down"
                          onClick={(event) => {
                            event.stopPropagation()
                            void handleMoveGroup(section.id, 'down')
                          }}
                        />
                        <IconButton
                          icon={EllipsisVertical}
                          label={`Section actions for ${section.name}`}
                          tip="Section actions"
                          size="sm"
                          disabled={Boolean(degraded)}
                          data-testid="bot-group-menu"
                          onClick={(event) => {
                            event.stopPropagation()
                            openDropdown(
                              event.currentTarget,
                              buildGroupMenuItems(section, customIndex, customSections.length),
                            )
                          }}
                        />
                      </div>
                    )}
                  </div>

                  {!section.collapsed && (
                    <div id={listDomId} className="og-bots__group-body">
                      {section.rows.length === 0 ? (
                        <div className="og-bots__group-empty" data-testid="bot-group-empty">
                          {section.builtin === BUILTIN_BOT_GROUP_UNGROUPED
                            ? 'No ungrouped bots'
                            : 'Drop a bot here'}
                        </div>
                      ) : (
                        <ul className="og-bots__list og-bots__group-list">
                          {section.rows.map((row) => renderBotRow(row))}
                        </ul>
                      )}
                    </div>
                  )}
                </section>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}

function BotChatView({
  bot,
  isWide,
  onActiveSubViewChange,
}: {
  bot: BotSummary
  isWide: boolean
  onActiveSubViewChange?: (subView: BotSubView) => void
}) {
  const allBots = useBots((state) => state.bots)
  const messageCollapseMaxLines = useApp((state) => state.settings.bots.messageCollapseMaxLines)
  const groups = useBots((state) => state.groups)
  const degraded = useBots((state) => state.degraded)
  const models = useBots((state) => state.models)
  const defaultModel = useBots((state) => state.defaultModel)
  const defaultReasoningEffort = useBots((state) => state.defaultReasoningEffort)
  const transcript = useBots((state) => state.transcripts[bot.id] ?? null)
  const transcriptPagination = useBots((state) => state.transcriptPagination[bot.id] ?? null)
  const botModel = useBots((state) => (bot.id in state.botModels ? state.botModels[bot.id] : bot.resolvedModel))
  const botReasoning = useBots((state) => state.botReasoningEfforts[bot.id])
  const loadingBotId = useBots((state) => state.loadingBotId)
  const pendingQuote = useBots((state) => state.pendingQuotes[bot.id] ?? null)
  const draft = useBots((state) => state.drafts[bot.id] ?? '')
  const storedAttachments = useBots((state) => state.attachmentsByBot[bot.id])
  const attachmentsLoaded = useBots((state) => Boolean(state.attachmentsLoadedByBot[bot.id]))
  const knowledgeLoaded = useBots((state) => Boolean(state.knowledgeLoadedByBot[bot.id]))
  const storedKnowledge = useBots((state) => state.knowledgeByBot[bot.id])
  const routinesLoaded = useBots((state) => Boolean(state.routinesLoadedByBot[bot.id]))
  const storedRoutines = useBots((state) => state.routinesByBot[bot.id])
  const workflowsLoaded = useWorkflows((state) => state.loaded)
  const allWorkflows = useWorkflows((state) => state.workflows)
  const pinnedMessages = useBots((state) => state.pinsByBot[bot.id] ?? EMPTY_PINS)
  const pinsLoaded = useBots((state) => Boolean(state.pinsLoadedByBot[bot.id]))
  const pinsLoading = useBots((state) => Boolean(state.pinsLoadingByBot[bot.id]))
  const pinsError = useBots((state) => state.pinsErrorByBot[bot.id] ?? null)
  const botCounts = useBots((state) => state.countsByBot[bot.id] ?? null)
  const latestPin = useBots((state) => state.latestPinByBot[bot.id] ?? null)
  const referencedAttachments = useBots((state) => state.referencedAttachmentsByBot[bot.id])
  const referencedPins = useBots((state) => state.referencedPinsByBot[bot.id])
  const toolOutputs = useBots((state) => state.toolOutputsByBot[bot.id])
  const conversationClearedAt = useBots((state) => state.conversationClearedAtByBot[bot.id] ?? null)
  const {
    showList,
    openBot,
    loadOlderMessages,
    loadMessagesAround,
    loadLatestMessages,
    sendPrompt,
    steerQueuedMessage,
    removeQueuedMessage,
    abortBot,
    setBotModel,
    setBotReasoningEffort,
    setBotShowThinkingAndTools,
    answerApproval,
    setPendingQuote,
    setDraft,
    loadBotPins,
    setMessagePinned,
    loadToolOutput,
  } = useBots.getState()

  const [highlightState, setHighlightState] = useState<{ id: string; seq: number } | null>(null)
  const highlightedId = highlightState?.id ?? null
  const [activeSubView, setActiveSubView] = useState<BotSubView>('chat')
  const teamLastViewedSeq = useBots((state) => state.teamLastViewedSeqById[bot.id] ?? 0)
  const pendingSubView = useBots((state) => state.pendingSubView)
  const pendingJumpTarget = useBots((state) => state.pendingJumpTarget)
  const { consumePendingSubView, consumePendingJumpTarget } = useBots.getState()
  const [pendingJumpMessageId, setPendingJumpMessageId] = useState<string | null>(null)
  const [pinsPopoverOpen, setPinsPopoverOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchCommittedQuery, setSearchCommittedQuery] = useState('')
  const [searchResults, setSearchResults] = useState<BotMessageSearchHit[]>([])
  const [searchLoading, setSearchLoading] = useState(false)
  const [searchError, setSearchError] = useState<string | null>(null)
  const [searchActiveIndex, setSearchActiveIndex] = useState(0)
  const [imagePreview, setImagePreview] = useState<
    | { kind: 'pending'; key: number }
    | { kind: 'message'; items: ImagePreviewItem[]; index: number }
    | null
  >(null)
  const paneRef = useRef<HTMLDivElement>(null)
  const scrollerRef = useRef<HTMLDivElement>(null)
  const queuedListRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const pinsAnchorRef = useRef<HTMLDivElement>(null)
  const searchSeqRef = useRef(0)
  const jumpSeqRef = useRef(0)
  const highlightSeqRef = useRef(0)
  const highlightTimerRef = useRef<number | null>(null)
  const pendingPrependAnchorRef = useRef<{
    botId: string
    prevPrependSeq: number
    anchorMessageId: string | null
    anchorOffsetBefore: number | null
    scrollHeightBefore: number
    scrollTopBefore: number
  } | null>(null)
  const activeSubViewRef = useRef<BotSubView>('chat')
  activeSubViewRef.current = activeSubView
  useEffect(() => {
    onActiveSubViewChange?.(activeSubView)
  }, [activeSubView, onActiveSubViewChange])
  const prevSubViewRef = useRef<BotSubView>('chat')
  const botIdRef = useRef(bot.id)
  botIdRef.current = bot.id
  const savedScrollRef = useRef<(AutoScrollSnapshot & { botId: string }) | null>(null)
  const {
    pinned,
    isPinned,
    setPinned,
    scheduleScroll,
    scrollToBottom,
    restore: restoreScroll,
    adjustForPrepend,
    adjustScrollByDelta,
    notifyLayoutChange,
    preserveScrollAfterLayout,
    handleScroll,
    handleWheel,
  } = useTranscriptAutoScroll(scrollerRef)

  const switchSubView = useCallback(
    (next: BotSubView | ((prev: BotSubView) => BotSubView)) => {
      const prev = activeSubViewRef.current
      const target = typeof next === 'function' ? next(prev) : next
      if (prev === 'chat' && target !== 'chat') {
        const el = scrollerRef.current
        if (el) {
          savedScrollRef.current = {
            botId: botIdRef.current,
            scrollTop: el.scrollTop,
            pinned: isPinned(),
          }
        }
      }
      if (target === prev) return
      activeSubViewRef.current = target
      setActiveSubView(target)
    },
    [isPinned],
  )

  const isCliBot = bot.backend === 'cli-agent'
  const cliUnavailable = isCliBot && bot.cliHarnessAvailable === false
  const cliUnavailableReason =
    bot.cliHarnessUnavailableReason ||
    `${cliBotHarnessDisplayName(bot.cliHarnessId)} is not installed or unavailable.`
  const effectiveModel = isCliBot ? botModel : (botModel ?? defaultModel)
  const fileAttachments = useFileAttachments({
    scopeKey: bot.id,
    disabled: !effectiveModel || cliUnavailable,
    onDetach: (removedKey, replacementPreviewKey) => {
      setImagePreview((prev) => {
        if (prev?.kind !== 'pending' || prev.key !== removedKey) return prev
        return replacementPreviewKey !== null ? { kind: 'pending', key: replacementPreviewKey } : null
      })
    },
    onClear: () => setImagePreview((prev) => (prev?.kind === 'pending' ? null : prev)),
  })
  const { attached, dropping, pickerRef, pendingPreviewItems, detach } = fileAttachments
  const { liveAttachmentIds, deletedAttachmentIds, attachmentRecordsById } = useMemo(
    () =>
      deriveBotTranscriptAttachments({
        attachmentsLoaded,
        storedAttachments,
        referencedAttachments,
      }),
    [attachmentsLoaded, storedAttachments, referencedAttachments],
  )
  const storedAttachmentCount = attachmentsLoaded
    ? (storedAttachments?.length ?? 0)
    : (botCounts?.attachments ?? 0)
  const storedSkillInclusions = useBots((state) => state.skillInclusionsByBot[bot.id])
  const skillInclusionsLoaded = useBots((state) => Boolean(state.skillInclusionsLoadedByBot[bot.id]))
  const storedKnowledgeCount = knowledgeLoaded
    ? (storedKnowledge?.length ?? 0) +
      (skillInclusionsLoaded ? (storedSkillInclusions ?? []).filter((e) => e.effective).length : 0)
    : (botCounts?.knowledge ?? 0)
  const storedRoutinesCount = routinesLoaded
    ? (storedRoutines?.length ?? 0)
    : (botCounts?.routines ?? 0)
  const storedWorkflowsCount = useMemo(
    () =>
      workflowsLoaded
        ? allWorkflows.filter((wf) => wf.ownerBotId === bot.id).length
        : (botCounts?.workflows ?? 0),
    [workflowsLoaded, allWorkflows, bot.id, botCounts?.workflows],
  )
  const activeTasksCount = bot.activeTasks?.activeCount ?? botCounts?.activeTasks ?? 0
  const pinnedCount = pinsLoaded ? pinnedMessages.length : (botCounts?.pins ?? 0)
  const topPin = pinsLoaded ? (pinnedMessages[0] ?? null) : latestPin

  useEffect(() => {
    savedScrollRef.current = null
    pendingPrependAnchorRef.current = null
    jumpSeqRef.current++
    const requested = consumePendingSubView()
    const initialView =
      requested &&
      ((requested !== 'team' && requested !== 'boards' && requested !== 'members') || bot.parentBotId === null) &&
      (requested !== 'terminal' || bot.backend === 'cli-agent')
        ? requested
        : 'chat'
    activeSubViewRef.current = initialView
    setActiveSubView(initialView)
    setImagePreview(null)
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current)
      highlightTimerRef.current = null
    }
    setHighlightState(null)
    setPendingJumpMessageId(null)
    setPinsPopoverOpen(false)
    setSearchOpen(false)
    setSearchQuery('')
    setSearchCommittedQuery('')
    setSearchResults([])
    setSearchLoading(false)
    setSearchError(null)
    setSearchActiveIndex(0)
  }, [bot.id, bot.parentBotId, consumePendingSubView])

  useEffect(() => {
    if (conversationClearedAt === null) return
    savedScrollRef.current = null
    pendingPrependAnchorRef.current = null
    jumpSeqRef.current++
    setImagePreview(null)
    setHighlightState(null)
    setPendingJumpMessageId(null)
    setPinsPopoverOpen(false)
    setSearchOpen(false)
    setSearchQuery('')
    setSearchCommittedQuery('')
    setSearchResults([])
    setSearchLoading(false)
    setSearchError(null)
    setSearchActiveIndex(0)
  }, [conversationClearedAt])

  useEffect(() => {
    if (!pendingSubView) return
    const requested = consumePendingSubView()
    if (
      requested &&
      ((requested !== 'team' && requested !== 'boards' && requested !== 'members') || bot.parentBotId === null) &&
      (requested !== 'terminal' || bot.backend === 'cli-agent')
    ) {
      switchSubView(requested)
    }
  }, [pendingSubView, bot.parentBotId, consumePendingSubView, switchSubView])

  useEffect(() => {
    if (pinsPopoverOpen && !pinsLoaded && !pinsLoading && !pinsError) {
      void loadBotPins(bot.id)
    }
  }, [bot.id, pinsPopoverOpen, pinsLoaded, pinsLoading, pinsError, loadBotPins])

  useEffect(() => {
    if (activeSubView !== 'chat') {
      setPinsPopoverOpen(false)
      setSearchOpen(false)
    }
  }, [activeSubView])

  useEffect(() => {
    if (!pinsPopoverOpen) return
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target
      if (target instanceof Node && pinsAnchorRef.current?.contains(target)) return
      setPinsPopoverOpen(false)
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setPinsPopoverOpen(false)
      }
    }
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [pinsPopoverOpen])

  useEffect(() => {
    if (!searchOpen) {
      searchSeqRef.current++
      setSearchLoading(false)
      return
    }
    const trimmed = searchQuery.trim()
    if (!trimmed) {
      searchSeqRef.current++
      setSearchLoading(false)
      setSearchCommittedQuery('')
      setSearchResults([])
      setSearchError(null)
      setSearchActiveIndex(0)
      return
    }
    const seq = ++searchSeqRef.current
    setSearchLoading(true)
    setSearchError(null)
    const timer = window.setTimeout(() => {
      void api.bots
        .searchMessages(bot.id, { query: trimmed, limit: 50 })
        .then((hits) => {
          if (searchSeqRef.current !== seq) return
          setSearchResults(hits)
          setSearchCommittedQuery(trimmed)
          setSearchLoading(false)
          setSearchError(null)
          setSearchActiveIndex(0)
        })
        .catch((cause) => {
          if (searchSeqRef.current !== seq) return
          setSearchResults([])
          setSearchCommittedQuery(trimmed)
          setSearchLoading(false)
          setSearchError(errorMessage(cause))
          setSearchActiveIndex(0)
        })
    }, SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [bot.id, searchOpen, searchQuery])

  useEffect(
    () => () => {
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current)
    },
    [],
  )

  const showThinkingAndTools = bot.settings.showThinkingAndTools
  const projectionRef = useRef<{ botId: string; value: IncrementalBotTranscriptProjection | null }>({
    botId: bot.id,
    value: null,
  })
  const transcriptItems = transcript?.items ?? EMPTY_TRANSCRIPT_ITEMS
  const projection = useMemo(() => {
    const prev = projectionRef.current.botId === bot.id ? projectionRef.current.value : null
    const next = projectBotTranscriptIncremental(prev, transcriptItems, showThinkingAndTools, bot.id)
    projectionRef.current = { botId: bot.id, value: next }
    return next
  }, [bot.id, transcriptItems, showThinkingAndTools])
  const visibleItems = projection.entries
  const visibleKeys = projection.keys
  const hiddenCount = projection.hiddenCount
  const transcriptItemById = projection.itemById
  const visibleIndexByMessageId = projection.visibleIndexByMessageId

  const botAvatarSubject = useMemo<BotAvatarSubject>(
    () => ({
      id: bot.id,
      name: bot.name,
      avatarKind: bot.avatarKind,
      avatarColor: bot.avatarColor,
      avatarEmoji: bot.avatarEmoji,
      avatarImageVersion: bot.avatarImageVersion,
    }),
    [bot.id, bot.name, bot.avatarKind, bot.avatarColor, bot.avatarEmoji, bot.avatarImageVersion],
  )
  const originAvatarCacheRef = useRef<Map<string, BotAvatarSubject>>(new Map())
  const { botNameById, originBotAvatarById } = useMemo(() => {
    const dir = buildBotOriginDirectory(allBots, originAvatarCacheRef.current)
    originAvatarCacheRef.current = dir.originBotAvatarById
    return dir
  }, [allBots])
  const pinByMessageId = useMemo(
    () =>
      deriveBotTranscriptPinMap({
        pinsLoaded,
        pinnedMessages,
        referencedPins,
      }),
    [pinsLoaded, pinnedMessages, referencedPins],
  )

  const handleLoadToolOutput = useCallback(
    (messageId: number) => loadToolOutput(bot.id, messageId),
    [bot.id, loadToolOutput],
  )

  const {
    range: virtualRange,
    listRef: virtualListRef,
    observeItem: observeVirtualItem,
    handleVirtualScroll,
    scrollToIndex: scrollVirtualToIndex,
    syncToBottom: syncVirtualToBottom,
    syncToScrollTop: syncVirtualToScrollTop,
    getPrependedHeight,
  } = useTranscriptVirtualizer({
    scopeKey: bot.id,
    keys: visibleKeys,
    scrollerRef,
    isPinned,
    scheduleScroll,
    notifyLayoutChange,
    preserveScrollAfterLayout,
    adjustScrollByDelta,
    gap: 10,
    detachedWindow: Boolean(transcriptPagination?.hasNewer),
    mountKey: activeSubView === 'chat' ? 'chat' : 'other',
    cssVarPrefix: '--og-vlist-bots',
  })

  const prevBotIdForPinRef = useRef(bot.id)
  useLayoutEffect(() => {
    if (prevBotIdForPinRef.current === bot.id) return
    prevBotIdForPinRef.current = bot.id
    setPinned(true)
    scrollToBottom()
    syncVirtualToBottom()
  }, [bot.id, setPinned, syncVirtualToBottom, scrollToBottom])

  const resolveMessageAuthor = useCallback(
    (messageId: number, role: 'user' | 'assistant' | 'system'): string => {
      const item = transcriptItemById.get(String(messageId))
      if (item?.kind === 'outgoing_bot_message') {
        const target = botNameById.get(item.targetBotId) ?? item.targetBotName ?? item.targetBotId
        return `To ${target}`
      }
      if (item?.kind === 'outgoing_cli_agent_message') {
        const target = item.cliAgentName ?? item.cliAgentId
        return `To ${target}`
      }
      if (role === 'assistant') return bot.name
      if (item?.kind === 'user' && item.origin?.kind === 'bot') {
        return botNameById.get(item.origin.botId) ?? item.origin.botName ?? item.origin.botId
      }
      return 'You'
    },
    [bot.name, botNameById, transcriptItemById],
  )

  const handleTogglePin = useCallback(
    (messageId: number, pinned: boolean) => {
      void setMessagePinned(bot.id, messageId, pinned)
    },
    [bot.id, setMessagePinned],
  )

  const openChatSearch = useCallback(() => {
    switchSubView('chat')
    setPinsPopoverOpen(false)
    setSearchOpen(true)
    requestAnimationFrame(() => {
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    })
  }, [switchSubView])

  const closeChatSearch = useCallback(() => {
    setSearchOpen(false)
  }, [])

  const toggleChatSearch = useCallback(() => {
    if (searchOpen) {
      closeChatSearch()
    } else {
      openChatSearch()
    }
  }, [searchOpen, closeChatSearch, openChatSearch])

  const openPinnedPopover = useCallback(() => {
    switchSubView('chat')
    setSearchOpen(false)
    setPinsPopoverOpen(true)
  }, [switchSubView])

  useLayoutEffect(() => {
    const anchor = pendingPrependAnchorRef.current
    if (!anchor || anchor.botId !== bot.id) return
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
  }, [transcriptPagination?.prependSeq, bot.id, adjustForPrepend, adjustScrollByDelta, getPrependedHeight, handleVirtualScroll])

  useLayoutEffect(() => {
    if (pendingPrependAnchorRef.current) return
    if (transcriptPagination?.hasNewer) return
    if (!isPinned()) return
    notifyLayoutChange({ mayHaveClamped: true })
    scheduleScroll()
  }, [transcript, transcriptPagination?.hasNewer, isPinned, notifyLayoutChange, scheduleScroll])

  useLayoutEffect(() => {
    if (transcriptPagination?.hasNewer) return
    if (isPinned()) {
      notifyLayoutChange()
    }
    scheduleScroll({ checkIfUnpinned: true })
  }, [showThinkingAndTools, bot.id, transcriptPagination?.hasNewer, isPinned, notifyLayoutChange, scheduleScroll])

  const syncInputHeight = () => {
    const el = inputRef.current
    if (!el) return
    const style = getComputedStyle(el)
    const borderY = (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.borderBottomWidth) || 0)
    const parsedMax = parseFloat(style.maxHeight)
    const maxHeight = Number.isFinite(parsedMax) ? parsedMax : Number.POSITIVE_INFINITY
    el.style.height = 'auto'
    const contentHeight = el.scrollHeight + borderY
    const nextHeight = Math.min(contentHeight, maxHeight)
    el.style.height = `${nextHeight}px`
    el.style.overflowY = contentHeight > maxHeight + 1 ? 'auto' : 'hidden'
  }

  useLayoutEffect(() => {
    syncInputHeight()
  }, [draft, pendingQuote, attached.length])

  useLayoutEffect(() => {
    const prevSubView = prevSubViewRef.current
    prevSubViewRef.current = activeSubView
    if (prevSubView === 'chat' || activeSubView !== 'chat') return
    const saved = savedScrollRef.current
    savedScrollRef.current = null
    if (pendingJumpMessageId) return
    if (saved && saved.botId === bot.id) {
      if (saved.pinned) {
        restoreScroll({ scrollTop: saved.scrollTop, pinned: saved.pinned })
        syncVirtualToBottom()
      } else {
        syncVirtualToScrollTop(saved.scrollTop)
        restoreScroll({ scrollTop: saved.scrollTop, pinned: saved.pinned })
      }
    } else {
      scrollToBottom()
      syncVirtualToBottom()
    }
  }, [activeSubView, bot.id, pendingJumpMessageId, restoreScroll, scrollToBottom, syncVirtualToBottom, syncVirtualToScrollTop])

  const scrollAndHighlightMessage = useCallback(
    (messageId: string): boolean => {
      const container = scrollerRef.current
      if (!container) return false
      const escaped =
        typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(messageId)
          : messageId.replace(/"/g, '\\"')
      const target =
        container.querySelector<HTMLElement>(`[data-message-id="${escaped}"]`) ??
        container.querySelector<HTMLElement>(`[data-notification-id="${escaped}"]`)
      if (target) {
        setPinned(false)
        target.scrollIntoView({ behavior: 'auto', block: 'center' })
        handleVirtualScroll()
        const resolvedId = target.dataset.messageId || target.dataset.notificationId || messageId
        const nextSeq = ++highlightSeqRef.current
        setHighlightState({ id: resolvedId, seq: nextSeq })
        if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current)
        highlightTimerRef.current = window.setTimeout(() => setHighlightState(null), 1500)
        return true
      }
      const directIdx = visibleIndexByMessageId.get(messageId)
      const virtualIdx =
        directIdx !== undefined
          ? directIdx
          : visibleItems.findIndex(
              ({ item }) => item.kind === 'notification' && item.notificationId === messageId,
            )
      if (virtualIdx !== undefined && virtualIdx >= 0) {
        setPinned(false)
        scrollVirtualToIndex(virtualIdx, { align: 'center' })
      }
      return false
    },
    [setPinned, handleVirtualScroll, visibleIndexByMessageId, visibleItems, scrollVirtualToIndex],
  )

  useLayoutEffect(() => {
    if (!pendingJumpMessageId || activeSubView !== 'chat') return
    const targetId = pendingJumpMessageId
    if (scrollAndHighlightMessage(targetId)) {
      setPendingJumpMessageId(null)
      return
    }
    const frame = requestAnimationFrame(() => {
      if (scrollAndHighlightMessage(targetId)) {
        setPendingJumpMessageId(null)
      } else {
        const currentTranscript = useBots.getState().transcripts[bot.id]
        const hasNotificationMatch = Boolean(
          currentTranscript?.items.some(
            (item) => item.kind === 'notification' && item.notificationId === targetId,
          ),
        )
        if (!transcriptHasMessageId(currentTranscript, targetId) && !hasNotificationMatch) {
          setPendingJumpMessageId(null)
        }
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [
    pendingJumpMessageId,
    activeSubView,
    transcript?.items,
    bot.id,
    virtualRange.startIndex,
    virtualRange.endIndex,
    scrollAndHighlightMessage,
  ])

  useEffect(() => {
    requestAnimationFrame(() => inputRef.current?.focus())
  }, [bot.id])

  const handleQuote = useCallback(
    (quote: MessageQuote) => {
      setPendingQuote(bot.id, quote)
      requestAnimationFrame(() => inputRef.current?.focus())
    },
    [bot.id, setPendingQuote],
  )

  const handleLoadOlder = useCallback(() => {
    const el = scrollerRef.current
    const prevPrependSeq = useBots.getState().transcriptPagination[bot.id]?.prependSeq ?? 0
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
        botId: bot.id,
        prevPrependSeq,
        anchorMessageId: anchorEl?.dataset.messageId ?? null,
        anchorOffsetBefore: anchorEl ? anchorEl.getBoundingClientRect().top - containerRect.top : null,
        scrollHeightBefore: el.scrollHeight,
        scrollTopBefore: el.scrollTop,
      }
    }
    setPinned(false)
    void loadOlderMessages(bot.id).finally(() => {
      const curAnchor = pendingPrependAnchorRef.current
      if (!curAnchor || curAnchor.botId !== bot.id || curAnchor.prevPrependSeq !== prevPrependSeq) return
      const nextSeq = useBots.getState().transcriptPagination[bot.id]?.prependSeq ?? 0
      if (nextSeq <= prevPrependSeq) {
        pendingPrependAnchorRef.current = null
      }
    })
  }, [bot.id, loadOlderMessages, setPinned])

  const handleJumpToLatest = useCallback(() => {
    pendingPrependAnchorRef.current = null
    if (useBots.getState().transcriptPagination[bot.id]?.hasNewer) {
      void loadLatestMessages(bot.id).then((ok) => {
        if (ok && botIdRef.current === bot.id) {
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
  }, [bot.id, loadLatestMessages, scrollToBottom, syncVirtualToBottom])

  const jumpToMessage = useCallback(
    (messageId: string) => {
      if (activeSubViewRef.current === 'chat' && scrollAndHighlightMessage(messageId)) {
        return
      }
      const currentTranscript = useBots.getState().transcripts[bot.id]
      const matchedNotification = currentTranscript?.items.find(
        (item): item is Extract<AgentTranscriptItem, { kind: 'notification' }> =>
          item.kind === 'notification' && item.notificationId === messageId,
      )
      if (transcriptHasMessageId(currentTranscript, messageId) || matchedNotification) {
        setPendingJumpMessageId(matchedNotification?.id || messageId)
        return
      }
      const numericId = parseNumericMessageId(messageId)
      if (numericId === null) return
      const seq = ++jumpSeqRef.current
      pendingPrependAnchorRef.current = null
      setPinned(false)
      void loadMessagesAround(bot.id, numericId).then((loaded) => {
        if (!loaded || jumpSeqRef.current !== seq || botIdRef.current !== bot.id) return
        setPendingJumpMessageId(messageId)
      })
    },
    [bot.id, loadMessagesAround, scrollAndHighlightMessage, setPinned],
  )

  // Handle notification Open source deep-link jumps (messageId or notificationId) once transcript is loaded.
  useEffect(() => {
    if (!pendingJumpTarget || pendingJumpTarget.botId !== bot.id) return
    if (loadingBotId === bot.id) return
    const target = consumePendingJumpTarget(bot.id)
    if (!target) return
    if (activeSubViewRef.current !== 'chat') {
      savedScrollRef.current = null
      switchSubView('chat')
    }
    if (target.messageId) {
      jumpToMessage(target.messageId)
    } else if (target.notificationId) {
      const currentTranscript = useBots.getState().transcripts[bot.id]
      const matched = currentTranscript?.items.find(
        (item): item is Extract<AgentTranscriptItem, { kind: 'notification' }> =>
          item.kind === 'notification' && item.notificationId === target.notificationId,
      )
      jumpToMessage(matched?.id || target.notificationId)
    }
  }, [pendingJumpTarget, bot.id, loadingBotId, consumePendingJumpTarget, switchSubView, jumpToMessage])

  const jumpToMessageFromOverlay = useCallback(
    (messageId: number) => {
      const targetId = String(messageId)
      setPinsPopoverOpen(false)
      setSearchOpen(false)
      if (activeSubViewRef.current !== 'chat') {
        savedScrollRef.current = null
        switchSubView('chat')
      }
      jumpToMessage(targetId)
    },
    [jumpToMessage, switchSubView],
  )

  const openMessageImagePreview = useCallback(
    (items: ImagePreviewItem[], index: number) => setImagePreview({ kind: 'message', items, index }),
    [],
  )

  const handleInspectAttachment = useCallback(() => switchSubView('attachments'), [switchSubView])

  const handleOpenBotFile = useCallback(
    (rel: string) => {
      void api.app.openPath(joinPath(bot.homeDir, rel)).catch((cause) => {
        toast('error', 'Could not open file', errorMessage(cause))
      })
    },
    [bot.homeDir],
  )

  const handleOpenAbsolutePath = useCallback((filePath: string) => {
    void api.app.openPath(filePath).catch((cause) => {
      toast('error', 'Could not open file', errorMessage(cause))
    })
  }, [])

  const openTranscriptContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    const linkItems = consumeLinkContextMenuItems(event, createMarkdownLinkActions(handleOpenBotFile))
    const selected = window.getSelection()?.toString() ?? ''
    const rowEl = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-message-id]') : null
    const messageId = rowEl?.dataset.messageId ?? ''
    const isUser = rowEl?.dataset.testid === 'bot-message-user'
    const isBot = rowEl?.dataset.testid === 'bot-message-assistant'
    const isOutgoing =
      rowEl?.dataset.testid === 'bot-message-outgoing' ||
      rowEl?.dataset.testid === 'bot-message-outgoing-cli'
    const matchedRaw = messageId ? transcriptItemById.get(messageId) : undefined
    const matchedItem =
      matchedRaw &&
      (matchedRaw.kind === 'user' ||
        matchedRaw.kind === 'assistant' ||
        matchedRaw.kind === 'outgoing_bot_message' ||
        matchedRaw.kind === 'outgoing_cli_agent_message')
        ? matchedRaw
        : undefined
    const messageText = matchedItem?.text.trim() ?? ''
    const numericId = parseNumericMessageId(messageId)
    const isPinnable = Boolean(
      numericId &&
        matchedItem &&
        ((isUser && matchedItem.kind === 'user' && matchedItem.origin?.kind !== 'system') ||
          (isBot &&
            matchedItem.kind === 'assistant' &&
            !matchedItem.streaming &&
            (matchedItem.text.trim() || matchedItem.error)) ||
          (isOutgoing &&
            (matchedItem.kind === 'outgoing_bot_message' ||
              matchedItem.kind === 'outgoing_cli_agent_message'))),
    )
    const messageItems: MenuItem[] = []
    if (selected || messageText || isPinnable) {
      messageItems.push({ label: 'Copy', disabled: !selected, onSelect: () => void navigator.clipboard.writeText(selected) })
      if (messageText) {
        messageItems.push({ label: 'Copy message', onSelect: () => void navigator.clipboard.writeText(messageText) })
        if ((isUser || isBot || isOutgoing) && messageId) {
          const botOrigin = matchedItem?.kind === 'user' && matchedItem.origin?.kind === 'bot' ? matchedItem.origin : null
          messageItems.push({
            label: 'Quote message',
            icon: <Reply />,
            onSelect: () =>
              handleQuote(
                botOrigin
                  ? {
                      messageId,
                      author: 'bot',
                      authorBotId: botOrigin.botId,
                      authorBotName: botNameById.get(botOrigin.botId) ?? botOrigin.botName ?? botOrigin.botId,
                      sourceBotId: bot.id,
                      excerpt: makeQuoteExcerpt(messageText),
                    }
                  : isOutgoing
                    ? {
                        messageId,
                        author: 'bot',
                        authorBotId: bot.id,
                        authorBotName: bot.name,
                        sourceBotId: bot.id,
                        excerpt: makeQuoteExcerpt(messageText),
                      }
                    : {
                        messageId,
                        author: isUser ? 'user' : 'bot',
                        excerpt: makeQuoteExcerpt(messageText),
                      },
              ),
          })
        }
      }
      if (isPinnable && numericId !== null) {
        const currentlyPinned = pinByMessageId.has(numericId)
        messageItems.push({
          label: currentlyPinned ? 'Unpin message' : 'Pin message',
          icon: currentlyPinned ? <PinOff /> : <Pin />,
          onSelect: () => handleTogglePin(numericId, !currentlyPinned),
        })
      }
    }
    const items = combineLinkAndMessageMenuItems(linkItems, messageItems)
    if (items.length === 0) return
    openContextMenu(event, items)
  }

  const supportedEfforts = modelReasoningLevels(effectiveModel)
  const activeReasoning = clampReasoningEffort(
    botReasoning ?? bot.reasoningEffort ?? defaultReasoningEffort,
    supportedEfforts,
  )
  const recall = useMessageHistoryRecall({
    transcript,
    scopeKey: bot.id,
    value: draft,
    onAccept: (text) => setDraft(bot.id, text),
    textareaRef: inputRef,
    disabled: !effectiveModel || cliUnavailable,
    includeQueued: false,
  })
  const busy = Boolean(transcript?.busy || bot.busy || bot.compacting)
  const queuedMessages = transcript?.queued ?? []
  useLayoutEffect(() => {
    const el = queuedListRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [queuedMessages.length])
  const activity = activeTranscriptStatusFromProjection(transcript, projection, {
    hideThinkingAndTools: !showThinkingAndTools,
  })
  const imagesUnsupported = Boolean(!isCliBot && effectiveModel && !effectiveModel.images && fileAttachments.hasImages)
  const canSend = Boolean(
    effectiveModel && !cliUnavailable && !recall.isActive && (draft.trim() || attached.length > 0) && !imagesUnsupported,
  )
  const canCompact = isCliBot
    ? Boolean(
        !bot.disabled &&
          !busy &&
          !bot.cliManualControl &&
          !cliUnavailable &&
          (bot.queuedCount ?? 0) === 0 &&
          bot.cliHasCompactableHistory,
      )
    : Boolean(!bot.disabled && !busy && effectiveModel && (bot.piSessionFile || (transcript && transcript.items.length > 0)))
  const canStartNewConversation = Boolean(
    !degraded && !busy && !bot.cliManualControl,
  )
  const paste = fileAttachments.createPasteHandler(inputRef)
  const activePendingPreviewIndex =
    imagePreview?.kind === 'pending'
      ? pendingPreviewItems.findIndex((item) => Number(item.key) === imagePreview.key)
      : -1

  const isRootBot = bot.parentBotId === null
  const isSubBot = !isRootBot
  const subBotEntryOrigin = useBots((state) => state.subBotEntryOrigin)
  const parentBot = isSubBot ? (allBots.find((b) => b.id === bot.parentBotId) ?? null) : null
  const inheritedSectionName = useMemo(() => {
    if (!isSubBot || !parentBot?.groupId) return null
    return groups.find((g) => g.id === parentBot.groupId)?.name ?? null
  }, [isSubBot, parentBot?.groupId, groups])
  const backToMembers = isSubBot && parentBot !== null && subBotEntryOrigin === 'members'
  const handleBackNavigation = useCallback(() => {
    if (backToMembers && parentBot) {
      void openBot(parentBot.id, { subView: 'members' })
      return
    }
    showList()
  }, [backToMembers, parentBot, openBot, showList])
  const handleOpenParentMembers = useCallback(() => {
    if (parentBot) {
      void openBot(parentBot.id, { subView: 'members' })
      return
    }
    showList()
  }, [parentBot, openBot, showList])
  const teamMemberCount = bot.team?.memberCount ?? 0
  const teamActiveMemberCount = bot.team?.activeMemberCount ?? 0
  const teamLatestSeq = bot.team?.latestSeq ?? 0
  const hasTeamActivity =
    isRootBot &&
    activeSubView !== 'team' &&
    (teamActiveMemberCount > 0 || teamLatestSeq > Math.max(2, teamLastViewedSeq))

  const openBotHeaderMenu = (event: ReactMouseEvent<HTMLButtonElement>) => {
    const items: MenuItem[] = [
      {
        label: `Pinned messages (${pinnedCount})`,
        icon: <Pin />,
        onSelect: () => openPinnedPopover(),
      },
      ...(isRootBot
        ? [
            {
              label: teamMemberCount > 0 ? `Team (${teamMemberCount})` : 'Team',
              icon: <MessagesSquare />,
              checked: activeSubView === 'team',
              onSelect: () => switchSubView((prev) => (prev === 'team' ? 'chat' : 'team')),
            },
            {
              label: 'Boards',
              icon: <Kanban />,
              checked: activeSubView === 'boards',
              onSelect: () => switchSubView((prev) => (prev === 'boards' ? 'chat' : 'boards')),
            },
            {
              label: teamMemberCount > 0 ? `Members (${teamMemberCount})` : 'Members',
              icon: <Users />,
              checked: activeSubView === 'members',
              onSelect: () => switchSubView((prev) => (prev === 'members' ? 'chat' : 'members')),
            },
          ]
        : []),
      {
        label: storedAttachmentCount > 0 ? `Attachments (${storedAttachmentCount})` : 'Attachments',
        icon: <Paperclip />,
        checked: activeSubView === 'attachments',
        onSelect: () => switchSubView((prev) => (prev === 'attachments' ? 'chat' : 'attachments')),
      },
      {
        label: storedKnowledgeCount > 0 ? `Knowledge (${storedKnowledgeCount})` : 'Knowledge',
        icon: <BookOpen />,
        checked: activeSubView === 'knowledge',
        onSelect: () => switchSubView((prev) => (prev === 'knowledge' ? 'chat' : 'knowledge')),
      },
      {
        label: storedRoutinesCount > 0 ? `Routines (${storedRoutinesCount})` : 'Routines',
        icon: <CalendarClock />,
        checked: activeSubView === 'routines',
        onSelect: () => switchSubView((prev) => (prev === 'routines' ? 'chat' : 'routines')),
      },
      {
        label: storedWorkflowsCount > 0 ? `Workflows (${storedWorkflowsCount})` : 'Workflows',
        icon: <Workflow />,
        checked: activeSubView === 'workflows',
        onSelect: () => switchSubView((prev) => (prev === 'workflows' ? 'chat' : 'workflows')),
      },
      {
        label: activeTasksCount > 0 ? `Tasks (${activeTasksCount} active)` : 'Tasks',
        icon: <ListTodo />,
        checked: activeSubView === 'tasks',
        onSelect: () => switchSubView((prev) => (prev === 'tasks' ? 'chat' : 'tasks')),
      },
      {
        label: !showThinkingAndTools && hiddenCount > 0 ? `Show thinking & tool calls (${hiddenCount})` : 'Show thinking & tool calls',
        icon: showThinkingAndTools ? <Eye /> : <EyeOff />,
        checked: showThinkingAndTools,
        onSelect: () => void setBotShowThinkingAndTools(bot.id, !showThinkingAndTools),
      },
      { type: 'separator' },
      ...(isCliBot
        ? [
            {
              label: 'Open terminal',
              icon: <Terminal />,
              checked: activeSubView === 'terminal',
              disabled: cliUnavailable,
              onSelect: () => switchSubView((prev) => (prev === 'terminal' ? 'chat' : 'terminal')),
            },
            {
              label: 'Compact conversation',
              icon: <Minimize2 />,
              disabled: !canCompact,
              onSelect: () => void openCompactBotDialog(bot),
            },
          ]
        : [
            {
              label: 'Compact now…',
              icon: <Minimize2 />,
              disabled: !canCompact,
              onSelect: () => void openCompactBotDialog(bot),
            },
          ]),
      {
        label: bot.disabled ? 'Enable bot' : 'Disable bot',
        icon: bot.disabled ? <Play /> : <PauseCircle />,
        disabled: Boolean(degraded),
        onSelect: () => void useBots.getState().setBotDisabled(bot.id, !bot.disabled),
      },
      {
        label: 'New conversation…',
        icon: <RotateCcw />,
        danger: true,
        disabled: !canStartNewConversation,
        onSelect: () => void confirmNewConversation(bot),
      },
      { label: isSubBot ? 'Edit team member…' : 'Edit bot…', icon: <Pencil />, onSelect: () => void openEditBotDialog(bot) },
      { label: 'Show home folder', icon: <FolderOpen />, onSelect: () => void api.app.showItemInFolder(bot.homeDir) },
      { type: 'separator' },
      { label: isSubBot ? 'Delete team member…' : 'Delete bot…', icon: <Trash2 />, danger: true, onSelect: () => void confirmDeleteBot(bot) },
    ]
    openDropdown(event.currentTarget, items)
  }

  const providers = new Map<string, { label: string; models: AgentModelInfo[] }>()
  for (const model of models) {
    const group = providers.get(model.provider) ?? { label: model.providerName || model.provider, models: [] }
    group.models.push(model)
    providers.set(model.provider, group)
  }
  const selectedModelValue = bot.model ? modelRefKey(bot.model) : ''
  const overrideMissingFromList = Boolean(
    bot.model && !models.some((m) => m.provider === bot.model!.provider && m.id === bot.model!.id),
  )

  const handleSend = () => {
    if (!canSend) return
    recall.dismiss()
    const sendScopeVersion = fileAttachments.getScopeVersion()
    const sendingFiles = fileAttachments.takeForSend()
    setImagePreview((prev) => (prev?.kind === 'pending' ? null : prev))
    scrollToBottom()
    syncVirtualToBottom()
    const sentText = draft
    void sendPrompt(
      bot.id,
      sentText,
      sendingFiles.length > 0 ? sendingFiles.map((item) => item.attachment) : undefined,
    ).then((ok) => {
      if (ok) releasePendingAttachments(sendingFiles)
      else fileAttachments.restore(sendingFiles, sendScopeVersion)
    })
  }

  const handlePaneKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return
    if (
      activeSubView === 'chat' &&
      (event.metaKey || event.ctrlKey) &&
      !event.altKey &&
      !event.shiftKey &&
      event.key.toLowerCase() === 'f'
    ) {
      event.preventDefault()
      event.stopPropagation()
      openChatSearch()
      return
    }
    if (event.key === 'Escape') {
      if (searchOpen) {
        event.preventDefault()
        event.stopPropagation()
        closeChatSearch()
        return
      }
      if (pinsPopoverOpen) {
        event.preventDefault()
        event.stopPropagation()
        setPinsPopoverOpen(false)
      }
    }
  }

  // Close active pins popover or chat search bar before closing the Bots window on Cmd/Ctrl+W.
  useEffect(() => {
    if (!pinsPopoverOpen && !searchOpen) return
    const onCloseOverlay = (event: Event) => {
      if (event.defaultPrevented) return
      if (pinsPopoverOpen) {
        event.preventDefault()
        setPinsPopoverOpen(false)
        return
      }
      if (searchOpen) {
        event.preventDefault()
        closeChatSearch()
      }
    }
    window.addEventListener(BOTS_CLOSE_OVERLAY_EVENT, onCloseOverlay)
    return () => window.removeEventListener(BOTS_CLOSE_OVERLAY_EVENT, onCloseOverlay)
  }, [pinsPopoverOpen, searchOpen, closeChatSearch])

  return (
    <div
      ref={paneRef}
      className="og-side og-bots og-bots__chat-shell"
      data-testid="bot-chat-view"
      tabIndex={-1}
      onKeyDown={handlePaneKeyDown}
    >
      <header className="og-bots__header">
        {(backToMembers || !isWide) && (
          <IconButton
            icon={ArrowLeft}
            label={backToMembers && parentBot ? `Back to ${parentBot.name}’s members` : 'Back to bots'}
            tip={backToMembers && parentBot ? `Back to ${parentBot.name}’s members` : 'Back to bots list'}
            size="sm"
            onClick={handleBackNavigation}
            data-testid="bot-back"
          />
        )}
        <BotAvatar bot={bot} size="sm" />
        <span className="og-bots__title" data-testid="bot-chat-title">
          {bot.name}
        </span>
        {bot.disabled && (
          <span
            className="og-bots__disabled-badge og-bots__disabled-badge--header"
            data-testid="bot-disabled-badge"
            title="Bot is disabled — routines are paused and incoming messages are queued until enabled"
          >
            <PauseCircle className="og-bots__disabled-badge-icon" aria-hidden />
            <span>Disabled</span>
          </span>
        )}
        {bot.adminAccess && (
          <span
            className="og-bots__admin-badge og-bots__admin-badge--header"
            data-testid="bot-admin-badge"
            title="Admin access granted — can manage profile templates, text-only managed skills, and MCP servers"
          >
            <ShieldCheck className="og-bots__admin-badge-icon" aria-hidden />
            <span>Admin</span>
          </span>
        )}
        <div className="og-bots__header-actions">
          <IconButton
            icon={EllipsisVertical}
            label="Bot menu"
            tip="Bot actions (compact conversation, edit, delete)"
            size="sm"
            onClick={openBotHeaderMenu}
            data-testid="bot-menu"
          />
          <IconButton
            icon={Pencil}
            label={isSubBot ? 'Edit team member' : 'Edit bot'}
            tip={isSubBot ? 'Edit team member name, about, or model' : 'Edit bot name, about, or model'}
            size="sm"
            onClick={() => void openEditBotDialog(bot)}
            data-testid="bot-edit"
          />
          <IconButton
            icon={FolderOpen}
            label="Show bot home folder"
            tip={`Show home folder\n${bot.homeDir}`}
            size="sm"
            onClick={() => void api.app.showItemInFolder(bot.homeDir)}
            data-testid="bot-open-folder"
          />
          <IconButton
            icon={Trash2}
            label={isSubBot ? 'Delete team member' : 'Delete bot'}
            tip={isSubBot ? 'Delete team member' : 'Delete bot'}
            size="sm"
            onClick={() => void confirmDeleteBot(bot)}
            data-testid="bot-delete"
          />
        </div>
      </header>
      <div className="og-bots__subnav" role="toolbar" aria-label="Bot views and tools">
        <IconButton
          icon={Search}
          label="Search messages"
          tip={platform() === 'darwin' ? 'Search messages (⌘F)' : 'Search messages (Ctrl+F)'}
          size="sm"
          active={searchOpen}
          aria-pressed={searchOpen}
          onClick={toggleChatSearch}
          data-testid="bot-search-toggle"
        />
        {isRootBot && (
          <span className="og-bots__header-team-wrap">
            <IconButton
              icon={MessagesSquare}
              label={teamMemberCount > 0 ? `Team (${teamMemberCount})` : 'Team'}
              tip={
                teamMemberCount > 0
                  ? `Team (${teamMemberCount} ${teamMemberCount === 1 ? 'team member' : 'team members'})`
                  : 'View team'
              }
              size="sm"
              active={activeSubView === 'team'}
              aria-pressed={activeSubView === 'team'}
              onClick={() => switchSubView((prev) => (prev === 'team' ? 'chat' : 'team'))}
              data-testid="bot-team-toggle"
              data-team-activity={hasTeamActivity ? 'true' : 'false'}
            />
            {hasTeamActivity && (
              <span
                className="og-bots__header-team-dot"
                data-testid="bot-team-activity-dot"
                aria-hidden
              />
            )}
          </span>
        )}
        {isRootBot && (
          <IconButton
            icon={Kanban}
            label="Boards"
            tip="View team boards"
            size="sm"
            active={activeSubView === 'boards'}
            aria-pressed={activeSubView === 'boards'}
            onClick={() => switchSubView((prev) => (prev === 'boards' ? 'chat' : 'boards'))}
            data-testid="bot-boards-toggle"
          />
        )}
        {isRootBot && (
          <IconButton
            icon={Users}
            label={teamMemberCount > 0 ? `Members (${teamMemberCount})` : 'Members'}
            tip={
              teamMemberCount > 0
                ? `Members (${teamMemberCount} ${teamMemberCount === 1 ? 'team member' : 'team members'})`
                : 'View team members'
            }
            size="sm"
            active={activeSubView === 'members'}
            aria-pressed={activeSubView === 'members'}
            onClick={() => switchSubView((prev) => (prev === 'members' ? 'chat' : 'members'))}
            data-testid="bot-members-toggle"
          />
        )}
        <IconButton
          icon={Paperclip}
          label={storedAttachmentCount > 0 ? `Attachments (${storedAttachmentCount})` : 'Attachments'}
          tip={storedAttachmentCount > 0 ? `Attachments (${storedAttachmentCount})` : 'View stored attachments'}
          size="sm"
          active={activeSubView === 'attachments'}
          aria-pressed={activeSubView === 'attachments'}
          onClick={() => switchSubView((prev) => (prev === 'attachments' ? 'chat' : 'attachments'))}
          data-testid="bot-attachments-toggle"
        />
        <IconButton
          icon={BookOpen}
          label={storedKnowledgeCount > 0 ? `Knowledge (${storedKnowledgeCount})` : 'Knowledge'}
          tip={storedKnowledgeCount > 0 ? `Knowledge (${storedKnowledgeCount})` : 'View knowledge (rules and skills)'}
          size="sm"
          active={activeSubView === 'knowledge'}
          aria-pressed={activeSubView === 'knowledge'}
          onClick={() => switchSubView((prev) => (prev === 'knowledge' ? 'chat' : 'knowledge'))}
          data-testid="bot-knowledge-toggle"
        />
        <IconButton
          icon={CalendarClock}
          label={storedRoutinesCount > 0 ? `Routines (${storedRoutinesCount})` : 'Routines'}
          tip={storedRoutinesCount > 0 ? `Routines (${storedRoutinesCount})` : 'View scheduled routines'}
          size="sm"
          active={activeSubView === 'routines'}
          aria-pressed={activeSubView === 'routines'}
          onClick={() => switchSubView((prev) => (prev === 'routines' ? 'chat' : 'routines'))}
          data-testid="bot-routines-toggle"
        />
        <IconButton
          icon={Workflow}
          label={storedWorkflowsCount > 0 ? `Workflows (${storedWorkflowsCount})` : 'Workflows'}
          tip={storedWorkflowsCount > 0 ? `Workflows (${storedWorkflowsCount})` : 'View bot workflows'}
          size="sm"
          active={activeSubView === 'workflows'}
          aria-pressed={activeSubView === 'workflows'}
          onClick={() => switchSubView((prev) => (prev === 'workflows' ? 'chat' : 'workflows'))}
          data-testid="bot-workflows-toggle"
        />
        <span className="og-bots__header-tasks-wrap">
          <IconButton
            icon={ListTodo}
            label={activeTasksCount > 0 ? `Tasks (${activeTasksCount} active)` : 'Tasks'}
            tip={
              activeTasksCount > 0
                ? formatBotActiveTasksTooltip(bot.activeTasks) || `Tasks (${activeTasksCount} active)`
                : 'View async waits and background tasks'
            }
            size="sm"
            active={activeSubView === 'tasks'}
            aria-pressed={activeSubView === 'tasks'}
            onClick={() => switchSubView((prev) => (prev === 'tasks' ? 'chat' : 'tasks'))}
            data-testid="bot-tasks-toggle"
            data-active-tasks={String(activeTasksCount)}
          />
          {activeTasksCount > 0 && (
            <span
              className="og-bots__header-tasks-dot"
              data-testid="bot-tasks-active-dot"
              aria-hidden
            />
          )}
        </span>
        <span className="og-bots__subnav-spacer" aria-hidden />
        <IconButton
          icon={showThinkingAndTools ? Eye : EyeOff}
          label="Show thinking & tool calls"
          tip={
            showThinkingAndTools
              ? 'Hide thinking & tool calls'
              : hiddenCount > 0
                ? `Show thinking & tool calls (${hiddenCount} hidden)`
                : 'Show thinking & tool calls'
          }
          size="sm"
          active={showThinkingAndTools}
          aria-pressed={showThinkingAndTools}
          onClick={() => void setBotShowThinkingAndTools(bot.id, !showThinkingAndTools)}
          data-testid="bot-toggle-traces"
        />
      </div>

      {isSubBot && (
        <div
          className="og-bots__subbot-bar"
          data-testid="bot-subbot-banner"
          data-parent-bot-id={bot.parentBotId ?? ''}
        >
          <button
            type="button"
            className="og-bots__subbot-parent-btn"
            data-testid="bot-subbot-parent-badge"
            title={parentBot ? `Back to ${parentBot.name}’s members` : 'Members'}
            onClick={handleOpenParentMembers}
          >
            <Users className="og-bots__subbot-bar-icon" aria-hidden />
            <span>
              Team member of <strong>{parentBot?.name ?? bot.parentBotId}</strong>
            </span>
          </button>
          {inheritedSectionName && (
            <span
              className="og-bots__subbot-section-pill"
              data-testid="bot-subbot-section-badge"
              title="Section inherited from parent bot"
            >
              {inheritedSectionName}
            </span>
          )}
          {(bot.waitingApproval || bot.compacting || bot.cliManualControl || bot.busy || activeTasksCount > 0) && (
            <span
              className={cx(
                'og-bots__subbot-status-pill',
                (bot.waitingApproval || (!bot.busy && activeTasksCount > 0)) && 'og-bots__subbot-status-pill--waiting',
              )}
              data-testid="bot-subbot-status"
              title={!bot.busy && activeTasksCount > 0 ? formatBotActiveTasksTooltip(bot.activeTasks) : undefined}
            >
              {bot.waitingApproval
                ? 'Waiting approval'
                : bot.compacting
                  ? 'Compacting…'
                  : bot.cliManualControl
                    ? 'Manual control'
                    : bot.busy
                      ? 'Working…'
                      : `Waiting (${activeTasksCount} ${activeTasksCount === 1 ? 'task' : 'tasks'})`}
            </span>
          )}
        </div>
      )}

      {bot.disabled && (
        <div
          className="og-bots__disabled-banner"
          role="status"
          data-testid="bot-disabled-banner"
          data-queued-count={String(bot.queuedCount ?? queuedMessages.length)}
        >
          <PauseCircle className="og-bots__disabled-banner-icon" aria-hidden />
          <span className="og-bots__disabled-banner-text">
            This bot is disabled. Routines are paused and incoming messages are queued
            {(bot.queuedCount ?? queuedMessages.length) > 0
              ? ` (${bot.queuedCount ?? queuedMessages.length} queued)`
              : ''}{' '}
            until enabled.
          </span>
          <button
            type="button"
            className="og-bots__disabled-enable-btn"
            disabled={Boolean(degraded)}
            data-testid="bot-disabled-enable-btn"
            onClick={() => void useBots.getState().setBotDisabled(bot.id, false)}
          >
            <Play className="og-bots__disabled-enable-icon" aria-hidden />
            <span>Enable</span>
          </button>
        </div>
      )}

      {isCliBot ? (
        <div
          className="og-chat__controls og-bots__cli-controls"
          data-testid="bot-cli-controls"
          data-cli-harness={bot.cliHarnessId ?? ''}
        >
          <span className="og-bots__cli-pill" data-testid="bot-cli-header-badge">
            <Terminal className="og-bots__cli-badge-icon" aria-hidden />
            <span>{cliBotHarnessDisplayName(bot.cliHarnessId)}</span>
          </span>
          <span className="og-bots__cli-meta" data-testid="bot-cli-model-display">
            Model: {bot.cliModel || 'Default'}
          </span>
          {bot.cliReasoningEffort && (
            <span className="og-bots__cli-meta" data-testid="bot-cli-effort-display">
              Effort: {bot.cliReasoningEffort}
            </span>
          )}
          {(bot.compacting || bot.cliManualControl) && (
            <span
              className={cx(
                'og-bots__cli-status-pill',
                bot.compacting ? 'og-bots__cli-status-pill--compacting' : 'og-bots__cli-status-pill--manual',
              )}
              data-testid="bot-cli-session-state-badge"
            >
              {bot.compacting ? 'Compacting…' : 'Manual control'}
            </span>
          )}
          <div className="og-bots__cli-controls-actions">
            <button
              type="button"
              className={cx('og-bots__cli-edit-btn', activeSubView === 'terminal' && 'og-bots__cli-edit-btn--active')}
              disabled={cliUnavailable}
              onClick={() => switchSubView((prev) => (prev === 'terminal' ? 'chat' : 'terminal'))}
              data-testid="bot-cli-open-terminal"
            >
              <Terminal className="og-bots__cli-badge-icon" aria-hidden />
              <span>{activeSubView === 'terminal' ? 'Back to chat' : 'Open terminal'}</span>
            </button>
            <button
              type="button"
              className="og-bots__cli-edit-btn"
              onClick={() => void openEditBotDialog(bot)}
              data-testid="bot-cli-configure"
            >
              Configure…
            </button>
          </div>
        </div>
      ) : (
        <div className="og-chat__controls">
          <select
            className="og-chat__model"
            aria-label="Bot model"
            data-testid="bot-model"
            value={selectedModelValue}
            disabled={busy || models.length === 0}
            onChange={(event) => {
              const raw = event.target.value
              void setBotModel(bot.id, raw ? parseModelRefKey(raw) : null)
            }}
          >
            <option value="">
              {defaultModel ? `App default (${defaultModel.name})` : 'No model configured'}
            </option>
            {overrideMissingFromList && bot.model && (
              <option value={modelRefKey(bot.model)}>
                {`${bot.model.provider}/${bot.model.id} (unavailable)`}
              </option>
            )}
            {[...providers].map(([providerId, group]) => (
              <optgroup key={providerId} label={group.label}>
                {group.models.map((model) => (
                  <option key={modelRefKey(model)} value={modelRefKey(model)}>
                    {model.name}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>

          {effectiveModel?.reasoning && (
            <select
              className="og-chat__reasoning"
              aria-label="Bot reasoning effort"
              data-testid="bot-reasoning"
              data-tip="Reasoning effort for this bot"
              value={activeReasoning}
              disabled={busy || supportedEfforts.length <= 1}
              onChange={(event) => {
                const next = validReasoningEffort(event.target.value)
                if (next) void setBotReasoningEffort(bot.id, next)
              }}
            >
              {supportedEfforts.map((level) => (
                <option key={level} value={level}>
                  {`Reasoning: ${AI_REASONING_EFFORT_LABELS[level]}`}
                </option>
              ))}
            </select>
          )}
        </div>
      )}

      {cliUnavailable && (
        <div className="og-bots__cli-unavailable-banner" role="alert" data-testid="bot-cli-unavailable-banner">
          <AlertTriangle className="og-bots__cli-icon" aria-hidden />
          <span>{cliUnavailableReason}</span>
        </div>
      )}

      {activeSubView === 'terminal' && isCliBot ? (
        <BotCliTerminalView
          bot={bot}
          onBack={() => switchSubView('chat')}
          onCompact={() => void openCompactBotDialog(bot)}
          onNewConversation={() => void confirmNewConversation(bot)}
        />
      ) : activeSubView === 'team' && isRootBot ? (
        <BotTeamView bot={bot} onBack={() => switchSubView('chat')} />
      ) : activeSubView === 'boards' && isRootBot ? (
        <BotBoardsView bot={bot} onBack={() => switchSubView('chat')} />
      ) : activeSubView === 'members' && isRootBot ? (
        <BotMembersView bot={bot} onBack={() => switchSubView('team')} />
      ) : activeSubView === 'attachments' ? (
        <BotAttachmentsView
          bot={bot}
          onBack={() => switchSubView('chat')}
          onJumpToMessage={(messageId) => jumpToMessageFromOverlay(messageId)}
          onPreviewImage={(item) => setImagePreview({ kind: 'message', items: [item], index: 0 })}
        />
      ) : activeSubView === 'knowledge' ? (
        <BotKnowledgeView
          bot={bot}
          onBack={() => switchSubView('chat')}
          onJumpToMessage={(messageId) => jumpToMessageFromOverlay(messageId)}
          onPreviewImage={(item) => setImagePreview({ kind: 'message', items: [item], index: 0 })}
          onOpenSkillLibrary={(ref) => useBots.getState().openSkillLibrary(ref ?? null)}
        />
      ) : activeSubView === 'routines' ? (
        <BotRoutinesView bot={bot} onBack={() => switchSubView('chat')} />
      ) : activeSubView === 'workflows' ? (
        <BotWorkflowsView bot={bot} onBack={() => switchSubView('chat')} />
      ) : activeSubView === 'tasks' ? (
        <BotTasksView
          bot={bot}
          onBack={() => switchSubView('chat')}
          onJumpToMessage={(messageId) => jumpToMessageFromOverlay(messageId)}
        />
      ) : (
      <div className="og-chat__body">
        {searchOpen && (
          <section className="og-bots__search-panel" aria-label="Search messages" data-testid="bot-search-panel">
            <div className="og-bots__search-bar">
              <Search className="og-bots__search-icon" aria-hidden />
              <input
                ref={searchInputRef}
                type="text"
                className="og-bots__search-input"
                placeholder={`Search messages with ${bot.name}…`}
                aria-label="Search chat messages"
                data-testid="bot-search-input"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    event.stopPropagation()
                    closeChatSearch()
                    return
                  }
                  if (event.key === 'ArrowDown' && searchResults.length > 0) {
                    event.preventDefault()
                    setSearchActiveIndex((prev) => (prev + 1) % searchResults.length)
                    return
                  }
                  if (event.key === 'ArrowUp' && searchResults.length > 0) {
                    event.preventDefault()
                    setSearchActiveIndex((prev) => (prev - 1 + searchResults.length) % searchResults.length)
                    return
                  }
                  if (event.key === 'Enter' && searchResults.length > 0) {
                    event.preventDefault()
                    const target = searchResults[searchActiveIndex] ?? searchResults[0]
                    if (target) jumpToMessageFromOverlay(target.id)
                  }
                }}
              />
              {searchQuery && (
                <button
                  type="button"
                  className="og-bots__search-clear"
                  aria-label="Clear search"
                  data-testid="bot-search-clear"
                  onClick={() => {
                    setSearchQuery('')
                    searchInputRef.current?.focus()
                  }}
                >
                  <X aria-hidden />
                </button>
              )}
              <IconButton
                icon={X}
                label="Close search"
                tip="Close search (Esc)"
                size="sm"
                onClick={closeChatSearch}
                data-testid="bot-search-close"
              />
            </div>

            <div className="og-bots__search-body">
              {!searchQuery.trim() ? (
                <div className="og-bots__search-status" data-testid="bot-search-idle">
                  Type keywords to search persisted messages in this chat.
                </div>
              ) : searchLoading ? (
                <div className="og-bots__search-status" data-testid="bot-search-loading">
                  <LoaderCircle className="og-chat__spin og-bots__search-spinner" aria-hidden />
                  <span>Searching…</span>
                </div>
              ) : searchError ? (
                <div className="og-bots__search-status og-bots__search-status--error" data-testid="bot-search-error">
                  {searchError}
                </div>
              ) : searchCommittedQuery && searchResults.length === 0 ? (
                <div className="og-bots__search-status" data-testid="bot-search-empty">
                  No messages match &ldquo;{searchCommittedQuery}&rdquo;
                </div>
              ) : searchResults.length > 0 ? (
                <ul className="og-bots__search-results" role="listbox" data-testid="bot-search-results">
                  {searchResults.map((hit, index) => {
                    const authorLabel =
                      hit.kind === 'notification'
                        ? `${bot.name} · Notification`
                        : resolveMessageAuthor(hit.id, hit.role)
                    const hitPin = pinByMessageId.get(hit.id)
                    const active = index === searchActiveIndex
                    const parts = highlightSearchExcerpt(hit.excerpt, searchCommittedQuery || searchQuery)
                    return (
                      <li key={hit.id} role="option" aria-selected={active}>
                        <button
                          type="button"
                          className={cx('og-bots__search-result', active && 'og-bots__search-result--active')}
                          data-testid="bot-search-result"
                          data-message-id={String(hit.id)}
                          data-active={active ? 'true' : 'false'}
                          onMouseEnter={() => setSearchActiveIndex(index)}
                          onClick={() => jumpToMessageFromOverlay(hit.id)}
                        >
                          <span className="og-bots__search-result-meta">
                            <span className="og-bots__search-result-author">{authorLabel}</span>
                            <span className="og-bots__search-result-right">
                              {hitPin && (
                                <Pin
                                  className="og-bots__search-result-pin"
                                  aria-label={formatPinAttributionLabel(hitPin.pinnedBy)}
                                  data-testid="bot-search-result-pin"
                                />
                              )}
                              <time className="og-bots__search-result-time">{formatBotMessageTime(hit.at)}</time>
                            </span>
                          </span>
                          <span className="og-bots__search-result-excerpt">
                            {parts.map((part, partIdx) =>
                              part.match ? (
                                <mark key={partIdx} className="og-bots__search-mark">
                                  {part.text}
                                </mark>
                              ) : (
                                <span key={partIdx}>{part.text}</span>
                              ),
                            )}
                          </span>
                        </button>
                      </li>
                    )
                  })}
                </ul>
              ) : null}
            </div>
          </section>
        )}

        {(pinnedCount > 0 || pinsPopoverOpen) && (
          <div ref={pinsAnchorRef} className="og-bots__pinned-anchor">
            {pinnedCount > 0 && (
              <button
                type="button"
                className={cx('og-bots__pinned-bar', pinsPopoverOpen && 'og-bots__pinned-bar--open')}
                aria-expanded={pinsPopoverOpen}
                data-testid="bot-pinned-bar"
                onClick={() => setPinsPopoverOpen((prev) => !prev)}
              >
                <Pin className="og-bots__pinned-bar-icon" aria-hidden />
                <span className="og-bots__pinned-bar-count" data-testid="bot-pinned-count">
                  {pinnedCount}
                </span>
                <span className="og-bots__pinned-bar-excerpt" data-testid="bot-pinned-bar-excerpt">
                  {topPin?.excerpt || 'Pinned message'}
                </span>
                <ChevronDown
                  className={cx('og-bots__pinned-bar-chevron', pinsPopoverOpen && 'og-bots__pinned-bar-chevron--open')}
                  aria-hidden
                />
              </button>
            )}

            {pinsPopoverOpen && (
              <div
                className="og-bots__pinned-popover"
                role="dialog"
                aria-label="Pinned messages"
                data-testid="bot-pinned-popover"
              >
                <div className="og-bots__pinned-popover-head">
                  <span className="og-bots__pinned-popover-title">
                    <Pin className="og-bots__pinned-bar-icon" aria-hidden />
                    Pinned messages ({pinnedCount})
                  </span>
                  <IconButton
                    icon={X}
                    label="Close pinned messages"
                    tip="Close (Esc)"
                    size="sm"
                    onClick={() => setPinsPopoverOpen(false)}
                    data-testid="bot-pinned-popover-close"
                  />
                </div>
                {!pinsLoaded && pinsError ? (
                  <div className="og-bots__pinned-empty og-bots__pinned-empty--error" data-testid="bot-pinned-error">
                    <span>{pinsError}</span>
                    <Button
                      size="sm"
                      variant="ghost"
                      data-testid="bot-pinned-retry"
                      onClick={() => void loadBotPins(bot.id, { force: true })}
                    >
                      Retry
                    </Button>
                  </div>
                ) : !pinsLoaded || (pinsLoading && pinnedMessages.length === 0) ? (
                  <div className="og-bots__pinned-empty" data-testid="bot-pinned-loading">
                    Loading pinned messages…
                  </div>
                ) : pinnedMessages.length === 0 ? (
                  <div className="og-bots__pinned-empty" data-testid="bot-pinned-empty">
                    No pinned messages yet.
                  </div>
                ) : (
                  <ul className="og-bots__pinned-list" data-testid="bot-pinned-list">
                    {pinnedMessages.map((pin) => {
                      const authorLabel = resolveMessageAuthor(pin.messageId, pin.role)
                      const attributionLabel = formatPinAttributionLabel(pin.pinnedBy)
                      return (
                        <li
                          key={pin.messageId}
                          className="og-bots__pinned-item"
                          data-testid="bot-pinned-item"
                          data-message-id={String(pin.messageId)}
                        >
                          <button
                            type="button"
                            className="og-bots__pinned-item-main"
                            data-testid="bot-pinned-item-jump"
                            onClick={() => jumpToMessageFromOverlay(pin.messageId)}
                          >
                            <span className="og-bots__pinned-item-top">
                              <span className="og-bots__pinned-item-author">{authorLabel}</span>
                              <time className="og-bots__pinned-item-time">{formatBotMessageTime(pin.at)}</time>
                            </span>
                            <span className="og-bots__pinned-item-excerpt">{pin.excerpt || '(no text)'}</span>
                            <span
                              className="og-bots__pinned-item-attribution"
                              data-testid="bot-pinned-item-attribution"
                            >
                              {attributionLabel}
                            </span>
                          </button>
                          <IconButton
                            icon={PinOff}
                            label="Unpin message"
                            tip="Unpin message"
                            size="sm"
                            onClick={() => handleTogglePin(pin.messageId, false)}
                            data-testid="bot-pinned-item-unpin"
                          />
                        </li>
                      )
                    })}
                  </ul>
                )}
              </div>
            )}
          </div>
        )}

        <div className="og-chat__transcript-wrap">
          <div
            ref={scrollerRef}
            className="og-chat__transcript og-bots__transcript"
            data-testid="bot-transcript"
            data-loaded-count={String(visibleItems.length)}
            onScroll={() => {
              handleScroll()
              handleVirtualScroll()
            }}
            onWheel={(event) => handleWheel(event.deltaY)}
            onContextMenu={openTranscriptContextMenu}
          >
            {loadingBotId === bot.id && !transcript ? (
              <EmptyState title={`Opening ${bot.name}…`} />
            ) : cliUnavailable && (!transcript || transcript.items.length === 0) ? (
              <EmptyState title={`${cliBotHarnessDisplayName(bot.cliHarnessId)} unavailable`}>
                {cliUnavailableReason}
              </EmptyState>
            ) : !effectiveModel && (!transcript || transcript.items.length === 0) ? (
              <EmptyState
                title="No AI model configured"
                actions={
                  <Button variant="primary" size="sm" onClick={() => navigateToPreferences('ai')} data-testid="bots-configure-ai">
                    Configure AI…
                  </Button>
                }
              >
                Add an AI provider and model in Preferences to start chatting with {bot.name}.
              </EmptyState>
            ) : !transcript || transcript.items.length === 0 ? (
              <div className="og-bots__intro">
                <BotAvatar bot={bot} size="lg" />
                <div className="og-bots__intro-name">{bot.name}</div>
                {bot.parentBotId && (
                  <span className="og-bots__parent-tag" data-testid="bot-intro-parent">
                    Sub-bot of {allBots.find((candidate) => candidate.id === bot.parentBotId)?.name ?? bot.parentBotId}
                  </span>
                )}
                {bot.about.trim() && (
                  <p className="og-bots__intro-about">{bot.about.trim()}</p>
                )}
                {conversationClearedAt !== null && (
                  <p className="og-bots__new-conv-banner" role="status" data-testid="bot-new-conversation-empty-state">
                    New conversation started. Prior chat history and model context were cleared.
                  </p>
                )}
                <p className="og-bots__intro-hint">
                  Send a message to start this conversation. Home folder: <code>{bot.homeDir}</code>
                </p>
              </div>
            ) : null}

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
                {transcriptPagination.error && (
                  <div className="og-bots__load-older-error" role="alert" data-testid="bot-load-older-error">
                    {transcriptPagination.error}
                  </div>
                )}
              </div>
            )}

            {visibleItems.length > 0 && (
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
                <div
                  className="og-vlist__spacer og-vlist__spacer--top"
                  aria-hidden="true"
                />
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
                              currentBotName: bot.name,
                              resolveBotName: (id) => botNameById.get(id),
                            })
                          : undefined
                      const highlighted = Boolean(
                        (item.kind === 'user' ||
                          item.kind === 'assistant' ||
                          item.kind === 'notification' ||
                          item.kind === 'outgoing_bot_message' ||
                          item.kind === 'outgoing_cli_agent_message') &&
                          ((item.id && highlightedId === item.id) ||
                            (item.kind === 'notification' && highlightedId === item.notificationId)),
                      )
                      const numericMessageId =
                        item.kind === 'user' ||
                        item.kind === 'assistant' ||
                        item.kind === 'outgoing_bot_message' ||
                        item.kind === 'outgoing_cli_agent_message'
                          ? parseNumericMessageId(item.id)
                          : null
                      const pin = numericMessageId !== null ? pinByMessageId.get(numericMessageId) : undefined
                      const toolMessageId =
                        item.kind === 'tool' ? parseNumericMessageId(item.messageId) : null
                      const cachedToolOutput =
                        toolMessageId !== null ? toolOutputs?.[toolMessageId] : undefined
                      return (
                        <VirtualTranscriptRow key={itemKey} itemKey={itemKey} observe={observeVirtualItem}>
                          <BotTranscriptItem
                            item={item}
                            showThinking={showThinking}
                            botId={bot.id}
                            botName={bot.name}
                            botAvatar={botAvatarSubject}
                            botHomeDir={bot.homeDir}
                            originBotName={originBotName}
                            originBotAvatar={originBotAvatar}
                            targetBotName={targetBotName}
                            targetBotAvatar={targetBotAvatar}
                            quoteAuthorLabel={quoteAuthorLabel}
                            pin={pin}
                            onTogglePin={handleTogglePin}
                            onQuote={handleQuote}
                            onJumpToMessage={jumpToMessage}
                            onOpenCliSession={navigateToCliSessions}
                            onAnswerApproval={answerApproval}
                            onPreviewImage={openMessageImagePreview}
                            onOpenFile={handleOpenBotFile}
                            onOpenFilePath={handleOpenAbsolutePath}
                            liveAttachmentIds={hasAttachments ? liveAttachmentIds : undefined}
                            deletedAttachmentIds={hasAttachments ? deletedAttachmentIds : undefined}
                            attachmentRecordsById={hasAttachments ? attachmentRecordsById : undefined}
                            onInspectAttachment={hasAttachments ? handleInspectAttachment : undefined}
                            cachedToolOutput={cachedToolOutput}
                            onLoadToolOutput={item.kind === 'tool' ? handleLoadToolOutput : undefined}
                            highlighted={highlighted}
                            highlightSeq={highlighted ? highlightState?.seq : undefined}
                            collapseSessionEpoch={conversationClearedAt}
                            messageCollapseMaxLines={messageCollapseMaxLines}
                          />
                        </VirtualTranscriptRow>
                      )
                    })}
                </div>
                <div
                  className="og-vlist__spacer og-vlist__spacer--bottom"
                  aria-hidden="true"
                />
              </div>
            )}

            {activity ? (
              <TranscriptActivity label={activity.label} since={activity.since} testIdPrefix="bot" />
            ) : bot.compacting ? (
              <TranscriptActivity label="Compacting…" testIdPrefix="bot" />
            ) : null}
          </div>

          {transcriptPagination?.hasNewer ? (
            <div className="og-bots__jump-latest" data-testid="bot-jump-to-latest-banner">
              <span className="og-bots__jump-latest-label">
                {transcriptPagination.liveUpdatesPending
                  ? 'Viewing older messages · New activity'
                  : 'Viewing older messages'}
              </span>
              <button
                type="button"
                className="og-bots__jump-latest-btn"
                data-testid="bot-jump-to-latest-btn"
                disabled={transcriptPagination.loadingLatest}
                aria-busy={transcriptPagination.loadingLatest || undefined}
                onClick={handleJumpToLatest}
              >
                {transcriptPagination.loadingLatest ? (
                  <>
                    <LoaderCircle className="og-chat__spin og-bots__load-older-icon" aria-hidden />
                    <span>Loading…</span>
                  </>
                ) : (
                  <>
                    <ArrowDown className="og-bots__load-older-icon" aria-hidden />
                    <span>Jump to latest</span>
                  </>
                )}
              </button>
            </div>
          ) : !pinned ? (
            <button
              type="button"
              className="og-chat__jump"
              aria-label="Scroll to latest"
              title="Scroll to latest"
              data-testid="bot-scroll-bottom"
              onClick={handleJumpToLatest}
            >
              <ArrowDown className="og-btn__icon" aria-hidden />
            </button>
          ) : null}
        </div>

        {queuedMessages.length > 0 && (
          <section
            className={cx('og-chat__queued', bot.disabled && 'og-chat__queued--paused')}
            aria-label="Queued messages"
            data-testid="bot-queued"
            data-paused={bot.disabled ? 'true' : 'false'}
          >
            <div className="og-chat__queued-head">
              <span className="og-chat__queued-label">
                <Clock className="og-chat__queued-icon" aria-hidden />
                Queued
                <span className="og-chat__queued-count">{queuedMessages.length}</span>
              </span>
              {bot.disabled && (
                <span
                  className="og-chat__queued-paused-pill"
                  data-testid="bot-queued-paused-indicator"
                >
                  <PauseCircle className="og-chat__queued-status-icon" aria-hidden />
                  <span>Paused · bot disabled</span>
                </span>
              )}
            </div>
            <div ref={queuedListRef} className="og-chat__queued-list">
              {queuedMessages.map((item) => {
                const canSteer = !bot.disabled && !isCliBot && (Boolean(transcript?.busy) || bot.busy) && !bot.compacting
                const showSteer = !bot.disabled && !isCliBot && (canSteer || bot.compacting || item.steering) && !item.blockedReason
                const showBlocked = !bot.disabled && Boolean(item.blockedReason)
                return (
                  <div
                    key={item.id}
                    className={cx(
                      'og-chat__queued-item',
                      item.steering && 'og-chat__queued-item--steering',
                      showBlocked && 'og-chat__queued-item--blocked',
                    )}
                    data-testid="bot-queued-item"
                    data-steering={item.steering ? 'true' : 'false'}
                    data-blocked={showBlocked ? 'true' : 'false'}
                    data-paused={bot.disabled ? 'true' : 'false'}
                  >
                    <div className="og-chat__queued-content">
                      <div className="og-chat__queued-meta">
                        <span className="og-chat__queued-origin" data-testid="bot-queued-origin">
                          {formatQueuedOriginLabel(item.origin)}
                        </span>
                        {item.createdAt !== undefined && (
                          <span className="og-chat__queued-age" data-testid="bot-queued-age">
                            {formatSessionRelativeTime(item.createdAt)}
                          </span>
                        )}
                      </div>
                      {item.attachments?.length ? (
                        <Attachments
                          items={item.attachments}
                          botId={bot.id}
                          onPreviewImage={openMessageImagePreview}
                          liveAttachmentIds={liveAttachmentIds}
                          deletedAttachmentIds={deletedAttachmentIds}
                          attachmentRecordsById={attachmentRecordsById}
                          onInspectAttachment={handleInspectAttachment}
                          onOpenFilePath={handleOpenAbsolutePath}
                        />
                      ) : null}
                      {item.text && <div className="og-chat__queued-text selectable">{item.text}</div>}
                      {showBlocked && item.blockedReason && (
                        <div
                          className="og-chat__queued-status og-chat__queued-status--blocked"
                          data-testid="bot-queued-blocked"
                        >
                          <AlertTriangle className="og-chat__queued-status-icon" aria-hidden />
                          <span>{item.blockedReason}</span>
                        </div>
                      )}
                      {!bot.disabled && !item.blockedReason && item.waitingRetry && (
                        <div
                          className="og-chat__queued-status og-chat__queued-status--retry"
                          data-testid="bot-queued-retry"
                        >
                          <Clock className="og-chat__queued-status-icon" aria-hidden />
                          <span>{item.lastError ? `Waiting to retry: ${item.lastError}` : 'Waiting to retry…'}</span>
                        </div>
                      )}
                    </div>
                    <div className="og-chat__queued-actions">
                      {showSteer && (
                        <button
                          type="button"
                          className={cx('og-chat__steer-btn', item.steering && 'og-chat__steer-btn--active')}
                          disabled={item.steering || bot.compacting || !canSteer}
                          data-tip={
                            item.steering
                              ? 'Will steer the bot after the current step'
                              : bot.compacting
                                ? 'Waiting for compaction to finish'
                                : 'Steer the bot with this message now'
                          }
                          data-testid="bot-queued-steer"
                          onClick={() => void steerQueuedMessage(bot.id, item.id)}
                        >
                          {item.steering ? (
                            <LoaderCircle className="og-btn__icon og-chat__spin" aria-hidden />
                          ) : (
                            <CornerDownRight className="og-btn__icon" aria-hidden />
                          )}
                          <span>{item.steering ? 'Steering…' : 'Steer'}</span>
                        </button>
                      )}
                      {!item.steering && (
                        <button
                          type="button"
                          className="og-chat__queued-remove"
                          aria-label="Remove queued message"
                          data-tip="Remove queued message"
                          data-testid="bot-queued-remove"
                          onClick={() => void removeQueuedMessage(bot.id, item.id)}
                        >
                          <X aria-hidden />
                        </button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          </section>
        )}

        <div
          className={cx('og-chat__composer og-bots__composer', dropping && 'og-chat__composer--dropping')}
          data-testid="bot-composer"
          onDragOver={fileAttachments.onDragOver}
          onDragLeave={fileAttachments.onDragLeave}
          onDrop={fileAttachments.onDrop}
        >
          {pendingQuote && (
            <div className="og-bots__composer-quote" data-testid="bot-composer-quote">
              <div className="og-bots__composer-quote-body">
                <span className="og-bots__composer-quote-label">
                  Replying to{' '}
                  {resolveQuoteAuthorLabel(pendingQuote, {
                    currentBotName: bot.name,
                    resolveBotName: (id) => botNameById.get(id),
                  })}
                </span>
                <span className="og-bots__composer-quote-excerpt">{pendingQuote.excerpt}</span>
              </div>
              <IconButton
                icon={X}
                label="Remove quote"
                tip="Remove quote"
                size="sm"
                onClick={() => setPendingQuote(bot.id, null)}
                data-testid="bot-composer-quote-clear"
              />
            </div>
          )}

          {attached.length > 0 && (
            <div className="og-chat__attachments og-chat__attachments--pending" data-testid="bot-attachments">
              {attached.map((item) =>
                item.preview ? (
                  <span
                    key={item.key}
                    className="og-chat__chip og-chat__chip--image og-chat__chip--previewable"
                    title={'path' in item.attachment ? item.attachment.path : item.name}
                  >
                    <button
                      type="button"
                      className="og-chat__chip-preview"
                      aria-label={`Preview ${item.name}`}
                      data-tip={`Preview ${item.name}`}
                      data-testid="bot-attachment-preview"
                      onClick={() => setImagePreview({ kind: 'pending', key: item.key })}
                    >
                      <img className="og-chat__chip-thumb" src={item.preview} alt="" />
                      <span className="og-chat__chip-name">{item.name}</span>
                    </button>
                    <button
                      type="button"
                      className="og-chat__chip-remove"
                      aria-label={`Take off ${item.name}`}
                      onClick={() => detach(item.key)}
                    >
                      <X aria-hidden />
                    </button>
                  </span>
                ) : (
                  <span key={item.key} className="og-chat__chip" title={'path' in item.attachment ? item.attachment.path : item.name}>
                    <FileText className="og-btn__icon" aria-hidden />
                    <span className="og-chat__chip-name">{item.name}</span>
                    <button
                      type="button"
                      className="og-chat__chip-remove"
                      aria-label={`Take off ${item.name}`}
                      onClick={() => detach(item.key)}
                    >
                      <X aria-hidden />
                    </button>
                  </span>
                ),
              )}
            </div>
          )}

          {imagesUnsupported && effectiveModel && (
            <div className="og-chat__composer-note" data-testid="bot-no-images">
              {effectiveModel.name} cannot be given images. Pick a model that can, or take the images off.
            </div>
          )}

          <div className="og-chat__input-wrap">
            <textarea
              ref={inputRef}
              className="og-chat__input"
              rows={2}
              placeholder={
                recall.isActive
                  ? ''
                  : cliUnavailable
                    ? `${cliBotHarnessDisplayName(bot.cliHarnessId)} is unavailable…`
                    : !effectiveModel
                      ? 'Configure an AI model in Preferences to chat…'
                      : busy
                        ? `Queue a follow-up message for ${bot.name}…`
                        : `Message ${bot.name}… (paste or drop files to attach)`
              }
              aria-label={`Message ${bot.name}`}
              data-testid="bot-input"
              disabled={!effectiveModel || cliUnavailable}
              value={draft}
              onChange={(event) => setDraft(bot.id, event.target.value)}
              onBlur={recall.dismiss}
              onPaste={paste}
              onKeyDown={(event) => {
                if (recall.onKeyDown(event)) return
                if (event.key === 'Escape' && pendingQuote) {
                  event.preventDefault()
                  setPendingQuote(bot.id, null)
                  return
                }
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  handleSend()
                }
              }}
            />
            <ChatComposerGhost text={recall.ghostText} testIdPrefix="bot-input" />
          </div>

          <div className="og-chat__composer-actions">
            <input
              ref={pickerRef}
              type="file"
              multiple
              hidden
              data-testid="bot-file-input"
              onChange={fileAttachments.onFileInputChange}
            />
            <div className="og-chat__composer-left">
              <IconButton
                icon={Paperclip}
                label="Attach files"
                tip="Attach images, videos, or documents"
                size="sm"
                disabled={!effectiveModel || cliUnavailable}
                onClick={fileAttachments.openPicker}
                data-testid="bot-attach"
              />
            </div>
            {busy && (
              <Button
                size="sm"
                variant="danger"
                icon={Square}
                onClick={() => void abortBot(bot.id)}
                data-testid="bot-abort"
              >
                Stop
              </Button>
            )}
            <Button
              size="sm"
              variant="primary"
              icon={Send}
              disabled={!canSend}
              onClick={handleSend}
              data-testid="bot-send"
            >
              {busy ? 'Queue' : 'Send'}
            </Button>
          </div>
        </div>
      </div>
      )}
      {imagePreview?.kind === 'pending' && activePendingPreviewIndex >= 0 && (
        <ImagePreviewModal
          items={pendingPreviewItems}
          activeIndex={activePendingPreviewIndex}
          onSelect={(index) => {
            const next = pendingPreviewItems[index]
            if (next) setImagePreview({ kind: 'pending', key: Number(next.key) })
          }}
          onClose={() => setImagePreview(null)}
          onRemove={(item) => detach(Number(item.key))}
        />
      )}
      {imagePreview?.kind === 'message' && (
        <ImagePreviewModal
          items={imagePreview.items}
          activeIndex={imagePreview.index}
          onSelect={(index) => setImagePreview((prev) => (prev?.kind === 'message' ? { ...prev, index } : prev))}
          onClose={() => setImagePreview(null)}
        />
      )}
    </div>
  )
}

/**
 * Full-window responsive Bots workspace.
 * - At >= 768 px (`wide`), renders a resizable bot-list sidebar beside the
 *   active bot chat/sub-view, Skill Library, or empty detail placeholder.
 * - Below 768 px (`narrow`), collapses to a single-column list <-> detail flow.
 */
export function BotsPane({
  onActiveSubViewChange,
}: {
  onActiveSubViewChange?: (subView: BotSubView) => void
} = {}) {
  const bots = useBots((state) => state.bots)
  const activeBotId = useBots((state) => state.activeBotId)
  const skillLibraryOpen = useBots((state) => state.skillLibraryOpen)
  const loaded = useBots((state) => state.loaded)
  const [libraryImagePreview, setLibraryImagePreview] = useState<ImagePreviewItem | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const sidebarRef = useRef<HTMLElement>(null)
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 960,
  )
  const [preferredSidebarWidth, setPreferredSidebarWidth] = useState<number>(() =>
    readStoredSidebarWidthForKey(DESKTOP_BOTS_SIDEBAR_STORAGE_KEY),
  )
  const [isResizingSidebar, setIsResizingSidebar] = useState(false)
  const dragRef = useRef<{ pointerId: number; startX: number; startWidth: number; currentWidth: number } | null>(null)

  useEffect(() => {
    if (!loaded) void useBots.getState().hydrate()
  }, [loaded])

  // Respond strictly to the Bots window's own dimensions.
  useLayoutEffect(() => {
    const readWidth = () => {
      const measured = rootRef.current?.clientWidth || window.innerWidth
      if (measured > 0) setViewportWidth((prev) => (prev === measured ? prev : measured))
    }
    readWidth()
    window.addEventListener('resize', readWidth)
    let observer: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined' && rootRef.current) {
      observer = new ResizeObserver(readWidth)
      observer.observe(rootRef.current)
    }
    return () => {
      window.removeEventListener('resize', readWidth)
      observer?.disconnect()
    }
  }, [])

  const activeBot = activeBotId ? bots.find((bot) => bot.id === activeBotId) ?? null : null
  const layout = deriveBotsWorkspaceLayout({
    viewportWidth,
    activeBotId: activeBot?.id ?? null,
    skillLibraryOpen,
  })
  const isWide = layout.mode === 'wide'
  const sidebarBounds = useMemo(() => getSidebarWidthBounds(viewportWidth), [viewportWidth])
  const renderedSidebarWidth = clampSidebarWidth(preferredSidebarWidth, viewportWidth)

  useLayoutEffect(() => {
    if (!isWide) return
    applySidebarWidthPropertyForVar(DESKTOP_BOTS_SIDEBAR_CSS_VAR, rootRef.current, renderedSidebarWidth)
  }, [isWide, renderedSidebarWidth])

  const handleSidebarResizeStart = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!isWide || event.button !== 0) return
    event.preventDefault()
    const currentWidth = sidebarRef.current?.getBoundingClientRect().width || renderedSidebarWidth
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: currentWidth,
      currentWidth: clampSidebarWidth(currentWidth, viewportWidth),
    }
    setIsResizingSidebar(true)
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // Ignore synthetic events without active pointer capture.
    }
  }

  const handleSidebarResizeMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const nextWidth = clampSidebarWidth(drag.startWidth + (event.clientX - drag.startX), viewportWidth)
    drag.currentWidth = nextWidth
    applySidebarWidthPropertyForVar(DESKTOP_BOTS_SIDEBAR_CSS_VAR, rootRef.current, nextWidth)
    setPreferredSidebarWidth(nextWidth)
  }

  const finishSidebarResize = (event: ReactPointerEvent<HTMLDivElement>, persist: boolean) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    dragRef.current = null
    setIsResizingSidebar(false)
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
    } catch {
      // Ignore release failures.
    }
    if (persist) {
      const saved = writeStoredSidebarWidthForKey(DESKTOP_BOTS_SIDEBAR_STORAGE_KEY, drag.currentWidth)
      setPreferredSidebarWidth(saved)
    }
  }

  const resetSidebarWidth = () => {
    const saved = writeStoredSidebarWidthForKey(DESKTOP_BOTS_SIDEBAR_STORAGE_KEY, BOTS_SIDEBAR_DEFAULT_WIDTH)
    setPreferredSidebarWidth(saved)
  }

  const handleSidebarResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const next = computeKeyboardSidebarWidth(event.key, {
      currentWidth: renderedSidebarWidth,
      viewportWidth,
      shiftKey: event.shiftKey,
    })
    if (next === null) return
    event.preventDefault()
    const saved = writeStoredSidebarWidthForKey(DESKTOP_BOTS_SIDEBAR_STORAGE_KEY, next)
    setPreferredSidebarWidth(saved)
  }

  const detailContent =
    layout.detailKind === 'skill-library' ? (
      <SkillLibraryView
        onBack={() => useBots.getState().closeSkillLibrary()}
        backLabel={isWide ? 'Close' : 'Back to Bots'}
        onPreviewImage={(item) => setLibraryImagePreview(item)}
      />
    ) : layout.detailKind === 'bot' && activeBot ? (
      <BotChatView
        bot={activeBot}
        isWide={isWide}
        onActiveSubViewChange={onActiveSubViewChange}
      />
    ) : (
      <div className="og-bots-window__placeholder" data-testid="bots-empty-detail">
        <BotMessageSquare className="og-bots-window__placeholder-icon" aria-hidden />
        <h2>Select a bot</h2>
        <p>Pick a bot from the list or create a new one to start chatting.</p>
      </div>
    )

  return (
    <div
      ref={rootRef}
      className={cx(
        'og-bots-window',
        isWide ? 'og-bots-window--wide' : 'og-bots-window--narrow',
        layout.detailKind !== 'empty' ? 'og-bots-window--detail-open' : 'og-bots-window--list-open',
        isResizingSidebar && 'og-bots-window--resizing',
      )}
      data-testid="bots-pane"
      data-layout={layout.mode}
    >
      {layout.showSidebar && (
        <aside className="og-bots-window__sidebar" ref={sidebarRef} data-testid="bots-sidebar">
          <BotListView activeBotId={activeBot?.id ?? null} skillLibraryOpen={skillLibraryOpen} />
        </aside>
      )}
      {isWide && (
        <div
          className={cx('og-bots-window__resizer', isResizingSidebar && 'og-bots-window__resizer--dragging')}
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize bot list"
          aria-valuemin={sidebarBounds.min}
          aria-valuemax={sidebarBounds.max}
          aria-valuenow={renderedSidebarWidth}
          title="Drag to resize bot list (double-click to reset)"
          data-testid="bots-sidebar-resizer"
          tabIndex={0}
          onPointerDown={handleSidebarResizeStart}
          onPointerMove={handleSidebarResizeMove}
          onPointerUp={(event) => finishSidebarResize(event, true)}
          onPointerCancel={(event) => finishSidebarResize(event, false)}
          onLostPointerCapture={(event) => finishSidebarResize(event, true)}
          onDoubleClick={resetSidebarWidth}
          onKeyDown={handleSidebarResizeKeyDown}
        />
      )}
      {layout.showDetail && (
        <main className="og-bots-window__main" data-testid="bots-main">
          {detailContent}
        </main>
      )}
      {libraryImagePreview && (
        <ImagePreviewModal
          items={[libraryImagePreview]}
          activeIndex={0}
          onSelect={() => {}}
          onClose={() => setLibraryImagePreview(null)}
        />
      )}
    </div>
  )
}
