/**
 * Bot attachment media infrastructure:
 * - Streaming SHA-256 hashing & lazy async hash backfill for per-bot dedupe
 * - Image thumbnail generation (~320px max edge) stored under `<botHome>/attachments/thumbnails/`
 * - Renderer-captured video poster & media metadata persistence
 * - Scoped local `opengit-media://` protocol handler with HTTP Range streaming
 *   (no base64 audio/video/full-image payloads and no ffmpeg dependency).
 */
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream, existsSync, promises as fs } from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import {
  BOT_ATTACHMENTS_DIR_NAME,
  BOT_ATTACHMENT_THUMBNAILS_DIR_NAME,
  BOT_MEDIA_PROTOCOL,
  inferMimeTypeFromName,
  isValidBotAvatarImageVersion,
  isValidBotId,
  type BotAttachmentRecord,
  type SaveBotAttachmentThumbnailInput,
} from '../shared/bots'
import { resolveBotAvatarImageFile } from './botAvatar'
import type { BotsDb } from './botsDb'
import { profileSkillAttachmentsDir, profileSkillLibraryDir } from './profileSkillAttachmentStore'

export const BOT_THUMBNAIL_MAX_DIMENSION = 320
export const BOT_THUMBNAIL_MAX_BYTES = 512 * 1024

export interface GeneratedThumbnail {
  bytes: Buffer
  ext: '.jpg' | '.png' | '.webp'
  mimeType: string
  width: number | null
  height: number | null
}

export type ImageThumbnailGenerator = (
  sourcePath: string,
  maxDimension: number,
) => Promise<GeneratedThumbnail | null>

/** Compute SHA-256 hex digest of a file on disk using streaming I/O. */
export async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

/** Compute SHA-256 hex digest of an in-memory buffer. */
export function computeBufferSha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Pure-JS image dimension probe for PNG, GIF, JPEG, and WebP headers (no native deps). */
export function probeImageDimensions(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 10) return null

  // PNG: 8-byte signature + IHDR chunk (width @ 16, height @ 20)
  if (
    bytes.length >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    const width = bytes.readUInt32BE(16)
    const height = bytes.readUInt32BE(20)
    return width > 0 && height > 0 ? { width, height } : null
  }

  // GIF: "GIF87a" or "GIF89a" (width @ 6 LE, height @ 8 LE)
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    const width = bytes.readUInt16LE(6)
    const height = bytes.readUInt16LE(8)
    return width > 0 && height > 0 ? { width, height } : null
  }

  // JPEG: SOI 0xFFD8 then scan for SOF0..SOF3/SOF5..SOF7/SOF9..SOF11/SOF13..SOF15
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) {
        offset++
        continue
      }
      while (offset < bytes.length && bytes[offset] === 0xff) offset++
      if (offset >= bytes.length) break
      const marker = bytes[offset++]
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        continue
      }
      if (offset + 2 > bytes.length) break
      const segLen = bytes.readUInt16BE(offset)
      if (segLen < 2 || offset + segLen > bytes.length) break
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      if (isSof && offset + 7 < bytes.length) {
        const height = bytes.readUInt16BE(offset + 3)
        const width = bytes.readUInt16BE(offset + 5)
        return width > 0 && height > 0 ? { width, height } : null
      }
      offset += segLen
    }
    return null
  }

  // WebP: RIFF....WEBP
  if (
    bytes.length >= 30 &&
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WEBP'
  ) {
    const chunk = bytes.toString('ascii', 12, 16)
    if (chunk === 'VP8X' && bytes.length >= 30) {
      const width = 1 + bytes.readUIntLE(24, 3)
      const height = 1 + bytes.readUIntLE(27, 3)
      return width > 0 && height > 0 ? { width, height } : null
    }
    if (chunk === 'VP8 ' && bytes.length >= 30) {
      const width = bytes.readUInt16LE(26) & 0x3fff
      const height = bytes.readUInt16LE(28) & 0x3fff
      return width > 0 && height > 0 ? { width, height } : null
    }
    if (chunk === 'VP8L' && bytes.length >= 25) {
      const bits = bytes.readUInt32LE(21)
      const width = (bits & 0x3fff) + 1
      const height = ((bits >> 14) & 0x3fff) + 1
      return width > 0 && height > 0 ? { width, height } : null
    }
  }

  return null
}

