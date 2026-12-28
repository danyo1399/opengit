import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  applyAgentChatEvent,
  applyAgentChatEvents,
  EMPTY_TRANSCRIPT,
  toolSummary,
  visibleBotTranscriptItems,
  visibleTranscriptItems,
  type AgentChatEvent,
  type AgentModelInfo,
  type AgentTranscriptItem,
} from '../src/shared/agentChat'
import {
  botAttachmentThumbnailUrl,
  collectPageMessageIds,
  collectReferencedAttachmentIds,
  isQuoteJumpableInBot,
  prependOlderTranscriptItems,
  transcriptHasMessageId,
  type BotMessagePin,
} from '../src/shared/bots'
import {
  EMPTY_BOT_INCREMENTAL_PROJECTION,
  projectBotTranscriptIncremental,
} from '../src/shared/transcriptProjection'
import {
  remoteWebAttachmentThumbnailUrl,
  sanitizeChatEventForWeb,
  sanitizeTranscriptForWeb,
  sanitizeTranscriptPageForWeb,
} from '../src/shared/remoteWeb'
import type {
  AgentBeforeSettleOutcome,
  AgentChatSessionEvent,
  AgentChatSessionHandle,
  AiBackend,
  CreateChatSessionOptions,
} from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { BotToolRegistry } from '../src/main/botToolRegistry'
import { createBotMcpBridgeServer } from '../src/main/botMcpBridge'
import { openBotsDb } from '../src/main/botsDb'
import { createFakeInteractiveAntigravityBin } from './fakeInteractiveAgy'

vi.mock('@renderer/api/client', () => ({
  api: {
    bots: {},
    app: {
      openPath: vi.fn().mockResolvedValue(undefined),
      showItemInFolder: vi.fn().mockResolvedValue(undefined),
    },
  },
  errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
}))

const { BotTranscriptItem } = await import('../src/renderer/src/components/bots/BotTranscriptItem')
const { TranscriptBubble } = await import('../src/remote-web/src/components/TranscriptView')

const tempDirs: string[] = []
const closeables: Array<() => Promise<void> | void> = []

async function makeTempDir(prefix = 'opengit-bot-outgoing-unit-'): Promise<string> {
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
  images: true,
}

function createFakeBotBackend(options: {
  enforceBeforeSettle?: boolean
  onPrompt?: (ctx: {
    sessionId: string
    message: string
    personaPrompt: string
    sessionOptions: CreateChatSessionOptions
    emit: (event: AgentChatSessionEvent) => void
    callTool: (
      toolName: string,
      args: Record<string, unknown>,
      toolCallId?: string,
    ) => Promise<{ text: string; blocked?: boolean; isError?: boolean; details?: unknown; toolCallId: string }>
    stepIndex: number
    isContinuation: boolean
  }) => Promise<AgentBeforeSettleOutcome | void> | AgentBeforeSettleOutcome | void
}) {
  const promptCalls: Array<{ sessionId: string; message: string; personaPrompt: string; isContinuation?: boolean }> = []
  let activeToolCallSeq = 0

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
      throw new Error('not implemented')
    },
    async runReadOnlyTask() {
      throw new Error('not implemented')
    },
    async syncSettings() {},
    shutdown() {},
    async createChatSession(sessionOptions) {
      const sessionId = sessionOptions.sessionId ?? 'session'
      let currentPersona = sessionOptions.personaPrompt ?? ''
      let streaming = false
      const listeners = new Set<(event: AgentChatSessionEvent) => void>()
      const emit = (event: AgentChatSessionEvent) => {
        for (const listener of listeners) listener(event)
      }
      const sessionFile =
        sessionOptions.sessionFile ??
        (sessionOptions.sessionDir ? path.join(sessionOptions.sessionDir, `${sessionId}.jsonl`) : undefined)
      if (sessionFile && !existsSync(sessionFile)) {
        await fs.mkdir(path.dirname(sessionFile), { recursive: true })
        await fs.writeFile(sessionFile, '', 'utf8')
      }

      const callTool = async (
        toolName: string,
        args: Record<string, unknown>,
        toolCallId = `tc-${++activeToolCallSeq}`,
      ) => {
        const decision = await sessionOptions.beforeToolCall({
          toolCallId,
          toolName,
          input: args,
        })
        if (decision?.block) {
          emit({ type: 'tool_start', id: toolCallId, name: toolName, summary: toolSummary(toolName, args) })
          emit({ type: 'tool_end', id: toolCallId, isError: true, output: decision.reason })
          return { text: decision.reason, blocked: true, isError: true, toolCallId }
        }
        const tool = (sessionOptions.toolSet?.customTools ?? sessionOptions.customTools ?? []).find(
          (item) => item.name === toolName,
        )
        if (!tool) throw new Error(`Custom tool ${toolName} not found`)
        emit({ type: 'tool_start', id: toolCallId, name: toolName, summary: toolSummary(toolName, args) })
        const result = await tool.execute(args, undefined, toolCallId)
        emit({ type: 'tool_end', id: toolCallId, isError: Boolean(result.isError), output: result.text })
        return { text: result.text, isError: Boolean(result.isError), details: result.details, toolCallId }
      }

      const handle: AgentChatSessionHandle = {
        get model() {
          return TEST_MODEL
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
          let stepIndex = 0
          let currentMessage = message
          let isContinuation = false
          try {
            while (true) {
              promptCalls.push({ sessionId, message: currentMessage, personaPrompt: currentPersona, isContinuation })
              let stepOutcome: AgentBeforeSettleOutcome = 'completed'
              if (options.onPrompt) {
                const res = await options.onPrompt({
                  sessionId,
                  message: currentMessage,
                  personaPrompt: currentPersona,
                  sessionOptions,
                  emit,
                  callTool,
                  stepIndex,
                  isContinuation,
                })
                if (res) stepOutcome = res
              } else {
                emit({ type: 'text', delta: `ok:${currentMessage}` })
                emit({ type: 'message_end' })
              }
              if (options.enforceBeforeSettle && sessionOptions.beforeSettle) {
                const decision = await sessionOptions.beforeSettle({ outcome: stepOutcome })
                if (decision?.continueMessage) {
                  stepIndex++
                  isContinuation = true
                  currentMessage = decision.continueMessage
                  continue
                }
              }
              break
            }
          } finally {
            streaming = false
            emit({ type: 'settled', aborted: false })
          }
        },
        async steer() {},
        async abort() {
          streaming = false
          emit({ type: 'settled', aborted: true })
        },
        async setModel() {
          return TEST_MODEL
        },
        async syncModel() {},
        setReasoningEffort(effort) {
          return effort
        },
        setPersonaPrompt(prompt) {
          currentPersona = prompt ?? ''
        },
        async compact() {
          emit({ type: 'notice', tone: 'info', text: 'Compacted conversation.' })
          return { summary: 'Compacted conversation.', tokensBefore: 0 }
        },
        getContextStats() {
          return { estimatedTokens: 0, alreadyCompacted: false, hasHistory: false }
        },
        dispose() {
          listeners.clear()
        },
      }
      return handle
    },
  }

  return { backend, promptCalls }
}

