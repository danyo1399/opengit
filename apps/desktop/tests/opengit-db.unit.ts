import { existsSync, promises as fs, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  applyCliAgentEvent,
  CLI_AGENT_STREAM_KIND,
  cliAgentLifecycleState,
  cliAgentNeedsAttention,
  cliAgentStatusFromHookActivity,
  type CliAgentRecord,
  type EventBatch,
  type StoredEvent,
} from '../src/shared/cliAgents'
import { filterCliAgents } from '../src/shared/cliSessions'
import { generateUuidV7, isUuidV7, uuidV7Timestamp } from '../src/shared/uuid'
import { clearActivity } from '../src/main/activity'
import { createCliAgentsService } from '../src/main/cliAgents'
import { clearDatabaseAlerts, listDatabaseAlerts } from '../src/main/db/alerts'
import {
  EventSequenceError,
  EventStreamKindMismatchError,
  OPENGIT_MIGRATIONS,
  OPENGIT_SCHEMA_VERSION,
  openOpengitDb,
  type StreamProjector,
} from '../src/main/db/opengitDb'
import { listBackupSnapshots, migrateDatabase, type Migration } from '../src/main/db/migrator'
import { configureSqliteConnection, getUserVersion, openSqliteConnection } from '../src/main/db/sqlite'
vi.mock('@renderer/api/client', () => ({
  api: {
    cliAgents: {
      snapshot: vi.fn(),
    },
    events: {
      eventsAfter: vi.fn(),
    },
  },
}))

const { createCliAgentsStore } = await import('@renderer/state/cliAgentsStore')

const tempDirs: string[] = []
const closeables: Array<() => void> = []

async function makeTempDir(prefix = 'opengit-db-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const close of closeables.splice(0).reverse()) {
    try {
      close()
    } catch {
      // Ignore cleanup errors.
    }
  }
  clearActivity('application')
  clearDatabaseAlerts()
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

describe('shared/uuid UUIDv7', () => {
  it('generates canonical lowercase UUIDv7 strings with embedded timestamps and strict same-ms monotonicity', () => {
    const ts = 1_766_327_400_123
    const ids: string[] = []
    for (let i = 0; i < 64; i++) {
      ids.push(generateUuidV7(ts))
    }

    for (const id of ids) {
      expect(isUuidV7(id)).toBe(true)
      expect(id).toBe(id.toLowerCase())
      expect(uuidV7Timestamp(id)).toBe(ts)
    }

    // Strictly monotonically increasing even when called with the same millisecond.
    for (let i = 1; i < ids.length; i++) {
      expect(ids[i] > ids[i - 1]).toBe(true)
    }

    // Non-v7 / malformed strings fail validation.
    expect(isUuidV7('00000000-0000-4000-8000-000000000000')).toBe(false)
    expect(isUuidV7('not-a-uuid')).toBe(false)
    expect(uuidV7Timestamp('00000000-0000-4000-8000-000000000000')).toBeNull()
  })
})

