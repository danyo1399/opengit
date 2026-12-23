/**
 * DataGrip-style Table Data browser: WHERE filter bar, column sorting,
 * pagination, staged inline editing (update/insert/delete), SQL preview,
 * atomic transaction commit, revert, and CSV/JSON/SQL export.
 */
import {
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Download,
  Eye,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  TableProperties,
  Terminal,
  X,
} from 'lucide-react'
import type { DatabaseCellValue, DatabaseExportFormat } from '@shared/database'
import { api, errorMessage } from '@renderer/api/client'
import {
  countPendingTableEdits,
  selectSampleSql,
  useDatabase,
  type TableDataTabState,
} from '@renderer/state/databaseStore'
import { openDropdown, toast } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { ResultGrid } from './ResultGrid'

export function TableDataPane({
  tab,
  onPreviewSql,
  onInspectCell,
}: {
  tab: TableDataTabState
  onPreviewSql: (statements: string[], onCommit: () => void) => void
  onInspectCell: (columnName: string, value: DatabaseCellValue) => void
}) {
  const store = useDatabase.getState
  const pendingCount = countPendingTableEdits(tab)
  const data = tab.data
  const totalPages = data ? Math.max(1, Math.ceil(data.totalRows / data.pageSize)) : 1
  const rangeStart = data && data.totalRows > 0 ? data.page * data.pageSize + 1 : 0
  const rangeEnd = data ? Math.min(data.totalRows, data.page * data.pageSize + data.rows.length) : 0

  const applyFilter = () => {
    void store().loadTableData(tab.id, { page: 0, appliedWhereClause: tab.whereClause.trim() })
  }

  const clearFilter = () => {
    void store().loadTableData(tab.id, { page: 0, whereClause: '', appliedWhereClause: '' })
  }

  const handleSort = (columnName: string) => {
    const nextDir = tab.sortColumn === columnName && tab.sortDirection === 'asc' ? 'desc' : 'asc'
    void store().loadTableData(tab.id, { sortColumn: columnName, sortDirection: nextDir, page: 0 })
  }

  const handlePreview = async () => {
    const statements = await store().previewTableEdits(tab.id)
    if (!statements) return
    onPreviewSql(statements, () => {
      void store().commitTableEdits(tab.id)
    })
  }

  const handleExport = async (format: DatabaseExportFormat) => {
    if (!data) return
    const ext = format === 'sql-insert' ? 'sql' : format
    const destinationPath = await api.app.pickSavePath({
      title: `Export "${tab.table}" as ${format.toUpperCase()}`,
      defaultPath: `${tab.table}.${ext}`,
    })
    if (!destinationPath) return
    try {
      await api.database.exportResults({
        format,
        destinationPath,
        columns: data.columns,
        rows: data.rows,
        tableName: tab.table,
      })
      toast('success', `Exported ${data.rows.length} row(s)`, destinationPath)
    } catch (err) {
      toast('error', 'Export failed', errorMessage(err))
    }
  }

  return (
    <div className="og-db-console" data-testid="db-table-data">
      <div className="og-db-toolbar">
        <span className="og-db-breadcrumb">
          <span>{tab.schema}</span>
          <span>/</span>
          <strong>{tab.table}</strong>
        </span>

        <IconButton
          icon={RefreshCw}
          label="Reload table data"
          size="sm"
          disabled={tab.loading}
          onClick={() => void store().loadTableData(tab.id)}
          data-testid="db-table-refresh"
        />

        {data?.editable && (
          <>
            <div className="og-db-toolbar__divider" />
            <Button
              icon={Plus}
              size="sm"
              onClick={() => store().stageRowInsert(tab.id)}
              data-testid="db-table-add-row"
            >
              Add Row
            </Button>
          </>
        )}

        {pendingCount > 0 && (
          <>
            <span className="og-db-badge og-db-badge--warning" data-testid="db-pending-count">
              {pendingCount} pending edit(s)
            </span>
            <Button icon={Eye} size="sm" onClick={() => void handlePreview()} data-testid="db-table-preview-sql">
              Preview SQL
            </Button>
            <Button
              icon={Save}
              size="sm"
              variant="primary"
              disabled={tab.submitting}
              onClick={() => void store().commitTableEdits(tab.id)}
              data-testid="db-table-commit"
            >
              {tab.submitting ? 'Committing…' : 'Commit Changes'}
            </Button>
            <Button
              icon={RotateCcw}
              size="sm"
              variant="ghost"
              onClick={() => store().revertTableEdits(tab.id)}
              data-testid="db-table-revert"
            >
              Revert
            </Button>
          </>
        )}

        <div className="og-db-toolbar__spacer" />

        <Button
          icon={TableProperties}
          size="sm"
          onClick={() => store().openTableStructure(tab.connectionId, tab.schema, tab.table)}
        >
          Structure
        </Button>
        <Button
          icon={Terminal}
          size="sm"
          onClick={() => store().openConsole(tab.connectionId, selectSampleSql(tab.schema, tab.table))}
        >
          Console
        </Button>
        <Button
          icon={Download}
          size="sm"
          disabled={!data}
          onClick={(e) =>
            openDropdown(e.currentTarget, [
              { label: 'Export page as CSV…', onSelect: () => void handleExport('csv') },
              { label: 'Export page as JSON…', onSelect: () => void handleExport('json') },
              { label: 'Export page as SQL INSERT…', onSelect: () => void handleExport('sql-insert') },
            ])
          }
        >
          Export
        </Button>
      </div>

      <div className="og-db-filter">
        <span className="og-db-filter__prefix">WHERE</span>
        <input
          className="og-db-filter__input"
          data-testid="db-where-input"
          type="text"
          placeholder="e.g. id > 10 AND name LIKE 'A%'"
          value={tab.whereClause}
          onChange={(e) => store().updateTableDataTab(tab.id, { whereClause: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === 'Enter') applyFilter()
          }}
        />
        <Button size="sm" onClick={applyFilter} data-testid="db-where-apply">
          Apply
        </Button>
        {(tab.whereClause || tab.appliedWhereClause) && (
          <IconButton icon={X} label="Clear filter" size="sm" onClick={clearFilter} data-testid="db-where-clear" />
        )}
      </div>

      {data && !data.editable && (
        <div className="og-db-banner og-db-banner--warning">
          <span>Read-only: {data.editBlockedReason ?? 'Table cannot be edited inline.'}</span>
        </div>
      )}

      {tab.error && (
        <div className="og-db-banner og-db-banner--error" data-testid="db-table-error">
          <span>{tab.error}</span>
        </div>
      )}

      {data ? (
        <ResultGrid
          columns={data.columns}
          rows={data.rows}
          rowNumberOffset={data.page * data.pageSize}
          primaryKeyColumns={data.primaryKeyColumns}
          sortColumn={tab.sortColumn}
          sortDirection={tab.sortDirection}
          onSort={handleSort}
          editable={data.editable}
          pendingUpdates={tab.pendingUpdates}
          pendingDeletes={tab.pendingDeletes}
          pendingInserts={tab.pendingInserts}
          onEditCell={(rowIdx, colName, value) => store().stageCellUpdate(tab.id, rowIdx, colName, value)}
          onEditInsertCell={(insIdx, colName, value) => store().updateStagedInsertCell(tab.id, insIdx, colName, value)}
          onRemoveInsert={(insIdx) => store().removeStagedInsert(tab.id, insIdx)}
          onToggleDeleteRow={(rowIdx) => store().toggleRowDelete(tab.id, rowIdx)}
          onInspectCell={onInspectCell}
          tableName={tab.table}
          testId="db-table-grid"
        />
      ) : (
        <div className="og-db-empty">
          <p>{tab.loading ? 'Loading rows…' : 'No data loaded.'}</p>
        </div>
      )}

      <div className="og-db-pager">
        <span data-testid="db-pager-info">
          {data ? `${rangeStart}–${rangeEnd} of ${data.totalRows} row(s) · ${data.durationMs} ms` : '—'}
        </span>
        <div className="og-db-toolbar__spacer" />
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          Page size
          <select
            className="og-db-select"
            value={tab.pageSize}
            onChange={(e) => void store().loadTableData(tab.id, { pageSize: Number(e.target.value), page: 0 })}
          >
            {[25, 50, 100, 250, 500].map((n) => (
              <option key={n} value={n}>{n}</option>
            ))}
          </select>
        </label>
        <IconButton
          icon={ChevronsLeft}
          label="First page"
          size="sm"
          disabled={tab.page <= 0}
          onClick={() => void store().loadTableData(tab.id, { page: 0 })}
        />
        <IconButton
          icon={ChevronLeft}
          label="Previous page"
          size="sm"
          disabled={tab.page <= 0}
          onClick={() => void store().loadTableData(tab.id, { page: tab.page - 1 })}
        />
        <span>Page {tab.page + 1} / {totalPages}</span>
        <IconButton
          icon={ChevronRight}
          label="Next page"
          size="sm"
          disabled={tab.page + 1 >= totalPages}
          onClick={() => void store().loadTableData(tab.id, { page: tab.page + 1 })}
        />
        <IconButton
          icon={ChevronsRight}
          label="Last page"
          size="sm"
          disabled={tab.page + 1 >= totalPages}
          onClick={() => void store().loadTableData(tab.id, { page: totalPages - 1 })}
        />
      </div>
    </div>
  )
}
