import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { OPENGIT_SCHEMA_VERSION } from '../src/main/db/opengitDb'
import { getUserVersion, openSqliteConnection } from '../src/main/db/sqlite'
import { cleanupFixtures, createFixture } from './fixture'
import { launchApp, openChanges, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const cleanup of cleanups.splice(0)) await cleanup()
  await cleanupFixtures()
})

interface DeliveredEventLogEntry {
  subscriberId: string
  topic: string
  seq: number | null
  durable: boolean
  at: number
  payload: Record<string, unknown>
}

async function readDeliveredEvents(filePath: string): Promise<DeliveredEventLogEntry[]> {
  const raw = await fs.readFile(filePath, 'utf8').catch(() => '')
  return raw
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as DeliveredEventLogEntry)
}

describe('main-process event bus and renderer bridge E2E', () => {
  test('durable subscriber catches up events published before restart, persists cursor, and resumes cleanly', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-events-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
    const dbPath = path.join(userDataDir, 'opengit.sqlite')
    const eventsLogPath = path.join(userDataDir, 'durable-events.jsonl')

    // Launch 1: publish a durable event with no subscriber yet, then shut down cleanly.
    app = await launchApp({
      userDataDir,
      env: {
        OPENGIT_TEST_EVENTS_PUBLISH: JSON.stringify({
          topic: 'bot.settled',
          durable: true,
          payload: { botId: 'pre-restart-bot', aborted: false, at: 1_700_000_000_001 },
        }),
      },
    })
    await app.page.getByTestId('welcome-view').waitFor()
    await waitFor(() => existsSync(dbPath), (ok) => ok, 'opengit.sqlite to be created on startup')
    await app.close()
    app = null

    // Confirm opengit.sqlite upgraded to v5 and persisted the durable event on stream `bus:bot.settled`.
    const inspect1 = openSqliteConnection(dbPath)
    let firstSeq = 0
    try {
      expect(getUserVersion(inspect1)).toBe(OPENGIT_SCHEMA_VERSION)
      const row = inspect1
        .prepare("SELECT seq, type, payload FROM events WHERE stream_id = 'bus:bot.settled' ORDER BY seq ASC LIMIT 1")
        .get() as { seq: number; type: string; payload: string } | undefined
      expect(row).toBeDefined()
      expect(row!.type).toBe('bot.settled')
      expect(JSON.parse(row!.payload)).toMatchObject({ botId: 'pre-restart-bot', aborted: false })
      firstSeq = Number(row!.seq)
    } finally {
      inspect1.close()
    }

    // Launch 2: register durable subscriber -> must catch up the pre-restart event and persist its cursor.
    app = await launchApp({
      userDataDir,
      env: {
        OPENGIT_TEST_EVENTS_LOG: eventsLogPath,
        OPENGIT_TEST_EVENTS_SUBSCRIBER: 'e2e-durable',
        OPENGIT_TEST_EVENTS_TOPIC: 'bot.settled',
      },
    })
    await app.page.getByTestId('welcome-view').waitFor()

    const caughtUp = await waitFor(
      () => readDeliveredEvents(eventsLogPath),
      (entries) => entries.length === 1,
      'durable subscriber to catch up pre-restart event',
      15_000,
    )
    expect(caughtUp[0]).toMatchObject({
      subscriberId: 'e2e-durable',
      topic: 'bot.settled',
      seq: firstSeq,
      durable: true,
      payload: { botId: 'pre-restart-bot', aborted: false },
    })

    await app.close()
    app = null

    // Confirm persisted cursor in `event_cursors`.
    const inspect2 = openSqliteConnection(dbPath)
    try {
      const cursorRow = inspect2
        .prepare("SELECT last_seq FROM event_cursors WHERE subscriber_id = 'e2e-durable' AND stream_id = 'bus:bot.settled'")
        .get() as { last_seq: number } | undefined
      expect(cursorRow?.last_seq).toBe(firstSeq)
    } finally {
      inspect2.close()
    }

    // Launch 3: restart with same subscriberId + publish one new durable event.
    // The previously processed event must NOT be redelivered; only the new event is delivered.
    app = await launchApp({
      userDataDir,
      env: {
        OPENGIT_TEST_EVENTS_LOG: eventsLogPath,
        OPENGIT_TEST_EVENTS_SUBSCRIBER: 'e2e-durable',
        OPENGIT_TEST_EVENTS_TOPIC: 'bot.settled',
        OPENGIT_TEST_EVENTS_PUBLISH: JSON.stringify({
          topic: 'bot.settled',
          durable: true,
          payload: { botId: 'post-restart-bot', aborted: true, at: 1_700_000_000_002 },
        }),
      },
    })
    await app.page.getByTestId('welcome-view').waitFor()

    const afterThirdLaunch = await waitFor(
      () => readDeliveredEvents(eventsLogPath),
      (entries) => entries.length === 2,
      'durable subscriber to receive only the new post-restart event',
      15_000,
    )
    expect(afterThirdLaunch.map((e) => e.payload.botId)).toEqual(['pre-restart-bot', 'post-restart-bot'])
    expect(afterThirdLaunch[1].seq).toBeGreaterThan(firstSeq)
  })

  test('renderer flows driven by bridged bus events (repo.changed refresh and bot.list updates) continue to work', async () => {
    const repo = await createFixture(async (fixture) => {
      await fixture.write('README.md', '# Event Bus E2E\n')
      fixture.commit('Initial commit', '2026-11-01T10:00:00Z')
    })
    app = await launchApp({ openPath: repo.dir })

    // Wait for the repository tab to finish loading.
    await app.page.getByTestId('repo-view').waitFor({ timeout: 20_000 })
    await waitFor(() => app!.page.getByTestId('graph-row').count(), (n) => (n ?? 0) >= 1, 'initial commit row')

    // Subscribe directly in the renderer to confirm bridged `bots:list` and `repo:changed` events arrive.
    await app.page.evaluate(() => {
      const win = window as unknown as {
        __eventBusTestLog?: Array<{ name: string; payload: unknown }>
      }
      win.__eventBusTestLog = []
      window.opengit.on('repo:changed', (payload) => {
        win.__eventBusTestLog!.push({ name: 'repo:changed', payload })
      })
      window.opengit.on('bots:list', (payload) => {
        win.__eventBusTestLog!.push({ name: 'bots:list', payload })
      })
    })

    // 1. Mutate a file on disk inside the watched repo -> RepoManager publishes `repo.changed` -> bridge forwards `repo:changed` -> WIP row appears and lists the file.
    const probeFile = 'event-bus-probe.txt'
    await repo.write(probeFile, 'hello from event bus\n')
    await openChanges(app.page)
    await app.page.locator(`[data-testid="unstaged-files"] [data-file="${probeFile}"]`).waitFor({ timeout: 15_000 })
    const repoEvents = await app.page.evaluate(() => {
      const win = window as unknown as { __eventBusTestLog?: Array<{ name: string; payload: unknown }> }
      return (win.__eventBusTestLog ?? []).filter((entry) => entry.name === 'repo:changed')
    })
    expect(repoEvents.length).toBeGreaterThan(0)

    // 2. Create a bot via IPC -> Bots service publishes `bot.list` -> bridge forwards `bots:list` to renderer.
    const created = await app.page.evaluate(() =>
      window.opengit.invoke<{ id: string; name: string }>('bots.create', [{ name: 'Bridge Bot' }]),
    )
    expect(created.ok).toBe(true)

    const botListReceived = await waitFor(
      () =>
        app!.page.evaluate(() => {
          const win = window as unknown as {
            __eventBusTestLog?: Array<{ name: string; payload: { bots?: Array<{ name: string }> } }>
          }
          return (win.__eventBusTestLog ?? []).filter(
            (entry) => entry.name === 'bots:list' && entry.payload?.bots?.some((b) => b.name === 'Bridge Bot'),
          ).length
        }),
      (count) => count > 0,
      'bridged bots:list event containing Bridge Bot',
      10_000,
    )
    expect(botListReceived).toBeGreaterThan(0)
  })
})