describe('main/db/opengitDb schema & migration integration', () => {
  it('creates event_streams, events, event_cursors, cli_agents, cli_agent_messages, cli_agent_sync_state, cli_agent_watches, cli_agent_templates, queue_messages, jobs, workflows, push_devices, app_notifications tables, and required indexes via migrateDatabase() v15', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'opengit.sqlite')
    const handle = openOpengitDb(dbPath)
    closeables.push(() => handle.close())

    expect(OPENGIT_SCHEMA_VERSION).toBe(15)
    expect(handle.getSchemaVersion()).toBe(OPENGIT_SCHEMA_VERSION)
    expect(handle.getJournalMode()).toBe('wal')

    const inspect = openSqliteConnection(dbPath)
    closeables.push(() => inspect.close())
    const tables = inspect
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC")
      .all()
      .map((row) => String(row.name))
    expect(tables).toEqual([
      'app_notifications',
      'bot_cli_agent_templates',
      'cli_agent_messages',
      'cli_agent_sync_state',
      'cli_agent_template_revisions',
      'cli_agent_templates',
      'cli_agent_watches',
      'cli_agents',
      'event_cursors',
      'event_streams',
      'events',
      'jobs',
      'push_devices',
      'queue_messages',
      'workflow_actions',
      'workflow_revisions',
      'workflow_runs',
      'workflow_steps',
      'workflows',
    ])

    const indexes = inspect
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%' ORDER BY name ASC")
      .all()
      .map((row) => String(row.name))
    expect(indexes).toEqual([
      'idx_app_notifications_created',
      'idx_app_notifications_read_created',
      'idx_bot_cli_agent_templates_template',
      'idx_cli_agent_messages_agent',
      'idx_cli_agent_sync_state_path',
      'idx_cli_agent_template_revisions_template',
      'idx_cli_agent_templates_live_name',
      'idx_cli_agent_templates_live_updated',
      'idx_cli_agent_watches_active_agent',
      'idx_cli_agent_watches_active_pair',
      'idx_cli_agent_watches_active_timeout',
      'idx_cli_agent_watches_bot_updated',
      'idx_cli_agent_watches_terminal_prune',
      'idx_cli_agents_activity',
      'idx_cli_agents_harness',
      'idx_cli_agents_repo',
      'idx_cli_agents_status',
      'idx_events_stream_at',
      'idx_events_stream_seq',
      'idx_events_type_seq',
      'idx_jobs_claim',
      'idx_jobs_created_by_bot',
      'idx_jobs_created_by_kind',
      'idx_jobs_mutex_running',
      'idx_jobs_scheduler_queued',
      'idx_jobs_scheduler_running',
      'idx_push_devices_active',
      'idx_push_devices_session',
      'idx_queue_claim',
      'idx_queue_dedupe_active',
      'idx_queue_mutex_claimed',
      'idx_queue_partition',
      'idx_workflow_actions_placement',
      'idx_workflow_runs_status',
      'idx_workflow_runs_workflow',
      'idx_workflow_steps_run',
      'idx_workflows_owner',
      'idx_workflows_updated',
    ])

    // Verify CHECK (status IN ('idle', 'working')) constraint at the SQLite level.
    const streamId = generateUuidV7()
    inspect
      .prepare('INSERT INTO event_streams (stream_id, kind, created_at) VALUES (?, ?, ?)')
      .run(streamId, CLI_AGENT_STREAM_KIND, 1_000)
    expect(() =>
      inspect
        .prepare(
          `INSERT INTO cli_agents (
            id, harness_id, repo_path, cwd, status, last_seq, created_at, updated_at
          ) VALUES (?, 'claude', '/repo', '/repo', 'waiting', 1, 1000, 1000)`,
        )
        .run(streamId),
    ).toThrow(/CHECK constraint failed/i)

    // Foreign key constraint on events.stream_id must be enforced.
    expect(() =>
      inspect
        .prepare(
          `INSERT INTO events (stream_id, seq_in_stream, type, payload, at)
           VALUES ('missing-stream', 1, 'agent_created', '{}', 1000)`,
        )
        .run(),
    ).toThrow(/FOREIGN KEY constraint failed/i)
  })

  it('preserves pre-migration backup snapshot behavior when a later destructive migration fails', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'opengit.sqlite')
    const backupDir = path.join(dir, 'backups')

    const v1 = openOpengitDb(dbPath)
    const id = generateUuidV7(1_000)
    v1.appendEvents({
      streamId: id,
      kind: CLI_AGENT_STREAM_KIND,
      events: [
        {
          type: 'agent_created',
          payload: {
            harnessId: 'claude',
            repoPath: '/repo',
            worktreePath: null,
            cwd: '/repo',
            branch: 'main',
            task: 'keep me',
            sessionName: null,
            harnessSessionId: null,
            status: 'idle',
            activity: null,
          },
          at: 1_000,
        },
      ],
    })
    v1.close()

    const conn = openSqliteConnection(dbPath)
    closeables.push(() => conn.close())
    configureSqliteConnection(conn)

    const nextVersion = OPENGIT_SCHEMA_VERSION + 1
    const migrations: Migration[] = [
      ...OPENGIT_MIGRATIONS,
      {
        version: nextVersion,
        description: `failing destructive v${nextVersion}`,
        destructive: true,
        up({ db }) {
          db.exec('DELETE FROM cli_agents;')
          throw new Error(`destructive v${nextVersion} failed`)
        },
      },
    ]

    expect(() =>
      migrateDatabase(conn, {
        name: 'opengit',
        filePath: dbPath,
        migrations,
        backup: { mode: 'destructive-only', dir: backupDir, keepFailures: 3 },
        now: () => 25_000,
      }),
    ).toThrow(new RegExp(`destructive v${nextVersion} failed`))

    expect(getUserVersion(conn)).toBe(OPENGIT_SCHEMA_VERSION)
    expect(Number(conn.prepare('SELECT COUNT(*) AS c FROM cli_agents').get()?.c)).toBe(1)
    const snapshots = listBackupSnapshots(backupDir, 'opengit')
    expect(snapshots).toHaveLength(1)
    expect(snapshots[0].failed).toBe(true)
    expect(existsSync(`${snapshots[0].filePath}.failed.json`)).toBe(true)
  })

  it('migrates v7 -> v8 adding nullable parser_version to cli_agent_sync_state (replay-safe) and round-trips parserVersion', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'opengit.sqlite')

    // Seed a genuine v7 database with an existing cli_agent and cli_agent_sync_state row.
    const v7Migrations = OPENGIT_MIGRATIONS.filter((m) => m.version <= 7)
    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, {
      name: 'opengit',
      filePath: dbPath,
      migrations: v7Migrations,
      maxKnownVersion: 7,
    })
    expect(getUserVersion(raw)).toBe(7)
    const legacyCols = raw
      .prepare('PRAGMA table_info(cli_agent_sync_state)')
      .all()
      .map((c) => String(c.name))
    expect(legacyCols).not.toContain('parser_version')

    const agentId = generateUuidV7(1_000)
    raw
      .prepare('INSERT INTO event_streams (stream_id, kind, created_at) VALUES (?, ?, ?)')
      .run(agentId, CLI_AGENT_STREAM_KIND, 1_000)
    raw
      .prepare('INSERT INTO events (stream_id, seq_in_stream, type, payload, at) VALUES (?, 1, ?, ?, 1000)')
      .run(
        agentId,
        'agent_created',
        JSON.stringify({
          harnessId: 'antigravity',
          repoPath: '/repo',
          worktreePath: null,
          cwd: '/repo',
          branch: 'main',
          task: 'Legacy antigravity task',
          sessionName: null,
          harnessSessionId: 'conv-legacy',
          status: 'idle',
          activity: null,
        }),
      )
    raw
      .prepare(
        `INSERT INTO cli_agents (
          id, harness_id, repo_path, cwd, task, harness_session_id, status, last_seq, created_at, updated_at
        ) VALUES (?, 'antigravity', '/repo', '/repo', 'Legacy antigravity task', 'conv-legacy', 'idle', 1, 1000, 1000)`,
      )
      .run(agentId)
    raw
      .prepare(
        `INSERT INTO cli_agent_sync_state (
          agent_id, harness_id, transcript_path, byte_offset, line_count, last_turn_id, updated_at
        ) VALUES (?, 'antigravity', '/tmp/transcript_full.jsonl', 1311185, 247, NULL, 2000)`,
      )
      .run(agentId)
    raw.close()

    // Upgrade v7 -> v8 via openOpengitDb.
    const db = openOpengitDb(dbPath)
    closeables.push(() => db.close())
    expect(db.getSchemaVersion()).toBe(OPENGIT_SCHEMA_VERSION)

    // Existing row is preserved with parserVersion === null.
    const migratedSync = db.getSyncState(agentId)
    expect(migratedSync).toEqual({
      agentId,
      harnessId: 'antigravity',
      transcriptPath: '/tmp/transcript_full.jsonl',
      byteOffset: 1311185,
      lineCount: 247,
      lastTurnId: null,
      parserVersion: null,
      updatedAt: 2000,
    })

    // Round-trip writing an integer parserVersion and null.
    db.upsertSyncState({ ...migratedSync!, parserVersion: 2, updatedAt: 3000 })
    expect(db.getSyncState(agentId)?.parserVersion).toBe(2)
    expect(db.listSyncStates()[0]?.parserVersion).toBe(2)

    // rebuildCliAgentProjections preserves parserVersion.
    db.rebuildCliAgentProjections()
    expect(db.getSyncState(agentId)?.parserVersion).toBe(2)

    // Migration v8 is replay-safe / idempotent if invoked again when parser_version already exists.
    const v8Migration = OPENGIT_MIGRATIONS.find((m) => m.version === 8)!
    expect(() => v8Migration.up({ db: db.rawDb, fromVersion: 7, toVersion: 8, log: () => undefined })).not.toThrow()
    expect(db.getSyncState(agentId)?.parserVersion).toBe(2)

    // Round-trip explicit 0 and null.
    db.upsertSyncState({ ...migratedSync!, parserVersion: 0, updatedAt: 4000 })
    expect(db.getSyncState(agentId)?.parserVersion).toBe(0)
    db.upsertSyncState({ ...migratedSync!, parserVersion: null, updatedAt: 5000 })
    expect(db.getSyncState(agentId)?.parserVersion).toBeNull()
  })

  it('migrates v8 -> v9 adding nullable createdBy provenance columns and indexes to jobs while preserving existing rows', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'opengit.sqlite')

    // Seed a genuine v8 database with existing jobs rows (no created_by_* columns yet).
    const v8Migrations = OPENGIT_MIGRATIONS.filter((m) => m.version <= 8)
    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, {
      name: 'opengit',
      filePath: dbPath,
      migrations: v8Migrations,
      maxKnownVersion: 8,
    })
    expect(getUserVersion(raw)).toBe(8)
    const legacyCols = raw
      .prepare('PRAGMA table_info(jobs)')
      .all()
      .map((c) => String(c.name))
    expect(legacyCols).not.toContain('created_by_kind')
    expect(legacyCols).not.toContain('created_by_bot_id')
    expect(legacyCols).not.toContain('created_by_name')

    const legacyJobId = generateUuidV7(5_000)
    raw
      .prepare(`
        INSERT INTO jobs (
          id, kind, payload, unique_key, scheduler_key, mutex_key,
          state, priority, attempts, max_attempts, run_at,
          started_at, finished_at, last_error, result,
          lease_until, claimed_by, created_at, updated_at
        ) VALUES (?, 'bot.command', ?, 'u:legacy', NULL, NULL, 'done', 0, 1, 1, 5000, 5000, 5100, NULL, '{"summary":"ok"}', NULL, NULL, 5000, 5100)
      `)
      .run(legacyJobId, JSON.stringify({ botId: 'bot-legacy', botName: 'Legacy Bot', command: 'echo hi', cwd: '/tmp' }))
    raw.close()

    // Upgrade v8 -> v9 via openOpengitDb.
    const db = openOpengitDb(dbPath)
    closeables.push(() => db.close())
    expect(db.getSchemaVersion()).toBe(OPENGIT_SCHEMA_VERSION)
    expect(OPENGIT_SCHEMA_VERSION).toBeGreaterThanOrEqual(9)

    const migratedRow = db.rawDb.prepare('SELECT * FROM jobs WHERE id = ?').get(legacyJobId) as Record<string, unknown>
    expect(migratedRow).toBeTruthy()
    expect(migratedRow.kind).toBe('bot.command')
    expect(migratedRow.unique_key).toBe('u:legacy')
    expect(migratedRow.created_by_kind).toBeNull()
    expect(migratedRow.created_by_bot_id).toBeNull()
    expect(migratedRow.created_by_name).toBeNull()

    const indexes = db.rawDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'jobs' AND name LIKE 'idx_jobs_%' ORDER BY name ASC")
      .all()
      .map((r) => String(r.name))
    expect(indexes).toContain('idx_jobs_created_by_kind')
    expect(indexes).toContain('idx_jobs_created_by_bot')

    // CHECK constraint rejects invalid created_by_kind values.
    expect(() =>
      db.rawDb
        .prepare(`
          INSERT INTO jobs (
            id, kind, payload, state, priority, attempts, max_attempts, run_at,
            created_by_kind, created_at, updated_at
          ) VALUES ('bad-kind', 'demo', '{}', 'queued', 0, 0, 3, 1000, 'invalid', 1000, 1000)
        `)
        .run(),
    ).toThrow(/CHECK constraint failed/i)
  })
})

