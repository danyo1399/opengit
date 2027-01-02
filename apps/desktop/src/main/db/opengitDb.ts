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
  normalizeCliAgentLaunchConfig,
  type CliAgentLaunchConfig,
  type CliAgentListFilter,
  type CliAgentMessageKind,
  type CliAgentMessageRecord,
  type CliAgentMessageRole,
  type CliAgentMessageStatus,
  type CliAgentMessagesOptions,
  type CliAgentMessagesPage,
  type CliAgentRecord,
  type CliAgentStatus,
  type CliAgentTurnCompletionRecord,
  type CliAgentTurnStatus,
  type EventBatch,
  type StoredEvent,
} from '../../shared/cliAgents'
import { AGENTS } from '../../shared/agents'
import { migrateDatabase, type Migration, type MigratorOptions } from './migrator'
import { openManagedDatabase, type ManagedDatabaseDegradedState, type OpenManagedDatabaseOptions } from './recovery'
import { configureSqliteConnection, getUserVersion, openSqliteConnection, withTransaction, type SqliteDatabase } from './sqlite'

export const OPENGIT_SCHEMA_VERSION = 15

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
  {
    version: 2,
    description: 'Create cli_agent_messages, cli_agent_sync_state, and cli_agents message summary columns',
    up({ db }) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS cli_agent_messages (
          id            INTEGER PRIMARY KEY AUTOINCREMENT,
          agent_id      TEXT NOT NULL REFERENCES cli_agents(id) ON DELETE CASCADE,
          event_seq     INTEGER NOT NULL,
          role          TEXT NOT NULL,
          kind          TEXT NOT NULL,
          text          TEXT NOT NULL DEFAULT '',
          tool_name     TEXT,
          tool_call_id  TEXT,
          tool_input    TEXT,
          tool_output   TEXT,
          status        TEXT,
          error         TEXT,
          turn_id       TEXT,
          source_key    TEXT,
          at            INTEGER NOT NULL,
          UNIQUE(agent_id, source_key)
        );
        CREATE INDEX IF NOT EXISTS idx_cli_agent_messages_agent ON cli_agent_messages(agent_id, id);

        CREATE TABLE IF NOT EXISTS cli_agent_sync_state (
          agent_id        TEXT PRIMARY KEY REFERENCES cli_agents(id) ON DELETE CASCADE,
          harness_id      TEXT NOT NULL,
          transcript_path TEXT NOT NULL,
          byte_offset     INTEGER NOT NULL DEFAULT 0,
          line_count      INTEGER NOT NULL DEFAULT 0,
          last_turn_id    TEXT,
          updated_at      INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_cli_agent_sync_state_path ON cli_agent_sync_state(transcript_path);

        ALTER TABLE cli_agents ADD COLUMN message_count INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE cli_agents ADD COLUMN last_message_at INTEGER;
      `)
    },
  },
  {
    version: 3,
    description: 'Create queue_messages durable queue table and indexes',
    up({ db }) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS queue_messages (
          id            TEXT PRIMARY KEY,
          queue         TEXT NOT NULL,
          partition_key TEXT,
          payload       TEXT NOT NULL,
          dedupe_key    TEXT,
          mutex_key     TEXT,
          priority      INTEGER NOT NULL DEFAULT 0,
          available_at  INTEGER NOT NULL,
          state         TEXT NOT NULL CHECK (state IN ('queued', 'claimed', 'acked', 'dead')),
          attempts      INTEGER NOT NULL DEFAULT 0,
          max_attempts  INTEGER NOT NULL DEFAULT 5,
          lease_until   INTEGER,
          claimed_by    TEXT,
          last_error    TEXT,
          created_at    INTEGER NOT NULL,
          updated_at    INTEGER NOT NULL,
          acked_at      INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_queue_claim
          ON queue_messages(queue, state, available_at, priority, id);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_queue_dedupe_active
          ON queue_messages(queue, dedupe_key)
          WHERE dedupe_key IS NOT NULL AND state IN ('queued', 'claimed');
        CREATE UNIQUE INDEX IF NOT EXISTS idx_queue_mutex_claimed
          ON queue_messages(queue, mutex_key)
          WHERE mutex_key IS NOT NULL AND state = 'claimed';
        CREATE INDEX IF NOT EXISTS idx_queue_partition
          ON queue_messages(queue, partition_key, id);
      `)
    },
  },
  {
    version: 4,
    description: 'Create jobs background jobs table and indexes',
    up({ db }) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS jobs (
          id            TEXT PRIMARY KEY,
          kind          TEXT NOT NULL,
          payload       TEXT NOT NULL,
          unique_key    TEXT UNIQUE,
          scheduler_key TEXT,
          mutex_key     TEXT,
          state         TEXT NOT NULL CHECK (state IN ('queued', 'running', 'done', 'failed', 'cancelled')),
          priority      INTEGER NOT NULL DEFAULT 0,
          attempts      INTEGER NOT NULL DEFAULT 0,
          max_attempts  INTEGER NOT NULL DEFAULT 3,
          run_at        INTEGER NOT NULL,
          started_at    INTEGER,
          finished_at   INTEGER,
          last_error    TEXT,
          result        TEXT,
          lease_until   INTEGER,
          claimed_by    TEXT,
          created_at    INTEGER NOT NULL,
          updated_at    INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_jobs_claim
          ON jobs(state, run_at, priority);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_scheduler_queued
          ON jobs(scheduler_key)
          WHERE scheduler_key IS NOT NULL AND state = 'queued';
        CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_scheduler_running
          ON jobs(scheduler_key)
          WHERE scheduler_key IS NOT NULL AND state = 'running';
        CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_mutex_running
          ON jobs(mutex_key)
          WHERE mutex_key IS NOT NULL AND state = 'running';
      `)
    },
  },
  {
    version: 5,
    description: 'Create event_cursors table, event_streams pruned_through_seq column, and event bus indexes',
    up({ db }) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS event_cursors (
          subscriber_id TEXT NOT NULL,
          stream_id     TEXT NOT NULL,
          last_seq      INTEGER NOT NULL,
          updated_at    INTEGER NOT NULL,
          PRIMARY KEY (subscriber_id, stream_id)
        );
        ALTER TABLE event_streams ADD COLUMN pruned_through_seq INTEGER NOT NULL DEFAULT 0;
        CREATE INDEX IF NOT EXISTS idx_events_type_seq ON events(type, seq);
        CREATE INDEX IF NOT EXISTS idx_events_stream_at ON events(stream_id, at);
      `)
    },
  },
  {
    version: 6,
    description: 'Create durable workflows, revisions, actions, runs, and steps tables',
    up({ db }) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS workflows (
          id                TEXT PRIMARY KEY,
          name              TEXT NOT NULL,
          description       TEXT NOT NULL DEFAULT '',
          enabled           INTEGER NOT NULL DEFAULT 1,
          author_kind       TEXT NOT NULL CHECK (author_kind IN ('system', 'user', 'bot')),
          author_bot_id     TEXT,
          run_as_bot_id     TEXT,
          source_message_id INTEGER,
          current_revision  INTEGER NOT NULL DEFAULT 1,
          created_at        INTEGER NOT NULL,
          updated_at        INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_workflows_updated ON workflows(updated_at DESC);

        CREATE TABLE IF NOT EXISTS workflow_revisions (
          workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
          revision    INTEGER NOT NULL,
          code        TEXT NOT NULL,
          permissions TEXT NOT NULL DEFAULT '[]',
          created_at  INTEGER NOT NULL,
          PRIMARY KEY (workflow_id, revision)
        );

        CREATE TABLE IF NOT EXISTS workflow_actions (
          id            TEXT PRIMARY KEY,
          name          TEXT NOT NULL,
          description   TEXT NOT NULL DEFAULT '',
          icon          TEXT,
          placement     TEXT NOT NULL,
          workflow_id   TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
          enabled       INTEGER NOT NULL DEFAULT 1,
          sort_order    INTEGER NOT NULL DEFAULT 0,
          author_kind   TEXT NOT NULL CHECK (author_kind IN ('system', 'user', 'bot')),
          author_bot_id TEXT,
          created_at    INTEGER NOT NULL,
          updated_at    INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_workflow_actions_placement
          ON workflow_actions(placement, sort_order, created_at);

        CREATE TABLE IF NOT EXISTS workflow_runs (
          id                   TEXT PRIMARY KEY,
          workflow_id          TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
          revision             INTEGER NOT NULL,
          code_snapshot        TEXT NOT NULL,
          permissions_snapshot TEXT NOT NULL DEFAULT '[]',
          run_as_bot_id        TEXT,
          status               TEXT NOT NULL CHECK (status IN ('queued', 'running', 'waiting', 'paused', 'succeeded', 'failed', 'cancelled')),
          input                TEXT NOT NULL DEFAULT '{}',
          output               TEXT,
          error                TEXT,
          trigger              TEXT NOT NULL DEFAULT '{}',
          wait_state           TEXT,
          journal_meta         TEXT NOT NULL DEFAULT '{}',
          created_at           INTEGER NOT NULL,
          started_at           INTEGER,
          finished_at          INTEGER,
          updated_at           INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_workflow_runs_workflow
          ON workflow_runs(workflow_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_workflow_runs_status
          ON workflow_runs(status, updated_at DESC);

        CREATE TABLE IF NOT EXISTS workflow_steps (
          run_id       TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
          seq          INTEGER NOT NULL,
          name         TEXT NOT NULL,
          kind         TEXT NOT NULL CHECK (kind IN ('step', 'tool_call', 'wait')),
          status       TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'waiting', 'cancelled')),
          tool_name    TEXT,
          args_summary TEXT,
          result       TEXT,
          error        TEXT,
          attempts     INTEGER NOT NULL DEFAULT 1,
          started_at   INTEGER NOT NULL,
          finished_at  INTEGER,
          PRIMARY KEY (run_id, seq)
        );
        CREATE INDEX IF NOT EXISTS idx_workflow_steps_run
          ON workflow_steps(run_id, seq ASC);
      `)
    },
  },
  {
    version: 7,
    description: 'Add config_json, exit_code, and exit_reason columns to cli_agents',
    up({ db }) {
      db.exec(`
        ALTER TABLE cli_agents ADD COLUMN config_json TEXT;
        ALTER TABLE cli_agents ADD COLUMN exit_code INTEGER;
        ALTER TABLE cli_agents ADD COLUMN exit_reason TEXT;
        CREATE INDEX IF NOT EXISTS idx_cli_agents_harness ON cli_agents(harness_id);
        CREATE INDEX IF NOT EXISTS idx_cli_agents_activity
          ON cli_agents(last_message_at DESC, updated_at DESC, created_at DESC);
      `)
    },
  },
  {
    version: 8,
    description: 'Add parser_version column to cli_agent_sync_state for transcript parser upgrade backfills',
    up({ db }) {
      const columns = db.prepare('PRAGMA table_info(cli_agent_sync_state)').all()
      const hasParserVersion = columns.some((col) => String(col.name) === 'parser_version')
      if (!hasParserVersion) {
        db.exec('ALTER TABLE cli_agent_sync_state ADD COLUMN parser_version INTEGER;')
      }
    },
  },
  {
    version: 9,
    description: 'Add createdBy provenance columns and indexes to jobs table',
    up({ db }) {
      const columns = db.prepare('PRAGMA table_info(jobs)').all()
      const colNames = new Set(columns.map((col) => String(col.name)))
      if (!colNames.has('created_by_kind')) {
        db.exec(
          "ALTER TABLE jobs ADD COLUMN created_by_kind TEXT CHECK (created_by_kind IS NULL OR created_by_kind IN ('bot', 'user', 'system'));",
        )
      }
      if (!colNames.has('created_by_bot_id')) {
        db.exec('ALTER TABLE jobs ADD COLUMN created_by_bot_id TEXT;')
      }
      if (!colNames.has('created_by_name')) {
        db.exec('ALTER TABLE jobs ADD COLUMN created_by_name TEXT;')
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_jobs_created_by_kind
          ON jobs(created_by_kind);
        CREATE INDEX IF NOT EXISTS idx_jobs_created_by_bot
          ON jobs(created_by_bot_id)
          WHERE created_by_bot_id IS NOT NULL;
      `)
    },
  },
  {
    version: 10,
    description: 'Add workflows.owner_bot_id column, owner index, and backfill bot-authored workflows',
    up({ db }) {
      const columns = db.prepare('PRAGMA table_info(workflows)').all()
      const colNames = new Set(columns.map((col) => String(col.name)))
      if (!colNames.has('owner_bot_id')) {
        db.exec('ALTER TABLE workflows ADD COLUMN owner_bot_id TEXT;')
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_workflows_owner
          ON workflows(owner_bot_id, updated_at DESC);
      `)
      // Preserve system workflows (owner_bot_id = NULL) and legacy workspace user workflows (owner_bot_id = NULL),
      // while backfilling existing bot-authored workflows to be owned by and run as their authoring bot.
      db.exec(`
        UPDATE workflows
        SET owner_bot_id = author_bot_id,
            run_as_bot_id = author_bot_id
        WHERE author_kind = 'bot'
          AND author_bot_id IS NOT NULL
          AND TRIM(author_bot_id) != ''
          AND owner_bot_id IS NULL;
      `)
    },
  },
  {
    version: 11,
    description: 'Create push_devices table and indexes for profile-scoped Web Push device subscriptions',
    up({ db }) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS push_devices (
          id                TEXT PRIMARY KEY,
          session_id        TEXT NOT NULL,
          name              TEXT NOT NULL,
          user_agent        TEXT,
          browser           TEXT,
          os                TEXT,
          platform          TEXT,
          standalone        INTEGER NOT NULL DEFAULT 0,
          endpoint          TEXT NOT NULL UNIQUE,
          endpoint_hash     TEXT NOT NULL,
          p256dh            TEXT NOT NULL,
          auth              TEXT NOT NULL,
          subscription_json TEXT NOT NULL,
          enabled           INTEGER NOT NULL DEFAULT 1,
          revoked_at        INTEGER,
          created_at        INTEGER NOT NULL,
          last_seen_at      INTEGER NOT NULL,
          last_pushed_at    INTEGER,
          last_error        TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_push_devices_session
          ON push_devices(session_id)
          WHERE revoked_at IS NULL;
        CREATE INDEX IF NOT EXISTS idx_push_devices_active
          ON push_devices(enabled, revoked_at, last_seen_at DESC);
      `)
    },
  },
  {
    version: 12,
    description: 'Create cli_agent_watches table and indexes for durable one-shot CLI agent watches',
    up({ db }) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS cli_agent_watches (
          id                     TEXT PRIMARY KEY,
          bot_id                 TEXT NOT NULL,
          cli_agent_id           TEXT NOT NULL,
          until_condition        TEXT NOT NULL CHECK (until_condition IN ('turn_complete', 'waiting', 'ended', 'status_change')),
          status                 TEXT NOT NULL CHECK (status IN ('active', 'fired', 'cancelled', 'timed-out')),
          timeout_seconds        INTEGER NOT NULL,
          timeout_at             INTEGER NOT NULL,
          created_at             INTEGER NOT NULL,
          updated_at             INTEGER NOT NULL,
          fired_at               INTEGER,
          baseline_json          TEXT,
          last_observed_seq      INTEGER NOT NULL DEFAULT 0,
          last_observed_status   TEXT,
          last_observed_activity TEXT,
          fire_reason            TEXT
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_cli_agent_watches_active_pair
          ON cli_agent_watches(bot_id, cli_agent_id)
          WHERE status = 'active';
        CREATE INDEX IF NOT EXISTS idx_cli_agent_watches_active_agent
          ON cli_agent_watches(cli_agent_id)
          WHERE status = 'active';
        CREATE INDEX IF NOT EXISTS idx_cli_agent_watches_active_timeout
          ON cli_agent_watches(timeout_at)
          WHERE status = 'active';
        CREATE INDEX IF NOT EXISTS idx_cli_agent_watches_bot_updated
          ON cli_agent_watches(bot_id, updated_at DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_cli_agent_watches_terminal_prune
          ON cli_agent_watches(status, updated_at ASC)
          WHERE status != 'active';
      `)
    },
  },
  {
    version: 13,
    description: "Allow until_condition = 'attention' in cli_agent_watches",
    up({ db }) {
      db.exec(`
        CREATE TABLE cli_agent_watches_v13 (
          id                     TEXT PRIMARY KEY,
          bot_id                 TEXT NOT NULL,
          cli_agent_id           TEXT NOT NULL,
          until_condition        TEXT NOT NULL CHECK (until_condition IN ('attention', 'turn_complete', 'waiting', 'ended', 'status_change')),
          status                 TEXT NOT NULL CHECK (status IN ('active', 'fired', 'cancelled', 'timed-out')),
          timeout_seconds        INTEGER NOT NULL,
          timeout_at             INTEGER NOT NULL,
          created_at             INTEGER NOT NULL,
          updated_at             INTEGER NOT NULL,
          fired_at               INTEGER,
          baseline_json          TEXT,
          last_observed_seq      INTEGER NOT NULL DEFAULT 0,
          last_observed_status   TEXT,
          last_observed_activity TEXT,
          fire_reason            TEXT
        );
        INSERT INTO cli_agent_watches_v13 (
          id, bot_id, cli_agent_id, until_condition, status,
          timeout_seconds, timeout_at, created_at, updated_at, fired_at,
          baseline_json, last_observed_seq, last_observed_status, last_observed_activity, fire_reason
        )
        SELECT
          id, bot_id, cli_agent_id, until_condition, status,
          timeout_seconds, timeout_at, created_at, updated_at, fired_at,
          baseline_json, last_observed_seq, last_observed_status, last_observed_activity, fire_reason
        FROM cli_agent_watches;
        DROP TABLE cli_agent_watches;
        ALTER TABLE cli_agent_watches_v13 RENAME TO cli_agent_watches;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_cli_agent_watches_active_pair
          ON cli_agent_watches(bot_id, cli_agent_id)
          WHERE status = 'active';
        CREATE INDEX IF NOT EXISTS idx_cli_agent_watches_active_agent
          ON cli_agent_watches(cli_agent_id)
          WHERE status = 'active';
        CREATE INDEX IF NOT EXISTS idx_cli_agent_watches_active_timeout
          ON cli_agent_watches(timeout_at)
          WHERE status = 'active';
        CREATE INDEX IF NOT EXISTS idx_cli_agent_watches_bot_updated
          ON cli_agent_watches(bot_id, updated_at DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_cli_agent_watches_terminal_prune
          ON cli_agent_watches(status, updated_at ASC)
          WHERE status != 'active';
      `)
    },
  },
  {
    version: 14,
    description: 'Create cli_agent_templates, cli_agent_template_revisions, and bot_cli_agent_templates tables',
    up({ db }) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS cli_agent_templates (
          id                      TEXT PRIMARY KEY,
          name                    TEXT NOT NULL,
          normalized_name         TEXT NOT NULL,
          about                   TEXT NOT NULL DEFAULT '',
          harness_id              TEXT NOT NULL,
          model                   TEXT NOT NULL,
          reasoning_effort        TEXT,
          system_prompt_addition  TEXT,
          skill_ids_json          TEXT NOT NULL DEFAULT '[]',
          mcp_server_names_json   TEXT NOT NULL DEFAULT '[]',
          assign_to_all_bots      INTEGER NOT NULL DEFAULT 0 CHECK (assign_to_all_bots IN (0, 1)),
          current_revision        INTEGER NOT NULL DEFAULT 1,
          created_at              INTEGER NOT NULL,
          updated_at              INTEGER NOT NULL,
          deleted_at              INTEGER
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_cli_agent_templates_live_name
          ON cli_agent_templates(normalized_name)
          WHERE deleted_at IS NULL;
        CREATE INDEX IF NOT EXISTS idx_cli_agent_templates_live_updated
          ON cli_agent_templates(updated_at DESC, name ASC)
          WHERE deleted_at IS NULL;

        CREATE TABLE IF NOT EXISTS cli_agent_template_revisions (
          id                      TEXT PRIMARY KEY,
          template_id             TEXT NOT NULL REFERENCES cli_agent_templates(id),
          revision                INTEGER NOT NULL,
          name                    TEXT NOT NULL,
          about                   TEXT NOT NULL DEFAULT '',
          harness_id              TEXT NOT NULL,
          model                   TEXT NOT NULL,
          reasoning_effort        TEXT,
          system_prompt_addition  TEXT,
          skill_ids_json          TEXT NOT NULL DEFAULT '[]',
          mcp_server_names_json   TEXT NOT NULL DEFAULT '[]',
          effective_config_hash   TEXT NOT NULL,
          created_at              INTEGER NOT NULL,
          UNIQUE (template_id, revision)
        );
        CREATE INDEX IF NOT EXISTS idx_cli_agent_template_revisions_template
          ON cli_agent_template_revisions(template_id, revision DESC);

        CREATE TABLE IF NOT EXISTS bot_cli_agent_templates (
          bot_id       TEXT NOT NULL,
          template_id  TEXT NOT NULL REFERENCES cli_agent_templates(id) ON DELETE CASCADE,
          mode         TEXT NOT NULL CHECK (mode IN ('include', 'exclude')),
          created_at   INTEGER NOT NULL,
          updated_at   INTEGER NOT NULL,
          PRIMARY KEY (bot_id, template_id)
        );
        CREATE INDEX IF NOT EXISTS idx_bot_cli_agent_templates_template
          ON bot_cli_agent_templates(template_id, mode);
      `)
    },
  },
  {
    version: 15,
    description: 'Create app_notifications table and indexes for durable profile-wide notification history',
    up({ db }) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS app_notifications (
          id          TEXT PRIMARY KEY,
          kind        TEXT NOT NULL CHECK (kind IN (
                        'agent-complete',
                        'agent-chat-complete',
                        'bot-message',
                        'bot-notification',
                        'team-card-reminder',
                        'database'
                      )),
          category    TEXT NOT NULL,
          title       TEXT NOT NULL,
          body        TEXT NOT NULL DEFAULT '',
          context     TEXT,
          source_json TEXT NOT NULL,
          created_at  INTEGER NOT NULL,
          read        INTEGER NOT NULL DEFAULT 0 CHECK (read IN (0, 1))
        );
        CREATE INDEX IF NOT EXISTS idx_app_notifications_created
          ON app_notifications(created_at DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_app_notifications_read_created
          ON app_notifications(read, created_at DESC);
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

export interface CliAgentSyncState {
  agentId: string
  harnessId: string
  transcriptPath: string
  byteOffset: number
  lineCount: number
  lastTurnId: string | null
  parserVersion: number | null
  updatedAt: number
}

export type UpsertCliAgentSyncStateInput = Omit<CliAgentSyncState, 'parserVersion'> & {
  parserVersion?: number | null
}

export interface KnownTurnCompletions {
  sourceKeys: Set<string>
  legacyKeys: Set<string>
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

function nullableTrimmedString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

function nullableInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : null
}

function parseConfigJson(value: unknown): CliAgentLaunchConfig | null {
  if (typeof value !== 'string' || !value.trim()) return null
  try {
    return normalizeCliAgentLaunchConfig(JSON.parse(value))
  } catch {
    return null
  }
}

function validTurnStatus(value: unknown): CliAgentTurnStatus {
  return value === 'failed' || value === 'aborted' ? value : 'done'
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&')
}

function validMessageRole(value: unknown): CliAgentMessageRole {
  return value === 'user' || value === 'assistant' || value === 'tool' ? value : 'assistant'
}

function validMessageKind(value: unknown): CliAgentMessageKind {
  return value === 'text' || value === 'thinking' || value === 'tool_call' || value === 'tool_result' ? value : 'text'
}

function validMessageStatus(value: unknown): CliAgentMessageStatus | null {
  return value === 'done' || value === 'error' || value === 'aborted' || value === 'running' ? value : null
}

function stringifyToolPayload(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return ''
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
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
  const endedAt = nullableNumber(row.ended_at)
  const status: CliAgentStatus = endedAt !== null ? 'idle' : isCliAgentStatus(row.status) ? row.status : 'idle'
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
    config: parseConfigJson(row.config_json),
    exitCode: nullableNumber(row.exit_code),
    exitReason: nullableString(row.exit_reason),
    messageCount: Number(row.message_count ?? 0),
    lastMessageAt: nullableNumber(row.last_message_at),
    lastSeq: Number(row.last_seq),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    endedAt,
  }
}

function rowToCliAgentMessage(row: Record<string, unknown>): CliAgentMessageRecord {
  return {
    id: Number(row.id),
    agentId: String(row.agent_id),
    eventSeq: Number(row.event_seq),
    role: validMessageRole(row.role),
    kind: validMessageKind(row.kind),
    text: typeof row.text === 'string' ? row.text : '',
    toolName: nullableString(row.tool_name),
    toolCallId: nullableString(row.tool_call_id),
    toolInput: nullableString(row.tool_input),
    toolOutput: nullableString(row.tool_output),
    status: validMessageStatus(row.status),
    error: nullableString(row.error),
    turnId: nullableString(row.turn_id),
    sourceKey: nullableString(row.source_key),
    at: Number(row.at),
  }
}

function rowToSyncState(row: Record<string, unknown>): CliAgentSyncState {
  const rawVersion = row.parser_version
  const parsedVersion =
    rawVersion === null || rawVersion === undefined
      ? null
      : Number.isFinite(Number(rawVersion))
        ? Math.trunc(Number(rawVersion))
        : null
  return {
    agentId: String(row.agent_id),
    harnessId: String(row.harness_id),
    transcriptPath: String(row.transcript_path),
    byteOffset: Number(row.byte_offset ?? 0),
    lineCount: Number(row.line_count ?? 0),
    lastTurnId: nullableString(row.last_turn_id),
    parserVersion: parsedVersion,
    updatedAt: Number(row.updated_at),
  }
}

const MESSAGE_EVENT_SQL_LIST = `'agent_user_message', 'agent_assistant_message', 'agent_thinking', 'agent_tool_call', 'agent_tool_result'`

function projectMessageRow(
  db: SqliteDatabase,
  event: StoredEvent,
  row: {
    role: CliAgentMessageRole
    kind: CliAgentMessageKind
    text: string
    toolName: string | null
    toolCallId: string | null
    toolInput: string | null
    toolOutput: string | null
    status: CliAgentMessageStatus | null
    error: string | null
    turnId: string | null
    sourceKey: string | null
  },
): void {
  assertCliAgentRowExists(db, event.streamId, event.type)
  db.prepare(`
    INSERT OR IGNORE INTO cli_agent_messages (
      agent_id, event_seq, role, kind, text, tool_name, tool_call_id,
      tool_input, tool_output, status, error, turn_id, source_key, at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    event.streamId,
    event.seq,
    row.role,
    row.kind,
    row.text,
    row.toolName,
    row.toolCallId,
    row.toolInput,
    row.toolOutput,
    row.status,
    row.error,
    row.turnId,
    row.sourceKey,
    event.at,
  )
  db.prepare(`
    UPDATE cli_agents
    SET message_count = (SELECT COUNT(*) FROM cli_agent_messages WHERE agent_id = ?),
        last_message_at = (SELECT MAX(at) FROM cli_agent_messages WHERE agent_id = ?),
        updated_at = CASE WHEN ? > updated_at THEN ? ELSE updated_at END,
        last_seq = CASE WHEN ? > last_seq THEN ? ELSE last_seq END
    WHERE id = ?
  `).run(event.streamId, event.streamId, event.at, event.at, event.seq, event.seq, event.streamId)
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
        const normalizedConfig = normalizeCliAgentLaunchConfig(payload.config ?? payload.launchConfig)
        const configJson = normalizedConfig ? JSON.stringify(normalizedConfig) : null
        db.prepare(`
          INSERT INTO cli_agents (
            id, harness_id, repo_path, worktree_path, cwd, branch, task,
            session_name, harness_session_id, status, activity,
            config_json, exit_code, exit_reason,
            message_count, last_message_at,
            last_seq, created_at, updated_at, ended_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, NULL, ?, ?, ?, NULL)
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
            config_json = excluded.config_json,
            exit_code = NULL,
            exit_reason = NULL,
            message_count = 0,
            last_message_at = NULL,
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
          configJson,
          event.seq,
          event.at,
          event.at,
        )
        return
      }
      case 'agent_started': {
        assertCliAgentRowExists(db, event.streamId, event.type)
        db.prepare(
          "UPDATE cli_agents SET status = CASE WHEN ended_at IS NULL THEN 'working' ELSE 'idle' END, updated_at = ?, last_seq = ? WHERE id = ?",
        ).run(event.at, event.seq, event.streamId)
        return
      }
      case 'agent_resumed': {
        if (payload.status !== undefined && !isCliAgentStatus(payload.status)) {
          throw new Error(`Invalid agent_resumed status "${String(payload.status)}" for stream "${event.streamId}".`)
        }
        const current = assertCliAgentRowExists(db, event.streamId, event.type)
        const harnessId =
          typeof payload.harnessId === 'string' && payload.harnessId.trim()
            ? payload.harnessId.trim()
            : String(current.harness_id)
        const repoPath =
          typeof payload.repoPath === 'string' && payload.repoPath.trim()
            ? payload.repoPath
            : String(current.repo_path)
        const worktreePath =
          payload.worktreePath !== undefined ? nullableString(payload.worktreePath) : nullableString(current.worktree_path)
        const cwd =
          typeof payload.cwd === 'string' && payload.cwd.trim() ? payload.cwd : String(current.cwd)
        const branch = payload.branch !== undefined ? nullableString(payload.branch) : nullableString(current.branch)
        const task = payload.task !== undefined ? nullableString(payload.task) : nullableString(current.task)
        const sessionName =
          payload.sessionName !== undefined ? nullableString(payload.sessionName) : nullableString(current.session_name)
        const harnessSessionId =
          payload.harnessSessionId !== undefined
            ? nullableString(payload.harnessSessionId)
            : nullableString(current.harness_session_id)
        const status: CliAgentStatus = isCliAgentStatus(payload.status) ? payload.status : 'idle'
        const activity = payload.activity !== undefined ? nullableString(payload.activity) : null
        const hasConfig = payload.config !== undefined || payload.launchConfig !== undefined
        const configJson = hasConfig
          ? (() => {
              const normalized = normalizeCliAgentLaunchConfig(payload.config ?? payload.launchConfig)
              return normalized ? JSON.stringify(normalized) : null
            })()
          : nullableString(current.config_json)
        db.prepare(`
          UPDATE cli_agents
          SET harness_id = ?,
              repo_path = ?,
              worktree_path = ?,
              cwd = ?,
              branch = ?,
              task = ?,
              session_name = ?,
              harness_session_id = ?,
              status = ?,
              activity = ?,
              config_json = ?,
              exit_code = NULL,
              exit_reason = NULL,
              ended_at = NULL,
              updated_at = ?,
              last_seq = ?
          WHERE id = ?
        `).run(
          harnessId,
          repoPath,
          worktreePath,
          cwd,
          branch,
          task,
          sessionName,
          harnessSessionId,
          status,
          activity,
          configJson,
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
        db.prepare(
          "UPDATE cli_agents SET status = CASE WHEN ended_at IS NULL THEN ? ELSE 'idle' END, updated_at = ?, last_seq = ? WHERE id = ?",
        ).run(payload.status, event.at, event.seq, event.streamId)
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
        const exitCode = nullableInt(payload.exitCode)
        const exitReason = nullableTrimmedString(payload.reason)
        db.prepare(
          "UPDATE cli_agents SET status = 'idle', ended_at = ?, exit_code = ?, exit_reason = ?, updated_at = ?, last_seq = ? WHERE id = ?",
        ).run(event.at, exitCode, exitReason, event.at, event.seq, event.streamId)
        return
      }
      case 'agent_user_message': {
        projectMessageRow(db, event, {
          role: 'user',
          kind: 'text',
          text: typeof payload.text === 'string' ? payload.text : '',
          toolName: null,
          toolCallId: null,
          toolInput: null,
          toolOutput: null,
          status: 'done',
          error: null,
          turnId: nullableString(payload.turnId),
          sourceKey: nullableString(payload.sourceKey),
        })
        return
      }
      case 'agent_assistant_message': {
        projectMessageRow(db, event, {
          role: 'assistant',
          kind: 'text',
          text: typeof payload.text === 'string' ? payload.text : '',
          toolName: null,
          toolCallId: null,
          toolInput: null,
          toolOutput: null,
          status: payload.intermediate === true ? 'running' : 'done',
          error: null,
          turnId: nullableString(payload.turnId),
          sourceKey: nullableString(payload.sourceKey),
        })
        return
      }
      case 'agent_thinking': {
        projectMessageRow(db, event, {
          role: 'assistant',
          kind: 'thinking',
          text: typeof payload.text === 'string' ? payload.text : '',
          toolName: null,
          toolCallId: null,
          toolInput: null,
          toolOutput: null,
          status: 'done',
          error: null,
          turnId: nullableString(payload.turnId),
          sourceKey: nullableString(payload.sourceKey),
        })
        return
      }
      case 'agent_tool_call': {
        projectMessageRow(db, event, {
          role: 'assistant',
          kind: 'tool_call',
          text: '',
          toolName: nullableString(payload.toolName) ?? '',
          toolCallId: nullableString(payload.toolCallId),
          toolInput: stringifyToolPayload(payload.input),
          toolOutput: null,
          status: 'running',
          error: null,
          turnId: nullableString(payload.turnId),
          sourceKey: nullableString(payload.sourceKey),
        })
        return
      }
      case 'agent_tool_result': {
        const isError = Boolean(payload.isError)
        const output = stringifyToolPayload(payload.output)
        const status = validMessageStatus(payload.status) ?? (isError ? 'error' : 'done')
        const error = nullableString(payload.error) ?? (isError && output ? output : null)
        projectMessageRow(db, event, {
          role: 'tool',
          kind: 'tool_result',
          text: '',
          toolName: nullableString(payload.toolName),
          toolCallId: nullableString(payload.toolCallId),
          toolInput: null,
          toolOutput: output,
          status,
          error,
          turnId: nullableString(payload.turnId),
          sourceKey: nullableString(payload.sourceKey),
        })
        return
      }
      case 'agent_turn_completed': {
        assertCliAgentRowExists(db, event.streamId, event.type)
        db.prepare('UPDATE cli_agents SET updated_at = ?, last_seq = ? WHERE id = ?').run(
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
    if (!row) return 0
    const agentLastSeq = Number(row.last_seq)
    const missingMsg = db
      .prepare(`
        SELECT MIN(e.seq) AS min_seq
        FROM events e
        WHERE e.stream_id = ?
          AND e.type IN (${MESSAGE_EVENT_SQL_LIST})
          AND NOT EXISTS (
            SELECT 1 FROM cli_agent_messages m
            WHERE m.agent_id = e.stream_id
              AND (m.event_seq = e.seq OR (json_extract(e.payload, '$.sourceKey') IS NOT NULL AND m.source_key = json_extract(e.payload, '$.sourceKey')))
          )
      `)
      .get(streamId)
    if (missingMsg?.min_seq !== null && missingMsg?.min_seq !== undefined) {
      return Math.min(agentLastSeq, Math.max(0, Number(missingMsg.min_seq) - 1))
    }
    return agentLastSeq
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
    const missingMessagesRow = db
      .prepare(`
        SELECT MIN(e.seq) AS min_seq
        FROM events e
        JOIN event_streams s ON s.stream_id = e.stream_id
        WHERE s.kind = ?
          AND e.type IN (${MESSAGE_EVENT_SQL_LIST})
          AND NOT EXISTS (
            SELECT 1 FROM cli_agent_messages m
            WHERE m.agent_id = e.stream_id
              AND (m.event_seq = e.seq OR (json_extract(e.payload, '$.sourceKey') IS NOT NULL AND m.source_key = json_extract(e.payload, '$.sourceKey')))
          )
      `)
      .get(CLI_AGENT_STREAM_KIND)

    const candidates: number[] = []
    if (missingRow?.min_seq !== null && missingRow?.min_seq !== undefined) {
      candidates.push(Math.max(0, Number(missingRow.min_seq) - 1))
    }
    if (laggingRow?.min_last_seq !== null && laggingRow?.min_last_seq !== undefined) {
      candidates.push(Math.max(0, Number(laggingRow.min_last_seq)))
    }
    if (missingMessagesRow?.min_seq !== null && missingMessagesRow?.min_seq !== undefined) {
      candidates.push(Math.max(0, Number(missingMessagesRow.min_seq) - 1))
    }
    if (candidates.length === 0) return null
    return Math.min(...candidates)
  },
}

export interface OpengitDb {
  readonly filePath: string
  /** Underlying SQLite connection shared by co-located `opengit.sqlite` services. */
  readonly rawDb: SqliteDatabase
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
  rebuildCliAgentProjections(): { replayed: number }
  getCliAgent(id: string): CliAgentRecord | null
  findCliAgentsByHarnessSession(harnessId: string, harnessSessionId: string): CliAgentRecord[]
  listCliAgents(filter?: CliAgentListFilter): CliAgentRecord[]
  getCliAgentsSnapshot(filter?: CliAgentListFilter): { watermark: number; agents: CliAgentRecord[] }
  listCliAgentMessages(agentId: string, options?: CliAgentMessagesOptions): CliAgentMessagesPage
  getCliAgentMessage(agentId: string, messageId: number): CliAgentMessageRecord | null
  getKnownSourceKeys(agentId: string, options?: { harnessSessionId?: string | null; transcriptPath?: string | null }): Set<string>
  getKnownTurnCompletions(
    agentId: string,
    options?: { harnessSessionId?: string | null; transcriptPath?: string | null },
  ): KnownTurnCompletions
  getInitialTaskMessage(
    agentId: string,
    options?: { harnessSessionId?: string | null; transcriptPath?: string | null },
  ): { initialTask: CliAgentMessageRecord | null; hasOtherUserMessages: boolean; fromEarlierAgent: boolean }
  hasEarlierAgentForSession(harnessSessionId: string, excludeAgentId?: string): boolean
  getSyncState(agentId: string): CliAgentSyncState | null
  upsertSyncState(state: UpsertCliAgentSyncStateInput): void
  listSyncStates(): CliAgentSyncState[]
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
  const stmtFindByHarnessSession = db.prepare(`
    SELECT * FROM cli_agents
    WHERE harness_id = ? AND harness_session_id = ?
    ORDER BY
      CASE WHEN ended_at IS NOT NULL THEN 0 ELSE 1 END ASC,
      COALESCE(ended_at, updated_at, created_at) DESC,
      updated_at DESC,
      created_at DESC,
      id DESC
  `)
  const stmtGetCliAgentMessage = db.prepare('SELECT * FROM cli_agent_messages WHERE agent_id = ? AND id = ?')
  const stmtGetSyncState = db.prepare('SELECT * FROM cli_agent_sync_state WHERE agent_id = ?')
  const stmtListSyncStates = db.prepare('SELECT * FROM cli_agent_sync_state ORDER BY updated_at DESC')
  const stmtUpsertSyncState = db.prepare(`
    INSERT INTO cli_agent_sync_state (
      agent_id, harness_id, transcript_path, byte_offset, line_count, last_turn_id, parser_version, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(agent_id) DO UPDATE SET
      harness_id = excluded.harness_id,
      transcript_path = excluded.transcript_path,
      byte_offset = excluded.byte_offset,
      line_count = excluded.line_count,
      last_turn_id = excluded.last_turn_id,
      parser_version = excluded.parser_version,
      updated_at = excluded.updated_at
  `)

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
    if (filter.worktreePath !== undefined) {
      conditions.push('(worktree_path = ? OR (worktree_path IS NULL AND cwd = ?))')
      params.push(filter.worktreePath, filter.worktreePath)
    }
    if (filter.harnessId !== undefined) {
      conditions.push('harness_id = ?')
      params.push(filter.harnessId)
    }
    if (filter.status !== undefined) {
      if (filter.status === 'working') {
        conditions.push("ended_at IS NULL AND status = 'working'")
      } else {
        conditions.push("(ended_at IS NOT NULL OR status = 'idle')")
      }
    }
    if (filter.liveOnly) {
      conditions.push('ended_at IS NULL')
    }
    if (filter.lifecycle !== undefined && filter.lifecycle !== 'all') {
      if (filter.lifecycle === 'ended') {
        conditions.push('ended_at IS NOT NULL')
      } else {
        conditions.push('ended_at IS NULL AND status = ?')
        params.push(filter.lifecycle)
      }
    }
    const tsExpr =
      filter.dateField === 'createdAt' ? 'created_at' : 'COALESCE(last_message_at, updated_at, created_at)'
    if (filter.fromAt !== undefined && Number.isFinite(filter.fromAt)) {
      conditions.push(`${tsExpr} >= ?`)
      params.push(Math.floor(filter.fromAt))
    }
    if (filter.toAt !== undefined && Number.isFinite(filter.toAt)) {
      conditions.push(`${tsExpr} <= ?`)
      params.push(Math.floor(filter.toAt))
    }
    const trimmedQuery = filter.query?.trim().toLowerCase() ?? ''
    if (trimmedQuery) {
      const pattern = `%${escapeLikePattern(trimmedQuery)}%`
      const searchClauses = [
        "LOWER(COALESCE(session_name, '')) LIKE ? ESCAPE '\\'",
        "LOWER(COALESCE(task, '')) LIKE ? ESCAPE '\\'",
        "LOWER(COALESCE(branch, '')) LIKE ? ESCAPE '\\'",
        "LOWER(repo_path) LIKE ? ESCAPE '\\'",
        "LOWER(COALESCE(worktree_path, '')) LIKE ? ESCAPE '\\'",
        "LOWER(cwd) LIKE ? ESCAPE '\\'",
        "LOWER(harness_id) LIKE ? ESCAPE '\\'",
        "LOWER(COALESCE(harness_session_id, '')) LIKE ? ESCAPE '\\'",
        "LOWER(COALESCE(json_extract(config_json, '$.agentName'), '')) LIKE ? ESCAPE '\\'",
      ]
      for (let i = 0; i < searchClauses.length; i++) params.push(pattern)
      const matchingKnownIds = AGENTS.filter((agent) => agent.name.toLowerCase().includes(trimmedQuery)).map(
        (agent) => agent.id,
      )
      if (matchingKnownIds.length > 0) {
        searchClauses.push(`harness_id IN (${matchingKnownIds.map(() => '?').join(', ')})`)
        params.push(...matchingKnownIds)
      }
      conditions.push(`(${searchClauses.join(' OR ')})`)
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    return db
      .prepare(
        `SELECT * FROM cli_agents ${where} ORDER BY COALESCE(last_message_at, updated_at, created_at) DESC, updated_at DESC, created_at DESC, id DESC`,
      )
      .all(...params)
      .map(rowToCliAgent)
  }

  return {
    filePath,
    rawDb: db,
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
    rebuildCliAgentProjections() {
      return withTransaction(
        db,
        () => {
          const savedSyncStates = stmtListSyncStates.all().map(rowToSyncState)
          db.exec('DELETE FROM cli_agent_messages; DELETE FROM cli_agents;')
          const events = queryEventsAfter(0, { kind: CLI_AGENT_STREAM_KIND })
          let replayed = 0
          for (const event of events) {
            cliAgentProjector.apply(db, event)
            replayed++
          }
          for (const state of savedSyncStates) {
            if (stmtGetCliAgent.get(state.agentId)) {
              stmtUpsertSyncState.run(
                state.agentId,
                state.harnessId,
                state.transcriptPath,
                state.byteOffset,
                state.lineCount,
                state.lastTurnId,
                state.parserVersion,
                state.updatedAt,
              )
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
    findCliAgentsByHarnessSession(harnessId, harnessSessionId) {
      const cleanHarness = harnessId.trim()
      const cleanSession = harnessSessionId.trim()
      if (!cleanHarness || !cleanSession) return []
      return stmtFindByHarnessSession.all(cleanHarness, cleanSession).map(rowToCliAgent)
    },
    listCliAgents: queryCliAgents,
    getCliAgentsSnapshot(filter) {
      return withTransaction(db, () => ({
        watermark: readGlobalWatermark(),
        agents: queryCliAgents(filter),
      }))
    },
    listCliAgentMessages(agentId, queryOptions = {}) {
      const hasAfterId = queryOptions.afterId !== undefined && Number.isFinite(queryOptions.afterId)
      const safeAfterId = hasAfterId ? Math.max(0, Math.floor(queryOptions.afterId!)) : null
      const hasBeforeId = queryOptions.beforeId !== undefined && Number.isFinite(queryOptions.beforeId)
      const safeBeforeId = hasBeforeId ? Math.max(0, Math.floor(queryOptions.beforeId!)) : null
      const order: 'asc' | 'desc' = queryOptions.order === 'desc' ? 'desc' : 'asc'
      const hasLimit =
        queryOptions.limit !== undefined && Number.isFinite(queryOptions.limit) && queryOptions.limit > 0
      const limit = hasLimit ? Math.floor(queryOptions.limit!) : null

      const conditions = ['agent_id = ?']
      const params: unknown[] = [agentId]
      if (safeAfterId !== null) {
        conditions.push('id > ?')
        params.push(safeAfterId)
      }
      if (safeBeforeId !== null) {
        conditions.push('id < ?')
        params.push(safeBeforeId)
      }
      // When paging backward with `beforeId` and ascending output, fetch the `limit` rows immediately
      // preceding `beforeId` (DESC) and reverse them back to chronological ascending order.
      const fetchDesc = order === 'desc' || safeBeforeId !== null
      const sqlOrder = fetchDesc ? 'DESC' : 'ASC'
      const limitSql = limit !== null ? 'LIMIT ?' : ''
      if (limit !== null) params.push(limit + 1)

      const rows = db
        .prepare(`
          SELECT * FROM cli_agent_messages
          WHERE ${conditions.join(' AND ')}
          ORDER BY id ${sqlOrder}
          ${limitSql}
        `)
        .all(...params)

      const hasMore = limit !== null && rows.length > limit
      const sliced = hasMore ? rows.slice(0, limit!) : rows
      if (fetchDesc && order === 'asc') sliced.reverse()

      const messages = sliced.map(rowToCliAgentMessage)
      const nextAfterId =
        messages.length === 0
          ? null
          : order === 'desc'
            ? messages[0].id
            : messages[messages.length - 1].id
      const nextBeforeId =
        messages.length === 0
          ? null
          : order === 'desc'
            ? messages[messages.length - 1].id
            : messages[0].id

      const turnCompletions: CliAgentTurnCompletionRecord[] = db
        .prepare(`
          SELECT seq, payload, at
          FROM events
          WHERE stream_id = ? AND type = 'agent_turn_completed'
          ORDER BY seq ASC
        `)
        .all(agentId)
        .map((row) => {
          let payload: Record<string, unknown> = {}
          if (typeof row.payload === 'string' && row.payload.trim()) {
            try {
              const parsed = JSON.parse(row.payload) as unknown
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                payload = parsed as Record<string, unknown>
              }
            } catch {
              payload = {}
            }
          }
          return {
            eventSeq: Number(row.seq),
            turnId: nullableString(payload.turnId),
            status: validTurnStatus(payload.status),
            error: nullableTrimmedString(payload.error),
            at: Number(row.at),
          }
        })

      return { messages, hasMore, nextAfterId, nextBeforeId, turnCompletions }
    },
    getCliAgentMessage(agentId, messageId) {
      if (!Number.isInteger(messageId) || messageId < 1) return null
      const row = stmtGetCliAgentMessage.get(agentId, messageId)
      return row ? rowToCliAgentMessage(row) : null
    },
    getKnownSourceKeys(agentId, keyOptions = {}) {
      const sessionId = keyOptions.harnessSessionId?.trim() || null
      const transcriptPath = keyOptions.transcriptPath?.trim() || null
      const rows = db
        .prepare(`
          SELECT DISTINCT m.source_key AS source_key
          FROM cli_agent_messages m
          WHERE m.source_key IS NOT NULL
            AND (
              m.agent_id = ?
              OR (? IS NOT NULL AND m.agent_id IN (
                SELECT id FROM cli_agents WHERE harness_session_id = ? AND id != ?
              ))
              OR (? IS NOT NULL AND m.agent_id IN (
                SELECT agent_id FROM cli_agent_sync_state WHERE transcript_path = ? AND agent_id != ?
              ))
            )
        `)
        .all(agentId, sessionId, sessionId, agentId, transcriptPath, transcriptPath, agentId)
      const keys = new Set<string>()
      for (const row of rows) {
        if (typeof row.source_key === 'string') keys.add(row.source_key)
      }
      return keys
    },
    getKnownTurnCompletions(agentId, keyOptions = {}) {
      const sessionId = keyOptions.harnessSessionId?.trim() || null
      const transcriptPath = keyOptions.transcriptPath?.trim() || null
      const rows = db
        .prepare(`
          SELECT e.payload AS payload, e.at AS at
          FROM events e
          WHERE e.type = 'agent_turn_completed'
            AND (
              e.stream_id = ?
              OR (? IS NOT NULL AND e.stream_id IN (
                SELECT id FROM cli_agents WHERE harness_session_id = ? AND id != ?
              ))
              OR (? IS NOT NULL AND e.stream_id IN (
                SELECT agent_id FROM cli_agent_sync_state WHERE transcript_path = ? AND agent_id != ?
              ))
            )
        `)
        .all(agentId, sessionId, sessionId, agentId, transcriptPath, transcriptPath, agentId)
      const sourceKeys = new Set<string>()
      const legacyKeys = new Set<string>()
      for (const row of rows) {
        let payload: Record<string, unknown> = {}
        if (typeof row.payload === 'string' && row.payload.trim()) {
          try {
            const parsed = JSON.parse(row.payload) as unknown
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              payload = parsed as Record<string, unknown>
            }
          } catch {
            continue
          }
        }
        const sourceKey = nullableTrimmedString(payload.sourceKey)
        if (sourceKey) {
          sourceKeys.add(sourceKey)
          continue
        }
        const turnId = nullableString(payload.turnId)
        const status = validTurnStatus(payload.status)
        const error = nullableTrimmedString(payload.error) ?? ''
        const at = Number(row.at)
        if (turnId) {
          legacyKeys.add(`turn:${turnId}|${status}|${error}`)
        } else {
          legacyKeys.add(`at:${at}|${status}|${error}`)
        }
      }
      return { sourceKeys, legacyKeys }
    },
    getInitialTaskMessage(agentId, taskOptions = {}) {
      const ownInitialRow = db
        .prepare("SELECT * FROM cli_agent_messages WHERE agent_id = ? AND source_key = 'initial-task' LIMIT 1")
        .get(agentId)
      const otherRow = db
        .prepare(
          "SELECT 1 AS found FROM cli_agent_messages WHERE agent_id = ? AND role = 'user' AND (source_key IS NULL OR source_key != 'initial-task') LIMIT 1",
        )
        .get(agentId)
      if (ownInitialRow) {
        return {
          initialTask: rowToCliAgentMessage(ownInitialRow),
          hasOtherUserMessages: Boolean(otherRow?.found),
          fromEarlierAgent: false,
        }
      }
      const sessionId = taskOptions.harnessSessionId?.trim() || null
      const transcriptPath = taskOptions.transcriptPath?.trim() || null
      if (sessionId || transcriptPath) {
        const earlierInitialRow = db
          .prepare(`
            SELECT m.*
            FROM cli_agent_messages m
            WHERE m.source_key = 'initial-task'
              AND (
                (? IS NOT NULL AND m.agent_id IN (
                  SELECT id FROM cli_agents WHERE harness_session_id = ? AND id != ?
                ))
                OR (? IS NOT NULL AND m.agent_id IN (
                  SELECT agent_id FROM cli_agent_sync_state WHERE transcript_path = ? AND agent_id != ?
                ))
              )
            ORDER BY m.id ASC
            LIMIT 1
          `)
          .get(sessionId, sessionId, agentId, transcriptPath, transcriptPath, agentId)
        if (earlierInitialRow) {
          return {
            initialTask: rowToCliAgentMessage(earlierInitialRow),
            hasOtherUserMessages: Boolean(otherRow?.found),
            fromEarlierAgent: true,
          }
        }
      }
      return {
        initialTask: null,
        hasOtherUserMessages: Boolean(otherRow?.found),
        fromEarlierAgent: false,
      }
    },
    hasEarlierAgentForSession(harnessSessionId, excludeAgentId) {
      const trimmed = harnessSessionId.trim()
      if (!trimmed) return false
      const row = excludeAgentId
        ? db.prepare('SELECT 1 AS found FROM cli_agents WHERE harness_session_id = ? AND id != ? LIMIT 1').get(trimmed, excludeAgentId)
        : db.prepare('SELECT 1 AS found FROM cli_agents WHERE harness_session_id = ? LIMIT 1').get(trimmed)
      return Boolean(row?.found)
    },
    getSyncState(agentId) {
      const row = stmtGetSyncState.get(agentId)
      return row ? rowToSyncState(row) : null
    },
    upsertSyncState(state) {
      const parserVersion =
        state.parserVersion === null || state.parserVersion === undefined
          ? null
          : Number.isFinite(state.parserVersion)
            ? Math.trunc(state.parserVersion)
            : null
      stmtUpsertSyncState.run(
        state.agentId,
        state.harnessId,
        state.transcriptPath,
        state.byteOffset,
        state.lineCount,
        state.lastTurnId,
        parserVersion,
        state.updatedAt,
      )
    },
    listSyncStates() {
      return stmtListSyncStates.all().map(rowToSyncState)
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

export interface SharedOpengitDb {
  /** Open (if not already open) and return the managed `OpengitDb` handle, or `null` when degraded or closed. */
  open(): OpengitDb | null
  /** Return the current handle (opening lazily if needed), or `null` when degraded or closed. */
  get(): OpengitDb | null
  /** Return the underlying `SqliteDatabase` (opening lazily if needed), or `null` when degraded or closed. */
  getRawDb(): SqliteDatabase | null
  /** Return the latched degraded state if `opengit.sqlite` failed to open/migrate. */
  getDegraded(): ManagedDatabaseDegradedState | null
  /** Whether the shared handle has been closed. */
  isClosed(): boolean
  /** Close the shared `opengit.sqlite` connection cleanly. */
  close(): void
}

export interface CreateSharedOpengitDbOptions {
  /** Function returning the full path to `opengit.sqlite` (e.g. `path.join(activeProfileDataDir(), 'opengit.sqlite')`). */
  filePath: () => string
  backup?: OpenManagedDatabaseOptions<OpengitDb>['backup']
  afterMigrate?: OpenManagedDatabaseOptions<OpengitDb>['afterMigrate']
  onAlert?: OpenManagedDatabaseOptions<OpengitDb>['onAlert']
  log?: OpenManagedDatabaseOptions<OpengitDb>['log']
  now?: () => number
}

/**
 * Create a single shared, managed `opengit.sqlite` lifecycle holder so multiple
 * main-process services (queues, CLI agents, future events/jobs/workflows) share
 * one connection, one migration pass, and one degraded-mode latch.
 */
export function createSharedOpengitDb(options: CreateSharedOpengitDbOptions): SharedOpengitDb {
  const now = options.now ?? Date.now
  const log = options.log ?? (() => undefined)
  let handle: OpengitDb | null = null
  let degraded: ManagedDatabaseDegradedState | null = null
  let closed = false

  function ensureOpen(): OpengitDb | null {
    if (closed) return null
    if (handle) return handle
    if (degraded) return null

    const managed = openManagedDatabase<OpengitDb>(options.filePath(), {
      name: 'opengit',
      migrations: OPENGIT_MIGRATIONS,
      maxKnownVersion: OPENGIT_SCHEMA_VERSION,
      createHandle: (conn, fp) => createOpengitDbHandle(conn, fp, { now }),
      backup: options.backup ?? { mode: 'destructive-only' },
      now,
      log,
      afterMigrate: options.afterMigrate,
      onAlert: options.onAlert,
    })

    if (!managed.ok) {
      degraded = managed.degraded
      return null
    }

    handle = managed.value
    try {
      const recovered = handle.recoverProjections()
      if (recovered.replayed > 0) {
        log(`recovered opengit.sqlite projections from event log (replayed=${recovered.replayed})`)
      }
    } catch (error) {
      log(`failed to replay lagging opengit.sqlite projections: ${error instanceof Error ? error.message : String(error)}`)
    }
    return handle
  }

  return {
    open: ensureOpen,
    get: ensureOpen,
    getRawDb() {
      return ensureOpen()?.rawDb ?? null
    },
    getDegraded() {
      return degraded
    },
    isClosed() {
      return closed
    },
    close() {
      closed = true
      if (handle) {
        try {
          handle.close()
        } catch {
          // Ignore close failures during shutdown.
        }
        handle = null
      }
    },
  }
}
