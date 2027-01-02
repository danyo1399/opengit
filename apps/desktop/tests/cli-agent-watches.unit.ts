import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { toolInput, toolSummary } from '../src/shared/agentChat'
import { formatQueuedOriginLabel, inboxPromptKindFromOrigin, isBotInboxItem } from '../src/shared/botInbox'
import { renderBotAgentsMd, renderBotTurnInstructions } from '../src/shared/bots'
import { CLI_AGENT_STREAM_KIND } from '../src/shared/cliAgents'
import {
  BOT_CLI_AGENT_WATCH_WAKE_QUEUE,
  CLI_AGENT_WATCH_ORIGIN_SOURCE,
  DEFAULT_CLI_AGENT_WATCH_UNTIL,
  DEFAULT_WATCH_TIMEOUT_SECONDS,
  MAX_CLI_AGENT_WATCH_FINAL_ASSISTANT_CHARS,
  MAX_CLI_AGENT_WATCH_WAKE_CHARS,
  MAX_WATCH_TIMEOUT_SECONDS,
  formatCliAgentWatchGuidance,
  formatCliAgentWatchOriginLabel,
  formatCliAgentWatchWakeMessage,
  type CliAgentWatchWakeItem,
} from '../src/shared/cliAgentWatches'
import { DEFAULT_SETTINGS, mergeSettings } from '../src/shared/settings'
import { generateUuidV7 } from '../src/shared/uuid'
import { isToolAllowedByPermissions, WORKFLOW_DEFAULT_PERMISSIONS } from '../src/shared/workflows'
import { registerCliAgentBotTools } from '../src/main/botCliAgentTools'
import { createBotsApi } from '../src/main/bots'
import {
  BotToolRegistry,
  defaultBotProfileIdentity,
  evaluateRegisteredBotToolPolicy,
  type BotToolAuditInput,
  type BotToolContext,
} from '../src/main/botToolRegistry'
import { createCliAgentsService } from '../src/main/cliAgents'
import { createCliAgentTemplatesService } from '../src/main/cliAgentTemplates'
import {
  createCliAgentRuntime,
  DEFAULT_WAIT_TIMEOUT_SECONDS,
  MAX_WAIT_TIMEOUT_SECONDS,
} from '../src/main/cliAgentRuntime'
import {
  CLI_AGENT_WATCH_MUTATING_TOOL_NAMES,
  CLI_AGENT_WATCH_READ_TOOL_NAMES,
  CLI_AGENT_WATCH_TOOL_NAMES,
  createCliAgentWatchService,
  isSnapshotTurnComplete,
  type DeliverCliAgentWatchWakeOutcome,
} from '../src/main/cliAgentWatches'
import {
  OPENGIT_MIGRATIONS,
  OPENGIT_SCHEMA_VERSION,
  createSharedOpengitDb,
  openOpengitDb,
} from '../src/main/db/opengitDb'
import { migrateDatabase } from '../src/main/db/migrator'
import { configureSqliteConnection, openSqliteConnection } from '../src/main/db/sqlite'
import { createEventBus } from '../src/main/events'
import { createGitApi } from '../src/main/git'
import { createQueuesService } from '../src/main/queues'
import { createRepoPinsStore } from '../src/main/repoPins'
import { RepoManager } from '../src/main/repos'
import { createSavedAgentSessionsStore } from '../src/main/savedAgentSessions'
import { captureLaunchConfigForTerminal, formatPtyPromptPayload, scheduleRunWhenReady } from '../src/main/terminal'
import type {
  AgentChatSessionEvent,
  AgentChatSessionHandle,
  AiBackend,
  CreateChatSessionOptions,
} from '../src/main/aiBackend'

const tempDirs: string[] = []
const closeables: Array<() => void> = []

async function makeTempDir(prefix = 'opengit-cli-watches-'): Promise<string> {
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

async function waitForCondition(predicate: () => boolean | Promise<boolean>, timeoutMs = 4_000, intervalMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  throw new Error('Timed out waiting for condition')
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

interface WatchHarnessOptions {
  initialNow?: number
  useRealClock?: boolean
  coalesceWindowMs?: number
  terminalRetentionMs?: number
  maxTerminalPerBot?: number
  teardownGraceMs?: number
  nonHookPollMs?: number
  enqueueRetryBaseMs?: number
  recordConversations?: boolean
  deliverWake?: (botId: string, items: readonly CliAgentWatchWakeItem[]) => Promise<DeliverCliAgentWatchWakeOutcome>
}

async function setupWatchHarness(opts: WatchHarnessOptions = {}) {
  const dataDir = await makeTempDir('opengit-watch-data-')
  const repoParent = await makeTempDir('opengit-watch-repo-')
  const repoDir = path.join(repoParent, 'project')
  await fs.mkdir(repoDir, { recursive: true })
  gitSync(repoDir, ['init', '-b', 'main'])
  gitSync(repoDir, ['config', 'user.name', 'Test'])
  gitSync(repoDir, ['config', 'user.email', 'test@example.com'])
  await fs.writeFile(path.join(repoDir, 'README.md'), '# project\n')
  gitSync(repoDir, ['add', 'README.md'])
  gitSync(repoDir, ['commit', '-m', 'Initial'])
  const realRepoDir = await fs.realpath(repoDir)

  let clock = opts.initialNow ?? 1_766_400_000_000
  const now = opts.useRealClock ? () => Date.now() : () => clock
  const advanceClock = (ms: number) => {
    clock += ms
  }

  const sharedDb = createSharedOpengitDb({
    filePath: () => path.join(dataDir, 'opengit.sqlite'),
    now,
  })
  sharedDb.open()

  const eventBus = createEventBus({ sharedDb, now })
  const queues = createQueuesService({ sharedDb, eventBus, now, recordDeadLetterErrors: false })
  const cliAgents = createCliAgentsService({
    dataDir: () => dataDir,
    sharedDb,
    eventBus,
    now,
    transcriptWatchDebounceMs: 10,
  })
  cliAgents.setRecordingEnabled(opts.recordConversations ?? true)
  cliAgents.open()

  let termSeq = 0
  const liveTerms = new Map<
    string,
    {
      cwd: string
      writes: string[]
      dataListeners: Set<(data: string) => void>
      exitListeners: Set<(info?: { exitCode?: number | null; signal?: number; reason?: string }) => void>
    }
  >()
  const simulateTermExit = (id: string, exitCode: number | null, reason?: string) => {
    const s = liveTerms.get(id)
    if (!s) return
    liveTerms.delete(id)
    for (const listener of [...s.exitListeners]) listener({ exitCode, ...(reason ? { reason } : {}) })
    s.exitListeners.clear()
    s.dataListeners.clear()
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
          pid: 30_000 + termSeq,
          shell: 'zsh',
          ...(statusSettings ? { agentStatus: { settings: statusSettings } } : {}),
          ...(registered ? { cliAgentId: registered.id } : {}),
        }
      },
      write: (id: string, data: string) => {
        liveTerms.get(id)?.writes.push(data)
      },
      resize: () => {},
      close: (id: string) => simulateTermExit(id, 0, 'terminal_closed'),
      clipboardFiles: async () => [],
      stageSessionFiles: async (input: { prompt?: string }) => ({ attachments: [], prompt: input.prompt ?? '' }),
    },
    isLive: (id: string) => liveTerms.has(id),
    runWhenReady: (id: string, command: string, rOpts?: { fallbackMs?: number; settleMs?: number }) => {
      const s = liveTerms.get(id)
      if (!s) {
        return {
          promise: Promise.reject(new Error('Terminal exited before startup command')),
          cancel: () => undefined,
        }
      }
      return scheduleRunWhenReady(
        {
          hasOutput: true,
          isLive: () => liveTerms.get(id) === s,
          onData: (l) => {
            s.dataListeners.add(l)
            return () => s.dataListeners.delete(l)
          },
          onExit: (l) => {
            s.exitListeners.add(l)
            return () => s.exitListeners.delete(l)
          },
          write: (data) => s.writes.push(data),
        },
        command,
        rOpts,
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
      if (!liveTerms.has(id)) return false
      simulateTermExit(id, 0, reason)
      return true
    },
  }

  const repos = new RepoManager(() => undefined)
  const git = createGitApi({ repos, onProgress: () => undefined })
  const repoPins = createRepoPinsStore({ dataDir: () => dataDir })
  const savedSessions = createSavedAgentSessionsStore({ dataDir: () => dataDir })
  let settings = mergeSettings(DEFAULT_SETTINGS, {
    agents: {
      recordConversations: opts.recordConversations ?? true,
      configs: { claude: { allowAllTools: true, defaultModel: 'sonnet' } },
    },
  })
  const app = {
    getOpenTabs: async () => ({ repoPaths: [realRepoDir], activeTab: { kind: 'repo' as const, repoPath: realRepoDir } }),
    getRecentRepos: async () => [{ path: realRepoDir, name: 'project', lastOpened: now() }],
    getFavorites: async () => [],
    getWorkspaces: async () => [],
    getSettings: async () => settings,
    updateSettings: async (patch: Parameters<typeof mergeSettings>[1]) => {
      settings = mergeSettings(settings, patch)
      return settings
    },
    listAgents: async () => [
      { id: 'claude', name: 'Claude Code', command: 'claude', available: true },
      { id: 'codex', name: 'Codex', command: 'codex', available: true },
      { id: 'antigravity', name: 'Antigravity CLI', command: 'agy', available: true, version: '1.6.7', versionStatus: 'ok' as const, versionWarning: null },
    ],
    agentPlugins: async () => [],
    installAgentPlugin: async () => undefined,
    trustAgentWorkspace: async (_agentId: string, cwd: string) => ({ paths: [cwd] }),
    getRepoPins: () => repoPins.getAll(),
  }

  const botsMap = new Map<string, { botId: string; botName: string; homeDir: string }>([
    ['bot-alpha', { botId: 'bot-alpha', botName: 'Alpha', homeDir: path.join(dataDir, 'bots', 'bot-alpha') }],
    ['bot-beta', { botId: 'bot-beta', botName: 'Beta', homeDir: path.join(dataDir, 'bots', 'bot-beta') }],
  ])

  const templates = createCliAgentTemplatesService({
    sharedDb,
    eventBus,
    listBots: () => [...botsMap.values()].map((b) => ({ id: b.botId, name: b.botName })),
    listAvailableAgents: () => app.listAgents(),
    now,
  })
  await templates.api.create({
    name: 'Claude Watch Template',
    about: 'Default Claude template for watch tests',
    harnessId: 'claude',
    model: 'sonnet',
    assignToAllBots: true,
  })
  await templates.api.create({
    name: 'Codex Watch Template',
    about: 'Default Codex template for watch tests',
    harnessId: 'codex',
    model: 'gpt-5',
    assignToAllBots: true,
  })
  await templates.api.create({
    name: 'Antigravity Watch Template',
    about: 'Default Antigravity template for watch tests',
    harnessId: 'antigravity',
    model: 'gemini-2.5-pro',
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
    now,
    timings: {
      runWhenReadyFallbackMs: 10,
      runWhenReadySettleMs: 0,
      promptSubmitDelayMs: 0,
      resumeMessageReadyTimeoutMs: 50,
      resumeMessageFallbackDelayMs: 10,
      teardownGraceMs: 0,
    },
  })

  const deliveredWakes: Array<{ botId: string; items: CliAgentWatchWakeItem[] }> = []
  const deliverWake =
    opts.deliverWake ??
    (async (botId: string, items: readonly CliAgentWatchWakeItem[]): Promise<DeliverCliAgentWatchWakeOutcome> => {
      if (!botsMap.has(botId)) {
        return { status: 'dropped_unknown_bot', reason: `Bot ${botId} deleted` }
      }
      deliveredWakes.push({ botId, items: [...items] })
      return { status: 'delivered' }
    })

  const watches = createCliAgentWatchService({
    sharedDb,
    queues,
    cliAgents,
    runtime,
    getBotContext: (botId) => botsMap.get(botId) ?? null,
    deliverWake,
    now,
    coalesceWindowMs: opts.coalesceWindowMs ?? 0,
    terminalRetentionMs: opts.terminalRetentionMs,
    maxTerminalPerBot: opts.maxTerminalPerBot,
    teardownGraceMs: opts.teardownGraceMs ?? 0,
    nonHookPollMs: opts.nonHookPollMs ?? 40,
    enqueueRetryBaseMs: opts.enqueueRetryBaseMs ?? 25,
    pruneIntervalMs: 0,
  })

  const registry = new BotToolRegistry()
  registerCliAgentBotTools(registry, { cliAgents, runtime })
  watches.registerTools(registry)
  watches.register()
  queues.start()
  await watches.start()

  const audits: BotToolAuditInput[] = []
  const makeCtx = (botId = 'bot-alpha', botName = 'Alpha'): BotToolContext => ({
    botId,
    botName,
    homeDir: path.join(dataDir, 'bots', botId),
    profileIdentity: defaultBotProfileIdentity(),
    emit: () => undefined,
  })

  closeables.push(() => {
    watches.shutdown()
    queues.shutdown()
    runtime.shutdown()
    cliAgents.shutdown()
    repos.close()
    eventBus.dispose()
    sharedDb.close()
  })

  return {
    dataDir,
    repoDir: realRepoDir,
    sharedDb,
    eventBus,
    queues,
    cliAgents,
    runtime,
    watches,
    registry,
    botsMap,
    deliveredWakes,
    audits,
    now,
    advanceClock,
    simulateTermExit,
    makeCtx,
    exec: (name: string, args: unknown, botId = 'bot-alpha', botName = 'Alpha') =>
      registry.executeTool(name, args, makeCtx(botId, botName), {
        recordAudit: (entry) => audits.push(entry),
      }),
  }
}

