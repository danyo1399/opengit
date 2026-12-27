import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  type AgentAttachment,
  type AgentModelInfo,
} from '../src/shared/agentChat'
import {
  classifyAttachmentKind,
  formatAttachmentBytes,
  formatAttachmentStorageName,
  inferMimeTypeFromName,
  sanitizeAttachmentFilename,
  type BotAttachmentRecord,
} from '../src/shared/bots'
import { activityLog, clearActivity } from '../src/main/activity'
import type {
  AgentChatSessionEvent,
  AgentChatSessionHandle,
  AiBackend,
  AiCompleteOptions,
} from '../src/main/aiBackend'
import {
  describeImageAttachment,
  extractAttachmentContent,
  extractDocumentViaSidecar,
  resolveExtractorBinary,
} from '../src/main/botAttachmentExtractor'
import {
  buildAttachmentsManifest,
  copyAttachmentsToBotStore,
} from '../src/main/botAttachmentStore'
import { createBotsApi } from '../src/main/bots'
import { BOTS_MIGRATIONS, BOTS_SCHEMA_VERSION, openBotsDb } from '../src/main/botsDb'
import { BotToolRegistry } from '../src/main/botToolRegistry'
import { createAttachmentBotTools } from '../src/main/botAttachmentTools'
import { createRetrievalBotTools } from '../src/main/botTools'
import { migrateDatabase } from '../src/main/db/migrator'
import { configureSqliteConnection, openSqliteConnection } from '../src/main/db/sqlite'

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

const VISION_MODEL: AgentModelInfo = {
  provider: 'mock',
  providerName: 'Mock',
  id: 'vision-1',
  name: 'Vision 1',
  images: true,
}

const TEXT_MODEL: AgentModelInfo = {
  provider: 'mock',
  providerName: 'Mock',
  id: 'text-1',
  name: 'Text 1',
  images: false,
}

const tempDirs: string[] = []
const closeables: Array<() => void> = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error('Timed out waiting for condition')
}

async function makeMockSidecarScript(dir: string, code: string): Promise<string> {
  const isWin = process.platform === 'win32'
  if (isWin) {
    const jsPath = path.join(dir, 'mock-extract.cjs')
    const cmdPath = path.join(dir, 'mock-extract.cmd')
    await fs.writeFile(jsPath, code, 'utf8')
    await fs.writeFile(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, 'utf8')
    return cmdPath
  }
  const scriptPath = path.join(dir, 'mock-extract')
  await fs.writeFile(scriptPath, `#!/usr/bin/env node\n${code}\n`, { encoding: 'utf8', mode: 0o755 })
  return scriptPath
}

