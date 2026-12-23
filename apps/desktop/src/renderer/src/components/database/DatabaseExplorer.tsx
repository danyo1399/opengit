/**
 * DataGrip-style Database Explorer sidebar: connections, schemas, tables
 * (expandable to columns/indexes/FKs/triggers), views, indexes, triggers,
 * saved queries, text filter, and right-click context menus.
 */
import { useMemo, useState, type ReactNode } from 'react'
import {
  Bookmark,
  ChevronDown,
  ChevronRight,
  Database,
  Eye,
  Folder,
  KeyRound,
  Link2,
  ListTree,
  Plus,
  RefreshCw,
  ScanSearch,
  Table2,
  Terminal,
  Trash2,
  Wrench,
  Zap,
} from 'lucide-react'
import type { DatabaseConnectionConfig, DatabaseObjectKind, DatabaseSchemaInfo } from '@shared/database'
import { selectSampleSql, structureCacheKey, useDatabase } from '@renderer/state/databaseStore'
import { confirm } from '@renderer/ui/confirm'
import { prompt } from '@renderer/ui/prompt'
import { openContextMenu, type MenuItem } from '@renderer/state/uiStore'
import { IconButton } from '@renderer/ui/Button'
import { cx } from '@renderer/util/cx'

export interface DatabaseExplorerProps {
  width: number
  onNewConnection: () => void
  onEditConnection: (conn: DatabaseConnectionConfig) => void
  onCreateTable: (connectionId: string, schema: string) => void
  onAddColumn: (connectionId: string, schema: string, table: string) => void
  onCreateIndex: (connectionId: string, schema: string, table: string, columns: string[]) => void
  onDiscoverRepos: () => void
}

function TreeRow({
  depth,
  expandable,
  expanded,
  onToggle,
  icon,
  label,
  meta,
  badge,
  selected,
  system,
  onClick,
  onDoubleClick,
  onContextMenu,
  testId,
}: {
  depth: number
  expandable?: boolean
  expanded?: boolean
  onToggle?: () => void
  icon: ReactNode
  label: string
  meta?: string
  badge?: string
  selected?: boolean
  system?: boolean
  onClick?: () => void
  onDoubleClick?: () => void
  onContextMenu?: (event: React.MouseEvent) => void
  testId?: string
}) {
  return (
    <div
      role="treeitem"
      aria-expanded={expandable ? expanded : undefined}
      className={cx('og-db-tree-row', selected && 'og-db-tree-row--selected', system && 'og-db-tree-row--system')}
      style={{ paddingLeft: 8 + depth * 14 }}
      onClick={onClick}
      onDoubleClick={onDoubleClick}
      onContextMenu={onContextMenu}
      data-testid={testId}
    >
      <span
        className="og-db-tree-row__chev"
        onClick={(e) => {
          if (expandable && onToggle) {
            e.stopPropagation()
            onToggle()
          }
        }}
      >
        {expandable ? expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} /> : null}
      </span>
      {icon}
      <span className="og-db-tree-row__label">{label}</span>
      {badge && <span className="og-db-tree-row__badge">{badge}</span>}
      {meta && <span className="og-db-tree-row__meta">{meta}</span>}
    </div>
  )
}

