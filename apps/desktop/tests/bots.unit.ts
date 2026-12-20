import { existsSync, promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  applyAgentChatEvent,
  EMPTY_TRANSCRIPT,
  type AgentChatEvent,
  type AgentModelInfo,
  type AgentTranscript,
} from '../src/shared/agentChat'
import {
  botIdPrefix,
  botInitials,
  botMessagePreview,
  botNameError,
  formatQuotedPrompt,
  isValidBotId,
  makeQuoteExcerpt,
  parseBotAgentsMd,
  parseMessageQuote,
  renderBotAgentsMd,
  renderBotPersonaPrompt,
  type MessageQuote,
} from '../src/shared/bots'
import { DEFAULT_SETTINGS } from '../src/shared/settings'
import type { AiSettings, AppEvents } from '../src/shared/types'
import type {
  AgentChatSessionEvent,
  AgentChatSessionHandle,
  AiBackend,
  CreateChatSessionOptions,
} from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { BOTS_SCHEMA_VERSION, openBotsDb } from '../src/main/botsDb'
import { createPiBackend } from '../src/main/piBackend'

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
  onPrompt?: (
    prompt: string,
    emit: (event: AgentChatSessionEvent) => void,
    sessionOptions: CreateChatSessionOptions,
  ) => Promise<void> | void
} = {}) {
  const createdSessions: CreateChatSessionOptions[] = []
  const receivedPrompts: Array<{ sessionId?: string; message: string; personaPrompt: string }> = []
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
        async prompt(message) {
          streaming = true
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
            streaming = false
          }
        },
        async steer() {},
        async abort() {
          streaming = false
          emit({ type: 'settled', aborted: true })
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

  return { backend, createdSessions, receivedPrompts }
}

