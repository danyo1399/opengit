/**
 * Reusable transcript rendering primitives shared between repository Agent Chat
 * (`AgentChatView`) and persistent profile-scoped Bots (`BotsPane`).
 */
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import {
  Check,
  ChevronRight,
  CircleAlert,
  CircleHelp,
  Copy,
  FileText,
  Film,
  Image as ImageIcon,
  LoaderCircle,
  Maximize2,
  Music,
  Play,
  Wrench,
  X,
} from 'lucide-react'
import { api, errorMessage } from '@renderer/api/client'
import { toast } from '@renderer/state/uiStore'
import { Button } from '@renderer/ui/Button'
import type { ImagePreviewItem } from '@renderer/ui/ImagePreviewModal'
import { gitContextIcon } from '@renderer/components/chat/ChatContextBar'
import {
  captureVideoPosterFrame,
  hasAttemptedPosterCapture,
  markAttemptedPosterCapture,
} from '@renderer/components/chat/videoThumbnailCapture'
import { cx } from '@renderer/util/cx'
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
  toolTooltipPreview,
  type AgentApproval,
  type AgentApprovalState,
  type AgentAttachmentInfo,
  type AgentTranscript,
  type AgentTranscriptItem,
} from '@shared/agentChat'
import { projectLegacyAntigravityToolItem } from '@shared/antigravityTools'
import { ToolDetailDialog, type ToolCopyPhase } from '@renderer/components/chat/ToolDetailDialog'
import {
  botAttachmentMediaUrl,
  botAttachmentThumbnailUrl,
  formatMediaDuration,
  type BotAttachmentRecord,
  type BotToolOutputDetail,
} from '@shared/bots'

function useResolvedMediaUrl(
  item: AgentAttachmentInfo,
  botId: string | undefined,
): string | null {
  const directUrl =
    item.attachmentId && botId
      ? botAttachmentMediaUrl(botId, item.attachmentId)
      : item.thumbnailUrl?.startsWith('opengit-media://path/')
        ? item.thumbnailUrl
        : null
  const [resolvedUrl, setResolvedUrl] = useState<string | null>(directUrl)

  useEffect(() => {
    if (directUrl) {
      setResolvedUrl(directUrl)
      return
    }
    if (!botId || item.attachmentId || !item.path) {
      setResolvedUrl(null)
      return
    }
    let active = true
    void api.bots
      .getAttachmentMediaUrl(botId, { path: item.path })
      .then((url) => {
        if (active) setResolvedUrl(url)
      })
      .catch(() => {
        if (active) setResolvedUrl(null)
      })
    return () => {
      active = false
    }
  }, [directUrl, botId, item.attachmentId, item.path])

  return directUrl ?? resolvedUrl
}

