/**
 * Durable copy-on-attach storage for Bots: copies attached files (or pasted
 * image blobs) into `<botHome>/attachments/` under a unique storage name
 * (`<seq>-<shortid>-<sanitized-original>`), computes SHA-256 content hashes for
 * per-bot deduplication (skipping skill-owned records), generates persisted
 * image thumbnails under `<botHome>/attachments/thumbnails/`, inserts
 * `bot_attachments` metadata + FTS rows, builds the plain-text
 * `<attachments-manifest>` prompt block, and preserves inline `<file>` content
 * solely for small plain-text files.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { constants as fsConstants, existsSync, promises as fs, realpathSync } from 'node:fs'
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
  botAttachmentThumbnailUrl,
  classifyAttachmentKind,
  formatAttachmentBytes,
  formatAttachmentStorageName,
  formatMediaDuration,
  inferMimeTypeFromName,
  type BotAttachmentExtractionStatus,
  type BotAttachmentKind,
  type BotAttachmentRecord,
  type BotInboxAttachmentRef,
  type BotKnowledgeItem,
  type BotKnowledgeKind,
} from '../shared/bots'
import { MAX_ATTACHMENTS } from './agentAttachments'
import type { PreparedAttachments } from './aiBackend'
import {
  computeBufferSha256,
  computeFileSha256,
  ensureImageThumbnail,
  generateAndSaveImageThumbnail,
  type BotMediaRegistry,
  type ImageThumbnailGenerator,
} from './botMedia'
import type { BotsDb } from './botsDb'

export const MAX_IMAGE_BYTES = 50 * 1024 * 1024

export interface CopyAttachmentsResult {
  manifestText: string
  inlineText: string
  images: PreparedAttachments['images']
  shown: AgentAttachmentInfo[]
  records: BotAttachmentRecord[]
  /** IDs of newly created rows (excluding reused deduped records) so queue/abort rollback never deletes pre-existing attachments. */
  newlyCreatedIds: string[]
}

export interface PathOnlyAttachmentDescriptor {
  name: string
  path: string
  mimeType: string
  sizeBytes: number
  kind: BotAttachmentKind
  /** Optional existing image description carried from sender when recipient model lacks vision. */
  imageDescription?: string
}

export type ManifestEntry =
  | { kind: 'stored'; record: BotAttachmentRecord; displayName?: string; nonVisionFallback?: boolean; cliBackend?: boolean }
  | { kind: 'path-only'; descriptor: PathOnlyAttachmentDescriptor; nonVisionFallback?: boolean; cliBackend?: boolean }

function initialExtractionStatus(kind: BotAttachmentRecord['kind']): BotAttachmentExtractionStatus {
  if (kind === 'video' || kind === 'audio') return 'skipped'
  return 'pending'
}

/** Escape XML attribute values inside `<attachments-manifest>`. */
function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** Build a lightweight `AgentAttachmentInfo` chip for a stored bot attachment (never inlines raw A/V or full image bytes). */
export function buildAttachmentInfoForRecord(
  record: BotAttachmentRecord,
  options: { displayName?: string; botId?: string } = {},
): AgentAttachmentInfo {
  const botId = options.botId ?? record.botId
  const name = options.displayName?.trim() || record.originalName
  const metaParts: string[] = [formatAttachmentBytes(record.sizeBytes)]
  const dur = formatMediaDuration(record.mediaDurationMs)
  if (dur) metaParts.push(dur)
  if (record.mediaWidth && record.mediaHeight) {
    metaParts.push(`${record.mediaWidth}×${record.mediaHeight}`)
  }
  const header = `${name} (${metaParts.join(' · ')})`
  const detail = record.originalPath
    ? `${header}\nOriginal: ${record.originalPath}\nStored: ${record.storedPath}`
    : `${header}\nStored: ${record.storedPath}`

  const hasThumbnail =
    record.kind === 'image' || Boolean(record.thumbnailPath)

  return {
    attachmentId: record.id,
    name,
    path: record.storedPath,
    mimeType: record.mimeType,
    sizeBytes: record.sizeBytes,
    attachmentKind: record.kind,
    stored: true,
    ...(hasThumbnail ? { thumbnailUrl: botAttachmentThumbnailUrl(botId, record.id) } : {}),
    ...(record.mediaDurationMs != null ? { mediaDurationMs: record.mediaDurationMs } : {}),
    ...(record.mediaWidth != null ? { mediaWidth: record.mediaWidth } : {}),
    ...(record.mediaHeight != null ? { mediaHeight: record.mediaHeight } : {}),
    detail,
  }
}

/** Build a lightweight `AgentAttachmentInfo` chip for a path-only (`store: false`) attachment reference. */
export function buildPathOnlyAttachmentInfo(
  descriptor: PathOnlyAttachmentDescriptor,
  options: { mediaUrl?: string } = {},
): AgentAttachmentInfo {
  return {
    name: descriptor.name,
    path: descriptor.path,
    mimeType: descriptor.mimeType,
    sizeBytes: descriptor.sizeBytes,
    attachmentKind: descriptor.kind,
    stored: false,
    ...(descriptor.kind === 'image' && options.mediaUrl ? { thumbnailUrl: options.mediaUrl } : {}),
    detail: `${descriptor.name} (${formatAttachmentBytes(descriptor.sizeBytes)})\nPath: ${descriptor.path} (not added to Attachments store)`,
  }
}

