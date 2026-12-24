/**
 * Renderer state store for the Database querying and maintenance workbench.
 * Manages drivers, connections, schema introspection, multi-tab workspace
 * (SQL consoles, table data browsers with staged transactional edits, table
 * structure inspectors, and maintenance logs), query history, saved queries,
 * and repository SQLite file discovery.
 */
import { create } from 'zustand'
import type {
  DatabaseAddColumnInput,
  DatabaseApplyEditsResult,
  DatabaseCellValue,
  DatabaseConnectionConfig,
  DatabaseConnectionInput,
  DatabaseConnectionState,
  DatabaseCreateIndexInput,
  DatabaseCreateTableInput,
  DatabaseDriverInfo,
  DatabaseDropObjectInput,
  DatabaseHistoryEntry,
  DatabaseInfo,
  DatabaseMaintenanceActionId,
  DatabaseMaintenanceResult,
  DatabaseObjectKind,
  DatabaseQueryResult,
  DatabaseRenameTableInput,
  DatabaseRowEdit,
  DatabaseSavedQuery,
  DatabaseSchemaInfo,
  DatabaseStatementResult,
  DatabaseTableDataResult,
  DatabaseTableStructure,
  DiscoveredDatabaseFile,
} from '@shared/database'
import { cellValuesEqual } from '@shared/database'
import { formatSql, quoteIdentifier, statementAtOffset } from '@shared/sqlUtils'
import { api, errorMessage } from '@renderer/api/client'
import { toast } from '@renderer/state/uiStore'
import { baseName } from '@renderer/util/format'
import { samePath } from '@renderer/util/paths'

export interface ConsoleTabState {
  id: string
  kind: 'console'
  title: string
  connectionId: string | null
  sql: string
  maxRows: number
  running: boolean
  result: DatabaseQueryResult | null
  explainResult: DatabaseStatementResult | null
  activeResultIndex: number // -1 = explain, -2 = messages, >= 0 = statement index
  historyOpen: boolean
}

export interface TableDataTabState {
  id: string
  kind: 'table-data'
  title: string
  connectionId: string
  schema: string
  table: string
  page: number
  pageSize: number
  sortColumn: string | null
  sortDirection: 'asc' | 'desc'
  whereClause: string
  appliedWhereClause: string
  data: DatabaseTableDataResult | null
  loading: boolean
  error: string | null
  /** Staged updates keyed by row index -> column name -> new cell value. */
  pendingUpdates: Record<number, Record<string, DatabaseCellValue>>
  /** Staged deletes as row indexes. */
  pendingDeletes: number[]
  /** Staged inserts as column name -> value maps. */
  pendingInserts: Array<Record<string, DatabaseCellValue>>
  submitting: boolean
}

export type StructureSubTab = 'columns' | 'indexes' | 'foreign-keys' | 'triggers' | 'ddl'

export interface TableStructureTabState {
  id: string
  kind: 'table-structure'
  title: string
  connectionId: string
  schema: string
  table: string
  structure: DatabaseTableStructure | null
  loading: boolean
  error: string | null
  activeSubTab: StructureSubTab
}

export interface MaintenanceLogEntry {
  id: string
  at: number
  result: DatabaseMaintenanceResult
}

export interface MaintenanceTabState {
  id: string
  kind: 'maintenance'
  title: string
  connectionId: string
  info: DatabaseInfo | null
  loading: boolean
  error: string | null
  runningAction: DatabaseMaintenanceActionId | null
  log: MaintenanceLogEntry[]
}

export type DatabaseWorkspaceTab =
  | ConsoleTabState
  | TableDataTabState
  | TableStructureTabState
  | MaintenanceTabState

let nextTabSeq = 1
function makeTabId(prefix: string): string {
  return `${prefix}-${Date.now()}-${nextTabSeq++}`
}

export function structureCacheKey(connectionId: string, schema: string, table: string): string {
  return `${connectionId}::${schema}::${table}`
}

export function countPendingTableEdits(tab: TableDataTabState): number {
  let updates = 0
  for (const rowChanges of Object.values(tab.pendingUpdates)) {
    updates += Object.keys(rowChanges).length
  }
  return updates + tab.pendingDeletes.length + tab.pendingInserts.length
}

export function buildPendingRowEdits(tab: TableDataTabState): DatabaseRowEdit[] {
  const edits: DatabaseRowEdit[] = []
  const data = tab.data
  if (!data) return edits

  const deletedSet = new Set(tab.pendingDeletes)

  for (const [rowIdxStr, changes] of Object.entries(tab.pendingUpdates)) {
    const rowIdx = Number(rowIdxStr)
    if (deletedSet.has(rowIdx)) continue
    const rowKey = data.rowKeys[rowIdx]
    if (!rowKey || rowKey.kind === 'none') continue
    if (Object.keys(changes).length === 0) continue
    edits.push({ kind: 'update', rowKey, changes })
  }

  for (const rowIdx of tab.pendingDeletes) {
    const rowKey = data.rowKeys[rowIdx]
    if (!rowKey || rowKey.kind === 'none') continue
    edits.push({ kind: 'delete', rowKey })
  }

  for (const values of tab.pendingInserts) {
    edits.push({ kind: 'insert', values })
  }

  return edits
}

