import { existsSync, promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent'
import {
  applyAgentChatEvent,
  EMPTY_TRANSCRIPT,
  toolSummary,
  type AgentChatEvent,
  type AgentModelInfo,
  type AgentTranscript,
} from '../src/shared/agentChat'
import {
  BOT_MEMORY_MAX_PER_BOT,
  BOT_RESUME_COMPACTION_INSTRUCTIONS,
  botIdPrefix,
  botInitials,
  botMessagePreview,
  botNameError,
  DEFAULT_BOT_COMPACTION_KEEP_RECENT_TOKENS,
  DEFAULT_BOT_COMPACTION_RESERVE_TOKENS,
  DEFAULT_BOT_PROACTIVE_IDLE_COMPACT,
  DEFAULT_BOT_SHOW_THINKING_AND_TOOLS,
  DEFAULT_BOT_RESUME_COMPACT_IDLE_MS,
  DEFAULT_BOT_RESUME_COMPACT_MIN_TOKENS,
  defaultBotSettings,
  evaluateResumeCompaction,
  formatQuotedPrompt,
  isValidBotId,
  makeQuoteExcerpt,
  normalizeBotSettings,
  parseBotAgentsMd,
  parseBotSettingsJson,
  parseMessageQuote,
  renderBotAgentsMd,
  renderBotMemorySection,
  renderBotPersonaPrompt,
  resolveBotCompactionSettings,
  serializeBotSettingsJson,
  type BotCompactionResult,
  type BotCompactionSettings,
  type MessageQuote,
} from '../src/shared/bots'
import { DEFAULT_SETTINGS } from '../src/shared/settings'
import type { AiSettings, AppEvents } from '../src/shared/types'
import type {
  AgentChatSessionEvent,
  AgentChatSessionHandle,
  AgentSessionContextStats,
  AiBackend,
  CreateChatSessionOptions,
} from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { BOTS_MIGRATIONS, BOTS_SCHEMA_VERSION, buildFtsQueries, openBotsDb } from '../src/main/botsDb'
import { createBotSessionTools } from '../src/main/botTools'
import { migrateDatabase } from '../src/main/db/migrator'
import { configureSqliteConnection, hasColumn, openSqliteConnection } from '../src/main/db/sqlite'
import { createPiBackend, forwardAgentSessionEvent } from '../src/main/piBackend'

const require = createRequire(import.meta.url)

const tempDirs: string[] = []
const closeables: Array<() => Promise<void> | void> = []

async function makeTempDir(prefix = 'opengit-bots-unit-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const close of closeables.splice(0).reverse()) {
    await close()
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

const TEST_MODEL: AgentModelInfo = {
  provider: 'standin',
  providerName: 'Stand-in',
  id: 'stand-in',
  name: 'Stand-in Model',
  images: false,
  reasoning: true,
  reasoningLevels: ['off', 'low', 'medium', 'high'],
}

const ALT_MODEL: AgentModelInfo = {
  provider: 'standin',
  providerName: 'Stand-in',
  id: 'alt-model',
  name: 'Alt Model',
  images: false,
}

function createFakeBackend(options: {
  models?: AgentModelInfo[]
  getContextStats?: (sessionOptions: CreateChatSessionOptions) => AgentSessionContextStats
  onCompact?: (
    customInstructions: string | undefined,
    emit: (event: AgentChatSessionEvent) => void,
    sessionOptions: CreateChatSessionOptions,
  ) => Promise<BotCompactionResult> | BotCompactionResult
  onPrompt?: (
    prompt: string,
    emit: (event: AgentChatSessionEvent) => void,
    sessionOptions: CreateChatSessionOptions,
  ) => Promise<void> | void
} = {}) {
  const createdSessions: CreateChatSessionOptions[] = []
  const receivedPrompts: Array<{ sessionId?: string; message: string; personaPrompt: string }> = []
  const compactCalls: Array<{ sessionId?: string; customInstructions?: string }> = []
  const compactionUpdates: Array<{ sessionId?: string; settings: BotCompactionSettings }> = []
  const callLog: string[] = []
  const models = options.models ?? [TEST_MODEL, ALT_MODEL]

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
      if (preferred) {
        return models.find((m) => m.provider === preferred.provider && m.id === preferred.id) ?? models[0] ?? null
      }
      return models[0] ?? null
    },
    async complete() {
      throw new Error('not implemented')
    },
    async runReadOnlyTask() {
      throw new Error('not implemented')
    },
    async syncSettings() {},
    async createChatSession(sessionOptions) {
      createdSessions.push(sessionOptions)
      let currentModel =
        (sessionOptions.preferredModel
          ? models.find((m) => m.provider === sessionOptions.preferredModel!.provider && m.id === sessionOptions.preferredModel!.id)
          : undefined) ??
        models[0] ??
        null
      let currentEffort = sessionOptions.reasoningEffort ?? 'medium'
      let currentPersona = sessionOptions.personaPrompt ?? ''
      let streaming = false
      let alreadyCompacted = false
      let hasHistory = Boolean(sessionOptions.sessionFile && existsSync(sessionOptions.sessionFile))
      const listeners = new Set<(event: AgentChatSessionEvent) => void>()
      const emit = (event: AgentChatSessionEvent) => {
        for (const listener of listeners) listener(event)
      }
      const sessionFile =
        sessionOptions.sessionFile ??
        (sessionOptions.sessionDir
          ? path.join(sessionOptions.sessionDir, `2026-12-20T00-00-00-000Z_${sessionOptions.sessionId ?? 'session'}.jsonl`)
          : undefined)

      if (sessionFile && !existsSync(sessionFile)) {
        await fs.mkdir(path.dirname(sessionFile), { recursive: true })
      }

      const handle: AgentChatSessionHandle = {
        get model() {
          return currentModel
        },
        get reasoningEffort() {
          return currentEffort
        },
        get isStreaming() {
          return streaming
        },
        get sessionFile() {
          return sessionFile
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        async prepareAttachments() {
          return { text: '', images: [], shown: [] }
        },
        getContextStats() {
          if (options.getContextStats) return options.getContextStats(sessionOptions)
          return { estimatedTokens: hasHistory ? 1_000 : 0, alreadyCompacted, hasHistory }
        },
        async prompt(message) {
          streaming = true
          callLog.push(`prompt:${message}`)
          receivedPrompts.push({ sessionId: sessionOptions.sessionId, message, personaPrompt: currentPersona })
          if (sessionFile) {
            await fs.appendFile(sessionFile, `${JSON.stringify({ type: 'message', text: message })}\n`, 'utf8')
          }
          try {
            if (options.onPrompt) {
              await options.onPrompt(message, emit, sessionOptions)
            } else {
              emit({ type: 'text', delta: `Echo: ${message}` })
              emit({ type: 'message_end' })
              emit({ type: 'settled', aborted: false })
            }
          } finally {
            hasHistory = true
            alreadyCompacted = false
            streaming = false
          }
        },
        async steer() {},
        async abort() {
          streaming = false
          emit({ type: 'settled', aborted: true })
        },
        async compact(customInstructions) {
          callLog.push(`compact:${customInstructions ?? ''}`)
          compactCalls.push({ sessionId: sessionOptions.sessionId, customInstructions })
          if (options.onCompact) {
            const result = await options.onCompact(customInstructions, emit, sessionOptions)
            alreadyCompacted = true
            return result
          }
          emit({ type: 'notice', tone: 'info', text: 'Compacting the conversation…' })
          emit({ type: 'notice', tone: 'info', text: 'Compacted conversation (~2k → ~500 tokens).' })
          alreadyCompacted = true
          return { summary: `Summary (${customInstructions ?? 'default'})`, tokensBefore: 2000, estimatedTokensAfter: 500 }
        },
        setCompactionSettings(nextSettings) {
          compactionUpdates.push({ sessionId: sessionOptions.sessionId, settings: nextSettings })
        },
        async setModel(provider, id) {
          const found = models.find((m) => m.provider === provider && m.id === id)
          if (!found) throw new Error(`Unknown model ${provider}/${id}`)
          currentModel = found
          return found
        },
        async syncModel(preferred) {
          currentModel =
            (preferred ? models.find((m) => m.provider === preferred.provider && m.id === preferred.id) : undefined) ??
            models[0] ??
            null
        },
        setReasoningEffort(effort) {
          currentEffort = effort
          return currentEffort
        },
        setReadOnly() {},
        setPersonaPrompt(next) {
          currentPersona = next
        },
        dispose() {
          listeners.clear()
        },
      }
      return handle
    },
    shutdown() {},
  }

  return { backend, createdSessions, receivedPrompts, compactCalls, compactionUpdates, callLog }
}

/** Minimal OpenAI-compatible SSE server for testing real `createPiBackend` session persistence. */
async function startFakeOpenAiServer(
  reply: (body: { messages?: Array<{ role: string; content: unknown }>; reasoning_effort?: unknown }) => string | { status: number; error: string },
) {
  const requests: Array<{ messages?: Array<{ role: string; content: unknown }>; reasoning_effort?: unknown }> = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(chunk as Buffer))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        messages?: Array<{ role: string; content: unknown }>
        reasoning_effort?: unknown
      }
      requests.push(body)
      const outcome = reply(body)
      if (typeof outcome !== 'string') {
        res.writeHead(outcome.status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: outcome.error, type: 'invalid_request_error' } }))
        return
      }
      const answer = outcome
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      const chunk1 = {
        id: 'chatcmpl-1',
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: 'stand-in',
        choices: [{ index: 0, delta: { role: 'assistant', content: answer }, finish_reason: null }],
      }
      const chunk2 = {
        id: 'chatcmpl-1',
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: 'stand-in',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      }
      res.write(`data: ${JSON.stringify(chunk1)}\n\n`)
      res.write(`data: ${JSON.stringify(chunk2)}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address() as { port: number }
  const url = `http://127.0.0.1:${address.port}/v1`
  closeables.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  return { url, requests }
}

describe('agents.md generation and parsing round-trip', () => {
  it('round-trips frontmatter with optional model override and markdown profile under ## Profile', () => {
    const rendered = renderBotAgentsMd({
      id: 'reviewer-a1b2c3',
      name: 'Reviewer',
      createdAt: Date.UTC(2026, 11, 20, 12, 0, 0),
      model: { provider: 'anthropic', id: 'claude-sonnet-4-5' },
      profile: '# Role\n\nReview changes carefully.\n\n- Check edge cases\n- Keep feedback concise',
    })

    expect(rendered).toContain('id: reviewer-a1b2c3')
    expect(rendered).toContain('name: Reviewer')
    expect(rendered).toContain('created: 2026-12-20')
    expect(rendered).toContain('model: { provider: anthropic, id: claude-sonnet-4-5 }')
    expect(rendered).not.toContain('\nprofile:')
    expect(rendered).toContain('\n\n## Profile\n\n# Role\n\nReview changes carefully.')

    const parsed = parseBotAgentsMd(rendered)
    expect(parsed).toEqual({
      id: 'reviewer-a1b2c3',
      name: 'Reviewer',
      created: '2026-12-20',
      model: { provider: 'anthropic', id: 'claude-sonnet-4-5' },
      profile: '# Role\n\nReview changes carefully.\n\n- Check edge cases\n- Keep feedback concise',
    })
  })

  it('omits model when null, handles empty profile, and stops before sibling ## sections', () => {
    const rendered = renderBotAgentsMd({
      id: 'bot-ff00aa',
      name: 'QA: "true" #1',
      createdAt: Date.UTC(2026, 11, 20),
      model: null,
      profile: 'Be direct.',
    })
    expect(rendered).not.toContain('\nmodel:')
    expect(rendered).not.toContain('\nprofile:')
    expect(rendered).toContain('\n\n## Profile\n\nBe direct.\n')
    const parsed = parseBotAgentsMd(rendered)
    expect(parsed).toEqual({
      id: 'bot-ff00aa',
      name: 'QA: "true" #1',
      created: '2026-12-20',
      model: null,
      profile: 'Be direct.',
    })

    const emptyRendered = renderBotAgentsMd({
      id: 'empty-001122',
      name: 'Empty',
      createdAt: Date.UTC(2026, 11, 20),
      model: null,
      profile: '',
    })
    expect(emptyRendered).not.toContain('## Profile')
    expect(parseBotAgentsMd(emptyRendered).profile).toBe('')

    const withSibling = `${rendered}\n## Rules\n\n- Never commit secrets.\n`
    expect(parseBotAgentsMd(withSibling).profile).toBe('Be direct.')
  })

  it('renders persona prompt explicitly from bot name, home folder, and profile', () => {
    const prompt = renderBotPersonaPrompt({
      name: 'Docs Helper',
      profile: 'Write clear technical prose.',
      homeDir: '/tmp/profile/bots/docs-helper-123456',
    })
    expect(prompt).toContain('Docs Helper')
    expect(prompt).toContain('/tmp/profile/bots/docs-helper-123456')
    expect(prompt).toContain('Follow your bot profile:\nWrite clear technical prose.')
    expect(prompt).not.toContain('Follow these role instructions:')
    expect(prompt).toContain('create_bot(name, profile, model?)')
  })

  it('validates bot IDs, names, initials, and previews', () => {
    expect(isValidBotId('reviewer-a1b2c3')).toBe(true)
    expect(isValidBotId('../escape')).toBe(false)
    expect(isValidBotId('-leading')).toBe(false)
    expect(botIdPrefix('Code Reviewer!')).toBe('code-reviewer')
    expect(botIdPrefix('!!!')).toBe('bot')
    expect(botInitials('Code Reviewer')).toBe('CR')
    expect(botInitials('Reviewer')).toBe('RE')
    expect(botNameError('   ')).toBeTruthy()
    expect(botNameError('Reviewer')).toBeUndefined()
    expect(botMessagePreview('  hello\n  world  ')).toBe('hello world')
  })
})

describe('message quoting and transcript reducer reuse', () => {
  it('formats quoted excerpts as model context and validates quote payloads', () => {
    const excerpt = makeQuoteExcerpt('Line one\n\n\n\nLine two')
    expect(excerpt).toBe('Line one\n\nLine two')

    const quote: MessageQuote = { messageId: '42', author: 'bot', excerpt: 'Use WAL mode for SQLite.' }
    expect(parseMessageQuote(quote)).toEqual(quote)
    expect(parseMessageQuote({ messageId: '', author: 'bot', excerpt: 'x' })).toBeUndefined()

    const modelText = formatQuotedPrompt('Can you explain why?', quote)
    expect(modelText).toContain('you (the assistant)')
    expect(modelText).toContain('> Use WAL mode for SQLite.')
    expect(modelText).toContain('Can you explain why?')
  })

  it('reuses applyAgentChatEvent with messageId, timestamps, and quote metadata', () => {
    const quote: MessageQuote = { messageId: '1', author: 'bot', excerpt: 'Initial answer' }
    const events: AgentChatEvent[] = [
      { type: 'user', text: 'Follow up', messageId: '2', quote, at: 1000, timestamp: 1000 },
      { type: 'text', delta: 'Clarified.', at: 1100 },
      { type: 'message_end', messageId: '3', at: 1200, timestamp: 1200 },
      { type: 'settled', aborted: false, at: 1200 },
    ]
    const transcript = events.reduce<AgentTranscript>(applyAgentChatEvent, EMPTY_TRANSCRIPT)
    expect(transcript.busy).toBe(false)
    expect(transcript.items[0]).toEqual({
      kind: 'user',
      text: 'Follow up',
      id: '2',
      at: 1000,
      quote,
    })
    expect(transcript.items[1]).toMatchObject({
      kind: 'assistant',
      text: 'Clarified.',
      id: '3',
      at: 1200,
      streaming: false,
    })
  })
})

