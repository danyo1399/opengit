/**
 * Reusable DataGrip-style result and editable table grid.
 * Used in both read-only SQL console results and editable Table Data tabs.
 */
import { useEffect, useRef, useState } from 'react'
import { ArrowDown, ArrowUp, KeyRound } from 'lucide-react'
import {
  formatCellValue,
  isBigIntValue,
  isBlobValue,
  parseEditedCellValue,
  type DatabaseCellValue,
  type DatabaseQueryColumn,
} from '@shared/database'
import { serializeExport } from '@shared/sqlUtils'
import { copyText } from '@renderer/state/actions/repository'
import { openContextMenu, type MenuItem } from '@renderer/state/uiStore'
import { cx } from '@renderer/util/cx'

export interface ResultGridProps {
  columns: DatabaseQueryColumn[]
  rows: DatabaseCellValue[][]
  rowNumberOffset?: number
  primaryKeyColumns?: string[]
  sortColumn?: string | null
  sortDirection?: 'asc' | 'desc'
  onSort?: (columnName: string) => void
  editable?: boolean
  pendingUpdates?: Record<number, Record<string, DatabaseCellValue>>
  pendingDeletes?: number[]
  pendingInserts?: Array<Record<string, DatabaseCellValue>>
  onEditCell?: (rowIndex: number, columnName: string, value: DatabaseCellValue) => void
  onEditInsertCell?: (insertIndex: number, columnName: string, value: DatabaseCellValue) => void
  onRemoveInsert?: (insertIndex: number) => void
  onToggleDeleteRow?: (rowIndex: number) => void
  onInspectCell?: (columnName: string, value: DatabaseCellValue) => void
  tableName?: string
  testId?: string
}

function renderCellContent(value: DatabaseCellValue) {
  if (value === null) {
    return <span className="og-db-null">NULL</span>
  }
  if (isBlobValue(value)) {
    return <span className="og-db-blob">{formatCellValue(value)}</span>
  }
  if (isBigIntValue(value)) {
    return <span className="og-db-num">{value.value}</span>
  }
  if (typeof value === 'number') {
    return <span className="og-db-num">{String(value)}</span>
  }
  if (typeof value === 'boolean') {
    return <span className="og-db-num">{value ? 'true' : 'false'}</span>
  }
  return value
}

interface EditingState {
  scope: 'row' | 'insert'
  index: number
  colIdx: number
  columnName: string
  columnType?: string | null
  draft: string
}

