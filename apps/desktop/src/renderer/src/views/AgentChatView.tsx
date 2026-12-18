/**
 * Agent chat, for the checkout of this tab. The session lives in the main
 * process, so closing the view leaves the agent working and opening it again
 * finds the transcript as it was.
 */
import { useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type MouseEvent as ReactMouseEvent } from 'react'
import {
  Archive,
  ArrowDown,
  Bot,
  Check,
  ChevronRight,
  CircleAlert,
  CircleHelp,
  Clock,
  Copy,
  CornerDownRight,
  FileDiff,
  FileText,
  FolderTree,
  GitBranch,
  GitCommitHorizontal,
  GitFork,
  LoaderCircle,
  Maximize2,
  PanelLeft,
  Paperclip,
  Send,
  Settings,
  Square,
  SquarePen,
  Tag,
  Wrench,
  X,
} from 'lucide-react'
import { api, errorMessage, useAppEvent } from '@renderer/api/client'
import { useApp } from '@renderer/state/appStore'
import { recordChatInteraction } from '@renderer/state/notificationsStore'
import { useRepo, useRepoStore } from '@renderer/state/repoStore'
import { openContextMenu, openDropup, toast, type MenuItem } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { ImagePreviewModal, type ImagePreviewItem } from '@renderer/ui/ImagePreviewModal'
import { EmptyState, SegmentedControl } from '@renderer/ui/Misc'
import { prompt } from '@renderer/ui/prompt'
import { MarkdownView } from '@renderer/components/code/MarkdownView'
import { ChatContextBar, gitContextIcon } from '@renderer/components/chat/ChatContextBar'
import {
  clearDeliveredContextIfEmpty,
  sendLaunchChatRequest,
  sendManualChatMessage,
  unsentChatContext,
} from '@renderer/components/chat/chatContextDelivery'
import { ChatSessionsList } from '@renderer/components/chat/ChatSessionsList'
import { ChatSessionSwitcher } from '@renderer/components/chat/ChatSessionSwitcher'
import { cx } from '@renderer/util/cx'
import { samePath } from '@renderer/util/paths'
import {
  applyAgentChatEvent,
  describeChatCheckout,
  forkedSessionTitle,
  formatElapsed,
  gitContextKey,
  hasPendingApproval,
  visibleTranscriptItems,
  type AgentApproval,
  type AgentApprovalState,
  type AgentAttachment,
  type AgentAttachmentInfo,
  type AgentGitContext,
  type AgentModelInfo,
  type AgentSessionInfo,
  type AgentSessionSummary,
  type AgentTranscript,
  type AgentTranscriptItem,
} from '@shared/agentChat'
import { resolveDefaultBranchCheckout } from '@shared/defaultBranch'
import {
  AI_REASONING_EFFORT_LABELS,
  clampReasoningEffort,
  effectiveAiReasoningEffort,
  modelReasoningLevels,
  modelRefKey,
  parseModelRefKey,
  validReasoningEffort,
} from '@shared/settings'
import type { AiReasoningEffort } from '@shared/types'
import '../styles/agentChat.css'

/** A file or image waiting in the composer to go with the next message. */
interface Pending {
  key: number
  name: string
  attachment: AgentAttachment
  /** It is an image. */
  image: boolean
  /** An object URL or data URL to show the image by, where there is one. */
  preview?: string
}

type ChatImagePreview =
  | { kind: 'pending'; key: number }
  | { kind: 'message'; items: ImagePreviewItem[]; index: number }

const IMAGE_FILE = /\.(png|jpe?g|gif|webp|bmp|tiff?|heic|heif|avif)$/i
const baseName = (file: string) => file.split(/[\\/]/).pop() || file
let nextKey = 0
let pastedImages = 0

/** Files given to the page, by drop, paste or the file picker, as attachments. Files with no path that are not images cannot be sent. */
async function pendingFiles(files: File[]): Promise<Pending[]> {
  const pending: Pending[] = []
  for (const file of files) {
    const image = file.type.startsWith('image/') || IMAGE_FILE.test(file.name)
    const preview = image ? URL.createObjectURL(file) : undefined
    const path = window.opengit.pathForFile(file)
    if (path) {
      pending.push({ key: nextKey++, name: file.name || baseName(path), attachment: { path }, image, preview })
    } else if (image) {
      const data = await base64(file)
      // A pasted image comes as `image.png` whatever it is.
      const name = file.name && file.name !== 'image.png' ? file.name : `Pasted image ${++pastedImages}.${file.type.split('/')[1] || 'png'}`
      pending.push({ key: nextKey++, name, attachment: { name, mimeType: file.type || 'image/png', data }, image, preview })
    } else {
      toast('error', `${file.name || 'The file'} could not be attached`, 'It is not a file on this computer.')
    }
  }
  return pending
}

