/**
 * Multi-statement SQL Query Console with syntax-highlighted editor,
 * Mod+Enter execution, cursor-statement execution, EXPLAIN QUERY PLAN,
 * offline SQL formatting, SQL file execution, query history drawer,
 * save query, result filtering, and CSV/JSON/SQL export.
 */
import { useMemo, useRef, useState, type KeyboardEvent } from 'react'
import {
  AlignLeft,
  Bookmark,
  Download,
  FileCode2,
  History,
  ListTree,
  Play,
  SquareTerminal,
  Trash2,
} from 'lucide-react'
import { formatCellValue, type DatabaseExportFormat } from '@shared/database'
import { api, errorMessage } from '@renderer/api/client'
import { CodeEditor, type CodeEditorHandle, type CursorPosition } from '@renderer/components/code/CodeEditor'
import { isPlatformModKey } from '@renderer/components/code/codeSelection'
import { useDatabase, type ConsoleTabState } from '@renderer/state/databaseStore'
import { openDropdown, toast } from '@renderer/state/uiStore'
import { prompt } from '@renderer/ui/prompt'
import { Button, IconButton } from '@renderer/ui/Button'
import { cx } from '@renderer/util/cx'
import { platform } from '@renderer/util/platform'
import { ResultGrid } from './ResultGrid'

