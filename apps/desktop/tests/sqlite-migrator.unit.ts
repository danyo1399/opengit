import { existsSync, mkdirSync, promises as fs, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentModelInfo } from '../src/shared/agentChat'
import type { DatabaseAlert } from '../src/shared/notifications'
import type { AiBackend } from '../src/main/aiBackend'
import { activityLog, clearActivity } from '../src/main/activity'
import { createBotsApi } from '../src/main/bots'
import { BOTS_MIGRATIONS, BOTS_SCHEMA_VERSION, openBotsDb } from '../src/main/botsDb'
import { clearDatabaseAlerts, listDatabaseAlerts } from '../src/main/db/alerts'
import {
  DatabaseVersionError,
  listBackupSnapshots,
  MAX_SQLITE_USER_VERSION,
  migrateDatabase,
  MigrationFailedError,
  type FailureMarker,
  type Migration,
} from '../src/main/db/migrator'
import { openManagedDatabase, quarantineDatabaseFiles } from '../src/main/db/recovery'
import {
  checkIntegrity,
  configureSqliteConnection,
  getUserVersion,
  hasColumn,
  openSqliteConnection,
  vacuumInto,
  withTransaction,
} from '../src/main/db/sqlite'

const tempDirs: string[] = []
const closeables: Array<() => void> = []

async function makeTempDir(prefix = 'opengit-sqlite-mig-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const close of closeables.splice(0).reverse()) {
    try {
      close()
    } catch {
      // Ignore cleanup close errors.
    }
  }
  clearActivity('application')
  clearDatabaseAlerts()
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

const TEST_MODEL: AgentModelInfo = {
  provider: 'standin',
  providerName: 'Stand-in',
  id: 'stand-in',
  name: 'Stand-in Model',
  images: false,
}

function createMinimalBackend(): AiBackend {
  return {
    async listCatalogProviders() {
      return []
    },
    async listAvailableModels() {
      return [TEST_MODEL]
    },
    async listChatModels() {
      return [TEST_MODEL]
    },
    async resolveModel() {
      return TEST_MODEL
    },
    async complete() {
      throw new Error('not implemented')
    },
    async runReadOnlyTask() {
      throw new Error('not implemented')
    },
    async syncSettings() {},
    async createChatSession() {
      throw new Error('not implemented')
    },
    shutdown() {},
  }
}

describe('main/db/sqlite helpers', () => {
  it('configures WAL, foreign_keys, busy_timeout, checks columns, and runs DEFERRED/IMMEDIATE transactions', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'helpers.sqlite')
    const db = openSqliteConnection(dbPath)
    closeables.push(() => db.close())

    configureSqliteConnection(db, { busyTimeoutMs: 3210 })
    expect(String(db.prepare('PRAGMA journal_mode').get()?.journal_mode)).toBe('wal')
    expect(Number(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys)).toBe(1)
    expect(Number(db.prepare('PRAGMA busy_timeout').get()?.timeout)).toBe(3210)
    expect(checkIntegrity(db)).toEqual({ ok: true, messages: ['ok'] })

    withTransaction(
      db,
      () => {
        db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL);')
        db.prepare('INSERT INTO items (label) VALUES (?)').run('kept')
      },
      'IMMEDIATE',
    )
    expect(hasColumn(db, 'items', 'label')).toBe(true)
    expect(hasColumn(db, 'items', 'missing')).toBe(false)
    expect(Number(db.prepare('SELECT COUNT(*) AS c FROM items').get()?.c)).toBe(1)

    expect(() =>
      withTransaction(db, () => {
        db.prepare('INSERT INTO items (label) VALUES (?)').run('rolled-back')
        throw new Error('boom')
      }),
    ).toThrow('boom')
    expect(Number(db.prepare('SELECT COUNT(*) AS c FROM items').get()?.c)).toBe(1)
  })

  it('snapshots WAL databases with external-content FTS5 tables to paths containing apostrophes via VACUUM INTO ?', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'source.sqlite')
    const snapshotDir = path.join(dir, "o'brien's backups")
    mkdirSync(snapshotDir, { recursive: true })
    const snapshotPath = path.join(snapshotDir, "snap's-copy.sqlite")

    const db = openSqliteConnection(dbPath)
    configureSqliteConnection(db)
    db.exec(`
      CREATE TABLE docs (id INTEGER PRIMARY KEY, body TEXT NOT NULL);
      CREATE VIRTUAL TABLE docs_fts USING fts5(body, content='docs', content_rowid='id');
      INSERT INTO docs (id, body) VALUES (1, 'hello sqlite vacuum');
      INSERT INTO docs_fts (rowid, body) VALUES (1, 'hello sqlite vacuum');
      PRAGMA user_version = 2;
    `)
    vacuumInto(db, snapshotPath)
    db.close()

    const copy = openSqliteConnection(snapshotPath)
    closeables.push(() => copy.close())
    expect(checkIntegrity(copy)).toEqual({ ok: true, messages: ['ok'] })
    expect(getUserVersion(copy)).toBe(2)
    expect(copy.prepare("SELECT rowid FROM docs_fts WHERE docs_fts MATCH 'vacuum'").all()).toHaveLength(1)
  })
})

