/**
 * Pure SQL lexical utilities: statement splitting, cursor lookup, identifier
 * quoting, literal formatting, offline SQL formatting, and result exports.
 * Zero Node or DOM dependencies.
 */
import {
  formatCellValue,
  isBigIntValue,
  isBlobValue,
  type DatabaseCellValue,
  type DatabaseColumnDraft,
  type DatabaseEngine,
  type DatabaseExportFormat,
  type DatabaseQueryColumn,
} from './database'

export interface SqlStatementSlice {
  sql: string
  startOffset: number
  endOffset: number
}

const SQLITE_EXTENSIONS = /\.(sqlite3?|db3?|s3db)$/i

/** Return true if `filePath` uses a common SQLite database file extension. */
export function isSqliteFilePath(filePath: string): boolean {
  return SQLITE_EXTENSIONS.test(filePath.trim())
}

/** Check whether a statement header begins a `CREATE [TEMP|TEMPORARY] TRIGGER`. */
function isCreateTriggerStart(text: string): boolean {
  const cleaned = stripLeadingCommentsAndSpace(text)
  return /^CREATE\s+(?:(?:TEMP|TEMPORARY)\s+)?TRIGGER\b/i.test(cleaned)
}

function stripLeadingCommentsAndSpace(input: string): string {
  let i = 0
  const n = input.length
  while (i < n) {
    const ch = input[i]
    if (/\s/.test(ch)) {
      i++
      continue
    }
    if (ch === '-' && input[i + 1] === '-') {
      i += 2
      while (i < n && input[i] !== '\n') i++
      continue
    }
    if (ch === '/' && input[i + 1] === '*') {
      i += 2
      while (i < n && !(input[i] === '*' && input[i + 1] === '/')) i++
      i += 2
      continue
    }
    break
  }
  return input.slice(i)
}

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch)
}

function readWord(sql: string, start: number): string {
  let i = start
  while (i < sql.length && isIdentChar(sql[i])) i++
  return sql.slice(start, i)
}

function hasExecutableCode(text: string): boolean {
  return stripLeadingCommentsAndSpace(text).trim().length > 0
}

/**
 * Split a SQL script into individual statements, preserving source offsets.
 * Handles `'...'` (`''`), `"..."` (`""`), `` `...` ``, `[...]`, `--` line
 * comments, `/* ... *\/` block comments, and nested `BEGIN ... END` blocks
 * inside `CREATE TRIGGER` statements.
 */