function detectImageMagic(bytes: Buffer): { ext: '.jpg' | '.png' | '.webp'; mimeType: string } | null {
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { ext: '.png', mimeType: 'image/png' }
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ext: '.jpg', mimeType: 'image/jpeg' }
  }
  if (
    bytes.length >= 12 &&
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return { ext: '.webp', mimeType: 'image/webp' }
  }
  return null
}

/**
 * Default image thumbnail generator: uses Electron's `nativeImage` when running
 * inside Electron (scaling down to at most `maxDimension` px and encoding JPEG/PNG),
 * and falls back cleanly in plain Node environments or when decoding fails.
 */
export async function defaultGenerateImageThumbnail(
  sourcePath: string,
  maxDimension = BOT_THUMBNAIL_MAX_DIMENSION,
): Promise<GeneratedThumbnail | null> {
  // Prefer Electron nativeImage when available (works in Electron main process without external binaries).
  if (process.versions.electron) {
    try {
      const electron = await import('electron')
      const nativeImage = electron.nativeImage
      if (nativeImage) {
        const img = nativeImage.createFromPath(sourcePath)
        if (!img.isEmpty()) {
          const size = img.getSize()
          const width = size.width > 0 ? size.width : null
          const height = size.height > 0 ? size.height : null
          let target = img
          if (size.width > maxDimension || size.height > maxDimension) {
            const scale = maxDimension / Math.max(size.width, size.height)
            const nextW = Math.max(1, Math.round(size.width * scale))
            const nextH = Math.max(1, Math.round(size.height * scale))
            target = img.resize({ width: nextW, height: nextH, quality: 'good' })
          }
          const jpg = target.toJPEG(82)
          if (jpg.length > 0 && jpg.length <= BOT_THUMBNAIL_MAX_BYTES) {
            return { bytes: jpg, ext: '.jpg', mimeType: 'image/jpeg', width, height }
          }
          const png = target.toPNG()
          if (png.length > 0 && png.length <= BOT_THUMBNAIL_MAX_BYTES) {
            return { bytes: png, ext: '.png', mimeType: 'image/png', width, height }
          }
        }
      }
    } catch {
      // Fall through to pure-Node fallback.
    }
  }

  // Fallback for Node tests or formats nativeImage didn't decode: copy small valid PNG/JPEG/WebP directly.
  try {
    const info = await fs.stat(sourcePath)
    if (!info.isFile() || info.size === 0 || info.size > BOT_THUMBNAIL_MAX_BYTES) {
      return null
    }
    const bytes = await fs.readFile(sourcePath)
    const magic = detectImageMagic(bytes)
    if (!magic) return null
    const dims = probeImageDimensions(bytes)
    return {
      bytes,
      ext: magic.ext,
      mimeType: magic.mimeType,
      width: dims?.width ?? null,
      height: dims?.height ?? null,
    }
  } catch {
    return null
  }
}

export function botThumbnailsDir(homeDir: string): string {
  return path.join(homeDir, BOT_ATTACHMENTS_DIR_NAME, BOT_ATTACHMENT_THUMBNAILS_DIR_NAME)
}

function sanitizeAttachmentIdForFilename(attachmentId: string): string {
  return attachmentId.replace(/[^a-zA-Z0-9_-]/g, '') || 'att'
}

async function writeThumbnailAtomic(targetPath: string, bytes: Buffer): Promise<void> {
  await fs.mkdir(path.dirname(targetPath), { recursive: true })
  const tmp = `${targetPath}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`
  try {
    await fs.writeFile(tmp, bytes)
    await fs.rename(tmp, targetPath)
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => undefined)
    throw error
  }
}

/** Generate and persist a small image thumbnail under `<homeDir>/attachments/thumbnails/`. Never throws. */
export async function generateAndSaveImageThumbnail(options: {
  homeDir: string
  attachmentId: string
  sourcePath: string
  maxDimension?: number
  generator?: ImageThumbnailGenerator
}): Promise<{ thumbnailPath: string; width: number | null; height: number | null } | null> {
  try {
    const gen = options.generator ?? defaultGenerateImageThumbnail
    const generated = await gen(options.sourcePath, options.maxDimension ?? BOT_THUMBNAIL_MAX_DIMENSION)
    if (!generated || generated.bytes.length === 0) return null
    const dir = botThumbnailsDir(options.homeDir)
    const fileName = `${sanitizeAttachmentIdForFilename(options.attachmentId)}${generated.ext}`
    const targetPath = path.join(dir, fileName)
    await writeThumbnailAtomic(targetPath, generated.bytes)
    return {
      thumbnailPath: targetPath,
      width: generated.width,
      height: generated.height,
    }
  } catch {
    return null
  }
}

