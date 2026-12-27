import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildWorkflowIssueInput,
  isToolAllowedByPermissions,
  SYSTEM_ASSIGN_ACTION_ID,
  SYSTEM_ASSIGN_WORKFLOW_ID,
  toWorkflowToolIdentifier,
  WORKFLOW_ADVANCE_JOB_KIND,
  WORKFLOW_INBOX_QUEUE,
  type WorkflowHostActionEvent,
} from '../src/shared/workflows'
import {
  assignBranchForIssue,
  assignSessionName,
  buildIssueAssignPrompt,
  ISSUE_SUMMARY_FALLBACK_NOTICE,
} from '../src/shared/issueAssign'
import { DEFAULT_SETTINGS } from '../src/shared/settings'
import { OPENGIT_MIGRATIONS, OPENGIT_SCHEMA_VERSION, openOpengitDb } from '../src/main/db/opengitDb'
import { migrateDatabase } from '../src/main/db/migrator'
import { openSqliteConnection } from '../src/main/db/sqlite'
import { createEventBus } from '../src/main/events'
import { createJobsService } from '../src/main/jobs'
import { createQueuesService } from '../src/main/queues'
import { createAssignIssueToAgentSeed, registerWorkflowCapabilityTools } from '../src/main/systemWorkflows'
import { BotToolRegistry } from '../src/main/botToolRegistry'
import { ToolCatalog, type ToolAuditInput } from '../src/main/toolCatalog'
import { registerWorkflowBotTools } from '../src/main/workflowBotTools'
import {
  createWorkflowsService,
  formatWorkflowAdvanceResult,
  formatWorkflowAdvanceTarget,
  resolveWorkflowAdvanceCreatedBy,
  shortWorkflowRunSuffix,
  type CreateWorkflowsServiceOptions,
  type WorkflowAdvanceJobPayload,
} from '../src/main/workflows'
import { validateWorkflowCode } from '../src/main/workflowSandbox'

const tempDirs: string[] = []
const closeables: Array<() => void> = []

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

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-workflows-unit-'))
  tempDirs.push(dir)
  return dir
}

async function createTestHarness(opts: {
  dbPath?: string
  now?: () => number
  random?: () => number
  limits?: CreateWorkflowsServiceOptions['limits']
  catalog?: BotToolRegistry
  systemWorkflows?: CreateWorkflowsServiceOptions['systemWorkflows']
  resolveBotContext?: CreateWorkflowsServiceOptions['resolveBotContext']
  auditSink?: (entry: ToolAuditInput) => void
} = {}) {
  const dir = opts.dbPath ? path.dirname(opts.dbPath) : await makeTempDir()
  const dbPath = opts.dbPath ?? path.join(dir, 'opengit.sqlite')
  const dbHandle = openOpengitDb(dbPath)
  closeables.push(() => dbHandle.close())

  let clock = 1_700_000_000_000
  const now = opts.now ?? (() => clock)
  const setClock = (next: number) => {
    clock = next
  }
  const advanceClock = (deltaMs: number) => {
    clock += deltaMs
  }

  const events = createEventBus({ db: dbHandle.rawDb, now })
  events.start()
  closeables.push(() => events.dispose())

  const queues = createQueuesService({
    db: dbHandle.rawDb,
    now,
    eventBus: events,
    manual: true,
    recordDeadLetterErrors: false,
  })
  closeables.push(() => queues.shutdown())

  const jobs = createJobsService({
    db: dbHandle.rawDb,
    now,
    eventBus: events,
    manual: true,
    recordFailureErrors: false,
  })
  closeables.push(() => jobs.shutdown())

  const catalog = opts.catalog ?? new BotToolRegistry()
  const auditEntries: ToolAuditInput[] = []

  const workflows = createWorkflowsService({
    db: dbHandle.rawDb,
    queues,
    jobs,
    events,
    toolCatalog: catalog,
    resolveBotContext: opts.resolveBotContext,
    systemWorkflows: opts.systemWorkflows,
    now,
    random: opts.random,
    limits: opts.limits,
    auditSink: (entry) => {
      auditEntries.push(entry)
      opts.auditSink?.(entry)
    },
  })
  closeables.push(() => workflows.shutdown())

  workflows.register()
  queues.start()
  jobs.start()
  workflows.start()

  const pumpAll = async (rounds = 12): Promise<void> => {
    for (let i = 0; i < rounds; i++) {
      const qClaimed = queues.pump()
      await queues.waitForIdle()
      const jClaimed = jobs.pump()
      await jobs.waitForIdle()
      await workflows.waitForIdle()
      await new Promise((resolve) => setTimeout(resolve, 10))
      if (qClaimed === 0 && jClaimed === 0) {
        // One extra micro-check for delayed microtask event-bus dispatches.
        const q2 = queues.pump()
        await queues.waitForIdle()
        const j2 = jobs.pump()
        await jobs.waitForIdle()
        if (q2 === 0 && j2 === 0) break
      }
    }
  }

  return {
    dir,
    dbPath,
    dbHandle,
    events,
    queues,
    jobs,
    catalog,
    workflows,
    auditEntries,
    now,
    setClock,
    advanceClock,
    pumpAll,
    shutdown: () => {
      workflows.shutdown()
      jobs.shutdown()
      queues.shutdown()
      events.dispose()
      dbHandle.close()
    },
  }
}

describe('shared workflow helpers, permissions, and context mapping', () => {
  it('converts tool names to Pi-codemode identifiers and evaluates permission patterns', () => {
    expect(toWorkflowToolIdentifier('view_issue')).toBe('view_issue')
    expect(toWorkflowToolIdentifier('my-custom-tool')).toBe('my_custom_tool')
    expect(toWorkflowToolIdentifier('123bad')).toBe('_23bad')

    expect(isToolAllowedByPermissions(['opengit-read:*'], 'view_issue', 'opengit-read')).toBe(true)
    expect(isToolAllowedByPermissions(['opengit-read:*'], 'list_pull_requests', 'opengit-read')).toBe(true)
    expect(isToolAllowedByPermissions(['opengit-read:*'], 'list_workflow_runs', 'opengit-read')).toBe(true)
    expect(isToolAllowedByPermissions(['opengit-read:*'], 'view_workflow_run', 'opengit-read')).toBe(true)
    expect(isToolAllowedByPermissions(['opengit-read:*'], 'comment_on_issue', 'opengit-action')).toBe(false)
    for (const actionTool of [
      'update_issue',
      'transition_issue',
      'create_pull_request',
      'comment_on_pull_request',
      'review_pull_request',
      'set_pull_request_state',
      'mark_pull_request_ready_for_review',
    ]) {
      expect(isToolAllowedByPermissions(['opengit-read:*'], actionTool, 'opengit-action')).toBe(false)
      expect(isToolAllowedByPermissions(['opengit-action:*'], actionTool, 'opengit-action')).toBe(true)
      expect(isToolAllowedByPermissions(['opengit-read:*', actionTool], actionTool, 'opengit-action')).toBe(true)
    }
    expect(isToolAllowedByPermissions(['opengit-read:*', 'comment_on_issue'], 'comment_on_issue', 'opengit-action')).toBe(true)
    expect(isToolAllowedByPermissions(['git_*'], 'git_status', 'opengit-read')).toBe(true)
    expect(isToolAllowedByPermissions(['git_*'], 'view_issue', 'opengit-read')).toBe(false)
  })

  it('maps UI issues to canonical WorkflowIssueContextInput', () => {
    const mapped = buildWorkflowIssueInput({
      repoPath: '/repo',
      repoSlug: 'octocat/demo',
      provider: 'github',
      issue: {
        number: 42,
        title: 'Fix bug',
        state: 'open',
        labels: ['bug'],
        url: 'https://github.com/octocat/demo/issues/42',
      },
      details: {
        body: 'Body text',
        comments: [{ author: 'ada', createdAt: 100, body: 'Looks real', url: 'https://example.com' }],
      },
    })
    expect(mapped).toEqual({
      repoPath: '/repo',
      repoSlug: 'octocat/demo',
      provider: 'github',
      issue: {
        number: 42,
        title: 'Fix bug',
        state: 'open',
        labels: ['bug'],
        url: 'https://github.com/octocat/demo/issues/42',
      },
      details: {
        body: 'Body text',
        comments: [{ author: 'ada', createdAt: 100, body: 'Looks real', url: 'https://example.com' }],
      },
    })
  })
})

describe('SQLite migration v5 -> v6 for durable workflows', () => {
  it('migrates a real v5 opengit.sqlite to v6 preserving existing data and creating all workflow tables', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'opengit.sqlite')
    const raw = openSqliteConnection(dbPath)
    migrateDatabase(raw, {
      name: 'opengit',
      migrations: OPENGIT_MIGRATIONS.filter((m) => m.version <= 5),
      maxKnownVersion: 5,
    })
    raw.prepare('INSERT INTO event_streams (stream_id, kind, created_at) VALUES (?, ?, ?)').run('s1', 'cli_agent', 1000)
    raw.close()

    const upgraded = openOpengitDb(dbPath)
    closeables.push(() => upgraded.close())
    expect(OPENGIT_SCHEMA_VERSION).toBeGreaterThanOrEqual(6)
    expect(upgraded.getSchemaVersion()).toBe(OPENGIT_SCHEMA_VERSION)
    expect(upgraded.getStream('s1')).toEqual({ streamId: 's1', kind: 'cli_agent', createdAt: 1000 })

    const tables = upgraded.rawDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'workflow%' ORDER BY name ASC")
      .all()
      .map((r) => String(r.name))
    expect(tables).toEqual([
      'workflow_actions',
      'workflow_revisions',
      'workflow_runs',
      'workflow_steps',
      'workflows',
    ])
  })
})