function ImageAttachmentTile({
  item,
  botId,
  previewItems,
  previewIndex,
  onPreviewImage,
}: {
  item: AgentAttachmentInfo
  botId?: string
  previewItems: ImagePreviewItem[]
  previewIndex?: number
  onPreviewImage?: (items: ImagePreviewItem[], activeIndex: number) => void
}) {
  const resolvedMediaUrl = useResolvedMediaUrl(item, botId)
  const thumbSrc =
    item.thumbnailUrl ??
    (botId && item.attachmentId ? botAttachmentThumbnailUrl(botId, item.attachmentId) : undefined) ??
    item.image ??
    resolvedMediaUrl ??
    undefined
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    setFailed(false)
  }, [thumbSrc])

  if (!thumbSrc || failed) {
    return (
      <span
        className="og-chat__chip og-chat__chip--unavailable"
        data-testid="chat-attachment-unavailable"
        data-attachment-id={item.attachmentId ?? ''}
        data-stored={item.stored === false ? 'false' : 'true'}
        title={item.detail ?? item.path ?? item.name}
      >
        <ImageIcon className="og-btn__icon" aria-hidden />
        <span className="og-chat__chip-name">{item.name}</span>
      </span>
    )
  }

  if (onPreviewImage) {
    return (
      <button
        type="button"
        className="og-chat__attachment-image-btn"
        aria-label={`Preview ${item.name}`}
        data-tip={`Preview ${item.name}`}
        data-testid="chat-message-image-preview"
        data-attachment-id={item.attachmentId ?? ''}
        data-stored={item.stored === false ? 'false' : 'true'}
        onClick={() => {
          if (previewIndex !== undefined) {
            onPreviewImage(previewItems, previewIndex)
          } else {
            onPreviewImage(
              [{ key: item.path ?? item.name, name: item.name, src: thumbSrc, detail: item.path ?? item.detail }],
              0,
            )
          }
        }}
      >
        <img
          className="og-chat__attachment-image"
          src={thumbSrc}
          alt={item.name}
          loading="lazy"
          decoding="async"
          onError={() => setFailed(true)}
        />
        <span className="og-chat__attachment-image-badge" aria-hidden>
          <Maximize2 className="og-btn__icon" />
        </span>
      </button>
    )
  }

  return (
    <img
      className="og-chat__attachment-image"
      src={thumbSrc}
      alt={item.name}
      title={item.path ?? item.name}
      loading="lazy"
      decoding="async"
      onError={() => setFailed(true)}
    />
  )
}

function VideoAttachmentCard({
  item,
  botId,
  record,
  onInspectAttachment,
  onOpenFilePath,
}: {
  item: AgentAttachmentInfo
  botId?: string
  record?: BotAttachmentRecord
  onInspectAttachment?: (attachmentId: string) => void
  onOpenFilePath?: (filePath: string) => void
}) {
  const mediaUrl = useResolvedMediaUrl(item, botId)
  const storedThumbUrl =
    botId && item.attachmentId && (record?.thumbnailPath || item.thumbnailUrl)
      ? botAttachmentThumbnailUrl(botId, item.attachmentId)
      : null
  const [capturedPoster, setCapturedPoster] = useState<string | null>(null)
  const [posterFailed, setPosterFailed] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [playbackFailed, setPlaybackFailed] = useState(false)

  const posterSrc = !posterFailed ? (capturedPoster ?? storedThumbUrl) : null
  const durationLabel = formatMediaDuration(record?.mediaDurationMs ?? item.mediaDurationMs)

  // Lazily capture and persist a poster thumbnail for stored videos missing one.
  useEffect(() => {
    if (!botId || !item.attachmentId || !mediaUrl) return
    if (record?.thumbnailPath || capturedPoster) return
    const key = `${botId}:${item.attachmentId}`
    if (hasAttemptedPosterCapture(key)) return
    markAttemptedPosterCapture(key)
    let active = true
    void captureVideoPosterFrame(mediaUrl).then((captured) => {
      if (!active || !captured) return
      setCapturedPoster(captured.dataUrl)
      void api.bots
        .saveAttachmentThumbnail(botId, item.attachmentId!, {
          dataUrl: captured.dataUrl,
          mediaDurationMs: captured.mediaDurationMs,
          mediaWidth: captured.mediaWidth,
          mediaHeight: captured.mediaHeight,
        })
        .catch(() => undefined)
    })
    return () => {
      active = false
    }
  }, [botId, item.attachmentId, mediaUrl, record?.thumbnailPath, capturedPoster])

  const handleOpenMeta = () => {
    if (item.attachmentId && onInspectAttachment) onInspectAttachment(item.attachmentId)
    else if (item.path && onOpenFilePath) onOpenFilePath(item.path)
  }

  return (
    <div
      className="og-chat__media-card og-chat__media-card--video"
      data-testid="chat-attachment-video"
      data-attachment-id={item.attachmentId ?? ''}
      data-stored={item.stored === false ? 'false' : 'true'}
      title={item.detail ?? item.path ?? item.name}
    >
      {playing && mediaUrl && !playbackFailed ? (
        <video
          className="og-chat__video-player"
          controls
          autoPlay
          preload="metadata"
          src={mediaUrl}
          poster={posterSrc ?? undefined}
          data-testid="chat-attachment-video-player"
          onError={() => setPlaybackFailed(true)}
        />
      ) : (
        <button
          type="button"
          className="og-chat__video-poster-btn"
          aria-label={`Play ${item.name}`}
          data-testid="chat-attachment-video-play"
          disabled={!mediaUrl || playbackFailed}
          onClick={() => setPlaying(true)}
        >
          {posterSrc ? (
            <img
              className="og-chat__video-poster"
              src={posterSrc}
              alt={item.name}
              loading="lazy"
              decoding="async"
              data-testid="chat-attachment-video-thumb"
              onError={() => setPosterFailed(true)}
            />
          ) : (
            <span className="og-chat__video-placeholder" aria-hidden>
              <Film className="og-btn__icon" />
            </span>
          )}
          <span className="og-chat__video-play-badge" aria-hidden>
            <Play className="og-btn__icon" />
          </span>
          {durationLabel && (
            <span className="og-chat__media-duration" data-testid="chat-attachment-duration">
              {durationLabel}
            </span>
          )}
        </button>
      )}
      <div className="og-chat__media-footer">
        <button
          type="button"
          className="og-chat__media-name"
          onClick={handleOpenMeta}
          title={item.detail ?? item.path ?? item.name}
        >
          <Film className="og-btn__icon" aria-hidden />
          <span className="og-chat__chip-name">{item.name}</span>
        </button>
        {playbackFailed && <span className="og-chat__media-unavailable">Unavailable</span>}
      </div>
    </div>
  )
}

