/**
 * Top-level Database querying and maintenance workbench view.
 * Combines the resizable Database Explorer sidebar, multi-tab workspace
 * (SQL Console, Table Data, Table Structure, Maintenance), onboarding empty
 * state with repository SQLite discovery, and schema/connection dialogs.
 */
import { useEffect, useState } from 'react'
import { Database, Plus, Table2, TableProperties, Terminal, Wrench, X } from 'lucide-react'
import type { DatabaseCellValue, DatabaseConnectionConfig } from '@shared/database'
import { useApp } from '@renderer/state/appStore'
import { useDatabase, type DatabaseWorkspaceTab } from '@renderer/state/databaseStore'
import { Resizer } from '@renderer/views/RepoView'
import { Button } from '@renderer/ui/Button'
import { cx } from '@renderer/util/cx'
import { fileSize } from '@renderer/util/format'
import { DatabaseExplorer } from '@renderer/components/database/DatabaseExplorer'
import { ConnectionDialog } from '@renderer/components/database/ConnectionDialog'
import { SqlConsolePane } from '@renderer/components/database/SqlConsolePane'
import { TableDataPane } from '@renderer/components/database/TableDataPane'
import { TableStructurePane } from '@renderer/components/database/TableStructurePane'
import { DatabaseMaintenancePane } from '@renderer/components/database/DatabaseMaintenancePane'
import {
  AddColumnDialog,
  CellInspectorDialog,
  CreateIndexDialog,
  CreateTableDialog,
  SqlPreviewDialog,
} from '@renderer/components/database/SchemaDialogs'
import '../styles/database.css'

const EXPLORER_WIDTH_KEY = 'opengit.db.explorer-width'

function readExplorerWidth(): number {
  try {
    const val = Number(localStorage.getItem(EXPLORER_WIDTH_KEY))
    if (Number.isFinite(val) && val >= 200 && val <= 540) return val
  } catch {
    // Ignore storage errors.
  }
  return 260
}

function tabIcon(kind: DatabaseWorkspaceTab['kind']) {
  switch (kind) {
    case 'console':
      return <Terminal className="og-db-tab__icon" aria-hidden />
    case 'table-data':
      return <Table2 className="og-db-tab__icon" aria-hidden />
    case 'table-structure':
      return <TableProperties className="og-db-tab__icon" aria-hidden />
    case 'maintenance':
      return <Wrench className="og-db-tab__icon" aria-hidden />
  }
}