describe('main/db/migrator', () => {
  it('validates migration inputs fail-fast before touching the database', () => {
    const db = openSqliteConnection(':memory:')
    closeables.push(() => db.close())

    expect(() => migrateDatabase(db, { name: '  ', migrations: [] })).toThrow(/name/i)
    expect(() =>
      migrateDatabase(db, {
        name: 'test',
        migrations: [
          { version: 1, description: 'a', up() {} },
          { version: 1, description: 'b', up() {} },
        ],
      }),
    ).toThrow(/Duplicate/)
    expect(() =>
      migrateDatabase(db, {
        name: 'test',
        migrations: [{ version: 0, description: 'zero', up() {} }],
      }),
    ).toThrow(/Invalid migration version/)
    expect(() =>
      migrateDatabase(db, {
        name: 'test',
        migrations: [{ version: 1.5, description: 'float', up() {} }],
      }),
    ).toThrow(/Invalid migration version/)
    expect(() =>
      migrateDatabase(db, {
        name: 'test',
        migrations: [{ version: MAX_SQLITE_USER_VERSION + 1, description: 'too big', up() {} }],
      }),
    ).toThrow(/Invalid migration version/)
    expect(() =>
      migrateDatabase(db, {
        name: 'test',
        maxKnownVersion: 1,
        migrations: [{ version: 2, description: 'v2', up() {} }],
      }),
    ).toThrow(/maxKnownVersion/)
    expect(getUserVersion(db)).toBe(0)
  })

  it('applies unsorted, gapped migrations once in ascending order and fires afterMigrate outside each tx', () => {
    const db = openSqliteConnection(':memory:')
    closeables.push(() => db.close())

    const events: string[] = []
    const migrations: Migration[] = [
      {
        version: 5,
        description: 'v5',
        up({ db: inner, fromVersion, toVersion }) {
          events.push(`up:${fromVersion}->${toVersion}`)
          inner.exec('INSERT INTO log (step) VALUES (5);')
        },
      },
      {
        version: 2,
        description: 'v2',
        up({ db: inner, fromVersion, toVersion }) {
          events.push(`up:${fromVersion}->${toVersion}`)
          inner.exec('CREATE TABLE log (step INTEGER PRIMARY KEY);')
          inner.exec('INSERT INTO log (step) VALUES (2);')
        },
      },
    ]

    const first = migrateDatabase(db, {
      name: 'gapped',
      migrations,
      afterMigrate: (from, to, ctx) => {
        // Must be outside the migration transaction: starting a new tx succeeds.
        withTransaction(ctx.db, () => {
          ctx.db.prepare('INSERT INTO log (step) VALUES (?)').run(to * 100)
        })
        events.push(`after:${from}->${to}`)
      },
    })

    expect(first).toEqual({ from: 0, to: 5, applied: 2 })
    expect(getUserVersion(db)).toBe(5)
    expect(events).toEqual(['up:0->2', 'after:0->2', 'up:2->5', 'after:2->5'])

    // Re-running is a no-op.
    const second = migrateDatabase(db, {
      name: 'gapped',
      migrations,
      afterMigrate: () => {
        events.push('should-not-run')
      },
    })
    expect(second).toEqual({ from: 5, to: 5, applied: 0 })
    expect(events).toEqual(['up:0->2', 'after:0->2', 'up:2->5', 'after:2->5'])
  })

  it('rolls back a failing migration atomically and resumes from the last committed version on next launch', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'resume.sqlite')
    let shouldFailV2 = true

    const migrations: Migration[] = [
      {
        version: 1,
        description: 'create items',
        up({ db }) {
          db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL);')
          db.exec("INSERT INTO items (name) VALUES ('v1-row');")
        },
      },
      {
        version: 2,
        description: 'add column and fail once',
        up({ db }) {
          db.exec("ALTER TABLE items ADD COLUMN note TEXT NOT NULL DEFAULT '';")
          db.exec("INSERT INTO items (name, note) VALUES ('v2-partial', 'oops');")
          if (shouldFailV2) {
            throw new Error('original v2 failure message')
          }
        },
      },
      {
        version: 3,
        description: 'final table',
        up({ db }) {
          db.exec('CREATE TABLE done (ok INTEGER NOT NULL);')
          db.exec('INSERT INTO done (ok) VALUES (1);')
        },
      },
    ]

    // First launch: v1 commits, v2 rolls back completely, v3 never runs.
    const db1 = openSqliteConnection(dbPath)
    configureSqliteConnection(db1)
    let thrown: unknown
    try {
      migrateDatabase(db1, { name: 'resume', filePath: dbPath, migrations })
    } catch (error) {
      thrown = error
    } finally {
      db1.close()
    }
    expect(thrown).toBeInstanceOf(MigrationFailedError)
    const failure = thrown as MigrationFailedError
    expect(failure.message).toMatch(/original v2 failure message/)
    expect(failure.reachedVersion).toBe(1)
    expect(failure.failedVersion).toBe(2)

    const inspect = openSqliteConnection(dbPath)
    expect(getUserVersion(inspect)).toBe(1)
    expect(hasColumn(inspect, 'items', 'note')).toBe(false)
    expect(Number(inspect.prepare('SELECT COUNT(*) AS c FROM items').get()?.c)).toBe(1)
    inspect.close()

    // Second launch: resumes from v1, applies v2 and v3 cleanly.
    shouldFailV2 = false
    const db2 = openSqliteConnection(dbPath)
    closeables.push(() => db2.close())
    configureSqliteConnection(db2)
    const result = migrateDatabase(db2, { name: 'resume', filePath: dbPath, migrations })
    expect(result).toEqual({ from: 1, to: 3, applied: 2 })
    expect(getUserVersion(db2)).toBe(3)
    expect(hasColumn(db2, 'items', 'note')).toBe(true)
    expect(Number(db2.prepare('SELECT COUNT(*) AS c FROM items').get()?.c)).toBe(2)
    expect(Number(db2.prepare('SELECT ok FROM done').get()?.ok)).toBe(1)
  })

  it('throws DatabaseVersionError without modifying a newer-version database', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'newer.sqlite')
    const db = openSqliteConnection(dbPath)
    closeables.push(() => db.close())
    db.exec('CREATE TABLE keep_me (v INTEGER); INSERT INTO keep_me VALUES (42); PRAGMA user_version = 10;')

    let caught: unknown
    try {
      migrateDatabase(db, {
        name: 'appdb',
        filePath: dbPath,
        migrations: [{ version: 2, description: 'v2', up() {} }],
      })
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(DatabaseVersionError)
    const versionErr = caught as DatabaseVersionError
    expect(versionErr.currentVersion).toBe(10)
    expect(versionErr.maxKnownVersion).toBe(2)
    expect(getUserVersion(db)).toBe(10)
    expect(existsSync(path.join(dir, 'backups'))).toBe(false)
  })

  it('skips backups on v0 and :memory: (without explicit dir), respects all backup modes, collision-safe names, removeOnSuccess, sidecars, and retention', async () => {
    // v0 and :memory: skip backups.
    const memDb = openSqliteConnection(':memory:')
    closeables.push(() => memDb.close())
    migrateDatabase(memDb, {
      name: 'mem',
      filePath: ':memory:',
      migrations: [{ version: 1, description: 'v1', destructive: true, up({ db }) { db.exec('CREATE TABLE t (id INT);') } }],
      backup: { mode: 'always', removeOnSuccess: false },
    })

    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'snap.sqlite')
    const backupDir = path.join(dir, 'backups')

    // v0 on disk also skips backup even with mode: 'always'.
    const db = openSqliteConnection(dbPath)
    configureSqliteConnection(db)
    migrateDatabase(db, {
      name: 'snap',
      filePath: dbPath,
      backup: { mode: 'always', dir: backupDir, removeOnSuccess: false },
      migrations: [{ version: 1, description: 'init', up({ db: inner }) { inner.exec('CREATE TABLE t (id INT); INSERT INTO t VALUES (1);') } }],
    })
    expect(existsSync(backupDir)).toBe(false)

    // Non-destructive under destructive-only skips backup.
    migrateDatabase(db, {
      name: 'snap',
      filePath: dbPath,
      backup: { mode: 'destructive-only', dir: backupDir, removeOnSuccess: false },
      migrations: [{ version: 2, description: 'safe', up({ db: inner }) { inner.exec('INSERT INTO t VALUES (2);') } }],
    })
    expect(existsSync(backupDir)).toBe(false)

    // Destructive with removeOnSuccess=true removes snapshot on success.
    migrateDatabase(db, {
      name: 'snap',
      filePath: dbPath,
      backup: { mode: 'destructive-only', dir: backupDir, removeOnSuccess: true },
      migrations: [{ version: 3, description: 'destr', destructive: true, up({ db: inner }) { inner.exec('INSERT INTO t VALUES (3);') } }],
    })
    expect(listBackupSnapshots(backupDir, 'snap')).toEqual([])

    // before-each with removeOnSuccess=false + fixed clock produces collision-safe snapshots.
    const fixedClock = () => 1_700_000_000_000
    const res = migrateDatabase(db, {
      name: 'snap',
      filePath: dbPath,
      now: fixedClock,
      backup: { mode: 'before-each', dir: backupDir, removeOnSuccess: false },
      migrations: [
        { version: 4, description: 'step4', up({ db: inner }) { inner.exec('INSERT INTO t VALUES (4);') } },
        { version: 5, description: 'step5', up({ db: inner }) { inner.exec('INSERT INTO t VALUES (5);') } },
      ],
    })
    expect(res.backupPath).toBeDefined()
    const createdSnaps = listBackupSnapshots(backupDir, 'snap')
    expect(createdSnaps.map((s) => s.fileName)).toEqual([
      'snap.v4.1700000000000.sqlite',
      'snap.v3.1700000000000.sqlite',
    ])

    // Seed an unrelated DB backup to confirm retention never deletes another DB's snapshots.
    const otherSnapPath = path.join(backupDir, 'other.v1.1000.sqlite')
    writeFileSync(otherSnapPath, 'unrelated')
    writeFileSync(`${otherSnapPath}.failed.json`, JSON.stringify({ name: 'other' }))

    // Trigger 4 failing destructive migrations with keepFailures=3 and fixed clock (collision-safe).
    let tick = 2_000
    for (let i = 0; i < 4; i++) {
      expect(() =>
        migrateDatabase(db, {
          name: 'snap',
          filePath: dbPath,
          now: () => tick,
          backup: { mode: 'destructive-only', dir: backupDir, keepFailures: 3 },
          migrations: [
            {
              version: 6,
              description: `fail-${i}`,
              destructive: true,
              up() {
                throw new Error(`failure-${i}`)
              },
            },
          ],
        }),
      ).toThrow(/failure-/)
      tick += 100
    }

    const failedSnaps = listBackupSnapshots(backupDir, 'snap').filter((s) => s.failed)
    expect(failedSnaps).toHaveLength(3)
    const marker = JSON.parse(readFileSync(`${failedSnaps[0].filePath}.failed.json`, 'utf8')) as FailureMarker
    expect(marker).toMatchObject({
      name: 'snap',
      fromVersion: 5,
      reachedVersion: 5,
      failedVersion: 6,
      error: 'failure-3',
    })
    expect(existsSync(otherSnapPath)).toBe(true)
    expect(existsSync(`${otherSnapPath}.failed.json`)).toBe(true)

    // Verify collision-safe naming when two failures share the exact same timestamp.
    const sameTs = 9_999
    expect(() =>
      migrateDatabase(db, {
        name: 'snap',
        filePath: dbPath,
        now: () => sameTs,
        backup: { mode: 'always', dir: backupDir, keepFailures: 10 },
        migrations: [{ version: 6, description: 'dup-a', up() { throw new Error('dup-a') } }],
      }),
    ).toThrow(/dup-a/)
    expect(() =>
      migrateDatabase(db, {
        name: 'snap',
        filePath: dbPath,
        now: () => sameTs,
        backup: { mode: 'always', dir: backupDir, keepFailures: 10 },
        migrations: [{ version: 6, description: 'dup-b', up() { throw new Error('dup-b') } }],
      }),
    ).toThrow(/dup-b/)
    const sameTsFiles = readdirSync(backupDir).filter((f) => f.includes(`.v5.${sameTs}`) && f.endsWith('.sqlite'))
    expect(sameTsFiles).toHaveLength(2)

    // mode: 'none' creates no snapshot even on destructive failure.
    const beforeCount = readdirSync(backupDir).length
    expect(() =>
      migrateDatabase(db, {
        name: 'snap',
        filePath: dbPath,
        backup: { mode: 'none', dir: backupDir },
        migrations: [{ version: 6, description: 'no-backup', destructive: true, up() { throw new Error('no-backup') } }],
      }),
    ).toThrow(/no-backup/)
    expect(readdirSync(backupDir).length).toBe(beforeCount)
  })
})

