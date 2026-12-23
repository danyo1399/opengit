/**
 * Dialog for creating, editing, testing, and initializing database connections.
 * Displays SQLite as active and planned engines (PostgreSQL, MySQL) as disabled slots.
 */
import { useEffect, useState } from 'react'
import { FolderOpen, X } from 'lucide-react'
import type { DatabaseConnectionConfig, DatabaseDriverInfo, DatabaseEngine, DatabaseTestResult } from '@shared/database'
import { api, errorMessage } from '@renderer/api/client'
import { useDatabase } from '@renderer/state/databaseStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { cx } from '@renderer/util/cx'

const ACCENT_COLORS = ['#4d88eb', '#57ab5a', '#e0b23e', '#a878d6', '#e05d56', '#43b8b0']

export interface ConnectionDialogProps {
  open: boolean
  mode: 'open' | 'create' | 'edit'
  existing?: DatabaseConnectionConfig | null
  drivers: DatabaseDriverInfo[]
  onClose: () => void
  onSaved?: (conn: DatabaseConnectionConfig) => void
}

export function ConnectionDialog({ open, mode, existing, drivers, onClose, onSaved }: ConnectionDialogProps) {
  const [engine, setEngine] = useState<DatabaseEngine>('sqlite')
  const [createNew, setCreateNew] = useState(mode === 'create')
  const [name, setName] = useState('')
  const [filePath, setFilePath] = useState('')
  const [readOnly, setReadOnly] = useState(false)
  const [busyTimeoutMs, setBusyTimeoutMs] = useState(5000)
  const [color, setColor] = useState<string>(ACCENT_COLORS[0])
  const [testing, setTesting] = useState(false)
  const [saving, setSaving] = useState(false)
  const [testResult, setTestResult] = useState<DatabaseTestResult | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    setTestResult(null)
    setError(null)
    if (existing && existing.engine === 'sqlite') {
      setEngine('sqlite')
      setCreateNew(false)
      setName(existing.name)
      setFilePath(existing.filePath)
      setReadOnly(Boolean(existing.readOnly))
      setBusyTimeoutMs(existing.busyTimeoutMs ?? 5000)
      setColor(existing.color ?? ACCENT_COLORS[0])
    } else {
      setEngine('sqlite')
      setCreateNew(mode === 'create')
      setName('')
      setFilePath('')
      setReadOnly(false)
      setBusyTimeoutMs(5000)
      setColor(ACCENT_COLORS[0])
    }
  }, [open, existing, mode])

  if (!open) return null

  const pickFile = async () => {
    try {
      const picked = createNew
        ? await api.app.pickSavePath({
            title: 'Create SQLite Database',
            defaultPath: name ? `${name}.sqlite` : 'database.sqlite',
          })
        : await api.app.pickFile({
            title: 'Select SQLite Database',
            filters: [{ name: 'SQLite databases', extensions: ['sqlite', 'sqlite3', 'db', 'db3', 's3db'] }],
          })
      if (picked) {
        setFilePath(picked)
        if (!name.trim()) {
          const base = picked.split(/[\\/]/).at(-1) ?? ''
          setName(base.replace(/\.(sqlite3?|db3?|s3db)$/i, ''))
        }
      }
    } catch {
      // Cancelled.
    }
  }

  const handleTest = async () => {
    setError(null)
    setTestResult(null)
    if (!filePath.trim()) {
      setError('Enter a database file path first.')
      return
    }
    setTesting(true)
    try {
      const res = await api.database.testConnection({
        name: name.trim() || 'Test',
        engine: 'sqlite',
        filePath: filePath.trim(),
        readOnly,
        busyTimeoutMs,
      })
      setTestResult(res)
    } catch (err) {
      setTestResult({ ok: false, latencyMs: 0, message: errorMessage(err) })
    } finally {
      setTesting(false)
    }
  }

  const handleSave = async () => {
    setError(null)
    const trimmedPath = filePath.trim()
    if (!trimmedPath) {
      setError('Database file path is required.')
      return
    }
    const finalName = name.trim() || (trimmedPath.split(/[\\/]/).at(-1)?.replace(/\.(sqlite3?|db3?|s3db)$/i, '') ?? 'SQLite Database')
    setSaving(true)
    try {
      const input = {
        id: existing?.id,
        name: finalName,
        engine: 'sqlite' as const,
        filePath: trimmedPath,
        readOnly: createNew ? false : readOnly,
        busyTimeoutMs,
        color,
      }
      const saved = createNew
        ? await useDatabase.getState().createSqliteDatabase(input)
        : await useDatabase.getState().saveConnection(input, { connect: true })
      onSaved?.(saved)
      onClose()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="og-db-modal-backdrop" role="dialog" aria-modal="true" aria-label="Database connection" data-testid="db-connection-dialog">
      <div className="og-db-modal">
        <div className="og-db-modal__head">
          <h3>{existing ? 'Edit Database Connection' : createNew ? 'Create SQLite Database' : 'New Database Connection'}</h3>
          <IconButton icon={X} label="Close" size="sm" onClick={onClose} />
        </div>
        <div className="og-db-modal__body">
          <div className="og-db-form-row">
            <label>Engine</label>
            <div className="og-db-engine-grid">
              {drivers.map((driver) => (
                <button
                  key={driver.engine}
                  type="button"
                  disabled={!driver.supported}
                  className={cx('og-db-engine-card', engine === driver.engine && 'og-db-engine-card--active')}
                  onClick={() => setEngine(driver.engine)}
                >
                  <strong>{driver.label}</strong>
                  <span style={{ fontSize: 11, color: 'var(--text-faint)' }}>
                    {driver.supported ? 'Supported (local)' : 'Coming soon'}
                  </span>
                </button>
              ))}
            </div>
          </div>

          {!existing && (
            <div style={{ display: 'flex', gap: 12, fontSize: 'var(--font-size-sm)' }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
                <input type="radio" checked={!createNew} onChange={() => setCreateNew(false)} />
                Open existing file
              </label>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
                <input type="radio" checked={createNew} onChange={() => setCreateNew(true)} />
                Create new database file
              </label>
            </div>
          )}

          <div className="og-db-form-row">
            <label htmlFor="db-conn-name">Connection Name</label>
            <input
              id="db-conn-name"
              data-testid="db-conn-name"
              type="text"
              placeholder="e.g. App Local DB"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>

          <div className="og-db-form-row">
            <label htmlFor="db-conn-path">SQLite File Path</label>
            <div className="og-db-path-picker">
              <input
                id="db-conn-path"
                data-testid="db-conn-path"
                type="text"
                placeholder="/path/to/database.sqlite"
                value={filePath}
                onChange={(e) => setFilePath(e.target.value)}
              />
              <Button icon={FolderOpen} size="sm" onClick={() => void pickFile()}>
                {createNew ? 'Save As…' : 'Browse…'}
              </Button>
            </div>
          </div>

          <div style={{ display: 'flex', gap: 16, alignItems: 'center', flexWrap: 'wrap' }}>
            {!createNew && (
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 'var(--font-size-sm)', cursor: 'pointer' }}>
                <input type="checkbox" checked={readOnly} onChange={(e) => setReadOnly(e.target.checked)} />
                Read-only connection
              </label>
            )}
            <div className="og-db-form-row" style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <label htmlFor="db-conn-timeout">Busy timeout (ms)</label>
              <input
                id="db-conn-timeout"
                type="number"
                min={0}
                step={500}
                style={{ width: 90, height: 26 }}
                value={busyTimeoutMs}
                onChange={(e) => setBusyTimeoutMs(Math.max(0, Number(e.target.value) || 0))}
              />
            </div>
          </div>

          <div className="og-db-form-row">
            <label>Accent Color</label>
            <div className="og-db-colors">
              {ACCENT_COLORS.map((swatch) => (
                <button
                  key={swatch}
                  type="button"
                  aria-label={`Color ${swatch}`}
                  className={cx('og-db-color-swatch', color === swatch && 'og-db-color-swatch--active')}
                  style={{ background: swatch }}
                  onClick={() => setColor(swatch)}
                />
              ))}
            </div>
          </div>

          {testResult && (
            <div
              data-testid="db-conn-test-result"
              className={cx('og-db-banner', testResult.ok ? 'og-db-badge--success' : 'og-db-banner--error')}
              style={{ borderRadius: 'var(--radius)', border: '1px solid currentColor' }}
            >
              {testResult.ok
                ? `Connection OK — SQLite ${testResult.version ?? ''} (${testResult.latencyMs} ms)`
                : testResult.message || 'Connection test failed.'}
            </div>
          )}

          {error && (
            <div className="og-db-banner og-db-banner--error" style={{ borderRadius: 'var(--radius)' }}>
              {error}
            </div>
          )}
        </div>
        <div className="og-db-modal__foot">
          {!createNew && (
            <Button size="sm" disabled={testing || saving} onClick={() => void handleTest()} data-testid="db-conn-test-btn">
              {testing ? 'Testing…' : 'Test Connection'}
            </Button>
          )}
          <div style={{ flex: 1 }} />
          <Button size="sm" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" variant="primary" disabled={saving} onClick={() => void handleSave()} data-testid="db-conn-save-btn">
            {saving ? 'Saving…' : createNew ? 'Create & Connect' : existing ? 'Save & Reconnect' : 'Save & Connect'}
          </Button>
        </div>
      </div>
    </div>
  )
}
