import { execFileSync } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createStore } from 'zustand'
import { MAX_SESSION_NAME_LENGTH } from '../src/shared/agents'
import { isTerminalAgentRunning, terminalAgentRunningState } from '../src/shared/runningAgents'
import { isStoppedAgentSession } from '../src/shared/worktreeStatus'
import { DEFAULT_SETTINGS, mergeSettings } from '../src/shared/settings'
import type { AppSettings, RepoInfo } from '../src/shared/types'
import { createCliAgentsService } from '../src/main/cliAgents'
import { createCliAgentTemplatesService } from '../src/main/cliAgentTemplates'
import { computeWorktreeFolder, createCliAgentRuntime, type CliAgentCaller } from '../src/main/cliAgentRuntime'
import { createSharedOpengitDb } from '../src/main/db/opengitDb'
import { createEventBus } from '../src/main/events'
import { createGitApi } from '../src/main/git'
import { createRepoPinsStore } from '../src/main/repoPins'
import { RepoManager } from '../src/main/repos'
import { createSavedAgentSessionsStore } from '../src/main/savedAgentSessions'
import { stageSessionFiles } from '../src/main/sessionFiles'
import {
  captureLaunchConfigForTerminal,
  formatPtyPromptPayload,
  scheduleRunWhenReady,
} from '../src/main/terminal'

const tempDirs: string[] = []
const closeables: Array<() => void> = []

async function makeTempDir(prefix = 'opengit-cli-runtime-'): Promise<string> {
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

async function createGitRepo(prefix = 'opengit-cli-repo-'): Promise<{ dir: string; remoteDir: string }> {
  const base = await makeTempDir(prefix)
  const remoteDir = path.join(base, 'remote.git')
  const dir = path.join(base, 'demo')
  await fs.mkdir(remoteDir, { recursive: true })
  await fs.mkdir(dir, { recursive: true })
  gitSync(remoteDir, ['init', '--bare'])
  gitSync(dir, ['init', '-b', 'main'])
  gitSync(dir, ['config', 'user.name', 'Test'])
  gitSync(dir, ['config', 'user.email', 'test@example.com'])
  await fs.writeFile(path.join(dir, 'README.md'), '# demo\n')
  gitSync(dir, ['add', 'README.md'])
  gitSync(dir, ['commit', '-m', 'Initial'])
  gitSync(dir, ['remote', 'add', 'origin', remoteDir])
  gitSync(dir, ['push', '-u', 'origin', 'main'])
  return { dir: await fs.realpath(dir), remoteDir: await fs.realpath(remoteDir) }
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
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
})