export function splitSqlStatements(sql: string): SqlStatementSlice[] {
  const slices: SqlStatementSlice[] = []
  const n = sql.length
  let stmtStart = 0
  let inTrigger = false
  let triggerChecked = false
  let beginDepth = 0
  let i = 0

  const flush = (end: number) => {
    const raw = sql.slice(stmtStart, end)
    if (!hasExecutableCode(raw)) {
      stmtStart = end + 1
      inTrigger = false
      triggerChecked = false
      beginDepth = 0
      return
    }
    const leadTrim = raw.length - raw.trimStart().length
    const trailTrim = raw.length - raw.trimEnd().length
    const startOffset = stmtStart + leadTrim
    const endOffset = end - trailTrim
    slices.push({
      sql: sql.slice(startOffset, endOffset),
      startOffset,
      endOffset,
    })
    stmtStart = end + 1
    inTrigger = false
    triggerChecked = false
    beginDepth = 0
  }

  while (i < n) {
    const ch = sql[i]

    // Line comment
    if (ch === '-' && sql[i + 1] === '-') {
      i += 2
      while (i < n && sql[i] !== '\n') i++
      continue
    }

    // Block comment
    if (ch === '/' && sql[i + 1] === '*') {
      i += 2
      while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) i++
      i = Math.min(n, i + 2)
      continue
    }

    // Single-quoted string literal
    if (ch === "'") {
      i++
      while (i < n) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2
            continue
          }
          i++
          break
        }
        i++
      }
      continue
    }

    // Double-quoted identifier
    if (ch === '"') {
      i++
      while (i < n) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            i += 2
            continue
          }
          i++
          break
        }
        i++
      }
      continue
    }

    // Backtick-quoted identifier
    if (ch === '`') {
      i++
      while (i < n) {
        if (sql[i] === '`') {
          if (sql[i + 1] === '`') {
            i += 2
            continue
          }
          i++
          break
        }
        i++
      }
      continue
    }

    // Bracket-quoted identifier
    if (ch === '[') {
      i++
      while (i < n && sql[i] !== ']') i++
      i = Math.min(n, i + 1)
      continue
    }

    // Detect trigger header once we encounter keywords in this statement
    if (!triggerChecked && isIdentChar(ch) && !isIdentChar(sql[i - 1])) {
      const word = readWord(sql, i).toUpperCase()
      if (word === 'CREATE') {
        inTrigger = isCreateTriggerStart(sql.slice(stmtStart))
      }
      triggerChecked = true
    }

    // Track BEGIN / END nesting inside CREATE TRIGGER bodies
    if (inTrigger && isIdentChar(ch) && !isIdentChar(sql[i - 1])) {
      const word = readWord(sql, i)
      const upper = word.toUpperCase()
      if (upper === 'BEGIN' || upper === 'CASE') {
        beginDepth++
      } else if (upper === 'END' && beginDepth > 0) {
        beginDepth--
      }
      i += word.length
      continue
    }

    if (ch === ';' && (!inTrigger || beginDepth === 0)) {
      flush(i)
      i++
      continue
    }

    i++
  }

  if (stmtStart < n) {
    flush(n)
  }

  return slices
}

/**
 * Find the statement enclosing `offset`, or the nearest preceding statement
 * if `offset` sits on trailing whitespace or a semicolon.
 */
export function statementAtOffset(sql: string, offset: number): SqlStatementSlice | null {
  const statements = splitSqlStatements(sql)
  if (statements.length === 0) return null
  const clamped = Math.max(0, Math.min(offset, sql.length))
  for (const stmt of statements) {
    if (clamped >= stmt.startOffset && clamped <= stmt.endOffset) {
      return stmt
    }
  }
  let preceding: SqlStatementSlice | null = null
  for (const stmt of statements) {
    if (stmt.endOffset < clamped) preceding = stmt
    else break
  }
  return preceding ?? statements[0]
}

/** Quote a SQL identifier safely for the given database engine. */
export function quoteIdentifier(name: string, engine: DatabaseEngine = 'sqlite'): string {
  if (engine === 'mysql') {
    return `\`${name.replace(/`/g, '``')}\``
  }
  return `"${name.replace(/"/g, '""')}"`
}

/** Quote an optional schema prefix and object name. */
export function qualifyName(schema: string | undefined, name: string, engine: DatabaseEngine = 'sqlite'): string {
  const trimmedSchema = schema?.trim()
  if (trimmedSchema) {
    return `${quoteIdentifier(trimmedSchema, engine)}.${quoteIdentifier(name, engine)}`
  }
  return quoteIdentifier(name, engine)
}

/** Format a `DatabaseCellValue` as a SQL literal for SQL previews and INSERT exports. */
export function formatSqlLiteral(value: DatabaseCellValue): string {
  if (value === null) return 'NULL'
  if (typeof value === 'boolean') return value ? '1' : '0'
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return `'${String(value)}'`
    return String(value)
  }
  if (isBigIntValue(value)) {
    return /^-?\d+$/.test(value.value) ? value.value : `'${value.value.replace(/'/g, "''")}'`
  }
  if (isBlobValue(value)) {
    if (value.base64 !== undefined) {
      const hex = base64ToHex(value.base64)
      return `X'${hex}'`
    }
    return `X'${value.hexPreview}'`
  }
  return `'${value.replace(/'/g, "''")}'`
}

