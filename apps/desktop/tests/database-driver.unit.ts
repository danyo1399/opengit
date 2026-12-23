import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseDriverRegistry } from '../src/main/database/driver'
import { sqliteDriver } from '../src/main/database/sqliteDriver'
import { isBlobValue } from '../src/shared/database'

let tmpDir = ''

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-db-driver-'))
})

afterEach(async () => {
  if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true })
})

function makeConfig(filePath: string, extra: Partial<{ readOnly: boolean; busyTimeoutMs: number }> = {}) {
  return {
    id: 'test-conn',
    name: 'Test DB',
    engine: 'sqlite' as const,
    filePath,
    readOnly: extra.readOnly ?? false,
    busyTimeoutMs: extra.busyTimeoutMs,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }
}

describe('DatabaseDriverRegistry', () => {
  it('lists registered supported drivers plus planned postgres/mysql drivers and rejects unsupported engines', () => {
    const registry = new DatabaseDriverRegistry()
    registry.register(sqliteDriver)

    const infos = registry.listDriverInfos()
    expect(infos.find((d) => d.engine === 'sqlite')?.supported).toBe(true)
    expect(infos.find((d) => d.engine === 'postgres')?.supported).toBe(false)
    expect(infos.find((d) => d.engine === 'mysql')?.supported).toBe(false)
    expect(() => registry.get('postgres')).toThrow(/not supported/i)
  })
})

