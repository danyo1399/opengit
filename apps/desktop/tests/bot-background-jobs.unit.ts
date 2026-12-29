import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { toolCallSectionLabel, toolInput, toolSummary } from '../src/shared/agentChat'
import { renderBotTurnInstructions } from '../src/shared/bots'
import { activityLog, clearActivity } from '../src/main/activity'
import type {
  AgentChatSessionEvent,
  AgentChatSessionHandle,
  AiBackend,
  CreateChatSessionOptions,
} from '../src/main/aiBackend'
import {
  BOT_BACKGROUND_JOBS_DIR_NAME,
  BOT_BACKGROUND_TOOL_NAMES,
  BOT_BACKGROUND_WAKE_QUEUE,
  BOT_COMMAND_JOB_KIND,
  createBotBackgroundJobsService,
  DEFAULT_BOT_BACKGROUND_CONCURRENCY,
  formatBackgroundJobWakeMessage,
  isPathInsideOrEqual,
  type BotBackgroundWakeItem,
  type BotCommandJobResult,
  type DeliverBackgroundWakeOutcome,
} from '../src/main/botBackgroundJobs'
import { createBotsApi } from '../src/main/bots'
import { BotToolRegistry, defaultBotProfileIdentity } from '../src/main/botToolRegistry'
import { openOpengitDb } from '../src/main/db/opengitDb'
import { createJobsService } from '../src/main/jobs'
import { createQueuesService } from '../src/main/queues'

const tempDirs: string[] = []
const cleanups: Array<() => void | Promise<void>> = []

async function makeTempDir(prefix = 'opengit-bot-bg-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 8_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`)
}

function createScriptedBotBackend(options: {
  model?: { provider: string; id: string; name: string; images: boolean } | null
  onPrompt?: (input: {
    sessionId: string
    message: string
    emit: (event: AgentChatSessionEvent) => void
  }) => Promise<void> | void
}) {
  const prompts: Array<{ sessionId: string; message: string }> = []
  const defaultModel = { provider: 'test', id: 'fake-model', name: 'Fake', images: false }
  const activeModel = options.model === undefined ? defaultModel : options.model

  const backend: AiBackend = {
    async listCatalogProviders() {
      return []
    },
    async listAvailableModels() {
      return activeModel ? [activeModel] : []
    },
    async listChatModels() {
      return activeModel ? [activeModel] : []
    },
    async resolveModel() {
      return activeModel
    },
    async complete() {
      return { text: '', model: activeModel ?? defaultModel }
    },
    async runReadOnlyTask() {
      return { text: '', model: activeModel ?? defaultModel }
    },
    async syncSettings() {
      // No-op in fake backend.
    },
    async createChatSession(sessionOpts: CreateChatSessionOptions): Promise<AgentChatSessionHandle> {
      const listeners = new Set<(event: AgentChatSessionEvent) => void>()
      let streaming = false
      const sessionId = sessionOpts.sessionId ?? 'session'
      const emit = (event: AgentChatSessionEvent) => {
        for (const listener of [...listeners]) listener(event)
      }
      return {
        get model() {
          return activeModel
        },
        get isStreaming() {
          return streaming
        },
        get sessionFile() {
          return sessionOpts.sessionFile
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        async prepareAttachments() {
          return { images: [], text: '', shown: [] }
        },
        async prompt(message) {
          prompts.push({ sessionId, message })
          streaming = true
          try {
            if (options.onPrompt) {
              await options.onPrompt({ sessionId, message, emit })
            } else {
              emit({ type: 'text', delta: `Ack: ${message.slice(0, 40)}` })
              emit({ type: 'message_end' })
            }
          } finally {
            streaming = false
            emit({ type: 'settled', aborted: false })
          }
        },
        async steer() {
          // Unused in these tests.
        },
        async abort() {
          streaming = false
        },
        async setModel() {
          return activeModel ?? defaultModel
        },
        async syncModel() {
          // No-op in fake backend.
        },
        async setReadOnly() {
          // No-op.
        },
        dispose() {
          listeners.clear()
        },
      }
    },
    shutdown() {
      // No-op.
    },
  }

  return { backend, prompts }
}

async function createTestHarness(opts?: {
  perBotConcurrency?: number
  globalConcurrency?: number
  kindConcurrency?: number
  defaultTimeoutMs?: number
  inlineOutputBytes?: number
  maxCaptureBytes?: number
  coalesceWindowMs?: number
  getEnv?: () => Record<string, string | undefined>
  executor?: Parameters<typeof createBotBackgroundJobsService>[0]['executor']
  deliverWake?: (botId: string, items: readonly BotBackgroundWakeItem[]) => Promise<DeliverBackgroundWakeOutcome>
}) {
  const dir = await makeTempDir()
  const dbPath = path.join(dir, 'opengit.sqlite')
  const dbHandle = openOpengitDb(dbPath)
  const queues = createQueuesService({ db: dbHandle.rawDb, retention: { enabled: false } })
  const jobs = createJobsService({
    db: dbHandle.rawDb,
    globalConcurrency: opts?.globalConcurrency ?? 4,
    retention: { enabled: false },
  })

  const botHomes = new Map<string, { botId: string; botName: string; homeDir: string }>()
  const deliveredWakes: Array<{ botId: string; items: BotBackgroundWakeItem[] }> = []

  const addBot = async (botId: string, botName: string) => {
    const homeDir = path.join(dir, 'bots', botId)
    await fs.mkdir(homeDir, { recursive: true })
    const entry = { botId, botName, homeDir }
    botHomes.set(botId, entry)
    return entry
  }

  const removeBot = (botId: string) => {
    botHomes.delete(botId)
  }

  const bg = createBotBackgroundJobsService({
    jobs,
    queues,
    getBotContext: (botId) => botHomes.get(botId) ?? null,
    deliverWake:
      opts?.deliverWake ??
      (async (botId, items) => {
        if (!botHomes.has(botId)) {
          return { status: 'dropped_unknown_bot', reason: `Bot "${botId}" does not exist.` }
        }
        deliveredWakes.push({ botId, items: [...items] })
        return { status: 'delivered' }
      }),
    perBotConcurrency: opts?.perBotConcurrency,
    kindConcurrency: opts?.kindConcurrency,
    defaultTimeoutMs: opts?.defaultTimeoutMs,
    inlineOutputBytes: opts?.inlineOutputBytes,
    maxCaptureBytes: opts?.maxCaptureBytes,
    coalesceWindowMs: opts?.coalesceWindowMs ?? 0,
    getEnv: opts?.getEnv,
    executor: opts?.executor,
  })

  const registry = new BotToolRegistry()
  bg.registerTools(registry)
  bg.register()
  queues.start()
  jobs.start()

  cleanups.push(() => {
    bg.shutdown()
    jobs.shutdown()
    queues.shutdown()
    dbHandle.close()
  })

  return {
    dir,
    dbHandle,
    queues,
    jobs,
    bg,
    registry,
    addBot,
    removeBot,
    deliveredWakes,
  }
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
  clearActivity('application')
  clearActivity('bot')
})

