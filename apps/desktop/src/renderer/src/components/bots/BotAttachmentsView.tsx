/**
 * Per-bot durable attachment store management panel inside the Bots pane.
 * Lists stored attachments with total size, extraction status, image and video
 * thumbnails, inline audio/video playback, inline extracted text / image
 * description inspection, jump-to-message (including multi-message references),
 * reveal/open actions, and confirmed hard delete.
 */
import { useEffect, useState } from 'react'
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileText,
  Film,
  FolderOpen,
  Image as ImageIcon,
  MessageSquare,
  Music,
  Paperclip,
  Play,
  Square,
  Trash2,
} from 'lucide-react'
import {
  botAttachmentMediaUrl,
  botAttachmentThumbnailUrl,
  formatAttachmentBytes,
  formatBotMessageTime,
  formatMediaDuration,
  type BotAttachmentRecord,
  type BotSummary,
} from '@shared/bots'
import { api } from '@renderer/api/client'
import { useBots } from '@renderer/state/botStore'
import { Button, IconButton } from '@renderer/ui/Button'
import type { ImagePreviewItem } from '@renderer/ui/ImagePreviewModal'
import { EmptyState } from '@renderer/ui/Misc'
import {
  captureVideoPosterFrame,
  hasAttemptedPosterCapture,
  markAttemptedPosterCapture,
} from '@renderer/components/chat/videoThumbnailCapture'
import { cx } from '@renderer/util/cx'
import { confirmDeleteAttachment } from './botDialogs'

function statusLabel(record: BotAttachmentRecord): string {
  switch (record.extractionStatus) {
    case 'pending':
      return 'Pending'
    case 'extracting':
      return 'Extracting…'
    case 'done':
      return record.kind === 'image' ? 'Described' : 'Extracted'
    case 'failed':
      return 'Extraction failed'
    case 'unavailable':
      return 'Extractor unavailable'
    case 'skipped':
      return record.kind === 'video' || record.kind === 'audio' ? 'Metadata only' : 'Skipped'
  }
}

function AttachmentKindIcon({ kind }: { kind: BotAttachmentRecord['kind'] }) {
  switch (kind) {
    case 'image':
      return <ImageIcon className="og-btn__icon" aria-hidden />
    case 'video':
      return <Film className="og-btn__icon" aria-hidden />
    case 'audio':
      return <Music className="og-btn__icon" aria-hidden />
    default:
      return <FileText className="og-btn__icon" aria-hidden />
  }
}

const EMPTY_ATTACHMENTS: BotAttachmentRecord[] = []