const inFlightThumbnails = new Map<string, Promise<BotAttachmentRecord | null>>()

/** Lazily generate and persist a thumbnail for an existing stored image attachment if missing. */
export async function ensureImageThumbnail(options: {
  store: BotsDb
  botId: string
  homeDir: string
  attachmentId: string
  generator?: ImageThumbnailGenerator
}): Promise<BotAttachmentRecord | null> {
  const { store, botId, homeDir, attachmentId } = options
  const existing = store.getAttachment(botId, attachmentId)
  if (!existing) return null
  if (existing.thumbnailPath && existsSync(existing.thumbnailPath)) {
    return existing
  }
  if (existing.kind !== 'image' || !existing.storedPath || !existsSync(existing.storedPath)) {
    return existing
  }

  const key = `${botId}:${attachmentId}`
  const pending = inFlightThumbnails.get(key)
  if (pending) return pending

  const task = (async () => {
    try {
      const created = await generateAndSaveImageThumbnail({
        homeDir,
        attachmentId,
        sourcePath: existing.storedPath,
        generator: options.generator,
      })
      if (!created) return existing
      const updated = store.updateAttachmentThumbnailAndMedia(botId, attachmentId, {
        thumbnailPath: created.thumbnailPath,
        ...(existing.mediaWidth == null && created.width !== null ? { mediaWidth: created.width } : {}),
        ...(existing.mediaHeight == null && created.height !== null ? { mediaHeight: created.height } : {}),
      })
      return updated ?? existing
    } catch {
      return existing
    } finally {
      inFlightThumbnails.delete(key)
    }
  })()

  inFlightThumbnails.set(key, task)
  return task
}

const DATA_URL_IMAGE_PATTERN = /^data:(image\/(?:webp|jpeg|jpg|png));base64,([A-Za-z0-9+/=\s]+)$/i

function extForThumbnailMime(mime: string): '.webp' | '.jpg' | '.png' {
  const lower = mime.toLowerCase()
  if (lower === 'image/webp') return '.webp'
  if (lower === 'image/png') return '.png'
  return '.jpg'
}

function normalizePositiveIntOrNull(value: unknown): number | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.round(value)
  }
  return undefined
}

/**
 * Persist a renderer-captured thumbnail (e.g. video poster frame) and/or media
 * metadata (duration/width/height) for a stored bot attachment.
 */
export async function saveBotAttachmentThumbnail(options: {
  store: BotsDb
  botId: string
  homeDir: string
  attachmentId: string
  input: SaveBotAttachmentThumbnailInput
}): Promise<BotAttachmentRecord | null> {
  const { store, botId, homeDir, attachmentId, input } = options
  const existing = store.getAttachment(botId, attachmentId)
  if (!existing) return null

  let nextThumbnailPath: string | undefined
  if (typeof input.dataUrl === 'string' && input.dataUrl.trim()) {
    const match = DATA_URL_IMAGE_PATTERN.exec(input.dataUrl.trim())
    if (!match) {
      throw new Error('Thumbnail dataUrl must be a base64-encoded WebP, JPEG, or PNG image.')
    }
    const mime = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase()
    const bytes = Buffer.from(match[2].replace(/\s+/g, ''), 'base64')
    if (bytes.length === 0 || bytes.length > BOT_THUMBNAIL_MAX_BYTES) {
      throw new Error(`Thumbnail exceeds maximum size (${BOT_THUMBNAIL_MAX_BYTES} bytes).`)
    }
    const dir = botThumbnailsDir(homeDir)
    const fileName = `${sanitizeAttachmentIdForFilename(attachmentId)}${extForThumbnailMime(mime)}`
    const targetPath = path.join(dir, fileName)
    await writeThumbnailAtomic(targetPath, bytes)
    if (existing.thumbnailPath && existing.thumbnailPath !== targetPath) {
      await fs.rm(existing.thumbnailPath, { force: true }).catch(() => undefined)
    }
    nextThumbnailPath = targetPath
  }

  const mediaDurationMs = normalizePositiveIntOrNull(input.mediaDurationMs)
  const mediaWidth = normalizePositiveIntOrNull(input.mediaWidth)
  const mediaHeight = normalizePositiveIntOrNull(input.mediaHeight)

  if (
    nextThumbnailPath === undefined &&
    mediaDurationMs === undefined &&
    mediaWidth === undefined &&
    mediaHeight === undefined
  ) {
    return existing
  }

  return store.updateAttachmentThumbnailAndMedia(botId, attachmentId, {
    ...(nextThumbnailPath !== undefined ? { thumbnailPath: nextThumbnailPath } : {}),
    ...(mediaDurationMs !== undefined ? { mediaDurationMs } : {}),
    ...(mediaWidth !== undefined ? { mediaWidth } : {}),
    ...(mediaHeight !== undefined ? { mediaHeight } : {}),
  })
}