function base64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''))
    reader.onerror = () => reject(reader.error ?? new Error('The file could not be read.'))
    reader.readAsDataURL(file)
  })
}

const release = (items: Pending[]) =>
  items.forEach((item) => {
    if (item.preview?.startsWith('blob:')) URL.revokeObjectURL(item.preview)
  })

/** The files, images, and git context labels a message was sent with. */
function Attachments({
  items,
  onPreviewImage,
}: {
  items: AgentAttachmentInfo[]
  onPreviewImage?: (items: ImagePreviewItem[], activeIndex: number) => void
}) {
  const previewItems: ImagePreviewItem[] = []
  const previewIndexByItemIndex = new Map<number, number>()
  items.forEach((item, index) => {
    if (!item.kind && item.image) {
      previewIndexByItemIndex.set(index, previewItems.length)
      previewItems.push({
        key: `${index}:${item.name}`,
        name: item.name,
        src: item.image,
        detail: item.path ?? item.detail,
      })
    }
  })

  return (
    <div className="og-chat__attachments">
      {items.map((item, index) => {
        if (item.kind) {
          const Icon = gitContextIcon(item.kind)
          return (
            <span
              key={index}
              className={cx('og-chat__chip', 'og-chat__chip--git', `og-chat__chip--${item.kind}`)}
              data-testid="chat-context-chip"
              data-context-kind={item.kind}
              title={item.detail ?? item.path ?? item.name}
            >
              <Icon className="og-btn__icon" aria-hidden />
              <span className="og-chat__chip-name">{item.name}</span>
            </span>
          )
        }
        if (item.image) {
          const previewIndex = previewIndexByItemIndex.get(index)
          if (onPreviewImage && previewIndex !== undefined) {
            return (
              <button
                key={index}
                type="button"
                className="og-chat__attachment-image-btn"
                aria-label={`Preview ${item.name}`}
                data-tip={`Preview ${item.name}`}
                data-testid="chat-message-image-preview"
                onClick={() => onPreviewImage(previewItems, previewIndex)}
              >
                <img className="og-chat__attachment-image" src={item.image} alt={item.name} />
                <span className="og-chat__attachment-image-badge" aria-hidden>
                  <Maximize2 className="og-btn__icon" />
                </span>
              </button>
            )
          }
          return <img key={index} className="og-chat__attachment-image" src={item.image} alt={item.name} title={item.path ?? item.name} />
        }
        return (
          <span key={index} className="og-chat__chip" title={item.path ?? item.name}>
            <FileText className="og-btn__icon" aria-hidden />
            <span className="og-chat__chip-name">{item.name}</span>
          </span>
        )
      })}
    </div>
  )
}

/** The buttons that answer a tool call waiting for the user. */
function ApprovalActions({ requestId, tool }: { requestId: string; tool: string }) {
  const answer = (choice: AgentApproval) => void api.chat.answer(requestId, choice).catch((error) => toast('error', 'The answer did not reach the agent', errorMessage(error)))
  return (
    <div className="og-chat__approval-actions" data-testid="chat-approval">
      <span className="og-chat__approval-ask">Run this?</span>
      <Button size="sm" variant="primary" icon={Check} onClick={() => answer('once')} data-testid="chat-allow">
        Allow
      </Button>
      <Button size="sm" onClick={() => answer('always')} data-testid="chat-allow-always">
        Always allow {tool}
      </Button>
      <Button size="sm" variant="ghost" icon={X} onClick={() => answer('deny')} data-testid="chat-deny">
        Deny
      </Button>
    </div>
  )
}

const ANSWERED: Record<AgentApprovalState, string> = { pending: '', allowed: 'allowed', denied: 'denied' }

