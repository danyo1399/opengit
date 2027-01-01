import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  dispatchParsedNote,
  setAgentStatusEventBus,
  setAgentStatusListener,
} from '../src/main/agentStatus'
import type { EventPublisher } from '../src/main/events'

afterEach(() => {
  setAgentStatusListener(null)
  setAgentStatusEventBus(null)
})

describe('managed agent status guardrails', () => {
  it.each([
    ['done', { hook_event_name: 'Stop' }],
    ['failed', { hook_event_name: 'ErrorOccurred', error: 'boom' }],
  ] as const)('suppresses an uncommitted managed %s projection', (_activity, note) => {
    const publish = vi.fn()
    setAgentStatusEventBus({ publish } as unknown as EventPublisher)
    // The API listener returns false when a managed SQLite transition fails.
    setAgentStatusListener(() => false)

    dispatchParsedNote('managed-terminal', note)

    expect(publish).not.toHaveBeenCalled()
  })

  it('continues to publish raw status for an unmanaged terminal', () => {
    const publish = vi.fn()
    setAgentStatusEventBus({ publish } as unknown as EventPublisher)
    setAgentStatusListener(() => undefined)

    dispatchParsedNote('plain-terminal', { hook_event_name: 'Stop' })

    expect(publish).toHaveBeenCalledTimes(1)
    expect(publish.mock.calls[0]?.[0]).toBe('agent.status')
    expect(publish.mock.calls[0]?.[1]).toMatchObject({
      id: 'plain-terminal',
      status: { activity: 'done' },
    })
  })
})
