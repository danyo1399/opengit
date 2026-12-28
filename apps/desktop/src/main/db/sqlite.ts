/**
 * Shared SQLite driver abstraction and low-level helpers.
 *
 * Uses Node's built-in `node:sqlite` (`DatabaseSync`) with a `better-sqlite3`
 * runtime fallback so profile-scoped databases work in both plain Node and
 * Electron without requiring native addon rebuilds.
 */
import { createRequire } from 'node:module'

export interface SqliteRunResult {
  changes: number | bigint
  lastInsertRowid: number | bigint
}

export interface SqliteStatement {
  run(...params: unknown[]): SqliteRunResult
  get(...params: unknown[]): Record<string, unknown> | undefined
  all(...params: unknown[]): Record<string, unknown>[]
}

export interface SqliteDatabase {
  exec(sql: string): void
  prepare(sql: string): SqliteStatement
  close(): void
}

export interface ConfigureSqliteOptions {
  /** Busy timeout in milliseconds when waiting on SQLite write locks (default: 5000). */
  busyTimeoutMs?: number
}

export type TransactionMode = 'DEFERRED' | 'IMMEDIATE'

export interface IntegrityCheckResult {
  ok: boolean
  messages: string[]
}

const DEFAULT_BUSY_TIMEOUT_MS = 5_000
const require = createRequire(import.meta.url)

/** Open a SQLite database using `node:sqlite`, falling back to `better-sqlite3`. */
export function openSqliteConnection(filePath: string): SqliteDatabase {
  try {
    const sqlite = require('node:sqlite') as { DatabaseSync?: new (filename: string) => SqliteDatabase }
    if (typeof sqlite.DatabaseSync === 'function') {
      return new sqlite.DatabaseSync(filePath)
    }
  } catch {
    // Fall through to better-sqlite3 fallback when node:sqlite is unavailable.
  }

  try {
    const BetterSqlite3 = require('better-sqlite3') as new (filename: string) => SqliteDatabase
    return new BetterSqlite3(filePath)
  } catch (error) {
    throw new Error(
      `No SQLite runtime available (node:sqlite and better-sqlite3 both failed): ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

/**
 * Configure standard connection PRAGMAs (WAL journal mode, foreign key
 * enforcement, and busy timeout). Must be called outside any transaction.
 */
export function configureSqliteConnection(db: SqliteDatabase, options: ConfigureSqliteOptions = {}): void {
  const rawTimeout = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS
  const busyTimeoutMs = Number.isFinite(rawTimeout) && rawTimeout >= 0 ? Math.floor(rawTimeout) : DEFAULT_BUSY_TIMEOUT_MS
  db.exec('PRAGMA journal_mode = WAL;')
  db.exec('PRAGMA foreign_keys = ON;')
  db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`)
}

/** Read `PRAGMA user_version` as a number (defaults to `0`). */
export function getUserVersion(db: SqliteDatabase): number {
  const row = db.prepare('PRAGMA user_version').get()
  return Number(row?.user_version ?? 0)
}

const activeTxDepth = new WeakMap<SqliteDatabase, number>()
let savepointSeq = 0

/**
 * Execute `fn` inside a SQLite transaction, committing on success and rolling
 * back on error. Nested calls on the same connection automatically use SQLite
 * `SAVEPOINT`s so outer transactions remain atomic without throwing
 * `cannot start a transaction within a transaction`.
 * Use `'IMMEDIATE'` for migrations/writes that need to acquire the write lock
 * up front so `busy_timeout` is respected in WAL mode.
 */
export function withTransaction<T>(db: SqliteDatabase, fn: () => T, mode: TransactionMode = 'DEFERRED'): T {
  const depth = activeTxDepth.get(db) ?? 0
  if (depth > 0) {
    const sp = `sp_og_${++savepointSeq}`
    db.exec(`SAVEPOINT ${sp};`)
    activeTxDepth.set(db, depth + 1)
    try {
      const result = fn()
      db.exec(`RELEASE SAVEPOINT ${sp};`)
      return result
    } catch (error) {
      try {
        db.exec(`ROLLBACK TO SAVEPOINT ${sp};`)
        db.exec(`RELEASE SAVEPOINT ${sp};`)
      } catch {
        // Ignore rollback failures if the outer transaction was already closed.
      }
      throw error
    } finally {
      activeTxDepth.set(db, depth)
    }
  }

  db.exec(mode === 'IMMEDIATE' ? 'BEGIN IMMEDIATE;' : 'BEGIN;')
  activeTxDepth.set(db, 1)
  try {
    const result = fn()
    db.exec('COMMIT;')
    return result
  } catch (error) {
    try {
      db.exec('ROLLBACK;')
    } catch {
      // Ignore rollback failures if the transaction was already closed.
    }
    throw error
  } finally {
    activeTxDepth.delete(db)
  }
}

/** Check whether `table` currently contains a column named `column`. */
export function hasColumn(db: SqliteDatabase, table: string, column: string): boolean {
  const escaped = table.replace(/"/g, '""')
  const rows = db.prepare(`PRAGMA table_info("${escaped}")`).all()
  return rows.some((row) => String(row.name) === column)
}

/**
 * Run `PRAGMA integrity_check` and report whether the database is healthy.
 * SQLite reports a healthy database as a single row with `integrity_check = 'ok'`.
 */
export function checkIntegrity(db: SqliteDatabase): IntegrityCheckResult {
  const rows = db.prepare('PRAGMA integrity_check').all()
  const messages = rows.map((row) => {
    if ('integrity_check' in row) return String(row.integrity_check ?? '')
    const values = Object.values(row)
    return values.length > 0 ? String(values[0] ?? '') : ''
  })
  const ok = messages.length === 1 && messages[0].trim().toLowerCase() === 'ok'
  return { ok, messages }
}

/**
 * Write an atomic, compacted, single-file snapshot of `db` to `destinationPath`
 * using a bound `VACUUM INTO ?` statement. Must be called outside any transaction.
 */
export function vacuumInto(db: SqliteDatabase, destinationPath: string): void {
  db.prepare('VACUUM INTO ?').run(destinationPath)
}