function createFakeBackend(options: {
  models?: AgentModelInfo[]
  onComplete?: (req: AiCompleteOptions) => Promise<string>
  onPrompt?: (
    message: string,
    images: Array<{ type: 'image'; data: string; mimeType: string }> | undefined,
    emit: (event: AgentChatSessionEvent) => void,
    setBusy: (busy: boolean) => void,
  ) => Promise<void>
}) {
  const models = options.models ?? [VISION_MODEL, TEXT_MODEL]
  const prompts: Array<{ message: string; images?: Array<{ type: 'image'; data: string; mimeType: string }> }> = []
  const steerCalls: Array<{ message: string; images?: Array<{ type: 'image'; data: string; mimeType: string }> }> = []
  const completeCalls: AiCompleteOptions[] = []
  let activeEmit: ((event: AgentChatSessionEvent) => void) | null = null
  let activeAbort: (() => void) | null = null
  let busy = false

  const backend: AiBackend = {
    async listCatalogProviders() {
      return []
    },
    async listAvailableModels() {
      return models
    },
    async listChatModels() {
      return models
    },
    async resolveModel(preferred) {
      if (preferred) return models.find((m) => m.provider === preferred.provider && m.id === preferred.id) ?? null
      return models[0] ?? null
    },
    async complete(req) {
      completeCalls.push(req)
      const text = options.onComplete ? await options.onComplete(req) : 'Image shows a red pixel.'
      return { text, model: models[0] }
    },
    async runReadOnlyTask() {
      throw new Error('unused')
    },
    async syncSettings() {},
    async createChatSession(sessionOpts) {
      const listeners = new Set<(event: AgentChatSessionEvent) => void>()
      const emit = (event: AgentChatSessionEvent) => {
        for (const l of listeners) l(event)
      }
      activeEmit = emit
      let currentModel = sessionOpts.preferredModel
        ? models.find((m) => m.provider === sessionOpts.preferredModel!.provider && m.id === sessionOpts.preferredModel!.id) ?? models[0]
        : models[0]
      const handle: AgentChatSessionHandle = {
        get model() {
          return currentModel ?? null
        },
        get isStreaming() {
          return busy
        },
        sessionFile: sessionOpts.sessionFile,
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        async prepareAttachments(atts: AgentAttachment[]) {
          const images: Array<{ type: 'image'; data: string; mimeType: string }> = []
          const shown = []
          for (const att of atts) {
            if ('path' in att) {
              const name = path.basename(att.path)
              const kind = classifyAttachmentKind(inferMimeTypeFromName(name), name)
              if (kind === 'image') {
                const raw = await fs.readFile(att.path)
                const data = raw.toString('base64')
                const mimeType = inferMimeTypeFromName(name, 'image/png')
                images.push({ type: 'image', data, mimeType })
                shown.push({ name, path: att.path, image: `data:${mimeType};base64,${data}` })
              } else {
                shown.push({ name, path: att.path })
              }
            }
          }
          return { text: '', images, shown }
        },
        async prepareImageForModel(filePath) {
          const raw = await fs.readFile(filePath)
          return { data: raw.toString('base64'), mimeType: inferMimeTypeFromName(filePath, 'image/png') }
        },
        async prompt(message, images) {
          prompts.push({ message, images })
          if (options.onPrompt) {
            await options.onPrompt(message, images, emit, (next) => {
              busy = next
            })
            return
          }
          busy = true
          emit({ type: 'text', delta: 'Received attachments.' })
          emit({ type: 'message_end' })
          busy = false
          emit({ type: 'settled', aborted: false })
        },
        async steer(message, images) {
          steerCalls.push({ message, images })
        },
        clearQueue() {},
        async abort() {
          activeAbort?.()
          busy = false
          emit({ type: 'settled', aborted: true })
        },
        async setModel(provider, id) {
          const found = models.find((m) => m.provider === provider && m.id === id)
          if (!found) throw new Error('missing model')
          currentModel = found
          return found
        },
        async syncModel() {},
        dispose() {
          listeners.clear()
        },
      }
      return handle
    },
    shutdown() {},
  }

  return {
    backend,
    prompts,
    steerCalls,
    completeCalls,
    emitActive: (event: AgentChatSessionEvent) => activeEmit?.(event),
    setAbortHandler: (fn: () => void) => {
      activeAbort = fn
    },
  }
}

beforeEach(() => {
  clearActivity('bot')
})

afterEach(async () => {
  for (const fn of closeables.splice(0)) fn()
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true })
  }
  clearActivity('bot')
})

describe('attachment naming and classification helpers', () => {
  it('sanitizes unsafe characters, preserves extensions, and caps filename length', () => {
    expect(sanitizeAttachmentFilename('My Report: Q4_2026?.pdf')).toBe('My-Report-Q4_2026.pdf')
    expect(sanitizeAttachmentFilename('a/b/c\\..\\evil<name>*.docx')).toBe('evil-name.docx')
    expect(sanitizeAttachmentFilename('   ...   ')).toBe('file')
    const long = sanitizeAttachmentFilename(`${'a'.repeat(120)}.markdown`)
    expect(long.length).toBeLessThanOrEqual(80)
    expect(long.endsWith('.markdown')).toBe(true)
  })

  it('formats unique storage names with zero-padded seq and shortId', () => {
    expect(formatAttachmentStorageName(1, 'Ab12Cd', 'notes.txt')).toBe('0001-ab12cd-notes.txt')
    expect(formatAttachmentStorageName(42, 'ff00ee11', 'scan copy.pdf')).toBe('0042-ff00ee11-scan-copy.pdf')
  })

  it('classifies images, videos, audio, documents, and text files accurately', () => {
    expect(classifyAttachmentKind('image/png', 'x.bin')).toBe('image')
    expect(classifyAttachmentKind('image/svg+xml', 'icon.svg')).toBe('text')
    expect(classifyAttachmentKind('application/octet-stream', 'icon.svg')).toBe('text')
    expect(classifyAttachmentKind('application/octet-stream', 'clip.mp4')).toBe('video')
    expect(classifyAttachmentKind('audio/mpeg', 'memo.bin')).toBe('audio')
    expect(classifyAttachmentKind('application/pdf', 'spec.pdf')).toBe('document')
    expect(classifyAttachmentKind('text/plain', 'notes.txt')).toBe('text')
    expect(classifyAttachmentKind('application/octet-stream', 'blob.dat')).toBe('file')
    expect(formatAttachmentBytes(0)).toBe('0 B')
    expect(formatAttachmentBytes(2048)).toBe('2.0 KB')
    expect(formatAttachmentBytes(5 * 1024 * 1024)).toBe('5.0 MB')
  })
})