/** Read a persisted thumbnail file on disk as a base64 `data:` URL. */
export async function readThumbnailAsDataUrl(filePath: string): Promise<string | null> {
  try {
    const info = await fs.stat(filePath)
    if (!info.isFile() || info.size === 0 || info.size > BOT_THUMBNAIL_MAX_BYTES) return null
    const bytes = await fs.readFile(filePath)
    const magic = detectImageMagic(bytes)
    const mime = magic?.mimeType ?? inferMimeTypeFromName(filePath, 'image/jpeg')
    return `data:${mime};base64,${bytes.toString('base64')}`
  } catch {
    return null
  }
}

/**
 * Scoped in-memory registry mapping opaque tokens to explicitly attached
 * path-only (`store: false`) files so `opengit-media://path/<token>` never
 * exposes an arbitrary filesystem read oracle to the renderer.
 */
export class BotMediaRegistry {
  private readonly byToken = new Map<string, { botId: string; filePath: string; mimeType: string }>()
  private readonly tokenByKey = new Map<string, string>()

  registerPath(botId: string, filePath: string, mimeType?: string): string {
    const resolved = path.resolve(filePath)
    const key = `${botId}\0${resolved}`
    const existing = this.tokenByKey.get(key)
    if (existing) {
      return `${BOT_MEDIA_PROTOCOL}://path/${existing}`
    }
    const token = randomBytes(16).toString('hex')
    const resolvedMime = mimeType?.trim() || inferMimeTypeFromName(resolved)
    this.byToken.set(token, { botId, filePath: resolved, mimeType: resolvedMime })
    this.tokenByKey.set(key, token)
    return `${BOT_MEDIA_PROTOCOL}://path/${token}`
  }

  resolveToken(token: string): { botId: string; filePath: string; mimeType: string } | null {
    if (!/^[a-f0-9]{32}$/.test(token)) return null
    return this.byToken.get(token) ?? null
  }

  clearBot(botId: string): void {
    for (const [token, entry] of this.byToken.entries()) {
      if (entry.botId === botId) {
        this.byToken.delete(token)
        this.tokenByKey.delete(`${entry.botId}\0${entry.filePath}`)
      }
    }
  }

  clearAll(): void {
    this.byToken.clear()
    this.tokenByKey.clear()
  }
}

