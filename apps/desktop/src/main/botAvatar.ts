/**
 * Main-process bot avatar image validation, decoding, normalization, metadata
 * stripping, and versioned on-disk storage under `<botHome>/avatar/`.
 *
 * - Accepts static PNG, JPEG, and WebP up to 5 MiB.
 * - Rejects SVG, GIF, APNG, animated WebP, corrupt/spoofed files, and
 *   decompression bombs.
 * - Normalizes images to bounded dimensions (max 256px edge) and strips
 *   EXIF/XMP/ICC/text/comment metadata using Electron's `nativeImage` when
 *   running in Electron, with a pure-Node fallback (PNG zlib decode+resize &
 *   metadata stripping, JPEG/WebP metadata stripping) for non-Electron tests.
 * - Never stores image bytes in SQLite or chat history.
 */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, promises as fs, realpathSync } from 'node:fs'
import path from 'node:path'
import { deflateSync, inflateSync } from 'node:zlib'
import {
  BOT_AVATAR_DIR_NAME,
  BOT_AVATAR_MAX_BYTES,
  BOT_AVATAR_MAX_DIMENSION,
  isValidBotAvatarImageVersion,
} from '../shared/bots'
import { probeImageDimensions } from './botMedia'

const MAX_SOURCE_DIMENSION = 16_384
const MAX_SOURCE_PIXELS = 64_000_000

export interface NormalizedBotAvatarImage {
  bytes: Buffer
  ext: '.png' | '.jpg' | '.webp'
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp'
  width: number
  height: number
}

export type BotAvatarImageProcessor = (
  bytes: Buffer,
  options?: { maxDimension?: number },
) => Promise<NormalizedBotAvatarImage>

export interface ResolvedBotAvatarFile {
  filePath: string
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp'
  ext: '.png' | '.jpg' | '.webp'
}

type DetectedFormat = 'png' | 'jpeg' | 'webp'

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const PNG_CRITICAL_CHUNKS = new Set(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'])

// Precomputed IEEE 802.3 CRC-32 table for PNG chunk encoding.
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, 'ascii')
  const out = Buffer.alloc(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  typeBytes.copy(out, 4)
  data.copy(out, 8)
  const crc = crc32(out.subarray(4, 8 + data.length))
  out.writeUInt32BE(crc, 8 + data.length)
  return out
}

function looksLikeSvg(bytes: Buffer): boolean {
  const head = bytes.subarray(0, Math.min(bytes.length, 512)).toString('utf8').replace(/^\uFEFF/, '').trimStart().toLowerCase()
  if (!head) return false
  if (head.startsWith('<svg') || head.startsWith('<!doctype svg')) return true
  if (head.startsWith('<?xml') && head.includes('<svg')) return true
  if (head.startsWith('<') && head.includes('<svg')) return true
  return false
}

function looksLikeGif(bytes: Buffer): boolean {
  if (bytes.length < 6) return false
  const magic = bytes.toString('ascii', 0, 6)
  return magic === 'GIF87a' || magic === 'GIF89a'
}

interface ParsedPngChunk {
  type: string
  data: Buffer
}

function parseAndValidatePng(bytes: Buffer): {
  width: number
  height: number
  bitDepth: number
  colorType: number
  compression: number
  filter: number
  interlace: number
  chunks: ParsedPngChunk[]
} {
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error('Corrupt or truncated PNG image.')
  }
  const chunks: ParsedPngChunk[] = []
  let offset = 8
  let sawIend = false
  let hasIdat = false

  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset)
    const type = bytes.toString('ascii', offset + 4, offset + 8)
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    if (length > 0x7fffffff || dataEnd + 4 > bytes.length) {
      throw new Error('Corrupt or truncated PNG image.')
    }
    if (!/^[A-Za-z]{4}$/.test(type)) {
      throw new Error('Corrupt PNG chunk header.')
    }
    if (type === 'acTL') {
      throw new Error('Animated PNG (APNG) images are not supported for bot avatars. Upload a static PNG, JPEG, or WebP image.')
    }
    const data = bytes.subarray(dataStart, dataEnd)
    chunks.push({ type, data })
    if (type === 'IDAT') hasIdat = true
    offset = dataEnd + 4
    if (type === 'IEND') {
      sawIend = true
      break
    }
  }

  if (chunks.length === 0 || chunks[0].type !== 'IHDR' || chunks[0].data.length !== 13 || !hasIdat || !sawIend) {
    throw new Error('Corrupt or incomplete PNG image.')
  }
  const ihdr = chunks[0].data
  const width = ihdr.readUInt32BE(0)
  const height = ihdr.readUInt32BE(4)
  const bitDepth = ihdr[8]
  const colorType = ihdr[9]
  const compression = ihdr[10]
  const filter = ihdr[11]
  const interlace = ihdr[12]

  if (
    width <= 0 ||
    height <= 0 ||
    width > MAX_SOURCE_DIMENSION ||
    height > MAX_SOURCE_DIMENSION ||
    width * height > MAX_SOURCE_PIXELS
  ) {
    throw new Error('Avatar image dimensions are invalid or too large.')
  }
  if (compression !== 0 || filter !== 0 || (interlace !== 0 && interlace !== 1)) {
    throw new Error('Unsupported or corrupt PNG header.')
  }

  return { width, height, bitDepth, colorType, compression, filter, interlace, chunks }
}