describe('bot background tool execution (issue #130)', () => {
  it('registers run_in_background and cancel_background as bot-scoped sandbox tools excluded from workflows and audited under scope: bot', async () => {
    const harness = await createTestHarness()
    const bot = await harness.addBot('bot-0000000001', 'Alpha')

    for (const name of BOT_BACKGROUND_TOOL_NAMES) {
      const entry = harness.registry.get(name)
      expect(entry).toBeDefined()
      expect(entry?.kind).toBe('custom')
      expect(entry?.category).toBe('sandbox')
      expect(entry?.scope).toBe('bot')
      expect(entry?.workflowEligible).toBe(false)
      expect(entry?.botEligible).toBe(true)
      expect(entry?.mutating).toBe(true)
      expect(entry?.readOnlySafe).toBe(false)
      expect(entry?.approval).toBe('none')
    }

    // Workflows must never see or execute bot-scoped background tools.
    expect(harness.registry.listWorkflowTools().map((t) => t.name)).not.toContain('run_in_background')
    expect(harness.registry.listWorkflowTools().map((t) => t.name)).not.toContain('cancel_background')
    const wfDenied = await harness.registry.executeCatalogTool(
      'run_in_background',
      { command: 'echo nope' },
      {
        actor: {
          kind: 'workflow',
          workflowId: 'wf-1',
          runId: 'run-1',
          authorKind: 'user',
        },
        profileIdentity: defaultBotProfileIdentity(),
      },
      { enforceWorkflowEligible: true },
    )
    expect(wfDenied.isError).toBe(true)
    expect((wfDenied.details as { denied?: boolean })?.denied).toBe(true)

    // Tool summary, expanded input, and section label helpers.
    expect(toolSummary('run_in_background', { command: 'npm test', cwd: '/repo' })).toBe('npm test')
    expect(toolSummary('cancel_background', { jobId: 'job-123' })).toBe('job-123')
    expect(toolInput('run_in_background', { command: 'npm test', cwd: '/repo', timeoutMs: 5000 }, 'npm test')).toBe(
      'npm test\n\ncwd: /repo\ntimeoutMs: 5000',
    )
    expect(toolCallSectionLabel('run_in_background')).toBe('Command')
    expect(
      renderBotTurnInstructions({
        activeSystemOrigin: { source: 'background-job', label: 'Background job' },
      }),
    ).toContain('Active turn: background command completion')

    // Executing run_in_background records a bot-scoped audit entry.
    const auditEntries: Array<{ toolName: string; botId: string; ok: boolean }> = []
    const res = await harness.registry.executeTool(
      'run_in_background',
      { command: 'echo audit-check' },
      {
        botId: bot.botId,
        botName: bot.botName,
        homeDir: bot.homeDir,
        profileIdentity: defaultBotProfileIdentity(),
        emit: () => undefined,
      },
      {
        recordAudit: (entry) => auditEntries.push({ toolName: entry.toolName, botId: entry.botId, ok: entry.ok }),
      },
    )
    expect(res.isError).not.toBe(true)
    expect(auditEntries).toEqual([{ toolName: 'run_in_background', botId: bot.botId, ok: true }])
    await harness.jobs.waitForIdle()
  })

  it('enqueues and executes bot.command with bot cwd (default & relative) and inherited env without persisting secrets in payload', async () => {
    const secretToken = 'ghp_1234567890abcdef1234567890abcdef1234'
    const harness = await createTestHarness({
      getEnv: () => ({
        ...process.env,
        OPENGIT_TEST_BG_VAR: 'from-bot-env',
        OPENGIT_GIT_TOKEN_0: secretToken,
      }),
    })
    const bot = await harness.addBot('bot-0000000002', 'Builder')
    const subDir = path.join(bot.homeDir, 'workspace')
    await fs.mkdir(subDir, { recursive: true })

    // Invalid cwd fails fast before enqueueing.
    const badCwd = await harness.registry.executeTool(
      'run_in_background',
      { command: 'pwd', cwd: 'does-not-exist' },
      {
        botId: bot.botId,
        botName: bot.botName,
        homeDir: bot.homeDir,
        profileIdentity: defaultBotProfileIdentity(),
        emit: () => undefined,
      },
    )
    expect(badCwd.isError).toBe(true)
    expect(badCwd.text).toContain('does not exist')

    // Valid relative cwd resolves against bot home dir and receives inherited env.
    const cmd = `node -e "console.log(process.cwd() + '|' + process.env.OPENGIT_TEST_BG_VAR + '|token=' + process.env.OPENGIT_GIT_TOKEN_0)"`
    const runRes = await harness.registry.executeTool(
      'run_in_background',
      { command: cmd, cwd: 'workspace' },
      {
        botId: bot.botId,
        botName: bot.botName,
        homeDir: bot.homeDir,
        profileIdentity: defaultBotProfileIdentity(),
        emit: () => undefined,
      },
    )
    expect(runRes.isError).not.toBe(true)
    const jobId = (runRes.details as { jobId: string }).jobId
    expect(jobId).toBeTruthy()

    // Persisted SQLite payload MUST NOT contain env vars or credentials.
    const storedJob = harness.jobs.get(jobId)!
    expect(storedJob.kind).toBe(BOT_COMMAND_JOB_KIND)
    expect(storedJob.payload).not.toHaveProperty('env')
    expect(JSON.stringify(storedJob.payload)).not.toContain(secretToken)
    expect(JSON.stringify(storedJob.payload)).not.toContain('from-bot-env')

    // Background jobs view summary names the owning bot.
    const summary = harness.jobs.listSummaries().find((item) => item.id === jobId)
    expect(summary?.target).toContain('Builder · ')

    await waitUntil(() => harness.deliveredWakes.length === 1, 8_000, 'completion wake')
    expect(harness.deliveredWakes[0].botId).toBe(bot.botId)
    expect(harness.deliveredWakes[0].items).toHaveLength(1)
    const wake = harness.deliveredWakes[0].items[0]
    expect(wake.jobId).toBe(jobId)
    expect(wake.state).toBe('done')
    expect(wake.exitCode).toBe(0)
    expect(wake.cwd).toBe(subDir)
    // Output confirms cwd & env inheritance, and secret token is redacted from persisted/wake output!
    expect(wake.outputPreview).toContain('workspace|from-bot-env|token=')
    expect(wake.outputPreview).not.toContain(secretToken)
  })

  it('caps inline output, spills full output to bot domain data, and references path/summary in result and wake', async () => {
    const harness = await createTestHarness({
      inlineOutputBytes: 512,
      maxCaptureBytes: 2048,
    })
    const bot = await harness.addBot('bot-0000000003', 'LogBot')

    const cmd = `node -e "for (let i = 1; i <= 120; i++) console.log('line-' + String(i).padStart(4, '0') + '-payload-xxxxxxxxxxxx')"`
    const res = await harness.registry.executeTool(
      'run_in_background',
      { command: cmd },
      {
        botId: bot.botId,
        botName: bot.botName,
        homeDir: bot.homeDir,
        profileIdentity: defaultBotProfileIdentity(),
        emit: () => undefined,
      },
    )
    const jobId = (res.details as { jobId: string }).jobId

    await waitUntil(() => harness.deliveredWakes.length === 1, 8_000, 'truncated wake')
    const wake = harness.deliveredWakes[0].items[0]
    expect(wake.state).toBe('done')
    expect(wake.truncated).toBe(true)
    expect(wake.outputBytes).toBeGreaterThan(512)
    expect(Buffer.byteLength(wake.outputPreview, 'utf8')).toBeLessThanOrEqual(512)
    expect(wake.outputPreview).toContain('line-0120')
    expect(wake.outputPath).toBe(path.join(bot.homeDir, BOT_BACKGROUND_JOBS_DIR_NAME, `${jobId}.log`))
    expect(existsSync(wake.outputPath!)).toBe(true)

    const diskContent = await fs.readFile(wake.outputPath!, 'utf8')
    expect(diskContent).toContain('line-0001')
    expect(diskContent).toContain('[output truncated at')

    const wakeText = formatBackgroundJobWakeMessage([wake])
    expect(wakeText).toContain(jobId)
    expect(wakeText).toContain(wake.outputPath!)
    expect(wakeText).toContain('tail, truncated')
  })

  it('enforces per-bot concurrency cap (default 3) while keeping excess queued and allowing another bot to run', async () => {
    const gates = new Map<string, ReturnType<typeof deferred<BotCommandJobResult>>>()
    const startedCommands: string[] = []

    const harness = await createTestHarness({
      globalConcurrency: 6,
      kindConcurrency: 6,
      perBotConcurrency: DEFAULT_BOT_BACKGROUND_CONCURRENCY,
      executor: async (input) => {
        startedCommands.push(`${input.botId}:${input.command}`)
        const gate = deferred<BotCommandJobResult>()
        gates.set(input.command, gate)
        return gate.promise
      },
    })
    const botA = await harness.addBot('bot-0000000010', 'Bot A')
    const botB = await harness.addBot('bot-0000000011', 'Bot B')

    const enqueueFor = async (bot: { botId: string; botName: string; homeDir: string }, command: string) => {
      const r = await harness.registry.executeTool(
        'run_in_background',
        { command },
        {
          botId: bot.botId,
          botName: bot.botName,
          homeDir: bot.homeDir,
          profileIdentity: defaultBotProfileIdentity(),
          emit: () => undefined,
        },
      )
      expect(r.isError).not.toBe(true)
      return (r.details as { jobId: string }).jobId
    }

    const a1 = await enqueueFor(botA, 'cmd-a1')
    await enqueueFor(botA, 'cmd-a2')
    await enqueueFor(botA, 'cmd-a3')
    const a4 = await enqueueFor(botA, 'cmd-a4')
    const b1 = await enqueueFor(botB, 'cmd-b1')

    await waitUntil(() => gates.size === 4, 5_000, '3 jobs for Bot A + 1 job for Bot B running')
    expect(gates.has('cmd-a1')).toBe(true)
    expect(gates.has('cmd-a2')).toBe(true)
    expect(gates.has('cmd-a3')).toBe(true)
    expect(gates.has('cmd-a4')).toBe(false)
    expect(gates.has('cmd-b1')).toBe(true)

    // 4th job for Bot A remains queued with concurrency waiting reason!
    const a4Summary = harness.jobs.listSummaries().find((j) => j.id === a4)
    expect(a4Summary?.state).toBe('queued')
    expect(a4Summary?.waitingReason).toEqual({
      type: 'concurrency',
      key: `bot:${botA.botId}`,
      limit: 3,
    })

    const okResult = (label: string): BotCommandJobResult => ({
      status: 'exited',
      exitCode: 0,
      signal: null,
      timedOut: false,
      durationMs: 10,
      outputBytes: label.length,
      truncated: false,
      outputPreview: label,
      outputPath: null,
      summary: 'Exit 0 (10ms)',
    })

    // Completing one job for Bot A immediately unblocks a4.
    gates.get('cmd-a1')!.resolve(okResult('done-a1'))
    await waitUntil(() => gates.has('cmd-a4'), 5_000, 'a4 claimed after a1 finished')
    expect(harness.jobs.get(a1)?.state).toBe('done')
    expect(harness.jobs.get(a4)?.state).toBe('running')

    // Finish remaining jobs cleanly.
    gates.get('cmd-a2')!.resolve(okResult('done-a2'))
    gates.get('cmd-a3')!.resolve(okResult('done-a3'))
    gates.get('cmd-a4')!.resolve(okResult('done-a4'))
    gates.get('cmd-b1')!.resolve(okResult('done-b1'))
    await harness.jobs.waitForIdle()
    expect(harness.jobs.get(b1)?.state).toBe('done')
  })

  it('enforces timeout, kills process tree, marks failed, records activity error, and enqueues exactly one wake', async () => {
    const harness = await createTestHarness()
    const bot = await harness.addBot('bot-0000000004', 'TimeoutBot')

    const cmd = `node -e "console.log('starting-slow'); setTimeout(() => console.log('never'), 30000)"`
    const res = await harness.registry.executeTool(
      'run_in_background',
      { command: cmd, timeoutMs: 250 },
      {
        botId: bot.botId,
        botName: bot.botName,
        homeDir: bot.homeDir,
        profileIdentity: defaultBotProfileIdentity(),
        emit: () => undefined,
      },
    )
    const jobId = (res.details as { jobId: string }).jobId

    await waitUntil(() => harness.deliveredWakes.length === 1, 8_000, 'timeout wake')
    // Ensure no second wake arrives.
    await new Promise((r) => setTimeout(r, 120))
    expect(harness.deliveredWakes).toHaveLength(1)

    const job = harness.jobs.get(jobId)!
    expect(job.state).toBe('failed')
    expect(job.attempts).toBe(1)
    expect(job.lastError).toMatch(/timed out/i)

    const wake = harness.deliveredWakes[0].items[0]
    expect(wake.jobId).toBe(jobId)
    expect(wake.state).toBe('failed')
    expect(wake.timedOut).toBe(true)
    expect(wake.outputPreview).toContain('starting-slow')

    // Failure recorded via the existing Application activity-log path.
    const appActivity = activityLog('application')
    expect(appActivity.some((entry) => !entry.ok && entry.label.includes('Bot background command') && entry.detail.includes(jobId))).toBe(true)
  })

  it('records non-zero command exit as failed (no retry), logs activity error, preserves output, and wakes once', async () => {
    const harness = await createTestHarness()
    const bot = await harness.addBot('bot-0000000014', 'FailBot')

    const cmd = `node -e "console.error('boom-stderr'); process.exit(42)"`
    const res = await harness.registry.executeTool(
      'run_in_background',
      { command: cmd },
      {
        botId: bot.botId,
        botName: bot.botName,
        homeDir: bot.homeDir,
        profileIdentity: defaultBotProfileIdentity(),
        emit: () => undefined,
      },
    )
    const jobId = (res.details as { jobId: string }).jobId

    await waitUntil(() => harness.deliveredWakes.length === 1, 8_000, 'non-zero exit wake')
    await new Promise((r) => setTimeout(r, 120))
    expect(harness.deliveredWakes).toHaveLength(1)

    const job = harness.jobs.get(jobId)!
    expect(job.state).toBe('failed')
    expect(job.attempts).toBe(1)
    expect(job.lastError).toContain('42')

    const wake = harness.deliveredWakes[0].items[0]
    expect(wake.jobId).toBe(jobId)
    expect(wake.state).toBe('failed')
    expect(wake.exitCode).toBe(42)
    expect(wake.outputPreview).toContain('boom-stderr')

    const appActivity = activityLog('application')
    expect(appActivity.some((entry) => !entry.ok && entry.detail.includes(jobId))).toBe(true)
  })

  it('handles cancellation from cancel_background tool (with ownership check, no redundant self-wake) and from Background jobs view (with wake)', async () => {
    const harness = await createTestHarness()
    const botA = await harness.addBot('bot-0000000005', 'Alpha')
    const botB = await harness.addBot('bot-0000000006', 'Beta')

    const slowCmd = `node -e "console.log('ready'); setTimeout(() => {}, 30000)"`
    const runA = await harness.registry.executeTool(
      'run_in_background',
      { command: slowCmd },
      {
        botId: botA.botId,
        botName: botA.botName,
        homeDir: botA.homeDir,
        profileIdentity: defaultBotProfileIdentity(),
        emit: () => undefined,
      },
    )
    const jobA = (runA.details as { jobId: string }).jobId
    await waitUntil(() => harness.jobs.get(jobA)?.state === 'running', 5_000, 'jobA running')

    // Bot B cannot cancel Bot A's job.
    const denied = await harness.registry.executeTool(
      'cancel_background',
      { jobId: jobA },
      {
        botId: botB.botId,
        botName: botB.botName,
        homeDir: botB.homeDir,
        profileIdentity: defaultBotProfileIdentity(),
        emit: () => undefined,
      },
    )
    expect(denied.isError).toBe(true)
    expect(denied.text).toMatch(/access denied/i)
    expect(harness.jobs.get(jobA)?.state).toBe('running')

    // Bot A cancels its own job via cancel_background -> cancelled immediately, no redundant self-wake.
    const cancelledByTool = await harness.registry.executeTool(
      'cancel_background',
      { jobId: jobA },
      {
        botId: botA.botId,
        botName: botA.botName,
        homeDir: botA.homeDir,
        profileIdentity: defaultBotProfileIdentity(),
        emit: () => undefined,
      },
    )
    expect(cancelledByTool.isError).not.toBe(true)
    expect(harness.jobs.get(jobA)?.state).toBe('cancelled')

    // Repeat cancel_background on already-cancelled job reports already cancelled idempotently.
    const repeatCancel = await harness.registry.executeTool(
      'cancel_background',
      { jobId: jobA },
      {
        botId: botA.botId,
        botName: botA.botName,
        homeDir: botA.homeDir,
        profileIdentity: defaultBotProfileIdentity(),
        emit: () => undefined,
      },
    )
    expect(repeatCancel.isError).not.toBe(true)
    expect(repeatCancel.text).toContain('already cancelled')

    await new Promise((r) => setTimeout(r, 120))
    expect(harness.deliveredWakes).toHaveLength(0)

    // External cancellation from Background jobs view (jobs.api.cancel) DOES wake the owning bot exactly once!
    const runB = await harness.registry.executeTool(
      'run_in_background',
      { command: slowCmd },
      {
        botId: botB.botId,
        botName: botB.botName,
        homeDir: botB.homeDir,
        profileIdentity: defaultBotProfileIdentity(),
        emit: () => undefined,
      },
    )
    const jobB = (runB.details as { jobId: string }).jobId
    await waitUntil(() => harness.jobs.get(jobB)?.state === 'running', 5_000, 'jobB running')

    const summaryBeforeCancel = (await harness.jobs.api.list()).find((j) => j.id === jobB)
    expect(summaryBeforeCancel?.target).toContain('Beta · ')

    await harness.jobs.api.cancel(jobB)
    // Calling cancel a second time must NOT emit a second wake.
    await harness.jobs.api.cancel(jobB)

    await waitUntil(() => harness.deliveredWakes.length === 1, 5_000, 'external cancel wake')
    await new Promise((r) => setTimeout(r, 120))
    expect(harness.deliveredWakes).toHaveLength(1)
    expect(harness.deliveredWakes[0].botId).toBe(botB.botId)
    expect(harness.deliveredWakes[0].items[0].jobId).toBe(jobB)
    expect(harness.deliveredWakes[0].items[0].state).toBe('cancelled')
  })

  it('coalesces near-simultaneous idle completions on the durable wake queue into a single wake delivery', async () => {
    const gates = new Map<string, ReturnType<typeof deferred<BotCommandJobResult>>>()
    const harness = await createTestHarness({
      coalesceWindowMs: 120,
      executor: async (input) => {
        const gate = deferred<BotCommandJobResult>()
        gates.set(input.command, gate)
        return gate.promise
      },
    })
    const bot = await harness.addBot('bot-0000000007', 'CoalesceBot')

    const enqueue = async (command: string) => {
      const r = await harness.registry.executeTool(
        'run_in_background',
        { command },
        {
          botId: bot.botId,
          botName: bot.botName,
          homeDir: bot.homeDir,
          profileIdentity: defaultBotProfileIdentity(),
          emit: () => undefined,
        },
      )
      return (r.details as { jobId: string }).jobId
    }

    const id1 = await enqueue('step-1')
    const id2 = await enqueue('step-2')
    const id3 = await enqueue('step-3')
    await waitUntil(() => gates.size === 3, 5_000, 'all 3 running')

    const makeOk = (out: string): BotCommandJobResult => ({
      status: 'exited',
      exitCode: 0,
      signal: null,
      timedOut: false,
      durationMs: 15,
      outputBytes: out.length,
      truncated: false,
      outputPreview: out,
      outputPath: null,
      summary: 'Exit 0 (15ms)',
    })

    // Finish all 3 within the coalescing window.
    gates.get('step-1')!.resolve(makeOk('out-1'))
    gates.get('step-2')!.resolve(makeOk('out-2'))
    gates.get('step-3')!.resolve(makeOk('out-3'))

    await waitUntil(() => harness.deliveredWakes.length === 1, 5_000, 'coalesced wake')
    await new Promise((r) => setTimeout(r, 200))

    // Exactly ONE wake delivery containing all 3 completed jobs!
    expect(harness.deliveredWakes).toHaveLength(1)
    expect(harness.deliveredWakes[0].items.map((item) => item.jobId).sort()).toEqual([id1, id2, id3].sort())
    const stats = harness.queues.stats(BOT_BACKGROUND_WAKE_QUEUE)
    expect(stats.queued).toBe(0)
    expect(stats.claimed).toBe(0)
  })

  it('coalesces multiple completions arriving while a bot session is mid-run into one queued follow-up turn', async () => {
    const dir = await makeTempDir('opengit-bot-bg-live-')
    const holdUserTurn = deferred<void>()
    let turnCount = 0

    const { backend, prompts } = createScriptedBotBackend({
      onPrompt: async ({ message, emit }) => {
        turnCount += 1
        if (turnCount === 1) {
          emit({ type: 'text', delta: 'Working on user question...' })
          await holdUserTurn.promise
          emit({ type: 'message_end' })
          return
        }
        emit({ type: 'text', delta: `Handled wake: ${message.slice(0, 60)}` })
        emit({ type: 'message_end' })
      },
    })

    const bots = createBotsApi({
      backend,
      dataDir: () => dir,
      emitEvent: () => undefined,
    })
    cleanups.push(() => bots.shutdown())
    await bots.ready

    const created = await bots.api.create({ name: 'Busy Bot', about: 'Stay responsive.' })
    // Start a user turn that stays mid-run.
    await bots.api.prompt(created.id, 'Quick question while jobs run')
    await waitUntil(() => prompts.length === 1, 5_000, 'first user turn started')

    const makeWakeItem = (jobId: string, command: string, outputPreview: string): BotBackgroundWakeItem => ({
      botId: created.id,
      botName: created.name,
      jobId,
      command,
      cwd: created.homeDir,
      state: 'done',
      exitCode: 0,
      signal: null,
      timedOut: false,
      durationMs: 25,
      outputBytes: outputPreview.length,
      truncated: false,
      outputPreview,
      outputPath: null,
      error: null,
      cancelReason: null,
      finishedAt: Date.now(),
    })

    // First wake queues behind the active turn; second and third coalesce into that SAME queued prompt!
    const r1 = await bots.deliverBackgroundJobWake(created.id, [makeWakeItem('job-1', 'npm run lint', 'lint ok')])
    const r2 = await bots.deliverBackgroundJobWake(created.id, [makeWakeItem('job-2', 'npm test', 'tests ok')])
    const r3 = await bots.deliverBackgroundJobWake(created.id, [makeWakeItem('job-3', 'npm run build', 'build ok')])

    expect(r1.status).toBe('queued')
    expect(r2.status).toBe('coalesced')
    expect(r3.status).toBe('coalesced')

    // Only 1 queued prompt exists on the bot transcript.
    const detailWhileBusy = await bots.api.open(created.id)
    expect(detailWhileBusy.transcript.queued).toHaveLength(1)
    expect(detailWhileBusy.transcript.queued?.[0]?.text).toContain('3 background command jobs finished')

    // Let the active user turn finish -> bot wakes ONCE with all 3 jobs coalesced!
    holdUserTurn.resolve()
    await waitUntil(() => prompts.length === 2, 5_000, 'single coalesced follow-up turn')
    await new Promise((r) => setTimeout(r, 100))

    expect(prompts).toHaveLength(2)
    expect(prompts[1].message).toContain('job-1')
    expect(prompts[1].message).toContain('job-2')
    expect(prompts[1].message).toContain('job-3')
  })

  it('cancels outstanding jobs on bot session end (deletion) and on worktree removal', async () => {
    const dir = await makeTempDir('opengit-bot-bg-cleanup-')
    const dbHandle = openOpengitDb(path.join(dir, 'opengit.sqlite'))
    const queues = createQueuesService({ db: dbHandle.rawDb, retention: { enabled: false } })
    const jobs = createJobsService({ db: dbHandle.rawDb, globalConcurrency: 6, retention: { enabled: false } })
    const { backend } = createScriptedBotBackend({})
    const toolCatalog = new BotToolRegistry()

    let bgRef: ReturnType<typeof createBotBackgroundJobsService> | null = null
    const bots = createBotsApi({
      backend,
      dataDir: () => dir,
      toolCatalog,
      emitEvent: () => undefined,
      onBotSessionEnded: (botId) => bgRef?.cancelJobsForBot(botId),
    })

    const externalWakes: Array<{ botId: string; items: BotBackgroundWakeItem[] }> = []
    const bg = createBotBackgroundJobsService({
      jobs,
      queues,
      getBotContext: (botId) => bots.getBotContext(botId),
      deliverWake: async (botId, items) => {
        externalWakes.push({ botId, items: [...items] })
        return bots.deliverBackgroundJobWake(botId, items)
      },
      coalesceWindowMs: 0,
    })
    bgRef = bg
    bg.registerTools(toolCatalog)
    bg.register()
    queues.start()
    jobs.start()

    cleanups.push(() => {
      bg.shutdown()
      jobs.shutdown()
      queues.shutdown()
      bots.shutdown()
      dbHandle.close()
    })

    await bots.ready

    const botDelete = await bots.api.create({ name: 'Disposable Bot', about: 'Temp' })
    const botWt = await bots.api.create({ name: 'Worktree Bot', about: 'WT' })
    const worktreeDir = path.join(dir, 'repo.worktrees', 'feat-test')
    const nestedDir = path.join(worktreeDir, 'packages', 'app')
    await fs.mkdir(nestedDir, { recursive: true })

    expect(isPathInsideOrEqual(nestedDir, worktreeDir)).toBe(true)
    expect(isPathInsideOrEqual(botDelete.homeDir, worktreeDir)).toBe(false)

    const slowCmd = `node -e "setTimeout(() => {}, 30000)"`
    const delJobRes = await toolCatalog.executeTool(
      'run_in_background',
      { command: slowCmd },
      {
        botId: botDelete.id,
        botName: botDelete.name,
        homeDir: botDelete.homeDir,
        profileIdentity: defaultBotProfileIdentity(),
        emit: () => undefined,
      },
    )
    const delJobId = (delJobRes.details as { jobId: string }).jobId

    const wtJobRes = await toolCatalog.executeTool(
      'run_in_background',
      { command: slowCmd, cwd: nestedDir },
      {
        botId: botWt.id,
        botName: botWt.name,
        homeDir: botWt.homeDir,
        profileIdentity: defaultBotProfileIdentity(),
        emit: () => undefined,
      },
    )
    const wtJobId = (wtJobRes.details as { jobId: string }).jobId

    await waitUntil(
      () => jobs.get(delJobId)?.state === 'running' && jobs.get(wtJobId)?.state === 'running',
      5_000,
      'both jobs running',
    )

    // 1. Deleting botDelete cancels its outstanding background job and suppresses wake.
    await bots.api.delete(botDelete.id)
    expect(jobs.get(delJobId)?.state).toBe('cancelled')

    // 2. Removing worktreeDir cancels the job whose cwd is inside worktreeDir and wakes botWt with the reason.
    const cancelledForWt = bg.cancelJobsForWorktree(worktreeDir)
    expect(cancelledForWt).toBe(1)
    expect(jobs.get(wtJobId)?.state).toBe('cancelled')

    await waitUntil(() => externalWakes.length === 1, 5_000, 'worktree cancel wake')
    expect(externalWakes[0].botId).toBe(botWt.id)
    expect(externalWakes[0].items[0].jobId).toBe(wtJobId)
    expect(externalWakes[0].items[0].state).toBe('cancelled')
    expect(externalWakes[0].items[0].cancelReason).toContain(worktreeDir)
  })

  it('drops wakes cleanly for unknown/deleted bots and bots without a configured model without retrying or dead-lettering', async () => {
    const dir = await makeTempDir('opengit-bot-bg-dead-')
    const dbHandle = openOpengitDb(path.join(dir, 'opengit.sqlite'))
    const queues = createQueuesService({ db: dbHandle.rawDb, retention: { enabled: false } })
    const jobs = createJobsService({ db: dbHandle.rawDb, retention: { enabled: false } })
    const { backend } = createScriptedBotBackend({ model: null })
    const bots = createBotsApi({
      backend,
      dataDir: () => dir,
      emitEvent: () => undefined,
    })

    const outcomes: DeliverBackgroundWakeOutcome[] = []
    const bg = createBotBackgroundJobsService({
      jobs,
      queues,
      getBotContext: (botId) => bots.getBotContext(botId),
      deliverWake: async (botId, items) => {
        const outcome = await bots.deliverBackgroundJobWake(botId, items)
        outcomes.push(outcome)
        return outcome
      },
      coalesceWindowMs: 0,
    })
    bg.register()
    queues.start()
    jobs.start()

    cleanups.push(() => {
      bg.shutdown()
      jobs.shutdown()
      queues.shutdown()
      bots.shutdown()
      dbHandle.close()
    })
    await bots.ready

    const noModelBot = await bots.api.create({ name: 'Modeless Bot', about: 'No model configured' })

    const makePayload = (botId: string, jobId: string): BotBackgroundWakeItem => ({
      botId,
      botName: 'Ghost',
      jobId,
      command: 'echo hi',
      cwd: dir,
      state: 'done',
      exitCode: 0,
      signal: null,
      timedOut: false,
      durationMs: 5,
      outputBytes: 2,
      truncated: false,
      outputPreview: 'hi',
      outputPath: null,
      error: null,
      cancelReason: null,
      finishedAt: Date.now(),
    })

    // 1. Unknown/deleted botId pushed directly to wake queue.
    queues.push(BOT_BACKGROUND_WAKE_QUEUE, makePayload('bot-dead000000', 'job-dead-1'), {
      partitionKey: 'bot:bot-dead000000',
    })
    // 2. Existing bot with no AI model configured.
    queues.push(BOT_BACKGROUND_WAKE_QUEUE, makePayload(noModelBot.id, 'job-nomodel-1'), {
      partitionKey: `bot:${noModelBot.id}`,
    })

    await waitUntil(() => outcomes.length === 2, 5_000, 'both dead/unavailable wakes processed')
    await waitUntil(() => queues.stats(BOT_BACKGROUND_WAKE_QUEUE).acked === 2, 5_000, 'both wakes acked')

    expect(outcomes.map((o) => o.status).sort()).toEqual(['dropped_no_model', 'dropped_unknown_bot'])
    const stats = queues.stats(BOT_BACKGROUND_WAKE_QUEUE)
    expect(stats.dead).toBe(0)
    expect(stats.queued).toBe(0)
    expect(stats.claimed).toBe(0)
  })

  it('persists createdBy bot provenance on bot.command jobs and derives legacy bot.command rows', async () => {
    const dir = await makeTempDir('opengit-bot-bg-createdby-')
    const dbHandle = openOpengitDb(path.join(dir, 'opengit.sqlite'))
    const queues = createQueuesService({ db: dbHandle.rawDb, manual: true, retention: { enabled: false } })
    const jobs = createJobsService({ db: dbHandle.rawDb, manual: true, retention: { enabled: false } })
    const registry = new BotToolRegistry()
    const bg = createBotBackgroundJobsService({
      jobs,
      queues,
      getBotContext: (botId) => (botId === 'bot-owner' ? { botId, botName: 'Owner Bot', homeDir: dir } : null),
      deliverWake: async () => ({ status: 'delivered' }),
    })
    bg.register()
    bg.registerTools(registry)
    jobs.start()

    cleanups.push(() => {
      bg.shutdown()
      jobs.shutdown()
      queues.shutdown()
      dbHandle.close()
    })

    const res = await registry.executeTool(
      'run_in_background',
      { command: 'echo hello' },
      {
        botId: 'bot-owner',
        botName: 'Owner Bot',
        homeDir: dir,
        profileIdentity: defaultBotProfileIdentity(),
        emit: () => undefined,
      },
    )
    expect(res.isError).toBeFalsy()
    const jobId = (res.details as { jobId: string }).jobId
    expect(jobs.get(jobId)?.createdBy).toEqual({ kind: 'bot', botId: 'bot-owner', botName: 'Owner Bot' })
    expect(jobs.getSummary(jobId)?.createdBy).toEqual({ kind: 'bot', botId: 'bot-owner', botName: 'Owner Bot' })

    // Legacy bot.command row with NULL created_by_* columns derives createdBy from payload.
    dbHandle.rawDb
      .prepare(`
        INSERT INTO jobs (
          id, kind, payload, state, priority, attempts, max_attempts, run_at,
          created_by_kind, created_by_bot_id, created_by_name, created_at, updated_at
        ) VALUES ('legacy-bot-cmd', ?, ?, 'done', 0, 1, 1, 1000, NULL, NULL, NULL, 1000, 1000)
      `)
      .run(
        BOT_COMMAND_JOB_KIND,
        JSON.stringify({ botId: 'bot-gone', botName: 'Deleted Runner', command: 'ls', cwd: dir, timeoutMs: 5000 }),
      )

    expect(jobs.getSummary('legacy-bot-cmd')?.createdBy).toEqual({
      kind: 'bot',
      botId: 'bot-gone',
      botName: 'Deleted Runner',
    })
  })
})
