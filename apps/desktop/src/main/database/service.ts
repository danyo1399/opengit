/**
 * Main-process Database service: manages profile-scoped connection metadata,
 * active driver sessions, query history, saved queries, exports, SQL file
 * execution, and repository SQLite file discovery.
 */
import crypto from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { DatabaseApi } from '../../shared/api'
import type {
  DatabaseAddColumnInput,
  DatabaseApplyEditsRequest,
  DatabaseApplyEditsResult,
  DatabaseConnectionConfig,
  DatabaseConnectionInput,
  DatabaseConnectionState,
  DatabaseCreateIndexInput,
  DatabaseCreateTableInput,
  DatabaseDriverInfo,
  DatabaseDropObjectInput,
  DatabaseExportRequest,
  DatabaseHistoryEntry,
  DatabaseInfo,
  DatabaseMaintenanceActionId,
  DatabaseMaintenanceResult,
  DatabaseQueryResult,
  DatabaseRenameTableInput,
  DatabaseSavedQuery,
  DatabaseSchemaInfo,
  DatabaseStatementResult,
  DatabaseTableDataRequest,
  DatabaseTableDataResult,
  DatabaseTableStructure,
  DatabaseTestResult,
  DiscoveredDatabaseFile,
} from '../../shared/database'
import { isSqliteFilePath, serializeExport } from '../../shared/sqlUtils'
import { DatabaseDriverRegistry, type DatabaseDriverSession } from './driver'
import { sqliteDriver } from './sqliteDriver'

const CONNECTIONS_FILE = 'database-connections.json'
const HISTORY_FILE = 'database-history.json'
const SAVED_QUERIES_FILE = 'database-saved-queries.json'
const MAX_HISTORY_ENTRIES = 200
const DISCOVER_MAX_DEPTH = 3

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'out',
  'build',
  'target',
  '.venv',
  '.next',
  'vendor',
  '.turbo',
  '.cache',
])

export interface DatabaseServiceOptions {
  dataDir: () => string
  registry?: DatabaseDriverRegistry
}

export interface DatabaseServiceHandle {
  api: DatabaseApi
  shutdown: () => void
}

async function readJsonFile<T>(filePath: string, fallback: T): Promise<T> {
  try {
    const raw = await fs.readFile(filePath, 'utf8')
    return JSON.parse(raw) as T
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback
    return fallback
  }
}

async function writeJsonAtomic<T>(filePath: string, value: T): Promise<void> {
  const dir = path.dirname(filePath)
  await fs.mkdir(dir, { recursive: true })
  const temp = path.join(dir, `${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`)
  await fs.writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await fs.rename(temp, filePath)
}

function buildConnectionConfig(
  input: DatabaseConnectionInput,
  existing?: DatabaseConnectionConfig,
): DatabaseConnectionConfig {
  const now = Date.now()
  const base = {
    id: existing?.id ?? input.id ?? crypto.randomUUID(),
    name: input.name.trim() || 'Untitled Database',
    color: input.color,
    readOnly: Boolean(input.readOnly),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    lastConnectedAt: existing?.lastConnectedAt,
  }
  if (input.engine === 'sqlite') {
    return {
      ...base,
      engine: 'sqlite',
      filePath: input.filePath.trim(),
      busyTimeoutMs: input.busyTimeoutMs,
    }
  }
  return {
    ...base,
    engine: input.engine,
    host: input.host.trim(),
    port: input.port,
    database: input.database.trim(),
    username: input.username.trim(),
    ssl: input.ssl,
  }
}

