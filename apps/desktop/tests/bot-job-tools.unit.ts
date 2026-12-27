import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { JobSummary } from '../src/shared/jobs'
import { WORKFLOW_ADVANCE_JOB_KIND } from '../src/shared/workflows'
import { createBotBackgroundJobsService, BOT_COMMAND_JOB_KIND } from '../src/main/botBackgroundJobs'
import {
  BOT_JOB_MUTATING_TOOL_NAMES,
  BOT_JOB_READ_TOOL_NAMES,
  BOT_JOB_TOOL_NAMES,
  createJobBotTools,
  registerJobBotTools,
} from '../src/main/botJobTools'
import {
  BOT_TOOL_CATEGORIES,
  BotToolRegistry,
  defaultApprovalForCategory,
  defaultBotProfileIdentity,
  defaultScopeForCategory,
  type BotToolAuditInput,
  type BotToolContext,
} from '../src/main/botToolRegistry'
import { openOpengitDb } from '../src/main/db/opengitDb'
import { createJobsService, NonRetryableJobError } from '../src/main/jobs'
import { createQueuesService } from '../src/main/queues'

function createFakeClock(initialMs = 1_700_000_000_000) {
  let current = initialMs
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms
    },
  }
}

const tempDirs: string[] = []
const closeables: Array<() => void> = []

