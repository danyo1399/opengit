/**
 * Per-bot durable attachment store management panel inside the Bots pane.
 * Lists stored attachments with total size, extraction status, image thumbnails,
 * inline extracted text / image description inspection, jump-to-message,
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
  Trash2,
} from 'lucide-react'
import {
  formatAttachmentBytes,
  formatBotMessageTime,
  type BotAttachmentRecord,
  type BotSummary,
} from '@shared/bots'
import { api } from '@renderer/api/client'
import { useBots } from '@renderer/state/botStore'
import { IconButton } from '@renderer/ui/Button'
import type { ImagePreviewItem } from '@renderer/ui/ImagePreviewModal'
import { EmptyState } from '@renderer/ui/Misc'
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

function AttachmentRow({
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
  const [thumb, setThumb] = useState<string | null>(null)
  const [expanded, setExpanded] = useState(false)
  const [loadedText, setLoadedText] = useState<string | null>(null)
  const [loadingText, setLoadingText] = useState(false)

  useEffect(() => {
    if (record.kind !== 'image') {
      setThumb(null)
      return
    }
    let active = true
    void api.app
      .readImage(record.storedPath)
      .then((src) => {
        if (active) setThumb(src)
      })
      .catch(() => {
        if (active) setThumb(null)
      })
    return () => {
      active = false
    }
  }, [record.kind, record.storedPath])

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

  return (
    <li
      className="og-bots__att-item"
      data-testid="bot-attachment-item"
      data-attachment-id={record.id}
      data-kind={record.kind}
    >
      <div className="og-bots__att-main">
        {record.kind === 'image' && thumb ? (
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
                src: thumb,
                detail: `${record.storedName} · ${formatAttachmentBytes(record.sizeBytes)}`,
              })
            }
          >
            <img className="og-bots__att-thumb" src={thumb} alt={record.originalName} />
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
            <span aria-hidden>·</span>
            <span>{formatBotMessageTime(record.createdAt)}</span>
          </div>
        </div>
      </div>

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
        {record.messageId !== null && (
          <IconButton
            icon={MessageSquare}
            label="Jump to message"
            tip={`Jump to message #${record.messageId}`}
            size="sm"
            data-testid="bot-attachment-jump"
            onClick={() => onJumpToMessage(record.messageId!)}
          />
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
  const knowledge = useBots((state) => state.knowledgeByBot[bot.id])
  const skillNameById = new Map(
    (knowledge ?? []).filter((item) => item.kind === 'skill' && item.name).map((item) => [item.id, item.name!]),
  )

  useEffect(() => {
    void useBots.getState().loadBotAttachments(bot.id)
  }, [bot.id])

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
        {!loaded ? (
          <EmptyState title="Loading attachments…" />
        ) : attachments.length === 0 ? (
          <EmptyState title="No attachments yet">
            Images, videos, and documents sent to {bot.name} (or saved with its tools) appear here.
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