export interface DatabaseState {
  drivers: DatabaseDriverInfo[]
  connections: DatabaseConnectionConfig[]
  connectionStates: Record<string, DatabaseConnectionState>
  schemasByConnection: Record<string, DatabaseSchemaInfo[]>
  tableStructures: Record<string, DatabaseTableStructure>
  history: DatabaseHistoryEntry[]
  savedQueries: DatabaseSavedQuery[]
  discoveredFiles: DiscoveredDatabaseFile[]
  discovering: boolean
  selectedConnectionId: string | null
  expandedNodes: Record<string, boolean>
  showSystemObjects: boolean
  tabs: DatabaseWorkspaceTab[]
  activeTabId: string | null
  hydrated: boolean

  hydrate: () => Promise<void>
  discoverFromRepos: (repoPaths: string[]) => Promise<void>
  openSqliteFile: (filePath: string) => Promise<void>

  setSelectedConnection: (id: string | null) => void
  toggleNodeExpanded: (nodeKey: string) => void
  setNodeExpanded: (nodeKey: string, expanded: boolean) => void
  setShowSystemObjects: (show: boolean) => void

  saveConnection: (input: DatabaseConnectionInput, options?: { connect?: boolean }) => Promise<DatabaseConnectionConfig>
  createSqliteDatabase: (input: DatabaseConnectionInput) => Promise<DatabaseConnectionConfig>
  deleteConnection: (id: string) => Promise<void>
  connect: (id: string) => Promise<boolean>
  disconnect: (id: string) => Promise<void>
  disconnectAll: () => Promise<void>
  refreshSchema: (id: string) => Promise<void>
  loadTableStructure: (connectionId: string, schema: string, table: string, force?: boolean) => Promise<DatabaseTableStructure | null>

  openConsole: (connectionId?: string | null, initialSql?: string, title?: string) => string
  openTableData: (connectionId: string, schema: string, table: string) => string
  openTableStructure: (connectionId: string, schema: string, table: string, subTab?: StructureSubTab) => string
  openMaintenance: (connectionId: string) => string
  closeTab: (tabId: string) => void
  setActiveTab: (tabId: string) => void
  updateConsoleTab: (tabId: string, patch: Partial<ConsoleTabState>) => void
  updateTableDataTab: (tabId: string, patch: Partial<TableDataTabState>) => void
  updateTableStructureTab: (tabId: string, patch: Partial<TableStructureTabState>) => void

  runConsoleQuery: (
    tabId: string,
    mode: 'all' | 'selection' | 'cursor',
    options?: { selectionText?: string; cursorOffset?: number },
  ) => Promise<void>
  explainConsoleQuery: (
    tabId: string,
    options?: { selectionText?: string; cursorOffset?: number },
  ) => Promise<void>
  formatConsoleSql: (tabId: string) => void
  runSqlFileInConsole: (tabId: string, filePath: string) => Promise<void>

  loadTableData: (tabId: string, overrides?: Partial<Pick<TableDataTabState, 'page' | 'pageSize' | 'sortColumn' | 'sortDirection' | 'appliedWhereClause' | 'whereClause'>>) => Promise<void>
  stageCellUpdate: (tabId: string, rowIndex: number, columnName: string, value: DatabaseCellValue) => void
  stageRowInsert: (tabId: string) => void
  updateStagedInsertCell: (tabId: string, insertIndex: number, columnName: string, value: DatabaseCellValue) => void
  removeStagedInsert: (tabId: string, insertIndex: number) => void
  toggleRowDelete: (tabId: string, rowIndex: number) => void
  revertTableEdits: (tabId: string) => void
  previewTableEdits: (tabId: string) => Promise<string[] | null>
  commitTableEdits: (tabId: string) => Promise<DatabaseApplyEditsResult | null>

  createTable: (input: DatabaseCreateTableInput) => Promise<string>
  addColumn: (input: DatabaseAddColumnInput) => Promise<string>
  createIndex: (input: DatabaseCreateIndexInput) => Promise<string>
  renameTable: (input: DatabaseRenameTableInput) => Promise<string>
  dropObject: (input: DatabaseDropObjectInput) => Promise<string>
  truncateTable: (connectionId: string, schema: string, table: string) => Promise<number>
  refreshMaintenanceInfo: (tabId: string) => Promise<void>
  runMaintenance: (tabId: string, action: DatabaseMaintenanceActionId) => Promise<DatabaseMaintenanceResult | null>
  backupDatabase: (connectionId: string, destinationPath: string) => Promise<void>

  refreshHistory: () => Promise<void>
  clearHistory: () => Promise<void>
  refreshSavedQueries: () => Promise<void>
  saveQuery: (input: { id?: string; name: string; sql: string; connectionId?: string }) => Promise<DatabaseSavedQuery>
  deleteSavedQuery: (id: string) => Promise<void>
}

