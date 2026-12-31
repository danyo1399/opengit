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
  visibleTranscriptItems,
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
import {
  createAntigravityCliBotAdapter,
  createCliBotSessionHandle,
  type CreateCliBotSessionHandleOptions,
} from '../src/main/cliBotBackend'
import { createBotMcpBridgeServer } from '../src/main/botMcpBridge'
import { BotToolRegistry } from '../src/main/botToolRegistry'
import { defaultBotProfileIdentity } from '../src/main/toolCatalog'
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
  getTeam: vi.fn(),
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

let remoteSseEventHandler: ((name: string, payload: unknown) => void) | null = null
const remoteApiMock = {
  getSession: vi.fn().mockResolvedValue({ authenticated: true, apiKeyConfigured: true }),
  login: vi.fn(),
  logout: vi.fn().mockResolvedValue(undefined),
  listBots: vi.fn().mockResolvedValue({
    bots: [],
    groups: [],
    builtinGroupCollapsed: { pinned: false, ungrouped: false },
    defaultModel: null,
    defaultReasoningEffort: 'medium',
    models: [],
    mcpServers: [],
  }),
  openBot: vi.fn(),
  getToolOutput: vi.fn(),
  markRead: vi.fn().mockResolvedValue(undefined),
}

vi.mock('../src/remote-web/src/api', () => ({
  RemoteApiError: class RemoteApiError extends Error {
    status: number
    constructor(status: number, message: string) {
      super(message)
      this.status = status
    }
  },
  isRemoteNetworkError: () => false,
  remoteErrorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  setUnauthorizedHandler: vi.fn(),
  openRemoteEventStream: vi.fn((handlers: { onEvent?: (name: string, payload: unknown) => void }) => {
    remoteSseEventHandler = handlers.onEvent ?? null
    return () => {
      remoteSseEventHandler = null
    }
  }),
  remoteApi: remoteApiMock,
}))

vi.mock('../src/remote-web/src/pushNotifications', () => ({
  bestEffortUnsubscribeBrowserPush: vi.fn().mockResolvedValue(undefined),
}))

