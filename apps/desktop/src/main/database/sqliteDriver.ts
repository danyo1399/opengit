/**
 * SQLite driver built on Node 22+'s built-in `node:sqlite` (`DatabaseSync`).
 *
 * Unlike OpenGit's internal profile database (`apps/desktop/src/main/db/sqlite.ts`),
 * this driver connects to arbitrary user databases and deliberately avoids
 * mutating `journal_mode` or `foreign_keys` PRAGMAs on open.
 */
import { existsSync, promises as fs, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import {
  isBigIntValue,
  isBlobValue,
  serializeCellValue,
  type DatabaseAddColumnInput,
  type DatabaseApplyEditsRequest,
  type DatabaseApplyEditsResult,
  type DatabaseCellValue,
  type DatabaseColumnInfo,
  type DatabaseConnectionConfig,
  type DatabaseCreateIndexInput,
  type DatabaseCreateTableInput,
  type DatabaseDropObjectInput,
  type DatabaseForeignKeyInfo,
  type DatabaseIndexSummary,
  type DatabaseInfo,
  type DatabaseMaintenanceActionId,
  type DatabaseMaintenanceResult,
  type DatabaseQueryColumn,
  type DatabaseQueryResult,
  type DatabaseRenameTableInput,
  type DatabaseRowKey,
  type DatabaseSchemaInfo,
  type DatabaseStatementResult,
  type DatabaseTableDataRequest,
  type DatabaseTableDataResult,
  type DatabaseTableIndexInfo,
  type DatabaseTableStructure,
  type DatabaseTableSummary,
  type DatabaseTestResult,
  type DatabaseTriggerSummary,
  type DatabaseViewSummary,
  type SqliteConnectionConfig,
} from '../../shared/database'
import {
  buildCreateTableSql,
  formatSqlLiteral,
  qualifyName,
  quoteIdentifier,
  splitSqlStatements,
} from '../../shared/sqlUtils'
import type { DatabaseDriver, DatabaseDriverSession } from './driver'

const DEFAULT_MAX_ROWS = 1000
const DEFAULT_BUSY_TIMEOUT_MS = 5000

const require = createRequire(import.meta.url)

interface NativeColumnMeta {
  column?: string | null
  database?: string | null
  name?: string | null
  table?: string | null
  type?: string | null
}

interface NativeStatement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint }
  get(...params: unknown[]): Record<string, unknown> | undefined
  all(...params: unknown[]): unknown[]
  columns?: () => NativeColumnMeta[]
  setReturnArrays?: (enabled: boolean) => void
  iterate?: (...params: unknown[]) => IterableIterator<unknown>
}

interface NativeDatabase {
  exec(sql: string): void
  prepare(sql: string): NativeStatement
  close(): void
}

type DatabaseSyncCtor = new (filename: string, options?: { readOnly?: boolean }) => NativeDatabase

