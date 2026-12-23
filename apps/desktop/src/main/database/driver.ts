/**
 * Extensible database driver interface and registry.
 *
 * SQLite is registered by default; future engines (PostgreSQL, MySQL, etc.)
 * implement `DatabaseDriver` and register with `DatabaseDriverRegistry` without
 * changing the service layer or renderer workspace.
 */
import {
  PLANNED_DATABASE_DRIVERS,
  type DatabaseAddColumnInput,
  type DatabaseApplyEditsRequest,
  type DatabaseApplyEditsResult,
  type DatabaseConnectionConfig,
  type DatabaseCreateIndexInput,
  type DatabaseCreateTableInput,
  type DatabaseDriverInfo,
  type DatabaseDropObjectInput,
  type DatabaseEngine,
  type DatabaseInfo,
  type DatabaseMaintenanceActionId,
  type DatabaseMaintenanceResult,
  type DatabaseQueryResult,
  type DatabaseRenameTableInput,
  type DatabaseSchemaInfo,
  type DatabaseStatementResult,
  type DatabaseTableDataRequest,
  type DatabaseTableDataResult,
  type DatabaseTableStructure,
  type DatabaseTestResult,
} from '../../shared/database'

export interface DatabaseDriverSession {
  readonly config: DatabaseConnectionConfig
  readonly readOnly: boolean
  getInfo(): Promise<DatabaseInfo>
  introspect(): Promise<DatabaseSchemaInfo[]>
  getTableStructure(schema: string | undefined, table: string): Promise<DatabaseTableStructure>
  executeQuery(sql: string, options?: { maxRows?: number }): Promise<DatabaseQueryResult>
  explainQuery(sql: string): Promise<DatabaseStatementResult>
  getTableData(request: Omit<DatabaseTableDataRequest, 'connectionId'>): Promise<DatabaseTableDataResult>
  applyTableEdits(request: Omit<DatabaseApplyEditsRequest, 'connectionId'>): Promise<DatabaseApplyEditsResult>
  createTable(input: Omit<DatabaseCreateTableInput, 'connectionId'>): Promise<string>
  addColumn(input: Omit<DatabaseAddColumnInput, 'connectionId'>): Promise<string>
  createIndex(input: Omit<DatabaseCreateIndexInput, 'connectionId'>): Promise<string>
  renameTable(input: Omit<DatabaseRenameTableInput, 'connectionId'>): Promise<string>
  dropObject(input: Omit<DatabaseDropObjectInput, 'connectionId'>): Promise<string>
  truncateTable(schema: string | undefined, table: string): Promise<number>
  runMaintenance(action: DatabaseMaintenanceActionId): Promise<DatabaseMaintenanceResult>
  backupToFile?(destinationPath: string): Promise<void>
  close(): Promise<void>
}

export interface DatabaseDriver {
  readonly info: DatabaseDriverInfo
  testConnection(config: DatabaseConnectionConfig): Promise<DatabaseTestResult>
  connect(config: DatabaseConnectionConfig): Promise<DatabaseDriverSession>
  createDatabase?(config: DatabaseConnectionConfig): Promise<void>
}

export class DatabaseDriverRegistry {
  private readonly drivers = new Map<DatabaseEngine, DatabaseDriver>()

  register(driver: DatabaseDriver): void {
    this.drivers.set(driver.info.engine, driver)
  }

  get(engine: DatabaseEngine): DatabaseDriver {
    const driver = this.drivers.get(engine)
    if (!driver) {
      const planned = PLANNED_DATABASE_DRIVERS.find((d) => d.engine === engine)
      const label = planned?.label ?? engine
      throw new Error(`Database engine "${label}" is not supported yet in this version of opengit.`)
    }
    return driver
  }

  listDriverInfos(): DatabaseDriverInfo[] {
    const supported = [...this.drivers.values()].map((d) => d.info)
    const supportedEngines = new Set(supported.map((d) => d.engine))
    const planned = PLANNED_DATABASE_DRIVERS.filter((d) => !supportedEngines.has(d.engine))
    return [...supported, ...planned]
  }
}