const { ToolItem } = await import('@renderer/components/chat/ChatTranscriptItems')
const { ToolDetailDialog } = await import('@renderer/components/chat/ToolDetailDialog')
const { BotTranscriptItem } = await import('@renderer/components/bots/BotTranscriptItem')
const { TranscriptBubble } = await import('../src/remote-web/src/components/TranscriptView')
const { useBots } = await import('@renderer/state/botStore')
const { useRemoteBots } = await import('../src/remote-web/src/store')

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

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

    // Custom bot tool & MCP tool capture (>4,000 chars) in bot mode
    const longSkillContent = '# Procedure\n' + 'step detail\n'.repeat(450) + 'SKILL_END_MARKER'
    const customAndMcpEvents: AgentChatEvent[] = []
    forwardAgentSessionEvent(
      {
        type: 'tool_execution_start',
        toolCallId: 'tc-custom-skill',
        toolName: 'add_skill',
        args: { name: 'deploy-release', description: 'Deploy safely', content: longSkillContent },
      } as Parameters<typeof forwardAgentSessionEvent>[0],
      (ev) => customAndMcpEvents.push(ev),
      undefined,
      { captureFullDetails: true },
    )
    forwardAgentSessionEvent(
      {
        type: 'tool_execution_end',
        toolCallId: 'tc-custom-skill',
        toolName: 'add_skill',
        isError: false,
        result: { content: [{ type: 'text', text: 'Saved skill ' + 'S'.repeat(4_500) + 'CUSTOM_OUT_END' }] },
      } as Parameters<typeof forwardAgentSessionEvent>[0],
      (ev) => customAndMcpEvents.push(ev),
      undefined,
      { captureFullDetails: true },
    )
    forwardAgentSessionEvent(
      {
        type: 'tool_execution_start',
        toolCallId: 'tc-mcp-linear',
        toolName: 'mcp__linear__create_issue',
        args: { team: 'ENG', title: 'Fix bug', description: 'D'.repeat(5_200) + 'MCP_ARG_END' },
      } as Parameters<typeof forwardAgentSessionEvent>[0],
      (ev) => customAndMcpEvents.push(ev),
      undefined,
      { captureFullDetails: true },
    )
    forwardAgentSessionEvent(
      {
        type: 'tool_execution_end',
        toolCallId: 'tc-mcp-linear',
        toolName: 'mcp__linear__create_issue',
        isError: false,
        result: { content: [{ type: 'text', text: 'Issue created: ' + 'M'.repeat(5_200) + 'MCP_OUT_END' }] },
      } as Parameters<typeof forwardAgentSessionEvent>[0],
      (ev) => customAndMcpEvents.push(ev),
      undefined,
      { captureFullDetails: true },
    )
    const customStart = customAndMcpEvents[0] as Extract<AgentChatEvent, { type: 'tool_start' }>
    const customEnd = customAndMcpEvents[1] as Extract<AgentChatEvent, { type: 'tool_end' }>
    const mcpStart = customAndMcpEvents[2] as Extract<AgentChatEvent, { type: 'tool_start' }>
    const mcpEnd = customAndMcpEvents[3] as Extract<AgentChatEvent, { type: 'tool_end' }>
    expect(customStart.hasRawArgs).toBe(true)
    expect(JSON.parse(customStart.rawArgs!)).toMatchObject({ name: 'deploy-release', content: longSkillContent })
    expect(customEnd.output).toContain('CUSTOM_OUT_END')
    expect(mcpStart.hasRawArgs).toBe(true)
    expect(JSON.parse(mcpStart.rawArgs!)).toMatchObject({ team: 'ENG' })
    expect(mcpStart.rawArgs).toContain('MCP_ARG_END')
    expect(mcpEnd.output).toContain('MCP_OUT_END')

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

    // Defensive Remote Web sanitizers strip rawArgs unconditionally (even when messageId is absent).
    const sanitizedTranscript = sanitizeTranscriptForWeb({ items: [item], busy: false }, 'bot-1')
    expect((sanitizedTranscript.items[0] as Extract<AgentTranscriptItem, { kind: 'tool' }>).rawArgs).toBeUndefined()
    const sanitizedEventWithId = sanitizeChatEventForWeb(
      { type: 'tool_start', id: 'tc-1', messageId: '42', name: 'write', summary: 'x', rawArgs },
      'bot-1',
    ) as Extract<AgentChatEvent, { type: 'tool_start' }>
    expect(sanitizedEventWithId.rawArgs).toBeUndefined()
    expect(sanitizedEventWithId.hasRawArgs).toBe(true)
    expect(sanitizedEventWithId.inputTruncated).toBe(true)
    expect(sanitizedEventWithId.inputTotalChars).toBe(rawArgs.length)

    const sanitizedEventWithoutId = sanitizeChatEventForWeb(
      { type: 'tool_start', id: 'tc-no-id', name: 'write', summary: 'x', rawArgs },
      'bot-1',
    ) as Extract<AgentChatEvent, { type: 'tool_start' }>
    expect(sanitizedEventWithoutId.rawArgs).toBeUndefined()
    expect(sanitizedEventWithoutId.hasRawArgs).toBe(true)
    expect(sanitizedEventWithoutId.rawArgsTotalChars).toBe(rawArgs.length)
    expect(sanitizedEventWithoutId.inputTruncated).toBeUndefined()
    expect(sanitizedEventWithoutId.inputTotalChars).toBeUndefined()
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

  it('invalidates cached AND in-flight tool details in Desktop botStore on tool_end, conversation clear, and reset', async () => {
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

    // 1. In-flight running-state detail fetch when tool_end arrives: must not overwrite cache or capture post-tool_end calls.
    const staleRunningDeferred = createDeferred<BotToolOutputDetail | null>()
    const freshCompletedDeferred = createDeferred<BotToolOutputDetail | null>()
    botsApiMock.getToolOutput
      .mockReturnValueOnce(staleRunningDeferred.promise)
      .mockReturnValueOnce(freshCompletedDeferred.promise)

    const pStale = useBots.getState().loadToolOutput(botId, 77)
    expect(botsApiMock.getToolOutput).toHaveBeenCalledTimes(1)

    // tool_end arrives BEFORE staleRunningDeferred resolves!
    useBots.getState().observeEvent(botId, {
      type: 'tool_end',
      id: 'tc-live-1',
      messageId: '77',
      isError: false,
      output: 'preview…',
      outputTruncated: true,
      outputTotalChars: 2000,
    })
    await new Promise((r) => setTimeout(r, 40))

    // Post-tool_end fetch must start a fresh IPC request rather than deduping onto the stale in-flight promise.
    const pFresh = useBots.getState().loadToolOutput(botId, 77)
    expect(botsApiMock.getToolOutput).toHaveBeenCalledTimes(2)

    freshCompletedDeferred.resolve({
      messageId: 77,
      toolCallId: 'tc-live-1',
      rawArgs: '{\n  "command": "sleep 1 && echo done"\n}',
      hasRawArgs: true,
      output: 'COMPLETED_OUTPUT',
    })
    expect((await pFresh)?.output).toBe('COMPLETED_OUTPUT')
    expect(useBots.getState().toolOutputsByBot[botId]?.[77]?.output).toBe('COMPLETED_OUTPUT')

    // Late resolution of stale running promise must return null and MUST NOT overwrite the completed cache!
    staleRunningDeferred.resolve({
      messageId: 77,
      toolCallId: 'tc-live-1',
      rawArgs: '{\n  "command": "sleep 1 && echo done"\n}',
      hasRawArgs: true,
      output: '',
    })
    expect(await pStale).toBeNull()
    expect(useBots.getState().toolOutputsByBot[botId]?.[77]?.output).toBe('COMPLETED_OUTPUT')

    // 2. Conversation clear invalidates in-flight fetches so stale promises cannot repopulate cache.
    const clearDeferred = createDeferred<BotToolOutputDetail | null>()
    botsApiMock.getToolOutput.mockReturnValueOnce(clearDeferred.promise)
    const pBeforeClear = useBots.getState().loadToolOutput(botId, 88)
    useBots.getState().observeConversationCleared({
      botId,
      clearedAt: Date.now(),
      deletedMessages: 1,
      deletedPins: 0,
      deletedAttachments: 0,
      purgedQueued: 0,
    })
    clearDeferred.resolve({ messageId: 88, toolCallId: 'tc-88', output: 'stale-after-clear' })
    expect(await pBeforeClear).toBeNull()
    expect(useBots.getState().toolOutputsByBot[botId]?.[88]).toBeUndefined()

    // 3. Store reset invalidates in-flight fetches too.
    const resetDeferred = createDeferred<BotToolOutputDetail | null>()
    botsApiMock.getToolOutput.mockReturnValueOnce(resetDeferred.promise)
    const pBeforeReset = useBots.getState().loadToolOutput(botId, 99)
    useBots.getState().reset()
    resetDeferred.resolve({ messageId: 99, toolCallId: 'tc-99', output: 'stale-after-reset' })
    expect(await pBeforeReset).toBeNull()
    expect(useBots.getState().toolOutputsByBot[botId]?.[99]).toBeUndefined()
  })

  it('invalidates cached AND in-flight tool details in Remote Web store on tool_end, conversation clear, and handleUnauthorized', async () => {
    vi.clearAllMocks()
    useRemoteBots.getState().handleUnauthorized('reset')

    // Connect SSE stream through bootstrap so remoteSseEventHandler is wired.
    await useRemoteBots.getState().bootstrap()
    expect(remoteSseEventHandler).not.toBeNull()

    const botId = 'bot-rw-race'
    useRemoteBots.setState({
      transcripts: {
        [botId]: applyAgentChatEvent(EMPTY_TRANSCRIPT, {
          type: 'tool_start',
          id: 'tc-rw-live',
          messageId: '501',
          name: 'bash',
          summary: 'echo working',
          hasRawArgs: true,
          inputTruncated: true,
          inputTotalChars: 30,
        }),
      },
    })

    // 1. In-flight running fetch interrupted by SSE tool_end.
    const staleDeferred = createDeferred<BotToolOutputDetail | null>()
    const freshDeferred = createDeferred<BotToolOutputDetail | null>()
    remoteApiMock.getToolOutput
      .mockReturnValueOnce(staleDeferred.promise)
      .mockReturnValueOnce(freshDeferred.promise)

    const pStale = useRemoteBots.getState().loadToolOutput(botId, 501)
    expect(remoteApiMock.getToolOutput).toHaveBeenCalledTimes(1)

    remoteSseEventHandler!('bots:event', {
      botId,
      event: {
        type: 'tool_end',
        id: 'tc-rw-live',
        messageId: '501',
        isError: false,
        output: 'preview…',
        outputTruncated: true,
        outputTotalChars: 3000,
      },
    })
    await new Promise((r) => setTimeout(r, 40))

    const pFresh = useRemoteBots.getState().loadToolOutput(botId, 501)
    expect(remoteApiMock.getToolOutput).toHaveBeenCalledTimes(2)

    freshDeferred.resolve({
      messageId: 501,
      toolCallId: 'tc-rw-live',
      rawArgs: '{\n  "command": "echo working"\n}',
      hasRawArgs: true,
      output: 'RW_COMPLETED_OUTPUT',
    })
    expect((await pFresh)?.output).toBe('RW_COMPLETED_OUTPUT')

    staleDeferred.resolve({
      messageId: 501,
      toolCallId: 'tc-rw-live',
      rawArgs: '{\n  "command": "echo working"\n}',
      hasRawArgs: true,
      output: '',
    })
    expect(await pStale).toBeNull()
    expect(useRemoteBots.getState().toolOutputsByBot[botId]?.[501]?.output).toBe('RW_COMPLETED_OUTPUT')

    // 2. SSE bots:conversation-cleared invalidates in-flight fetches.
    const clearDeferred = createDeferred<BotToolOutputDetail | null>()
    remoteApiMock.getToolOutput.mockReturnValueOnce(clearDeferred.promise)
    const pClear = useRemoteBots.getState().loadToolOutput(botId, 502)
    remoteSseEventHandler!('bots:conversation-cleared', {
      botId,
      clearedAt: Date.now(),
      deletedMessages: 1,
      deletedPins: 0,
      deletedAttachments: 0,
      purgedQueued: 0,
    })
    clearDeferred.resolve({ messageId: 502, toolCallId: 'tc-502', output: 'stale' })
    expect(await pClear).toBeNull()
    expect(useRemoteBots.getState().toolOutputsByBot[botId]?.[502]).toBeUndefined()

    // 3. handleUnauthorized invalidates in-flight fetches.
    const unauthDeferred = createDeferred<BotToolOutputDetail | null>()
    remoteApiMock.getToolOutput.mockReturnValueOnce(unauthDeferred.promise)
    const pUnauth = useRemoteBots.getState().loadToolOutput(botId, 503)
    useRemoteBots.getState().handleUnauthorized('expired')
    unauthDeferred.resolve({ messageId: 503, toolCallId: 'tc-503', output: 'stale' })
    expect(await pUnauth).toBeNull()
    expect(useRemoteBots.getState().toolOutputsByBot[botId]?.[503]).toBeUndefined()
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

      // Unhydrated initial mount or failed-fetch state (needsFetch: true, loadingFull: false): must NOT render wrong preview-length truncation counts or legacy note!
      const unhydratedPreviewItem: Extract<AgentTranscriptItem, { kind: 'tool' }> = {
        ...botToolItem,
        rawArgsTruncated: true,
        rawArgsTotalChars: 270_000,
        outputStorageTruncated: true,
        outputTotalChars: 310_000,
      }
      const unhydratedDialogHtml = renderToStaticMarkup(
        createElement(ToolDetailDialog, {
          item: unhydratedPreviewItem,
          resolved: resolveToolCallDetails(unhydratedPreviewItem),
          actorLabel: 'Builder',
          loadingFull: false,
          needsFetch: true,
          loadFullError: 'Temporary network error',
          onRetryLoad: vi.fn(),
          copyStates: { all: 'idle', input: 'idle', output: 'idle' },
          onCopyAll: vi.fn(),
          onCopyInput: vi.fn(),
          onCopyOutput: vi.fn(),
          onClose: vi.fn(),
          variant,
          testIdPrefix: 'bot',
        }),
      )
      expect(unhydratedDialogHtml).toContain('Temporary network error')
      expect(unhydratedDialogHtml).not.toContain('truncated at safety limit')
      expect(unhydratedDialogHtml).not.toContain(LEGACY_TOOL_ARGS_UNAVAILABLE_NOTE)

      const dialogHtml = renderToStaticMarkup(
        createElement(ToolDetailDialog, {
          item: botToolItem,
          resolved: resolvedCapped,
          actorLabel: 'Builder',
          loadingFull: false,
          needsFetch: false,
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

  it('captures >4k and safety-capped CLI/Antigravity built-in and MCP tool calls without double-truncating displayInput', async () => {
    const homeDir = await makeTempDir('opengit-cli-tool-capture-')
    const adapter = createAntigravityCliBotAdapter({ antigravityBin: process.execPath })
    const registry = new BotToolRegistry()
    const mcpBridge = createBotMcpBridgeServer()
    cleanups.push(() => mcpBridge.close())

    let spoolPath = ''
    let ptySeq = 0
    let ptyScrollback = ''
    let ptyLive = true
    const dataListeners = new Set<(chunk: string, seq: number) => void>()
    const exitListeners = new Set<(info: { exitCode: number; signal?: number }) => void>()
    const fakePty: ReturnType<NonNullable<CreateCliBotSessionHandleOptions['createPty']>> = {
      pid: 4242,
      cols: 120,
      rows: 40,
      isLive: () => ptyLive,
      write: () => {},
      writePrompt: async () => true,
      resize: () => {},
      getScrollback: () => ptyScrollback,
      getScrollbackSnapshot: () => ({ data: ptyScrollback, seq: ptySeq }),
      kill: async () => {
        if (!ptyLive) return
        ptyLive = false
        for (const cb of exitListeners) cb({ exitCode: 0 })
      },
      onData: (cb) => {
        dataListeners.add(cb)
        return () => dataListeners.delete(cb)
      },
      onExit: (cb) => {
        exitListeners.add(cb)
        return () => exitListeners.delete(cb)
      },
    }

    const handle = await createCliBotSessionHandle({
      botId: 'bot-cli-196',
      getBotName: () => 'CLI Bot',
      homeDir,
      harnessId: 'antigravity',
      adapter,
      mcpBridge,
      registry,
      getProfileIdentity: () => defaultBotProfileIdentity(),
      initialModel: null,
      initialReasoningEffort: null,
      initialConversationId: null,
      createPty: (opts) => {
        spoolPath = opts.env?.OPENGIT_CLI_BOT_SPOOL ?? ''
        setTimeout(() => {
          const chunk = 'Antigravity ready\n❯ '
          ptyScrollback += chunk
          ptySeq += 1
          for (const cb of dataListeners) cb(chunk, ptySeq)
        }, 10)
        return fakePty
      },
      timings: {
        readyAfterOutputMs: 25,
        mcpReadinessTimeoutMs: 0,
        activeSyncPollMs: 25,
        submitDelayMs: 10,
      },
    })
    cleanups.push(() => handle.dispose())

    const events: AgentChatEvent[] = []
    handle.subscribe((ev) => {
      if ('type' in ev) events.push(ev as AgentChatEvent)
    })

    const longBuiltinContent = 'export const x = "' + 'K'.repeat(5_500) + 'CLI_BUILTIN_TAIL";'
    const longBuiltinOutput = 'WROTE_FILE_' + 'O'.repeat(5_500) + '_CLI_OUT_TAIL'
    const longMcpArg = 'M'.repeat(5_200) + 'CLI_MCP_ARG_TAIL'
    const hugeMcpOutput = 'H'.repeat(MAX_BOT_TOOL_DETAIL_CHARS + 2_048)

    const promptPromise = handle.prompt('Run built-in and MCP tools')
    await vi.waitFor(() => expect(spoolPath).toBeTruthy(), { timeout: 3_000 })

    // Emit PreToolUse / PostToolUse hooks for:
    // 1) Built-in `write` (exercises cliBotBackend.ts raw fallback displayInput <= 600 & single `…`, never `……`)
    // 2) Antigravity `write_file` (>4k args + >4k output)
    // 3) `call_mcp_tool` (normalized MCP tool with >4k args and >262,144 safety-cap output)
    // 4) `mcp:linear/create_issue` (>4k args)
    const hookLines = [
      JSON.stringify({
        hookEventName: 'PreToolUse',
        conversationId: 'conv-cli-196',
        toolCall: { id: 'cli-write-fallback-1', name: 'write', args: { path: 'src/big.ts', content: longBuiltinContent } },
      }),
      JSON.stringify({
        hookEventName: 'PostToolUse',
        conversationId: 'conv-cli-196',
        toolCall: { id: 'cli-write-fallback-1', name: 'write', args: { path: 'src/big.ts', content: longBuiltinContent } },
        output: longBuiltinOutput,
      }),
      JSON.stringify({
        hookEventName: 'PreToolUse',
        conversationId: 'conv-cli-196',
        toolCall: { id: 'cli-builtin-1', name: 'write_file', args: { path: 'src/big2.ts', content: longBuiltinContent } },
      }),
      JSON.stringify({
        hookEventName: 'PostToolUse',
        conversationId: 'conv-cli-196',
        toolCall: { id: 'cli-builtin-1', name: 'write_file', args: { path: 'src/big2.ts', content: longBuiltinContent } },
        output: longBuiltinOutput,
      }),
      JSON.stringify({
        hookEventName: 'PreToolUse',
        conversationId: 'conv-cli-196',
        toolCall: {
          id: 'cli-mcp-1',
          name: 'call_mcp_tool',
          args: { ServerName: 'github', ToolName: 'create_comment', Arguments: { body: longMcpArg } },
        },
      }),
      JSON.stringify({
        hookEventName: 'PostToolUse',
        conversationId: 'conv-cli-196',
        toolCall: {
          id: 'cli-mcp-1',
          name: 'call_mcp_tool',
          args: { ServerName: 'github', ToolName: 'create_comment', Arguments: { body: longMcpArg } },
        },
        output: hugeMcpOutput,
      }),
      JSON.stringify({
        hookEventName: 'PreToolUse',
        conversationId: 'conv-cli-196',
        toolCall: {
          id: 'cli-mcp-2',
          name: 'mcp:linear/create_issue',
          args: { title: 'Big issue', description: longMcpArg },
        },
      }),
      JSON.stringify({
        hookEventName: 'PostToolUse',
        conversationId: 'conv-cli-196',
        toolCall: {
          id: 'cli-mcp-2',
          name: 'mcp:linear/create_issue',
          args: { title: 'Big issue', description: longMcpArg },
        },
        output: 'Created linear issue',
      }),
      JSON.stringify({
        hookEventName: 'Stop',
        conversationId: 'conv-cli-196',
        fullyIdle: true,
        lastAssistantMessage: 'All CLI tools finished.',
      }),
    ]
    await fs.appendFile(spoolPath, hookLines.join('\n') + '\n', 'utf8')
    await promptPromise

    const writeFallbackStart = events.find(
      (e): e is Extract<AgentChatEvent, { type: 'tool_start' }> =>
        e.type === 'tool_start' && e.id === 'cli-write-fallback-1',
    )!
    expect(writeFallbackStart).toBeDefined()
    expect(writeFallbackStart.name).toBe('write')
    expect(writeFallbackStart.summary).toBe('src/big.ts')
    // Pi displayInput parity: built-in `write` leaves display `input` undefined while persisting full `rawArgs`.
    expect(writeFallbackStart.input).toBeUndefined()
    expect(writeFallbackStart.hasRawArgs).toBe(true)
    expect(writeFallbackStart.rawArgs).toContain('CLI_BUILTIN_TAIL')

    // Verify transport compaction strips rawArgs without fabricating truncated display input for `write`.
    const compactedFallbackStart = compactToolEventForTransport(writeFallbackStart, '100') as Extract<
      AgentChatEvent,
      { type: 'tool_start' }
    >
    expect(compactedFallbackStart.rawArgs).toBeUndefined()
    expect(compactedFallbackStart.hasRawArgs).toBe(true)
    expect(compactedFallbackStart.inputTruncated).toBe(true)

    const builtinStart = events.find(
      (e): e is Extract<AgentChatEvent, { type: 'tool_start' }> => e.type === 'tool_start' && e.id === 'cli-builtin-1',
    )!
    const builtinEnd = events.find(
      (e): e is Extract<AgentChatEvent, { type: 'tool_end' }> => e.type === 'tool_end' && e.id === 'cli-builtin-1',
    )!
    expect(builtinStart).toBeDefined()
    expect(builtinStart.name).toBe('write')
    expect(builtinStart.rawToolName).toBe('write_file')
    expect(builtinStart.summary).toBe('src/big2.ts')
    expect(builtinStart.input).toBeUndefined()
    expect(builtinStart.hasRawArgs).toBe(true)
    expect(builtinStart.rawArgs).toContain('CLI_BUILTIN_TAIL')
    const compactedStart = compactToolEventForTransport(builtinStart, '101') as Extract<
      AgentChatEvent,
      { type: 'tool_start' }
    >
    expect(compactedStart.rawArgs).toBeUndefined()
    expect(compactedStart.hasRawArgs).toBe(true)
    expect(builtinEnd.output).toBe(longBuiltinOutput)
    expect(builtinEnd.outputTotalChars).toBe(longBuiltinOutput.length)

    // Normalized `call_mcp_tool` -> `github/create_comment` with >4k rawArgs and >262,144 safety-cap output.
    const mcp1Start = events.find(
      (e): e is Extract<AgentChatEvent, { type: 'tool_start' }> => e.type === 'tool_start' && e.id === 'cli-mcp-1',
    )!
    const mcp1End = events.find(
      (e): e is Extract<AgentChatEvent, { type: 'tool_end' }> => e.type === 'tool_end' && e.id === 'cli-mcp-1',
    )!
    expect(mcp1Start.name).toBe('github/create_comment')
    expect(mcp1Start.rawArgs).toContain('CLI_MCP_ARG_TAIL')
    // Verify >600-char toolInput() on MCP/unknown tool compacts cleanly with single ellipsis (never `……`).
    const compactedMcp1 = compactToolEventForTransport(mcp1Start, '102') as Extract<
      AgentChatEvent,
      { type: 'tool_start' }
    >
    expect(compactedMcp1.rawArgs).toBeUndefined()
    expect(compactedMcp1.input!.length).toBeLessThanOrEqual(BOT_TOOL_INPUT_PREVIEW_CHARS + 1)
    expect(compactedMcp1.input!.endsWith('…')).toBe(true)
    expect(compactedMcp1.input!.endsWith('……')).toBe(false)
    expect(mcp1End.output.length).toBe(MAX_BOT_TOOL_DETAIL_CHARS)
    expect(mcp1End.outputTotalChars).toBe(MAX_BOT_TOOL_DETAIL_CHARS + 2_048)
    expect(mcp1End.outputStorageTruncated).toBe(true)

    // Normalized `mcp:linear/create_issue` -> `linear/create_issue` with >4k rawArgs.
    const mcp2Start = events.find(
      (e): e is Extract<AgentChatEvent, { type: 'tool_start' }> => e.type === 'tool_start' && e.id === 'cli-mcp-2',
    )!
    expect(mcp2Start.name).toBe('linear/create_issue')
    expect(mcp2Start.rawArgs).toContain('CLI_MCP_ARG_TAIL')
  })

  it('preserves linked outgoing direct-message tool-row suppression with full rawArgs metadata intact', () => {
    const linkedTool: Extract<AgentTranscriptItem, { kind: 'tool' }> = {
      kind: 'tool',
      id: 'tc-dm-ok',
      messageId: '201',
      name: 'message_bot',
      summary: 'to bot-peer: Hello',
      rawArgs: JSON.stringify({ botId: 'bot-peer', text: 'Hello ' + 'X'.repeat(4_500) }, null, 2),
      hasRawArgs: true,
      rawArgsTotalChars: 4_550,
      status: 'done',
      output: 'Delivered',
      linkedOutgoingMessageId: '202',
    }
    const outgoingRow: Extract<AgentTranscriptItem, { kind: 'outgoing_bot_message' }> = {
      kind: 'outgoing_bot_message',
      id: '202',
      text: 'Hello ' + 'X'.repeat(4_500),
      targetBotId: 'bot-peer',
      targetBotName: 'Peer',
      deliveryStatus: 'delivered',
      toolName: 'message_bot',
      toolCallId: 'tc-dm-ok',
    }
    const failedDmTool: Extract<AgentTranscriptItem, { kind: 'tool' }> = {
      kind: 'tool',
      id: 'tc-dm-err',
      messageId: '203',
      name: 'message_bot',
      summary: 'to bot-missing: Hi',
      rawArgs: JSON.stringify({ botId: 'bot-missing', text: 'Hi' }, null, 2),
      hasRawArgs: true,
      rawArgsTotalChars: 45,
      status: 'error',
      output: 'Target bot not found',
    }

    const compacted = compactTranscriptItemsForPayload([linkedTool, outgoingRow, failedDmTool])
    const visible = visibleTranscriptItems(compacted, false)
    // Linked successful message_bot tool row remains suppressed even with hasRawArgs/inputTruncated set.
    expect(visible.some((v) => v.item.kind === 'tool' && v.item.id === 'tc-dm-ok')).toBe(false)
    // Outgoing direct message bubble stays visible.
    expect(visible.some((v) => v.item.kind === 'outgoing_bot_message' && v.item.id === '202')).toBe(true)
    // Failed message_bot tool call remains visible with full rawArgs fetch metadata.
    const visibleFailed = visible.find((v) => v.item.kind === 'tool' && v.item.id === 'tc-dm-err')?.item as
      | Extract<AgentTranscriptItem, { kind: 'tool' }>
      | undefined
    expect(visibleFailed).toBeDefined()
    expect(visibleFailed?.hasRawArgs).toBe(true)
    expect(visibleFailed?.inputTruncated).toBe(true)
  })

  it('renders already-compacted legacy Antigravity read_file and run_command rows with canonical names, extracted summaries, Command section label, and rawToolName in Desktop ToolItem, ToolDetailDialog, and Remote Web ToolRow (Issue #197)', async () => {
    const { ToolItem } = await import('../src/renderer/src/components/chat/ChatTranscriptItems')
    const { ToolDetailDialog } = await import('../src/renderer/src/components/chat/ToolDetailDialog')
    const { TranscriptBubble } = await import('../src/remote-web/src/components/TranscriptView')

    const legacyRead: Extract<AgentTranscriptItem, { kind: 'tool' }> = {
      kind: 'tool',
      id: 'legacy-read-ui',
      messageId: '301',
      name: 'read_file',
      summary: '{"Path":"/Users/dev/app.ts","StartLine":42,"EndLine":88,"Extra":"' + 'x'.repeat(140),
      input: '{\n  "Path": "/Users/dev/app.ts",\n  "StartLine": 42,\n  "EndLine": 88\n…',
      inputTruncated: true,
      status: 'done',
      output: 'line 42',
    }
    const legacyCmd: Extract<AgentTranscriptItem, { kind: 'tool' }> = {
      kind: 'tool',
      id: 'legacy-cmd-ui',
      messageId: '302',
      name: 'run_command',
      summary: '{"CommandLine":"pnpm --filter opengit typecheck","WaitMsBeforeAsync":5000}',
      status: 'done',
      output: 'ok',
    }

    // Desktop ToolItem renders canonical names and friendly summaries (no raw JSON in header).
    const desktopReadHtml = renderToStaticMarkup(
      createElement(ToolItem, { item: legacyRead, enableToolInspection: true, testIdPrefix: 'bot' }),
    )
    expect(desktopReadHtml).toContain('>read<')
    expect(desktopReadHtml).toContain('/Users/dev/app.ts:42-88')
    expect(desktopReadHtml).not.toContain('{&quot;Path&quot;')

    const desktopCmdHtml = renderToStaticMarkup(
      createElement(ToolItem, { item: legacyCmd, enableToolInspection: true, testIdPrefix: 'bot' }),
    )
    expect(desktopCmdHtml).toContain('>bash<')
    expect(desktopCmdHtml).toContain('pnpm --filter opengit typecheck')
    expect(desktopCmdHtml).not.toContain('{&quot;CommandLine&quot;')

    // Remote Web ToolRow renders identical canonical names & friendly summaries with zero inline styles.
    const sharedRwProps = {
      showThinking: false,
      botId: 'bot-1',
      botName: 'CLI Bot',
      highlighted: false,
      onTogglePin: () => {},
      onQuote: () => {},
      onJumpToMessage: () => {},
      onAnswerApproval: async () => {},
      onPreviewImage: () => {},
      onInspectAttachment: () => {},
    }
    const rwReadHtml = renderToStaticMarkup(
      createElement(TranscriptBubble, {
        ...sharedRwProps,
        item: legacyRead,
      }),
    )
    expect(rwReadHtml).toContain('>read<')
    expect(rwReadHtml).toContain('/Users/dev/app.ts:42-88')
    expect(rwReadHtml).not.toContain('style=')

    const rwCmdHtml = renderToStaticMarkup(
      createElement(TranscriptBubble, {
        ...sharedRwProps,
        item: legacyCmd,
      }),
    )
    expect(rwCmdHtml).toContain('>bash<')
    expect(rwCmdHtml).toContain('pnpm --filter opengit typecheck')
    expect(rwCmdHtml).not.toContain('style=')

    // ToolDetailDialog maps legacy run_command to Command label, displays rawToolName badge, and preserves legacy note.
    const resolvedLegacyCmd = resolveToolCallDetails(legacyCmd, undefined, { treatMissingAsLegacy: true })
    const modalHtml = renderToStaticMarkup(
      createElement(ToolDetailDialog, {
        item: legacyCmd,
        resolved: resolvedLegacyCmd,
        copyStates: { all: 'idle', input: 'idle', output: 'idle' },
        onCopyAll: () => {},
        onCopyInput: () => {},
        onCopyOutput: () => {},
        onClose: () => {},
        variant: 'desktop',
        testIdPrefix: 'bot',
      }),
    )
    expect(modalHtml).toContain('>bash<')
    expect(modalHtml).toContain('>run_command<')
    expect(modalHtml).toContain('>Command<')
    expect(modalHtml).toContain(LEGACY_TOOL_ARGS_UNAVAILABLE_NOTE)
    expect(modalHtml).not.toContain('style=')

    // Diagnostic copy includes canonical Tool, Provider tool, and Command heading.
    const copyText = formatToolDiagnosticCopyText(
      { ...legacyCmd, name: 'bash', rawToolName: 'run_command', summary: 'pnpm --filter opengit typecheck' },
      resolvedLegacyCmd,
    )
    expect(copyText).toContain('Tool: bash')
    expect(copyText).toContain('Provider tool: run_command')
    expect(copyText).toContain('Command:')
  })
})
