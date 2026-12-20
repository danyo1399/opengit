/**
 * Startup open-with-recovery orchestration for managed SQLite databases.
 *
 * Handles:
 * - Newer-version protection (`user_version > maxKnownVersion`): leaves the
 *   database file untouched on disk and enters degraded mode.
 * - Quarantine of broken database files plus `-wal` / `-shm` sidecars (always
 *   after closing the database handle so Windows file locks are released and
 *   stale WAL frames are never replayed onto a restored snapshot).
 * - Automatic non-destructive copy restore (temp file + atomic rename) from the
 *   newest valid backup passing `PRAGMA integrity_check` with
 *   `user_version <= maxKnownVersion`.
 * - Single-retry open/migrate, then degraded mode (no crash loops).
 */
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import path from 'node:path'
import type { DatabaseAlert } from '../../shared/notifications'
import { recordActivity, recordActivityError } from '../activity'
import { recordDatabaseAlert } from './alerts'
import {
  DatabaseVersionError,
  listBackupSnapshots,
  migrateDatabase,
  MigrationFailedError,
  type BackupOptions,
  type Migration,
  type MigrationContext,
  type MigrationResult,
} from './migrator'
import {
  checkIntegrity,
  configureSqliteConnection,
  getUserVersion,
  openSqliteConnection,
  type SqliteDatabase,
} from './sqlite'

export type DatabaseHealthStatus = 'ok' | 'restored' | 'degraded'
export type DatabaseDegradedReason = 'newer-version' | 'migration-failed' | 'corrupt' | 'open-failed'

export interface ManagedDatabaseDegradedState {
  status: 'degraded'
  reason: DatabaseDegradedReason
  message: string
  currentVersion?: number
  maxKnownVersion?: number
  quarantinePath?: string
  alert: DatabaseAlert
}

export type ManagedDatabaseResult<T> =
  | {
      ok: true
      status: 'ok'
      value: T
      migration: MigrationResult
    }
  | {
      ok: true
      status: 'restored'
      value: T
      migration: MigrationResult
      restoredFrom: string
      quarantinePath?: string
      alert: DatabaseAlert
    }
  | {
      ok: false
      degraded: ManagedDatabaseDegradedState
      error: unknown
    }

export interface OpenManagedDatabaseOptions<T> {
  /** Logical database name used in logs, alerts, and snapshot filenames. */
  name: string
  /** Forward-only migration definitions. */
  migrations: readonly Migration[]
  /** Wrap a configured, migrated `SqliteDatabase` into its typed repository handle. */
  createHandle: (db: SqliteDatabase, filePath: string) => T
  /** Maximum schema version supported by this build (defaults to max migration version, or 0 if empty). */
  maxKnownVersion?: number
  /** Busy timeout in milliseconds (default: 5000). */
  busyTimeoutMs?: number
  /** Pre-migration backup options (defaults to `{ mode: 'destructive-only' }`). */
  backup?: BackupOptions
  /** Run `PRAGMA integrity_check` on open before returning the handle. */
  checkIntegrityOnOpen?: boolean
  /** Hook invoked after each applied migration commits. */
  afterMigrate?: (from: number, to: number, ctx: MigrationContext) => void
  /** Override alert recording (defaults to `recordDatabaseAlert`). */
  onAlert?: (alert: DatabaseAlert) => void
  /** Override activity log recording (defaults to Application-scoped activity log). */
  onActivity?: (entry: { label: string; detail: string; ok: boolean; error?: unknown }) => void
  /** Optional log sink. */
  log?: (message: string) => void
  /** Injectable clock (epoch ms) for deterministic tests. */
  now?: () => number
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message || error.name
  return String(error)
}

function nextQuarantinePath(filePath: string, timestamp: number): string {
  const dir = path.dirname(filePath)
  const ext = path.extname(filePath)
  const stem = path.basename(filePath, ext)
  const base = path.join(dir, `${stem}.failed-${timestamp}${ext}`)
  if (!existsSync(base)) return base
  for (let seq = 1; seq < 100_000; seq++) {
    const candidate = path.join(dir, `${stem}.failed-${timestamp}-${seq}${ext}`)
    if (!existsSync(candidate)) return candidate
  }
  throw new Error(`Could not allocate a quarantine filename for "${filePath}".`)
}

