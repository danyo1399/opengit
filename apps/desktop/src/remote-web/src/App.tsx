/**
 * Mobile-first Remote Web interface for OpenGit AI Bots.
 * Supports API-key cookie login, responsive list ↔ chat navigation (split pane
 * on wide screens, full-screen stack on mobile), deep-linkable `/b/:botId`
 * routes, live SSE updates, attachments, knowledge, message pinning, and search.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Bell,
  BookOpen,
  BotMessageSquare,
  CalendarClock,
  Camera,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  CornerDownRight,
  Ellipsis,
  EllipsisVertical,
  Eye,
  EyeOff,
  FileText,
  GripVertical,
  Hourglass,
  Kanban,
  KeyRound,
  ListTodo,
  LoaderCircle,
  MessagesSquare,
  Paperclip,
  PauseCircle,
  Pencil,
  Pin,
  PinOff,
  Play,
  Plus,
  RefreshCw,
  Search,
  Send,
  ShieldCheck,
  Square,
  Terminal,
  Trash2,
  Users,
  WifiOff,
  Workflow,
  X,
} from 'lucide-react'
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
  buildNewConversationConfirmationCopy,
  BUILTIN_BOT_GROUP_PINNED,
  BUILTIN_BOT_GROUP_UNGROUPED,
  cliBotHarnessDisplayName,
  formatBotActiveTasksTooltip,
  formatBotMessageTime,
  formatPinAttributionLabel,
  formatQueuedOriginLabel,
  moveBotGroupInOrder,
  reorderBotGroupIds,
  resolveQuoteAuthorLabel,
  transcriptHasMessageId,
  type BotChildActivitySummary,
  type BotGroup,
  type BotKnowledgeItem,
  type BotMessagePin,
  type BotMessageSearchHit,
  type BotRenderRow,
  type BotRenderSection,
} from '@shared/bots'
import type {
  RemoteWebAttachmentRecord,
  RemoteWebBotSummary,
  RemoteWebUploadedAttachment,
} from '@shared/remoteWeb'
import {
  clampReasoningEffort,
  modelReasoningLevels,
  modelRefKey,
  parseModelRefKey,
  validReasoningEffort,
} from '@shared/settings'
import { ChatComposerGhost } from '@renderer/components/chat/ChatComposerGhost'
import { useMessageHistoryRecall } from '@renderer/components/chat/useMessageHistoryRecall'
import { useTranscriptAutoScroll, type AutoScrollSnapshot } from '@renderer/components/chat/useTranscriptAutoScroll'
import { useTranscriptVirtualizer, VirtualTranscriptRow } from '@renderer/components/chat/useTranscriptVirtualizer'
import { cx } from '@renderer/util/cx'
import { remoteApi, remoteErrorMessage } from './api'
import { AttachmentsSubView } from './components/AttachmentsSubView'
import { BotOverflowSheet } from './components/BotOverflowSheet'
import { BotRowActionMenu } from './components/BotRowActionMenu'
import { MembersSubView } from './components/MembersSubView'
import { BoardsSubView } from './components/BoardsSubView'
import { TeamSubView } from './components/TeamSubView'
import { BotFormDialog, CompactDialog, ConfirmDialog, ImageLightbox } from './components/Dialogs'
import { KnowledgeSubView } from './components/KnowledgeSubView'
import { SkillLibrarySubView } from './components/SkillLibrarySubView'
import { PushNotificationSheet } from './components/PushNotificationSheet'
import { RoutinesSubView } from './components/RoutinesSubView'
import { TasksSubView } from './components/TasksSubView'
import { WorkflowsSubView } from './components/WorkflowsSubView'
import { WorkspaceAppMenu } from './components/WorkspaceAppMenu'
import {
  BotAvatar,
  MessageAttachments,
  TranscriptActivityRow,
  TranscriptBubble,
  highlightSearchExcerpt,
  parseNumericMessageId,
  type RemoteBotAvatarSubject,
  type RemoteImagePreviewItem,
} from './components/TranscriptView'
import { applyDocumentTheme, resolveEffectiveTheme, useRemoteBots } from './store'
import { isDefaultZoom, zoomPercentToFactor } from './displayZoom'
import { applyMessageCollapseMaxHeightCssVar } from '@shared/messageCollapse'
import {
  formatReasoningOptionLabel,
  isChatHeaderCollapsed,
  resolveBotHeaderActivity,
  type RemoteBotSubView,
} from './chatHeader'
import { formatBotRowFullTimestamp, formatCompactRelativeTime } from './sidebarTime'
import {
  applyKeyboardViewportState,
  createComposerActionPressTracker,
  evaluateKeyboardViewport,
  getComposerEnterKeyHint,
  isEditableElement,
  isEnabledComposerActionElement,
  isMobileComposerPlatform,
  reconcileKeyboardViewportDecision,
  REMOTE_COMPOSER_ACTION_ATTR,
  resolveComposerKeyDown,
  shouldPreserveFocusOnComposerPress,
  type KeyboardViewportTransitionState,
} from './mobileComposer'
import { usePwaInstall } from './pwa'
import {
  SW_OPEN_BOT_CHAT_MESSAGE,
  SW_OPEN_NOTIFICATION_MESSAGE,
  SW_PUSH_SUBSCRIPTION_CHANGED_MESSAGE,
} from './swPush'
import { NotificationsView } from './components/NotificationsView'
import {
  applySidebarWidthProperty,
  clampSidebarWidth,
  computeKeyboardSidebarWidth,
  getSidebarWidthBounds,
  readStoredSidebarWidth,
  REMOTE_SIDEBAR_DEFAULT_WIDTH,
  REMOTE_SIDEBAR_DESKTOP_MIN_VIEWPORT,
  writeStoredSidebarWidth,
} from './sidebarWidth'

const EMPTY_PINS: BotMessagePin[] = []
const EMPTY_TRANSCRIPT_ITEMS: readonly AgentTranscriptItem[] = []
const SEARCH_DEBOUNCE_MS = 200

interface PendingUpload {
  upload: RemoteWebUploadedAttachment
  previewUrl?: string
}

interface ConfirmState {
  title: string
  description: string
  body?: ReactNode
  confirmLabel: string
  danger?: boolean
  onConfirm: () => Promise<void> | void
}

function readIsDesktopSplitPane(): boolean {
  if (typeof window === 'undefined') return true
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia(`(min-width: ${REMOTE_SIDEBAR_DESKTOP_MIN_VIEWPORT}px)`).matches
  }
  return window.innerWidth >= REMOTE_SIDEBAR_DESKTOP_MIN_VIEWPORT
}

function readIsMobileOrTouchViewport(): boolean {
  if (typeof window === 'undefined') return false
  if (window.innerWidth < REMOTE_SIDEBAR_DESKTOP_MIN_VIEWPORT) return true
  if (typeof window.matchMedia === 'function') {
    if (window.matchMedia('(pointer: coarse)').matches) return true
    if (window.matchMedia('(hover: none) and (max-width: 1024px)').matches) return true
    if (window.matchMedia('(max-width: 960px) and (max-height: 500px)').matches) return true
  }
  return false
}

const composerActionAttrProps = {
  [REMOTE_COMPOSER_ACTION_ATTR]: 'true',
} as const

const composerActionFocusProps = {
  ...composerActionAttrProps,
  onPointerDown: (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (
      shouldPreserveFocusOnComposerPress({
        disabled: event.currentTarget.disabled,
        button: event.button,
        isPrimary: event.isPrimary,
      })
    ) {
      event.preventDefault()
    }
  },
  onMouseDown: (event: ReactMouseEvent<HTMLButtonElement>) => {
    if (
      shouldPreserveFocusOnComposerPress({
        disabled: event.currentTarget.disabled,
        button: event.button,
      })
    ) {
      event.preventDefault()
    }
  },
} as const

function useKeyboardViewportSync(): void {
  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return

    const baseline = { width: window.innerWidth, height: null as number | null }
    let lastDecision: KeyboardViewportTransitionState | null = null
    let focusOutFrame: number | null = null

    const sync = () => {
      const innerWidth = window.innerWidth
      const innerHeight = window.innerHeight
      if (baseline.width !== innerWidth) {
        baseline.width = innerWidth
        baseline.height = null
      }
      const vv = window.visualViewport
      const visualViewportHeight = vv ? vv.height : innerHeight
      const visualViewportScale = vv ? vv.scale : 1
      const evaluated = evaluateKeyboardViewport({
        innerWidth,
        innerHeight,
        visualViewportHeight,
        visualViewportScale,
        hasEditableFocus: isEditableElement(document.activeElement as Element | null),
        isMobileOrTouch: readIsMobileOrTouchViewport(),
        baselineHeight: baseline.height,
      })
      const decision = reconcileKeyboardViewportDecision(lastDecision, evaluated, {
        deferKeyboardClose: pressTracker.isActive(),
        viewportWidth: innerWidth,
      })
      baseline.height = decision.nextBaselineHeight
      lastDecision = {
        keyboardOpen: decision.keyboardOpen,
        viewportHeightPx: decision.viewportHeightPx,
        viewportWidth: innerWidth,
      }
      applyKeyboardViewportState(decision)
      if (
        !pressTracker.isActive() &&
        decision.keyboardOpen &&
        decision.viewportHeightPx !== null &&
        window.scrollY !== 0
      ) {
        if (typeof window.scrollTo === 'function') {
          window.scrollTo(0, 0)
        }
      }
    }

    const pressTracker = createComposerActionPressTracker({
      onRelease: sync,
    })

    const onPressStart = (event: Event) => {
      if (!isEnabledComposerActionElement(event.target)) return
      if (typeof PointerEvent !== 'undefined' && event instanceof PointerEvent) {
        if (
          !shouldPreserveFocusOnComposerPress({
            button: event.button,
            isPrimary: event.isPrimary,
          })
        ) {
          return
        }
      } else if (typeof MouseEvent !== 'undefined' && event instanceof MouseEvent) {
        if (!shouldPreserveFocusOnComposerPress({ button: event.button })) {
          return
        }
      }
      pressTracker.startPress()
    }

    const onPressRelease = () => {
      pressTracker.releasePress()
    }

    const onPressCancel = () => {
      pressTracker.cancelPress()
    }

    const onDocumentClick = () => {
      if (pressTracker.isActive()) {
        pressTracker.completeClick()
      }
    }

    const onFocusOut = () => {
      if (focusOutFrame !== null) cancelAnimationFrame(focusOutFrame)
      focusOutFrame = requestAnimationFrame(() => {
        focusOutFrame = null
        sync()
      })
    }

    sync()

    const vv = window.visualViewport
    vv?.addEventListener('resize', sync)
    vv?.addEventListener('scroll', sync)
    window.addEventListener('resize', sync)
    window.addEventListener('orientationchange', sync)
    document.addEventListener('focusin', sync)
    document.addEventListener('focusout', onFocusOut)
    document.addEventListener('pointerdown', onPressStart, true)
    document.addEventListener('touchstart', onPressStart, { capture: true, passive: true })
    document.addEventListener('mousedown', onPressStart, true)
    document.addEventListener('pointerup', onPressRelease, true)
    document.addEventListener('touchend', onPressRelease, { capture: true, passive: true })
    document.addEventListener('mouseup', onPressRelease, true)
    document.addEventListener('pointercancel', onPressCancel, true)
    document.addEventListener('touchcancel', onPressCancel, { capture: true, passive: true })
    document.addEventListener('click', onDocumentClick)

    return () => {
      if (focusOutFrame !== null) cancelAnimationFrame(focusOutFrame)
      pressTracker.dispose()
      vv?.removeEventListener('resize', sync)
      vv?.removeEventListener('scroll', sync)
      window.removeEventListener('resize', sync)
      window.removeEventListener('orientationchange', sync)
      document.removeEventListener('focusin', sync)
      document.removeEventListener('focusout', onFocusOut)
      document.removeEventListener('pointerdown', onPressStart, true)
      document.removeEventListener('touchstart', onPressStart, true)
      document.removeEventListener('mousedown', onPressStart, true)
      document.removeEventListener('pointerup', onPressRelease, true)
      document.removeEventListener('touchend', onPressRelease, true)
      document.removeEventListener('mouseup', onPressRelease, true)
      document.removeEventListener('pointercancel', onPressCancel, true)
      document.removeEventListener('touchcancel', onPressCancel, true)
      document.removeEventListener('click', onDocumentClick)
      applyKeyboardViewportState({ keyboardOpen: false, viewportHeightPx: null })
    }
  }, [])
}

function useIsDesktopSplitPane(): boolean {
  const [isDesktop, setIsDesktop] = useState<boolean>(readIsDesktopSplitPane)

  useEffect(() => {
    if (typeof window === 'undefined') return
    if (typeof window.matchMedia === 'function') {
      const media = window.matchMedia(`(min-width: ${REMOTE_SIDEBAR_DESKTOP_MIN_VIEWPORT}px)`)
      const sync = () => setIsDesktop(media.matches)
      sync()
      media.addEventListener?.('change', sync)
      return () => media.removeEventListener?.('change', sync)
    }
    const onResize = () => setIsDesktop(window.innerWidth >= REMOTE_SIDEBAR_DESKTOP_MIN_VIEWPORT)
    onResize()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  return isDesktop
}

function MoveBotSectionSheet({
  bot,
  groups,
  degraded,
  onSelectGroup,
  onClose,
}: {
  bot: RemoteWebBotSummary
  groups: readonly BotGroup[]
  degraded: boolean
  onSelectGroup: (groupId: string | null) => void
  onClose: () => void
}) {
  const sheetRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    sheetRef.current?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      if (previousFocus && document.contains(previousFocus)) {
        previousFocus.focus()
      }
    }
  }, [onClose])

  return (
    <div
      className="rw-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`Move ${bot.name} to section`}
      data-testid="bot-move-section-sheet"
      onClick={onClose}
    >
      <div ref={sheetRef} className="rw-sheet" tabIndex={-1} onClick={(e) => e.stopPropagation()}>
        <div className="rw-sheet__head">
          <h2>Move “{bot.name}”</h2>
          <button type="button" className="rw-icon-btn" aria-label="Close move to section" onClick={onClose}>
            <X className="rw-icon" aria-hidden />
          </button>
        </div>
        <div className="rw-sheet__body rw-menu-list">
          {bot.pinned && (
            <div className="rw-banner rw-banner--info">
              <span>Pinned bots stay in Pinned until unpinned; moving updates their assigned section.</span>
            </div>
          )}
          {groups.length === 0 && (
            <div className="rw-banner rw-banner--info">
              <span>No custom sections yet. Create a section from the Bots list to organize bots.</span>
            </div>
          )}
          {groups.map((group) => {
            const isCurrent = bot.groupId === group.id
            return (
              <button
                key={group.id}
                type="button"
                className="rw-menu-item"
                disabled={degraded || isCurrent}
                aria-current={isCurrent ? 'true' : undefined}
                data-testid="bot-move-section-option"
                data-target-group-id={group.id}
                onClick={() => {
                  onClose()
                  onSelectGroup(group.id)
                }}
              >
                <Check className={cx('rw-icon', !isCurrent && 'rw-icon--hidden')} aria-hidden />
                <span>{group.name}</span>
              </button>
            )
          })}
          {groups.length > 0 && <hr className="rw-menu-sep" />}
          <button
            type="button"
            className="rw-menu-item"
            disabled={degraded || bot.groupId === null}
            aria-current={bot.groupId === null ? 'true' : undefined}
            data-testid="bot-move-section-option"
            data-target-group-id={BUILTIN_BOT_GROUP_UNGROUPED}
            onClick={() => {
              onClose()
              onSelectGroup(null)
            }}
          >
            <Check className={cx('rw-icon', bot.groupId !== null && 'rw-icon--hidden')} aria-hidden />
            <span>Ungrouped</span>
          </button>
        </div>
      </div>
    </div>
  )
}

function OfflineScreen() {
  const retryingBootstrap = useRemoteBots((state) => state.retryingBootstrap)
  const retryBootstrap = useRemoteBots((state) => state.retryBootstrap)

  useEffect(() => {
    const onOnline = () => {
      void retryBootstrap()
    }
    window.addEventListener('online', onOnline)
    const timer = window.setInterval(() => {
      if (typeof navigator === 'undefined' || navigator.onLine !== false) {
        void retryBootstrap()
      }
    }, 15_000)
    return () => {
      window.removeEventListener('online', onOnline)
      window.clearInterval(timer)
    }
  }, [retryBootstrap])

  return (
    <main className="rw-login" data-testid="remote-offline-screen">
      <div className="rw-login__card rw-offline__card">
        <div className="rw-login__brand">
          <span className="rw-login__logo rw-offline__logo" aria-hidden>
            <WifiOff className="rw-icon-lg" />
          </span>
          <div>
            <h1>Can&apos;t reach OpenGit desktop</h1>
            <p>{retryingBootstrap ? 'Reconnecting…' : 'Desktop server unavailable'}</p>
          </div>
        </div>

        <p className="rw-offline__copy">
          Make sure OpenGit is running on your computer with Remote Access enabled, and check your network or tunnel
          connection.
        </p>

        {retryingBootstrap && (
          <div className="rw-banner rw-banner--info" role="status" data-testid="remote-offline-reconnecting">
            <LoaderCircle className="rw-icon rw-spin" aria-hidden />
            <span>Reconnecting…</span>
          </div>
        )}

        <button
          type="button"
          className="rw-btn rw-btn--primary rw-btn--full rw-btn--lg"
          disabled={retryingBootstrap}
          data-testid="remote-offline-retry"
          onClick={() => void retryBootstrap()}
        >
          {retryingBootstrap ? (
            <>
              <LoaderCircle className="rw-icon rw-spin" aria-hidden />
              <span>Reconnecting…</span>
            </>
          ) : (
            <>
              <RefreshCw className="rw-icon" aria-hidden />
              <span>Retry</span>
            </>
          )}
        </button>
      </div>
    </main>
  )
}

function LoginScreen() {
  const apiKeyConfigured = useRemoteBots((state) => state.apiKeyConfigured)
  const sessionNotice = useRemoteBots((state) => state.sessionNotice)
  const login = useRemoteBots((state) => state.login)

  const [apiKey, setApiKey] = useState('')
  const [showKey, setShowKey] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [retryCountdown, setRetryCountdown] = useState(0)

  useEffect(() => {
    if (retryCountdown <= 0) return
    const timer = window.setInterval(() => {
      setRetryCountdown((prev) => (prev <= 1 ? 0 : prev - 1))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [retryCountdown])

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    const trimmed = apiKey.trim()
    if (!trimmed) {
      setError('Enter your Remote Access API key.')
      return
    }
    setSubmitting(true)
    setError(null)
    const result = await login(trimmed)
    setSubmitting(false)
    if (!result.ok) {
      setError(result.error ?? 'Sign in failed.')
      if (result.retryAfterSeconds && result.retryAfterSeconds > 0) {
        setRetryCountdown(result.retryAfterSeconds)
      }
      return
    }
    setApiKey('')
  }

  return (
    <main className="rw-login" data-testid="remote-login-screen">
      <form className="rw-login__card" onSubmit={(e) => void handleSubmit(e)}>
        <div className="rw-login__brand">
          <span className="rw-login__logo" aria-hidden>
            <BotMessageSquare className="rw-icon-lg" />
          </span>
          <div>
            <h1>OpenGit Bots</h1>
            <p>Remote Access</p>
          </div>
        </div>

        {sessionNotice && (
          <div className="rw-banner rw-banner--info" role="status" data-testid="remote-session-notice">
            {sessionNotice}
          </div>
        )}

        {!apiKeyConfigured && (
          <div className="rw-banner rw-banner--warn" role="status" data-testid="remote-no-key-banner">
            No API key is configured on the desktop app yet. Generate one in OpenGit Preferences › Remote Access.
          </div>
        )}

        <label className="rw-field">
          <span className="rw-field__label">API key</span>
          <div className="rw-password-wrap">
            <KeyRound className="rw-icon rw-password-wrap__icon" aria-hidden />
            <input
              type={showKey ? 'text' : 'password'}
              className="rw-input rw-password-wrap__input"
              data-testid="remote-login-key"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder="Paste your profile API key…"
              autoComplete="current-password"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              autoFocus
              disabled={submitting || retryCountdown > 0}
            />
            <button
              type="button"
              className="rw-icon-btn"
              aria-label={showKey ? 'Hide API key' : 'Show API key'}
              onClick={() => setShowKey((prev) => !prev)}
            >
              {showKey ? <EyeOff className="rw-icon" aria-hidden /> : <Eye className="rw-icon" aria-hidden />}
            </button>
          </div>
        </label>

        {error && (
          <div className="rw-form-error" role="alert" data-testid="remote-login-error">
            {error}
            {retryCountdown > 0 ? ` Retry in ${retryCountdown}s.` : ''}
          </div>
        )}

        <button
          type="submit"
          className="rw-btn rw-btn--primary rw-btn--full rw-btn--lg"
          disabled={submitting || retryCountdown > 0}
          data-testid="remote-login-submit"
        >
          {submitting ? 'Signing in…' : retryCountdown > 0 ? `Locked (${retryCountdown}s)` : 'Sign in'}
        </button>
      </form>
    </main>
  )
}

const REMOTE_BOT_DRAG_MIME = 'application/x-opengit-bot-id'
const REMOTE_GROUP_DRAG_MIME = 'application/x-opengit-bot-group-id'

type RemoteActiveDrag =
  | { kind: 'bot'; botId: string; pinned: boolean; currentGroupId: string | null }
  | { kind: 'group'; groupId: string }

function BotListPanel({
  sidebarRef,
  showRowActions,
  pushDeviceActive,
  onOpenPush,
  onNewBot,
  onNewConversation,
  onEditBot,
  onDeleteBot,
  onMoveBotToSection,
  onRequestDeleteGroup,
}: {
  sidebarRef?: RefObject<HTMLElement | null>
  showRowActions: boolean
  pushDeviceActive: boolean
  onOpenPush: () => void
  onNewBot: () => void
  onNewConversation: (bot: RemoteWebBotSummary) => void
  onEditBot: (bot: RemoteWebBotSummary) => void
  onDeleteBot: (bot: RemoteWebBotSummary) => void
  onMoveBotToSection: (bot: RemoteWebBotSummary) => void
  onRequestDeleteGroup: (group: BotGroup, botCount: number) => void
}) {
  const bots = useRemoteBots((state) => state.bots)
  const groups = useRemoteBots((state) => state.groups)
  const builtinGroupCollapsed = useRemoteBots((state) => state.builtinGroupCollapsed)
  const expandedParentIds = useRemoteBots((state) => state.expandedParentIds)
  const activeBotId = useRemoteBots((state) => state.activeBotId)
  const skillLibraryOpen = useRemoteBots((state) => state.skillLibraryOpen)
  const notificationsOpen = useRemoteBots((state) => state.notificationsOpen)
  const loaded = useRemoteBots((state) => state.loaded)
  const error = useRemoteBots((state) => state.error)
  const degraded = useRemoteBots((state) => state.degraded)
  const profileName = useRemoteBots((state) => state.profileName)
  const connectionStatus = useRemoteBots((state) => state.connectionStatus)
  const themePreference = useRemoteBots((state) => state.themePreference)
  const serverTheme = useRemoteBots((state) => state.serverTheme)
  const zoomPercent = useRemoteBots((state) => state.zoomPercent)
  const openBot = useRemoteBots((state) => state.openBot)
  const toggleParentExpanded = useRemoteBots((state) => state.toggleParentExpanded)
  const setBotPinned = useRemoteBots((state) => state.setBotPinned)
  const setBotDisabled = useRemoteBots((state) => state.setBotDisabled)
  const createGroup = useRemoteBots((state) => state.createGroup)
  const renameGroup = useRemoteBots((state) => state.renameGroup)
  const reorderGroups = useRemoteBots((state) => state.reorderGroups)
  const setGroupCollapsed = useRemoteBots((state) => state.setGroupCollapsed)
  const setBotGroup = useRemoteBots((state) => state.setBotGroup)
  const markRead = useRemoteBots((state) => state.markRead)
  const setThemePreference = useRemoteBots((state) => state.setThemePreference)
  const pushToast = useRemoteBots((state) => state.pushToast)
  const logout = useRemoteBots((state) => state.logout)
  const { canInstall, triggerInstall } = usePwaInstall()

  const [workspaceMenuOpen, setWorkspaceMenuOpen] = useState(false)
  const workspaceMenuTriggerRef = useRef<HTMLButtonElement>(null)
  const botMenuTriggerRef = useRef<HTMLElement | null>(null)
  const groupMenuTriggerRef = useRef<HTMLElement | null>(null)
  const groupSheetRef = useRef<HTMLDivElement>(null)

  const [renamingGroupId, setRenamingGroupId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const renameInputRef = useRef<HTMLInputElement>(null)
  const renameCommitGuardRef = useRef(false)
  const [groupMenuTargetId, setGroupMenuTargetId] = useState<string | null>(null)
  const [botMenuTargetId, setBotMenuTargetId] = useState<string | null>(null)

  const activeDragRef = useRef<RemoteActiveDrag | null>(null)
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
  const customSections = useMemo(
    () => viewModel.sections.filter((section) => section.kind === 'custom'),
    [viewModel.sections],
  )

  const closeWorkspaceMenu = useCallback((options?: { restoreFocus?: boolean }) => {
    setWorkspaceMenuOpen(false)
    if (options?.restoreFocus && workspaceMenuTriggerRef.current && document.contains(workspaceMenuTriggerRef.current)) {
      workspaceMenuTriggerRef.current.focus()
    }
  }, [])

  const closeBotMenu = useCallback((options?: { restoreFocus?: boolean }) => {
    setBotMenuTargetId(null)
    const trigger = botMenuTriggerRef.current
    if (options?.restoreFocus && trigger && document.contains(trigger)) {
      trigger.focus()
    }
  }, [])

  const closeGroupMenu = useCallback((options?: { restoreFocus?: boolean }) => {
    setGroupMenuTargetId(null)
    const trigger = groupMenuTriggerRef.current
    if (options?.restoreFocus && trigger && document.contains(trigger)) {
      trigger.focus()
    }
  }, [])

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
    if (groupMenuTargetId && !groups.some((g) => g.id === groupMenuTargetId)) {
      setGroupMenuTargetId(null)
    }
  }, [groups, renamingGroupId, groupMenuTargetId])

  useEffect(() => {
    if (botMenuTargetId && !bots.some((b) => b.id === botMenuTargetId)) {
      setBotMenuTargetId(null)
    }
  }, [bots, botMenuTargetId])

  useEffect(() => {
    setWorkspaceMenuOpen(false)
    setBotMenuTargetId(null)
    setGroupMenuTargetId(null)
  }, [activeBotId, skillLibraryOpen])

  useEffect(() => {
    if (!groupMenuTargetId) return
    groupSheetRef.current?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      closeGroupMenu({ restoreFocus: true })
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [groupMenuTargetId, closeGroupMenu])

  const beginInlineRename = useCallback((group: BotGroup) => {
    setGroupMenuTargetId(null)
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
          pushToast('error', 'Could not rename section', 'Enter a name for the section.')
        }
        return
      }
      if (trimmed === group.name) return
      const validationError = botGroupNameError(trimmed)
      if (validationError) {
        pushToast('error', 'Could not rename section', validationError)
        return
      }
      await renameGroup(group.id, trimmed)
    },
    [renameDraft, renameGroup, pushToast],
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

  const clearDragState = () => {
    activeDragRef.current = null
    setDropTargetSectionId(null)
    setGroupDropIndicator(null)
  }

  const readActiveDrag = (event: DragEvent): RemoteActiveDrag | null => {
    if (activeDragRef.current) return activeDragRef.current
    const types = Array.from(event.dataTransfer?.types ?? [])
    if (types.includes(REMOTE_GROUP_DRAG_MIME)) {
      const groupId = event.dataTransfer.getData(REMOTE_GROUP_DRAG_MIME)
      return { kind: 'group', groupId: groupId || '' }
    }
    if (types.includes(REMOTE_BOT_DRAG_MIME)) {
      const botId = event.dataTransfer.getData(REMOTE_BOT_DRAG_MIME)
      const found = bots.find((candidate) => candidate.id === botId)
      if (found) {
        return { kind: 'bot', botId: found.id, pinned: found.pinned, currentGroupId: found.groupId }
      }
      return { kind: 'bot', botId: botId || '', pinned: false, currentGroupId: null }
    }
    return null
  }

  const handleBotDragStart = (event: DragEvent, bot: RemoteWebBotSummary) => {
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
    event.dataTransfer.setData(REMOTE_BOT_DRAG_MIME, bot.id)
    event.dataTransfer.setData('text/plain', bot.id)
  }

  const handleGroupDragStart = (event: DragEvent, group: BotGroup) => {
    if (degraded || renamingGroupId === group.id) {
      event.preventDefault()
      return
    }
    activeDragRef.current = { kind: 'group', groupId: group.id }
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData(REMOTE_GROUP_DRAG_MIME, group.id)
    event.dataTransfer.setData('text/plain', group.id)
  }

  const handleSectionDragOver = (event: DragEvent, section: BotRenderSection<RemoteWebBotSummary>) => {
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
      if (groupDropIndicator?.groupId !== section.id || groupDropIndicator?.placement !== placement) {
        setGroupDropIndicator({ groupId: section.id, placement })
      }
      if (dropTargetSectionId !== null) setDropTargetSectionId(null)
    }
  }

  const handleSectionDrop = async (event: DragEvent, section: BotRenderSection<RemoteWebBotSummary>) => {
    if (degraded) return
    const drag = readActiveDrag(event)
    if (!drag) return
    event.preventDefault()
    event.stopPropagation()

    if (drag.kind === 'bot') {
      const botId = drag.botId || event.dataTransfer.getData(REMOTE_BOT_DRAG_MIME)
      clearDragState()
      if (!botId) return
      const bot = bots.find((candidate) => candidate.id === botId)
      if (!bot || bot.parentBotId !== null) return
      if (section.kind === 'pinned') {
        if (!bot.pinned) await setBotPinned(bot.id, true)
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
      const sourceGroupId = drag.groupId || event.dataTransfer.getData(REMOTE_GROUP_DRAG_MIME)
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

  const effectiveTheme = resolveEffectiveTheme(themePreference, serverTheme)
  const notifications = useRemoteBots((state) => state.notifications)
  const unreadNotificationsCount = useMemo(
    () => notifications.reduce((count, item) => (item.read ? count : count + 1), 0),
    [notifications],
  )
  const hasWorkspaceIndicator = !isDefaultZoom(zoomPercent) || pushDeviceActive

  const toggleTheme = () => {
    setThemePreference(effectiveTheme === 'dark' ? 'light' : 'dark')
  }

  const formatCollapsedChildActivityLabel = (activity: BotChildActivitySummary): string => {
    const parts: string[] = []
    if (activity.hasBusy) parts.push('working')
    else if (activity.hasWaitingApproval) parts.push('waiting for approval')
    if (activity.unreadCount > 0) parts.push(`${activity.unreadCount} unread`)
    return parts.length > 0 ? `Team members: ${parts.join(', ')}` : 'Team members'
  }

  const renderBotRow = (
    row: BotRenderRow<RemoteWebBotSummary>,
    options: { inPinnedSection?: boolean } = {},
  ) => {
    const { bot, depth, children, childActivity } = row
    const inPinnedSection = options.inPinnedSection ?? false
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
    const isActivePreview = Boolean(
      !bot.disabled && (bot.busy || bot.waitingApproval || bot.compacting || bot.cliManualControl),
    )
    const timestamp = bot.lastMessageAt ?? bot.createdAt
    const compactTime = formatCompactRelativeTime(timestamp)
    const fullTime = formatBotRowFullTimestamp(timestamp)
    const parentName =
      row.parentName !== null
        ? row.parentName
        : bot.parentBotId
          ? (botNameById.get(bot.parentBotId) ?? bot.parentBotId)
          : null
    const isSubBot = bot.parentBotId !== null
    const hasChildren = !isSubBot && children.length > 0
    const isExpanded = hasChildren && Boolean(expandedParentIds[bot.id])
    const subListDomId = hasChildren ? `rw-bot-sublist-${bot.id}` : undefined
    const hasCollapsedChildActivity =
      hasChildren &&
      !isExpanded &&
      (childActivity.hasBusy || childActivity.hasWaitingApproval || childActivity.unreadCount > 0)
    const collapsedChildActivityLabel = hasCollapsedChildActivity
      ? formatCollapsedChildActivityLabel(childActivity)
      : ''
    const isSelected = activeBotId === bot.id
    const isMenuOpen = botMenuTargetId === bot.id
    const activeTasksCount = bot.activeTasks?.activeCount ?? 0
    const teamMemberCount = !isSubBot ? (bot.team?.memberCount ?? 0) : 0
    const teamActiveMemberCount = !isSubBot ? (bot.team?.activeMemberCount ?? 0) : 0
    const hasBadges =
      activeTasksCount > 0 ||
      teamMemberCount > 0 ||
      hasCollapsedChildActivity ||
      queuedCount > 0 ||
      bot.unread > 0
    const cliTooltip =
      bot.cliHarnessAvailable === false
        ? bot.cliHarnessUnavailableReason || 'Antigravity CLI unavailable'
        : `${cliBotHarnessDisplayName(bot.cliHarnessId)}${bot.cliModel ? ` · ${bot.cliModel}` : ''}`

    const rowClassName = cx(
      'rw-bot-row',
      bot.pinned && 'rw-bot-row--pinned',
      bot.disabled && 'rw-bot-row--disabled',
      isSelected && 'rw-bot-row--selected',
      isMenuOpen && 'rw-bot-row--menu-open',
      hasChildren && 'rw-bot-row--parent',
      isExpanded && 'rw-bot-row--parent-expanded',
      depth > 0 && 'rw-bot-row--sub-bot',
      depth > 1 && 'rw-bot-row--sub-bot-deep',
    )
    const rowProps = {
      className: rowClassName,
      'data-testid': 'bot-row',
      'data-bot-id': bot.id,
      'data-bot-backend': bot.backend ?? 'pi',
      'data-cli-harness': bot.cliHarnessId ?? '',
      'data-parent-bot-id': bot.parentBotId ?? '',
      'data-group-id': bot.groupId ?? '',
      'data-sub-bot': isSubBot ? 'true' : 'false',
      'data-pinned': bot.pinned ? 'true' : 'false',
      'data-disabled': bot.disabled ? 'true' : 'false',
      'data-busy': bot.busy ? 'true' : 'false',
      'data-unread': String(bot.unread),
      'data-queued-count': String(queuedCount),
      draggable: !degraded && !isSubBot,
      onDragStart: !isSubBot ? (event: DragEvent) => handleBotDragStart(event, bot) : undefined,
      onDragEnd: !isSubBot ? clearDragState : undefined,
      onContextMenu: (event: ReactMouseEvent) => {
        event.preventDefault()
        botMenuTriggerRef.current = event.currentTarget.querySelector<HTMLElement>('.rw-bot-row__btn')
        setBotMenuTargetId(bot.id)
      },
    }

    const rowInner = (
      <>
        {hasChildren && (
          <button
            type="button"
            className="rw-bot-row__expand-btn"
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
              <ChevronDown className="rw-icon-xs" aria-hidden />
            ) : (
              <ChevronRight className="rw-icon-xs" aria-hidden />
            )}
          </button>
        )}
        <button
          type="button"
          className={cx('rw-bot-row__btn', bot.unread > 0 && 'rw-bot-row__btn--unread')}
          aria-current={isSelected ? 'page' : undefined}
          onClick={() => void openBot(bot.id, { origin: 'list' })}
        >
          <BotAvatar bot={bot} size="md" />
          <span className="rw-bot-row__content">
            <span className="rw-bot-row__top">
              <span className="rw-bot-row__name-wrap">
                {bot.pinned && !inPinnedSection && (
                  <Pin className="rw-icon-xs rw-pin-icon" aria-label="Pinned" data-testid="bot-pin-indicator" />
                )}
                <span className="rw-bot-row__name" title={bot.name}>
                  {bot.name}
                </span>
                {bot.disabled && (
                  <span
                    className="rw-disabled-badge"
                    data-testid="bot-disabled-badge"
                    title="Bot is disabled — routines are paused and incoming messages are queued until enabled"
                  >
                    <PauseCircle className="rw-icon-2xs" aria-hidden />
                    <span>Disabled</span>
                  </span>
                )}
                {bot.adminAccess && (
                  <span
                    className="rw-admin-badge"
                    data-testid="bot-admin-badge"
                    title="Admin access granted — can manage profile templates, text-only managed skills, and MCP servers"
                  >
                    <ShieldCheck className="rw-icon-2xs" aria-hidden />
                    <span>Admin</span>
                  </span>
                )}
                {bot.backend === 'cli-agent' && (
                  <span
                    className={cx(
                      'rw-bot-row__cli-icon',
                      bot.cliHarnessAvailable === false && 'rw-bot-row__cli-icon--unavailable',
                    )}
                    data-testid="bot-cli-badge"
                    title={cliTooltip}
                    aria-label={cliTooltip}
                  >
                    <Terminal className="rw-icon-2xs" aria-hidden />
                  </span>
                )}
              </span>
              <span className="rw-bot-row__time" title={fullTime}>
                {compactTime}
              </span>
            </span>
            {parentName && (
              <span className="rw-parent-tag" data-testid="bot-parent-badge">
                Team member of {parentName}
              </span>
            )}
            <span className="rw-bot-row__bottom">
              <span
                className={cx(
                  'rw-bot-row__preview',
                  isActivePreview && 'rw-bot-row__preview--active',
                )}
              >
                {preview}
              </span>
              {hasBadges && (
                <span className="rw-bot-row__badges">
                  {activeTasksCount > 0 && (
                    <span
                      className={cx(
                        'rw-tasks-badge',
                        !bot.busy && 'rw-tasks-badge--waiting',
                      )}
                      data-testid="bot-active-tasks-badge"
                      data-active-tasks={String(activeTasksCount)}
                      data-idle-waiting={!bot.busy ? 'true' : 'false'}
                      title={formatBotActiveTasksTooltip(bot.activeTasks)}
                      aria-label={formatBotActiveTasksTooltip(bot.activeTasks)}
                    >
                      <Hourglass className="rw-icon-2xs" aria-hidden />
                      <span>{activeTasksCount > 99 ? '99+' : activeTasksCount}</span>
                    </span>
                  )}
                  {teamMemberCount > 0 && (
                    <span
                      className={cx(
                        'rw-bot-row__team-pill',
                        teamActiveMemberCount > 0 && 'rw-bot-row__team-pill--active',
                      )}
                      data-testid="bot-row-team-indicator"
                      title={
                        teamActiveMemberCount > 0
                          ? `Team (${teamMemberCount} ${teamMemberCount === 1 ? 'team member' : 'team members'}, ${teamActiveMemberCount} active)`
                          : `Team (${teamMemberCount} ${teamMemberCount === 1 ? 'team member' : 'team members'})`
                      }
                    >
                      <Users className="rw-icon-2xs" aria-hidden />
                      <span>{teamMemberCount}</span>
                    </span>
                  )}
                  {hasCollapsedChildActivity && (
                    <span
                      className={cx(
                        'rw-bot-row__subbot-activity',
                        childActivity.hasBusy && 'rw-bot-row__subbot-activity--busy',
                        !childActivity.hasBusy && childActivity.hasWaitingApproval && 'rw-bot-row__subbot-activity--waiting',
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
                          className="rw-icon-2xs rw-spin"
                          data-testid="bot-row-subbot-busy"
                          aria-hidden
                        />
                      )}
                      {!childActivity.hasBusy && childActivity.hasWaitingApproval && (
                        <span
                          className="rw-bot-row__subbot-activity-dot"
                          data-testid="bot-row-subbot-waiting"
                          aria-hidden
                        />
                      )}
                      {childActivity.unreadCount > 0 && (
                        <span
                          className="rw-bot-row__subbot-activity-unread"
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
                        'rw-queued-badge',
                        bot.disabled && 'rw-queued-badge--paused',
                        !bot.disabled && bot.queueBlockedReason && 'rw-queued-badge--blocked',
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
                      <Clock className="rw-icon-2xs" aria-hidden />
                      <span>{queuedCount > 99 ? '99+' : queuedCount}</span>
                    </span>
                  )}
                  {bot.unread > 0 && (
                    <span className="rw-unread-badge" data-testid="bot-unread-badge">
                      {bot.unread > 99 ? '99+' : bot.unread}
                    </span>
                  )}
                </span>
              )}
            </span>
          </span>
        </button>
        {showRowActions && (
          <button
            type="button"
            className={cx('rw-icon-btn rw-bot-row__menu-btn', isMenuOpen && 'rw-icon-btn--active')}
            aria-label={`Actions for ${bot.name}`}
            aria-haspopup="menu"
            aria-expanded={isMenuOpen}
            title={`Actions for ${bot.name}`}
            data-testid="bot-row-menu-btn"
            onClick={(event) => {
              botMenuTriggerRef.current = event.currentTarget
              setBotMenuTargetId(bot.id)
            }}
          >
            <Ellipsis className="rw-icon" aria-hidden />
          </button>
        )}
      </>
    )

    if (hasChildren) {
      return (
        <li
          key={bot.id}
          className={cx(
            'rw-bot-parent-group',
            isExpanded && 'rw-bot-parent-group--expanded',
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
              className="rw-bot-sublist"
              data-testid="bot-sublist"
              data-parent-bot-id={bot.id}
              aria-label={`Team members of ${bot.name}`}
            >
              {children.map((childRow) => renderBotRow(childRow, { inPinnedSection }))}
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

  const groupMenuSection = groupMenuTargetId
    ? (customSections.find((section) => section.id === groupMenuTargetId) ?? null)
    : null
  const groupMenuIndex = groupMenuSection
    ? customSections.findIndex((section) => section.id === groupMenuSection.id)
    : -1
  const botMenuTarget = botMenuTargetId ? (bots.find((candidate) => candidate.id === botMenuTargetId) ?? null) : null

  return (
    <aside ref={sidebarRef} className="rw-sidebar" data-testid="remote-bot-list-view">
      <header className="rw-topbar rw-topbar--sidebar">
        <div className="rw-topbar__brand">
          <BotMessageSquare className="rw-icon" aria-hidden />
          <span className="rw-topbar__title" data-testid="remote-sidebar-title">
            Bots
          </span>
        </div>
        <div className="rw-topbar__actions">
          <button
            type="button"
            className={cx(
              'rw-icon-btn rw-topbar__notif-btn',
              notificationsOpen && 'rw-icon-btn--active',
            )}
            aria-label={
              unreadNotificationsCount > 0
                ? `Notifications (${unreadNotificationsCount} unread)`
                : 'Notifications'
            }
            title="Notifications"
            data-testid="remote-notifications-bell"
            onClick={() => void useRemoteBots.getState().openNotifications()}
          >
            <Bell className="rw-icon" aria-hidden />
            {unreadNotificationsCount > 0 && (
              <span className="rw-topbar__notif-badge" data-testid="remote-notifications-badge">
                {unreadNotificationsCount > 99 ? '99+' : unreadNotificationsCount}
              </span>
            )}
          </button>
          <button
            type="button"
            className="rw-btn rw-btn--primary rw-btn--sm rw-topbar__new-btn"
            aria-label="New bot"
            title="New bot"
            disabled={Boolean(degraded)}
            data-testid="bots-new"
            onClick={onNewBot}
          >
            <Plus className="rw-icon" aria-hidden />
            <span className="rw-topbar__new-label">New</span>
          </button>
          <span className="rw-topbar__menu-wrap">
            <button
              ref={workspaceMenuTriggerRef}
              type="button"
              className={cx(
                'rw-icon-btn rw-topbar__menu-btn',
                workspaceMenuOpen && 'rw-icon-btn--active',
              )}
              aria-label={
                hasWorkspaceIndicator
                  ? 'Workspace & App menu (active settings)'
                  : 'Workspace & App menu'
              }
              aria-haspopup="menu"
              aria-expanded={workspaceMenuOpen}
              title="Workspace & App"
              data-testid="remote-workspace-menu-toggle"
              data-has-indicator={hasWorkspaceIndicator ? 'true' : 'false'}
              onClick={() => setWorkspaceMenuOpen((prev) => !prev)}
            >
              <EllipsisVertical className="rw-icon" aria-hidden />
            </button>
            {hasWorkspaceIndicator && (
              <span
                className="rw-topbar__menu-dot"
                data-testid="remote-workspace-menu-indicator"
                aria-hidden
              />
            )}
          </span>
        </div>
      </header>

      {connectionStatus === 'reconnecting' && (
        <div className="rw-banner rw-banner--warn" role="status" data-testid="remote-reconnecting">
          <WifiOff className="rw-icon" aria-hidden />
          <span>Reconnecting live updates…</span>
        </div>
      )}

      <div className="rw-list-scroll">
        {degraded && (
          <div className="rw-banner rw-banner--danger" role="alert" data-testid="bots-degraded-banner">
            <AlertTriangle className="rw-icon" aria-hidden />
            <div>
              <strong>Bots database unavailable</strong>
              <div>{degraded.message}</div>
            </div>
          </div>
        )}
        {error && <div className="rw-banner rw-banner--danger">{error}</div>}
        {degraded ? null : !loaded ? (
          <div className="rw-empty">Loading bots…</div>
        ) : bots.length === 0 && groups.length === 0 ? (
          <div className="rw-empty">
            <strong>No bots yet</strong>
            <p>Create a persistent AI assistant for this profile.</p>
            <button type="button" className="rw-btn rw-btn--primary" data-testid="bots-empty-new" onClick={onNewBot}>
              <Plus className="rw-icon" aria-hidden />
              <span>New bot</span>
            </button>
          </div>
        ) : viewModel.isFlat ? (
          <ul className="rw-bot-list" data-testid="bots-list">
            {viewModel.flatRows.map((row) => renderBotRow(row))}
          </ul>
        ) : (
          <div className="rw-bot-sections" data-testid="bots-list">
            {viewModel.sections.map((section) => {
              const isCustom = section.kind === 'custom' && section.group !== null
              const customIndex = isCustom ? customSections.findIndex((s) => s.id === section.id) : -1
              const isRenaming = isCustom && renamingGroupId === section.id
              const listDomId = `rw-bot-group-list-${section.id}`
              const isDropTarget = dropTargetSectionId === section.id
              const isGroupMenuOpen = groupMenuTargetId === section.id
              const dropPlacement = groupDropIndicator?.groupId === section.id ? groupDropIndicator.placement : null

              return (
                <section
                  key={section.id}
                  className={cx(
                    'rw-bot-group',
                    section.collapsed && 'rw-bot-group--collapsed',
                    isGroupMenuOpen && 'rw-bot-group--menu-open',
                    isDropTarget && 'rw-bot-group--drop-target',
                    dropPlacement === 'before' && 'rw-bot-group--drop-before',
                    dropPlacement === 'after' && 'rw-bot-group--drop-after',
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
                  <div className="rw-bot-group__header" data-testid="bot-group-header">
                    {isRenaming && section.group ? (
                      <div className="rw-bot-group__rename-wrap">
                        <input
                          ref={renameInputRef}
                          type="text"
                          className="rw-bot-group__rename-input"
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
                        className="rw-bot-group__toggle"
                        data-testid="bot-group-collapse"
                        aria-expanded={!section.collapsed}
                        aria-controls={listDomId}
                        aria-label={`${section.collapsed ? 'Expand' : 'Collapse'} ${section.name}`}
                        disabled={Boolean(degraded)}
                        onClick={() => void setGroupCollapsed(section.id, !section.collapsed)}
                      >
                        {section.collapsed ? (
                          <ChevronRight className="rw-icon-xs rw-bot-group__chevron" aria-hidden />
                        ) : (
                          <ChevronDown className="rw-icon-xs rw-bot-group__chevron" aria-hidden />
                        )}
                        <span className="rw-bot-group__name" data-testid="bot-group-name">
                          {section.name}
                        </span>
                        {section.builtin === BUILTIN_BOT_GROUP_PINNED && (
                          <Pin className="rw-icon-2xs rw-pin-icon" aria-hidden />
                        )}
                        <span className="rw-bot-group__count" data-testid="bot-group-count">
                          {section.topLevelCount}
                        </span>
                        {section.hasBusy && (
                          <span
                            className="rw-bot-group__status rw-bot-group__status--busy"
                            data-testid="bot-group-busy"
                            aria-label="Working"
                            title="Working"
                          >
                            <LoaderCircle className="rw-icon-xs rw-spin" aria-hidden />
                          </span>
                        )}
                        {!section.hasBusy && section.hasWaitingApproval && (
                          <span
                            className="rw-bot-group__status rw-bot-group__status--waiting"
                            data-testid="bot-group-waiting"
                            aria-label="Waiting for approval"
                            title="Waiting for approval"
                          />
                        )}
                        {section.unreadCount > 0 && (
                          <span
                            className="rw-unread-badge rw-bot-group__unread"
                            data-testid="bot-group-unread"
                            aria-label={`${section.unreadCount} unread`}
                          >
                            {section.unreadCount > 99 ? '99+' : section.unreadCount}
                          </span>
                        )}
                      </button>
                    )}

                    {isCustom && !isRenaming && (
                      <div className="rw-bot-group__actions">
                        <span
                          className="rw-bot-group__drag-handle"
                          data-testid="bot-group-drag-handle"
                          role="button"
                          tabIndex={0}
                          aria-label={`Reorder section ${section.name}`}
                          title="Drag or press Up/Down arrows to reorder section"
                          draggable={!degraded && !isRenaming}
                          onDragStart={(event) => handleGroupDragStart(event, section.group!)}
                          onDragEnd={clearDragState}
                          onKeyDown={(event) => {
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
                          <GripVertical className="rw-icon-xs" aria-hidden />
                        </span>
                        <button
                          type="button"
                          className={cx(
                            'rw-icon-btn rw-bot-group__action-btn',
                            isGroupMenuOpen && 'rw-icon-btn--active',
                          )}
                          aria-label={`Section actions for ${section.name}`}
                          aria-haspopup="menu"
                          aria-expanded={isGroupMenuOpen}
                          title="Section actions"
                          disabled={Boolean(degraded)}
                          data-testid="bot-group-menu"
                          onClick={(event) => {
                            groupMenuTriggerRef.current = event.currentTarget
                            setGroupMenuTargetId(section.id)
                          }}
                        >
                          <EllipsisVertical className="rw-icon-xs" aria-hidden />
                        </button>
                      </div>
                    )}
                  </div>

                  {!section.collapsed && (
                    <div id={listDomId} className="rw-bot-group__body">
                      {section.rows.length === 0 ? (
                        <div className="rw-bot-group__empty" data-testid="bot-group-empty">
                          {section.builtin === BUILTIN_BOT_GROUP_UNGROUPED
                            ? 'No ungrouped bots'
                            : 'No bots in this section'}
                        </div>
                      ) : (
                        <ul className="rw-bot-list rw-bot-group__list">
                          {section.rows.map((row) =>
                            renderBotRow(row, {
                              inPinnedSection: section.kind === 'pinned',
                            }),
                          )}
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

      {workspaceMenuOpen && (
        <WorkspaceAppMenu
          profileName={profileName}
          skillLibraryOpen={skillLibraryOpen}
          degraded={Boolean(degraded)}
          pushDeviceActive={pushDeviceActive}
          effectiveTheme={effectiveTheme}
          canInstall={canInstall}
          onOpenSkillLibrary={() => useRemoteBots.getState().openSkillLibrary(null)}
          onCreateSection={() => void handleCreateSection()}
          onOpenPush={onOpenPush}
          onToggleTheme={toggleTheme}
          onInstall={() => void triggerInstall()}
          onLogout={() => void logout()}
          onClose={closeWorkspaceMenu}
        />
      )}

      {botMenuTarget && (
        <BotRowActionMenu
          bot={botMenuTarget}
          degraded={Boolean(degraded)}
          onOpenChat={(targetId) => void openBot(targetId, { origin: 'list' })}
          onOpenTeam={(targetId) => void openBot(targetId, { subView: 'team' })}
          onOpenBoards={(targetId) => void openBot(targetId, { subView: 'boards' })}
          onOpenMembers={(targetId) => void openBot(targetId, { subView: 'members' })}
          onMarkRead={(targetId) => void markRead(targetId)}
          onTogglePin={(target) => void setBotPinned(target.id, !target.pinned)}
          onToggleDisabled={(target) => void setBotDisabled(target.id, !target.disabled)}
          onMoveToSection={onMoveBotToSection}
          onEdit={onEditBot}
          onNewConversation={onNewConversation}
          onDelete={onDeleteBot}
          onClose={closeBotMenu}
        />
      )}

      {groupMenuSection && groupMenuSection.group && (
        <div
          className="rw-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={`Section actions for ${groupMenuSection.name}`}
          data-testid="bot-group-sheet"
          onClick={() => closeGroupMenu({ restoreFocus: true })}
        >
          <div
            ref={groupSheetRef}
            className="rw-sheet rw-sheet--sm"
            tabIndex={-1}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="rw-sheet__head">
              <h2>{groupMenuSection.name}</h2>
              <button
                type="button"
                className="rw-icon-btn"
                aria-label="Close section actions"
                onClick={() => closeGroupMenu({ restoreFocus: true })}
              >
                <X className="rw-icon" aria-hidden />
              </button>
            </div>
            <div className="rw-sheet__body rw-menu-list" role="menu" aria-label={`Section actions for ${groupMenuSection.name}`}>
              <button
                type="button"
                role="menuitem"
                className="rw-menu-item"
                data-testid="bot-group-action-rename"
                onClick={() => beginInlineRename(groupMenuSection.group!)}
              >
                <Pencil className="rw-icon" aria-hidden />
                <span className="rw-menu-item__label">Rename section</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="rw-menu-item"
                disabled={groupMenuIndex <= 0}
                data-testid="bot-group-move-up"
                onClick={() => {
                  closeGroupMenu({ restoreFocus: true })
                  void handleMoveGroup(groupMenuSection.id, 'up')
                }}
              >
                <ArrowUp className="rw-icon" aria-hidden />
                <span className="rw-menu-item__label">Move up</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="rw-menu-item"
                disabled={groupMenuIndex >= customSections.length - 1}
                data-testid="bot-group-move-down"
                onClick={() => {
                  closeGroupMenu({ restoreFocus: true })
                  void handleMoveGroup(groupMenuSection.id, 'down')
                }}
              >
                <ArrowDown className="rw-icon" aria-hidden />
                <span className="rw-menu-item__label">Move down</span>
              </button>
              <hr className="rw-menu-sep" />
              <button
                type="button"
                role="menuitem"
                className="rw-menu-item rw-menu-item--danger"
                data-testid="bot-group-action-delete"
                onClick={() => {
                  const targetGroup = groupMenuSection.group!
                  const count = Math.max(groupMenuSection.assignedCount, groupMenuSection.topLevelCount)
                  closeGroupMenu({ restoreFocus: false })
                  onRequestDeleteGroup(targetGroup, count)
                }}
              >
                <Trash2 className="rw-icon" aria-hidden />
                <span className="rw-menu-item__label">Delete section…</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </aside>
  )
}

function BotChatPanel({
  bot,
  pushDeviceActive,
  onOpenPush,
  onEditBot,
  onMoveBotToSection,
  onCompactBot,
  onNewConversation,
  onDeleteBot,
  onRequestDeleteAttachment,
  onRequestDeleteKnowledge,
}: {
  bot: RemoteWebBotSummary
  pushDeviceActive: boolean
  onOpenPush: () => void
  onEditBot: (bot: RemoteWebBotSummary) => void
  onMoveBotToSection: (bot: RemoteWebBotSummary) => void
  onCompactBot: (bot: RemoteWebBotSummary) => void
  onNewConversation: (bot: RemoteWebBotSummary) => void
  onDeleteBot: (bot: RemoteWebBotSummary) => void
  onRequestDeleteAttachment: (botId: string, record: RemoteWebAttachmentRecord) => void
  onRequestDeleteKnowledge: (botId: string, item: BotKnowledgeItem) => void
}) {
  const allBots = useRemoteBots((state) => state.bots)
  const degraded = useRemoteBots((state) => state.degraded)
  const models = useRemoteBots((state) => state.models)
  const defaultModel = useRemoteBots((state) => state.defaultModel)
  const defaultReasoningEffort = useRemoteBots((state) => state.defaultReasoningEffort)
  const transcript = useRemoteBots((state) => state.transcripts[bot.id] ?? null)
  const transcriptPagination = useRemoteBots((state) => state.transcriptPagination[bot.id] ?? null)
  const botModel = useRemoteBots((state) => (bot.id in state.botModels ? state.botModels[bot.id] : bot.resolvedModel))
  const botReasoning = useRemoteBots((state) => state.botReasoningEfforts[bot.id])
  const loadingBotId = useRemoteBots((state) => state.loadingBotId)
  const pendingQuote = useRemoteBots((state) => state.pendingQuotes[bot.id] ?? null)
  const draft = useRemoteBots((state) => state.drafts[bot.id] ?? '')
  const storedAttachments = useRemoteBots((state) => state.attachmentsByBot[bot.id])
  const attachmentsLoaded = useRemoteBots((state) => Boolean(state.attachmentsLoadedByBot[bot.id]))
  const knowledgeLoaded = useRemoteBots((state) => Boolean(state.knowledgeLoadedByBot[bot.id]))
  const storedKnowledge = useRemoteBots((state) => state.knowledgeByBot[bot.id])
  const skillInclusionsLoaded = useRemoteBots((state) => Boolean(state.skillInclusionsLoadedByBot[bot.id]))
  const storedSkillInclusions = useRemoteBots((state) => state.skillInclusionsByBot[bot.id])
  const routinesLoaded = useRemoteBots((state) => Boolean(state.routinesLoadedByBot[bot.id]))
  const storedRoutines = useRemoteBots((state) => state.routinesByBot[bot.id])
  const workflowsLoaded = useRemoteBots((state) => Boolean(state.workflowsLoadedByBot[bot.id]))
  const storedWorkflows = useRemoteBots((state) => state.workflowsByBot[bot.id])
  const pinnedMessages = useRemoteBots((state) => state.pinsByBot[bot.id] ?? EMPTY_PINS)
  const pinsLoaded = useRemoteBots((state) => Boolean(state.pinsLoadedByBot[bot.id]))
  const pinsLoading = useRemoteBots((state) => Boolean(state.pinsLoadingByBot[bot.id]))
  const pinsError = useRemoteBots((state) => state.pinsErrorByBot[bot.id] ?? null)
  const botCounts = useRemoteBots((state) => state.countsByBot[bot.id] ?? null)
  const latestPin = useRemoteBots((state) => state.latestPinByBot[bot.id] ?? null)
  const referencedAttachments = useRemoteBots((state) => state.referencedAttachmentsByBot[bot.id])
  const referencedPins = useRemoteBots((state) => state.referencedPinsByBot[bot.id])
  const toolOutputs = useRemoteBots((state) => state.toolOutputsByBot[bot.id])
  const conversationClearedAt = useRemoteBots((state) => state.conversationClearedAtByBot[bot.id] ?? null)
  const groups = useRemoteBots((state) => state.groups)
  const pendingSubView = useRemoteBots((state) => state.pendingSubView)
  const teamLastViewedSeq = useRemoteBots((state) => state.teamLastViewedSeqById[bot.id] ?? 0)
  const connectionStatus = useRemoteBots((state) => state.connectionStatus)
  const zoomPercent = useRemoteBots((state) => state.zoomPercent)
  const messageCollapseMaxLines = useRemoteBots((state) => state.messageCollapseMaxLines)
  const themePreference = useRemoteBots((state) => state.themePreference)
  const serverTheme = useRemoteBots((state) => state.serverTheme)
  const { canInstall, triggerInstall } = usePwaInstall()

  const {
    showList,
    openBot,
    consumePendingSubView,
    loadOlderMessages,
    loadMessagesAround,
    loadLatestMessages,
    setBotPinned,
    setBotDisabled,
    markRead,
    sendPrompt,
    steerQueuedMessage,
    removeQueuedMessage,
    abortBot,
    setBotModel,
    setBotReasoningEffort,
    setBotShowThinkingAndTools,
    setThemePreference,
    answerApproval,
    setPendingQuote,
    setDraft,
    loadBotPins,
    setMessagePinned,
    loadToolOutput,
    pushToast,
    logout,
  } = useRemoteBots.getState()

  const effectiveTheme = resolveEffectiveTheme(themePreference, serverTheme)
  const toggleTheme = useCallback(() => {
    setThemePreference(effectiveTheme === 'dark' ? 'light' : 'dark')
  }, [effectiveTheme, setThemePreference])

  const isSubBot = bot.parentBotId !== null
  const isRootBot = !isSubBot
  const subBotEntryOrigin = useRemoteBots((state) => state.subBotEntryOrigin)
  const parentBot = isSubBot ? (allBots.find((candidate) => candidate.id === bot.parentBotId) ?? null) : null
  const inheritedSectionName = useMemo(() => {
    if (!isSubBot || !parentBot?.groupId) return null
    return groups.find((group) => group.id === parentBot.groupId)?.name ?? null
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

  const [activeSubView, setActiveSubView] = useState<RemoteBotSubView>('chat')
  const [menuOpen, setMenuOpen] = useState(false)
  const [isHeaderCollapsed, setIsHeaderCollapsed] = useState<boolean>(() =>
    typeof window !== 'undefined' ? isChatHeaderCollapsed(window.innerWidth, null) : false,
  )
  const [pinsOpen, setPinsOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchCommitted, setSearchCommitted] = useState('')
  const [searchResults, setSearchResults] = useState<BotMessageSearchHit[]>([])
  const [searchLoading, setSearchLoading] = useState(false)
  const [searchError, setSearchError] = useState<string | null>(null)
  const [searchActiveIndex, setSearchActiveIndex] = useState(0)
  const [highlightState, setHighlightState] = useState<{ id: string; seq: number } | null>(null)
  const highlightedId = highlightState?.id ?? null
  const reconnectEpoch = useRemoteBots((s) => s.reconnectEpoch)
  const pendingJumpTarget = useRemoteBots((s) => s.pendingJumpTarget)
  const { consumePendingJumpTarget } = useRemoteBots.getState()
  const [pendingJumpId, setPendingJumpId] = useState<string | null>(null)
  const [pendingUploads, setPendingUploads] = useState<PendingUpload[]>([])
  const [uploadingFiles, setUploadingFiles] = useState(false)
  const [dropping, setDropping] = useState(false)
  const [imagePreview, setImagePreview] = useState<{ items: RemoteImagePreviewItem[]; index: number } | null>(null)

  const chatSectionRef = useRef<HTMLElement>(null)
  const menuTriggerRef = useRef<HTMLButtonElement>(null)
  const scrollerRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const isComposingRef = useRef(false)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const cameraInputRef = useRef<HTMLInputElement>(null)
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
  const activeSubViewRef = useRef(activeSubView)
  activeSubViewRef.current = activeSubView
  const prevSubViewRef = useRef(activeSubView)
  const savedScrollRef = useRef<(AutoScrollSnapshot & { botId: string }) | null>(null)
  const pendingUploadsRef = useRef(pendingUploads)
  pendingUploadsRef.current = pendingUploads
  const botIdRef = useRef(bot.id)
  botIdRef.current = bot.id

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

  const releaseUploadPreviews = (items: readonly PendingUpload[]) => {
    for (const item of items) {
      if (item.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(item.previewUrl)
    }
  }

  useEffect(() => {
    isComposingRef.current = false
    savedScrollRef.current = null
    pendingPrependAnchorRef.current = null
    jumpSeqRef.current++
    const requested = consumePendingSubView()
    const initialView =
      requested && ((requested !== 'team' && requested !== 'boards' && requested !== 'members') || bot.parentBotId === null)
        ? requested
        : 'chat'
    activeSubViewRef.current = initialView
    setActiveSubView(initialView)
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current)
      highlightTimerRef.current = null
    }
    setHighlightState(null)
    setPendingJumpId(null)
    setMenuOpen(false)
    setPinsOpen(false)
    setSearchOpen(false)
    setSearchQuery('')
    setSearchResults([])
    setImagePreview(null)
    // Clean up any unsent uploads from previous bot
    const prevUploads = pendingUploadsRef.current
    if (prevUploads.length > 0) {
      releaseUploadPreviews(prevUploads)
      setPendingUploads([])
    }
  }, [bot.id, bot.parentBotId, consumePendingSubView])

  useEffect(() => {
    if (!pendingSubView) return
    const requested = consumePendingSubView()
    if (requested && ((requested !== 'team' && requested !== 'boards' && requested !== 'members') || bot.parentBotId === null)) {
      if (requested !== 'chat') {
        setPinsOpen(false)
        setSearchOpen(false)
      }
      setMenuOpen(false)
      activeSubViewRef.current = requested
      setActiveSubView(requested)
    }
  }, [pendingSubView, bot.parentBotId, consumePendingSubView])

  useEffect(() => {
    if (conversationClearedAt === null) return
    savedScrollRef.current = null
    pendingPrependAnchorRef.current = null
    jumpSeqRef.current++
    setHighlightState(null)
    setPendingJumpId(null)
    setMenuOpen(false)
    setPinsOpen(false)
    setSearchOpen(false)
    setSearchQuery('')
    setSearchCommitted('')
    setSearchResults([])
    setSearchLoading(false)
    setSearchError(null)
    setSearchActiveIndex(0)
    setImagePreview(null)
  }, [conversationClearedAt])

  useEffect(
    () => () => {
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current)
      releaseUploadPreviews(pendingUploadsRef.current)
    },
    [],
  )

  useEffect(() => {
    if (!menuOpen && !pinsOpen) return
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      if (pinsOpen) {
        setPinsOpen(false)
      } else if (menuOpen) {
        setMenuOpen(false)
      }
    }
    window.addEventListener('keydown', onWindowKeyDown)
    return () => window.removeEventListener('keydown', onWindowKeyDown)
  }, [menuOpen, pinsOpen])

  useEffect(() => {
    if (pinsOpen && !pinsLoaded && !pinsLoading && !pinsError) {
      void loadBotPins(bot.id)
    }
  }, [bot.id, pinsOpen, pinsLoaded, pinsLoading, pinsError, loadBotPins])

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
      setSearchCommitted('')
      setSearchResults([])
      setSearchError(null)
      setSearchActiveIndex(0)
      return
    }
    const seq = ++searchSeqRef.current
    setSearchLoading(true)
    setSearchError(null)
    const timer = window.setTimeout(() => {
      void remoteApi
        .searchMessages(bot.id, trimmed, 50)
        .then((hits) => {
          if (searchSeqRef.current !== seq) return
          setSearchResults(hits)
          setSearchCommitted(trimmed)
          setSearchLoading(false)
          setSearchActiveIndex(0)
        })
        .catch((cause) => {
          if (searchSeqRef.current !== seq) return
          setSearchResults([])
          setSearchCommitted(trimmed)
          setSearchLoading(false)
          setSearchError(remoteErrorMessage(cause))
          setSearchActiveIndex(0)
        })
    }, SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [bot.id, searchOpen, searchQuery])

  const switchSubView = useCallback(
    (next: RemoteBotSubView) => {
      const prev = activeSubViewRef.current
      if (prev === 'chat' && next !== 'chat') {
        const el = scrollerRef.current
        if (el) {
          savedScrollRef.current = { botId: botIdRef.current, scrollTop: el.scrollTop, pinned: isPinned() }
        }
      }
      if (next !== 'chat') {
        setPinsOpen(false)
        setSearchOpen(false)
      }
      setMenuOpen(false)
      setActiveSubView(next)
    },
    [isPinned],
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

  const botAvatarSubject = useMemo<RemoteBotAvatarSubject>(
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
  const originAvatarCacheRef = useRef<Map<string, RemoteBotAvatarSubject>>(new Map())
  const { botNameById, originBotAvatarById } = useMemo(() => {
    const names = new Map<string, string>()
    const avatars = new Map<string, RemoteBotAvatarSubject>()
    const prevCache = originAvatarCacheRef.current
    for (const candidate of allBots) {
      names.set(candidate.id, candidate.name)
      const prev = prevCache.get(candidate.id)
      if (
        prev &&
        prev.name === candidate.name &&
        prev.avatarKind === candidate.avatarKind &&
        prev.avatarColor === candidate.avatarColor &&
        prev.avatarEmoji === candidate.avatarEmoji &&
        prev.avatarImageVersion === candidate.avatarImageVersion
      ) {
        avatars.set(candidate.id, prev)
      } else {
        avatars.set(candidate.id, {
          id: candidate.id,
          name: candidate.name,
          avatarKind: candidate.avatarKind,
          avatarColor: candidate.avatarColor,
          avatarEmoji: candidate.avatarEmoji,
          avatarImageVersion: candidate.avatarImageVersion,
        })
      }
    }
    originAvatarCacheRef.current = avatars
    return { botNameById: names, originBotAvatarById: avatars }
  }, [allBots])
  const pinByMessageId = useMemo(() => {
    const list = pinsLoaded ? pinnedMessages : Object.values(referencedPins ?? {})
    return new Map<number, BotMessagePin>(list.map((pin) => [pin.messageId, pin]))
  }, [pinsLoaded, pinnedMessages, referencedPins])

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
    cssVarPrefix: '--og-vlist-rw',
  })

  const prevBotIdForPinRef = useRef(bot.id)
  useLayoutEffect(() => {
    if (prevBotIdForPinRef.current === bot.id) return
    prevBotIdForPinRef.current = bot.id
    setPinned(true)
    scrollToBottom()
    syncVirtualToBottom()
  }, [bot.id, setPinned, syncVirtualToBottom, scrollToBottom])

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

  const handleLoadOlder = useCallback(() => {
    const el = scrollerRef.current
    const prevPrependSeq = useRemoteBots.getState().transcriptPagination[bot.id]?.prependSeq ?? 0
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
      const nextSeq = useRemoteBots.getState().transcriptPagination[bot.id]?.prependSeq ?? 0
      if (nextSeq <= prevPrependSeq) {
        pendingPrependAnchorRef.current = null
      }
    })
  }, [bot.id, loadOlderMessages, setPinned])

  const handleJumpToLatest = useCallback(() => {
    pendingPrependAnchorRef.current = null
    if (useRemoteBots.getState().transcriptPagination[bot.id]?.hasNewer) {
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
      const currentTranscript = useRemoteBots.getState().transcripts[bot.id]
      const matchedNotification = currentTranscript?.items.find(
        (item): item is Extract<AgentTranscriptItem, { kind: 'notification' }> =>
          item.kind === 'notification' && item.notificationId === messageId,
      )
      if (transcriptHasMessageId(currentTranscript, messageId) || matchedNotification) {
        setPendingJumpId(matchedNotification?.id || messageId)
        return
      }
      const numericId = parseNumericMessageId(messageId)
      if (numericId === null) return
      const seq = ++jumpSeqRef.current
      pendingPrependAnchorRef.current = null
      setPinned(false)
      void loadMessagesAround(bot.id, numericId).then((loaded) => {
        if (!loaded || jumpSeqRef.current !== seq || botIdRef.current !== bot.id) return
        setPendingJumpId(messageId)
      })
    },
    [bot.id, loadMessagesAround, scrollAndHighlightMessage, setPinned],
  )

  // Handle notification Open source deep-link jumps (messageId or notificationId) once transcript loads.
  useEffect(() => {
    if (!pendingJumpTarget || pendingJumpTarget.botId !== bot.id) return
    if (loadingBotId === bot.id) return
    const target = consumePendingJumpTarget(bot.id)
    if (!target) return
    if (activeSubViewRef.current !== 'chat') {
      savedScrollRef.current = null
      setActiveSubView('chat')
    }
    if (target.messageId) {
      jumpToMessage(target.messageId)
    } else if (target.notificationId) {
      const currentTranscript = useRemoteBots.getState().transcripts[bot.id]
      const matched = currentTranscript?.items.find(
        (item): item is Extract<AgentTranscriptItem, { kind: 'notification' }> =>
          item.kind === 'notification' && item.notificationId === target.notificationId,
      )
      jumpToMessage(matched?.id || target.notificationId)
    }
  }, [pendingJumpTarget, bot.id, loadingBotId, consumePendingJumpTarget, jumpToMessage])

  const jumpFromOverlay = useCallback(
    (messageId: number) => {
      const id = String(messageId)
      setPinsOpen(false)
      setSearchOpen(false)
      if (activeSubViewRef.current !== 'chat') {
        savedScrollRef.current = null
        setActiveSubView('chat')
      }
      jumpToMessage(id)
    },
    [jumpToMessage],
  )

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
    const prev = prevSubViewRef.current
    prevSubViewRef.current = activeSubView
    if (prev === 'chat' || activeSubView !== 'chat') return
    const saved = savedScrollRef.current
    savedScrollRef.current = null
    if (pendingJumpId) return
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
  }, [activeSubView, bot.id, pendingJumpId, restoreScroll, scrollToBottom, syncVirtualToBottom, syncVirtualToScrollTop])

  useLayoutEffect(() => {
    if (!pendingJumpId || activeSubView !== 'chat') return
    const targetId = pendingJumpId
    if (scrollAndHighlightMessage(targetId)) {
      setPendingJumpId(null)
      return
    }
    const frame = requestAnimationFrame(() => {
      if (scrollAndHighlightMessage(targetId)) {
        setPendingJumpId(null)
      } else {
        const currentTranscript = useRemoteBots.getState().transcripts[bot.id]
        const hasNotificationMatch = Boolean(
          currentTranscript?.items.some(
            (item) => item.kind === 'notification' && item.notificationId === targetId,
          ),
        )
        if (!transcriptHasMessageId(currentTranscript, targetId) && !hasNotificationMatch) {
          setPendingJumpId(null)
        }
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [
    pendingJumpId,
    activeSubView,
    transcript?.items,
    bot.id,
    virtualRange.startIndex,
    virtualRange.endIndex,
    scrollAndHighlightMessage,
  ])

  useLayoutEffect(() => {
    if (pendingPrependAnchorRef.current) return
    if (transcriptPagination?.hasNewer) return
    if (!isPinned()) return
    notifyLayoutChange({ mayHaveClamped: true })
    scheduleScroll()
  }, [
    transcript,
    bot.compacting,
    transcriptPagination?.hasNewer,
    isPinned,
    notifyLayoutChange,
    scheduleScroll,
  ])

  useLayoutEffect(() => {
    if (transcriptPagination?.hasNewer) return
    if (isPinned()) {
      notifyLayoutChange()
    }
    scheduleScroll({ checkIfUnpinned: true })
  }, [showThinkingAndTools, bot.id, transcriptPagination?.hasNewer, isPinned, notifyLayoutChange, scheduleScroll])

  const handleTogglePin = useCallback(
    (messageId: number, nextPinned: boolean) => {
      void setMessagePinned(bot.id, messageId, nextPinned)
    },
    [bot.id, setMessagePinned],
  )
  const handleQuote = useCallback(
    (quote: MessageQuote) => {
      setPendingQuote(bot.id, quote)
      requestAnimationFrame(() => inputRef.current?.focus())
    },
    [bot.id, setPendingQuote],
  )
  const handleAnswerApproval = useCallback(
    (requestId: string, answer: 'once' | 'always' | 'deny') => answerApproval(bot.id, requestId, answer),
    [bot.id, answerApproval],
  )
  const handlePreviewImage = useCallback(
    (items: RemoteImagePreviewItem[], idx: number) => setImagePreview({ items, index: idx }),
    [],
  )
  const handleInspectAttachment = useCallback(() => switchSubView('attachments'), [switchSubView])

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

  const liveAttachmentIds = useMemo(() => {
    if (!attachmentsLoaded) return undefined
    return new Set((storedAttachments ?? []).map((item) => item.id))
  }, [attachmentsLoaded, storedAttachments])
  const deletedAttachmentIds = useMemo(() => {
    if (attachmentsLoaded || !referencedAttachments) return undefined
    const deleted = new Set<string>()
    for (const [id, record] of Object.entries(referencedAttachments)) {
      if (record === null) deleted.add(id)
    }
    return deleted.size > 0 ? deleted : undefined
  }, [attachmentsLoaded, referencedAttachments])
  const storedAttachmentCount = attachmentsLoaded
    ? (storedAttachments?.length ?? 0)
    : (botCounts?.attachments ?? 0)
  const storedKnowledgeCount = knowledgeLoaded
    ? (storedKnowledge?.length ?? 0) +
      (skillInclusionsLoaded ? (storedSkillInclusions ?? []).filter((e) => e.effective).length : 0)
    : (botCounts?.knowledge ?? 0)
  const storedRoutinesCount = routinesLoaded
    ? (storedRoutines?.length ?? 0)
    : (botCounts?.routines ?? 0)
  const storedWorkflowsCount = workflowsLoaded
    ? (storedWorkflows?.length ?? 0)
    : (botCounts?.workflows ?? 0)
  const activeTasksCount = bot.activeTasks?.activeCount ?? botCounts?.activeTasks ?? 0
  const pinnedCount = pinsLoaded ? pinnedMessages.length : (botCounts?.pins ?? 0)
  const topPin = pinsLoaded ? (pinnedMessages[0] ?? null) : latestPin

  const isCliBot = bot.backend === 'cli-agent'
  const cliUnavailable = isCliBot && bot.cliHarnessAvailable === false
  const cliUnavailableReason =
    bot.cliHarnessUnavailableReason ||
    `${cliBotHarnessDisplayName(bot.cliHarnessId)} is not installed or unavailable.`
  const effectiveModel = isCliBot ? botModel : (botModel ?? defaultModel)
  const supportedEfforts = modelReasoningLevels(effectiveModel)
  const activeReasoning = clampReasoningEffort(
    botReasoning ?? bot.reasoningEffort ?? defaultReasoningEffort,
    supportedEfforts,
  )
  const busy = Boolean(transcript?.busy || bot.busy || bot.compacting)
  const queuedMessages = transcript?.queued ?? []
  const activity = activeTranscriptStatusFromProjection(transcript, projection, {
    hideThinkingAndTools: !showThinkingAndTools,
  })
  const hasPendingImages = pendingUploads.some((item) => item.upload.kind === 'image')
  const imagesUnsupported = Boolean(!isCliBot && effectiveModel && !effectiveModel.images && hasPendingImages)
  const canCompact = isCliBot
    ? Boolean(
        !bot.disabled &&
          !busy &&
          !bot.cliManualControl &&
          !cliUnavailable &&
          (bot.queuedCount ?? 0) === 0 &&
          Boolean(bot.cliHasCompactableHistory ?? bot.hasSession),
      )
    : Boolean(!bot.disabled && !busy && effectiveModel && (bot.hasSession || (transcript && transcript.items.length > 0)))
  const canStartNewConversation = Boolean(
    !busy && !bot.cliManualControl,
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

  const canSend = Boolean(
    effectiveModel &&
      !cliUnavailable &&
      !uploadingFiles &&
      !recall.isActive &&
      (draft.trim() || pendingUploads.length > 0) &&
      !imagesUnsupported,
  )

  const handleFilesSelected = async (files: File[]) => {
    if (files.length === 0 || !effectiveModel || cliUnavailable) return
    setUploadingFiles(true)
    try {
      const added: PendingUpload[] = []
      for (const file of files) {
        const upload = await remoteApi.uploadAttachment(bot.id, file)
        const previewUrl = upload.kind === 'image' ? URL.createObjectURL(file) : undefined
        added.push({ upload, previewUrl })
      }
      setPendingUploads((prev) => [...prev, ...added])
    } catch (cause) {
      pushToast('error', 'Could not upload file', remoteErrorMessage(cause))
    } finally {
      setUploadingFiles(false)
    }
  }

  const handleFileInput = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? [])
    event.target.value = ''
    void handleFilesSelected(files)
  }

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData?.files ?? [])
    if (files.length > 0) {
      event.preventDefault()
      void handleFilesSelected(files)
    }
  }

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    setDropping(false)
    const files = Array.from(event.dataTransfer?.files ?? [])
    if (files.length > 0) void handleFilesSelected(files)
  }

  const removePendingUpload = (uploadId: string) => {
    setPendingUploads((prev) => {
      const target = prev.find((item) => item.upload.uploadId === uploadId)
      if (target) releaseUploadPreviews([target])
      return prev.filter((item) => item.upload.uploadId !== uploadId)
    })
    void remoteApi.deleteUploadedAttachment(bot.id, uploadId).catch(() => undefined)
  }

  const handleSend = () => {
    if (!canSend) return
    recall.dismiss()
    const currentUploads = pendingUploads
    const uploadIds = currentUploads.map((item) => item.upload.uploadId)
    setPendingUploads([])
    scrollToBottom()
    syncVirtualToBottom()
    const textToSend = draft
    void sendPrompt(bot.id, textToSend, uploadIds.length > 0 ? uploadIds : undefined).then((ok) => {
      if (ok) {
        releaseUploadPreviews(currentUploads)
      } else {
        // Staged uploads are cleaned up server-side on failure; release local blob previews.
        releaseUploadPreviews(currentUploads)
      }
    })
  }

  const closeBotMenu = useCallback((options?: { restoreFocus?: boolean }) => {
    setMenuOpen(false)
    if (options?.restoreFocus) {
      requestAnimationFrame(() => {
        menuTriggerRef.current?.focus()
      })
    }
  }, [])

  useLayoutEffect(() => {
    const el = chatSectionRef.current
    const sync = () => {
      const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1280
      const paneWidth = el && el.clientWidth > 0 ? el.clientWidth : null
      setIsHeaderCollapsed(isChatHeaderCollapsed(viewportWidth, paneWidth))
    }
    sync()
    const observer = typeof ResizeObserver !== 'undefined' && el ? new ResizeObserver(sync) : null
    if (observer && el) observer.observe(el)
    window.addEventListener('resize', sync)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', sync)
    }
  }, [zoomPercent, bot.id])

  const openSearch = useCallback(() => {
    switchSubView('chat')
    setPinsOpen(false)
    setSearchOpen(true)
    requestAnimationFrame(() => {
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    })
  }, [switchSubView])

  const handlePanelKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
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
      openSearch()
      return
    }
    if (event.key === 'Escape') {
      if (searchOpen) {
        event.preventDefault()
        setSearchOpen(false)
      } else if (pinsOpen) {
        event.preventDefault()
        setPinsOpen(false)
      } else if (menuOpen) {
        event.preventDefault()
        closeBotMenu({ restoreFocus: true })
      }
    }
  }

  const providers = new Map<string, { label: string; models: AgentModelInfo[] }>()
  for (const model of models) {
    const group = providers.get(model.provider) ?? { label: model.providerName || model.provider, models: [] }
    group.models.push(model)
    providers.set(model.provider, group)
  }
  const selectedModelValue = bot.model ? modelRefKey(bot.model) : ''
  const overrideMissing = Boolean(
    bot.model && !models.some((m) => m.provider === bot.model!.provider && m.id === bot.model!.id),
  )

  const teamMemberCount = isRootBot ? (bot.team?.memberCount ?? 0) : 0
  const teamActiveMemberCount = isRootBot ? (bot.team?.activeMemberCount ?? 0) : 0
  const teamLatestSeq = isRootBot ? (bot.team?.latestSeq ?? 0) : 0
  const hasTeamActivity =
    isRootBot &&
    activeSubView !== 'team' &&
    (teamActiveMemberCount > 0 || teamLatestSeq > Math.max(2, teamLastViewedSeq))
  const headerActivity = resolveBotHeaderActivity({
    activeSubView,
    activeTasksCount,
    hasTeamActivity,
    headerCollapsed: isHeaderCollapsed,
  })

  return (
    <section
      ref={chatSectionRef}
      className="rw-chat"
      data-testid="remote-bot-chat-view"
      data-header-collapsed={isHeaderCollapsed ? 'true' : 'false'}
      tabIndex={-1}
      onKeyDown={handlePanelKeyDown}
    >
      <header className="rw-topbar rw-topbar--chat">
        <button
          type="button"
          className={cx('rw-icon-btn', !backToMembers && 'rw-mobile-only')}
          aria-label={backToMembers && parentBot ? `Back to ${parentBot.name}’s members` : 'Back to bots'}
          title={backToMembers && parentBot ? `Back to ${parentBot.name}’s members` : 'Back to bots'}
          data-testid="bot-back"
          onClick={handleBackNavigation}
        >
          <ArrowLeft className="rw-icon" aria-hidden />
        </button>
        <BotAvatar bot={bot} size="sm" />
        <span className="rw-topbar__title" title={bot.name} data-testid="bot-chat-title">
          {bot.name}
        </span>
        {bot.disabled && (
          <span
            className="rw-disabled-badge rw-disabled-badge--header"
            data-testid="bot-disabled-badge"
            title="Bot is disabled — routines are paused and incoming messages are queued until enabled"
          >
            <PauseCircle className="rw-icon-2xs" aria-hidden />
            <span>Disabled</span>
          </span>
        )}
        {bot.adminAccess && (
          <span
            className="rw-admin-badge rw-admin-badge--header"
            data-testid="bot-admin-badge"
            title="Admin access granted — can manage profile templates, text-only managed skills, and MCP servers"
          >
            <ShieldCheck className="rw-icon-2xs" aria-hidden />
            <span>Admin</span>
          </span>
        )}
        <div className="rw-topbar__actions">
          <button
            type="button"
            className={cx('rw-icon-btn', searchOpen && 'rw-icon-btn--active')}
            aria-label="Search messages"
            aria-pressed={searchOpen}
            data-testid="bot-search-toggle"
            onClick={() => (searchOpen ? setSearchOpen(false) : openSearch())}
          >
            <Search className="rw-icon" aria-hidden />
          </button>
          <div className="rw-topbar__inline-subviews" data-testid="bot-header-inline-subviews">
            {isRootBot && (
              <span className="rw-topbar__team-wrap">
                <button
                  type="button"
                  className={cx('rw-icon-btn', activeSubView === 'team' && 'rw-icon-btn--active')}
                  aria-label={
                    teamMemberCount > 0
                      ? `Team (${teamMemberCount} ${teamMemberCount === 1 ? 'team member' : 'team members'})`
                      : 'Team'
                  }
                  aria-pressed={activeSubView === 'team'}
                  data-testid="bot-team-toggle"
                  data-team-activity={hasTeamActivity ? 'true' : 'false'}
                  onClick={() => switchSubView(activeSubView === 'team' ? 'chat' : 'team')}
                >
                  <MessagesSquare className="rw-icon" aria-hidden />
                </button>
                {hasTeamActivity && (
                  <span
                    className="rw-topbar__team-dot"
                    data-testid="bot-team-activity-dot"
                    aria-hidden
                  />
                )}
              </span>
            )}
            {isRootBot && (
              <button
                type="button"
                className={cx('rw-icon-btn', activeSubView === 'boards' && 'rw-icon-btn--active')}
                aria-label="Boards"
                title="Boards"
                aria-pressed={activeSubView === 'boards'}
                data-testid="bot-boards-toggle"
                onClick={() => switchSubView(activeSubView === 'boards' ? 'chat' : 'boards')}
              >
                <Kanban className="rw-icon" aria-hidden />
              </button>
            )}
            {isRootBot && (
              <button
                type="button"
                className={cx('rw-icon-btn', activeSubView === 'members' && 'rw-icon-btn--active')}
                aria-label={
                  teamMemberCount > 0
                    ? `Members (${teamMemberCount} ${teamMemberCount === 1 ? 'team member' : 'team members'})`
                    : 'Members'
                }
                title={
                  teamMemberCount > 0
                    ? `Members (${teamMemberCount} ${teamMemberCount === 1 ? 'team member' : 'team members'})`
                    : 'Members'
                }
                aria-pressed={activeSubView === 'members'}
                data-testid="bot-members-toggle"
                onClick={() => switchSubView(activeSubView === 'members' ? 'chat' : 'members')}
              >
                <Users className="rw-icon" aria-hidden />
              </button>
            )}
            <button
              type="button"
              className={cx('rw-icon-btn', activeSubView === 'attachments' && 'rw-icon-btn--active')}
              aria-label={storedAttachmentCount > 0 ? `Attachments (${storedAttachmentCount})` : 'Attachments'}
              aria-pressed={activeSubView === 'attachments'}
              data-testid="bot-attachments-toggle"
              onClick={() => switchSubView(activeSubView === 'attachments' ? 'chat' : 'attachments')}
            >
              <Paperclip className="rw-icon" aria-hidden />
            </button>
            <button
              type="button"
              className={cx('rw-icon-btn', activeSubView === 'knowledge' && 'rw-icon-btn--active')}
              aria-label={storedKnowledgeCount > 0 ? `Knowledge (${storedKnowledgeCount})` : 'Knowledge'}
              aria-pressed={activeSubView === 'knowledge'}
              data-testid="bot-knowledge-toggle"
              onClick={() => switchSubView(activeSubView === 'knowledge' ? 'chat' : 'knowledge')}
            >
              <BookOpen className="rw-icon" aria-hidden />
            </button>
            <button
              type="button"
              className={cx('rw-icon-btn', activeSubView === 'routines' && 'rw-icon-btn--active')}
              aria-label={storedRoutinesCount > 0 ? `Routines (${storedRoutinesCount})` : 'Routines'}
              aria-pressed={activeSubView === 'routines'}
              data-testid="bot-routines-toggle"
              onClick={() => switchSubView(activeSubView === 'routines' ? 'chat' : 'routines')}
            >
              <CalendarClock className="rw-icon" aria-hidden />
            </button>
            <button
              type="button"
              className={cx('rw-icon-btn', activeSubView === 'workflows' && 'rw-icon-btn--active')}
              aria-label={storedWorkflowsCount > 0 ? `Workflows (${storedWorkflowsCount})` : 'Workflows'}
              aria-pressed={activeSubView === 'workflows'}
              data-testid="bot-workflows-toggle"
              onClick={() => switchSubView(activeSubView === 'workflows' ? 'chat' : 'workflows')}
            >
              <Workflow className="rw-icon" aria-hidden />
            </button>
            <span className="rw-topbar__tasks-wrap">
              <button
                type="button"
                className={cx('rw-icon-btn', activeSubView === 'tasks' && 'rw-icon-btn--active')}
                aria-label={activeTasksCount > 0 ? `Tasks (${activeTasksCount} active)` : 'Tasks'}
                title={
                  activeTasksCount > 0
                    ? formatBotActiveTasksTooltip(bot.activeTasks) || `Tasks (${activeTasksCount} active)`
                    : 'Tasks'
                }
                aria-pressed={activeSubView === 'tasks'}
                data-testid="bot-tasks-toggle"
                data-active-tasks={String(activeTasksCount)}
                onClick={() => switchSubView(activeSubView === 'tasks' ? 'chat' : 'tasks')}
              >
                <ListTodo className="rw-icon" aria-hidden />
              </button>
              {activeTasksCount > 0 && (
                <span
                  className="rw-topbar__tasks-dot"
                  data-testid="bot-tasks-active-dot"
                  aria-hidden
                />
              )}
            </span>
          </div>
          <span className="rw-topbar__menu-wrap">
            <button
              ref={menuTriggerRef}
              type="button"
              className={cx('rw-icon-btn', menuOpen && 'rw-icon-btn--active')}
              aria-label={headerActivity.ariaLabel}
              aria-expanded={menuOpen}
              aria-haspopup="dialog"
              data-testid="bot-menu"
              data-activity-tone={headerActivity.tone ?? 'none'}
              onClick={() => setMenuOpen((prev) => !prev)}
            >
              <EllipsisVertical className="rw-icon" aria-hidden />
            </button>
            {headerActivity.tone && (
              <span
                className={cx(
                  'rw-topbar__menu-activity-dot',
                  headerActivity.tone === 'amber'
                    ? 'rw-topbar__menu-activity-dot--amber'
                    : 'rw-topbar__menu-activity-dot--blue',
                )}
                data-testid="bot-menu-activity-dot"
                data-tone={headerActivity.tone}
                aria-hidden
              />
            )}
          </span>
        </div>
      </header>

      {bot.disabled && (
        <div
          className="rw-disabled-banner"
          role="status"
          data-testid="bot-disabled-banner"
          data-queued-count={String(bot.queuedCount ?? queuedMessages.length)}
        >
          <PauseCircle className="rw-icon-xs" aria-hidden />
          <span className="rw-disabled-banner__text">
            This bot is disabled. Routines are paused and incoming messages are queued
            {(bot.queuedCount ?? queuedMessages.length) > 0
              ? ` (${bot.queuedCount ?? queuedMessages.length} queued)`
              : ''}{' '}
            until enabled.
          </span>
          <button
            type="button"
            className="rw-btn rw-btn--sm rw-disabled-banner__btn"
            disabled={Boolean(degraded)}
            data-testid="bot-disabled-enable-btn"
            onClick={() => void setBotDisabled(bot.id, false)}
          >
            <Play className="rw-icon-2xs" aria-hidden />
            <span>Enable</span>
          </button>
        </div>
      )}

      {isSubBot && (
        <div
          className="rw-subbot-bar"
          data-testid="bot-subbot-banner"
          data-parent-bot-id={bot.parentBotId ?? ''}
        >
          <button
            type="button"
            className="rw-subbot-bar__parent-btn"
            data-testid="bot-subbot-parent-badge"
            onClick={handleOpenParentMembers}
          >
            <Users className="rw-icon-xs" aria-hidden />
            <span>
              Team member of <strong>{parentBot?.name ?? bot.parentBotId}</strong>
            </span>
          </button>
          {inheritedSectionName && (
            <span className="rw-subbot-bar__section-pill" data-testid="bot-subbot-section-badge">
              {inheritedSectionName}
            </span>
          )}
          {(bot.waitingApproval || bot.compacting || bot.cliManualControl || bot.busy || activeTasksCount > 0) && (
            <span
              className={cx(
                'rw-subbot-bar__status-pill',
                (bot.waitingApproval || (!bot.busy && activeTasksCount > 0)) && 'rw-subbot-bar__status-pill--waiting',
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

      {connectionStatus === 'reconnecting' && (
        <div className="rw-banner rw-banner--warn" role="status" data-testid="remote-reconnecting">
          <WifiOff className="rw-icon" aria-hidden />
          <span>Reconnecting live updates…</span>
        </div>
      )}

      {activeSubView === 'chat' &&
        (isCliBot ? (
          <div
            className="rw-controls-bar rw-cli-controls"
            data-testid="bot-cli-controls"
            data-cli-harness={bot.cliHarnessId ?? ''}
          >
            <div className="rw-cli-controls__info">
              <span className="rw-cli-pill" data-testid="bot-cli-header-badge">
                <Terminal className="rw-icon-xs" aria-hidden />
                <span>{cliBotHarnessDisplayName(bot.cliHarnessId)}</span>
              </span>
              <span
                className="rw-cli-meta rw-cli-meta--model"
                title={`Model: ${bot.cliModel || 'Default'}`}
                data-testid="bot-cli-model-display"
              >
                Model: {bot.cliModel || 'Default'}
              </span>
              {bot.cliReasoningEffort && (
                <span
                  className="rw-cli-meta rw-cli-meta--effort"
                  title={`Effort: ${bot.cliReasoningEffort}`}
                  data-testid="bot-cli-effort-display"
                >
                  Effort: {bot.cliReasoningEffort}
                </span>
              )}
              {(bot.compacting || bot.cliManualControl) && (
                <span className="rw-cli-pill rw-cli-pill--state" data-testid="bot-cli-session-state-badge">
                  {bot.compacting ? 'Compacting…' : 'Manual control'}
                </span>
              )}
            </div>
            <button
              type="button"
              className="rw-btn rw-btn--sm rw-cli-controls__configure"
              data-testid="bot-cli-configure"
              onClick={() => onEditBot(bot)}
            >
              Configure…
            </button>
          </div>
        ) : (
          <div className="rw-controls-bar" data-testid="bot-controls-bar">
            <select
              className="rw-select rw-select--compact rw-select--model"
              aria-label="Bot model"
              data-testid="bot-model"
              value={selectedModelValue}
              disabled={busy || models.length === 0}
              onChange={(event) => {
                const raw = event.target.value
                void setBotModel(bot.id, raw ? parseModelRefKey(raw) : null)
              }}
            >
              <option value="">{defaultModel ? `App default (${defaultModel.name})` : 'No model configured'}</option>
              {overrideMissing && bot.model && (
                <option value={modelRefKey(bot.model)}>
                  {bot.model.provider}/{bot.model.id} (unavailable)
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
                className="rw-select rw-select--compact rw-select--reasoning"
                aria-label="Bot reasoning effort"
                data-testid="bot-reasoning"
                value={activeReasoning}
                disabled={busy || supportedEfforts.length <= 1}
                onChange={(event) => {
                  const next = validReasoningEffort(event.target.value)
                  if (next) void setBotReasoningEffort(bot.id, next)
                }}
              >
                {supportedEfforts.map((level) => (
                  <option key={level} value={level}>
                    {formatReasoningOptionLabel(level, isHeaderCollapsed)}
                  </option>
                ))}
              </select>
            )}
          </div>
        ))}

      {cliUnavailable && (
        <div className="rw-banner rw-banner--error" role="alert" data-testid="bot-cli-unavailable-banner">
          <AlertTriangle className="rw-icon" aria-hidden />
          <span>{cliUnavailableReason}</span>
        </div>
      )}

      {activeSubView === 'team' && isRootBot ? (
        <TeamSubView
          bot={bot}
          onBack={() => switchSubView('chat')}
        />
      ) : activeSubView === 'boards' && isRootBot ? (
        <BoardsSubView
          bot={bot}
          onBack={() => switchSubView('chat')}
        />
      ) : activeSubView === 'members' && isRootBot ? (
        <MembersSubView
          bot={bot}
          onBack={() => switchSubView('team')}
          onNewConversation={onNewConversation}
          onDeleteBot={onDeleteBot}
        />
      ) : activeSubView === 'attachments' ? (
        <AttachmentsSubView
          bot={bot}
          onBack={() => switchSubView('chat')}
          onJumpToMessage={jumpFromOverlay}
          onPreviewImage={(item) => setImagePreview({ items: [item], index: 0 })}
          onRequestDelete={(record) => onRequestDeleteAttachment(bot.id, record)}
        />
      ) : activeSubView === 'knowledge' ? (
        <KnowledgeSubView
          bot={bot}
          onBack={() => switchSubView('chat')}
          onJumpToMessage={jumpFromOverlay}
          onRequestDelete={(item) => onRequestDeleteKnowledge(bot.id, item)}
          onOpenSkillLibrary={(ref) => useRemoteBots.getState().openSkillLibrary(ref ?? null)}
        />
      ) : activeSubView === 'routines' ? (
        <RoutinesSubView bot={bot} onBack={() => switchSubView('chat')} />
      ) : activeSubView === 'workflows' ? (
        <WorkflowsSubView bot={bot} onBack={() => switchSubView('chat')} />
      ) : activeSubView === 'tasks' ? (
        <TasksSubView bot={bot} onBack={() => switchSubView('chat')} onJumpToMessage={jumpFromOverlay} />
      ) : (
        <div className="rw-chat__body">
          {searchOpen && (
            <section className="rw-search-panel" aria-label="Search messages" data-testid="bot-search-panel">
              <div className="rw-search-bar">
                <Search className="rw-icon" aria-hidden />
                <input
                  ref={searchInputRef}
                  type="text"
                  className="rw-search-box__input"
                  placeholder={`Search messages with ${bot.name}…`}
                  aria-label="Search chat messages"
                  data-testid="bot-search-input"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.preventDefault()
                      setSearchOpen(false)
                    } else if (e.key === 'ArrowDown' && searchResults.length > 0) {
                      e.preventDefault()
                      setSearchActiveIndex((prev) => (prev + 1) % searchResults.length)
                    } else if (e.key === 'ArrowUp' && searchResults.length > 0) {
                      e.preventDefault()
                      setSearchActiveIndex((prev) => (prev - 1 + searchResults.length) % searchResults.length)
                    } else if (e.key === 'Enter' && searchResults.length > 0) {
                      e.preventDefault()
                      const target = searchResults[searchActiveIndex] ?? searchResults[0]
                      if (target) jumpFromOverlay(target.id)
                    }
                  }}
                />
                {searchQuery && (
                  <button
                    type="button"
                    className="rw-icon-btn"
                    aria-label="Clear search"
                    data-testid="bot-search-clear"
                    onClick={() => {
                      setSearchQuery('')
                      searchInputRef.current?.focus()
                    }}
                  >
                    <X className="rw-icon-xs" aria-hidden />
                  </button>
                )}
                <button
                  type="button"
                  className="rw-icon-btn"
                  aria-label="Close search"
                  data-testid="bot-search-close"
                  onClick={() => setSearchOpen(false)}
                >
                  <X className="rw-icon" aria-hidden />
                </button>
              </div>
              <div className="rw-search-results-wrap">
                {!searchQuery.trim() ? (
                  <div className="rw-search-status">Type keywords to search persisted messages.</div>
                ) : searchLoading ? (
                  <div className="rw-search-status">Searching…</div>
                ) : searchError ? (
                  <div className="rw-search-status rw-search-status--error">{searchError}</div>
                ) : searchCommitted && searchResults.length === 0 ? (
                  <div className="rw-search-status" data-testid="bot-search-empty">
                    No messages match &ldquo;{searchCommitted}&rdquo;
                  </div>
                ) : (
                  <ul className="rw-search-results" role="listbox" data-testid="bot-search-results">
                    {searchResults.map((hit, idx) => {
                      const author =
                        hit.kind === 'notification'
                          ? `${bot.name} · Notification`
                          : resolveMessageAuthor(hit.id, hit.role)
                      const hitPin = pinByMessageId.get(hit.id)
                      const parts = highlightSearchExcerpt(hit.excerpt, searchCommitted || searchQuery)
                      return (
                        <li key={hit.id}>
                          <button
                            type="button"
                            className={cx('rw-search-hit', idx === searchActiveIndex && 'rw-search-hit--active')}
                            data-testid="bot-search-result"
                            data-message-id={String(hit.id)}
                            onClick={() => jumpFromOverlay(hit.id)}
                          >
                            <span className="rw-search-hit__top">
                              <strong>{author}</strong>
                              <span className="rw-search-hit__right">
                                {hitPin && <Pin className="rw-icon-xs rw-pin-icon" aria-hidden />}
                                <time>{formatBotMessageTime(hit.at)}</time>
                              </span>
                            </span>
                            <span className="rw-search-hit__excerpt">
                              {parts.map((part, pIdx) =>
                                part.match ? (
                                  <mark key={pIdx} className="rw-search-mark">
                                    {part.text}
                                  </mark>
                                ) : (
                                  <span key={pIdx}>{part.text}</span>
                                ),
                              )}
                            </span>
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                )}
              </div>
            </section>
          )}

          {pinnedCount > 0 && (
            <button
              type="button"
              className="rw-pinned-bar"
              aria-expanded={pinsOpen}
              data-testid="bot-pinned-bar"
              onClick={() => setPinsOpen((prev) => !prev)}
            >
              <Pin className="rw-icon-xs rw-pin-icon" aria-hidden />
              <span className="rw-pinned-bar__count" data-testid="bot-pinned-count">
                {pinnedCount}
              </span>
              <span className="rw-pinned-bar__excerpt" data-testid="bot-pinned-bar-excerpt">
                {topPin?.excerpt || 'Pinned message'}
              </span>
              <ChevronDown className={cx('rw-icon-xs', pinsOpen && 'rw-rotated')} aria-hidden />
            </button>
          )}

          <div className="rw-transcript-wrap">
            <div
              ref={scrollerRef}
              className="rw-transcript"
              data-testid="bot-transcript"
              data-loaded-count={String(visibleItems.length)}
              data-pinned={pinned ? 'true' : 'false'}
              onScroll={() => {
                handleScroll()
                handleVirtualScroll()
              }}
              onWheel={(event) => handleWheel(event.deltaY)}
            >
              {loadingBotId === bot.id && !transcript ? (
                <div className="rw-empty">Opening {bot.name}…</div>
              ) : cliUnavailable && (!transcript || transcript.items.length === 0) ? (
                <div className="rw-empty" data-testid="bot-cli-unavailable-empty">
                  <strong>{cliBotHarnessDisplayName(bot.cliHarnessId)} unavailable</strong>
                  <p>{cliUnavailableReason}</p>
                </div>
              ) : !effectiveModel && (!transcript || transcript.items.length === 0) ? (
                <div className="rw-empty">
                  <strong>No AI model configured</strong>
                  <p>Configure an AI provider and model in OpenGit desktop Preferences to chat with {bot.name}.</p>
                </div>
              ) : !transcript || transcript.items.length === 0 ? (
                <div className="rw-intro">
                  <BotAvatar bot={bot} size="lg" />
                  <div className="rw-intro__name">{bot.name}</div>
                  {bot.about.trim() && <p className="rw-intro__about">{bot.about.trim()}</p>}
                  {conversationClearedAt !== null && (
                    <p className="rw-new-conv-banner" role="status" data-testid="bot-new-conversation-empty-state">
                      New conversation started. Prior chat history and model context were cleared.
                    </p>
                  )}
                  <p className="rw-intro__hint">Send a message to start this conversation.</p>
                </div>
              ) : null}

              {transcriptPagination?.hasMore && (
                <div className="rw-load-older" data-testid="bot-load-older">
                  <button
                    type="button"
                    className="rw-load-older__btn"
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
                        <LoaderCircle className="rw-icon-xs rw-spin" aria-hidden />
                        <span>Loading older messages…</span>
                      </>
                    ) : (
                      <span>Load older messages</span>
                    )}
                  </button>
                  {transcriptPagination.error && (
                    <div className="rw-load-older__error" role="alert" data-testid="bot-load-older-error">
                      {transcriptPagination.error}
                    </div>
                  )}
                </div>
              )}

              {visibleItems.length > 0 && (
                <div
                  ref={virtualListRef}
                  className="og-vlist"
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
                        const numericId =
                          item.kind === 'user' ||
                          item.kind === 'assistant' ||
                          item.kind === 'outgoing_bot_message' ||
                          item.kind === 'outgoing_cli_agent_message'
                            ? parseNumericMessageId(item.id)
                            : null
                        const pin = numericId !== null ? pinByMessageId.get(numericId) : undefined
                        const toolMessageId =
                          item.kind === 'tool' ? parseNumericMessageId(item.messageId) : null
                        const cachedToolOutput =
                          toolMessageId !== null ? toolOutputs?.[toolMessageId] : undefined
                        return (
                          <VirtualTranscriptRow key={itemKey} itemKey={itemKey} observe={observeVirtualItem}>
                            <TranscriptBubble
                              item={item}
                              showThinking={showThinking}
                              botId={bot.id}
                              botName={bot.name}
                              botAvatar={botAvatarSubject}
                              originBotName={originBotName}
                              originBotAvatar={originBotAvatar}
                              targetBotName={targetBotName}
                              targetBotAvatar={targetBotAvatar}
                              quoteAuthorLabel={quoteAuthorLabel}
                              pin={pin}
                              highlighted={highlighted}
                              highlightSeq={highlighted ? highlightState?.seq : undefined}
                              collapseSessionEpoch={`${conversationClearedAt ?? 0}:${reconnectEpoch}`}
                              messageCollapseMaxLines={messageCollapseMaxLines}
                              liveAttachmentIds={hasAttachments ? liveAttachmentIds : undefined}
                              deletedAttachmentIds={hasAttachments ? deletedAttachmentIds : undefined}
                              cachedToolOutput={cachedToolOutput}
                              onLoadToolOutput={item.kind === 'tool' ? handleLoadToolOutput : undefined}
                              onToast={pushToast}
                              onTogglePin={handleTogglePin}
                              onQuote={handleQuote}
                              onJumpToMessage={jumpToMessage}
                              onAnswerApproval={handleAnswerApproval}
                              onPreviewImage={handlePreviewImage}
                              onInspectAttachment={handleInspectAttachment}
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
                <TranscriptActivityRow label={activity.label} since={activity.since} />
              ) : bot.compacting ? (
                <TranscriptActivityRow label="Compacting…" />
              ) : null}
            </div>

            {transcriptPagination?.hasNewer ? (
              <div className="rw-jump-latest" data-testid="bot-jump-to-latest-banner">
                <span className="rw-jump-latest__label">
                  {transcriptPagination.liveUpdatesPending
                    ? 'Viewing older messages · New activity'
                    : 'Viewing older messages'}
                </span>
                <button
                  type="button"
                  className="rw-jump-latest__btn"
                  data-testid="bot-jump-to-latest-btn"
                  disabled={transcriptPagination.loadingLatest}
                  aria-busy={transcriptPagination.loadingLatest || undefined}
                  onClick={handleJumpToLatest}
                >
                  {transcriptPagination.loadingLatest ? (
                    <>
                      <LoaderCircle className="rw-icon-xs rw-spin" aria-hidden />
                      <span>Loading…</span>
                    </>
                  ) : (
                    <>
                      <ArrowDown className="rw-icon-xs" aria-hidden />
                      <span>Jump to latest</span>
                    </>
                  )}
                </button>
              </div>
            ) : !pinned ? (
              <button
                type="button"
                className="rw-scroll-bottom"
                aria-label="Scroll to latest"
                data-testid="bot-scroll-bottom"
                onClick={handleJumpToLatest}
              >
                <ArrowDown className="rw-icon" aria-hidden />
              </button>
            ) : null}
          </div>

          {queuedMessages.length > 0 && (
            <section
              className={cx('rw-queued', bot.disabled && 'rw-queued--paused')}
              aria-label="Queued messages"
              data-testid="bot-queued"
              data-paused={bot.disabled ? 'true' : 'false'}
            >
              <div className="rw-queued__head">
                <Clock className="rw-icon-xs" aria-hidden />
                <span>Queued ({queuedMessages.length})</span>
                {bot.disabled && (
                  <span
                    className="rw-queued__paused-pill"
                    data-testid="bot-queued-paused-indicator"
                  >
                    <PauseCircle className="rw-icon-2xs" aria-hidden />
                    <span>Paused · bot disabled</span>
                  </span>
                )}
              </div>
              <div className="rw-queued__list">
                {queuedMessages.map((item) => {
                  const canSteer = !bot.disabled && !isCliBot && (Boolean(transcript?.busy) || bot.busy) && !bot.compacting
                  const showSteer = !bot.disabled && !isCliBot && (canSteer || bot.compacting || item.steering) && !item.blockedReason
                  const showBlocked = !bot.disabled && Boolean(item.blockedReason)
                  return (
                    <div
                      key={item.id}
                      className={cx(
                        'rw-queued__item',
                        item.steering && 'rw-queued__item--steering',
                        showBlocked && 'rw-queued__item--blocked',
                      )}
                      data-testid="bot-queued-item"
                      data-steering={item.steering ? 'true' : 'false'}
                      data-blocked={showBlocked ? 'true' : 'false'}
                      data-paused={bot.disabled ? 'true' : 'false'}
                    >
                      <div className="rw-queued__content">
                        <div className="rw-queued__meta">
                          <span className="rw-queued__origin" data-testid="bot-queued-origin">
                            {formatQueuedOriginLabel(item.origin)}
                          </span>
                          {item.createdAt !== undefined && (
                            <span className="rw-queued__age" data-testid="bot-queued-age">
                              {formatSessionRelativeTime(item.createdAt)}
                            </span>
                          )}
                        </div>
                        {item.attachments?.length ? (
                          <MessageAttachments
                            botId={bot.id}
                            items={item.attachments}
                            liveAttachmentIds={liveAttachmentIds}
                            deletedAttachmentIds={deletedAttachmentIds}
                            onPreviewImage={(items, idx) => setImagePreview({ items, index: idx })}
                            onInspectAttachment={() => switchSubView('attachments')}
                          />
                        ) : null}
                        {item.text && <div className="rw-queued__text selectable">{item.text}</div>}
                        {showBlocked && item.blockedReason && (
                          <div
                            className="rw-queued__status rw-queued__status--blocked"
                            data-testid="bot-queued-blocked"
                          >
                            <AlertTriangle className="rw-icon-xs" aria-hidden />
                            <span>{item.blockedReason}</span>
                          </div>
                        )}
                        {!bot.disabled && !item.blockedReason && item.waitingRetry && (
                          <div
                            className="rw-queued__status rw-queued__status--retry"
                            data-testid="bot-queued-retry"
                          >
                            <Clock className="rw-icon-xs" aria-hidden />
                            <span>{item.lastError ? `Waiting to retry: ${item.lastError}` : 'Waiting to retry…'}</span>
                          </div>
                        )}
                      </div>
                      <div className="rw-queued__actions">
                        {showSteer && (
                          <button
                            type="button"
                            className="rw-btn rw-btn--sm"
                            disabled={item.steering || bot.compacting || !canSteer}
                            data-testid="bot-queued-steer"
                            {...composerActionFocusProps}
                            onClick={() => void steerQueuedMessage(bot.id, item.id)}
                          >
                            {item.steering ? (
                              <LoaderCircle className="rw-icon rw-spin" aria-hidden />
                            ) : (
                              <CornerDownRight className="rw-icon" aria-hidden />
                            )}
                            <span>{item.steering ? 'Steering…' : 'Steer'}</span>
                          </button>
                        )}
                        {!item.steering && (
                          <button
                            type="button"
                            className="rw-icon-btn"
                            aria-label="Remove queued message"
                            data-testid="bot-queued-remove"
                            {...composerActionFocusProps}
                            onClick={() => void removeQueuedMessage(bot.id, item.id)}
                          >
                            <X className="rw-icon" aria-hidden />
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
            className={cx('rw-composer', dropping && 'rw-composer--dropping')}
            data-testid="bot-composer"
            onDragOver={(e) => {
              e.preventDefault()
              if (effectiveModel) setDropping(true)
            }}
            onDragLeave={() => setDropping(false)}
            onDrop={handleDrop}
          >
            {pendingQuote && (
              <div className="rw-composer__quote" data-testid="bot-composer-quote">
                <div className="rw-composer__quote-body">
                  <span className="rw-composer__quote-label">
                    Replying to{' '}
                    {resolveQuoteAuthorLabel(pendingQuote, {
                      currentBotName: bot.name,
                      resolveBotName: (id) => botNameById.get(id),
                    })}
                  </span>
                  <span className="rw-composer__quote-excerpt">{pendingQuote.excerpt}</span>
                </div>
                <button
                  type="button"
                  className="rw-icon-btn"
                  aria-label="Remove quote"
                  data-testid="bot-composer-quote-clear"
                  {...composerActionFocusProps}
                  onClick={() => setPendingQuote(bot.id, null)}
                >
                  <X className="rw-icon" aria-hidden />
                </button>
              </div>
            )}

            {pendingUploads.length > 0 && (
              <div className="rw-composer__pending" data-testid="bot-attachments">
                {pendingUploads.map((item) => (
                  <span key={item.upload.uploadId} className="rw-chip rw-chip--pending">
                    {item.previewUrl ? (
                      <button
                        type="button"
                        className="rw-chip__preview-btn"
                        aria-label={`Preview ${item.upload.name}`}
                        {...composerActionAttrProps}
                        onClick={() =>
                          setImagePreview({
                            items: [{ key: item.upload.uploadId, name: item.upload.name, src: item.previewUrl! }],
                            index: 0,
                          })
                        }
                      >
                        <img className="rw-chip__thumb" src={item.previewUrl} alt="" />
                        <span className="rw-chip__name">{item.upload.name}</span>
                      </button>
                    ) : (
                      <>
                        <FileText className="rw-icon" aria-hidden />
                        <span className="rw-chip__name">{item.upload.name}</span>
                      </>
                    )}
                    <button
                      type="button"
                      className="rw-chip__remove"
                      aria-label={`Remove ${item.upload.name}`}
                      {...composerActionFocusProps}
                      onClick={() => removePendingUpload(item.upload.uploadId)}
                    >
                      <X className="rw-icon-xs" aria-hidden />
                    </button>
                  </span>
                ))}
              </div>
            )}

            {imagesUnsupported && effectiveModel && (
              <div className="rw-composer__note" data-testid="bot-no-images">
                {effectiveModel.name} does not support image attachments.
              </div>
            )}

            <div className="rw-composer__input-wrap">
              <textarea
                ref={inputRef}
                className="rw-composer__textarea"
                rows={2}
                enterKeyHint={getComposerEnterKeyHint(isMobileComposerPlatform())}
                placeholder={
                  recall.isActive
                    ? ''
                    : cliUnavailable
                      ? `${cliBotHarnessDisplayName(bot.cliHarnessId)} is unavailable…`
                      : !effectiveModel
                        ? 'Configure an AI model in OpenGit desktop…'
                        : busy
                          ? `Queue a follow-up for ${bot.name}…`
                          : `Message ${bot.name}…`
                }
                aria-label={`Message ${bot.name}`}
                data-testid="bot-input"
                disabled={!effectiveModel || cliUnavailable}
                value={draft}
                onChange={(e) => setDraft(bot.id, e.target.value)}
                onCompositionStart={() => {
                  isComposingRef.current = true
                }}
                onCompositionEnd={() => {
                  isComposingRef.current = false
                }}
                onBlur={() => {
                  isComposingRef.current = false
                  recall.dismiss()
                }}
                onPaste={handlePaste}
                onKeyDown={(e) => {
                  if (recall.onKeyDown(e)) return
                  if (e.key === 'Escape' && pendingQuote) {
                    e.preventDefault()
                    setPendingQuote(bot.id, null)
                    return
                  }
                  if (
                    resolveComposerKeyDown({
                      key: e.key,
                      shiftKey: e.shiftKey,
                      ctrlKey: e.ctrlKey,
                      altKey: e.altKey,
                      metaKey: e.metaKey,
                      isComposingSession: isComposingRef.current,
                      keyCode: e.nativeEvent?.keyCode ?? e.keyCode,
                      which: e.nativeEvent?.which ?? e.which,
                      isMobilePlatform: isMobileComposerPlatform(),
                    }) === 'submit'
                  ) {
                    e.preventDefault()
                    handleSend()
                  }
                }}
              />
              <ChatComposerGhost text={recall.ghostText} testIdPrefix="bot-input" />
            </div>

            <div className="rw-composer__actions">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                hidden
                data-testid="bot-file-input"
                onChange={handleFileInput}
              />
              <input
                ref={cameraInputRef}
                type="file"
                accept="image/*"
                capture="environment"
                hidden
                data-testid="bot-camera-input"
                onChange={handleFileInput}
              />
              <div className="rw-composer__left">
                <button
                  type="button"
                  className="rw-icon-btn"
                  aria-label="Attach files"
                  title="Attach files"
                  disabled={!effectiveModel || uploadingFiles}
                  data-testid="bot-attach"
                  {...composerActionFocusProps}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Paperclip className="rw-icon" aria-hidden />
                </button>
                <button
                  type="button"
                  className="rw-icon-btn rw-mobile-only"
                  aria-label="Take photo"
                  title="Take photo"
                  disabled={!effectiveModel || uploadingFiles}
                  data-testid="bot-camera"
                  {...composerActionFocusProps}
                  onClick={() => cameraInputRef.current?.click()}
                >
                  <Camera className="rw-icon" aria-hidden />
                </button>
                {uploadingFiles && <span className="rw-uploading-label">Uploading…</span>}
              </div>

              <div className="rw-composer__right">
                {busy && (
                  <button
                    type="button"
                    className="rw-btn rw-btn--danger rw-btn--sm"
                    data-testid="bot-abort"
                    {...composerActionFocusProps}
                    onClick={() => void abortBot(bot.id)}
                  >
                    <Square className="rw-icon" aria-hidden />
                    <span>Stop</span>
                  </button>
                )}
                <button
                  type="button"
                  className="rw-btn rw-btn--primary rw-btn--sm"
                  disabled={!canSend}
                  data-testid="bot-send"
                  {...composerActionFocusProps}
                  onClick={handleSend}
                >
                  <Send className="rw-icon" aria-hidden />
                  <span>{busy ? 'Queue' : 'Send'}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {menuOpen && (
        <BotOverflowSheet
          bot={bot}
          isSubBot={isSubBot}
          isCliBot={isCliBot}
          degraded={Boolean(degraded)}
          activeSubView={activeSubView}
          teamMemberCount={teamMemberCount}
          teamActiveMemberCount={teamActiveMemberCount}
          hasTeamActivity={hasTeamActivity}
          activeTasksCount={activeTasksCount}
          storedAttachmentCount={storedAttachmentCount}
          storedKnowledgeCount={storedKnowledgeCount}
          storedRoutinesCount={storedRoutinesCount}
          storedWorkflowsCount={storedWorkflowsCount}
          pinnedCount={pinnedCount}
          showThinkingAndTools={showThinkingAndTools}
          hiddenCount={hiddenCount}
          canCompact={canCompact}
          canStartNewConversation={canStartNewConversation}
          pushDeviceActive={pushDeviceActive}
          effectiveTheme={effectiveTheme}
          canInstall={canInstall}
          onSelectSubView={(view) => switchSubView(view)}
          onOpenPinnedMessages={() => {
            switchSubView('chat')
            setPinsOpen(true)
          }}
          onToggleTraces={() => void setBotShowThinkingAndTools(bot.id, !showThinkingAndTools)}
          onMarkRead={() => void markRead(bot.id)}
          onTogglePin={() => void setBotPinned(bot.id, !bot.pinned)}
          onToggleDisabled={() => void setBotDisabled(bot.id, !bot.disabled)}
          onMoveToSection={() => onMoveBotToSection(bot)}
          onCompact={() => onCompactBot(bot)}
          onEdit={() => onEditBot(bot)}
          onNewConversation={() => onNewConversation(bot)}
          onDelete={() => onDeleteBot(bot)}
          onOpenPush={onOpenPush}
          onToggleTheme={toggleTheme}
          onInstall={() => void triggerInstall()}
          onLogout={() => void logout()}
          onClose={closeBotMenu}
        />
      )}

      {pinsOpen && (
        <div className="rw-backdrop" role="dialog" aria-modal="true" aria-label="Pinned messages" data-testid="bot-pinned-popover" onClick={() => setPinsOpen(false)}>
          <div className="rw-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="rw-sheet__head">
              <h2>Pinned messages ({pinnedCount})</h2>
              <button
                type="button"
                className="rw-icon-btn"
                aria-label="Close pinned messages"
                data-testid="bot-pinned-popover-close"
                onClick={() => setPinsOpen(false)}
              >
                <X className="rw-icon" aria-hidden />
              </button>
            </div>
            <div className="rw-sheet__body">
              {!pinsLoaded && pinsError ? (
                <div className="rw-empty rw-empty--error" data-testid="bot-pinned-error">
                  <strong>Could not load pinned messages</strong>
                  <p>{pinsError}</p>
                  <button
                    type="button"
                    className="rw-btn rw-btn--sm"
                    data-testid="bot-pinned-retry"
                    onClick={() => void loadBotPins(bot.id, { force: true })}
                  >
                    Retry
                  </button>
                </div>
              ) : !pinsLoaded || (pinsLoading && pinnedMessages.length === 0) ? (
                <div className="rw-empty" data-testid="bot-pinned-loading">
                  Loading pinned messages…
                </div>
              ) : pinnedMessages.length === 0 ? (
                <div className="rw-empty" data-testid="bot-pinned-empty">
                  No pinned messages yet.
                </div>
              ) : (
                <ul className="rw-pinned-list" data-testid="bot-pinned-list">
                  {pinnedMessages.map((pin) => {
                    const author = resolveMessageAuthor(pin.messageId, pin.role)
                    const attribution = formatPinAttributionLabel(pin.pinnedBy)
                    return (
                      <li
                        key={pin.messageId}
                        className="rw-pinned-item"
                        data-testid="bot-pinned-item"
                        data-message-id={String(pin.messageId)}
                      >
                        <button
                          type="button"
                          className="rw-pinned-item__main"
                          data-testid="bot-pinned-item-jump"
                          onClick={() => jumpFromOverlay(pin.messageId)}
                        >
                          <span className="rw-pinned-item__top">
                            <strong>{author}</strong>
                            <time>{formatBotMessageTime(pin.at)}</time>
                          </span>
                          <span className="rw-pinned-item__excerpt">{pin.excerpt || '(no text)'}</span>
                          <span className="rw-pinned-item__attr" data-testid="bot-pinned-item-attribution">
                            {attribution}
                          </span>
                        </button>
                        <button
                          type="button"
                          className="rw-icon-btn"
                          aria-label="Unpin message"
                          data-testid="bot-pinned-item-unpin"
                          onClick={() => void setMessagePinned(bot.id, pin.messageId, false)}
                        >
                          <PinOff className="rw-icon" aria-hidden />
                        </button>
                      </li>
                    )
                  })}
                </ul>
              )}
            </div>
          </div>
        </div>
      )}

      {imagePreview && (
        <ImageLightbox
          items={imagePreview.items}
          activeIndex={imagePreview.index}
          onSelect={(index) => setImagePreview((prev) => (prev ? { ...prev, index } : null))}
          onClose={() => setImagePreview(null)}
        />
      )}
    </section>
  )
}

export function App() {
  const authStatus = useRemoteBots((state) => state.authStatus)
  const bots = useRemoteBots((state) => state.bots)
  const groups = useRemoteBots((state) => state.groups)
  const degraded = useRemoteBots((state) => state.degraded)
  const activeBotId = useRemoteBots((state) => state.activeBotId)
  const skillLibraryOpen = useRemoteBots((state) => state.skillLibraryOpen)
  const notificationsOpen = useRemoteBots((state) => state.notificationsOpen)
  const models = useRemoteBots((state) => state.models)
  const defaultModel = useRemoteBots((state) => state.defaultModel)
  const cliHarnesses = useRemoteBots((state) => state.cliHarnesses)
  const mcpServers = useRemoteBots((state) => state.mcpServers)
  const themePreference = useRemoteBots((state) => state.themePreference)
  const serverTheme = useRemoteBots((state) => state.serverTheme)
  const zoomPercent = useRemoteBots((state) => state.zoomPercent)
  const messageCollapseMaxLines = useRemoteBots((state) => state.messageCollapseMaxLines)
  const toasts = useRemoteBots((state) => state.toasts)

  useLayoutEffect(() => {
    applyMessageCollapseMaxHeightCssVar(document.documentElement, messageCollapseMaxLines)
  }, [messageCollapseMaxLines])

  const {
    bootstrap,
    openBot,
    openNotifications,
    closeNotifications,
    syncRouteFromLocation,
    createBot,
    updateBot,
    setBotAvatarImage,
    removeBotAvatarImage,
    setBotGroup,
    deleteBot,
    deleteGroup,
    compactBot,
    newConversation,
    deleteBotAttachment,
    deleteBotKnowledge,
    pushToast,
    dismissToast,
  } = useRemoteBots.getState()

  const isDesktopSplitPane = useIsDesktopSplitPane()
  useKeyboardViewportSync()
  const [botDialog, setBotDialog] = useState<{ mode: 'create' } | { mode: 'edit'; bot: RemoteWebBotSummary } | null>(
    null,
  )
  const [moveBotTargetId, setMoveBotTargetId] = useState<string | null>(null)
  const [compactTarget, setCompactTarget] = useState<RemoteWebBotSummary | null>(null)
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null)
  const [pushSheetOpen, setPushSheetOpen] = useState(false)
  const [pushDeviceActive, setPushDeviceActive] = useState(false)
  const [preferredSidebarWidth, setPreferredSidebarWidth] = useState<number>(() => readStoredSidebarWidth())
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1280,
  )
  const [isResizingSidebar, setIsResizingSidebar] = useState(false)

  const rootRef = useRef<HTMLDivElement>(null)
  const sidebarRef = useRef<HTMLElement>(null)
  const resizerRef = useRef<HTMLDivElement>(null)
  const sidebarDragRef = useRef<{
    pointerId: number
    startX: number
    startWidth: number
    latestWidth: number | null
  } | null>(null)

  const zoomFactor = zoomPercentToFactor(zoomPercent)
  const effectiveViewportWidth = viewportWidth / zoomFactor
  const sidebarBounds = getSidebarWidthBounds(effectiveViewportWidth)
  const renderedSidebarWidth = clampSidebarWidth(preferredSidebarWidth, effectiveViewportWidth)

  useLayoutEffect(() => {
    applySidebarWidthProperty(rootRef.current, renderedSidebarWidth)
  }, [renderedSidebarWidth])

  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  useEffect(() => {
    if (authStatus !== 'authenticated') {
      sidebarDragRef.current = null
      setIsResizingSidebar(false)
      setPushSheetOpen(false)
      setPushDeviceActive(false)
      setMoveBotTargetId(null)
      return
    }
    let active = true
    void remoteApi
      .getPushDeviceState()
      .then((res) => {
        if (active) setPushDeviceActive(Boolean(res.device?.enabled))
      })
      .catch(() => {
        // Non-fatal: push status will load when sheet opens.
      })
    return () => {
      active = false
    }
  }, [authStatus])

  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator) || !navigator.serviceWorker) return
    const onSwMessage = (event: MessageEvent) => {
      const data = event.data as { type?: unknown; botId?: unknown; notificationId?: unknown } | null
      if (!data || typeof data !== 'object') return
      if (data.type === SW_OPEN_NOTIFICATION_MESSAGE) {
        const targetId =
          typeof data.notificationId === 'string' && data.notificationId.trim() ? data.notificationId.trim() : null
        void openNotifications(targetId)
        return
      }
      if (data.type === SW_OPEN_BOT_CHAT_MESSAGE && typeof data.botId === 'string' && data.botId.trim()) {
        void openBot(data.botId.trim())
        return
      }
      if (data.type === SW_PUSH_SUBSCRIPTION_CHANGED_MESSAGE && authStatus === 'authenticated') {
        void remoteApi
          .getPushDeviceState()
          .then((res) => setPushDeviceActive(Boolean(res.device?.enabled)))
          .catch(() => undefined)
      }
    }
    navigator.serviceWorker.addEventListener('message', onSwMessage)
    return () => {
      navigator.serviceWorker.removeEventListener('message', onSwMessage)
    }
  }, [authStatus, openBot, openNotifications])

  useEffect(() => {
    if (!moveBotTargetId) return
    const target = bots.find((candidate) => candidate.id === moveBotTargetId)
    if (!target || target.parentBotId !== null) {
      setMoveBotTargetId(null)
    }
  }, [bots, moveBotTargetId])

  const handleSidebarResizeStart = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!event.isPrimary || (event.pointerType === 'mouse' && event.button !== 0)) return
    event.preventDefault()
    const measured = sidebarRef.current ? Math.round(sidebarRef.current.getBoundingClientRect().width / zoomFactor) : 0
    const startWidth = measured > 0 ? measured : renderedSidebarWidth
    sidebarDragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth,
      latestWidth: null,
    }
    setIsResizingSidebar(true)
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // Synthetic pointer events in tests may not have an active pointer to capture.
    }
  }

  const handleSidebarResizeMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = sidebarDragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const next = clampSidebarWidth(
      drag.startWidth + (event.clientX - drag.startX) / zoomFactor,
      window.innerWidth / zoomFactor,
    )
    if (next !== drag.latestWidth) {
      drag.latestWidth = next
      applySidebarWidthProperty(rootRef.current, next)
      resizerRef.current?.setAttribute('aria-valuenow', String(next))
    }
  }

  const finishSidebarResize = (event: ReactPointerEvent<HTMLDivElement>, commit: boolean) => {
    const drag = sidebarDragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    sidebarDragRef.current = null
    setIsResizingSidebar(false)
    try {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
    } catch {
      // Ignore release errors when pointer capture already ended.
    }
    if (commit && drag.latestWidth !== null) {
      const persisted = writeStoredSidebarWidth(drag.latestWidth)
      setPreferredSidebarWidth(persisted)
    } else if (!commit) {
      applySidebarWidthProperty(rootRef.current, renderedSidebarWidth)
      resizerRef.current?.setAttribute('aria-valuenow', String(renderedSidebarWidth))
    }
  }

  const resetSidebarWidth = () => {
    const persisted = writeStoredSidebarWidth(REMOTE_SIDEBAR_DEFAULT_WIDTH)
    setPreferredSidebarWidth(persisted)
    const nextRendered = clampSidebarWidth(persisted, window.innerWidth / zoomFactor)
    applySidebarWidthProperty(rootRef.current, nextRendered)
    resizerRef.current?.setAttribute('aria-valuenow', String(nextRendered))
  }

  const handleSidebarResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const next = computeKeyboardSidebarWidth(event.key, {
      currentWidth: renderedSidebarWidth,
      viewportWidth: effectiveViewportWidth,
      shiftKey: event.shiftKey,
    })
    if (next === null) return
    event.preventDefault()
    const persisted = writeStoredSidebarWidth(next)
    setPreferredSidebarWidth(persisted)
  }

  useEffect(() => {
    void bootstrap()
  }, [bootstrap])

  useEffect(() => {
    const onPopState = () => syncRouteFromLocation()
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [syncRouteFromLocation])

  useEffect(() => {
    if (themePreference !== 'system' || typeof window.matchMedia !== 'function') return
    const media = window.matchMedia('(prefers-color-scheme: light)')
    const sync = () => applyDocumentTheme(resolveEffectiveTheme('system', serverTheme))
    media.addEventListener?.('change', sync)
    return () => media.removeEventListener?.('change', sync)
  }, [themePreference, serverTheme])

  const activeBot = activeBotId ? (bots.find((bot) => bot.id === activeBotId) ?? null) : null
  const moveBotTarget = moveBotTargetId
    ? (bots.find((candidate) => candidate.id === moveBotTargetId && candidate.parentBotId === null) ?? null)
    : null

  const requestDeleteBot = (bot: RemoteWebBotSummary) => {
    if (bot.parentBotId !== null) {
      setConfirmState({
        title: `Delete team member "${bot.name}"?`,
        description:
          'Any active session will be stopped and the team member’s home folder, transcript, and team cursor will be permanently deleted. Team activity history will be retained.',
        confirmLabel: 'Delete team member',
        onConfirm: () => deleteBot(bot.id),
      })
      return
    }
    const memberCount =
      bot.team?.memberCount ?? bots.filter((candidate) => candidate.parentBotId === bot.id).length
    const description =
      memberCount > 0
        ? `Any active session will be stopped, all conversation history and attachments will be permanently deleted, and ${memberCount} ${memberCount === 1 ? 'team member' : 'team members'} plus the team activity history will also be permanently deleted.`
        : 'Any active session will be stopped, and all conversation history and attachments will be permanently deleted.'
    setConfirmState({
      title: `Delete "${bot.name}"?`,
      description,
      confirmLabel: 'Delete bot',
      onConfirm: () => deleteBot(bot.id),
    })
  }

  const requestDeleteGroup = (group: BotGroup, botCount: number) => {
    if (botCount <= 0) {
      void deleteGroup(group.id)
      return
    }
    setConfirmState({
      title: `Delete section "${group.name}"?`,
      description: `${botCount === 1 ? '1 bot' : `${botCount} bots`} in this section will move to Ungrouped. No bots or conversation history will be deleted.`,
      confirmLabel: 'Delete section',
      onConfirm: async () => {
        await deleteGroup(group.id)
      },
    })
  }

  const requestDeleteAttachment = (botId: string, record: RemoteWebAttachmentRecord) => {
    setConfirmState({
      title: `Delete "${record.originalName}"?`,
      description:
        'This permanently removes the stored file and search index entry. Originating messages remain in history with a deleted chip.',
      confirmLabel: 'Delete attachment',
      onConfirm: async () => {
        await deleteBotAttachment(botId, record.id)
      },
    })
  }

  const requestDeleteKnowledge = (botId: string, item: BotKnowledgeItem) => {
    const kind = item.kind
    const title = kind === 'skill' ? 'Remove skill?' : kind === 'memory' ? 'Remove memory?' : 'Remove rule?'
    const confirmLabel = kind === 'skill' ? 'Remove skill' : kind === 'memory' ? 'Remove memory' : 'Remove rule'
    const description =
      kind === 'skill'
        ? `${item.name ?? `Skill #${item.id}`}${item.description ? ` — ${item.description}` : ''}. Linked attachments will also be deleted.`
        : kind === 'memory'
          ? `${item.name ?? `Memory #${item.id}`}${item.description ? ` — ${item.description}` : ''}. Tag links and any linked attachments will also be deleted.`
          : item.content
    setConfirmState({
      title,
      description,
      confirmLabel,
      onConfirm: async () => {
        await deleteBotKnowledge(botId, item.id)
      },
    })
  }

  const requestNewConversation = (bot: RemoteWebBotSummary) => {
    const copy = buildNewConversationConfirmationCopy(bot)
    setConfirmState({
      title: copy.title,
      description: copy.lead,
      body: (
        <div className="rw-new-conv-dialog" data-testid="new-conversation-confirm-body">
          {copy.queuedWarning && (
            <div className="rw-new-conv-warning" role="alert" data-testid="new-conversation-queued-warning">
              {copy.queuedWarning}
            </div>
          )}
          <div className="rw-new-conv-heading">Permanently deleted:</div>
          <ul className="rw-new-conv-list">
            {copy.deletedItems.map((item, idx) => (
              <li key={idx}>{item}</li>
            ))}
          </ul>
          <p className="rw-new-conv-preserved">{copy.preservedSummary}</p>
        </div>
      ),
      confirmLabel: copy.confirmLabel,
      danger: true,
      onConfirm: async () => {
        await newConversation(bot.id)
      },
    })
  }

  return (
    <div ref={rootRef} className="rw-root">
      {authStatus === 'checking' ? (
        <main className="rw-loading" data-testid="remote-loading">
          <LoaderCircle className="rw-icon-lg rw-spin" aria-hidden />
          <span>Connecting…</span>
        </main>
      ) : authStatus === 'offline' ? (
        <OfflineScreen />
      ) : authStatus === 'unauthenticated' ? (
        <LoginScreen />
      ) : (
        <div
          className={cx(
            'rw-shell',
            activeBot || skillLibraryOpen || notificationsOpen ? 'rw-shell--chat-open' : 'rw-shell--list-open',
            isResizingSidebar && 'rw-shell--resizing',
          )}
          data-testid="remote-app-shell"
        >
          <BotListPanel
            sidebarRef={sidebarRef}
            showRowActions={isDesktopSplitPane}
            pushDeviceActive={pushDeviceActive}
            onOpenPush={() => setPushSheetOpen(true)}
            onNewBot={() => setBotDialog({ mode: 'create' })}
            onNewConversation={requestNewConversation}
            onEditBot={(bot) => setBotDialog({ mode: 'edit', bot })}
            onDeleteBot={requestDeleteBot}
            onMoveBotToSection={(bot) => setMoveBotTargetId(bot.id)}
            onRequestDeleteGroup={requestDeleteGroup}
          />
          <div
            ref={resizerRef}
            className={cx('rw-sidebar-resizer', isResizingSidebar && 'rw-sidebar-resizer--dragging')}
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize bot list"
            aria-valuemin={sidebarBounds.min}
            aria-valuemax={sidebarBounds.max}
            aria-valuenow={renderedSidebarWidth}
            title="Drag to resize bot list (double-click to reset)"
            data-testid="remote-sidebar-resizer"
            tabIndex={0}
            onPointerDown={handleSidebarResizeStart}
            onPointerMove={handleSidebarResizeMove}
            onPointerUp={(event) => finishSidebarResize(event, true)}
            onPointerCancel={(event) => finishSidebarResize(event, false)}
            onLostPointerCapture={(event) => finishSidebarResize(event, true)}
            onDoubleClick={resetSidebarWidth}
            onKeyDown={handleSidebarResizeKeyDown}
          />
          <main className="rw-main">
            {notificationsOpen ? (
              <NotificationsView onBack={() => closeNotifications()} />
            ) : skillLibraryOpen ? (
              <SkillLibrarySubView onBack={() => useRemoteBots.getState().closeSkillLibrary()} />
            ) : activeBot ? (
              <BotChatPanel
                bot={activeBot}
                pushDeviceActive={pushDeviceActive}
                onOpenPush={() => setPushSheetOpen(true)}
                onEditBot={(bot) => setBotDialog({ mode: 'edit', bot })}
                onMoveBotToSection={(bot) => setMoveBotTargetId(bot.id)}
                onCompactBot={(bot) => {
                  if (bot.backend === 'cli-agent') {
                    void compactBot(bot.id)
                  } else {
                    setCompactTarget(bot)
                  }
                }}
                onNewConversation={requestNewConversation}
                onDeleteBot={requestDeleteBot}
                onRequestDeleteAttachment={requestDeleteAttachment}
                onRequestDeleteKnowledge={requestDeleteKnowledge}
              />
            ) : (
              <div className="rw-desktop-placeholder">
                <BotMessageSquare className="rw-icon-xl" aria-hidden />
                <h2>Select a bot</h2>
                <p>Pick a bot from the list or create a new one to start chatting.</p>
              </div>
            )}
          </main>
        </div>
      )}

      {botDialog && (
        <BotFormDialog
          bot={botDialog.mode === 'edit' ? botDialog.bot : null}
          existingBots={bots}
          groups={groups}
          models={models}
          defaultModel={defaultModel}
          cliHarnesses={cliHarnesses}
          mcpServers={mcpServers}
          onClose={() => setBotDialog(null)}
          onCreate={(data) => createBot(data)}
          onUpdate={(botId, data) => updateBot(botId, data)}
          onSetAdminAccess={(botId, adminAccess) => useRemoteBots.getState().setBotAdminAccess(botId, adminAccess)}
          onUploadAvatarImage={(botId, file) => setBotAvatarImage(botId, file)}
          onRemoveAvatarImage={(botId) => removeBotAvatarImage(botId)}
          onCreateImageUploadError={(botName, message) =>
            pushToast(
              'error',
              'Avatar image could not be uploaded',
              `${message} "${botName}" was created with its emoji avatar instead.`,
            )
          }
          onToast={pushToast}
        />
      )}

      {compactTarget && (
        <CompactDialog
          botName={compactTarget.name}
          onClose={() => setCompactTarget(null)}
          onConfirm={async (instructions) => {
            await compactBot(compactTarget.id, instructions)
          }}
        />
      )}

      {confirmState && (
        <ConfirmDialog
          title={confirmState.title}
          description={confirmState.description}
          body={confirmState.body}
          confirmLabel={confirmState.confirmLabel}
          danger={confirmState.danger}
          onClose={() => setConfirmState(null)}
          onConfirm={confirmState.onConfirm}
        />
      )}

      {pushSheetOpen && (
        <PushNotificationSheet
          onClose={() => setPushSheetOpen(false)}
          onDeviceChange={(next) => setPushDeviceActive(Boolean(next?.enabled))}
        />
      )}

      {moveBotTarget && (
        <MoveBotSectionSheet
          bot={moveBotTarget}
          groups={groups}
          degraded={Boolean(degraded)}
          onSelectGroup={(groupId) => void setBotGroup(moveBotTarget.id, groupId)}
          onClose={() => setMoveBotTargetId(null)}
        />
      )}

      {toasts.length > 0 && (
        <div className="rw-toasts" aria-live="polite">
          {toasts.map((toast) => (
            <div
              key={toast.id}
              className={cx('rw-toast', `rw-toast--${toast.tone}`)}
              data-testid="remote-toast"
            >
              <div className="rw-toast__body">
                <strong>{toast.title}</strong>
                {toast.detail && <div>{toast.detail}</div>}
              </div>
              <button type="button" className="rw-icon-btn" aria-label="Dismiss" onClick={() => dismissToast(toast.id)}>
                <X className="rw-icon-xs" aria-hidden />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