describe('main/db/opengitDb generic event writer', () => {
  it('appends events and upserts projection atomically; rolls back on projector failure', async () => {
    const dir = await makeTempDir()
    const db = openOpengitDb(path.join(dir, 'opengit.sqlite'))
    closeables.push(() => db.close())

    const failingProjector: StreamProjector = {
      kind: 'failing_kind',
      apply(_conn, event) {
        if (event.type === 'explode') throw new Error('projector boom')
      },
      getStreamLastSeq: () => 0,
      getRecoveryCursor: () => null,
    }
    db.registerProjector(failingProjector)

    const streamId = generateUuidV7(2_000)
    expect(() =>
      db.appendEvents({
        streamId,
        kind: 'failing_kind',
        events: [
          { type: 'ok_event', payload: { step: 1 }, at: 2_000 },
          { type: 'explode', payload: { step: 2 }, at: 2_001 },
        ],
      }),
    ).toThrow('projector boom')

    // Neither event_streams nor events should persist any part of the rolled-back batch.
    expect(db.getStream(streamId)).toBeNull()
    expect(db.getGlobalWatermark()).toBe(0)
    expect(db.eventsAfter(0)).toEqual([])
  })

  it('rejects duplicate, out-of-order, and invalid seq_in_stream and kind mismatches', async () => {
    const dir = await makeTempDir()
    const db = openOpengitDb(path.join(dir, 'opengit.sqlite'))
    closeables.push(() => db.close())

    const streamId = generateUuidV7(3_000)
    const first = db.appendEvents({
      streamId,
      kind: 'custom_kind',
      events: [
        { type: 'opened', seqInStream: 1, payload: { a: 1 }, at: 3_000 },
        { type: 'updated', seqInStream: 2, payload: { a: 2 }, at: 3_001 },
      ],
    })
    expect(first.fromSeq).toBe(0)
    expect(first.events.map((e) => e.seqInStream)).toEqual([1, 2])
    expect(db.getStreamTail(streamId)).toBe(2)

    // Duplicate seq_in_stream
    try {
      db.appendEvents({
        streamId,
        kind: 'custom_kind',
        events: [{ type: 'dup', seqInStream: 2, at: 3_002 }],
      })
      expect.unreachable('expected duplicate EventSequenceError')
    } catch (error) {
      expect(error).toBeInstanceOf(EventSequenceError)
      expect((error as EventSequenceError).code).toBe('duplicate')
    }

    // Out-of-order / gapped seq_in_stream
    try {
      db.appendEvents({
        streamId,
        kind: 'custom_kind',
        events: [{ type: 'gap', seqInStream: 4, at: 3_003 }],
      })
      expect.unreachable('expected out-of-order EventSequenceError')
    } catch (error) {
      expect(error).toBeInstanceOf(EventSequenceError)
      expect((error as EventSequenceError).code).toBe('out-of-order')
    }

    // Invalid seq_in_stream values
    for (const badSeq of [0, -1, 1.5]) {
      try {
        db.appendEvents({
          streamId,
          kind: 'custom_kind',
          events: [{ type: 'bad', seqInStream: badSeq, at: 3_004 }],
        })
        expect.unreachable('expected invalid EventSequenceError')
      } catch (error) {
        expect(error).toBeInstanceOf(EventSequenceError)
        expect((error as EventSequenceError).code).toBe('invalid')
      }
    }

    // Stream kind mismatch
    expect(() =>
      db.appendEvents({
        streamId,
        kind: CLI_AGENT_STREAM_KIND,
        events: [{ type: 'agent_started', at: 3_005 }],
      }),
    ).toThrow(EventStreamKindMismatchError)

    // Failed writes leave tail & watermark intact.
    expect(db.getStreamTail(streamId)).toBe(2)
    expect(db.getGlobalWatermark()).toBe(2)
  })

  it('supports multiple stream kinds sharing the global seq watermark with independent seq_in_stream', async () => {
    const dir = await makeTempDir()
    const db = openOpengitDb(path.join(dir, 'opengit.sqlite'))
    closeables.push(() => db.close())

    const agentId = generateUuidV7(1_000)
    const otherId = generateUuidV7(1_001)

    const b1 = db.appendEvents({
      streamId: agentId,
      kind: CLI_AGENT_STREAM_KIND,
      events: [
        {
          type: 'agent_created',
          payload: {
            harnessId: 'pi',
            repoPath: '/repo',
            worktreePath: null,
            cwd: '/repo',
            branch: 'main',
            task: null,
            sessionName: null,
            harnessSessionId: null,
            status: 'idle',
            activity: null,
          },
          at: 1_000,
        },
      ],
    })
    const b2 = db.appendEvents({
      streamId: otherId,
      kind: 'other_kind',
      events: [{ type: 'note_added', payload: { text: 'hello' }, at: 1_001 }],
    })
    const b3 = db.appendEvents({
      streamId: agentId,
      kind: CLI_AGENT_STREAM_KIND,
      events: [{ type: 'agent_started', payload: {}, at: 1_002 }],
    })

    expect(b1.fromSeq).toBe(0)
    expect(b2.fromSeq).toBe(1)
    expect(b3.fromSeq).toBe(2)
    expect(b1.events[0].seq).toBe(1)
    expect(b2.events[0].seq).toBe(2)
    expect(b2.events[0].seqInStream).toBe(1)
    expect(b3.events[0].seq).toBe(3)
    expect(b3.events[0].seqInStream).toBe(2)
    expect(db.eventsAfter(0, { kind: CLI_AGENT_STREAM_KIND }).map((e) => e.seq)).toEqual([1, 3])
    expect(db.eventsAfter(0, { kind: 'other_kind' }).map((e) => e.seq)).toEqual([2])
  })

  it('normalizes status to idle when agent_exited is projected from working and when reading/filtering legacy ended rows', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'opengit.sqlite')
    const db = openOpengitDb(dbPath)
    closeables.push(() => db.close())

    const agentId = generateUuidV7(1_700_000_010_000)
    db.appendEvents({
      streamId: agentId,
      kind: CLI_AGENT_STREAM_KIND,
      events: [
        {
          type: 'agent_created',
          payload: {
            harnessId: 'claude',
            repoPath: '/repo',
            worktreePath: null,
            cwd: '/repo',
            branch: 'main',
            task: 'Run checks',
            sessionName: null,
            harnessSessionId: 'sess-working-exit',
            status: 'idle',
            activity: null,
          },
          at: 10_000,
        },
        { type: 'agent_started', payload: {}, at: 10_010 },
        { type: 'agent_exited', payload: { exitCode: 137, reason: 'stopped' }, at: 10_050 },
      ],
    })

    const exited = db.getCliAgent(agentId)!
    expect(exited.endedAt).toBe(10_050)
    expect(exited.status).toBe('idle')
    expect(cliAgentLifecycleState(exited)).toBe('ended')
    expect(exited.exitCode).toBe(137)
    expect(exited.exitReason).toBe('stopped')

    // Raw SQLite row also stores normalized status = 'idle'.
    const rawStatus = db.rawDb.prepare('SELECT status FROM cli_agents WHERE id = ?').get(agentId)
    expect(rawStatus?.status).toBe('idle')

    // Shared event folding matches SQLite projection 1:1.
    let folded: CliAgentRecord | undefined
    for (const ev of db.streamEvents(agentId)) {
      folded = applyCliAgentEvent(folded, ev)
    }
    expect(folded).toEqual(exited)

    // Even if a legacy SQLite row has ended_at != NULL and status = 'working',
    // reads, snapshots, and status filters consistently normalize it to idle.
    db.rawDb.prepare("UPDATE cli_agents SET status = 'working' WHERE id = ?").run(agentId)
    expect(db.getCliAgent(agentId)?.status).toBe('idle')
    expect(db.getCliAgentsSnapshot().agents.find((a) => a.id === agentId)?.status).toBe('idle')
    expect(db.listCliAgents({ status: 'working' })).toEqual([])
    expect(db.listCliAgents({ status: 'idle' }).map((a) => a.id)).toEqual([agentId])
    expect(filterCliAgents([{ ...exited, status: 'working' }], { status: 'working' })).toEqual([])
    expect(filterCliAgents([{ ...exited, status: 'working' }], { status: 'idle' }).map((a) => a.id)).toEqual([agentId])
  })
})

