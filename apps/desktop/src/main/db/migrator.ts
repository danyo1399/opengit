/**
 * Database-agnostic SQLite migration runner.
 *
 * Owns validation, version ordering, newer-version protection, per-migration
 * `BEGIN IMMEDIATE` transaction atomicity, pre-migration `VACUUM INTO` backups,
 * failure sidecars, and per-database backup retention.
 *
 * Note on foreign keys inside migrations: SQLite silently ignores
 * `PRAGMA foreign_keys = OFF` inside a transaction. Table-rebuild migrations
 * that need deferred foreign-key checking should run
 * `PRAGMA defer_foreign_keys = ON;` inside `up(ctx)`.
 */
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { getUserVersion, vacuumInto, withTransaction, type SqliteDatabase } from './sqlite'

/** Signed 32-bit integer maximum enforced by SQLite `PRAGMA user_version`. */
export const MAX_SQLITE_USER_VERSION = 2_147_483_647

const DEFAULT_KEEP_FAILURES = 3

/**
 * Thrown when a database file has a `PRAGMA user_version` higher than the
 * maximum version supported by this application build.
 */
export class DatabaseVersionError extends Error {
  override readonly name = 'DatabaseVersionError'
  readonly databaseName: string
  readonly currentVersion: number
  readonly maxKnownVersion: number

  constructor(databaseName: string, currentVersion: number, maxKnownVersion: number) {
    super(
      `The "${databaseName}" database uses schema version v${currentVersion}, which is newer than this build supports (v${maxKnownVersion}). Upgrade opengit to open it safely.`,
    )
    this.databaseName = databaseName
    this.currentVersion = currentVersion
    this.maxKnownVersion = maxKnownVersion
  }
}

/**
 * Thrown when an individual migration step (or its `afterMigrate` hook) fails.
 * Any earlier migrations in the same run remain committed at `reachedVersion`.
 */
export class MigrationFailedError extends Error {
  override readonly name = 'MigrationFailedError'
  readonly databaseName: string
  readonly fromVersion: number
  readonly reachedVersion: number
  readonly failedVersion: number
  readonly description: string
  readonly backupPath?: string
  override readonly cause: unknown

  constructor(input: {
    databaseName: string
    fromVersion: number
    reachedVersion: number
    failedVersion: number
    description: string
    backupPath?: string
    cause: unknown
  }) {
    const detail = input.cause instanceof Error ? input.cause.message : String(input.cause)
    super(
      `Failed to migrate "${input.databaseName}" from v${input.reachedVersion} to v${input.failedVersion} (${input.description}): ${detail}`,
    )
    this.databaseName = input.databaseName
    this.fromVersion = input.fromVersion
    this.reachedVersion = input.reachedVersion
    this.failedVersion = input.failedVersion
    this.description = input.description
    if (input.backupPath !== undefined) this.backupPath = input.backupPath
    this.cause = input.cause
  }
}

export interface MigrationContext {
  db: SqliteDatabase
  fromVersion: number
  toVersion: number
  log: (message: string) => void
}

export interface Migration {
  /** Strictly positive signed 32-bit integer stored as `PRAGMA user_version`. */
  version: number
  /** Human-readable description for logs and the Application activity log. */
  description: string
  /** May lose data (drop, rewrite, lossy backfill) — triggers pre-migration backup. */
  destructive?: boolean
  /** Arbitrary forward-only migration logic (DDL, backfills, FTS rebuilds). */
  up: (ctx: MigrationContext) => void
}

export type BackupMode = 'none' | 'destructive-only' | 'before-each' | 'always'

export interface BackupOptions {
  mode: BackupMode
  /** Directory storing snapshots; defaults to `<dirname(filePath)>/backups/`. */
  dir?: string
  /** Delete snapshots created during this run if the entire chain succeeds (default: true). */
  removeOnSuccess?: boolean
  /** Failure snapshots retained per database name (default: 3). */
  keepFailures?: number
}

