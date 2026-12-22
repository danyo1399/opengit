/**
 * RFC 9562 UUIDv7 generator and validators.
 *
 * Pure module free of Node and DOM APIs; relies only on `globalThis.crypto`.
 * Generates monotonically increasing identifiers within the same millisecond
 * so lexicographical order matches creation order.
 */

const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

let lastTimestampMs = -1
let lastSequence = 0

function fillRandomBytes(target: Uint8Array<ArrayBuffer>): void {
  const cryptoObj = globalThis.crypto
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    cryptoObj.getRandomValues(target)
    return
  }
  throw new Error('Secure random source (crypto.getRandomValues) is unavailable.')
}

function byteToHex(byte: number): string {
  return byte.toString(16).padStart(2, '0')
}

/**
 * Generate a canonical lowercase RFC 9562 UUIDv7 string.
 *
 * Uses a 48-bit big-endian Unix epoch millisecond timestamp, version nibble `7`,
 * a 12-bit monotonic sequence counter seeded randomly on each new millisecond
 * (carrying into the timestamp on overflow), variant `10`, and 62 random bits.
 */
export function generateUuidV7(now: number = Date.now()): string {
  const rawMs = Number.isFinite(now) ? Math.max(0, Math.floor(now)) : Date.now()
  const bytes = new Uint8Array(16)
  fillRandomBytes(bytes)

  let ts: number
  let seq: number

  if (rawMs > lastTimestampMs) {
    ts = rawMs
    seq = ((bytes[6] & 0x0f) << 8) | bytes[7]
  } else {
    ts = lastTimestampMs
    seq = lastSequence + 1
    if (seq > 0x0fff) {
      ts += 1
      seq = 0
    }
  }

  lastTimestampMs = ts
  lastSequence = seq

  // 48-bit big-endian Unix epoch milliseconds
  const high = Math.floor(ts / 0x1_0000_0000)
  const low = ts >>> 0
  bytes[0] = (high >>> 8) & 0xff
  bytes[1] = high & 0xff
  bytes[2] = (low >>> 24) & 0xff
  bytes[3] = (low >>> 16) & 0xff
  bytes[4] = (low >>> 8) & 0xff
  bytes[5] = low & 0xff

  // Version 7 + 12-bit monotonic sequence (rand_a)
  bytes[6] = 0x70 | ((seq >>> 8) & 0x0f)
  bytes[7] = seq & 0xff

  // RFC 4122 / 9562 variant 0b10xx
  bytes[8] = (bytes[8] & 0x3f) | 0x80

  const hex = Array.from(bytes, byteToHex).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/** True when `value` is a syntactically valid RFC 9562 UUIDv7 string. */
export function isUuidV7(value: string): boolean {
  return UUID_V7_RE.test(value)
}

/** Extract the 48-bit Unix epoch millisecond timestamp from a UUIDv7, or `null` when invalid. */
export function uuidV7Timestamp(value: string): number | null {
  if (!isUuidV7(value)) return null
  const hex = value.replace(/-/g, '')
  const ms = Number.parseInt(hex.slice(0, 12), 16)
  return Number.isFinite(ms) ? ms : null
}
