import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  applyAgentChatEvent,
  applyAgentChatEvents,
  visibleBotTranscriptItems,
  visibleTranscriptItems,
  type AgentChatEvent,
  type AgentModelInfo,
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
  ANCHOR_SCROLL_DELTA_EPSILON,
  applyVirtualSpacerHeights,
  clearScopedVirtualSpacers,
  computeAnchorScrollDelta,
  createScopedSpacerState,
  EMPTY_VIRTUAL_RANGE,
  reconcileVirtualizerRender,
  selectVisibleScrollAnchor,
  syncScopedVirtualSpacers,
  TranscriptVirtualizerEngine,
  type SpacerStyleTarget,
  type VirtualizerReconcileState,
} from '@shared/transcriptVirtualizer'
import { activeTranscriptStatus } from '@renderer/components/chat/ChatTranscriptItems'
import type {
  AgentChatSessionEvent,
  AgentChatSessionHandle,
  AiBackend,
  CreateChatSessionOptions,
} from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { createSharedOpengitDb } from '../src/main/db/opengitDb'
import { createEventBus } from '../src/main/events'
import { createQueuesService } from '../src/main/queues'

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

    // 40 rapid streaming text deltas must keep ALL prior entries, keys array (once visible), and BOTH lookup Maps identical by reference!
    const baselineKeysFull = fullProj.keys
    let baselineKeysHidden: readonly string[] | null = null
    for (let i = 0; i < 40; i++) {
      transcript = applyAgentChatEvent(transcript, { type: 'text', delta: `chunk-${i} `, at: 50_020 + i })
      hiddenProj = projectBotTranscriptIncremental(hiddenProj, transcript.items, false)
      fullProj = projectBotTranscriptIncremental(fullProj, transcript.items, true)
      if (i === 0) {
        baselineKeysHidden = hiddenProj.keys
      }
    }
    assertMatchesReference()

    expect(hiddenProj.itemById).toBe(baselineItemByIdHidden)
    expect(hiddenProj.visibleIndexByMessageId).toBe(baselineIndexByIdHidden)
    expect(hiddenProj.keys).toBe(baselineKeysHidden)
    expect(fullProj.keys).toBe(baselineKeysFull)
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

  it('maintains exact spacer and totalHeight invariants across repeated Show more -> Show less -> Show more row toggles without aboveViewportDelta drift (issue #229)', () => {
    const engine = new TranscriptVirtualizerEngine({ gap: 10, estimatedItemHeight: 84 })
    const keys = Array.from({ length: 60 }, (_, i) => `bot:msg:${i + 1}`)
    engine.syncKeys(keys)

    // Measure several rows around the toggled message (index 45 = non-final, index 59 = final).
    engine.measureItemsBatch([
      { key: keys[44], height: 96 },
      { key: keys[45], height: 312 }, // collapsed long message
      { key: keys[46], height: 72 },
      { key: keys[59], height: 312 }, // collapsed final message
    ])
    const baseTotal = engine.totalHeight

    const assertSliceInvariant = (range: ReturnType<typeof engine.buildRange>) => {
      let sliceHeight = 0
      for (let i = range.startIndex; i <= range.endIndex; i++) {
        sliceHeight += engine.getHeightForKey(keys[i])
        if (i < range.endIndex) sliceHeight += 10
      }
      expect(range.topSpacerHeight + sliceHeight + range.bottomSpacerHeight).toBe(range.totalHeight)
      expect(range.totalHeight).toBe(engine.totalHeight)
    }

    // Expand non-final row 45 from 312 -> 1480 with aboveViewportThreshold = undefined (preserveScroll mode)
    const expandNonFinal = engine.measureItemsBatch([{ key: keys[45], height: 1480 }], undefined)
    expect(expandNonFinal.anyChanged).toBe(true)
    expect(expandNonFinal.aboveViewportDelta).toBe(0)
    expect(engine.totalHeight).toBe(baseTotal + (1480 - 312))
    assertSliceInvariant(engine.buildRange(38, 52))

    // Collapse non-final row 45 back to 312
    const collapseNonFinal = engine.measureItemsBatch([{ key: keys[45], height: 312 }], undefined)
    expect(collapseNonFinal.anyChanged).toBe(true)
    expect(collapseNonFinal.aboveViewportDelta).toBe(0)
    expect(engine.totalHeight).toBe(baseTotal)
    assertSliceInvariant(engine.buildRange(38, 52))

    // Expand final row 59 from 312 -> 1620, then collapse, then expand again
    const expandFinal1 = engine.measureItemsBatch([{ key: keys[59], height: 1620 }], undefined)
    expect(expandFinal1.anyChanged).toBe(true)
    expect(expandFinal1.aboveViewportDelta).toBe(0)
    expect(engine.totalHeight).toBe(baseTotal + (1620 - 312))
    assertSliceInvariant(engine.buildRange(45, 59))

    const collapseFinal = engine.measureItemsBatch([{ key: keys[59], height: 312 }], undefined)
    expect(collapseFinal.anyChanged).toBe(true)
    expect(engine.totalHeight).toBe(baseTotal)
    assertSliceInvariant(engine.buildRange(45, 59))

    const expandFinal2 = engine.measureItemsBatch([{ key: keys[59], height: 1620 }], undefined)
    expect(expandFinal2.anyChanged).toBe(true)
    expect(engine.totalHeight).toBe(baseTotal + (1620 - 312))
    assertSliceInvariant(engine.buildRange(45, 59))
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

  it('scopes spacer CSS custom properties to the virtualized list target, skips redundant writes, handles remounts, and strips empty style attributes (issue #177)', () => {
    const makeMockElement = () => {
      const props = new Map<string, string>()
      let setCalls = 0
      let removeCalls = 0
      let removeStyleAttrCalls = 0
      let hasStyleAttr = false
      const target: SpacerStyleTarget = {
        style: {
          setProperty(k: string, v: string | null) {
            setCalls++
            if (v === null) {
              props.delete(k)
            } else {
              props.set(k, v)
              hasStyleAttr = true
            }
          },
          removeProperty(k: string) {
            removeCalls++
            props.delete(k)
          },
          get cssText() {
            return [...props.entries()].map(([k, v]) => `${k}: ${v};`).join(' ')
          },
        },
        removeAttribute(name: string) {
          if (name === 'style') {
            removeStyleAttrCalls++
            hasStyleAttr = false
          }
        },
      }
      return {
        target,
        props,
        get setCalls() {
          return setCalls
        },
        get removeCalls() {
          return removeCalls
        },
        get removeStyleAttrCalls() {
          return removeStyleAttrCalls
        },
        get hasStyleAttr() {
          return hasStyleAttr
        },
      }
    }

    const docRoot = makeMockElement()
    const listA = makeMockElement()
    const listB = makeMockElement()
    const state = createScopedSpacerState('--og-vlist-rw')

    // Unmounted list target does nothing and does not poison cache for first mount.
    expect(syncScopedVirtualSpacers(state, null, 1200, 400, '--og-vlist-rw')).toBe(false)
    expect(docRoot.setCalls).toBe(0)

    // First mount applies spacers strictly to listA (never docRoot).
    expect(syncScopedVirtualSpacers(state, listA.target, 1200.4, 399.6, '--og-vlist-rw')).toBe(true)
    expect(listA.props.get('--og-vlist-rw-top')).toBe('1200px')
    expect(listA.props.get('--og-vlist-rw-bottom')).toBe('400px')
    expect(listA.hasStyleAttr).toBe(true)
    expect(docRoot.props.size).toBe(0)
    expect(docRoot.setCalls).toBe(0)

    // Identical rounded values on same target are a zero-write no-op.
    const callsAfterFirst = listA.setCalls
    expect(syncScopedVirtualSpacers(state, listA.target, 1200.2, 400.1, '--og-vlist-rw')).toBe(false)
    expect(listA.setCalls).toBe(callsAfterFirst)

    // Sub-view remount to a new DOM element (listB) reapplies identical spacer heights and clears listA.
    expect(syncScopedVirtualSpacers(state, listB.target, 1200, 400, '--og-vlist-rw')).toBe(true)
    expect(listA.props.size).toBe(0)
    expect(listA.hasStyleAttr).toBe(false)
    expect(listA.removeStyleAttrCalls).toBe(1)
    expect(listB.props.get('--og-vlist-rw-top')).toBe('1200px')
    expect(listB.props.get('--og-vlist-rw-bottom')).toBe('400px')

    // Clearing to (0, 0) removes custom properties AND strips the empty style attribute.
    expect(syncScopedVirtualSpacers(state, listB.target, 0, 0, '--og-vlist-rw')).toBe(true)
    expect(listB.props.size).toBe(0)
    expect(listB.hasStyleAttr).toBe(false)
    expect(listB.removeStyleAttrCalls).toBe(1)

    // Setting spacers again and running unmount cleanup clears listB without touching docRoot.
    expect(syncScopedVirtualSpacers(state, listB.target, 640, 0, '--og-vlist-rw')).toBe(true)
    expect(listB.props.get('--og-vlist-rw-top')).toBe('640px')
    clearScopedVirtualSpacers(state, listB.target, '--og-vlist-rw')
    expect(listB.props.size).toBe(0)
    expect(listB.hasStyleAttr).toBe(false)
    expect(state.target).toBeNull()
    expect(docRoot.setCalls).toBe(0)
    expect(docRoot.removeCalls).toBe(0)
  })

  it('is idempotent across React StrictMode double renders during prepends and scope switches', () => {
    const engine = new TranscriptVirtualizerEngine({ gap: 10, estimatedItemHeight: 80 })
    const state: VirtualizerReconcileState = {
      prevScopeKey: 'bot-a',
      scrollTop: 0,
      forceIncludeIndex: null,
      lastPrependedHeight: 0,
      range: EMPTY_VIRTUAL_RANGE,
      cache: null,
    }

    // Initial render of 100 items at scrollTop = 0 (unpinned, user scrolled to top before Load older).
    const initialKeys = Array.from({ length: 100 }, (_, i) => `bot-a:msg:${i + 101}`)
    const r0 = reconcileVirtualizerRender(engine, state, {
      scopeKey: 'bot-a',
      keys: initialKeys,
      detachedWindow: false,
      version: 0,
      viewportHeight: 600,
      overscanPx: 400,
      minOverscanItems: 3,
      isPinned: false,
    })
    expect(r0.startIndex).toBe(0)

    // Prepend 100 older items and simulate React <StrictMode> calling render TWICE with identical inputs.
    const prependedKeys = [
      ...Array.from({ length: 100 }, (_, i) => `bot-a:msg:${i + 1}`),
      ...initialKeys,
    ]
    const renderInputs = {
      scopeKey: 'bot-a',
      keys: prependedKeys,
      detachedWindow: false,
      version: 0,
      viewportHeight: 600,
      overscanPx: 400,
      minOverscanItems: 3,
      isPinned: false,
    }

    const pass1Range = reconcileVirtualizerRender(engine, state, renderInputs)
    const pass1PrependedHeight = state.lastPrependedHeight
    const pass1ScrollTop = state.scrollTop
    expect(pass1Range.startIndex).toBe(100)
    expect(pass1Range.endIndex).toBe(r0.endIndex + 100)
    expect(pass1PrependedHeight).toBe(100 * 90)
    expect(pass1ScrollTop).toBe(100 * 90)

    // StrictMode second render pass with exact same inputs MUST NOT clobber prepend height or shift range!
    const pass2Range = reconcileVirtualizerRender(engine, state, renderInputs)
    expect(pass2Range).toEqual(pass1Range)
    expect(state.lastPrependedHeight).toBe(pass1PrependedHeight)
    expect(state.scrollTop).toBe(pass1ScrollTop)

    // Switching scopeKey directly while previous bot was unpinned must anchor the new bot at the bottom
    // and stay idempotent across StrictMode double render.
    const botBKeys = Array.from({ length: 120 }, (_, i) => `bot-b:msg:${i + 1}`)
    const switchInputs = {
      scopeKey: 'bot-b',
      keys: botBKeys,
      detachedWindow: false,
      version: 0,
      viewportHeight: 600,
      overscanPx: 400,
      minOverscanItems: 3,
      isPinned: false, // stale unpinned flag from Bot A before useLayoutEffect runs
    }
    const switchPass1 = reconcileVirtualizerRender(engine, state, switchInputs)
    expect(switchPass1.endIndex).toBe(119)
    expect(switchPass1.bottomSpacerHeight).toBe(0)
    const switchPass2 = reconcileVirtualizerRender(engine, state, switchInputs)
    expect(switchPass2).toEqual(switchPass1)
  })

  it('measures batches against pre-batch offsets so multiple tall rows above viewport all contribute to compensation', () => {
    const engine = new TranscriptVirtualizerEngine({ gap: 10, estimatedItemHeight: 84 })
    const keys = Array.from({ length: 100 }, (_, i) => `msg:${i}`)
    engine.syncKeys(keys)

    // Suppose viewport is at scrollTop = 8000 (around index 85, where offsets[85] = 85 * 94 = 7990).
    // Rows 80 and 81 are both above relScrollTop = 8000 before measurement:
    // offsets[80] + 84 = 7604 <= 8002, offsets[81] + 84 = 7698 <= 8002.
    // Row 88 is below relScrollTop (offsets[88] + 84 = 8356 > 8002).
    // If row 80 grows by +2000 first, mutating offsets mid-loop would push row 81 past 8002
    // and wrongly drop row 81's +1500 delta! Batch measurement must preserve both.
    const batch = engine.measureItemsBatch(
      [
        { key: 'msg:80', height: 2084 }, // +2000 above viewport
        { key: 'msg:81', height: 1584 }, // +1500 above viewport
        { key: 'msg:82', height: 84.2 }, // within epsilon -> cached, not changed
        { key: 'msg:88', height: 1284 }, // +1200 below viewport
        { key: 'msg:80', height: 2084 }, // duplicate key deduplicated
        { key: 'msg:83', height: Number.NaN }, // invalid ignored
        { key: 'msg:84', height: 0 }, // non-positive ignored
      ],
      8002,
    )

    expect(batch.anyChanged).toBe(true)
    expect(batch.changedCount).toBe(3)
    expect(batch.aboveViewportDelta).toBe(3500)
    expect(engine.hasMeasuredHeight('msg:82')).toBe(true)
    expect(engine.getHeightForKey('msg:80')).toBe(2084)
    expect(engine.getHeightForKey('msg:81')).toBe(1584)
    expect(engine.getHeightForKey('msg:88')).toBe(1284)

    // Re-measuring identical heights (as initial ResizeObserver callback does after pre-paint measurement)
    // must be a complete no-op with zero delta.
    const repeat = engine.measureItemsBatch(
      [
        { key: 'msg:80', height: 2084 },
        { key: 'msg:81', height: 1584 },
        { key: 'msg:88', height: 1284 },
      ],
      11502,
    )
    expect(repeat).toEqual({ anyChanged: false, aboveViewportDelta: 0, changedCount: 0 })
  })

  it('selects an overlapping visible scroll anchor and computes momentum-safe layout deltas while suppressing subpixel noise', () => {
    // 1. Multi-screen tall message straddling both top and bottom viewport edges.
    const tallAnchor = selectVisibleScrollAnchor({
      candidates: [
        { key: 'msg:74', index: 74, viewportTop: -2200, viewportBottom: -1510 },
        { key: 'msg:75', index: 75, viewportTop: -1500, viewportBottom: 2000 },
        { key: 'msg:76', index: 76, viewportTop: 2010, viewportBottom: 2100 },
      ],
      nextStartIndex: 70,
      nextEndIndex: 82,
      viewportHeight: 700,
      scrollTop: 8400,
    })
    expect(tallAnchor).toEqual({
      key: 'msg:75',
      index: 75,
      contentTopBefore: 6900, // -1500 + 8400
      scrollTopBefore: 8400,
    })

    // Suppose before commit, touch momentum scrolled up by 120px (scrollTop 8400 -> 8280),
    // AND an unmeasured tall row above msg:75 expanded by +2916px.
    // At commit time: viewportTopAfter = -1500 + 120 + 2916 = +1536, scrollTopAfter = 8280.
    // contentTopAfter = 1536 + 8280 = 9816 -> delta = 9816 - 6900 = +2916 (pure layout shift, preserving the 120px user scroll!).
    expect(
      computeAnchorScrollDelta(tallAnchor!.contentTopBefore, 1536 + 8280, undefined, {
        scrollTopBefore: tallAnchor!.scrollTopBefore!,
        scrollTopAfter: 8280,
        maxScrollAfter: 14_000,
      }),
    ).toBe(2916)

    // 2. When shorter-than-estimated rows mount above the viewport near the bottom,
    // scrollHeight shrinks and the browser clamps scrollTop from scrollTopBefore (5092)
    // down to maxScrollAfter (5074) before anchor compensation runs.
    // The clamp (18px) must NOT be double-subtracted on top of the -218px content shift.
    expect(
      computeAnchorScrollDelta(5200, 5200 - 218, undefined, {
        scrollTopBefore: 5092,
        scrollTopAfter: 5074,
        maxScrollAfter: 5074,
      }),
    ).toBe(-200)

    // If scrollHeight shrinks purely below the viewport (contentTop unchanged) and clamps
    // scrollTop to maxScrollAfter, no redundant scrollTop adjustment is emitted.
    expect(
      computeAnchorScrollDelta(5200, 5200, undefined, {
        scrollTopBefore: 5282,
        scrollTopAfter: 5182,
        maxScrollAfter: 5182,
      }),
    ).toBe(0)

    // If touch momentum already scrolled past the clamped maxScrollAfter ceiling,
    // preserve the user's extra upward scroll rather than snapping back to scrollTopBefore.
    expect(
      computeAnchorScrollDelta(5200, 5200 - 218, undefined, {
        scrollTopBefore: 5092,
        scrollTopAfter: 5020,
        maxScrollAfter: 5074,
      }),
    ).toBe(-218)

    // 3. Subpixel/spacer rounding noise (<= ANCHOR_SCROLL_DELTA_EPSILON) returns 0 so momentum scrolling is not disturbed.
    expect(computeAnchorScrollDelta(6900, 6900 + ANCHOR_SCROLL_DELTA_EPSILON)).toBe(0)
    expect(computeAnchorScrollDelta(6900, 6900 - 0.5)).toBe(0)
    expect(computeAnchorScrollDelta(6900, 6901)).toBe(1)
    expect(computeAnchorScrollDelta(Number.NaN, 6900)).toBe(0)

    // 3. Candidates outside the next range or outside the viewport are ignored; teleport to scrollTop <= 1 returns null.
    expect(
      selectVisibleScrollAnchor({
        candidates: [
          { key: 'msg:85', index: 85, viewportTop: 100, viewportBottom: 200 },
        ],
        nextStartIndex: 0,
        nextEndIndex: 20,
        viewportHeight: 700,
        scrollTop: 5000,
      }),
    ).toBeNull()

    expect(
      selectVisibleScrollAnchor({
        candidates: [
          { key: 'msg:10', index: 10, viewportTop: 940, viewportBottom: 1024 },
        ],
        nextStartIndex: 0,
        nextEndIndex: 14,
        viewportHeight: 700,
        scrollTop: 10,
      }),
    ).toBeNull()

    expect(
      selectVisibleScrollAnchor({
        candidates: [
          { key: 'msg:5', index: 5, viewportTop: 200, viewportBottom: 284 },
        ],
        nextStartIndex: 0,
        nextEndIndex: 14,
        viewportHeight: 700,
        scrollTop: 0,
      }),
    ).toBeNull()
  })
})

