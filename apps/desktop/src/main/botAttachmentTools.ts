/**
 * Bot tools for reading, adding, and deleting durable bot attachments:
 * - `bot_read_attachment` (retrieval, unprompted): metadata + extracted text /
 *   image description; returns the image itself as an image tool-result when
 *   supported by the active model.
 * - `bot_attachment_add` (opengit-action, unprompted in full access, audited):
 *   copies a file into `<botHome>/attachments/` and triggers async extraction.
 * - `bot_attachment_delete` (opengit-action, unprompted in full access, audited):
 *   hard-deletes DB row + FTS row + stored file without touching message history.
 */
import { promises as fs } from 'node:fs'
import {
  BOT_ATTACHMENT_READ_DEFAULT_MAX_CHARS,
  formatAttachmentBytes,
  type BotAttachmentRecord,
} from '../shared/bots'
import type { BotsDb } from './botsDb'
import { addFileToBotAttachmentStore, hardDeleteBotAttachment } from './botAttachmentStore'
import { BotToolRegistry, type BotTool, type BotToolContext } from './botToolRegistry'

export const BOT_ATTACHMENT_TOOL_NAMES: readonly string[] = [
  'bot_read_attachment',
  'bot_attachment_add',
  'bot_attachment_delete',
]

function asRecord(args: unknown): Record<string, unknown> {
  return args && typeof args === 'object' ? (args as Record<string, unknown>) : {}
}

function optionalPositiveInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.floor(value)
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value.trim())
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed)
  }
  return undefined
}

const STANDARD_IMAGE_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
])

export interface CreateAttachmentBotToolsOptions {
  getDb: () => BotsDb
  getHomeDir: (botId?: string) => string
  /** Returns whether the active model accepts image inputs. */
  activeModelSupportsImages: (botId?: string) => boolean
  /** Optional converter/resizer returning an `ImageContent` block suitable for the model. */
  prepareImageForModel?: (filePath: string) => Promise<{ data: string; mimeType: string } | null>
  /** Optional lazy resolver for `prepareImageForModel` (preferred when session handle is assigned after registration). */
  getPrepareImageForModel?: (botId?: string) => ((filePath: string) => Promise<{ data: string; mimeType: string } | null>) | undefined
  /** Notified whenever an attachment is added or deleted so main broadcasts & extracts. */
  onAttachmentAdded?: (record: BotAttachmentRecord) => void
  onAttachmentDeleted?: (record: BotAttachmentRecord) => void
  now?: () => number
}

