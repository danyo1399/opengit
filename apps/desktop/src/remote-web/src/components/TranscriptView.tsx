/**
 * Shared transcript item renderers for the Remote Web Bots client:
 * avatars (CSP-safe data-avatar-tone), message bubbles, quote replies,
 * attachment chips/images, thinking traces, collapsible tools, inline
 * approval controls, copy buttons, and elapsed activity timers.
 */
import { memo, useCallback, useEffect, useRef, useState } from 'react'
import {
  Bell,
  CalendarClock,
  Check,
  CheckCheck,
  ChevronRight,
  CircleAlert,
  CircleHelp,
  Clock,
  Copy,
  FileText,
  Info,
  LoaderCircle,
  Maximize2,
  Pin,
  PinOff,
  Reply,
  Terminal,
  Wrench,
  X,
} from 'lucide-react'
import {
  formatElapsed,
  formatToolDiagnosticCopyText,
  formatToolInputCopyText,
  formatToolOutputCopyText,
  formatToolSafetyCapNotice,
  LEGACY_TOOL_ARGS_UNAVAILABLE_NOTE,
  resolveToolCallDetails,
  TOOL_DETAIL_LOADING_LABEL,
  toolCallDisplayText,
  toolCallSectionLabel,
  toolItemNeedsDetailFetch,
  toolSummaryPreview,
  type AgentApproval,
  type AgentApprovalState,
  type AgentAttachmentInfo,
  type AgentTranscript,
  type AgentTranscriptItem,
  type MessageQuote,
} from '@shared/agentChat'
import { projectLegacyAntigravityToolItem } from '@shared/antigravityTools'
import { ToolDetailDialog, type ToolCopyPhase } from '@renderer/components/chat/ToolDetailDialog'
import {
  fallbackBotAvatarColor,
  formatAttachmentSummaryPreview,
  formatBotMessageTime,
  formatPinAttributionLabel,
  isQuoteJumpableInBot,
  makeQuoteExcerpt,
  normalizeBotAvatarFields,
  resolveQuoteAuthorLabel,
  type BotAvatarColorId,
  type BotAvatarKind,
  type BotMessagePin,
  type BotToolOutputDetail,
} from '@shared/bots'
import {
  remoteWebAttachmentContentUrl,
  remoteWebAttachmentThumbnailUrl,
  remoteWebBotAvatarUrl,
} from '@shared/remoteWeb'
import { formatLocalDateTime, formatLocalDateTimeWithZone } from '@shared/routines'
import { buildMessageCollapseResetKey } from '@shared/messageCollapse'
import { CollapsibleMessageBody } from '@renderer/components/chat/CollapsibleMessageBody'
import { cx } from '@renderer/util/cx'
import { MarkdownContent } from './MarkdownContent'

export interface RemoteImagePreviewItem {
  key: string
  name: string
  src: string
  downloadUrl?: string
  detail?: string
}

export interface RemoteBotAvatarSubject {
  id: string
  name: string
  avatarKind?: BotAvatarKind
  avatarColor?: BotAvatarColorId
  avatarEmoji?: string
  avatarImageVersion?: string | null
  avatarPreviewUrl?: string | null
  busy?: boolean
  waitingApproval?: boolean
}

export function BotAvatar({
  bot,
  size = 'md',
  testId = 'bot-avatar',
}: {
  bot: RemoteBotAvatarSubject
  size?: 'sm' | 'md' | 'lg'
  testId?: string
}) {
  const normalized = normalizeBotAvatarFields(
    {
      avatarKind: bot.avatarKind,
      avatarColor: bot.avatarColor,
      avatarEmoji: bot.avatarEmoji,
      avatarImageVersion: bot.avatarImageVersion,
    },
    bot.id,
  )

  const imageSrc =
    bot.avatarPreviewUrl ??
    (normalized.avatarKind === 'image' && normalized.avatarImageVersion
      ? remoteWebBotAvatarUrl(bot.id, normalized.avatarImageVersion)
      : null)

  const [failedSrc, setFailedSrc] = useState<string | null>(null)
  const showImage = Boolean(imageSrc && failedSrc !== imageSrc)

  return (
    <span
      className={cx('rw-avatar', `rw-avatar--${size}`, showImage && 'rw-avatar--image')}
      data-testid={testId}
      data-avatar-kind={showImage ? 'image' : 'emoji'}
      data-avatar-color={normalized.avatarColor}
      aria-hidden
    >
      {showImage ? (
        <img
          className="rw-avatar__img"
          src={imageSrc!}
          alt=""
          onError={() => setFailedSrc(imageSrc)}
        />
      ) : (
        <span className="rw-avatar__emoji">{normalized.avatarEmoji}</span>
      )}
      {bot.busy && (
        <span className="rw-avatar__status rw-avatar__status--busy" data-testid="bot-working-indicator">
          <LoaderCircle className="rw-spin" />
        </span>
      )}
      {!bot.busy && bot.waitingApproval && (
        <span className="rw-avatar__status rw-avatar__status--waiting" data-testid="bot-waiting-indicator" />
      )}
    </span>
  )
}

export function parseNumericMessageId(id: string | undefined): number | null {
  if (!id) return null
  const num = Number(id)
  return Number.isInteger(num) && num > 0 ? num : null
}

/** Split an excerpt into plain and matched segments for search highlighting. */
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
    if (hit.index > lastIndex) parts.push({ text: excerpt.slice(lastIndex, hit.index), match: false })
    if (hit[0]) parts.push({ text: hit[0], match: true })
    lastIndex = regex.lastIndex
  }
  if (lastIndex < excerpt.length) parts.push({ text: excerpt.slice(lastIndex), match: false })
  return parts.length > 0 ? parts : [{ text: excerpt, match: false }]
}

export function ElapsedTimer({ since, baseMs = 0 }: { since?: number; baseMs?: number }) {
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
    <span className="rw-timer" aria-live="off">
      {formatElapsed(elapsed)}
    </span>
  )
}

export function activeTranscriptStatus(
  transcript: AgentTranscript | null,
  options?: { hideThinkingAndTools?: boolean },
): { label: string; since?: number } | null {
  if (!transcript?.busy) return null
  const items = transcript.items
  const waitingApproval = items.some(
    (item) =>
      (item.kind === 'approval' && item.answer === 'pending') ||
      (item.kind === 'tool' && item.approval?.answer === 'pending'),
  )
  if (waitingApproval) return null
  if (options?.hideThinkingAndTools) {
    return { label: 'Working…', since: transcript.activityStartedAt }
  }
  if (items.some((item) => item.kind === 'tool' && item.status === 'running')) return null
  const last = items.at(-1)
  if (last?.kind === 'assistant' && last.streaming) {
    if (last.thinkingActive) return null
    if (last.preparingTool) return { label: 'Preparing tool call…', since: transcript.activityStartedAt }
    if (last.text) return { label: 'Working…', since: transcript.activityStartedAt }
  }
  return { label: 'Thinking…', since: transcript.activityStartedAt }
}

function CopyButton({ text, testId = 'bot-copy-btn' }: { text: string; testId?: string }) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<number | null>(null)
  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current)
    },
    [],
  )
  return (
    <button
      type="button"
      className={cx('rw-action-btn', copied && 'rw-action-btn--active')}
      aria-label={copied ? 'Copied' : 'Copy message'}
      data-testid={testId}
      onClick={(event) => {
        event.stopPropagation()
        void navigator.clipboard.writeText(text).then(
          () => {
            setCopied(true)
            if (timer.current !== null) window.clearTimeout(timer.current)
            timer.current = window.setTimeout(() => setCopied(false), 1500)
          },
          () => undefined,
        )
      }}
    >
      {copied ? <Check className="rw-icon" aria-hidden /> : <Copy className="rw-icon" aria-hidden />}
    </button>
  )
}