describe('opengit.sqlite v11 -> v12 -> v13 migration for cli_agent_watches', () => {
  it('migrates a real v11 database to v13 preserving existing data and enforcing active-pair uniqueness and CHECK constraints including attention', async () => {
    const dir = await makeTempDir('opengit-mig-v13-')
    const dbPath = path.join(dir, 'opengit.sqlite')

    // Build a v11 database using migrations 1..11.
    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, {
      name: 'opengit',
      filePath: dbPath,
      migrations: OPENGIT_MIGRATIONS.filter((m) => m.version <= 11),
      maxKnownVersion: 11,
    })
    raw
      .prepare('INSERT INTO event_streams (stream_id, kind, created_at) VALUES (?, ?, ?)')
      .run('existing-stream', CLI_AGENT_STREAM_KIND, 1000)
    raw.close()

    // Upgrade to current schema (v15).
    const upgraded = openOpengitDb(dbPath)
    closeables.push(() => upgraded.close())
    expect(OPENGIT_SCHEMA_VERSION).toBe(15)
    expect(upgraded.getSchemaVersion()).toBe(15)

    // Pre-existing v11 row survived intact.
    const stream = upgraded.rawDb
      .prepare('SELECT stream_id FROM event_streams WHERE stream_id = ?')
      .get('existing-stream')
    expect(stream?.stream_id).toBe('existing-stream')

    // CHECK constraints reject invalid until_condition and status.
    expect(() =>
      upgraded.rawDb
        .prepare(
          `INSERT INTO cli_agent_watches (
             id, bot_id, cli_agent_id, until_condition, status,
             timeout_seconds, timeout_at, created_at, updated_at
           ) VALUES ('w1', 'bot-1', 'a1', 'bogus', 'active', 3600, 4000, 1000, 1000)`,
        )
        .run(),
    ).toThrow(/CHECK constraint failed/i)

    expect(() =>
      upgraded.rawDb
        .prepare(
          `INSERT INTO cli_agent_watches (
             id, bot_id, cli_agent_id, until_condition, status,
             timeout_seconds, timeout_at, created_at, updated_at
           ) VALUES ('w1', 'bot-1', 'a1', 'turn_complete', 'bogus', 3600, 4000, 1000, 1000)`,
        )
        .run(),
    ).toThrow(/CHECK constraint failed/i)

    // Partial unique index enforces at most one active watch per (bot_id, cli_agent_id),
    // while allowing 'attention', another bot on the same agent, and multiple terminal rows.
    upgraded.rawDb
      .prepare(
        `INSERT INTO cli_agent_watches (
           id, bot_id, cli_agent_id, until_condition, status,
           timeout_seconds, timeout_at, created_at, updated_at
         ) VALUES ('w1', 'bot-1', 'a1', 'attention', 'active', 3600, 4000, 1000, 1000)`,
      )
      .run()
    expect(() =>
      upgraded.rawDb
        .prepare(
          `INSERT INTO cli_agent_watches (
             id, bot_id, cli_agent_id, until_condition, status,
             timeout_seconds, timeout_at, created_at, updated_at
           ) VALUES ('w2', 'bot-1', 'a1', 'waiting', 'active', 3600, 4000, 1000, 1000)`,
        )
        .run(),
    ).toThrow(/UNIQUE constraint failed/i)

    // Different bot watching same agent succeeds; terminal watch for same pair succeeds.
    upgraded.rawDb
      .prepare(
        `INSERT INTO cli_agent_watches (
           id, bot_id, cli_agent_id, until_condition, status,
           timeout_seconds, timeout_at, created_at, updated_at
         ) VALUES
           ('w3', 'bot-2', 'a1', 'turn_complete', 'active', 3600, 4000, 1000, 1000),
           ('w4', 'bot-1', 'a1', 'turn_complete', 'fired', 3600, 4000, 900, 950)`,
      )
      .run()
  })

  it('migrates a real v12 database with existing cli_agent_watches rows to v13 preserving rows and enabling attention', async () => {
    const dir = await makeTempDir('opengit-mig-v12-to-v13-')
    const dbPath = path.join(dir, 'opengit.sqlite')

    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, {
      name: 'opengit',
      filePath: dbPath,
      migrations: OPENGIT_MIGRATIONS.filter((m) => m.version <= 12),
      maxKnownVersion: 12,
    })
    raw
      .prepare(
        `INSERT INTO cli_agent_watches (
           id, bot_id, cli_agent_id, until_condition, status,
           timeout_seconds, timeout_at, created_at, updated_at, fire_reason
         ) VALUES
           ('w-v12-active', 'bot-1', 'a1', 'turn_complete', 'active', 3600, 5000, 1000, 1000, NULL),
           ('w-v12-fired', 'bot-1', 'a1', 'waiting', 'fired', 3600, 4000, 900, 950, 'Waiting')`,
      )
      .run()
    raw.close()

    const upgraded = openOpengitDb(dbPath)
    closeables.push(() => upgraded.close())
    expect(upgraded.getSchemaVersion()).toBe(15)

    const existing = upgraded.rawDb
      .prepare('SELECT id, until_condition, status FROM cli_agent_watches ORDER BY id ASC')
      .all()
    expect(existing).toEqual([
      { id: 'w-v12-active', until_condition: 'turn_complete', status: 'active' },
      { id: 'w-v12-fired', until_condition: 'waiting', status: 'fired' },
    ])

    // Inserting 'attention' now succeeds and active-pair uniqueness still holds.
    upgraded.rawDb
      .prepare(
        `INSERT INTO cli_agent_watches (
           id, bot_id, cli_agent_id, until_condition, status,
           timeout_seconds, timeout_at, created_at, updated_at
         ) VALUES ('w-v13-attention', 'bot-2', 'a1', 'attention', 'active', 3600, 6000, 1100, 1100)`,
      )
      .run()
    expect(() =>
      upgraded.rawDb
        .prepare(
          `INSERT INTO cli_agent_watches (
             id, bot_id, cli_agent_id, until_condition, status,
             timeout_seconds, timeout_at, created_at, updated_at
           ) VALUES ('w-v13-dup', 'bot-1', 'a1', 'attention', 'active', 3600, 6000, 1100, 1100)`,
        )
        .run(),
    ).toThrow(/UNIQUE constraint failed/i)
  })
})

describe('watch_cli_agent tool registration, validation, policy, audit, and guidance', () => {
  it('registers watch tools under cli-agents with scope bot, proper readOnlySafe/mutating/audit flags, and updated wait/watch guidance', async () => {
    const h = await setupWatchHarness()

    for (const name of CLI_AGENT_WATCH_READ_TOOL_NAMES) {
      const entry = h.registry.get(name)!
      expect(entry).toMatchObject({
        category: 'cli-agents',
        scope: 'bot',
        approval: 'none',
        readOnlySafe: true,
        mutating: false,
        botEligible: true,
        workflowEligible: false,
      })
      const policy = evaluateRegisteredBotToolPolicy(entry, name, {}, { botId: 'bot-alpha' })
      expect(policy).toMatchObject({ decision: 'allow', mutating: false })
      expect(isToolAllowedByPermissions(WORKFLOW_DEFAULT_PERMISSIONS, name, 'cli-agents')).toBe(false)
    }

    for (const name of CLI_AGENT_WATCH_MUTATING_TOOL_NAMES) {
      const entry = h.registry.get(name)!
      expect(entry).toMatchObject({
        category: 'cli-agents',
        scope: 'bot',
        approval: 'none',
        readOnlySafe: false,
        mutating: true,
        botEligible: true,
        workflowEligible: false,
      })
      const policy = evaluateRegisteredBotToolPolicy(entry, name, {}, { botId: 'bot-alpha' })
      expect(policy).toMatchObject({ decision: 'allow', mutating: true })
      expect(isToolAllowedByPermissions(WORKFLOW_DEFAULT_PERMISSIONS, name, 'cli-agents')).toBe(false)
    }

    // wait_cli_agent stays bounded (30s default / 600s max) and guides bots to watch_cli_agent for longer-running sessions.
    expect(DEFAULT_WAIT_TIMEOUT_SECONDS).toBe(30)
    expect(MAX_WAIT_TIMEOUT_SECONDS).toBe(600)
    const waitEntry = h.registry.get('wait_cli_agent')!
    expect(waitEntry.kind).toBe('custom')
    if (waitEntry.kind === 'custom') {
      const timeoutSchema = (waitEntry.tool.parameters as { properties?: Record<string, Record<string, unknown>> })
        .properties?.timeoutSeconds
      expect(timeoutSchema).toMatchObject({ type: 'integer', minimum: 1, maximum: 600 })
      expect(waitEntry.tool.description).toContain('30s')
      expect(waitEntry.tool.description).toContain('600s')
      expect(waitEntry.tool.description).toContain('10 minutes')
      expect(waitEntry.tool.description).toContain('watch_cli_agent')
      expect(waitEntry.tool.description).not.toContain('120s')
      expect(waitEntry.tool.promptSnippet).toContain('30s')
      expect(waitEntry.tool.promptSnippet).toContain('600s')
      expect(waitEntry.tool.promptSnippet).toContain('10 minutes')
      expect(waitEntry.tool.promptSnippet).toContain('watch_cli_agent')
      expect(waitEntry.tool.promptSnippet).not.toContain('120s')
    }
    const watchEntry = h.registry.get('watch_cli_agent')!
    expect(watchEntry.kind).toBe('custom')
    if (watchEntry.kind === 'custom') {
      expect(watchEntry.tool.description).toContain(String(DEFAULT_WATCH_TIMEOUT_SECONDS))
      expect(watchEntry.tool.description).toContain(String(MAX_WATCH_TIMEOUT_SECONDS))
    }

    // Tool summaries & inputs.
    expect(toolSummary('watch_cli_agent', { cliAgentId: 'a1' })).toBe('a1 · attention')
    expect(toolSummary('watch_cli_agent', { cliAgentId: 'a1', until: 'waiting', timeoutSeconds: 600 })).toBe(
      'a1 · waiting · 600s',
    )
    expect(toolSummary('list_cli_agent_watches', { cliAgentId: 'a1', includeExpired: true })).toBe(
      'a1 · includeExpired',
    )
    expect(toolSummary('cancel_cli_agent_watch', { watchId: 'w1' })).toBe('w1')
    expect(toolInput('watch_cli_agent', { cliAgentId: 'a1' })).toBeUndefined()

    // AGENTS.md and persona prompt guidance.
    const agentsMd = renderBotAgentsMd({
      id: 'bot-alpha',
      name: 'Alpha',
      about: 'Helper',
      createdAt: 1_766_400_000_000,
    })
    expect(agentsMd).toContain('watch_cli_agent')
    const turnInstructions = renderBotTurnInstructions({
      activeSystemOrigin: { source: CLI_AGENT_WATCH_ORIGIN_SOURCE, label: 'CLI agent: Claude Code' },
    })
    expect(turnInstructions).toContain('CLI agent watch notification')
    expect(turnInstructions).toContain('watch_cli_agent')

    // Shared inbox helpers recognize cli-agent-watch.
    expect(inboxPromptKindFromOrigin({ kind: 'system', source: CLI_AGENT_WATCH_ORIGIN_SOURCE, label: 'CLI agent: Fix' })).toBe(
      'cli-agent-watch',
    )
    expect(formatQueuedOriginLabel({ kind: 'system', source: CLI_AGENT_WATCH_ORIGIN_SOURCE, label: 'CLI agent: Fix' })).toBe(
      'CLI agent: Fix',
    )
    expect(
      isBotInboxItem({
        version: 1,
        botId: 'bot-alpha',
        kind: 'cli-agent-watch',
        text: 'watch fired',
        createdAt: 1000,
      }),
    ).toBe(true)

    // Validation errors for missing/unknown agent, invalid until, invalid timeoutSeconds.
    const missingId = await h.exec('watch_cli_agent', {})
    expect(missingId.isError).toBe(true)
    expect(missingId.text).toMatch(/cliAgentId is required/i)

    const unknownAgent = await h.exec('watch_cli_agent', { cliAgentId: 'no-such-agent' })
    expect(unknownAgent.isError).toBe(true)
    expect(unknownAgent.text).toMatch(/not found/i)

    const badUntil = await h.exec('watch_cli_agent', { cliAgentId: 'a1', until: 'whenever' })
    expect(badUntil.isError).toBe(true)
    expect(badUntil.text).toMatch(/Invalid until condition/i)

    const tooLow = await h.exec('watch_cli_agent', { cliAgentId: 'a1', timeoutSeconds: 0 })
    expect(tooLow.isError).toBe(true)
    expect(tooLow.text).toMatch(/timeoutSeconds/i)

    const tooHigh = await h.exec('watch_cli_agent', { cliAgentId: 'a1', timeoutSeconds: MAX_WATCH_TIMEOUT_SECONDS + 1 })
    expect(tooHigh.isError).toBe(true)
    expect(tooHigh.text).toMatch(/timeoutSeconds/i)

    // list_cli_agent_watches emits ZERO audit entries.
    const auditCountBeforeList = h.audits.length
    const emptyList = await h.exec('list_cli_agent_watches', {})
    expect(emptyList.isError).toBeFalsy()
    expect((emptyList.details as { watches: unknown[] }).watches).toEqual([])
    expect(h.audits.length).toBe(auditCountBeforeList)
    expect(CLI_AGENT_WATCH_TOOL_NAMES).toHaveLength(3)
  })
})