describe('schema v7 -> v8 migration and bot_attachments FTS5', () => {
  it('migrates v7 bots.sqlite to v8 and keeps FTS synchronized on insert, update, search, delete, and bot cascade', async () => {
    const dir = await makeTempDir('opengit-att-v8-')
    const dbPath = path.join(dir, 'bots.sqlite')
    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, { name: 'bots', migrations: BOTS_MIGRATIONS.slice(0, 7) })
    raw.prepare(
      `INSERT INTO bots (id, name, created_at, updated_at, profile, greeted, unread)
       VALUES (?, ?, ?, ?, ?, 0, 0)`,
    ).run('bot-a', 'Bot A', 1000, 1000, 'A')
    raw.prepare(
      `INSERT INTO bots (id, name, created_at, updated_at, profile, greeted, unread)
       VALUES (?, ?, ?, ?, ?, 0, 0)`,
    ).run('bot-b', 'Bot B', 1000, 1000, 'B')
    raw.close()

    const db = openBotsDb(dbPath)
    closeables.push(() => db.close())
    expect(db.getSchemaVersion()).toBe(BOTS_SCHEMA_VERSION)
    expect(BOTS_SCHEMA_VERSION).toBe(24)

    const msgId = db.insertMessage('bot-a', { kind: 'user', text: 'See attached', at: 1100 }, 1100)
    const rec: BotAttachmentRecord = {
      id: 'att-1',
      botId: 'bot-a',
      messageId: msgId,
      storedName: '0001-aaaa-roadmap.pdf',
      storedPath: path.join(dir, '0001-aaaa-roadmap.pdf'),
      originalPath: '/src/roadmap.pdf',
      originalName: 'roadmap.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 4096,
      kind: 'document',
      extractionStatus: 'pending',
      extractionError: null,
      extractedText: '',
      imageDescription: '',
      createdAt: 1100,
    }
    db.insertAttachment(rec)
    expect(db.searchAttachments('bot-a', { query: 'roadmap' })).toHaveLength(1)
    expect(db.searchAttachments('bot-b', { query: 'roadmap' })).toHaveLength(0)

    db.updateAttachmentExtraction('bot-a', 'att-1', {
      extractionStatus: 'done',
      extractedText: 'Phoenix migration milestone scheduled for Q3.',
    })
    const hits = db.searchAttachments('bot-a', { query: 'Phoenix milestone' })
    expect(hits).toHaveLength(1)
    expect(hits[0].attachmentId).toBe('att-1')
    expect(hits[0].messageId).toBe(msgId)
    expect(() => db.verifyFtsIntegrity()).not.toThrow()

    // Deleting the attachment removes it from DB and FTS but keeps bot_messages intact.
    const removed = db.deleteAttachment('bot-a', 'att-1')
    expect(removed?.id).toBe('att-1')
    expect(db.searchAttachments('bot-a', { query: 'Phoenix' })).toHaveLength(0)
    expect(db.readMessage('bot-a', msgId)?.text).toBe('See attached')
    expect(() => db.verifyFtsIntegrity()).not.toThrow()

    // Deleting a bot cleans up attachment FTS entries cleanly.
    db.insertAttachment({ ...rec, id: 'att-2', storedName: '0002-bbbb-plan.pdf' })
    expect(db.deleteBot('bot-a')).toBe(true)
    expect(() => db.verifyFtsIntegrity()).not.toThrow()
  })
})

