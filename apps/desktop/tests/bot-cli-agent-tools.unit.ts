import { execFileSync } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MAX_SESSION_NAME_LENGTH } from '../src/shared/agents'
import { toolInput, toolSummary } from '../src/shared/agentChat'
import { DEFAULT_SETTINGS, mergeSettings } from '../src/shared/settings'
import { isToolAllowedByPermissions, WORKFLOW_DEFAULT_PERMISSIONS } from '../src/shared/workflows'
import {
  CLI_AGENT_BOT_TOOL_NAMES,
  CLI_AGENT_MUTATING_TOOL_NAMES,
  CLI_AGENT_READ_TOOL_NAMES,
  registerCliAgentBotTools,
} from '../src/main/botCliAgentTools'
import {
  BOT_TOOL_CATEGORIES,
  BotToolRegistry,
  defaultApprovalForCategory,
  defaultBotProfileIdentity,
  defaultScopeForCategory,
  evaluateRegisteredBotToolPolicy,
  type BotToolAuditInput,
  type BotToolContext,
} from '../src/main/botToolRegistry'
import { CLI_AGENT_STREAM_KIND } from '../src/shared/cliAgents'
import { generateUuidV7 } from '../src/shared/uuid'
import { TRANSCRIPT_PARSER_VERSIONS } from '../src/main/cliAgentTranscript'
import { createSharedOpengitDb, openOpengitDb } from '../src/main/db/opengitDb'
import { createCliAgentsService } from '../src/main/cliAgents'
import { createCliAgentTemplatesService } from '../src/main/cliAgentTemplates'
import {
  createCliAgentRuntime,
  DEFAULT_WAIT_TIMEOUT_SECONDS,
  MAX_WAIT_TIMEOUT_SECONDS,
} from '../src/main/cliAgentRuntime'
import { createBotMcpBridgeServer } from '../src/main/botMcpBridge'
import { createEventBus } from '../src/main/events'
import { createGitApi } from '../src/main/git'
import { createRepoPinsStore } from '../src/main/repoPins'
import { RepoManager } from '../src/main/repos'
import { createSavedAgentSessionsStore } from '../src/main/savedAgentSessions'
import { captureLaunchConfigForTerminal, formatPtyPromptPayload, scheduleRunWhenReady } from '../src/main/terminal'

const tempDirs: string[] = []
const closeables: Array<() => void> = []

async function makeTempDir(prefix = 'opengit-bot-cli-tools-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function gitSync(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim()
}

async function setupToolPlatform(options?: {
  maxConcurrentPerBot?: number
  recordConversations?: boolean
  deferRunWhenReady?: boolean
  runWhenReadyFallbackMs?: number
  runWhenReadySettleMs?: number
}) {
  const dataDir = await makeTempDir('opengit-bot-cli-data-')
  const repoParent = await makeTempDir('opengit-bot-cli-repo-')
  const repoDir = path.join(repoParent, 'project')
  await fs.mkdir(repoDir, { recursive: true })
  gitSync(repoDir, ['init', '-b', 'main'])
  gitSync(repoDir, ['config', 'user.name', 'Test'])
  gitSync(repoDir, ['config', 'user.email', 'test@example.com'])
  await fs.writeFile(path.join(repoDir, 'README.md'), '# project\n')
  gitSync(repoDir, ['add', 'README.md'])
  gitSync(repoDir, ['commit', '-m', 'Initial'])
  const realRepoDir = await fs.realpath(repoDir)

  const sharedDb = createSharedOpengitDb({
    filePath: () => path.join(dataDir, 'opengit.sqlite'),
  })
  sharedDb.open()
  const eventBus = createEventBus({ sharedDb })
  const cliAgents = createCliAgentsService({ dataDir: () => dataDir, sharedDb, eventBus })
  cliAgents.setRecordingEnabled(options?.recordConversations ?? true)
  cliAgents.open()

  let termSeq = 0
  const liveTerms = new Map<
    string,
    {
      cwd: string
      writes: string[]
      startupCommands: string[]
      hasOutput: boolean
      dataListeners: Set<(data: string) => void>
      exitListeners: Set<(info?: { exitCode?: number | null; signal?: number; reason?: string }) => void>
    }
  >()
  const notifyTermExit = (
    s: {
      dataListeners: Set<(data: string) => void>
      exitListeners: Set<(info?: { exitCode?: number | null; signal?: number; reason?: string }) => void>
    },
    info: { exitCode?: number | null; signal?: number; reason?: string },
  ) => {
    for (const listener of [...s.exitListeners]) listener(info)
    s.exitListeners.clear()
    s.dataListeners.clear()
  }
  const emitTermOutput = (id: string, data: string) => {
    const s = liveTerms.get(id)
    if (!s) return
    s.hasOutput = true
    for (const listener of [...s.dataListeners]) listener(data)
  }
  const simulateTermExit = (id: string, exitCode: number | null, reason?: string) => {
    const s = liveTerms.get(id)
    if (!s) return
    liveTerms.delete(id)
    notifyTermExit(s, { exitCode, ...(reason ? { reason } : {}) })
    cliAgents.terminalHooks.handleTerminalClosed(id, exitCode, reason)
  }
  const terminal = {
    api: {
      async open(cwd: string, _size?: { cols: number; rows: number }, agent?: Parameters<typeof captureLaunchConfigForTerminal>[1]) {
        const id = `t-${++termSeq}`
        const statusSettings = agent?.hooks ? `/tmp/${id}.settings.json` : undefined
        liveTerms.set(id, {
          cwd,
          writes: [],
          startupCommands: [],
          hasOutput: !options?.deferRunWhenReady,
          dataListeners: new Set(),
          exitListeners: new Set(),
        })
        const config = agent ? captureLaunchConfigForTerminal(cwd, agent, statusSettings, 'darwin') : null
        const registrationInput = agent
          ? {
              cwd,
              repoPath: agent.repoPath ?? cwd,
              worktreePath: agent.worktreePath ?? null,
              branch: agent.branch ?? null,
              harnessId: agent.harnessId ?? 'custom',
              task: agent.task ?? null,
              sessionName: agent.sessionName ?? null,
              harnessSessionId: agent.harnessSessionId ?? null,
              initialStatus: agent.initialStatus,
              ...(agent.initialActivity !== undefined ? { activity: agent.initialActivity } : {}),
              config,
              origin: agent.launch?.origin,
              launchedByBotId: agent.launch?.launchedByBotId,
            }
          : null
        const registered =
          agent && registrationInput
            ? agent.resumeCliAgentId
              ? cliAgents.terminalHooks.resumeFromTerminal(id, agent.resumeCliAgentId, registrationInput)
              : cliAgents.terminalHooks.createFromTerminal(id, registrationInput)
            : null
        return {
          id,
          pid: 20_000 + termSeq,
          shell: 'zsh',
          ...(statusSettings ? { agentStatus: { settings: statusSettings } } : {}),
          ...(registered ? { cliAgentId: registered.id } : {}),
        }
      },
      write: (id: string, data: string) => {
        liveTerms.get(id)?.writes.push(data)
      },
      resize: () => {},
      close: (id: string) => {
        const s = liveTerms.get(id)
        if (!s) return
        liveTerms.delete(id)
        notifyTermExit(s, { exitCode: null, reason: 'terminal_closed' })
        cliAgents.terminalHooks.handleTerminalClosed(id)
      },
      clipboardFiles: async () => [],
      stageSessionFiles: async (input: { prompt?: string }) => ({ attachments: [], prompt: input.prompt ?? '' }),
    },
    isLive: (id: string) => liveTerms.has(id),
    runWhenReady: (id: string, command: string, opts?: { fallbackMs?: number; settleMs?: number }) => {
      const s = liveTerms.get(id)
      if (!s) {
        return {
          promise: Promise.reject(new Error('Terminal exited before the startup command could be written.')),
          cancel: () => undefined,
        }
      }
      return scheduleRunWhenReady(
        {
          hasOutput: s.hasOutput,
          isLive: () => liveTerms.get(id) === s,
          onData: (listener) => {
            s.dataListeners.add(listener)
            return () => {
              s.dataListeners.delete(listener)
            }
          },
          onExit: (listener) => {
            s.exitListeners.add(listener)
            return () => {
              s.exitListeners.delete(listener)
            }
          },
          write: (data) => {
            s.startupCommands.push(command)
            s.writes.push(data)
          },
        },
        command,
        opts,
      )
    },
    writePrompt: async (id: string, text: string) => {
      const s = liveTerms.get(id)
      if (!s) return false
      const { payload } = formatPtyPromptPayload(text)
      s.writes.push(payload, '\r')
      return true
    },
    closeWithReason: (id: string, reason?: string) => {
      const s = liveTerms.get(id)
      if (!s) return false
      liveTerms.delete(id)
      notifyTermExit(s, { exitCode: null, ...(reason ? { reason } : {}) })
      cliAgents.terminalHooks.handleTerminalClosed(id, null, reason)
      return true
    },
  }

  const repos = new RepoManager(() => undefined)
  const git = createGitApi({ repos, onProgress: () => undefined })
  const repoPins = createRepoPinsStore({ dataDir: () => dataDir })
  const savedSessions = createSavedAgentSessionsStore({ dataDir: () => dataDir })
  let settings = mergeSettings(DEFAULT_SETTINGS, {
    agents: {
      recordConversations: options?.recordConversations ?? true,
      configs: { claude: { allowAllTools: true, defaultModel: 'sonnet' } },
    },
  })

  const app = {
    getOpenTabs: async () => ({ repoPaths: [realRepoDir], activeTab: { kind: 'repo' as const, repoPath: realRepoDir } }),
    getRecentRepos: async () => [{ path: realRepoDir, name: 'project', lastOpened: Date.now() }],
    getFavorites: async () => [],
    getWorkspaces: async () => [],
    getSettings: async () => settings,
    updateSettings: async (patch: Parameters<typeof mergeSettings>[1]) => {
      settings = mergeSettings(settings, patch)
      return settings
    },
    listAgents: async () => [
      { id: 'claude', name: 'Claude Code', command: 'claude', available: true },
      { id: 'antigravity', name: 'Antigravity CLI', command: 'agy', available: true },
      { id: 'codex', name: 'Codex', command: 'codex', available: false },
    ],
    agentPlugins: async () => [],
    installAgentPlugin: async () => undefined,
    trustAgentWorkspace: async (_agentId: string, cwd: string) => ({ paths: [cwd] }),
    getRepoPins: () => repoPins.getAll(),
  }

  const templates = createCliAgentTemplatesService({
    sharedDb,
    eventBus,
    listBots: () => [{ id: 'bot-alpha', name: 'Alpha' }],
    listAvailableAgents: () => app.listAgents(),
  })
  await templates.api.create({
    name: 'Claude Tool Template',
    about: 'Default Claude template for bot CLI agent tool tests',
    harnessId: 'claude',
    model: 'sonnet',
    assignToAllBots: true,
  })
  await templates.api.create({
    name: 'Antigravity Tool Template',
    about: 'Default Antigravity template for bot CLI agent tool tests',
    harnessId: 'antigravity',
    model: 'gemini-3-pro',
    assignToAllBots: true,
  })

  const runtime = createCliAgentRuntime({
    cliAgents,
    templates,
    profileDataDir: () => dataDir,
    terminal,
    repos,
    git,
    app,
    repoPins,
    savedSessions,
    eventBus,
    maxConcurrentPerBot: options?.maxConcurrentPerBot ?? 5,
    timings: {
      runWhenReadyFallbackMs: options?.runWhenReadyFallbackMs ?? 10,
      runWhenReadySettleMs: options?.runWhenReadySettleMs ?? 0,
      promptSubmitDelayMs: 0,
      resumeMessageReadyTimeoutMs: 50,
      resumeMessageFallbackDelayMs: 10,
    },
  })

  const registry = new BotToolRegistry()
  registerCliAgentBotTools(registry, { cliAgents, runtime })

  const audits: BotToolAuditInput[] = []
  const ctx: BotToolContext = {
    botId: 'bot-alpha',
    botName: 'Alpha',
    homeDir: dataDir,
    profileIdentity: defaultBotProfileIdentity(),
    emit: () => undefined,
  }

  closeables.push(() => {
    runtime.shutdown()
    cliAgents.shutdown()
    repos.close()
    eventBus.dispose()
    sharedDb.close()
  })

  return {
    dataDir,
    repoDir: realRepoDir,
    git,
    cliAgents,
    runtime,
    savedSessions,
    registry,
    audits,
    ctx,
    liveTerms,
    emitTermOutput,
    simulateTermExit,
    exec: (name: string, args: unknown) =>
      registry.executeTool(name, args, ctx, { recordAudit: (entry) => audits.push(entry) }),
  }
}

