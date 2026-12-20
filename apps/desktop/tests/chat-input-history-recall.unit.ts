import { describe, expect, it } from 'vitest'
import type { AgentTranscript } from '../src/shared/agentChat'
import {
  canTriggerMessageRecall,
  evaluateRecallKeyDown,
  extractSentMessageHistory,
  MESSAGE_HISTORY_RECALL_LIMIT,
  sameStringList,
  stepRecallIndex,
} from '../src/renderer/src/components/chat/messageHistoryRecall'

function makeTranscript(
  items: AgentTranscript['items'],
  queued?: AgentTranscript['queued'],
): AgentTranscript {
  return {
    items,
    ...(queued ? { queued } : {}),
    busy: false,
  }
}

describe('extractSentMessageHistory', () => {
  it('returns an empty list for null, undefined, or empty transcripts', () => {
    expect(extractSentMessageHistory(null)).toEqual([])
    expect(extractSentMessageHistory(undefined)).toEqual([])
    expect(extractSentMessageHistory(makeTranscript([]))).toEqual([])
  })

  it('includes only user-sent messages and excludes assistant, tool, approval, notice, bot, and system origins', () => {
    const transcript = makeTranscript([
      { kind: 'user', text: 'first prompt' },
      { kind: 'assistant', text: 'bot reply', thinking: '', streaming: false },
      { kind: 'tool', id: 't1', name: 'read', summary: 'README.md', status: 'done', output: 'ok' },
      { kind: 'approval', requestId: 'a1', tool: 'bash', summary: 'ls', answer: 'allowed' },
      { kind: 'notice', text: 'info notice', tone: 'info' },
      { kind: 'user', text: 'explicit user origin', origin: { kind: 'user' } },
      { kind: 'user', text: 'from sibling bot', origin: { kind: 'bot', botId: 'bot-2', botName: 'Helper' } },
      { kind: 'user', text: 'system prompt', origin: { kind: 'system', label: 'Cron' } },
      { kind: 'user', text: 'latest prompt' },
    ])

    expect(extractSentMessageHistory(transcript)).toEqual([
      'latest prompt',
      'explicit user origin',
      'first prompt',
    ])
  })

  it('trims whitespace, drops blank messages, and collapses consecutive duplicates while keeping non-consecutive duplicates', () => {
    const transcript = makeTranscript([
      { kind: 'user', text: '   ' },
      { kind: 'user', text: '  alpha  ' },
      { kind: 'user', text: 'alpha' },
      { kind: 'user', text: '\n alpha \t' },
      { kind: 'user', text: 'beta' },
      { kind: 'user', text: '' },
      { kind: 'user', text: 'alpha' },
      { kind: 'user', text: 'alpha  ' },
    ])

    expect(extractSentMessageHistory(transcript)).toEqual(['alpha', 'beta', 'alpha'])
  })

  it('collapses duplicates before applying the 50-message cap and retains the 50 most recent entries', () => {
    expect(MESSAGE_HISTORY_RECALL_LIMIT).toBe(50)
    const items: AgentTranscript['items'] = []
    for (let i = 1; i <= 60; i++) {
      items.push({ kind: 'user', text: `msg ${i}` })
      items.push({ kind: 'user', text: `  msg ${i}  ` })
    }
    const history = extractSentMessageHistory(makeTranscript(items))
    expect(history).toHaveLength(50)
    expect(history[0]).toBe('msg 60')
    expect(history[49]).toBe('msg 11')
  })

  it('returns an empty list when limit is non-positive', () => {
    const transcript = makeTranscript([{ kind: 'user', text: 'hello' }])
    expect(extractSentMessageHistory(transcript, { limit: 0 })).toEqual([])
    expect(extractSentMessageHistory(transcript, { limit: -5 })).toEqual([])
  })

  it('optionally includes queued messages when includeQueued is true', () => {
    const transcript = makeTranscript(
      [
        { kind: 'user', text: 'first' },
        { kind: 'user', text: 'second' },
      ],
      [
        { id: 'q1', text: '  second  ' },
        { id: 'q2', text: 'third queued' },
        { id: 'q3', text: '   ' },
      ],
    )

    expect(extractSentMessageHistory(transcript, { includeQueued: false })).toEqual(['second', 'first'])
    expect(extractSentMessageHistory(transcript, { includeQueued: true })).toEqual([
      'third queued',
      'second',
      'first',
    ])
  })
})

describe('sameStringList', () => {
  it('compares arrays structurally', () => {
    const shared = ['a', 'b']
    expect(sameStringList(shared, shared)).toBe(true)
    expect(sameStringList(['a', 'b'], ['a', 'b'])).toBe(true)
    expect(sameStringList(['a', 'b'], ['a', 'c'])).toBe(false)
    expect(sameStringList(['a'], ['a', 'b'])).toBe(false)
  })
})

describe('canTriggerMessageRecall', () => {
  it('allows only enabled empty or whitespace-only values', () => {
    expect(canTriggerMessageRecall('')).toBe(true)
    expect(canTriggerMessageRecall('   \n\t  ')).toBe(true)
    expect(canTriggerMessageRecall('draft')).toBe(false)
    expect(canTriggerMessageRecall(' a ')).toBe(false)
    expect(canTriggerMessageRecall('', true)).toBe(false)
  })
})

