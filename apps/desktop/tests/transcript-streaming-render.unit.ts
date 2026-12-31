import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  applyAgentChatEvent,
  applyAgentChatEvents,
  EMPTY_TRANSCRIPT,
  transcriptItemKey,
  visibleBotTranscriptItems,
  visibleTranscriptItems,
  type AgentChatEvent,
  type AgentModelInfo,
  type AgentTranscript,
  type AgentTranscriptItem,
} from '@shared/agentChat'
import { defaultBotSettings, type BotDetail, type BotSummary } from '@shared/bots'
import { createStreamEventBatcher, type StreamFrameScheduler } from '@renderer/components/chat/streamEventBatcher'
import {
  bindAutoScrollElementListeners,
  createAutoScrollController,
  type AutoScrollEventTargetLike,
  type AutoScrollScheduler,
  type ScrollableElementLike,
} from '@renderer/components/chat/useTranscriptAutoScroll'

const botsApiMock = {
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
  open: vi.fn<(botId: string) => Promise<BotDetail>>(),
  prompt: vi.fn(),
  steerQueued: vi.fn(),
  removeQueued: vi.fn(),
  abort: vi.fn(),
  compact: vi.fn(),
  setModel: vi.fn(),
  setReasoningEffort: vi.fn(),
  answer: vi.fn(),
  markRead: vi.fn<() => Promise<void>>(),
  listAttachments: vi.fn(),
  getAttachment: vi.fn(),
  deleteAttachment: vi.fn(),
  listKnowledge: vi.fn(),
  saveSkill: vi.fn(),
  deleteKnowledge: vi.fn(),
  listRules: vi.fn(),
  deleteRule: vi.fn(),
  listPinnedMessages: vi.fn(),
  setMessagePinned: vi.fn(),
  searchMessages: vi.fn(),
}

vi.mock('@renderer/api/client', () => ({
  api: {
    app: {
      openExternal: vi.fn(),
      openPath: vi.fn(),
      readImage: vi.fn(),
      showItemInFolder: vi.fn(),
    },
    bots: botsApiMock,
    chat: {
      answer: vi.fn(),
    },
  },
  errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  useAppEvent: vi.fn(),
}))

vi.mock('@renderer/state/uiStore', () => ({
  toast: vi.fn(),
  openContextMenu: vi.fn(),
  openDropdown: vi.fn(),
  openDropup: vi.fn(),
}))

const { useBots } = await import('@renderer/state/botStore')
const { MarkdownView, MARKDOWN_COMPONENTS, MARKDOWN_REMARK_PLUGINS } = await import(
  '@renderer/components/code/MarkdownView'
)
const { BotBubbleItem } = await import('@renderer/components/bots/BotsPane')
const { AgentChatTranscriptItem } = await import('@renderer/views/AgentChatView')

const REACT_MEMO_SYMBOL = Symbol.for('react.memo')

const MODEL: AgentModelInfo = {
  provider: 'standin',
  providerName: 'Stand-in',
  id: 'stand-in',
  name: 'Stand-in',
  images: false,
}

function makeBot(overrides: Partial<BotSummary> = {}): BotSummary {
  return {
    id: 'bot-product-owner',
    name: 'Open Git Product Owner',
    parentBotId: null,
    groupId: null,
    about: 'Keep responses structured.',
    createdAt: 1000,
    updatedAt: 1000,
    model: null,
    resolvedModel: MODEL,
    reasoningEffort: null,
    settings: defaultBotSettings(),
    mcpServers: [],
    homeDir: '/tmp/bots/bot-product-owner',
    piSessionFile: 'chat-history.jsonl',
    greeted: true,
    lastMessage: null,
    lastMessageAt: null,
    unread: 0,
    pinned: false,
    avatarKind: 'emoji',
    avatarColor: 'blue',
    avatarEmoji: '🤖',
    avatarImageVersion: null,
    busy: false,
    compacting: false,
    waitingApproval: false,
    ...overrides,
  }
}

function createManualFrameScheduler(): StreamFrameScheduler &
  AutoScrollScheduler & {
    pendingCount: () => number
    cancelledIds: number[]
    runNextFrame: () => void
    runAllFrames: () => void
  } {
  let nextId = 1
  const callbacks = new Map<number, () => void>()
  const cancelledIds: number[] = []
  return {
    cancelledIds,
    pendingCount: () => callbacks.size,
    requestFrame(callback) {
      const id = nextId++
      callbacks.set(id, callback)
      return id
    },
    cancelFrame(id) {
      if (callbacks.delete(id)) cancelledIds.push(id)
    },
    runNextFrame() {
      const first = callbacks.entries().next()
      if (first.done) return
      const [id, cb] = first.value
      callbacks.delete(id)
      cb()
    },
    runAllFrames() {
      while (callbacks.size > 0) {
        const snapshot = [...callbacks.entries()]
        callbacks.clear()
        for (const [, cb] of snapshot) cb()
      }
    },
  }
}

function makeLargeTranscript(messagePairs: number): AgentTranscript {
  const items: AgentTranscriptItem[] = []
  let rowId = 1
  for (let i = 0; i < messagePairs; i++) {
    items.push({ kind: 'user', id: String(rowId++), text: `Question ${i}`, at: 1000 + i * 2 })
    items.push({
      kind: 'assistant',
      id: String(rowId++),
      text: `## Answer ${i}\n\nParagraph with \`code_${i}\` and **bold** text.`,
      thinking: `Reasoning ${i}`,
      streaming: false,
      at: 1000 + i * 2 + 1,
    })
  }
  return { items, busy: false }
}