describe('opengit-extract sidecar runner & image descriptions', () => {
  it('handles unavailable binary, success JSON, failure JSON, and timeout cleanly', async () => {
    const dir = await makeTempDir('opengit-extract-runner-')
    const doc = path.join(dir, 'sample.pdf')
    await fs.writeFile(doc, '%PDF-1.4 stub', 'utf8')

    expect(resolveExtractorBinary(null)).toBeNull()
    const unavailable = await extractDocumentViaSidecar(doc, { binaryPath: null })
    expect(unavailable.status).toBe('unavailable')

    const okBin = await makeMockSidecarScript(
      dir,
      `process.stdout.write(JSON.stringify({ ok: true, markdown: "# Title\\n\\nExtracted Zephyr text", truncated: false }) + "\\n");`,
    )
    const okRes = await extractDocumentViaSidecar(doc, { binaryPath: okBin })
    expect(okRes).toEqual({ status: 'done', text: '# Title\n\nExtracted Zephyr text' })

    const failBin = await makeMockSidecarScript(
      dir,
      `process.stdout.write(JSON.stringify({ ok: false, error: "Corrupt PDF header" }) + "\\n"); process.exit(1);`,
    )
    const failRes = await extractDocumentViaSidecar(doc, { binaryPath: failBin })
    expect(failRes).toEqual({ status: 'failed', error: 'Corrupt PDF header' })

    const slowBin = await makeMockSidecarScript(dir, `setTimeout(() => {}, 10000);`)
    const timeoutRes = await extractDocumentViaSidecar(doc, { binaryPath: slowBin, timeoutMs: 200 })
    expect(timeoutRes.status).toBe('failed')
    expect(timeoutRes.error).toMatch(/timed out/i)

    // Plain-text files <= 200 KB index directly without needing the sidecar.
    const txt = path.join(dir, 'notes.txt')
    await fs.writeFile(txt, 'Direct plain-text indexing works offline.', 'utf8')
    const txtRes = await extractAttachmentContent(
      { storedPath: txt, kind: 'text', sizeBytes: 41 },
      { binaryPath: null },
    )
    expect(txtRes).toEqual({ status: 'done', text: 'Direct plain-text indexing works offline.' })

    // Plain-text files > 200 KB fall back to the sidecar (unavailable when binaryPath is null).
    const bigTxtRes = await extractAttachmentContent(
      { storedPath: txt, kind: 'text', sizeBytes: 250_000 },
      { binaryPath: null },
    )
    expect(bigTxtRes.status).toBe('unavailable')

    // Video attachments are metadata-only (skipped).
    const vidRes = await extractAttachmentContent(
      { storedPath: doc, kind: 'video', sizeBytes: 100 },
      { binaryPath: okBin },
    )
    expect(vidRes.status).toBe('skipped')
  })

  it('retries image description once on failure and skips when no vision model exists', async () => {
    const dir = await makeTempDir('opengit-img-desc-')
    const imgPath = path.join(dir, 'shot.png')
    await fs.writeFile(imgPath, Buffer.from(TINY_PNG_BASE64, 'base64'))

    let calls = 0
    const retryFake = createFakeBackend({
      models: [VISION_MODEL],
      onComplete: async () => {
        calls++
        if (calls === 1) throw new Error('transient timeout')
        return 'A dashboard showing revenue metrics.'
      },
    })
    const res = await describeImageAttachment(
      { storedPath: imgPath, originalName: 'shot.png', mimeType: 'image/png' },
      { backend: retryFake.backend, preferredModel: VISION_MODEL },
    )
    expect(calls).toBe(2)
    expect(res).toEqual({ status: 'done', description: 'A dashboard showing revenue metrics.' })
    expect(retryFake.completeCalls[0].images).toHaveLength(1)

    const noVisionFake = createFakeBackend({ models: [TEXT_MODEL] })
    const skipped = await describeImageAttachment(
      { storedPath: imgPath, originalName: 'shot.png', mimeType: 'image/png' },
      { backend: noVisionFake.backend, preferredModel: TEXT_MODEL },
    )
    expect(skipped.status).toBe('skipped')

    // Explicit null from prepareImageForModel must NOT fall back to unresized raw bytes.
    const resizerNull = await describeImageAttachment(
      { storedPath: imgPath, originalName: 'shot.png', mimeType: 'image/png' },
      {
        backend: retryFake.backend,
        preferredModel: VISION_MODEL,
        prepareImageForModel: async () => null,
      },
    )
    expect(resizerNull.status).toBe('failed')
  })
})