function validateJpeg(bytes: Buffer): { width: number; height: number } {
  if (bytes.length < 12 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
    throw new Error('Corrupt or invalid JPEG image.')
  }
  let offset = 2
  let width = 0
  let height = 0
  let sawSos = false
  let sawEoi = false

  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      if (sawSos) {
        offset++
        continue
      }
      throw new Error('Corrupt JPEG marker structure.')
    }
    while (offset < bytes.length && bytes[offset] === 0xff) offset++
    if (offset >= bytes.length) break
    const marker = bytes[offset++]
    if (marker === 0x00) continue // Byte-stuffed 0xFF in scan data
    if (marker === 0xd9) {
      sawEoi = true
      break
    }
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      continue
    }
    if (sawSos) {
      // Inside entropy-coded scan data, keep scanning for EOI or restart markers.
      continue
    }
    if (offset + 2 > bytes.length) throw new Error('Truncated JPEG segment.')
    const segLen = bytes.readUInt16BE(offset)
    if (segLen < 2 || offset + segLen > bytes.length) {
      throw new Error('Truncated JPEG segment.')
    }
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    if (isSof && segLen >= 7) {
      height = bytes.readUInt16BE(offset + 3)
      width = bytes.readUInt16BE(offset + 5)
    }
    if (marker === 0xda) {
      sawSos = true
    }
    offset += segLen
  }

  if (!sawSos || !sawEoi || width <= 0 || height <= 0) {
    throw new Error('Corrupt or incomplete JPEG image.')
  }
  if (
    width > MAX_SOURCE_DIMENSION ||
    height > MAX_SOURCE_DIMENSION ||
    width * height > MAX_SOURCE_PIXELS
  ) {
    throw new Error('Avatar image dimensions are invalid or too large.')
  }
  return { width, height }
}

function validateWebp(bytes: Buffer): { width: number; height: number } {
  if (
    bytes.length < 20 ||
    bytes.toString('ascii', 0, 4) !== 'RIFF' ||
    bytes.toString('ascii', 8, 12) !== 'WEBP'
  ) {
    throw new Error('Corrupt or invalid WebP image.')
  }
  const riffSize = bytes.readUInt32LE(4)
  if (riffSize < 12 || riffSize + 8 > bytes.length) {
    throw new Error('Truncated WebP image.')
  }
  const end = riffSize + 8
  let offset = 12
  let hasImageChunk = false

  while (offset + 8 <= end) {
    const fourcc = bytes.toString('ascii', offset, offset + 4)
    const chunkSize = bytes.readUInt32LE(offset + 4)
    const dataStart = offset + 8
    const dataEnd = dataStart + chunkSize
    if (dataEnd > end) {
      throw new Error('Truncated WebP chunk.')
    }
    if (fourcc === 'ANIM' || fourcc === 'ANMF') {
      throw new Error('Animated WebP images are not supported for bot avatars. Upload a static PNG, JPEG, or WebP image.')
    }
    if (fourcc === 'VP8X' && chunkSize >= 10) {
      const flags = bytes[dataStart]
      if ((flags & 0x02) !== 0) {
        throw new Error('Animated WebP images are not supported for bot avatars. Upload a static PNG, JPEG, or WebP image.')
      }
    }
    if (fourcc === 'VP8 ' || fourcc === 'VP8L') {
      hasImageChunk = true
    }
    offset = dataEnd + (chunkSize & 1)
  }

  if (!hasImageChunk) {
    throw new Error('Corrupt or incomplete WebP image.')
  }
  const dims = probeImageDimensions(bytes)
  if (
    !dims ||
    dims.width <= 0 ||
    dims.height <= 0 ||
    dims.width > MAX_SOURCE_DIMENSION ||
    dims.height > MAX_SOURCE_DIMENSION ||
    dims.width * dims.height > MAX_SOURCE_PIXELS
  ) {
    throw new Error('Avatar image dimensions are invalid or too large.')
  }
  return dims
}

