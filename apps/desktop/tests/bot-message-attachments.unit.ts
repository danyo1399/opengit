import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  applyAgentChatEvent,
  EMPTY_TRANSCRIPT,
  toolSummary,
  visibleBotTranscriptItems,
  visibleTranscriptItems,
  type AgentAttachment,
  type AgentChatEvent,
  type AgentModelInfo,
} from '../src/shared/agentChat'
import {
  botAttachmentMediaUrl,
  botAttachmentThumbnailUrl,
  formatAttachmentSummaryPreview,
  formatMediaDuration,
  type BotAttachmentRecord,
} from '../src/shared/bots'
import {
  sanitizeAttachmentForWeb,
  sanitizeChatEventForWeb,
  sanitizeTranscriptForWeb,
} from '../src/shared/remoteWeb'
import { activityLog, clearActivity } from '../src/main/activity'
import type {
  AgentChatSessionEvent,
  AgentChatSessionHandle,
  AiBackend,
  AiCompleteOptions,
} from '../src/main/aiBackend'
import {
  addAttachmentsToKnowledge,
  hardDeleteBotAttachment,
  hardDeleteBotKnowledge,
  importFileToBotAttachmentStore,
} from '../src/main/botAttachmentStore'
import { createAttachmentBotTools, type StagedBotAttachment } from '../src/main/botAttachmentTools'
import {
  backfillAttachmentHashes,
  BotMediaRegistry,
  computeFileSha256,
  ensureImageThumbnail,
  handleBotMediaRequest,
  parseByteRange,
  probeImageDimensions,
  saveBotAttachmentThumbnail,
} from '../src/main/botMedia'
import { createBotsApi } from '../src/main/bots'
import {
  BOTS_MIGRATIONS,
  BOTS_SCHEMA_VERSION,
  extractMessageSearchText,
  openBotsDb,
} from '../src/main/botsDb'
import { BotToolRegistry } from '../src/main/botToolRegistry'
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
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error('Timed out waiting for condition')
}

interface FakeSessionContext {
  botId: string
  model: AgentModelInfo | null
  callTool: (name: string, args: unknown) => Promise<{ text: string; isError?: boolean; details?: unknown }>
  emit: (event: AgentChatSessionEvent) => void
  setBusy: (busy: boolean) => void
}

