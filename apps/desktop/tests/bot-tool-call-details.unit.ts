/**
 * Unit and component tests for full bot tool-call argument/output persistence,
 * 262,144-char safety-cap metadata, legacy fallback, compact transport previews,
 * on-demand `getToolOutput` ownership, store caching/invalidation, diagnostic/section
 * copy formatting, and Desktop / Remote Web / Agent Chat tool rendering (Issue #196).
 */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  applyAgentChatEvent,
  capToolDetailAtSafetyLimit,
  EMPTY_TRANSCRIPT,
  extractFullToolOutput,
  formatToolDiagnosticCopyText,
  formatToolInputCopyText,
  formatToolOutputCopyText,
  formatToolSafetyCapNotice,
  LEGACY_TOOL_ARGS_UNAVAILABLE_NOTE,
  MAX_BOT_TOOL_DETAIL_CHARS,
  resolveToolCallDetails,
  serializeToolRawArgs,
  TOOL_DETAIL_LOADING_LABEL,
  toolItemNeedsDetailFetch,
  type AgentChatEvent,
  type AgentModelInfo,
  type AgentTranscriptItem,
} from '../src/shared/agentChat'
import {
  BOT_TOOL_INPUT_PREVIEW_CHARS,
  BOT_TOOL_OUTPUT_PREVIEW_CHARS,
  compactToolEventForTransport,
  compactTranscriptItemsForPayload,
  defaultBotSettings,
  type BotToolOutputDetail,
} from '../src/shared/bots'
import { sanitizeChatEventForWeb, sanitizeTranscriptForWeb } from '../src/shared/remoteWeb'
import { forwardAgentSessionEvent } from '../src/main/piBackend'
import { createBotsApi } from '../src/main/bots'
import { extractMessageSearchText, openBotsDb } from '../src/main/botsDb'
import { createSharedOpengitDb } from '../src/main/db/opengitDb'
import { createEventBus } from '../src/main/events'
import { createQueuesService } from '../src/main/queues'
import { createRemoteWebServer } from '../src/main/remoteWebServer'
import type { AiBackend, AgentChatSessionEvent, AgentChatSessionHandle, CreateChatSessionOptions } from '../src/main/aiBackend'

const botsApiMock = {
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  setAvatarImage: vi.fn(),
  removeAvatarImage: vi.fn(),
  setPinned: vi.fn(),
  createGroup: vi.fn(),
  renameGroup: vi.fn(),
  deleteGroup: vi.fn(),
  reorderGroups: vi.fn(),
  setGroupCollapsed: vi.fn(),
  setBotGroup: vi.fn(),
  delete: vi.fn(),
  open: vi.fn(),
  listMessagesPage: vi.fn(),
  getMessagesAround: vi.fn(),
  getToolOutput: vi.fn(),
  prompt: vi.fn(),
  steerQueued: vi.fn(),
  removeQueued: vi.fn(),
  abort: vi.fn(),
  compact: vi.fn(),
  newConversation: vi.fn(),
  setModel: vi.fn(),
  setReasoningEffort: vi.fn(),
  answer: vi.fn(),
  markRead: vi.fn(),
  listAttachments: vi.fn(),
  getAttachment: vi.fn(),
  getAttachmentMediaUrl: vi.fn(),
  deleteAttachment: vi.fn(),
  listKnowledge: vi.fn(),
  saveSkill: vi.fn(),
  deleteKnowledge: vi.fn(),
  listRules: vi.fn(),
  deleteRule: vi.fn(),
  listPinnedMessages: vi.fn(),
  setMessagePinned: vi.fn(),
  searchMessages: vi.fn(),
  getChannel: vi.fn(),
}

vi.mock('@renderer/api/client', () => ({
  api: {
    bots: botsApiMock,
    app: {
      openPath: vi.fn().mockResolvedValue(undefined),
      showItemInFolder: vi.fn().mockResolvedValue(undefined),
    },
  },
  errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
}))

vi.mock('@renderer/state/uiStore', () => ({
  toast: vi.fn(),
  openContextMenu: vi.fn(),
  openDropdown: vi.fn(),
}))

const { ToolItem } = await import('@renderer/components/chat/ChatTranscriptItems')
const { ToolDetailDialog } = await import('@renderer/components/chat/ToolDetailDialog')
const { BotTranscriptItem } = await import('@renderer/components/bots/BotTranscriptItem')
const { TranscriptBubble } = await import('../src/remote-web/src/components/TranscriptView')
const { useBots } = await import('@renderer/state/botStore')

const TEST_MODEL: AgentModelInfo = {
  provider: 'openai',
  providerName: 'OpenAI',
  id: 'gpt-4o',
  name: 'GPT-4o',
  images: true,
}

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