function AudioAttachmentCard({
  item,
  botId,
  record,
  onInspectAttachment,
  onOpenFilePath,
}: {
  item: AgentAttachmentInfo
  botId?: string
  record?: BotAttachmentRecord
  onInspectAttachment?: (attachmentId: string) => void
  onOpenFilePath?: (filePath: string) => void
}) {
  const mediaUrl = useResolvedMediaUrl(item, botId)
  const [playbackFailed, setPlaybackFailed] = useState(false)
  const durationSavedRef = useRef(false)
  const durationLabel = formatMediaDuration(record?.mediaDurationMs ?? item.mediaDurationMs)

  const handleLoadedMetadata = (event: React.SyntheticEvent<HTMLAudioElement>) => {
    const dur = event.currentTarget.duration
    if (
      !durationSavedRef.current &&
      botId &&
      item.attachmentId &&
      record?.mediaDurationMs == null &&
      Number.isFinite(dur) &&
      dur > 0
    ) {
      durationSavedRef.current = true
      void api.bots
        .saveAttachmentThumbnail(botId, item.attachmentId, { mediaDurationMs: Math.round(dur * 1000) })
        .catch(() => undefined)
    }
  }

  const handleOpenMeta = () => {
    if (item.attachmentId && onInspectAttachment) onInspectAttachment(item.attachmentId)
    else if (item.path && onOpenFilePath) onOpenFilePath(item.path)
  }

  return (
    <div
      className="og-chat__media-card og-chat__media-card--audio"
      data-testid="chat-attachment-audio"
      data-attachment-id={item.attachmentId ?? ''}
      data-stored={item.stored === false ? 'false' : 'true'}
      title={item.detail ?? item.path ?? item.name}
    >
      <div className="og-chat__media-footer">
        <button
          type="button"
          className="og-chat__media-name"
          onClick={handleOpenMeta}
          title={item.detail ?? item.path ?? item.name}
        >
          <Music className="og-btn__icon" aria-hidden />
          <span className="og-chat__chip-name">{item.name}</span>
        </button>
        {durationLabel && (
          <span className="og-chat__media-duration-inline" data-testid="chat-attachment-duration">
            {durationLabel}
          </span>
        )}
      </div>
      {mediaUrl && !playbackFailed ? (
        <audio
          className="og-chat__audio-player"
          controls
          preload="metadata"
          src={mediaUrl}
          data-testid="chat-attachment-audio-player"
          onLoadedMetadata={handleLoadedMetadata}
          onError={() => setPlaybackFailed(true)}
        />
      ) : (
        <span className="og-chat__media-unavailable">Audio unavailable</span>
      )}
    </div>
  )
}

