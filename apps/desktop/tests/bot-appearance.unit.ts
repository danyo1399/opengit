import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { deflateSync } from 'node:zlib'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentModelInfo } from '../src/shared/agentChat'
import {
  BOT_AVATAR_COLORS,
  BOT_AVATAR_EMOJIS,
  BOT_AVATAR_MAX_BYTES,
  botAvatarMediaUrl,
  defaultBotSettings,
  fallbackBotAvatarColor,
  fallbackBotAvatarEmoji,
  legacyBotAvatarColorId,
  normalizeBotAvatarFields,
  pickNextBotAvatarDefaults,
  segmentGraphemes,
  validateBotAvatarEmoji,
  validateBotAvatarImageFile,
  type BotSummary,
} from '../src/shared/bots'
import { sanitizeBotSummaryForWeb } from '../src/shared/remoteWeb'
import type { AiBackend } from '../src/main/aiBackend'
import { botAvatarDir, processBotAvatarImage, resolveBotAvatarImageFile } from '../src/main/botAvatar'
import { BotMediaRegistry, handleBotMediaRequest, probeImageDimensions } from '../src/main/botMedia'
import { createBotsApi } from '../src/main/bots'
import { BOTS_MIGRATIONS, BOTS_SCHEMA_VERSION, openBotsDb } from '../src/main/botsDb'
import { migrateDatabase } from '../src/main/db/migrator'
import { configureSqliteConnection, openSqliteConnection } from '../src/main/db/sqlite'
import { BotAvatar } from '../src/renderer/src/components/bots/BotAvatar'
import { BotAppearancePicker } from '../src/renderer/src/components/bots/BotAppearancePicker'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    await fn?.()
  }
})

async function makeTempDir(prefix = 'opengit-bot-avatar-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

const TEST_MODEL: AgentModelInfo = {
  provider: 'standin',
  providerName: 'Stand-in',
  id: 'stand-in',
  name: 'Stand-in',
  reasoning: false,
  images: true,
}

function makeStubBackend(): AiBackend {
  return {
    async listCatalogProviders() {
      return []
    },
    async listAvailableModels() {
      return [TEST_MODEL]
    },
    async listChatModels() {
      return [TEST_MODEL]
    },
    async resolveModel() {
      return TEST_MODEL
    },
    async complete() {
      throw new Error('not implemented')
    },
    async runReadOnlyTask() {
      throw new Error('not implemented')
    },
    async syncSettings() {},
    async createChatSession() {
      throw new Error('not implemented')
    },
    shutdown() {},
  }
}

// IEEE 802.3 CRC-32 helper for crafting synthetic valid PNG test fixtures.
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  Buffer.from(type, 'ascii').copy(out, 4)
  data.copy(out, 8)
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length)
  return out
}

function makeSyntheticPng(
  width: number,
  height: number,
  options: { extraChunks?: Array<{ type: string; data: Buffer }>; rgba?: [number, number, number, number] } = {},
): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6 // RGBA
  const [r, g, b, a] = options.rgba ?? [60, 140, 220, 255]
  const stride = width * 4
  const scanlines = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) {
    scanlines[y * (stride + 1)] = 0
    for (let x = 0; x < width; x++) {
      const off = y * (stride + 1) + 1 + x * 4
      scanlines[off] = r
      scanlines[off + 1] = g
      scanlines[off + 2] = b
      scanlines[off + 3] = a
    }
  }
  const chunks: Buffer[] = [sig, pngChunk('IHDR', ihdr)]
  for (const extra of options.extraChunks ?? []) {
    chunks.push(pngChunk(extra.type, extra.data))
  }
  chunks.push(pngChunk('IDAT', deflateSync(scanlines)))
  chunks.push(pngChunk('IEND', Buffer.alloc(0)))
  return Buffer.concat(chunks)
}

function makeSyntheticJpegWithExif(width: number, height: number, exifText: string): Buffer {
  const soi = Buffer.from([0xff, 0xd8])
  const app0 = Buffer.from([
    0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  ])
  const exifBody = Buffer.from(`Exif\0\0${exifText}`, 'utf8')
  const app1 = Buffer.alloc(4 + exifBody.length)
  app1[0] = 0xff
  app1[1] = 0xe1
  app1.writeUInt16BE(2 + exifBody.length, 2)
  exifBody.copy(app1, 4)

  const comBody = Buffer.from('Secret-Comment-Metadata', 'utf8')
  const com = Buffer.alloc(4 + comBody.length)
  com[0] = 0xff
  com[1] = 0xfe
  com.writeUInt16BE(2 + comBody.length, 2)
  comBody.copy(com, 4)

  const sof0 = Buffer.alloc(13)
  sof0[0] = 0xff
  sof0[1] = 0xc0
  sof0.writeUInt16BE(11, 2)
  sof0[4] = 8
  sof0.writeUInt16BE(height, 5)
  sof0.writeUInt16BE(width, 7)
  sof0[9] = 1
  sof0[10] = 1
  sof0[11] = 0x11
  sof0[12] = 0

  const sos = Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x7f, 0xff, 0xd9])
  return Buffer.concat([soi, app0, app1, com, sof0, sos])
}

