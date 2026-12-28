/**
 * Profile-owned durable attachment store for the Skill Library (FR-2, TR-1, TR-4).
 *
 * Stores files strictly under `<profileDataDir>/skill-library/attachments/` (with
 * thumbnails under `.../thumbnails/`), completely isolated from per-bot
 * `bots/<botId>/attachments/` directories. Supports SHA-256 content-hash file
 * deduplication with reference-counted disk cleanup so deleting or detaching one
 * skill never removes files still referenced by another library skill.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { constants as fsConstants, existsSync, promises as fs } from 'node:fs'
import path from 'node:path'
import { isGitContextAttachment, type AgentAttachment } from '../shared/agentChat'
import {
  BOT_ATTACHMENTS_DIR_NAME,
  BOT_ATTACHMENT_THUMBNAILS_DIR_NAME,
  classifyAttachmentKind,
  formatAttachmentBytes,
  formatAttachmentStorageName,
  inferMimeTypeFromName,
  type BotAttachmentExtractionStatus,
} from '../shared/bots'
import type { ProfileSkillAttachmentRecord } from '../shared/skillLibrary'
import { MAX_IMAGE_BYTES } from './botAttachmentStore'
import {
  computeBufferSha256,
  computeFileSha256,
  generateAndSaveImageThumbnail,
  type ImageThumbnailGenerator,
} from './botMedia'
import type { BotsDb } from './botsDb'

export const SKILL_LIBRARY_DIR_NAME = 'skill-library'

export function profileSkillLibraryDir(dataDir: string): string {
  return path.join(dataDir, SKILL_LIBRARY_DIR_NAME)
}

export function profileSkillAttachmentsDir(dataDir: string): string {
  return path.join(profileSkillLibraryDir(dataDir), BOT_ATTACHMENTS_DIR_NAME)
}

export function profileSkillThumbnailsDir(dataDir: string): string {
  return path.join(profileSkillAttachmentsDir(dataDir), BOT_ATTACHMENT_THUMBNAILS_DIR_NAME)
}

function initialExtractionStatus(kind: ProfileSkillAttachmentRecord['kind']): BotAttachmentExtractionStatus {
  if (kind === 'video' || kind === 'audio') return 'skipped'
  return 'pending'
}

async function copyFileExclusively(
  dir: string,
  store: BotsDb,
  originalName: string,
  sourcePath: string,
): Promise<{ storedName: string; storedPath: string }> {
  for (let attempt = 0; attempt < 16; attempt++) {
    const seq = store.skillLibrary.nextProfileAttachmentSeq()
    const shortId = randomBytes(4).toString('hex')
    const storedName = formatAttachmentStorageName(seq, shortId, originalName)
    const storedPath = path.join(dir, storedName)
    try {
      await fs.copyFile(sourcePath, storedPath, fsConstants.COPYFILE_EXCL)
      return { storedName, storedPath }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') continue
      throw error
    }
  }
  throw new Error('Could not allocate a unique library attachment filename.')
}

async function writeBufferExclusively(
  dir: string,
  store: BotsDb,
  originalName: string,
  bytes: Buffer,
): Promise<{ storedName: string; storedPath: string }> {
  for (let attempt = 0; attempt < 16; attempt++) {
    const seq = store.skillLibrary.nextProfileAttachmentSeq()
    const shortId = randomBytes(4).toString('hex')
    const storedName = formatAttachmentStorageName(seq, shortId, originalName)
    const storedPath = path.join(dir, storedName)
    try {
      await fs.writeFile(storedPath, bytes, { flag: 'wx' })
      return { storedName, storedPath }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') continue
      throw error
    }
  }
  throw new Error('Could not allocate a unique library attachment filename.')
}

/** Add one or more user/copied attachments to a managed Skill Library skill with SHA-256 dedupe. */
export async function addAttachmentsToProfileSkill(options: {
  dataDir: string
  skillId: number
  attachments: readonly AgentAttachment[]
  store: BotsDb
  thumbnailGenerator?: ImageThumbnailGenerator
  now?: () => number
}): Promise<{ added: ProfileSkillAttachmentRecord[]; reused: ProfileSkillAttachmentRecord[] }> {
  const { dataDir, skillId, attachments, store } = options
  const nowFn = options.now ?? Date.now
  const libHome = profileSkillLibraryDir(dataDir)
  const attsDir = profileSkillAttachmentsDir(dataDir)
  await fs.mkdir(attsDir, { recursive: true })

  const added: ProfileSkillAttachmentRecord[] = []
  const reused: ProfileSkillAttachmentRecord[] = []

  for (const raw of attachments) {
    if (isGitContextAttachment(raw)) continue

    let originalName: string
    let originalPath: string | null = null
    let mimeType: string
    let sizeBytes: number
    let kind: ProfileSkillAttachmentRecord['kind']
    let contentHash: string
    let rawBytes: Buffer | null = null
    let sourceFilePath: string | null = null

    if ('data' in raw) {
      rawBytes = Buffer.from(raw.data, 'base64')
      sizeBytes = rawBytes.length
      originalName = (raw.name?.trim() || 'attachment.bin').replace(/[\\/]+/g, ' ').trim() || 'attachment.bin'
      const rawMime = raw.mimeType?.trim() || ''
      mimeType =
        rawMime && rawMime !== 'application/octet-stream'
          ? rawMime
          : inferMimeTypeFromName(originalName, rawMime || 'application/octet-stream')
      kind = classifyAttachmentKind(mimeType, originalName)
      if (kind === 'image' && sizeBytes > MAX_IMAGE_BYTES) {
        throw new Error(`${originalName} is too large to attach (max ${formatAttachmentBytes(MAX_IMAGE_BYTES)}).`)
      }
      contentHash = computeBufferSha256(rawBytes)
    } else if ('path' in raw) {
      const resolved = path.resolve(raw.path)
      const stat = await fs.stat(resolved).catch(() => null)
      if (!stat || !stat.isFile()) {
        throw new Error(`${resolved} could not be found or is not a file.`)
      }
      sizeBytes = stat.size
      originalPath = resolved
      const customName = 'name' in raw && typeof (raw as { name?: unknown }).name === 'string' ? (raw as { name: string }).name : undefined
      originalName = (customName?.trim() || path.basename(resolved)).replace(/[\\/]+/g, ' ').trim() || 'file'
      const resolvedMime = inferMimeTypeFromName(resolved)
      mimeType = inferMimeTypeFromName(originalName, resolvedMime)
      const kindFromName = classifyAttachmentKind(mimeType, originalName)
      kind = kindFromName === 'file' ? classifyAttachmentKind(resolvedMime, resolved) : kindFromName
      if (kind === 'image' && sizeBytes > MAX_IMAGE_BYTES) {
        throw new Error(`${originalName} is too large to attach (max ${formatAttachmentBytes(MAX_IMAGE_BYTES)}).`)
      }
      sourceFilePath = resolved
      contentHash = await computeFileSha256(resolved)
    } else {
      continue
    }

    // Deduplicate identical attachment on the same library skill (same hash + same originalName).
    const sameSkillMatch = store.skillLibrary.findProfileAttachmentBySkillAndHash(skillId, contentHash)
    if (
      sameSkillMatch &&
      sameSkillMatch.originalName.toLowerCase() === originalName.toLowerCase() &&
      existsSync(sameSkillMatch.storedPath)
    ) {
      reused.push(sameSkillMatch)
      continue
    }

    // Content-hash physical file dedupe across library skills (reusing stored file/thumbnail/extraction when on disk).
    const existingGlobal = store.skillLibrary.findProfileAttachmentByHash(contentHash)
    const id = randomUUID()
    let storedName: string
    let storedPath: string
    let thumbnailPath: string | null = null
    let mediaWidth: number | null = null
    let mediaHeight: number | null = null
    let extractionStatus: BotAttachmentExtractionStatus = initialExtractionStatus(kind)
    let extractedText = ''
    let imageDescription = ''
    let createdFile = false

    if (existingGlobal && existingGlobal.storedPath && existsSync(existingGlobal.storedPath)) {
      storedName = existingGlobal.storedName
      storedPath = existingGlobal.storedPath
      thumbnailPath =
        existingGlobal.thumbnailPath && existsSync(existingGlobal.thumbnailPath)
          ? existingGlobal.thumbnailPath
          : null
      mediaWidth = existingGlobal.mediaWidth ?? null
      mediaHeight = existingGlobal.mediaHeight ?? null
      if (existingGlobal.extractionStatus === 'done' || existingGlobal.extractionStatus === 'skipped') {
        extractionStatus = existingGlobal.extractionStatus
        extractedText = existingGlobal.extractedText
        imageDescription = existingGlobal.imageDescription
      }
    } else if (rawBytes) {
      const written = await writeBufferExclusively(attsDir, store, originalName, rawBytes)
      storedName = written.storedName
      storedPath = written.storedPath
      createdFile = true
    } else {
      const copied = await copyFileExclusively(attsDir, store, originalName, sourceFilePath!)
      storedName = copied.storedName
      storedPath = copied.storedPath
      createdFile = true
    }

    if (kind === 'image' && !thumbnailPath) {
      const thumb = await generateAndSaveImageThumbnail({
        homeDir: libHome,
        attachmentId: id,
        sourcePath: storedPath,
        generator: options.thumbnailGenerator,
      })
      if (thumb) {
        thumbnailPath = thumb.thumbnailPath
        mediaWidth = thumb.width
        mediaHeight = thumb.height
      }
    }

    try {
      const inserted = store.skillLibrary.insertProfileAttachment({
        id,
        skillId,
        storedName,
        storedPath,
        originalPath,
        originalName,
        mimeType,
        sizeBytes,
        kind,
        extractionStatus,
        extractionError: null,
        extractedText,
        imageDescription,
        contentHash,
        thumbnailPath,
        mediaDurationMs: null,
        mediaWidth,
        mediaHeight,
        createdAt: nowFn(),
      })
      added.push(inserted)
    } catch (error) {
      if (createdFile) {
        await fs.rm(storedPath, { force: true }).catch(() => undefined)
      }
      throw error
    }
  }

  return { added, reused }
}

/**
 * Remove profile-owned attachment files and thumbnails from disk ONLY when no
 * remaining `profile_skill_attachments` row references that path (safe with content-hash dedupe).
 */
export async function cleanupUnreferencedProfileAttachmentFiles(
  store: BotsDb,
  removed: readonly ProfileSkillAttachmentRecord[],
): Promise<void> {
  const checkedPaths = new Set<string>()
  const checkedThumbs = new Set<string>()

  for (const att of removed) {
    if (att.storedPath && !checkedPaths.has(att.storedPath)) {
      checkedPaths.add(att.storedPath)
      if (store.skillLibrary.countProfileAttachmentPathRefs(att.storedPath) === 0) {
        await fs.rm(att.storedPath, { force: true }).catch(() => undefined)
      }
    }
    if (att.thumbnailPath && !checkedThumbs.has(att.thumbnailPath)) {
      checkedThumbs.add(att.thumbnailPath)
      if (store.skillLibrary.countProfileThumbnailPathRefs(att.thumbnailPath) === 0) {
        await fs.rm(att.thumbnailPath, { force: true }).catch(() => undefined)
      }
    }
  }
}