/** Build the durable plain-text manifest block included in the model prompt for every attachment. */
export function buildAttachmentsManifest(
  recordsOrEntries: readonly (BotAttachmentRecord | ManifestEntry)[],
  omittedInlineImageIds?: ReadonlySet<string>,
): string {
  if (recordsOrEntries.length === 0) return ''
  const lines: string[] = ['<attachments-manifest>']

  for (const item of recordsOrEntries) {
    if ('kind' in item && (item.kind === 'stored' || item.kind === 'path-only')) {
      if (item.kind === 'path-only') {
        const d = item.descriptor
        const attrs = [
          `stored="false"`,
          `name="${escapeAttr(d.name)}"`,
          `kind="${d.kind}"`,
          `mime="${escapeAttr(d.mimeType)}"`,
          `size="${d.sizeBytes}"`,
          `sizeLabel="${escapeAttr(formatAttachmentBytes(d.sizeBytes))}"`,
          `path="${escapeAttr(d.path)}"`,
        ]
        let hint: string
        if (item.cliBackend) {
          hint = `Path-only ${d.kind} attachment; inspect directly at path: ${d.path}.`
        } else if (d.kind === 'image') {
          if (item.nonVisionFallback) {
            const desc = d.imageDescription?.trim()
            hint = desc
              ? `Path-only image (inline image omitted because active model lacks vision). Description: ${desc} Path: ${d.path}.`
              : `Path-only image (inline image omitted because active model lacks vision). File path: ${d.path}.`
          } else {
            hint = `Path-only attached image (also sent inline when vision is supported; not added to Attachments store).`
          }
        } else if (d.kind === 'video' || d.kind === 'audio') {
          hint = `Metadata-only path-only ${d.kind} attachment (not added to Attachments store); access the file at path.`
        } else {
          hint = `Path-only attachment (not added to Attachments store); read directly from path if needed.`
        }
        lines.push(`- <attachment ${attrs.join(' ')}>${hint}</attachment>`)
        continue
      }

      const record = item.record
      const name = item.displayName?.trim() || record.originalName
      const attrs = [
        `id="${escapeAttr(record.id)}"`,
        `name="${escapeAttr(name)}"`,
        `kind="${record.kind}"`,
        `mime="${escapeAttr(record.mimeType)}"`,
        `size="${record.sizeBytes}"`,
        `sizeLabel="${escapeAttr(formatAttachmentBytes(record.sizeBytes))}"`,
        `storedPath="${escapeAttr(record.storedPath)}"`,
        ...(!item.cliBackend && record.originalPath ? [`originalPath="${escapeAttr(record.originalPath)}"`] : []),
        ...(record.mediaDurationMs != null ? [`duration="${escapeAttr(formatMediaDuration(record.mediaDurationMs))}"`] : []),
        ...(record.mediaWidth != null && record.mediaHeight != null
          ? [`dimensions="${record.mediaWidth}x${record.mediaHeight}"`]
          : []),
      ]
      const inlineOmitted = item.nonVisionFallback || (omittedInlineImageIds?.has(record.id) ?? false)
      const hint = item.cliBackend
        ? `Stored ${record.kind} attachment accessible at storedPath (inspect directly on disk or via bot_read_attachment(attachmentId="${record.id}")).`
        : formatStoredAttachmentHint(record, inlineOmitted, Boolean(item.nonVisionFallback))
      lines.push(`- <attachment ${attrs.join(' ')}>${hint}</attachment>`)
      continue
    }

    const record = item as BotAttachmentRecord
    const attrs = [
      `id="${escapeAttr(record.id)}"`,
      `name="${escapeAttr(record.originalName)}"`,
      `kind="${record.kind}"`,
      `mime="${escapeAttr(record.mimeType)}"`,
      `size="${record.sizeBytes}"`,
      `sizeLabel="${escapeAttr(formatAttachmentBytes(record.sizeBytes))}"`,
      `storedPath="${escapeAttr(record.storedPath)}"`,
      ...(record.originalPath ? [`originalPath="${escapeAttr(record.originalPath)}"`] : []),
      ...(record.mediaDurationMs != null ? [`duration="${escapeAttr(formatMediaDuration(record.mediaDurationMs))}"`] : []),
      ...(record.mediaWidth != null && record.mediaHeight != null
        ? [`dimensions="${record.mediaWidth}x${record.mediaHeight}"`]
        : []),
    ]
    const inlineOmitted = omittedInlineImageIds?.has(record.id) ?? false
    const hint = formatStoredAttachmentHint(record, inlineOmitted, false)
    lines.push(`- <attachment ${attrs.join(' ')}>${hint}</attachment>`)
  }

  lines.push('</attachments-manifest>')
  return `${lines.join('\n')}\n`
}

function formatStoredAttachmentHint(
  record: BotAttachmentRecord,
  inlineOmitted: boolean,
  nonVisionFallback: boolean,
): string {
  if (record.kind === 'image') {
    if (nonVisionFallback) {
      const desc = record.imageDescription.trim()
      return desc
        ? `Attached image (inline image omitted because active model lacks vision). Description: ${desc} Stored at storedPath (inspect metadata with bot_read_attachment(attachmentId="${record.id}")).`
        : `Attached image (inline image omitted because active model lacks vision); stored at storedPath (inspect metadata with bot_read_attachment(attachmentId="${record.id}")).`
    }
    if (inlineOmitted) {
      return `Image could not be prepared inline; stored at storedPath (inspect metadata or retry with bot_read_attachment(attachmentId="${record.id}")).`
    }
    return `Attached image (also sent inline when vision is supported; re-view anytime with bot_read_attachment(attachmentId="${record.id}")).`
  }
  if (record.kind === 'video' || record.kind === 'audio') {
    return `Metadata-only ${record.kind} attachment; inspect metadata with bot_read_attachment(attachmentId="${record.id}") or access the file at storedPath.`
  }
  if (record.kind === 'text') {
    return `Stored attachment; extracted content available via bot_read_attachment(attachmentId="${record.id}").`
  }
  return `Extracted content available via bot_read_attachment(attachmentId="${record.id}").`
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
  /** Enable per-bot SHA-256 content-hash deduplication (defaults to `true` when `knowledgeId == null`). */
  dedupe?: boolean
  thumbnailGenerator?: ImageThumbnailGenerator
  now?: () => number
}

export interface ImportFileToBotStoreResult {
  record: BotAttachmentRecord
  /** True when an existing non-skill attachment with matching SHA-256 hash was reused. */
  reused: boolean
  /** Files created on disk by this call (stored file and/or thumbnail) for rollback if needed. */
  createdFiles: string[]
}

/**
 * Copy/import a single file from disk into `<botHome>/attachments/`, hashing
 * its content for per-bot deduplication (skipping skill-owned records) and
 * generating a persisted thumbnail for images.
 */