afterEach(async () => {
  for (const close of closeables.splice(0).reverse()) {
    try {
      close()
    } catch {
      // Ignore cleanup errors.
    }
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

describe('cli-agents tool category, policy, permissions, and summaries', () => {
  it('registers all 9 tools in cli-agents category with correct readOnlySafe/mutating/approval/scope and workflow permission gating', async () => {
    expect(BOT_TOOL_CATEGORIES).toContain('cli-agents')
    expect(defaultApprovalForCategory('cli-agents')).toBe('none')
    expect(defaultScopeForCategory('cli-agents')).toBe('workspace')

    const h = await setupToolPlatform()
    expect(h.registry.names({ category: 'cli-agents' })).toEqual([...CLI_AGENT_BOT_TOOL_NAMES])

    for (const name of CLI_AGENT_READ_TOOL_NAMES) {
      const entry = h.registry.get(name)!
      expect(entry).toMatchObject({
        category: 'cli-agents',
        scope: name === 'list_cli_agent_templates' ? 'bot' : 'workspace',
        approval: 'none',
        readOnlySafe: true,
        mutating: false,
      })
      const policy = evaluateRegisteredBotToolPolicy(entry, name, {}, { botId: 'bot-alpha' })
      expect(policy).toMatchObject({ decision: 'allow', effectiveApproval: 'none', mutating: false })
      // Excluded from default workflow permissions (`opengit-read:*`).
      expect(isToolAllowedByPermissions(WORKFLOW_DEFAULT_PERMISSIONS, name, 'cli-agents')).toBe(false)
      expect(isToolAllowedByPermissions(['cli-agents:*'], name, 'cli-agents')).toBe(true)
    }

    for (const name of CLI_AGENT_MUTATING_TOOL_NAMES) {
      const entry = h.registry.get(name)!
      expect(entry).toMatchObject({
        category: 'cli-agents',
        scope: 'workspace',
        approval: 'none',
        readOnlySafe: false,
        mutating: true,
      })
      const policy = evaluateRegisteredBotToolPolicy(entry, name, {}, { botId: 'bot-alpha' })
      expect(policy).toMatchObject({ decision: 'allow', effectiveApproval: 'none', mutating: true })
      expect(isToolAllowedByPermissions(WORKFLOW_DEFAULT_PERMISSIONS, name, 'cli-agents')).toBe(false)
      expect(isToolAllowedByPermissions(['cli-agents:*'], name, 'cli-agents')).toBe(true)
      expect(isToolAllowedByPermissions([name], name, 'cli-agents')).toBe(true)
    }

    // Concise transcript chips & expanded inputs.
    expect(toolSummary('start_cli_agent', { agent: 'claude', repoPath: '/repos/demo', newBranch: 'feat/x', task: 'Fix bug' })).toBe(
      'claude · demo · feat/x · Fix bug',
    )
    expect(
      toolSummary('start_cli_agent', {
        agent: 'claude',
        repoPath: '/repos/demo',
        newBranch: 'feat/x',
        sessionName: '  Auth\nAudit  ',
        task: 'Fix bug',
      }),
    ).toBe('claude · demo · feat/x · Auth Audit · Fix bug')
    const startEntry = h.registry.get('start_cli_agent')!
    expect(startEntry.kind).toBe('custom')
    if (startEntry.kind === 'custom') {
      expect(startEntry.tool.promptSnippet).toContain('sessionName')
      expect(startEntry.tool.description).toContain('sessionName')
      const sessionNameSchema = (startEntry.tool.parameters as { properties?: Record<string, Record<string, unknown>> }).properties?.sessionName
      expect(sessionNameSchema).toMatchObject({ type: 'string', maxLength: MAX_SESSION_NAME_LENGTH })
    }
    const waitEntry = h.registry.get('wait_cli_agent')!
    expect(waitEntry.kind).toBe('custom')
    if (waitEntry.kind === 'custom') {
      const timeoutSchema = (waitEntry.tool.parameters as { properties?: Record<string, Record<string, unknown>> }).properties
        ?.timeoutSeconds
      expect(timeoutSchema).toMatchObject({
        type: 'integer',
        minimum: 1,
        maximum: 600,
      })
      expect(timeoutSchema?.description).toContain('1–600')
      expect(timeoutSchema?.description).toContain('default 30')
      expect(waitEntry.tool.promptSnippet).toContain('30s')
      expect(waitEntry.tool.promptSnippet).toContain('600s')
      expect(waitEntry.tool.promptSnippet).toContain('10 minutes')
      expect(waitEntry.tool.promptSnippet).toContain('watch_cli_agent')
      expect(waitEntry.tool.promptSnippet).not.toContain('120s')
      expect(waitEntry.tool.description).toContain('30s')
      expect(waitEntry.tool.description).toContain('600s')
      expect(waitEntry.tool.description).toContain('10 minutes')
      expect(waitEntry.tool.description).toContain('watch_cli_agent')
      expect(waitEntry.tool.description).not.toContain('120s')
    }
    expect(toolSummary('send_cli_agent_message', { cliAgentId: 'a1', text: 'Commit and push' })).toBe('a1: Commit and push')
    expect(toolSummary('close_cli_agent', { cliAgentId: 'a1' })).toBe('a1')
    expect(toolInput('close_cli_agent', { cliAgentId: 'a1' })).toBeUndefined()
    expect(toolSummary('remove_cli_worktree', { worktreePath: '/repos/demo.worktrees/feat-x', deleteBranch: true, force: true })).toBe(
      'feat-x (deleteBranch, force)',
    )
    expect(h.registry.get('stop_cli_agent')).toBeUndefined()
    const closeEntry = h.registry.get('close_cli_agent')!
    expect(closeEntry.kind).toBe('custom')
    if (closeEntry.kind === 'custom') {
      const schema = closeEntry.tool.parameters as {
        properties?: Record<string, Record<string, unknown>>
        required?: string[]
        additionalProperties?: boolean
      }
      expect(Object.keys(schema.properties ?? {})).toEqual(['cliAgentId'])
      expect(schema.properties?.cliAgentId).toMatchObject({ type: 'string' })
      expect(schema.required).toEqual(['cliAgentId'])
      expect(schema.additionalProperties).toBe(false)
      expect(closeEntry.tool.category).toBe('cli-agents')
      expect(closeEntry.tool.scope).toBe('workspace')
      expect(closeEntry.tool.mutating).toBe(true)
      expect(closeEntry.tool.readOnlySafe).toBe(false)
      expect(closeEntry.tool.approval).toBe('none')
      expect(closeEntry.tool.promptSnippet).toContain('remove_cli_worktree')
      expect(closeEntry.tool.description).toContain('remove_cli_worktree')
      expect(closeEntry.tool.description).not.toContain('stop_cli_agent')
    }
    const removeWtEntry = h.registry.get('remove_cli_worktree')!
    expect(removeWtEntry.kind).toBe('custom')
    if (removeWtEntry.kind === 'custom') {
      expect(removeWtEntry.tool.promptSnippet).not.toContain('stop_cli_agent')
      expect(removeWtEntry.tool.description).toContain('close_cli_agent')
      expect(removeWtEntry.tool.description).not.toContain('stop_cli_agent')
      expect(removeWtEntry.tool.description).toContain('deleteRemoteBranches')
      expect(removeWtEntry.tool.description).toMatch(/explicitly authorized/i)
    }
    expect(toolInput('send_cli_agent_message', { cliAgentId: 'a1', text: 'Line 1\nLine 2' }, 'a1: Line 1 Line 2')).toBe(
      'a1:\nLine 1\nLine 2',
    )
  })
})

describe('cli-agents bot tools end-to-end execution & guardrails', () => {
  it('runs the full follow-up workflow (start -> wait idle -> send follow-up -> read messages -> stop -> resume -> remove) with proper auditing', async () => {
    const h = await setupToolPlatform()

    // 1. list_cli_agents (read-only: zero audit entries, reports availableAgents).
    const initialList = await h.exec('list_cli_agents', {})
    expect(initialList.isError).toBeFalsy()
    expect((initialList.details as { availableAgents: Array<{ id: string }> }).availableAgents).toEqual([
      { id: 'claude', name: 'Claude Code' },
      { id: 'antigravity', name: 'Antigravity CLI' },
    ])
    expect(h.audits).toHaveLength(0)

    // 2. start_cli_agent rejects per-call model/allowAllTools/raw-agent overrides.
    const overrideErr = await h.exec('start_cli_agent', {
      repoPath: h.repoDir,
      template: 'Claude Tool Template',
      model: 'opus',
    })
    expect(overrideErr.isError).toBe(true)
    expect((overrideErr.details as { code?: string }).code).toBe('invalid_input')

    // 3. start_cli_agent launches managed session in new worktree and audits under bot scope.
    const started = await h.exec('start_cli_agent', {
      repoPath: h.repoDir,
      template: 'Claude Tool Template',
      task: 'Implement fix for issue 42',
      newBranch: 'feat/issue-42',
    })
    expect(started.isError).toBeFalsy()
    const startDetails = started.details as { cliAgentId: string; terminalId: string; worktreePath: string }
    expect(startDetails.cliAgentId).toBeTruthy()
    expect(startDetails.worktreePath).toBeTruthy()
    expect(h.audits.some((a) => a.toolName === 'start_cli_agent' && a.botId === 'bot-alpha' && a.ok)).toBe(true)

    // 4. wait_cli_agent times out when agent stays working, then resolves immediately on idle transition.
    const waitTimeout = await h.runtime.waitSession(startDetails.cliAgentId, { timeoutMs: 30, until: 'idle_or_ended' })
    expect(waitTimeout.timedOut).toBe(true)
    expect(waitTimeout.lifecycle).toBe('working')

    // Simulate harness hook completing turn 1 and reporting session id + assistant message (with ANSI & secret to verify stripping/redaction).
    setTimeout(() => {
      h.cliAgents.handleHookNote(startDetails.terminalId, {
        status: { activity: 'ready', detail: 'Turn 1 done', at: Date.now() },
        agentName: 'Claude Code',
        sessionId: 'claude-42',
        rawNote: {
          hook_event_name: 'Stop',
          session_id: 'claude-42',
          last_assistant_message: '\x1b[32mDone fixing\x1b[0m using token sk-ant-secret1234567890abcdef',
        },
      })
    }, 15)

    const waitIdle = await h.exec('wait_cli_agent', { cliAgentId: startDetails.cliAgentId, timeoutSeconds: 5 })
    expect(waitIdle.isError).toBeFalsy()
    expect((waitIdle.details as { timedOut: boolean; lifecycle: string }).timedOut).toBe(false)
    expect((waitIdle.details as { lifecycle: string }).lifecycle).toBe('idle')

    // 5. get_cli_agent and read_cli_agent_messages strip ANSI and redact secrets (and emit NO audit entries).
    const auditsBeforeReads = h.audits.length
    const got = await h.exec('get_cli_agent', { cliAgentId: startDetails.cliAgentId })
    expect(got.isError).toBeFalsy()
    expect((got.details as { origin: string; launchedByBotId: string; resumable: boolean }).origin).toBe('bot')
    expect((got.details as { launchedByBotId: string }).launchedByBotId).toBe('bot-alpha')
    expect((got.details as { resumable: boolean }).resumable).toBe(true)

    const msgs = await h.exec('read_cli_agent_messages', { cliAgentId: startDetails.cliAgentId, limit: 10 })
    expect(msgs.isError).toBeFalsy()
    expect(msgs.text).not.toContain('\x1b[32m')
    expect(msgs.text).not.toContain('sk-ant-secret1234567890abcdef')
    expect(msgs.text).toContain('[redacted]')
    expect(msgs.text).toContain('Done fixing')
    expect(h.audits.length).toBe(auditsBeforeReads)

    // 6. send_cli_agent_message sends follow-up prompt ("commit, fast-forward main, close issue").
    const followUp = await h.exec('send_cli_agent_message', {
      cliAgentId: startDetails.cliAgentId,
      text: 'Commit your changes, fast-forward main, and close the issue.',
    })
    expect(followUp.isError).toBeFalsy()
    expect((followUp.details as { accepted: boolean }).accepted).toBe(true)

    // Simulate harness receiving prompt and completing turn 2.
    h.cliAgents.handleHookNote(startDetails.terminalId, {
      status: { activity: 'working', detail: 'Working on commit', at: Date.now() },
      agentName: 'Claude Code',
      sessionId: 'claude-42',
      rawNote: {
        hook_event_name: 'UserPromptSubmit',
        session_id: 'claude-42',
        prompt: 'Commit your changes, fast-forward main, and close the issue.',
      },
    })
    h.cliAgents.handleHookNote(startDetails.terminalId, {
      status: { activity: 'ready', detail: 'Finished', at: Date.now() },
      agentName: 'Claude Code',
      sessionId: 'claude-42',
      rawNote: {
        hook_event_name: 'Stop',
        session_id: 'claude-42',
        last_assistant_message: 'Committed and fast-forwarded main.',
      },
    })

    const finalMsgs = await h.exec('read_cli_agent_messages', {
      cliAgentId: startDetails.cliAgentId,
      roles: ['assistant'],
      kinds: ['text'],
    })
    expect(finalMsgs.text).toContain('Committed and fast-forwarded main.')

    // 7. close_cli_agent (idempotent, terminal_closed, no Paused row).
    const closed = await h.exec('close_cli_agent', { cliAgentId: startDetails.cliAgentId })
    expect(closed.isError).toBeFalsy()
    expect((closed.details as { closed: boolean; alreadyEnded: boolean; exitReason: string; resumable: boolean })).toMatchObject({
      closed: true,
      alreadyEnded: false,
      exitReason: 'terminal_closed',
      resumable: true,
    })
    expect(await h.savedSessions.list()).toHaveLength(0)

    // 8. resume_cli_agent on stopped session -> reopens the SAME cliAgentId with no duplicate row!
    const resumePromise = h.exec('resume_cli_agent', {
      cliAgentId: startDetails.cliAgentId,
      message: 'Verify status',
    })
    let readyTerminalId = ''
    for (let attempt = 0; attempt < 100; attempt++) {
      readyTerminalId = h.cliAgents.getTerminalIdForAgent(startDetails.cliAgentId) ?? ''
      if (readyTerminalId && (h.liveTerms.get(readyTerminalId)?.startupCommands.length ?? 0) > 0) break
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    h.cliAgents.handleHookNote(readyTerminalId, {
      status: { activity: 'ready', detail: 'Ready to resume', at: Date.now() },
      agentName: 'Claude Code',
      sessionId: 'claude-42',
      rawNote: { hook_event_name: 'SessionStart', source: 'resume', session_id: 'claude-42' },
    })
    const resumed = await resumePromise
    expect(resumed.isError).toBeFalsy()
    const resumedDetails = resumed.details as { cliAgentId: string; previousCliAgentId: string }
    expect(resumedDetails.cliAgentId).toBe(startDetails.cliAgentId)
    expect(resumedDetails.previousCliAgentId).toBe(startDetails.cliAgentId)

    // list_cli_agents, get_cli_agent, and wait_cli_agent all see the single reopened session under the same id.
    const listedAfterResume = await h.exec('list_cli_agents', {})
    expect((listedAfterResume.details as { total: number; agents: Array<{ cliAgentId: string; live: boolean }> }).total).toBe(1)
    expect((listedAfterResume.details as { agents: Array<{ cliAgentId: string; live: boolean }> }).agents[0]).toMatchObject({
      cliAgentId: startDetails.cliAgentId,
      live: true,
    })

    const inspectedAfterResume = await h.exec('get_cli_agent', { cliAgentId: startDetails.cliAgentId })
    expect(inspectedAfterResume.isError).toBeFalsy()
    expect(inspectedAfterResume.details).toMatchObject({
      cliAgentId: startDetails.cliAgentId,
      live: true,
      lifecycle: 'working',
      exitCode: null,
      exitReason: null,
    })

    const resumedTerminalId = (resumed.details as { terminalId: string }).terminalId
    setTimeout(() => {
      h.cliAgents.handleHookNote(resumedTerminalId, {
        status: { activity: 'working', detail: 'On: Verify status', at: Date.now() },
        agentName: 'Claude Code',
        sessionId: 'claude-42',
        rawNote: { hook_event_name: 'UserPromptSubmit', session_id: 'claude-42', prompt: 'Verify status' },
      })
    }, 10)
    setTimeout(() => {
      h.cliAgents.handleHookNote(resumedTerminalId, {
        status: { activity: 'done', detail: 'Finished', at: Date.now() },
        agentName: 'Claude Code',
        sessionId: 'claude-42',
        rawNote: { hook_event_name: 'Stop', session_id: 'claude-42', last_assistant_message: 'Status verified.' },
      })
    }, 25)

    const waitedAfterResume = await h.exec('wait_cli_agent', {
      cliAgentId: startDetails.cliAgentId,
      until: 'idle_or_ended',
      timeoutSeconds: 2,
    })
    expect(waitedAfterResume.isError).toBeFalsy()
    expect(waitedAfterResume.details).toMatchObject({
      cliAgentId: startDetails.cliAgentId,
      live: true,
      lifecycle: 'idle',
      liveActivity: 'done',
    })

    // 9. remove_cli_worktree refuses while resumed agent is still live, succeeds with force: true.
    const refused = await h.exec('remove_cli_worktree', {
      repoPath: h.repoDir,
      worktreePath: startDetails.worktreePath,
      deleteBranch: true,
    })
    expect(refused.isError).toBe(true)
    expect((refused.details as { refused: boolean }).refused).toBe(true)

    const cleaned = await h.exec('remove_cli_worktree', {
      repoPath: h.repoDir,
      worktreePath: startDetails.worktreePath,
      deleteBranch: true,
      force: true,
    })
    expect(cleaned.isError).toBeFalsy()
    expect((cleaned.details as { removed: boolean; deletedBranch: string }).removed).toBe(true)
    expect((cleaned.details as { deletedBranch: string }).deletedBranch).toBe('feat/issue-42')
  })

  it('explains clearly when conversation recording is disabled and supports list pagination & filters', async () => {
    const h = await setupToolPlatform({ recordConversations: false })

    const s1 = await h.exec('start_cli_agent', {
      repoPath: h.repoDir,
      worktreePath: h.repoDir,
      template: 'Claude Tool Template',
      task: 'Alpha task',
      sessionName: 'Alpha',
    })
    const s2 = await h.exec('start_cli_agent', {
      repoPath: h.repoDir,
      worktreePath: h.repoDir,
      template: 'Claude Tool Template',
      task: 'Beta task',
      sessionName: 'Beta',
    })
    const id1 = (s1.details as { cliAgentId: string }).cliAgentId
    const id2 = (s2.details as { cliAgentId: string }).cliAgentId

    const readDisabled = await h.exec('read_cli_agent_messages', { cliAgentId: id1 })
    expect(readDisabled.isError).toBeFalsy()
    expect(readDisabled.text).toContain('recording is currently disabled')
    expect((readDisabled.details as { recordingDisabled: boolean }).recordingDisabled).toBe(true)

    await h.exec('close_cli_agent', { cliAgentId: id1 })

    const liveOnly = await h.exec('list_cli_agents', { liveOnly: true })
    expect((liveOnly.details as { agents: Array<{ cliAgentId: string }> }).agents.map((a) => a.cliAgentId)).toEqual([id2])

    const paged = await h.exec('list_cli_agents', { limit: 1, offset: 0 })
    expect((paged.details as { total: number; hasMore: boolean; agents: unknown[] }).total).toBe(2)
    expect((paged.details as { hasMore: boolean }).hasMore).toBe(true)

    const searched = await h.exec('list_cli_agents', { search: 'alpha' })
    expect((searched.details as { agents: Array<{ cliAgentId: string }> }).agents.map((a) => a.cliAgentId)).toEqual([id1])
  })

  it('exposes pendingTurn from wait_cli_agent while the initial task is pending', async () => {
    const h = await setupToolPlatform()
    const started = await h.exec('start_cli_agent', {
      repoPath: h.repoDir,
      worktreePath: h.repoDir,
      template: 'Claude Tool Template',
      task: 'Keep this turn pending for the wait result',
    })
    expect(started.isError).toBeFalsy()
    const { cliAgentId } = started.details as { cliAgentId: string }

    const waited = await h.exec('wait_cli_agent', { cliAgentId, timeoutSeconds: 1 })

    expect(waited.isError).toBeFalsy()
    expect(waited.details).toMatchObject({
      cliAgentId,
      lifecycle: 'working',
      pendingTurn: true,
      timedOut: true,
    })
    expect(waited.text).toContain('Pending turn: yes')
    await h.exec('close_cli_agent', { cliAgentId })
  })

  it('never reports working in wait_cli_agent, get_cli_agent, or list_cli_agents text or details for a session stopped while working', async () => {
    const h = await setupToolPlatform()

    const started = await h.exec('start_cli_agent', {
      repoPath: h.repoDir,
      worktreePath: h.repoDir,
      template: 'Claude Tool Template',
      task: 'Investigate flaky job',
    })
    expect(started.isError).toBeFalsy()
    const { cliAgentId, terminalId } = started.details as { cliAgentId: string; terminalId: string }

    // Put the live session into active working state via hook note.
    h.cliAgents.handleHookNote(terminalId, {
      status: { activity: 'working', detail: 'Running build', at: Date.now() },
      agentName: 'Claude Code',
      sessionId: 'claude-stopped-working',
    })

    // Close the session while wait_cli_agent is waiting.
    let closePromise: Promise<unknown> | null = null
    setTimeout(() => {
      closePromise = h.exec('close_cli_agent', { cliAgentId })
    }, 15)

    const waitRes = await h.exec('wait_cli_agent', {
      cliAgentId,
      timeoutSeconds: 5,
      until: 'idle_or_ended',
    })
    await closePromise
    await h.savedSessions.list()
    expect(waitRes.isError).toBeFalsy()
    expect(waitRes.text).toContain(`CLI agent ${cliAgentId}: ended`)
    expect(waitRes.text).toContain('timedOut=false')
    expect(waitRes.text).toContain('changed=true')
    expect(waitRes.text).not.toMatch(/\bworking\b/i)
    expect(waitRes.details).toMatchObject({
      cliAgentId,
      status: 'idle',
      lifecycle: 'ended',
      live: false,
      liveActivity: null,
      timedOut: false,
      changed: true,
      exitReason: 'terminal_closed',
    })

    // get_cli_agent text & details must also report ended/idle with live=false, liveActivity=null.
    const getRes = await h.exec('get_cli_agent', { cliAgentId })
    expect(getRes.isError).toBeFalsy()
    expect(getRes.text).toContain('Lifecycle: ended | Live terminal: no')
    expect(getRes.text).not.toContain('(working)')
    expect(getRes.details).toMatchObject({
      cliAgentId,
      status: 'idle',
      lifecycle: 'ended',
      live: false,
      liveActivity: null,
      ended: true,
    })

    // list_cli_agents must report ended/idle and exclude the ended session from status='working'.
    const listAll = await h.exec('list_cli_agents', {})
    expect(listAll.isError).toBeFalsy()
    expect(listAll.text).toContain('ended')
    expect(listAll.text).not.toMatch(/\|\s*working\b/)
    const summary = (listAll.details as { agents: Array<Record<string, unknown>> }).agents.find(
      (a) => a.cliAgentId === cliAgentId,
    )
    expect(summary).toMatchObject({
      cliAgentId,
      status: 'idle',
      lifecycle: 'ended',
      live: false,
      liveActivity: null,
      ended: true,
    })

    const listWorking = await h.exec('list_cli_agents', { status: 'working' })
    expect(listWorking.isError).toBeFalsy()
    expect((listWorking.details as { agents: unknown[] }).agents).toEqual([])
  })

  it('returns actual Antigravity step transcript messages and turn completions in wait_cli_agent and read_cli_agent_messages, and surfaces failed turns without assistant prose', async () => {
    const h = await setupToolPlatform()

    // 1. Antigravity CLI run with step-format transcript_full.jsonl -> wait_cli_agent + read_cli_agent_messages
    // must contain real assistant/tool messages (not only initial task) after Stop.
    const artifactDir = await makeTempDir('opengit-agy-artifact-')
    const logsDir = path.join(artifactDir, '.system_generated', 'logs')
    await fs.mkdir(logsDir, { recursive: true })
    const compactPath = path.join(logsDir, 'transcript.jsonl')
    const fullPath = path.join(logsDir, 'transcript_full.jsonl')

    const started = await h.exec('start_cli_agent', {
      repoPath: h.repoDir,
      worktreePath: h.repoDir,
      template: 'Antigravity Tool Template',
      task: 'Fix Antigravity step transcript parsing',
    })
    expect(started.isError).toBeFalsy()
    const { cliAgentId, terminalId } = started.details as { cliAgentId: string; terminalId: string }

    const transcriptLines = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-26T00:32:58Z',
        content: '<USER_REQUEST>\nFix Antigravity step transcript parsing\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-26T00:33:00Z',
        thinking: 'Checking transcript adapter tests.',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'pnpm test' } }],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        exit_code: 0,
        created_at: '2026-12-26T00:33:01Z',
        content: 'Created At: 2026-12-26T13:33:01+13:00\nCommand exited with code 0.\n\nCommand output:\nAll tests passed.',
      }),
      JSON.stringify({
        step_index: 3,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: 'Internal housekeeping',
      }),
      JSON.stringify({
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-26T00:33:02Z',
        content: 'Implemented the Antigravity step parser and verified tests pass.',
      }),
    ]
    await fs.writeFile(compactPath, `${transcriptLines[0]}\n`)
    await fs.writeFile(fullPath, `${transcriptLines.join('\n')}\n`)

    setTimeout(() => {
      h.cliAgents.handleHookNote(terminalId, {
        status: { activity: 'done', detail: 'Finished', at: Date.now() },
        agentName: 'Antigravity CLI',
        sessionId: 'agy-conv-133',
        rawNote: {
          hookEventName: 'Stop',
          conversationId: 'agy-conv-133',
          transcriptPath: compactPath,
          artifactDirectoryPath: artifactDir,
          fullyIdle: true,
        },
      })
    }, 15)

    const waitRes = await h.exec('wait_cli_agent', { cliAgentId, timeoutSeconds: 5 })
    expect(waitRes.isError).toBeFalsy()
    expect(waitRes.text).toContain('Implemented the Antigravity step parser and verified tests pass.')
    expect(waitRes.text).toContain('Recent turn completions:')
    expect(waitRes.text).toContain('status=done')
    expect(waitRes.text).not.toContain('Internal housekeeping')

    const waitDetails = waitRes.details as {
      lifecycle: string
      messageCount: number
      recentMessages: Array<{ role: string; kind: string; text: string; toolName?: string; toolOutput?: string }>
      recentTurnCompletions: Array<{ status: string; turnId: string | null; error: string | null }>
    }
    expect(waitDetails.lifecycle).toBe('idle')
    expect(waitDetails.messageCount).toBe(5)
    expect(waitDetails.recentMessages.map((m) => [m.role, m.kind])).toEqual([
      ['user', 'text'],
      ['assistant', 'thinking'],
      ['assistant', 'tool_call'],
      ['tool', 'tool_result'],
      ['assistant', 'text'],
    ])
    expect(waitDetails.recentMessages[4].text).toBe('Implemented the Antigravity step parser and verified tests pass.')
    expect(waitDetails.recentTurnCompletions).toHaveLength(1)
    expect(waitDetails.recentTurnCompletions[0]).toMatchObject({ status: 'done', turnId: 'step:0', error: null })

    const readRes = await h.exec('read_cli_agent_messages', { cliAgentId, limit: 20 })
    expect(readRes.isError).toBeFalsy()
    expect(readRes.text).toContain('Implemented the Antigravity step parser and verified tests pass.')
    expect(readRes.text).toContain('tool_call run_command')
    expect(readRes.text).toContain('tool_result run_command (done)')

    // 2. Failed turn with no assistant message -> wait_cli_agent surfaces failed turn completion (sanitized) in text + details.
    const failedStart = await h.exec('start_cli_agent', {
      repoPath: h.repoDir,
      worktreePath: h.repoDir,
      template: 'Antigravity Tool Template',
      task: 'Run failing turn',
    })
    const failedSession = failedStart.details as { cliAgentId: string; terminalId: string }

    setTimeout(() => {
      h.cliAgents.handleHookNote(failedSession.terminalId, {
        status: { activity: 'failed', detail: 'Quota exceeded', at: Date.now() },
        agentName: 'Antigravity CLI',
        sessionId: 'agy-conv-failed',
        rawNote: {
          hookEventName: 'Stop',
          conversationId: 'agy-conv-failed',
          transcriptPath: path.join(artifactDir, 'missing-transcript.jsonl'),
          terminationReason: 'error',
          error: 'Quota exceeded for key sk-ant-secret1234567890abcdef',
          fullyIdle: true,
        },
      })
    }, 15)

    const waitFailed = await h.exec('wait_cli_agent', { cliAgentId: failedSession.cliAgentId, timeoutSeconds: 5 })
    expect(waitFailed.isError).toBeFalsy()
    expect(waitFailed.text).toContain('Recent turn completions:')
    expect(waitFailed.text).toContain('status=failed')
    expect(waitFailed.text).toContain('[redacted]')
    expect(waitFailed.text).not.toContain('sk-ant-secret1234567890abcdef')
    const failedDetails = waitFailed.details as {
      recentMessages: Array<{ role: string; kind: string; text: string }>
      recentTurnCompletions: Array<{ status: string; error: string | null }>
    }
    expect(failedDetails.recentMessages).toHaveLength(1) // only initial-task; no assistant prose
    expect(failedDetails.recentTurnCompletions).toHaveLength(1)
    expect(failedDetails.recentTurnCompletions[0]).toMatchObject({
      status: 'failed',
      error: 'Quota exceeded for key [redacted]',
    })

    // 3. When conversation recording is disabled, wait_cli_agent exposes that limitation clearly.
    const hDisabled = await setupToolPlatform({ recordConversations: false })
    const disabledStart = await hDisabled.exec('start_cli_agent', {
      repoPath: hDisabled.repoDir,
      worktreePath: hDisabled.repoDir,
      template: 'Antigravity Tool Template',
      task: 'Disabled recording task',
    })
    const disabledSession = disabledStart.details as { cliAgentId: string; terminalId: string }
    hDisabled.cliAgents.handleHookNote(disabledSession.terminalId, {
      status: { activity: 'done', detail: 'Finished', at: Date.now() },
      agentName: 'Antigravity CLI',
      sessionId: 'agy-disabled',
    })
    const waitDisabled = await hDisabled.exec('wait_cli_agent', { cliAgentId: disabledSession.cliAgentId, timeoutSeconds: 2 })
    expect(waitDisabled.isError).toBeFalsy()
    expect(waitDisabled.text).toContain('conversation recording is currently disabled')
    expect(waitDisabled.details).toMatchObject({ recordingEnabled: false, recordingDisabled: true })
  })

  it('backfills legacy EOF-watermarked Antigravity step sessions on read_cli_agent_messages and wait_cli_agent', async () => {
    const h = await setupToolPlatform()
    const logsDirRead = path.join(h.dataDir, 'brain', 'issue-130-read', '.system_generated', 'logs')
    const logsDirWait = path.join(h.dataDir, 'brain', 'issue-130-wait', '.system_generated', 'logs')
    await fs.mkdir(logsDirRead, { recursive: true })
    await fs.mkdir(logsDirWait, { recursive: true })
    const readTranscriptPath = path.join(logsDirRead, 'transcript_full.jsonl')
    const waitTranscriptPath = path.join(logsDirWait, 'transcript_full.jsonl')

    const lines = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-26T00:40:00Z',
        content: '<USER_REQUEST>\nComplete issue #130\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-26T00:40:02Z',
        thinking: 'Checking git diff and running tests.',
        content: 'Running the unit test suite now.',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'pnpm test' } }],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        exit_code: 0,
        created_at: '2026-12-26T00:40:04Z',
        content: 'All 42 tests passed.',
      }),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-26T00:40:05Z',
        content: 'Completed issue #130 and verified all tests pass.',
      }),
    ]
    const raw = `${lines.join('\n')}\n`
    await fs.writeFile(readTranscriptPath, raw)
    await fs.writeFile(waitTranscriptPath, raw)
    const eofOffset = Buffer.byteLength(raw, 'utf8')

    // Seed two legacy ended Antigravity sessions whose sync watermarks sit at EOF with parser_version = NULL
    // and only the initial-task + empty turn completion recorded (reproducing issue #130 / #134).
    const db = openOpengitDb(path.join(h.dataDir, 'opengit.sqlite'))
    const seedLegacySession = (suffix: string, transcriptPath: string): string => {
      const id = generateUuidV7()
      db.appendEvents({
        streamId: id,
        kind: CLI_AGENT_STREAM_KIND,
        events: [
          {
            type: 'agent_created',
            payload: {
              harnessId: 'antigravity',
              repoPath: h.repoDir,
              worktreePath: null,
              cwd: h.repoDir,
              branch: 'main',
              task: 'Complete issue #130',
              sessionName: null,
              harnessSessionId: `conv-130-${suffix}`,
              status: 'idle',
              activity: null,
            },
            at: 1_000,
          },
          { type: 'agent_started', payload: {}, at: 1_001 },
          {
            type: 'agent_user_message',
            payload: { text: 'Complete issue #130', turnId: 'initial-task', sourceKey: 'initial-task' },
            at: 1_001,
          },
          { type: 'agent_turn_completed', payload: { turnId: null, status: 'done' }, at: 1_500 },
          { type: 'agent_exited', payload: { exitCode: 0 }, at: 2_000 },
        ],
      })
      db.upsertSyncState({
        agentId: id,
        harnessId: 'antigravity',
        transcriptPath,
        byteOffset: eofOffset,
        lineCount: lines.length,
        lastTurnId: null,
        parserVersion: null,
        updatedAt: 2_000,
      })
      return id
    }
    const readSessionId = seedLegacySession('read', readTranscriptPath)
    const waitSessionId = seedLegacySession('wait', waitTranscriptPath)
    db.close()

    // 1. read_cli_agent_messages triggers reparse and returns full assistant/thinking/tool history without duplicates.
    const readRes = await h.exec('read_cli_agent_messages', { cliAgentId: readSessionId, limit: 20 })
    expect(readRes.isError).toBeFalsy()
    expect(readRes.text).toContain('Completed issue #130 and verified all tests pass.')
    expect(readRes.text).toContain('tool_call run_command')
    expect(readRes.text).toContain('tool_result run_command (done)')
    const readDetails = readRes.details as {
      messages: Array<{ role: string; kind: string; text: string }>
      turnCompletions: Array<{ status: string }>
    }
    expect(readDetails.messages.map((m) => [m.role, m.kind])).toEqual([
      ['user', 'text'],
      ['assistant', 'thinking'],
      ['assistant', 'text'],
      ['assistant', 'tool_call'],
      ['tool', 'tool_result'],
      ['assistant', 'text'],
    ])
    expect(readDetails.turnCompletions).toHaveLength(1)
    expect(h.cliAgents.getSyncStateInfo(readSessionId)?.parserVersion).toBe(TRANSCRIPT_PARSER_VERSIONS.antigravity)

    // 2. wait_cli_agent triggers reparse and surfaces backfilled assistant/tool messages immediately.
    const waitRes = await h.exec('wait_cli_agent', { cliAgentId: waitSessionId, timeoutSeconds: 2 })
    expect(waitRes.isError).toBeFalsy()
    expect(waitRes.text).toContain('Completed issue #130 and verified all tests pass.')
    const waitDetails = waitRes.details as {
      lifecycle: string
      messageCount: number
      recentMessages: Array<{ role: string; kind: string; text: string }>
    }
    expect(waitDetails.lifecycle).toBe('ended')
    expect(waitDetails.messageCount).toBe(6)
    expect(waitDetails.recentMessages.some((m) => m.role === 'assistant' && m.text.includes('Completed issue #130'))).toBe(true)
    expect(waitDetails.recentMessages.some((m) => m.kind === 'tool_result')).toBe(true)
    expect(h.cliAgents.getSyncStateInfo(waitSessionId)?.parserVersion).toBe(TRANSCRIPT_PARSER_VERSIONS.antigravity)
  })

  it('start_cli_agent validates, normalizes, reports, and preserves sessionName across list/get/resume and falls back when blank or omitted', async () => {
    const h = await setupToolPlatform()

    // 1. Non-string sessionName rejected.
    const nonString = await h.exec('start_cli_agent', {
      repoPath: h.repoDir,
      template: 'Claude Tool Template',
      worktreePath: h.repoDir,
      sessionName: 12345,
    })
    expect(nonString.isError).toBe(true)
    expect(nonString.text).toContain('sessionName must be a string')
    expect((nonString.details as { code?: string }).code).toBe('invalid_input')

    // 2. Over-length sessionName rejected cleanly.
    const tooLong = await h.exec('start_cli_agent', {
      repoPath: h.repoDir,
      template: 'Claude Tool Template',
      worktreePath: h.repoDir,
      sessionName: 'n'.repeat(MAX_SESSION_NAME_LENGTH + 1),
      task: 'Should not launch',
    })
    expect(tooLong.isError).toBe(true)
    expect(tooLong.text).toContain(`${MAX_SESSION_NAME_LENGTH} characters or fewer`)
    expect((tooLong.details as { code?: string }).code).toBe('invalid_input')

    // 3. Valid sessionName with newlines/control chars is normalized and returned in both text and details.
    const started = await h.exec('start_cli_agent', {
      repoPath: h.repoDir,
      template: 'Claude Tool Template',
      worktreePath: h.repoDir,
      sessionName: '  Release\nChecklist\x07 #151  ',
      task: 'Verify release checklist items',
    })
    expect(started.isError).toBeFalsy()
    expect(started.text).toContain('Session name: Release Checklist #151')
    const startDetails = started.details as {
      cliAgentId: string
      terminalId: string
      sessionName: string
      config: { sessionName: string; launchCommand: string }
    }
    expect(startDetails.sessionName).toBe('Release Checklist #151')
    expect(startDetails.config.sessionName).toBe('Release Checklist #151')
    expect(startDetails.config.launchCommand).toContain("--name 'Release Checklist #151'")

    // 4. list_cli_agents & get_cli_agent report the chosen sessionName.
    const listed = await h.exec('list_cli_agents', {})
    expect(listed.text).toContain('Release Checklist #151')
    expect((listed.details as { agents: Array<{ sessionName: string }> }).agents[0].sessionName).toBe('Release Checklist #151')

    const got = await h.exec('get_cli_agent', { cliAgentId: startDetails.cliAgentId })
    expect(got.text).toContain('Session name: Release Checklist #151')
    expect((got.details as { sessionName: string }).sessionName).toBe('Release Checklist #151')

    // 5. close_cli_agent + resume_cli_agent preserves sessionName in text, details, list, and get.
    h.cliAgents.handleHookNote(startDetails.terminalId, {
      status: { activity: 'ready', detail: 'Ready', at: Date.now() },
      agentName: 'Claude Code',
      sessionId: 'claude-release-151',
      rawNote: { hook_event_name: 'SessionStart', session_id: 'claude-release-151' },
    })
    await h.exec('close_cli_agent', { cliAgentId: startDetails.cliAgentId })
    const resumed = await h.exec('resume_cli_agent', { cliAgentId: startDetails.cliAgentId })
    expect(resumed.isError).toBeFalsy()
    expect(resumed.text).toContain('Session name: Release Checklist #151')
    expect((resumed.details as { sessionName: string }).sessionName).toBe('Release Checklist #151')

    const gotResumed = await h.exec('get_cli_agent', { cliAgentId: startDetails.cliAgentId })
    expect(gotResumed.text).toContain('Session name: Release Checklist #151')
    expect((gotResumed.details as { sessionName: string }).sessionName).toBe('Release Checklist #151')

    // 6. Blank/control-only sessionName falls back to task-derived cleanSessionTitle; bots must supply a task.
    const blankFallback = await h.exec('start_cli_agent', {
      repoPath: h.repoDir,
      template: 'Claude Tool Template',
      worktreePath: h.repoDir,
      sessionName: '   \r\n\t\x00  ',
      task: 'Audit login middleware\nSecond line ignored',
    })
    expect(blankFallback.isError).toBeFalsy()
    expect(blankFallback.text).toContain('Session name: Audit login middleware')
    expect((blankFallback.details as { sessionName: string }).sessionName).toBe('Audit login middleware')

    const omittedNoTask = await h.exec('start_cli_agent', {
      repoPath: h.repoDir,
      template: 'Claude Tool Template',
      worktreePath: h.repoDir,
    })
    expect(omittedNoTask.isError).toBe(true)
    expect((omittedNoTask.details as { code?: string }).code).toBe('invalid_input')
    expect(omittedNoTask.text).toContain('non-empty initial task')

    const promptAlias = await h.exec('start_cli_agent', {
      repoPath: h.repoDir,
      template: 'Claude Tool Template',
      worktreePath: h.repoDir,
      task: '   ',
      prompt: 'Use the prompt alias when task is blank',
    })
    expect(promptAlias.isError).toBeFalsy()
    expect((promptAlias.details as { task?: string }).task).toBe('Use the prompt alias when task is blank')
  })

  it('start_cli_agent waits for shell startup command write, surfaces startup exit errors, and wait_cli_agent/send_cli_agent_message handle SessionStart ready vs task completion coherently', async () => {
    const h = await setupToolPlatform({
      deferRunWhenReady: true,
      runWhenReadyFallbackMs: 500,
      runWhenReadySettleMs: 15,
    })

    // 1. start_cli_agent does NOT return until shell emits prompt output and startup command is written.
    let startDone = false
    const startPromise = h
      .exec('start_cli_agent', {
        repoPath: h.repoDir,
        worktreePath: h.repoDir,
        template: 'Antigravity Tool Template',
        task: 'Investigate startup timing',
      })
      .then((res) => {
        startDone = true
        return res
      })

    const waitUntil = async (predicate: () => boolean, timeoutMs = 2_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error('Timed out waiting for test condition')
        await new Promise((r) => setTimeout(r, 5))
      }
    }

    await waitUntil(() => h.liveTerms.size === 1)
    expect(startDone).toBe(false)
    const [[termId, termState]] = [...h.liveTerms.entries()]
    expect(termState.startupCommands).toHaveLength(0)

    // While starting, get_cli_agent reports starting lifecycle and send_cli_agent_message rejects with code 'starting'.
    const startingAgentId = h.cliAgents.getAgentIdForTerminal(termId)!
    const getWhileStarting = await h.exec('get_cli_agent', { cliAgentId: startingAgentId })
    expect(getWhileStarting.isError).toBeFalsy()
    expect(getWhileStarting.text).toContain('Lifecycle: starting | Live terminal: yes (starting)')
    expect(getWhileStarting.details).toMatchObject({
      lifecycle: 'starting',
      startupState: 'starting',
      live: true,
    })

    const sendWhileStarting = await h.exec('send_cli_agent_message', {
      cliAgentId: startingAgentId,
      text: 'Premature prompt',
    })
    expect(sendWhileStarting.isError).toBe(true)
    expect(sendWhileStarting.details).toMatchObject({
      code: 'starting',
      lifecycle: 'starting',
      startupState: 'starting',
    })

    // Emit shell output -> start_cli_agent writes command and resolves!
    h.emitTermOutput(termId, '$ ')
    const started = await startPromise
    expect(started.isError).toBeFalsy()
    expect(termState.startupCommands).toHaveLength(1)

    // 2. Antigravity emits SessionStart ready -> wait_cli_agent(idle_or_ended) must NOT resolve at ready,
    // while wait_cli_agent(status_change) DOES wake on startup transitions!
    setTimeout(() => {
      h.cliAgents.handleHookNote(termId, {
        status: { activity: 'ready', detail: 'Waiting for a task', at: Date.now() },
        agentName: 'Antigravity CLI',
        sessionId: 'agy-tool-152',
        rawNote: { hookEventName: 'SessionStart', conversationId: 'agy-tool-152' },
      })
    }, 15)
    const statusChangeWake = await h.exec('wait_cli_agent', {
      cliAgentId: startingAgentId,
      until: 'status_change',
      timeoutSeconds: 5,
    })
    expect(statusChangeWake.isError).toBeFalsy()
    expect(statusChangeWake.details).toMatchObject({
      timedOut: false,
      changed: true,
      liveActivity: 'ready',
      startupState: 'ready',
      lifecycle: 'working',
    })

    // send_cli_agent_message still rejects while initial task is pending (even after SessionStart ready).
    const sendAtReady = await h.exec('send_cli_agent_message', {
      cliAgentId: startingAgentId,
      text: 'Still too early',
    })
    expect(sendAtReady.isError).toBe(true)
    expect(sendAtReady.details).toMatchObject({ code: 'busy', pendingInitialTask: true })

    // wait_cli_agent(idle_or_ended) waits through SessionStart ready -> PreInvocation working -> Stop done!
    setTimeout(() => {
      h.cliAgents.handleHookNote(termId, {
        status: { activity: 'working', detail: 'On: Investigate startup timing', at: Date.now() },
        agentName: 'Antigravity CLI',
        sessionId: 'agy-tool-152',
        rawNote: { hookEventName: 'PreInvocation', conversationId: 'agy-tool-152', lastUserInput: 'Investigate startup timing' },
      })
    }, 15)
    setTimeout(() => {
      h.cliAgents.handleHookNote(termId, {
        status: { activity: 'done', detail: 'Finished', at: Date.now() },
        agentName: 'Antigravity CLI',
        sessionId: 'agy-tool-152',
        rawNote: { hookEventName: 'Stop', conversationId: 'agy-tool-152', fullyIdle: true },
      })
    }, 35)

    const waitCompleted = await h.exec('wait_cli_agent', {
      cliAgentId: startingAgentId,
      until: 'idle_or_ended',
      timeoutSeconds: 5,
    })
    expect(waitCompleted.isError).toBeFalsy()
    expect(waitCompleted.details).toMatchObject({
      timedOut: false,
      lifecycle: 'idle',
      liveActivity: 'done',
    })

    // 3. Shell exit before startup command write returns structured error containing cliAgentId & terminalId.
    const failingStartPromise = h.exec('start_cli_agent', {
      repoPath: h.repoDir,
      worktreePath: h.repoDir,
      template: 'Claude Tool Template',
      task: 'Will fail on shell boot',
    })
    await waitUntil(() => [...h.liveTerms.keys()].some((id) => id !== termId))
    const failingTermId = [...h.liveTerms.keys()].find((id) => id !== termId)!
    const failingAgentId = h.cliAgents.getAgentIdForTerminal(failingTermId)!
    h.simulateTermExit(failingTermId, 1, 'shell_died')

    const failedStart = await failingStartPromise
    expect(failedStart.isError).toBe(true)
    expect(failedStart.text).toContain(failingAgentId)
    expect(failedStart.text).toContain(failingTermId)
    expect(failedStart.details).toMatchObject({
      code: 'operation_failed',
      cliAgentId: failingAgentId,
      terminalId: failingTermId,
      exitCode: 1,
      exitReason: 'shell_died',
    })
  })

  it('wait_cli_agent accepts timeoutSeconds up to 600 and clamps values outside [1, 600] via both tool handler and runtime', async () => {
    expect(DEFAULT_WAIT_TIMEOUT_SECONDS).toBe(30)
    expect(MAX_WAIT_TIMEOUT_SECONDS).toBe(600)

    const h = await setupToolPlatform()
    const started = await h.exec('start_cli_agent', {
      repoPath: h.repoDir,
      worktreePath: h.repoDir,
      template: 'Claude Tool Template',
      task: 'Long-running task within 10 minutes',
    })
    expect(started.isError).toBeFalsy()
    const { cliAgentId, terminalId } = started.details as { cliAgentId: string; terminalId: string }

    h.cliAgents.handleHookNote(terminalId, {
      status: { activity: 'working', detail: 'Running test suite', at: Date.now() },
      agentName: 'Claude Code',
      sessionId: 'claude-timeout-clamp',
      rawNote: { hook_event_name: 'UserPromptSubmit', session_id: 'claude-timeout-clamp' },
    })

    const waitSessionSpy = vi.spyOn(h.runtime, 'waitSession')
    const recordedDelays: number[] = []
    const origSetTimeout = globalThis.setTimeout
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      if (typeof ms === 'number' && ms >= 1_000) {
        recordedDelays.push(ms)
        return origSetTimeout(fn, 5, ...args)
      }
      return origSetTimeout(fn, ms, ...args)
    }) as typeof globalThis.setTimeout)

    try {
      // 1. Tool handler accepts 600s and arms a 600,000ms timer (no real 10-minute wait).
      const atMax = await h.exec('wait_cli_agent', { cliAgentId, timeoutSeconds: 600 })
      expect(atMax.isError).toBeFalsy()
      expect(atMax.details).toMatchObject({ timedOut: true, lifecycle: 'working' })
      expect(waitSessionSpy).toHaveBeenLastCalledWith(
        cliAgentId,
        expect.objectContaining({ timeoutSeconds: 600, until: 'idle_or_ended' }),
      )
      expect(recordedDelays.at(-1)).toBe(600_000)

      // 2. Tool handler clamps values above 600 to 600.
      const aboveMax = await h.exec('wait_cli_agent', { cliAgentId, timeoutSeconds: 999 })
      expect(aboveMax.isError).toBeFalsy()
      expect(aboveMax.details).toMatchObject({ timedOut: true, lifecycle: 'working' })
      expect(waitSessionSpy).toHaveBeenLastCalledWith(
        cliAgentId,
        expect.objectContaining({ timeoutSeconds: 600, until: 'idle_or_ended' }),
      )
      expect(recordedDelays.at(-1)).toBe(600_000)

      // 3. Tool handler defaults omitted timeoutSeconds to 30 and clamps < 1 to 1.
      const defaulted = await h.exec('wait_cli_agent', { cliAgentId })
      expect(defaulted.isError).toBeFalsy()
      expect(waitSessionSpy).toHaveBeenLastCalledWith(
        cliAgentId,
        expect.objectContaining({ timeoutSeconds: 30 }),
      )
      expect(recordedDelays.at(-1)).toBe(30_000)

      const belowMin = await h.exec('wait_cli_agent', { cliAgentId, timeoutSeconds: 0 })
      expect(belowMin.isError).toBeFalsy()
      expect(waitSessionSpy).toHaveBeenLastCalledWith(
        cliAgentId,
        expect.objectContaining({ timeoutSeconds: 1 }),
      )
      expect(recordedDelays.at(-1)).toBe(1_000)

      // 4. Shared runtime.waitSession itself accepts 600 and clamps > 600 to 600 and < 1 to 1.
      const directMax = await h.runtime.waitSession(cliAgentId, { timeoutSeconds: 600 })
      expect(directMax.timedOut).toBe(true)
      expect(recordedDelays.at(-1)).toBe(600_000)

      const directAboveMax = await h.runtime.waitSession(cliAgentId, { timeoutSeconds: 1_200 })
      expect(directAboveMax.timedOut).toBe(true)
      expect(recordedDelays.at(-1)).toBe(600_000)

      const directBelowMin = await h.runtime.waitSession(cliAgentId, { timeoutSeconds: 0 })
      expect(directBelowMin.timedOut).toBe(true)
      expect(recordedDelays.at(-1)).toBe(1_000)
    } finally {
      setTimeoutSpy.mockRestore()
      waitSessionSpy.mockRestore()
    }

    // 5. Real completion with timeoutSeconds: 600 resolves immediately without waiting 10 minutes.
    setTimeout(() => {
      h.cliAgents.handleHookNote(terminalId, {
        status: { activity: 'done', detail: 'Finished test suite', at: Date.now() },
        agentName: 'Claude Code',
        sessionId: 'claude-timeout-clamp',
        rawNote: { hook_event_name: 'Stop', session_id: 'claude-timeout-clamp', last_assistant_message: 'All tests passed.' },
      })
    }, 15)

    const completed = await h.exec('wait_cli_agent', { cliAgentId, timeoutSeconds: 600 })
    expect(completed.isError).toBeFalsy()
    expect(completed.details).toMatchObject({
      timedOut: false,
      lifecycle: 'idle',
      liveActivity: 'done',
    })
  })

  it('close_cli_agent rejects legacy cleanup/unknown args, closes cleanly without Paused row, cleans stale paused entry, enforces auth, and has MCP bridge parity', async () => {
    const h = await setupToolPlatform()

    const started = await h.exec('start_cli_agent', {
      repoPath: h.repoDir,
      template: 'Claude Tool Template',
      task: 'Close tool test',
      newBranch: 'feat/tool-close-check',
    })
    expect(started.isError).toBeFalsy()
    const { cliAgentId, terminalId, worktreePath } = started.details as {
      cliAgentId: string
      terminalId: string
      worktreePath: string
    }

    h.cliAgents.handleHookNote(terminalId, {
      status: { activity: 'ready', detail: 'Idle', at: Date.now() },
      agentName: 'Claude Code',
      sessionId: 'claude-close-live-1',
    })

    // Seed a stale paused entry for this cliAgentId (with a drifted sessionId) AND an unrelated paused entry.
    await h.savedSessions.upsert({
      id: 'stale-term-id',
      cliAgentId,
      repoPath: h.repoDir,
      cwd: worktreePath,
      agentId: 'claude',
      agentName: 'Claude Code',
      sessionId: 'stale-drifted-session-id',
      task: 'Stale',
      savedAt: 100,
    })
    await h.savedSessions.upsert({
      id: 'unrelated-term-id',
      cliAgentId: 'unrelated-agent-id',
      repoPath: h.repoDir,
      cwd: h.repoDir,
      agentId: 'claude',
      agentName: 'Claude Code',
      sessionId: 'unrelated-session-1',
      task: 'Unrelated',
      savedAt: 200,
    })

    // 1. Strict argument rejection: legacy cleanup keys and arbitrary unknown keys fail with invalid_input and point to remove_cli_worktree, leaving session live.
    for (const badArgs of [
      { cliAgentId, removeWorktree: true },
      { cliAgentId, removeWorktree: false },
      { cliAgentId, deleteBranch: true },
      { cliAgentId, force: true },
      { cliAgentId, deleteRemoteBranches: ['origin/feat/tool-close-check'] },
      { cliAgentId, unexpectedKey: 'nope' },
    ]) {
      const badRes = await h.exec('close_cli_agent', badArgs)
      expect(badRes.isError).toBe(true)
      expect((badRes.details as { code?: string }).code).toBe('invalid_input')
      expect(badRes.text).toContain('remove_cli_worktree')
    }
    expect(h.runtime.getLiveInfo(cliAgentId).live).toBe(true)

    // 2. Authorization checks: other bot, owner-launched session, and unknown session are rejected.
    const otherBotCtx = {
      botId: 'bot-other',
      botName: 'Other',
      homeDir: h.dataDir,
      profileIdentity: defaultBotProfileIdentity(),
      emit: () => undefined,
      auditSink: (entry: (typeof h.audits)[number]) => h.audits.push(entry),
    }
    const otherClose = await h.registry.executeTool('close_cli_agent', { cliAgentId }, otherBotCtx)
    expect(otherClose.isError).toBe(true)
    expect((otherClose.details as { code?: string }).code).toBe('access_denied')
    expect(h.runtime.getLiveInfo(cliAgentId).live).toBe(true)

    const unknownClose = await h.exec('close_cli_agent', { cliAgentId: 'does-not-exist' })
    expect(unknownClose.isError).toBe(true)
    expect((unknownClose.details as { code?: string }).code).toBe('not_found')

    const ownerStarted = await h.runtime.startSession(
      { repoPath: h.repoDir, worktreePath: h.repoDir, agent: 'claude', task: 'Owner session' },
      { kind: 'owner' },
    )
    const botClosingOwner = await h.exec('close_cli_agent', { cliAgentId: ownerStarted.cliAgentId })
    expect(botClosingOwner.isError).toBe(true)
    expect((botClosingOwner.details as { code?: string }).code).toBe('access_denied')
    expect(h.runtime.getLiveInfo(ownerStarted.cliAgentId).live).toBe(true)
    await h.runtime.closeSession(ownerStarted.cliAgentId, { kind: 'owner' })

    // 3. Live close terminates with terminal_closed, preserves worktree/branch/history, suppresses new Paused row,
    //    and removes stale paused entry matching cliAgentId while leaving unrelated paused entries untouched.
    const closed = await h.exec('close_cli_agent', { cliAgentId })
    expect(closed.isError).toBeFalsy()
    expect(closed.details).toMatchObject({
      cliAgentId,
      alreadyEnded: false,
      closed: true,
      status: 'ended',
      exitReason: 'terminal_closed',
      resumable: true,
    })
    expect(h.runtime.getLiveInfo(cliAgentId).live).toBe(false)
    expect(existsSync(worktreePath)).toBe(true)
    expect((await h.git.branches(h.repoDir)).some((b) => b.isLocal && b.name === 'feat/tool-close-check')).toBe(true)
    const savedAfterClose = await h.savedSessions.list()
    expect(savedAfterClose.some((s) => s.cliAgentId === cliAgentId)).toBe(false)
    expect(savedAfterClose.some((s) => s.cliAgentId === 'unrelated-agent-id')).toBe(true)
    expect(h.audits.some((a) => a.toolName === 'close_cli_agent' && a.botId === 'bot-alpha' && a.ok)).toBe(true)

    // 4. Already-ended idempotent no-op returns alreadyEnded: true, closed: false, status: 'ended' with no side effects.
    const closedAgain = await h.exec('close_cli_agent', { cliAgentId })
    expect(closedAgain.isError).toBeFalsy()
    expect(closedAgain.details).toMatchObject({
      cliAgentId,
      alreadyEnded: true,
      closed: false,
      status: 'ended',
      exitReason: 'terminal_closed',
      resumable: true,
    })
    expect((await h.savedSessions.list()).some((s) => s.cliAgentId === 'unrelated-agent-id')).toBe(true)

    // 5. CLI-backed bot MCP bridge parity: tools/list exposes close_cli_agent (only cliAgentId, additionalProperties: false),
    //    omits stop_cli_agent completely, and tools/call closes cleanly while rejecting legacy cleanup args.
    const mcpStarted = await h.exec('start_cli_agent', {
      repoPath: h.repoDir,
      template: 'Claude Tool Template',
      task: 'MCP parity close session',
      newBranch: 'feat/mcp-close-parity',
    })
    const mcpAgentId = (mcpStarted.details as { cliAgentId: string }).cliAgentId
    const mcpWtPath = (mcpStarted.details as { worktreePath: string }).worktreePath

    const mcpBridge = createBotMcpBridgeServer()
    closeables.push(() => {
      void mcpBridge.close()
    })
    const session = await mcpBridge.registerSession({
      botId: 'bot-alpha',
      getBotName: () => 'Alpha',
      homeDir: h.dataDir,
      registry: h.registry,
      getProfileIdentity: () => defaultBotProfileIdentity(),
      emit: () => undefined,
      recordAudit: (entry) => h.audits.push(entry),
    })

    const mcpRequest = async (method: string, params: Record<string, unknown> = {}) => {
      const res = await fetch(session.endpointUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.token}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      })
      return (await res.json()) as { result?: Record<string, unknown> }
    }

    const listResp = await mcpRequest('tools/list')
    const mcpTools =
      (listResp.result?.tools as Array<{
        name: string
        description: string
        inputSchema: { properties?: Record<string, unknown>; required?: string[]; additionalProperties?: boolean }
      }>) ?? []
    expect(mcpTools.find((t) => t.name === 'stop_cli_agent')).toBeUndefined()
    const mcpClose = mcpTools.find((t) => t.name === 'close_cli_agent')
    expect(mcpClose).toBeDefined()
    expect(mcpClose?.description).toContain('remove_cli_worktree')
    expect(Object.keys(mcpClose?.inputSchema?.properties ?? {})).toEqual(['cliAgentId'])
    expect(mcpClose?.inputSchema?.required).toEqual(['cliAgentId'])
    expect(mcpClose?.inputSchema?.additionalProperties).toBe(false)

    const badMcpCall = await mcpRequest('tools/call', {
      name: 'close_cli_agent',
      arguments: { cliAgentId: mcpAgentId, removeWorktree: true },
    })
    expect(badMcpCall.result?.isError).toBe(true)
    expect(h.runtime.getLiveInfo(mcpAgentId).live).toBe(true)

    const callResp = await mcpRequest('tools/call', {
      name: 'close_cli_agent',
      arguments: { cliAgentId: mcpAgentId },
    })
    expect(callResp.result?.isError).toBeFalsy()
    const contentText = ((callResp.result?.content as Array<{ text?: string }>) ?? [])[0]?.text ?? ''
    expect(contentText).toContain(`Closed CLI agent ${mcpAgentId}`)
    expect(h.runtime.getLiveInfo(mcpAgentId).live).toBe(false)
    expect(existsSync(mcpWtPath)).toBe(true)
  })
})
