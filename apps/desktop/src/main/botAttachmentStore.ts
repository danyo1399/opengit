/**
 * Durable copy-on-attach storage for Bots: copies every attached file (or
 * pasted image blob) into `<botHome>/attachments/` under a unique storage name
 * (`<seq>-<shortid>-<sanitized-original>`), inserts `bot_attachments` metadata
 * + FTS rows, builds the plain-text `<attachments-manifest>` prompt block, and
 * preserves inline `<file>` content solely for small plain-text files.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { constants as fsConstants, promises as fs } from 'node:fs'
import path from 'node:path'
import {
  fileBlock,
  isGitContextAttachment,
  looksBinary,
  MAX_INLINE_FILE_BYTES,
  type AgentAttachment,
  type AgentAttachmentInfo,
} from '../shared/agentChat'
import {
  BOT_ATTACHMENTS_DIR_NAME,
  classifyAttachmentKind,
  formatAttachmentBytes,
  formatAttachmentStorageName,
  inferMimeTypeFromName,
  type BotAttachmentExtractionStatus,
  type BotAttachmentRecord,
  type BotKnowledgeItem,
  type BotKnowledgeKind,
} from '../shared/bots'
import { MAX_ATTACHMENTS } from './agentAttachments'
import type { PreparedAttachments } from './aiBackend'
import type { BotsDb } from './botsDb'

const MAX_IMAGE_BYTES = 50 * 1024 * 1024

export interface CopyAttachmentsResult {
  manifestText: string
  inlineText: string
  images: PreparedAttachments['images']
  shown: AgentAttachmentInfo[]
  records: BotAttachmentRecord[]
}

function initialExtractionStatus(kind: BotAttachmentRecord['kind']): BotAttachmentExtractionStatus {
  if (kind === 'video' || kind === 'audio') return 'skipped'
  return 'pending'
}

/** Escape XML attribute values inside `<attachments-manifest>`. */
function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** Build the durable plain-text manifest block included in the model prompt for every attachment. */
export function buildAttachmentsManifest(
  records: readonly BotAttachmentRecord[],
  omittedInlineImageIds?: ReadonlySet<string>,
): string {
  if (records.length === 0) return ''
  const lines: string[] = ['<attachments-manifest>']
  for (const record of records) {
    const attrs = [
      `id="${escapeAttr(record.id)}"`,
      `name="${escapeAttr(record.originalName)}"`,
      `kind="${record.kind}"`,
      `mime="${escapeAttr(record.mimeType)}"`,
      `size="${record.sizeBytes}"`,
      `sizeLabel="${escapeAttr(formatAttachmentBytes(record.sizeBytes))}"`,
      `storedPath="${escapeAttr(record.storedPath)}"`,
      ...(record.originalPath ? [`originalPath="${escapeAttr(record.originalPath)}"`] : []),
    ]
    const inlineOmitted = omittedInlineImageIds?.has(record.id) ?? false
    const hint =
      record.kind === 'image'
        ? inlineOmitted
          ? `Image could not be prepared inline; stored at storedPath (inspect metadata or retry with bot_read_attachment(attachmentId="${record.id}")).`
          : `Attached image (also sent inline when vision is supported; re-view anytime with bot_read_attachment(attachmentId="${record.id}")).`
        : record.kind === 'video' || record.kind === 'audio'
          ? `Metadata-only ${record.kind} attachment; inspect metadata with bot_read_attachment(attachmentId="${record.id}") or access the file at storedPath.`
          : record.kind === 'text'
            ? `Stored attachment; extracted content available via bot_read_attachment(attachmentId="${record.id}").`
            : `Extracted content available via bot_read_attachment(attachmentId="${record.id}").`
    lines.push(`- <attachment ${attrs.join(' ')}>${hint}</attachment>`)
  }
  lines.push('</attachments-manifest>')
  return `${lines.join('\n')}\n`
}

