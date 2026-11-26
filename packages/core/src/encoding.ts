/**
 * Text encodings: telling which one a file is in, and reading and writing it
 * in it. Bytes in, text out, and back; nothing here touches a file.
 *
 * Four encodings cover what people meet: UTF-8, with or without a byte-order
 * mark, UTF-16 in either byte order (which Windows writes, with a mark), and
 * Windows-1252, which stands in for every other single-byte encoding: each
 * byte is one character, so nothing is lost by reading a file as it, and
 * writing it back gives the same bytes.
 */
export type TextEncoding = 'utf-8' | 'utf-8-bom' | 'utf-16le' | 'utf-16be' | 'windows-1252'

/** The marks a file can begin with, and what each says about it. */
const MARKS: readonly [number[], TextEncoding][] = [
  [[0xef, 0xbb, 0xbf], 'utf-8-bom'],
  [[0xff, 0xfe], 'utf-16le'],
  [[0xfe, 0xff], 'utf-16be'],
]

const startsWith = (bytes: Uint8Array, mark: readonly number[]): boolean => mark.every((byte, index) => bytes[index] === byte)

const utf8 = new TextDecoder('utf-8', { fatal: true })

function validUtf8(bytes: Uint8Array): boolean {
  try {
    utf8.decode(bytes)
    return true
  } catch {
    return false
  }
}

/**
 * The encoding a file is in, as its bytes tell: a byte-order mark first, then
 * UTF-8 if the bytes are that, and Windows-1252 for anything else.
 */
export function detectEncoding(bytes: Uint8Array): TextEncoding {
  const marked = MARKS.find(([mark]) => startsWith(bytes, mark))
  if (marked) return marked[1]
  return validUtf8(bytes) ? 'utf-8' : 'windows-1252'
}

/** The text of a file's bytes in an encoding. A byte-order mark is not part of the text. */
export function decodeText(bytes: Uint8Array, encoding: TextEncoding): string {
  switch (encoding) {
    case 'utf-8':
    case 'utf-8-bom':
      // Not fatal: a file that is not UTF-8, read as it because it was asked for, has stand-ins for what cannot be read.
      return new TextDecoder('utf-8').decode(bytes)
    case 'utf-16le':
    case 'utf-16be':
      return new TextDecoder(encoding === 'utf-16le' ? 'utf-16le' : 'utf-16be').decode(bytes)
    default:
      return new TextDecoder('windows-1252').decode(bytes)
  }
}

/** Each character of Windows-1252 as the byte it is written as. */
const WINDOWS_1252: Map<string, number> = (() => {
  const table = new Map<string, number>()
  const all = new TextDecoder('windows-1252').decode(Uint8Array.from({ length: 256 }, (_, byte) => byte))
  for (let byte = 0; byte < 256; byte++) table.set(all[byte], byte)
  return table
})()

/** The bytes a text is written as in an encoding, with the byte-order mark the encoding is written with. */
export function encodeText(text: string, encoding: TextEncoding): Uint8Array {
  switch (encoding) {
    case 'utf-8':
      return new TextEncoder().encode(text)
    case 'utf-8-bom': {
      const body = new TextEncoder().encode(text)
      const bytes = new Uint8Array(3 + body.length)
      bytes.set([0xef, 0xbb, 0xbf])
      bytes.set(body, 3)
      return bytes
    }
    case 'utf-16le':
    case 'utf-16be': {
      // Two bytes a code unit, in the byte order; the mark first.
      const bytes = new Uint8Array(2 + text.length * 2)
      bytes.set(encoding === 'utf-16le' ? [0xff, 0xfe] : [0xfe, 0xff])
      for (let index = 0; index < text.length; index++) {
        const unit = text.charCodeAt(index)
        const at = 2 + index * 2
        if (encoding === 'utf-16le') bytes.set([unit & 0xff, unit >> 8], at)
        else bytes.set([unit >> 8, unit & 0xff], at)
      }
      return bytes
    }
    default: {
      const bytes = new Uint8Array(text.length)
      for (let index = 0; index < text.length; index++) {
        // A character the encoding has no byte for is written as a question mark, as it would be shown.
        bytes[index] = WINDOWS_1252.get(text[index]) ?? 0x3f
      }
      return bytes
    }
  }
}