/** Copies a message to the clipboard, confirming with a check for a moment. */
function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<number | null>(null)
  useEffect(() => () => {
    if (timer.current !== null) window.clearTimeout(timer.current)
  }, [])
  const copy = () => {
    void navigator.clipboard.writeText(text).then(
      () => {
        setCopied(true)
        if (timer.current !== null) window.clearTimeout(timer.current)
        timer.current = window.setTimeout(() => setCopied(false), 1500)
      },
      (cause) => toast('error', 'The message could not be copied', errorMessage(cause)),
    )
  }
  return (
    <button
      type="button"
      className={cx('og-chat__copy', copied && 'og-chat__copy--done')}
      aria-label={copied ? 'Copied' : 'Copy message'}
      data-tip={copied ? 'Copied' : 'Copy message'}
      data-testid="chat-copy"
      onClick={(event) => {
        event.stopPropagation()
        copy()
      }}
    >
      {copied ? <Check className="og-btn__icon" aria-hidden /> : <Copy className="og-btn__icon" aria-hidden />}
    </button>
  )
}

/** A live ticking elapsed timer for an action currently in progress. */
function ElapsedTimer({
  since,
  baseMs = 0,
  className,
  testId,
}: {
  since?: number
  baseMs?: number
  className?: string
  testId?: string
}) {
  const fallback = useRef(Date.now())
  const start = since ?? fallback.current
  const [now, setNow] = useState(() => Date.now())
  const elapsed = baseMs + Math.max(0, now - start)
  const subMinute = elapsed < 60_000

  useEffect(() => {
    setNow(Date.now())
    const id = window.setInterval(() => setNow(Date.now()), subMinute ? 100 : 1_000)
    return () => window.clearInterval(id)
  }, [start, subMinute])

  return (
    <span className={cx('og-chat__timer og-chat__timer--active', className)} data-testid={testId} aria-live="off">
      {formatElapsed(elapsed)}
    </span>
  )
}

/** What the transcript shows at the bottom when the agent is working outside an active thinking block or tool call. */
function activeStatus(transcript: AgentTranscript | null): { label: string; since?: number } | null {
  if (!transcript?.busy) return null
  const items = transcript.items
  const waitingApproval = items.some((item) => (item.kind === 'approval' && item.answer === 'pending') || (item.kind === 'tool' && item.approval?.answer === 'pending'))
  if (waitingApproval) return null
  if (items.some((item) => item.kind === 'tool' && item.status === 'running')) return null
  const last = items.at(-1)
  if (last?.kind === 'assistant' && last.streaming) {
    if (last.thinkingActive) return null
    if (last.preparingTool) return { label: 'Preparing tool call…', since: transcript.activityStartedAt }
    if (last.text) return { label: 'Working…', since: transcript.activityStartedAt }
  }
  return { label: 'Thinking…', since: transcript.activityStartedAt }
}

function ToolItem({ item }: { item: Extract<AgentTranscriptItem, { kind: 'tool' }> }) {
  const [open, setOpen] = useState(false)
  const waiting = item.approval?.answer === 'pending'
  const running = item.status === 'running' && !waiting
  const Icon = waiting ? CircleHelp : item.status === 'running' ? LoaderCircle : item.status === 'error' ? CircleAlert : Wrench
  return (
    <div className={cx('og-chat__tool', `og-chat__tool--${item.status}`, running && 'og-chat__tool--active', waiting && 'og-chat__tool--waiting')} data-testid="chat-tool">
      <button type="button" className="og-chat__tool-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <ChevronRight className={cx('og-chat__chevron', open && 'og-chat__chevron--open')} aria-hidden />
        <Icon className={cx('og-btn__icon', running && 'og-chat__spin og-chat__active-icon')} aria-hidden />
        <span className="og-chat__tool-name">{item.name}</span>
        <span className="og-chat__tool-summary">{item.summary}</span>
        {item.approval && !waiting && <span className={cx('og-chat__tool-answer', `og-chat__tool-answer--${item.approval.answer}`)}>{ANSWERED[item.approval.answer]}</span>}
        {running ? (
          <ElapsedTimer since={item.startedAt} testId="chat-tool-timer" />
        ) : (
          !waiting &&
          item.durationMs !== undefined && (
            <span className="og-chat__timer" data-testid="chat-tool-timer">
              {formatElapsed(item.durationMs)}
            </span>
          )
        )}
      </button>
      {/* What is to run is shown in full while it waits: the line above may be cut short. */}
      {waiting && item.summary.length > 60 && <pre className="og-chat__tool-output selectable">{item.summary}</pre>}
      {waiting && item.approval && <ApprovalActions requestId={item.approval.requestId} tool={item.name} />}
      {open && item.output && <pre className="og-chat__tool-output selectable">{item.output}</pre>}
    </div>
  )
}