function detectAndValidateFormat(bytes: Buffer): DetectedFormat {
  if (bytes.length === 0) {
    throw new Error('Avatar image file is empty.')
  }
  if (bytes.length > BOT_AVATAR_MAX_BYTES) {
    throw new Error('Avatar image exceeds the 5 MB size limit.')
  }
  if (looksLikeSvg(bytes)) {
    throw new Error('SVG images are not supported for bot avatars. Upload a PNG, JPEG, or WebP image.')
  }
  if (looksLikeGif(bytes)) {
    throw new Error('GIF images are not supported for bot avatars. Upload a static PNG, JPEG, or WebP image.')
  }
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIG)) {
    return 'png'
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'jpeg'
  }
  if (
    bytes.length >= 12 &&
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'webp'
  }
  throw new Error('Unsupported or invalid image file. Upload a PNG, JPEG, or WebP image.')
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

function decodePngToRgba(
  parsed: ReturnType<typeof parseAndValidatePng>,
): Uint8Array | null {
  if (parsed.interlace !== 0 || parsed.bitDepth !== 8) return null
  const bppByColorType: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }
  const bpp = bppByColorType[parsed.colorType]
  if (!bpp) return null

  const idatBuffers = parsed.chunks.filter((c) => c.type === 'IDAT').map((c) => c.data)
  let inflated: Buffer
  try {
    inflated = inflateSync(Buffer.concat(idatBuffers))
  } catch {
    throw new Error('Corrupt PNG image data.')
  }

  const stride = parsed.width * bpp
  const expectedLen = (stride + 1) * parsed.height
  if (inflated.length < expectedLen) {
    throw new Error('Corrupt or truncated PNG image data.')
  }

  const raw = new Uint8Array(parsed.height * stride)
  for (let y = 0; y < parsed.height; y++) {
    const filterType = inflated[y * (stride + 1)]
    const srcRow = y * (stride + 1) + 1
    const dstRow = y * stride
    const prevRow = (y - 1) * stride
    for (let x = 0; x < stride; x++) {
      const val = inflated[srcRow + x]
      const a = x >= bpp ? raw[dstRow + x - bpp] : 0
      const b = y > 0 ? raw[prevRow + x] : 0
      const c = x >= bpp && y > 0 ? raw[prevRow + x - bpp] : 0
      let recon = val
      if (filterType === 1) recon = (val + a) & 0xff
      else if (filterType === 2) recon = (val + b) & 0xff
      else if (filterType === 3) recon = (val + ((a + b) >> 1)) & 0xff
      else if (filterType === 4) recon = (val + paethPredictor(a, b, c)) & 0xff
      else if (filterType !== 0) throw new Error('Corrupt PNG scanline filter.')
      raw[dstRow + x] = recon
    }
  }

  const rgba = new Uint8Array(parsed.width * parsed.height * 4)
  if (parsed.colorType === 6) {
    rgba.set(raw)
    return rgba
  }
  if (parsed.colorType === 2) {
    for (let i = 0, j = 0; i < raw.length; i += 3, j += 4) {
      rgba[j] = raw[i]
      rgba[j + 1] = raw[i + 1]
      rgba[j + 2] = raw[i + 2]
      rgba[j + 3] = 255
    }
    return rgba
  }
  if (parsed.colorType === 0) {
    for (let i = 0, j = 0; i < raw.length; i++, j += 4) {
      const g = raw[i]
      rgba[j] = g
      rgba[j + 1] = g
      rgba[j + 2] = g
      rgba[j + 3] = 255
    }
    return rgba
  }
  if (parsed.colorType === 4) {
    for (let i = 0, j = 0; i < raw.length; i += 2, j += 4) {
      const g = raw[i]
      rgba[j] = g
      rgba[j + 1] = g
      rgba[j + 2] = g
      rgba[j + 3] = raw[i + 1]
    }
    return rgba
  }
  if (parsed.colorType === 3) {
    const plte = parsed.chunks.find((c) => c.type === 'PLTE')?.data
    if (!plte || plte.length < 3) throw new Error('Corrupt indexed PNG palette.')
    const trns = parsed.chunks.find((c) => c.type === 'tRNS')?.data
    for (let i = 0, j = 0; i < raw.length; i++, j += 4) {
      const idx = raw[i]
      const base = idx * 3
      rgba[j] = base + 2 < plte.length ? plte[base] : 0
      rgba[j + 1] = base + 2 < plte.length ? plte[base + 1] : 0
      rgba[j + 2] = base + 2 < plte.length ? plte[base + 2] : 0
      rgba[j + 3] = trns && idx < trns.length ? trns[idx] : 255
    }
    return rgba
  }
  return null
}