function createScriptedBackend(options: {
  models?: AgentModelInfo[]
  onPrompt: (
    ctx: FakeSessionContext,
    message: string,
    images: Array<{ type: 'image'; data: string; mimeType: string }> | undefined,
  ) => Promise<void>
  onComplete?: (req: AiCompleteOptions) => Promise<string>
}) {
  const models = options.models ?? [VISION_MODEL, TEXT_MODEL]
  const promptsByBot = new Map<
    string,
    Array<{ message: string; images?: Array<{ type: 'image'; data: string; mimeType: string }> }>
  >()
  const sessions = new Map<string, FakeSessionContext>()
  const abortCallbacks = new Map<string, () => void>()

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
    async complete(req) {
      const text = options.onComplete ? await options.onComplete(req) : 'Image description'
      return { text, model: models[0] }
    },
    async runReadOnlyTask() {
      return { text: '', model: models[0] }
    },
    async resolveModel(preferred) {
      if (preferred) {
        return models.find((m) => m.provider === preferred.provider && m.id === preferred.id) ?? models[0] ?? null
      }
      return models[0] ?? null
    },
    async syncSettings() {},
    async createChatSession(sessionOpts) {
      const botId = sessionOpts.sessionId ?? 'bot'
      let activeModel: AgentModelInfo | null = sessionOpts.preferredModel
        ? (models.find(
            (m) => m.provider === sessionOpts.preferredModel!.provider && m.id === sessionOpts.preferredModel!.id,
          ) ?? models[0] ?? null)
        : (models[0] ?? null)
      const listeners = new Set<(event: AgentChatSessionEvent) => void>()
      let busy = false

      const emit = (event: AgentChatSessionEvent) => {
        for (const listener of listeners) listener(event)
      }

      const customTools = new Map((sessionOpts.customTools ?? []).map((t) => [t.name, t]))

      const ctx: FakeSessionContext = {
        botId,
        get model() {
          return activeModel
        },
        async callTool(name, args) {
          const tool = customTools.get(name)
          if (!tool) throw new Error(`Tool "${name}" not registered`)
          const callId = `tc-${Math.random().toString(36).slice(2, 8)}`
          emit({ type: 'tool_start', id: callId, name, summary: toolSummary(name, args) })
          const result = await tool.execute(args as Record<string, unknown>)
          emit({ type: 'tool_end', id: callId, isError: Boolean(result.isError), output: result.text })
          return result
        },
        emit,
        setBusy(next) {
          busy = next
        },
      }
      sessions.set(botId, ctx)

      const handle: AgentChatSessionHandle = {
        get model() {
          return activeModel
        },
        get isStreaming() {
          return busy
        },
        get sessionFile() {
          return sessionOpts.sessionFile ?? undefined
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        async prepareAttachments(atts: AgentAttachment[]) {
          const images: Array<{ type: 'image'; data: string; mimeType: string }> = []
          for (const att of atts) {
            if ('path' in att) {
              const bytes = await fs.readFile(att.path)
              images.push({ type: 'image', data: bytes.toString('base64'), mimeType: 'image/png' })
            }
          }
          return { text: '', images, shown: [] }
        },
        async prepareImageForModel(filePath: string) {
          const bytes = await fs.readFile(filePath).catch(() => null)
          if (!bytes) return null
          return { data: bytes.toString('base64'), mimeType: 'image/png' }
        },
        async prompt(message, images) {
          const list = promptsByBot.get(botId) ?? []
          list.push({ message, images })
          promptsByBot.set(botId, list)
          busy = true
          await options.onPrompt(ctx, message, images)
        },
        async steer() {},
        async abort() {
          const cb = abortCallbacks.get(botId)
          if (cb) {
            abortCallbacks.delete(botId)
            cb()
          }
          busy = false
          emit({ type: 'settled', aborted: true })
        },
        async setModel(provider, id) {
          activeModel = models.find((m) => m.provider === provider && m.id === id) ?? activeModel
          return activeModel ?? models[0]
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
    promptsByBot,
    sessions,
    setAbortCallback(botId: string, fn: () => void) {
      abortCallbacks.set(botId, fn)
    },
  }
}

beforeEach(() => {
  clearActivity('bot')
  clearActivity('application')
})

afterEach(async () => {
  while (closeables.length > 0) {
    try {
      closeables.pop()?.()
    } catch {
      // Ignore cleanup errors.
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('schema v16 migration, bot_message_attachments, dedupe, and thumbnail cleanup', () => {
  it('migrates v15 bots.sqlite to v16, backfills bot_message_attachments, preserves FTS/knowledge links, and cascades deletes', async () => {
    const dir = await makeTempDir('opengit-v16-mig-')
    const dbPath = path.join(dir, 'bots.sqlite')
    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, {
      name: 'bots',
      filePath: dbPath,
      migrations: BOTS_MIGRATIONS.slice(0, 15),
    })

    // Seed v15 bot, message, knowledge skill, and two attachments (one message-linked, one skill-linked).
    raw
      .prepare(
        `INSERT INTO bots (id, name, created_at, updated_at, profile, settings, greeted, unread, pinned)
         VALUES ('bot-a', 'Bot A', 1000, 1000, 'Profile', '{}', 0, 0, 0)`,
      )
      .run()
    const msgRes = raw
      .prepare(
        `INSERT INTO bot_messages (bot_id, role, kind, payload, search_text, at)
         VALUES ('bot-a', 'user', 'text', '{"kind":"user","text":"See PDF"}', 'See PDF', 1100)`,
      )
      .run()
    const msgId = Number(msgRes.lastInsertRowid)
    raw.prepare('INSERT INTO bot_messages_fts(rowid, search_text) VALUES (?, ?)').run(msgId, 'See PDF')

    const skillRes = raw
      .prepare(
        `INSERT INTO bot_knowledge (bot_id, kind, name, description, content, created_at, updated_at, last_used_at)
         VALUES ('bot-a', 'skill', 'deploy', 'Deploy steps', 'Run deploy', 1200, 1200, 1200)`,
      )
      .run()
    const skillId = Number(skillRes.lastInsertRowid)
    raw
      .prepare('INSERT INTO bot_knowledge_fts(rowid, content, name, description) VALUES (?, ?, ?, ?)')
      .run(skillId, 'Run deploy', 'deploy', 'Deploy steps')

    const att1Res = raw
      .prepare(
        `INSERT INTO bot_attachments (id, bot_id, message_id, knowledge_id, stored_name, stored_path, original_name, mime_type, size_bytes, kind, extraction_status, extracted_text, image_description, created_at)
         VALUES ('att-1', 'bot-a', ?, NULL, '0001-aa-doc.pdf', '/tmp/doc.pdf', 'doc.pdf', 'application/pdf', 123, 'document', 'done', 'Quarterly revenue', '', 1300)`,
      )
      .run(msgId)
    raw
      .prepare('INSERT INTO bot_attachments_fts(rowid, original_name, extracted_text, image_description) VALUES (?, ?, ?, ?)')
      .run(Number(att1Res.lastInsertRowid), 'doc.pdf', 'Quarterly revenue', '')

    const att2Res = raw
      .prepare(
        `INSERT INTO bot_attachments (id, bot_id, message_id, knowledge_id, stored_name, stored_path, original_name, mime_type, size_bytes, kind, extraction_status, extracted_text, image_description, created_at)
         VALUES ('att-skill', 'bot-a', NULL, ?, '0002-bb-ref.md', '/tmp/ref.md', 'ref.md', 'text/markdown', 45, 'text', 'done', 'Checklist', '', 1400)`,
      )
      .run(skillId)
    raw
      .prepare('INSERT INTO bot_attachments_fts(rowid, original_name, extracted_text, image_description) VALUES (?, ?, ?, ?)')
      .run(Number(att2Res.lastInsertRowid), 'ref.md', 'Checklist', '')
    raw.close()

    // Upgrade to v16.
    const db = openBotsDb(dbPath)
    closeables.push(() => db.close())
    expect(db.getSchemaVersion()).toBe(BOTS_SCHEMA_VERSION)
    expect(BOTS_SCHEMA_VERSION).toBe(25)
    db.verifyFtsIntegrity()

    // Verify backfilled association in bot_message_attachments and preserved knowledge link.
    const att1 = db.getAttachment('bot-a', 'att-1')
    expect(att1?.messageId).toBe(msgId)
    expect(att1?.messageIds).toEqual([msgId])
    expect(att1?.contentHash).toBeNull()
    expect(att1?.thumbnailPath).toBeNull()

    const attSkill = db.getAttachment('bot-a', 'att-skill')
    expect(attSkill?.knowledgeId).toBe(skillId)
    expect(db.listAttachmentMessageIds('bot-a', 'att-skill')).toEqual([])

    // Link att-1 to a second assistant message (multi-message reference).
    const msg2Id = db.insertMessage(
      'bot-a',
      {
        kind: 'assistant',
        text: 'Sending doc back',
        thinking: '',
        streaming: false,
        attachments: [{ attachmentId: 'att-1', name: 'doc.pdf', attachmentKind: 'document' }],
      },
      1500,
    )
    db.linkAttachmentsToMessage('bot-a', ['att-1'], msg2Id, 1500)
    expect(db.listAttachmentMessageIds('bot-a', 'att-1')).toEqual([msgId, msg2Id])
    expect(db.countAttachmentMessageRefs('bot-a', 'att-1')).toBe(2)

    // Hard-deleting att-1 cascades its bot_message_attachments rows while keeping messages intact.
    db.deleteAttachment('bot-a', 'att-1')
    expect(db.countAttachmentMessageRefs('bot-a', 'att-1')).toBe(0)
    expect(db.readMessage('bot-a', msg2Id)?.attachments).toEqual(['doc.pdf (att-1)'])
    db.verifyFtsIntegrity()
  })

  it('deduplicates store: true imports by SHA-256 per bot, skips skill-owned attachments, supports lazy hash backfill, and cleans up thumbnails', async () => {
    const dir = await makeTempDir('opengit-dedupe-')
    const homeDir = path.join(dir, 'bot-home')
    const sampleDir = path.join(dir, 'samples')
    await fs.mkdir(homeDir, { recursive: true })
    await fs.mkdir(sampleDir, { recursive: true })

    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    closeables.push(() => db.close())
    db.insertBot({
      id: 'bot-a',
      name: 'Bot A',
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

    const pngBytes = Buffer.from(TINY_PNG_BASE64, 'base64')
    const img1 = path.join(sampleDir, 'chart-v1.png')
    const img2 = path.join(sampleDir, 'chart-copy.png')
    await fs.writeFile(img1, pngBytes)
    await fs.writeFile(img2, pngBytes)

    // First import creates row + stored file + thumbnail.
    const first = await importFileToBotAttachmentStore({
      botId: 'bot-a',
      homeDir,
      sourcePath: img1,
      store: db,
    })
    expect(first.reused).toBe(false)
    expect(first.record.contentHash).toBe(await computeFileSha256(img1))
    expect(first.record.thumbnailPath).toBeTruthy()
    expect(existsSync(first.record.thumbnailPath!)).toBe(true)

    // Record an image description on the canonical record so we verify dedupe preserves it.
    db.updateAttachmentExtraction('bot-a', first.record.id, {
      extractionStatus: 'done',
      imageDescription: 'Quarterly KPI chart',
    })

    // Second import with identical bytes + different display name reuses the record without copying.
    const second = await importFileToBotAttachmentStore({
      botId: 'bot-a',
      homeDir,
      sourcePath: img2,
      displayName: 'renamed-chart.png',
      store: db,
    })
    expect(second.reused).toBe(true)
    expect(second.record.id).toBe(first.record.id)
    expect(second.record.originalName).toBe('chart-v1.png')
    expect(second.record.imageDescription).toBe('Quarterly KPI chart')
    expect(second.record.thumbnailPath).toBe(first.record.thumbnailPath)
    expect(db.listAttachments('bot-a')).toHaveLength(1)

    // Skill-owned import MUST skip dedupe and create its own isolated row + file + thumbnail.
    const skill = db.upsertKnowledge('bot-a', {
      kind: 'skill',
      name: 'chart-guide',
      description: 'Guide',
      content: 'Use charts',
    }).item
    const skillAtts = await addAttachmentsToKnowledge({
      botId: 'bot-a',
      homeDir,
      knowledgeId: skill.id,
      attachments: [{ path: img1 }],
      store: db,
    })
    expect(skillAtts).toHaveLength(1)
    expect(skillAtts[0].id).not.toBe(first.record.id)
    expect(skillAtts[0].knowledgeId).toBe(skill.id)
    expect(skillAtts[0].thumbnailPath && existsSync(skillAtts[0].thumbnailPath)).toBe(true)

    // Deleting the skill removes the skill attachment's stored file AND thumbnail without touching first.record.
    const skillStored = skillAtts[0].storedPath
    const skillThumb = skillAtts[0].thumbnailPath!
    await hardDeleteBotKnowledge(db, 'bot-a', skill.id, 'skill')
    expect(existsSync(skillStored)).toBe(false)
    expect(existsSync(skillThumb)).toBe(false)
    expect(existsSync(first.record.storedPath)).toBe(true)
    expect(existsSync(first.record.thumbnailPath!)).toBe(true)

    // Verify lazy hash backfill: insert a legacy record with contentHash: null, run backfill, then import same file.
    const legacyFile = path.join(homeDir, 'attachments', '0099-legacy-note.txt')
    await fs.writeFile(legacyFile, 'LegacyHashPayload', 'utf8')
    const legacyCopy = path.join(sampleDir, 'same-note.txt')
    await fs.writeFile(legacyCopy, 'LegacyHashPayload', 'utf8')
    db.insertAttachment({
      id: 'legacy-1',
      botId: 'bot-a',
      messageId: null,
      knowledgeId: null,
      storedName: '0099-legacy-note.txt',
      storedPath: legacyFile,
      originalPath: null,
      originalName: 'legacy-note.txt',
      mimeType: 'text/plain',
      sizeBytes: 17,
      kind: 'text',
      extractionStatus: 'done',
      extractionError: null,
      extractedText: 'LegacyHashPayload',
      imageDescription: '',
      contentHash: null,
      thumbnailPath: null,
      createdAt: 2000,
    })
    expect(db.listAttachmentsMissingHash('bot-a')).toHaveLength(1)
    const backfilledCount = await backfillAttachmentHashes(db, 'bot-a')
    expect(backfilledCount).toBe(1)
    expect(db.listAttachmentsMissingHash('bot-a')).toHaveLength(0)

    const dedupedLegacy = await importFileToBotAttachmentStore({
      botId: 'bot-a',
      homeDir,
      sourcePath: legacyCopy,
      store: db,
    })
    expect(dedupedLegacy.reused).toBe(true)
    expect(dedupedLegacy.record.id).toBe('legacy-1')

    // Hard-delete removes both stored file AND thumbnail file.
    const firstStored = first.record.storedPath
    const firstThumb = first.record.thumbnailPath!
    await hardDeleteBotAttachment(db, 'bot-a', first.record.id)
    expect(existsSync(firstStored)).toBe(false)
    expect(existsSync(firstThumb)).toBe(false)
  })
})

describe('bot_attach_files tool, atomic validation, staging, persistence, and abort rollback', () => {
  it('validates atomically, enforces 20-cap, supports attachmentId/store:true/store:false/name override, and audits in bot activity log', async () => {
    const dir = await makeTempDir('opengit-attach-tool-')
    const homeDir = path.join(dir, 'bot-home')
    const sampleDir = path.join(dir, 'samples')
    await fs.mkdir(homeDir, { recursive: true })
    await fs.mkdir(sampleDir, { recursive: true })

    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    closeables.push(() => db.close())
    db.insertBot({
      id: 'bot-1',
      name: 'Helper Bot',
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

    const existingFile = path.join(sampleDir, 'existing.pdf')
    const newFile = path.join(sampleDir, 'report.txt')
    const tempOnlyFile = path.join(sampleDir, 'ephemeral.txt')
    const folderPath = path.join(sampleDir, 'subdir')
    await fs.writeFile(existingFile, '%PDF-1.4 stub', 'utf8')
    await fs.writeFile(newFile, 'Report body', 'utf8')
    await fs.writeFile(tempOnlyFile, 'Temporary note', 'utf8')
    await fs.mkdir(folderPath, { recursive: true })

    const existingRec = (
      await importFileToBotAttachmentStore({
        botId: 'bot-1',
        homeDir,
        sourcePath: existingFile,
        store: db,
      })
    ).record

    const staged: StagedBotAttachment[] = []
    const mediaRegistry = new BotMediaRegistry()
    const registry = new BotToolRegistry()
    registry.registerAll(
      createAttachmentBotTools({
        getDb: () => db,
        getHomeDir: () => homeDir,
        activeModelSupportsImages: () => true,
        getStagedAttachmentCount: () => staged.length,
        stageAttachments: (_botId, items) => staged.push(...items),
        registerPathMedia: (botId, fp, mime) => mediaRegistry.registerPath(botId, fp, mime),
      }),
    )

    const toolMeta = registry.get('bot_attach_files')
    expect(toolMeta?.category).toBe('opengit-action')
    expect(toolMeta?.approval).toBe('none')
    expect(toolMeta?.mutating).toBe(true)
    expect(toolMeta?.readOnlySafe).toBe(false)

    const ctx = {
      botId: 'bot-1',
      botName: 'Helper Bot',
      homeDir,
      profileIdentity: { profileId: 'p', profileName: 'P', authorName: 'A', email: 'a@b.c' },
      emit: () => undefined,
    }

    // Atomic validation failure: valid item #1 + invalid folder item #2 -> ZERO changes!
    const badFolder = await registry.executeTool(
      'bot_attach_files',
      { attachments: [{ path: newFile }, { path: folderPath }] },
      ctx,
    )
    expect(badFolder.isError).toBe(true)
    expect(staged).toHaveLength(0)
    expect(db.listAttachments('bot-1')).toHaveLength(1)

    // Atomic failure: both attachmentId and path specified.
    const badBoth = await registry.executeTool(
      'bot_attach_files',
      { attachments: [{ attachmentId: existingRec.id, path: newFile }] },
      ctx,
    )
    expect(badBoth.isError).toBe(true)
    expect(staged).toHaveLength(0)

    // Atomic failure: missing attachmentId.
    const badMissingId = await registry.executeTool(
      'bot_attach_files',
      { attachments: [{ attachmentId: 'does-not-exist' }] },
      ctx,
    )
    expect(badMissingId.isError).toBe(true)

    // Valid mixed call: existing attachmentId (no copy) + path store:true + path store:false + name override.
    const okRes = await registry.executeTool(
      'bot_attach_files',
      {
        attachments: [
          { attachmentId: existingRec.id, name: 'Q4-Summary.pdf' },
          { path: newFile, name: 'final-report.txt', store: true },
          { path: tempOnlyFile, store: false },
        ],
      },
      ctx,
    )
    expect(okRes.isError).toBeFalsy()
    expect(staged).toHaveLength(3)
    expect(staged[0].attachmentId).toBe(existingRec.id)
    expect(staged[0].newlyCreated).toBe(false)
    expect(staged[0].info.name).toBe('Q4-Summary.pdf')
    expect(staged[1].newlyCreated).toBe(true)
    expect(staged[1].info.name).toBe('final-report.txt')
    expect(staged[2].attachmentId).toBeUndefined()
    expect(staged[2].info.stored).toBe(false)
    expect(staged[2].info.path).toBe(tempOnlyFile)
    // Only 2 rows in DB (existingRec + newFile); tempOnlyFile was NOT written to bot_attachments.
    expect(db.listAttachments('bot-1')).toHaveLength(2)

    // Cumulative 20-attachment cap across multiple calls.
    const tooMany = Array.from({ length: 18 }, () => ({ attachmentId: existingRec.id }))
    const overCap = await registry.executeTool('bot_attach_files', { attachments: tooMany }, ctx)
    expect(overCap.isError).toBe(true)
    expect(staged).toHaveLength(3)

    // Audited in bot-scoped activity log.
    const entries = activityLog('bot')
    expect(entries.some((e) => e.label.includes('Attach files to message') && e.detail.includes('Q4-Summary.pdf'))).toBe(
      true,
    )
  })

  it('commits staged attachments to final assistant replies (including attachment-only), updates search/history, and rolls back newly imported files on run abort', async () => {
    const dataDir = await makeTempDir('opengit-bots-stage-')
    const sampleDir = await makeTempDir('opengit-bots-stage-files-')
    const pdfPath = path.join(sampleDir, 'guide.pdf')
    const imgPath = path.join(sampleDir, 'diagram.png')
    const abortPath = path.join(sampleDir, 'aborted-draft.txt')
    const pathOnlyFile = path.join(sampleDir, 'local-only.txt')
    await fs.writeFile(pdfPath, '%PDF-1.4 guide', 'utf8')
    await fs.writeFile(imgPath, Buffer.from(TINY_PNG_BASE64, 'base64'))
    await fs.writeFile(abortPath, 'Should be rolled back', 'utf8')
    await fs.writeFile(pathOnlyFile, 'Local only file', 'utf8')

    let existingPdfId = ''
    const liveEvents: Array<{ botId: string; event: AgentChatEvent }> = []

    const fake = createScriptedBackend({
      async onPrompt(ctx, message) {
        if (message.includes('UPLOAD_ONLY')) {
          ctx.emit({ type: 'text', delta: 'Stored it.' })
          ctx.emit({ type: 'message_end' })
          ctx.setBusy(false)
          ctx.emit({ type: 'settled', aborted: false })
          return
        }
        if (message.includes('SEND_TEXT_AND_FILES')) {
          const res = await ctx.callTool('bot_attach_files', {
            attachments: [
              { attachmentId: existingPdfId },
              { path: imgPath, store: true },
              { path: pathOnlyFile, store: false },
            ],
          })
          expect(res.isError).toBeFalsy()
          ctx.emit({ type: 'text', delta: 'Here are the files.' })
          ctx.emit({ type: 'message_end' })
          ctx.setBusy(false)
          ctx.emit({ type: 'settled', aborted: false })
          return
        }
        if (message.includes('SEND_ATTACHMENT_ONLY')) {
          const res = await ctx.callTool('bot_attach_files', {
            attachments: [{ attachmentId: existingPdfId, name: 'GuideCopy.pdf' }],
          })
          expect(res.isError).toBeFalsy()
          // Empty final text -> attachment-only reply!
          ctx.emit({ type: 'message_end' })
          ctx.setBusy(false)
          ctx.emit({ type: 'settled', aborted: false })
          return
        }
        if (message.includes('ABORT_AFTER_STAGE')) {
          const res = await ctx.callTool('bot_attach_files', {
            attachments: [
              { attachmentId: existingPdfId },
              { path: abortPath, store: true },
              { path: pathOnlyFile, store: false },
            ],
          })
          expect(res.isError).toBeFalsy()
          // Simulate run abort before final assistant message commits.
          ctx.setBusy(false)
          ctx.emit({ type: 'settled', aborted: true })
        }
      },
    })

    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      extractorBinary: null,
      emitEvent: (ev, payload) => {
        if (ev === 'bots:event') liveEvents.push(payload as { botId: string; event: AgentChatEvent })
      },
    })
    closeables.push(() => manager.shutdown())
    await manager.ready

    const bot = await manager.api.create({ name: 'Sender Bot', about: '' })

    // Turn 1: user uploads guide.pdf so bot knows its attachmentId.
    await manager.api.prompt(bot.id, 'UPLOAD_ONLY', { attachments: [{ path: pdfPath }] })
    await waitFor(async () => (await manager.api.listAttachments(bot.id)).attachments.length === 1)
    existingPdfId = (await manager.api.listAttachments(bot.id)).attachments[0].id

    // Turn 2: bot replies with text + existing PDF (no dup) + new image (store:true) + path-only (store:false).
    await manager.api.prompt(bot.id, 'SEND_TEXT_AND_FILES')
    await waitFor(async () => {
      const detail = await manager.api.open(bot.id)
      return detail.transcript.items.some(
        (i) => i.kind === 'assistant' && i.text === 'Here are the files.' && (i.attachments?.length ?? 0) === 3,
      )
    })

    const detailAfterText = await manager.api.open(bot.id)
    const assistantMsg = detailAfterText.transcript.items.find(
      (i) => i.kind === 'assistant' && i.text === 'Here are the files.',
    )
    expect(assistantMsg?.kind).toBe('assistant')
    if (assistantMsg?.kind === 'assistant') {
      expect(assistantMsg.attachments?.map((a) => a.name)).toEqual(['guide.pdf', 'diagram.png', 'local-only.txt'])
      expect(assistantMsg.attachments?.[1].thumbnailUrl).toContain('opengit-media://thumbnail/')
      expect(assistantMsg.attachments?.[1].image).toBeUndefined()
      expect(assistantMsg.attachments?.[2].stored).toBe(false)
      expect(assistantMsg.attachments?.[2].attachmentId).toBeUndefined()
    }

    // Live bots:event emitted message_end carrying the committed attachments.
    expect(
      liveEvents.some(
        (e) => e.botId === bot.id && e.event.type === 'message_end' && (e.event.attachments?.length ?? 0) === 3,
      ),
    ).toBe(true)

    // Attachments list has 2 rows (guide.pdf + diagram.png), NOT 3 (no duplicate for guide.pdf, no row for store:false).
    const listAfterText = await manager.api.listAttachments(bot.id)
    expect(listAfterText.attachments).toHaveLength(2)
    const pdfAtt = listAfterText.attachments.find((a) => a.id === existingPdfId)!
    expect(pdfAtt.messageIds?.length).toBe(2)

    // Turn 3: attachment-only assistant reply!
    await manager.api.prompt(bot.id, 'SEND_ATTACHMENT_ONLY')
    await waitFor(async () => {
      const detail = await manager.api.open(bot.id)
      return detail.transcript.items.some(
        (i) => i.kind === 'assistant' && i.text === '' && i.attachments?.[0]?.name === 'GuideCopy.pdf',
      )
    })
    const detailAfterOnly = await manager.api.open(bot.id)
    expect(detailAfterOnly.bot.lastMessage).toContain('GuideCopy.pdf')
    const attOnlyItem = detailAfterOnly.transcript.items.find(
      (i) => i.kind === 'assistant' && i.text === '' && i.attachments?.[0]?.name === 'GuideCopy.pdf',
    )
    expect(attOnlyItem?.kind).toBe('assistant')
    // Visible in default transcript projection even with empty text!
    const projected = visibleBotTranscriptItems(detailAfterOnly.transcript.items, false)
    expect(projected.entries.some((e) => e.item === attOnlyItem)).toBe(true)

    // Searchable via bot_search_history / searchMessages by attachment name AND attachmentId.
    const hitsByName = await manager.api.searchMessages(bot.id, { query: 'GuideCopy.pdf' })
    expect(hitsByName.some((h) => h.role === 'assistant')).toBe(true)
    const hitsById = await manager.api.searchMessages(bot.id, { query: existingPdfId })
    expect(hitsById.some((h) => h.role === 'assistant')).toBe(true)

    // Turn 4: run aborts after staging -> newly imported aborted-draft.txt is rolled back, while existingPdfId & local-only.txt remain untouched!
    await manager.api.prompt(bot.id, 'ABORT_AFTER_STAGE')
    await waitFor(async () => {
      const detail = await manager.api.open(bot.id)
      return detail.transcript.items.some((i) => i.kind === 'notice' && i.text === 'Stopped.')
    })
    const listAfterAbort = await manager.api.listAttachments(bot.id)
    expect(listAfterAbort.attachments).toHaveLength(2)
    expect(listAfterAbort.attachments.some((a) => a.originalName === 'aborted-draft.txt')).toBe(false)
    expect(listAfterAbort.attachments.some((a) => a.id === existingPdfId)).toBe(true)
    expect(existsSync(pathOnlyFile)).toBe(true)
  })
})

describe('message_bot attachments: per-recipient store/path-only, non-vision fallback, queue cleanup, guard accounting, audit', () => {
  it('resolves per recipient, deduplicates on recipient, handles non-vision fallback, queues/cleans up, guards token budget, and audits', async () => {
    const dataDir = await makeTempDir('opengit-msgbot-att-')
    const sampleDir = await makeTempDir('opengit-msgbot-files-')
    const imgPath = path.join(sampleDir, 'screen.png')
    const txtPath = path.join(sampleDir, 'notes.txt')
    const largeTxtPath = path.join(sampleDir, 'big-notes.txt')
    const pathOnlyPath = path.join(sampleDir, 'ephemeral-log.txt')
    await fs.writeFile(imgPath, Buffer.from(TINY_PNG_BASE64, 'base64'))
    await fs.writeFile(txtPath, 'ImportantInlineToken99', 'utf8')
    await fs.writeFile(largeTxtPath, 'X'.repeat(12_000), 'utf8')
    await fs.writeFile(pathOnlyPath, 'PathOnlyInlineToken55', 'utf8')

    let targetVisionId = ''
    let targetTextOnlyId = ''
    let senderImgId = ''
    let releaseBusyTurn!: () => void
    const busyTurnHeld = new Promise<void>((r) => {
      releaseBusyTurn = r
    })
    let busyTurnStarted!: () => void
    const busyTurnReady = new Promise<void>((r) => {
      busyTurnStarted = r
    })
    let budgetRefusalText = ''

    const fake = createScriptedBackend({
      models: [VISION_MODEL, TEXT_MODEL],
      async onPrompt(ctx, message) {
        if (message.includes('HOLD_BUSY')) {
          busyTurnStarted()
          await busyTurnHeld
          ctx.emit({ type: 'text', delta: 'Busy turn done.' })
          ctx.emit({ type: 'message_end' })
          ctx.setBusy(false)
          ctx.emit({ type: 'settled', aborted: false })
          return
        }
        if (message.includes('SEED_SENDER')) {
          ctx.emit({ type: 'text', delta: 'Seeded.' })
          ctx.emit({ type: 'message_end' })
          ctx.setBusy(false)
          ctx.emit({ type: 'settled', aborted: false })
          return
        }
        if (message.includes('SEND_TO_VISION')) {
          const res = await ctx.callTool('message_bot', {
            botId: targetVisionId,
            text: 'Check these files',
            attachments: [
              { attachmentId: senderImgId, store: true },
              { path: txtPath, store: true },
              { path: pathOnlyPath, store: false },
            ],
          })
          expect(res.isError).toBeFalsy()
          ctx.emit({ type: 'text', delta: 'Sent to vision target.' })
          ctx.emit({ type: 'message_end' })
          ctx.setBusy(false)
          ctx.emit({ type: 'settled', aborted: false })
          return
        }
        if (message.includes('SEND_TO_TEXT_ONLY')) {
          const res = await ctx.callTool('message_bot', {
            botId: targetTextOnlyId,
            text: 'Inspect screenshot metadata',
            attachments: [{ attachmentId: senderImgId, store: true }],
          })
          expect(res.isError).toBeFalsy()
          ctx.emit({ type: 'text', delta: 'Sent to text-only target.' })
          ctx.emit({ type: 'message_end' })
          ctx.setBusy(false)
          ctx.emit({ type: 'settled', aborted: false })
          return
        }
        if (message.includes('SEND_OVER_BUDGET')) {
          const res = await ctx.callTool('message_bot', {
            botId: targetVisionId,
            text: 'Small text',
            attachments: [{ path: largeTxtPath, store: true }],
          })
          expect(res.isError).toBe(true)
          budgetRefusalText = res.text
          ctx.emit({ type: 'text', delta: 'Budget refused.' })
          ctx.emit({ type: 'message_end' })
          ctx.setBusy(false)
          ctx.emit({ type: 'settled', aborted: false })
          return
        }
        if (message.includes('SEND_WHILE_BUSY')) {
          const res = await ctx.callTool('message_bot', {
            botId: targetVisionId,
            text: 'Queued attachment msg',
            attachments: [{ path: txtPath, name: 'queued-dup.txt', store: true }],
          })
          expect(res.isError).toBeFalsy()
          ctx.emit({ type: 'text', delta: 'Queued message_bot sent.' })
          ctx.emit({ type: 'message_end' })
          ctx.setBusy(false)
          ctx.emit({ type: 'settled', aborted: false })
          return
        }
        ctx.emit({ type: 'text', delta: 'Received!' })
        ctx.emit({ type: 'message_end' })
        ctx.setBusy(false)
        ctx.emit({ type: 'settled', aborted: false })
      },
    })

    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      extractorBinary: null,
      emitEvent: () => undefined,
      // Tight token budget (2,000 tokens) so 12,000-char inline file (~3,000 tokens) triggers guard refusal!
      communicationGuard: { maxTokensPerHour: 2_000 },
    })
    closeables.push(() => manager.shutdown())
    await manager.ready

    const sender = await manager.api.create({ name: 'Sender', about: '' })
    const targetVision = await manager.api.create({ name: 'Vision Target', about: '' })
    const targetTextOnly = await manager.api.create({
      name: 'Text Target',
      about: '',
      model: { provider: 'mock', id: 'text-1' },
    })
    targetVisionId = targetVision.id
    targetTextOnlyId = targetTextOnly.id

    // Seed an image in Sender's store.
    await manager.api.prompt(sender.id, 'SEED_SENDER', { attachments: [{ path: imgPath }] })
    await waitFor(async () => (await manager.api.listAttachments(sender.id)).attachments.length === 1)
    senderImgId = (await manager.api.listAttachments(sender.id)).attachments[0].id

    // 1. Send mixed attachments to vision target (store: true x2 + store: false x1).
    await manager.api.prompt(sender.id, 'SEND_TO_VISION')
    await waitFor(() => (fake.promptsByBot.get(targetVision.id)?.length ?? 0) === 1)

    const targetPrompt = fake.promptsByBot.get(targetVision.id)![0]
    expect(targetPrompt.message).toContain('<attachments-manifest>')
    expect(targetPrompt.message).toContain('ImportantInlineToken99')
    expect(targetPrompt.message).toContain('PathOnlyInlineToken55')
    expect(targetPrompt.message).toContain('stored="false"')
    expect(targetPrompt.images).toHaveLength(1)

    // Recipient store received 2 stored attachments (screen.png + notes.txt), NOT ephemeral-log.txt.
    const visionAtts = await manager.api.listAttachments(targetVision.id)
    expect(visionAtts.attachments).toHaveLength(2)
    expect(visionAtts.attachments.some((a) => a.originalName === 'ephemeral-log.txt')).toBe(false)

    // Target transcript shows sender attribution + 3 chips.
    const visionDetail = await manager.api.open(targetVision.id)
    const inbound = visionDetail.transcript.items.find(
      (i) => i.kind === 'user' && i.origin?.kind === 'bot' && i.origin.botId === sender.id,
    )
    expect(inbound?.kind === 'user' ? inbound.attachments?.length : 0).toBe(3)

    // Audit log recorded sender -> target with count and attachment names.
    const botAudit = activityLog('bot')
    expect(
      botAudit.some(
        (e) =>
          e.botId === sender.id &&
          e.detail.includes('Vision Target') &&
          e.detail.includes('3 attachments') &&
          e.detail.includes('screen.png'),
      ),
    ).toBe(true)

    // 2. Non-vision target model: image delivered with graceful fallback (no inline images, no failure).
    await manager.api.prompt(sender.id, 'SEND_TO_TEXT_ONLY')
    await waitFor(() => (fake.promptsByBot.get(targetTextOnly.id)?.length ?? 0) === 1)
    const textTargetPrompt = fake.promptsByBot.get(targetTextOnly.id)![0]
    expect(textTargetPrompt.images).toBeUndefined()
    expect(textTargetPrompt.message).toContain('lacks vision')
    expect((await manager.api.listAttachments(targetTextOnly.id)).attachments).toHaveLength(1)

    // 3. Communication guard token accounting includes attachment inline content and refuses before committing.
    await manager.api.prompt(sender.id, 'SEND_OVER_BUDGET')
    await waitFor(() => budgetRefusalText.length > 0)
    expect(budgetRefusalText.toLowerCase()).toContain('token budget')
    // Recipient store must NOT have big-notes.txt!
    expect((await manager.api.listAttachments(targetVision.id)).attachments).toHaveLength(2)

    // 4. Busy queueing + removal leaves pre-existing deduped attachment intact!
    await manager.api.prompt(targetVision.id, 'HOLD_BUSY')
    await busyTurnReady
    await manager.api.prompt(sender.id, 'SEND_WHILE_BUSY')
    await waitFor(async () => ((await manager.api.open(targetVision.id)).transcript.queued?.length ?? 0) === 1)
    const queuedId = (await manager.api.open(targetVision.id)).transcript.queued![0].id
    await manager.api.removeQueued(targetVision.id, queuedId)
    // Pre-existing notes.txt reused by dedupe MUST still exist!
    expect((await manager.api.listAttachments(targetVision.id)).attachments).toHaveLength(2)
    releaseBusyTurn()
    await waitFor(async () => !(await manager.api.open(targetVision.id)).transcript.busy)
  })
})

describe('media thumbnails, range-request streaming protocol, and remote web sanitization', () => {
  it('serves HTTP Range requests (200, 206, 416, HEAD, 404, 405), lazy image thumbnails, and scoped path tokens', async () => {
    const dir = await makeTempDir('opengit-media-proto-')
    const homeDir = path.join(dir, 'bots', 'bot-m')
    const sampleDir = path.join(dir, 'samples')
    await fs.mkdir(homeDir, { recursive: true })
    await fs.mkdir(sampleDir, { recursive: true })

    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    closeables.push(() => db.close())
    db.insertBot({
      id: 'bot-m',
      name: 'Media Bot',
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

    const videoFile = path.join(sampleDir, 'clip.mp4')
    const videoBytes = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'ascii')
    await fs.writeFile(videoFile, videoBytes)
    const imgFile = path.join(sampleDir, 'photo.png')
    await fs.writeFile(imgFile, Buffer.from(TINY_PNG_BASE64, 'base64'))
    const pathOnlyAudio = path.join(sampleDir, 'clip.wav')
    await fs.writeFile(pathOnlyAudio, Buffer.from('RIFFWAVEAUDIOBYTES', 'ascii'))

    const vidRec = (
      await importFileToBotAttachmentStore({
        botId: 'bot-m',
        homeDir,
        sourcePath: videoFile,
        store: db,
      })
    ).record
    // Import image with failing thumbnail generator first so we can verify lazy backfill on thumbnail request!
    const imgRec = (
      await importFileToBotAttachmentStore({
        botId: 'bot-m',
        homeDir,
        sourcePath: imgFile,
        store: db,
        thumbnailGenerator: async () => null,
      })
    ).record
    expect(imgRec.thumbnailPath).toBeNull()

    const mediaRegistry = new BotMediaRegistry()
    const pathUrl = mediaRegistry.registerPath('bot-m', pathOnlyAudio, 'audio/wav')
    const deps = {
      getDb: () => db,
      getHomeDir: () => homeDir,
      mediaRegistry,
    }

    // 200 full stream
    const res200 = await handleBotMediaRequest(new Request(botAttachmentMediaUrl('bot-m', vidRec.id)), deps)
    expect(res200.status).toBe(200)
    expect(res200.headers.get('accept-ranges')).toBe('bytes')
    expect(res200.headers.get('content-length')).toBe(String(videoBytes.length))
    expect(await res200.text()).toBe(videoBytes.toString('ascii'))

    // 206 byte range start-end
    const res206 = await handleBotMediaRequest(
      new Request(botAttachmentMediaUrl('bot-m', vidRec.id), { headers: { Range: 'bytes=10-19' } }),
      deps,
    )
    expect(res206.status).toBe(206)
    expect(res206.headers.get('content-range')).toBe(`bytes 10-19/${videoBytes.length}`)
    expect(await res206.text()).toBe('ABCDEFGHIJ')

    // 206 suffix range
    const resSuffix = await handleBotMediaRequest(
      new Request(botAttachmentMediaUrl('bot-m', vidRec.id), { headers: { Range: 'bytes=-6' } }),
      deps,
    )
    expect(resSuffix.status).toBe(206)
    expect(await resSuffix.text()).toBe('UVWXYZ')

    // 416 out-of-bounds range
    const res416 = await handleBotMediaRequest(
      new Request(botAttachmentMediaUrl('bot-m', vidRec.id), { headers: { Range: 'bytes=999-1000' } }),
      deps,
    )
    expect(res416.status).toBe(416)
    expect(res416.headers.get('content-range')).toBe(`bytes */${videoBytes.length}`)

    // HEAD request
    const resHead = await handleBotMediaRequest(
      new Request(botAttachmentMediaUrl('bot-m', vidRec.id), { method: 'HEAD' }),
      deps,
    )
    expect(resHead.status).toBe(200)
    expect(resHead.headers.get('content-length')).toBe(String(videoBytes.length))

    // 405 unsupported method
    const res405 = await handleBotMediaRequest(
      new Request(botAttachmentMediaUrl('bot-m', vidRec.id), { method: 'POST' }),
      deps,
    )
    expect(res405.status).toBe(405)

    // Lazy image thumbnail generation on first thumbnail request
    const resThumb = await handleBotMediaRequest(new Request(botAttachmentThumbnailUrl('bot-m', imgRec.id)), deps)
    expect(resThumb.status).toBe(200)
    expect(resThumb.headers.get('content-type')).toMatch(/^image\//)
    const updatedImg = db.getAttachment('bot-m', imgRec.id)
    expect(updatedImg?.thumbnailPath && existsSync(updatedImg.thumbnailPath)).toBe(true)

    // Save renderer-captured video poster thumbnail + media metadata
    const savedVid = await saveBotAttachmentThumbnail({
      store: db,
      botId: 'bot-m',
      homeDir,
      attachmentId: vidRec.id,
      input: {
        dataUrl: `data:image/png;base64,${TINY_PNG_BASE64}`,
        mediaDurationMs: 12_500,
        mediaWidth: 1280,
        mediaHeight: 720,
      },
    })
    expect(savedVid?.thumbnailPath && existsSync(savedVid.thumbnailPath)).toBe(true)
    expect(savedVid?.mediaDurationMs).toBe(12_500)
    expect(savedVid?.mediaWidth).toBe(1280)
    expect(savedVid?.mediaHeight).toBe(720)

    const resVidThumb = await handleBotMediaRequest(new Request(botAttachmentThumbnailUrl('bot-m', vidRec.id)), deps)
    expect(resVidThumb.status).toBe(200)

    // Scoped path-only token works; unknown token returns 404.
    const resPath = await handleBotMediaRequest(new Request(pathUrl, { headers: { Range: 'bytes=0-3' } }), deps)
    expect(resPath.status).toBe(206)
    expect(await resPath.text()).toBe('RIFF')

    const resUnknown = await handleBotMediaRequest(
      new Request('opengit-media://path/00000000000000000000000000000000'),
      deps,
    )
    expect(resUnknown.status).toBe(404)

    // Pure helpers
    expect(probeImageDimensions(Buffer.from(TINY_PNG_BASE64, 'base64'))).toEqual({ width: 1, height: 1 })
    expect(parseByteRange('bytes=0-0', 10)).toEqual({ kind: 'valid', start: 0, end: 0 })
    expect(parseByteRange('bytes=5-2', 10)).toEqual({ kind: 'invalid' })
    expect(formatMediaDuration(65_000)).toBe('1:05')
    expect(formatMediaDuration(3_661_000)).toBe('1:01:01')
    expect(formatAttachmentSummaryPreview([{ name: 'a.pdf' }, { name: 'b.png' }])).toBe('Attached 2 files (a.pdf, b.png)')

    // Ensure corrupt image falls back gracefully on ensureImageThumbnail
    const corruptImg = path.join(sampleDir, 'corrupt.png')
    await fs.writeFile(corruptImg, 'not a png at all', 'utf8')
    const corruptRec = (
      await importFileToBotAttachmentStore({
        botId: 'bot-m',
        homeDir,
        sourcePath: corruptImg,
        store: db,
      })
    ).record
    expect(corruptRec.thumbnailPath).toBeNull()
    const ensuredCorrupt = await ensureImageThumbnail({
      store: db,
      botId: 'bot-m',
      homeDir,
      attachmentId: corruptRec.id,
    })
    expect(ensuredCorrupt?.thumbnailPath).toBeNull()

    // Remote web sanitization strips thumbnailPath and sanitizes assistant attachments & message_end events.
    const sanitizedRec = sanitizeAttachmentForWeb(savedVid!)
    expect('thumbnailPath' in sanitizedRec).toBe(false)
    expect('storedPath' in sanitizedRec).toBe(false)
    const sanitizedTranscript = sanitizeTranscriptForWeb(
      {
        busy: false,
        items: [
          {
            kind: 'assistant',
            text: '',
            thinking: '',
            streaming: false,
            attachments: [
              {
                name: 'photo.png',
                attachmentId: imgRec.id,
                attachmentKind: 'image',
                path: imgRec.storedPath,
                thumbnailUrl: botAttachmentThumbnailUrl('bot-m', imgRec.id),
              },
            ],
          },
        ],
      },
      'bot-m',
    )
    const assistantSanitized = sanitizedTranscript.items[0]
    expect(assistantSanitized.kind).toBe('assistant')
    if (assistantSanitized.kind === 'assistant') {
      expect(assistantSanitized.attachments?.[0].path).toBeUndefined()
      expect(assistantSanitized.attachments?.[0].thumbnailUrl).toBe(
        `/api/bots/bot-m/attachments/${imgRec.id}/content?thumbnail=1`,
      )
      expect(assistantSanitized.attachments?.[0].image).toBeUndefined()
    }
    const sanitizedEv = sanitizeChatEventForWeb(
      {
        type: 'message_end',
        messageId: '1',
        attachments: [
          {
            name: 'photo.png',
            attachmentId: imgRec.id,
            attachmentKind: 'image',
            path: '/Users/secret/photo.png',
          },
        ],
      },
      'bot-m',
    )
    expect(sanitizedEv.type === 'message_end' ? sanitizedEv.attachments?.[0].path : 'bad').toBeUndefined()
  })
})

describe('transcript reducer, search text, and renderer components for assistant attachments and media', () => {
  it('reduces assistant attachments on message_end, preserves visibility for attachment-only replies, and indexes attachment names/IDs', () => {
    let t = applyAgentChatEvent(EMPTY_TRANSCRIPT, { type: 'user', text: 'Send me the file', messageId: '1' })
    t = applyAgentChatEvent(t, {
      type: 'message_end',
      messageId: '2',
      attachments: [{ name: 'deck.pdf', attachmentId: 'att-uuid-1', attachmentKind: 'document' }],
    })
    expect(t.items).toHaveLength(2)
    const assistant = t.items[1]
    expect(assistant.kind).toBe('assistant')
    if (assistant.kind === 'assistant') {
      expect(assistant.text).toBe('')
      expect(assistant.attachments?.[0].name).toBe('deck.pdf')
    }
    expect(visibleTranscriptItems(t.items, true)).toHaveLength(2)
    expect(visibleBotTranscriptItems(t.items, false).entries).toHaveLength(2)
    expect(extractMessageSearchText(assistant)).toContain('deck.pdf')
    expect(extractMessageSearchText(assistant)).toContain('att-uuid-1')
  })

  it('renders Attachments (image, video, audio, deleted, path-only), BotBubbleItem assistant attachments, and BotAttachmentsView video thumbnails/multi-jump', async () => {
    const prevWindow = (globalThis as { window?: unknown }).window
    ;(globalThis as { window?: unknown }).window = {
      opengit: {
        invoke: async () => ({ ok: true, value: null }),
        on: () => () => undefined,
      },
      navigator: { platform: 'MacIntel' },
    }
    try {
      const { Attachments } = await import('@renderer/components/chat/ChatTranscriptItems')
      const { BotBubbleItem } = await import('@renderer/components/bots/BotsPane')
      const { AttachmentRow } = await import('@renderer/components/bots/BotAttachmentsView')

      const vidRecord: BotAttachmentRecord = {
        id: 'att-vid-1',
        botId: 'bot-ui',
        messageId: 10,
        messageIds: [10, 22],
        storedName: '0001-aa-demo.mp4',
        storedPath: '/tmp/demo.mp4',
        originalPath: '/tmp/demo.mp4',
        originalName: 'demo.mp4',
        mimeType: 'video/mp4',
        sizeBytes: 4096,
        kind: 'video',
        extractionStatus: 'skipped',
        extractionError: null,
        extractedText: '',
        imageDescription: '',
        thumbnailPath: '/tmp/thumbnails/att-vid-1.webp',
        mediaDurationMs: 9_000,
        mediaWidth: 640,
        mediaHeight: 360,
        createdAt: 1700000000000,
      }

      const attHtml = renderToStaticMarkup(
        createElement(Attachments, {
          botId: 'bot-ui',
          items: [
            {
              name: 'shot.png',
              attachmentId: 'att-img-1',
              attachmentKind: 'image',
              thumbnailUrl: botAttachmentThumbnailUrl('bot-ui', 'att-img-1'),
            },
            {
              name: 'demo.mp4',
              attachmentId: 'att-vid-1',
              attachmentKind: 'video',
              thumbnailUrl: botAttachmentThumbnailUrl('bot-ui', 'att-vid-1'),
              mediaDurationMs: 9_000,
            },
            {
              name: 'voice.wav',
              attachmentId: 'att-aud-1',
              attachmentKind: 'audio',
              mediaDurationMs: 4_000,
            },
            {
              name: 'removed.pdf',
              attachmentId: 'att-deleted',
              attachmentKind: 'document',
            },
            {
              name: 'local-only.md',
              path: '/tmp/local-only.md',
              attachmentKind: 'text',
              stored: false,
            },
          ],
          liveAttachmentIds: new Set(['att-img-1', 'att-vid-1', 'att-aud-1']),
          attachmentRecordsById: new Map([['att-vid-1', vidRecord]]),
          onPreviewImage: () => undefined,
          onInspectAttachment: () => undefined,
        }),
      )
      expect(attHtml).toContain('data-testid="chat-message-image-preview"')
      expect(attHtml).toContain('opengit-media://thumbnail/bot-ui/att-img-1')
      expect(attHtml).toContain('data-testid="chat-attachment-video"')
      expect(attHtml).toContain('data-testid="chat-attachment-video-thumb"')
      expect(attHtml).toContain('0:09')
      expect(attHtml).toContain('data-testid="chat-attachment-audio"')
      expect(attHtml).toContain('data-testid="chat-attachment-audio-player"')
      expect(attHtml).toContain('data-testid="chat-attachment-deleted"')
      expect(attHtml).toContain('removed.pdf')
      expect(attHtml).toContain('data-stored="false"')
      expect(attHtml).toContain('local-only.md')

      // BotBubbleItem renders attachments on assistant bubble (including attachment-only).
      const assistantHtml = renderToStaticMarkup(
        createElement(BotBubbleItem, {
          item: {
            kind: 'assistant',
            id: '22',
            text: '',
            thinking: '',
            streaming: false,
            at: 1700000001000,
            attachments: [
              {
                name: 'demo.mp4',
                attachmentId: 'att-vid-1',
                attachmentKind: 'video',
                thumbnailUrl: botAttachmentThumbnailUrl('bot-ui', 'att-vid-1'),
              },
            ],
          },
          showThinking: false,
          botId: 'bot-ui',
          botName: 'Media Bot',
          botHomeDir: '/tmp/bot-ui',
          onQuote: () => undefined,
          onJumpToMessage: () => undefined,
          onAnswerApproval: async () => undefined,
          onPreviewImage: () => undefined,
          onOpenFile: () => undefined,
          liveAttachmentIds: new Set(['att-vid-1']),
          attachmentRecordsById: new Map([['att-vid-1', vidRecord]]),
          onInspectAttachment: () => undefined,
          highlighted: false,
        }),
      )
      expect(assistantHtml).toContain('data-testid="bot-message-assistant"')
      expect(assistantHtml).toContain('data-testid="chat-attachment-video"')

      // BotAttachmentsView AttachmentRow renders video thumbnail, duration, and multi-message jump pills (#10, #22).
      const viewHtml = renderToStaticMarkup(
        createElement(AttachmentRow, {
          botId: 'bot-ui',
          record: vidRecord,
          onJumpToMessage: () => undefined,
          onPreviewImage: () => undefined,
        }),
      )
      expect(viewHtml).toContain('data-testid="bot-attachment-video-thumb"')
      expect(viewHtml).toContain('data-testid="bot-attachment-duration"')
      expect(viewHtml).toContain('0:09')
      expect(viewHtml).toContain('data-testid="bot-attachment-jumps"')
      expect(viewHtml).toContain('#10')
      expect(viewHtml).toContain('#22')
    } finally {
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window
      else (globalThis as { window?: unknown }).window = prevWindow
    }
  })
})