export function ResultGrid({
  columns,
  rows,
  rowNumberOffset = 0,
  primaryKeyColumns = [],
  sortColumn,
  sortDirection,
  onSort,
  editable = false,
  pendingUpdates = {},
  pendingDeletes = [],
  pendingInserts = [],
  onEditCell,
  onEditInsertCell,
  onRemoveInsert,
  onToggleDeleteRow,
  onInspectCell,
  tableName = 'table_name',
  testId = 'db-result-grid',
}: ResultGridProps) {
  const [editing, setEditing] = useState<EditingState | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const pkSet = new Set(primaryKeyColumns)
  const deletedSet = new Set(pendingDeletes)

  useEffect(() => {
    if (editing && inputRef.current) {
      inputRef.current.focus()
      inputRef.current.select()
    }
  }, [editing?.scope, editing?.index, editing?.colIdx])

  const commitEdit = (isNull: boolean) => {
    if (!editing) return
    const nextValue = parseEditedCellValue(editing.draft, isNull, editing.columnType ?? undefined)
    if (editing.scope === 'row') {
      onEditCell?.(editing.index, editing.columnName, nextValue)
    } else {
      onEditInsertCell?.(editing.index, editing.columnName, nextValue)
    }
    setEditing(null)
  }

  const startEdit = (
    scope: 'row' | 'insert',
    index: number,
    colIdx: number,
    col: DatabaseQueryColumn,
    currentVal: DatabaseCellValue,
  ) => {
    if (!editable) return
    if (scope === 'row' && deletedSet.has(index)) return
    const draft =
      currentVal === null
        ? ''
        : isBigIntValue(currentVal)
          ? currentVal.value
          : isBlobValue(currentVal)
            ? currentVal.hexPreview
            : String(currentVal)
    setEditing({ scope, index, colIdx, columnName: col.name, columnType: col.type, draft })
  }

  const openCellMenu = (
    event: React.MouseEvent,
    rowValues: DatabaseCellValue[],
    rowIndex: number,
    col: DatabaseQueryColumn,
    value: DatabaseCellValue,
  ) => {
    const items: MenuItem[] = [
      ...(onInspectCell
        ? [{ label: 'Inspect Value…', onSelect: () => onInspectCell(col.name, value) }]
        : []),
      { label: 'Copy Cell', onSelect: () => void copyText(formatCellValue(value), 'Cell value') },
      {
        label: 'Copy Row as JSON',
        onSelect: () => void copyText(serializeExport('json', columns, [rowValues], tableName), 'Row JSON'),
      },
      {
        label: 'Copy Row as SQL INSERT',
        onSelect: () => void copyText(serializeExport('sql-insert', columns, [rowValues], tableName), 'Row SQL'),
      },
    ]
    if (editable && onEditCell && !deletedSet.has(rowIndex)) {
      items.push(
        { type: 'separator' },
        { label: 'Edit Cell', onSelect: () => startEdit('row', rowIndex, columns.indexOf(col), col, value) },
        { label: 'Set NULL', onSelect: () => onEditCell(rowIndex, col.name, null) },
      )
    }
    if (editable && onToggleDeleteRow) {
      items.push({
        label: deletedSet.has(rowIndex) ? 'Undo Delete Row' : 'Delete Row',
        danger: !deletedSet.has(rowIndex),
        onSelect: () => onToggleDeleteRow(rowIndex),
      })
    }
    openContextMenu(event, items)
  }

  return (
    <div className="og-db-grid-wrap" data-testid={testId}>
      <table className="og-db-grid">
        <thead>
          <tr>
            <th className="og-db-grid__rownum">#</th>
            {columns.map((col, colIdx) => {
              const sorted = sortColumn === col.name
              const isPk = pkSet.has(col.name)
              return (
                <th
                  key={`${col.name}-${colIdx}`}
                  className={cx(onSort && 'og-db-grid__sortable')}
                  onClick={onSort ? () => onSort(col.name) : undefined}
                  title={col.type ? `${col.name} (${col.type})` : col.name}
                >
                  <span className="og-db-grid__th-inner">
                    {isPk && <KeyRound size={11} className="og-db-grid__pk" aria-label="Primary key" />}
                    <span>{col.name}</span>
                    {col.type && <span className="og-db-grid__coltype">{col.type}</span>}
                    {sorted && (sortDirection === 'desc' ? <ArrowDown size={11} /> : <ArrowUp size={11} />)}
                  </span>
                </th>
              )
            })}
          </tr>
        </thead>
        <tbody>
          {pendingInserts.map((insertRow, insertIdx) => (
            <tr key={`ins-${insertIdx}`} className="og-db-grid__row--inserted" data-testid={`db-insert-row-${insertIdx}`}>
              <td
                className="og-db-grid__rownum"
                title="Click to remove staged row"
                style={{ cursor: 'pointer' }}
                onClick={() => onRemoveInsert?.(insertIdx)}
              >
                +
              </td>
              {columns.map((col, colIdx) => {
                const value: DatabaseCellValue = col.name in insertRow ? insertRow[col.name] : null
                const isEditing = editing?.scope === 'insert' && editing.index === insertIdx && editing.colIdx === colIdx
                return (
                  <td
                    key={`ins-${insertIdx}-${colIdx}`}
                    onDoubleClick={() => startEdit('insert', insertIdx, colIdx, col, value)}
                    data-testid={`db-insert-cell-${insertIdx}-${col.name}`}
                  >
                    {isEditing ? (
                      <div className="og-db-cell-editor">
                        <input
                          ref={inputRef}
                          value={editing.draft}
                          onChange={(e) => setEditing((prev) => (prev ? { ...prev, draft: e.target.value } : null))}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault()
                              commitEdit(false)
                            } else if (e.key === 'Escape') {
                              e.preventDefault()
                              setEditing(null)
                            }
                          }}
                          onBlur={() => commitEdit(false)}
                        />
                        <button
                          type="button"
                          onMouseDown={(e) => {
                            e.preventDefault()
                            commitEdit(true)
                          }}
                        >
                          NULL
                        </button>
                      </div>
                    ) : (
                      renderCellContent(value)
                    )}
                  </td>
                )
              })}
            </tr>
          ))}

          {rows.map((row, rowIdx) => {
            const isDeleted = deletedSet.has(rowIdx)
            const rowUpdates = pendingUpdates[rowIdx] ?? {}
            const effectiveRow = columns.map((col, colIdx) =>
              col.name in rowUpdates ? rowUpdates[col.name] : (row[colIdx] ?? null),
            )
            return (
              <tr
                key={`row-${rowIdx}`}
                className={cx(isDeleted && 'og-db-grid__row--deleted')}
                data-testid={`db-row-${rowIdx}`}
              >
                <td className="og-db-grid__rownum">{rowNumberOffset + rowIdx + 1}</td>
                {columns.map((col, colIdx) => {
                  const isModified = col.name in rowUpdates
                  const value = effectiveRow[colIdx]
                  const isEditing = editing?.scope === 'row' && editing.index === rowIdx && editing.colIdx === colIdx
                  return (
                    <td
                      key={`cell-${rowIdx}-${colIdx}`}
                      className={cx(isModified && !isDeleted && 'og-db-grid__cell--modified')}
                      data-testid={`db-cell-${rowIdx}-${col.name}`}
                      onDoubleClick={() => startEdit('row', rowIdx, colIdx, col, value)}
                      onContextMenu={(e) => openCellMenu(e, effectiveRow, rowIdx, col, value)}
                    >
                      {isEditing ? (
                        <div className="og-db-cell-editor">
                          <input
                            ref={inputRef}
                            data-testid="db-cell-editor-input"
                            value={editing.draft}
                            onChange={(e) => setEditing((prev) => (prev ? { ...prev, draft: e.target.value } : null))}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault()
                                commitEdit(false)
                              } else if (e.key === 'Escape') {
                                e.preventDefault()
                                setEditing(null)
                              }
                            }}
                            onBlur={() => commitEdit(false)}
                          />
                          <button
                            type="button"
                            onMouseDown={(e) => {
                              e.preventDefault()
                              commitEdit(true)
                            }}
                          >
                            NULL
                          </button>
                        </div>
                      ) : (
                        renderCellContent(value)
                      )}
                    </td>
                  )
                })}
              </tr>
            )
          })}

          {rows.length === 0 && pendingInserts.length === 0 && (
            <tr>
              <td colSpan={Math.max(1, columns.length + 1)} style={{ textAlign: 'center', color: 'var(--text-faint)', padding: 24 }}>
                No rows returned.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  )
}
