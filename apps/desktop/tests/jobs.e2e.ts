import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { generateUuidV7 } from '../src/shared/uuid'
import { OPENGIT_SCHEMA_VERSION } from '../src/main/db/opengitDb'
import { getUserVersion, openSqliteConnection } from '../src/main/db/sqlite'
import { launchApp, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

interface TestJobLogEntry {
  id: string
  kind: string
  attempt: number
  status: string
  summary?: string
  at: number
}

async function readJobLog(filePath: string): Promise<TestJobLogEntry[]> {
  const raw = await fs.readFile(filePath, 'utf8').catch(() => '')
  return raw
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as TestJobLogEntry)
}

async function openBackgroundJobsView(launched: LaunchedApp): Promise<void> {
  await launched.electron.evaluate(({ BrowserWindow, Menu }) => {
    const viewMenu = Menu.getApplicationMenu()!.getMenuItemById('view')!
    const item = viewMenu.submenu!.items.find((entry) => entry.label === 'Background jobs')!
    const win = BrowserWindow.getAllWindows()[0]
    item.click(undefined as never, win, win.webContents)
  })
  await launched.page.getByTestId('jobs-view').waitFor()
}

describe('background jobs service and Background jobs view E2E', () => {
  test('lists running, queued, and recent jobs in Background jobs view and supports filtering, cancelling, and retrying live', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-jobs-ui-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
    const dbPath = path.join(userDataDir, 'opengit.sqlite')
    const jobLogPath = path.join(userDataDir, 'jobs-ui.jsonl')

    // Launch 1: initialize profile DB at latest schema and verify empty state in Background jobs view.
    app = await launchApp({ userDataDir })
    await app.page.getByTestId('welcome-view').waitFor()
    await waitFor(() => existsSync(dbPath), (ok) => ok, 'opengit.sqlite to exist')

    await openBackgroundJobsView(app)
    await app.page.getByText('No background jobs yet').waitFor()
    await app.close()
    app = null

    // Seed jobs while stopped:
    // 1. Long-running job holding mutex `bot:alpha`
    // 2. Queued job waiting on mutex `bot:alpha`
    // 3. Scheduled future queued job
    // 4. Failed terminal job (retriable -> succeeds on retry!)
    const now = Date.now()
    const runningId = generateUuidV7(now - 400)
    const waitingMutexId = generateUuidV7(now - 300)
    const scheduledId = generateUuidV7(now - 200)
    const failedId = generateUuidV7(now - 100)

    const seed = openSqliteConnection(dbPath)
    try {
      expect(getUserVersion(seed)).toBe(OPENGIT_SCHEMA_VERSION)
      const insert = seed.prepare(`
        INSERT INTO jobs (
          id, kind, payload, unique_key, scheduler_key, mutex_key,
          state, priority, attempts, max_attempts, run_at,
          started_at, finished_at, last_error, result,
          lease_until, claimed_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      insert.run(
        runningId,
        'test.work',
        JSON.stringify({ botName: 'Ops Bot', filename: 'report.pdf', holdMs: 60_000 }),
        null,
        null,
        'bot:alpha',
        'queued',
        10,
        0,
        3,
        now - 400,
        null,
        null,
        null,
        null,
        null,
        null,
        now - 400,
        now - 400,
      )
      insert.run(
        waitingMutexId,
        'test.work',
        JSON.stringify({ botName: 'Ops Bot', filename: 'notes.md', holdMs: 60_000 }),
        null,
        null,
        'bot:alpha',
        'queued',
        5,
        0,
        3,
        now - 300,
        null,
        null,
        null,
        null,
        null,
        null,
        now - 300,
        now - 300,
      )
      insert.run(
        scheduledId,
        'test.work',
        JSON.stringify({ target: 'Nightly cleanup', summary: 'Cleaned' }),
        null,
        'cleanup:nightly',
        null,
        'queued',
        0,
        0,
        3,
        now + 60 * 60 * 1000,
        null,
        null,
        null,
        null,
        null,
        null,
        now - 200,
        now - 200,
      )
      insert.run(
        failedId,
        'test.work',
        JSON.stringify({ botName: 'Docs Bot', filename: 'guide.txt', summary: 'Retried ok' }),
        'unique:failed-guide',
        null,
        null,
        'failed',
        0,
        3,
        3,
        now - 100,
        now - 95,
        now - 90,
        'Error: transient failure',
        null,
        null,
        null,
        now - 100,
        now - 90,
      )
      seed.exec('PRAGMA wal_checkpoint(TRUNCATE);')
    } finally {
      seed.close()
    }

    // Launch 2 with test job fixture registered.
    app = await launchApp({
      userDataDir,
      env: {
        OPENGIT_TEST_JOBS_LOG: jobLogPath,
      },
    })
    await app.page.getByTestId('welcome-view').waitFor()
    await openBackgroundJobsView(app)

    const { page } = app

    // Verify all 3 sections render with expected rows and waiting reasons.
    const runningRow = page.locator(`[data-testid="job-row"][data-job-id="${runningId}"]`)
    const waitingRow = page.locator(`[data-testid="job-row"][data-job-id="${waitingMutexId}"]`)
    const scheduledRow = page.locator(`[data-testid="job-row"][data-job-id="${scheduledId}"]`)
    const failedRow = page.locator(`[data-testid="job-row"][data-job-id="${failedId}"]`)

    await expect.poll(() => runningRow.getAttribute('data-job-state')).toBe('running')
    await expect.poll(() => runningRow.getByTestId('job-target').textContent()).toBe('Ops Bot · report.pdf')

    await expect.poll(() => waitingRow.getAttribute('data-job-state')).toBe('queued')
    await expect.poll(() => waitingRow.getByTestId('job-waiting').textContent()).toContain('waiting on bot:alpha')

    await expect.poll(() => scheduledRow.getAttribute('data-job-state')).toBe('queued')
    await expect.poll(() => scheduledRow.getByTestId('job-waiting').textContent()).toContain('scheduled for')

    await expect.poll(() => failedRow.getAttribute('data-job-state')).toBe('failed')
    await expect.poll(() => failedRow.getByTestId('job-error').textContent()).toContain('transient failure')

    // Filter chips narrow visible sections.
    await page.getByTestId('jobs-filter-failed').click()
    await expect.poll(() => failedRow.isVisible()).toBe(true)
    await expect.poll(() => runningRow.count()).toBe(0)
    await expect.poll(() => scheduledRow.count()).toBe(0)

    await page.getByTestId('jobs-filter-running').click()
    await expect.poll(() => runningRow.isVisible()).toBe(true)
    await expect.poll(() => failedRow.count()).toBe(0)

    await page.getByTestId('jobs-filter-all').click()

    // Cancel the queued scheduled job -> transitions live to cancelled in Recent section.
    await scheduledRow.getByTestId('job-cancel').click()
    await expect.poll(() => scheduledRow.getAttribute('data-job-state')).toBe('cancelled')

    // Cancel the queued mutex-waiting job first so cancelling runningId does not start it, then cancel runningId.
    await waitingRow.getByTestId('job-cancel').click()
    await expect.poll(() => waitingRow.getAttribute('data-job-state')).toBe('cancelled')

    await runningRow.getByTestId('job-cancel').click()
    await expect.poll(() => runningRow.getAttribute('data-job-state')).toBe('cancelled')

    // Retry the failed job -> transitions live through queued/running to done!
    await failedRow.getByTestId('job-retry').click()
    await expect.poll(() => failedRow.getAttribute('data-job-state')).toBe('done')
    await expect.poll(() => failedRow.getByTestId('job-result').textContent()).toContain('Retried ok')
    await expect.poll(() => failedRow.getByTestId('job-attempts').textContent()).toBe('Attempt 1/3')
  })

  test('survives restart: recovers interrupted running jobs, preserves queued jobs, and requeues in-flight jobs on graceful shutdown', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-jobs-restart-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
    const dbPath = path.join(userDataDir, 'opengit.sqlite')
    const jobLogPath = path.join(userDataDir, 'jobs-restart.jsonl')

    // Launch 1: initialize schema v4.
    app = await launchApp({ userDataDir })
    await app.page.getByTestId('welcome-view').waitFor()
    await waitFor(() => existsSync(dbPath), (ok) => ok, 'opengit.sqlite to exist')
    await app.close()
    app = null

    // Seed crash-recovery scenario:
    // 1. Orphaned `running` job with attempts=1 < max_attempts=3 -> recovered & completed on Launch 2
    // 2. Persisted `queued` job with attempts=0 -> survives restart & completed on Launch 2
    // 3. Orphaned `running` job already at attempts=3 === max_attempts=3 -> failed ("Interrupted") + activity log error
    const now = Date.now()
    const recoveredId = generateUuidV7(now - 300)
    const survivedId = generateUuidV7(now - 200)
    const exhaustedId = generateUuidV7(now - 100)

    const seed = openSqliteConnection(dbPath)
    try {
      const insert = seed.prepare(`
        INSERT INTO jobs (
          id, kind, payload, unique_key, scheduler_key, mutex_key,
          state, priority, attempts, max_attempts, run_at,
          started_at, finished_at, last_error, result,
          lease_until, claimed_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      insert.run(
        recoveredId,
        'test.work',
        JSON.stringify({ target: 'Recovered job', summary: 'Recovered ok' }),
        null,
        null,
        null,
        'running',
        10,
        1,
        3,
        now - 300,
        now - 290,
        null,
        null,
        null,
        now + 60_000,
        'dead-worker:1',
        now - 300,
        now - 290,
      )
      insert.run(
        survivedId,
        'test.work',
        JSON.stringify({ target: 'Survived queued job', summary: 'Survived ok' }),
        null,
        null,
        null,
        'queued',
        5,
        0,
        3,
        now - 200,
        null,
        null,
        null,
        null,
        null,
        null,
        now - 200,
        now - 200,
      )
      insert.run(
        exhaustedId,
        'test.work',
        JSON.stringify({ target: 'Exhausted job' }),
        null,
        null,
        null,
        'running',
        0,
        3,
        3,
        now - 100,
        now - 95,
        null,
        null,
        null,
        now + 60_000,
        'dead-worker:2',
        now - 100,
        now - 95,
      )
      seed.exec('PRAGMA wal_checkpoint(TRUNCATE);')
    } finally {
      seed.close()
    }

    // Launch 2: recovers orphaned running row, runs queued row, marks exhausted row failed.
    app = await launchApp({
      userDataDir,
      env: {
        OPENGIT_TEST_JOBS_LOG: jobLogPath,
      },
    })
    await app.page.getByTestId('welcome-view').waitFor()

    const entries = await waitFor(
      () => readJobLog(jobLogPath),
      (list) => list.filter((e) => e.status === 'done').length === 2,
      'recovered and survived jobs to finish after restart',
      15_000,
    )
    const doneById = new Map(entries.filter((e) => e.status === 'done').map((e) => [e.id, e]))
    expect(doneById.get(recoveredId)?.attempt).toBe(2)
    expect(doneById.get(survivedId)?.attempt).toBe(1)

    await openBackgroundJobsView(app)
    const exhaustedRow = app.page.locator(`[data-testid="job-row"][data-job-id="${exhaustedId}"]`)
    await expect.poll(() => exhaustedRow.getAttribute('data-job-state')).toBe('failed')
    await expect.poll(() => exhaustedRow.getByTestId('job-error').textContent()).toContain('Interrupted')

    const activityEntries = await app.page.evaluate(() =>
      window.opengit.invoke<Array<{ label: string; detail: string; ok: boolean }>>('app.activityLog', ['application']),
    )
    expect(activityEntries.ok).toBe(true)
    if (activityEntries.ok) {
      expect(
        activityEntries.value.some(
          (entry) => !entry.ok && entry.label.includes('Background job failed') && entry.detail.includes(exhaustedId),
        ),
      ).toBe(true)
    }

    await app.close()
    app = null

    // Seed a long-running job to verify graceful shutdown requeues it back to `queued` with attempts=1.
    const inFlightId = generateUuidV7(Date.now())
    const seedHold = openSqliteConnection(dbPath)
    try {
      const t = Date.now()
      seedHold
        .prepare(`
          INSERT INTO jobs (
            id, kind, payload, unique_key, scheduler_key, mutex_key,
            state, priority, attempts, max_attempts, run_at,
            started_at, finished_at, last_error, result,
            lease_until, claimed_by, created_at, updated_at
          ) VALUES (?, 'test.work', ?, NULL, NULL, NULL, 'queued', 0, 0, 3, ?, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?)
        `)
        .run(inFlightId, JSON.stringify({ target: 'Shutdown test', holdMs: 60_000 }), t, t, t)
      seedHold.exec('PRAGMA wal_checkpoint(TRUNCATE);')
    } finally {
      seedHold.close()
    }

    app = await launchApp({
      userDataDir,
      env: {
        OPENGIT_TEST_JOBS_LOG: jobLogPath,
      },
    })
    await app.page.getByTestId('welcome-view').waitFor()

    await waitFor(
      async () => {
        const res = await app!.page.evaluate(() =>
          window.opengit.invoke<Array<{ id: string; state: string }>>('jobs.list', []),
        )
        return res.ok ? res.value.find((j) => j.id === inFlightId)?.state ?? null : null
      },
      (state) => state === 'running',
      'in-flight job to start running before graceful shutdown',
      15_000,
    )

    await app.close()
    app = null

    const verify = openSqliteConnection(dbPath)
    try {
      const row = verify
        .prepare('SELECT state, attempts, claimed_by, lease_until FROM jobs WHERE id = ?')
        .get(inFlightId) as { state: string; attempts: number; claimed_by: string | null; lease_until: number | null }
      expect(row).toEqual({
        state: 'queued',
        attempts: 1,
        claimed_by: null,
        lease_until: null,
      })
    } finally {
      verify.close()
    }
  })

  test('hides internal workflow.advance jobs by default, reveals descriptive rows via toggle, respects live updates, and keeps user-facing jobs visible', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-jobs-internal-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
    const dbPath = path.join(userDataDir, 'opengit.sqlite')

    app = await launchApp({ userDataDir })
    const { page } = app
    await page.getByTestId('welcome-view').waitFor()
    await waitFor(() => existsSync(dbPath), (ok) => ok, 'opengit.sqlite to exist')

    // Create two durable workflows: one that succeeds and one that fails with a clear error message.
    const okWf = await page.evaluate(() =>
      window.opengit.invoke<{ id: string }>('workflows.create', [
        {
          name: 'Assign Issue Demo',
          description: 'Succeeds cleanly',
          code: 'return { done: true };',
          enabled: true,
        },
      ]),
    )
    expect(okWf.ok).toBe(true)
    const okWfId = okWf.ok ? okWf.value.id : ''

    const failWf = await page.evaluate(() =>
      window.opengit.invoke<{ id: string }>('workflows.create', [
        {
          name: 'Timeout Demo Workflow',
          description: 'Fails with explicit error',
          code: 'throw new Error("Workflow slice timed out after 30000ms");',
          enabled: true,
        },
      ]),
    )
    expect(failWf.ok).toBe(true)
    const failWfId = failWf.ok ? failWf.value.id : ''

    // Run both workflows with repoSlug + issue number context.
    const okRunRes = await page.evaluate(
      (workflowId) =>
        window.opengit.invoke<{ id: string }>('workflows.run', [
          workflowId,
          { repoSlug: 'danyo/opengit', provider: 'github', issue: { number: 115, title: 'Fix internal jobs' } },
        ]),
      okWfId,
    )
    expect(okRunRes.ok).toBe(true)
    const okRunId = okRunRes.ok ? okRunRes.value.id : ''

    const failRunRes = await page.evaluate(
      (workflowId) =>
        window.opengit.invoke<{ id: string }>('workflows.run', [
          workflowId,
          { repoSlug: 'danyo/opengit', provider: 'github', issue: { number: 141, title: 'Failure case' } },
        ]),
      failWfId,
    )
    expect(failRunRes.ok).toBe(true)
    const failRunId = failRunRes.ok ? failRunRes.value.id : ''

    // Wait for both workflow runs to reach terminal states.
    await waitFor(
      async () => {
        const [a, b] = await Promise.all([
          page.evaluate((id) => window.opengit.invoke<{ run: { status: string } }>('workflows.getRun', [id]), okRunId),
          page.evaluate((id) => window.opengit.invoke<{ run: { status: string } }>('workflows.getRun', [id]), failRunId),
        ])
        return {
          a: a.ok ? a.value.run.status : null,
          b: b.ok ? b.value.run.status : null,
        }
      },
      (res) => res.a === 'succeeded' && res.b === 'failed',
      'both workflows to settle',
      15_000,
    )

    // Open Background jobs view: toggle defaults OFF, internal rows hidden, chip counts 0, empty hint shown.
    await openBackgroundJobsView(app)
    const toggle = page.getByTestId('jobs-show-internal')
    await toggle.waitFor()
    expect(await toggle.getAttribute('aria-checked')).toBe('false')
    expect(await page.locator('[data-testid="job-row"]').count()).toBe(0)
    expect(await page.getByTestId('jobs-filter-all').innerText()).toContain('0')
    expect(await page.getByTestId('jobs-summary').innerText()).toBe('Idle')
    const hiddenEmpty = page.getByTestId('jobs-empty-hidden-internal')
    await hiddenEmpty.waitFor()
    expect(await hiddenEmpty.innerText()).toContain('Internal workflow jobs are hidden')
    expect(await hiddenEmpty.innerText()).toContain('Show internal jobs')

    // Trigger a LIVE internal workflow run while the toggle is OFF -> live jobs:changed must NOT leak it!
    const liveHiddenRunRes = await page.evaluate(
      (workflowId) =>
        window.opengit.invoke<{ id: string }>('workflows.run', [
          workflowId,
          { repoSlug: 'danyo/opengit', provider: 'github', issue: { number: 142, title: 'Live hidden' } },
        ]),
      okWfId,
    )
    expect(liveHiddenRunRes.ok).toBe(true)
    const liveHiddenRunId = liveHiddenRunRes.ok ? liveHiddenRunRes.value.id : ''
    await waitFor(
      async () => {
        const res = await page.evaluate(
          (id) => window.opengit.invoke<{ run: { status: string } }>('workflows.getRun', [id]),
          liveHiddenRunId,
        )
        return res.ok ? res.value.run.status : null
      },
      (status) => status === 'succeeded',
      'live hidden workflow run to finish',
      15_000,
    )
    expect(await page.locator('[data-testid="job-row"]').count()).toBe(0)
    expect(await page.getByTestId('jobs-filter-all').innerText()).toContain('0')

    // Toggle Show internal jobs ON -> all 3 internal workflow rows appear with descriptive details.
    await toggle.click()
    await expect.poll(() => toggle.getAttribute('aria-checked')).toBe('true')
    await expect.poll(() => page.locator('[data-testid="job-row"][data-job-kind="workflow.advance"]').count()).toBe(3)
    expect(await page.getByTestId('jobs-filter-all').innerText()).toContain('3')

    const okSuffix = `…${okRunId.slice(-8)}`
    const failSuffix = `…${failRunId.slice(-8)}`
    const okRow = page.locator('[data-testid="job-row"]').filter({ hasText: okSuffix })
    const failRow = page.locator('[data-testid="job-row"]').filter({ hasText: failSuffix })
    await okRow.waitFor()
    await failRow.waitFor()

    expect(await okRow.getByTestId('job-label').innerText()).toBe('Workflow')
    expect(await okRow.getByTestId('job-target').innerText()).toBe(`Assign Issue Demo · danyo/opengit#115 · ${okSuffix}`)
    expect(await okRow.getByTestId('job-description').innerText()).toBe('Execute one durable workflow slice')
    expect(await okRow.getByTestId('job-result').innerText()).toBe('Workflow succeeded')
    expect(await okRow.getByTestId('job-state-badge').getAttribute('data-tone')).toBe('done')

    expect(await failRow.getAttribute('data-job-state')).toBe('done')
    expect(await failRow.getByTestId('job-target').innerText()).toBe(`Timeout Demo Workflow · danyo/opengit#141 · ${failSuffix}`)
    expect(await failRow.getByTestId('job-description').innerText()).toBe('Execute one durable workflow slice')
    expect(await failRow.getByTestId('job-result').innerText()).toBe(
      'Workflow failed: Workflow slice timed out after 30000ms',
    )
    expect(await failRow.getByTestId('job-result').getAttribute('data-tone')).toBe('warning')
    expect(await failRow.getByTestId('job-state-badge').getAttribute('data-tone')).toBe('warning')

    // Live workflow run while toggle is ON appears automatically via jobs:changed.
    const liveShownRunRes = await page.evaluate(
      (workflowId) =>
        window.opengit.invoke<{ id: string }>('workflows.run', [
          workflowId,
          { repoSlug: 'danyo/opengit', provider: 'github', issue: { number: 143, title: 'Live shown' } },
        ]),
      okWfId,
    )
    expect(liveShownRunRes.ok).toBe(true)
    const liveShownRunId = liveShownRunRes.ok ? liveShownRunRes.value.id : ''
    const liveShownSuffix = `…${liveShownRunId.slice(-8)}`
    await page.locator('[data-testid="job-row"]').filter({ hasText: liveShownSuffix }).waitFor({ timeout: 15_000 })
    await expect.poll(() => page.getByTestId('jobs-filter-all').innerText()).toContain('4')

    // Toggling OFF removes internal rows immediately and restores the hidden-internal empty state.
    await toggle.click()
    await expect.poll(() => toggle.getAttribute('aria-checked')).toBe('false')
    expect(await page.locator('[data-testid="job-row"]').count()).toBe(0)
    await hiddenEmpty.waitFor()

    // Turning ON, closing the tab, and reopening Background jobs resets the toggle back to OFF.
    await toggle.click()
    await expect.poll(() => page.locator('[data-testid="job-row"]').count()).toBe(4)
    await page.getByRole('button', { name: 'Close Background jobs' }).click()
    await openBackgroundJobsView(app)
    expect(await page.getByTestId('jobs-show-internal').getAttribute('aria-checked')).toBe('false')
    expect(await page.locator('[data-testid="job-row"]').count()).toBe(0)

    // Close app, seed non-internal `bot.command` and `routine.fire` jobs alongside the internal jobs, and relaunch.
    await app.close()
    app = null

    const now = Date.now()
    const botJobId = generateUuidV7(now - 20)
    const routineJobId = generateUuidV7(now - 10)
    const seed = openSqliteConnection(dbPath)
    try {
      const insert = seed.prepare(`
        INSERT INTO jobs (
          id, kind, payload, unique_key, scheduler_key, mutex_key,
          state, priority, attempts, max_attempts, run_at,
          started_at, finished_at, last_error, result,
          lease_until, claimed_by, created_at, updated_at
        ) VALUES (?, ?, ?, NULL, NULL, NULL, 'done', 0, 1, 1, ?, ?, ?, NULL, ?, NULL, NULL, ?, ?)
      `)
      insert.run(
        botJobId,
        'bot.command',
        JSON.stringify({ botId: 'bot-1', botName: 'Ops Bot', command: 'echo hello', cwd: '/tmp' }),
        now - 20,
        now - 20,
        now - 18,
        JSON.stringify({ exitCode: 0, timedOut: false, aborted: false, outputPath: '/tmp/out.log', summary: 'Exited 0' }),
        now - 20,
        now - 18,
      )
      insert.run(
        routineJobId,
        'routine.fire',
        JSON.stringify({ botId: 'bot-1', routineId: 'routine-daily', scheduledFor: now - 10, attempt: 1 }),
        now - 10,
        now - 10,
        now - 8,
        JSON.stringify({ runId: 'r-1', status: 'dispatched' }),
        now - 10,
        now - 8,
      )
      seed.exec('PRAGMA wal_checkpoint(TRUNCATE);')
    } finally {
      seed.close()
    }

    app = await launchApp({ userDataDir })
    await app.page.getByTestId('welcome-view').waitFor()
    await openBackgroundJobsView(app)

    // Non-internal bot.command and routine.fire rows remain visible by default; internal rows remain hidden.
    await expect.poll(() => app!.page.locator('[data-testid="job-row"]').count()).toBe(2)
    expect(await app!.page.locator(`[data-testid="job-row"][data-job-id="${botJobId}"]`).isVisible()).toBe(true)
    expect(await app!.page.locator(`[data-testid="job-row"][data-job-id="${routineJobId}"]`).isVisible()).toBe(true)
    expect(await app!.page.locator('[data-testid="job-row"][data-job-kind="workflow.advance"]').count()).toBe(0)
    expect(await app!.page.getByTestId('jobs-filter-all').innerText()).toContain('2')

    // Toggling Show internal jobs ON reveals internal rows alongside the non-internal ones (2 + 4 = 6).
    await app.page.getByTestId('jobs-show-internal').click()
    await expect.poll(() => app!.page.locator('[data-testid="job-row"]').count()).toBe(6)
    expect(await app!.page.getByTestId('jobs-filter-all').innerText()).toContain('6')
  })

  test('displays creator context for bot, user, system, and legacy jobs including long names and missing bots', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-jobs-creator-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
    const dbPath = path.join(userDataDir, 'opengit.sqlite')

    // Launch 1: initialize schema v9 and run a manual (user-triggered) workflow.
    app = await launchApp({ userDataDir })
    const { page } = app
    await page.getByTestId('welcome-view').waitFor()
    await waitFor(() => existsSync(dbPath), (ok) => ok, 'opengit.sqlite to exist')

    const wfRes = await page.evaluate(() =>
      window.opengit.invoke<{ id: string }>('workflows.create', [
        {
          name: 'Manual User Workflow',
          description: 'User-triggered workflow for creator check',
          code: 'return { ok: true };',
          enabled: true,
        },
      ]),
    )
    expect(wfRes.ok).toBe(true)
    const wfId = wfRes.ok ? wfRes.value.id : ''

    const runRes = await page.evaluate(
      (id) => window.opengit.invoke<{ id: string }>('workflows.run', [id, {}]),
      wfId,
    )
    expect(runRes.ok).toBe(true)
    const runId = runRes.ok ? runRes.value.id : ''

    await waitFor(
      async () => {
        const res = await page.evaluate(
          (id) => window.opengit.invoke<{ run: { status: string } }>('workflows.getRun', [id]),
          runId,
        )
        return res.ok ? res.value.run.status : null
      },
      (status) => status === 'succeeded',
      'manual workflow run to succeed',
      15_000,
    )

    await app.close()
    app = null

    // Seed bot (long name), deleted/nameless bot, system (with source), and legacy (NULL creator columns) jobs.
    const now = Date.now()
    const longBotName = 'Autonomous Release Coordinator Bot With An Extraordinarily Long Display Name'
    const longBotJobId = generateUuidV7(now - 50)
    const missingBotJobId = generateUuidV7(now - 40)
    const systemJobId = generateUuidV7(now - 30)
    const legacyBotJobId = generateUuidV7(now - 20)
    const legacySystemJobId = generateUuidV7(now - 10)

    const seed = openSqliteConnection(dbPath)
    try {
      const insertWithCreator = seed.prepare(`
        INSERT INTO jobs (
          id, kind, payload, unique_key, scheduler_key, mutex_key,
          state, priority, attempts, max_attempts, run_at,
          started_at, finished_at, last_error, result,
          lease_until, claimed_by,
          created_by_kind, created_by_bot_id, created_by_name,
          created_at, updated_at
        ) VALUES (?, ?, ?, NULL, NULL, NULL, 'done', 0, 1, 1, ?, ?, ?, NULL, ?, NULL, NULL, ?, ?, ?, ?, ?)
      `)

      insertWithCreator.run(
        longBotJobId,
        'test.work',
        JSON.stringify({ target: 'Long bot name task', summary: 'Finished cleanly' }),
        now - 50,
        now - 50,
        now - 49,
        JSON.stringify({ summary: 'Finished cleanly' }),
        'bot',
        'bot-long-1',
        longBotName,
        now - 50,
        now - 49,
      )
      insertWithCreator.run(
        missingBotJobId,
        'test.work',
        JSON.stringify({ target: 'Deleted bot task', summary: 'Done before deletion' }),
        now - 40,
        now - 40,
        now - 39,
        JSON.stringify({ summary: 'Done before deletion' }),
        'bot',
        'bot-deleted-42',
        null,
        now - 40,
        now - 39,
      )
      insertWithCreator.run(
        systemJobId,
        'test.work',
        JSON.stringify({ target: 'Housekeeping task', summary: 'Pruned' }),
        now - 30,
        now - 30,
        now - 29,
        JSON.stringify({ summary: 'Pruned' }),
        'system',
        null,
        'nightly-maintenance',
        now - 30,
        now - 29,
      )
      // Legacy bot.command row with NULL created_by_* columns (derives bot from payload).
      insertWithCreator.run(
        legacyBotJobId,
        'bot.command',
        JSON.stringify({ botId: 'bot-legacy-9', botName: 'Legacy Runner', command: 'echo legacy', cwd: '/tmp' }),
        now - 20,
        now - 20,
        now - 19,
        JSON.stringify({ status: 'exited', exitCode: 0, timedOut: false, durationMs: 5, outputBytes: 6, truncated: false, outputPreview: 'legacy', outputPath: null, summary: 'Exit 0 (5ms)' }),
        null,
        null,
        null,
        now - 20,
        now - 19,
      )
      // Legacy generic row with NULL created_by_* columns and no botId (falls back to system).
      insertWithCreator.run(
        legacySystemJobId,
        'test.work',
        JSON.stringify({ target: 'Legacy generic task', summary: 'Old ok' }),
        now - 10,
        now - 10,
        now - 9,
        JSON.stringify({ summary: 'Old ok' }),
        null,
        null,
        null,
        now - 10,
        now - 9,
      )
      seed.exec('PRAGMA wal_checkpoint(TRUNCATE);')
    } finally {
      seed.close()
    }

    // Launch 2: open Background jobs and verify creator provenance across all rows.
    app = await launchApp({
      userDataDir,
      env: { OPENGIT_TEST_JOBS_FIXTURE: '1' },
    })
    await app.page.getByTestId('welcome-view').waitFor()
    await openBackgroundJobsView(app)

    const p = app.page

    // Long bot name row: displays truncated creator label + full tooltip with botId + expanded detail.
    const longRow = p.locator(`[data-testid="job-row"][data-job-id="${longBotJobId}"]`)
    await longRow.waitFor()
    expect(await longRow.getAttribute('data-job-created-by-kind')).toBe('bot')
    expect(await longRow.getByTestId('job-created-by').textContent()).toBe(`Created by ${longBotName}`)
    expect(await longRow.getByTestId('job-created-by').getAttribute('data-tip')).toBe(
      `Created by ${longBotName} (bot-long-1)`,
    )
    await longRow.locator('.og-jobs__row-main').click()
    expect(await longRow.getByTestId('job-created-by-detail').textContent()).toBe(
      `Created by ${longBotName} (bot-long-1)`,
    )

    // Missing/deleted bot with null botName falls back gracefully to botId.
    const missingRow = p.locator(`[data-testid="job-row"][data-job-id="${missingBotJobId}"]`)
    expect(await missingRow.getAttribute('data-job-created-by-kind')).toBe('bot')
    expect(await missingRow.getByTestId('job-created-by').textContent()).toBe('Created by bot-deleted-42')

    // System row with source displays "Created by system" and tooltip with source.
    const systemRow = p.locator(`[data-testid="job-row"][data-job-id="${systemJobId}"]`)
    expect(await systemRow.getAttribute('data-job-created-by-kind')).toBe('system')
    expect(await systemRow.getByTestId('job-created-by').textContent()).toBe('Created by system')
    expect(await systemRow.getByTestId('job-created-by').getAttribute('data-tip')).toBe(
      'Created by system (nightly-maintenance)',
    )

    // Legacy bot.command row derives bot name from payload.
    const legacyBotRow = p.locator(`[data-testid="job-row"][data-job-id="${legacyBotJobId}"]`)
    expect(await legacyBotRow.getAttribute('data-job-created-by-kind')).toBe('bot')
    expect(await legacyBotRow.getByTestId('job-created-by').textContent()).toBe('Created by Legacy Runner')

    // Legacy generic row falls back to system.
    const legacySysRow = p.locator(`[data-testid="job-row"][data-job-id="${legacySystemJobId}"]`)
    expect(await legacySysRow.getAttribute('data-job-created-by-kind')).toBe('system')
    expect(await legacySysRow.getByTestId('job-created-by').textContent()).toBe('Created by system')

    // Toggle Show internal jobs ON to verify user-triggered workflow displays "Created by you".
    await p.getByTestId('jobs-show-internal').click()
    const wfRow = p.locator('[data-testid="job-row"][data-job-kind="workflow.advance"]').first()
    await wfRow.waitFor()
    expect(await wfRow.getAttribute('data-job-created-by-kind')).toBe('user')
    expect(await wfRow.getByTestId('job-created-by').textContent()).toBe('Created by you')
  })
})