/**
 * Quarantine a broken SQLite database file and its `-wal` / `-shm` sidecars.
 *
 * Never deletes the main database file. Sidecars are moved alongside the
 * quarantined file (falling back to deletion if rename fails) so stale WAL
 * frames are never replayed onto a restored snapshot.
 */
export function quarantineDatabaseFiles(filePath: string, timestamp: number = Date.now()): string | undefined {
  const walPath = `${filePath}-wal`
  const shmPath = `${filePath}-shm`
  const hasMain = existsSync(filePath)
  const hasWal = existsSync(walPath)
  const hasShm = existsSync(shmPath)
  if (!hasMain && !hasWal && !hasShm) return undefined

  const quarantinePath = nextQuarantinePath(filePath, timestamp)
  if (hasMain) {
    renameSync(filePath, quarantinePath)
  }

  for (const suffix of ['-wal', '-shm'] as const) {
    const sidecar = `${filePath}${suffix}`
    if (!existsSync(sidecar)) continue
    try {
      renameSync(sidecar, `${quarantinePath}${suffix}`)
    } catch {
      rmSync(sidecar, { force: true })
    }
  }

  return hasMain ? quarantinePath : undefined
}

function findValidSnapshot(
  backupDir: string,
  dbName: string,
  maxKnownVersion: number,
  log: (message: string) => void,
): { filePath: string; version: number } | null {
  const candidates = listBackupSnapshots(backupDir, dbName)
  for (const candidate of candidates) {
    let db: SqliteDatabase | null = null
    try {
      db = openSqliteConnection(candidate.filePath)
      const version = getUserVersion(db)
      if (version > maxKnownVersion) {
        log(`skipping backup ${candidate.fileName}: schema v${version} > supported v${maxKnownVersion}`)
        continue
      }
      const integrity = checkIntegrity(db)
      if (!integrity.ok) {
        log(`skipping corrupt backup ${candidate.fileName}: ${integrity.messages.join('; ')}`)
        continue
      }
      return { filePath: candidate.filePath, version }
    } catch (error) {
      log(`skipping unreadable backup ${candidate.fileName}: ${errorMessageOf(error)}`)
    } finally {
      try {
        db?.close()
      } catch {
        // Ignore close errors while probing backups.
      }
    }
  }
  return null
}

function copyAtomic(sourcePath: string, targetPath: string): void {
  mkdirSync(path.dirname(targetPath), { recursive: true })
  const tmpPath = `${targetPath}.restore-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}.tmp`
  try {
    copyFileSync(sourcePath, tmpPath)
    renameSync(tmpPath, targetPath)
  } catch (error) {
    rmSync(tmpPath, { force: true })
    throw error
  }
}

function classifyDegradedReason(error: unknown): DatabaseDegradedReason {
  if (error instanceof DatabaseVersionError) return 'newer-version'
  if (error instanceof MigrationFailedError) return 'migration-failed'
  const message = errorMessageOf(error).toLowerCase()
  if (
    message.includes('not a database') ||
    message.includes('corrupt') ||
    message.includes('malformed') ||
    message.includes('integrity check failed')
  ) {
    return 'corrupt'
  }
  return 'open-failed'
}

/**
 * Open, configure, migrate, and recover a profile-scoped SQLite database.
 *
 * Guarantees that broken handles are closed before any quarantine or restore
 * filesystem operation, newer-version files are left untouched on disk, and
 * auto-restore retries at most once before returning degraded mode.
 */
