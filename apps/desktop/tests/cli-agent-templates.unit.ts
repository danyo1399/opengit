/**
 * Comprehensive unit & integration tests for profile-scoped CLI Agent Templates
 * and per-bot launch allowlist enforcement (issue #218 + Addendum).
 */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import Ajv from 'ajv'
import { execFileSync } from 'node:child_process'
import { existsSync, promises as fs, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AGENTS,
  buildResumeSessionCommand,
  buildSessionCommand,
  getAgentTemplateCapabilities,
} from '../src/shared/agents'
import { renderBotAgentsMd } from '../src/shared/bots'
import { CLI_AGENT_STREAM_KIND } from '../src/shared/cliAgents'
import {
  MAX_CLI_AGENT_TEMPLATE_SYSTEM_PROMPT_BYTES,
  checkMcpServerTemplateCompatibility,
  evaluateEffectiveTemplateAssignment,
  findPiCommandSyntaxInMcpConfig,
  resolveBotTemplateSelector,
  validateCliAgentTemplateInput,
} from '../src/shared/cliAgentTemplates'
import { sanitizeBotSummaryForWeb } from '../src/shared/remoteWeb'
import { DEFAULT_SETTINGS, mergeSettings } from '../src/shared/settings'
import { registerCliAgentBotTools } from '../src/main/botCliAgentTools'
import { createBotMcpBridgeServer } from '../src/main/botMcpBridge'
import { createSubBotTools } from '../src/main/botSubBots'
import {
  BotToolRegistry,
  defaultBotProfileIdentity,
  type BotToolContext,
} from '../src/main/botToolRegistry'
import { createCliAgentsService } from '../src/main/cliAgents'
import {
  CliAgentRuntimeError,
  createCliAgentRuntime,
  resolveCliAgentCallerFromToolContext,
} from '../src/main/cliAgentRuntime'
import {
  cliAgentSessionRuntimeDir,
  materializeTemplateSessionArtifacts,
  preflightTemplateRevision,
  sweepOrphanedSessionRuntimeDirs,
} from '../src/main/cliAgentTemplateArtifacts'
import { createCliAgentTemplatesService } from '../src/main/cliAgentTemplates'
import { createCliAgentWatchService } from '../src/main/cliAgentWatches'
import { migrateDatabase } from '../src/main/db/migrator'
import {
  OPENGIT_MIGRATIONS,
  OPENGIT_SCHEMA_VERSION,
  createSharedOpengitDb,
  openOpengitDb,
} from '../src/main/db/opengitDb'
import { configureSqliteConnection, openSqliteConnection } from '../src/main/db/sqlite'
import { createEventBus } from '../src/main/events'
import { createGitApi } from '../src/main/git'
import { createMcpService } from '../src/main/mcp'
import { createQueuesService } from '../src/main/queues'
import { createRepoPinsStore } from '../src/main/repoPins'
import { RepoManager } from '../src/main/repos'
import { createSavedAgentSessionsStore } from '../src/main/savedAgentSessions'
import { createSecretsStore } from '../src/main/secrets'
import type { TerminalAgentOpenOptions, TerminalHandle } from '../src/shared/api'
import type { BotSummary } from '../src/shared/bots'
import type { AppSettings } from '../src/shared/types'

const tempDirs: string[] = []
const closeables: Array<() => void | Promise<void>> = []

async function makeTempDir(prefix = 'opengit-tpl-test-'): Promise<string> {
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
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim()
}

async function createTempGitRepo(): Promise<string> {
  const root = await makeTempDir('opengit-tpl-repo-')
  const repoDir = path.join(root, 'demo')
  await fs.mkdir(repoDir, { recursive: true })
  gitSync(repoDir, ['init', '-b', 'main'])
  gitSync(repoDir, ['config', 'user.name', 'Test Author'])
  gitSync(repoDir, ['config', 'user.email', 'test@example.com'])
  await fs.writeFile(path.join(repoDir, 'README.md'), '# Demo\n')
  gitSync(repoDir, ['add', 'README.md'])
  gitSync(repoDir, ['commit', '-m', 'Initial commit'])
  return await fs.realpath(repoDir)
}