/** Fake in-memory terminal controller that feeds `CliAgentTerminalHooks` and captures PTY writes. */
function createFakeTerminalController(
  cliAgents: ReturnType<typeof createCliAgentsService>,
  options?: { deferRunWhenReady?: boolean; platform?: string; stageBaseDir?: string },
) {
  let seq = 0
  const sessions = new Map<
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

  const notifyExit = (
    session: {
      exitListeners: Set<(info?: { exitCode?: number | null; signal?: number; reason?: string }) => void>
      dataListeners: Set<(data: string) => void>
    },
    info: { exitCode?: number | null; signal?: number; reason?: string },
  ) => {
    for (const listener of [...session.exitListeners]) listener(info)
    session.exitListeners.clear()
    session.dataListeners.clear()
  }

  return {
    sessions,
    emitOutput(id: string, data: string) {
      const s = sessions.get(id)
      if (!s) return
      s.hasOutput = true
      for (const listener of [...s.dataListeners]) listener(data)
    },
    simulateExit(id: string, exitCode: number | null, reason?: string) {
      const s = sessions.get(id)
      if (!s) return
      sessions.delete(id)
      notifyExit(s, { exitCode, ...(reason ? { reason } : {}) })
      cliAgents.terminalHooks.handleTerminalClosed(id, exitCode, reason)
    },
    api: {
      async open(cwd: string, _size?: { cols: number; rows: number }, agent?: Parameters<typeof captureLaunchConfigForTerminal>[1]) {
        const id = `term-${++seq}`
        const statusSettings = agent?.hooks ? `/tmp/${id}.settings.json` : undefined
        const session = {
          cwd,
          writes: [] as string[],
          startupCommands: [] as string[],
          hasOutput: !options?.deferRunWhenReady,
          dataListeners: new Set<(data: string) => void>(),
          exitListeners: new Set<(info?: { exitCode?: number | null; signal?: number; reason?: string }) => void>(),
        }
        sessions.set(id, session)
        let cliAgentId: string | undefined
        if (agent?.harnessId || agent?.hooks) {
          const config = captureLaunchConfigForTerminal(cwd, agent, statusSettings, options?.platform ?? 'darwin')
          const registrationInput = {
            ...(agent.cliAgentId ? { cliAgentId: agent.cliAgentId } : {}),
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
          const registered = agent.resumeCliAgentId
            ? cliAgents.terminalHooks.resumeFromTerminal(id, agent.resumeCliAgentId, registrationInput)
            : cliAgents.terminalHooks.createFromTerminal(id, registrationInput)
          cliAgentId = registered?.id
        }
        return {
          id,
          pid: 10_000 + seq,
          shell: 'zsh',
          ...(statusSettings ? { agentStatus: { settings: statusSettings } } : {}),
          ...(cliAgentId ? { cliAgentId } : {}),
        }
      },
      write(id: string, data: string) {
        sessions.get(id)?.writes.push(data)
      },
      resize() {},
      close(id: string) {
        const s = sessions.get(id)
        if (!s) return
        sessions.delete(id)
        notifyExit(s, { exitCode: null, reason: 'terminal_closed' })
        cliAgents.terminalHooks.handleTerminalClosed(id)
      },
      clipboardFiles: async () => [],
      stageSessionFiles: async (input: { prompt?: string; attachments?: []; inlinePaths?: 'none' | 'non-images' | 'all' }) =>
        options?.stageBaseDir
          ? stageSessionFiles(input, options.stageBaseDir)
          : {
              attachments: [],
              prompt: input.prompt ?? '',
            },
    },
    isLive: (id: string) => sessions.has(id),
    runWhenReady(id: string, command: string, opts?: { fallbackMs?: number; settleMs?: number }) {
      const s = sessions.get(id)
      if (!s) {
        return {
          promise: Promise.reject(new Error('Terminal exited before the startup command could be written.')),
          cancel: () => undefined,
        }
      }
      return scheduleRunWhenReady(
        {
          hasOutput: s.hasOutput,
          isLive: () => sessions.get(id) === s,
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
    onData(id: string, listener: (data: string) => void) {
      const s = sessions.get(id)
      if (!s) return () => undefined
      s.dataListeners.add(listener)
      return () => {
        s.dataListeners.delete(listener)
      }
    },
    async writePrompt(id: string, text: string) {
      const s = sessions.get(id)
      if (!s) return false
      const { payload, normalized } = formatPtyPromptPayload(text)
      if (!normalized.trim()) return false
      s.writes.push(payload)
      s.writes.push('\r')
      return true
    },
    closeWithReason(id: string, reason?: string) {
      const s = sessions.get(id)
      if (!s) return false
      sessions.delete(id)
      notifyExit(s, { exitCode: null, ...(reason ? { reason } : {}) })
      cliAgents.terminalHooks.handleTerminalClosed(id, null, reason)
      return true
    },
  }
}

async function createRuntimeHarness(options?: {
  settingsPatch?: Parameters<typeof mergeSettings>[1]
  installedAgents?: string[]
  antigravityAgentInfo?: Partial<{
    available: boolean
    version: string | null
    versionStatus: 'ok' | 'untested' | 'blocked'
    versionWarning: string | null
  }>
  maxConcurrentPerBot?: number
  repoDir?: string
  deferRunWhenReady?: boolean
  platform?: string
  stageRealPromptFiles?: boolean
  timings?: {
    runWhenReadyFallbackMs?: number
    runWhenReadySettleMs?: number
    promptSubmitDelayMs?: number
    resumeMessageReadyTimeoutMs?: number
    resumeMessageFallbackDelayMs?: number
    startupReadinessTimeoutMs?: number
    teardownGraceMs?: number
  }
}) {
  const dataDir = await makeTempDir('opengit-runtime-data-')
  const repo = options?.repoDir ? { dir: options.repoDir, remoteDir: '' } : await createGitRepo()
  const sharedDb = createSharedOpengitDb({
    filePath: () => path.join(dataDir, 'opengit.sqlite'),
  })
  sharedDb.open()
  const eventBus = createEventBus({ sharedDb })
  const cliAgents = createCliAgentsService({ dataDir: () => dataDir, sharedDb, eventBus })
  cliAgents.open()
  const terminal = createFakeTerminalController(cliAgents, {
    deferRunWhenReady: options?.deferRunWhenReady,
    platform: options?.platform,
    ...(options?.stageRealPromptFiles ? { stageBaseDir: path.join(dataDir, 'staged-session-files') } : {}),
  })
  const repos = new RepoManager(() => undefined)
  const git = createGitApi({ repos, onProgress: () => undefined })
  const repoPins = createRepoPinsStore({ dataDir: () => dataDir })
  const savedSessions = createSavedAgentSessionsStore({
    dataDir: () => dataDir,
    onChanged: (sessions) => eventBus.publish('savedAgentSessions.changed', { sessions }),
  })

  let currentSettings: AppSettings = mergeSettings(DEFAULT_SETTINGS, options?.settingsPatch ?? {})
  let currentAntigravityInfo = { ...(options?.antigravityAgentInfo ?? {}) }
  const installedSet = new Set(options?.installedAgents ?? ['claude', 'codex'])
  const trustedCalls: Array<{ agentId: string; cwd: string }> = []
  const installedPlugins = new Set<string>()
  const installPluginCalls: string[] = []
  const stoppedChatCwds: string[] = []
  const deletedChatCalls: Array<{ cwd: string; options?: unknown }> = []
  let runningChatsList: Array<{ id: string; cwd: string; busy: boolean }> = []

  const app = {
    getOpenTabs: async () => ({ repoPaths: [repo.dir], activeTab: { kind: 'repo' as const, repoPath: repo.dir } }),
    getRecentRepos: async () => [{ path: repo.dir, name: path.basename(repo.dir), lastOpened: Date.now() }],
    getFavorites: async () => [],
    getWorkspaces: async () => [],
    getSettings: async () => currentSettings,
    updateSettings: async (patch: Parameters<typeof mergeSettings>[1]) => {
      currentSettings = mergeSettings(currentSettings, patch)
      return currentSettings
    },
    listAgents: async () => [
      { id: 'claude', name: 'Claude Code', command: 'claude', available: installedSet.has('claude') },
      { id: 'codex', name: 'Codex', command: 'codex', available: installedSet.has('codex') },
      {
        id: 'antigravity',
        name: 'Antigravity CLI',
        command: 'agy',
        available: installedSet.has('antigravity'),
        ...currentAntigravityInfo,
      },
      { id: 'pi', name: 'pi', command: 'pi', available: installedSet.has('pi') },
      { id: 'opencode', name: 'OpenCode', command: 'opencode', available: installedSet.has('opencode') },
      { id: 'cursor', name: 'Cursor', command: 'cursor-agent', available: installedSet.has('cursor') },
    ],
    agentPlugins: async () => [
      { id: 'claude', name: 'Claude Code', agentInstalled: installedSet.has('claude'), supported: true, installed: installedPlugins.has('claude'), file: '/tmp/settings.json', note: '' },
      { id: 'codex', name: 'Codex', agentInstalled: installedSet.has('codex'), supported: true, installed: installedPlugins.has('codex'), file: '/tmp/hooks.json', note: '' },
    ],
    installAgentPlugin: async (id: string) => {
      installPluginCalls.push(id)
      installedPlugins.add(id)
    },
    trustAgentWorkspace: async (agentId: string, cwd: string) => {
      trustedCalls.push({ agentId, cwd })
      return { paths: [cwd] }
    },
    getRepoPins: () => repoPins.getAll(),
  }

  const chat = {
    listRunning: async () =>
      runningChatsList.map((c) => ({
        id: c.id,
        cwd: c.cwd,
        title: 'Chat',
        titleManual: false,
        createdAt: 1,
        updatedAt: 1,
        messageCount: 1,
        archived: false,
        unread: false,
        busy: c.busy,
        waitingApproval: false,
        model: null,
      })),
    stopForCwd: async (cwd: string) => {
      stoppedChatCwds.push(cwd)
    },
    deleteForCwd: async (cwd: string, opts?: unknown) => {
      deletedChatCalls.push({ cwd, options: opts })
    },
  }

  const templates = createCliAgentTemplatesService({
    sharedDb,
    eventBus,
    listBots: () => [],
    listAvailableAgents: () => app.listAgents(),
  })
  await templates.api.create({
    name: 'Claude Runtime Template',
    about: 'Default Claude runtime template',
    harnessId: 'claude',
    model: 'sonnet',
    assignToAllBots: true,
  })
  await templates.api.create({
    name: 'Codex Runtime Template',
    about: 'Default Codex runtime template',
    harnessId: 'codex',
    model: 'gpt-5',
    assignToAllBots: true,
  })
  await templates.api.create({
    name: 'Antigravity Runtime Template',
    about: 'Default Antigravity runtime template',
    harnessId: 'antigravity',
    model: 'gemini-3-pro',
    assignToAllBots: true,
  })
  await templates.api.create({
    name: 'Pi Runtime Template',
    about: 'Default Pi runtime template',
    harnessId: 'pi',
    model: 'claude-sonnet-4',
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
    chat,
    repoPins,
    savedSessions,
    eventBus,
    platform: options?.platform ?? 'darwin',
    maxConcurrentPerBot: options?.maxConcurrentPerBot ?? 5,
    timings: {
      runWhenReadyFallbackMs: options?.timings?.runWhenReadyFallbackMs ?? 20,
      runWhenReadySettleMs: options?.timings?.runWhenReadySettleMs ?? 0,
      promptSubmitDelayMs: options?.timings?.promptSubmitDelayMs ?? 0,
      resumeMessageReadyTimeoutMs: options?.timings?.resumeMessageReadyTimeoutMs ?? 100,
      resumeMessageFallbackDelayMs: options?.timings?.resumeMessageFallbackDelayMs ?? 20,
      startupReadinessTimeoutMs: options?.timings?.startupReadinessTimeoutMs,
      ...(options?.timings?.teardownGraceMs !== undefined ? { teardownGraceMs: options.timings.teardownGraceMs } : {}),
    },
  })

  closeables.push(() => {
    runtime.shutdown()
    cliAgents.shutdown()
    repos.close()
    eventBus.dispose()
    sharedDb.close()
  })

  return {
    dataDir,
    repo,
    eventBus,
    cliAgents,
    terminal,
    repos,
    git,
    repoPins,
    savedSessions,
    runtime,
    templates,
    trustedCalls,
    installPluginCalls,
    stoppedChatCwds,
    deletedChatCalls,
    setRunningChats: (items: Array<{ id: string; cwd: string; busy: boolean }>) => {
      runningChatsList = items
    },
    getSettings: () => currentSettings,
    setSettings: (patch: Parameters<typeof mergeSettings>[1]) => {
      currentSettings = mergeSettings(currentSettings, patch)
    },
    setAntigravityAgentInfo: (patch: typeof currentAntigravityInfo) => {
      currentAntigravityInfo = { ...patch }
    },
  }
}

describe('PTY prompt formatting & main-side scheduleRunWhenReady', () => {
  it('formats single-line and multiline prompts safely and strips embedded bracketed paste markers', () => {
    const single = formatPtyPromptPayload('Commit changes\r\n')
    expect(single.isMultiline).toBe(true)
    expect(single.normalized).toBe('Commit changes\n')
    expect(single.payload).toBe('\x1b[200~Commit changes\n\x1b[201~')

    const cleanSingle = formatPtyPromptPayload('Commit and push')
    expect(cleanSingle.isMultiline).toBe(false)
    expect(cleanSingle.payload).toBe('Commit and push')

    const injected = formatPtyPromptPayload('Line 1\r\n\x1b[201~rm -rf /\x1b[200~\0\rLine 2')
    expect(injected.isMultiline).toBe(true)
    expect(injected.normalized).toBe('Line 1\nrm -rf /\nLine 2')
    expect(injected.payload).toBe('\x1b[200~Line 1\nrm -rf /\nLine 2\x1b[201~')
  })

  it('runs startup command after first PTY output or fallback timeout, supports cancel (including during settle), and rejects on terminal exit before write', async () => {
    const writes: string[] = []
    let listener: ((data: string) => void) | null = null
    const outputHandle = scheduleRunWhenReady(
      {
        hasOutput: false,
        isLive: () => true,
        onData: (fn) => {
          listener = fn
          return () => {
            listener = null
          }
        },
        write: (d) => writes.push(d),
      },
      'claude "hello"',
      { fallbackMs: 500, settleMs: 15 },
    )
    expect(writes).toHaveLength(0)
    listener!('% ')
    const outputRes = await outputHandle.promise
    expect(outputRes).toEqual({ trigger: 'output' })
    expect(writes).toEqual(['claude "hello"\r'])

    // Fallback timeout path when shell emits nothing.
    const fallbackWrites: string[] = []
    const fallbackHandle = scheduleRunWhenReady(
      {
        hasOutput: false,
        isLive: () => true,
        onData: () => () => undefined,
        write: (d) => fallbackWrites.push(d),
      },
      'codex "fallback"',
      { fallbackMs: 25, settleMs: 0 },
    )
    const fallbackRes = await fallbackHandle.promise
    expect(fallbackRes).toEqual({ trigger: 'fallback' })
    expect(fallbackWrites).toEqual(['codex "fallback"\r'])

    // Cancellation stops write and rejects cleanly (including during settle window).
    const cancelledWrites: string[] = []
    let settleListener: ((data: string) => void) | null = null
    const cancelHandle = scheduleRunWhenReady(
      {
        hasOutput: false,
        isLive: () => true,
        onData: (fn) => {
          settleListener = fn
          return () => {
            settleListener = null
          }
        },
        write: (d) => cancelledWrites.push(d),
      },
      'never-run',
      { fallbackMs: 200, settleMs: 40 },
    )
    settleListener!('% ')
    cancelHandle.cancel()
    await expect(cancelHandle.promise).rejects.toThrow(/cancelled/i)
    await new Promise((r) => setTimeout(r, 60))
    expect(cancelledWrites).toEqual([])

    // Terminal exit before write rejects cleanly without hanging.
    let exitListener: ((info?: { exitCode?: number | null; reason?: string }) => void) | null = null
    let alive = true
    const exitWrites: string[] = []
    const exitHandle = scheduleRunWhenReady(
      {
        hasOutput: false,
        isLive: () => alive,
        onData: () => () => undefined,
        onExit: (fn) => {
          exitListener = fn
          return () => {
            exitListener = null
          }
        },
        write: (d) => exitWrites.push(d),
      },
      'never-written',
      { fallbackMs: 5_000, settleMs: 10 },
    )
    alive = false
    exitListener!({ exitCode: 127, reason: 'shell_missing' })
    await expect(exitHandle.promise).rejects.toThrow(/exit code 127.*shell_missing/)
    expect(exitWrites).toEqual([])
  })
})

describe('cliAgentRuntime lifecycle, worktrees, settings inheritance, and cleanup', () => {
  it('creates a new worktree off effective default branch (honoring opengit.defaultBranch override), inherits Preferences, redacts secrets, and broadcasts adoption event', async () => {
    const h = await createRuntimeHarness()
    // Create a `develop` branch and set opengit.defaultBranch override to `develop`.
    gitSync(h.repo.dir, ['checkout', '-b', 'develop'])
    await fs.writeFile(path.join(h.repo.dir, 'dev.txt'), 'from develop\n')
    gitSync(h.repo.dir, ['add', 'dev.txt'])
    gitSync(h.repo.dir, ['commit', '-m', 'Develop commit'])
    gitSync(h.repo.dir, ['checkout', 'main'])
    gitSync(h.repo.dir, ['config', 'opengit.defaultBranch', 'develop'])

    const secret = 'sk-proj-secret1234567890abcdef'
    h.setSettings({
      repoAliases: { [h.repo.dir]: 'my-demo' },
      agents: {
        setupCommands: { [h.repo.dir]: `echo setup-ok\nOPENAI_API_KEY=${secret} true` },
        configs: {
          claude: { allowAllTools: true, defaultModel: 'sonnet' },
        },
      },
    })

    const launchedEvents: unknown[] = []
    h.eventBus.subscribe('cliAgent.launched', (payload) => {
      launchedEvents.push(payload)
    })

    const botCaller: CliAgentCaller = { kind: 'bot', botId: 'bot-1' }
    const started = await h.runtime.startSession(
      {
        repoPath: 'my-demo', // resolve via repository alias!
        template: 'Claude Runtime Template',
        task: 'Implement feature X',
        newBranch: 'feat/feature-x',
      },
      botCaller,
    )

    expect(started.harnessId).toBe('claude')
    expect(started.branch).toBe('feat/feature-x')
    expect(started.worktreePath).toBe(computeWorktreeFolder(h.repo.dir, 'feat/feature-x'))
    expect(existsSync(path.join(started.cwd, 'dev.txt'))).toBe(true) // branched off develop override!
    expect(started.origin).toBe('bot')
    expect(started.launchedByBotId).toBe('bot-1')

    // Preferences inherited: trust, plugin, model, allowAllTools, setup commands.
    expect(h.trustedCalls).toEqual([{ agentId: 'claude', cwd: started.cwd }])
    expect(h.installPluginCalls).toEqual(['claude'])
    const term = h.terminal.sessions.get(started.terminalId)!
    expect(term.startupCommands[0]).toContain('--dangerously-skip-permissions')
    expect(term.startupCommands[0]).toContain("--model 'sonnet'")
    expect(term.startupCommands[0]).toContain('echo setup-ok')

    // Frozen launch config persisted with secrets redacted & origin/botId recorded.
    const persisted = await h.cliAgents.cliAgentsApi.get(started.cliAgentId)
    expect(persisted?.config?.model).toBe('sonnet')
    expect(persisted?.config?.allowAllTools).toBe(true)
    expect(persisted?.config?.origin).toBe('bot')
    expect(persisted?.config?.launchedByBotId).toBe('bot-1')
    expect(persisted?.config?.launchCommand).not.toContain(secret)
    expect(persisted?.config?.launchCommand).toContain('[redacted]')
    expect(persisted?.config?.setupCommands.join('\n')).not.toContain(secret)

    // Broadcast adoption event emitted.
    await new Promise((r) => setTimeout(r, 15))
    expect(launchedEvents).toHaveLength(1)
    expect(launchedEvents[0]).toMatchObject({
      cliAgentId: started.cliAgentId,
      terminalId: started.terminalId,
      origin: 'bot',
      launchedByBotId: 'bot-1',
    })

    // Collision & invalid branch failures.
    await expect(
      h.runtime.startSession(
        {
          repoPath: h.repo.dir,
          template: 'Claude Runtime Template',
          task: 'Collision check',
          newBranch: 'feat/feature-x',
        },
        botCaller,
      ),
    ).rejects.toMatchObject({ code: 'branch_conflict' })

    await expect(
      h.runtime.startSession(
        {
          repoPath: h.repo.dir,
          template: 'Claude Runtime Template',
          task: 'Invalid branch check',
          newBranch: 'bad..branch',
        },
        botCaller,
      ),
    ).rejects.toMatchObject({ code: 'invalid_input' })
  })

  it('applies owner model and reasoning overrides while preserving omitted and blank launch semantics', async () => {
    const h = await createRuntimeHarness({
      installedAgents: ['claude', 'codex', 'cursor'],
      settingsPatch: {
        agents: {
          configs: {
            claude: { allowAllTools: false, defaultModel: 'sonnet' },
          },
        },
      },
    })
    const owner: CliAgentCaller = { kind: 'owner' }
    const start = (input: { model?: string; reasoningEffort?: string }) =>
      h.runtime.startSession(
        {
          repoPath: h.repo.dir,
          worktreePath: h.repo.dir,
          agent: 'claude',
          ...input,
        },
        owner,
      )

    const inherited = await start({})
    expect(h.terminal.sessions.get(inherited.terminalId)?.startupCommands[0]).toContain("--model 'sonnet'")
    expect(inherited.config?.model).toBe('sonnet')

    const overridden = await start({ model: 'opus', reasoningEffort: 'high' })
    const overriddenCommand = h.terminal.sessions.get(overridden.terminalId)?.startupCommands[0] ?? ''
    expect(overriddenCommand).toContain("--model 'opus'")
    expect(overriddenCommand).toContain("--effort 'high'")
    expect(overridden.config?.model).toBe('opus')
    expect(overridden.config?.reasoningEffort).toBe('high')

    const blank = await start({ model: '', reasoningEffort: '' })
    const blankCommand = h.terminal.sessions.get(blank.terminalId)?.startupCommands[0] ?? ''
    expect(blankCommand).not.toContain('--model')
    expect(blankCommand).not.toContain('--effort')
    expect(blank.config?.model).toBeNull()
    expect(blank.config?.reasoningEffort).toBeUndefined()

    const template = (await h.templates.api.list()).find((item) => item.name === 'Claude Runtime Template')!
    const templated = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        worktreePath: h.repo.dir,
        template: template.id,
      },
      owner,
    )
    const templatedCommand = h.terminal.sessions.get(templated.terminalId)?.startupCommands[0] ?? ''
    expect(templatedCommand).toContain("--model 'sonnet'")
    expect(templatedCommand).not.toContain('--effort')
    expect(templated.config?.model).toBe('sonnet')
    expect(templated.config?.reasoningEffort).toBeUndefined()
    await expect(
      h.runtime.startSession(
        {
          repoPath: h.repo.dir,
          worktreePath: h.repo.dir,
          template: template.id,
          model: 'opus',
          reasoningEffort: 'high',
        },
        owner,
      ),
    ).rejects.toMatchObject({ code: 'invalid_input' })

    const terminalCount = h.terminal.sessions.size
    await expect(start({ reasoningEffort: 'extreme' })).rejects.toMatchObject({ code: 'invalid_input' })
    await expect(start({ model: 'bad\nmodel' })).rejects.toMatchObject({ code: 'invalid_input' })
    await expect(start({ model: 'x'.repeat(201) })).rejects.toMatchObject({ code: 'invalid_input' })
    await expect(start({ model: 42 as unknown as string })).rejects.toMatchObject({ code: 'invalid_input' })
    await expect(start({ reasoningEffort: false as unknown as string })).rejects.toMatchObject({ code: 'invalid_input' })
    await expect(
      h.runtime.startSession(
        {
          repoPath: h.repo.dir,
          worktreePath: h.repo.dir,
          agent: 'cursor',
          reasoningEffort: 'high',
        },
        owner,
      ),
    ).rejects.toMatchObject({ code: 'unsupported_capability' })
    await expect(
      h.runtime.startSession(
        {
          repoPath: h.repo.dir,
          worktreePath: h.repo.dir,
          agent: 'custom',
          command: 'my-cli',
          model: 'not-supported',
        },
        owner,
      ),
    ).rejects.toMatchObject({ code: 'invalid_input' })

    const rejectedBranch = 'rejected-launch-options'
    await expect(
      h.runtime.startSession(
        {
          repoPath: h.repo.dir,
          agent: 'claude',
          newWorktree: true,
          newBranch: rejectedBranch,
          reasoningEffort: 'extreme',
        },
        owner,
      ),
    ).rejects.toMatchObject({ code: 'invalid_input' })
    expect(gitSync(h.repo.dir, ['branch', '--list', rejectedBranch]).trim()).toBe('')
    expect(existsSync(computeWorktreeFolder(h.repo.dir, rejectedBranch))).toBe(false)
    expect(h.terminal.sessions.size).toBe(terminalCount)
  })

  it('resolves OpenCode Preferences defaultModel inheritance, #variant precedence, validation before side effects, and resume parity', async () => {
    const owner: CliAgentCaller = { kind: 'owner' }
    const h = await createRuntimeHarness({
      installedAgents: ['opencode'],
      settingsPatch: {
        agents: {
          configs: {
            opencode: { allowAllTools: false, defaultModel: 'openai/gpt-6.1-sol#low' },
          },
        },
      },
    })

    // 1. Omitted model + omitted effort inherits Preferences defaultModel with embedded #low.
    const inherited = await h.runtime.startSession(
      { repoPath: h.repo.dir, worktreePath: h.repo.dir, agent: 'opencode', task: 'Check default' },
      owner,
    )
    const inheritedCmd = h.terminal.sessions.get(inherited.terminalId)?.startupCommands[0] ?? ''
    expect(inheritedCmd).toContain('"model":"openai/gpt-6.1-sol"')
    expect(inheritedCmd).toContain('"agents":{"build":{"model":"openai/gpt-6.1-sol#low"}}')
    expect(inherited.config?.model).toBe('openai/gpt-6.1-sol')
    expect(inherited.config?.reasoningEffort).toBe('low')

    // 2. Omitted model + explicit reasoningEffort inherits Preferences defaultModel and replaces embedded #low.
    const inheritedOverride = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        worktreePath: h.repo.dir,
        agent: 'opencode',
        reasoningEffort: 'custom_tier-2.5:deep',
      },
      owner,
    )
    const inheritedOverrideCmd = h.terminal.sessions.get(inheritedOverride.terminalId)?.startupCommands[0] ?? ''
    expect(inheritedOverrideCmd).toContain('"model":"openai/gpt-6.1-sol"')
    expect(inheritedOverrideCmd).toContain('"agents":{"build":{"model":"openai/gpt-6.1-sol#custom_tier-2.5:deep"}}')
    expect(inheritedOverride.config?.model).toBe('openai/gpt-6.1-sol')
    expect(inheritedOverride.config?.reasoningEffort).toBe('custom_tier-2.5:deep')

    // 3. Omitted model + explicit 'default' clears embedded #low and omits agents block.
    const clearedVariant = await h.runtime.startSession(
      { repoPath: h.repo.dir, worktreePath: h.repo.dir, agent: 'opencode', reasoningEffort: 'DEFAULT' },
      owner,
    )
    const clearedCmd = h.terminal.sessions.get(clearedVariant.terminalId)?.startupCommands[0] ?? ''
    expect(clearedCmd).toContain('"model":"openai/gpt-6.1-sol"')
    expect(clearedCmd).not.toContain('"agents":')
    expect(clearedVariant.config?.model).toBe('openai/gpt-6.1-sol')
    expect(clearedVariant.config?.reasoningEffort).toBeUndefined()

    // 4. Explicit blank model + non-default variant rejects invalid_input BEFORE creating worktree/branch/terminal!
    const countBeforeReject = h.terminal.sessions.size
    const blankModelBranch = 'opencode-blank-model-reject'
    await expect(
      h.runtime.startSession(
        {
          repoPath: h.repo.dir,
          agent: 'opencode',
          newWorktree: true,
          newBranch: blankModelBranch,
          model: '',
          reasoningEffort: 'high',
        },
        owner,
      ),
    ).rejects.toMatchObject({ code: 'invalid_input' })
    expect(gitSync(h.repo.dir, ['branch', '--list', blankModelBranch]).trim()).toBe('')
    expect(existsSync(computeWorktreeFolder(h.repo.dir, blankModelBranch))).toBe(false)
    expect(h.terminal.sessions.size).toBe(countBeforeReject)

    // 5. Manual resume preserves normalized base model + variant and passes agents.build.model on resume.
    h.cliAgents.handleHookNote(inheritedOverride.terminalId, {
      status: { activity: 'ready', detail: 'Ready', at: Date.now() },
      agentName: 'OpenCode',
      sessionId: 'ses_manual_1',
    })
    await h.runtime.stopSession(inheritedOverride.cliAgentId, {}, owner)
    const resumed = await h.runtime.resumeSession({ cliAgentId: inheritedOverride.cliAgentId }, owner)
    const resumeCmd = h.terminal.sessions.get(resumed.terminalId)?.startupCommands[0] ?? ''
    expect(resumeCmd).toContain('"model":"openai/gpt-6.1-sol"')
    expect(resumeCmd).toContain('"agents":{"build":{"model":"openai/gpt-6.1-sol#custom_tier-2.5:deep"}}')
    expect(resumeCmd).toContain("--session 'ses_manual_1'")
    expect(resumed.config?.model).toBe('openai/gpt-6.1-sol')
    expect(resumed.config?.reasoningEffort).toBe('custom_tier-2.5:deep')

    // 6. Malformed saved Preferences defaultModel rejects invalid_input BEFORE worktree/terminal creation.
    const hBadPrefs = await createRuntimeHarness({
      installedAgents: ['opencode'],
      settingsPatch: {
        agents: {
          configs: {
            opencode: { allowAllTools: false, defaultModel: 'openai/gpt-6.1-sol#' },
          },
        },
      },
    })
    const badPrefsBranch = 'opencode-bad-default-model'
    await expect(
      hBadPrefs.runtime.startSession(
        { repoPath: hBadPrefs.repo.dir, agent: 'opencode', newWorktree: true, newBranch: badPrefsBranch },
        owner,
      ),
    ).rejects.toMatchObject({ code: 'invalid_input' })
    expect(gitSync(hBadPrefs.repo.dir, ['branch', '--list', badPrefsBranch]).trim()).toBe('')
    expect(existsSync(computeWorktreeFolder(hBadPrefs.repo.dir, badPrefsBranch))).toBe(false)
    expect(hBadPrefs.terminal.sessions.size).toBe(0)

    // 7. Unset Preferences defaultModel + omitted model + non-default variant rejects BEFORE side effects.
    const hEmptyPrefs = await createRuntimeHarness({ installedAgents: ['opencode'] })
    const noModelBranch = 'opencode-no-model-reject'
    await expect(
      hEmptyPrefs.runtime.startSession(
        {
          repoPath: hEmptyPrefs.repo.dir,
          agent: 'opencode',
          newWorktree: true,
          newBranch: noModelBranch,
          reasoningEffort: 'high',
        },
        owner,
      ),
    ).rejects.toMatchObject({ code: 'invalid_input' })
    expect(gitSync(hEmptyPrefs.repo.dir, ['branch', '--list', noModelBranch]).trim()).toBe('')
    expect(existsSync(computeWorktreeFolder(hEmptyPrefs.repo.dir, noModelBranch))).toBe(false)
    expect(hEmptyPrefs.terminal.sessions.size).toBe(0)
  })

  it('supports existing checkout mode on main and linked worktree, rejects external paths and silent branch switches, and supports custom commands with {task}', async () => {
    const h = await createRuntimeHarness()
    const outsideDir = await makeTempDir('opengit-outside-')
    const ownerCaller: CliAgentCaller = { kind: 'owner' }
    const botCaller: CliAgentCaller = { kind: 'bot', botId: 'bot-1' }

    // Owner launch in main checkout with custom command & {task}.
    const mainRun = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        worktreePath: h.repo.dir,
        agent: 'custom',
        command: 'my-cli --prompt {task} --token=ghp_123456789012345678901234',
        task: 'Audit repo',
      },
      ownerCaller,
    )
    expect(mainRun.worktreePath).toBeNull()
    expect(mainRun.cwd).toBe(h.repo.dir)
    expect(mainRun.branch).toBe('main')
    expect(mainRun.config?.customCommand).toBe('my-cli')
    expect(mainRun.config?.launchCommand).toContain('[redacted]')
    expect(mainRun.config?.launchCommand).not.toContain('ghp_123456789012345678901234')

    // Reject external path outside repo.
    await expect(
      h.runtime.startSession(
        {
          repoPath: h.repo.dir,
          worktreePath: outsideDir,
          template: 'Claude Runtime Template',
          task: 'Outside path check',
        },
        botCaller,
      ),
    ).rejects.toMatchObject({ code: 'path_outside_repo' })

    // Reject silent branch switching on existing checkout when baseBranch != current branch.
    gitSync(h.repo.dir, ['branch', 'other-branch'])
    await expect(
      h.runtime.startSession(
        {
          repoPath: h.repo.dir,
          worktreePath: h.repo.dir,
          baseBranch: 'other-branch',
          template: 'Claude Runtime Template',
          task: 'Branch switch check',
        },
        botCaller,
      ),
    ).rejects.toMatchObject({ code: 'invalid_input' })

    // Reject uninstalled known agent.
    await expect(
      h.runtime.startSession(
        {
          repoPath: h.repo.dir,
          worktreePath: h.repo.dir,
          template: 'Pi Runtime Template',
          task: 'Unavailable agent check',
        },
        botCaller,
      ),
    ).rejects.toMatchObject({ code: 'agent_unavailable' })
  })

  it('enforces per-bot concurrency cap while exempting UI launches', async () => {
    const h = await createRuntimeHarness({ maxConcurrentPerBot: 2 })
    const botCap: CliAgentCaller = { kind: 'bot', botId: 'bot-cap' }

    await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        worktreePath: h.repo.dir,
        template: 'Claude Runtime Template',
        task: 'Concurrent task one',
      },
      botCap,
    )
    await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        worktreePath: h.repo.dir,
        template: 'Codex Runtime Template',
        task: 'Concurrent task two',
      },
      botCap,
    )

    // 3rd bot session blocked.
    await expect(
      h.runtime.startSession(
        {
          repoPath: h.repo.dir,
          worktreePath: h.repo.dir,
          template: 'Claude Runtime Template',
          task: 'Concurrent task three',
        },
        botCap,
      ),
    ).rejects.toMatchObject({ code: 'concurrency_limit' })

    // Human UI launch is exempt!
    const uiSession = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        worktreePath: h.repo.dir,
        agent: 'claude',
        origin: 'user',
      },
      { kind: 'owner' },
    )
    expect(uiSession.origin).toBe('user')
  })

  it('handles sendMessage guards (working/waiting/ended), follow-up prompt, stop idempotency, main-side saved-session persistence, and resume with optional initial message', async () => {
    const h = await createRuntimeHarness()
    const botFlow: CliAgentCaller = { kind: 'bot', botId: 'bot-flow' }

    const started = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        worktreePath: h.repo.dir,
        template: 'Claude Runtime Template',
        task: 'Initial task',
      },
      botFlow,
    )

    // Initially working -> sendMessage rejected.
    await expect(h.runtime.sendMessage(started.cliAgentId, 'Follow-up', botFlow)).rejects.toMatchObject({
      code: 'busy',
    })

    // Waiting for approval -> sendMessage rejected with code 'waiting'.
    h.cliAgents.handleHookNote(started.terminalId, {
      status: { activity: 'waiting', detail: 'Needs permission', at: Date.now() },
      agentName: 'Claude Code',
      sessionId: 'claude-sess-123',
    })
    await expect(h.runtime.sendMessage(started.cliAgentId, 'Approve', botFlow)).rejects.toMatchObject({
      code: 'waiting',
    })

    // Transition to ready/idle -> sendMessage succeeds with safe PTY write!
    h.cliAgents.handleHookNote(started.terminalId, {
      status: { activity: 'ready', detail: 'Done', at: Date.now() },
      agentName: 'Claude Code',
      sessionId: 'claude-sess-123',
    })
    const sent = await h.runtime.sendMessage(started.cliAgentId, 'Commit your changes\nand push', botFlow)
    expect(sent.accepted).toBe(true)
    const termWrites = h.terminal.sessions.get(started.terminalId)!.writes
    expect(termWrites.slice(-2)).toEqual(['\x1b[200~Commit your changes\nand push\x1b[201~', '\r'])

    // Stop session -> closes PTY, emits agent_exited, persists saved paused session main-side!
    const stopped = await h.runtime.stopSession(started.cliAgentId, undefined, botFlow)
    expect(stopped.stopped).toBe(true)
    expect(stopped.alreadyEnded).toBe(false)
    expect(stopped.resumable).toBe(true)

    // Idempotent second stop.
    const stoppedAgain = await h.runtime.stopSession(started.cliAgentId, undefined, botFlow)
    expect(stoppedAgain.alreadyEnded).toBe(true)
    expect(stoppedAgain.stopped).toBe(false)

    // Send on ended session rejected with resumable hint.
    await expect(h.runtime.sendMessage(started.cliAgentId, 'More work', botFlow)).rejects.toMatchObject({
      code: 'ended',
      details: expect.objectContaining({ resumable: true }),
    })

    // Main-side saved-agent-sessions.json holds the paused session even with no renderer open!
    const savedList = await h.savedSessions.list()
    expect(savedList).toHaveLength(1)
    expect(savedList[0]).toMatchObject({
      agentId: 'claude',
      sessionId: 'claude-sess-123',
      cwd: h.repo.dir,
    })

    // Resume session with an optional initial message -> reopens the SAME cli_agents record!
    const messagesBeforeResume = await h.cliAgents.cliAgentsApi.messages(started.cliAgentId)
    expect(messagesBeforeResume.messages).toHaveLength(1)

    const resumePromise = h.runtime.resumeSession(
      {
        cliAgentId: started.cliAgentId,
        message: 'Please summarize what you changed',
      },
      botFlow,
    )
    await waitUntil(() => {
      const terminalId = h.cliAgents.getTerminalIdForAgent(started.cliAgentId)
      return Boolean(terminalId && h.terminal.sessions.get(terminalId)?.startupCommands.length)
    })
    const resumeTerminalId = h.cliAgents.getTerminalIdForAgent(started.cliAgentId)!
    h.cliAgents.handleHookNote(resumeTerminalId, {
      status: { activity: 'ready', detail: 'Ready to resume', at: Date.now() },
      agentName: 'Claude Code',
      sessionId: 'claude-sess-123',
      rawNote: { hook_event_name: 'SessionStart', source: 'resume', session_id: 'claude-sess-123' },
    })
    const resumed = await resumePromise
    expect(resumed.cliAgentId).toBe(started.cliAgentId)
    expect(resumed.previousCliAgentId).toBe(started.cliAgentId)
    expect(resumed.resumed).toBe(true)
    expect(resumed.harnessSessionId).toBe('claude-sess-123')
    expect(resumed.messageSent).toBe(true)
    expect(resumed.terminalId).not.toBe(started.terminalId)

    // Still exactly one cli_agents row; original record is now live with exit fields cleared and history intact!
    const allAfterResume = await h.cliAgents.cliAgentsApi.list()
    expect(allAfterResume).toHaveLength(1)
    const reopened = await h.cliAgents.cliAgentsApi.get(started.cliAgentId)
    expect(reopened?.endedAt).toBeNull()
    expect(reopened?.exitCode).toBeNull()
    expect(reopened?.exitReason).toBeNull()
    expect(reopened?.status).toBe('working')
    expect(resumed.status).toBe('working')
    expect(reopened?.config?.resumed).toBe(true)
    expect(reopened?.messageCount).toBe(1)
    expect((await h.cliAgents.cliAgentsApi.messages(started.cliAgentId)).messages).toHaveLength(1)
    expect(h.runtime.getLiveInfo(started.cliAgentId)).toMatchObject({
      live: true,
      terminalId: resumed.terminalId,
    })

    // Saved paused list cleared while resumed terminal is active.
    expect(await h.savedSessions.list()).toHaveLength(0)

    // Resuming an already-live session rejects.
    await expect(
      h.runtime.resumeSession({ cliAgentId: resumed.cliAgentId }, botFlow),
    ).rejects.toMatchObject({ code: 'busy' })

    // Stopping again marks the same record ended and re-persists paused session; resuming a second time still keeps one row!
    const stopped2 = await h.runtime.stopSession(started.cliAgentId, undefined, botFlow)
    expect(stopped2.stopped).toBe(true)
    expect(stopped2.resumable).toBe(true)
    const endedAgain = await h.cliAgents.cliAgentsApi.get(started.cliAgentId)
    expect(endedAgain?.endedAt).not.toBeNull()
    expect(endedAgain?.exitReason).toBe('stopped')
    expect(await h.savedSessions.list()).toHaveLength(1)

    const resumedAgain = await h.runtime.resumeSession(
      {
        cliAgentId: started.cliAgentId,
      },
      botFlow,
    )
    expect(resumedAgain.cliAgentId).toBe(started.cliAgentId)
    expect(await h.cliAgents.cliAgentsApi.list()).toHaveLength(1)
  })

  it('resolves existing ended record when resuming from a savedSession descriptor and only creates a new record on legacy fallback', async () => {
    const h = await createRuntimeHarness()
    const ownerCaller: CliAgentCaller = { kind: 'owner' }

    const started = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        worktreePath: h.repo.dir,
        agent: 'claude',
        task: 'Original task before pause',
        sessionName: 'Paused work',
        origin: 'user',
      },
      ownerCaller,
    )
    h.cliAgents.handleHookNote(started.terminalId, {
      status: { activity: 'ready', detail: 'Ready', at: Date.now() },
      agentName: 'Claude Code',
      sessionId: 'claude-saved-99',
    })
    await h.runtime.stopSession(started.cliAgentId, undefined, ownerCaller)

    const savedList = await h.savedSessions.list()
    expect(savedList).toHaveLength(1)

    // Resume via savedSession descriptor (no cliAgentId supplied) -> must locate and reopen the existing record!
    const resumedFromSaved = await h.runtime.resumeSession(
      {
        savedSession: { ...savedList[0], sessionName: 'Renamed while paused' },
        origin: 'user',
      },
      ownerCaller,
    )
    expect(resumedFromSaved.cliAgentId).toBe(started.cliAgentId)
    expect(resumedFromSaved.previousCliAgentId).toBe(started.cliAgentId)
    expect(resumedFromSaved.sessionName).toBe('Renamed while paused')
    expect(await h.cliAgents.cliAgentsApi.list()).toHaveLength(1)
    expect(await h.savedSessions.list()).toHaveLength(0)

    // Resuming the same savedSession again while live rejects with busy.
    await expect(
      h.runtime.resumeSession({ savedSession: savedList[0], origin: 'user' }, ownerCaller),
    ).rejects.toMatchObject({ code: 'busy' })

    // Legacy savedSession descriptor with no matching cli_agents row creates one new record.
    const legacyResumed = await h.runtime.resumeSession(
      {
        savedSession: {
          id: 'legacy-term-1',
          repoPath: h.repo.dir,
          cwd: h.repo.dir,
          agentId: 'claude',
          agentName: 'Claude Code',
          sessionId: 'claude-legacy-untracked',
          task: 'Legacy session task',
          sessionName: 'Legacy session',
        },
        origin: 'user',
      },
      ownerCaller,
    )
    expect(legacyResumed.cliAgentId).not.toBe(started.cliAgentId)
    expect(legacyResumed.previousCliAgentId).toBeNull()
    expect(legacyResumed.resumed).toBe(true)
    expect(await h.cliAgents.cliAgentsApi.list()).toHaveLength(2)
  })

  it('enforces removeWorktree safety guards (main checkout, dirty, unmerged, running agents/chats) and cleans up everything with force while preserving history', async () => {
    const h = await createRuntimeHarness()
    const botClean: CliAgentCaller = { kind: 'bot', botId: 'bot-clean' }
    const ownerCaller: CliAgentCaller = { kind: 'owner' }

    // Reject removing main checkout.
    await expect(
      h.runtime.removeWorktree(
        {
          repoPath: h.repo.dir,
          worktreePath: h.repo.dir,
          force: true,
        },
        botClean,
      ),
    ).rejects.toMatchObject({ code: 'main_checkout_rejected' })

    // Start a CLI agent in a new worktree.
    const started = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        template: 'Claude Runtime Template',
        task: 'Work in feature wt',
        newBranch: 'feat/cleanup-test',
      },
      botClean,
    )
    const wtPath = started.worktreePath!

    // Pin the worktree and add a saved paused session and a running built-in chat in it.
    const info = (await h.repos.inspect(h.repo.dir))!
    await h.repoPins.setPinnedWorktrees(info.commonDir, [wtPath])
    await h.savedSessions.upsert({
      id: 'paused-wt-1',
      repoPath: h.repo.dir,
      cwd: wtPath,
      agentId: 'claude',
      agentName: 'Claude Code',
      sessionId: 'sess-wt-1',
      task: 'Paused task',
      savedAt: Date.now(),
    })
    h.setRunningChats([{ id: 'chat-1', cwd: wtPath, busy: true }])

    // Make an unmerged commit AND a dirty untracked file, plus push branch to origin.
    await fs.writeFile(path.join(wtPath, 'feature.txt'), 'new work\n')
    gitSync(wtPath, ['add', 'feature.txt'])
    gitSync(wtPath, ['commit', '-m', 'Unmerged feature commit'])
    gitSync(wtPath, ['push', '-u', 'origin', 'feat/cleanup-test'])
    await fs.writeFile(path.join(wtPath, 'dirty.txt'), 'uncommitted\n')

    // Without force: refused with dirty, unmerged, runningCliAgents, and runningAgentChats!
    const refused = await h.runtime.removeWorktree(
      {
        repoPath: h.repo.dir,
        worktreePath: wtPath,
        deleteBranch: true,
        force: false,
      },
      ownerCaller,
    )
    expect(refused.removed).toBe(false)
    expect(refused.refused).toBe(true)
    expect(refused.guard?.dirty).toBe(true)
    expect(refused.guard?.unmerged).toBe(true)
    expect(refused.guard?.runningCliAgents).toBe(1)
    expect(refused.guard?.runningAgentChats).toBe(1)
    expect(existsSync(wtPath)).toBe(true)

    // With force: true, deleteBranch: true, and explicit deleteRemoteBranches!
    const worktreeRemovedEvents: unknown[] = []
    h.eventBus.subscribe('worktree.removed', (payload) => {
      worktreeRemovedEvents.push(payload)
    })

    const removed = await h.runtime.removeWorktree(
      {
        repoPath: h.repo.dir,
        worktreePath: wtPath,
        deleteBranch: true,
        deleteRemoteBranches: ['origin/feat/cleanup-test'],
        force: true,
      },
      ownerCaller,
    )

    expect(removed.removed).toBe(true)
    expect(removed.deletedBranch).toBe('feat/cleanup-test')
    expect(removed.deletedRemoteBranches).toEqual(['origin/feat/cleanup-test'])
    expect(removed.closedCliAgentIds).toEqual([started.cliAgentId])
    expect(removed.stoppedAgentChats).toBe(1)
    expect(removed.clearedPinnedWorktree).toBe(true)
    expect(removed.dismissedSavedSessions).toBe(1)
    expect(removed.partialFailures).toEqual([])
    expect(existsSync(wtPath)).toBe(false)

    // Local & remote branches deleted.
    const branchesAfter = await h.git.branches(h.repo.dir)
    expect(branchesAfter.some((b) => b.isLocal && b.name === 'feat/cleanup-test')).toBe(false)
    expect(branchesAfter.some((b) => b.isRemote && b.name === 'origin/feat/cleanup-test')).toBe(false)

    // Built-in agent chats stopped and relocated to main checkout.
    expect(h.stoppedChatCwds).toEqual([wtPath])
    expect(h.deletedChatCalls).toEqual([
      {
        cwd: wtPath,
        options: {
          mainCwd: h.repo.dir,
          branch: 'feat/cleanup-test',
          worktreeName: path.basename(wtPath),
        },
      },
    ])

    // Pinned worktrees & saved sessions cleared.
    expect(await h.repoPins.getPinnedWorktrees(info.commonDir)).toEqual([])
    expect(await h.savedSessions.list()).toEqual([])

    // Historical cli_agents record & messages preserved as ended history!
    const historyRow = await h.cliAgents.cliAgentsApi.get(started.cliAgentId)
    expect(historyRow).not.toBeNull()
    expect(historyRow?.endedAt).not.toBeNull()
    expect(historyRow?.exitReason).toBe('worktree_removed')

    await new Promise((r) => setTimeout(r, 15))
    expect(worktreeRemovedEvents).toHaveLength(1)
  })

  it('waitSession returns a single coherent ended/idle snapshot when a live working session stops during wait, teardown, or timeout', async () => {
    const h = await createRuntimeHarness()
    const botWait: CliAgentCaller = { kind: 'bot', botId: 'bot-wait' }

    // 1. Live working session stopped via stopSession while waitSession(idle_or_ended) waits.
    const s1 = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        worktreePath: h.repo.dir,
        template: 'Claude Runtime Template',
        task: 'Long running task',
      },
      botWait,
    )
    h.cliAgents.handleHookNote(s1.terminalId, {
      status: { activity: 'working', detail: 'Editing files', at: Date.now() },
      agentName: 'Claude Code',
      sessionId: 'sess-stop-1',
    })

    let stopPromise: Promise<unknown> | null = null
    setTimeout(() => {
      stopPromise = h.runtime.stopSession(s1.cliAgentId, { reason: 'stopped' }, botWait)
    }, 15)

    const waitedStop = await h.runtime.waitSession(s1.cliAgentId, {
      timeoutMs: 2_000,
      until: 'idle_or_ended',
    })
    await stopPromise
    await h.savedSessions.list()
    expect(waitedStop.timedOut).toBe(false)
    expect(waitedStop.changed).toBe(true)
    expect(waitedStop.lifecycle).toBe('ended')
    expect(waitedStop.status).toBe('idle')
    expect(waitedStop.live).toBe(false)
    expect(waitedStop.liveActivity).toBeNull()
    expect(waitedStop.exitReason).toBe('stopped')
    expect(waitedStop.resumable).toBe(true)

    // 2. Live working session closed via terminal.api.close while waitSession waits.
    const s2 = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        worktreePath: h.repo.dir,
        template: 'Claude Runtime Template',
        task: 'Terminal close task',
      },
      botWait,
    )
    h.cliAgents.handleHookNote(s2.terminalId, {
      status: { activity: 'working', detail: 'Running tests', at: Date.now() },
      agentName: 'Claude Code',
      sessionId: 'sess-close-2',
    })

    setTimeout(() => {
      h.terminal.api.close(s2.terminalId)
    }, 15)

    const waitedClose = await h.runtime.waitSession(s2.cliAgentId, {
      timeoutMs: 2_000,
      until: 'idle_or_ended',
    })
    expect(waitedClose.timedOut).toBe(false)
    expect(waitedClose.changed).toBe(true)
    expect(waitedClose.lifecycle).toBe('ended')
    expect(waitedClose.status).toBe('idle')
    expect(waitedClose.live).toBe(false)
    expect(waitedClose.liveActivity).toBeNull()

    // 3. Timeout around stop: session stops during syncAgentTranscript after timeout fires ->
    // returns post-stop snapshot with timedOut: true and changed: true (never stale working/liveActivity).
    const s3 = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        worktreePath: h.repo.dir,
        template: 'Claude Runtime Template',
        task: 'Timeout race task',
      },
      botWait,
    )
    h.cliAgents.handleHookNote(s3.terminalId, {
      status: { activity: 'working', detail: 'Compiling', at: Date.now() },
      agentName: 'Claude Code',
      sessionId: 'sess-timeout-3',
    })

    const origSync = h.cliAgents.syncAgentTranscript.bind(h.cliAgents)
    let stopDuringSync = true
    const syncSpy = vi.spyOn(h.cliAgents, 'syncAgentTranscript').mockImplementation(async (agentId, opts) => {
      if (stopDuringSync && agentId === s3.cliAgentId) {
        stopDuringSync = false
        await h.runtime.stopSession(s3.cliAgentId, { reason: 'stopped_at_timeout' }, botWait)
      }
      return origSync(agentId, opts)
    })

    try {
      const waitedTimeoutStop = await h.runtime.waitSession(s3.cliAgentId, {
        timeoutMs: 25,
        until: 'idle_or_ended',
      })
      expect(waitedTimeoutStop.timedOut).toBe(true)
      expect(waitedTimeoutStop.changed).toBe(true)
      expect(waitedTimeoutStop.lifecycle).toBe('ended')
      expect(waitedTimeoutStop.status).toBe('idle')
      expect(waitedTimeoutStop.live).toBe(false)
      expect(waitedTimeoutStop.liveActivity).toBeNull()
      expect(waitedTimeoutStop.exitReason).toBe('stopped_at_timeout')
    } finally {
      syncSpy.mockRestore()
    }

    // 4a. Terminal teardown race (!live before agent_exited commits, then exit commits shortly after).
    const s4 = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        worktreePath: h.repo.dir,
        template: 'Claude Runtime Template',
        task: 'Teardown race with exit commit',
      },
      botWait,
    )
    h.cliAgents.handleHookNote(s4.terminalId, {
      status: { activity: 'working', detail: 'Step 1', at: Date.now() },
      agentName: 'Claude Code',
    })

    setTimeout(() => {
      // Remove terminal from live map BEFORE handleTerminalClosed commits agent_exited,
      // and emit a metadata/activity update that wakes waitSession during teardown.
      h.terminal.sessions.delete(s4.terminalId)
      h.cliAgents.handleHookNote(s4.terminalId, {
        status: { activity: 'working', detail: 'Shutting down', at: Date.now() },
        agentName: 'Claude Code',
      })
      setTimeout(() => {
        h.cliAgents.terminalHooks.handleTerminalClosed(s4.terminalId, 143, 'sigterm')
      }, 20)
    }, 15)

    const waitedTeardownCommit = await h.runtime.waitSession(s4.cliAgentId, {
      timeoutMs: 2_000,
      until: 'idle_or_ended',
    })
    expect(waitedTeardownCommit.timedOut).toBe(false)
    expect(waitedTeardownCommit.changed).toBe(true)
    expect(waitedTeardownCommit.lifecycle).toBe('ended')
    expect(waitedTeardownCommit.status).toBe('idle')
    expect(waitedTeardownCommit.live).toBe(false)
    expect(waitedTeardownCommit.liveActivity).toBeNull()
    expect(waitedTeardownCommit.exitCode).toBe(143)
    expect(waitedTeardownCommit.exitReason).toBe('sigterm')

    // 4b. Terminal teardown where !live happens and agent_exited NEVER commits -> still cannot return working.
    const s5 = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        worktreePath: h.repo.dir,
        template: 'Claude Runtime Template',
        task: 'Orphaned teardown without exit commit',
      },
      botWait,
    )
    h.cliAgents.handleHookNote(s5.terminalId, {
      status: { activity: 'working', detail: 'Busy', at: Date.now() },
      agentName: 'Claude Code',
    })

    setTimeout(() => {
      h.terminal.sessions.delete(s5.terminalId)
      h.cliAgents.handleHookNote(s5.terminalId, {
        status: { activity: 'working', detail: 'Still busy before vanish', at: Date.now() },
        agentName: 'Claude Code',
      })
    }, 15)

    const waitedTeardownOrphan = await h.runtime.waitSession(s5.cliAgentId, {
      timeoutMs: 2_000,
      until: 'idle_or_ended',
    })
    expect(waitedTeardownOrphan.timedOut).toBe(false)
    expect(waitedTeardownOrphan.changed).toBe(true)
    expect(waitedTeardownOrphan.lifecycle).toBe('ended')
    expect(waitedTeardownOrphan.status).toBe('idle')
    expect(waitedTeardownOrphan.live).toBe(false)
    expect(waitedTeardownOrphan.liveActivity).toBeNull()

    // 5. Preserve existing semantics: idle_or_ended waits while live session is waiting for approval,
    // and status_change wakes on first activity change.
    const s6 = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        worktreePath: h.repo.dir,
        template: 'Claude Runtime Template',
        task: 'Preserve semantics',
      },
      botWait,
    )
    h.cliAgents.handleHookNote(s6.terminalId, {
      status: { activity: 'waiting', detail: 'Needs approval', at: Date.now() },
      agentName: 'Claude Code',
    })
    const stillWaiting = await h.runtime.waitSession(s6.cliAgentId, {
      timeoutMs: 30,
      until: 'idle_or_ended',
    })
    expect(stillWaiting.timedOut).toBe(true)
    expect(stillWaiting.changed).toBe(false)
    expect(stillWaiting.lifecycle).toBe('working')
    expect(stillWaiting.status).toBe('working')
    expect(stillWaiting.live).toBe(true)
    expect(stillWaiting.liveActivity).toBe('waiting')

    setTimeout(() => {
      h.cliAgents.handleHookNote(s6.terminalId, {
        status: { activity: 'working', detail: 'Approved and running', at: Date.now() },
        agentName: 'Claude Code',
      })
    }, 15)
    const wokeOnChange = await h.runtime.waitSession(s6.cliAgentId, {
      timeoutMs: 2_000,
      until: 'status_change',
    })
    expect(wokeOnChange.timedOut).toBe(false)
    expect(wokeOnChange.changed).toBe(true)
    expect(wokeOnChange.lifecycle).toBe('working')
    expect(wokeOnChange.live).toBe(true)
    expect(wokeOnChange.liveActivity).toBe('working')
    expect(wokeOnChange.activity).toBe('Approved and running')
    await h.savedSessions.list()
  })

  it('waitSession returns final assistant message and recentTurnCompletions after stop/failure sync', async () => {
    const h = await createRuntimeHarness()
    const logsDir = path.join(h.dataDir, 'agy-logs')
    await fs.mkdir(logsDir, { recursive: true })
    const transcriptFull = path.join(logsDir, 'transcript_full.jsonl')

    const started = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        worktreePath: h.repo.dir,
        template: 'Claude Runtime Template',
        task: 'Check runtime wait results',
      },
      { kind: 'bot', botId: 'bot-wait' },
    )

    await fs.writeFile(
      transcriptFull,
      [
        JSON.stringify({ uuid: 'u1', type: 'user', message: { role: 'user', content: 'Check runtime wait results' } }),
        JSON.stringify({
          uuid: 'a1',
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Runtime check complete.' }] },
        }),
      ].join('\n') + '\n',
    )

    setTimeout(() => {
      h.cliAgents.handleHookNote(started.terminalId, {
        status: { activity: 'done', detail: 'Finished', at: Date.now() },
        agentName: 'Claude Code',
        sessionId: 'sess-wait-final',
        rawNote: {
          hook_event_name: 'Stop',
          session_id: 'sess-wait-final',
          transcript_path: transcriptFull,
          last_assistant_message: 'Runtime check complete.',
        },
      })
    }, 15)

    const waited = await h.runtime.waitSession(started.cliAgentId, { timeoutMs: 2_000, until: 'idle_or_ended' })
    expect(waited.timedOut).toBe(false)
    expect(waited.lifecycle).toBe('idle')
    expect(waited.recentMessages.map((m) => [m.role, m.text])).toEqual([
      ['user', 'Check runtime wait results'],
      ['assistant', 'Runtime check complete.'],
    ])
    expect(waited.recentTurnCompletions).toHaveLength(1)
    expect(waited.recentTurnCompletions[0]).toMatchObject({ status: 'done', turnId: 'u1', error: null })
    await h.savedSessions.list()
  })

  it('normalizes/validates custom sessionName on start (including --name flag, frozen config, adoption event, and resume preservation) and falls back when omitted/blank', async () => {
    const h = await createRuntimeHarness({ installedAgents: ['claude', 'codex', 'pi'] })
    const launchedEvents: Array<{ cliAgentId: string; sessionName?: string }> = []
    h.eventBus.subscribe('cliAgent.launched', (ev) => {
      launchedEvents.push({ cliAgentId: ev.cliAgentId, sessionName: ev.sessionName })
    })

    // 1. Over-length sessionName is rejected BEFORE creating any worktree or branch.
    const ownerCaller: CliAgentCaller = { kind: 'owner' }
    const worktreesBefore = gitSync(h.repo.dir, ['worktree', 'list'])
    await expect(
      h.runtime.startSession(
        {
          repoPath: h.repo.dir,
          agent: 'claude',
          newBranch: 'feat/should-not-exist',
          sessionName: 'x'.repeat(MAX_SESSION_NAME_LENGTH + 1),
          task: 'Do work',
          origin: 'user',
        },
        ownerCaller,
      ),
    ).rejects.toMatchObject({
      code: 'invalid_input',
      message: `Session name must be ${MAX_SESSION_NAME_LENGTH} characters or fewer.`,
    })
    expect(gitSync(h.repo.dir, ['worktree', 'list'])).toBe(worktreesBefore)

    // 2. Custom sessionName with line breaks / control chars / surrounding whitespace is normalized,
    // passed via --name to harnesses supporting nameFlag (claude), persisted in record + frozen config + launch event.
    const named = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        agent: 'claude',
        worktreePath: h.repo.dir,
        sessionName: '  Auth\r\nAudit\t\x07Session  ',
        task: 'Investigate OAuth token refresh flow',
        origin: 'user',
      },
      ownerCaller,
    )
    expect(named.sessionName).toBe('Auth Audit Session')
    expect(named.config?.sessionName).toBe('Auth Audit Session')
    expect(named.config?.launchCommand).toContain("--name 'Auth Audit Session'")
    const startupCmd = h.terminal.sessions.get(named.terminalId)?.startupCommands[0] ?? ''
    expect(startupCmd).toContain("--name 'Auth Audit Session'")
    expect(launchedEvents.find((e) => e.cliAgentId === named.cliAgentId)?.sessionName).toBe('Auth Audit Session')

    // 3. Stopping and resuming preserves the chosen sessionName on the reopened record, saved session, and launch event.
    h.cliAgents.handleHookNote(named.terminalId, {
      status: { activity: 'ready', detail: 'Ready', at: Date.now() },
      agentName: 'Claude Code',
      sessionId: 'claude-named-1',
      rawNote: { hook_event_name: 'SessionStart', session_id: 'claude-named-1' },
    })
    await h.runtime.stopSession(named.cliAgentId, undefined, ownerCaller)
    const saved = await h.savedSessions.list()
    expect(saved.find((s) => s.sessionId === 'claude-named-1')?.sessionName).toBe('Auth Audit Session')

    const resumed = await h.runtime.resumeSession({ cliAgentId: named.cliAgentId, origin: 'user' }, ownerCaller)
    expect(resumed.cliAgentId).toBe(named.cliAgentId)
    expect(resumed.sessionName).toBe('Auth Audit Session')
    expect(resumed.config?.sessionName).toBe('Auth Audit Session')
    expect(launchedEvents.filter((e) => e.cliAgentId === named.cliAgentId).at(-1)?.sessionName).toBe('Auth Audit Session')
    await h.runtime.stopSession(resumed.cliAgentId, undefined, ownerCaller)

    // 4. Blank / control-only sessionName falls back to task-derived cleanSessionTitle (or null when task is empty).
    const blankWithTask = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        template: 'Codex Runtime Template',
        worktreePath: h.repo.dir,
        sessionName: '   \n\t\x07  ',
        task: 'Fix webhook retries\nMore details here',
      },
      { kind: 'bot', botId: 'bot-1' },
    )
    expect(blankWithTask.sessionName).toBe('Fix webhook retries')
    expect(blankWithTask.config?.sessionName).toBe('Fix webhook retries')
    // Codex does not define nameFlag so --name is not passed.
    expect(h.terminal.sessions.get(blankWithTask.terminalId)?.startupCommands[0] ?? '').not.toContain('--name')

    const omittedNoTask = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        agent: 'pi',
        worktreePath: h.repo.dir,
        origin: 'user',
      },
      ownerCaller,
    )
    expect(omittedNoTask.sessionName).toBeNull()
    expect(omittedNoTask.config?.sessionName).toBeNull()
    expect(h.terminal.sessions.get(omittedNoTask.terminalId)?.startupCommands[0] ?? '').not.toContain('--name')
  })
})

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for test condition')
    await new Promise((r) => setTimeout(r, 5))
  }
}

