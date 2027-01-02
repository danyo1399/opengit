import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AGENTS } from '../src/shared/agents'

let profileDir = ''
vi.mock('../src/main/profiles', () => ({
  activeProfileDataDir: () => profileDir,
}))

import {
  closeAgentStatus,
  dispatchParsedNote,
  openAgentStatus,
  setAgentStatusEventBus,
  setAgentStatusListener,
} from '../src/main/agentStatus'
import { createCliAgentsService } from '../src/main/cliAgents'
import { createEventBus, type EventPublisher } from '../src/main/events'

const cleanupDirs: string[] = []
const closeables: Array<() => void> = []

afterEach(() => {
  setAgentStatusListener(null)
  setAgentStatusEventBus(null)
  for (const close of closeables.splice(0).reverse()) {
    try {
      close()
    } catch {
      // Ignore cleanup errors.
    }
  }
  for (const dir of cleanupDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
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

  it('exports OPENGIT_AGENT_HARNESS in openAgentStatus only for known harnesses and omits it for plain/custom terminals', async () => {
    profileDir = mkdtempSync(path.join(os.tmpdir(), 'opengit-status-open-'))
    cleanupDirs.push(profileDir)

    for (const agent of AGENTS) {
      const termId = `term-${agent.id}`
      const opened = await openAgentStatus(termId, agent.hooks, agent.id)
      closeables.push(() => closeAgentStatus(termId))
      expect(opened.env.OPENGIT_AGENT_HARNESS).toBe(agent.id)
      expect(opened.env.OPENGIT_AGENT_NOTE).toContain(`${termId}.json`)
      expect(opened.env.OPENGIT_AGENT_HOOK).toContain('note.sh')
      expect(opened.env.OPENGIT_AGENT_SPOOL).toContain(`${termId}.spool.jsonl`)
    }

    for (const [suffix, harnessId] of [
      ['plain', undefined],
      ['null', null],
      ['custom', 'custom'],
      ['unknown', 'unknown'],
    ] as const) {
      const termId = `term-${suffix}`
      const opened = await openAgentStatus(termId, undefined, harnessId)
      closeables.push(() => closeAgentStatus(termId))
      expect('OPENGIT_AGENT_HARNESS' in opened.env).toBe(false)
    }
  })

  it('suppresses agent:status broadcasts when handleHookNote rejects a cross-harness note on managed or bound-agent terminals', async () => {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'opengit-guardrail-db-'))
    cleanupDirs.push(dataDir)
    const publishedStatuses: Array<Record<string, unknown>> = []
    const eventBus = createEventBus()
    const publishSpy = vi.spyOn(eventBus, 'publish')
    eventBus.subscribe('agent.status', (payload) => {
      publishedStatuses.push(payload as Record<string, unknown>)
    })
    const flushBus = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
    const service = createCliAgentsService({ dataDir: () => dataDir, eventBus })
    service.open()
    closeables.push(() => {
      service.shutdown()
      eventBus.dispose()
    })

    // Mirror api.ts setAgentStatusListener wiring.
    setAgentStatusEventBus(eventBus)
    setAgentStatusListener((note) => {
      const managed = service.isManagedTerminal(note.id) || service.getAgentIdForTerminal(note.id) !== null
      const cliAgentId = service.handleHookNote(note.id, {
        status: note.status,
        agentName: note.agent,
        sessionId: note.sessionId,
        prompt: note.prompt,
        reason: note.reason,
        rawNote: note.rawNote,
      })
      return managed && !cliAgentId ? false : cliAgentId
    })

    // 1. Managed Pi terminal receives nested Antigravity hook note -> zero agent:status broadcasts.
    const piRecord = service.terminalHooks.createFromTerminal('term-managed-pi', {
      harnessId: 'pi',
      repoPath: '/repo',
      worktreePath: null,
      cwd: '/repo',
      branch: 'main',
      task: 'Run verification',
      harnessSessionId: '01a2ceb9-ca5d-7c55-908f-ea01ae53cf18',
      initialStatus: 'working',
    })!
    await flushBus()
    publishedStatuses.length = 0
    publishSpy.mockClear()

    dispatchParsedNote('term-managed-pi', {
      hookEventName: 'PreToolUse',
      conversationId: '8110a361-31ca-49ee-8581-12022b99dae5',
      transcriptPath: '/Users/test/.gemini/antigravity-cli/brain/8110a361/transcript_full.jsonl',
      toolCall: { name: 'run_command', args: { CommandLine: 'echo nested' } },
    })
    await flushBus()
    expect(publishSpy.mock.calls.filter(([topic]) => topic === 'agent.status')).toEqual([])
    expect(publishedStatuses).toEqual([])
    expect((await service.cliAgentsApi.get(piRecord.id))?.harnessSessionId).toBe('01a2ceb9-ca5d-7c55-908f-ea01ae53cf18')

    // Legitimate Pi hook note on the same terminal still broadcasts agent:status with cliAgentId.
    dispatchParsedNote('term-managed-pi', {
      hook_event_name: 'Stop',
      session_id: '01a2ceb9-ca5d-7c55-908f-ea01ae53cf18',
      opengit_agent: 'pi',
      last_assistant_message: 'Pi finished',
    })
    await flushBus()
    expect(publishedStatuses).toHaveLength(1)
    expect(publishedStatuses[0]).toMatchObject({
      id: 'term-managed-pi',
      agent: 'pi',
      sessionId: '01a2ceb9-ca5d-7c55-908f-ea01ae53cf18',
      cliAgentId: piRecord.id,
      status: { activity: 'done', detail: 'Pi finished' },
    })

    // 2. Plain terminal lazily bound to Claude Code rejects subsequent Antigravity hook notes with zero agent:status broadcasts.
    service.terminalHooks.registerTerminalContext('term-plain-bound', {
      repoPath: '/repo',
      worktreePath: null,
      cwd: '/repo',
      branch: 'main',
    })
    await flushBus()
    publishedStatuses.length = 0
    publishSpy.mockClear()
    dispatchParsedNote('term-plain-bound', {
      hook_event_name: 'SessionStart',
      session_id: 'claude-plain-1',
      transcript_path: '/Users/test/.claude/projects/repo/claude-plain-1.jsonl',
    })
    await flushBus()
    const boundAgentId = service.getAgentIdForTerminal('term-plain-bound')
    expect(boundAgentId).not.toBeNull()
    expect(publishedStatuses).toHaveLength(1)

    publishedStatuses.length = 0
    publishSpy.mockClear()
    dispatchParsedNote('term-plain-bound', {
      hookEventName: 'Stop',
      conversationId: 'agy-stray-2',
      transcriptPath: '/Users/test/.gemini/antigravity-cli/brain/agy-stray-2/transcript_full.jsonl',
      terminationReason: 'model_stop',
      fullyIdle: true,
    })
    await flushBus()
    expect(publishSpy.mock.calls.filter(([topic]) => topic === 'agent.status')).toEqual([])
    expect(publishedStatuses).toEqual([])
    expect((await service.cliAgentsApi.get(boundAgentId!))?.harnessSessionId).toBe('claude-plain-1')
    expect((await service.cliAgentsApi.get(boundAgentId!))?.harnessId).toBe('claude')
  })
})
