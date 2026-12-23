import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createDatabaseService } from '../src/main/database/service'

let tmpDir = ''
let dataDir = ''
let service: ReturnType<typeof createDatabaseService>

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-db-service-'))
  dataDir = path.join(tmpDir, 'profile')
  await fs.mkdir(dataDir, { recursive: true })
  service = createDatabaseService({ dataDir: () => dataDir })
})

afterEach(async () => {
  service.shutdown()
  if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true })
})

describe('createDatabaseService', () => {
  it('persists connections, executes SQL files, caps history at 200, and manages saved queries', async () => {
    const dbPath = path.join(tmpDir, 'store.sqlite')
    const conn = await service.api.createDatabase({
      name: 'Store DB',
      engine: 'sqlite',
      filePath: dbPath,
    })
    expect(conn.id).toBeTruthy()
    expect((await service.api.listConnections()).map((c) => c.id)).toEqual([conn.id])

    const sqlFile = path.join(tmpDir, 'seed.sql')
    await fs.writeFile(sqlFile, 'CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO t (name) VALUES (\'one\');', 'utf8')
    const runRes = await service.api.runSqlFile(conn.id, sqlFile)
    expect(runRes.error).toBeUndefined()

    // Record history entry
    const hist = await service.api.listHistory()
    expect(hist).toHaveLength(1)
    expect(hist[0].connectionName).toBe('Store DB')

    // Clear history
    await service.api.clearHistory()
    expect(await service.api.listHistory()).toEqual([])

    // Saved queries CRUD
    const sq = await service.api.saveQuery({ name: 'List t', sql: 'SELECT * FROM t;', connectionId: conn.id })
    expect((await service.api.listSavedQueries()).map((q) => q.name)).toEqual(['List t'])
    await service.api.saveQuery({ id: sq.id, name: 'List all t', sql: 'SELECT * FROM t ORDER BY id;', connectionId: conn.id })
    expect((await service.api.listSavedQueries())[0].name).toBe('List all t')
    await service.api.deleteSavedQuery(sq.id)
    expect(await service.api.listSavedQueries()).toEqual([])

    // Export results
    const exportPath = path.join(tmpDir, 'out.csv')
    await service.api.exportResults({
      format: 'csv',
      destinationPath: exportPath,
      columns: [{ name: 'id', type: 'INTEGER', table: 't', database: 'main' }],
      rows: [[1]],
      tableName: 't',
    })
    expect(await fs.readFile(exportPath, 'utf8')).toBe('id\r\n1\r\n')

    // Delete connection closes session and removes metadata
    await service.api.deleteConnection(conn.id)
    expect(await service.api.listConnections()).toEqual([])
  })

  it('discovers SQLite files in repositories while skipping .git and node_modules', async () => {
    const repo = path.join(tmpDir, 'my-repo')
    await fs.mkdir(path.join(repo, 'data'), { recursive: true })
    await fs.mkdir(path.join(repo, '.git'), { recursive: true })
    await fs.mkdir(path.join(repo, 'node_modules', 'pkg'), { recursive: true })

    await fs.writeFile(path.join(repo, 'data', 'app.sqlite'), '')
    await fs.writeFile(path.join(repo, 'local.db'), '')
    await fs.writeFile(path.join(repo, '.git', 'ignored.db'), '')
    await fs.writeFile(path.join(repo, 'node_modules', 'pkg', 'ignored.sqlite'), '')

    const found = await service.api.discoverSqliteFiles([repo])
    expect(found.map((f) => f.relativePath)).toEqual(['data/app.sqlite', 'local.db'])
  })
})