function makeSyntheticWebpWithExif(width: number, height: number, options: { animated?: boolean; exifText?: string } = {}): Buffer {
  const chunks: Buffer[] = []
  const vp8xData = Buffer.alloc(10)
  let flags = 0
  if (options.animated) flags |= 0x02
  if (options.exifText) flags |= 0x08
  vp8xData[0] = flags
  vp8xData.writeUIntLE(width - 1, 4, 3)
  vp8xData.writeUIntLE(height - 1, 7, 3)
  const vp8xHdr = Buffer.alloc(8)
  vp8xHdr.write('VP8X', 0, 'ascii')
  vp8xHdr.writeUInt32LE(vp8xData.length, 4)
  chunks.push(vp8xHdr, vp8xData)

  // Minimal VP8L chunk carrying dimensions
  const vp8lData = Buffer.alloc(16)
  vp8lData[0] = 0x2f
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14)
  vp8lData.writeUInt32LE(bits >>> 0, 1)
  const vp8lHdr = Buffer.alloc(8)
  vp8lHdr.write('VP8L', 0, 'ascii')
  vp8lHdr.writeUInt32LE(vp8lData.length, 4)
  chunks.push(vp8lHdr, vp8lData)

  if (options.exifText) {
    const exif = Buffer.from(options.exifText, 'utf8')
    const exifHdr = Buffer.alloc(8)
    exifHdr.write('EXIF', 0, 'ascii')
    exifHdr.writeUInt32LE(exif.length, 4)
    chunks.push(exifHdr, exif)
    if ((exif.length & 1) === 1) chunks.push(Buffer.from([0x00]))
  }

  const body = Buffer.concat(chunks)
  const riff = Buffer.alloc(12)
  riff.write('RIFF', 0, 'ascii')
  riff.writeUInt32LE(4 + body.length, 4)
  riff.write('WEBP', 8, 'ascii')
  return Buffer.concat([riff, body])
}

