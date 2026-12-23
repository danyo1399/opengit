/**
 * Table / View Structure & DDL inspector pane.
 * Shows columns, indexes, foreign keys, triggers, and formatted DDL.
 */
import { Copy, KeyRound, Plus, RefreshCw, Table2, Trash2, Zap } from 'lucide-react'
import { api, errorMessage } from '@renderer/api/client'
import { CodeView } from '@renderer/components/code/CodeView'
import { copyText } from '@renderer/state/actions/repository'
import {
  useDatabase,
  type StructureSubTab,
  type TableStructureTabState,
} from '@renderer/state/databaseStore'
import { confirm } from '@renderer/ui/confirm'
import { prompt } from '@renderer/ui/prompt'
import { Button, IconButton } from '@renderer/ui/Button'
import { cx } from '@renderer/util/cx'

const SUB_TABS: Array<{ id: StructureSubTab; label: string }> = [
  { id: 'columns', label: 'Columns' },
  { id: 'indexes', label: 'Indexes' },
  { id: 'foreign-keys', label: 'Foreign Keys' },
  { id: 'triggers', label: 'Triggers' },
  { id: 'ddl', label: 'DDL' },
]

export function TableStructurePane({
  tab,
  onAddColumn,
  onCreateIndex,
}: {
  tab: TableStructureTabState
  onAddColumn: (connectionId: string, schema: string, table: string) => void
  onCreateIndex: (connectionId: string, schema: string, table: string, columns: string[]) => void
}) {
  const store = useDatabase.getState
  const conn = useDatabase((s) => s.connections.find((c) => c.id === tab.connectionId))
  const struct = tab.structure
  const canMutate = Boolean(conn && !conn.readOnly && struct?.kind === 'table')

  const reload = async () => {
    store().updateTableStructureTab(tab.id, { loading: true, error: null })
    try {
      const next = await api.database.getTableStructure(tab.connectionId, tab.schema, tab.table)
      store().updateTableStructureTab(tab.id, { structure: next, loading: false })
    } catch (err) {
      store().updateTableStructureTab(tab.id, { loading: false, error: errorMessage(err) })
    }
  }

  const handleRename = async () => {
    const next = await prompt<string>({
      title: `Rename table "${tab.table}"`,
      fields: [{ name: 'name', type: 'text', label: 'New table name', value: tab.table, autoFocus: true, selectOnFocus: true }],
      submitLabel: 'Rename',
      onSubmit: (values) => String(values.name ?? '').trim(),
    })
    if (next && next !== tab.table) {
      await store().renameTable({
        connectionId: tab.connectionId,
        schema: tab.schema,
        table: tab.table,
        newName: next,
      })
    }
  }

  const handleDrop = async () => {
    const kind = struct?.kind ?? 'table'
    const ok = await confirm({
      title: `Drop ${kind} "${tab.table}"?`,
      description: `This permanently deletes ${kind} "${tab.schema}.${tab.table}".`,
      confirmLabel: `Drop ${kind}`,
      danger: true,
    })
    if (ok) await store().dropObject({ connectionId: tab.connectionId, schema: tab.schema, kind, name: tab.table })
  }

  return (
    <div className="og-db-console" data-testid="db-table-structure">
      <div className="og-db-toolbar">
        <span className="og-db-breadcrumb">
          <span>{tab.schema}</span>
          <span>/</span>
          <strong>{tab.table}</strong>
          {struct && <span className="og-db-badge">{struct.kind.toUpperCase()}</span>}
        </span>

        <IconButton icon={RefreshCw} label="Reload structure" size="sm" onClick={() => void reload()} />
        <Button icon={Table2} size="sm" onClick={() => store().openTableData(tab.connectionId, tab.schema, tab.table)}>
          Open Data
        </Button>

        {canMutate && (
          <>
            <div className="og-db-toolbar__divider" />
            <Button icon={Plus} size="sm" onClick={() => onAddColumn(tab.connectionId, tab.schema, tab.table)}>
              Add Column
            </Button>
            <Button
              icon={Zap}
              size="sm"
              onClick={() => onCreateIndex(tab.connectionId, tab.schema, tab.table, struct?.columns.map((c) => c.name) ?? [])}
            >
              Create Index
            </Button>
            <Button size="sm" onClick={() => void handleRename()}>Rename</Button>
            <Button icon={Trash2} size="sm" variant="danger" onClick={() => void handleDrop()}>Drop</Button>
          </>
        )}
      </div>

      <div className="og-db-result-tabs">
        {SUB_TABS.map((st) => (
          <button
            key={st.id}
            type="button"
            className={cx('og-db-result-tab', tab.activeSubTab === st.id && 'og-db-result-tab--active')}
            onClick={() => store().updateTableStructureTab(tab.id, { activeSubTab: st.id })}
            data-testid={`db-struct-tab-${st.id}`}
          >
            {st.label}
          </button>
        ))}
      </div>

      {tab.error && <div className="og-db-banner og-db-banner--error">{tab.error}</div>}

      {!struct ? (
        <div className="og-db-empty"><p>{tab.loading ? 'Loading structure…' : 'No structure loaded.'}</p></div>
      ) : tab.activeSubTab === 'columns' ? (
        <div className="og-db-grid-wrap">
          <table className="og-db-grid">
            <thead>
              <tr>
                <th className="og-db-grid__rownum">#</th>
                <th>Name</th>
                <th>Type</th>
                <th>Not Null</th>
                <th>Default</th>
                <th>Primary Key</th>
                <th>Notes</th>
              </tr>
            </thead>
            <tbody>
              {struct.columns.map((col, idx) => (
                <tr key={col.name}>
                  <td className="og-db-grid__rownum">{idx + 1}</td>
                  <td>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                      {col.primaryKeyPosition > 0 && <KeyRound size={11} className="og-db-grid__pk" />}
                      <strong>{col.name}</strong>
                    </span>
                  </td>
                  <td>{col.type || 'ANY'}</td>
                  <td>{col.notNull ? 'YES' : 'NO'}</td>
                  <td>{col.defaultValue ?? <span className="og-db-null">NULL</span>}</td>
                  <td>{col.primaryKeyPosition > 0 ? `#${col.primaryKeyPosition}` : '—'}</td>
                  <td>
                    {[
                      col.autoIncrement ? 'AUTOINCREMENT' : '',
                      col.hidden ? `HIDDEN(${col.hidden})` : '',
                    ]
                      .filter(Boolean)
                      .join(', ') || '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : tab.activeSubTab === 'indexes' ? (
        <div className="og-db-grid-wrap">
          <table className="og-db-grid">
            <thead>
              <tr>
                <th>Name</th>
                <th>Unique</th>
                <th>Columns</th>
                <th>Origin</th>
                <th>Partial</th>
              </tr>
            </thead>
            <tbody>
              {struct.indexes.length === 0 ? (
                <tr><td colSpan={5} style={{ padding: 20, textAlign: 'center', color: 'var(--text-faint)' }}>No indexes.</td></tr>
              ) : (
                struct.indexes.map((idx) => (
                  <tr key={idx.name}>
                    <td><strong>{idx.name}</strong></td>
                    <td>{idx.unique ? 'YES' : 'NO'}</td>
                    <td>{idx.columns.join(', ')}</td>
                    <td>{idx.origin}</td>
                    <td>{idx.partial ? 'YES' : 'NO'}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      ) : tab.activeSubTab === 'foreign-keys' ? (
        <div className="og-db-grid-wrap">
          <table className="og-db-grid">
            <thead>
              <tr>
                <th>From Column</th>
                <th>Referenced Table</th>
                <th>Referenced Column</th>
                <th>On Update</th>
                <th>On Delete</th>
              </tr>
            </thead>
            <tbody>
              {struct.foreignKeys.length === 0 ? (
                <tr><td colSpan={5} style={{ padding: 20, textAlign: 'center', color: 'var(--text-faint)' }}>No foreign keys.</td></tr>
              ) : (
                struct.foreignKeys.map((fk, i) => (
                  <tr key={`${fk.id}-${fk.seq}-${i}`}>
                    <td><strong>{fk.from}</strong></td>
                    <td>{fk.table}</td>
                    <td>{fk.to ?? '—'}</td>
                    <td>{fk.onUpdate}</td>
                    <td>{fk.onDelete}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      ) : tab.activeSubTab === 'triggers' ? (
        <div className="og-db-scroll-pane">
          {struct.triggers.length === 0 ? (
            <span className="og-muted">No triggers defined for this table.</span>
          ) : (
            struct.triggers.map((tr) => (
              <div key={tr.name} style={{ marginBottom: 14 }}>
                <strong style={{ display: 'block', marginBottom: 4 }}>{tr.name}</strong>
                <pre className="og-db-pre">{tr.sql ?? ''}</pre>
              </div>
            ))
          )}
        </div>
      ) : (
        <div className="og-db-scroll-pane">
          <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 8 }}>
            <Button icon={Copy} size="sm" onClick={() => void copyText(struct.ddl ?? '', 'DDL')}>
              Copy DDL
            </Button>
          </div>
          {struct.ddl ? (
            <div style={{ border: '1px solid var(--border-soft)', borderRadius: 'var(--radius)', overflow: 'hidden' }}>
              <CodeView lines={struct.ddl.split('\n')} language="sql" />
            </div>
          ) : (
            <span className="og-muted">DDL unavailable.</span>
          )}
        </div>
      )}
    </div>
  )
}