describe('watch_cli_agent state evaluation across all until modes', () => {
  it('default watch (attention) ignores boot-time SessionStart/ready, fires on waiting as well as completion/failure/exit, while turn_complete stays strict on waiting', async () => {
    const h = await setupWatchHarness()
    const launched = await h.runtime.startSession(
      {
        repoPath: h.repoDir,
        worktreePath: h.repoDir,
        template: 'Claude Watch Template',
        task: 'Implement feature X',
      },
      { kind: 'bot', botId: 'bot-alpha' },
    )
    const betaLaunched = await h.runtime.startSession(
      {
        repoPath: h.repoDir,
        worktreePath: h.repoDir,
        template: 'Claude Watch Template',
        task: 'Implement feature Y',
      },
      { kind: 'bot', botId: 'bot-beta' },
    )

    // Register watch without `until` -> defaults to 'attention'.
    const reg = await h.exec('watch_cli_agent', { cliAgentId: launched.cliAgentId })
    expect(reg.isError).toBeFalsy()
    const regDetails = reg.details as { matched: boolean; watchId: string; until: string; timeoutSeconds: number; expiresAt: string }
    expect(regDetails.matched).toBe(false)
    expect(regDetails.watchId).toBeTruthy()
    expect(regDetails.until).toBe(DEFAULT_CLI_AGENT_WATCH_UNTIL)
    expect(regDetails.until).toBe('attention')
    expect(regDetails.timeoutSeconds).toBe(DEFAULT_WATCH_TIMEOUT_SECONDS)
    expect(regDetails.expiresAt).toBeTruthy()
    expect(h.watches.hasArmedTimeoutTimer()).toBe(true)

    // Cross-bot watch on Alpha's session is denied under template ownership enforcement.
    const crossBotWatch = await h.exec(
      'watch_cli_agent',
      { cliAgentId: launched.cliAgentId, until: 'turn_complete' },
      'bot-beta',
      'Beta',
    )
    expect(crossBotWatch.isError).toBe(true)

    // Beta registers a strict turn_complete watch on its own session.
    const strictReg = await h.exec(
      'watch_cli_agent',
      { cliAgentId: betaLaunched.cliAgentId, until: 'turn_complete' },
      'bot-beta',
      'Beta',
    )
    const strictWatchId = (strictReg.details as { watchId: string }).watchId

    // Boot-time SessionStart(ready) MUST NOT fire either attention or turn_complete!
    h.cliAgents.handleHookNote(launched.terminalId, {
      status: { activity: 'ready', detail: 'Session started', at: h.now() },
      sessionId: 'sess-1',
      rawNote: { hook_event_name: 'SessionStart', source: 'startup' },
    })
    h.cliAgents.handleHookNote(betaLaunched.terminalId, {
      status: { activity: 'ready', detail: 'Session started', at: h.now() },
      sessionId: 'sess-2',
      rawNote: { hook_event_name: 'SessionStart', source: 'startup' },
    })
    await new Promise((r) => setTimeout(r, 40))
    expect(h.deliveredWakes).toHaveLength(0)
    expect(h.watches.getWatch(regDetails.watchId)?.status).toBe('active')
    expect(h.watches.getWatch(strictWatchId)?.status).toBe('active')

    // UserPromptSubmit -> working: still must NOT fire.
    h.cliAgents.handleHookNote(launched.terminalId, {
      status: { activity: 'working', detail: 'Working on Implement feature X', at: h.now() },
      rawNote: { hook_event_name: 'UserPromptSubmit' },
    })
    h.cliAgents.handleHookNote(betaLaunched.terminalId, {
      status: { activity: 'working', detail: 'Working on Implement feature Y', at: h.now() },
      rawNote: { hook_event_name: 'UserPromptSubmit' },
    })
    await new Promise((r) => setTimeout(r, 40))
    expect(h.deliveredWakes).toHaveLength(0)

    // Both sessions enter `waiting` for approval:
    // - Alpha's default `attention` watch MUST fire with outcome: 'waiting'!
    // - Beta's strict `turn_complete` watch MUST stay active (does NOT fire on waiting)!
    h.cliAgents.handleHookNote(launched.terminalId, {
      status: { activity: 'waiting', detail: 'Needs your permission: Running bash rm -rf /tmp/x', at: h.now() },
      rawNote: { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'rm -rf /tmp/x' } },
    })
    h.cliAgents.handleHookNote(betaLaunched.terminalId, {
      status: { activity: 'waiting', detail: 'Needs your permission: Running bash rm -rf /tmp/y', at: h.now() },
      rawNote: { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'rm -rf /tmp/y' } },
    })
    await waitForCondition(() => h.deliveredWakes.length === 1)
    expect(h.deliveredWakes[0].botId).toBe('bot-alpha')
    expect(h.watches.getWatch(regDetails.watchId)?.status).toBe('fired')
    expect(h.watches.getWatch(strictWatchId)?.status).toBe('active')

    const waitingWake = h.deliveredWakes[0].items[0]
    expect(waitingWake.watchId).toBe(regDetails.watchId)
    expect(waitingWake.until).toBe('attention')
    expect(waitingWake.outcome).toBe('waiting')
    expect(waitingWake.timedOut).toBe(false)
    expect(waitingWake.liveActivity).toBe('waiting')
    // Must NEVER leak the tool name or command line from PermissionRequest!
    const waitingFormatted = formatCliAgentWatchWakeMessage([waitingWake])
    expect(waitingFormatted).toContain('waiting')
    expect(waitingFormatted).toContain('send_cli_agent_message')
    expect(waitingFormatted).not.toContain('rm -rf /tmp/x')
    expect(waitingFormatted).not.toContain('Bash')

    // Re-registering default `attention` while STILL in `waiting` returns matched: true immediately with outcome: 'waiting'!
    const immWaiting = await h.exec('watch_cli_agent', { cliAgentId: launched.cliAgentId }, 'bot-alpha')
    expect(immWaiting.isError).toBeFalsy()
    const immDetails = immWaiting.details as { matched: boolean; watchId: string | null; until: string; outcome: string }
    expect(immDetails.matched).toBe(true)
    expect(immDetails.watchId).toBeNull()
    expect(immDetails.until).toBe('attention')
    expect(immDetails.outcome).toBe('waiting')
    expect(immWaiting.text).toMatch(/waiting for user approval\/input/i)
    expect(immWaiting.text).toContain('send_cli_agent_message')
    expect(immWaiting.text).not.toContain('rm -rf /tmp/x')
    expect(h.watches.listWatches({ botId: 'bot-alpha' })).toHaveLength(0)

    // Now Beta's session finishes the turn -> Beta's strict `turn_complete` watch fires with outcome: 'completed'!
    h.cliAgents.handleHookNote(betaLaunched.terminalId, {
      status: { activity: 'done', detail: 'Finished feature X', at: h.now() },
      rawNote: { hook_event_name: 'Stop', last_assistant_message: 'Done implementing feature X' },
    })
    await waitForCondition(() => h.deliveredWakes.length === 2)
    expect(h.deliveredWakes[1].botId).toBe('bot-beta')
    expect(h.watches.getWatch(strictWatchId)?.status).toBe('fired')
    expect(h.watches.hasArmedTimeoutTimer()).toBe(false)

    const doneWake = h.deliveredWakes[1].items[0]
    expect(doneWake.watchId).toBe(strictWatchId)
    expect(doneWake.cliAgentId).toBe(betaLaunched.cliAgentId)
    expect(doneWake.timedOut).toBe(false)
    expect(doneWake.outcome).toBe('completed')
    expect(doneWake.lifecycle).toBe('idle')
    expect(doneWake.finalAssistantMessage?.text).toBe('Done implementing feature X')
    expect(doneWake.finalAssistantMessage?.truncated).toBe(false)
    expect(doneWake.latestTurnCompletion?.status).toBe('done')

    // Replaying Stop / exiting later MUST NOT fire a second wake.
    h.cliAgents.handleHookNote(launched.terminalId, {
      status: { activity: 'done', detail: 'Replay', at: h.now() },
      rawNote: { hook_event_name: 'Stop' },
    })
    h.simulateTermExit(launched.terminalId, 0, 'exited')
    await new Promise((r) => setTimeout(r, 50))
    expect(h.deliveredWakes).toHaveLength(2)
  })

  it('returns matched: true immediately without creating a lingering watch or self-waking when already satisfied', async () => {
    const h = await setupWatchHarness()
    const launched = await h.runtime.startSession(
      {
        repoPath: h.repoDir,
        worktreePath: h.repoDir,
        template: 'Claude Watch Template',
        task: 'Initial task for immediate watch evaluation',
      },
      { kind: 'bot', botId: 'bot-alpha' },
    )

    // Interactive session reaches ready -> already idle for turn_complete.
    h.cliAgents.handleHookNote(launched.terminalId, {
      status: { activity: 'ready', detail: 'Ready for input', at: h.now() },
      rawNote: { hook_event_name: 'Stop' },
    })

    const res = await h.exec('watch_cli_agent', { cliAgentId: launched.cliAgentId, until: 'turn_complete' })
    expect(res.isError).toBeFalsy()
    const details = res.details as { matched: boolean; watchId: string | null; lifecycle: string }
    expect(details.matched).toBe(true)
    expect(details.watchId).toBeNull()
    expect(details.lifecycle).toBe('idle')
    expect(h.watches.listWatches({ botId: 'bot-alpha', includeExpired: true })).toHaveLength(0)
    expect(h.deliveredWakes).toHaveLength(0)
    expect(h.watches.hasArmedTimeoutTimer()).toBe(false)

    // Already waiting -> immediate matched: true for until: 'waiting'.
    h.cliAgents.handleHookNote(launched.terminalId, {
      status: { activity: 'waiting', detail: 'Needs permission', at: h.now() },
      rawNote: { hook_event_name: 'Notification' },
    })
    const waitRes = await h.exec('watch_cli_agent', { cliAgentId: launched.cliAgentId, until: 'waiting' })
    expect(waitRes.isError).toBeFalsy()
    expect((waitRes.details as { matched: boolean; liveActivity: string }).matched).toBe(true)
    expect((waitRes.details as { liveActivity: string }).liveActivity).toBe('waiting')
    expect(h.deliveredWakes).toHaveLength(0)

    // Already ended -> immediate matched: true for until: 'ended', error for until: 'waiting'.
    h.simulateTermExit(launched.terminalId, 0, 'stopped')
    const endedRes = await h.exec('watch_cli_agent', { cliAgentId: launched.cliAgentId, until: 'ended' })
    expect(endedRes.isError).toBeFalsy()
    expect((endedRes.details as { matched: boolean; lifecycle: string }).matched).toBe(true)
    expect((endedRes.details as { lifecycle: string }).lifecycle).toBe('ended')

    const waitingOnEnded = await h.exec('watch_cli_agent', { cliAgentId: launched.cliAgentId, until: 'waiting' })
    expect(waitingOnEnded.isError).toBe(true)
    expect((waitingOnEnded.details as { code: string }).code).toBe('ended')
  })

  it('supports waiting, ended, and status_change transitions accurately', async () => {
    const h = await setupWatchHarness()
    const launched = await h.runtime.startSession(
      {
        repoPath: h.repoDir,
        worktreePath: h.repoDir,
        template: 'Claude Watch Template',
        task: 'Run migration',
      },
      { kind: 'bot', botId: 'bot-alpha' },
    )
    h.cliAgents.handleHookNote(launched.terminalId, {
      status: { activity: 'working', detail: 'Working', at: h.now() },
      rawNote: { hook_event_name: 'UserPromptSubmit' },
    })

    // 1. until: 'waiting' ignores working -> done, fires on waiting.
    const wWait = await h.exec('watch_cli_agent', { cliAgentId: launched.cliAgentId, until: 'waiting' })
    expect((wWait.details as { matched: boolean }).matched).toBe(false)
    h.cliAgents.handleHookNote(launched.terminalId, {
      status: { activity: 'done', detail: 'Finished step 1', at: h.now() },
      rawNote: { hook_event_name: 'Stop' },
    })
    await new Promise((r) => setTimeout(r, 40))
    expect(h.deliveredWakes).toHaveLength(0)

    h.cliAgents.handleHookNote(launched.terminalId, {
      status: { activity: 'waiting', detail: 'Approve tool call', at: h.now() },
      rawNote: { hook_event_name: 'Notification' },
    })
    await waitForCondition(() => h.deliveredWakes.length === 1)
    expect(h.deliveredWakes[0].items[0].until).toBe('waiting')
    expect(h.deliveredWakes[0].items[0].liveActivity).toBe('waiting')

    // 2. until: 'status_change' ignores registration snapshot and metadata-only updates, fires on first meaningful change.
    const wChange = await h.exec('watch_cli_agent', { cliAgentId: launched.cliAgentId, until: 'status_change' })
    expect((wChange.details as { matched: boolean }).matched).toBe(false)
    await h.cliAgents.cliAgentsApi.updateMetadata(launched.cliAgentId, { sessionName: 'Renamed Session' })
    await new Promise((r) => setTimeout(r, 40))
    expect(h.deliveredWakes).toHaveLength(1)

    h.cliAgents.handleHookNote(launched.terminalId, {
      status: { activity: 'working', detail: 'Resumed after approval', at: h.now() },
      rawNote: { hook_event_name: 'PreToolUse' },
    })
    await waitForCondition(() => h.deliveredWakes.length === 2)
    expect(h.deliveredWakes[1].items[0].until).toBe('status_change')
    expect(h.deliveredWakes[1].items[0].liveActivity).toBe('working')

    // 3. until: 'ended' ignores working -> done, fires only when terminal exits.
    const wEnded = await h.exec('watch_cli_agent', { cliAgentId: launched.cliAgentId, until: 'ended' })
    expect((wEnded.details as { matched: boolean }).matched).toBe(false)
    h.cliAgents.handleHookNote(launched.terminalId, {
      status: { activity: 'done', detail: 'Idle again', at: h.now() },
      rawNote: { hook_event_name: 'Stop' },
    })
    await new Promise((r) => setTimeout(r, 40))
    expect(h.deliveredWakes).toHaveLength(2)

    h.simulateTermExit(launched.terminalId, 0, 'exited')
    await waitForCondition(() => h.deliveredWakes.length === 3)
    expect(h.deliveredWakes[2].items[0].until).toBe('ended')
    expect(h.deliveredWakes[2].items[0].lifecycle).toBe('ended')
    expect(h.deliveredWakes[2].items[0].exitCode).toBe(0)
  })

  it('keeps unverified watch baselines non-complete across restart deserialization', async () => {
    const h = await setupWatchHarness()
    const launched = await h.runtime.startSession(
      {
        repoPath: h.repoDir,
        worktreePath: h.repoDir,
        template: 'Claude Watch Template',
        task: 'Run migration',
      },
      { kind: 'bot', botId: 'bot-alpha' },
    )
    const registration = await h.exec('watch_cli_agent', {
      cliAgentId: launched.cliAgentId,
      until: 'turn_complete',
    })
    const watchId = (registration.details as { watchId: string }).watchId
    const snapshot = await h.runtime.getSessionSnapshot(launched.cliAgentId)
    expect(snapshot).not.toBeNull()
    const unverifiedSnapshot = {
      ...snapshot!,
      status: 'idle' as const,
      lifecycle: 'starting' as const,
      startupState: 'unverified' as const,
      pendingTurn: false,
      liveActivity: 'ready' as const,
    }
    expect(isSnapshotTurnComplete(unverifiedSnapshot)).toBe(false)

    const baseline = {
      status: 'idle',
      lifecycle: 'starting',
      startupState: 'unverified',
      pendingTurn: false,
      activity: 'Startup unverified — readiness not confirmed',
      liveActivity: 'ready',
      live: true,
      endedAt: null,
      lastSeq: snapshot!.record.lastSeq,
      latestTurnCompletedSeq: snapshot!.latestTurnCompletedSeq,
      messageCount: snapshot!.record.messageCount,
    }
    h.sharedDb.getRawDb()!.prepare('UPDATE cli_agent_watches SET baseline_json = ? WHERE id = ?').run(
      JSON.stringify(baseline),
      watchId,
    )

    // Simulate a process restart: only the persisted baseline is available to
    // the new watch service, not the old in-memory watch object.
    h.watches.shutdown()
    const rehydrated = createCliAgentWatchService({
      sharedDb: h.sharedDb,
      queues: h.queues,
      cliAgents: h.cliAgents,
      runtime: h.runtime,
      getBotContext: (botId) => h.botsMap.get(botId) ?? null,
      deliverWake: async () => ({ status: 'delivered' }),
      now: h.now,
      coalesceWindowMs: 0,
      pruneIntervalMs: 0,
      nonHookPollMs: 0,
    })
    try {
      await rehydrated.start()
      expect(rehydrated.getWatch(watchId)?.baseline?.startupState).toBe('unverified')
      expect(rehydrated.getWatch(watchId)?.status).toBe('active')
    } finally {
      rehydrated.shutdown()
    }
  })

  it('resolves non-hook harness turn_complete when transcript records agent_turn_completed', async () => {
    const h = await setupWatchHarness()
    const launched = await h.runtime.startSession(
      {
        repoPath: h.repoDir,
        worktreePath: h.repoDir,
        template: 'Codex Watch Template',
        task: 'Analyze code',
      },
      { kind: 'bot', botId: 'bot-alpha' },
    )

    const reg = await h.exec('watch_cli_agent', { cliAgentId: launched.cliAgentId })
    expect((reg.details as { matched: boolean }).matched).toBe(false)

    // Append a transcript turn_completed event directly into opengit.sqlite and publish on eventBus.
    const store = h.sharedDb.get()!
    const batch = store.appendEvents({
      streamId: launched.cliAgentId,
      kind: CLI_AGENT_STREAM_KIND,
      events: [
        {
          type: 'agent_assistant_message',
          payload: { text: 'Analysis complete.', turnId: 't1', sourceKey: 'a1' },
          at: h.now(),
        },
        {
          type: 'agent_turn_completed',
          payload: { turnId: 't1', status: 'done', sourceKey: 'tc1' },
          at: h.now(),
        },
      ],
    })
    h.eventBus.publish('cliAgent.events', batch)

    await waitForCondition(() => h.deliveredWakes.length === 1)
    expect(h.deliveredWakes[0].items[0].outcome).toBe('completed')
    expect(h.deliveredWakes[0].items[0].latestTurnCompletion?.status).toBe('done')
    expect(h.deliveredWakes[0].items[0].finalAssistantMessage?.text).toContain('Analysis complete')
    expect(h.deliveredWakes[0].items[0].finalAssistantMessage?.truncated).toBe(false)
  })
})