describe('transcriptItemKey & batch transcript reduction', () => {
  it('prefers intrinsic message, tool, and approval IDs and stays stable across visibility toggles', () => {
    const items: AgentTranscriptItem[] = [
      { kind: 'user', id: '10', text: 'Hello' },
      { kind: 'tool', id: 'call-abc', name: 'read', summary: 'README.md', status: 'done', output: 'ok' },
      { kind: 'approval', requestId: 'req-99', tool: 'bash', summary: 'ls', answer: 'allowed' },
      { kind: 'assistant', id: '11', text: 'Done', thinking: 'hmm', streaming: false },
      { kind: 'notice', text: 'Compacted', tone: 'info' },
      { kind: 'user', text: 'No ID user' },
      { kind: 'assistant', text: 'Streaming reply', thinking: '', streaming: true },
    ]

    expect(items.map((item, idx) => transcriptItemKey(item, idx))).toEqual([
      'user:10',
      'tool:call-abc',
      'approval:req-99',
      'assistant:11',
      'notice:4',
      'user:5',
      'assistant:6',
    ])

    // Toggling visibility filters preserves the same keys for every item that stays visible.
    const fullBot = visibleBotTranscriptItems(items, true).entries
    const compactBot = visibleBotTranscriptItems(items, false).entries
    const fullKeysByItem = new Map(fullBot.map((e) => [e.item, transcriptItemKey(e.item, e.index)]))
    for (const entry of compactBot) {
      expect(transcriptItemKey(entry.item, entry.index)).toBe(fullKeysByItem.get(entry.item))
    }

    const fullChat = visibleTranscriptItems(items, false)
    const minimalChat = visibleTranscriptItems(items, true)
    const fullChatKeysByItem = new Map(fullChat.map((e) => [e.item, transcriptItemKey(e.item, e.index)]))
    for (const entry of minimalChat) {
      expect(transcriptItemKey(entry.item, entry.index)).toBe(fullChatKeysByItem.get(entry.item))
    }
  })

  it('preserves object identity of all 400+ historical items while streaming deltas', () => {
    const initial = makeLargeTranscript(220) // 440 historical messages
    expect(initial.items).toHaveLength(440)

    const events: AgentChatEvent[] = [
      { type: 'user', text: 'Latest question', messageId: '441', timestamp: 9000 },
      { type: 'text', delta: 'Part 1 ' },
      { type: 'text', delta: 'Part 2 ' },
      { type: 'text', delta: 'Part 3' },
    ]

    const batched = applyAgentChatEvents(initial, events)
    let sequential = initial
    for (const event of events) sequential = applyAgentChatEvent(sequential, event)
    expect(batched).toEqual(sequential)

    // Every single historical item keeps exact reference equality so React.memo skips re-rendering it.
    for (let i = 0; i < initial.items.length; i++) {
      expect(batched.items[i]).toBe(initial.items[i])
    }

    // Subsequent streamed tokens keep all prior items (including the newly sent user item) identical.
    const afterNextToken = applyAgentChatEvents(batched, [{ type: 'text', delta: ' Part 4' }])
    for (let i = 0; i < batched.items.length - 1; i++) {
      expect(afterNextToken.items[i]).toBe(batched.items[i])
    }
    expect(afterNextToken.items.at(-1)).toMatchObject({
      kind: 'assistant',
      text: 'Part 1 Part 2 Part 3 Part 4',
      streaming: true,
    })
  })
})

describe('createStreamEventBatcher', () => {
  it('coalesces rapid text and thinking deltas per animation frame in strict order', () => {
    const scheduler = createManualFrameScheduler()
    const flushed: Array<{ key: string; events: readonly AgentChatEvent[] }> = []
    const batcher = createStreamEventBatcher<string>((key, events) => {
      flushed.push({ key, events })
    }, scheduler)

    batcher.push('bot-1', { type: 'thinking', delta: 'Plan ', at: 10 })
    batcher.push('bot-1', { type: 'thinking', delta: 'step 1', at: 11 })
    batcher.push('bot-1', { type: 'text', delta: 'Hello', at: 12 })
    batcher.push('bot-1', { type: 'text', delta: ', ', at: 13 })
    batcher.push('bot-1', { type: 'text', delta: 'world!', at: 14 })

    // Nothing flushed yet; only one animation frame is scheduled.
    expect(flushed).toHaveLength(0)
    expect(scheduler.pendingCount()).toBe(1)
    expect(batcher.hasPending('bot-1')).toBe(true)

    scheduler.runNextFrame()

    expect(flushed).toEqual([
      {
        key: 'bot-1',
        events: [
          { type: 'thinking', delta: 'Plan step 1', at: 11 },
          { type: 'text', delta: 'Hello, world!', at: 14 },
        ],
      },
    ])
    expect(batcher.hasPending()).toBe(false)
  })

  it('flushes buffered deltas synchronously ahead of non-delta lifecycle events and cancels redundant frames', () => {
    const scheduler = createManualFrameScheduler()
    const flushed: Array<{ key: string; events: readonly AgentChatEvent[] }> = []
    const batcher = createStreamEventBatcher<string>((key, events) => {
      flushed.push({ key, events })
    }, scheduler)

    batcher.push('session-1', { type: 'text', delta: 'Final ' })
    batcher.push('session-1', { type: 'text', delta: 'answer' })
    expect(scheduler.pendingCount()).toBe(1)

    batcher.push('session-1', { type: 'message_end', messageId: '50', timestamp: 2000 })

    expect(flushed).toEqual([
      {
        key: 'session-1',
        events: [
          { type: 'text', delta: 'Final answer' },
          { type: 'message_end', messageId: '50', timestamp: 2000 },
        ],
      },
    ])
    expect(scheduler.pendingCount()).toBe(0)
    expect(scheduler.cancelledIds).toHaveLength(1)
  })

  it('isolates multiple streams and discards stale buffered deltas on clear and clearAll', () => {
    const scheduler = createManualFrameScheduler()
    const flushed: Array<{ key: string; events: readonly AgentChatEvent[] }> = []
    const batcher = createStreamEventBatcher<string>((key, events) => {
      flushed.push({ key, events })
    }, scheduler)

    batcher.push('bot-a', { type: 'text', delta: 'stale' })
    batcher.push('bot-b', { type: 'text', delta: 'keep' })
    batcher.clear('bot-a')

    scheduler.runNextFrame()
    expect(flushed).toEqual([{ key: 'bot-b', events: [{ type: 'text', delta: 'keep' }] }])

    batcher.push('bot-b', { type: 'text', delta: 'dropped' })
    batcher.clearAll()
    expect(scheduler.pendingCount()).toBe(0)
    expect(batcher.hasPending()).toBe(false)
  })

  it('delivers synchronously when no animation-frame scheduler is available', () => {
    const flushed: AgentChatEvent[] = []
    const batcher = createStreamEventBatcher<string>((_key, events) => {
      flushed.push(...events)
    }, null)

    batcher.push('bot-1', { type: 'text', delta: 'sync' })
    expect(flushed).toEqual([{ type: 'text', delta: 'sync' }])
  })
})