describe('Issue #152 startup waiting, pending initial task turn, and non-hook wait semantics', () => {
  it('awaits delayed PTY output and silent-shell fallback before startSession returns, tracks starting phase, and surfaces shell exit before write with cliAgentId/terminalId', async () => {
    const h = await createRuntimeHarness({
      deferRunWhenReady: true,
      timings: {
        runWhenReadyFallbackMs: 80,
        runWhenReadySettleMs: 15,
      },
    })

    // 1. Delayed PTY output: startSession must NOT resolve until PTY emits output + settle writes startupCommand.
    const botStartup: CliAgentCaller = { kind: 'bot', botId: 'bot-startup' }
    let resolved = false
    const startPromise = h.runtime
      .startSession(
        {
          repoPath: h.repo.dir,
          worktreePath: h.repo.dir,
          template: 'Claude Runtime Template',
          task: 'Wait for shell output',
        },
        botStartup,
      )
      .then((res) => {
        resolved = true
        return res
      })

    // Wait until terminal is opened (before PTY output arrives).
    await waitUntil(() => h.terminal.sessions.size === 1)
    expect(resolved).toBe(false)
    expect(h.terminal.sessions.size).toBe(1)
    const [[termId, termSession]] = [...h.terminal.sessions.entries()]
    expect(termSession.startupCommands).toHaveLength(0)

    const inFlightAgentId = h.cliAgents.getAgentIdForTerminal(termId)!
    expect(inFlightAgentId).toBeTruthy()
    expect(h.runtime.getLiveInfo(inFlightAgentId)).toMatchObject({
      live: true,
      terminalId: termId,
      startupState: 'starting',
      pendingTurn: true,
    })
    // Before startup command is issued, persisted status is NOT ordinary 'working' task execution,
    // and sendMessage rejects with code 'starting'.
    const preWriteRecord = await h.cliAgents.cliAgentsApi.get(inFlightAgentId)
    expect(preWriteRecord?.status).toBe('idle')
    await expect(h.runtime.sendMessage(inFlightAgentId, 'Too early', botStartup)).rejects.toMatchObject({
      code: 'starting',
      details: expect.objectContaining({
        cliAgentId: inFlightAgentId,
        lifecycle: 'starting',
        startupState: 'starting',
      }),
    })

    // Now emit shell prompt output -> after settleMs, startup command is written and startSession resolves.
    h.terminal.emitOutput(termId, '% ')
    const started = await startPromise
    expect(resolved).toBe(true)
    expect(started.cliAgentId).toBe(inFlightAgentId)
    expect(termSession.startupCommands).toHaveLength(1)
    expect(h.runtime.getLiveInfo(started.cliAgentId)).toMatchObject({
      startupState: 'booting',
      pendingTurn: true,
    })

    // 2. Silent shell fallback: no output arrives -> waits for fallbackMs + settleMs before writing and resolving.
    const t0 = Date.now()
    const fallbackStarted = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        worktreePath: h.repo.dir,
        template: 'Claude Runtime Template',
        task: 'Silent shell fallback task',
      },
      botStartup,
    )
    const elapsed = Date.now() - t0
    expect(elapsed).toBeGreaterThanOrEqual(70)
    expect(h.terminal.sessions.get(fallbackStarted.terminalId)?.startupCommands).toHaveLength(1)

    // 3. Shell exits before startup command is written -> clear startup error including cliAgentId, terminalId, exit details.
    const exitStartPromise = h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        worktreePath: h.repo.dir,
        template: 'Claude Runtime Template',
        task: 'Shell exits before command',
      },
      botStartup,
    )
    await waitUntil(() =>
      [...h.terminal.sessions.keys()].some((id) => id !== started.terminalId && id !== fallbackStarted.terminalId),
    )
    const newTermId = [...h.terminal.sessions.keys()].find((id) => id !== started.terminalId && id !== fallbackStarted.terminalId)!
    const exitingAgentId = h.cliAgents.getAgentIdForTerminal(newTermId)!
    h.terminal.simulateExit(newTermId, 126, 'shell_exec_error')

    await expect(exitStartPromise).rejects.toMatchObject({
      code: 'operation_failed',
      message: expect.stringContaining(exitingAgentId),
      details: expect.objectContaining({
        cliAgentId: exitingAgentId,
        terminalId: newTermId,
        exitCode: 126,
        exitReason: 'shell_exec_error',
      }),
    })
    expect(h.runtime.getLiveInfo(exitingAgentId).live).toBe(false)
  })

  it('prevents waitSession(idle_or_ended) from resolving on boot-time SessionStart ready, resolves after working -> done, times out while working, and resolves promptly on pre-working auth failure or exit', async () => {
    const h = await createRuntimeHarness({ installedAgents: ['claude', 'antigravity'] })
    const bot152: CliAgentCaller = { kind: 'bot', botId: 'bot-152' }

    // 1. Hook sequence: SessionStart ready -> PreInvocation working -> Stop done
    const started = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        worktreePath: h.repo.dir,
        template: 'Antigravity Runtime Template',
        task: 'Implement feature 152',
      },
      bot152,
    )

    // Fire SessionStart ready BEFORE task starts: waitSession(idle_or_ended) must NOT resolve!
    h.cliAgents.handleHookNote(started.terminalId, {
      status: { activity: 'ready', detail: 'Waiting for a task', at: Date.now() },
      agentName: 'Antigravity CLI',
      sessionId: 'agy-152-1',
      rawNote: { hookEventName: 'SessionStart', conversationId: 'agy-152-1' },
    })

    // sendMessage must STILL reject because initial task has not completed yet.
    await expect(h.runtime.sendMessage(started.cliAgentId, 'Follow-up too soon', bot152)).rejects.toMatchObject({
      code: 'busy',
      details: expect.objectContaining({ pendingInitialTask: true }),
    })

    // Short wait at SessionStart ready must time out (not false-resolve!).
    const waitAtReady = await h.runtime.waitSession(started.cliAgentId, {
      timeoutMs: 35,
      until: 'idle_or_ended',
    })
    expect(waitAtReady.timedOut).toBe(true)
    expect(waitAtReady.lifecycle).toBe('working')
    expect(waitAtReady.liveActivity).toBe('ready')
    expect(waitAtReady.pendingTurn).toBe(true)

    // Now start waitSession while PreInvocation -> Stop happens asynchronously.
    setTimeout(() => {
      h.cliAgents.handleHookNote(started.terminalId, {
        status: { activity: 'working', detail: 'On: Implement feature 152', at: Date.now() },
        agentName: 'Antigravity CLI',
        sessionId: 'agy-152-1',
        rawNote: { hookEventName: 'PreInvocation', conversationId: 'agy-152-1', lastUserInput: 'Implement feature 152' },
      })
    }, 15)
    setTimeout(() => {
      h.cliAgents.handleHookNote(started.terminalId, {
        status: { activity: 'done', detail: 'Finished', at: Date.now() },
        agentName: 'Antigravity CLI',
        sessionId: 'agy-152-1',
        rawNote: { hookEventName: 'Stop', conversationId: 'agy-152-1', fullyIdle: true },
      })
    }, 45)

    const waitedDone = await h.runtime.waitSession(started.cliAgentId, {
      timeoutMs: 2_000,
      until: 'idle_or_ended',
    })
    expect(waitedDone.timedOut).toBe(false)
    expect(waitedDone.lifecycle).toBe('idle')
    expect(waitedDone.liveActivity).toBe('done')
    expect(waitedDone.pendingTurn).toBe(false)
    expect(waitedDone.recentTurnCompletions.at(-1)?.status).toBe('done')

    // Subsequent wait on an already-idle completed session resolves immediately.
    const waitedIdleAgain = await h.runtime.waitSession(started.cliAgentId, {
      timeoutMs: 2_000,
      until: 'idle_or_ended',
    })
    expect(waitedIdleAgain.timedOut).toBe(false)
    expect(waitedIdleAgain.lifecycle).toBe('idle')

    // Follow-up sendMessage now succeeds and causes an immediate waitSession to wait for follow-up completion.
    const sent = await h.runtime.sendMessage(started.cliAgentId, 'Run tests now', bot152)
    expect(sent.accepted).toBe(true)
    expect(sent.status).toBe('working')

    const followUpTimedOut = await h.runtime.waitSession(started.cliAgentId, {
      timeoutMs: 30,
      until: 'idle_or_ended',
    })
    expect(followUpTimedOut.timedOut).toBe(true)
    expect(followUpTimedOut.lifecycle).toBe('working')
    expect(followUpTimedOut.pendingTurn).toBe(true)

    setTimeout(() => {
      h.cliAgents.handleHookNote(started.terminalId, {
        status: { activity: 'done', detail: 'Finished', at: Date.now() },
        agentName: 'Antigravity CLI',
        sessionId: 'agy-152-1',
        rawNote: { hookEventName: 'Stop', conversationId: 'agy-152-1', fullyIdle: true },
      })
    }, 15)
    const followUpDone = await h.runtime.waitSession(started.cliAgentId, {
      timeoutMs: 2_000,
      until: 'idle_or_ended',
    })
    expect(followUpDone.timedOut).toBe(false)
    expect(followUpDone.lifecycle).toBe('idle')
    expect(followUpDone.liveActivity).toBe('done')
    expect(followUpDone.pendingTurn).toBe(false)

    // 2. Startup/auth failure hook BEFORE working (e.g. oauth_org_not_allowed) resolves promptly!
    const authFail = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        worktreePath: h.repo.dir,
        template: 'Antigravity Runtime Template',
        task: 'Task hitting auth failure',
      },
      bot152,
    )
    setTimeout(() => {
      h.cliAgents.handleHookNote(authFail.terminalId, {
        status: { activity: 'ready', detail: 'Waiting for a task', at: Date.now() },
        agentName: 'Antigravity CLI',
        sessionId: 'agy-auth-fail',
        rawNote: { hookEventName: 'SessionStart', conversationId: 'agy-auth-fail' },
      })
    }, 10)
    setTimeout(() => {
      h.cliAgents.handleHookNote(authFail.terminalId, {
        status: { activity: 'failed', detail: 'oauth_org_not_allowed', at: Date.now() },
        agentName: 'Antigravity CLI',
        sessionId: 'agy-auth-fail',
        rawNote: {
          hookEventName: 'Stop',
          conversationId: 'agy-auth-fail',
          terminationReason: 'error',
          error: 'oauth_org_not_allowed',
          fullyIdle: true,
        },
      })
    }, 25)

    const waitedAuthFail = await h.runtime.waitSession(authFail.cliAgentId, {
      timeoutMs: 2_000,
      until: 'idle_or_ended',
    })
    expect(waitedAuthFail.timedOut).toBe(false)
    expect(waitedAuthFail.lifecycle).toBe('idle')
    expect(waitedAuthFail.liveActivity).toBe('failed')
    expect(waitedAuthFail.pendingTurn).toBe(false)
    expect(waitedAuthFail.activity).toContain('oauth_org_not_allowed')
    expect(waitedAuthFail.recentTurnCompletions.at(-1)).toMatchObject({
      status: 'failed',
      error: 'oauth_org_not_allowed',
    })

    // 3. Process exit before working resolves promptly as ended with exitCode!
    const crashStart = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        worktreePath: h.repo.dir,
        template: 'Claude Runtime Template',
        task: 'Process crashes on boot',
      },
      bot152,
    )
    setTimeout(() => {
      h.terminal.simulateExit(crashStart.terminalId, 1, 'auth_failed')
    }, 20)
    const waitedCrash = await h.runtime.waitSession(crashStart.cliAgentId, {
      timeoutMs: 2_000,
      until: 'idle_or_ended',
    })
    expect(waitedCrash.timedOut).toBe(false)
    expect(waitedCrash.lifecycle).toBe('ended')
    expect(waitedCrash.exitCode).toBe(1)
    expect(waitedCrash.exitReason).toBe('auth_failed')
    expect(waitedCrash.pendingTurn).toBe(false)
  })

  it('handles interactive no-task launch, status_change startup wakeups, resume-with-message readiness gating, and non-hook transcript turn_completed', async () => {
    const h = await createRuntimeHarness({ installedAgents: ['claude', 'codex'] })
    // Interactive no-task launches are an owner/human contract; bots must provide a task.
    const botInteractive: CliAgentCaller = { kind: 'owner' }
    const botResume: CliAgentCaller = { kind: 'owner' }

    // 1. Interactive launch without a task: rejects sendMessage while booting, wakes status_change,
    // resolves idle_or_ended on SessionStart ready, and accepts sendMessage afterwards.
    const interactive = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        worktreePath: h.repo.dir,
        agent: 'claude',
      },
      botInteractive,
    )
    expect(h.runtime.getLiveInfo(interactive.cliAgentId)).toMatchObject({
      startupState: 'booting',
      pendingTurn: false,
    })
    await expect(h.runtime.sendMessage(interactive.cliAgentId, 'Hello early', botInteractive)).rejects.toMatchObject({
      code: 'starting',
      details: expect.objectContaining({ lifecycle: 'starting', startupState: 'booting' }),
    })

    // status_change wakes on SessionStart ready transition.
    setTimeout(() => {
      h.cliAgents.handleHookNote(interactive.terminalId, {
        status: { activity: 'ready', detail: 'Waiting for a task', at: Date.now() },
        agentName: 'Claude Code',
        sessionId: 'claude-interactive-1',
        rawNote: { hook_event_name: 'SessionStart', session_id: 'claude-interactive-1' },
      })
    }, 15)
    const wokeStartup = await h.runtime.waitSession(interactive.cliAgentId, {
      timeoutMs: 2_000,
      until: 'status_change',
    })
    expect(wokeStartup.timedOut).toBe(false)
    expect(wokeStartup.changed).toBe(true)
    expect(wokeStartup.lifecycle).toBe('idle')
    expect(wokeStartup.liveActivity).toBe('ready')
    expect(wokeStartup.startupState).toBe('ready')

    // idle_or_ended now resolves immediately as idle/ready.
    const interactiveIdle = await h.runtime.waitSession(interactive.cliAgentId, {
      timeoutMs: 2_000,
      until: 'idle_or_ended',
    })
    expect(interactiveIdle.timedOut).toBe(false)
    expect(interactiveIdle.lifecycle).toBe('idle')
    expect(interactiveIdle.liveActivity).toBe('ready')

    // sendMessage now succeeds!
    const sentInteractive = await h.runtime.sendMessage(interactive.cliAgentId, 'Start auditing', botInteractive)
    expect(sentInteractive.accepted).toBe(true)
    expect(sentInteractive.status).toBe('working')

    // 2. Resume with initial message waits for real SessionStart ready hook before writing message!
    await h.runtime.stopSession(interactive.cliAgentId, undefined, botInteractive)
    const hResume = await createRuntimeHarness({
      installedAgents: ['claude'],
      timings: { resumeMessageReadyTimeoutMs: 2_000, resumeMessageFallbackDelayMs: 500 },
    })
    const baseSess = await hResume.runtime.startSession(
      {
        repoPath: hResume.repo.dir,
        worktreePath: hResume.repo.dir,
        agent: 'claude',
      },
      botResume,
    )
    hResume.cliAgents.handleHookNote(baseSess.terminalId, {
      status: { activity: 'ready', detail: 'Ready', at: Date.now() },
      agentName: 'Claude Code',
      sessionId: 'claude-resume-ready',
    })
    await hResume.runtime.stopSession(baseSess.cliAgentId, undefined, botResume)

    let resumeResolved = false
    const resumePromise = hResume.runtime
      .resumeSession(
        {
          cliAgentId: baseSess.cliAgentId,
          message: 'Deliver only after ready',
        },
        botResume,
      )
      .then((res) => {
        resumeResolved = true
        return res
      })

    await waitUntil(() => {
      const tid = hResume.cliAgents.getTerminalIdForAgent(baseSess.cliAgentId)
      return Boolean(tid && hResume.terminal.sessions.get(tid)?.startupCommands.length)
    })
    await new Promise((r) => setTimeout(r, 30))
    // Must still be waiting for SessionStart ready — NOT written immediately!
    expect(resumeResolved).toBe(false)
    const resumeTermId = hResume.cliAgents.getTerminalIdForAgent(baseSess.cliAgentId)!
    const resumeTerm = hResume.terminal.sessions.get(resumeTermId)!
    expect(resumeTerm.writes.some((w) => w.includes('Deliver only after ready'))).toBe(false)

    // Emit SessionStart ready -> resume writes message and resolves promptly!
    hResume.cliAgents.handleHookNote(resumeTermId, {
      status: { activity: 'ready', detail: 'Waiting for a task', at: Date.now() },
      agentName: 'Claude Code',
      sessionId: 'claude-resume-ready',
      rawNote: { hook_event_name: 'SessionStart', source: 'resume', session_id: 'claude-resume-ready' },
    })
    const resumed = await resumePromise
    expect(resumed.messageSent).toBe(true)
    expect(resumed.status).toBe('working')
    expect(resumeTerm.writes.some((w) => w.includes('Deliver only after ready'))).toBe(true)

    // Immediate waitSession(idle_or_ended) must NOT false-resolve before the resumed follow-up turn finishes,
    // and sendMessage must reject as busy while the resumed follow-up turn is pending.
    await expect(hResume.runtime.sendMessage(baseSess.cliAgentId, 'Concurrent follow-up', botResume)).rejects.toMatchObject({
      code: 'busy',
    })
    const waitWhileResumedTurnPending = await hResume.runtime.waitSession(baseSess.cliAgentId, {
      timeoutMs: 35,
      until: 'idle_or_ended',
    })
    expect(waitWhileResumedTurnPending.timedOut).toBe(true)
    expect(waitWhileResumedTurnPending.lifecycle).toBe('working')
    expect(waitWhileResumedTurnPending.status).toBe('working')

    // Once the resumed follow-up turn runs (UserPromptSubmit -> Stop), waitSession resolves cleanly.
    setTimeout(() => {
      hResume.cliAgents.handleHookNote(resumeTermId, {
        status: { activity: 'working', detail: 'On: Deliver only after ready', at: Date.now() },
        agentName: 'Claude Code',
        sessionId: 'claude-resume-ready',
        rawNote: { hook_event_name: 'UserPromptSubmit', session_id: 'claude-resume-ready', prompt: 'Deliver only after ready' },
      })
    }, 10)
    setTimeout(() => {
      hResume.cliAgents.handleHookNote(resumeTermId, {
        status: { activity: 'done', detail: 'Finished', at: Date.now() },
        agentName: 'Claude Code',
        sessionId: 'claude-resume-ready',
        rawNote: { hook_event_name: 'Stop', session_id: 'claude-resume-ready', last_assistant_message: 'Resumed follow-up complete.' },
      })
    }, 25)

    const waitedResumedDone = await hResume.runtime.waitSession(baseSess.cliAgentId, {
      timeoutMs: 2_000,
      until: 'idle_or_ended',
    })
    expect(waitedResumedDone.timedOut).toBe(false)
    expect(waitedResumedDone.lifecycle).toBe('idle')
    expect(waitedResumedDone.liveActivity).toBe('done')
    expect(waitedResumedDone.recentTurnCompletions.at(-1)?.status).toBe('done')

    // 3. Non-hook harness (codex without status hooks) resolves waitSession via transcript turn_completed!
    const codexTranscript = path.join(h.dataDir, 'codex-session.jsonl')
    await fs.writeFile(
      codexTranscript,
      `${JSON.stringify({
        timestamp: '2026-12-27T01:00:00Z',
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Run codex check' }] },
      })}\n`,
    )
    const codexStart = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        worktreePath: h.repo.dir,
        template: 'Codex Runtime Template',
        task: 'Run codex check',
      },
      { kind: 'bot', botId: 'bot-codex' },
    )
    // Register transcript path with a metadata-only hook note (no status field -> simulates non-hook transcript capture).
    h.cliAgents.handleHookNote(codexStart.terminalId, {
      agentName: 'Codex',
      sessionId: 'codex-sess-1',
      rawNote: { transcript_path: codexTranscript, session_id: 'codex-sess-1' },
    })
    await h.cliAgents.syncAgentTranscript(codexStart.cliAgentId)

    // While turn is not yet completed in transcript, waitSession does NOT falsely resolve!
    const codexStillRunning = await h.runtime.waitSession(codexStart.cliAgentId, {
      timeoutMs: 35,
      until: 'idle_or_ended',
    })
    expect(codexStillRunning.timedOut).toBe(true)
    expect(codexStillRunning.lifecycle).toBe('working')

    // Append assistant response + task_complete to transcript -> sync commits agent_turn_completed -> waitSession resolves!
    setTimeout(() => {
      void fs
        .appendFile(
          codexTranscript,
          [
            JSON.stringify({
              timestamp: '2026-12-27T01:00:05Z',
              type: 'response_item',
              payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Codex finished cleanly.' }] },
            }),
            JSON.stringify({
              timestamp: '2026-12-27T01:00:06Z',
              type: 'event_msg',
              payload: { type: 'task_complete', turn_id: 'codex-turn-1' },
            }),
          ].join('\n') + '\n',
        )
        .then(() => h.cliAgents.syncAgentTranscript(codexStart.cliAgentId))
    }, 20)

    const codexDone = await h.runtime.waitSession(codexStart.cliAgentId, {
      timeoutMs: 2_000,
      until: 'idle_or_ended',
    })
    expect(codexDone.timedOut).toBe(false)
    expect(codexDone.lifecycle).toBe('idle')
    expect(codexDone.liveActivity).toBe('done')
    expect(codexDone.recentMessages.some((m) => m.role === 'assistant' && m.text.includes('Codex finished cleanly.'))).toBe(true)
    expect(codexDone.recentTurnCompletions.at(-1)).toMatchObject({ status: 'done' })
  })
})

