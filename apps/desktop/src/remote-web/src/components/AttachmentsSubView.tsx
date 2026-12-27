/**
 * Per-bot Attachments subview for the Remote Web client.
 * Lists stored attachment metadata (no local paths), image previews via
 * authenticated endpoints, authenticated file downloads, extracted text /
 * image description inspection, jump-to-message, and confirmed delete.
 */
import { useEffect, useState } from 'react'
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Download,
  FileText,
  Film,
  Image as ImageIcon,
  MessageSquare,
  Music,
  Paperclip,
  Trash2,
} from 'lucide-react'
import { formatAttachmentBytes, formatBotMessageTime } from '@shared/bots'
import {
  remoteWebAttachmentContentUrl,
  remoteWebAttachmentThumbnailUrl,
  type RemoteWebAttachmentRecord,
  type RemoteWebBotSummary,
} from '@shared/remoteWeb'
import { cx } from '@renderer/util/cx'
import { remoteApi } from '../api'
import { useRemoteBots } from '../store'
import type { RemoteImagePreviewItem } from './TranscriptView'

const EMPTY_ATTACHMENTS: RemoteWebAttachmentRecord[] = []

function statusLabel(record: RemoteWebAttachmentRecord): string {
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

function AttachmentKindIcon({ kind }: { kind: RemoteWebAttachmentRecord['kind'] }) {
  switch (kind) {
    case 'image':
      return <ImageIcon className="rw-icon" aria-hidden />
    case 'video':
      return <Film className="rw-icon" aria-hidden />
    case 'audio':
      return <Music className="rw-icon" aria-hidden />
    default:
      return <FileText className="rw-icon" aria-hidden />
  }
}

function AttachmentRow({
  botId,
  record,
  skillName,
  onJumpToMessage,
  onPreviewImage,
  onRequestDelete,
}: {
  botId: string
  record: RemoteWebAttachmentRecord
  skillName?: string | null
  onJumpToMessage: (messageId: number) => void
  onPreviewImage: (item: RemoteImagePreviewItem) => void
  onRequestDelete: (record: RemoteWebAttachmentRecord) => void
}) {
  const [expanded, setExpanded] = useState(false)
  const [loadedText, setLoadedText] = useState<string | null>(null)
  const [loadingText, setLoadingText] = useState(false)

  const previewUrl = record.kind === 'image' ? remoteWebAttachmentContentUrl(botId, record.id) : null
  const thumbUrl = record.kind === 'image' ? remoteWebAttachmentThumbnailUrl(botId, record.id) : null
  const downloadUrl = remoteWebAttachmentContentUrl(botId, record.id, true)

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
    void remoteApi
      .getAttachment(botId, record.id)
      .then((full) => {
        if (!active) return
        setLoadedText(record.kind === 'image' ? full.imageDescription : full.extractedText)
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
  }, [botId, record.id, record.kind, expanded, hasInspectable, inlineText, loadedText])

  return (
    <li
      className="rw-att-item"
      data-testid="bot-attachment-item"
      data-attachment-id={record.id}
      data-kind={record.kind}
    >
      <div className="rw-att-item__main">
        {previewUrl ? (
          <button
            type="button"
            className="rw-att-thumb-btn"
            aria-label={`Preview ${record.originalName}`}
            data-testid="bot-attachment-preview-btn"
            onClick={() =>
              onPreviewImage({
                key: record.id,
                name: record.originalName,
                src: previewUrl,
                downloadUrl,
                detail: `${record.storedName} · ${formatAttachmentBytes(record.sizeBytes)}`,
              })
            }
          >
            <img
              className="rw-att-thumb"
              src={thumbUrl ?? previewUrl}
              alt={record.originalName}
              loading="lazy"
              decoding="async"
            />
          </button>
        ) : (
          <span className="rw-att-icon" aria-hidden>
            <AttachmentKindIcon kind={record.kind} />
          </span>
        )}
        <div className="rw-att-item__meta">
          <div className="rw-att-item__name-row">
            <span className="rw-att-item__name">{record.originalName}</span>
            {record.knowledgeId !== null && record.knowledgeId !== undefined && (
              <span className="rw-pill rw-pill--skill" data-testid="bot-attachment-skill-badge">
                Skill: {skillName ?? `#${record.knowledgeId}`}
              </span>
            )}
            <span
              className={cx('rw-pill', `rw-pill--${record.extractionStatus}`)}
              data-testid="bot-attachment-status"
              data-status={record.extractionStatus}
            >
              {statusLabel(record)}
            </span>
          </div>
          <div className="rw-att-item__sub">
            <span>{record.storedName}</span>
          </div>
          <div className="rw-att-item__sub">
            <span>{record.mimeType}</span>
            <span aria-hidden>·</span>
            <span>{formatAttachmentBytes(record.sizeBytes)}</span>
            <span aria-hidden>·</span>
            <span>{formatBotMessageTime(record.createdAt)}</span>
          </div>
        </div>
      </div>

      <div className="rw-att-item__actions">
        {hasInspectable && (
          <button
            type="button"
            className="rw-btn rw-btn--sm"
            data-testid="bot-attachment-inspect-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? <ChevronDown className="rw-icon" aria-hidden /> : <ChevronRight className="rw-icon" aria-hidden />}
            <span>{record.kind === 'image' ? 'Description' : 'Extracted text'}</span>
          </button>
        )}
        {record.messageId !== null && (
          <button
            type="button"
            className="rw-icon-btn"
            aria-label="Jump to message"
            title={`Jump to message #${record.messageId}`}
            data-testid="bot-attachment-jump"
            onClick={() => onJumpToMessage(record.messageId!)}
          >
            <MessageSquare className="rw-icon" aria-hidden />
          </button>
        )}
        <a
          className="rw-icon-btn"
          href={downloadUrl}
          download={record.originalName}
          aria-label={`Download ${record.originalName}`}
          title={`Download ${record.originalName}`}
          data-testid="bot-attachment-download"
        >
          <Download className="rw-icon" aria-hidden />
        </a>
        <button
          type="button"
          className="rw-icon-btn rw-icon-btn--danger"
          aria-label={`Delete ${record.originalName}`}
          title="Delete attachment"
          data-testid="bot-attachment-delete"
          onClick={() => onRequestDelete(record)}
        >
          <Trash2 className="rw-icon" aria-hidden />
        </button>
      </div>

      {expanded && hasInspectable && (
        <pre className="rw-att-inspect selectable" data-testid="bot-attachment-inspect">
          {loadingText ? 'Loading…' : inspectedText || 'No content available.'}
        </pre>
      )}
    </li>
  )
}

export function AttachmentsSubView({
  bot,
  onBack,
  onJumpToMessage,
  onPreviewImage,
  onRequestDelete,
}: {
  bot: RemoteWebBotSummary
  onBack: () => void
  onJumpToMessage: (messageId: number) => void
  onPreviewImage: (item: RemoteImagePreviewItem) => void
  onRequestDelete: (record: RemoteWebAttachmentRecord) => void
}) {
  const attachments = useRemoteBots((state) => state.attachmentsByBot[bot.id] ?? EMPTY_ATTACHMENTS)
  const loaded = useRemoteBots((state) => Boolean(state.attachmentsLoadedByBot[bot.id]))
  const loading = useRemoteBots((state) => Boolean(state.attachmentsLoadingByBot[bot.id]))
  const loadError = useRemoteBots((state) => state.attachmentsErrorByBot[bot.id] ?? null)
  const knowledge = useRemoteBots((state) => state.knowledgeByBot[bot.id])
  const knowledgeLoaded = useRemoteBots((state) => Boolean(state.knowledgeLoadedByBot[bot.id]))
  const knowledgeLoading = useRemoteBots((state) => Boolean(state.knowledgeLoadingByBot[bot.id]))
  const knowledgeError = useRemoteBots((state) => state.knowledgeErrorByBot[bot.id] ?? null)
  const loadBotAttachments = useRemoteBots((state) => state.loadBotAttachments)
  const loadBotKnowledge = useRemoteBots((state) => state.loadBotKnowledge)

  useEffect(() => {
    if (!loaded && !loading && !loadError) {
      void loadBotAttachments(bot.id)
    }
  }, [bot.id, loaded, loading, loadError, loadBotAttachments])

  const needsSkillNames = attachments.some((item) => item.knowledgeId !== null && item.knowledgeId !== undefined)
  useEffect(() => {
    if (needsSkillNames && !knowledgeLoaded && !knowledgeLoading && !knowledgeError) {
      void loadBotKnowledge(bot.id)
    }
  }, [bot.id, needsSkillNames, knowledgeLoaded, knowledgeLoading, knowledgeError, loadBotKnowledge])

  const skillNameById = new Map(
    (knowledge ?? []).filter((item) => item.kind === 'skill' && item.name).map((item) => [item.id, item.name!]),
  )
  const totalSizeBytes = attachments.reduce((sum, item) => sum + item.sizeBytes, 0)

  return (
    <div className="rw-subview" data-testid="bot-attachments-view">
      <div className="rw-subview__head">
        <button type="button" className="rw-btn rw-btn--ghost rw-btn--sm" data-testid="bot-attachments-back" onClick={onBack}>
          <ArrowLeft className="rw-icon" aria-hidden />
          <span>Back to chat</span>
        </button>
        <div className="rw-subview__meta">
          <Paperclip className="rw-icon" aria-hidden />
          <span>
            {attachments.length} {attachments.length === 1 ? 'attachment' : 'attachments'}
          </span>
          <span aria-hidden>·</span>
          <span data-testid="bot-attachments-total-size">{formatAttachmentBytes(totalSizeBytes)}</span>
        </div>
      </div>

      <div className="rw-subview__body">
        {!loaded && loadError ? (
          <div className="rw-empty rw-empty--error" data-testid="bot-attachments-error">
            <strong>Could not load attachments</strong>
            <p>{loadError}</p>
            <button
              type="button"
              className="rw-btn rw-btn--sm"
              data-testid="bot-attachments-retry"
              onClick={() => void loadBotAttachments(bot.id, { force: true })}
            >
              Retry
            </button>
          </div>
        ) : !loaded || (loading && attachments.length === 0) ? (
          <div className="rw-empty" data-testid="bot-attachments-loading">
            Loading attachments…
          </div>
        ) : attachments.length === 0 ? (
          <div className="rw-empty">
            <strong>No attachments yet</strong>
            <p>Images, videos, and documents sent to {bot.name} appear here.</p>
          </div>
        ) : (
          <ul className="rw-att-list" data-testid="bot-attachments-list">
            {attachments.map((record) => (
              <AttachmentRow
                key={record.id}
                botId={bot.id}
                record={record}
                skillName={record.knowledgeId != null ? (skillNameById.get(record.knowledgeId) ?? null) : null}
                onJumpToMessage={onJumpToMessage}
                onPreviewImage={onPreviewImage}
                onRequestDelete={onRequestDelete}
              />
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