describe('botStore frame-batched streaming', () => {
  const originalRaf = globalThis.requestAnimationFrame
  const originalCaf = globalThis.cancelAnimationFrame

  beforeEach(() => {
    useBots.getState().reset()
    vi.clearAllMocks()
    botsApiMock.markRead.mockResolvedValue(undefined)
  })

  afterEach(() => {
    useBots.getState().reset()
    globalThis.requestAnimationFrame = originalRaf
    globalThis.cancelAnimationFrame = originalCaf
  })

  it('batches 50 streamed text tokens into one store update per frame while preserving historical item references', async () => {
    const scheduler = createManualFrameScheduler()
    globalThis.requestAnimationFrame = (cb) => scheduler.requestFrame(() => cb(0))
    globalThis.cancelAnimationFrame = (id) => scheduler.cancelFrame(id)

    const bot = makeBot()
    const history = makeLargeTranscript(200) // 400 historical messages
    botsApiMock.open.mockResolvedValue({
      bot,
      transcript: history,
      model: MODEL,
      reasoningEffort: 'medium',
      models: [MODEL],
    })

    await useBots.getState().openBot(bot.id)
    useBots.getState().observeEvent(bot.id, { type: 'user', text: 'Summarize', messageId: '401', timestamp: 5000 })

    const beforeStreamItems = useBots.getState().transcripts[bot.id].items
    let notifications = 0
    const unsubscribe = useBots.subscribe(() => {
      notifications++
    })

    for (let i = 0; i < 50; i++) {
      useBots.getState().observeEvent(bot.id, { type: 'text', delta: `tok${i} ` })
    }

    // Zero store updates before the animation frame fires.
    expect(notifications).toBe(0)
    expect(scheduler.pendingCount()).toBe(1)

    scheduler.runNextFrame()
    expect(notifications).toBe(1)

    const afterFrameItems = useBots.getState().transcripts[bot.id].items
    expect(afterFrameItems).toHaveLength(beforeStreamItems.length + 1)
    for (let i = 0; i < beforeStreamItems.length; i++) {
      expect(afterFrameItems[i]).toBe(beforeStreamItems[i])
    }
    expect(afterFrameItems.at(-1)).toMatchObject({
      kind: 'assistant',
      streaming: true,
      text: Array.from({ length: 50 }, (_, i) => `tok${i} `).join(''),
    })

    // Non-delta message_end flushes any buffered tail deltas synchronously in order.
    useBots.getState().observeEvent(bot.id, { type: 'text', delta: 'END' })
    expect(notifications).toBe(1)
    useBots.getState().observeEvent(bot.id, { type: 'message_end', messageId: '402', timestamp: 5100 })
    expect(notifications).toBe(2)
    expect(useBots.getState().transcripts[bot.id].items.at(-1)).toMatchObject({
      kind: 'assistant',
      id: '402',
      streaming: false,
      text: `${Array.from({ length: 50 }, (_, i) => `tok${i} `).join('')}END`,
    })

    unsubscribe()
  })

  it('drops stale buffered deltas when a bot is reloaded via openBot or deleted', async () => {
    const scheduler = createManualFrameScheduler()
    globalThis.requestAnimationFrame = (cb) => scheduler.requestFrame(() => cb(0))
    globalThis.cancelAnimationFrame = (id) => scheduler.cancelFrame(id)

    const bot = makeBot()
    botsApiMock.open.mockResolvedValue({
      bot,
      transcript: EMPTY_TRANSCRIPT,
      model: MODEL,
      reasoningEffort: 'medium',
      models: [MODEL],
    })
    await useBots.getState().openBot(bot.id)

    useBots.getState().observeEvent(bot.id, { type: 'text', delta: 'stale chunk' })
    expect(scheduler.pendingCount()).toBe(1)

    // Re-opening adopts a fresh snapshot and cancels the stale buffered delta.
    await useBots.getState().openBot(bot.id)
    expect(scheduler.pendingCount()).toBe(0)
    scheduler.runAllFrames()
    expect(useBots.getState().transcripts[bot.id].items).toEqual([])
  })

  it('flushes buffered deltas promptly when switching bots via openBot, returning to list via showList, or aborting via abortBot', async () => {
    const scheduler = createManualFrameScheduler()
    globalThis.requestAnimationFrame = (cb) => scheduler.requestFrame(() => cb(0))
    globalThis.cancelAnimationFrame = (id) => scheduler.cancelFrame(id)

    const botA = makeBot({ id: 'bot-a', name: 'Bot A' })
    const botB = makeBot({ id: 'bot-b', name: 'Bot B' })
    botsApiMock.open.mockImplementation(async (botId: string) => ({
      bot: botId === botA.id ? botA : botB,
      transcript: EMPTY_TRANSCRIPT,
      model: MODEL,
      reasoningEffort: 'medium',
      models: [MODEL],
    }))
    botsApiMock.abort.mockResolvedValue(undefined)

    await useBots.getState().openBot(botA.id)
    useBots.getState().observeEvent(botA.id, { type: 'text', delta: 'buffered on A' })
    expect(scheduler.pendingCount()).toBe(1)

    // Direct switch from Bot A -> Bot B flushes Bot A's buffered deltas immediately.
    await useBots.getState().openBot(botB.id)
    expect(useBots.getState().transcripts[botA.id].items.at(-1)).toMatchObject({
      kind: 'assistant',
      text: 'buffered on A',
    })

    // abortBot flushes buffered deltas for that bot immediately.
    useBots.getState().observeEvent(botB.id, { type: 'text', delta: 'before abort' })
    expect(scheduler.pendingCount()).toBe(1)
    await useBots.getState().abortBot(botB.id)
    expect(useBots.getState().transcripts[botB.id].items.at(-1)).toMatchObject({
      kind: 'assistant',
      text: 'before abort',
    })

    // showList flushes buffered deltas for the active bot immediately.
    useBots.getState().observeEvent(botB.id, { type: 'text', delta: ' + before list' })
    expect(scheduler.pendingCount()).toBe(1)
    useBots.getState().showList()
    expect(useBots.getState().transcripts[botB.id].items.at(-1)).toMatchObject({
      kind: 'assistant',
      text: 'before abort + before list',
    })
  })
})