describe('main/db/opengitDb crash recovery', () => {
  it('replays from projection last_seq and missing snapshot rows to converge to exact snapshot state', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'opengit.sqlite')
    const db = openOpengitDb(dbPath)

    const idA = generateUuidV7(1_000)
    const idB = generateUuidV7(2_000)

    db.appendEvents({
      streamId: idA,
      kind: CLI_AGENT_STREAM_KIND,
      events: [
        {
          type: 'agent_created',
          payload: {
            harnessId: 'claude',
            repoPath: '/repo-a',
            worktreePath: '/repo-a.worktrees/feat',
            cwd: '/repo-a.worktrees/feat',
            branch: 'feat',
            task: 'Build feature',
            sessionName: null,
            harnessSessionId: null,
            status: 'idle',
            activity: null,
          },
          at: 1_000,
        },
        { type: 'agent_started', payload: {}, at: 1_010 },
        { type: 'agent_activity_updated', payload: { activity: 'Edit index.ts' }, at: 1_020 },
        { type: 'agent_metadata_updated', payload: { sessionName: 'Feature Work', harnessSessionId: 'sess-a' }, at: 1_030 },
        { type: 'agent_status_changed', payload: { status: 'idle' }, at: 1_040 },
        { type: 'agent_exited', payload: { exitCode: 0 }, at: 1_050 },
      ],
    })
    db.appendEvents({
      streamId: idB,
      kind: CLI_AGENT_STREAM_KIND,
      events: [
        {
          type: 'agent_created',
          payload: {
            harnessId: 'opencode',
            repoPath: '/repo-b',
            worktreePath: null,
            cwd: '/repo-b',
            branch: 'main',
            task: 'Inspect bugs',
            sessionName: null,
            harnessSessionId: null,
            status: 'idle',
            activity: null,
          },
          at: 2_000,
        },
        { type: 'agent_started', payload: {}, at: 2_010 },
        { type: 'agent_activity_updated', payload: { activity: 'Read app.ts' }, at: 2_020 },
      ],
    })

    const expectedA = db.getCliAgent(idA)!
    const expectedB = db.getCliAgent(idB)!
    const allEvents = db.eventsAfter(0)
    db.close()

    // Simulate a crash where cli_agents fell behind events:
    // - row A reverted to seq 2 (agent_started)
    // - row B completely missing from cli_agents
    const tamper = openSqliteConnection(dbPath)
    tamper
      .prepare(
        `UPDATE cli_agents
         SET status = 'working', activity = NULL, session_name = NULL, harness_session_id = NULL,
             ended_at = NULL, updated_at = 1010, last_seq = 2
         WHERE id = ?`,
      )
      .run(idA)
    tamper.prepare('DELETE FROM cli_agents WHERE id = ?').run(idB)
    tamper.close()

    // Step-by-step recovery check.
    const dbCheck = openOpengitDb(dbPath, { skipRecovery: true })
    expect(dbCheck.getCliAgent(idA)?.lastSeq).toBe(2)
    expect(dbCheck.getCliAgent(idB)).toBeNull()
    const { replayed } = dbCheck.recoverProjections()
    // 4 missed events for A (seq 3,4,5,6) + 3 missed events for B (seq 7,8,9) = 7 replayed (seq 1,2 skipped!)
    expect(replayed).toBe(7)
    expect(dbCheck.getCliAgent(idA)).toEqual(expectedA)
    expect(dbCheck.getCliAgent(idB)).toEqual(expectedB)
    // Running recovery again is a no-op.
    expect(dbCheck.recoverProjections()).toEqual({ replayed: 0 })
    dbCheck.close()

    // Verify full from-scratch fold matches recovered SQLite snapshots identically.
    const folded = new Map<string, CliAgentRecord | undefined>()
    for (const ev of allEvents) {
      folded.set(ev.streamId, applyCliAgentEvent(folded.get(ev.streamId), ev))
    }
    expect(folded.get(idA)).toEqual(expectedA)
    expect(folded.get(idB)).toEqual(expectedB)
  })
})