describe('Outgoing direct bot messages (Issue #180)', () => {
  it('persists structured outgoing items for delivered & queued message_bot and respond_to_message, with full >4k text, sender attachments, quotes, and zero rows for channel posts / errors / noResponse (FR-1..FR-5, TR-1..TR-5)', async () => {
    const dir = await makeTempDir()
    const extDir = await makeTempDir('opengit-outgoing-ext-')
    const events: Array<{ botId: string; event: AgentChatEvent }> = []

    const externalDocPath = path.join(extDir, 'release-checklist.md')
    await fs.writeFile(externalDocPath, '# Release checklist\n- Verify migrations\n', 'utf8')
    const storedImgPath = path.join(extDir, 'status-shot.png')
    await fs.writeFile(storedImgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))

    // > 4,500 chars to prove full text is persisted (never truncated to tool input's 4,000-char cap).
    const longMarkdownMessage = `## Standing constraint\n\n${'AlphaBravoCharlie '.repeat(260)}TAIL_MARKER_4800`
    expect(longMarkdownMessage.length).toBeGreaterThan(4500)

    let peerBotId = ''
    let subBotId = ''
    let storedAttachmentId = ''
    let parentFirstUserMsgId = 0
    let peerHoldResolve: (() => void) | null = null
    let peerEnteredFirstTurn: (() => void) | null = null
    const peerFirstTurnEntered = new Promise<void>((resolve) => {
      peerEnteredFirstTurn = resolve
    })
    let parentCallResults: Record<string, { text: string; isError?: boolean; details?: unknown; toolCallId: string }> = {}
    let subBotReplied = false
    let peerTurnCount = 0

    const fake = createFakeBotBackend({
      enforceBeforeSettle: true,
      async onPrompt(ctx) {
        if (ctx.sessionId === peerBotId) {
          peerTurnCount++
          if (peerTurnCount === 1) {
            peerEnteredFirstTurn?.()
            await new Promise<void>((resolve) => {
              peerHoldResolve = resolve
            })
            await ctx.callTool('respond_to_message', { noResponse: true })
            return
          }
          // Second (queued) turn closes with noResponse: true -> must NOT create outgoing row on peer!
          await ctx.callTool('respond_to_message', { noResponse: true })
          return
        }

        if (ctx.sessionId === subBotId) {
          // Sub-bot first attempts invalid sibling/self send (must fail and create NO outgoing row),
          // then replies to parent via respond_to_message (must create outgoing row with targetRole='parent').
          await ctx.callTool('message_bot', { botId: peerBotId, text: 'Forbidden peer message from sub-bot' })
          await ctx.callTool('respond_to_message', {
            text: '**Acknowledged**, parent! Standing constraint saved.',
          })
          subBotReplied = true
          return
        }

        // Parent bot turn:
        if (ctx.message.includes('Start outgoing tests')) {
          // 1. Send delivered direct message to sub-bot with >4k Markdown, stored + path-only attachments, and quote.
          parentCallResults.toSub = await ctx.callTool('message_bot', {
            botId: subBotId,
            text: longMarkdownMessage,
            quotedMessageId: parentFirstUserMsgId,
            attachments: [
              { attachmentId: storedAttachmentId },
              { path: externalDocPath, name: 'release-checklist.md', store: false },
            ],
          })

          // 2. Send delivered direct message to peer (starts peer turn 1 which blocks until released).
          parentCallResults.toPeer1 = await ctx.callTool('message_bot', {
            botId: peerBotId,
            text: 'First direct message to peer.',
          })
          await peerFirstTurnEntered

          // 3. Send second direct message to busy peer -> queued!
          parentCallResults.toPeer2 = await ctx.callTool('message_bot', {
            botId: peerBotId,
            text: 'Second queued message to peer.',
          })

          // 4. Send a channel message -> must NOT create an outgoing_bot_message row!
          parentCallResults.channelPost = await ctx.callTool('post_channel_message', {
            botId: subBotId,
            text: 'Channel-only status update',
          })

          // 5. Failed send (self-message) -> must NOT create an outgoing_bot_message row!
          parentCallResults.selfFail = await ctx.callTool('message_bot', {
            botId: ctx.sessionId,
            text: 'Should fail',
          })

          // 6. Failed send (invalid quotedMessageId) -> must NOT create an outgoing_bot_message row!
          parentCallResults.badQuote = await ctx.callTool('message_bot', {
            botId: subBotId,
            text: 'Bad quote test',
            quotedMessageId: 999999,
          })

          // 7. Quote one of our OWN earlier outgoing messages (FR-5: sender-local quotedMessageId validation)!
          const firstOutgoingId = Number((parentCallResults.toSub.details as { outgoingMessageId?: string })?.outgoingMessageId)
          parentCallResults.quoteOutgoing = await ctx.callTool('message_bot', {
            botId: peerBotId,
            text: 'Follow-up quoting my previous outgoing message.',
            quotedMessageId: firstOutgoingId,
          })

          // Release peer now that queued sends are verified.
          peerHoldResolve?.()

          ctx.emit({ type: 'text', delta: 'Finished all direct sends.' })
          ctx.emit({ type: 'message_end' })
          return
        }

        // Parent receives sub-bot's respond_to_message reply -> close with noResponse: true.
        await ctx.callTool('respond_to_message', { noResponse: true })
        ctx.emit({ type: 'text', delta: 'Received sub-bot reply.' })
        ctx.emit({ type: 'message_end' })
      },
    })

    const svc = createBotsApi({
      backend: fake.backend,
      dataDir: () => dir,
      toolCatalog: new BotToolRegistry(),
      emitEvent: (channel, payload) => {
        if (channel === 'bots:event') {
          events.push(payload as { botId: string; event: AgentChatEvent })
        }
      },
    })
    closeables.push(() => svc.shutdown())

    const parent = await svc.api.create({ name: 'Parent Lead', about: 'Coordinates bots.' })
    const peer = await svc.api.create({ name: 'Repo Maintainer', about: 'Peer bot.' })
    peerBotId = peer.id

    // Create sub-bot directly under parent via DB + home setup through create_bot or DB insert.
    // Use parent's store directly to seed a stored attachment on parent and a direct sub-bot.
    const db = svc.getDb()!
    const subHome = path.join(dir, 'bots', 'bot-sub1111111')
    await fs.mkdir(subHome, { recursive: true })
    db.insertBot({
      id: 'bot-sub1111111',
      name: 'Release Worker',
      parentBotId: parent.id,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      about: 'Sub-bot worker.',
      model: null,
      reasoningEffort: null,
      settings: parent.settings,
      piSessionFile: null,
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
    })
    subBotId = 'bot-sub1111111'

    // Seed a stored attachment on parent and a first user message to quote.
    const parentAttDir = path.join(parent.homeDir, 'attachments')
    await fs.mkdir(parentAttDir, { recursive: true })
    const copiedImg = path.join(parentAttDir, '0001-status-shot.png')
    await fs.copyFile(storedImgPath, copiedImg)
    storedAttachmentId = 'att-parent-img-1'
    db.insertAttachment({
      id: storedAttachmentId,
      botId: parent.id,
      messageId: null,
      storedName: '0001-status-shot.png',
      storedPath: copiedImg,
      originalPath: storedImgPath,
      originalName: 'status-shot.png',
      mimeType: 'image/png',
      sizeBytes: 8,
      kind: 'image',
      extractionStatus: 'done',
      extractionError: null,
      extractedText: '',
      imageDescription: 'Status screenshot',
      createdAt: Date.now(),
    })
    parentFirstUserMsgId = db.insertMessage(
      parent.id,
      { kind: 'user', text: 'Original standing instruction from user', origin: { kind: 'user' } },
      Date.now() - 1000,
    )

    await svc.api.prompt(parent.id, 'Start outgoing tests')

    await vi.waitFor(
      () => {
        expect(subBotReplied).toBe(true)
        expect(peerTurnCount).toBeGreaterThanOrEqual(2)
      },
      { timeout: 10_000 },
    )
    // Allow parent's follow-up turn to settle cleanly.
    await vi.waitFor(
      () => {
        const list = db.listMessages(parent.id)
        expect(list.some((m) => m.payload.includes('Received sub-bot reply.'))).toBe(true)
      },
      { timeout: 10_000 },
    )

    // Verify parent's persisted transcript items!
    const parentDetail = await svc.api.open(parent.id)
    const parentOutgoing = parentDetail.transcript.items.filter(
      (i): i is Extract<AgentTranscriptItem, { kind: 'outgoing_bot_message' }> => i.kind === 'outgoing_bot_message',
    )

    // Exactly 4 successful direct sends from parent: toSub, toPeer1, toPeer2 (queued), quoteOutgoing (queued/delivered).
    // Zero outgoing rows for channelPost, selfFail, badQuote, or noResponse!
    expect(parentOutgoing).toHaveLength(4)

    const toSubOut = parentOutgoing.find((m) => m.targetBotId === subBotId)!
    expect(toSubOut).toBeDefined()
    expect(toSubOut.text).toBe(longMarkdownMessage) // FULL untruncated text > 4,500 chars!
    expect(toSubOut.text).toContain('TAIL_MARKER_4800')
    expect(toSubOut.targetBotName).toBe('Release Worker')
    expect(toSubOut.targetRole).toBe('sub-bot')
    expect(toSubOut.deliveryStatus).toBe('delivered')
    expect(toSubOut.toolName).toBe('message_bot')
    expect(toSubOut.toolCallId).toBe(parentCallResults.toSub.toolCallId)
    expect(toSubOut.quote?.messageId).toBe(String(parentFirstUserMsgId))
    expect(isQuoteJumpableInBot(toSubOut.quote!, parent.id)).toBe(true)
    expect(toSubOut.attachments).toHaveLength(2)
    expect(toSubOut.attachments?.[0]).toMatchObject({
      attachmentId: storedAttachmentId,
      name: 'status-shot.png',
      attachmentKind: 'image',
    })
    expect(toSubOut.attachments?.[1]).toMatchObject({
      name: 'release-checklist.md',
      stored: false,
      path: externalDocPath,
    })

    // Verify stored sender attachment was linked to the outgoing message ID in bot_message_attachments!
    const linkedMsgIds = db.listAttachmentMessageIds(parent.id, storedAttachmentId)
    expect(linkedMsgIds).toContain(Number(toSubOut.id))

    // Verify delivered vs queued delivery status on peer sends!
    const toPeer1Out = parentOutgoing.find((m) => m.text === 'First direct message to peer.')!
    expect(toPeer1Out.targetBotId).toBe(peer.id)
    expect(toPeer1Out.targetRole).toBe('peer')
    expect(toPeer1Out.deliveryStatus).toBe('delivered')

    const toPeer2Out = parentOutgoing.find((m) => m.text === 'Second queued message to peer.')!
    expect(toPeer2Out.targetBotId).toBe(peer.id)
    expect(toPeer2Out.deliveryStatus).toBe('queued')

    // Verify quoting an earlier outgoing message succeeded!
    expect(parentCallResults.quoteOutgoing.isError).toBe(false)
    const quoteOut = parentOutgoing.find((m) => m.text === 'Follow-up quoting my previous outgoing message.')!
    expect(quoteOut.quote?.messageId).toBe(toSubOut.id)
    expect(quoteOut.quote?.author).toBe('bot')
    expect(quoteOut.quote?.authorBotId).toBe(parent.id)
    expect(quoteOut.quote?.excerpt).toContain('Standing constraint')

    // Verify sub-bot's respond_to_message created an outgoing row targeting parent with targetRole='parent',
    // and its blocked peer message created NO outgoing row!
    const subDetail = await svc.api.open(subBotId)
    const subOutgoing = subDetail.transcript.items.filter(
      (i): i is Extract<AgentTranscriptItem, { kind: 'outgoing_bot_message' }> => i.kind === 'outgoing_bot_message',
    )
    expect(subOutgoing).toHaveLength(1)
    expect(subOutgoing[0].targetBotId).toBe(parent.id)
    expect(subOutgoing[0].targetBotName).toBe('Parent Lead')
    expect(subOutgoing[0].targetRole).toBe('parent')
    expect(subOutgoing[0].toolName).toBe('respond_to_message')
    expect(subOutgoing[0].text).toBe('**Acknowledged**, parent! Standing constraint saved.')

    // Verify peer's noResponse: true turns created ZERO outgoing rows!
    const peerDetail = await svc.api.open(peer.id)
    const peerOutgoing = peerDetail.transcript.items.filter((i) => i.kind === 'outgoing_bot_message')
    expect(peerOutgoing).toHaveLength(0)

    // Verify linked tool chip suppression in projection (both Show thinking & tool calls OFF and ON),
    // while failed sends remain visible tool errors when Show thinking & tool calls is ON and original tool rows stay in SQLite!
    const hiddenModeProj = visibleBotTranscriptItems(parentDetail.transcript.items, false)
    expect(hiddenModeProj.entries.filter((e) => e.item.kind === 'outgoing_bot_message')).toHaveLength(4)
    expect(
      hiddenModeProj.entries.some((e) => e.item.kind === 'tool' && e.item.id === parentCallResults.toSub.toolCallId),
    ).toBe(false)

    const shownModeProj = visibleBotTranscriptItems(parentDetail.transcript.items, true)
    expect(shownModeProj.entries.filter((e) => e.item.kind === 'outgoing_bot_message')).toHaveLength(4)
    // Linked successful message_bot chips are suppressed even when Show thinking & tool calls is ON!
    expect(
      shownModeProj.entries.some((e) => e.item.kind === 'tool' && e.item.id === parentCallResults.toSub.toolCallId),
    ).toBe(false)
    expect(
      shownModeProj.entries.some((e) => e.item.kind === 'tool' && e.item.id === parentCallResults.toPeer2.toolCallId),
    ).toBe(false)
    // Failed message_bot calls (selfFail, badQuote) and post_channel_message remain visible tool rows!
    expect(
      shownModeProj.entries.some(
        (e) => e.item.kind === 'tool' && e.item.id === parentCallResults.selfFail.toolCallId && e.item.status === 'error',
      ),
    ).toBe(true)
    expect(
      shownModeProj.entries.some(
        (e) => e.item.kind === 'tool' && e.item.id === parentCallResults.badQuote.toolCallId && e.item.status === 'error',
      ),
    ).toBe(true)
    expect(
      shownModeProj.entries.some(
        (e) => e.item.kind === 'tool' && e.item.id === parentCallResults.channelPost.toolCallId,
      ),
    ).toBe(true)

    // Original tool call row STILL persisted in SQLite for audit/FTS/inspector!
    const toolSearchHits = db.searchMessages(parent.id, { kind: 'tool', toolName: 'message_bot' })
    expect(toolSearchHits.length).toBeGreaterThanOrEqual(4)

    // FTS search over outgoing messages finds full tail text, recipient name, and attachment name (FR-5)!
    const tailHits = db.searchMessages(parent.id, { query: 'TAIL_MARKER_4800', kind: 'text' })
    expect(tailHits.map((h) => String(h.id))).toContain(toSubOut.id)

    const recipientHits = await svc.api.searchMessages(parent.id, { query: 'Release Worker' })
    expect(recipientHits.map((h) => String(h.id))).toContain(toSubOut.id)

    const attNameHits = await svc.api.searchMessages(parent.id, { query: 'release-checklist.md' })
    expect(attNameHits.map((h) => String(h.id))).toContain(toSubOut.id)

    // bot_read_message / db.readMessage returns full structured outgoing metadata!
    const readable = db.readMessage(parent.id, Number(toSubOut.id))
    expect(readable?.outgoing).toMatchObject({
      targetBotId: subBotId,
      targetBotName: 'Release Worker',
      targetRole: 'sub-bot',
      deliveryStatus: 'delivered',
      toolName: 'message_bot',
      toolCallId: parentCallResults.toSub.toolCallId,
    })
    expect(readable?.text).toBe(longMarkdownMessage)

    // Pinning an outgoing message works for user pins and bot pins (FR-5)!
    const userPin = db.pinMessage(parent.id, Number(toSubOut.id), { kind: 'user' })
    expect(userPin.alreadyPinned).toBe(false)
    expect(userPin.pin.messageId).toBe(Number(toSubOut.id))
    expect(userPin.pin.role).toBe('assistant')
    expect(userPin.pin.kind).toBe('text')

    const botPin = db.pinMessage(parent.id, Number(toPeer1Out.id), {
      kind: 'bot',
      botId: parent.id,
      name: parent.name,
    })
    expect(botPin.pin.pinnedBy.kind).toBe('bot')

    // Live events were emitted for Desktop and Remote Web!
    const liveOutgoingEvents = events.filter(
      (e) => e.botId === parent.id && e.event.type === 'outgoing_bot_message',
    )
    expect(liveOutgoingEvents).toHaveLength(4)

    // TR-5: Model prompt construction never injects generated outgoing mirror text into subsequent prompts!
    const parentPromptsAfter = fake.promptCalls.filter(
      (c) => c.sessionId === parent.id && !c.message.includes('Start outgoing tests'),
    )
    expect(parentPromptsAfter.length).toBeGreaterThan(0)
    for (const p of parentPromptsAfter) {
      expect(p.message).not.toContain('TAIL_MARKER_4800')
    }

    // FR-8: New conversation clears outgoing messages, pins, and FTS cleanly!
    const cleared = await svc.api.newConversation(parent.id)
    expect(cleared.deletedMessages).toBeGreaterThan(0)
    expect(cleared.deletedPins).toBe(2)
    expect(db.listMessages(parent.id)).toHaveLength(0)
    expect(db.searchMessages(parent.id, { query: 'TAIL_MARKER_4800' })).toHaveLength(0)
  })

  it('persists outgoing items on CLI-backed bot MCP calls and keeps CLI compaction stats unchanged (FR-2, TR-2, TR-5)', async () => {
    const dir = await makeTempDir()
    const mcpBridge = createBotMcpBridgeServer()
    closeables.push(() => mcpBridge.close())

    const fake = createFakeBotBackend({})
    const svc = createBotsApi({
      backend: fake.backend,
      dataDir: () => dir,
      toolCatalog: new BotToolRegistry(),
      emitEvent: () => undefined,
    })
    closeables.push(() => svc.shutdown())

    const cliBot = await svc.api.create({
      name: 'CLI Sender',
      about: 'CLI-backed sender',
      backend: 'cli-agent',
      harnessId: 'antigravity',
    })
    const peer = await svc.api.create({ name: 'Target Peer', about: 'Pi peer bot.' })

    // Simulate MCP bridge invocation (exact shared path used by CLI-backed bots via botMcpBridge).
    const db = svc.getDb()!
    const beforeStats = db.getCliCompactionContextStats(cliBot.id)
    expect(beforeStats.hasHistory).toBe(false)
    expect(beforeStats.estimatedTokens).toBe(0)

    const catalog = new BotToolRegistry()
    // Register communication tools through createBotsApi's internal path by using a live Pi peer?
    // Even better: test MCP bridge toolCallId resolution directly + verify botsDb stats ignore outgoing_bot_message!
    let receivedToolCallId: string | undefined
    catalog.register({
      name: 'message_bot',
      label: 'Message bot',
      category: 'communication',
      approval: 'none',
      description: 'Send direct message',
      parameters: { type: 'object', properties: { botId: { type: 'string' }, text: { type: 'string' } } },
      handler: async (ctx, args) => {
        receivedToolCallId = ctx.toolCallId
        const rec = args as { botId: string; text: string }
        const rowId = db.insertMessage(
          ctx.botId,
          {
            kind: 'outgoing_bot_message',
            text: rec.text,
            targetBotId: rec.botId,
            targetBotName: peer.name,
            targetRole: 'peer',
            deliveryStatus: 'delivered',
            toolName: 'message_bot',
            ...(ctx.toolCallId ? { toolCallId: ctx.toolCallId } : {}),
          },
          Date.now(),
        )
        return { text: 'Delivered', details: { delivered: true, outgoingMessageId: String(rowId) } }
      },
    })

    const binding = await mcpBridge.registerSession({
      botId: cliBot.id,
      getBotName: () => cliBot.name,
      homeDir: cliBot.homeDir,
      registry: catalog,
      getProfileIdentity: () => ({
        profileId: 'default',
        profileName: 'Default',
        authorName: 'Test',
        email: 'test@example.com',
      }),
      emit: () => undefined,
      resolveActiveToolCallId: (name) => (name === 'message_bot' ? 'agy-pretool-call-99' : undefined),
    })

    const res = await fetch(binding.endpointUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${binding.token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'message_bot',
          arguments: { botId: peer.id, text: 'Hello from CLI MCP bridge' },
        },
      }),
    })
    expect(res.status).toBe(200)
    expect(receivedToolCallId).toBe('agy-pretool-call-99')

    // Verify persisted outgoing item carries the resolved Antigravity toolCallId!
    const hydrated = db.hydrateTranscript(cliBot.id)
    const out = hydrated.transcript.items.find((i) => i.kind === 'outgoing_bot_message')
    expect(out?.kind === 'outgoing_bot_message' && out.toolCallId).toBe('agy-pretool-call-99')

    // TR-5: CLI compaction context stats & compactable history MUST ignore outgoing_bot_message mirror rows!
    expect(db.hasCliCompactableHistory(cliBot.id)).toBe(false)
    const afterStats = db.getCliCompactionContextStats(cliBot.id)
    expect(afterStats.hasHistory).toBe(false)
    expect(afterStats.alreadyCompacted).toBe(false)
    expect(afterStats.estimatedTokens).toBe(0)

    // Even after a compaction/reset boundary notice followed only by outgoing_bot_message rows,
    // compactable history remains false and alreadyCompacted only becomes true if real conversational
    // messages existed before the boundary.
    db.insertMessage(
      cliBot.id,
      { kind: 'notice', tone: 'info', text: 'Compacted conversation.' },
      Date.now() + 10,
    )
    db.insertMessage(
      cliBot.id,
      {
        kind: 'outgoing_bot_message',
        text: 'Post-boundary outgoing mirror only',
        targetBotId: peer.id,
        targetBotName: peer.name,
        targetRole: 'peer',
        deliveryStatus: 'delivered',
        toolName: 'message_bot',
        toolCallId: 'agy-pretool-call-100',
      },
      Date.now() + 20,
    )
    expect(db.hasCliCompactableHistory(cliBot.id)).toBe(false)
    const afterEmptyBoundaryStats = db.getCliCompactionContextStats(cliBot.id)
    expect(afterEmptyBoundaryStats.hasHistory).toBe(false)
    expect(afterEmptyBoundaryStats.alreadyCompacted).toBe(false)
    expect(afterEmptyBoundaryStats.estimatedTokens).toBe(0)

    // Now record a real user message, then a compaction notice, then an outgoing_bot_message mirror:
    // alreadyCompacted should be true (real history existed prior to compaction) while hasCliCompactableHistory stays false!
    db.insertMessage(
      cliBot.id,
      { kind: 'user', text: 'Real user prompt before compaction', origin: { kind: 'user' } },
      Date.now() + 30,
    )
    expect(db.hasCliCompactableHistory(cliBot.id)).toBe(true)
    db.insertMessage(
      cliBot.id,
      { kind: 'notice', tone: 'info', text: 'Compacted conversation.' },
      Date.now() + 40,
    )
    db.insertMessage(
      cliBot.id,
      {
        kind: 'outgoing_bot_message',
        text: 'Outgoing mirror after real compaction',
        targetBotId: peer.id,
        targetBotName: peer.name,
        targetRole: 'peer',
        deliveryStatus: 'delivered',
        toolName: 'message_bot',
        toolCallId: 'agy-pretool-call-101',
      },
      Date.now() + 50,
    )
    expect(db.hasCliCompactableHistory(cliBot.id)).toBe(false)
    const afterRealCompactionStats = db.getCliCompactionContextStats(cliBot.id)
    expect(afterRealCompactionStats.hasHistory).toBe(false)
    expect(afterRealCompactionStats.alreadyCompacted).toBe(true)
    expect(afterRealCompactionStats.estimatedTokens).toBe(0)
  })

  it('tracks distinct claimed MCP toolCallIds across multiple CLI message_bot calls in a single turn (parallel failed-then-succeeded and sequential deferred tool_result) without overwriting linked tool rows (FR-2, TR-2, TR-3)', async () => {
    const dir = await makeTempDir('opengit-cli-multi-send-')
    const binDir = await makeTempDir('opengit-cli-multi-send-bin-')
    const fakeCli = await createFakeInteractiveAntigravityBin(binDir)
    const peerReceived: Array<{ peerId: string; message: string }> = []

    const fake = createFakeBotBackend({
      async onPrompt(ctx) {
        peerReceived.push({ peerId: ctx.sessionId, message: ctx.message })
        await ctx.callTool('respond_to_message', { noResponse: true })
        ctx.emit({ type: 'text', delta: 'Ack.' })
        ctx.emit({ type: 'message_end' })
      },
    })

    const svc = createBotsApi({
      backend: fake.backend,
      dataDir: () => dir,
      toolCatalog: new BotToolRegistry(),
      antigravityCliBin: fakeCli.binPath,
      emitEvent: () => undefined,
    })
    closeables.push(() => svc.shutdown())

    const cliSender = await svc.api.create({
      name: 'CLI Multi Sender',
      about: 'Sends multiple direct messages in one turn.',
      backend: 'cli-agent',
      harnessId: 'antigravity',
    })
    const peerA = await svc.api.create({ name: 'Peer Alpha', about: 'First target.' })
    const peerB = await svc.api.create({ name: 'Peer Beta', about: 'Second target.' })

    await fakeCli.setScript({
      conversationId: 'agy-conv-multi-send-1',
      turns: [
        {
          // Turn 1: parallel PreToolUse hooks for 3 message_bot calls:
          // call 0 fails (self-send), call 1 succeeds (Peer Alpha), call 2 succeeds (Peer Beta).
          parallelMcpCalls: true,
          mcpCalls: [
            { name: 'message_bot', args: { botId: cliSender.id, text: 'Self send should fail' } },
            { name: 'message_bot', args: { botId: peerA.id, text: 'Parallel direct message to Alpha' } },
            { name: 'message_bot', args: { botId: peerB.id, text: 'Parallel direct message to Beta' } },
          ],
          response: 'Turn 1 multi-send complete.',
        },
        {
          // Turn 2: sequential calls where PostToolUse fires before transcript tool_result is written
          // (so the first call stays in activeTools while the second call runs).
          deferToolResults: true,
          mcpCalls: [
            { name: 'message_bot', args: { botId: peerA.id, text: 'Sequential deferred message 1' } },
            { name: 'message_bot', args: { botId: peerB.id, text: 'Sequential deferred message 2' } },
          ],
          response: 'Turn 2 sequential deferred multi-send complete.',
        },
      ],
    })

    // Turn 1: failed + 2 succeeded parallel message_bot calls in one CLI turn.
    await svc.api.prompt(cliSender.id, 'Send turn 1 direct messages')
    await vi.waitFor(
      async () => {
        const d = await svc.api.open(cliSender.id)
        expect(d.bot.busy).toBe(false)
        expect(
          d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Turn 1 multi-send complete.')),
        ).toBe(true)
      },
      { timeout: 15_000 },
    )

    const detail1 = await svc.api.open(cliSender.id)
    const outgoing1 = detail1.transcript.items.filter(
      (i): i is Extract<AgentTranscriptItem, { kind: 'outgoing_bot_message' }> => i.kind === 'outgoing_bot_message',
    )
    expect(outgoing1).toHaveLength(2)
    expect(outgoing1.map((o) => o.toolCallId)).toEqual(['tc_0_1', 'tc_0_2'])

    const msgTools1 = detail1.transcript.items.filter(
      (i): i is Extract<AgentTranscriptItem, { kind: 'tool' }> => i.kind === 'tool' && i.name === 'message_bot',
    )
    expect(msgTools1).toHaveLength(3)
    const failedTool = msgTools1.find((t) => t.id === 'tc_0_0')!
    const okTool1 = msgTools1.find((t) => t.id === 'tc_0_1')!
    const okTool2 = msgTools1.find((t) => t.id === 'tc_0_2')!
    expect(failedTool.status).toBe('error')
    expect(failedTool.linkedOutgoingMessageId).toBeUndefined()
    expect(okTool1.status).toBe('done')
    expect(okTool1.linkedOutgoingMessageId).toBe(outgoing1[0].id)
    expect(okTool2.status).toBe('done')
    expect(okTool2.linkedOutgoingMessageId).toBe(outgoing1[1].id)

    // With Show thinking & tool calls ON: failed tc_0_0 remains visible, BOTH tc_0_1 and tc_0_2 are suppressed!
    const shown1 = visibleBotTranscriptItems(detail1.transcript.items, true)
    const visibleMsgTools1 = shown1.entries.filter((e) => e.item.kind === 'tool' && e.item.name === 'message_bot')
    expect(visibleMsgTools1).toHaveLength(1)
    expect(visibleMsgTools1[0].item.kind === 'tool' && visibleMsgTools1[0].item.id).toBe('tc_0_0')
    expect(shown1.entries.filter((e) => e.item.kind === 'outgoing_bot_message')).toHaveLength(2)

    // Turn 2: two sequential message_bot calls where PostToolUse keeps tc_1_0 in activeTools during tc_1_1.
    await svc.api.prompt(cliSender.id, 'Send turn 2 sequential messages')
    await vi.waitFor(
      async () => {
        const d = await svc.api.open(cliSender.id)
        expect(d.bot.busy).toBe(false)
        expect(
          d.transcript.items.some(
            (i) => i.kind === 'assistant' && i.text.includes('Turn 2 sequential deferred multi-send complete.'),
          ),
        ).toBe(true)
      },
      { timeout: 15_000 },
    )

    const detail2 = await svc.api.open(cliSender.id)
    const outgoing2 = detail2.transcript.items.filter(
      (i): i is Extract<AgentTranscriptItem, { kind: 'outgoing_bot_message' }> => i.kind === 'outgoing_bot_message',
    )
    expect(outgoing2).toHaveLength(4)
    expect(outgoing2.slice(2).map((o) => o.toolCallId)).toEqual(['tc_1_0', 'tc_1_1'])

    const shown2 = visibleBotTranscriptItems(detail2.transcript.items, true)
    const visibleMsgTools2 = shown2.entries.filter((e) => e.item.kind === 'tool' && e.item.name === 'message_bot')
    // Only the failed tc_0_0 tool row remains visible; all 4 successful sends have their generic chips suppressed!
    expect(visibleMsgTools2).toHaveLength(1)
    expect(visibleMsgTools2[0].item.kind === 'tool' && visibleMsgTools2[0].item.id).toBe('tc_0_0')
    expect(shown2.entries.filter((e) => e.item.kind === 'outgoing_bot_message')).toHaveLength(4)
    expect(peerReceived.length).toBeGreaterThanOrEqual(4)
  })

  it('suppresses linked tool chips incrementally across live updates, CLI tool_end reconciliation, and paginated prepends while preserving unlinked/legacy tool rows (TR-3, FR-4, FR-8)', () => {
    // 1. Live sequence: tool_start -> outgoing_bot_message -> tool_end
    let transcript = EMPTY_TRANSCRIPT
    let proj = projectBotTranscriptIncremental(EMPTY_BOT_INCREMENTAL_PROJECTION, transcript.items, true, 'bot-1')

    transcript = applyAgentChatEvent(transcript, {
      type: 'tool_start',
      id: 'tc-live-1',
      name: 'message_bot',
      summary: 'to bot-2: Hello',
      at: 1000,
    })
    proj = projectBotTranscriptIncremental(proj, transcript.items, true, 'bot-1')
    expect(proj.entries).toHaveLength(1)
    expect(proj.entries[0].item.kind).toBe('tool')

    transcript = applyAgentChatEvent(transcript, {
      type: 'outgoing_bot_message',
      messageId: '42',
      text: 'Hello full markdown',
      targetBotId: 'bot-2',
      targetBotName: 'Worker',
      deliveryStatus: 'delivered',
      toolName: 'message_bot',
      toolCallId: 'tc-live-1',
      at: 1005,
    })
    proj = projectBotTranscriptIncremental(proj, transcript.items, true, 'bot-1')
    // Tool chip immediately suppressed; outgoing bubble is visible and indexed by ID!
    expect(proj.entries).toHaveLength(1)
    expect(proj.entries[0].item.kind).toBe('outgoing_bot_message')
    expect(proj.itemById.get('42')?.kind).toBe('outgoing_bot_message')
    expect(proj.visibleIndexByMessageId.get('42')).toBe(0)

    transcript = applyAgentChatEvent(transcript, {
      type: 'tool_end',
      id: 'tc-live-1',
      isError: false,
      output: 'Delivered',
      at: 1010,
    })
    proj = projectBotTranscriptIncremental(proj, transcript.items, true, 'bot-1')
    expect(proj.entries).toHaveLength(1)
    expect(proj.entries[0].item.kind).toBe('outgoing_bot_message')

    // 2. CLI transcript-sync reconciliation: outgoing arrives first (mcp_1), then tool_start + tool_end(linkedOutgoingMessageId)
    let cliTranscript = applyAgentChatEvents(EMPTY_TRANSCRIPT, [
      {
        type: 'outgoing_bot_message',
        messageId: '50',
        text: 'Reply from CLI',
        targetBotId: 'bot-parent',
        targetBotName: 'Parent',
        deliveryStatus: 'delivered',
        toolName: 'respond_to_message',
        toolCallId: 'mcp_abc',
        at: 2000,
      },
      {
        type: 'tool_start',
        id: 'agy-step-1',
        name: 'respond_to_message',
        summary: 'Reply from CLI',
        at: 2001,
      },
    ])
    let cliProj = projectBotTranscriptIncremental(null, cliTranscript.items, true, 'cli-1')
    expect(cliProj.entries).toHaveLength(2) // Briefly visible before tool_end links it.

    cliTranscript = applyAgentChatEvent(cliTranscript, {
      type: 'tool_end',
      id: 'agy-step-1',
      isError: false,
      output: 'Direct response delivered',
      linkedOutgoingMessageId: '50',
      at: 2002,
    })
    cliProj = projectBotTranscriptIncremental(cliProj, cliTranscript.items, true, 'cli-1')
    expect(cliProj.entries).toHaveLength(1)
    expect(cliProj.entries[0].item.kind).toBe('outgoing_bot_message')

    // 2b. Guard against overwriting an already-linked tool row if a duplicate toolCallId arrives.
    const dupLinked = applyAgentChatEvents(EMPTY_TRANSCRIPT, [
      {
        type: 'tool_start',
        id: 'tc-shared-guard',
        name: 'message_bot',
        summary: 'to bot-2: First',
        at: 2500,
      },
      {
        type: 'outgoing_bot_message',
        messageId: '201',
        text: 'First outgoing',
        targetBotId: 'bot-2',
        targetBotName: 'Worker',
        deliveryStatus: 'delivered',
        toolName: 'message_bot',
        toolCallId: 'tc-shared-guard',
        at: 2501,
      },
      {
        type: 'outgoing_bot_message',
        messageId: '202',
        text: 'Second outgoing with colliding toolCallId',
        targetBotId: 'bot-2',
        targetBotName: 'Worker',
        deliveryStatus: 'delivered',
        toolName: 'message_bot',
        toolCallId: 'tc-shared-guard',
        at: 2502,
      },
    ])
    const guardedTool = dupLinked.items.find((i) => i.kind === 'tool' && i.id === 'tc-shared-guard')
    expect(guardedTool?.kind === 'tool' && guardedTool.linkedOutgoingMessageId).toBe('201')

    // 3. Paginated prepend: older page contains linked tool row + legacy unlinked tool row + failed tool row!
    const newerPage: AgentTranscriptItem[] = [
      {
        kind: 'outgoing_bot_message',
        id: '102',
        text: 'Linked message',
        targetBotId: 'bot-2',
        targetBotName: 'Worker',
        deliveryStatus: 'delivered',
        toolName: 'message_bot',
        toolCallId: 'tc-boundary',
        at: 3002,
      },
    ]
    let pageProj = projectBotTranscriptIncremental(null, newerPage, true, 'bot-1')
    expect(pageProj.entries).toHaveLength(1)

    const olderPage: AgentTranscriptItem[] = [
      {
        kind: 'tool',
        id: 'tc-legacy-old',
        messageId: '99',
        name: 'message_bot',
        summary: 'to bot-2: Legacy history row',
        status: 'done',
        output: 'Delivered',
        at: 2999,
      },
      {
        kind: 'tool',
        id: 'tc-failed',
        messageId: '100',
        name: 'message_bot',
        summary: 'to bot-2: Failed send',
        status: 'error',
        output: 'Budget exceeded',
        at: 3000,
      },
      {
        kind: 'tool',
        id: 'tc-boundary',
        messageId: '101',
        name: 'message_bot',
        summary: 'to bot-2: Linked message',
        status: 'done',
        output: 'Delivered',
        at: 3001,
      },
    ]
    const merged = prependOlderTranscriptItems(newerPage, olderPage)
    pageProj = projectBotTranscriptIncremental(pageProj, merged.items, true, 'bot-1')
    // tc-legacy-old and tc-failed remain visible; tc-boundary is suppressed; outgoing #102 is visible!
    expect(pageProj.entries.map((e) => (e.item.kind === 'tool' ? e.item.id : e.item.kind))).toEqual([
      'tc-legacy-old',
      'tc-failed',
      'outgoing_bot_message',
    ])

    // 4. Minimal view (`visibleTranscriptItems`) also keeps outgoing visible and suppresses linked tools!
    const minimalEntries = visibleTranscriptItems(merged.items, true)
    expect(minimalEntries).toHaveLength(1)
    expect(minimalEntries[0].item.kind).toBe('outgoing_bot_message')

    // 5. Pagination helpers include outgoing_bot_message!
    expect(transcriptHasMessageId({ items: newerPage, busy: false }, '102')).toBe(true)
    expect(collectPageMessageIds(newerPage)).toEqual([102])
    const newerOutgoing = newerPage[0] as Extract<AgentTranscriptItem, { kind: 'outgoing_bot_message' }>
    expect(
      collectReferencedAttachmentIds([
        {
          ...newerOutgoing,
          attachments: [{ name: 'a.png', attachmentId: 'att-out-1' }],
        },
      ]),
    ).toEqual(['att-out-1'])
  })

  it('renders outgoing bubbles in BotTranscriptItem (normal & readOnly) and Remote Web TranscriptBubble with recipient resolution, fallback, Markdown, quote, attachments, delivery status, and actions (FR-3, FR-6, TR-4)', () => {
    const outgoingItem: Extract<AgentTranscriptItem, { kind: 'outgoing_bot_message' }> = {
      kind: 'outgoing_bot_message',
      id: '77',
      text: 'Please review **PR #42** with `pnpm test`.',
      targetBotId: 'bot-target-1',
      targetBotName: 'Snapshot Name',
      targetRole: 'sub-bot',
      deliveryStatus: 'queued',
      toolName: 'message_bot',
      toolCallId: 'tc-77',
      at: 1700000000000,
      chain: { chainId: 'chain-1', hops: 2, path: ['bot-sender', 'bot-target-1'] },
      quote: {
        messageId: '12',
        author: 'user',
        excerpt: 'Check PR #42 before release',
        sourceBotId: 'bot-sender',
      },
      attachments: [
        {
          name: 'report.pdf',
          attachmentId: 'att-77',
          attachmentKind: 'document',
          mimeType: 'application/pdf',
          sizeBytes: 1024,
        },
      ],
    }
    const pin: BotMessagePin = {
      messageId: 77,
      botId: 'bot-sender',
      role: 'assistant',
      kind: 'text',
      at: 1700000000000,
      pinnedAt: 1700000005000,
      pinnedBy: { kind: 'user' },
      excerpt: 'Please review PR #42',
    }

    // Desktop normal mode (live resolved recipient name overrides snapshot)
    const normalHtml = renderToStaticMarkup(
      createElement(BotTranscriptItem, {
        item: outgoingItem,
        showThinking: false,
        botId: 'bot-sender',
        botName: 'Parent',
        botHomeDir: '/tmp/bot-sender',
        targetBotName: 'Repo Maintainer',
        targetBotAvatar: {
          id: 'bot-target-1',
          name: 'Repo Maintainer',
          avatarKind: 'emoji',
          avatarColor: 'teal',
          avatarEmoji: '🦊',
        },
        pin,
        onTogglePin: vi.fn(),
        onQuote: vi.fn(),
        onJumpToMessage: vi.fn(),
        onPreviewImage: vi.fn(),
        onOpenFile: vi.fn(),
        onInspectAttachment: vi.fn(),
      }),
    )
    expect(normalHtml).toContain('data-testid="bot-message-outgoing"')
    expect(normalHtml).toContain('To Repo Maintainer')
    expect(normalHtml).toContain('🦊')
    expect(normalHtml).toContain('Queued behind active run')
    expect(normalHtml).toContain('<strong>PR #42</strong>')
    expect(normalHtml).toContain('Check PR #42 before release')
    expect(normalHtml).toContain('data-quote-jumpable="true"')
    expect(normalHtml).toContain('report.pdf')
    expect(normalHtml).toContain('data-testid="bot-message-pinned-indicator"')
    expect(normalHtml).toContain('data-testid="bot-pin-btn"')
    expect(normalHtml).toContain('data-testid="bot-quote-btn"')
    expect(normalHtml).toContain('data-testid="bot-copy-btn"')

    // Shared renderer readOnly mode (channel participant drawer): suppresses pin/quote buttons, keeps copy/pin indicator/Markdown/attachments/fallback name!
    const readOnlyHtml = renderToStaticMarkup(
      createElement(BotTranscriptItem, {
        item: { ...outgoingItem, deliveryStatus: 'delivered' },
        showThinking: true,
        botId: 'bot-sender',
        botName: 'Parent',
        botHomeDir: '/tmp/bot-sender',
        // Omit targetBotName to verify snapshot fallback!
        pin,
        readOnly: true,
        onTogglePin: vi.fn(),
        onQuote: vi.fn(),
        onPreviewImage: vi.fn(),
        onOpenFile: vi.fn(),
        onInspectAttachment: vi.fn(),
      }),
    )
    expect(readOnlyHtml).toContain('data-testid="bot-message-outgoing"')
    expect(readOnlyHtml).toContain('To Snapshot Name')
    expect(readOnlyHtml).toContain('Delivered')
    expect(readOnlyHtml).toContain('data-testid="bot-message-pinned-indicator"')
    expect(readOnlyHtml).toContain('data-testid="bot-copy-btn"')
    expect(readOnlyHtml).not.toContain('data-testid="bot-pin-btn"')
    expect(readOnlyHtml).not.toContain('data-testid="bot-quote-btn"')
    expect(readOnlyHtml).toContain('data-quote-jumpable="false"')

    // Remote Web TranscriptBubble parity
    const rwHtml = renderToStaticMarkup(
      createElement(TranscriptBubble, {
        item: outgoingItem,
        showThinking: false,
        botId: 'bot-sender',
        botName: 'Parent',
        targetBotName: 'Repo Maintainer',
        pin,
        highlighted: false,
        onTogglePin: vi.fn(),
        onQuote: vi.fn(),
        onJumpToMessage: vi.fn(),
        onAnswerApproval: vi.fn().mockResolvedValue(undefined),
        onPreviewImage: vi.fn(),
        onInspectAttachment: vi.fn(),
      }),
    )
    expect(rwHtml).toContain('data-testid="bot-message-outgoing"')
    expect(rwHtml).toContain('To Repo Maintainer')
    expect(rwHtml).toContain('Queued behind active run')
    expect(rwHtml).toContain('report.pdf')
    expect(rwHtml).toContain('data-testid="bot-pin-btn"')
    expect(rwHtml).toContain('data-testid="bot-quote-btn"')
    expect(rwHtml).toContain('data-testid="bot-copy-btn"')
  })

  it('sanitizes outgoing direct bot messages and events for Remote Web without leaking local paths or internal fields (FR-7)', () => {
    const rawItem: Extract<AgentTranscriptItem, { kind: 'outgoing_bot_message' }> = {
      kind: 'outgoing_bot_message',
      id: '88',
      text: 'See image and local doc',
      targetBotId: 'bot-peer',
      targetBotName: 'Reviewer',
      targetRole: 'peer',
      deliveryStatus: 'delivered',
      toolName: 'message_bot',
      toolCallId: 'tc-88',
      recipientMessageId: '999',
      at: 1700000000000,
      attachments: [
        {
          name: 'shot.png',
          path: '/Users/alice/secret/shot.png',
          detail: '/Users/alice/secret/shot.png',
          attachmentId: 'att-img-88',
          attachmentKind: 'image',
          mimeType: 'image/png',
          sizeBytes: 2048,
          thumbnailUrl: botAttachmentThumbnailUrl('bot-sender', 'att-img-88'),
        },
        {
          name: 'notes.txt',
          path: '/Users/alice/private/notes.txt',
          detail: '/Users/alice/private/notes.txt',
          attachmentKind: 'text',
          mimeType: 'text/plain',
          sizeBytes: 512,
          stored: false,
        },
      ],
    }

    const sanitizedTranscript = sanitizeTranscriptForWeb({ items: [rawItem], busy: false }, 'bot-sender')
    const sanitized = sanitizedTranscript.items[0] as Extract<AgentTranscriptItem, { kind: 'outgoing_bot_message' }>
    expect(sanitized.kind).toBe('outgoing_bot_message')
    expect(sanitized.recipientMessageId).toBeUndefined()
    expect(sanitized.attachments?.[0].path).toBeUndefined()
    expect(sanitized.attachments?.[0].thumbnailUrl).toBe(remoteWebAttachmentThumbnailUrl('bot-sender', 'att-img-88'))
    expect(sanitized.attachments?.[1].path).toBeUndefined()
    expect(sanitized.attachments?.[1].detail).not.toContain('/Users/alice')

    const sanitizedPage = sanitizeTranscriptPageForWeb(
      {
        items: [rawItem],
        page: { hasMore: false, hasNewer: false, oldestMessageId: 88, newestMessageId: 88, loadedCount: 1 },
      },
      'bot-sender',
    )
    const pageItem = sanitizedPage.items[0] as Extract<AgentTranscriptItem, { kind: 'outgoing_bot_message' }>
    expect(pageItem.recipientMessageId).toBeUndefined()
    expect(pageItem.attachments?.[1].path).toBeUndefined()

    const sanitizedEvent = sanitizeChatEventForWeb(
      {
        type: 'outgoing_bot_message',
        messageId: '88',
        text: rawItem.text,
        targetBotId: rawItem.targetBotId,
        targetBotName: rawItem.targetBotName,
        targetRole: rawItem.targetRole,
        deliveryStatus: rawItem.deliveryStatus,
        toolName: rawItem.toolName,
        toolCallId: rawItem.toolCallId,
        recipientMessageId: rawItem.recipientMessageId,
        attachments: rawItem.attachments,
        at: rawItem.at,
      },
      'bot-sender',
    ) as Extract<AgentChatEvent, { type: 'outgoing_bot_message' }>
    expect(sanitizedEvent.recipientMessageId).toBeUndefined()
    expect(sanitizedEvent.attachments?.[0].path).toBeUndefined()
    expect(sanitizedEvent.attachments?.[0].thumbnailUrl).toBe(
      remoteWebAttachmentThumbnailUrl('bot-sender', 'att-img-88'),
    )
    expect(sanitizedEvent.attachments?.[1].path).toBeUndefined()
  })

  it('keeps old persisted message_bot tool rows readable without lossy backfill (FR-8)', async () => {
    const dir = await makeTempDir()
    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    closeables.push(() => db.close())

    db.insertBot({
      id: 'bot-old',
      name: 'Legacy Bot',
      createdAt: 1000,
      updatedAt: 1000,
      about: '',
      model: null,
      reasoningEffort: null,
      settings: { showThinkingAndTools: true },
      piSessionFile: null,
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
    })

    const toolRowId = db.insertMessage(
      'bot-old',
      {
        kind: 'tool',
        id: 'tc-legacy-1',
        name: 'message_bot',
        summary: 'to bot-other: Historical message',
        input: 'to bot-other: Historical message',
        status: 'done',
        output: 'Delivered',
      },
      2000,
    )

    const hydrated = db.hydrateTranscript('bot-old')
    expect(hydrated.transcript.items).toHaveLength(1)
    expect(hydrated.transcript.items[0].kind).toBe('tool')
    const shown = visibleBotTranscriptItems(hydrated.transcript.items, true)
    expect(shown.entries).toHaveLength(1)
    expect(shown.entries[0].item.kind).toBe('tool')

    const read = db.readMessage('bot-old', toolRowId)
    expect(read?.tool?.name).toBe('message_bot')
  })

  it('exposes outgoing direct bot messages via bot_search_history and bot_read_message tools and leaves zero rows on budget refusal/rollback (FR-5, TR-2, TR-5)', async () => {
    const dir = await makeTempDir()
    let searchResultText = ''
    let readResultText = ''
    let budgetRefusedError = false
    let peerBotId = ''
    let senderDone = false

    const fake = createFakeBotBackend({
      async onPrompt(ctx) {
        if (ctx.sessionId === peerBotId) {
          await ctx.callTool('respond_to_message', { noResponse: true })
          return
        }
        // First message succeeds (budget = 1 call/hr).
        const first = await ctx.callTool('message_bot', {
          botId: peerBotId,
          text: 'Budgeted dispatch payload ALPHA_UNIQUE_99',
        })
        expect(first.isError).toBe(false)
        const outgoingId = Number((first.details as { outgoingMessageId?: string })?.outgoingMessageId)
        expect(outgoingId).toBeGreaterThan(0)

        // Second message is refused by call budget -> must NOT create a second outgoing row!
        const second = await ctx.callTool('message_bot', {
          botId: peerBotId,
          text: 'Should be refused by budget',
        })
        budgetRefusedError = Boolean(second.isError)

        // Retrieval tools: bot_search_history & bot_read_message return the outgoing message cleanly!
        const searchRes = await ctx.callTool('bot_search_history', {
          query: 'ALPHA_UNIQUE_99',
          kind: 'text',
        })
        searchResultText = searchRes.text

        const readRes = await ctx.callTool('bot_read_message', {
          messageId: outgoingId,
        })
        readResultText = readRes.text

        ctx.emit({ type: 'text', delta: 'Done.' })
        ctx.emit({ type: 'message_end' })
        senderDone = true
      },
    })

    const svc = createBotsApi({
      backend: fake.backend,
      dataDir: () => dir,
      toolCatalog: new BotToolRegistry(),
      communicationGuard: { maxCallsPerHour: 1 },
      emitEvent: () => undefined,
    })
    closeables.push(() => svc.shutdown())

    const sender = await svc.api.create({ name: 'Sender Bot', about: '' })
    const peer = await svc.api.create({ name: 'Peer Receiver', about: '' })
    peerBotId = peer.id

    await svc.api.prompt(sender.id, 'Run budget & retrieval test')
    await vi.waitFor(() => expect(senderDone).toBe(true), { timeout: 5_000 })

    expect(budgetRefusedError).toBe(true)
    expect(searchResultText).toContain('ALPHA_UNIQUE_99')
    expect(readResultText).toContain('Outgoing direct message to: Peer Receiver')
    expect(readResultText).toContain('Budgeted dispatch payload ALPHA_UNIQUE_99')

    const detail = await svc.api.open(sender.id)
    const outgoing = detail.transcript.items.filter((i) => i.kind === 'outgoing_bot_message')
    expect(outgoing).toHaveLength(1)
    expect(outgoing[0].kind === 'outgoing_bot_message' && outgoing[0].text).toBe(
      'Budgeted dispatch payload ALPHA_UNIQUE_99',
    )
  })
})
