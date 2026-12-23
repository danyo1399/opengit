/**
 * Shared database workbench contracts and pure cell-value helpers.
 * This module must stay free of Node and DOM APIs so it can be shared
 * between main, preload, and renderer processes.
 */

export type DatabaseEngine = 'sqlite' | 'postgres' | 'mysql'

export type DatabaseMaintenanceActionId =
  | 'vacuum'
  | 'analyze'
  | 'integrity-check'
  | 'quick-check'
  | 'foreign-key-check'
  | 'wal-checkpoint'
  | 'pragma-journal-wal'
  | 'pragma-journal-delete'
  | 'pragma-foreign-keys-on'
  | 'pragma-foreign-keys-off'

export interface DatabaseDriverCapabilities {
  schemas: boolean
  createDatabaseFile: boolean
  readOnlyMode: boolean
  explain: boolean
  maintenance: readonly DatabaseMaintenanceActionId[]
  inlineEdit: boolean
  transactions: boolean
}

export interface DatabaseDriverInfo {
  engine: DatabaseEngine
  label: string
  supported: boolean
  description: string
  capabilities: DatabaseDriverCapabilities
}

// ---------------------------------------------------------------------------
// Connection configurations
// ---------------------------------------------------------------------------

export interface DatabaseConnectionBase {
  id: string
  name: string
  engine: DatabaseEngine
  color?: string
  readOnly?: boolean
  createdAt: number
  updatedAt: number
  lastConnectedAt?: number
}

export interface SqliteConnectionConfig extends DatabaseConnectionBase {
  engine: 'sqlite'
  filePath: string
  busyTimeoutMs?: number
}

export interface PostgresConnectionConfig extends DatabaseConnectionBase {
  engine: 'postgres'
  host: string
  port: number
  database: string
  username: string
  ssl?: boolean
}

export interface MysqlConnectionConfig extends DatabaseConnectionBase {
  engine: 'mysql'
  host: string
  port: number
  database: string
  username: string
  ssl?: boolean
}

export type DatabaseConnectionConfig =
  | SqliteConnectionConfig
  | PostgresConnectionConfig
  | MysqlConnectionConfig

export type DatabaseConnectionInput =
  | {
      id?: string
      name: string
      engine: 'sqlite'
      filePath: string
      color?: string
      readOnly?: boolean
      busyTimeoutMs?: number
    }
  | {
      id?: string
      name: string
      engine: 'postgres'
      host: string
      port: number
      database: string
      username: string
      ssl?: boolean
      color?: string
      readOnly?: boolean
    }
  | {
      id?: string
      name: string
      engine: 'mysql'
      host: string
      port: number
      database: string
      username: string
      ssl?: boolean
      color?: string
      readOnly?: boolean
    }

export interface DatabaseConnectionState {
  id: string
  connected: boolean
  version?: string
  error?: string
}

export interface DatabaseTestResult {
  ok: boolean
  latencyMs: number
  version?: string
  message?: string
}

// ---------------------------------------------------------------------------
// Schema introspection models
// ---------------------------------------------------------------------------

export interface DatabaseTableSummary {
  schema: string
  name: string
  isSystem: boolean
  sql?: string
}

export interface DatabaseViewSummary {
  schema: string
  name: string
  isSystem: boolean
  sql?: string
}

export interface DatabaseIndexSummary {
  schema: string
  name: string
  tableName: string
  unique: boolean
  isSystem: boolean
  sql?: string
}

export interface DatabaseTriggerSummary {
  schema: string
  name: string
  tableName: string
  isSystem: boolean
  sql?: string
}

export interface DatabaseSchemaInfo {
  name: string
  tables: DatabaseTableSummary[]
  views: DatabaseViewSummary[]
  indexes: DatabaseIndexSummary[]
  triggers: DatabaseTriggerSummary[]
}

export interface DatabaseColumnInfo {
  cid: number
  name: string
  type: string
  notNull: boolean
  defaultValue: string | null
  primaryKeyPosition: number
  autoIncrement?: boolean
  hidden?: number
}