export async function importFileToBotAttachmentStore(
  options: AddFileToBotStoreOptions,
): Promise<ImportFileToBotStoreResult> {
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

  const originalName =
    (options.displayName?.trim() || path.basename(resolved)).replace(/[\\/]+/g, ' ').trim() || 'file'
  const resolvedMime = inferMimeTypeFromName(resolved)
  const mimeType = inferMimeTypeFromName(originalName, resolvedMime)
  const kindFromName = classifyAttachmentKind(mimeType, originalName)
  const kind = kindFromName === 'file' ? classifyAttachmentKind(resolvedMime, resolved) : kindFromName
  if (kind === 'image' && info.size > MAX_IMAGE_BYTES) {
    throw new Error(`${originalName} is too large to attach (max ${formatAttachmentBytes(MAX_IMAGE_BYTES)}).`)
  }

  const contentHash = await computeFileSha256(resolved)
  const allowDedupe = (options.dedupe ?? true) && (options.knowledgeId ?? null) === null

  if (allowDedupe) {
    const existing = store.findAttachmentByHash(botId, contentHash)
    if (existing && existing.storedPath && existsSync(existing.storedPath)) {
      let reusedRecord = existing
      if (reusedRecord.kind === 'image' && (!reusedRecord.thumbnailPath || !existsSync(reusedRecord.thumbnailPath))) {
        reusedRecord =
          (await ensureImageThumbnail({
            store,
            botId,
            homeDir,
            attachmentId: reusedRecord.id,
            generator: options.thumbnailGenerator,
          })) ?? reusedRecord
      }
      if (options.messageId !== null && options.messageId !== undefined) {
        store.linkAttachmentsToMessage(botId, [reusedRecord.id], options.messageId, (options.now ?? Date.now)())
        reusedRecord = store.getAttachment(botId, reusedRecord.id) ?? reusedRecord
      }
      return { record: reusedRecord, reused: true, createdFiles: [] }
    }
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
  const createdFiles: string[] = [storedPath]

  const id = randomUUID()
  let thumbnailPath: string | null = null
  let mediaWidth: number | null = null
  let mediaHeight: number | null = null

  if (kind === 'image') {
    const thumb = await generateAndSaveImageThumbnail({
      homeDir,
      attachmentId: id,
      sourcePath: storedPath,
      generator: options.thumbnailGenerator,
    })
    if (thumb) {
      thumbnailPath = thumb.thumbnailPath
      mediaWidth = thumb.width
      mediaHeight = thumb.height
      createdFiles.push(thumb.thumbnailPath)
    }
  }

  const record: BotAttachmentRecord = {
    id,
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
    contentHash,
    thumbnailPath,
    mediaDurationMs: null,
    mediaWidth,
    mediaHeight,
    createdAt: (options.now ?? Date.now)(),
  }
  try {
    const inserted = store.insertAttachment(record)
    return { record: inserted, reused: false, createdFiles }
  } catch (error) {
    for (const file of createdFiles) {
      await fs.rm(file, { force: true }).catch(() => undefined)
    }
    throw error
  }
}

/** Copy a single file from disk into `<botHome>/attachments/` and insert its DB + FTS row (deduped by SHA-256 unless skill-owned). */
export async function addFileToBotAttachmentStore(options: AddFileToBotStoreOptions): Promise<BotAttachmentRecord> {
  const result = await importFileToBotAttachmentStore(options)
  return result.record
}

export interface CopyAttachmentsOptions {
  botId: string
  homeDir: string
  attachments: AgentAttachment[]
  store: BotsDb
  prepareAttachments?: (attachments: AgentAttachment[]) => Promise<PreparedAttachments>
  /** When false, skips inline image preparation and adds a non-vision fallback note in the manifest. Defaults to true. */
  modelSupportsImages?: boolean
  /** When true, only copies/dedupes files into the durable store and skips preparing base64 images / inline file contents (deferred to dispatch). */
  skipModelMaterialization?: boolean
  thumbnailGenerator?: ImageThumbnailGenerator
  now?: () => number
}

/**
 * Copy all user-supplied attachments for a bot prompt into `<botHome>/attachments/`
 * (with SHA-256 content-hash dedupe and persisted image thumbnails), record them
 * in SQLite, prepare inline text (small plain-text only) and resized vision
 * images, and return the plain-text `<attachments-manifest>` block.
 */
export async function copyAttachmentsToBotStore(options: CopyAttachmentsOptions): Promise<CopyAttachmentsResult> {
  const { botId, homeDir, attachments, store, prepareAttachments } = options
  const nowFn = options.now ?? Date.now
  const modelSupportsImages = options.modelSupportsImages ?? true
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
  const manifestEntries: ManifestEntry[] = []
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
      let displayName: string

      if ('path' in attachment) {
        const resolved = path.resolve(attachment.path)
        const info = await fs.stat(resolved).catch(() => null)
        if (!info) throw new Error(`${resolved} could not be found.`)
        if (!info.isFile()) {
          throw new Error(`${resolved} is a folder; attach individual files instead.`)
        }
        displayName = path.basename(resolved) || 'file'
        const mimeType = inferMimeTypeFromName(displayName)
        const kind = classifyAttachmentKind(mimeType, displayName)
        if (kind === 'image' && info.size > MAX_IMAGE_BYTES) {
          throw new Error(`${displayName} is too large to send.`)
        }

        const imported = await importFileToBotAttachmentStore({
          botId,
          homeDir,
          sourcePath: resolved,
          displayName,
          store,
          dedupe: true,
          thumbnailGenerator: options.thumbnailGenerator,
          now: nowFn,
        })
        record = imported.record
        if (!imported.reused) {
          createdIds.push(record.id)
          createdFiles.push(...imported.createdFiles)
        }
      } else {
        const bytes = Buffer.from(attachment.data, 'base64')
        if (bytes.length > MAX_IMAGE_BYTES) {
          throw new Error(`${attachment.name} is too large to send.`)
        }
        displayName = attachment.name.trim() || 'image.png'
        const mimeType = attachment.mimeType.trim() || inferMimeTypeFromName(displayName, 'image/png')
        const kind = classifyAttachmentKind(mimeType, displayName)
        const contentHash = computeBufferSha256(bytes)

        const existing = store.findAttachmentByHash(botId, contentHash)
        if (existing && existing.storedPath && existsSync(existing.storedPath)) {
          record = existing
          if (record.kind === 'image' && (!record.thumbnailPath || !existsSync(record.thumbnailPath))) {
            record =
              (await ensureImageThumbnail({
                store,
                botId,
                homeDir,
                attachmentId: record.id,
                generator: options.thumbnailGenerator,
              })) ?? record
          }
        } else {
          const { storedName, storedPath } = await writeBufferExclusively(
            attachmentsDir,
            store,
            botId,
            displayName,
            bytes,
          )
          createdFiles.push(storedPath)

          const id = randomUUID()
          let thumbnailPath: string | null = null
          let mediaWidth: number | null = null
          let mediaHeight: number | null = null

          if (kind === 'image') {
            const thumb = await generateAndSaveImageThumbnail({
              homeDir,
              attachmentId: id,
              sourcePath: storedPath,
              generator: options.thumbnailGenerator,
            })
            if (thumb) {
              thumbnailPath = thumb.thumbnailPath
              mediaWidth = thumb.width
              mediaHeight = thumb.height
              createdFiles.push(thumb.thumbnailPath)
            }
          }

          record = store.insertAttachment({
            id,
            botId,
            messageId: null,
            storedName,
            storedPath,
            originalPath: null,
            originalName: displayName,
            mimeType,
            sizeBytes: bytes.length,
            kind,
            extractionStatus: initialExtractionStatus(kind),
            extractionError: null,
            extractedText: '',
            imageDescription: '',
            contentHash,
            thumbnailPath,
            mediaDurationMs: null,
            mediaWidth,
            mediaHeight,
            createdAt: nowFn(),
          })
          createdIds.push(record.id)
        }
      }

      let nonVisionFallback = false
      if (!options.skipModelMaterialization) {
        if (record.kind === 'image') {
          if (!modelSupportsImages) {
            nonVisionFallback = true
            omittedInlineImageIds.add(record.id)
          } else if (prepareAttachments) {
            const preparedImg = await prepareAttachments([{ path: record.storedPath }]).catch(() => null)
            if (preparedImg && preparedImg.images.length > 0) {
              images.push(...preparedImg.images)
            } else {
              omittedInlineImageIds.add(record.id)
            }
          } else {
            omittedInlineImageIds.add(record.id)
          }
        } else if (record.kind === 'text' && record.sizeBytes > 0 && record.sizeBytes <= MAX_INLINE_FILE_BYTES) {
          const bytes = await fs.readFile(record.storedPath).catch(() => null)
          if (bytes && !looksBinary(bytes)) {
            inlineText += fileBlock(displayName, bytes.toString('utf8').replace(/^\uFEFF/, ''))
          }
        }
      }

      records.push(record)
      manifestEntries.push({ kind: 'stored', record, displayName, nonVisionFallback })
      shown.push(buildAttachmentInfoForRecord(record, { displayName, botId }))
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
    manifestText: buildAttachmentsManifest(manifestEntries, omittedInlineImageIds),
    inlineText,
    images,
    shown,
    records,
    newlyCreatedIds: createdIds,
  }
}

