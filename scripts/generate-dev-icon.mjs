import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { deflateSync, inflateSync } from 'node:zlib'

export const SOURCE_ICON_RGB = [61, 155, 245]
export const DEV_ICON_TARGET_RGB = [232, 111, 31]

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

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

function crc32(buffer) {
  let crc = 0xffffffff
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function makeChunk(type, data) {
  const typeBytes = Buffer.from(type, 'ascii')
  const lengthBytes = Buffer.alloc(4)
  lengthBytes.writeUInt32BE(data.length, 0)
  const crcInput = Buffer.concat([typeBytes, data])
  const crcBytes = Buffer.alloc(4)
  crcBytes.writeUInt32BE(crc32(crcInput), 0)
  return Buffer.concat([lengthBytes, typeBytes, data, crcBytes])
}

function paethPredictor(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

function unfilterRgbaScanlines(inflated, width, height) {
  const bytesPerPixel = 4
  const stride = width * bytesPerPixel
  const expectedLength = height * (stride + 1)
  if (inflated.length !== expectedLength) {
    throw new Error(`Unexpected PNG image data size: expected ${expectedLength} bytes, got ${inflated.length}`)
  }

  const pixels = Buffer.alloc(height * stride)
  for (let y = 0; y < height; y++) {
    const filter = inflated[y * (stride + 1)]
    const srcOffset = y * (stride + 1) + 1
    const dstOffset = y * stride
    for (let x = 0; x < stride; x++) {
      const raw = inflated[srcOffset + x]
      const a = x >= bytesPerPixel ? pixels[dstOffset + x - bytesPerPixel] : 0
      const b = y > 0 ? pixels[dstOffset - stride + x] : 0
      const c = x >= bytesPerPixel && y > 0 ? pixels[dstOffset - stride + x - bytesPerPixel] : 0

      let value
      if (filter === 0) value = raw
      else if (filter === 1) value = raw + a
      else if (filter === 2) value = raw + b
      else if (filter === 3) value = raw + ((a + b) >> 1)
      else if (filter === 4) value = raw + paethPredictor(a, b, c)
      else throw new Error(`Unsupported PNG scanline filter type: ${filter}`)

      pixels[dstOffset + x] = value & 0xff
    }
  }
  return pixels
}

/**
 * Recolor an 8-bit non-interlaced RGBA PNG from `SOURCE_ICON_RGB` to `targetRgb`
 * while preserving transparency and the white foreground mark.
 */
export function recolorIconPng(sourceBuffer, targetRgb = DEV_ICON_TARGET_RGB) {
  if (!Buffer.isBuffer(sourceBuffer) || sourceBuffer.length < PNG_SIGNATURE.length) {
    throw new Error('Invalid PNG buffer')
  }
  if (!sourceBuffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    throw new Error('Input is not a valid PNG file')
  }

  let offset = PNG_SIGNATURE.length
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  let interlace = 0
  const idatChunks = []
  let seenIhdr = false
  let seenIend = false

  while (offset + 12 <= sourceBuffer.length) {
    const length = sourceBuffer.readUInt32BE(offset)
    const type = sourceBuffer.toString('ascii', offset + 4, offset + 8)
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    if (dataEnd + 4 > sourceBuffer.length) {
      throw new Error(`Truncated PNG chunk: ${type}`)
    }
    const data = sourceBuffer.subarray(dataStart, dataEnd)

    if (type === 'IHDR') {
      if (length !== 13) throw new Error(`Invalid IHDR chunk length: ${length}`)
      seenIhdr = true
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
      const compression = data[10]
      const filterMethod = data[11]
      interlace = data[12]
      if (bitDepth !== 8 || colorType !== 6 || compression !== 0 || filterMethod !== 0 || interlace !== 0) {
        throw new Error(
          `Unsupported PNG format (bitDepth=${bitDepth}, colorType=${colorType}, interlace=${interlace}); expected 8-bit non-interlaced RGBA`,
        )
      }
    } else if (type === 'IDAT') {
      idatChunks.push(data)
    } else if (type === 'IEND') {
      seenIend = true
      break
    }

    offset = dataEnd + 4
  }

  if (!seenIhdr || !seenIend || idatChunks.length === 0 || width === 0 || height === 0) {
    throw new Error('PNG is missing required IHDR, IDAT, or IEND chunks')
  }

  const inflated = inflateSync(Buffer.concat(idatChunks))
  const pixels = unfilterRgbaScanlines(inflated, width, height)

  const dr = 255 - SOURCE_ICON_RGB[0]
  const dg = 255 - SOURCE_ICON_RGB[1]
  const db = 255 - SOURCE_ICON_RGB[2]
  const denom = dr * dr + dg * dg + db * db

  const [tr, tg, tb] = targetRgb
  const stride = width * 4
  const encodedScanlines = Buffer.alloc(height * (stride + 1))

  for (let y = 0; y < height; y++) {
    const srcRow = y * stride
    const dstRow = y * (stride + 1)
    encodedScanlines[dstRow] = 0
    for (let x = 0; x < width; x++) {
      const si = srcRow + x * 4
      const di = dstRow + 1 + x * 4
      const a = pixels[si + 3]
      if (a === 0) {
        encodedScanlines[di] = 0
        encodedScanlines[di + 1] = 0
        encodedScanlines[di + 2] = 0
        encodedScanlines[di + 3] = 0
        continue
      }

      const r = pixels[si]
      const g = pixels[si + 1]
      const b = pixels[si + 2]
      const proj = ((r - SOURCE_ICON_RGB[0]) * dr + (g - SOURCE_ICON_RGB[1]) * dg + (b - SOURCE_ICON_RGB[2]) * db) / denom
      const t = Math.max(0, Math.min(1, proj))

      encodedScanlines[di] = Math.round(tr + t * (255 - tr))
      encodedScanlines[di + 1] = Math.round(tg + t * (255 - tg))
      encodedScanlines[di + 2] = Math.round(tb + t * (255 - tb))
      encodedScanlines[di + 3] = a
    }
  }

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const compressed = deflateSync(encodedScanlines, { level: 9 })
  return Buffer.concat([
    PNG_SIGNATURE,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ])
}

/**
 * Generate the local development icon from `apps/desktop/build/icon.png` into
 * `apps/desktop/build/icon-dev.png` (or custom source/output paths).
 */
export function generateDevIcon(options = {}) {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url))
  const sourcePath = options.sourcePath ?? path.join(repoRoot, 'apps', 'desktop', 'build', 'icon.png')
  const outputPath = options.outputPath ?? path.join(repoRoot, 'apps', 'desktop', 'build', 'icon-dev.png')
  const targetRgb = options.targetRgb ?? DEV_ICON_TARGET_RGB

  const sourceBuffer = readFileSync(sourcePath)
  const recolored = recolorIconPng(sourceBuffer, targetRgb)
  mkdirSync(path.dirname(outputPath), { recursive: true })
  writeFileSync(outputPath, recolored)
  return outputPath
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const outputPath = generateDevIcon()
  console.log(`Generated dev icon at ${outputPath}`)
}