describe('main/cliAgents service lifecycle & degraded mode', () => {
  it('emits initial event taxonomy, deduplicates activity updates, maps hook statuses, handles plain terminals, and closes cleanly', async () => {
    const dir = await makeTempDir()
    const batches: EventBatch[] = []
    let tick = 10_000
    const service = createCliAgentsService({
      dataDir: () => dir,
      emitEvent: (_event, payload) => batches.push(payload),
      now: () => tick++,
    })
    closeables.push(() => service.shutdown())

    service.open()

    // Launch a Claude Code terminal (starts working immediately).
    const created = service.terminalHooks.createFromTerminal('term-1', {
      harnessId: 'claude',
      repoPath: '/repo',
      worktreePath: '/repo.worktrees/wt-1',
      cwd: '/repo.worktrees/wt-1',
      branch: 'wt-1',
      task: 'Fix bug',
      sessionName: null,
      harnessSessionId: null,
    })
    expect(created).not.toBeNull()
    expect(isUuidV7(created!.id)).toBe(true)
    expect(created!.status).toBe('working')
    expect(created!.endedAt).toBeNull()

    // SessionStart -> ready maps to idle; activity updated.
    service.handleHookNote('term-1', {
      status: { activity: 'ready', detail: 'Waiting for a task', at: 10_100 },
      agentName: 'Claude Code',
      sessionId: 'claude-sess-1',
    })
    // Working + PreToolUse Edit
    service.handleHookNote('term-1', {
      status: { activity: 'working', detail: 'Edit foo.ts', at: 10_200 },
      agentName: 'Claude Code',
      sessionId: 'claude-sess-1',
    })
    // Duplicate activity text -> NO agent_activity_updated emitted!
    const beforeDup = batches.length
    service.handleHookNote('term-1', {
      status: { activity: 'working', detail: 'Edit foo.ts', at: 10_210 },
      agentName: 'Claude Code',
      sessionId: 'claude-sess-1',
    })
    expect(batches.length).toBe(beforeDup)

    // PermissionRequest -> stays 'working', updates activity only.
    service.handleHookNote('term-1', {
      status: { activity: 'waiting', detail: 'Needs your permission: Bash', at: 10_300 },
      agentName: 'Claude Code',
      sessionId: 'claude-sess-1',
    })
    // Stop -> 'idle'
    service.handleHookNote('term-1', {
      status: { activity: 'done', detail: 'All done', at: 10_400 },
      agentName: 'Claude Code',
    })
    // Rename metadata update (idempotent on same value).
    const renamed = await service.cliAgentsApi.updateMetadata(created!.id, { sessionName: 'Bug Fix' })
    expect(renamed?.sessionName).toBe('Bug Fix')
    const countAfterRename = batches.length
    await service.cliAgentsApi.updateMetadata(created!.id, { sessionName: 'Bug Fix' })
    expect(batches.length).toBe(countAfterRename)

    // SessionEnd -> idle + activity + agent_exited. Subsequent handleTerminalClosed is a no-op.
    service.handleHookNote('term-1', {
      status: { activity: 'ended', detail: 'Session ended', at: 10_500 },
      agentName: 'Claude Code',
      reason: 'other',
    })
    const countAfterExit = batches.length
    service.terminalHooks.handleTerminalClosed('term-1', 0)
    expect(batches.length).toBe(countAfterExit)

    const stream = await service.eventsApi.streamEvents(created!.id)
    expect(stream.map((e) => e.type)).toEqual([
      'agent_created',
      'agent_started',
      'agent_user_message', // initial launch task recorded once
      'agent_metadata_updated', // harnessSessionId
      'agent_status_changed', // idle
      'agent_activity_updated', // Waiting for a task
      'agent_status_changed', // working
      'agent_activity_updated', // Edit foo.ts (deduplicated on repeat!)
      'agent_activity_updated', // Needs your permission: Bash (status stayed working!)
      'agent_status_changed', // idle
      'agent_activity_updated', // All done
      'agent_metadata_updated', // sessionName
      'agent_activity_updated', // Session ended
      'agent_exited',
    ])

    // Verify plain terminal lazy discovery via hook note.
    service.terminalHooks.registerTerminalContext('term-plain', {
      cwd: '/repo',
      repoPath: '/repo',
      worktreePath: null,
      branch: 'main',
    })
    const discoveredId = service.handleHookNote('term-plain', {
      status: { activity: 'working', detail: 'On: Hello', at: 10_600 },
      agentName: 'pi',
      sessionId: 'pi-123',
      prompt: 'Hello',
    })
    expect(discoveredId).toBeDefined()
    expect(isUuidV7(discoveredId!)).toBe(true)
    const discovered = await service.cliAgentsApi.get(discoveredId!)
    expect(discovered).toMatchObject({
      harnessId: 'pi',
      harnessSessionId: 'pi-123',
      task: 'Hello',
      status: 'working',
      activity: 'On: Hello',
      endedAt: null,
    })

    // Closing the plain terminal records agent_exited.
    service.terminalHooks.handleTerminalClosed('term-plain', 0)
    const afterClose = await service.cliAgentsApi.get(discoveredId!)
    expect(afterClose?.endedAt).not.toBeNull()
  })

  it('guards handleHookNote lazy-create against post-end notes on managed terminals and stale notes on plain terminals', async () => {
    const dir = await makeTempDir()
    const batches: EventBatch[] = []
    let tick = 20_000
    const service = createCliAgentsService({
      dataDir: () => dir,
      emitEvent: (_event, payload) => batches.push(payload),
      now: () => tick++,
    })
    closeables.push(() => service.shutdown())
    service.open()

    // 1. Managed CLI agent terminal: once ended via SessionEnd, subsequent hook notes
    // must NEVER lazily spawn duplicate cli_agents rows.
    const managed = service.terminalHooks.createFromTerminal('term-managed', {
      harnessId: 'antigravity',
      repoPath: '/repo',
      worktreePath: '/repo.worktrees/wt-1',
      cwd: '/repo.worktrees/wt-1',
      branch: 'wt-1',
      task: 'Investigate issue',
      sessionName: null,
      harnessSessionId: 'conv-1',
    })!
    service.handleHookNote('term-managed', {
      status: { activity: 'ended', detail: 'Session ended (quit)', at: 20_100 },
      agentName: 'Antigravity CLI',
      sessionId: 'conv-1',
      reason: 'quit',
    })
    expect((await service.cliAgentsApi.get(managed.id))?.endedAt).not.toBeNull()

    const batchesAfterManagedEnd = batches.length
    // Leaked/stale OpenCode session start + prompt note on the ended managed terminal.
    expect(
      service.handleHookNote('term-managed', {
        status: { activity: 'ready', detail: 'Waiting for a task', at: 20_110 },
        agentName: 'OpenCode',
        sessionId: 'ses_1',
        rawNote: { hook_event_name: 'SessionStart', opengit_agent: 'opencode', event_id: 'oc:1' },
      }),
    ).toBeUndefined()
    expect(
      service.handleHookNote('term-managed', {
        status: { activity: 'working', detail: 'On: Add a greeting', at: 20_120 },
        agentName: 'OpenCode',
        sessionId: 'ses_1',
        prompt: 'Add a greeting',
        rawNote: { hook_event_name: 'UserPromptSubmit', prompt: 'Add a greeting', opengit_agent: 'opencode', event_id: 'oc:2' },
      }),
    ).toBeUndefined()
    // Stale hook note from the original Antigravity CLI session after SessionEnd.
    expect(
      service.handleHookNote('term-managed', {
        status: { activity: 'working', detail: 'Bash: pnpm test', at: 20_130 },
        agentName: 'Antigravity CLI',
        sessionId: 'conv-1',
      }),
    ).toBeUndefined()
    // Duplicate SessionEnd note on the ended managed terminal.
    expect(
      service.handleHookNote('term-managed', {
        status: { activity: 'ended', detail: 'Session ended', at: 20_140 },
        agentName: 'Antigravity CLI',
        sessionId: 'conv-1',
      }),
    ).toBeUndefined()

    expect(batches.length).toBe(batchesAfterManagedEnd)
    expect((await service.cliAgentsApi.list()).map((a) => a.id)).toEqual([managed.id])

    // 2. Plain terminal: preserves lazy discovery for genuinely untracked sessions,
    // while ignoring standalone SessionEnd, stale already-ended sessionId notes, and replayed event_ids.
    service.terminalHooks.registerTerminalContext('term-plain-guard', {
      cwd: '/repo',
      repoPath: '/repo',
      worktreePath: null,
      branch: 'main',
    })
    // Standalone SessionEnd on an untracked plain terminal must not create a phantom ended row.
    expect(
      service.handleHookNote('term-plain-guard', {
        status: { activity: 'ended', detail: 'Session ended', at: 20_200 },
        agentName: 'pi',
        sessionId: 'pi-ghost',
      }),
    ).toBeUndefined()
    expect((await service.cliAgentsApi.list()).map((a) => a.id)).toEqual([managed.id])

    // Active hook note discovers a genuine plain-terminal session.
    const plainFirst = service.handleHookNote('term-plain-guard', {
      status: { activity: 'working', detail: 'On: First task', at: 20_210 },
      agentName: 'pi',
      sessionId: 'pi-plain-1',
      prompt: 'First task',
      rawNote: { hook_event_name: 'UserPromptSubmit', prompt: 'First task', session_id: 'pi-plain-1', event_id: 'pi:1', opengit_agent: 'pi' },
    })
    expect(plainFirst).toBeDefined()
    expect(plainFirst).not.toBe(managed.id)

    // End the plain-terminal session.
    service.handleHookNote('term-plain-guard', {
      status: { activity: 'ended', detail: 'Session ended (quit)', at: 20_220 },
      agentName: 'pi',
      sessionId: 'pi-plain-1',
      reason: 'quit',
      rawNote: { hook_event_name: 'SessionEnd', reason: 'quit', session_id: 'pi-plain-1', event_id: 'pi:2', opengit_agent: 'pi' },
    })
    expect((await service.cliAgentsApi.get(plainFirst!))?.endedAt).not.toBeNull()

    // Duplicate SessionEnd, stale post-end note for pi-plain-1, and replayed event_id pi:1 are all ignored.
    expect(
      service.handleHookNote('term-plain-guard', {
        status: { activity: 'ended', detail: 'Session ended (quit)', at: 20_230 },
        agentName: 'pi',
        sessionId: 'pi-plain-1',
      }),
    ).toBeUndefined()
    expect(
      service.handleHookNote('term-plain-guard', {
        status: { activity: 'done', detail: 'Late stop', at: 20_240 },
        agentName: 'pi',
        sessionId: 'pi-plain-1',
      }),
    ).toBeUndefined()
    expect(
      service.handleHookNote('term-plain-guard', {
        status: { activity: 'working', detail: 'On: First task', at: 20_250 },
        agentName: 'pi',
        prompt: 'First task',
        rawNote: { hook_event_name: 'UserPromptSubmit', prompt: 'First task', event_id: 'pi:1', opengit_agent: 'pi' },
      }),
    ).toBeUndefined()
    expect((await service.cliAgentsApi.list()).map((a) => a.id).sort()).toEqual([managed.id, plainFirst!].sort())

    // Starting a genuinely new agent session later in the same plain terminal is still discovered.
    const plainSecond = service.handleHookNote('term-plain-guard', {
      status: { activity: 'ready', detail: 'Waiting for a task', at: 20_260 },
      agentName: 'Claude Code',
      sessionId: 'claude-plain-2',
      rawNote: { hook_event_name: 'SessionStart', source: 'startup', session_id: 'claude-plain-2' },
    })
    expect(plainSecond).toBeDefined()
    expect(plainSecond).not.toBe(plainFirst)
    expect((await service.cliAgentsApi.get(plainSecond!))?.harnessId).toBe('claude')
  })

  it('derives needs-attention at query time from snapshot state and live checkout status', () => {
    expect(cliAgentStatusFromHookActivity('working')).toBe('working')
    expect(cliAgentStatusFromHookActivity('waiting')).toBe('working')
    expect(cliAgentStatusFromHookActivity('ready')).toBe('idle')
    expect(cliAgentStatusFromHookActivity('done')).toBe('idle')
    expect(cliAgentStatusFromHookActivity('failed')).toBe('idle')
    expect(cliAgentStatusFromHookActivity('ended')).toBe('idle')

    const cleanMerged = { trackedChanged: 0, untrackedChanged: 0, unpushed: 0, mergedIntoDefault: true, branch: 'feat', defaultBranch: 'main', hasMergedCommits: true }
    const dirty = { trackedChanged: 1, untrackedChanged: 0, unpushed: 0, mergedIntoDefault: false }
    const cleanUnmerged = { trackedChanged: 0, untrackedChanged: 0, unpushed: 0, mergedIntoDefault: false }

    // Live working agent suppresses worktree-dirty attention unless waiting for approval.
    expect(cliAgentNeedsAttention({ status: 'working', endedAt: null }, dirty)).toBe(false)
    expect(cliAgentNeedsAttention({ status: 'working', endedAt: null }, dirty, { hasAttentionAgent: true })).toBe(true)
    // Live idle agent on unmerged or dirty checkout needs attention; clean merged does not.
    expect(cliAgentNeedsAttention({ status: 'idle', endedAt: null }, dirty)).toBe(true)
    expect(cliAgentNeedsAttention({ status: 'idle', endedAt: null }, cleanUnmerged)).toBe(true)
    expect(cliAgentNeedsAttention({ status: 'idle', endedAt: null }, cleanMerged)).toBe(false)
    // Exited agent delegates purely to checkout git state.
    expect(cliAgentNeedsAttention({ status: 'idle', endedAt: 500 }, dirty)).toBe(true)
    expect(cliAgentNeedsAttention({ status: 'idle', endedAt: 500 }, cleanMerged)).toBe(false)
  })

  it('latches degraded mode on corrupt opengit.sqlite, returns degraded snapshot, blocks writes, and keeps terminals non-throwing', async () => {
    const dir = await makeTempDir()
    writeFileSync(path.join(dir, 'opengit.sqlite'), 'corrupt opengit bytes')

    const seenAlerts: unknown[] = []
    const service = createCliAgentsService({
      dataDir: () => dir,
      onDatabaseAlert: (alert) => seenAlerts.push(alert),
      emitEvent: () => undefined,
    })
    closeables.push(() => service.shutdown())

    const snap1 = await service.cliAgentsApi.snapshot()
    expect(snap1.agents).toEqual([])
    expect(snap1.watermark).toBe(0)
    expect(snap1.degraded).toMatchObject({ reason: 'corrupt' })
    expect(seenAlerts).toHaveLength(1)
    expect(listDatabaseAlerts()).toHaveLength(1)

    // Subsequent calls reuse latched degraded state.
    const snap2 = await service.cliAgentsApi.snapshot()
    expect(snap2.degraded).toEqual(snap1.degraded)
    expect(seenAlerts).toHaveLength(1)

    // Explicit write RPC rejects; passive terminal/hook calls are safe no-ops.
    await expect(service.cliAgentsApi.updateMetadata('any-id', { sessionName: 'Nope' })).rejects.toThrow(/degraded mode/i)
    expect(
      service.terminalHooks.createFromTerminal('t1', {
        harnessId: 'claude',
        repoPath: '/repo',
        worktreePath: null,
        cwd: '/repo',
        branch: 'main',
      }),
    ).toBeNull()
    expect(service.handleHookNote('t1', { status: { activity: 'working', detail: 'x', at: 1 } })).toBeUndefined()
    expect(() => service.terminalHooks.handleTerminalClosed('t1', 0)).not.toThrow()
  })
})