describe('createAutoScrollController', () => {
  function makeMockScroller(initial: { scrollTop: number; scrollHeight: number; clientHeight: number }) {
    const ops: string[] = []
    let scrollTop = initial.scrollTop
    let scrollHeight = initial.scrollHeight
    let clientHeight = initial.clientHeight
    const element: ScrollableElementLike = {
      get scrollTop() {
        ops.push('read:scrollTop')
        return scrollTop
      },
      set scrollTop(value: number) {
        ops.push('write:scrollTop')
        scrollTop = Math.max(0, Math.min(value, Math.max(0, scrollHeight - clientHeight)))
      },
      get scrollHeight() {
        ops.push('read:scrollHeight')
        return scrollHeight
      },
      get clientHeight() {
        ops.push('read:clientHeight')
        return clientHeight
      },
    }
    return {
      element,
      ops,
      get rawScrollTop() {
        return scrollTop
      },
      setDimensions(next: { scrollHeight?: number; clientHeight?: number; scrollTop?: number }) {
        if (next.scrollHeight !== undefined) scrollHeight = next.scrollHeight
        if (next.clientHeight !== undefined) clientHeight = next.clientHeight
        if (next.scrollTop !== undefined) scrollTop = next.scrollTop
      },
    }
  }

  it('coalesces multiple streaming scroll requests into one frame with zero post-write layout read-back', () => {
    const scheduler = createManualFrameScheduler()
    const scroller = makeMockScroller({ scrollTop: 0, scrollHeight: 1200, clientHeight: 400 })
    const pinnedEvents: boolean[] = []
    const controller = createAutoScrollController({
      getElement: () => scroller.element,
      onPinnedChange: (next) => pinnedEvents.push(next),
      scheduler,
    })

    // Simulate 20 token updates arriving in a single frame.
    for (let i = 0; i < 20; i++) {
      scroller.setDimensions({ scrollHeight: 1200 + i * 20 })
      controller.scheduleScroll()
    }

    // Zero layout reads happened synchronously; only one frame is scheduled.
    expect(scroller.ops).toEqual([])
    expect(scheduler.pendingCount()).toBe(1)

    scheduler.runNextFrame()

    // Dimensions are read strictly BEFORE writing scrollTop; zero read-back after write.
    expect(scroller.ops).toEqual(['read:scrollHeight', 'read:clientHeight', 'write:scrollTop'])
    expect(scroller.rawScrollTop).toBe(1200 + 19 * 20 - 400)
    expect(pinnedEvents).toEqual([])
  })

  it('skips scheduling and layout reads while unpinned during streaming, and re-pins when content shrinks', () => {
    const scheduler = createManualFrameScheduler()
    const scroller = makeMockScroller({ scrollTop: 800, scrollHeight: 1200, clientHeight: 400 })
    const pinnedStates: boolean[] = []
    const controller = createAutoScrollController({
      getElement: () => scroller.element,
      onPinnedChange: (next) => pinnedStates.push(next),
      scheduler,
    })

    // Scroll to bottom first so lastScrollTop is synchronized.
    controller.scrollToBottom()
    scroller.ops.length = 0

    // User scrolls up by wheel.
    controller.handleWheel(-40)
    expect(controller.isPinned()).toBe(false)
    expect(pinnedStates).toEqual([false])

    scroller.setDimensions({ scrollTop: 200, scrollHeight: 1500 })
    scroller.ops.length = 0

    // Streaming tokens arrive while unpinned: no rAF scheduled, zero layout reads.
    controller.scheduleScroll()
    controller.scheduleScroll()
    expect(scheduler.pendingCount()).toBe(0)
    expect(scroller.ops).toEqual([])
    expect(scroller.rawScrollTop).toBe(200)

    // Visibility toggle shrinks transcript so user is now at the bottom again.
    scroller.setDimensions({ scrollHeight: 600, scrollTop: 200, clientHeight: 400 })
    controller.scheduleScroll({ checkIfUnpinned: true })
    expect(scheduler.pendingCount()).toBe(1)
    scheduler.runNextFrame()
    expect(controller.isPinned()).toBe(true)
    expect(pinnedStates).toEqual([false, true])
  })

  it('cancels pending frames on explicit scrollToBottom and dispose without post-write read-back', () => {
    const scheduler = createManualFrameScheduler()
    const scroller = makeMockScroller({ scrollTop: 100, scrollHeight: 1400, clientHeight: 400 })
    const controller = createAutoScrollController({
      getElement: () => scroller.element,
      onPinnedChange: () => undefined,
      scheduler,
    })

    controller.scheduleScroll()
    expect(scheduler.pendingCount()).toBe(1)

    controller.scrollToBottom()
    expect(scheduler.pendingCount()).toBe(0)
    expect(scroller.ops).toEqual(['read:scrollHeight', 'read:clientHeight', 'write:scrollTop'])
    expect(scroller.rawScrollTop).toBe(1000)

    controller.scheduleScroll()
    expect(scheduler.pendingCount()).toBe(1)
    controller.dispose()
    expect(scheduler.pendingCount()).toBe(0)
  })

  it('does not falsely unpin on subpixel DPR scrollTop rounding after scrollToBottom when content grows', () => {
    const scheduler = createManualFrameScheduler()
    const scroller = makeMockScroller({ scrollTop: 200, scrollHeight: 1400, clientHeight: 400 })
    const pinnedEvents: boolean[] = []
    const controller = createAutoScrollController({
      getElement: () => scroller.element,
      onPinnedChange: (next) => pinnedEvents.push(next),
      scheduler,
    })

    controller.setPinned(false)
    controller.scrollToBottom()
    expect(controller.isPinned()).toBe(true)

    // Simulate HiDPI fractional scrollTop (0.5px less than integer scrollHeight - clientHeight)
    // and content growing before the programmatic scroll event arrives.
    scroller.setDimensions({ scrollTop: 999.5, scrollHeight: 1800 })
    controller.handleScroll()
    expect(controller.isPinned()).toBe(true)

    // Genuine upward user scroll still unpins immediately.
    scroller.setDimensions({ scrollTop: 950, scrollHeight: 1800 })
    controller.handleScroll()
    expect(controller.isPinned()).toBe(false)
    expect(pinnedEvents).toEqual([false, true, false])
  })

  it('restores unpinned scrollTop clamped to scrollHeight - clientHeight without post-write read-back', () => {
    const scheduler = createManualFrameScheduler()
    let currentScroller = makeMockScroller({ scrollTop: 0, scrollHeight: 1600, clientHeight: 400 })
    const pinnedEvents: boolean[] = []
    const controller = createAutoScrollController({
      getElement: () => currentScroller.element,
      onPinnedChange: (next) => pinnedEvents.push(next),
      scheduler,
    })

    // Seed stale high lastScrollTop on the old element before simulating unmount/remount.
    controller.scrollToBottom()
    expect(controller.isPinned()).toBe(true)

    // Remount fresh element starting at scrollTop = 0 and restore an unpinned position.
    currentScroller = makeMockScroller({ scrollTop: 0, scrollHeight: 1600, clientHeight: 400 })
    controller.restore({ scrollTop: 320, pinned: false })

    expect(currentScroller.ops).toEqual(['read:scrollHeight', 'read:clientHeight', 'write:scrollTop'])
    expect(currentScroller.rawScrollTop).toBe(320)
    expect(controller.isPinned()).toBe(false)
    expect(pinnedEvents).toEqual([false])

    // Async scroll event from programmatic restore keeps unpinned state and stays unpinned while streaming.
    controller.handleScroll()
    expect(controller.isPinned()).toBe(false)
    currentScroller.ops.length = 0
    controller.scheduleScroll()
    expect(scheduler.pendingCount()).toBe(0)
    expect(currentScroller.ops).toEqual([])

    // Upper-bound clamping: saved scrollTop exceeding scrollHeight - clientHeight clamps to maxScroll and pins.
    currentScroller = makeMockScroller({ scrollTop: 0, scrollHeight: 1200, clientHeight: 400 })
    controller.restore({ scrollTop: 5000, pinned: false })
    expect(currentScroller.rawScrollTop).toBe(800)
    expect(controller.isPinned()).toBe(true)
    currentScroller.setDimensions({ scrollTop: 799.5, scrollHeight: 1500 })
    controller.handleScroll()
    expect(controller.isPinned()).toBe(true)

    // Lower-bound clamping: negative scrollTop clamps to 0 and stays unpinned when overflow exists.
    currentScroller = makeMockScroller({ scrollTop: 0, scrollHeight: 1200, clientHeight: 400 })
    controller.restore({ scrollTop: -50, pinned: false })
    expect(currentScroller.rawScrollTop).toBe(0)
    expect(controller.isPinned()).toBe(false)
  })

  it('restores pinned state to bottom, cancels pending frames, and seeds lastScrollTop so async scroll does not unpin', () => {
    const scheduler = createManualFrameScheduler()
    let currentScroller: ReturnType<typeof makeMockScroller> | null = makeMockScroller({
      scrollTop: 0,
      scrollHeight: 2400,
      clientHeight: 400,
    })
    const pinnedEvents: boolean[] = []
    const controller = createAutoScrollController({
      getElement: () => currentScroller?.element ?? null,
      onPinnedChange: (next) => pinnedEvents.push(next),
      scheduler,
    })

    // Previous element had lastScrollTop ~ 1998.
    controller.scrollToBottom()
    controller.scheduleScroll()
    expect(scheduler.pendingCount()).toBe(1)

    // Remount fresh element with smaller maxScroll (1000 < stale 1998) and restore pinned.
    currentScroller = makeMockScroller({ scrollTop: 0, scrollHeight: 1400, clientHeight: 400 })
    controller.restore({ scrollTop: 400, pinned: true })

    expect(scheduler.pendingCount()).toBe(0)
    expect(currentScroller.ops).toEqual(['read:scrollHeight', 'read:clientHeight', 'write:scrollTop'])
    expect(currentScroller.rawScrollTop).toBe(1000)
    expect(controller.isPinned()).toBe(true)

    // Even if content grows before the async scroll event fires (and HiDPI rounds down by 0.5px),
    // seeded lastScrollTop prevents handleScroll from misreading it as an upward user scroll.
    currentScroller.setDimensions({ scrollTop: 999.5, scrollHeight: 1800 })
    controller.handleScroll()
    expect(controller.isPinned()).toBe(true)
    expect(pinnedEvents).toEqual([])

    // Genuine upward user scroll still unpins immediately.
    currentScroller.setDimensions({ scrollTop: 900, scrollHeight: 1800 })
    controller.handleScroll()
    expect(controller.isPinned()).toBe(false)
    expect(pinnedEvents).toEqual([false])

    // Calling restore while element is detached still synchronizes pinned state without throwing.
    currentScroller = null
    controller.restore({ scrollTop: 200, pinned: true })
    expect(controller.isPinned()).toBe(true)
    controller.restore({ scrollTop: 200, pinned: false })
    expect(controller.isPinned()).toBe(false)
  })

  it('does not falsely unpin when streaming collapse shrinks scrollHeight and follow-up content regrows before queued WebKit scroll dispatches (issue #220)', () => {
    let clock = 1000
    const baseScheduler = createManualFrameScheduler()
    const scheduler = { ...baseScheduler, now: () => clock }
    const scroller = makeMockScroller({ scrollTop: 1900, scrollHeight: 2500, clientHeight: 600 })
    const pinnedEvents: boolean[] = []
    const controller = createAutoScrollController({
      getElement: () => scroller.element,
      onPinnedChange: (next) => pinnedEvents.push(next),
      scheduler,
    })

    controller.scrollToBottom()
    expect(controller.isPinned()).toBe(true)

    // 1. Streaming ends: CollapsibleMessageBody collapses long message and activity row unmounts,
    //    shrinking scrollHeight from 2500 -> 1400 (maxScroll 1900 -> 800). WebKit clamps scrollTop to 800.
    clock += 16
    scroller.setDimensions({ scrollHeight: 1400, scrollTop: 800 })
    controller.notifyLayoutChange({ mayHaveClamped: true })
    controller.scheduleScroll()

    // 2. Before queued WebKit scroll event fires, "Show more" toggle + follow-up message grow
    //    scrollHeight from 1400 -> 2800 (even taller than before!) while scrollTop is still 800.
    clock += 16
    scroller.setDimensions({ scrollHeight: 2800, scrollTop: 800 })
    controller.notifyLayoutChange({ mayHaveClamped: true })
    controller.scheduleScroll()

    // 3. Delayed WebKit scroll event from the clamp (scrollTop = 800) dispatches before rAF.
    controller.handleScroll()
    expect(controller.isPinned()).toBe(true)
    expect(pinnedEvents).toEqual([])

    // 4. Scheduled rAF runs and lands at the true new bottom (2800 - 600 = 2200).
    baseScheduler.runNextFrame()
    expect(scroller.rawScrollTop).toBe(2200)
    expect(controller.isPinned()).toBe(true)
    expect(controller.getDiagnostics().unpinCount).toBe(0)
  })

  it('clamps iOS bottom rubber-band overscroll and suppresses bounce-back even when content grows mid-bounce (issue #220)', () => {
    let clock = 2000
    const baseScheduler = createManualFrameScheduler()
    const scheduler = { ...baseScheduler, now: () => clock }
    const scroller = makeMockScroller({ scrollTop: 1400, scrollHeight: 2000, clientHeight: 600 })
    const pinnedEvents: boolean[] = []
    const controller = createAutoScrollController({
      getElement: () => scroller.element,
      onPinnedChange: (next) => pinnedEvents.push(next),
      scheduler,
    })

    controller.scrollToBottom()
    expect(controller.isPinned()).toBe(true)

    // User drags finger UP (downward scroll) past bottom -> rubber-band overscroll (scrollTop > maxScroll).
    controller.handleTouchStart(500)
    clock += 16
    controller.handleTouchMove(420)
    scroller.setDimensions({ scrollTop: 1455, scrollHeight: 2000 })
    controller.handleScroll()
    expect(controller.isPinned()).toBe(true)

    // User releases finger; new message appends while UIScrollView bounces back below old maxScroll.
    clock += 16
    controller.handleTouchEnd()
    scroller.setDimensions({ scrollHeight: 2200, scrollTop: 1385 })
    controller.handleScroll()
    expect(controller.isPinned()).toBe(true)
    expect(pinnedEvents).toEqual([])
    expect(controller.getDiagnostics().bounceSuppressedCount).toBe(1)

    baseScheduler.runNextFrame()
    expect(scroller.rawScrollTop).toBe(1600)
    expect(controller.isPinned()).toBe(true)

    // Normal subpixel DPR resting scrollTop (~0.8px above integer scrollHeight - clientHeight)
    // must NOT trigger false rubber-band suppression when the user then scrolls upward.
    clock += 1000
    scroller.setDimensions({ scrollHeight: 6210, clientHeight: 499, scrollTop: 5711.82 })
    controller.handleScroll()
    expect(controller.isPinned()).toBe(true)
    clock += 16
    scroller.setDimensions({ scrollHeight: 6210, clientHeight: 499, scrollTop: 5511.82 })
    controller.handleScroll()
    expect(controller.isPinned()).toBe(false)
  })

  it('unpins immediately on genuine user upward touch, pointer, wheel, or keyboard scroll even during active layout sync (issue #220)', () => {
    let clock = 3000
    const baseScheduler = createManualFrameScheduler()
    const scheduler = { ...baseScheduler, now: () => clock }
    const scroller = makeMockScroller({ scrollTop: 1400, scrollHeight: 2000, clientHeight: 600 })
    const controller = createAutoScrollController({
      getElement: () => scroller.element,
      onPinnedChange: () => undefined,
      scheduler,
    })

    controller.scrollToBottom()

    // Active streaming layout update in flight, but user swipes finger DOWN (scrolling UP).
    clock += 16
    scroller.setDimensions({ scrollHeight: 2100 })
    controller.notifyLayoutChange({ mayHaveClamped: true })
    controller.scheduleScroll()
    controller.handleTouchStart(300)
    controller.handleTouchMove(380)
    scroller.setDimensions({ scrollTop: 1200, scrollHeight: 2100 })
    controller.handleScroll()
    expect(controller.isPinned()).toBe(false)
    controller.handleTouchEnd()

    // Re-pin, then test keyboard PageUp during layout sync.
    controller.scrollToBottom()
    expect(controller.isPinned()).toBe(true)
    clock += 16
    controller.notifyLayoutChange({ mayHaveClamped: true })
    controller.handleKeyDown('PageUp')
    scroller.setDimensions({ scrollTop: 1000, scrollHeight: 2100 })
    controller.handleScroll()
    expect(controller.isPinned()).toBe(false)

    // Re-pin, then test pointer/scrollbar drag during layout sync.
    controller.scrollToBottom()
    expect(controller.isPinned()).toBe(true)
    clock += 16
    controller.notifyLayoutChange({ mayHaveClamped: true })
    controller.handlePointerDown()
    scroller.setDimensions({ scrollTop: 900, scrollHeight: 2100 })
    controller.handleScroll()
    expect(controller.isPinned()).toBe(false)
    controller.handlePointerUp()

    expect(controller.getDiagnostics().unpinCount).toBe(3)
    expect(controller.getDiagnostics().repinCount).toBe(2)
  })

  it('re-anchors on viewport clientHeight resize while pinned, skips reads while unpinned, and runs bounded follow-up settle without yanking user scroll (issue #220)', () => {
    let clock = 4000
    const baseScheduler = createManualFrameScheduler()
    const scheduler = { ...baseScheduler, now: () => clock }
    const scroller = makeMockScroller({ scrollTop: 1000, scrollHeight: 1600, clientHeight: 600 })
    const controller = createAutoScrollController({
      getElement: () => scroller.element,
      onPinnedChange: () => undefined,
      scheduler,
      followUpSettleFrames: 1,
    })

    controller.scrollToBottom()
    expect(scroller.rawScrollTop).toBe(1000)

    // Keyboard opens -> clientHeight shrinks 600 -> 340 (maxScroll grows 1000 -> 1260).
    clock += 16
    scroller.setDimensions({ clientHeight: 340, scrollTop: 1000 })
    controller.notifyViewportResize()
    expect(controller.getDiagnostics().viewportResizeScrollCount).toBe(1)
    baseScheduler.runNextFrame()
    expect(scroller.rawScrollTop).toBe(1260)

    // Follow-up settle frame catches an extra async height growth on the next frame.
    clock += 16
    scroller.setDimensions({ scrollHeight: 1740 })
    baseScheduler.runNextFrame()
    expect(scroller.rawScrollTop).toBe(1400)
    expect(controller.isPinned()).toBe(true)

    // If user scrolls up before a pending follow-up frame fires, settle frame must NOT yank back.
    clock += 16
    controller.scheduleScroll()
    scroller.setDimensions({ scrollTop: 900 })
    baseScheduler.runNextFrame()
    expect(controller.isPinned()).toBe(false)
    expect(scroller.rawScrollTop).toBe(900)

    // Viewport resize while unpinned performs zero layout reads and schedules no frame.
    scroller.ops.length = 0
    scroller.setDimensions({ clientHeight: 600 })
    controller.notifyViewportResize()
    expect(scroller.ops).toEqual([])
    expect(baseScheduler.pendingCount()).toBe(0)
  })

  it('ignores non-primary pointerdown buttons, clears pointerActive on blur/contextmenu, and removes all listeners on detach (issue #220)', () => {
    const makeMockEventTarget = (): AutoScrollEventTargetLike & {
      dispatch: (type: string, event?: Record<string, unknown>) => void
      listenerCount: (type?: string) => number
    } => {
      const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>()
      return {
        addEventListener(type, listener) {
          let set = listeners.get(type)
          if (!set) {
            set = new Set()
            listeners.set(type, set)
          }
          set.add(listener)
        },
        removeEventListener(type, listener) {
          listeners.get(type)?.delete(listener)
        },
        dispatch(type, event = {}) {
          for (const listener of [...(listeners.get(type) ?? [])]) {
            if (typeof listener === 'function') {
              listener(event as unknown as Event)
            } else {
              listener.handleEvent(event as unknown as Event)
            }
          }
        },
        listenerCount(type) {
          if (type !== undefined) return listeners.get(type)?.size ?? 0
          let total = 0
          for (const set of listeners.values()) total += set.size
          return total
        },
      }
    }

    let clock = 5000
    const baseScheduler = createManualFrameScheduler()
    const scheduler = { ...baseScheduler, now: () => clock }
    const scroller = makeMockScroller({ scrollTop: 1900, scrollHeight: 2500, clientHeight: 600 })
    const controller = createAutoScrollController({
      getElement: () => scroller.element,
      onPinnedChange: () => undefined,
      scheduler,
      followUpSettleFrames: 1,
    })

    const elTarget = makeMockEventTarget()
    const winTarget = makeMockEventTarget()
    const unbind = bindAutoScrollElementListeners(elTarget, winTarget, controller)

    controller.scrollToBottom()
    expect(controller.isPinned()).toBe(true)

    // 1. Right-click (button === 2) and middle-click (button === 1) must NOT latch pointerActive:
    //    subsequent layout-clamp scroll events and settleFlush must still keep transcript pinned.
    elTarget.dispatch('pointerdown', { pointerType: 'mouse', button: 2 })
    elTarget.dispatch('pointerdown', { pointerType: 'mouse', button: 1 })
    clock += 16
    scroller.setDimensions({ scrollHeight: 1400, scrollTop: 800 })
    controller.notifyLayoutChange({ mayHaveClamped: true })
    controller.scheduleScroll()
    clock += 16
    scroller.setDimensions({ scrollHeight: 2600, scrollTop: 800 })
    controller.notifyLayoutChange({ mayHaveClamped: true })
    controller.handleScroll()
    expect(controller.isPinned()).toBe(true)
    baseScheduler.runNextFrame()
    expect(scroller.rawScrollTop).toBe(2000)

    // Follow-up settle frame must still execute (not aborted by a latched pointerActive).
    clock += 16
    scroller.setDimensions({ scrollHeight: 2700 })
    baseScheduler.runNextFrame()
    expect(scroller.rawScrollTop).toBe(2100)
    expect(controller.isPinned()).toBe(true)

    // 2. Primary button pointerdown followed by window blur (without pointerup) must clear pointerActive.
    elTarget.dispatch('pointerdown', { pointerType: 'mouse', button: 0 })
    winTarget.dispatch('blur')
    clock += 16
    scroller.setDimensions({ scrollHeight: 1500, scrollTop: 900 })
    controller.notifyLayoutChange({ mayHaveClamped: true })
    controller.scheduleScroll()
    clock += 16
    scroller.setDimensions({ scrollHeight: 2400, scrollTop: 900 })
    controller.notifyLayoutChange({ mayHaveClamped: true })
    controller.handleScroll()
    expect(controller.isPinned()).toBe(true)
    baseScheduler.runNextFrame()
    expect(scroller.rawScrollTop).toBe(1800)

    // 3. Primary button pointerdown followed by contextmenu (without pointerup) must clear pointerActive.
    elTarget.dispatch('pointerdown', { pointerType: 'mouse', button: 0 })
    elTarget.dispatch('contextmenu')
    clock += 16
    scroller.setDimensions({ scrollHeight: 1600, scrollTop: 1000 })
    controller.notifyLayoutChange({ mayHaveClamped: true })
    controller.scheduleScroll()
    clock += 16
    scroller.setDimensions({ scrollHeight: 2500, scrollTop: 1000 })
    controller.notifyLayoutChange({ mayHaveClamped: true })
    controller.handleScroll()
    expect(controller.isPinned()).toBe(true)
    baseScheduler.runNextFrame()
    expect(scroller.rawScrollTop).toBe(1900)

    // Same when contextmenu fires on window.
    elTarget.dispatch('pointerdown', { pointerType: 'mouse', button: 0 })
    winTarget.dispatch('contextmenu')
    clock += 16
    scroller.setDimensions({ scrollHeight: 1500, scrollTop: 900 })
    controller.notifyLayoutChange({ mayHaveClamped: true })
    controller.scheduleScroll()
    clock += 16
    scroller.setDimensions({ scrollHeight: 2400, scrollTop: 900 })
    controller.notifyLayoutChange({ mayHaveClamped: true })
    controller.handleScroll()
    expect(controller.isPinned()).toBe(true)
    baseScheduler.runNextFrame()
    expect(scroller.rawScrollTop).toBe(1800)

    // 4. Primary button pointerdown still unpins immediately while genuinely held during scroll.
    elTarget.dispatch('pointerdown', { pointerType: 'mouse', button: 0 })
    clock += 16
    controller.notifyLayoutChange({ mayHaveClamped: true })
    scroller.setDimensions({ scrollTop: 1400, scrollHeight: 2400 })
    controller.handleScroll()
    expect(controller.isPinned()).toBe(false)
    winTarget.dispatch('pointerup', { pointerType: 'mouse' })

    // 5. Detaching removes every registered listener from both element and window.
    expect(elTarget.listenerCount()).toBeGreaterThan(0)
    expect(winTarget.listenerCount()).toBeGreaterThan(0)
    unbind()
    expect(elTarget.listenerCount()).toBe(0)
    expect(winTarget.listenerCount()).toBe(0)
  })

  it('preserves scroll position, cancels pending frames/grace suppression, and reconciles pinned state strictly from geometry on user Show more / Show less toggles (issue #229)', () => {
    let clock = 6000
    const baseScheduler = createManualFrameScheduler()
    const scheduler = { ...baseScheduler, now: () => clock }
    const scroller = makeMockScroller({ scrollTop: 1400, scrollHeight: 2000, clientHeight: 600 })
    const pinnedEvents: boolean[] = []
    const controller = createAutoScrollController({
      getElement: () => scroller.element,
      onPinnedChange: (next) => pinnedEvents.push(next),
      scheduler,
      followUpSettleFrames: 1,
    })

    // 1. Pinned at bottom right after streaming finishes (within 220ms LAYOUT_SYNC_GRACE_MS,
    //    with active layoutSyncActive, recentPinnedCeilings, and a pending settle/scroll rAF).
    controller.scrollToBottom()
    expect(controller.isPinned()).toBe(true)
    clock += 16
    scroller.setDimensions({ scrollHeight: 1600, scrollTop: 1000 })
    controller.notifyLayoutChange({ mayHaveClamped: true })
    controller.scheduleScroll()
    // Run the primary frame so a follow-up settle frame is now queued in-flight.
    baseScheduler.runNextFrame()
    expect(baseScheduler.pendingCount()).toBe(1)
    expect(scroller.rawScrollTop).toBe(1000)

    // 30ms later (well inside 220ms grace window), user clicks "Show more":
    // message expands from 1600 -> 2800 while scrollTop stays at 1000.
    clock += 30
    scroller.setDimensions({ scrollHeight: 2800, scrollTop: 1000 })
    scroller.ops.length = 0
    controller.preserveScrollAfterLayout()

    // Must cancel pending settle/scroll frames, never write scrollTop, and synchronously unpin.
    expect(baseScheduler.pendingCount()).toBe(0)
    expect(scroller.ops).not.toContain('write:scrollTop')
    expect(scroller.rawScrollTop).toBe(1000)
    expect(controller.isPinned()).toBe(false)
    expect(pinnedEvents).toEqual([false])

    // Any delayed WebKit scroll event (at current scrollTop or an older lower ceiling) must NOT
    // re-pin or trigger a bottom scroll.
    controller.handleScroll()
    expect(controller.isPinned()).toBe(false)
    expect(baseScheduler.pendingCount()).toBe(0)
    expect(scroller.rawScrollTop).toBe(1000)

    // 2. Round-trip "Show less": message collapses back to 1600 while scrollTop stays at 1000
    //    (distance = 0 <= AT_BOTTOM_EPSILON) -> re-pins without writing scrollTop.
    clock += 40
    scroller.setDimensions({ scrollHeight: 1600, scrollTop: 1000 })
    scroller.ops.length = 0
    controller.preserveScrollAfterLayout()
    expect(scroller.ops).not.toContain('write:scrollTop')
    expect(scroller.rawScrollTop).toBe(1000)
    expect(controller.isPinned()).toBe(true)
    expect(pinnedEvents).toEqual([false, true])

    // Round-trip "Show more" again (even with a newly queued primary scroll frame in flight):
    // cancels pending frame and unpins immediately.
    clock += 16
    controller.notifyLayoutChange({ mayHaveClamped: true })
    controller.scheduleScroll()
    expect(baseScheduler.pendingCount()).toBe(1)
    scroller.setDimensions({ scrollHeight: 2800, scrollTop: 1000 })
    scroller.ops.length = 0
    controller.preserveScrollAfterLayout()
    expect(baseScheduler.pendingCount()).toBe(0)
    expect(scroller.ops).not.toContain('write:scrollTop')
    expect(scroller.rawScrollTop).toBe(1000)
    expect(controller.isPinned()).toBe(false)
    expect(pinnedEvents).toEqual([false, true, false])

    // 3. Unpinned toggles: scrolled up at scrollTop = 500 -> expand and collapse preserve position,
    //    staying unpinned when still > 4px above bottom and re-pinning only when landing within 4px.
    scroller.setDimensions({ scrollHeight: 3000, scrollTop: 500 })
    controller.handleScroll()
    expect(controller.isPinned()).toBe(false)

    // Show more while scrolled up
    scroller.setDimensions({ scrollHeight: 4200, scrollTop: 500 })
    scroller.ops.length = 0
    controller.preserveScrollAfterLayout()
    expect(scroller.ops).not.toContain('write:scrollTop')
    expect(scroller.rawScrollTop).toBe(500)
    expect(controller.isPinned()).toBe(false)

    // Show less while scrolled up: still 6px above bottom -> remains unpinned
    scroller.setDimensions({ scrollHeight: 1106, scrollTop: 500 })
    scroller.ops.length = 0
    controller.preserveScrollAfterLayout()
    expect(scroller.ops).not.toContain('write:scrollTop')
    expect(scroller.rawScrollTop).toBe(500)
    expect(controller.isPinned()).toBe(false)

    // Show less when maxScroll shrinks below scrollTop and browser naturally clamps scrollTop to 420
    scroller.setDimensions({ scrollHeight: 1020, scrollTop: 420 })
    scroller.ops.length = 0
    controller.preserveScrollAfterLayout()
    expect(scroller.ops).not.toContain('write:scrollTop')
    expect(scroller.rawScrollTop).toBe(420)
    expect(controller.isPinned()).toBe(true)

    // 4. Short transcript (maxScroll = 0) expanding into scrollable overflow unpins cleanly at scrollTop = 0.
    scroller.setDimensions({ scrollHeight: 400, clientHeight: 600, scrollTop: 0 })
    controller.scrollToBottom()
    expect(controller.isPinned()).toBe(true)
    scroller.setDimensions({ scrollHeight: 1200, clientHeight: 600, scrollTop: 0 })
    scroller.ops.length = 0
    controller.preserveScrollAfterLayout()
    expect(scroller.ops).not.toContain('write:scrollTop')
    expect(scroller.rawScrollTop).toBe(0)
    expect(controller.isPinned()).toBe(false)
    scroller.setDimensions({ scrollHeight: 400, clientHeight: 600, scrollTop: 0 })
    controller.preserveScrollAfterLayout()
    expect(controller.isPinned()).toBe(true)
  })
})