export function openManagedDatabase<T>(filePath: string, options: OpenManagedDatabaseOptions<T>): ManagedDatabaseResult<T> {
  const log = options.log ?? (() => undefined)
  const now = options.now ?? Date.now
  const maxMigrationVersion = options.migrations.reduce((max, m) => (m.version > max ? m.version : max), 0)
  const maxKnownVersion = options.maxKnownVersion ?? maxMigrationVersion

  const emitActivity =
    options.onActivity ??
    ((entry: { label: string; detail: string; ok: boolean; error?: unknown }) => {
      if (entry.ok) {
        recordActivity({
          scope: 'application',
          repoPath: null,
          at: now(),
          label: entry.label,
          detail: entry.detail,
          durationMs: 0,
          ok: true,
          error: '',
        })
      } else {
        recordActivityError({
          scope: 'application',
          repoPath: null,
          at: now(),
          label: entry.label,
          detail: entry.detail,
          error: entry.error ?? entry.detail,
        })
      }
    })

  const emitAlert =
    options.onAlert ??
    ((alert: DatabaseAlert) => {
      recordDatabaseAlert(alert)
    })

  const tryOpenAndMigrate = (): { value: T; migration: MigrationResult } => {
    if (filePath !== ':memory:') {
      mkdirSync(path.dirname(filePath), { recursive: true })
    }
    let db: SqliteDatabase | null = null
    try {
      db = openSqliteConnection(filePath)
      configureSqliteConnection(db, { busyTimeoutMs: options.busyTimeoutMs })
      if (options.checkIntegrityOnOpen) {
        const integrity = checkIntegrity(db)
        if (!integrity.ok) {
          throw new Error(`SQLite integrity check failed for "${options.name}": ${integrity.messages.join('; ')}`)
        }
      }
      const migration = migrateDatabase(db, {
        name: options.name,
        filePath,
        migrations: options.migrations,
        maxKnownVersion: options.maxKnownVersion,
        backup: options.backup ?? { mode: 'destructive-only' },
        afterMigrate: options.afterMigrate,
        log,
        now,
      })
      const value = options.createHandle(db, filePath)
      return { value, migration }
    } catch (error) {
      if (db) {
        try {
          db.close()
        } catch {
          // Ignore close failures after an open/migration error.
        }
      }
      throw error
    }
  }

  try {
    const opened = tryOpenAndMigrate()
    return { ok: true, status: 'ok', value: opened.value, migration: opened.migration }
  } catch (initialError) {
    // 1. Newer-version guard: leave the newer DB file completely untouched on disk.
    if (initialError instanceof DatabaseVersionError) {
      const alert: DatabaseAlert = {
        id: randomUUID(),
        database: options.name,
        severity: 'error',
        kind: 'newer-version',
        title: `${options.name} database requires a newer version`,
        body: initialError.message,
        at: now(),
        currentVersion: initialError.currentVersion,
        maxKnownVersion: initialError.maxKnownVersion,
      }
      emitActivity({
        label: 'Database version unsupported',
        detail: `${options.name} v${initialError.currentVersion} > supported v${initialError.maxKnownVersion}`,
        ok: false,
        error: initialError,
      })
      emitAlert(alert)
      return {
        ok: false,
        degraded: {
          status: 'degraded',
          reason: 'newer-version',
          message: initialError.message,
          currentVersion: initialError.currentVersion,
          maxKnownVersion: initialError.maxKnownVersion,
          alert,
        },
        error: initialError,
      }
    }

    // In-memory databases cannot be quarantined or restored from disk.
    if (filePath === ':memory:') {
      const message = errorMessageOf(initialError)
      const alert: DatabaseAlert = {
        id: randomUUID(),
        database: options.name,
        severity: 'error',
        kind: 'degraded',
        title: `${options.name} database failed to open`,
        body: message,
        at: now(),
      }
      emitActivity({
        label: 'Database open failed',
        detail: options.name,
        ok: false,
        error: initialError,
      })
      emitAlert(alert)
      return {
        ok: false,
        degraded: {
          status: 'degraded',
          reason: classifyDegradedReason(initialError),
          message,
          alert,
        },
        error: initialError,
      }
    }

    // 2. Quarantine the broken file and its `-wal` / `-shm` sidecars.
    let quarantinePath: string | undefined
    try {
      quarantinePath = quarantineDatabaseFiles(filePath, now())
      if (quarantinePath) {
        log(`quarantined broken "${options.name}" database to ${path.basename(quarantinePath)}`)
      }
    } catch (quarantineError) {
      log(`failed to quarantine "${options.name}" database: ${errorMessageOf(quarantineError)}`)
      const message = `Could not quarantine broken "${options.name}" database: ${errorMessageOf(quarantineError)} (original error: ${errorMessageOf(initialError)})`
      const alert: DatabaseAlert = {
        id: randomUUID(),
        database: options.name,
        severity: 'error',
        kind: 'degraded',
        title: `${options.name} database unavailable`,
        body: message,
        at: now(),
      }
      emitActivity({
        label: 'Database recovery failed',
        detail: options.name,
        ok: false,
        error: message,
      })
      emitAlert(alert)
      return {
        ok: false,
        degraded: {
          status: 'degraded',
          reason: classifyDegradedReason(initialError),
          message,
          alert,
        },
        error: initialError,
      }
    }

    // 3. Locate the newest valid backup snapshot (integrity ok, user_version <= maxKnownVersion).
    const backupDir = options.backup?.dir ?? path.join(path.dirname(filePath), 'backups')
    const validSnapshot = findValidSnapshot(backupDir, options.name, maxKnownVersion, log)

    if (validSnapshot) {
      try {
        // Non-destructive atomic copy: preserve the backup in case the single retry also fails.
        copyAtomic(validSnapshot.filePath, filePath)
        const retried = tryOpenAndMigrate()
        const restoredTitle = `Restored ${options.name} database from backup (v${validSnapshot.version})`
        const restoredBody = quarantinePath
          ? `Recovered from ${path.basename(validSnapshot.filePath)}. The previous file was preserved at ${path.basename(quarantinePath)}.`
          : `Recovered from ${path.basename(validSnapshot.filePath)}.`
        const alert: DatabaseAlert = {
          id: randomUUID(),
          database: options.name,
          severity: 'warning',
          kind: 'restored',
          title: restoredTitle,
          body: restoredBody,
          at: now(),
          restoredFrom: validSnapshot.filePath,
          ...(quarantinePath !== undefined ? { quarantinePath } : {}),
        }
        emitActivity({
          label: 'Database restored',
          detail: restoredTitle,
          ok: true,
        })
        emitAlert(alert)
        return {
          ok: true,
          status: 'restored',
          value: retried.value,
          migration: retried.migration,
          restoredFrom: validSnapshot.filePath,
          ...(quarantinePath !== undefined ? { quarantinePath } : {}),
          alert,
        }
      } catch (retryError) {
        const message = `Failed to recover "${options.name}" database from backup ${path.basename(validSnapshot.filePath)}: ${errorMessageOf(retryError)}`
        const alert: DatabaseAlert = {
          id: randomUUID(),
          database: options.name,
          severity: 'error',
          kind: 'degraded',
          title: `${options.name} database recovery failed`,
          body: message,
          at: now(),
          ...(quarantinePath !== undefined ? { quarantinePath } : {}),
        }
        emitActivity({
          label: 'Database recovery failed',
          detail: `${options.name} (retry after restore failed)`,
          ok: false,
          error: retryError,
        })
        emitAlert(alert)
        return {
          ok: false,
          degraded: {
            status: 'degraded',
            reason: classifyDegradedReason(retryError),
            message,
            ...(quarantinePath !== undefined ? { quarantinePath } : {}),
            alert,
          },
          error: retryError,
        }
      }
    }

    // 4. No valid backup available -> enter degraded mode (no writes).
    const reason = classifyDegradedReason(initialError)
    const message = errorMessageOf(initialError)
    const alert: DatabaseAlert = {
      id: randomUUID(),
      database: options.name,
      severity: 'error',
      kind: 'degraded',
      title: `${options.name} database unavailable`,
      body: quarantinePath
        ? `${message} The broken database was moved to ${path.basename(quarantinePath)}.`
        : message,
      at: now(),
      ...(quarantinePath !== undefined ? { quarantinePath } : {}),
    }
    emitActivity({
      label: 'Database unavailable',
      detail: `${options.name} (no valid backup found)`,
      ok: false,
      error: initialError,
    })
    emitAlert(alert)
    return {
      ok: false,
      degraded: {
        status: 'degraded',
        reason,
        message,
        ...(quarantinePath !== undefined ? { quarantinePath } : {}),
        alert,
      },
      error: initialError,
    }
  }
}