/** Minimal OpenAI-compatible SSE server for testing real `createPiBackend` session persistence. */
async function startFakeOpenAiServer(reply: (body: { messages?: Array<{ role: string; content: unknown }> }) => string) {
  const requests: Array<{ messages?: Array<{ role: string; content: unknown }> }> = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(chunk as Buffer))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        messages?: Array<{ role: string; content: unknown }>
      }
      requests.push(body)
      const answer = reply(body)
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
  it('round-trips frontmatter with optional model override and markdown instructions', () => {
    const rendered = renderBotAgentsMd({
      id: 'reviewer-a1b2c3',
      name: 'Reviewer',
      createdAt: Date.UTC(2026, 11, 20, 12, 0, 0),
      model: { provider: 'anthropic', id: 'claude-sonnet-4-5' },
      instructions: '# Role\n\nReview changes carefully.\n\n- Check edge cases\n- Keep feedback concise',
    })

    expect(rendered).toContain('id: reviewer-a1b2c3')
    expect(rendered).toContain('name: Reviewer')
    expect(rendered).toContain('created: 2026-12-20')
    expect(rendered).toContain('model: { provider: anthropic, id: claude-sonnet-4-5 }')

    const parsed = parseBotAgentsMd(rendered)
    expect(parsed).toEqual({
      id: 'reviewer-a1b2c3',
      name: 'Reviewer',
      created: '2026-12-20',
      model: { provider: 'anthropic', id: 'claude-sonnet-4-5' },
      instructions: '# Role\n\nReview changes carefully.\n\n- Check edge cases\n- Keep feedback concise',
    })
  })

  it('omits model when null and quotes YAML-special names safely', () => {
    const rendered = renderBotAgentsMd({
      id: 'bot-ff00aa',
      name: 'QA: "true" #1',
      createdAt: Date.UTC(2026, 11, 20),
      model: null,
      instructions: 'Be direct.',
    })
    expect(rendered).not.toContain('\nmodel:')
    const parsed = parseBotAgentsMd(rendered)
    expect(parsed).toEqual({
      id: 'bot-ff00aa',
      name: 'QA: "true" #1',
      created: '2026-12-20',
      model: null,
      instructions: 'Be direct.',
    })
  })

  it('renders persona prompt explicitly from bot name, home folder, and instructions', () => {
    const prompt = renderBotPersonaPrompt({
      name: 'Docs Helper',
      instructions: 'Write clear technical prose.',
      homeDir: '/tmp/profile/bots/docs-helper-123456',
    })
    expect(prompt).toContain('Docs Helper')
    expect(prompt).toContain('/tmp/profile/bots/docs-helper-123456')
    expect(prompt).toContain('Write clear technical prose.')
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
      instructions: 'Help out.',
      model: { provider: 'standin', id: 'stand-in' },
      reasoningEffort: 'low',
      accessMode: 'ask',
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
      initialAccess: 'ask',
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
      instructions: 'Inspect code carefully.',
      model: { provider: 'standin', id: 'stand-in' },
    })
    expect(bot.id).toMatch(/^reviewer-[0-9a-f]{6}$/)
    expect(bot.piSessionFile).toBeNull()
    expect(fake.createdSessions).toHaveLength(0)

    const agentsMdPath = path.join(dataDir, 'bots', bot.id, 'agents.md')
    expect(existsSync(agentsMdPath)).toBe(true)
    const parsedInitial = parseBotAgentsMd(await fs.readFile(agentsMdPath, 'utf8'))
    expect(parsedInitial.id).toBe(bot.id)
    expect(parsedInitial.name).toBe('Reviewer')
    expect(parsedInitial.instructions).toBe('Inspect code carefully.')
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
      instructions: 'Focus on security and performance.',
      model: null,
    })
    expect(updated.name).toBe('Senior Reviewer')
    expect(updated.model).toBeNull()
    const parsedUpdated = parseBotAgentsMd(await fs.readFile(agentsMdPath, 'utf8'))
    expect(parsedUpdated.name).toBe('Senior Reviewer')
    expect(parsedUpdated.instructions).toBe('Focus on security and performance.')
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
    await expect(manager.api.create({ name: 'Broken', instructions: 'nope' })).rejects.toThrow('disk full')
    expect((await manager.api.list()).bots).toEqual([])

    failWrites = false
    const created = await manager.api.create({ name: 'Stable', instructions: 'original' })

    failWrites = true
    await expect(
      manager.api.update(created.id, { name: 'Should Not Persist', instructions: 'mutated' }),
    ).rejects.toThrow('disk full')

    const reloaded = await manager.api.open(created.id)
    expect(reloaded.bot.name).toBe('Stable')
    expect(reloaded.bot.instructions).toBe('original')
  })

  it('handles per-bot tool access overrides and inline tool approval answers', async () => {
    const dataDir = await makeTempDir()
    let toolDecision: unknown = null

    const fake = createFakeBackend({
      onPrompt: async (_prompt, emit, sessionOptions) => {
        emit({ type: 'tool_start', id: 'tc-1', name: 'bash', summary: 'echo hi' })
        toolDecision = await sessionOptions.beforeToolCall({
          toolCallId: 'tc-1',
          toolName: 'bash',
          input: { command: 'echo hi' },
        })
        emit({ type: 'tool_end', id: 'tc-1', isError: Boolean(toolDecision), output: toolDecision ? 'denied' : 'hi' })
        emit({ type: 'text', delta: toolDecision ? 'Blocked.' : 'Done.' })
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
      initialAccess: 'ask',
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

    const bot = await manager.api.create({ name: 'Runner', instructions: 'Run tools.' })
    expect(bot.accessMode).toBe('ask')

    const settled1 = waitSettled()
    await manager.api.prompt(bot.id, 'run echo')
    // Wait until the approval event is emitted.
    const approvalEvent = await new Promise<Extract<AgentChatEvent, { type: 'approval' }>>((resolve) => {
      const check = () => {
        const found = receivedEvents.find((e) => e.event.type === 'approval')
        if (found && found.event.type === 'approval') resolve(found.event)
        else setTimeout(check, 5)
      }
      check()
    })

    await manager.api.answer(approvalEvent.requestId, 'once')
    await settled1
    expect(toolDecision).toBeUndefined()

    // Per-bot access override persists in SQLite and blocks bash in readonly mode.
    const readonlyDetail = await manager.api.setAccess(bot.id, 'readonly')
    expect(readonlyDetail.bot.accessMode).toBe('readonly')
    const settled2 = waitSettled()
    await manager.api.prompt(bot.id, 'run echo again')
    await settled2
    expect(toolDecision).toMatchObject({ block: true })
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
      instructions: 'Remember our conversation.',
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