describe('SQLite bots database schema, WAL mode, quote persistence, and cascading delete', () => {
  it('initializes WAL mode, schema version, and persists bots and quoted messages', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'bots.sqlite')
    const db = openBotsDb(dbPath)
    closeables.push(() => db.close())

    expect(db.getJournalMode()).toBe('wal')
    expect(db.getSchemaVersion()).toBe(BOTS_SCHEMA_VERSION)

    db.insertBot({
      id: 'helper-112233',
      name: 'Helper',
      createdAt: 1000,
      updatedAt: 1000,
      profile: 'Help out.',
      model: { provider: 'standin', id: 'stand-in' },
      reasoningEffort: 'low',
      settings: defaultBotSettings(),
      piSessionFile: 'pi/session.jsonl',
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
    })

    const quote: MessageQuote = { messageId: '1', author: 'user', excerpt: 'First question' }
    const m1 = db.insertMessage('helper-112233', { kind: 'user', text: 'First question', at: 1100 }, 1100)
    const m2 = db.insertMessage(
      'helper-112233',
      { kind: 'assistant', text: 'First answer', thinking: 'hmm', streaming: false, at: 1200 },
      1200,
    )
    const m3 = db.insertMessage(
      'helper-112233',
      { kind: 'user', text: 'Replying to first', quote: { ...quote, messageId: String(m1) }, at: 1300 },
      1300,
    )

    expect(m2).toBeGreaterThan(m1)
    expect(m3).toBeGreaterThan(m2)

    const { transcript } = db.hydrateTranscript('helper-112233')
    expect(transcript.items).toHaveLength(3)
    expect(transcript.items[0]).toMatchObject({ kind: 'user', id: String(m1), text: 'First question', at: 1100 })
    expect(transcript.items[1]).toMatchObject({ kind: 'assistant', id: String(m2), text: 'First answer', thinking: 'hmm', streaming: false })
    expect(transcript.items[2]).toMatchObject({
      kind: 'user',
      id: String(m3),
      text: 'Replying to first',
      quote: { messageId: String(m1), author: 'user', excerpt: 'First question' },
    })

    // Deleting the bot cascades and deletes all its messages.
    expect(db.deleteBot('helper-112233')).toBe(true)
    expect(db.getBot('helper-112233')).toBeNull()
    expect(db.listMessages('helper-112233')).toEqual([])
  })
})

describe('BotsApi lifecycle and edge cases', () => {
  it('creates home folder + agents.md, creates pi session lazily on first prompt, supports quotes, updates, and deletes', async () => {
    const dataDir = await makeTempDir()
    const fake = createFakeBackend()
    const events: Array<{ event: string; payload: unknown }> = []
    const settledWaiters: Array<() => void> = []
    const waitSettled = () => new Promise<void>((resolve) => settledWaiters.push(resolve))

    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      emitEvent: (event, payload) => {
        events.push({ event, payload })
        if (event === 'bots:event' && (payload as AppEvents['bots:event']).event.type === 'settled') {
          for (const done of settledWaiters.splice(0)) done()
        }
      },
    })
    closeables.push(() => manager.shutdown())

    // Create writes home folder + agents.md, without creating a pi session yet.
    const bot = await manager.api.create({
      name: 'Reviewer',
      profile: 'Inspect code carefully.',
      model: { provider: 'standin', id: 'stand-in' },
    })
    expect(bot.id).toMatch(/^reviewer-[0-9a-f]{6}$/)
    expect(bot.piSessionFile).toBeNull()
    expect(fake.createdSessions).toHaveLength(0)

    const agentsMdPath = path.join(dataDir, 'bots', bot.id, 'agents.md')
    expect(existsSync(agentsMdPath)).toBe(true)
    const agentsMdRaw = await fs.readFile(agentsMdPath, 'utf8')
    expect(agentsMdRaw).toContain('\n\n## Profile\n\nInspect code carefully.')
    expect(agentsMdRaw).not.toContain('\nprofile:')
    const parsedInitial = parseBotAgentsMd(agentsMdRaw)
    expect(parsedInitial.id).toBe(bot.id)
    expect(parsedInitial.name).toBe('Reviewer')
    expect(parsedInitial.profile).toBe('Inspect code carefully.')
    expect(parsedInitial.model).toEqual({ provider: 'standin', id: 'stand-in' })

    const piDir = path.join(dataDir, 'bots', bot.id, 'pi')
    expect(await fs.readdir(piDir)).toEqual([])

    // Opening before first message still does not create a pi session.
    const openedEmpty = await manager.api.open(bot.id)
    expect(openedEmpty.transcript.items).toEqual([])
    expect(fake.createdSessions).toHaveLength(0)

    // First message lazily creates session linked by bot ID, with cwd = bot home and no git tool.
    const firstSettled = waitSettled()
    await manager.api.prompt(bot.id, 'Hello Reviewer!')
    await firstSettled
    expect(fake.createdSessions).toHaveLength(1)
    expect(fake.createdSessions[0]).toMatchObject({
      cwd: path.join(dataDir, 'bots', bot.id),
      sessionDir: piDir,
      sessionId: bot.id,
      includeGitTool: false,
      noContextFiles: true,
    })
    expect(fake.createdSessions[0].personaPrompt).toContain('Inspect code carefully.')

    const piFiles = await fs.readdir(piDir)
    expect(piFiles).toHaveLength(1)
    expect(piFiles[0]).toContain(bot.id)

    const afterFirst = await manager.api.open(bot.id)
    expect(afterFirst.bot.piSessionFile).toBe(`pi/${piFiles[0]}`)
    expect(afterFirst.transcript.items).toHaveLength(2)
    const assistantMsg = afterFirst.transcript.items[1]
    expect(assistantMsg.kind).toBe('assistant')
    if (assistantMsg.kind !== 'assistant') throw new Error('expected assistant')
    expect(assistantMsg.id).toBeTruthy()

    // Quote-reply persists quote in SQLite and sends quoted excerpt to the model.
    const quote: MessageQuote = {
      messageId: assistantMsg.id!,
      author: 'bot',
      excerpt: makeQuoteExcerpt(assistantMsg.text),
    }
    const quoteSettled = waitSettled()
    await manager.api.prompt(bot.id, 'Tell me more about that', { quote })
    await quoteSettled
    expect(fake.receivedPrompts.at(-1)?.message).toContain('> Echo: Hello Reviewer!')
    expect(fake.receivedPrompts.at(-1)?.message).toContain('Tell me more about that')

    const afterQuote = await manager.api.open(bot.id)
    expect(afterQuote.transcript.items[2]).toMatchObject({
      kind: 'user',
      text: 'Tell me more about that',
      quote,
    })

    // Update rewrites agents.md and updates SQLite + live session persona prompt.
    const updated = await manager.api.update(bot.id, {
      name: 'Senior Reviewer',
      profile: 'Focus on security and performance.',
      model: null,
    })
    expect(updated.name).toBe('Senior Reviewer')
    expect(updated.model).toBeNull()
    const parsedUpdated = parseBotAgentsMd(await fs.readFile(agentsMdPath, 'utf8'))
    expect(parsedUpdated.name).toBe('Senior Reviewer')
    expect(parsedUpdated.profile).toBe('Focus on security and performance.')
    expect(parsedUpdated.model).toBeNull()

    // Delete aborts/disposes live session, removes folder recursively, and removes SQLite row.
    await manager.api.delete(bot.id)
    expect(existsSync(path.join(dataDir, 'bots', bot.id))).toBe(false)
    expect((await manager.api.list()).bots).toEqual([])
    expect(events.some((e) => e.event === 'bots:list')).toBe(true)
    expect(events.some((e) => e.event === 'bots:event')).toBe(true)
  })

  it('aborts update and create without modifying SQLite when writing agents.md fails', async () => {
    const dataDir = await makeTempDir()
    const fake = createFakeBackend()
    let failWrites = false

    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      writeAgentsMd: async (target, content) => {
        if (failWrites) throw new Error('disk full')
        await fs.mkdir(path.dirname(target), { recursive: true })
        await fs.writeFile(target, content, 'utf8')
      },
    })
    closeables.push(() => manager.shutdown())

    failWrites = true
    await expect(manager.api.create({ name: 'Broken', profile: 'nope' })).rejects.toThrow('disk full')
    expect((await manager.api.list()).bots).toEqual([])

    failWrites = false
    const created = await manager.api.create({ name: 'Stable', profile: 'original' })

    failWrites = true
    await expect(
      manager.api.update(created.id, { name: 'Should Not Persist', profile: 'mutated' }),
    ).rejects.toThrow('disk full')

    const reloaded = await manager.api.open(created.id)
    expect(reloaded.bot.name).toBe('Stable')
    expect(reloaded.bot.profile).toBe('original')
  })

  it('always runs bots with readOnly: false, executes sandbox tools without prompting, and still gates approval-required tools', async () => {
    const dataDir = await makeTempDir()
    const decisions = new Map<string, unknown>()
    let actionCallSeq = 0
    let currentTool = 'bash'

    const fake = createFakeBackend({
      onPrompt: async (_prompt, emit, sessionOptions) => {
        const toolName = currentTool
        emit({ type: 'tool_start', id: `tc-${++actionCallSeq}`, name: toolName, summary: toolName })
        const decision = await sessionOptions.beforeToolCall({
          toolCallId: `tc-${actionCallSeq}`,
          toolName,
          input: toolName === 'bash' ? { command: 'echo hi' } : {},
        })
        decisions.set(toolName, decision)
        emit({ type: 'tool_end', id: `tc-${actionCallSeq}`, isError: Boolean(decision), output: decision ? 'denied' : 'ok' })
        emit({ type: 'text', delta: decision ? 'Blocked.' : 'Done.' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })

    const receivedEvents: Array<AppEvents['bots:event']> = []
    const settledWaiters: Array<() => void> = []
    const waitSettled = () => new Promise<void>((resolve) => settledWaiters.push(resolve))
    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      registerTools: (registry) => {
        registry.register({
          name: 'custom_action',
          label: 'Custom action',
          description: 'Approval-gated test action.',
          parameters: { type: 'object' },
          category: 'opengit-action',
          async handler() {
            return { text: 'ok' }
          },
        })
      },
      emitEvent: (event, payload) => {
        if (event === 'bots:event') {
          const botEvent = payload as AppEvents['bots:event']
          receivedEvents.push(botEvent)
          if (botEvent.event.type === 'settled') {
            for (const done of settledWaiters.splice(0)) done()
          }
        }
      },
    })
    closeables.push(() => manager.shutdown())

    const bot = await manager.api.create({ name: 'Runner', profile: 'Run tools.' })

    // 1. Sandbox mutating tool (`bash`) runs without prompting and session has `readOnly: false`.
    currentTool = 'bash'
    const settled1 = waitSettled()
    await manager.api.prompt(bot.id, 'run echo')
    await settled1
    expect(fake.createdSessions[0]?.readOnly).toBe(false)
    expect(decisions.get('bash')).toBeUndefined()
    expect(receivedEvents.some((e) => e.event.type === 'approval')).toBe(false)

    // 2. Approval-required `opengit-action` tool still prompts: allow once succeeds, deny blocks.
    currentTool = 'custom_action'
    const settled2 = waitSettled()
    await manager.api.prompt(bot.id, 'run action allow')
    const approval1 = await new Promise<Extract<AgentChatEvent, { type: 'approval' }>>((resolve) => {
      const check = () => {
        const found = [...receivedEvents].reverse().find((e) => e.event.type === 'approval')
        if (found && found.event.type === 'approval') resolve(found.event)
        else setTimeout(check, 5)
      }
      check()
    })
    await manager.api.answer(approval1.requestId, 'once')
    await settled2
    expect(decisions.get('custom_action')).toBeUndefined()

    const countBeforeDeny = receivedEvents.filter((e) => e.event.type === 'approval').length
    const settled3 = waitSettled()
    await manager.api.prompt(bot.id, 'run action deny')
    const approval2 = await new Promise<Extract<AgentChatEvent, { type: 'approval' }>>((resolve) => {
      const check = () => {
        const allApprovals = receivedEvents.filter((e) => e.event.type === 'approval')
        const latest = allApprovals[allApprovals.length - 1]
        if (allApprovals.length > countBeforeDeny && latest && latest.event.type === 'approval') resolve(latest.event)
        else setTimeout(check, 5)
      }
      check()
    })
    await manager.api.answer(approval2.requestId, 'deny')
    await settled3
    expect(decisions.get('custom_action')).toMatchObject({ block: true })
  })

  it('survives restarts with real piBackend, resumes the same .jsonl file, and recovers when the pi file is missing', async () => {
    const dataDir = await makeTempDir()
    const server = await startFakeOpenAiServer((body) => {
      const count = body.messages?.length ?? 0
      return `Reply #${count}`
    })

    const aiSettings: AiSettings = {
      ...DEFAULT_SETTINGS.ai,
      providers: [
        {
          id: 'standin',
          name: 'Stand-in',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: server.url,
          apiKey: 'test-key',
          models: [{ id: 'stand-in', name: 'stand-in', images: false }],
        },
      ],
      defaultModel: { provider: 'standin', id: 'stand-in' },
      chatModel: null,
    }

    const startInstance = () => {
      const backend = createPiBackend({
        agentDir: () => path.join(dataDir, 'agent-runtime'),
        initialSettings: aiSettings,
      })
      const settledWaiters: Array<() => void> = []
      const manager = createBotsApi({
        backend,
        dataDir: () => dataDir,
        initialSettings: aiSettings,
        emitEvent: (event, payload) => {
          if (event === 'bots:event' && (payload as AppEvents['bots:event']).event.type === 'settled') {
            for (const done of settledWaiters.splice(0)) done()
          }
        },
      })
      const waitSettled = () => new Promise<void>((resolve) => settledWaiters.push(resolve))
      return { backend, manager, waitSettled }
    }

    // Session 1: create bot and send first message.
    const run1 = startInstance()
    const bot = await run1.manager.api.create({
      name: 'Persistent Bot',
      profile: 'Remember our conversation.',
    })
    const settled1 = run1.waitSettled()
    await run1.manager.api.prompt(bot.id, 'First message before restart')
    await settled1

    const piDir = path.join(dataDir, 'bots', bot.id, 'pi')
    const piFiles1 = (await fs.readdir(piDir)).filter((f) => f.endsWith('.jsonl'))
    expect(piFiles1).toHaveLength(1)
    expect(piFiles1[0]).toContain(bot.id)
    const firstSize = (await fs.stat(path.join(piDir, piFiles1[0]))).size
    expect(firstSize).toBeGreaterThan(0)
    run1.manager.shutdown()

    // Session 2 (restart): same .jsonl file is resumed and grown.
    const run2 = startInstance()
    const opened2 = await run2.manager.api.open(bot.id)
    expect(opened2.transcript.items.map((item) => item.kind)).toEqual(['user', 'assistant'])
    const settled2 = run2.waitSettled()
    await run2.manager.api.prompt(bot.id, 'Second message after restart')
    await settled2

    const piFiles2 = (await fs.readdir(piDir)).filter((f) => f.endsWith('.jsonl'))
    expect(piFiles2).toEqual(piFiles1)
    const secondSize = (await fs.stat(path.join(piDir, piFiles2[0]))).size
    expect(secondSize).toBeGreaterThan(firstSize)
    // Prior turn was replayed to the model from the resumed pi session.
    expect(JSON.stringify(server.requests.at(-1))).toContain('First message before restart')
    run2.manager.shutdown()

    // Session 3 (missing pi file): DB transcript survives and next message starts a fresh session under same bot ID.
    await fs.rm(path.join(piDir, piFiles1[0]), { force: true })
    const run3 = startInstance()
    closeables.push(() => run3.manager.shutdown())
    const opened3 = await run3.manager.api.open(bot.id)
    expect(opened3.transcript.items).toHaveLength(4)
    expect(opened3.transcript.items[0]).toMatchObject({ kind: 'user', text: 'First message before restart' })

    const settled3 = run3.waitSettled()
    await run3.manager.api.prompt(bot.id, 'Fresh session message')
    await settled3

    const piFiles3 = (await fs.readdir(piDir)).filter((f) => f.endsWith('.jsonl'))
    expect(piFiles3).toHaveLength(1)
    expect(piFiles3[0]).toContain(bot.id)
  })
})