describe('QuickJS-WASI sandbox determinism, limits, memoization, and revision snapshots', () => {
  it('validates syntax and enforces code size limits', async () => {
    expect((await validateWorkflowCode('const x = await ctx.step("a", () => 1); return x;')).valid).toBe(true)
    const bad = await validateWorkflowCode('function broken( {')
    expect(bad.valid).toBe(false)
    expect(bad.error).toMatch(/syntax/i)

    const oversized = await validateWorkflowCode('a'.repeat(500), { maxCodeBytes: 100 })
    expect(oversized.valid).toBe(false)
    expect(oversized.error).toMatch(/maximum size/i)
  })

  it('forbids ambient Date, Math.random, and timers, while journaling deterministic ctx.now() and ctx.random()', async () => {
    let randomCall = 0
    const randomVals = [0.25, 0.75, 0.5]
    const h = await createTestHarness({
      random: () => randomVals[randomCall++] ?? 0.9,
    })

    // 1. Ambient Date/setTimeout/Math.random are unavailable
    const envWf = await h.workflows.api.create({
      name: 'Determinism check',
      code: `
        let mathRandomBlocked = false;
        try { Math.random(); } catch (e) { mathRandomBlocked = /ctx\\.random/.test(e.message); }
        return {
          hasDate: typeof Date !== 'undefined',
          hasSetTimeout: typeof setTimeout !== 'undefined',
          hasFetch: typeof fetch !== 'undefined',
          hasProcess: typeof process !== 'undefined',
          mathRandomBlocked,
        };
      `,
    })
    const envRun = await h.workflows.api.run(envWf.id, {})
    await h.pumpAll()
    const envDetail = await h.workflows.api.getRun(envRun.id)
    expect(envDetail?.run.status).toBe('succeeded')
    expect(envDetail?.run.output).toEqual({
      hasDate: false,
      hasSetTimeout: false,
      hasFetch: false,
      hasProcess: false,
      mathRandomBlocked: true,
    })

    // 2. ctx.now() and ctx.random() replay identically across a sleep suspension
    const detWf = await h.workflows.api.create({
      name: 'Journaled time & random',
      code: `
        const t1 = ctx.now();
        const r1 = ctx.random();
        await ctx.sleep(1000);
        const t2 = ctx.now();
        const r2 = ctx.random();
        return { t1, r1, t2, r2 };
      `,
    })
    const detRun = await h.workflows.api.run(detWf.id, {})
    await h.pumpAll()
    let detail = await h.workflows.api.getRun(detRun.id)
    expect(detail?.run.status).toBe('waiting')

    // Advance clock by 5000ms before firing timer
    h.advanceClock(5_000)
    await h.pumpAll()
    detail = await h.workflows.api.getRun(detRun.id)
    expect(detail?.run.status).toBe('succeeded')
    expect(detail?.run.output).toEqual({
      t1: 1_700_000_000_000,
      r1: 0.25,
      t2: 1_700_000_005_000,
      r2: 0.75,
    })
  })

  it('enforces slice timeout, max steps, and output size limits', async () => {
    const h = await createTestHarness({
      limits: {
        sliceTimeoutMs: 150,
        maxSteps: 3,
        outputMaxBytes: 128,
      },
    })

    // Infinite loop interrupted by slice timeout
    const loopWf = await h.workflows.api.create({
      name: 'Infinite loop',
      code: 'while (true) {}',
    })
    const loopRun = await h.workflows.api.run(loopWf.id, {})
    await h.pumpAll()
    const loopDetail = await h.workflows.api.getRun(loopRun.id)
    expect(loopDetail?.run.status).toBe('failed')
    expect(loopDetail?.run.error).toMatch(/timed out|interrupted/i)

    // Max steps limit
    const manyStepsWf = await h.workflows.api.create({
      name: 'Too many steps',
      code: `
        for (let i = 0; i < 6; i++) {
          await ctx.step('s' + i, () => i);
        }
        return 'done';
      `,
    })
    const manyRun = await h.workflows.api.run(manyStepsWf.id, {})
    await h.pumpAll()
    const manyDetail = await h.workflows.api.getRun(manyRun.id)
    expect(manyDetail?.run.status).toBe('failed')
    expect(manyDetail?.run.error).toMatch(/maximum step limit/i)

    // Output size limit
    const bigOutWf = await h.workflows.api.create({
      name: 'Oversized output',
      code: 'return { data: "x".repeat(500) };',
    })
    const bigRun = await h.workflows.api.run(bigOutWf.id, {})
    await h.pumpAll()
    const bigDetail = await h.workflows.api.getRun(bigRun.id)
    expect(bigDetail?.run.status).toBe('failed')
    expect(bigDetail?.run.error).toMatch(/maximum output size/i)
  })

  it('memoizes ctx.step and automatically journals ctx.tools.* calls without re-executing on replay', async () => {
    const h = await createTestHarness()
    let toolExecutions = 0
    let stepProbeCount = 0

    h.catalog.register({
      name: 'count_ping',
      label: 'Count ping',
      category: 'opengit-read',
      scope: 'workspace',
      description: 'Increments a host counter and returns the count.',
      parameters: { type: 'object', properties: { tag: { type: 'string' } } },
      async handler(_ctx, args) {
        toolExecutions += 1
        return { text: `ping:${toolExecutions}`, details: { count: toolExecutions, args } }
      },
    })
    h.catalog.register({
      name: 'probe_step',
      label: 'Probe step',
      category: 'opengit-read',
      scope: 'workspace',
      description: 'Counts step body executions.',
      parameters: { type: 'object', properties: {} },
      async handler() {
        stepProbeCount += 1
        return { text: String(stepProbeCount), details: { n: stepProbeCount } }
      },
    })

    const wf = await h.workflows.api.create({
      name: 'Replay memoization',
      permissions: ['opengit-read:*'],
      code: `
        const s1 = await ctx.step('first', async () => {
          const p = await ctx.tools.probe_step({});
          return { fromStep: p.details.n };
        });
        const t1 = await ctx.tools.count_ping({ tag: 'before-sleep' });
        await ctx.sleep(2000);
        const t2 = await ctx.tools.count_ping({ tag: 'after-sleep' });
        return { s1, t1: t1.details.count, t2: t2.details.count };
      `,
    })

    const run = await h.workflows.api.run(wf.id, {})
    await h.pumpAll()
    expect((await h.workflows.api.getRun(run.id))?.run.status).toBe('waiting')
    expect(stepProbeCount).toBe(1)
    expect(toolExecutions).toBe(1)

    // Resume after sleep: s1 and first count_ping MUST replay from cache!
    h.advanceClock(2500)
    await h.pumpAll()

    const detail = await h.workflows.api.getRun(run.id)
    expect(detail?.run.status).toBe('succeeded')
    expect(detail?.run.output).toEqual({
      s1: { fromStep: 1 },
      t1: 1,
      t2: 2,
    })
    expect(stepProbeCount).toBe(1)
    expect(toolExecutions).toBe(2)
  })

  it('snapshots workflow revision at run start so edits never affect in-flight runs', async () => {
    const h = await createTestHarness()
    const wf = await h.workflows.api.create({
      name: 'Snapshot test',
      code: `
        const ans = await ctx.askUser('Proceed?');
        return { version: 'v1', ans };
      `,
    })
    const run = await h.workflows.api.run(wf.id, {})
    await h.pumpAll()
    expect((await h.workflows.api.getRun(run.id))?.run.status).toBe('waiting')

    // Edit workflow to v2 while run is in flight
    const updated = await h.workflows.api.update(wf.id, {
      code: `
        const ans = await ctx.askUser('Proceed?');
        return { version: 'v2', ans };
      `,
    })
    expect(updated.currentRevision).toBe(2)

    await h.workflows.api.answerWait(run.id, 'yes')
    await h.pumpAll()
    const detail = await h.workflows.api.getRun(run.id)
    expect(detail?.run.status).toBe('succeeded')
    expect(detail?.run.revision).toBe(1)
    expect(detail?.run.output).toEqual({ version: 'v1', ans: 'yes' })
  })
})

describe('Queue/inbox transitions, Pause/Resume/Cancel, restart recovery, and durable waitFor', () => {
  it('supports pause while waiting, buffers timer_fired while paused, resumes cleanly, and tolerates duplicate messages', async () => {
    const h = await createTestHarness()
    const wf = await h.workflows.api.create({
      name: 'Pause resume timer',
      code: `
        const a = await ctx.step('a', () => 10);
        await ctx.sleep(1000);
        const b = await ctx.step('b', () => a + 5);
        return b;
      `,
    })
    const run = await h.workflows.api.run(wf.id, {})
    await h.pumpAll()
    expect((await h.workflows.api.getRun(run.id))?.run.status).toBe('waiting')

    // Pause the run before the timer fires
    await h.workflows.api.pauseRun(run.id)
    await h.pumpAll()
    expect((await h.workflows.api.getRun(run.id))?.run.status).toBe('paused')

    // Advance clock past sleep deadline while paused: timer_fired should buffer without advancing out of paused
    h.advanceClock(2000)
    await h.pumpAll()
    expect((await h.workflows.api.getRun(run.id))?.run.status).toBe('paused')

    // Push a duplicate timer_fired message manually to verify idempotency
    h.workflows.pushInbox({ type: 'timer_fired', runId: run.id, waitSeq: 2, reason: 'sleep' })
    await h.pumpAll()
    expect((await h.workflows.api.getRun(run.id))?.run.status).toBe('paused')

    // Resume: run immediately finishes step b!
    await h.workflows.api.resumeRun(run.id)
    await h.pumpAll()
    const detail = await h.workflows.api.getRun(run.id)
    expect(detail?.run.status).toBe('succeeded')
    expect(detail?.run.output).toBe(15)
  })

  it('cancels waiting runs and drops scheduled timers; supports retry after failure preserving completed steps', async () => {
    const h = await createTestHarness()
    let failOnce = true
    let firstStepCount = 0

    h.catalog.register({
      name: 'flaky_op',
      label: 'Flaky op',
      category: 'opengit-read',
      scope: 'workspace',
      description: 'Fails on first call, succeeds on second.',
      parameters: { type: 'object', properties: {} },
      async handler() {
        if (failOnce) {
          failOnce = false
          return { text: 'Transient outage', details: {}, isError: true }
        }
        return { text: 'ok', details: { ok: true } }
      },
    })
    h.catalog.register({
      name: 'first_op',
      label: 'First op',
      category: 'opengit-read',
      scope: 'workspace',
      description: 'Counts executions.',
      parameters: { type: 'object', properties: {} },
      async handler() {
        firstStepCount += 1
        return { text: 'first', details: { count: firstStepCount } }
      },
    })

    // 1. Cancel a waiting run
    const cancelWf = await h.workflows.api.create({
      name: 'Cancellable',
      code: 'await ctx.sleep(60000); return "never";',
    })
    const cRun = await h.workflows.api.run(cancelWf.id, {})
    await h.pumpAll()
    expect((await h.workflows.api.getRun(cRun.id))?.run.status).toBe('waiting')
    await h.workflows.api.cancelRun(cRun.id)
    await h.pumpAll()
    expect((await h.workflows.api.getRun(cRun.id))?.run.status).toBe('cancelled')
    expect(h.queues.peek(WORKFLOW_INBOX_QUEUE, { state: 'queued' })).toHaveLength(0)

    // 2. Retry failed run preserves already-succeeded first_op step
    const retryWf = await h.workflows.api.create({
      name: 'Retryable',
      permissions: ['opengit-read:*'],
      code: `
        const first = await ctx.tools.first_op({});
        const second = await ctx.tools.flaky_op({});
        return { first: first.details.count, second: second.details.ok };
      `,
    })
    const rRun = await h.workflows.api.run(retryWf.id, {})
    await h.pumpAll()
    expect((await h.workflows.api.getRun(rRun.id))?.run.status).toBe('failed')
    expect(firstStepCount).toBe(1)

    await h.workflows.api.retryRun(rRun.id)
    await h.pumpAll()
    const retried = await h.workflows.api.getRun(rRun.id)
    expect(retried?.run.status).toBe('succeeded')
    expect(retried?.run.output).toEqual({ first: 1, second: true })
    expect(firstStepCount).toBe(1)
  })

  it('supports waitFor via #104 durable topics with predicate filtering, timeout, and restart cursor recovery', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'opengit.sqlite')
    let clock = 1_700_000_000_000

    // Boot 1: start workflow waiting on durable `bot.settled` for botId === 'bot-target'
    const h1 = await createTestHarness({ dbPath, now: () => clock })
    const wf = await h1.workflows.api.create({
      name: 'Wait for bot settle',
      code: `
        const ev = await ctx.waitFor('bot.settled', (p) => p.botId === 'bot-target', { timeoutMs: 10000 });
        return { matchedBot: ev.botId, reply: ev.replyText };
      `,
    })
    const run = await h1.workflows.api.run(wf.id, {})
    await h1.pumpAll()
    expect((await h1.workflows.api.getRun(run.id))?.run.status).toBe('waiting')

    // Non-matching event should keep the workflow waiting
    h1.events.publish('bot.settled', { botId: 'other-bot', aborted: false, replyText: 'nope', at: clock }, { durable: true })
    await h1.pumpAll()
    expect((await h1.workflows.api.getRun(run.id))?.run.status).toBe('waiting')

    // Simulate process restart!
    h1.shutdown()

    // Boot 2 on the same SQLite DB: publish matching durable event AFTER restart (or during recovery)
    clock += 1000
    const h2 = await createTestHarness({ dbPath, now: () => clock })
    h2.events.publish('bot.settled', { botId: 'bot-target', aborted: false, replyText: 'all clear', at: clock }, { durable: true })
    await h2.pumpAll()

    const detail = await h2.workflows.api.getRun(run.id)
    expect(detail?.run.status).toBe('succeeded')
    expect(detail?.run.output).toEqual({ matchedBot: 'bot-target', reply: 'all clear' })

    // Also test waitFor timeout via delayed timer_fired
    const timeoutWf = await h2.workflows.api.create({
      name: 'Wait timeout',
      code: `
        await ctx.waitFor('issue.changed', { issueId: 999 }, { timeoutMs: 500 });
        return 'never';
      `,
    })
    const tRun = await h2.workflows.api.run(timeoutWf.id, {})
    await h2.pumpAll()
    expect((await h2.workflows.api.getRun(tRun.id))?.run.status).toBe('waiting')
    clock += 600
    await h2.pumpAll()
    const tDetail = await h2.workflows.api.getRun(tRun.id)
    expect(tDetail?.run.status).toBe('failed')
    expect(tDetail?.run.error).toMatch(/timed out/i)
  })
})