describe('main/db/recovery openManagedDatabase', () => {
  const sampleMigrations: Migration[] = [
    {
      version: 1,
      description: 'create notes',
      up({ db }) {
        db.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL);')
      },
    },
    {
      version: 2,
      description: 'add tag column',
      up({ db }) {
        if (!hasColumn(db, 'notes', 'tag')) {
          db.exec("ALTER TABLE notes ADD COLUMN tag TEXT NOT NULL DEFAULT '';")
        }
      },
    },
  ]

  it('quarantines a corrupt DB and stale -wal/-shm sidecars, skips invalid/newer backups, and restores non-destructively from the newest valid snapshot', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'notes.sqlite')
    const backupDir = path.join(dir, 'backups')
    mkdirSync(backupDir, { recursive: true })

    // Create a valid v1 backup (older timestamp than the corrupt/too-new backups below).
    const validBackupPath = path.join(backupDir, 'notes.v1.1000.sqlite')
    const seed = openSqliteConnection(validBackupPath)
    configureSqliteConnection(seed)
    migrateDatabase(seed, { name: 'notes', migrations: sampleMigrations.slice(0, 1) })
    seed.prepare('INSERT INTO notes (body) VALUES (?)').run('restored note')
    seed.exec('PRAGMA wal_checkpoint(TRUNCATE);')
    seed.close()

    // Seed a newer corrupt backup and a newer higher-version backup — both must be skipped.
    writeFileSync(path.join(backupDir, 'notes.v2.2000.sqlite'), 'not a sqlite db')
    const futureBackupPath = path.join(backupDir, 'notes.v9.3000.sqlite')
    const futureDb = openSqliteConnection(futureBackupPath)
    futureDb.exec('CREATE TABLE future (x INT); PRAGMA user_version = 9;')
    futureDb.close()

    // Corrupt main DB and plant stale -wal / -shm sidecars.
    writeFileSync(dbPath, 'this is corrupted sqlite garbage')
    writeFileSync(`${dbPath}-wal`, 'stale wal frames')
    writeFileSync(`${dbPath}-shm`, 'stale shm frames')

    const alerts: DatabaseAlert[] = []
    const managed = openManagedDatabase(dbPath, {
      name: 'notes',
      migrations: sampleMigrations,
      createHandle: (db) => db,
      now: () => 50_000,
      onAlert: (alert) => alerts.push(alert),
    })

    expect(managed.ok).toBe(true)
    if (!managed.ok || managed.status !== 'restored') throw new Error('expected restored result')
    closeables.push(() => managed.value.close())

    expect(managed.restoredFrom).toBe(validBackupPath)
    expect(managed.quarantinePath).toBe(path.join(dir, 'notes.failed-50000.sqlite'))
    expect(existsSync(managed.quarantinePath!)).toBe(true)
    // Stale sidecars must never remain on disk (SQLite may unlink them on close, otherwise quarantine moves them).
    const walQuarantined = existsSync(`${managed.quarantinePath!}-wal`)
    const shmQuarantined = existsSync(`${managed.quarantinePath!}-shm`)
    if (walQuarantined) expect(readFileSync(`${managed.quarantinePath!}-wal`, 'utf8')).toBe('stale wal frames')
    if (shmQuarantined) expect(readFileSync(`${managed.quarantinePath!}-shm`, 'utf8')).toBe('stale shm frames')
    // Backup snapshot is copied, never moved/deleted.
    expect(existsSync(validBackupPath)).toBe(true)
    // Restored DB migrated cleanly from v1 -> v2.
    expect(getUserVersion(managed.value)).toBe(2)
    expect(managed.value.prepare('SELECT body FROM notes').all().map((r) => String(r.body))).toEqual(['restored note'])
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toMatchObject({ kind: 'restored', severity: 'warning', title: 'Restored notes database from backup (v1)' })
    expect(activityLog('application').some((entry) => entry.label === 'Database restored' && entry.ok)).toBe(true)
  })

  it('leaves a newer-version DB untouched on disk and enters degraded mode', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'future.sqlite')
    const seed = openSqliteConnection(dbPath)
    seed.exec('CREATE TABLE t (x INT); INSERT INTO t VALUES (7); PRAGMA user_version = 999;')
    seed.close()

    const alerts: DatabaseAlert[] = []
    const managed = openManagedDatabase(dbPath, {
      name: 'future',
      migrations: sampleMigrations,
      createHandle: (db) => db,
      onAlert: (alert) => alerts.push(alert),
    })

    expect(managed.ok).toBe(false)
    if (managed.ok) throw new Error('expected degraded result')
    expect(managed.degraded.reason).toBe('newer-version')
    expect(managed.degraded.currentVersion).toBe(999)
    expect(managed.degraded.maxKnownVersion).toBe(2)
    expect(managed.degraded.quarantinePath).toBeUndefined()
    expect(alerts[0]).toMatchObject({ kind: 'newer-version', severity: 'error' })

    // File must remain completely untouched.
    const files = readdirSync(dir)
    expect(files.some((f) => f.includes('.failed-'))).toBe(false)
    const reopened = openSqliteConnection(dbPath)
    closeables.push(() => reopened.close())
    expect(getUserVersion(reopened)).toBe(999)
    expect(Number(reopened.prepare('SELECT x FROM t').get()?.x)).toBe(7)
  })

  it('retries at most once when a restored backup hits a deterministic migration failure, keeping backup intact', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'det.sqlite')
    const backupDir = path.join(dir, 'backups')
    mkdirSync(backupDir, { recursive: true })

    const validBackupPath = path.join(backupDir, 'det.v1.1000.sqlite')
    const seed = openSqliteConnection(validBackupPath)
    seed.exec('CREATE TABLE t (x INT); PRAGMA user_version = 1;')
    seed.close()

    writeFileSync(dbPath, 'corrupt')
    let v2Attempts = 0
    const managed = openManagedDatabase(dbPath, {
      name: 'det',
      migrations: [
        sampleMigrations[0],
        {
          version: 2,
          description: 'always fails',
          up() {
            v2Attempts++
            throw new Error('deterministic migration bug')
          },
        },
      ],
      createHandle: (db) => db,
      now: () => 12345,
    })

    expect(managed.ok).toBe(false)
    expect(v2Attempts).toBe(1)
    expect(existsSync(validBackupPath)).toBe(true)
    expect(existsSync(path.join(dir, 'det.failed-12345.sqlite'))).toBe(true)
    if (!managed.ok) {
      expect(managed.degraded.reason).toBe('migration-failed')
    }
  })

  it('quarantineDatabaseFiles moves main DB and -wal/-shm sidecars together and is a no-op when no files exist', async () => {
    const dir = await makeTempDir()
    expect(quarantineDatabaseFiles(path.join(dir, 'missing.sqlite'), 100)).toBeUndefined()

    const dbPath = path.join(dir, 'broken.sqlite')
    writeFileSync(dbPath, 'bad-db')
    writeFileSync(`${dbPath}-wal`, 'bad-wal')
    writeFileSync(`${dbPath}-shm`, 'bad-shm')
    const qPath = quarantineDatabaseFiles(dbPath, 42_000)
    expect(qPath).toBe(path.join(dir, 'broken.failed-42000.sqlite'))
    expect(existsSync(dbPath)).toBe(false)
    expect(existsSync(`${dbPath}-wal`)).toBe(false)
    expect(existsSync(`${dbPath}-shm`)).toBe(false)
    expect(readFileSync(qPath!, 'utf8')).toBe('bad-db')
    expect(readFileSync(`${qPath!}-wal`, 'utf8')).toBe('bad-wal')
    expect(readFileSync(`${qPath!}-shm`, 'utf8')).toBe('bad-shm')
  })
})