/** Parse a single HTTP `Range: bytes=...` header against a known `fileSize`. */
export function parseByteRange(
  rangeHeader: string | null,
  fileSize: number,
): { kind: 'none' } | { kind: 'valid'; start: number; end: number } | { kind: 'invalid' } {
  if (!rangeHeader || !rangeHeader.trim()) return { kind: 'none' }
  const trimmed = rangeHeader.trim()
  if (!trimmed.toLowerCase().startsWith('bytes=')) return { kind: 'invalid' }
  const spec = trimmed.slice(6).split(',')[0]?.trim() ?? ''
  const dash = spec.indexOf('-')
  if (dash < 0) return { kind: 'invalid' }
  const startRaw = spec.slice(0, dash).trim()
  const endRaw = spec.slice(dash + 1).trim()

  if (fileSize <= 0) return { kind: 'invalid' }

  if (!startRaw && !endRaw) return { kind: 'invalid' }

  if (!startRaw) {
    // Suffix byte range: bytes=-N
    if (!/^\d+$/.test(endRaw)) return { kind: 'invalid' }
    const suffix = Number(endRaw)
    if (!Number.isFinite(suffix) || suffix <= 0) return { kind: 'invalid' }
    const start = Math.max(0, fileSize - suffix)
    return { kind: 'valid', start, end: fileSize - 1 }
  }

  if (!/^\d+$/.test(startRaw)) return { kind: 'invalid' }
  const start = Number(startRaw)
  if (!Number.isFinite(start) || start < 0 || start >= fileSize) return { kind: 'invalid' }

  if (!endRaw) {
    return { kind: 'valid', start, end: fileSize - 1 }
  }

  if (!/^\d+$/.test(endRaw)) return { kind: 'invalid' }
  const parsedEnd = Number(endRaw)
  if (!Number.isFinite(parsedEnd) || parsedEnd < start) return { kind: 'invalid' }
  const end = Math.min(parsedEnd, fileSize - 1)
  return { kind: 'valid', start, end }
}

function isPathInsideDir(dirPath: string, candidatePath: string): boolean {
  const resolvedDir = path.resolve(dirPath)
  const resolvedCandidate = path.resolve(candidatePath)
  const prefix = resolvedDir.endsWith(path.sep) ? resolvedDir : `${resolvedDir}${path.sep}`
  return resolvedCandidate.startsWith(prefix)
}

async function streamFileResponse(
  filePath: string,
  mimeType: string,
  method: string,
  rangeHeader: string | null,
): Promise<Response> {
  const stat = await fs.stat(filePath).catch(() => null)
  if (!stat || !stat.isFile()) {
    return new Response('Not found', { status: 404 })
  }
  const fileSize = stat.size
  const range = parseByteRange(rangeHeader, fileSize)
  if (range.kind === 'invalid') {
    return new Response('Range Not Satisfiable', {
      status: 416,
      headers: {
        'Content-Range': `bytes */${fileSize}`,
        'Accept-Ranges': 'bytes',
      },
    })
  }

  const baseHeaders: Record<string, string> = {
    'Content-Type': mimeType || inferMimeTypeFromName(filePath),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=60',
  }

  if (range.kind === 'valid') {
    const chunkSize = range.end - range.start + 1
    const headers = {
      ...baseHeaders,
      'Content-Range': `bytes ${range.start}-${range.end}/${fileSize}`,
      'Content-Length': String(chunkSize),
    }
    if (method === 'HEAD') {
      return new Response(null, { status: 206, headers })
    }
    const stream = createReadStream(filePath, { start: range.start, end: range.end })
    return new Response(Readable.toWeb(stream) as unknown as ReadableStream, {
      status: 206,
      headers,
    })
  }

  const headers = {
    ...baseHeaders,
    'Content-Length': String(fileSize),
  }
  if (method === 'HEAD') {
    return new Response(null, { status: 200, headers })
  }
  if (fileSize === 0) {
    return new Response(new Uint8Array(0), { status: 200, headers })
  }
  const stream = createReadStream(filePath)
  return new Response(Readable.toWeb(stream) as unknown as ReadableStream, {
    status: 200,
    headers,
  })
}

export interface BotMediaRequestDeps {
  getDb: () => BotsDb | null
  getHomeDir: (botId: string) => string
  getDataDir?: () => string
  mediaRegistry: BotMediaRegistry
  thumbnailGenerator?: ImageThumbnailGenerator
  onThumbnailGenerated?: (botId: string) => void
}

/**
 * Pure Web Request/Response handler for the `opengit-media://` custom protocol.
 * Supports:
 * - `opengit-media://avatar/<botId>?v=<version>` (versioned custom bot avatar image)
 * - `opengit-media://attachment/<botId>/<attachmentId>` (range-capable media/file stream)
 * - `opengit-media://thumbnail/<botId>/<attachmentId>` (persisted thumbnail, lazy image backfill)
 * - `opengit-media://path/<token>` (scoped path-only media stream)
 */