function loadDatabaseSync(): DatabaseSyncCtor {
  try {
    const sqlite = require('node:sqlite') as { DatabaseSync?: DatabaseSyncCtor }
    if (typeof sqlite.DatabaseSync === 'function') {
      return sqlite.DatabaseSync
    }
  } catch (error) {
    throw new Error(`node:sqlite is unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }
  throw new Error('node:sqlite does not export DatabaseSync in this runtime.')
}

function assertSqliteConfig(config: DatabaseConnectionConfig): SqliteConnectionConfig {
  if (config.engine !== 'sqlite') {
    throw new Error(`SQLite driver received unsupported engine "${config.engine}".`)
  }
  if (!config.filePath || !config.filePath.trim()) {
    throw new Error('SQLite database file path is required.')
  }
  return config
}

function openExistingFile(filePath: string, readOnly: boolean, busyTimeoutMs?: number): NativeDatabase {
  if (!existsSync(filePath)) {
    throw new Error(`Database file not found: ${filePath}`)
  }
  const DatabaseSync = loadDatabaseSync()
  const db = new DatabaseSync(filePath, { readOnly })
  if (!readOnly) {
    const timeout =
      typeof busyTimeoutMs === 'number' && Number.isFinite(busyTimeoutMs) && busyTimeoutMs >= 0
        ? Math.floor(busyTimeoutMs)
        : DEFAULT_BUSY_TIMEOUT_MS
    db.exec(`PRAGMA busy_timeout = ${timeout};`)
  }
  return db
}

function toBindValue(value: DatabaseCellValue): unknown {
  if (value === null) return null
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'number' || typeof value === 'string') return value
  if (isBigIntValue(value)) return BigInt(value.value)
  if (isBlobValue(value)) {
    if (value.base64 !== undefined) {
      return Buffer.from(value.base64, 'base64')
    }
    return Buffer.from(value.hexPreview, 'hex')
  }
  return String(value)
}

function mapColumns(stmt: NativeStatement): DatabaseQueryColumn[] {
  if (typeof stmt.columns !== 'function') return []
  return stmt.columns().map((col) => ({
    name: String(col.name ?? col.column ?? ''),
    type: col.type ? String(col.type) : null,
    table: col.table ? String(col.table) : null,
    database: col.database ? String(col.database) : null,
    originColumn: col.column ? String(col.column) : null,
  }))
}

function runSingleStatement(
  db: NativeDatabase,
  sql: string,
  maxRows: number,
): DatabaseStatementResult {
  const start = performance.now()
  const stmt = db.prepare(sql)
  const columns = mapColumns(stmt)

  if (columns.length > 0) {
    const limit = Math.max(1, Math.floor(maxRows))
    const rows: DatabaseCellValue[][] = []
    let truncated = false

    const useArrays = typeof stmt.setReturnArrays === 'function'
    if (useArrays) stmt.setReturnArrays!(true)

    const pushRow = (rawRow: unknown) => {
      if (useArrays && Array.isArray(rawRow)) {
        rows.push(rawRow.map((cell) => serializeCellValue(cell)))
      } else if (rawRow && typeof rawRow === 'object') {
        const record = rawRow as Record<string, unknown>
        rows.push(columns.map((col) => serializeCellValue(record[col.name])))
      }
    }

    if (typeof stmt.iterate === 'function') {
      let count = 0
      for (const rawRow of stmt.iterate()) {
        if (count >= limit) {
          truncated = true
          break
        }
        pushRow(rawRow)
        count++
      }
    } else {
      const all = stmt.all()
      if (all.length > limit) {
        truncated = true
        for (let i = 0; i < limit; i++) pushRow(all[i])
      } else {
        for (const rawRow of all) pushRow(rawRow)
      }
    }

    return {
      sql,
      kind: 'rows',
      columns,
      rows,
      rowCount: rows.length,
      truncated,
      changes: 0,
      lastInsertRowid: null,
      durationMs: Math.round((performance.now() - start) * 100) / 100,
    }
  }

  const runResult = stmt.run()
  const changes = Number(runResult.changes ?? 0)
  const lastInsertRowid =
    runResult.lastInsertRowid !== undefined && runResult.lastInsertRowid !== null
      ? String(runResult.lastInsertRowid)
      : null

  return {
    sql,
    kind: 'mutation',
    columns: [],
    rows: [],
    rowCount: 0,
    truncated: false,
    changes,
    lastInsertRowid,
    durationMs: Math.round((performance.now() - start) * 100) / 100,
  }
}

function readPragmaScalar(db: NativeDatabase, pragmaSql: string): unknown {
  try {
    const rows = db.prepare(pragmaSql).all() as Array<Record<string, unknown>>
    const row = rows[0]
    if (!row) return undefined
    const values = Object.values(row)
    return values[0]
  } catch {
    return undefined
  }
}

function withImmediateTransaction<T>(db: NativeDatabase, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE;')
  try {
    const result = fn()
    db.exec('COMMIT;')
    return result
  } catch (error) {
    try {
      db.exec('ROLLBACK;')
    } catch {
      // Ignore rollback errors if the transaction is already closed.
    }
    throw error
  }
}

function sqliteErrorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object') {
    const err = error as { code?: unknown; errstr?: unknown }
    if (typeof err.errstr === 'string' && err.errstr) return err.errstr
    if (typeof err.code === 'string' && err.code) return err.code
  }
  return undefined
}

class SqliteSession implements DatabaseDriverSession {
  readonly config: SqliteConnectionConfig
  readonly readOnly: boolean
  private db: NativeDatabase | null

  constructor(config: SqliteConnectionConfig, db: NativeDatabase) {
    this.config = config
    this.readOnly = Boolean(config.readOnly)
    this.db = db
  }

  private getDb(): NativeDatabase {
    if (!this.db) throw new Error(`Connection "${this.config.name}" is closed.`)
    return this.db
  }

  private reopen(): NativeDatabase {
    const current = this.db
    let foreignKeys: number | undefined
    if (current) {
      const fk = readPragmaScalar(current, 'PRAGMA foreign_keys')
      if (fk !== undefined) foreignKeys = Number(fk)
      try {
        current.close()
      } catch {
        // Ignore close errors before reopening.
      }
      this.db = null
    }
    const next = openExistingFile(this.config.filePath, this.readOnly, this.config.busyTimeoutMs)
    if (!this.readOnly && foreignKeys !== undefined) {
      next.exec(`PRAGMA foreign_keys = ${foreignKeys !== 0 ? 'ON' : 'OFF'};`)
    }
    this.db = next
    return next
  }

  private assertWritable(action: string): void {
    if (this.readOnly) {
      throw new Error(`Cannot ${action}: connection "${this.config.name}" is read-only.`)
    }
  }

  async getInfo(): Promise<DatabaseInfo> {
    const db = this.getDb()
    const version = String(readPragmaScalar(db, 'SELECT sqlite_version() AS version') ?? 'unknown')
    const journalMode = readPragmaScalar(db, 'PRAGMA journal_mode')
    const pageSize = readPragmaScalar(db, 'PRAGMA page_size')
    const pageCount = readPragmaScalar(db, 'PRAGMA page_count')
    const freelistCount = readPragmaScalar(db, 'PRAGMA freelist_count')
    const encoding = readPragmaScalar(db, 'PRAGMA encoding')
    const foreignKeys = readPragmaScalar(db, 'PRAGMA foreign_keys')
    const userVersion = readPragmaScalar(db, 'PRAGMA user_version')

    let fileSizeBytes: number | undefined
    try {
      fileSizeBytes = statSync(this.config.filePath).size
    } catch {
      fileSizeBytes = undefined
    }

    const schemas = await this.introspect()
    let tableCount = 0
    let viewCount = 0
    let indexCount = 0
    let triggerCount = 0
    for (const schema of schemas) {
      tableCount += schema.tables.filter((t) => !t.isSystem).length
      viewCount += schema.views.filter((v) => !v.isSystem).length
      indexCount += schema.indexes.filter((idx) => !idx.isSystem).length
      triggerCount += schema.triggers.filter((tr) => !tr.isSystem).length
    }

    return {
      engine: 'sqlite',
      version,
      filePath: this.config.filePath,
      fileSizeBytes,
      readOnly: this.readOnly,
      journalMode: journalMode !== undefined ? String(journalMode) : undefined,
      pageSize: pageSize !== undefined ? Number(pageSize) : undefined,
      pageCount: pageCount !== undefined ? Number(pageCount) : undefined,
      freelistCount: freelistCount !== undefined ? Number(freelistCount) : undefined,
      encoding: encoding !== undefined ? String(encoding) : undefined,
      foreignKeys: foreignKeys !== undefined ? Number(foreignKeys) !== 0 : undefined,
      userVersion: userVersion !== undefined ? Number(userVersion) : undefined,
      tableCount,
      viewCount,
      indexCount,
      triggerCount,
    }
  }

  async introspect(): Promise<DatabaseSchemaInfo[]> {
    const db = this.getDb()
    const dbList = db.prepare('PRAGMA database_list').all() as Array<Record<string, unknown>>
    const schemas: DatabaseSchemaInfo[] = []

    for (const entry of dbList) {
      const schemaName = String(entry.name ?? '')
      if (!schemaName) continue
      const masterTable = `${quoteIdentifier(schemaName)}.sqlite_master`
      let rows: Array<Record<string, unknown>>
      try {
        rows = db
          .prepare(`SELECT type, name, tbl_name, sql FROM ${masterTable} ORDER BY type, name`)
          .all() as Array<Record<string, unknown>>
      } catch {
        continue
      }

      if (schemaName === 'temp' && rows.length === 0) continue

      const tables: DatabaseTableSummary[] = []
      const views: DatabaseViewSummary[] = []
      const indexes: DatabaseIndexSummary[] = []
      const triggers: DatabaseTriggerSummary[] = []

      for (const row of rows) {
        const type = String(row.type ?? '')
        const name = String(row.name ?? '')
        const tblName = String(row.tbl_name ?? '')
        const sql = typeof row.sql === 'string' ? row.sql : undefined
        const isSystem = name.startsWith('sqlite_')

        if (type === 'table') {
          tables.push({ schema: schemaName, name, isSystem, sql })
        } else if (type === 'view') {
          views.push({ schema: schemaName, name, isSystem, sql })
        } else if (type === 'index') {
          const unique = sql ? /^\s*CREATE\s+UNIQUE\s+INDEX\b/i.test(sql) : name.startsWith('sqlite_autoindex_')
          indexes.push({ schema: schemaName, name, tableName: tblName, unique, isSystem, sql })
        } else if (type === 'trigger') {
          triggers.push({ schema: schemaName, name, tableName: tblName, isSystem, sql })
        }
      }

      schemas.push({ name: schemaName, tables, views, indexes, triggers })
    }

    return schemas
  }

  async getTableStructure(schema: string | undefined, table: string): Promise<DatabaseTableStructure> {
    const db = this.getDb()
    const targetSchema = schema?.trim() || 'main'
    const masterTable = `${quoteIdentifier(targetSchema)}.sqlite_master`
    const masterRow = db
      .prepare(`SELECT type, sql FROM ${masterTable} WHERE name = ? AND type IN ('table', 'view')`)
      .get(table) as Record<string, unknown> | undefined

    if (!masterRow) {
      throw new Error(`Table or view "${targetSchema}.${table}" not found.`)
    }

    const kind = String(masterRow.type) === 'view' ? 'view' : 'table'
    const ddl = typeof masterRow.sql === 'string' ? masterRow.sql : undefined
    const withoutRowId = kind === 'table' && Boolean(ddl && /\bWITHOUT\s+ROWID\b/i.test(ddl))
    const hasAutoIncrement = kind === 'table' && Boolean(ddl && /\bAUTOINCREMENT\b/i.test(ddl))

    let rawCols: Array<Record<string, unknown>>
    try {
      rawCols = db
        .prepare(`PRAGMA ${quoteIdentifier(targetSchema)}.table_xinfo(${quoteIdentifier(table)})`)
        .all() as Array<Record<string, unknown>>
    } catch {
      rawCols = db
        .prepare(`PRAGMA ${quoteIdentifier(targetSchema)}.table_info(${quoteIdentifier(table)})`)
        .all() as Array<Record<string, unknown>>
    }

    const columns: DatabaseColumnInfo[] = rawCols.map((col) => {
      const pkPos = Number(col.pk ?? 0)
      return {
        cid: Number(col.cid ?? 0),
        name: String(col.name ?? ''),
        type: String(col.type ?? ''),
        notNull: Number(col.notnull ?? 0) !== 0,
        defaultValue: col.dflt_value === null || col.dflt_value === undefined ? null : String(col.dflt_value),
        primaryKeyPosition: pkPos,
        autoIncrement: pkPos > 0 && hasAutoIncrement && /^INTEGER$/i.test(String(col.type ?? '').trim()),
        hidden: col.hidden !== undefined ? Number(col.hidden) : 0,
      }
    })

    const primaryKeyColumns = columns
      .filter((col) => col.primaryKeyPosition > 0)
      .sort((a, b) => a.primaryKeyPosition - b.primaryKeyPosition)
      .map((col) => col.name)

    const rawIndexList = db
      .prepare(`PRAGMA ${quoteIdentifier(targetSchema)}.index_list(${quoteIdentifier(table)})`)
      .all() as Array<Record<string, unknown>>

    const indexSqlMap = new Map<string, string>()
    const indexSqlRows = db
      .prepare(`SELECT name, sql FROM ${masterTable} WHERE type = 'index' AND tbl_name = ?`)
      .all(table) as Array<Record<string, unknown>>
    for (const row of indexSqlRows) {
      if (typeof row.name === 'string' && typeof row.sql === 'string') {
        indexSqlMap.set(row.name, row.sql)
      }
    }

    const indexes: DatabaseTableIndexInfo[] = rawIndexList.map((idx) => {
      const idxName = String(idx.name ?? '')
      const idxCols = db
        .prepare(`PRAGMA ${quoteIdentifier(targetSchema)}.index_info(${quoteIdentifier(idxName)})`)
        .all() as Array<Record<string, unknown>>
      return {
        name: idxName,
        unique: Number(idx.unique ?? 0) !== 0,
        origin: String(idx.origin ?? 'c'),
        partial: Number(idx.partial ?? 0) !== 0,
        columns: idxCols
          .sort((a, b) => Number(a.seqno ?? 0) - Number(b.seqno ?? 0))
          .map((c) => (c.name === null || c.name === undefined ? '<expr>' : String(c.name))),
        sql: indexSqlMap.get(idxName),
      }
    })

    const rawFks = db
      .prepare(`PRAGMA ${quoteIdentifier(targetSchema)}.foreign_key_list(${quoteIdentifier(table)})`)
      .all() as Array<Record<string, unknown>>
    const foreignKeys: DatabaseForeignKeyInfo[] = rawFks.map((fk) => ({
      id: Number(fk.id ?? 0),
      seq: Number(fk.seq ?? 0),
      table: String(fk.table ?? ''),
      from: String(fk.from ?? ''),
      to: fk.to === null || fk.to === undefined ? null : String(fk.to),
      onUpdate: String(fk.on_update ?? 'NO ACTION'),
      onDelete: String(fk.on_delete ?? 'NO ACTION'),
      match: String(fk.match ?? 'NONE'),
    }))

    const rawTriggers = db
      .prepare(`SELECT name, tbl_name, sql FROM ${masterTable} WHERE type = 'trigger' AND tbl_name = ? ORDER BY name`)
      .all(table) as Array<Record<string, unknown>>
    const triggers: DatabaseTriggerSummary[] = rawTriggers.map((tr) => ({
      schema: targetSchema,
      name: String(tr.name ?? ''),
      tableName: String(tr.tbl_name ?? table),
      isSystem: String(tr.name ?? '').startsWith('sqlite_'),
      sql: typeof tr.sql === 'string' ? tr.sql : undefined,
    }))

    let editable = false
    let editBlockedReason: string | undefined
    if (this.readOnly) {
      editBlockedReason = 'Connection is read-only.'
    } else if (kind === 'view') {
      editBlockedReason = 'Views are not directly editable.'
    } else if (primaryKeyColumns.length === 0 && withoutRowId) {
      editBlockedReason = 'WITHOUT ROWID table has no primary key.'
    } else {
      editable = true
    }

    return {
      schema: targetSchema,
      name: table,
      kind,
      columns,
      indexes,
      foreignKeys,
      triggers,
      primaryKeyColumns,
      withoutRowId,
      editable,
      editBlockedReason,
      ddl,
    }
  }

  async executeQuery(sql: string, options: { maxRows?: number } = {}): Promise<DatabaseQueryResult> {
    const db = this.getDb()
    const maxRows = options.maxRows ?? DEFAULT_MAX_ROWS
    const slices = splitSqlStatements(sql)
    const statements: DatabaseStatementResult[] = []
    const totalStart = performance.now()

    for (let i = 0; i < slices.length; i++) {
      const slice = slices[i]
      try {
        statements.push(runSingleStatement(db, slice.sql, maxRows))
      } catch (error) {
        return {
          statements,
          totalDurationMs: Math.round((performance.now() - totalStart) * 100) / 100,
          error: {
            message: error instanceof Error ? error.message : String(error),
            code: sqliteErrorCode(error),
            statementIndex: i,
            sql: slice.sql,
          },
        }
      }
    }

    return {
      statements,
      totalDurationMs: Math.round((performance.now() - totalStart) * 100) / 100,
    }
  }

  async explainQuery(sql: string): Promise<DatabaseStatementResult> {
    const db = this.getDb()
    const slices = splitSqlStatements(sql)
    if (slices.length === 0) {
      throw new Error('No SQL statement to explain.')
    }
    const target = slices[0].sql.replace(/^\s*EXPLAIN\s+QUERY\s+PLAN\s+/i, '')
    return runSingleStatement(db, `EXPLAIN QUERY PLAN ${target}`, DEFAULT_MAX_ROWS)
  }

  async getTableData(request: Omit<DatabaseTableDataRequest, 'connectionId'>): Promise<DatabaseTableDataResult> {
    const db = this.getDb()
    const start = performance.now()
    const structure = await this.getTableStructure(request.schema, request.table)
    const targetSchema = structure.schema
    const qualified = qualifyName(targetSchema, structure.name)

    const visibleColumns = structure.columns.filter((c) => !c.hidden || c.hidden === 0)
    const colNames = new Set(visibleColumns.map((c) => c.name))

    let orderBySql = ''
    if (request.sortColumn) {
      if (!colNames.has(request.sortColumn)) {
        throw new Error(`Invalid sort column "${request.sortColumn}" for table "${structure.name}".`)
      }
      const dir = request.sortDirection === 'desc' ? 'DESC' : 'ASC'
      orderBySql = ` ORDER BY ${quoteIdentifier(request.sortColumn)} ${dir}`
    }

    const whereInput = request.whereClause?.trim() ?? ''
    const whereSql = whereInput ? ` WHERE (${whereInput})` : ''

    const countRow = db.prepare(`SELECT COUNT(*) AS __count FROM ${qualified}${whereSql}`).get() as
      | Record<string, unknown>
      | undefined
    const totalRows = Number(countRow?.__count ?? 0)

    const useRowId = structure.editable && structure.primaryKeyColumns.length === 0 && !structure.withoutRowId
    const selectCols = visibleColumns.map((c) => quoteIdentifier(c.name))
    if (useRowId) selectCols.push('_rowid_ AS __og_rowid__')

    const pageSize = Math.max(1, Math.min(10_000, Math.floor(request.pageSize || 100)))
    const page = Math.max(0, Math.floor(request.page || 0))
    const offset = page * pageSize

    const dataSql = `SELECT ${selectCols.join(', ')} FROM ${qualified}${whereSql}${orderBySql} LIMIT ? OFFSET ?`
    const stmt = db.prepare(dataSql)
    const useArrays = typeof stmt.setReturnArrays === 'function'
    if (useArrays) stmt.setReturnArrays!(true)
    const rawRows = stmt.all(pageSize, offset)

    const pkIndexes = structure.primaryKeyColumns.map((pkName) => visibleColumns.findIndex((c) => c.name === pkName))
    const rows: DatabaseCellValue[][] = []
    const rowKeys: DatabaseRowKey[] = []

    for (const rawRow of rawRows) {
      const fullCells: DatabaseCellValue[] =
        useArrays && Array.isArray(rawRow)
          ? rawRow.map((c) => serializeCellValue(c))
          : (() => {
              const rec = rawRow as Record<string, unknown>
              const arr = visibleColumns.map((c) => serializeCellValue(rec[c.name]))
              if (useRowId) arr.push(serializeCellValue(rec.__og_rowid__))
              return arr
            })()

      const rowCells = useRowId ? fullCells.slice(0, visibleColumns.length) : fullCells
      rows.push(rowCells)

      if (structure.primaryKeyColumns.length > 0 && pkIndexes.every((idx) => idx >= 0)) {
        const values: Record<string, DatabaseCellValue> = {}
        structure.primaryKeyColumns.forEach((pkName, i) => {
          values[pkName] = rowCells[pkIndexes[i]] ?? null
        })
        rowKeys.push({ kind: 'pk', values })
      } else if (useRowId) {
        const rawKey = fullCells[visibleColumns.length]
        if (typeof rawKey === 'number' || typeof rawKey === 'string') {
          rowKeys.push({ kind: 'rowid', rowid: rawKey })
        } else if (isBigIntValue(rawKey)) {
          rowKeys.push({ kind: 'rowid', rowid: rawKey.value })
        } else {
          rowKeys.push({ kind: 'none' })
        }
      } else {
        rowKeys.push({ kind: 'none' })
      }
    }

    const columns: DatabaseQueryColumn[] = visibleColumns.map((c) => ({
      name: c.name,
      type: c.type || null,
      table: structure.name,
      database: targetSchema,
      originColumn: c.name,
    }))

    return {
      schema: targetSchema,
      table: structure.name,
      columns,
      rows,
      rowKeys,
      totalRows,
      page,
      pageSize,
      durationMs: Math.round((performance.now() - start) * 100) / 100,
      editable: structure.editable,
      editBlockedReason: structure.editBlockedReason,
      primaryKeyColumns: structure.primaryKeyColumns,
    }
  }

  async applyTableEdits(request: Omit<DatabaseApplyEditsRequest, 'connectionId'>): Promise<DatabaseApplyEditsResult> {
    const start = performance.now()
    this.assertWritable('modify table rows')
    const structure = await this.getTableStructure(request.schema, request.table)
    if (!structure.editable) {
      throw new Error(structure.editBlockedReason ?? `Table "${structure.name}" is not editable.`)
    }

    const qualified = qualifyName(structure.schema, structure.name)
    const validColumns = new Set(structure.columns.filter((c) => !c.hidden || c.hidden === 0).map((c) => c.name))
    const assertValidColumn = (colName: string) => {
      if (!validColumns.has(colName)) {
        throw new Error(`Invalid column "${colName}" for table "${structure.name}".`)
      }
    }

    const buildWhereFromKey = (
      rowKey: DatabaseRowKey,
    ): { whereSql: string; wherePreview: string; params: unknown[] } => {
      if (rowKey.kind === 'pk') {
        const entries = Object.entries(rowKey.values)
        if (entries.length === 0) throw new Error('Primary key values are missing for row edit.')
        const clauses: string[] = []
        const previewClauses: string[] = []
        const params: unknown[] = []
        for (const [col, val] of entries) {
          assertValidColumn(col)
          if (val === null) {
            clauses.push(`${quoteIdentifier(col)} IS NULL`)
            previewClauses.push(`${quoteIdentifier(col)} IS NULL`)
          } else {
            clauses.push(`${quoteIdentifier(col)} = ?`)
            previewClauses.push(`${quoteIdentifier(col)} = ${formatSqlLiteral(val)}`)
            params.push(toBindValue(val))
          }
        }
        return {
          whereSql: clauses.join(' AND '),
          wherePreview: previewClauses.join(' AND '),
          params,
        }
      }
      if (rowKey.kind === 'rowid') {
        return {
          whereSql: '_rowid_ = ?',
          wherePreview: `_rowid_ = ${typeof rowKey.rowid === 'number' ? rowKey.rowid : formatSqlLiteral(rowKey.rowid)}`,
          params: [rowKey.rowid],
        }
      }
      throw new Error('Cannot identify row for modification without a primary key or rowid.')
    }

    const compiled: Array<{ sql: string; preview: string; params: unknown[] }> = []

    for (const edit of request.edits) {
      if (edit.kind === 'insert') {
        const entries = Object.entries(edit.values)
        if (entries.length === 0) {
          compiled.push({
            sql: `INSERT INTO ${qualified} DEFAULT VALUES`,
            preview: `INSERT INTO ${qualified} DEFAULT VALUES;`,
            params: [],
          })
          continue
        }
        for (const [col] of entries) assertValidColumn(col)
        const colsSql = entries.map(([col]) => quoteIdentifier(col)).join(', ')
        const placeholders = entries.map(() => '?').join(', ')
        const previewVals = entries.map(([, val]) => formatSqlLiteral(val)).join(', ')
        compiled.push({
          sql: `INSERT INTO ${qualified} (${colsSql}) VALUES (${placeholders})`,
          preview: `INSERT INTO ${qualified} (${colsSql}) VALUES (${previewVals});`,
          params: entries.map(([, val]) => toBindValue(val)),
        })
      } else if (edit.kind === 'update') {
        const entries = Object.entries(edit.changes)
        if (entries.length === 0) continue
        for (const [col] of entries) assertValidColumn(col)
        const setSql = entries.map(([col]) => `${quoteIdentifier(col)} = ?`).join(', ')
        const setPreview = entries.map(([col, val]) => `${quoteIdentifier(col)} = ${formatSqlLiteral(val)}`).join(', ')
        const where = buildWhereFromKey(edit.rowKey)
        compiled.push({
          sql: `UPDATE ${qualified} SET ${setSql} WHERE ${where.whereSql}`,
          preview: `UPDATE ${qualified} SET ${setPreview} WHERE ${where.wherePreview};`,
          params: [...entries.map(([, val]) => toBindValue(val)), ...where.params],
        })
      } else if (edit.kind === 'delete') {
        const where = buildWhereFromKey(edit.rowKey)
        compiled.push({
          sql: `DELETE FROM ${qualified} WHERE ${where.whereSql}`,
          preview: `DELETE FROM ${qualified} WHERE ${where.wherePreview};`,
          params: where.params,
        })
      }
    }

    const statements = compiled.map((c) => c.preview)
    if (request.dryRun || compiled.length === 0) {
      return {
        applied: 0,
        statements,
        durationMs: Math.round((performance.now() - start) * 100) / 100,
      }
    }

    const db = this.getDb()
    let applied = 0
    withImmediateTransaction(db, () => {
      for (const item of compiled) {
        const res = db.prepare(item.sql).run(...item.params)
        applied += Number(res.changes ?? 0)
      }
    })

    return {
      applied,
      statements,
      durationMs: Math.round((performance.now() - start) * 100) / 100,
    }
  }

  async createTable(input: Omit<DatabaseCreateTableInput, 'connectionId'>): Promise<string> {
    this.assertWritable('create a table')
    const name = input.name.trim()
    if (!name) throw new Error('Table name is required.')
    if (!input.columns.length) throw new Error('At least one column is required.')
    for (const col of input.columns) {
      if (!col.name.trim()) throw new Error('Every column must have a name.')
    }
    const sql = buildCreateTableSql(input.schema, name, input.columns, input.withoutRowId, 'sqlite')
    this.getDb().exec(sql)
    return sql
  }

  async addColumn(input: Omit<DatabaseAddColumnInput, 'connectionId'>): Promise<string> {
    this.assertWritable('add a column')
    const col = input.column
    if (!col.name.trim()) throw new Error('Column name is required.')
    const parts = [quoteIdentifier(col.name.trim()), col.type.trim() || 'TEXT']
    if (col.notNull) parts.push('NOT NULL')
    if (col.defaultValue !== undefined && col.defaultValue.trim() !== '') {
      parts.push(`DEFAULT ${col.defaultValue.trim()}`)
    }
    const sql = `ALTER TABLE ${qualifyName(input.schema, input.table)} ADD COLUMN ${parts.join(' ')};`
    this.getDb().exec(sql)
    return sql
  }

  async createIndex(input: Omit<DatabaseCreateIndexInput, 'connectionId'>): Promise<string> {
    this.assertWritable('create an index')
    const name = input.name.trim()
    if (!name) throw new Error('Index name is required.')
    if (!input.columns.length) throw new Error('Select at least one column for the index.')
    const uniqueKw = input.unique ? 'UNIQUE ' : ''
    const colsSql = input.columns.map((c) => quoteIdentifier(c)).join(', ')
    const whereSql = input.whereClause?.trim() ? ` WHERE ${input.whereClause.trim()}` : ''
    const sql = `CREATE ${uniqueKw}INDEX ${qualifyName(input.schema, name)} ON ${quoteIdentifier(input.table)} (${colsSql})${whereSql};`
    this.getDb().exec(sql)
    return sql
  }

  async renameTable(input: Omit<DatabaseRenameTableInput, 'connectionId'>): Promise<string> {
    this.assertWritable('rename a table')
    const nextName = input.newName.trim()
    if (!nextName) throw new Error('New table name is required.')
    const sql = `ALTER TABLE ${qualifyName(input.schema, input.table)} RENAME TO ${quoteIdentifier(nextName)};`
    this.getDb().exec(sql)
    return sql
  }

  async dropObject(input: Omit<DatabaseDropObjectInput, 'connectionId'>): Promise<string> {
    this.assertWritable(`drop ${input.kind}`)
    const keyword = input.kind.toUpperCase()
    const sql = `DROP ${keyword} IF EXISTS ${qualifyName(input.schema, input.name)};`
    this.getDb().exec(sql)
    return sql
  }

  async truncateTable(schema: string | undefined, table: string): Promise<number> {
    this.assertWritable('truncate a table')
    const sql = `DELETE FROM ${qualifyName(schema, table)};`
    const res = this.getDb().prepare(sql).run()
    return Number(res.changes ?? 0)
  }

  async runMaintenance(action: DatabaseMaintenanceActionId): Promise<DatabaseMaintenanceResult> {
    const start = performance.now()
    const db = this.getDb()
    const done = (ok: boolean, message: string, details: string[] = []): DatabaseMaintenanceResult => ({
      action,
      ok,
      message,
      details,
      durationMs: Math.round((performance.now() - start) * 100) / 100,
    })

    const readOnlySafe = action === 'integrity-check' || action === 'quick-check' || action === 'foreign-key-check'
    if (!readOnlySafe) {
      this.assertWritable(`run ${action}`)
    }

    const needsFreshHandle =
      action === 'vacuum' ||
      action === 'wal-checkpoint' ||
      action === 'pragma-journal-wal' ||
      action === 'pragma-journal-delete'
    const activeDb = needsFreshHandle ? this.reopen() : db

    switch (action) {
      case 'vacuum':
        activeDb.exec('VACUUM;')
        return done(true, 'Database vacuumed and compacted.')
      case 'analyze':
        activeDb.exec('ANALYZE;')
        return done(true, 'Query planner statistics updated.')
      case 'integrity-check': {
        const rows = activeDb.prepare('PRAGMA integrity_check').all() as Array<Record<string, unknown>>
        const details = rows.map((r) => String(Object.values(r)[0] ?? ''))
        const ok = details.length === 1 && details[0].trim().toLowerCase() === 'ok'
        return done(ok, ok ? 'Integrity check passed: ok.' : `Integrity check reported ${details.length} issue(s).`, details)
      }
      case 'quick-check': {
        const rows = activeDb.prepare('PRAGMA quick_check').all() as Array<Record<string, unknown>>
        const details = rows.map((r) => String(Object.values(r)[0] ?? ''))
        const ok = details.length === 1 && details[0].trim().toLowerCase() === 'ok'
        return done(ok, ok ? 'Quick check passed: ok.' : `Quick check reported ${details.length} issue(s).`, details)
      }
      case 'foreign-key-check': {
        const rows = activeDb.prepare('PRAGMA foreign_key_check').all() as Array<Record<string, unknown>>
        if (rows.length === 0) {
          return done(true, 'Foreign key check passed: no violations.')
        }
        const details = rows.map((r) =>
          `table "${String(r.table ?? '')}", rowid ${String(r.rowid ?? '')} -> parent "${String(r.parent ?? '')}" (fk ${String(r.fkid ?? '')})`,
        )
        return done(false, `Foreign key check found ${rows.length} violation(s).`, details)
      }
      case 'wal-checkpoint': {
        const rows = activeDb.prepare('PRAGMA wal_checkpoint(TRUNCATE)').all() as Array<Record<string, unknown>>
        const row = rows[0]
        const busy = Number(row?.busy ?? 0)
        const log = Number(row?.log ?? 0)
        const checkpointed = Number(row?.checkpointed ?? 0)
        return done(
          busy === 0,
          busy === 0
            ? `WAL checkpoint completed (${checkpointed}/${log} pages).`
            : `WAL checkpoint partially blocked (busy=${busy}, ${checkpointed}/${log} pages).`,
        )
      }
      case 'pragma-journal-wal': {
        const mode = String(readPragmaScalar(activeDb, 'PRAGMA journal_mode = WAL') ?? '')
        return done(mode.toLowerCase() === 'wal', `Journal mode is now "${mode}".`)
      }
      case 'pragma-journal-delete': {
        const mode = String(readPragmaScalar(activeDb, 'PRAGMA journal_mode = DELETE') ?? '')
        return done(mode.toLowerCase() === 'delete', `Journal mode is now "${mode}".`)
      }
      case 'pragma-foreign-keys-on':
        activeDb.exec('PRAGMA foreign_keys = ON;')
        return done(true, 'Foreign key enforcement enabled for this session.')
      case 'pragma-foreign-keys-off':
        activeDb.exec('PRAGMA foreign_keys = OFF;')
        return done(true, 'Foreign key enforcement disabled for this session.')
    }
  }

  async backupToFile(destinationPath: string): Promise<void> {
    const db = this.getDb()
    const resolvedSource = path.resolve(this.config.filePath)
    const resolvedDest = path.resolve(destinationPath)
    if (resolvedSource === resolvedDest) {
      throw new Error('Backup destination cannot be the same as the active database file.')
    }
    await fs.mkdir(path.dirname(resolvedDest), { recursive: true })
    if (existsSync(resolvedDest)) {
      await fs.rm(resolvedDest, { force: true })
    }
    db.prepare('VACUUM INTO ?').run(resolvedDest)
  }

  async close(): Promise<void> {
    if (!this.db) return
    try {
      this.db.close()
    } finally {
      this.db = null
    }
  }
}

export const sqliteDriver: DatabaseDriver = {
  info: {
    engine: 'sqlite',
    label: 'SQLite',
    supported: true,
    description: 'Local file-based SQLite 3 database (powered by built-in node:sqlite)',
    capabilities: {
      schemas: true,
      createDatabaseFile: true,
      readOnlyMode: true,
      explain: true,
      maintenance: [
        'integrity-check',
        'quick-check',
        'foreign-key-check',
        'vacuum',
        'analyze',
        'wal-checkpoint',
        'pragma-journal-wal',
        'pragma-journal-delete',
        'pragma-foreign-keys-on',
        'pragma-foreign-keys-off',
      ],
      inlineEdit: true,
      transactions: true,
    },
  },

  async testConnection(config: DatabaseConnectionConfig): Promise<DatabaseTestResult> {
    const sqliteConfig = assertSqliteConfig(config)
    const start = performance.now()
    let db: NativeDatabase | null = null
    try {
      db = openExistingFile(sqliteConfig.filePath, Boolean(sqliteConfig.readOnly), sqliteConfig.busyTimeoutMs)
      const version = String(readPragmaScalar(db, 'SELECT sqlite_version() AS version') ?? 'unknown')
      return {
        ok: true,
        latencyMs: Math.round((performance.now() - start) * 100) / 100,
        version,
        message: `Connected to SQLite ${version}`,
      }
    } catch (error) {
      return {
        ok: false,
        latencyMs: Math.round((performance.now() - start) * 100) / 100,
        message: error instanceof Error ? error.message : String(error),
      }
    } finally {
      try {
        db?.close()
      } catch {
        // Ignore close errors during test.
      }
    }
  },

  async createDatabase(config: DatabaseConnectionConfig): Promise<void> {
    const sqliteConfig = assertSqliteConfig(config)
    await fs.mkdir(path.dirname(path.resolve(sqliteConfig.filePath)), { recursive: true })
    const DatabaseSync = loadDatabaseSync()
    const db = new DatabaseSync(sqliteConfig.filePath)
    try {
      // Materialize a valid SQLite header on disk.
      db.prepare('PRAGMA user_version').get()
    } finally {
      db.close()
    }
  },

  async connect(config: DatabaseConnectionConfig): Promise<DatabaseDriverSession> {
    const sqliteConfig = assertSqliteConfig(config)
    const db = openExistingFile(sqliteConfig.filePath, Boolean(sqliteConfig.readOnly), sqliteConfig.busyTimeoutMs)
    return new SqliteSession(sqliteConfig, db)
  },
}