/** The files, images, audio/video media, and git context labels a message was sent with. */
export function Attachments({
  items,
  botId,
  onPreviewImage,
  liveAttachmentIds,
  deletedAttachmentIds,
  attachmentRecordsById,
  onInspectAttachment,
  onOpenFilePath,
}: {
  items: AgentAttachmentInfo[]
  /** Present in bot transcripts so stored attachments stream media/thumbnails over `opengit-media://`. */
  botId?: string
  onPreviewImage?: (items: ImagePreviewItem[], activeIndex: number) => void
  /** When supplied, attachments carrying `attachmentId` absent from this set render as deleted. */
  liveAttachmentIds?: ReadonlySet<string>
  /** Known deleted attachment IDs when the full attachment list has not been lazily loaded yet. */
  deletedAttachmentIds?: ReadonlySet<string>
  /** Optional map of stored bot attachment records for media metadata & thumbnail status. */
  attachmentRecordsById?: ReadonlyMap<string, BotAttachmentRecord>
  /** When supplied, clicking a live non-image attachment chip opens its inspector. */
  onInspectAttachment?: (attachmentId: string) => void
  /** When supplied, clicking a path-only (`store: false`) chip opens the file on disk. */
  onOpenFilePath?: (filePath: string) => void
}) {
  const isDeleted = (item: AgentAttachmentInfo) =>
    Boolean(
      item.attachmentId &&
        ((liveAttachmentIds !== undefined && !liveAttachmentIds.has(item.attachmentId)) ||
          deletedAttachmentIds?.has(item.attachmentId)),
    )

  const isImageItem = (item: AgentAttachmentInfo) =>
    !item.kind && (Boolean(item.image) || item.attachmentKind === 'image')

  const previewItems: ImagePreviewItem[] = []
  const previewIndexByItemIndex = new Map<number, number>()
  items.forEach((item, index) => {
    if (isImageItem(item) && !isDeleted(item)) {
      const fullSrc =
        (botId && item.attachmentId ? botAttachmentMediaUrl(botId, item.attachmentId) : undefined) ??
        item.image ??
        item.thumbnailUrl
      if (fullSrc) {
        previewIndexByItemIndex.set(index, previewItems.length)
        previewItems.push({
          key: `${index}:${item.attachmentId ?? item.name}`,
          name: item.name,
          src: fullSrc,
          detail: item.path ?? item.detail,
        })
      }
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
        const record = item.attachmentId ? attachmentRecordsById?.get(item.attachmentId) : undefined
        if (isImageItem(item)) {
          return (
            <ImageAttachmentTile
              key={index}
              item={item}
              botId={botId}
              previewItems={previewItems}
              previewIndex={previewIndexByItemIndex.get(index)}
              onPreviewImage={onPreviewImage}
            />
          )
        }
        if (item.attachmentKind === 'video' && botId) {
          return (
            <VideoAttachmentCard
              key={index}
              item={item}
              botId={botId}
              record={record}
              onInspectAttachment={onInspectAttachment}
              onOpenFilePath={onOpenFilePath}
            />
          )
        }
        if (item.attachmentKind === 'audio' && botId) {
          return (
            <AudioAttachmentCard
              key={index}
              item={item}
              botId={botId}
              record={record}
              onInspectAttachment={onInspectAttachment}
              onOpenFilePath={onOpenFilePath}
            />
          )
        }
        if (item.attachmentId && onInspectAttachment) {
          return (
            <button
              key={index}
              type="button"
              className="og-chat__chip og-chat__chip--previewable og-chat__chip--button"
              data-testid="chat-attachment-chip"
              data-attachment-id={item.attachmentId}
              data-stored="true"
              title={item.detail ?? item.path ?? item.name}
              onClick={() => onInspectAttachment(item.attachmentId!)}
            >
              <FileText className="og-btn__icon" aria-hidden />
              <span className="og-chat__chip-name">{item.name}</span>
            </button>
          )
        }
        if (item.path && onOpenFilePath) {
          return (
            <button
              key={index}
              type="button"
              className="og-chat__chip og-chat__chip--previewable og-chat__chip--button"
              data-testid="chat-attachment-chip"
              data-stored={item.stored === false ? 'false' : 'true'}
              title={item.detail ?? item.path ?? item.name}
              onClick={() => onOpenFilePath(item.path!)}
            >
              <FileText className="og-btn__icon" aria-hidden />
              <span className="og-chat__chip-name">{item.name}</span>
            </button>
          )
        }
        return (
          <span
            key={index}
            className="og-chat__chip"
            data-testid="chat-attachment-chip"
            data-stored={item.stored === false ? 'false' : 'true'}
            title={item.detail ?? item.path ?? item.name}
          >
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

  // Measure in useEffect (not useLayoutEffect) so mounting tool/approval rows inside
  // a virtualized transcript never forces synchronous browser layout before the parent
  // virtualizer's useLayoutEffect applies updated spacer heights (which would temporarily
  // shrink scrollHeight and clamp scrollTop upward).
  useEffect(() => {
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

/** Collapsible tool-call chip with status, full call text, output, timer, copy/full-view actions, and optional inline approval buttons. */
export function ToolItem({
  item: rawItem,
  actorLabel,
  onAnswer,
  readOnly = false,
  cachedToolOutput,
  onLoadToolOutput,
  enableToolInspection = false,
  testIdPrefix = 'chat',
}: {
  item: Extract<AgentTranscriptItem, { kind: 'tool' }>
  actorLabel?: string
  onAnswer?: (requestId: string, answer: AgentApproval) => Promise<void> | void
  readOnly?: boolean
  cachedToolOutput?: BotToolOutputDetail
  onLoadToolOutput?: (messageId: number) => Promise<BotToolOutputDetail | null>
  /** Enables bot tool inspection features (header/section copy, full-view modal, raw args, safety-cap/legacy notes). */
  enableToolInspection?: boolean
  testIdPrefix?: string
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
  const summaryRef = useRef<HTMLSpanElement>(null)
  const waiting = item.approval?.answer === 'pending'
  const running = item.status === 'running' && !waiting
  const Icon = waiting ? CircleHelp : item.status === 'running' ? LoaderCircle : item.status === 'error' ? CircleAlert : Wrench
  const parsedToolMessageId = (() => {
    if (!item.messageId) return null
    const num = Number(item.messageId)
    return Number.isInteger(num) && num > 0 ? num : null
  })()
  const needsFetch = toolItemNeedsDetailFetch(item, cachedToolOutput)
  const shouldFetchFull = Boolean((open || fullViewOpen) && needsFetch && parsedToolMessageId !== null && onLoadToolOutput)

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
        setLoadFullError(errorMessage(cause))
      })
    return () => {
      active = false
    }
  }, [shouldFetchFull, parsedToolMessageId, onLoadToolOutput, retrySeq])

  const resolved = resolveToolCallDetails(item, cachedToolOutput, {
    treatMissingAsLegacy: enableToolInspection && parsedToolMessageId !== null,
  })
  const fullCall = enableToolInspection
    ? resolved.inputText
    : toolCallDisplayText(
        cachedToolOutput !== undefined
          ? {
              ...item,
              ...(cachedToolOutput.input !== undefined ? { input: cachedToolOutput.input } : {}),
              ...(cachedToolOutput.output !== undefined ? { output: cachedToolOutput.output } : {}),
            }
          : item,
      )
  const resolvedOutput = resolved.outputText
  const headerSummary = toolSummaryPreview(item.summary)
  const overflowing = useIsOverflowing(summaryRef, headerSummary)
  const hasHiddenCallDetails = Boolean(
    fullCall &&
      (overflowing ||
        item.summary.includes('\n') ||
        (item.input !== undefined && item.input !== item.summary) ||
        resolved.hasRawArgs ||
        item.inputTruncated),
  )
  const isLongOrDetailed = Boolean(
    item.inputTruncated ||
      item.outputTruncated ||
      resolved.hasRawArgs ||
      resolved.inputStorageTruncated ||
      resolved.outputStorageTruncated ||
      overflowing ||
      fullCall.length > 140 ||
      fullCall.includes('\n') ||
      resolvedOutput.length > 140 ||
      resolvedOutput.includes('\n'),
  )
  const showCall = Boolean(
    (fullCall || (enableToolInspection && (resolved.isLegacyMissingRawArgs || item.inputTruncated || item.hasRawArgs))) &&
      (open || (waiting && hasHiddenCallDetails)),
  )
  const showOutput = open && Boolean(resolvedOutput || item.outputTruncated || (!enableToolInspection && (loadingFull || loadFullError)))
  const showTopFetchStatus = enableToolInspection && open && (loadingFull || Boolean(loadFullError)) && !cachedToolOutput
  const inputLabel = toolCallSectionLabel(item.name)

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
            toast('error', 'Could not load full tool details', 'Full tool details are no longer available.')
            return
          }
          detailToUse = fetched
        } catch (cause) {
          if (!mountedRef.current) return
          setCopyStates((prev) => ({ ...prev, [scope]: 'idle' }))
          toast('error', 'Could not load full tool details', errorMessage(cause))
          return
        }
      }

      const freshResolved = resolveToolCallDetails(item, detailToUse, {
        treatMissingAsLegacy: enableToolInspection && parsedToolMessageId !== null,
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
        toast('error', 'The tool call could not be copied', errorMessage(cause))
      }
    },
    [cachedToolOutput, copyStates, enableToolInspection, item, onLoadToolOutput, parsedToolMessageId],
  )

  const renderCopyIcon = (phase: ToolCopyPhase) => {
    if (phase === 'loading') return <LoaderCircle className="og-btn__icon og-chat__spin" aria-hidden />
    if (phase === 'copied') return <Check className="og-btn__icon" aria-hidden />
    return <Copy className="og-btn__icon" aria-hidden />
  }

  return (
    <div
      className={cx('og-chat__tool', `og-chat__tool--${item.status}`, running && 'og-chat__tool--active', waiting && 'og-chat__tool--waiting')}
      data-testid={`${testIdPrefix}-tool`}
    >
      <div className="og-chat__tool-header">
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
          {waiting && (readOnly || !onAnswer) && (
            <span className="og-chat__tool-answer og-chat__tool-answer--pending" data-testid={`${testIdPrefix}-approval-status`}>
              awaiting approval
            </span>
          )}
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
        {enableToolInspection && (
          <div className="og-chat__tool-head-actions">
            {isLongOrDetailed && (
              <button
                type="button"
                className="og-chat__tool-icon-btn"
                aria-label="Full view"
                data-tip="Full view"
                data-testid={`${testIdPrefix}-tool-head-fullview`}
                onClick={(event) => {
                  event.stopPropagation()
                  setFullViewOpen(true)
                }}
              >
                <Maximize2 className="og-btn__icon" aria-hidden />
              </button>
            )}
            <button
              type="button"
              className={cx('og-chat__tool-icon-btn', copyStates.all === 'copied' && 'og-chat__tool-icon-btn--done')}
              aria-label={
                copyStates.all === 'loading'
                  ? TOOL_DETAIL_LOADING_LABEL
                  : copyStates.all === 'copied'
                    ? 'Copied'
                    : 'Copy tool call'
              }
              data-tip={
                copyStates.all === 'loading'
                  ? TOOL_DETAIL_LOADING_LABEL
                  : copyStates.all === 'copied'
                    ? 'Copied'
                    : 'Copy tool call'
              }
              disabled={copyStates.all === 'loading'}
              data-testid={`${testIdPrefix}-tool-copy`}
              onClick={(event) => {
                event.stopPropagation()
                void handleCopy('all')
              }}
            >
              {renderCopyIcon(copyStates.all)}
            </button>
          </div>
        )}
      </div>
      {enableToolInspection && open && (fullCall || resolvedOutput || item.inputTruncated || item.outputTruncated || resolved.hasRawArgs) && (
        <div className="og-chat__tool-toolbar">
          <button
            type="button"
            className="og-chat__tool-fullview-btn"
            aria-label="Open full tool call view"
            data-testid={`${testIdPrefix}-tool-fullview`}
            onClick={() => setFullViewOpen(true)}
          >
            <Maximize2 className="og-btn__icon" aria-hidden />
            <span>Full view</span>
          </button>
        </div>
      )}
      {showTopFetchStatus && (
        <div className="og-chat__tool-fetch-banner">
          {loadingFull && !cachedToolOutput && (
            <div className="og-chat__tool-loading" data-testid={`${testIdPrefix}-tool-output-loading`}>
              <LoaderCircle className="og-btn__icon og-chat__spin" aria-hidden />
              <span>{TOOL_DETAIL_LOADING_LABEL}</span>
            </div>
          )}
          {loadFullError && !cachedToolOutput && (
            <div className="og-chat__tool-error" data-testid={`${testIdPrefix}-tool-output-error`}>
              <span>{loadFullError}</span>
              <Button
                size="sm"
                variant="ghost"
                data-testid={`${testIdPrefix}-tool-output-retry`}
                onClick={() => setRetrySeq((n) => n + 1)}
              >
                Retry
              </Button>
            </div>
          )}
        </div>
      )}
      {showCall && (
        <div className="og-chat__tool-section og-chat__tool-section--call">
          <div className="og-chat__tool-section-head">
            <div className="og-chat__tool-section-label">
              <span>{inputLabel}</span>
              {enableToolInspection && resolved.hasRawArgs && <span className="og-chat__tool-badge">JSON</span>}
            </div>
            {enableToolInspection && (
              <button
                type="button"
                className={cx('og-chat__tool-section-copy', copyStates.input === 'copied' && 'og-chat__tool-section-copy--done')}
                aria-label={
                  copyStates.input === 'copied'
                    ? `Copied ${inputLabel.toLowerCase()}`
                    : `Copy ${inputLabel.toLowerCase()}`
                }
                data-tip={copyStates.input === 'copied' ? 'Copied' : `Copy ${inputLabel.toLowerCase()}`}
                disabled={copyStates.input === 'loading'}
                data-testid={`${testIdPrefix}-tool-copy-input`}
                onClick={(event) => {
                  event.stopPropagation()
                  void handleCopy('input')
                }}
              >
                {renderCopyIcon(copyStates.input)}
              </button>
            )}
          </div>
          {enableToolInspection && !needsFetch && resolved.inputStorageTruncated && (
            <div className="og-chat__tool-note og-chat__tool-note--warning" data-testid={`${testIdPrefix}-tool-input-truncated`}>
              {formatToolSafetyCapNotice(resolved.inputText.length, resolved.inputTotalChars)}
            </div>
          )}
          {enableToolInspection && !needsFetch && !resolved.inputStorageTruncated && resolved.isLegacyMissingRawArgs && (
            <div className="og-chat__tool-note" data-testid={`${testIdPrefix}-tool-legacy-note`}>
              {LEGACY_TOOL_ARGS_UNAVAILABLE_NOTE}
            </div>
          )}
          <pre className="og-chat__tool-call selectable" data-testid={`${testIdPrefix}-tool-call`}>
            {fullCall}
          </pre>
        </div>
      )}
      {waiting && item.approval && !readOnly && onAnswer && (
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
          <div className="og-chat__tool-section-head">
            <div className="og-chat__tool-section-label">Output</div>
            {enableToolInspection && (
              <button
                type="button"
                className={cx('og-chat__tool-section-copy', copyStates.output === 'copied' && 'og-chat__tool-section-copy--done')}
                aria-label={copyStates.output === 'copied' ? 'Copied output' : 'Copy output'}
                data-tip={copyStates.output === 'copied' ? 'Copied' : 'Copy output'}
                disabled={copyStates.output === 'loading'}
                data-testid={`${testIdPrefix}-tool-copy-output`}
                onClick={(event) => {
                  event.stopPropagation()
                  void handleCopy('output')
                }}
              >
                {renderCopyIcon(copyStates.output)}
              </button>
            )}
          </div>
          {!enableToolInspection && loadingFull && !cachedToolOutput && (
            <div className="og-chat__tool-loading" data-testid={`${testIdPrefix}-tool-output-loading`}>
              <LoaderCircle className="og-btn__icon og-chat__spin" aria-hidden />
              <span>{TOOL_DETAIL_LOADING_LABEL}</span>
            </div>
          )}
          {!enableToolInspection && loadFullError && !cachedToolOutput && (
            <div className="og-chat__tool-error" data-testid={`${testIdPrefix}-tool-output-error`}>
              <span>{loadFullError}</span>
              <Button
                size="sm"
                variant="ghost"
                data-testid={`${testIdPrefix}-tool-output-retry`}
                onClick={() => setRetrySeq((n) => n + 1)}
              >
                Retry
              </Button>
            </div>
          )}
          {enableToolInspection && !needsFetch && resolved.outputStorageTruncated && (
            <div className="og-chat__tool-note og-chat__tool-note--warning" data-testid={`${testIdPrefix}-tool-output-truncated`}>
              {formatToolSafetyCapNotice(resolved.outputText.length, resolved.outputTotalChars)}
            </div>
          )}
          {resolvedOutput && (
            <pre className="og-chat__tool-output selectable" data-testid={`${testIdPrefix}-tool-output`}>
              {resolvedOutput}
            </pre>
          )}
        </div>
      )}
      {enableToolInspection && fullViewOpen && (
        <ToolDetailDialog
          item={item}
          resolved={resolved}
          actorLabel={actorLabel}
          loadingFull={loadingFull && !cachedToolOutput}
          needsFetch={needsFetch}
          loadFullError={!cachedToolOutput ? loadFullError : null}
          onRetryLoad={() => setRetrySeq((n) => n + 1)}
          copyStates={copyStates}
          onCopyAll={() => void handleCopy('all')}
          onCopyInput={() => void handleCopy('input')}
          onCopyOutput={() => void handleCopy('output')}
          onClose={() => setFullViewOpen(false)}
          variant="desktop"
          testIdPrefix={testIdPrefix}
        />
      )}
    </div>
  )
}

/** A call asked about before it has been reported as started. */
export function ApprovalItem({
  item,
  actorLabel,
  onAnswer,
  readOnly = false,
  testIdPrefix = 'chat',
}: {
  item: Extract<AgentTranscriptItem, { kind: 'approval' }>
  actorLabel?: string
  onAnswer?: (requestId: string, answer: AgentApproval) => Promise<void> | void
  readOnly?: boolean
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
        {pending && (readOnly || !onAnswer) && (
          <span className="og-chat__tool-answer og-chat__tool-answer--pending" data-testid={`${testIdPrefix}-approval-status`}>
            awaiting approval
          </span>
        )}
      </button>
      {showCall && (
        <div className="og-chat__tool-section og-chat__tool-section--call">
          <div className="og-chat__tool-section-label">{toolCallSectionLabel(item.tool)}</div>
          <pre className="og-chat__tool-call selectable" data-testid={`${testIdPrefix}-tool-call`}>
            {fullCall}
          </pre>
        </div>
      )}
      {pending && !readOnly && onAnswer && (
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