export function AttachmentRow({
  botId,
  record,
  skillName,
  onJumpToMessage,
  onPreviewImage,
}: {
  botId: string
  record: BotAttachmentRecord
  skillName?: string | null
  onJumpToMessage: (messageId: number) => void
  onPreviewImage: (item: ImagePreviewItem) => void
}) {
  const mediaUrl = botAttachmentMediaUrl(botId, record.id)
  const protocolThumbUrl = botAttachmentThumbnailUrl(botId, record.id)
  const [thumbFailed, setThumbFailed] = useState(false)
  const [capturedPoster, setCapturedPoster] = useState<string | null>(null)
  const [playingMedia, setPlayingMedia] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [loadedText, setLoadedText] = useState<string | null>(null)
  const [loadingText, setLoadingText] = useState(false)

  useEffect(() => {
    setThumbFailed(false)
    setCapturedPoster(null)
    setPlayingMedia(false)
  }, [botId, record.id, record.thumbnailPath])

  // Lazily capture and persist a poster frame for videos missing a persisted thumbnail.
  useEffect(() => {
    if (record.kind !== 'video') return
    if (record.thumbnailPath || capturedPoster) return
    const key = `${botId}:${record.id}`
    if (hasAttemptedPosterCapture(key)) return
    markAttemptedPosterCapture(key)
    let active = true
    void captureVideoPosterFrame(mediaUrl).then((captured) => {
      if (!active || !captured) return
      setCapturedPoster(captured.dataUrl)
      void api.bots
        .saveAttachmentThumbnail(botId, record.id, {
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
  }, [botId, record.id, record.kind, record.thumbnailPath, capturedPoster, mediaUrl])

  const inlineText = record.kind === 'image' ? record.imageDescription : record.extractedText
  const inspectedText = loadedText ?? inlineText
  const hasInspectable =
    record.kind === 'image'
      ? Boolean(record.hasImageDescription ?? record.imageDescription.trim())
      : Boolean(record.hasExtractedText ?? record.extractedText.trim())

  useEffect(() => {
    setLoadedText(null)
  }, [botId, record.id, record.extractionStatus])

  useEffect(() => {
    if (!expanded || !hasInspectable || inlineText.trim() || loadedText !== null) return
    let active = true
    setLoadingText(true)
    void api.bots
      .getAttachment(botId, record.id)
      .then((full) => {
        if (!active) return
        if (full) {
          setLoadedText(record.kind === 'image' ? full.imageDescription : full.extractedText)
        } else {
          setLoadedText('')
        }
      })
      .catch(() => {
        if (active) setLoadedText('')
      })
      .finally(() => {
        if (active) setLoadingText(false)
      })
    return () => {
      active = false
    }
  }, [botId, record.id, record.kind, record.extractionStatus, expanded, hasInspectable, inlineText, loadedText])

  const toggleInspect = () => {
    setExpanded((prev) => !prev)
  }

  const durationLabel = formatMediaDuration(record.mediaDurationMs)
  const messageIds =
    record.messageIds && record.messageIds.length > 0
      ? record.messageIds
      : record.messageId !== null
        ? [record.messageId]
        : []
  const videoPosterSrc = !thumbFailed ? (capturedPoster ?? (record.thumbnailPath ? protocolThumbUrl : null)) : null
  const isPlayableMedia = record.kind === 'video' || record.kind === 'audio'

  return (
    <li
      className="og-bots__att-item"
      data-testid="bot-attachment-item"
      data-attachment-id={record.id}
      data-kind={record.kind}
    >
      <div className="og-bots__att-main">
        {record.kind === 'image' && !thumbFailed ? (
          <button
            type="button"
            className="og-bots__att-thumb-btn"
            aria-label={`Preview ${record.originalName}`}
            data-tip={`Preview ${record.originalName}`}
            data-testid="bot-attachment-preview-btn"
            onClick={() =>
              onPreviewImage({
                key: record.id,
                name: record.originalName,
                src: mediaUrl,
                detail: `${record.storedName} · ${formatAttachmentBytes(record.sizeBytes)}`,
              })
            }
          >
            <img
              className="og-bots__att-thumb"
              src={protocolThumbUrl}
              alt={record.originalName}
              loading="lazy"
              decoding="async"
              onError={() => setThumbFailed(true)}
            />
          </button>
        ) : record.kind === 'video' && videoPosterSrc ? (
          <button
            type="button"
            className="og-bots__att-thumb-btn og-bots__att-thumb-btn--video"
            aria-label={playingMedia ? `Stop ${record.originalName}` : `Play ${record.originalName}`}
            data-tip={playingMedia ? 'Hide video player' : `Play ${record.originalName}`}
            data-testid="bot-attachment-video-thumb"
            onClick={() => setPlayingMedia((prev) => !prev)}
          >
            <img
              className="og-bots__att-thumb"
              src={videoPosterSrc}
              alt={record.originalName}
              loading="lazy"
              decoding="async"
              onError={() => setThumbFailed(true)}
            />
            <span className="og-bots__att-thumb-play" aria-hidden>
              <Play className="og-btn__icon" />
            </span>
          </button>
        ) : (
          <span className="og-bots__att-icon" aria-hidden>
            <AttachmentKindIcon kind={record.kind} />
          </span>
        )}
        <div className="og-bots__att-meta">
          <div className="og-bots__att-name-row">
            <span className="og-bots__att-name" title={record.originalName}>
              {record.originalName}
            </span>
            {record.knowledgeId !== null && record.knowledgeId !== undefined && (
              <span
                className="og-bots__att-skill-badge"
                data-testid="bot-attachment-skill-badge"
                title={`Attached to skill ${skillName ?? `#${record.knowledgeId}`}`}
              >
                Skill: {skillName ?? `#${record.knowledgeId}`}
              </span>
            )}
            <span
              className={cx('og-bots__att-status', `og-bots__att-status--${record.extractionStatus}`)}
              data-testid="bot-attachment-status"
              data-status={record.extractionStatus}
              title={record.extractionError ?? statusLabel(record)}
            >
              {statusLabel(record)}
            </span>
          </div>
          <div className="og-bots__att-sub">
            <span className="og-bots__att-stored" title={record.storedPath}>
              {record.storedName}
            </span>
          </div>
          <div className="og-bots__att-sub">
            <span>{record.mimeType}</span>
            <span aria-hidden>·</span>
            <span>{formatAttachmentBytes(record.sizeBytes)}</span>
            {durationLabel && (
              <>
                <span aria-hidden>·</span>
                <span data-testid="bot-attachment-duration">{durationLabel}</span>
              </>
            )}
            {record.mediaWidth != null && record.mediaHeight != null && (
              <>
                <span aria-hidden>·</span>
                <span>
                  {record.mediaWidth}×{record.mediaHeight}
                </span>
              </>
            )}
            <span aria-hidden>·</span>
            <span>{formatBotMessageTime(record.createdAt)}</span>
          </div>
        </div>
      </div>

      {playingMedia && record.kind === 'video' && (
        <video
          className="og-bots__att-video-player"
          controls
          autoPlay
          preload="metadata"
          src={mediaUrl}
          poster={videoPosterSrc ?? undefined}
          data-testid="bot-attachment-video-player"
        />
      )}

      {playingMedia && record.kind === 'audio' && (
        <audio
          className="og-bots__att-audio-player"
          controls
          autoPlay
          preload="metadata"
          src={mediaUrl}
          data-testid="bot-attachment-audio-player"
          onLoadedMetadata={(event) => {
            const dur = event.currentTarget.duration
            if (record.mediaDurationMs == null && Number.isFinite(dur) && dur > 0) {
              void api.bots
                .saveAttachmentThumbnail(botId, record.id, { mediaDurationMs: Math.round(dur * 1000) })
                .catch(() => undefined)
            }
          }}
        />
      )}

      <div className="og-bots__att-actions">
        {hasInspectable && (
          <button
            type="button"
            className="og-bots__att-action"
            data-testid="bot-attachment-inspect-toggle"
            aria-expanded={expanded}
            onClick={toggleInspect}
          >
            {expanded ? <ChevronDown className="og-btn__icon" aria-hidden /> : <ChevronRight className="og-btn__icon" aria-hidden />}
            <span>{record.kind === 'image' ? 'Description' : 'Extracted text'}</span>
          </button>
        )}
        {isPlayableMedia && (
          <button
            type="button"
            className="og-bots__att-action"
            data-testid="bot-attachment-media-toggle"
            aria-pressed={playingMedia}
            onClick={() => setPlayingMedia((prev) => !prev)}
          >
            {playingMedia ? <Square className="og-btn__icon" aria-hidden /> : <Play className="og-btn__icon" aria-hidden />}
            <span>{playingMedia ? 'Hide player' : 'Play'}</span>
          </button>
        )}
        {messageIds.length === 1 && (
          <IconButton
            icon={MessageSquare}
            label="Jump to message"
            tip={`Jump to message #${messageIds[0]}`}
            size="sm"
            data-testid="bot-attachment-jump"
            onClick={() => onJumpToMessage(messageIds[0])}
          />
        )}
        {messageIds.length > 1 && (
          <div className="og-bots__att-jumps" data-testid="bot-attachment-jumps">
            {messageIds.map((msgId, idx) => (
              <button
                key={msgId}
                type="button"
                className="og-bots__att-jump-pill"
                title={`Jump to message #${msgId}`}
                data-testid={idx === 0 ? 'bot-attachment-jump' : 'bot-attachment-jump-extra'}
                data-message-id={String(msgId)}
                onClick={() => onJumpToMessage(msgId)}
              >
                <MessageSquare className="og-btn__icon" aria-hidden />
                <span>#{msgId}</span>
              </button>
            ))}
          </div>
        )}
        <IconButton
          icon={FolderOpen}
          label="Reveal in folder"
          tip={`Reveal stored file\n${record.storedPath}`}
          size="sm"
          onClick={() => void api.app.showItemInFolder(record.storedPath)}
        />
        <IconButton
          icon={ExternalLink}
          label="Open with default app"
          tip="Open with default app"
          size="sm"
          onClick={() => void api.app.openPath(record.storedPath)}
        />
        <IconButton
          icon={Trash2}
          label={`Delete ${record.originalName}`}
          tip="Delete attachment permanently"
          size="sm"
          data-testid="bot-attachment-delete"
          onClick={() => void confirmDeleteAttachment(botId, record)}
        />
      </div>

      {expanded && hasInspectable && (
        <pre className="og-bots__att-inspect selectable" data-testid="bot-attachment-inspect">
          {loadingText ? 'Loading…' : inspectedText || 'No content available.'}
        </pre>
      )}
    </li>
  )
}

export function BotAttachmentsView({
  bot,
  onBack,
  onJumpToMessage,
  onPreviewImage,
}: {
  bot: BotSummary
  onBack: () => void
  onJumpToMessage: (messageId: number) => void
  onPreviewImage: (item: ImagePreviewItem) => void
}) {
  const attachments = useBots((state) => state.attachmentsByBot[bot.id] ?? EMPTY_ATTACHMENTS)
  const loaded = useBots((state) => Boolean(state.attachmentsLoadedByBot[bot.id]))
  const loading = useBots((state) => Boolean(state.attachmentsLoadingByBot[bot.id]))
  const loadError = useBots((state) => state.attachmentsErrorByBot[bot.id] ?? null)
  const knowledge = useBots((state) => state.knowledgeByBot[bot.id])
  const knowledgeLoaded = useBots((state) => Boolean(state.knowledgeLoadedByBot[bot.id]))
  const skillNameById = new Map(
    (knowledge ?? []).filter((item) => item.kind === 'skill' && item.name).map((item) => [item.id, item.name!]),
  )

  useEffect(() => {
    void useBots.getState().loadBotAttachments(bot.id)
  }, [bot.id])

  const needsSkillNames = attachments.some((item) => item.knowledgeId !== null && item.knowledgeId !== undefined)
  useEffect(() => {
    if (needsSkillNames && !knowledgeLoaded) {
      void useBots.getState().loadBotKnowledge(bot.id)
    }
  }, [bot.id, needsSkillNames, knowledgeLoaded])

  const totalSizeBytes = attachments.reduce((sum, item) => sum + item.sizeBytes, 0)

  return (
    <div className="og-bots__att-view" data-testid="bot-attachments-view">
      <div className="og-bots__att-header">
        <button
          type="button"
          className="og-bots__att-back"
          data-testid="bot-attachments-back"
          onClick={onBack}
        >
          <ArrowLeft className="og-btn__icon" aria-hidden />
          <span>Back to chat</span>
        </button>
        <div className="og-bots__att-summary">
          <Paperclip className="og-btn__icon" aria-hidden />
          <span>
            {attachments.length} {attachments.length === 1 ? 'attachment' : 'attachments'}
          </span>
          <span aria-hidden>·</span>
          <span data-testid="bot-attachments-total-size">{formatAttachmentBytes(totalSizeBytes)}</span>
        </div>
      </div>

      <div className="og-bots__att-body">
        {!loaded && loadError ? (
          <EmptyState
            title="Could not load attachments"
            actions={
              <Button
                size="sm"
                data-testid="bot-attachments-retry"
                onClick={() => void useBots.getState().loadBotAttachments(bot.id, { force: true })}
              >
                Retry
              </Button>
            }
          >
            <span data-testid="bot-attachments-error">{loadError}</span>
          </EmptyState>
        ) : !loaded || (loading && attachments.length === 0) ? (
          <EmptyState title="Loading attachments…" />
        ) : attachments.length === 0 ? (
          <EmptyState title="No attachments yet">
            Images, videos, audio, and documents sent to or by {bot.name} (or saved with its tools) appear here.
          </EmptyState>
        ) : (
          <ul className="og-bots__att-list" data-testid="bot-attachments-list">
            {attachments.map((record) => (
              <AttachmentRow
                key={record.id}
                botId={bot.id}
                record={record}
                skillName={record.knowledgeId != null ? skillNameById.get(record.knowledgeId) ?? null : null}
                onJumpToMessage={onJumpToMessage}
                onPreviewImage={onPreviewImage}
              />
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