describe('shared bot appearance helpers', () => {
  it('defines a 10-color palette and curated single-grapheme emoji list', () => {
    expect(BOT_AVATAR_COLORS).toHaveLength(10)
    expect(new Set(BOT_AVATAR_COLORS.map((c) => c.id)).size).toBe(10)
    expect(BOT_AVATAR_EMOJIS.length).toBeGreaterThanOrEqual(32)
    expect(BOT_AVATAR_EMOJIS.length).toBeLessThanOrEqual(48)
    expect(new Set(BOT_AVATAR_EMOJIS).size).toBe(BOT_AVATAR_EMOJIS.length)
    for (const emoji of BOT_AVATAR_EMOJIS) {
      expect(segmentGraphemes(emoji)).toHaveLength(1)
      expect(validateBotAvatarEmoji(emoji)).toEqual({ ok: true, emoji })
    }
  })

  it('validates single-grapheme emojis including compound ZWJ, skin-tone, flag, and keycap emojis and rejects invalid input', () => {
    for (const valid of ['🚀', '👨‍👩‍👧‍👦', '👩🏽‍💻', '🇺🇸', '1️⃣', '🛠️', ' 🦖 ']) {
      const res = validateBotAvatarEmoji(valid)
      expect(res.ok, `expected "${valid}" to be valid`).toBe(true)
    }
    for (const invalid of ['', '   ', '\n\t', 'ab', 'hello', '🤖🔥', 'a b', '\u0000', '🚀\u0007', '\u200b', '\u202e']) {
      const res = validateBotAvatarEmoji(invalid)
      expect(res.ok, `expected ${JSON.stringify(invalid)} to be rejected`).toBe(false)
    }
  })

  it('auto-assigns least-used colors and emojis across all profile bots with deterministic tie-breaking', () => {
    const first = pickNextBotAvatarDefaults([])
    expect(first).toEqual({ avatarColor: BOT_AVATAR_COLORS[0].id, avatarEmoji: BOT_AVATAR_EMOJIS[0] })

    const existing: Array<{ avatarColor: string; avatarEmoji: string }> = []
    const assignedColors: string[] = []
    const assignedEmojis: string[] = []
    for (let i = 0; i < BOT_AVATAR_COLORS.length; i++) {
      const next = pickNextBotAvatarDefaults(existing)
      assignedColors.push(next.avatarColor)
      assignedEmojis.push(next.avatarEmoji)
      existing.push(next)
    }
    // First 10 bots all get distinct colors and distinct emojis.
    expect(new Set(assignedColors).size).toBe(BOT_AVATAR_COLORS.length)
    expect(new Set(assignedEmojis).size).toBe(BOT_AVATAR_COLORS.length)

    // 11th bot wraps deterministically to the first least-used color while still picking an unused emoji.
    const eleventh = pickNextBotAvatarDefaults(existing)
    expect(eleventh.avatarColor).toBe(BOT_AVATAR_COLORS[0].id)
    expect(assignedEmojis).not.toContain(eleventh.avatarEmoji)
  })

  it('validates client image files before upload', () => {
    expect(validateBotAvatarImageFile({ name: 'a.png', type: 'image/png', size: 1024 })).toBeUndefined()
    expect(validateBotAvatarImageFile({ name: 'a.jpg', type: 'image/jpeg', size: 1024 })).toBeUndefined()
    expect(validateBotAvatarImageFile({ name: 'a.webp', type: 'image/webp', size: 1024 })).toBeUndefined()
    expect(validateBotAvatarImageFile({ name: 'empty.png', type: 'image/png', size: 0 })).toMatch(/empty/i)
    expect(
      validateBotAvatarImageFile({ name: 'huge.png', type: 'image/png', size: BOT_AVATAR_MAX_BYTES + 1 }),
    ).toMatch(/5\.0 MB|5 MB/i)
    expect(validateBotAvatarImageFile({ name: 'icon.svg', type: 'image/svg+xml', size: 256 })).toMatch(/SVG/i)
    expect(validateBotAvatarImageFile({ name: 'anim.gif', type: 'image/gif', size: 256 })).toMatch(/GIF/i)
    expect(validateBotAvatarImageFile({ name: 'doc.pdf', type: 'application/pdf', size: 256 })).toMatch(/Unsupported/i)
  })

  it('normalizes legacy null/invalid fields and falls back deterministically', () => {
    const normalized = normalizeBotAvatarFields(
      { avatarKind: 'image', avatarColor: null, avatarEmoji: 'two chars', avatarImageVersion: null },
      'bot-deleted-1',
    )
    expect(normalized).toEqual({
      avatarKind: 'emoji',
      avatarColor: fallbackBotAvatarColor('bot-deleted-1'),
      avatarEmoji: fallbackBotAvatarEmoji('bot-deleted-1'),
      avatarImageVersion: null,
    })
  })
})

