import { promises as fs, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createAgentChatApi } from '../src/main/agentChat'
import { createPiBackend, forwardAgentSessionEvent } from '../src/main/piBackend'
import type { AgentChatSessionEvent, AgentChatSessionHandle, AiBackend, CreateChatSessionOptions } from '../src/main/aiBackend'
import { createServer } from 'node:http'
import {
  applyAgentChatEvent,
  describeChatCheckout,
  EMPTY_TRANSCRIPT,
  fileBlock,
  filterChatSessions,
  formatElapsed,
  formatLineColumnRange,
  formatSessionDateBucket,
  formatSessionRelativeTime,
  gitContextBlock,
  gitContextDetail,
  gitContextKey,
  gitContextLabel,
  hasPendingApproval,
  isGitContextAttachment,
  isReadOnlyTool,
  isToolBlocked,
  looksBinary,
  MAX_TOOL_INPUT_CHARS,
  needsApproval,
  READ_ONLY_TOOLS,
  requiresApproval,
  sanitizePersistedTranscript,
  toolCallDisplayText,
  toolCallSectionLabel,
  toolInput,
  toolOutput,
  toolSummary,
  toolSummaryPreview,
  toolTooltipPreview,
  validAgentAccess,
  visibleBotTranscriptItems,
  visibleTranscriptItems,
  type AgentChatEvent,
  type AgentGitContext,
  type AgentModelInfo,
  type AgentSessionSummary,
  type AgentTranscript,
} from '../src/shared/agentChat'
import {
  CHAT_MODEL_LAST_USED,
  clampReasoningEffort,
  DEFAULT_AI_REASONING_EFFORT,
  DEFAULT_SETTINGS,
  effectiveAiReasoningEffort,
  effectiveChatReasoningEffort,
  isAiConfigured,
  isChatModelDisabled,
  isExplicitModelRef,
  isProviderUsable,
  mergeSettings,
  modelReasoningLevels,
  normalizeAiSettings,
  slugifyProviderId,
  supportedReasoningLevels,
  validChatReasoningEffortSetting,
  validReasoningEffort,
} from '../src/shared/settings'
import type { AiSettings } from '../src/shared/types'

const fold = (events: AgentChatEvent[], start: AgentTranscript = EMPTY_TRANSCRIPT) => events.reduce(applyAgentChatEvent, start)

describe('agent chat transcript', () => {
  it('joins the pieces of a message as they stream in', () => {
    const transcript = fold([
      { type: 'user', text: 'hi' },
      { type: 'thinking', delta: 'hm' },
      { type: 'text', delta: 'Hel' },
      { type: 'text', delta: 'lo' },
      { type: 'message_end' },
      { type: 'settled', aborted: false },
    ])
    expect(transcript).toEqual({
      busy: false,
      items: [
        { kind: 'user', text: 'hi' },
        { kind: 'assistant', text: 'Hello', thinking: 'hm', streaming: false, error: undefined },
      ],
    })
  })

  it('starts a new message after a tool call', () => {
    const transcript = fold([
      { type: 'user', text: 'status?' },
      { type: 'text', delta: 'Looking.' },
      { type: 'message_end' },
      { type: 'tool_start', id: 't1', name: 'bash', summary: 'git status' },
      { type: 'tool_end', id: 't1', isError: false, output: 'clean' },
      { type: 'text', delta: 'Clean.' },
    ])
    expect(transcript.busy).toBe(true)
    expect(transcript.items.map((item) => item.kind)).toEqual(['user', 'assistant', 'tool', 'assistant'])
    expect(transcript.items[2]).toMatchObject({ status: 'done', output: 'clean' })
  })

  it('shows why a message failed, even one that said nothing', () => {
    const transcript = fold([{ type: 'user', text: 'x' }, { type: 'message_end', error: 'No API key' }])
    expect(transcript.items[1]).toMatchObject({ kind: 'assistant', text: '', error: 'No API key' })
  })

  it('asks about a tool call where the call is shown, and records the answer', () => {
    const transcript = fold([
      { type: 'tool_start', id: 't1', name: 'bash', summary: 'rm -rf build' },
      { type: 'approval', requestId: 'r1', toolCallId: 't1', tool: 'bash', summary: 'rm -rf build' },
      { type: 'approval_done', requestId: 'r1', allowed: false },
    ])
    expect(transcript.items).toHaveLength(1)
    expect(transcript.items[0]).toMatchObject({ kind: 'tool', approval: { requestId: 'r1', answer: 'denied' } })
  })

  it('asks on its own line about a call not shown yet', () => {
    const transcript = fold([
      { type: 'approval', requestId: 'r1', toolCallId: 't9', tool: 'write', summary: 'a.txt' },
      { type: 'approval_done', requestId: 'r1', allowed: true },
    ])
    expect(transcript.items[0]).toMatchObject({ kind: 'approval', tool: 'write', answer: 'allowed' })
  })

  it('closes whatever was still going when a run is stopped', () => {
    const transcript = fold([
      { type: 'user', text: 'go' },
      { type: 'text', delta: 'Running' },
      { type: 'tool_start', id: 't1', name: 'bash', summary: 'sleep 100' },
      { type: 'settled', aborted: true },
    ])
    expect(transcript.busy).toBe(false)
    expect(transcript.items[1]).toMatchObject({ kind: 'assistant', streaming: false })
    expect(transcript.items[2]).toMatchObject({ kind: 'tool', status: 'error', output: 'Stopped.' })
    expect(transcript.items.at(-1)).toEqual({ kind: 'notice', text: 'Stopped.', tone: 'info' })
  })

  it('never changes the transcript it is given', () => {
    const before = fold([{ type: 'user', text: 'a' }, { type: 'text', delta: 'b' }])
    const copy = structuredClone(before)
    applyAgentChatEvent(before, { type: 'text', delta: 'c' })
    expect(before).toEqual(copy)
  })

  it('tracks thinking and tool execution timers across a multi-step turn', () => {
    // Waiting for the model after a user prompt starts the activity timer.
    let transcript = fold([{ type: 'user', text: 'check git', at: 1_000 }])
    expect(transcript).toMatchObject({ busy: true, activityStartedAt: 1_000 })

    // Thinking carries the pre-token wait time seamlessly into the thinking block.
    transcript = fold(
      [
        { type: 'thinking_start', at: 1_500 },
        { type: 'thinking', delta: 'checking status', at: 2_000 },
      ],
      transcript,
    )
    expect(transcript.items[1]).toMatchObject({
      kind: 'assistant',
      thinking: 'checking status',
      thinkingActive: true,
      thinkingStartedAt: 1_000,
    })

    // Ending thinking records its duration and starts the next phase timer.
    transcript = fold([{ type: 'thinking_end', at: 3_400 }, { type: 'toolcall_start', at: 3_500 }], transcript)
    expect(transcript.items[1]).toMatchObject({
      kind: 'assistant',
      thinkingDurationMs: 2_400,
      preparingTool: true,
    })
    expect((transcript.items[1] as Extract<AgentTranscript['items'][number], { kind: 'assistant' }>).thinkingActive).toBeUndefined()
    expect(transcript.activityStartedAt).toBe(3_500)

    // Executing a tool tracks its own start time and records its final duration.
    transcript = fold(
      [
        { type: 'message_end', at: 3_800 },
        { type: 'tool_start', id: 't1', name: 'bash', summary: 'git status', at: 4_000 },
      ],
      transcript,
    )
    expect(transcript.items[2]).toMatchObject({ kind: 'tool', status: 'running', startedAt: 4_000 })

    transcript = fold([{ type: 'tool_end', id: 't1', isError: false, output: 'clean', durationMs: 1_234, at: 5_300 }], transcript)
    expect(transcript.items[2]).toMatchObject({ kind: 'tool', status: 'done', durationMs: 1_234 })
    expect((transcript.items[2] as Extract<AgentTranscript['items'][number], { kind: 'tool' }>).startedAt).toBeUndefined()
    // After the tool finishes, the post-tool waiting timer starts from tool_end.
    expect(transcript.activityStartedAt).toBe(5_300)

    // Settling clears busy and the activity timer.
    transcript = fold([{ type: 'text', delta: 'All clean.', at: 6_000 }, { type: 'message_end', at: 6_500 }, { type: 'settled', aborted: false, at: 6_500 }], transcript)
    expect(transcript.busy).toBe(false)
    expect(transcript.activityStartedAt).toBeUndefined()
  })

  it('starts a tool execution timer when approved and omits duration when denied', () => {
    // Allowed after 10s of waiting: timer starts at approval, not when first prompted.
    let transcript = fold([
      { type: 'tool_start', id: 't1', name: 'bash', summary: 'echo hi', at: 1_000 },
      { type: 'approval', requestId: 'r1', toolCallId: 't1', tool: 'bash', summary: 'echo hi', at: 1_010 },
      { type: 'approval_done', requestId: 'r1', allowed: true, at: 11_000 },
    ])
    expect(transcript.items[0]).toMatchObject({ kind: 'tool', status: 'running', startedAt: 11_000 })
    transcript = fold([{ type: 'tool_end', id: 't1', isError: false, output: 'hi', at: 11_600 }], transcript)
    expect(transcript.items[0]).toMatchObject({ kind: 'tool', status: 'done', durationMs: 600 })

    // Denied: never ran, so no execution duration is recorded.
    const denied = fold([
      { type: 'tool_start', id: 't2', name: 'bash', summary: 'rm -rf /', at: 2_000 },
      { type: 'approval', requestId: 'r2', toolCallId: 't2', tool: 'bash', summary: 'rm -rf /', at: 2_010 },
      { type: 'approval_done', requestId: 'r2', allowed: false, at: 5_000 },
      { type: 'tool_end', id: 't2', isError: true, output: 'The user did not allow this.', at: 5_005 },
    ])
    expect(denied.items[0]).toMatchObject({ kind: 'tool', status: 'error' })
    expect((denied.items[0] as Extract<AgentTranscript['items'][number], { kind: 'tool' }>).durationMs).toBeUndefined()
  })

  it('closes active thinking and running tool timers when aborted', () => {
    const transcript = fold([
      { type: 'user', text: 'go', at: 1_000 },
      { type: 'thinking', delta: 'still thinking', at: 1_200 },
      { type: 'settled', aborted: true, at: 4_200 },
    ])
    expect(transcript.busy).toBe(false)
    expect(transcript.items[1]).toMatchObject({ kind: 'assistant', streaming: false, thinkingDurationMs: 3_200 })
    expect((transcript.items[1] as Extract<AgentTranscript['items'][number], { kind: 'assistant' }>).thinkingActive).toBeUndefined()
  })

  it('closes an open streaming thinking block when tool_start or notice arrives without message_end', () => {
    let transcript = fold([
      { type: 'user', text: 'inspect', at: 1_000 },
      { type: 'thinking', delta: 'step 1 thought', at: 2_000 },
      { type: 'tool_start', id: 'tc-1', name: 'read', summary: '/a.ts', at: 2_500 },
      { type: 'tool_end', id: 'tc-1', isError: false, output: 'ok', at: 3_000 },
      { type: 'thinking', delta: 'step 2 thought', at: 4_000 },
      { type: 'tool_start', id: 'tc-2', name: 'bash', summary: 'rg foo', at: 4_500 },
      { type: 'tool_end', id: 'tc-2', isError: false, output: 'ok', at: 5_000 },
      { type: 'thinking', delta: 'step 3 thought', at: 6_000 },
    ])
    const activeThinking = transcript.items.filter(
      (item): item is Extract<AgentTranscript['items'][number], { kind: 'assistant' }> =>
        item.kind === 'assistant' && Boolean(item.thinkingActive),
    )
    expect(activeThinking).toHaveLength(1)
    expect(activeThinking[0]!.thinking).toBe('step 3 thought')
    expect(transcript.items[1]).toMatchObject({
      kind: 'assistant',
      thinking: 'step 1 thought',
      streaming: false,
      thinkingDurationMs: 1_500,
    })
    expect((transcript.items[1] as Extract<AgentTranscript['items'][number], { kind: 'assistant' }>).thinkingActive).toBeUndefined()
    expect(transcript.items[3]).toMatchObject({
      kind: 'assistant',
      thinking: 'step 2 thought',
      streaming: false,
      thinkingDurationMs: 1_500,
    })
    expect((transcript.items[3] as Extract<AgentTranscript['items'][number], { kind: 'assistant' }>).thinkingActive).toBeUndefined()

    // Appending a notice while thinking is active also closes the preceding thinking block.
    transcript = fold([{ type: 'notice', tone: 'info', text: 'Retrying...', at: 6_800 }], transcript)
    expect(transcript.items.filter((i) => i.kind === 'assistant' && i.thinkingActive)).toHaveLength(0)
    expect(transcript.items[5]).toMatchObject({
      kind: 'assistant',
      thinking: 'step 3 thought',
      streaming: false,
      thinkingDurationMs: 1_800,
    })
  })

  it('formats elapsed durations cleanly across seconds, minutes and hours', () => {
    expect(formatElapsed(-50)).toBe('0.0s')
    expect(formatElapsed(0)).toBe('0.0s')
    expect(formatElapsed(99)).toBe('0.0s')
    expect(formatElapsed(150)).toBe('0.1s')
    expect(formatElapsed(4_280)).toBe('4.2s')
    expect(formatElapsed(59_999)).toBe('59.9s')
    expect(formatElapsed(60_000)).toBe('1m 00s')
    expect(formatElapsed(65_400)).toBe('1m 05s')
    expect(formatElapsed(3_661_000)).toBe('1h 01m 01s')
  })

  it('filters completed thinking and tool items in minimal view while keeping active work', () => {
    const transcript: AgentTranscript = {
      busy: true,
      items: [
        { kind: 'user', text: 'check repo' },
        { kind: 'assistant', text: '', thinking: 'first thought', streaming: false, thinkingDurationMs: 500 },
        { kind: 'tool', id: 't1', name: 'bash', summary: 'git status', status: 'done', output: 'clean', durationMs: 100 },
        { kind: 'tool', id: 't2', name: 'bash', summary: 'rm -rf bad', status: 'error', output: 'The user did not allow this.', approval: { requestId: 'r1', answer: 'denied' } },
        { kind: 'approval', requestId: 'r2', tool: 'write', summary: 'old.txt', answer: 'allowed' },
        { kind: 'assistant', text: 'Working on it.', thinking: 'second thought', streaming: false, thinkingDurationMs: 300 },
        { kind: 'assistant', text: '', thinking: '', error: 'rate limit', streaming: false },
        { kind: 'notice', text: 'Stopped.', tone: 'info' },
        { kind: 'approval', requestId: 'r3', tool: 'write', summary: 'new.txt', answer: 'pending' },
        { kind: 'tool', id: 't3', name: 'bash', summary: 'pnpm test', status: 'running', output: '', startedAt: 1_000 },
        { kind: 'assistant', text: '', thinking: 'still reasoning', streaming: true, thinkingActive: true, thinkingStartedAt: 2_000 },
      ],
    }

    const full = visibleTranscriptItems(transcript.items, false)
    expect(full).toHaveLength(transcript.items.length)
    expect(full.map((entry) => entry.index)).toEqual(transcript.items.map((_, index) => index))
    expect(full[1].showThinking).toBe(true)
    expect(full[5].showThinking).toBe(true)
    expect(full[6].showThinking).toBe(false)
    expect(full[10].showThinking).toBe(true)

    const minimal = visibleTranscriptItems(transcript.items, true)
    expect(minimal.map((entry) => [entry.index, entry.item.kind, entry.showThinking])).toEqual([
      [0, 'user', false],
      [5, 'assistant', false],
      [6, 'assistant', false],
      [7, 'notice', false],
      [8, 'approval', false],
      [9, 'tool', false],
      [10, 'assistant', true],
    ])
  })

  it('hides thinking traces and non-interactive tools in bot chat while keeping approvals and denied/failed results', () => {
    const items: AgentTranscript['items'] = [
      { kind: 'user', text: 'do work' },
      { kind: 'assistant', text: '', thinking: 'hidden thought only', streaming: false, thinkingDurationMs: 400 },
      { kind: 'tool', id: 't1', name: 'ls', summary: '.', status: 'done', output: 'README.md', durationMs: 25 },
      { kind: 'tool', id: 't2', name: 'bash', summary: 'running cmd', status: 'running', output: '', startedAt: 100 },
      { kind: 'tool', id: 't3', name: 'bash', summary: 'non-approval error', status: 'error', output: 'exit 1', durationMs: 50 },
      { kind: 'tool', id: 't4', name: 'write', summary: 'denied.txt', status: 'error', output: 'The user did not allow this.', approval: { requestId: 'r1', answer: 'denied' } },
      { kind: 'tool', id: 't5', name: 'write', summary: 'failed-after-allow.txt', status: 'error', output: 'EACCES', approval: { requestId: 'r2', answer: 'allowed' } },
      { kind: 'tool', id: 't6', name: 'write', summary: 'succeeded-after-allow.txt', status: 'done', output: 'ok', approval: { requestId: 'r3', answer: 'allowed' } },
      { kind: 'tool', id: 't7', name: 'write', summary: 'pending.txt', status: 'running', output: '', approval: { requestId: 'r4', answer: 'pending' } },
      { kind: 'approval', requestId: 'r5', tool: 'write', summary: 'allowed-standalone.txt', answer: 'allowed' },
      { kind: 'approval', requestId: 'r6', tool: 'write', summary: 'denied-standalone.txt', answer: 'denied' },
      { kind: 'approval', requestId: 'r7', tool: 'write', summary: 'pending-standalone.txt', answer: 'pending' },
      { kind: 'assistant', text: 'All done.', thinking: 'reasoning', streaming: false, thinkingDurationMs: 300 },
      { kind: 'assistant', text: '', thinking: '', error: 'rate limit', streaming: false },
      { kind: 'assistant', text: '   ', thinking: 'active thought', streaming: true, thinkingActive: true },
      { kind: 'notice', text: 'Compacted conversation.', tone: 'info' },
    ]

    const hidden = visibleBotTranscriptItems(items, false)
    // Hidden count: 3 thinking traces (idx 1, 12, 14) + 4 tools (idx 2, 3, 4, 7) + 1 allowed approval (idx 9) = 8.
    expect(hidden.hiddenCount).toBe(8)
    expect(hidden.entries.map((entry) => [entry.index, entry.item.kind, entry.showThinking])).toEqual([
      [0, 'user', false],
      [5, 'tool', false],
      [6, 'tool', false],
      [8, 'tool', false],
      [10, 'approval', false],
      [11, 'approval', false],
      [12, 'assistant', false],
      [13, 'assistant', false],
      [15, 'notice', false],
    ])

    const revealed = visibleBotTranscriptItems(items, true)
    expect(revealed.hiddenCount).toBe(0)
    expect(revealed.entries).toHaveLength(items.length)
    expect(revealed.entries.map((entry) => entry.index)).toEqual(items.map((_, index) => index))
    expect(revealed.entries[1].showThinking).toBe(true)
    expect(revealed.entries[12].showThinking).toBe(true)
    expect(revealed.entries[13].showThinking).toBe(false)
    expect(revealed.entries[14].showThinking).toBe(true)
  })

  it('tracks queued messages, steering promotion, removal, and preserves remaining queue when a user turn starts', () => {
    let transcript = fold([
      { type: 'user', text: 'first', at: 1_000 },
      { type: 'text', delta: 'working', at: 1_100 },
      { type: 'queued', id: 'q1', text: 'follow up 1', at: 1_200 },
      { type: 'queued', id: 'q2', text: 'follow up 2', attachments: [{ name: 'a.txt', path: '/a.txt' }], at: 1_300 },
    ])
    expect(transcript.queued).toEqual([
      { id: 'q1', text: 'follow up 1' },
      { id: 'q2', text: 'follow up 2', attachments: [{ name: 'a.txt', path: '/a.txt' }] },
    ])

    transcript = applyAgentChatEvent(transcript, { type: 'queued_steering', id: 'q2', at: 1_400 })
    expect(transcript.queued).toEqual([
      { id: 'q1', text: 'follow up 1' },
      { id: 'q2', text: 'follow up 2', attachments: [{ name: 'a.txt', path: '/a.txt' }], steering: true },
    ])

    // Delivering steered q2 removes q2 and starts its user item while keeping q1 queued.
    transcript = fold(
      [
        { type: 'queued_removed', id: 'q2', at: 1_500 },
        { type: 'user', text: 'follow up 2', attachments: [{ name: 'a.txt', path: '/a.txt' }], at: 1_500 },
      ],
      transcript,
    )
    expect(transcript.queued).toEqual([{ id: 'q1', text: 'follow up 1' }])
    expect(transcript.busy).toBe(true)
    expect(transcript.activityStartedAt).toBe(1_500)
    expect(transcript.items.at(-2)).toMatchObject({ kind: 'assistant', text: 'working', streaming: false })
    expect(transcript.items.at(-1)).toEqual({ kind: 'user', text: 'follow up 2', attachments: [{ name: 'a.txt', path: '/a.txt' }] })

    // Removing the last queued message omits `queued` from transcript.
    transcript = applyAgentChatEvent(transcript, { type: 'queued_removed', id: 'q1', at: 1_600 })
    expect(transcript.queued).toBeUndefined()
    expect('queued' in transcript).toBe(false)

    // Settling clears queued messages as well.
    const withQueued = fold([
      { type: 'user', text: 'hi', at: 1_000 },
      { type: 'queued', id: 'q3', text: 'later', at: 1_100 },
    ])
    const settled = applyAgentChatEvent(withQueued, { type: 'settled', aborted: false, at: 1_200 })
    expect(settled.queued).toBeUndefined()
    expect(settled.busy).toBe(false)

    const sanitized = sanitizePersistedTranscript(withQueued)
    expect(sanitized.queued).toBeUndefined()
    expect(sanitized.busy).toBe(false)
  })
})