function base64ToHex(base64: string): string {
  const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  const clean = base64.replace(/=+$/, '')
  let buffer = 0
  let bits = 0
  let hex = ''
  for (let i = 0; i < clean.length; i++) {
    const idx = B64.indexOf(clean[i])
    if (idx < 0) continue
    buffer = (buffer << 6) | idx
    bits += 6
    if (bits >= 8) {
      bits -= 8
      const byte = (buffer >> bits) & 0xff
      hex += byte.toString(16).padStart(2, '0').toUpperCase()
    }
  }
  return hex
}

const UPPER_KEYWORDS = new Set([
  'SELECT', 'DISTINCT', 'FROM', 'WHERE', 'AND', 'OR', 'NOT', 'IN', 'IS', 'NULL',
  'AS', 'ON', 'USING', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'CROSS', 'FULL',
  'GROUP', 'BY', 'ORDER', 'ASC', 'DESC', 'HAVING', 'LIMIT', 'OFFSET', 'UNION', 'ALL',
  'INTERSECT', 'EXCEPT', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE',
  'CREATE', 'TABLE', 'VIEW', 'INDEX', 'TRIGGER', 'UNIQUE', 'PRIMARY', 'KEY',
  'FOREIGN', 'REFERENCES', 'DEFAULT', 'CHECK', 'CONSTRAINT', 'AUTOINCREMENT',
  'ALTER', 'ADD', 'COLUMN', 'RENAME', 'TO', 'DROP', 'IF', 'EXISTS', 'RETURNING',
  'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'CAST', 'LIKE', 'GLOB', 'BETWEEN',
  'WITHOUT', 'ROWID', 'WITH', 'RECURSIVE', 'EXPLAIN', 'QUERY', 'PLAN', 'PRAGMA',
  'BEGIN', 'COMMIT', 'ROLLBACK', 'TRANSACTION', 'VACUUM', 'ANALYZE',
])

const NEWLINE_CLAUSES = [
  'LEFT OUTER JOIN',
  'RIGHT OUTER JOIN',
  'FULL OUTER JOIN',
  'LEFT JOIN',
  'RIGHT JOIN',
  'INNER JOIN',
  'CROSS JOIN',
  'GROUP BY',
  'ORDER BY',
  'UNION ALL',
  'SELECT',
  'FROM',
  'WHERE',
  'JOIN',
  'HAVING',
  'LIMIT',
  'OFFSET',
  'UNION',
  'INTERSECT',
  'EXCEPT',
  'SET',
  'VALUES',
  'RETURNING',
]

interface SqlToken {
  kind: 'word' | 'string' | 'ident' | 'comment' | 'space' | 'symbol'
  text: string
}

function tokenizeSql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = []
  let i = 0
  const n = sql.length
  while (i < n) {
    const ch = sql[i]
    if (/\s/.test(ch)) {
      let j = i + 1
      while (j < n && /\s/.test(sql[j])) j++
      tokens.push({ kind: 'space', text: sql.slice(i, j) })
      i = j
      continue
    }
    if (ch === '-' && sql[i + 1] === '-') {
      let j = i + 2
      while (j < n && sql[j] !== '\n') j++
      tokens.push({ kind: 'comment', text: sql.slice(i, j) })
      i = j
      continue
    }
    if (ch === '/' && sql[i + 1] === '*') {
      let j = i + 2
      while (j < n && !(sql[j] === '*' && sql[j + 1] === '/')) j++
      j = Math.min(n, j + 2)
      tokens.push({ kind: 'comment', text: sql.slice(i, j) })
      i = j
      continue
    }
    if (ch === "'") {
      let j = i + 1
      while (j < n) {
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") { j += 2; continue }
          j++
          break
        }
        j++
      }
      tokens.push({ kind: 'string', text: sql.slice(i, j) })
      i = j
      continue
    }
    if (ch === '"' || ch === '`') {
      const q = ch
      let j = i + 1
      while (j < n) {
        if (sql[j] === q) {
          if (sql[j + 1] === q) { j += 2; continue }
          j++
          break
        }
        j++
      }
      tokens.push({ kind: 'ident', text: sql.slice(i, j) })
      i = j
      continue
    }
    if (ch === '[') {
      let j = i + 1
      while (j < n && sql[j] !== ']') j++
      j = Math.min(n, j + 1)
      tokens.push({ kind: 'ident', text: sql.slice(i, j) })
      i = j
      continue
    }
    if (isIdentChar(ch)) {
      const word = readWord(sql, i)
      tokens.push({ kind: 'word', text: word })
      i += word.length
      continue
    }
    tokens.push({ kind: 'symbol', text: ch })
    i++
  }
  return tokens
}