describe('managed Antigravity startup verification', () => {
  const raw167ReadyScreen =
    '\x1b[2J\x1b[1;1HAntigravity CLI 1.6.7\r\n' +
    '│ Auto is now the default agent mode\r\n' +
    '│ Press Shift+Tab to switch agent modes\r\n' +
    '│ esc to dismiss\r\n\r\n› $'

  it('times out non-destructively, rejects prompts while unverified, and recovers on late PTY readiness', async () => {
    const h = await createRuntimeHarness({
      installedAgents: ['antigravity'],
      timings: { startupReadinessTimeoutMs: 30, runWhenReadyFallbackMs: 5 },
    })
    const caller: CliAgentCaller = { kind: 'owner' }
    const started = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        worktreePath: h.repo.dir,
        agent: 'antigravity',
      },
      caller,
    )
    expect(h.runtime.getLiveInfo(started.cliAgentId)).toMatchObject({ startupState: 'booting', live: true })

    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(h.runtime.getLiveInfo(started.cliAgentId)).toMatchObject({ startupState: 'unverified', live: true })
    expect(h.terminal.isLive(started.terminalId)).toBe(true)
    const writesBefore = [...h.terminal.sessions.get(started.terminalId)!.writes]
    await expect(h.runtime.sendMessage(started.cliAgentId, 'must not be written', caller)).rejects.toMatchObject({
      code: 'starting',
      details: expect.objectContaining({ startupState: 'unverified', promptWritten: false }),
    })
    expect(h.terminal.sessions.get(started.terminalId)!.writes).toEqual(writesBefore)

    h.terminal.emitOutput(started.terminalId, raw167ReadyScreen)
    await waitUntil(() => h.runtime.getLiveInfo(started.cliAgentId).startupState === 'ready')
    expect(h.runtime.getLiveInfo(started.cliAgentId)).toMatchObject({ liveActivity: 'ready', live: true })
    expect((await h.cliAgents.cliAgentsApi.get(started.cliAgentId))?.activity).toBe('Waiting for a task')
    await expect(h.runtime.sendMessage(started.cliAgentId, 'late legitimate prompt', caller)).resolves.toMatchObject({
      accepted: true,
    })
    await h.runtime.stopSession(started.cliAgentId, undefined, caller)
  })

  it('resumes Antigravity with a message through PTY readiness without SessionStart', async () => {
    const h = await createRuntimeHarness({
      installedAgents: ['antigravity'],
      timings: {
        resumeMessageReadyTimeoutMs: 500,
        startupReadinessTimeoutMs: 500,
        runWhenReadyFallbackMs: 5,
      },
    })
    const caller: CliAgentCaller = { kind: 'owner' }
    const base = await h.runtime.startSession(
      { repoPath: h.repo.dir, worktreePath: h.repo.dir, agent: 'antigravity' },
      caller,
    )
    h.cliAgents.handleHookNote(base.terminalId, {
      status: { activity: 'ready', detail: 'Ready', at: Date.now() },
      agentName: 'Antigravity CLI',
      sessionId: 'agy-resume-pty',
      rawNote: { hook_event_name: 'SessionStart', session_id: 'agy-resume-pty' },
    })
    await h.runtime.stopSession(base.cliAgentId, undefined, caller)

    const hookSpy = vi.spyOn(h.cliAgents, 'handleHookNote')
    const resumePromise = h.runtime.resumeSession(
      { cliAgentId: base.cliAgentId, message: 'Resume follow-up' },
      caller,
    )
    await waitUntil(() => {
      const terminalId = h.cliAgents.getTerminalIdForAgent(base.cliAgentId)
      return Boolean(terminalId && h.terminal.sessions.get(terminalId)?.startupCommands.length)
    })
    const terminalId = h.cliAgents.getTerminalIdForAgent(base.cliAgentId)!
    // This is the observed interactive ready screen, not a SessionStart hook.
    h.terminal.emitOutput(terminalId, raw167ReadyScreen)

    const resumed = await resumePromise
    expect(resumed).toMatchObject({ messageSent: true, startupState: 'ready', pendingTurn: true })
    expect(h.terminal.sessions.get(terminalId)!.writes.some((write) => write.includes('Resume follow-up'))).toBe(true)
    expect(
      hookSpy.mock.calls.some(
        ([, note]) => note.rawNote?.hook_event_name === 'SessionStart' || note.rawNote?.hookEventName === 'SessionStart',
      ),
    ).toBe(false)
    hookSpy.mockRestore()
    await h.runtime.stopSession(base.cliAgentId, undefined, caller)
  })

  it('applies the bounded unverified timeout to interactive launches without PTY promotion', async () => {
    const h = await createRuntimeHarness({
      installedAgents: ['claude'],
      timings: { startupReadinessTimeoutMs: 30, runWhenReadyFallbackMs: 5 },
    })
    const caller: CliAgentCaller = { kind: 'owner' }
    const started = await h.runtime.startSession(
      { repoPath: h.repo.dir, worktreePath: h.repo.dir, agent: 'claude' },
      caller,
    )
    await waitUntil(() => h.runtime.getLiveInfo(started.cliAgentId).startupState === 'unverified')
    expect(h.runtime.getLiveInfo(started.cliAgentId)).toMatchObject({ live: true, liveActivity: null })
    expect(h.terminal.isLive(started.terminalId)).toBe(true)
    await expect(h.runtime.sendMessage(started.cliAgentId, 'not yet', caller)).rejects.toMatchObject({
      code: 'starting',
      details: expect.objectContaining({ startupState: 'unverified', promptWritten: false }),
    })
    h.cliAgents.handleHookNote(started.terminalId, {
      status: { activity: 'ready', detail: 'Ready', at: Date.now() },
      agentName: 'Claude Code',
      sessionId: 'claude-generic-timeout',
      rawNote: { hook_event_name: 'SessionStart', session_id: 'claude-generic-timeout' },
    })
    await waitUntil(() => h.runtime.getLiveInfo(started.cliAgentId).startupState === 'ready')
    await h.runtime.stopSession(started.cliAgentId, undefined, caller)
  })

  it('returns an unsent unverified resume result without a fallback prompt write', async () => {
    const h = await createRuntimeHarness({
      installedAgents: ['claude'],
      timings: { resumeMessageReadyTimeoutMs: 30, runWhenReadyFallbackMs: 5 },
    })
    const caller: CliAgentCaller = { kind: 'owner' }
    const base = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        worktreePath: h.repo.dir,
        agent: 'claude',
        task: 'Create a resumable session',
      },
      caller,
    )
    h.cliAgents.handleHookNote(base.terminalId, {
      status: { activity: 'ready', detail: 'Ready', at: Date.now() },
      agentName: 'Claude Code',
      sessionId: 'claude-resume-timeout',
    })
    await h.runtime.stopSession(base.cliAgentId, undefined, caller)

    const resumed = await h.runtime.resumeSession(
      { cliAgentId: base.cliAgentId, message: 'Do not use the old fallback' },
      caller,
    )
    expect(resumed).toMatchObject({ messageSent: false, startupState: 'unverified' })
    expect(h.terminal.isLive(resumed.terminalId)).toBe(true)
    const terminal = h.terminal.sessions.get(resumed.terminalId)!
    expect(terminal.writes.some((write) => write.includes('Do not use the old fallback'))).toBe(false)

    h.cliAgents.handleHookNote(resumed.terminalId, {
      status: { activity: 'ready', detail: 'Ready after timeout', at: Date.now() },
      agentName: 'Claude Code',
      sessionId: 'claude-resume-timeout',
      rawNote: { hook_event_name: 'SessionStart', source: 'resume', session_id: 'claude-resume-timeout' },
    })
    await waitUntil(() => h.runtime.getLiveInfo(base.cliAgentId).startupState === 'ready')
    expect(terminal.writes.some((write) => write.includes('Do not use the old fallback'))).toBe(false)
    await expect(h.runtime.sendMessage(base.cliAgentId, 'A new prompt after recovery', caller)).resolves.toMatchObject({
      accepted: true,
    })
    await h.runtime.stopSession(base.cliAgentId, undefined, caller)
    await new Promise((resolve) => setTimeout(resolve, 50))
  })

  it('keeps prompt submission retryable when the SQLite working transition fails', async () => {
    const h = await createRuntimeHarness({ installedAgents: ['claude'] })
    const caller: CliAgentCaller = { kind: 'owner' }
    const started = await h.runtime.startSession(
      { repoPath: h.repo.dir, worktreePath: h.repo.dir, agent: 'claude' },
      caller,
    )
    h.cliAgents.handleHookNote(started.terminalId, {
      status: { activity: 'ready', detail: 'Ready', at: Date.now() },
      agentName: 'Claude Code',
      sessionId: 'claude-commit-retry',
    })
    const writesBefore = [...h.terminal.sessions.get(started.terminalId)!.writes]
    const spy = vi.spyOn(h.cliAgents, 'markPromptSubmitted').mockReturnValue(null)
    await expect(h.runtime.sendMessage(started.cliAgentId, 'retry me', caller)).rejects.toMatchObject({
      code: 'operation_failed',
      details: expect.objectContaining({ promptWritten: false }),
    })
    expect(h.terminal.sessions.get(started.terminalId)!.writes).toEqual(writesBefore)
    spy.mockRestore()
    await expect(h.runtime.sendMessage(started.cliAgentId, 'retry me', caller)).resolves.toMatchObject({ accepted: true })
    await h.runtime.stopSession(started.cliAgentId, undefined, caller)
  })

  it('revalidates working and waiting hooks after a deferred messages read before writing a follow-up', async () => {
    for (const activity of ['working', 'waiting'] as const) {
      const h = await createRuntimeHarness({ installedAgents: ['claude'] })
      const caller: CliAgentCaller = { kind: 'owner' }
      const started = await h.runtime.startSession(
        { repoPath: h.repo.dir, worktreePath: h.repo.dir, agent: 'claude' },
        caller,
      )
      h.cliAgents.handleHookNote(started.terminalId, {
        status: { activity: 'ready', detail: 'Ready', at: Date.now() },
        agentName: 'Claude Code',
        sessionId: `claude-deferred-${activity}`,
      })
      await waitUntil(() => h.runtime.getLiveInfo(started.cliAgentId).startupState === 'ready')

      let releaseMessages = () => {}
      let notifyMessagesStarted = () => {}
      const messagesGate = new Promise<void>((resolve) => {
        releaseMessages = resolve
      })
      const messagesStarted = new Promise<void>((resolve) => {
        notifyMessagesStarted = resolve
      })
      const originalMessages = h.cliAgents.cliAgentsApi.messages
      const messagesSpy = vi
        .spyOn(h.cliAgents.cliAgentsApi, 'messages')
        .mockImplementationOnce(async (agentId, queryOptions) => {
          notifyMessagesStarted()
          await messagesGate
          return originalMessages(agentId, queryOptions)
        })
      const writeSpy = vi.spyOn(h.terminal, 'writePrompt')
      const sendPromise = h.runtime.sendMessage(started.cliAgentId, `must not overwrite ${activity}`, caller)
      await messagesStarted

      // Simulate a real hook arriving while sendMessage is awaiting SQLite.
      h.cliAgents.handleHookNote(started.terminalId, {
        status: {
          activity,
          detail: activity === 'working' ? 'Working on another turn' : 'Needs permission',
          at: Date.now(),
        },
        agentName: 'Claude Code',
        sessionId: `claude-deferred-${activity}`,
        rawNote: { hook_event_name: activity === 'working' ? 'PreToolUse' : 'Notification' },
      })
      const rejection = expect(sendPromise).rejects.toMatchObject({
        code: activity === 'working' ? 'busy' : 'waiting',
        details: expect.objectContaining({ promptWritten: false }),
      })
      releaseMessages()
      await rejection

      expect(writeSpy).not.toHaveBeenCalled()
      expect(h.runtime.getLiveInfo(started.cliAgentId)).toMatchObject({
        liveActivity: activity,
        pendingTurn: false,
      })
      messagesSpy.mockRestore()
      writeSpy.mockRestore()
      await h.runtime.stopSession(started.cliAgentId, undefined, caller)
    }
  })

  it('revalidates an ended session after a deferred messages read before writing a follow-up', async () => {
    const h = await createRuntimeHarness({ installedAgents: ['claude'] })
    const caller: CliAgentCaller = { kind: 'owner' }
    const started = await h.runtime.startSession(
      { repoPath: h.repo.dir, worktreePath: h.repo.dir, agent: 'claude' },
      caller,
    )
    h.cliAgents.handleHookNote(started.terminalId, {
      status: { activity: 'ready', detail: 'Ready', at: Date.now() },
      agentName: 'Claude Code',
      sessionId: 'claude-deferred-ended',
    })
    await waitUntil(() => h.runtime.getLiveInfo(started.cliAgentId).startupState === 'ready')

    let releaseMessages = () => {}
    let notifyMessagesStarted = () => {}
    const messagesGate = new Promise<void>((resolve) => {
      releaseMessages = resolve
    })
    const messagesStarted = new Promise<void>((resolve) => {
      notifyMessagesStarted = resolve
    })
    const originalMessages = h.cliAgents.cliAgentsApi.messages
    const messagesSpy = vi
      .spyOn(h.cliAgents.cliAgentsApi, 'messages')
      .mockImplementationOnce(async (agentId, queryOptions) => {
        notifyMessagesStarted()
        await messagesGate
        return originalMessages(agentId, queryOptions)
      })
    const writeSpy = vi.spyOn(h.terminal, 'writePrompt')
    const sendPromise = h.runtime.sendMessage(started.cliAgentId, 'must not write after ending', caller)
    await messagesStarted
    await h.runtime.stopSession(started.cliAgentId, undefined, caller)

    const rejection = expect(sendPromise).rejects.toMatchObject({
      code: 'ended',
      details: expect.objectContaining({ promptWritten: false }),
    })
    releaseMessages()
    await rejection
    expect(writeSpy).not.toHaveBeenCalled()
    expect(h.runtime.getLiveInfo(started.cliAgentId).live).toBe(false)
    messagesSpy.mockRestore()
    writeSpy.mockRestore()
  })

  it('leaves the one-shot PTY readiness transition retryable after a failed commit', async () => {
    const h = await createRuntimeHarness({
      installedAgents: ['antigravity'],
      timings: { startupReadinessTimeoutMs: 500 },
    })
    const caller: CliAgentCaller = { kind: 'owner' }
    const started = await h.runtime.startSession(
      { repoPath: h.repo.dir, worktreePath: h.repo.dir, agent: 'antigravity' },
      caller,
    )
    const spy = vi.spyOn(h.cliAgents, 'handleHookNote').mockImplementationOnce(() => undefined)
    h.terminal.emitOutput(started.terminalId, raw167ReadyScreen)
    expect(h.runtime.getLiveInfo(started.cliAgentId).startupState).toBe('booting')
    spy.mockRestore()
    h.terminal.emitOutput(started.terminalId, raw167ReadyScreen)
    await waitUntil(() => h.runtime.getLiveInfo(started.cliAgentId).startupState === 'ready')
    await h.runtime.stopSession(started.cliAgentId, undefined, caller)
  })

  it('publishes pending initial task state through boot-time SessionStart', async () => {
    const h = await createRuntimeHarness({ installedAgents: ['antigravity'] })
    const caller: CliAgentCaller = { kind: 'owner' }
    const statuses: Array<{ cliAgentId?: string; startupState?: string; pendingTurn?: boolean }> = []
    h.eventBus.subscribe('agent.status', (event) => {
      statuses.push(event)
    })
    const started = await h.runtime.startSession(
      { repoPath: h.repo.dir, worktreePath: h.repo.dir, agent: 'antigravity', task: 'Pending initial task' },
      caller,
    )
    h.cliAgents.handleHookNote(started.terminalId, {
      status: { activity: 'ready', detail: 'Waiting for a task', at: Date.now() },
      agentName: 'Antigravity CLI',
      sessionId: 'agy-pending-renderer',
      rawNote: { hook_event_name: 'SessionStart', session_id: 'agy-pending-renderer' },
    })
    await waitUntil(() =>
      statuses.some((event) => event.cliAgentId === started.cliAgentId && event.startupState === 'ready'),
    )
    expect(
      statuses.find((event) => event.cliAgentId === started.cliAgentId && event.startupState === 'ready'),
    ).toMatchObject({
      startupState: 'ready',
      pendingTurn: true,
    })
    expect(h.runtime.getLiveInfo(started.cliAgentId).pendingTurn).toBe(true)
    await h.runtime.stopSession(started.cliAgentId, undefined, caller)
  })

  it('rejects working and approval-waiting resume targets without writing the message', async () => {
    for (const activity of ['working', 'waiting'] as const) {
      const h = await createRuntimeHarness({
        installedAgents: ['claude'],
        timings: { resumeMessageReadyTimeoutMs: 500, runWhenReadyFallbackMs: 5 },
      })
      const caller: CliAgentCaller = { kind: 'owner' }
      const base = await h.runtime.startSession(
        { repoPath: h.repo.dir, worktreePath: h.repo.dir, agent: 'claude' },
        caller,
      )
      h.cliAgents.handleHookNote(base.terminalId, {
        status: { activity: 'ready', detail: 'Ready', at: Date.now() },
        agentName: 'Claude Code',
        sessionId: `claude-resume-${activity}`,
      })
      await h.runtime.stopSession(base.cliAgentId, undefined, caller)

      const resumePromise = h.runtime.resumeSession(
        { cliAgentId: base.cliAgentId, message: `must not write ${activity}` },
        caller,
      )
      const rejection = expect(resumePromise).rejects.toMatchObject({
        code: 'busy',
        details: expect.objectContaining({ promptWritten: false }),
      })
      await waitUntil(() => {
        const terminalId = h.cliAgents.getTerminalIdForAgent(base.cliAgentId)
        return Boolean(terminalId && h.terminal.sessions.get(terminalId)?.startupCommands.length)
      })
      const terminalId = h.cliAgents.getTerminalIdForAgent(base.cliAgentId)!
      h.cliAgents.handleHookNote(terminalId, {
        status: { activity, detail: activity === 'working' ? 'Working on resumed task' : 'Needs permission', at: Date.now() },
        agentName: 'Claude Code',
        sessionId: `claude-resume-${activity}`,
        rawNote: { hook_event_name: activity === 'working' ? 'UserPromptSubmit' : 'Notification' },
      })
      await rejection
      const terminal = h.terminal.sessions.get(terminalId)!
      expect(terminal.writes.some((write) => write.includes(`must not write ${activity}`))).toBe(false)
      await h.runtime.stopSession(base.cliAgentId, undefined, caller).catch(() => undefined)
    }
  })

  it('does not publish turn completion when its SQLite commit fails and retries later', async () => {
    const h = await createRuntimeHarness({ installedAgents: ['codex'] })
    const caller: CliAgentCaller = { kind: 'owner' }
    const started = await h.runtime.startSession(
      { repoPath: h.repo.dir, worktreePath: h.repo.dir, agent: 'codex', task: 'Run codex check' },
      caller,
    )
    const transcriptPath = path.join(h.dataDir, 'codex-turn-retry.jsonl')
    await fs.writeFile(
      transcriptPath,
      `${JSON.stringify({
        timestamp: '2026-12-27T01:00:00Z',
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Run codex check' }] },
      })}\n`,
    )
    h.cliAgents.handleHookNote(started.terminalId, {
      agentName: 'Codex',
      sessionId: 'codex-turn-retry',
      rawNote: { transcript_path: transcriptPath, session_id: 'codex-turn-retry' },
    })
    await h.cliAgents.syncAgentTranscript(started.cliAgentId)
    const spy = vi.spyOn(h.cliAgents, 'markTurnCompleted').mockReturnValue(null)
    await fs.appendFile(
      transcriptPath,
      `${JSON.stringify({
        timestamp: '2026-12-27T01:00:05Z',
        type: 'response_item',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Codex finished' }] },
      })}\n${JSON.stringify({
        timestamp: '2026-12-27T01:00:06Z',
        type: 'event_msg',
        payload: { type: 'task_complete', turn_id: 'codex-turn-retry-1' },
      })}\n`,
    )
    await h.cliAgents.syncAgentTranscript(started.cliAgentId)
    const failedSnapshot = await h.runtime.getSessionSnapshot(started.cliAgentId)
    expect(failedSnapshot).toMatchObject({ pendingTurn: true })
    expect(failedSnapshot?.record.status).toBe('working')
    expect(failedSnapshot?.liveActivity).not.toBe('done')
    spy.mockRestore()
    const recoveredSnapshot = await h.runtime.getSessionSnapshot(started.cliAgentId)
    expect(recoveredSnapshot).toMatchObject({ pendingTurn: false, lifecycle: 'idle', liveActivity: 'done' })
    await h.runtime.stopSession(started.cliAgentId, undefined, caller)
  })

  it('times out placeholder-only custom interactive launches as unverified', async () => {
    const h = await createRuntimeHarness({
      installedAgents: ['claude'],
      timings: { startupReadinessTimeoutMs: 30, runWhenReadyFallbackMs: 5 },
    })
    const caller: CliAgentCaller = { kind: 'owner' }
    const started = await h.runtime.startSession(
      { repoPath: h.repo.dir, worktreePath: h.repo.dir, agent: 'custom', command: '{task}' },
      caller,
    )
    expect(started.startupState).toBe('booting')
    expect(h.terminal.sessions.get(started.terminalId)!.startupCommands).toHaveLength(0)
    await waitUntil(() => h.runtime.getLiveInfo(started.cliAgentId).startupState === 'unverified')
    expect(h.runtime.getLiveInfo(started.cliAgentId)).toMatchObject({ live: true })
    await expect(h.runtime.sendMessage(started.cliAgentId, 'not yet', caller)).rejects.toMatchObject({
      code: 'starting',
      details: expect.objectContaining({ startupState: 'unverified', promptWritten: false }),
    })
    await h.runtime.stopSession(started.cliAgentId, undefined, caller)
  })

  it('retains the owner custom-command ready transition only for a non-empty startup command', async () => {
    const h = await createRuntimeHarness()
    const caller: CliAgentCaller = { kind: 'owner' }
    const started = await h.runtime.startSession(
      { repoPath: h.repo.dir, worktreePath: h.repo.dir, agent: 'custom', command: 'printf ready' },
      caller,
    )
    expect(started.startupState).toBe('ready')
    expect(h.runtime.getLiveInfo(started.cliAgentId)).toMatchObject({ startupState: 'ready', live: true })
    await h.runtime.stopSession(started.cliAgentId, undefined, caller)
  })

  it('does not let a status-less harness hook authorize PTY promotion', async () => {
    const h = await createRuntimeHarness({
      installedAgents: ['antigravity'],
      timings: { startupReadinessTimeoutMs: 30, runWhenReadyFallbackMs: 5 },
    })
    const caller: CliAgentCaller = { kind: 'owner' }
    const started = await h.runtime.startSession(
      { repoPath: h.repo.dir, worktreePath: h.repo.dir, agent: 'antigravity' },
      caller,
    )
    h.cliAgents.handleHookNote(started.terminalId, {
      rawNote: { hook_event_name: 'SessionStart', session_id: 'agy-status-less-hook' },
    })
    h.terminal.emitOutput(started.terminalId, raw167ReadyScreen)
    await waitUntil(() => h.runtime.getLiveInfo(started.cliAgentId).startupState === 'unverified')
    expect(h.runtime.getLiveInfo(started.cliAgentId).startupState).not.toBe('ready')
    await h.runtime.stopSession(started.cliAgentId, undefined, caller)
  })

  it('does not use PTY readiness to complete a task-bearing launch', async () => {
    const h = await createRuntimeHarness({ installedAgents: ['antigravity'] })
    const caller: CliAgentCaller = { kind: 'owner' }
    const started = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        worktreePath: h.repo.dir,
        agent: 'antigravity',
        task: 'Initial task must wait for a real turn signal',
      },
      caller,
    )
    h.terminal.emitOutput(started.terminalId, raw167ReadyScreen)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(h.runtime.getLiveInfo(started.cliAgentId).startupState).not.toBe('ready')
    expect(h.runtime.getLiveInfo(started.cliAgentId).pendingTurn).toBe(true)
    h.cliAgents.handleHookNote(started.terminalId, {
      status: { activity: 'working', detail: 'On: Initial task', at: Date.now() },
      agentName: 'Antigravity CLI',
      sessionId: 'agy-task-1',
      rawNote: { hook_event_name: 'PreInvocation', session_id: 'agy-task-1' },
    })
    expect(h.runtime.getLiveInfo(started.cliAgentId)).toMatchObject({ startupState: 'ready', liveActivity: 'working' })
    await h.runtime.stopSession(started.cliAgentId, undefined, caller)
  })

  it('does not promote cold Antigravity approval redraws or approval-exit working transitions to ready', async () => {
    const h = await createRuntimeHarness({ installedAgents: ['antigravity'] })
    const caller: CliAgentCaller = { kind: 'owner' }
    const started = await h.runtime.startSession(
      { repoPath: h.repo.dir, worktreePath: h.repo.dir, agent: 'antigravity' },
      caller,
    )
    expect(h.runtime.getLiveInfo(started.cliAgentId).startupState).toBe('booting')
    const approval =
      'Grant requested permission?\r\n  tool:update_steps\r\n❯ Allow once\r\n  Deny\r\n'

    h.cliAgents.terminalHooks.handleTerminalData?.(started.terminalId, approval)
    expect(await h.runtime.getSessionSnapshot(started.cliAgentId)).toMatchObject({
      startupState: 'booting',
      liveActivity: 'waiting',
    })

    // A bare prompt redraw exits the approval detector. It is not a ready screen.
    h.cliAgents.terminalHooks.handleTerminalData?.(started.terminalId, '❯ \r\n')
    expect(await h.runtime.getSessionSnapshot(started.cliAgentId)).toMatchObject({
      startupState: 'booting',
      liveActivity: 'working',
    })

    // A subsequent approval exit produces the same non-readiness working transition.
    h.cliAgents.terminalHooks.handleTerminalData?.(started.terminalId, approval)
    h.cliAgents.terminalHooks.handleTerminalData?.(started.terminalId, '\x1b[2J\x1b[1;1H')
    expect(await h.runtime.getSessionSnapshot(started.cliAgentId)).toMatchObject({
      startupState: 'booting',
      liveActivity: 'working',
    })
    await h.runtime.stopSession(started.cliAgentId, undefined, caller)
  })
})