export interface DatabaseForeignKeyInfo {
  id: number
  seq: number
  table: string
  from: string
  to: string | null
  onUpdate: string
  onDelete: string
  match: string
}

export interface DatabaseTableIndexInfo {
  name: string
  unique: boolean
  origin: string
  partial: boolean
  columns: string[]
  sql?: string
}

export interface DatabaseTableStructure {
  schema: string
  name: string
  kind: 'table' | 'view'
  columns: DatabaseColumnInfo[]
  indexes: DatabaseTableIndexInfo[]
  foreignKeys: DatabaseForeignKeyInfo[]
  triggers: DatabaseTriggerSummary[]
  primaryKeyColumns: string[]
  withoutRowId: boolean
  editable: boolean
  editBlockedReason?: string
  ddl?: string
}

// ---------------------------------------------------------------------------
// IPC-safe cell values & helpers
// ---------------------------------------------------------------------------

export interface DatabaseBlobValue {
  __dbType: 'blob'
  byteLength: number
  hexPreview: string
  base64?: string
}

export interface DatabaseBigIntValue {
  __dbType: 'bigint'
  value: string
}

export type DatabaseCellValue =
  | null
  | string
  | number
  | boolean
  | DatabaseBlobValue
  | DatabaseBigIntValue

export const MAX_BLOB_PREVIEW_BYTES = 32
export const MAX_BLOB_BASE64_BYTES = 64 * 1024

export function isBlobValue(value: unknown): value is DatabaseBlobValue {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { __dbType?: unknown }).__dbType === 'blob' &&
    typeof (value as { byteLength?: unknown }).byteLength === 'number' &&
    typeof (value as { hexPreview?: unknown }).hexPreview === 'string'
  )
}

export function isBigIntValue(value: unknown): value is DatabaseBigIntValue {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { __dbType?: unknown }).__dbType === 'bigint' &&
    typeof (value as { value?: unknown }).value === 'string'
  )
}

function bytesToHex(bytes: Uint8Array, limit: number): string {
  const slice = bytes.length > limit ? bytes.subarray(0, limit) : bytes
  let out = ''
  for (let i = 0; i < slice.length; i++) {
    out += slice[i].toString(16).padStart(2, '0').toUpperCase()
  }
  return out
}

function bytesToBase64(bytes: Uint8Array): string {
  const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  let result = ''
  const len = bytes.length
  for (let i = 0; i < len; i += 3) {
    const a = bytes[i]
    const b = i + 1 < len ? bytes[i + 1] : 0
    const c = i + 2 < len ? bytes[i + 2] : 0
    const triplet = (a << 16) | (b << 8) | c
    result += B64[(triplet >> 18) & 63]
    result += B64[(triplet >> 12) & 63]
    result += i + 1 < len ? B64[(triplet >> 6) & 63] : '='
    result += i + 2 < len ? B64[triplet & 63] : '='
  }
  return result
}

/**
 * Convert a raw value returned by a database driver into a strictly
 * JSON-serializable `DatabaseCellValue` safe to send over Electron IPC.
 */
export function serializeCellValue(raw: unknown): DatabaseCellValue {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'string' || typeof raw === 'boolean') return raw
  if (typeof raw === 'number') {
    if (Number.isNaN(raw)) return 'NaN'
    if (!Number.isFinite(raw)) return raw > 0 ? 'Infinity' : '-Infinity'
    return raw
  }
  if (typeof raw === 'bigint') {
    return { __dbType: 'bigint', value: raw.toString() }
  }
  if (raw instanceof Uint8Array) {
    const blob: DatabaseBlobValue = {
      __dbType: 'blob',
      byteLength: raw.byteLength,
      hexPreview: bytesToHex(raw, MAX_BLOB_PREVIEW_BYTES),
    }
    if (raw.byteLength <= MAX_BLOB_BASE64_BYTES) {
      blob.base64 = bytesToBase64(raw)
    }
    return blob
  }
  if (raw instanceof ArrayBuffer) {
    return serializeCellValue(new Uint8Array(raw))
  }
  if (ArrayBuffer.isView(raw)) {
    return serializeCellValue(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength))
  }
  if (isBlobValue(raw) || isBigIntValue(raw)) {
    return raw
  }
  return String(raw)
}