describe('Permission gating, activity auditing, run-as-bot context, and bot authoring tools', () => {
  it('enforces declared permissions, blocks sandbox/MCP tools, audits mutating calls, and enforces bot context', async () => {
    const h = await createTestHarness({
      resolveBotContext: (botId) => (botId === 'bot-1' ? { botId: 'bot-1', botName: 'Ops Bot', homeDir: '/tmp/bot-1' } : null),
    })

    h.catalog.register({
      name: 'mutate_demo',
      label: 'Mutate demo',
      category: 'opengit-action',
      scope: 'workspace',
      mutating: true,
      description: 'Mutates something.',
      parameters: { type: 'object', properties: { target: { type: 'string' } } },
      async handler(_ctx, args) {
        return { text: 'mutated', details: { args }, activityDetail: 'demo target' }
      },
    })
    h.catalog.register({
      name: 'bot_only_read',
      label: 'Bot only read',
      category: 'retrieval',
      scope: 'bot',
      mutating: false,
      description: 'Requires bot context.',
      parameters: { type: 'object', properties: {} },
      async handler(ctx) {
        return { text: `bot:${ctx.botId}`, details: { botId: ctx.botId, botName: ctx.botName } }
      },
    })

    // 1. Undeclared mutating tool is rejected
    const deniedWf = await h.workflows.api.create({
      name: 'Undeclared call',
      permissions: ['opengit-read:*'],
      code: 'return await ctx.tools.mutate_demo({ target: "x" });',
    })
    const deniedRun = await h.workflows.api.run(deniedWf.id, {})
    await h.pumpAll()
    const deniedDetail = await h.workflows.api.getRun(deniedRun.id)
    expect(deniedDetail?.run.status).toBe('failed')
    expect(deniedDetail?.run.error).toMatch(/permission denied/i)

    // 2. Sandbox built-ins are blocked even if wildcard '*' is granted
    const sandboxWf = await h.workflows.api.create({
      name: 'Sandbox attempt',
      permissions: ['*'],
      code: 'return await ctx.tools.call("bash", { command: "echo hi" });',
    })
    const sandboxRun = await h.workflows.api.run(sandboxWf.id, {})
    await h.pumpAll()
    expect((await h.workflows.api.getRun(sandboxRun.id))?.run.status).toBe('failed')
    expect((await h.workflows.api.getRun(sandboxRun.id))?.run.error).toMatch(/sandbox/i)

    // 3. Declared mutating tool succeeds and emits workflow-attributed audit record
    const allowedWf = await h.workflows.api.create({
      name: 'Declared mutator',
      permissions: ['mutate_demo'],
      code: 'return await ctx.tools.mutate_demo({ target: "repo-1" });',
    })
    const allowedRun = await h.workflows.api.run(allowedWf.id, {})
    await h.pumpAll()
    expect((await h.workflows.api.getRun(allowedRun.id))?.run.status).toBe('succeeded')
    expect(h.auditEntries).toHaveLength(1)
    expect(h.auditEntries[0]).toMatchObject({
      toolName: 'mutate_demo',
      ok: true,
      detail: 'demo target',
      actor: expect.objectContaining({
        kind: 'workflow',
        workflowId: allowedWf.id,
        runId: allowedRun.id,
        authorKind: 'user',
      }),
    })

    // 4. Bot-scoped tool fails cleanly without runAsBotId, succeeds with runAsBotId
    const botToolWf = await h.workflows.api.create({
      name: 'Bot scoped check',
      permissions: ['retrieval:*'],
      code: 'return await ctx.tools.bot_only_read({});',
    })
    const noBotRun = await h.workflows.api.run(botToolWf.id, {})
    await h.pumpAll()
    expect((await h.workflows.api.getRun(noBotRun.id))?.run.status).toBe('failed')
    expect((await h.workflows.api.getRun(noBotRun.id))?.run.error).toMatch(/requires a bot context/i)

    const withBotRun = await h.workflows.api.run(botToolWf.id, {}, { runAsBotId: 'bot-1' })
    await h.pumpAll()
    const withBotDetail = await h.workflows.api.getRun(withBotRun.id)
    expect(withBotDetail?.run.status).toBe('succeeded')
    expect(withBotDetail?.run.output).toEqual({
      text: 'bot:bot-1',
      details: { botId: 'bot-1', botName: 'Ops Bot' },
    })

    // 5. Shared ToolCatalog compiles bot session toolSet without breaking bot behavior
    const sharedCatalog = new ToolCatalog()
    sharedCatalog.register({
      name: 'ws_echo',
      category: 'opengit-read',
      scope: 'workspace',
      description: 'Echoes input',
      parameters: { type: 'object', properties: { v: { type: 'string' } } },
      async handler(_ctx, args) {
        return { text: JSON.stringify(args), details: args }
      },
    })
    const sessionToolSet = sharedCatalog.compileBotSessionToolSet({
      botId: 'bot-1',
      botName: 'Ops Bot',
      homeDir: '/tmp/bot-1',
      includeBuiltinSandbox: true,
    })
    expect(sessionToolSet.activeTools).toContain('read')
    expect(sessionToolSet.activeTools).toContain('ws_echo')
    expect(sharedCatalog.listWorkflowTools().map((t) => t.name)).toEqual(['ws_echo'])
  })

  it('bot workflow authoring tools enforce draft-disabled defaults, syntax errors, and direct execution', async () => {
    const h = await createTestHarness()
    registerWorkflowBotTools(h.catalog, { getService: () => h.workflows })

    const botCtx = {
      botId: 'bot-author',
      botName: 'Author Bot',
      profileIdentity: { profileId: 'default', profileName: 'Default', authorName: 'Test', email: 'test@example.com' },
      emit: () => undefined,
    }

    // Missing description rejected for bot-owned workflow
    const missingDescRes = await h.catalog.executeTool(
      'create_workflow',
      { name: 'No Desc', code: 'return 1;' },
      botCtx,
    )
    expect(missingDescRes.isError).toBe(true)
    expect(missingDescRes.text).toMatch(/description/i)

    // Syntax error returned cleanly
    const badRes = await h.catalog.executeTool(
      'create_workflow',
      { name: 'Broken', description: 'Invalid syntax test', code: 'const x = ;' },
      botCtx,
    )
    expect(badRes.isError).toBe(true)
    expect(badRes.text).toMatch(/syntax/i)

    // Valid bot-created workflow starts disabled and sets ownerBotId = runAsBotId = bot-author
    const createRes = await h.catalog.executeTool(
      'create_workflow',
      {
        name: 'Bot Draft',
        description: 'Echoes input for testing',
        code: 'return { ok: true, got: input.x };',
        permissions: ['opengit-read:*'],
      },
      botCtx,
    )
    expect(createRes.isError).toBeFalsy()
    const createdWf = (
      createRes.details as {
        workflow: { id: string; enabled: boolean; authorKind: string; ownerBotId: string | null; runAsBotId: string | null }
      }
    ).workflow
    expect(createdWf.enabled).toBe(false)
    expect(createdWf.authorKind).toBe('bot')
    expect(createdWf.ownerBotId).toBe('bot-author')
    expect(createdWf.runAsBotId).toBe('bot-author')

    // Bot-created action also starts disabled
    const actionRes = await h.catalog.executeTool(
      'create_workflow_action',
      { name: 'Bot Action', placement: 'issue.context-menu', workflowId: createdWf.id },
      botCtx,
    )
    expect(actionRes.isError).toBeFalsy()
    const createdAct = (actionRes.details as { action: { id: string; enabled: boolean; authorKind: string } }).action
    expect(createdAct.enabled).toBe(false)
    expect(createdAct.authorKind).toBe('bot')

    // Bot can run its draft workflow directly via run_workflow
    const runRes = await h.catalog.executeTool(
      'run_workflow',
      { workflowId: createdWf.id, input: { x: 42 } },
      botCtx,
    )
    expect(runRes.isError).toBeFalsy()
    const runId = (runRes.details as { run: { id: string } }).run.id
    await h.pumpAll()
    const detail = await h.workflows.api.getRun(runId)
    expect(detail?.run.status).toBe('succeeded')
    expect(detail?.run.output).toEqual({ ok: true, got: 42 })
  })
})

