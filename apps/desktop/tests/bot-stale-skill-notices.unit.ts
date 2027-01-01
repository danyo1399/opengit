/**
 * Unit & integration tests for Issue #205:
 * Passive stale-skill notices on the bot's next turn (Pi + CLI parity,
 * durable load tracking, shared fingerprinting, deferred ack/retry,
 * mid-turn refresh, external disk-ahead cache refresh, and lifecycle).
 */
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type {
  AgentChatSessionEvent,
  AgentChatSessionHandle,
  AiBackend,
  CreateChatSessionOptions,
} from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import {
  BOTS_MIGRATIONS,
  BOTS_SCHEMA_VERSION,
  openBotsDb,
  verifyBotsFtsIntegrity,
} from '../src/main/botsDb'
import { BotToolRegistry } from '../src/main/botToolRegistry'
import { migrateDatabase } from '../src/main/db/migrator'
import { configureSqliteConnection, openSqliteConnection } from '../src/main/db/sqlite'
import {
  computeExternalSkillFingerprint,
  computeLibrarySkillFingerprint,
  computeSkillFingerprint,
  detectStaleLoadedSkillsForBot,
} from '../src/main/effectiveSkills'
import { createEventBus } from '../src/main/events'
import type { AgentModelInfo } from '../src/shared/agentChat'
import {
  BOT_STALE_SKILL_NOTICE_MAX_ITEMS,
  formatTurnInstructionsBlock,
  renderBotTurnInstructions,
  renderStaleSkillNoticesSection,
  type BotCompactionResult,
  type BotStaleSkillNotice,
} from '../src/shared/bots'
import { formatSkillHandle } from '../src/shared/skillLibrary'
import { DEFAULT_BOTS_SETTINGS } from '../src/shared/settings'
import { createFakeInteractiveAntigravityBin } from './fakeInteractiveAgy'

const TEST_MODEL: AgentModelInfo = {
  provider: 'openai',
  id: 'gpt-4o',
  name: 'GPT-4o',
  reasoning: false,
  images: true,
}

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    await fn?.()
  }
})