describe('watch replacement, multi-bot isolation, cancellation, timeout, retention, and sanitization', () => {
  it('replaces prior active watch for same (botId, cliAgentId), enforces bot ownership on watch/list/cancel, and never wakes on cancel', async () => {
    const h = await setupWatchHarness()
    const launched = await h.runtime.startSession(
      {
        repoPath: h.repoDir,
        worktreePath: h.repoDir,
        template: 'Claude Watch Template',
        task: 'Long task',
      },
      { kind: 'bot', botId: 'bot-alpha' },
    )
    const betaLaunched = await h.runtime.startSession(
      {
        repoPath: h.repoDir,
        worktreePath: h.repoDir,
        template: 'Claude Watch Template',
        task: 'Beta long task',
      },
      { kind: 'bot', botId: 'bot-beta' },
    )

    // Alpha registers W1, then replaces with W2.
    const w1Res = await h.exec('watch_cli_agent', { cliAgentId: launched.cliAgentId, until: 'turn_complete' }, 'bot-alpha')
    const w1Id = (w1Res.details as { watchId: string }).watchId
    const w2Res = await h.exec('watch_cli_agent', { cliAgentId: launched.cliAgentId, until: 'ended' }, 'bot-alpha')
    const w2Details = w2Res.details as { watchId: string; replacedWatchId: string }
    expect(w2Details.replacedWatchId).toBe(w1Id)
    expect(h.watches.getWatch(w1Id)?.status).toBe('cancelled')

    // Beta cannot watch Alpha's session, and registers W3 on its own session instead.
    const deniedCrossWatch = await h.exec(
      'watch_cli_agent',
      { cliAgentId: launched.cliAgentId, until: 'ended' },
      'bot-beta',
      'Beta',
    )
    expect(deniedCrossWatch.isError).toBe(true)

    const w3Res = await h.exec('watch_cli_agent', { cliAgentId: betaLaunched.cliAgentId, until: 'ended' }, 'bot-beta', 'Beta')
    const w3Id = (w3Res.details as { watchId: string }).watchId
    expect((w3Res.details as { replacedWatchId?: string }).replacedWatchId).toBeUndefined()

    // Ownership isolation on list & cancel.
    const alphaList = await h.exec('list_cli_agent_watches', {}, 'bot-alpha')
    expect((alphaList.details as { watches: Array<{ watchId: string }> }).watches.map((w) => w.watchId)).toEqual([w2Details.watchId])
    const alphaAll = await h.exec('list_cli_agent_watches', { includeExpired: true }, 'bot-alpha')
    expect((alphaAll.details as { watches: Array<{ watchId: string }> }).watches.map((w) => w.watchId)).toEqual([
      w2Details.watchId,
      w1Id,
    ])
    const betaList = await h.exec('list_cli_agent_watches', {}, 'bot-beta', 'Beta')
    expect((betaList.details as { watches: Array<{ watchId: string }> }).watches.map((w) => w.watchId)).toEqual([w3Id])

    // Alpha cannot cancel Beta's watch.
    const crossCancel = await h.exec('cancel_cli_agent_watch', { watchId: w3Id }, 'bot-alpha')
    expect(crossCancel.isError).toBe(true)
    expect((crossCancel.details as { code: string }).code).toBe('access_denied')

    // Alpha cancels W2 (idempotent on repeat; no wake).
    const cancel1 = await h.exec('cancel_cli_agent_watch', { watchId: w2Details.watchId }, 'bot-alpha')
    expect(cancel1.isError).toBeFalsy()
    expect((cancel1.details as { cancelled: boolean; alreadyTerminal: boolean }).cancelled).toBe(true)
    const cancel2 = await h.exec('cancel_cli_agent_watch', { watchId: w2Details.watchId }, 'bot-alpha')
    expect(cancel2.isError).toBeFalsy()
    expect((cancel2.details as { cancelled: boolean; alreadyTerminal: boolean }).alreadyTerminal).toBe(true)

    // Both agents exit: ONLY Beta's W3 wakes; Alpha receives ZERO wakes (W1 replaced, W2 cancelled)!
    h.simulateTermExit(launched.terminalId, 0, 'done')
    h.simulateTermExit(betaLaunched.terminalId, 0, 'done')
    await waitForCondition(() => h.deliveredWakes.length === 1)
    expect(h.deliveredWakes[0].botId).toBe('bot-beta')
    expect(h.deliveredWakes[0].items[0].watchId).toBe(w3Id)
  })

  it('fires timeout wake once with timedOut: true, drops wakes cleanly for deleted/no-model bots, and prunes terminal watches without touching active rows', async () => {
    const dropOutcomes: string[] = []
    const h = await setupWatchHarness({
      terminalRetentionMs: 1_000,
      maxTerminalPerBot: 2,
      deliverWake: async (botId, items) => {
        if (botId === 'bot-nomodel') {
          dropOutcomes.push(`dropped_no_model:${items[0].watchId}`)
          return { status: 'dropped_no_model', reason: 'No model configured' }
        }
        return { status: 'delivered' }
      },
    })
    h.botsMap.set('bot-nomodel', {
      botId: 'bot-nomodel',
      botName: 'NoModel',
      homeDir: path.join(h.dataDir, 'bots', 'bot-nomodel'),
    })

    const launched = await h.runtime.startSession(
      {
        repoPath: h.repoDir,
        worktreePath: h.repoDir,
        template: 'Claude Watch Template',
        task: 'Slow task',
      },
      { kind: 'bot', botId: 'bot-alpha' },
    )
    const nomodelLaunched = await h.runtime.startSession(
      {
        repoPath: h.repoDir,
        worktreePath: h.repoDir,
        template: 'Claude Watch Template',
        task: 'No-model slow task',
      },
      { kind: 'bot', botId: 'bot-nomodel' },
    )

    // Timeout wake with injectable clock.
    const reg = await h.watches.registerWatch({
      botId: 'bot-nomodel',
      cliAgentId: nomodelLaunched.cliAgentId,
      until: 'turn_complete',
      timeoutSeconds: 10,
    })
    expect(reg.ok && !reg.matched).toBe(true)
    const watchId = reg.ok && !reg.matched ? reg.watch.id : ''

    h.advanceClock(10_000)
    const fired = await h.watches.checkTimeouts()
    expect(fired).toBe(1)
    expect(h.watches.getWatch(watchId)?.status).toBe('timed-out')

    // Queue consumer processes and acks dropped_no_model cleanly (0 dead letters!).
    await waitForCondition(() => dropOutcomes.length === 1)
    expect(dropOutcomes[0]).toBe(`dropped_no_model:${watchId}`)
    const qStats = h.queues.stats(BOT_CLI_AGENT_WATCH_WAKE_QUEUE)
    expect(qStats.dead).toBe(0)

    // Calling checkTimeouts again does NOT double-fire.
    expect(await h.watches.checkTimeouts()).toBe(0)

    // Create several cancelled/terminal watches + 1 active watch and verify retention pruning.
    for (let i = 0; i < 4; i++) {
      h.advanceClock(100)
      const r = await h.watches.registerWatch({
        botId: 'bot-alpha',
        cliAgentId: launched.cliAgentId,
        until: 'turn_complete',
        timeoutSeconds: 60,
      })
      expect(r.ok && !r.matched).toBe(true)
    }
    // Now bot-alpha has 1 active + 3 replaced/cancelled terminal watches; maxTerminalPerBot=2 prunes 1.
    const prunedCount = h.watches.pruneTerminalWatches()
    expect(prunedCount).toBeGreaterThanOrEqual(1)
    const remaining = h.watches.listWatches({ botId: 'bot-alpha', includeExpired: true })
    expect(remaining.filter((w) => w.status === 'active')).toHaveLength(1)
    expect(remaining.filter((w) => w.status !== 'active').length).toBeLessThanOrEqual(2)

    // Bot deletion cancels active watches and leaves no dangling timers.
    expect(h.watches.onBotDeleted('bot-alpha')).toBe(1)
    expect(h.watches.listWatches({ botId: 'bot-alpha' })).toHaveLength(0)
    expect(h.watches.hasArmedTimeoutTimer()).toBe(false)
  })

  it('fires real timeout timer automatically with timedOut: true and fires turn_complete on failed turns', async () => {
    const h = await setupWatchHarness({ useRealClock: true, coalesceWindowMs: 0 })
    const a1 = await h.runtime.startSession(
      {
        repoPath: h.repoDir,
        worktreePath: h.repoDir,
        template: 'Claude Watch Template',
        task: 'Never finishes',
      },
      { kind: 'bot', botId: 'bot-alpha' },
    )
    const reg = await h.watches.registerWatch({
      botId: 'bot-alpha',
      cliAgentId: a1.cliAgentId,
      until: 'turn_complete',
      timeoutSeconds: 1,
      timeoutMs: 80,
    })
    expect(reg.ok && !reg.matched).toBe(true)
    const watchId = reg.ok && !reg.matched ? reg.watch.id : ''

    await waitForCondition(() => h.deliveredWakes.length === 1)
    expect(h.deliveredWakes[0].items[0].watchId).toBe(watchId)
    expect(h.deliveredWakes[0].items[0].timedOut).toBe(true)
    expect(h.watches.getWatch(watchId)?.status).toBe('timed-out')
    expect(h.watches.hasArmedTimeoutTimer()).toBe(false)

    // Failed turn (`StopFailure` / `failed` activity) triggers `turn_complete` wake immediately.
    const a2 = await h.runtime.startSession(
      {
        repoPath: h.repoDir,
        worktreePath: h.repoDir,
        template: 'Claude Watch Template',
        task: 'Failing task',
      },
      { kind: 'bot', botId: 'bot-alpha' },
    )
    const reg2 = await h.exec('watch_cli_agent', { cliAgentId: a2.cliAgentId, until: 'turn_complete' }, 'bot-alpha')
    expect((reg2.details as { matched: boolean }).matched).toBe(false)

    h.cliAgents.handleHookNote(a2.terminalId, {
      status: { activity: 'failed', detail: 'Auth error', at: h.now() },
      rawNote: { hook_event_name: 'StopFailure', error: 'Auth error' },
    })
    await waitForCondition(() => h.deliveredWakes.length === 2)
    expect(h.deliveredWakes[1].items[0].timedOut).toBe(false)
    expect(h.deliveredWakes[1].items[0].outcome).toBe('failed')
    expect(h.deliveredWakes[1].items[0].liveActivity).toBe('failed')
    expect(h.deliveredWakes[1].items[0].latestTurnCompletion?.status).toBe('failed')
    expect(h.deliveredWakes[1].items[0].latestTurnCompletion?.error).toContain('Auth error')
    expect(h.deliveredWakes[1].items[0].triggerReason).toMatch(/failed/i)

    // Re-watching an already-failed/idle agent returns matched: true and cancels any prior active watch (e.g. an ended watch).
    const wEnded = await h.exec('watch_cli_agent', { cliAgentId: a2.cliAgentId, until: 'ended' }, 'bot-alpha')
    const endedWatchId = (wEnded.details as { watchId: string }).watchId
    const immediateMatch = await h.exec('watch_cli_agent', { cliAgentId: a2.cliAgentId, until: 'turn_complete' }, 'bot-alpha')
    const immDetails = immediateMatch.details as { matched: boolean; watchId: string | null; replacedWatchId?: string }
    expect(immDetails.matched).toBe(true)
    expect(immDetails.watchId).toBeNull()
    expect(immDetails.replacedWatchId).toBe(endedWatchId)
    expect(h.watches.getWatch(endedWatchId)?.status).toBe('cancelled')
  })

  it('sanitizes ANSI escapes, redacts secrets, bounds wake payloads, and coalesces simultaneous watches for the same bot', async () => {
    const h = await setupWatchHarness({ useRealClock: true, coalesceWindowMs: 40 })
    const a1 = await h.runtime.startSession(
      {
        repoPath: h.repoDir,
        worktreePath: h.repoDir,
        template: 'Claude Watch Template',
        task: 'Deploy with GITHUB_TOKEN=ghp_1234567890abcdefghijklmnop \x1b[31mRED\x1b[0m',
      },
      { kind: 'bot', botId: 'bot-alpha' },
    )
    const a2 = await h.runtime.startSession(
      {
        repoPath: h.repoDir,
        worktreePath: h.repoDir,
        template: 'Claude Watch Template',
        task: 'Second job',
      },
      { kind: 'bot', botId: 'bot-alpha' },
    )

    // Store a message containing ANSI + secret + very long text on a1.
    const store = h.sharedDb.get()!
    store.appendEvents({
      streamId: a1.cliAgentId,
      kind: CLI_AGENT_STREAM_KIND,
      events: [
        {
          type: 'agent_assistant_message',
          payload: {
            text: `\x1b[32mBearer supersecrettoken12345678\x1b[0m ${'A'.repeat(2000)}`,
            turnId: 't1',
            sourceKey: 'm-secret',
          },
          at: h.now(),
        },
      ],
    })

    await h.exec('watch_cli_agent', { cliAgentId: a1.cliAgentId, until: 'ended' }, 'bot-alpha')
    await h.exec('watch_cli_agent', { cliAgentId: a2.cliAgentId, until: 'ended' }, 'bot-alpha')

    // Both agents exit simultaneously -> coalesced into a single wake delivery!
    h.simulateTermExit(a1.terminalId, 0, 'done')
    h.simulateTermExit(a2.terminalId, 1, 'failed with api_key=sk-ant-1234567890abcdefghij')

    await waitForCondition(() => h.deliveredWakes.length === 1)
    expect(h.deliveredWakes[0].items).toHaveLength(2)

    const formatted = formatCliAgentWatchWakeMessage(h.deliveredWakes[0].items)
    const label = formatCliAgentWatchOriginLabel(h.deliveredWakes[0].items)
    expect(label).toBe('CLI agents (2 watches)')
    expect(formatted).not.toContain('ghp_1234567890abcdefghijklmnop')
    expect(formatted).not.toContain('supersecrettoken12345678')
    expect(formatted).not.toContain('sk-ant-1234567890abcdefghij')
    expect(formatted).not.toContain('\x1b[')
    expect(formatted).toContain('[redacted]')
    expect(formatted.length).toBeLessThanOrEqual(MAX_CLI_AGENT_WATCH_WAKE_CHARS)
  })
})