describe('memoized transcript components and MarkdownView hoisting', () => {
  it('wraps MarkdownView, BotBubbleItem, and AgentChatTranscriptItem in React.memo with hoisted plugins/components', () => {
    expect((MarkdownView as unknown as { $$typeof?: symbol }).$$typeof).toBe(REACT_MEMO_SYMBOL)
    expect((BotBubbleItem as unknown as { $$typeof?: symbol }).$$typeof).toBe(REACT_MEMO_SYMBOL)
    expect((AgentChatTranscriptItem as unknown as { $$typeof?: symbol }).$$typeof).toBe(REACT_MEMO_SYMBOL)

    expect(Array.isArray(MARKDOWN_REMARK_PLUGINS)).toBe(true)
    expect(MARKDOWN_REMARK_PLUGINS.length).toBeGreaterThanOrEqual(2)
    expect(typeof MARKDOWN_COMPONENTS.pre).toBe('function')
    expect(typeof MARKDOWN_COMPONENTS.code).toBe('function')
    expect(typeof MARKDOWN_COMPONENTS.img).toBe('function')
    expect(typeof MARKDOWN_COMPONENTS.a).toBe('function')
  })

  it('renders MarkdownView, BotBubbleItem, and AgentChatTranscriptItem accurately with hoisted renderers', () => {
    const mdHtml = renderToStaticMarkup(
      createElement(MarkdownView, {
        source: [
          '# Heading',
          '',
          '| Col A | Col B |',
          '| --- | --- |',
          '| 1 | `inline` |',
          '',
          'See [local](docs/guide.md) and [web](https://example.com).',
          '',
          '```ts',
          'const x = 1',
          '```',
        ].join('\n'),
        path: '',
        repoPath: '/repo',
        onOpenFile: () => undefined,
        copyCodeBlocks: true,
      }),
    )

    expect(mdHtml).toContain('<h1>Heading</h1>')
    expect(mdHtml).toContain('<table>')
    expect(mdHtml).toContain('class="og-markdown__inline"')
    expect(mdHtml).toContain('href="#docs/guide.md"')
    expect(mdHtml).toContain('href="https://example.com"')
    expect(mdHtml).toContain('data-testid="markdown-code-copy"')

    const botHtml = renderToStaticMarkup(
      createElement(BotBubbleItem, {
        item: {
          kind: 'assistant',
          id: '42',
          text: 'Hello **bot**',
          thinking: '',
          streaming: false,
          at: 1700000000000,
        },
        showThinking: false,
        botId: 'bot-1',
        botName: 'Product Owner',
        botHomeDir: '/tmp/bot-1',
        onQuote: () => undefined,
        onJumpToMessage: () => undefined,
        onAnswerApproval: async () => undefined,
        onPreviewImage: () => undefined,
        onOpenFile: () => undefined,
        highlighted: true,
      }),
    )

    expect(botHtml).toContain('data-testid="bot-message-assistant"')
    expect(botHtml).toContain('og-bots__row--highlight')
    expect(botHtml).toContain('<strong>bot</strong>')

    const chatHtml = renderToStaticMarkup(
      createElement(AgentChatTranscriptItem, {
        item: {
          kind: 'assistant',
          text: 'Hello **agent**',
          thinking: '',
          streaming: false,
        },
        showThinking: false,
        repoPath: '/repo',
        openFile: () => undefined,
        onPreviewImage: () => undefined,
      }),
    )

    expect(chatHtml).toContain('data-testid="chat-assistant"')
    expect(chatHtml).toContain('<strong>agent</strong>')
  })
})
