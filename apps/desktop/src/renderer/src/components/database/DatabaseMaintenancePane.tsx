/**
 * Database Maintenance & Statistics pane: engine/file metadata, integrity and
 * FK checks, VACUUM, ANALYZE, WAL checkpointing, PRAGMA toggles, SQL script
 * execution, atomic VACUUM INTO backups, and timestamped output log.
 */
import { FileCode2, HardDriveDownload, RefreshCw, ShieldCheck } from 'lucide-react'
import type { DatabaseMaintenanceActionId } from '@shared/database'
import { api, errorMessage } from '@renderer/api/client'
import { useDatabase, type MaintenanceTabState } from '@renderer/state/databaseStore'
import { toast } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { fileSize } from '@renderer/util/format'

interface ActionCardDef {
  id: DatabaseMaintenanceActionId
  title: string
  description: string
  mutating: boolean
}

const MAINTENANCE_CARDS: ActionCardDef[] = [
  { id: 'integrity-check', title: 'Integrity Check', description: 'Run PRAGMA integrity_check to detect database corruption.', mutating: false },
  { id: 'quick-check', title: 'Quick Check', description: 'Fast structural check skipping index cross-checks.', mutating: false },
  { id: 'foreign-key-check', title: 'Foreign Key Check', description: 'Find rows that violate declared foreign key constraints.', mutating: false },
  { id: 'vacuum', title: 'Vacuum', description: 'Rebuild the database file to reclaim unused freelist pages.', mutating: true },
  { id: 'analyze', title: 'Analyze', description: 'Update SQLite query planner statistics (sqlite_stat1).', mutating: true },
  { id: 'wal-checkpoint', title: 'WAL Checkpoint', description: 'Flush WAL frames into the main database file and truncate.', mutating: true },
  { id: 'pragma-journal-wal', title: 'Enable WAL Mode', description: 'Switch journal_mode to WAL for better concurrent reads.', mutating: true },
  { id: 'pragma-journal-delete', title: 'Set DELETE Journal', description: 'Switch journal_mode back to classic rollback DELETE mode.', mutating: true },
  { id: 'pragma-foreign-keys-on', title: 'Foreign Keys ON', description: 'Enable foreign key enforcement for this session.', mutating: true },
  { id: 'pragma-foreign-keys-off', title: 'Foreign Keys OFF', description: 'Disable foreign key enforcement for this session.', mutating: true },
]

