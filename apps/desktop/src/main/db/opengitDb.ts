/**
 * General-purpose per-profile SQLite database (`opengit.sqlite`).
 *
 * Provides a kind-agnostic event-sourcing spine (`event_streams` + `events`)
 * with globally ordered sequence numbers (`events.seq`) and per-stream sequence
 * numbers (`events.seq_in_stream`), plus pluggable transactional projections
 * starting with the `cli_agents` snapshot table.
 */
import {
  CLI_AGENT_STREAM_KIND,
  isCliAgentStatus,
  type CliAgentListFilter,
  type CliAgentRecord,
  type CliAgentStatus,
  type EventBatch,
  type StoredEvent,
} from '../../shared/cliAgents'
import { migrateDatabase, type Migration, type MigratorOptions } from './migrator'
import { configureSqliteConnection, getUserVersion, openSqliteConnection, withTransaction, type SqliteDatabase } from './sqlite'

export const OPENGIT_SCHEMA_VERSION = 1

/**
 * Forward-only schema migrations for `opengit.sqlite`.
 *
 * Each entry runs inside its own `BEGIN IMMEDIATE` transaction along with its
 * `PRAGMA user_version` bump via `migrateDatabase()`.
 */
export const OPENGIT_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    description: 'Create event_streams, events, and cli_agents tables',
    up({ db }) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS event_streams (
          stream_id  TEXT PRIMARY KEY,
          kind       TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS events (
          seq           INTEGER PRIMARY KEY AUTOINCREMENT,
          stream_id     TEXT NOT NULL REFERENCES event_streams(stream_id),
          seq_in_stream INTEGER NOT NULL,
          type          TEXT NOT NULL,
          payload       TEXT NOT NULL,
          at            INTEGER NOT NULL,
          UNIQUE (stream_id, seq_in_stream)
        );
        CREATE INDEX IF NOT EXISTS idx_events_stream_seq ON events(stream_id, seq_in_stream);

        CREATE TABLE IF NOT EXISTS cli_agents (
          id                  TEXT PRIMARY KEY,
          harness_id          TEXT NOT NULL,
          repo_path           TEXT NOT NULL,
          worktree_path       TEXT,
          cwd                 TEXT NOT NULL,
          branch              TEXT,
          task                TEXT,
          session_name        TEXT,
          harness_session_id  TEXT,
          status              TEXT NOT NULL CHECK (status IN ('idle', 'working')),
          activity            TEXT,
          last_seq            INTEGER NOT NULL,
          created_at          INTEGER NOT NULL,
          updated_at          INTEGER NOT NULL,
          ended_at            INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_cli_agents_repo ON cli_agents(repo_path);
        CREATE INDEX IF NOT EXISTS idx_cli_agents_status ON cli_agents(status);
      `)
    },
  },
]

export type EventSequenceErrorCode = 'duplicate' | 'out-of-order' | 'invalid'

/** Thrown when an appended event specifies a duplicate, gapped, or invalid `seq_in_stream`. */
export class EventSequenceError extends Error {
  override readonly name = 'EventSequenceError'
  readonly code: EventSequenceErrorCode
  readonly streamId: string
  readonly expectedSeq: number
  readonly actualSeq: number

  constructor(code: EventSequenceErrorCode, streamId: string, expectedSeq: number, actualSeq: number) {
    const label =
      code === 'duplicate'
        ? `duplicate seq_in_stream ${actualSeq}`
        : code === 'out-of-order'
          ? `out-of-order seq_in_stream ${actualSeq}`
          : `invalid seq_in_stream ${actualSeq}`
    super(`Cannot append event to stream "${streamId}": ${label} (expected ${expectedSeq}).`)
    this.code = code
    this.streamId = streamId
    this.expectedSeq = expectedSeq
    this.actualSeq = actualSeq
  }
}

/** Thrown when appending to an existing stream with a different `kind`. */
export class EventStreamKindMismatchError extends Error {
  override readonly name = 'EventStreamKindMismatchError'
  readonly streamId: string
  readonly expectedKind: string
  readonly actualKind: string

  constructor(streamId: string, expectedKind: string, actualKind: string) {
    super(`Stream "${streamId}" has kind "${expectedKind}", cannot append as "${actualKind}".`)
    this.streamId = streamId
    this.expectedKind = expectedKind
    this.actualKind = actualKind
  }
}

export interface EventStreamRecord {
  streamId: string
  kind: string
  createdAt: number
}

export interface AppendEventInput {
  type: string
  payload?: Record<string, unknown>
  /** Optional explicit per-stream sequence number; rejected when duplicate, gapped, or invalid. */
  seqInStream?: number
  /** Optional event timestamp (epoch ms); defaults to clock. */
  at?: number
}

export interface AppendEventsInput {
  streamId: string
  kind: string
  events: readonly AppendEventInput[]
  createdAt?: number
}

export interface EventsAfterOptions {
  kind?: string
  streamId?: string
  limit?: number
}

/** Pluggable transactional projector for a stream `kind`. */
export interface StreamProjector {
  readonly kind: string
  /** Apply one stored event inside the active write or recovery transaction. */
  apply(db: SqliteDatabase, event: StoredEvent): void
  /** Return the highest global `events.seq` already folded into `streamId` (0 when absent). */
  getStreamLastSeq(db: SqliteDatabase, streamId: string): number
  /**
   * Return a global watermark to replay from when any stream of `kind` is missing
   * or lagging behind `events`, or `null` when the projection is fully caught up.
   */
  getRecoveryCursor(db: SqliteDatabase): number | null
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value)
}

function rowToEventStream(row: Record<string, unknown>): EventStreamRecord {
  return {
    streamId: String(row.stream_id),
    kind: String(row.kind),
    createdAt: Number(row.created_at),
  }
}

function rowToStoredEvent(row: Record<string, unknown>): StoredEvent {
  let payload: Record<string, unknown> = {}
  if (typeof row.payload === 'string' && row.payload.trim()) {
    const parsed = JSON.parse(row.payload) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>
    }
  }
  return {
    seq: Number(row.seq),
    streamId: String(row.stream_id),
    seqInStream: Number(row.seq_in_stream),
    type: String(row.type),
    payload,
    at: Number(row.at),
  }
}

function rowToCliAgent(row: Record<string, unknown>): CliAgentRecord {
  const status: CliAgentStatus = isCliAgentStatus(row.status) ? row.status : 'idle'
  return {
    id: String(row.id),
    harnessId: String(row.harness_id),
    repoPath: String(row.repo_path),
    worktreePath: nullableString(row.worktree_path),
    cwd: String(row.cwd),
    branch: nullableString(row.branch),
    task: nullableString(row.task),
    sessionName: nullableString(row.session_name),
    harnessSessionId: nullableString(row.harness_session_id),
    status,
    activity: nullableString(row.activity),
    lastSeq: Number(row.last_seq),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    endedAt: nullableNumber(row.ended_at),
  }
}

function assertCliAgentRowExists(db: SqliteDatabase, streamId: string, eventType: string): Record<string, unknown> {
  const row = db.prepare('SELECT * FROM cli_agents WHERE id = ?').get(streamId)
  if (!row) {
    throw new Error(`Cannot apply "${eventType}" to missing cli_agents row "${streamId}".`)
  }
  return row
}

/** Transactional projector maintaining the `cli_agents` snapshot table from `'cli_agent'` streams. */
export const cliAgentProjector: StreamProjector = {
  kind: CLI_AGENT_STREAM_KIND,

  apply(db, event) {
    const payload = (event.payload ?? {}) as Record<string, unknown>

    switch (event.type) {
      case 'agent_created': {
        if (!isCliAgentStatus(payload.status)) {
          throw new Error(`Invalid agent_created status "${String(payload.status)}" for stream "${event.streamId}".`)
        }
        const harnessId = typeof payload.harnessId === 'string' && payload.harnessId.trim() ? payload.harnessId : ''
        const repoPath = typeof payload.repoPath === 'string' ? payload.repoPath : ''
        const cwd = typeof payload.cwd === 'string' ? payload.cwd : ''
        if (!harnessId || !repoPath || !cwd) {
          throw new Error(
            `agent_created for stream "${event.streamId}" requires non-empty harnessId, repoPath, and cwd.`,
          )
        }
        db.prepare(`
          INSERT INTO cli_agents (
            id, harness_id, repo_path, worktree_path, cwd, branch, task,
            session_name, harness_session_id, status, activity,
            last_seq, created_at, updated_at, ended_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
          ON CONFLICT(id) DO UPDATE SET
            harness_id = excluded.harness_id,
            repo_path = excluded.repo_path,
            worktree_path = excluded.worktree_path,
            cwd = excluded.cwd,
            branch = excluded.branch,
            task = excluded.task,
            session_name = excluded.session_name,
            harness_session_id = excluded.harness_session_id,
            status = excluded.status,
            activity = excluded.activity,
            last_seq = excluded.last_seq,
            created_at = excluded.created_at,
            updated_at = excluded.updated_at,
            ended_at = NULL
        `).run(
          event.streamId,
          harnessId,
          repoPath,
          nullableString(payload.worktreePath),
          cwd,
          nullableString(payload.branch),
          nullableString(payload.task),
          nullableString(payload.sessionName),
          nullableString(payload.harnessSessionId),
          payload.status,
          nullableString(payload.activity),
          event.seq,
          event.at,
          event.at,
        )
        return
      }
      case 'agent_started': {
        assertCliAgentRowExists(db, event.streamId, event.type)
        db.prepare("UPDATE cli_agents SET status = 'working', updated_at = ?, last_seq = ? WHERE id = ?").run(
          event.at,
          event.seq,
          event.streamId,
        )
        return
      }
      case 'agent_status_changed': {
        if (!isCliAgentStatus(payload.status)) {
          throw new Error(
            `Invalid agent_status_changed status "${String(payload.status)}" for stream "${event.streamId}".`,
          )
        }
        assertCliAgentRowExists(db, event.streamId, event.type)
        db.prepare('UPDATE cli_agents SET status = ?, updated_at = ?, last_seq = ? WHERE id = ?').run(
          payload.status,
          event.at,
          event.seq,
          event.streamId,
        )
        return
      }
      case 'agent_activity_updated': {
        assertCliAgentRowExists(db, event.streamId, event.type)
        db.prepare('UPDATE cli_agents SET activity = ?, updated_at = ?, last_seq = ? WHERE id = ?').run(
          nullableString(payload.activity),
          event.at,
          event.seq,
          event.streamId,
        )
        return
      }
      case 'agent_metadata_updated': {
        const current = assertCliAgentRowExists(db, event.streamId, event.type)
        const harnessId =
          typeof payload.harnessId === 'string' && payload.harnessId.trim()
            ? payload.harnessId
            : String(current.harness_id)
        const worktreePath =
          payload.worktreePath !== undefined ? nullableString(payload.worktreePath) : nullableString(current.worktree_path)
        const branch = payload.branch !== undefined ? nullableString(payload.branch) : nullableString(current.branch)
        const task = payload.task !== undefined ? nullableString(payload.task) : nullableString(current.task)
        const sessionName =
          payload.sessionName !== undefined ? nullableString(payload.sessionName) : nullableString(current.session_name)
        const harnessSessionId =
          payload.harnessSessionId !== undefined
            ? nullableString(payload.harnessSessionId)
            : nullableString(current.harness_session_id)
        db.prepare(`
          UPDATE cli_agents
          SET harness_id = ?,
              worktree_path = ?,
              branch = ?,
              task = ?,
              session_name = ?,
              harness_session_id = ?,
              updated_at = ?,
              last_seq = ?
          WHERE id = ?
        `).run(harnessId, worktreePath, branch, task, sessionName, harnessSessionId, event.at, event.seq, event.streamId)
        return
      }
      case 'agent_exited': {
        assertCliAgentRowExists(db, event.streamId, event.type)
        db.prepare('UPDATE cli_agents SET ended_at = ?, updated_at = ?, last_seq = ? WHERE id = ?').run(
          event.at,
          event.at,
          event.seq,
          event.streamId,
        )
        return
      }
      default:
        throw new Error(`Unknown cli_agent event type "${event.type}" for stream "${event.streamId}".`)
    }
  },

  getStreamLastSeq(db, streamId) {
    const row = db.prepare('SELECT last_seq FROM cli_agents WHERE id = ?').get(streamId)
    return row ? Number(row.last_seq) : 0
  },

  getRecoveryCursor(db) {
    const missingRow = db
      .prepare(`
        SELECT MIN(e.seq) AS min_seq
        FROM events e
        JOIN event_streams s ON s.stream_id = e.stream_id
        LEFT JOIN cli_agents a ON a.id = e.stream_id
        WHERE s.kind = ? AND a.id IS NULL
      `)
      .get(CLI_AGENT_STREAM_KIND)
    const laggingRow = db
      .prepare(`
        SELECT MIN(a.last_seq) AS min_last_seq
        FROM cli_agents a
        WHERE EXISTS (
          SELECT 1 FROM events e WHERE e.stream_id = a.id AND e.seq > a.last_seq
        )
      `)
      .get()

    const candidates: number[] = []
    if (missingRow?.min_seq !== null && missingRow?.min_seq !== undefined) {
      candidates.push(Math.max(0, Number(missingRow.min_seq) - 1))
    }
    if (laggingRow?.min_last_seq !== null && laggingRow?.min_last_seq !== undefined) {
      candidates.push(Math.max(0, Number(laggingRow.min_last_seq)))
    }
    if (candidates.length === 0) return null
    return Math.min(...candidates)
  },
}

export interface OpengitDb {
  readonly filePath: string
  getJournalMode(): string
  getSchemaVersion(): number
  registerProjector(projector: StreamProjector): void
  getGlobalWatermark(): number
  getStream(streamId: string): EventStreamRecord | null
  getStreamTail(streamId: string): number
  appendEvents(input: AppendEventsInput): EventBatch
  eventsAfter(seq: number, options?: EventsAfterOptions): StoredEvent[]
  streamEvents(streamId: string, afterSeqInStream?: number): StoredEvent[]
  recoverProjections(): { replayed: number }
  getCliAgent(id: string): CliAgentRecord | null
  listCliAgents(filter?: CliAgentListFilter): CliAgentRecord[]
  getCliAgentsSnapshot(filter?: CliAgentListFilter): { watermark: number; agents: CliAgentRecord[] }
  close(): void
}

export interface CreateOpengitDbHandleOptions {
  now?: () => number
}

export interface OpenOpengitDbOptions {
  afterMigrate?: MigratorOptions['afterMigrate']
  backup?: MigratorOptions['backup']
  log?: MigratorOptions['log']
  now?: MigratorOptions['now']
  /** Skip automatic `recoverProjections()` on open (used by unit tests verifying recovery). */
  skipRecovery?: boolean
}

/** Wrap an already configured and migrated `SqliteDatabase` into an `OpengitDb` handle. */
export function createOpengitDbHandle(
  db: SqliteDatabase,
  filePath: string,
  options: CreateOpengitDbHandleOptions = {},
): OpengitDb {
  const now = options.now ?? Date.now
  const projectors = new Map<string, StreamProjector>([[cliAgentProjector.kind, cliAgentProjector]])

  const stmtGlobalWatermark = db.prepare('SELECT COALESCE(MAX(seq), 0) AS watermark FROM events')
  const stmtGetStream = db.prepare('SELECT stream_id, kind, created_at FROM event_streams WHERE stream_id = ?')
  const stmtInsertStream = db.prepare('INSERT INTO event_streams (stream_id, kind, created_at) VALUES (?, ?, ?)')
  const stmtStreamTail = db.prepare('SELECT COALESCE(MAX(seq_in_stream), 0) AS tail FROM events WHERE stream_id = ?')
  const stmtInsertEvent = db.prepare(
    'INSERT INTO events (stream_id, seq_in_stream, type, payload, at) VALUES (?, ?, ?, ?, ?)',
  )
  const stmtStreamEvents = db.prepare(`
    SELECT seq, stream_id, seq_in_stream, type, payload, at
    FROM events
    WHERE stream_id = ? AND seq_in_stream > ?
    ORDER BY seq_in_stream ASC
  `)
  const stmtGetCliAgent = db.prepare('SELECT * FROM cli_agents WHERE id = ?')

  function readGlobalWatermark(): number {
    const row = stmtGlobalWatermark.get()
    return Number(row?.watermark ?? 0)
  }

  function queryEventsAfter(seq: number, queryOptions: EventsAfterOptions = {}): StoredEvent[] {
    const safeSeq = Number.isFinite(seq) ? Math.max(0, Math.floor(seq)) : 0
    const conditions: string[] = ['e.seq > ?']
    const params: unknown[] = [safeSeq]
    let join = ''

    if (queryOptions.kind) {
      join = 'JOIN event_streams s ON s.stream_id = e.stream_id'
      conditions.push('s.kind = ?')
      params.push(queryOptions.kind)
    }
    if (queryOptions.streamId) {
      conditions.push('e.stream_id = ?')
      params.push(queryOptions.streamId)
    }

    let limitSql = ''
    if (queryOptions.limit !== undefined && Number.isFinite(queryOptions.limit) && queryOptions.limit > 0) {
      limitSql = 'LIMIT ?'
      params.push(Math.floor(queryOptions.limit))
    }

    const sql = `
      SELECT e.seq, e.stream_id, e.seq_in_stream, e.type, e.payload, e.at
      FROM events e
      ${join}
      WHERE ${conditions.join(' AND ')}
      ORDER BY e.seq ASC
      ${limitSql}
    `
    return db.prepare(sql).all(...params).map(rowToStoredEvent)
  }

  function queryCliAgents(filter: CliAgentListFilter = {}): CliAgentRecord[] {
    const conditions: string[] = []
    const params: unknown[] = []
    if (filter.repoPath !== undefined) {
      conditions.push('repo_path = ?')
      params.push(filter.repoPath)
    }
    if (filter.status !== undefined) {
      conditions.push('status = ?')
      params.push(filter.status)
    }
    if (filter.liveOnly) {
      conditions.push('ended_at IS NULL')
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    return db
      .prepare(`SELECT * FROM cli_agents ${where} ORDER BY created_at DESC, id DESC`)
      .all(...params)
      .map(rowToCliAgent)
  }

  return {
    filePath,
    getJournalMode() {
      const row = db.prepare('PRAGMA journal_mode').get()
      return String(row?.journal_mode ?? '').toLowerCase()
    },
    getSchemaVersion() {
      return getUserVersion(db)
    },
    registerProjector(projector) {
      projectors.set(projector.kind, projector)
    },
    getGlobalWatermark: readGlobalWatermark,
    getStream(streamId) {
      const row = stmtGetStream.get(streamId)
      return row ? rowToEventStream(row) : null
    },
    getStreamTail(streamId) {
      const row = stmtStreamTail.get(streamId)
      return Number(row?.tail ?? 0)
    },
    appendEvents(input) {
      const streamId = input.streamId.trim()
      const kind = input.kind.trim()
      if (!streamId) throw new Error('Event stream id must not be empty.')
      if (!kind) throw new Error('Event stream kind must not be empty.')
      if (input.events.length === 0) {
        return { fromSeq: readGlobalWatermark(), events: [] }
      }

      return withTransaction(
        db,
        () => {
          const fromSeq = readGlobalWatermark()
          const existing = stmtGetStream.get(streamId)
          if (!existing) {
            const createdAt = input.createdAt ?? input.events[0].at ?? now()
            stmtInsertStream.run(streamId, kind, createdAt)
          } else {
            const existingKind = String(existing.kind)
            if (existingKind !== kind) {
              throw new EventStreamKindMismatchError(streamId, existingKind, kind)
            }
          }

          let tail = Number(stmtStreamTail.get(streamId)?.tail ?? 0)
          const projector = projectors.get(kind)
          const appended: StoredEvent[] = []

          for (const item of input.events) {
            if (!item.type || !item.type.trim()) {
              throw new Error(`Event type must not be empty for stream "${streamId}".`)
            }
            const expected = tail + 1
            let seqInStream: number
            if (item.seqInStream !== undefined) {
              if (!Number.isInteger(item.seqInStream) || item.seqInStream < 1) {
                throw new EventSequenceError('invalid', streamId, expected, item.seqInStream)
              }
              if (item.seqInStream <= tail) {
                throw new EventSequenceError('duplicate', streamId, expected, item.seqInStream)
              }
              if (item.seqInStream !== expected) {
                throw new EventSequenceError('out-of-order', streamId, expected, item.seqInStream)
              }
              seqInStream = item.seqInStream
            } else {
              seqInStream = expected
            }

            const payload = item.payload ?? {}
            const at = item.at ?? now()
            const res = stmtInsertEvent.run(streamId, seqInStream, item.type, JSON.stringify(payload), at)
            const stored: StoredEvent = {
              seq: Number(res.lastInsertRowid),
              streamId,
              seqInStream,
              type: item.type,
              payload,
              at,
            }
            projector?.apply(db, stored)
            appended.push(stored)
            tail = seqInStream
          }

          return { fromSeq, events: appended }
        },
        'IMMEDIATE',
      )
    },
    eventsAfter: queryEventsAfter,
    streamEvents(streamId, afterSeqInStream = 0) {
      const safeAfter = Number.isFinite(afterSeqInStream) ? Math.max(0, Math.floor(afterSeqInStream)) : 0
      return stmtStreamEvents.all(streamId, safeAfter).map(rowToStoredEvent)
    },
    recoverProjections() {
      return withTransaction(
        db,
        () => {
          let replayed = 0
          for (const projector of projectors.values()) {
            const cursor = projector.getRecoveryCursor(db)
            if (cursor === null) continue
            const events = queryEventsAfter(cursor, { kind: projector.kind })
            for (const event of events) {
              const lastSeq = projector.getStreamLastSeq(db, event.streamId)
              if (event.seq <= lastSeq) continue
              projector.apply(db, event)
              replayed++
            }
          }
          return { replayed }
        },
        'IMMEDIATE',
      )
    },
    getCliAgent(id) {
      const row = stmtGetCliAgent.get(id)
      return row ? rowToCliAgent(row) : null
    },
    listCliAgents: queryCliAgents,
    getCliAgentsSnapshot(filter) {
      return withTransaction(db, () => ({
        watermark: readGlobalWatermark(),
        agents: queryCliAgents(filter),
      }))
    },
    close() {
      db.close()
    },
  }
}

/** Open, configure, migrate, and recover `opengit.sqlite` directly (used by tests and standalone tooling). */
export function openOpengitDb(filePath: string, options: OpenOpengitDbOptions = {}): OpengitDb {
  const db = openSqliteConnection(filePath)
  try {
    configureSqliteConnection(db)
    migrateDatabase(db, {
      name: 'opengit',
      filePath,
      migrations: OPENGIT_MIGRATIONS,
      maxKnownVersion: OPENGIT_SCHEMA_VERSION,
      backup: options.backup ?? { mode: 'destructive-only' },
      afterMigrate: options.afterMigrate,
      log: options.log,
      now: options.now,
    })
    const handle = createOpengitDbHandle(db, filePath, { now: options.now })
    if (!options.skipRecovery) {
      handle.recoverProjections()
    }
    return handle
  } catch (error) {
    try {
      db.close()
    } catch {
      // Ignore close failures after open/migrate error.
    }
    throw error
  }
}