async function makeTempDir(prefix = 'opengit-stale-skills-unit-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs = 2_000, intervalMs = 20): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let lastError: unknown
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (err) {
      lastError = err
    }
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms${lastError ? `: ${String(lastError)}` : ''}`)
}

async function createExternalBundle(
  sourceRoot: string,
  relFolder: string,
  spec: {
    name?: string
    description?: string
    body?: string
    rawSkillMd?: string
    files?: Record<string, { content: string | Buffer; mode?: number }>
  },
) {
  const folder = path.join(sourceRoot, relFolder)
  await fs.mkdir(folder, { recursive: true })
  const skillMd =
    spec.rawSkillMd ??
    `---\nname: ${spec.name ?? relFolder}\ndescription: ${spec.description ?? `External ${relFolder} skill`}\n---\n\n${spec.body ?? `# ${spec.name ?? relFolder}\n\nFollow these external steps.`}\n`
  await fs.writeFile(path.join(folder, 'SKILL.md'), skillMd, 'utf8')
  if (spec.files) {
    for (const [relFile, def] of Object.entries(spec.files)) {
      const target = path.join(folder, relFile)
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.writeFile(target, def.content)
      if (def.mode !== undefined) {
        await fs.chmod(target, def.mode)
      }
    }
  }
  return folder
}

interface RecordedPiTurn {
  botId: string
  turnNumber: number
  message: string
}

function createFakePiBackend(options?: {
  onPrompt?: (ctx: {
    sessionId: string
    turnNumber: number
    message: string
    emit: (ev: AgentChatSessionEvent) => void
    executeTool: (name: string, args: Record<string, unknown>) => Promise<{ text: string; details?: unknown; isError?: boolean }>
    recordTrace: () => void
  }) => Promise<void> | void
  onCompact?: (ctx: {
    sessionId: string
    emit: (ev: AgentChatSessionEvent) => void
    customInstructions?: string
  }) => Promise<BotCompactionResult>
}) {
  const turns: RecordedPiTurn[] = []
  const steerMessages: Array<{ botId: string; message: string }> = []
  const sessionEmitters = new Map<string, (ev: AgentChatSessionEvent) => void>()
  const sessionToolExecutors = new Map<
    string,
    (name: string, args: Record<string, unknown>) => Promise<{ text: string; details?: unknown; isError?: boolean }>
  >()
  const sessionTurnCounters = new Map<string, number>()

  const backend: AiBackend = {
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
    async runReadOnlyTask() {
      return { text: '', model: TEST_MODEL }
    },
    async syncSettings() {},
    shutdown() {},
    async complete() {
      return { text: 'OK', model: TEST_MODEL }
    },
    async createChatSession(createOpts: CreateChatSessionOptions): Promise<AgentChatSessionHandle> {
      const sessionId = createOpts.sessionId ?? 'session'
      const listeners = new Set<(ev: AgentChatSessionEvent) => void>()
      let streaming = false
      let compacting = false
      let disposed = false
      let hasHistory = false
      let alreadyCompacted = false
      let lastMessage = ''

      const emit = (ev: AgentChatSessionEvent) => {
        for (const fn of [...listeners]) fn(ev)
      }
      sessionEmitters.set(sessionId, emit)

      const executeTool = async (name: string, args: Record<string, unknown>) => {
        const tool = (createOpts.customTools ?? []).find((t) => t.name === name)
        if (!tool) throw new Error(`Tool "${name}" not found in session`)
        const res = await tool.execute(args, undefined, `tc-${Date.now()}`)
        return {
          text: res.text,
          details: res.details,
          isError: res.isError,
        }
      }
      sessionToolExecutors.set(sessionId, executeTool)

      const recordTrace = () => {
        if (!createOpts.traceSink) return
        const nowMs = Date.now()
        createOpts.traceSink.recordExchange({
          source: 'chat',
          sessionId,
          createdAt: nowMs - 10,
          completedAt: nowMs,
          durationMs: 10,
          provider: TEST_MODEL.provider,
          model: TEST_MODEL.id,
          status: 'ok',
          httpStatuses: [{ attempt: 1, status: 200, at: nowMs }],
          canonicalContext: {
            systemPrompt: 'base-system',
            systemPromptSections: {},
            messages: [{ role: 'user', content: lastMessage }],
            tools: [],
          },
          providerPayload: null,
          response: { stopReason: 'stop', text: 'Done' },
          error: null,
        })
      }

      return {
        get model() {
          return TEST_MODEL
        },
        get reasoningEffort() {
          return undefined
        },
        get isStreaming() {
          return streaming
        },
        get isCompacting() {
          return compacting
        },
        get sessionFile() {
          return createOpts.sessionFile
        },
        getContextStats() {
          return {
            estimatedTokens: hasHistory ? 120_000 : 0,
            alreadyCompacted,
            hasHistory,
          }
        },
        subscribe(fn) {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
        async prepareAttachments() {
          return { text: '', images: [], shown: [] }
        },
        async prompt(message: string) {
          if (disposed) throw new Error('disposed')
          streaming = true
          hasHistory = true
          alreadyCompacted = false
          lastMessage = message
          const turnNumber = (sessionTurnCounters.get(sessionId) ?? 0) + 1
          sessionTurnCounters.set(sessionId, turnNumber)
          const emitWithStreamingSync = (ev: AgentChatSessionEvent) => {
            if (ev.type === 'settled') streaming = false
            emit(ev)
          }
          await Promise.resolve()
          try {
            if (options?.onPrompt) {
              await options.onPrompt({
                sessionId,
                turnNumber,
                message,
                emit: emitWithStreamingSync,
                executeTool,
                recordTrace,
              })
            } else {
              recordTrace()
              emitWithStreamingSync({ type: 'text', delta: `Reply ${turnNumber}` })
              emitWithStreamingSync({ type: 'message_end' })
              emitWithStreamingSync({ type: 'settled', aborted: false })
            }
          } finally {
            streaming = false
            turns.push({ botId: sessionId, turnNumber, message })
          }
        },
        async steer(message: string) {
          steerMessages.push({ botId: sessionId, message })
          emit({ type: 'steer_delivered' })
        },
        clearQueue() {},
        async abort() {
          streaming = false
          emit({ type: 'settled', aborted: true })
        },
        async compact(customInstructions?: string) {
          compacting = true
          try {
            if (options?.onCompact) {
              const res = await options.onCompact({ sessionId, emit, customInstructions })
              alreadyCompacted = true
              return res
            }
            emit({ type: 'notice', tone: 'info', text: 'Compacting conversation…', transient: true })
            emit({ type: 'notice', tone: 'info', text: 'Conversation compacted (120,000 tokens summarized).' })
            alreadyCompacted = true
            return { summary: 'Compacted summary', tokensBefore: 120_000 }
          } finally {
            compacting = false
          }
        },
        async setModel() {
          return TEST_MODEL
        },
        async syncModel() {},
        setReasoningEffort(level) {
          return level
        },
        setReadOnly() {},
        setContextFiles() {},
        dispose() {
          disposed = true
          listeners.clear()
        },
      }
    },
  } as unknown as AiBackend

  return {
    backend,
    turns,
    steerMessages,
    sessionEmitters,
    sessionToolExecutors,
  }
}

async function createBotsEnv(options?: {
  backend?: AiBackend
  defaultExternalSkillsDir?: string
  cliHarnessBin?: string
}) {
  const dataDir = await makeTempDir('opengit-stale-data-')
  const externalDefaultDir = options?.defaultExternalSkillsDir ?? path.join(dataDir, 'no-default-external')
  const eventBus = createEventBus()
  cleanups.push(() => eventBus.dispose())
  const fakePi = options?.backend ? null : createFakePiBackend()
  const events: Array<{ botId: string; event: unknown }> = []
  const toolCatalog = new BotToolRegistry()
  const svc = createBotsApi({
    backend: options?.backend ?? fakePi!.backend,
    dataDir: () => dataDir,
    toolCatalog,
    eventBus,
    defaultExternalSkillsDir: externalDefaultDir,
    initialBotsSettings: { ...DEFAULT_BOTS_SETTINGS, recordAiExchanges: true },
    ...(options?.cliHarnessBin ? { antigravityCliBin: options.cliHarnessBin } : {}),
    emitEvent: (botId, event) => events.push({ botId, event }),
  })
  cleanups.push(() => svc.shutdown())
  return {
    dataDir,
    svc,
    bots: svc.api,
    toolCatalog,
    events,
    fakePi,
    openDb: () => {
      const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
      cleanups.push(() => db.close())
      return db
    },
  }
}

describe('bots.sqlite migration v28 -> v29 (bot_loaded_skills)', () => {
  it('upgrades a real v28 database to v29 with PK, FK cascade, nullable notified_hash, and zero backfill', async () => {
    expect(BOTS_SCHEMA_VERSION).toBe(39)
    const dir = await makeTempDir('opengit-v28-v29-')
    const dbPath = path.join(dir, 'bots.sqlite')

    // Build a real v28 database with an existing top-level bot, sub-bot, local skill, and library skill.
    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, {
      name: 'bots',
      migrations: BOTS_MIGRATIONS.filter((m) => m.version <= 28),
    })
    raw.prepare(
      `INSERT INTO bots (id, name, about, created_at, updated_at, greeted, unread)
       VALUES (?, ?, '', ?, ?, 0, 0)`,
    ).run('bot-owner', 'Owner Bot', 1000, 1000)
    raw.prepare(
      `INSERT INTO bots (id, name, parent_bot_id, about, created_at, updated_at, greeted, unread)
       VALUES (?, ?, ?, '', ?, ?, 0, 0)`,
    ).run('bot-child', 'Child Bot', 'bot-owner', 1000, 1000)
    const skillRowRes = raw
      .prepare(
        `INSERT INTO bot_knowledge (bot_id, kind, name, description, content, created_at, updated_at)
         VALUES (?, 'skill', 'existing-local', 'Existing local skill', '# Local\n\nBody', 1000, 1000)`,
      )
      .run('bot-owner')
    raw
      .prepare(
        `INSERT INTO bot_knowledge_fts (rowid, content, name, description)
         VALUES (?, '# Local\n\nBody', 'existing-local', 'Existing local skill')`,
      )
      .run(Number(skillRowRes.lastInsertRowid))
    raw.close()

    // Re-open with openBotsDb -> upgrades v28 -> v29 cleanly.
    const db = openBotsDb(dbPath)
    cleanups.push(() => db.close())
    expect(db.getSchemaVersion()).toBe(39)

    // No backfill: existing bots start with 0 load records.
    expect(db.listLoadedSkillsForBot('bot-owner')).toEqual([])
    expect(db.listLoadedSkillsForBot('bot-child')).toEqual([])

    // Upsert, get, notify, and PK overwrite behavior.
    const rec = db.upsertLoadedSkill({
      botId: 'bot-owner',
      source: 'library',
      skillRef: '42',
      skillNameAtLoad: 'deploy-checklist',
      loadedHash: 'hash-v1',
      loadedAt: 2000,
    })
    expect(rec).toEqual({
      botId: 'bot-owner',
      source: 'library',
      skillRef: '42',
      skillNameAtLoad: 'deploy-checklist',
      loadedHash: 'hash-v1',
      loadedAt: 2000,
      notifiedHash: null,
    })
    expect(db.markLoadedSkillNotified('bot-owner', 'library', '42', 'hash-v2', 'wrong-hash')).toBe(false)
    expect(db.markLoadedSkillNotified('bot-owner', 'library', '42', 'hash-v2', 'hash-v1')).toBe(true)
    expect(db.getLoadedSkill('bot-owner', 'library', '42')?.notifiedHash).toBe('hash-v2')

    // Re-upserting clears notified_hash.
    const refreshed = db.upsertLoadedSkill({
      botId: 'bot-owner',
      source: 'library',
      skillRef: '42',
      skillNameAtLoad: 'deploy-checklist-v2',
      loadedHash: 'hash-v2',
      loadedAt: 3000,
    })
    expect(refreshed.notifiedHash).toBeNull()
    expect(refreshed.skillNameAtLoad).toBe('deploy-checklist-v2')

    // Child bot load row + cascade delete when owner bot is deleted.
    db.upsertLoadedSkill({
      botId: 'bot-child',
      source: 'local',
      skillRef: '1',
      skillNameAtLoad: 'child-skill',
      loadedHash: 'child-h1',
      loadedAt: 2500,
    })
    expect(db.deleteBot('bot-owner')).toBe(true)
    expect(db.listLoadedSkillsForBot('bot-owner')).toEqual([])
    expect(db.listLoadedSkillsForBot('bot-child')).toEqual([])

    // Verify FTS integrity on upgraded DB.
    const verifyRaw = openSqliteConnection(dbPath)
    cleanups.push(() => verifyRaw.close())
    expect(() => verifyBotsFtsIntegrity(verifyRaw)).not.toThrow()
  })
})

describe('computeSkillFingerprint and renderBotTurnInstructions stale-skill notices', () => {
  it('computes deterministic order-independent fingerprints covering name, description, content, and attachment/script manifests', () => {
    const base = computeSkillFingerprint({
      source: 'external',
      name: 'release',
      description: 'Release checklist',
      content: '# Release\n\nRun checks.',
      contentHash: 'md-hash-1',
      attachments: [
        { relativePath: 'scripts/b.sh', originalName: 'b.sh', mimeType: 'text/x-sh', sizeBytes: 120, executable: true, runtime: 'shell' },
        { relativePath: 'docs/a.md', originalName: 'a.md', mimeType: 'text/markdown', sizeBytes: 50, executable: false, runtime: null },
      ],
    })
    const reordered = computeSkillFingerprint({
      source: 'external',
      name: 'release',
      description: 'Release checklist',
      content: '# Release\n\nRun checks.',
      contentHash: 'md-hash-1',
      attachments: [
        { relativePath: 'docs/a.md', originalName: 'a.md', mimeType: 'text/markdown', sizeBytes: 50, executable: false, runtime: null },
        { relativePath: 'scripts/b.sh', originalName: 'b.sh', mimeType: 'text/x-sh', sizeBytes: 120, executable: true, runtime: 'shell' },
      ],
    })
    expect(base).toBe(reordered)

    // Changing any covered dimension changes the fingerprint.
    expect(
      computeSkillFingerprint({
        source: 'external',
        name: 'release-v2',
        description: 'Release checklist',
        content: '# Release\n\nRun checks.',
        contentHash: 'md-hash-1',
        attachments: [
          { relativePath: 'scripts/b.sh', originalName: 'b.sh', mimeType: 'text/x-sh', sizeBytes: 120, executable: true, runtime: 'shell' },
        ],
      }),
    ).not.toBe(base)

    // Changing executable bit or script size changes fingerprint even with same SKILL.md contentHash.
    const chmodChanged = computeSkillFingerprint({
      source: 'external',
      name: 'release',
      description: 'Release checklist',
      content: '# Release\n\nRun checks.',
      contentHash: 'md-hash-1',
      attachments: [
        { relativePath: 'scripts/b.sh', originalName: 'b.sh', mimeType: 'text/x-sh', sizeBytes: 120, executable: false, runtime: 'shell' },
        { relativePath: 'docs/a.md', originalName: 'a.md', mimeType: 'text/markdown', sizeBytes: 50, executable: false, runtime: null },
      ],
    })
    expect(chmodChanged).not.toBe(base)

    const sizeChanged = computeSkillFingerprint({
      source: 'external',
      name: 'release',
      description: 'Release checklist',
      content: '# Release\n\nRun checks.',
      contentHash: 'md-hash-1',
      attachments: [
        { relativePath: 'scripts/b.sh', originalName: 'b.sh', mimeType: 'text/x-sh', sizeBytes: 121, executable: true, runtime: 'shell' },
        { relativePath: 'docs/a.md', originalName: 'a.md', mimeType: 'text/markdown', sizeBytes: 50, executable: false, runtime: null },
      ],
    })
    expect(sizeChanged).not.toBe(base)
  })

  it('formats renamed, updated, unavailable, capped overflow, and obligation-safe informational wording with zero paths/secrets', () => {
    const notices: BotStaleSkillNotice[] = [
      {
        kind: 'updated',
        source: 'library',
        skillRef: '4',
        handle: 'library:4',
        skillNameAtLoad: 'old-release',
        currentName: 'new-release',
      },
      {
        kind: 'unavailable',
        source: 'external',
        skillRef: 'ext-abc',
        handle: 'external:ext-abc',
        skillNameAtLoad: 'third-party-tool',
        reason: 'conflicted',
      },
    ]

    const rendered = renderBotTurnInstructions({
      activeBotOrigin: {
        botId: 'peer-bot',
        botName: 'Peer',
        hops: 1,
        maxHops: 5,
        directKind: 'request',
      },
      staleSkillNotices: notices,
    })

    expect(rendered).toContain('MUST call `respond_to_message`')
    expect(rendered).toContain('Informational only — do not reply to or acknowledge this notice separately; continue handling the current turn normally')
    expect(rendered).toContain('Skill "old-release" (now "new-release", library:4) changed since you loaded it; call `get_skill("library:4")` before relying on its instructions.')
    expect(rendered).toContain('Skill "third-party-tool" (external:ext-abc) is no longer available to you (name conflict); do not rely on previously loaded instructions.')
    expect(rendered).not.toContain('/Users/')
    expect(rendered).not.toContain('SKILL.md')

    // Wrapped block uses explicit <turn-instructions> tags and neutralizes closing tags.
    expect(formatTurnInstructionsBlock(rendered)).toMatch(/^<turn-instructions>\n[\s\S]+\n<\/turn-instructions>$/)
    expect(formatTurnInstructionsBlock('a </turn-instructions> b')).toBe(
      '<turn-instructions>\na &lt;/turn-instructions&gt; b\n</turn-instructions>',
    )

    // Routine obligation coexistence.
    const routineRendered = renderBotTurnInstructions({
      activeSystemOrigin: { source: 'routine', label: 'Daily check' },
      staleSkillNotices: [notices[0]],
    })
    expect(routineRendered).toContain('MUST call `complete_routine`')
    expect(routineRendered).toContain('Informational only')

    // Cap at 10 + overflow hint.
    const many: BotStaleSkillNotice[] = Array.from({ length: BOT_STALE_SKILL_NOTICE_MAX_ITEMS + 3 }, (_, idx) => ({
      kind: 'updated',
      source: 'library',
      skillRef: String(idx + 1),
      handle: `library:${idx + 1}`,
      skillNameAtLoad: `skill-${idx + 1}`,
      currentName: `skill-${idx + 1}`,
    }))
    const capped = renderStaleSkillNoticesSection(many)
    expect(capped).toContain('skill-10')
    expect(capped).not.toContain('skill-11')
    expect(capped).toContain('...and 3 more — call `list_skills`.')
  })
})

describe('Pi backend passive stale-skill notices, deferred ack/retry, mid-turn refresh, and zero side effects', () => {
  it('delivers coalesced notices in Pi <turn-instructions> user-message block & AI Request Inspector without mutating system prompt, acks once per hash, retries on failure/abort, and avoids wakes/metrics/transcript rows', async () => {
    let turnBehavior: 'normal' | 'reject' | 'model-error' | 'abort' | 'mid-turn-refresh' = 'normal'
    let refreshHandle = ''

    const fakePi = createFakePiBackend({
      async onPrompt(ctx) {
        if (turnBehavior === 'reject') {
          throw new Error('Pre-model auth failure')
        }
        if (turnBehavior === 'model-error') {
          ctx.emit({ type: 'message_end', error: 'API 429 rate limited' })
          ctx.emit({ type: 'settled', aborted: false })
          return
        }
        if (turnBehavior === 'abort') {
          ctx.emit({ type: 'settled', aborted: true })
          return
        }
        ctx.recordTrace()
        if (turnBehavior === 'mid-turn-refresh' && refreshHandle) {
          ctx.emit({ type: 'tool_start', id: 'tc-refresh', name: 'get_skill', summary: refreshHandle })
          const res = await ctx.executeTool('get_skill', { name: refreshHandle })
          expect(res.isError).not.toBe(true)
          ctx.emit({ type: 'tool_end', id: 'tc-refresh', output: res.text, isError: false })
        }
        ctx.emit({ type: 'text', delta: `Handled turn ${ctx.turnNumber}` })
        ctx.emit({ type: 'message_end' })
        ctx.emit({ type: 'settled', aborted: false })
      },
    })

    const env = await createBotsEnv({ backend: fakePi.backend })
    const bot = await env.bots.create({ name: 'Release Helper', about: 'Handles releases' })
    const lib = await env.bots.saveLibrarySkill({
      name: 'release-v1',
      description: 'Original release steps',
      content: '# Release v1\n\nSECRET_TOKEN_DO_NOT_LEAK_IN_NOTICE',
    })
    await env.bots.setBotSkillInclusion(bot.id, { source: 'library', id: String(lib.skill.id) }, 'include')

    // Turn 1: initial turn without loaded skills -> no <turn-instructions> stale notice.
    await env.bots.prompt(bot.id, 'Hello')
    await waitFor(() => fakePi.turns.length === 1)
    expect(fakePi.turns[0].message).toBe('[Message from the user:]\n\nHello')
    expect(fakePi.turns[0].message).not.toContain('<turn-instructions>')

    // Bot calls get_skill for self to load the library skill.
    const execTool = fakePi.sessionToolExecutors.get(bot.id)!
    const getRes = await execTool('get_skill', { name: 'release-v1' })
    expect(getRes.isError).not.toBe(true)

    const db = env.openDb()
    const loadedBefore = db.getLoadedSkill(bot.id, 'library', String(lib.skill.id))
    expect(loadedBefore).not.toBeNull()
    expect(loadedBefore?.skillNameAtLoad).toBe('release-v1')
    expect(loadedBefore?.notifiedHash).toBeNull()

    // Record baseline counts before editing the library skill.
    const botBeforeEdit = db.getBot(bot.id)!
    const messagesBeforeEdit = db.listMessages(bot.id).length
    const metricLookupsBefore = db.metrics.querySkillsDashboard({
      from: 0,
      to: Date.now() + 60_000,
      botIds: [bot.id],
    }).kpis.totalLookups

    // Edit library skill multiple times (content, description, rename, and add attachment) -> must coalesce!
    await env.bots.saveLibrarySkill({
      id: lib.skill.id,
      name: 'release-v1',
      description: 'Updated description',
      content: '# Release v2\n\nIntermediate edit',
    })
    await env.bots.saveLibrarySkill({
      id: lib.skill.id,
      name: 'release-v2',
      description: 'Final description',
      content: '# Release v3\n\nSUPER_SECRET_BODY_VALUE',
    })

    // Passive contract: editing the skill caused ZERO wakes, ZERO unread increment, ZERO transcript rows,
    // ZERO idle-compaction-anchor mutation, and ZERO skill metric rows!
    expect(fakePi.turns.length).toBe(1)
    const botAfterEdit = db.getBot(bot.id)!
    expect(botAfterEdit.unread).toBe(botBeforeEdit.unread)
    expect(botAfterEdit.idleCompactionAnchorAt).toBe(botBeforeEdit.idleCompactionAnchorAt)
    expect(db.listMessages(bot.id).length).toBe(messagesBeforeEdit)
    expect(
      db.metrics.querySkillsDashboard({ from: 0, to: Date.now() + 60_000, botIds: [bot.id] }).kpis.totalLookups,
    ).toBe(metricLookupsBefore)

    // Turn 2: pre-model failure (prompt rejects) -> notice attached, NOT committed!
    turnBehavior = 'reject'
    await env.bots.prompt(bot.id, 'Run deploy (fail 1)')
    await waitFor(() => fakePi.turns.length === 2 && db.listMessages(bot.id).some((m) => m.kind === 'notice'))
    expect(fakePi.turns[1].message).toContain('<turn-instructions>')
    expect(fakePi.turns[1].message).toContain('Skill "release-v1" (now "release-v2", library:')
    expect(fakePi.turns[1].message).not.toContain('SUPER_SECRET_BODY_VALUE')
    expect(db.getLoadedSkill(bot.id, 'library', String(lib.skill.id))?.notifiedHash).toBeNull()

    // Turn 3: model error (message_end with error) -> retried, still NOT committed!
    turnBehavior = 'model-error'
    await env.bots.prompt(bot.id, 'Run deploy (fail 2)')
    await waitFor(() => fakePi.turns.length === 3)
    await new Promise((r) => setTimeout(r, 50))
    expect(fakePi.turns[2].message).toContain('Skill "release-v1" (now "release-v2"')
    expect(db.getLoadedSkill(bot.id, 'library', String(lib.skill.id))?.notifiedHash).toBeNull()

    // Turn 4: aborted turn -> retried, still NOT committed!
    turnBehavior = 'abort'
    await env.bots.prompt(bot.id, 'Run deploy (aborted)')
    await waitFor(() => fakePi.turns.length === 4)
    await new Promise((r) => setTimeout(r, 50))
    expect(fakePi.turns[3].message).toContain('Skill "release-v1" (now "release-v2"')
    expect(db.getLoadedSkill(bot.id, 'library', String(lib.skill.id))?.notifiedHash).toBeNull()

    // Turn 5: succeeds -> notice delivered in <turn-instructions> AND captured by AI Request Inspector, then committed!
    turnBehavior = 'normal'
    await env.bots.prompt(bot.id, 'Run deploy (succeeds)')
    await waitFor(() => db.getLoadedSkill(bot.id, 'library', String(lib.skill.id))?.notifiedHash !== null)
    expect(fakePi.turns[4].message).toContain('<turn-instructions>')
    expect(fakePi.turns[4].message).toContain('Skill "release-v1" (now "release-v2"')
    expect(fakePi.turns[4].message).toContain('Informational only')

    // Verify AI Request Inspector captured the user message with the stale skill notice!
    const exchanges = db.listAiExchangeSummaries({ botId: bot.id })
    expect(exchanges.length).toBeGreaterThan(0)
    const latestExchange = db.getAiExchange(exchanges[0].id)
    expect(JSON.stringify(latestExchange?.canonicalContext)).toContain('Skill \\"release-v1\\" (now \\"release-v2\\"')

    // Verify zero stale-skill transcript rows were written to bot_messages.
    const allMessages = db.listMessages(bot.id)
    for (const m of allMessages) {
      expect(m.searchText).not.toContain('Stale loaded skills')
    }
    // Verify zero extra skill metric events were created by notice delivery.
    expect(
      db.metrics.querySkillsDashboard({ from: 0, to: Date.now() + 60_000, botIds: [bot.id] }).kpis.totalLookups,
    ).toBe(metricLookupsBefore)

    // Turn 6: no further edits -> NO duplicate notice!
    await env.bots.prompt(bot.id, 'Follow-up')
    await waitFor(() => fakePi.turns.length === 6)
    expect(fakePi.turns[5].message).toBe('[Message from the user:]\n\nFollow-up')

    // Attachment-only edit on library skill changes fingerprint -> triggers notice again!
    const attFile = path.join(env.dataDir, 'helper.sh')
    await fs.writeFile(attFile, '#!/bin/sh\necho hi\n', 'utf8')
    await env.bots.saveLibrarySkill({
      id: lib.skill.id,
      name: 'release-v2',
      description: 'Final description',
      content: '# Release v3\n\nSUPER_SECRET_BODY_VALUE',
      addAttachments: [{ path: attFile, name: 'helper.sh' }],
    })

    // Turn 7: bot refreshes via get_skill MID-TURN -> updates loaded_hash & clears notified_hash (suppresses pending commit)!
    turnBehavior = 'mid-turn-refresh'
    refreshHandle = formatSkillHandle('library', lib.skill.id)
    await env.bots.prompt(bot.id, 'Refresh mid-turn')
    await waitFor(() => fakePi.turns.length === 7 && db.getLoadedSkill(bot.id, 'library', String(lib.skill.id))?.notifiedHash === null)
    expect(fakePi.turns[6].message).toContain('Skill "release-v1" (now "release-v2"')
    // Wait for settle to ensure commitPendingSkillNotices did NOT re-set notified_hash after mid-turn get_skill.
    await new Promise((r) => setTimeout(r, 60))
    const afterRefresh = db.getLoadedSkill(bot.id, 'library', String(lib.skill.id))!
    expect(afterRefresh.notifiedHash).toBeNull()
    expect(afterRefresh.skillNameAtLoad).toBe('release-v2')

    // Turn 8: up-to-date after mid-turn refresh -> NO notice!
    turnBehavior = 'normal'
    await env.bots.prompt(bot.id, 'After mid-turn refresh')
    await waitFor(() => fakePi.turns.length === 8)
    expect(fakePi.turns[7].message).toBe('[Message from the user:]\n\nAfter mid-turn refresh')

    // Exclude library skill -> unavailable notice; failed turn retries, successful turn deletes load row!
    await env.bots.setBotSkillInclusion(bot.id, { source: 'library', id: String(lib.skill.id) }, 'exclude')
    turnBehavior = 'abort'
    await env.bots.prompt(bot.id, 'Excluded aborted')
    await waitFor(() => fakePi.turns.length === 9)
    await new Promise((r) => setTimeout(r, 50))
    expect(fakePi.turns[8].message).toContain('is no longer available to you (no longer included)')
    // Row still exists after aborted turn!
    expect(db.getLoadedSkill(bot.id, 'library', String(lib.skill.id))).not.toBeNull()

    turnBehavior = 'normal'
    await env.bots.prompt(bot.id, 'Excluded delivered')
    await waitFor(() => db.getLoadedSkill(bot.id, 'library', String(lib.skill.id)) === null)
    expect(fakePi.turns[9].message).toContain('is no longer available to you (no longer included)')

    // Turn 11: re-include the library skill (even after another edit) -> NO bogus stale notice because row was deleted!
    await env.bots.saveLibrarySkill({
      id: lib.skill.id,
      name: 'release-v2',
      description: 'Edited while excluded',
      content: '# Release v4',
    })
    await env.bots.setBotSkillInclusion(bot.id, { source: 'library', id: String(lib.skill.id) }, 'include')
    await env.bots.prompt(bot.id, 'After re-include')
    await waitFor(() => fakePi.turns.length === 11)
    expect(fakePi.turns[10].message).toBe('[Message from the user:]\n\nAfter re-include')
  })

  it('does not attach stale notices on steer delivery and picks them up on the next turn boundary', async () => {
    let releaseFirstTurn: (() => void) | null = null
    const fakePi = createFakePiBackend({
      async onPrompt(ctx) {
        if (ctx.turnNumber === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstTurn = resolve
          })
        }
        ctx.emit({ type: 'text', delta: `Done ${ctx.turnNumber}` })
        ctx.emit({ type: 'message_end' })
        ctx.emit({ type: 'settled', aborted: false })
      },
    })

    const env = await createBotsEnv({ backend: fakePi.backend })
    const bot = await env.bots.create({ name: 'Busy Bot', about: 'Tests steering' })
    const lib = await env.bots.saveLibrarySkill({
      name: 'ops-guide',
      description: 'Ops guide',
      content: '# Ops v1',
    })
    await env.bots.setBotSkillInclusion(bot.id, { source: 'library', id: String(lib.skill.id) }, 'include')

    // Start turn 1 (blocks until released) and record load row before edit.
    const db = env.openDb()
    db.upsertLoadedSkill({
      botId: bot.id,
      source: 'library',
      skillRef: String(lib.skill.id),
      skillNameAtLoad: 'ops-guide',
      loadedHash: computeLibrarySkillFingerprint(db.skillLibrary.getProfileSkill(lib.skill.id)!, []),
    })

    await env.bots.prompt(bot.id, 'Long turn 1')
    await waitFor(() => releaseFirstTurn !== null)

    // Edit library skill while bot is busy -> must NOT interrupt or attach on steer!
    await env.bots.saveLibrarySkill({
      id: lib.skill.id,
      name: 'ops-guide',
      description: 'Ops guide v2',
      content: '# Ops v2',
    })

    // Queue & steer a message while busy -> steer_delivered must NOT inject stale-skill notices!
    await env.bots.prompt(bot.id, 'Steer note')
    const openState = await env.bots.open(bot.id)
    const queuedItem = openState.transcript.queued?.[0]
    expect(queuedItem).toBeDefined()
    await env.bots.steerQueued(bot.id, queuedItem!.id)
    await new Promise((r) => setTimeout(r, 40))
    expect(fakePi.steerMessages).toHaveLength(1)
    expect(fakePi.steerMessages[0].message).toBe('[Message from the user:]\n\nSteer note')
    expect(fakePi.steerMessages[0].message).not.toContain('Stale loaded skills')

    // Finish turn 1, then send turn 2 -> turn 2 picks up the stale notice cleanly!
    releaseFirstTurn!()
    await waitFor(async () => (await env.bots.list()).bots.find((b) => b.id === bot.id)?.busy === false)
    await env.bots.prompt(bot.id, 'Next turn 2')
    await waitFor(() => fakePi.turns.length === 2)
    expect(fakePi.turns[1].message).toContain('<turn-instructions>')
    expect(fakePi.turns[1].message).toContain('Skill "ops-guide"')
  })
})

describe('Self vs owner-targeted skill tool semantics (get_skill, add_skill, remove_skill)', () => {
  it('records loads only for self, avoids self-nag on own add_skill/remove_skill, and notifies sub-bot on owner edits/deletes', async () => {
    const fakePi = createFakePiBackend()
    const env = await createBotsEnv({ backend: fakePi.backend })

    const owner = await env.bots.create({ name: 'Owner', about: 'Top-level owner' })
    const db = env.openDb()

    const workerTpl = await env.svc.botTemplates.api.create({
      name: 'Worker Template',
      about: 'Pi worker preset',
      backend: 'pi',
      model: { provider: 'openai', id: 'gpt-4o' },
      assignToAllBots: true,
    })

    // Hydrate owner live session and create a direct sub-bot via `create_bot`.
    await env.bots.prompt(owner.id, 'Init owner')
    await waitFor(() => fakePi.turns.length === 1)
    const ownerExec = fakePi.sessionToolExecutors.get(owner.id)!
    const createdChildRes = await ownerExec('create_bot', {
      template: workerTpl.id,
      name: 'Worker',
      about: 'Direct sub-bot',
    })
    expect(createdChildRes.isError).not.toBe(true)
    const childId = (createdChildRes.details as { bot: { id: string } }).bot.id

    await env.bots.prompt(childId, 'Init child')
    await waitFor(() => fakePi.turns.length === 2)
    const childExec = fakePi.sessionToolExecutors.get(childId)!
    const child = { id: childId }

    // Child creates a local skill via self add_skill (not yet loaded via get_skill -> no load row created).
    const addRes = await childExec('add_skill', {
      name: 'worker-sop',
      description: 'Worker SOP v1',
      content: '# SOP v1',
    })
    expect(addRes.isError).not.toBe(true)
    const skillId = (addRes.details as { skill: { id: number } }).skill.id
    expect(db.listLoadedSkillsForBot(child.id)).toEqual([])

    // Owner inspects child's skill via get_skill(botId=child.id) -> MUST NOT record load row for child or owner!
    const ownerInspect = await ownerExec('get_skill', { botId: child.id, name: 'worker-sop' })
    expect(ownerInspect.isError).not.toBe(true)
    expect(db.listLoadedSkillsForBot(child.id)).toEqual([])
    expect(db.listLoadedSkillsForBot(owner.id)).toEqual([])

    // Child calls get_skill for self -> records load row!
    const childGet = await childExec('get_skill', { name: 'worker-sop' })
    expect(childGet.isError).not.toBe(true)
    const loaded1 = db.getLoadedSkill(child.id, 'local', String(skillId))
    expect(loaded1).not.toBeNull()

    // Child edits its OWN skill via self add_skill -> updates loaded_hash & clears notified_hash -> NO self-nag!
    const selfUpdate = await childExec('add_skill', {
      name: 'worker-sop',
      description: 'Worker SOP v2 (self)',
      content: '# SOP v2 (self)',
    })
    expect(selfUpdate.isError).not.toBe(true)
    const loaded2 = db.getLoadedSkill(child.id, 'local', String(skillId))!
    expect(loaded2.loadedHash).not.toBe(loaded1!.loadedHash)
    expect(loaded2.notifiedHash).toBeNull()

    await env.bots.prompt(child.id, 'Turn after self add_skill')
    await waitFor(() => fakePi.turns.length === 3)
    expect(fakePi.turns[2].message).toBe('[Message from the user:]\n\nTurn after self add_skill')

    // Owner edits child's local skill via add_skill(botId=child.id) -> leaves child's load row untouched -> child notified!
    const ownerUpdate = await ownerExec('add_skill', {
      botId: child.id,
      name: 'worker-sop',
      description: 'Worker SOP v3 (owner)',
      content: '# SOP v3 (owner)',
    })
    expect(ownerUpdate.isError).not.toBe(true)
    expect(db.getLoadedSkill(child.id, 'local', String(skillId))?.loadedHash).toBe(loaded2.loadedHash)

    await env.bots.prompt(child.id, 'Turn after owner edit')
    await waitFor(() => fakePi.turns.length === 4)
    expect(fakePi.turns[3].message).toContain(`Skill "worker-sop" (local:${skillId}) changed since you loaded it`)

    // Owner deletes child's local skill via remove_skill(botId=child.id) -> leaves child's load row -> unavailable notice!
    const ownerRemove = await ownerExec('remove_skill', { botId: child.id, id: skillId })
    expect(ownerRemove.isError).not.toBe(true)
    expect(db.getLoadedSkill(child.id, 'local', String(skillId))).not.toBeNull()

    await env.bots.prompt(child.id, 'Turn after owner remove')
    await waitFor(() => fakePi.turns.length === 5 && db.getLoadedSkill(child.id, 'local', String(skillId)) === null)
    expect(fakePi.turns[4].message).toContain(`Skill "worker-sop" (local:${skillId}) is no longer available to you (removed)`)

    // Self remove_skill deletes own load row immediately -> NO unavailable notice!
    const add2 = await childExec('add_skill', {
      name: 'ephemeral-sop',
      description: 'Temp SOP',
      content: '# Temp',
    })
    const skill2Id = (add2.details as { skill: { id: number } }).skill.id
    await childExec('get_skill', { id: skill2Id })
    expect(db.getLoadedSkill(child.id, 'local', String(skill2Id))).not.toBeNull()

    const selfRemove = await childExec('remove_skill', { id: skill2Id })
    expect(selfRemove.isError).not.toBe(true)
    expect(db.getLoadedSkill(child.id, 'local', String(skill2Id))).toBeNull()

    await env.bots.prompt(child.id, 'Turn after self remove')
    await waitFor(() => fakePi.turns.length === 6)
    expect(fakePi.turns[5].message).toBe('[Message from the user:]\n\nTurn after self remove')
  })
})

describe('External skill sources: SKILL.md, manifest, disk-ahead cache refresh, DB-only turn checks, invalid/missing/conflicted', () => {
  it('handles external SKILL.md edits, manifest edits, disk-ahead get_skill without false positive, and invalid/missing/conflicted states', async () => {
    const fakePi = createFakePiBackend()
    const env = await createBotsEnv({ backend: fakePi.backend })
    const sourceRoot = await makeTempDir('opengit-ext-stale-')

    const bundleDir = await createExternalBundle(sourceRoot, 'ext-deploy', {
      name: 'ext-deploy',
      description: 'External deploy v1',
      body: '# External Deploy v1',
      files: {
        'scripts/run.sh': { content: '#!/bin/sh\necho v1\n', mode: 0o755 },
      },
    })

    const added = await env.bots.addExternalSkillSource({ rootPath: sourceRoot, label: 'Test External' })
    const bot = await env.bots.create({ name: 'Ext Bot', about: 'Uses external skills' })
    const db = env.openDb()
    const extSkill = db.skillLibrary.listExternalSkills({ sourceId: added.id })[0]!
    expect(extSkill).toBeDefined()
    await env.bots.setBotSkillInclusion(bot.id, { source: 'external', id: extSkill.id }, 'include')

    // Init live session & load external skill.
    await env.bots.prompt(bot.id, 'Init')
    await waitFor(() => fakePi.turns.length === 1)
    const execTool = fakePi.sessionToolExecutors.get(bot.id)!

    // 1. Disk-ahead-of-DB: edit SKILL.md on disk BEFORE rescanning, then call get_skill!
    // get_skill scans fresh disk, refreshes DB cache row, and records fresh fingerprint -> NO false positive on next turn!
    await fs.writeFile(
      path.join(bundleDir, 'SKILL.md'),
      '---\nname: ext-deploy\ndescription: External deploy disk-ahead\n---\n\n# Disk Ahead v2\n',
      'utf8',
    )
    const freshGet = await execTool('get_skill', { name: 'ext-deploy' })
    expect(freshGet.isError).not.toBe(true)
    expect(freshGet.text).toContain('Disk Ahead v2')

    // Verify DB cache was refreshed by get_skill so DB-only turn comparison matches!
    const refreshedDbExt = db.skillLibrary.getExternalSkill(extSkill.id)!
    expect(refreshedDbExt.description).toBe('External deploy disk-ahead')
    const loadedExt = db.getLoadedSkill(bot.id, 'external', extSkill.id)!
    expect(loadedExt.loadedHash).toBe(computeExternalSkillFingerprint(refreshedDbExt))

    await env.bots.prompt(bot.id, 'Turn right after disk-ahead get_skill')
    await waitFor(() => fakePi.turns.length === 2)
    expect(fakePi.turns[1].message).toBe('[Message from the user:]\n\nTurn right after disk-ahead get_skill')

    // 2. Verify turn-start stale detection is strictly DB-only (editing disk WITHOUT rescan does NOT scan disk on turn start).
    await fs.writeFile(
      path.join(bundleDir, 'scripts/run.sh'),
      '#!/bin/sh\necho "updated script with longer body"\n',
      'utf8',
    )
    // Before rescan: DB still has old manifest -> zero disk scan on turn start -> no notice yet.
    expect(detectStaleLoadedSkillsForBot(db, bot.id)).toEqual([])

    // 3. Rescan picks up manifest-only change (SKILL.md untouched!) -> next turn gets updated notice!
    await env.bots.rescanExternalSkillSources(added.id)
    await env.bots.prompt(bot.id, 'Turn after manifest-only rescan')
    await waitFor(() => fakePi.turns.length === 3)
    expect(fakePi.turns[2].message).toContain(`Skill "ext-deploy" (external:${extSkill.id}) changed since you loaded it`)

    // 4. External SKILL.md becomes invalid -> rescan -> unavailable notice with NO local paths leaked!
    await fs.writeFile(path.join(bundleDir, 'SKILL.md'), 'not valid yaml frontmatter at all', 'utf8')
    await env.bots.rescanExternalSkillSources(added.id)
    await env.bots.prompt(bot.id, 'Turn after invalid external')
    await waitFor(() => fakePi.turns.length === 4 && db.getLoadedSkill(bot.id, 'external', extSkill.id) === null)
    expect(fakePi.turns[3].message).toContain(`Skill "ext-deploy" (external:${extSkill.id}) is no longer available to you (invalid)`)
    expect(fakePi.turns[3].message).not.toContain(sourceRoot)
    expect(fakePi.turns[3].message).not.toContain(bundleDir)

    // 5. Restore external skill, re-load it, then create a name conflict with a bot-local skill -> unavailable (name conflict)!
    await fs.writeFile(
      path.join(bundleDir, 'SKILL.md'),
      '---\nname: ext-deploy\ndescription: Restored\n---\n\n# Restored\n',
      'utf8',
    )
    await env.bots.rescanExternalSkillSources(added.id)
    await execTool('get_skill', { name: 'ext-deploy' })
    expect(db.getLoadedSkill(bot.id, 'external', extSkill.id)).not.toBeNull()

    // Create a local skill named "clash-name", then rename external skill on disk to "clash-name" and rescan.
    await execTool('add_skill', {
      name: 'clash-name',
      description: 'Local skill owning clash-name',
      content: '# Local clash',
    })
    await fs.writeFile(
      path.join(bundleDir, 'SKILL.md'),
      '---\nname: clash-name\ndescription: Drifted colliding external skill\n---\n\n# Drifted\n',
      'utf8',
    )
    await env.bots.rescanExternalSkillSources(added.id)
    await env.bots.prompt(bot.id, 'Turn after external conflict')
    await waitFor(() => fakePi.turns.length === 5 && db.getLoadedSkill(bot.id, 'external', extSkill.id) === null)
    expect(fakePi.turns[4].message).toContain(`Skill "ext-deploy" (external:${extSkill.id}) is no longer available to you (name conflict)`)

    // 6. Restore unique name, load again, delete folder -> missing -> unavailable (missing)!
    await fs.writeFile(
      path.join(bundleDir, 'SKILL.md'),
      '---\nname: ext-deploy\ndescription: Restored again\n---\n\n# Restored 2\n',
      'utf8',
    )
    await env.bots.rescanExternalSkillSources(added.id)
    await execTool('get_skill', { name: 'ext-deploy' })
    await fs.rm(bundleDir, { recursive: true, force: true })
    await env.bots.rescanExternalSkillSources(added.id)
    await env.bots.prompt(bot.id, 'Turn after external missing')
    await waitFor(() => fakePi.turns.length === 6 && db.getLoadedSkill(bot.id, 'external', extSkill.id) === null)
    expect(fakePi.turns[5].message).toContain(`Skill "ext-deploy" (external:${extSkill.id}) is no longer available to you (missing)`)
  })
})

describe('Conversation lifecycle: New conversation, compaction (success vs failed/cancelled), include-in-all-bots, and bot deletion', () => {
  it('clears loaded skills on New conversation and successful compaction, preserves on failed/cancelled compaction', async () => {
    let compactMode: 'succeed' | 'fail' | 'cancel' = 'fail'
    const fakePi = createFakePiBackend({
      async onCompact(ctx) {
        ctx.emit({ type: 'notice', tone: 'info', text: 'Compacting conversation…', transient: true })
        if (compactMode === 'fail') {
          ctx.emit({ type: 'notice', tone: 'error', text: 'Compaction failed: provider timeout' })
          throw new Error('provider timeout')
        }
        if (compactMode === 'cancel') {
          ctx.emit({ type: 'notice', tone: 'info', text: 'Compaction cancelled.' })
          throw new Error('Compaction cancelled.')
        }
        ctx.emit({ type: 'notice', tone: 'info', text: 'Compacted conversation (120,000 tokens summarized).' })
        return { summary: 'Compacted', tokensBefore: 120_000 }
      },
    })

    const env = await createBotsEnv({ backend: fakePi.backend })
    const bot = await env.bots.create({ name: 'Lifecycle Bot', about: 'Tests lifecycle' })
    const lib = await env.bots.saveLibrarySkill({
      name: 'shared-guide',
      description: 'Shared guide',
      content: '# Guide v1',
      includeInAllBots: true,
    })

    // Start session and load library skill.
    await env.bots.prompt(bot.id, 'First turn')
    await waitFor(() => fakePi.turns.length === 1)
    const execTool = fakePi.sessionToolExecutors.get(bot.id)!
    await execTool('get_skill', { name: 'shared-guide' })

    const db = env.openDb()
    expect(db.listLoadedSkillsForBot(bot.id)).toHaveLength(1)

    // Edit skill so it's stale.
    await env.bots.saveLibrarySkill({
      id: lib.skill.id,
      name: 'shared-guide',
      description: 'Shared guide v2',
      content: '# Guide v2',
      includeInAllBots: true,
    })

    // 1. Failed manual compaction MUST preserve bot_loaded_skills!
    compactMode = 'fail'
    await expect(env.bots.compact(bot.id)).rejects.toThrow('provider timeout')
    expect(db.listLoadedSkillsForBot(bot.id)).toHaveLength(1)

    // 2. Cancelled manual compaction MUST preserve bot_loaded_skills!
    compactMode = 'cancel'
    await expect(env.bots.compact(bot.id)).rejects.toThrow('Compaction cancelled.')
    expect(db.listLoadedSkillsForBot(bot.id)).toHaveLength(1)

    // 3. Successful manual compaction MUST clear bot_loaded_skills -> next turn gets NO bogus stale notice!
    compactMode = 'succeed'
    await env.bots.compact(bot.id)
    expect(db.listLoadedSkillsForBot(bot.id)).toEqual([])

    await env.bots.prompt(bot.id, 'After manual compaction')
    await waitFor(() => fakePi.turns.length === 2)
    expect(fakePi.turns[1].message).toBe('[Message from the user:]\n\nAfter manual compaction')

    // 4. Pi auto-compaction (emitted while session.compacting === false) clears bot_loaded_skills on success, preserves on failure!
    await execTool('get_skill', { name: 'shared-guide' })
    expect(db.listLoadedSkillsForBot(bot.id)).toHaveLength(1)
    const emit = fakePi.sessionEmitters.get(bot.id)!
    emit({ type: 'notice', tone: 'info', text: 'Compacting conversation…', transient: true })
    emit({ type: 'notice', tone: 'error', text: 'Compaction failed: auto error' })
    expect(db.listLoadedSkillsForBot(bot.id)).toHaveLength(1)

    emit({ type: 'notice', tone: 'info', text: 'Compacting conversation…', transient: true })
    emit({ type: 'notice', tone: 'info', text: 'Compacted conversation (100,000 tokens summarized).' })
    expect(db.listLoadedSkillsForBot(bot.id)).toEqual([])

    // 5. New conversation deletes bot_loaded_skills atomically -> no bogus notice in cleared conversation!
    await execTool('get_skill', { name: 'shared-guide' })
    expect(db.listLoadedSkillsForBot(bot.id)).toHaveLength(1)
    await env.bots.saveLibrarySkill({
      id: lib.skill.id,
      name: 'shared-guide',
      description: 'Shared guide v3',
      content: '# Guide v3',
      includeInAllBots: true,
    })

    await env.bots.newConversation(bot.id)
    expect(db.listLoadedSkillsForBot(bot.id)).toEqual([])

    // Next turn in cleared conversation produces NO stale notice.
    await env.bots.prompt(bot.id, 'Fresh conversation turn')
    await waitFor(() => fakePi.turns.length === 3)
    expect(fakePi.turns[2].message).toBe('[Message from the user:]\n\nFresh conversation turn')

    // 6. Disabling include_in_all_bots produces unavailable notice for loaded inherited skill!
    const execToolAfterClear = fakePi.sessionToolExecutors.get(bot.id)!
    await execToolAfterClear('get_skill', { name: 'shared-guide' })
    await env.bots.setLibrarySkillIncludeInAllBots({ source: 'library', id: String(lib.skill.id) }, false)

    await env.bots.prompt(bot.id, 'After include_in_all_bots turned off')
    await waitFor(() => fakePi.turns.length === 4 && db.getLoadedSkill(bot.id, 'library', String(lib.skill.id)) === null)
    expect(fakePi.turns[3].message).toContain('is no longer available to you (no longer included)')
  })
})

describe('CLI-backed bot parity: <turn-instructions> prefix, deferred ack/retry, and /compact clearing', () => {
  it('injects compact stale-skill notices in CLI <turn-instructions> prefix, retries on failed turn, and clears on successful /compact', async () => {
    const agyDir = await makeTempDir('opengit-stale-cli-agy-')
    const libSkillName = 'cli-release'
    const fakeAgy = await createFakeInteractiveAntigravityBin(agyDir)
    await fakeAgy.setScript({
      conversationId: 'conv-stale-cli-1',
      turns: [
        // Turn 1: call get_skill via real MCP bridge to load the library skill.
        {
          mcpCalls: [{ name: 'get_skill', args: { name: libSkillName } }],
          response: 'Loaded skill.',
        },
        // Turn 2: fails with error -> stale notice must NOT be acknowledged!
        {
          error: 'Simulated CLI turn error',
        },
        // Turn 3: succeeds -> stale notice retried and acknowledged!
        {
          response: 'Acknowledged updated skill on retry.',
        },
        // Turn 4: clean follow-up -> NO stale notice!
        {
          response: 'Clean follow-up.',
        },
        // Turn 5: after /compact -> NO stale notice even after another edit!
        {
          response: 'After compact.',
        },
      ],
      compactions: [
        { fail: 'Simulated /compact failure' },
        { summary: 'Compacted CLI session' },
      ],
    })

    const env = await createBotsEnv({ cliHarnessBin: fakeAgy.binPath })
    const bot = await env.bots.create({
      name: 'CLI Skill Bot',
      about: 'CLI-backed bot',
      backend: 'cli-agent',
      harnessId: 'antigravity',
    })
    const lib = await env.bots.saveLibrarySkill({
      name: libSkillName,
      description: 'CLI release steps v1',
      content: '# CLI Release v1',
    })
    await env.bots.setBotSkillInclusion(bot.id, { source: 'library', id: String(lib.skill.id) }, 'include')

    const db = env.openDb()

    // Turn 1: loads skill via real MCP bridge `get_skill`.
    await env.bots.prompt(bot.id, 'Load the release skill')
    await waitFor(async () => {
      const log = await fakeAgy.readTurns()
      return log.filter((t) => t.kind === 'prompt').length >= 1 && db.getLoadedSkill(bot.id, 'library', String(lib.skill.id)) !== null
    })
    await waitFor(async () => (await env.bots.list()).bots.find((b) => b.id === bot.id)?.busy === false)

    // Edit & rename library skill.
    await env.bots.saveLibrarySkill({
      id: lib.skill.id,
      name: 'cli-release-v2',
      description: 'CLI release steps v2',
      content: '# CLI Release v2',
    })

    // Turn 2: fails -> receives <turn-instructions> with stale notice, does NOT commit notified_hash!
    await env.bots.prompt(bot.id, 'Attempt task (fails)')
    await waitFor(async () => (await fakeAgy.readTurns()).filter((t) => t.kind === 'prompt').length >= 2)
    await waitFor(async () => (await env.bots.list()).bots.find((b) => b.id === bot.id)?.busy === false)

    const turnsAfter2 = (await fakeAgy.readTurns()).filter((t) => t.kind === 'prompt')
    expect(turnsAfter2[1].prompt).toContain('<turn-instructions>')
    expect(turnsAfter2[1].prompt).toContain(`Skill "cli-release" (now "cli-release-v2", library:${lib.skill.id}) changed since you loaded it`)
    expect(db.getLoadedSkill(bot.id, 'library', String(lib.skill.id))?.notifiedHash).toBeNull()

    // Turn 3: succeeds -> retries notice in <turn-instructions>, then commits notified_hash!
    await env.bots.prompt(bot.id, 'Attempt task (succeeds)')
    await waitFor(() => db.getLoadedSkill(bot.id, 'library', String(lib.skill.id))?.notifiedHash !== null)
    await waitFor(async () => (await env.bots.list()).bots.find((b) => b.id === bot.id)?.busy === false)

    const turnsAfter3 = (await fakeAgy.readTurns()).filter((t) => t.kind === 'prompt')
    expect(turnsAfter3[2].prompt).toContain('<turn-instructions>')
    expect(turnsAfter3[2].prompt).toContain(`Skill "cli-release" (now "cli-release-v2", library:${lib.skill.id})`)

    // Zero stale-skill transcript rows persisted in bot_messages.
    for (const msg of db.listMessages(bot.id)) {
      expect(msg.searchText).not.toContain('Stale loaded skills')
    }

    // Turn 4: clean follow-up -> no <turn-instructions> stale notice!
    await env.bots.prompt(bot.id, 'Clean follow-up')
    await waitFor(async () => (await fakeAgy.readTurns()).filter((t) => t.kind === 'prompt').length >= 4)
    await waitFor(async () => (await env.bots.list()).bots.find((b) => b.id === bot.id)?.busy === false)
    const turnsAfter4 = (await fakeAgy.readTurns()).filter((t) => t.kind === 'prompt')
    expect(turnsAfter4[3].prompt).not.toContain('<turn-instructions>')
    expect(turnsAfter4[3].prompt).not.toContain('Stale loaded skills')

    // Edit again -> failed CLI /compact preserves load row; successful CLI /compact clears load row!
    await env.bots.saveLibrarySkill({
      id: lib.skill.id,
      name: 'cli-release-v2',
      description: 'CLI release steps v3',
      content: '# CLI Release v3',
    })
    await expect(env.bots.compact(bot.id)).rejects.toThrow(/Simulated \/compact failure/i)
    expect(db.listLoadedSkillsForBot(bot.id)).toHaveLength(1)

    await env.bots.compact(bot.id)
    expect(db.listLoadedSkillsForBot(bot.id)).toEqual([])

    // Turn 5: after successful /compact -> no stale notice!
    await env.bots.prompt(bot.id, 'Post compact turn')
    await waitFor(async () => (await fakeAgy.readTurns()).filter((t) => t.kind === 'prompt').length >= 5)
    await waitFor(async () => (await env.bots.list()).bots.find((b) => b.id === bot.id)?.busy === false)
    const turnsAfter5 = (await fakeAgy.readTurns()).filter((t) => t.kind === 'prompt')
    expect(turnsAfter5[4].prompt).not.toContain('Stale loaded skills')
  }, 30_000)
})

describe('Per-bot Skill Library amendment fingerprints and stale-skill notices (Issue #234)', () => {
  it('keeps unamended library fingerprints byte-identical to pre-v37 hashes and distinguishes self vs team-leader/owner/shared changes', async () => {
    const env = await createBotsEnv()
    const leader = await env.bots.create({ name: 'Leader', about: '' })
    const member = await env.bots.create({ name: 'Member', about: '', parentBotId: leader.id })

    const lib = await env.bots.saveLibrarySkill({
      name: 'release-gate',
      description: 'Release gate rules',
      content: '# Release Gate\n\nFollow the checklist.',
    })
    await env.bots.setBotSkillInclusion(leader.id, { source: 'library', id: String(lib.skill.id) }, 'include')
    await env.bots.setBotSkillInclusion(member.id, { source: 'library', id: String(lib.skill.id) }, 'include')

    const db = env.openDb()
    const profileSkill = db.skillLibrary.getProfileSkill(lib.skill.id)!
    const attachments = db.skillLibrary.listProfileAttachments(lib.skill.id)

    // 1. Unamended library skill fingerprint is byte-identical to pre-v37 computeSkillFingerprint without amendment key.
    const preV37Hash = computeSkillFingerprint({
      source: 'library',
      name: profileSkill.name,
      description: profileSkill.description,
      content: profileSkill.content,
      attachments: [],
    })
    const unamendedHash = computeLibrarySkillFingerprint(profileSkill, attachments)
    const unamendedNullHash = computeLibrarySkillFingerprint(profileSkill, attachments, null)
    expect(unamendedHash).toBe(preV37Hash)
    expect(unamendedNullHash).toBe(preV37Hash)

    // Simulate pre-v37 loaded row -> zero spurious stale notices after upgrade!
    db.upsertLoadedSkill({
      botId: member.id,
      source: 'library',
      skillRef: String(lib.skill.id),
      skillNameAtLoad: lib.skill.name,
      loadedHash: preV37Hash,
    })
    expect(detectStaleLoadedSkillsForBot(db, member.id)).toEqual([])

    const exec = (botId: string, toolName: string, args: Record<string, unknown>) =>
      env.toolCatalog.executeTool(toolName, args, {
        botId,
        homeDir: env.svc.getBotContext(botId)!.homeDir,
        profileIdentity: {
          profileId: 'p1',
          profileName: 'Default',
          authorName: 'Test',
          email: 'test@example.com',
        },
        emit: () => undefined,
      })

    // 2. Self amend_skill updates own loaded row -> NO spurious self stale notice!
    const selfAmend = await exec(member.id, 'amend_skill', {
      name: 'release-gate',
      summary: 'Self fix',
      content: 'Run smoke test first.',
    })
    expect(selfAmend.isError).toBeFalsy()
    expect(detectStaleLoadedSkillsForBot(db, member.id)).toEqual([])

    // 3. Self remove_skill_amendment updates own loaded row -> NO spurious self stale notice!
    const selfRemove = await exec(member.id, 'remove_skill_amendment', { name: 'release-gate' })
    expect(selfRemove.isError).toBeFalsy()
    expect(detectStaleLoadedSkillsForBot(db, member.id)).toEqual([])

    // 4. Team-leader botId amend_skill leaves member's loaded row untouched -> member DOES get stale notice!
    const leaderAmend = await exec(leader.id, 'amend_skill', {
      botId: member.id,
      name: 'release-gate',
      summary: 'Leader override',
      content: 'Verify staging metrics before deploy.',
    })
    expect(leaderAmend.isError).toBeFalsy()
    const staleAfterLeader = detectStaleLoadedSkillsForBot(db, member.id)
    expect(staleAfterLeader).toHaveLength(1)
    expect(staleAfterLeader[0]).toMatchObject({
      kind: 'updated',
      source: 'library',
      handle: formatSkillHandle('library', lib.skill.id),
    })

    // Member re-loads skill via get_skill -> loaded hash now includes the amendment -> no longer stale!
    const reload = await exec(member.id, 'get_skill', { name: 'release-gate' })
    expect(reload.isError).toBeFalsy()
    expect(detectStaleLoadedSkillsForBot(db, member.id)).toEqual([])

    // 5. Owner UI removeBotSkillAmendment leaves member's loaded row untouched -> member DOES get stale notice!
    await env.bots.removeBotSkillAmendment(member.id, lib.skill.id)
    const staleAfterOwnerRemove = detectStaleLoadedSkillsForBot(db, member.id)
    expect(staleAfterOwnerRemove).toHaveLength(1)
    expect(staleAfterOwnerRemove[0].kind).toBe('updated')

    // 6. Member amends again, reloads, then shared skill is edited -> member DOES get stale notice, AND amendment survives!
    await exec(member.id, 'amend_skill', {
      name: 'release-gate',
      summary: 'Keep local note',
      content: 'Local check',
    })
    await exec(member.id, 'get_skill', { name: 'release-gate' })
    expect(detectStaleLoadedSkillsForBot(db, member.id)).toEqual([])

    await env.bots.saveLibrarySkill({
      id: lib.skill.id,
      name: 'release-gate',
      description: 'Release gate rules v2',
      content: '# Release Gate v2\n\nUpdated upstream instructions.',
    })
    const staleAfterUpstreamEdit = detectStaleLoadedSkillsForBot(db, member.id)
    expect(staleAfterUpstreamEdit).toHaveLength(1)
    expect(staleAfterUpstreamEdit[0].kind).toBe('updated')
    expect(db.skillLibrary.getAmendment(member.id, lib.skill.id)?.content).toBe('Local check')
  })
})