describe('Dogfooding: Assign to Agent system workflow parity', () => {
  it('matches buildIssueAssignPrompt, assignBranchForIssue, and assignSessionName with and without AI, and shows fallback toast on AI error', async () => {
    const hostActions: WorkflowHostActionEvent[] = []
    let aiMode: 'unconfigured' | 'ok' | 'failed' = 'unconfigured'

    const catalog = new BotToolRegistry()
    catalog.register({
      name: 'view_issue',
      category: 'opengit-read',
      scope: 'workspace',
      description: 'Mock view_issue',
      parameters: { type: 'object', properties: {} },
      async handler() {
        return {
          text: 'Issue #7',
          details: {
            provider: 'github',
            issue: {
              number: 7,
              title: 'Nothing works',
              state: 'open',
              labels: ['bug'],
              url: 'https://github.com/octocat/demo/issues/7',
              body: 'Initial **issue** description.',
              comments: [{ author: 'ada', createdAt: 100, body: 'Reproduced on main.', url: '' }],
            },
          },
        }
      },
    })

    registerWorkflowCapabilityTools(catalog, {
      loadSettings: async () => ({
        ...DEFAULT_SETTINGS,
        ai:
          aiMode === 'unconfigured'
            ? DEFAULT_SETTINGS.ai
            : {
                ...DEFAULT_SETTINGS.ai,
                providers: [
                  {
                    id: 'p1',
                    name: 'StandIn',
                    kind: 'custom',
                    api: 'openai-completions',
                    baseUrl: 'http://localhost',
                    apiKey: 'k',
                    enabled: true,
                    models: [{ id: 'm1', name: 'm1' }],
                  },
                ],
                defaultModel: { provider: 'p1', id: 'm1' },
              },
      }),
      ai: {
        summarizeIssue: vi.fn(async () => {
          if (aiMode === 'ok') return { status: 'ok' as const, summary: '- Fix login flow\n- Add tests' }
          if (aiMode === 'failed') return { status: 'failed' as const, reason: 'endpoint down' }
          return { status: 'unconfigured' as const }
        }),
      },
      emitHostAction: (action) => hostActions.push(action),
    })

    const h = await createTestHarness({
      catalog,
      systemWorkflows: [createAssignIssueToAgentSeed()],
    })

    // System workflow and action are seeded and read-only
    const systemWf = await h.workflows.api.get(SYSTEM_ASSIGN_WORKFLOW_ID)
    expect(systemWf?.authorKind).toBe('system')
    await expect(h.workflows.api.update(SYSTEM_ASSIGN_WORKFLOW_ID, { name: 'Hacked' })).rejects.toThrow(/read-only/i)
    await expect(h.workflows.api.delete(SYSTEM_ASSIGN_WORKFLOW_ID)).rejects.toThrow(/cannot be deleted/i)
    await expect(h.workflows.api.deleteAction(SYSTEM_ASSIGN_ACTION_ID)).rejects.toThrow(/cannot be deleted/i)

    const issue = {
      number: 7,
      title: 'Nothing works',
      state: 'open' as const,
      labels: ['bug'],
      url: 'https://github.com/octocat/demo/issues/7',
    }
    const details = {
      body: 'Initial **issue** description.',
      comments: [{ author: 'ada', createdAt: 100, body: 'Reproduced on main.', url: '' }],
    }
    const input = buildWorkflowIssueInput({ repoPath: '/repo', repoSlug: 'octocat/demo', provider: 'github', issue })

    // Case 1: AI unconfigured -> exact parity with buildIssueAssignPrompt, no warning toast
    const run1 = await h.workflows.api.invokeAction(SYSTEM_ASSIGN_ACTION_ID, input)
    await h.pumpAll()
    expect((await h.workflows.api.getRun(run1.id))?.run.status).toBe('succeeded')
    expect(hostActions).toHaveLength(1)
    expect(hostActions[0]).toMatchObject({
      kind: 'open-agent-session-dialog',
      repoPath: '/repo',
      options: {
        title: 'Assign #7 to agent',
        submitLabel: 'Start Session',
        initialPrompt: buildIssueAssignPrompt({ issue, provider: 'github', repoSlug: 'octocat/demo', details }),
        initialNewBranch: assignBranchForIssue(issue),
        initialSessionName: assignSessionName(issue),
        issueContext: { ref: '#7', title: 'Nothing works', provider: 'GitHub' },
      },
    })

    // Case 2: AI configured & succeeds -> Task brief prompt
    hostActions.length = 0
    aiMode = 'ok'
    const run2 = await h.workflows.api.invokeAction(SYSTEM_ASSIGN_ACTION_ID, input)
    await h.pumpAll()
    expect((await h.workflows.api.getRun(run2.id))?.run.status).toBe('succeeded')
    expect(hostActions).toHaveLength(1)
    const dialog2 = hostActions[0]
    expect(dialog2.kind).toBe('open-agent-session-dialog')
    if (dialog2.kind === 'open-agent-session-dialog') {
      expect(dialog2.options.initialPrompt).toBe(
        buildIssueAssignPrompt({ issue, provider: 'github', repoSlug: 'octocat/demo', details }, '- Fix login flow\n- Add tests'),
      )
    }

    // Case 3: AI fails -> warning toast + verbatim fallback prompt
    hostActions.length = 0
    aiMode = 'failed'
    const run3 = await h.workflows.api.invokeAction(SYSTEM_ASSIGN_ACTION_ID, input)
    await h.pumpAll()
    expect((await h.workflows.api.getRun(run3.id))?.run.status).toBe('succeeded')
    expect(hostActions.map((a) => a.kind)).toEqual(['toast', 'open-agent-session-dialog'])
    expect(hostActions[0]).toMatchObject({
      kind: 'toast',
      level: 'warning',
      message: ISSUE_SUMMARY_FALLBACK_NOTICE,
    })
  })

  it('supports keyed/sticky ui_show_toast and ui_dismiss_toast host events in custom workflows', async () => {
    const hostActions: WorkflowHostActionEvent[] = []
    const catalog = new BotToolRegistry()
    registerWorkflowCapabilityTools(catalog, {
      loadSettings: async () => DEFAULT_SETTINGS,
      ai: { summarizeIssue: vi.fn(async () => ({ status: 'unconfigured' as const })) },
      emitHostAction: (action) => hostActions.push(action),
    })

    const h = await createTestHarness({ catalog })
    const wf = await h.workflows.api.create({
      name: 'Toast lifecycle workflow',
      code: `
        await ctx.tools.ui_show_toast({ key: 'sync', level: 'info', message: 'Step 1…', sticky: true });
        await ctx.tools.ui_show_toast({ key: 'sync', level: 'info', message: 'Step 2…', detail: 'Halfway', sticky: true });
        await ctx.tools.ui_show_toast({ key: 'sync', level: 'success', message: 'Synced', sticky: false, durationMs: 2500 });
        await ctx.tools.ui_dismiss_toast({ key: 'sync' });
        await ctx.tools.ui_dismiss_toast({});
        await ctx.tools.ui_show_toast({ level: 'warning', message: 'Plain warning' });
        return { ok: true };
      `,
    })

    const run = await h.workflows.api.run(wf.id, {})
    await h.pumpAll()
    expect((await h.workflows.api.getRun(run.id))?.run.status).toBe('succeeded')

    expect(hostActions).toEqual([
      {
        kind: 'toast',
        runId: run.id,
        workflowId: wf.id,
        level: 'info',
        message: 'Step 1…',
        key: 'sync',
        sticky: true,
      },
      {
        kind: 'toast',
        runId: run.id,
        workflowId: wf.id,
        level: 'info',
        message: 'Step 2…',
        detail: 'Halfway',
        key: 'sync',
        sticky: true,
      },
      {
        kind: 'toast',
        runId: run.id,
        workflowId: wf.id,
        level: 'success',
        message: 'Synced',
        key: 'sync',
        sticky: false,
        durationMs: 2500,
      },
      {
        kind: 'dismiss-toast',
        runId: run.id,
        workflowId: wf.id,
        key: 'sync',
      },
      {
        kind: 'dismiss-toast',
        runId: run.id,
        workflowId: wf.id,
      },
      {
        kind: 'toast',
        runId: run.id,
        workflowId: wf.id,
        level: 'warning',
        message: 'Plain warning',
      },
    ])
  })

  it('emits delayed sticky progress toast for slow AI summarization, skips it when fast or unconfigured, and dismisses on completion, failure, or abort', async () => {
    const hostActions: WorkflowHostActionEvent[] = []
    let aiConfigured = true
    let summarizeBehavior: () => Promise<{ status: 'ok'; summary: string } | { status: 'failed'; reason: string } | { status: 'unconfigured' }> =
      async () => ({ status: 'ok', summary: '- Fast summary' })

    const catalog = new BotToolRegistry()
    catalog.register({
      name: 'view_issue',
      category: 'opengit-read',
      scope: 'workspace',
      description: 'Mock view_issue',
      parameters: { type: 'object', properties: {} },
      async handler() {
        return {
          text: 'Issue #7',
          details: {
            provider: 'github',
            issue: {
              number: 7,
              title: 'Nothing works',
              state: 'open',
              labels: ['bug'],
              url: 'https://github.com/octocat/demo/issues/7',
              body: 'Broken flow.',
              comments: [],
            },
          },
        }
      },
    })

    registerWorkflowCapabilityTools(catalog, {
      progressToastDelayMs: 30,
      loadSettings: async () => ({
        ...DEFAULT_SETTINGS,
        ai: !aiConfigured
          ? DEFAULT_SETTINGS.ai
          : {
              ...DEFAULT_SETTINGS.ai,
              providers: [
                {
                  id: 'p1',
                  name: 'StandIn',
                  kind: 'custom',
                  api: 'openai-completions',
                  baseUrl: 'http://localhost',
                  apiKey: 'k',
                  enabled: true,
                  models: [{ id: 'm1', name: 'm1' }],
                },
              ],
              defaultModel: { provider: 'p1', id: 'm1' },
            },
      }),
      ai: { summarizeIssue: vi.fn(async () => summarizeBehavior()) },
      emitHostAction: (action) => hostActions.push(action),
    })

    const h = await createTestHarness({
      catalog,
      systemWorkflows: [createAssignIssueToAgentSeed()],
    })

    const input = buildWorkflowIssueInput({
      repoPath: '/repo',
      repoSlug: 'octocat/demo',
      provider: 'github',
      issue: {
        number: 7,
        title: 'Nothing works',
        state: 'open',
        labels: ['bug'],
        url: 'https://github.com/octocat/demo/issues/7',
      },
    })

    // 1. Fast summary (< delay): no progress toast and no orphaned dismiss-toast
    hostActions.length = 0
    summarizeBehavior = async () => ({ status: 'ok', summary: '- Quick brief' })
    const fastRun = await h.workflows.api.invokeAction(SYSTEM_ASSIGN_ACTION_ID, input)
    await h.pumpAll()
    expect((await h.workflows.api.getRun(fastRun.id))?.run.status).toBe('succeeded')
    expect(hostActions.map((a) => a.kind)).toEqual(['open-agent-session-dialog'])

    // 2. Slow summary (> delay): emits sticky progress toast, dismisses it, then opens dialog
    hostActions.length = 0
    summarizeBehavior = async () => {
      await new Promise((resolve) => setTimeout(resolve, 75))
      return { status: 'ok', summary: '- Slow brief' }
    }
    const slowRun = await h.workflows.api.invokeAction(SYSTEM_ASSIGN_ACTION_ID, input)
    await h.pumpAll()
    expect((await h.workflows.api.getRun(slowRun.id))?.run.status).toBe('succeeded')
    expect(hostActions).toEqual([
      {
        kind: 'toast',
        runId: slowRun.id,
        workflowId: SYSTEM_ASSIGN_WORKFLOW_ID,
        level: 'info',
        message: 'Summarizing #7…',
        key: 'ai-summarize-issue:#7',
        sticky: true,
      },
      {
        kind: 'dismiss-toast',
        runId: slowRun.id,
        workflowId: SYSTEM_ASSIGN_WORKFLOW_ID,
        key: 'ai-summarize-issue:#7',
      },
      expect.objectContaining({
        kind: 'open-agent-session-dialog',
        runId: slowRun.id,
      }),
    ])

    // 3. Slow failure (> delay): emits sticky progress toast, dismisses it, emits warning toast, then opens dialog
    hostActions.length = 0
    summarizeBehavior = async () => {
      await new Promise((resolve) => setTimeout(resolve, 75))
      return { status: 'failed', reason: 'timeout' }
    }
    const failRun = await h.workflows.api.invokeAction(SYSTEM_ASSIGN_ACTION_ID, input)
    await h.pumpAll()
    expect((await h.workflows.api.getRun(failRun.id))?.run.status).toBe('succeeded')
    expect(hostActions).toEqual([
      {
        kind: 'toast',
        runId: failRun.id,
        workflowId: SYSTEM_ASSIGN_WORKFLOW_ID,
        level: 'info',
        message: 'Summarizing #7…',
        key: 'ai-summarize-issue:#7',
        sticky: true,
      },
      {
        kind: 'dismiss-toast',
        runId: failRun.id,
        workflowId: SYSTEM_ASSIGN_WORKFLOW_ID,
        key: 'ai-summarize-issue:#7',
      },
      {
        kind: 'toast',
        runId: failRun.id,
        workflowId: SYSTEM_ASSIGN_WORKFLOW_ID,
        level: 'warning',
        message: ISSUE_SUMMARY_FALLBACK_NOTICE,
      },
      expect.objectContaining({
        kind: 'open-agent-session-dialog',
        runId: failRun.id,
      }),
    ])

    // 4. AI unconfigured: emits neither progress toast nor dismiss-toast nor warning toast
    hostActions.length = 0
    aiConfigured = false
    const unconfiguredRun = await h.workflows.api.invokeAction(SYSTEM_ASSIGN_ACTION_ID, input)
    await h.pumpAll()
    expect((await h.workflows.api.getRun(unconfiguredRun.id))?.run.status).toBe('succeeded')
    expect(hostActions.map((a) => a.kind)).toEqual(['open-agent-session-dialog'])

    // 5. Direct tool abort after progress toast appears: dismisses immediately once (no duplicate on settle)
    aiConfigured = true
    hostActions.length = 0
    let releaseSlow!: () => void
    summarizeBehavior = () =>
      new Promise((resolve) => {
        releaseSlow = () => resolve({ status: 'ok', summary: '- Late' })
      })
    const abortAfterShow = new AbortController()
    const inFlight = catalog.executeCatalogTool(
      'ai_summarize_issue',
      { provider: 'GitHub', ref: '#7', title: 'Nothing works', body: 'Broken' },
      {
        actor: {
          kind: 'workflow',
          workflowId: SYSTEM_ASSIGN_WORKFLOW_ID,
          workflowName: 'Assign to Agent',
          runId: 'run-abort-after',
          authorKind: 'system',
          authorBotId: null,
          runAsBotId: null,
        },
        profileIdentity: { profileId: 'default', profileName: 'Default', authorName: 'Test', email: 'test@example.com' },
        signal: abortAfterShow.signal,
      },
      { allowedPermissions: ['opengit-read:*'], enforceWorkflowEligible: true },
    )
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(hostActions).toHaveLength(1)
    expect(hostActions[0]).toMatchObject({ kind: 'toast', key: 'ai-summarize-issue:#7', sticky: true })

    abortAfterShow.abort()
    expect(hostActions).toHaveLength(2)
    expect(hostActions[1]).toEqual({
      kind: 'dismiss-toast',
      runId: 'run-abort-after',
      workflowId: SYSTEM_ASSIGN_WORKFLOW_ID,
      key: 'ai-summarize-issue:#7',
    })
    releaseSlow()
    await inFlight
    // Settling after abort does not emit a duplicate dismiss.
    expect(hostActions).toHaveLength(2)

    // 6. Direct tool abort while in-flight BEFORE progress toast delay elapses: emits neither show nor orphaned dismiss
    hostActions.length = 0
    let releaseEarly: () => void = () => undefined
    let markStarted: () => void = () => undefined
    const summarizeStarted = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    summarizeBehavior = () => {
      markStarted()
      return new Promise((resolve) => {
        releaseEarly = () => resolve({ status: 'ok', summary: '- Late' })
      })
    }
    const abortBeforeShow = new AbortController()
    const inFlightEarly = catalog.executeCatalogTool(
      'ai_summarize_issue',
      { provider: 'GitHub', ref: '#7', title: 'Nothing works', body: 'Broken' },
      {
        actor: {
          kind: 'workflow',
          workflowId: SYSTEM_ASSIGN_WORKFLOW_ID,
          workflowName: 'Assign to Agent',
          runId: 'run-abort-before',
          authorKind: 'system',
          authorBotId: null,
          runAsBotId: null,
        },
        profileIdentity: { profileId: 'default', profileName: 'Default', authorName: 'Test', email: 'test@example.com' },
        signal: abortBeforeShow.signal,
      },
      { allowedPermissions: ['opengit-read:*'], enforceWorkflowEligible: true },
    )
    await summarizeStarted
    abortBeforeShow.abort()
    await new Promise((resolve) => setTimeout(resolve, 60))
    releaseEarly()
    await inFlightEarly
    expect(hostActions).toEqual([])
  })

  it('registers workflow.advance as internal with enriched non-secret targets, unique run suffixes, legacy fallbacks, and redacted failure results', async () => {
    const h = await createTestHarness({
      systemWorkflows: [createAssignIssueToAgentSeed()],
    })
    registerWorkflowCapabilityTools(h.catalog, {
      loadSettings: async () => DEFAULT_SETTINGS,
      ai: { summarizeIssue: async () => ({ status: 'unconfigured' }) },
      emitHostAction: () => undefined,
    })

    // 1. Trigger Assign to Agent action on an issue and verify enriched payload & descriptive target.
    const issueInput = buildWorkflowIssueInput({
      repoPath: '/tmp/secret-local-path/opengit',
      repoSlug: 'danyo/opengit',
      provider: 'github',
      issue: {
        number: 115,
        title: 'Secret title ghp_1234567890abcdefghijklmnop1234567890',
        state: 'open',
        labels: ['bug'],
        url: 'https://github.com/danyo/opengit/issues/115',
      },
      details: {
        body: 'Sensitive issue body with token ghp_1234567890abcdefghijklmnop1234567890',
        comments: [],
      },
    })
    const run1 = await h.workflows.api.invokeAction(SYSTEM_ASSIGN_ACTION_ID, issueInput)
    // Start a second run at the exact same timestamp to verify unique tail suffix vs shared UUIDv7 prefix.
    const run2 = await h.workflows.api.invokeAction(SYSTEM_ASSIGN_ACTION_ID, issueInput)
    expect(run1.id.slice(0, 8)).toBe(run2.id.slice(0, 8))

    await h.pumpAll()

    const allJobs = h.jobs.list({ kinds: [WORKFLOW_ADVANCE_JOB_KIND] })
    expect(allJobs).toHaveLength(2)
    const job1 = allJobs.find((j) => (j.payload as WorkflowAdvanceJobPayload).runId === run1.id)!
    const job2 = allJobs.find((j) => (j.payload as WorkflowAdvanceJobPayload).runId === run2.id)!

    // Payload carries safe display context and never copies issue body/title/repoPath/secrets.
    expect(job1.payload).toEqual({
      runId: run1.id,
      workflowId: SYSTEM_ASSIGN_WORKFLOW_ID,
      workflowName: 'Assign to Agent',
      triggerKind: 'action',
      actionName: 'Assign to agent…',
      placement: 'issue.context-menu',
      repoSlug: 'danyo/opengit',
      issueRef: '#115',
    })
    expect(JSON.stringify(job1.payload)).not.toContain('ghp_')
    expect(JSON.stringify(job1.payload)).not.toContain('secret-local-path')

    // Internal classification + filtering.
    expect(h.jobs.listSummaries({ includeInternal: false })).toEqual([])
    const summaries = h.jobs.listSummaries({ includeInternal: true })
    const summary1 = summaries.find((s) => s.id === job1.id)!
    const summary2 = summaries.find((s) => s.id === job2.id)!
    expect(summary1.internal).toBe(true)
    expect(summary1.label).toBe('Workflow')
    expect(summary1.description).toBe('Execute one durable workflow slice')
    expect(summary1.target).toBe(`Assign to Agent · danyo/opengit#115 · ${shortWorkflowRunSuffix(run1.id)}`)
    expect(summary2.target).toBe(`Assign to Agent · danyo/opengit#115 · ${shortWorkflowRunSuffix(run2.id)}`)
    expect(summary1.target).not.toBe(summary2.target)
    expect(summary1.target).not.toContain(`run:${run1.id.slice(0, 8)}`)
    expect(summary1.resultSummary).toBe('Workflow succeeded')
    expect(summary1.resultTone).toBe('default')

    // 2. Custom action with distinct name includes workflow name + action name + context.
    const helperWf = await h.workflows.api.create({
      name: 'Issue Helper',
      code: 'return { ok: true };',
      enabled: true,
    })
    const customAction = await h.workflows.api.createAction({
      name: 'Quick Triage',
      placement: 'issue.context-menu',
      workflowId: helperWf.id,
      enabled: true,
    })
    const customRun = await h.workflows.api.invokeAction(customAction.id, {
      repoSlug: 'octocat/demo',
      provider: 'jira',
      issue: { key: 'PROJ-42', title: 'Investigate' },
    })
    await h.pumpAll()
    const customSummary = h.jobs
      .listSummaries({ includeInternal: true })
      .find((s) => s.mutexKey === `workflow.run:${customRun.id}`)!
    expect(customSummary.target).toBe(`Issue Helper · Quick Triage · octocat/demo · PROJ-42 · ${shortWorkflowRunSuffix(customRun.id)}`)

    // 3. Failed workflow slice preserves redacted error, readable summary, warning tone, and done state (no job retry).
    const failingWf = await h.workflows.api.create({
      name: 'Failing Pipeline',
      code: 'throw new Error("Upstream auth failed with token ghp_1234567890abcdefghijklmnop1234567890");',
      enabled: true,
    })
    const failedRun = await h.workflows.api.run(failingWf.id, { repoSlug: 'danyo/opengit', issue: { number: 99 } })
    await h.pumpAll()
    const failedJobRecord = h.jobs
      .list({ kinds: [WORKFLOW_ADVANCE_JOB_KIND] })
      .find((j) => j.mutexKey === `workflow.run:${failedRun.id}`)!
    const failedSummary = h.jobs
      .listSummaries({ includeInternal: true })
      .find((s) => s.id === failedJobRecord.id)!

    expect(failedJobRecord.state).toBe('done')
    expect(failedJobRecord.attempts).toBe(1)
    expect(failedJobRecord.result).toMatchObject({ status: 'failed' })
    expect(String((failedJobRecord.result as { error?: string }).error)).not.toContain('ghp_1234567890')
    expect(failedSummary.resultSummary).toMatch(/^Workflow failed: Upstream auth failed/)
    expect(failedSummary.resultSummary).not.toContain('ghp_1234567890')
    expect(failedSummary.resultTone).toBe('warning')
    expect(failedSummary.target).toBe(`Failing Pipeline · danyo/opengit#99 · ${shortWorkflowRunSuffix(failedRun.id)}`)

    // 4. Waiting workflow slice produces readable "Waiting to resume" outcome.
    const sleepingWf = await h.workflows.api.create({
      name: 'Sleepy Workflow',
      code: 'await ctx.sleep(60_000); return { ok: true };',
      enabled: true,
    })
    const sleepRun = await h.workflows.api.run(sleepingWf.id, {})
    await h.pumpAll()
    const sleepSummary = h.jobs
      .listSummaries({ includeInternal: true })
      .find((s) => s.mutexKey === `workflow.run:${sleepRun.id}`)!
    expect(sleepSummary.resultSummary).toBe('Waiting to resume')
    expect(sleepSummary.resultTone).toBe('default')

    // 5. Legacy workflow.advance rows without enriched metadata:
    //    - resolvable runId in DB recovers workflow name & failed run error
    //    - unresolvable runId falls back cleanly to "Workflow run · …<tail8>"
    const legacyMissingId = '01a2b182-1234-7000-8000-0000c62c7f57'
    h.dbHandle.rawDb
      .prepare(`
        INSERT INTO jobs (
          id, kind, payload, unique_key, scheduler_key, mutex_key,
          state, priority, attempts, max_attempts, run_at,
          started_at, finished_at, last_error, result,
          lease_until, claimed_by, created_at, updated_at
        ) VALUES (?, ?, ?, NULL, NULL, NULL, 'done', 0, 1, 3, 1, 1, 2, NULL, ?, NULL, NULL, 1, 2)
      `)
      .run(
        'legacy-job-resolvable',
        WORKFLOW_ADVANCE_JOB_KIND,
        JSON.stringify({ runId: failedRun.id }),
        JSON.stringify({ status: 'failed' }),
      )
    h.dbHandle.rawDb
      .prepare(`
        INSERT INTO jobs (
          id, kind, payload, unique_key, scheduler_key, mutex_key,
          state, priority, attempts, max_attempts, run_at,
          started_at, finished_at, last_error, result,
          lease_until, claimed_by, created_at, updated_at
        ) VALUES (?, ?, ?, NULL, NULL, NULL, 'done', 0, 1, 3, 1, 1, 2, NULL, ?, NULL, NULL, 1, 2)
      `)
      .run(
        'legacy-job-missing',
        WORKFLOW_ADVANCE_JOB_KIND,
        JSON.stringify({ runId: legacyMissingId }),
        JSON.stringify({ status: 'failed' }),
      )

    const legacyResolvable = h.jobs.listSummaries({ includeInternal: true }).find((s) => s.id === 'legacy-job-resolvable')!
    expect(legacyResolvable.target).toBe(`Failing Pipeline · danyo/opengit#99 · ${shortWorkflowRunSuffix(failedRun.id)}`)
    expect(legacyResolvable.resultSummary).toMatch(/^Workflow failed: Upstream auth failed/)
    expect(legacyResolvable.resultTone).toBe('warning')

    const legacyMissing = h.jobs.listSummaries({ includeInternal: true }).find((s) => s.id === 'legacy-job-missing')!
    expect(legacyMissing.target).toBe('Workflow run · …c62c7f57')
    expect(legacyMissing.resultSummary).toBe('Workflow failed')
    expect(legacyMissing.resultTone).toBe('warning')

    // 6. Direct formatter checks for skipped / terminal statuses.
    expect(formatWorkflowAdvanceResult({ status: 'paused', skipped: true })).toBe('Skipped (workflow paused)')
    expect(formatWorkflowAdvanceResult({ status: 'missing', skipped: true })).toBe('Skipped (run not found)')
    expect(formatWorkflowAdvanceResult({ status: 'succeeded' })).toBe('Workflow succeeded')
    expect(formatWorkflowAdvanceTarget({ runId: legacyMissingId })).toBe('Workflow run · …c62c7f57')
  })

  it('attributes workflow.advance createdBy by precedence (trigger.actorBotId > runAsBotId > bot author > user > system) and resolves legacy rows', async () => {
    const h = await createTestHarness({
      resolveBotContext: (botId) =>
        botId === 'bot-1' ? { botId: 'bot-1', botName: 'Helper Bot', homeDir: '/tmp/bot-1' } : null,
    })

    const names: Record<string, string> = {
      'bot-actor': 'Actor Bot',
      'bot-runas': 'RunAs Bot',
      'bot-author': 'Author Bot',
    }
    const resolveName = (id: string) => names[id] ?? null

    // 1. trigger.actorBotId beats runAsBotId and author_bot_id
    expect(
      resolveWorkflowAdvanceCreatedBy(
        { trigger: { kind: 'bot', actorBotId: 'bot-actor' }, runAsBotId: 'bot-runas' },
        { authorKind: 'bot', authorBotId: 'bot-author' },
        resolveName,
      ),
    ).toEqual({ kind: 'bot', botId: 'bot-actor', botName: 'Actor Bot' })

    // 2. runAsBotId beats author_bot_id and manual trigger
    expect(
      resolveWorkflowAdvanceCreatedBy(
        { trigger: { kind: 'manual' }, runAsBotId: 'bot-runas' },
        { authorKind: 'bot', authorBotId: 'bot-author' },
        resolveName,
      ),
    ).toEqual({ kind: 'bot', botId: 'bot-runas', botName: 'RunAs Bot' })

    // 3. bot workflow author beats manual trigger when actorBotId & runAsBotId absent
    expect(
      resolveWorkflowAdvanceCreatedBy(
        { trigger: { kind: 'manual' }, runAsBotId: null },
        { authorKind: 'bot', authorBotId: 'bot-author' },
        resolveName,
      ),
    ).toEqual({ kind: 'bot', botId: 'bot-author', botName: 'Author Bot' })

    // 4. manual / action / rerun triggers without bot attribution -> user
    for (const kind of ['manual', 'action', 'rerun'] as const) {
      expect(
        resolveWorkflowAdvanceCreatedBy(
          { trigger: { kind }, runAsBotId: null },
          { authorKind: 'user', authorBotId: null },
          resolveName,
        ),
      ).toEqual({ kind: 'user' })
    }

    // 5. Fallback when no bot or manual/action/rerun trigger -> system
    expect(
      resolveWorkflowAdvanceCreatedBy(
        { trigger: { kind: 'bot' }, runAsBotId: null },
        { authorKind: 'system', authorBotId: null },
        resolveName,
      ),
    ).toEqual({ kind: 'system' })

    // End-to-end persisted workflow.advance createdBy checks through WorkflowsService + JobsService.
    const userWf = await h.workflows.api.create({
      name: 'User Workflow',
      code: 'return { ok: true };',
      enabled: true,
      authorKind: 'user',
    })
    const manualRun = await h.workflows.api.run(userWf.id, {})
    const botTriggeredRun = await h.workflows.api.run(userWf.id, {}, {
      trigger: { kind: 'bot', actorBotId: 'bot-1' },
    })

    const botAuthoredWf = await h.workflows.api.create({
      name: 'Bot Authored Workflow',
      description: 'Authored by bot-1 for createdBy attribution test',
      code: 'return { ok: true };',
      enabled: true,
      authorKind: 'bot',
      authorBotId: 'bot-1',
    })
    const botAuthorRun = await h.workflows.api.run(botAuthoredWf.id, {}, { trigger: { kind: 'manual' } })

    const runAsWf = await h.workflows.api.create({
      name: 'RunAs Workflow',
      code: 'return { ok: true };',
      enabled: true,
      authorKind: 'user',
      runAsBotId: 'bot-1',
    })
    const runAsRun = await h.workflows.api.run(runAsWf.id, {}, { trigger: { kind: 'manual' } })

    await h.pumpAll()

    const summaries = h.jobs.listSummaries({ includeInternal: true })
    const byRunId = (runId: string) => summaries.find((s) => s.mutexKey === `workflow.run:${runId}`)!

    expect(byRunId(manualRun.id).createdBy).toEqual({ kind: 'user' })
    expect(byRunId(botTriggeredRun.id).createdBy).toEqual({ kind: 'bot', botId: 'bot-1', botName: 'Helper Bot' })
    expect(byRunId(botAuthorRun.id).createdBy).toEqual({ kind: 'bot', botId: 'bot-1', botName: 'Helper Bot' })
    expect(byRunId(runAsRun.id).createdBy).toEqual({ kind: 'bot', botId: 'bot-1', botName: 'Helper Bot' })

    // Legacy workflow.advance row (NULL created_by_* columns) derives createdBy from workflow_runs/workflows.
    h.dbHandle.rawDb
      .prepare(`
        INSERT INTO jobs (
          id, kind, payload, state, priority, attempts, max_attempts, run_at,
          created_by_kind, created_by_bot_id, created_by_name, created_at, updated_at
        ) VALUES ('legacy-wf-bot', ?, ?, 'done', 0, 1, 3, 1, NULL, NULL, NULL, 1, 2)
      `)
      .run(WORKFLOW_ADVANCE_JOB_KIND, JSON.stringify({ runId: botTriggeredRun.id }))

    h.dbHandle.rawDb
      .prepare(`
        INSERT INTO jobs (
          id, kind, payload, state, priority, attempts, max_attempts, run_at,
          created_by_kind, created_by_bot_id, created_by_name, created_at, updated_at
        ) VALUES ('legacy-wf-user', ?, ?, 'done', 0, 1, 3, 1, NULL, NULL, NULL, 1, 2)
      `)
      .run(WORKFLOW_ADVANCE_JOB_KIND, JSON.stringify({ runId: manualRun.id }))

    expect(h.jobs.getSummary('legacy-wf-bot')?.createdBy).toEqual({
      kind: 'bot',
      botId: 'bot-1',
      botName: 'Helper Bot',
    })
    expect(h.jobs.getSummary('legacy-wf-user')?.createdBy).toEqual({ kind: 'user' })
  })
})