export interface MigratorOptions {
  /** Logical database name used in logs and snapshot filename prefixes (e.g. `"bots"`). */
  name: string
  /** Migration definitions in any order; validated and sorted ascending by `version`. */
  migrations: readonly Migration[]
  /** Database file path (used to derive the default backup dir and skip `:memory:` backups). */
  filePath?: string
  /** Hook invoked after each applied migration commits (outside the migration transaction). */
  afterMigrate?: (from: number, to: number, ctx: MigrationContext) => void
  /** Maximum schema version supported by this build (defaults to max migration version, or 0 if empty). */
  maxKnownVersion?: number
  /** Pre-migration `VACUUM INTO` snapshot options. */
  backup?: BackupOptions
  /** Optional log sink. */
  log?: (message: string) => void
  /** Optional injectable clock (epoch ms) for deterministic tests. */
  now?: () => number
}

export interface MigrationResult {
  from: number
  to: number
  applied: number
  /** Path to the most recent snapshot kept on disk, if any. */
  backupPath?: string
}

export interface FailureMarker {
  name: string
  fromVersion: number
  reachedVersion: number
  failedVersion: number
  error: string
  timestamp: number
}

export interface BackupSnapshotInfo {
  filePath: string
  fileName: string
  version: number
  timestamp: number
  seq: number
  failed: boolean
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Normalize a logical database name for use as a snapshot filename prefix. */
export function sanitizeDatabaseName(name: string): string {
  const trimmed = name.trim()
  if (!trimmed) {
    throw new Error('Database name must not be empty.')
  }
  const safe = trimmed.replace(/[^A-Za-z0-9._-]/g, '_')
  if (!safe || safe === '.' || safe === '..') {
    throw new Error(`Invalid database name: "${name}"`)
  }
  return safe
}

function validateAndSortMigrations(options: MigratorOptions): {
  safeName: string
  sorted: Migration[]
  maxKnownVersion: number
} {
  const safeName = sanitizeDatabaseName(options.name)
  const seen = new Set<number>()
  for (const migration of options.migrations) {
    if (!Number.isInteger(migration.version) || migration.version <= 0 || migration.version > MAX_SQLITE_USER_VERSION) {
      throw new Error(
        `Invalid migration version ${String(migration.version)} for "${options.name}": expected an integer between 1 and ${MAX_SQLITE_USER_VERSION}.`,
      )
    }
    if (seen.has(migration.version)) {
      throw new Error(`Duplicate migration version ${migration.version} for "${options.name}".`)
    }
    seen.add(migration.version)
  }

  const sorted = [...options.migrations].sort((a, b) => a.version - b.version)
  const maxMigrationVersion = sorted.at(-1)?.version ?? 0
  const maxKnownVersion = options.maxKnownVersion ?? maxMigrationVersion

  if (!Number.isInteger(maxKnownVersion) || maxKnownVersion < 0 || maxKnownVersion > MAX_SQLITE_USER_VERSION) {
    throw new Error(
      `Invalid maxKnownVersion ${String(maxKnownVersion)} for "${options.name}": expected an integer between 0 and ${MAX_SQLITE_USER_VERSION}.`,
    )
  }
  if (maxKnownVersion < maxMigrationVersion) {
    throw new Error(
      `maxKnownVersion (${maxKnownVersion}) for "${options.name}" cannot be less than highest migration version (${maxMigrationVersion}).`,
    )
  }

  return { safeName, sorted, maxKnownVersion }
}

function failureSidecarPath(snapshotPath: string): string {
  return `${snapshotPath}.failed.json`
}

/**
 * List backup snapshots belonging to `dbName` under `backupDir`, sorted newest first.
 * Does not include snapshots belonging to other database names.
 */
export function listBackupSnapshots(backupDir: string, dbName: string): BackupSnapshotInfo[] {
  if (!existsSync(backupDir)) return []
  const safeName = sanitizeDatabaseName(dbName)
  const numericPattern = new RegExp(`^${escapeRegExp(safeName)}\\.v(\\d+)\\.(\\d+)(?:-(\\d+))?\\.sqlite$`)
  const fallbackPattern = new RegExp(`^${escapeRegExp(safeName)}\\.v(\\d+)\\.(.+)\\.sqlite$`)

  let entries: string[]
  try {
    entries = readdirSync(backupDir)
  } catch {
    return []
  }

  const snapshots: BackupSnapshotInfo[] = []
  for (const fileName of entries) {
    const numericMatch = numericPattern.exec(fileName)
    if (numericMatch) {
      const filePath = path.join(backupDir, fileName)
      snapshots.push({
        filePath,
        fileName,
        version: Number(numericMatch[1]),
        timestamp: Number(numericMatch[2]),
        seq: numericMatch[3] ? Number(numericMatch[3]) : 0,
        failed: existsSync(failureSidecarPath(filePath)),
      })
      continue
    }

    const fallbackMatch = fallbackPattern.exec(fileName)
    if (fallbackMatch) {
      const filePath = path.join(backupDir, fileName)
      let mtimeMs = 0
      try {
        mtimeMs = statSync(filePath).mtimeMs
      } catch {
        continue
      }
      snapshots.push({
        filePath,
        fileName,
        version: Number(fallbackMatch[1]),
        timestamp: mtimeMs,
        seq: 0,
        failed: existsSync(failureSidecarPath(filePath)),
      })
    }
  }

  snapshots.sort((a, b) => {
    if (b.timestamp !== a.timestamp) return b.timestamp - a.timestamp
    if (b.seq !== a.seq) return b.seq - a.seq
    return b.version - a.version
  })
  return snapshots
}

function nextSnapshotPath(backupDir: string, safeName: string, version: number, timestamp: number): string {
  const base = path.join(backupDir, `${safeName}.v${version}.${timestamp}.sqlite`)
  if (!existsSync(base)) return base
  for (let seq = 1; seq < 100_000; seq++) {
    const candidate = path.join(backupDir, `${safeName}.v${version}.${timestamp}-${seq}.sqlite`)
    if (!existsSync(candidate)) return candidate
  }
  throw new Error(`Could not allocate a collision-safe snapshot path in "${backupDir}".`)
}

function pruneFailureSnapshots(backupDir: string, dbName: string, keepFailures: number): void {
  const failed = listBackupSnapshots(backupDir, dbName).filter((snap) => snap.failed)
  if (failed.length <= keepFailures) return
  for (const victim of failed.slice(keepFailures)) {
    rmSync(victim.filePath, { force: true })
    rmSync(failureSidecarPath(victim.filePath), { force: true })
  }
}

function writeFailureSidecar(snapshotPath: string, marker: FailureMarker): void {
  writeFileSync(failureSidecarPath(snapshotPath), `${JSON.stringify(marker, null, 2)}\n`, 'utf8')
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message || error.name
  return String(error)
}

/**
 * Validate, order, back up, and apply pending forward-only migrations to `db`.
 *
 * Each migration runs alongside its `PRAGMA user_version` bump inside a single
 * `BEGIN IMMEDIATE` transaction so a failure leaves the database consistent at
 * the previous committed version.
 */
export function migrateDatabase(db: SqliteDatabase, options: MigratorOptions): MigrationResult {
  const { safeName, sorted, maxKnownVersion } = validateAndSortMigrations(options)
  const log = options.log ?? (() => undefined)
  const now = options.now ?? Date.now

  const currentVersion = getUserVersion(db)
  if (currentVersion > maxKnownVersion) {
    throw new DatabaseVersionError(options.name, currentVersion, maxKnownVersion)
  }

  const pending = sorted.filter((migration) => migration.version > currentVersion)
  if (pending.length === 0) {
    return { from: currentVersion, to: currentVersion, applied: 0 }
  }

  const backupMode: BackupMode = options.backup?.mode ?? 'destructive-only'
  const removeOnSuccess = options.backup?.removeOnSuccess ?? true
  const rawKeep = options.backup?.keepFailures ?? DEFAULT_KEEP_FAILURES
  const keepFailures = Number.isFinite(rawKeep) ? Math.max(0, Math.floor(rawKeep)) : DEFAULT_KEEP_FAILURES

  const backupDir =
    options.backup?.dir !== undefined
      ? options.backup.dir
      : options.filePath && options.filePath !== ':memory:'
        ? path.join(path.dirname(options.filePath), 'backups')
        : null

  const canBackup = currentVersion > 0 && backupMode !== 'none' && backupDir !== null
  const takenBackups: string[] = []

  const takeSnapshot = (version: number): string => {
    mkdirSync(backupDir!, { recursive: true })
    const snapshotPath = nextSnapshotPath(backupDir!, safeName, version, now())
    const startedAt = Date.now()
    vacuumInto(db, snapshotPath)
    const elapsedMs = Date.now() - startedAt
    log(`created pre-migration snapshot ${path.basename(snapshotPath)} (${elapsedMs}ms)`)
    takenBackups.push(snapshotPath)
    return snapshotPath
  }

  const needsInitialSnapshot =
    canBackup && (backupMode === 'always' || (backupMode === 'destructive-only' && pending.some((m) => m.destructive)))
  if (needsInitialSnapshot) {
    takeSnapshot(currentVersion)
  }

  let reachedVersion = currentVersion
  let applied = 0

  for (const migration of pending) {
    if (canBackup && backupMode === 'before-each') {
      takeSnapshot(reachedVersion)
    }

    const stepFrom = reachedVersion
    const stepTo = migration.version
    const ctx: MigrationContext = {
      db,
      fromVersion: stepFrom,
      toVersion: stepTo,
      log,
    }

    try {
      withTransaction(
        db,
        () => {
          migration.up(ctx)
          db.exec(`PRAGMA user_version = ${stepTo};`)
        },
        'IMMEDIATE',
      )
      reachedVersion = stepTo
      applied++
      options.afterMigrate?.(stepFrom, stepTo, ctx)
    } catch (error) {
      const failedAt = now()
      if (takenBackups.length > 0 && backupDir) {
        const marker: FailureMarker = {
          name: options.name,
          fromVersion: currentVersion,
          reachedVersion,
          failedVersion: stepTo,
          error: errorMessageOf(error),
          timestamp: failedAt,
        }
        for (const snapshotPath of takenBackups) {
          try {
            writeFailureSidecar(snapshotPath, marker)
          } catch (sidecarError) {
            log(`failed to write snapshot sidecar for ${path.basename(snapshotPath)}: ${errorMessageOf(sidecarError)}`)
          }
        }
        try {
          pruneFailureSnapshots(backupDir, options.name, keepFailures)
        } catch (pruneError) {
          log(`failed to prune failure snapshots for ${options.name}: ${errorMessageOf(pruneError)}`)
        }
      }

      throw new MigrationFailedError({
        databaseName: options.name,
        fromVersion: currentVersion,
        reachedVersion,
        failedVersion: stepTo,
        description: migration.description,
        backupPath: takenBackups.at(-1),
        cause: error,
      })
    }
  }

  let keptBackupPath: string | undefined
  if (takenBackups.length > 0) {
    if (removeOnSuccess) {
      for (const snapshotPath of takenBackups) {
        try {
          rmSync(snapshotPath, { force: true })
        } catch (cleanupError) {
          log(`failed to delete pre-migration snapshot ${path.basename(snapshotPath)}: ${errorMessageOf(cleanupError)}`)
        }
      }
    } else {
      keptBackupPath = takenBackups.at(-1)
    }
  }

  return {
    from: currentVersion,
    to: reachedVersion,
    applied,
    ...(keptBackupPath !== undefined ? { backupPath: keptBackupPath } : {}),
  }
}