export async function handleBotMediaRequest(
  request: Request,
  deps: BotMediaRequestDeps,
): Promise<Response> {
  const method = request.method.toUpperCase()
  if (method !== 'GET' && method !== 'HEAD') {
    return new Response('Method Not Allowed', { status: 405 })
  }

  let url: URL
  try {
    url = new URL(request.url)
  } catch {
    return new Response('Bad Request', { status: 400 })
  }
  if (url.protocol !== `${BOT_MEDIA_PROTOCOL}:`) {
    return new Response('Forbidden', { status: 403 })
  }

  const route = url.hostname.toLowerCase()
  const segments = url.pathname
    .split('/')
    .filter(Boolean)
    .map((seg) => {
      try {
        return decodeURIComponent(seg)
      } catch {
        return ''
      }
    })
  const rangeHeader = request.headers.get('range')

  if (route === 'avatar') {
    if (segments.length !== 1) return new Response('Not Found', { status: 404 })
    const [botId] = segments
    if (!isValidBotId(botId)) return new Response('Bad Request', { status: 400 })
    const requestedVersion = url.searchParams.get('v') ?? ''
    if (!isValidBotAvatarImageVersion(requestedVersion)) {
      return new Response('Not Found', { status: 404 })
    }
    const store = deps.getDb()
    if (!store) return new Response('Service Unavailable', { status: 503 })
    const record = store.getBot(botId)
    if (
      !record ||
      record.avatarKind !== 'image' ||
      !record.avatarImageVersion ||
      record.avatarImageVersion !== requestedVersion
    ) {
      return new Response('Not Found', { status: 404 })
    }
    const resolved = resolveBotAvatarImageFile(deps.getHomeDir(botId), record.avatarImageVersion)
    if (!resolved) return new Response('Not Found', { status: 404 })
    const stat = await fs.stat(resolved.filePath).catch(() => null)
    if (!stat || !stat.isFile()) return new Response('Not Found', { status: 404 })
    const headers: Record<string, string> = {
      'Content-Type': resolved.mimeType,
      'Content-Length': String(stat.size),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=31536000, immutable',
    }
    if (method === 'HEAD') {
      return new Response(null, { status: 200, headers })
    }
    const bytes = await fs.readFile(resolved.filePath).catch(() => null)
    if (!bytes) return new Response('Not Found', { status: 404 })
    return new Response(new Uint8Array(bytes), { status: 200, headers })
  }

  if (route === 'path') {
    if (segments.length !== 1 || !segments[0]) return new Response('Not Found', { status: 404 })
    const entry = deps.mediaRegistry.resolveToken(segments[0])
    if (!entry) return new Response('Not Found', { status: 404 })
    return streamFileResponse(entry.filePath, entry.mimeType, method, rangeHeader)
  }

  if (route === 'library-attachment' || route === 'library-thumbnail') {
    if (segments.length !== 1 || !segments[0]) return new Response('Not Found', { status: 404 })
    const attachmentId = segments[0]
    if (attachmentId.includes('/') || attachmentId.includes('\\') || attachmentId.includes('..')) {
      return new Response('Bad Request', { status: 400 })
    }
    const store = deps.getDb()
    const dataDir = deps.getDataDir?.()
    if (!store || !dataDir) return new Response('Service Unavailable', { status: 503 })
    const libAtt = store.skillLibrary.getProfileAttachment(attachmentId)
    if (!libAtt) return new Response('Not Found', { status: 404 })
    const libAttsDir = profileSkillAttachmentsDir(dataDir)
    if (route === 'library-attachment') {
      if (!libAtt.storedPath || !isPathInsideDir(libAttsDir, libAtt.storedPath)) {
        return new Response('Forbidden', { status: 403 })
      }
      return streamFileResponse(libAtt.storedPath, libAtt.mimeType, method, rangeHeader)
    }
    // library-thumbnail
    let thumbPath = libAtt.thumbnailPath
    if ((!thumbPath || !existsSync(thumbPath)) && libAtt.kind === 'image' && libAtt.storedPath && existsSync(libAtt.storedPath)) {
      const created = await generateAndSaveImageThumbnail({
        homeDir: profileSkillLibraryDir(dataDir),
        attachmentId: libAtt.id,
        sourcePath: libAtt.storedPath,
        generator: deps.thumbnailGenerator,
      })
      if (created) {
        store.skillLibrary.updateProfileAttachmentThumbnailAndMedia(libAtt.id, {
          thumbnailPath: created.thumbnailPath,
          mediaWidth: created.width,
          mediaHeight: created.height,
        })
        thumbPath = created.thumbnailPath
      }
    }
    if (thumbPath && isPathInsideDir(libAttsDir, thumbPath) && existsSync(thumbPath)) {
      const thumbMime = inferMimeTypeFromName(thumbPath, 'image/jpeg')
      return streamFileResponse(thumbPath, thumbMime, method, rangeHeader)
    }
    if (libAtt.kind === 'image' && libAtt.storedPath && isPathInsideDir(libAttsDir, libAtt.storedPath)) {
      return streamFileResponse(libAtt.storedPath, libAtt.mimeType, method, rangeHeader)
    }
    return new Response('Not Found', { status: 404 })
  }

  if (route !== 'attachment' && route !== 'thumbnail') {
    return new Response('Not Found', { status: 404 })
  }

  if (segments.length !== 2) return new Response('Not Found', { status: 404 })
  const [botId, attachmentId] = segments
  if (!isValidBotId(botId) || !attachmentId || attachmentId.includes('/') || attachmentId.includes('\\') || attachmentId.includes('..')) {
    return new Response('Bad Request', { status: 400 })
  }

  const store = deps.getDb()
  if (!store) return new Response('Service Unavailable', { status: 503 })
  const record = store.getAttachment(botId, attachmentId)
  if (!record) return new Response('Not Found', { status: 404 })

  const attachmentsDir = path.join(deps.getHomeDir(botId), BOT_ATTACHMENTS_DIR_NAME)

  if (route === 'attachment') {
    if (!record.storedPath || !isPathInsideDir(attachmentsDir, record.storedPath)) {
      return new Response('Forbidden', { status: 403 })
    }
    return streamFileResponse(record.storedPath, record.mimeType, method, rangeHeader)
  }

  // route === 'thumbnail'
  let targetRecord = record
  if ((!targetRecord.thumbnailPath || !existsSync(targetRecord.thumbnailPath)) && targetRecord.kind === 'image') {
    const prevThumb = targetRecord.thumbnailPath
    const ensured = await ensureImageThumbnail({
      store,
      botId,
      homeDir: deps.getHomeDir(botId),
      attachmentId,
      generator: deps.thumbnailGenerator,
    })
    if (ensured) {
      targetRecord = ensured
      if (ensured.thumbnailPath && ensured.thumbnailPath !== prevThumb) {
        deps.onThumbnailGenerated?.(botId)
      }
    }
  }

  if (targetRecord.thumbnailPath && isPathInsideDir(attachmentsDir, targetRecord.thumbnailPath) && existsSync(targetRecord.thumbnailPath)) {
    const thumbMime = inferMimeTypeFromName(targetRecord.thumbnailPath, 'image/jpeg')
    return streamFileResponse(targetRecord.thumbnailPath, thumbMime, method, rangeHeader)
  }

  // Graceful fallback for images whose thumbnail generation failed: serve the stored image directly.
  if (targetRecord.kind === 'image' && targetRecord.storedPath && isPathInsideDir(attachmentsDir, targetRecord.storedPath)) {
    return streamFileResponse(targetRecord.storedPath, targetRecord.mimeType, method, rangeHeader)
  }

  return new Response('Not Found', { status: 404 })
}

/**
 * Lazily compute and persist SHA-256 content hashes for existing non-skill
 * attachments missing `content_hash`. Runs asynchronously without throwing.
 */
export async function backfillAttachmentHashes(
  store: BotsDb,
  botId: string,
  options: { limit?: number; isAborted?: () => boolean } = {},
): Promise<number> {
  let updated = 0
  const missing = store.listAttachmentsMissingHash(botId, options.limit ?? 50)
  for (const record of missing) {
    if (options.isAborted?.()) break
    if (!record.storedPath || !existsSync(record.storedPath)) continue
    try {
      const hash = await computeFileSha256(record.storedPath)
      if (options.isAborted?.()) break
      const saved = store.updateAttachmentHash(botId, record.id, hash)
      if (saved) updated++
    } catch {
      // Best-effort lazy backfill; skip unreadable files.
    }
  }
  return updated
}