describe('Bot-owned workflows: migration v10, ownership invariants, bot deletion, and scoped bot tools', () => {
  it('migrates v9 opengit.sqlite to v10 preserving system/workspace workflows and backfilling bot-authored ownership', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'v9-workflows.sqlite')
    const raw = openSqliteConnection(dbPath)
    migrateDatabase(raw, {
      name: 'opengit',
      migrations: OPENGIT_MIGRATIONS.filter((m) => m.version <= 9),
      maxKnownVersion: 9,
    })

    // Seed v9 workflows: system, legacy workspace user (with run_as_bot_id), and bot-authored
    raw.exec(`
      INSERT INTO workflows (id, name, description, enabled, author_kind, author_bot_id, run_as_bot_id, current_revision, created_at, updated_at)
      VALUES
        ('sys-1', 'System Flow', 'Built-in', 1, 'system', NULL, NULL, 1, 100, 100),
        ('ws-1', 'Legacy Workspace', 'Workspace flow', 1, 'user', NULL, 'bot-legacy', 1, 101, 101),
        ('bot-wf-1', 'Bot Authored', 'Created by bot', 0, 'bot', 'bot-alpha', NULL, 1, 102, 102);
      INSERT INTO workflow_revisions (workflow_id, revision, code, permissions, created_at)
      VALUES
        ('sys-1', 1, 'return 1;', '[]', 100),
        ('ws-1', 1, 'return 2;', '[]', 101),
        ('bot-wf-1', 1, 'return 3;', '["opengit-read:*"]', 102);
    `)
    raw.close()

    const upgraded = openOpengitDb(dbPath)
    closeables.push(() => upgraded.close())
    expect(upgraded.getSchemaVersion()).toBe(OPENGIT_SCHEMA_VERSION)

    const rows = upgraded.rawDb
      .prepare('SELECT id, author_kind, author_bot_id, owner_bot_id, run_as_bot_id FROM workflows ORDER BY id ASC')
      .all() as Array<Record<string, unknown>>
    const byId = new Map(rows.map((r) => [String(r.id), r]))

    expect(byId.get('sys-1')?.owner_bot_id).toBeNull()
    expect(byId.get('sys-1')?.run_as_bot_id).toBeNull()

    expect(byId.get('ws-1')?.owner_bot_id).toBeNull()
    expect(byId.get('ws-1')?.run_as_bot_id).toBe('bot-legacy')

    expect(byId.get('bot-wf-1')?.owner_bot_id).toBe('bot-alpha')
    expect(byId.get('bot-wf-1')?.run_as_bot_id).toBe('bot-alpha')
  })

  it('enforces ownerBotId/runAsBotId invariants, non-empty name/description for owned workflows, and ownerBotName fallback', async () => {
    const knownBots = new Map<string, { botId: string; botName: string; homeDir: string }>([
      ['bot-a', { botId: 'bot-a', botName: 'Alpha Bot', homeDir: '/tmp/a' }],
      ['bot-b', { botId: 'bot-b', botName: 'Beta Bot', homeDir: '/tmp/b' }],
    ])
    const h = await createTestHarness({
      resolveBotContext: (id) => knownBots.get(id) ?? null,
    })

    // Legacy workspace user workflow allows empty description and optional runAsBotId
    const wsWf = await h.workflows.api.create({
      name: 'Workspace Helper',
      code: 'return { ok: true };',
      runAsBotId: 'bot-a',
    })
    expect(wsWf.ownerBotId).toBeNull()
    expect(wsWf.ownerBotName).toBeNull()
    expect(wsWf.runAsBotId).toBe('bot-a')

    // Bot-owned workflow requires non-empty description
    await expect(
      h.workflows.api.create({
        name: 'Missing Desc',
        description: '   ',
        code: 'return 1;',
        ownerBotId: 'bot-a',
      }),
    ).rejects.toThrow(/non-empty description/i)

    // Bot-owned workflow rejects mismatched runAsBotId
    await expect(
      h.workflows.api.create({
        name: 'Mismatched RunAs',
        description: 'Has description',
        code: 'return 1;',
        ownerBotId: 'bot-a',
        runAsBotId: 'bot-b',
      }),
    ).rejects.toThrow(/cannot differ from ownerBotId/i)

    // Creating owned workflow auto-syncs runAsBotId = ownerBotId and resolves ownerBotName
    const owned = await h.workflows.api.create({
      name: 'Owned Flow',
      description: 'Summarizes daily PRs',
      code: 'return { ok: true };',
      ownerBotId: 'bot-a',
    })
    expect(owned.ownerBotId).toBe('bot-a')
    expect(owned.ownerBotName).toBe('Alpha Bot')
    expect(owned.runAsBotId).toBe('bot-a')
    expect(h.workflows.countByOwner('bot-a')).toBe(1)

    // Cannot update owned workflow with mismatched runAsBotId or blank description
    await expect(h.workflows.api.update(owned.id, { runAsBotId: 'bot-b' })).rejects.toThrow(/cannot differ/i)
    await expect(h.workflows.api.update(owned.id, { description: '   ' })).rejects.toThrow(/non-empty description/i)
    await expect(h.workflows.api.run(owned.id, {}, { runAsBotId: 'bot-b' })).rejects.toThrow(/cannot differ/i)

    // Reassigning owner syncs runAsBotId to new owner
    const reassigned = await h.workflows.api.update(owned.id, { ownerBotId: 'bot-b' })
    expect(reassigned.ownerBotId).toBe('bot-b')
    expect(reassigned.ownerBotName).toBe('Beta Bot')
    expect(reassigned.runAsBotId).toBe('bot-b')

    // Deleted/missing bot falls back cleanly for ownerBotName
    knownBots.delete('bot-b')
    const withFallback = await h.workflows.api.get(owned.id)
    expect(withFallback?.ownerBotId).toBe('bot-b')
    expect(withFallback?.ownerBotName).toBe('Deleted bot')

    // Clearing owner clears locked runAsBotId
    const unowned = await h.workflows.api.update(owned.id, { ownerBotId: null })
    expect(unowned.ownerBotId).toBeNull()
    expect(unowned.ownerBotName).toBeNull()
    expect(unowned.runAsBotId).toBeNull()
  })

  it('preserves and disables owned workflows on bot deletion and blocks linked actions until re-enabled', async () => {
    const h = await createTestHarness({
      resolveBotContext: (id) => (id === 'bot-a' ? { botId: 'bot-a', botName: 'Alpha', homeDir: '/tmp/a' } : null),
    })

    const wf = await h.workflows.api.create({
      name: 'Issue Triage Flow',
      description: 'Triages newly opened issues',
      code: 'return { triaged: true };',
      ownerBotId: 'bot-a',
      enabled: true,
    })
    const action = await h.workflows.api.createAction({
      name: 'Run Triage',
      placement: 'issue.context-menu',
      workflowId: wf.id,
      enabled: true,
    })
    const run = await h.workflows.api.run(wf.id, { issue: 1 })
    await h.pumpAll()
    expect((await h.workflows.api.getRun(run.id))?.run.status).toBe('succeeded')

    // Delete owning bot -> clears owner_bot_id & run_as_bot_id, disables workflow, preserves code/runs/actions
    const changed = h.workflows.onBotDeleted('bot-a')
    expect(changed).toBe(1)

    const preserved = await h.workflows.api.get(wf.id)
    expect(preserved).not.toBeNull()
    expect(preserved?.ownerBotId).toBeNull()
    expect(preserved?.runAsBotId).toBeNull()
    expect(preserved?.enabled).toBe(false)
    expect(preserved?.code).toBe('return { triaged: true };')

    // Run history and linked action are preserved
    expect((await h.workflows.api.listRuns({ workflowId: wf.id })).length).toBe(1)
    expect((await h.workflows.api.listActions()).some((a) => a.id === action.id)).toBe(true)

    // Linked action must not invoke while workflow is disabled
    await expect(h.workflows.api.invokeAction(action.id, {})).rejects.toThrow(/disabled/i)

    // User can re-enable later and invoke action again
    await h.workflows.api.update(wf.id, { enabled: true })
    const invoked = await h.workflows.api.invokeAction(action.id, {})
    expect(invoked.workflowId).toBe(wf.id)
  })

  it('enforces bot tool ownership scoping, discovery filters, delete_workflow guards, run inspection bounds, bounded wait, and bot audit', async () => {
    const h = await createTestHarness({
      systemWorkflows: [createAssignIssueToAgentSeed()],
      resolveBotContext: (id) =>
        id === 'bot-a'
          ? { botId: 'bot-a', botName: 'Alpha', homeDir: '/tmp/a' }
          : id === 'bot-b'
            ? { botId: 'bot-b', botName: 'Beta', homeDir: '/tmp/b' }
            : null,
    })
    registerWorkflowBotTools(h.catalog, { getService: () => h.workflows })

    const makeCtx = (botId: string, botName: string) => ({
      botId,
      botName,
      actor: { kind: 'bot' as const, botId, botName },
      profileIdentity: { profileId: 'default', profileName: 'Default', authorName: 'Test', email: 'test@example.com' },
      emit: () => undefined,
    })
    const ctxA = makeCtx('bot-a', 'Alpha')
    const ctxB = makeCtx('bot-b', 'Beta')

    // Create a legacy workspace workflow assigned to runAsBotId = bot-a
    const legacyWf = await h.workflows.api.create({
      name: 'Legacy Assigned Flow',
      description: 'Workspace workflow running as Alpha',
      code: 'return { from: "legacy" };',
      runAsBotId: 'bot-a',
      enabled: true,
    })

    // Bot A creates an owned workflow
    const auditEntries: Array<{ botId?: string; toolName: string; ok: boolean }> = []
    const recordAudit = (entry: { botId?: string; toolName: string; ok: boolean }) => auditEntries.push(entry)
    const createA = await h.catalog.executeTool(
      'create_workflow',
      {
        name: 'Alpha Reporter',
        description: 'Generates release notes summary',
        code: 'const s = await ctx.step("prep", () => ({ big: "x".repeat(5000), ok: true })); return s;',
        permissions: ['opengit-read:*'],
      },
      ctxA,
      { recordAudit },
    )
    expect(createA.isError).toBeFalsy()
    const wfA = (createA.details as { workflow: { id: string; ownerBotId: string; runAsBotId: string; enabled: boolean } }).workflow
    expect(wfA.ownerBotId).toBe('bot-a')
    expect(wfA.runAsBotId).toBe('bot-a')
    expect(wfA.enabled).toBe(false)
    expect(auditEntries.some((e) => e.toolName === 'create_workflow' && e.botId === 'bot-a' && e.ok)).toBe(true)

    // Bot A cannot set mismatched runAsBotId
    const badRunAs = await h.catalog.executeTool(
      'create_workflow',
      { name: 'Spoof', description: 'Try spoof', code: 'return 1;', runAsBotId: 'bot-b' },
      ctxA,
    )
    expect(badRunAs.isError).toBe(true)

    // Bot B creates its own workflow
    const createB = await h.catalog.executeTool(
      'create_workflow',
      {
        name: 'Beta Cleaner',
        description: 'Cleans stale branches',
        code: 'return { cleaned: true };',
      },
      ctxB,
    )
    expect(createB.isError).toBeFalsy()
    const wfB = (createB.details as { workflow: { id: string } }).workflow

    // list_workflows scoping & filters:
    // Bot A sees wfA + legacyWf (NOT wfB, NOT system workflow)
    const listAllA = await h.catalog.executeTool('list_workflows', {}, ctxA)
    expect(listAllA.isError).toBeFalsy()
    const listAIds = ((listAllA.details as { workflows: Array<{ id: string }> }).workflows).map((w) => w.id)
    expect(listAIds).toContain(wfA.id)
    expect(listAIds).toContain(legacyWf.id)
    expect(listAIds).not.toContain(wfB.id)
    expect(listAIds).not.toContain(SYSTEM_ASSIGN_WORKFLOW_ID)
    expect(listAllA.text).toContain('Generates release notes summary')
    expect(listAllA.text).toContain('Alpha')

    // mineOnly excludes legacy unowned workflow
    const listMineA = await h.catalog.executeTool('list_workflows', { mineOnly: true }, ctxA)
    expect(((listMineA.details as { workflows: Array<{ id: string }> }).workflows).map((w) => w.id)).toEqual([wfA.id])

    // query matches description
    const listQueryA = await h.catalog.executeTool('list_workflows', { query: 'release notes' }, ctxA)
    expect(((listQueryA.details as { workflows: Array<{ id: string }> }).workflows).map((w) => w.id)).toEqual([wfA.id])

    // enabled filter
    const listEnabledA = await h.catalog.executeTool('list_workflows', { enabled: true }, ctxA)
    expect(((listEnabledA.details as { workflows: Array<{ id: string }> }).workflows).map((w) => w.id)).toEqual([legacyWf.id])

    // Filtering by another bot's ownerBotId is rejected
    const crossOwnerList = await h.catalog.executeTool('list_workflows', { ownerBotId: 'bot-b' }, ctxA)
    expect(crossOwnerList.isError).toBe(true)

    // Cross-bot get_workflow, update_workflow, run_workflow, create_workflow_action, delete_workflow are all rejected
    expect((await h.catalog.executeTool('get_workflow', { id: wfB.id }, ctxA)).isError).toBe(true)
    expect((await h.catalog.executeTool('update_workflow', { id: wfB.id, description: 'Hacked' }, ctxA)).isError).toBe(true)
    expect((await h.catalog.executeTool('run_workflow', { workflowId: wfB.id }, ctxA)).isError).toBe(true)
    expect(
      (await h.catalog.executeTool('create_workflow_action', { name: 'Act', placement: 'issue.context-menu', workflowId: wfB.id }, ctxA))
        .isError,
    ).toBe(true)
    expect((await h.catalog.executeTool('delete_workflow', { id: wfB.id }, ctxA)).isError).toBe(true)
    expect((await h.catalog.executeTool('delete_workflow', { id: SYSTEM_ASSIGN_WORKFLOW_ID }, ctxA)).isError).toBe(true)
    expect((await h.catalog.executeTool('delete_workflow', { id: legacyWf.id }, ctxA)).isError).toBe(true)

    // Bot A update resets enabled to false and rejects blank description
    await h.workflows.api.update(wfA.id, { enabled: true })
    expect((await h.catalog.executeTool('update_workflow', { id: wfA.id, description: '   ' }, ctxA)).isError).toBe(true)
    const updA = await h.catalog.executeTool(
      'update_workflow',
      { id: wfA.id, description: 'Updated release notes summary' },
      ctxA,
    )
    expect(updA.isError).toBeFalsy()
    expect((updA.details as { workflow: { enabled: boolean; ownerBotId: string } }).workflow.enabled).toBe(false)
    expect((updA.details as { workflow: { ownerBotId: string } }).workflow.ownerBotId).toBe('bot-a')

    // Run & inspect via list_durable_workflow_runs / get_workflow_run (including output bounds & cross-bot denial)
    const runA = await h.catalog.executeTool('run_workflow', { workflowId: wfA.id }, ctxA, { recordAudit })
    expect(runA.isError).toBeFalsy()
    const runAId = (runA.details as { run: { id: string } }).run.id
    await h.pumpAll()

    const listRunsA = await h.catalog.executeTool('list_durable_workflow_runs', { workflowId: wfA.id }, ctxA)
    expect(listRunsA.isError).toBeFalsy()
    expect((listRunsA.details as { count: number }).count).toBe(1)

    const listRunsCross = await h.catalog.executeTool('list_durable_workflow_runs', { workflowId: wfA.id }, ctxB)
    expect(listRunsCross.isError).toBe(true)

    const getRunA = await h.catalog.executeTool('get_workflow_run', { runId: runAId }, ctxA)
    expect(getRunA.isError).toBeFalsy()
    const runADetails = getRunA.details as { steps: Array<{ resultTruncated?: boolean }>; run: { status: string } }
    expect(runADetails.run.status).toBe('succeeded')
    expect(runADetails.steps[0]?.resultTruncated).toBe(true)

    // Cross-bot get_workflow_run & cancel_workflow_run denied
    expect((await h.catalog.executeTool('get_workflow_run', { runId: runAId }, ctxB)).isError).toBe(true)
    expect((await h.catalog.executeTool('cancel_workflow_run', { runId: runAId }, ctxB)).isError).toBe(true)

    // Bounded wait: sleeping workflow settles cleanly as `waiting` without hanging; queued unpumped run returns `timedOut: true`
    const waitWfRes = await h.catalog.executeTool(
      'create_workflow',
      {
        name: 'Sleeper Draft',
        description: 'Sleeps before finishing',
        code: 'await ctx.sleep(60000); return { done: true };',
      },
      ctxA,
    )
    const waitWfId = (waitWfRes.details as { workflow: { id: string } }).workflow.id
    const timedOutRun = await h.catalog.executeTool(
      'run_workflow',
      { workflowId: waitWfId, wait: true, timeoutMs: 80 },
      ctxA,
    )
    expect(timedOutRun.isError).toBeFalsy()
    expect((timedOutRun.details as { timedOut?: boolean }).timedOut).toBe(true)
    const sleepingRunId = (timedOutRun.details as { run: { id: string } }).run.id

    // Pump so it reaches `waiting`, then wait_for_workflow_run settles immediately as `waiting`
    await h.pumpAll()
    const waitedRes = await h.catalog.executeTool(
      'wait_for_workflow_run',
      { runId: sleepingRunId, timeoutMs: 500 },
      ctxA,
    )
    expect(waitedRes.isError).toBeFalsy()
    expect((waitedRes.details as { timedOut?: boolean; run: { status: string } }).timedOut).toBe(false)
    expect((waitedRes.details as { run: { status: string } }).run.status).toBe('waiting')

    // Bot A cancels its own waiting run and deletes its own workflow
    const cancelOwn = await h.catalog.executeTool('cancel_workflow_run', { runId: sleepingRunId }, ctxA, { recordAudit })
    expect(cancelOwn.isError).toBeFalsy()
    const delOwn = await h.catalog.executeTool('delete_workflow', { id: waitWfId }, ctxA, { recordAudit })
    expect(delOwn.isError).toBeFalsy()
    expect(await h.workflows.api.get(waitWfId)).toBeNull()
    expect(auditEntries.some((e) => e.toolName === 'delete_workflow' && e.botId === 'bot-a' && e.ok)).toBe(true)
    expect(auditEntries.some((e) => e.toolName === 'cancel_workflow_run' && e.botId === 'bot-a' && e.ok)).toBe(true)
  })
})