export function MessageAttachments({
  botId,
  items,
  liveAttachmentIds,
  deletedAttachmentIds,
  onPreviewImage,
  onInspectAttachment,
}: {
  botId: string
  items: AgentAttachmentInfo[]
  liveAttachmentIds?: ReadonlySet<string>
  deletedAttachmentIds?: ReadonlySet<string>
  onPreviewImage?: (items: RemoteImagePreviewItem[], index: number) => void
  onInspectAttachment?: (attachmentId: string) => void
}) {
  const isDeleted = (item: AgentAttachmentInfo) =>
    Boolean(
      item.attachmentId &&
        ((liveAttachmentIds !== undefined && !liveAttachmentIds.has(item.attachmentId)) ||
          deletedAttachmentIds?.has(item.attachmentId)),
    )

  const previewItems: RemoteImagePreviewItem[] = []
  const previewIndexByItemIndex = new Map<number, number>()
  items.forEach((item, index) => {
    const fullSrc =
      (item.attachmentId && item.attachmentKind === 'image'
        ? remoteWebAttachmentContentUrl(botId, item.attachmentId)
        : undefined) ?? item.image
    if (!item.kind && fullSrc && !isDeleted(item)) {
      previewIndexByItemIndex.set(index, previewItems.length)
      previewItems.push({
        key: `${index}:${item.attachmentId ?? item.name}`,
        name: item.name,
        src: fullSrc,
        downloadUrl: item.attachmentId ? remoteWebAttachmentContentUrl(botId, item.attachmentId, true) : undefined,
        detail: item.detail,
      })
    }
  })

  return (
    <div className="rw-attachments">
      {items.map((item, index) => {
        if (isDeleted(item)) {
          return (
            <span
              key={index}
              className="rw-chip rw-chip--deleted"
              data-testid="chat-attachment-deleted"
              data-attachment-id={item.attachmentId}
            >
              <FileText className="rw-icon" aria-hidden />
              <span className="rw-chip__name">{item.name}</span>
              <span className="rw-chip__tag">deleted</span>
            </span>
          )
        }
        const previewIdx = previewIndexByItemIndex.get(index)
        if (previewIdx !== undefined) {
          const preview = previewItems[previewIdx]
          const thumbSrc =
            item.thumbnailUrl ??
            (item.attachmentId ? remoteWebAttachmentThumbnailUrl(botId, item.attachmentId) : preview.src)
          return (
            <button
              key={index}
              type="button"
              className="rw-att-img-btn"
              aria-label={`Preview ${item.name}`}
              data-testid="chat-message-image-preview"
              data-attachment-id={item.attachmentId ?? ''}
              onClick={() => onPreviewImage?.(previewItems, previewIdx)}
            >
              <img
                className="rw-att-img"
                src={thumbSrc}
                alt={item.name}
                loading="lazy"
                decoding="async"
              />
              <span className="rw-att-img-badge" aria-hidden>
                <Maximize2 className="rw-icon" />
              </span>
            </button>
          )
        }
        if (item.attachmentId && onInspectAttachment) {
          return (
            <button
              key={index}
              type="button"
              className="rw-chip rw-chip--button"
              data-testid="chat-attachment-chip"
              data-attachment-id={item.attachmentId}
              onClick={() => onInspectAttachment(item.attachmentId!)}
            >
              <FileText className="rw-icon" aria-hidden />
              <span className="rw-chip__name">{item.name}</span>
            </button>
          )
        }
        return (
          <span key={index} className="rw-chip">
            <FileText className="rw-icon" aria-hidden />
            <span className="rw-chip__name">{item.name}</span>
          </span>
        )
      })}
    </div>
  )
}

const ANSWERED_LABEL: Record<AgentApprovalState, string> = { pending: '', allowed: 'allowed', denied: 'denied' }

function ApprovalActions({
  requestId,
  tool,
  allowAlways = true,
  actorLabel,
  onAnswer,
}: {
  requestId: string
  tool: string
  allowAlways?: boolean
  actorLabel: string
  onAnswer: (requestId: string, answer: AgentApproval) => Promise<void>
}) {
  return (
    <div className="rw-approval-actions" data-testid="bot-approval">
      <span className="rw-approval-ask">Allow {actorLabel} to run this?</span>
      <div className="rw-approval-btns">
        <button
          type="button"
          className="rw-btn rw-btn--primary rw-btn--sm"
          data-testid="bot-allow"
          onClick={() => void onAnswer(requestId, 'once')}
        >
          <Check className="rw-icon" aria-hidden />
          Allow
        </button>
        {allowAlways && (
          <button
            type="button"
            className="rw-btn rw-btn--sm"
            data-testid="bot-allow-always"
            onClick={() => void onAnswer(requestId, 'always')}
          >
            Always allow {tool}
          </button>
        )}
        <button
          type="button"
          className="rw-btn rw-btn--ghost rw-btn--sm"
          data-testid="bot-deny"
          onClick={() => void onAnswer(requestId, 'deny')}
        >
          <X className="rw-icon" aria-hidden />
          Deny
        </button>
      </div>
    </div>
  )
}

function ThinkingBlock({ item }: { item: Extract<AgentTranscriptItem, { kind: 'assistant' }> }) {
  return (
    <details className={cx('rw-thinking', item.thinkingActive && 'rw-thinking--active')} data-testid="bot-thinking">
      <summary className="rw-thinking__head">
        <ChevronRight className="rw-chevron" aria-hidden />
        {item.thinkingActive && <LoaderCircle className="rw-icon rw-spin" aria-hidden />}
        <span>{item.thinkingActive ? 'Thinking…' : 'Thinking'}</span>
        {item.thinkingActive ? (
          <ElapsedTimer since={item.thinkingStartedAt} baseMs={item.thinkingDurationMs} />
        ) : (
          item.thinkingDurationMs !== undefined && (
            <span className="rw-timer">{formatElapsed(item.thinkingDurationMs)}</span>
          )
        )}
      </summary>
      {item.thinking && <div className="rw-thinking__body selectable">{item.thinking}</div>}
    </details>
  )
}

