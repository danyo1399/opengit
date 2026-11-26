import { describe, expect, it } from 'vitest'
import { decodeText, detectEncoding, encodeText } from '../src/encoding'

const bytes = (...list: number[]): Uint8Array => Uint8Array.from(list)
const hex = (value: Uint8Array): string => [...value].map((byte) => byte.toString(16).padStart(2, '0')).join(' ')
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text)

/** UTF-16 as it is written to a file: a mark, then each code unit in the byte order. */
const utf16 = (text: string, little: boolean): Uint8Array => {
  const units = Buffer.from(text, 'utf16le')
  if (!little) units.swap16()
  return Uint8Array.from([...(little ? [0xff, 0xfe] : [0xfe, 0xff]), ...units])
}

describe('detectEncoding', () => {
  it('reads the byte-order mark first', () => {
    expect(detectEncoding(bytes(0xef, 0xbb, 0xbf, 0x61))).toBe('utf-8-bom')
    expect(detectEncoding(bytes(0xff, 0xfe, 0x61, 0x00))).toBe('utf-16le')
    expect(detectEncoding(bytes(0xfe, 0xff, 0x00, 0x61))).toBe('utf-16be')
  })

  it('then UTF-8 where the bytes are that, and Windows-1252 for anything else', () => {
    expect(detectEncoding(utf8('plain ASCII'))).toBe('utf-8')
    expect(detectEncoding(utf8('café — ünïcødé ✓ 日本語'))).toBe('utf-8')
    expect(detectEncoding(bytes(0x63, 0x61, 0x66, 0xe9))).toBe('windows-1252')
    expect(detectEncoding(new Uint8Array())).toBe('utf-8')
  })
})

describe('decodeText and encodeText', () => {
  const text = 'héllo — ünïcødé ✓ 日本語\nsecond line\r\n'

  it('read and write UTF-8, with or without a mark, as it is written', () => {
    expect(detectEncoding(utf8(text))).toBe('utf-8')
    expect(decodeText(utf8(text), 'utf-8')).toBe(text)
    expect(hex(encodeText(text, 'utf-8'))).toBe(hex(utf8(text)))
    const marked = bytes(0xef, 0xbb, 0xbf, ...utf8(text))
    expect(decodeText(marked, 'utf-8-bom')).toBe(text)
    expect(hex(encodeText(text, 'utf-8-bom'))).toBe(hex(marked))
  })

  it('read and write UTF-16 in either byte order, with its mark, as Node writes it', () => {
    for (const encoding of ['utf-16le', 'utf-16be'] as const) {
      const written = utf16(text, encoding === 'utf-16le')
      expect(detectEncoding(written), encoding).toBe(encoding)
      expect(decodeText(written, encoding)).toBe(text)
      expect(hex(encodeText(text, encoding))).toBe(hex(written))
    }
  })

  it('write Windows-1252 back as the same bytes, whichever they were', () => {
    // Every byte there is, mark and control characters included.
    const every = Uint8Array.from({ length: 256 }, (_, byte) => byte)
    expect(hex(encodeText(decodeText(every, 'windows-1252'), 'windows-1252'))).toBe(hex(every))
    expect(decodeText(bytes(0x63, 0x61, 0x66, 0xe9, 0x80), 'windows-1252')).toBe('café€')
  })

  it('write a character Windows-1252 has no byte for as a question mark', () => {
    expect(hex(encodeText('a日b', 'windows-1252'))).toBe('61 3f 62')
  })
})