describe('renderer/state/cliAgentsStore watermark reconciliation', () => {
  const mkCreatedEvent = (seq: number, streamId: string, task: string, at = 1_000 + seq): StoredEvent => ({
    seq,
    streamId,
    seqInStream: 1,
    type: 'agent_created',
    payload: {
      harnessId: 'claude',
      repoPath: '/repo',
      worktreePath: null,
      cwd: '/repo',
      branch: 'main',
      task,
      sessionName: null,
      harnessSessionId: null,
      status: 'idle',
      activity: null,
    },
    at,
  })

  it('hydrates from snapshot, buffers concurrent broadcasts, applies contiguous batches, and reconciles gaps via eventsAfter()', async () => {
    const id1 = generateUuidV7(1_000)
    const id2 = generateUuidV7(2_000)
    const eventLog: StoredEvent[] = [
      mkCreatedEvent(1, id1, 'first'),
      { seq: 2, streamId: id1, seqInStream: 2, type: 'agent_started', payload: {}, at: 1_002 },
    ]

    let resolveSnapshot!: () => void
    const snapshotGate = new Promise<void>((resolve) => {
      resolveSnapshot = resolve
    })
    let eventsAfterCalls = 0
    let snapshotCalls = 0

    const store = createCliAgentsStore({
      async snapshot() {
        snapshotCalls++
        const initialWatermark = 1
        const initialAgents: CliAgentRecord[] = [applyCliAgentEvent(undefined, eventLog[0])!]
        await snapshotGate
        return { watermark: initialWatermark, agents: initialAgents, degraded: null }
      },
      async eventsAfter(seq) {
        eventsAfterCalls++
        return eventLog.filter((e) => e.seq > seq)
      },
    })

    // Start hydration and push a batch before snapshot resolves (must buffer and replay cleanly).
    const hydratePromise = store.getState().hydrate()
    store.getState().receiveBatch({ fromSeq: 1, events: [eventLog[1]] })
    resolveSnapshot()
    await hydratePromise

    expect(snapshotCalls).toBe(1)
    expect(eventsAfterCalls).toBe(0)
    expect(store.getState().lastSeq).toBe(2)
    expect(store.getState().agents[id1]?.status).toBe('working')

    // Duplicate / already-applied batch is ignored.
    store.getState().receiveBatch({ fromSeq: 1, events: [eventLog[1]] })
    expect(store.getState().lastSeq).toBe(2)
    expect(eventsAfterCalls).toBe(0)

    // Contiguous batch updates incrementally without calling eventsAfter.
    const e3: StoredEvent = {
      seq: 3,
      streamId: id1,
      seqInStream: 3,
      type: 'agent_activity_updated',
      payload: { activity: 'Edit a.ts' },
      at: 1_003,
    }
    eventLog.push(e3)
    store.getState().receiveBatch({ fromSeq: 2, events: [e3] })
    expect(store.getState().lastSeq).toBe(3)
    expect(store.getState().agents[id1]?.activity).toBe('Edit a.ts')
    expect(eventsAfterCalls).toBe(0)

    // Simulated disconnect: events 4 & 5 are dropped, then event 6 arrives with fromSeq=5 (> lastSeq=3).
    const e4 = mkCreatedEvent(4, id2, 'second')
    const e5: StoredEvent = { seq: 5, streamId: id2, seqInStream: 2, type: 'agent_started', payload: {}, at: 1_005 }
    const e6: StoredEvent = { seq: 6, streamId: id1, seqInStream: 4, type: 'agent_exited', payload: {}, at: 1_006 }
    eventLog.push(e4, e5, e6)

    store.getState().receiveBatch({ fromSeq: 5, events: [e6] })
    // Wait for triggered reconcile to settle.
    await store.getState().reconcile()

    expect(snapshotCalls).toBe(1) // no full-state refetch
    expect(eventsAfterCalls).toBeGreaterThanOrEqual(1)
    expect(store.getState().lastSeq).toBe(6)
    expect(store.getState().agents[id1]?.endedAt).toBe(1_006)
    expect(store.getState().agents[id2]?.status).toBe('working')
  })
})