describe('main-process snapshot coalescer flush ordering', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
  })

  it('flushes deltas buffered during async model resolution before returning open, listMessagesPage, and getMessagesAround snapshots so no duplicate deltas fire later', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-coalescer-snapshot-'))
    cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

    const MODEL: AgentModelInfo = {
      provider: 'openai',
      id: 'gpt-4o',
      name: 'GPT-4o',
      reasoning: false,
      images: false,
    }

    let emitLive!: (event: AgentChatSessionEvent) => void
    let releasePrompt!: () => void
    const promptHold = new Promise<void>((resolve) => {
      releasePrompt = resolve
    })
    let streamStarted!: () => void
    const streamReady = new Promise<void>((resolve) => {
      streamStarted = resolve
    })

    // Hook invoked inside listChatModels so we can inject a live delta mid-await!
    let onModelLookup: (() => void) | null = null

    const backend: AiBackend = {
      async listCatalogProviders() {
        return []
      },
      async listAvailableModels() {
        return [MODEL]
      },
      async listChatModels() {
        await Promise.resolve()
        onModelLookup?.()
        return [MODEL]
      },
      async resolveModel() {
        return MODEL
      },
      async complete() {
        return { text: '', model: MODEL }
      },
      async runReadOnlyTask() {
        return { text: '', model: MODEL }
      },
      async syncSettings() {
        // no-op
      },
      shutdown() {
        // no-op
      },
      async createChatSession(sessionOpts: CreateChatSessionOptions): Promise<AgentChatSessionHandle> {
        const listeners = new Set<(event: AgentChatSessionEvent) => void>()
        let streaming = false
        emitLive = (event) => {
          for (const listener of [...listeners]) listener(event)
        }
        return {
          get model() {
            return MODEL
          },
          get isStreaming() {
            return streaming
          },
          get sessionFile() {
            return sessionOpts.sessionFile
          },
          subscribe(listener) {
            listeners.add(listener)
            return () => listeners.delete(listener)
          },
          async setModel() {
            return MODEL
          },
          async syncModel() {
            // no-op
          },
          async prepareAttachments() {
            return { images: [], text: '', shown: [] }
          },
          async prompt() {
            streaming = true
            emitLive({ type: 'text', delta: 'INIT-' })
            streamStarted()
            await promptHold
            emitLive({ type: 'message_end' })
            streaming = false
            emitLive({ type: 'settled', aborted: false })
          },
          async steer() {
            // no-op
          },
          async abort() {
            streaming = false
            emitLive({ type: 'settled', aborted: true })
          },
          dispose() {
            streaming = false
            listeners.clear()
          },
        }
      },
    }

    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
    sharedDb.open()
    const eventBus = createEventBus({ sharedDb })
    const queues = createQueuesService({ sharedDb, eventBus, recordDeadLetterErrors: false })

    const emittedEvents: AgentChatEvent[] = []
    const bots = createBotsApi({
      backend,
      dataDir: () => dataDir,
      queues,
      eventBus,
      emitEvent: (name, payload) => {
        if (name === 'bots:event') {
          emittedEvents.push((payload as { event: AgentChatEvent }).event)
        }
      },
    })
    queues.start()
    cleanups.push(() => {
      releasePrompt()
      queues.shutdown()
      bots.shutdown()
      eventBus.dispose()
      sharedDb.close()
    })

    const created = await bots.api.create({
      name: 'Snapshot Coalescer Bot',
      about: 'Tests flush ordering.',
      model: { provider: MODEL.provider, id: MODEL.id },
    })

    await bots.api.prompt(created.id, 'Start stream')
    await streamReady
    // Wait for initial 'INIT-' delta to flush out cleanly.
    await new Promise((r) => setTimeout(r, 40))

    // 1. open(): inject delta DURING await currentModels(); it must flush BEFORE open() returns,
    // leaving zero buffered deltas to fire after the snapshot!
    onModelLookup = () => {
      emitLive({ type: 'text', delta: 'DURING_OPEN-' })
    }
    const openDetail = await bots.api.open(created.id)
    onModelLookup = null
    const eventsRightAfterOpen = emittedEvents.length
    expect(openDetail.transcript.items.at(-1)).toMatchObject({
      kind: 'assistant',
      text: 'INIT-DURING_OPEN-',
    })
    await new Promise((r) => setTimeout(r, 45))
    expect(emittedEvents.length).toBe(eventsRightAfterOpen)

    // 2. listMessagesPage(): same invariant across await currentModels().
    onModelLookup = () => {
      emitLive({ type: 'text', delta: 'DURING_PAGE-' })
    }
    const pageResult = await bots.api.listMessagesPage(created.id)
    onModelLookup = null
    const eventsRightAfterPage = emittedEvents.length
    expect(pageResult.items.at(-1)).toMatchObject({
      kind: 'assistant',
      text: 'INIT-DURING_OPEN-DURING_PAGE-',
    })
    await new Promise((r) => setTimeout(r, 45))
    expect(emittedEvents.length).toBe(eventsRightAfterPage)

    // 3. getMessagesAround(): same invariant when !hasNewer attaches live streaming tail items.
    const userItem = openDetail.transcript.items.find(
      (item): item is Extract<typeof item, { kind: 'user' }> =>
        item.kind === 'user' && Boolean(item.id),
    )
    const userMsgId = Number(userItem?.id)
    expect(userMsgId).toBeGreaterThan(0)
    onModelLookup = () => {
      emitLive({ type: 'text', delta: 'DURING_AROUND' })
    }
    const aroundResult = await bots.api.getMessagesAround(created.id, userMsgId)
    onModelLookup = null
    const eventsRightAfterAround = emittedEvents.length
    expect(aroundResult?.items.at(-1)).toMatchObject({
      kind: 'assistant',
      text: 'INIT-DURING_OPEN-DURING_PAGE-DURING_AROUND',
    })
    await new Promise((r) => setTimeout(r, 45))
    expect(emittedEvents.length).toBe(eventsRightAfterAround)

    releasePrompt()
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