export function DatabaseView() {
  const hydrated = useDatabase((s) => s.hydrated)
  const drivers = useDatabase((s) => s.drivers)
  const tabs = useDatabase((s) => s.tabs)
  const activeTabId = useDatabase((s) => s.activeTabId)
  const discoveredFiles = useDatabase((s) => s.discoveredFiles)
  const discovering = useDatabase((s) => s.discovering)
  const store = useDatabase.getState

  const [explorerWidth, setExplorerWidth] = useState(readExplorerWidth)
  const [connDialog, setConnDialog] = useState<{ open: boolean; mode: 'open' | 'create' | 'edit'; existing?: DatabaseConnectionConfig | null }>({
    open: false,
    mode: 'open',
  })
  const [createTableModal, setCreateTableModal] = useState<{ connectionId: string; schema: string } | null>(null)
  const [addColumnModal, setAddColumnModal] = useState<{ connectionId: string; schema: string; table: string } | null>(null)
  const [createIndexModal, setCreateIndexModal] = useState<{ connectionId: string; schema: string; table: string; columns: string[] } | null>(null)
  const [sqlPreview, setSqlPreview] = useState<{ statements: string[]; onCommit: () => void } | null>(null)
  const [cellInspector, setCellInspector] = useState<{ columnName: string; value: DatabaseCellValue } | null>(null)

  const discoverFromOpenRepos = () => {
    const repoPaths = useApp
      .getState()
      .tabs.filter((t): t is Extract<typeof t, { kind: 'repo' }> => t.kind === 'repo')
      .map((t) => t.repoPath)
    void store().discoverFromRepos(repoPaths)
  }

  useEffect(() => {
    if (!hydrated) {
      void store().hydrate()
    }
    discoverFromOpenRepos()
  }, [hydrated])

  const resizeExplorer = (delta: number) => {
    setExplorerWidth((curr) => {
      const next = Math.max(200, Math.min(540, curr + delta))
      try {
        localStorage.setItem(EXPLORER_WIDTH_KEY, String(next))
      } catch {
        // Ignore storage errors.
      }
      return next
    })
  }

  const activeTab = tabs.find((t) => t.id === activeTabId) ?? null

  return (
    <div className="og-db" data-testid="database-view">
      <DatabaseExplorer
        width={explorerWidth}
        onNewConnection={() => setConnDialog({ open: true, mode: 'open', existing: null })}
        onEditConnection={(conn) => setConnDialog({ open: true, mode: 'edit', existing: conn })}
        onCreateTable={(connectionId, schema) => setCreateTableModal({ connectionId, schema })}
        onAddColumn={(connectionId, schema, table) => setAddColumnModal({ connectionId, schema, table })}
        onCreateIndex={(connectionId, schema, table, columns) =>
          setCreateIndexModal({ connectionId, schema, table, columns })
        }
        onDiscoverRepos={discoverFromOpenRepos}
      />
      <Resizer side="left" label="Resize database explorer" onResize={resizeExplorer} />

      <div className="og-db-main">
        {tabs.length > 0 && (
          <div className="og-db-tabs" role="tablist">
            {tabs.map((tab) => {
              const active = tab.id === activeTabId
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={cx('og-db-tab', active && 'og-db-tab--active')}
                  onClick={() => store().setActiveTab(tab.id)}
                  data-testid={`db-tab-${tab.kind}`}
                >
                  {tabIcon(tab.kind)}
                  <span className="og-db-tab__label">{tab.title}</span>
                  <span
                    className="og-db-tab__close"
                    role="button"
                    aria-label={`Close ${tab.title}`}
                    onClick={(e) => {
                      e.stopPropagation()
                      store().closeTab(tab.id)
                    }}
                  >
                    <X size={12} />
                  </span>
                </button>
              )
            })}
            <button
              type="button"
              className="og-db-tab"
              title="New SQL Console"
              onClick={() => store().openConsole()}
              style={{ padding: '0 6px' }}
              data-testid="db-new-console-btn"
            >
              <Plus size={13} />
            </button>
          </div>
        )}

        {!activeTab ? (
          <div className="og-db-empty" data-testid="db-onboarding">
            <Database size={40} style={{ color: 'var(--accent)', opacity: 0.85 }} />
            <h2>Database Workbench</h2>
            <p>
              Inspect schemas, run multi-statement SQL queries, edit table rows transactionally,
              and maintain SQLite databases directly inside opengit.
            </p>
            <div className="og-db-empty__actions">
              <Button
                variant="primary"
                icon={Plus}
                onClick={() => setConnDialog({ open: true, mode: 'open', existing: null })}
                data-testid="db-empty-add-conn"
              >
                Add Connection
              </Button>
              <Button
                icon={Database}
                onClick={() => setConnDialog({ open: true, mode: 'create', existing: null })}
              >
                Create SQLite Database
              </Button>
              <Button
                icon={Terminal}
                onClick={() => store().openConsole()}
              >
                Open SQL Console
              </Button>
            </div>

            {(discovering || discoveredFiles.length > 0) && (
              <div className="og-db-discovered" data-testid="db-discovered-files">
                <div className="og-db-discovered__head">
                  {discovering
                    ? 'Scanning open repositories…'
                    : `Discovered SQLite Databases (${discoveredFiles.length})`}
                </div>
                {discoveredFiles.map((file) => (
                  <div key={file.filePath} className="og-db-discovered__row">
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontFamily: 'var(--font-mono)', fontSize: 12, color: 'var(--text-strong)', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {file.relativePath}
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--text-faint)' }}>{fileSize(file.sizeBytes)}</div>
                    </div>
                    <Button size="sm" onClick={() => void store().openSqliteFile(file.filePath)}>
                      Open
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : activeTab.kind === 'console' ? (
          <SqlConsolePane
            tab={activeTab}
            onInspectCell={(columnName, value) => setCellInspector({ columnName, value })}
          />
        ) : activeTab.kind === 'table-data' ? (
          <TableDataPane
            tab={activeTab}
            onPreviewSql={(statements, onCommit) => setSqlPreview({ statements, onCommit })}
            onInspectCell={(columnName, value) => setCellInspector({ columnName, value })}
          />
        ) : activeTab.kind === 'table-structure' ? (
          <TableStructurePane
            tab={activeTab}
            onAddColumn={(connectionId, schema, table) => setAddColumnModal({ connectionId, schema, table })}
            onCreateIndex={(connectionId, schema, table, columns) =>
              setCreateIndexModal({ connectionId, schema, table, columns })
            }
          />
        ) : (
          <DatabaseMaintenancePane tab={activeTab} />
        )}
      </div>

      <ConnectionDialog
        open={connDialog.open}
        mode={connDialog.mode}
        existing={connDialog.existing}
        drivers={drivers}
        onClose={() => setConnDialog({ open: false, mode: 'open', existing: null })}
      />

      {createTableModal && (
        <CreateTableDialog
          connectionId={createTableModal.connectionId}
          schema={createTableModal.schema}
          onClose={() => setCreateTableModal(null)}
        />
      )}

      {addColumnModal && (
        <AddColumnDialog
          connectionId={addColumnModal.connectionId}
          schema={addColumnModal.schema}
          table={addColumnModal.table}
          onClose={() => setAddColumnModal(null)}
        />
      )}

      {createIndexModal && (
        <CreateIndexDialog
          connectionId={createIndexModal.connectionId}
          schema={createIndexModal.schema}
          table={createIndexModal.table}
          availableColumns={createIndexModal.columns}
          onClose={() => setCreateIndexModal(null)}
        />
      )}

      {sqlPreview && (
        <SqlPreviewDialog
          title="Preview Staged SQL Changes"
          statements={sqlPreview.statements}
          onCommit={sqlPreview.onCommit}
          onClose={() => setSqlPreview(null)}
        />
      )}

      {cellInspector && (
        <CellInspectorDialog
          columnName={cellInspector.columnName}
          value={cellInspector.value}
          onClose={() => setCellInspector(null)}
        />
      )}
    </div>
  )
}