describe('tool calls of agent chat', () => {
  it('runs the tools that only look without asking', () => {
    expect([...READ_ONLY_TOOLS]).toEqual(['read', 'grep', 'find', 'ls', 'git'])
    expect(['read', 'grep', 'find', 'ls', 'git'].map(needsApproval)).toEqual([false, false, false, false, false])
    expect(['read', 'grep', 'find', 'ls', 'git'].map(isReadOnlyTool)).toEqual([true, true, true, true, true])
    expect(['bash', 'edit', 'write', 'powershell', 'mcp__github__merge'].map(needsApproval)).toEqual([true, true, true, true, true])
    expect(['bash', 'edit', 'write', 'powershell', 'mcp__github__merge'].map(isReadOnlyTool)).toEqual([false, false, false, false, false])
  })

  it('enforces read-only, ask, and full access rules per tool', () => {
    for (const tool of ['read', 'grep', 'find', 'ls', 'git', 'bash', 'edit', 'write', 'mcp__github__merge']) {
      expect(requiresApproval(tool, 'full')).toBe(false)
      expect(requiresApproval(tool, 'readonly')).toBe(false)
      expect(isToolBlocked(tool, 'full')).toBe(false)
      expect(isToolBlocked(tool, 'ask')).toBe(false)
    }
    for (const tool of ['read', 'grep', 'find', 'ls', 'git']) {
      expect(requiresApproval(tool, 'ask')).toBe(false)
      expect(isToolBlocked(tool, 'readonly')).toBe(false)
    }
    for (const tool of ['bash', 'edit', 'write', 'powershell', 'mcp__github__merge']) {
      expect(requiresApproval(tool, 'ask')).toBe(true)
      expect(isToolBlocked(tool, 'readonly')).toBe(true)
    }
    expect(validAgentAccess('readonly')).toBe('readonly')
    expect(validAgentAccess('full')).toBe('full')
    expect(validAgentAccess('ask')).toBe('ask')
    expect(validAgentAccess(undefined)).toBe('ask')
    expect(validAgentAccess('other')).toBe('ask')
  })

  it('says in a line what a call does', () => {
    expect(toolSummary('bash', { command: 'git log -1' })).toBe('git log -1')
    expect(toolSummary('edit', { path: 'src/a.ts', oldText: 'x', newText: 'y' })).toBe('src/a.ts')
    expect(toolSummary('grep', { pattern: 'TODO', path: 'src' })).toBe('TODO in src')
    expect(toolSummary('ls', {})).toBe('.')
    expect(toolSummary('git', { args: ['log', '-n', '5', '--oneline'] })).toBe('log -n 5 --oneline')
    expect(toolSummary('custom', { a: 1 })).toBe('{"a":1}')
  })

  it('reads the text of a result and cuts a long one short', () => {
    expect(toolOutput({ content: [{ type: 'text', text: 'one' }, { type: 'image' }, { type: 'text', text: 'two' }] })).toBe('one\ntwo')
    const long = toolOutput({ content: [{ type: 'text', text: 'x'.repeat(5000) }] })
    expect(long).toMatch(/^x{4000}\n… \(1000 more characters\)$/)
    expect(toolOutput(undefined)).toBe('')
  })

  it('preserves full formatted tool input only when summary truncates or omits arguments', () => {
    // Tools whose summary already carries the full command/path/args omit redundant input.
    expect(toolInput('bash', { command: 'echo ' + 'a'.repeat(500) }, 'echo ' + 'a'.repeat(500))).toBeUndefined()
    expect(toolInput('powershell', { command: 'Write-Output hi' }, 'Write-Output hi')).toBeUndefined()
    expect(toolInput('git', { args: ['log', '-n', '5'] }, 'log -n 5')).toBeUndefined()
    expect(toolInput('edit', { path: 'src/a.ts', oldText: 'old', newText: 'new' }, 'src/a.ts')).toBeUndefined()
    expect(toolInput('read', { path: 'src/a.ts' }, 'src/a.ts')).toBeUndefined()

    // Tools whose concise summary truncates or omits arguments preserve full text.
    const longRule = 'Always '.repeat(30).trim()
    expect(toolInput('add_rule', { content: longRule }, toolSummary('add_rule', { content: longRule }))).toBe(longRule)
    expect(toolInput('add_rule', { content: 'Short rule' }, 'Short rule')).toBeUndefined()
    expect(toolSummary('list_rules', { query: 'pnpm' })).toBe('pnpm')
    expect(toolSummary('list_rules', {})).toBe('recent')
    expect(toolSummary('update_rule', { id: 7, content: 'Short rule' })).toBe('#7: Short rule')
    expect(toolSummary('update_rule', { id: 7, content: 'Line 1\n  Line 2' })).toBe('#7: Line 1 Line 2')
    expect(toolSummary('update_rule', { id: 7 })).toBe('#7')
    const longUpdateSummary = toolSummary('update_rule', { id: 7, content: longRule })
    expect(longUpdateSummary.startsWith('#7: Always')).toBe(true)
    expect(longUpdateSummary.endsWith('…')).toBe(true)
    expect(longUpdateSummary.length).toBeLessThanOrEqual(120)
    expect(toolInput('update_rule', { id: 7, content: 'Short rule' }, '#7: Short rule')).toBeUndefined()
    expect(toolInput('update_rule', { id: 7, content: longRule }, longUpdateSummary)).toBe(`#7: ${longRule}`)
    expect(toolInput('update_rule', { id: 7, content: 'Line 1\nLine 2' }, '#7: Line 1 Line 2')).toBe(
      '#7:\nLine 1\nLine 2',
    )
    const hugeRule = 'y'.repeat(5000)
    const hugeUpdateInput = toolInput(
      'update_rule',
      { id: 7, content: hugeRule },
      toolSummary('update_rule', { id: 7, content: hugeRule }),
    )
    expect(hugeUpdateInput).toMatch(/^#7: y{3996}\n… \(1004 more characters\)$/)
    expect(toolSummary('remove_rule', { id: 3 })).toBe('#3')
    expect(toolInput('list_rules', { query: 'pnpm' }, 'pnpm')).toBeUndefined()
    expect(toolInput('remove_rule', { id: 3 }, '#3')).toBeUndefined()
    expect(toolSummary('list_skills', { query: 'release' })).toBe('release')
    expect(toolSummary('list_skills', {})).toBe('recent')
    expect(toolSummary('get_skill', { name: 'release-checklist' })).toBe('release-checklist')
    expect(toolSummary('get_skill', { id: 4 })).toBe('#4')
    expect(toolSummary('remove_skill', { name: 'release-checklist' })).toBe('release-checklist')
    expect(toolSummary('add_skill', { name: 'release-checklist', description: 'Cut a release' })).toBe(
      'release-checklist: Cut a release',
    )
    expect(
      toolSummary('add_skill', {
        name: 'release-checklist',
        description: 'Cut a release',
        attachmentIds: ['att-1', 'att-2'],
        removeAttachmentIds: ['att-3'],
      }),
    ).toBe('release-checklist: Cut a release (+2 attachments, -1 attachment)')
    expect(toolSummary('run_skill_script', { skill: 'release-checklist', script: 'deploy.sh', args: ['secret'] })).toBe(
      'release-checklist · deploy.sh',
    )
    expect(toolSummary('run_skill_script', { skill: 9, script: 'att-1' })).toBe('#9 · att-1')
    expect(toolInput('run_skill_script', { skill: 'release-checklist', script: 'deploy.sh', args: ['secret'] }, 'release-checklist · deploy.sh')).toBeUndefined()
    expect(
      toolInput(
        'add_skill',
        { name: 'release-checklist', description: 'Cut a release', content: '1. Bump version' },
        'release-checklist: Cut a release',
      ),
    ).toBe('name: release-checklist\n\ndescription: Cut a release\n\n1. Bump version')

    const longBotMsg = 'Line one\n' + 'detail '.repeat(30).trim()
    expect(toolInput('message_bot', { botId: 'helper-1', text: longBotMsg }, toolSummary('message_bot', { botId: 'helper-1', text: longBotMsg }))).toBe(
      `to helper-1:\n${longBotMsg}`,
    )

    const longComment = 'First line\n' + 'comment '.repeat(25).trim()
    expect(toolInput('comment_on_issue', { issue: '#42', body: longComment }, '#42: First line…')).toBe(`#42:\n${longComment}`)

    expect(toolInput('create_issue', { title: 'Bug title', body: 'Full issue description.' }, 'Bug title')).toBe(
      'Bug title\n\nFull issue description.',
    )
    expect(toolInput('create_issue', { title: 'Bug title', body: '' }, 'Bug title')).toBeUndefined()
    expect(toolSummary('delete_issue', { issue: 7 })).toBe('#7')
    expect(toolSummary('delete_issue', { issue: '#7', provider: 'github' })).toBe('#7 (github)')
    expect(toolSummary('delete_issue', { issue: 'TEAM-7' })).toBe('TEAM-7')
    expect(toolSummary('delete_issue', { issue: 'TEAM-7', provider: 'jira', deleteSubtasks: true })).toBe(
      'TEAM-7 (jira, deleteSubtasks)',
    )
    expect(toolSummary('delete_issue', { issue: 10042, provider: 'jira' })).toBe('10042 (jira)')

    expect(toolInput('git_commit', { message: 'Subject\n\nDetailed body.' }, 'Subject')).toBe('Subject\n\nDetailed body.')
    expect(toolInput('git_commit', { message: 'Short subject' }, 'Short subject')).toBeUndefined()

    expect(toolInput('create_bot', { name: 'Reviewer', about: 'Review diffs carefully.' }, 'Reviewer')).toBe(
      'Reviewer\n\nReview diffs carefully.',
    )
    expect(toolInput('create_bot', { name: 'Reviewer', profile: 'Legacy profile text.' }, 'Reviewer')).toBe(
      'Reviewer\n\nLegacy profile text.',
    )
    expect(toolInput('create_bot', { name: 'Reviewer', instructions: 'Legacy instructions.' }, 'Reviewer')).toBe(
      'Reviewer\n\nLegacy instructions.',
    )

    // Unknown/custom JSON tools over 200 chars preserve pretty-printed JSON up to MAX_TOOL_INPUT_CHARS.
    const longArgs = { alpha: 'x'.repeat(250), beta: 42 }
    const longSummary = toolSummary('mcp_custom', longArgs)
    expect(toolInput('mcp_custom', longArgs, longSummary)).toBe(JSON.stringify(longArgs, null, 2))
    // Custom-summarized tools (summary !== compact.slice(0, 200)) do not fall back to raw JSON.
    expect(toolInput('list_repositories', longArgs, 'open favorite')).toBeUndefined()

    // Capped at MAX_TOOL_INPUT_CHARS with truncation marker.
    const hugeArgs = { payload: 'z'.repeat(MAX_TOOL_INPUT_CHARS + 500) }
    const hugeInput = toolInput('mcp_huge', hugeArgs, toolSummary('mcp_huge', hugeArgs))
    expect(hugeInput).toBeDefined()
    expect(hugeInput!).toContain(`\n… (${JSON.stringify(hugeArgs, null, 2).length - MAX_TOOL_INPUT_CHARS} more characters)`)

    // Display helpers.
    expect(toolCallDisplayText({ summary: 'short', input: 'full' })).toBe('full')
    expect(toolCallDisplayText({ summary: 'short' })).toBe('short')
    expect(toolSummaryPreview('line 1\n  line 2\r\nline 3')).toBe('line 1 line 2 line 3')
    expect(toolCallSectionLabel('bash')).toBe('Command')
    expect(toolCallSectionLabel('powershell')).toBe('Command')
    expect(toolCallSectionLabel('git')).toBe('Command')
    expect(toolCallSectionLabel('edit')).toBe('Input')
    expect(toolTooltipPreview('a'.repeat(700))).toMatch(/^a{599}…$/)
    expect(toolTooltipPreview('short')).toBe('short')
  })

  it('preserves optional tool input across transcript events and forwardAgentSessionEvent', () => {
    const transcript = fold([
      { type: 'tool_start', id: 't1', name: 'mcp_custom', summary: 'truncated', input: '{\n  "full": true\n}' },
      { type: 'approval', requestId: 'r1', toolCallId: 't1', tool: 'mcp_custom', summary: 'truncated' },
      { type: 'approval', requestId: 'r2', toolCallId: 't2', tool: 'create_bot', summary: 'Reviewer', input: 'Reviewer\n\nInstructions' },
      { type: 'tool_start', id: 't3', name: 'bash', summary: 'echo hi' },
      { type: 'approval', requestId: 'r3', toolCallId: 't3', tool: 'bash', summary: 'echo hi', input: 'echo hi full' },
    ])
    expect(transcript.items[0]).toMatchObject({ kind: 'tool', id: 't1', input: '{\n  "full": true\n}', approval: { requestId: 'r1' } })
    expect(transcript.items[1]).toMatchObject({ kind: 'approval', requestId: 'r2', input: 'Reviewer\n\nInstructions' })
    expect(transcript.items[2]).toMatchObject({ kind: 'tool', id: 't3', input: 'echo hi full', approval: { requestId: 'r3' } })

    const emitted: AgentChatEvent[] = []
    const longArgs = { payload: 'a'.repeat(260) }
    forwardAgentSessionEvent(
      { type: 'tool_execution_start', toolCallId: 'c1', toolName: 'mcp_tool', args: longArgs } as Parameters<typeof forwardAgentSessionEvent>[0],
      (ev) => emitted.push(ev),
    )
    expect(emitted[0]).toMatchObject({
      type: 'tool_start',
      id: 'c1',
      name: 'mcp_tool',
      input: JSON.stringify(longArgs, null, 2),
    })

    const emittedShort: AgentChatEvent[] = []
    forwardAgentSessionEvent(
      { type: 'tool_execution_start', toolCallId: 'c2', toolName: 'bash', args: { command: 'echo ok' } } as Parameters<typeof forwardAgentSessionEvent>[0],
      (ev) => emittedShort.push(ev),
    )
    expect(emittedShort[0]).toEqual({ type: 'tool_start', id: 'c2', name: 'bash', summary: 'echo ok' })
    expect('input' in emittedShort[0]).toBe(false)
  })

  it('keeps the files and images a message went with', () => {
    const attachments = [{ name: 'notes.md', path: '/tmp/notes.md' }, { name: 'shot.png', image: 'data:image/png;base64,AA==' }]
    const transcript = fold([{ type: 'user', text: 'look', attachments }])
    expect(transcript.items).toEqual([{ kind: 'user', text: 'look', attachments }])
    // A message with none has none.
    expect(fold([{ type: 'user', text: 'x', attachments: [] }]).items).toEqual([{ kind: 'user', text: 'x' }])
  })

  it('wraps attached files in <file> blocks', () => {
    expect(fileBlock('/a/b.txt', 'hello')).toBe('<file name="/a/b.txt">\nhello\n</file>\n')
    expect(fileBlock('shot.png', '')).toBe('<file name="shot.png"></file>\n')
    expect(fileBlock('a"b', 'x')).toContain('name="a&quot;b"')
  })

  it('tells text from what is not', () => {
    expect(looksBinary(new TextEncoder().encode('plain text\n'))).toBe(false)
    expect(looksBinary(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1]))).toBe(true)
  })

  it('formats, keys, and preserves git context attachments (commit, branch, tag, worktree, file, and folder)', () => {
    const commit: AgentGitContext = { kind: 'commit', sha: '1234567890abcdef', summary: 'Fix login' }
    const branch: AgentGitContext = { kind: 'branch', name: 'feature/auth', sha: 'abcdef1234567890' }
    const tag: AgentGitContext = { kind: 'tag', name: 'v1.2.0', sha: 'fedcba0987654321', annotated: true, message: 'Release 1.2.0' }
    const lightweightTag: AgentGitContext = { kind: 'tag', name: 'v1.0.0' }
    const worktree: AgentGitContext = { kind: 'worktree', path: '/repo-wt', name: 'repo-wt', branch: 'feature/auth', isMain: false }
    const file: AgentGitContext = { kind: 'file', path: 'apps/web/src/pages/[[...slug]].ts' }
    const renamedFile: AgentGitContext = { kind: 'file', path: 'src/new.ts', originalPath: 'src/old.ts' }
    const folder: AgentGitContext = { kind: 'folder', path: 'src/components' }
    const trailingSlashFolder: AgentGitContext = { kind: 'folder', path: '/src/components/' }

    expect(isGitContextAttachment(commit)).toBe(true)
    expect(isGitContextAttachment(tag)).toBe(true)
    expect(isGitContextAttachment(file)).toBe(true)
    expect(isGitContextAttachment(folder)).toBe(true)
    expect(isGitContextAttachment({ path: '/tmp/a.txt' })).toBe(false)
    expect(gitContextKey(commit)).toBe('commit:1234567890abcdef')
    expect(gitContextKey(branch)).toBe('branch:feature/auth')
    expect(gitContextKey(tag)).toBe('tag:v1.2.0')
    expect(gitContextKey(worktree)).toBe('worktree:/repo-wt')
    expect(gitContextKey(file)).toBe('file:apps/web/src/pages/[[...slug]].ts')
    expect(gitContextKey(folder)).toBe('folder:src/components')
    expect(gitContextKey(trailingSlashFolder)).toBe('folder:src/components')

    expect(gitContextLabel(commit)).toBe('1234567 Fix login')
    expect(gitContextLabel(branch)).toBe('feature/auth')
    expect(gitContextLabel(tag)).toBe('v1.2.0')
    expect(gitContextLabel(worktree)).toBe('repo-wt (feature/auth)')
    expect(gitContextLabel(file)).toBe('[[...slug]].ts')
    expect(gitContextLabel(folder)).toBe('components/')
    expect(gitContextLabel(trailingSlashFolder)).toBe('components/')
    expect(gitContextDetail(commit)).toContain('1234567890abcdef')
    expect(gitContextDetail(branch)).toContain('Branch feature/auth (abcdef1)')
    expect(gitContextDetail(tag)).toBe('Annotated tag v1.2.0 (fedcba0)\nRelease 1.2.0')
    expect(gitContextDetail(lightweightTag)).toBe('Tag v1.0.0')
    expect(gitContextDetail(worktree)).toContain('/repo-wt')
    expect(gitContextDetail(file)).toBe('Changed file apps/web/src/pages/[[...slug]].ts')
    expect(gitContextDetail(renamedFile)).toBe('Changed file src/new.ts\nRenamed from: src/old.ts')
    expect(gitContextDetail(folder)).toBe('Folder src/components/')
    expect(gitContextDetail(trailingSlashFolder)).toBe('Folder src/components/')

    expect(gitContextBlock('commit', { sha: 'abc123', empty: undefined }, 'body')).toBe('<git-context kind="commit" sha="abc123">\nbody\n</git-context>\n')
    expect(gitContextBlock('branch', { name: 'a"b' }, '')).toBe('<git-context kind="branch" name="a&quot;b"></git-context>\n')
    expect(gitContextBlock('tag', { name: 'v1.2.0', annotated: 'true' }, 'notes')).toBe('<git-context kind="tag" name="v1.2.0" annotated="true">\nnotes\n</git-context>\n')
    expect(gitContextBlock('file', { path: 'src/app.ts' }, 'diff')).toBe('<git-context kind="file" path="src/app.ts">\ndiff\n</git-context>\n')
    expect(gitContextBlock('folder', { path: 'src/components' }, 'contents')).toBe('<git-context kind="folder" path="src/components">\ncontents\n</git-context>\n')

    const attachments = [
      { name: '1234567 Fix login', kind: 'commit' as const, detail: 'Commit 1234567890abcdef' },
      { name: 'feature/auth', kind: 'branch' as const, detail: 'Branch feature/auth' },
      { name: 'v1.2.0', kind: 'tag' as const, detail: 'Annotated tag v1.2.0 (fedcba0)\nRelease 1.2.0' },
      { name: 'repo-wt (feature/auth)', path: '/repo-wt', kind: 'worktree' as const, detail: 'Worktree repo-wt' },
      { name: '[[...slug]].ts', path: '/repo/apps/web/src/pages/[[...slug]].ts', kind: 'file' as const, detail: 'Changed file apps/web/src/pages/[[...slug]].ts' },
      { name: 'components/', path: '/repo/src/components', kind: 'folder' as const, detail: 'Folder src/components/' },
      { name: '#44 Commit and Merge is unusable', kind: 'issue' as const, detail: 'GitHub Issue octocat/demo#44: Commit and Merge is unusable' },
    ]
    const transcript = fold([{ type: 'user', text: 'review these', attachments }])
    expect(transcript.items).toEqual([{ kind: 'user', text: 'review these', attachments }])
  })

  it('keys, labels, and details GitHub issue context items', () => {
    const openIssue: AgentGitContext = {
      kind: 'issue',
      number: 44,
      title: 'Commit and Merge is unusable after conflict resolution',
      repoSlug: 'Octocat/Demo',
      state: 'open',
      author: 'linus',
      labels: ['bug', 'priority'],
      assignees: ['ada'],
      url: 'https://github.com/Octocat/Demo/issues/44',
    }
    const sameIssueLower: AgentGitContext = {
      kind: 'issue',
      number: 44,
      title: 'Commit and Merge is unusable after conflict resolution',
      repoSlug: 'octocat/demo',
    }
    const closedIssueNoSlug: AgentGitContext = {
      kind: 'issue',
      number: 12,
      title: '   ',
      state: 'closed',
      stateReason: 'not planned',
    }

    expect(isGitContextAttachment(openIssue)).toBe(true)
    expect(gitContextKey(openIssue)).toBe('issue:octocat/demo#44')
    expect(gitContextKey(sameIssueLower)).toBe('issue:octocat/demo#44')
    expect(gitContextKey(closedIssueNoSlug)).toBe('issue:#12')

    expect(gitContextLabel(openIssue)).toBe('#44 Commit and Merge is unusable after conflict resolution')
    expect(gitContextLabel(closedIssueNoSlug)).toBe('#12')

    expect(gitContextDetail(openIssue)).toBe(
      [
        'GitHub Issue Octocat/Demo#44: Commit and Merge is unusable after conflict resolution',
        'State: open',
        'Author: linus',
        'Labels: bug, priority',
        'Assignees: ada',
        'https://github.com/Octocat/Demo/issues/44',
      ].join('\n'),
    )
    expect(gitContextDetail(closedIssueNoSlug)).toBe('GitHub Issue #12\nState: closed (not planned)')
    expect(gitContextBlock('issue', { number: '44', repo: 'octocat/demo' }, 'details')).toBe(
      '<git-context kind="issue" number="44" repo="octocat/demo">\ndetails\n</git-context>\n',
    )
  })

  it('keys, labels, and details diff context items across commit, working tree, stash, range, and conflicts', () => {
    const commitDiff: AgentGitContext = {
      kind: 'diff',
      path: 'app/csrf.py',
      source: { kind: 'commit', sha: '0812e17deadbeef', summary: 'Validate origin' },
      side: 'new',
      newStartLine: 124,
      newEndLine: 138,
      selectedText: 'def _origin_is_trusted(request: Request) -> bool:',
      branch: 'feat/csrf',
      workspace: { name: 'opengit', path: '/repo' },
    }
    const commitDiffCopy: AgentGitContext = { ...commitDiff }
    const commitDiffOtherLines: AgentGitContext = { ...commitDiff, newStartLine: 140, newEndLine: 142, selectedText: 'return True' }

    expect(isGitContextAttachment(commitDiff)).toBe(true)
    expect(gitContextKey(commitDiff)).toBe(gitContextKey(commitDiffCopy))
    expect(gitContextKey(commitDiff)).not.toBe(gitContextKey(commitDiffOtherLines))
    expect(gitContextLabel(commitDiff)).toBe('csrf.py:124-138 @0812e17')
    expect(gitContextDetail(commitDiff)).toContain('Diff snippet: app/csrf.py (L124-138)')
    expect(gitContextDetail(commitDiff)).toContain('Commit 0812e17deadbeef (Validate origin)')
    expect(gitContextDetail(commitDiff)).toContain('Branch: feat/csrf')
    expect(gitContextDetail(commitDiff)).toContain('Workspace: opengit (/repo)')

    const stagedDiff: AgentGitContext = {
      kind: 'diff',
      path: 'src/index.ts',
      source: { kind: 'staged' },
      side: 'new',
      newStartLine: 10,
      newEndLine: 10,
      selectedText: 'const x = 1',
    }
    const unstagedDiff: AgentGitContext = { ...stagedDiff, source: { kind: 'unstaged' } }
    const worktreeDiff: AgentGitContext = { ...stagedDiff, source: { kind: 'worktree' } }
    const worktreeNoLines: AgentGitContext = { kind: 'diff', path: 'src/index.ts', source: { kind: 'worktree' }, selectedText: 'const x = 1' }
    const rangeDiff: AgentGitContext = {
      kind: 'diff',
      path: 'src/index.ts',
      source: { kind: 'range', from: '1111111aaaa', to: '2222222bbbb', title: 'main..feat' },
      oldStartLine: 5,
      oldEndLine: 7,
      selectedText: 'old',
    }
    const againstWtDiff: AgentGitContext = {
      kind: 'diff',
      path: 'src/index.ts',
      source: { kind: 'againstWorktree', sha: '3333333cccc' },
      newStartLine: 12,
      newEndLine: 14,
      selectedText: 'new',
    }
    const stashDiff: AgentGitContext = {
      kind: 'diff',
      path: 'src/index.ts',
      source: { kind: 'stash', index: 0, message: 'WIP' },
      newStartLine: 20,
      newEndLine: 25,
      selectedText: 'stashed',
    }
    const rebaseConflict: AgentGitContext = {
      kind: 'diff',
      path: 'src/conflict.ts',
      originalPath: 'src/old-conflict.ts',
      source: { kind: 'conflict', operation: 'rebase', pane: 'theirs', oursLabel: 'main', theirsLabel: 'feat' },
      side: 'theirs',
      newStartLine: 40,
      newEndLine: 45,
      selectedText: 'theirs code',
    }

    expect(gitContextLabel(stagedDiff)).toBe('index.ts:10 (staged)')
    expect(gitContextLabel(unstagedDiff)).toBe('index.ts:10 (unstaged)')
    expect(gitContextLabel(worktreeDiff)).toBe('index.ts:10')
    expect(gitContextLabel(worktreeNoLines)).toBe('index.ts (working tree)')
    expect(gitContextLabel(rangeDiff)).toBe('index.ts:5-7 (main..feat)')
    expect(gitContextLabel(againstWtDiff)).toBe('index.ts:12-14 (@3333333..wt)')
    expect(gitContextLabel(stashDiff)).toBe('index.ts:20-25 (stash@{0})')
    expect(gitContextLabel(rebaseConflict)).toBe('conflict.ts:40-45 (rebase theirs)')
    expect(gitContextDetail(rangeDiff)).toContain('(L5-7 (old))')
    expect(gitContextDetail(rebaseConflict)).toContain('Renamed from: src/old-conflict.ts')
    expect(gitContextDetail(rebaseConflict)).toContain('rebase conflict (theirs pane; ours: main, theirs: feat)')
    expect(gitContextDetail(commitDiff)).toContain('Selected: def _origin_is_trusted(request: Request) -> bool:')
  })

  it('formats line/column ranges and distinguishes partial-line diff selections in keys, labels, and tooltips', () => {
    expect(formatLineColumnRange(undefined, undefined, 1, 5)).toBeUndefined()
    expect(formatLineColumnRange(11, 11)).toBe('11')
    expect(formatLineColumnRange(11, 14)).toBe('11-14')
    expect(formatLineColumnRange(11, 11, 51, 61)).toBe('11:51-61')
    expect(formatLineColumnRange(11, 11, 51, 51)).toBe('11:51')
    expect(formatLineColumnRange(11, 11, 10, 5)).toBe('11')
    expect(formatLineColumnRange(11, 14, 5, 20)).toBe('11:5-14:20')

    const wordA: AgentGitContext = {
      kind: 'diff',
      path: '.agents/skills/spec-driven-development/SKILL.md',
      source: { kind: 'unstaged' },
      side: 'new',
      newStartLine: 11,
      newEndLine: 11,
      startColumn: 15,
      endColumn: 21,
      selectedText: 'require',
    }
    const wordB: AgentGitContext = {
      ...wordA,
      startColumn: 40,
      endColumn: 46,
    }
    const multiLinePartial: AgentGitContext = {
      kind: 'diff',
      path: 'src/app.ts',
      source: { kind: 'staged' },
      side: 'new',
      newStartLine: 3,
      newEndLine: 5,
      startColumn: 10,
      endColumn: 22,
      selectedText: 'foo()\nbar()\nbaz()',
    }
    const dualContextPartial: AgentGitContext = {
      kind: 'diff',
      path: 'src/app.ts',
      source: { kind: 'unstaged' },
      side: 'both',
      oldStartLine: 8,
      oldEndLine: 8,
      newStartLine: 10,
      newEndLine: 10,
      startColumn: 7,
      endColumn: 12,
      selectedText: 'target',
    }

    expect(gitContextKey(wordA)).not.toBe(gitContextKey(wordB))
    expect(gitContextLabel(wordA)).toBe('SKILL.md:11:15-21 (unstaged)')
    expect(gitContextDetail(wordA)).toContain('Diff snippet: .agents/skills/spec-driven-development/SKILL.md (L11:15-21)')
    expect(gitContextDetail(wordA)).toContain('\n\nSelected: require')

    expect(gitContextLabel(multiLinePartial)).toBe('app.ts:3:10-5:22 (staged)')
    expect(gitContextDetail(multiLinePartial)).toContain('(L3:10-5:22)')
    expect(gitContextDetail(multiLinePartial)).toContain('\n\nSelected:\nfoo()\nbar()\nbaz()')

    expect(gitContextLabel(dualContextPartial)).toBe('app.ts:10:7-12 (unstaged)')
    expect(gitContextDetail(dualContextPartial)).toContain('(new 10:7-12, old 8:7-12)')
  })
})