describe('bots.sqlite integration with migration framework', () => {
  it('exports BOTS_MIGRATIONS v1..v44 matching BOTS_SCHEMA_VERSION = 44 and upgrades a real v1 database', async () => {
    expect(BOTS_SCHEMA_VERSION).toBe(44)
    expect(BOTS_MIGRATIONS.map((m) => m.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44])
    expect(BOTS_MIGRATIONS.find((m) => m.version === 44)?.destructive).toBeUndefined()
    expect(BOTS_MIGRATIONS.find((m) => m.version === 43)?.destructive).toBeUndefined()
    expect(BOTS_MIGRATIONS.find((m) => m.version === 42)?.destructive).toBeUndefined()
    expect(BOTS_MIGRATIONS.find((m) => m.version === 41)?.destructive).toBeUndefined()
    expect(BOTS_MIGRATIONS.find((m) => m.version === 40)?.destructive).toBe(true)
    expect(BOTS_MIGRATIONS.find((m) => m.version === 6)?.destructive).toBe(true)
    expect(BOTS_MIGRATIONS.find((m) => m.version === 7)?.destructive).toBeUndefined()
    expect(BOTS_MIGRATIONS.find((m) => m.version === 8)?.destructive).toBeUndefined()
    expect(BOTS_MIGRATIONS.find((m) => m.version === 9)?.destructive).toBe(true)
    expect(BOTS_MIGRATIONS.find((m) => m.version === 10)?.destructive).toBeUndefined()
    expect(BOTS_MIGRATIONS.find((m) => m.version === 11)?.destructive).toBeUndefined()
    expect(BOTS_MIGRATIONS.find((m) => m.version === 12)?.destructive).toBeUndefined()
    expect(BOTS_MIGRATIONS.find((m) => m.version === 13)?.destructive).toBeUndefined()
    expect(BOTS_MIGRATIONS.find((m) => m.version === 14)?.destructive).toBeUndefined()
    expect(BOTS_MIGRATIONS.find((m) => m.version === 15)?.destructive).toBeUndefined()
    expect(BOTS_MIGRATIONS.find((m) => m.version === 16)?.destructive).toBeUndefined()
    expect(BOTS_MIGRATIONS.find((m) => m.version === 17)?.destructive).toBeUndefined()
    expect(BOTS_MIGRATIONS.find((m) => m.version === 18)?.destructive).toBeUndefined()
    expect(BOTS_MIGRATIONS.find((m) => m.version === 19)?.destructive).toBeUndefined()
    expect(BOTS_MIGRATIONS.find((m) => m.version === 20)?.destructive).toBeUndefined()
    expect(BOTS_MIGRATIONS.find((m) => m.version === 21)?.destructive).toBeUndefined()
    expect(BOTS_MIGRATIONS.find((m) => m.version === 25)?.destructive).toBeUndefined()

    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'bots.sqlite')
    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, { name: 'bots', migrations: BOTS_MIGRATIONS.slice(0, 1) })
    raw.prepare(
      `INSERT INTO bots (id, name, created_at, updated_at, instructions, access_mode, greeted, unread)
       VALUES (?, ?, ?, ?, ?, 'ask', 0, 0)`,
    ).run('legacy-bot', 'Legacy Bot', 100, 100, 'Old instructions')
    raw.prepare(
      `INSERT INTO bot_messages (bot_id, role, kind, payload, at)
       VALUES (?, 'user', 'text', ?, ?)`,
    ).run('legacy-bot', JSON.stringify({ kind: 'user', text: 'searchable migration token', at: 110 }), 110)
    raw.close()

    const appliedSteps: string[] = []
    const db = openBotsDb(dbPath, {
      afterMigrate: (from, to) => appliedSteps.push(`${from}->${to}`),
    })
    closeables.push(() => db.close())

    expect(db.getSchemaVersion()).toBe(44)
    expect(appliedSteps).toEqual([
      '1->2',
      '2->3',
      '3->4',
      '4->5',
      '5->6',
      '6->7',
      '7->8',
      '8->9',
      '9->10',
      '10->11',
      '11->12',
      '12->13',
      '13->14',
      '14->15',
      '15->16',
      '16->17',
      '17->18',
      '18->19',
      '19->20',
      '20->21',
      '21->22',
      '22->23',
      '23->24',
      '24->25',
      '25->26',
      '26->27',
      '27->28',
      '28->29',
      '29->30',
      '30->31',
      '31->32',
      '32->33',
      '33->34',
      '34->35',
      '35->36',
      '36->37',
      '37->38',
      '38->39',
      '39->40',
      '40->41',
      '41->42',
      '42->43',
      '43->44',
    ])
    expect(db.listBots()).toHaveLength(1)
    expect(db.getBot('legacy-bot')?.adminAccess).toBe(false)
    expect(db.getBot('legacy-bot')?.disabled).toBe(false)
    expect(db.getBot('legacy-bot')?.backend).toBe('pi')
    expect(db.getBot('legacy-bot')?.cliHarnessId).toBeNull()
    expect(db.getBot('legacy-bot')?.about).toBe('Old instructions')
    expect(db.getBot('legacy-bot')?.pinned).toBe(false)
    expect(db.getBot('legacy-bot')?.mcpServers).toEqual([])
    expect(db.searchMessages('legacy-bot', { query: 'searchable' })).toHaveLength(1)
    expect(() => db.verifyFtsIntegrity()).not.toThrow()

    const check = openSqliteConnection(dbPath)
    try {
      expect(hasColumn(check, 'bots', 'access_mode')).toBe(false)
      // v32 introduces the new nullable editable `instructions` column (legacy v1 instructions migrated into `about`).
      expect(hasColumn(check, 'bots', 'instructions')).toBe(true)
      expect(hasColumn(check, 'bots', 'profile')).toBe(false)
      expect(hasColumn(check, 'bot_team_cards', 'labels_json')).toBe(false)
      expect(hasColumn(check, 'bots', 'about')).toBe(true)
      expect(hasColumn(check, 'bots', 'pinned')).toBe(true)
      expect(hasColumn(check, 'bots', 'disabled')).toBe(true)
      expect(hasColumn(check, 'bots', 'mcp_servers')).toBe(true)
      expect(hasColumn(check, 'bots', 'backend')).toBe(true)
      expect(hasColumn(check, 'bots', 'cli_harness_id')).toBe(true)
      expect(hasColumn(check, 'bots', 'cli_model')).toBe(true)
      expect(hasColumn(check, 'bots', 'cli_reasoning_effort')).toBe(true)
      expect(hasColumn(check, 'bots', 'cli_session_id')).toBe(true)
      expect(hasColumn(check, 'bots', 'cli_launch_config')).toBe(true)
      expect(hasColumn(check, 'bot_attachments', 'stored_path')).toBe(true)
      expect(hasColumn(check, 'bot_ai_exchanges', 'trigger_json')).toBe(true)
      expect(hasColumn(check, 'bot_attachments', 'knowledge_id')).toBe(true)
      expect(hasColumn(check, 'bot_knowledge', 'kind')).toBe(true)
      expect(hasColumn(check, 'bot_knowledge', 'name')).toBe(true)
      expect(hasColumn(check, 'bot_knowledge', 'description')).toBe(true)
      expect(hasColumn(check, 'bot_messages', 'tool_name')).toBe(true)
    } finally {
      check.close()
    }
  })

  it('latches degraded mode in createBotsApi, blocks writes, caches alert, and exposes degraded status on list()', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'bots.sqlite')
    writeFileSync(dbPath, 'corrupt bots database bytes')

    const seenAlerts: DatabaseAlert[] = []
    const service = createBotsApi({
      backend: createMinimalBackend(),
      dataDir: () => dir,
      onDatabaseAlert: (alert) => seenAlerts.push(alert),
      emitEvent: () => undefined,
    })
    closeables.push(() => service.shutdown())

    const list1 = await service.api.list()
    expect(list1.bots).toEqual([])
    expect(list1.degraded).toMatchObject({ reason: 'corrupt' })
    expect(seenAlerts).toHaveLength(1)
    expect(listDatabaseAlerts()).toHaveLength(1)

    // Subsequent calls must reuse latched degraded state (no repeated quarantine/alerts).
    const list2 = await service.api.list()
    expect(list2.degraded).toEqual(list1.degraded)
    expect(seenAlerts).toHaveLength(1)

    // Writes are blocked with a clear degraded-mode error.
    await expect(service.api.create({ name: 'Should Fail', about: 'nope' })).rejects.toThrow(/degraded mode/i)
    await expect(service.api.open('any')).rejects.toThrow(/degraded mode/i)
    await expect(service.api.delete('any')).rejects.toThrow(/degraded mode/i)
    await expect(service.api.prompt('any', 'hi')).rejects.toThrow(/degraded mode/i)
    await expect(service.api.markRead('any')).rejects.toThrow(/degraded mode/i)
  })
})