describe('Bot tool-call full argument/output capture & safety cap (Issue #196)', () => {
  it('serializes canonical raw JSON arguments beyond 4,000 chars and enforces 262,144-char safety cap with exact counts', () => {
    const longContent = 'line-of-code;\n'.repeat(600) // ~8,400 chars (> 4,000)
    const writeArgs = { path: 'src/app.ts', content: longContent }
    const serialized = serializeToolRawArgs('write', writeArgs)!
    expect(serialized.truncated).toBe(false)
    expect(serialized.totalChars).toBe(serialized.text.length)
    expect(serialized.text.length).toBeGreaterThan(8_000)
    expect(JSON.parse(serialized.text)).toEqual(writeArgs)

    const editArgs = { path: 'src/app.ts', oldText: 'const a = 1', newText: 'const a = 2\n'.repeat(500) }
    const editSerialized = serializeToolRawArgs('edit', editArgs)!
    expect(editSerialized.truncated).toBe(false)
    expect(JSON.parse(editSerialized.text)).toEqual(editArgs)

    const bashArgs = { command: `echo "${'z'.repeat(6_000)}"`, timeout: 60 }
    const bashSerialized = serializeToolRawArgs('bash', bashArgs)!
    expect(bashSerialized.truncated).toBe(false)
    expect(JSON.parse(bashSerialized.text)).toEqual(bashArgs)

    // Redacts update_bot.avatarImagePath in canonical raw arguments too.
    const updateSerialized = serializeToolRawArgs('update_bot', {
      botId: 'bot-1',
      name: 'Helper',
      avatarImagePath: '/Users/secret/photo.png',
    })!
    expect(updateSerialized.text).not.toContain('/Users/secret')
    expect(JSON.parse(updateSerialized.text)).toMatchObject({
      botId: 'bot-1',
      name: 'Helper',
      avatarImagePath: '(uploaded image)',
    })

    // Handles circular references and BigInt safely without throwing.
    const circular: Record<string, unknown> = { count: 42n }
    circular.self = circular
    const circSerialized = serializeToolRawArgs('mcp_tool', circular)!
    expect(circSerialized.text).toContain('"count": "42"')
    expect(circSerialized.text).toContain('[Circular]')

    // Enforces 262,144-character safety cap with exact total character count and truncated flag.
    const hugePayload = 'X'.repeat(MAX_BOT_TOOL_DETAIL_CHARS + 5_000)
    const cappedArgs = serializeToolRawArgs('write', { path: 'huge.txt', content: hugePayload })!
    expect(cappedArgs.truncated).toBe(true)
    expect(cappedArgs.text.length).toBe(MAX_BOT_TOOL_DETAIL_CHARS)
    expect(cappedArgs.totalChars).toBeGreaterThan(MAX_BOT_TOOL_DETAIL_CHARS + 5_000)

    const cappedOut = extractFullToolOutput({
      content: [{ type: 'text', text: hugePayload }],
    })
    expect(cappedOut.truncated).toBe(true)
    expect(cappedOut.text.length).toBe(MAX_BOT_TOOL_DETAIL_CHARS)
    expect(cappedOut.totalChars).toBe(MAX_BOT_TOOL_DETAIL_CHARS + 5_000)

    expect(formatToolSafetyCapNotice(262_144, 300_000)).toBe(
      'Showing first 262,144 of 300,000 characters — truncated at safety limit',
    )
    expect(capToolDetailAtSafetyLimit('short').truncated).toBe(false)
  })

  it('captures full raw args and full output in forwardAgentSessionEvent when captureFullDetails is enabled while preserving Agent Chat default behavior', () => {
    const bigContent = 'A'.repeat(9_000) + 'WRITE_END_SENTINEL'
    const bigOutput = 'B'.repeat(9_000) + 'OUTPUT_END_SENTINEL'

    // Bot mode (captureFullDetails: true)
    const botEvents: AgentChatEvent[] = []
    forwardAgentSessionEvent(
      {
        type: 'tool_execution_start',
        toolCallId: 'tc-write-1',
        toolName: 'write',
        args: { path: 'notes.md', content: bigContent },
      } as Parameters<typeof forwardAgentSessionEvent>[0],
      (ev) => botEvents.push(ev),
      undefined,
      { captureFullDetails: true },
    )
    forwardAgentSessionEvent(
      {
        type: 'tool_execution_end',
        toolCallId: 'tc-write-1',
        toolName: 'write',
        isError: false,
        result: { content: [{ type: 'text', text: bigOutput }] },
      } as Parameters<typeof forwardAgentSessionEvent>[0],
      (ev) => botEvents.push(ev),
      undefined,
      { captureFullDetails: true },
    )

    expect(botEvents[0]).toMatchObject({
      type: 'tool_start',
      id: 'tc-write-1',
      name: 'write',
      summary: 'notes.md',
      hasRawArgs: true,
    })
    const startEv = botEvents[0] as Extract<AgentChatEvent, { type: 'tool_start' }>
    expect(startEv.rawArgs).toContain('WRITE_END_SENTINEL')
    expect(startEv.rawArgsTruncated).toBeUndefined()
    expect(startEv.rawArgsTotalChars).toBe(startEv.rawArgs!.length)

    const endEv = botEvents[1] as Extract<AgentChatEvent, { type: 'tool_end' }>
    expect(endEv.output).toBe(bigOutput)
    expect(endEv.outputTotalChars).toBe(bigOutput.length)
    expect(endEv.outputStorageTruncated).toBeUndefined()

    // Safety-cap exceeded in bot mode
    const hugeOut = 'Q'.repeat(MAX_BOT_TOOL_DETAIL_CHARS + 1_234)
    const capEvents: AgentChatEvent[] = []
    forwardAgentSessionEvent(
      {
        type: 'tool_execution_end',
        toolCallId: 'tc-huge-1',
        toolName: 'bash',
        isError: false,
        result: { content: [{ type: 'text', text: hugeOut }] },
      } as Parameters<typeof forwardAgentSessionEvent>[0],
      (ev) => capEvents.push(ev),
      undefined,
      { captureFullDetails: true },
    )
    const capEnd = capEvents[0] as Extract<AgentChatEvent, { type: 'tool_end' }>
    expect(capEnd.output.length).toBe(MAX_BOT_TOOL_DETAIL_CHARS)
    expect(capEnd.outputTotalChars).toBe(MAX_BOT_TOOL_DETAIL_CHARS + 1_234)
    expect(capEnd.outputStorageTruncated).toBe(true)

    // Default Agent Chat mode (captureFullDetails omitted): exact backward compatibility
    const chatEvents: AgentChatEvent[] = []
    forwardAgentSessionEvent(
      {
        type: 'tool_execution_start',
        toolCallId: 'tc-chat-1',
        toolName: 'write',
        args: { path: 'notes.md', content: bigContent },
      } as Parameters<typeof forwardAgentSessionEvent>[0],
      (ev) => chatEvents.push(ev),
    )
    expect(chatEvents[0]).toEqual({
      type: 'tool_start',
      id: 'tc-chat-1',
      name: 'write',
      summary: 'notes.md',
    })
    expect('rawArgs' in chatEvents[0]).toBe(false)
  })

  it('strips rawArgs and bounds previews in compactTranscriptItemsForPayload, compactToolEventForTransport, and Remote Web sanitizers', () => {
    const rawArgs = JSON.stringify({ path: 'src/long.ts', content: 'C'.repeat(7_500) + 'RAW_TAIL' }, null, 2)
    const fullOutput = 'O'.repeat(7_500) + 'OUT_TAIL'

    const item: Extract<AgentTranscriptItem, { kind: 'tool' }> = {
      kind: 'tool',
      id: 'tc-1',
      messageId: '42',
      name: 'write',
      summary: 'src/long.ts',
      rawArgs,
      hasRawArgs: true,
      rawArgsTotalChars: rawArgs.length,
      status: 'done',
      output: fullOutput,
      outputTotalChars: fullOutput.length,
    }

    const compacted = compactTranscriptItemsForPayload([item])
    const compactedTool = compacted[0] as Extract<AgentTranscriptItem, { kind: 'tool' }>
    expect(compactedTool.rawArgs).toBeUndefined()
    expect(compactedTool.hasRawArgs).toBe(true)
    expect(compactedTool.inputTruncated).toBe(true)
    expect(compactedTool.inputTotalChars).toBe(rawArgs.length)
    expect(compactedTool.rawArgsTotalChars).toBe(rawArgs.length)
    expect(compactedTool.outputTruncated).toBe(true)
    expect(compactedTool.outputTotalChars).toBe(fullOutput.length)
    expect(compactedTool.output.length).toBeLessThanOrEqual(BOT_TOOL_OUTPUT_PREVIEW_CHARS + 2)
    expect(JSON.stringify(compactedTool)).not.toContain('RAW_TAIL')
    expect(JSON.stringify(compactedTool)).not.toContain('OUT_TAIL')

    // Even short rawArgs (e.g. write with 60-char content) are stripped from preview payloads & flagged fetchable.
    const shortRaw = JSON.stringify({ path: 'a.txt', content: 'hi' }, null, 2)
    const shortCompacted = compactTranscriptItemsForPayload([
      {
        kind: 'tool',
        id: 'tc-short',
        messageId: '43',
        name: 'write',
        summary: 'a.txt',
        rawArgs: shortRaw,
        hasRawArgs: true,
        rawArgsTotalChars: shortRaw.length,
        status: 'done',
        output: 'ok',
      },
    ])[0] as Extract<AgentTranscriptItem, { kind: 'tool' }>
    expect(shortCompacted.rawArgs).toBeUndefined()
    expect(shortCompacted.hasRawArgs).toBe(true)
    expect(shortCompacted.inputTruncated).toBe(true)
    expect(toolItemNeedsDetailFetch(shortCompacted)).toBe(true)

    // Live SSE/IPC event compaction strips rawArgs and bounds long input/output.
    const liveStart = compactToolEventForTransport(
      {
        type: 'tool_start',
        id: 'tc-live',
        name: 'write',
        summary: 'src/long.ts',
        input: 'I'.repeat(1_500),
        rawArgs,
        hasRawArgs: true,
        rawArgsTotalChars: rawArgs.length,
      },
      '99',
    ) as Extract<AgentChatEvent, { type: 'tool_start' }>
    expect(liveStart.rawArgs).toBeUndefined()
    expect(liveStart.messageId).toBe('99')
    expect(liveStart.hasRawArgs).toBe(true)
    expect(liveStart.inputTruncated).toBe(true)
    expect(liveStart.input!.length).toBeLessThanOrEqual(BOT_TOOL_INPUT_PREVIEW_CHARS + 2)

    const liveEnd = compactToolEventForTransport(
      {
        type: 'tool_end',
        id: 'tc-live',
        isError: false,
        output: fullOutput,
        outputTotalChars: MAX_BOT_TOOL_DETAIL_CHARS + 500,
        outputStorageTruncated: true,
      },
      '99',
    ) as Extract<AgentChatEvent, { type: 'tool_end' }>
    expect(liveEnd.messageId).toBe('99')
    expect(liveEnd.outputTruncated).toBe(true)
    expect(liveEnd.outputTotalChars).toBe(MAX_BOT_TOOL_DETAIL_CHARS + 500)
    expect(liveEnd.outputStorageTruncated).toBe(true)
    expect(liveEnd.output.length).toBeLessThanOrEqual(BOT_TOOL_OUTPUT_PREVIEW_CHARS + 2)

    // Defensive Remote Web sanitizers also strip rawArgs if ever present.
    const sanitizedTranscript = sanitizeTranscriptForWeb({ items: [item], busy: false }, 'bot-1')
    expect((sanitizedTranscript.items[0] as Extract<AgentTranscriptItem, { kind: 'tool' }>).rawArgs).toBeUndefined()
    const sanitizedEvent = sanitizeChatEventForWeb(
      { type: 'tool_start', id: 'tc-1', messageId: '42', name: 'write', summary: 'x', rawArgs },
      'bot-1',
    ) as Extract<AgentChatEvent, { type: 'tool_start' }>
    expect(sanitizedEvent.rawArgs).toBeUndefined()
    expect(sanitizedEvent.hasRawArgs).toBe(true)
  })

  it('persists full raw args, safety-cap metadata, and legacy rows in SQLite, excludes raw args from FTS/detail previews, and serves bot-scoped getToolOutput over IPC and Remote Web', async () => {
    const dataDir = await makeTempDir('opengit-tool-details-db-')
    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
    sharedDb.open()
    cleanups.push(() => sharedDb.close())
    const queues = createQueuesService({ sharedDb, recordDeadLetterErrors: false })
    queues.start()
    cleanups.push(() => queues.shutdown())
    const eventBus = createEventBus({ sharedDb })
    cleanups.push(() => eventBus.dispose())

    const liveEmittedEvents: Array<{ botId: string; event: AgentChatEvent }> = []
    let capturedCaptureFlag: boolean | undefined

    const longWriteContent = 'export const payload = "' + 'W'.repeat(6_000) + 'WRITE_BODY_END";'
    const longOutput = 'RESULT_PREFIX\n' + 'R'.repeat(6_000) + '\nRESULT_TAIL_END'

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
      async complete() {
        return { text: '', model: TEST_MODEL }
      },
      async runReadOnlyTask() {
        return { text: '', model: TEST_MODEL }
      },
      async syncSettings() {},
      shutdown() {},
      async createChatSession(opts: CreateChatSessionOptions): Promise<AgentChatSessionHandle> {
        capturedCaptureFlag = opts.captureFullToolDetails
        const listeners = new Set<(e: AgentChatSessionEvent) => void>()
        const emit = (e: AgentChatSessionEvent) => {
          for (const l of listeners) l(e)
        }
        return {
          model: TEST_MODEL,
          reasoningEffort: 'medium',
          isStreaming: false,
          subscribe(listener) {
            listeners.add(listener)
            return () => listeners.delete(listener)
          },
          async prepareAttachments() {
            return { text: '', images: [], shown: [] }
          },
          async prompt() {
            const raw = serializeToolRawArgs('write', { path: 'src/generated.ts', content: longWriteContent })!
            emit({
              type: 'tool_start',
              id: 'call-write-live',
              name: 'write',
              summary: 'src/generated.ts',
              rawArgs: raw.text,
              hasRawArgs: true,
              rawArgsTotalChars: raw.totalChars,
            })
            emit({
              type: 'tool_end',
              id: 'call-write-live',
              isError: false,
              output: longOutput,
              outputTotalChars: longOutput.length,
              durationMs: 120,
            })
            emit({ type: 'text', delta: 'Wrote file.' })
            emit({ type: 'message_end' })
            emit({ type: 'settled', aborted: false })
          },
          async steer() {},
          async abort() {},
          async setModel() {
            return TEST_MODEL
          },
          async syncModel() {},
          dispose() {},
        }
      },
    }

    const manager = createBotsApi({
      backend,
      dataDir: () => dataDir,
      emitEvent: (channel, payload) => {
        if (channel === 'bots:event') {
          liveEmittedEvents.push(payload as { botId: string; event: AgentChatEvent })
        }
      },
      queues,
      eventBus,
    })
    cleanups.push(() => manager.shutdown())

    const bot = await manager.api.create({ name: 'Inspector Bot', about: 'Inspect tool calls.' })
    const otherBot = await manager.api.create({ name: 'Other Bot', about: 'Separate bot.' })

    // Run live prompt emitting a >4,000-char write call and wait for turn settlement.
    await manager.api.prompt(bot.id, 'Write the file')
    await vi.waitFor(
      () => {
        expect(liveEmittedEvents.some((e) => e.event.type === 'settled')).toBe(true)
      },
      { timeout: 5_000 },
    )
    expect(capturedCaptureFlag).toBe(true)

    // Verify live broadcast events were compacted (no rawArgs or >512-char output leaked over IPC/SSE).
    const liveStart = liveEmittedEvents.find((e) => e.event.type === 'tool_start')?.event as
      | Extract<AgentChatEvent, { type: 'tool_start' }>
      | undefined
    const liveEnd = liveEmittedEvents.find((e) => e.event.type === 'tool_end')?.event as
      | Extract<AgentChatEvent, { type: 'tool_end' }>
      | undefined
    expect(liveStart?.rawArgs).toBeUndefined()
    expect(liveStart?.hasRawArgs).toBe(true)
    expect(liveStart?.inputTruncated).toBe(true)
    expect(liveStart?.messageId).toBeTruthy()
    expect(liveEnd?.outputTruncated).toBe(true)
    expect(liveEnd?.output).not.toContain('RESULT_TAIL_END')

    // Insert a safety-capped tool row and a legacy row (no rawArgs) directly in bots.sqlite.
    const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    cleanups.push(() => db.close())

    const cappedArgsText = 'A'.repeat(MAX_BOT_TOOL_DETAIL_CHARS)
    const cappedOutText = 'B'.repeat(MAX_BOT_TOOL_DETAIL_CHARS)
    const safetyCapMsgId = db.insertMessage(
      bot.id,
      {
        kind: 'tool',
        id: 'call-safety-cap',
        name: 'bash',
        summary: 'run huge command',
        rawArgs: cappedArgsText,
        hasRawArgs: true,
        rawArgsTruncated: true,
        rawArgsTotalChars: MAX_BOT_TOOL_DETAIL_CHARS + 9_876,
        status: 'done',
        output: cappedOutText,
        outputTotalChars: MAX_BOT_TOOL_DETAIL_CHARS + 4_321,
        outputStorageTruncated: true,
        durationMs: 350,
      },
      Date.now() + 10,
    )

    const legacyMsgId = db.insertMessage(
      bot.id,
      {
        kind: 'tool',
        id: 'call-legacy',
        name: 'bash',
        summary: 'git status --short',
        status: 'done',
        output: 'M README.md',
        durationMs: 40,
      },
      Date.now() + 20,
    )

    // Verify FTS search text does not include raw arguments.
    expect(
      extractMessageSearchText({
        kind: 'tool',
        id: 'x',
        name: 'write',
        summary: 'src/generated.ts',
        rawArgs: JSON.stringify({ path: 'src/generated.ts', content: 'SECRET_RAW_ARG_TOKEN' }),
        status: 'done',
        output: 'ok',
      }),
    ).toBe('write: src/generated.ts')

    // Verify initial open payload strips rawArgs and bounds previews.
    const detail = await manager.api.open(bot.id)
    const detailJson = JSON.stringify(detail)
    expect(detailJson).not.toContain('WRITE_BODY_END')
    expect(detailJson).not.toContain('RESULT_TAIL_END')
    expect(detailJson).not.toContain(cappedArgsText.slice(0, 1000))

    const liveToolItem = detail.transcript.items.find(
      (i): i is Extract<AgentTranscriptItem, { kind: 'tool' }> => i.kind === 'tool' && i.id === 'call-write-live',
    )!
    expect(liveToolItem.hasRawArgs).toBe(true)
    expect(liveToolItem.rawArgs).toBeUndefined()
    expect(liveToolItem.inputTruncated).toBe(true)
    expect(liveToolItem.outputTruncated).toBe(true)

    // On-demand getToolOutput returns full canonical rawArgs & full output (no 4k cap!).
    const liveDetail = await manager.api.getToolOutput(bot.id, Number(liveToolItem.messageId))
    expect(liveDetail).not.toBeNull()
    expect(liveDetail!.hasRawArgs).toBe(true)
    expect(liveDetail!.inputStorageTruncated).toBe(false)
    expect(liveDetail!.outputStorageTruncated).toBe(false)
    expect(JSON.parse(liveDetail!.rawArgs!)).toEqual({ path: 'src/generated.ts', content: longWriteContent })
    expect(liveDetail!.output).toBe(longOutput)

    // Safety-capped row returns exact total char counts and storage truncated flags.
    const capDetail = await manager.api.getToolOutput(bot.id, safetyCapMsgId)
    expect(capDetail).toMatchObject({
      messageId: safetyCapMsgId,
      toolCallId: 'call-safety-cap',
      hasRawArgs: true,
      inputTotalChars: MAX_BOT_TOOL_DETAIL_CHARS + 9_876,
      inputStorageTruncated: true,
      outputTotalChars: MAX_BOT_TOOL_DETAIL_CHARS + 4_321,
      outputStorageTruncated: true,
    })
    expect(capDetail!.rawArgs!.length).toBe(MAX_BOT_TOOL_DETAIL_CHARS)
    expect(capDetail!.output.length).toBe(MAX_BOT_TOOL_DETAIL_CHARS)

    // Legacy row returns hasRawArgs: false without fabricating rawArgs.
    const legacyDetail = await manager.api.getToolOutput(bot.id, legacyMsgId)
    expect(legacyDetail).toMatchObject({
      messageId: legacyMsgId,
      toolCallId: 'call-legacy',
      hasRawArgs: false,
      inputStorageTruncated: false,
      output: 'M README.md',
      outputStorageTruncated: false,
    })
    expect(legacyDetail!.rawArgs).toBeUndefined()

    // Ownership isolation: otherBot cannot fetch bot's tool details.
    expect(await manager.api.getToolOutput(otherBot.id, safetyCapMsgId)).toBeNull()

    // Remote Web endpoint serves complete detail + enforces ownership and strict CSP.
    const remoteServer = createRemoteWebServer({
      bots: manager.api,
      eventBus,
      dataDir: () => dataDir,
      webDistDir: path.join(dataDir, 'no-dist'),
      getBotHomeDir: () => null,
      initialSettings: { enabled: true, port: 0 },
      allowEphemeralPort: true,
    })
    const status = await remoteServer.start()
    cleanups.push(() => remoteServer.close())
    const { apiKey } = await remoteServer.api.generateApiKey()
    const baseUrl = `http://127.0.0.1:${status.port}`
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey }),
    })
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]

    const rwOutRes = await fetch(`${baseUrl}/api/bots/${bot.id}/messages/${liveToolItem.messageId}/output`, {
      headers: { cookie },
    })
    expect(rwOutRes.status).toBe(200)
    const rwOutJson = (await rwOutRes.json()) as BotToolOutputDetail
    expect(rwOutJson.hasRawArgs).toBe(true)
    expect(rwOutJson.rawArgs).toContain('WRITE_BODY_END')
    expect(rwOutJson.output).toBe(longOutput)

    const rwCrossRes = await fetch(`${baseUrl}/api/bots/${otherBot.id}/messages/${liveToolItem.messageId}/output`, {
      headers: { cookie },
    })
    expect(rwCrossRes.status).toBe(404)
  })

  it('invalidates cached tool details in botStore when tool_end finishes a running tool', async () => {
    vi.clearAllMocks()
    useBots.getState().reset()

    const botId = 'bot-run-cache'
    useBots.setState({
      transcripts: {
        [botId]: applyAgentChatEvent(EMPTY_TRANSCRIPT, {
          type: 'tool_start',
          id: 'tc-live-1',
          messageId: '77',
          name: 'bash',
          summary: 'sleep 1 && echo done',
          hasRawArgs: true,
          inputTruncated: true,
          inputTotalChars: 42,
        }),
      },
    })

    // Fetch raw args while tool is still running.
    botsApiMock.getToolOutput.mockResolvedValueOnce({
      messageId: 77,
      toolCallId: 'tc-live-1',
      rawArgs: '{\n  "command": "sleep 1 && echo done"\n}',
      hasRawArgs: true,
      output: '',
    })
    const midRun = await useBots.getState().loadToolOutput(botId, 77)
    expect(midRun?.output).toBe('')
    expect(useBots.getState().toolOutputsByBot[botId]?.[77]).toBeDefined()

    // Tool finishes -> store evicts stale running cache so completed output is fetched on next demand.
    useBots.getState().observeEvent(botId, {
      type: 'tool_end',
      id: 'tc-live-1',
      messageId: '77',
      isError: false,
      output: 'preview…',
      outputTruncated: true,
      outputTotalChars: 2000,
    })
    // Flush batcher via openBot/abort or wait a micro-frame.
    await new Promise((r) => setTimeout(r, 40))
    expect(useBots.getState().toolOutputsByBot[botId]?.[77]).toBeUndefined()
  })

  it('formats diagnostic and section copy blocks accurately for full, safety-capped, legacy, running, and denied calls', () => {
    const normalItem: Extract<AgentTranscriptItem, { kind: 'tool' }> = {
      kind: 'tool',
      id: 'tc-n',
      messageId: '10',
      name: 'write',
      summary: 'a.ts',
      hasRawArgs: true,
      status: 'done',
      output: 'preview…',
      durationMs: 1_500,
    }
    const normalResolved = resolveToolCallDetails(normalItem, {
      rawArgs: '{\n  "path": "a.ts",\n  "content": "hello"\n}',
      hasRawArgs: true,
      inputTotalChars: 41,
      inputStorageTruncated: false,
      output: 'Wrote 5 bytes to a.ts',
      outputTotalChars: 21,
      outputStorageTruncated: false,
    })
    const diag = formatToolDiagnosticCopyText(normalItem, normalResolved)
    expect(diag).toContain('Tool: write')
    expect(diag).toContain('Status: completed')
    expect(diag).toContain('Duration: 1.5s')
    expect(diag).toContain('Arguments (JSON):')
    expect(diag).toContain('"content": "hello"')
    expect(diag).toContain('Output:\nWrote 5 bytes to a.ts')

    // Safety-cap markers included in both diagnostic block and section copy.
    const cappedResolved = resolveToolCallDetails(normalItem, {
      rawArgs: 'A'.repeat(262_144),
      hasRawArgs: true,
      inputTotalChars: 300_000,
      inputStorageTruncated: true,
      output: 'B'.repeat(262_144),
      outputTotalChars: 400_000,
      outputStorageTruncated: true,
    })
    expect(formatToolInputCopyText(cappedResolved)).toContain(
      'Showing first 262,144 of 300,000 characters — truncated at safety limit',
    )
    expect(formatToolOutputCopyText(cappedResolved)).toContain(
      'Showing first 262,144 of 400,000 characters — truncated at safety limit',
    )
    const cappedDiag = formatToolDiagnosticCopyText(normalItem, cappedResolved)
    expect(cappedDiag).toContain('Showing first 262,144 of 300,000 characters — truncated at safety limit')
    expect(cappedDiag).toContain('Showing first 262,144 of 400,000 characters — truncated at safety limit')

    // Legacy row without raw arguments includes explicit unavailable-raw-args note.
    const legacyItem: Extract<AgentTranscriptItem, { kind: 'tool' }> = {
      kind: 'tool',
      id: 'tc-legacy',
      messageId: '11',
      name: 'bash',
      summary: 'ls -la',
      status: 'error',
      output: 'exit 1',
      approval: { requestId: 'req-1', answer: 'denied' },
    }
    const legacyResolved = resolveToolCallDetails(legacyItem, {
      hasRawArgs: false,
      output: 'exit 1',
    })
    expect(legacyResolved.isLegacyMissingRawArgs).toBe(true)
    expect(formatToolInputCopyText(legacyResolved)).toContain(LEGACY_TOOL_ARGS_UNAVAILABLE_NOTE)
    const legacyDiag = formatToolDiagnosticCopyText(legacyItem, legacyResolved)
    expect(legacyDiag).toContain('Status: error (denied)')
    expect(legacyDiag).toContain(LEGACY_TOOL_ARGS_UNAVAILABLE_NOTE)
  })

  it('renders Desktop Bot, Desktop read-only Drawer, Agent Chat compatibility, Remote Web ToolRow, and CSP-safe ToolDetailDialog cleanly', () => {
    const botToolItem: Extract<AgentTranscriptItem, { kind: 'tool' }> = {
      kind: 'tool',
      id: 'tc-ui-1',
      messageId: '55',
      name: 'write',
      summary: 'src/index.ts',
      hasRawArgs: true,
      inputTruncated: true,
      inputTotalChars: 8_200,
      status: 'done',
      output: 'preview…',
      outputTruncated: true,
      outputTotalChars: 5_400,
      durationMs: 250,
    }

    // 1. Desktop BotTranscriptItem (normal & readOnly): has header copy + fullview buttons, zero inline styles.
    const botHtml = renderToStaticMarkup(
      createElement(BotTranscriptItem, {
        item: botToolItem,
        showThinking: true,
        botId: 'bot-1',
        botName: 'Builder',
        botHomeDir: '/tmp/bot-1',
        onPreviewImage: vi.fn(),
        onOpenFile: vi.fn(),
        onLoadToolOutput: vi.fn().mockResolvedValue(null),
      }),
    )
    expect(botHtml).toContain('data-testid="bot-tool-copy"')
    expect(botHtml).toContain('data-testid="bot-tool-head-fullview"')
    expect(botHtml).toContain('aria-label="Copy tool call"')
    expect(botHtml).not.toContain('style=')

    // Read-only pending approval tool card: suppresses Allow/Deny while keeping Copy & Full view.
    const readOnlyPendingHtml = renderToStaticMarkup(
      createElement(BotTranscriptItem, {
        item: { ...botToolItem, status: 'running', approval: { requestId: 'r1', answer: 'pending' } },
        showThinking: true,
        readOnly: true,
        botId: 'bot-1',
        botName: 'Builder',
        botHomeDir: '/tmp/bot-1',
        onAnswerApproval: vi.fn(),
        onPreviewImage: vi.fn(),
        onOpenFile: vi.fn(),
      }),
    )
    expect(readOnlyPendingHtml).toContain('data-testid="bot-tool-copy"')
    expect(readOnlyPendingHtml).toContain('data-testid="bot-approval-status"')
    expect(readOnlyPendingHtml).not.toContain('data-testid="bot-allow"')
    expect(readOnlyPendingHtml).not.toContain('data-testid="bot-deny"')

    // 2. Agent Chat ToolItem (enableToolInspection default false): preserves single header button compatibility.
    const agentChatHtml = renderToStaticMarkup(
      createElement(ToolItem, {
        item: { kind: 'tool', id: 'tc-ac', name: 'bash', summary: 'echo hi', status: 'done', output: 'hi' },
        testIdPrefix: 'chat',
      }),
    )
    expect(agentChatHtml).toContain('data-testid="chat-tool"')
    expect(agentChatHtml).not.toContain('data-testid="chat-tool-copy"')
    expect(agentChatHtml).not.toContain('data-testid="chat-tool-head-fullview"')

    // 3. Remote Web TranscriptBubble (ToolRow): has copy + fullview buttons, zero inline styles.
    const rwHtml = renderToStaticMarkup(
      createElement(TranscriptBubble, {
        item: botToolItem,
        showThinking: true,
        botId: 'bot-1',
        botName: 'Builder',
        highlighted: false,
        onTogglePin: vi.fn(),
        onQuote: vi.fn(),
        onJumpToMessage: vi.fn(),
        onAnswerApproval: vi.fn().mockResolvedValue(undefined),
        onPreviewImage: vi.fn(),
        onInspectAttachment: vi.fn(),
        onLoadToolOutput: vi.fn().mockResolvedValue(null),
      }),
    )
    expect(rwHtml).toContain('data-testid="bot-tool-copy"')
    expect(rwHtml).toContain('data-testid="bot-tool-head-fullview"')
    expect(rwHtml).not.toContain('style=')

    // 4. ToolDetailDialog (both desktop & remote-web variants): loading label, truncation markers, legacy note, zero inline styles, zero approval buttons.
    const resolvedCapped = resolveToolCallDetails(botToolItem, {
      rawArgs: '{\n  "path": "src/index.ts"\n}',
      hasRawArgs: true,
      inputTotalChars: 300_000,
      inputStorageTruncated: true,
      output: 'FULL_OUTPUT_TEXT',
      outputTotalChars: 350_000,
      outputStorageTruncated: true,
    })
    for (const variant of ['desktop', 'remote-web'] as const) {
      const loadingDialogHtml = renderToStaticMarkup(
        createElement(ToolDetailDialog, {
          item: botToolItem,
          resolved: resolvedCapped,
          actorLabel: 'Builder',
          loadingFull: true,
          copyStates: { all: 'idle', input: 'idle', output: 'idle' },
          onCopyAll: vi.fn(),
          onCopyInput: vi.fn(),
          onCopyOutput: vi.fn(),
          onClose: vi.fn(),
          variant,
          testIdPrefix: 'bot',
        }),
      )
      expect(loadingDialogHtml).toContain(TOOL_DETAIL_LOADING_LABEL)
      expect(loadingDialogHtml).not.toContain('truncated at safety limit')

      const dialogHtml = renderToStaticMarkup(
        createElement(ToolDetailDialog, {
          item: botToolItem,
          resolved: resolvedCapped,
          actorLabel: 'Builder',
          loadingFull: false,
          copyStates: { all: 'idle', input: 'idle', output: 'idle' },
          onCopyAll: vi.fn(),
          onCopyInput: vi.fn(),
          onCopyOutput: vi.fn(),
          onClose: vi.fn(),
          variant,
          testIdPrefix: 'bot',
        }),
      )
      expect(dialogHtml).toContain('role="dialog"')
      expect(dialogHtml).toContain('aria-modal="true"')
      expect(dialogHtml).toContain('Showing first 28 of 300,000 characters — truncated at safety limit')
      expect(dialogHtml).toContain('Showing first 16 of 350,000 characters — truncated at safety limit')
      expect(dialogHtml).toContain('data-testid="bot-tool-modal-copy-all"')
      expect(dialogHtml).toContain('data-testid="bot-tool-modal-copy-input"')
      expect(dialogHtml).toContain('data-testid="bot-tool-modal-copy-output"')
      expect(dialogHtml).not.toContain('data-testid="bot-allow"')
      expect(dialogHtml).not.toContain('style=')
    }

    // Legacy dialog renders explicit unavailable-raw-args note.
    const legacyDialogHtml = renderToStaticMarkup(
      createElement(ToolDetailDialog, {
        item: { kind: 'tool', id: 'tc-old', messageId: '8', name: 'bash', summary: 'pwd', status: 'done', output: '/tmp' },
        resolved: resolveToolCallDetails(
          { kind: 'tool', id: 'tc-old', messageId: '8', name: 'bash', summary: 'pwd', status: 'done', output: '/tmp' },
          { hasRawArgs: false, output: '/tmp' },
        ),
        copyStates: { all: 'idle', input: 'idle', output: 'idle' },
        onCopyAll: vi.fn(),
        onCopyInput: vi.fn(),
        onCopyOutput: vi.fn(),
        onClose: vi.fn(),
        variant: 'desktop',
        testIdPrefix: 'bot',
      }),
    )
    expect(legacyDialogHtml).toContain('data-testid="bot-tool-modal-legacy-note"')
    expect(legacyDialogHtml).toContain(LEGACY_TOOL_ARGS_UNAVAILABLE_NOTE)
    expect(defaultBotSettings().showThinkingAndTools).toBe(false)
  })
})
