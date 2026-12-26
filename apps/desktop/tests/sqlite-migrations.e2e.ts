import { existsSync, promises as fs, readdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { BOTS_MIGRATIONS, BOTS_SCHEMA_VERSION, openBotsDb } from '../src/main/botsDb'
import { migrateDatabase } from '../src/main/db/migrator'
import { configureSqliteConnection, getUserVersion, hasColumn, openSqliteConnection } from '../src/main/db/sqlite'
import { launchApp, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

interface LoggedNotification {
  id: string
  title: string
  body: string
}

async function readOsNotifications(userDataDir: string): Promise<LoggedNotification[]> {
  const text = await fs.readFile(path.join(userDataDir, 'notifications.jsonl'), 'utf8').catch(() => '')
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LoggedNotification)
}

describe('SQLite migration framework & recovery E2E', () => {
  test('upgrades a real v1 bots.sqlite to v8 on startup and records migrations in the Application activity log', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-mig-v1-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    const dbPath = path.join(userDataDir, 'bots.sqlite')
    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, { name: 'bots', migrations: BOTS_MIGRATIONS.slice(0, 1) })
    raw.prepare(
      `INSERT INTO bots (id, name, created_at, updated_at, instructions, access_mode, greeted, unread)
       VALUES (?, ?, ?, ?, ?, 'ask', 0, 0)`,
    ).run('upgraded-bot-112233', 'Upgraded Bot', 1_700_000_000_000, 1_700_000_000_000, 'Migrated from v1.')
    raw.prepare(
      `INSERT INTO bot_messages (bot_id, role, kind, payload, at)
       VALUES (?, 'user', 'text', ?, ?)`,
    ).run(
      'upgraded-bot-112233',
      JSON.stringify({ kind: 'user', text: 'Hello from v1', at: 1_700_000_000_000 }),
      1_700_000_000_000,
    )
    raw.exec('PRAGMA wal_checkpoint(TRUNCATE);')
    raw.close()

    app = await launchApp({ userDataDir })
    const { page } = app

    await page.getByTestId('welcome-view').waitFor()
    await page.getByTestId('welcome-bots').click()
    await page.getByTestId('bots-panel').waitFor()
    await page.getByTestId('bot-row').filter({ hasText: 'Upgraded Bot' }).waitFor()

    // Confirm on-disk schema was upgraded to v12, access_mode was dropped, instructions was renamed to profile, bot_attachments has knowledge_id, bot_memory became bot_knowledge with kind/name/description, pinned and mcp_servers were added.
    const check = openSqliteConnection(dbPath)
    try {
      expect(getUserVersion(check)).toBe(BOTS_SCHEMA_VERSION)
      expect(BOTS_SCHEMA_VERSION).toBe(19)
      expect(hasColumn(check, 'bots', 'access_mode')).toBe(false)
      expect(hasColumn(check, 'bots', 'instructions')).toBe(false)
      expect(hasColumn(check, 'bots', 'profile')).toBe(false)
      expect(hasColumn(check, 'bots', 'about')).toBe(true)
      expect(hasColumn(check, 'bots', 'pinned')).toBe(true)
      expect(hasColumn(check, 'bots', 'mcp_servers')).toBe(true)
      expect(hasColumn(check, 'bot_messages', 'tool_name')).toBe(true)
      expect(hasColumn(check, 'bot_attachments', 'stored_path')).toBe(true)
      expect(hasColumn(check, 'bot_attachments', 'knowledge_id')).toBe(true)
      expect(hasColumn(check, 'bot_knowledge', 'content')).toBe(true)
      expect(hasColumn(check, 'bot_knowledge', 'kind')).toBe(true)
      expect(hasColumn(check, 'bot_knowledge', 'name')).toBe(true)
      expect(hasColumn(check, 'bot_knowledge', 'description')).toBe(true)
      const tableNames = (check.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name)
      expect(tableNames).not.toContain('bot_memory')
      expect(tableNames).not.toContain('bot_memory_fts')
      expect(tableNames).not.toContain('bot_rules')
      expect(tableNames).not.toContain('bot_rules_fts')
      expect(tableNames).toContain('bot_knowledge_fts')
      const row = check.prepare('SELECT about FROM bots WHERE id = ?').get('upgraded-bot-112233') as { about?: string } | undefined
      expect(row?.about).toBe('Migrated from v1.')
    } finally {
      check.close()
    }

    // Confirm Application activity log recorded the migration entries.
    const activityEntries = await page.evaluate(async () => {
      return window.opengit.invoke<Array<{ label: string; detail: string; ok: boolean }>>('app.activityLog', ['application'])
    })
    expect(activityEntries.ok).toBe(true)
    if (activityEntries.ok) {
      expect(activityEntries.value.some((e) => e.label === 'Database migration' && e.detail.includes('bots v1 → v2'))).toBe(true)
      expect(activityEntries.value.some((e) => e.label === 'Database migration' && e.detail.includes('bots v3 → v4'))).toBe(true)
      expect(activityEntries.value.some((e) => e.label === 'Database migration' && e.detail.includes('bots v4 → v5'))).toBe(true)
      expect(activityEntries.value.some((e) => e.label === 'Database migration' && e.detail.includes('bots v5 → v6'))).toBe(true)
      expect(activityEntries.value.some((e) => e.label === 'Database migration' && e.detail.includes('bots v6 → v7'))).toBe(true)
      expect(activityEntries.value.some((e) => e.label === 'Database migration' && e.detail.includes('bots v7 → v8'))).toBe(true)
      expect(activityEntries.value.some((e) => e.label === 'Database migration' && e.detail.includes('bots v8 → v9'))).toBe(true)
      expect(activityEntries.value.some((e) => e.label === 'Database migration' && e.detail.includes('bots v9 → v10'))).toBe(true)
      expect(activityEntries.value.some((e) => e.label === 'Database migration' && e.detail.includes('bots v10 → v11'))).toBe(true)
      expect(activityEntries.value.some((e) => e.label === 'Database migration' && e.detail.includes('bots v11 → v12'))).toBe(true)
      expect(activityEntries.value.some((e) => e.label === 'Database migration' && e.detail.includes('bots v12 → v13'))).toBe(true)
      expect(activityEntries.value.some((e) => e.label === 'Database migration' && e.detail.includes('bots v18 → v19'))).toBe(true)
    }
  })

  test('quarantines a corrupt bots.sqlite (+ WAL sidecars), auto-restores from backup, notifies in the bell, and keeps the backup intact', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-mig-restore-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    const backupDir = path.join(userDataDir, 'backups')
    await fs.mkdir(backupDir, { recursive: true })
    const backupPath = path.join(backupDir, `bots.v${BOTS_SCHEMA_VERSION}.1700000000000.sqlite`)
    const seed = openBotsDb(backupPath)
    seed.insertBot({
      id: 'restored-bot-aabbcc',
      name: 'Restored Bot',
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      about: 'Recovered from backup.',
      model: null,
      reasoningEffort: null,
      settings: {
        showThinkingAndTools: false,
      },
      piSessionFile: null,
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
    })
    seed.close()

    const dbPath = path.join(userDataDir, 'bots.sqlite')
    await fs.writeFile(dbPath, 'corrupt bots sqlite bytes')
    await fs.writeFile(`${dbPath}-wal`, 'stale wal bytes')
    await fs.writeFile(`${dbPath}-shm`, 'stale shm bytes')

    app = await launchApp({ userDataDir })
    const { page } = app

    await page.getByTestId('welcome-view').waitFor()
    await page.getByTestId('welcome-bots').click()
    await page.getByTestId('bots-panel').waitFor()
    await page.getByTestId('bot-row').filter({ hasText: 'Restored Bot' }).waitFor()

    // Quarantine file created and original backup preserved.
    expect(readdirSync(userDataDir).some((name) => name.startsWith('bots.failed-') && name.endsWith('.sqlite'))).toBe(true)
    expect(existsSync(backupPath)).toBe(true)

    // Notification bell displays the auto-restore alert.
    await page.getByTestId('notification-bell').click()
    const popover = page.getByTestId('notification-popover')
    await popover.waitFor()
    await popover.getByText(`Restored bots database from backup (v${BOTS_SCHEMA_VERSION})`).waitFor()
  })

  test('leaves a newer-version bots.sqlite untouched, disables writes, shows degraded banner and bell alert', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-mig-newer-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    const dbPath = path.join(userDataDir, 'bots.sqlite')
    const raw = openSqliteConnection(dbPath)
    raw.exec('CREATE TABLE future_bots (id TEXT PRIMARY KEY); PRAGMA user_version = 999;')
    raw.close()

    app = await launchApp({ userDataDir })
    const { page } = app

    await page.getByTestId('welcome-view').waitFor()
    await page.getByTestId('welcome-bots').click()
    await page.getByTestId('bots-panel').waitFor()

    const banner = page.getByTestId('bots-degraded-banner')
    await banner.waitFor()
    expect(await banner.textContent()).toContain('v999')
    expect(await page.getByTestId('bots-new').isDisabled()).toBe(true)

    // File must remain untouched with no quarantine file created.
    expect(readdirSync(userDataDir).some((name) => name.startsWith('bots.failed-'))).toBe(false)
    const verify = openSqliteConnection(dbPath)
    try {
      expect(getUserVersion(verify)).toBe(999)
    } finally {
      verify.close()
    }

    // Notification bell shows the newer-version alert.
    await page.getByTestId('notification-bell').click()
    const popover = page.getByTestId('notification-popover')
    await popover.waitFor()
    await popover.getByText(/bots database requires a newer version/i).waitFor()
  })

  test('enters degraded mode on unrecoverable corrupt DB, sends OS notification when enabled, and disables writes', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-mig-corrupt-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    await fs.writeFile(path.join(userDataDir, 'settings.json'), JSON.stringify({ systemNotifications: true }), 'utf8')
    await fs.writeFile(path.join(userDataDir, 'bots.sqlite'), 'unrecoverable corrupt bytes')

    app = await launchApp({ userDataDir })
    const { page } = app

    await page.getByTestId('welcome-view').waitFor()
    await page.getByTestId('welcome-bots').click()
    await page.getByTestId('bots-panel').waitFor()

    await page.getByTestId('bots-degraded-banner').waitFor()
    expect(await page.getByTestId('bots-new').isDisabled()).toBe(true)
    expect(readdirSync(userDataDir).some((name) => name.startsWith('bots.failed-') && name.endsWith('.sqlite'))).toBe(true)

    await expect
      .poll(async () => (await readOsNotifications(userDataDir)).some((n) => n.title.toLowerCase().includes('bots database')))
      .toBe(true)

    await page.getByTestId('notification-bell').click()
    const popover = page.getByTestId('notification-popover')
    await popover.waitFor()
    await popover.getByText(/bots database unavailable/i).waitFor()
  })
})