function ToolRow({
  item: rawItem,
  botName,
  onAnswer,
  cachedToolOutput,
  onLoadToolOutput,
  onToast,
}: {
  item: Extract<AgentTranscriptItem, { kind: 'tool' }>
  botName: string
  onAnswer: (requestId: string, answer: AgentApproval) => Promise<void>
  cachedToolOutput?: BotToolOutputDetail
  onLoadToolOutput?: (messageId: number) => Promise<BotToolOutputDetail | null>
  onToast?: (tone: 'info' | 'error', title: string, detail?: string) => void
}) {
  const item = projectLegacyAntigravityToolItem(rawItem)
  const [open, setOpen] = useState(false)
  const [fullViewOpen, setFullViewOpen] = useState(false)
  const [loadingFull, setLoadingFull] = useState(false)
  const [loadFullError, setLoadFullError] = useState<string | null>(null)
  const [retrySeq, setRetrySeq] = useState(0)
  const [copyStates, setCopyStates] = useState<{
    all: ToolCopyPhase
    input: ToolCopyPhase
    output: ToolCopyPhase
  }>({ all: 'idle', input: 'idle', output: 'idle' })
  const copyTimersRef = useRef<Partial<Record<'all' | 'input' | 'output', number>>>({})
  const mountedRef = useRef(true)
  const waiting = item.approval?.answer === 'pending'
  const running = item.status === 'running' && !waiting
  const Icon = waiting ? CircleHelp : running ? LoaderCircle : item.status === 'error' ? CircleAlert : Wrench
  const parsedToolMessageId = parseNumericMessageId(item.messageId)
  const needsFetch = toolItemNeedsDetailFetch(item, cachedToolOutput)
  const shouldFetchFull = Boolean(
    (open || fullViewOpen) && needsFetch && parsedToolMessageId !== null && onLoadToolOutput,
  )

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      for (const id of Object.values(copyTimersRef.current)) {
        if (id !== undefined) window.clearTimeout(id)
      }
      copyTimersRef.current = {}
    }
  }, [])

  useEffect(() => {
    if (!shouldFetchFull || parsedToolMessageId === null || !onLoadToolOutput) return
    let active = true
    setLoadingFull(true)
    setLoadFullError(null)
    void onLoadToolOutput(parsedToolMessageId)
      .then((result) => {
        if (!active) return
        setLoadingFull(false)
        if (!result) setLoadFullError('Full tool details are no longer available.')
      })
      .catch((cause) => {
        if (!active) return
        setLoadingFull(false)
        setLoadFullError(cause instanceof Error ? cause.message : String(cause))
      })
    return () => {
      active = false
    }
  }, [shouldFetchFull, parsedToolMessageId, onLoadToolOutput, retrySeq])

  const resolved = resolveToolCallDetails(item, cachedToolOutput, {
    treatMissingAsLegacy: parsedToolMessageId !== null,
  })
  const fullCall = resolved.inputText
  const resolvedOutput = resolved.outputText
  const headerSummary = toolSummaryPreview(item.summary)
  const inputLabel = toolCallSectionLabel(item.name)
  const isLongOrDetailed = Boolean(
    item.inputTruncated ||
      item.outputTruncated ||
      resolved.hasRawArgs ||
      resolved.inputStorageTruncated ||
      resolved.outputStorageTruncated ||
      fullCall.length > 140 ||
      fullCall.includes('\n') ||
      resolvedOutput.length > 140 ||
      resolvedOutput.includes('\n'),
  )
  const showCall = Boolean(
    (fullCall || resolved.isLegacyMissingRawArgs || item.inputTruncated || item.hasRawArgs) &&
      (open || waiting),
  )
  const showOutput = open && Boolean(resolvedOutput || item.outputTruncated)
  const showTopFetchStatus = open && (loadingFull || Boolean(loadFullError)) && !cachedToolOutput

  const handleCopy = useCallback(
    async (scope: 'all' | 'input' | 'output') => {
      if (copyStates[scope] === 'loading') return
      let detailToUse = cachedToolOutput
      if (toolItemNeedsDetailFetch(item, detailToUse) && parsedToolMessageId !== null && onLoadToolOutput) {
        setCopyStates((prev) => ({ ...prev, [scope]: 'loading' }))
        try {
          const fetched = await onLoadToolOutput(parsedToolMessageId)
          if (!mountedRef.current) return
          if (!fetched) {
            setCopyStates((prev) => ({ ...prev, [scope]: 'idle' }))
            onToast?.('error', 'Could not load full tool details', 'Full tool details are no longer available.')
            return
          }
          detailToUse = fetched
        } catch (cause) {
          if (!mountedRef.current) return
          setCopyStates((prev) => ({ ...prev, [scope]: 'idle' }))
          onToast?.(
            'error',
            'Could not load full tool details',
            cause instanceof Error ? cause.message : String(cause),
          )
          return
        }
      }

      const freshResolved = resolveToolCallDetails(item, detailToUse, {
        treatMissingAsLegacy: parsedToolMessageId !== null,
      })
      const text =
        scope === 'all'
          ? formatToolDiagnosticCopyText(item, freshResolved)
          : scope === 'input'
            ? formatToolInputCopyText(freshResolved)
            : formatToolOutputCopyText(freshResolved)

      try {
        await navigator.clipboard.writeText(text)
        if (!mountedRef.current) return
        setCopyStates((prev) => ({ ...prev, [scope]: 'copied' }))
        const prevTimer = copyTimersRef.current[scope]
        if (prevTimer !== undefined) window.clearTimeout(prevTimer)
        copyTimersRef.current[scope] = window.setTimeout(() => {
          if (!mountedRef.current) return
          setCopyStates((prev) => ({ ...prev, [scope]: 'idle' }))
        }, 1500)
      } catch (cause) {
        if (!mountedRef.current) return
        setCopyStates((prev) => ({ ...prev, [scope]: 'idle' }))
        onToast?.(
          'error',
          'The tool call could not be copied',
          cause instanceof Error ? cause.message : String(cause),
        )
      }
    },
    [cachedToolOutput, copyStates, item, onLoadToolOutput, onToast, parsedToolMessageId],
  )

  const renderCopyIcon = (phase: ToolCopyPhase) => {
    if (phase === 'loading') return <LoaderCircle className="rw-icon-xs rw-spin" aria-hidden />
    if (phase === 'copied') return <Check className="rw-icon-xs" aria-hidden />
    return <Copy className="rw-icon-xs" aria-hidden />
  }

  return (
    <div
      className={cx('rw-tool', `rw-tool--${item.status}`, waiting && 'rw-tool--waiting')}
      data-testid="bot-tool"
    >
      <div className="rw-tool__header">
        <button type="button" className="rw-tool__head" aria-expanded={open} onClick={() => setOpen(!open)}>
          <ChevronRight className={cx('rw-chevron', open && 'rw-chevron--open')} aria-hidden />
          <Icon className={cx('rw-icon', running && 'rw-spin')} aria-hidden />
          <span className="rw-tool__name">{item.name}</span>
          <span className="rw-tool__summary">{headerSummary}</span>
          {item.approval && !waiting && (
            <span className={cx('rw-tool__answer', `rw-tool__answer--${item.approval.answer}`)}>
              {ANSWERED_LABEL[item.approval.answer]}
            </span>
          )}
          {running ? (
            <ElapsedTimer since={item.startedAt} />
          ) : (
            !waiting && item.durationMs !== undefined && <span className="rw-timer">{formatElapsed(item.durationMs)}</span>
          )}
        </button>
        <div className="rw-tool__head-actions">
          {isLongOrDetailed && (
            <button
              type="button"
              className="rw-tool__icon-btn"
              aria-label="Full view"
              title="Full view"
              data-testid="bot-tool-head-fullview"
              onClick={(event) => {
                event.stopPropagation()
                setFullViewOpen(true)
              }}
            >
              <Maximize2 className="rw-icon-xs" aria-hidden />
            </button>
          )}
          <button
            type="button"
            className={cx('rw-tool__icon-btn', copyStates.all === 'copied' && 'rw-tool__icon-btn--done')}
            aria-label={
              copyStates.all === 'loading'
                ? TOOL_DETAIL_LOADING_LABEL
                : copyStates.all === 'copied'
                  ? 'Copied'
                  : 'Copy tool call'
            }
            title={
              copyStates.all === 'loading'
                ? TOOL_DETAIL_LOADING_LABEL
                : copyStates.all === 'copied'
                  ? 'Copied'
                  : 'Copy tool call'
            }
            disabled={copyStates.all === 'loading'}
            data-testid="bot-tool-copy"
            onClick={(event) => {
              event.stopPropagation()
              void handleCopy('all')
            }}
          >
            {renderCopyIcon(copyStates.all)}
          </button>
        </div>
      </div>
      {open && (fullCall || resolvedOutput || item.inputTruncated || item.outputTruncated || resolved.hasRawArgs) && (
        <div className="rw-tool__toolbar">
          <button
            type="button"
            className="rw-tool__fullview-btn"
            aria-label="Open full tool call view"
            data-testid="bot-tool-fullview"
            onClick={() => setFullViewOpen(true)}
          >
            <Maximize2 className="rw-icon-xs" aria-hidden />
            <span>Full view</span>
          </button>
        </div>
      )}
      {showTopFetchStatus && (
        <div className="rw-tool__fetch-banner">
          {loadingFull && !cachedToolOutput && (
            <div className="rw-tool__loading" data-testid="bot-tool-output-loading">
              <LoaderCircle className="rw-icon-xs rw-spin" aria-hidden />
              <span>{TOOL_DETAIL_LOADING_LABEL}</span>
            </div>
          )}
          {loadFullError && !cachedToolOutput && (
            <div className="rw-tool__error" data-testid="bot-tool-output-error">
              <span>{loadFullError}</span>
              <button
                type="button"
                className="rw-btn rw-btn--ghost rw-btn--sm"
                data-testid="bot-tool-output-retry"
                onClick={() => setRetrySeq((n) => n + 1)}
              >
                Retry
              </button>
            </div>
          )}
        </div>
      )}
      {showCall && (
        <div className="rw-tool__section">
          <div className="rw-tool__section-head">
            <div className="rw-tool__label">
              <span>{inputLabel}</span>
              {resolved.hasRawArgs && <span className="rw-tool__badge">JSON</span>}
            </div>
            <button
              type="button"
              className={cx('rw-tool__section-copy', copyStates.input === 'copied' && 'rw-tool__section-copy--done')}
              aria-label={
                copyStates.input === 'copied'
                  ? `Copied ${inputLabel.toLowerCase()}`
                  : `Copy ${inputLabel.toLowerCase()}`
              }
              title={copyStates.input === 'copied' ? 'Copied' : `Copy ${inputLabel.toLowerCase()}`}
              disabled={copyStates.input === 'loading'}
              data-testid="bot-tool-copy-input"
              onClick={(event) => {
                event.stopPropagation()
                void handleCopy('input')
              }}
            >
              {renderCopyIcon(copyStates.input)}
            </button>
          </div>
          {!needsFetch && resolved.inputStorageTruncated && (
            <div className="rw-tool__note rw-tool__note--warning" data-testid="bot-tool-input-truncated">
              {formatToolSafetyCapNotice(resolved.inputText.length, resolved.inputTotalChars)}
            </div>
          )}
          {!needsFetch && !resolved.inputStorageTruncated && resolved.isLegacyMissingRawArgs && (
            <div className="rw-tool__note" data-testid="bot-tool-legacy-note">
              {LEGACY_TOOL_ARGS_UNAVAILABLE_NOTE}
            </div>
          )}
          <pre className="rw-tool__pre selectable" data-testid="bot-tool-call">
            {fullCall}
          </pre>
        </div>
      )}
      {waiting && item.approval && (
        <ApprovalActions
          requestId={item.approval.requestId}
          tool={item.name}
          allowAlways={item.approval.allowAlways}
          actorLabel={botName}
          onAnswer={onAnswer}
        />
      )}
      {showOutput && (
        <div className="rw-tool__section">
          <div className="rw-tool__section-head">
            <div className="rw-tool__label">Output</div>
            <button
              type="button"
              className={cx('rw-tool__section-copy', copyStates.output === 'copied' && 'rw-tool__section-copy--done')}
              aria-label={copyStates.output === 'copied' ? 'Copied output' : 'Copy output'}
              title={copyStates.output === 'copied' ? 'Copied' : 'Copy output'}
              disabled={copyStates.output === 'loading'}
              data-testid="bot-tool-copy-output"
              onClick={(event) => {
                event.stopPropagation()
                void handleCopy('output')
              }}
            >
              {renderCopyIcon(copyStates.output)}
            </button>
          </div>
          {!needsFetch && resolved.outputStorageTruncated && (
            <div className="rw-tool__note rw-tool__note--warning" data-testid="bot-tool-output-truncated">
              {formatToolSafetyCapNotice(resolved.outputText.length, resolved.outputTotalChars)}
            </div>
          )}
          {resolvedOutput && (
            <pre className="rw-tool__pre selectable" data-testid="bot-tool-output">
              {resolvedOutput}
            </pre>
          )}
        </div>
      )}
      {fullViewOpen && (
        <ToolDetailDialog
          item={item}
          resolved={resolved}
          actorLabel={botName}
          loadingFull={loadingFull && !cachedToolOutput}
          needsFetch={needsFetch}
          loadFullError={!cachedToolOutput ? loadFullError : null}
          onRetryLoad={() => setRetrySeq((n) => n + 1)}
          copyStates={copyStates}
          onCopyAll={() => void handleCopy('all')}
          onCopyInput={() => void handleCopy('input')}
          onCopyOutput={() => void handleCopy('output')}
          onClose={() => setFullViewOpen(false)}
          variant="remote-web"
          testIdPrefix="bot"
        />
      )}
    </div>
  )
}

