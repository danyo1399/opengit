import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import {
  aiExchangeSummaryToActivityEntry,
  BOT_AI_EXCHANGE_MAX_AGE_MS,
  BOT_AI_EXCHANGE_MAX_PER_BOT,
  buildExchangeDownloadJson,
  deriveBotAiExchangeTrigger,
  exchangeDownloadFilename,
  formatAiExchangeActivityDetail,
  formatAiExchangeActivityLabel,
  parseExchangeForInspector,
  parseExchangeMessages,
  parseUserPromptAdditions,
  resolveBotAiExchangeTrigger,
  type BotAiExchangeDetail,
} from '../src/shared/botAiExchanges'
import { DEFAULT_BOT_RECORD_AI_EXCHANGES, defaultBotSettings } from '../src/shared/bots'
import { DEFAULT_BOTS_SETTINGS, DEFAULT_SETTINGS, normalizeBotsSettings } from '../src/shared/settings'
import type { AiSettings, AppEvents } from '../src/shared/types'
import { activityLog, clearActivity, hydrateBotActivityEntries, recordActivity } from '../src/main/activity'
import { elideBase64Images, prepareBotAiExchangeInsert, sanitizeHttpAttempts } from '../src/main/botAiTrace'
import { describeImageAttachment } from '../src/main/botAttachmentExtractor'
import { createBotsApi } from '../src/main/bots'
import { BOTS_MIGRATIONS, BOTS_SCHEMA_VERSION, openBotsDb } from '../src/main/botsDb'
import { configureSqliteConnection, openSqliteConnection } from '../src/main/db/sqlite'
import { migrateDatabase } from '../src/main/db/migrator'
import { createPiBackend } from '../src/main/piBackend'
import { BotAiExchangeInspectorContent } from '../src/renderer/src/components/BotAiExchangeInspector'

const tempDirs: string[] = []
const closeables: Array<() => void | Promise<void>> = []

afterEach(async () => {
  clearActivity('bot')
  clearActivity('application')
  for (const fn of closeables.splice(0).reverse()) {
    await fn()
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bot-ai-exchanges-'))
  tempDirs.push(dir)
  return dir
}

// 1x1 valid PNG binary
const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)
const TINY_PNG_BASE64 = TINY_PNG_BYTES.toString('base64')
const TINY_PNG_SHA256 = createHash('sha256').update(TINY_PNG_BYTES).digest('hex')

interface StandInRequest {
  url: string
  headers: Record<string, string | string[] | undefined>
  body: Record<string, unknown>
}

interface StandInReply {
  status?: number
  errorBody?: string
  headers?: Record<string, string>
  text?: string
  thinking?: string
  toolCall?: { id: string; name: string; args: Record<string, unknown> }
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number }
  finishReason?: string
}

