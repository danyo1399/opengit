import { app as electronApp, BrowserWindow } from 'electron'
import { appendFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import * as core from '@opengit/core/git'
import type { OpenGitApi, RepoApi } from '../shared/api'
import type { EventMap, EventPattern, EventTopic } from '../shared/events'
import type { AiSettings, AppSettings, GitStatus } from '../shared/types'
import { MIN_GIT_VERSION } from '../shared/gitStatus'
import { isProviderUsable, LIVE_SERVER_PREFERRED_PORT, mergeSettings } from '../shared/settings'
import { createAiApi } from './ai'
import { hydrateBotActivityEntries } from './activity'
import { createAppApi } from './appApi'
import { CheckoutCache, DEFAULT_CHECKOUT_CACHE_TTL_MS } from './checkoutCache'
import { createGitApi, retryingSignIn, type SignInRecovery } from './git'
import { applyStoredCredentials, checkStoredTokens, createGitHubApi, refusedSignInHint, repositoryAccessHint, stopTokenRefreshTimer } from './github'
import { createGitHubAccountStore } from './githubAccounts'
import { createGitHubIssueFilterStore } from './githubIssueFilters'
import { createGitLabApi } from './gitlab'
import {
  applyStoredAzureCredentials,
  azureRepositoryAccessHint,
  checkStoredAzureTokens,
  createAzureApi,
  refusedAzureSignInHint,
  stopAzureTokenRefreshTimer,
} from './azure'
import { createAzureAccountStore } from './azureAccounts'
import { createBitbucketApi } from './bitbucket'
import { createJiraApi } from './jira'
import { createJiraAccountStore } from './jiraAccounts'
import { createTrelloApi } from './trello'
import { RepoManager } from './repos'
import { createRepoPinsStore } from './repoPins'
import { createLiveServerApi } from './liveServer'
import { createRemoteWebServer, type RemoteWebServerHandle } from './remoteWebServer'
import { createWebPushService } from './webPush'
import { setAgentStatusEventBus, setAgentStatusListener } from './agentStatus'
import { createCliAgentsService } from './cliAgents'
import { createCliAgentRuntime } from './cliAgentRuntime'
import { createCliAgentTemplatesService, type CliAgentTemplatesService } from './cliAgentTemplates'
import { createCliAgentWatchService, type CliAgentWatchService } from './cliAgentWatches'
import { registerCliAgentBotTools } from './botCliAgentTools'
import { createSavedAgentSessionsStore } from './savedAgentSessions'
import { createDatabaseService } from './database/service'
import { createTerminalApi } from './terminal'
import { createAgentChatApi } from './agentChat'
import { createBotsApi } from './bots'
import { createBotBackgroundJobsService, type BotBackgroundJobsService } from './botBackgroundJobs'
import { registerJobBotTools } from './botJobTools'
import { createRoutineService, type RoutineService } from './botRoutines'
import { createBotTasksService, type BotTasksService } from './botTasks'
import { registerBotTaskTools } from './botTaskTools'
import { registerOpenGitBotTools } from './botOpenGitTools'
import { BotToolRegistry } from './botToolRegistry'
import { createPromptStore } from './prompts'
import { createMcpService, type McpService } from './mcp'
import { createSecretsStore } from './secrets'
import { createPiBackend } from './piBackend'
import { broadcast, registerApi } from './rpc'
import { recordActivity, recordActivityError, setActivityBroadcaster, setExtendedActivityLog } from './activity'
import {
  createAppNotificationsService,
  createDatabaseAlertNotificationHandler,
} from './appNotifications'
import { listDatabaseAlerts, recordDatabaseAlert, setDatabaseAlertBroadcaster } from './db/alerts'
import { createSharedOpengitDb } from './db/opengitDb'
import { attachRendererBridge, createEventBus, type EventBus } from './events'
import { createLockService, type LockService } from './lockService'
import { createQueuesService, type QueuesService } from './queues'
import { createJobsService, NonRetryableJobError, type JobsService } from './jobs'
import { createWorkflowsService, type WorkflowsService } from './workflows'
import { createAssignIssueToAgentSeed, registerWorkflowCapabilityTools } from './systemWorkflows'
import { registerWorkflowBotTools } from './workflowBotTools'
import { applyWindowTheme, applyZoom, loadSettings, mutateSettings, saveSettings } from './settings'
import { activeProfile, activeProfileDataDir, applyActiveIdentity, baseDataDir } from './profiles'
import { detectGit } from './tooling'
import { installMenu } from './menu'
import { createDefaultUpdater, type UpdaterHandle } from './updater'
import type { BotsWindowPresenceState, BotsWindowPresenceUpdate } from '../shared/botsWindow'
import { createBotNotificationService } from './botNotifications'
import { showSystemNotification } from './notifications'
import type { WindowManager } from './windowManager'
import { logger } from './log'

const log = logger('app')
const lockLog = logger('locks')

export interface ApiHandle {
  repos: RepoManager
  /** Profile-scoped in-memory keyed lock service for main-process async critical sections. */
  locks: LockService
  /** Typed main-process publish/subscribe event bus with optional durable topics. */
  events: EventBus
  /** Durable message queues service backed by `opengit.sqlite`. */
  queues: QueuesService
  /** Durable background jobs service backed by `opengit.sqlite`. */
  jobs: JobsService
  /** Durable code-mode workflows service backed by `opengit.sqlite`. */
  workflows: WorkflowsService
  /** Handle an `opengit-media://` protocol request for bot attachments, thumbnails, and scoped path-only media. */
  handleBotMediaRequest: (request: Request) => Promise<Response>
  /** Notify main services that the primary window renderer is ready (e.g. flush queued bot bell notifications). */
  onPrimaryReady: () => void
  /** Notify main services that Bots window presence/focus/selection changed. */
  onBotsPresenceChanged: (presence: BotsWindowPresenceState, update?: BotsWindowPresenceUpdate) => void
  /** Stop watching every repository and shut down background services cleanly. */
  shutdown: () => void
}

export interface StartApiOptions {
  windowManager?: WindowManager
  onStartupConfirmed?: () => void
  onStartupFailure?: (reason: string) => void
}

/**
 * Wire the typed API to the engine, the file system and the network, and
 * start answering the renderer's calls.
 */
export async function startApi(options: StartApiOptions = {}): Promise<ApiHandle> {
  const sharedOpengitDb = createSharedOpengitDb({
    filePath: () => path.join(activeProfileDataDir(), 'opengit.sqlite'),
    log: (message) => log.info(message),
    afterMigrate: (from, to) => {
      recordActivity({
        scope: 'application',
        repoPath: null,
        at: Date.now(),
        label: 'Database migration',
        detail: `opengit v${from} → v${to}`,
        durationMs: 0,
        ok: true,
        error: '',
      })
    },
    onAlert: (alert) => recordDatabaseAlert(alert),
  })

  // Initialize the profile-scoped keyed lock service and typed main-process event bus
  // before feature services so every service shares one lifecycle and disposal boundary.
  const locks = createLockService({
    onLog: (level, message, context) => {
      lockLog[level](message, context)
    },
  })
  const events = createEventBus({ sharedDb: sharedOpengitDb })
  const appNotifications = createAppNotificationsService({
    sharedDb: sharedOpengitDb,
    eventBus: events,
  })
  const handleDatabaseAlertNotification = createDatabaseAlertNotificationHandler({
    recordNotification: (input) => appNotifications.record(input),
    isSystemNotificationsEnabled: async () => (await loadSettings()).systemNotifications,
    showSystemNotification,
    onError: (id, error) => {
      log.warn('failed to record durable database alert notification', { id, error })
    },
  })
  const detachRendererBridge = attachRendererBridge(events, broadcast)
  setActivityBroadcaster((entry) => events.publish('activity.entry', { entry }))
  setDatabaseAlertBroadcaster((alert) => {
    handleDatabaseAlertNotification(alert)
    events.publish('database.alert', alert)
  })
  setAgentStatusEventBus(events)

  const checkoutCache = new CheckoutCache({
    ttlMs: DEFAULT_CHECKOUT_CACHE_TTL_MS,
    onUpdated: (commonDir, checkouts) => events.publish('git.checkouts', { commonDir, checkouts }),
  })
  const repos = new RepoManager((repoPath, reason, commonDir) => {
    checkoutCache.invalidate(commonDir ?? repoPath)
    events.publish('repo.changed', { repoPath, reason, ...(commonDir ? { commonDir } : {}) })
  })
  let gitStatus: GitStatus = { status: 'missing', path: '', version: '', minVersion: MIN_GIT_VERSION }

  /** Point the engine at the configured git executable. Hooks inherit its PATH. */
  const configureGit = async (
    preferred: string,
    opts: { refreshPath?: boolean; broadcast?: boolean } = {},
  ): Promise<GitStatus> => {
    const next = await detectGit(preferred, { refreshPath: opts.refreshPath })
    gitStatus = next
    const engineBinary =
      next.path ||
      next.configuredPath ||
      (process.env.OPENGIT_TEST_NO_SYSTEM_GIT === '1' ? '__opengit_missing_git__' : 'git')
    core.setGitBinary(engineBinary)
    const basePath = process.env.PATH ?? ''
    let effectivePath = basePath
    if (next.path && path.isAbsolute(next.path)) {
      const binDir = path.dirname(next.path)
      const dirs = basePath.split(path.delimiter).filter(Boolean)
      if (!dirs.includes(binDir)) effectivePath = [binDir, ...dirs].join(path.delimiter)
    }
    core.setGitEnv({ PATH: effectivePath })
    if (next.status === 'ok') {
      log.info('git configured', { preferred, status: next.status, path: next.path, version: next.version, PATH: effectivePath })
    } else {
      log.warn('git unavailable or unsupported', { preferred, status: next.status, path: next.path, version: next.version, detail: next.detail, PATH: effectivePath })
    }
    if (opts.broadcast !== false) events.publish('git.status', next)
    return next
  }
  const initialSettings = await loadSettings()
  let currentTheme = initialSettings.theme
  let currentNotificationCategories = initialSettings.notificationCategories
  let lastIgnoredPatternsKey = initialSettings.agents.ignoredArtifactPatterns.join('\0')
  await configureGit(initialSettings.gitPath, { broadcast: false })
  // Native surfaces such as dialogs and scrollbars follow the chosen theme.
  applyWindowTheme(initialSettings.theme)
  // The identity of the profile the app runs in reaches git before anything commits: this copy's alone,
  // and the global .gitconfig too where the profile says to.
  await applyActiveIdentity()

  // The tokens of the GitHub and Azure DevOps accounts signed in to in Preferences reach git before anything fetches.
  const githubAccounts = createGitHubAccountStore()
  await applyStoredCredentials(await githubAccounts.list())
  const githubIssueFilters = createGitHubIssueFilterStore(() => baseDataDir() || electronApp.getPath('userData'))
  const azureAccounts = createAzureAccountStore()
  await applyStoredAzureCredentials(await azureAccounts.list())
  const jiraAccounts = createJiraAccountStore()
  const prompts = createPromptStore(
    () => activeProfileDataDir(),
    (library) => events.publish('prompts.changed', library),
  )
  let mcpRef: McpService | null = null
  const secrets = createSecretsStore(() => activeProfileDataDir(), {
    onChanged: (state) => {
      events.publish('secrets.changed', state)
      void mcpRef?.notifySecretsChanged()
    },
  })

  // Whether every git call reaches the activity log follows the settings, from the first call on.
  setExtendedActivityLog(initialSettings.extendedActivityLog)
  sharedOpengitDb.open()
  for (const existingAlert of listDatabaseAlerts()) {
    handleDatabaseAlertNotification(existingAlert)
  }
  events.start()

  const testEventsLog = process.env.OPENGIT_TEST_EVENTS_LOG
  if (testEventsLog) {
    const subscriberId = process.env.OPENGIT_TEST_EVENTS_SUBSCRIBER?.trim() || 'test.e2e'
    const pattern = (process.env.OPENGIT_TEST_EVENTS_TOPIC?.trim() || 'bot.settled') as EventPattern
    events.subscribeDurable(subscriberId, pattern, (payload, envelope) => {
      mkdirSync(path.dirname(testEventsLog), { recursive: true })
      appendFileSync(
        testEventsLog,
        `${JSON.stringify({
          subscriberId,
          topic: envelope.topic,
          seq: envelope.seq,
          durable: envelope.durable,
          at: envelope.at,
          payload,
        })}\n`,
        'utf8',
      )
    })
  }
  const testEventsPublish = process.env.OPENGIT_TEST_EVENTS_PUBLISH
  if (testEventsPublish) {
    try {
      const parsed = JSON.parse(testEventsPublish) as
        | { topic: EventTopic; payload: EventMap[EventTopic]; durable?: boolean }
        | Array<{ topic: EventTopic; payload: EventMap[EventTopic]; durable?: boolean }>
      const items = Array.isArray(parsed) ? parsed : [parsed]
      for (const item of items) {
        if (item && typeof item.topic === 'string') {
          events.publish(item.topic, item.payload, { durable: item.durable ?? true })
        }
      }
    } catch (error) {
      log.warn('failed to process OPENGIT_TEST_EVENTS_PUBLISH fixture', { error })
    }
  }

  // Initialize durable queues before feature services so they can register consumers
  // in phase 1 before `queues.start()` launches recovery and worker loops in phase 2.
  let botsRef: ReturnType<typeof createBotsApi> | null = null
  const queues = createQueuesService({
    sharedDb: sharedOpengitDb,
    eventBus: events,
  })
  const jobs = createJobsService({
    sharedDb: sharedOpengitDb,
    eventBus: events,
    resolveBotName: (botId) => botsRef?.getBotContext(botId)?.botName ?? null,
    onChanged: (payload) => events.publish('job.list', payload),
  })
  const testJobsLog = process.env.OPENGIT_TEST_JOBS_LOG
  if (testJobsLog || process.env.OPENGIT_TEST_JOBS_FIXTURE === '1') {
    const appendTestJobLog = (entry: Record<string, unknown>): void => {
      if (!testJobsLog) return
      mkdirSync(path.dirname(testJobsLog), { recursive: true })
      appendFileSync(testJobsLog, `${JSON.stringify(entry)}\n`, 'utf8')
    }
    const waitWithAbort = (ms: number, signal: AbortSignal): Promise<boolean> =>
      new Promise<boolean>((resolve) => {
        if (signal.aborted) {
          resolve(false)
          return
        }
        const onAbort = (): void => {
          clearTimeout(timer)
          resolve(false)
        }
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', onAbort)
          resolve(true)
        }, ms)
        signal.addEventListener('abort', onAbort, { once: true })
      })

    jobs.register<{
      botName?: string
      filename?: string
      target?: string
      holdMs?: number
      failMessage?: string
      failOnFirstRun?: boolean
      nonRetryable?: boolean
      summary?: string
    }>('test.work', {
      label: 'Test background job',
      description: 'Deterministic E2E fixture job kind',
      concurrency: 2,
      maxAttempts: 3,
      describeTarget: (payload) => {
        if (payload?.botName && payload?.filename) return `${payload.botName} · ${payload.filename}`
        return payload?.target ?? null
      },
      handler: async (payload, ctx) => {
        const holdMs = typeof payload?.holdMs === 'number' && payload.holdMs > 0 ? payload.holdMs : 0
        if (holdMs > 0) {
          const completed = await waitWithAbort(holdMs, ctx.signal)
          if (!completed) {
            appendTestJobLog({ id: ctx.jobId, kind: ctx.kind, attempt: ctx.attempt, status: 'aborted', at: Date.now() })
            return
          }
        }
        if (payload?.failMessage) {
          if (payload.nonRetryable) {
            throw new NonRetryableJobError(payload.failMessage)
          }
          throw new Error(payload.failMessage)
        }
        const summary = payload?.summary ?? 'Completed'
        appendTestJobLog({ id: ctx.jobId, kind: ctx.kind, attempt: ctx.attempt, status: 'done', summary, at: Date.now() })
        return { summary }
      },
    })
  }
  const testQueueConsumerLog = process.env.OPENGIT_TEST_QUEUE_CONSUMER_LOG
  if (testQueueConsumerLog) {
    const testQueueName = process.env.OPENGIT_TEST_QUEUE_NAME?.trim() || 'test.e2e'
    queues.consume<{ holdMs?: number; [key: string]: unknown }>(
      testQueueName,
      async (message, ctx) => {
        const holdMs =
          message.payload && typeof message.payload === 'object' && typeof message.payload.holdMs === 'number'
            ? message.payload.holdMs
            : 0
        if (holdMs > 0) {
          await new Promise<void>((resolve) => {
            const onAbort = (): void => {
              clearTimeout(timer)
              resolve()
            }
            const timer = setTimeout(() => {
              ctx.signal.removeEventListener('abort', onAbort)
              resolve()
            }, holdMs)
            ctx.signal.addEventListener('abort', onAbort, { once: true })
          })
          if (ctx.signal.aborted) return
        }
        mkdirSync(path.dirname(testQueueConsumerLog), { recursive: true })
        appendFileSync(
          testQueueConsumerLog,
          `${JSON.stringify({
            id: message.id,
            queue: message.queue,
            partitionKey: message.partitionKey,
            payload: message.payload,
            attempts: message.attempts,
            maxAttempts: message.maxAttempts,
            at: Date.now(),
          })}\n`,
          'utf8',
        )
      },
      { concurrency: 2, leaseMs: 30_000, maxAttempts: 3 },
    )
  }

  const cliAgentsService = createCliAgentsService({
    dataDir: () => activeProfileDataDir(),
    sharedDb: sharedOpengitDb,
    eventBus: events,
  })
  cliAgentsService.setRecordingEnabled(initialSettings.agents.recordConversations)
  cliAgentsService.open()
  const databaseService = createDatabaseService({
    dataDir: () => activeProfileDataDir(),
  })
  setAgentStatusListener((note) => {
    const managed =
      cliAgentsService.isManagedTerminal(note.id) || cliAgentsService.getAgentIdForTerminal(note.id) !== null
    const cliAgentId = cliAgentsService.handleHookNote(note.id, {
      status: note.status,
      agentName: note.agent,
      sessionId: note.sessionId,
      prompt: note.prompt,
      reason: note.reason,
      rawNote: note.rawNote,
    })
    // Managed and bound-agent terminals rely on committed transitions from handleHookNote.
    // Suppress raw agent:status broadcasts when handleHookNote rejects a mismatched-harness note
    // or fails to commit a transition.
    return managed && !cliAgentId ? false : cliAgentId
  })
  const terminal = createTerminalApi({ cliAgents: cliAgentsService.terminalHooks })
  const liveServer = createLiveServerApi({
    onChange: (servers) => events.publish('liveServer.changed', { servers }),
    preferredPort: initialSettings.liveServerUsePreferredPort ? LIVE_SERVER_PREFERRED_PORT : undefined,
  })
  const github = createGitHubApi({
    onHosts: (hosts) => events.publish('github.hosts', { hosts }),
    accounts: githubAccounts,
    issueFilters: githubIssueFilters,
    onIssueFiltersChanged: (repoKey, filters) => events.publish('github.issueFilters', { repoKey, filters }),
    onIssueCreateProgress: (progress) => events.publish('issue.createProgress', progress),
  })
  const catalogBaseUrl = process.env.OPENGIT_PI_CATALOG_BASE_URL?.trim() || undefined
  const parsedCatalogTimeoutMs = Number.parseInt(process.env.OPENGIT_PI_CATALOG_REFRESH_TIMEOUT_MS ?? '', 10)
  const catalogRefreshTimeoutMs =
    Number.isFinite(parsedCatalogTimeoutMs) && parsedCatalogTimeoutMs >= 100 ? parsedCatalogTimeoutMs : undefined
  const knownUsableBuiltinProviderIds = new Set(
    initialSettings.ai.providers.filter((p) => p.kind === 'builtin' && isProviderUsable(p)).map((p) => p.id),
  )
  let chatRef: ReturnType<typeof createAgentChatApi> | null = null
  let updaterRef: UpdaterHandle | null = null
  const handleSettingsChanged = (settings: AppSettings): void => {
    currentTheme = settings.theme
    currentNotificationCategories = settings.notificationCategories
    botsRef?.syncNotificationCategories(settings.notificationCategories)
    applyWindowTheme(settings.theme)
    setExtendedActivityLog(settings.extendedActivityLog)
    applyZoom(settings.zoom)
    chatRef?.setAccess(settings.agents.chatAccess)
    cliAgentsService.setRecordingEnabled(settings.agents.recordConversations)
    liveServer.setPreferredPort(settings.liveServerUsePreferredPort ? LIVE_SERVER_PREFERRED_PORT : undefined)
    updaterRef?.setOneClickUpdates(settings.previewFeatures.oneClickUpdates)
    const nextIgnoredPatternsKey = settings.agents.ignoredArtifactPatterns.join('\0')
    if (nextIgnoredPatternsKey !== lastIgnoredPatternsKey) {
      lastIgnoredPatternsKey = nextIgnoredPatternsKey
      checkoutCache.invalidateAll()
    }
    events.publish('settings.changed', settings)
  }
  const aiBackend = createPiBackend({
    agentDir: () => path.join(activeProfileDataDir(), 'agent-runtime'),
    initialSettings: initialSettings.ai,
    readGitHubIssue: (repoPath, number) => github.viewIssue(repoPath, number),
    ...(catalogBaseUrl ? { catalogBaseUrl } : {}),
    ...(catalogRefreshTimeoutMs !== undefined ? { catalogRefreshTimeoutMs } : {}),
    persistCatalogSettings: async (mutate) => {
      const { settings, changed } = await mutateSettings((current) => {
        const nextAi = mutate(current.ai)
        if (!nextAi) return null
        return mergeSettings(current, { ai: nextAi })
      })
      if (changed) {
        handleSettingsChanged(settings)
      }
      return settings.ai
    },
    readLatestSettings: async () => (await loadSettings()).ai,
    onCatalogChanged: (payload) => {
      events.publish('ai.catalog', payload)
      if (payload.catalogChanged) {
        void loadSettings()
          .then(async (settings) => {
            await chatRef?.syncSettings(settings.ai)
            await botsRef?.syncSettings(settings.ai)
          })
          .catch((error: unknown) => {
            log.warn('failed to sync chat and bots after model catalog update', { error })
          })
      }
    },
  })
  const chat = createAgentChatApi({
    backend: aiBackend,
    initialAccess: initialSettings.agents.chatAccess,
    initialSettings: initialSettings.ai,
    storageDir: () => path.join(activeProfileDataDir(), 'chat-sessions'),
    resolveMainCheckout: (cwd) => repos.resolveMainCheckout(cwd),
    eventBus: events,
  })
  chatRef = chat
  const refreshNewlyEnabledBuiltinCatalogs = (nextAi: AiSettings): void => {
    const nextUsable = nextAi.providers
      .filter((p) => p.kind === 'builtin' && isProviderUsable(p))
      .map((p) => p.id)
    const added = nextUsable.filter((id) => !knownUsableBuiltinProviderIds.has(id))
    knownUsableBuiltinProviderIds.clear()
    for (const id of nextUsable) knownUsableBuiltinProviderIds.add(id)
    if (added.length > 0) {
      void aiBackend.refreshModelCatalog?.({ force: false, providers: added }).catch((error: unknown) => {
        log.warn('background built-in model catalog refresh failed', { providers: added, error })
      })
    }
  }
  // A token a provider has since refused is set aside, and git tries again with the user's own credentials.
  const signIn: SignInRecovery = {
    recover: async () => {
      const [gh, az] = await Promise.all([checkStoredTokens(), checkStoredAzureTokens()])
      return gh || az
    },
    hint: async (output) => (await refusedSignInHint(output)) ?? (await refusedAzureSignInHint(output)),
    accessHint: async (output) => (await repositoryAccessHint(output)) ?? (await azureRepositoryAccessHint(output)),
  }

  let botBackgroundJobsRef: BotBackgroundJobsService | null = null
  const gitApi = createGitApi({
    repos,
    signIn,
    onProgress: (repoPath, progress) => events.publish('git.progress', { repoPath, progress }),
    getIgnoredArtifactPatterns: async () => (await loadSettings()).agents.ignoredArtifactPatterns,
    checkoutCache,
    onBeforeRemoveWorktree: (worktreePath) => {
      botBackgroundJobsRef?.cancelJobsForWorktree(worktreePath)
    },
  })
  const gitlab = createGitLabApi({
    onIssueCreateProgress: (progress) => events.publish('issue.createProgress', progress),
  })
  const azure = createAzureApi({ accounts: azureAccounts })
  const jira = createJiraApi({
    accounts: jiraAccounts,
    onAccountChanged: (account) => events.publish('jira.account', { account }),
  })

  const repoPins = createRepoPinsStore({
    dataDir: () => activeProfileDataDir(),
    onChanged: (payload) => events.publish('repo.pins', payload),
  })
  const savedAgentSessionsStore = createSavedAgentSessionsStore({
    dataDir: () => activeProfileDataDir(),
    onChanged: (sessions) => events.publish('savedAgentSessions.changed', { sessions }),
  })
  const windowManager = options.windowManager
  const app = createAppApi({
    repos,
    repoPins,
    savedAgentSessions: savedAgentSessionsStore,
    getGitStatus: () => gitStatus,
    recheckGit: async () => configureGit((await loadSettings()).gitPath, { refreshPath: true, broadcast: true }),
    parentWindow: () =>
      windowManager?.resolveParentWindow() ?? BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null,
    openBotsWindow: async (openOptions) => {
      if (windowManager) await windowManager.openBotsWindow(openOptions)
    },
    navigatePrimaryWindow: async (target) => {
      if (windowManager) await windowManager.navigatePrimaryWindow(target)
    },
    reportBotsWindowState: (state) => {
      windowManager?.reportBotsWindowState(state)
    },
    markWindowReady: (role) => {
      windowManager?.markWindowReady(role)
    },
    closeCurrentWindow: () => {
      windowManager?.closeCurrentWindow()
    },
    onSettingsChanged: handleSettingsChanged,
    updater: {
      getState: () => updaterRef!.getState(),
      setAutoUpdate: (enabled) => updaterRef!.setAutoUpdate(enabled),
      setReceiveReleaseCandidates: (enabled) => updaterRef!.setReceiveReleaseCandidates(enabled),
      checkForUpdates: (userInitiated) => updaterRef!.checkForUpdates(userInitiated),
      downloadUpdate: (userInitiated) => updaterRef!.downloadUpdate(userInitiated),
      installUpdate: () => updaterRef!.installUpdate(),
      confirmStartup: async () => {
        options.onStartupConfirmed?.()
        await updaterRef!.confirmStartup()
      },
      reportStartupFailure: async (reason) => {
        await updaterRef!.reportStartupFailure(reason)
        options.onStartupFailure?.(reason)
      },
    },
  })
  const mcp = createMcpService({
    dataDir: () => activeProfileDataDir(),
    agentDir: () => path.join(activeProfileDataDir(), 'agent-runtime'),
    secrets,
    openExternal: (url) => app.openExternal(url),
    onChanged: (state) => events.publish('mcp.changed', state),
    onConfigChanged: (reason) => {
      void botsRef?.reloadMcpForBots(reason)
      void secrets.list().then((state) => events.publish('secrets.changed', state)).catch(() => undefined)
    },
  })
  mcpRef = mcp
  const trello = createTrelloApi()
  const aiApi = createAiApi({
    backend: aiBackend,
    loadSettings,
    saveSettings,
    updateAiSettings: async (nextAi) => {
      const { settings } = await mutateSettings((current) => {
        const mergedAi: AiSettings = {
          ...nextAi,
          ...(nextAi.knownBuiltinModels === undefined && current.ai.knownBuiltinModels !== undefined
            ? { knownBuiltinModels: current.ai.knownBuiltinModels }
            : {}),
        }
        return mergeSettings(current, { ai: mergedAi })
      })
      handleSettingsChanged(settings)
      return settings
    },
  })
  const getProfileIdentity = () => {
    const profile = activeProfile()
    return {
      profileId: profile.id,
      profileName: profile.name,
      authorName: profile.authorName,
      email: profile.email,
      ...(process.env.GIT_CONFIG_GLOBAL ? { gitConfigGlobal: process.env.GIT_CONFIG_GLOBAL } : {}),
    }
  }

  let routineServiceRef: RoutineService | null = null
  let workflowsServiceRef: WorkflowsService | null = null
  let cliAgentWatchesRef: CliAgentWatchService | null = null
  let botTasksServiceRef: BotTasksService | null = null
  let remoteWebRef: RemoteWebServerHandle | null = null
  let cliAgentTemplatesRef: CliAgentTemplatesService | null = null

  const cliAgentTemplates = createCliAgentTemplatesService({
    sharedDb: sharedOpengitDb,
    listBots: () =>
      (botsRef?.getDb()?.listBots() ?? []).map((b) => ({
        id: b.id,
        name: b.name,
      })),
    listAvailableAgents: () => app.listAgents(),
    getManagedLibrarySkill: (skillId) => {
      const loaded = botsRef?.loadManagedLibrarySkillForTemplate(skillId) ?? null
      return loaded ? { id: loaded.id, name: loaded.name } : null
    },
    isBotsDbDegraded: () => Boolean(botsRef?.isDegraded()),
    listMcpServers: () => mcp.list(),
    onAssignmentsRevoked: (revocations) =>
      cliAgentWatchesRef?.cancelWatchesForTemplateRevocation(revocations) ?? 0,
    eventBus: events,
    onBotAssignmentsChanged: () => {
      botsRef?.broadcastList()
    },
  })
  cliAgentTemplatesRef = cliAgentTemplates

  const cliAgentRuntime = createCliAgentRuntime({
    cliAgents: cliAgentsService,
    terminal,
    repos,
    git: gitApi,
    app,
    chat: chat.api,
    repoPins,
    savedSessions: savedAgentSessionsStore,
    eventBus: events,
    profileDataDir: () => activeProfileDataDir(),
    templates: cliAgentTemplates,
    templateResources: {
      isBotsDbDegraded: () => Boolean(botsRef?.isDegraded()),
      loadManagedSkill: (skillId) => botsRef?.loadManagedLibrarySkillForTemplate(skillId) ?? null,
      resolveTemplateMcpServers: (serverNames, harnessId) =>
        mcp.resolveTemplateMcpServers(serverNames, harnessId),
    },
  })

  // Workspace-level shared tool catalog: all OpenGit, CLI agent, bot, workflow capability, and workflow authoring
  // tools register once here so bot sessions and durable workflow runs stay single-source.
  const toolCatalog = new BotToolRegistry()
  registerOpenGitBotTools(toolCatalog, {
    repos,
    git: gitApi,
    app,
    github,
    gitlab,
    azure,
    jira,
    trello,
  })
  registerCliAgentBotTools(toolCatalog, {
    cliAgents: cliAgentsService,
    runtime: cliAgentRuntime,
  })
  registerWorkflowCapabilityTools(toolCatalog, {
    loadSettings,
    ai: aiApi,
    github,
    gitlab,
    azure,
    jira,
    emitHostAction: (action) => events.publish('workflow.hostAction', action),
  })

  const webPush = createWebPushService({
    dataDir: () => activeProfileDataDir(),
    sharedDb: sharedOpengitDb,
    initialSettings: initialSettings.remoteWeb,
    onDevicesChanged: (result) => {
      events.publish('remoteWeb.pushDevices', result)
      if (remoteWebRef) {
        events.publish('remoteWeb.status', remoteWebRef.getStatus())
      }
    },
  })
  const bots = createBotsApi({
    backend: aiBackend,
    dataDir: () => activeProfileDataDir(),
    initialSettings: initialSettings.ai,
    initialBotsSettings: initialSettings.bots,
    initialNotificationCategories: initialSettings.notificationCategories,
    initialUserContext: initialSettings.userContext,
    locks,
    queues,
    mcp,
    secrets,
    getProfileIdentity,
    toolCatalog,
    eventBus: events,
    getRoutineService: () => routineServiceRef,
    getWorkflowsService: () => workflowsServiceRef,
    getTasksService: () => botTasksServiceRef,
    getCliAgentTemplatesService: () => cliAgentTemplatesRef,
    dispatchPushNotification: (input) => webPush.dispatchNotification(input),
    dispatchTeamCardReminderPush: (notification) => webPush.dispatchTeamCardReminder(notification),
    onRecordNotification: (input) => {
      try {
        appNotifications.record(input)
      } catch (error) {
        log.warn('failed to persist bot notification', { id: input.id, error })
      }
    },
    onBotDeleted: (botId) => {
      cliAgentWatchesRef?.onBotDeleted(botId)
      cliAgentTemplatesRef?.onBotDeleted(botId)
    },
    onBotSessionEnded: (botId) => {
      botBackgroundJobsRef?.cancelJobsForBot(botId)
    },
    hasPendingWork: (botId) => Boolean(botBackgroundJobsRef?.hasActiveJobsForBot(botId)),
  })
  botsRef = bots

  const botNotifications = createBotNotificationService({
    getBotsPresence: () =>
      windowManager?.getBotsPresence() ?? {
        open: false,
        focused: false,
        activeBotId: null,
        subView: null,
        skillLibraryOpen: false,
      },
    resolveBotName: (botId) => bots.getBotContext(botId)?.botName ?? null,
    isSystemNotificationsEnabled: async () => (await loadSettings()).systemNotifications,
    getNotificationCategories: () => currentNotificationCategories,
    showSystemNotification,
    deliverToPrimaryBell: (notification) => windowManager?.sendToPrimary('notification:bot', notification) ?? false,
    persistNotification: (notification) => {
      try {
        appNotifications.record(notification)
      } catch (error) {
        log.warn('failed to persist bot notification from botNotifications', { id: notification.id, error })
      }
    },
    getPersistedNotification: (id) => appNotifications.get(id),
  })
  const unsubBotEventsForNotifications = events.subscribe('bot.event', ({ botId, event }) => {
    botNotifications.handleBotEvent(botId, event)
  })
  const unsubBotRoutineFailuresForNotifications = events.subscribe('bot.routineFailure', (payload) => {
    botNotifications.handleRoutineFailure(payload)
  })
  const unsubBotTeamCardRemindersForNotifications = events.subscribe('bot.teamCardReminder', (payload) => {
    botNotifications.handleTeamCardReminder(payload)
  })

  const parsedTestRetryBackoffMs = process.env.OPENGIT_TEST_ROUTINE_RETRY_BACKOFF_MS
    ?.split(',')
    .map((part) => Number.parseInt(part.trim(), 10))
    .filter((value) => Number.isFinite(value) && value >= 10)
  const botRoutines = createRoutineService({
    getDb: () => bots.getDb(),
    jobs,
    bots: {
      deliverRoutineTrigger: (input) => bots.deliverRoutineTrigger(input),
      hasQueuedRoutinePrompt: (botId, routineId) => bots.hasQueuedRoutinePrompt(botId, routineId),
      hasPendingRoutineRun: (runId) => bots.hasPendingRoutineRun(runId),
      cancelQueuedRoutinePrompts: (botId, routineId, opts) =>
        bots.cancelQueuedRoutinePrompts(botId, routineId, opts),
      getBotName: (botId) => bots.getBotContext(botId)?.botName ?? null,
      getActiveTurnLineage: (botId) => bots.getActiveTurnLineage(botId),
    },
    getTimezone: () => bots.getUserContext().timezone,
    eventBus: events,
    ...(parsedTestRetryBackoffMs && parsedTestRetryBackoffMs.length > 0
      ? { retryBackoffMs: parsedTestRetryBackoffMs }
      : {}),
    onLog: (message) => log.warn(message),
  })
  routineServiceRef = botRoutines
  botRoutines.registerTools(toolCatalog)

  const botBackgroundJobs = createBotBackgroundJobsService({
    jobs,
    queues,
    getBotContext: (botId) => bots.getBotContext(botId),
    deliverWake: (botId, items) => bots.deliverBackgroundJobWake(botId, items),
    getActiveTurnLineage: (botId) => bots.getActiveTurnLineage(botId),
    getShellTool: () => bots.getActiveShellTool(),
  })
  botBackgroundJobsRef = botBackgroundJobs
  botBackgroundJobs.registerTools(toolCatalog)
  registerJobBotTools(toolCatalog, { jobs })
  botBackgroundJobs.register()
  const unsubWorktreeRemovedForBgJobs = events.subscribe('worktree.removed', (payload) => {
    botBackgroundJobs.cancelJobsForWorktree(payload.worktreePath)
  })

  const cliAgentWatches = createCliAgentWatchService({
    sharedDb: sharedOpengitDb,
    queues,
    cliAgents: cliAgentsService,
    runtime: cliAgentRuntime,
    getBotContext: (botId) => bots.getBotContext(botId),
    deliverWake: (botId, items) => bots.deliverCliAgentWatchWake(botId, items),
    getActiveTurnLineage: (botId) => bots.getActiveTurnLineage(botId),
  })
  cliAgentWatchesRef = cliAgentWatches
  cliAgentWatches.registerTools(toolCatalog)
  cliAgentWatches.register()

  const remoteWeb = createRemoteWebServer({
    dataDir: () => activeProfileDataDir(),
    bots: bots.api,
    getBotHomeDir: (botId) => bots.getBotContext(botId)?.homeDir ?? null,
    getTimezone: () => bots.getUserContext().timezone,
    getMessageCollapseMaxLines: () => bots.getMessageCollapseMaxLines(),
    mcp: mcp.api,
    getWorkflows: () => workflowsServiceRef?.api ?? null,
    eventBus: events,
    getProfileName: () => activeProfile().name,
    getTheme: () => currentTheme,
    initialSettings: initialSettings.remoteWeb,
    webPush,
    notifications: appNotifications,
    getNotificationCategories: () => currentNotificationCategories,
    updateNotificationCategories: async (patch) => {
      const updated = await app.updateSettings({ notificationCategories: patch })
      return updated.notificationCategories
    },
    onStatusChanged: (status) => events.publish('remoteWeb.status', status),
  })
  remoteWebRef = remoteWeb

  const workflows = createWorkflowsService({
    sharedDb: sharedOpengitDb,
    queues,
    jobs,
    events,
    toolCatalog,
    getProfileIdentity,
    resolveBotContext: (botId) => bots.getBotContext(botId),
    systemWorkflows: [createAssignIssueToAgentSeed()],
    onChanged: (payload) => events.publish('workflows.changed', payload),
  })
  workflowsServiceRef = workflows
  registerWorkflowBotTools(toolCatalog, {
    getService: () => workflows,
    listBots: () => bots.getDb()?.listBots() ?? [],
  })
  workflows.register()

  const botTasks = createBotTasksService({
    getBotsDb: () => bots.getDb(),
    getLiveTargetState: (botId) => bots.getLiveTargetState(botId),
    isInboxItemQueued: (inboxId) => bots.isInboxItemQueued(inboxId),
    cancelWaitTarget: (input) => bots.cancelWaitTarget(input),
    onBotListIndicatorChanged: () => bots.broadcastList(),
    jobs,
    cliAgentWatches,
    cliAgents: cliAgentsService,
    cliAgentRuntime,
    workflows,
    eventBus: events,
  })
  botTasksServiceRef = botTasks
  registerBotTaskTools(toolCatalog, {
    getService: () => botTasks,
    listBots: () => bots.getDb()?.listBots() ?? [],
  })

  updaterRef = createDefaultUpdater({
    broadcast: (state) => events.publish('update.state', state),
    onDownloadedChanged: (updateReady) => installMenu({ updateReady }),
    openExternal: (url) => app.openExternal(url),
    oneClickUpdates: initialSettings.previewFeatures.oneClickUpdates,
  })

  const repo: RepoApi = {
    inspect: (dir) => repos.inspect(dir),
    commonDirs: (dirs) => repos.commonDirs(dirs),
    watch: (repoPath) => repos.watch(repoPath),
    unwatch: async (repoPath) => repos.unwatch(repoPath),
    init: (dir, options) => repos.init(dir, options),
    clone: (url, dir, options) =>
      retryingSignIn(signIn, () => repos.clone(url, dir, options, (progress) => events.publish('git.progress', { repoPath: dir, progress }))),
    lsRemote: (url, options) => retryingSignIn(signIn, () => core.lsRemote(url, options)),
  }

  const api: OpenGitApi = {
    app: {
      ...app,
      activityLog: async (scope, repoPath) => {
        const live = await app.activityLog(scope, repoPath)
        if (scope !== 'bot') return live
        return hydrateBotActivityEntries(live, bots.listPersistedAiExchangeSummaries(repoPath))
      },
      clearActivity: async (scope, repoPath) => {
        await app.clearActivity(scope, repoPath)
        if (scope === 'bot') {
          bots.clearPersistedAiExchanges(repoPath)
        }
      },
      updateSettings: async (patch) => {
        let settings = await app.updateSettings(patch)
        if (patch.gitPath !== undefined) await configureGit(settings.gitPath, { refreshPath: true, broadcast: true })
        if (patch.ai !== undefined) {
          await aiBackend.syncSettings(settings.ai)
          settings = await loadSettings()
          await chat.syncSettings(settings.ai)
          await bots.syncSettings(settings.ai)
          refreshNewlyEnabledBuiltinCatalogs(settings.ai)
        }
        if (patch.bots !== undefined) {
          bots.syncBotsSettings(settings.bots)
        }
        if (patch.userContext !== undefined) {
          await bots.syncUserContext(settings.userContext).catch((error: unknown) => {
            log.warn('could not refresh bots AGENTS.md after userContext update', { error })
          })
        }
        if (patch.remoteWeb !== undefined) {
          webPush.applySettings(settings.remoteWeb)
          await remoteWeb.applySettings(settings.remoteWeb)
        }
        return settings
      },
    },
    repo,
    git: gitApi,
    github,
    gitlab,
    azure,
    bitbucket: createBitbucketApi({ gitPath: () => gitStatus.path || 'git' }),
    jira,
    trello,
    ai: {
      ...aiApi,
      updateSettings: async (nextAi) => {
        await aiApi.updateSettings(nextAi)
        const latest = await loadSettings()
        await chat.syncSettings(latest.ai)
        await bots.syncSettings(latest.ai)
        refreshNewlyEnabledBuiltinCatalogs(latest.ai)
      },
    },
    terminal: terminal.api,
    chat: chat.api,
    bots: bots.api,
    mcp: mcp.api,
    prompts,
    secrets: secrets.api,
    liveServer: liveServer.api,
    remoteWeb: remoteWeb.api,
    events: cliAgentsService.eventsApi,
    cliAgents: {
      ...cliAgentsService.cliAgentsApi,
      start: (input) => cliAgentRuntime.startSession(input, { kind: 'owner' }),
      resume: (input) => cliAgentRuntime.resumeSession(input, { kind: 'owner' }),
      sendMessage: (cliAgentId, text) => cliAgentRuntime.sendMessage(cliAgentId, text, { kind: 'owner' }),
      close: (cliAgentId) => cliAgentRuntime.closeSession(cliAgentId, { kind: 'owner' }),
      removeWorktree: (input) => cliAgentRuntime.removeWorktree(input, { kind: 'owner' }),
      listLive: async () => cliAgentRuntime.listLive(),
    },
    cliAgentTemplates: cliAgentTemplates.api,
    botTemplates: bots.botTemplates.api,
    database: databaseService.api,
    queues: queues.api,
    jobs: jobs.api,
    workflows: workflows.api,
    notifications: appNotifications.api,
  }

  registerApi(api, {
    onRepoMutated: (repoPath) => checkoutCache.invalidate(repos.cachedCommonDir(repoPath) ?? repoPath),
  })
  // Phase 2 startup: sweep orphaned session template runtime dirs, then recover prior durable queue claims.
  cliAgentRuntime.sweepOrphanedSessionArtifacts()
  queues.start()
  botRoutines.reconcileOnStartup()
  bots.reconcileWaitTasksOnStartup()
  botTasks.start()
  void cliAgentWatches.start().catch((error: unknown) => {
    log.warn('failed to reconcile CLI agent watches on startup', { error })
  })
  jobs.start()
  workflows.start()
  updaterRef.start()
  void remoteWeb.start()
  // Restore cached Pi built-in catalogs and refresh configured built-ins in the background (non-blocking, bounded).
  void aiBackend.refreshModelCatalog?.({ force: false }).catch((error: unknown) => {
    log.warn('startup built-in model catalog refresh failed', { error })
  })
  // A token revoked while the app was closed is found out now, before a push or a pull runs into it.
  void checkStoredTokens().catch((error: unknown) => {
    log.warn('could not check the GitHub tokens', { error })
    recordActivityError({ label: 'GitHub: Check tokens', error })
  })
  void checkStoredAzureTokens().catch((error: unknown) => {
    log.warn('could not check the Azure DevOps tokens', { error })
    recordActivityError({ label: 'Azure DevOps: Check tokens', error })
  })
  return {
    repos,
    locks,
    events,
    queues,
    jobs,
    workflows,
    handleBotMediaRequest: (request) => bots.handleMediaRequest(request),
    onPrimaryReady: () => botNotifications.flushPendingToPrimary(),
    onBotsPresenceChanged: (presence, update) => botNotifications.handlePresenceChanged(presence, update),
    // Shells outlive nothing: ending them here ends the shells the panel started.
    shutdown: () => {
      unsubBotEventsForNotifications()
      unsubBotRoutineFailuresForNotifications()
      unsubBotTeamCardRemindersForNotifications()
      updaterRef?.stop()
      stopTokenRefreshTimer()
      stopAzureTokenRefreshTimer()
      cliAgentWatches.shutdown()
      botTasks.shutdown()
      terminal.shutdown()
      setAgentStatusListener(null)
      setAgentStatusEventBus(null)
      setActivityBroadcaster(null)
      setDatabaseAlertBroadcaster(null)
      workflows.shutdown()
      unsubWorktreeRemovedForBgJobs()
      botBackgroundJobs.shutdown()
      jobs.shutdown()
      queues.shutdown()
      cliAgentRuntime.shutdown()
      cliAgentsService.shutdown()
      databaseService.shutdown()
      liveServer.shutdown()
      remoteWeb.shutdown()
      chat.shutdown()
      bots.shutdown()
      mcp.shutdown()
      aiBackend.shutdown()
      checkoutCache.clear()
      repos.close()
      detachRendererBridge()
      locks.dispose()
      events.dispose()
      sharedOpengitDb.close()
    },
  }
}
