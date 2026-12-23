/**
 * Reusable transcript rendering primitives shared between repository Agent Chat
 * (`AgentChatView`) and persistent profile-scoped Bots (`BotsPane`).
 */
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { Check, ChevronRight, CircleAlert, CircleHelp, Copy, FileText, LoaderCircle, Maximize2, Wrench, X } from 'lucide-react'
import { errorMessage } from '@renderer/api/client'
import { toast } from '@renderer/state/uiStore'
import { Button } from '@renderer/ui/Button'
import type { ImagePreviewItem } from '@renderer/ui/ImagePreviewModal'
import { gitContextIcon } from '@renderer/components/chat/ChatContextBar'
import { cx } from '@renderer/util/cx'
import {
  formatElapsed,
  toolCallDisplayText,
  toolCallSectionLabel,
  toolSummaryPreview,
  toolTooltipPreview,
  type AgentApproval,
  type AgentApprovalState,
  type AgentAttachmentInfo,
  type AgentTranscript,
  type AgentTranscriptItem,
} from '@shared/agentChat'

/** The files, images, and git context labels a message was sent with. */
export function Attachments({
  items,
  onPreviewImage,
  liveAttachmentIds,
  onInspectAttachment,
}: {
  items: AgentAttachmentInfo[]
  onPreviewImage?: (items: ImagePreviewItem[], activeIndex: number) => void
  /** When supplied, attachments carrying `attachmentId` absent from this set render as deleted. */
  liveAttachmentIds?: ReadonlySet<string>
  /** When supplied, clicking a live non-image attachment chip opens its inspector. */
  onInspectAttachment?: (attachmentId: string) => void
}) {
  const isDeleted = (item: AgentAttachmentInfo) =>
    Boolean(item.attachmentId && liveAttachmentIds !== undefined && !liveAttachmentIds.has(item.attachmentId))

  const previewItems: ImagePreviewItem[] = []
  const previewIndexByItemIndex = new Map<number, number>()
  items.forEach((item, index) => {
    if (!item.kind && item.image && !isDeleted(item)) {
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
        if (isDeleted(item)) {
          return (
            <span
              key={index}
              className="og-chat__chip og-chat__chip--deleted"
              data-testid="chat-attachment-deleted"
              data-attachment-id={item.attachmentId}
              title={`${item.name} (deleted from attachment store)`}
            >
              <FileText className="og-btn__icon" aria-hidden />
              <span className="og-chat__chip-name">{item.name}</span>
              <span className="og-chat__chip-deleted-tag">deleted</span>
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
        if (item.attachmentId && onInspectAttachment) {
          return (
            <button
              key={index}
              type="button"
              className="og-chat__chip og-chat__chip--previewable og-chat__chip--button"
              data-testid="chat-attachment-chip"
              data-attachment-id={item.attachmentId}
              title={item.detail ?? item.path ?? item.name}
              onClick={() => onInspectAttachment(item.attachmentId!)}
            >
              <FileText className="og-btn__icon" aria-hidden />
              <span className="og-chat__chip-name">{item.name}</span>
            </button>
          )
        }
        return (
          <span key={index} className="og-chat__chip" title={item.detail ?? item.path ?? item.name}>
            <FileText className="og-btn__icon" aria-hidden />
            <span className="og-chat__chip-name">{item.name}</span>
          </span>
        )
      })}
    </div>
  )
}

/** The buttons that answer a tool call waiting for the user. */
export function ApprovalActions({
  requestId,
  tool,
  allowAlways = true,
  actorLabel,
  onAnswer,
  testIdPrefix = 'chat',
}: {
  requestId: string
  tool: string
  allowAlways?: boolean
  actorLabel?: string
  onAnswer: (requestId: string, answer: AgentApproval) => Promise<void> | void
  testIdPrefix?: string
}) {
  const answer = (choice: AgentApproval) => {
    void Promise.resolve(onAnswer(requestId, choice)).catch((error) =>
      toast('error', 'The answer did not reach the agent', errorMessage(error)),
    )
  }
  return (
    <div className="og-chat__approval-actions" data-testid={`${testIdPrefix}-approval`}>
      <span className="og-chat__approval-ask">{actorLabel ? `Allow ${actorLabel} to run this?` : 'Run this?'}</span>
      <Button size="sm" variant="primary" icon={Check} onClick={() => answer('once')} data-testid={`${testIdPrefix}-allow`}>
        Allow
      </Button>
      {allowAlways && (
        <Button size="sm" onClick={() => answer('always')} data-testid={`${testIdPrefix}-allow-always`}>
          Always allow {tool}
        </Button>
      )}
      <Button size="sm" variant="ghost" icon={X} onClick={() => answer('deny')} data-testid={`${testIdPrefix}-deny`}>
        Deny
      </Button>
    </div>
  )
}

const ANSWERED: Record<AgentApprovalState, string> = { pending: '', allowed: 'allowed', denied: 'denied' }

/** Copies a message to the clipboard, confirming with a check for a moment. */
export function CopyButton({
  text,
  className,
  testId = 'chat-copy',
}: {
  text: string
  className?: string
  testId?: string
}) {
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
      className={cx('og-chat__copy', copied && 'og-chat__copy--done', className)}
      aria-label={copied ? 'Copied' : 'Copy message'}
      data-tip={copied ? 'Copied' : 'Copy message'}
      data-testid={testId}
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
export function ElapsedTimer({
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
export function activeTranscriptStatus(
  transcript: AgentTranscript | null,
  options?: { hideThinkingAndTools?: boolean },
): { label: string; since?: number } | null {
  if (!transcript?.busy) return null
  const items = transcript.items
  const waitingApproval = items.some((item) => (item.kind === 'approval' && item.answer === 'pending') || (item.kind === 'tool' && item.approval?.answer === 'pending'))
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

/** Collapsible reasoning/thinking block inside an assistant message. */
export function ThinkingBlock({
  item,
  testIdPrefix = 'chat',
}: {
  item: Extract<AgentTranscriptItem, { kind: 'assistant' }>
  testIdPrefix?: string
}) {
  return (
    <details className={cx('og-chat__thinking', item.thinkingActive && 'og-chat__thinking--active')} data-testid={`${testIdPrefix}-thinking`}>
      <summary className="og-chat__thinking-head">
        <ChevronRight className="og-chat__chevron" aria-hidden />
        {item.thinkingActive && <LoaderCircle className="og-btn__icon og-chat__spin og-chat__active-icon" aria-hidden />}
        <span className="og-chat__thinking-label">{item.thinkingActive ? 'Thinking…' : 'Thinking'}</span>
        {item.thinkingActive ? (
          <ElapsedTimer since={item.thinkingStartedAt} baseMs={item.thinkingDurationMs} testId={`${testIdPrefix}-thinking-timer`} />
        ) : (
          item.thinkingDurationMs !== undefined && (
            <span className="og-chat__timer" data-testid={`${testIdPrefix}-thinking-timer`}>
              {formatElapsed(item.thinkingDurationMs)}
            </span>
          )
        )}
      </summary>
      {item.thinking && <div className="selectable">{item.thinking}</div>}
    </details>
  )
}

/** Returns true when a single-line element's content overflows its visible width. */
function useIsOverflowing(ref: RefObject<HTMLElement | null>, content: string): boolean {
  const [overflowing, setOverflowing] = useState(false)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) {
      setOverflowing(false)
      return
    }
    const measure = () => {
      setOverflowing(el.scrollWidth > el.clientWidth + 1)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    if (el.parentElement) observer.observe(el.parentElement)
    return () => observer.disconnect()
  }, [ref, content])

  return overflowing
}

/** Collapsible tool-call chip with status, full call text, output, timer, and optional inline approval buttons. */
export function ToolItem({
  item,
  actorLabel,
  onAnswer,
  testIdPrefix = 'chat',
}: {
  item: Extract<AgentTranscriptItem, { kind: 'tool' }>
  actorLabel?: string
  onAnswer: (requestId: string, answer: AgentApproval) => Promise<void> | void
  testIdPrefix?: string
}) {
  const [open, setOpen] = useState(false)
  const summaryRef = useRef<HTMLSpanElement>(null)
  const waiting = item.approval?.answer === 'pending'
  const running = item.status === 'running' && !waiting
  const Icon = waiting ? CircleHelp : item.status === 'running' ? LoaderCircle : item.status === 'error' ? CircleAlert : Wrench
  const fullCall = toolCallDisplayText(item)
  const headerSummary = toolSummaryPreview(item.summary)
  const overflowing = useIsOverflowing(summaryRef, headerSummary)
  const hasHiddenCallDetails = Boolean(
    fullCall && (overflowing || item.summary.includes('\n') || (item.input !== undefined && item.input !== item.summary)),
  )
  const showCall = Boolean(fullCall) && (open || (waiting && hasHiddenCallDetails))
  const showOutput = open && Boolean(item.output)
  return (
    <div
      className={cx('og-chat__tool', `og-chat__tool--${item.status}`, running && 'og-chat__tool--active', waiting && 'og-chat__tool--waiting')}
      data-testid={`${testIdPrefix}-tool`}
    >
      <button type="button" className="og-chat__tool-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <ChevronRight className={cx('og-chat__chevron', open && 'og-chat__chevron--open')} aria-hidden />
        <Icon className={cx('og-btn__icon', running && 'og-chat__spin og-chat__active-icon')} aria-hidden />
        {actorLabel && (
          <span className="og-chat__tool-actor" data-testid={`${testIdPrefix}-tool-actor`}>
            {actorLabel}
          </span>
        )}
        <span className="og-chat__tool-name">{item.name}</span>
        <span
          ref={summaryRef}
          className="og-chat__tool-summary"
          data-testid={`${testIdPrefix}-tool-summary`}
          data-tip={!showCall && hasHiddenCallDetails ? toolTooltipPreview(fullCall) : undefined}
        >
          {headerSummary}
        </span>
        {item.approval && !waiting && <span className={cx('og-chat__tool-answer', `og-chat__tool-answer--${item.approval.answer}`)}>{ANSWERED[item.approval.answer]}</span>}
        {running ? (
          <ElapsedTimer since={item.startedAt} testId={`${testIdPrefix}-tool-timer`} />
        ) : (
          !waiting &&
          item.durationMs !== undefined && (
            <span className="og-chat__timer" data-testid={`${testIdPrefix}-tool-timer`}>
              {formatElapsed(item.durationMs)}
            </span>
          )
        )}
      </button>
      {showCall && (
        <div className="og-chat__tool-section og-chat__tool-section--call">
          <div className="og-chat__tool-section-label">{toolCallSectionLabel(item.name)}</div>
          <pre className="og-chat__tool-call selectable" data-testid={`${testIdPrefix}-tool-call`}>
            {fullCall}
          </pre>
        </div>
      )}
      {waiting && item.approval && (
        <ApprovalActions
          requestId={item.approval.requestId}
          tool={item.name}
          allowAlways={item.approval.allowAlways}
          actorLabel={actorLabel}
          onAnswer={onAnswer}
          testIdPrefix={testIdPrefix}
        />
      )}
      {showOutput && (
        <div className="og-chat__tool-section og-chat__tool-section--output">
          <div className="og-chat__tool-section-label">Output</div>
          <pre className="og-chat__tool-output selectable" data-testid={`${testIdPrefix}-tool-output`}>
            {item.output}
          </pre>
        </div>
      )}
    </div>
  )
}

/** A call asked about before it has been reported as started. */
export function ApprovalItem({
  item,
  actorLabel,
  onAnswer,
  testIdPrefix = 'chat',
}: {
  item: Extract<AgentTranscriptItem, { kind: 'approval' }>
  actorLabel?: string
  onAnswer: (requestId: string, answer: AgentApproval) => Promise<void> | void
  testIdPrefix?: string
}) {
  const [open, setOpen] = useState(false)
  const summaryRef = useRef<HTMLSpanElement>(null)
  const pending = item.answer === 'pending'
  const fullCall = toolCallDisplayText(item)
  const headerSummary = toolSummaryPreview(item.summary)
  const overflowing = useIsOverflowing(summaryRef, headerSummary)
  const hasHiddenCallDetails = Boolean(
    fullCall && (overflowing || item.summary.includes('\n') || (item.input !== undefined && item.input !== item.summary)),
  )
  const showCall = Boolean(fullCall) && (open || (pending && hasHiddenCallDetails))
  return (
    <div className={cx('og-chat__tool', pending && 'og-chat__tool--waiting')} data-testid={`${testIdPrefix}-tool`}>
      <button type="button" className="og-chat__tool-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <ChevronRight className={cx('og-chat__chevron', open && 'og-chat__chevron--open')} aria-hidden />
        <CircleHelp className="og-btn__icon" aria-hidden />
        {actorLabel && (
          <span className="og-chat__tool-actor" data-testid={`${testIdPrefix}-tool-actor`}>
            {actorLabel}
          </span>
        )}
        <span className="og-chat__tool-name">{item.tool}</span>
        <span
          ref={summaryRef}
          className="og-chat__tool-summary"
          data-testid={`${testIdPrefix}-tool-summary`}
          data-tip={!showCall && hasHiddenCallDetails ? toolTooltipPreview(fullCall) : undefined}
        >
          {headerSummary}
        </span>
        {!pending && <span className={cx('og-chat__tool-answer', `og-chat__tool-answer--${item.answer}`)}>{ANSWERED[item.answer]}</span>}
      </button>
      {showCall && (
        <div className="og-chat__tool-section og-chat__tool-section--call">
          <div className="og-chat__tool-section-label">{toolCallSectionLabel(item.tool)}</div>
          <pre className="og-chat__tool-call selectable" data-testid={`${testIdPrefix}-tool-call`}>
            {fullCall}
          </pre>
        </div>
      )}
      {pending && (
        <ApprovalActions
          requestId={item.requestId}
          tool={item.tool}
          allowAlways={item.allowAlways}
          actorLabel={actorLabel}
          onAnswer={onAnswer}
          testIdPrefix={testIdPrefix}
        />
      )}
    </div>
  )
}

/** Working spinner row shown at the bottom of the transcript while the model is active. */
export function TranscriptActivity({
  label,
  since,
  testIdPrefix = 'chat',
}: {
  label: string
  since?: number
  testIdPrefix?: string
}) {
  return (
    <div className="og-chat__activity" role="status" data-testid={`${testIdPrefix}-activity`}>
      <LoaderCircle className="og-btn__icon og-chat__spin og-chat__active-icon" aria-hidden />
      <span className="og-chat__activity-label">{label}</span>
      <ElapsedTimer since={since} testId={`${testIdPrefix}-activity-timer`} />
    </div>
  )
}
