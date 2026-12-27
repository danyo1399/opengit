/**
 * Bot tools for reading, staging/attaching, adding, and deleting durable bot attachments:
 * - `bot_read_attachment` (retrieval, unprompted): metadata + extracted text /
 *   image description; returns the image itself as an image tool-result when
 *   supported by the active model.
 * - `bot_attach_files` (opengit-action, unprompted, mutating, audited):
 *   atomically validates and stages 1–20 attachments (`attachmentId` XOR `path`
 *   with optional `name` and `store` default `true`) for the current run's
 *   final assistant message.
 * - `bot_attachment_add` (opengit-action, unprompted, mutating, audited):
 *   copies a file into `<botHome>/attachments/` (with SHA-256 dedupe) and
 *   triggers async extraction.
 * - `bot_attachment_delete` (opengit-action, unprompted, mutating, audited):
 *   hard-deletes DB row + FTS row + stored file + thumbnail without touching
 *   message history.
 */
import { promises as fs } from 'node:fs'
import { toolSummary, type AgentAttachmentInfo } from '../shared/agentChat'
import {
  BOT_ATTACHMENT_READ_DEFAULT_MAX_CHARS,
  formatAttachmentBytes,
  formatMediaDuration,
  type BotAttachmentRecord,
} from '../shared/bots'
import { MAX_ATTACHMENTS } from './agentAttachments'
import type { BotsDb } from './botsDb'
import {
  buildAttachmentInfoForRecord,
  buildPathOnlyAttachmentInfo,
  hardDeleteBotAttachment,
  importFileToBotAttachmentStore,
  validateAndResolveBotAttachmentInputs,
} from './botAttachmentStore'
import { ensureImageThumbnail, type ImageThumbnailGenerator } from './botMedia'
import { BotToolRegistry, type BotTool, type BotToolContext } from './botToolRegistry'

export const BOT_ATTACHMENT_TOOL_NAMES: readonly string[] = [
  'bot_read_attachment',
  'bot_attach_files',
  'bot_attachment_add',
  'bot_attachment_delete',
]