describe('sqliteDriver', () => {
  it('does not create a missing file on testConnection or connect', async () => {
    const missingPath = path.join(tmpDir, 'missing.sqlite')
    const res = await sqliteDriver.testConnection(makeConfig(missingPath))
    expect(res.ok).toBe(false)
    expect(res.message).toMatch(/not found/i)
    expect(existsSync(missingPath)).toBe(false)

    await expect(sqliteDriver.connect(makeConfig(missingPath))).rejects.toThrow(/not found/i)
    expect(existsSync(missingPath)).toBe(false)
  })

  it('creates a database, preserves journal_mode/foreign_keys on open, and enforces read-only mode', async () => {
    const dbPath = path.join(tmpDir, 'app.sqlite')
    const cfg = makeConfig(dbPath)
    await sqliteDriver.createDatabase!(cfg)
    expect(existsSync(dbPath)).toBe(true)

    const testRes = await sqliteDriver.testConnection(cfg)
    expect(testRes.ok).toBe(true)
    expect(testRes.version).toMatch(/^\d+\./)

    const session = await sqliteDriver.connect(cfg)
    const info = await session.getInfo()
    expect(info.journalMode?.toLowerCase()).toBe('delete')
    expect(typeof info.foreignKeys).toBe('boolean')
    await session.close()

    const roSession = await sqliteDriver.connect(makeConfig(dbPath, { readOnly: true }))
    const mutRes = await roSession.executeQuery('CREATE TABLE fail_tbl (id INT);')
    expect(mutRes.error).toBeDefined()
    await expect(roSession.createTable({ name: 't', columns: [{ name: 'id', type: 'INTEGER' }] })).rejects.toThrow(/read-only/i)
    await expect(roSession.runMaintenance('vacuum')).rejects.toThrow(/read-only/i)
    await roSession.close()
  })

  it('supports introspection, structure, multi-statement queries, duplicate JOIN columns, BLOBs, truncation, and EXPLAIN', async () => {
    const dbPath = path.join(tmpDir, 'query.sqlite')
    await sqliteDriver.createDatabase!(makeConfig(dbPath))
    const session = await sqliteDriver.connect(makeConfig(dbPath))

    const setupSql = `
      CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, data BLOB);
      CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), total REAL);
      CREATE INDEX idx_orders_user ON orders(user_id);
      CREATE VIEW user_orders AS SELECT u.name, o.total FROM users u JOIN orders o ON u.id = o.user_id;
      CREATE TRIGGER tr_orders AFTER INSERT ON orders BEGIN SELECT 1; END;
      CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID;
      INSERT INTO users (name, data) VALUES ('Alice', X'CAFEBABE'), ('Bob', NULL), ('Carol', NULL);
      INSERT INTO orders (id, user_id, total) VALUES (10, 1, 99.5), (11, 2, 10.0);
    `
    const setupRes = await session.executeQuery(setupSql)
    expect(setupRes.error).toBeUndefined()
    expect(setupRes.statements.length).toBe(8)

    // Schema introspection
    const schemas = await session.introspect()
    const main = schemas.find((s) => s.name === 'main')!
    expect(main.tables.map((t) => t.name)).toContain('users')
    expect(main.tables.map((t) => t.name)).toContain('orders')
    expect(main.views.map((v) => v.name)).toContain('user_orders')
    expect(main.indexes.map((i) => i.name)).toContain('idx_orders_user')
    expect(main.triggers.map((tr) => tr.name)).toContain('tr_orders')

    // Structure
    const ordersStruct = await session.getTableStructure('main', 'orders')
    expect(ordersStruct.primaryKeyColumns).toEqual(['id'])
    expect(ordersStruct.foreignKeys).toHaveLength(1)
    expect(ordersStruct.foreignKeys[0].table).toBe('users')
    expect(ordersStruct.indexes.some((i) => i.name === 'idx_orders_user')).toBe(true)
    expect(ordersStruct.triggers).toHaveLength(1)
    expect(ordersStruct.editable).toBe(true)

    const viewStruct = await session.getTableStructure('main', 'user_orders')
    expect(viewStruct.kind).toBe('view')
    expect(viewStruct.editable).toBe(false)

    // Duplicate column names preserved via positional arrays + BLOB serialization
    const joinRes = await session.executeQuery('SELECT u.id, o.id, u.data FROM users u JOIN orders o ON u.id = o.user_id ORDER BY o.id;')
    expect(joinRes.error).toBeUndefined()
    const stmt = joinRes.statements[0]
    expect(stmt.columns).toHaveLength(3)
    expect(stmt.rows[0][0]).toBe(1)
    expect(stmt.rows[0][1]).toBe(10)
    expect(isBlobValue(stmt.rows[0][2])).toBe(true)

    // Row limit truncation
    const truncRes = await session.executeQuery('SELECT * FROM users;', { maxRows: 2 })
    expect(truncRes.statements[0].rows).toHaveLength(2)
    expect(truncRes.statements[0].truncated).toBe(true)

    // Error keeps earlier statement results
    const errRes = await session.executeQuery('SELECT COUNT(*) AS cnt FROM users; SELECT * FROM nope_table;')
    expect(errRes.statements).toHaveLength(1)
    expect(errRes.statements[0].rows[0][0]).toBe(3)
    expect(errRes.error?.statementIndex).toBe(1)

    // EXPLAIN QUERY PLAN
    const plan = await session.explainQuery('SELECT * FROM orders WHERE user_id = 1;')
    expect(plan.kind).toBe('rows')
    expect(plan.rows.some((r) => String(r[3] ?? '').includes('idx_orders_user'))).toBe(true)

    await session.close()
  })

  it('browses table data, rejects invalid sort columns, applies transactional edits with rollback, and runs DDL/maintenance/backup', async () => {
    const dbPath = path.join(tmpDir, 'maint.sqlite')
    await sqliteDriver.createDatabase!(makeConfig(dbPath))
    const session = await sqliteDriver.connect(makeConfig(dbPath))

    await session.createTable({
      schema: 'main',
      name: 'items',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true, notNull: true },
        { name: 'label', type: 'TEXT', notNull: true, unique: true },
      ],
    })
    await session.addColumn({
      schema: 'main',
      table: 'items',
      column: { name: 'qty', type: 'INTEGER', defaultValue: '0' },
    })
    await session.createIndex({
      schema: 'main',
      table: 'items',
      name: 'idx_items_qty',
      columns: ['qty'],
    })

    // Invalid sort column rejected
    await expect(
      session.getTableData({ schema: 'main', table: 'items', page: 0, pageSize: 10, sortColumn: 'id; DROP TABLE items' }),
    ).rejects.toThrow(/Invalid sort column/i)

    // Dry-run preview
    const dryRun = await session.applyTableEdits({
      schema: 'main',
      table: 'items',
      dryRun: true,
      edits: [{ kind: 'insert', values: { label: 'Alpha', qty: 5 } }],
    })
    expect(dryRun.applied).toBe(0)
    expect(dryRun.statements[0]).toContain('INSERT INTO')

    // Commit inserts
    const committed = await session.applyTableEdits({
      schema: 'main',
      table: 'items',
      edits: [
        { kind: 'insert', values: { label: 'Alpha', qty: 5 } },
        { kind: 'insert', values: { label: 'Beta', qty: 2 } },
      ],
    })
    expect(committed.applied).toBe(2)

    // Rollback on UNIQUE constraint failure leaves table untouched
    await expect(
      session.applyTableEdits({
        schema: 'main',
        table: 'items',
        edits: [
          { kind: 'insert', values: { label: 'Gamma', qty: 9 } },
          { kind: 'insert', values: { label: 'Alpha', qty: 1 } },
        ],
      }),
    ).rejects.toThrow()

    const page = await session.getTableData({
      schema: 'main',
      table: 'items',
      page: 0,
      pageSize: 10,
      sortColumn: 'qty',
      sortDirection: 'asc',
    })
    expect(page.totalRows).toBe(2)
    expect(page.rows[0][1]).toBe('Beta')

    // Maintenance actions
    expect((await session.runMaintenance('integrity-check')).ok).toBe(true)
    expect((await session.runMaintenance('quick-check')).ok).toBe(true)
    expect((await session.runMaintenance('vacuum')).ok).toBe(true)
    expect((await session.runMaintenance('analyze')).ok).toBe(true)
    expect((await session.runMaintenance('pragma-journal-wal')).ok).toBe(true)
    expect((await session.runMaintenance('wal-checkpoint')).ok).toBe(true)
    expect((await session.runMaintenance('pragma-journal-delete')).ok).toBe(true)

    // FK violation detection (disable session FK enforcement so the orphan row can be inserted)
    expect((await session.runMaintenance('pragma-foreign-keys-off')).ok).toBe(true)
    const fkSeed = await session.executeQuery(`
      CREATE TABLE parent (id INTEGER PRIMARY KEY);
      CREATE TABLE child (id INTEGER PRIMARY KEY, pid INTEGER REFERENCES parent(id));
      INSERT INTO child (id, pid) VALUES (1, 999);
    `)
    expect(fkSeed.error).toBeUndefined()
    const fkRes = await session.runMaintenance('foreign-key-check')
    expect(fkRes.ok).toBe(false)
    expect(fkRes.details.length).toBeGreaterThan(0)
    expect((await session.runMaintenance('pragma-foreign-keys-on')).ok).toBe(true)

    // Backup refuses overwriting active file and creates valid snapshot elsewhere
    await expect(session.backupToFile!(dbPath)).rejects.toThrow(/same as/i)
    const backupPath = path.join(tmpDir, 'backup.sqlite')
    await session.backupToFile!(backupPath)
    expect(existsSync(backupPath)).toBe(true)

    // Rename, truncate, drop
    await session.renameTable({ schema: 'main', table: 'items', newName: 'products' })
    expect(await session.truncateTable('main', 'products')).toBe(2)
    await session.dropObject({ schema: 'main', kind: 'table', name: 'products' })

    await session.close()
  })
})
