/**
 * Schema maintenance and inspection dialogs for the Database workbench:
 * Create Table, Add Column, Create Index, SQL Preview, and Cell Inspector.
 */
import { useMemo, useState } from 'react'
import { Copy, Plus, Trash2, X } from 'lucide-react'
import {
  formatCellValue,
  isBlobValue,
  type DatabaseCellValue,
  type DatabaseColumnDraft,
} from '@shared/database'
import { buildCreateTableSql } from '@shared/sqlUtils'
import { copyText } from '@renderer/state/actions/repository'
import { useDatabase } from '@renderer/state/databaseStore'
import { errorMessage } from '@renderer/api/client'
import { Button, IconButton } from '@renderer/ui/Button'

const SQLITE_TYPES = ['INTEGER', 'TEXT', 'REAL', 'BLOB', 'NUMERIC']

export function CreateTableDialog({
  connectionId,
  schema,
  onClose,
}: {
  connectionId: string
  schema: string
  onClose: () => void
}) {
  const [name, setName] = useState('')
  const [withoutRowId, setWithoutRowId] = useState(false)
  const [columns, setColumns] = useState<DatabaseColumnDraft[]>([
    { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true, notNull: true },
    { name: 'name', type: 'TEXT', notNull: true },
  ])
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const previewSql = useMemo(
    () => buildCreateTableSql(schema, name.trim() || 'new_table', columns, withoutRowId, 'sqlite'),
    [schema, name, columns, withoutRowId],
  )

  const updateCol = (idx: number, patch: Partial<DatabaseColumnDraft>) => {
    setColumns((prev) => prev.map((c, i) => (i === idx ? { ...c, ...patch } : c)))
  }

  const handleSubmit = async () => {
    setError(null)
    if (!name.trim()) {
      setError('Table name is required.')
      return
    }
    if (columns.some((c) => !c.name.trim())) {
      setError('All columns must have a name.')
      return
    }
    setSaving(true)
    try {
      await useDatabase.getState().createTable({
        connectionId,
        schema,
        name: name.trim(),
        columns,
        withoutRowId,
      })
      onClose()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="og-db-modal-backdrop" role="dialog" aria-modal="true" aria-label="Create table" data-testid="db-create-table-dialog">
      <div className="og-db-modal" style={{ maxWidth: 720 }}>
        <div className="og-db-modal__head">
          <h3>Create Table in {schema}</h3>
          <IconButton icon={X} label="Close" size="sm" onClick={onClose} />
        </div>
        <div className="og-db-modal__body">
          <div style={{ display: 'flex', gap: 12, alignItems: 'flex-end' }}>
            <div className="og-db-form-row" style={{ flex: 1 }}>
              <label htmlFor="db-new-table-name">Table Name</label>
              <input
                id="db-new-table-name"
                data-testid="db-new-table-name"
                type="text"
                placeholder="e.g. notes"
                value={name}
                onChange={(e) => setName(e.target.value)}
                autoFocus
              />
            </div>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 'var(--font-size-sm)', marginBottom: 6 }}>
              <input type="checkbox" checked={withoutRowId} onChange={(e) => setWithoutRowId(e.target.checked)} />
              WITHOUT ROWID
            </label>
          </div>

          <div className="og-db-col-builder">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span style={{ fontSize: 'var(--font-size-xs)', fontWeight: 600, color: 'var(--text-muted)' }}>Columns</span>
              <Button
                icon={Plus}
                size="sm"
                onClick={() => setColumns((prev) => [...prev, { name: `col_${prev.length + 1}`, type: 'TEXT' }])}
              >
                Add Column
              </Button>
            </div>
            {columns.map((col, idx) => (
              <div key={idx} className="og-db-col-builder__row">
                <input
                  type="text"
                  placeholder="Column name"
                  value={col.name}
                  onChange={(e) => updateCol(idx, { name: e.target.value })}
                />
                <select
                  className="og-db-select"
                  value={col.type}
                  onChange={(e) => updateCol(idx, { type: e.target.value })}
                >
                  {SQLITE_TYPES.map((t) => (
                    <option key={t} value={t}>{t}</option>
                  ))}
                </select>
                <label className="og-db-col-builder__check">
                  <input type="checkbox" checked={Boolean(col.primaryKey)} onChange={(e) => updateCol(idx, { primaryKey: e.target.checked })} />
                  PK
                </label>
                <label className="og-db-col-builder__check">
                  <input type="checkbox" checked={Boolean(col.notNull)} onChange={(e) => updateCol(idx, { notNull: e.target.checked })} />
                  NN
                </label>
                <label className="og-db-col-builder__check">
                  <input type="checkbox" checked={Boolean(col.unique)} onChange={(e) => updateCol(idx, { unique: e.target.checked })} />
                  UQ
                </label>
                <label className="og-db-col-builder__check">
                  <input
                    type="checkbox"
                    checked={Boolean(col.autoIncrement)}
                    disabled={!col.primaryKey || col.type !== 'INTEGER'}
                    onChange={(e) => updateCol(idx, { autoIncrement: e.target.checked })}
                  />
                  AI
                </label>
                <IconButton
                  icon={Trash2}
                  label="Remove column"
                  size="sm"
                  disabled={columns.length <= 1}
                  onClick={() => setColumns((prev) => prev.filter((_, i) => i !== idx))}
                />
              </div>
            ))}
          </div>

          <div className="og-db-form-row">
            <label>DDL Preview</label>
            <pre className="og-db-pre">{previewSql}</pre>
          </div>

          {error && <div className="og-db-banner og-db-banner--error">{error}</div>}
        </div>
        <div className="og-db-modal__foot">
          <Button size="sm" variant="ghost" onClick={onClose}>Cancel</Button>
          <Button size="sm" variant="primary" disabled={saving} onClick={() => void handleSubmit()} data-testid="db-create-table-submit">
            {saving ? 'Creating…' : 'Create Table'}
          </Button>
        </div>
      </div>
    </div>
  )
}