export interface ValidatedAttachmentItem {
  mode: 'attachmentId' | 'path'
  /** For `attachmentId`, the resolved source record (from the calling bot's store). */
  sourceRecord?: BotAttachmentRecord
  /** Absolute file path on disk (for both `path` and `attachmentId` lookups). */
  sourcePath: string
  displayName: string
  mimeType: string
  sizeBytes: number
  kind: BotAttachmentKind
  store: boolean
}

/**
 * Atomically validate an array of `BotMessageAttachmentInput` items from
 * `bot_attach_files` or `message_bot` without modifying any files or DB rows.
 */
export async function validateAndResolveBotAttachmentInputs(options: {
  callerBotId: string
  callerHomeDir: string
  store: BotsDb
  items: readonly unknown[]
  existingStagedCount?: number
  requireFileOnDiskForId?: boolean
}): Promise<{ ok: true; items: ValidatedAttachmentItem[] } | { ok: false; error: string }> {
  const { callerBotId, callerHomeDir, store, items } = options
  const existingStagedCount = options.existingStagedCount ?? 0

  if (!Array.isArray(items) || items.length === 0) {
    return { ok: false, error: 'Provide a non-empty attachments array (1–20 items).' }
  }
  if (items.length > MAX_ATTACHMENTS || existingStagedCount + items.length > MAX_ATTACHMENTS) {
    const remaining = Math.max(0, MAX_ATTACHMENTS - existingStagedCount)
    return {
      ok: false,
      error:
        existingStagedCount > 0
          ? `A message can carry at most ${MAX_ATTACHMENTS} attachments (${existingStagedCount} already staged; at most ${remaining} more allowed).`
          : `A message can carry at most ${MAX_ATTACHMENTS} attachments (received ${items.length}).`,
    }
  }

  const resolved: ValidatedAttachmentItem[] = []
  for (let i = 0; i < items.length; i++) {
    const raw = items[i]
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: `Attachment item #${i + 1} must be an object.` }
    }
    const obj = raw as Record<string, unknown>
    const hasIdField = obj.attachmentId !== undefined && obj.attachmentId !== null
    const hasPathField = obj.path !== undefined && obj.path !== null
    const attachmentId = typeof obj.attachmentId === 'string' ? obj.attachmentId.trim() : ''
    const rawPath = typeof obj.path === 'string' ? obj.path.trim() : ''

    if ((hasIdField && hasPathField) || (!hasIdField && !hasPathField)) {
      return {
        ok: false,
        error: `Attachment item #${i + 1} must specify exactly one of "attachmentId" or "path".`,
      }
    }
    if (obj.name !== undefined && typeof obj.name !== 'string') {
      return { ok: false, error: `Attachment item #${i + 1} has an invalid "name" (expected string).` }
    }
    if (obj.store !== undefined && typeof obj.store !== 'boolean') {
      return { ok: false, error: `Attachment item #${i + 1} has an invalid "store" flag (expected boolean).` }
    }
    const nameOverride = typeof obj.name === 'string' && obj.name.trim()
      ? obj.name.trim().replace(/[\\/]+/g, ' ').trim()
      : undefined
    const storeFlag = obj.store !== false

    if (hasIdField) {
      if (!attachmentId) {
        return { ok: false, error: `Attachment item #${i + 1} has an empty "attachmentId".` }
      }
      const record = store.getAttachment(callerBotId, attachmentId)
      if (!record) {
        return {
          ok: false,
          error: `Attachment "${attachmentId}" (item #${i + 1}) was not found in this bot’s attachment store.`,
        }
      }
      if (options.requireFileOnDiskForId) {
        const info = await fs.stat(record.storedPath).catch(() => null)
        if (!info || !info.isFile()) {
          return {
            ok: false,
            error: `Stored file for attachment "${attachmentId}" (${record.originalName}) is missing on disk.`,
          }
        }
      }
      resolved.push({
        mode: 'attachmentId',
        sourceRecord: record,
        sourcePath: record.storedPath,
        displayName: nameOverride || record.originalName,
        mimeType: record.mimeType,
        sizeBytes: record.sizeBytes,
        kind: record.kind,
        store: storeFlag,
      })
      continue
    }

    if (!rawPath) {
      return { ok: false, error: `Attachment item #${i + 1} has an empty "path".` }
    }
    const absPath = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(callerHomeDir, rawPath)
    const info = await fs.stat(absPath).catch(() => null)
    if (!info) {
      return { ok: false, error: `Attachment item #${i + 1}: "${absPath}" could not be found.` }
    }
    if (!info.isFile()) {
      return {
        ok: false,
        error: `Attachment item #${i + 1}: "${absPath}" is a folder; attach individual files instead.`,
      }
    }
    const displayName = nameOverride || path.basename(absPath) || 'file'
    const resolvedMime = inferMimeTypeFromName(absPath)
    const mimeType = inferMimeTypeFromName(displayName, resolvedMime)
    const kindFromName = classifyAttachmentKind(mimeType, displayName)
    const kind = kindFromName === 'file' ? classifyAttachmentKind(resolvedMime, absPath) : kindFromName
    if (kind === 'image' && info.size > MAX_IMAGE_BYTES) {
      return {
        ok: false,
        error: `Attachment item #${i + 1} (${displayName}) is too large (max ${formatAttachmentBytes(MAX_IMAGE_BYTES)}).`,
      }
    }

    resolved.push({
      mode: 'path',
      sourcePath: absPath,
      displayName,
      mimeType,
      sizeBytes: info.size,
      kind,
      store: storeFlag,
    })
  }

  return { ok: true, items: resolved }
}

