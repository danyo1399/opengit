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
  toolInput,
  toolSummary,
  visibleBotTranscriptItems,
  visibleTranscriptItems,
  type AgentChatEvent,
  type AgentModelInfo,
  type AgentTranscriptItem,
} from '../src/shared/agentChat'
import {
  applyLiveEventsToPaginationState,
  collectPageMessageIds,
  initialBotTranscriptPaginationState,
  prependOlderTranscriptItems,
  transcriptHasMessageId,
  transcriptItemDedupKey,
} from '../src/shared/bots'
import {
  EMPTY_AGENT_INCREMENTAL_PROJECTION,
  EMPTY_BOT_INCREMENTAL_PROJECTION,
  projectAgentTranscriptIncremental,
  projectBotTranscriptIncremental,
} from '../src/shared/transcriptProjection'
import {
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
import {
  CLI_AGENT_BOT_TOOL_NAMES,
  registerCliAgentBotTools,
} from '../src/main/botCliAgentTools'
import { createBotsApi } from '../src/main/bots'
import { BOTS_SCHEMA_VERSION } from '../src/main/botsDb'
import {
  BotToolRegistry,
  defaultBotProfileIdentity,
  type BotToolContext,
} from '../src/main/botToolRegistry'
import { OPENGIT_SCHEMA_VERSION } from '../src/main/db/opengitDb'
import { CliAgentRuntimeError, type CliAgentRuntime } from '../src/main/cliAgentRuntime'
import type { CliAgentRecord } from '../src/shared/cliAgents'
import { createFakeInteractiveAntigravityBin } from './fakeInteractiveAgy'

vi.mock('@renderer/api/client', () => ({
  api: {
    bots: {},
    app: {
      openPath: vi.fn().mockResolvedValue(undefined),
      showItemInFolder: vi.fn().mockResolvedValue(undefined),
      navigatePrimaryWindow: vi.fn().mockResolvedValue(undefined),
    },
  },
  errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
}))

const { BotTranscriptItem } = await import('../src/renderer/src/components/bots/BotTranscriptItem')
const { TranscriptBubble } = await import('../src/remote-web/src/components/TranscriptView')

const tempDirs: string[] = []
const closeables: Array<() => Promise<void> | void> = []

async function makeTempDir(prefix = 'opengit-bot-outgoing-cli-unit-'): Promise<string> {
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

function makeFakeCliAgentRuntime(options?: {
  resumeMessageSent?: boolean | ((cliAgentId: string, message?: string) => boolean)
  failSendForIds?: ReadonlySet<string>
  failStart?: boolean
  failResumeForIds?: ReadonlySet<string>
}) {
  const records = new Map<string, CliAgentRecord>()
  let seq = 0

  const seedRecord = (rec: CliAgentRecord) => {
    records.set(rec.id, rec)
  }

  const cliAgents = {
    cliAgentsApi: {
      get: async (id: string) => records.get(id) ?? null,
      list: async () => [...records.values()],
      messages: async () => ({ items: [], hasMore: false, nextCursor: null }),
    },
    isRecordingEnabled: () => true,
    getSyncStateInfo: () => null,
    syncAgentTranscript: async () => undefined,
  } as unknown as Parameters<typeof registerCliAgentBotTools>[1]['cliAgents']

  const runtime = {
    startSession: async (input: {
      repoPath: string
      template?: string
      agent?: string
      task?: string
      sessionName?: string
      worktreePath?: string
      newBranch?: string
    }, caller: { kind: 'owner' | 'bot'; botId?: string }) => {
      if (options?.failStart) {
        throw new CliAgentRuntimeError('operation_failed', 'Simulated start failure')
      }
      if (caller.kind === 'bot' && !(typeof input.task === 'string' && input.task.trim())) {
        throw new CliAgentRuntimeError(
          'invalid_input',
          'Bots must provide a non-empty initial task when starting a managed CLI agent.',
        )
      }
      const id = `cli-agent-${++seq}`
      const branch = input.newBranch || `feat/task-${seq}`
      const worktreePath = input.worktreePath ?? `${input.repoPath}.worktrees/task-${seq}`
      const sessionName = input.sessionName?.trim() || `Fix Issue #${250 + seq}`
      const rec: CliAgentRecord = {
        id,
        harnessId: 'claude',
        repoPath: input.repoPath,
        worktreePath,
        cwd: worktreePath,
        branch,
        task: input.task ?? null,
        sessionName,
        harnessSessionId: `hsid-${seq}`,
        status: 'working',
        activity: 'Working',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        endedAt: null,
        exitCode: null,
        exitReason: null,
        lastSeq: 1,
        messageCount: 0,
        lastMessageAt: null,
        config: {
          harnessId: 'claude',
          agentName: 'Claude Code',
          customCommand: null,
          customArgs: [],
          launchCommand: 'claude --name ...',
          model: 'claude-sonnet-4',
          usesDefaultModel: false,
          allowAllTools: false,
          setupCommands: [],
          trustPaths: [],
          attachments: [],
          task: input.task ?? null,
          sessionName,
          harnessSessionId: `hsid-${seq}`,
          resumed: false,
          hooksKind: 'claude',
          hookSettingsCreated: true,
          origin: caller.kind === 'bot' ? 'bot' : 'user',
          launchedByBotId: caller.kind === 'bot' ? (caller.botId ?? null) : null,
          template: input.template
            ? {
                templateId: 'tpl-1',
                templateName: 'Backend Coder',
                revisionId: 'rev-2',
                revision: 2,
                effectiveConfigHash: 'hash-2',
                harnessId: 'claude',
                model: 'claude-sonnet-4',
                reasoningEffort: null,
                systemPromptHash: null,
                systemPromptBytes: 0,
                skills: [],
                mcpServerNames: [],
              }
            : null,
        },
      }
      records.set(id, rec)
      return {
        cliAgentId: id,
        terminalId: `term-${seq}`,
        shell: '/bin/zsh',
        harnessId: 'claude',
        agentName: 'Claude Code',
        repoPath: input.repoPath,
        worktreePath,
        cwd: worktreePath,
        branch,
        task: input.task ?? null,
        sessionName,
        status: 'working' as const,
        startupState: 'ready' as const,
        origin: rec.config?.origin ?? 'bot',
        launchedByBotId: rec.config?.launchedByBotId ?? null,
        config: rec.config!,
      }
    },
    sendMessage: async (cliAgentId: string, _text: string) => {
      if (options?.failSendForIds?.has(cliAgentId)) {
        throw new CliAgentRuntimeError('busy', `CLI agent "${cliAgentId}" is currently working.`)
      }
      const rec = records.get(cliAgentId)
      if (!rec) {
        throw new CliAgentRuntimeError('not_found', `CLI agent "${cliAgentId}" not found.`)
      }
      return {
        cliAgentId,
        terminalId: 'term-1',
        accepted: true,
        status: 'working' as const,
        activity: 'Prompt submitted',
        liveActivity: 'working' as const,
      }
    },
    resumeSession: async (input: { cliAgentId: string; message?: string }) => {
      if (options?.failResumeForIds?.has(input.cliAgentId)) {
        throw new CliAgentRuntimeError('not_resumable', `Session "${input.cliAgentId}" cannot be resumed.`)
      }
      const rec = records.get(input.cliAgentId)
      if (!rec) {
        throw new CliAgentRuntimeError('not_found', `CLI agent "${input.cliAgentId}" not found.`)
      }
      const sent =
        typeof input.message === 'string' && input.message.trim()
          ? typeof options?.resumeMessageSent === 'function'
            ? options.resumeMessageSent(input.cliAgentId, input.message)
            : (options?.resumeMessageSent ?? true)
          : false
      return {
        cliAgentId: rec.id,
        previousCliAgentId: rec.id,
        terminalId: `term-resume-${++seq}`,
        shell: '/bin/zsh',
        harnessId: rec.harnessId,
        agentName: rec.config?.agentName ?? 'Claude Code',
        repoPath: rec.repoPath,
        worktreePath: rec.worktreePath,
        cwd: rec.cwd,
        branch: rec.branch,
        task: rec.task,
        sessionName: rec.sessionName,
        harnessSessionId: rec.harnessSessionId,
        status: sent ? ('working' as const) : ('idle' as const),
        activity: sent ? 'Prompt submitted' : 'Resumed',
        origin: rec.config?.origin ?? 'bot',
        launchedByBotId: rec.config?.launchedByBotId ?? null,
        resumed: true,
        messageSent: sent,
        startupState: sent ? ('ready' as const) : ('unverified' as const),
        pendingTurn: sent,
        config: rec.config ?? null,
      }
    },
  } as unknown as CliAgentRuntime

  return { cliAgents, runtime, records, seedRecord }
}

function createFakeBotBackend(options: {
  onPrompt?: (ctx: {
    sessionId: string
    message: string
    sessionOptions: CreateChatSessionOptions
    emit: (event: AgentChatSessionEvent) => void
    callTool: (
      toolName: string,
      args: Record<string, unknown>,
      toolCallId?: string,
    ) => Promise<{ text: string; blocked?: boolean; isError?: boolean; details?: unknown; toolCallId: string }>
  }) => Promise<AgentBeforeSettleOutcome | void> | AgentBeforeSettleOutcome | void
}) {
  const promptCalls: Array<{ sessionId: string; message: string }> = []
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
        toolCallId = `tc-cli-${++activeToolCallSeq}`,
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
        emit({
          type: 'tool_start',
          id: toolCallId,
          name: toolName,
          summary: toolSummary(toolName, args),
          input: toolInput(toolName, args),
          rawArgs: JSON.stringify(args),
        })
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
          try {
            promptCalls.push({ sessionId, message })
            if (options.onPrompt) {
              await options.onPrompt({ sessionId, message, sessionOptions, emit, callTool })
            } else {
              emit({ type: 'text', delta: `ok:${message}` })
              emit({ type: 'message_end' })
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
        async compact() {
          emit({ type: 'notice', tone: 'info', text: 'Compacted.' })
          return { summary: 'Compacted.', tokensBefore: 0 }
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

describe('Outgoing bot-to-CLI-agent prompt messages (Issue #251)', () => {
  it('preserves schema versions and CLI_AGENT_BOT_TOOL_NAMES catalog count without migrations', () => {
    expect(BOTS_SCHEMA_VERSION).toBe(44)
    expect(OPENGIT_SCHEMA_VERSION).toBe(15)
    expect(CLI_AGENT_BOT_TOOL_NAMES).toHaveLength(10)
  })

  it('emits outgoing_cli_agent_message for bot callers across start/send/resume and suppresses empty, bare, messageSent:false, workflow, owner, and failed calls', async () => {
    const emitted: AgentChatEvent[] = []
    const fakeEnv = makeFakeCliAgentRuntime({
      resumeMessageSent: (_id, msg) => !msg?.includes('TIMEOUT_UNVERIFIED'),
      failSendForIds: new Set(['cli-busy']),
      failResumeForIds: new Set(['cli-unresumable']),
    })
    fakeEnv.seedRecord({
      id: 'cli-busy',
      harnessId: 'claude',
      repoPath: '/Users/alice/src/opengit',
      worktreePath: '/Users/alice/src/opengit.worktrees/busy-wt',
      cwd: '/Users/alice/src/opengit.worktrees/busy-wt',
      branch: 'fix/busy',
      task: 'Initial',
      sessionName: 'Busy Agent',
      harnessSessionId: 'h-busy',
      status: 'working',
      activity: 'Working',
      createdAt: 1000,
      updatedAt: 1000,
      endedAt: null,
      exitCode: null,
      exitReason: null,
      lastSeq: 1,
      messageCount: 0,
      lastMessageAt: null,
      config: null,
    })
    fakeEnv.seedRecord({
      id: 'cli-unresumable',
      harnessId: 'claude',
      repoPath: '/Users/alice/src/opengit',
      worktreePath: null,
      cwd: '/Users/alice/src/opengit',
      branch: 'main',
      task: null,
      sessionName: 'Broken Agent',
      harnessSessionId: null,
      status: 'idle',
      activity: null,
      createdAt: 1000,
      updatedAt: 1000,
      endedAt: 2000,
      exitCode: 0,
      exitReason: null,
      lastSeq: 1,
      messageCount: 0,
      lastMessageAt: null,
      config: null,
    })

    const registry = new BotToolRegistry()
    registerCliAgentBotTools(registry, { cliAgents: fakeEnv.cliAgents, runtime: fakeEnv.runtime })

    const botCtx = (toolCallId: string): BotToolContext => ({
      botId: 'bot-1',
      botName: 'Lead Bot',
      toolCallId,
      profileIdentity: defaultBotProfileIdentity(),
      emit: (ev) => emitted.push(ev),
    })

    const longPrompt = `## Detailed implementation plan\n\n${'Step details '.repeat(350)}END_MARKER_CLI_4500`
    expect(longPrompt.length).toBeGreaterThan(4500)

    // 1. start_cli_agent with task -> emits deliveryKind: 'started'
    const started1 = await registry.executeTool(
      'start_cli_agent',
      {
        repoPath: '/Users/alice/src/opengit',
        template: 'tpl-1',
        task: longPrompt,
        sessionName: 'Auth Refactor',
        newBranch: 'feat/auth-refactor',
      },
      botCtx('tc-start-1'),
    )
    expect(started1.isError).toBeFalsy()
    const cliAgentId1 = (started1.details as { cliAgentId: string }).cliAgentId

    // 2. start_cli_agent with prompt alias -> emits deliveryKind: 'started'
    const started2 = await registry.executeTool(
      'start_cli_agent',
      {
        repoPath: '/Users/alice/src/opengit',
        template: 'tpl-1',
        prompt: 'Implement **caching** via `prompt` alias.',
      },
      botCtx('tc-start-2'),
    )
    expect(started2.isError).toBeFalsy()

    // 3. start_cli_agent with blank task (bot caller) -> invalid_input, zero emit
    const blankStart = await registry.executeTool(
      'start_cli_agent',
      { repoPath: '/Users/alice/src/opengit', template: 'tpl-1', task: '   ' },
      botCtx('tc-start-blank'),
    )
    expect(blankStart.isError).toBe(true)

    // 4. Owner interactive launch without task -> succeeds, zero emit
    const ownerInteractive = await registry.executeTool(
      'start_cli_agent',
      { repoPath: '/Users/alice/src/opengit', agent: 'claude' },
      {
        actor: { kind: 'user' },
        botId: '',
        toolCallId: 'tc-owner-interactive',
        profileIdentity: defaultBotProfileIdentity(),
        emit: (ev) => emitted.push(ev),
      },
    )
    expect(ownerInteractive.isError).toBeFalsy()

    // 5. Workflow caller (both user workflow AND bot-bound workflow with runAsBotId) -> zero emit
    const userWorkflowStart = await registry.executeTool(
      'start_cli_agent',
      { repoPath: '/Users/alice/src/opengit', agent: 'claude', task: 'Workflow task' },
      {
        actor: { kind: 'workflow', workflowId: 'wf-1', runId: 'run-1', authorKind: 'user' },
        botId: '',
        toolCallId: 'tc-wf-user',
        profileIdentity: defaultBotProfileIdentity(),
        emit: (ev) => emitted.push(ev),
      },
    )
    expect(userWorkflowStart.isError).toBeFalsy()

    const botWorkflowSend = await registry.executeTool(
      'send_cli_agent_message',
      { cliAgentId: cliAgentId1, text: 'Workflow-triggered prompt' },
      {
        actor: {
          kind: 'workflow',
          workflowId: 'wf-2',
          runId: 'run-2',
          authorKind: 'bot',
          authorBotId: 'bot-1',
          runAsBotId: 'bot-1',
        },
        botId: 'bot-1',
        toolCallId: 'tc-wf-bot',
        profileIdentity: defaultBotProfileIdentity(),
        emit: (ev) => emitted.push(ev),
      },
    )
    expect(botWorkflowSend.isError).toBeFalsy()

    // 6. send_cli_agent_message (success -> 'sent'; busy error -> zero emit; aborted -> zero emit)
    const sentOk = await registry.executeTool(
      'send_cli_agent_message',
      { cliAgentId: cliAgentId1, text: 'Run `pnpm test` and report regressions.' },
      botCtx('tc-send-1'),
    )
    expect(sentOk.isError).toBeFalsy()

    const sentBusy = await registry.executeTool(
      'send_cli_agent_message',
      { cliAgentId: 'cli-busy', text: 'Should fail busy' },
      botCtx('tc-send-busy'),
    )
    expect(sentBusy.isError).toBe(true)

    const ac = new AbortController()
    ac.abort()
    const sentAborted = await registry.executeTool(
      'send_cli_agent_message',
      { cliAgentId: cliAgentId1, text: 'Should abort' },
      { ...botCtx('tc-send-abort'), signal: ac.signal },
    )
    expect((sentAborted.details as { aborted?: boolean })?.aborted).toBe(true)

    // 7. resume_cli_agent:
    //    - with message and messageSent: true -> emits 'resumed'
    //    - bare resume (no message) -> zero emit
    //    - with message and messageSent: false (readiness timeout) -> zero emit
    //    - failed resume -> zero emit
    const resumeSent = await registry.executeTool(
      'resume_cli_agent',
      { cliAgentId: cliAgentId1, message: 'Continue fixing the remaining test failure.' },
      botCtx('tc-resume-sent'),
    )
    expect(resumeSent.isError).toBeFalsy()

    const resumeBare = await registry.executeTool(
      'resume_cli_agent',
      { cliAgentId: cliAgentId1 },
      botCtx('tc-resume-bare'),
    )
    expect(resumeBare.isError).toBeFalsy()

    const resumeUnverified = await registry.executeTool(
      'resume_cli_agent',
      { cliAgentId: cliAgentId1, message: 'TIMEOUT_UNVERIFIED prompt should not emit' },
      botCtx('tc-resume-unverified'),
    )
    expect(resumeUnverified.isError).toBeFalsy()
    expect((resumeUnverified.details as { messageSent: boolean }).messageSent).toBe(false)

    const resumeFailed = await registry.executeTool(
      'resume_cli_agent',
      { cliAgentId: 'cli-unresumable', message: 'Cannot resume' },
      botCtx('tc-resume-fail'),
    )
    expect(resumeFailed.isError).toBe(true)

    // Verify exact emitted outgoing events: ONLY 4 (start1, start2, send1, resumeSent)!
    const outgoing = emitted.filter(
      (ev): ev is Extract<AgentChatEvent, { type: 'outgoing_cli_agent_message' }> =>
        ev.type === 'outgoing_cli_agent_message',
    )
    expect(outgoing).toHaveLength(4)

    expect(outgoing[0]).toMatchObject({
      type: 'outgoing_cli_agent_message',
      cliAgentId: cliAgentId1,
      cliAgentName: 'Auth Refactor',
      harnessId: 'claude',
      harnessName: 'Claude Code',
      templateName: 'Backend Coder',
      branch: 'feat/auth-refactor',
      repoLabel: 'opengit',
      worktreeLabel: 'task-1',
      deliveryKind: 'started',
      toolName: 'start_cli_agent',
      toolCallId: 'tc-start-1',
    })
    expect(outgoing[0].text).toBe(longPrompt)
    expect(outgoing[0].text).toContain('END_MARKER_CLI_4500')

    expect(outgoing[1]).toMatchObject({
      deliveryKind: 'started',
      toolName: 'start_cli_agent',
      toolCallId: 'tc-start-2',
      text: 'Implement **caching** via `prompt` alias.',
    })

    expect(outgoing[2]).toMatchObject({
      cliAgentId: cliAgentId1,
      cliAgentName: 'Auth Refactor',
      templateName: 'Backend Coder',
      deliveryKind: 'sent',
      toolName: 'send_cli_agent_message',
      toolCallId: 'tc-send-1',
      text: 'Run `pnpm test` and report regressions.',
    })

    expect(outgoing[3]).toMatchObject({
      cliAgentId: cliAgentId1,
      cliAgentName: 'Auth Refactor',
      deliveryKind: 'resumed',
      toolName: 'resume_cli_agent',
      toolCallId: 'tc-resume-sent',
      text: 'Continue fixing the remaining test failure.',
    })
  })

  it('deduplicates replayed events, suppresses linked tool chips across live/incremental/paginated views, and keeps failed/unlinked/historical tools visible', () => {
    let transcript = EMPTY_TRANSCRIPT
    let botProj = projectBotTranscriptIncremental(EMPTY_BOT_INCREMENTAL_PROJECTION, transcript.items, true, 'bot-1')
    let agentProj = projectAgentTranscriptIncremental(EMPTY_AGENT_INCREMENTAL_PROJECTION, transcript.items, false, 'bot-1')

    // 1. Live sequence: tool_start -> outgoing_cli_agent_message -> duplicate replay -> tool_end
    transcript = applyAgentChatEvent(transcript, {
      type: 'tool_start',
      id: 'tc-cli-1',
      name: 'send_cli_agent_message',
      summary: 'cli-1: Fix tests',
      at: 1000,
    })
    botProj = projectBotTranscriptIncremental(botProj, transcript.items, true, 'bot-1')
    expect(botProj.entries).toHaveLength(1)
    expect(botProj.entries[0].item.kind).toBe('tool')

    const outEvent: AgentChatEvent = {
      type: 'outgoing_cli_agent_message',
      messageId: '77',
      text: 'Fix all failing **auth** unit tests.',
      cliAgentId: 'cli-1',
      cliAgentName: 'Auth Fixer',
      harnessName: 'Claude Code',
      templateName: 'Backend Coder',
      branch: 'fix/auth',
      deliveryKind: 'sent',
      toolName: 'send_cli_agent_message',
      toolCallId: 'tc-cli-1',
      at: 1005,
    }
    transcript = applyAgentChatEvent(transcript, outEvent)
    // Duplicate replay (same messageId & same toolCallId) must produce zero duplicate rows!
    const afterReplay = applyAgentChatEvent(transcript, outEvent)
    expect(afterReplay).toBe(transcript)
    expect(transcript.items.filter((i) => i.kind === 'outgoing_cli_agent_message')).toHaveLength(1)

    botProj = projectBotTranscriptIncremental(botProj, transcript.items, true, 'bot-1')
    agentProj = projectAgentTranscriptIncremental(agentProj, transcript.items, false, 'bot-1')
    expect(botProj.entries).toHaveLength(1)
    expect(botProj.entries[0].item.kind).toBe('outgoing_cli_agent_message')
    expect(botProj.itemById.get('77')?.kind).toBe('outgoing_cli_agent_message')
    expect(botProj.visibleIndexByMessageId.get('77')).toBe(0)
    expect(agentProj.entries).toHaveLength(1)
    expect(agentProj.entries[0].item.kind).toBe('outgoing_cli_agent_message')

    // Visible when showThinkingAndTools is FALSE (and in minimal view)!
    const hiddenBot = visibleBotTranscriptItems(transcript.items, false)
    expect(hiddenBot.entries).toHaveLength(1)
    expect(hiddenBot.entries[0].item.kind).toBe('outgoing_cli_agent_message')

    const minimalAgent = visibleTranscriptItems(transcript.items, true)
    expect(minimalAgent).toHaveLength(1)
    expect(minimalAgent[0].item.kind).toBe('outgoing_cli_agent_message')

    // Add a failed tool call, a pending-approval tool call, and a historical unlinked tool call:
    transcript = applyAgentChatEvents(transcript, [
      { type: 'tool_end', id: 'tc-cli-1', isError: false, output: 'Sent', at: 1010 },
      { type: 'tool_start', id: 'tc-cli-fail', name: 'send_cli_agent_message', summary: 'cli-2: busy', at: 1020 },
      { type: 'tool_end', id: 'tc-cli-fail', isError: true, output: 'Session is busy', at: 1025 },
      { type: 'tool_start', id: 'tc-cli-legacy', name: 'send_cli_agent_message', summary: 'cli-old: legacy', at: 1030 },
      { type: 'tool_end', id: 'tc-cli-legacy', isError: false, output: 'Sent', at: 1035 },
    ])
    botProj = projectBotTranscriptIncremental(botProj, transcript.items, true, 'bot-1')
    // Outgoing bubble + failed tool + legacy unlinked tool = 3 entries (tc-cli-1 stays suppressed!)
    expect(botProj.entries).toHaveLength(3)
    expect(botProj.entries.some((e) => e.item.kind === 'tool' && e.item.id === 'tc-cli-1')).toBe(false)
    expect(botProj.entries.some((e) => e.item.kind === 'tool' && e.item.id === 'tc-cli-fail')).toBe(true)
    expect(botProj.entries.some((e) => e.item.kind === 'tool' && e.item.id === 'tc-cli-legacy')).toBe(true)

    // 2. Pagination helpers & cross-page prepend invalidation of _linkedToolCallIds:
    const newerItems: AgentTranscriptItem[] = [
      {
        kind: 'tool',
        id: 'tc-cross-page',
        name: 'start_cli_agent',
        summary: 'Backend Coder · opengit · Start work',
        status: 'done',
        output: 'Started',
      },
    ]
    let pagedProj = projectBotTranscriptIncremental(null, newerItems, true, 'bot-1')
    expect(pagedProj.entries).toHaveLength(1) // Visible before older page brings outgoing row

    const olderPage: AgentTranscriptItem[] = [
      {
        kind: 'outgoing_cli_agent_message',
        id: '55',
        text: 'Start work on issue #251',
        cliAgentId: 'cli-page',
        cliAgentName: 'Issue 251',
        deliveryKind: 'started',
        toolName: 'start_cli_agent',
        toolCallId: 'tc-cross-page',
      },
    ]
    const prepended = prependOlderTranscriptItems(newerItems, olderPage)
    expect(prepended.addedCount).toBe(1)
    // Re-prepending same item deduplicates cleanly!
    expect(prependOlderTranscriptItems(prepended.items, olderPage).addedCount).toBe(0)

    pagedProj = projectBotTranscriptIncremental(pagedProj, prepended.items, true, 'bot-1')
    expect(pagedProj.entries).toHaveLength(1)
    expect(pagedProj.entries[0].item.kind).toBe('outgoing_cli_agent_message')

    expect(transcriptItemDedupKey(olderPage[0])).toBe('outgoing-cli:55')
    expect(transcriptHasMessageId({ items: prepended.items, busy: false }, '55')).toBe(true)
    expect(collectPageMessageIds(prepended.items)).toEqual([55])

    const pagState = applyLiveEventsToPaginationState(
      initialBotTranscriptPaginationState({
        hasMore: false,
        hasNewer: false,
        oldestMessageId: 50,
        newestMessageId: 60,
        loadedCount: 5,
      }),
      [outEvent],
      6,
    )
    expect(pagState.newestMessageId).toBe(77)
    expect(pagState.loadedCount).toBe(6)
  })

  it('persists outgoing_cli_agent_message in Pi-backed bots, indexes FTS/read/pin/quote, updates previews, excludes from Pi prompts & CLI compaction stats, and clears on New conversation', async () => {
    const dir = await makeTempDir()
    const fakeCli = makeFakeCliAgentRuntime({
      resumeMessageSent: (_id, msg) => !msg?.includes('UNWRITTEN'),
      failSendForIds: new Set(['cli-fail-id']),
    })
    const events: Array<{ botId: string; event: AgentChatEvent }> = []
    const longTask = `## Full CLI task\n\n${'Implementation requirement '.repeat(180)}CLI_TAIL_4700`
    expect(longTask.length).toBeGreaterThan(4500)

    let startedCliId = ''
    let startCallId = ''
    let sendCallId = ''
    let resumeSentCallId = ''
    let resumeBareCallId = ''
    let resumeUnwrittenCallId = ''
    let sendFailCallId = ''
    let quotedOutgoingOk = false

    const fake = createFakeBotBackend({
      async onPrompt(ctx) {
        if (ctx.message.includes('RUN_CLI_PROMPTS')) {
          const rStart = await ctx.callTool('start_cli_agent', {
            repoPath: '/Users/dev/src/opengit',
            template: 'tpl-1',
            task: longTask,
            sessionName: 'Feature 251 Worker',
            newBranch: 'feat/issue-251',
          })
          startCallId = rStart.toolCallId
          startedCliId = (rStart.details as { cliAgentId: string }).cliAgentId

          const rSend = await ctx.callTool('send_cli_agent_message', {
            cliAgentId: startedCliId,
            text: 'Also add **Remote Web** sanitization tests.',
          })
          sendCallId = rSend.toolCallId

          const rFail = await ctx.callTool('send_cli_agent_message', {
            cliAgentId: 'cli-fail-id',
            text: 'Should error cleanly',
          })
          sendFailCallId = rFail.toolCallId

          const rResumeBare = await ctx.callTool('resume_cli_agent', {
            cliAgentId: startedCliId,
          })
          resumeBareCallId = rResumeBare.toolCallId

          const rResumeUnwritten = await ctx.callTool('resume_cli_agent', {
            cliAgentId: startedCliId,
            message: 'UNWRITTEN timeout prompt',
          })
          resumeUnwrittenCallId = rResumeUnwritten.toolCallId

          const rResumeSent = await ctx.callTool('resume_cli_agent', {
            cliAgentId: startedCliId,
            message: 'Resume and finalize commit.',
          })
          resumeSentCallId = rResumeSent.toolCallId

          ctx.emit({ type: 'text', delta: 'All CLI agent prompts handled.' })
          ctx.emit({ type: 'message_end' })
          return
        }

        if (ctx.message.includes('QUOTE_OUTGOING_CLI')) {
          const db = svc.getDb()!
          const hits = db.searchMessages(ctx.sessionId, { query: 'CLI_TAIL_4700', kind: 'text' })
          const outId = hits[0]?.id
          const readRes = await ctx.callTool('bot_read_message', { messageId: outId })
          expect(readRes.text).toContain('Outgoing CLI agent prompt to: Feature 251 Worker')
          expect(readRes.text).toContain('started, via start_cli_agent')
          const quoteRes = await ctx.callTool('message_bot', {
            botId: peer.id,
            text: 'Quoting the CLI prompt I sent.',
            quotedMessageId: outId,
          })
          quotedOutgoingOk = !quoteRes.isError
          ctx.emit({ type: 'text', delta: 'Quoted CLI prompt.' })
          ctx.emit({ type: 'message_end' })
          return
        }

        ctx.emit({ type: 'text', delta: 'Peer reply.' })
        ctx.emit({ type: 'message_end' })
      },
    })

    const catalog = new BotToolRegistry()
    registerCliAgentBotTools(catalog, { cliAgents: fakeCli.cliAgents, runtime: fakeCli.runtime })

    const svc = createBotsApi({
      backend: fake.backend,
      dataDir: () => dir,
      toolCatalog: catalog,
      emitEvent: (channel, payload) => {
        if (channel === 'bots:event') events.push(payload as { botId: string; event: AgentChatEvent })
      },
    })
    closeables.push(() => svc.shutdown())

    const lead = await svc.api.create({ name: 'CLI Coordinator', about: 'Manages CLI agents.' })
    const peer = await svc.api.create({ name: 'Peer Reviewer', about: 'Reviews updates.' })

    await svc.api.prompt(lead.id, 'RUN_CLI_PROMPTS')
    await vi.waitFor(async () => {
      const d = await svc.api.open(lead.id)
      expect(d.bot.busy).toBe(false)
      expect(d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('All CLI agent prompts handled.'))).toBe(true)
    })

    const detail = await svc.api.open(lead.id)
    const outgoing = detail.transcript.items.filter(
      (i): i is Extract<AgentTranscriptItem, { kind: 'outgoing_cli_agent_message' }> =>
        i.kind === 'outgoing_cli_agent_message',
    )
    expect(outgoing).toHaveLength(3)
    expect(outgoing.map((m) => m.deliveryKind)).toEqual(['started', 'sent', 'resumed'])
    expect(outgoing.map((m) => m.toolCallId)).toEqual([startCallId, sendCallId, resumeSentCallId])
    expect(outgoing[0].text).toBe(longTask)

    // Tool suppression: linked start/send/resume-sent are suppressed; fail, bare resume, and unwritten resume remain visible!
    const shown = visibleBotTranscriptItems(detail.transcript.items, true)
    expect(shown.entries.filter((e) => e.item.kind === 'outgoing_cli_agent_message')).toHaveLength(3)
    const visibleTools = shown.entries
      .filter((e): e is { item: Extract<AgentTranscriptItem, { kind: 'tool' }>; index: number; showThinking: boolean } => e.item.kind === 'tool')
      .map((e) => e.item.id)
    expect(visibleTools).not.toContain(startCallId)
    expect(visibleTools).not.toContain(sendCallId)
    expect(visibleTools).not.toContain(resumeSentCallId)
    expect(visibleTools).toContain(sendFailCallId)
    expect(visibleTools).toContain(resumeBareCallId)
    expect(visibleTools).toContain(resumeUnwrittenCallId)

    // FTS search, readMessage, pinning, and lastMessage preview:
    const db = svc.getDb()!
    expect(db.searchMessages(lead.id, { query: 'CLI_TAIL_4700' }).map((h) => String(h.id))).toContain(outgoing[0].id)
    expect(db.searchMessages(lead.id, { query: 'Feature 251 Worker' }).map((h) => String(h.id))).toContain(outgoing[0].id)
    expect(db.searchMessages(lead.id, { query: startedCliId }).map((h) => String(h.id))).toContain(outgoing[0].id)

    const readable = db.readMessage(lead.id, Number(outgoing[0].id))
    expect(readable?.outgoingCliAgent).toMatchObject({
      cliAgentId: startedCliId,
      cliAgentName: 'Feature 251 Worker',
      harnessName: 'Claude Code',
      templateName: 'Backend Coder',
      branch: 'feat/issue-251',
      deliveryKind: 'started',
      toolName: 'start_cli_agent',
      toolCallId: startCallId,
    })

    const pinRes = db.pinMessage(lead.id, Number(outgoing[1].id), { kind: 'user' })
    expect(pinRes.pin.excerpt).toContain('Remote Web')

    // Last-message preview when outgoing_cli_agent_message is the newest item:
    const liveOutgoingEvents = events.filter(
      (e) => e.botId === lead.id && e.event.type === 'outgoing_cli_agent_message',
    )
    expect(liveOutgoingEvents).toHaveLength(3)

    // Turn 2: bot_read_message + quoting outgoing_cli_agent_message (verifies missing-attachments guard) + Pi context exclusion!
    await svc.api.prompt(lead.id, 'QUOTE_OUTGOING_CLI')
    await vi.waitFor(async () => {
      const d = await svc.api.open(lead.id)
      expect(d.bot.busy).toBe(false)
      expect(d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Quoted CLI prompt.'))).toBe(true)
    })
    expect(quotedOutgoingOk).toBe(true)
    // Pi model context never re-injects outgoing_cli_agent_message mirror text!
    const secondPrompt = fake.promptCalls.find((p) => p.sessionId === lead.id && p.message.includes('QUOTE_OUTGOING_CLI'))
    expect(secondPrompt?.message).not.toContain('CLI_TAIL_4700')

    // CLI compaction accounting excludes outgoing_cli_agent_message completely!
    const compactBot = await svc.api.create({ name: 'Compaction Check', about: 'Tests compaction stats.' })
    db.insertMessage(
      compactBot.id,
      {
        kind: 'outgoing_cli_agent_message',
        text: 'A'.repeat(20_000),
        cliAgentId: 'cli-compaction-only',
        cliAgentName: 'Compaction Target',
        deliveryKind: 'sent',
        toolName: 'send_cli_agent_message',
      },
      Date.now(),
    )
    expect(db.hasCliCompactableHistory(compactBot.id)).toBe(false)
    const stats = db.getCliCompactionContextStats(compactBot.id)
    expect(stats.hasHistory).toBe(false)
    expect(stats.estimatedTokens).toBe(0)

    // New conversation clears outgoing_cli_agent_message rows, FTS, and pins cleanly!
    const cleared = await svc.api.newConversation(lead.id)
    expect(cleared.deletedMessages).toBeGreaterThan(0)
    expect(cleared.deletedPins).toBe(1)
    expect(db.listMessages(lead.id)).toHaveLength(0)
    expect(db.searchMessages(lead.id, { query: 'CLI_TAIL_4700' })).toHaveLength(0)
  })

  it('reconciles CLI-backed MCP bridge calls for start/send/resume without bare or messageSent:false resumes stealing pending outgoing rows', async () => {
    const dir = await makeTempDir('opengit-cli-reconcile-')
    const binDir = await makeTempDir('opengit-cli-reconcile-bin-')

    const fakeCli = makeFakeCliAgentRuntime({
      resumeMessageSent: (_id, msg) => !msg?.includes('UNWRITTEN'),
    })
    fakeCli.seedRecord({
      id: 'cli-target-a',
      harnessId: 'claude',
      repoPath: '/Users/alice/src/app',
      worktreePath: '/Users/alice/src/app.worktrees/wt-a',
      cwd: '/Users/alice/src/app.worktrees/wt-a',
      branch: 'feat/a',
      task: 'A',
      sessionName: 'Worker A',
      harnessSessionId: 'hs-a',
      status: 'idle',
      activity: null,
      createdAt: 1000,
      updatedAt: 1000,
      endedAt: 1500,
      exitCode: 0,
      exitReason: null,
      lastSeq: 1,
      messageCount: 0,
      lastMessageAt: null,
      config: {
        harnessId: 'claude',
        agentName: 'Claude Code',
        customCommand: null,
        customArgs: [],
        launchCommand: null,
        model: null,
        usesDefaultModel: true,
        allowAllTools: false,
        setupCommands: [],
        trustPaths: [],
        attachments: [],
        task: 'A',
        sessionName: 'Worker A',
        harnessSessionId: 'hs-a',
        resumed: false,
        hooksKind: 'claude',
        hookSettingsCreated: true,
      },
    })
    fakeCli.seedRecord({
      id: 'cli-target-b',
      harnessId: 'claude',
      repoPath: '/Users/alice/src/app',
      worktreePath: '/Users/alice/src/app.worktrees/wt-b',
      cwd: '/Users/alice/src/app.worktrees/wt-b',
      branch: 'feat/b',
      task: 'B',
      sessionName: 'Worker B',
      harnessSessionId: 'hs-b',
      status: 'idle',
      activity: null,
      createdAt: 1000,
      updatedAt: 1000,
      endedAt: 1500,
      exitCode: 0,
      exitReason: null,
      lastSeq: 1,
      messageCount: 0,
      lastMessageAt: null,
      config: {
        harnessId: 'claude',
        agentName: 'Claude Code',
        customCommand: null,
        customArgs: [],
        launchCommand: null,
        model: null,
        usesDefaultModel: true,
        allowAllTools: false,
        setupCommands: [],
        trustPaths: [],
        attachments: [],
        task: 'B',
        sessionName: 'Worker B',
        harnessSessionId: 'hs-b',
        resumed: false,
        hooksKind: 'claude',
        hookSettingsCreated: true,
      },
    })

    const fakeAgy = await createFakeInteractiveAntigravityBin(binDir)
    await fakeAgy.setScript({
      conversationId: 'agy-conv-cli-reconcile-1',
      turns: [
        {
          // Turn 1: bare resume (cli-target-a) + unwritten messageSent:false resume (cli-target-a)
          // + prompted messageSent:true resume (cli-target-b) + send_cli_agent_message (cli-target-b)
          // + start_cli_agent (new session)!
          deferToolResults: true,
          mcpCalls: [
            { name: 'resume_cli_agent', args: { cliAgentId: 'cli-target-a' } },
            { name: 'resume_cli_agent', args: { cliAgentId: 'cli-target-a', message: 'UNWRITTEN timeout' } },
            { name: 'resume_cli_agent', args: { cliAgentId: 'cli-target-b', message: 'Prompted resume for Worker B' } },
            { name: 'send_cli_agent_message', args: { cliAgentId: 'cli-target-b', text: 'Follow-up prompt for Worker B' } },
            {
              name: 'start_cli_agent',
              args: { repoPath: '/Users/alice/src/app', template: 'tpl-1', task: 'Start new CLI task' },
            },
          ],
          response: 'CLI MCP turn complete.',
        },
      ],
    })

    const catalog = new BotToolRegistry()
    registerCliAgentBotTools(catalog, { cliAgents: fakeCli.cliAgents, runtime: fakeCli.runtime })

    const fake = createFakeBotBackend({})
    const svc = createBotsApi({
      backend: fake.backend,
      dataDir: () => dir,
      toolCatalog: catalog,
      antigravityCliBin: fakeAgy.binPath,
      emitEvent: () => undefined,
    })
    closeables.push(() => svc.shutdown())

    const cliBot = await svc.api.create({
      name: 'CLI Orchestrator',
      about: 'Runs CLI agent tools over MCP.',
      backend: 'cli-agent',
      harnessId: 'antigravity',
    })

    await svc.api.prompt(cliBot.id, 'Run MCP CLI agent prompts')
    await vi.waitFor(
      async () => {
        const d = await svc.api.open(cliBot.id)
        expect(d.bot.busy).toBe(false)
        expect(d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('CLI MCP turn complete.'))).toBe(
          true,
        )
      },
      { timeout: 20_000 },
    )

    const detail = await svc.api.open(cliBot.id)
    const outgoing = detail.transcript.items.filter(
      (i): i is Extract<AgentTranscriptItem, { kind: 'outgoing_cli_agent_message' }> =>
        i.kind === 'outgoing_cli_agent_message',
    )
    // Exactly 3 outgoing rows: prompted resume (Worker B), send (Worker B), start (new session)!
    expect(outgoing).toHaveLength(3)
    expect(outgoing.map((o) => o.deliveryKind)).toEqual(['resumed', 'sent', 'started'])

    const resumeTools = detail.transcript.items.filter(
      (i): i is Extract<AgentTranscriptItem, { kind: 'tool' }> => i.kind === 'tool' && i.name === 'resume_cli_agent',
    )
    expect(resumeTools).toHaveLength(3)
    // Bare resume (tc_0_0) and unwritten resume (tc_0_1) MUST NOT have stolen the pending outgoing row!
    expect(resumeTools[0].linkedOutgoingMessageId).toBeUndefined()
    expect(resumeTools[1].linkedOutgoingMessageId).toBeUndefined()
    // Prompted resume (tc_0_2) MUST be linked to the 'resumed' outgoing message!
    expect(resumeTools[2].linkedOutgoingMessageId).toBe(outgoing[0].id)
    expect(outgoing[0].toolCallId).toBe(resumeTools[2].id)

    // With Show thinking & tool calls ON: bare and unwritten resumes stay visible, prompted resume/send/start chips are suppressed!
    const shown = visibleBotTranscriptItems(detail.transcript.items, true)
    const visibleCliTools = shown.entries.filter(
      (e) =>
        e.item.kind === 'tool' &&
        (e.item.name === 'resume_cli_agent' ||
          e.item.name === 'send_cli_agent_message' ||
          e.item.name === 'start_cli_agent'),
    )
    expect(visibleCliTools).toHaveLength(2)
    expect(visibleCliTools.map((e) => e.item.kind === 'tool' && e.item.id)).toEqual([
      resumeTools[0].id,
      resumeTools[1].id,
    ])
  }, 25_000)

  it('sanitizes outgoing_cli_agent_message local filesystem paths on Remote Web HTTP and SSE payloads', () => {
    const rawItem = {
      kind: 'outgoing_cli_agent_message' as const,
      id: '91',
      text: 'Fix tests in auth module',
      cliAgentId: 'cli-sanitize-1',
      cliAgentName: 'Worker /Users/secret/src/repo',
      harnessId: 'claude',
      harnessName: 'Claude Code',
      templateName: 'Coder',
      branch: 'feat/sanitize',
      repoLabel: '/Users/secret/src/opengit',
      worktreeLabel: 'C:\\Users\\alice\\worktrees\\feat-sanitize',
      repoPath: '/Users/secret/src/opengit',
      worktreePath: '/Users/secret/src/opengit.worktrees/feat-sanitize',
      deliveryKind: 'started' as const,
      toolName: 'start_cli_agent' as const,
      toolCallId: 'tc-san-1',
      at: 5000,
    }

    const sanitizedTranscript = sanitizeTranscriptForWeb({ items: [rawItem as AgentTranscriptItem], busy: false }, 'bot-1')
    const sanitizedItem = sanitizedTranscript.items[0]
    expect(sanitizedItem.kind).toBe('outgoing_cli_agent_message')
    const serializedItem = JSON.stringify(sanitizedItem)
    expect(serializedItem).not.toContain('/Users/secret')
    expect(serializedItem).not.toContain('C:\\Users\\alice')
    expect(serializedItem).not.toContain('repoPath')
    expect(serializedItem).not.toContain('worktreePath')
    if (sanitizedItem.kind === 'outgoing_cli_agent_message') {
      expect(sanitizedItem.repoLabel).toBe('opengit')
      expect(sanitizedItem.worktreeLabel).toBe('feat-sanitize')
      expect(sanitizedItem.branch).toBe('feat/sanitize')
      expect(sanitizedItem.text).toBe('Fix tests in auth module')
    }
    expect(JSON.stringify(sanitizedTranscript)).not.toContain('/Users/secret')

    const sanitizedPage = sanitizeTranscriptPageForWeb(
      {
        items: [rawItem as AgentTranscriptItem],
        page: { hasMore: false, hasNewer: false, oldestMessageId: 91, newestMessageId: 91, loadedCount: 1 },
      },
      'bot-1',
    )
    expect(JSON.stringify(sanitizedPage)).not.toContain('/Users/secret')

    const rawEvent = {
      type: 'outgoing_cli_agent_message' as const,
      messageId: '92',
      text: 'Live SSE prompt',
      cliAgentId: 'cli-sanitize-2',
      cliAgentName: 'Live Worker',
      repoLabel: '/home/dev/workspace/my-repo',
      worktreeLabel: '/home/dev/workspace/my-repo.worktrees/issue-251',
      repoPath: '/home/dev/workspace/my-repo',
      worktreePath: '/home/dev/workspace/my-repo.worktrees/issue-251',
      branch: 'issue-251',
      deliveryKind: 'sent' as const,
      toolName: 'send_cli_agent_message' as const,
      toolCallId: 'tc-san-2',
      at: 6000,
    }
    const sanitizedEvent = sanitizeChatEventForWeb(rawEvent as AgentChatEvent, 'bot-1')
    const serializedEvent = JSON.stringify(sanitizedEvent)
    expect(serializedEvent).not.toContain('/home/dev')
    expect(serializedEvent).not.toContain('repoPath')
    expect(serializedEvent).not.toContain('worktreePath')
    if (sanitizedEvent.type === 'outgoing_cli_agent_message') {
      expect(sanitizedEvent.repoLabel).toBe('my-repo')
      expect(sanitizedEvent.worktreeLabel).toBe('issue-251')
    }
  })

  it('renders Desktop and Remote Web outgoing CLI-agent bubbles with zero inline styles, Desktop navigation button, and Remote Web omission', () => {
    const item: Extract<AgentTranscriptItem, { kind: 'outgoing_cli_agent_message' }> = {
      kind: 'outgoing_cli_agent_message',
      id: '301',
      text: 'Please fix **parser** edge cases in `lexer.ts`.',
      cliAgentId: 'cli-ui-42',
      cliAgentName: 'Parser Fix Session',
      harnessId: 'claude',
      harnessName: 'Claude Code',
      templateName: 'Backend Coder',
      branch: 'fix/parser',
      repoLabel: 'opengit',
      worktreeLabel: 'fix-parser',
      deliveryKind: 'started',
      toolName: 'start_cli_agent',
      toolCallId: 'tc-ui-1',
      at: 1_735_000_000_000,
    }

    const desktopHtml = renderToStaticMarkup(
      createElement(BotTranscriptItem, {
        item,
        showThinking: false,
        botId: 'bot-1',
        botName: 'Lead Bot',
        botHomeDir: '/tmp/bot-1',
        onTogglePin: vi.fn(),
        onQuote: vi.fn(),
        onOpenCliSession: vi.fn(),
        onPreviewImage: vi.fn(),
        onOpenFile: vi.fn(),
      }),
    )
    expect(desktopHtml).toContain('data-testid="bot-message-outgoing-cli"')
    expect(desktopHtml).toContain('To Parser Fix Session')
    expect(desktopHtml).toContain('cli-ui-42')
    expect(desktopHtml).toContain('Backend Coder · Claude Code')
    expect(desktopHtml).toContain('opengit · fix-parser · fix/parser')
    expect(desktopHtml).toContain('Started')
    expect(desktopHtml).toContain('data-testid="bot-outgoing-cli-open-btn"')
    expect(desktopHtml).toContain('Open CLI session')
    expect(desktopHtml).toContain('data-testid="bot-pin-btn"')
    expect(desktopHtml).toContain('data-testid="bot-quote-btn"')
    expect(desktopHtml).not.toMatch(/\sstyle="/)

    // Read-only Team drawer suppresses pin/quote while keeping Open CLI session and Copy!
    const drawerHtml = renderToStaticMarkup(
      createElement(BotTranscriptItem, {
        item,
        showThinking: false,
        botId: 'bot-1',
        botName: 'Lead Bot',
        botHomeDir: '/tmp/bot-1',
        readOnly: true,
        onTogglePin: vi.fn(),
        onQuote: vi.fn(),
        onOpenCliSession: vi.fn(),
        onPreviewImage: vi.fn(),
        onOpenFile: vi.fn(),
      }),
    )
    expect(drawerHtml).toContain('data-testid="bot-outgoing-cli-open-btn"')
    expect(drawerHtml).toContain('data-testid="bot-copy-btn"')
    expect(drawerHtml).not.toContain('data-testid="bot-pin-btn"')
    expect(drawerHtml).not.toContain('data-testid="bot-quote-btn"')
    expect(drawerHtml).not.toMatch(/\sstyle="/)

    // Remote Web cleanly omits Open CLI session button and has zero inline styles!
    const remoteHtml = renderToStaticMarkup(
      createElement(TranscriptBubble, {
        item,
        showThinking: false,
        botId: 'bot-1',
        botName: 'Lead Bot',
        highlighted: false,
        onTogglePin: vi.fn(),
        onQuote: vi.fn(),
        onJumpToMessage: vi.fn(),
        onAnswerApproval: vi.fn(),
        onPreviewImage: vi.fn(),
        onInspectAttachment: vi.fn(),
      }),
    )
    expect(remoteHtml).toContain('data-testid="bot-message-outgoing-cli"')
    expect(remoteHtml).toContain('To Parser Fix Session')
    expect(remoteHtml).toContain('cli-ui-42')
    expect(remoteHtml).toContain('Started')
    expect(remoteHtml).toContain('data-testid="bot-pin-btn"')
    expect(remoteHtml).toContain('data-testid="bot-quote-btn"')
    expect(remoteHtml).not.toContain('bot-outgoing-cli-open-btn')
    expect(remoteHtml).not.toContain('Open CLI session')
    expect(remoteHtml).not.toMatch(/\sstyle="/)
  })
})