describe('agent_resumed single-record lifecycle projection, rebuild, and recovery', () => {
  it('projects agent_resumed cleanly, preserves history and seq continuity across repeated resume/exit cycles, and matches pure folder + rebuild/recovery', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'opengit.sqlite')
    const db = openOpengitDb(dbPath)
    closeables.push(() => db.close())

    const agentId = generateUuidV7(1_000)
    db.appendEvents({
      streamId: agentId,
      kind: CLI_AGENT_STREAM_KIND,
      events: [
        {
          type: 'agent_created',
          payload: {
            harnessId: 'claude',
            repoPath: '/repo',
            worktreePath: '/repo.worktrees/feat',
            cwd: '/repo.worktrees/feat',
            branch: 'feat',
            task: 'Implement feature',
            sessionName: 'Feature work',
            harnessSessionId: 'claude-sess-1',
            status: 'idle',
            activity: null,
            config: {
              harnessId: 'claude',
              agentName: 'Claude Code',
              customCommand: null,
              customArgs: [],
              launchCommand: 'claude "Implement feature"',
              model: 'claude-sonnet-4-5',
              usesDefaultModel: false,
              allowAllTools: true,
              setupCommands: ['pnpm install'],
              trustPaths: ['/repo.worktrees/feat'],
              attachments: [],
              task: 'Implement feature',
              sessionName: 'Feature work',
              harnessSessionId: null,
              resumed: false,
              hooksKind: 'claude',
              hookSettingsCreated: true,
              origin: 'user',
            },
          },
          at: 1_000,
        },
        { type: 'agent_started', payload: {}, at: 1_001 },
        {
          type: 'agent_user_message',
          payload: { text: 'Implement feature', turnId: 'initial-task', sourceKey: 'initial-task' },
          at: 1_002,
        },
        {
          type: 'agent_assistant_message',
          payload: { text: 'First pass complete.', turnId: 't1', sourceKey: 'claude:a1' },
          at: 1_003,
        },
        { type: 'agent_exited', payload: { exitCode: 0, reason: 'stopped' }, at: 1_010 },
      ],
    })

    const ended = db.getCliAgent(agentId)!
    expect(ended.endedAt).toBe(1_010)
    expect(ended.exitCode).toBe(0)
    expect(ended.exitReason).toBe('stopped')
    expect(ended.messageCount).toBe(2)

    // Reopen the same stream via agent_resumed.
    const resumedBatch = db.appendEvents({
      streamId: agentId,
      kind: CLI_AGENT_STREAM_KIND,
      events: [
        {
          type: 'agent_resumed',
          payload: {
            harnessId: 'claude',
            repoPath: '/repo',
            worktreePath: '/repo.worktrees/feat',
            cwd: '/repo.worktrees/feat',
            branch: 'feat',
            task: 'Implement feature',
            sessionName: 'Feature work',
            harnessSessionId: 'claude-sess-1',
            status: 'idle',
            activity: 'Resumed — ready',
            config: {
              harnessId: 'claude',
              agentName: 'Claude Code',
              customCommand: null,
              customArgs: [],
              launchCommand: 'claude --resume claude-sess-1',
              model: 'claude-sonnet-4-5',
              usesDefaultModel: false,
              allowAllTools: true,
              setupCommands: ['pnpm install'],
              trustPaths: ['/repo.worktrees/feat'],
              attachments: [],
              task: 'Implement feature',
              sessionName: 'Feature work',
              harnessSessionId: 'claude-sess-1',
              resumed: true,
              hooksKind: 'claude',
              hookSettingsCreated: true,
              origin: 'user',
            },
          },
          at: 2_000,
        },
      ],
    })
    expect(resumedBatch.events[0].seqInStream).toBe(6)

    const reopened = db.getCliAgent(agentId)!
    expect(db.listCliAgents()).toHaveLength(1)
    expect(reopened.endedAt).toBeNull()
    expect(reopened.exitCode).toBeNull()
    expect(reopened.exitReason).toBeNull()
    expect(reopened.status).toBe('idle')
    expect(reopened.activity).toBe('Resumed — ready')
    expect(reopened.createdAt).toBe(1_000)
    expect(reopened.updatedAt).toBe(2_000)
    expect(reopened.lastSeq).toBe(resumedBatch.events[0].seq)
    expect(reopened.messageCount).toBe(2)
    expect(reopened.config?.resumed).toBe(true)
    expect(reopened.config?.model).toBe('claude-sonnet-4-5')
    expect(reopened.config?.launchCommand).toBe('claude --resume claude-sess-1')

    // Continue working, record follow-up messages, exit again, then resume a second time.
    db.appendEvents({
      streamId: agentId,
      kind: CLI_AGENT_STREAM_KIND,
      events: [
        { type: 'agent_status_changed', payload: { status: 'working' }, at: 2_100 },
        {
          type: 'agent_user_message',
          payload: { text: 'Add tests too', turnId: 't2', sourceKey: 'claude:u2' },
          at: 2_101,
        },
        {
          type: 'agent_assistant_message',
          payload: { text: 'Added tests.', turnId: 't2', sourceKey: 'claude:a2' },
          at: 2_102,
        },
        { type: 'agent_exited', payload: { exitCode: 1, reason: 'terminated' }, at: 2_200 },
      ],
    })
    const endedSecond = db.getCliAgent(agentId)!
    expect(endedSecond.endedAt).toBe(2_200)
    expect(endedSecond.exitCode).toBe(1)
    expect(endedSecond.exitReason).toBe('terminated')
    expect(endedSecond.status).toBe('idle')
    expect(endedSecond.messageCount).toBe(4)

    // Verify findCliAgentsByHarnessSession returns the ended record cleanly.
    const found = db.findCliAgentsByHarnessSession('claude', 'claude-sess-1')
    expect(found.map((r) => r.id)).toEqual([agentId])

    // Pure event folder must converge 1:1 with SQLite projection across the entire stream.
    const allEvents = db.streamEvents(agentId)
    expect(allEvents.map((e) => e.seqInStream)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    let folded: CliAgentRecord | undefined
    for (const ev of allEvents) {
      folded = applyCliAgentEvent(folded, ev)
    }
    expect(folded).toEqual(endedSecond)

    // Rebuild from events converges identically and preserves sync state & messages.
    db.upsertSyncState({
      agentId,
      harnessId: 'claude',
      transcriptPath: '/tmp/claude-sess-1.jsonl',
      byteOffset: 420,
      lineCount: 4,
      lastTurnId: 't2',
      parserVersion: 1,
      updatedAt: 2_200,
    })
    db.rebuildCliAgentProjections()
    expect(db.getCliAgent(agentId)).toEqual(endedSecond)
    expect(db.listCliAgentMessages(agentId).messages.map((m) => m.text)).toEqual([
      'Implement feature',
      'First pass complete.',
      'Add tests too',
      'Added tests.',
    ])
    expect(db.getSyncState(agentId)).toMatchObject({ agentId, byteOffset: 420, lineCount: 4 })

    // Crash recovery replay from a lagging watermark (before agent_resumed) converges identically.
    db.rawDb.prepare('UPDATE cli_agents SET ended_at = 1010, exit_code = 0, exit_reason = ?, last_seq = 5 WHERE id = ?').run('stopped', agentId)
    const recovered = db.recoverProjections()
    expect(recovered.replayed).toBe(5)
    expect(db.getCliAgent(agentId)).toEqual(endedSecond)
  })
})