/**
 * Estimate inline text + manifest prompt tokens for validated attachments
 * BEFORE writing any files into the recipient's store (used for dry-run
 * communication-guard checks).
 */
export async function estimateValidatedAttachmentsPromptText(
  items: readonly ValidatedAttachmentItem[],
): Promise<string> {
  const parts: string[] = []
  for (const item of items) {
    parts.push(
      `- <attachment name="${item.displayName}" kind="${item.kind}" mime="${item.mimeType}" size="${item.sizeBytes}" path="${item.sourcePath}">attachment</attachment>`,
    )
    if (item.kind === 'text' && item.sizeBytes > 0 && item.sizeBytes <= MAX_INLINE_FILE_BYTES) {
      const bytes = await fs.readFile(item.sourcePath).catch(() => null)
      if (bytes && !looksBinary(bytes)) {
        parts.push(fileBlock(item.displayName, bytes.toString('utf8').replace(/^\uFEFF/, '')))
      }
    }
  }
  return parts.join('\n')
}

/**
 * True when `candidatePath` resolves strictly inside `rootDir` after canonicalizing symlinks.
 * Returns `false` if either path cannot be resolved so dangling or escaping symlinks are treated
 * as external and safely copied/staged rather than exposed directly.
 */
function isPathInsideDirectory(rootDir: string, candidatePath: string): boolean {
  let canonicalRoot: string
  let canonicalCandidate: string
  try {
    canonicalRoot = realpathSync(rootDir)
    canonicalCandidate = realpathSync(candidatePath)
  } catch {
    return false
  }
  const normalizedRoot = process.platform === 'win32' ? canonicalRoot.toLowerCase() : canonicalRoot
  const normalizedCandidate = process.platform === 'win32' ? canonicalCandidate.toLowerCase() : canonicalCandidate
  const rel = path.relative(normalizedRoot, normalizedCandidate)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

export interface PreparedRecipientAttachments {
  manifestText: string
  inlineText: string
  images: PreparedAttachments['images']
  shown: AgentAttachmentInfo[]
  /** All stored recipient attachment records (both newly imported and deduped-reused). */
  storedRecords: BotAttachmentRecord[]
  /** Subset of `storedRecords` that were newly created by this call (safe to rollback on cancel/abort). */
  newlyCreatedRecords: BotAttachmentRecord[]
  /** Newly created files on disk (stored files + thumbnails) for atomic rollback. */
  createdFiles: string[]
  /** Effective `store` flag per input item (may be promoted to `true` when `forceStoreExternalPaths` stages external path-only files safely into the CLI bot's home). */
  effectiveStoredFlags: boolean[]
}

/**
 * Materialize validated `message_bot` attachments on the recipient bot's side:
 * - `store: true` imports into recipient's store with recipient-side SHA-256 dedupe
 *   and image thumbnail generation.
 * - `store: false` produces a path-only reference without adding a recipient DB row
 *   (unless `forceStoreExternalPaths` is enabled for CLI-backed bots and the file lives
 *   outside `recipientHomeDir`, in which case it is copied safely into the recipient's store).
 * - Derives manifest, small-text inline `<file>` blocks, and vision-gated image blocks
 *   (degrading to metadata/description/path fallback when the recipient model lacks vision).
 */
export async function prepareAttachmentsForRecipient(options: {
  recipientBotId: string
  recipientHomeDir: string
  store: BotsDb
  items: readonly ValidatedAttachmentItem[]
  modelSupportsImages: boolean
  /** When true, path-only attachments outside `recipientHomeDir` are copied into the recipient's attachment store rather than exposing mutable originals (FR-8 for CLI-backed bots). */
  forceStoreExternalPaths?: boolean
  /** When true, renders CLI-friendly manifest hints and never base64-inlines media. */
  cliBackend?: boolean
  prepareImageForModel?: (filePath: string) => Promise<{ data: string; mimeType: string } | null>
  prepareAttachments?: (attachments: AgentAttachment[]) => Promise<PreparedAttachments>
  /** When true, only imports/dedupes `store: true` files into the recipient store and defers image/inline materialization to dispatch time. */
  skipModelMaterialization?: boolean
  mediaRegistry?: BotMediaRegistry
  thumbnailGenerator?: ImageThumbnailGenerator
  now?: () => number
}): Promise<PreparedRecipientAttachments> {
  const { recipientBotId, recipientHomeDir, store, items, modelSupportsImages } = options
  const nowFn = options.now ?? Date.now
  const isCliBackend = Boolean(options.cliBackend)

  const storedRecords: BotAttachmentRecord[] = []
  const newlyCreatedRecords: BotAttachmentRecord[] = []
  const createdFiles: string[] = []
  const createdIds: string[] = []
  const effectiveStoredFlags: boolean[] = []
  const manifestEntries: ManifestEntry[] = []
  const omittedInlineImageIds = new Set<string>()
  const shown: AgentAttachmentInfo[] = []
  const images: PreparedAttachments['images'] = []
  let inlineText = ''

  const loadInlineImage = async (filePath: string): Promise<{ type: 'image'; data: string; mimeType: string } | null> => {
    if (options.prepareImageForModel) {
      const prepared = await options.prepareImageForModel(filePath).catch(() => null)
      if (prepared) return { type: 'image', data: prepared.data, mimeType: prepared.mimeType }
    }
    if (options.prepareAttachments) {
      const prepared = await options.prepareAttachments([{ path: filePath }]).catch(() => null)
      if (prepared?.images[0]) return prepared.images[0]
    }
    return null
  }

  try {
    for (const item of items) {
      const shouldStore =
        item.store || (Boolean(options.forceStoreExternalPaths) && !isPathInsideDirectory(recipientHomeDir, item.sourcePath))
      effectiveStoredFlags.push(shouldStore)
      if (shouldStore) {
        const imported = await importFileToBotAttachmentStore({
          botId: recipientBotId,
          homeDir: recipientHomeDir,
          sourcePath: item.sourcePath,
          displayName: item.displayName,
          store,
          dedupe: true,
          thumbnailGenerator: options.thumbnailGenerator,
          now: nowFn,
        })
        let record = imported.record
        // Carry sender's existing image description as fallback context if recipient record lacks one yet.
        const fallbackDesc =
          !record.imageDescription.trim() && item.sourceRecord?.imageDescription.trim()
            ? item.sourceRecord.imageDescription.trim()
            : ''
        if (!imported.reused) {
          createdIds.push(record.id)
          createdFiles.push(...imported.createdFiles)
          newlyCreatedRecords.push(record)
        }
        storedRecords.push(record)

        let nonVisionFallback = false
        if (!options.skipModelMaterialization) {
          if (record.kind === 'image') {
            if (isCliBackend) {
              // CLI-backed bots inspect files directly at storedPath; never base64-inline media.
            } else if (!modelSupportsImages) {
              nonVisionFallback = true
              omittedInlineImageIds.add(record.id)
              if (fallbackDesc) {
                record = { ...record, imageDescription: fallbackDesc }
              }
            } else {
              const imgBlock = await loadInlineImage(record.storedPath)
              if (imgBlock) images.push(imgBlock)
              else omittedInlineImageIds.add(record.id)
            }
          } else if (record.kind === 'text' && record.sizeBytes > 0 && record.sizeBytes <= MAX_INLINE_FILE_BYTES) {
            const bytes = await fs.readFile(record.storedPath).catch(() => null)
            if (bytes && !looksBinary(bytes)) {
              inlineText += fileBlock(item.displayName, bytes.toString('utf8').replace(/^\uFEFF/, ''))
            }
          }
        }

        manifestEntries.push({
          kind: 'stored',
          record,
          displayName: item.displayName,
          nonVisionFallback,
          cliBackend: isCliBackend,
        })
        shown.push(buildAttachmentInfoForRecord(record, { displayName: item.displayName, botId: recipientBotId }))
      } else {
        const descriptor: PathOnlyAttachmentDescriptor = {
          name: item.displayName,
          path: item.sourcePath,
          mimeType: item.mimeType,
          sizeBytes: item.sizeBytes,
          kind: item.kind,
          ...(item.sourceRecord?.imageDescription.trim()
            ? { imageDescription: item.sourceRecord.imageDescription.trim() }
            : {}),
        }

        let nonVisionFallback = false
        if (!options.skipModelMaterialization) {
          if (descriptor.kind === 'image') {
            if (isCliBackend) {
              // CLI-backed bots inspect files directly at path; never base64-inline media.
            } else if (!modelSupportsImages) {
              nonVisionFallback = true
            } else {
              const imgBlock = await loadInlineImage(descriptor.path)
              if (imgBlock) images.push(imgBlock)
              else nonVisionFallback = true
            }
          } else if (
            descriptor.kind === 'text' &&
            descriptor.sizeBytes > 0 &&
            descriptor.sizeBytes <= MAX_INLINE_FILE_BYTES
          ) {
            const bytes = await fs.readFile(descriptor.path).catch(() => null)
            if (bytes && !looksBinary(bytes)) {
              inlineText += fileBlock(descriptor.name, bytes.toString('utf8').replace(/^\uFEFF/, ''))
            }
          }
        }

        const mediaUrl =
          options.mediaRegistry && (descriptor.kind === 'image' || descriptor.kind === 'video' || descriptor.kind === 'audio')
            ? options.mediaRegistry.registerPath(recipientBotId, descriptor.path, descriptor.mimeType)
            : undefined

        manifestEntries.push({
          kind: 'path-only',
          descriptor,
          nonVisionFallback,
          cliBackend: isCliBackend,
        })
        shown.push(buildPathOnlyAttachmentInfo(descriptor, { mediaUrl }))
      }
    }
  } catch (error) {
    for (const id of createdIds) {
      try {
        store.deleteAttachment(recipientBotId, id)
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
    manifestText: buildAttachmentsManifest(manifestEntries, omittedInlineImageIds),
    inlineText,
    images,
    shown,
    storedRecords,
    newlyCreatedRecords,
    createdFiles,
    effectiveStoredFlags,
  }
}

/** Delete stored files and thumbnails on disk for a list of already-deleted attachment records. */
export async function removeAttachmentFilesFromDisk(
  attachments: readonly Pick<BotAttachmentRecord, 'storedPath' | 'thumbnailPath'>[],
): Promise<void> {
  for (const att of attachments) {
    if (att.storedPath) {
      await fs.rm(att.storedPath, { force: true }).catch(() => undefined)
    }
    if (att.thumbnailPath) {
      await fs.rm(att.thumbnailPath, { force: true }).catch(() => undefined)
    }
  }
}

/** Delete a stored attachment's DB row, FTS entry, stored file, and thumbnail on disk. Never touches `bot_messages` or `chat-history.jsonl`. */
export async function hardDeleteBotAttachment(
  store: BotsDb,
  botId: string,
  attachmentId: string,
): Promise<BotAttachmentRecord | null> {
  const deleted = store.deleteAttachment(botId, attachmentId)
  if (!deleted) return null
  await removeAttachmentFilesFromDisk([deleted])
  return deleted
}

export interface AddAttachmentsToKnowledgeOptions {
  botId: string
  homeDir: string
  knowledgeId: number
  attachments: AgentAttachment[]
  store: BotsDb
  thumbnailGenerator?: ImageThumbnailGenerator
  now?: () => number
}

/**
 * Copy files or pasted blobs into `<botHome>/attachments/` and link them to a
 * `bot_knowledge` row (`knowledge_id = knowledgeId`, `message_id = null`).
 * Skill-owned attachments intentionally skip automatic content-hash deduplication.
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
        const imported = await importFileToBotAttachmentStore({
          botId,
          homeDir,
          sourcePath: attachment.path,
          knowledgeId,
          store,
          dedupe: false,
          thumbnailGenerator: options.thumbnailGenerator,
          now: nowFn,
        })
        record = imported.record
        createdIds.push(record.id)
        createdFiles.push(...imported.createdFiles)
      } else {
        const bytes = Buffer.from(attachment.data, 'base64')
        if (bytes.length > MAX_IMAGE_BYTES) {
          throw new Error(`${attachment.name} is too large to attach (max ${formatAttachmentBytes(MAX_IMAGE_BYTES)}).`)
        }
        const originalName = attachment.name.trim() || 'file'
        const mimeType = attachment.mimeType.trim() || inferMimeTypeFromName(originalName)
        const kind = classifyAttachmentKind(mimeType, originalName)
        const contentHash = computeBufferSha256(bytes)
        const { storedName, storedPath } = await writeBufferExclusively(
          attachmentsDir,
          store,
          botId,
          originalName,
          bytes,
        )
        createdFiles.push(storedPath)
        const id = randomUUID()
        let thumbnailPath: string | null = null
        let mediaWidth: number | null = null
        let mediaHeight: number | null = null
        if (kind === 'image') {
          const thumb = await generateAndSaveImageThumbnail({
            homeDir,
            attachmentId: id,
            sourcePath: storedPath,
            generator: options.thumbnailGenerator,
          })
          if (thumb) {
            thumbnailPath = thumb.thumbnailPath
            mediaWidth = thumb.width
            mediaHeight = thumb.height
            createdFiles.push(thumb.thumbnailPath)
          }
        }
        record = store.insertAttachment({
          id,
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
          contentHash,
          thumbnailPath,
          mediaDurationMs: null,
          mediaWidth,
          mediaHeight,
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
 * `bot_attachments` rows (and their FTS entries), and stored files + thumbnails on disk.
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
    if (att.thumbnailPath) {
      await fs.rm(att.thumbnailPath, { force: true }).catch(() => undefined)
    }
  }
  return { item: deleted, removedAttachments: linked }
}

/**
 * Hydrate lightweight, renderer-safe `AgentAttachmentInfo` chips from durable
 * `BotInboxAttachmentRef[]` (without reading files or encoding base64 images).
 */
export function hydrateInboxAttachmentChips(options: {
  botId: string
  store: BotsDb | null
  refs: readonly BotInboxAttachmentRef[] | undefined
  mediaRegistry?: BotMediaRegistry
}): AgentAttachmentInfo[] {
  const { botId, store, refs, mediaRegistry } = options
  if (!refs || refs.length === 0) return []
  const shown: AgentAttachmentInfo[] = []
  for (const ref of refs) {
    if (ref.mode === 'stored') {
      const record = store?.getAttachment(botId, ref.attachmentId) ?? null
      if (record) {
        shown.push(buildAttachmentInfoForRecord(record, { displayName: ref.displayName, botId }))
      } else {
        shown.push({
          attachmentId: ref.attachmentId,
          name: ref.displayName?.trim() || 'Deleted attachment',
          stored: true,
        })
      }
    } else {
      const descriptor: PathOnlyAttachmentDescriptor = {
        name: ref.name,
        path: ref.path,
        mimeType: ref.mimeType,
        sizeBytes: ref.sizeBytes,
        kind: ref.kind,
        ...(ref.imageDescription ? { imageDescription: ref.imageDescription } : {}),
      }
      const mediaUrl =
        mediaRegistry && (descriptor.kind === 'image' || descriptor.kind === 'video' || descriptor.kind === 'audio')
          ? mediaRegistry.registerPath(botId, descriptor.path, descriptor.mimeType)
          : undefined
      shown.push(buildPathOnlyAttachmentInfo(descriptor, { mediaUrl }))
    }
  }
  return shown
}

export interface MaterializedInboxAttachments {
  manifestText: string
  inlineText: string
  images: PreparedAttachments['images']
  shown: AgentAttachmentInfo[]
  storedIds: string[]
  newlyCreatedIds: string[]
  imageAttachmentIds: string[]
}

/**
 * Rebuild `<attachments-manifest>`, small plain-text inline `<file>` blocks,
 * vision-gated prepared images, and transcript attachment chips at dispatch
 * time from durable `BotInboxAttachmentRef[]` + the bot's attachment store.
 */
export async function materializeInboxAttachmentsForModel(options: {
  botId: string
  store: BotsDb
  refs: readonly BotInboxAttachmentRef[] | undefined
  modelSupportsImages: boolean
  /** When true (CLI-backed bot), never base64-inline images and emit path-oriented manifest hints. */
  cliBackend?: boolean
  prepareImageForModel?: (filePath: string) => Promise<{ data: string; mimeType: string } | null>
  prepareAttachments?: (attachments: AgentAttachment[]) => Promise<PreparedAttachments>
  mediaRegistry?: BotMediaRegistry
}): Promise<MaterializedInboxAttachments> {
  const { botId, store, refs, modelSupportsImages } = options
  const isCliBackend = Boolean(options.cliBackend)
  if (!refs || refs.length === 0) {
    return {
      manifestText: '',
      inlineText: '',
      images: [],
      shown: [],
      storedIds: [],
      newlyCreatedIds: [],
      imageAttachmentIds: [],
    }
  }

  const loadInlineImage = async (filePath: string): Promise<{ type: 'image'; data: string; mimeType: string } | null> => {
    if (options.prepareImageForModel) {
      const prepared = await options.prepareImageForModel(filePath).catch(() => null)
      if (prepared) return { type: 'image', data: prepared.data, mimeType: prepared.mimeType }
    }
    if (options.prepareAttachments) {
      const prepared = await options.prepareAttachments([{ path: filePath }]).catch(() => null)
      if (prepared?.images[0]) return prepared.images[0]
    }
    return null
  }

  const manifestEntries: ManifestEntry[] = []
  const omittedInlineImageIds = new Set<string>()
  const shown: AgentAttachmentInfo[] = []
  const images: PreparedAttachments['images'] = []
  const storedIds: string[] = []
  const newlyCreatedIds: string[] = []
  const imageAttachmentIds: string[] = []
  let inlineText = ''

  for (const ref of refs) {
    if (ref.mode === 'stored') {
      let record = store.getAttachment(botId, ref.attachmentId)
      if (!record) {
        shown.push({
          attachmentId: ref.attachmentId,
          name: ref.displayName?.trim() || 'Deleted attachment',
          stored: true,
        })
        continue
      }
      const displayName = ref.displayName?.trim() || record.originalName
      storedIds.push(record.id)
      if (ref.newlyCreated) newlyCreatedIds.push(record.id)
      if (ref.needsImageDescription && record.kind === 'image' && !record.imageDescription.trim()) {
        imageAttachmentIds.push(record.id)
      }

      let nonVisionFallback = false
      if (record.kind === 'image') {
        if (isCliBackend) {
          // CLI-backed bots inspect files directly at storedPath; never base64-inline media.
        } else if (!modelSupportsImages) {
          nonVisionFallback = true
          omittedInlineImageIds.add(record.id)
          if (!record.imageDescription.trim() && ref.fallbackImageDescription?.trim()) {
            record = { ...record, imageDescription: ref.fallbackImageDescription.trim() }
          }
        } else {
          const imgBlock = await loadInlineImage(record.storedPath)
          if (imgBlock) images.push(imgBlock)
          else omittedInlineImageIds.add(record.id)
        }
      } else if (record.kind === 'text' && record.sizeBytes > 0 && record.sizeBytes <= MAX_INLINE_FILE_BYTES) {
        const bytes = await fs.readFile(record.storedPath).catch(() => null)
        if (bytes && !looksBinary(bytes)) {
          inlineText += fileBlock(displayName, bytes.toString('utf8').replace(/^\uFEFF/, ''))
        }
      }

      manifestEntries.push({
        kind: 'stored',
        record,
        displayName,
        nonVisionFallback,
        cliBackend: isCliBackend,
      })
      shown.push(buildAttachmentInfoForRecord(record, { displayName, botId }))
    } else {
      const descriptor: PathOnlyAttachmentDescriptor = {
        name: ref.name,
        path: ref.path,
        mimeType: ref.mimeType,
        sizeBytes: ref.sizeBytes,
        kind: ref.kind,
        ...(ref.imageDescription ? { imageDescription: ref.imageDescription } : {}),
      }

      let nonVisionFallback = false
      if (descriptor.kind === 'image') {
        if (isCliBackend) {
          // CLI-backed bots inspect files directly at path; never base64-inline media.
        } else if (!modelSupportsImages) {
          nonVisionFallback = true
        } else {
          const imgBlock = await loadInlineImage(descriptor.path)
          if (imgBlock) images.push(imgBlock)
          else nonVisionFallback = true
        }
      } else if (
        descriptor.kind === 'text' &&
        descriptor.sizeBytes > 0 &&
        descriptor.sizeBytes <= MAX_INLINE_FILE_BYTES
      ) {
        const bytes = await fs.readFile(descriptor.path).catch(() => null)
        if (bytes && !looksBinary(bytes)) {
          inlineText += fileBlock(descriptor.name, bytes.toString('utf8').replace(/^\uFEFF/, ''))
        }
      }

      const mediaUrl =
        options.mediaRegistry && (descriptor.kind === 'image' || descriptor.kind === 'video' || descriptor.kind === 'audio')
          ? options.mediaRegistry.registerPath(botId, descriptor.path, descriptor.mimeType)
          : undefined

      manifestEntries.push({
        kind: 'path-only',
        descriptor,
        nonVisionFallback,
        cliBackend: isCliBackend,
      })
      shown.push(buildPathOnlyAttachmentInfo(descriptor, { mediaUrl }))
    }
  }

  return {
    manifestText: buildAttachmentsManifest(manifestEntries, omittedInlineImageIds),
    inlineText,
    images,
    shown,
    storedIds,
    newlyCreatedIds,
    imageAttachmentIds,
  }
}