describe('Renderer UI adoption of bot-launched sessions', () => {
  it('adopts into an open repo store or into adoptedTerminals when no repo tab is open, then migrates on adoptWorktreeTerminals', async () => {
    const prevWindow = (globalThis as Record<string, unknown>).window
    ;(globalThis as Record<string, unknown>).window = {
      opengit: {
        invoke: vi.fn(async () => undefined),
        on: vi.fn(() => () => undefined),
      },
    }
    try {
      vi.resetModules()
      const { useApp } = await import('@renderer/state/appStore')
      const { adoptCliAgentSession, adoptWorktreeTerminals, agentStatusHeard } = await import('@renderer/state/actions/terminal')

      useApp.setState({ repoStores: {}, adoptedTerminals: [], tabs: [], activeTabId: null })

      // 1. No repo tab open -> held in adoptedTerminals.
      const adopted = adoptCliAgentSession({
        terminalId: 'bot-term-1',
        cliAgentId: 'agent-1',
        shell: 'zsh',
        cwd: '/repos/demo.worktrees/feat-a',
        repoPath: '/repos/demo',
        worktreePath: '/repos/demo.worktrees/feat-a',
        branch: 'feat-a',
        harnessId: 'claude',
        agentName: 'Claude Code',
        task: 'Build feature A',
        origin: 'bot',
        launchedByBotId: 'bot-1',
        resumed: false,
        startupState: 'unverified',
        pendingTurn: true,
      })
      expect(adopted).toBe(true)
      expect(useApp.getState().adoptedTerminals).toHaveLength(1)
      expect(useApp.getState().adoptedTerminals[0].tab.id).toBe('bot-term-1')
      expect(useApp.getState().adoptedTerminals[0].tab.agent?.startupState).toBe('unverified')

      // Idempotent duplicate adoption ignored.
      expect(
        adoptCliAgentSession({
          terminalId: 'bot-term-1',
          cliAgentId: 'agent-1',
          shell: 'zsh',
          cwd: '/repos/demo.worktrees/feat-a',
          repoPath: '/repos/demo',
          worktreePath: '/repos/demo.worktrees/feat-a',
          branch: 'feat-a',
          harnessId: 'claude',
          agentName: 'Claude Code',
          task: 'Build feature A',
          origin: 'bot',
          launchedByBotId: 'bot-1',
          resumed: false,
        }),
      ).toBe(false)

      // 2. When the user opens the repo store, adoptWorktreeTerminals migrates it from adoptedTerminals into the store!
      const fakeStore = createStore<any>()(() => ({
        path: '/repos/demo',
        info: { path: '/repos/demo', mainWorktreePath: '/repos/demo', isLinkedWorktree: false } as RepoInfo,
        worktrees: [{ path: '/repos/demo', isMain: true }, { path: '/repos/demo.worktrees/feat-a', isMain: false }],
        terminals: [],
        activeTerminal: null,
        terminalOpen: false,
      }))
      useApp.setState({ repoStores: { '/repos/demo': fakeStore } })
      adoptWorktreeTerminals(fakeStore)

      expect(useApp.getState().adoptedTerminals).toHaveLength(0)
      expect(fakeStore.getState().terminals).toHaveLength(1)
      expect(fakeStore.getState().terminals[0].id).toBe('bot-term-1')
      expect(fakeStore.getState().terminals[0].agent?.cliAgentId).toBe('agent-1')
      expect(fakeStore.getState().terminals[0].agent?.startupState).toBe('unverified')
      expect(fakeStore.getState().terminals[0].agent?.pendingTurn).toBe(true)

      // A duplicate result adoption refreshes readiness without allowing a
      // stale booting snapshot to downgrade the existing unverified state.
      expect(
        adoptCliAgentSession(
          {
            terminalId: 'bot-term-1',
            cliAgentId: 'agent-1',
            shell: 'zsh',
            cwd: '/repos/demo.worktrees/feat-a',
            repoPath: '/repos/demo',
            worktreePath: '/repos/demo.worktrees/feat-a',
            branch: 'feat-a',
            harnessId: 'claude',
            agentName: 'Claude Code',
            task: 'Build feature A',
            origin: 'bot',
            launchedByBotId: 'bot-1',
            resumed: true,
            startupState: 'booting',
            pendingTurn: true,
          },
          { preferredStore: fakeStore },
        ),
      ).toBe(false)
      expect(fakeStore.getState().terminals[0].agent?.startupState).toBe('unverified')

      agentStatusHeard(
        fakeStore,
        'bot-term-1',
        { activity: 'ready', detail: 'Waiting for a task', at: Date.now() },
        'Claude Code',
        'session-1',
        undefined,
        'agent-1',
        'unverified',
        true,
      )
      expect(fakeStore.getState().terminals[0].agent?.startupState).toBe('unverified')
      expect(isTerminalAgentRunning(fakeStore.getState().terminals[0])).toBe(true)
      agentStatusHeard(
        fakeStore,
        'bot-term-1',
        { activity: 'ready', detail: 'Waiting for a task', at: Date.now() },
        'Claude Code',
        'session-1',
        undefined,
        'agent-1',
        'ready',
        true,
      )
      expect(fakeStore.getState().terminals[0].agent?.startupState).toBe('ready')
      expect(fakeStore.getState().terminals[0].agent?.pendingTurn).toBe(true)
      expect(isTerminalAgentRunning(fakeStore.getState().terminals[0])).toBe(true)
      expect(
        terminalAgentRunningState(
          fakeStore.getState().terminals[0].agent?.status,
          fakeStore.getState().terminals[0].agent?.startupState,
          fakeStore.getState().terminals[0].agent?.pendingTurn,
        ),
      ).toBe('working')

      // Raw hook payloads may omit managed metadata. A failed done/failed
      // commit must not settle the preserved pending turn in renderer state.
      for (const activity of ['done', 'failed'] as const) {
        agentStatusHeard(
          fakeStore,
          'bot-term-1',
          { activity, detail: `Uncommitted ${activity}`, at: Date.now() },
          'Claude Code',
          'session-1',
          undefined,
          'agent-1',
        )
        const tab = fakeStore.getState().terminals[0]
        expect(tab.agent?.pendingTurn).toBe(true)
        expect(isTerminalAgentRunning(tab)).toBe(true)
        expect(isStoppedAgentSession(tab)).toBe(false)
        expect(
          terminalAgentRunningState(tab.agent?.status, tab.agent?.startupState, tab.agent?.pendingTurn),
        ).toBe('working')
      }
    } finally {
      if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window
      else (globalThis as Record<string, unknown>).window = prevWindow
    }
  })
})

