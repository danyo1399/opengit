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
  BellRing,
  BookMarked,
  BookOpen,
  BotMessageSquare,
  CalendarClock,
  Camera,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  Clock,
  CornerDownRight,
  Download,
  EllipsisVertical,
  Eye,
  EyeOff,
  FileText,
  FolderInput,
  FolderPlus,
  GripVertical,
  Hourglass,
  KeyRound,
  ListTodo,
  LoaderCircle,
  LogOut,
  Minimize2,
  Moon,
  Paperclip,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Radio,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Square,
  Sun,
  Terminal,
  Trash2,
  WifiOff,
  Workflow,
  X,
  ZoomIn,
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
  type BotGroup,
  type BotKnowledgeItem,
  type BotMessagePin,
  type BotMessageSearchHit,
  type BotRenderSection,
} from '@shared/bots'
import type {
  RemoteWebAttachmentRecord,
  RemoteWebBotSummary,
  RemoteWebUploadedAttachment,
} from '@shared/remoteWeb'
import {
  AI_REASONING_EFFORT_LABELS,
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
import { ChannelSubView } from './components/ChannelSubView'
import { BotFormDialog, CompactDialog, ConfirmDialog, ImageLightbox } from './components/Dialogs'
import { DisplayZoomControl, DisplayZoomSheet } from './components/DisplayZoomControl'
import { KnowledgeSubView } from './components/KnowledgeSubView'
import { SkillLibrarySubView } from './components/SkillLibrarySubView'
import { PushNotificationSheet } from './components/PushNotificationSheet'
import { RoutinesSubView } from './components/RoutinesSubView'
import { TasksSubView } from './components/TasksSubView'
import { WorkflowsSubView } from './components/WorkflowsSubView'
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
import { formatZoomPercent, isDefaultZoom, zoomPercentToFactor } from './displayZoom'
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
import { SW_OPEN_BOT_CHAT_MESSAGE, SW_PUSH_SUBSCRIPTION_CHANGED_MESSAGE } from './swPush'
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
  zoomSheetOpen,
  pushSheetOpen,
  pushDeviceActive,
  onOpenZoom,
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
  zoomSheetOpen: boolean
  pushSheetOpen: boolean
  pushDeviceActive: boolean
  onOpenZoom: () => void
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
  const activeBotId = useRemoteBots((state) => state.activeBotId)
  const skillLibraryOpen = useRemoteBots((state) => state.skillLibraryOpen)
  const loaded = useRemoteBots((state) => state.loaded)
  const error = useRemoteBots((state) => state.error)
  const degraded = useRemoteBots((state) => state.degraded)
  const profileName = useRemoteBots((state) => state.profileName)
  const connectionStatus = useRemoteBots((state) => state.connectionStatus)
  const themePreference = useRemoteBots((state) => state.themePreference)
  const serverTheme = useRemoteBots((state) => state.serverTheme)
  const zoomPercent = useRemoteBots((state) => state.zoomPercent)
  const openBot = useRemoteBots((state) => state.openBot)
  const setBotPinned = useRemoteBots((state) => state.setBotPinned)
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
    if (!groupMenuTargetId) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      setGroupMenuTargetId(null)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [groupMenuTargetId])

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
  const zoomLabel = `Display zoom (${formatZoomPercent(zoomPercent)})`

  const toggleTheme = () => {
    setThemePreference(effectiveTheme === 'dark' ? 'light' : 'dark')
  }

  const renderBotRow = (
    bot: RemoteWebBotSummary,
    options: { depth?: number; parentName?: string | null } = {},
  ) => {
    const depth = options.depth ?? 0
    const preview = bot.compacting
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
      options.parentName !== undefined
        ? options.parentName
        : bot.parentBotId
          ? (botNameById.get(bot.parentBotId) ?? bot.parentBotId)
          : null
    const isSubBot = bot.parentBotId !== null
    const isSelected = activeBotId === bot.id
    const queuedCount = bot.queuedCount ?? 0
    const channelSubBotCount = !isSubBot ? (bot.channel?.subBotCount ?? 0) : 0
    const channelActiveSubBotCount = !isSubBot ? (bot.channel?.activeSubBotCount ?? 0) : 0
    return (
      <li
        key={bot.id}
        className={cx(
          'rw-bot-row',
          bot.pinned && 'rw-bot-row--pinned',
          isSelected && 'rw-bot-row--selected',
          depth > 0 && 'rw-bot-row--sub-bot',
          depth > 1 && 'rw-bot-row--sub-bot-deep',
        )}
        data-testid="bot-row"
        data-bot-id={bot.id}
        data-bot-backend={bot.backend ?? 'pi'}
        data-cli-harness={bot.cliHarnessId ?? ''}
        data-parent-bot-id={bot.parentBotId ?? ''}
        data-group-id={bot.groupId ?? ''}
        data-sub-bot={isSubBot ? 'true' : 'false'}
        data-pinned={bot.pinned ? 'true' : 'false'}
        data-busy={bot.busy ? 'true' : 'false'}
        data-unread={String(bot.unread)}
        data-queued-count={String(queuedCount)}
        draggable={!degraded && !isSubBot}
        onDragStart={!isSubBot ? (event) => handleBotDragStart(event, bot) : undefined}
        onDragEnd={!isSubBot ? clearDragState : undefined}
        onContextMenu={(event) => {
          event.preventDefault()
          setBotMenuTargetId(bot.id)
        }}
      >
        <button
          type="button"
          className={cx('rw-bot-row__btn', bot.unread > 0 && 'rw-bot-row__btn--unread')}
          onClick={() => void openBot(bot.id)}
        >
          <BotAvatar bot={bot} size="md" />
          <span className="rw-bot-row__content">
            <span className="rw-bot-row__top">
              <span className="rw-bot-row__name-wrap">
                {bot.pinned && (
                  <Pin className="rw-icon-xs rw-pin-icon" aria-label="Pinned" data-testid="bot-pin-indicator" />
                )}
                <span className="rw-bot-row__name" title={bot.name}>
                  {bot.name}
                </span>
                {bot.backend === 'cli-agent' && (
                  <span
                    className={cx(
                      'rw-cli-badge',
                      bot.cliHarnessAvailable === false && 'rw-cli-badge--unavailable',
                    )}
                    data-testid="bot-cli-badge"
                    title={
                      bot.cliHarnessAvailable === false
                        ? bot.cliHarnessUnavailableReason || 'Antigravity CLI unavailable'
                        : `${cliBotHarnessDisplayName(bot.cliHarnessId)}${bot.cliModel ? ` · ${bot.cliModel}` : ''}`
                    }
                  >
                    <Terminal className="rw-icon-xs" aria-hidden />
                    <span>{bot.cliModel || cliBotHarnessDisplayName(bot.cliHarnessId)}</span>
                  </span>
                )}
                {channelSubBotCount > 0 && (
                  <span
                    className={cx(
                      'rw-bot-row__channel-pill',
                      channelActiveSubBotCount > 0 && 'rw-bot-row__channel-pill--active',
                    )}
                    data-testid="bot-row-channel-indicator"
                    title={
                      channelActiveSubBotCount > 0
                        ? `${channelSubBotCount} ${channelSubBotCount === 1 ? 'sub-bot' : 'sub-bots'} (${channelActiveSubBotCount} active)`
                        : `${channelSubBotCount} ${channelSubBotCount === 1 ? 'sub-bot' : 'sub-bots'}`
                    }
                  >
                    <Radio className="rw-icon-xs" aria-hidden />
                    <span>{channelSubBotCount}</span>
                  </span>
                )}
              </span>
              <span className="rw-bot-row__time">{formatSessionRelativeTime(timestamp)}</span>
            </span>
            {parentName && (
              <span className="rw-parent-tag" data-testid="bot-parent-badge">
                Sub-bot of {parentName}
              </span>
            )}
            <span className="rw-bot-row__bottom">
              <span className={cx('rw-bot-row__preview', (bot.busy || bot.waitingApproval) && 'rw-bot-row__preview--active')}>
                {preview}
              </span>
              {(queuedCount > 0 || (bot.activeTasks?.activeCount ?? 0) > 0 || bot.unread > 0) && (
                <span className="rw-bot-row__badges">
                  {(bot.activeTasks?.activeCount ?? 0) > 0 && (
                    <span
                      className={cx(
                        'rw-tasks-badge',
                        !bot.busy && 'rw-tasks-badge--waiting',
                      )}
                      data-testid="bot-active-tasks-badge"
                      data-active-tasks={String(bot.activeTasks!.activeCount)}
                      data-idle-waiting={!bot.busy ? 'true' : 'false'}
                      title={formatBotActiveTasksTooltip(bot.activeTasks)}
                      aria-label={formatBotActiveTasksTooltip(bot.activeTasks)}
                    >
                      <Hourglass className="rw-icon-xs" aria-hidden />
                      <span>{bot.activeTasks!.activeCount > 99 ? '99+' : bot.activeTasks!.activeCount}</span>
                    </span>
                  )}
                  {queuedCount > 0 && (
                    <span
                      className={cx(
                        'rw-queued-badge',
                        bot.queueBlockedReason && 'rw-queued-badge--blocked',
                      )}
                      data-testid="bot-queued-badge"
                      data-count={String(queuedCount)}
                      data-blocked={bot.queueBlockedReason ? 'true' : 'false'}
                      title={
                        bot.queueBlockedReason
                          ? `${queuedCount} queued · ${bot.queueBlockedReason}`
                          : `${queuedCount} queued`
                      }
                      aria-label={`${queuedCount} queued`}
                    >
                      <Clock className="rw-icon-xs" aria-hidden />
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
          <div className="rw-bot-row__actions">
            {!isSubBot && (
              <button
                type="button"
                className="rw-icon-btn"
                aria-label={`Open channel for ${bot.name}`}
                title={
                  channelSubBotCount > 0
                    ? `Channel (${channelSubBotCount} ${channelSubBotCount === 1 ? 'sub-bot' : 'sub-bots'})`
                    : 'Channel & Sub-bots'
                }
                data-testid="bot-row-channel-btn"
                onClick={() => void openBot(bot.id, { subView: 'channel' })}
              >
                <Radio className="rw-icon" aria-hidden />
              </button>
            )}
            {bot.unread > 0 && (
              <button
                type="button"
                className="rw-icon-btn"
                aria-label={`Mark ${bot.name} as read`}
                title="Mark read"
                data-testid="bot-row-read-btn"
                onClick={() => void markRead(bot.id)}
              >
                <CheckCheck className="rw-icon" aria-hidden />
              </button>
            )}
            {!isSubBot && (
              <button
                type="button"
                className="rw-icon-btn"
                aria-label={`Move ${bot.name} to section`}
                title="Move to section"
                disabled={Boolean(degraded)}
                data-testid="bot-row-move-section-btn"
                onClick={() => onMoveBotToSection(bot)}
              >
                <FolderInput className="rw-icon" aria-hidden />
              </button>
            )}
            {!isSubBot && (
              <button
                type="button"
                className="rw-icon-btn"
                aria-label={bot.pinned ? `Unpin ${bot.name}` : `Pin ${bot.name}`}
                title={bot.pinned ? 'Unpin from top' : 'Pin to top'}
                disabled={Boolean(degraded)}
                data-testid="bot-row-pin-btn"
                onClick={() => void setBotPinned(bot.id, !bot.pinned)}
              >
                {bot.pinned ? <PinOff className="rw-icon" aria-hidden /> : <Pin className="rw-icon" aria-hidden />}
              </button>
            )}
            <button
              type="button"
              className="rw-icon-btn"
              aria-label={`New conversation for ${bot.name}`}
              title="New conversation"
              disabled={Boolean(degraded) || bot.busy || bot.compacting || Boolean(bot.cliManualControl)}
              data-testid="bot-row-new-conversation-btn"
              onClick={() => onNewConversation(bot)}
            >
              <RotateCcw className="rw-icon" aria-hidden />
            </button>
            <button
              type="button"
              className="rw-icon-btn"
              aria-label={`Edit ${bot.name}`}
              title="Edit bot"
              disabled={Boolean(degraded)}
              data-testid="bot-row-edit-btn"
              onClick={() => onEditBot(bot)}
            >
              <Pencil className="rw-icon" aria-hidden />
            </button>
            <button
              type="button"
              className="rw-icon-btn rw-icon-btn--danger"
              aria-label={`Delete ${bot.name}`}
              title="Delete bot"
              disabled={Boolean(degraded)}
              data-testid="bot-row-delete-btn"
              onClick={() => onDeleteBot(bot)}
            >
              <Trash2 className="rw-icon" aria-hidden />
            </button>
          </div>
        )}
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
      <header className="rw-topbar">
        <div className="rw-topbar__brand">
          <BotMessageSquare className="rw-icon" aria-hidden />
          <span className="rw-topbar__title">Bots</span>
          <span className="rw-topbar__profile" data-testid="remote-profile-name">
            {profileName}
          </span>
        </div>
        <div className="rw-topbar__actions">
          <button
            type="button"
            className={cx('rw-icon-btn', skillLibraryOpen && 'rw-icon-btn--active')}
            aria-label="Skill Library"
            aria-pressed={skillLibraryOpen}
            title="Skill Library"
            data-testid="bots-open-skill-library"
            onClick={() => useRemoteBots.getState().openSkillLibrary(null)}
          >
            <BookMarked className="rw-icon" aria-hidden />
          </button>
          <button
            type="button"
            className="rw-icon-btn"
            aria-label="New section"
            title="New section"
            disabled={Boolean(degraded)}
            data-testid="bot-new-section"
            onClick={() => void handleCreateSection()}
          >
            <FolderPlus className="rw-icon" aria-hidden />
          </button>
          <button
            type="button"
            className="rw-btn rw-btn--primary rw-btn--sm"
            aria-label="New bot"
            disabled={Boolean(degraded)}
            data-testid="bots-new"
            onClick={onNewBot}
          >
            <Plus className="rw-icon" aria-hidden />
            <span>New</span>
          </button>
          {canInstall && (
            <button
              type="button"
              className="rw-icon-btn"
              aria-label="Install app"
              title="Install app"
              data-testid="remote-install-btn"
              onClick={() => void triggerInstall()}
            >
              <Download className="rw-icon" aria-hidden />
            </button>
          )}
          <button
            type="button"
            className={cx('rw-icon-btn', (pushDeviceActive || pushSheetOpen) && 'rw-icon-btn--active')}
            aria-label={pushDeviceActive ? 'Notifications on this device (enabled)' : 'Notifications on this device'}
            aria-expanded={pushSheetOpen}
            title={pushDeviceActive ? 'Notifications enabled on this device' : 'Notifications on this device'}
            data-testid="remote-push-toggle"
            data-push-enabled={pushDeviceActive ? 'true' : 'false'}
            onClick={onOpenPush}
          >
            {pushDeviceActive ? <BellRing className="rw-icon" aria-hidden /> : <Bell className="rw-icon" aria-hidden />}
          </button>
          <button
            type="button"
            className={cx('rw-icon-btn', (!isDefaultZoom(zoomPercent) || zoomSheetOpen) && 'rw-icon-btn--active')}
            aria-label={zoomLabel}
            aria-expanded={zoomSheetOpen}
            title={zoomLabel}
            data-testid="remote-zoom-toggle"
            onClick={onOpenZoom}
          >
            <ZoomIn className="rw-icon" aria-hidden />
          </button>
          <button
            type="button"
            className="rw-icon-btn"
            aria-label={effectiveTheme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
            title={effectiveTheme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
            data-testid="remote-theme-toggle"
            onClick={toggleTheme}
          >
            {effectiveTheme === 'dark' ? <Sun className="rw-icon" aria-hidden /> : <Moon className="rw-icon" aria-hidden />}
          </button>
          <button
            type="button"
            className="rw-icon-btn"
            aria-label="Sign out"
            title="Sign out"
            data-testid="remote-logout"
            onClick={() => void logout()}
          >
            <LogOut className="rw-icon" aria-hidden />
          </button>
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
            {viewModel.flatBots.map((bot) => renderBotRow(bot))}
          </ul>
        ) : (
          <div className="rw-bot-sections" data-testid="bots-list">
            {viewModel.sections.map((section) => {
              const isCustom = section.kind === 'custom' && section.group !== null
              const customIndex = isCustom ? customSections.findIndex((s) => s.id === section.id) : -1
              const isRenaming = isCustom && renamingGroupId === section.id
              const listDomId = `rw-bot-group-list-${section.id}`
              const isDropTarget = dropTargetSectionId === section.id
              const dropPlacement = groupDropIndicator?.groupId === section.id ? groupDropIndicator.placement : null

              return (
                <section
                  key={section.id}
                  className={cx(
                    'rw-bot-group',
                    section.collapsed && 'rw-bot-group--collapsed',
                    isDropTarget && 'rw-bot-group--drop-target',
                    dropPlacement === 'before' && 'rw-bot-group--drop-before',
                    dropPlacement === 'after' && 'rw-bot-group--drop-after',
                  )}
                  data-testid="bot-group"
                  data-group-id={section.id}
                  {...(section.builtin ? { 'data-builtin-group': section.builtin } : {})}
                  data-collapsed={section.collapsed ? 'true' : 'false'}
                  data-bot-count={String(section.totalBotCount)}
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
                    {isCustom && (
                      <span
                        className="rw-bot-group__drag-handle"
                        data-testid="bot-group-drag-handle"
                        role="button"
                        tabIndex={0}
                        aria-label={`Reorder section ${section.name}`}
                        title="Drag to reorder section"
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
                    )}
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
                        {section.builtin === BUILTIN_BOT_GROUP_PINNED && (
                          <Pin className="rw-icon-xs rw-pin-icon" aria-hidden />
                        )}
                        <span className="rw-bot-group__name" data-testid="bot-group-name">
                          {section.name}
                        </span>
                        <span className="rw-bot-group__count" data-testid="bot-group-count">
                          {section.totalBotCount}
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
                        <button
                          type="button"
                          className="rw-icon-btn rw-bot-group__action-btn"
                          aria-label={`Section actions for ${section.name}`}
                          title="Section actions"
                          disabled={Boolean(degraded)}
                          data-testid="bot-group-menu"
                          onClick={() => setGroupMenuTargetId(section.id)}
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
                            renderBotRow(row.bot, { depth: row.depth, parentName: row.parentName }),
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

      {botMenuTarget && (
        <div
          className="rw-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={`Actions for ${botMenuTarget.name}`}
          data-testid="bot-row-context-menu"
          onClick={() => setBotMenuTargetId(null)}
        >
          <div className="rw-sheet rw-sheet--sm" onClick={(e) => e.stopPropagation()}>
            <div className="rw-sheet__head">
              <h2>{botMenuTarget.name}</h2>
              <button
                type="button"
                className="rw-icon-btn"
                aria-label="Close bot actions"
                onClick={() => setBotMenuTargetId(null)}
              >
                <X className="rw-icon" aria-hidden />
              </button>
            </div>
            <div className="rw-sheet__body rw-menu-list">
              <button
                type="button"
                className="rw-menu-item"
                data-testid="bot-context-open"
                onClick={() => {
                  const targetId = botMenuTarget.id
                  setBotMenuTargetId(null)
                  void openBot(targetId)
                }}
              >
                <BotMessageSquare className="rw-icon" aria-hidden />
                <span>Open chat</span>
              </button>
              {botMenuTarget.parentBotId === null && (
                <button
                  type="button"
                  className="rw-menu-item"
                  data-testid="bot-context-channel"
                  onClick={() => {
                    const targetId = botMenuTarget.id
                    setBotMenuTargetId(null)
                    void openBot(targetId, { subView: 'channel' })
                  }}
                >
                  <Radio className="rw-icon" aria-hidden />
                  <span>
                    Channel &amp; Sub-bots
                    {(botMenuTarget.channel?.subBotCount ?? 0) > 0
                      ? ` (${botMenuTarget.channel!.subBotCount})`
                      : ''}
                  </span>
                </button>
              )}
              {botMenuTarget.parentBotId === null && (
                <button
                  type="button"
                  className="rw-menu-item"
                  disabled={Boolean(degraded)}
                  data-testid="bot-context-pin"
                  onClick={() => {
                    const target = botMenuTarget
                    setBotMenuTargetId(null)
                    void setBotPinned(target.id, !target.pinned)
                  }}
                >
                  {botMenuTarget.pinned ? <PinOff className="rw-icon" aria-hidden /> : <Pin className="rw-icon" aria-hidden />}
                  <span>{botMenuTarget.pinned ? 'Unpin from top' : 'Pin to top'}</span>
                </button>
              )}
              {botMenuTarget.parentBotId === null && (
                <button
                  type="button"
                  className="rw-menu-item"
                  disabled={Boolean(degraded)}
                  data-testid="bot-context-move-section"
                  onClick={() => {
                    const target = botMenuTarget
                    setBotMenuTargetId(null)
                    onMoveBotToSection(target)
                  }}
                >
                  <FolderInput className="rw-icon" aria-hidden />
                  <span>Move to section…</span>
                </button>
              )}
              <button
                type="button"
                className="rw-menu-item rw-menu-item--danger"
                disabled={
                  Boolean(degraded) ||
                  botMenuTarget.busy ||
                  botMenuTarget.compacting ||
                  Boolean(botMenuTarget.cliManualControl)
                }
                data-testid="bot-context-new-conversation"
                onClick={() => {
                  const target = botMenuTarget
                  setBotMenuTargetId(null)
                  onNewConversation(target)
                }}
              >
                <RotateCcw className="rw-icon" aria-hidden />
                <span>New conversation…</span>
              </button>
              <button
                type="button"
                className="rw-menu-item"
                disabled={Boolean(degraded)}
                data-testid="bot-context-edit"
                onClick={() => {
                  const target = botMenuTarget
                  setBotMenuTargetId(null)
                  onEditBot(target)
                }}
              >
                <Pencil className="rw-icon" aria-hidden />
                <span>Edit bot…</span>
              </button>
              <hr className="rw-menu-sep" />
              <button
                type="button"
                className="rw-menu-item rw-menu-item--danger"
                disabled={Boolean(degraded)}
                data-testid="bot-context-delete"
                onClick={() => {
                  const target = botMenuTarget
                  setBotMenuTargetId(null)
                  onDeleteBot(target)
                }}
              >
                <Trash2 className="rw-icon" aria-hidden />
                <span>Delete bot…</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {groupMenuSection && groupMenuSection.group && (
        <div
          className="rw-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={`Section actions for ${groupMenuSection.name}`}
          data-testid="bot-group-sheet"
          onClick={() => setGroupMenuTargetId(null)}
        >
          <div className="rw-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="rw-sheet__head">
              <h2>{groupMenuSection.name}</h2>
              <button
                type="button"
                className="rw-icon-btn"
                aria-label="Close section actions"
                onClick={() => setGroupMenuTargetId(null)}
              >
                <X className="rw-icon" aria-hidden />
              </button>
            </div>
            <div className="rw-sheet__body rw-menu-list">
              <button
                type="button"
                className="rw-menu-item"
                data-testid="bot-group-action-rename"
                onClick={() => beginInlineRename(groupMenuSection.group!)}
              >
                <Pencil className="rw-icon" aria-hidden />
                <span>Rename section</span>
              </button>
              <button
                type="button"
                className="rw-menu-item"
                disabled={groupMenuIndex <= 0}
                data-testid="bot-group-move-up"
                onClick={() => {
                  setGroupMenuTargetId(null)
                  void handleMoveGroup(groupMenuSection.id, 'up')
                }}
              >
                <ArrowUp className="rw-icon" aria-hidden />
                <span>Move up</span>
              </button>
              <button
                type="button"
                className="rw-menu-item"
                disabled={groupMenuIndex >= customSections.length - 1}
                data-testid="bot-group-move-down"
                onClick={() => {
                  setGroupMenuTargetId(null)
                  void handleMoveGroup(groupMenuSection.id, 'down')
                }}
              >
                <ArrowDown className="rw-icon" aria-hidden />
                <span>Move down</span>
              </button>
              <hr className="rw-menu-sep" />
              <button
                type="button"
                className="rw-menu-item rw-menu-item--danger"
                data-testid="bot-group-action-delete"
                onClick={() => {
                  const targetGroup = groupMenuSection.group!
                  const count = Math.max(groupMenuSection.assignedCount, groupMenuSection.totalBotCount)
                  setGroupMenuTargetId(null)
                  onRequestDeleteGroup(targetGroup, count)
                }}
              >
                <Trash2 className="rw-icon" aria-hidden />
                <span>Delete section…</span>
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
  const channelLastViewedSeq = useRemoteBots((state) => state.channelLastViewedSeqById[bot.id] ?? 0)
  const connectionStatus = useRemoteBots((state) => state.connectionStatus)
  const { canInstall, triggerInstall } = usePwaInstall()

  const {
    showList,
    openBot,
    consumePendingSubView,
    loadOlderMessages,
    loadMessagesAround,
    loadLatestMessages,
    setBotPinned,
    markRead,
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
    pushToast,
    logout,
  } = useRemoteBots.getState()

  const isSubBot = bot.parentBotId !== null
  const isRootBot = !isSubBot
  const parentBot = isSubBot ? (allBots.find((candidate) => candidate.id === bot.parentBotId) ?? null) : null
  const inheritedSectionName = useMemo(() => {
    if (!isSubBot || !parentBot?.groupId) return null
    return groups.find((group) => group.id === parentBot.groupId)?.name ?? null
  }, [isSubBot, parentBot?.groupId, groups])
  const handleBackNavigation = useCallback(() => {
    if (isSubBot && parentBot) {
      void openBot(parentBot.id, { subView: 'channel' })
      return
    }
    showList()
  }, [isSubBot, parentBot, openBot, showList])

  const [activeSubView, setActiveSubView] = useState<
    'chat' | 'channel' | 'attachments' | 'knowledge' | 'routines' | 'workflows' | 'tasks'
  >('chat')
  const [menuOpen, setMenuOpen] = useState(false)
  const [pinsOpen, setPinsOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchCommitted, setSearchCommitted] = useState('')
  const [searchResults, setSearchResults] = useState<BotMessageSearchHit[]>([])
  const [searchLoading, setSearchLoading] = useState(false)
  const [searchError, setSearchError] = useState<string | null>(null)
  const [searchActiveIndex, setSearchActiveIndex] = useState(0)
  const [highlightedId, setHighlightedId] = useState<string | null>(null)
  const [pendingJumpId, setPendingJumpId] = useState<string | null>(null)
  const [pendingUploads, setPendingUploads] = useState<PendingUpload[]>([])
  const [uploadingFiles, setUploadingFiles] = useState(false)
  const [dropping, setDropping] = useState(false)
  const [imagePreview, setImagePreview] = useState<{ items: RemoteImagePreviewItem[]; index: number } | null>(null)

  const scrollerRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const isComposingRef = useRef(false)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const cameraInputRef = useRef<HTMLInputElement>(null)
  const searchSeqRef = useRef(0)
  const jumpSeqRef = useRef(0)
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
      requested && (requested !== 'channel' || bot.parentBotId === null) ? requested : 'chat'
    activeSubViewRef.current = initialView
    setActiveSubView(initialView)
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
    if (requested && (requested !== 'channel' || bot.parentBotId === null)) {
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
    setHighlightedId(null)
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
    (next: 'chat' | 'channel' | 'attachments' | 'knowledge' | 'routines' | 'workflows' | 'tasks') => {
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
    syncVirtualToBottom()
    scrollToBottom()
  }, [bot.id, setPinned, syncVirtualToBottom, scrollToBottom])

  const scrollAndHighlightMessage = useCallback(
    (messageId: string): boolean => {
      const container = scrollerRef.current
      if (!container) return false
      const escaped =
        typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(messageId)
          : messageId.replace(/"/g, '\\"')
      const target = container.querySelector<HTMLElement>(`[data-message-id="${escaped}"]`)
      if (target) {
        setPinned(false)
        target.scrollIntoView({ behavior: 'auto', block: 'center' })
        handleVirtualScroll()
        setHighlightedId(messageId)
        if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current)
        highlightTimerRef.current = window.setTimeout(() => setHighlightedId(null), 1500)
        return true
      }
      const virtualIdx = visibleIndexByMessageId.get(messageId)
      if (virtualIdx !== undefined) {
        setPinned(false)
        scrollVirtualToIndex(virtualIdx, { align: 'center' })
      }
      return false
    },
    [setPinned, handleVirtualScroll, visibleIndexByMessageId, scrollVirtualToIndex],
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
            syncVirtualToBottom()
            scrollToBottom()
          })
        }
      })
    } else {
      syncVirtualToBottom()
      scrollToBottom()
    }
  }, [bot.id, loadLatestMessages, scrollToBottom, syncVirtualToBottom])

  const jumpToMessage = useCallback(
    (messageId: string) => {
      if (activeSubViewRef.current === 'chat' && scrollAndHighlightMessage(messageId)) {
        return
      }
      const currentTranscript = useRemoteBots.getState().transcripts[bot.id]
      if (transcriptHasMessageId(currentTranscript, messageId)) {
        setPendingJumpId(messageId)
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
        syncVirtualToBottom()
      } else {
        syncVirtualToScrollTop(saved.scrollTop)
      }
      restoreScroll({ scrollTop: saved.scrollTop, pinned: saved.pinned })
    } else {
      syncVirtualToBottom()
      scrollToBottom()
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
        if (!transcriptHasMessageId(currentTranscript, targetId)) {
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

  useEffect(() => {
    if (pendingPrependAnchorRef.current) return
    if (transcriptPagination?.hasNewer) return
    scheduleScroll()
  }, [transcript, transcriptPagination?.hasNewer, scheduleScroll])

  useEffect(() => {
    if (transcriptPagination?.hasNewer) return
    scheduleScroll({ checkIfUnpinned: true })
  }, [showThinkingAndTools, bot.id, transcriptPagination?.hasNewer, scheduleScroll])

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
        !busy &&
          !bot.cliManualControl &&
          !cliUnavailable &&
          (bot.queuedCount ?? 0) === 0 &&
          Boolean(bot.cliHasCompactableHistory ?? bot.hasSession),
      )
    : Boolean(!busy && effectiveModel && (bot.hasSession || (transcript && transcript.items.length > 0)))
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
    syncVirtualToBottom()
    scrollToBottom()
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
        setMenuOpen(false)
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

  const channelSubBotCount = isRootBot ? (bot.channel?.subBotCount ?? 0) : 0
  const channelActiveSubBotCount = isRootBot ? (bot.channel?.activeSubBotCount ?? 0) : 0
  const channelLatestSeq = isRootBot ? (bot.channel?.latestSeq ?? 0) : 0
  const hasChannelActivity =
    isRootBot &&
    activeSubView !== 'channel' &&
    (channelActiveSubBotCount > 0 || channelLatestSeq > Math.max(2, channelLastViewedSeq))

  return (
    <section className="rw-chat" data-testid="remote-bot-chat-view" tabIndex={-1} onKeyDown={handlePanelKeyDown}>
      <header className="rw-topbar rw-topbar--chat">
        <button
          type="button"
          className={cx('rw-icon-btn', !isSubBot && 'rw-mobile-only')}
          aria-label={isSubBot && parentBot ? `Back to ${parentBot.name} channel` : 'Back to bots'}
          title={isSubBot && parentBot ? `Back to ${parentBot.name}’s channel` : 'Back to bots'}
          data-testid="bot-back"
          onClick={handleBackNavigation}
        >
          <ArrowLeft className="rw-icon" aria-hidden />
        </button>
        <BotAvatar bot={bot} size="sm" />
        <span className="rw-topbar__title" data-testid="bot-chat-title">
          {bot.name}
        </span>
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
          {isRootBot && (channelSubBotCount > 0 || activeSubView === 'channel') && (
            <span className="rw-topbar__channel-wrap">
              <button
                type="button"
                className={cx('rw-icon-btn', activeSubView === 'channel' && 'rw-icon-btn--active')}
                aria-label={
                  channelSubBotCount > 0
                    ? `Channel (${channelSubBotCount} ${channelSubBotCount === 1 ? 'sub-bot' : 'sub-bots'})`
                    : 'Channel & Sub-bots'
                }
                aria-pressed={activeSubView === 'channel'}
                data-testid="bot-channel-toggle"
                data-channel-activity={hasChannelActivity ? 'true' : 'false'}
                onClick={() => switchSubView(activeSubView === 'channel' ? 'chat' : 'channel')}
              >
                <Radio className="rw-icon" aria-hidden />
              </button>
              {hasChannelActivity && (
                <span
                  className="rw-topbar__channel-dot"
                  data-testid="bot-channel-activity-dot"
                  aria-hidden
                />
              )}
            </span>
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
          <button
            type="button"
            className={cx('rw-icon-btn', menuOpen && 'rw-icon-btn--active')}
            aria-label="Bot menu"
            aria-expanded={menuOpen}
            data-testid="bot-menu"
            onClick={() => setMenuOpen((prev) => !prev)}
          >
            <EllipsisVertical className="rw-icon" aria-hidden />
          </button>
        </div>
      </header>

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
            onClick={handleBackNavigation}
          >
            <Radio className="rw-icon-xs" aria-hidden />
            <span>
              Sub-bot of <strong>{parentBot?.name ?? bot.parentBotId}</strong>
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

      {isCliBot ? (
        <div
          className="rw-controls-bar rw-cli-controls"
          data-testid="bot-cli-controls"
          data-cli-harness={bot.cliHarnessId ?? ''}
        >
          <span className="rw-cli-pill" data-testid="bot-cli-header-badge">
            <Terminal className="rw-icon-xs" aria-hidden />
            <span>{cliBotHarnessDisplayName(bot.cliHarnessId)}</span>
          </span>
          <span className="rw-cli-meta" data-testid="bot-cli-model-display">
            Model: {bot.cliModel || 'Default'}
          </span>
          {bot.cliReasoningEffort && (
            <span className="rw-cli-meta" data-testid="bot-cli-effort-display">
              Effort: {bot.cliReasoningEffort}
            </span>
          )}
          {(bot.compacting || bot.cliManualControl) && (
            <span className="rw-cli-pill" data-testid="bot-cli-session-state-badge">
              {bot.compacting ? 'Compacting…' : 'Manual control'}
            </span>
          )}
          <button
            type="button"
            className="rw-btn rw-btn--sm"
            data-testid="bot-cli-configure"
            onClick={() => onEditBot(bot)}
          >
            Configure…
          </button>
        </div>
      ) : (
        <div className="rw-controls-bar">
          <select
            className="rw-select rw-select--compact"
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
                  Reasoning: {AI_REASONING_EFFORT_LABELS[level]}
                </option>
              ))}
            </select>
          )}
        </div>
      )}

      {cliUnavailable && (
        <div className="rw-banner rw-banner--error" role="alert" data-testid="bot-cli-unavailable-banner">
          <AlertTriangle className="rw-icon" aria-hidden />
          <span>{cliUnavailableReason}</span>
        </div>
      )}

      {activeSubView === 'channel' && isRootBot ? (
        <ChannelSubView
          bot={bot}
          onBack={() => switchSubView('chat')}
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
                            item.kind === 'outgoing_bot_message') &&
                            item.id &&
                            highlightedId === item.id,
                        )
                        const numericId =
                          item.kind === 'user' || item.kind === 'assistant' || item.kind === 'outgoing_bot_message'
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
                              liveAttachmentIds={hasAttachments ? liveAttachmentIds : undefined}
                              deletedAttachmentIds={hasAttachments ? deletedAttachmentIds : undefined}
                              cachedToolOutput={cachedToolOutput}
                              onLoadToolOutput={item.kind === 'tool' ? handleLoadToolOutput : undefined}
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
            <section className="rw-queued" aria-label="Queued messages" data-testid="bot-queued">
              <div className="rw-queued__head">
                <Clock className="rw-icon-xs" aria-hidden />
                <span>Queued ({queuedMessages.length})</span>
              </div>
              <div className="rw-queued__list">
                {queuedMessages.map((item) => {
                  const canSteer = !isCliBot && (Boolean(transcript?.busy) || bot.busy) && !bot.compacting
                  const showSteer = !isCliBot && (canSteer || bot.compacting || item.steering) && !item.blockedReason
                  return (
                    <div
                      key={item.id}
                      className={cx(
                        'rw-queued__item',
                        item.steering && 'rw-queued__item--steering',
                        item.blockedReason && 'rw-queued__item--blocked',
                      )}
                      data-testid="bot-queued-item"
                      data-steering={item.steering ? 'true' : 'false'}
                      data-blocked={item.blockedReason ? 'true' : 'false'}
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
                        {item.blockedReason && (
                          <div
                            className="rw-queued__status rw-queued__status--blocked"
                            data-testid="bot-queued-blocked"
                          >
                            <AlertTriangle className="rw-icon-xs" aria-hidden />
                            <span>{item.blockedReason}</span>
                          </div>
                        )}
                        {!item.blockedReason && item.waitingRetry && (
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
        <div className="rw-backdrop" role="dialog" aria-modal="true" aria-label="Bot menu" data-testid="bot-overflow-sheet" onClick={() => setMenuOpen(false)}>
          <div className="rw-sheet rw-sheet--menu" onClick={(e) => e.stopPropagation()}>
            <div className="rw-sheet__head">
              <h2>{bot.name}</h2>
              <button type="button" className="rw-icon-btn" aria-label="Close menu" onClick={() => setMenuOpen(false)}>
                <X className="rw-icon" aria-hidden />
              </button>
            </div>
            <div className="rw-menu-list">
              <button
                type="button"
                className="rw-menu-item"
                data-testid="bot-menu-pins"
                onClick={() => {
                  setMenuOpen(false)
                  switchSubView('chat')
                  setPinsOpen(true)
                }}
              >
                <Pin className="rw-icon" aria-hidden />
                <span>Pinned messages ({pinnedCount})</span>
              </button>
              {isRootBot && (
                <button
                  type="button"
                  className="rw-menu-item"
                  data-testid="bot-menu-channel"
                  onClick={() => switchSubView(activeSubView === 'channel' ? 'chat' : 'channel')}
                >
                  <Radio className="rw-icon" aria-hidden />
                  <span>
                    Channel &amp; Sub-bots{channelSubBotCount > 0 ? ` (${channelSubBotCount})` : ''}
                  </span>
                </button>
              )}
              <button
                type="button"
                className="rw-menu-item"
                data-testid="bot-menu-attachments"
                onClick={() => switchSubView(activeSubView === 'attachments' ? 'chat' : 'attachments')}
              >
                <Paperclip className="rw-icon" aria-hidden />
                <span>Attachments{storedAttachmentCount > 0 ? ` (${storedAttachmentCount})` : ''}</span>
              </button>
              <button
                type="button"
                className="rw-menu-item"
                data-testid="bot-menu-knowledge"
                onClick={() => switchSubView(activeSubView === 'knowledge' ? 'chat' : 'knowledge')}
              >
                <BookOpen className="rw-icon" aria-hidden />
                <span>Knowledge{storedKnowledgeCount > 0 ? ` (${storedKnowledgeCount})` : ''}</span>
              </button>
              <button
                type="button"
                className="rw-menu-item"
                data-testid="bot-menu-routines"
                onClick={() => switchSubView(activeSubView === 'routines' ? 'chat' : 'routines')}
              >
                <CalendarClock className="rw-icon" aria-hidden />
                <span>Routines{storedRoutinesCount > 0 ? ` (${storedRoutinesCount})` : ''}</span>
              </button>
              <button
                type="button"
                className="rw-menu-item"
                data-testid="bot-menu-workflows"
                onClick={() => switchSubView(activeSubView === 'workflows' ? 'chat' : 'workflows')}
              >
                <Workflow className="rw-icon" aria-hidden />
                <span>Workflows{storedWorkflowsCount > 0 ? ` (${storedWorkflowsCount})` : ''}</span>
              </button>
              <button
                type="button"
                className="rw-menu-item"
                data-testid="bot-menu-tasks"
                onClick={() => switchSubView(activeSubView === 'tasks' ? 'chat' : 'tasks')}
              >
                <ListTodo className="rw-icon" aria-hidden />
                <span>Tasks{activeTasksCount > 0 ? ` (${activeTasksCount} active)` : ''}</span>
              </button>
              <button
                type="button"
                className="rw-menu-item"
                data-testid="bot-toggle-traces"
                onClick={() => {
                  setMenuOpen(false)
                  void setBotShowThinkingAndTools(bot.id, !showThinkingAndTools)
                }}
              >
                {showThinkingAndTools ? <Eye className="rw-icon" aria-hidden /> : <EyeOff className="rw-icon" aria-hidden />}
                <span>
                  {showThinkingAndTools
                    ? 'Hide thinking & tool calls'
                    : hiddenCount > 0
                      ? `Show thinking & tool calls (${hiddenCount})`
                      : 'Show thinking & tool calls'}
                </span>
              </button>
              <hr className="rw-menu-sep" />
              <DisplayZoomControl variant="menu" />
              <button
                type="button"
                className="rw-menu-item"
                data-testid="bot-menu-push"
                onClick={() => {
                  setMenuOpen(false)
                  onOpenPush()
                }}
              >
                {pushDeviceActive ? <BellRing className="rw-icon" aria-hidden /> : <Bell className="rw-icon" aria-hidden />}
                <span>{pushDeviceActive ? 'Notifications on this device (On)' : 'Notifications on this device'}</span>
              </button>
              {canInstall && (
                <button
                  type="button"
                  className="rw-menu-item"
                  data-testid="bot-menu-install"
                  onClick={() => {
                    setMenuOpen(false)
                    void triggerInstall()
                  }}
                >
                  <Download className="rw-icon" aria-hidden />
                  <span>Install app</span>
                </button>
              )}
              <hr className="rw-menu-sep" />
              {bot.unread > 0 && (
                <button
                  type="button"
                  className="rw-menu-item"
                  disabled={Boolean(degraded)}
                  data-testid="bot-menu-mark-read"
                  onClick={() => {
                    setMenuOpen(false)
                    void markRead(bot.id)
                  }}
                >
                  <CheckCheck className="rw-icon" aria-hidden />
                  <span>Mark as read</span>
                </button>
              )}
              {!isSubBot && (
                <button
                  type="button"
                  className="rw-menu-item"
                  disabled={Boolean(degraded)}
                  data-testid="bot-menu-pin"
                  onClick={() => {
                    setMenuOpen(false)
                    void setBotPinned(bot.id, !bot.pinned)
                  }}
                >
                  {bot.pinned ? <PinOff className="rw-icon" aria-hidden /> : <Pin className="rw-icon" aria-hidden />}
                  <span>{bot.pinned ? 'Unpin from top' : 'Pin to top'}</span>
                </button>
              )}
              {!isSubBot && (
                <button
                  type="button"
                  className="rw-menu-item"
                  disabled={Boolean(degraded)}
                  data-testid="bot-menu-move-section"
                  onClick={() => {
                    setMenuOpen(false)
                    onMoveBotToSection(bot)
                  }}
                >
                  <FolderInput className="rw-icon" aria-hidden />
                  <span>Move to section…</span>
                </button>
              )}
              <button
                type="button"
                className="rw-menu-item"
                disabled={!canCompact || Boolean(degraded)}
                data-testid="bot-menu-compact"
                onClick={() => {
                  setMenuOpen(false)
                  onCompactBot(bot)
                }}
              >
                <Minimize2 className="rw-icon" aria-hidden />
                <span>{isCliBot ? 'Compact conversation' : 'Compact conversation…'}</span>
              </button>
              <button
                type="button"
                className="rw-menu-item rw-menu-item--danger"
                disabled={!canStartNewConversation || Boolean(degraded)}
                data-testid="bot-menu-new-conversation"
                onClick={() => {
                  setMenuOpen(false)
                  onNewConversation(bot)
                }}
              >
                <RotateCcw className="rw-icon" aria-hidden />
                <span>New conversation…</span>
              </button>
              <button
                type="button"
                className="rw-menu-item"
                disabled={Boolean(degraded)}
                data-testid="bot-edit"
                onClick={() => {
                  setMenuOpen(false)
                  onEditBot(bot)
                }}
              >
                <Pencil className="rw-icon" aria-hidden />
                <span>{isSubBot ? 'Edit sub-bot…' : 'Edit bot…'}</span>
              </button>
              <button
                type="button"
                className="rw-menu-item rw-menu-item--danger"
                disabled={Boolean(degraded)}
                data-testid="bot-delete"
                onClick={() => {
                  setMenuOpen(false)
                  onDeleteBot(bot)
                }}
              >
                <Trash2 className="rw-icon" aria-hidden />
                <span>{isSubBot ? 'Delete sub-bot…' : 'Delete bot…'}</span>
              </button>
              <hr className="rw-menu-sep" />
              <button
                type="button"
                className="rw-menu-item"
                onClick={() => {
                  setMenuOpen(false)
                  void logout()
                }}
              >
                <LogOut className="rw-icon" aria-hidden />
                <span>Sign out</span>
              </button>
            </div>
          </div>
        </div>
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
  const models = useRemoteBots((state) => state.models)
  const defaultModel = useRemoteBots((state) => state.defaultModel)
  const cliHarnesses = useRemoteBots((state) => state.cliHarnesses)
  const mcpServers = useRemoteBots((state) => state.mcpServers)
  const themePreference = useRemoteBots((state) => state.themePreference)
  const serverTheme = useRemoteBots((state) => state.serverTheme)
  const zoomPercent = useRemoteBots((state) => state.zoomPercent)
  const toasts = useRemoteBots((state) => state.toasts)

  const {
    bootstrap,
    openBot,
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
  const [zoomSheetOpen, setZoomSheetOpen] = useState(false)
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
      setZoomSheetOpen(false)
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
      const data = event.data as { type?: unknown; botId?: unknown } | null
      if (!data || typeof data !== 'object') return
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
  }, [authStatus, openBot])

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
        title: `Delete sub-bot "${bot.name}"?`,
        description:
          'Any active session will be stopped and the sub-bot’s home folder, transcript, and channel cursor will be permanently deleted. Channel event history will be retained.',
        confirmLabel: 'Delete sub-bot',
        onConfirm: () => deleteBot(bot.id),
      })
      return
    }
    const subBotCount =
      bot.channel?.subBotCount ?? bots.filter((candidate) => candidate.parentBotId === bot.id).length
    const description =
      subBotCount > 0
        ? `Any active session will be stopped, all conversation history and attachments will be permanently deleted, and ${subBotCount} ${subBotCount === 1 ? 'sub-bot' : 'sub-bots'} plus the channel history will also be permanently deleted.`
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
    const isSkill = item.kind === 'skill'
    setConfirmState({
      title: isSkill ? 'Remove skill?' : 'Remove rule?',
      description: isSkill
        ? `${item.name ?? `Skill #${item.id}`}${item.description ? ` — ${item.description}` : ''}. Linked attachments will also be deleted.`
        : item.content,
      confirmLabel: isSkill ? 'Remove skill' : 'Remove rule',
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
            activeBot || skillLibraryOpen ? 'rw-shell--chat-open' : 'rw-shell--list-open',
            isResizingSidebar && 'rw-shell--resizing',
          )}
          data-testid="remote-app-shell"
        >
          <BotListPanel
            sidebarRef={sidebarRef}
            showRowActions={isDesktopSplitPane}
            zoomSheetOpen={zoomSheetOpen}
            pushSheetOpen={pushSheetOpen}
            pushDeviceActive={pushDeviceActive}
            onOpenZoom={() => setZoomSheetOpen(true)}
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
            {skillLibraryOpen ? (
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
          onUploadAvatarImage={(botId, file) => setBotAvatarImage(botId, file)}
          onRemoveAvatarImage={(botId) => removeBotAvatarImage(botId)}
          onCreateImageUploadError={(botName, message) =>
            pushToast(
              'error',
              'Avatar image could not be uploaded',
              `${message} "${botName}" was created with its emoji avatar instead.`,
            )
          }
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

      {zoomSheetOpen && <DisplayZoomSheet onClose={() => setZoomSheetOpen(false)} />}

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