export function AddColumnDialog({
  connectionId,
  schema,
  table,
  onClose,
}: {
  connectionId: string
  schema: string
  table: string
  onClose: () => void
}) {
  const [name, setName] = useState('')
  const [type, setType] = useState('TEXT')
  const [notNull, setNotNull] = useState(false)
  const [defaultValue, setDefaultValue] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const handleSubmit = async () => {
    setError(null)
    if (!name.trim()) {
      setError('Column name is required.')
      return
    }
    setSaving(true)
    try {
      await useDatabase.getState().addColumn({
        connectionId,
        schema,
        table,
        column: { name: name.trim(), type, notNull, defaultValue: defaultValue.trim() || undefined },
      })
      onClose()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="og-db-modal-backdrop" role="dialog" aria-modal="true" aria-label="Add column">
      <div className="og-db-modal" style={{ maxWidth: 460 }}>
        <div className="og-db-modal__head">
          <h3>Add Column to {table}</h3>
          <IconButton icon={X} label="Close" size="sm" onClick={onClose} />
        </div>
        <div className="og-db-modal__body">
          <div className="og-db-form-row">
            <label htmlFor="db-add-col-name">Column Name</label>
            <input id="db-add-col-name" type="text" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
          </div>
          <div className="og-db-form-row">
            <label htmlFor="db-add-col-type">Type</label>
            <select id="db-add-col-type" value={type} onChange={(e) => setType(e.target.value)}>
              {SQLITE_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
          </div>
          <div className="og-db-form-row">
            <label htmlFor="db-add-col-default">Default Value (SQL expression, optional)</label>
            <input id="db-add-col-default" type="text" placeholder="e.g. '' or 0" value={defaultValue} onChange={(e) => setDefaultValue(e.target.value)} />
          </div>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 'var(--font-size-sm)' }}>
            <input type="checkbox" checked={notNull} onChange={(e) => setNotNull(e.target.checked)} />
            NOT NULL
          </label>
          {error && <div className="og-db-banner og-db-banner--error">{error}</div>}
        </div>
        <div className="og-db-modal__foot">
          <Button size="sm" variant="ghost" onClick={onClose}>Cancel</Button>
          <Button size="sm" variant="primary" disabled={saving} onClick={() => void handleSubmit()}>
            {saving ? 'Adding…' : 'Add Column'}
          </Button>
        </div>
      </div>
    </div>
  )
}