function formatSingleStatement(stmtSql: string): string {
  const tokens = tokenizeSql(stmtSql)
  const significant = tokens.filter((t) => t.kind !== 'space')
  if (significant.length === 0) return ''

  let out = ''
  let parenDepth = 0
  let prevToken: SqlToken | null = null

  const matchClauseAt = (idx: number): { count: number; label: string } | null => {
    if (parenDepth !== 0) return null
    for (const clause of NEWLINE_CLAUSES) {
      const parts = clause.split(' ')
      if (idx + parts.length > significant.length) continue
      let matched = true
      for (let p = 0; p < parts.length; p++) {
        const tok = significant[idx + p]
        if (tok.kind !== 'word' || tok.text.toUpperCase() !== parts[p]) {
          matched = false
          break
        }
      }
      if (matched) return { count: parts.length, label: clause }
    }
    return null
  }

  for (let i = 0; i < significant.length; i++) {
    const tok = significant[i]

    if (tok.kind === 'comment') {
      const prefix = out && !out.endsWith('\n') ? ' ' : ''
      out += `${prefix}${tok.text}`
      if (tok.text.startsWith('--')) out += '\n'
      prevToken = tok
      continue
    }

    const clause = matchClauseAt(i)
    if (clause) {
      if (out.length > 0 && !out.endsWith('\n')) {
        out = out.trimEnd() + '\n'
      }
      out += clause.label
      i += clause.count - 1
      prevToken = { kind: 'word', text: clause.label }
      continue
    }

    if (tok.kind === 'symbol' && tok.text === '(') {
      const needsSpace =
        prevToken !== null &&
        prevToken.kind !== 'word' &&
        prevToken.kind !== 'ident' &&
        prevToken.text !== '('
      if (needsSpace && !out.endsWith(' ') && !out.endsWith('\n')) out += ' '
      if (prevToken?.kind === 'word' && UPPER_KEYWORDS.has(prevToken.text.toUpperCase()) && !out.endsWith(' ') && !out.endsWith('\n')) {
        out += ' '
      }
      out += '('
      parenDepth++
      prevToken = tok
      continue
    }

    if (tok.kind === 'symbol' && tok.text === ')') {
      parenDepth = Math.max(0, parenDepth - 1)
      out += ')'
      prevToken = tok
      continue
    }

    if (tok.kind === 'symbol' && (tok.text === ',' || tok.text === ';' || tok.text === '.')) {
      out += tok.text
      prevToken = tok
      continue
    }

    const text = tok.kind === 'word' && UPPER_KEYWORDS.has(tok.text.toUpperCase()) ? tok.text.toUpperCase() : tok.text
    const skipSpace =
      !out ||
      out.endsWith('\n') ||
      out.endsWith('(') ||
      out.endsWith('.') ||
      (prevToken?.kind === 'symbol' && prevToken.text === '.')
    if (!skipSpace) out += ' '
    out += text
    prevToken = { ...tok, text }
  }

  return out.trim()
}

/**
 * Deterministic offline SQL formatter that uppercases keywords and breaks
 * major top-level clauses onto new lines while preserving string literals,
 * quoted identifiers, and comments.
 */