export const useDatabase = create<DatabaseState>()((set, get) => {
  const patchTab = <T extends DatabaseWorkspaceTab>(tabId: string, updater: (tab: T) => T) => {
    set((state) => ({
      tabs: state.tabs.map((t) => (t.id === tabId ? updater(t as T) : t)),
    }))
  }

  const markConnected = (id: string) => {
    if (get().connectionStates[id]?.connected) return
    set((prev) => ({
      connectionStates: { ...prev.connectionStates, [id]: { id, connected: true } },
    }))
  }

  return {
    drivers: [],
    connections: [],
    connectionStates: {},
    schemasByConnection: {},
    tableStructures: {},
    history: [],
    savedQueries: [],
    discoveredFiles: [],
    discovering: false,
    selectedConnectionId: null,
    expandedNodes: {},
    showSystemObjects: false,
    tabs: [],
    activeTabId: null,
    hydrated: false,

    hydrate: async () => {
      try {
        const [drivers, connections, history, savedQueries] = await Promise.all([
          api.database.listDrivers(),
          api.database.listConnections(),
          api.database.listHistory(),
          api.database.listSavedQueries(),
        ])
        set((state) => ({
          drivers,
          connections,
          history,
          savedQueries,
          selectedConnectionId: state.selectedConnectionId ?? connections[0]?.id ?? null,
          hydrated: true,
        }))
      } catch (error) {
        set({ hydrated: true })
        toast('error', 'Could not load database workspace', errorMessage(error))
      }
    },

    discoverFromRepos: async (repoPaths) => {
      if (repoPaths.length === 0) {
        set({ discoveredFiles: [] })
        return
      }
      set({ discovering: true })
      try {
        const discoveredFiles = await api.database.discoverSqliteFiles(repoPaths)
        set({ discoveredFiles, discovering: false })
      } catch {
        set({ discovering: false })
      }
    },

    openSqliteFile: async (filePath) => {
      if (!get().hydrated) {
        await get().hydrate()
      }
      const existing = get().connections.find(
        (c): c is Extract<DatabaseConnectionConfig, { engine: 'sqlite' }> =>
          c.engine === 'sqlite' && samePath(c.filePath, filePath),
      )
      let conn: DatabaseConnectionConfig
      if (existing) {
        conn = existing
      } else {
        const name = baseName(filePath).replace(/\.(sqlite3?|db3?|s3db)$/i, '') || baseName(filePath)
        conn = await get().saveConnection(
          {
            name,
            engine: 'sqlite',
            filePath,
            readOnly: false,
          },
          { connect: false },
        )
      }
      set((state) => ({
        selectedConnectionId: conn.id,
        expandedNodes: { ...state.expandedNodes, [`conn:${conn.id}`]: true },
      }))
      const ok = await get().connect(conn.id)
      if (!ok) return
      const schemas = get().schemasByConnection[conn.id] ?? []
      const firstSchema = schemas[0]
      if (firstSchema) {
        set((state) => ({
          expandedNodes: {
            ...state.expandedNodes,
            [`conn:${conn.id}`]: true,
            [`schema:${conn.id}:${firstSchema.name}`]: true,
            [`folder:${conn.id}:${firstSchema.name}:tables`]: true,
          },
        }))
      }
      const firstTable = firstSchema?.tables.find((t) => !t.isSystem)
      if (firstTable) {
        get().openTableData(conn.id, firstTable.schema, firstTable.name)
      } else {
        get().openConsole(conn.id)
      }
    },

    setSelectedConnection: (id) => set({ selectedConnectionId: id }),

    toggleNodeExpanded: (nodeKey) =>
      set((state) => ({
        expandedNodes: { ...state.expandedNodes, [nodeKey]: !state.expandedNodes[nodeKey] },
      })),

    setNodeExpanded: (nodeKey, expanded) =>
      set((state) => ({
        expandedNodes: { ...state.expandedNodes, [nodeKey]: expanded },
      })),

    setShowSystemObjects: (show) => set({ showSystemObjects: show }),

    saveConnection: async (input, options = {}) => {
      const saved = await api.database.saveConnection(input)
      set((state) => {
        const exists = state.connections.some((c) => c.id === saved.id)
        const connections = exists
          ? state.connections.map((c) => (c.id === saved.id ? saved : c))
          : [...state.connections, saved]
        return {
          connections,
          selectedConnectionId: saved.id,
          expandedNodes: { ...state.expandedNodes, [`conn:${saved.id}`]: true },
        }
      })
      if (options.connect !== false) {
        await get().connect(saved.id)
      }
      return saved
    },

    createSqliteDatabase: async (input) => {
      const saved = await api.database.createDatabase(input)
      set((state) => ({
        connections: [...state.connections.filter((c) => c.id !== saved.id), saved],
        selectedConnectionId: saved.id,
        expandedNodes: { ...state.expandedNodes, [`conn:${saved.id}`]: true },
      }))
      await get().connect(saved.id)
      return saved
    },

    deleteConnection: async (id) => {
      await api.database.deleteConnection(id)
      set((state) => {
        const nextConnections = state.connections.filter((c) => c.id !== id)
        const nextStates = { ...state.connectionStates }
        delete nextStates[id]
        const nextSchemas = { ...state.schemasByConnection }
        delete nextSchemas[id]
        const nextTabs = state.tabs.filter((t) => t.connectionId !== id)
        const nextActive = nextTabs.some((t) => t.id === state.activeTabId)
          ? state.activeTabId
          : (nextTabs.at(-1)?.id ?? null)
        return {
          connections: nextConnections,
          connectionStates: nextStates,
          schemasByConnection: nextSchemas,
          tabs: nextTabs,
          activeTabId: nextActive,
          selectedConnectionId: state.selectedConnectionId === id ? (nextConnections[0]?.id ?? null) : state.selectedConnectionId,
        }
      })
    },

    connect: async (id) => {
      const state = await api.database.connect(id)
      set((prev) => ({
        connectionStates: { ...prev.connectionStates, [id]: state },
      }))
      if (!state.connected) {
        toast('error', 'Connection failed', state.error)
        return false
      }
      await get().refreshSchema(id)
      return true
    },

    disconnect: async (id) => {
      await api.database.disconnect(id)
      set((prev) => ({
        connectionStates: { ...prev.connectionStates, [id]: { id, connected: false } },
        expandedNodes: { ...prev.expandedNodes, [`conn:${id}`]: false },
      }))
    },

    disconnectAll: async () => {
      const connectedIds = Object.entries(get().connectionStates)
        .filter(([, state]) => state.connected)
        .map(([id]) => id)
      if (connectedIds.length === 0) return
      set((prev) => {
        const connectionStates = { ...prev.connectionStates }
        const expandedNodes = { ...prev.expandedNodes }
        for (const id of connectedIds) {
          connectionStates[id] = { id, connected: false }
          expandedNodes[`conn:${id}`] = false
        }
        return { connectionStates, expandedNodes }
      })
      await Promise.all(connectedIds.map((id) => api.database.disconnect(id).catch(() => undefined)))
    },

    refreshSchema: async (id) => {
      try {
        const schemas = await api.database.introspect(id)
        set((prev) => {
          const expanded = { ...prev.expandedNodes, [`conn:${id}`]: true }
          for (const schema of schemas) {
            const schemaKey = `schema:${id}:${schema.name}`
            if (expanded[schemaKey] === undefined) {
              expanded[schemaKey] = schema.name === 'main'
            }
            const tablesKey = `folder:${id}:${schema.name}:tables`
            if (expanded[tablesKey] === undefined) {
              expanded[tablesKey] = true
            }
          }
          // Invalidate cached structures for this connection so expanded tables reload fresh columns.
          const nextStructures: Record<string, DatabaseTableStructure> = {}
          const prefix = `${id}::`
          for (const [k, v] of Object.entries(prev.tableStructures)) {
            if (!k.startsWith(prefix)) nextStructures[k] = v
          }
          return {
            schemasByConnection: { ...prev.schemasByConnection, [id]: schemas },
            tableStructures: nextStructures,
            expandedNodes: expanded,
          }
        })
      } catch (error) {
        toast('error', 'Schema refresh failed', errorMessage(error))
      }
    },

    loadTableStructure: async (connectionId, schema, table, force = false) => {
      const key = structureCacheKey(connectionId, schema, table)
      if (!force && get().tableStructures[key]) {
        return get().tableStructures[key]
      }
      try {
        const structure = await api.database.getTableStructure(connectionId, schema, table)
        set((prev) => ({
          tableStructures: { ...prev.tableStructures, [key]: structure },
        }))
        return structure
      } catch (error) {
        toast('error', `Could not inspect "${table}"`, errorMessage(error))
        return null
      }
    },

    openConsole: (connectionId, initialSql, title) => {
      const connId = connectionId ?? get().selectedConnectionId ?? get().connections[0]?.id ?? null
      const consoleCount = get().tabs.filter((t) => t.kind === 'console').length
      const conn = connId ? get().connections.find((c) => c.id === connId) : undefined
      const tab: ConsoleTabState = {
        id: makeTabId('console'),
        kind: 'console',
        title: title ?? (conn ? `${conn.name} console${consoleCount > 0 ? ` ${consoleCount + 1}` : ''}` : `Console ${consoleCount + 1}`),
        connectionId: connId,
        sql: initialSql ?? '',
        maxRows: 1000,
        running: false,
        result: null,
        explainResult: null,
        activeResultIndex: 0,
        historyOpen: false,
      }
      set((state) => ({
        tabs: [...state.tabs, tab],
        activeTabId: tab.id,
        selectedConnectionId: connId ?? state.selectedConnectionId,
      }))
      return tab.id
    },

    openTableData: (connectionId, schema, table) => {
      const existing = get().tabs.find(
        (t): t is TableDataTabState =>
          t.kind === 'table-data' && t.connectionId === connectionId && t.schema === schema && t.table === table,
      )
      if (existing) {
        set({ activeTabId: existing.id, selectedConnectionId: connectionId })
        return existing.id
      }
      const tab: TableDataTabState = {
        id: makeTabId('data'),
        kind: 'table-data',
        title: table,
        connectionId,
        schema,
        table,
        page: 0,
        pageSize: 100,
        sortColumn: null,
        sortDirection: 'asc',
        whereClause: '',
        appliedWhereClause: '',
        data: null,
        loading: true,
        error: null,
        pendingUpdates: {},
        pendingDeletes: [],
        pendingInserts: [],
        submitting: false,
      }
      set((state) => ({
        tabs: [...state.tabs, tab],
        activeTabId: tab.id,
        selectedConnectionId: connectionId,
      }))
      void get().loadTableData(tab.id)
      return tab.id
    },

    openTableStructure: (connectionId, schema, table, subTab = 'columns') => {
      const existing = get().tabs.find(
        (t): t is TableStructureTabState =>
          t.kind === 'table-structure' && t.connectionId === connectionId && t.schema === schema && t.table === table,
      )
      if (existing) {
        patchTab<TableStructureTabState>(existing.id, (t) => ({ ...t, activeSubTab: subTab }))
        set({ activeTabId: existing.id, selectedConnectionId: connectionId })
        return existing.id
      }
      const tab: TableStructureTabState = {
        id: makeTabId('struct'),
        kind: 'table-structure',
        title: `${table} (structure)`,
        connectionId,
        schema,
        table,
        structure: null,
        loading: true,
        error: null,
        activeSubTab: subTab,
      }
      set((state) => ({
        tabs: [...state.tabs, tab],
        activeTabId: tab.id,
        selectedConnectionId: connectionId,
      }))
      void (async () => {
        try {
          const structure = await api.database.getTableStructure(connectionId, schema, table)
          set((prev) => ({
            tableStructures: { ...prev.tableStructures, [structureCacheKey(connectionId, schema, table)]: structure },
          }))
          patchTab<TableStructureTabState>(tab.id, (t) => ({ ...t, structure, loading: false, error: null }))
        } catch (error) {
          patchTab<TableStructureTabState>(tab.id, (t) => ({ ...t, loading: false, error: errorMessage(error) }))
        }
      })()
      return tab.id
    },

    openMaintenance: (connectionId) => {
      const existing = get().tabs.find(
        (t): t is MaintenanceTabState => t.kind === 'maintenance' && t.connectionId === connectionId,
      )
      if (existing) {
        set({ activeTabId: existing.id, selectedConnectionId: connectionId })
        void get().refreshMaintenanceInfo(existing.id)
        return existing.id
      }
      const conn = get().connections.find((c) => c.id === connectionId)
      const tab: MaintenanceTabState = {
        id: makeTabId('maint'),
        kind: 'maintenance',
        title: `${conn?.name ?? 'Database'} maintenance`,
        connectionId,
        info: null,
        loading: true,
        error: null,
        runningAction: null,
        log: [],
      }
      set((state) => ({
        tabs: [...state.tabs, tab],
        activeTabId: tab.id,
        selectedConnectionId: connectionId,
      }))
      void get().refreshMaintenanceInfo(tab.id)
      return tab.id
    },

    closeTab: (tabId) =>
      set((state) => {
        const idx = state.tabs.findIndex((t) => t.id === tabId)
        if (idx < 0) return state
        const nextTabs = state.tabs.filter((t) => t.id !== tabId)
        let nextActive = state.activeTabId
        if (state.activeTabId === tabId) {
          nextActive = nextTabs[Math.min(idx, nextTabs.length - 1)]?.id ?? null
        }
        return { tabs: nextTabs, activeTabId: nextActive }
      }),

    setActiveTab: (tabId) => set({ activeTabId: tabId }),

    updateConsoleTab: (tabId, patch) => patchTab<ConsoleTabState>(tabId, (t) => ({ ...t, ...patch })),
    updateTableDataTab: (tabId, patch) => patchTab<TableDataTabState>(tabId, (t) => ({ ...t, ...patch })),
    updateTableStructureTab: (tabId, patch) => patchTab<TableStructureTabState>(tabId, (t) => ({ ...t, ...patch })),

    runConsoleQuery: async (tabId, mode, options = {}) => {
      const tab = get().tabs.find((t): t is ConsoleTabState => t.id === tabId && t.kind === 'console')
      if (!tab || !tab.connectionId) {
        toast('error', 'Select a database connection first')
        return
      }
      let sqlToRun = tab.sql
      if (mode === 'selection' && options.selectionText?.trim()) {
        sqlToRun = options.selectionText
      } else if (mode === 'cursor' && options.cursorOffset !== undefined) {
        const slice = statementAtOffset(tab.sql, options.cursorOffset)
        sqlToRun = slice?.sql ?? tab.sql
      }
      if (!sqlToRun.trim()) return

      patchTab<ConsoleTabState>(tabId, (t) => ({ ...t, running: true }))
      try {
        const result = await api.database.executeQuery(tab.connectionId, sqlToRun, { maxRows: tab.maxRows })
        markConnected(tab.connectionId)
        const firstRowsIdx = result.statements.findIndex((s) => s.kind === 'rows')
        const activeResultIndex =
          result.error && result.statements.length === 0
            ? -2
            : firstRowsIdx >= 0
              ? firstRowsIdx
              : result.statements.length > 0
                ? 0
                : -2
        patchTab<ConsoleTabState>(tabId, (t) => ({
          ...t,
          running: false,
          result,
          explainResult: null,
          activeResultIndex,
        }))
        // Refresh schema if any DDL-like statement ran without error.
        if (!result.error && /\b(CREATE|DROP|ALTER)\b/i.test(sqlToRun)) {
          void get().refreshSchema(tab.connectionId)
        }
        void get().refreshHistory()
      } catch (error) {
        patchTab<ConsoleTabState>(tabId, (t) => ({
          ...t,
          running: false,
          result: {
            statements: [],
            totalDurationMs: 0,
            error: { message: errorMessage(error), statementIndex: 0, sql: sqlToRun },
          },
          activeResultIndex: -2,
        }))
      }
    },

    explainConsoleQuery: async (tabId, options = {}) => {
      const tab = get().tabs.find((t): t is ConsoleTabState => t.id === tabId && t.kind === 'console')
      if (!tab || !tab.connectionId) {
        toast('error', 'Select a database connection first')
        return
      }
      const sqlToExplain =
        options.selectionText?.trim() ||
        (options.cursorOffset !== undefined ? statementAtOffset(tab.sql, options.cursorOffset)?.sql : undefined) ||
        tab.sql
      if (!sqlToExplain.trim()) return

      patchTab<ConsoleTabState>(tabId, (t) => ({ ...t, running: true }))
      try {
        const explainResult = await api.database.explainQuery(tab.connectionId, sqlToExplain)
        markConnected(tab.connectionId)
        patchTab<ConsoleTabState>(tabId, (t) => ({
          ...t,
          running: false,
          explainResult,
          activeResultIndex: -1,
        }))
      } catch (error) {
        patchTab<ConsoleTabState>(tabId, (t) => ({
          ...t,
          running: false,
          result: {
            statements: [],
            totalDurationMs: 0,
            error: { message: errorMessage(error), statementIndex: 0, sql: sqlToExplain },
          },
          activeResultIndex: -2,
        }))
      }
    },

    formatConsoleSql: (tabId) => {
      const tab = get().tabs.find((t): t is ConsoleTabState => t.id === tabId && t.kind === 'console')
      if (!tab || !tab.sql.trim()) return
      patchTab<ConsoleTabState>(tabId, (t) => ({ ...t, sql: formatSql(t.sql) }))
    },

    runSqlFileInConsole: async (tabId, filePath) => {
      const tab = get().tabs.find((t): t is ConsoleTabState => t.id === tabId && t.kind === 'console')
      if (!tab || !tab.connectionId) return
      patchTab<ConsoleTabState>(tabId, (t) => ({ ...t, running: true }))
      try {
        const result = await api.database.runSqlFile(tab.connectionId, filePath, { maxRows: tab.maxRows })
        markConnected(tab.connectionId)
        patchTab<ConsoleTabState>(tabId, (t) => ({
          ...t,
          running: false,
          result,
          explainResult: null,
          activeResultIndex: result.statements.length > 0 ? 0 : -2,
        }))
        void get().refreshSchema(tab.connectionId)
        void get().refreshHistory()
        if (result.error) {
          toast('error', 'SQL script failed', result.error.message)
        } else {
          toast('success', 'SQL script executed', `${result.statements.length} statement(s) in ${result.totalDurationMs} ms`)
        }
      } catch (error) {
        patchTab<ConsoleTabState>(tabId, (t) => ({ ...t, running: false }))
        toast('error', 'SQL script failed', errorMessage(error))
      }
    },

    loadTableData: async (tabId, overrides = {}) => {
      const current = get().tabs.find((t): t is TableDataTabState => t.id === tabId && t.kind === 'table-data')
      if (!current) return
      const next: TableDataTabState = { ...current, ...overrides, loading: true, error: null }
      patchTab<TableDataTabState>(tabId, () => next)
      try {
        const data = await api.database.getTableData({
          connectionId: next.connectionId,
          schema: next.schema,
          table: next.table,
          page: next.page,
          pageSize: next.pageSize,
          sortColumn: next.sortColumn,
          sortDirection: next.sortDirection,
          whereClause: next.appliedWhereClause || undefined,
        })
        markConnected(next.connectionId)
        patchTab<TableDataTabState>(tabId, (t) => ({
          ...t,
          data,
          loading: false,
          error: null,
          pendingUpdates: {},
          pendingDeletes: [],
          pendingInserts: [],
        }))
      } catch (error) {
        patchTab<TableDataTabState>(tabId, (t) => ({
          ...t,
          loading: false,
          error: errorMessage(error),
        }))
      }
    },

    stageCellUpdate: (tabId, rowIndex, columnName, value) => {
      patchTab<TableDataTabState>(tabId, (t) => {
        const colIdx = t.data?.columns.findIndex((c) => c.name === columnName) ?? -1
        const original = colIdx >= 0 ? (t.data?.rows[rowIndex]?.[colIdx] ?? null) : null
        const nextUpdates = { ...t.pendingUpdates }
        const rowChanges = { ...(nextUpdates[rowIndex] ?? {}) }
        if (cellValuesEqual(original, value)) {
          delete rowChanges[columnName]
        } else {
          rowChanges[columnName] = value
        }
        if (Object.keys(rowChanges).length === 0) {
          delete nextUpdates[rowIndex]
        } else {
          nextUpdates[rowIndex] = rowChanges
        }
        return { ...t, pendingUpdates: nextUpdates }
      })
    },

    stageRowInsert: (tabId) => {
      patchTab<TableDataTabState>(tabId, (t) => {
        const row: Record<string, DatabaseCellValue> = {}
        return { ...t, pendingInserts: [...t.pendingInserts, row] }
      })
    },

    updateStagedInsertCell: (tabId, insertIndex, columnName, value) => {
      patchTab<TableDataTabState>(tabId, (t) => {
        const nextInserts = [...t.pendingInserts]
        nextInserts[insertIndex] = { ...(nextInserts[insertIndex] ?? {}), [columnName]: value }
        return { ...t, pendingInserts: nextInserts }
      })
    },

    removeStagedInsert: (tabId, insertIndex) => {
      patchTab<TableDataTabState>(tabId, (t) => ({
        ...t,
        pendingInserts: t.pendingInserts.filter((_, idx) => idx !== insertIndex),
      }))
    },

    toggleRowDelete: (tabId, rowIndex) => {
      patchTab<TableDataTabState>(tabId, (t) => {
        const exists = t.pendingDeletes.includes(rowIndex)
        const pendingDeletes = exists
          ? t.pendingDeletes.filter((i) => i !== rowIndex)
          : [...t.pendingDeletes, rowIndex]
        return { ...t, pendingDeletes }
      })
    },

    revertTableEdits: (tabId) => {
      patchTab<TableDataTabState>(tabId, (t) => ({
        ...t,
        pendingUpdates: {},
        pendingDeletes: [],
        pendingInserts: [],
      }))
    },

    previewTableEdits: async (tabId) => {
      const tab = get().tabs.find((t): t is TableDataTabState => t.id === tabId && t.kind === 'table-data')
      if (!tab) return null
      const edits = buildPendingRowEdits(tab)
      if (edits.length === 0) return []
      try {
        const res = await api.database.applyTableEdits({
          connectionId: tab.connectionId,
          schema: tab.schema,
          table: tab.table,
          edits,
          dryRun: true,
        })
        return res.statements
      } catch (error) {
        toast('error', 'Could not preview SQL', errorMessage(error))
        return null
      }
    },

    commitTableEdits: async (tabId) => {
      const tab = get().tabs.find((t): t is TableDataTabState => t.id === tabId && t.kind === 'table-data')
      if (!tab) return null
      const edits = buildPendingRowEdits(tab)
      if (edits.length === 0) return null
      patchTab<TableDataTabState>(tabId, (t) => ({ ...t, submitting: true }))
      try {
        const res = await api.database.applyTableEdits({
          connectionId: tab.connectionId,
          schema: tab.schema,
          table: tab.table,
          edits,
        })
        toast('success', 'Changes committed', `${res.applied} row(s) affected in ${res.durationMs} ms`)
        patchTab<TableDataTabState>(tabId, (t) => ({ ...t, submitting: false }))
        await get().loadTableData(tabId)
        return res
      } catch (error) {
        patchTab<TableDataTabState>(tabId, (t) => ({ ...t, submitting: false }))
        toast('error', 'Commit failed (rolled back)', errorMessage(error))
        return null
      }
    },

    createTable: async (input) => {
      const sql = await api.database.createTable(input)
      await get().refreshSchema(input.connectionId)
      toast('success', `Created table "${input.name}"`)
      return sql
    },

    addColumn: async (input) => {
      const sql = await api.database.addColumn(input)
      await get().refreshSchema(input.connectionId)
      for (const tab of get().tabs) {
        if (tab.connectionId !== input.connectionId) continue
        if (tab.kind === 'table-data' && tab.table === input.table) {
          void get().loadTableData(tab.id)
        }
        if (tab.kind === 'table-structure' && tab.table === input.table) {
          const structure = await get().loadTableStructure(input.connectionId, tab.schema, tab.table, true)
          patchTab<TableStructureTabState>(tab.id, (t) => ({ ...t, structure }))
        }
      }
      toast('success', `Added column "${input.column.name}"`)
      return sql
    },

    createIndex: async (input) => {
      const sql = await api.database.createIndex(input)
      await get().refreshSchema(input.connectionId)
      for (const tab of get().tabs) {
        if (tab.connectionId === input.connectionId && tab.kind === 'table-structure' && tab.table === input.table) {
          const structure = await get().loadTableStructure(input.connectionId, tab.schema, tab.table, true)
          patchTab<TableStructureTabState>(tab.id, (t) => ({ ...t, structure }))
        }
      }
      toast('success', `Created index "${input.name}"`)
      return sql
    },

    renameTable: async (input) => {
      const sql = await api.database.renameTable(input)
      await get().refreshSchema(input.connectionId)
      set((state) => ({
        tabs: state.tabs.map((t) => {
          if (t.connectionId !== input.connectionId) return t
          if (t.kind === 'table-data' && t.table === input.table) {
            return { ...t, table: input.newName, title: input.newName }
          }
          if (t.kind === 'table-structure' && t.table === input.table) {
            return { ...t, table: input.newName, title: `${input.newName} (structure)` }
          }
          return t
        }),
      }))
      toast('success', `Renamed "${input.table}" to "${input.newName}"`)
      return sql
    },

    dropObject: async (input) => {
      const sql = await api.database.dropObject(input)
      await get().refreshSchema(input.connectionId)
      const kind = input.kind as DatabaseObjectKind
      if (kind === 'table' || kind === 'view') {
        set((state) => {
          const nextTabs = state.tabs.filter(
            (t) =>
              !(
                (t.kind === 'table-data' || t.kind === 'table-structure') &&
                t.connectionId === input.connectionId &&
                t.table === input.name
              ),
          )
          const nextActive = nextTabs.some((t) => t.id === state.activeTabId)
            ? state.activeTabId
            : (nextTabs.at(-1)?.id ?? null)
          return { tabs: nextTabs, activeTabId: nextActive }
        })
      }
      toast('success', `Dropped ${input.kind} "${input.name}"`)
      return sql
    },

    truncateTable: async (connectionId, schema, table) => {
      const changes = await api.database.truncateTable(connectionId, schema, table)
      for (const tab of get().tabs) {
        if (tab.kind === 'table-data' && tab.connectionId === connectionId && tab.table === table) {
          void get().loadTableData(tab.id, { page: 0 })
        }
      }
      toast('success', `Truncated "${table}"`, `${changes} row(s) deleted`)
      return changes
    },

    refreshMaintenanceInfo: async (tabId) => {
      const tab = get().tabs.find((t): t is MaintenanceTabState => t.id === tabId && t.kind === 'maintenance')
      if (!tab) return
      patchTab<MaintenanceTabState>(tabId, (t) => ({ ...t, loading: true, error: null }))
      try {
        const info = await api.database.getInfo(tab.connectionId)
        markConnected(tab.connectionId)
        patchTab<MaintenanceTabState>(tabId, (t) => ({ ...t, info, loading: false }))
      } catch (error) {
        patchTab<MaintenanceTabState>(tabId, (t) => ({ ...t, loading: false, error: errorMessage(error) }))
      }
    },

    runMaintenance: async (tabId, action) => {
      const tab = get().tabs.find((t): t is MaintenanceTabState => t.id === tabId && t.kind === 'maintenance')
      if (!tab) return null
      patchTab<MaintenanceTabState>(tabId, (t) => ({ ...t, runningAction: action }))
      try {
        const result = await api.database.runMaintenance(tab.connectionId, action)
        markConnected(tab.connectionId)
        const entry: MaintenanceLogEntry = { id: makeTabId('mlog'), at: Date.now(), result }
        patchTab<MaintenanceTabState>(tabId, (t) => ({
          ...t,
          runningAction: null,
          log: [entry, ...t.log],
        }))
        void get().refreshMaintenanceInfo(tabId)
        toast(result.ok ? 'success' : 'error', result.message, `${result.durationMs} ms`)
        return result
      } catch (error) {
        patchTab<MaintenanceTabState>(tabId, (t) => ({ ...t, runningAction: null }))
        toast('error', 'Maintenance action failed', errorMessage(error))
        return null
      }
    },

    backupDatabase: async (connectionId, destinationPath) => {
      await api.database.backupToFile(connectionId, destinationPath)
      toast('success', 'Backup snapshot saved', destinationPath)
    },

    refreshHistory: async () => {
      const history = await api.database.listHistory()
      set({ history })
    },

    clearHistory: async () => {
      await api.database.clearHistory()
      set({ history: [] })
    },

    refreshSavedQueries: async () => {
      const savedQueries = await api.database.listSavedQueries()
      set({ savedQueries })
    },

    saveQuery: async (input) => {
      const saved = await api.database.saveQuery(input)
      await get().refreshSavedQueries()
      toast('success', `Saved query "${saved.name}"`)
      return saved
    },

    deleteSavedQuery: async (id) => {
      await api.database.deleteSavedQuery(id)
      await get().refreshSavedQueries()
    },
  }
})

/** Generate a convenient starter SELECT query for a table or view. */
export function selectSampleSql(schema: string, name: string): string {
  const qualified = schema && schema !== 'main' ? `${quoteIdentifier(schema)}.${quoteIdentifier(name)}` : quoteIdentifier(name)
  return `SELECT * FROM ${qualified} LIMIT 100;`
}