function ApprovalRow({
  item,
  botName,
  onAnswer,
}: {
  item: Extract<AgentTranscriptItem, { kind: 'approval' }>
  botName: string
  onAnswer: (requestId: string, answer: AgentApproval) => Promise<void>
}) {
  const [open, setOpen] = useState(false)
  const pending = item.answer === 'pending'
  const fullCall = toolCallDisplayText(item)
  const headerSummary = toolSummaryPreview(item.summary)

  return (
    <div className={cx('rw-tool', pending && 'rw-tool--waiting')} data-testid="bot-tool">
      <button type="button" className="rw-tool__head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <ChevronRight className={cx('rw-chevron', open && 'rw-chevron--open')} aria-hidden />
        <CircleHelp className="rw-icon" aria-hidden />
        <span className="rw-tool__name">{item.tool}</span>
        <span className="rw-tool__summary">{headerSummary}</span>
        {!pending && (
          <span className={cx('rw-tool__answer', `rw-tool__answer--${item.answer}`)}>{ANSWERED_LABEL[item.answer]}</span>
        )}
      </button>
      {(open || pending) && fullCall && (
        <div className="rw-tool__section">
          <div className="rw-tool__label">{toolCallSectionLabel(item.tool)}</div>
          <pre className="rw-tool__pre selectable">{fullCall}</pre>
        </div>
      )}
      {pending && (
        <ApprovalActions
          requestId={item.requestId}
          tool={item.tool}
          allowAlways={item.allowAlways}
          actorLabel={botName}
          onAnswer={onAnswer}
        />
      )}
    </div>
  )
}

function QuoteBlock({
  quote,
  botId,
  botName,
  authorLabel,
  onJump,
}: {
  quote: MessageQuote
  botId: string
  botName: string
  authorLabel?: string
  onJump: (messageId: string) => void
}) {
  const resolvedAuthor = authorLabel ?? resolveQuoteAuthorLabel(quote, { currentBotName: botName })
  const jumpable = isQuoteJumpableInBot(quote, botId)
  if (!jumpable) {
    return (
      <div
        className="rw-quote-block rw-quote-block--static"
        data-testid="bot-message-quote"
        data-quote-message-id={quote.messageId}
        data-quote-author={quote.author}
        data-quote-source-bot-id={quote.sourceBotId ?? ''}
        data-quote-author-bot-id={quote.authorBotId ?? ''}
        data-quote-jumpable="false"
      >
        <span className="rw-quote-block__author">{resolvedAuthor}</span>
        <span className="rw-quote-block__excerpt">{quote.excerpt}</span>
      </div>
    )
  }
  return (
    <button
      type="button"
      className="rw-quote-block"
      data-testid="bot-message-quote"
      data-quote-message-id={quote.messageId}
      data-quote-author={quote.author}
      data-quote-jumpable="true"
      onClick={() => onJump(quote.messageId)}
    >
      <span className="rw-quote-block__author">{resolvedAuthor}</span>
      <span className="rw-quote-block__excerpt">{quote.excerpt}</span>
    </button>
  )
}