function resizeRgba(
  src: Uint8Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): Uint8Array {
  const dst = new Uint8Array(dstW * dstH * 4)
  for (let y = 0; y < dstH; y++) {
    const sy = Math.min(srcH - 1, Math.floor((y * srcH) / dstH))
    for (let x = 0; x < dstW; x++) {
      const sx = Math.min(srcW - 1, Math.floor((x * srcW) / dstW))
      const si = (sy * srcW + sx) * 4
      const di = (y * dstW + x) * 4
      dst[di] = src[si]
      dst[di + 1] = src[si + 1]
      dst[di + 2] = src[si + 2]
      dst[di + 3] = src[si + 3]
    }
  }
  return dst
}

function encodeRgbaToCleanPng(rgba: Uint8Array, width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const stride = width * 4
  const scanlines = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) {
    scanlines[y * (stride + 1)] = 0 // None filter
    const srcOffset = y * stride
    scanlines.set(rgba.subarray(srcOffset, srcOffset + stride), y * (stride + 1) + 1)
  }
  const compressed = deflateSync(scanlines, { level: 6 })
  return Buffer.concat([
    PNG_SIG,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ])
}

function stripPngMetadataOnly(parsed: ReturnType<typeof parseAndValidatePng>): Buffer {
  // Always verify IDAT zlib stream decompresses cleanly to catch corrupt payloads.
  const idatBuffers = parsed.chunks.filter((c) => c.type === 'IDAT').map((c) => c.data)
  try {
    inflateSync(Buffer.concat(idatBuffers))
  } catch {
    throw new Error('Corrupt PNG image data.')
  }
  const kept = parsed.chunks
    .filter((c) => PNG_CRITICAL_CHUNKS.has(c.type))
    .map((c) => makePngChunk(c.type, c.data))
  return Buffer.concat([PNG_SIG, ...kept])
}

function stripJpegMetadata(bytes: Buffer): Buffer {
  const out: Buffer[] = [Buffer.from([0xff, 0xd8])]
  let offset = 2
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      throw new Error('Corrupt JPEG marker structure.')
    }
    while (offset < bytes.length && bytes[offset] === 0xff) offset++
    if (offset >= bytes.length) break
    const marker = bytes[offset++]
    if (marker === 0xd9) {
      out.push(Buffer.from([0xff, 0xd9]))
      break
    }
    if (marker === 0xda) {
      // Keep SOS segment and all remaining entropy-coded scan data through EOI.
      out.push(Buffer.from([0xff, 0xda]))
      out.push(bytes.subarray(offset))
      break
    }
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      out.push(Buffer.from([0xff, marker]))
      continue
    }
    const segLen = bytes.readUInt16BE(offset)
    const segEnd = offset + segLen
    // Strip APP1..APP15 (EXIF, XMP, IPTC, ICC) and COM (comments). Keep APP0 (JFIF) and image segments.
    const isMetadata = (marker >= 0xe1 && marker <= 0xef) || marker === 0xfe
    if (!isMetadata) {
      out.push(Buffer.from([0xff, marker]))
      out.push(bytes.subarray(offset, segEnd))
    }
    offset = segEnd
  }
  return Buffer.concat(out)
}

