/**
 * Agent chat, for the checkout of this tab. The session lives in the main
 * process, so closing the view leaves the agent working and opening it again
 * finds the transcript as it was.
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import {
  Archive,
  ArrowDown,
  ArrowLeft,
  Bot,
  Clock,
  CornerDownRight,
  FileDiff,
  FileText,
  Folder,
  FolderTree,
  GitBranch,
  GitCommitHorizontal,
  GitFork,
  LoaderCircle,
  PanelLeft,
  Paperclip,
  Send,
  Settings,
  Square,
  SquarePen,
  Tag,
  TriangleAlert,
  X,
} from 'lucide-react'
import { api, errorMessage, useAppEvent } from '@renderer/api/client'
import { flushSettingsSaves, useApp } from '@renderer/state/appStore'
import { recordChatInteraction } from '@renderer/state/notificationsStore'
import { useRepo, useRepoStore } from '@renderer/state/repoStore'
import { openContextMenu, openDropup, toast, type MenuItem } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { ImagePreviewModal, type ImagePreviewItem } from '@renderer/ui/ImagePreviewModal'
import { EmptyState, SegmentedControl } from '@renderer/ui/Misc'
import { prompt } from '@renderer/ui/prompt'
import { MarkdownView } from '@renderer/components/code/MarkdownView'
import { ChatComposerGhost } from '@renderer/components/chat/ChatComposerGhost'
import { ChatContextBar } from '@renderer/components/chat/ChatContextBar'
import { releasePendingAttachments, useFileAttachments } from '@renderer/components/chat/useFileAttachments'
import { useMessageHistoryRecall } from '@renderer/components/chat/useMessageHistoryRecall'
import { createStreamEventBatcher, type StreamEventBatcher } from '@renderer/components/chat/streamEventBatcher'
import { useTranscriptAutoScroll } from '@renderer/components/chat/useTranscriptAutoScroll'
import { useTranscriptVirtualizer, VirtualTranscriptRow } from '@renderer/components/chat/useTranscriptVirtualizer'
import {
  ApprovalItem,
  Attachments,
  CopyButton,
  ThinkingBlock,
  ToolItem,
  TranscriptActivity,
} from '@renderer/components/chat/ChatTranscriptItems'
import {
  clearDeliveredContextIfEmpty,
  sendLaunchChatRequest,
  sendManualChatMessage,
  unsentChatContext,
} from '@renderer/components/chat/chatContextDelivery'
import { ChatSessionsList } from '@renderer/components/chat/ChatSessionsList'
import { ChatSessionSwitcher } from '@renderer/components/chat/ChatSessionSwitcher'
import { cx } from '@renderer/util/cx'
import { createMarkdownLinkActions } from '@renderer/util/markdownLinkActions'
import { combineLinkAndMessageMenuItems, consumeLinkContextMenuItems } from '@renderer/util/markdownLinks'
import { joinPath, samePath } from '@renderer/util/paths'
import {
  applyAgentChatEvents,
  describeChatCheckout,
  forkedSessionTitle,
  gitContextKey,
  hasPendingApproval,
  sessionRelativeFolder,
  type AgentGitContext,
  type AgentModelInfo,
  type AgentSessionInfo,
  type AgentSessionSummary,
  type AgentTranscript,
  type AgentTranscriptItem,
} from '@shared/agentChat'
import {
  activeTranscriptStatusFromProjection,
  projectAgentTranscriptIncremental,
  type IncrementalAgentTranscriptProjection,
} from '@shared/transcriptProjection'
import { resolveDefaultBranchCheckout } from '@shared/defaultBranch'
import {
  AI_REASONING_EFFORT_LABELS,
  clampReasoningEffort,
  effectiveChatReasoningEffort,
  modelReasoningLevels,
  modelRefKey,
  parseModelRefKey,
  validReasoningEffort,
} from '@shared/settings'
import '../styles/agentChat.css'

type ChatImagePreview =
  | { kind: 'pending'; key: number }
  | { kind: 'message'; items: ImagePreviewItem[]; index: number }

const answerChatApproval = (requestId: string, choice: 'once' | 'always' | 'deny') => api.chat.answer(requestId, choice)

const EMPTY_TRANSCRIPT_ITEMS: readonly AgentTranscriptItem[] = []

export const AgentChatTranscriptItem = memo(function Item({
  item,
  showThinking,
  repoPath,
  markdownBaseDir,
  openFile,
  onPreviewImage,
}: {
  item: AgentTranscriptItem
  showThinking: boolean
  repoPath: string
  markdownBaseDir?: string
  openFile: (path: string) => void
  onPreviewImage: (items: ImagePreviewItem[], activeIndex: number) => void
}) {
  switch (item.kind) {
    case 'user':
      return (
        <div className="og-chat__user selectable" data-testid="chat-user">
          {item.attachments?.length ? <Attachments items={item.attachments} onPreviewImage={onPreviewImage} /> : null}
          {item.text}
          {item.text.trim() && <CopyButton text={item.text} />}
        </div>
      )
    case 'assistant': {
      return (
        <div className="og-chat__assistant selectable" data-testid="chat-assistant">
          {showThinking && <ThinkingBlock item={item} />}
          {item.text && (
            <MarkdownView
              source={item.text}
              path=""
              repoPath={repoPath}
              baseDir={markdownBaseDir}
              fallbackToRepoRoot={Boolean(markdownBaseDir)}
              onOpenFile={openFile}
              copyCodeBlocks
              streaming={item.streaming}
            />
          )}
          {item.error && <div className="og-chat__error selectable">{item.error}</div>}
          {/* The button waits for the reply to finish: mid-stream there is only partial text, and it would sit on the activity line. */}
          {!item.streaming && item.text.trim() && <CopyButton text={item.text} />}
        </div>
      )
    }
    case 'tool':
      return <ToolItem item={item} onAnswer={answerChatApproval} />
    case 'approval':
      return <ApprovalItem item={item} onAnswer={answerChatApproval} />
    case 'notice':
      return <div className={cx('og-chat__notice', item.tone === 'error' && 'og-chat__notice--error')}>{item.text}</div>
    case 'notification':
      return (
        <div className="og-chat__notice selectable">
          {item.title ? `${item.title}: ${item.message}` : item.message}
        </div>
      )
    case 'outgoing_bot_message':
    case 'outgoing_cli_agent_message':
      return null
  }
})