/** A call asked about before it has been reported as started. */
function ApprovalItem({ item }: { item: Extract<AgentTranscriptItem, { kind: 'approval' }> }) {
  return (
    <div className={cx('og-chat__tool', item.answer === 'pending' && 'og-chat__tool--waiting')} data-testid="chat-tool">
      <div className="og-chat__tool-head">
        <CircleHelp className="og-btn__icon" aria-hidden />
        <span className="og-chat__tool-name">{item.tool}</span>
        <span className="og-chat__tool-summary">{item.summary}</span>
        {item.answer !== 'pending' && <span className={cx('og-chat__tool-answer', `og-chat__tool-answer--${item.answer}`)}>{ANSWERED[item.answer]}</span>}
      </div>
      {item.answer === 'pending' && <ApprovalActions requestId={item.requestId} tool={item.tool} />}
    </div>
  )
}

function Item({
  item,
  showThinking,
  repoPath,
  openFile,
  onPreviewImage,
}: {
  item: AgentTranscriptItem
  showThinking: boolean
  repoPath: string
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
          {showThinking && (
            <details className={cx('og-chat__thinking', item.thinkingActive && 'og-chat__thinking--active')} data-testid="chat-thinking">
              <summary className="og-chat__thinking-head">
                <ChevronRight className="og-chat__chevron" aria-hidden />
                {item.thinkingActive && <LoaderCircle className="og-btn__icon og-chat__spin og-chat__active-icon" aria-hidden />}
                <span className="og-chat__thinking-label">{item.thinkingActive ? 'Thinking…' : 'Thinking'}</span>
                {item.thinkingActive ? (
                  <ElapsedTimer since={item.thinkingStartedAt} baseMs={item.thinkingDurationMs} testId="chat-thinking-timer" />
                ) : (
                  item.thinkingDurationMs !== undefined && (
                    <span className="og-chat__timer" data-testid="chat-thinking-timer">
                      {formatElapsed(item.thinkingDurationMs)}
                    </span>
                  )
                )}
              </summary>
              {item.thinking && <div className="selectable">{item.thinking}</div>}
            </details>
          )}
          {item.text && <MarkdownView source={item.text} path="" repoPath={repoPath} onOpenFile={openFile} copyCodeBlocks />}
          {item.error && <div className="og-chat__error selectable">{item.error}</div>}
          {/* The button waits for the reply to finish: mid-stream there is only partial text, and it would sit on the activity line. */}
          {!item.streaming && item.text.trim() && <CopyButton text={item.text} />}
        </div>
      )
    }
    case 'tool':
      return <ToolItem item={item} />
    case 'approval':
      return <ApprovalItem item={item} />
    case 'notice':
      return <div className={cx('og-chat__notice', item.tone === 'error' && 'og-chat__notice--error')}>{item.text}</div>
  }
}