describe('compaction settings, near-full reserveTokens, and compaction_end event forwarding', () => {
  it('uses standard near-full reserveTokens with small-window clamping and bounds keepRecentTokens', () => {
    const defaults = defaultBotSettings()
    expect(defaults).toEqual({
      compaction: {
        enabled: true,
        reserveTokens: null,
        keepRecentTokens: 20_000,
      },
      resumeCompactIdleMs: 3_600_000,
      resumeCompactMinTokens: 100_000,
      proactiveIdleCompact: false,
      showThinkingAndTools: false,
    })
    expect(DEFAULT_BOT_COMPACTION_RESERVE_TOKENS).toBe(16_384)
    expect(DEFAULT_BOT_COMPACTION_KEEP_RECENT_TOKENS).toBe(20_000)

    // Large models use the standard 16,384 reserve (trigger = window - 16,384) and 20k verbatim tail.
    const r128k = resolveBotCompactionSettings(defaults.compaction, 128_000)
    expect(r128k).toEqual({ enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 })
    expect(128_000 - r128k.reserveTokens).toBe(111_616)

    const r200k = resolveBotCompactionSettings(defaults.compaction, 200_000)
    expect(r200k).toEqual({ enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 })

    const r1m = resolveBotCompactionSettings(defaults.compaction, 1_000_000)
    expect(r1m).toEqual({ enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 })

    // Smaller context windows clamp reserveTokens via min(16_384, floor(window * 0.25)) and keepRecentTokens below 60% of trigger.
    const r32ki = resolveBotCompactionSettings(defaults.compaction, 32_768)
    expect(r32ki.reserveTokens).toBe(8_192)
    expect(32_768 - r32ki.reserveTokens).toBe(24_576)
    expect(r32ki.keepRecentTokens).toBe(14_745)

    const r32k = resolveBotCompactionSettings(defaults.compaction, 32_000)
    expect(r32k.reserveTokens).toBe(8_000)
    expect(32_000 - r32k.reserveTokens).toBe(24_000)
    expect(r32k.keepRecentTokens).toBe(14_400)

    const r16k = resolveBotCompactionSettings(defaults.compaction, 16_384)
    expect(r16k.reserveTokens).toBe(4_096)
    expect(16_384 - r16k.reserveTokens).toBeGreaterThan(r16k.keepRecentTokens)
    expect(r16k.keepRecentTokens).toBe(Math.floor((16_384 - 4_096) * 0.6))

    const r8k = resolveBotCompactionSettings(defaults.compaction, 8_192)
    expect(r8k.reserveTokens).toBe(2_048)
    expect(8_192 - r8k.reserveTokens).toBeGreaterThan(r8k.keepRecentTokens)

    const r4k = resolveBotCompactionSettings(defaults.compaction, 4_000)
    expect(r4k.reserveTokens).toBe(1_000)
    expect(4_000 - r4k.reserveTokens).toBe(3_000)
    expect(r4k.keepRecentTokens).toBe(1_800)

    // Explicit reserveTokens overrides are respected and clamped below contextWindow.
    const explicit = resolveBotCompactionSettings({ enabled: true, reserveTokens: 120_000, keepRecentTokens: 2_000 }, 128_000)
    expect(explicit).toEqual({ enabled: true, reserveTokens: 120_000, keepRecentTokens: 2_000 })

    const explicitClamped = resolveBotCompactionSettings({ enabled: true, reserveTokens: 500_000, keepRecentTokens: 2_000 }, 128_000)
    expect(explicitClamped).toEqual({ enabled: true, reserveTokens: 127_999, keepRecentTokens: 0 })

    const explicitZero = resolveBotCompactionSettings({ enabled: true, reserveTokens: 0, keepRecentTokens: 20_000 }, 128_000)
    expect(explicitZero).toEqual({ enabled: true, reserveTokens: 0, keepRecentTokens: 20_000 })

    // Settings JSON serialization, explicit reserve clearing back to null, and malformed fallback.
    const serialized = serializeBotSettingsJson(normalizeBotSettings({ compaction: { enabled: false, keepRecentTokens: 4_000, reserveTokens: 10_000 } }))
    expect(parseBotSettingsJson(serialized)).toEqual({
      compaction: { enabled: false, reserveTokens: 10_000, keepRecentTokens: 4_000 },
      resumeCompactIdleMs: DEFAULT_BOT_RESUME_COMPACT_IDLE_MS,
      resumeCompactMinTokens: DEFAULT_BOT_RESUME_COMPACT_MIN_TOKENS,
      proactiveIdleCompact: DEFAULT_BOT_PROACTIVE_IDLE_COMPACT,
      showThinkingAndTools: DEFAULT_BOT_SHOW_THINKING_AND_TOOLS,
    })
    expect(normalizeBotSettings({ compaction: { reserveTokens: null } }, parseBotSettingsJson(serialized)).compaction.reserveTokens).toBeNull()
    expect(parseBotSettingsJson('not json')).toEqual(defaultBotSettings())
  })

  it('forwards compaction_start and all compaction_end variants in piBackend', () => {
    const emitted: AgentChatEvent[] = []
    const emit = (event: AgentChatEvent) => emitted.push(event)

    forwardAgentSessionEvent({ type: 'compaction_start', reason: 'manual' } as AgentSessionEvent, emit)
    forwardAgentSessionEvent(
      {
        type: 'compaction_end',
        reason: 'manual',
        result: { summary: 's', firstKeptEntryId: 'e1', tokensBefore: 12_400, estimatedTokensAfter: 3_100 },
        aborted: false,
        willRetry: false,
      } as AgentSessionEvent,
      emit,
    )
    forwardAgentSessionEvent(
      {
        type: 'compaction_end',
        reason: 'threshold',
        result: { summary: 's', firstKeptEntryId: 'e2', tokensBefore: 800 },
        aborted: false,
        willRetry: false,
      } as AgentSessionEvent,
      emit,
    )
    forwardAgentSessionEvent(
      {
        type: 'compaction_end',
        reason: 'manual',
        result: undefined,
        aborted: true,
        willRetry: false,
      } as AgentSessionEvent,
      emit,
    )
    forwardAgentSessionEvent(
      {
        type: 'compaction_end',
        reason: 'manual',
        result: undefined,
        aborted: false,
        willRetry: false,
        errorMessage: 'Compaction failed: Already compacted',
      } as AgentSessionEvent,
      emit,
    )

    expect(emitted).toEqual([
      { type: 'notice', tone: 'info', text: 'Compacting the conversation…' },
      { type: 'notice', tone: 'info', text: 'Compacted conversation (~12.4k → ~3.1k tokens).' },
      { type: 'notice', tone: 'info', text: 'Compacted conversation (from ~800 tokens).' },
      { type: 'notice', tone: 'info', text: 'Compaction cancelled.' },
      { type: 'notice', tone: 'error', text: 'Compaction failed: Already compacted' },
    ])
  })

  it('persists per-bot compaction settings, forwards manual compact focus instructions, and guards empty sessions', async () => {
    const dataDir = await makeTempDir()
    const fake = createFakeBackend()
    const settledWaiters: Array<() => void> = []
    const waitSettled = () => new Promise<void>((resolve) => settledWaiters.push(resolve))
    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      emitEvent: (event, payload) => {
        if (event === 'bots:event' && (payload as AppEvents['bots:event']).event.type === 'settled') {
          for (const done of settledWaiters.splice(0)) done()
        }
      },
    })
    closeables.push(() => manager.shutdown())

    const bot = await manager.api.create({
      name: 'Compactor',
      profile: 'Stay sharp.',
      settings: { compaction: { enabled: true, keepRecentTokens: 6_000 } },
    })
    expect(bot.settings.compaction).toEqual({ enabled: true, reserveTokens: null, keepRecentTokens: 6_000 })

    // Compacting before any message fails cleanly.
    await expect(manager.api.compact(bot.id)).rejects.toThrow(/Nothing to compact/)

    const settled = waitSettled()
    await manager.api.prompt(bot.id, 'Hello compactor')
    await settled

    expect(fake.createdSessions[0].compaction).toEqual({ enabled: true, reserveTokens: null, keepRecentTokens: 6_000 })
    expect(fake.createdSessions[0].customTools?.map((t) => t.name)).toEqual([
      'bot_search_history',
      'bot_read_message',
      'remember',
      'recall_memories',
      'message_bot',
      'create_bot',
      'bot_status',
      'list_bots',
      'stop_bot',
    ])

    // Manual compact forwards optional focus instructions and preserves prior transcript rows.
    const compactResult = await manager.api.compact(bot.id, 'Preserve database schema choices')
    expect(compactResult.tokensBefore).toBe(2000)
    expect(fake.compactCalls).toEqual([{ sessionId: bot.id, customInstructions: 'Preserve database schema choices' }])

    // Updating compaction settings persists to SQLite and updates the live session.
    const updated = await manager.api.update(bot.id, {
      settings: { compaction: { enabled: false, keepRecentTokens: 4_000 } },
    })
    expect(updated.settings.compaction).toEqual({ enabled: false, reserveTokens: null, keepRecentTokens: 4_000 })
    expect(fake.compactionUpdates).toEqual([
      { sessionId: bot.id, settings: { enabled: false, reserveTokens: null, keepRecentTokens: 4_000 } },
    ])
  })

  it('runs real manual compaction with piBackend, emits compaction_start & compaction_end, rewrites only pi session, and keeps SQLite transcript intact', async () => {
    const dataDir = await makeTempDir()
    const server = await startFakeOpenAiServer((body) => {
      const allText = JSON.stringify(body.messages ?? [])
      if (allText.includes('<conversation>')) {
        return '## Goal\nCompact rolling summary without repeating secret codes.\n\n## Critical Context\n- Focus preserved.'
      }
      if (allText.includes('ORION-9942')) return 'Recorded the first topic.'
      return 'Talked about a second topic.'
    })

    const aiSettings: AiSettings = {
      ...DEFAULT_SETTINGS.ai,
      providers: [
        {
          id: 'standin',
          name: 'Stand-in',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: server.url,
          apiKey: 'test-key',
          models: [{ id: 'stand-in', name: 'stand-in', images: false }],
        },
      ],
      defaultModel: { provider: 'standin', id: 'stand-in' },
      chatModel: null,
    }

    const backend = createPiBackend({
      agentDir: () => path.join(dataDir, 'agent-runtime'),
      initialSettings: aiSettings,
    })
    const events: AgentChatEvent[] = []
    const settledWaiters: Array<() => void> = []
    const waitSettled = () => new Promise<void>((resolve) => settledWaiters.push(resolve))
    const manager = createBotsApi({
      backend,
      dataDir: () => dataDir,
      initialSettings: aiSettings,
      emitEvent: (event, payload) => {
        if (event === 'bots:event') {
          const ev = (payload as AppEvents['bots:event']).event
          events.push(ev)
          if (ev.type === 'settled') {
            for (const done of settledWaiters.splice(0)) done()
          }
        }
      },
    })
    closeables.push(() => manager.shutdown())

    const bot = await manager.api.create({ name: 'LongLived', profile: 'Be helpful.' })
    const s1 = waitSettled()
    await manager.api.prompt(bot.id, 'The launch code is ORION-9942.')
    await s1

    const s2 = waitSettled()
    await manager.api.prompt(bot.id, 'Now let us talk about weekend gardening.')
    await s2

    const result = await manager.api.compact(bot.id, 'Preserve deployment context')
    expect(result.summary).toContain('Compact rolling summary')

    // Compaction request received our custom focus instructions.
    const summaryRequestText = JSON.stringify(server.requests.at(-1))
    expect(summaryRequestText).toContain('Preserve deployment context')

    // Both compaction_start and compaction_end notices were forwarded.
    const noticeTexts = events
      .filter((ev): ev is Extract<AgentChatEvent, { type: 'notice' }> => ev.type === 'notice')
      .map((ev) => ev.text)
    expect(noticeTexts).toContain('Compacting the conversation…')
    expect(noticeTexts.some((t) => t.startsWith('Compacted conversation'))).toBe(true)

    // Pi session .jsonl gained a compaction entry, while SQLite still holds the untouched pre-compaction messages.
    const piDir = path.join(dataDir, 'bots', bot.id, 'pi')
    const [piFile] = (await fs.readdir(piDir)).filter((f) => f.endsWith('.jsonl'))
    const piJsonl = await fs.readFile(path.join(piDir, piFile), 'utf8')
    expect(piJsonl).toContain('"type":"compaction"')

    const detail = await manager.api.open(bot.id)
    expect(detail.transcript.items.some((item) => item.kind === 'user' && item.text.includes('ORION-9942'))).toBe(true)
    expect(detail.transcript.items.some((item) => item.kind === 'notice' && item.text.startsWith('Compacted conversation'))).toBe(true)
  })

  it('triggers threshold auto-compaction with per-bot reserveTokens and emits compaction_start & compaction_end', async () => {
    const dataDir = await makeTempDir()
    const server = await startFakeOpenAiServer((body) => {
      const allText = JSON.stringify(body.messages ?? [])
      if (allText.includes('<conversation>')) {
        return '## Goal\nAuto-compacted summary.\n\n## Critical Context\n- Auto threshold hit.'
      }
      return 'Acknowledged. '.repeat(25)
    })

    const aiSettings: AiSettings = {
      ...DEFAULT_SETTINGS.ai,
      providers: [
        {
          id: 'standin',
          name: 'Stand-in',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: server.url,
          apiKey: 'test-key',
          // Small contextWindow with tight reserveTokens so threshold compaction triggers after a few turns.
          models: [{ id: 'stand-in', name: 'stand-in', images: false, contextWindow: 4_000 }],
        },
      ],
      defaultModel: { provider: 'standin', id: 'stand-in' },
      chatModel: null,
    }

    const backend = createPiBackend({
      agentDir: () => path.join(dataDir, 'agent-runtime'),
      initialSettings: aiSettings,
    })
    const events: AgentChatEvent[] = []
    const settledWaiters: Array<() => void> = []
    const waitSettled = () => new Promise<void>((resolve) => settledWaiters.push(resolve))
    const manager = createBotsApi({
      backend,
      dataDir: () => dataDir,
      initialSettings: aiSettings,
      emitEvent: (event, payload) => {
        if (event === 'bots:event') {
          const ev = (payload as AppEvents['bots:event']).event
          events.push(ev)
          if (ev.type === 'settled') {
            for (const done of settledWaiters.splice(0)) done()
          }
        }
      },
    })
    closeables.push(() => manager.shutdown())

    // Trigger threshold = 4000 - 3800 = 200 tokens, keepRecentTokens = 80.
    const bot = await manager.api.create({
      name: 'AutoCompactor',
      profile: 'Stay compact.',
      settings: { compaction: { enabled: true, reserveTokens: 3_800, keepRecentTokens: 80 } },
    })

    const s1 = waitSettled()
    await manager.api.prompt(bot.id, `Turn one details: ${'alpha '.repeat(80)}`)
    await s1

    const s2 = waitSettled()
    await manager.api.prompt(bot.id, `Turn two details: ${'beta '.repeat(80)}`)
    await s2

    const noticeTexts = events
      .filter((ev): ev is Extract<AgentChatEvent, { type: 'notice' }> => ev.type === 'notice')
      .map((ev) => ev.text)
    expect(noticeTexts).toContain('Compacting the conversation…')
    expect(noticeTexts.some((t) => t.startsWith('Compacted conversation'))).toBe(true)

    const piDir = path.join(dataDir, 'bots', bot.id, 'pi')
    const [piFile] = (await fs.readdir(piDir)).filter((f) => f.endsWith('.jsonl'))
    const piJsonl = await fs.readFile(path.join(piDir, piFile), 'utf8')
    expect(piJsonl).toContain('"type":"compaction"')
  })

  it('does not auto-compact a ~27k-token 128k conversation mid-turn, clamps small windows, supports manual compact when disabled, and re-resolves on live model change', async () => {
    const dataDir = await makeTempDir()
    const server = await startFakeOpenAiServer((body) => {
      const allText = JSON.stringify(body.messages ?? [])
      if (allText.includes('<conversation>')) {
        return '## Goal\nManual summary.\n\n## Critical Context\n- Preserved.'
      }
      if (allText.includes('SMALL_WINDOW_STEP')) {
        return 'Small reply.'
      }
      return 'Acknowledged details. '.repeat(2_000)
    })

    const aiSettings: AiSettings = {
      ...DEFAULT_SETTINGS.ai,
      providers: [
        {
          id: 'standin',
          name: 'Stand-in',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: server.url,
          apiKey: 'test-key',
          models: [
            { id: 'large-128k', name: 'Large 128k', images: false, contextWindow: 128_000 },
            { id: 'small-4k', name: 'Small 4k', images: false, contextWindow: 4_000 },
            { id: 'medium-32k', name: 'Medium 32k', images: false, contextWindow: 32_768 },
          ],
        },
      ],
      defaultModel: { provider: 'standin', id: 'large-128k' },
      chatModel: null,
    }

    const backend = createPiBackend({
      agentDir: () => path.join(dataDir, 'agent-runtime'),
      initialSettings: aiSettings,
    })
    const events: AgentChatEvent[] = []
    const settledWaiters: Array<() => void> = []
    const waitSettled = () => new Promise<void>((resolve) => settledWaiters.push(resolve))
    const manager = createBotsApi({
      backend,
      dataDir: () => dataDir,
      initialSettings: aiSettings,
      emitEvent: (event, payload) => {
        if (event === 'bots:event') {
          const ev = (payload as AppEvents['bots:event']).event
          events.push(ev)
          if (ev.type === 'settled') {
            for (const done of settledWaiters.splice(0)) done()
          }
        }
      },
    })
    closeables.push(() => manager.shutdown())

    // 1. Regression: ~27k-token conversation on 128k model with default settings must NOT auto-compact.
    const largeBot = await manager.api.create({
      name: 'NoMidTurnCompact',
      profile: 'Stay sharp.',
    })
    const l1 = waitSettled()
    await manager.api.prompt(largeBot.id, `Context part 1: ${'alpha '.repeat(4_000)}`)
    await l1
    const l2 = waitSettled()
    await manager.api.prompt(largeBot.id, `Context part 2: ${'beta '.repeat(4_000)}`)
    await l2
    const l3 = waitSettled()
    await manager.api.prompt(largeBot.id, `Context part 3: ${'gamma '.repeat(3_500)}`)
    await l3

    expect(server.requests.some((r) => JSON.stringify(r).includes('<conversation>'))).toBe(false)
    expect(events.some((e) => e.type === 'notice' && e.text.includes('Compact'))).toBe(false)
    const largePiDir = path.join(dataDir, 'bots', largeBot.id, 'pi')
    const [largePiFile] = (await fs.readdir(largePiDir)).filter((f) => f.endsWith('.jsonl'))
    expect(await fs.readFile(path.join(largePiDir, largePiFile), 'utf8')).not.toContain('"type":"compaction"')

    // 2. Small-window clamp: 4k model with unset reserveTokens gets reserve=1000 (trigger=3000) and does not compact on small steps.
    const smallBot = await manager.api.create({
      name: 'SmallWindowBot',
      profile: 'Be concise.',
      model: { provider: 'standin', id: 'small-4k' },
    })
    const sm1 = waitSettled()
    await manager.api.prompt(smallBot.id, 'SMALL_WINDOW_STEP one')
    await sm1
    const sm2 = waitSettled()
    await manager.api.prompt(smallBot.id, 'SMALL_WINDOW_STEP two')
    await sm2
    expect(server.requests.some((r) => JSON.stringify(r).includes('<conversation>'))).toBe(false)

    // 3. Switching a live bot between 128k and 32k models re-resolves compaction settings cleanly without compacting small history.
    await manager.api.setModel(smallBot.id, { provider: 'standin', id: 'medium-32k' })
    const sm3 = waitSettled()
    await manager.api.prompt(smallBot.id, 'SMALL_WINDOW_STEP three after switch')
    await sm3
    expect(server.requests.some((r) => JSON.stringify(r).includes('<conversation>'))).toBe(false)

    // 4. Manual Compact now… still works when automatic threshold compaction is disabled.
    const manualOnlyBot = await manager.api.create({
      name: 'ManualOnly',
      profile: 'Manual compact only.',
      model: { provider: 'standin', id: 'small-4k' },
      settings: { compaction: { enabled: false, keepRecentTokens: 20_000 } },
    })
    const m1 = waitSettled()
    await manager.api.prompt(manualOnlyBot.id, 'SMALL_WINDOW_STEP first turn')
    await m1
    const m2 = waitSettled()
    await manager.api.prompt(manualOnlyBot.id, 'SMALL_WINDOW_STEP second turn')
    await m2
    const manualResult = await manager.api.compact(manualOnlyBot.id, 'Keep manual summary')
    expect(manualResult.summary).toContain('Manual summary.')
  })

  it('migrates v4 legacy default compaction settings to v5 while preserving customized values', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'bots.sqlite')
    const { DatabaseSync } = require('node:sqlite') as {
      DatabaseSync: new (p: string) => { exec(sql: string): void; prepare(sql: string): { run(...p: unknown[]): void }; close(): void }
    }
    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      CREATE TABLE bots (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        instructions TEXT NOT NULL, model TEXT, reasoning_effort TEXT, access_mode TEXT NOT NULL DEFAULT 'ask',
        settings TEXT NOT NULL DEFAULT '{}', pi_session_file TEXT, greeted INTEGER NOT NULL DEFAULT 0,
        last_message TEXT, last_message_at INTEGER, unread INTEGER NOT NULL DEFAULT 0,
        parent_bot_id TEXT REFERENCES bots(id) ON DELETE SET NULL
      );
      CREATE INDEX idx_bots_parent_bot_id ON bots(parent_bot_id);
      CREATE TABLE bot_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        role TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, search_text TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL
      );
      CREATE VIRTUAL TABLE bot_messages_fts USING fts5(search_text, content='bot_messages', content_rowid='id', tokenize='unicode61');
      CREATE TABLE bot_memory (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        kind TEXT NOT NULL DEFAULT 'fact', content TEXT NOT NULL, source_message_id INTEGER,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_used_at INTEGER
      );
      CREATE VIRTUAL TABLE bot_memory_fts USING fts5(content, kind, content='bot_memory', content_rowid='id', tokenize='unicode61');
      CREATE TABLE bot_tool_approvals (
        bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        tool_name TEXT NOT NULL, policy TEXT NOT NULL DEFAULT 'always', updated_at INTEGER NOT NULL,
        PRIMARY KEY (bot_id, tool_name)
      );
      PRAGMA user_version = 4;
    `)

    const insert = raw.prepare(
      'INSERT INTO bots (id, name, created_at, updated_at, instructions, settings) VALUES (?, ?, 100, 100, ?, ?)',
    )
    // Legacy defaults -> rewritten to new defaults.
    insert.run(
      'legacy-default',
      'Legacy Default',
      'Legacy',
      JSON.stringify({
        compaction: { enabled: true, keepRecentTokens: 8_000 },
        resumeCompactIdleMs: 1_800_000,
        resumeCompactMinTokens: 20_000,
        proactiveIdleCompact: false,
      }),
    )
    // Fully customized -> preserved untouched.
    insert.run(
      'custom-all',
      'Custom All',
      'Custom',
      JSON.stringify({
        compaction: { enabled: false, reserveTokens: 32_000, keepRecentTokens: 12_000 },
        resumeCompactIdleMs: 2_700_000,
        resumeCompactMinTokens: 50_000,
        proactiveIdleCompact: true,
      }),
    )
    // Partially customized -> only exact legacy defaults upgraded; custom values preserved.
    insert.run(
      'custom-partial',
      'Custom Partial',
      'Partial',
      JSON.stringify({
        compaction: { enabled: true, reserveTokens: 24_000, keepRecentTokens: 8_000 },
        resumeCompactIdleMs: 900_000,
        resumeCompactMinTokens: 20_000,
        proactiveIdleCompact: true,
      }),
    )
    // Empty and malformed JSON -> safely skipped without failing migration.
    insert.run('empty-json', 'Empty', 'Empty', '{}')
    insert.run('bad-json', 'Bad', 'Bad', '{not valid json')
    raw.close()

    const db = openBotsDb(dbPath)
    closeables.push(() => db.close())
    expect(db.getSchemaVersion()).toBe(BOTS_SCHEMA_VERSION)

    expect(db.getBot('legacy-default')?.settings).toEqual({
      compaction: { enabled: true, reserveTokens: null, keepRecentTokens: 20_000 },
      resumeCompactIdleMs: 3_600_000,
      resumeCompactMinTokens: 100_000,
      proactiveIdleCompact: false,
      showThinkingAndTools: false,
    })
    expect(db.getBot('custom-all')?.settings).toEqual({
      compaction: { enabled: false, reserveTokens: 32_000, keepRecentTokens: 12_000 },
      resumeCompactIdleMs: 2_700_000,
      resumeCompactMinTokens: 50_000,
      proactiveIdleCompact: true,
      showThinkingAndTools: false,
    })
    expect(db.getBot('custom-partial')?.settings).toEqual({
      compaction: { enabled: true, reserveTokens: 24_000, keepRecentTokens: 20_000 },
      resumeCompactIdleMs: 900_000,
      resumeCompactMinTokens: 100_000,
      proactiveIdleCompact: true,
      showThinkingAndTools: false,
    })
    expect(db.getBot('empty-json')?.settings).toEqual(defaultBotSettings())
    expect(db.getBot('bad-json')?.settings).toEqual(defaultBotSettings())
  })
})

describe('FTS5 history index synchronization, BM25 ranking, and retrieval tools', () => {
  it('migrates v1 SQLite database to v2, backfills search_text, and keeps bot_messages_fts in sync across insert/update/delete', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'bots.sqlite')

    // Build a raw v1 schema database with pre-existing bot + messages.
    const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (p: string) => { exec(sql: string): void; prepare(sql: string): { run(...p: unknown[]): void }; close(): void } }
    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      CREATE TABLE bots (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        instructions TEXT NOT NULL, model TEXT, reasoning_effort TEXT, access_mode TEXT NOT NULL DEFAULT 'ask',
        pi_session_file TEXT, greeted INTEGER NOT NULL DEFAULT 0, last_message TEXT, last_message_at INTEGER,
        unread INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE bot_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        role TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, at INTEGER NOT NULL
      );
      PRAGMA user_version = 1;
    `)
    raw.prepare(`INSERT INTO bots (id, name, created_at, updated_at, instructions) VALUES (?, ?, ?, ?, ?)`).run(
      'legacy-111111',
      'Legacy Bot',
      1000,
      1000,
      'Old instructions',
    )
    raw.prepare(`INSERT INTO bot_messages (bot_id, role, kind, payload, at) VALUES (?, ?, ?, ?, ?)`).run(
      'legacy-111111',
      'user',
      'text',
      JSON.stringify({ kind: 'user', text: 'Pre-migration secret token DELTA-404' }),
      1100,
    )
    raw.close()

    // Reopen through openBotsDb -> migrates v1 -> v2 cleanly and indexes existing rows.
    const db = openBotsDb(dbPath)
    closeables.push(() => db.close())
    expect(db.getSchemaVersion()).toBe(BOTS_SCHEMA_VERSION)
    expect(db.getBot('legacy-111111')?.settings).toEqual(defaultBotSettings())

    const migratedHits = db.searchMessages('legacy-111111', { query: 'DELTA-404' })
    expect(migratedHits).toHaveLength(1)
    expect(migratedHits[0].excerpt).toContain('DELTA-404')
    db.verifyFtsIntegrity()

    // Add a second bot to verify strict bot_id isolation.
    db.insertBot({
      id: 'other-222222',
      name: 'Other Bot',
      createdAt: 2000,
      updatedAt: 2000,
      profile: '',
      model: null,
      reasoningEffort: null,
      settings: defaultBotSettings(),
      piSessionFile: null,
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
    })

    // Insert assistant message with thinking -> thinking must NOT be indexed or returned by readMessage.
    const mAssistant = db.insertMessage(
      'legacy-111111',
      {
        kind: 'assistant',
        text: 'Initial draft about sqlite indexing',
        thinking: 'secret internal chain of thought XYZ-HIDDEN',
        streaming: true,
        at: 1200,
      },
      1200,
    )
    // Update the assistant message -> old words removed from FTS5, new words indexed.
    db.updateMessage(
      mAssistant,
      {
        kind: 'assistant',
        text: 'Final explanation about postgres replication and postgres vacuuming',
        thinking: 'secret internal chain of thought XYZ-HIDDEN',
        streaming: false,
        at: 1250,
      },
      1250,
    )
    const mWeak = db.insertMessage(
      'legacy-111111',
      { kind: 'user', text: 'Also mention postgres once alongside many unrelated filler words about gardening and weather and cooking', at: 1300 },
      1300,
    )
    const mTool = db.insertMessage(
      'legacy-111111',
      {
        kind: 'tool',
        id: 'tc-read',
        name: 'read',
        summary: 'config/database.toml',
        status: 'done',
        output: 'host = "db.internal"\nport = 5432',
        durationMs: 12,
        at: 1400,
      },
      1400,
    )
    db.insertMessage('legacy-111111', { kind: 'notice', text: 'Compacting the conversation…', tone: 'info', at: 1450 }, 1450)
    db.insertMessage('other-222222', { kind: 'user', text: 'Other bot postgres secret', at: 1500 }, 1500)

    db.verifyFtsIntegrity()

    // Old updated text is no longer matched; raw JSON keys & thinking & notices are not indexed.
    expect(db.searchMessages('legacy-111111', { query: 'sqlite' })).toEqual([])
    expect(db.searchMessages('legacy-111111', { query: 'XYZ-HIDDEN' })).toEqual([])
    expect(db.searchMessages('legacy-111111', { query: 'streaming' })).toEqual([])
    expect(db.searchMessages('legacy-111111', { query: 'Compacting' })).toEqual([])

    // BM25 ranking puts denser "postgres" match ahead of weaker single mention, and isolates bot_id.
    const ranked = db.searchMessages('legacy-111111', { query: 'postgres' })
    expect(ranked.map((h) => h.id)).toEqual([mAssistant, mWeak])
    expect(ranked[0].rank).toBeLessThanOrEqual(ranked[1].rank)

    // beforeMessageId / afterMessageId bounds work accurately.
    expect(db.searchMessages('legacy-111111', { query: 'postgres', beforeMessageId: mWeak }).map((h) => h.id)).toEqual([mAssistant])
    expect(db.searchMessages('legacy-111111', { query: 'postgres', afterMessageId: mAssistant }).map((h) => h.id)).toEqual([mWeak])

    // Tool summary is searchable; bot_read_message returns full tool output and excludes thinking.
    const toolHits = db.searchMessages('legacy-111111', { query: 'database.toml' })
    expect(toolHits.map((h) => h.id)).toEqual([mTool])

    const tools = createBotSessionTools({ botId: 'legacy-111111', getDb: () => db })
    const readTool = tools.find((t) => t.name === 'bot_read_message')!
    const readAssistant = await readTool.execute({ messageId: mAssistant })
    expect(readAssistant.text).toContain('Final explanation about postgres replication')
    expect(readAssistant.text).not.toContain('XYZ-HIDDEN')

    const readToolMsg = await readTool.execute({ messageId: mTool })
    expect(readToolMsg.text).toContain('config/database.toml')
    expect(readToolMsg.text).toContain('host = "db.internal"')

    // Cross-bot read is refused.
    const otherMessages = db.listMessages('other-222222')
    const crossRead = await readTool.execute({ messageId: otherMessages[0].id })
    expect(crossRead.text).toContain('was not found')

    // Punctuation-heavy FTS queries never throw.
    expect(buildFtsQueries('??? ---')).toBeNull()
    expect(db.searchMessages('legacy-111111', { query: 'error: "unclosed -dash' })).toEqual([])

    // Deleting a bot cleans FTS5 cleanly and preserves integrity.
    expect(db.deleteBot('legacy-111111')).toBe(true)
    db.verifyFtsIntegrity()
    expect(db.searchMessages('other-222222', { query: 'postgres' })).toHaveLength(1)
  })

  it('allows history, memory, and sandbox tools without asking for approval', async () => {
    const dataDir = await makeTempDir()
    const decisions: Array<{ tool: string; decision: unknown }> = []

    const fake = createFakeBackend({
      onPrompt: async (_prompt, emit, sessionOptions) => {
        for (const toolName of ['bot_search_history', 'bot_read_message', 'remember', 'recall_memories', 'bash']) {
          const decision = await sessionOptions.beforeToolCall({
            toolCallId: `tc-${toolName}`,
            toolName,
            input: {},
          })
          decisions.push({ tool: toolName, decision })
        }
        emit({ type: 'text', delta: 'Checked.' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })

    const settledWaiters: Array<() => void> = []
    const waitSettled = () => new Promise<void>((resolve) => settledWaiters.push(resolve))
    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      emitEvent: (event, payload) => {
        if (event === 'bots:event' && (payload as AppEvents['bots:event']).event.type === 'settled') {
          for (const done of settledWaiters.splice(0)) done()
        }
      },
    })
    closeables.push(() => manager.shutdown())

    const bot = await manager.api.create({ name: 'FullAccessBot', profile: 'Run tools.' })
    const done = waitSettled()
    await manager.api.prompt(bot.id, 'Check tools')
    await done

    expect(fake.createdSessions[0]?.readOnly).toBe(false)
    expect(decisions.find((d) => d.tool === 'bot_search_history')?.decision).toBeUndefined()
    expect(decisions.find((d) => d.tool === 'bot_read_message')?.decision).toBeUndefined()
    expect(decisions.find((d) => d.tool === 'remember')?.decision).toBeUndefined()
    expect(decisions.find((d) => d.tool === 'recall_memories')?.decision).toBeUndefined()
    expect(decisions.find((d) => d.tool === 'bash')?.decision).toBeUndefined()

    expect(toolSummary('bot_search_history', { query: 'ORION-9942' })).toBe('ORION-9942')
    expect(toolSummary('bot_read_message', { messageId: 42 })).toBe('#42')
    expect(toolSummary('remember', { kind: 'preference', content: 'Prefer pnpm' })).toBe('[preference] Prefer pnpm')
    expect(toolSummary('recall_memories', {})).toBe('recent')
  })
})