export function DatabaseExplorer({
  width,
  onNewConnection,
  onEditConnection,
  onCreateTable,
  onAddColumn,
  onCreateIndex,
  onDiscoverRepos,
}: DatabaseExplorerProps) {
  const connections = useDatabase((s) => s.connections)
  const connectionStates = useDatabase((s) => s.connectionStates)
  const schemasByConnection = useDatabase((s) => s.schemasByConnection)
  const tableStructures = useDatabase((s) => s.tableStructures)
  const savedQueries = useDatabase((s) => s.savedQueries)
  const selectedConnectionId = useDatabase((s) => s.selectedConnectionId)
  const expandedNodes = useDatabase((s) => s.expandedNodes)
  const showSystemObjects = useDatabase((s) => s.showSystemObjects)
  const store = useDatabase.getState

  const [filter, setFilter] = useState('')
  const [savedOpen, setSavedOpen] = useState(true)
  const q = filter.trim().toLowerCase()

  const confirmDrop = async (connectionId: string, schema: string, kind: DatabaseObjectKind, name: string) => {
    const ok = await confirm({
      title: `Drop ${kind} "${name}"?`,
      description: `This permanently removes ${kind} "${schema}.${name}" from the database.`,
      confirmLabel: `Drop ${kind}`,
      danger: true,
    })
    if (ok) await store().dropObject({ connectionId, schema, kind, name })
  }

  const promptRename = async (connectionId: string, schema: string, table: string) => {
    const next = await prompt<string>({
      title: `Rename table "${table}"`,
      fields: [{ name: 'name', type: 'text', label: 'New table name', value: table, autoFocus: true, selectOnFocus: true }],
      submitLabel: 'Rename',
      onSubmit: (values) => String(values.name ?? '').trim(),
    })
    if (next && next !== table) {
      await store().renameTable({ connectionId, schema, table, newName: next })
    }
  }

  const confirmTruncate = async (connectionId: string, schema: string, table: string) => {
    const ok = await confirm({
      title: `Truncate table "${table}"?`,
      description: `This deletes all rows from "${schema}.${table}".`,
      confirmLabel: 'Truncate',
      danger: true,
    })
    if (ok) await store().truncateTable(connectionId, schema, table)
  }

  const connMenu = (e: React.MouseEvent, conn: DatabaseConnectionConfig) => {
    const isConnected = Boolean(connectionStates[conn.id]?.connected)
    const items: MenuItem[] = [
      { label: 'New SQL Console', icon: <Terminal />, onSelect: () => store().openConsole(conn.id) },
      { label: 'Maintenance & Info', icon: <Wrench />, onSelect: () => store().openMaintenance(conn.id) },
      { type: 'separator' },
      isConnected
        ? { label: 'Refresh Schema', icon: <RefreshCw />, onSelect: () => void store().refreshSchema(conn.id) }
        : { label: 'Connect', onSelect: () => void store().connect(conn.id) },
      ...(isConnected ? [{ label: 'Disconnect', onSelect: () => void store().disconnect(conn.id) }] : []),
      ...(!conn.readOnly ? [{ label: 'Create Table…', icon: <Plus />, onSelect: () => onCreateTable(conn.id, 'main') }] : []),
      { type: 'separator' },
      { label: 'Edit Connection…', onSelect: () => onEditConnection(conn) },
      {
        label: 'Delete Connection…',
        icon: <Trash2 />,
        danger: true,
        onSelect: () => {
          void confirm({
            title: `Remove connection "${conn.name}"?`,
            description: 'Only the saved connection entry is removed. The database file stays on disk.',
            confirmLabel: 'Remove',
            danger: true,
          }).then((ok) => {
            if (ok) void store().deleteConnection(conn.id)
          })
        },
      },
    ]
    openContextMenu(e, items)
  }

  const renderSchema = (conn: DatabaseConnectionConfig, schema: DatabaseSchemaInfo) => {
    const schemaKey = `schema:${conn.id}:${schema.name}`
    const schemaExpanded = Boolean(expandedNodes[schemaKey])
    const tables = schema.tables.filter((t) => (showSystemObjects || !t.isSystem) && (!q || t.name.toLowerCase().includes(q)))
    const views = schema.views.filter((v) => (showSystemObjects || !v.isSystem) && (!q || v.name.toLowerCase().includes(q)))
    const indexes = schema.indexes.filter((idx) => (showSystemObjects || !idx.isSystem) && (!q || idx.name.toLowerCase().includes(q)))
    const triggers = schema.triggers.filter((tr) => (showSystemObjects || !tr.isSystem) && (!q || tr.name.toLowerCase().includes(q)))

    if (q && tables.length === 0 && views.length === 0 && indexes.length === 0 && triggers.length === 0) {
      return null
    }

    const tablesFolderKey = `folder:${conn.id}:${schema.name}:tables`
    const viewsFolderKey = `folder:${conn.id}:${schema.name}:views`
    const indexesFolderKey = `folder:${conn.id}:${schema.name}:indexes`
    const triggersFolderKey = `folder:${conn.id}:${schema.name}:triggers`

    return (
      <div key={schemaKey}>
        <TreeRow
          depth={1}
          expandable
          expanded={schemaExpanded || Boolean(q)}
          onToggle={() => store().toggleNodeExpanded(schemaKey)}
          icon={<Folder size={14} className="og-db-tree-row__icon" />}
          label={schema.name}
          onContextMenu={(e) =>
            openContextMenu(e, [
              ...(!conn.readOnly ? [{ label: 'Create Table…', onSelect: () => onCreateTable(conn.id, schema.name) }] : []),
              { label: 'Refresh Schema', onSelect: () => void store().refreshSchema(conn.id) },
            ])
          }
        />

        {(schemaExpanded || Boolean(q)) && (
          <>
            <TreeRow
              depth={2}
              expandable
              expanded={Boolean(expandedNodes[tablesFolderKey]) || Boolean(q)}
              onToggle={() => store().toggleNodeExpanded(tablesFolderKey)}
              icon={<Folder size={13} className="og-db-tree-row__icon" />}
              label="Tables"
              meta={String(tables.length)}
            />
            {(expandedNodes[tablesFolderKey] || Boolean(q)) &&
              tables.map((table) => {
                const tableKey = `table:${conn.id}:${schema.name}:${table.name}`
                const tableExpanded = Boolean(expandedNodes[tableKey])
                const struct = tableStructures[structureCacheKey(conn.id, schema.name, table.name)]
                return (
                  <div key={tableKey}>
                    <TreeRow
                      depth={3}
                      expandable
                      expanded={tableExpanded}
                      onToggle={() => {
                        store().toggleNodeExpanded(tableKey)
                        if (!tableExpanded) void store().loadTableStructure(conn.id, schema.name, table.name)
                      }}
                      icon={<Table2 size={13} className="og-db-tree-row__icon" />}
                      label={table.name}
                      system={table.isSystem}
                      testId={`db-tree-table-${table.name}`}
                      onClick={() => store().setSelectedConnection(conn.id)}
                      onDoubleClick={() => store().openTableData(conn.id, schema.name, table.name)}
                      onContextMenu={(e) => {
                        const cols = struct?.columns.map((c) => c.name) ?? []
                        openContextMenu(e, [
                          { label: 'Open Data', onSelect: () => store().openTableData(conn.id, schema.name, table.name) },
                          { label: 'View Structure & DDL', onSelect: () => store().openTableStructure(conn.id, schema.name, table.name) },
                          { label: 'SELECT in Console', onSelect: () => store().openConsole(conn.id, selectSampleSql(schema.name, table.name)) },
                          ...(!conn.readOnly && !table.isSystem
                            ? [
                                { type: 'separator' as const },
                                { label: 'Add Column…', onSelect: () => onAddColumn(conn.id, schema.name, table.name) },
                                {
                                  label: 'Create Index…',
                                  onSelect: () => {
                                    void (async () => {
                                      const loaded = struct ?? (await store().loadTableStructure(conn.id, schema.name, table.name))
                                      onCreateIndex(conn.id, schema.name, table.name, loaded?.columns.map((c) => c.name) ?? cols)
                                    })()
                                  },
                                },
                                { label: 'Rename Table…', onSelect: () => void promptRename(conn.id, schema.name, table.name) },
                                { label: 'Truncate Table…', danger: true, onSelect: () => void confirmTruncate(conn.id, schema.name, table.name) },
                                { label: 'Drop Table…', danger: true, onSelect: () => void confirmDrop(conn.id, schema.name, 'table', table.name) },
                              ]
                            : []),
                        ])
                      }}
                    />
                    {tableExpanded && struct && (
                      <>
                        {struct.columns.map((col) => (
                          <TreeRow
                            key={`${tableKey}:col:${col.name}`}
                            depth={4}
                            icon={
                              col.primaryKeyPosition > 0 ? (
                                <KeyRound size={12} className="og-db-grid__pk" />
                              ) : (
                                <ListTree size={12} className="og-db-tree-row__icon" />
                              )
                            }
                            label={col.name}
                            meta={col.type || 'ANY'}
                            testId={`db-tree-col-${table.name}-${col.name}`}
                          />
                        ))}
                        {struct.indexes.map((idx) => (
                          <TreeRow
                            key={`${tableKey}:idx:${idx.name}`}
                            depth={4}
                            icon={<Zap size={12} className="og-db-tree-row__icon" />}
                            label={idx.name}
                            meta={idx.unique ? 'UNIQUE' : 'INDEX'}
                          />
                        ))}
                        {struct.foreignKeys.map((fk, i) => (
                          <TreeRow
                            key={`${tableKey}:fk:${fk.id}-${fk.seq}-${i}`}
                            depth={4}
                            icon={<Link2 size={12} className="og-db-tree-row__icon" />}
                            label={`${fk.from} → ${fk.table}${fk.to ? `.${fk.to}` : ''}`}
                          />
                        ))}
                      </>
                    )}
                  </div>
                )
              })}

            {views.length > 0 && (
              <>
                <TreeRow
                  depth={2}
                  expandable
                  expanded={Boolean(expandedNodes[viewsFolderKey]) || Boolean(q)}
                  onToggle={() => store().toggleNodeExpanded(viewsFolderKey)}
                  icon={<Folder size={13} className="og-db-tree-row__icon" />}
                  label="Views"
                  meta={String(views.length)}
                />
                {(expandedNodes[viewsFolderKey] || Boolean(q)) &&
                  views.map((view) => (
                    <TreeRow
                      key={`view:${conn.id}:${schema.name}:${view.name}`}
                      depth={3}
                      icon={<Eye size={13} className="og-db-tree-row__icon" />}
                      label={view.name}
                      testId={`db-tree-view-${view.name}`}
                      onDoubleClick={() => store().openTableData(conn.id, schema.name, view.name)}
                      onContextMenu={(e) =>
                        openContextMenu(e, [
                          { label: 'Open Data', onSelect: () => store().openTableData(conn.id, schema.name, view.name) },
                          { label: 'View Structure & DDL', onSelect: () => store().openTableStructure(conn.id, schema.name, view.name) },
                          { label: 'SELECT in Console', onSelect: () => store().openConsole(conn.id, selectSampleSql(schema.name, view.name)) },
                          ...(!conn.readOnly
                            ? [
                                { type: 'separator' as const },
                                { label: 'Drop View…', danger: true, onSelect: () => void confirmDrop(conn.id, schema.name, 'view', view.name) },
                              ]
                            : []),
                        ])
                      }
                    />
                  ))}
              </>
            )}

            {indexes.length > 0 && (
              <>
                <TreeRow
                  depth={2}
                  expandable
                  expanded={Boolean(expandedNodes[indexesFolderKey])}
                  onToggle={() => store().toggleNodeExpanded(indexesFolderKey)}
                  icon={<Folder size={13} className="og-db-tree-row__icon" />}
                  label="Indexes"
                  meta={String(indexes.length)}
                />
                {expandedNodes[indexesFolderKey] &&
                  indexes.map((idx) => (
                    <TreeRow
                      key={`idx:${conn.id}:${schema.name}:${idx.name}`}
                      depth={3}
                      icon={<Zap size={12} className="og-db-tree-row__icon" />}
                      label={idx.name}
                      meta={idx.tableName}
                      system={idx.isSystem}
                      onContextMenu={(e) =>
                        openContextMenu(e, [
                          ...(!conn.readOnly && !idx.isSystem
                            ? [{ label: 'Drop Index…', danger: true, onSelect: () => void confirmDrop(conn.id, schema.name, 'index', idx.name) }]
                            : []),
                        ])
                      }
                    />
                  ))}
              </>
            )}

            {triggers.length > 0 && (
              <>
                <TreeRow
                  depth={2}
                  expandable
                  expanded={Boolean(expandedNodes[triggersFolderKey])}
                  onToggle={() => store().toggleNodeExpanded(triggersFolderKey)}
                  icon={<Folder size={13} className="og-db-tree-row__icon" />}
                  label="Triggers"
                  meta={String(triggers.length)}
                />
                {expandedNodes[triggersFolderKey] &&
                  triggers.map((tr) => (
                    <TreeRow
                      key={`tr:${conn.id}:${schema.name}:${tr.name}`}
                      depth={3}
                      icon={<Zap size={12} className="og-db-tree-row__icon" />}
                      label={tr.name}
                      meta={tr.tableName}
                      onContextMenu={(e) =>
                        openContextMenu(e, [
                          ...(!conn.readOnly
                            ? [{ label: 'Drop Trigger…', danger: true, onSelect: () => void confirmDrop(conn.id, schema.name, 'trigger', tr.name) }]
                            : []),
                        ])
                      }
                    />
                  ))}
              </>
            )}
          </>
        )}
      </div>
    )
  }

  const filteredSaved = useMemo(
    () => (q ? savedQueries.filter((sq) => sq.name.toLowerCase().includes(q) || sq.sql.toLowerCase().includes(q)) : savedQueries),
    [savedQueries, q],
  )

  return (
    <aside className="og-db-explorer" style={{ width }} data-testid="db-explorer">
      <div className="og-db-explorer__header">
        <span className="og-db-explorer__title">Database</span>
        <IconButton icon={Plus} label="New Connection" size="sm" onClick={onNewConnection} data-testid="db-new-conn-btn" />
        <IconButton icon={ScanSearch} label="Scan open repositories for SQLite files" size="sm" onClick={onDiscoverRepos} />
        <IconButton
          icon={RefreshCw}
          label="Refresh active connection schema"
          size="sm"
          disabled={!selectedConnectionId}
          onClick={() => selectedConnectionId && void store().refreshSchema(selectedConnectionId)}
        />
      </div>

      <div className="og-db-explorer__search">
        <input
          type="text"
          placeholder="Filter objects…"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          data-testid="db-explorer-filter"
        />
      </div>

      <div className="og-db-explorer__tree" role="tree">
        {connections.length === 0 ? (
          <div style={{ padding: 12, fontSize: 'var(--font-size-xs)', color: 'var(--text-faint)' }}>
            No database connections yet. Click <strong>+</strong> to add a SQLite database.
          </div>
        ) : (
          connections.map((conn) => {
            const state = connectionStates[conn.id]
            const isConnected = Boolean(state?.connected)
            const connKey = `conn:${conn.id}`
            const expanded = Boolean(expandedNodes[connKey])
            const schemas = schemasByConnection[conn.id] ?? []
            return (
              <div key={conn.id}>
                <TreeRow
                  depth={0}
                  expandable
                  expanded={expanded}
                  selected={selectedConnectionId === conn.id}
                  onToggle={() => {
                    store().toggleNodeExpanded(connKey)
                    if (!isConnected && !expanded) void store().connect(conn.id)
                  }}
                  onClick={() => store().setSelectedConnection(conn.id)}
                  onDoubleClick={() => {
                    if (!isConnected) void store().connect(conn.id)
                    else store().openConsole(conn.id)
                  }}
                  onContextMenu={(e) => connMenu(e, conn)}
                  icon={
                    <>
                      <span
                        className="og-db-tree-row__dot"
                        style={{ background: isConnected ? (conn.color ?? 'var(--success)') : 'var(--text-faint)' }}
                      />
                      <Database size={14} className="og-db-tree-row__icon" />
                    </>
                  }
                  label={conn.name}
                  badge={conn.readOnly ? 'RO' : undefined}
                  testId={`db-tree-conn-${conn.name}`}
                />
                {expanded && isConnected && schemas.map((schema) => renderSchema(conn, schema))}
                {expanded && !isConnected && state?.error && (
                  <div style={{ padding: '4px 12px 4px 32px', fontSize: 11, color: 'var(--danger)' }}>
                    {state.error}
                  </div>
                )}
              </div>
            )
          })
        )}
      </div>

      <div className="og-db-explorer__section">
        <button type="button" className="og-db-explorer__section-head" onClick={() => setSavedOpen((v) => !v)}>
          {savedOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          <span>Saved Queries ({filteredSaved.length})</span>
        </button>
        {savedOpen && (
          <div className="og-db-explorer__section-list" data-testid="db-saved-queries">
            {filteredSaved.length === 0 ? (
              <div style={{ padding: '4px 12px 8px', fontSize: 11, color: 'var(--text-faint)' }}>No saved queries.</div>
            ) : (
              filteredSaved.map((sq) => (
                <TreeRow
                  key={sq.id}
                  depth={0}
                  icon={<Bookmark size={12} className="og-db-tree-row__icon" />}
                  label={sq.name}
                  onDoubleClick={() => store().openConsole(sq.connectionId ?? selectedConnectionId, sq.sql, sq.name)}
                  onContextMenu={(e) =>
                    openContextMenu(e, [
                      {
                        label: 'Open in Console',
                        onSelect: () => store().openConsole(sq.connectionId ?? selectedConnectionId, sq.sql, sq.name),
                      },
                      {
                        label: 'Delete Saved Query',
                        danger: true,
                        onSelect: () => void store().deleteSavedQuery(sq.id),
                      },
                    ])
                  }
                />
              ))
            )}
          </div>
        )}
      </div>

      <div className="og-db-explorer__footer">
        <label>
          <input
            type="checkbox"
            checked={showSystemObjects}
            onChange={(e) => store().setShowSystemObjects(e.target.checked)}
          />
          Show system objects
        </label>
      </div>
    </aside>
  )
}