describe('AI settings normalization and migration', () => {
  it('migrates legacy single-provider settings to the providers list', () => {
    const migrated = normalizeAiSettings(
      { provider: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-4-5', apiKey: '' },
      { legacyApiKey: 'sk-ant-secret' },
    )
    expect(migrated.defaultModel).toEqual({ provider: 'custom', id: 'claude-sonnet-4-5' })
    expect(migrated.providers).toHaveLength(1)
    expect(migrated.providers[0]).toMatchObject({
      id: 'custom',
      kind: 'custom',
      api: 'anthropic-messages',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant-secret',
      models: [{ id: 'claude-sonnet-4-5', name: 'claude-sonnet-4-5', images: true }],
    })
    expect(isAiConfigured(migrated)).toBe(true)
  })

  it('migrates legacy disabled provider to an empty list', () => {
    const migrated = normalizeAiSettings({ provider: 'none', baseUrl: 'https://api.openai.com/v1', model: '', apiKey: '' })
    expect(migrated).toEqual({ providers: [], defaultModel: null, chatModel: null })
    expect(isAiConfigured(migrated)).toBe(false)
  })

  it('overlays decrypted provider keys onto stored providers', () => {
    const normalized = normalizeAiSettings(
      {
        providers: [{ id: 'anthropic', name: 'Anthropic', kind: 'builtin', enabled: true, apiKey: '', models: [] }],
        defaultModel: { provider: 'anthropic', id: 'claude-sonnet-4-5' },
        chatModel: null,
      },
      { decryptedKeys: { anthropic: 'sk-live' } },
    )
    expect(normalized.providers[0].apiKey).toBe('sk-live')
    expect(isProviderUsable(normalized.providers[0])).toBe(true)
  })

  it('generates unique slugs for custom provider names', () => {
    const existing = new Set(['ollama', 'ollama-2'])
    expect(slugifyProviderId('Ollama', existing)).toBe('ollama-3')
    expect(slugifyProviderId('LM Studio (Local)', existing)).toBe('lm-studio-local')
  })

  it('keeps only valid model keys among the chat-disabled models', () => {
    const normalized = normalizeAiSettings({
      providers: [{ id: 'local', name: 'Local', kind: 'custom', enabled: true, api: 'openai-completions', baseUrl: 'http://localhost:1/v1', apiKey: '', models: [{ id: 'alpha' }] }],
      defaultModel: null,
      chatModel: null,
      chatDisabledModels: [' local/alpha ', 'no-slash', '/', 'local/', '/alpha', 'local/ ', ' local / alpha ', 'local/alpha', '', 42],
    })
    expect(normalized.chatDisabledModels).toEqual(['local/alpha'])
    expect(isChatModelDisabled(normalized, { provider: 'local', id: 'alpha' })).toBe(true)
    expect(isChatModelDisabled(normalized, { provider: 'local', id: 'beta' })).toBe(false)

    // With none, the key is left off and nothing is disabled.
    const empty = normalizeAiSettings({ providers: [], defaultModel: null, chatModel: null, chatDisabledModels: [] })
    expect(empty.chatDisabledModels).toBeUndefined()
    expect(isChatModelDisabled(empty, { provider: 'local', id: 'alpha' })).toBe(false)
  })

  it('drops empty chatDisabledModels when merging settings and preserves existing ones on unrelated patches', () => {
    const withDisabled = mergeSettings(DEFAULT_SETTINGS, {
      ai: { chatDisabledModels: ['local/alpha'] },
    })
    expect(withDisabled.ai.chatDisabledModels).toEqual(['local/alpha'])

    const unrelatedPatch = mergeSettings(withDisabled, {
      ai: { chatModel: { provider: 'local', id: 'beta' } },
    })
    expect(unrelatedPatch.ai.chatDisabledModels).toEqual(['local/alpha'])

    const cleared = mergeSettings(unrelatedPatch, {
      ai: { chatDisabledModels: [] },
    })
    expect(cleared.ai.chatDisabledModels).toBeUndefined()
    expect('chatDisabledModels' in cleared.ai).toBe(false)

    const clearedUndefined = mergeSettings(unrelatedPatch, {
      ai: { chatDisabledModels: undefined },
    })
    expect(clearedUndefined.ai.chatDisabledModels).toBeUndefined()
    expect('chatDisabledModels' in clearedUndefined.ai).toBe(false)
  })

  it('normalizes and merges ai.promptOverrides while dropping blank or unknown entries', () => {
    const normalized = normalizeAiSettings({
      providers: [],
      defaultModel: null,
      chatModel: null,
      promptOverrides: {
        global: '  Keep responses concise  ',
        commitMessage: '   ',
        explainChanges: 'Use bullet points\n',
        agentChat: 'Prefer minimal diffs',
        unknownFeature: 'should be dropped',
        stashMessage: 42,
      },
    })
    expect(normalized.promptOverrides).toEqual({
      global: 'Keep responses concise',
      explainChanges: 'Use bullet points',
      agentChat: 'Prefer minimal diffs',
    })

    const emptyNormalized = normalizeAiSettings({
      providers: [],
      defaultModel: null,
      chatModel: null,
      promptOverrides: { global: '   ', commitMessage: '' },
    })
    expect(emptyNormalized.promptOverrides).toBeUndefined()

    const withOverrides = mergeSettings(DEFAULT_SETTINGS, {
      ai: { promptOverrides: { global: '  Technical tone  ', commitMessage: '50 character limit' } },
    })
    expect(withOverrides.ai.promptOverrides).toEqual({
      global: 'Technical tone',
      commitMessage: '50 character limit',
    })

    const unrelatedPatch = mergeSettings(withOverrides, {
      ai: { chatModel: { provider: 'local', id: 'beta' } },
    })
    expect(unrelatedPatch.ai.promptOverrides).toEqual({
      global: 'Technical tone',
      commitMessage: '50 character limit',
    })

    const cleared = mergeSettings(unrelatedPatch, { ai: { promptOverrides: {} } })
    expect(cleared.ai.promptOverrides).toBeUndefined()
    expect('promptOverrides' in cleared.ai).toBe(false)

    const clearedUndefined = mergeSettings(unrelatedPatch, { ai: { promptOverrides: undefined } })
    expect(clearedUndefined.ai.promptOverrides).toBeUndefined()
    expect('promptOverrides' in clearedUndefined.ai).toBe(false)
  })

  it('normalizes, merges, and classifies chatModel="last"', () => {
    const normalized = normalizeAiSettings({
      providers: [],
      defaultModel: { provider: 'local', id: 'alpha' },
      chatModel: CHAT_MODEL_LAST_USED,
    })
    expect(normalized.chatModel).toBe('last')
    expect(isExplicitModelRef(normalized.chatModel)).toBe(false)
    expect(isExplicitModelRef({ provider: 'local', id: 'alpha' })).toBe(true)
    expect(isExplicitModelRef(null)).toBe(false)

    const invalid = normalizeAiSettings({
      providers: [],
      defaultModel: null,
      chatModel: 'something-invalid',
    })
    expect(invalid.chatModel).toBeNull()

    const merged = mergeSettings(DEFAULT_SETTINGS, { ai: { chatModel: 'last' } })
    expect(merged.ai.chatModel).toBe('last')
  })
})

describe('multi-session helpers', () => {
  it('detects pending approvals on tool items and standalone approvals', () => {
    expect(hasPendingApproval(EMPTY_TRANSCRIPT)).toBe(false)
    expect(
      hasPendingApproval({
        busy: true,
        items: [{ kind: 'tool', id: 't1', name: 'bash', summary: 'ls', status: 'running', output: '', approval: { requestId: 'r1', answer: 'pending' } }],
      }),
    ).toBe(true)
    expect(
      hasPendingApproval({
        busy: true,
        items: [{ kind: 'approval', requestId: 'r2', tool: 'write', summary: 'a.txt', answer: 'pending' }],
      }),
    ).toBe(true)
    expect(
      hasPendingApproval({
        busy: false,
        items: [{ kind: 'approval', requestId: 'r2', tool: 'write', summary: 'a.txt', answer: 'allowed' }],
      }),
    ).toBe(false)
  })

  it('sanitizes persisted transcripts so interrupted streaming or running items recover cleanly', () => {
    const dirty: AgentTranscript = {
      busy: true,
      activityStartedAt: 1000,
      items: [
        { kind: 'user', text: 'run check' },
        {
          kind: 'assistant',
          text: 'Checking...',
          thinking: 'reasoning',
          streaming: true,
          thinkingActive: true,
          thinkingStartedAt: 1100,
          preparingTool: true,
        },
        {
          kind: 'tool',
          id: 't1',
          name: 'bash',
          summary: 'pnpm test',
          status: 'running',
          output: '',
          startedAt: 1200,
          approval: { requestId: 'r1', answer: 'pending' },
        },
        { kind: 'approval', requestId: 'r2', tool: 'write', summary: 'b.txt', answer: 'pending' },
      ],
    }
    const clean = sanitizePersistedTranscript(dirty)
    expect(clean.busy).toBe(false)
    expect(clean.activityStartedAt).toBeUndefined()
    expect(clean.items[1]).toEqual({
      kind: 'assistant',
      text: 'Checking...',
      thinking: 'reasoning',
      streaming: false,
    })
    expect(clean.items[2]).toEqual({
      kind: 'tool',
      id: 't1',
      name: 'bash',
      summary: 'pnpm test',
      status: 'error',
      output: 'Interrupted.',
      approval: { requestId: 'r1', answer: 'denied' },
    })
    expect(clean.items[3]).toEqual({
      kind: 'approval',
      requestId: 'r2',
      tool: 'write',
      summary: 'b.txt',
      answer: 'denied',
    })
  })

  it('normalizes unmatched compaction start notices during transcript sanitization while preserving completed pairs idempotently', () => {
    // 1. Unmatched trailing start notice -> Compaction interrupted.
    const trailing: AgentTranscript = {
      busy: false,
      items: [
        { kind: 'user', text: 'hello', at: 100 },
        { kind: 'notice', text: 'Compacting the conversation…', tone: 'info', transient: true, at: 200 },
      ],
    }
    const cleanTrailing = sanitizePersistedTranscript(trailing)
    expect(cleanTrailing.items).toEqual([
      { kind: 'user', text: 'hello', at: 100 },
      { kind: 'notice', text: 'Compaction interrupted.', tone: 'info', at: 200 },
    ])
    expect(sanitizePersistedTranscript(cleanTrailing)).toEqual(cleanTrailing)

    // 2. Unmatched start followed by another start + success result -> first becomes interrupted, second stays paired.
    const doubleStart: AgentTranscript = {
      busy: false,
      items: [
        { kind: 'notice', text: 'Compacting the conversation…', tone: 'info', at: 100 },
        { kind: 'notice', text: 'Compacting the conversation…', tone: 'info', at: 200 },
        { kind: 'notice', text: 'Compacted conversation (~12k → ~3k tokens).', tone: 'info', at: 210 },
      ],
    }
    const cleanDouble = sanitizePersistedTranscript(doubleStart)
    expect(cleanDouble.items).toEqual([
      { kind: 'notice', text: 'Compaction interrupted.', tone: 'info', at: 100 },
      { kind: 'notice', text: 'Compacting the conversation…', tone: 'info', at: 200 },
      { kind: 'notice', text: 'Compacted conversation (~12k → ~3k tokens).', tone: 'info', at: 210 },
    ])
    expect(sanitizePersistedTranscript(cleanDouble)).toEqual(cleanDouble)

    // 3. Unmatched starts followed by user, assistant, tool, or Stopped. -> become interrupted.
    const followedByItems: AgentTranscript = {
      busy: false,
      items: [
        { kind: 'notice', text: 'Compacting the conversation…', tone: 'info', at: 10 },
        { kind: 'user', text: 'next question', at: 20 },
        { kind: 'notice', text: 'Compacting the conversation…', tone: 'info', at: 30 },
        { kind: 'assistant', text: 'reply', thinking: '', streaming: false, at: 40 },
        { kind: 'notice', text: 'Compacting the conversation…', tone: 'info', at: 50 },
        { kind: 'tool', id: 't1', name: 'read', summary: 'a.txt', status: 'done', output: 'ok', at: 60 },
        { kind: 'notice', text: 'Compacting the conversation…', tone: 'info', at: 70 },
        { kind: 'notice', text: 'Stopped.', tone: 'info', at: 80 },
      ],
    }
    const cleanFollowed = sanitizePersistedTranscript(followedByItems)
    expect(
      cleanFollowed.items
        .filter((item): item is Extract<typeof item, { kind: 'notice' }> => item.kind === 'notice')
        .map((item) => item.text),
    ).toEqual([
      'Compaction interrupted.',
      'Compaction interrupted.',
      'Compaction interrupted.',
      'Compaction interrupted.',
      'Stopped.',
    ])
    expect(sanitizePersistedTranscript(cleanFollowed)).toEqual(cleanFollowed)

    // 4. Completed pairs (success, short success, cancelled, failed/error) stay intact and are idempotent.
    const completedPairs: AgentTranscript = {
      busy: false,
      items: [
        { kind: 'notice', text: 'Compacting the conversation…', tone: 'info', at: 100 },
        { kind: 'notice', text: 'Compacted conversation (~25k → ~4k tokens).', tone: 'info', at: 105 },
        { kind: 'notice', text: 'Compacting the conversation…', tone: 'info', at: 200 },
        { kind: 'notice', text: 'Conversation compacted.', tone: 'info', at: 205 },
        { kind: 'notice', text: 'Compacting the conversation…', tone: 'info', at: 300 },
        { kind: 'notice', text: 'Compaction cancelled.', tone: 'info', at: 305 },
        { kind: 'notice', text: 'Compacting the conversation…', tone: 'info', at: 400 },
        { kind: 'notice', text: 'Compaction failed: upstream error', tone: 'error', at: 405 },
      ],
    }
    const cleanPairs = sanitizePersistedTranscript(completedPairs)
    expect(cleanPairs.items).toEqual(completedPairs.items)
    expect(sanitizePersistedTranscript(cleanPairs)).toEqual(cleanPairs)
  })

  it('formats relative session timestamps and date buckets', () => {
    const now = new Date(2026, 11, 5, 13, 0, 0).getTime()
    expect(formatSessionRelativeTime(now - 10_000, now)).toBe('now')
    expect(formatSessionRelativeTime(now - 60_000, now)).toBe('1 min ago')
    expect(formatSessionRelativeTime(now - 120_000, now)).toBe('2 mins ago')
    expect(formatSessionRelativeTime(now - 3_600_000, now)).toBe('1 hr ago')
    expect(formatSessionRelativeTime(now - 3 * 3_600_000, now)).toBe('3 hrs ago')
    expect(formatSessionRelativeTime(now - 24 * 3_600_000, now)).toBe('Yesterday')
    expect(formatSessionRelativeTime(now - 4 * 24 * 3_600_000, now)).toBe('4 days ago')

    expect(formatSessionDateBucket(now - 1_000, now)).toBe('Today')
    expect(formatSessionDateBucket(new Date(2026, 11, 4, 22, 0, 0).getTime(), now)).toBe('Yesterday')
    expect(formatSessionDateBucket(new Date(2026, 10, 20, 10, 0, 0).getTime(), now)).toContain('20')
  })

  it('filters sessions by archive state and query against title or model name', () => {
    const modelA: AgentModelInfo = { provider: 'openai', id: 'gpt-5', name: 'GPT-5', images: true }
    const modelB: AgentModelInfo = { provider: 'anthropic', id: 'claude', name: 'Claude Sonnet', images: true }
    const sessions: AgentSessionSummary[] = [
      { id: '1', cwd: '/r', title: 'Joke Time', titleManual: false, createdAt: 1, updatedAt: 2, archived: false, unread: false, busy: false, waitingApproval: false, model: modelA, messageCount: 1 },
      { id: '2', cwd: '/r', title: 'Time Inquiry', titleManual: false, createdAt: 1, updatedAt: 3, archived: true, unread: false, busy: false, waitingApproval: false, model: modelB, messageCount: 1 },
    ]
    expect(filterChatSessions(sessions, { filter: 'active' }).map((s) => s.id)).toEqual(['1'])
    expect(filterChatSessions(sessions, { filter: 'archived' }).map((s) => s.id)).toEqual(['2'])
    expect(filterChatSessions(sessions, { filter: 'all' }).map((s) => s.id)).toEqual(['1', '2'])
    expect(filterChatSessions(sessions, { filter: 'all', query: 'sonnet' }).map((s) => s.id)).toEqual(['2'])
    expect(filterChatSessions(sessions, { filter: 'all', query: 'joke' }).map((s) => s.id)).toEqual(['1'])
  })
})

describe('createAgentChatApi multi-session manager and persistence', () => {
  const cleanups: (() => Promise<void>)[] = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0)) await fn()
  })

  function createMockBackend(opts: {
    aiTitle?: string
    onPrompt?: (sessionId: string, message: string, emit: (event: AgentChatSessionEvent) => void, beforeToolCall: CreateChatSessionOptions['beforeToolCall']) => Promise<void>
    onSteer?: (sessionId: string, message: string, emit: (event: AgentChatSessionEvent) => void) => Promise<void> | void
  } = {}) {
    const model: AgentModelInfo = { provider: 'mock', providerName: 'Mock', id: 'm1', name: 'Mock Model', images: true }
    const createdOptions: CreateChatSessionOptions[] = []
    const steerCalls: Array<{ sessionId: string; message: string }> = []
    const readOnlyCalls: Array<{ sessionId: string; readOnly: boolean }> = []
    let completeCount = 0

    const backend: AiBackend = {
      listCatalogProviders: async () => [],
      listAvailableModels: async () => [model],
      listChatModels: async () => [model],
      resolveModel: async () => model,
      complete: async () => {
        completeCount++
        return { text: JSON.stringify({ sessionName: opts.aiTitle ?? `AI Title ${completeCount}` }), model }
      },
      runReadOnlyTask: async () => ({ text: '', model }),
      syncSettings: async () => undefined,
      shutdown: () => undefined,
      createChatSession: async (sessionOpts) => {
        createdOptions.push(sessionOpts)
        const listeners = new Set<(event: AgentChatSessionEvent) => void>()
        const emit = (event: AgentChatSessionEvent) => {
          for (const listener of listeners) listener(event)
        }
        const sessionFile = sessionOpts.sessionFile ?? (sessionOpts.sessionDir ? path.join(sessionOpts.sessionDir, `${sessionOpts.sessionId ?? 's'}.jsonl`) : undefined)
        let streaming = false
        let queuedSteerCount = 0
        const handle: AgentChatSessionHandle = {
          model,
          get isStreaming() {
            return streaming
          },
          sessionFile,
          subscribe: (listener) => {
            listeners.add(listener)
            return () => listeners.delete(listener)
          },
          prepareAttachments: async () => ({ text: '', images: [], shown: [] }),
          prompt: async (message) => {
            streaming = true
            if (sessionFile) {
              await fs.mkdir(path.dirname(sessionFile), { recursive: true })
              writeFileSync(sessionFile, JSON.stringify({ type: 'message', message }) + '\n', { flag: 'a' })
            }
            try {
              if (opts.onPrompt) {
                await opts.onPrompt(sessionOpts.sessionId ?? '', message, emit, sessionOpts.beforeToolCall)
              } else {
                emit({ type: 'text', delta: `Reply to: ${message}` })
                emit({ type: 'message_end' })
                emit({ type: 'settled', aborted: false })
              }
            } finally {
              streaming = false
            }
          },
          steer: async (message) => {
            queuedSteerCount++
            steerCalls.push({ sessionId: sessionOpts.sessionId ?? '', message })
            await opts.onSteer?.(sessionOpts.sessionId ?? '', message, emit)
          },
          clearQueue: () => {
            queuedSteerCount = 0
          },
          abort: async () => {
            queuedSteerCount = 0
            streaming = false
            emit({ type: 'settled', aborted: true })
          },
          setModel: async () => model,
          syncModel: async () => undefined,
          setReadOnly: (readOnly) => {
            readOnlyCalls.push({ sessionId: sessionOpts.sessionId ?? '', readOnly })
          },
          dispose: () => undefined,
        }
        void queuedSteerCount
        return handle
      },
    }
    return { backend, createdOptions, steerCalls, readOnlyCalls }
  }

  it('keeps drafts hidden until prompted, runs concurrent sessions, and auto-titles', async () => {
    const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-store-'))
    let chat: ReturnType<typeof createAgentChatApi> | null = null
    cleanups.push(async () => {
      chat?.shutdown()
      if (chat) await chat.flush()
      await fs.rm(storageDir, { recursive: true, force: true })
    })

    let releaseFirstTool!: () => void
    const firstToolGate = new Promise<void>((resolve) => {
      releaseFirstTool = resolve
    })
    const events: Array<{ sessionId: string; event: AgentChatEvent }> = []

    const { backend } = createMockBackend({
      aiTitle: 'Generated Joke Title',
      onPrompt: async (_id, message, emit, beforeToolCall) => {
        if (message.includes('slow')) {
          emit({ type: 'tool_start', id: 'tool-1', name: 'bash', summary: 'echo slow' })
          await beforeToolCall({ toolCallId: 'tool-1', toolName: 'bash', input: { command: 'echo slow' } })
          await firstToolGate
          emit({ type: 'tool_end', id: 'tool-1', isError: false, output: 'slow' })
        }
        emit({ type: 'text', delta: `Done: ${message}` })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })

    chat = createAgentChatApi({
      backend,
      storageDir: () => storageDir,
      emitEvent: (name, payload) => {
        if (name === 'chat:event') {
          const p = payload as { sessionId: string; event: AgentChatEvent }
          events.push({ sessionId: p.sessionId, event: p.event })
        }
      },
    })

    const cwd = '/tmp/repo-a'
    // Creating a draft does not show up in list() until the user sends a message.
    const draft = await chat.api.create(cwd)
    expect((await chat.api.list(cwd)).sessions).toHaveLength(0)

    // Start slow session A (waits on approval).
    await chat.api.prompt(cwd, 'run slow check', [], draft.id)
    const approvalEvent = await viWaitFor(() =>
      events.find((e) => e.sessionId === draft.id && e.event.type === 'approval')?.event as Extract<AgentChatEvent, { type: 'approval' }> | undefined,
    )
    expect((await chat.api.list(cwd)).sessions).toHaveLength(1)
    expect((await chat.api.list(cwd)).sessions[0].waitingApproval).toBe(true)

    // Meanwhile start and finish session B independently.
    const second = await chat.api.create(cwd)
    await chat.api.prompt(cwd, 'tell me a joke', [], second.id)
    await viWaitFor(() => (events.some((e) => e.sessionId === second.id && e.event.type === 'settled') ? true : undefined))
    await viWaitFor(async () => {
      const list = await chat.api.list(cwd)
      const s2 = list.sessions.find((s) => s.id === second.id)
      return s2?.title === 'Generated Joke Title' ? s2 : undefined
    })

    // Approving session A finishes it without affecting session B.
    await chat.api.answer(approvalEvent.requestId, 'once')
    releaseFirstTool()
    await viWaitFor(() => (events.some((e) => e.sessionId === draft.id && e.event.type === 'settled') ? true : undefined))

    const openedA = await chat.api.open(cwd, draft.id)
    const openedB = await chat.api.open(cwd, second.id)
    expect(openedA.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Done: run slow check'))).toBe(true)
    expect(openedB.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Done: tell me a joke'))).toBe(true)
    chat.shutdown()
    await chat.flush()
  })

  it('persists sessions across restarts, supports rename/archive/delete, and preserves manual titles', async () => {
    const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-persist-'))
    let chat1: ReturnType<typeof createAgentChatApi> | null = null
    let chat2: ReturnType<typeof createAgentChatApi> | null = null
    cleanups.push(async () => {
      chat1?.shutdown()
      chat2?.shutdown()
      if (chat1) await chat1.flush()
      if (chat2) await chat2.flush()
      await fs.rm(storageDir, { recursive: true, force: true })
    })
    const cwd = '/tmp/repo-persist'

    const { backend: b1 } = createMockBackend({ aiTitle: 'Should Not Overwrite Manual' })
    chat1 = createAgentChatApi({ backend: b1, storageDir: () => storageDir, emitEvent: () => undefined })

    const s1 = await chat1.api.create(cwd)
    await chat1.api.rename(cwd, s1.id, 'My Custom Session')
    await chat1.api.prompt(cwd, 'first prompt', [], s1.id)
    await viWaitFor(async () => {
      const info = await chat1.api.open(cwd, s1.id)
      return !info.transcript.busy ? info : undefined
    })
    // Manual title stays intact after AI naming completes.
    expect((await chat1.api.open(cwd, s1.id)).title).toBe('My Custom Session')

    await chat1.api.setArchived(cwd, s1.id, true)
    await chat1.api.setUnread(cwd, s1.id, false)
    chat1.shutdown()
    await chat1.flush()

    // Simulate app restart with a fresh chat manager pointing at the same storageDir.
    const { backend: b2, createdOptions } = createMockBackend()
    chat2 = createAgentChatApi({ backend: b2, storageDir: () => storageDir, emitEvent: () => undefined })
    const list2 = await chat2.api.list(cwd)
    expect(list2.sessions).toHaveLength(1)
    expect(list2.sessions[0]).toMatchObject({
      id: s1.id,
      title: 'My Custom Session',
      titleManual: true,
      archived: true,
      unread: false,
      messageCount: 1,
    })

    const reopened = await chat2.api.open(cwd, s1.id)
    expect(reopened.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Reply to: first prompt'))).toBe(true)
    expect(createdOptions[0]?.sessionFile).toContain(`${s1.id}.jsonl`)

    // Backwards-compatible open(cwd) + prompt(cwd, ...) without sessionId works cleanly.
    const fallbackSession = await chat2.api.reset(cwd)
    await chat2.api.prompt(cwd, 'no session id prompt')
    await viWaitFor(async () => {
      const info = await chat2.api.open(cwd)
      return info.id === fallbackSession.id && !info.transcript.busy ? info : undefined
    })

    // Deleting removes the session and its files on disk.
    await chat2.api.delete(cwd, s1.id)
    expect((await chat2.api.list(cwd)).sessions.some((s) => s.id === s1.id)).toBe(false)
    await expect(fs.stat(path.join(storageDir, 'transcripts', `${s1.id}.json`))).rejects.toThrow()
    chat2.shutdown()
    await chat2.flush()
  })

  it('forks a session with its history into the workspace it is given, and leaves the source as it was', async () => {
    const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-fork-'))
    const sourceCwd = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-fork-src-'))
    const targetCwd = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-fork-dst-'))
    let chat: ReturnType<typeof createAgentChatApi> | null = null
    cleanups.push(async () => {
      chat?.shutdown()
      if (chat) await chat.flush()
      await fs.rm(storageDir, { recursive: true, force: true })
      await fs.rm(sourceCwd, { recursive: true, force: true })
      await fs.rm(targetCwd, { recursive: true, force: true })
    })

    let releaseHold!: () => void
    const hold = new Promise<void>((resolve) => {
      releaseHold = resolve
    })
    const { backend, createdOptions } = createMockBackend({
      onPrompt: async (_id, message, emit) => {
        emit({ type: 'text', delta: `Reply to: ${message}` })
        if (message === 'slow') await hold
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })
    chat = createAgentChatApi({ backend, storageDir: () => storageDir, emitEvent: () => undefined })

    const draft = await chat.api.create(sourceCwd)
    await chat.api.prompt(sourceCwd, 'plan the change', [], draft.id)
    const settled = await viWaitFor(async () => {
      const info = await chat!.api.open(sourceCwd, draft.id)
      return info.transcript.busy ? undefined : info
    })
    const sourceMeta = (await chat.api.list(sourceCwd)).sessions[0]
    const storedIndex = JSON.parse(await fs.readFile(path.join(storageDir, 'index.json'), 'utf8')) as Array<{
      id: string
      piSessionFile?: string
    }>
    const storedSource = storedIndex.find((item) => item.id === draft.id)
    expect(storedSource?.piSessionFile).toBeTruthy()

    const forked = await chat.api.fork(sourceCwd, draft.id, { cwd: targetCwd, title: 'Plan, another way' })
    expect(forked).toMatchObject({ cwd: targetCwd, title: 'Plan, another way', titleManual: true, messageCount: 1 })

    // pi is asked to copy the source history into a new file of its own, not to reopen the source.
    const forkedOptions = createdOptions.at(-1)!
    expect(forkedOptions.cwd).toBe(targetCwd)
    expect(forkedOptions.sessionId).toBe(forked.id)
    expect(forkedOptions.forkFrom).toBe(path.join(storageDir, 'pi', storedSource!.piSessionFile!))
    expect(forkedOptions.sessionFile).toBeUndefined()

    // The fork is listed where it landed; the source stays where it was, with its history.
    const countAfterFork = createdOptions.length
    expect((await chat.api.list(targetCwd)).sessions.map((item) => item.id)).toEqual([forked.id])
    expect((await chat.api.list(sourceCwd)).sessions.map((item) => item.id)).toEqual([draft.id])
    expect((await chat.api.open(sourceCwd, draft.id)).transcript.items).toEqual(settled.transcript.items)
    expect((await chat.api.open(targetCwd, forked.id)).transcript.items).toEqual(settled.transcript.items)
    // Opening the newly forked session reuses the live handle rather than starting a duplicate session.
    expect(createdOptions).toHaveLength(countAfterFork)

    // Without a name the fork is told apart from its source; renaming immediately updates the live fork.
    const unnamed = await chat.api.fork(sourceCwd, draft.id, { cwd: sourceCwd })
    expect(unnamed.title).toBe(`${sourceMeta.title} (fork)`)
    const renamed = await chat.api.rename(sourceCwd, unnamed.id, 'Plan, renamed before open')
    expect(renamed.title).toBe('Plan, renamed before open')
    expect((await chat.api.list(sourceCwd)).sessions.find((item) => item.id === unnamed.id)?.title).toBe(
      'Plan, renamed before open',
    )
    expect((await chat.api.list(sourceCwd)).sessions).toHaveLength(2)

    const running = await chat.api.create(sourceCwd)
    await chat.api.prompt(sourceCwd, 'slow', [], running.id)
    await expect(chat.api.fork(sourceCwd, running.id)).rejects.toThrow(/Stop the run/)
    releaseHold()
    await expect(chat.api.fork(sourceCwd, draft.id, { cwd: path.join(targetCwd, 'gone') })).rejects.toThrow(/no longer exists/)
  })

  it('persists final metadata when shutdown races with queued writes and keeps shutdown idempotent', async () => {
    const cwd = '/tmp/repo-shutdown-race'
    for (let attempt = 0; attempt < 5; attempt++) {
      const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-race-'))
      let chat1: ReturnType<typeof createAgentChatApi> | null = null
      let chat2: ReturnType<typeof createAgentChatApi> | null = null
      let chat3: ReturnType<typeof createAgentChatApi> | null = null
      cleanups.push(async () => {
        chat1?.shutdown()
        chat2?.shutdown()
        chat3?.shutdown()
        if (chat1) await chat1.flush()
        if (chat2) await chat2.flush()
        if (chat3) await chat3.flush()
        await fs.rm(storageDir, { recursive: true, force: true })
      })

      const { backend: b1 } = createMockBackend()
      chat1 = createAgentChatApi({ backend: b1, storageDir: () => storageDir, emitEvent: () => undefined })
      const s1 = await chat1.api.create(cwd)
      await chat1.api.prompt(cwd, `prompt ${attempt}`, [], s1.id)
      await viWaitFor(async () => {
        const info = await chat1!.api.open(cwd, s1.id)
        return !info.transcript.busy ? info : undefined
      })

      await chat1.api.rename(cwd, s1.id, `Final Title ${attempt}`)
      await chat1.api.setArchived(cwd, s1.id, true)
      await chat1.api.setUnread(cwd, s1.id, false)
      chat1.shutdown()
      await chat1.flush()

      const { backend: b2 } = createMockBackend()
      chat2 = createAgentChatApi({ backend: b2, storageDir: () => storageDir, emitEvent: () => undefined })
      const list2 = await chat2.api.list(cwd)
      expect(list2.sessions).toHaveLength(1)
      expect(list2.sessions[0]).toMatchObject({
        id: s1.id,
        title: `Final Title ${attempt}`,
        titleManual: true,
        archived: true,
        unread: false,
      })
      const reopened = await chat2.api.open(cwd, s1.id)
      expect(reopened.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes(`Reply to: prompt ${attempt}`))).toBe(true)

      await chat2.api.delete(cwd, s1.id)
      chat2.shutdown()
      await chat2.flush()

      // Calling shutdown() again on an already-closed manager must not resurrect deleted sessions.
      chat1.shutdown()
      await chat1.flush()

      const { backend: b3 } = createMockBackend()
      chat3 = createAgentChatApi({ backend: b3, storageDir: () => storageDir, emitEvent: () => undefined })
      expect((await chat3.api.list(cwd)).sessions).toHaveLength(0)
      chat3.shutdown()
      await chat3.flush()
    }
  })

  it('persists latest transcript on shutdown even after an earlier queued transcript write completes', async () => {
    const cwd = '/tmp/repo-transcript-seq-race'
    for (let attempt = 0; attempt < 10; attempt++) {
      const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-seq-'))
      let chat1: ReturnType<typeof createAgentChatApi> | null = null
      let chat2: ReturnType<typeof createAgentChatApi> | null = null
      cleanups.push(async () => {
        chat1?.shutdown()
        chat2?.shutdown()
        if (chat1) await chat1.flush()
        if (chat2) await chat2.flush()
        await fs.rm(storageDir, { recursive: true, force: true })
      })

      const { backend: b1 } = createMockBackend({
        onPrompt: async (_id, _message, emit) => {
          emit({ type: 'text', delta: 'Final assistant reply' })
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
        },
      })
      chat1 = createAgentChatApi({ backend: b1, storageDir: () => storageDir, emitEvent: () => undefined })
      const s1 = await chat1.api.create(cwd)
      await chat1.api.prompt(cwd, `prompt ${attempt}`, [], s1.id)

      const transcriptFile = path.join(storageDir, 'transcripts', `${s1.id}.json`)
      await viWaitFor(async () => {
        const info = await chat1!.api.open(cwd, s1.id)
        if (info.transcript.busy) return undefined
        const exists = await fs
          .stat(transcriptFile)
          .then(() => true)
          .catch(() => false)
        return exists ? true : undefined
      })

      chat1.shutdown()
      await chat1.flush()

      const { backend: b2 } = createMockBackend()
      chat2 = createAgentChatApi({ backend: b2, storageDir: () => storageDir, emitEvent: () => undefined })
      const reopened = await chat2.api.open(cwd, s1.id)
      expect(reopened.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Final assistant reply'))).toBe(true)
      chat2.shutdown()
      await chat2.flush()
    }
  })

  it('listRunning reports busy sessions across repositories with waitingApproval status and clears when settled or deleted', async () => {
    const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-running-'))
    let chat: ReturnType<typeof createAgentChatApi> | null = null
    cleanups.push(async () => {
      chat?.shutdown()
      if (chat) await chat.flush()
      await fs.rm(storageDir, { recursive: true, force: true })
    })

    let releaseFirst!: () => void
    const firstHold = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let releaseSecond!: () => void
    const secondHold = new Promise<void>((resolve) => {
      releaseSecond = resolve
    })

    const { backend } = createMockBackend({
      onPrompt: async (_id, message, emit, beforeToolCall) => {
        if (message.includes('repo-a')) {
          emit({ type: 'tool_start', id: 'tc-a', name: 'write', summary: 'a.txt' })
          await beforeToolCall?.({ toolCallId: 'tc-a', toolName: 'write', input: { path: 'a.txt' } })
          emit({ type: 'tool_end', id: 'tc-a', isError: false, output: 'done' })
          await firstHold
        } else {
          emit({ type: 'text', delta: 'Working in repo-b' })
          await secondHold
        }
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })

    chat = createAgentChatApi({ backend, initialAccess: 'ask', storageDir: () => storageDir, emitEvent: () => undefined })
    expect(await chat.api.listRunning()).toEqual([])

    const cwdA = '/tmp/repo-running-a'
    const cwdB = '/tmp/repo-running-b'
    const sessionA = await chat.api.create(cwdA)
    const sessionB = await chat.api.create(cwdB)

    await chat.api.prompt(cwdA, 'run in repo-a', [], sessionA.id)
    await chat.api.prompt(cwdB, 'run in repo-b', [], sessionB.id)

    const running = await viWaitFor(async () => {
      const list = await chat!.api.listRunning()
      return list.length === 2 && list.some((s) => s.id === sessionA.id && s.waitingApproval) ? list : undefined
    })
    expect(running.find((s) => s.id === sessionA.id)).toMatchObject({ cwd: cwdA, busy: true, waitingApproval: true })
    expect(running.find((s) => s.id === sessionB.id)).toMatchObject({ cwd: cwdB, busy: true, waitingApproval: false })

    // Allow approval on sessionA, then finish sessionB; only sessionA remains running.
    const openA = await chat.api.open(cwdA, sessionA.id)
    const pendingApproval = openA.transcript.items.find((item) => item.kind === 'tool' && item.approval?.answer === 'pending')
    if (pendingApproval && pendingApproval.kind === 'tool' && pendingApproval.approval) {
      await chat.api.answer(pendingApproval.approval.requestId, 'once')
    }
    releaseSecond()
    await viWaitFor(async () => {
      const list = await chat!.api.listRunning()
      return list.length === 1 && list[0].id === sessionA.id && !list[0].waitingApproval ? list : undefined
    })

    // Deleting sessionA clears the remaining running entry; releasing firstHold is safe.
    await chat.api.delete(cwdA, sessionA.id)
    releaseFirst()
    expect(await chat.api.listRunning()).toEqual([])
  })

  it('queues messages while busy, drains them in order, and supports steering and removal', async () => {
    const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-queue-'))
    let chat: ReturnType<typeof createAgentChatApi> | null = null
    cleanups.push(async () => {
      chat?.shutdown()
      if (chat) await chat.flush()
      await fs.rm(storageDir, { recursive: true, force: true })
    })

    let releaseFirst!: () => void
    const firstHold = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const promptedOrder: string[] = []
    const events: AgentChatEvent[] = []
    let emitActive: ((event: AgentChatSessionEvent) => void) | null = null

    const { backend, steerCalls } = createMockBackend({
      onPrompt: async (_id, message, emit) => {
        emitActive = emit
        promptedOrder.push(message)
        if (message === 'first') {
          emit({ type: 'text', delta: 'Working on first' })
          await firstHold
        } else {
          emit({ type: 'text', delta: `Done: ${message}` })
        }
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
      onSteer: async (_id, _message, emit) => {
        emitActive = emit
      },
    })

    chat = createAgentChatApi({
      backend,
      storageDir: () => storageDir,
      emitEvent: (name, payload) => {
        if (name === 'chat:event') {
          events.push((payload as { event: AgentChatEvent }).event)
        }
      },
    })

    const cwd = '/tmp/repo-queue'
    const session = await chat.api.create(cwd)

    // Start first turn and hold it open.
    await chat.api.prompt(cwd, 'first', [], session.id)
    await viWaitFor(() => (promptedOrder.includes('first') ? true : undefined))

    // Queue three follow-up messages; none should call handle.prompt or steer yet.
    await chat.api.prompt(cwd, 'q1', [], session.id)
    await chat.api.prompt(cwd, 'q2', [], session.id)
    await chat.api.prompt(cwd, 'q3', [], session.id)
    expect(steerCalls).toEqual([])
    expect(promptedOrder).toEqual(['first'])

    const queuedState = await chat.api.open(cwd, session.id)
    expect(queuedState.transcript.queued?.map((q) => q.text)).toEqual(['q1', 'q2', 'q3'])

    // Remove q3 before it runs.
    const q3Id = queuedState.transcript.queued![2].id
    await chat.api.removeQueued(cwd, q3Id, session.id)
    expect((await chat.api.open(cwd, session.id)).transcript.queued?.map((q) => q.text)).toEqual(['q1', 'q2'])

    // Promote q2 via steerQueued: it enters steering state immediately without calling prompt.
    const q2Id = queuedState.transcript.queued![1].id
    await chat.api.steerQueued(cwd, q2Id, session.id)
    expect(steerCalls).toEqual([{ sessionId: session.id, message: 'q2' }])
    expect((await chat.api.open(cwd, session.id)).transcript.queued).toEqual([
      { id: queuedState.transcript.queued![0].id, text: 'q1' },
      { id: q2Id, text: 'q2', steering: true },
    ])

    // When the backend delivers the steer, q2 leaves the queued dock and enters transcript.items.
    emitActive!({ type: 'steer_delivered' })
    const afterSteer = await chat.api.open(cwd, session.id)
    expect(afterSteer.transcript.queued?.map((q) => q.text)).toEqual(['q1'])
    expect(afterSteer.transcript.items.filter((i) => i.kind === 'user').map((i) => i.text)).toEqual(['first', 'q2'])

    // Release the first turn: q1 drains automatically without any settled event in between.
    releaseFirst()
    await viWaitFor(async () => {
      const info = await chat!.api.open(cwd, session.id)
      return !info.transcript.busy ? info : undefined
    })

    expect(promptedOrder).toEqual(['first', 'q1'])
    const settledEvents = events.filter((e) => e.type === 'settled')
    expect(settledEvents).toHaveLength(1)
    const finalTranscript = (await chat.api.open(cwd, session.id)).transcript
    expect(finalTranscript.queued).toBeUndefined()
    expect(finalTranscript.items.filter((i) => i.kind === 'user').map((i) => i.text)).toEqual(['first', 'q2', 'q1'])
    expect(finalTranscript.items.some((i) => i.kind === 'assistant' && i.text === 'Done: q1')).toBe(true)
  })

  it('clears queued and steering messages on abort', async () => {
    const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-queue-abort-'))
    let chat: ReturnType<typeof createAgentChatApi> | null = null
    cleanups.push(async () => {
      chat?.shutdown()
      if (chat) await chat.flush()
      await fs.rm(storageDir, { recursive: true, force: true })
    })

    let releaseFirst!: () => void
    const firstHold = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const promptedOrder: string[] = []

    const { backend } = createMockBackend({
      onPrompt: async (_id, message, emit) => {
        promptedOrder.push(message)
        emit({ type: 'text', delta: `Start ${message}` })
        if (message === 'first') {
          await firstHold
        }
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })

    chat = createAgentChatApi({ backend, storageDir: () => storageDir, emitEvent: () => undefined })
    const cwd = '/tmp/repo-queue-abort'
    const session = await chat.api.create(cwd)

    await chat.api.prompt(cwd, 'first', [], session.id)
    await viWaitFor(() => (promptedOrder.includes('first') ? true : undefined))
    await chat.api.prompt(cwd, 'queued-1', [], session.id)
    await chat.api.prompt(cwd, 'queued-2', [], session.id)
    const q1Id = (await chat.api.open(cwd, session.id)).transcript.queued![0].id
    await chat.api.steerQueued(cwd, q1Id, session.id)

    await chat.api.abort(cwd, session.id)
    releaseFirst()
    await viWaitFor(async () => {
      const info = await chat!.api.open(cwd, session.id)
      return !info.transcript.busy ? info : undefined
    })

    const info = await chat.api.open(cwd, session.id)
    expect(info.transcript.queued).toBeUndefined()
    expect(promptedOrder).toEqual(['first'])
  })

  it('stopForCwd aborts busy sessions including pending tool approvals and subpaths while keeping persisted history and sibling cwds intact', async () => {
    const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-stop-cwd-'))
    let chat: ReturnType<typeof createAgentChatApi> | null = null
    cleanups.push(async () => {
      chat?.shutdown()
      if (chat) await chat.flush()
      await fs.rm(storageDir, { recursive: true, force: true })
    })

    let releaseWorktree!: () => void
    const worktreeHold = new Promise<void>((resolve) => {
      releaseWorktree = resolve
    })
    let releaseSibling!: () => void
    const siblingHold = new Promise<void>((resolve) => {
      releaseSibling = resolve
    })
    const events: Array<{ cwd: string; sessionId: string; event: AgentChatEvent }> = []

    const { backend } = createMockBackend({
      onPrompt: async (_id, message, emit, beforeToolCall) => {
        if (message.includes('approval')) {
          emit({ type: 'tool_start', id: 'tc-1', name: 'bash', summary: 'echo hi' })
          await beforeToolCall({ toolCallId: 'tc-1', toolName: 'bash', input: { command: 'echo hi' } })
          emit({ type: 'tool_end', id: 'tc-1', isError: false, output: 'hi' })
        } else if (message.includes('sibling')) {
          emit({ type: 'text', delta: 'Sibling working' })
          await siblingHold
        } else {
          emit({ type: 'text', delta: 'Worktree working' })
          await worktreeHold
        }
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })

    chat = createAgentChatApi({
      backend,
      initialAccess: 'ask',
      storageDir: () => storageDir,
      emitEvent: (name, payload) => {
        if (name === 'chat:event') {
          events.push(payload as { cwd: string; sessionId: string; event: AgentChatEvent })
        }
      },
    })

    const wt = '/tmp/repo/wt-a'
    const wtSub = '/tmp/repo/wt-a/packages/sub'
    const siblingLookalike = '/tmp/repo/wt-a-2'

    const sApproval = await chat.api.create(wt)
    const sSub = await chat.api.create(wtSub)
    const sSibling = await chat.api.create(siblingLookalike)

    await chat.api.prompt(wt, 'needs approval', [], sApproval.id)
    await chat.api.prompt(wtSub, 'subpath work', [], sSub.id)
    await chat.api.prompt(siblingLookalike, 'sibling work', [], sSibling.id)

    await viWaitFor(async () => {
      const running = await chat!.api.listRunning()
      return running.length === 3 && running.some((s) => s.id === sApproval.id && s.waitingApproval) ? running : undefined
    })

    await chat.api.stopForCwd(wt)

    const remaining = await chat.api.listRunning()
    expect(remaining.map((s) => s.id)).toEqual([sSibling.id])

    expect(events.some((e) => e.sessionId === sApproval.id && e.event.type === 'settled' && e.event.aborted)).toBe(true)
    expect(events.some((e) => e.sessionId === sSub.id && e.event.type === 'settled' && e.event.aborted)).toBe(true)

    // Persisted records remain intact after stopForCwd.
    expect((await chat.api.list(wt)).sessions.map((s) => s.id)).toEqual([sApproval.id])
    expect((await chat.api.list(wtSub)).sessions.map((s) => s.id)).toEqual([sSub.id])

    releaseWorktree()
    releaseSibling()
    await viWaitFor(async () => ((await chat!.api.listRunning()).length === 0 ? true : undefined))
  })

  it('deleteForCwd stops busy sessions, deletes records and files on disk, broadcasts empty sessions, and leaves sibling cwds intact', async () => {
    const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-delete-cwd-'))
    let chat: ReturnType<typeof createAgentChatApi> | null = null
    cleanups.push(async () => {
      chat?.shutdown()
      if (chat) await chat.flush()
      await fs.rm(storageDir, { recursive: true, force: true })
    })

    let releaseWorktree!: () => void
    const worktreeHold = new Promise<void>((resolve) => {
      releaseWorktree = resolve
    })
    let releaseSibling!: () => void
    const siblingHold = new Promise<void>((resolve) => {
      releaseSibling = resolve
    })
    const sessionBroadcasts: Array<{ cwd: string; count: number }> = []

    const { backend } = createMockBackend({
      onPrompt: async (_id, message, emit, beforeToolCall) => {
        if (message.includes('approval')) {
          emit({ type: 'tool_start', id: 'tc-1', name: 'write', summary: 'a.txt' })
          await beforeToolCall({ toolCallId: 'tc-1', toolName: 'write', input: { path: 'a.txt' } })
          emit({ type: 'tool_end', id: 'tc-1', isError: false, output: 'done' })
        } else if (message.includes('sibling')) {
          emit({ type: 'text', delta: 'Sibling working' })
          await siblingHold
        } else {
          emit({ type: 'text', delta: 'Worktree working' })
          await worktreeHold
        }
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })

    chat = createAgentChatApi({
      backend,
      initialAccess: 'ask',
      storageDir: () => storageDir,
      emitEvent: (name, payload) => {
        if (name === 'chat:sessions') {
          const p = payload as { cwd: string; sessions: AgentSessionSummary[] }
          sessionBroadcasts.push({ cwd: p.cwd, count: p.sessions.length })
        }
      },
    })

    const wt = '/tmp/repo/wt-del'
    const wtSub = '/tmp/repo/wt-del/nested'
    const siblingLookalike = '/tmp/repo/wt-del-2'

    const sApproval = await chat.api.create(wt)
    const sWorking = await chat.api.create(wtSub)
    const sSibling = await chat.api.create(siblingLookalike)

    await chat.api.prompt(wt, 'needs approval', [], sApproval.id)
    await chat.api.prompt(wtSub, 'nested work', [], sWorking.id)
    await chat.api.prompt(siblingLookalike, 'sibling work', [], sSibling.id)

    await viWaitFor(async () => {
      const running = await chat!.api.listRunning()
      return running.length === 3 && running.some((s) => s.id === sApproval.id && s.waitingApproval) ? running : undefined
    })

    // Deleting a single session awaiting tool approval must also resolve without deadlocking.
    const sSingle = await chat.api.create(wt)
    await chat.api.prompt(wt, 'single approval', [], sSingle.id)
    await viWaitFor(async () => {
      const running = await chat!.api.listRunning()
      return running.some((s) => s.id === sSingle.id && s.waitingApproval) ? running : undefined
    })
    await chat.api.delete(wt, sSingle.id)
    expect((await chat.api.listRunning()).some((s) => s.id === sSingle.id)).toBe(false)

    await chat.api.deleteForCwd(wt)

    expect((await chat.api.listRunning()).map((s) => s.id)).toEqual([sSibling.id])
    expect((await chat.api.list(wt)).sessions).toEqual([])
    expect((await chat.api.list(wtSub)).sessions).toEqual([])
    expect((await chat.api.list(siblingLookalike)).sessions.map((s) => s.id)).toEqual([sSibling.id])
    expect(sessionBroadcasts.some((b) => b.cwd === wt && b.count === 0)).toBe(true)
    expect(sessionBroadcasts.some((b) => b.cwd === wtSub && b.count === 0)).toBe(true)

    await expect(fs.stat(path.join(storageDir, 'transcripts', `${sApproval.id}.json`))).rejects.toThrow()
    await expect(fs.stat(path.join(storageDir, 'transcripts', `${sWorking.id}.json`))).rejects.toThrow()

    releaseWorktree()
    releaseSibling()
    await viWaitFor(async () => ((await chat!.api.listRunning()).length === 0 ? true : undefined))
  })

  it('deleteForCwd relocates committed worktree sessions under main checkout as archived/detached, keeps them read-only, persists across reload, and allows forking', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-relocate-'))
    const storageDir = path.join(tmpRoot, 'storage')
    const mainDir = path.join(tmpRoot, 'repo-main')
    const wtDir = path.join(tmpRoot, 'repo-wt')
    const siblingDir = path.join(tmpRoot, 'repo-wt-2')
    await Promise.all([fs.mkdir(mainDir, { recursive: true }), fs.mkdir(wtDir, { recursive: true }), fs.mkdir(siblingDir, { recursive: true })])

    let chat: ReturnType<typeof createAgentChatApi> | null = null
    let chatReloaded: ReturnType<typeof createAgentChatApi> | null = null
    cleanups.push(async () => {
      chat?.shutdown()
      chatReloaded?.shutdown()
      if (chat) await chat.flush()
      if (chatReloaded) await chatReloaded.flush()
      await fs.rm(tmpRoot, { recursive: true, force: true })
    })

    const sessionBroadcasts: Array<{ cwd: string; sessions: AgentSessionSummary[] }> = []
    const mock1 = createMockBackend()
    chat = createAgentChatApi({
      backend: mock1.backend,
      initialAccess: 'ask',
      storageDir: () => storageDir,
      emitEvent: (name, payload) => {
        if (name === 'chat:sessions') {
          sessionBroadcasts.push(payload as { cwd: string; sessions: AgentSessionSummary[] })
        }
      },
    })

    // Committed session in worktree + uncommitted draft in worktree + sibling session.
    const wtCommitted = await chat.api.create(wtDir)
    await chat.api.prompt(wtDir, 'Design notes for feature', [], wtCommitted.id)
    const wtDraft = await chat.api.create(wtDir)
    const siblingSession = await chat.api.create(siblingDir)
    await chat.api.prompt(siblingDir, 'Sibling task', [], siblingSession.id)

    await viWaitFor(async () => {
      const wtList = (await chat!.api.list(wtDir)).sessions
      const sibList = (await chat!.api.list(siblingDir)).sessions
      return wtList.length === 1 && !wtList[0].busy && sibList.length === 1 && !sibList[0].busy ? true : undefined
    })

    // Remove the worktree directory first (matching real git worktree remove order), then call deleteForCwd with mainCwd + branch.
    await fs.rm(wtDir, { recursive: true, force: true })
    await chat.api.deleteForCwd(wtDir, { mainCwd: mainDir, branch: 'fix/styling-cleanup', worktreeName: 'repo-wt' })

    // Worktree has no sessions left; sibling is untouched; uncommitted draft was not archived.
    expect((await chat.api.list(wtDir)).sessions).toEqual([])
    expect((await chat.api.list(siblingDir)).sessions.map((s) => s.id)).toEqual([siblingSession.id])

    // Main checkout now holds the relocated session marked archived + detached with original branch & path.
    const mainSessions = (await chat.api.list(mainDir)).sessions
    expect(mainSessions).toHaveLength(1)
    expect(mainSessions[0]).toMatchObject({
      id: wtCommitted.id,
      cwd: mainDir,
      archived: true,
      unread: false,
      busy: false,
      detached: {
        cwd: wtDir,
        branch: 'fix/styling-cleanup',
        worktreeName: 'repo-wt',
      },
    })
    expect(mainSessions[0].detached?.detachedAt).toEqual(expect.any(Number))
    expect(mainSessions.some((s) => s.id === wtDraft.id)).toBe(false)

    // Broadcasts updated both the removed worktree and the main checkout.
    expect(sessionBroadcasts.some((b) => b.cwd === wtDir && b.sessions.length === 0)).toBe(true)
    expect(sessionBroadcasts.some((b) => b.cwd === mainDir && b.sessions.some((s) => s.id === wtCommitted.id && Boolean(s.detached)))).toBe(true)

    // Transcript and backend history files remain on disk.
    await expect(fs.stat(path.join(storageDir, 'transcripts', `${wtCommitted.id}.json`))).resolves.toBeDefined()
    await expect(fs.stat(path.join(storageDir, 'pi', `${wtCommitted.id}.jsonl`))).resolves.toBeDefined()

    // Opening the detached session serves its full transcript without creating a new live backend session.
    const createCountBeforeOpen = mock1.createdOptions.length
    const opened = await chat.api.open(mainDir, wtCommitted.id)
    expect(mock1.createdOptions.length).toBe(createCountBeforeOpen)
    expect(opened.detached).toMatchObject({ cwd: wtDir, branch: 'fix/styling-cleanup', worktreeName: 'repo-wt' })
    expect(opened.transcript.items.some((item) => item.kind === 'user' && item.text === 'Design notes for feature')).toBe(true)
    expect(opened.transcript.items.some((item) => item.kind === 'assistant' && item.text.includes('Reply to: Design notes for feature'))).toBe(true)

    // Detached sessions reject resume/write/unarchive operations, while allowing rename.
    await expect(chat.api.prompt(mainDir, 'Should fail', [], wtCommitted.id)).rejects.toThrow(/detached/i)
    await expect(chat.api.setModel(mainDir, 'mock', 'm1', wtCommitted.id)).rejects.toThrow(/read-only/i)
    await expect(chat.api.setArchived(mainDir, wtCommitted.id, false)).rejects.toThrow(/stay archived/i)

    const renamed = await chat.api.rename(mainDir, wtCommitted.id, 'Preserved Design Notes')
    expect(renamed.title).toBe('Preserved Design Notes')
    expect(renamed.detached?.branch).toBe('fix/styling-cleanup')

    // Persistence across restart keeps detached metadata and archived state intact.
    chat.shutdown()
    await chat.flush()
    const mock2 = createMockBackend()
    chatReloaded = createAgentChatApi({
      backend: mock2.backend,
      initialAccess: 'ask',
      storageDir: () => storageDir,
      emitEvent: () => undefined,
    })

    const reloadedList = (await chatReloaded.api.list(mainDir)).sessions
    expect(reloadedList).toHaveLength(1)
    expect(reloadedList[0]).toMatchObject({
      id: wtCommitted.id,
      title: 'Preserved Design Notes',
      archived: true,
      detached: { cwd: wtDir, branch: 'fix/styling-cleanup', worktreeName: 'repo-wt' },
    })

    // Forking the detached session into a live checkout creates a live, non-detached session with full history.
    const forked = await chatReloaded.api.fork(mainDir, wtCommitted.id, { cwd: mainDir, title: 'Continued on main' })
    expect(forked.archived).toBe(false)
    expect(forked.detached).toBeUndefined()
    expect(forked.cwd).toBe(mainDir)
    expect(mock2.createdOptions.at(-1)?.forkFrom).toBe(path.join(storageDir, 'pi', `${wtCommitted.id}.jsonl`))

    const openedFork = await chatReloaded.api.open(mainDir, forked.id)
    expect(openedFork.detached).toBeUndefined()
    expect(openedFork.transcript.items.some((item) => item.kind === 'user' && item.text === 'Design notes for feature')).toBe(true)

    // The original detached session remains archived and untouched.
    const afterFork = (await chatReloaded.api.list(mainDir)).sessions
    expect(afterFork.find((s) => s.id === wtCommitted.id)?.detached?.branch).toBe('fix/styling-cleanup')
  })

  it('deleteForCwd uses resolveMainCheckout when options are omitted, and falls back to deletion when main checkout is missing or inside cwd', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-relocate-fallback-'))
    const storageDir = path.join(tmpRoot, 'storage')
    const mainDir = path.join(tmpRoot, 'repo-main')
    const wt1 = path.join(tmpRoot, 'repo-wt-1')
    const wt2 = path.join(tmpRoot, 'repo-wt-2')
    await Promise.all([fs.mkdir(mainDir, { recursive: true }), fs.mkdir(wt1, { recursive: true }), fs.mkdir(wt2, { recursive: true })])

    let chat: ReturnType<typeof createAgentChatApi> | null = null
    cleanups.push(async () => {
      chat?.shutdown()
      if (chat) await chat.flush()
      await fs.rm(tmpRoot, { recursive: true, force: true })
    })

    const { backend } = createMockBackend()
    chat = createAgentChatApi({
      backend,
      initialAccess: 'ask',
      storageDir: () => storageDir,
      resolveMainCheckout: async (cwd) => (cwd === wt1 ? { mainCwd: mainDir, branch: 'feat/auto-resolved', worktreeName: 'repo-wt-1' } : null),
      emitEvent: () => undefined,
    })

    const s1 = await chat.api.create(wt1)
    await chat.api.prompt(wt1, 'Auto resolved', [], s1.id)
    const s2 = await chat.api.create(wt2)
    await chat.api.prompt(wt2, 'Unresolvable main', [], s2.id)
    await viWaitFor(async () => {
      const l1 = (await chat!.api.list(wt1)).sessions
      const l2 = (await chat!.api.list(wt2)).sessions
      return l1.length === 1 && !l1[0].busy && l2.length === 1 && !l2[0].busy ? true : undefined
    })

    // 1. Omitted options fall back to resolveMainCheckout.
    await chat.api.deleteForCwd(wt1)
    const mainList = (await chat.api.list(mainDir)).sessions
    expect(mainList).toHaveLength(1)
    expect(mainList[0]).toMatchObject({
      id: s1.id,
      archived: true,
      detached: { cwd: wt1, branch: 'feat/auto-resolved', worktreeName: 'repo-wt-1' },
    })

    // 2. mainCwd pointing to a non-existent folder or to cwd itself falls back to deleting.
    await chat.api.deleteForCwd(wt2, { mainCwd: wt2 })
    expect((await chat.api.list(wt2)).sessions).toEqual([])
    expect((await chat.api.list(mainDir)).sessions.map((s) => s.id)).toEqual([s1.id])
    await expect(fs.stat(path.join(storageDir, 'transcripts', `${s2.id}.json`))).rejects.toThrow()
  })

  it('blocks write tools in read-only mode, denies pending approvals, and updates live sessions on mode toggle', async () => {
    const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-readonly-'))
    let chat: ReturnType<typeof createAgentChatApi> | null = null
    cleanups.push(async () => {
      chat?.shutdown()
      if (chat) await chat.flush()
      await fs.rm(storageDir, { recursive: true, force: true })
    })

    const decisions: Array<{ tool: string; result: Awaited<ReturnType<CreateChatSessionOptions['beforeToolCall']>> }> = []
    const events: Array<{ sessionId: string; event: AgentChatEvent }> = []

    const { backend, createdOptions, readOnlyCalls } = createMockBackend({
      onPrompt: async (_id, message, emit, beforeToolCall) => {
        if (message.includes('inspect-only')) {
          for (const [idx, call] of [
            { toolCallId: 'c1', toolName: 'read', input: { path: 'README.md' } },
            { toolCallId: 'c2', toolName: 'git', input: { args: ['status'] } },
            { toolCallId: 'c3', toolName: 'bash', input: { command: 'rm -rf .' } },
            { toolCallId: 'c4', toolName: 'edit', input: { path: 'README.md' } },
            { toolCallId: 'c5', toolName: 'write', input: { path: 'new.txt' } },
          ].entries()) {
            const result = await beforeToolCall(call)
            decisions.push({ tool: call.toolName, result })
            void idx
          }
        } else if (message.includes('always-bash')) {
          const first = await beforeToolCall({ toolCallId: 'b1', toolName: 'bash', input: { command: 'echo 1' } })
          decisions.push({ tool: 'bash-first', result: first })
          const second = await beforeToolCall({ toolCallId: 'b2', toolName: 'bash', input: { command: 'echo 2' } })
          decisions.push({ tool: 'bash-second', result: second })
        } else if (message.includes('pending-wait')) {
          const pending = await beforeToolCall({ toolCallId: 'p1', toolName: 'write', input: { path: 'x.txt' } })
          decisions.push({ tool: 'write-pending', result: pending })
        }
        emit({ type: 'text', delta: `Handled: ${message}` })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })

    chat = createAgentChatApi({
      backend,
      initialAccess: 'readonly',
      storageDir: () => storageDir,
      emitEvent: (name, payload) => {
        if (name === 'chat:event') {
          const p = payload as { sessionId: string; event: AgentChatEvent }
          events.push({ sessionId: p.sessionId, event: p.event })
        }
      },
    })

    const cwd = '/tmp/repo-ro'
    const roSession = await chat.api.create(cwd)
    expect(createdOptions[0]?.readOnly).toBe(true)

    await chat.api.prompt(cwd, 'inspect-only', [], roSession.id)
    await viWaitFor(() => (events.some((e) => e.sessionId === roSession.id && e.event.type === 'settled') ? true : undefined))

    expect(decisions).toEqual([
      { tool: 'read', result: undefined },
      { tool: 'git', result: undefined },
      { tool: 'bash', result: { block: true, reason: 'Tool "bash" is not available in read-only mode.' } },
      { tool: 'edit', result: { block: true, reason: 'Tool "edit" is not available in read-only mode.' } },
      { tool: 'write', result: { block: true, reason: 'Tool "write" is not available in read-only mode.' } },
    ])
    expect(events.some((e) => e.sessionId === roSession.id && e.event.type === 'approval')).toBe(false)

    // Switch live session to ask mode, mark bash always-allowed, then switch back to readonly.
    chat.setAccess('ask')
    expect(readOnlyCalls).toEqual([{ sessionId: roSession.id, readOnly: false }])

    decisions.length = 0
    await chat.api.prompt(cwd, 'always-bash', [], roSession.id)
    const firstApproval = await viWaitFor(() =>
      events.find((e) => e.sessionId === roSession.id && e.event.type === 'approval')?.event as Extract<AgentChatEvent, { type: 'approval' }> | undefined,
    )
    await chat.api.answer(firstApproval.requestId, 'always')
    await viWaitFor(() => (decisions.length === 2 ? true : undefined))
    expect(decisions).toEqual([
      { tool: 'bash-first', result: undefined },
      { tool: 'bash-second', result: undefined },
    ])

    // Switch to readonly while a write approval is waiting: pending approval is denied immediately,
    // and previously always-allowed tools are still blocked in readonly mode.
    decisions.length = 0
    events.length = 0
    await chat.api.prompt(cwd, 'pending-wait', [], roSession.id)
    const pendingApproval = await viWaitFor(() =>
      events.find((e) => e.sessionId === roSession.id && e.event.type === 'approval')?.event as Extract<AgentChatEvent, { type: 'approval' }> | undefined,
    )
    chat.setAccess('readonly')
    await viWaitFor(() => (events.some((e) => e.sessionId === roSession.id && e.event.type === 'settled') ? true : undefined))
    expect(readOnlyCalls.at(-1)).toEqual({ sessionId: roSession.id, readOnly: true })
    expect(decisions).toEqual([{ tool: 'write-pending', result: { block: true, reason: 'The user did not allow this.' } }])
    expect(events.some((e) => e.event.type === 'approval_done' && e.event.requestId === pendingApproval.requestId && !e.event.allowed)).toBe(true)

    decisions.length = 0
    events.length = 0
    await chat.api.prompt(cwd, 'always-bash', [], roSession.id)
    await viWaitFor(() => (events.some((e) => e.sessionId === roSession.id && e.event.type === 'settled') ? true : undefined))
    expect(decisions).toEqual([
      { tool: 'bash-first', result: { block: true, reason: 'Tool "bash" is not available in read-only mode.' } },
      { tool: 'bash-second', result: { block: true, reason: 'Tool "bash" is not available in read-only mode.' } },
    ])
  })

  function createMultiModelMockBackend(initialAi: AiSettings) {
    let settings = initialAi
    const allModels: AgentModelInfo[] = [
      { provider: 'local', providerName: 'Local', id: 'alpha', name: 'Alpha', images: true },
      { provider: 'local', providerName: 'Local', id: 'beta', name: 'Beta', images: true },
      { provider: 'local', providerName: 'Local', id: 'gamma', name: 'Gamma', images: true },
    ]
    const enabledChatModels = () => allModels.filter((m) => !isChatModelDisabled(settings, m))
    const resolveForChat = (preferred?: { provider: string; id: string } | null): AgentModelInfo | null => {
      const enabled = enabledChatModels()
      const candidates = [preferred, settings.defaultModel]
      for (const ref of candidates) {
        if (!ref) continue
        const match = enabled.find((m) => m.provider === ref.provider && m.id === ref.id)
        if (match) return match
      }
      return enabled[0] ?? null
    }

    const backend: AiBackend = {
      listCatalogProviders: async () => [],
      listAvailableModels: async () => allModels,
      listChatModels: async () => enabledChatModels(),
      resolveModel: async (preferred) => {
        const candidates = [preferred, settings.defaultModel]
        for (const ref of candidates) {
          if (!ref) continue
          const match = allModels.find((m) => m.provider === ref.provider && m.id === ref.id)
          if (match) return match
        }
        return allModels[0] ?? null
      },
      complete: async () => ({ text: JSON.stringify({ sessionName: 'Mock Chat' }), model: allModels[0] }),
      runReadOnlyTask: async () => ({ text: '', model: allModels[0] }),
      syncSettings: async (next) => {
        settings = next
      },
      shutdown: () => undefined,
      createChatSession: async (sessionOpts) => {
        let currentModel = resolveForChat(sessionOpts.preferredModel)
        const listeners = new Set<(event: AgentChatSessionEvent) => void>()
        const emit = (event: AgentChatSessionEvent) => {
          for (const listener of listeners) listener(event)
        }
        return {
          get model() {
            return currentModel
          },
          get isStreaming() {
            return false
          },
          subscribe: (listener) => {
            listeners.add(listener)
            return () => listeners.delete(listener)
          },
          prepareAttachments: async () => ({ text: '', images: [], shown: [] }),
          prompt: async (message) => {
            emit({ type: 'text', delta: `Reply: ${message}` })
            emit({ type: 'message_end' })
            emit({ type: 'settled', aborted: false })
          },
          steer: async () => undefined,
          abort: async () => undefined,
          setModel: async (provider, id) => {
            const found = enabledChatModels().find((m) => m.provider === provider && m.id === id)
            if (!found) throw new Error(`Model unavailable: ${provider}/${id}`)
            currentModel = found
            return found
          },
          syncModel: async (preferred) => {
            if (currentModel && !isChatModelDisabled(settings, currentModel)) return
            currentModel = resolveForChat(preferred)
          },
          dispose: () => undefined,
        }
      },
    }
    return {
      backend,
      models: allModels,
      updateAi: (next: AiSettings) => {
        settings = next
      },
    }
  }

  it('tracks, resolves, and persists the last model used across sessions, cwds, and restarts', async () => {
    const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-last-model-'))
    const chats: ReturnType<typeof createAgentChatApi>[] = []
    cleanups.push(async () => {
      for (const c of chats) {
        c.shutdown()
        await c.flush()
      }
      await fs.rm(storageDir, { recursive: true, force: true })
    })

    const initialAi: AiSettings = {
      providers: [],
      defaultModel: { provider: 'local', id: 'alpha' },
      chatModel: 'last',
    }
    const mock = createMultiModelMockBackend(initialAi)
    const defaultModelEvents: Array<AgentModelInfo | null> = []

    const chat1 = createAgentChatApi({
      backend: mock.backend,
      initialSettings: initialAi,
      storageDir: () => storageDir,
      emitEvent: (name, payload) => {
        if (name === 'chat:defaultModel') {
          defaultModelEvents.push((payload as { model: AgentModelInfo | null }).model)
        }
      },
    })
    chats.push(chat1)

    const cwdA = '/tmp/repo-last-a'
    const cwdB = '/tmp/repo-last-b'

    // 1. With no prior usage, chatModel: 'last' falls back to defaultModel (alpha).
    const initialList = await chat1.api.list(cwdA)
    expect(initialList.defaultModel?.id).toBe('alpha')
    const draft1 = await chat1.api.create(cwdA)
    expect(draft1.model?.id).toBe('alpha')

    // 2. Prompting with beta records beta, emits chat:defaultModel, and carries across list/create/reset and another cwd.
    const betaSession = await chat1.api.create(cwdA, { provider: 'local', id: 'beta' })
    expect(betaSession.model?.id).toBe('beta')
    await chat1.api.prompt(cwdA, 'hello with beta', [], betaSession.id)
    expect(defaultModelEvents.at(-1)?.id).toBe('beta')

    expect((await chat1.api.list(cwdB)).defaultModel?.id).toBe('beta')
    expect((await chat1.api.create(cwdB)).model?.id).toBe('beta')
    expect((await chat1.api.reset(cwdA)).model?.id).toBe('beta')

    // 3. setModel updates last-used model to gamma and emits chat:defaultModel.
    await chat1.api.setModel(cwdA, 'local', 'gamma', betaSession.id)
    expect(defaultModelEvents.at(-1)?.id).toBe('gamma')
    expect((await chat1.api.list(cwdA)).defaultModel?.id).toBe('gamma')
    expect((await chat1.api.create(cwdA)).model?.id).toBe('gamma')

    // 4. Persists across restart even after deleting prior sessions.
    await chat1.api.delete(cwdA, betaSession.id)
    chat1.shutdown()
    await chat1.flush()

    const chat2 = createAgentChatApi({
      backend: mock.backend,
      initialSettings: initialAi,
      storageDir: () => storageDir,
      emitEvent: () => undefined,
    })
    chats.push(chat2)
    expect((await chat2.api.list(cwdA)).defaultModel?.id).toBe('gamma')
    expect((await chat2.api.create(cwdA)).model?.id).toBe('gamma')

    // 5. Fallback when last-used model (gamma) is disabled: falls back to defaultModel (alpha), not models[0] (unless alpha is disabled too -> beta).
    const gammaDisabled: AiSettings = { ...initialAi, defaultModel: { provider: 'local', id: 'beta' }, chatDisabledModels: ['local/gamma'] }
    mock.updateAi(gammaDisabled)
    await chat2.syncSettings(gammaDisabled)
    expect((await chat2.api.list(cwdA)).defaultModel?.id).toBe('beta')

    const gammaAndBetaDisabled: AiSettings = { ...gammaDisabled, chatDisabledModels: ['local/gamma', 'local/beta'] }
    mock.updateAi(gammaAndBetaDisabled)
    await chat2.syncSettings(gammaAndBetaDisabled)
    expect((await chat2.api.list(cwdA)).defaultModel?.id).toBe('alpha')
  })

  it('seeds last-used model from existing session history when state.json is absent, and tracks usage while on default', async () => {
    const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-last-seed-'))
    const chats: ReturnType<typeof createAgentChatApi>[] = []
    cleanups.push(async () => {
      for (const c of chats) {
        c.shutdown()
        await c.flush()
      }
      await fs.rm(storageDir, { recursive: true, force: true })
    })

    // Seed index.json without state.json (simulating upgrade from earlier version).
    await fs.writeFile(
      path.join(storageDir, 'index.json'),
      JSON.stringify([
        {
          id: 'old-session',
          cwd: '/tmp/repo-seed',
          title: 'Old',
          titleManual: false,
          createdAt: 100,
          updatedAt: 100,
          archived: false,
          unread: false,
          model: { provider: 'local', providerName: 'Local', id: 'alpha', name: 'Alpha', images: true },
          messageCount: 1,
        },
        {
          id: 'newer-session',
          cwd: '/tmp/repo-seed',
          title: 'Newer',
          titleManual: false,
          createdAt: 200,
          updatedAt: 200,
          archived: false,
          unread: false,
          model: { provider: 'local', providerName: 'Local', id: 'beta', name: 'Beta', images: true },
          messageCount: 1,
        },
      ]),
      'utf8',
    )

    const aiLast: AiSettings = {
      providers: [],
      defaultModel: { provider: 'local', id: 'alpha' },
      chatModel: 'last',
    }
    const mock1 = createMultiModelMockBackend(aiLast)
    const chat1 = createAgentChatApi({
      backend: mock1.backend,
      initialSettings: aiLast,
      storageDir: () => storageDir,
      emitEvent: () => undefined,
    })
    chats.push(chat1)
    expect((await chat1.api.list('/tmp/repo-seed')).defaultModel?.id).toBe('beta')
    chat1.shutdown()
    await chat1.flush()

    // Tracking while chatModel is null ("Same as default"): switching to 'last' uses the recently used model.
    const storageDir2 = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-last-track-'))
    cleanups.push(async () => fs.rm(storageDir2, { recursive: true, force: true }))
    const aiDefault: AiSettings = {
      providers: [],
      defaultModel: { provider: 'local', id: 'alpha' },
      chatModel: null,
    }
    const mock2 = createMultiModelMockBackend(aiDefault)
    const chat2 = createAgentChatApi({
      backend: mock2.backend,
      initialSettings: aiDefault,
      storageDir: () => storageDir2,
      emitEvent: () => undefined,
    })
    chats.push(chat2)

    const s = await chat2.api.create('/tmp/repo-track', { provider: 'local', id: 'gamma' })
    await chat2.api.prompt('/tmp/repo-track', 'prompt while on default', [], s.id)
    expect((await chat2.api.list('/tmp/repo-track')).defaultModel?.id).toBe('alpha')

    const switchedToLast: AiSettings = { ...aiDefault, chatModel: 'last' }
    mock2.updateAi(switchedToLast)
    await chat2.syncSettings(switchedToLast)
    expect((await chat2.api.list('/tmp/repo-track')).defaultModel?.id).toBe('gamma')
  })
})

describe('reasoning effort settings and agent chat integration', () => {
  it('normalizes, merges, and validates reasoningEffort and chatReasoningEffort settings including legacy "last"', () => {
    const legacyLast = normalizeAiSettings({
      providers: [],
      defaultModel: null,
      chatModel: null,
      reasoningEffort: 'high',
      chatReasoningEffort: 'last',
    })
    expect(legacyLast.reasoningEffort).toBe('high')
    expect(legacyLast.chatReasoningEffort).toBeUndefined()
    expect(effectiveAiReasoningEffort(legacyLast)).toBe('high')
    expect(effectiveChatReasoningEffort(legacyLast)).toBe('high')

    const explicit = normalizeAiSettings({
      providers: [],
      defaultModel: null,
      chatModel: null,
      reasoningEffort: 'low',
      chatReasoningEffort: 'xhigh',
    })
    expect(explicit.reasoningEffort).toBe('low')
    expect(explicit.chatReasoningEffort).toBe('xhigh')
    expect(effectiveAiReasoningEffort(explicit)).toBe('low')
    expect(effectiveChatReasoningEffort(explicit)).toBe('xhigh')

    const invalid = normalizeAiSettings({
      providers: [],
      defaultModel: null,
      chatModel: null,
      reasoningEffort: 'bogus',
      chatReasoningEffort: 'invalid',
    })
    expect(invalid.reasoningEffort).toBeUndefined()
    expect(invalid.chatReasoningEffort).toBeUndefined()
    expect(effectiveAiReasoningEffort(invalid)).toBe(DEFAULT_AI_REASONING_EFFORT)
    expect(effectiveChatReasoningEffort(invalid)).toBe(DEFAULT_AI_REASONING_EFFORT)
    expect(effectiveChatReasoningEffort(undefined)).toBe(DEFAULT_AI_REASONING_EFFORT)

    expect(validReasoningEffort('xhigh')).toBe('xhigh')
    expect(validReasoningEffort('unknown')).toBeUndefined()
    expect(validChatReasoningEffortSetting('')).toBeNull()
    expect(validChatReasoningEffortSetting('last')).toBeNull()
    expect(validChatReasoningEffortSetting('minimal')).toBe('minimal')

    const merged = mergeSettings(DEFAULT_SETTINGS, { ai: { reasoningEffort: 'low', chatReasoningEffort: 'max' } })
    expect(merged.ai.reasoningEffort).toBe('low')
    expect(merged.ai.chatReasoningEffort).toBe('max')

    const cleared = mergeSettings(merged, { ai: { chatReasoningEffort: null } })
    expect(cleared.ai.chatReasoningEffort).toBeUndefined()
    expect(effectiveChatReasoningEffort(cleared.ai)).toBe('low')
  })

  it('computes supported reasoning levels and clamps to closest supported level', () => {
    expect(supportedReasoningLevels(null)).toEqual(['off'])
    expect(supportedReasoningLevels({ reasoning: false })).toEqual(['off'])
    expect(supportedReasoningLevels({ reasoning: true })).toEqual(['off', 'minimal', 'low', 'medium', 'high'])
    expect(
      supportedReasoningLevels({
        reasoning: true,
        thinkingLevelMap: { off: null, xhigh: 'xhigh', max: 'max' },
      }),
    ).toEqual(['minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

    expect(modelReasoningLevels({ reasoning: false })).toEqual(['off'])
    expect(modelReasoningLevels({ reasoning: true, reasoningLevels: ['high', 'low'] })).toEqual(['low', 'high'])

    expect(clampReasoningEffort('max', ['off', 'minimal', 'low', 'medium', 'high'])).toBe('high')
    expect(clampReasoningEffort('off', ['minimal', 'low', 'medium', 'high'])).toBe('minimal')
    expect(clampReasoningEffort('low', ['high'])).toBe('high')
  })

  it('syncs profile-level chatReasoningEffort to idle and streaming sessions, clamps without overwriting, and tolerates legacy storage', async () => {
    const cleanups: Array<() => Promise<void>> = []
    try {
      const recorded: Array<{ model: unknown; reasoningEffort: unknown; prompt: string }> = []
      let holdSlowStream = false
      let slowStreamStartedResolve: (() => void) | null = null
      const slowGate: { release: (() => void) | null } = { release: null }
      const server = createServer((req, res) => {
        let body = ''
        req.on('data', (chunk) => (body += chunk))
        req.on('end', () => {
          const parsed = JSON.parse(body || '{}') as {
            model?: unknown
            reasoning_effort?: unknown
            messages?: Array<{ role?: string; content?: unknown }>
          }
          const sys = String(parsed.messages?.[0]?.content ?? '')
          if (sys.includes('You name coding agent sessions')) {
            res.writeHead(200, { 'content-type': 'text/event-stream' })
            res.end(
              `data: ${JSON.stringify({ id: 't', object: 'chat.completion.chunk', created: 0, model: 'thinker', choices: [{ index: 0, delta: { role: 'assistant', content: '{"sessionName":"Test"}' }, finish_reason: null }] })}\n\n` +
                `data: ${JSON.stringify({ id: 't', object: 'chat.completion.chunk', created: 0, model: 'thinker', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n` +
                'data: [DONE]\n\n',
            )
            return
          }
          const lastUser = [...(parsed.messages ?? [])].reverse().find((m) => m.role === 'user')
          const rawContent = lastUser?.content
          const promptText = Array.isArray(rawContent)
            ? rawContent.map((part) => (part && typeof part === 'object' && 'text' in part ? String((part as { text?: unknown }).text ?? '') : '')).join('')
            : String(rawContent ?? '')
          recorded.push({ model: parsed.model, reasoningEffort: parsed.reasoning_effort, prompt: promptText })
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          if (holdSlowStream && promptText.includes('SLOW_STREAM')) {
            res.write(
              `data: ${JSON.stringify({ id: 's', object: 'chat.completion.chunk', created: 0, model: 'thinker', choices: [{ index: 0, delta: { role: 'assistant', content: 'Working' }, finish_reason: null }] })}\n\n`,
            )
            slowStreamStartedResolve?.()
            slowGate.release = () => {
              res.end(
                `data: ${JSON.stringify({ id: 's', object: 'chat.completion.chunk', created: 0, model: 'thinker', choices: [{ index: 0, delta: { content: ' done.' }, finish_reason: 'stop' }] })}\n\n` +
                  'data: [DONE]\n\n',
              )
            }
            return
          }
          res.end(
            `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'thinker', choices: [{ index: 0, delta: { role: 'assistant', content: 'Answer' }, finish_reason: null }] })}\n\n` +
              `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'thinker', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n` +
              'data: [DONE]\n\n',
          )
        })
      })
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
      const { port } = server.address() as { port: number }
      const url = `http://127.0.0.1:${port}/v1`

      const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-effort-pi-'))
      const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-effort-store-'))
      const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-effort-repo-'))
      cleanups.push(() => fs.rm(agentDir, { recursive: true, force: true }))
      cleanups.push(() => fs.rm(storageDir, { recursive: true, force: true }))
      cleanups.push(() => fs.rm(repoDir, { recursive: true, force: true }))

      // Seed legacy state.json and index.json with retired reasoning fields to confirm backwards-compatible loading.
      await fs.writeFile(
        path.join(storageDir, 'state.json'),
        JSON.stringify({ lastModel: { provider: 'local', id: 'thinker' }, lastReasoningEffort: 'max' }),
        'utf8',
      )
      await fs.writeFile(
        path.join(storageDir, 'index.json'),
        JSON.stringify([
          {
            id: 'legacy-session',
            cwd: repoDir,
            title: 'Legacy',
            titleManual: false,
            createdAt: 1,
            updatedAt: 2,
            archived: false,
            unread: false,
            model: { provider: 'local', id: 'thinker', name: 'Thinker', images: false, reasoning: true },
            reasoningEffort: 'max',
            messageCount: 1,
          },
        ]),
        'utf8',
      )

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
            models: [
              { id: 'thinker', name: 'Thinker', reasoning: true },
              { id: 'plain', name: 'Plain', reasoning: false },
            ],
          },
        ],
        defaultModel: { provider: 'local', id: 'thinker' },
        chatModel: null,
        reasoningEffort: 'low',
        chatReasoningEffort: 'high',
      }

      const backend = createPiBackend({ agentDir: () => agentDir, initialSettings: baseAi })
      let settledCount = 0
      const chat1 = createAgentChatApi({
        backend,
        initialSettings: baseAi,
        storageDir: () => storageDir,
        emitEvent: (name, payload) => {
          if (name === 'chat:event' && (payload as { event: AgentChatEvent }).event.type === 'settled') {
            settledCount++
          }
        },
      })
      cleanups.push(async () => {
        chat1.shutdown()
        await chat1.flush()
      })

      // 1. Legacy index/state load cleanly; new draft and hydrated legacy session both use profile chatReasoningEffort ('high').
      const listed = await chat1.api.list(repoDir)
      expect(listed.sessions.map((s) => s.id)).toEqual(['legacy-session'])
      expect('reasoningEffort' in listed.sessions[0]!).toBe(false)
      expect('defaultReasoningEffort' in listed).toBe(false)

      const draft = await chat1.api.create(repoDir)
      await chat1.api.prompt(repoDir, 'First turn', [], draft.id)
      await viWaitFor(() => (settledCount >= 1 && recorded.length >= 1 ? true : undefined))
      expect(recorded[0]).toMatchObject({ model: 'thinker', reasoningEffort: 'high' })

      // 2. Switching to a non-reasoning model clamps to omitted reasoning_effort; switching back restores 'high'.
      await chat1.api.setModel(repoDir, 'local', 'plain', draft.id)
      await chat1.api.prompt(repoDir, 'Plain turn', [], draft.id)
      await viWaitFor(() => (settledCount >= 2 && recorded.length >= 2 ? true : undefined))
      expect(recorded[1]).toMatchObject({ model: 'plain', reasoningEffort: undefined })

      await chat1.api.setModel(repoDir, 'local', 'thinker', draft.id)
      await chat1.api.prompt(repoDir, 'Back to thinker', [], draft.id)
      await viWaitFor(() => (settledCount >= 3 && recorded.length >= 3 ? true : undefined))
      expect(recorded[2]).toMatchObject({ model: 'thinker', reasoningEffort: 'high' })

      // 3. Idle syncSettings updates both idle draft and idle committed live sessions immediately.
      const idleDraft = await chat1.api.create(repoDir)
      const lowAi: AiSettings = { ...baseAi, chatReasoningEffort: 'low' }
      await backend.syncSettings(lowAi)
      await chat1.syncSettings(lowAi)

      await chat1.api.prompt(repoDir, 'Committed after sync', [], draft.id)
      await viWaitFor(() => (settledCount >= 4 && recorded.length >= 4 ? true : undefined))
      expect(recorded[3]).toMatchObject({ model: 'thinker', reasoningEffort: 'low' })

      await chat1.api.prompt(repoDir, 'Idle draft after sync', [], idleDraft.id)
      await viWaitFor(() => (settledCount >= 5 && recorded.length >= 5 ? true : undefined))
      expect(recorded[4]).toMatchObject({ model: 'thinker', reasoningEffort: 'low' })

      // 4. Mid-stream syncSettings defers applying the updated effort until settlement / next turn.
      holdSlowStream = true
      const slowStarted = new Promise<void>((resolve) => {
        slowStreamStartedResolve = resolve
      })
      await chat1.api.prompt(repoDir, 'SLOW_STREAM turn', [], draft.id)
      await slowStarted
      expect(recorded[5]).toMatchObject({ model: 'thinker', reasoningEffort: 'low' })

      const minimalAi: AiSettings = { ...baseAi, chatReasoningEffort: 'minimal' }
      await backend.syncSettings(minimalAi)
      await chat1.syncSettings(minimalAi)

      // Release slow turn and confirm the next turn picks up 'minimal'.
      holdSlowStream = false
      slowGate.release?.()
      await viWaitFor(() => (settledCount >= 6 ? true : undefined))

      await chat1.api.prompt(repoDir, 'After slow turn', [], draft.id)
      await viWaitFor(() => (settledCount >= 7 && recorded.length >= 7 ? true : undefined))
      expect(recorded[6]).toMatchObject({ model: 'thinker', reasoningEffort: 'minimal' })

      // 5. Forked sessions and restarted sessions use the profile's current setting ('minimal').
      const forked = await chat1.api.fork(repoDir, draft.id)
      await chat1.api.prompt(repoDir, 'Forked turn', [], forked.id)
      await viWaitFor(() => (settledCount >= 8 && recorded.length >= 8 ? true : undefined))
      expect(recorded[7]).toMatchObject({ model: 'thinker', reasoningEffort: 'minimal' })

      chat1.shutdown()
      await chat1.flush()

      // Persisted index.json and state.json no longer write retired reasoning fields.
      const savedIndex = JSON.parse(await fs.readFile(path.join(storageDir, 'index.json'), 'utf8')) as Array<Record<string, unknown>>
      expect(savedIndex.every((entry) => !('reasoningEffort' in entry))).toBe(true)
      const savedState = JSON.parse(await fs.readFile(path.join(storageDir, 'state.json'), 'utf8')) as Record<string, unknown>
      expect('lastReasoningEffort' in savedState).toBe(false)

      // Reopening after restart uses the active profile's effectiveChatReasoningEffort ('minimal').
      const backend2 = createPiBackend({ agentDir: () => agentDir, initialSettings: minimalAi })
      let settled2 = 0
      const chat2 = createAgentChatApi({
        backend: backend2,
        initialSettings: minimalAi,
        storageDir: () => storageDir,
        emitEvent: (name, payload) => {
          if (name === 'chat:event' && (payload as { event: AgentChatEvent }).event.type === 'settled') {
            settled2++
          }
        },
      })
      cleanups.push(async () => {
        chat2.shutdown()
        await chat2.flush()
      })

      await chat2.api.open(repoDir, draft.id)
      await chat2.api.prompt(repoDir, 'After restart', [], draft.id)
      await viWaitFor(() => (settled2 >= 1 && recorded.length >= 9 ? true : undefined))
      expect(recorded[8]).toMatchObject({ model: 'thinker', reasoningEffort: 'minimal' })
    } finally {
      for (const cleanup of cleanups.reverse()) await cleanup()
    }
  })

  it('syncs Windows shell tool on idle sessions, defers mid-stream, preserves readonly, resumes old bash sessions, and isolates approvals', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-shell-repo-'))
    const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-shell-agent-'))
    const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-shell-store-'))
    const cleanups: Array<() => Promise<void> | void> = [
      () => fs.rm(repoDir, { recursive: true, force: true }),
      () => fs.rm(agentDir, { recursive: true, force: true }),
      () => fs.rm(storageDir, { recursive: true, force: true }),
    ]

    const recorded: Array<{ tools: string[]; content: string }> = []
    let holdSlow = false
    const slowGate: { release: (() => void) | null } = { release: null }
    let slowStartedResolve: (() => void) | null = null

    const server = createServer((req, res) => {
      let raw = ''
      req.on('data', (chunk) => (raw += chunk))
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as {
          messages?: Array<{ role?: string; content?: unknown }>
          tools?: Array<{ function?: { name?: string }; name?: string }>
        }
        const sys = body.messages?.[0]?.role === 'system' && typeof body.messages[0].content === 'string' ? body.messages[0].content : ''
        if (sys.includes('You name coding agent sessions')) {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.end(
            [
              `data: ${JSON.stringify({ id: 'n1', object: 'chat.completion.chunk', created: 0, model: 'stand-in', choices: [{ index: 0, delta: { role: 'assistant', content: '{"sessionName":"Shell test"}' }, finish_reason: null }] })}\n\n`,
              `data: ${JSON.stringify({ id: 'n2', object: 'chat.completion.chunk', created: 0, model: 'stand-in', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
              'data: [DONE]\n\n',
            ].join(''),
          )
          return
        }
        const tools = (body.tools ?? [])
          .map((t) => t.function?.name ?? t.name)
          .filter((n): n is string => typeof n === 'string')
          .sort()
        const userText = JSON.stringify(body.messages?.at(-1)?.content ?? '')
        recorded.push({ tools, content: userText })

        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const finish = () => {
          res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 0, model: 'stand-in', choices: [{ index: 0, delta: { role: 'assistant', content: 'Done.' }, finish_reason: null }] })}\n\n`)
          res.write(`data: ${JSON.stringify({ id: 'c2', object: 'chat.completion.chunk', created: 0, model: 'stand-in', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
          res.end('data: [DONE]\n\n')
        }
        if (holdSlow && userText.includes('SLOW_SHELL')) {
          slowStartedResolve?.()
          slowGate.release = finish
        } else {
          finish()
        }
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
    const { port } = server.address() as { port: number }
    const url = `http://127.0.0.1:${port}/v1`

    // Seed an older persisted session with historical bash tool call entries.
    await fs.mkdir(path.join(storageDir, 'transcripts'), { recursive: true })
    await fs.writeFile(
      path.join(storageDir, 'index.json'),
      JSON.stringify([
        {
          id: 'old-bash-session',
          cwd: repoDir,
          title: 'Old Bash Session',
          titleManual: true,
          createdAt: 1000,
          updatedAt: 2000,
          archived: false,
          unread: false,
          model: { provider: 'local', id: 'stand-in', providerName: 'Local', name: 'Stand-in', images: false },
          messageCount: 2,
        },
      ]),
    )
    await fs.writeFile(
      path.join(storageDir, 'transcripts', 'old-bash-session.json'),
      JSON.stringify({
        items: [
          { kind: 'user', text: 'Run bash' },
          { kind: 'tool', id: 't-old', name: 'bash', summary: 'echo hi', status: 'done', output: 'hi' },
        ],
        busy: false,
      }),
    )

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

    try {
      const backend = createPiBackend({ agentDir: () => agentDir, initialSettings: baseAi, platform: 'win32' })
      let settledCount = 0
      const chat = createAgentChatApi({
        backend,
        initialSettings: baseAi,
        initialAccess: 'full',
        storageDir: () => storageDir,
        platform: 'win32',
        emitEvent: (name, payload) => {
          if (name === 'chat:event' && (payload as { event: AgentChatEvent }).event.type === 'settled') {
            settledCount++
          }
        },
      })
      cleanups.push(async () => {
        chat.shutdown()
        await chat.flush()
      })

      // 1. Default win32 session uses powershell.
      const draft = await chat.api.create(repoDir)
      await chat.api.prompt(repoDir, 'Turn 1', [], draft.id)
      await viWaitFor(() => (settledCount >= 1 ? true : undefined))
      expect(recorded[0]!.tools).toEqual(['edit', 'powershell', 'read', 'write'])

      // 2. Idle syncSettings switches live session to bash immediately.
      const bashAi: AiSettings = { ...baseAi, windowsShellTool: 'bash' }
      await backend.syncSettings(bashAi)
      await chat.syncSettings(bashAi)
      await chat.api.prompt(repoDir, 'Turn 2', [], draft.id)
      await viWaitFor(() => (settledCount >= 2 ? true : undefined))
      expect(recorded[1]!.tools).toEqual(['bash', 'edit', 'read', 'write'])

      // 3. Mid-stream syncSettings defers switching back to powershell until settlement.
      holdSlow = true
      const slowStarted = new Promise<void>((resolve) => {
        slowStartedResolve = resolve
      })
      await chat.api.prompt(repoDir, 'SLOW_SHELL turn', [], draft.id)
      await slowStarted
      expect(recorded[2]!.tools).toEqual(['bash', 'edit', 'read', 'write'])

      const psAi: AiSettings = { ...baseAi, windowsShellTool: 'powershell' }
      await backend.syncSettings(psAi)
      await chat.syncSettings(psAi)

      holdSlow = false
      slowGate.release?.()
      await viWaitFor(() => (settledCount >= 3 ? true : undefined))
      await chat.api.prompt(repoDir, 'After slow', [], draft.id)
      await viWaitFor(() => (settledCount >= 4 ? true : undefined))
      expect(recorded[3]!.tools).toEqual(['edit', 'powershell', 'read', 'write'])

      // 4. Switching shell tool while in readonly mode never enables shell tools.
      chat.setAccess('readonly')
      await backend.syncSettings(bashAi)
      await chat.syncSettings(bashAi)
      await chat.api.prompt(repoDir, 'Readonly turn', [], draft.id)
      await viWaitFor(() => (settledCount >= 5 ? true : undefined))
      expect(recorded[4]!.tools).toEqual(['find', 'git', 'grep', 'ls', 'read'])

      chat.setAccess('full')
      await chat.api.prompt(repoDir, 'Back to full', [], draft.id)
      await viWaitFor(() => (settledCount >= 6 ? true : undefined))
      expect(recorded[5]!.tools).toEqual(['bash', 'edit', 'read', 'write'])

      // 5. Resuming old bash session under powershell activates powershell while keeping prior transcript intact.
      await backend.syncSettings(psAi)
      await chat.syncSettings(psAi)
      const resumed = await chat.api.open(repoDir, 'old-bash-session')
      expect(resumed.transcript.items.some((item) => item.kind === 'tool' && item.name === 'bash')).toBe(true)
      await chat.api.prompt(repoDir, 'Continue old session', [], 'old-bash-session')
      await viWaitFor(() => (settledCount >= 7 ? true : undefined))
      expect(recorded[6]!.tools).toEqual(['edit', 'powershell', 'read', 'write'])

      // 6. Approval isolation: always allowing 'bash' does not auto-approve 'powershell'.
      const approvalsSeen: Array<{ tool: string; requestId: string }> = []
      let fakeBeforeToolCall: ((call: { toolCallId: string; toolName: string; input: unknown }) => Promise<{ block: true; reason: string } | undefined>) | null = null
      const approvalBackend: AiBackend = {
        listCatalogProviders: async () => [],
        listAvailableModels: async () => [],
        listChatModels: async () => [],
        resolveModel: async () => null,
        complete: async () => {
          throw new Error('unused')
        },
        runReadOnlyTask: async () => {
          throw new Error('unused')
        },
        syncSettings: async () => undefined,
        shutdown: () => undefined,
        createChatSession: async (opts) => {
          fakeBeforeToolCall = opts.beforeToolCall
          return {
            model: null,
            isStreaming: false,
            subscribe: () => () => undefined,
            prepareAttachments: async () => ({ text: '', images: [], shown: [] }),
            prompt: async () => undefined,
            steer: async () => undefined,
            abort: async () => undefined,
            setModel: async () => {
              throw new Error('unused')
            },
            syncModel: async () => undefined,
            dispose: () => undefined,
          }
        },
      }
      const approvalChat = createAgentChatApi({
        backend: approvalBackend,
        initialAccess: 'ask',
        emitEvent: (name, payload) => {
          if (name === 'chat:event') {
            const ev = (payload as { event: AgentChatEvent }).event
            if (ev.type === 'approval') {
              approvalsSeen.push({ tool: ev.tool, requestId: ev.requestId })
              void approvalChat.api.answer(ev.requestId, 'always')
            }
          }
        },
      })
      cleanups.push(() => approvalChat.shutdown())
      await approvalChat.api.create(repoDir)
      expect(await fakeBeforeToolCall!({ toolCallId: 'b1', toolName: 'bash', input: { command: 'echo 1' } })).toBeUndefined()
      expect(await fakeBeforeToolCall!({ toolCallId: 'b2', toolName: 'bash', input: { command: 'echo 2' } })).toBeUndefined()
      expect(await fakeBeforeToolCall!({ toolCallId: 'p1', toolName: 'powershell', input: { command: 'echo 3' } })).toBeUndefined()
      expect(approvalsSeen.map((a) => a.tool)).toEqual(['bash', 'powershell'])
    } finally {
      for (const cleanup of cleanups.reverse()) await cleanup()
    }
  })

  it('supports per-custom-model xhigh/max, clamps without clobbering chatReasoningEffort, refreshes live, and upgrades legacy index metadata', async () => {
    const cleanups: Array<() => Promise<void> | void> = []
    try {
      const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-ext-repo-'))
      const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-ext-agent-'))
      const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-ext-store-'))
      cleanups.push(
        () => fs.rm(repoDir, { recursive: true, force: true }),
        () => fs.rm(agentDir, { recursive: true, force: true }),
        () => fs.rm(storageDir, { recursive: true, force: true }),
      )

      const recorded: Array<{ model: unknown; reasoningEffort: unknown }> = []
      const server = createServer((req, res) => {
        let raw = ''
        req.on('data', (chunk) => (raw += chunk))
        req.on('end', () => {
          const parsed = JSON.parse(raw || '{}') as {
            model?: unknown
            reasoning_effort?: unknown
            messages?: Array<{ role?: string; content?: unknown }>
          }
          const sys = String(parsed.messages?.[0]?.content ?? '')
          if (sys.includes('You name coding agent sessions')) {
            res.writeHead(200, { 'content-type': 'text/event-stream' })
            res.end(
              [
                `data: ${JSON.stringify({ id: 't1', object: 'chat.completion.chunk', created: 0, model: 'test', choices: [{ index: 0, delta: { role: 'assistant', content: '{"sessionName":"Ext"}' }, finish_reason: null }] })}\n\n`,
                `data: ${JSON.stringify({ id: 't1', object: 'chat.completion.chunk', created: 0, model: 'test', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
                'data: [DONE]\n\n',
              ].join(''),
            )
            return
          }
          recorded.push({ model: parsed.model, reasoningEffort: parsed.reasoning_effort })
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.end(
            [
              `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 0, model: 'test', choices: [{ index: 0, delta: { role: 'assistant', content: 'Done' }, finish_reason: null }] })}\n\n`,
              `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 0, model: 'test', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
              'data: [DONE]\n\n',
            ].join(''),
          )
        })
      })
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
      const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`

      const makeAi = (extEnabled: boolean, chatReasoningEffort: 'xhigh' | 'max' = 'max'): AiSettings => ({
        providers: [
          {
            id: 'local',
            name: 'Local',
            kind: 'custom',
            enabled: true,
            api: 'openai-completions',
            baseUrl,
            apiKey: '',
            models: [
              {
                id: 'ext-model',
                name: 'Extended',
                reasoning: true,
                ...(extEnabled ? { reasoningLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] } : {}),
              },
              { id: 'cap-high', name: 'Cap High', reasoning: true },
            ],
          },
        ],
        defaultModel: { provider: 'local', id: 'ext-model' },
        chatModel: null,
        reasoningEffort: 'low',
        chatReasoningEffort,
      })

      let settled = 0
      const initialAi = makeAi(true, 'max')
      const backend = createPiBackend({ agentDir: () => agentDir, initialSettings: initialAi })
      const chat = createAgentChatApi({
        backend,
        initialSettings: initialAi,
        storageDir: () => storageDir,
        emitEvent: (name, payload) => {
          if (name === 'chat:event' && (payload as { event: AgentChatEvent }).event.type === 'settled') settled++
        },
      })
      cleanups.push(async () => {
        chat.shutdown()
        await chat.flush()
      })

      const opened = await chat.api.open(repoDir)
      expect(opened.model?.reasoningLevels).toEqual(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

      // Sends max on the wire when enabled.
      await chat.api.prompt(repoDir, 'Turn max', [], opened.id)
      await viWaitFor(() => (settled >= 1 && recorded.length >= 1 ? true : undefined))
      expect(recorded[0]).toEqual({ model: 'ext-model', reasoningEffort: 'max' })

      // Switching to a reasoning-only model clamps to high without overwriting chatReasoningEffort; switching back restores max.
      await chat.api.setModel(repoDir, 'local', 'cap-high', opened.id)
      await chat.api.prompt(repoDir, 'Turn capped', [], opened.id)
      await viWaitFor(() => (settled >= 2 && recorded.length >= 2 ? true : undefined))
      expect(recorded[1]).toEqual({ model: 'cap-high', reasoningEffort: 'high' })

      await chat.api.setModel(repoDir, 'local', 'ext-model', opened.id)
      await chat.api.prompt(repoDir, 'Turn restored', [], opened.id)
      await viWaitFor(() => (settled >= 3 && recorded.length >= 3 ? true : undefined))
      expect(recorded[2]).toEqual({ model: 'ext-model', reasoningEffort: 'max' })

      // Live syncSettings disabling xhigh/max clamps open session to high; re-enabling restores max without restart.
      const disabledAi = makeAi(false, 'max')
      await backend.syncSettings(disabledAi)
      await chat.syncSettings(disabledAi)
      const afterDisable = await chat.api.open(repoDir, opened.id)
      expect(afterDisable.model?.reasoningLevels).toEqual(['off', 'minimal', 'low', 'medium', 'high'])
      await chat.api.prompt(repoDir, 'Turn after disable', [], opened.id)
      await viWaitFor(() => (settled >= 4 && recorded.length >= 4 ? true : undefined))
      expect(recorded[3]).toEqual({ model: 'ext-model', reasoningEffort: 'high' })

      const reenabledAi = makeAi(true, 'xhigh')
      await backend.syncSettings(reenabledAi)
      await chat.syncSettings(reenabledAi)
      const afterReenable = await chat.api.open(repoDir, opened.id)
      expect(afterReenable.model?.reasoningLevels).toEqual(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
      await chat.api.prompt(repoDir, 'Turn after reenable', [], opened.id)
      await viWaitFor(() => (settled >= 5 && recorded.length >= 5 ? true : undefined))
      expect(recorded[4]).toEqual({ model: 'ext-model', reasoningEffort: 'xhigh' })

      chat.shutdown()
      await chat.flush()

      // Simulate legacy persisted session metadata lacking xhigh/max in chat-sessions/index.json.
      const indexFile = path.join(storageDir, 'index.json')
      const legacyIndex = JSON.parse(await fs.readFile(indexFile, 'utf8')) as Array<{ model?: AgentModelInfo | null }>
      legacyIndex[0]!.model = {
        provider: 'local',
        id: 'ext-model',
        name: 'Extended',
        images: false,
        reasoning: true,
        reasoningLevels: ['off', 'minimal', 'low', 'medium', 'high'],
      }
      await fs.writeFile(indexFile, JSON.stringify(legacyIndex, null, 2))

      const backend2 = createPiBackend({ agentDir: () => agentDir, initialSettings: reenabledAi })
      const chat2 = createAgentChatApi({
        backend: backend2,
        initialSettings: reenabledAi,
        storageDir: () => storageDir,
      })
      cleanups.push(async () => {
        chat2.shutdown()
        await chat2.flush()
      })
      const reopened = await chat2.api.open(repoDir, opened.id)
      expect(reopened.model?.reasoningLevels).toEqual(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
    } finally {
      for (const cleanup of cleanups.reverse()) await cleanup()
    }
  })
})

describe('describeChatCheckout and detached filtering', () => {
  it('formats branch, checkout kind, detached HEAD, and full path tooltip', () => {
    expect(
      describeChatCheckout({
        path: '/Users/dev/opengit',
        isLinkedWorktree: false,
        head: { type: 'branch', name: 'develop' },
      }),
    ).toEqual({
      branchLabel: 'develop',
      kind: 'main',
      kindLabel: 'main checkout',
      path: '/Users/dev/opengit',
      tooltip: 'Main checkout · develop\n/Users/dev/opengit',
    })

    expect(
      describeChatCheckout({
        path: '/Users/dev/opengit.worktrees/fix-styling',
        isLinkedWorktree: true,
        head: { type: 'branch', name: 'fix/styling-cleanup' },
      }),
    ).toEqual({
      branchLabel: 'fix/styling-cleanup',
      kind: 'worktree',
      kindLabel: 'worktree',
      path: '/Users/dev/opengit.worktrees/fix-styling',
      tooltip: 'Linked worktree · fix/styling-cleanup\n/Users/dev/opengit.worktrees/fix-styling',
    })

    expect(
      describeChatCheckout({
        path: '/Users/dev/opengit-detached',
        isLinkedWorktree: true,
        head: { type: 'detached', sha: '1234567890abcdef' },
      }).branchLabel,
    ).toBe('HEAD (1234567)')
  })

  it('matches detached sessions by original branch or worktree name when filtering', () => {
    const sessions: AgentSessionSummary[] = [
      {
        id: 's1',
        cwd: '/repo',
        title: 'API audit',
        titleManual: false,
        createdAt: 1,
        updatedAt: 2,
        archived: true,
        unread: false,
        busy: false,
        waitingApproval: false,
        model: null,
        messageCount: 1,
        detached: {
          cwd: '/repo-wt-auth',
          branch: 'feat/oauth-refresh',
          worktreeName: 'repo-wt-auth',
          detachedAt: 3,
        },
      },
    ]

    expect(filterChatSessions(sessions, { filter: 'active' })).toEqual([])
    expect(filterChatSessions(sessions, { filter: 'archived', query: 'oauth-refresh' }).map((s) => s.id)).toEqual(['s1'])
    expect(filterChatSessions(sessions, { filter: 'all', query: 'wt-auth' }).map((s) => s.id)).toEqual(['s1'])
  })
})

async function viWaitFor<T>(check: () => Promise<T | undefined> | T | undefined, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const val = await check()
    if (val !== undefined) return val
    if (Date.now() > deadline) throw new Error('Timed out waiting in unit test')
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}