export const TranscriptBubble = memo(function TranscriptBubble({
  item,
  showThinking,
  botId,
  botName,
  botAvatar,
  originBotName,
  originBotAvatar,
  targetBotName,
  targetBotAvatar,
  quoteAuthorLabel,
  pin,
  highlighted,
  highlightSeq,
  collapseSessionEpoch,
  messageCollapseMaxLines,
  liveAttachmentIds,
  deletedAttachmentIds,
  cachedToolOutput,
  onLoadToolOutput,
  onToast,
  onTogglePin,
  onQuote,
  onJumpToMessage,
  onAnswerApproval,
  onPreviewImage,
  onInspectAttachment,
}: {
  item: AgentTranscriptItem
  showThinking: boolean
  botId: string
  botName: string
  botAvatar?: RemoteBotAvatarSubject
  originBotName?: string
  originBotAvatar?: RemoteBotAvatarSubject
  targetBotName?: string
  targetBotAvatar?: RemoteBotAvatarSubject
  quoteAuthorLabel?: string
  pin?: BotMessagePin
  highlighted: boolean
  highlightSeq?: number
  collapseSessionEpoch?: string | number | null
  messageCollapseMaxLines?: number
  liveAttachmentIds?: ReadonlySet<string>
  deletedAttachmentIds?: ReadonlySet<string>
  cachedToolOutput?: BotToolOutputDetail
  onLoadToolOutput?: (messageId: number) => Promise<BotToolOutputDetail | null>
  onToast?: (tone: 'info' | 'error', title: string, detail?: string) => void
  onTogglePin: (messageId: number, pinned: boolean) => void
  onQuote: (quote: MessageQuote) => void
  onJumpToMessage: (messageId: string) => void
  onAnswerApproval: (requestId: string, answer: AgentApproval) => Promise<void>
  onPreviewImage: (items: RemoteImagePreviewItem[], index: number) => void
  onInspectAttachment: (attachmentId: string) => void
}) {
  const pinLabel = pin ? formatPinAttributionLabel(pin.pinnedBy) : null
  const isPinned = Boolean(pin)
  const itemMessageId =
    item.kind === 'user' ||
    item.kind === 'assistant' ||
    item.kind === 'notification' ||
    item.kind === 'outgoing_bot_message' ||
    item.kind === 'outgoing_cli_agent_message'
      ? item.id
      : undefined
  const collapseResetKey = buildMessageCollapseResetKey(botId, itemMessageId, collapseSessionEpoch)

  switch (item.kind) {
    case 'user': {
      if (item.origin?.kind === 'system' && item.origin.source === 'routine') {
        const origin = item.origin
        const routineLabel =
          origin.routineName?.trim() || origin.label?.replace(/^Routine:\s*/i, '').trim() || 'Routine'
        const timeText =
          origin.scheduledFor !== undefined && origin.timezone
            ? formatLocalDateTime(origin.scheduledFor, origin.timezone)
            : item.at !== undefined
              ? formatBotMessageTime(item.at)
              : ''
        const triggerTag =
          origin.attempt !== undefined && origin.maxAttempts !== undefined && origin.attempt > 1
            ? `Retry ${origin.attempt}/${origin.maxAttempts}`
            : origin.triggerKind === 'catch-up'
              ? 'Catch-up'
              : origin.triggerKind === 'manual'
                ? 'Manual'
                : null
        const currentTimeText =
          origin.triggeredAt !== undefined
            ? origin.timezone
              ? formatLocalDateTimeWithZone(origin.triggeredAt, origin.timezone)
              : formatBotMessageTime(origin.triggeredAt)
            : null
        const nextScheduledText =
          origin.nextScheduledFor !== undefined
            ? origin.nextScheduledFor !== null
              ? `${origin.timezone ? formatLocalDateTimeWithZone(origin.nextScheduledFor, origin.timezone) : formatBotMessageTime(origin.nextScheduledFor)} (provisional)`
              : origin.scheduleLabel === 'Manual (run on demand)' ||
                  item.text?.includes('Next scheduled run: none (manual)')
                ? 'None (manual)'
                : origin.cronExpression || item.text?.includes('Next scheduled run: none (paused)')
                  ? 'None (paused)'
                  : 'None (one-off)'
            : null
        return (
          <div
            className={cx('rw-msg-row rw-msg-row--routine-trigger', highlighted && 'rw-msg-row--highlight')}
            data-testid="bot-routine-trigger"
            data-origin="system"
            data-origin-source="routine"
            data-routine-id={origin.routineId ?? ''}
            data-run-id={origin.runId ?? ''}
            data-message-id={item.id ?? ''}
          >
            <details className="rw-thinking rw-routine-trigger">
              <summary className="rw-thinking__head rw-routine-trigger__head">
                <ChevronRight className="rw-chevron" aria-hidden />
                <CalendarClock className="rw-routine-trigger__icon" aria-hidden />
                <span className="rw-routine-trigger__label">
                  Routine · {routineLabel}
                  {timeText ? ` · ${timeText}` : ''}
                </span>
                {triggerTag && <span className="rw-routine-trigger__badge">{triggerTag}</span>}
              </summary>
              <div className="rw-thinking__body rw-routine-trigger__body selectable">
                <dl className="rw-routine-trigger__meta">
                  {origin.routineId && (
                    <>
                      <dt>Routine ID</dt>
                      <dd>{origin.routineId}</dd>
                    </>
                  )}
                  {origin.runId && (
                    <>
                      <dt>Run</dt>
                      <dd>
                        {origin.runId}
                        {origin.attempt !== undefined && origin.maxAttempts !== undefined
                          ? ` (attempt ${origin.attempt} of ${origin.maxAttempts})`
                          : ''}
                      </dd>
                    </>
                  )}
                  {currentTimeText && (
                    <>
                      <dt>Current time</dt>
                      <dd data-testid="bot-routine-trigger-current-time">{currentTimeText}</dd>
                    </>
                  )}
                  {origin.scheduleLabel && (
                    <>
                      <dt>Schedule</dt>
                      <dd>{origin.scheduleLabel}</dd>
                    </>
                  )}
                  {origin.cronExpression && (
                    <>
                      <dt>Cron</dt>
                      <dd data-testid="bot-routine-trigger-cron">
                        <code>{origin.cronExpression}</code>
                      </dd>
                    </>
                  )}
                  {nextScheduledText && (
                    <>
                      <dt>Next scheduled run</dt>
                      <dd data-testid="bot-routine-trigger-next-run">{nextScheduledText}</dd>
                    </>
                  )}
                  {origin.timezone && (
                    <>
                      <dt>Timezone</dt>
                      <dd>{origin.timezone}</dd>
                    </>
                  )}
                </dl>
                {item.text && <div className="rw-routine-trigger__text">{item.text}</div>}
              </div>
            </details>
          </div>
        )
      }
      if (item.origin?.kind === 'system') {
        const label = item.origin.label?.trim()
        return (
          <div
            className={cx('rw-msg-row rw-msg-row--system', highlighted && 'rw-msg-row--highlight')}
            data-testid="bot-message-system"
            data-origin="system"
            data-message-id={item.id ?? ''}
          >
            <div className="rw-bubble rw-bubble--system selectable">
              <div className="rw-origin-head" data-testid="bot-message-origin">
                <Info className="rw-icon" aria-hidden />
                <span>{label ? `System · ${label}` : 'System'}</span>
              </div>
              {item.attachments?.length ? (
                <MessageAttachments
                  botId={botId}
                  items={item.attachments}
                  liveAttachmentIds={liveAttachmentIds}
                  deletedAttachmentIds={deletedAttachmentIds}
                  onPreviewImage={onPreviewImage}
                  onInspectAttachment={onInspectAttachment}
                />
              ) : null}
              {item.text && (
                <CollapsibleMessageBody
                  resetKey={collapseResetKey}
                  variant="markdown"
                  autoExpand={highlighted}
                  autoExpandSeq={highlightSeq}
                  contentSignature={item.text}
                  maxLines={messageCollapseMaxLines}
                >
                  <MarkdownContent source={item.text} />
                </CollapsibleMessageBody>
              )}
              {(item.at !== undefined || item.text.trim()) && (
                <div className="rw-bubble__footer">
                  <div className="rw-bubble__meta">
                    {item.at !== undefined && <time>{formatBotMessageTime(item.at)}</time>}
                  </div>
                  {item.text.trim() && (
                    <div className="rw-bubble__actions">
                      <CopyButton text={item.text} />
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        )
      }

      const botOrigin = item.origin?.kind === 'bot' ? item.origin : null
      const isFromBot = botOrigin !== null
      const senderName = botOrigin ? (originBotName ?? botOrigin.botName ?? botOrigin.botId) : 'You'
      const senderAvatar: RemoteBotAvatarSubject | null = botOrigin
        ? originBotAvatar
          ? { ...originBotAvatar, name: senderName, busy: false, waitingApproval: false }
          : { id: botOrigin.botId, name: senderName, busy: false, waitingApproval: false }
        : null
      const originColor = botOrigin
        ? (originBotAvatar?.avatarColor ?? fallbackBotAvatarColor(botOrigin.botId))
        : undefined
      const numericId = parseNumericMessageId(item.id)
      const canQuote = Boolean(item.id && item.text.trim())
      const canPin = Boolean(numericId)

      return (
        <div
          className={cx(
            'rw-msg-row',
            isFromBot ? 'rw-msg-row--bot-origin' : 'rw-msg-row--user',
            highlighted && 'rw-msg-row--highlight',
          )}
          data-testid="bot-message-user"
          data-origin={isFromBot ? 'bot' : 'user'}
          data-origin-bot-id={botOrigin?.botId}
          data-message-id={item.id ?? ''}
          data-pinned={isPinned ? 'true' : 'false'}
        >
          {isFromBot && senderAvatar && (
            <span className="rw-origin-avatar" data-testid="bot-origin-avatar">
              <BotAvatar bot={senderAvatar} size="sm" />
            </span>
          )}
          <div
            className={cx(
              'rw-bubble selectable',
              isFromBot ? 'rw-bubble--bot-origin' : 'rw-bubble--user',
              isPinned && 'rw-bubble--pinned',
            )}
            data-avatar-color={originColor}
          >
            {isFromBot && (
              <div className="rw-origin-head" data-testid="bot-message-origin">
                <span>from {senderName}</span>
                {item.chain && <span className="rw-origin-hop">hop {item.chain.hops}</span>}
              </div>
            )}
            {item.quote && (
              <QuoteBlock
                quote={item.quote}
                botId={botId}
                botName={botName}
                authorLabel={quoteAuthorLabel}
                onJump={onJumpToMessage}
              />
            )}
            {item.attachments?.length ? (
              <MessageAttachments
                botId={botId}
                items={item.attachments}
                liveAttachmentIds={liveAttachmentIds}
                deletedAttachmentIds={deletedAttachmentIds}
                onPreviewImage={onPreviewImage}
                onInspectAttachment={onInspectAttachment}
              />
            ) : null}
            {item.text &&
              (isFromBot ? (
                <CollapsibleMessageBody
                  resetKey={collapseResetKey}
                  variant="markdown"
                  autoExpand={highlighted}
                  autoExpandSeq={highlightSeq}
                  contentSignature={item.text}
                  maxLines={messageCollapseMaxLines}
                >
                  <MarkdownContent source={item.text} />
                </CollapsibleMessageBody>
              ) : (
                <CollapsibleMessageBody
                  resetKey={collapseResetKey}
                  variant="plain"
                  autoExpand={highlighted}
                  autoExpandSeq={highlightSeq}
                  contentSignature={item.text}
                  maxLines={messageCollapseMaxLines}
                >
                  <div className="rw-bubble__text">{item.text}</div>
                </CollapsibleMessageBody>
              ))}
            <div className="rw-bubble__footer">
              <div className="rw-bubble__meta">
                {pinLabel && pin && (
                  <span
                    className="rw-pin-badge"
                    title={pinLabel}
                    aria-label={pinLabel}
                    data-testid="bot-message-pinned-indicator"
                    data-pinned-by-kind={pin.pinnedBy.kind}
                  >
                    <Pin className="rw-icon-xs" aria-hidden />
                  </span>
                )}
                {item.at !== undefined && <time>{formatBotMessageTime(item.at)}</time>}
              </div>
              {(canPin || canQuote || item.text.trim()) && (
                <div className="rw-bubble__actions">
                  {canPin && numericId !== null && (
                    <button
                      type="button"
                      className={cx('rw-action-btn', isPinned && 'rw-action-btn--active')}
                      aria-label={isPinned ? 'Unpin message' : 'Pin message'}
                      data-testid="bot-pin-btn"
                      data-pinned={isPinned ? 'true' : 'false'}
                      onClick={() => onTogglePin(numericId, !isPinned)}
                    >
                      {isPinned ? <PinOff className="rw-icon" aria-hidden /> : <Pin className="rw-icon" aria-hidden />}
                    </button>
                  )}
                  {canQuote && (
                    <button
                      type="button"
                      className="rw-action-btn"
                      aria-label="Quote message"
                      data-testid="bot-quote-btn"
                      onClick={() =>
                        onQuote(
                          botOrigin
                            ? {
                                messageId: item.id!,
                                author: 'bot',
                                authorBotId: botOrigin.botId,
                                authorBotName: senderName,
                                sourceBotId: botId,
                                excerpt: makeQuoteExcerpt(item.text),
                              }
                            : {
                                messageId: item.id!,
                                author: 'user',
                                excerpt: makeQuoteExcerpt(item.text),
                              },
                        )
                      }
                    >
                      <Reply className="rw-icon" aria-hidden />
                    </button>
                  )}
                  {item.text.trim() && <CopyButton text={item.text} />}
                </div>
              )}
            </div>
          </div>
        </div>
      )
    }

    case 'assistant': {
      const numericId = !item.streaming ? parseNumericMessageId(item.id) : null
      const canQuote = Boolean(!item.streaming && item.id && item.text.trim())
      const canPin = Boolean(!item.streaming && numericId && (item.text.trim() || item.error))
      return (
        <div
          className={cx('rw-msg-row rw-msg-row--bot', highlighted && 'rw-msg-row--highlight')}
          data-testid="bot-message-assistant"
          data-message-id={item.id ?? ''}
          data-pinned={isPinned ? 'true' : 'false'}
        >
          <BotAvatar
            bot={
              botAvatar
                ? { ...botAvatar, busy: false, waitingApproval: false }
                : { id: botId, name: botName, busy: false, waitingApproval: false }
            }
            size="sm"
          />
          <div className={cx('rw-bubble rw-bubble--bot selectable', isPinned && 'rw-bubble--pinned')}>
            {showThinking && <ThinkingBlock item={item} />}
            {item.attachments?.length ? (
              <MessageAttachments
                botId={botId}
                items={item.attachments}
                liveAttachmentIds={liveAttachmentIds}
                deletedAttachmentIds={deletedAttachmentIds}
                onPreviewImage={onPreviewImage}
                onInspectAttachment={onInspectAttachment}
              />
            ) : null}
            {item.text && (
              <CollapsibleMessageBody
                resetKey={collapseResetKey}
                variant="markdown"
                streaming={item.streaming}
                autoExpand={highlighted}
                autoExpandSeq={highlightSeq}
                contentSignature={item.text}
                maxLines={messageCollapseMaxLines}
              >
                <MarkdownContent source={item.text} streaming={item.streaming} />
              </CollapsibleMessageBody>
            )}
            {item.error && <div className="rw-bubble__error selectable">{item.error}</div>}
            {!item.streaming && (
              <div className="rw-bubble__footer">
                <div className="rw-bubble__meta">
                  {pinLabel && pin && (
                    <span
                      className="rw-pin-badge"
                      title={pinLabel}
                      aria-label={pinLabel}
                      data-testid="bot-message-pinned-indicator"
                      data-pinned-by-kind={pin.pinnedBy.kind}
                    >
                      <Pin className="rw-icon-xs" aria-hidden />
                    </span>
                  )}
                  {item.at !== undefined && <time>{formatBotMessageTime(item.at)}</time>}
                </div>
                {(canPin || canQuote || item.text.trim()) && (
                  <div className="rw-bubble__actions">
                    {canPin && numericId !== null && (
                      <button
                        type="button"
                        className={cx('rw-action-btn', isPinned && 'rw-action-btn--active')}
                        aria-label={isPinned ? 'Unpin message' : 'Pin message'}
                        data-testid="bot-pin-btn"
                        data-pinned={isPinned ? 'true' : 'false'}
                        onClick={() => onTogglePin(numericId, !isPinned)}
                      >
                        {isPinned ? (
                          <PinOff className="rw-icon" aria-hidden />
                        ) : (
                          <Pin className="rw-icon" aria-hidden />
                        )}
                      </button>
                    )}
                    {canQuote && (
                      <button
                        type="button"
                        className="rw-action-btn"
                        aria-label="Quote message"
                        data-testid="bot-quote-btn"
                        onClick={() =>
                          onQuote({
                            messageId: item.id!,
                            author: 'bot',
                            excerpt: makeQuoteExcerpt(item.text),
                          })
                        }
                      >
                        <Reply className="rw-icon" aria-hidden />
                      </button>
                    )}
                    {item.text.trim() && <CopyButton text={item.text} />}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )
    }

    case 'tool':
      return (
        <ToolRow
          item={item}
          botName={botName}
          onAnswer={onAnswerApproval}
          cachedToolOutput={cachedToolOutput}
          onLoadToolOutput={onLoadToolOutput}
          onToast={onToast}
        />
      )
    case 'approval':
      return <ApprovalRow item={item} botName={botName} onAnswer={onAnswerApproval} />
    case 'notice':
      return (
        <div
          className={cx('rw-notice', item.tone === 'error' && 'rw-notice--error')}
          data-testid="bot-notice"
        >
          {item.text}
        </div>
      )
    case 'notification': {
      const senderName = botName || item.botName || item.botId
      const copyText = item.title ? `${item.title}\n\n${item.message}` : item.message
      return (
        <div
          className={cx('rw-msg-row rw-msg-row--notification', highlighted && 'rw-msg-row--highlight')}
          data-testid="bot-message-notification"
          data-notification-id={item.notificationId}
          data-message-id={item.id ?? ''}
        >
          <BotAvatar
            bot={
              botAvatar
                ? { ...botAvatar, busy: false, waitingApproval: false }
                : { id: item.botId || botId, name: senderName, busy: false, waitingApproval: false }
            }
            size="sm"
          />
          <div
            className="rw-notification-card selectable"
            role="region"
            aria-label={item.title ? `Notification: ${item.title}` : `Notification from ${senderName}`}
          >
            <div className="rw-notification-head">
              <span className="rw-notification-badge">
                <Bell className="rw-icon-xs" aria-hidden />
                <span>Notification</span>
              </span>
              <span className="rw-notification-sender" data-testid="bot-notification-sender">
                {senderName}
              </span>
            </div>
            {item.title && (
              <div className="rw-notification-title" data-testid="bot-notification-title">
                {item.title}
              </div>
            )}
            <div className="rw-notification-body" data-testid="bot-notification-body">
              <CollapsibleMessageBody
                resetKey={collapseResetKey}
                variant="markdown"
                autoExpand={highlighted}
                autoExpandSeq={highlightSeq}
                contentSignature={item.message}
                maxLines={messageCollapseMaxLines}
              >
                <MarkdownContent source={item.message} />
              </CollapsibleMessageBody>
            </div>
            <div className="rw-bubble__footer">
              <div className="rw-bubble__meta">
                {item.at !== undefined && <time>{formatBotMessageTime(item.at)}</time>}
              </div>
              <div className="rw-bubble__actions">
                <CopyButton text={copyText} />
              </div>
            </div>
          </div>
        </div>
      )
    }
    case 'outgoing_bot_message': {
      const recipientName = targetBotName ?? item.targetBotName ?? item.targetBotId
      const recipientAvatar: RemoteBotAvatarSubject = targetBotAvatar
        ? { ...targetBotAvatar, name: recipientName, busy: false, waitingApproval: false }
        : { id: item.targetBotId, name: recipientName, busy: false, waitingApproval: false }
      const targetColor = targetBotAvatar?.avatarColor ?? fallbackBotAvatarColor(item.targetBotId)
      const numericId = parseNumericMessageId(item.id)
      const quoteSourceText = item.text.trim() || formatAttachmentSummaryPreview(item.attachments)
      const canQuote = Boolean(item.id && quoteSourceText)
      const canPin = Boolean(numericId)
      const roleTag =
        item.targetRole === 'sub-bot' ? 'Sub-bot' : item.targetRole === 'parent' ? 'Parent' : null
      const statusText = item.deliveryStatus === 'queued' ? 'Queued behind active run' : 'Delivered'
      const statusTip =
        item.deliveryStatus === 'queued'
          ? 'Queued behind target bot’s active run'
          : 'Delivered and woke target bot'
      return (
        <div
          className={cx('rw-msg-row rw-msg-row--outgoing-bot', highlighted && 'rw-msg-row--highlight')}
          data-testid="bot-message-outgoing"
          data-target-bot-id={item.targetBotId}
          data-delivery-status={item.deliveryStatus}
          data-tool-name={item.toolName}
          data-message-id={item.id ?? ''}
          data-pinned={isPinned ? 'true' : 'false'}
        >
          <div
            className={cx(
              'rw-bubble rw-bubble--outgoing-bot selectable',
              isPinned && 'rw-bubble--pinned',
            )}
            data-avatar-color={targetColor}
          >
            <div className="rw-outgoing-head" data-testid="bot-outgoing-header">
              <span className="rw-outgoing-avatar" data-testid="bot-outgoing-avatar">
                <BotAvatar bot={recipientAvatar} size="sm" />
              </span>
              <span className="rw-outgoing-recipient" data-testid="bot-outgoing-recipient">
                To {recipientName}
              </span>
              {roleTag && <span className="rw-outgoing-role">{roleTag}</span>}
              {item.chain && <span className="rw-origin-hop">hop {item.chain.hops}</span>}
            </div>
            {item.quote && (
              <QuoteBlock
                quote={item.quote}
                botId={botId}
                botName={botName}
                authorLabel={quoteAuthorLabel}
                onJump={onJumpToMessage}
              />
            )}
            {item.attachments?.length ? (
              <MessageAttachments
                botId={botId}
                items={item.attachments}
                liveAttachmentIds={liveAttachmentIds}
                deletedAttachmentIds={deletedAttachmentIds}
                onPreviewImage={onPreviewImage}
                onInspectAttachment={onInspectAttachment}
              />
            ) : null}
            {item.text && (
              <div className="rw-outgoing-body" data-testid="bot-outgoing-body">
                <CollapsibleMessageBody
                  resetKey={collapseResetKey}
                  variant="markdown"
                  autoExpand={highlighted}
                  autoExpandSeq={highlightSeq}
                  contentSignature={item.text}
                  maxLines={messageCollapseMaxLines}
                >
                  <MarkdownContent source={item.text} />
                </CollapsibleMessageBody>
              </div>
            )}
            <div className="rw-bubble__footer">
              <div className="rw-bubble__meta">
                <span
                  className={cx(
                    'rw-outgoing-status',
                    item.deliveryStatus === 'queued'
                      ? 'rw-outgoing-status--queued'
                      : 'rw-outgoing-status--delivered',
                  )}
                  title={statusTip}
                  data-testid="bot-outgoing-status"
                  data-delivery-status={item.deliveryStatus}
                >
                  {item.deliveryStatus === 'queued' ? (
                    <Clock className="rw-icon-xs" aria-hidden />
                  ) : (
                    <CheckCheck className="rw-icon-xs" aria-hidden />
                  )}
                  <span>{statusText}</span>
                </span>
                {pinLabel && pin && (
                  <span
                    className="rw-pin-badge"
                    title={pinLabel}
                    aria-label={pinLabel}
                    data-testid="bot-message-pinned-indicator"
                    data-pinned-by-kind={pin.pinnedBy.kind}
                  >
                    <Pin className="rw-icon-xs" aria-hidden />
                  </span>
                )}
                {item.at !== undefined && <time data-testid="bot-message-time">{formatBotMessageTime(item.at)}</time>}
              </div>
              {(canPin || canQuote || item.text.trim()) && (
                <div className="rw-bubble__actions">
                  {canPin && numericId !== null && (
                    <button
                      type="button"
                      className={cx('rw-action-btn', isPinned && 'rw-action-btn--active')}
                      aria-label={isPinned ? 'Unpin message' : 'Pin message'}
                      data-testid="bot-pin-btn"
                      data-pinned={isPinned ? 'true' : 'false'}
                      onClick={() => onTogglePin(numericId, !isPinned)}
                    >
                      {isPinned ? (
                        <PinOff className="rw-icon" aria-hidden />
                      ) : (
                        <Pin className="rw-icon" aria-hidden />
                      )}
                    </button>
                  )}
                  {canQuote && (
                    <button
                      type="button"
                      className="rw-action-btn"
                      aria-label="Quote message"
                      data-testid="bot-quote-btn"
                      onClick={() =>
                        onQuote({
                          messageId: item.id!,
                          author: 'bot',
                          authorBotId: botId,
                          authorBotName: botName,
                          sourceBotId: botId,
                          excerpt: makeQuoteExcerpt(quoteSourceText),
                        })
                      }
                    >
                      <Reply className="rw-icon" aria-hidden />
                    </button>
                  )}
                  {item.text.trim() && <CopyButton text={item.text} />}
                </div>
              )}
            </div>
          </div>
        </div>
      )
    }
    case 'outgoing_cli_agent_message': {
      const targetName = item.cliAgentName?.trim() || item.harnessName?.trim() || item.cliAgentId
      const numericId = parseNumericMessageId(item.id)
      const quoteSourceText = item.text.trim()
      const canQuote = Boolean(item.id && quoteSourceText)
      const canPin = Boolean(numericId)
      const statusText =
        item.deliveryKind === 'started'
          ? 'Started'
          : item.deliveryKind === 'resumed'
            ? 'Resumed'
            : 'Sent'
      const statusTip =
        item.deliveryKind === 'started'
          ? 'CLI agent session started with initial task'
          : item.deliveryKind === 'resumed'
            ? 'CLI agent session resumed with initial prompt'
            : 'Follow-up prompt sent to CLI agent session'
      const harnessBadge =
        item.templateName && item.harnessName && item.templateName !== item.harnessName
          ? `${item.templateName} · ${item.harnessName}`
          : item.templateName || item.harnessName || item.harnessId || null
      const contextParts = [item.repoLabel, item.worktreeLabel, item.branch].filter(
        (part): part is string => Boolean(part && part.trim()),
      )
      return (
        <div
          className={cx(
            'rw-msg-row rw-msg-row--outgoing-bot rw-msg-row--outgoing-cli',
            highlighted && 'rw-msg-row--highlight',
          )}
          data-testid="bot-message-outgoing-cli"
          data-cli-agent-id={item.cliAgentId}
          data-delivery-kind={item.deliveryKind}
          data-tool-name={item.toolName}
          data-message-id={item.id ?? ''}
          data-pinned={isPinned ? 'true' : 'false'}
        >
          <div
            className={cx(
              'rw-bubble rw-bubble--outgoing-cli selectable',
              isPinned && 'rw-bubble--pinned',
            )}
          >
            <div className="rw-outgoing-head rw-outgoing-cli-head" data-testid="bot-outgoing-cli-header">
              <span className="rw-outgoing-cli-icon" aria-hidden>
                <Terminal className="rw-icon-xs" aria-hidden />
              </span>
              <span
                className="rw-outgoing-recipient"
                data-testid="bot-outgoing-cli-recipient"
                title={`CLI agent session ${item.cliAgentId}`}
              >
                To {targetName}
              </span>
              {harnessBadge && (
                <span className="rw-outgoing-role" data-testid="bot-outgoing-cli-harness">
                  {harnessBadge}
                </span>
              )}
              {item.cliAgentId && (
                <span
                  className="rw-outgoing-cli-id"
                  data-testid="bot-outgoing-cli-id"
                  title={item.cliAgentId}
                >
                  {item.cliAgentId}
                </span>
              )}
              {contextParts.length > 0 && (
                <span className="rw-outgoing-cli-context" data-testid="bot-outgoing-cli-context">
                  {contextParts.join(' · ')}
                </span>
              )}
            </div>
            {item.text && (
              <div className="rw-outgoing-body" data-testid="bot-outgoing-cli-body">
                <CollapsibleMessageBody
                  resetKey={collapseResetKey}
                  variant="markdown"
                  autoExpand={highlighted}
                  autoExpandSeq={highlightSeq}
                  contentSignature={item.text}
                  maxLines={messageCollapseMaxLines}
                >
                  <MarkdownContent source={item.text} />
                </CollapsibleMessageBody>
              </div>
            )}
            <div className="rw-bubble__footer">
              <div className="rw-bubble__meta">
                <span
                  className="rw-outgoing-status rw-outgoing-status--delivered"
                  title={statusTip}
                  data-testid="bot-outgoing-cli-status"
                  data-delivery-kind={item.deliveryKind}
                >
                  <CheckCheck className="rw-icon-xs" aria-hidden />
                  <span>{statusText}</span>
                </span>
                {pinLabel && pin && (
                  <span
                    className="rw-pin-badge"
                    title={pinLabel}
                    aria-label={pinLabel}
                    data-testid="bot-message-pinned-indicator"
                    data-pinned-by-kind={pin.pinnedBy.kind}
                  >
                    <Pin className="rw-icon-xs" aria-hidden />
                  </span>
                )}
                {item.at !== undefined && <time data-testid="bot-message-time">{formatBotMessageTime(item.at)}</time>}
              </div>
              {(canPin || canQuote || item.text.trim()) && (
                <div className="rw-bubble__actions">
                  {canPin && numericId !== null && (
                    <button
                      type="button"
                      className={cx('rw-action-btn', isPinned && 'rw-action-btn--active')}
                      aria-label={isPinned ? 'Unpin message' : 'Pin message'}
                      data-testid="bot-pin-btn"
                      data-pinned={isPinned ? 'true' : 'false'}
                      onClick={() => onTogglePin(numericId, !isPinned)}
                    >
                      {isPinned ? (
                        <PinOff className="rw-icon" aria-hidden />
                      ) : (
                        <Pin className="rw-icon" aria-hidden />
                      )}
                    </button>
                  )}
                  {canQuote && (
                    <button
                      type="button"
                      className="rw-action-btn"
                      aria-label="Quote message"
                      data-testid="bot-quote-btn"
                      onClick={() =>
                        onQuote({
                          messageId: item.id!,
                          author: 'bot',
                          authorBotId: botId,
                          authorBotName: botName,
                          sourceBotId: botId,
                          excerpt: makeQuoteExcerpt(quoteSourceText),
                        })
                      }
                    >
                      <Reply className="rw-icon" aria-hidden />
                    </button>
                  )}
                  {item.text.trim() && <CopyButton text={item.text} />}
                </div>
              )}
            </div>
          </div>
        </div>
      )
    }
  }
})

export function TranscriptActivityRow({ label, since }: { label: string; since?: number }) {
  return (
    <div className="rw-activity" role="status" data-testid="bot-activity">
      <LoaderCircle className="rw-icon rw-spin" aria-hidden />
      <span>{label}</span>
      <ElapsedTimer since={since} />
    </div>
  )
}