describe('restart rehydration, startup reconciliation, and idempotent recovery', () => {
  it('reconciles watches across app restart: fires once for agents that ended while down, times out overdue watches, cleans up deleted bot / missing agent, and never double-fires on second restart', async () => {
    const dataDir = await makeTempDir('opengit-watch-restart-')
    const repoDir = await makeTempDir('opengit-watch-restart-repo-')
    gitSync(repoDir, ['init', '-b', 'main'])
    gitSync(repoDir, ['config', 'user.name', 'Test'])
    gitSync(repoDir, ['config', 'user.email', 'test@example.com'])
    await fs.writeFile(path.join(repoDir, 'README.md'), '# restart\n')
    gitSync(repoDir, ['add', 'README.md'])
    gitSync(repoDir, ['commit', '-m', 'Initial'])
    const realRepoDir = await fs.realpath(repoDir)

    let clock = 1_766_500_000_000
    const now = () => clock

    // --- Boot 1: create 4 watches directly over real opengit.sqlite ---
    const db1 = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite'), now })
    db1.open()
    const store1 = db1.get()!

    const endedAgentId = generateUuidV7(clock)
    const overdueAgentId = generateUuidV7(clock + 1)
    const deletedBotAgentId = generateUuidV7(clock + 2)
    for (const id of [endedAgentId, overdueAgentId, deletedBotAgentId]) {
      store1.appendEvents({
        streamId: id,
        kind: CLI_AGENT_STREAM_KIND,
        events: [
          {
            type: 'agent_created',
            payload: {
              harnessId: 'claude',
              repoPath: realRepoDir,
              worktreePath: null,
              cwd: realRepoDir,
              branch: 'main',
              task: 'Restart task',
              sessionName: 'Restart Session',
              harnessSessionId: null,
              status: 'working',
              activity: 'Working',
            },
            at: clock,
          },
        ],
      })
    }
    // Simulate endedAgent exiting BEFORE deadline while app was shutting down / down.
    store1.appendEvents({
      streamId: endedAgentId,
      kind: CLI_AGENT_STREAM_KIND,
      events: [{ type: 'agent_exited', payload: { exitCode: 0, reason: 'exited' }, at: clock + 5_000 }],
    })

    // Seed 4 active watches persisted before restart.
    const raw1 = db1.getRawDb()!
    const insertWatch = raw1.prepare(
      `INSERT INTO cli_agent_watches (
         id, bot_id, cli_agent_id, until_condition, status,
         timeout_seconds, timeout_at, created_at, updated_at, baseline_json
       ) VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
    )
    const liveBaseline = JSON.stringify({
      status: 'working',
      lifecycle: 'working',
      startupState: 'ready',
      pendingTurn: true,
      activity: 'Working',
      liveActivity: 'working',
      live: true,
      endedAt: null,
      lastSeq: 1,
      latestTurnCompletedSeq: 0,
      messageCount: 0,
    })
    insertWatch.run('w-ended', 'bot-alive', endedAgentId, 'turn_complete', 3600, clock + 3_600_000, clock, clock, liveBaseline)
    insertWatch.run('w-overdue', 'bot-alive', overdueAgentId, 'status_change', 60, clock + 60_000, clock, clock, liveBaseline)
    insertWatch.run('w-deleted-bot', 'bot-gone', deletedBotAgentId, 'turn_complete', 3600, clock + 3_600_000, clock, clock, liveBaseline)
    insertWatch.run('w-missing-agent', 'bot-alive', 'nonexistent-agent', 'turn_complete', 3600, clock + 3_600_000, clock, clock, liveBaseline)
    db1.close()

    // Advance past w-overdue's deadline (120s later).
    clock += 120_000

    // --- Boot 2: startup recovery ---
    const deliveredBoot2: CliAgentWatchWakeItem[] = []
    const bootInstance = async (onDeliver: (items: readonly CliAgentWatchWakeItem[]) => void) => {
      const sdb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite'), now })
      sdb.open()
      const bus = createEventBus({ sharedDb: sdb, now })
      const q = createQueuesService({ sharedDb: sdb, eventBus: bus, now, recordDeadLetterErrors: false })
      const ca = createCliAgentsService({ dataDir: () => dataDir, sharedDb: sdb, eventBus: bus, now })
      ca.open()
      const fakeRuntime = {
        async getSessionSnapshot(cliAgentId: string) {
          const rec = await ca.cliAgentsApi.get(cliAgentId)
          if (!rec) return null
          // Simulate overdueAgent still live on recovery so it hits timeout instead of ended!
          const live = cliAgentId === overdueAgentId
          return {
            record: rec,
            status: live ? ('working' as const) : ('idle' as const),
            lifecycle: live ? ('working' as const) : ('ended' as const),
            startupState: live ? ('ready' as const) : null,
            pendingTurn: live,
            activity: rec.activity,
            liveActivity: live ? ('working' as const) : null,
            liveDetail: live ? 'Working' : null,
            live,
            hasSeenHook: live,
            latestTurnCompletedSeq: 0,
            resumable: false,
          }
        },
        onSessionChange: () => () => undefined,
      }
      const w = createCliAgentWatchService({
        sharedDb: sdb,
        queues: q,
        cliAgents: ca,
        runtime: fakeRuntime,
        getBotContext: (botId) => (botId === 'bot-alive' ? { botId, botName: 'Alive', homeDir: dataDir } : null),
        deliverWake: async (_botId, items) => {
          onDeliver(items)
          return { status: 'delivered' }
        },
        now,
        coalesceWindowMs: 0,
        pruneIntervalMs: 0,
      })
      w.register()
      q.start()
      await w.start()
      return {
        watches: w,
        close: () => {
          w.shutdown()
          q.shutdown()
          ca.shutdown()
          bus.dispose()
          sdb.close()
        },
      }
    }

    const b2 = await bootInstance((items) => deliveredBoot2.push(...items))
    try {
      await waitForCondition(() => deliveredBoot2.length === 2)
      expect(b2.watches.getWatch('w-ended')?.status).toBe('fired')
      expect(b2.watches.getWatch('w-overdue')?.status).toBe('timed-out')
      expect(b2.watches.getWatch('w-deleted-bot')?.status).toBe('cancelled')
      expect(b2.watches.getWatch('w-missing-agent')?.status).toBe('cancelled')

      const byId = new Map(deliveredBoot2.map((item) => [item.watchId, item]))
      expect(byId.get('w-ended')?.timedOut).toBe(false)
      expect(byId.get('w-ended')?.outcome).toBe('ended')
      expect(byId.get('w-overdue')?.timedOut).toBe(true)
      expect(byId.get('w-overdue')?.outcome).toBe('timed-out')
      expect(byId.has('w-deleted-bot')).toBe(false)
      expect(byId.has('w-missing-agent')).toBe(false)
    } finally {
      b2.close()
    }

    // --- Boot 3: second restart produces STRICTLY ZERO duplicate wakes ---
    const deliveredBoot3: CliAgentWatchWakeItem[] = []
    const b3 = await bootInstance((items) => deliveredBoot3.push(...items))
    try {
      await new Promise((r) => setTimeout(r, 80))
      expect(deliveredBoot3).toHaveLength(0)
    } finally {
      b3.close()
    }
  })
})

describe('end-to-end Bots + durable bot.inbox integration for CLI agent watch wakes', () => {
  it('delivers watch wake headlessly via durable bot.inbox, queues and coalesces when bot is busy, and consumes zero bot-to-bot budget', async () => {
    const dataDir = await makeTempDir('opengit-watch-bots-')
    const repoDir = await makeTempDir('opengit-watch-bots-repo-')
    gitSync(repoDir, ['init', '-b', 'main'])
    gitSync(repoDir, ['config', 'user.name', 'Test'])
    gitSync(repoDir, ['config', 'user.email', 'test@example.com'])
    await fs.writeFile(path.join(repoDir, 'README.md'), '# bots\n')
    gitSync(repoDir, ['add', 'README.md'])
    gitSync(repoDir, ['commit', '-m', 'Initial'])
    const realRepoDir = await fs.realpath(repoDir)

    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
    sharedDb.open()
    const eventBus = createEventBus({ sharedDb })
    const queues = createQueuesService({ sharedDb, eventBus, recordDeadLetterErrors: false })

    // Controllable fake AI backend that can hold a turn open so we can verify busy queueing & coalescing!
    const promptsReceived: string[] = []
    let releaseFirstTurn: (() => void) | null = null
    const modelInfo = {
      provider: 'test',
      id: 'model-1',
      name: 'Test Model',
      images: false,
      reasoning: false,
      contextWindow: 128_000,
    }
    const fakeBackend: AiBackend = {
      async listCatalogProviders() {
        return []
      },
      async listAvailableModels() {
        return [modelInfo]
      },
      async listChatModels() {
        return [modelInfo]
      },
      async resolveModel() {
        return modelInfo
      },
      async complete() {
        return { text: '', model: modelInfo }
      },
      async runReadOnlyTask() {
        return { text: '', model: modelInfo }
      },
      async syncSettings() {},
      async createChatSession(_sessionOpts: CreateChatSessionOptions): Promise<AgentChatSessionHandle> {
        const listeners = new Set<(e: AgentChatSessionEvent) => void>()
        const emit = (e: AgentChatSessionEvent) => {
          for (const l of [...listeners]) l(e)
        }
        let streaming = false
        return {
          model: modelInfo,
          reasoningEffort: 'off',
          get isStreaming() {
            return streaming
          },
          subscribe(listener) {
            listeners.add(listener)
            return () => listeners.delete(listener)
          },
          async prepareAttachments() {
            return { images: [], text: '', shown: [] }
          },
          async prompt(text: string) {
            promptsReceived.push(text)
            streaming = true
            try {
              if (promptsReceived.length === 1) {
                await new Promise<void>((resolve) => {
                  releaseFirstTurn = resolve
                })
              }
              emit({ type: 'text', delta: `ACK:${promptsReceived.length}` })
              emit({ type: 'message_end' })
              streaming = false
              emit({ type: 'settled', aborted: false })
            } finally {
              streaming = false
            }
          },
          async steer() {},
          async abort() {
            streaming = false
          },
          async setModel() {
            return modelInfo
          },
          async syncModel() {},
          dispose() {},
        }
      },
      shutdown() {},
    }

    const bots = createBotsApi({
      backend: fakeBackend,
      dataDir: () => dataDir,
      queues,
      eventBus,
      emitEvent: () => undefined,
      communicationGuard: { maxCallsPerHour: 1 }, // Tiny bot-to-bot budget to prove watch wakes don't consume it.
    })
    queues.start()

    closeables.push(() => {
      bots.shutdown()
      queues.shutdown()
      eventBus.dispose()
      sharedDb.close()
    })

    const created = await bots.api.create({ name: 'WatcherBot', about: 'Watches CLI agents' })

    // Start a busy turn on WatcherBot.
    void bots.api.prompt(created.id, 'Please start watching')
    await waitForCondition(() => promptsReceived.length === 1 && releaseFirstTurn !== null)

    // Deliver two watch wakes while WatcherBot is busy -> first queues in bot.inbox, second COALESCES into it!
    const makeWake = (watchId: string, cliAgentId: string, sessionName: string): CliAgentWatchWakeItem => ({
      watchId,
      botId: created.id,
      cliAgentId,
      harnessId: 'claude',
      agentName: 'Claude Code',
      sessionName,
      taskPreview: `Task for ${sessionName}`,
      repoPath: realRepoDir,
      worktreePath: null,
      cwd: realRepoDir,
      branch: 'main',
      until: 'attention',
      outcome: 'completed',
      timedOut: false,
      timeoutSeconds: 3600,
      triggerReason: 'Turn completed',
      status: 'idle',
      lifecycle: 'idle',
      liveActivity: 'done',
      exitCode: null,
      exitReason: null,
      resumable: true,
      recordingEnabled: true,
      messageCount: 2,
      durationMs: 1200,
      firedAt: Date.now(),
      latestTurnCompletion: { eventSeq: 5, turnId: 't1', status: 'done', error: null, at: Date.now() },
      finalAssistantMessage: { messageId: 1, text: `Finished ${sessionName}`, truncated: false, at: Date.now() },
    })

    const out1 = await bots.deliverCliAgentWatchWake(created.id, [makeWake('w-1', 'agent-1', 'Alpha Task')])
    expect(out1.status).toBe('queued')
    const out2 = await bots.deliverCliAgentWatchWake(created.id, [makeWake('w-2', 'agent-2', 'Beta Task')])
    expect(out2.status).toBe('coalesced')

    // Release first turn -> bot drains the single coalesced wake prompt containing BOTH watch IDs!
    releaseFirstTurn!()
    await waitForCondition(() => promptsReceived.length === 2)
    expect(promptsReceived[1]).toContain('w-1')
    expect(promptsReceived[1]).toContain('w-2')
    expect(promptsReceived[1]).toContain('Alpha Task')
    expect(promptsReceived[1]).toContain('Beta Task')

    // Delivering another wake while idle wakes immediately (and ignores tiny bot-to-bot call budget = 1).
    const out3 = await bots.deliverCliAgentWatchWake(created.id, [makeWake('w-3', 'agent-3', 'Gamma Task')])
    expect(out3.status).toBe('delivered')
    await waitForCondition(() => promptsReceived.length === 3)
    expect(promptsReceived[2]).toContain('w-3')

    // Unknown bot drops cleanly.
    const unknownOut = await bots.deliverCliAgentWatchWake('bot-nonexistent', [makeWake('w-4', 'agent-4', 'Ghost')])
    expect(unknownOut.status).toBe('dropped_unknown_bot')

    // Deleting a bot invokes onBotDeleted callback cleanly.
    const deletedBotIds: string[] = []
    const botsWithDeleteHook = createBotsApi({
      backend: fakeBackend,
      dataDir: () => dataDir,
      queues,
      eventBus,
      emitEvent: () => undefined,
      onBotDeleted: (id) => deletedBotIds.push(id),
    })
    closeables.push(() => botsWithDeleteHook.shutdown())
    await botsWithDeleteHook.api.delete(created.id)
    expect(deletedBotIds).toEqual([created.id])
  })

  it('consumes zero bot-to-bot token budget on settled and steered cli-agent-watch wake turns', async () => {
    const dataDir = await makeTempDir('opengit-watch-budget-')
    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
    sharedDb.open()
    const eventBus = createEventBus({ sharedDb })
    const queues = createQueuesService({ sharedDb, eventBus, recordDeadLetterErrors: false })

    const modelInfo = {
      provider: 'test',
      id: 'model-1',
      name: 'Test Model',
      images: false,
      reasoning: false,
      contextWindow: 128_000,
    }

    const sessionToolSets = new Map<string, NonNullable<CreateChatSessionOptions['toolSet']>>()
    let holdSteeredWatchTurn = false
    let releaseWatchTurn: (() => void) | null = null
    const promptLog: Array<{ sessionId: string; text: string }> = []

    const fakeBackend: AiBackend = {
      async listCatalogProviders() {
        return []
      },
      async listAvailableModels() {
        return [modelInfo]
      },
      async listChatModels() {
        return [modelInfo]
      },
      async resolveModel() {
        return modelInfo
      },
      async complete() {
        return { text: '', model: modelInfo }
      },
      async runReadOnlyTask() {
        return { text: '', model: modelInfo }
      },
      async syncSettings() {},
      async createChatSession(sessionOpts: CreateChatSessionOptions): Promise<AgentChatSessionHandle> {
        const sid = sessionOpts.sessionId ?? 'sess'
        if (sessionOpts.toolSet) sessionToolSets.set(sid, sessionOpts.toolSet)
        const listeners = new Set<(e: AgentChatSessionEvent) => void>()
        const emit = (e: AgentChatSessionEvent) => {
          for (const l of [...listeners]) l(e)
        }
        let streaming = false
        return {
          model: modelInfo,
          reasoningEffort: 'off',
          get isStreaming() {
            return streaming
          },
          subscribe(listener) {
            listeners.add(listener)
            return () => listeners.delete(listener)
          },
          async prepareAttachments() {
            return { images: [], text: '', shown: [] }
          },
          async prompt(text: string) {
            promptLog.push({ sessionId: sid, text })
            streaming = true
            try {
              // Emit a large assistant reply (> 200 chars => > 50 estimated tokens, well above maxTokensPerHour: 25).
              emit({ type: 'text', delta: `LONG_WATCH_ACK:${'X'.repeat(400)}` })
              if (holdSteeredWatchTurn) {
                holdSteeredWatchTurn = false
                await new Promise<void>((resolve) => {
                  releaseWatchTurn = resolve
                })
              }
              emit({ type: 'message_end' })
              streaming = false
              emit({ type: 'settled', aborted: false })
            } finally {
              streaming = false
            }
          },
          async steer() {
            emit({ type: 'steer_delivered' })
          },
          async abort() {
            streaming = false
          },
          async setModel() {
            return modelInfo
          },
          async syncModel() {},
          dispose() {},
        }
      },
      shutdown() {},
    }

    // Tight hourly token cap (25 tokens): if a cli-agent-watch wake turn recorded its ~150+ tokens
    // into communicationGuard, the subsequent message_bot call would be refused with token_budget.
    const bots = createBotsApi({
      backend: fakeBackend,
      dataDir: () => dataDir,
      queues,
      eventBus,
      emitEvent: () => undefined,
      communicationGuard: { maxCallsPerHour: 10, maxTokensPerHour: 25 },
    })
    queues.start()

    closeables.push(() => {
      bots.shutdown()
      queues.shutdown()
      eventBus.dispose()
      sharedDb.close()
    })

    const watcher = await bots.api.create({ name: 'Watcher', about: 'Watches agents' })
    const peer = await bots.api.create({ name: 'Peer', about: 'Receives messages' })

    const bigWake = (watchId: string): CliAgentWatchWakeItem => ({
      watchId,
      botId: watcher.id,
      cliAgentId: 'agent-budget',
      harnessId: 'claude',
      agentName: 'Claude Code',
      sessionName: 'Budget Check Session',
      taskPreview: 'A'.repeat(180),
      repoPath: dataDir,
      worktreePath: null,
      cwd: dataDir,
      branch: 'main',
      until: 'attention',
      outcome: 'completed',
      timedOut: false,
      timeoutSeconds: 3600,
      triggerReason: 'Turn completed',
      status: 'idle',
      lifecycle: 'idle',
      liveActivity: 'done',
      exitCode: null,
      exitReason: null,
      resumable: true,
      recordingEnabled: true,
      messageCount: 1,
      durationMs: 500,
      firedAt: Date.now(),
      latestTurnCompletion: null,
      finalAssistantMessage: { messageId: 1, text: 'B'.repeat(300), truncated: false, at: Date.now() },
    })

    // 1. Settle a large watch wake turn (`settled` path).
    const out1 = await bots.deliverCliAgentWatchWake(watcher.id, [bigWake('w-budget-settled')])
    expect(out1.status).toBe('delivered')
    await waitForCondition(() => promptLog.length === 1)

    // 2. Steer a user prompt into an active watch wake turn (`steer_delivered` path).
    holdSteeredWatchTurn = true
    const out2 = await bots.deliverCliAgentWatchWake(watcher.id, [bigWake('w-budget-steered')])
    expect(out2.status).toBe('delivered')
    await waitForCondition(() => promptLog.length === 2 && releaseWatchTurn !== null)

    await bots.api.prompt(watcher.id, 'User steering into watch turn')
    const detailWithQueued = await bots.api.open(watcher.id)
    const queuedId = detailWithQueued.transcript.queued?.[0]?.id
    expect(queuedId).toBeTruthy()
    await bots.api.steerQueued(watcher.id, queuedId!)
    releaseWatchTurn!()
    await new Promise((r) => setTimeout(r, 40))

    // 3. Invoke message_bot from Watcher -> Peer: must succeed because watch wakes consumed ZERO tokens!
    const toolSet = sessionToolSets.get(watcher.id)
    expect(toolSet).toBeDefined()
    const messageBotTool = toolSet!.customTools.find((t) => t.name === 'message_bot')
    expect(messageBotTool).toBeDefined()
    const msgRes = await messageBotTool!.execute({ botId: peer.id, text: 'hi' })
    expect(msgRes.isError).toBeFalsy()
    expect(msgRes.text).toContain('Peer')
  })
})

describe('teardown grace and registration race resilience', () => {
  it('holds during teardownGraceMs on extra events until delayed agent_exited commits, and fires promptly after grace when endedAt stays null', async () => {
    const dataDir = await makeTempDir('opengit-watch-grace-')
    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
    sharedDb.open()
    const eventBus = createEventBus({ sharedDb })
    const queues = createQueuesService({ sharedDb, eventBus, recordDeadLetterErrors: false })
    const cliAgents = createCliAgentsService({ dataDir: () => dataDir, sharedDb, eventBus })
    cliAgents.open()

    const listeners = new Set<(e: { agentId: string; kind: 'updated' | 'exited' }) => void>()
    const emitChange = (agentId: string, kind: 'updated' | 'exited') => {
      for (const l of [...listeners]) l({ agentId, kind })
    }

    const store = sharedDb.get()!
    const makeAgent = (id: string) => {
      store.appendEvents({
        streamId: id,
        kind: CLI_AGENT_STREAM_KIND,
        events: [
          {
            type: 'agent_created',
            payload: {
              harnessId: 'claude',
              repoPath: dataDir,
              worktreePath: null,
              cwd: dataDir,
              branch: 'main',
              task: 'Grace test',
              sessionName: 'Grace Session',
              harnessSessionId: null,
              status: 'working',
              activity: 'Working',
            },
            at: Date.now(),
          },
        ],
      })
    }

    const delayedAgentId = generateUuidV7()
    const persistentAgentId = generateUuidV7()
    makeAgent(delayedAgentId)
    makeAgent(persistentAgentId)

    const liveState = new Map<string, boolean>([
      [delayedAgentId, true],
      [persistentAgentId, true],
    ])

    const fakeRuntime = {
      async getSessionSnapshot(cliAgentId: string) {
        const rec = await cliAgents.cliAgentsApi.get(cliAgentId)
        if (!rec) return null
        const live = liveState.get(cliAgentId) === true && rec.endedAt === null
        return {
          record: rec,
          status: live ? ('working' as const) : ('idle' as const),
          lifecycle: live ? ('working' as const) : ('ended' as const),
          startupState: live ? ('ready' as const) : null,
          pendingTurn: live,
          activity: rec.activity,
          liveActivity: live ? ('working' as const) : null,
          liveDetail: live ? 'Working' : null,
          live,
          hasSeenHook: live,
          latestTurnCompletedSeq: 0,
          resumable: false,
        }
      },
      onSessionChange(listener: (e: { agentId: string; kind: 'updated' | 'exited' }) => void) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    }

    const delivered: CliAgentWatchWakeItem[] = []
    const watches = createCliAgentWatchService({
      sharedDb,
      queues,
      cliAgents,
      runtime: fakeRuntime,
      getBotContext: (botId) => ({ botId, botName: 'Alpha', homeDir: dataDir }),
      deliverWake: async (_botId, items) => {
        delivered.push(...items)
        return { status: 'delivered' }
      },
      coalesceWindowMs: 0,
      teardownGraceMs: 80,
      pruneIntervalMs: 0,
    })
    watches.register()
    queues.start()
    await watches.start()

    closeables.push(() => {
      watches.shutdown()
      queues.shutdown()
      cliAgents.shutdown()
      eventBus.dispose()
      sharedDb.close()
    })

    // Case A: delayed agent_exited arriving during teardownGraceMs (with extra mid-grace event).
    const regA = await watches.registerWatch({
      botId: 'bot-alpha',
      cliAgentId: delayedAgentId,
      until: 'ended',
      timeoutSeconds: 60,
    })
    expect(regA.ok && !regA.matched).toBe(true)

    liveState.set(delayedAgentId, false)
    emitChange(delayedAgentId, 'updated')
    // Fire a second mid-grace event: must NOT prematurely fire before grace elapses or agent_exited commits!
    await new Promise((r) => setTimeout(r, 15))
    emitChange(delayedAgentId, 'updated')
    await new Promise((r) => setTimeout(r, 15))
    expect(delivered).toHaveLength(0)

    // Now commit agent_exited with exitCode=42 and reason='crashed' during the grace window.
    store.appendEvents({
      streamId: delayedAgentId,
      kind: CLI_AGENT_STREAM_KIND,
      events: [{ type: 'agent_exited', payload: { exitCode: 42, reason: 'crashed' }, at: Date.now() }],
    })
    emitChange(delayedAgentId, 'exited')

    await waitForCondition(() => delivered.length === 1)
    expect(delivered[0].cliAgentId).toBe(delayedAgentId)
    expect(delivered[0].exitCode).toBe(42)
    expect(delivered[0].exitReason).toBe('crashed')

    // Case B: persistent !snap.live && endedAt === null must fire once grace elapses (no infinite re-arm loop).
    const regB = await watches.registerWatch({
      botId: 'bot-alpha',
      cliAgentId: persistentAgentId,
      until: 'ended',
      timeoutSeconds: 60,
    })
    expect(regB.ok && !regB.matched).toBe(true)

    liveState.set(persistentAgentId, false)
    emitChange(persistentAgentId, 'updated')
    await waitForCondition(() => delivered.length === 2, 1_500)
    expect(delivered[1].cliAgentId).toBe(persistentAgentId)
    expect(delivered[1].outcome).toBe('ended')
    expect(delivered[1].exitCode).toBeNull()
  })

  it('catches a transition/exit that races with registerWatch async snapshot awaits instead of hanging until timeout', async () => {
    const dataDir = await makeTempDir('opengit-watch-race-')
    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
    sharedDb.open()
    const eventBus = createEventBus({ sharedDb })
    const queues = createQueuesService({ sharedDb, eventBus, recordDeadLetterErrors: false })
    const cliAgents = createCliAgentsService({ dataDir: () => dataDir, sharedDb, eventBus })
    cliAgents.open()

    const listeners = new Set<(e: { agentId: string; kind: 'updated' | 'exited' }) => void>()
    const emitChange = (agentId: string, kind: 'updated' | 'exited') => {
      for (const l of [...listeners]) l({ agentId, kind })
    }

    const store = sharedDb.get()!
    const agentId = generateUuidV7()
    store.appendEvents({
      streamId: agentId,
      kind: CLI_AGENT_STREAM_KIND,
      events: [
        {
          type: 'agent_created',
          payload: {
            harnessId: 'claude',
            repoPath: dataDir,
            worktreePath: null,
            cwd: dataDir,
            branch: 'main',
            task: 'Race test',
            sessionName: 'Race Session',
            harnessSessionId: null,
            status: 'working',
            activity: 'Working',
          },
          at: Date.now(),
        },
      ],
    })

    let isLive = true
    let snapshotCallCount = 0
    const fakeRuntime = {
      async getSessionSnapshot(cliAgentId: string) {
        snapshotCallCount += 1
        const rec = await cliAgents.cliAgentsApi.get(cliAgentId)
        if (!rec) return null
        // On the 2nd getSessionSnapshot call (the one inside registerWatch right before INSERT),
        // simulate the agent exiting BEFORE registerWatch inserts the watch row, while returning
        // the pre-exit snapshot that was read moments earlier!
        if (snapshotCallCount === 2) {
          const preExitSnap = {
            record: rec,
            status: 'working' as const,
            lifecycle: 'working' as const,
            startupState: 'ready' as const,
            pendingTurn: true,
            activity: 'Working',
            liveActivity: 'working' as const,
            liveDetail: 'Working',
            live: true,
            hasSeenHook: true,
            latestTurnCompletedSeq: 0,
            resumable: false,
          }
          // Agent exits and fires onSessionChange BEFORE registerWatch commits its INSERT!
          isLive = false
          store.appendEvents({
            streamId: agentId,
            kind: CLI_AGENT_STREAM_KIND,
            events: [{ type: 'agent_exited', payload: { exitCode: 0, reason: 'raced_exit' }, at: Date.now() }],
          })
          emitChange(agentId, 'exited')
          return preExitSnap
        }
        const live = isLive && rec.endedAt === null
        return {
          record: rec,
          status: live ? ('working' as const) : ('idle' as const),
          lifecycle: live ? ('working' as const) : ('ended' as const),
          startupState: live ? ('ready' as const) : null,
          pendingTurn: live,
          activity: rec.activity,
          liveActivity: live ? ('working' as const) : null,
          liveDetail: live ? 'Working' : null,
          live,
          hasSeenHook: live,
          latestTurnCompletedSeq: 0,
          resumable: false,
        }
      },
      onSessionChange(listener: (e: { agentId: string; kind: 'updated' | 'exited' }) => void) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    }

    const delivered: CliAgentWatchWakeItem[] = []
    const watches = createCliAgentWatchService({
      sharedDb,
      queues,
      cliAgents,
      runtime: fakeRuntime,
      getBotContext: (botId) => ({ botId, botName: 'Alpha', homeDir: dataDir }),
      deliverWake: async (_botId, items) => {
        delivered.push(...items)
        return { status: 'delivered' }
      },
      coalesceWindowMs: 0,
      teardownGraceMs: 0,
      pruneIntervalMs: 0,
    })
    watches.register()
    queues.start()
    await watches.start()

    closeables.push(() => {
      watches.shutdown()
      queues.shutdown()
      cliAgents.shutdown()
      eventBus.dispose()
      sharedDb.close()
    })

    const reg = await watches.registerWatch({
      botId: 'bot-alpha',
      cliAgentId: agentId,
      until: 'turn_complete',
      timeoutSeconds: 3600,
    })
    expect(reg.ok && !reg.matched).toBe(true)

    // Even though agent_exited fired before the watch INSERT committed, post-insert re-evaluation
    // catches it immediately and fires the watch!
    await waitForCondition(() => delivered.length === 1, 1_500)
    expect(delivered[0].cliAgentId).toBe(agentId)
    expect(delivered[0].exitReason).toBe('raced_exit')
    expect(delivered[0].timedOut).toBe(false)
  })
})


describe('text-only wake payload filtering, truncation/redaction, and outcome-specific guidance', () => {
  it('excludes tool_call, tool_result, tool names, command lines, diffs, and mixed recent excerpts from wakes while keeping read_cli_agent_messages unchanged', async () => {
    const h = await setupWatchHarness({ useRealClock: true })
    const launched = await h.runtime.startSession(
      {
        repoPath: h.repoDir,
        worktreePath: h.repoDir,
        template: 'Claude Watch Template',
        task: 'Inspect and fix bug',
      },
      { kind: 'bot', botId: 'bot-alpha' },
    )

    const reg = await h.exec('watch_cli_agent', { cliAgentId: launched.cliAgentId })
    expect((reg.details as { matched: boolean; until: string }).matched).toBe(false)
    expect((reg.details as { until: string }).until).toBe('attention')

    const store = h.sharedDb.get()!
    store.appendEvents({
      streamId: launched.cliAgentId,
      kind: CLI_AGENT_STREAM_KIND,
      events: [
        {
          type: 'agent_user_message',
          payload: { text: 'USER_PROMPT_ONLY_TEXT', turnId: 't1', sourceKey: 'u1' },
          at: h.now(),
        },
        {
          type: 'agent_thinking',
          payload: { text: 'INTERNAL_THINKING_TRACE', turnId: 't1', sourceKey: 'th1' },
          at: h.now(),
        },
        {
          type: 'agent_assistant_message',
          payload: { text: 'Earlier intermediate assistant note.', turnId: 't1', sourceKey: 'a1' },
          at: h.now(),
        },
        {
          type: 'agent_tool_call',
          payload: {
            toolName: 'Bash',
            toolCallId: 'tc-1',
            input: '{"command":"git diff HEAD~1 -- SECRET_CMD_LINE"}',
            turnId: 't1',
            sourceKey: 'tc1',
          },
          at: h.now(),
        },
        {
          type: 'agent_tool_result',
          payload: {
            toolCallId: 'tc-1',
            toolName: 'Bash',
            output: 'diff --git a/app.ts b/app.ts\n-oldLine()\n+newLine()\nINTERNAL_DIFF_OUTPUT',
            isError: false,
            status: 'done',
            turnId: 't1',
            sourceKey: 'tr1',
          },
          at: h.now(),
        },
        {
          type: 'agent_assistant_message',
          payload: {
            text: 'Final summary: fixed the null dereference in app.ts and all unit tests pass.',
            turnId: 't1',
            sourceKey: 'a2',
          },
          at: h.now(),
        },
        // Trailing tool calls after final assistant text must NOT push final assistant text out of the wake!
        {
          type: 'agent_tool_call',
          payload: {
            toolName: 'Read',
            toolCallId: 'tc-2',
            input: '{"path":"src/ignored.ts"}',
            turnId: 't1',
            sourceKey: 'tc2',
          },
          at: h.now(),
        },
        {
          type: 'agent_tool_result',
          payload: {
            toolCallId: 'tc-2',
            toolName: 'Read',
            output: 'FILE_BODY_SHOULD_NOT_APPEAR',
            isError: false,
            status: 'done',
            turnId: 't1',
            sourceKey: 'tr2',
          },
          at: h.now(),
        },
        {
          type: 'agent_turn_completed',
          payload: { turnId: 't1', status: 'done', error: null, sourceKey: 'done1' },
          at: h.now(),
        },
      ],
    })

    // Fire Stop hook (no duplicate assistant text so a2 stays the final assistant message).
    h.cliAgents.handleHookNote(launched.terminalId, {
      status: { activity: 'done', detail: 'Running Bash git status', at: h.now() },
      rawNote: { hook_event_name: 'Stop', assistant_already_emitted: true },
    })

    await waitForCondition(() => h.deliveredWakes.length === 1)
    const wake = h.deliveredWakes[0].items[0]
    expect(wake.outcome).toBe('completed')
    expect(wake.finalAssistantMessage).not.toBeNull()
    expect(wake.finalAssistantMessage?.text).toBe(
      'Final summary: fixed the null dereference in app.ts and all unit tests pass.',
    )
    expect(wake.finalAssistantMessage?.messageId).toBeGreaterThan(0)
    expect(wake.finalAssistantMessage?.truncated).toBe(false)
    expect(wake.latestTurnCompletion).toMatchObject({ status: 'done', error: null })

    // Verify zero internal action leakage in BOTH JSON payload and formatted wake message.
    const serialized = JSON.stringify(wake)
    const formatted = formatCliAgentWatchWakeMessage([wake])
    for (const surface of [serialized, formatted]) {
      expect(surface).not.toContain('tool_call')
      expect(surface).not.toContain('tool_result')
      expect(surface).not.toContain('SECRET_CMD_LINE')
      expect(surface).not.toContain('INTERNAL_DIFF_OUTPUT')
      expect(surface).not.toContain('diff --git')
      expect(surface).not.toContain('FILE_BODY_SHOULD_NOT_APPEAR')
      expect(surface).not.toContain('INTERNAL_THINKING_TRACE')
      expect(surface).not.toContain('USER_PROMPT_ONLY_TEXT')
      expect(surface).not.toContain('Earlier intermediate assistant note')
      expect(surface).not.toContain('Running Bash git status')
      expect(surface).not.toContain('recentMessages')
      expect(surface).not.toContain('Recent messages:')
    }
    expect(formatted).toContain(`message #${wake.finalAssistantMessage!.messageId}`)
    expect(formatted).toContain('truncated: false')
    expect(formatted).toContain('Final summary: fixed the null dereference in app.ts')

    // Verify read_cli_agent_messages STILL returns tool_call and tool_result unchanged!
    const readRes = await h.exec('read_cli_agent_messages', { cliAgentId: launched.cliAgentId })
    expect(readRes.isError).toBeFalsy()
    expect(readRes.text).toContain('SECRET_CMD_LINE')
    expect(readRes.text).toContain('INTERNAL_DIFF_OUTPUT')
  })

  it('bounds final assistant text to 4,000 chars with truncated flag, redacts secrets/ANSI, and renders tailored guidance for all 5 outcomes', () => {
    const longBody = `\x1b[31mBearer supersecrettoken987654321\x1b[0m\n${'X'.repeat(4_500)}`
    const baseWake = (overrides: Partial<CliAgentWatchWakeItem>): CliAgentWatchWakeItem => ({
      watchId: 'w-fmt',
      botId: 'bot-alpha',
      cliAgentId: 'agent-fmt',
      harnessId: 'claude',
      agentName: 'Claude Code',
      sessionName: 'Formatter Test',
      taskPreview: 'Check formatting',
      repoPath: '/repo',
      worktreePath: '/repo.worktrees/feat',
      cwd: '/repo.worktrees/feat',
      branch: 'feat/watch',
      until: 'attention',
      outcome: 'completed',
      timedOut: false,
      timeoutSeconds: 3600,
      triggerReason: 'Turn completed',
      status: 'idle',
      lifecycle: 'idle',
      liveActivity: 'done',
      exitCode: null,
      exitReason: null,
      resumable: true,
      recordingEnabled: true,
      messageCount: 3,
      durationMs: 2500,
      firedAt: 1_766_400_000_000,
      latestTurnCompletion: { eventSeq: 10, turnId: 't1', status: 'done', error: null, at: 1_766_400_000_000 },
      finalAssistantMessage: { messageId: 42, text: longBody, truncated: false, at: 1_766_400_000_000 },
      ...overrides,
    })

    // 1. completed with > 4,000-char assistant text -> truncated + redacted + completed guidance
    const completedText = formatCliAgentWatchWakeMessage([baseWake({ outcome: 'completed' })])
    expect(completedText).toContain('Outcome: `completed`')
    expect(completedText).toContain('message #42, truncated: true')
    expect(completedText).not.toContain('supersecrettoken987654321')
    expect(completedText).not.toContain('\x1b[')
    expect(completedText).toContain('[redacted]')
    expect(completedText).toMatch(/Act on the final assistant text/i)
    expect(completedText.length).toBeLessThanOrEqual(MAX_CLI_AGENT_WATCH_WAKE_CHARS)
    // Extract the assistant body length is bounded at MAX_CLI_AGENT_WATCH_FINAL_ASSISTANT_CHARS (4,000).
    const xMatches = completedText.match(/X+/g) ?? []
    expect(xMatches[0]?.length ?? 0).toBeLessThan(MAX_CLI_AGENT_WATCH_FINAL_ASSISTANT_CHARS)

    // 2. waiting -> approval/input guidance noting send_cli_agent_message cannot answer interactive approval
    const waitingText = formatCliAgentWatchWakeMessage([
      baseWake({
        outcome: 'waiting',
        liveActivity: 'waiting',
        triggerReason: 'Waiting for user approval/input',
        finalAssistantMessage: null,
      }),
    ])
    expect(waitingText).toContain('Outcome: `waiting`')
    expect(waitingText).toMatch(/approval|input/i)
    expect(waitingText).toContain('send_cli_agent_message')
    expect(waitingText).toMatch(/cannot answer interactive approval/i)
    expect(waitingText).toMatch(/close_cli_agent/i)
    expect(waitingText).not.toMatch(/stop_cli_agent/i)

    // 3. failed -> surfaces error + resumability + do not silently retry
    const failedText = formatCliAgentWatchWakeMessage([
      baseWake({
        outcome: 'failed',
        liveActivity: 'failed',
        resumable: true,
        latestTurnCompletion: {
          eventSeq: 11,
          turnId: 't2',
          status: 'failed',
          error: 'API rate limit with token=ghp_1234567890abcdefghijklmnop',
          at: 1_766_400_000_000,
        },
        finalAssistantMessage: null,
      }),
    ])
    expect(failedText).toContain('Outcome: `failed`')
    expect(failedText).toContain('status=failed')
    expect(failedText).not.toContain('ghp_1234567890abcdefghijklmnop')
    expect(failedText).toContain('[redacted]')
    expect(failedText).toMatch(/resumable/i)
    expect(failedText).toMatch(/Do not silently retry/i)

    // 4. ended -> inspect/resume if appropriate
    const endedText = formatCliAgentWatchWakeMessage([
      baseWake({
        outcome: 'ended',
        lifecycle: 'ended',
        liveActivity: null,
        exitCode: 0,
        exitReason: 'stopped',
        finalAssistantMessage: null,
      }),
    ])
    expect(endedText).toContain('Outcome: `ended`')
    expect(endedText).toMatch(/inspect/i)
    expect(endedText).toMatch(/resume_cli_agent/i)

    // 5. timed-out -> timeout hint + still running + re-register watch instead of wait_cli_agent polling
    const timedOutText = formatCliAgentWatchWakeMessage([
      baseWake({
        outcome: 'timed-out',
        timedOut: true,
        timeoutSeconds: 1800,
        lifecycle: 'working',
        status: 'working',
        liveActivity: 'working',
        finalAssistantMessage: null,
      }),
    ])
    expect(timedOutText).toContain('Outcome: `timed-out` (timedOut: true)')
    expect(timedOutText).toContain('Timeout hint:')
    expect(timedOutText).toMatch(/still running/i)
    expect(timedOutText).toContain('watch_cli_agent')
    expect(timedOutText).toContain('wait_cli_agent')

    // All 5 guidance strings are distinct.
    const guidances = new Set([
      formatCliAgentWatchGuidance('waiting'),
      formatCliAgentWatchGuidance('completed'),
      formatCliAgentWatchGuidance('failed'),
      formatCliAgentWatchGuidance('ended'),
      formatCliAgentWatchGuidance('timed-out'),
    ])
    expect(guidances.size).toBe(5)
  })
})

describe('reliable wake delivery under enqueue failure injection', () => {
  it('keeps watch active and retries until wake is durably enqueued when queues.push fails transiently on match and on timeout', async () => {
    const h = await setupWatchHarness({ useRealClock: true, coalesceWindowMs: 0, enqueueRetryBaseMs: 25 })

    // Inject transient failures on queues.push: fail first 2 calls, then succeed.
    const originalPush = h.queues.push.bind(h.queues)
    let remainingFailures = 2
    let pushAttempts = 0
    h.queues.push = ((...args: Parameters<typeof originalPush>) => {
      pushAttempts += 1
      if (remainingFailures > 0) {
        remainingFailures -= 1
        throw new Error('Injected transient queue push failure (SQLITE_BUSY)')
      }
      return originalPush(...args)
    }) as typeof h.queues.push

    // Case 1: Condition match (`attention` -> `waiting`) fails twice, watch stays active, then succeeds on retry!
    const a1 = await h.runtime.startSession(
      {
        repoPath: h.repoDir,
        worktreePath: h.repoDir,
        template: 'Claude Watch Template',
        task: 'Needs permission',
      },
      { kind: 'bot', botId: 'bot-alpha' },
    )
    const reg1 = await h.exec('watch_cli_agent', { cliAgentId: a1.cliAgentId })
    const watchId1 = (reg1.details as { watchId: string }).watchId

    h.cliAgents.handleHookNote(a1.terminalId, {
      status: { activity: 'waiting', detail: 'Needs approval', at: h.now() },
      rawNote: { hook_event_name: 'Notification', notification_type: 'permission_prompt' },
    })

    // Wait briefly after the first attempt: watch must NOT be marked terminal while enqueue is failing!
    await waitForCondition(() => pushAttempts >= 1)
    if (h.deliveredWakes.length === 0) {
      expect(h.watches.getWatch(watchId1)?.status).toBe('active')
    }

    // Automatic retry recovers and delivers the wake exactly once!
    await waitForCondition(() => h.deliveredWakes.length === 1, 3_000)
    expect(pushAttempts).toBe(3)
    expect(h.watches.getWatch(watchId1)?.status).toBe('fired')
    expect(h.deliveredWakes[0].items[0].watchId).toBe(watchId1)
    expect(h.deliveredWakes[0].items[0].outcome).toBe('waiting')

    // Case 2: Timeout enqueue failure leaves watch active, then retry delivers timeout wake!
    remainingFailures = 1
    const a2 = await h.runtime.startSession(
      {
        repoPath: h.repoDir,
        worktreePath: h.repoDir,
        template: 'Claude Watch Template',
        task: 'Slow task',
      },
      { kind: 'bot', botId: 'bot-alpha' },
    )
    const reg2 = await h.watches.registerWatch({
      botId: 'bot-alpha',
      cliAgentId: a2.cliAgentId,
      until: 'attention',
      timeoutSeconds: 1,
      timeoutMs: 30,
    })
    expect(reg2.ok && !reg2.matched).toBe(true)
    const watchId2 = reg2.ok && !reg2.matched ? reg2.watch.id : ''

    await waitForCondition(() => h.deliveredWakes.length === 2, 3_000)
    expect(h.watches.getWatch(watchId2)?.status).toBe('timed-out')
    expect(h.deliveredWakes[1].items[0].watchId).toBe(watchId2)
    expect(h.deliveredWakes[1].items[0].outcome).toBe('timed-out')
    expect(h.deliveredWakes[1].items[0].timedOut).toBe(true)
    expect(h.watches.hasArmedTimeoutTimer()).toBe(false)
  })

  it('preserves active watch across restart if enqueue fails before shutdown and delivers once on recovery', async () => {
    const dataDir = await makeTempDir('opengit-watch-enqueue-fail-restart-')
    const sharedDb1 = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
    sharedDb1.open()
    const bus1 = createEventBus({ sharedDb: sharedDb1 })
    const queues1 = createQueuesService({ sharedDb: sharedDb1, eventBus: bus1, recordDeadLetterErrors: false })
    const cliAgents1 = createCliAgentsService({ dataDir: () => dataDir, sharedDb: sharedDb1, eventBus: bus1 })
    cliAgents1.open()

    const store1 = sharedDb1.get()!
    const agentId = generateUuidV7()
    store1.appendEvents({
      streamId: agentId,
      kind: CLI_AGENT_STREAM_KIND,
      events: [
        {
          type: 'agent_created',
          payload: {
            harnessId: 'claude',
            repoPath: dataDir,
            worktreePath: null,
            cwd: dataDir,
            branch: 'main',
            task: 'Restart after enqueue failure',
            sessionName: 'Enqueue Fail Session',
            harnessSessionId: null,
            status: 'working',
            activity: 'Working',
          },
          at: Date.now(),
        },
      ],
    })

    // Always fail queues1.push in Boot 1.
    queues1.push = (() => {
      throw new Error('Persistent queue write failure in Boot 1')
    }) as typeof queues1.push

    let ended = false
    const listeners1 = new Set<(e: { agentId: string; kind: 'updated' | 'exited' }) => void>()
    const watches1 = createCliAgentWatchService({
      sharedDb: sharedDb1,
      queues: queues1,
      cliAgents: cliAgents1,
      runtime: {
        async getSessionSnapshot(id) {
          const rec = await cliAgents1.cliAgentsApi.get(id)
          if (!rec) return null
          return {
            record: rec,
            status: ended ? 'idle' : 'working',
            lifecycle: ended ? 'ended' : 'working',
            startupState: ended ? null : 'ready',
            pendingTurn: !ended,
            activity: null,
            liveActivity: ended ? null : 'working',
            liveDetail: null,
            live: !ended,
            hasSeenHook: true,
            latestTurnCompletedSeq: 0,
            resumable: false,
          }
        },
        onSessionChange(l) {
          listeners1.add(l)
          return () => listeners1.delete(l)
        },
      },
      getBotContext: (botId) => ({ botId, botName: 'Alpha', homeDir: dataDir }),
      deliverWake: async () => ({ status: 'delivered' }),
      coalesceWindowMs: 0,
      enqueueRetryBaseMs: 5_000,
      pruneIntervalMs: 0,
    })
    watches1.register()
    queues1.start()
    await watches1.start()

    const reg = await watches1.registerWatch({ botId: 'bot-alpha', cliAgentId: agentId, until: 'attention' })
    expect(reg.ok && !reg.matched).toBe(true)
    const watchId = reg.ok && !reg.matched ? reg.watch.id : ''

    // Agent exits while queues1.push fails -> watch MUST remain 'active' in SQLite!
    ended = true
    store1.appendEvents({
      streamId: agentId,
      kind: CLI_AGENT_STREAM_KIND,
      events: [{ type: 'agent_exited', payload: { exitCode: 0, reason: 'done' }, at: Date.now() }],
    })
    for (const l of [...listeners1]) l({ agentId, kind: 'exited' })
    await new Promise((r) => setTimeout(r, 40))
    expect(watches1.getWatch(watchId)?.status).toBe('active')

    // Shut down Boot 1 cleanly.
    watches1.shutdown()
    queues1.shutdown()
    cliAgents1.shutdown()
    bus1.dispose()
    sharedDb1.close()

    // Boot 2 with healthy queues -> startup reconciliation delivers the wake once and marks watch 'fired'!
    const sharedDb2 = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
    sharedDb2.open()
    const bus2 = createEventBus({ sharedDb: sharedDb2 })
    const queues2 = createQueuesService({ sharedDb: sharedDb2, eventBus: bus2, recordDeadLetterErrors: false })
    const cliAgents2 = createCliAgentsService({ dataDir: () => dataDir, sharedDb: sharedDb2, eventBus: bus2 })
    cliAgents2.open()
    const delivered2: CliAgentWatchWakeItem[] = []
    const watches2 = createCliAgentWatchService({
      sharedDb: sharedDb2,
      queues: queues2,
      cliAgents: cliAgents2,
      runtime: {
        async getSessionSnapshot(id) {
          const rec = await cliAgents2.cliAgentsApi.get(id)
          if (!rec) return null
          return {
            record: rec,
            status: 'idle',
            lifecycle: 'ended',
            startupState: null,
            pendingTurn: false,
            activity: null,
            liveActivity: null,
            liveDetail: null,
            live: false,
            hasSeenHook: false,
            latestTurnCompletedSeq: 0,
            resumable: false,
          }
        },
        onSessionChange: () => () => undefined,
      },
      getBotContext: (botId) => ({ botId, botName: 'Alpha', homeDir: dataDir }),
      deliverWake: async (_botId, items) => {
        delivered2.push(...items)
        return { status: 'delivered' }
      },
      coalesceWindowMs: 0,
      pruneIntervalMs: 0,
    })
    closeables.push(() => {
      watches2.shutdown()
      queues2.shutdown()
      cliAgents2.shutdown()
      bus2.dispose()
      sharedDb2.close()
    })
    watches2.register()
    queues2.start()
    await watches2.start()

    await waitForCondition(() => delivered2.length === 1, 2_000)
    expect(delivered2[0].watchId).toBe(watchId)
    expect(delivered2[0].outcome).toBe('ended')
    expect(watches2.getWatch(watchId)?.status).toBe('fired')
  })

  it('satisfies waiting and attention watches when Antigravity PTY emits Grant requested permission? and clears on PostToolUse (issue #237)', async () => {
    const h = await setupWatchHarness()
    const started = await h.runtime.startSession(
      {
        repoPath: h.repoDir,
        worktreePath: h.repoDir,
        template: 'Antigravity Watch Template',
        task: 'Update steps with approval',
      },
      { kind: 'bot', botId: 'bot-alpha' },
    )
    h.cliAgents.handleHookNote(started.terminalId, {
      status: { activity: 'working', detail: 'update_steps', at: Date.now() },
      agentName: 'Antigravity CLI',
      sessionId: 'agy-watch-conv-1',
      rawNote: { hookEventName: 'PreToolUse', conversationId: 'agy-watch-conv-1', toolCall: { name: 'update_steps', args: {} } },
    })

    // 1. Register `until: 'attention'` watch -> fires on PTY approval prompt!
    const wAttention = await h.watches.registerWatch({
      botId: 'bot-alpha',
      cliAgentId: started.cliAgentId,
      until: 'attention',
    })
    expect(wAttention.ok).toBe(true)
    if (!wAttention.ok || wAttention.matched) throw new Error('Expected active attention watch')
    expect(wAttention.watch.id).toBeTruthy()

    h.cliAgents.terminalHooks.handleTerminalData?.(
      started.terminalId,
      'Grant requested permission?\r\n  tool:update_steps\r\n❯ Allow once\r\n  Deny\r\n',
    )

    await waitForCondition(() => h.deliveredWakes.length >= 1, 3_000)
    const attentionWake = h.deliveredWakes[0]?.items[0]
    expect(attentionWake).toMatchObject({
      cliAgentId: started.cliAgentId,
      until: 'attention',
      outcome: 'waiting',
    })
    expect(h.watches.getWatch(wAttention.watch.id)?.lastObservedActivity).toBe('Needs your permission: tool:update_steps')

    // 2. PostToolUse clears waiting cleanly so a new `until: 'waiting'` watch does NOT immediately match!
    h.cliAgents.handleHookNote(started.terminalId, {
      agentName: 'Antigravity CLI',
      sessionId: 'agy-watch-conv-1',
      rawNote: { hookEventName: 'PostToolUse', conversationId: 'agy-watch-conv-1', toolCall: { name: 'update_steps', args: {} } },
    })
    const wWaiting = await h.watches.registerWatch({
      botId: 'bot-alpha',
      cliAgentId: started.cliAgentId,
      until: 'waiting',
    })
    expect(wWaiting.ok).toBe(true)
    if (!wWaiting.ok || wWaiting.matched) throw new Error('Expected active post-clear waiting watch')
    expect(wWaiting.watch.id).toBeTruthy()
    expect(wWaiting.snapshot.activity).toBe('update_steps')

    // 3. A second approval prompt fires the `until: 'waiting'` watch!
    h.cliAgents.terminalHooks.handleTerminalData?.(
      started.terminalId,
      'Grant requested permission?\r\n  tool:run_command\r\n❯ Allow once\r\n  Deny\r\n',
    )
    await waitForCondition(() => h.deliveredWakes.length >= 2, 3_000)
    const waitingWake = h.deliveredWakes[1]?.items[0]
    expect(waitingWake).toMatchObject({
      cliAgentId: started.cliAgentId,
      until: 'waiting',
      outcome: 'waiting',
    })
    expect(h.watches.getWatch(wWaiting.watch.id)?.lastObservedActivity).toBe('Needs your permission: tool:run_command')
  })
})