export function createAttachmentBotTools(options: CreateAttachmentBotToolsOptions): BotTool[] {
  const {
    getDb,
    getHomeDir,
    activeModelSupportsImages,
    prepareImageForModel,
    getPrepareImageForModel,
    onAttachmentAdded,
    onAttachmentDeleted,
    now,
  } = options

  const readAttachmentTool: BotTool = {
    name: 'bot_read_attachment',
    label: 'Read bot attachment',
    category: 'retrieval',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'Read metadata, extracted Markdown text, image description, or image bytes for a stored attachment',
    description:
      'Retrieve a stored attachment by its attachmentId (from the prompt manifest or bot_search_history). Returns full metadata, extracted Markdown text (for documents/text files), image description, and for images on vision-capable models returns the image itself so you can inspect it on demand.',
    parameters: {
      type: 'object',
      properties: {
        attachmentId: {
          type: 'string',
          description: 'The UUID attachmentId from the <attachments-manifest> block or bot_search_history.',
        },
        includeImage: {
          type: 'boolean',
          description: 'For image attachments, include the raw image content in the tool result (default true).',
        },
        maxChars: {
          type: 'integer',
          description: `Maximum characters of extracted text to return (default ${BOT_ATTACHMENT_READ_DEFAULT_MAX_CHARS}).`,
          minimum: 100,
          maximum: 200_000,
        },
      },
      required: ['attachmentId'],
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      return typeof params.attachmentId === 'string' ? params.attachmentId : ''
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const params = asRecord(args)
      const attachmentId = typeof params.attachmentId === 'string' ? params.attachmentId.trim() : ''
      if (!attachmentId) {
        return { text: 'Provide a non-empty attachmentId.', details: { found: false }, isError: true }
      }
      const record = getDb().getAttachment(ctx.botId, attachmentId)
      if (!record) {
        return {
          text: `Attachment "${attachmentId}" was not found in this bot’s attachment store (it may have been deleted).`,
          details: { found: false },
          isError: true,
        }
      }

      const rawMaxChars = optionalPositiveInt(params.maxChars) ?? BOT_ATTACHMENT_READ_DEFAULT_MAX_CHARS
      const maxChars = Math.max(100, Math.min(200_000, rawMaxChars))
      const includeImage = params.includeImage !== false
      const lines: string[] = [
        `Attachment ${record.id}`,
        `Name: ${record.originalName}`,
        `Stored name: ${record.storedName}`,
        `Stored path: ${record.storedPath}`,
        ...(record.originalPath ? [`Original path: ${record.originalPath}`] : []),
        `Kind: ${record.kind}`,
        `MIME type: ${record.mimeType}`,
        `Size: ${formatAttachmentBytes(record.sizeBytes)} (${record.sizeBytes} bytes)`,
        ...(record.messageId !== null ? [`Message ID: ${record.messageId}`] : []),
        ...(record.knowledgeId !== null && record.knowledgeId !== undefined ? [`Knowledge ID: ${record.knowledgeId}`] : []),
        `Added: ${new Date(record.createdAt).toISOString()}`,
        `Extraction status: ${record.extractionStatus}`,
        ...(record.extractionError ? [`Extraction note: ${record.extractionError}`] : []),
      ]

      const sections: string[] = [lines.join('\n')]
      if (record.imageDescription.trim()) {
        sections.push(`Image description:\n${record.imageDescription.trim()}`)
      }
      let extractedTruncated = false
      if (record.extractedText.trim()) {
        const raw = record.extractedText
        extractedTruncated = raw.length > maxChars
        const body = extractedTruncated ? `${raw.slice(0, maxChars)}\n… (truncated; ${raw.length - maxChars} more characters)` : raw
        sections.push(`Extracted text:\n${body}`)
      }

      let images: Array<{ type: 'image'; data: string; mimeType: string }> | undefined
      if (record.kind === 'image' && includeImage) {
        if (!activeModelSupportsImages(ctx.botId)) {
          sections.push('Note: Active model does not support image inputs; raw image omitted.')
        } else {
          let payload: { data: string; mimeType: string } | null = null
          const resizer = getPrepareImageForModel ? getPrepareImageForModel(ctx.botId) : prepareImageForModel
          if (resizer) {
            payload = await resizer(record.storedPath).catch(() => null)
          } else if (STANDARD_IMAGE_MIMES.has(record.mimeType.toLowerCase())) {
            const bytes = await fs.readFile(record.storedPath).catch(() => null)
            if (bytes) {
              payload = { data: bytes.toString('base64'), mimeType: record.mimeType.toLowerCase() }
            }
          }
          if (payload) {
            images = [{ type: 'image', data: payload.data, mimeType: payload.mimeType }]
          } else {
            sections.push('Note: Stored image file could not be read or converted for vision display.')
          }
        }
      }

      return {
        text: sections.join('\n\n'),
        ...(images ? { images } : {}),
        details: {
          found: true,
          attachment: {
            id: record.id,
            originalName: record.originalName,
            storedName: record.storedName,
            storedPath: record.storedPath,
            originalPath: record.originalPath,
            kind: record.kind,
            mimeType: record.mimeType,
            sizeBytes: record.sizeBytes,
            messageId: record.messageId,
            knowledgeId: record.knowledgeId ?? null,
            extractionStatus: record.extractionStatus,
            extractionError: record.extractionError,
            extractedTruncated,
            hasImageDescription: Boolean(record.imageDescription.trim()),
            hasExtractedText: Boolean(record.extractedText.trim()),
            imageIncluded: Boolean(images?.length),
            createdAt: record.createdAt,
          },
        },
      }
    },
  }

  const addAttachmentTool: BotTool = {
    name: 'bot_attachment_add',
    label: 'Add bot attachment',
    category: 'opengit-action',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Copy a file from disk into this bot’s durable, searchable attachment store',
    description:
      'Copy a file (e.g. reports, exports, screenshots, or other files you create) from an absolute path or a path relative to your home folder into this bot’s durable attachment store so the user can inspect and search it. Starts best-effort content extraction/indexing asynchronously.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Path to the file to copy into the attachment store.',
        },
        name: {
          type: 'string',
          description: 'Optional display filename override.',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      const name = typeof params.name === 'string' ? params.name.trim() : ''
      const filePath = typeof params.path === 'string' ? params.path.trim() : ''
      return name || filePath
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const params = asRecord(args)
      const sourcePath = typeof params.path === 'string' ? params.path.trim() : ''
      if (!sourcePath) {
        return { text: 'Provide a non-empty file path.', details: { added: false }, isError: true }
      }
      const displayName = typeof params.name === 'string' && params.name.trim() ? params.name.trim() : undefined
      const record = await addFileToBotAttachmentStore({
        botId: ctx.botId,
        homeDir: ctx.homeDir ?? getHomeDir(ctx.botId),
        sourcePath,
        displayName,
        messageId: null,
        store: getDb(),
        now,
      })
      onAttachmentAdded?.(record)
      return {
        text: `Added attachment "${record.originalName}" (attachmentId: ${record.id}, storedPath: ${record.storedPath}, kind: ${record.kind}, size: ${formatAttachmentBytes(record.sizeBytes)}).`,
        activityDetail: `${record.originalName} (${formatAttachmentBytes(record.sizeBytes)})`,
        details: {
          added: true,
          attachmentId: record.id,
          storedName: record.storedName,
          storedPath: record.storedPath,
          originalName: record.originalName,
          mimeType: record.mimeType,
          sizeBytes: record.sizeBytes,
          kind: record.kind,
          extractionStatus: record.extractionStatus,
        },
      }
    },
  }

  const deleteAttachmentTool: BotTool = {
    name: 'bot_attachment_delete',
    label: 'Delete bot attachment',
    category: 'opengit-action',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Permanently delete a stored attachment (DB row, search index, and stored file)',
    description:
      'Permanently hard-delete an attachment from this bot’s durable attachment store (removes the DB row, search index entry, and stored file on disk). Use only when an attachment should be permanently removed; message history stays intact with a deleted chip and deletions are audit-logged.',
    parameters: {
      type: 'object',
      properties: {
        attachmentId: {
          type: 'string',
          description: 'The UUID attachmentId to permanently delete.',
        },
      },
      required: ['attachmentId'],
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      return typeof params.attachmentId === 'string' ? params.attachmentId : ''
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const params = asRecord(args)
      const attachmentId = typeof params.attachmentId === 'string' ? params.attachmentId.trim() : ''
      if (!attachmentId) {
        return { text: 'Provide a non-empty attachmentId.', details: { deleted: false }, isError: true }
      }
      const deleted = await hardDeleteBotAttachment(getDb(), ctx.botId, attachmentId)
      if (!deleted) {
        return {
          text: `Attachment "${attachmentId}" was not found in this bot’s attachment store.`,
          details: { deleted: false },
          isError: true,
        }
      }
      onAttachmentDeleted?.(deleted)
      return {
        text: `Permanently deleted attachment "${deleted.originalName}" (attachmentId: ${deleted.id}). Originating message history remains intact.`,
        activityDetail: `Deleted ${deleted.originalName} (${deleted.id})`,
        details: {
          deleted: true,
          attachmentId: deleted.id,
          originalName: deleted.originalName,
          storedName: deleted.storedName,
        },
      }
    },
  }

  return [readAttachmentTool, addAttachmentTool, deleteAttachmentTool]
}

export function registerAttachmentBotTools(
  registry: BotToolRegistry,
  options: CreateAttachmentBotToolsOptions,
): void {
  registry.registerAll(createAttachmentBotTools(options))
}