/** Format a `DatabaseCellValue` as readable display text. */
export function formatCellValue(value: DatabaseCellValue): string {
  if (value === null) return 'NULL'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (isBigIntValue(value)) return value.value
  if (isBlobValue(value)) {
    const suffix = value.byteLength > MAX_BLOB_PREVIEW_BYTES ? '…' : ''
    const preview = value.hexPreview ? ` 0x${value.hexPreview}${suffix}` : ''
    return `[BLOB ${value.byteLength} B]${preview}`
  }
  return String(value)
}

function isIntegerColumnType(columnType?: string): boolean {
  if (!columnType) return false
  return /\b(INT|INTEGER|TINYINT|SMALLINT|MEDIUMINT|BIGINT|INT2|INT8)\b/i.test(columnType)
}

function isRealColumnType(columnType?: string): boolean {
  if (!columnType) return false
  return /\b(REAL|DOUBLE|FLOAT|NUMERIC|DECIMAL)\b/i.test(columnType)
}

/**
 * Convert text entered in an inline grid editor into a typed `DatabaseCellValue`.
 * Numeric coercion is applied only when the column type is numeric and the text
 * parses cleanly without losing precision.
 */
export function parseEditedCellValue(text: string, isNull: boolean, columnType?: string): DatabaseCellValue {
  if (isNull) return null
  const trimmed = text.trim()
  if (trimmed !== '' && isIntegerColumnType(columnType)) {
    if (/^[+-]?\d+$/.test(trimmed)) {
      const asNum = Number(trimmed)
      if (Number.isSafeInteger(asNum)) return asNum
      return { __dbType: 'bigint', value: trimmed.replace(/^\+/, '') }
    }
  }
  if (trimmed !== '' && isRealColumnType(columnType)) {
    if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(trimmed)) {
      const asNum = Number(trimmed)
      if (Number.isFinite(asNum)) return asNum
    }
  }
  return text
}

/** Compare two serialized cell values for edit-tracking equality. */
export function cellValuesEqual(a: DatabaseCellValue, b: DatabaseCellValue): boolean {
  if (a === b) return true
  if (a === null || b === null) return false
  if (isBigIntValue(a) && isBigIntValue(b)) return a.value === b.value
  if (isBlobValue(a) && isBlobValue(b)) {
    return a.byteLength === b.byteLength && a.hexPreview === b.hexPreview && a.base64 === b.base64
  }
  return false
}

// ---------------------------------------------------------------------------
// Queries, browsing, edits, DDL, maintenance, history & exports
// ---------------------------------------------------------------------------

export interface DatabaseQueryColumn {
  name: string
  type: string | null
  table: string | null
  database: string | null
  originColumn?: string | null
}

export interface DatabaseStatementResult {
  sql: string
  kind: 'rows' | 'mutation'
  columns: DatabaseQueryColumn[]
  rows: DatabaseCellValue[][]
  rowCount: number
  truncated: boolean
  changes: number
  lastInsertRowid: string | null
  durationMs: number
}

export interface DatabaseQueryError {
  message: string
  code?: string
  statementIndex: number
  sql: string
}

export interface DatabaseQueryResult {
  statements: DatabaseStatementResult[]
  totalDurationMs: number
  error?: DatabaseQueryError
}

export type DatabaseRowKey =
  | { kind: 'pk'; values: Record<string, DatabaseCellValue> }
  | { kind: 'rowid'; rowid: string | number }
  | { kind: 'none' }

export type DatabaseRowEdit =
  | {
      kind: 'update'
      rowKey: DatabaseRowKey
      changes: Record<string, DatabaseCellValue>
    }
  | {
      kind: 'insert'
      values: Record<string, DatabaseCellValue>
    }
  | {
      kind: 'delete'
      rowKey: DatabaseRowKey
    }

