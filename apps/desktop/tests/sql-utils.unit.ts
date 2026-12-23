import { describe, expect, it } from 'vitest'
import {
  formatCellValue,
  isBigIntValue,
  isBlobValue,
  MAX_BLOB_BASE64_BYTES,
  MAX_BLOB_PREVIEW_BYTES,
  parseEditedCellValue,
  serializeCellValue,
} from '../src/shared/database'
import {
  buildCreateTableSql,
  formatSql,
  formatSqlLiteral,
  isSqliteFilePath,
  quoteIdentifier,
  serializeExport,
  splitSqlStatements,
  statementAtOffset,
} from '../src/shared/sqlUtils'

describe('sqlUtils', () => {
  it('splits multi-statement SQL scripts respecting quotes and comments', () => {
    const sql = [
      "-- leading comment with ; semicolon",
      "SELECT 'a;b''c', \"col;name\", `bt;id`, [br;col] FROM t;",
      "/* block ; comment */",
      'UPDATE t SET x = 1 WHERE y = 2;',
      '   -- trailing comment only ;',
    ].join('\n')

    const slices = splitSqlStatements(sql)
    expect(slices).toHaveLength(2)
    expect(slices[0].sql).toContain("SELECT 'a;b''c'")
    expect(slices[1].sql).toContain('UPDATE t SET x = 1 WHERE y = 2')
  })

  it('keeps semicolons inside CREATE TRIGGER BEGIN ... END bodies intact', () => {
    const sql = `
      CREATE TABLE audit (msg TEXT);
      CREATE TRIGGER tr_audit AFTER INSERT ON audit
      BEGIN
        INSERT INTO audit (msg) VALUES ('inner;1');
        UPDATE audit SET msg = 'inner;2' WHERE msg = 'x';
      END;
      SELECT * FROM audit;
    `
    const slices = splitSqlStatements(sql)
    expect(slices).toHaveLength(3)
    expect(slices[0].sql).toBe('CREATE TABLE audit (msg TEXT)')
    expect(slices[1].sql).toMatch(/^CREATE TRIGGER tr_audit/)
    expect(slices[1].sql).toMatch(/END$/)
    expect(slices[2].sql).toBe('SELECT * FROM audit')
  })

  it('finds statementAtOffset inside and between statements', () => {
    const sql = 'SELECT 1; SELECT 2;   SELECT 3;'
    expect(statementAtOffset(sql, 2)?.sql).toBe('SELECT 1')
    expect(statementAtOffset(sql, 12)?.sql).toBe('SELECT 2')
    // Trailing whitespace after statement 2 resolves to preceding statement 2
    expect(statementAtOffset(sql, 20)?.sql).toBe('SELECT 2')
    expect(statementAtOffset(sql, 26)?.sql).toBe('SELECT 3')
    expect(statementAtOffset('   -- only comment', 3)).toBeNull()
  })

  it('quotes identifiers safely for SQLite/Postgres and MySQL', () => {
    expect(quoteIdentifier('my"table', 'sqlite')).toBe('"my""table"')
    expect(quoteIdentifier('my"table', 'postgres')).toBe('"my""table"')
    expect(quoteIdentifier('my`table', 'mysql')).toBe('`my``table`')
  })

  it('formats SQL offline while preserving string literals and comments', () => {
    const input = "select id, 'select from where' as txt from users left join orders on users.id = orders.user_id where users.active = 1 order by id desc;"
    const formatted = formatSql(input)
    expect(formatted).toContain("SELECT id, 'select from where' AS txt\nFROM users\nLEFT JOIN orders ON users.id = orders.user_id\nWHERE users.active = 1\nORDER BY id DESC;")
  })

  it('exports CSV, JSON (disambiguating duplicate columns), and SQL INSERT', () => {
    const columns = [
      { name: 'id', type: 'INTEGER', table: 'users', database: 'main' },
      { name: 'id', type: 'INTEGER', table: 'orders', database: 'main' },
      { name: 'note', type: 'TEXT', table: 'orders', database: 'main' },
    ]
    const rows = [
      [1, 10, 'hello, "world"'],
      [2, null, "it's ok"],
    ]

    const csv = serializeExport('csv', columns, rows, 'joined')
    expect(csv).toBe('id,id,note\r\n1,10,"hello, ""world"""\r\n2,,it\'s ok\r\n')

    const json = JSON.parse(serializeExport('json', columns, rows, 'joined')) as Array<Record<string, unknown>>
    expect(json).toEqual([
      { id: 1, id_2: 10, note: 'hello, "world"' },
      { id: 2, id_2: null, note: "it's ok" },
    ])

    const insert = serializeExport('sql-insert', columns, rows, 'joined')
    expect(insert).toContain(`INSERT INTO "joined" ("id", "id", "note") VALUES (1, 10, 'hello, "world"');`)
    expect(insert).toContain(`INSERT INTO "joined" ("id", "id", "note") VALUES (2, NULL, 'it''s ok');`)
  })

  it('matches SQLite file extensions case-insensitively', () => {
    expect(isSqliteFilePath('/a/b/app.sqlite')).toBe(true)
    expect(isSqliteFilePath('/a/b/app.SQLITE3')).toBe(true)
    expect(isSqliteFilePath('/a/b/app.db')).toBe(true)
    expect(isSqliteFilePath('/a/b/app.db3')).toBe(true)
    expect(isSqliteFilePath('/a/b/app.s3db')).toBe(true)
    expect(isSqliteFilePath('/a/b/app.sql')).toBe(false)
    expect(isSqliteFilePath('/a/b/app.json')).toBe(false)
  })

  it('builds CREATE TABLE DDL preview with composite primary key and WITHOUT ROWID', () => {
    const sql = buildCreateTableSql(
      'main',
      'kv',
      [
        { name: 'ns', type: 'TEXT', primaryKey: true, notNull: true },
        { name: 'k', type: 'TEXT', primaryKey: true, notNull: true },
        { name: 'v', type: 'BLOB' },
      ],
      true,
    )
    expect(sql).toContain('CREATE TABLE "main"."kv"')
    expect(sql).toContain('PRIMARY KEY ("ns", "k")')
    expect(sql).toContain('WITHOUT ROWID;')
  })
})

