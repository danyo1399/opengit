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
  exchangeDownloadFilename,
  formatAiExchangeActivityDetail,
  formatAiExchangeActivityLabel,
  parseExchangeForInspector,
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

    // Upgrade to v15 via openBotsDb
    const db = openBotsDb(dbPath)
    closeables.push(() => db.close())
    expect(db.getSchemaVersion()).toBe(BOTS_SCHEMA_VERSION)
    expect(BOTS_SCHEMA_VERSION).toBe(18)

    const now = 1_750_000_000_000
    db.insertBot({
      id: 'bot-a',
      name: 'Alpha Bot',
      createdAt: now,
      updatedAt: now,
      profile: 'Alpha',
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
      profile: 'Beta',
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
      profile: 'Always explain prompt architecture clearly.',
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
    // Headers/auth/cookies NEVER stored!
    const serializedStep1 = JSON.stringify(step1)
    expect(serializedStep1).not.toContain('sk-topsecret-header-key-99999')
    expect(serializedStep1).not.toContain('do-not-store-me')
    expect(serializedStep1).not.toContain('session=supersecret')

    // Step 2 has the tool result visible in transcript and final assistant text
    const parsed2 = parseExchangeForInspector(step2!)
    expect(parsed2.transcriptToolResults.length).toBeGreaterThanOrEqual(1)
    expect(parsed2.response.textBlocks[0]?.text).toContain('Tool loop finished cleanly')
    expect(parsed2.response.stopReason).toBe('stop')

    // Verify image_description helper call captured with source = 'image_description' & elided image
    const imgExSummary = afterTurn1.find((e) => e.source === 'image_description')
    expect(imgExSummary).toBeDefined()
    const imgExDetail = await manager.api.getAiExchange(imgExSummary!.id)
    expect(imgExDetail).not.toBeNull()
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
                '<project_context>\n<project_instructions path="/bots/bot-cont/AGENTS.md">\n# Bot\n\n## Profile\nFull profile text.\n\n## Rules\n- Keep answers crisp.\n</project_instructions>\n</project_context>',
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
    expect(parsed.systemSections.some((s) => s.title === 'AGENTS.md' && s.text.includes('Full profile text.'))).toBe(true)
    expect(parsed.systemSections.some((s) => s.group === 'persona_origin')).toBe(true)
    expect(parsed.tools.map((t) => t.name)).toEqual(['bot_search_history'])
    expect(parsed.messages).toHaveLength(3)
    expect(parsed.messages[0].rawText).toContain('Earlier turn 1 question')
    expect(parsed.messages[2].rawText).toContain('Turn 2 delta only')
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
              '<project_context>\n<project_instructions path="/profile/bots/bot-ui/AGENTS.md">\n## Profile\nArchitecture specialist.\n\n## Rules\n- Prefer small modules.\n</project_instructions>\n</project_context>',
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
})