function stripWebpMetadata(bytes: Buffer): Buffer {
  const riffSize = bytes.readUInt32LE(4)
  const end = Math.min(bytes.length, riffSize + 8)
  const keptChunks: Buffer[] = []
  let offset = 12

  while (offset + 8 <= end) {
    const fourcc = bytes.toString('ascii', offset, offset + 4)
    const chunkSize = bytes.readUInt32LE(offset + 4)
    const dataStart = offset + 8
    const dataEnd = dataStart + chunkSize
    const paddedEnd = dataEnd + (chunkSize & 1)
    if (fourcc !== 'EXIF' && fourcc !== 'XMP ' && fourcc !== 'ICCP') {
      const slice = Buffer.from(bytes.subarray(offset, Math.min(end, paddedEnd)))
      if (fourcc === 'VP8X' && slice.length >= 18) {
        // Clear EXIF (0x08), XMP (0x04), and ICCP (0x20) metadata flags.
        slice[8] &= ~(0x08 | 0x04 | 0x20)
      }
      if ((chunkSize & 1) === 1 && slice.length === 8 + chunkSize) {
        keptChunks.push(Buffer.concat([slice, Buffer.from([0x00])]))
      } else {
        keptChunks.push(slice)
      }
    }
    offset = paddedEnd
  }

  const payload = Buffer.concat(keptChunks)
  const header = Buffer.alloc(12)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(4 + payload.length, 4)
  header.write('WEBP', 8, 'ascii')
  return Buffer.concat([header, payload])
}

/**
 * Validate, decode, resize to bounded dimensions (`<= maxDimension`, default 256px),
 * and strip metadata from an uploaded bot avatar image.
 */
export async function processBotAvatarImage(
  rawBytes: Uint8Array | Buffer,
  options: { maxDimension?: number } = {},
): Promise<NormalizedBotAvatarImage> {
  const bytes = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes)
  const maxDimension = Math.max(32, Math.min(512, Math.floor(options.maxDimension ?? BOT_AVATAR_MAX_DIMENSION)))

  const format = detectAndValidateFormat(bytes)
  let sourceWidth = 0
  let sourceHeight = 0
  let parsedPng: ReturnType<typeof parseAndValidatePng> | null = null

  if (format === 'png') {
    parsedPng = parseAndValidatePng(bytes)
    sourceWidth = parsedPng.width
    sourceHeight = parsedPng.height
  } else if (format === 'jpeg') {
    const dims = validateJpeg(bytes)
    sourceWidth = dims.width
    sourceHeight = dims.height
  } else {
    const dims = validateWebp(bytes)
    sourceWidth = dims.width
    sourceHeight = dims.height
  }

  // Prefer Electron's nativeImage when running inside Electron: decodes PNG/JPEG/WebP,
  // resizes smoothly to bounded dimensions, and re-encodes PNG stripping all metadata
  // while preserving alpha transparency for the backdrop color.
  if (process.versions.electron) {
    try {
      const electron = await import('electron')
      const nativeImage = electron.nativeImage
      if (nativeImage) {
        const img = nativeImage.createFromBuffer(bytes)
        if (img.isEmpty()) {
          throw new Error('Could not decode avatar image. Upload a valid PNG, JPEG, or WebP image.')
        }
        const size = img.getSize()
        if (size.width <= 0 || size.height <= 0) {
          throw new Error('Could not decode avatar image dimensions.')
        }
        let target = img
        if (size.width > maxDimension || size.height > maxDimension) {
          const scale = maxDimension / Math.max(size.width, size.height)
          const nextW = Math.max(1, Math.round(size.width * scale))
          const nextH = Math.max(1, Math.round(size.height * scale))
          target = img.resize({ width: nextW, height: nextH, quality: 'best' })
        }
        const outBytes = target.toPNG()
        if (outBytes.length === 0) {
          throw new Error('Failed to encode normalized avatar image.')
        }
        const outSize = target.getSize()
        return {
          bytes: outBytes,
          ext: '.png',
          mimeType: 'image/png',
          width: outSize.width || Math.min(size.width, maxDimension),
          height: outSize.height || Math.min(size.height, maxDimension),
        }
      }
    } catch (error) {
      if (format !== 'webp') throw error
      // Some minimal Electron builds may not decode WebP via nativeImage; fall through to validated WebP strip.
    }
  }

  // Pure-Node normalization fallback (used in vitest/Node tests without Electron).
  if (format === 'png' && parsedPng) {
    const rgba = decodePngToRgba(parsedPng)
    if (rgba) {
      let outW = sourceWidth
      let outH = sourceHeight
      let outRgba = rgba
      if (sourceWidth > maxDimension || sourceHeight > maxDimension) {
        const scale = maxDimension / Math.max(sourceWidth, sourceHeight)
        outW = Math.max(1, Math.round(sourceWidth * scale))
        outH = Math.max(1, Math.round(sourceHeight * scale))
        outRgba = resizeRgba(rgba, sourceWidth, sourceHeight, outW, outH)
      }
      return {
        bytes: encodeRgbaToCleanPng(outRgba, outW, outH),
        ext: '.png',
        mimeType: 'image/png',
        width: outW,
        height: outH,
      }
    }
    return {
      bytes: stripPngMetadataOnly(parsedPng),
      ext: '.png',
      mimeType: 'image/png',
      width: sourceWidth,
      height: sourceHeight,
    }
  }

  if (format === 'jpeg') {
    return {
      bytes: stripJpegMetadata(bytes),
      ext: '.jpg',
      mimeType: 'image/jpeg',
      width: sourceWidth,
      height: sourceHeight,
    }
  }

  return {
    bytes: stripWebpMetadata(bytes),
    ext: '.webp',
    mimeType: 'image/webp',
    width: sourceWidth,
    height: sourceHeight,
  }
}

