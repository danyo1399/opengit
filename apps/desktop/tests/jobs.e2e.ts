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
})
