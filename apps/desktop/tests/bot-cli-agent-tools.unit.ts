import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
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
import { createCliAgentsService } from '../src/main/cliAgents'
import { createCliAgentRuntime } from '../src/main/cliAgentRuntime'
import { createEventBus } from '../src/main/events'
import { createGitApi } from '../src/main/git'
import { createRepoPinsStore } from '../src/main/repoPins'
import { RepoManager } from '../src/main/repos'
import { createSavedAgentSessionsStore } from '../src/main/savedAgentSessions'
import { captureLaunchConfigForTerminal, formatPtyPromptPayload } from '../src/main/terminal'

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

async function setupToolPlatform(options?: { maxConcurrentPerBot?: number; recordConversations?: boolean }) {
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

  const eventBus = createEventBus()
  const cliAgents = createCliAgentsService({ dataDir: () => dataDir, eventBus })
  cliAgents.setRecordingEnabled(options?.recordConversations ?? true)
  cliAgents.open()

  let termSeq = 0
  const liveTerms = new Map<string, { cwd: string; writes: string[] }>()
  const terminal = {
    api: {
      async open(cwd: string, _size?: { cols: number; rows: number }, agent?: Parameters<typeof captureLaunchConfigForTerminal>[1]) {
        const id = `t-${++termSeq}`
        const statusSettings = agent?.hooks ? `/tmp/${id}.settings.json` : undefined
        liveTerms.set(id, { cwd, writes: [] })
        const config = agent ? captureLaunchConfigForTerminal(cwd, agent, statusSettings, 'darwin') : null
        const created = agent
          ? cliAgents.terminalHooks.createFromTerminal(id, {
              cwd,
              repoPath: agent.repoPath ?? cwd,
              worktreePath: agent.worktreePath ?? null,
              branch: agent.branch ?? null,
              harnessId: agent.harnessId ?? 'custom',
              task: agent.task ?? null,
              sessionName: agent.sessionName ?? null,
              harnessSessionId: agent.harnessSessionId ?? null,
              initialStatus: agent.initialStatus,
              config,
              origin: agent.launch?.origin,
              launchedByBotId: agent.launch?.launchedByBotId,
            })
          : null
        return {
          id,
          pid: 20_000 + termSeq,
          shell: 'zsh',
          ...(statusSettings ? { agentStatus: { settings: statusSettings } } : {}),
          ...(created ? { cliAgentId: created.id } : {}),
        }
      },
      write: (id: string, data: string) => {
        liveTerms.get(id)?.writes.push(data)
      },
      resize: () => {},
      close: (id: string) => {
        if (!liveTerms.delete(id)) return
        cliAgents.terminalHooks.handleTerminalClosed(id)
      },
      clipboardFiles: async () => [],
      stageSessionFiles: async (input: { prompt?: string }) => ({ attachments: [], prompt: input.prompt ?? '' }),
    },
    isLive: (id: string) => liveTerms.has(id),
    runWhenReady: (id: string, command: string) => {
      liveTerms.get(id)?.writes.push(`${command}\r`)
      return () => undefined
    },
    writePrompt: async (id: string, text: string) => {
      const s = liveTerms.get(id)
      if (!s) return false
      const { payload } = formatPtyPromptPayload(text)
      s.writes.push(payload, '\r')
      return true
    },
    closeWithReason: (id: string, reason?: string) => {
      if (!liveTerms.delete(id)) return false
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
      { id: 'codex', name: 'Codex', command: 'codex', available: false },
    ],
    agentPlugins: async () => [],
    installAgentPlugin: async () => undefined,
    trustAgentWorkspace: async (_agentId: string, cwd: string) => ({ paths: [cwd] }),
    getRepoPins: () => repoPins.getAll(),
  }

  const runtime = createCliAgentRuntime({
    cliAgents,
    terminal,
    repos,
    git,
    app,
    repoPins,
    savedSessions,
    eventBus,
    maxConcurrentPerBot: options?.maxConcurrentPerBot ?? 5,
    timings: {
      runWhenReadyFallbackMs: 10,
      runWhenReadySettleMs: 0,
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
  })

  return {
    repoDir: realRepoDir,
    cliAgents,
    runtime,
    savedSessions,
    registry,
    audits,
    ctx,
    liveTerms,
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
        scope: 'workspace',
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
    expect(toolSummary('send_cli_agent_message', { cliAgentId: 'a1', text: 'Commit and push' })).toBe('a1: Commit and push')
    expect(toolSummary('remove_cli_worktree', { worktreePath: '/repos/demo.worktrees/feat-x', deleteBranch: true, force: true })).toBe(
      'feat-x (deleteBranch, force)',
    )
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
    ])
    expect(h.audits).toHaveLength(0)

    // 2. start_cli_agent rejects per-call model/allowAllTools overrides.
    const overrideErr = await h.exec('start_cli_agent', {
      repoPath: h.repoDir,
      agent: 'claude',
      model: 'opus',
    })
    expect(overrideErr.isError).toBe(true)
    expect(overrideErr.text).toContain('Preferences')

    // 3. start_cli_agent launches managed session in new worktree and audits under bot scope.
    const started = await h.exec('start_cli_agent', {
      repoPath: h.repoDir,
      agent: 'claude',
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

    // 7. stop_cli_agent (idempotent).
    const stopped = await h.exec('stop_cli_agent', { cliAgentId: startDetails.cliAgentId })
    expect(stopped.isError).toBeFalsy()
    expect((stopped.details as { stopped: boolean; resumable: boolean }).stopped).toBe(true)

    // 8. resume_cli_agent on stopped session.
    const resumed = await h.exec('resume_cli_agent', {
      cliAgentId: startDetails.cliAgentId,
      message: 'Verify status',
    })
    expect(resumed.isError).toBeFalsy()
    const resumedId = (resumed.details as { cliAgentId: string }).cliAgentId
    expect(resumedId).not.toBe(startDetails.cliAgentId)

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
      agent: 'claude',
      task: 'Alpha task',
      sessionName: 'Alpha',
    })
    const s2 = await h.exec('start_cli_agent', {
      repoPath: h.repoDir,
      worktreePath: h.repoDir,
      agent: 'claude',
      task: 'Beta task',
      sessionName: 'Beta',
    })
    const id1 = (s1.details as { cliAgentId: string }).cliAgentId
    const id2 = (s2.details as { cliAgentId: string }).cliAgentId

    const readDisabled = await h.exec('read_cli_agent_messages', { cliAgentId: id1 })
    expect(readDisabled.isError).toBeFalsy()
    expect(readDisabled.text).toContain('recording is currently disabled')
    expect((readDisabled.details as { recordingDisabled: boolean }).recordingDisabled).toBe(true)

    await h.exec('stop_cli_agent', { cliAgentId: id1 })

    const liveOnly = await h.exec('list_cli_agents', { liveOnly: true })
    expect((liveOnly.details as { agents: Array<{ cliAgentId: string }> }).agents.map((a) => a.cliAgentId)).toEqual([id2])

    const paged = await h.exec('list_cli_agents', { limit: 1, offset: 0 })
    expect((paged.details as { total: number; hasMore: boolean; agents: unknown[] }).total).toBe(2)
    expect((paged.details as { hasMore: boolean }).hasMore).toBe(true)

    const searched = await h.exec('list_cli_agents', { search: 'alpha' })
    expect((searched.details as { agents: Array<{ cliAgentId: string }> }).agents.map((a) => a.cliAgentId)).toEqual([id1])
  })

  it('never reports working in wait_cli_agent, get_cli_agent, or list_cli_agents text or details for a session stopped while working', async () => {
    const h = await setupToolPlatform()

    const started = await h.exec('start_cli_agent', {
      repoPath: h.repoDir,
      worktreePath: h.repoDir,
      agent: 'claude',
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

    // Stop the session while wait_cli_agent is waiting.
    let stopPromise: Promise<unknown> | null = null
    setTimeout(() => {
      stopPromise = h.exec('stop_cli_agent', { cliAgentId })
    }, 15)

    const waitRes = await h.exec('wait_cli_agent', {
      cliAgentId,
      timeoutSeconds: 5,
      until: 'idle_or_ended',
    })
    await stopPromise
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
      exitReason: 'stopped',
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
})