describe('stepRecallIndex', () => {
  it('returns null when history is empty', () => {
    expect(stepRecallIndex(null, 0, 'up')).toBeNull()
    expect(stepRecallIndex(0, 0, 'down')).toBeNull()
  })

  it('wraps properly for a single-entry history', () => {
    expect(stepRecallIndex(null, 1, 'up')).toBe(0)
    expect(stepRecallIndex(0, 1, 'up')).toBe(0)
    expect(stepRecallIndex(0, 1, 'down')).toBeNull()
    expect(stepRecallIndex(null, 1, 'down')).toBe(0)
  })

  it('walks older on ArrowUp, newer on ArrowDown, and wraps at both ends', () => {
    expect(stepRecallIndex(null, 3, 'up')).toBe(0)
    expect(stepRecallIndex(0, 3, 'up')).toBe(1)
    expect(stepRecallIndex(1, 3, 'up')).toBe(2)
    expect(stepRecallIndex(2, 3, 'up')).toBe(0)

    expect(stepRecallIndex(2, 3, 'down')).toBe(1)
    expect(stepRecallIndex(1, 3, 'down')).toBe(0)
    expect(stepRecallIndex(0, 3, 'down')).toBeNull()
    expect(stepRecallIndex(null, 3, 'down')).toBe(2)
  })
})

describe('evaluateRecallKeyDown', () => {
  const base = {
    shiftKey: false,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    isComposing: false,
    disabled: false,
    value: '',
    history: ['newest', 'line 1\nline 2\nline 3', 'oldest'],
    activeIndex: null as number | null,
  }

  it('triggers cycle on empty and whitespace-only drafts with unmodified ArrowUp/ArrowDown', () => {
    expect(evaluateRecallKeyDown({ ...base, key: 'ArrowUp' })).toEqual({ type: 'cycle', nextIndex: 0 })
    expect(evaluateRecallKeyDown({ ...base, key: 'ArrowUp', value: '   ' })).toEqual({ type: 'cycle', nextIndex: 0 })
    expect(evaluateRecallKeyDown({ ...base, key: 'ArrowDown' })).toEqual({ type: 'cycle', nextIndex: 2 })
  })

  it('is a noop for non-empty drafts, empty history, disabled, or composing state', () => {
    expect(evaluateRecallKeyDown({ ...base, key: 'ArrowUp', value: 'hello' })).toEqual({ type: 'noop' })
    expect(evaluateRecallKeyDown({ ...base, key: 'ArrowUp', history: [] })).toEqual({ type: 'noop' })
    expect(evaluateRecallKeyDown({ ...base, key: 'ArrowUp', disabled: true })).toEqual({ type: 'noop' })
    expect(evaluateRecallKeyDown({ ...base, key: 'ArrowUp', isComposing: true })).toEqual({ type: 'noop' })
  })

  it('ignores modified ArrowUp, ArrowDown, and Tab keys', () => {
    expect(evaluateRecallKeyDown({ ...base, key: 'ArrowUp', metaKey: true })).toEqual({ type: 'noop' })
    expect(evaluateRecallKeyDown({ ...base, key: 'ArrowUp', shiftKey: true })).toEqual({ type: 'noop' })
    expect(evaluateRecallKeyDown({ ...base, key: 'ArrowDown', ctrlKey: true })).toEqual({ type: 'noop' })
    expect(evaluateRecallKeyDown({ ...base, key: 'ArrowDown', altKey: true })).toEqual({ type: 'noop' })
    expect(evaluateRecallKeyDown({ ...base, key: 'Tab', activeIndex: 0, shiftKey: true })).toEqual({ type: 'noop' })
    expect(evaluateRecallKeyDown({ ...base, key: 'Tab', activeIndex: 0, ctrlKey: true })).toEqual({ type: 'noop' })
  })

  it('accepts full multi-line text on unmodified Tab when ghost is active', () => {
    expect(evaluateRecallKeyDown({ ...base, key: 'Tab', activeIndex: 1 })).toEqual({
      type: 'accept',
      text: 'line 1\nline 2\nline 3',
    })
    expect(evaluateRecallKeyDown({ ...base, key: 'Tab', activeIndex: null })).toEqual({ type: 'noop' })
  })

  it('dismisses on Escape and blocks unmodified Enter only when ghost is active', () => {
    expect(evaluateRecallKeyDown({ ...base, key: 'Escape', activeIndex: 0 })).toEqual({ type: 'dismiss' })
    expect(evaluateRecallKeyDown({ ...base, key: 'Escape', activeIndex: 0, shiftKey: true })).toEqual({ type: 'dismiss' })
    expect(evaluateRecallKeyDown({ ...base, key: 'Escape', activeIndex: 0, ctrlKey: true })).toEqual({ type: 'noop' })
    expect(evaluateRecallKeyDown({ ...base, key: 'Escape', activeIndex: null })).toEqual({ type: 'noop' })

    expect(evaluateRecallKeyDown({ ...base, key: 'Enter', activeIndex: 0 })).toEqual({ type: 'block_enter' })
    expect(evaluateRecallKeyDown({ ...base, key: 'Enter', activeIndex: 0, shiftKey: true })).toEqual({ type: 'noop' })
    expect(evaluateRecallKeyDown({ ...base, key: 'Enter', activeIndex: null })).toEqual({ type: 'noop' })
  })
})
