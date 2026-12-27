import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  applyAgentChatEvent,
  applyAgentChatEvents,
  visibleBotTranscriptItems,
  visibleTranscriptItems,
  type AgentChatEvent,
  type AgentTranscript,
  type AgentTranscriptItem,
} from '@shared/agentChat'
import { prependOlderTranscriptItems } from '@shared/bots'
import {
  activeTranscriptStatusFromProjection,
  createTimedDeltaCoalescer,
  projectAgentTranscriptIncremental,
  projectBotTranscriptIncremental,
  type TimedCoalescerHandle,
  type TimedCoalescerScheduler,
} from '@shared/transcriptProjection'
import {
  applyVirtualSpacerHeights,
  EMPTY_VIRTUAL_RANGE,
  TranscriptVirtualizerEngine,
} from '@shared/transcriptVirtualizer'
import { activeTranscriptStatus } from '@renderer/components/chat/ChatTranscriptItems'

vi.mock('@renderer/api/client', () => ({
  api: {
    app: {
      openExternal: vi.fn(),
      openPath: vi.fn(),
      readImage: vi.fn(),
      showItemInFolder: vi.fn(),
    },
    bots: {},
    chat: {},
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

const { MarkdownView } = await import('@renderer/components/code/MarkdownView')
const {
  MarkdownContent,
  REMOTE_MARKDOWN_COMPONENTS,
  REMOTE_MARKDOWN_REMARK_PLUGINS,
} = await import('../src/remote-web/src/components/MarkdownContent')

const REACT_MEMO_SYMBOL = Symbol.for('react.memo')

function makeRichHistory(pairs: number): AgentTranscript {
  const items: AgentTranscriptItem[] = []
  let nextId = 1
  for (let i = 0; i < pairs; i++) {
    items.push({ kind: 'user', id: String(nextId++), text: `Question ${i}`, at: 1000 + i * 10 })
    if (i % 5 === 0) {
      items.push({
        kind: 'user',
        id: String(nextId++),
        text: `Routine prompt ${i}`,
        origin: { kind: 'system', source: 'routine', routineId: 'r-1', routineName: 'Daily' },
        at: 1000 + i * 10 + 1,
      })
    }
    if (i % 3 === 0) {
      items.push({
        kind: 'tool',
        id: `tool-${i}`,
        name: 'read',
        summary: `file-${i}.ts`,
        status: 'done',
        output: 'ok',
        at: 1000 + i * 10 + 2,
      })
    }
    if (i % 7 === 0) {
      items.push({
        kind: 'approval',
        requestId: `req-${i}`,
        tool: 'bash',
        summary: 'echo hi',
        answer: i % 14 === 0 ? 'denied' : 'allowed',
        at: 1000 + i * 10 + 3,
      })
    }
    items.push({
      kind: 'assistant',
      id: String(nextId++),
      text: `Answer **${i}**`,
      thinking: i % 2 === 0 ? `Thought ${i}` : '',
      streaming: false,
      at: 1000 + i * 10 + 4,
    })
  }
  return { items, busy: false }
}

function createFakeTimerScheduler(): TimedCoalescerScheduler & {
  pendingCount: () => number
  advanceBy: (ms: number) => void
  runAll: () => void
} {
  let now = 0
  let nextId = 1
  const timers = new Map<number, { runAt: number; cb: () => void }>()
  return {
    pendingCount: () => timers.size,
    setTimeout(cb, ms) {
      const id = nextId++
      timers.set(id, { runAt: now + ms, cb })
      return id as unknown as TimedCoalescerHandle
    },
    clearTimeout(handle) {
      timers.delete(handle as unknown as number)
    },
    advanceBy(ms) {
      now += ms
      const due = [...timers.entries()]
        .filter(([, entry]) => entry.runAt <= now)
        .sort((a, b) => a[1].runAt - b[1].runAt)
      for (const [id, entry] of due) {
        if (!timers.delete(id)) continue
        entry.cb()
      }
    },
    runAll() {
      while (timers.size > 0) {
        const next = [...timers.entries()].sort((a, b) => a[1].runAt - b[1].runAt)[0]
        timers.delete(next[0])
        now = Math.max(now, next[1].runAt)
        next[1].cb()
      }
    },
  }
}

describe('incremental transcript projections', () => {
  it('matches visibleBotTranscriptItems exactly across streaming, tools, approvals, notices, and visibility toggles while preserving prefix identity', () => {
    let transcript = makeRichHistory(150) // ~450 items
    let hiddenProj = projectBotTranscriptIncremental(null, transcript.items, false)
    let fullProj = projectBotTranscriptIncremental(null, transcript.items, true)

    const assertMatchesReference = () => {
      const refHidden = visibleBotTranscriptItems(transcript.items, false)
      const refFull = visibleBotTranscriptItems(transcript.items, true)
      expect(hiddenProj.entries).toEqual(refHidden.entries)
      expect(hiddenProj.hiddenCount).toBe(refHidden.hiddenCount)
      expect(fullProj.entries).toEqual(refFull.entries)
      expect(fullProj.hiddenCount).toBe(refFull.hiddenCount)
      expect(
        activeTranscriptStatusFromProjection(transcript, hiddenProj, { hideThinkingAndTools: true }),
      ).toEqual(activeTranscriptStatus(transcript, { hideThinkingAndTools: true }))
      expect(
        activeTranscriptStatusFromProjection(transcript, fullProj, { hideThinkingAndTools: false }),
      ).toEqual(activeTranscriptStatus(transcript, { hideThinkingAndTools: false }))
    }

    assertMatchesReference()

    // Start a live turn with user message + thinking + streaming text deltas.
    transcript = applyAgentChatEvent(transcript, {
      type: 'user',
      text: 'Stream a reply',
      messageId: '9001',
      timestamp: 50_000,
    })
    hiddenProj = projectBotTranscriptIncremental(hiddenProj, transcript.items, false)
    fullProj = projectBotTranscriptIncremental(fullProj, transcript.items, true)
    assertMatchesReference()
    expect(hiddenProj.itemById.get('9001')?.kind).toBe('user')

    // First streaming delta creates assistant item (no id yet).
    transcript = applyAgentChatEvent(transcript, { type: 'thinking_start', at: 50_010 })
    hiddenProj = projectBotTranscriptIncremental(hiddenProj, transcript.items, false)
    fullProj = projectBotTranscriptIncremental(fullProj, transcript.items, true)
    assertMatchesReference()

    const baselineEntriesHidden = hiddenProj.entries
    const baselineItemByIdHidden = hiddenProj.itemById
    const baselineIndexByIdHidden = hiddenProj.visibleIndexByMessageId

    // 40 rapid streaming text deltas must keep ALL prior entries and BOTH lookup Maps identical by reference!
    for (let i = 0; i < 40; i++) {
      transcript = applyAgentChatEvent(transcript, { type: 'text', delta: `chunk-${i} `, at: 50_020 + i })
      hiddenProj = projectBotTranscriptIncremental(hiddenProj, transcript.items, false)
      fullProj = projectBotTranscriptIncremental(fullProj, transcript.items, true)
    }
    assertMatchesReference()

    expect(hiddenProj.itemById).toBe(baselineItemByIdHidden)
    expect(hiddenProj.visibleIndexByMessageId).toBe(baselineIndexByIdHidden)
    for (let i = 0; i < baselineEntriesHidden.length; i++) {
      expect(hiddenProj.entries[i]).toBe(baselineEntriesHidden[i])
    }

    // Queued message event must NOT change transcript.items -> projection returns exact same reference.
    const prevProjRef = hiddenProj
    transcript = applyAgentChatEvent(transcript, { type: 'queued', id: 'q-1', text: 'Follow up' })
    hiddenProj = projectBotTranscriptIncremental(hiddenProj, transcript.items, false)
    expect(hiddenProj).toBe(prevProjRef)

    // Tool call + approval + approval_done + tool_end + message_end + settled.
    const lifecycleEvents: AgentChatEvent[] = [
      { type: 'message_end', messageId: '9002', timestamp: 50_200 },
      { type: 'tool_start', id: 'live-tool-1', name: 'bash', summary: 'ls -la', at: 50_210 },
      {
        type: 'approval',
        requestId: 'live-req-1',
        toolCallId: 'live-tool-1',
        tool: 'bash',
        summary: 'ls -la',
        at: 50_220,
      },
      { type: 'approval_done', requestId: 'live-req-1', allowed: true, at: 50_230 },
      { type: 'tool_end', id: 'live-tool-1', isError: false, output: 'done', at: 50_240 },
      { type: 'notice', text: 'Compacted conversation.', tone: 'info', messageId: '9003', timestamp: 50_250 },
      { type: 'settled', aborted: false, at: 50_260 },
    ]
    for (const ev of lifecycleEvents) {
      transcript = applyAgentChatEvent(transcript, ev)
      hiddenProj = projectBotTranscriptIncremental(hiddenProj, transcript.items, false)
      fullProj = projectBotTranscriptIncremental(fullProj, transcript.items, true)
      assertMatchesReference()
    }
    expect(hiddenProj.itemById.get('9002')).toMatchObject({ kind: 'assistant', id: '9002', streaming: false })
    expect(hiddenProj.visibleIndexByMessageId.get('9002')).toBeDefined()
    expect(hiddenProj.visibleIndexByMessageId.get('9003')).toBeDefined()
  })

  it('handles older-page prepends incrementally with accurate shifted indices and lookups', () => {
    const newer: AgentTranscriptItem[] = [
      { kind: 'user', id: '201', text: 'Newer user', at: 2010 },
      { kind: 'assistant', id: '202', text: 'Newer assistant', thinking: 'hidden thought', streaming: false, at: 2020 },
    ]
    const older: AgentTranscriptItem[] = [
      { kind: 'user', id: '101', text: 'Older user', at: 1010 },
      { kind: 'tool', id: 'old-tool', name: 'read', summary: 'a.ts', status: 'done', output: 'ok', at: 1015 },
      { kind: 'assistant', id: '102', text: 'Older assistant', thinking: '', streaming: false, at: 1020 },
    ]

    const beforeProj = projectBotTranscriptIncremental(null, newer, false)
    expect(beforeProj.visibleIndexByMessageId.get('201')).toBe(0)
    expect(beforeProj.visibleIndexByMessageId.get('202')).toBe(1)

    const merged = prependOlderTranscriptItems(newer, older)
    expect(merged.addedCount).toBe(3)

    const afterProj = projectBotTranscriptIncremental(beforeProj, merged.items, false)
    const ref = visibleBotTranscriptItems(merged.items, false)
    expect(afterProj.entries).toEqual(ref.entries)
    expect(afterProj.hiddenCount).toBe(ref.hiddenCount)
    expect(afterProj.visibleIndexByMessageId.get('101')).toBe(0)
    expect(afterProj.visibleIndexByMessageId.get('102')).toBe(1)
    expect(afterProj.visibleIndexByMessageId.get('201')).toBe(2)
    expect(afterProj.visibleIndexByMessageId.get('202')).toBe(3)
    expect(afterProj.itemById.get('101')).toMatchObject({ kind: 'user', text: 'Older user' })
    expect(afterProj.itemById.get('202')).toMatchObject({ kind: 'assistant', text: 'Newer assistant' })
  })

  it('projects Agent Chat transcripts incrementally in minimal and full modes', () => {
    let transcript = makeRichHistory(80)
    let minProj = projectAgentTranscriptIncremental(null, transcript.items, true)
    let fullProj = projectAgentTranscriptIncremental(null, transcript.items, false)

    expect(minProj.entries).toEqual(visibleTranscriptItems(transcript.items, true))
    expect(fullProj.entries).toEqual(visibleTranscriptItems(transcript.items, false))

    const prevMinEntries = minProj.entries
    transcript = applyAgentChatEvents(transcript, [
      { type: 'text', delta: 'Hello ' },
      { type: 'text', delta: 'agent!' },
    ])
    minProj = projectAgentTranscriptIncremental(minProj, transcript.items, true)
    fullProj = projectAgentTranscriptIncremental(fullProj, transcript.items, false)

    expect(minProj.entries).toEqual(visibleTranscriptItems(transcript.items, true))
    expect(fullProj.entries).toEqual(visibleTranscriptItems(transcript.items, false))
    for (let i = 0; i < prevMinEntries.length; i++) {
      expect(minProj.entries[i]).toBe(prevMinEntries[i])
    }
  })
})

describe('createTimedDeltaCoalescer', () => {
  it('coalesces high-frequency text and thinking deltas per bounded interval while preserving exact final text', () => {
    const scheduler = createFakeTimerScheduler()
    const emitted: Array<{ key: string; event: AgentChatEvent }> = []
    const coalescer = createTimedDeltaCoalescer<string>(
      (key, event) => emitted.push({ key, event }),
      { intervalMs: 24, scheduler },
    )

    for (let i = 0; i < 60; i++) {
      coalescer.push('bot-1', { type: 'text', delta: `t${i}-`, at: 100 + i })
    }
    expect(emitted).toHaveLength(0)
    expect(scheduler.pendingCount()).toBe(1)
    expect(coalescer.hasPending('bot-1')).toBe(true)

    scheduler.advanceBy(24)
    expect(emitted).toHaveLength(1)
    expect(emitted[0]).toEqual({
      key: 'bot-1',
      event: {
        type: 'text',
        delta: Array.from({ length: 60 }, (_, i) => `t${i}-`).join(''),
        at: 159,
      },
    })
    expect(coalescer.hasPending()).toBe(false)
  })

  it('synchronously flushes buffered deltas in strict arrival order before non-delta lifecycle events', () => {
    const scheduler = createFakeTimerScheduler()
    const emitted: Array<{ key: string; event: AgentChatEvent }> = []
    const coalescer = createTimedDeltaCoalescer<string>(
      (key, event) => emitted.push({ key, event }),
      { intervalMs: 24, scheduler },
    )

    coalescer.push('bot-1', { type: 'thinking', delta: 'Step 1. ', at: 10 })
    coalescer.push('bot-1', { type: 'thinking', delta: 'Step 2.', at: 11 })
    coalescer.push('bot-1', { type: 'text', delta: 'Final ', at: 12 })
    coalescer.push('bot-1', { type: 'text', delta: 'answer.', at: 13 })
    coalescer.push('bot-1', { type: 'message_end', messageId: '42', timestamp: 20 })
    coalescer.push('bot-1', { type: 'settled', aborted: false, at: 21 })

    expect(scheduler.pendingCount()).toBe(0)
    expect(emitted).toEqual([
      { key: 'bot-1', event: { type: 'thinking', delta: 'Step 1. Step 2.', at: 11 } },
      { key: 'bot-1', event: { type: 'text', delta: 'Final answer.', at: 13 } },
      { key: 'bot-1', event: { type: 'message_end', messageId: '42', timestamp: 20 } },
      { key: 'bot-1', event: { type: 'settled', aborted: false, at: 21 } },
    ])
  })

  it('isolates streams, flushes explicitly on switch/unmount, and discards cleanly on clear', () => {
    const scheduler = createFakeTimerScheduler()
    const emitted: Array<{ key: string; event: AgentChatEvent }> = []
    const coalescer = createTimedDeltaCoalescer<string>(
      (key, event) => emitted.push({ key, event }),
      { intervalMs: 24, scheduler },
    )

    coalescer.push('bot-a', { type: 'text', delta: 'alpha' })
    coalescer.push('bot-b', { type: 'text', delta: 'beta' })
    coalescer.clear('bot-a')
    coalescer.flush('bot-b')

    expect(emitted).toEqual([{ key: 'bot-b', event: { type: 'text', delta: 'beta' } }])
    expect(scheduler.pendingCount()).toBe(0)
    expect(coalescer.hasPending()).toBe(false)
  })
})

describe('TranscriptVirtualizerEngine', () => {
  it('returns EMPTY_VIRTUAL_RANGE for empty transcripts and bounded windows for 1,500 items', () => {
    const engine = new TranscriptVirtualizerEngine({ gap: 10, estimatedItemHeight: 80 })
    expect(engine.computeRange({ scrollTop: 0, viewportHeight: 600 })).toEqual(EMPTY_VIRTUAL_RANGE)

    const keys = Array.from({ length: 1500 }, (_, i) => `bot-1:msg:${i + 1}`)
    engine.syncKeys(keys)

    // Bottom-anchored initial open mounts only a bounded tail slice.
    const bottomRange = engine.computeRange({
      scrollTop: 0,
      viewportHeight: 600,
      overscanPx: 400,
      anchorBottom: true,
    })
    expect(bottomRange.endIndex).toBe(1499)
    const bottomRendered = bottomRange.endIndex - bottomRange.startIndex + 1
    expect(bottomRendered).toBeGreaterThan(5)
    expect(bottomRendered).toBeLessThan(30)
    expect(bottomRange.bottomSpacerHeight).toBe(0)
    expect(bottomRange.topSpacerHeight).toBeGreaterThan(100_000)

    // Verify exact height invariant: topSpacer + renderedSliceHeight + bottomSpacer === totalHeight.
    const midRange = engine.computeRange({
      scrollTop: 50_000,
      viewportHeight: 600,
      overscanPx: 400,
    })
    const midRenderedCount = midRange.endIndex - midRange.startIndex + 1
    expect(midRenderedCount).toBeLessThan(35)
    let renderedHeight = 0
    for (let i = midRange.startIndex; i <= midRange.endIndex; i++) {
      renderedHeight += engine.getHeightForKey(keys[i])
      if (i < midRange.endIndex) renderedHeight += 10
    }
    expect(midRange.topSpacerHeight + renderedHeight + midRange.bottomSpacerHeight).toBe(midRange.totalHeight)
  })

  it('tracks variable item heights, carries measured height across streaming-to-persisted key transition, and detects prefix prepends', () => {
    const engine = new TranscriptVirtualizerEngine({ gap: 10, estimatedItemHeight: 80 })
    const initialKeys = ['k:100', 'k:101', 'k:stream-2']
    engine.syncKeys(initialKeys)

    // Measure variable heights (short bubble + tall Markdown block).
    const m1 = engine.measureItem('k:100', 52)
    const m2 = engine.measureItem('k:101', 340)
    const m3 = engine.measureItem('k:stream-2', 220)
    expect(m1.changed).toBe(true)
    expect(m2.changed).toBe(true)
    expect(m3.changed).toBe(true)
    expect(engine.totalHeight).toBe(52 + 10 + 340 + 10 + 220)

    // Finalizing the streaming item assigns its persisted ID key -> measured height carries over!
    engine.syncKeys(['k:100', 'k:101', 'k:102'])
    expect(engine.getHeightForKey('k:102')).toBe(220)
    expect(engine.totalHeight).toBe(52 + 10 + 340 + 10 + 220)

    // Prepending 100 older keys detects exact prepend shift & height while keeping existing measured heights.
    const olderKeys = Array.from({ length: 100 }, (_, i) => `k:${i}`)
    const prependResult = engine.syncKeys([...olderKeys, 'k:100', 'k:101', 'k:102'])
    expect(prependResult.prependedCount).toBe(100)
    expect(prependResult.prependedHeight).toBe(100 * (80 + 10))
    expect(engine.getHeightForKey('k:101')).toBe(340)
    expect(engine.getIndexForKey('k:100')).toBe(100)
  })

  it('centers jumped targets via forceIncludeIndex and applies CSP-safe CSSOM spacer properties', () => {
    const engine = new TranscriptVirtualizerEngine({ gap: 10, estimatedItemHeight: 80 })
    const keys = Array.from({ length: 1000 }, (_, i) => `m:${i}`)
    engine.syncKeys(keys)

    const jumped = engine.computeRange({
      scrollTop: 85_000,
      viewportHeight: 600,
      forceIncludeIndex: 12,
    })
    expect(jumped.startIndex).toBeLessThanOrEqual(12)
    expect(jumped.endIndex).toBeGreaterThanOrEqual(12)
    expect(jumped.endIndex - jumped.startIndex + 1).toBeLessThan(35)

    const rootProps = new Map<string, string | null>()
    const rootTarget = {
      style: {
        setProperty: (k: string, v: string | null) => rootProps.set(k, v),
        removeProperty: (k: string) => rootProps.delete(k),
      },
    }
    applyVirtualSpacerHeights(rootTarget, jumped.topSpacerHeight, jumped.bottomSpacerHeight, '--og-vlist-rw')
    expect(rootProps.get('--og-vlist-rw-top')).toBe(`${Math.round(jumped.topSpacerHeight)}px`)
    expect(rootProps.get('--og-vlist-rw-bottom')).toBe(`${Math.round(jumped.bottomSpacerHeight)}px`)

    // Clearing to 0 removes properties cleanly so no stale custom properties linger.
    applyVirtualSpacerHeights(rootTarget, 0, 0, '--og-vlist-rw')
    expect(rootProps.has('--og-vlist-rw-top')).toBe(false)
    expect(rootProps.has('--og-vlist-rw-bottom')).toBe(false)
  })
})

describe('streaming Markdown optimization', () => {
  it('renders plain preformatted text while streaming and full Markdown once settled on Desktop and Remote Web', () => {
    const sampleMd = '# Heading\n\n**Bold** text\n\n```ts\nconst answer = 42\n```'

    // Desktop MarkdownView while streaming: cheap plain text, zero Markdown AST nodes.
    const desktopStreaming = renderToStaticMarkup(
      createElement(MarkdownView, {
        source: sampleMd,
        path: '',
        repoPath: '/tmp',
        onOpenFile: () => undefined,
        copyCodeBlocks: true,
        streaming: true,
      }),
    )
    expect(desktopStreaming).toContain('data-testid="markdown-streaming"')
    expect(desktopStreaming).not.toContain('<h1>')
    expect(desktopStreaming).not.toContain('<strong>')
    expect(desktopStreaming).toContain('# Heading')

    // Desktop MarkdownView once settled: exact full Markdown output.
    const desktopSettled = renderToStaticMarkup(
      createElement(MarkdownView, {
        source: sampleMd,
        path: '',
        repoPath: '/tmp',
        onOpenFile: () => undefined,
        copyCodeBlocks: true,
        streaming: false,
      }),
    )
    expect(desktopSettled).toContain('data-testid="markdown-view"')
    expect(desktopSettled).toContain('<h1>Heading</h1>')
    expect(desktopSettled).toContain('<strong>Bold</strong>')
    expect(desktopSettled).toContain('data-testid="markdown-code-copy"')

    // Remote Web MarkdownContent: memoized with hoisted plugins/components, cheap streaming -> exact settled Markdown.
    expect((MarkdownContent as unknown as { $$typeof?: symbol }).$$typeof).toBe(REACT_MEMO_SYMBOL)
    expect(REMOTE_MARKDOWN_REMARK_PLUGINS.length).toBeGreaterThanOrEqual(1)
    expect(typeof REMOTE_MARKDOWN_COMPONENTS.pre).toBe('function')

    const rwStreaming = renderToStaticMarkup(createElement(MarkdownContent, { source: sampleMd, streaming: true }))
    expect(rwStreaming).toContain('data-testid="markdown-streaming"')
    expect(rwStreaming).not.toContain('<h1>')
    expect(rwStreaming).not.toContain('style=')

    const rwSettled = renderToStaticMarkup(createElement(MarkdownContent, { source: sampleMd, streaming: false }))
    expect(rwSettled).toContain('data-testid="markdown-view"')
    expect(rwSettled).toContain('<h1>Heading</h1>')
    expect(rwSettled).toContain('<strong>Bold</strong>')
    expect(rwSettled).toContain('data-testid="markdown-code-copy"')
    expect(rwSettled).not.toContain('style=')
  })
})