export function AgentChatView({ onClose }: { onClose: () => void }) {
  const store = useRepoStore()
  const repoPath = useRepo((state) => state.path)
  const info = useRepo((state) => state.info)
  const gitContext = useRepo((state) => state.chatContext)
  const sentChatContextKeys = useRepo((state) => state.sentChatContextKeys)
  const activeChatSessionId = useRepo((state) => state.activeChatSessionId)
  const chatDraftFolder = useRepo((state) => state.chatDraftFolder)
  const chatDraftResetNonce = useRepo((state) => state.chatDraftResetNonce)
  const clearChatDraftFolder = useRepo((state) => state.clearChatDraftFolder)
  const chatFocusRequests = useRepo((state) => state.chatFocusRequests)
  const clearChatFocusRequest = useRepo((state) => state.clearChatFocusRequest)
  const chatDraftPrefill = useRepo((state) => state.chatDraftPrefill)
  const chatLaunchRequest = useRepo((state) => state.chatLaunchRequest)
  const clearChatLaunchRequest = useRepo((state) => state.clearChatLaunchRequest)
  const setActiveChatSession = useRepo((state) => state.setActiveChatSession)
  const promoteDraftChatContext = useRepo((state) => state.promoteDraftChatContext)
  const dropChatSessionContext = useRepo((state) => state.dropChatSessionContext)
  const removeChatContext = useRepo((state) => state.removeChatContext)
  const clearChatContext = useRepo((state) => state.clearChatContext)
  const clearUnsentChatContext = useRepo((state) => state.clearUnsentChatContext)
  const branches = useRepo((state) => state.branches)
  const refs = useRepo((state) => state.refs)
  const remotes = useRepo((state) => state.remotes)
  const gitflow = useRepo((state) => state.gitflow)
  const defaultBranchOverride = useRepo((state) => state.defaultBranchOverride)
  const tags = useRepo((state) => state.tags)
  const commits = useRepo((state) => state.commits)
  const worktrees = useRepo((state) => state.worktrees)
  const status = useRepo((state) => state.status)
  const chatAccess = useApp((state) => state.settings.agents.chatAccess)
  const chatMinimalView = useApp((state) => state.settings.agents.chatMinimalView ?? false)
  const chatSessionsSidebar = useApp((state) => state.settings.agents.chatSessionsSidebar ?? false)
  const aiSettings = useApp((state) => state.settings.ai)
  const aiSessionSettingsKey = JSON.stringify({
    providers: aiSettings.providers,
    defaultModel: aiSettings.defaultModel,
    chatModel: aiSettings.chatModel,
    disabledModels: aiSettings.disabledModels,
    chatDisabledModels: aiSettings.chatDisabledModels,
    promptOverrides: aiSettings.promptOverrides,
  })
  const updateSettings = useApp((state) => state.updateSettings)
  const showPreferences = useApp((state) => state.showPreferences)
  const [sessions, setSessions] = useState<AgentSessionSummary[]>([])
  const [models, setModels] = useState<AgentModelInfo[]>([])
  const [defaultModel, setDefaultModel] = useState<AgentModelInfo | null>(null)
  const [draftModel, setDraftModel] = useState<AgentModelInfo | null>(null)
  const [listLoaded, setListLoaded] = useState(false)
  const [session, setSession] = useState<AgentSessionInfo | null>(null)
  const [transcript, setTranscript] = useState<AgentTranscript | null>(null)
  const [loadingSession, setLoadingSession] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [imagePreview, setImagePreview] = useState<ChatImagePreview | null>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const queuedListRef = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const activeSessionIdRef = useRef<string | null>(activeChatSessionId)
  const { pinned, isPinned, setPinned: updatePinned, scheduleScroll, scrollToBottom, adjustScrollByDelta, notifyLayoutChange, handleScroll, handleWheel } = useTranscriptAutoScroll(scroller)
  const chatEventBatcherRef = useRef<StreamEventBatcher<string> | null>(null)
  if (chatEventBatcherRef.current === null) {
    chatEventBatcherRef.current = createStreamEventBatcher<string>((sessionId, events) => {
      if (sessionId !== activeSessionIdRef.current) return
      setTranscript((before) => (before ? applyAgentChatEvents(before, events) : before))
    })
  }
  useEffect(() => () => chatEventBatcherRef.current?.clearAll(), [])
  const justCreatedIdRef = useRef<string | null>(null)
  const prevAiKeyRef = useRef(aiSessionSettingsKey)
  const prevRepoPathRef = useRef(repoPath)
  const prevChatModelPrefRef = useRef(JSON.stringify(aiSettings.chatModel))
  const prefilledLaunchNonceRef = useRef<number | null>(null)
  const handledLaunchNonceRef = useRef<number | null>(null)
  const seenDraftResetNonceRef = useRef(chatDraftResetNonce)
  const launchTokenRef = useRef(0)
  const activeModelForAttachments = session ? session.model : (draftModel ?? defaultModel)
  const fileAttachments = useFileAttachments({
    disabled: !listLoaded || !activeModelForAttachments,
    onDetach: (removedKey, replacementPreviewKey) => {
      setImagePreview((prev) => {
        if (prev?.kind !== 'pending' || prev.key !== removedKey) return prev
        return replacementPreviewKey !== null ? { kind: 'pending', key: replacementPreviewKey } : null
      })
    },
    onClear: () => setImagePreview((prev) => (prev?.kind === 'pending' ? null : prev)),
  })
  const { attached, dropping, pickerRef: picker, pendingPreviewItems, detach } = fileAttachments

  const adopt = (info: AgentSessionInfo, clearEmptySent = true) => {
    chatEventBatcherRef.current?.clearAll()
    clearDeliveredContextIfEmpty(store, info.transcript.items.length, clearEmptySent)
    updatePinned(true)
    setModels(info.models)
    setSession(info)
    setTranscript(info.transcript)
  }

  useEffect(() => {
    let current = true
    setError(null)
    const repoChanged = prevRepoPathRef.current !== repoPath
    const chatModelPrefKey = JSON.stringify(aiSettings.chatModel)
    const chatModelPrefChanged = prevChatModelPrefRef.current !== chatModelPrefKey
    prevRepoPathRef.current = repoPath
    prevChatModelPrefRef.current = chatModelPrefKey
    api.chat.list(repoPath).then(
      (list) => {
        if (!current) return
        setSessions(list.sessions)
        setModels(list.models)
        setDefaultModel(list.defaultModel)
        setDraftModel((prev) => {
          if (repoChanged || chatModelPrefChanged) return null
          return prev ? (list.models.find((m) => m.provider === prev.provider && m.id === prev.id) ?? null) : null
        })
        setListLoaded(true)
      },
      (cause) => {
        if (!current) return
        setError(errorMessage(cause))
        setListLoaded(true)
      },
    )
    return () => {
      current = false
    }
  }, [repoPath, aiSessionSettingsKey])

  useEffect(() => {
    setDraftModel(null)
    setImagePreview((prev) => (prev?.kind === 'message' ? null : prev))
  }, [repoPath, activeChatSessionId])

  useEffect(() => {
    const aiChanged = prevAiKeyRef.current !== aiSessionSettingsKey
    prevAiKeyRef.current = aiSessionSettingsKey
    if (!activeChatSessionId) {
      chatEventBatcherRef.current?.clearAll()
      activeSessionIdRef.current = null
      justCreatedIdRef.current = null
      setSession(null)
      setTranscript(null)
      setLoadingSession(false)
      return
    }
    if (!aiChanged && justCreatedIdRef.current === activeChatSessionId) {
      justCreatedIdRef.current = null
      return
    }
    chatEventBatcherRef.current?.clearAll()
    justCreatedIdRef.current = null
    activeSessionIdRef.current = activeChatSessionId
    let current = true
    setLoadingSession(true)
    setError(null)
    api.chat.open(repoPath, activeChatSessionId).then(
      (info) => {
        if (!current) return
        setLoadingSession(false)
        adopt(info)
        if (info.unread) void api.chat.setUnread(repoPath, info.id, false).catch(() => undefined)
      },
      (cause) => {
        if (!current) return
        setLoadingSession(false)
        setError(errorMessage(cause))
      },
    )
    return () => {
      current = false
    }
  }, [repoPath, activeChatSessionId, aiSessionSettingsKey])

  useEffect(() => {
    if (seenDraftResetNonceRef.current === chatDraftResetNonce) return
    seenDraftResetNonceRef.current = chatDraftResetNonce
    chatEventBatcherRef.current?.clearAll()
    launchTokenRef.current++
    activeSessionIdRef.current = null
    justCreatedIdRef.current = null
    setSession(null)
    setTranscript(null)
    setLoadingSession(false)
    setError(null)
    setDraftModel(null)
    setImagePreview(null)
    setDraft('')
    fileAttachments.clear()
    requestAnimationFrame(() => input.current?.focus())
  }, [chatDraftResetNonce])

  useAppEvent('chat:defaultModel', ({ model }) => {
    setDefaultModel(model)
  })

  useAppEvent('ai:catalog', ({ catalogChanged }) => {
    if (!catalogChanged) return
    void api.chat.list(repoPath).then(
      (list) => {
        setModels(list.models)
        setDefaultModel(list.defaultModel)
      },
      () => undefined,
    )
  })

  useAppEvent('chat:event', ({ cwd, checkoutPath, sessionId, event }) => {
    if (!samePath(checkoutPath ?? cwd, repoPath) || sessionId !== activeSessionIdRef.current) return
    chatEventBatcherRef.current?.push(sessionId, event)
    if (event.type === 'settled' && !event.aborted) {
      void api.chat.setUnread(repoPath, sessionId, false).catch(() => undefined)
    }
  })

  useAppEvent('chat:sessions', ({ cwd, checkoutPath, sessions: next }) => {
    if (!samePath(checkoutPath ?? cwd, repoPath)) return
    setSessions(next)
    const activeId = activeSessionIdRef.current
    if (!activeId) return
    const match = next.find((item) => item.id === activeId)
    if (!match) return
    setSession((prev) =>
      prev && prev.id === match.id
        ? {
            ...prev,
            cwd: match.cwd,
            checkoutPath: match.checkoutPath ?? prev.checkoutPath,
            title: match.title,
            titleManual: match.titleManual,
            updatedAt: match.updatedAt,
            archived: match.archived,
            unread: match.unread,
            model: match.model ?? prev.model,
            detached: match.detached,
          }
        : prev,
    )
  })

  const currentWorktree = worktrees.find((worktree) => !worktree.isBare && samePath(worktree.path, repoPath))
  const isLinkedWorktree = currentWorktree ? !currentWorktree.isMain : Boolean(info?.isLinkedWorktree)
  const defaultBranchResolution = resolveDefaultBranchCheckout(
    { branches, refs, remotes, gitflow, defaultBranchOverride },
    worktrees,
    repoPath,
  )

  const activeSummary = activeChatSessionId ? sessions.find((item) => item.id === activeChatSessionId) : undefined
  const activeDetached = session && session.id === activeChatSessionId ? session.detached : activeSummary?.detached
  const activeUnavailableFolder =
    session && session.id === activeChatSessionId ? session.unavailableFolder : undefined
  const isDetached = Boolean(activeDetached)
  const isFolderUnavailable = Boolean(activeUnavailableFolder)
  const isReadOnlySession = isDetached || isFolderUnavailable

  const activeSessionLocation = activeChatSessionId
    ? session && session.id === activeChatSessionId
      ? { cwd: session.cwd, checkoutPath: session.checkoutPath ?? repoPath }
      : activeSummary
        ? { cwd: activeSummary.cwd, checkoutPath: activeSummary.checkoutPath ?? repoPath }
        : null
    : null
  const activeFolder = activeChatSessionId
    ? (activeSessionLocation ? sessionRelativeFolder(activeSessionLocation) : null)
    : chatDraftFolder
  const activeAbsoluteCwd = activeChatSessionId
    ? (activeSessionLocation?.cwd ?? repoPath)
    : (chatDraftFolder ? joinPath(repoPath, chatDraftFolder) : repoPath)
  const markdownBaseDir = activeFolder ?? activeDetached?.folder ?? undefined

  const checkoutContext = describeChatCheckout({
    path: repoPath,
    isLinkedWorktree,
    head: status?.head ?? null,
    worktreeBranch: currentWorktree?.branch,
    worktreeSha: currentWorktree?.sha,
    ...(activeFolder ? { folder: activeFolder, folderPath: activeAbsoluteCwd } : {}),
  })

  const activeModel = session ? session.model : (draftModel ?? defaultModel)
  const availableModels = session ? session.models : models
  const supportedReasoningEfforts = modelReasoningLevels(activeModel)
  const activeReasoningEffort = clampReasoningEffort(
    effectiveChatReasoningEffort(aiSettings),
    supportedReasoningEfforts,
  )
  const inputEnabled = listLoaded && !!activeModel && !isReadOnlySession
  const unsentGitContext = unsentChatContext(gitContext, sentChatContextKeys)

  // Focus the composer input when agent chat is opened or a focus request arrives.
  useEffect(() => {
    if (chatFocusRequests === 0) return
    if (!inputEnabled) {
      if (listLoaded && !loadingSession && (!activeChatSessionId || session?.id === activeChatSessionId || error)) {
        clearChatFocusRequest(chatFocusRequests)
      }
      return
    }
    const request = chatFocusRequests
    const frame = requestAnimationFrame(() => {
      const el = input.current
      if (el && !el.disabled) el.focus()
      clearChatFocusRequest(request)
    })
    return () => cancelAnimationFrame(frame)
  }, [chatFocusRequests, inputEnabled, listLoaded, loadingSession, activeChatSessionId, session?.id, error, clearChatFocusRequest])

  const seenPrefillNonce = useRef<number | null>(null)
  useEffect(() => {
    if (!chatDraftPrefill || seenPrefillNonce.current === chatDraftPrefill.nonce) return
    seenPrefillNonce.current = chatDraftPrefill.nonce
    setDraft(chatDraftPrefill.text)
    requestAnimationFrame(() => input.current?.focus())
  }, [chatDraftPrefill])

  useEffect(() => {
    if (!chatLaunchRequest) return
    if (prefilledLaunchNonceRef.current !== chatLaunchRequest.nonce) {
      prefilledLaunchNonceRef.current = chatLaunchRequest.nonce
      setError(null)
      fileAttachments.clear()
      setDraft(chatLaunchRequest.text)
    }
    if (!listLoaded || handledLaunchNonceRef.current === chatLaunchRequest.nonce) return
    handledLaunchNonceRef.current = chatLaunchRequest.nonce
    clearChatLaunchRequest(chatLaunchRequest.nonce)

    const launchModel = draftModel ?? defaultModel
    if (!chatLaunchRequest.autoSend || !launchModel) {
      requestAnimationFrame(() => input.current?.focus())
      return
    }

    const token = ++launchTokenRef.current
    const text = chatLaunchRequest.text.trim()
    void (async () => {
      await flushSettingsSaves()
      if (launchTokenRef.current !== token) return
      await sendLaunchChatRequest({
        store,
        chatApi: api.chat,
        repoPath,
        text,
        context: chatLaunchRequest.context,
        model: { provider: launchModel.provider, id: launchModel.id },
        promptFeature: chatLaunchRequest.promptFeature,
        isStale: () => launchTokenRef.current !== token,
        onBeforeSend: () => {
          chatEventBatcherRef.current?.clearAll()
          activeSessionIdRef.current = null
          justCreatedIdRef.current = null
          setSession(null)
          setTranscript(null)
          setLoadingSession(false)
          setError(null)
          setDraft('')
          scrollToBottom()
        },
        onSessionCreated: (created) => {
          setDraftModel(null)
          justCreatedIdRef.current = created.id
          activeSessionIdRef.current = created.id
          adopt(created, false)
          promoteDraftChatContext(created.id)
        },
        onRestore: (restoredText) => setDraft(restoredText),
        onError: (cause) => toast('error', 'The agent could not start', errorMessage(cause)),
      })
    })()
  }, [chatLaunchRequest, listLoaded, repoPath, draftModel, defaultModel])

  // Keep the newest part in view as it is written, throttled per animation frame.
  useLayoutEffect(() => {
    if (!isPinned()) return
    notifyLayoutChange()
    scheduleScroll()
  }, [transcript, isPinned, notifyLayoutChange, scheduleScroll])

  useLayoutEffect(() => {
    if (isPinned()) {
      notifyLayoutChange()
    }
    scheduleScroll({ checkIfUnpinned: true })
  }, [unsentGitContext.length, chatMinimalView, activeChatSessionId, isPinned, notifyLayoutChange, scheduleScroll])

  const syncInputHeight = () => {
    const el = input.current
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
    scheduleScroll()
  }

  const busy = transcript?.busy ?? false
  const queuedMessages = transcript?.queued ?? []
  const hasModel = !!activeModel

  useLayoutEffect(() => {
    const el = queuedListRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [queuedMessages.length])

  useLayoutEffect(() => {
    syncInputHeight()
  }, [draft, busy, hasModel])

  useEffect(() => {
    const el = input.current
    if (!el) return
    let lastWidth: number | null = null
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width
      if (width === undefined) return
      if (lastWidth === null) {
        lastWidth = width
        return
      }
      if (width === lastWidth) return
      lastWidth = width
      syncInputHeight()
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const transcriptKeyPrefix = session?.id ?? activeChatSessionId ?? (chatDraftFolder ? `draft:${chatDraftFolder}` : 'draft')
  const virtualScopeKey = `${repoPath}\0${transcriptKeyPrefix}`
  const projectionRef = useRef<{ scopeKey: string; value: IncrementalAgentTranscriptProjection | null }>({
    scopeKey: virtualScopeKey,
    value: null,
  })
  const transcriptItems = transcript?.items ?? EMPTY_TRANSCRIPT_ITEMS
  const projection = useMemo(() => {
    const prev = projectionRef.current.scopeKey === virtualScopeKey ? projectionRef.current.value : null
    const next = projectAgentTranscriptIncremental(prev, transcriptItems, chatMinimalView, transcriptKeyPrefix)
    projectionRef.current = { scopeKey: virtualScopeKey, value: next }
    return next
  }, [virtualScopeKey, transcriptItems, chatMinimalView, transcriptKeyPrefix])
  const visibleItems = projection.entries
  const visibleKeys = projection.keys
  const {
    range: virtualRange,
    listRef: virtualListRef,
    observeItem: observeVirtualItem,
    handleVirtualScroll,
    syncToBottom: syncVirtualToBottom,
  } = useTranscriptVirtualizer({
    scopeKey: virtualScopeKey,
    keys: visibleKeys,
    scrollerRef: scroller,
    isPinned,
    scheduleScroll,
    notifyLayoutChange,
    adjustScrollByDelta,
    gap: 8,
    mountKey: !activeChatSessionId && !chatDraftFolder && !chatSessionsSidebar && sessions.length > 0 ? 'home' : 'chat',
    cssVarPrefix: '--og-vlist-chat',
  })
  const activity = activeTranscriptStatusFromProjection(transcript, projection)
  const openMessageImagePreview = useCallback(
    (items: ImagePreviewItem[], index: number) => setImagePreview({ kind: 'message', items, index }),
    [],
  )
  const activePendingPreviewIndex =
    imagePreview?.kind === 'pending' ? pendingPreviewItems.findIndex((item) => Number(item.key) === imagePreview.key) : -1
  const paste = fileAttachments.createPasteHandler(input)
  const recall = useMessageHistoryRecall({
    transcript,
    scopeKey: `${repoPath}\0${activeChatSessionId ?? (chatDraftFolder ? `__draft__:${chatDraftFolder}` : '__new__')}`,
    value: draft,
    onAccept: setDraft,
    textareaRef: input,
    disabled: !listLoaded || !activeModel || isReadOnlySession,
    includeQueued: true,
  })
  const hasModels = availableModels.length > 0
  const imagesUnsupported = !!activeModel && !activeModel.images && fileAttachments.hasImages
  const hasPendingAttachments = attached.length > 0 || unsentGitContext.length > 0
  const canSend = listLoaded && !!activeModel && !isReadOnlySession && !recall.isActive && (!!draft.trim() || hasPendingAttachments) && !imagesUnsupported
  const send = async () => {
    if (!canSend) return
    recall.dismiss()
    const text = draft.trim()
    const sendScopeVersion = fileAttachments.getScopeVersion()
    const sendingFiles = fileAttachments.takeForSend()
    const targetCwd = !activeSessionIdRef.current && chatDraftFolder ? joinPath(repoPath, chatDraftFolder) : undefined
    await flushSettingsSaves()
    await sendManualChatMessage({
      store,
      chatApi: api.chat,
      repoPath,
      ...(targetCwd ? { targetCwd } : {}),
      text,
      fileAttachments: sendingFiles.map((item) => item.attachment),
      targetSessionId: activeSessionIdRef.current,
      model: activeModel ? { provider: activeModel.provider, id: activeModel.id } : null,
      onBeforeSend: () => {
        setDraft('')
        setImagePreview((prev) => (prev?.kind === 'pending' ? null : prev))
        scrollToBottom()
        syncVirtualToBottom()
      },
      onSessionCreated: (created) => {
        setDraftModel(null)
        justCreatedIdRef.current = created.id
        activeSessionIdRef.current = created.id
        adopt(created, false)
        promoteDraftChatContext(created.id)
      },
      onSuccess: () => releasePendingAttachments(sendingFiles),
      onRestore: (restoredText) => {
        setDraft(restoredText)
        fileAttachments.restore(sendingFiles, sendScopeVersion)
      },
      onError: (cause) => toast('error', busy ? 'The message could not be queued' : 'The agent could not start', errorMessage(cause)),
    })
  }
  const steerQueuedMessage = async (queueId: string) => {
    try {
      await api.chat.steerQueued(repoPath, queueId, activeSessionIdRef.current ?? undefined)
    } catch (cause) {
      toast('error', 'Could not steer the agent', errorMessage(cause))
    }
  }
  const removeQueuedMessage = async (queueId: string) => {
    try {
      await api.chat.removeQueued(repoPath, queueId, activeSessionIdRef.current ?? undefined)
    } catch (cause) {
      toast('error', 'Could not remove queued message', errorMessage(cause))
    }
  }
  const openGitContextMenu = (anchor: HTMLElement) => {
    const attachedKeys = new Set(gitContext.map(gitContextKey))
    const localBranches = branches.filter((branch) => branch.isLocal)
    const remoteBranches = branches.filter((branch) => branch.isRemote)
    const recentCommits = commits.slice(0, 15)
    const activeWorktrees = worktrees.filter((worktree) => !worktree.isBare)
    const changedFiles = status?.files ?? []
    const toggleContext = (item: AgentGitContext) => {
      const key = gitContextKey(item)
      if (attachedKeys.has(key)) removeChatContext(key)
      else store.getState().addChatContext(item)
    }
    const branchItem = (branch: (typeof branches)[number]): MenuItem => {
      const context: AgentGitContext = {
        kind: 'branch',
        name: branch.name,
        ...(branch.sha ? { sha: branch.sha } : {}),
        ...(branch.isRemote ? { isRemote: true } : {}),
      }
      return {
        label: branch.name,
        checked: attachedKeys.has(gitContextKey(context)),
        onSelect: () => toggleContext(context),
      }
    }
    openDropup(anchor, [
      {
        label: 'Commits',
        icon: <GitCommitHorizontal />,
        disabled: recentCommits.length === 0,
        submenu: recentCommits.map((commit) => {
          const context: AgentGitContext = { kind: 'commit', sha: commit.sha, summary: commit.summary }
          const title = `${commit.sha.slice(0, 7)} ${commit.summary}`
          return {
            label: title.length > 60 ? `${title.slice(0, 59)}…` : title,
            checked: attachedKeys.has(gitContextKey(context)),
            onSelect: () => toggleContext(context),
          }
        }),
      },
      {
        label: 'Branches',
        icon: <GitBranch />,
        disabled: branches.length === 0,
        submenu: [
          ...localBranches.map(branchItem),
          ...(localBranches.length > 0 && remoteBranches.length > 0 ? [{ type: 'separator' as const }] : []),
          ...remoteBranches.map(branchItem),
        ],
      },
      {
        label: 'Tags',
        icon: <Tag />,
        disabled: tags.length === 0,
        submenu: tags.map((tag) => {
          const context: AgentGitContext = {
            kind: 'tag',
            name: tag.name,
            ...(tag.sha ? { sha: tag.sha } : {}),
            ...(tag.annotated ? { annotated: true } : {}),
            ...(tag.message ? { message: tag.message } : {}),
          }
          return {
            label: tag.name,
            checked: attachedKeys.has(gitContextKey(context)),
            onSelect: () => toggleContext(context),
          }
        }),
      },
      {
        label: 'Worktrees',
        icon: <FolderTree />,
        disabled: activeWorktrees.length === 0,
        submenu: activeWorktrees.map((worktree) => {
          const context: AgentGitContext = {
            kind: 'worktree',
            path: worktree.path,
            name: worktree.name,
            ...(worktree.branch ? { branch: worktree.branch } : {}),
            ...(worktree.sha ? { sha: worktree.sha } : {}),
            isMain: worktree.isMain,
          }
          return {
            label: worktree.branch && worktree.branch !== worktree.name ? `${worktree.name} (${worktree.branch})` : worktree.name,
            checked: attachedKeys.has(gitContextKey(context)),
            onSelect: () => toggleContext(context),
          }
        }),
      },
      {
        label: 'Changed files',
        icon: <FileDiff />,
        disabled: changedFiles.length === 0,
        submenu: changedFiles.map((file) => {
          const context: AgentGitContext = {
            kind: 'file',
            path: file.path,
            ...(file.originalPath ? { originalPath: file.originalPath } : {}),
          }
          return {
            label: file.path.length > 60 ? `…${file.path.slice(-59)}` : file.path,
            checked: attachedKeys.has(gitContextKey(context)),
            onSelect: () => toggleContext(context),
          }
        }),
      },
    ])
  }
  const run = (action: () => Promise<AgentSessionInfo | void>, failure: string) => async () => {
    try {
      const info = await action()
      if (info) adopt(info)
    } catch (cause) {
      toast('error', failure, errorMessage(cause))
    }
  }
  const openFile = useCallback((path: string) => store.getState().openView({ kind: 'file', path }), [store])

  const openTranscriptContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    const linkItems = consumeLinkContextMenuItems(event, createMarkdownLinkActions(openFile))
    const selected = window.getSelection()?.toString() ?? ''
    const messageEl = event.target instanceof Element ? event.target.closest('.og-chat__assistant, .og-chat__user') : null
    const messageText = messageEl instanceof HTMLElement ? messageEl.innerText.trim() : ''
    const messageItems: MenuItem[] = []
    if (selected || messageText) {
      messageItems.push({ label: 'Copy', disabled: !selected, onSelect: () => void navigator.clipboard.writeText(selected) })
      if (messageText) messageItems.push({ label: 'Copy message', onSelect: () => void navigator.clipboard.writeText(messageText) })
    }
    const items = combineLinkAndMessageMenuItems(linkItems, messageItems)
    if (items.length === 0) return
    openContextMenu(event, items)
  }

  const providers = new Map<string, { label: string; models: AgentModelInfo[] }>()
  for (const model of availableModels) {
    const group = providers.get(model.provider) ?? { label: model.providerName || model.provider, models: [] }
    group.models.push(model)
    providers.set(model.provider, group)
  }

  const startNewSession = () => {
    chatEventBatcherRef.current?.clearAll()
    launchTokenRef.current++
    setError(null)
    setDraftModel(null)
    setImagePreview(null)
    activeSessionIdRef.current = null
    clearChatDraftFolder()
    setActiveChatSession(null)
    clearChatContext()
    setDraft('')
    fileAttachments.clear()
    requestAnimationFrame(() => input.current?.focus())
  }

  const selectSession = (sessionId: string) => {
    chatEventBatcherRef.current?.clearAll()
    launchTokenRef.current++
    setError(null)
    setImagePreview(null)
    setActiveChatSession(sessionId)
  }

  const renameSession = async (sessionId: string, title: string) => {
    try {
      await api.chat.rename(repoPath, sessionId, title)
    } catch (cause) {
      toast('error', 'The session could not be renamed', errorMessage(cause))
    }
  }

  const archiveSession = async (sessionId: string, archived: boolean) => {
    try {
      await api.chat.setArchived(repoPath, sessionId, archived)
    } catch (cause) {
      toast('error', archived ? 'The session could not be archived' : 'The session could not be unarchived', errorMessage(cause))
    }
  }

  const setSessionUnread = async (sessionId: string, unread: boolean) => {
    try {
      await api.chat.setUnread(repoPath, sessionId, unread)
    } catch (cause) {
      toast('error', 'The session could not be updated', errorMessage(cause))
    }
  }

  const deleteSession = async (sessionId: string) => {
    try {
      await api.chat.delete(repoPath, sessionId)
      dropChatSessionContext(sessionId)
      if (activeSessionIdRef.current === sessionId) {
        activeSessionIdRef.current = null
        setActiveChatSession(null)
      }
    } catch (cause) {
      toast('error', 'The session could not be deleted', errorMessage(cause))
    }
  }

  /** Activate or open `targetCwd`'s repository tab and return its store. */
  const openWorkspaceStore = async (targetCwd: string) => {
    const app = useApp.getState()
    const tab = app.tabs.find((item) => item.kind === 'repo' && samePath(item.repoPath, targetCwd))
    if (tab) app.activateTab(tab.id)
    const openedTab = tab ?? (await app.openRepo(targetCwd))
    if (!openedTab || openedTab.kind !== 'repo') return null
    const stores = useApp.getState().repoStores
    return (
      stores[openedTab.repoPath] ??
      Object.entries(stores).find(([storePath]) => samePath(storePath, openedTab.repoPath) || samePath(storePath, targetCwd))?.[1] ??
      null
    )
  }

  /** Fork `sessionId` directly into `targetCwd`, switch to that checkout, and open the new fork. */
  const forkIntoCheckout = async (sessionId: string, targetCwd: string, title?: string): Promise<boolean> => {
    let forked: AgentSessionSummary
    try {
      forked = await api.chat.fork(repoPath, sessionId, {
        cwd: targetCwd,
        ...(title ? { title } : {}),
      })
    } catch (cause) {
      toast('error', 'The session could not be forked', errorMessage(cause))
      return false
    }
    toast('success', 'Session forked', forked.title)
    const target = await openWorkspaceStore(forked.checkoutPath ?? forked.cwd)
    target?.getState().openChatSession(forked.id)
    return true
  }

  /** Copy a session's history into a workspace of the user's choosing, and show it there. */
  const forkSession = async (sessionId: string, preferredWorkspace?: string) => {
    const source = sessions.find((item) => item.id === sessionId)
    if (!source) return
    const checkouts = await api.git.checkouts(repoPath).catch(() => [])
    const openable = checkouts.filter((checkout) => !checkout.missing)
    const defaultCheckoutPath = defaultBranchResolution.checkout?.path
    const workspaces =
      openable.length > 0
        ? openable.map((checkout) => {
            const isDefault = Boolean(defaultCheckoutPath && samePath(checkout.path, defaultCheckoutPath))
            return {
              value: checkout.path,
              label: `${checkout.name}${checkout.branch && checkout.branch !== checkout.name ? ` (${checkout.branch})` : ''}${checkout.isMain ? ' · main checkout' : ''}${isDefault ? ' · default branch' : ''}`,
            }
          })
        : [{ value: repoPath, label: repoPath.split(/[\\/]/).pop() || repoPath }]
    const preferred = preferredWorkspace ? workspaces.find((workspace) => samePath(workspace.value, preferredWorkspace)) : undefined
    const defaultOption =
      source.detached && defaultCheckoutPath
        ? workspaces.find((workspace) => samePath(workspace.value, defaultCheckoutPath))
        : undefined
    const here = workspaces.find((workspace) => samePath(workspace.value, repoPath))
    const chosen = await prompt<{ workspace: string; title: string }>({
      title: source.detached ? 'Fork detached session to a live checkout' : 'Fork session',
      description: source.detached
        ? 'Start a new live session from this archived transcript in the checkout you pick.'
        : 'The fork starts with this session’s history, in the workspace you pick. The session it came from is left as it is.',
      width: 'sm',
      fields: [
        {
          name: 'workspace',
          type: 'select',
          label: 'Workspace',
          value: preferred?.value ?? defaultOption?.value ?? here?.value ?? workspaces[0].value,
          options: workspaces,
          filterable: true,
          filterPlaceholder: 'Find a workspace…',
        },
        {
          name: 'title',
          type: 'text',
          label: 'Session name',
          value: forkedSessionTitle(source.title),
          selectOnFocus: true,
        },
      ],
      submitLabel: 'Fork session',
      onSubmit: (values) => ({ workspace: String(values.workspace), title: String(values.title).trim() }),
    })
    if (!chosen) return
    await forkIntoCheckout(sessionId, chosen.workspace, chosen.title || undefined)
  }

  const hasActiveCommittedSession = Boolean(
    activeChatSessionId && ((session && session.id === activeChatSessionId) || activeSummary),
  )

  /** Explicitly start a new chat or fork the open session in the checkout holding the resolved default branch. */
  const runInDefaultBranchCheckout = async () => {
    const targetCheckout = defaultBranchResolution.checkout
    if (!targetCheckout) return
    if (hasActiveCommittedSession && activeChatSessionId) {
      if (busy) return
      await forkIntoCheckout(activeChatSessionId, targetCheckout.path)
      return
    }
    const target = await openWorkspaceStore(targetCheckout.path)
    if (!target) return
    if (draft.trim() || unsentGitContext.length > 0) {
      const movedText = draft
      const movedContext = [...unsentGitContext]
      setDraft('')
      clearUnsentChatContext()
      target.getState().startAgentChat({ text: movedText, context: movedContext, autoSend: false })
    } else {
      target.getState().setActiveChatSession(null)
      target.getState().toggleChat(true)
    }
  }

  const activeSwitcherInfo =
    session && session.id === activeChatSessionId
      ? {
          id: session.id,
          title: session.title,
          busy,
          waitingApproval: transcript ? hasPendingApproval(transcript) : false,
          model: session.model,
          detached: session.detached,
          folder: activeFolder,
          cwd: session.cwd,
        }
      : activeSummary
        ? {
            id: activeSummary.id,
            title: activeSummary.title,
            busy: activeSummary.busy,
            waitingApproval: activeSummary.waitingApproval,
            model: activeSummary.model,
            detached: activeSummary.detached,
            folder: activeFolder,
            cwd: activeSummary.cwd,
          }
        : null
  const showHomeSessionsList = !activeChatSessionId && !chatDraftFolder && !chatSessionsSidebar && sessions.length > 0
  const showDefaultBranchAction =
    Boolean(defaultBranchResolution.branch) &&
    ((Boolean(defaultBranchResolution.checkout) && !defaultBranchResolution.isCurrent) ||
      (isLinkedWorktree && !defaultBranchResolution.checkout && checkoutContext.branchLabel !== defaultBranchResolution.branch))
  const defaultBranchActionDisabled = !defaultBranchResolution.checkout || (hasActiveCommittedSession && busy)
  const defaultBranchActionLabel = hasActiveCommittedSession
    ? `Fork to ${defaultBranchResolution.branch}`
    : `Run in ${defaultBranchResolution.branch}`
  const defaultBranchActionTip = !defaultBranchResolution.checkout
    ? `Default branch "${defaultBranchResolution.branch}" is not checked out in any worktree`
    : hasActiveCommittedSession && busy
      ? `Stop the run before forking this session to "${defaultBranchResolution.branch}"`
      : hasActiveCommittedSession
        ? `Fork this session into the "${defaultBranchResolution.branch}" checkout\n${defaultBranchResolution.checkout.path}`
        : `Start a new chat in the "${defaultBranchResolution.branch}" checkout\n${defaultBranchResolution.checkout.path}`

  return (
    <div
      className="og-side og-side--right og-chat"
      data-testid="agent-chat"
      onFocus={() => {
        if (activeSessionIdRef.current) recordChatInteraction(repoPath, activeSessionIdRef.current)
      }}
    >
      <header className="og-chat__header">
        <div className="og-chat__header-top">
          <span className="og-chat__title">
            <Bot className="og-btn__icon" aria-hidden />
            Agent chat
          </span>
          <div className="og-chat__header-actions">
            <button
              type="button"
              className={cx('og-chip', 'og-chat__minimal-toggle', chatMinimalView && 'og-chip--active')}
              aria-pressed={chatMinimalView}
              data-tip={
                chatMinimalView
                  ? 'Minimal view is on: showing only the current step. Click to show all thinking and tool calls.'
                  : 'Minimal view: hide previous thinking and tool calls, showing only the current step.'
              }
              data-testid="chat-minimal-toggle"
              onClick={() => void updateSettings({ agents: { chatMinimalView: !chatMinimalView } })}
            >
              Minimal
            </button>
            <IconButton
              icon={PanelLeft}
              label="Toggle sessions sidebar"
              tip={chatSessionsSidebar ? 'Hide sessions sidebar' : 'Show sessions sidebar'}
              size="sm"
              active={chatSessionsSidebar}
              aria-pressed={chatSessionsSidebar}
              onClick={() => void updateSettings({ agents: { chatSessionsSidebar: !chatSessionsSidebar } })}
              data-testid="chat-sessions-sidebar-toggle"
            />
            <IconButton
              icon={Settings}
              label="AI settings"
              tip="Configure AI providers and models"
              size="sm"
              onClick={() => showPreferences('ai')}
              data-testid="chat-settings"
            />
            <IconButton
              icon={SquarePen}
              label="New chat"
              tip="Start a new chat"
              size="sm"
              onClick={startNewSession}
              data-testid="chat-new"
            />
            <IconButton icon={X} label="Close chat" tip="Close chat" size="sm" onClick={onClose} data-testid="chat-close" />
          </div>
        </div>
        <div className="og-chat__header-context">
          <span
            className={cx(
              'og-chat__checkout-chip',
              checkoutContext.kind === 'worktree' ? 'og-chat__checkout-chip--worktree' : 'og-chat__checkout-chip--main',
              checkoutContext.folder && 'og-chat__checkout-chip--folder',
            )}
            data-testid="chat-checkout-chip"
            data-checkout-kind={checkoutContext.kind}
            data-checkout-path={checkoutContext.path}
            data-folder={checkoutContext.folder || undefined}
            data-cwd={checkoutContext.cwd ?? checkoutContext.path}
            data-tip={checkoutContext.tooltip}
          >
            {checkoutContext.kind === 'worktree' ? (
              <FolderTree className="og-btn__icon" aria-hidden />
            ) : (
              <GitBranch className="og-btn__icon" aria-hidden />
            )}
            <span className="og-chat__checkout-branch">{checkoutContext.branchLabel}</span>
            <span className="og-chat__checkout-sep" aria-hidden>
              ·
            </span>
            {checkoutContext.folder ? (
              <>
                {checkoutContext.kind === 'worktree' && (
                  <>
                    <span className="og-chat__checkout-kind">{checkoutContext.kindLabel}</span>
                    <span className="og-chat__checkout-sep" aria-hidden>
                      ·
                    </span>
                  </>
                )}
                <span className="og-chat__checkout-folder" data-testid="chat-header-folder">
                  <Folder className="og-chat__checkout-folder-icon" aria-hidden />
                  <span className="og-chat__checkout-folder-path">{checkoutContext.folder}</span>
                </span>
              </>
            ) : (
              <span className="og-chat__checkout-kind">{checkoutContext.kindLabel}</span>
            )}
          </span>
          {showDefaultBranchAction && (
            <button
              type="button"
              className="og-chat__default-action"
              disabled={defaultBranchActionDisabled}
              data-testid="chat-default-branch-action"
              data-tip={defaultBranchActionTip}
              onClick={() => void runInDefaultBranchCheckout()}
            >
              {hasActiveCommittedSession ? <GitFork className="og-btn__icon" aria-hidden /> : <GitBranch className="og-btn__icon" aria-hidden />}
              <span className="og-chat__default-action-label">{defaultBranchActionLabel}</span>
            </button>
          )}
        </div>
      </header>
      <div className={cx('og-chat__workspace', chatSessionsSidebar && 'og-chat__workspace--split')}>
        {chatSessionsSidebar && (
          <ChatSessionsList
            variant="sidebar"
            sessions={sessions}
            activeSessionId={activeChatSessionId}
            onSelect={selectSession}
            onNewSession={startNewSession}
            onFork={forkSession}
            onRename={renameSession}
            onArchive={archiveSession}
            onSetUnread={setSessionUnread}
            onDelete={deleteSession}
          />
        )}
        <div className="og-chat__main">
          {activeSwitcherInfo ? (
            <ChatSessionSwitcher
              activeSession={activeSwitcherInfo}
              sessions={sessions}
              showBack={!chatSessionsSidebar}
              onBack={() => setActiveChatSession(null)}
              onSelect={selectSession}
              onNewSession={startNewSession}
              onFork={forkSession}
              onRename={renameSession}
              onArchive={archiveSession}
              onDelete={deleteSession}
            />
          ) : !activeChatSessionId && chatDraftFolder && !chatSessionsSidebar && sessions.length > 0 ? (
            <div className="og-chat__session-bar" data-testid="chat-draft-folder-bar">
              <IconButton
                icon={ArrowLeft}
                label="Back to sessions"
                tip="Back to sessions"
                size="sm"
                onClick={startNewSession}
                data-testid="chat-back-to-sessions"
              />
              <span
                className="og-chat__draft-folder-label"
                data-tip={`New chat in ${chatDraftFolder}\n${activeAbsoluteCwd}`}
              >
                <Folder className="og-btn__icon" aria-hidden />
                <span className="og-chat__draft-folder-text">{`New chat in ${chatDraftFolder}`}</span>
              </span>
            </div>
          ) : null}
          <div className="og-chat__controls">
            {listLoaded && (
              <select
                className="og-chat__model"
                aria-label="Model"
                data-testid="chat-model"
                value={activeModel ? modelRefKey(activeModel) : ''}
                disabled={busy || isReadOnlySession || !hasModels}
                onChange={(event) => {
                  const ref = parseModelRefKey(event.target.value)
                  if (!ref) return
                  if (session && session.id === activeChatSessionId) {
                    void run(() => api.chat.setModel(repoPath, ref.provider, ref.id, session.id), 'The model could not be changed')()
                  } else {
                    const picked = availableModels.find((m) => m.provider === ref.provider && m.id === ref.id) ?? null
                    setDraftModel(picked)
                  }
                }}
              >
                {!activeModel && <option value="">No model configured</option>}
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
            )}
            {listLoaded && activeModel?.reasoning && (
              <select
                className="og-chat__reasoning"
                aria-label="Reasoning effort"
                data-testid="chat-reasoning"
                data-tip="Reasoning effort for Agent chat (saved per profile)"
                value={activeReasoningEffort}
                disabled={busy || isReadOnlySession || supportedReasoningEfforts.length <= 1}
                onChange={(event) => {
                  const next = validReasoningEffort(event.target.value)
                  if (!next) return
                  void updateSettings({ ai: { chatReasoningEffort: next } })
                }}
              >
                {supportedReasoningEfforts.map((level) => (
                  <option key={level} value={level}>
                    {`Reasoning: ${AI_REASONING_EFFORT_LABELS[level]}`}
                  </option>
                ))}
              </select>
            )}
            <SegmentedControl
              label="Tool access"
              className={cx(
                'og-chat__access',
                chatAccess === 'full' && 'og-chat__access--full',
                chatAccess === 'readonly' && 'og-chat__access--readonly',
              )}
              value={chatAccess}
              onChange={(next) => void updateSettings({ agents: { chatAccess: next } })}
              options={[
                { value: 'readonly', label: 'Read-only', tip: 'Only read files, search, and inspect git; no edits or shell commands' },
                { value: 'ask', label: 'Ask', tip: 'Ask before running commands or editing files' },
                { value: 'full', label: 'Full access', tip: 'Run commands and edits without asking' },
              ]}
            />
          </div>
          <div className="og-chat__body">
            {showHomeSessionsList ? (
              <div className="og-chat__home">
                {error && <div className="og-chat__notice og-chat__notice--error">{error}</div>}
                {listLoaded && !activeModel && (
                  <div className="og-chat__home-notice">
                    <span>No AI model configured.</span>
                    <Button variant="primary" size="sm" onClick={() => showPreferences('ai')} data-testid="chat-configure-ai">
                      Configure AI…
                    </Button>
                  </div>
                )}
                <ChatSessionsList
                  variant="home"
                  sessions={sessions}
                  activeSessionId={activeChatSessionId}
                  onSelect={selectSession}
                  onFork={forkSession}
                  onRename={renameSession}
                  onArchive={archiveSession}
                  onSetUnread={setSessionUnread}
                  onDelete={deleteSession}
                />
              </div>
            ) : (
              <div className="og-chat__transcript-wrap">
                <div
                  ref={scroller}
                  className="og-chat__transcript"
                  data-testid="chat-transcript"
                  data-loaded-count={String(visibleItems.length)}
                  onScroll={() => {
                    handleScroll()
                    handleVirtualScroll()
                  }}
                  onWheel={(event) => handleWheel(event.deltaY)}
                  onContextMenu={openTranscriptContextMenu}
                >
                  {error && <EmptyState title="Agent chat could not start">{error}</EmptyState>}
                  {!error && (!listLoaded || (activeChatSessionId && loadingSession && !transcript)) && (
                    <EmptyState title="Starting agent chat…" />
                  )}
                  {!error && listLoaded && !loadingSession && (!activeChatSessionId || transcript?.items.length === 0) && !activeModel && (
                    <EmptyState
                      title="No AI model configured"
                      actions={
                        <Button variant="primary" size="sm" onClick={() => showPreferences('ai')} data-testid="chat-configure-ai">
                          Configure AI…
                        </Button>
                      }
                    >
                      Add an AI provider and model in Preferences to start chatting with the agent.
                    </EmptyState>
                  )}
                  {!error && listLoaded && !loadingSession && (!activeChatSessionId || transcript?.items.length === 0) && activeModel && (
                    <EmptyState title={activeFolder ? `Ask the agent about ${activeFolder}` : 'Ask the agent about this checkout'}>
                      {chatAccess === 'readonly'
                        ? `It works in ${activeAbsoluteCwd}. Read-only mode is on: it can inspect files and git history, with no edits or shell commands.`
                        : chatAccess === 'full'
                          ? `It works in ${activeAbsoluteCwd}. Full access is on: commands and edits run without asking.`
                          : `It works in ${activeAbsoluteCwd}. Reading runs at once; commands and edits wait for you to allow them.`}
                    </EmptyState>
                  )}
                  {visibleItems.length > 0 && (
                    <div
                      ref={virtualListRef}
                      className="og-vlist og-vlist--chat"
                      data-testid="chat-transcript-list"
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
                            return (
                              <VirtualTranscriptRow key={itemKey} itemKey={itemKey} observe={observeVirtualItem}>
                                <AgentChatTranscriptItem
                                  item={item}
                                  showThinking={showThinking}
                                  repoPath={repoPath}
                                  markdownBaseDir={markdownBaseDir}
                                  openFile={openFile}
                                  onPreviewImage={openMessageImagePreview}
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
                  {activity && <TranscriptActivity label={activity.label} since={activity.since} />}
                </div>
                {!pinned && (
                  <button
                    type="button"
                    className="og-chat__jump"
                    aria-label="Scroll to latest"
                    title="Scroll to latest"
                    data-testid="chat-scroll-bottom"
                    onClick={() => {
                      scrollToBottom()
                      syncVirtualToBottom()
                    }}
                  >
                    <ArrowDown className="og-btn__icon" aria-hidden />
                  </button>
                )}
              </div>
            )}
            {!showHomeSessionsList && queuedMessages.length > 0 && (
              <section className="og-chat__queued" aria-label="Queued messages" data-testid="chat-queued">
                <div className="og-chat__queued-head">
                  <span className="og-chat__queued-label">
                    <Clock className="og-chat__queued-icon" aria-hidden />
                    Queued
                    <span className="og-chat__queued-count">{queuedMessages.length}</span>
                  </span>
                </div>
                <div ref={queuedListRef} className="og-chat__queued-list">
                  {queuedMessages.map((item) => (
                    <div
                      key={item.id}
                      className={cx('og-chat__queued-item', item.steering && 'og-chat__queued-item--steering')}
                      data-testid="chat-queued-item"
                      data-steering={item.steering ? 'true' : 'false'}
                    >
                      <div className="og-chat__queued-content">
                        {item.attachments?.length ? <Attachments items={item.attachments} onPreviewImage={openMessageImagePreview} /> : null}
                        {item.text && <div className="og-chat__queued-text selectable">{item.text}</div>}
                      </div>
                      <div className="og-chat__queued-actions">
                        <button
                          type="button"
                          className={cx('og-chat__steer-btn', item.steering && 'og-chat__steer-btn--active')}
                          disabled={item.steering}
                          data-tip={item.steering ? 'Will steer the agent after the current step' : 'Steer the agent with this message now'}
                          data-testid="chat-queued-steer"
                          onClick={() => void steerQueuedMessage(item.id)}
                        >
                          {item.steering ? (
                            <LoaderCircle className="og-btn__icon og-chat__spin" aria-hidden />
                          ) : (
                            <CornerDownRight className="og-btn__icon" aria-hidden />
                          )}
                          <span>{item.steering ? 'Steering…' : 'Steer'}</span>
                        </button>
                        {!item.steering && (
                          <button
                            type="button"
                            className="og-chat__queued-remove"
                            aria-label="Remove queued message"
                            data-tip="Remove queued message"
                            data-testid="chat-queued-remove"
                            onClick={() => void removeQueuedMessage(item.id)}
                          >
                            <X aria-hidden />
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            )}
            {isDetached && activeDetached ? (
              <div className="og-chat__detached-bar" data-testid="chat-detached-bar">
                <div className="og-chat__detached-head">
                  <Archive className="og-btn__icon og-chat__detached-icon" aria-hidden />
                  <span className="og-chat__detached-title">Archived from removed worktree</span>
                  {activeDetached.branch && (
                    <span
                      className="og-chat__detached-branch"
                      data-testid="chat-detached-branch"
                      data-tip={`Original branch: ${activeDetached.branch}\n${activeDetached.cwd}`}
                    >
                      <GitBranch className="og-btn__icon" aria-hidden />
                      {activeDetached.branch}
                    </span>
                  )}
                  {activeDetached.folder && (
                    <span
                      className="og-chat__detached-folder"
                      data-testid="chat-detached-folder"
                      data-tip={`Original folder: ${activeDetached.folder}\n${activeDetached.cwd}`}
                    >
                      <Folder className="og-btn__icon" aria-hidden />
                      {activeDetached.folder}
                    </span>
                  )}
                </div>
                <p className="og-chat__detached-note" data-tip={activeDetached.cwd}>
                  This worktree was removed, so the transcript is read-only and cannot be resumed here. Fork it to a live checkout to continue.
                </p>
                <div className="og-chat__detached-actions">
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    icon={GitFork}
                    onClick={() => activeChatSessionId && void forkSession(activeChatSessionId)}
                    data-testid="chat-detached-fork"
                  >
                    Fork to a live checkout…
                  </Button>
                  {defaultBranchResolution.checkout && defaultBranchResolution.branch && (
                    <Button
                      type="button"
                      size="sm"
                      icon={GitBranch}
                      data-tip={`Fork directly into "${defaultBranchResolution.branch}"\n${defaultBranchResolution.checkout.path}`}
                      onClick={() =>
                        activeChatSessionId &&
                        defaultBranchResolution.checkout &&
                        void forkIntoCheckout(activeChatSessionId, defaultBranchResolution.checkout.path)
                      }
                      data-testid="chat-detached-fork-default"
                    >
                      {`Fork to ${defaultBranchResolution.branch}`}
                    </Button>
                  )}
                </div>
              </div>
            ) : isFolderUnavailable && activeUnavailableFolder ? (
              <div className="og-chat__detached-bar og-chat__detached-bar--missing-folder" data-testid="chat-missing-folder-bar">
                <div className="og-chat__detached-head">
                  <TriangleAlert className="og-btn__icon og-chat__missing-folder-icon" aria-hidden />
                  <span className="og-chat__detached-title">Folder no longer available</span>
                  <span
                    className="og-chat__detached-folder"
                    data-testid="chat-missing-folder-path"
                    data-tip={activeUnavailableFolder.cwd}
                  >
                    <Folder className="og-btn__icon" aria-hidden />
                    {activeUnavailableFolder.folder ?? activeUnavailableFolder.cwd}
                  </span>
                </div>
                <p className="og-chat__detached-note" data-tip={activeUnavailableFolder.cwd}>
                  {`${activeUnavailableFolder.reason} The transcript is read-only and cannot be resumed here. Fork it to a live checkout to continue.`}
                </p>
                <div className="og-chat__detached-actions">
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    icon={GitFork}
                    onClick={() => activeChatSessionId && void forkSession(activeChatSessionId)}
                    data-testid="chat-missing-folder-fork"
                  >
                    Fork to a live checkout…
                  </Button>
                  {defaultBranchResolution.checkout && defaultBranchResolution.branch && (
                    <Button
                      type="button"
                      size="sm"
                      icon={GitBranch}
                      data-tip={`Fork directly into "${defaultBranchResolution.branch}"\n${defaultBranchResolution.checkout.path}`}
                      onClick={() =>
                        activeChatSessionId &&
                        defaultBranchResolution.checkout &&
                        void forkIntoCheckout(activeChatSessionId, defaultBranchResolution.checkout.path)
                      }
                      data-testid="chat-missing-folder-fork-default"
                    >
                      {`Fork to ${defaultBranchResolution.branch}`}
                    </Button>
                  )}
                </div>
              </div>
            ) : (
              <>
                <ChatContextBar
                  items={gitContext}
                  sentKeys={sentChatContextKeys}
                  onRemove={removeChatContext}
                  onClear={clearUnsentChatContext}
                />
                <form
                  className={cx('og-chat__composer', dropping && 'og-chat__composer--dropping')}
                  data-testid="chat-composer"
                  onSubmit={(event) => {
                    event.preventDefault()
                    void send()
                  }}
                  onDragOver={fileAttachments.onDragOver}
                  onDragLeave={fileAttachments.onDragLeave}
                  onDrop={fileAttachments.onDrop}
                >
                  {attached.length > 0 && (
                    <div className="og-chat__attachments og-chat__attachments--pending" data-testid="chat-attachments">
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
                              data-testid="chat-attachment-preview"
                              onClick={() => setImagePreview({ kind: 'pending', key: item.key })}
                            >
                              <img className="og-chat__chip-thumb" src={item.preview} alt="" />
                              <span className="og-chat__chip-name">{item.name}</span>
                            </button>
                            <button type="button" className="og-chat__chip-remove" aria-label={`Take off ${item.name}`} onClick={() => detach(item.key)}>
                              <X aria-hidden />
                            </button>
                          </span>
                        ) : (
                          <span key={item.key} className="og-chat__chip" title={'path' in item.attachment ? item.attachment.path : item.name}>
                            <FileText className="og-btn__icon" aria-hidden />
                            <span className="og-chat__chip-name">{item.name}</span>
                            <button type="button" className="og-chat__chip-remove" aria-label={`Take off ${item.name}`} onClick={() => detach(item.key)}>
                              <X aria-hidden />
                            </button>
                          </span>
                        ),
                      )}
                    </div>
                  )}
                  {imagesUnsupported && activeModel && (
                    <div className="og-chat__composer-note" data-testid="chat-no-images">
                      {activeModel.name} cannot be given images. Pick a model that can, or take the images off.
                    </div>
                  )}
                  <div className="og-chat__input-wrap">
                    <textarea
                      ref={input}
                      className="og-chat__input"
                      value={draft}
                      rows={2}
                      placeholder={
                        recall.isActive
                          ? ''
                          : !activeModel
                            ? 'Configure an AI provider in Preferences to send messages…'
                            : busy
                              ? 'Queue a follow-up message while the agent works…'
                              : chatAccess === 'readonly'
                                ? 'Ask a question about this checkout — read-only mode (Enter sends, Shift+Enter for a new line)'
                                : 'Ask the agent to do something (Enter sends, Shift+Enter for a new line; paste or drop files to attach them)'
                      }
                      aria-label="Message to the agent"
                      data-testid="chat-input"
                      disabled={!listLoaded || !activeModel}
                      onChange={(event) => setDraft(event.target.value)}
                      onBlur={recall.dismiss}
                      onPaste={paste}
                      onKeyDown={(event) => {
                        if (recall.onKeyDown(event)) return
                        if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                          event.preventDefault()
                          void send()
                        }
                      }}
                    />
                    <ChatComposerGhost text={recall.ghostText} testIdPrefix="chat-input" />
                  </div>
                  <div className="og-chat__composer-actions">
                    <input
                      ref={picker}
                      type="file"
                      multiple
                      hidden
                      data-testid="chat-file-input"
                      onChange={fileAttachments.onFileInputChange}
                    />
                    <div className="og-chat__composer-left">
                      <IconButton icon={Paperclip} label="Attach files" size="sm" disabled={!listLoaded || !activeModel} onClick={fileAttachments.openPicker} data-testid="chat-attach" />
                      <IconButton
                        icon={GitBranch}
                        label="Attach git context"
                        tip="Attach commit, branch, worktree, or changed file"
                        size="sm"
                        onClick={(event) => openGitContextMenu(event.currentTarget)}
                        data-testid="chat-attach-git"
                      />
                    </div>
                    {busy && (
                      <Button
                        type="button"
                        size="sm"
                        variant="danger"
                        icon={Square}
                        onClick={run(() => api.chat.abort(repoPath, activeSessionIdRef.current ?? undefined), 'The agent could not be stopped')}
                        data-testid="chat-stop"
                      >
                        Stop
                      </Button>
                    )}
                    <Button type="submit" size="sm" variant="primary" icon={Send} disabled={!canSend} data-testid="chat-send">
                      {busy ? 'Queue' : 'Send'}
                    </Button>
                  </div>
                </form>
              </>
            )}
          </div>
        </div>
      </div>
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