export interface DatabaseTableDataRequest {
  connectionId: string
  schema?: string
  table: string
  page: number
  pageSize: number
  sortColumn?: string | null
  sortDirection?: 'asc' | 'desc'
  whereClause?: string
}

export interface DatabaseTableDataResult {
  schema: string
  table: string
  columns: DatabaseQueryColumn[]
  rows: DatabaseCellValue[][]
  rowKeys: DatabaseRowKey[]
  totalRows: number
  page: number
  pageSize: number
  durationMs: number
  editable: boolean
  editBlockedReason?: string
  primaryKeyColumns: string[]
}

export interface DatabaseApplyEditsRequest {
  connectionId: string
  schema?: string
  table: string
  edits: DatabaseRowEdit[]
  dryRun?: boolean
}

export interface DatabaseApplyEditsResult {
  applied: number
  statements: string[]
  durationMs: number
}

export interface DatabaseColumnDraft {
  name: string
  type: string
  notNull?: boolean
  primaryKey?: boolean
  autoIncrement?: boolean
  unique?: boolean
  defaultValue?: string
}

export interface DatabaseCreateTableInput {
  connectionId: string
  schema?: string
  name: string
  columns: DatabaseColumnDraft[]
  withoutRowId?: boolean
}

export interface DatabaseAddColumnInput {
  connectionId: string
  schema?: string
  table: string
  column: DatabaseColumnDraft
}

export interface DatabaseCreateIndexInput {
  connectionId: string
  schema?: string
  table: string
  name: string
  columns: string[]
  unique?: boolean
  whereClause?: string
}

export interface DatabaseRenameTableInput {
  connectionId: string
  schema?: string
  table: string
  newName: string
}

export type DatabaseObjectKind = 'table' | 'view' | 'index' | 'trigger'

export interface DatabaseDropObjectInput {
  connectionId: string
  schema?: string
  kind: DatabaseObjectKind
  name: string
}

export interface DatabaseInfo {
  engine: DatabaseEngine
  version: string
  filePath?: string
  fileSizeBytes?: number
  readOnly: boolean
  journalMode?: string
  pageSize?: number
  pageCount?: number
  freelistCount?: number
  encoding?: string
  foreignKeys?: boolean
  userVersion?: number
  tableCount: number
  viewCount: number
  indexCount: number
  triggerCount: number
}

export interface DatabaseMaintenanceResult {
  action: DatabaseMaintenanceActionId
  ok: boolean
  message: string
  details: string[]
  durationMs: number
}

export interface DatabaseHistoryEntry {
  id: string
  connectionId: string
  connectionName: string
  sql: string
  at: number
  durationMs: number
  ok: boolean
  rowCount?: number
  changes?: number
  error?: string
}

export interface DatabaseSavedQuery {
  id: string
  name: string
  sql: string
  connectionId?: string
  createdAt: number
  updatedAt: number
}

export type DatabaseExportFormat = 'csv' | 'json' | 'sql-insert'

export interface DatabaseExportRequest {
  format: DatabaseExportFormat
  destinationPath: string
  columns: DatabaseQueryColumn[]
  rows: DatabaseCellValue[][]
  tableName?: string
}

export interface DiscoveredDatabaseFile {
  filePath: string
  repoPath: string
  relativePath: string
  sizeBytes: number
}

export const PLANNED_DATABASE_DRIVERS: readonly DatabaseDriverInfo[] = [
  {
    engine: 'postgres',
    label: 'PostgreSQL',
    supported: false,
    description: 'Network PostgreSQL driver (planned for a future release)',
    capabilities: {
      schemas: true,
      createDatabaseFile: false,
      readOnlyMode: true,
      explain: true,
      maintenance: ['vacuum', 'analyze'],
      inlineEdit: true,
      transactions: true,
    },
  },
  {
    engine: 'mysql',
    label: 'MySQL',
    supported: false,
    description: 'Network MySQL / MariaDB driver (planned for a future release)',
    capabilities: {
      schemas: true,
      createDatabaseFile: false,
      readOnlyMode: true,
      explain: true,
      maintenance: ['analyze'],
      inlineEdit: true,
      transactions: true,
    },
  },
]