export function DatabaseMaintenancePane({ tab }: { tab: MaintenanceTabState }) {
  const store = useDatabase.getState
  const conn = useDatabase((s) => s.connections.find((c) => c.id === tab.connectionId))
  const drivers = useDatabase((s) => s.drivers)
  const driverInfo = drivers.find((d) => d.engine === conn?.engine)
  const supportedActions = new Set(driverInfo?.capabilities.maintenance ?? [])
  const info = tab.info
  const isReadOnly = Boolean(info?.readOnly ?? conn?.readOnly)

  const handleBackup = async () => {
    const dest = await api.app.pickSavePath({
      title: 'Save Database Backup Snapshot',
      defaultPath: `${conn?.name ?? 'database'}-backup.sqlite`,
    })
    if (!dest) return
    try {
      await store().backupDatabase(tab.connectionId, dest)
    } catch (err) {
      toast('error', 'Backup failed', errorMessage(err))
    }
  }

  const handleRunScript = async () => {
    const file = await api.app.pickFile({
      title: 'Execute SQL Script',
      filters: [{ name: 'SQL files', extensions: ['sql'] }],
    })
    if (!file) return
    try {
      const res = await api.database.runSqlFile(tab.connectionId, file)
      void store().refreshMaintenanceInfo(tab.id)
      void store().refreshSchema(tab.connectionId)
      if (res.error) {
        toast('error', 'SQL script error', res.error.message)
      } else {
        toast('success', 'SQL script completed', `${res.statements.length} statement(s) in ${res.totalDurationMs} ms`)
      }
    } catch (err) {
      toast('error', 'SQL script failed', errorMessage(err))
    }
  }

  return (
    <div className="og-db-console" data-testid="db-maintenance">
      <div className="og-db-toolbar">
        <span className="og-db-breadcrumb">
          <ShieldCheck size={14} />
          <strong>{conn?.name ?? 'Database'} Maintenance</strong>
          {isReadOnly && <span className="og-db-badge og-db-badge--warning">Read-only</span>}
        </span>
        <IconButton
          icon={RefreshCw}
          label="Refresh info"
          size="sm"
          onClick={() => void store().refreshMaintenanceInfo(tab.id)}
        />
        <div className="og-db-toolbar__spacer" />
        <Button icon={HardDriveDownload} size="sm" onClick={() => void handleBackup()}>
          Backup Snapshot…
        </Button>
        <Button icon={FileCode2} size="sm" disabled={isReadOnly} onClick={() => void handleRunScript()}>
          Run SQL Script…
        </Button>
      </div>

      <div className="og-db-scroll-pane">
        {tab.error && <div className="og-db-banner og-db-banner--error" style={{ marginBottom: 14 }}>{tab.error}</div>}

        {info && (
          <div className="og-db-stats-grid" data-testid="db-maintenance-stats">
            <div className="og-db-stat-card">
              <div className="og-db-stat-card__label">Engine / Version</div>
              <div className="og-db-stat-card__value">{info.engine.toUpperCase()} {info.version}</div>
            </div>
            <div className="og-db-stat-card">
              <div className="og-db-stat-card__label">File Size</div>
              <div className="og-db-stat-card__value">{info.fileSizeBytes !== undefined ? fileSize(info.fileSizeBytes) : '—'}</div>
            </div>
            <div className="og-db-stat-card">
              <div className="og-db-stat-card__label">Journal Mode</div>
              <div className="og-db-stat-card__value">{info.journalMode ?? '—'}</div>
            </div>
            <div className="og-db-stat-card">
              <div className="og-db-stat-card__label">Page Size / Count</div>
              <div className="og-db-stat-card__value">
                {info.pageSize !== undefined ? `${info.pageSize} B × ${info.pageCount ?? 0}` : '—'}
              </div>
            </div>
            <div className="og-db-stat-card">
              <div className="og-db-stat-card__label">Freelist Pages</div>
              <div className="og-db-stat-card__value">{info.freelistCount ?? 0}</div>
            </div>
            <div className="og-db-stat-card">
              <div className="og-db-stat-card__label">Foreign Keys</div>
              <div className="og-db-stat-card__value">{info.foreignKeys ? 'ON' : 'OFF'}</div>
            </div>
            <div className="og-db-stat-card">
              <div className="og-db-stat-card__label">Encoding</div>
              <div className="og-db-stat-card__value">{info.encoding ?? '—'}</div>
            </div>
            <div className="og-db-stat-card">
              <div className="og-db-stat-card__label">User Version</div>
              <div className="og-db-stat-card__value">{info.userVersion ?? 0}</div>
            </div>
            <div className="og-db-stat-card">
              <div className="og-db-stat-card__label">Objects</div>
              <div className="og-db-stat-card__value">
                {info.tableCount}T · {info.viewCount}V · {info.indexCount}I · {info.triggerCount}TR
              </div>
            </div>
            {info.filePath && (
              <div className="og-db-stat-card" style={{ gridColumn: 'span 2' }}>
                <div className="og-db-stat-card__label">File Path</div>
                <div className="og-db-stat-card__value">{info.filePath}</div>
              </div>
            )}
          </div>
        )}

        <h3 style={{ margin: '0 0 10px', fontSize: 13, color: 'var(--text-strong)' }}>Maintenance Actions</h3>
        <div className="og-db-maint-actions">
          {MAINTENANCE_CARDS.filter((card) => supportedActions.has(card.id)).map((card) => {
            const disabled = Boolean(tab.runningAction) || (card.mutating && isReadOnly)
            return (
              <div key={card.id} className="og-db-maint-card">
                <h4>{card.title}</h4>
                <p>{card.description}</p>
                <Button
                  size="sm"
                  disabled={disabled}
                  onClick={() => void store().runMaintenance(tab.id, card.id)}
                  data-testid={`db-maint-${card.id}`}
                >
                  {tab.runningAction === card.id ? 'Running…' : 'Run'}
                </Button>
              </div>
            )
          })}
        </div>

        <h3 style={{ margin: '0 0 10px', fontSize: 13, color: 'var(--text-strong)' }}>Maintenance Output Log</h3>
        <div className="og-db-maint-log" data-testid="db-maintenance-log">
          {tab.log.length === 0 ? (
            <div className="og-db-maint-log__row" style={{ color: 'var(--text-faint)' }}>
              No maintenance commands executed yet in this tab.
            </div>
          ) : (
            tab.log.map((entry) => (
              <div key={entry.id} className="og-db-maint-log__row">
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span className={`og-db-badge ${entry.result.ok ? 'og-db-badge--success' : 'og-db-badge--danger'}`}>
                    {entry.result.ok ? 'OK' : 'WARN'}
                  </span>
                  <strong>{entry.result.action}</strong>
                  <span>{entry.result.message}</span>
                  <span style={{ marginLeft: 'auto', color: 'var(--text-faint)', fontSize: 11 }}>
                    {entry.result.durationMs} ms · {new Date(entry.at).toLocaleTimeString()}
                  </span>
                </div>
                {entry.result.details.length > 0 && (
                  <pre className="og-db-pre" style={{ marginTop: 6 }}>{entry.result.details.join('\n')}</pre>
                )}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  )
}