async function copyFileExclusively(
  attachmentsDir: string,
  store: BotsDb,
  botId: string,
  originalName: string,
  sourcePath: string,
): Promise<{ storedName: string; storedPath: string }> {
  for (let attempt = 0; attempt < 16; attempt++) {
    const seq = store.nextAttachmentSeq(botId)
    const shortId = randomBytes(4).toString('hex')
    const storedName = formatAttachmentStorageName(seq, shortId, originalName)
    const storedPath = path.join(attachmentsDir, storedName)
    try {
      await fs.copyFile(sourcePath, storedPath, fsConstants.COPYFILE_EXCL)
      return { storedName, storedPath }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') continue
      throw error
    }
  }
  throw new Error('Could not allocate a unique attachment storage filename.')
}

async function writeBufferExclusively(
  attachmentsDir: string,
  store: BotsDb,
  botId: string,
  originalName: string,
  bytes: Buffer,
): Promise<{ storedName: string; storedPath: string }> {
  for (let attempt = 0; attempt < 16; attempt++) {
    const seq = store.nextAttachmentSeq(botId)
    const shortId = randomBytes(4).toString('hex')
    const storedName = formatAttachmentStorageName(seq, shortId, originalName)
    const storedPath = path.join(attachmentsDir, storedName)
    try {
      await fs.writeFile(storedPath, bytes, { flag: 'wx' })
      return { storedName, storedPath }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') continue
      throw error
    }
  }
  throw new Error('Could not allocate a unique attachment storage filename.')
}

export interface AddFileToBotStoreOptions {
  botId: string
  homeDir: string
  sourcePath: string
  displayName?: string
  messageId?: number | null
  knowledgeId?: number | null
  store: BotsDb
  now?: () => number
}

/** Copy a single file from disk into `<botHome>/attachments/` and insert its DB + FTS row. */
export async function addFileToBotAttachmentStore(options: AddFileToBotStoreOptions): Promise<BotAttachmentRecord> {
  const { botId, homeDir, store } = options
  const resolved = path.isAbsolute(options.sourcePath)
    ? path.resolve(options.sourcePath)
    : path.resolve(homeDir, options.sourcePath)
  const info = await fs.stat(resolved).catch(() => null)
  if (!info) {
    throw new Error(`${resolved} could not be found.`)
  }
  if (!info.isFile()) {
    throw new Error(`${resolved} is not a file.`)
  }

  const originalName = (options.displayName?.trim() || path.basename(resolved)).replace(/[\\/]+/g, ' ').trim() || 'file'
  const resolvedMime = inferMimeTypeFromName(resolved)
  const mimeType = inferMimeTypeFromName(originalName, resolvedMime)
  const kindFromName = classifyAttachmentKind(mimeType, originalName)
  const kind = kindFromName === 'file' ? classifyAttachmentKind(resolvedMime, resolved) : kindFromName
  if (kind === 'image' && info.size > MAX_IMAGE_BYTES) {
    throw new Error(`${originalName} is too large to attach (max ${formatAttachmentBytes(MAX_IMAGE_BYTES)}).`)
  }

  const attachmentsDir = path.join(homeDir, BOT_ATTACHMENTS_DIR_NAME)
  await fs.mkdir(attachmentsDir, { recursive: true })
  const { storedName, storedPath } = await copyFileExclusively(
    attachmentsDir,
    store,
    botId,
    originalName,
    resolved,
  )

  const record: BotAttachmentRecord = {
    id: randomUUID(),
    botId,
    messageId: options.messageId ?? null,
    knowledgeId: options.knowledgeId ?? null,
    storedName,
    storedPath,
    originalPath: resolved,
    originalName,
    mimeType,
    sizeBytes: info.size,
    kind,
    extractionStatus: initialExtractionStatus(kind),
    extractionError: null,
    extractedText: '',
    imageDescription: '',
    createdAt: (options.now ?? Date.now)(),
  }
  try {
    return store.insertAttachment(record)
  } catch (error) {
    await fs.rm(storedPath, { force: true }).catch(() => undefined)
    throw error
  }
}