export function createDatabaseService(options: DatabaseServiceOptions): DatabaseServiceHandle {
  const registry = options.registry ?? new DatabaseDriverRegistry()
  if (!options.registry) {
    registry.register(sqliteDriver)
  }

  const sessions = new Map<string, DatabaseDriverSession>()
  let writeQueue: Promise<void> = Promise.resolve()

  const enqueueWrite = <T>(fn: () => Promise<T>): Promise<T> => {
    const task = writeQueue.then(fn, fn)
    writeQueue = task.then(() => undefined, () => undefined)
    return task
  }

  const fileFor = (name: string) => path.join(options.dataDir(), name)

  const readConnections = async (): Promise<DatabaseConnectionConfig[]> => {
    const list = await readJsonFile<unknown>(fileFor(CONNECTIONS_FILE), [])
    return Array.isArray(list) ? (list as DatabaseConnectionConfig[]) : []
  }

  const writeConnections = (list: DatabaseConnectionConfig[]) =>
    writeJsonAtomic(fileFor(CONNECTIONS_FILE), list)

  const readHistory = async (): Promise<DatabaseHistoryEntry[]> => {
    const list = await readJsonFile<unknown>(fileFor(HISTORY_FILE), [])
    return Array.isArray(list) ? (list as DatabaseHistoryEntry[]) : []
  }

  const writeHistory = (list: DatabaseHistoryEntry[]) =>
    writeJsonAtomic(fileFor(HISTORY_FILE), list)

  const readSavedQueries = async (): Promise<DatabaseSavedQuery[]> => {
    const list = await readJsonFile<unknown>(fileFor(SAVED_QUERIES_FILE), [])
    return Array.isArray(list) ? (list as DatabaseSavedQuery[]) : []
  }

  const writeSavedQueries = (list: DatabaseSavedQuery[]) =>
    writeJsonAtomic(fileFor(SAVED_QUERIES_FILE), list)

  const recordHistory = async (entry: Omit<DatabaseHistoryEntry, 'id'>): Promise<void> => {
    const next: DatabaseHistoryEntry = {
      ...entry,
      id: crypto.randomUUID(),
    }
    await enqueueWrite(async () => {
      const current = await readHistory()
      const updated = [next, ...current].slice(0, MAX_HISTORY_ENTRIES)
      await writeHistory(updated)
    })
  }

  const getConnectionById = async (id: string): Promise<DatabaseConnectionConfig> => {
    const list = await readConnections()
    const found = list.find((c) => c.id === id)
    if (!found) throw new Error(`Database connection "${id}" not found.`)
    return found
  }

  const closeSession = async (id: string): Promise<void> => {
    const session = sessions.get(id)
    if (!session) return
    sessions.delete(id)
    try {
      await session.close()
    } catch {
      // Ignore close failures on stale sessions.
    }
  }

  const ensureSession = async (connectionId: string): Promise<DatabaseDriverSession> => {
    const existing = sessions.get(connectionId)
    if (existing) return existing
    const config = await getConnectionById(connectionId)
    const driver = registry.get(config.engine)
    const session = await driver.connect(config)
    sessions.set(connectionId, session)
    await enqueueWrite(async () => {
      const list = await readConnections()
      const idx = list.findIndex((c) => c.id === connectionId)
      if (idx >= 0) {
        list[idx] = { ...list[idx], lastConnectedAt: Date.now() }
        await writeConnections(list)
      }
    })
    return session
  }

  const api: DatabaseApi = {
    async listDrivers(): Promise<DatabaseDriverInfo[]> {
      return registry.listDriverInfos()
    },

    async listConnections(): Promise<DatabaseConnectionConfig[]> {
      return readConnections()
    },

    async saveConnection(input: DatabaseConnectionInput): Promise<DatabaseConnectionConfig> {
      return enqueueWrite(async () => {
        const list = await readConnections()
        const idx = input.id ? list.findIndex((c) => c.id === input.id) : -1
        const existing = idx >= 0 ? list[idx] : undefined
        const saved = buildConnectionConfig(input, existing)
        if (idx >= 0) {
          list[idx] = saved
          await closeSession(saved.id)
        } else {
          list.push(saved)
        }
        await writeConnections(list)
        return saved
      })
    },

    async deleteConnection(id: string): Promise<void> {
      await closeSession(id)
      await enqueueWrite(async () => {
        const list = await readConnections()
        await writeConnections(list.filter((c) => c.id !== id))
      })
    },

    async testConnection(input: DatabaseConnectionInput): Promise<DatabaseTestResult> {
      try {
        const driver = registry.get(input.engine)
        const config = buildConnectionConfig(input)
        return await driver.testConnection(config)
      } catch (error) {
        return {
          ok: false,
          latencyMs: 0,
          message: error instanceof Error ? error.message : String(error),
        }
      }
    },

    async createDatabase(input: DatabaseConnectionInput): Promise<DatabaseConnectionConfig> {
      const driver = registry.get(input.engine)
      if (!driver.createDatabase) {
        throw new Error(`Creating a new database file is not supported for engine "${input.engine}".`)
      }
      const tempConfig = buildConnectionConfig(input)
      await driver.createDatabase(tempConfig)
      return api.saveConnection({ ...input, id: tempConfig.id })
    },

    async connect(id: string): Promise<DatabaseConnectionState> {
      try {
        const session = await ensureSession(id)
        const info = await session.getInfo()
        return { id, connected: true, version: info.version }
      } catch (error) {
        return {
          id,
          connected: false,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    },

    async disconnect(id: string): Promise<void> {
      await closeSession(id)
    },

    async getInfo(id: string): Promise<DatabaseInfo> {
      const session = await ensureSession(id)
      return session.getInfo()
    },

    async introspect(id: string): Promise<DatabaseSchemaInfo[]> {
      const session = await ensureSession(id)
      return session.introspect()
    },

    async getTableStructure(id: string, schema: string | undefined, table: string): Promise<DatabaseTableStructure> {
      const session = await ensureSession(id)
      return session.getTableStructure(schema, table)
    },

    async executeQuery(id: string, sql: string, options?: { maxRows?: number }): Promise<DatabaseQueryResult> {
      const session = await ensureSession(id)
      const result = await session.executeQuery(sql, options)
      const lastRows = [...result.statements].reverse().find((s) => s.kind === 'rows')
      const totalChanges = result.statements.reduce((sum, s) => sum + s.changes, 0)
      await recordHistory({
        connectionId: id,
        connectionName: session.config.name,
        sql,
        at: Date.now(),
        durationMs: result.totalDurationMs,
        ok: !result.error,
        rowCount: lastRows?.rowCount,
        changes: totalChanges > 0 ? totalChanges : undefined,
        error: result.error?.message,
      })
      return result
    },

    async explainQuery(id: string, sql: string): Promise<DatabaseStatementResult> {
      const session = await ensureSession(id)
      return session.explainQuery(sql)
    },

    async runSqlFile(id: string, filePath: string, options?: { maxRows?: number }): Promise<DatabaseQueryResult> {
      const sql = await fs.readFile(filePath, 'utf8')
      return api.executeQuery(id, sql, options)
    },

    async getTableData(request: DatabaseTableDataRequest): Promise<DatabaseTableDataResult> {
      const session = await ensureSession(request.connectionId)
      const { connectionId: _id, ...rest } = request
      return session.getTableData(rest)
    },

    async applyTableEdits(request: DatabaseApplyEditsRequest): Promise<DatabaseApplyEditsResult> {
      const session = await ensureSession(request.connectionId)
      const { connectionId: _id, ...rest } = request
      return session.applyTableEdits(rest)
    },

    async createTable(input: DatabaseCreateTableInput): Promise<string> {
      const session = await ensureSession(input.connectionId)
      const { connectionId: _id, ...rest } = input
      return session.createTable(rest)
    },

    async addColumn(input: DatabaseAddColumnInput): Promise<string> {
      const session = await ensureSession(input.connectionId)
      const { connectionId: _id, ...rest } = input
      return session.addColumn(rest)
    },

    async createIndex(input: DatabaseCreateIndexInput): Promise<string> {
      const session = await ensureSession(input.connectionId)
      const { connectionId: _id, ...rest } = input
      return session.createIndex(rest)
    },

    async renameTable(input: DatabaseRenameTableInput): Promise<string> {
      const session = await ensureSession(input.connectionId)
      const { connectionId: _id, ...rest } = input
      return session.renameTable(rest)
    },

    async dropObject(input: DatabaseDropObjectInput): Promise<string> {
      const session = await ensureSession(input.connectionId)
      const { connectionId: _id, ...rest } = input
      return session.dropObject(rest)
    },

    async truncateTable(id: string, schema: string | undefined, table: string): Promise<number> {
      const session = await ensureSession(id)
      return session.truncateTable(schema, table)
    },

    async runMaintenance(id: string, action: DatabaseMaintenanceActionId): Promise<DatabaseMaintenanceResult> {
      const session = await ensureSession(id)
      return session.runMaintenance(action)
    },

    async backupToFile(id: string, destinationPath: string): Promise<void> {
      const session = await ensureSession(id)
      if (!session.backupToFile) {
        throw new Error(`Backups are not supported for engine "${session.config.engine}".`)
      }
      await session.backupToFile(destinationPath)
    },

    async listHistory(): Promise<DatabaseHistoryEntry[]> {
      return readHistory()
    },

    async clearHistory(): Promise<void> {
      await enqueueWrite(() => writeHistory([]))
    },

    async listSavedQueries(): Promise<DatabaseSavedQuery[]> {
      return readSavedQueries()
    },

    async saveQuery(input: { id?: string; name: string; sql: string; connectionId?: string }): Promise<DatabaseSavedQuery> {
      return enqueueWrite(async () => {
        const list = await readSavedQueries()
        const now = Date.now()
        const idx = input.id ? list.findIndex((q) => q.id === input.id) : -1
        if (idx >= 0) {
          const updated: DatabaseSavedQuery = {
            ...list[idx],
            name: input.name.trim() || list[idx].name,
            sql: input.sql,
            connectionId: input.connectionId,
            updatedAt: now,
          }
          list[idx] = updated
          await writeSavedQueries(list)
          return updated
        }
        const created: DatabaseSavedQuery = {
          id: input.id ?? crypto.randomUUID(),
          name: input.name.trim() || 'Untitled query',
          sql: input.sql,
          connectionId: input.connectionId,
          createdAt: now,
          updatedAt: now,
        }
        list.unshift(created)
        await writeSavedQueries(list)
        return created
      })
    },

    async deleteSavedQuery(id: string): Promise<void> {
      await enqueueWrite(async () => {
        const list = await readSavedQueries()
        await writeSavedQueries(list.filter((q) => q.id !== id))
      })
    },

    async exportResults(request: DatabaseExportRequest): Promise<void> {
      const content = serializeExport(request.format, request.columns, request.rows, request.tableName)
      await fs.mkdir(path.dirname(path.resolve(request.destinationPath)), { recursive: true })
      await fs.writeFile(request.destinationPath, content, 'utf8')
    },

    async discoverSqliteFiles(repoPaths: string[]): Promise<DiscoveredDatabaseFile[]> {
      const discovered: DiscoveredDatabaseFile[] = []
      const seenPaths = new Set<string>()

      const walk = async (repoPath: string, currentDir: string, depth: number) => {
        if (depth > DISCOVER_MAX_DEPTH) return
        let entries
        try {
          entries = await fs.readdir(currentDir, { withFileTypes: true })
        } catch {
          return
        }
        for (const entry of entries) {
          if (entry.isDirectory()) {
            if (SKIP_DIRS.has(entry.name)) continue
            await walk(repoPath, path.join(currentDir, entry.name), depth + 1)
          } else if (entry.isFile() && isSqliteFilePath(entry.name)) {
            const fullPath = path.join(currentDir, entry.name)
            const key = path.resolve(fullPath)
            if (seenPaths.has(key)) continue
            seenPaths.add(key)
            try {
              const stat = await fs.stat(fullPath)
              discovered.push({
                filePath: fullPath,
                repoPath,
                relativePath: path.relative(repoPath, fullPath).replace(/\\/g, '/'),
                sizeBytes: stat.size,
              })
            } catch {
              // Skip unreadable files.
            }
          }
        }
      }

      for (const repoPath of repoPaths) {
        if (!repoPath) continue
        await walk(repoPath, repoPath, 0)
      }

      return discovered.sort((a, b) => a.relativePath.localeCompare(b.relativePath))
    },
  }

  return {
    api,
    shutdown: () => {
      for (const [id, session] of sessions.entries()) {
        sessions.delete(id)
        void session.close().catch(() => undefined)
      }
    },
  }
}