describe('bots.sqlite v17 -> v18 migration and appearance persistence', () => {
  it('migrates a real v17 database to v18 preserving all existing data, backfilling recognizable colors and distinct emojis, and staying replay-safe', async () => {
    const dir = await makeTempDir('opengit-v17-v18-')
    const dbPath = path.join(dir, 'bots.sqlite')

    // Build a real v17 database with bots, groups, messages, knowledge, pins, and attachments.
    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, { name: 'bots', migrations: BOTS_MIGRATIONS.slice(0, 17) })
    raw
      .prepare(
        `INSERT INTO bot_groups (id, name, position, collapsed, created_at, updated_at)
         VALUES ('grp-eng', 'Engineering', 0, 0, 1000, 1000)`,
      )
      .run()
    const insertLegacyBot = raw.prepare(
      `INSERT INTO bots (id, name, parent_bot_id, group_id, created_at, updated_at, profile, settings, mcp_servers, greeted, unread, pinned)
       VALUES (?, ?, ?, ?, ?, ?, ?, '{}', '[]', 0, 1, ?)`,
    )
    insertLegacyBot.run('bot-first', 'First', null, 'grp-eng', 1000, 1000, 'Profile 1', 1)
    insertLegacyBot.run('bot-second', 'Second', null, null, 2000, 2000, 'Profile 2', 0)
    insertLegacyBot.run('bot-sub', 'Sub', 'bot-first', null, 3000, 3000, 'Profile 3', 0)
    const msgId = Number(
      raw
        .prepare(
          `INSERT INTO bot_messages (bot_id, role, kind, payload, search_text, at)
           VALUES ('bot-first', 'user', 'text', ?, 'hello world', 1500)`,
        )
        .run(JSON.stringify({ kind: 'user', text: 'hello world', at: 1500 })).lastInsertRowid,
    )
    raw.prepare('INSERT INTO bot_messages_fts(rowid, search_text) VALUES (?, ?)').run(msgId, 'hello world')
    raw
      .prepare(
        `INSERT INTO bot_message_pins (bot_id, message_id, pinned_at, pinned_by_kind, pinned_by_name)
         VALUES ('bot-first', ?, 1600, 'user', 'You')`,
      )
      .run(msgId)
    raw.close()

    const db = openBotsDb(dbPath)
    cleanups.push(() => db.close())
    expect(db.getSchemaVersion()).toBe(BOTS_SCHEMA_VERSION)
    expect(BOTS_SCHEMA_VERSION).toBe(18)

    const b1 = db.getBot('bot-first')!
    const b2 = db.getBot('bot-second')!
    const b3 = db.getBot('bot-sub')!

    // Existing data preserved
    expect(b1.profile).toBe('Profile 1')
    expect(b1.groupId).toBe('grp-eng')
    expect(b1.pinned).toBe(true)
    expect(db.listGroups()).toHaveLength(1)
    expect(db.listMessages('bot-first')).toHaveLength(1)
    expect(db.listPinnedMessages('bot-first')).toHaveLength(1)

    // Backfilled colors preserve legacy deterministic tones and emojis are distinct in creation order
    expect(b1.avatarKind).toBe('emoji')
    expect(b1.avatarColor).toBe(legacyBotAvatarColorId('bot-first'))
    expect(b1.avatarImageVersion).toBeNull()
    expect(b2.avatarColor).toBe(legacyBotAvatarColorId('bot-second'))
    expect(b3.avatarColor).toBe(legacyBotAvatarColorId('bot-sub'))
    expect(new Set([b1.avatarEmoji, b2.avatarEmoji, b3.avatarEmoji]).size).toBe(3)
    expect(b1.avatarEmoji).toBe(BOT_AVATAR_EMOJIS[0])
    expect(b2.avatarEmoji).toBe(BOT_AVATAR_EMOJIS[1])
    expect(b3.avatarEmoji).toBe(BOT_AVATAR_EMOJIS[2])

    // Replay-safe/idempotent: give bot-first a custom image + emoji, re-run v18 up(), verify nothing clobbered
    db.updateBot('bot-first', {
      avatarKind: 'image',
      avatarColor: 'pink',
      avatarEmoji: '🦖',
      avatarImageVersion: 'abcdef0123456789abcdef01',
      updatedAt: 5000,
    })
    const replayConn = openSqliteConnection(dbPath)
    try {
      const m18 = BOTS_MIGRATIONS.find((m) => m.version === 18)!
      expect(() =>
        m18.up({ db: replayConn, fromVersion: 17, toVersion: 18, log: () => {} }),
      ).not.toThrow()
    } finally {
      replayConn.close()
    }
    const afterReplay = db.getBot('bot-first')!
    expect(afterReplay.avatarKind).toBe('image')
    expect(afterReplay.avatarColor).toBe('pink')
    expect(afterReplay.avatarEmoji).toBe('🦖')
    expect(afterReplay.avatarImageVersion).toBe('abcdef0123456789abcdef01')

    // Legacy null normalization at read time
    const nullConn = openSqliteConnection(dbPath)
    try {
      nullConn
        .prepare("UPDATE bots SET avatar_kind = 'image', avatar_color = NULL, avatar_emoji = NULL, avatar_image_version = NULL WHERE id = 'bot-second'")
        .run()
    } finally {
      nullConn.close()
    }
    const normalizedB2 = db.getBot('bot-second')!
    expect(normalizedB2.avatarKind).toBe('emoji')
    expect(normalizedB2.avatarColor).toBe(fallbackBotAvatarColor('bot-second'))
    expect(normalizedB2.avatarEmoji).toBe(fallbackBotAvatarEmoji('bot-second'))
    expect(normalizedB2.avatarImageVersion).toBeNull()
  })
})