describe('long-term memory: remember upsert/dedupe, recall_memories FTS search, prompt injection, and 500-memory LRU pruning', () => {
  it('upserts duplicate memories, searches with FTS5, updates last_used_at on recall, and prunes oldest last_used_at at 500', async () => {
    const dir = await makeTempDir()
    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    closeables.push(() => db.close())

    db.insertBot({
      id: 'mem-111111',
      name: 'Memory Bot',
      createdAt: 1000,
      updatedAt: 1000,
      profile: 'Remember important facts.',
      model: null,
      reasoningEffort: null,
      settings: defaultBotSettings(),
      piSessionFile: null,
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
    })

    const first = db.rememberMemory('mem-111111', {
      content: 'User prefers pnpm over npm.',
      kind: 'fact',
      sourceMessageId: 10,
      now: 1000,
    })
    expect(first.updated).toBe(false)
    expect(first.memory.kind).toBe('fact')

    // Repeated fact (different casing / trailing punctuation) updates in place rather than duplicating.
    const deduped = db.rememberMemory('mem-111111', {
      content: '  user prefers pnpm over npm  ',
      kind: 'preference',
      sourceMessageId: 15,
      now: 2000,
    })
    expect(deduped.updated).toBe(true)
    expect(deduped.memory.id).toBe(first.memory.id)
    expect(deduped.memory.kind).toBe('preference')
    expect(deduped.memory.sourceMessageId).toBe(15)
    expect(db.listMemories('mem-111111')).toHaveLength(1)

    db.rememberMemory('mem-111111', { content: 'Architecture decision: use SQLite WAL mode', kind: 'decision', now: 3000 })
    db.rememberMemory('mem-111111', { content: 'Lead reviewer is Alice Rivera', kind: 'entity', now: 4000 })
    db.verifyFtsIntegrity()

    // FTS search over memories + kind filter + last_used_at refresh.
    const hits = db.recallMemories('mem-111111', { query: 'pnpm', now: 5000 })
    expect(hits).toHaveLength(1)
    expect(hits[0].id).toBe(first.memory.id)
    expect(hits[0].lastUsedAt).toBe(5000)

    const decisions = db.recallMemories('mem-111111', { kind: 'decision', now: 6000 })
    expect(decisions).toHaveLength(1)
    expect(decisions[0].content).toContain('WAL mode')

    // Prune policy: cap at 500 memories per bot, evicting oldest last_used_at while preserving recently recalled entries.
    const keepOldestId = first.memory.id
    for (let i = 0; i < BOT_MEMORY_MAX_PER_BOT + 12; i++) {
      db.rememberMemory('mem-111111', {
        content: `Durable item number ${i} with unique tag tok${i}`,
        kind: 'fact',
        now: 10_000 + i,
      })
      // Keep the very first memory fresh by recalling it partway through so it survives eviction.
      if (i === 50) {
        db.recallMemories('mem-111111', { query: 'pnpm', now: 900_000 })
      }
    }

    const remaining = db.listMemories('mem-111111')
    expect(remaining).toHaveLength(BOT_MEMORY_MAX_PER_BOT)
    // The recalled memory (last_used_at = 900_000) survived while older untouched items were evicted.
    expect(remaining.some((m) => m.id === keepOldestId)).toBe(true)
    expect(remaining.some((m) => m.content.includes('tok0'))).toBe(false)
    expect(remaining.some((m) => m.content.includes(`tok${BOT_MEMORY_MAX_PER_BOT + 11}`))).toBe(true)
    db.verifyFtsIntegrity()
  })

  it('injects capped memories into persona prompt at session start and survives restart', async () => {
    // Verify item cap (50) and token cap on renderBotMemorySection.
    const manyMemories = Array.from({ length: 80 }, (_, i) => ({
      kind: 'fact' as const,
      content: `Remembered project fact #${i}`,
    }))
    const section50 = renderBotMemorySection(manyMemories)
    expect(section50.startsWith('## Long-term memory\n')).toBe(true)
    expect(section50.split('\n').slice(1)).toHaveLength(50)

    const tightTokenSection = renderBotMemorySection(manyMemories, { maxItems: 50, maxTokens: 60 })
    expect(tightTokenSection.split('\n').slice(1).length).toBeLessThan(10)

    const prompt = renderBotPersonaPrompt({
      name: 'Archivist',
      profile: 'Stay organized.',
      memories: [{ kind: 'preference', content: 'Always use TypeScript strict mode' }],
    })
    expect(prompt).toContain('bot_search_history')
    expect(prompt).toContain('bot_read_message')
    expect(prompt).toContain('remember')
    expect(prompt).toContain('recall_memories')
    expect(prompt).toContain('## Long-term memory')
    expect(prompt).toContain('- [preference] Always use TypeScript strict mode')

    // End-to-end manager test: tool saves a memory -> restart -> next session prompt includes it.
    const dataDir = await makeTempDir()
    const fake1 = createFakeBackend({
      onPrompt: async (_msg, emit, sessionOptions) => {
        const remember = sessionOptions.customTools?.find((t) => t.name === 'remember')
        await remember?.execute({ content: 'User timezone is Pacific/Auckland', kind: 'fact' })
        emit({ type: 'text', delta: 'Remembered!' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })
    const settled1Waiters: Array<() => void> = []
    const mgr1 = createBotsApi({
      backend: fake1.backend,
      dataDir: () => dataDir,
      emitEvent: (ev, payload) => {
        if (ev === 'bots:event' && (payload as AppEvents['bots:event']).event.type === 'settled') {
          for (const done of settled1Waiters.splice(0)) done()
        }
      },
    })
    const bot = await mgr1.api.create({ name: 'MemoryAssistant', profile: 'Be helpful.' })
    const p1 = new Promise<void>((r) => settled1Waiters.push(r))
    await mgr1.api.prompt(bot.id, 'My timezone is Pacific/Auckland')
    await p1
    mgr1.shutdown()

    // Restart with a fresh BotsApi instance pointing to the same dataDir.
    const fake2 = createFakeBackend()
    const settled2Waiters: Array<() => void> = []
    const mgr2 = createBotsApi({
      backend: fake2.backend,
      dataDir: () => dataDir,
      emitEvent: (ev, payload) => {
        if (ev === 'bots:event' && (payload as AppEvents['bots:event']).event.type === 'settled') {
          for (const done of settled2Waiters.splice(0)) done()
        }
      },
    })
    closeables.push(() => mgr2.shutdown())

    const p2 = new Promise<void>((r) => settled2Waiters.push(r))
    await mgr2.api.prompt(bot.id, 'What timezone am I in?')
    await p2

    expect(fake2.createdSessions[0].personaPrompt).toContain('## Long-term memory')
    expect(fake2.createdSessions[0].personaPrompt).toContain('[fact] User timezone is Pacific/Auckland')
  })
})

describe('idle compact-on-resume and optional proactive idle compaction', () => {
  it('round-trips per-bot idle threshold, token floor, and proactive toggle through settings JSON and SQLite', async () => {
    const defaults = defaultBotSettings()
    expect(defaults.resumeCompactIdleMs).toBe(60 * 60 * 1_000)
    expect(defaults.resumeCompactMinTokens).toBe(100_000)
    expect(defaults.proactiveIdleCompact).toBe(false)

    // Legacy #60 JSON without #59 fields parses cleanly with defaults.
    const legacy = parseBotSettingsJson(JSON.stringify({ compaction: { enabled: true, keepRecentTokens: 6_000 } }))
    expect(legacy).toEqual({
      compaction: { enabled: true, reserveTokens: null, keepRecentTokens: 6_000 },
      resumeCompactIdleMs: 60 * 60 * 1_000,
      resumeCompactMinTokens: 100_000,
      proactiveIdleCompact: false,
      showThinkingAndTools: false,
    })

    // Custom values serialize and parse accurately; invalid negatives fall back to base.
    const custom = normalizeBotSettings({
      compaction: { enabled: true, keepRecentTokens: 5_000 },
      resumeCompactIdleMs: 45 * 60 * 1_000,
      resumeCompactMinTokens: 12_500,
      proactiveIdleCompact: true,
    })
    expect(parseBotSettingsJson(serializeBotSettingsJson(custom))).toEqual(custom)
    expect(
      normalizeBotSettings({ resumeCompactIdleMs: -5, resumeCompactMinTokens: -1 }, custom),
    ).toEqual(custom)
    expect(normalizeBotSettings({ resumeCompactIdleMs: 0, resumeCompactMinTokens: 0 }, custom)).toMatchObject({
      resumeCompactIdleMs: 0,
      resumeCompactMinTokens: 0,
    })

    // SQLite round-trip through BotsApi create, update, and fresh restart.
    const dataDir = await makeTempDir()
    const fake = createFakeBackend()
    const mgr1 = createBotsApi({ backend: fake.backend, dataDir: () => dataDir })
    const created = await mgr1.api.create({
      name: 'Configurable',
      profile: 'Stay lean.',
      settings: {
        resumeCompactIdleMs: 15 * 60 * 1_000,
        resumeCompactMinTokens: 10_000,
        proactiveIdleCompact: false,
      },
    })
    expect(created.settings.resumeCompactIdleMs).toBe(15 * 60 * 1_000)
    expect(created.settings.resumeCompactMinTokens).toBe(10_000)
    expect(created.settings.proactiveIdleCompact).toBe(false)

    const updated = await mgr1.api.update(created.id, {
      settings: {
        resumeCompactIdleMs: 60 * 60 * 1_000,
        resumeCompactMinTokens: 35_000,
        proactiveIdleCompact: true,
      },
    })
    expect(updated.settings.resumeCompactIdleMs).toBe(60 * 60 * 1_000)
    expect(updated.settings.resumeCompactMinTokens).toBe(35_000)
    expect(updated.settings.proactiveIdleCompact).toBe(true)
    mgr1.shutdown()

    const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    closeables.push(() => db.close())
    expect(db.getBot(created.id)?.settings).toEqual({
      compaction: { enabled: true, reserveTokens: null, keepRecentTokens: DEFAULT_BOT_COMPACTION_KEEP_RECENT_TOKENS },
      resumeCompactIdleMs: 60 * 60 * 1_000,
      resumeCompactMinTokens: 35_000,
      proactiveIdleCompact: true,
      showThinkingAndTools: false,
    })
  })

  it('evaluates idle threshold, token floor, disabled state, and already-compacted state deterministically', () => {
    const baseTime = 1_700_000_000_000
    const oneHour = 60 * 60 * 1_000

    // Short idle preserves prompt cache as-is.
    expect(
      evaluateResumeCompaction({
        now: baseTime + 30 * 60 * 1_000,
        lastActivityAt: baseTime,
        idleThresholdMs: oneHour,
        estimatedTokens: 120_000,
        minTokens: 100_000,
        hasHistory: true,
        alreadyCompacted: false,
      }),
    ).toEqual({ shouldCompact: false, reason: 'short_idle', idleMs: 30 * 60 * 1_000 })

    // Just under threshold is still short idle.
    expect(
      evaluateResumeCompaction({
        now: baseTime + oneHour - 1,
        lastActivityAt: baseTime,
        idleThresholdMs: oneHour,
        estimatedTokens: 120_000,
        minTokens: 100_000,
        hasHistory: true,
      }),
    ).toEqual({ shouldCompact: false, reason: 'short_idle', idleMs: oneHour - 1 })

    // Long idle above floor compacts.
    expect(
      evaluateResumeCompaction({
        now: baseTime + oneHour + 60_000,
        lastActivityAt: baseTime,
        idleThresholdMs: oneHour,
        estimatedTokens: 105_000,
        minTokens: 100_000,
        hasHistory: true,
      }),
    ).toEqual({ shouldCompact: true, reason: 'compact', idleMs: oneHour + 60_000 })

    // Long idle below token floor skips compaction.
    expect(
      evaluateResumeCompaction({
        now: baseTime + oneHour + 60_000,
        lastActivityAt: baseTime,
        idleThresholdMs: oneHour,
        estimatedTokens: 99_999,
        minTokens: 100_000,
        hasHistory: true,
      }),
    ).toEqual({ shouldCompact: false, reason: 'below_token_floor', idleMs: oneHour + 60_000 })

    // Zero threshold disables idle compaction.
    expect(
      evaluateResumeCompaction({
        now: baseTime + oneHour * 4,
        lastActivityAt: baseTime,
        idleThresholdMs: 0,
        estimatedTokens: 120_000,
        minTokens: 100_000,
        hasHistory: true,
      }),
    ).toEqual({ shouldCompact: false, reason: 'disabled', idleMs: null })

    // Missing activity, missing history, or already compacted sessions skip compaction.
    expect(
      evaluateResumeCompaction({
        now: baseTime,
        lastActivityAt: null,
        idleThresholdMs: oneHour,
        estimatedTokens: 120_000,
        minTokens: 100_000,
      }),
    ).toEqual({ shouldCompact: false, reason: 'no_activity', idleMs: null })

    expect(
      evaluateResumeCompaction({
        now: baseTime + oneHour + 1,
        lastActivityAt: baseTime,
        idleThresholdMs: oneHour,
        estimatedTokens: 120_000,
        minTokens: 100_000,
        hasHistory: false,
      }),
    ).toEqual({ shouldCompact: false, reason: 'no_history', idleMs: oneHour + 1 })

    expect(
      evaluateResumeCompaction({
        now: baseTime + oneHour + 1,
        lastActivityAt: baseTime,
        idleThresholdMs: oneHour,
        estimatedTokens: 120_000,
        minTokens: 100_000,
        hasHistory: true,
        alreadyCompacted: true,
      }),
    ).toEqual({ shouldCompact: false, reason: 'already_compacted', idleMs: oneHour + 1 })
  })

  it('skips compaction on short idle or under token floor, and queues + compacts before resuming after long idle', async () => {
    const dataDir = await makeTempDir()
    let clock = 1_700_000_000_000
    let contextTokens = 105_000
    let alreadyCompacted = false
    let hasHistory = false

    const fake = createFakeBackend({
      getContextStats: () => ({ estimatedTokens: contextTokens, alreadyCompacted, hasHistory }),
      onPrompt: (_msg, emit) => {
        hasHistory = true
        alreadyCompacted = false
        emit({ type: 'text', delta: 'Answer' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
      onCompact: (customInstructions, emit) => {
        emit({ type: 'notice', tone: 'info', text: 'Compacting the conversation…' })
        emit({ type: 'notice', tone: 'info', text: 'Compacted conversation (~105k → ~12k tokens).' })
        alreadyCompacted = true
        return { summary: `Compacted (${customInstructions ?? ''})`, tokensBefore: 105_000, estimatedTokensAfter: 12_000 }
      },
    })

    const observedEvents: AgentChatEvent[] = []
    const settledWaiters: Array<() => void> = []
    const waitSettled = () => new Promise<void>((resolve) => settledWaiters.push(resolve))

    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      now: () => clock,
      emitEvent: (ev, payload) => {
        if (ev === 'bots:event') {
          const event = (payload as AppEvents['bots:event']).event
          observedEvents.push(event)
          if (event.type === 'settled') {
            for (const done of settledWaiters.splice(0)) done()
          }
        }
      },
    })
    closeables.push(() => manager.shutdown())

    const bot = await manager.api.create({ name: 'ResumeBot', profile: 'Be helpful.' })

    // Turn 1: initial message has no prior activity -> no compaction.
    const s1 = waitSettled()
    await manager.api.prompt(bot.id, 'Initial prompt')
    await s1
    expect(fake.compactCalls).toHaveLength(0)

    // Turn 2 after short idle (45 min < 60 min) with 105k tokens -> preserves session as-is.
    clock += 45 * 60 * 1_000
    const s2 = waitSettled()
    await manager.api.prompt(bot.id, 'Short idle prompt')
    await s2
    expect(fake.compactCalls).toHaveLength(0)

    // Turn 3 after long idle (65 min > 60 min) but under token floor (80k < 100k) -> skips compaction.
    clock += 65 * 60 * 1_000
    contextTokens = 80_000
    const s3 = waitSettled()
    await manager.api.prompt(bot.id, 'Below floor prompt')
    await s3
    expect(fake.compactCalls).toHaveLength(0)

    // Turn 4 after long idle (65 min > 60 min) AND above token floor (105k >= 100k) -> queues & compacts BEFORE prompt.
    clock += 65 * 60 * 1_000
    contextTokens = 105_000
    observedEvents.length = 0
    fake.callLog.length = 0

    const quote: MessageQuote = { messageId: '1', author: 'user', excerpt: 'Initial prompt' }
    const s4 = waitSettled()
    await manager.api.prompt(bot.id, 'Long idle prompt', { quote })
    await s4

    expect(fake.compactCalls).toEqual([
      { sessionId: bot.id, customInstructions: BOT_RESUME_COMPACTION_INSTRUCTIONS },
    ])
    expect(fake.callLog).toEqual([
      `compact:${BOT_RESUME_COMPACTION_INSTRUCTIONS}`,
      expect.stringContaining('prompt:'),
    ])
    expect(fake.receivedPrompts.at(-1)?.message).toContain('> Initial prompt')
    expect(fake.receivedPrompts.at(-1)?.message).toContain('Long idle prompt')

    // Verify exact UI event sequence: queued -> compaction notices -> queued_removed -> user -> assistant -> settled.
    const sequence = observedEvents.map((e) => (e.type === 'notice' ? `notice:${e.text}` : e.type))
    const queuedIdx = sequence.indexOf('queued')
    const startNoticeIdx = sequence.indexOf('notice:Compacting the conversation…')
    const endNoticeIdx = sequence.indexOf('notice:Compacted conversation (~105k → ~12k tokens).')
    const removedIdx = sequence.indexOf('queued_removed')
    const userIdx = sequence.indexOf('user')
    const settledIdx = sequence.indexOf('settled')
    expect(queuedIdx).toBeGreaterThanOrEqual(0)
    expect(startNoticeIdx).toBeGreaterThan(queuedIdx)
    expect(endNoticeIdx).toBeGreaterThan(startNoticeIdx)
    expect(removedIdx).toBeGreaterThan(endNoticeIdx)
    expect(userIdx).toBeGreaterThan(removedIdx)
    expect(settledIdx).toBeGreaterThan(userIdx)

    // Already compacted session does not re-compact if another long idle passes before any new turn was persisted after compaction.
    await manager.api.compact(bot.id)
    expect(alreadyCompacted).toBe(true)
    clock += 75 * 60 * 1_000
    const compactCountBefore = fake.compactCalls.length
    const s5 = waitSettled()
    await manager.api.prompt(bot.id, 'After manual compact and idle')
    await s5
    expect(fake.compactCalls.length).toBe(compactCountBefore)
  })

  it('cancels queued prompt cleanly when aborted mid-resume-compaction', async () => {
    const dataDir = await makeTempDir()
    let clock = 1_700_000_000_000
    const compactGate: { resolve: ((val: BotCompactionResult) => void) | null } = { resolve: null }
    let compactStarted: (() => void) | null = null
    const waitCompactStart = new Promise<void>((r) => {
      compactStarted = r
    })

    const fake = createFakeBackend({
      getContextStats: () => ({ estimatedTokens: 110_000, alreadyCompacted: false, hasHistory: true }),
      onCompact: (_instructions, emit) => {
        emit({ type: 'notice', tone: 'info', text: 'Compacting the conversation…' })
        compactStarted?.()
        return new Promise<BotCompactionResult>((resolve) => {
          compactGate.resolve = resolve
        })
      },
    })

    const events: AgentChatEvent[] = []
    const settledWaiters: Array<() => void> = []
    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      now: () => clock,
      emitEvent: (ev, payload) => {
        if (ev === 'bots:event') {
          const event = (payload as AppEvents['bots:event']).event
          events.push(event)
          if (event.type === 'settled') {
            for (const done of settledWaiters.splice(0)) done()
          }
        }
      },
    })
    closeables.push(() => manager.shutdown())

    const bot = await manager.api.create({ name: 'Abortable', profile: 'Test abort.' })
    const s1 = new Promise<void>((r) => settledWaiters.push(r))
    await manager.api.prompt(bot.id, 'Turn one')
    await s1

    clock += 70 * 60 * 1_000
    events.length = 0
    const promptsBefore = fake.receivedPrompts.length
    await manager.api.prompt(bot.id, 'Should be cancelled')
    await waitCompactStart

    await manager.api.abort(bot.id)
    compactGate.resolve?.({ summary: 'Late summary', tokensBefore: 110_000, estimatedTokensAfter: 12_000 })
    await new Promise((r) => setTimeout(r, 20))

    expect(events.some((e) => e.type === 'queued')).toBe(true)
    expect(events.some((e) => e.type === 'queued_removed')).toBe(true)
    expect(fake.receivedPrompts.length).toBe(promptsBefore)
  })

  it('never blocks the user prompt when resume compaction fails (fake backend and real piBackend failing summarization endpoint)', async () => {
    // 1. Fake backend throwing during compact().
    const dataDir1 = await makeTempDir()
    let clock1 = 1_700_000_000_000
    let hasHistory = false
    const fake = createFakeBackend({
      getContextStats: () => ({ estimatedTokens: 110_000, alreadyCompacted: false, hasHistory }),
      onPrompt: (_msg, emit) => {
        hasHistory = true
        emit({ type: 'text', delta: 'Normal reply after failed compact' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
      onCompact: () => {
        throw new Error('summarizer unavailable')
      },
    })
    const settled1: Array<() => void> = []
    const mgrFake = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir1,
      now: () => clock1,
      emitEvent: (ev, payload) => {
        if (ev === 'bots:event' && (payload as AppEvents['bots:event']).event.type === 'settled') {
          for (const done of settled1.splice(0)) done()
        }
      },
    })
    closeables.push(() => mgrFake.shutdown())

    const bot1 = await mgrFake.api.create({ name: 'Resilient', profile: 'Always answer.' })
    const w1 = new Promise<void>((r) => settled1.push(r))
    await mgrFake.api.prompt(bot1.id, 'First message')
    await w1

    clock1 += 75 * 60 * 1_000
    const w2 = new Promise<void>((r) => settled1.push(r))
    await mgrFake.api.prompt(bot1.id, 'Must still be answered')
    await w2

    expect(fake.compactCalls).toHaveLength(1)
    expect(fake.receivedPrompts.at(-1)?.message).toBe('Must still be answered')
    const detail1 = await mgrFake.api.open(bot1.id)
    expect(detail1.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Normal reply after failed compact'))).toBe(true)

    // 2. Real piBackend against a failing HTTP 400 summarization endpoint.
    const dataDir2 = await makeTempDir()
    let clock2 = 1_700_000_000_000
    let summarizationAttempts = 0
    const server = await startFakeOpenAiServer((body) => {
      const serialized = JSON.stringify(body.messages ?? [])
      if (serialized.includes('<conversation>')) {
        summarizationAttempts++
        return { status: 400, error: 'Summarization endpoint rejected request' }
      }
      if (serialized.includes('Resuming despite failure')) {
        return 'Delivered despite failed compaction!'
      }
      return 'Stored earlier context. '.repeat(20)
    })

    const aiSettings: AiSettings = {
      ...DEFAULT_SETTINGS.ai,
      providers: [
        {
          id: 'standin',
          name: 'Stand-in',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: server.url,
          apiKey: 'test-key',
          models: [{ id: 'stand-in', name: 'stand-in', images: false }],
        },
      ],
      defaultModel: { provider: 'standin', id: 'stand-in' },
      chatModel: null,
    }

    const startReal = () => {
      const backend = createPiBackend({
        agentDir: () => path.join(dataDir2, 'agent-runtime'),
        initialSettings: aiSettings,
      })
      const waiters: Array<() => void> = []
      const manager = createBotsApi({
        backend,
        dataDir: () => dataDir2,
        initialSettings: aiSettings,
        now: () => clock2,
        emitEvent: (ev, payload) => {
          if (ev === 'bots:event' && (payload as AppEvents['bots:event']).event.type === 'settled') {
            for (const done of waiters.splice(0)) done()
          }
        },
      })
      return { manager, waitSettled: () => new Promise<void>((r) => waiters.push(r)) }
    }

    const run1 = startReal()
    const bot2 = await run1.manager.api.create({
      name: 'ResilientReal',
      profile: 'Stay helpful.',
      settings: {
        compaction: { enabled: false, keepRecentTokens: 100 },
        resumeCompactIdleMs: 30 * 60 * 1_000,
        resumeCompactMinTokens: 200,
      },
    })
    const r1 = run1.waitSettled()
    await run1.manager.api.prompt(bot2.id, `Context one: ${'alpha '.repeat(120)}`)
    await r1
    const r2 = run1.waitSettled()
    await run1.manager.api.prompt(bot2.id, `Context two: ${'beta '.repeat(120)}`)
    await r2
    run1.manager.shutdown()

    // Simulate app restart after >30 min idle.
    clock2 += 31 * 60 * 1_000
    const run2 = startReal()
    closeables.push(() => run2.manager.shutdown())
    const r3 = run2.waitSettled()
    await run2.manager.api.prompt(bot2.id, 'Resuming despite failure')
    await r3

    expect(summarizationAttempts).toBe(1)
    const detail2 = await run2.manager.api.open(bot2.id)
    expect(
      detail2.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Delivered despite failed compaction!')),
    ).toBe(true)
  })

  it('compacts real piBackend session after restart + >30 min idle before sending the resuming turn, preserving SQLite history', async () => {
    const dataDir = await makeTempDir()
    let clock = 1_700_000_000_000
    const requestOrder: string[] = []
    let compactionPromptText = ''
    let resumedTurnPayload = ''

    const server = await startFakeOpenAiServer((body) => {
      const serialized = JSON.stringify(body.messages ?? [])
      if (serialized.includes('<conversation>')) {
        requestOrder.push('compaction')
        compactionPromptText = serialized
        return '## Goal\nUser prefers TypeScript strict mode.\n\n## Critical Context\n- Durable preferences preserved.'
      }
      if (serialized.includes('Resuming after 31m idle')) {
        requestOrder.push('resumed_prompt')
        resumedTurnPayload = serialized
        return 'Welcome back! Ready with compact context.'
      }
      requestOrder.push('initial_prompt')
      return 'Noted. '.repeat(30)
    })

    const aiSettings: AiSettings = {
      ...DEFAULT_SETTINGS.ai,
      providers: [
        {
          id: 'standin',
          name: 'Stand-in',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: server.url,
          apiKey: 'test-key',
          models: [{ id: 'stand-in', name: 'stand-in', images: false }],
        },
      ],
      defaultModel: { provider: 'standin', id: 'stand-in' },
      chatModel: null,
    }

    const startReal = () => {
      const backend = createPiBackend({
        agentDir: () => path.join(dataDir, 'agent-runtime'),
        initialSettings: aiSettings,
      })
      const events: AgentChatEvent[] = []
      const waiters: Array<() => void> = []
      const manager = createBotsApi({
        backend,
        dataDir: () => dataDir,
        initialSettings: aiSettings,
        now: () => clock,
        emitEvent: (ev, payload) => {
          if (ev === 'bots:event') {
            const event = (payload as AppEvents['bots:event']).event
            events.push(event)
            if (event.type === 'settled') {
              for (const done of waiters.splice(0)) done()
            }
          }
        },
      })
      return { manager, events, waitSettled: () => new Promise<void>((r) => waiters.push(r)) }
    }

    const run1 = startReal()
    const bot = await run1.manager.api.create({
      name: 'ColdResumeReal',
      profile: 'Be concise.',
      settings: {
        compaction: { enabled: false, keepRecentTokens: 100 },
        resumeCompactIdleMs: 30 * 60 * 1_000,
        resumeCompactMinTokens: 300,
      },
    })
    const t1 = run1.waitSettled()
    await run1.manager.api.prompt(bot.id, `Secret NEBULA-7711: ${'details '.repeat(160)}`)
    await t1
    const t2 = run1.waitSettled()
    await run1.manager.api.prompt(bot.id, `Second topic: ${'more '.repeat(60)}`)
    await t2
    run1.manager.shutdown()

    // Restart after 31 minutes idle -> hydrates pi session locally, compacts BEFORE sending Turn 3.
    clock += 31 * 60 * 1_000
    requestOrder.length = 0
    const run2 = startReal()
    closeables.push(() => run2.manager.shutdown())
    const t3 = run2.waitSettled()
    await run2.manager.api.prompt(bot.id, 'Resuming after 31m idle')
    await t3

    expect(requestOrder).toEqual(['compaction', 'resumed_prompt'])
    expect(compactionPromptText).toContain('Preserve durable user facts, preferences')
    expect(resumedTurnPayload).toContain('Durable preferences preserved.')
    expect(resumedTurnPayload).not.toContain('NEBULA-7711')

    const notices = run2.events
      .filter((e): e is Extract<AgentChatEvent, { type: 'notice' }> => e.type === 'notice')
      .map((e) => e.text)
    expect(notices).toContain('Compacting the conversation…')
    expect(notices.some((t) => t.startsWith('Compacted conversation'))).toBe(true)

    // SQLite transcript retains untouched pre-compaction Turn 1 verbatim.
    const detail = await run2.manager.api.open(bot.id)
    expect(detail.transcript.items.some((i) => i.kind === 'user' && i.text.includes('NEBULA-7711'))).toBe(true)
  })

  it('keeps proactive idle compaction off by default and compacts in background + queues incoming prompts when opted in', async () => {
    const dataDir = await makeTempDir()
    let estimatedTokens = 25_000
    let alreadyCompacted = false
    let hasHistory = false
    let holdCompact = false
    const proactiveGate: { release: ((result: BotCompactionResult) => void) | null } = { release: null }
    let proactiveStartedResolve: (() => void) | null = null

    const fake = createFakeBackend({
      getContextStats: () => ({ estimatedTokens, alreadyCompacted, hasHistory }),
      onPrompt: (_msg, emit) => {
        hasHistory = true
        alreadyCompacted = false
        emit({ type: 'text', delta: 'Replied.' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
      onCompact: (customInstructions, emit) => {
        emit({ type: 'notice', tone: 'info', text: 'Compacting the conversation…' })
        if (holdCompact) {
          proactiveStartedResolve?.()
          return new Promise<BotCompactionResult>((resolve) => {
            proactiveGate.release = (res) => {
              alreadyCompacted = true
              emit({ type: 'notice', tone: 'info', text: 'Compacted conversation (~25k → ~4k tokens).' })
              resolve(res)
            }
          })
        }
        alreadyCompacted = true
        emit({ type: 'notice', tone: 'info', text: 'Compacted conversation (~25k → ~4k tokens).' })
        return { summary: `Proactive (${customInstructions ?? ''})`, tokensBefore: 25_000, estimatedTokensAfter: 4_000 }
      },
    })

    const settledWaiters: Array<() => void> = []
    const waitSettled = () => new Promise<void>((resolve) => settledWaiters.push(resolve))
    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      emitEvent: (ev, payload) => {
        if (ev === 'bots:event' && (payload as AppEvents['bots:event']).event.type === 'settled') {
          for (const done of settledWaiters.splice(0)) done()
        }
      },
    })
    closeables.push(() => manager.shutdown())

    // 1. Default (proactiveIdleCompact: false): no background work while idle.
    const lazyBot = await manager.api.create({
      name: 'LazyBot',
      profile: 'Stay lazy.',
      settings: { resumeCompactIdleMs: 30, resumeCompactMinTokens: 5_000, proactiveIdleCompact: false },
    })
    const sLazy = waitSettled()
    await manager.api.prompt(lazyBot.id, 'Lazy turn')
    await sLazy
    await new Promise((r) => setTimeout(r, 80))
    expect(fake.compactCalls).toHaveLength(0)

    // 2. Opt-in proactiveIdleCompact: true -> timer fires after idle threshold and compacts in background.
    const hotBot = await manager.api.create({
      name: 'HotBot',
      profile: 'Stay warm.',
      settings: { resumeCompactIdleMs: 40, resumeCompactMinTokens: 5_000, proactiveIdleCompact: true },
    })
    const sHot1 = waitSettled()
    await manager.api.prompt(hotBot.id, 'Hot turn 1')
    await sHot1

    // Wait for proactive timer to fire.
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 1_000
      const check = () => {
        if (fake.compactCalls.length === 1) resolve()
        else if (Date.now() > deadline) reject(new Error('Proactive idle compaction did not fire'))
        else setTimeout(check, 10)
      }
      check()
    })
    expect(fake.compactCalls[0]).toEqual({
      sessionId: hotBot.id,
      customInstructions: BOT_RESUME_COMPACTION_INSTRUCTIONS,
    })

    // Subsequent prompt arrives when already compacted -> does NOT trigger redundant compaction.
    const sHot2 = waitSettled()
    await manager.api.prompt(hotBot.id, 'Hot turn 2')
    await sHot2
    expect(fake.compactCalls).toHaveLength(1)

    // 3. Prompt arriving while proactive idle compaction is in flight queues behind it and dispatches right after.
    holdCompact = true
    const proactiveStarted = new Promise<void>((r) => {
      proactiveStartedResolve = r
    })
    const sHot3 = waitSettled()
    await manager.api.prompt(hotBot.id, 'Hot turn 3')
    await sHot3
    await proactiveStarted

    const sQueued = waitSettled()
    await manager.api.prompt(hotBot.id, 'Arrived mid-proactive-compaction')
    // Still queued until proactive compaction finishes.
    expect(fake.receivedPrompts.at(-1)?.message).toBe('Hot turn 3')
    proactiveGate.release?.({ summary: 'Done', tokensBefore: 25_000, estimatedTokensAfter: 4_000 })
    await sQueued
    expect(fake.receivedPrompts.at(-1)?.message).toBe('Arrived mid-proactive-compaction')
  })

  it('keeps bots with reasoningEffort: null isolated on ai.reasoningEffort instead of ai.chatReasoningEffort', async () => {
    const dataDir = await makeTempDir('opengit-bot-effort-data-')
    const agentDir = await makeTempDir('opengit-bot-effort-agent-')
    const server = await startFakeOpenAiServer(() => 'Bot reply.')
    const ai: AiSettings = {
      providers: [
        {
          id: 'local',
          name: 'Local',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: server.url,
          apiKey: '',
          models: [{ id: 'thinker', name: 'Thinker', reasoning: true }],
        },
      ],
      defaultModel: { provider: 'local', id: 'thinker' },
      chatModel: null,
      reasoningEffort: 'low',
      chatReasoningEffort: 'high',
    }
    const backend = createPiBackend({ agentDir: () => agentDir, initialSettings: ai })
    const settledWaiters: Array<() => void> = []
    const waitSettled = () => new Promise<void>((resolve) => settledWaiters.push(resolve))
    const manager = createBotsApi({
      backend,
      dataDir: () => dataDir,
      initialSettings: ai,
      emitEvent: (ev, payload) => {
        if (ev === 'bots:event' && (payload as AppEvents['bots:event']).event.type === 'settled') {
          for (const done of settledWaiters.splice(0)) done()
        }
      },
    })
    closeables.push(() => manager.shutdown())

    const bot = await manager.api.create({
      name: 'IsoBot',
      profile: 'Inherit default effort.',
      reasoningEffort: null,
    })
    const turn1 = waitSettled()
    await manager.api.prompt(bot.id, 'First bot turn')
    await turn1
    expect(server.requests[0]?.reasoning_effort).toBe('low')

    const updatedAi: AiSettings = { ...ai, chatReasoningEffort: 'max' }
    await backend.syncSettings(updatedAi)
    await manager.syncSettings(updatedAi)

    const turn2 = waitSettled()
    await manager.api.prompt(bot.id, 'Second bot turn')
    await turn2
    expect(server.requests[1]?.reasoning_effort).toBe('low')
  })

  it('uses powershell by default on win32, syncs idle bots, defers mid-stream, and respects readonly mode', async () => {
    const dataDir = await makeTempDir('opengit-bot-shell-data-')
    const agentDir = await makeTempDir('opengit-bot-shell-agent-')
    const recorded: Array<{ tools: string[]; content: string }> = []
    let holdSlow = false
    const slowGate: { release: (() => void) | null } = { release: null }
    let slowStartedResolve: (() => void) | null = null

    const server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk) => chunks.push(chunk as Buffer))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          messages?: Array<{ role?: string; content?: unknown }>
          tools?: Array<{ function?: { name?: string }; name?: string }>
        }
        const tools = (body.tools ?? [])
          .map((t) => t.function?.name ?? t.name)
          .filter((n): n is string => typeof n === 'string')
          .sort()
        const userText = JSON.stringify(body.messages?.at(-1)?.content ?? '')
        recorded.push({ tools, content: userText })

        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
        const finish = () => {
          res.write(`data: ${JSON.stringify({ id: 'b1', object: 'chat.completion.chunk', created: 0, model: 'stand-in', choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: null }] })}\n\n`)
          res.write(`data: ${JSON.stringify({ id: 'b2', object: 'chat.completion.chunk', created: 0, model: 'stand-in', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
          res.end('data: [DONE]\n\n')
        }
        if (holdSlow && userText.includes('SLOW_BOT_SHELL')) {
          slowStartedResolve?.()
          slowGate.release = finish
        } else {
          finish()
        }
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    closeables.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
    const { port } = server.address() as { port: number }
    const url = `http://127.0.0.1:${port}/v1`

    const baseAi: AiSettings = {
      providers: [
        {
          id: 'local',
          name: 'Local',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: url,
          apiKey: '',
          models: [{ id: 'stand-in', name: 'Stand-in', images: false }],
        },
      ],
      defaultModel: { provider: 'local', id: 'stand-in' },
      chatModel: null,
    }
    const backend = createPiBackend({ agentDir: () => agentDir, initialSettings: baseAi, platform: 'win32' })
    const settledWaiters: Array<() => void> = []
    const waitSettled = () => new Promise<void>((resolve) => settledWaiters.push(resolve))
    const manager = createBotsApi({
      backend,
      dataDir: () => dataDir,
      initialSettings: baseAi,
      platform: 'win32',
      emitEvent: (ev, payload) => {
        if (ev === 'bots:event' && (payload as AppEvents['bots:event']).event.type === 'settled') {
          for (const done of settledWaiters.splice(0)) done()
        }
      },
    })
    closeables.push(() => manager.shutdown())

    const bot = await manager.api.create({ name: 'WinShellBot', profile: 'Use shell.' })

    // 1. Default win32 bot session enables powershell (never bash) alongside custom tools.
    const turn1 = waitSettled()
    await manager.api.prompt(bot.id, 'Turn 1')
    await turn1
    expect(recorded[0]!.tools).toContain('powershell')
    expect(recorded[0]!.tools).not.toContain('bash')
    expect(recorded[0]!.tools).toContain('remember')

    // 2. Idle syncSettings switches bot session to bash immediately.
    const bashAi: AiSettings = { ...baseAi, windowsShellTool: 'bash' }
    await backend.syncSettings(bashAi)
    await manager.syncSettings(bashAi)
    const turn2 = waitSettled()
    await manager.api.prompt(bot.id, 'Turn 2')
    await turn2
    expect(recorded[1]!.tools).toContain('bash')
    expect(recorded[1]!.tools).not.toContain('powershell')

    // 3. Mid-stream syncSettings defers switch back to powershell until settlement.
    holdSlow = true
    const slowStarted = new Promise<void>((resolve) => {
      slowStartedResolve = resolve
    })
    const turn3 = waitSettled()
    await manager.api.prompt(bot.id, 'SLOW_BOT_SHELL')
    await slowStarted
    expect(recorded[2]!.tools).toContain('bash')

    const psAi: AiSettings = { ...baseAi, windowsShellTool: 'powershell' }
    await backend.syncSettings(psAi)
    await manager.syncSettings(psAi)

    holdSlow = false
    slowGate.release?.()
    await turn3

    const turn4 = waitSettled()
    await manager.api.prompt(bot.id, 'Turn 4')
    await turn4
    expect(recorded[3]!.tools).toContain('powershell')
    expect(recorded[3]!.tools).not.toContain('bash')
  })

  it('exposes xhigh/max on custom models, sends them on the wire, and preserves bot reasoningEffort when clamped', async () => {
    const dataDir = await makeTempDir('opengit-bot-ext-data-')
    const agentDir = await makeTempDir('opengit-bot-ext-agent-')
    const server = await startFakeOpenAiServer(() => 'Bot extended reply.')
    const makeAi = (extEnabled: boolean): AiSettings => ({
      providers: [
        {
          id: 'local',
          name: 'Local',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: server.url,
          apiKey: '',
          models: [
            {
              id: 'ext-thinker',
              name: 'Extended Thinker',
              reasoning: true,
              ...(extEnabled ? { reasoningLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] } : {}),
            },
            { id: 'cap-high', name: 'Cap High', reasoning: true },
          ],
        },
      ],
      defaultModel: { provider: 'local', id: 'ext-thinker' },
      chatModel: null,
      reasoningEffort: 'low',
    })

    const initialAi = makeAi(true)
    const backend = createPiBackend({ agentDir: () => agentDir, initialSettings: initialAi })
    const settledWaiters: Array<() => void> = []
    const waitSettled = () => new Promise<void>((resolve) => settledWaiters.push(resolve))
    const manager = createBotsApi({
      backend,
      dataDir: () => dataDir,
      initialSettings: initialAi,
      emitEvent: (ev, payload) => {
        if (ev === 'bots:event' && (payload as AppEvents['bots:event']).event.type === 'settled') {
          for (const done of settledWaiters.splice(0)) done()
        }
      },
    })
    closeables.push(() => manager.shutdown())

    const bot = await manager.api.create({
      name: 'ExtBot',
      profile: 'Think deeply.',
      reasoningEffort: 'max',
    })
    expect(bot.resolvedModel?.reasoningLevels).toEqual(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

    const turn1 = waitSettled()
    await manager.api.prompt(bot.id, 'First turn at max')
    await turn1
    expect(server.requests[0]).toMatchObject({ model: 'ext-thinker', reasoning_effort: 'max' })

    // Switching to a high-capped model clamps runtime effort to high without overwriting saved bot.reasoningEffort.
    const clampedDetail = await manager.api.setModel(bot.id, { provider: 'local', id: 'cap-high' })
    expect(clampedDetail.bot.reasoningEffort).toBe('max')
    expect(clampedDetail.reasoningEffort).toBe('high')
    const turn2 = waitSettled()
    await manager.api.prompt(bot.id, 'Second turn capped')
    await turn2
    expect(server.requests[1]).toMatchObject({ model: 'cap-high', reasoning_effort: 'high' })

    // Switching back restores max.
    const restoredDetail = await manager.api.setModel(bot.id, { provider: 'local', id: 'ext-thinker' })
    expect(restoredDetail.reasoningEffort).toBe('max')
    const turn3 = waitSettled()
    await manager.api.prompt(bot.id, 'Third turn restored')
    await turn3
    expect(server.requests[2]).toMatchObject({ model: 'ext-thinker', reasoning_effort: 'max' })

    // Disabling xhigh/max via syncSettings clamps without clobbering saved reasoningEffort; re-enabling restores it.
    const disabledAi = makeAi(false)
    await backend.syncSettings(disabledAi)
    await manager.syncSettings(disabledAi)
    const afterDisable = await manager.api.open(bot.id)
    expect(afterDisable.bot.reasoningEffort).toBe('max')
    expect(afterDisable.reasoningEffort).toBe('high')
    const turn4 = waitSettled()
    await manager.api.prompt(bot.id, 'Fourth turn disabled')
    await turn4
    expect(server.requests[3]).toMatchObject({ model: 'ext-thinker', reasoning_effort: 'high' })

    const reenabledAi = makeAi(true)
    await backend.syncSettings(reenabledAi)
    await manager.syncSettings(reenabledAi)
    const afterReenable = await manager.api.open(bot.id)
    expect(afterReenable.reasoningEffort).toBe('max')
    const turn5 = waitSettled()
    await manager.api.prompt(bot.id, 'Fifth turn reenabled')
    await turn5
    expect(server.requests[4]).toMatchObject({ model: 'ext-thinker', reasoning_effort: 'max' })
  })

  it('migrates v5 bots.sqlite destructively to v6, drops access_mode, preserves rows, and runs previously readonly bots in full access', async () => {
    const dataDir = await makeTempDir('opengit-bot-v6-mig-')
    const dbPath = path.join(dataDir, 'bots.sqlite')

    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, { name: 'bots', migrations: BOTS_MIGRATIONS.slice(0, 5) })
    raw.prepare(
      `INSERT INTO bots (id, name, parent_bot_id, created_at, updated_at, instructions, access_mode, greeted, unread)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0)`,
    ).run('ro-bot', 'Legacy ReadOnly', null, 1000, 1000, 'Previously readonly.', 'readonly')
    raw.prepare(
      `INSERT INTO bots (id, name, parent_bot_id, created_at, updated_at, instructions, access_mode, greeted, unread)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0)`,
    ).run('ask-bot', 'Legacy Ask', 'ro-bot', 1001, 1001, 'Previously ask.', 'ask')
    raw.prepare(
      `INSERT INTO bots (id, name, parent_bot_id, created_at, updated_at, instructions, access_mode, greeted, unread)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0)`,
    ).run('full-bot', 'Legacy Full', null, 1002, 1002, 'Previously full.', 'full')
    raw.prepare(
      `INSERT INTO bot_messages (bot_id, role, kind, payload, search_text, at)
       VALUES (?, 'user', 'text', ?, ?, ?)`,
    ).run('ro-bot', JSON.stringify({ kind: 'user', text: 'v5 preserved message', at: 1100 }), 'v5 preserved message', 1100)
    raw.prepare(
      `INSERT INTO bot_memory (bot_id, kind, content, created_at, updated_at, last_used_at)
       VALUES (?, 'fact', ?, 1200, 1200, 1200)`,
    ).run('ro-bot', 'v5 preserved memory')
    raw.prepare(
      `INSERT INTO bot_tool_approvals (bot_id, tool_name, policy, updated_at)
       VALUES (?, 'create_issue', 'always', 1300)`,
    ).run('ro-bot')
    raw.exec("INSERT INTO bot_messages_fts(bot_messages_fts) VALUES('rebuild');")
    raw.exec("INSERT INTO bot_memory_fts(bot_memory_fts) VALUES('rebuild');")
    raw.close()

    const db = openBotsDb(dbPath)
    expect(db.getSchemaVersion()).toBe(BOTS_SCHEMA_VERSION)
    expect(db.listBots()).toHaveLength(3)
    expect(db.getBot('ro-bot')?.profile).toBe('Previously readonly.')
    expect(db.getBot('ask-bot')?.parentBotId).toBe('ro-bot')
    expect(db.searchMessages('ro-bot', { query: 'preserved' })).toHaveLength(1)
    expect(db.listMemories('ro-bot').map((m) => m.content)).toEqual(['v5 preserved memory'])
    expect([...db.getAlwaysAllowedTools('ro-bot')]).toEqual(['create_issue'])
    expect(() => db.verifyFtsIntegrity()).not.toThrow()
    db.close()

    const verify = openSqliteConnection(dbPath)
    try {
      expect(hasColumn(verify, 'bots', 'access_mode')).toBe(false)
    } finally {
      verify.close()
    }

    // Previously readonly bot now starts with readOnly: false and runs bash/write without prompting.
    const toolDecisions: Array<{ tool: string; decision: unknown }> = []
    const fake = createFakeBackend({
      onPrompt: async (_prompt, emit, sessionOptions) => {
        for (const toolName of ['bash', 'write']) {
          const decision = await sessionOptions.beforeToolCall({
            toolCallId: `tc-v5-${toolName}`,
            toolName,
            input: {},
          })
          toolDecisions.push({ tool: toolName, decision })
        }
        emit({ type: 'text', delta: 'Upgraded OK.' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })
    const settledWaiters: Array<() => void> = []
    const waitSettled = () => new Promise<void>((resolve) => settledWaiters.push(resolve))
    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      emitEvent: (ev, payload) => {
        if (ev === 'bots:event' && (payload as AppEvents['bots:event']).event.type === 'settled') {
          for (const done of settledWaiters.splice(0)) done()
        }
      },
    })
    closeables.push(() => manager.shutdown())

    const done = waitSettled()
    await manager.api.prompt('ro-bot', 'run mutating tools')
    await done
    expect(fake.createdSessions[0]?.readOnly).toBe(false)
    expect(toolDecisions).toEqual([
      { tool: 'bash', decision: undefined },
      { tool: 'write', decision: undefined },
    ])
  })
})

describe('per-bot showThinkingAndTools setting', () => {
  it('defaults to false, parses legacy JSON, persists across restarts, and survives unrelated settings patches', async () => {
    expect(defaultBotSettings().showThinkingAndTools).toBe(false)
    expect(parseBotSettingsJson(JSON.stringify({ proactiveIdleCompact: true })).showThinkingAndTools).toBe(false)

    const custom = normalizeBotSettings({ showThinkingAndTools: true })
    expect(parseBotSettingsJson(serializeBotSettingsJson(custom)).showThinkingAndTools).toBe(true)
    expect(normalizeBotSettings({ showThinkingAndTools: 'yes' }, custom).showThinkingAndTools).toBe(true)

    const dataDir = await makeTempDir()
    const fake = createFakeBackend()
    const mgr1 = createBotsApi({ backend: fake.backend, dataDir: () => dataDir })
    const created = await mgr1.api.create({ name: 'Trace Bot', profile: 'Test traces.' })
    expect(created.settings.showThinkingAndTools).toBe(false)

    const agentsPath = path.join(dataDir, 'bots', created.id, 'agents.md')
    const agentsBefore = await fs.readFile(agentsPath, 'utf8')
    const statBefore = await fs.stat(agentsPath)

    const enabled = await mgr1.api.update(created.id, { settings: { showThinkingAndTools: true } })
    expect(enabled.settings.showThinkingAndTools).toBe(true)

    // Unrelated settings patch (like Edit Bot dialog omitting showThinkingAndTools) must preserve true.
    const patchedCompaction = await mgr1.api.update(created.id, {
      settings: { compaction: { enabled: false, keepRecentTokens: 4_000 } },
    })
    expect(patchedCompaction.settings.showThinkingAndTools).toBe(true)
    expect(patchedCompaction.settings.compaction.enabled).toBe(false)

    // Settings-only updates do not rewrite agents.md.
    expect(await fs.readFile(agentsPath, 'utf8')).toBe(agentsBefore)
    expect((await fs.stat(agentsPath)).mtimeMs).toBe(statBefore.mtimeMs)
    mgr1.shutdown()

    // Persists across restart in SQLite.
    const mgr2 = createBotsApi({ backend: fake.backend, dataDir: () => dataDir })
    const list = await mgr2.api.list()
    expect(list.bots.find((b) => b.id === created.id)?.settings.showThinkingAndTools).toBe(true)

    // Per-bot scoping: another bot defaults to false.
    const other = await mgr2.api.create({ name: 'Clean Bot', profile: 'Default hidden.' })
    expect(other.settings.showThinkingAndTools).toBe(false)

    const disabled = await mgr2.api.update(created.id, { settings: { showThinkingAndTools: false } })
    expect(disabled.settings.showThinkingAndTools).toBe(false)
    mgr2.shutdown()
  })
})

describe('schema v7 migration (bots.instructions -> bots.profile)', () => {
  it('migrates v6 bots.sqlite to v7, renames instructions to profile, and preserves all rows and FTS indexes', async () => {
    const dataDir = await makeTempDir('opengit-bot-v7-mig-')
    const dbPath = path.join(dataDir, 'bots.sqlite')

    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, { name: 'bots', migrations: BOTS_MIGRATIONS.slice(0, 6) })
    raw.prepare(
      `INSERT INTO bots (id, name, parent_bot_id, created_at, updated_at, instructions, greeted, unread)
       VALUES (?, ?, NULL, ?, ?, ?, 0, 0)`,
    ).run('md-bot', 'Markdown Bot', 1000, 1000, '# Role\n\nFocus on clarity.\n\n- Be thorough')
    raw.prepare(
      `INSERT INTO bots (id, name, parent_bot_id, created_at, updated_at, instructions, greeted, unread)
       VALUES (?, ?, 'md-bot', ?, ?, ?, 0, 0)`,
    ).run('empty-bot', 'Empty Bot', 1001, 1001, '')
    raw.prepare(
      `INSERT INTO bot_messages (bot_id, role, kind, payload, search_text, at)
       VALUES (?, 'user', 'text', ?, ?, ?)`,
    ).run('md-bot', JSON.stringify({ kind: 'user', text: 'v6 preserved message', at: 1100 }), 'v6 preserved message', 1100)
    raw.prepare(
      `INSERT INTO bot_memory (bot_id, kind, content, created_at, updated_at, last_used_at)
       VALUES (?, 'fact', ?, 1200, 1200, 1200)`,
    ).run('md-bot', 'v6 preserved memory')
    raw.prepare(
      `INSERT INTO bot_tool_approvals (bot_id, tool_name, policy, updated_at)
       VALUES (?, 'create_issue', 'always', 1300)`,
    ).run('md-bot')
    raw.exec("INSERT INTO bot_messages_fts(bot_messages_fts) VALUES('rebuild');")
    raw.exec("INSERT INTO bot_memory_fts(bot_memory_fts) VALUES('rebuild');")
    raw.close()

    const db = openBotsDb(dbPath)
    closeables.push(() => db.close())
    expect(db.getSchemaVersion()).toBe(7)
    expect(BOTS_SCHEMA_VERSION).toBe(7)
    expect(db.listBots()).toHaveLength(2)
    expect(db.getBot('md-bot')?.profile).toBe('# Role\n\nFocus on clarity.\n\n- Be thorough')
    expect(db.getBot('empty-bot')?.profile).toBe('')
    expect(db.getBot('empty-bot')?.parentBotId).toBe('md-bot')
    expect(db.searchMessages('md-bot', { query: 'preserved' })).toHaveLength(1)
    expect(db.listMemories('md-bot').map((m) => m.content)).toEqual(['v6 preserved memory'])
    expect([...db.getAlwaysAllowedTools('md-bot')]).toEqual(['create_issue'])
    expect(() => db.verifyFtsIntegrity()).not.toThrow()

    const verify = openSqliteConnection(dbPath)
    try {
      expect(hasColumn(verify, 'bots', 'profile')).toBe(true)
      expect(hasColumn(verify, 'bots', 'instructions')).toBe(false)
    } finally {
      verify.close()
    }
  })
})