export function CreateIndexDialog({
  connectionId,
  schema,
  table,
  availableColumns,
  onClose,
}: {
  connectionId: string
  schema: string
  table: string
  availableColumns: string[]
  onClose: () => void
}) {
  const [name, setName] = useState(`idx_${table}_`)
  const [selected, setSelected] = useState<string[]>([])
  const [unique, setUnique] = useState(false)
  const [whereClause, setWhereClause] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const toggle = (col: string) => {
    setSelected((prev) => (prev.includes(col) ? prev.filter((c) => c !== col) : [...prev, col]))
  }

  const handleSubmit = async () => {
    setError(null)
    if (!name.trim()) return setError('Index name is required.')
    if (selected.length === 0) return setError('Select at least one column.')
    setSaving(true)
    try {
      await useDatabase.getState().createIndex({
        connectionId,
        schema,
        table,
        name: name.trim(),
        columns: selected,
        unique,
        whereClause: whereClause.trim() || undefined,
      })
      onClose()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="og-db-modal-backdrop" role="dialog" aria-modal="true" aria-label="Create index">
      <div className="og-db-modal" style={{ maxWidth: 480 }}>
        <div className="og-db-modal__head">
          <h3>Create Index on {table}</h3>
          <IconButton icon={X} label="Close" size="sm" onClick={onClose} />
        </div>
        <div className="og-db-modal__body">
          <div className="og-db-form-row">
            <label htmlFor="db-idx-name">Index Name</label>
            <input id="db-idx-name" type="text" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
          </div>
          <div className="og-db-form-row">
            <label>Columns</label>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              {availableColumns.map((col) => (
                <label key={col} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 'var(--font-size-sm)' }}>
                  <input type="checkbox" checked={selected.includes(col)} onChange={() => toggle(col)} />
                  {col}
                </label>
              ))}
            </div>
          </div>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 'var(--font-size-sm)' }}>
            <input type="checkbox" checked={unique} onChange={(e) => setUnique(e.target.checked)} />
            Unique index
          </label>
          <div className="og-db-form-row">
            <label htmlFor="db-idx-where">Partial WHERE clause (optional)</label>
            <input id="db-idx-where" type="text" placeholder="e.g. deleted_at IS NULL" value={whereClause} onChange={(e) => setWhereClause(e.target.value)} />
          </div>
          {error && <div className="og-db-banner og-db-banner--error">{error}</div>}
        </div>
        <div className="og-db-modal__foot">
          <Button size="sm" variant="ghost" onClick={onClose}>Cancel</Button>
          <Button size="sm" variant="primary" disabled={saving} onClick={() => void handleSubmit()}>
            {saving ? 'Creating…' : 'Create Index'}
          </Button>
        </div>
      </div>
    </div>
  )
}

export function SqlPreviewDialog({
  title,
  statements,
  onCommit,
  onClose,
}: {
  title: string
  statements: string[]
  onCommit?: () => void
  onClose: () => void
}) {
  const text = statements.join('\n')
  return (
    <div className="og-db-modal-backdrop" role="dialog" aria-modal="true" aria-label={title} data-testid="db-sql-preview-dialog">
      <div className="og-db-modal">
        <div className="og-db-modal__head">
          <h3>{title}</h3>
          <IconButton icon={X} label="Close" size="sm" onClick={onClose} />
        </div>
        <div className="og-db-modal__body">
          <pre className="og-db-pre" data-testid="db-sql-preview-text">{text || '-- No SQL statements --'}</pre>
        </div>
        <div className="og-db-modal__foot">
          <Button icon={Copy} size="sm" onClick={() => void copyText(text, 'SQL')}>Copy SQL</Button>
          <div style={{ flex: 1 }} />
          <Button size="sm" variant="ghost" onClick={onClose}>Close</Button>
          {onCommit && (
            <Button
              size="sm"
              variant="primary"
              data-testid="db-sql-preview-commit"
              onClick={() => {
                onCommit()
                onClose()
              }}
            >
              Commit Changes
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}

export function CellInspectorDialog({
  columnName,
  value,
  onClose,
}: {
  columnName: string
  value: DatabaseCellValue
  onClose: () => void
}) {
  const rawText = formatCellValue(value)
  let prettyText = rawText
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value)
      prettyText = JSON.stringify(parsed, null, 2)
    } catch {
      prettyText = value
    }
  } else if (isBlobValue(value)) {
    prettyText = `Binary BLOB (${value.byteLength} bytes)\nHex preview: 0x${value.hexPreview}${value.base64 ? `\n\nBase64:\n${value.base64}` : ''}`
  }

  return (
    <div className="og-db-modal-backdrop" role="dialog" aria-modal="true" aria-label="Cell value inspector">
      <div className="og-db-modal">
        <div className="og-db-modal__head">
          <h3>Value: {columnName}</h3>
          <IconButton icon={X} label="Close" size="sm" onClick={onClose} />
        </div>
        <div className="og-db-modal__body">
          <pre className="og-db-pre">{prettyText}</pre>
        </div>
        <div className="og-db-modal__foot">
          <Button icon={Copy} size="sm" onClick={() => void copyText(prettyText, 'Cell value')}>Copy</Button>
          <Button size="sm" variant="primary" onClick={onClose}>Close</Button>
        </div>
      </div>
    </div>
  )
}