export interface CopyAttachmentsOptions {
  botId: string
  homeDir: string
  attachments: AgentAttachment[]
  store: BotsDb
  prepareAttachments: (attachments: AgentAttachment[]) => Promise<PreparedAttachments>
  now?: () => number
}

/**
 * Copy all user-supplied attachments for a bot prompt into `<botHome>/attachments/`,
 * record them in SQLite, prepare inline text (small plain-text only) and resized
 * vision images, and return the plain-text `<attachments-manifest>` block.
 */
export async function copyAttachmentsToBotStore(options: CopyAttachmentsOptions): Promise<CopyAttachmentsResult> {
  const { botId, homeDir, attachments, store, prepareAttachments } = options
  const nowFn = options.now ?? Date.now
  if (attachments.length > MAX_ATTACHMENTS) {
    throw new Error(`A message can take at most ${MAX_ATTACHMENTS} files.`)
  }

  const fileAttachments = attachments.filter((att) => !isGitContextAttachment(att))
  if (fileAttachments.length === 0 && attachments.length > 0) {
    throw new Error('Git context attachments are not supported in bot conversations.')
  }

  const attachmentsDir = path.join(homeDir, BOT_ATTACHMENTS_DIR_NAME)
  await fs.mkdir(attachmentsDir, { recursive: true })

  const records: BotAttachmentRecord[] = []
  const omittedInlineImageIds = new Set<string>()
  const shown: AgentAttachmentInfo[] = []
  const images: PreparedAttachments['images'] = []
  let inlineText = ''
  const createdFiles: string[] = []
  const createdIds: string[] = []

  try {
    for (const attachment of fileAttachments) {
      if ('kind' in attachment) continue

      let record: BotAttachmentRecord
      let displayImageDataUrl: string | undefined

      if ('path' in attachment) {
        const resolved = path.resolve(attachment.path)
        const info = await fs.stat(resolved).catch(() => null)
        if (!info) throw new Error(`${resolved} could not be found.`)
        if (!info.isFile()) {
          throw new Error(`${resolved} is a folder; attach individual files instead.`)
        }
        const originalName = path.basename(resolved) || 'file'
        const mimeType = inferMimeTypeFromName(originalName)
        const kind = classifyAttachmentKind(mimeType, originalName)
        if (kind === 'image' && info.size > MAX_IMAGE_BYTES) {
          throw new Error(`${originalName} is too large to send.`)
        }

        const { storedName, storedPath } = await copyFileExclusively(
          attachmentsDir,
          store,
          botId,
          originalName,
          resolved,
        )
        createdFiles.push(storedPath)

        record = store.insertAttachment({
          id: randomUUID(),
          botId,
          messageId: null,
          storedName,
          storedPath,
          originalPath: resolved,
          originalName,
          mimeType,
          sizeBytes: info.size,
          kind,
          extractionStatus: initialExtractionStatus(kind),
          extractionError: null,
          extractedText: '',
          imageDescription: '',
          createdAt: nowFn(),
        })
        createdIds.push(record.id)
      } else {
        const bytes = Buffer.from(attachment.data, 'base64')
        if (bytes.length > MAX_IMAGE_BYTES) {
          throw new Error(`${attachment.name} is too large to send.`)
        }
        const originalName = attachment.name.trim() || 'image.png'
        const mimeType = attachment.mimeType.trim() || inferMimeTypeFromName(originalName, 'image/png')
        const kind = classifyAttachmentKind(mimeType, originalName)

        const { storedName, storedPath } = await writeBufferExclusively(
          attachmentsDir,
          store,
          botId,
          originalName,
          bytes,
        )
        createdFiles.push(storedPath)

        record = store.insertAttachment({
          id: randomUUID(),
          botId,
          messageId: null,
          storedName,
          storedPath,
          originalPath: null,
          originalName,
          mimeType,
          sizeBytes: bytes.length,
          kind,
          extractionStatus: initialExtractionStatus(kind),
          extractionError: null,
          extractedText: '',
          imageDescription: '',
          createdAt: nowFn(),
        })
        createdIds.push(record.id)
      }

      if (record.kind === 'image') {
        const preparedImg = await prepareAttachments([{ path: record.storedPath }]).catch(() => null)
        if (preparedImg && preparedImg.images.length > 0) {
          images.push(...preparedImg.images)
          if (preparedImg.shown[0]?.image) {
            displayImageDataUrl = preparedImg.shown[0].image
          }
        } else {
          omittedInlineImageIds.add(record.id)
        }
      } else if (record.kind === 'text' && record.sizeBytes > 0 && record.sizeBytes <= MAX_INLINE_FILE_BYTES) {
        const bytes = await fs.readFile(record.storedPath).catch(() => null)
        if (bytes && !looksBinary(bytes)) {
          inlineText += fileBlock(record.originalName, bytes.toString('utf8').replace(/^\uFEFF/, ''))
        }
      }

      records.push(record)
      shown.push({
        attachmentId: record.id,
        name: record.originalName,
        path: record.storedPath,
        mimeType: record.mimeType,
        sizeBytes: record.sizeBytes,
        attachmentKind: record.kind,
        ...(displayImageDataUrl ? { image: displayImageDataUrl } : {}),
        detail: record.originalPath
          ? `${record.originalName} (${formatAttachmentBytes(record.sizeBytes)})\nOriginal: ${record.originalPath}\nStored: ${record.storedPath}`
          : `${record.originalName} (${formatAttachmentBytes(record.sizeBytes)})\nStored: ${record.storedPath}`,
      })
    }
  } catch (error) {
    // Roll back any files/rows written for this failed prompt dispatch.
    for (const id of createdIds) {
      try {
        store.deleteAttachment(botId, id)
      } catch {
        // Best-effort cleanup.
      }
    }
    for (const file of createdFiles) {
      await fs.rm(file, { force: true }).catch(() => undefined)
    }
    throw error
  }

  return {
    manifestText: buildAttachmentsManifest(records, omittedInlineImageIds),
    inlineText,
    images,
    shown,
    records,
  }
}