describe('database cell value helpers', () => {
  it('serializes primitives, bigint, and small/large BLOBs safely for IPC', () => {
    expect(serializeCellValue(null)).toBeNull()
    expect(serializeCellValue(undefined)).toBeNull()
    expect(serializeCellValue(42)).toBe(42)
    expect(serializeCellValue('hi')).toBe('hi')
    expect(serializeCellValue(Number.NaN)).toBe('NaN')

    const big = serializeCellValue(90071992547409931234n)
    expect(isBigIntValue(big)).toBe(true)
    expect(formatCellValue(big)).toBe('90071992547409931234')
    expect(formatSqlLiteral(big)).toBe('90071992547409931234')

    const smallBlob = serializeCellValue(new Uint8Array([0xde, 0xad, 0xbe, 0xef]))
    expect(isBlobValue(smallBlob)).toBe(true)
    if (isBlobValue(smallBlob)) {
      expect(smallBlob.byteLength).toBe(4)
      expect(smallBlob.hexPreview).toBe('DEADBEEF')
      expect(smallBlob.base64).toBeDefined()
      expect(formatCellValue(smallBlob)).toBe('[BLOB 4 B] 0xDEADBEEF')
      expect(formatSqlLiteral(smallBlob)).toBe("X'DEADBEEF'")
    }

    const huge = new Uint8Array(MAX_BLOB_BASE64_BYTES + 10)
    huge.fill(0xab)
    const hugeBlob = serializeCellValue(huge)
    expect(isBlobValue(hugeBlob)).toBe(true)
    if (isBlobValue(hugeBlob)) {
      expect(hugeBlob.byteLength).toBe(MAX_BLOB_BASE64_BYTES + 10)
      expect(hugeBlob.hexPreview.length).toBe(MAX_BLOB_PREVIEW_BYTES * 2)
      expect(hugeBlob.base64).toBeUndefined()
      expect(formatCellValue(hugeBlob)).toContain('…')
    }
  })

  it('parses inline edited values according to column type', () => {
    expect(parseEditedCellValue('ignored', true, 'INTEGER')).toBeNull()
    expect(parseEditedCellValue('42', false, 'INTEGER')).toBe(42)
    expect(parseEditedCellValue('90071992547409931234', false, 'INTEGER')).toEqual({
      __dbType: 'bigint',
      value: '90071992547409931234',
    })
    expect(parseEditedCellValue('3.14', false, 'REAL')).toBe(3.14)
    expect(parseEditedCellValue('007', false, 'TEXT')).toBe('007')
  })
})