export function SqlConsolePane({
  tab,
  onInspectCell,
}: {
  tab: ConsoleTabState
  onInspectCell: (columnName: string, value: import('@shared/database').DatabaseCellValue) => void
}) {
  const connections = useDatabase((s) => s.connections)
  const history = useDatabase((s) => s.history)
  const store = useDatabase.getState

  const editorRef = useRef<CodeEditorHandle>(null)
  const cursorOffsetRef = useRef(0)
  const [editorHeight, setEditorHeight] = useState(210)
  const [dragging, setDragging] = useState(false)
  const dragStartRef = useRef<{ y: number; h: number }>({ y: 0, h: 210 })
  const [resultFilter, setResultFilter] = useState('')
  const [historyFilter, setHistoryFilter] = useState('')

  const runSelectionOrCursorOrAll = (mode: 'all' | 'cursor') => {
    const sel = editorRef.current?.getSelection()
    if (mode === 'cursor' && sel && sel.text.trim()) {
      void store().runConsoleQuery(tab.id, 'selection', { selectionText: sel.text })
      return
    }
    void store().runConsoleQuery(tab.id, mode, { cursorOffset: cursorOffsetRef.current })
  }

  const handleEditorKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isPlatformModKey(event, platform()) && event.key === 'Enter') {
      event.preventDefault()
      if (event.shiftKey) {
        runSelectionOrCursorOrAll('all')
      } else {
        runSelectionOrCursorOrAll('cursor')
      }
    }
  }

  const handleRunSqlFile = async () => {
    if (!tab.connectionId) {
      toast('error', 'Select a database connection first')
      return
    }
    const file = await api.app.pickFile({
      title: 'Run SQL Script',
      filters: [{ name: 'SQL files', extensions: ['sql'] }],
    })
    if (file) await store().runSqlFileInConsole(tab.id, file)
  }

  const handleSaveQuery = async () => {
    if (!tab.sql.trim()) {
      toast('error', 'Editor is empty')
      return
    }
    const name = await prompt<string>({
      title: 'Save Query',
      fields: [{ name: 'name', type: 'text', label: 'Query name', value: tab.title, autoFocus: true, selectOnFocus: true }],
      submitLabel: 'Save',
      onSubmit: (values) => String(values.name ?? '').trim(),
    })
    if (!name) return
    await store().saveQuery({
      name,
      sql: tab.sql,
      connectionId: tab.connectionId ?? undefined,
    })
  }

  const activeStatement =
    tab.activeResultIndex === -1
      ? tab.explainResult
      : tab.activeResultIndex >= 0
        ? tab.result?.statements[tab.activeResultIndex] ?? null
        : null

  const filteredRows = useMemo(() => {
    if (!activeStatement || activeStatement.kind !== 'rows') return []
    const needle = resultFilter.trim().toLowerCase()
    if (!needle) return activeStatement.rows
    return activeStatement.rows.filter((row) =>
      row.some((cell) => formatCellValue(cell).toLowerCase().includes(needle)),
    )
  }, [activeStatement, resultFilter])

  const filteredHistory = useMemo(() => {
    const needle = historyFilter.trim().toLowerCase()
    if (!needle) return history
    return history.filter(
      (h) => h.sql.toLowerCase().includes(needle) || h.connectionName.toLowerCase().includes(needle),
    )
  }, [history, historyFilter])

  const handleExport = async (format: DatabaseExportFormat) => {
    if (!activeStatement || activeStatement.kind !== 'rows') return
    const ext = format === 'sql-insert' ? 'sql' : format
    const destinationPath = await api.app.pickSavePath({
      title: `Export results as ${format.toUpperCase()}`,
      defaultPath: `query-result.${ext}`,
    })
    if (!destinationPath) return
    try {
      await api.database.exportResults({
        format,
        destinationPath,
        columns: activeStatement.columns,
        rows: filteredRows,
        tableName: activeStatement.columns[0]?.table ?? 'query_result',
      })
      toast('success', `Exported ${filteredRows.length} row(s)`, destinationPath)
    } catch (err) {
      toast('error', 'Export failed', errorMessage(err))
    }
  }

  const modLabel = platform() === 'darwin' ? '⌘↵' : 'Ctrl+↵'

  return (
    <div className="og-db-console" data-testid="db-console">
      <div className="og-db-toolbar">
        <select
          className="og-db-select"
          aria-label="Active connection"
          value={tab.connectionId ?? ''}
          onChange={(e) => store().updateConsoleTab(tab.id, { connectionId: e.target.value || null })}
        >
          <option value="">Select connection…</option>
          {connections.map((conn) => (
            <option key={conn.id} value={conn.id}>
              {conn.name}{conn.readOnly ? ' (RO)' : ''}
            </option>
          ))}
        </select>

        <Button
          icon={Play}
          size="sm"
          variant="primary"
          disabled={tab.running || !tab.connectionId}
          onClick={() => runSelectionOrCursorOrAll('all')}
          data-testid="db-console-run"
        >
          {tab.running ? 'Running…' : `Run (${modLabel})`}
        </Button>

        <Button
          icon={SquareTerminal}
          size="sm"
          disabled={tab.running || !tab.connectionId}
          onClick={() => runSelectionOrCursorOrAll('cursor')}
          title="Run statement at cursor or selected text"
        >
          Run Statement
        </Button>

        <Button
          icon={ListTree}
          size="sm"
          disabled={tab.running || !tab.connectionId}
          onClick={() =>
            void store().explainConsoleQuery(tab.id, {
              selectionText: editorRef.current?.getSelection().text,
              cursorOffset: cursorOffsetRef.current,
            })
          }
          data-testid="db-console-explain"
        >
          Explain Plan
        </Button>

        <div className="og-db-toolbar__divider" />

        <Button icon={AlignLeft} size="sm" onClick={() => store().formatConsoleSql(tab.id)} title="Format SQL">
          Format
        </Button>
        <Button icon={FileCode2} size="sm" disabled={!tab.connectionId || tab.running} onClick={() => void handleRunSqlFile()}>
          Run File…
        </Button>
        <Button icon={Bookmark} size="sm" onClick={() => void handleSaveQuery()} data-testid="db-console-save-query">
          Save Query
        </Button>

        <div className="og-db-toolbar__spacer" />

        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 'var(--font-size-xs)', color: 'var(--text-muted)' }}>
          Limit
          <select
            className="og-db-select"
            value={tab.maxRows}
            onChange={(e) => store().updateConsoleTab(tab.id, { maxRows: Number(e.target.value) })}
          >
            {[100, 500, 1000, 5000, 10000].map((n) => (
              <option key={n} value={n}>{n}</option>
            ))}
          </select>
        </label>

        <Button
          icon={History}
          size="sm"
          variant={tab.historyOpen ? 'primary' : 'ghost'}
          onClick={() => {
            if (!tab.historyOpen) void store().refreshHistory()
            store().updateConsoleTab(tab.id, { historyOpen: !tab.historyOpen })
          }}
          data-testid="db-console-history-toggle"
        >
          History
        </Button>
      </div>

      <div className="og-db-console__body">
        <div className="og-db-console__split">
          <div className="og-db-console__editor" style={{ height: editorHeight }} data-testid="db-console-editor">
            <CodeEditor
              ref={editorRef}
              value={tab.sql}
              onChange={(sql) => store().updateConsoleTab(tab.id, { sql })}
              language="sql"
              onCursorChange={(pos: CursorPosition) => {
                cursorOffsetRef.current = pos.offset
              }}
              onFormatDocument={() => store().formatConsoleSql(tab.id)}
              onKeyDown={handleEditorKeyDown}
              autoFocus
            />
          </div>

          <div
            className={cx('og-db-h-resizer', dragging && 'og-db-h-resizer--dragging')}
            onPointerDown={(e) => {
              e.preventDefault()
              setDragging(true)
              dragStartRef.current = { y: e.clientY, h: editorHeight }
              e.currentTarget.setPointerCapture(e.pointerId)
            }}
            onPointerMove={(e) => {
              if (!dragging) return
              const next = Math.max(90, Math.min(600, dragStartRef.current.h + (e.clientY - dragStartRef.current.y)))
              setEditorHeight(next)
            }}
            onPointerUp={() => setDragging(false)}
            onPointerCancel={() => setDragging(false)}
          />

          <div className="og-db-console__results" data-testid="db-console-results">
            <div className="og-db-result-tabs">
              {tab.result?.statements.map((stmt, idx) => (
                <button
                  key={idx}
                  type="button"
                  className={cx('og-db-result-tab', tab.activeResultIndex === idx && 'og-db-result-tab--active')}
                  onClick={() => store().updateConsoleTab(tab.id, { activeResultIndex: idx })}
                >
                  {stmt.kind === 'rows' ? `Result ${idx + 1} (${stmt.rowCount})` : `Statement ${idx + 1}`}
                </button>
              ))}
              {tab.explainResult && (
                <button
                  type="button"
                  className={cx('og-db-result-tab', tab.activeResultIndex === -1 && 'og-db-result-tab--active')}
                  onClick={() => store().updateConsoleTab(tab.id, { activeResultIndex: -1 })}
                >
                  Explain Plan
                </button>
              )}
              {(tab.result?.error || (tab.result?.statements.length ?? 0) > 0) && (
                <button
                  type="button"
                  className={cx('og-db-result-tab', tab.activeResultIndex === -2 && 'og-db-result-tab--active')}
                  onClick={() => store().updateConsoleTab(tab.id, { activeResultIndex: -2 })}
                >
                  Messages{tab.result?.error ? ' (Error)' : ''}
                </button>
              )}
            </div>

            {tab.result?.error && (
              <div className="og-db-banner og-db-banner--error" data-testid="db-console-error">
                <strong>Error (statement {tab.result.error.statementIndex + 1}):</strong>
                <span>{tab.result.error.message}</span>
              </div>
            )}

            {tab.activeResultIndex === -2 ? (
              <div className="og-db-scroll-pane">
                {tab.result?.statements.map((stmt, idx) => (
                  <div key={idx} style={{ marginBottom: 10, fontSize: 'var(--font-size-sm)' }}>
                    <div style={{ color: 'var(--success)' }}>
                      Statement {idx + 1}:{' '}
                      {stmt.kind === 'rows'
                        ? `${stmt.rowCount} row(s) returned${stmt.truncated ? ' (truncated)' : ''} in ${stmt.durationMs} ms`
                        : `${stmt.changes} row(s) affected${stmt.lastInsertRowid ? ` (last rowid: ${stmt.lastInsertRowid})` : ''} in ${stmt.durationMs} ms`}
                    </div>
                    <pre className="og-db-pre" style={{ marginTop: 4 }}>{stmt.sql}</pre>
                  </div>
                ))}
                {!tab.result && <span className="og-muted">Run a query to see messages.</span>}
              </div>
            ) : activeStatement?.kind === 'rows' ? (
              <>
                <div className="og-db-result-summary">
                  <span data-testid="db-console-summary">
                    {filteredRows.length === activeStatement.rowCount
                      ? `${activeStatement.rowCount} row(s)`
                      : `${filteredRows.length} / ${activeStatement.rowCount} row(s)`}{' '}
                    in {activeStatement.durationMs} ms
                  </span>
                  {activeStatement.truncated && (
                    <span className="og-db-badge og-db-badge--warning">Truncated at {tab.maxRows}</span>
                  )}
                  <div className="og-db-toolbar__spacer" />
                  <input
                    type="text"
                    placeholder="Filter loaded rows…"
                    value={resultFilter}
                    onChange={(e) => setResultFilter(e.target.value)}
                  />
                  <Button
                    icon={Download}
                    size="sm"
                    onClick={(e) =>
                      openDropdown(e.currentTarget, [
                        { label: 'Export as CSV…', onSelect: () => void handleExport('csv') },
                        { label: 'Export as JSON…', onSelect: () => void handleExport('json') },
                        { label: 'Export as SQL INSERT…', onSelect: () => void handleExport('sql-insert') },
                      ])
                    }
                  >
                    Export
                  </Button>
                </div>
                <ResultGrid
                  columns={activeStatement.columns}
                  rows={filteredRows}
                  onInspectCell={onInspectCell}
                  tableName={activeStatement.columns[0]?.table ?? 'query_result'}
                  testId="db-console-grid"
                />
              </>
            ) : activeStatement?.kind === 'mutation' ? (
              <div className="og-db-scroll-pane">
                <div className="og-db-badge og-db-badge--success" style={{ marginBottom: 8 }}>
                  Statement executed in {activeStatement.durationMs} ms
                </div>
                <div style={{ fontSize: 'var(--font-size-ui)' }}>
                  Affected rows: <strong>{activeStatement.changes}</strong>
                  {activeStatement.lastInsertRowid && (
                    <> · Last insert rowid: <strong>{activeStatement.lastInsertRowid}</strong></>
                  )}
                </div>
              </div>
            ) : (
              <div className="og-db-empty">
                <p>Write SQL above and press <strong>{modLabel}</strong> to run.</p>
              </div>
            )}
          </div>
        </div>

        {tab.historyOpen && (
          <aside className="og-db-history" data-testid="db-history-drawer">
            <div className="og-db-history__head">
              <strong style={{ fontSize: 'var(--font-size-xs)', textTransform: 'uppercase', color: 'var(--text-muted)', flex: 1 }}>
                Query History
              </strong>
              <IconButton icon={Trash2} label="Clear history" size="sm" onClick={() => void store().clearHistory()} />
            </div>
            <div className="og-db-explorer__search">
              <input
                type="text"
                placeholder="Filter history…"
                value={historyFilter}
                onChange={(e) => setHistoryFilter(e.target.value)}
              />
            </div>
            <div className="og-db-history__list">
              {filteredHistory.length === 0 ? (
                <div style={{ padding: 12, fontSize: 11, color: 'var(--text-faint)' }}>No history entries yet.</div>
              ) : (
                filteredHistory.map((entry) => (
                  <button
                    key={entry.id}
                    type="button"
                    className="og-db-history__item"
                    data-testid="db-history-item"
                    onClick={() => store().updateConsoleTab(tab.id, { sql: entry.sql, connectionId: entry.connectionId })}
                  >
                    <span className="og-db-history__sql">{entry.sql}</span>
                    <span className="og-db-history__meta">
                      <span style={{ color: entry.ok ? 'var(--success)' : 'var(--danger)' }}>
                        {entry.ok ? 'OK' : 'ERR'}
                      </span>
                      <span>{entry.connectionName}</span>
                      <span>{entry.durationMs} ms</span>
                    </span>
                  </button>
                ))
              )}
            </div>
          </aside>
        )}
      </div>
    </div>
  )
}