afterEach(async () => {
  for (const close of closeables.splice(0).reverse()) {
    try {
      await close()
    } catch {
      // Ignore cleanup errors.
    }
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function createFullTemplateHarness(options?: {
  availableAgents?: Record<string, boolean>
  bots?: Array<{ id: string; name: string }>
  degradedBotsDb?: boolean
  skills?: Map<
    number,
    {
      id: number
      name: string
      description: string
      content: string
      attachments: Array<{ id: string; originalName: string; storedPath: string; sizeBytes: number; isScript?: boolean }>
    }
  >
}) {
  const dataDir = await makeTempDir('opengit-tpl-data-')
  const repoDir = await createTempGitRepo()
  const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
  sharedDb.open()

  const eventBus = createEventBus({ sharedDb })
  const cliAgents = createCliAgentsService({ dataDir: () => dataDir, sharedDb, eventBus })
  cliAgents.open()
  const queues = createQueuesService({ sharedDb, eventBus })
  const repos = new RepoManager(() => undefined)
  const git = createGitApi({ repos, onProgress: () => undefined })
  const repoPins = createRepoPinsStore({ dataDir: () => dataDir })
  const savedSessions = createSavedAgentSessionsStore({ dataDir: () => dataDir })

  const secrets = createSecretsStore(() => dataDir, {
    crypto: {
      isEncryptionAvailable: () => false,
      encryptString: (v) => Buffer.from(v, 'utf8'),
      decryptString: (b) => b.toString('utf8'),
    },
  })
  const mcp = createMcpService({
    dataDir: () => dataDir,
    agentDir: () => path.join(dataDir, 'agent-runtime'),
    secrets,
    openExternal: () => undefined,
  })

  const botsList = options?.bots ?? [
    { id: 'bot-root', name: 'Root Bot' },
    { id: 'bot-sub', name: 'Sub Bot' },
    { id: 'bot-other', name: 'Other Bot' },
  ]
  const skillsMap = options?.skills ?? new Map()
  let botsDbDegraded = Boolean(options?.degradedBotsDb)

  const availMap: Record<string, boolean> = {
    claude: true,
    pi: true,
    opencode: true,
    codex: true,
    antigravity: true,
    cursor: false,
    copilot: false,
    ...(options?.availableAgents ?? {}),
  }

  let settings: AppSettings = mergeSettings(DEFAULT_SETTINGS, {
    agents: {
      configs: {
        claude: { allowAllTools: true, defaultModel: 'prefs-default-claude' },
        pi: { allowAllTools: false, defaultModel: 'prefs-default-pi' },
      },
    },
  })

  let termSeq = 0
  const liveTerms = new Map<
    string,
    { id: string; cwd: string; agentId?: string; commands: string[]; prompts: string[] }
  >()
  const spawnedCommands: Array<{ terminalId: string; cliAgentId: string; command: string }> = []

  const terminal = {
    api: {
      open: async (cwd: string, _size?: { cols: number; rows: number }, agent?: TerminalAgentOpenOptions): Promise<TerminalHandle> => {
        const id = `term-${++termSeq}`
        const settingsFile = agent?.hooks ? path.join(dataDir, `status-${id}.json`) : undefined
        const record = agent?.resumeCliAgentId
          ? cliAgents.terminalHooks.resumeFromTerminal(id, agent.resumeCliAgentId, {
              cwd,
              repoPath: agent.repoPath ?? cwd,
              worktreePath: agent.worktreePath ?? null,
              branch: agent.branch ?? null,
              harnessId: agent.harnessId ?? 'claude',
              task: agent.task ?? null,
              sessionName: agent.sessionName ?? null,
              harnessSessionId: agent.harnessSessionId ?? null,
              initialStatus: agent.initialStatus ?? 'idle',
              activity: agent.initialActivity ?? null,
              config: agent.launch
                ? {
                    harnessId: agent.harnessId ?? 'claude',
                    agentName: agent.launch.agentName ?? 'Claude Code',
                    customCommand: agent.launch.customCommand ?? null,
                    customArgs: [],
                    launchCommand: null,
                    model: agent.launch.model ?? null,
                    ...(agent.launch.reasoningEffort ? { reasoningEffort: agent.launch.reasoningEffort } : {}),
                    usesDefaultModel: !agent.launch.model,
                    allowAllTools: Boolean(agent.launch.allowAllTools),
                    setupCommands: agent.launch.setupCommands ?? [],
                    trustPaths: agent.launch.trustPaths ?? [],
                    attachments: [],
                    task: agent.task ?? null,
                    sessionName: agent.sessionName ?? null,
                    harnessSessionId: agent.harnessSessionId ?? null,
                    resumed: true,
                    hooksKind: agent.hooks ?? null,
                    hookSettingsCreated: Boolean(settingsFile),
                    origin: agent.launch.origin,
                    launchedByBotId: agent.launch.launchedByBotId,
                    managedWorktree: agent.launch.managedWorktree,
                    ...(agent.launch.template !== undefined ? { template: agent.launch.template } : {}),
                  }
                : null,
              origin: agent.launch?.origin,
              launchedByBotId: agent.launch?.launchedByBotId,
            })
          : cliAgents.terminalHooks.createFromTerminal(id, {
              cwd,
              repoPath: agent?.repoPath ?? cwd,
              worktreePath: agent?.worktreePath ?? null,
              branch: agent?.branch ?? null,
              harnessId: agent?.harnessId ?? 'claude',
              task: agent?.task ?? null,
              sessionName: agent?.sessionName ?? null,
              harnessSessionId: agent?.harnessSessionId ?? `hsid-${id}`,
              initialStatus: agent?.initialStatus ?? 'idle',
              activity: agent?.initialActivity ?? null,
              config: agent?.launch
                ? {
                    harnessId: agent.harnessId ?? 'claude',
                    agentName: agent.launch.agentName ?? 'Claude Code',
                    customCommand: agent.launch.customCommand ?? null,
                    customArgs: [],
                    launchCommand: null,
                    model: agent.launch.model ?? null,
                    ...(agent.launch.reasoningEffort ? { reasoningEffort: agent.launch.reasoningEffort } : {}),
                    usesDefaultModel: !agent.launch.model,
                    allowAllTools: Boolean(agent.launch.allowAllTools),
                    setupCommands: agent.launch.setupCommands ?? [],
                    trustPaths: agent.launch.trustPaths ?? [],
                    attachments: [],
                    task: agent.task ?? null,
                    sessionName: agent.sessionName ?? null,
                    harnessSessionId: `hsid-${id}`,
                    resumed: false,
                    hooksKind: agent.hooks ?? null,
                    hookSettingsCreated: Boolean(settingsFile),
                    origin: agent.launch.origin,
                    launchedByBotId: agent.launch.launchedByBotId,
                    managedWorktree: agent.launch.managedWorktree,
                    ...(agent.launch.template !== undefined ? { template: agent.launch.template } : {}),
                  }
                : null,
              origin: agent?.launch?.origin,
              launchedByBotId: agent?.launch?.launchedByBotId,
            })
        liveTerms.set(id, { id, cwd, agentId: record?.id, commands: [], prompts: [] })
        return {
          id,
          pid: 1000 + termSeq,
          shell: 'zsh',
          ...(settingsFile ? { agentStatus: { settings: settingsFile } } : {}),
          ...(record?.id ? { cliAgentId: record.id } : {}),
        }
      },
      write: () => undefined,
      resize: () => undefined,
      close: (id: string) => {
        if (!liveTerms.has(id)) return
        liveTerms.delete(id)
        cliAgents.terminalHooks.handleTerminalClosed(id, 0, 'closed')
      },
      clipboardFiles: async () => [],
      stageSessionFiles: async (inp: { prompt?: string }) => ({
        attachments: [],
        prompt: inp.prompt ?? '',
        promptFile: undefined,
      }),
    },
    isLive: (id: string) => liveTerms.has(id),
    runWhenReady: (id: string, command: string) => {
      const entry = liveTerms.get(id)
      if (entry) {
        entry.commands.push(command)
        spawnedCommands.push({ terminalId: id, cliAgentId: entry.agentId ?? '', command })
      }
      return { promise: Promise.resolve({ trigger: 'output' as const }), cancel: () => undefined }
    },
    writePrompt: async (id: string, text: string) => {
      const entry = liveTerms.get(id)
      if (!entry) return false
      entry.prompts.push(text)
      return true
    },
    closeWithReason: (id: string, reason?: string) => {
      if (!liveTerms.has(id)) return false
      liveTerms.delete(id)
      cliAgents.terminalHooks.handleTerminalClosed(id, 0, reason ?? 'stopped')
      return true
    },
  }

  const app = {
    getOpenTabs: async () => null,
    getRecentRepos: async () => [{ path: repoDir, name: 'demo', lastOpened: Date.now() }],
    getFavorites: async () => [],
    getWorkspaces: async () => [],
    getSettings: async () => settings,
    updateSettings: async (patch: Parameters<typeof mergeSettings>[1]) => {
      settings = mergeSettings(settings, patch)
      return settings
    },
    listAgents: async () =>
      AGENTS.map((a) => ({
        id: a.id,
        name: a.name,
        command: a.command,
        available: Boolean(availMap[a.id]),
      })),
    agentPlugins: async () => [],
    installAgentPlugin: async () => undefined,
    trustAgentWorkspace: async (_agentId: string, cwd: string) => ({ paths: [cwd] }),
    getRepoPins: () => repoPins.getAll(),
  }

  let watchesRef: ReturnType<typeof createCliAgentWatchService> | null = null
  const deliveredWakes: Array<{ botId: string; count: number }> = []

  let templateListBotsUnavailable = false
  const templates = createCliAgentTemplatesService({
    sharedDb,
    listBots: () => (templateListBotsUnavailable ? [] : botsList),
    listAvailableAgents: () => app.listAgents(),
    getManagedLibrarySkill: (id) => {
      const s = skillsMap.get(id)
      return s ? { id: s.id, name: s.name } : null
    },
    isBotsDbDegraded: () => botsDbDegraded,
    listMcpServers: () => mcp.list(),
    onAssignmentsRevoked: (revocations) => watchesRef?.cancelWatchesForTemplateRevocation(revocations) ?? 0,
    eventBus,
  })

  const runtime = createCliAgentRuntime({
    cliAgents,
    terminal,
    repos,
    git,
    app,
    repoPins,
    savedSessions,
    eventBus,
    profileDataDir: () => dataDir,
    templates,
    templateResources: {
      isBotsDbDegraded: () => botsDbDegraded,
      loadManagedSkill: (id) => skillsMap.get(id) ?? null,
      resolveTemplateMcpServers: (names, harnessId) => mcp.resolveTemplateMcpServers(names, harnessId),
    },
    maxConcurrentPerBot: 3,
    timings: {
      runWhenReadyFallbackMs: 10,
      runWhenReadySettleMs: 0,
      promptSubmitDelayMs: 0,
      resumeMessageReadyTimeoutMs: 25,
      resumeMessageFallbackDelayMs: 5,
    },
  })

  const watches = createCliAgentWatchService({
    sharedDb,
    queues,
    cliAgents,
    runtime,
    getBotContext: (botId) => {
      const found = botsList.find((b) => b.id === botId)
      return found ? { botId: found.id, botName: found.name, homeDir: dataDir } : null
    },
    deliverWake: async (botId, items) => {
      deliveredWakes.push({ botId, count: items.length })
      return { status: 'delivered' }
    },
    coalesceWindowMs: 0,
    pruneIntervalMs: 0,
  })
  watchesRef = watches
  watches.register()
  queues.start()
  await watches.start()

  const registry = new BotToolRegistry()
  registerCliAgentBotTools(registry, { cliAgents, runtime })
  watches.registerTools(registry)

  closeables.push(() => {
    watches.shutdown()
    queues.shutdown()
    runtime.shutdown()
    cliAgents.shutdown()
    mcp.shutdown()
    repos.close()
    eventBus.dispose()
    sharedDb.close()
  })

  const makeCtx = (botId: string, actor?: BotToolContext['actor']): BotToolContext => ({
    botId,
    botName: botsList.find((b) => b.id === botId)?.name ?? botId,
    homeDir: dataDir,
    profileIdentity: defaultBotProfileIdentity(),
    emit: () => undefined,
    ...(actor ? { actor } : {}),
  })

  return {
    dataDir,
    repoDir,
    sharedDb,
    cliAgents,
    templates,
    runtime,
    savedSessions,
    setTemplateListBotsUnavailable: (flag: boolean) => {
      templateListBotsUnavailable = flag
    },
    watches,
    registry,
    secrets,
    mcp,
    botsList,
    skillsMap,
    liveTerms,
    spawnedCommands,
    deliveredWakes,
    setBotsDbDegraded: (flag: boolean) => {
      botsDbDegraded = flag
    },
    makeCtx,
    execTool: (name: string, args: unknown, botId = 'bot-root', actor?: BotToolContext['actor']) =>
      registry.executeTool(name, args, makeCtx(botId, actor)),
  }
}

describe('CLI Agent Templates — shared capability matrix, validators & selector resolution', () => {
  it('declares verified capability matrix across all 7 known harnesses including Antigravity worktree-plugin prohibition', () => {
    expect(AGENTS.map((a) => a.id)).toEqual(['claude', 'cursor', 'codex', 'antigravity', 'pi', 'opencode', 'copilot'])

    const claude = getAgentTemplateCapabilities('claude')!
    expect(claude.reasoningEffort.supported).toBe(true)
    expect(claude.systemPromptAddition.supported).toBe(true)
    expect(claude.skills.supported).toBe(true)
    expect(claude.mcp).toMatchObject({ supported: true, strictIsolation: true, mechanism: 'claude-strict-mcp-config' })

    const pi = getAgentTemplateCapabilities('pi')!
    expect(pi.reasoningEffort).toMatchObject({ supported: true, flag: '--thinking' })
    expect(pi.systemPromptAddition).toMatchObject({ supported: true, mechanism: 'pi-append-file' })
    expect(pi.skills).toMatchObject({ supported: true, mechanism: 'pi-skill-dir' })
    expect(pi.mcp).toMatchObject({ supported: false, strictIsolation: false })

    const opencode = getAgentTemplateCapabilities('opencode')!
    expect(opencode.reasoningEffort).toEqual({
      supported: true,
      mechanism: 'model-suffix',
      suggestions: ['low', 'medium', 'high', 'minimal', 'xhigh', 'max', 'none', 'thinking'],
    })
    expect(opencode.reasoningEffort.values).toBeUndefined()
    expect(opencode.reasoningEffort.reason).toBeUndefined()
    expect(opencode.systemPromptAddition).toMatchObject({ supported: true, mechanism: 'opencode-instructions-file' })
    expect(opencode.skills).toMatchObject({ supported: true, mechanism: 'opencode-skills-paths' })
    expect(opencode.mcp).toMatchObject({ supported: false, strictIsolation: false })

    const codex = getAgentTemplateCapabilities('codex')!
    expect(codex.reasoningEffort).toMatchObject({ supported: true, configKey: 'model_reasoning_effort' })
    expect(codex.systemPromptAddition.supported).toBe(false)
    expect(codex.skills.supported).toBe(false)
    expect(codex.mcp).toMatchObject({ supported: false, strictIsolation: false })

    const agy = getAgentTemplateCapabilities('antigravity')!
    expect(agy.reasoningEffort.supported).toBe(true)
    expect(agy.systemPromptAddition.supported).toBe(false)
    expect(agy.skills.supported).toBe(false)
    expect(agy.mcp.supported).toBe(false)
    expect(agy.systemPromptAddition.reason).toContain('.agents/plugins/')

    expect(getAgentTemplateCapabilities('custom')).toBeNull()
  })

  it('validates template inputs: rejects custom harness, empty model, NUL/oversized prompt, unsupported capabilities, OAuth & !command MCP', () => {
    expect(
      validateCliAgentTemplateInput({ name: 'Bad', harnessId: 'custom', model: 'x' }).ok,
    ).toBe(false)
    expect(
      validateCliAgentTemplateInput({ name: 'No Model', harnessId: 'claude', model: '   ' }).ok,
    ).toBe(false)
    expect(
      validateCliAgentTemplateInput({
        name: 'NUL Prompt',
        harnessId: 'claude',
        model: 'sonnet',
        systemPromptAddition: 'hello\0world',
      }).ok,
    ).toBe(false)
    expect(
      validateCliAgentTemplateInput({
        name: 'Huge Prompt',
        harnessId: 'claude',
        model: 'sonnet',
        systemPromptAddition: 'a'.repeat(MAX_CLI_AGENT_TEMPLATE_SYSTEM_PROMPT_BYTES + 1),
      }).ok,
    ).toBe(false)
    expect(
      validateCliAgentTemplateInput({
        name: 'Agy Prompt',
        harnessId: 'antigravity',
        model: 'gemini-2.5-pro',
        systemPromptAddition: 'not allowed',
      }).ok,
    ).toBe(false)
    expect(
      validateCliAgentTemplateInput({
        name: 'Pi MCP',
        harnessId: 'pi',
        model: 'sonnet',
        mcpServerNames: ['docs'],
      }).ok,
    ).toBe(false)

    // OAuth & Pi `!command` checks
    expect(
      checkMcpServerTemplateCompatibility('oauth-srv', { url: 'https://mcp.example.com' }, 'claude'),
    ).toMatchObject({ ok: false, code: 'mcp_oauth_unsupported' })
    expect(
      checkMcpServerTemplateCompatibility(
        'pi-cmd-srv',
        { command: 'node', env: { TOKEN: '!op read secret' } },
        'claude',
      ),
    ).toMatchObject({ ok: false, code: 'mcp_pi_command_unsupported' })
    expect(findPiCommandSyntaxInMcpConfig({ url: 'https://a.test', headers: { Authorization: '!get-token' } })).toEqual([
      'headers.Authorization',
    ])
  })

  it('evaluates tri-state overrides and resolves bot template selectors deterministically (ID before case-insensitive name)', () => {
    expect(evaluateEffectiveTemplateAssignment(false, 'inherit')).toEqual({ effectiveAssigned: false, assignedViaGlobal: false })
    expect(evaluateEffectiveTemplateAssignment(true, 'inherit')).toEqual({ effectiveAssigned: true, assignedViaGlobal: true })
    expect(evaluateEffectiveTemplateAssignment(true, 'exclude')).toEqual({ effectiveAssigned: false, assignedViaGlobal: false })
    expect(evaluateEffectiveTemplateAssignment(false, 'include')).toEqual({ effectiveAssigned: true, assignedViaGlobal: false })

    const assigned = [
      {
        id: 'tpl-1',
        name: 'Reviewer',
        about: 'Review code',
        harnessId: 'claude',
        harnessName: 'Claude Code',
        harnessAvailable: true,
        model: 'sonnet',
        reasoningEffort: null,
        hasSystemPromptAddition: false,
        skillCount: 0,
        mcpServerCount: 0,
      },
      {
        id: 'tpl-2',
        name: 'tpl-1', // deliberately collides with tpl-1's ID to verify exact ID wins!
        about: 'Other',
        harnessId: 'pi',
        harnessName: 'pi',
        harnessAvailable: true,
        model: 'gpt-4o',
        reasoningEffort: null,
        hasSystemPromptAddition: false,
        skillCount: 0,
        mcpServerCount: 0,
      },
    ]

    expect(resolveBotTemplateSelector('tpl-1', assigned)).toMatchObject({ ok: true, template: { id: 'tpl-1' } })
    expect(resolveBotTemplateSelector('  reviewer ', assigned)).toMatchObject({ ok: true, template: { id: 'tpl-1' } })
    expect(resolveBotTemplateSelector('missing', assigned)).toMatchObject({ ok: false, code: 'template_not_found' })
    expect(resolveBotTemplateSelector('Reviewer', [])).toMatchObject({ ok: false, code: 'no_templates_assigned' })
  })
})

describe('CLI Agent Templates — harness command builders & composed configs', () => {
  it('composes OpenCode OPENCODE_CONFIG_CONTENT with plugins, model, instructions, and skills on BOTH start and resume', () => {
    const startCmd = buildSessionCommand(
      { task: 'Fix bug', agent: 'opencode', command: '', setup: '' },
      '/profile/opencode-status',
      {
        model: 'anthropic/claude-sonnet-4-5',
        systemPromptFile: '/profile/cli-agent-runtime/sessions/s1/system-prompt.md',
        skillsDir: '/profile/cli-agent-runtime/sessions/s1/skills',
      },
    )
    expect(startCmd).toContain('OPENCODE_CONFIG_CONTENT=')
    expect(startCmd).toContain('"/profile/opencode-status"')
    expect(startCmd).toContain('"model":"anthropic/claude-sonnet-4-5"')
    expect(startCmd).toContain('"instructions":["/profile/cli-agent-runtime/sessions/s1/system-prompt.md"]')
    expect(startCmd).toContain('"skills":{"paths":["/profile/cli-agent-runtime/sessions/s1/skills"]}')

    const resumeCmd = buildResumeSessionCommand('opencode', 'ses_99', '/profile/opencode-status', {
      model: 'anthropic/claude-sonnet-4-5',
      systemPromptFile: '/profile/cli-agent-runtime/sessions/s1/system-prompt.md',
      skillsDir: '/profile/cli-agent-runtime/sessions/s1/skills',
    })!
    expect(resumeCmd).toContain('OPENCODE_CONFIG_CONTENT=')
    expect(resumeCmd).toContain('"model":"anthropic/claude-sonnet-4-5"')
    expect(resumeCmd).not.toContain('"agents":')
    expect(resumeCmd).toContain('"instructions":["/profile/cli-agent-runtime/sessions/s1/system-prompt.md"]')
    expect(resumeCmd).toContain('"skills":{"paths":["/profile/cli-agent-runtime/sessions/s1/skills"]}')
    expect(resumeCmd).toContain("--session 'ses_99'")

    // With reasoning variant, OpenCode emits root base model + agents.build.model alongside plugins/instructions/skills on launch and resume.
    const startVariantCmd = buildSessionCommand(
      { task: 'Deep review', agent: 'opencode', command: '', setup: '' },
      '/profile/opencode-status',
      {
        model: 'openai/gpt-6.1-sol',
        reasoningEffort: 'custom_tier-2.5:deep',
        systemPromptFile: '/profile/cli-agent-runtime/sessions/s1/system-prompt.md',
        skillsDir: '/profile/cli-agent-runtime/sessions/s1/skills',
      },
    )
    expect(startVariantCmd).toContain('"model":"openai/gpt-6.1-sol"')
    expect(startVariantCmd).toContain('"agents":{"build":{"model":"openai/gpt-6.1-sol#custom_tier-2.5:deep"}}')
    expect(startVariantCmd).toContain('"instructions":["/profile/cli-agent-runtime/sessions/s1/system-prompt.md"]')
    expect(startVariantCmd).toContain('"skills":{"paths":["/profile/cli-agent-runtime/sessions/s1/skills"]}')

    const resumeVariantCmd = buildResumeSessionCommand('opencode', 'ses_99', '/profile/opencode-status', {
      model: 'openai/gpt-6.1-sol',
      reasoningEffort: 'custom_tier-2.5:deep',
      systemPromptFile: '/profile/cli-agent-runtime/sessions/s1/system-prompt.md',
      skillsDir: '/profile/cli-agent-runtime/sessions/s1/skills',
    })!
    expect(resumeVariantCmd).toContain('"model":"openai/gpt-6.1-sol"')
    expect(resumeVariantCmd).toContain('"agents":{"build":{"model":"openai/gpt-6.1-sol#custom_tier-2.5:deep"}}')
    expect(resumeVariantCmd).toContain("--session 'ses_99'")
  })

  it('coexists Claude --settings with --effort, --append-system-prompt-file, --plugin-dir, and --mcp-config --strict-mcp-config on start and resume', () => {
    const startCmd = buildSessionCommand(
      { task: 'Review PR', agent: 'claude', command: '', setup: '' },
      '/profile/claude-hooks.json',
      {
        model: 'claude-sonnet-4-5',
        reasoningEffort: 'high',
        systemPromptFile: '/profile/sessions/s1/system-prompt.md',
        skillsDir: '/profile/sessions/s1/skills-plugin',
        mcpConfigFile: '/profile/sessions/s1/mcp-config.json',
        strictMcpConfig: true,
      },
    )
    expect(startCmd).toContain("--settings '/profile/claude-hooks.json'")
    expect(startCmd).toContain("--model 'claude-sonnet-4-5'")
    expect(startCmd).toContain("--effort 'high'")
    expect(startCmd).toContain("--append-system-prompt-file '/profile/sessions/s1/system-prompt.md'")
    expect(startCmd).toContain("--plugin-dir '/profile/sessions/s1/skills-plugin'")
    expect(startCmd).toContain("--mcp-config '/profile/sessions/s1/mcp-config.json' --strict-mcp-config")

    const resumeCmd = buildResumeSessionCommand('claude', 'cl_1', '/profile/claude-hooks.json', {
      model: 'claude-sonnet-4-5',
      reasoningEffort: 'high',
      systemPromptFile: '/profile/sessions/s1/system-prompt.md',
      skillsDir: '/profile/sessions/s1/skills-plugin',
      mcpConfigFile: '/profile/sessions/s1/mcp-config.json',
      strictMcpConfig: true,
    })!
    expect(resumeCmd).toContain("--settings '/profile/claude-hooks.json'")
    expect(resumeCmd).toContain("--mcp-config '/profile/sessions/s1/mcp-config.json' --strict-mcp-config")
    expect(resumeCmd).toContain("--resume 'cl_1'")
  })

  it('places Codex --model and -c model_reasoning_effort before resume subcommand with zero secrets', () => {
    const resumeCmd = buildResumeSessionCommand('codex', 'thr_42', undefined, {
      model: 'gpt-5.3-codex',
      reasoningEffort: 'high',
    })!
    const modelIdx = resumeCmd.indexOf("--model 'gpt-5.3-codex'")
    const effortIdx = resumeCmd.indexOf(`-c 'model_reasoning_effort="high"'`)
    const resumeIdx = resumeCmd.indexOf("resume 'thr_42'")
    expect(modelIdx).toBeGreaterThan(-1)
    expect(effortIdx).toBeGreaterThan(modelIdx)
    expect(resumeIdx).toBeGreaterThan(effortIdx)
  })
})

describe('CLI Agent Templates — SQLite v13 -> v14 migration, CRUD, tri-state assignments & revocations', () => {
  it('migrates v13 opengit.sqlite to v14 preserving existing rows and enforces CRUD, revisions, delete blockers, and onBotDeleted', async () => {
    const dir = await makeTempDir('opengit-mig-v14-')
    const dbPath = path.join(dir, 'opengit.sqlite')

    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, {
      name: 'opengit',
      filePath: dbPath,
      migrations: OPENGIT_MIGRATIONS.filter((m) => m.version <= 13),
      maxKnownVersion: 13,
    })
    raw
      .prepare('INSERT INTO event_streams (stream_id, kind, created_at) VALUES (?, ?, ?)')
      .run('legacy-stream', CLI_AGENT_STREAM_KIND, 1234)
    raw.close()

    const upgraded = openOpengitDb(dbPath)
    closeables.push(() => upgraded.close())
    expect(OPENGIT_SCHEMA_VERSION).toBe(15)
    expect(upgraded.getSchemaVersion()).toBe(15)
    expect(
      upgraded.rawDb.prepare('SELECT stream_id FROM event_streams WHERE stream_id = ?').get('legacy-stream')?.stream_id,
    ).toBe('legacy-stream')

    const h = await createFullTemplateHarness()

    // Create template with case-insensitive uniqueness & immutable ID across rename
    const created = await h.templates.api.create({
      name: 'Local Reviewer',
      about: 'Use local model for reviews',
      harnessId: 'claude',
      model: 'claude-sonnet-4-5',
      reasoningEffort: 'medium',
      systemPromptAddition: 'Always check edge cases.',
      assignToAllBots: false,
    })
    expect(created.currentRevision).toBe(1)
    expect(created.effectiveBotCount).toBe(0)

    await expect(
      h.templates.api.create({
        name: '  local   reviewer ',
        harnessId: 'pi',
        model: 'gpt-4o',
      }),
    ).rejects.toThrow(/already exists/i)

    const rev1 = h.templates.getCurrentRevision(created.id)!
    const renamed = await h.templates.api.update(created.id, {
      name: 'Renamed Reviewer',
      about: 'Updated guidance',
      harnessId: 'claude',
      model: 'claude-opus-4',
      reasoningEffort: 'high',
      assignToAllBots: true,
    })
    expect(renamed.id).toBe(created.id)
    expect(renamed.currentRevision).toBe(2)
    expect(renamed.effectiveBotCount).toBe(3) // all 3 bots inherit global toggle!
    // Revision 1 preserved immutably!
    expect(h.templates.getRevisionById(rev1.id)?.model).toBe('claude-sonnet-4-5')

    // Newly added bot inherits assignToAllBots automatically with zero explicit override rows
    h.botsList.push({ id: 'bot-new', name: 'New Bot' })
    expect(h.templates.isTemplateAssignedToBot('bot-new', created.id)).toBe(true)

    // Explicit exclude overrides global-on; explicit include overrides global-off
    await h.templates.api.setBotOverrides('bot-sub', [{ templateId: created.id, mode: 'exclude' }])
    expect(h.templates.isTemplateAssignedToBot('bot-sub', created.id)).toBe(false)
    expect(h.templates.isTemplateAssignedToBot('bot-root', created.id)).toBe(true)

    // Delete blocked while assignToAllBots is true
    const blockedGlobal = await h.templates.api.delete(created.id)
    expect(blockedGlobal).toMatchObject({ deleted: false, blocked: true, assignToAllBots: true })

    // Turn global off & set explicit include on bot-root
    await h.templates.api.update(created.id, {
      name: 'Renamed Reviewer',
      harnessId: 'claude',
      model: 'claude-opus-4',
      assignToAllBots: false,
    })
    expect(h.templates.isTemplateAssignedToBot('bot-root', created.id)).toBe(false)
    expect(h.templates.isTemplateAssignedToBot('bot-new', created.id)).toBe(false)

    await h.templates.api.setBotOverrides('bot-root', [{ templateId: created.id, mode: 'include' }])
    expect(h.templates.isTemplateAssignedToBot('bot-root', created.id)).toBe(true)

    // Delete blocked while explicit include exists
    const blockedInclude = await h.templates.api.delete(created.id)
    expect(blockedInclude).toMatchObject({ deleted: false, blocked: true })

    // onBotDeleted cleans up override rows
    expect(h.templates.onBotDeleted('bot-root')).toBe(1)
    expect(h.templates.onBotDeleted('bot-sub')).toBe(1)

    // Now delete succeeds and retains historical revision rows!
    const deleted = await h.templates.api.delete(created.id)
    expect(deleted.deleted).toBe(true)
    expect(h.templates.getLiveTemplateRecord(created.id)).toBeNull()
    expect(h.templates.getRevisionById(rev1.id)?.model).toBe('claude-sonnet-4-5')
  })

  it('enforces bot discovery, launch allowlist, override rejection, MCP bridge parity, watch revocation, workflow intersection, and worktree cleanup safety', async () => {
    const h = await createFullTemplateHarness()

    // Zero assigned templates -> actionable guidance pointing to Preferences + Edit bot
    const emptyList = await h.execTool('list_cli_agent_templates', {}, 'bot-root')
    expect(emptyList.text).toContain('Preferences › CLI Agent Templates')
    expect((emptyList.details as { templates: unknown[] }).templates).toEqual([])

    const deniedZero = await h.execTool(
      'start_cli_agent',
      { repoPath: h.repoDir, template: 'anything' },
      'bot-root',
    )
    expect(deniedZero.isError).toBe(true)
    expect(deniedZero.text).toContain('Preferences › CLI Agent Templates')

    // Raw agent/command/model/allowAllTools overrides rejected with invalid_input
    for (const forbidden of [
      { repoPath: h.repoDir, agent: 'claude' },
      { repoPath: h.repoDir, template: 't', command: 'bash' },
      { repoPath: h.repoDir, template: 't', model: 'evil-model' },
      { repoPath: h.repoDir, template: 't', allowAllTools: true },
    ]) {
      const res = await h.execTool('start_cli_agent', forbidden, 'bot-root')
      expect(res.isError).toBe(true)
      expect((res.details as { code?: string }).code).toBe('invalid_input')
    }

    // Create secret + MCP server + managed skill + template
    await h.secrets.api.set({ name: 'API_KEY', value: 'ogk_super_secret_token_1234567890abcdef' })
    await h.mcp.api.saveServer({
      name: 'docs-mcp',
      config: {
        command: 'node',
        args: ['server.js'],
        env: { API_TOKEN: '${secret:API_KEY}' },
      },
    })
    const skillDir = await makeTempDir('opengit-skill-att-')
    const scriptFile = path.join(skillDir, 'lint.sh')
    await fs.writeFile(scriptFile, '#!/bin/sh\necho LINT_OK\n', 'utf8')
    h.skillsMap.set(7, {
      id: 7,
      name: 'code-review',
      description: 'Structured review checklist',
      content: '# Code Review\nCheck tests and security.',
      attachments: [{ id: 'att-1', originalName: 'lint.sh', storedPath: scriptFile, sizeBytes: 24, isScript: true }],
    })

    const tplShared = await h.templates.api.create({
      name: 'Claude Strict',
      about: 'Strict Claude coding template',
      harnessId: 'claude',
      model: 'claude-sonnet-4-5',
      reasoningEffort: 'high',
      systemPromptAddition: 'PRIVATE_OWNER_PROMPT_DO_NOT_LEAK',
      skillIds: [7],
      mcpServerNames: ['docs-mcp'],
      assignToAllBots: true,
    })
    const tplSubOnly = await h.templates.api.create({
      name: 'Sub-Only Pi',
      about: 'Only assigned to sub-bot',
      harnessId: 'pi',
      model: 'openai/gpt-4o',
      assignToAllBots: false,
    })
    await h.templates.api.setBotOverrides('bot-sub', [{ templateId: tplSubOnly.id, mode: 'include' }])

    // Skill Library & MCP delete-impact lookups report referencing template names!
    expect(h.templates.findTemplatesUsingLibrarySkill(7).map((t) => t.name)).toEqual(['Claude Strict'])
    expect(h.templates.findTemplatesUsingMcpServer('docs-mcp').map((t) => t.name)).toEqual(['Claude Strict'])

    // Sanitized bot discovery never leaks prompt body, skill body, MCP secrets, or paths
    const discovered = await h.execTool('list_cli_agent_templates', {}, 'bot-root')
    expect(discovered.isError).toBeFalsy()
    expect(discovered.text).toContain('Claude Strict')
    expect(discovered.text).not.toContain('PRIVATE_OWNER_PROMPT_DO_NOT_LEAK')
    expect(discovered.text).not.toContain('ogk_super_secret_token')
    expect(discovered.text).not.toContain('Sub-Only Pi')

    // Launch via template name (case-insensitive)
    const started = await h.execTool(
      'start_cli_agent',
      { repoPath: h.repoDir, template: '  claude strict ', task: 'Fix bug' },
      'bot-root',
    )
    expect(started.isError).toBeFalsy()
    const startedId = (started.details as { cliAgentId: string }).cliAgentId
    const startedWorktree = (started.details as { worktreePath: string }).worktreePath

    // Verify materialized session dir lives under <profileDataDir>/cli-agent-runtime/sessions/<id> with 0700/0600, NOT os.tmpdir()
    const sessionDir = cliAgentSessionRuntimeDir(h.dataDir, startedId)
    expect(sessionDir.startsWith(h.dataDir)).toBe(true)
    expect(existsSync(path.join(sessionDir, 'system-prompt.md'))).toBe(true)
    expect(existsSync(path.join(sessionDir, 'skills-plugin', '.claude-plugin', 'plugin.json'))).toBe(true)
    expect(existsSync(path.join(sessionDir, 'skills-plugin', 'skills', 'code-review', 'SKILL.md'))).toBe(true)
    expect(existsSync(path.join(sessionDir, 'skills-plugin', 'skills', 'code-review', 'lint.sh'))).toBe(true)
    expect(existsSync(path.join(sessionDir, 'mcp-config.json'))).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(sessionDir).mode & 0o777).toBe(0o700)
      expect(statSync(path.join(sessionDir, 'mcp-config.json')).mode & 0o777).toBe(0o600)
      expect(statSync(path.join(sessionDir, 'system-prompt.md')).mode & 0o777).toBe(0o600)
    }
    // Resolved secret is inside 0600 mcp-config.json and NEVER in spawned argv or get_cli_agent output!
    const mcpJson = JSON.parse(await fs.readFile(path.join(sessionDir, 'mcp-config.json'), 'utf8')) as {
      mcpServers: Record<string, { env?: Record<string, string> }>
    }
    expect(mcpJson.mcpServers['docs-mcp']?.env?.API_TOKEN).toBe('ogk_super_secret_token_1234567890abcdef')
    const lastCmd = h.spawnedCommands.at(-1)!.command
    expect(lastCmd).toContain('--strict-mcp-config')
    expect(lastCmd).toContain('--append-system-prompt-file')
    expect(lastCmd).toContain('--plugin-dir')
    expect(lastCmd).not.toContain('ogk_super_secret_token')
    expect(lastCmd).not.toContain('PRIVATE_OWNER_PROMPT_DO_NOT_LEAK')

    // get_cli_agent exposes redacted template provenance without prompt body or secrets
    const detailsRes = await h.execTool('get_cli_agent', { cliAgentId: startedId }, 'bot-root')
    expect(detailsRes.text).toContain('Claude Strict')
    expect(detailsRes.text).not.toContain('PRIVATE_OWNER_PROMPT_DO_NOT_LEAK')
    expect(detailsRes.text).not.toContain('ogk_super_secret_token')

    // Other bot cannot send, stop, resume, watch, or remove worktree of bot-root's session (even with force: true!)
    const otherSend = await h.execTool('send_cli_agent_message', { cliAgentId: startedId, text: 'hijack' }, 'bot-other')
    expect(otherSend.isError).toBe(true)
    expect((otherSend.details as { code?: string }).code).toBe('access_denied')

    const otherWatch = await h.execTool('watch_cli_agent', { cliAgentId: startedId }, 'bot-other')
    expect(otherWatch.isError).toBe(true)
    expect((otherWatch.details as { code?: string }).code).toBe('access_denied')

    const otherClose = await h.execTool('close_cli_agent', { cliAgentId: startedId }, 'bot-other')
    expect(otherClose.isError).toBe(true)
    expect((otherClose.details as { code?: string }).code).toBe('access_denied')

    const otherRemoveWt = await h.execTool(
      'remove_cli_worktree',
      { repoPath: h.repoDir, worktreePath: startedWorktree, force: true },
      'bot-other',
    )
    expect(otherRemoveWt.isError).toBe(true)
    expect((otherRemoveWt.details as { code?: string }).code).toBe('access_denied')
    // Session is STILL live and worktree still exists!
    expect(h.runtime.getLiveInfo(startedId).live).toBe(true)
    expect(existsSync(startedWorktree)).toBe(true)

    // Workflow escalation prevention:
    // 1. Root bot running sub-bot's workflow (`triggerActorBotId: 'bot-root'`, `runAsBotId: 'bot-sub'`)
    //    enforces `bot-root ∩ bot-sub`: Sub-Only Pi is DENIED even though bot-sub has it!
    const wfActorSub = {
      kind: 'workflow' as const,
      workflowId: 'wf-sub',
      runId: 'run-1',
      authorKind: 'bot' as const,
      authorBotId: 'bot-sub',
      runAsBotId: 'bot-sub',
      triggerActorBotId: 'bot-root',
    }
    const wfDiscovery = await h.execTool('list_cli_agent_templates', {}, 'bot-sub', wfActorSub)
    expect((wfDiscovery.details as { templates: Array<{ name: string }> }).templates.map((t) => t.name)).toEqual([
      'Claude Strict',
    ])
    const wfEscalation = await h.execTool(
      'start_cli_agent',
      { repoPath: h.repoDir, template: tplSubOnly.id, task: 'Escalate' },
      'bot-sub',
      wfActorSub,
    )
    expect(wfEscalation.isError).toBe(true)
    expect((wfEscalation.details as { code?: string }).code).toBe('template_not_found')

    // 2. Bot-authored workflow with no resolved bot fails closed
    expect(() =>
      resolveCliAgentCallerFromToolContext({
        botId: '',
        actor: {
          kind: 'workflow',
          workflowId: 'wf-orphan',
          runId: 'run-2',
          authorKind: 'bot',
          authorBotId: null,
          runAsBotId: null,
        },
      }),
    ).toThrow(CliAgentRuntimeError)

    // 3. Strictly user-authored workspace workflow (`authorKind: 'user'`, `runAsBotId: null`) stays owner-exempt!
    expect(
      resolveCliAgentCallerFromToolContext({
        botId: undefined,
        actor: {
          kind: 'workflow',
          workflowId: 'wf-user',
          runId: 'run-3',
          authorKind: 'user',
          authorBotId: null,
          runAsBotId: null,
        },
      }),
    ).toEqual({ kind: 'owner' })

    // Active watch revocation on unassignment:
    const regWatch = await h.execTool('watch_cli_agent', { cliAgentId: startedId, until: 'ended' }, 'bot-root')
    expect(regWatch.isError).toBeFalsy()
    const watchId = (regWatch.details as { watchId: string }).watchId
    expect(watchId).toBeTruthy()
    expect(h.watches.getWatch(watchId)?.status).toBe('active')

    // Exclude bot-root from tplShared -> watch is immediately cancelled, lifecycle blocked, no wakes fired!
    await h.templates.api.setBotOverrides('bot-root', [{ templateId: tplShared.id, mode: 'exclude' }])
    expect(h.watches.getWatch(watchId)?.status).toBe('cancelled')
    expect(h.watches.getWatch(watchId)?.fireReason).toBe('template_unassigned')
    expect(h.deliveredWakes.length).toBe(0)

    // cancel_cli_agent_watch remains idempotent on already-cancelled watch
    const cancelAgain = await h.execTool('cancel_cli_agent_watch', { watchId }, 'bot-root')
    expect(cancelAgain.isError).toBeFalsy()

    // bot-root can no longer close its own session after template revocation
    const revokedClose = await h.execTool('close_cli_agent', { cliAgentId: startedId }, 'bot-root')
    expect(revokedClose.isError).toBe(true)
    expect((revokedClose.details as { code?: string }).code).toBe('access_denied')

    // Re-enabling assignment grants future rights without resurrecting cancelled watch
    await h.templates.api.setBotOverrides('bot-root', [{ templateId: tplShared.id, mode: 'inherit' }])
    expect(h.watches.getWatch(watchId)?.status).toBe('cancelled')

    // Owner closes the session -> session runtime artifacts cleaned up on exit!
    await h.runtime.closeSession(startedId, { kind: 'owner' })
    expect(existsSync(sessionDir)).toBe(false)

    // Edit template to rev 2 with a different model, then owner resumes -> reproduces FROZEN rev 1 AND preserves origin: 'bot' & launchedByBotId!
    await h.templates.api.update(tplShared.id, {
      name: 'Claude Strict v2',
      harnessId: 'claude',
      model: 'claude-opus-4-future',
      reasoningEffort: 'low',
      systemPromptAddition: 'NEW_PROMPT_SHOULD_NOT_REPLACE_FROZEN',
      skillIds: [7],
      mcpServerNames: ['docs-mcp'],
      assignToAllBots: true,
    })

    const ownerResumed = await h.runtime.resumeSession({ cliAgentId: startedId }, { kind: 'owner' })
    expect(ownerResumed.origin).toBe('bot')
    expect(ownerResumed.launchedByBotId).toBe('bot-root')
    expect(ownerResumed.config?.template?.revision).toBe(1)
    expect(ownerResumed.config?.template?.model).toBe('claude-sonnet-4-5')
    expect(ownerResumed.config?.model).toBe('claude-sonnet-4-5')
    expect(ownerResumed.config?.reasoningEffort).toBe('high')
    // Frozen prompt & artifacts re-materialized on resume!
    expect(await fs.readFile(path.join(sessionDir, 'system-prompt.md'), 'utf8')).toBe('PRIVATE_OWNER_PROMPT_DO_NOT_LEAK')
    expect(h.spawnedCommands.at(-1)!.command).toContain("--model 'claude-sonnet-4-5'")
    expect(h.spawnedCommands.at(-1)!.command).toContain("--effort 'high'")
    expect(h.spawnedCommands.at(-1)!.command).toContain('--strict-mcp-config')

    // Bot MCP bridge parity: CLI-backed bot sees identical list_cli_agent_templates and start_cli_agent schema & enforcement!
    const bridge = createBotMcpBridgeServer()
    closeables.push(() => bridge.close())
    const session = await bridge.registerSession({
      botId: 'bot-root',
      getBotName: () => 'Root Bot',
      homeDir: h.dataDir,
      registry: h.registry,
      getProfileIdentity: () => defaultBotProfileIdentity(),
      emit: () => undefined,
    })
    const listResp = await fetch(session.endpointUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    const listJson = (await listResp.json()) as {
      result: { tools: Array<{ name: string; inputSchema: { required?: string[]; anyOf?: unknown; properties?: Record<string, unknown> } }> }
    }
    const startSchema = listJson.result.tools.find((t) => t.name === 'start_cli_agent')!
    expect(startSchema.inputSchema.required).toEqual(['repoPath', 'template'])
    expect(startSchema.inputSchema.anyOf).toEqual([
      {
        required: ['task'],
        properties: { task: { type: 'string', minLength: 1, pattern: '\\S' } },
      },
      {
        required: ['prompt'],
        properties: { prompt: { type: 'string', minLength: 1, pattern: '\\S' } },
      },
    ])
    const validateStartInput = new Ajv({ strict: false }).compile(startSchema.inputSchema)
    expect(
      validateStartInput({ repoPath: '/repo', template: 'Template', task: '   ', prompt: 'Valid prompt' }),
    ).toBe(true)
    expect(validateStartInput({ repoPath: '/repo', template: 'Template', prompt: 'Valid prompt' })).toBe(true)
    expect(validateStartInput({ repoPath: '/repo', template: 'Template', task: 'Valid task' })).toBe(true)
    expect(
      validateStartInput({ repoPath: '/repo', template: 'Template', task: '   ', prompt: '   ' }),
    ).toBe(false)
    expect(startSchema.inputSchema.properties?.agent).toBeUndefined()
    expect(listJson.result.tools.some((t) => t.name === 'list_cli_agent_templates')).toBe(true)

    // Bot sub-bot tools reject template assignment mutations on create_bot & update_bot without partial mutation
    let createCalled = false
    let updateCalled = false
    const subTools = createSubBotTools({
      createSubBot: async () => {
        createCalled = true
        return { ok: false, code: 'error', reason: 'should not run' }
      },
      updateBot: async () => {
        updateCalled = true
        return { ok: false, code: 'error', reason: 'should not run' }
      },
      getBotStatus: async () => ({ ok: false, code: 'not_found', reason: 'nope' }),
      listBots: async () => ({ ok: true, bots: [], callerIsSubBot: false }),
      getBot: async () => ({ ok: false, code: 'not_found', reason: 'nope' }),
      stopSubBot: async () => ({ ok: false, code: 'not_found', reason: 'nope' }),
    })
    const createBotTool = subTools.find((t) => t.name === 'create_bot')!
    const updateBotTool = subTools.find((t) => t.name === 'update_bot')!
    const rejectedCreate = await createBotTool.handler(h.makeCtx('bot-root'), {
      name: 'Child',
      about: 'Test',
      cliAgentTemplates: [tplShared.id],
    })
    expect(rejectedCreate.isError).toBe(true)
    expect(createCalled).toBe(false)
    const rejectedUpdate = await updateBotTool.handler(h.makeCtx('bot-root'), {
      name: 'New Name',
      cliAgentTemplateOverrides: [{ templateId: tplShared.id, mode: 'include' }],
    })
    expect(rejectedUpdate.isError).toBe(true)
    expect(updateCalled).toBe(false)
  })

  it('fails atomic preflight with zero worktrees, PTYs, DB rows, or temp files on missing skill, degraded DB, or missing MCP', async () => {
    const h = await createFullTemplateHarness()

    const skillDir = await makeTempDir('opengit-skill-pre-')
    const f = path.join(skillDir, 'helper.txt')
    await fs.writeFile(f, 'hello', 'utf8')
    h.skillsMap.set(11, {
      id: 11,
      name: 'deploy-helper',
      description: 'Deploy',
      content: 'Run deploy',
      attachments: [{ id: 'a1', originalName: 'helper.txt', storedPath: f, sizeBytes: 5 }],
    })

    const tpl = await h.templates.api.create({
      name: 'Skill Tpl',
      harnessId: 'pi',
      model: 'openai/gpt-4o',
      skillIds: [11],
      assignToAllBots: true,
    })

    // Delete skill after template creation -> preflight fails cleanly with zero side effects!
    h.skillsMap.delete(11)
    const worktreesBefore = (await execFileSync('git', ['worktree', 'list'], { cwd: h.repoDir, encoding: 'utf8' }))
    const resMissingSkill = await h.execTool(
      'start_cli_agent',
      { repoPath: h.repoDir, template: tpl.id, task: 'Should fail' },
      'bot-root',
    )
    expect(resMissingSkill.isError).toBe(true)
    expect((resMissingSkill.details as { code?: string }).code).toBe('skill_unavailable')
    expect(h.liveTerms.size).toBe(0)
    expect((await h.cliAgents.cliAgentsApi.list()).length).toBe(0)
    expect(execFileSync('git', ['worktree', 'list'], { cwd: h.repoDir, encoding: 'utf8' })).toBe(worktreesBefore)

    // Restore skill, mark bots.sqlite degraded -> fails closed with degraded!
    h.skillsMap.set(11, {
      id: 11,
      name: 'deploy-helper',
      description: 'Deploy',
      content: 'Run deploy',
      attachments: [{ id: 'a1', originalName: 'helper.txt', storedPath: f, sizeBytes: 5 }],
    })
    h.setBotsDbDegraded(true)
    const resDegraded = await h.execTool(
      'start_cli_agent',
      { repoPath: h.repoDir, template: tpl.id, task: 'Should fail degraded' },
      'bot-root',
    )
    expect(resDegraded.isError).toBe(true)
    expect((resDegraded.details as { code?: string }).code).toBe('degraded')
    expect(h.liveTerms.size).toBe(0)

    // Startup orphan sweep cleans orphaned ended/crashed dirs while preserving live session dirs
    const orphanDir = cliAgentSessionRuntimeDir(h.dataDir, 'orphan-session-id')
    const liveDir = cliAgentSessionRuntimeDir(h.dataDir, 'live-session-id')
    await fs.mkdir(orphanDir, { recursive: true })
    await fs.mkdir(liveDir, { recursive: true })
    const swept = sweepOrphanedSessionRuntimeDirs(h.dataDir, new Set(['live-session-id']))
    expect(swept.removed).toContain('orphan-session-id')
    expect(existsSync(orphanDir)).toBe(false)
    expect(existsSync(liveDir)).toBe(true)
  })

  it('sanitizes Remote Web BotSummary preserving safe assigned template summaries without paths or secrets', () => {
    const rawBot = {
      id: 'b1',
      name: 'Helper',
      parentBotId: null,
      groupId: null,
      about: 'Runs locally',
      createdAt: 1,
      updatedAt: 1,
      model: null,
      resolvedModel: null,
      reasoningEffort: null,
      settings: { showThinkingAndTools: false },
      mcpServers: [],
      homeDir: '/Users/alice/.opengit/bots/b1',
      piSessionFile: null,
      greeted: false,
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
      cliAgentTemplates: [
        {
          id: 'tpl-1',
          name: 'Local Claude',
          about: 'Safe review',
          harnessId: 'claude',
          harnessName: 'Claude Code',
          harnessAvailable: true,
          model: 'claude-sonnet-4-5',
          reasoningEffort: 'medium',
          hasSystemPromptAddition: true,
          skillCount: 1,
          mcpServerCount: 1,
        },
      ],
    } as BotSummary

    const safe = sanitizeBotSummaryForWeb(rawBot)
    expect('homeDir' in safe).toBe(false)
    expect(safe.cliAgentTemplates).toHaveLength(1)
    expect(safe.cliAgentTemplates?.[0]).toEqual({
      id: 'tpl-1',
      name: 'Local Claude',
      about: 'Safe review',
      harnessId: 'claude',
      harnessName: 'Claude Code',
      harnessAvailable: true,
      model: 'claude-sonnet-4-5',
      reasoningEffort: 'medium',
      hasSystemPromptAddition: true,
      skillCount: 1,
      mcpServerCount: 1,
    })
  })

  it('refuses remove_cli_worktree({ force: true }) on shared worktree with foreign session, rejects cleanup args on close_cli_agent, allows user-authored workspace workflow owner-exempt launch, and retains historical revision after unassign-and-delete', async () => {
    const h = await createFullTemplateHarness()

    const tpl = await h.templates.api.create({
      name: 'Shared WT Tpl',
      harnessId: 'claude',
      model: 'claude-sonnet-4-5',
      assignToAllBots: true,
    })

    const revAtLaunch = h.templates.getCurrentRevision(tpl.id)!
    // Bot-root creates a managed worktree session.
    const rootStart = await h.execTool(
      'start_cli_agent',
      { repoPath: h.repoDir, template: tpl.id, newBranch: 'feat/shared-wt-close', task: 'Root work' },
      'bot-root',
    )
    expect(rootStart.isError).toBeFalsy()
    const rootDetails = rootStart.details as { cliAgentId: string; terminalId: string; worktreePath: string }

    // Owner launches a user session inside the same worktree.
    const ownerSession = await h.runtime.startSession(
      { repoPath: h.repoDir, worktreePath: rootDetails.worktreePath, agent: 'claude', task: 'Owner inspection' },
      { kind: 'owner' },
    )

    // Bot-root attempting close_cli_agent with legacy cleanup args is rejected with invalid_input,
    // and remove_cli_worktree({ force: true }) MUST fail BEFORE closing either process or deleting the worktree!
    const invalidCloseCleanup = await h.execTool(
      'close_cli_agent',
      { cliAgentId: rootDetails.cliAgentId, removeWorktree: true, force: true },
      'bot-root',
    )
    expect(invalidCloseCleanup.isError).toBe(true)
    expect((invalidCloseCleanup.details as { code?: string }).code).toBe('invalid_input')

    const deniedForceRemove = await h.execTool(
      'remove_cli_worktree',
      { repoPath: h.repoDir, worktreePath: rootDetails.worktreePath, force: true },
      'bot-root',
    )
    expect(deniedForceRemove.isError).toBe(true)
    expect((deniedForceRemove.details as { code?: string }).code).toBe('access_denied')
    expect(h.liveTerms.has(rootDetails.terminalId)).toBe(true)
    expect(h.liveTerms.has(ownerSession.terminalId)).toBe(true)
    expect(existsSync(rootDetails.worktreePath)).toBe(true)

    // User-authored workspace workflow (`authorKind: 'user'`, `runAsBotId: null`) stays owner-exempt across start_cli_agent!
    const userWorkflowCtx: BotToolContext = {
      ...h.makeCtx(''),
      actor: {
        kind: 'workflow',
        workflowId: 'wf-user-1',
        runId: 'run-user-1',
        authorKind: 'user',
        runAsBotId: null,
      },
    }
    const wfStart = await h.registry.executeTool('start_cli_agent', {
      repoPath: h.repoDir,
      worktreePath: h.repoDir,
      agent: 'claude',
      task: 'Owner workspace workflow task',
    }, userWorkflowCtx)
    expect(wfStart.isError).toBeFalsy()

    // Bot-authored workflow with no resolved bot fails closed!
    const orphanBotWfCtx: BotToolContext = {
      ...h.makeCtx(''),
      actor: {
        kind: 'workflow',
        workflowId: 'wf-bot-orphan',
        runId: 'run-bot-orphan',
        authorKind: 'bot',
        runAsBotId: null,
      },
    }
    const orphanRes = await h.registry.executeTool('start_cli_agent', {
      repoPath: h.repoDir,
      worktreePath: h.repoDir,
      template: tpl.id,
      task: 'Should fail closed',
    }, orphanBotWfCtx)
    expect(orphanRes.isError).toBe(true)

    // Turning assignToAllBots off cancels active watches; re-enabling does NOT resurrect cancelled watches.
    const watchRes = await h.execTool('watch_cli_agent', { cliAgentId: rootDetails.cliAgentId, until: 'ended' }, 'bot-root')
    expect(watchRes.isError).toBeFalsy()
    const watchId = (watchRes.details as { watchId: string }).watchId
    await h.templates.api.update(tpl.id, {
      name: tpl.name,
      harnessId: tpl.harnessId,
      model: tpl.model,
      assignToAllBots: false,
    })
    expect(h.watches.getWatch(watchId)?.status).toBe('cancelled')
    await h.templates.api.update(tpl.id, {
      name: tpl.name,
      harnessId: tpl.harnessId,
      model: tpl.model,
      assignToAllBots: true,
    })
    expect(h.watches.getWatch(watchId)?.status).toBe('cancelled')

    // Record Claude session id, stop root session, then delete template with unassignFirst: true ->
    // historical revision row survives so owner can still resume the historical session!
    h.cliAgents.handleHookNote(rootDetails.terminalId, {
      status: { activity: 'ready', detail: 'Ready', at: Date.now() },
      agentName: 'Claude Code',
      sessionId: 'claude-hist-rev-1',
    })
    await h.runtime.closeSession(rootDetails.cliAgentId, { kind: 'owner' })
    const deleted = await h.templates.api.delete(tpl.id, { unassignFirst: true })
    expect(deleted.deleted).toBe(true)
    expect(h.templates.getRevisionById(revAtLaunch.id)).not.toBeNull()

    const ownerResumed = await h.runtime.resumeSession({ cliAgentId: rootDetails.cliAgentId }, { kind: 'owner' })
    expect(ownerResumed.origin).toBe('bot')
    expect(ownerResumed.launchedByBotId).toBe('bot-root')
    expect(ownerResumed.config?.template?.templateId).toBe(tpl.id)
    expect(ownerResumed.config?.template?.revisionId).toBe(revAtLaunch.id)
  })

  it('materializes skill scripts and strict 0600 MCP config consumable by a real child-process fake harness and cleans up on exit', async () => {
    const h = await createFullTemplateHarness()

    const skillSrc = await makeTempDir('opengit-real-skill-')
    const scriptSrc = path.join(skillSrc, 'check.sh')
    await fs.writeFile(scriptSrc, '#!/bin/sh\necho "SKILL_SCRIPT_OK"\n', 'utf8')
    h.skillsMap.set(77, {
      id: 77,
      name: 'release-check',
      description: 'Verify release',
      content: 'Always run check.sh before tagging.',
      attachments: [{ id: 's1', originalName: 'check.sh', storedPath: scriptSrc, sizeBytes: 34, isScript: true }],
    })
    await h.secrets.api.set({ name: 'mcp-real-token', value: 'real-secret-token-xyz-987654' })
    await h.mcp.api.saveServer({
      name: 'strict-local',
      config: {
        command: 'node',
        args: ['-e', 'process.exit(0)'],
        env: { API_TOKEN: '${secret:mcp-real-token}' },
      },
    })

    const tpl = await h.templates.api.create({
      name: 'Real Harness Claude',
      harnessId: 'claude',
      model: 'claude-sonnet-4-5',
      reasoningEffort: 'high',
      systemPromptAddition: 'NEVER_LEAK_PROMPT_BODY_TOKEN',
      skillIds: [77],
      mcpServerNames: ['strict-local'],
      assignToAllBots: true,
    })

    const rev = h.templates.getCurrentRevision(tpl.id)!
    const plan = await preflightTemplateRevision(rev, {
      isBotsDbDegraded: () => false,
      loadManagedSkill: (id) => h.skillsMap.get(id) ?? null,
      resolveTemplateMcpServers: (names, harnessId) => h.mcp.resolveTemplateMcpServers(names, harnessId),
    })
    const mat = materializeTemplateSessionArtifacts(h.dataDir, 'real-harness-session-1', plan)

    // Run a real Node child process simulating a CLI harness consuming the generated flags/files!
    const probeOutput = execFileSync(
      process.execPath,
      [
        '-e',
        `
        const fs = require('node:fs');
        const path = require('node:path');
        const cp = require('node:child_process');
        const prompt = fs.readFileSync(process.argv[1], 'utf8');
        const pluginJson = JSON.parse(fs.readFileSync(path.join(process.argv[2], '.claude-plugin', 'plugin.json'), 'utf8'));
        const skillMd = fs.readFileSync(path.join(process.argv[2], 'skills', 'release-check', 'SKILL.md'), 'utf8');
        const scriptOut = cp.execFileSync(path.join(process.argv[2], 'skills', 'release-check', 'check.sh'), { encoding: 'utf8' }).trim();
        const mcpJson = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
        process.stdout.write(JSON.stringify({
          hasPrompt: prompt.includes('NEVER_LEAK_PROMPT_BODY_TOKEN'),
          pluginName: pluginJson.name,
          hasSkillMd: skillMd.includes('Always run check.sh'),
          scriptOut,
          mcpServers: Object.keys(mcpJson.mcpServers),
          hasSecret: mcpJson.mcpServers['strict-local'].env.API_TOKEN === 'real-secret-token-xyz-987654',
        }));
        `,
        mat.systemPromptFile!,
        mat.skillsDir!,
        mat.mcpConfigFile!,
      ],
      { encoding: 'utf8' },
    )
    expect(JSON.parse(probeOutput)).toEqual({
      hasPrompt: true,
      pluginName: 'opengit-template-skills',
      hasSkillMd: true,
      scriptOut: 'SKILL_SCRIPT_OK',
      mcpServers: ['strict-local'],
      hasSecret: true,
    })

    // Permissions are strictly owner-only (0700 dir, 0600 files).
    if (process.platform !== 'win32') {
      expect(statSync(mat.sessionDir).mode & 0o777).toBe(0o700)
      expect(statSync(mat.systemPromptFile!).mode & 0o777).toBe(0o600)
      expect(statSync(mat.mcpConfigFile!).mode & 0o777).toBe(0o600)
    }

    // Repo worktree remains untouched (zero .agents/plugins/ or generated files inside repo!).
    expect(existsSync(path.join(h.repoDir, '.agents'))).toBe(false)
    expect(gitSync(h.repoDir, ['status', '--porcelain'])).toBe('')
  })

  it('Finding 1: enforces strict MCP isolation (--mcp-config + --strict-mcp-config with empty mcpServers) even when zero MCP servers are selected, on both launch and resume', async () => {
    const h = await createFullTemplateHarness()

    const tpl = await h.templates.api.create({
      name: 'Zero MCP Claude',
      harnessId: 'claude',
      model: 'claude-sonnet-4-5',
      mcpServerNames: [],
      assignToAllBots: true,
    })

    // Initial launch materializes an empty 0600 mcp-config.json and passes --mcp-config + --strict-mcp-config!
    const launched = await h.execTool(
      'start_cli_agent',
      { repoPath: h.repoDir, worktreePath: h.repoDir, template: tpl.id, task: 'Zero MCP launch' },
      'bot-root',
    )
    expect(launched.isError).toBeFalsy()
    const { cliAgentId, terminalId } = launched.details as { cliAgentId: string; terminalId: string }

    const launchCmd = h.spawnedCommands.find((c) => c.terminalId === terminalId)?.command ?? ''
    expect(launchCmd).toContain('--mcp-config')
    expect(launchCmd).toContain('--strict-mcp-config')

    const sessionDir = cliAgentSessionRuntimeDir(h.dataDir, cliAgentId)
    const mcpFile = path.join(sessionDir, 'mcp-config.json')
    expect(existsSync(mcpFile)).toBe(true)
    expect(JSON.parse(await fs.readFile(mcpFile, 'utf8'))).toEqual({ mcpServers: {} })
    if (process.platform !== 'win32') {
      expect(statSync(mcpFile).mode & 0o777).toBe(0o600)
    }

    // Stop removes the session runtime dir cleanly.
    h.cliAgents.handleHookNote(terminalId, {
      status: { activity: 'ready', detail: 'Ready', at: Date.now() },
      agentName: 'Claude Code',
      sessionId: 'claude-zero-mcp-1',
    })
    await h.execTool('close_cli_agent', { cliAgentId }, 'bot-root')
    expect(existsSync(sessionDir)).toBe(false)

    // Resume recreates empty 0600 mcp-config.json and passes --mcp-config + --strict-mcp-config!
    const resumed = await h.execTool('resume_cli_agent', { cliAgentId }, 'bot-root')
    expect(resumed.isError).toBeFalsy()
    const resumedTermId = (resumed.details as { terminalId: string }).terminalId
    const resumeCmd = h.spawnedCommands.find((c) => c.terminalId === resumedTermId)?.command ?? ''
    expect(resumeCmd).toContain('--mcp-config')
    expect(resumeCmd).toContain('--strict-mcp-config')
    expect(existsSync(mcpFile)).toBe(true)
    expect(JSON.parse(await fs.readFile(mcpFile, 'utf8'))).toEqual({ mcpServers: {} })

    // Direct command builder also emits --strict-mcp-config when strictMcpConfig: true is passed without mcpConfigFile.
    const strictOnlyStart = buildSessionCommand(
      { task: 'Check', agent: 'claude', command: '', setup: '' },
      undefined,
      { model: 'sonnet', strictMcpConfig: true },
    )
    expect(strictOnlyStart).toContain('--strict-mcp-config')
    const strictOnlyResume = buildResumeSessionCommand('claude', 'sess-1', undefined, {
      model: 'sonnet',
      strictMcpConfig: true,
    })
    expect(strictOnlyResume).toContain('--strict-mcp-config')
  })

  it('Finding 2: assertBotAuthorizedForWorktreeSessions fails closed on snapshot/savedSessions errors, degraded DB, and non-canonical repoPath spellings before mutating Git or stopping processes', async () => {
    const h = await createFullTemplateHarness()

    const tpl = await h.templates.api.create({
      name: 'Cleanup FailClosed Tpl',
      harnessId: 'claude',
      model: 'claude-sonnet-4-5',
      assignToAllBots: true,
    })

    const started = await h.execTool(
      'start_cli_agent',
      { repoPath: h.repoDir, template: tpl.id, newBranch: 'feat/fail-closed-wt', task: 'Work' },
      'bot-root',
    )
    expect(started.isError).toBeFalsy()
    const { terminalId, worktreePath } = started.details as {
      cliAgentId: string
      terminalId: string
      worktreePath: string
    }

    // 1. Snapshot query throws -> removeWorktree({ force: true }) fails closed!
    const snapSpy = vi
      .spyOn(h.cliAgents.cliAgentsApi, 'snapshot')
      .mockRejectedValueOnce(new Error('SQLITE_CORRUPT: database disk image is malformed'))
    try {
      const res = await h.execTool(
        'remove_cli_worktree',
        { repoPath: h.repoDir, worktreePath, force: true },
        'bot-root',
      )
      expect(res.isError).toBe(true)
      expect((res.details as { code?: string }).code).toBe('degraded')
      expect(h.liveTerms.has(terminalId)).toBe(true)
      expect(existsSync(worktreePath)).toBe(true)
    } finally {
      snapSpy.mockRestore()
    }

    // 2. Snapshot reports degraded DB -> fails closed before stopping or deleting worktree!
    const degradedSnapSpy = vi
      .spyOn(h.cliAgents.cliAgentsApi, 'snapshot')
      .mockResolvedValueOnce({
        watermark: 0,
        agents: [],
        degraded: { reason: 'corrupt', message: 'opengit.sqlite degraded' },
      })
    try {
      const res = await h.execTool(
        'remove_cli_worktree',
        { repoPath: h.repoDir, worktreePath, force: true },
        'bot-root',
      )
      expect(res.isError).toBe(true)
      expect((res.details as { code?: string }).code).toBe('degraded')
      expect(h.liveTerms.has(terminalId)).toBe(true)
      expect(existsSync(worktreePath)).toBe(true)
    } finally {
      degradedSnapSpy.mockRestore()
    }

    // 3. savedSessions.list() throws -> fails closed before stopping or deleting worktree!
    const savedSpy = vi
      .spyOn(h.savedSessions, 'list')
      .mockRejectedValueOnce(new Error('EACCES: cannot read saved-agent-sessions.json'))
    try {
      const res = await h.execTool(
        'remove_cli_worktree',
        { repoPath: h.repoDir, worktreePath, force: true },
        'bot-root',
      )
      expect(res.isError).toBe(true)
      expect(h.liveTerms.has(terminalId)).toBe(true)
      expect(existsSync(worktreePath)).toBe(true)
    } finally {
      savedSpy.mockRestore()
    }

    // 4. Foreign resumable session recorded under a NON-CANONICAL symlink repoPath spelling in the same worktree ->
    // MUST still be detected via full canonical profile scan and refused even with force: true!
    const symlinkBase = await makeTempDir('opengit-symlink-repo-')
    const symlinkRepo = path.join(symlinkBase, 'repo-alias-link')
    await fs.symlink(h.repoDir, symlinkRepo)
    const foreignRec = h.cliAgents.terminalHooks.createFromTerminal('term-foreign-symlink', {
      cwd: worktreePath,
      repoPath: symlinkRepo, // non-canonical symlink path!
      worktreePath,
      branch: 'feat/fail-closed-wt',
      harnessId: 'claude',
      task: 'Foreign owner session',
      harnessSessionId: 'owner-symlink-sess-1',
      origin: 'user',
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
        task: 'Foreign owner session',
        sessionName: null,
        harnessSessionId: 'owner-symlink-sess-1',
        resumed: false,
        hooksKind: null,
        hookSettingsCreated: false,
        origin: 'user',
      },
    })!
    h.cliAgents.terminalHooks.handleTerminalClosed('term-foreign-symlink', 0, 'paused')
    expect(foreignRec.id).toBeTruthy()

    const refusedNonCanonical = await h.execTool(
      'remove_cli_worktree',
      { repoPath: h.repoDir, worktreePath, force: true },
      'bot-root',
    )
    expect(refusedNonCanonical.isError).toBe(true)
    expect((refusedNonCanonical.details as { code?: string }).code).toBe('access_denied')
    expect(h.liveTerms.has(terminalId)).toBe(true)
    expect(existsSync(worktreePath)).toBe(true)
  })

  it('Finding 3: surfaces stale deleted skill and MCP server references in TemplateEditorDialog so owners can explicitly remove them and save', async () => {
    const h = await createFullTemplateHarness()

    const skillDir = await makeTempDir('opengit-stale-skill-')
    const f = path.join(skillDir, 'note.txt')
    await fs.writeFile(f, 'content', 'utf8')
    h.skillsMap.set(999, {
      id: 999,
      name: 'ephemeral-skill',
      description: 'Will be deleted',
      content: 'Instructions',
      attachments: [{ id: 'a1', originalName: 'note.txt', storedPath: f, sizeBytes: 7 }],
    })
    await h.mcp.api.saveServer({
      name: 'deleted-mcp',
      config: { command: 'node', args: ['-e', 'process.exit(0)'] },
    })

    const tpl = await h.templates.api.create({
      name: 'Stale Ref Tpl',
      harnessId: 'claude',
      model: 'claude-sonnet-4-5',
      skillIds: [999],
      mcpServerNames: ['deleted-mcp'],
    })

    // Delete both external references after template creation.
    h.skillsMap.delete(999)
    await h.mcp.api.deleteServer('deleted-mcp')

    // Backend validation still rejects saving while stale references remain (preserving owner intent).
    await expect(
      h.templates.api.update(tpl.id, {
        name: 'Stale Ref Tpl',
        harnessId: 'claude',
        model: 'claude-sonnet-4-5',
        skillIds: [999],
        mcpServerNames: ['deleted-mcp'],
      }),
    ).rejects.toThrow(/skill #999/i)

    // Render TemplateEditorDialog with empty managedSkills & mcpServers ->
    // MUST explicitly display both stale refs and explicit removal controls!
    const prevWindow = (globalThis as Record<string, unknown>).window
    ;(globalThis as Record<string, unknown>).window = {
      opengit: {
        invoke: vi.fn(async () => ({ ok: true, value: null })),
        on: vi.fn(() => () => undefined),
      },
    }
    let html = ''
    try {
      const { TemplateEditorDialog } = await import(
        '../src/renderer/src/panels/CliAgentTemplatesPreferences'
      )
      html = renderToStaticMarkup(
        createElement(TemplateEditorDialog, {
          editing: tpl,
          agents: [{ id: 'claude', name: 'Claude Code', available: true }],
          managedSkills: [],
          mcpServers: [],
          onClose: () => undefined,
          onSaved: () => undefined,
        }),
      )
    } finally {
      if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window
      else (globalThis as Record<string, unknown>).window = prevWindow
    }
    expect(html).toContain('template-stale-skill-999')
    expect(html).toContain('template-clear-stale-skills')
    expect(html).toContain('Missing Skill Library skill #999')
    expect(html).toContain('template-stale-mcp-deleted-mcp')
    expect(html).toContain('template-clear-stale-mcp')
    expect(html).toContain('deleted-mcp (missing)')

    // Once owner removes stale references, update succeeds cleanly!
    const repaired = await h.templates.api.update(tpl.id, {
      name: 'Stale Ref Tpl Repaired',
      harnessId: 'claude',
      model: 'claude-sonnet-4-5',
      skillIds: [],
      mcpServerNames: [],
    })
    expect(repaired.name).toBe('Stale Ref Tpl Repaired')
    expect(repaired.skillIds).toEqual([])
    expect(repaired.mcpServerNames).toEqual([])
  })

  it('Finding 4: revokes active watches for globally-inherited bots from authoritative opengit.sqlite records even when bots.sqlite listBots() returns [] and fails closed on revocation errors', async () => {
    const h = await createFullTemplateHarness()

    const tpl = await h.templates.api.create({
      name: 'Global Watch Tpl',
      harnessId: 'claude',
      model: 'claude-sonnet-4-5',
      assignToAllBots: true,
    })

    // bot-sub has an explicit include override; bot-root inherits globally.
    await h.templates.api.setBotOverrides('bot-sub', [{ templateId: tpl.id, mode: 'include' }])

    const rootStart = await h.execTool(
      'start_cli_agent',
      { repoPath: h.repoDir, worktreePath: h.repoDir, template: tpl.id, task: 'Root job' },
      'bot-root',
    )
    const subStart = await h.execTool(
      'start_cli_agent',
      { repoPath: h.repoDir, worktreePath: h.repoDir, template: tpl.id, task: 'Sub job' },
      'bot-sub',
    )
    const rootAgentId = (rootStart.details as { cliAgentId: string }).cliAgentId
    const subAgentId = (subStart.details as { cliAgentId: string }).cliAgentId

    const rootWatch = await h.execTool('watch_cli_agent', { cliAgentId: rootAgentId, until: 'ended' }, 'bot-root')
    const subWatch = await h.execTool('watch_cli_agent', { cliAgentId: subAgentId, until: 'ended' }, 'bot-sub')
    const rootWatchId = (rootWatch.details as { watchId: string }).watchId
    const subWatchId = (subWatch.details as { watchId: string }).watchId
    expect(h.watches.getWatch(rootWatchId)?.status).toBe('active')
    expect(h.watches.getWatch(subWatchId)?.status).toBe('active')

    // Simulate bots.sqlite unavailable -> templates' listBots() returns []!
    h.setTemplateListBotsUnavailable(true)

    // Turning assignToAllBots off MUST STILL cancel bot-root's active watch (inherited globally) with fireReason 'template_unassigned',
    // while keeping bot-sub's active watch (explicit include override)!
    await h.templates.api.update(tpl.id, {
      name: tpl.name,
      harnessId: tpl.harnessId,
      model: tpl.model,
      assignToAllBots: false,
    })
    expect(h.watches.getWatch(rootWatchId)?.status).toBe('cancelled')
    expect(h.watches.getWatch(rootWatchId)?.fireReason).toBe('template_unassigned')
    expect(h.watches.getWatch(subWatchId)?.status).toBe('active')

    // Deleting with unassignFirst: true while listBots() is STILL [] MUST cancel bot-sub's active watch with fireReason 'template_unassigned'!
    await h.templates.api.delete(tpl.id, { unassignFirst: true })
    expect(h.watches.getWatch(subWatchId)?.status).toBe('cancelled')
    expect(h.watches.getWatch(subWatchId)?.fireReason).toBe('template_unassigned')

    // Fail closed if revocation callback throws (e.g. watch DB unavailable): update must reject loudly!
    const tpl2 = await h.templates.api.create({
      name: 'Revocation FailClosed Tpl',
      harnessId: 'claude',
      model: 'claude-sonnet-4-5',
      assignToAllBots: true,
    })
    const failingTemplates = createCliAgentTemplatesService({
      sharedDb: h.sharedDb,
      listBots: () => [{ id: 'bot-root', name: 'Root' }],
      listAvailableAgents: async () => [{ id: 'claude', name: 'Claude Code', command: 'claude', available: true }],
      onAssignmentsRevoked: () => {
        throw new Error('simulated watch revocation outage')
      },
    })
    await expect(
      failingTemplates.api.update(tpl2.id, {
        name: tpl2.name,
        harnessId: tpl2.harnessId,
        model: tpl2.model,
        assignToAllBots: false,
      }),
    ).rejects.toThrow(/watch revocation failed.*simulated watch revocation outage/i)
  })

  it('Finding 5: preserves actionable outage errors in listAllowedTemplatesForCaller / list_cli_agent_templates / start_cli_agent instead of misreporting no_templates_assigned', async () => {
    const h = await createFullTemplateHarness()

    // 1. Healthy empty assignment set -> legitimately reports no_templates_assigned.
    const emptyStart = await h.execTool(
      'start_cli_agent',
      { repoPath: h.repoDir, worktreePath: h.repoDir, template: 'Anything' },
      'bot-root',
    )
    expect(emptyStart.isError).toBe(true)
    expect((emptyStart.details as { code?: string }).code).toBe('no_templates_assigned')

    // 2. Backend outage during listEffectiveTemplatesForBot -> MUST report degraded outage, NOT no_templates_assigned!
    const listSpy = vi
      .spyOn(h.templates, 'listEffectiveTemplatesForBot')
      .mockRejectedValueOnce(new Error('SQLITE_BUSY: database is locked'))
    try {
      const outageStart = await h.execTool(
        'start_cli_agent',
        { repoPath: h.repoDir, worktreePath: h.repoDir, template: 'Anything' },
        'bot-root',
      )
      expect(outageStart.isError).toBe(true)
      expect((outageStart.details as { code?: string }).code).toBe('degraded')
      expect(outageStart.text).toContain('SQLITE_BUSY')
    } finally {
      listSpy.mockRestore()
    }

    const listSpy2 = vi
      .spyOn(h.templates, 'listEffectiveTemplatesForBot')
      .mockRejectedValueOnce(new Error('SQLITE_IOERR: disk I/O error'))
    try {
      const outageList = await h.execTool('list_cli_agent_templates', {}, 'bot-root')
      expect(outageList.isError).toBe(true)
      expect((outageList.details as { code?: string }).code).toBe('degraded')
      expect(outageList.text).toContain('SQLITE_IOERR')
    } finally {
      listSpy2.mockRestore()
    }

    // 3. Closed opengit.sqlite -> templates.listEffectiveTemplatesForBot & listEffectiveTemplateIdsForBot throw (never silently return []).
    h.sharedDb.close()
    await expect(h.templates.listEffectiveTemplatesForBot('bot-root')).rejects.toThrow(/not open|degraded/i)
    expect(() => h.templates.listEffectiveTemplateIdsForBot('bot-root')).toThrow(/not open|degraded/i)
    const closedStart = await h.execTool(
      'start_cli_agent',
      { repoPath: h.repoDir, worktreePath: h.repoDir, template: 'Anything' },
      'bot-root',
    )
    expect(closedStart.isError).toBe(true)
    expect((closedStart.details as { code?: string }).code).toBe('degraded')
  })

  it('Finding 6: generated AGENTS.md includes shared CLI Agent Template discovery/launch guidance for both Pi-backed and CLI-backed bots with botMcpBridge parity and zero secret/config exposure', async () => {
    const h = await createFullTemplateHarness()

    const piAgentsMd = renderBotAgentsMd({
      id: 'bot-pi-1',
      name: 'Pi Bot',
      createdAt: 1_766_400_000_000,
      model: null,
      about: 'Pi-backed coding assistant',
    })
    const cliAgentsMd = renderBotAgentsMd({
      id: 'bot-cli-1',
      name: 'CLI Bot',
      createdAt: 1_766_400_000_000,
      model: null,
      backend: 'cli-agent',
      cliHarnessId: 'antigravity',
      cliModel: 'gemini-3-pro',
      about: 'CLI-backed coding assistant',
    })

    for (const { md, maxWords } of [
      { md: piAgentsMd, maxWords: 275 },
      { md: cliAgentsMd, maxWords: 295 },
    ]) {
      expect(md).toContain('list_cli_agent_templates')
      expect(md).toContain('start_cli_agent')
      expect(md).toContain('`template` ID (preferred) or unique name')
      expect(md).toMatch(/raw harness\/custom-command and per-call overrides are prohibited/i)
      expect(md).toContain('watch_cli_agent')
      expect(md).not.toContain('sk-ant-')
      expect(md).not.toContain('mcpServers')
      const guidanceStart = md.indexOf('## Conversation history and rules')
      const guidanceWords = md.slice(guidanceStart).trim().split(/\s+/).filter(Boolean)
      expect(guidanceWords.length).toBeLessThanOrEqual(maxWords)
    }

    // Verify exact contract parity between Pi BotToolRegistry and CLI-backed botMcpBridge.
    const bridge = createBotMcpBridgeServer()
    closeables.push(() => bridge.close())
    const sess = await bridge.registerSession({
      botId: 'bot-cli-1',
      getBotName: () => 'CLI Bot',
      homeDir: h.dataDir,
      registry: h.registry,
      getProfileIdentity: () => defaultBotProfileIdentity(),
      emit: () => undefined,
    })

    const resp = await fetch(sess.endpointUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sess.token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    const payload = (await resp.json()) as {
      result: { tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> }
    }
    const mcpListTpl = payload.result.tools.find((t) => t.name === 'list_cli_agent_templates')
    const mcpStartCli = payload.result.tools.find((t) => t.name === 'start_cli_agent')
    const piListTpl = h.registry.get('list_cli_agent_templates')
    const piStartCli = h.registry.get('start_cli_agent')

    expect(mcpListTpl).toBeDefined()
    expect(mcpStartCli).toBeDefined()
    expect(piListTpl?.kind).toBe('custom')
    expect(piStartCli?.kind).toBe('custom')
    if (piListTpl?.kind === 'custom' && piStartCli?.kind === 'custom') {
      expect(mcpListTpl?.description).toBe(piListTpl.tool.description)
      expect(mcpStartCli?.description).toBe(piStartCli.tool.description)
      expect(mcpStartCli?.inputSchema).toEqual(piStartCli.tool.botParameters ?? piStartCli.tool.parameters)
    }
  })

  it('validates, normalizes, freezes, preflights, and resumes OpenCode reasoning variant templates (including legacy #variant revisions and custom tokens)', async () => {
    // 1. Validation & canonical normalization on save.
    const embedded = validateCliAgentTemplateInput({
      name: 'OC Embedded',
      harnessId: 'opencode',
      model: '  openai/gpt-6.1-sol#high  ',
    })
    expect(embedded).toMatchObject({
      ok: true,
      value: { model: 'openai/gpt-6.1-sol', reasoningEffort: 'high' },
    })

    const overridden = validateCliAgentTemplateInput({
      name: 'OC Override',
      harnessId: 'opencode',
      model: 'openai/gpt-6.1-sol#low',
      reasoningEffort: 'custom_tier-2.5:deep',
    })
    expect(overridden).toMatchObject({
      ok: true,
      value: { model: 'openai/gpt-6.1-sol', reasoningEffort: 'custom_tier-2.5:deep' },
    })

    const cleared = validateCliAgentTemplateInput({
      name: 'OC Default',
      harnessId: 'opencode',
      model: 'openai/gpt-6.1-sol#high',
      reasoningEffort: 'DEFAULT',
    })
    expect(cleared).toMatchObject({
      ok: true,
      value: { model: 'openai/gpt-6.1-sol', reasoningEffort: null },
    })

    expect(
      validateCliAgentTemplateInput({ name: 'Bad Trail', harnessId: 'opencode', model: 'openai/gpt-5#' }),
    ).toMatchObject({ ok: false, fieldErrors: { model: expect.any(String) } })
    expect(
      validateCliAgentTemplateInput({ name: 'Bad Lead', harnessId: 'opencode', model: '#high' }),
    ).toMatchObject({ ok: false, fieldErrors: { model: expect.any(String) } })
    expect(
      validateCliAgentTemplateInput({ name: 'Bad Multi', harnessId: 'opencode', model: 'openai/gpt-5#a#b' }),
    ).toMatchObject({ ok: false, fieldErrors: { model: expect.any(String) } })
    expect(
      validateCliAgentTemplateInput({
        name: 'Bad Space',
        harnessId: 'opencode',
        model: 'openai/gpt-5',
        reasoningEffort: 'bad space',
      }),
    ).toMatchObject({ ok: false, fieldErrors: { reasoningEffort: expect.any(String) } })
    expect(
      validateCliAgentTemplateInput({
        name: 'Bad Length',
        harnessId: 'opencode',
        model: `p/${'a'.repeat(193)}`,
        reasoningEffort: 'xhigh',
      }),
    ).toMatchObject({ ok: false, fieldErrors: { reasoningEffort: expect.any(String) } })

    // 2. Non-destructive preflight of legacy persisted revision row containing `#variant` in `model`.
    const legacyPlan = await preflightTemplateRevision(
      {
        id: 'rev-legacy-1',
        templateId: 'tpl-legacy-1',
        revision: 1,
        name: 'Legacy OpenCode',
        about: '',
        harnessId: 'opencode',
        model: 'openai/gpt-6.1-sol#thinking',
        reasoningEffort: null,
        systemPromptAddition: null,
        skillIds: [],
        mcpServerNames: [],
        effectiveConfigHash: 'hash-legacy',
        createdAt: 1_000,
      },
      {},
    )
    expect(legacyPlan.model).toBe('openai/gpt-6.1-sol')
    expect(legacyPlan.reasoningEffort).toBe('thinking')
    expect(legacyPlan.provenance.model).toBe('openai/gpt-6.1-sol')
    expect(legacyPlan.provenance.reasoningEffort).toBe('thinking')

    await expect(
      preflightTemplateRevision(
        {
          id: 'rev-bad-1',
          templateId: 'tpl-bad-1',
          revision: 1,
          name: 'Broken OpenCode',
          about: '',
          harnessId: 'opencode',
          model: 'openai/gpt-6.1-sol#',
          reasoningEffort: null,
          systemPromptAddition: null,
          skillIds: [],
          mcpServerNames: [],
          effectiveConfigHash: 'hash-bad',
          createdAt: 1_000,
        },
        {},
      ),
    ).rejects.toMatchObject({ code: 'invalid_template' })

    // 3. End-to-end CRUD, bot discovery, launch, template edit, and frozen-revision resume!
    const h = await createFullTemplateHarness({ availableAgents: { opencode: true, claude: true } })
    const created = await h.templates.api.create({
      name: 'OpenCode Deep Reviewer',
      about: 'Runs OpenCode with custom reasoning variant',
      harnessId: 'opencode',
      model: 'openai/gpt-6.1-sol#low',
      reasoningEffort: 'custom_tier-2.5:deep',
      systemPromptAddition: 'Review carefully.',
      assignToAllBots: true,
    })
    expect(created.model).toBe('openai/gpt-6.1-sol')
    expect(created.reasoningEffort).toBe('custom_tier-2.5:deep')

    // Bot list_cli_agent_templates exposes normalized model + custom variant.
    const assigned = await h.templates.listEffectiveTemplatesForBot('bot-root')
    expect(assigned).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: created.id,
          harnessId: 'opencode',
          model: 'openai/gpt-6.1-sol',
          reasoningEffort: 'custom_tier-2.5:deep',
        }),
      ]),
    )

    // Launch via bot caller -> OPENCODE_CONFIG_CONTENT carries base model + agents.build.model + instructions.
    const botCaller = { kind: 'bot' as const, botId: 'bot-root' }
    const launched = await h.runtime.startSession(
      { repoPath: h.repoDir, worktreePath: h.repoDir, template: created.id, task: 'Audit diff' },
      botCaller,
    )
    const startCmd = h.spawnedCommands.at(-1)?.command ?? ''
    expect(startCmd).toContain('"model":"openai/gpt-6.1-sol"')
    expect(startCmd).toContain('"agents":{"build":{"model":"openai/gpt-6.1-sol#custom_tier-2.5:deep"}}')
    expect(startCmd).toContain('"instructions":[')
    expect(launched.config?.model).toBe('openai/gpt-6.1-sol')
    expect(launched.config?.reasoningEffort).toBe('custom_tier-2.5:deep')
    expect(launched.config?.template?.model).toBe('openai/gpt-6.1-sol')
    expect(launched.config?.template?.reasoningEffort).toBe('custom_tier-2.5:deep')

    // Edit template to a different variant; resuming the original session reproduces revision 1's frozen variant!
    await h.runtime.closeSession(launched.cliAgentId, { kind: 'owner' })
    await h.templates.api.update(created.id, {
      name: 'OpenCode Deep Reviewer',
      about: 'Updated variant',
      harnessId: 'opencode',
      model: 'openai/gpt-6.1-sol',
      reasoningEffort: 'low',
      systemPromptAddition: 'Review carefully.',
      assignToAllBots: true,
    })

    const resumed = await h.runtime.resumeSession({ cliAgentId: launched.cliAgentId }, botCaller)
    const resumeCmd = h.spawnedCommands.at(-1)?.command ?? ''
    expect(resumeCmd).toContain('"model":"openai/gpt-6.1-sol"')
    expect(resumeCmd).toContain('"agents":{"build":{"model":"openai/gpt-6.1-sol#custom_tier-2.5:deep"}}')
    expect(resumeCmd).not.toContain('#low')
    expect(resumed.config?.model).toBe('openai/gpt-6.1-sol')
    expect(resumed.config?.reasoningEffort).toBe('custom_tier-2.5:deep')
  })
})