afterEach(async () => {
  while (closeables.length > 0) {
    try {
      closeables.pop()!()
    } catch {
      // ignore cleanup errors
    }
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function makeTempDir(prefix = 'opengit-bot-job-tools-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeBotCtx(botId: string, botName: string, homeDir = '/tmp/bot'): BotToolContext {
  return {
    botId,
    botName,
    homeDir,
    profileIdentity: defaultBotProfileIdentity(),
    emit: () => undefined,
  }
}

async function createHarness(options?: { botNames?: Record<string, string> }) {
  const dir = await makeTempDir()
  const dbHandle = openOpengitDb(path.join(dir, 'opengit.sqlite'))
  closeables.push(() => dbHandle.close())

  const clock = createFakeClock(1_700_000_000_000)
  const botNames = options?.botNames ?? { 'bot-a': 'Alpha Bot', 'bot-b': 'Beta Bot' }
  const jobs = createJobsService({
    db: dbHandle.rawDb,
    now: clock.now,
    manual: true,
    retention: { enabled: false },
    recordFailureErrors: false,
    resolveBotName: (botId) => botNames[botId] ?? null,
  })
  closeables.push(() => jobs.shutdown())

  const registry = new BotToolRegistry()
  registerJobBotTools(registry, { jobs })

  const audits: BotToolAuditInput[] = []
  const recordAudit = (entry: BotToolAuditInput) => {
    audits.push(entry)
  }

  return { dir, dbHandle, clock, jobs, registry, audits, recordAudit }
}

describe('bot job management tools (`jobs` category)', () => {
  it('registers under `jobs` category with bot scope, approval none, read-only/mutating flags, and strict workflow exclusion', async () => {
    const { registry, jobs } = await createHarness()

    expect(BOT_TOOL_CATEGORIES).toContain('jobs')
    expect(defaultApprovalForCategory('jobs')).toBe('none')
    expect(defaultScopeForCategory('jobs')).toBe('bot')
    expect(BOT_JOB_TOOL_NAMES).toEqual(['list_jobs', 'get_job', 'cancel_job', 'retry_job'])

    for (const name of BOT_JOB_READ_TOOL_NAMES) {
      const entry = registry.get(name)
      expect(entry).toMatchObject({
        name,
        category: 'jobs',
        scope: 'bot',
        approval: 'none',
        workflowEligible: false,
        botEligible: true,
        readOnlySafe: true,
        mutating: false,
      })
    }

    for (const name of BOT_JOB_MUTATING_TOOL_NAMES) {
      const entry = registry.get(name)
      expect(entry).toMatchObject({
        name,
        category: 'jobs',
        scope: 'bot',
        approval: 'none',
        workflowEligible: false,
        botEligible: true,
        readOnlySafe: false,
        mutating: true,
      })
    }

    // Excluded from workflow catalog listings, search, describe, and execution (even with '*' or 'jobs:*').
    const workflowToolNames = registry.listWorkflowTools().map((t) => t.name)
    for (const name of BOT_JOB_TOOL_NAMES) {
      expect(workflowToolNames).not.toContain(name)
      expect(registry.describeWorkflowTool(name)).toBeNull()
    }
    expect(registry.searchWorkflowTools('jobs').map((t) => t.name)).not.toContain('list_jobs')

    for (const name of BOT_JOB_TOOL_NAMES) {
      const denied = await registry.executeCatalogTool(
        name,
        { jobId: 'any' },
        {
          actor: { kind: 'workflow', workflowId: 'wf-1', runId: 'run-1', authorKind: 'user', runAsBotId: 'bot-a' },
          botId: 'bot-a',
          profileIdentity: defaultBotProfileIdentity(),
        },
        { allowedPermissions: ['*', 'jobs:*'], enforceWorkflowEligible: true },
      )
      expect(denied.isError).toBe(true)
      expect(denied.text).toMatch(/not available in workflows/i)
    }

    // Bot scope enforced: calling without botId is rejected.
    const noBot = await registry.executeCatalogTool(
      'list_jobs',
      {},
      { actor: { kind: 'system' }, profileIdentity: defaultBotProfileIdentity() },
      { enforceWorkflowEligible: false },
    )
    expect(noBot.isError).toBe(true)
    expect(noBot.text).toMatch(/requires a bot context/i)

    // Sanity: standalone createJobBotTools works.
    expect(createJobBotTools({ jobs })).toHaveLength(4)
  })

  it('list_jobs searches safe fields only (never raw payloads), filters, sorts, paginates across >200 rows, and validates inputs', async () => {
    const { jobs, registry, clock } = await createHarness()

    jobs.register<{ label?: string; secret?: string; fail?: boolean }, { summary: string }>('work.item', {
      label: 'Work item',
      description: 'Processes a work item',
      describeTarget: (p) => p.label ?? null,
      describeResult: (r) => r.summary,
      handler: async (p) => {
        if (p.fail) throw new NonRetryableJobError('Boom with token ghp_1234567890abcdefghijklmnop1234567890')
        return { summary: `Done ${p.label ?? ''}` }
      },
    })
    jobs.register<{ runId: string }, { status: string }>(WORKFLOW_ADVANCE_JOB_KIND, {
      label: 'Workflow',
      description: 'Execute one durable workflow slice',
      internal: true,
      describeTarget: (p) => `Demo WF · …${p.runId.slice(-8)}`,
      handler: async () => ({ status: 'succeeded' }),
    })
    jobs.start()

    const ctxA = makeBotCtx('bot-a', 'Alpha Bot')

    // Enqueue 25 jobs with varied creators, states, kinds, priorities, keys, and timestamps.
    const jBotA1 = jobs.enqueue(
      'work.item',
      { label: 'Deploy service-alpha', secret: 'RAW_SECRET_NEEDLE_XYZ' },
      {
        priority: 10,
        uniqueKey: 'u:alpha-deploy',
        mutexKey: 'm:deploy',
        createdBy: { kind: 'bot', botId: 'bot-a', botName: 'Alpha Bot' },
      },
    ).job
    clock.advance(1_000)

    const jBotB1 = jobs.enqueue(
      'work.item',
      { label: 'Index docs-beta', fail: true },
      {
        priority: 5,
        createdBy: { kind: 'bot', botId: 'bot-b', botName: 'Beta Bot' },
      },
    ).job
    clock.advance(1_000)

    const jUser = jobs.enqueue(
      'work.item',
      { label: 'Manual cleanup' },
      {
        priority: 1,
        runAt: clock.now() + 60_000,
        createdBy: { kind: 'user' },
      },
    ).job
    clock.advance(1_000)

    const jSystem = jobs.enqueue(
      'work.item',
      { label: 'System sync' },
      {
        priority: 2,
        runAt: clock.now() + 120_000,
        createdBy: { kind: 'system', source: 'scheduler' },
      },
    ).job
    clock.advance(1_000)

    const jInternal = jobs.schedule(
      WORKFLOW_ADVANCE_JOB_KIND,
      { runId: '01a2b182-0000-7000-8000-0000abcdef12' },
      {
        schedulerKey: 'workflow.advance:run1',
        runAt: clock.now() + 300_000,
        createdBy: { kind: 'bot', botId: 'bot-a', botName: 'Alpha Bot' },
      },
    ).job

    // Run eligible jobs: jBotA1 -> done, jBotB1 -> failed.
    while (jobs.pump() > 0) {
      await jobs.waitForIdle()
    }

    // Default includeInternal is false -> hides workflow.advance!
    const defaultRes = await registry.executeTool('list_jobs', {}, ctxA)
    expect(defaultRes.isError).toBeFalsy()
    const defaultDetails = defaultRes.details as {
      jobs: JobSummary[]
      total: number
      limit: number
      offset: number
      hasMore: boolean
    }
    expect(defaultDetails.total).toBe(4)
    expect(defaultDetails.limit).toBe(20)
    expect(defaultDetails.offset).toBe(0)
    expect(defaultDetails.hasMore).toBe(false)
    expect(defaultDetails.jobs.some((j) => j.id === jInternal.id)).toBe(false)

    // includeInternal: true includes workflow.advance!
    const withInternal = await registry.executeTool('list_jobs', { includeInternal: true }, ctxA)
    const internalDetails = withInternal.details as { jobs: JobSummary[]; total: number }
    expect(internalDetails.total).toBe(5)
    expect(internalDetails.jobs.some((j) => j.id === jInternal.id)).toBe(true)

    // mineOnly: true returns only bot-a's jobs (excluding internal unless includeInternal: true).
    const mine = await registry.executeTool('list_jobs', { mineOnly: true }, ctxA)
    expect((mine.details as { jobs: JobSummary[]; total: number }).jobs.map((j) => j.id)).toEqual([jBotA1.id])

    const mineWithInternal = await registry.executeTool('list_jobs', { mineOnly: true, includeInternal: true }, ctxA)
    expect((mineWithInternal.details as { jobs: JobSummary[] }).jobs.map((j) => j.id).sort()).toEqual(
      [jBotA1.id, jInternal.id].sort(),
    )

    // Conflicting mineOnly + createdByKind='user' yields empty cleanly.
    const conflictMine = await registry.executeTool('list_jobs', { mineOnly: true, createdByKind: 'user' }, ctxA)
    expect((conflictMine.details as { total: number }).total).toBe(0)

    // Filters: states, kinds, createdByKind, createdByBotId.
    const failedOnly = await registry.executeTool('list_jobs', { states: ['failed'] }, ctxA)
    const failedJobs = (failedOnly.details as { jobs: JobSummary[] }).jobs
    expect(failedJobs.map((j) => j.id)).toEqual([jBotB1.id])
    // Credential in lastError is redacted!
    expect(failedJobs[0].lastError).not.toContain('ghp_1234567890')

    const userOnly = await registry.executeTool('list_jobs', { createdByKind: 'user' }, ctxA)
    expect((userOnly.details as { jobs: JobSummary[] }).jobs.map((j) => j.id)).toEqual([jUser.id])

    const betaBotOnly = await registry.executeTool('list_jobs', { createdByBotId: 'bot-b' }, ctxA)
    expect((betaBotOnly.details as { jobs: JobSummary[] }).jobs.map((j) => j.id)).toEqual([jBotB1.id])

    const wfKindIncluded = await registry.executeTool(
      'list_jobs',
      { kinds: [WORKFLOW_ADVANCE_JOB_KIND], includeInternal: true },
      ctxA,
    )
    expect((wfKindIncluded.details as { jobs: JobSummary[] }).jobs.map((j) => j.id)).toEqual([jInternal.id])

    // Search over safe fields (keys, target, creator botName, error) works; raw payload secret NEVER matches!
    const searchByKey = await registry.executeTool('list_jobs', { search: 'u:alpha-deploy' }, ctxA)
    expect((searchByKey.details as { jobs: JobSummary[] }).jobs.map((j) => j.id)).toEqual([jBotA1.id])

    const searchByCreator = await registry.executeTool('list_jobs', { search: 'beta bot' }, ctxA)
    expect((searchByCreator.details as { jobs: JobSummary[] }).jobs.map((j) => j.id)).toEqual([jBotB1.id])

    const searchBySecret = await registry.executeTool('list_jobs', { search: 'RAW_SECRET_NEEDLE_XYZ' }, ctxA)
    expect((searchBySecret.details as { total: number }).total).toBe(0)

    // Sorting across multiple fields + asc/desc.
    const byPriorityAsc = await registry.executeTool('list_jobs', { sortBy: 'priority', sortDir: 'asc' }, ctxA)
    expect((byPriorityAsc.details as { jobs: JobSummary[] }).jobs.map((j) => j.id)).toEqual([
      jUser.id,
      jSystem.id,
      jBotB1.id,
      jBotA1.id,
    ])

    const byStateAsc = await registry.executeTool('list_jobs', { sortBy: 'state', sortDir: 'asc' }, ctxA)
    expect((byStateAsc.details as { jobs: JobSummary[] }).jobs.map((j) => j.state)).toEqual([
      'done',
      'failed',
      'queued',
      'queued',
    ])

    // Full-dataset search/sort/pagination across > 200 rows (proving no 200-row cap before filtering!).
    for (let i = 0; i < 215; i++) {
      clock.advance(10)
      jobs.enqueue(
        'work.item',
        { label: i === 210 ? 'Rare Needle Target 210' : `Bulk item ${i}` },
        { runAt: clock.now() + 999_999, priority: i, createdBy: { kind: 'system' } },
      )
    }

    const deepSearch = await registry.executeTool('list_jobs', { search: 'Rare Needle Target 210' }, ctxA)
    expect((deepSearch.details as { total: number; jobs: JobSummary[] }).total).toBe(1)
    expect((deepSearch.details as { jobs: JobSummary[] }).jobs[0].target).toBe('Rare Needle Target 210')

    // Pagination + limit clamping (1..100).
    const clampedHigh = await registry.executeTool('list_jobs', { limit: 500, offset: 0 }, ctxA)
    const highDetails = clampedHigh.details as { jobs: JobSummary[]; total: number; limit: number; offset: number; hasMore: boolean }
    expect(highDetails.limit).toBe(100)
    expect(highDetails.jobs).toHaveLength(100)
    expect(highDetails.total).toBe(219)
    expect(highDetails.hasMore).toBe(true)

    const clampedLow = await registry.executeTool('list_jobs', { limit: 0, offset: 218 }, ctxA)
    const lowDetails = clampedLow.details as { jobs: JobSummary[]; total: number; limit: number; offset: number; hasMore: boolean }
    expect(lowDetails.limit).toBe(1)
    expect(lowDetails.jobs).toHaveLength(1)
    expect(lowDetails.hasMore).toBe(false)

    // Validation errors for invalid arguments.
    expect((await registry.executeTool('list_jobs', { states: ['bogus'] }, ctxA)).isError).toBe(true)
    expect((await registry.executeTool('list_jobs', { states: 'queued' }, ctxA)).isError).toBe(true)
    expect((await registry.executeTool('list_jobs', { kinds: [''] }, ctxA)).isError).toBe(true)
    expect((await registry.executeTool('list_jobs', { sortBy: 'payload' }, ctxA)).isError).toBe(true)
    expect((await registry.executeTool('list_jobs', { sortDir: 'sideways' }, ctxA)).isError).toBe(true)
    expect((await registry.executeTool('list_jobs', { createdByKind: 'admin' }, ctxA)).isError).toBe(true)
    expect((await registry.executeTool('list_jobs', { createdByBotId: '  ' }, ctxA)).isError).toBe(true)
    expect((await registry.executeTool('list_jobs', { limit: 'ten' }, ctxA)).isError).toBe(true)
    expect((await registry.executeTool('list_jobs', { offset: -1 }, ctxA)).isError).toBe(true)
  })

  it('get_job returns safe truncated summary without raw payloads/secrets and reports clear errors', async () => {
    const { jobs, registry } = await createHarness()

    const longResult = 'R'.repeat(600)
    jobs.register<{ secret: string; target: string }, { summary: string }>('verbose.job', {
      label: 'Verbose job',
      description: 'Produces long output',
      describeTarget: (p) => p.target,
      describeResult: (r) => r.summary,
      handler: async () => ({ summary: longResult }),
    })
    jobs.start()

    const job = jobs.enqueue(
      'verbose.job',
      { secret: 'TOP_SECRET_VALUE_999', target: 'Target A' },
      { createdBy: { kind: 'bot', botId: 'bot-a', botName: 'Alpha Bot' } },
    ).job
    jobs.pump()
    await jobs.waitForIdle()

    const ctx = makeBotCtx('bot-a', 'Alpha Bot')
    const res = await registry.executeTool('get_job', { jobId: job.id }, ctx)
    expect(res.isError).toBeFalsy()
    const details = res.details as { found: boolean; job: JobSummary }
    expect(details.found).toBe(true)
    expect(details.job.id).toBe(job.id)
    expect(details.job.createdBy).toEqual({ kind: 'bot', botId: 'bot-a', botName: 'Alpha Bot' })
    expect(details.job.resultSummary!.length).toBeLessThanOrEqual(300)
    expect(details.job.resultSummary!.endsWith('…')).toBe(true)
    expect(JSON.stringify(details)).not.toContain('TOP_SECRET_VALUE_999')
    expect(res.text).not.toContain('TOP_SECRET_VALUE_999')
    expect('payload' in details.job).toBe(false)

    // Missing / empty errors
    const missing = await registry.executeTool('get_job', { jobId: 'does-not-exist' }, ctx)
    expect(missing.isError).toBe(true)
    expect(missing.text).toMatch(/not found/i)

    const empty = await registry.executeTool('get_job', { jobId: '   ' }, ctx)
    expect(empty.isError).toBe(true)
    expect(empty.text).toMatch(/non-empty jobId/i)
  })

  it('cancel_job and retry_job enforce state rules, reject internal workflow.advance jobs, audit mutations, and preserve cancel_background ownership', async () => {
    const { dir, dbHandle, jobs, registry, audits, recordAudit, clock } = await createHarness()
    const queues = createQueuesService({ db: dbHandle.rawDb, manual: true, retention: { enabled: false } })
    closeables.push(() => queues.shutdown())

    const bg = createBotBackgroundJobsService({
      jobs,
      queues,
      getBotContext: (botId) => ({ botId, botName: botId === 'bot-a' ? 'Alpha Bot' : 'Beta Bot', homeDir: dir }),
      deliverWake: async () => ({ status: 'delivered' }),
      now: clock.now,
      executor: async () => ({
        status: 'exited',
        exitCode: 0,
        signal: null,
        timedOut: false,
        durationMs: 5,
        outputBytes: 2,
        truncated: false,
        outputPreview: 'ok',
        outputPath: null,
        summary: 'Exit 0 (5ms)',
      }),
    })
    closeables.push(() => bg.shutdown())
    bg.register()
    bg.registerTools(registry)

    let failNext = true
    jobs.register<{ name: string }, { summary: string }>('retryable.work', {
      label: 'Retryable work',
      describeTarget: (p) => p.name,
      describeResult: (r) => r.summary,
      handler: async (p) => {
        if (failNext) {
          failNext = false
          throw new NonRetryableJobError('First try failed')
        }
        return { summary: `Succeeded ${p.name}` }
      },
    })
    jobs.register<{ runId: string }, { status: string }>(WORKFLOW_ADVANCE_JOB_KIND, {
      label: 'Workflow',
      internal: true,
      describeTarget: (p) => `WF · …${p.runId.slice(-8)}`,
      handler: async () => ({ status: 'succeeded' }),
    })
    jobs.start()

    const ctxA = makeBotCtx('bot-a', 'Alpha Bot', dir)
    const ctxB = makeBotCtx('bot-b', 'Beta Bot', dir)

    // Enqueue a bot.command job owned by bot-b (scheduled in future so it stays queued).
    const botBCommand = jobs.enqueue(
      BOT_COMMAND_JOB_KIND,
      { botId: 'bot-b', botName: 'Beta Bot', command: 'echo hi', cwd: dir, timeoutMs: 5_000 },
      { runAt: clock.now() + 60_000, maxAttempts: 1, createdBy: { kind: 'bot', botId: 'bot-b', botName: 'Beta Bot' } },
    ).job

    // cancel_background MUST still reject bot-a trying to cancel bot-b's bot.command job!
    const bgDenied = await registry.executeTool('cancel_background', { jobId: botBCommand.id }, ctxA, { recordAudit })
    expect(bgDenied.isError).toBe(true)
    expect(bgDenied.text).toMatch(/belongs to another bot/i)

    // cancel_job CAN cancel bot-b's non-internal job (audited with job kind/id/createdBy)!
    const cancelOther = await registry.executeTool('cancel_job', { jobId: botBCommand.id }, ctxA, { recordAudit })
    expect(cancelOther.isError).toBeFalsy()
    expect((cancelOther.details as { cancelled: boolean; job: JobSummary }).cancelled).toBe(true)
    expect((cancelOther.details as { job: JobSummary }).job.state).toBe('cancelled')

    const cancelAudit = audits.at(-1)!
    expect(cancelAudit.toolName).toBe('cancel_job')
    expect(cancelAudit.category).toBe('jobs')
    expect(cancelAudit.ok).toBe(true)
    expect(cancelAudit.detail).toContain(BOT_COMMAND_JOB_KIND)
    expect(cancelAudit.detail).toContain(botBCommand.id)
    expect(cancelAudit.detail).toContain('Beta Bot')

    // Calling cancel_job again on the now-cancelled job is idempotent (not an error).
    const cancelAgain = await registry.executeTool('cancel_job', { jobId: botBCommand.id }, ctxA, { recordAudit })
    expect(cancelAgain.isError).toBeFalsy()
    expect((cancelAgain.details as { cancelled: boolean; alreadyTerminal: boolean }).alreadyTerminal).toBe(true)

    // Enqueue and fail a retryable job, then test retry_job (non-terminal rejection + terminal retry).
    const retryable = jobs.enqueue(
      'retryable.work',
      { name: 'Report sync' },
      { createdBy: { kind: 'user' } },
    ).job

    // Rejects retry on queued job!
    const retryQueued = await registry.executeTool('retry_job', { jobId: retryable.id }, ctxB, { recordAudit })
    expect(retryQueued.isError).toBe(true)
    expect(retryQueued.text).toMatch(/while it is queued/i)
    expect(audits.at(-1)?.ok).toBe(false)

    // Pump -> fails on first attempt.
    jobs.pump()
    await jobs.waitForIdle()
    expect(jobs.get(retryable.id)?.state).toBe('failed')

    // retry_job resets attempts to 0 and requeues!
    const retryOk = await registry.executeTool('retry_job', { jobId: retryable.id }, ctxB, { recordAudit })
    expect(retryOk.isError).toBeFalsy()
    const retryDetails = retryOk.details as { retried: boolean; job: JobSummary }
    expect(retryDetails.retried).toBe(true)
    expect(retryDetails.job.state).toBe('queued')
    expect(retryDetails.job.attempts).toBe(0)
    expect(audits.at(-1)?.toolName).toBe('retry_job')
    expect(audits.at(-1)?.ok).toBe(true)
    expect(audits.at(-1)?.detail).toContain('retryable.work')
    expect(audits.at(-1)?.detail).toContain('createdBy=user')

    // Pump again -> succeeds!
    jobs.pump()
    await jobs.waitForIdle()
    expect(jobs.get(retryable.id)?.state).toBe('done')

    // Internal workflow.advance job: BOTH cancel_job and retry_job are rejected with actionable workflow guidance!
    const wfJob = jobs.schedule(
      WORKFLOW_ADVANCE_JOB_KIND,
      { runId: 'run-internal-123' },
      { schedulerKey: 'workflow.advance:run-internal-123', runAt: clock.now() + 60_000, createdBy: { kind: 'user' } },
    ).job

    const cancelWf = await registry.executeTool('cancel_job', { jobId: wfJob.id }, ctxA, { recordAudit })
    expect(cancelWf.isError).toBe(true)
    expect(cancelWf.text).toContain('cancel_workflow_run')
    expect(cancelWf.text).toContain('Workflows view')
    expect(cancelWf.text).toContain('run-internal-123')
    expect(jobs.get(wfJob.id)?.state).toBe('queued')

    const retryWf = await registry.executeTool('retry_job', { jobId: wfJob.id }, ctxA, { recordAudit })
    expect(retryWf.isError).toBe(true)
    expect(retryWf.text).toContain('Workflows view')

    // Unknown job IDs return actionable errors.
    const cancelMissing = await registry.executeTool('cancel_job', { jobId: 'no-such-job' }, ctxA, { recordAudit })
    expect(cancelMissing.isError).toBe(true)
    expect(cancelMissing.text).toMatch(/not found/i)

    const retryMissing = await registry.executeTool('retry_job', { jobId: 'no-such-job' }, ctxA, { recordAudit })
    expect(retryMissing.isError).toBe(true)
    expect(retryMissing.text).toMatch(/not found/i)
  })
})