export interface StagedBotAttachment {
  info: AgentAttachmentInfo
  /** Stored attachment ID (present for `attachmentId` refs and `store: true` path imports). */
  attachmentId?: string
  /** True only when this staging call inserted a brand-new row/file (deleted on run abort rollback). */
  newlyCreated: boolean
  /** True when a `store: true` import reused an existing record via content-hash dedupe. */
  reused?: boolean
  record?: BotAttachmentRecord
}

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
  /** Returns how many attachments are already staged for the bot's active run (for cumulative 20-file cap). */
  getStagedAttachmentCount?: (botId: string) => number
  /** Appends validated & prepared attachments to the bot's active run staging queue. */
  stageAttachments?: (botId: string, staged: StagedBotAttachment[]) => void
  /** Registers a path-only (`store: false`) media file in the scoped local media registry. */
  registerPathMedia?: (botId: string, filePath: string, mimeType: string) => string
  /** Optional image thumbnail generator override (used in unit tests). */
  thumbnailGenerator?: ImageThumbnailGenerator
  /** Notified whenever a new attachment is added or deleted so main broadcasts & extracts. */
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
    getStagedAttachmentCount,
    stageAttachments,
    registerPathMedia,
    thumbnailGenerator,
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
      const durationLabel = formatMediaDuration(record.mediaDurationMs)
      const msgIds = record.messageIds?.length
        ? record.messageIds
        : record.messageId !== null
          ? [record.messageId]
          : []
      const lines: string[] = [
        `Attachment ${record.id}`,
        `Name: ${record.originalName}`,
        `Stored name: ${record.storedName}`,
        `Stored path: ${record.storedPath}`,
        ...(record.originalPath ? [`Original path: ${record.originalPath}`] : []),
        `Kind: ${record.kind}`,
        `MIME type: ${record.mimeType}`,
        `Size: ${formatAttachmentBytes(record.sizeBytes)} (${record.sizeBytes} bytes)`,
        ...(durationLabel ? [`Duration: ${durationLabel}`] : []),
        ...(record.mediaWidth != null && record.mediaHeight != null
          ? [`Dimensions: ${record.mediaWidth}×${record.mediaHeight}`]
          : []),
        ...(msgIds.length === 1
          ? [`Message ID: ${msgIds[0]}`]
          : msgIds.length > 1
            ? [`Message IDs: ${msgIds.join(', ')}`]
            : []),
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
        const body = extractedTruncated
          ? `${raw.slice(0, maxChars)}\n… (truncated; ${raw.length - maxChars} more characters)`
          : raw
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
            ...(msgIds.length > 0 ? { messageIds: msgIds } : {}),
            knowledgeId: record.knowledgeId ?? null,
            mediaDurationMs: record.mediaDurationMs ?? null,
            mediaWidth: record.mediaWidth ?? null,
            mediaHeight: record.mediaHeight ?? null,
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

  const attachFilesTool: BotTool = {
    name: 'bot_attach_files',
    label: 'Attach files to message',
    category: 'opengit-action',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    workflowEligible: false,
    promptSnippet: 'Attach 1–20 stored or local files to your final assistant reply message',
    description:
      'Stage 1–20 attachments to be attached to your final assistant reply for the current run (multiple calls accumulate up to 20 per message; attachment-only replies are allowed). Each item must specify exactly one of attachmentId (reference an existing stored attachment without copying or duplicating — preferred when you already know the stored file) or path (absolute or relative to your home folder), plus optional name override and store boolean (default true copies into your durable Attachments store with SHA-256 dedupe; false attaches a path-only reference without adding to the Attachments list). All items validate atomically; if the run aborts before finalizing, newly imported staging files/records are rolled back while existing attachments remain untouched.',
    parameters: {
      type: 'object',
      properties: {
        attachments: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_ATTACHMENTS,
          description: '1–20 attachment items to stage for the final assistant message.',
          items: {
            type: 'object',
            properties: {
              attachmentId: {
                type: 'string',
                description: 'UUID of an existing stored attachment to reference without copying.',
              },
              path: {
                type: 'string',
                description: 'Absolute or bot-home-relative path to a local file.',
              },
              name: {
                type: 'string',
                description: 'Optional display filename override for this message.',
              },
              store: {
                type: 'boolean',
                description:
                  'For path attachments: true (default) copies into the durable Attachments store (with dedupe); false creates a path-only reference without adding to the Attachments list.',
              },
            },
            additionalProperties: false,
          },
        },
      },
      required: ['attachments'],
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('bot_attach_files', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { staged: false, aborted: true }, isError: true }
      const params = asRecord(args)
      const rawItems = Array.isArray(params.attachments) ? params.attachments : []
      const store = getDb()
      const homeDir = ctx.homeDir ?? getHomeDir(ctx.botId)
      const existingStagedCount = getStagedAttachmentCount?.(ctx.botId) ?? 0

      const validation = await validateAndResolveBotAttachmentInputs({
        callerBotId: ctx.botId,
        callerHomeDir: homeDir,
        store,
        items: rawItems,
        existingStagedCount,
        requireFileOnDiskForId: false,
      })
      if (!validation.ok) {
        return {
          text: validation.error,
          details: { staged: false, error: validation.error },
          isError: true,
        }
      }

      const staged: StagedBotAttachment[] = []
      const createdIds: string[] = []
      const createdFiles: string[] = []

      try {
        for (const item of validation.items) {
          if (item.mode === 'attachmentId' && item.sourceRecord) {
            let record = item.sourceRecord
            if (record.kind === 'image' && !record.thumbnailPath) {
              record =
                (await ensureImageThumbnail({
                  store,
                  botId: ctx.botId,
                  homeDir,
                  attachmentId: record.id,
                  generator: thumbnailGenerator,
                })) ?? record
            }
            const info = buildAttachmentInfoForRecord(record, {
              displayName: item.displayName,
              botId: ctx.botId,
            })
            staged.push({
              info,
              attachmentId: record.id,
              newlyCreated: false,
              reused: false,
              record,
            })
            continue
          }

          if (item.store) {
            const imported = await importFileToBotAttachmentStore({
              botId: ctx.botId,
              homeDir,
              sourcePath: item.sourcePath,
              displayName: item.displayName,
              messageId: null,
              store,
              dedupe: true,
              thumbnailGenerator,
              now,
            })
            if (!imported.reused) {
              createdIds.push(imported.record.id)
              createdFiles.push(...imported.createdFiles)
            }
            const info = buildAttachmentInfoForRecord(imported.record, {
              displayName: item.displayName,
              botId: ctx.botId,
            })
            staged.push({
              info,
              attachmentId: imported.record.id,
              newlyCreated: !imported.reused,
              reused: imported.reused,
              record: imported.record,
            })
            continue
          }

          // store: false -> path-only reference (never written to bot_attachments).
          const mediaUrl =
            item.kind === 'image' || item.kind === 'video' || item.kind === 'audio'
              ? registerPathMedia?.(ctx.botId, item.sourcePath, item.mimeType)
              : undefined
          const info = buildPathOnlyAttachmentInfo(
            {
              name: item.displayName,
              path: item.sourcePath,
              mimeType: item.mimeType,
              sizeBytes: item.sizeBytes,
              kind: item.kind,
            },
            { mediaUrl },
          )
          staged.push({
            info,
            newlyCreated: false,
          })
        }
      } catch (error) {
        // Atomic rollback of any rows/files written during this failed call.
        for (const id of createdIds) {
          try {
            store.deleteAttachment(ctx.botId, id)
          } catch {
            // Best-effort cleanup.
          }
        }
        for (const file of createdFiles) {
          await fs.rm(file, { force: true }).catch(() => undefined)
        }
        const message = error instanceof Error ? error.message : String(error)
        return {
          text: `Failed to stage attachments: ${message}`,
          details: { staged: false, error: message },
          isError: true,
        }
      }

      stageAttachments?.(ctx.botId, staged)
      const totalStaged = existingStagedCount + staged.length
      const names = staged.map((entry) => entry.info.name)
      const summaryLines = staged.map((entry) => {
        if (!entry.attachmentId) {
          return `- ${entry.info.name} (${entry.info.attachmentKind ?? 'file'}, path-only)`
        }
        const suffix = entry.newlyCreated ? 'imported' : entry.reused ? 'reused existing (deduped)' : 'existing reference'
        return `- ${entry.info.name} (${entry.info.attachmentKind ?? 'file'}, attachmentId: ${entry.attachmentId}, ${suffix})`
      })

      return {
        text: `Staged ${staged.length} ${staged.length === 1 ? 'attachment' : 'attachments'} for your final reply (${totalStaged} total staged):\n${summaryLines.join('\n')}`,
        activityDetail: `Staged ${staged.length} ${staged.length === 1 ? 'file' : 'files'}: ${names.join(', ')}`,
        details: {
          staged: true,
          count: staged.length,
          totalStaged,
          attachments: staged.map((entry) => ({
            name: entry.info.name,
            kind: entry.info.attachmentKind ?? 'file',
            stored: entry.info.stored !== false,
            ...(entry.attachmentId ? { attachmentId: entry.attachmentId } : {}),
            ...(entry.info.path ? { path: entry.info.path } : {}),
            newlyCreated: entry.newlyCreated,
            reused: Boolean(entry.reused),
          })),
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
      'Copy a file (e.g. reports, exports, screenshots, helper scripts, or other files you create) from an absolute path or a path relative to your home folder into this bot’s durable attachment store (deduplicated by SHA-256 content hash by default) so the user can inspect and search it. Unattached files created here can also be linked to a skill via add_skill(attachmentIds: [...]); when copying an existing message-owned attachment into an unattached entry for a skill, pass dedupe: false so a distinct unattached copy is created instead of reusing the message-owned record. Starts best-effort content extraction/indexing asynchronously.',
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
        dedupe: {
          type: 'boolean',
          description:
            'Optional SHA-256 content-hash deduplication flag (default true). Pass false to force creating a fresh unattached copy (for example, when copying a message-owned file to link to a skill via add_skill).',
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
      if (params.dedupe !== undefined && typeof params.dedupe !== 'boolean') {
        return { text: 'Invalid dedupe option: expected a boolean.', details: { added: false }, isError: true }
      }
      const dedupe = params.dedupe !== false
      const displayName = typeof params.name === 'string' && params.name.trim() ? params.name.trim() : undefined
      const imported = await importFileToBotAttachmentStore({
        botId: ctx.botId,
        homeDir: ctx.homeDir ?? getHomeDir(ctx.botId),
        sourcePath,
        displayName,
        messageId: null,
        store: getDb(),
        dedupe,
        thumbnailGenerator,
        now,
      })
      const record = imported.record
      if (!imported.reused) {
        onAttachmentAdded?.(record)
      }
      const reusedNote = imported.reused ? ' (reused existing duplicate)' : ''
      return {
        text: `Added attachment "${record.originalName}"${reusedNote} (attachmentId: ${record.id}, storedPath: ${record.storedPath}, kind: ${record.kind}, size: ${formatAttachmentBytes(record.sizeBytes)}).`,
        activityDetail: `${record.originalName} (${formatAttachmentBytes(record.sizeBytes)})${reusedNote}`,
        details: {
          added: true,
          reused: imported.reused,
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
      'Permanently hard-delete an attachment from this bot’s durable attachment store (removes the DB row, search index entry, stored file, and thumbnail on disk). Use only when an attachment should be permanently removed; message history stays intact with deleted chips across all referencing messages and deletions are audit-logged.',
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

  return [readAttachmentTool, attachFilesTool, addAttachmentTool, deleteAttachmentTool]
}

export function registerAttachmentBotTools(
  registry: BotToolRegistry,
  options: CreateAttachmentBotToolsOptions,
): void {
  registry.registerAll(createAttachmentBotTools(options))
}