export function AgentChatView({ onClose }: { onClose: () => void }) {
  const store = useRepoStore()
  const repoPath = useRepo((state) => state.path)
  const info = useRepo((state) => state.info)
  const gitContext = useRepo((state) => state.chatContext)
  const sentChatContextKeys = useRepo((state) => state.sentChatContextKeys)
  const activeChatSessionId = useRepo((state) => state.activeChatSessionId)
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
  const aiSettingsKey = JSON.stringify(aiSettings)
  const updateSettings = useApp((state) => state.updateSettings)
  const showPreferences = useApp((state) => state.showPreferences)
  const [sessions, setSessions] = useState<AgentSessionSummary[]>([])
  const [models, setModels] = useState<AgentModelInfo[]>([])
  const [defaultModel, setDefaultModel] = useState<AgentModelInfo | null>(null)
  const [draftModel, setDraftModel] = useState<AgentModelInfo | null>(null)
  const [defaultReasoningEffort, setDefaultReasoningEffort] = useState<AiReasoningEffort>(() => effectiveAiReasoningEffort(aiSettings))
  const [draftReasoningEffort, setDraftReasoningEffort] = useState<AiReasoningEffort | null>(null)
  const [listLoaded, setListLoaded] = useState(false)
  const [session, setSession] = useState<AgentSessionInfo | null>(null)
  const [transcript, setTranscript] = useState<AgentTranscript | null>(null)
  const [loadingSession, setLoadingSession] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [attached, setAttached] = useState<Pending[]>([])
  const [imagePreview, setImagePreview] = useState<ChatImagePreview | null>(null)
  const [dropping, setDropping] = useState(false)
  const [pinned, setPinned] = useState(true)
  const scroller = useRef<HTMLDivElement>(null)
  const queuedListRef = useRef<HTMLDivElement>(null)
  const pinnedRef = useRef(true)
  const lastScrollTop = useRef(0)
  const input = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const activeSessionIdRef = useRef<string | null>(activeChatSessionId)
  const justCreatedIdRef = useRef<string | null>(null)
  const prevAiKeyRef = useRef(aiSettingsKey)
  const prevRepoPathRef = useRef(repoPath)
  const prevChatModelPrefRef = useRef(JSON.stringify(aiSettings.chatModel))
  const prevChatReasoningPrefRef = useRef(JSON.stringify([aiSettings.reasoningEffort ?? null, aiSettings.chatReasoningEffort ?? null]))
  const prefilledLaunchNonceRef = useRef<number | null>(null)
  const handledLaunchNonceRef = useRef<number | null>(null)
  const launchTokenRef = useRef(0)
  // What is still attached when the view goes is let go of with it.
  const attachedNow = useRef(attached)
  attachedNow.current = attached
  useEffect(() => () => release(attachedNow.current), [])

  const updatePinned = (next: boolean) => {
    if (pinnedRef.current === next) return
    pinnedRef.current = next
    setPinned(next)
  }

  const scrollToBottom = () => {
    updatePinned(true)
    const el = scroller.current
    if (!el) return
    el.scrollTop = el.scrollHeight
    lastScrollTop.current = el.scrollTop
  }

  const adopt = (info: AgentSessionInfo, clearEmptySent = true) => {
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
    const chatReasoningPrefKey = JSON.stringify([aiSettings.reasoningEffort ?? null, aiSettings.chatReasoningEffort ?? null])
    const chatReasoningPrefChanged = prevChatReasoningPrefRef.current !== chatReasoningPrefKey
    prevRepoPathRef.current = repoPath
    prevChatModelPrefRef.current = chatModelPrefKey
    prevChatReasoningPrefRef.current = chatReasoningPrefKey
    api.chat.list(repoPath).then(
      (list) => {
        if (!current) return
        setSessions(list.sessions)
        setModels(list.models)
        setDefaultModel(list.defaultModel)
        setDefaultReasoningEffort(list.defaultReasoningEffort ?? effectiveAiReasoningEffort(aiSettings))
        setDraftModel((prev) => {
          if (repoChanged || chatModelPrefChanged) return null
          if (prev && list.models.some((m) => m.provider === prev.provider && m.id === prev.id)) return prev
          return null
        })
        if (repoChanged || chatReasoningPrefChanged) setDraftReasoningEffort(null)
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
  }, [repoPath, aiSettingsKey])

  useEffect(() => {
    setDraftModel(null)
    setDraftReasoningEffort(null)
    setImagePreview((prev) => (prev?.kind === 'message' ? null : prev))
  }, [repoPath, activeChatSessionId])

  useEffect(() => {
    const aiChanged = prevAiKeyRef.current !== aiSettingsKey
    prevAiKeyRef.current = aiSettingsKey
    if (!activeChatSessionId) {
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
  }, [repoPath, activeChatSessionId, aiSettingsKey])

  useAppEvent('chat:defaultModel', ({ model }) => {
    setDefaultModel(model)
  })

  useAppEvent('chat:defaultReasoningEffort', ({ reasoningEffort }) => {
    setDefaultReasoningEffort(reasoningEffort)
  })

  useAppEvent('chat:event', ({ cwd, sessionId, event }) => {
    if (!samePath(cwd, repoPath) || sessionId !== activeSessionIdRef.current) return
    setTranscript((before) => (before ? applyAgentChatEvent(before, event) : before))
    if (event.type === 'settled' && !event.aborted) {
      void api.chat.setUnread(repoPath, sessionId, false).catch(() => undefined)
    }
  })

  useAppEvent('chat:sessions', ({ cwd, sessions: next }) => {
    if (!samePath(cwd, repoPath)) return
    setSessions(next)
    const activeId = activeSessionIdRef.current
    if (!activeId) return
    const match = next.find((item) => item.id === activeId)
    if (!match) return
    setSession((prev) =>
      prev && prev.id === match.id
        ? {
            ...prev,
            title: match.title,
            titleManual: match.titleManual,
            updatedAt: match.updatedAt,
            archived: match.archived,
            unread: match.unread,
            model: match.model ?? prev.model,
            reasoningEffort: match.reasoningEffort ?? prev.reasoningEffort,
            detached: match.detached,
          }
        : prev,
    )
  })

  const currentWorktree = worktrees.find((worktree) => !worktree.isBare && samePath(worktree.path, repoPath))
  const isLinkedWorktree = currentWorktree ? !currentWorktree.isMain : Boolean(info?.isLinkedWorktree)
  const checkoutContext = describeChatCheckout({
    path: repoPath,
    isLinkedWorktree,
    head: status?.head ?? null,
    worktreeBranch: currentWorktree?.branch,
    worktreeSha: currentWorktree?.sha,
  })
  const defaultBranchResolution = resolveDefaultBranchCheckout(
    { branches, refs, remotes, gitflow, defaultBranchOverride },
    worktrees,
    repoPath,
  )

  const activeSummary = activeChatSessionId ? sessions.find((item) => item.id === activeChatSessionId) : undefined
  const activeDetached = session && session.id === activeChatSessionId ? session.detached : activeSummary?.detached
  const isDetached = Boolean(activeDetached)

  const activeModel = session ? session.model : (draftModel ?? defaultModel)
  const availableModels = session ? session.models : models
  const supportedReasoningEfforts = modelReasoningLevels(activeModel)
  const activeReasoningEffort = clampReasoningEffort(
    session ? (session.reasoningEffort ?? defaultReasoningEffort) : (draftReasoningEffort ?? defaultReasoningEffort),
    supportedReasoningEfforts,
  )
  const inputEnabled = listLoaded && !!activeModel && !isDetached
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
      setAttached((before) => {
        release(before)
        return []
      })
      setImagePreview((prev) => (prev?.kind === 'pending' ? null : prev))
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
    void sendLaunchChatRequest({
      store,
      chatApi: api.chat,
      repoPath,
      text,
      context: chatLaunchRequest.context,
      model: { provider: launchModel.provider, id: launchModel.id },
      promptFeature: chatLaunchRequest.promptFeature,
      reasoningEffort: draftReasoningEffort,
      isStale: () => launchTokenRef.current !== token,
      onBeforeSend: () => {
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
        setDraftReasoningEffort(null)
        justCreatedIdRef.current = created.id
        activeSessionIdRef.current = created.id
        adopt(created, false)
        promoteDraftChatContext(created.id)
      },
      onRestore: (restoredText) => setDraft(restoredText),
      onError: (cause) => toast('error', 'The agent could not start', errorMessage(cause)),
    })
  }, [chatLaunchRequest, listLoaded, repoPath, draftModel, defaultModel, draftReasoningEffort])

  // Keep the newest part in view as it is written, unless the user scrolled up to read earlier messages.
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    if (pinnedRef.current) {
      el.scrollTop = el.scrollHeight
      lastScrollTop.current = el.scrollTop
      return
    }
    if (el.scrollHeight - el.scrollTop - el.clientHeight <= 4) {
      updatePinned(true)
      lastScrollTop.current = el.scrollTop
    }
  }, [transcript, unsentGitContext.length, chatMinimalView])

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
    if (pinnedRef.current && scroller.current) {
      scroller.current.scrollTop = scroller.current.scrollHeight
      lastScrollTop.current = scroller.current.scrollTop
    }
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

  const handleScroll = () => {
    const el = scroller.current
    if (!el) return
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    const delta = el.scrollTop - lastScrollTop.current
    lastScrollTop.current = el.scrollTop
    if (delta < 0 && distanceFromBottom > 4) updatePinned(false)
    else if (delta > 0 && distanceFromBottom <= 24) updatePinned(true)
    else if (distanceFromBottom <= 4) updatePinned(true)
  }

  const handleWheel = (deltaY: number) => {
    const el = scroller.current
    if (!el || el.scrollHeight <= el.clientHeight) return
    if (deltaY < 0) updatePinned(false)
  }

  const activity = activeStatus(transcript)
  const openMessageImagePreview = (items: ImagePreviewItem[], index: number) => setImagePreview({ kind: 'message', items, index })
  const pendingPreviewItems: ImagePreviewItem[] = attached
    .filter((item): item is Pending & { preview: string } => Boolean(item.preview))
    .map((item) => ({
      key: item.key,
      name: item.name,
      src: item.preview,
      detail: 'path' in item.attachment ? item.attachment.path : 'Pasted image',
    }))
  const activePendingPreviewIndex =
    imagePreview?.kind === 'pending' ? pendingPreviewItems.findIndex((item) => Number(item.key) === imagePreview.key) : -1

  const attach = (items: Pending[]) => items.length && setAttached((before) => [...before, ...items])
  const detach = (key: number) => {
    const current = attachedNow.current
    const removed = current.filter((item) => item.key === key)
    const next = current.filter((item) => item.key !== key)
    if (imagePreview?.kind === 'pending' && imagePreview.key === key) {
      const currentPreviewable = current.filter((item) => Boolean(item.preview))
      const removedIndex = currentPreviewable.findIndex((item) => item.key === key)
      const nextPreviewable = next.filter((item) => Boolean(item.preview))
      const replacement = nextPreviewable[removedIndex] ?? nextPreviewable[removedIndex - 1] ?? null
      setImagePreview(replacement ? { kind: 'pending', key: replacement.key } : null)
    }
    release(removed)
    attachedNow.current = next
    setAttached(next)
  }
  const attachFiles = (files: File[]) => void pendingFiles(files).then(attach, (cause) => toast('error', 'The files could not be attached', errorMessage(cause)))
  /** A paste of files attaches them; a paste of text is left to the box. */
  const paste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...event.clipboardData.files]
    if (!files.length) return
    event.preventDefault()
    const text = event.clipboardData.getData('text/plain')
    void (async () => {
      // Files copied in the Finder or Explorer come as their icons: the files themselves are what was meant.
      const copied = await api.terminal.clipboardFiles(false).catch(() => [])
      if (copied.length) {
        const items = await Promise.all(
          copied.map(async (path) => {
            const image = IMAGE_FILE.test(path)
            const preview = image ? ((await api.app.readImage(path).catch(() => null)) ?? undefined) : undefined
            return { key: nextKey++, name: baseName(path), attachment: { path }, image, preview }
          }),
        )
        return attach(items)
      }
      // An image that comes with text, as a cell copied from a spreadsheet does, is only another form of the text.
      if (text) {
        input.current?.focus()
        document.execCommand('insertText', false, text)
        return
      }
      attachFiles(files)
    })()
  }
  const hasModels = availableModels.length > 0
  const imagesUnsupported = !!activeModel && !activeModel.images && attached.some((item) => item.image)
  const hasPendingAttachments = attached.length > 0 || unsentGitContext.length > 0
  const canSend = listLoaded && !!activeModel && (!!draft.trim() || hasPendingAttachments) && !imagesUnsupported
  const send = async () => {
    if (!canSend) return
    const text = draft.trim()
    const sendingFiles = attached
    await sendManualChatMessage({
      store,
      chatApi: api.chat,
      repoPath,
      text,
      fileAttachments: sendingFiles.map((item) => item.attachment),
      targetSessionId: activeSessionIdRef.current,
      model: activeModel ? { provider: activeModel.provider, id: activeModel.id } : null,
      reasoningEffort: draftReasoningEffort,
      onBeforeSend: () => {
        setDraft('')
        setAttached([])
        setImagePreview((prev) => (prev?.kind === 'pending' ? null : prev))
        scrollToBottom()
      },
      onSessionCreated: (created) => {
        setDraftModel(null)
        setDraftReasoningEffort(null)
        justCreatedIdRef.current = created.id
        activeSessionIdRef.current = created.id
        adopt(created, false)
        promoteDraftChatContext(created.id)
      },
      onSuccess: () => release(sendingFiles),
      onRestore: (restoredText) => {
        setDraft(restoredText)
        setAttached(sendingFiles)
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
  const openFile = (path: string) => store.getState().openView({ kind: 'file', path })

  const openTranscriptContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    const selected = window.getSelection()?.toString() ?? ''
    const messageEl = event.target instanceof Element ? event.target.closest('.og-chat__assistant, .og-chat__user') : null
    const messageText = messageEl instanceof HTMLElement ? messageEl.innerText.trim() : ''
    if (!selected && !messageText) return
    const items: MenuItem[] = [{ label: 'Copy', disabled: !selected, onSelect: () => void navigator.clipboard.writeText(selected) }]
    if (messageText) items.push({ label: 'Copy message', onSelect: () => void navigator.clipboard.writeText(messageText) })
    openContextMenu(event, items)
  }

  const providers = new Map<string, { label: string; models: AgentModelInfo[] }>()
  for (const model of availableModels) {
    const group = providers.get(model.provider) ?? { label: model.providerName || model.provider, models: [] }
    group.models.push(model)
    providers.set(model.provider, group)
  }

  const startNewSession = () => {
    launchTokenRef.current++
    setError(null)
    setDraftModel(null)
    setDraftReasoningEffort(null)
    setImagePreview(null)
    activeSessionIdRef.current = null
    setActiveChatSession(null)
    clearChatContext()
    setDraft('')
    setAttached((before) => {
      release(before)
      return []
    })
    requestAnimationFrame(() => input.current?.focus())
  }

  const selectSession = (sessionId: string) => {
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
    const target = await openWorkspaceStore(forked.cwd)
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
        }
      : activeSummary
        ? {
            id: activeSummary.id,
            title: activeSummary.title,
            busy: activeSummary.busy,
            waitingApproval: activeSummary.waitingApproval,
            model: activeSummary.model,
            detached: activeSummary.detached,
          }
        : null
  const showHomeSessionsList = !activeChatSessionId && !chatSessionsSidebar && sessions.length > 0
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
            )}
            data-testid="chat-checkout-chip"
            data-checkout-kind={checkoutContext.kind}
            data-checkout-path={checkoutContext.path}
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
            <span className="og-chat__checkout-kind">{checkoutContext.kindLabel}</span>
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
          {activeSwitcherInfo && (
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
          )}
          <div className="og-chat__controls">
            {listLoaded && (
              <select
                className="og-chat__model"
                aria-label="Model"
                data-testid="chat-model"
                value={activeModel ? modelRefKey(activeModel) : ''}
                disabled={busy || isDetached || !hasModels}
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
                data-tip="Reasoning effort for this chat session"
                value={activeReasoningEffort}
                disabled={busy || isDetached || supportedReasoningEfforts.length <= 1}
                onChange={(event) => {
                  const next = validReasoningEffort(event.target.value)
                  if (!next) return
                  if (session && session.id === activeChatSessionId) {
                    void run(() => api.chat.setReasoningEffort(repoPath, next, session.id), 'The reasoning effort could not be changed')()
                  } else {
                    setDraftReasoningEffort(next)
                  }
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
                  onScroll={handleScroll}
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
                    <EmptyState title="Ask the agent about this checkout">
                      {chatAccess === 'readonly'
                        ? `It works in ${repoPath}. Read-only mode is on: it can inspect files and git history, with no edits or shell commands.`
                        : chatAccess === 'full'
                          ? `It works in ${repoPath}. Full access is on: commands and edits run without asking.`
                          : `It works in ${repoPath}. Reading runs at once; commands and edits wait for you to allow them.`}
                    </EmptyState>
                  )}
                  {transcript &&
                    visibleTranscriptItems(transcript.items, chatMinimalView).map(({ item, index, showThinking }) => (
                      <Item key={index} item={item} showThinking={showThinking} repoPath={repoPath} openFile={openFile} onPreviewImage={openMessageImagePreview} />
                    ))}
                  {activity && (
                    <div className="og-chat__activity" role="status" data-testid="chat-activity">
                      <LoaderCircle className="og-btn__icon og-chat__spin og-chat__active-icon" aria-hidden />
                      <span className="og-chat__activity-label">{activity.label}</span>
                      <ElapsedTimer since={activity.since} testId="chat-activity-timer" />
                    </div>
                  )}
                </div>
                {!pinned && (
                  <button
                    type="button"
                    className="og-chat__jump"
                    aria-label="Scroll to latest"
                    title="Scroll to latest"
                    data-testid="chat-scroll-bottom"
                    onClick={scrollToBottom}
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
                  onDragOver={(event) => {
                    if (!listLoaded || !activeModel || !event.dataTransfer.types.includes('Files')) return
                    event.preventDefault()
                    event.dataTransfer.dropEffect = 'copy'
                    setDropping(true)
                  }}
                  onDragLeave={(event) => {
                    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropping(false)
                  }}
                  onDrop={(event) => {
                    setDropping(false)
                    if (!listLoaded || !activeModel || !event.dataTransfer.files.length) return
                    event.preventDefault()
                    attachFiles([...event.dataTransfer.files])
                  }}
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
                  <textarea
                    ref={input}
                    className="og-chat__input"
                    value={draft}
                    rows={2}
                    placeholder={
                      !activeModel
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
                    onPaste={paste}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                        event.preventDefault()
                        void send()
                      }
                    }}
                  />
                  <div className="og-chat__composer-actions">
                    <input
                      ref={picker}
                      type="file"
                      multiple
                      hidden
                      data-testid="chat-file-input"
                      onChange={(event) => {
                        attachFiles([...(event.target.files ?? [])])
                        event.target.value = ''
                      }}
                    />
                    <div className="og-chat__composer-left">
                      <IconButton icon={Paperclip} label="Attach files" size="sm" disabled={!listLoaded || !activeModel} onClick={() => picker.current?.click()} data-testid="chat-attach" />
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