export function botAvatarDir(homeDir: string): string {
  return path.join(homeDir, BOT_AVATAR_DIR_NAME)
}

function isInsideDir(dirPath: string, candidatePath: string): boolean {
  const resolvedDir = path.resolve(dirPath)
  const resolvedCandidate = path.resolve(candidatePath)
  const prefix = resolvedDir.endsWith(path.sep) ? resolvedDir : `${resolvedDir}${path.sep}`
  return resolvedCandidate.startsWith(prefix)
}

/** Write a normalized avatar image atomically to `<homeDir>/avatar/avatar-<version><ext>`. */
export async function saveBotAvatarImageFile(
  homeDir: string,
  normalized: NormalizedBotAvatarImage,
): Promise<{ version: string; filePath: string; mimeType: NormalizedBotAvatarImage['mimeType'] }> {
  const dir = botAvatarDir(homeDir)
  await fs.mkdir(dir, { recursive: true })
  const hashPrefix = createHash('sha256').update(normalized.bytes).digest('hex').slice(0, 16)
  const nonce = randomBytes(4).toString('hex')
  const version = `${hashPrefix}${nonce}`
  const targetPath = path.join(dir, `avatar-${version}${normalized.ext}`)
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`
  try {
    await fs.writeFile(tmpPath, normalized.bytes)
    await fs.rename(tmpPath, targetPath)
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined)
    throw error
  }
  return { version, filePath: targetPath, mimeType: normalized.mimeType }
}

/** Delete old or all avatar files under `<homeDir>/avatar/`. Never throws. */
export async function cleanupBotAvatarFiles(homeDir: string, keepVersion: string | null): Promise<void> {
  const dir = botAvatarDir(homeDir)
  try {
    const entries = await fs.readdir(dir)
    const keepPrefix = keepVersion && isValidBotAvatarImageVersion(keepVersion) ? `avatar-${keepVersion}.` : null
    for (const entry of entries) {
      if (keepPrefix && entry.startsWith(keepPrefix)) continue
      const target = path.join(dir, entry)
      if (!isInsideDir(dir, target)) continue
      await fs.rm(target, { force: true }).catch(() => undefined)
    }
    if (!keepPrefix) {
      const remaining = await fs.readdir(dir).catch(() => [])
      if (remaining.length === 0) {
        await fs.rmdir(dir).catch(() => undefined)
      }
    }
  } catch {
    // Directory may not exist; nothing to clean up.
  }
}

const AVATAR_CANDIDATES: ReadonlyArray<{ ext: '.png' | '.jpg' | '.webp'; mimeType: 'image/png' | 'image/jpeg' | 'image/webp' }> = [
  { ext: '.png', mimeType: 'image/png' },
  { ext: '.jpg', mimeType: 'image/jpeg' },
  { ext: '.webp', mimeType: 'image/webp' },
]

/**
 * Resolve the on-disk avatar file for `(homeDir, version)` with strict version
 * format checking and realpath containment inside `<homeDir>/avatar/`.
 */
export function resolveBotAvatarImageFile(
  homeDir: string,
  version: string | null | undefined,
): ResolvedBotAvatarFile | null {
  if (!isValidBotAvatarImageVersion(version)) return null
  const dir = botAvatarDir(homeDir)
  if (!existsSync(dir)) return null
  let realDir: string
  try {
    realDir = realpathSync(dir)
  } catch {
    return null
  }
  for (const candidate of AVATAR_CANDIDATES) {
    const filePath = path.join(dir, `avatar-${version}${candidate.ext}`)
    if (!isInsideDir(dir, filePath) || !existsSync(filePath)) continue
    try {
      const realFile = realpathSync(filePath)
      if (!isInsideDir(realDir, realFile)) continue
      return { filePath: realFile, mimeType: candidate.mimeType, ext: candidate.ext }
    } catch {
      continue
    }
  }
  return null
}