describe('copy-on-attach storage, extraction, tools, queueing, and audit logging', () => {
  it('copies same-named files uniquely, sends manifest, extracts asynchronously, generates post-turn image description, and supports hard delete with audit trail', async () => {
    const dataDir = await makeTempDir('opengit-bots-att-data-')
    const folderA = await makeTempDir('opengit-src-a-')
    const folderB = await makeTempDir('opengit-src-b-')
    const pdfA = path.join(folderA, 'report.pdf')
    const pdfB = path.join(folderB, 'report.pdf')
    const imgFile = path.join(folderA, 'diagram.png')
    const vidFile = path.join(folderA, 'demo.mp4')
    await fs.writeFile(pdfA, '%PDF-A stub', 'utf8')
    await fs.writeFile(pdfB, '%PDF-B stub', 'utf8')
    await fs.writeFile(imgFile, Buffer.from(TINY_PNG_BASE64, 'base64'))
    await fs.writeFile(vidFile, Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]))

    const mockBin = await makeMockSidecarScript(
      dataDir,
      `const fs = require('fs');
       const content = fs.readFileSync(process.argv[2], 'utf8');
       const tag = content.includes('PDF-A') ? 'AlphaQuartz' : 'BetaTopaz';
       process.stdout.write(JSON.stringify({ ok: true, markdown: '# Report\\n\\nKeyword: ' + tag, truncated: false }) + '\\n');`,
    )

    const fake = createFakeBackend({
      models: [VISION_MODEL],
      onComplete: async () => 'Architecture diagram highlighting EmeraldGateway service.',
    })
    const events: Array<{ type: string; payload: unknown }> = []
    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      extractorBinary: mockBin,
      emitEvent: (type, payload) => events.push({ type, payload }),
    })
    closeables.push(() => manager.shutdown())

    const bot = await manager.api.create({ name: 'Docs Bot', about: 'Helpful assistant.' })
    await manager.api.prompt(bot.id, 'Please inspect these', {
      attachments: [{ path: pdfA }, { path: pdfB }, { path: imgFile }, { path: vidFile }],
    })

    // Manifest sent to model; all four files copied into <botHome>/attachments/ with unique names.
    expect(fake.prompts).toHaveLength(1)
    expect(fake.prompts[0].message).toContain('<attachments-manifest>')
    expect(fake.prompts[0].message).toContain('bot_read_attachment')
    expect(fake.prompts[0].message).not.toContain('AlphaQuartz') // never auto-inlined!
    expect(fake.prompts[0].images).toHaveLength(1)

    const attDir = path.join(bot.homeDir, 'attachments')
    const diskEntries = await fs.readdir(attDir, { withFileTypes: true })
    const diskFiles = diskEntries.filter((entry) => entry.isFile()).map((entry) => entry.name)
    expect(diskFiles).toHaveLength(4)

    // Wait for async PDF extraction + post-turn image description.
    await waitFor(async () => {
      const list = await manager.api.listAttachments(bot.id)
      const pdfs = list.attachments.filter((a) => a.kind === 'document')
      const imgs = list.attachments.filter((a) => a.kind === 'image')
      return (
        pdfs.length === 2 &&
        pdfs.every((p) => p.extractionStatus === 'done') &&
        imgs.length === 1 &&
        imgs[0].extractionStatus === 'done'
      )
    })

    const listed = await manager.api.listAttachments(bot.id)
    expect(listed.attachments).toHaveLength(4)
    expect(listed.totalSizeBytes).toBeGreaterThan(0)
    // List/broadcast responses must omit full extractedText / imageDescription payloads and expose flags instead.
    expect(listed.attachments.every((a) => a.extractedText === '' && a.imageDescription === '')).toBe(true)
    const videoRec = listed.attachments.find((a) => a.kind === 'video')!
    expect(videoRec.extractionStatus).toBe('skipped')

    const pdfSummaries = listed.attachments.filter((a) => a.kind === 'document')
    expect(pdfSummaries.every((p) => p.hasExtractedText === true)).toBe(true)
    const fullPdfs = await Promise.all(pdfSummaries.map((p) => manager.api.getAttachment(bot.id, p.id)))
    const pdfRecA = fullPdfs.find((a) => a?.extractedText.includes('AlphaQuartz'))!
    const imgSummary = listed.attachments.find((a) => a.kind === 'image')!
    expect(imgSummary.hasImageDescription).toBe(true)
    const imgRec = (await manager.api.getAttachment(bot.id, imgSummary.id))!
    expect(pdfRecA.originalPath).toBe(pdfA)
    expect(imgRec.imageDescription).toContain('EmeraldGateway')

    // Verify slim detail omits eager attachments array, exposes counts + referenced metadata, and user messages remain linked.
    const detail = await manager.api.open(bot.id)
    expect(detail.attachments).toBeUndefined()
    expect(detail.counts?.attachments).toBe(4)
    const refValues = Object.values(detail.referencedAttachments ?? {}).filter(
      (a): a is BotAttachmentRecord => a !== null,
    )
    expect(refValues.length).toBeGreaterThan(0)
    expect(refValues.every((a) => a.extractedText === '' && a.imageDescription === '')).toBe(true)
    const listedAgain = await manager.api.listAttachments(bot.id)
    expect(listedAgain.attachments).toHaveLength(4)
    expect(listedAgain.attachments.every((a) => a.extractedText === '' && a.imageDescription === '')).toBe(true)
    const userItem = detail.transcript.items.find((i) => i.kind === 'user')
    expect(userItem?.kind === 'user' && userItem.attachments?.every((a) => Boolean(a.attachmentId))).toBe(true)

    // Broadcast events also omit full extracted text payloads.
    const attBroadcasts = events.filter((e) => e.type === 'bots:attachments')
    expect(attBroadcasts.length).toBeGreaterThan(0)
    const lastBroadcast = attBroadcasts.at(-1)!.payload as { attachments: BotAttachmentRecord[] }
    expect(lastBroadcast.attachments.every((a) => a.extractedText === '' && a.imageDescription === '')).toBe(true)

    // Delete via user IPC -> hard delete DB + FTS + file, leaves message intact, logs user audit entry.
    expect(existsSync(pdfRecA.storedPath)).toBe(true)
    expect(await manager.api.deleteAttachment(bot.id, pdfRecA.id)).toBe(true)
    expect(existsSync(pdfRecA.storedPath)).toBe(false)
    const afterDelete = await manager.api.listAttachments(bot.id)
    expect(afterDelete.attachments.some((a) => a.id === pdfRecA.id)).toBe(false)
    const botActivity = activityLog('bot')
    expect(botActivity.some((e) => e.label.includes('User') && e.detail.includes(pdfRecA.id))).toBe(true)
  })

  it('queues user prompts with attachments when the bot is busy and cleans up on abort', async () => {
    const dataDir = await makeTempDir('opengit-bots-att-queue-')
    const srcDir = await makeTempDir('opengit-bots-att-qsrc-')
    const file1 = path.join(srcDir, 'note.txt')
    await fs.writeFile(file1, 'Queued attachment body', 'utf8')

    let releaseFirst!: () => void
    const firstTurnDone = new Promise<void>((r) => {
      releaseFirst = r
    })
    let turnCount = 0
    const fake = createFakeBackend({
      models: [VISION_MODEL],
      onPrompt: async (_msg, _imgs, emit, setBusy) => {
        const myTurn = ++turnCount
        setBusy(true)
        if (myTurn === 1) {
          await firstTurnDone
        }
        emit({ type: 'text', delta: `Reply ${myTurn}` })
        emit({ type: 'message_end' })
        setBusy(false)
        emit({ type: 'settled', aborted: false })
      },
    })
    const events: Array<{ type: string; payload: { event?: { type: string } } }> = []
    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      extractorBinary: null,
      emitEvent: (type, payload) => events.push({ type, payload: payload as { event?: { type: string } } }),
    })
    closeables.push(() => manager.shutdown())

    const bot = await manager.api.create({ name: 'Queue Bot', about: '' })
    const p1 = manager.api.prompt(bot.id, 'First message')
    await waitFor(() => turnCount === 1)

    // Second prompt while busy MUST queue instead of throwing!
    await expect(
      manager.api.prompt(bot.id, '', { attachments: [{ path: file1 }] }),
    ).resolves.toBeUndefined()
    expect(events.some((e) => e.type === 'bots:event' && e.payload.event?.type === 'queued')).toBe(true)

    releaseFirst()
    await p1
    await waitFor(() => turnCount === 2)

    const listed = await manager.api.listAttachments(bot.id)
    expect(listed.attachments).toHaveLength(1)
    expect(listed.attachments[0].messageId).not.toBeNull()

    // Now test abort cleanup: queue an attachment while turn 3 is held, then abort -> unlinked attachment & file removed.
    let releaseThird!: () => void
    const thirdHeld = new Promise<void>((r) => {
      releaseThird = r
    })
    const file2 = path.join(srcDir, 'aborted-note.txt')
    await fs.writeFile(file2, 'Should be cleaned up on abort', 'utf8')
    const abortDataDir = await makeTempDir('opengit-bots-att-abort-')
    let abortTurn = 0
    const abortFake = createFakeBackend({
      models: [VISION_MODEL],
      onPrompt: async (_msg, _imgs, emit, setBusy) => {
        abortTurn++
        setBusy(true)
        await thirdHeld
        emit({ type: 'text', delta: 'done' })
        emit({ type: 'message_end' })
        setBusy(false)
        emit({ type: 'settled', aborted: false })
      },
    })
    abortFake.setAbortHandler(() => releaseThird())
    const abortMgr = createBotsApi({
      backend: abortFake.backend,
      dataDir: () => abortDataDir,
      extractorBinary: null,
      emitEvent: () => {},
    })
    closeables.push(() => abortMgr.shutdown())

    const abortBot = await abortMgr.api.create({ name: 'Abort Bot', about: '' })
    const firstP = abortMgr.api.prompt(abortBot.id, 'Hold this turn')
    await waitFor(() => abortTurn === 1)
    await abortMgr.api.prompt(abortBot.id, '', { attachments: [{ path: file2 }] })
    const beforeAbort = await abortMgr.api.listAttachments(abortBot.id)
    expect(beforeAbort.attachments).toHaveLength(1)
    const abortStoredPath = beforeAbort.attachments[0].storedPath
    expect(existsSync(abortStoredPath)).toBe(true)

    await abortMgr.api.abort(abortBot.id)
    await firstP
    await waitFor(async () => (await abortMgr.api.listAttachments(abortBot.id)).attachments.length === 0)
    await waitFor(() => !existsSync(abortStoredPath))
  })

  it('cleans up unlinked attachments on removeQueued and links steered image attachments on steer_delivered', async () => {
    const dataDir = await makeTempDir('opengit-bots-att-steer-')
    const srcDir = await makeTempDir('opengit-bots-att-steer-src-')
    const removedFile = path.join(srcDir, 'remove-me.txt')
    await fs.writeFile(removedFile, 'Remove this queued attachment', 'utf8')
    const steeredImage = path.join(srcDir, 'steer-pic.png')
    await fs.writeFile(steeredImage, Buffer.from(TINY_PNG_BASE64, 'base64'))

    let releaseFirst!: () => void
    const firstTurnDone = new Promise<void>((r) => {
      releaseFirst = r
    })
    let turnCount = 0
    const fake = createFakeBackend({
      models: [VISION_MODEL],
      onComplete: async () => 'Steered image description',
      onPrompt: async (_msg, _imgs, emit, setBusy) => {
        turnCount++
        setBusy(true)
        if (turnCount === 1) await firstTurnDone
        emit({ type: 'text', delta: `Reply ${turnCount}` })
        emit({ type: 'message_end' })
        setBusy(false)
        emit({ type: 'settled', aborted: false })
      },
    })
    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      extractorBinary: null,
      emitEvent: () => {},
    })
    closeables.push(() => manager.shutdown())

    const bot = await manager.api.create({ name: 'Steer Att Bot', about: '' })
    const p1 = manager.api.prompt(bot.id, 'First turn')
    await waitFor(() => turnCount === 1)

    // Queue a text file and remove it -> row + stored file must be deleted.
    // Also link a second attachment to a skill (messageId === null, knowledgeId !== null)
    // and verify unlinked cleanup NEVER deletes knowledge-owned attachments.
    const skill = await manager.api.saveSkill(bot.id, {
      name: 'cleanup-guard',
      description: 'Verifies knowledge attachments survive unlinked cleanup',
      content: 'Keep my attachment safe.',
      addAttachments: [{ path: removedFile }],
    })
    const skillAtt = (await manager.api.listAttachments(bot.id)).attachments.find((a) => a.knowledgeId === skill.id)!
    expect(skillAtt).toBeDefined()
    expect(skillAtt.messageId).toBeNull()
    expect(existsSync(skillAtt.storedPath)).toBe(true)

    await manager.api.prompt(bot.id, '', { attachments: [{ path: removedFile }] })
    const withRemoved = await manager.api.listAttachments(bot.id)
    expect(withRemoved.attachments).toHaveLength(2)
    const unlinkedAtt = withRemoved.attachments.find((a) => a.knowledgeId === null)!
    const removedStoredPath = unlinkedAtt.storedPath
    expect(existsSync(removedStoredPath)).toBe(true)

    const removeQueueId = (await manager.api.open(bot.id)).transcript.queued![0].id
    await manager.api.removeQueued(bot.id, removeQueueId)
    await waitFor(async () => (await manager.api.listAttachments(bot.id)).attachments.length === 1)
    await waitFor(() => !existsSync(removedStoredPath))
    expect(existsSync(skillAtt.storedPath)).toBe(true)

    // Clean up the skill before continuing the steer test so attachment count assertions stay exact.
    expect(await manager.api.deleteKnowledge(bot.id, skill.id)).toBe(true)
    await waitFor(() => !existsSync(skillAtt.storedPath))
    expect((await manager.api.listAttachments(bot.id)).attachments).toHaveLength(0)

    // Queue an image attachment, steer it, deliver steer, and verify linking + post-turn description.
    await manager.api.prompt(bot.id, 'Inspect steered image', { attachments: [{ path: steeredImage }] })
    const steerQueueId = (await manager.api.open(bot.id)).transcript.queued![0].id
    await manager.api.steerQueued(bot.id, steerQueueId)
    expect(fake.steerCalls).toHaveLength(1)
    expect(fake.steerCalls[0].message).toContain('steer-pic.png')
    expect(fake.steerCalls[0].images).toHaveLength(1)

    fake.emitActive({ type: 'steer_delivered' })
    const afterSteer = await manager.api.listAttachments(bot.id)
    expect(afterSteer.attachments).toHaveLength(1)
    expect(afterSteer.attachments[0].messageId).not.toBeNull()

    releaseFirst()
    await p1
    await waitFor(async () => {
      const att = (await manager.api.listAttachments(bot.id)).attachments[0]
      return att?.extractionStatus === 'done' && att?.hasImageDescription === true
    })
    const described = await manager.api.getAttachment(bot.id, afterSteer.attachments[0].id)
    expect(described?.imageDescription).toBe('Steered image description')
  })

  it('supports bot_search_history additive attachment hits, bot_read_attachment image tool-results, bot_attachment_add, and bot_attachment_delete', async () => {
    const dir = await makeTempDir('opengit-att-tools-')
    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    closeables.push(() => db.close())
    db.insertBot({
      id: 'tool-bot',
      name: 'Tool Bot',
      parentBotId: null,
      createdAt: 1000,
      updatedAt: 1000,
      about: '',
      model: null,
      reasoningEffort: null,
      settings: { showThinkingAndTools: false },
      piSessionFile: null,
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
    })

    const homeDir = path.join(dir, 'home')
    await fs.mkdir(homeDir, { recursive: true })
    const reportPath = path.join(homeDir, 'export.md')
    await fs.writeFile(reportPath, '# Export\n\nSecretKeywordOrion99', 'utf8')
    const pngPath = path.join(homeDir, 'chart.png')
    await fs.writeFile(pngPath, Buffer.from(TINY_PNG_BASE64, 'base64'))

    const registry = new BotToolRegistry()
    registry.registerAll(createRetrievalBotTools({ getDb: () => db }))
    registry.registerAll(
      createAttachmentBotTools({
        getDb: () => db,
        getHomeDir: () => homeDir,
        activeModelSupportsImages: () => true,
      }),
    )

    const ctx = {
      botId: 'tool-bot',
      botName: 'Tool Bot',
      homeDir,
      profileIdentity: { profileId: 'p', profileName: 'P', authorName: 'A', email: 'a@b.c' },
      emit: () => {},
    }

    const addDoc = await registry.executeTool('bot_attachment_add', { path: reportPath }, ctx)
    expect(addDoc.isError).toBeUndefined()
    const docId = (addDoc.details as { attachmentId: string }).attachmentId
    db.updateAttachmentExtraction('tool-bot', docId, {
      extractionStatus: 'done',
      extractedText: 'SecretKeywordOrion99',
    })

    // Extensionless display name preserves source file's MIME/kind.
    const pdfSrc = path.join(homeDir, 'q4-source.pdf')
    await fs.writeFile(pdfSrc, '%PDF-1.4 stub', 'utf8')
    const addPdfNamed = await registry.executeTool('bot_attachment_add', { path: pdfSrc, name: 'Q4 Report' }, ctx)
    expect(addPdfNamed.details).toMatchObject({ mimeType: 'application/pdf', kind: 'document' })

    const addImg = await registry.executeTool('bot_attachment_add', { path: pngPath }, ctx)
    const imgId = (addImg.details as { attachmentId: string }).attachmentId

    const search = await registry.executeTool('bot_search_history', { query: 'SecretKeywordOrion99' }, ctx)
    const searchDetails = search.details as { attachments: Array<{ attachmentId: string }> }
    expect(searchDetails.attachments).toHaveLength(1)
    expect(searchDetails.attachments[0].attachmentId).toBe(docId)

    const readImg = await registry.executeTool('bot_read_attachment', { attachmentId: imgId }, ctx)
    expect(readImg.images).toHaveLength(1)
    expect(readImg.images![0].mimeType).toBe('image/png')

    // Non-vision model omits raw image bytes and explains why.
    const textOnlyRegistry = new BotToolRegistry()
    textOnlyRegistry.registerAll(
      createAttachmentBotTools({
        getDb: () => db,
        getHomeDir: () => homeDir,
        activeModelSupportsImages: () => false,
      }),
    )
    const readImgTextOnly = await textOnlyRegistry.executeTool('bot_read_attachment', { attachmentId: imgId }, ctx)
    expect(readImgTextOnly.images).toBeUndefined()
    expect(readImgTextOnly.text).toContain('does not support image inputs')

    // Explicit null from prepareImageForModel omits image instead of sending unresized raw bytes.
    const nullResizerRegistry = new BotToolRegistry()
    nullResizerRegistry.registerAll(
      createAttachmentBotTools({
        getDb: () => db,
        getHomeDir: () => homeDir,
        activeModelSupportsImages: () => true,
        getPrepareImageForModel: () => async () => null,
      }),
    )
    const readImgNullResizer = await nullResizerRegistry.executeTool('bot_read_attachment', { attachmentId: imgId }, ctx)
    expect(readImgNullResizer.images).toBeUndefined()
    expect(readImgNullResizer.text).toContain('could not be read or converted')

    const del = await registry.executeTool('bot_attachment_delete', { attachmentId: docId }, ctx)
    expect(del.isError).toBeUndefined()
    expect(db.getAttachment('tool-bot', docId)).toBeNull()
    const activity = activityLog('bot')
    expect(activity.some((e) => e.label.includes('Tool Bot') && e.label.includes('Delete bot attachment'))).toBe(true)
    expect(activity.some((e) => e.label.includes('Tool Bot') && e.label.includes('Add bot attachment'))).toBe(true)

    // 20-attachment cap enforced and manifest marks omitted inline images accurately.
    const many = Array.from({ length: 21 }, (_, idx) => ({ path: path.join(homeDir, `f-${idx}.txt`) }))
    await expect(
      copyAttachmentsToBotStore({
        botId: 'tool-bot',
        homeDir,
        attachments: many,
        store: db,
        prepareAttachments: async () => ({ text: '', images: [], shown: [] }),
      }),
    ).rejects.toThrow(/at most 20/)

    const omittedManifest = buildAttachmentsManifest([db.getAttachment('tool-bot', imgId)!], new Set([imgId]))
    expect(omittedManifest).toContain('could not be prepared inline')
  })
})