/** Delete a stored attachment's DB row, FTS entry, and file on disk. Never touches `bot_messages` or `chat-history.jsonl`. */
export async function hardDeleteBotAttachment(
  store: BotsDb,
  botId: string,
  attachmentId: string,
): Promise<BotAttachmentRecord | null> {
  const deleted = store.deleteAttachment(botId, attachmentId)
  if (!deleted) return null
  if (deleted.storedPath) {
    await fs.rm(deleted.storedPath, { force: true }).catch(() => undefined)
  }
  return deleted
}

export interface AddAttachmentsToKnowledgeOptions {
  botId: string
  homeDir: string
  knowledgeId: number
  attachments: AgentAttachment[]
  store: BotsDb
  now?: () => number
}

/**
 * Copy files or pasted blobs into `<botHome>/attachments/` and link them to a
 * `bot_knowledge` row (`knowledge_id = knowledgeId`, `message_id = null`).
 */
export async function addAttachmentsToKnowledge(
  options: AddAttachmentsToKnowledgeOptions,
): Promise<BotAttachmentRecord[]> {
  const { botId, homeDir, knowledgeId, attachments, store } = options
  const nowFn = options.now ?? Date.now
  const fileAttachments = attachments.filter((att) => !isGitContextAttachment(att))
  if (fileAttachments.length === 0) return []
  if (fileAttachments.length > MAX_ATTACHMENTS) {
    throw new Error(`At most ${MAX_ATTACHMENTS} files can be attached at once.`)
  }

  const attachmentsDir = path.join(homeDir, BOT_ATTACHMENTS_DIR_NAME)
  await fs.mkdir(attachmentsDir, { recursive: true })

  const records: BotAttachmentRecord[] = []
  const createdFiles: string[] = []
  const createdIds: string[] = []

  try {
    for (const attachment of fileAttachments) {
      if ('kind' in attachment) continue

      let record: BotAttachmentRecord
      if ('path' in attachment) {
        const resolved = path.resolve(attachment.path)
        const info = await fs.stat(resolved).catch(() => null)
        if (!info) throw new Error(`${resolved} could not be found.`)
        if (!info.isFile()) {
          throw new Error(`${resolved} is a folder; attach individual files instead.`)
        }
        const originalName = path.basename(resolved) || 'file'
        const mimeType = inferMimeTypeFromName(originalName)
        const kind = classifyAttachmentKind(mimeType, originalName)
        if (kind === 'image' && info.size > MAX_IMAGE_BYTES) {
          throw new Error(`${originalName} is too large to attach (max ${formatAttachmentBytes(MAX_IMAGE_BYTES)}).`)
        }
        const { storedName, storedPath } = await copyFileExclusively(
          attachmentsDir,
          store,
          botId,
          originalName,
          resolved,
        )
        createdFiles.push(storedPath)
        record = store.insertAttachment({
          id: randomUUID(),
          botId,
          messageId: null,
          knowledgeId,
          storedName,
          storedPath,
          originalPath: resolved,
          originalName,
          mimeType,
          sizeBytes: info.size,
          kind,
          extractionStatus: initialExtractionStatus(kind),
          extractionError: null,
          extractedText: '',
          imageDescription: '',
          createdAt: nowFn(),
        })
        createdIds.push(record.id)
      } else {
        const bytes = Buffer.from(attachment.data, 'base64')
        if (bytes.length > MAX_IMAGE_BYTES) {
          throw new Error(`${attachment.name} is too large to attach (max ${formatAttachmentBytes(MAX_IMAGE_BYTES)}).`)
        }
        const originalName = attachment.name.trim() || 'file'
        const mimeType = attachment.mimeType.trim() || inferMimeTypeFromName(originalName)
        const kind = classifyAttachmentKind(mimeType, originalName)
        const { storedName, storedPath } = await writeBufferExclusively(
          attachmentsDir,
          store,
          botId,
          originalName,
          bytes,
        )
        createdFiles.push(storedPath)
        record = store.insertAttachment({
          id: randomUUID(),
          botId,
          messageId: null,
          knowledgeId,
          storedName,
          storedPath,
          originalPath: null,
          originalName,
          mimeType,
          sizeBytes: bytes.length,
          kind,
          extractionStatus: initialExtractionStatus(kind),
          extractionError: null,
          extractedText: '',
          imageDescription: '',
          createdAt: nowFn(),
        })
        createdIds.push(record.id)
      }
      records.push(record)
    }
  } catch (error) {
    for (const id of createdIds) {
      try {
        store.deleteAttachment(botId, id)
      } catch {
        // Best-effort cleanup.
      }
    }
    for (const file of createdFiles) {
      await fs.rm(file, { force: true }).catch(() => undefined)
    }
    throw error
  }

  return records
}

/**
 * Permanently delete a knowledge entry along with its FTS row, cascaded
 * `bot_attachments` rows (and their FTS entries), and stored files on disk.
 */
export async function hardDeleteBotKnowledge(
  store: BotsDb,
  botId: string,
  knowledgeId: number,
  kind?: BotKnowledgeKind,
): Promise<{ item: BotKnowledgeItem; removedAttachments: BotAttachmentRecord[] } | null> {
  const linked = store.listAttachmentsByKnowledge(botId, knowledgeId)
  const deleted = store.deleteKnowledge(botId, knowledgeId, kind)
  if (!deleted) return null
  for (const att of linked) {
    if (att.storedPath) {
      await fs.rm(att.storedPath, { force: true }).catch(() => undefined)
    }
  }
  return { item: deleted, removedAttachments: linked }
}