describe('main avatar image processing, storage, service, and opengit-media://avatar protocol', () => {
  it('validates, resizes oversized PNGs to <=256px, strips metadata from PNG/JPEG/WebP, and rejects SVG/GIF/APNG/animated WebP/spoofed/corrupt/oversized inputs', async () => {
    // 1. PNG 512x300 with tEXt & eXIf metadata -> resized to 256x150 and metadata stripped
    const bigPng = makeSyntheticPng(512, 300, {
      extraChunks: [
        { type: 'tEXt', data: Buffer.from('Author\0Secret-User-Name', 'latin1') },
        { type: 'eXIf', data: Buffer.from('GPS-Location-12345', 'latin1') },
      ],
    })
    const processedPng = await processBotAvatarImage(bigPng)
    expect(processedPng.mimeType).toBe('image/png')
    expect(processedPng.width).toBe(256)
    expect(processedPng.height).toBe(150)
    expect(probeImageDimensions(processedPng.bytes)).toEqual({ width: 256, height: 150 })
    expect(processedPng.bytes.includes(Buffer.from('Secret-User-Name'))).toBe(false)
    expect(processedPng.bytes.includes(Buffer.from('GPS-Location-12345'))).toBe(false)

    // 2. JPEG with APP1 EXIF & COM comment -> metadata stripped
    const jpegWithExif = makeSyntheticJpegWithExif(120, 120, 'Camera-Serial-XYZ')
    const processedJpeg = await processBotAvatarImage(jpegWithExif)
    expect(processedJpeg.mimeType).toBe('image/jpeg')
    expect(processedJpeg.bytes.includes(Buffer.from('Camera-Serial-XYZ'))).toBe(false)
    expect(processedJpeg.bytes.includes(Buffer.from('Secret-Comment-Metadata'))).toBe(false)

    // 3. Static WebP with EXIF chunk -> metadata stripped
    const webpWithExif = makeSyntheticWebpWithExif(128, 128, { exifText: 'WebP-EXIF-Secret' })
    const processedWebp = await processBotAvatarImage(webpWithExif)
    expect(processedWebp.mimeType).toBe('image/webp')
    expect(processedWebp.bytes.includes(Buffer.from('WebP-EXIF-Secret'))).toBe(false)

    // 4. Reject SVG, GIF, APNG, animated WebP, oversized, empty, MIME-spoofed, and corrupt images
    await expect(processBotAvatarImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'))).rejects.toThrow(/SVG/i)
    await expect(processBotAvatarImage(Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;'))).rejects.toThrow(/GIF/i)
    const apng = makeSyntheticPng(32, 32, {
      extraChunks: [{ type: 'acTL', data: Buffer.from([0, 0, 0, 2, 0, 0, 0, 0]) }],
    })
    await expect(processBotAvatarImage(apng)).rejects.toThrow(/APNG/i)
    const animWebp = makeSyntheticWebpWithExif(64, 64, { animated: true })
    await expect(processBotAvatarImage(animWebp)).rejects.toThrow(/Animated WebP/i)
    await expect(processBotAvatarImage(Buffer.alloc(0))).rejects.toThrow(/empty/i)
    await expect(processBotAvatarImage(Buffer.alloc(BOT_AVATAR_MAX_BYTES + 1, 0x41))).rejects.toThrow(/5 MB/i)
    await expect(processBotAvatarImage(Buffer.from('not really a png file'))).rejects.toThrow(/Unsupported|invalid/i)
    // Corrupt PNG (valid signature + IHDR + broken zlib IDAT)
    const corruptPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk('IHDR', Buffer.from([0, 0, 0, 16, 0, 0, 0, 16, 8, 6, 0, 0, 0])),
      pngChunk('IDAT', Buffer.from('not-valid-zlib-data')),
      pngChunk('IEND', Buffer.alloc(0)),
    ])
    await expect(processBotAvatarImage(corruptPng)).rejects.toThrow(/Corrupt PNG/i)
  })

  it('auto-assigns across profile bots and sub-bots, manages image lifecycle/cleanup/fallback/broadcasts, isolates profiles, and blocks writes when degraded', async () => {
    const profileA = await makeTempDir('opengit-avatar-profileA-')
    const profileB = await makeTempDir('opengit-avatar-profileB-')
    const broadcasts: BotSummary[][] = []

    const serviceA = createBotsApi({
      backend: makeStubBackend(),
      dataDir: () => profileA,
      emitEvent: (event, payload) => {
        if (event === 'bots:list') broadcasts.push((payload as { bots: BotSummary[] }).bots)
      },
    })
    cleanups.push(() => serviceA.shutdown())
    await serviceA.ready

    const serviceB = createBotsApi({
      backend: makeStubBackend(),
      dataDir: () => profileB,
    })
    cleanups.push(() => serviceB.shutdown())
    await serviceB.ready

    // Create top-level bots and a sub-bot: all count toward least-used color/emoji in profileA.
    const b1 = await serviceA.api.create({ name: 'Alpha', profile: 'First' })
    const b2 = await serviceA.api.create({ name: 'Beta', profile: 'Second' })
    const sub = await serviceA.api.create({ name: 'Child', profile: 'Sub-bot', parentBotId: b1.id })
    expect(new Set([b1.avatarColor, b2.avatarColor, sub.avatarColor]).size).toBe(3)
    expect(new Set([b1.avatarEmoji, b2.avatarEmoji, sub.avatarEmoji]).size).toBe(3)

    // Profile B is isolated and starts from the first palette color + first curated emoji.
    const bOtherProfile = await serviceB.api.create({ name: 'Other', profile: 'Isolated' })
    expect(bOtherProfile.avatarColor).toBe(BOT_AVATAR_COLORS[0].id)
    expect(bOtherProfile.avatarEmoji).toBe(BOT_AVATAR_EMOJIS[0])

    // Explicit duplicates are allowed; explicit invalid values are rejected.
    const dup = await serviceA.api.create({
      name: 'Duplicate',
      profile: 'Explicit dup',
      avatarColor: b1.avatarColor,
      avatarEmoji: b1.avatarEmoji,
    })
    expect(dup.avatarColor).toBe(b1.avatarColor)
    expect(dup.avatarEmoji).toBe(b1.avatarEmoji)
    await expect(
      serviceA.api.create({ name: 'BadColor', profile: '', avatarColor: 'neon-pink' as never }),
    ).rejects.toThrow(/Invalid avatar color/i)
    await expect(
      serviceA.api.create({ name: 'BadEmoji', profile: '', avatarEmoji: 'two words' }),
    ).rejects.toThrow(/emoji/i)

    // Upload image -> stored under <botHome>/avatar/, NOT in bot_attachments, no base64/path in summary.
    const png1 = makeSyntheticPng(64, 64, { rgba: [200, 40, 40, 255] })
    const withImg1 = await serviceA.api.setAvatarImage(b1.id, { bytes: png1, mimeType: 'image/png', fileName: 'pic1.png' })
    expect(withImg1.avatarKind).toBe('image')
    expect(withImg1.avatarColor).toBe(b1.avatarColor)
    expect(withImg1.avatarEmoji).toBe(b1.avatarEmoji)
    expect(withImg1.avatarImageVersion).toBeTruthy()
    const v1 = withImg1.avatarImageVersion!
    const file1 = resolveBotAvatarImageFile(withImg1.homeDir, v1)
    expect(file1).not.toBeNull()
    expect(existsSync(file1!.filePath)).toBe(true)
    expect((await serviceA.api.listAttachments(b1.id)).attachments).toHaveLength(0)

    const webDto = sanitizeBotSummaryForWeb(withImg1)
    expect(JSON.stringify(webDto)).not.toContain(profileA)
    expect(JSON.stringify(webDto)).not.toContain('data:image/')
    expect(webDto.avatarKind).toBe('image')
    expect(webDto.avatarImageVersion).toBe(v1)

    // Updating color while image is active retains image + changes color + broadcasts.
    const countBeforeUpdate = broadcasts.length
    const recolored = await serviceA.api.update(b1.id, { avatarColor: 'purple' })
    expect(recolored.avatarColor).toBe('purple')
    expect(recolored.avatarKind).toBe('image')
    expect(recolored.avatarImageVersion).toBe(v1)
    expect(broadcasts.length).toBeGreaterThan(countBeforeUpdate)

    // Replace image -> new version (cache-busting) and old file deleted.
    const png2 = makeSyntheticPng(64, 64, { rgba: [40, 200, 80, 255] })
    const withImg2 = await serviceA.api.setAvatarImage(b1.id, { bytes: png2, mimeType: 'image/png', fileName: 'pic2.png' })
    const v2 = withImg2.avatarImageVersion!
    expect(v2).not.toBe(v1)
    expect(existsSync(file1!.filePath)).toBe(false)
    const file2 = resolveBotAvatarImageFile(withImg2.homeDir, v2)
    expect(file2).not.toBeNull()
    expect(existsSync(file2!.filePath)).toBe(true)

    // Test opengit-media://avatar/<botId>?v=<version> protocol validation, headers, caching, and containment.
    const okRes = await serviceA.handleMediaRequest(new Request(botAvatarMediaUrl(b1.id, v2)))
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get('content-type')).toBe('image/png')
    expect(okRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(okRes.headers.get('cache-control')).toContain('immutable')
    expect((await okRes.arrayBuffer()).byteLength).toBeGreaterThan(0)

    const headRes = await serviceA.handleMediaRequest(new Request(botAvatarMediaUrl(b1.id, v2), { method: 'HEAD' }))
    expect(headRes.status).toBe(200)
    expect((await headRes.arrayBuffer()).byteLength).toBe(0)

    // Stale version, missing version, invalid botId, and emoji-only bot are rejected.
    expect((await serviceA.handleMediaRequest(new Request(botAvatarMediaUrl(b1.id, v1)))).status).toBe(404)
    expect((await serviceA.handleMediaRequest(new Request(`opengit-media://avatar/${b1.id}`))).status).toBe(404)
    expect((await serviceA.handleMediaRequest(new Request('opengit-media://avatar/..%2Fetc?v=abcdef0123456789'))).status).toBe(400)
    expect((await serviceA.handleMediaRequest(new Request(botAvatarMediaUrl(b2.id, v2)))).status).toBe(404)

    // Missing image file on disk falls back cleanly to emoji + color in BotSummary.
    await fs.rm(file2!.filePath, { force: true })
    const listAfterMissing = await serviceA.api.list()
    const missingBot = listAfterMissing.bots.find((b) => b.id === b1.id)!
    expect(missingBot.avatarKind).toBe('emoji')
    expect(missingBot.avatarColor).toBe('purple')
    expect(missingBot.avatarEmoji).toBe(b1.avatarEmoji)
    expect(missingBot.avatarImageVersion).toBeNull()

    // Re-upload and remove image -> reverts to retained emoji + color and cleans files.
    const withImg3 = await serviceA.api.setAvatarImage(b1.id, { bytes: png1 })
    expect(withImg3.avatarKind).toBe('image')
    const removed = await serviceA.api.removeAvatarImage(b1.id)
    expect(removed.avatarKind).toBe('emoji')
    expect(removed.avatarColor).toBe('purple')
    expect(removed.avatarEmoji).toBe(b1.avatarEmoji)
    expect(removed.avatarImageVersion).toBeNull()
    expect(existsSync(botAvatarDir(b1.homeDir))).toBe(false)

    // Upload image then delete bot -> cleans up avatar directory completely.
    const bDel = await serviceA.api.create({ name: 'DeleteMe', profile: '' })
    await serviceA.api.setAvatarImage(bDel.id, { bytes: png1 })
    expect(existsSync(botAvatarDir(bDel.homeDir))).toBe(true)
    await serviceA.api.delete(bDel.id)
    expect(existsSync(bDel.homeDir)).toBe(false)

    // Degraded DB blocks appearance writes.
    const degradedDir = await makeTempDir('opengit-avatar-degraded-')
    const degradedDbPath = path.join(degradedDir, 'bots.sqlite')
    const futureRaw = openSqliteConnection(degradedDbPath)
    futureRaw.exec('PRAGMA user_version = 999;')
    futureRaw.close()
    const degradedService = createBotsApi({
      backend: makeStubBackend(),
      dataDir: () => degradedDir,
    })
    cleanups.push(() => degradedService.shutdown())
    await degradedService.ready
    await expect(degradedService.api.update('any-bot', { avatarColor: 'red' })).rejects.toThrow(/read-only|disabled|newer/i)
    await expect(degradedService.api.setAvatarImage('any-bot', { bytes: png1 })).rejects.toThrow(/read-only|disabled|newer/i)
    await expect(degradedService.api.removeAvatarImage('any-bot')).rejects.toThrow(/read-only|disabled|newer/i)
  })

  it('rejects symlink escape inside avatar directory', async () => {
    const dir = await makeTempDir('opengit-avatar-symlink-')
    const dbPath = path.join(dir, 'bots.sqlite')
    const db = openBotsDb(dbPath)
    cleanups.push(() => db.close())
    const version = 'abcdef0123456789abcdef01'
    db.insertBot({
      id: 'bot-sym',
      name: 'Sym',
      createdAt: 1000,
      updatedAt: 1000,
      profile: '',
      model: null,
      reasoningEffort: null,
      settings: defaultBotSettings(),
      piSessionFile: null,
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
      avatarKind: 'image',
      avatarColor: 'blue',
      avatarEmoji: '🤖',
      avatarImageVersion: version,
    })
    const homeDir = path.join(dir, 'bots', 'bot-sym')
    const avatarFolder = botAvatarDir(homeDir)
    await fs.mkdir(avatarFolder, { recursive: true })
    const secretFile = path.join(dir, 'outside-secret.png')
    await fs.writeFile(secretFile, makeSyntheticPng(16, 16))
    await fs.symlink(secretFile, path.join(avatarFolder, `avatar-${version}.png`))

    const res = await handleBotMediaRequest(new Request(botAvatarMediaUrl('bot-sym', version)), {
      getDb: () => db,
      getHomeDir: () => homeDir,
      mediaRegistry: new BotMediaRegistry(),
    })
    expect(res.status).toBe(404)
  })
})

describe('desktop BotAvatar and BotAppearancePicker rendering', () => {
  it('renders emoji and image avatars with data-avatar-kind, data-avatar-color, zero inline styles, and busy/waiting badges', () => {
    const emojiHtml = renderToStaticMarkup(
      createElement(BotAvatar, {
        bot: {
          id: 'bot-1',
          name: 'Alpha',
          avatarKind: 'emoji',
          avatarColor: 'teal',
          avatarEmoji: '🦊',
          avatarImageVersion: null,
          busy: true,
          waitingApproval: false,
        },
        size: 'md',
      }),
    )
    expect(emojiHtml).toContain('data-avatar-kind="emoji"')
    expect(emojiHtml).toContain('data-avatar-color="teal"')
    expect(emojiHtml).toContain('🦊')
    expect(emojiHtml).toContain('data-testid="bot-working-indicator"')
    expect(emojiHtml).not.toContain('style=')

    const imageHtml = renderToStaticMarkup(
      createElement(BotAvatar, {
        bot: {
          id: 'bot-2',
          name: 'Beta',
          avatarKind: 'image',
          avatarColor: 'purple',
          avatarEmoji: '🤖',
          avatarImageVersion: 'abcdef0123456789abcdef01',
          busy: false,
          waitingApproval: true,
        },
        size: 'lg',
      }),
    )
    expect(imageHtml).toContain('data-avatar-kind="image"')
    expect(imageHtml).toContain('data-avatar-color="purple"')
    expect(imageHtml).toContain('src="opengit-media://avatar/bot-2?v=abcdef0123456789abcdef01"')
    expect(imageHtml).toContain('data-testid="bot-waiting-indicator"')
    expect(imageHtml).not.toContain('style=')

    // Unknown/deleted origin bot falls back deterministically from ID.
    const fallbackHtml = renderToStaticMarkup(
      createElement(BotAvatar, {
        bot: { id: 'deleted-origin-99', name: 'Ghost' },
        size: 'sm',
      }),
    )
    expect(fallbackHtml).toContain('data-avatar-kind="emoji"')
    expect(fallbackHtml).toContain(`data-avatar-color="${fallbackBotAvatarColor('deleted-origin-99')}"`)
    expect(fallbackHtml).toContain(fallbackBotAvatarEmoji('deleted-origin-99'))
  })

  it('renders BotAppearancePicker with live preview, 10 color swatches, emoji grid, custom input, and image controls', () => {
    const emojiPickerHtml = renderToStaticMarkup(
      createElement(BotAppearancePicker, {
        botId: 'bot-edit',
        botName: 'Reviewer',
        draft: {
          mode: 'emoji',
          avatarColor: 'indigo',
          avatarEmoji: '🦉',
          existingImageVersion: null,
          removeExistingImage: false,
          pendingImageFile: null,
          emojiError: null,
          imageError: null,
        },
        onChange: () => {},
      }),
    )
    expect(emojiPickerHtml).toContain('data-testid="bot-appearance-preview"')
    expect(emojiPickerHtml).toContain('data-avatar-color="indigo"')
    expect(emojiPickerHtml).toContain('data-testid="bot-avatar-color-indigo"')
    expect(emojiPickerHtml).toContain('data-testid="bot-avatar-custom-emoji"')
    expect(emojiPickerHtml).not.toContain('style=')

    const imagePickerHtml = renderToStaticMarkup(
      createElement(BotAppearancePicker, {
        botId: 'bot-edit',
        botName: 'Reviewer',
        draft: {
          mode: 'image',
          avatarColor: 'amber',
          avatarEmoji: '🦉',
          existingImageVersion: 'abcdef0123456789abcdef01',
          removeExistingImage: false,
          pendingImageFile: null,
          emojiError: null,
          imageError: null,
        },
        onChange: () => {},
      }),
    )
    expect(imagePickerHtml).toContain('data-testid="bot-avatar-upload-btn"')
    expect(imagePickerHtml).toContain('Replace image…')
    expect(imagePickerHtml).toContain('data-testid="bot-avatar-remove-btn"')
    expect(imagePickerHtml).toContain('data-avatar-kind="image"')
    expect(imagePickerHtml).toContain('data-avatar-color="amber"')
  })
})