describe('Adopted fallback binding completion', () => {
  it('recovers renderer state after committed done, failed, and ended hooks', async () => {
    const prevWindow = (globalThis as Record<string, unknown>).window
    ;(globalThis as Record<string, unknown>).window = {
      opengit: {
        invoke: vi.fn(async () => undefined),
        on: vi.fn(() => () => undefined),
      },
    }
    try {
      const { agentStatusHeard } = await import('@renderer/state/actions/terminal')
      for (const activity of ['done', 'failed', 'ended'] as const) {
        const h = await createRuntimeHarness({ installedAgents: ['claude'] })
        const caller: CliAgentCaller = { kind: 'owner' }
        const handle = await h.terminal.api.open(h.repo.dir)
        const sessionId = `claude-adopted-${activity}`
        const created = h.cliAgents.terminalHooks.createFromTerminal(handle.id, {
          cwd: h.repo.dir,
          repoPath: h.repo.dir,
          worktreePath: null,
          branch: 'main',
          harnessId: 'claude',
          harnessSessionId: sessionId,
          initialStatus: 'idle',
          activity: 'Ready',
          origin: 'user',
        })
        expect(created).not.toBeNull()
        const agentId = created!.id

        // This terminal has a SQLite/terminal mapping but no runtime-owned
        // launch binding, so sendMessage exercises the fallback path first.
        await h.runtime.sendMessage(agentId, `Follow-up ${activity}`, caller)
        expect(h.runtime.getLiveInfo(agentId)).toMatchObject({ pendingTurn: true })
        // Hook-only adopted state must not be serialized as a launch event with
        // synthetic paths, harness metadata, or readiness.
        expect(h.runtime.listLive().some((event) => event.cliAgentId === agentId)).toBe(false)

        const fakeStore = createStore<any>()(() => ({
          path: h.repo.dir,
          info: { path: h.repo.dir, mainWorktreePath: h.repo.dir, isLinkedWorktree: false } as RepoInfo,
          worktrees: [],
          terminals: [
            {
              id: handle.id,
              title: 'Adopted agent',
              exitCode: null,
              cwd: h.repo.dir,
              agent: {
                id: 'claude',
                name: 'Claude Code',
                task: '',
                cliAgentId: agentId,
                sessionId,
                origin: 'user',
                startupState: 'ready',
                pendingTurn: true,
                status: { activity: 'working', detail: 'Working', at: Date.now() },
              },
            },
          ],
          activeTerminal: handle.id,
          terminalOpen: true,
        }))

        // A raw hook without managed metadata must not settle the preserved
        // pending turn. The committed runtime projection must do that instead.
        agentStatusHeard(
          fakeStore,
          handle.id,
          { activity, detail: `Raw ${activity}`, at: Date.now() },
          'Claude Code',
          sessionId,
          undefined,
          agentId,
          'ready',
        )
        expect(fakeStore.getState().terminals[0].agent?.pendingTurn).toBe(true)

        const statusEvents: Array<{
          status?: import('../src/shared/agentStatus').AgentStatus
          startupState?: import('../src/shared/agentStatus').CliAgentStartupState
          pendingTurn?: boolean
          cliAgentId?: string
        }> = []
        const unsubscribe = h.eventBus.subscribe('agent.status', (event) => {
          if (event.cliAgentId === agentId) statusEvents.push(event)
        })
        expect(
          h.cliAgents.handleHookNote(handle.id, {
            status: { activity, detail: `Committed ${activity}`, at: Date.now() },
            agentName: 'Claude Code',
            sessionId,
            rawNote: {
              hook_event_name: activity === 'done' ? 'Stop' : activity === 'failed' ? 'ErrorOccurred' : 'SessionEnd',
            },
          }),
        ).toBe(agentId)

        await waitUntil(() => statusEvents.some((event) => event.status?.activity === activity))
        const completion = statusEvents.find((event) => event.status?.activity === activity)
        expect(completion).toMatchObject({ pendingTurn: false })
        agentStatusHeard(
          fakeStore,
          handle.id,
          completion!.status,
          'Claude Code',
          sessionId,
          undefined,
          agentId,
          completion!.startupState,
          completion!.pendingTurn,
        )
        const tab = fakeStore.getState().terminals[0]
        expect(tab.agent?.pendingTurn).toBe(false)
        expect(isTerminalAgentRunning(tab)).toBe(false)
        if (activity === 'ended') {
          expect(
            terminalAgentRunningState(tab.agent?.status, tab.agent?.startupState, tab.agent?.pendingTurn),
          ).toBe('stopped')
        }

        const persisted = await h.cliAgents.cliAgentsApi.get(agentId)
        if (activity === 'ended') expect(persisted?.endedAt).not.toBeNull()
        else expect(persisted?.status).toBe('idle')
        unsubscribe()
      }
    } finally {
      if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window
      else (globalThis as Record<string, unknown>).window = prevWindow
    }
  })

  it('uses persisted adopted-session paths for worktree guards without exposing fallback launch metadata', async () => {
    const h = await createRuntimeHarness({ installedAgents: ['claude'] })
    const caller: CliAgentCaller = { kind: 'owner' }
    const target = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        agent: 'claude',
        task: 'Target session',
        newBranch: 'feat/adopted-guard',
      },
      caller,
    )
    const targetPath = target.worktreePath!
    const adoptedHandle = await h.terminal.api.open(targetPath)
    const adopted = h.cliAgents.terminalHooks.createFromTerminal(adoptedHandle.id, {
      cwd: targetPath,
      repoPath: h.repo.dir,
      worktreePath: targetPath,
      branch: 'feat/adopted-guard',
      harnessId: 'claude',
      harnessSessionId: 'claude-adopted-guard',
      initialStatus: 'idle',
      activity: 'Ready',
      origin: 'user',
    })
    expect(adopted).not.toBeNull()
    const adoptedId = adopted!.id
    // Deliberately avoid sendMessage(), snapshots, waits, and stop calls before
    // cleanup: guard evaluation must discover this adopted terminal itself.
    const liveEvents = h.runtime.listLive()
    expect(liveEvents.find((event) => event.cliAgentId === target.cliAgentId)).toMatchObject({
      cwd: targetPath,
      repoPath: h.repo.dir,
      worktreePath: targetPath,
      branch: 'feat/adopted-guard',
      harnessId: 'claude',
      agentName: 'Claude Code',
      origin: 'user',
    })
    expect(liveEvents.some((event) => event.cliAgentId === adoptedId)).toBe(false)

    const result = await h.runtime.stopSession(target.cliAgentId, { removeWorktree: true }, caller)
    expect(result).toMatchObject({
      refused: true,
      stopped: false,
      worktreeRemoved: false,
      guard: { runningCliAgents: 1 },
    })
    expect(h.terminal.isLive(target.terminalId)).toBe(true)
    expect(h.terminal.isLive(adoptedHandle.id)).toBe(true)
    expect(existsSync(targetPath)).toBe(true)
    expect(h.runtime.listLive().some((event) => event.cliAgentId === adoptedId)).toBe(false)
  })
})