async function startStandInOpenAi(handler: (req: StandInRequest, index: number) => StandInReply) {
  const requests: StandInRequest[] = []
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += String(chunk)
    })
    req.on('end', () => {
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
      const captured: StandInRequest = {
        url: req.url ?? '',
        headers: req.headers,
        body,
      }
      const idx = requests.length
      requests.push(captured)
      const reply = handler(captured, idx)
      const status = reply.status ?? 200
      const extraHeaders = reply.headers ?? {}

      if (status >= 400 || 'errorBody' in reply) {
        res.writeHead(status, { 'content-type': 'application/json', ...extraHeaders })
        res.end(
          reply.errorBody ??
            JSON.stringify({
              error: { message: `Simulated provider failure ${status} with key sk-secret-token-1234567890` },
            }),
        )
        return
      }

      if (body.stream) {
        res.writeHead(status, { 'content-type': 'text/event-stream', ...extraHeaders })
        const chunks: string[] = []
        if (reply.thinking) {
          chunks.push(
            `data: ${JSON.stringify({
              id: 'chatcmpl-test-1',
              model: 'stand-in-v1',
              choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: reply.thinking }, finish_reason: null }],
            })}\n\n`,
          )
        }
        if (reply.toolCall) {
          chunks.push(
            `data: ${JSON.stringify({
              id: 'chatcmpl-test-1',
              model: 'stand-in-v1',
              choices: [
                {
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: [
                      {
                        index: 0,
                        id: reply.toolCall.id,
                        type: 'function',
                        function: { name: reply.toolCall.name, arguments: JSON.stringify(reply.toolCall.args) },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
          )
          chunks.push(
            `data: ${JSON.stringify({
              id: 'chatcmpl-test-1',
              model: 'stand-in-v1',
              choices: [{ index: 0, delta: {}, finish_reason: reply.finishReason ?? 'tool_calls' }],
              ...(reply.usage ? { usage: reply.usage } : {}),
            })}\n\n`,
          )
        } else {
          chunks.push(
            `data: ${JSON.stringify({
              id: 'chatcmpl-test-1',
              model: 'stand-in-v1',
              choices: [{ index: 0, delta: { role: 'assistant', content: reply.text ?? '' }, finish_reason: null }],
            })}\n\n`,
          )
          chunks.push(
            `data: ${JSON.stringify({
              id: 'chatcmpl-test-1',
              model: 'stand-in-v1',
              choices: [{ index: 0, delta: {}, finish_reason: reply.finishReason ?? 'stop' }],
              ...(reply.usage ? { usage: reply.usage } : {}),
            })}\n\n`,
          )
        }
        chunks.push('data: [DONE]\n\n')
        res.end(chunks.join(''))
        return
      }

      res.writeHead(status, { 'content-type': 'application/json', ...extraHeaders })
      res.end(
        JSON.stringify({
          id: 'chatcmpl-nonstream-1',
          model: 'stand-in-v1',
          choices: [{ message: { role: 'assistant', content: reply.text ?? '' }, finish_reason: reply.finishReason ?? 'stop' }],
          ...(reply.usage ? { usage: reply.usage } : {}),
        }),
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as { port: number }
  closeables.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  return { url: `http://127.0.0.1:${port}/v1`, requests }
}

function makeAiSettings(baseUrl: string, options: { images?: boolean } = {}): AiSettings {
  return {
    ...DEFAULT_SETTINGS.ai,
    providers: [
      {
        id: 'standin',
        name: 'Stand-in',
        kind: 'custom',
        enabled: true,
        api: 'openai-completions',
        baseUrl,
        apiKey: 'sk-topsecret-header-key-99999',
        headers: { 'X-Custom-Secret': 'do-not-store-me', Cookie: 'session=supersecret' },
        models: [{ id: 'stand-in', name: 'stand-in', images: options.images ?? true, reasoning: true }],
      },
    ],
    defaultModel: { provider: 'standin', id: 'stand-in' },
    chatModel: null,
  }
}

describe('Bot AI exchange sanitization, image elision, and storage', () => {
  it('elides base64 images across Pi, OpenAI Chat/Responses, Anthropic, Gemini, and data URIs without truncating text', () => {
    const hugeText = `LONG_START_${'x'.repeat(120_000)}_LONG_END`
    const payload = {
      text: hugeText,
      piImage: { type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png', name: 'pi-shot.png' },
      anthropicImage: {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: TINY_PNG_BASE64 },
      },
      openaiChatImage: {
        type: 'image_url',
        image_url: { url: `data:image/png;base64,${TINY_PNG_BASE64}`, detail: 'high' },
      },
      openaiResponsesImage: {
        type: 'input_image',
        image_url: `data:image/png;base64,${TINY_PNG_BASE64}`,
      },
      geminiImage: {
        inlineData: { mimeType: 'image/png', data: TINY_PNG_BASE64 },
      },
      manifestTurn: [
        {
          type: 'text',
          text: '<attachments-manifest>\n- <attachment id="att-1" name="diagram.png" kind="image" mime="image/png" size="68">hint</attachment>\n</attachments-manifest>\nCheck diagram',
        },
        { type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png' },
      ],
    }

    const elided = elideBase64Images(payload) as Record<string, unknown>
    const serialized = JSON.stringify(elided)

    expect(serialized).not.toContain(TINY_PNG_BASE64)
    expect(elided.text).toBe(hugeText)
    expect(elided.piImage).toEqual({
      type: 'image_elided',
      mimeType: 'image/png',
      bytes: TINY_PNG_BYTES.byteLength,
      sha256: TINY_PNG_SHA256,
      label: 'pi-shot.png',
    })
    expect(elided.anthropicImage).toEqual({
      type: 'image_elided',
      mimeType: 'image/png',
      bytes: TINY_PNG_BYTES.byteLength,
      sha256: TINY_PNG_SHA256,
    })
    expect(elided.openaiChatImage).toEqual({
      type: 'image_elided',
      mimeType: 'image/png',
      bytes: TINY_PNG_BYTES.byteLength,
      sha256: TINY_PNG_SHA256,
    })
    expect(elided.openaiResponsesImage).toEqual({
      type: 'image_elided',
      mimeType: 'image/png',
      bytes: TINY_PNG_BYTES.byteLength,
      sha256: TINY_PNG_SHA256,
    })
    expect(elided.geminiImage).toEqual({
      type: 'image_elided',
      mimeType: 'image/png',
      bytes: TINY_PNG_BYTES.byteLength,
      sha256: TINY_PNG_SHA256,
    })
    const manifestArr = elided.manifestTurn as unknown[]
    expect(manifestArr[1]).toEqual({
      type: 'image_elided',
      mimeType: 'image/png',
      bytes: TINY_PNG_BYTES.byteLength,
      sha256: TINY_PNG_SHA256,
      label: 'diagram.png',
    })
  })

  it('strips unexpected fields from HTTP attempts and redacts credentials in error strings', () => {
    const attempts = sanitizeHttpAttempts([
      {
        attempt: 1,
        status: 401,
        at: 1000,
        error: 'Authorization: Bearer ghp_1234567890abcdef1234567890abcdef123456 failed',
        // @ts-expect-error verify extraneous header properties are stripped
        headers: { authorization: 'Bearer secret', 'set-cookie': 'a=b' },
      },
    ])
    expect(attempts).toHaveLength(1)
    expect('headers' in attempts[0]).toBe(false)
    expect(attempts[0].error).not.toContain('ghp_1234567890abcdef')
    expect(attempts[0].status).toBe(401)
    expect(
      sanitizeHttpAttempts(Array.from({ length: 25 }, (_, index) => ({ attempt: index + 1, status: 200, at: index }))),
    ).toHaveLength(20)
  })

  it('migrates bots.sqlite from v14 to v15, supports cascade delete, 200-count and 7-day retention pruning, and scoped clearing', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'bots.sqlite')

    // Build a real v14 database first
    const rawDb = openSqliteConnection(dbPath)
    configureSqliteConnection(rawDb)
    migrateDatabase(rawDb, {
      name: 'bots',
      filePath: dbPath,
      migrations: BOTS_MIGRATIONS.filter((m) => m.version <= 14),
      maxKnownVersion: 14,
    })
    rawDb.close()

    // Upgrade to latest schema via openBotsDb
    const db = openBotsDb(dbPath)
    closeables.push(() => db.close())
    expect(db.getSchemaVersion()).toBe(BOTS_SCHEMA_VERSION)
    expect(BOTS_SCHEMA_VERSION).toBe(40)

    const now = 1_750_000_000_000
    db.insertBot({
      id: 'bot-a',
      name: 'Alpha Bot',
      createdAt: now,
      updatedAt: now,
      about: 'Alpha',
      model: null,
      reasoningEffort: null,
      settings: defaultBotSettings(),
      piSessionFile: null,
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
    })
    db.insertBot({
      id: 'bot-b',
      name: 'Beta Bot',
      createdAt: now,
      updatedAt: now,
      about: 'Beta',
      model: null,
      reasoningEffort: null,
      settings: defaultBotSettings(),
      piSessionFile: null,
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
    })

    // Insert one exchange older than 7 days and verify age pruning on insert
    db.insertAiExchange(
      prepareBotAiExchangeInsert({
        id: 'old-ex',
        botId: 'bot-a',
        botName: 'Alpha Bot',
        source: 'chat',
        status: 'ok',
        createdAt: now - BOT_AI_EXCHANGE_MAX_AGE_MS - 10_000,
        completedAt: now - BOT_AI_EXCHANGE_MAX_AGE_MS - 9_000,
      }),
      { now },
    )
    expect(db.getAiExchange('old-ex')).toBeNull()

    // Insert 205 exchanges for bot-a -> bounded to newest 200
    for (let i = 0; i < BOT_AI_EXCHANGE_MAX_PER_BOT + 5; i++) {
      db.insertAiExchange(
        prepareBotAiExchangeInsert({
          id: `ex-a-${i}`,
          botId: 'bot-a',
          botName: 'Alpha Bot',
          source: 'chat',
          status: 'ok',
          createdAt: now + i * 1000,
          completedAt: now + i * 1000 + 50,
          canonicalContext: { messages: [{ role: 'user', content: `Prompt ${i}` }] },
        }),
        { now: now + 300_000 },
      )
    }
    const alphaList = db.listAiExchangeSummaries({ botId: 'bot-a' })
    expect(alphaList).toHaveLength(BOT_AI_EXCHANGE_MAX_PER_BOT)
    expect(db.getAiExchange('ex-a-0')).toBeNull()
    expect(db.getAiExchange('ex-a-4')).toBeNull()
    expect(db.getAiExchange('ex-a-5')).not.toBeNull()
    expect(db.getAiExchange(`ex-a-${BOT_AI_EXCHANGE_MAX_PER_BOT + 4}`)).not.toBeNull()

    // Insert exchanges for bot-b
    db.insertAiExchange(
      prepareBotAiExchangeInsert({
        id: 'ex-b-1',
        botId: 'bot-b',
        botName: 'Beta Bot',
        source: 'compaction',
        status: 'ok',
        createdAt: now + 1000,
        completedAt: now + 1500,
      }),
      { now: now + 2000 },
    )

    // Scoped clear removes only bot-a exchanges, preserving bot-b
    expect(db.clearAiExchanges('bot-a')).toBe(BOT_AI_EXCHANGE_MAX_PER_BOT)
    expect(db.listAiExchangeSummaries({ botId: 'bot-a' })).toHaveLength(0)
    expect(db.listAiExchangeSummaries({ botId: 'bot-b' })).toHaveLength(1)

    // Deleting bot-b cascades its exchanges
    db.deleteBot('bot-b')
    expect(db.getAiExchange('ex-b-1')).toBeNull()
    expect(db.listAiExchangeSummaries()).toHaveLength(0)
  })

  it('deduplicates hydrated persisted exchanges against live entries and preserves chronological order', () => {
    const live1 = recordActivity({
      scope: 'bot',
      botId: 'bot-a',
      aiExchangeId: 'ex-live',
      repoPath: null,
      at: 2000,
      label: 'AI request',
      detail: 'Alpha · Chat · live',
      durationMs: 42,
      ok: true,
      error: '',
    })
    const liveTool = recordActivity({
      scope: 'bot',
      botId: 'bot-a',
      repoPath: null,
      at: 3000,
      label: 'Bot tool',
      detail: 'add_rule',
      durationMs: 10,
      ok: true,
      error: '',
    })

    const persisted = [
      {
        id: 'ex-live',
        botId: 'bot-a',
        botName: 'Alpha',
        sessionId: 'bot-a',
        source: 'chat' as const,
        provider: 'standin',
        model: 'stand-in',
        api: 'openai-completions',
        reasoningLevel: 'medium',
        status: 'ok' as const,
        createdAt: 2000,
        completedAt: 2042,
        durationMs: 42,
        httpStatuses: [{ attempt: 1, status: 200, at: 2010 }],
        error: null,
        messageCount: 1,
        toolCount: 2,
        requestChars: 400,
        responseChars: 120,
        requestEstTokens: 100,
        responseEstTokens: 30,
      },
      {
        id: 'ex-before-restart',
        botId: 'bot-a',
        botName: 'Alpha',
        sessionId: 'bot-a',
        source: 'compaction' as const,
        provider: 'standin',
        model: 'stand-in',
        api: 'openai-completions',
        reasoningLevel: 'off',
        status: 'ok' as const,
        createdAt: 1000,
        completedAt: 1120,
        durationMs: 120,
        httpStatuses: [{ attempt: 1, status: 200, at: 1080 }],
        error: null,
        messageCount: 1,
        toolCount: 0,
        requestChars: 800,
        responseChars: 200,
        requestEstTokens: 200,
        responseEstTokens: 50,
      },
    ]

    const hydrated = hydrateBotActivityEntries([live1, liveTool], persisted)
    expect(hydrated).toHaveLength(3)
    expect(hydrated[0].aiExchangeId).toBe('ex-before-restart')
    expect(hydrated[0].id).toBeLessThan(0)
    expect(hydrated[1].id).toBe(live1.id)
    expect(hydrated[1].aiExchangeId).toBe('ex-live')
    expect(hydrated[2].id).toBe(liveTool.id)
  })

  it('defaults BotsSettings.recordAiExchanges to true and normalizes safely', () => {
    expect(DEFAULT_BOT_RECORD_AI_EXCHANGES).toBe(true)
    expect(DEFAULT_BOTS_SETTINGS.recordAiExchanges).toBe(true)
    expect(normalizeBotsSettings({}).recordAiExchanges).toBe(true)
    expect(normalizeBotsSettings({ recordAiExchanges: false }).recordAiExchanges).toBe(false)
    expect(normalizeBotsSettings({ recordAiExchanges: 'nope' }).recordAiExchanges).toBe(true)
  })
})

describe('Bot AI exchange capture end-to-end with piBackend and createBotsApi', () => {
  it('captures multi-step tool loops, system prompt/AGENTS.md/tools/user additions, thinking, usage, retries, compaction, image descriptions, and preferences suppression', async () => {
    const dataDir = await makeTempDir()
    const imgPath = path.join(dataDir, 'sample.png')
    const txtPath = path.join(dataDir, 'note.txt')
    await fs.writeFile(imgPath, TINY_PNG_BYTES)
    await fs.writeFile(txtPath, 'Inline text attachment body alpha-99.')

    let callNum = 0
    const server = await startStandInOpenAi((req) => {
      callNum++
      const serialized = JSON.stringify(req.body.messages ?? [])
      // Image description helper `complete()`
      if (serialized.includes('Describe this image clearly for future text search.')) {
        return {
          text: 'A single-pixel test PNG image.',
          usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 },
        }
      }
      // Compaction request (history summary or split-turn prefix summary)
      if (serialized.includes('<conversation>') || serialized.includes('context summarization assistant')) {
        return {
          text: '## Goal\nSummarized bot turn.\n\n## Critical Context\n- Preserved fact.',
          usage: { prompt_tokens: 90, completion_tokens: 25, total_tokens: 115 },
        }
      }
      // First chat turn: call list_rules tool on step 1, answer on step 2
      if (serialized.includes('TRIGGER_TOOL_LOOP')) {
        const hasToolResult = (req.body.messages as Array<{ role?: string }> | undefined)?.some(
          (m) => m.role === 'tool',
        )
        if (!hasToolResult) {
          return {
            thinking: 'Need to inspect existing rules before answering.',
            toolCall: { id: 'call_rules_1', name: 'list_rules', args: {} },
            usage: { prompt_tokens: 150, completion_tokens: 35, total_tokens: 185 },
          }
        }
        return {
          thinking: 'Rules checked; now giving complete answer.',
          text: 'Tool loop finished cleanly with full context.',
          usage: { prompt_tokens: 220, completion_tokens: 45, total_tokens: 265 },
        }
      }
      // Retry test: fail once with 500, succeed on retry
      if (serialized.includes('TRIGGER_RETRY')) {
        const attemptsForRetry = server.requests.filter((r) => JSON.stringify(r.body).includes('TRIGGER_RETRY')).length
        if (attemptsForRetry === 1) {
          return { status: 500, headers: { 'set-cookie': 'secret=1', 'x-api-key': 'leak-me' } }
        }
        return {
          text: 'Recovered after retry!',
          usage: { prompt_tokens: 80, completion_tokens: 12, total_tokens: 92 },
        }
      }
      return {
        text: `Standard reply #${callNum}`,
        usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
      }
    })

    const aiSettings = makeAiSettings(server.url, { images: true })
    const backend = createPiBackend({
      agentDir: () => path.join(dataDir, 'agent-runtime'),
      initialSettings: aiSettings,
    })

    const settledWaiters: Array<() => void> = []
    const waitSettled = () => new Promise<void>((resolve) => settledWaiters.push(resolve))
    const manager = createBotsApi({
      backend,
      dataDir: () => dataDir,
      initialSettings: aiSettings,
      initialBotsSettings: { ...DEFAULT_BOTS_SETTINGS, proactiveIdleCompact: false },
      emitEvent: (ev, payload) => {
        if (ev === 'bots:event' && (payload as AppEvents['bots:event']).event.type === 'settled') {
          for (const done of settledWaiters.splice(0)) done()
        }
      },
    })
    closeables.push(() => manager.shutdown())

    const bot = await manager.api.create({
      name: 'Inspector Bot',
      about: 'Always explain prompt architecture clearly.',
    })

    // 1. Multi-step tool-loop turn with quote + attachments (inline text + image)
    const s1 = waitSettled()
    await manager.api.prompt(bot.id, 'TRIGGER_TOOL_LOOP check attachments', {
      quote: { messageId: '42', author: 'user', excerpt: 'Earlier quoted line' },
      attachments: [{ path: txtPath }, { path: imgPath }],
    })
    await s1

    // Wait briefly for background image description `complete()` to finish
    await new Promise<void>((resolve) => {
      const deadline = Date.now() + 5_000
      const poll = async () => {
        const list = await manager.api.listAiExchanges(bot.id)
        if (list.some((e) => e.source === 'image_description') || Date.now() > deadline) {
          resolve()
          return
        }
        setTimeout(() => void poll(), 30)
      }
      void poll()
    })

    const afterTurn1 = await manager.api.listAiExchanges(bot.id)
    const chatExchanges = afterTurn1.filter((e) => e.source === 'chat').sort((a, b) => a.createdAt - b.createdAt)
    expect(chatExchanges.length).toBeGreaterThanOrEqual(2)

    // Verify step 1 (tool call) and step 2 (final answer after tool result)
    const step1 = await manager.api.getAiExchange(chatExchanges[0].id)
    const step2 = await manager.api.getAiExchange(chatExchanges[1].id)
    expect(step1).not.toBeNull()
    expect(step2).not.toBeNull()

    const parsed1 = parseExchangeForInspector(step1!)
    expect(parsed1.requestSource).toBe('canonical')
    expect(parsed1.systemSections.some((s) => s.group === 'context_files' && s.title === 'AGENTS.md')).toBe(true)
    expect(parsed1.systemSections.some((s) => s.text.includes('Always explain prompt architecture clearly.'))).toBe(true)
    expect(parsed1.tools.some((t) => t.name === 'list_rules')).toBe(true)
    expect(parsed1.response.thinkingBlocks[0]?.text).toContain('Need to inspect existing rules')
    expect(parsed1.response.toolCalls[0]?.name).toBe('list_rules')
    expect(parsed1.response.stopReason).toBe('toolUse')
    expect(parsed1.response.usage?.input).toBe(150)

    const userMsg1 = parsed1.messages.find((m) => m.role === 'user')
    expect(userMsg1?.promptAdditions?.some((a) => a.kind === 'attachments_manifest')).toBe(true)
    expect(userMsg1?.promptAdditions?.some((a) => a.kind === 'inline_file' && a.text.includes('alpha-99'))).toBe(true)
    expect(userMsg1?.promptAdditions?.some((a) => a.kind === 'quote' && a.text.includes('Earlier quoted line'))).toBe(true)
    // Base64 image elided in both canonicalContext and providerPayload!
    expect(JSON.stringify(step1!.canonicalContext)).not.toContain(TINY_PNG_BASE64)
    expect(JSON.stringify(step1!.providerPayload)).not.toContain(TINY_PNG_BASE64)
    const canonicalImgBlock = userMsg1?.blocks.find((b) => b.kind === 'image_elided')
    expect(canonicalImgBlock).toBeDefined()
    if (canonicalImgBlock?.kind === 'image_elided') {
      expect(canonicalImgBlock.image.mimeType).toBe('image/png')
      expect(canonicalImgBlock.image.bytes).toBeGreaterThan(0)
      expect(canonicalImgBlock.image.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(canonicalImgBlock.image.label).toBe('sample.png')
    }
    // Raw credentials and non-allowlisted headers are NEVER stored!
    const serializedStep1 = JSON.stringify(step1)
    expect(step1!.httpHeaders).toBeDefined()
    expect(step1!.httpHeaders?.attempts).toHaveLength(step1!.httpStatuses.length)
    expect(JSON.stringify(step1!.httpHeaders)).toContain('content-type')
    expect(serializedStep1).not.toContain('sk-topsecret-header-key-99999')
    expect(serializedStep1).not.toContain('do-not-store-me')
    expect(serializedStep1).not.toContain('session=supersecret')

    // Step 1 persisted trigger metadata = user prompt; Step 2 persisted trigger metadata = tool continuation
    expect(step1!.trigger?.kind).toBe('user')
    expect(step1!.trigger?.newMessageStartIndex).toBe(0)
    expect(step1!.trigger?.earlierMessageCount).toBe(0)
    expect(step1!.trigger?.triggerMessageIndices).toEqual([0])
    expect(step1!.trigger?.wrappers).toContain('attachments_manifest')
    expect(step1!.trigger?.wrappers).toContain('inline_file')
    expect(step1!.trigger?.wrappers).toContain('quote')
    expect(step1!.trigger?.userTextPreview).toContain('TRIGGER_TOOL_LOOP')

    // Step 2 has the tool result visible in transcript and final assistant text
    const parsed2 = parseExchangeForInspector(step2!)
    expect(parsed2.transcriptToolResults.length).toBeGreaterThanOrEqual(1)
    expect(parsed2.response.textBlocks[0]?.text).toContain('Tool loop finished cleanly')
    expect(parsed2.response.stopReason).toBe('stop')
    expect(step2!.trigger?.kind).toBe('tool_result')
    expect(step2!.trigger?.derivation).toBe('previous_exchange')
    expect(step2!.trigger?.newMessageStartIndex).toBe(2)
    expect(step2!.trigger?.earlierMessageCount).toBe(2)
    expect(step2!.trigger?.toolResults?.map((t) => t.toolName)).toContain('list_rules')

    // Verify image_description helper call captured with source = 'image_description' & elided image
    const imgExSummary = afterTurn1.find((e) => e.source === 'image_description')
    expect(imgExSummary).toBeDefined()
    const imgExDetail = await manager.api.getAiExchange(imgExSummary!.id)
    expect(imgExDetail).not.toBeNull()
    expect(imgExDetail!.trigger?.kind).toBe('image_description')
    expect(imgExDetail!.httpHeaders?.attempts).toHaveLength(imgExDetail!.httpStatuses.length)
    expect(imgExDetail!.trigger?.triggerMessageIndices).toEqual([])
    expect(imgExDetail!.trigger?.noMessageNote).toContain('No user chat prompt')
    expect(imgExDetail!.trigger?.preview).toContain('sample.png')
    expect(JSON.stringify(imgExDetail!.canonicalContext)).not.toContain(TINY_PNG_BASE64)
    expect(JSON.stringify(imgExDetail!.canonicalContext)).toContain('sample.png')
    expect(JSON.stringify(imgExDetail!.canonicalContext)).toContain('"type":"image_elided"')

    // Verify activity log recorded lightweight entries referencing aiExchangeId (no raw payloads)
    const botActEntries = activityLog('bot', bot.id)
    expect(botActEntries.some((e) => e.aiExchangeId === chatExchanges[0].id)).toBe(true)
    expect(botActEntries.some((e) => e.aiExchangeId === chatExchanges[1].id)).toBe(true)
    expect(botActEntries.some((e) => e.aiExchangeId === imgExSummary!.id)).toBe(true)
    for (const entry of botActEntries) {
      expect('providerPayload' in entry).toBe(false)
      expect('canonicalContext' in entry).toBe(false)
    }

    // 2. Manual compaction captured with source = 'compaction'
    await manager.api.compact(bot.id, 'Focus on architecture.')
    const afterCompact = await manager.api.listAiExchanges(bot.id)
    const compactSummary = afterCompact.find((e) => e.source === 'compaction')
    expect(compactSummary).toBeDefined()
    const compactDetail = await manager.api.getAiExchange(compactSummary!.id)
    expect(compactDetail).not.toBeNull()
    expect(compactDetail!.trigger?.kind).toBe('compaction')
    expect(compactDetail!.httpHeaders?.attempts).toHaveLength(compactDetail!.httpStatuses.length)
    expect(compactDetail!.trigger?.triggerMessageIndices).toEqual([])
    expect(compactDetail!.trigger?.noMessageNote).toContain('No user chat prompt')
    expect(compactDetail!.trigger?.preview).toContain('Focus on architecture.')
    expect(JSON.stringify(compactDetail!.canonicalContext)).toContain('Focus on architecture.')
    expect(JSON.stringify(compactDetail!.response)).toContain('Summarized bot turn.')

    // 3. Disabling recordAiExchanges suppresses new captures while preserving existing rows; re-enabling resumes
    const countBeforeDisable = afterCompact.length
    manager.syncBotsSettings({ ...DEFAULT_BOTS_SETTINGS, proactiveIdleCompact: false, recordAiExchanges: false })
    const sDisabled = waitSettled()
    await manager.api.prompt(bot.id, 'Turn while recording disabled')
    await sDisabled
    const afterDisabled = await manager.api.listAiExchanges(bot.id)
    expect(afterDisabled).toHaveLength(countBeforeDisable)

    // Re-enable -> captures resume
    manager.syncBotsSettings({ ...DEFAULT_BOTS_SETTINGS, proactiveIdleCompact: false, recordAiExchanges: true })
    const sResumed = waitSettled()
    await manager.api.prompt(bot.id, 'Turn after re-enabling recording')
    await sResumed
    const afterResumed = await manager.api.listAiExchanges(bot.id)
    expect(afterResumed.length).toBeGreaterThan(countBeforeDisable)

    // 4. Non-bot backend.complete() and createChatSession() without traceSink do NOT record
    const beforeNonBot = (await manager.api.listAiExchanges()).length
    await backend.complete({ system: 'Commit helper', prompt: 'Summarize diff' })
    const nonBotSession = await backend.createChatSession({
      cwd: dataDir,
      beforeToolCall: async () => undefined,
    })
    closeables.push(() => nonBotSession.dispose())
    await nonBotSession.prompt('Agent chat message')
    expect((await manager.api.listAiExchanges()).length).toBe(beforeNonBot)
  }, 20_000)

  it('captures multi-attempt retry HTTP statuses on one exchange, handles throwing trace sinks without failing runs, and supports continuation transports', async () => {
    const dir = await makeTempDir()
    let attemptCount = 0
    const server = await startStandInOpenAi(() => {
      attemptCount++
      if (attemptCount === 1) {
        return { status: 500, headers: { 'x-secret': 'never-stored' } }
      }
      return { text: 'Succeeded on attempt 2' }
    })

    const aiSettings = makeAiSettings(server.url)
    const backend = createPiBackend({
      agentDir: () => path.join(dir, 'agent-runtime'),
      initialSettings: aiSettings,
    })

    const captured: unknown[] = []
    const session = await backend.createChatSession({
      cwd: dir,
      beforeToolCall: async () => undefined,
      traceSink: {
        recordExchange(rec) {
          captured.push(rec)
        },
      },
    })
    closeables.push(() => session.dispose())

    await session.prompt('Trigger retry')
    expect(attemptCount).toBeGreaterThanOrEqual(2)
    expect(captured).toHaveLength(1)
    const rec = captured[0] as {
      status: string
      httpStatuses: Array<{ attempt: number; status: number | null }>
      canonicalContext: unknown
      providerPayload: unknown
    }
    expect(rec.status).toBe('ok')
    expect(rec.httpStatuses.map((h) => h.status)).toEqual([500, 200])
    expect(JSON.stringify(rec)).not.toContain('never-stored')

    // Throwing traceSink must NEVER fail a bot run!
    const resilientSession = await backend.createChatSession({
      cwd: dir,
      beforeToolCall: async () => undefined,
      traceSink: {
        recordExchange() {
          throw new Error('Disk full in trace sink!')
        },
      },
    })
    closeables.push(() => resilientSession.dispose())
    await expect(resilientSession.prompt('Must still succeed')).resolves.toBeUndefined()

    // Helper describeImageAttachment with direct traceSink
    const imgFile = path.join(dir, 'icon.png')
    await fs.writeFile(imgFile, TINY_PNG_BYTES)
    const helperCaptures: unknown[] = []
    const descRes = await describeImageAttachment(
      { storedPath: imgFile, originalName: 'icon.png', mimeType: 'image/png' },
      {
        backend,
        traceSink: {
          recordExchange(r) {
            helperCaptures.push(r)
          },
        },
      },
    )
    expect(descRes.status).toBe('done')
    expect(helperCaptures).toHaveLength(1)
    expect((helperCaptures[0] as { source: string }).source).toBe('image_description')
  })

  it('preserves canonical full context when provider payload is an incremental continuation transport', () => {
    const detail: BotAiExchangeDetail = {
      id: 'ex-continuation',
      botId: 'bot-cont',
      botName: 'Cont Bot',
      sessionId: 'bot-cont',
      source: 'chat',
      provider: 'openai',
      model: 'gpt-5',
      api: 'openai-responses',
      reasoningLevel: 'high',
      status: 'ok',
      createdAt: 1_750_000_000_000,
      completedAt: 1_750_000_001_200,
      durationMs: 1200,
      httpStatuses: [{ attempt: 1, status: 200, at: 1_750_000_000_900 }],
      error: null,
      messageCount: 3,
      toolCount: 1,
      requestChars: 500,
      responseChars: 60,
      requestEstTokens: 125,
      responseEstTokens: 15,
      // Provider sent ONLY continuation delta with previous_response_id
      providerPayload: {
        model: 'gpt-5',
        previous_response_id: 'resp_prev_123',
        input: [{ role: 'user', content: 'Turn 2 delta only' }],
      },
      // Canonical context still holds the full system prompt, AGENTS.md, tools, and earlier turns
      canonicalContext: {
        messages: [
          {
            role: 'system',
            content: '',
            sections: {
              preamble: 'Base harness prompt.',
              project_context:
                '<project_context>\n<project_instructions path="/bots/bot-cont/AGENTS.md">\n# Bot\n\n## About\nFull about text.\n\n## Rules\n- Keep answers crisp.\n</project_instructions>\n</project_context>',
              bot_persona: '<bot_persona>\n## Active turn: replying to a bot-origin message\n</bot_persona>',
            },
            toolsAdded: [
              {
                name: 'bot_search_history',
                description: 'Search earlier messages',
                parameters: { type: 'object', properties: { query: { type: 'string' } } },
              },
            ],
            timestamp: 1,
          },
          { role: 'user', content: 'Earlier turn 1 question', timestamp: 2 },
          { role: 'assistant', content: [{ type: 'text', text: 'Earlier turn 1 answer' }], timestamp: 3 },
          { role: 'user', content: 'Turn 2 delta only', timestamp: 4 },
        ],
      },
      response: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Full continuation reply' }],
        stopReason: 'stop',
        responseId: 'resp_next_456',
      },
    }

    const parsed = parseExchangeForInspector(detail)
    expect(parsed.requestSource).toBe('canonical')
    expect(parsed.systemSections.some((s) => s.title === 'AGENTS.md' && s.text.includes('Full about text.'))).toBe(true)
    expect(parsed.systemSections.some((s) => s.group === 'persona_origin')).toBe(true)
    expect(parsed.tools.map((t) => t.name)).toEqual(['bot_search_history'])
    expect(parsed.messages).toHaveLength(3)
    expect(parsed.messages[0].rawText).toContain('Earlier turn 1 question')
    expect(parsed.messages[2].rawText).toContain('Turn 2 delta only')
  })

  it('parses <turn-instructions> as a dedicated user prompt addition without polluting user text or trigger previews', () => {
    const wrapped = [
      '<turn-instructions>',
      '## Active turn: replying to a bot-origin message',
      'Before this turn can settle, you MUST call `respond_to_message`.',
      '',
      '## Stale loaded skills (informational)',
      '- Skill "deploy" (library:4) changed since you loaded it.',
      '</turn-instructions>',
      '',
      '[Message from bot "Lead" (id: bot-lead, message #42, hop 1/5):]',
      '',
      'Please summarize the latest release.',
    ].join('\n')

    const parts = parseUserPromptAdditions(wrapped, 'm0')
    expect(parts.map((p) => p.kind)).toEqual(['turn_instructions', 'origin', 'user_text'])
    expect(parts[0].label).toBe('Turn instructions')
    expect(parts[0].text).toContain('## Stale loaded skills (informational)')
    expect(parts[1].text).toBe('[Message from bot "Lead" (id: bot-lead, message #42, hop 1/5):]')
    expect(parts[2].text).toBe('Please summarize the latest release.')

    const detail: BotAiExchangeDetail = {
      id: 'ex-turn-instructions',
      botId: 'bot-worker',
      botName: 'Worker',
      sessionId: 'bot-worker',
      source: 'chat',
      provider: 'openai',
      model: 'gpt-test',
      api: 'openai-responses',
      reasoningLevel: null,
      status: 'ok',
      createdAt: 1000,
      completedAt: 1100,
      durationMs: 100,
      httpStatuses: [{ attempt: 1, status: 200, at: 1050 }],
      error: null,
      messageCount: 1,
      toolCount: 0,
      requestChars: wrapped.length,
      responseChars: 20,
      requestEstTokens: 80,
      responseEstTokens: 5,
      canonicalContext: {
        messages: [
          { role: 'system', content: 'Base system prompt', timestamp: 1 },
          { role: 'user', content: wrapped, timestamp: 2 },
        ],
      },
      providerPayload: null,
      response: { role: 'assistant', content: [{ type: 'text', text: 'Done' }], stopReason: 'stop' },
    }

    const parsed = parseExchangeForInspector(detail)
    expect(parsed.trigger.kind).toBe('bot')
    expect(parsed.trigger.originLabel).toBe('Bot: Lead')
    expect(parsed.trigger.wrappers).toEqual(['turn_instructions', 'origin'])
    expect(parsed.trigger.preview).toBe('Please summarize the latest release.')
  })

  it('degrades silently when bots.sqlite is unavailable/corrupt without throwing', async () => {
    const dataDir = await makeTempDir()
    // Put a future-version database in place to trigger degraded mode
    const dbPath = path.join(dataDir, 'bots.sqlite')
    const raw = openSqliteConnection(dbPath)
    raw.exec('PRAGMA user_version = 999;')
    raw.close()

    const backend = createPiBackend({
      agentDir: () => path.join(dataDir, 'agent-runtime'),
    })
    const manager = createBotsApi({
      backend,
      dataDir: () => dataDir,
    })
    closeables.push(() => manager.shutdown())

    expect(await manager.api.getAiExchange('nonexistent')).toBeNull()
    expect(await manager.api.listAiExchanges()).toEqual([])
    expect(manager.listPersistedAiExchangeSummaries()).toEqual([])
    expect(manager.clearPersistedAiExchanges()).toBe(0)
  })
})

describe('Bot AI exchange inspector UI and activity summary rendering', () => {
  const sampleDetail: BotAiExchangeDetail = {
    id: 'ex-ui-1',
    botId: 'bot-ui',
    botName: 'Architect Bot',
    sessionId: 'bot-ui',
    source: 'chat',
    provider: 'anthropic',
    model: 'claude-sonnet-4',
    api: 'anthropic-messages',
    reasoningLevel: 'high',
    status: 'ok',
    createdAt: 1_750_000_000_000,
    completedAt: 1_750_000_001_540,
    durationMs: 1540,
    httpStatuses: [
      { attempt: 1, status: 529, at: 1_750_000_000_400, error: 'overloaded' },
      { attempt: 2, status: 200, at: 1_750_000_001_400 },
    ],
    error: null,
    messageCount: 3,
    toolCount: 1,
    requestChars: 1240,
    responseChars: 420,
    requestEstTokens: 310,
    responseEstTokens: 105,
    canonicalContext: {
      messages: [
        {
          role: 'system',
          content: '',
          sections: {
            preamble: 'You are an expert assistant.',
            project_context:
              '<project_context>\n<project_instructions path="/profile/bots/bot-ui/AGENTS.md">\n## About\nArchitecture specialist.\n\n## Rules\n- Prefer small modules.\n</project_instructions>\n</project_context>',
            bot_persona: '<bot_persona>\n## Active turn: system notification\n</bot_persona>',
            rules: 'Be concise.',
          },
          toolsAdded: [
            {
              name: 'git_status',
              description: 'Inspect git working tree status',
              parameters: { type: 'object', properties: { repoPath: { type: 'string' } }, required: ['repoPath'] },
            },
          ],
          timestamp: 1,
        },
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: '<attachments-manifest>\n- <attachment id="a1" name="arch.png" kind="image" mime="image/png" size="68">hint</attachment>\n</attachments-manifest>\n[Replying to earlier message from the user (id: 7):]\n> Prior note\n\nInspect SEARCH_NEEDLE carefully.',
            },
            {
              type: 'image_elided',
              mimeType: 'image/png',
              bytes: 68,
              sha256: TINY_PNG_SHA256,
              label: 'arch.png',
            },
          ],
          timestamp: 2,
        },
        {
          role: 'toolResult',
          toolName: 'git_status',
          toolCallId: 'tc-1',
          content: [{ type: 'text', text: 'On branch main, clean working tree.' }],
          timestamp: 3,
        },
      ],
    },
    providerPayload: {
      model: 'claude-sonnet-4',
      system: 'Exact provider system string with SEARCH_NEEDLE',
      messages: [{ role: 'user', content: 'Inspect SEARCH_NEEDLE carefully.' }],
    },
    response: {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'Reasoning over SEARCH_NEEDLE and git status.' },
        { type: 'text', text: 'Here is the complete untruncated architectural answer.' },
        { type: 'toolCall', id: 'tc-2', name: 'git_status', arguments: { repoPath: '/repos/opengit' } },
      ],
      usage: { input: 310, output: 105, cacheRead: 120, totalTokens: 415, cost: { total: 0.002345 } },
      stopReason: 'toolUse',
      responseModel: 'claude-sonnet-4-20250514',
      responseId: 'msg_01XYZ',
    },
  }

  it('formats activity entry summaries and downloadable JSON cleanly', () => {
    expect(formatAiExchangeActivityLabel('ok')).toBe('AI request')
    expect(formatAiExchangeActivityLabel('error')).toBe('AI request failed')
    expect(formatAiExchangeActivityLabel('aborted')).toBe('AI request aborted')

    const detailLine = formatAiExchangeActivityDetail(sampleDetail)
    expect(detailLine).toContain('Architect Bot')
    expect(detailLine).toContain('Chat')
    expect(detailLine).toContain('anthropic/claude-sonnet-4')
    expect(detailLine).toContain('2 attempts (529 → 200)')
    expect(detailLine).toContain('in ~310 tok / out ~105 tok')

    const entry = aiExchangeSummaryToActivityEntry(sampleDetail, -99)
    expect(entry.aiExchangeId).toBe('ex-ui-1')
    expect(entry.scope).toBe('bot')
    expect(entry.botId).toBe('bot-ui')

    const json = buildExchangeDownloadJson(sampleDetail)
    expect(json).toContain('Exact provider system string with SEARCH_NEEDLE')
    expect(json).toContain('Here is the complete untruncated architectural answer.')
    expect(exchangeDownloadFilename(sampleDetail)).toMatch(/^bot-ai-exchange-bot-ui-chat-.*\.json$/)
  })

  it('renders legacy, unavailable, and captured HTTP header diagnostics with sanitized downloads', () => {
    const legacyHtml = renderToStaticMarkup(createElement(BotAiExchangeInspectorContent, { detail: sampleDetail }))
    expect(legacyHtml).toContain('data-state="legacy"')
    expect(legacyHtml).toContain('Not captured (legacy exchange)')

    const unavailableHtml = renderToStaticMarkup(
      createElement(BotAiExchangeInspectorContent, {
        detail: { ...sampleDetail, httpHeaders: { version: 1, attempts: [], unavailable: true } },
      }),
    )
    expect(unavailableHtml).toContain('data-state="unavailable"')
    expect(unavailableHtml).toContain('Unavailable for this transport')

    const capturedDetail: BotAiExchangeDetail = {
      ...sampleDetail,
      httpHeaders: {
        version: 1,
        attempts: [
          {
            attempt: 1,
            requestHeaders: { 'x-session-id': 'session-1' },
            responseHeaders: { 'x-request-id': 'request-1' },
            transport: 'fetch',
          },
        ],
      },
    }
    const capturedHtml = renderToStaticMarkup(createElement(BotAiExchangeInspectorContent, { detail: capturedDetail }))
    expect(capturedHtml).toContain('data-state="captured"')
    expect(capturedHtml).toContain('x-session-id')
    expect(capturedHtml).toContain('x-request-id')
    expect(capturedHtml).toContain('Copy HTTP headers')
    expect(capturedHtml).not.toContain('og-ai-inspector__http-attempt')
    expect(capturedHtml).not.toContain('style=')

    const overviewIndex = capturedHtml.indexOf('data-testid="ai-inspector-overview"')
    const triggerIndex = capturedHtml.indexOf('data-testid="ai-inspector-triggered-by"')
    const bodyIndex = capturedHtml.indexOf('data-testid="ai-inspector-body"')
    const headerIndex = capturedHtml.indexOf('data-testid="ai-inspector-http-headers"')
    expect(overviewIndex).toBeLessThan(triggerIndex)
    expect(triggerIndex).toBeLessThan(bodyIndex)
    expect(bodyIndex).toBeLessThan(headerIndex)

    const searchedHeadersHtml = renderToStaticMarkup(
      createElement(BotAiExchangeInspectorContent, {
        detail: capturedDetail,
        initialSearch: 'session-1',
      }),
    )
    expect(searchedHeadersHtml).toContain('<mark class="og-ai-inspector__mark">session-1</mark>')

    const download = buildExchangeDownloadJson(capturedDetail)
    expect(download).toContain('"httpHeaders"')
    expect(download).toContain('session-1')
    expect(download).toContain('request-1')
  })

  it('renders structured Request view, Response view, Raw JSON view, and search highlighting', () => {
    const requestHtml = renderToStaticMarkup(
      createElement(BotAiExchangeInspectorContent, {
        detail: sampleDetail,
        initialTab: 'request',
      }),
    )
    expect(requestHtml).toContain('Architect Bot')
    expect(requestHtml).toContain('anthropic/claude-sonnet-4')
    expect(requestHtml).toContain('#1: 529 (overloaded), #2: 200')
    expect(requestHtml).toContain('AGENTS.md')
    expect(requestHtml).toContain('Architecture specialist.')
    expect(requestHtml).toContain('Persona &amp; origin additions')
    expect(requestHtml).toContain('Rules &amp; skills guidance')
    expect(requestHtml).toContain('git_status')
    expect(requestHtml).toContain('Attachments manifest')
    expect(requestHtml).toContain('Quoted message')
    expect(requestHtml).toContain('Image elided')
    expect(requestHtml).toContain('arch.png')

    const searchedHtml = renderToStaticMarkup(
      createElement(BotAiExchangeInspectorContent, {
        detail: sampleDetail,
        initialTab: 'request',
        initialSearch: 'SEARCH_NEEDLE',
      }),
    )
    expect(searchedHtml).toContain('<mark class="og-ai-inspector__mark">SEARCH_NEEDLE</mark>')
    expect(searchedHtml).toContain('1 match')

    const responseHtml = renderToStaticMarkup(
      createElement(BotAiExchangeInspectorContent, {
        detail: sampleDetail,
        initialTab: 'response',
      }),
    )
    expect(responseHtml).toContain('Reasoning over SEARCH_NEEDLE')
    expect(responseHtml).toContain('Here is the complete untruncated architectural answer.')
    expect(responseHtml).toContain('/repos/opengit')
    expect(responseHtml).toContain('On branch main, clean working tree.')
    expect(responseHtml).toContain('toolUse')
    expect(responseHtml).toContain('msg_01XYZ')
    expect(responseHtml).toContain('Cache read: 120')

    const rawHtml = renderToStaticMarkup(
      createElement(BotAiExchangeInspectorContent, {
        detail: sampleDetail,
        initialTab: 'raw',
      }),
    )
    expect(rawHtml).toContain('Exact provider request payload (before_provider_request)')
    expect(rawHtml).toContain('Canonical full request context (context_with_system)')
    expect(rawHtml).toContain('Exact provider system string with SEARCH_NEEDLE')
    expect(rawHtml).toContain('claude-sonnet-4-20250514')
  })

  it('derives trigger and delta metadata across user prompt, multi-tool continuation, system/bot wakes, queued/steered prompts, compaction boundary, helper calls, new sessions, and legacy fallbacks', () => {
    const msg = (raw: Record<string, unknown>[]) =>
      parseExchangeMessages({ canonicalContext: { messages: raw }, providerPayload: null })

    // 1. New session user prompt with wrappers
    const newSessionMsgs = msg([
      {
        role: 'user',
        content:
          '<attachments-manifest>\n- <attachment id="a1" name="spec.md" kind="text" mime="text/markdown" size="42"></attachment>\n</attachments-manifest>\n[Replying to earlier message from the user (id: 3):]\n> Prior context\n\nPlease review the spec.',
      },
    ])
    const tNew = deriveBotAiExchangeTrigger({ source: 'chat', messages: newSessionMsgs, previousMessages: null })
    expect(tNew.kind).toBe('user')
    expect(tNew.label).toBe('User prompt')
    expect(tNew.isNewSession).toBe(true)
    expect(tNew.newMessageStartIndex).toBe(0)
    expect(tNew.newMessageCount).toBe(1)
    expect(tNew.earlierMessageCount).toBe(0)
    expect(tNew.triggerMessageIndices).toEqual([0])
    expect(tNew.wrappers).toEqual(['attachments_manifest', 'quote'])
    expect(tNew.userTextPreview).toBe('Please review the spec.')

    // 2. Tool continuation with multiple tool results (including one error)
    const toolContMsgs = msg([
      { role: 'user', content: 'Check status and rules.' },
      {
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'tc-a', name: 'git_status', arguments: {} },
          { type: 'toolCall', id: 'tc-b', name: 'list_rules', arguments: {} },
        ],
      },
      { role: 'toolResult', toolName: 'git_status', toolCallId: 'tc-a', content: [{ type: 'text', text: 'clean' }] },
      {
        role: 'toolResult',
        toolName: 'list_rules',
        toolCallId: 'tc-b',
        isError: true,
        content: [{ type: 'text', text: 'timeout' }],
      },
    ])
    const prevSingleUser = msg([{ role: 'user', content: 'Check status and rules.' }])
    const tTools = deriveBotAiExchangeTrigger({
      source: 'chat',
      messages: toolContMsgs,
      previousMessages: prevSingleUser,
    })
    expect(tTools.kind).toBe('tool_result')
    expect(tTools.label).toBe('Tool continuation (2 results)')
    expect(tTools.derivation).toBe('previous_exchange')
    expect(tTools.newMessageStartIndex).toBe(2)
    expect(tTools.newMessageCount).toBe(2)
    expect(tTools.earlierMessageCount).toBe(2)
    expect(tTools.triggerMessageIndices).toEqual([2, 3])
    expect(tTools.toolResults).toEqual([
      { messageIndex: 2, toolName: 'git_status', toolCallId: 'tc-a' },
      { messageIndex: 3, toolName: 'list_rules', toolCallId: 'tc-b', isError: true },
    ])
    expect(tTools.preview).toContain('git_status')
    expect(tTools.preview).toContain('list_rules (error)')

    // 3. System-origin wakes: routine, background job, sub-bot settle, and bot-to-bot message
    const routineMsgs = msg([
      { role: 'user', content: 'Earlier chat' },
      { role: 'assistant', content: [{ type: 'text', text: 'Done' }] },
      {
        role: 'user',
        content:
          'Routine: Morning triage (id: r-1)\nRun: run-1 (attempt 1 of 3)\nSchedule: Every day at 9:00\nScheduled for: 2026-12-27 09:00 UTC\n\nInstructions:\nSummarize open pull requests.\n\nWhen you finish, call `complete_routine`.',
      },
    ])
    const tRoutine = deriveBotAiExchangeTrigger({
      source: 'chat',
      messages: routineMsgs,
      previousMessages: routineMsgs.slice(0, 1),
    })
    expect(tRoutine.kind).toBe('system')
    expect(tRoutine.originKind).toBe('routine')
    expect(tRoutine.originLabel).toBe('Routine: Morning triage')
    expect(tRoutine.label).toBe('Routine wake')
    expect(tRoutine.preview).toContain('Morning triage')
    expect(tRoutine.preview).toContain('Summarize open pull requests.')
    expect(tRoutine.wrappers).toContain('origin')
    expect(tRoutine.newMessageStartIndex).toBe(2)

    // Updated routine prompt format with Current time, Cron, Next scheduled run, and provisional Note:
    const routineV2Msgs = msg([
      {
        role: 'user',
        content: [
          'Routine: Morning triage (id: r-1)',
          'Run: run-2 (attempt 1 of 3)',
          'Current time: 27 Dec 2026, 09:00 (Europe/London)',
          'Schedule: Every day at 09:00 (Europe/London)',
          'Cron: 0 9 * * *',
          'Scheduled for: 27 Dec 2026, 09:00 (Europe/London)',
          'Next scheduled run: 28 Dec 2026, 09:00 (Europe/London) (provisional)',
          '',
          'Instructions:',
          'Summarize open pull requests.',
          '',
          'Note: Next scheduled run is provisional and may change if this routine is updated, paused, retried, or skipped. If you need to change future schedules, call `update_routine` or `create_routine` before `complete_routine`; call `get_routine` or `list_routines` to confirm authoritative state.',
          'When you finish (after scheduling any next run if needed), call `complete_routine` with `routineId: "r-1"`, `runId: "run-2"`, and `outcome: "success"` or `"failed"`.',
        ].join('\n'),
      },
    ])
    const tRoutineV2 = deriveBotAiExchangeTrigger({
      source: 'chat',
      messages: routineV2Msgs,
    })
    expect(tRoutineV2.kind).toBe('system')
    expect(tRoutineV2.originKind).toBe('routine')
    expect(tRoutineV2.originLabel).toBe('Routine: Morning triage')
    expect(tRoutineV2.label).toBe('Routine wake')
    expect(tRoutineV2.preview).toBe('Routine: Morning triage — Summarize open pull requests.')
    expect(tRoutineV2.preview).not.toContain('Note:')
    expect(tRoutineV2.preview).not.toContain('provisional')
    expect(tRoutineV2.wrappers).toContain('origin')

    // Manual (on-demand) routine prompt format without Note: block parses instructions cleanly
    const routineManualMsgs = msg([
      {
        role: 'user',
        content: [
          'Routine: Release preflight (id: r-manual)',
          'Run: run-m1 (attempt 1 of 1)',
          'Current time: 27 Dec 2026, 10:00 (Europe/London)',
          'Schedule: Manual (run on demand)',
          'Scheduled for: 27 Dec 2026, 10:00 (Europe/London) [manual run]',
          'Next scheduled run: none (manual)',
          'Trigger: manual run requested (on-demand routine; single attempt, no automatic retry).',
          '',
          'Instructions:',
          'Run release smoke checks.',
          '',
          'When you finish, call `complete_routine` with `routineId: "r-manual"`, `runId: "run-m1"`, and `outcome: "success"` or `"failed"` (plus optional `summary` and `error`).',
        ].join('\n'),
      },
    ])
    const tRoutineManual = deriveBotAiExchangeTrigger({
      source: 'chat',
      messages: routineManualMsgs,
    })
    expect(tRoutineManual.kind).toBe('system')
    expect(tRoutineManual.originKind).toBe('routine')
    expect(tRoutineManual.originLabel).toBe('Routine: Release preflight')
    expect(tRoutineManual.preview).toBe('Routine: Release preflight — Run release smoke checks.')
    expect(tRoutineManual.preview).not.toContain('complete_routine')

    const bgJobMsgs = msg([
      { role: 'user', content: '[System message (Background job):]\n\nBuild finished with exit code 0.' },
    ])
    const tBgJob = deriveBotAiExchangeTrigger({ source: 'chat', messages: bgJobMsgs })
    expect(tBgJob.kind).toBe('system')
    expect(tBgJob.originKind).toBe('background-job')
    expect(tBgJob.originLabel).toBe('Background job')
    expect(tBgJob.label).toBe('Background job wake')
    expect(tBgJob.userTextPreview).toBe('Build finished with exit code 0.')

    const subBotMsgs = msg([
      { role: 'user', content: '[System message (Sub-bot Research Worker):]\n\nChild bot finished with summary.' },
    ])
    const tSubBot = deriveBotAiExchangeTrigger({ source: 'chat', messages: subBotMsgs })
    expect(tSubBot.kind).toBe('system')
    expect(tSubBot.originKind).toBe('sub-bot-settle')
    expect(tSubBot.originLabel).toBe('Sub-bot Research Worker')
    expect(tSubBot.label).toBe('Sub-bot settle wake')

    const teamSettleMsgs = msg([
      {
        role: 'user',
        content:
          '[System message (Team · Research Worker) — team bot-owner seq 9:]\n\nTeam update (team bot-owner, seq #9): team member "Research Worker" (bot-sub) finished its turn. Call read_team to read the bot.turn.settled event and catch up on team activity.',
      },
    ])
    const tTeamSettle = deriveBotAiExchangeTrigger({ source: 'chat', messages: teamSettleMsgs })
    expect(tTeamSettle.kind).toBe('system')
    expect(tTeamSettle.originKind).toBe('team-settle')
    expect(tTeamSettle.originLabel).toBe('Team · Research Worker')
    expect(tTeamSettle.label).toBe('Team settle wake')

    // Legacy pre-v33 channel-settle wrapper remains readable and normalizes to team-settle
    const chSettleMsgs = msg([
      {
        role: 'user',
        content:
          '[System message (Channel · Research Worker) — channel bot-owner seq 9:]\n\nChannel update (channel bot-owner, seq #9): sub-bot "Research Worker" (bot-sub) finished its turn. Call read_channel to read the bot.turn.settled event and catch up on channel activity.',
      },
    ])
    const tChSettle = deriveBotAiExchangeTrigger({ source: 'chat', messages: chSettleMsgs })
    expect(tChSettle.kind).toBe('system')
    expect(tChSettle.originKind).toBe('team-settle')
    expect(tChSettle.originLabel).toBe('Channel · Research Worker')
    expect(tChSettle.label).toBe('Team settle wake')

    const botMsgs = msg([
      { role: 'user', content: '[Message from bot "Reviewer Bot" (id: bot-rev, hop 1/5):]\n\nPlease inspect PR #42.' },
    ])
    const tBot = deriveBotAiExchangeTrigger({ source: 'chat', messages: botMsgs })
    expect(tBot.kind).toBe('bot')
    expect(tBot.originKind).toBe('bot')
    expect(tBot.originLabel).toBe('Bot: Reviewer Bot')
    expect(tBot.label).toBe('Bot message')
    expect(tBot.userTextPreview).toBe('Please inspect PR #42.')

    // 4. Steered prompt arriving alongside tool result, and queued prompt after failed exchange
    const steeredMsgs = msg([
      { role: 'user', content: 'Initial request' },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'tc-1', name: 'list_rules', arguments: {} }] },
      { role: 'toolResult', toolName: 'list_rules', toolCallId: 'tc-1', content: [{ type: 'text', text: 'ok' }] },
      { role: 'user', content: 'Actually focus only on security rules.' },
    ])
    const tSteer = deriveBotAiExchangeTrigger({
      source: 'chat',
      messages: steeredMsgs,
      previousMessages: steeredMsgs.slice(0, 1),
    })
    expect(tSteer.kind).toBe('user')
    expect(tSteer.steered).toBe(true)
    expect(tSteer.label).toBe('Steered user prompt + tool result')
    expect(tSteer.newMessageStartIndex).toBe(2)
    expect(tSteer.newMessageCount).toBe(2)
    expect(tSteer.triggerMessageIndices).toEqual([2, 3])
    expect(tSteer.toolResults).toHaveLength(1)
    expect(tSteer.userTextPreview).toBe('Actually focus only on security rules.')

    // Queued follow-up after an earlier failed exchange with no assistant reply
    const queuedAfterFailPrev = msg([{ role: 'user', content: 'First prompt that timed out' }])
    const queuedAfterFailCurr = msg([
      { role: 'user', content: 'First prompt that timed out' },
      { role: 'user', content: 'Queued follow-up prompt' },
    ])
    const tQueued = deriveBotAiExchangeTrigger({
      source: 'chat',
      messages: queuedAfterFailCurr,
      previousMessages: queuedAfterFailPrev,
    })
    expect(tQueued.derivation).toBe('previous_exchange')
    expect(tQueued.newMessageStartIndex).toBe(1)
    expect(tQueued.earlierMessageCount).toBe(1)
    expect(tQueued.triggerMessageIndices).toEqual([1])
    expect(tQueued.userTextPreview).toBe('Queued follow-up prompt')

    // 5. Compaction boundary & compactionSummary text parsing (fixes 0-chars compactionSummary bug)
    const compactedMsgs = msg([
      {
        role: 'compactionSummary',
        summary: '## Goal\nMigrate AI inspector.\n\n## Critical Context\n- Preserved key facts.',
        tokensBefore: 128_400,
        timestamp: 100,
      },
      { role: 'user', content: 'Kept recent question' },
      { role: 'assistant', content: [{ type: 'text', text: 'Kept recent answer' }] },
      { role: 'user', content: 'Post-compaction prompt' },
    ])
    expect(compactedMsgs[0].role).toBe('compactionSummary')
    expect(compactedMsgs[0].totalChars).toBeGreaterThan(0)
    expect(compactedMsgs[0].rawText).toContain('Preserved key facts.')
    expect(compactedMsgs[0].tokensBefore).toBe(128_400)

    const tCompacted = deriveBotAiExchangeTrigger({
      source: 'chat',
      messages: compactedMsgs,
      previousMessages: msg([{ role: 'user', content: 'Old pre-compaction message' }]),
    })
    expect(tCompacted.afterCompaction).toBe(true)
    expect(tCompacted.derivation).toBe('role_boundary')
    expect(tCompacted.newMessageStartIndex).toBe(3)
    expect(tCompacted.earlierMessageCount).toBe(3)
    expect(tCompacted.triggerMessageIndices).toEqual([3])
    expect(tCompacted.userTextPreview).toBe('Post-compaction prompt')

    // Compaction with 0 kept messages before the new user prompt
    const compactedZeroKept = msg([
      { role: 'compactionSummary', summary: 'Compacted summary only.', tokensBefore: 50_000 },
      { role: 'user', content: 'Fresh prompt after full compact' },
    ])
    const tCompactZero = deriveBotAiExchangeTrigger({ source: 'chat', messages: compactedZeroKept })
    expect(tCompactZero.afterCompaction).toBe(true)
    expect(tCompactZero.newMessageStartIndex).toBe(1)
    expect(tCompactZero.earlierMessageCount).toBe(1)
    expect(tCompactZero.triggerMessageIndices).toEqual([1])

    // 6. Helper sources: compaction and image_description
    const tCompactionHelper = deriveBotAiExchangeTrigger({
      source: 'compaction',
      messages: msg([{ role: 'user', content: '<conversation>...</conversation>\n\nAdditional focus: Keep DB notes.' }]),
    })
    expect(tCompactionHelper.kind).toBe('compaction')
    expect(tCompactionHelper.triggerMessageIndices).toEqual([])
    expect(tCompactionHelper.noMessageNote).toContain('No user chat prompt')
    expect(tCompactionHelper.preview).toContain('Keep DB notes.')

    const tImgHelper = deriveBotAiExchangeTrigger({
      source: 'image_description',
      messages: msg([{ role: 'user', content: [{ type: 'text', text: 'Describe image' }] }]),
      imageLabels: ['architecture.png'],
    })
    expect(tImgHelper.kind).toBe('image_description')
    expect(tImgHelper.triggerMessageIndices).toEqual([])
    expect(tImgHelper.noMessageNote).toContain('No user chat prompt')
    expect(tImgHelper.preview).toContain('architecture.png')

    // 7. Legacy exchange without stored trigger metadata gracefully falls back
    const legacyDetail: BotAiExchangeDetail = {
      ...sampleDetail,
      trigger: null,
      canonicalContext: {
        messages: [
          { role: 'user', content: 'Historical user prompt' },
          { role: 'assistant', content: [{ type: 'toolCall', id: 'tc-legacy', name: 'git_status', arguments: {} }] },
          { role: 'toolResult', toolName: 'git_status', toolCallId: 'tc-legacy', content: [{ type: 'text', text: 'clean' }] },
        ],
      },
    }
    const legacyParsed = parseExchangeForInspector(legacyDetail)
    expect(legacyParsed.trigger.kind).toBe('tool_result')
    expect(legacyParsed.trigger.derivation).toBe('role_boundary')
    expect(legacyParsed.trigger.newMessageStartIndex).toBe(2)
    expect(legacyParsed.trigger.earlierMessageCount).toBe(2)
    expect(resolveBotAiExchangeTrigger(legacyDetail, legacyParsed.messages).toolResults?.[0]?.toolName).toBe('git_status')
  })

  it('adds v39 HTTP diagnostics without changing legacy rows or summaries', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'bots.sqlite')
    const rawDb = openSqliteConnection(dbPath)
    configureSqliteConnection(rawDb)
    migrateDatabase(rawDb, {
      name: 'bots',
      filePath: dbPath,
      migrations: BOTS_MIGRATIONS.filter((migration) => migration.version <= 38),
      maxKnownVersion: 38,
    })
    rawDb
      .prepare(
        `INSERT INTO bots (id, name, created_at, updated_at, about, settings, greeted, unread)
         VALUES (?, ?, ?, ?, ?, '{}', 0, 0)`,
      )
      .run('bot-v38', 'V38 Bot', 1000, 1000, 'About')
    rawDb
      .prepare(
        `INSERT INTO bot_ai_exchanges (id, bot_id, source, status, created_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run('legacy-v38', 'bot-v38', 'chat', 'ok', 1000, 1000)
    rawDb.close()

    const db = openBotsDb(dbPath)
    closeables.push(() => db.close())
    expect(db.getSchemaVersion()).toBe(40)
    expect(db.getAiExchange('legacy-v38')?.httpHeaders).toBeNull()
    expect('httpHeaders' in db.listAiExchangeSummaries()[0]).toBe(false)

    db.insertAiExchange(
      prepareBotAiExchangeInsert({
        id: 'captured-v39',
        botId: 'bot-v38',
        botName: 'V38 Bot',
        source: 'chat',
        status: 'ok',
        createdAt: 2000,
        completedAt: 2000,
        httpStatuses: [{ attempt: 1, status: 200, at: 2000 }],
        httpHeaders: {
          version: 1,
          attempts: [
            {
              attempt: 1,
              requestHeaders: { 'X-Session-Id': 'session-1', Authorization: 'secret' },
              responseHeaders: { 'X-Request-Id': 'request-1', 'Set-Cookie': 'secret' },
              transport: 'fetch',
            },
          ],
        },
      }),
    )
    const captured = db.getAiExchange('captured-v39')
    expect(captured?.httpHeaders?.attempts[0]).toMatchObject({
      requestHeaders: { 'x-session-id': 'session-1' },
      responseHeaders: { 'x-request-id': 'request-1' },
    })
    expect(JSON.stringify(captured)).not.toContain('secret')
  })

  it('migrates bots.sqlite v20 to v21 preserving legacy rows with null trigger_json and persisting trigger metadata for new rows', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'bots.sqlite')

    // Build a real v20 database with a legacy bot_ai_exchanges row (no trigger_json column)
    const rawDb = openSqliteConnection(dbPath)
    configureSqliteConnection(rawDb)
    migrateDatabase(rawDb, {
      name: 'bots',
      filePath: dbPath,
      migrations: BOTS_MIGRATIONS.filter((m) => m.version <= 20),
      maxKnownVersion: 20,
    })
    rawDb
      .prepare(
        `INSERT INTO bots (id, name, created_at, updated_at, about, settings, greeted, unread)
         VALUES (?, ?, ?, ?, ?, '{}', 0, 0)`,
      )
      .run('bot-legacy', 'Legacy Bot', 1000, 1000, 'About')
    rawDb
      .prepare(
        `INSERT INTO bot_ai_exchanges (
          id, bot_id, bot_name, session_id, source, provider, model, api, reasoning_level,
          status, created_at, completed_at, duration_ms, http_statuses_json,
          canonical_context_json, provider_payload_json, response_json, error,
          message_count, tool_count, request_chars, response_chars, request_est_tokens, response_est_tokens
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'legacy-ex-1',
        'bot-legacy',
        'Legacy Bot',
        'sess-1',
        'chat',
        'openai',
        'gpt-5',
        'openai-completions',
        'medium',
        'ok',
        1_750_000_000_000,
        1_750_000_000_500,
        500,
        '[{"attempt":1,"status":200,"at":1750000000400}]',
        JSON.stringify({
          messages: [
            { role: 'user', content: 'Old turn 1' },
            { role: 'assistant', content: [{ type: 'text', text: 'Old reply 1' }] },
            { role: 'user', content: 'Legacy latest prompt' },
          ],
        }),
        null,
        JSON.stringify({ role: 'assistant', content: [{ type: 'text', text: 'Legacy answer' }] }),
        null,
        3,
        0,
        100,
        20,
        25,
        5,
      )
    rawDb.close()

    // Open with openBotsDb -> migrates v20 -> v21
    const db = openBotsDb(dbPath)
    closeables.push(() => db.close())
    expect(db.getSchemaVersion()).toBe(BOTS_SCHEMA_VERSION)

    // Legacy row has null persisted trigger, and inspector falls back cleanly
    const legacy = db.getAiExchange('legacy-ex-1')
    expect(legacy).not.toBeNull()
    expect(legacy!.trigger).toBeNull()
    const legacyParsed = parseExchangeForInspector(legacy!)
    expect(legacyParsed.trigger.kind).toBe('user')
    expect(legacyParsed.trigger.derivation).toBe('role_boundary')
    expect(legacyParsed.trigger.newMessageStartIndex).toBe(2)
    expect(legacyParsed.trigger.userTextPreview).toBe('Legacy latest prompt')

    // Latest chat context lookup respects session boundaries
    expect(db.getLatestChatAiExchangeContext('bot-legacy', 'sess-1')).not.toBeNull()
    expect(db.getLatestChatAiExchangeContext('bot-legacy', 'sess-new')).toBeNull()

    // Inserting a v21 exchange persists trigger_json and round-trips it cleanly
    const prevCtx = db.getLatestChatAiExchangeContext('bot-legacy', 'sess-1')
    const prepared = prepareBotAiExchangeInsert({
      id: 'v21-ex-2',
      botId: 'bot-legacy',
      botName: 'Legacy Bot',
      sessionId: 'sess-1',
      source: 'chat',
      status: 'ok',
      createdAt: 1_750_000_005_000,
      completedAt: 1_750_000_005_400,
      canonicalContext: {
        messages: [
          { role: 'user', content: 'Old turn 1' },
          { role: 'assistant', content: [{ type: 'text', text: 'Old reply 1' }] },
          { role: 'user', content: 'Legacy latest prompt' },
          { role: 'assistant', content: [{ type: 'text', text: 'Legacy answer' }] },
          { role: 'user', content: 'Brand new v21 turn' },
        ],
      },
      previousCanonicalContext: prevCtx?.canonicalContext,
      previousProviderPayload: prevCtx?.providerPayload,
    })
    db.insertAiExchange(prepared, { now: 1_750_000_006_000 })

    const loaded = db.getAiExchange('v21-ex-2')
    expect(loaded?.trigger?.kind).toBe('user')
    expect(loaded?.trigger?.derivation).toBe('previous_exchange')
    expect(loaded?.trigger?.newMessageStartIndex).toBe(4)
    expect(loaded?.trigger?.earlierMessageCount).toBe(4)
    expect(loaded?.trigger?.userTextPreview).toBe('Brand new v21 turn')
  })

  it('renders Triggered by cards, New vs Earlier context grouping, searchable historical users, helper notes, and inline help legend', () => {
    // Tool continuation with earlier user message
    const toolTurnDetail: BotAiExchangeDetail = {
      ...sampleDetail,
      id: 'ex-ui-tool',
      trigger: null,
      canonicalContext: {
        messages: [
          { role: 'user', content: 'HISTORICAL_USER_QUERY inspect repository status' },
          {
            role: 'assistant',
            content: [{ type: 'toolCall', id: 'tc-99', name: 'git_status', arguments: { repoPath: '/repo' } }],
          },
          {
            role: 'toolResult',
            toolName: 'git_status',
            toolCallId: 'tc-99',
            content: [{ type: 'text', text: 'On branch develop' }],
          },
        ],
      },
    }

    // Default render: Triggered by tool continuation, Earlier context collapsed by default, new toolResult visible
    const collapsedHtml = renderToStaticMarkup(
      createElement(BotAiExchangeInspectorContent, {
        detail: toolTurnDetail,
        initialTab: 'request',
      }),
    )
    expect(collapsedHtml).toContain('Triggered by')
    expect(collapsedHtml).toContain('Tool continuation')
    expect(collapsedHtml).toContain('git_status')
    expect(collapsedHtml).toContain('tc-99')
    expect(collapsedHtml).toContain('Jump to message #3')
    expect(collapsedHtml).toContain('Earlier context (2 messages)')
    expect(collapsedHtml).toContain('New in this request')
    expect(collapsedHtml).not.toContain('HISTORICAL_USER_QUERY inspect repository status')
    expect(collapsedHtml).toContain('One entry = one LLM API call')

    // Expanded earlier context: historical user row visible with Earlier context badge
    const expandedHtml = renderToStaticMarkup(
      createElement(BotAiExchangeInspectorContent, {
        detail: toolTurnDetail,
        initialTab: 'request',
        initialEarlierContextExpanded: true,
        initialHelpOpen: true,
      }),
    )
    expect(expandedHtml).toContain('HISTORICAL_USER_QUERY inspect repository status')
    expect(expandedHtml).toContain('Earlier context')
    expect(expandedHtml).toContain('One entry = one provider API request')
    expect(expandedHtml).toContain('compactionSummary')
    expect(expandedHtml).toContain('chars ÷ 4')
    expect(expandedHtml).toContain('Response → Usage')

    // Searching a term inside collapsed earlier context auto-expands earlier context and shows match breakdown
    const searchEarlierHtml = renderToStaticMarkup(
      createElement(BotAiExchangeInspectorContent, {
        detail: toolTurnDetail,
        initialTab: 'request',
        initialSearch: 'HISTORICAL_USER_QUERY',
      }),
    )
    expect(searchEarlierHtml).toContain('<mark class="og-ai-inspector__mark">HISTORICAL_USER_QUERY</mark>')
    expect(searchEarlierHtml).toContain('1 match (0 new · 1 earlier)')

    // Compaction helper card explicitly states no chat user prompt
    const compactionDetail: BotAiExchangeDetail = {
      ...sampleDetail,
      id: 'ex-ui-compact',
      source: 'compaction',
      trigger: null,
      canonicalContext: {
        messages: [{ role: 'user', content: '<conversation>history</conversation>\n\nAdditional focus: Keep todos.' }],
      },
    }
    const compactionHtml = renderToStaticMarkup(
      createElement(BotAiExchangeInspectorContent, {
        detail: compactionDetail,
        initialTab: 'request',
      }),
    )
    expect(compactionHtml).toContain('Compaction summarization')
    expect(compactionHtml).toContain('No user chat prompt triggered this request')
    expect(compactionHtml).toContain('No chat user prompt')
    expect(compactionHtml).toContain('Keep todos.')

    // System wake (routine) card displays routine origin label with updated header fields & provisional Note:
    const routineDetail: BotAiExchangeDetail = {
      ...sampleDetail,
      id: 'ex-ui-routine',
      trigger: null,
      canonicalContext: {
        messages: [
          {
            role: 'user',
            content: [
              'Routine: Nightly audit (id: r-9)',
              'Run: run-9 (attempt 1 of 3)',
              'Current time: 27 Dec 2026, 02:00 (UTC)',
              'Schedule: Every day at 02:00 (UTC)',
              'Cron: 0 2 * * *',
              'Scheduled for: 27 Dec 2026, 02:00 (UTC)',
              'Next scheduled run: 28 Dec 2026, 02:00 (UTC) (provisional)',
              '',
              'Instructions:',
              'Check CI failures.',
              '',
              'Note: Next scheduled run is provisional and may change if this routine is updated, paused, retried, or skipped.',
              'When you finish, call `complete_routine`.',
            ].join('\n'),
          },
        ],
      },
    }
    const routineHtml = renderToStaticMarkup(
      createElement(BotAiExchangeInspectorContent, {
        detail: routineDetail,
        initialTab: 'request',
      }),
    )
    expect(routineHtml).toContain('Routine wake')
    expect(routineHtml).toContain('Routine: Nightly audit')
    expect(routineHtml).toContain('Check CI failures.')
    expect(routineHtml).toContain('Origin wrapper (Routine)')
    expect(routineHtml).toContain('Cron: 0 2 * * *')
    expect(routineHtml).toContain('Next scheduled run: 28 Dec 2026, 02:00 (UTC) (provisional)')
  })

  it('parses user origin wrappers, strips them from Triggered by previews, preserves attachment-only fallbacks, and keeps legacy unwrapped prompts compatible (#232)', () => {
    const msg = (raw: Record<string, unknown>[]) =>
      parseExchangeMessages({ canonicalContext: { messages: raw }, providerPayload: null })

    // 1. Named user wrapper with <turn-instructions>, <attachments-manifest>, quote, and user text
    const fullWrapped = [
      '<turn-instructions>',
      '## Stale loaded skills (informational)',
      '- Skill "ops" changed.',
      '</turn-instructions>',
      '',
      '<attachments-manifest>',
      '- <attachment id="a1" name="notes.md" kind="text" mime="text/markdown" size="20"></attachment>',
      '</attachments-manifest>',
      '[Message from user "Dan D NZ":]',
      '',
      '[Replying to earlier message from user "Dan D NZ" (id: 7):]',
      '> Prior note',
      '',
      'Please review this diff.',
    ].join('\n')

    const fullParts = parseUserPromptAdditions(fullWrapped, 'm0')
    expect(fullParts.map((p) => p.kind)).toEqual([
      'turn_instructions',
      'attachments_manifest',
      'origin',
      'quote',
      'user_text',
    ])
    expect(fullParts[2]).toMatchObject({
      kind: 'origin',
      label: 'Origin wrapper',
      text: '[Message from user "Dan D NZ":]',
    })
    expect(fullParts[3]).toMatchObject({
      kind: 'quote',
      label: 'Quoted message',
      text: '[Replying to earlier message from user "Dan D NZ" (id: 7):]\n> Prior note',
    })
    expect(fullParts[4]).toMatchObject({
      kind: 'user_text',
      label: 'User text',
      text: 'Please review this diff.',
    })

    const tFull = deriveBotAiExchangeTrigger({
      source: 'chat',
      messages: msg([{ role: 'user', content: fullWrapped }]),
    })
    expect(tFull.kind).toBe('user')
    expect(tFull.label).toBe('User prompt')
    expect(tFull.originLabel).toBeUndefined()
    expect(tFull.originKind).toBeUndefined()
    expect(tFull.userTextPreview).toBe('Please review this diff.')
    expect(tFull.preview).toBe('Please review this diff.')
    expect(tFull.wrappers).toEqual(['turn_instructions', 'attachments_manifest', 'origin', 'quote'])

    // 2. Fallback unnamed user wrapper [Message from the user:]
    const unnamedParts = parseUserPromptAdditions('[Message from the user:]\n\nSimple prompt', 'm1')
    expect(unnamedParts.map((p) => ({ kind: p.kind, label: p.label, text: p.text }))).toEqual([
      { kind: 'origin', label: 'Origin wrapper', text: '[Message from the user:]' },
      { kind: 'user_text', label: 'User text', text: 'Simple prompt' },
    ])
    const tUnnamed = deriveBotAiExchangeTrigger({
      source: 'chat',
      messages: msg([{ role: 'user', content: '[Message from the user:]\n\nSimple prompt' }]),
    })
    expect(tUnnamed.kind).toBe('user')
    expect(tUnnamed.label).toBe('User prompt')
    expect(tUnnamed.originLabel).toBeUndefined()
    expect(tUnnamed.userTextPreview).toBe('Simple prompt')

    // 3. Explicit user wrapper takes precedence over activeOrigin (e.g. human steering an active bot turn) and routine-like pasted text
    const tSteeredOverBot = deriveBotAiExchangeTrigger({
      source: 'chat',
      activeOrigin: { kind: 'bot', botId: 'bot-a', botName: 'Lead' },
      messages: msg([
        { role: 'user', content: '[Message from user "Dan Young":]\n\nRoutine: Foo (id: r-1)\nRun: run-1\nHold on!' },
      ]),
    })
    expect(tSteeredOverBot.kind).toBe('user')
    expect(tSteeredOverBot.label).toBe('User prompt')
    expect(tSteeredOverBot.originLabel).toBeUndefined()

    // 4. Attachment-only wrapped prompts (image-only & non-image) fall back cleanly without leaking manifest/wrapper into preview
    const imageOnlyWrapped =
      '<attachments-manifest>\n- <attachment id="a1" name="diagram.png" kind="image" mime="image/png" size="68"></attachment>\n</attachments-manifest>\n[Message from user "Dan Young":]'
    const imageOnlyParts = parseUserPromptAdditions(imageOnlyWrapped, 'm2')
    expect(imageOnlyParts.map((p) => p.kind)).toEqual(['attachments_manifest', 'origin'])
    const tImageOnly = deriveBotAiExchangeTrigger({
      source: 'chat',
      messages: msg([
        {
          role: 'user',
          content: [
            { type: 'text', text: imageOnlyWrapped },
            { type: 'image_elided', mimeType: 'image/png', bytes: 68, sha256: TINY_PNG_SHA256, label: 'diagram.png' },
          ],
        },
      ]),
    })
    expect(tImageOnly.kind).toBe('user')
    expect(tImageOnly.label).toBe('User prompt')
    expect(tImageOnly.userTextPreview).toBeUndefined()
    expect(tImageOnly.preview).toBe('Image attachment prompt')

    const docOnlyWrapped =
      '<attachments-manifest>\n- <attachment id="a2" name="report.pdf" kind="document" mime="application/pdf" size="4200"></attachment>\n</attachments-manifest>\n[Message from the user:]'
    const tDocOnly = deriveBotAiExchangeTrigger({
      source: 'chat',
      messages: msg([{ role: 'user', content: docOnlyWrapped }]),
    })
    expect(tDocOnly.kind).toBe('user')
    expect(tDocOnly.userTextPreview).toBeUndefined()
    expect(tDocOnly.preview).toBe('Attachment prompt')

    // 5. Quote-only wrapped prompt falls back to "Quoted message reply"
    const quoteOnlyWrapped =
      '[Message from user "Dan Young":]\n\n[Replying to earlier message from user "Dan Young" (id: 9):]\n> Original'
    const tQuoteOnly = deriveBotAiExchangeTrigger({
      source: 'chat',
      messages: msg([{ role: 'user', content: quoteOnlyWrapped }]),
    })
    expect(tQuoteOnly.kind).toBe('user')
    expect(tQuoteOnly.userTextPreview).toBeUndefined()
    expect(tQuoteOnly.preview).toBe('Quoted message reply')

    // 6. Legacy unwrapped user prompts remain fully parseable
    const legacyParts = parseUserPromptAdditions('Plain legacy user prompt', 'm3')
    expect(legacyParts.map((p) => ({ kind: p.kind, label: p.label, text: p.text }))).toEqual([
      { kind: 'user_text', label: 'Prompt text', text: 'Plain legacy user prompt' },
    ])
    const tLegacy = deriveBotAiExchangeTrigger({
      source: 'chat',
      messages: msg([{ role: 'user', content: 'Plain legacy user prompt' }]),
    })
    expect(tLegacy.kind).toBe('user')
    expect(tLegacy.label).toBe('User prompt')
    expect(tLegacy.userTextPreview).toBe('Plain legacy user prompt')
    expect(tLegacy.wrappers).toBeUndefined()

    // 7. Rendered Inspector UI shows Origin wrapper + User text + User prompt without an extra origin badge
    const userWrappedDetail: BotAiExchangeDetail = {
      ...sampleDetail,
      id: 'ex-ui-user-wrapped',
      trigger: null,
      canonicalContext: {
        messages: [{ role: 'user', content: '[Message from user "Dan Young":]\n\nCheck deployment logs.' }],
      },
    }
    const html = renderToStaticMarkup(
      createElement(BotAiExchangeInspectorContent, {
        detail: userWrappedDetail,
        initialTab: 'request',
      }),
    )
    expect(html).toContain('User prompt')
    expect(html).toContain('Origin wrapper')
    expect(html).toContain('User text')
    expect(html).toContain('[Message from user &quot;Dan Young&quot;:]')
    expect(html).toContain('Check deployment logs.')
    expect(html).not.toContain('data-testid="ai-inspector-trigger-origin"')
  })
})