export function formatSql(sql: string): string {
  const statements = splitSqlStatements(sql)
  if (statements.length === 0) return sql.trim()
  return statements
    .map((slice) => formatSingleStatement(slice.sql))
    .filter(Boolean)
    .join(';\n\n') + (sql.trimEnd().endsWith(';') ? ';' : '')
}

/** Disambiguate duplicate column names (`id`, `id_2`, `id_3`, ...). */
export function disambiguateColumnNames(columns: readonly DatabaseQueryColumn[]): string[] {
  const seen = new Map<string, number>()
  return columns.map((col) => {
    const base = col.name || 'column'
    const count = seen.get(base) ?? 0
    seen.set(base, count + 1)
    return count === 0 ? base : `${base}_${count + 1}`
  })
}

function escapeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`
  }
  return value
}

/** Serialize query or table results as CSV, JSON, or SQL INSERT statements. */
export function serializeExport(
  format: DatabaseExportFormat,
  columns: readonly DatabaseQueryColumn[],
  rows: readonly DatabaseCellValue[][],
  tableName = 'table_name',
  engine: DatabaseEngine = 'sqlite',
): string {
  if (format === 'csv') {
    const header = columns.map((col) => escapeCsvCell(col.name)).join(',')
    const lines = rows.map((row) =>
      row
        .map((cell) => (cell === null ? '' : escapeCsvCell(formatCellValue(cell))))
        .join(','),
    )
    return [header, ...lines].join('\r\n') + (lines.length > 0 ? '\r\n' : '')
  }

  if (format === 'json') {
    const names = disambiguateColumnNames(columns)
    const objects = rows.map((row) => {
      const obj: Record<string, DatabaseCellValue> = {}
      for (let i = 0; i < names.length; i++) {
        obj[names[i]] = row[i] ?? null
      }
      return obj
    })
    return `${JSON.stringify(objects, null, 2)}\n`
  }

  const quotedTable = quoteIdentifier(tableName, engine)
  const quotedCols = columns.map((col) => quoteIdentifier(col.name, engine)).join(', ')
  if (rows.length === 0) return ''
  return `${rows
    .map((row) => {
      const values = columns.map((_col, i) => formatSqlLiteral(row[i] ?? null)).join(', ')
      return `INSERT INTO ${quotedTable} (${quotedCols}) VALUES (${values});`
    })
    .join('\n')}\n`
}

/** Build a `CREATE TABLE` DDL string from column drafts (for preview & execution). */
export function buildCreateTableSql(
  schema: string | undefined,
  name: string,
  columns: readonly DatabaseColumnDraft[],
  withoutRowId = false,
  engine: DatabaseEngine = 'sqlite',
): string {
  const tableRef = qualifyName(schema, name, engine)
  const pkCols = columns.filter((c) => c.primaryKey)
  const singlePk = pkCols.length === 1
  const defs = columns.map((col) => {
    const parts = [quoteIdentifier(col.name, engine), col.type.trim() || 'TEXT']
    if (singlePk && col.primaryKey) {
      parts.push('PRIMARY KEY')
      if (col.autoIncrement && engine === 'sqlite' && /^INTEGER$/i.test(col.type.trim())) {
        parts.push('AUTOINCREMENT')
      }
    }
    if (col.notNull) parts.push('NOT NULL')
    if (col.unique && !(singlePk && col.primaryKey)) parts.push('UNIQUE')
    if (col.defaultValue !== undefined && col.defaultValue.trim() !== '') {
      parts.push(`DEFAULT ${col.defaultValue.trim()}`)
    }
    return `  ${parts.join(' ')}`
  })
  if (pkCols.length > 1) {
    defs.push(`  PRIMARY KEY (${pkCols.map((c) => quoteIdentifier(c.name, engine)).join(', ')})`)
  }
  const suffix = withoutRowId && engine === 'sqlite' ? ' WITHOUT ROWID' : ''
  return `CREATE TABLE ${tableRef} (\n${defs.join(',\n')}\n)${suffix};`
}