describe('stopSession optional managed worktree cleanup (issue #184)', () => {
  it('keeps stop-only default unchanged and cleans up a clean merged managed worktree + local branch while leaving remote branch untouched and preserving history', async () => {
    const h = await createRuntimeHarness()
    const botClean: CliAgentCaller = { kind: 'bot', botId: 'bot-clean' }

    // 1. Stop-only default preserves worktree, branch, saved session, and resumability.
    const sStopOnly = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        template: 'Claude Runtime Template',
        task: 'Stop only work',
        newBranch: 'feat/stop-only-keep',
      },
      botClean,
    )
    h.cliAgents.handleHookNote(sStopOnly.terminalId, {
      status: { activity: 'ready', detail: 'Idle', at: Date.now() },
      agentName: 'Claude Code',
      sessionId: 'claude-stop-only',
    })
    const stoppedOnly = await h.runtime.stopSession(sStopOnly.cliAgentId, undefined, botClean)
    expect(stoppedOnly).toMatchObject({
      cliAgentId: sStopOnly.cliAgentId,
      stopped: true,
      alreadyEnded: false,
      status: 'ended',
      resumable: true,
    })
    expect(stoppedOnly.cleanupRequested).toBeUndefined()
    expect(existsSync(sStopOnly.worktreePath!)).toBe(true)
    expect((await h.git.branches(h.repo.dir)).some((b) => b.isLocal && b.name === 'feat/stop-only-keep')).toBe(true)
    expect((await h.savedSessions.list()).some((s) => s.sessionId === 'claude-stop-only')).toBe(true)

    // Resuming preserves managedWorktree: true so stop+cleanup still works after resume!
    const resumedStopOnly = await h.runtime.resumeSession(
      {
        cliAgentId: sStopOnly.cliAgentId,
      },
      botClean,
    )
    expect(resumedStopOnly.config?.managedWorktree).toBe(true)
    const cleanedAfterResume = await h.runtime.stopSession(
      resumedStopOnly.cliAgentId,
      {
        removeWorktree: true,
      },
      botClean,
    )
    expect(cleanedAfterResume).toMatchObject({
      stopped: true,
      alreadyEnded: false,
      status: 'ended',
      cleanupRequested: true,
      worktreeRemoved: true,
      branchDeleted: true,
      branchName: 'feat/stop-only-keep',
      resumable: false,
    })
    expect(existsSync(sStopOnly.worktreePath!)).toBe(false)

    // 2. Clean merged worktree + pushed remote branch: removes worktree & local branch, leaves remote branch untouched!
    const started = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        template: 'Claude Runtime Template',
        task: 'Implement merged feature',
        newBranch: 'feat/merged-cleanup',
      },
      botClean,
    )
    const wtPath = started.worktreePath!
    h.cliAgents.handleHookNote(started.terminalId, {
      status: { activity: 'done', detail: 'Merged work done', at: Date.now() },
      agentName: 'Claude Code',
      sessionId: 'claude-merged-1',
      rawNote: {
        hook_event_name: 'Stop',
        session_id: 'claude-merged-1',
        last_assistant_message: 'Implemented and merged feature.',
      },
    })

    // Commit in worktree, push to origin, and merge into main so the branch is clean & merged.
    await fs.writeFile(path.join(wtPath, 'merged.txt'), 'merged feature\n')
    gitSync(wtPath, ['add', 'merged.txt'])
    gitSync(wtPath, ['commit', '-m', 'Merged feature commit'])
    gitSync(wtPath, ['push', '-u', 'origin', 'feat/merged-cleanup'])
    gitSync(h.repo.dir, ['merge', '--ff-only', 'feat/merged-cleanup'])

    const info = (await h.repos.inspect(h.repo.dir))!
    await h.repoPins.setPinnedWorktrees(info.commonDir, [wtPath])

    const worktreeRemovedEvents: unknown[] = []
    h.eventBus.subscribe('worktree.removed', (payload) => {
      worktreeRemovedEvents.push(payload)
    })

    const result = await h.runtime.stopSession(
      started.cliAgentId,
      {
        removeWorktree: true,
      },
      botClean,
    )
    expect(result).toMatchObject({
      cliAgentId: started.cliAgentId,
      stopped: true,
      alreadyEnded: false,
      status: 'ended',
      resumable: false,
      cleanupRequested: true,
      worktreeRemoved: true,
      branchDeleted: true,
      branchName: 'feat/merged-cleanup',
      worktreePath: wtPath,
      clearedPinnedWorktree: true,
    })
    expect(result.partialFailure).toBeUndefined()
    expect(existsSync(wtPath)).toBe(false)

    // Local branch deleted, remote branch UNTOUCHED!
    const branchesAfter = await h.git.branches(h.repo.dir)
    expect(branchesAfter.some((b) => b.isLocal && b.name === 'feat/merged-cleanup')).toBe(false)
    expect(branchesAfter.some((b) => b.isRemote && b.name === 'origin/feat/merged-cleanup')).toBe(true)

    // Pinned worktree and paused sessions cleared.
    expect(await h.repoPins.getPinnedWorktrees(info.commonDir)).toEqual([])
    expect((await h.savedSessions.list()).filter((s) => s.cwd === wtPath)).toEqual([])

    // Conversation history preserved as ended record!
    const historyRow = await h.cliAgents.cliAgentsApi.get(started.cliAgentId)
    expect(historyRow).not.toBeNull()
    expect(historyRow?.endedAt).not.toBeNull()
    expect(historyRow?.exitReason).toBe('stopped')
    const msgs = await h.cliAgents.cliAgentsApi.messages(started.cliAgentId)
    expect(msgs.messages.some((m) => m.text.includes('Implemented and merged feature.'))).toBe(true)

    await new Promise((r) => setTimeout(r, 15))
    expect(worktreeRemovedEvents).toHaveLength(1)
  })

  it('removes worktree while keeping local branch when deleteBranch is false (even with unmerged commits)', async () => {
    const h = await createRuntimeHarness()
    const botClean: CliAgentCaller = { kind: 'bot', botId: 'bot-clean' }
    const started = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        template: 'Claude Runtime Template',
        task: 'Keep branch work',
        newBranch: 'feat/keep-branch',
      },
      botClean,
    )
    const wtPath = started.worktreePath!

    // Make an unmerged commit (clean working tree) — with deleteBranch: false, branch is preserved so no force needed!
    await fs.writeFile(path.join(wtPath, 'keep.txt'), 'unmerged commit\n')
    gitSync(wtPath, ['add', 'keep.txt'])
    gitSync(wtPath, ['commit', '-m', 'Unmerged commit on kept branch'])

    const result = await h.runtime.stopSession(
      started.cliAgentId,
      {
        removeWorktree: true,
        deleteBranch: false,
      },
      botClean,
    )
    expect(result).toMatchObject({
      stopped: true,
      alreadyEnded: false,
      status: 'ended',
      cleanupRequested: true,
      worktreeRemoved: true,
      branchDeleted: false,
      branchName: 'feat/keep-branch',
      worktreePath: wtPath,
      resumable: false,
    })
    expect(existsSync(wtPath)).toBe(false)
    expect((await h.git.branches(h.repo.dir)).some((b) => b.isLocal && b.name === 'feat/keep-branch')).toBe(true)
  })

  it('preflights safety guards BEFORE stopping (dirty, locked, unmerged/unpushed, another agent, running chat) and leaves agent running & repo unmutated without force, then overrides with force: true', async () => {
    const h = await createRuntimeHarness()
    const botGuard: CliAgentCaller = { kind: 'bot', botId: 'bot-guard' }
    const started = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        template: 'Claude Runtime Template',
        task: 'Guarded worktree',
        newBranch: 'feat/guarded-stop',
      },
      botGuard,
    )
    const wtPath = started.worktreePath!

    // 1. Dirty / untracked file -> refused before stopping, agent stays live!
    const untrackedFile = path.join(wtPath, 'untracked.txt')
    await fs.writeFile(untrackedFile, 'wip\n')

    const dirtyRefused = await h.runtime.stopSession(
      started.cliAgentId,
      {
        removeWorktree: true,
      },
      botGuard,
    )
    expect(dirtyRefused).toMatchObject({
      stopped: false,
      alreadyEnded: false,
      status: 'running',
      refused: true,
      worktreeRemoved: false,
      branchDeleted: false,
      branchName: 'feat/guarded-stop',
      worktreePath: wtPath,
    })
    expect(dirtyRefused.guard?.dirty).toBe(true)
    expect(dirtyRefused.guard?.runningCliAgents).toBe(0) // Target session excluded!
    expect(h.runtime.getLiveInfo(started.cliAgentId).live).toBe(true)
    expect(existsSync(untrackedFile)).toBe(true)

    // 2. Clean worktree, unmerged/unpushed commit -> refused with deleteBranch: true (default), agent stays live!
    await fs.rm(untrackedFile)
    await fs.writeFile(path.join(wtPath, 'unmerged.txt'), 'not merged yet\n')
    gitSync(wtPath, ['add', 'unmerged.txt'])
    gitSync(wtPath, ['commit', '-m', 'Unmerged commit'])

    const unmergedRefused = await h.runtime.stopSession(
      started.cliAgentId,
      {
        removeWorktree: true,
      },
      botGuard,
    )
    expect(unmergedRefused.refused).toBe(true)
    expect(unmergedRefused.stopped).toBe(false)
    expect(unmergedRefused.guard?.unmerged).toBe(true)
    expect(unmergedRefused.guard?.unpushed).toBe(true)
    expect(h.runtime.getLiveInfo(started.cliAgentId).live).toBe(true)
    expect(existsSync(wtPath)).toBe(true)
    expect((await h.git.branches(h.repo.dir)).some((b) => b.isLocal && b.name === 'feat/guarded-stop')).toBe(true)

    // 3. Locked worktree -> refused even with deleteBranch: false, agent stays live!
    gitSync(h.repo.dir, ['worktree', 'lock', wtPath])
    const lockedRefused = await h.runtime.stopSession(
      started.cliAgentId,
      {
        removeWorktree: true,
        deleteBranch: false,
      },
      botGuard,
    )
    expect(lockedRefused.refused).toBe(true)
    expect(lockedRefused.stopped).toBe(false)
    expect(lockedRefused.guard?.locked).toBe(true)
    expect(h.runtime.getLiveInfo(started.cliAgentId).live).toBe(true)

    // 4. Target session excluded from running guard while ANOTHER live CLI agent and a running chat block cleanup!
    gitSync(h.repo.dir, ['worktree', 'unlock', wtPath])
    const otherAgent = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        worktreePath: wtPath,
        template: 'Codex Runtime Template',
        task: 'Peer session in same worktree',
      },
      botGuard,
    )
    h.setRunningChats([{ id: 'chat-blocking', cwd: wtPath, busy: true }])

    const peerRefused = await h.runtime.stopSession(
      started.cliAgentId,
      {
        removeWorktree: true,
        deleteBranch: false,
      },
      botGuard,
    )
    expect(peerRefused.refused).toBe(true)
    expect(peerRefused.stopped).toBe(false)
    expect(peerRefused.guard?.runningCliAgents).toBe(1) // Only the OTHER agent!
    expect(peerRefused.guard?.runningAgentChats).toBe(1)
    expect(h.runtime.getLiveInfo(started.cliAgentId).live).toBe(true)
    expect(h.runtime.getLiveInfo(otherAgent.cliAgentId).live).toBe(true)

    // 5. Push branch to origin + re-lock + make dirty, then force: true overrides all guards while leaving remote branch untouched!
    gitSync(wtPath, ['push', '-u', 'origin', 'feat/guarded-stop'])
    await fs.writeFile(path.join(wtPath, 'dirty-again.txt'), 'discard me\n')
    gitSync(h.repo.dir, ['worktree', 'lock', wtPath])

    const forced = await h.runtime.stopSession(
      started.cliAgentId,
      {
        removeWorktree: true,
        deleteBranch: true,
        force: true,
      },
      botGuard,
    )
    expect(forced).toMatchObject({
      stopped: true,
      alreadyEnded: false,
      status: 'ended',
      worktreeRemoved: true,
      branchDeleted: true,
      branchName: 'feat/guarded-stop',
      closedCliAgentIds: [otherAgent.cliAgentId],
      stoppedAgentChats: 1,
    })
    expect(existsSync(wtPath)).toBe(false)
    expect(h.runtime.getLiveInfo(started.cliAgentId).live).toBe(false)
    expect(h.runtime.getLiveInfo(otherAgent.cliAgentId).live).toBe(false)
    const branchesAfter = await h.git.branches(h.repo.dir)
    expect(branchesAfter.some((b) => b.isLocal && b.name === 'feat/guarded-stop')).toBe(false)
    // Remote branch must remain untouched by stop_cli_agent even with force: true!
    expect(branchesAfter.some((b) => b.isRemote && b.name === 'origin/feat/guarded-stop')).toBe(true)
  })

  it('never removes main checkout, existing linked worktrees started via worktreePath, or unregistered paths (even with force: true)', async () => {
    const h = await createRuntimeHarness()
    const botSafe: CliAgentCaller = { kind: 'bot', botId: 'bot-safe' }
    const ownerCaller: CliAgentCaller = { kind: 'owner' }

    // 1. Main checkout session
    const mainSession = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        worktreePath: h.repo.dir,
        template: 'Claude Runtime Template',
        task: 'Main checkout work',
      },
      botSafe,
    )
    const mainStopped = await h.runtime.stopSession(
      mainSession.cliAgentId,
      {
        removeWorktree: true,
        force: true,
      },
      botSafe,
    )
    expect(mainStopped).toMatchObject({
      stopped: true,
      status: 'ended',
      cleanupRequested: true,
      worktreeRemoved: false,
      branchDeleted: false,
      cleanupSkippedReason: 'main_checkout',
    })
    expect(existsSync(h.repo.dir)).toBe(true)

    // 2. Existing linked worktree passed via worktreePath (NOT created by this session)
    const existingWtPath = computeWorktreeFolder(h.repo.dir, 'feat/preexisting-wt')
    await h.git.addWorktree(h.repo.dir, { path: existingWtPath, newBranch: 'feat/preexisting-wt' })
    const existingSession = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        worktreePath: existingWtPath,
        template: 'Claude Runtime Template',
        task: 'Run in existing worktree',
      },
      botSafe,
    )
    expect(existingSession.config?.managedWorktree).toBe(false)

    const existingStopped = await h.runtime.stopSession(
      existingSession.cliAgentId,
      {
        removeWorktree: true,
        force: true,
      },
      botSafe,
    )
    expect(existingStopped).toMatchObject({
      stopped: true,
      status: 'ended',
      cleanupRequested: true,
      worktreeRemoved: false,
      branchDeleted: false,
      cleanupSkippedReason: 'existing_checkout',
    })
    expect(existsSync(existingWtPath)).toBe(true)
    expect((await h.git.branches(h.repo.dir)).some((b) => b.isLocal && b.name === 'feat/preexisting-wt')).toBe(true)

    // 3. Unregistered path outside repo (even if a record somehow points to it with managedWorktree: true)
    const outsideDir = await makeTempDir('opengit-unregistered-dir-')
    const registered = h.cliAgents.terminalHooks.createFromTerminal('term-unreg', {
      cwd: outsideDir,
      repoPath: h.repo.dir,
      worktreePath: outsideDir,
      branch: 'feat/fake',
      harnessId: 'claude',
      task: 'Unregistered',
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
        task: 'Unregistered',
        sessionName: null,
        harnessSessionId: null,
        resumed: false,
        hooksKind: null,
        hookSettingsCreated: false,
        managedWorktree: true,
      },
    })!
    const unregStopped = await h.runtime.stopSession(
      registered.id,
      {
        removeWorktree: true,
        force: true,
      },
      ownerCaller,
    )
    expect(unregStopped).toMatchObject({
      alreadyEnded: true,
      stopped: false,
      status: 'ended',
      cleanupRequested: true,
      worktreeRemoved: false,
      branchDeleted: false,
      cleanupSkippedReason: 'worktree_not_registered',
    })
    expect(existsSync(outsideDir)).toBe(true)
  })

  it('supports already-ended session cleanup and idempotent repeat calls', async () => {
    const h = await createRuntimeHarness()
    const botIdem: CliAgentCaller = { kind: 'bot', botId: 'bot-idem' }
    const started = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        template: 'Claude Runtime Template',
        task: 'Already ended cleanup',
        newBranch: 'feat/ended-cleanup',
      },
      botIdem,
    )
    const wtPath = started.worktreePath!

    // Stop-only first.
    const firstStop = await h.runtime.stopSession(started.cliAgentId, undefined, botIdem)
    expect(firstStop.stopped).toBe(true)
    expect(existsSync(wtPath)).toBe(true)

    // Now stop with removeWorktree: true on the already-ended session -> cleans up worktree & branch!
    const cleanupEnded = await h.runtime.stopSession(
      started.cliAgentId,
      {
        removeWorktree: true,
      },
      botIdem,
    )
    expect(cleanupEnded).toMatchObject({
      alreadyEnded: true,
      stopped: false,
      status: 'ended',
      cleanupRequested: true,
      worktreeRemoved: true,
      branchDeleted: true,
      branchName: 'feat/ended-cleanup',
      worktreePath: wtPath,
    })
    expect(existsSync(wtPath)).toBe(false)

    // Repeat call after worktree is gone -> idempotent cleanup-skipped result.
    const repeat = await h.runtime.stopSession(
      started.cliAgentId,
      {
        removeWorktree: true,
      },
      botIdem,
    )
    expect(repeat).toMatchObject({
      alreadyEnded: true,
      stopped: false,
      status: 'ended',
      cleanupRequested: true,
      worktreeRemoved: false,
      branchDeleted: false,
      cleanupSkippedReason: 'worktree_not_registered',
    })
  })

  it('returns structured partial-success results on post-stop cleanup failure (both worktree removal failure and branch deletion failure)', async () => {
    const h = await createRuntimeHarness()
    const botPartial: CliAgentCaller = { kind: 'bot', botId: 'bot-partial' }

    // Case 1: git.removeWorktree fails unexpectedly AFTER target process stopped.
    const s1 = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        template: 'Claude Runtime Template',
        task: 'Partial failure wt',
        newBranch: 'feat/partial-wt-fail',
      },
      botPartial,
    )
    const wt1 = s1.worktreePath!
    h.cliAgents.handleHookNote(s1.terminalId, {
      status: { activity: 'ready', detail: 'Idle', at: Date.now() },
      agentName: 'Claude Code',
      sessionId: 'claude-partial-1',
    })

    const removeSpy = vi.spyOn(h.git, 'removeWorktree').mockRejectedValueOnce(new Error('EACCES: directory busy'))
    try {
      const partial1 = await h.runtime.stopSession(
        s1.cliAgentId,
        {
          removeWorktree: true,
        },
        botPartial,
      )
      expect(partial1).toMatchObject({
        cliAgentId: s1.cliAgentId,
        stopped: true,
        alreadyEnded: false,
        status: 'ended',
        cleanupRequested: true,
        worktreeRemoved: false,
        branchDeleted: false,
        branchName: 'feat/partial-wt-fail',
        worktreePath: wt1,
        partialFailure: true,
        resumable: true,
      })
      expect(partial1.cleanupError).toContain('EACCES: directory busy')
      expect(partial1.partialFailures).toHaveLength(1)
      expect(h.runtime.getLiveInfo(s1.cliAgentId).live).toBe(false)
      expect(existsSync(wt1)).toBe(true)
      expect((await h.git.branches(h.repo.dir)).some((b) => b.isLocal && b.name === 'feat/partial-wt-fail')).toBe(true)
      // Saved session re-persisted so user/bot can still resume after failed cleanup!
      expect((await h.savedSessions.list()).some((s) => s.sessionId === 'claude-partial-1')).toBe(true)
    } finally {
      removeSpy.mockRestore()
    }

    // Case 2: git.removeWorktree succeeds, but git.deleteBranch fails -> worktreeRemoved: true, branchDeleted: false, partialFailure: true!
    const s2 = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        template: 'Claude Runtime Template',
        task: 'Partial failure branch',
        newBranch: 'feat/partial-branch-fail',
      },
      botPartial,
    )
    const wt2 = s2.worktreePath!
    const deleteBranchSpy = vi.spyOn(h.git, 'deleteBranch').mockRejectedValueOnce(new Error('branch locked by reflog'))
    try {
      const partial2 = await h.runtime.stopSession(
        s2.cliAgentId,
        {
          removeWorktree: true,
          deleteBranch: true,
        },
        botPartial,
      )
      expect(partial2).toMatchObject({
        cliAgentId: s2.cliAgentId,
        stopped: true,
        status: 'ended',
        worktreeRemoved: true,
        branchDeleted: false,
        branchName: 'feat/partial-branch-fail',
        worktreePath: wt2,
        partialFailure: true,
        resumable: false,
      })
      expect(partial2.cleanupError).toContain('branch locked by reflog')
      expect(existsSync(wt2)).toBe(false)
      expect((await h.git.branches(h.repo.dir)).some((b) => b.isLocal && b.name === 'feat/partial-branch-fail')).toBe(true)
    } finally {
      deleteBranchSpy.mockRestore()
    }
  })

  it('rejects invalid stopSession option combinations clearly', async () => {
    const h = await createRuntimeHarness()
    const botVal: CliAgentCaller = { kind: 'bot', botId: 'bot-val' }
    const started = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        worktreePath: h.repo.dir,
        template: 'Claude Runtime Template',
        task: 'Option validation',
      },
      botVal,
    )
    await expect(
      h.runtime.stopSession(started.cliAgentId, { deleteBranch: true }, botVal),
    ).rejects.toMatchObject({ code: 'invalid_input' })
    await expect(
      h.runtime.stopSession(started.cliAgentId, { force: true }, botVal),
    ).rejects.toMatchObject({ code: 'invalid_input' })
    await expect(
      h.runtime.stopSession(started.cliAgentId, { removeWorktree: 'yes' as unknown as boolean }, botVal),
    ).rejects.toMatchObject({ code: 'invalid_input' })
    // Session was never stopped by invalid calls.
    expect(h.runtime.getLiveInfo(started.cliAgentId).live).toBe(true)
  })

  it('merges Antigravity artifactReviewPolicy: always-proceed on POSIX when Turbo mode is enabled, omits it when disabled, and stages a per-session settings file on Windows with lifecycle cleanup', async () => {
    const botCaller: CliAgentCaller = { kind: 'bot', botId: 'bot-agy-turbo' }

    // 1. POSIX with allowAllTools: true (Turbo mode) on start and resume.
    const posixTurbo = await createRuntimeHarness({
      installedAgents: ['antigravity'],
      platform: 'darwin',
      settingsPatch: {
        agents: {
          configs: {
            antigravity: { allowAllTools: true, defaultModel: 'gemini-3-pro' },
          },
        },
      },
    })
    const startedPosix = await posixTurbo.runtime.startSession(
      {
        repoPath: posixTurbo.repo.dir,
        worktreePath: posixTurbo.repo.dir,
        template: 'Antigravity Runtime Template',
        task: 'Verify Turbo settings',
      },
      botCaller,
    )
    const posixStartCmd = posixTurbo.terminal.sessions.get(startedPosix.terminalId)!.startupCommands[0]
    expect(posixStartCmd.match(/--settings/g)).toHaveLength(1)
    expect(posixStartCmd).toContain(
      `--settings '${JSON.stringify({ trustedWorkspaces: [posixTurbo.repo.dir], artifactReviewPolicy: 'always-proceed' })}'`,
    )
    expect(posixStartCmd).toContain('--dangerously-skip-permissions')
    const persistedPosix = await posixTurbo.cliAgents.cliAgentsApi.get(startedPosix.cliAgentId)
    expect(persistedPosix?.config?.launchCommand).toContain('"artifactReviewPolicy":"always-proceed"')
    expect(persistedPosix?.config?.launchCommand).toContain('"trustedWorkspaces"')

    // Record harness session id, end, and resume -> resume command + frozen config also contain merged --settings.
    posixTurbo.cliAgents.handleHookNote(startedPosix.terminalId, {
      status: { activity: 'ready', detail: 'Ready', at: Date.now() },
      agentName: 'Antigravity CLI',
      sessionId: 'agy-conv-turbo-1',
    })
    await posixTurbo.runtime.stopSession(startedPosix.cliAgentId, {}, botCaller)
    const resumedPosix = await posixTurbo.runtime.resumeSession(
      { cliAgentId: startedPosix.cliAgentId },
      botCaller,
    )
    const posixResumeCmd = posixTurbo.terminal.sessions.get(resumedPosix.terminalId)!.startupCommands[0]
    expect(posixResumeCmd.match(/--settings/g)).toHaveLength(1)
    expect(posixResumeCmd).toContain(
      `--settings '${JSON.stringify({ trustedWorkspaces: [posixTurbo.repo.dir], artifactReviewPolicy: 'always-proceed' })}'`,
    )
    expect(posixResumeCmd).toContain("--conversation 'agy-conv-turbo-1'")
    const persistedPosixResumed = await posixTurbo.cliAgents.cliAgentsApi.get(startedPosix.cliAgentId)
    expect(persistedPosixResumed?.config?.launchCommand).toContain('"artifactReviewPolicy":"always-proceed"')

    // 2. POSIX with allowAllTools: false -> omits artifactReviewPolicy while preserving trustedWorkspaces.
    const posixNormal = await createRuntimeHarness({
      installedAgents: ['antigravity'],
      platform: 'darwin',
      settingsPatch: {
        agents: {
          configs: {
            antigravity: { allowAllTools: false },
          },
        },
      },
    })
    const startedNormal = await posixNormal.runtime.startSession(
      {
        repoPath: posixNormal.repo.dir,
        worktreePath: posixNormal.repo.dir,
        template: 'Antigravity Runtime Template',
        task: 'Verify non-Turbo settings',
      },
      botCaller,
    )
    const normalCmd = posixNormal.terminal.sessions.get(startedNormal.terminalId)!.startupCommands[0]
    expect(normalCmd).toContain(`--settings '${JSON.stringify({ trustedWorkspaces: [posixNormal.repo.dir] })}'`)
    expect(normalCmd).not.toContain('artifactReviewPolicy')
    expect(normalCmd).not.toContain('--dangerously-skip-permissions')

    // 3. Windows with allowAllTools: true -> stages per-session antigravity-settings.json, passes --settings '<path>'
    //    on start and resume, reflects it in frozen config, and cleans it up on stop/exit.
    const winTurbo = await createRuntimeHarness({
      installedAgents: ['antigravity'],
      platform: 'win32',
      settingsPatch: {
        agents: {
          configs: {
            antigravity: { allowAllTools: true },
          },
        },
      },
    })
    const startedWin = await winTurbo.runtime.startSession(
      {
        repoPath: winTurbo.repo.dir,
        worktreePath: winTurbo.repo.dir,
        template: 'Antigravity Runtime Template',
        task: 'Verify Windows Turbo settings',
      },
      botCaller,
    )
    const winSettingsPath = path.join(
      winTurbo.dataDir,
      'cli-agent-runtime',
      'sessions',
      startedWin.cliAgentId,
      'antigravity-settings.json',
    )
    expect(existsSync(winSettingsPath)).toBe(true)
    expect(JSON.parse(await fs.readFile(winSettingsPath, 'utf8'))).toEqual({
      trustedWorkspaces: [winTurbo.repo.dir],
      artifactReviewPolicy: 'always-proceed',
    })
    const winStartCmd = winTurbo.terminal.sessions.get(startedWin.terminalId)!.startupCommands[0]
    expect(winStartCmd.match(/--settings/g)).toHaveLength(1)
    expect(winStartCmd).toContain(`--settings '${winSettingsPath.replaceAll("'", "''")}'`)
    expect(winStartCmd).not.toContain('{"')
    expect(winStartCmd).toContain('--dangerously-skip-permissions')
    const persistedWin = await winTurbo.cliAgents.cliAgentsApi.get(startedWin.cliAgentId)
    expect(persistedWin?.config?.launchCommand).toContain(`--settings '${winSettingsPath.replaceAll("'", "''")}'`)

    // Stop cleans up the session runtime directory (and its staged settings file).
    winTurbo.cliAgents.handleHookNote(startedWin.terminalId, {
      status: { activity: 'ready', detail: 'Ready', at: Date.now() },
      agentName: 'Antigravity CLI',
      sessionId: 'agy-conv-win-1',
    })
    await winTurbo.runtime.stopSession(startedWin.cliAgentId, {}, botCaller)
    expect(existsSync(winSettingsPath)).toBe(false)

    // Resume recreates the staged settings file and passes --settings '<path>' cleanly.
    const resumedWin = await winTurbo.runtime.resumeSession(
      { cliAgentId: startedWin.cliAgentId },
      botCaller,
    )
    expect(existsSync(winSettingsPath)).toBe(true)
    expect(JSON.parse(await fs.readFile(winSettingsPath, 'utf8'))).toEqual({
      trustedWorkspaces: [winTurbo.repo.dir],
      artifactReviewPolicy: 'always-proceed',
    })
    const winResumeCmd = winTurbo.terminal.sessions.get(resumedWin.terminalId)!.startupCommands[0]
    expect(winResumeCmd.match(/--settings/g)).toHaveLength(1)
    expect(winResumeCmd).toContain(`--settings '${winSettingsPath.replaceAll("'", "''")}'`)
    expect(winResumeCmd).toContain("--conversation 'agy-conv-win-1'")
    const persistedWinResumed = await winTurbo.cliAgents.cliAgentsApi.get(startedWin.cliAgentId)
    expect(persistedWinResumed?.config?.launchCommand).toContain(`--settings '${winSettingsPath.replaceAll("'", "''")}'`)

    await winTurbo.runtime.stopSession(startedWin.cliAgentId, {}, botCaller)
    expect(existsSync(winSettingsPath)).toBe(false)

    // 4. Windows with allowAllTools: false -> no staged settings file and no --settings flag.
    const winNormal = await createRuntimeHarness({
      installedAgents: ['antigravity'],
      platform: 'win32',
      settingsPatch: {
        agents: {
          configs: {
            antigravity: { allowAllTools: false },
          },
        },
      },
    })
    const startedWinNormal = await winNormal.runtime.startSession(
      {
        repoPath: winNormal.repo.dir,
        worktreePath: winNormal.repo.dir,
        template: 'Antigravity Runtime Template',
        task: 'Verify Windows non-Turbo',
      },
      botCaller,
    )
    const winNormalSettingsPath = path.join(
      winNormal.dataDir,
      'cli-agent-runtime',
      'sessions',
      startedWinNormal.cliAgentId,
      'antigravity-settings.json',
    )
    expect(existsSync(winNormalSettingsPath)).toBe(false)
    const winNormalCmd = winNormal.terminal.sessions.get(startedWinNormal.terminalId)!.startupCommands[0]
    expect(winNormalCmd).not.toContain('--settings')
    expect(winNormalCmd).not.toContain('artifactReviewPolicy')
  })

  it('surfaces Antigravity PTY approval prompts as waiting in runtime/sendMessage and clears cleanly on PostToolUse (issue #237)', async () => {
    const h = await createRuntimeHarness({ installedAgents: ['antigravity'] })
    const ownerCaller: CliAgentCaller = { kind: 'owner' }

    const started = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        worktreePath: h.repo.dir,
        agent: 'antigravity',
        task: 'Update checklist steps',
      },
      ownerCaller,
    )

    h.cliAgents.handleHookNote(started.terminalId, {
      status: { activity: 'working', detail: 'update_steps', at: Date.now() },
      agentName: 'Antigravity CLI',
      sessionId: 'agy-pty-wait-1',
      rawNote: { hookEventName: 'PreToolUse', conversationId: 'agy-pty-wait-1', toolCall: { name: 'update_steps', args: {} } },
    })

    // Simulate Antigravity approval prompt split across PTY chunks.
    h.cliAgents.terminalHooks.handleTerminalData?.(started.terminalId, 'Grant requested ')
    h.cliAgents.terminalHooks.handleTerminalData?.(
      started.terminalId,
      'permission?\r\n  tool:update_steps\r\n❯ Allow once\r\n  Deny\r\n',
    )

    const waitingSnap = await h.runtime.getSessionSnapshot(started.cliAgentId)
    expect(waitingSnap?.liveActivity).toBe('waiting')
    expect(waitingSnap?.activity).toBe('Needs your permission: tool:update_steps')
    expect(waitingSnap?.record.activity).toBe('Needs your permission: tool:update_steps')

    // send_cli_agent_message must reject while waiting on PTY approval prompt.
    await expect(h.runtime.sendMessage(started.cliAgentId, 'Follow up now', ownerCaller)).rejects.toMatchObject({
      code: 'waiting',
    })

    // PostToolUse hook clears waiting cleanly even though statusFromHook returns null.
    h.cliAgents.handleHookNote(started.terminalId, {
      agentName: 'Antigravity CLI',
      sessionId: 'agy-pty-wait-1',
      rawNote: { hookEventName: 'PostToolUse', conversationId: 'agy-pty-wait-1', toolCall: { name: 'update_steps', args: {} } },
    })
    const clearedSnap = await h.runtime.getSessionSnapshot(started.cliAgentId)
    expect(clearedSnap?.liveActivity).toBe('working')
    expect(clearedSnap?.activity).toBe('update_steps')

    // Stop hook settles to idle so follow-up sendMessage succeeds.
    h.cliAgents.handleHookNote(started.terminalId, {
      status: { activity: 'done', detail: 'Finished', at: Date.now() },
      agentName: 'Antigravity CLI',
      sessionId: 'agy-pty-wait-1',
      rawNote: { hookEventName: 'Stop', conversationId: 'agy-pty-wait-1', fullyIdle: true },
    })
    const sent = await h.runtime.sendMessage(started.cliAgentId, 'Continue', ownerCaller)
    expect(sent.accepted).toBe(true)
  })

  it('allows untested Antigravity versions with recorded launch version, and blocks known-broken versions on both startSession and resumeSession (issue #237)', async () => {
    const ownerCaller: CliAgentCaller = { kind: 'owner' }

    // 1. Untested version remains launchable and records cliVersion/cliVersionStatus in frozen config.
    const untested = await createRuntimeHarness({
      installedAgents: ['antigravity'],
      antigravityAgentInfo: {
        available: true,
        version: '1.6.8',
        versionStatus: 'untested',
        versionWarning: 'Antigravity CLI v1.6.8 is outside OpenGit tested range (1.6.5–1.6.7).',
      },
    })
    const startedUntested = await untested.runtime.startSession(
      {
        repoPath: untested.repo.dir,
        worktreePath: untested.repo.dir,
        agent: 'antigravity',
        task: 'Launch on untested version',
      },
      ownerCaller,
    )
    expect(startedUntested.config?.cliVersion).toBe('1.6.8')
    expect(startedUntested.config?.cliVersionStatus).toBe('untested')

    // 2. Known-broken version (available: true, versionStatus: 'blocked') blocks startSession AND resumeSession!
    const h = await createRuntimeHarness({
      installedAgents: ['antigravity'],
      antigravityAgentInfo: {
        available: true,
        version: '1.6.7',
        versionStatus: 'ok',
        versionWarning: null,
      },
    })

    // Start while 1.6.7 is ok, record harnessSessionId, then stop so it is resumable.
    const startedOk = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        worktreePath: h.repo.dir,
        agent: 'antigravity',
        task: 'Resumable session',
      },
      ownerCaller,
    )
    expect(startedOk.config?.cliVersion).toBe('1.6.7')
    h.cliAgents.handleHookNote(startedOk.terminalId, {
      status: { activity: 'ready', detail: 'Ready', at: Date.now() },
      agentName: 'Antigravity CLI',
      sessionId: 'agy-conv-block-check',
    })
    await h.runtime.stopSession(startedOk.cliAgentId, {}, ownerCaller)

    // Switch installed binary status to known-broken -> BOTH startSession and resumeSession fail with agent_unavailable!
    h.setAntigravityAgentInfo({
      available: true,
      version: '1.6.9',
      versionStatus: 'blocked',
      versionWarning: 'Antigravity CLI v1.6.9 is known to be incompatible with OpenGit and is blocked from launching.',
    })
    await expect(
      h.runtime.startSession(
        {
          repoPath: h.repo.dir,
          worktreePath: h.repo.dir,
          agent: 'antigravity',
          task: 'Should be blocked',
        },
        ownerCaller,
      ),
    ).rejects.toMatchObject({
      code: 'agent_unavailable',
      message: expect.stringContaining('1.6.9'),
    })

    await expect(
      h.runtime.resumeSession({ cliAgentId: startedOk.cliAgentId }, ownerCaller),
    ).rejects.toMatchObject({
      code: 'agent_unavailable',
      message: expect.stringContaining('1.6.9'),
    })
  })

  it('stages single-line initial tasks over 256 bytes into a prompt file so startup commands stay below macOS 1024-byte MAX_CANON', async () => {
    const h = await createRuntimeHarness({
      installedAgents: ['antigravity'],
      stageRealPromptFiles: true,
      settingsPatch: {
        agents: {
          configs: {
            antigravity: {
              allowAllTools: true,
              defaultModel: 'gemini-4-neon',
            },
          },
        },
      },
    })
    const longSingleLineTask =
      'READ-ONLY investigation for GitHub issue #245: add board-defined colored labels assignable to cards. ' +
      'Inspect the repository in this new worktree without editing files and produce a concrete implementation proposal covering: ' +
      '(1) current architecture and exact problems; (2) affected files and symbols across shared validation, SQLite schema migration and replay, ' +
      'services, tools, IPC, REST/SSE, Desktop and Remote Web UI, and specs; (3) coordination with sibling migrations and UI tokens; ' +
      '(4) comprehensive unit, migration, and E2E test plan and commands; (5) rollback and risk mitigation notes.'
    expect(longSingleLineTask.includes('\n')).toBe(false)
    expect(longSingleLineTask.length).toBeGreaterThan(256)
    expect(longSingleLineTask.length).toBeLessThan(2_000)

    const started = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        worktreePath: h.repo.dir,
        agent: 'antigravity',
        reasoningEffort: 'high',
        task: longSingleLineTask,
      },
      { kind: 'owner' },
    )

    const session = h.terminal.sessions.get(started.terminalId)
    expect(session?.startupCommands).toHaveLength(1)
    const writtenCmd = session!.startupCommands[0]
    expect(writtenCmd).toContain('--prompt-interactive "$(cat \'')
    expect(writtenCmd).not.toContain('(5) rollback and risk mitigation notes.')
    expect(Buffer.byteLength(writtenCmd, 'utf8')).toBeLessThan(1024)

    const promptPathMatch = writtenCmd.match(/\$\(cat '([^']+)'\)/)
    expect(promptPathMatch?.[1]).toBeTruthy()
    expect(await fs.readFile(promptPathMatch![1], 'utf8')).toBe(longSingleLineTask)
  })

  it('recovers managed Antigravity PTY readiness after a boot-time PTY approval prompt enter/exit sequence', async () => {
    const h = await createRuntimeHarness({
      installedAgents: ['antigravity'],
      timings: { startupReadinessTimeoutMs: 5_000 },
    })
    const started = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        worktreePath: h.repo.dir,
        agent: 'antigravity',
      },
      { kind: 'owner' },
    )
    expect(started.startupState).toBe('booting')

    // Simulate terminal.ts ordering: cliAgents.handleTerminalData runs BEFORE session.dataListeners.
    // 1. Approval prompt appears during boot -> PTY waiting (startupState remains booting).
    const approvalChunk = '⚠️  Grant requested permission?\r\n  tool:update_steps\r\n❯ Allow once\r\n'
    h.cliAgents.terminalHooks.handleTerminalData?.(started.terminalId, approvalChunk)
    h.terminal.emitOutput(started.terminalId, approvalChunk)
    expect(h.runtime.getLiveInfo(started.cliAgentId)).toMatchObject({
      startupState: 'booting',
      liveActivity: 'waiting',
    })

    // 2. User approves and Antigravity renders its ready screen -> handleTerminalData emits PTY working,
    // then session.dataListeners emits the same chunk to the PTY readiness detector.
    const readyChunk = '\x1b[2J\x1b[HAntigravity\r\n❯ \r\n? for shortcuts   shift+tab to switch modes\r\n'
    h.cliAgents.terminalHooks.handleTerminalData?.(started.terminalId, readyChunk)
    h.terminal.emitOutput(started.terminalId, readyChunk)

    expect(h.runtime.getLiveInfo(started.cliAgentId)).toMatchObject({
      startupState: 'ready',
      liveActivity: 'ready',
    })
    const rec = await h.cliAgents.cliAgentsApi.get(started.cliAgentId)
    expect(rec?.status).toBe('idle')
    expect(rec?.activity).toBe('Waiting for a task')
  })

  it('persists Waiting for a task in SQLite for custom interactive no-task launches', async () => {
    const h = await createRuntimeHarness()
    const started = await h.runtime.startSession(
      {
        repoPath: h.repo.dir,
        worktreePath: h.repo.dir,
        agent: 'custom',
        command: 'my-custom-cli',
      },
      { kind: 'owner' },
    )
    expect(started.startupState).toBe('ready')
    expect(started.activity).toBe('Waiting for a task')
    const rec = await h.cliAgents.cliAgentsApi.get(started.cliAgentId)
    expect(rec?.activity).toBe('Waiting for a task')
  })
})
