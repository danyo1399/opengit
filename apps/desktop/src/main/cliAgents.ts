/**
 * Single-writer main-process service for `opengit.sqlite`, its generic event
 * stream spine, and the `cli_agents` lifecycle registry.
 *
 * All writes commit through `OpengitDb.appendEvents` inside a single
 * `BEGIN IMMEDIATE` transaction and broadcast `{ fromSeq, events }` over IPC
 * only after the transaction commits.
 */
import path from 'node:path'
import { findAgentByName } from '../shared/agents'
import type { AgentStatus } from '../shared/agentStatus'
import type { CliAgentsApi, EventStreamApi } from '../shared/api'
import {
  CLI_AGENT_STREAM_KIND,
  cliAgentStatusFromHookActivity,
  type AgentCreatedPayload,
  type AgentMetadataUpdatedPayload,
  type CliAgentListFilter,
  type CliAgentRecord,
  type CliAgentStatus,
  type EventBatch,
  type OpengitDatabaseDegradedInfo,
} from '../shared/cliAgents'
import type { DatabaseAlert } from '../shared/notifications'
import { generateUuidV7 } from '../shared/uuid'
import { recordActivity } from './activity'
import { recordDatabaseAlert } from './db/alerts'
import {
  OPENGIT_MIGRATIONS,
  OPENGIT_SCHEMA_VERSION,
  createOpengitDbHandle,
  type AppendEventInput,
  type OpengitDb,
} from './db/opengitDb'
import {
  openManagedDatabase,
  type ManagedDatabaseDegradedState,
  type OpenManagedDatabaseOptions,
} from './db/recovery'
import { logger } from './log'
import { broadcast } from './rpc'

const log = logger('cli-agents')

export interface TerminalContext {
  cwd: string
  repoPath: string
  worktreePath: string | null
  branch: string | null
}

export interface CreateCliAgentTerminalInput extends TerminalContext {
  harnessId: string
  task?: string | null
  sessionName?: string | null
  harnessSessionId?: string | null
  initialStatus?: CliAgentStatus
}

export interface HookNoteInput {
  status?: AgentStatus
  agentName?: string
  sessionId?: string
  prompt?: string
  reason?: string
}

export interface CliAgentTerminalHooks {
  registerTerminalContext(terminalId: string, ctx: TerminalContext): void
  createFromTerminal(terminalId: string, input: CreateCliAgentTerminalInput): CliAgentRecord | null
  handleTerminalClosed(terminalId: string, exitCode?: number | null): void
}

export interface CreateCliAgentsServiceOptions {
  /** Active profile data directory holding `opengit.sqlite`. */
  dataDir: () => string
  /** Broadcaster override for unit tests outside Electron. */
  emitEvent?: (event: 'events:batch', payload: EventBatch) => void
  /** Pre-migration backup options for `opengit.sqlite`. */
  dbBackup?: OpenManagedDatabaseOptions<OpengitDb>['backup']
  /** Optional hook notified when `opengit.sqlite` emits a migration/recovery/degraded alert. */
  onDatabaseAlert?: (alert: DatabaseAlert) => void
  /** Injectable clock (epoch ms) for deterministic tests. */
  now?: () => number
}

export interface CliAgentsService {
  open(): void
  eventsApi: EventStreamApi
  cliAgentsApi: CliAgentsApi
  terminalHooks: CliAgentTerminalHooks
  handleHookNote(terminalId: string, note: HookNoteInput): string | undefined
  shutdown(): void
}

function degradedInfoOf(state: ManagedDatabaseDegradedState): OpengitDatabaseDegradedInfo {
  return {
    reason: state.reason,
    message: state.message,
    ...(state.currentVersion !== undefined ? { currentVersion: state.currentVersion } : {}),
    ...(state.maxKnownVersion !== undefined ? { maxKnownVersion: state.maxKnownVersion } : {}),
    ...(state.quarantinePath !== undefined ? { quarantinePath: state.quarantinePath } : {}),
  }
}

function degradedErrorMessage(state: ManagedDatabaseDegradedState): string {
  return `opengit database is unavailable (degraded mode, writes disabled): ${state.message}`
}

function normalizeOptionalText(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

function buildMetadataDiff(
  current: CliAgentRecord,
  patch: AgentMetadataUpdatedPayload,
): AgentMetadataUpdatedPayload | null {
  const diff: AgentMetadataUpdatedPayload = {}
  let changed = false

  if (patch.harnessId !== undefined && patch.harnessId.trim() && patch.harnessId !== current.harnessId) {
    diff.harnessId = patch.harnessId.trim()
    changed = true
  }
  if (patch.worktreePath !== undefined) {
    const next = normalizeOptionalText(patch.worktreePath)
    if (next !== current.worktreePath) {
      diff.worktreePath = next
      changed = true
    }
  }
  if (patch.branch !== undefined) {
    const next = normalizeOptionalText(patch.branch)
    if (next !== current.branch) {
      diff.branch = next
      changed = true
    }
  }
  if (patch.task !== undefined) {
    const next = normalizeOptionalText(patch.task)
    if (next !== current.task) {
      diff.task = next
      changed = true
    }
  }
  if (patch.sessionName !== undefined) {
    const next = normalizeOptionalText(patch.sessionName)
    if (next !== current.sessionName) {
      diff.sessionName = next
      changed = true
    }
  }
  if (patch.harnessSessionId !== undefined) {
    const next = normalizeOptionalText(patch.harnessSessionId)
    if (next !== current.harnessSessionId) {
      diff.harnessSessionId = next
      changed = true
    }
  }

  return changed ? diff : null
}

/**
 * Create the single-writer CLI agents & event stream service bound to
 * `<dataDir()>/opengit.sqlite`.
 */
export function createCliAgentsService(options: CreateCliAgentsServiceOptions): CliAgentsService {
  const now = options.now ?? Date.now
  const emitEvent = options.emitEvent ?? broadcast

  let db: OpengitDb | null = null
  let degradedState: ManagedDatabaseDegradedState | null = null
  let closed = false

  const terminalToAgentId = new Map<string, string>()
  const terminalContexts = new Map<string, TerminalContext>()

  function tryEnsureDb(): OpengitDb | null {
    if (closed) return null
    if (db) return db
    if (degradedState) return null

    const dbPath = path.join(options.dataDir(), 'opengit.sqlite')
    const managed = openManagedDatabase<OpengitDb>(dbPath, {
      name: 'opengit',
      migrations: OPENGIT_MIGRATIONS,
      maxKnownVersion: OPENGIT_SCHEMA_VERSION,
      createHandle: (conn, fp) => createOpengitDbHandle(conn, fp, { now }),
      backup: options.dbBackup ?? { mode: 'destructive-only' },
      now,
      log: (message) => log.info(message),
      afterMigrate: (from, to) => {
        recordActivity({
          scope: 'application',
          repoPath: null,
          at: now(),
          label: 'Database migration',
          detail: `opengit v${from} → v${to}`,
          durationMs: 0,
          ok: true,
          error: '',
        })
      },
      onAlert: (alert) => {
        recordDatabaseAlert(alert)
        options.onDatabaseAlert?.(alert)
      },
    })

    if (!managed.ok) {
      degradedState = managed.degraded
      log.error('opengit database entered degraded mode', {
        reason: managed.degraded.reason,
        message: managed.degraded.message,
        quarantinePath: managed.degraded.quarantinePath,
      })
      return null
    }

    db = managed.value
    try {
      const recovered = db.recoverProjections()
      if (recovered.replayed > 0) {
        log.info('recovered opengit.sqlite projections from event log', { replayed: recovered.replayed })
      }
    } catch (error) {
      log.warn('failed to replay lagging opengit.sqlite projections', { error })
    }
    return db
  }

  function ensureDbForWrite(): OpengitDb {
    if (closed) throw new Error('CLI agents service has shut down.')
    const store = tryEnsureDb()
    if (!store) {
      throw new Error(degradedErrorMessage(degradedState!))
    }
    return store
  }

  function commitAndBroadcast(store: OpengitDb, streamId: string, events: readonly AppendEventInput[], createdAt?: number): void {
    if (events.length === 0) return
    const batch = store.appendEvents({
      streamId,
      kind: CLI_AGENT_STREAM_KIND,
      events,
      createdAt,
    })
    if (batch.events.length > 0) {
      emitEvent('events:batch', batch)
    }
  }

  function registerTerminalContext(terminalId: string, ctx: TerminalContext): void {
    terminalContexts.set(terminalId, ctx)
  }

  function createFromTerminal(terminalId: string, input: CreateCliAgentTerminalInput): CliAgentRecord | null {
    registerTerminalContext(terminalId, {
      cwd: input.cwd,
      repoPath: input.repoPath,
      worktreePath: input.worktreePath,
      branch: input.branch,
    })

    const store = tryEnsureDb()
    if (!store) return null

    const at = now()
    const agentId = generateUuidV7(at)
    const startWorking = input.initialStatus !== 'idle'
    const createdPayload: AgentCreatedPayload = {
      harnessId: input.harnessId.trim() || 'custom',
      repoPath: input.repoPath,
      worktreePath: input.worktreePath,
      cwd: input.cwd,
      branch: normalizeOptionalText(input.branch),
      task: normalizeOptionalText(input.task),
      sessionName: normalizeOptionalText(input.sessionName),
      harnessSessionId: normalizeOptionalText(input.harnessSessionId),
      status: 'idle',
      activity: startWorking ? null : 'Waiting for a task',
    }
    const events: AppendEventInput[] = [{ type: 'agent_created', payload: { ...createdPayload }, at }]
    if (startWorking) {
      events.push({ type: 'agent_started', payload: {}, at })
    }

    try {
      commitAndBroadcast(store, agentId, events, at)
      terminalToAgentId.set(terminalId, agentId)
      return store.getCliAgent(agentId)
    } catch (error) {
      log.warn('failed to record cli agent creation', { terminalId, error })
      return null
    }
  }

  function handleHookNote(terminalId: string, note: HookNoteInput): string | undefined {
    const store = tryEnsureDb()
    if (!store) return undefined

    const at = note.status?.at ?? now()
    const detected = note.agentName ? findAgentByName(note.agentName) : undefined
    const mappedId = terminalToAgentId.get(terminalId)
    const current = mappedId ? store.getCliAgent(mappedId) : null

    // If no live record exists yet (e.g. an agent discovered in a plain terminal),
    // create the stream and fold the hook's state transitions in one atomic transaction.
    if (!current || current.endedAt !== null) {
      const ctx = terminalContexts.get(terminalId)
      if (!ctx) return undefined
      const agentId = generateUuidV7(at)
      const harnessId = detected?.id ?? 'custom'
      const nextStatus: CliAgentStatus = note.status ? cliAgentStatusFromHookActivity(note.status.activity) : 'idle'
      const nextActivity = normalizeOptionalText(note.status?.detail)
      const createdPayload: AgentCreatedPayload = {
        harnessId,
        repoPath: ctx.repoPath,
        worktreePath: ctx.worktreePath,
        cwd: ctx.cwd,
        branch: normalizeOptionalText(ctx.branch),
        task: normalizeOptionalText(note.prompt),
        sessionName: null,
        harnessSessionId: normalizeOptionalText(note.sessionId),
        status: 'idle',
        activity: null,
      }
      const events: AppendEventInput[] = [{ type: 'agent_created', payload: { ...createdPayload }, at }]
      if (nextStatus === 'working') {
        events.push({ type: 'agent_started', payload: {}, at })
      }
      if (nextActivity !== null) {
        events.push({ type: 'agent_activity_updated', payload: { activity: nextActivity }, at })
      }
      const isEnded = note.status?.activity === 'ended'
      if (isEnded) {
        const reason = normalizeOptionalText(note.reason)
        events.push({ type: 'agent_exited', payload: reason ? { reason } : {}, at })
      }

      try {
        commitAndBroadcast(store, agentId, events, at)
        if (!isEnded) {
          terminalToAgentId.set(terminalId, agentId)
        } else {
          terminalToAgentId.delete(terminalId)
        }
        return agentId
      } catch (error) {
        log.warn('failed to lazily record cli agent from hook note', { terminalId, error })
        return undefined
      }
    }

    const events: AppendEventInput[] = []
    const metadataPatch: AgentMetadataUpdatedPayload = {}
    if (detected?.id && (current.harnessId === 'custom' || current.harnessId === 'unknown')) {
      metadataPatch.harnessId = detected.id
    }
    const nextSessionId = normalizeOptionalText(note.sessionId)
    if (nextSessionId && nextSessionId !== current.harnessSessionId) {
      metadataPatch.harnessSessionId = nextSessionId
    }
    const nextPrompt = normalizeOptionalText(note.prompt)
    if (nextPrompt && !current.task) {
      metadataPatch.task = nextPrompt
    }
    const diff = buildMetadataDiff(current, metadataPatch)
    if (diff) {
      events.push({ type: 'agent_metadata_updated', payload: { ...diff }, at })
    }

    if (note.status) {
      const nextStatus = cliAgentStatusFromHookActivity(note.status.activity)
      if (nextStatus !== current.status) {
        events.push({ type: 'agent_status_changed', payload: { status: nextStatus }, at })
      }
      const nextActivity = normalizeOptionalText(note.status.detail)
      if (nextActivity !== current.activity) {
        events.push({ type: 'agent_activity_updated', payload: { activity: nextActivity }, at })
      }
      if (note.status.activity === 'ended') {
        const reason = normalizeOptionalText(note.reason)
        events.push({ type: 'agent_exited', payload: reason ? { reason } : {}, at })
      }
    }

    if (events.length === 0) {
      return current.id
    }

    try {
      commitAndBroadcast(store, current.id, events, at)
      if (note.status?.activity === 'ended') {
        terminalToAgentId.delete(terminalId)
      }
      return current.id
    } catch (error) {
      log.warn('failed to record cli agent hook event', { terminalId, agentId: current.id, error })
      return current.id
    }
  }

  function handleTerminalClosed(terminalId: string, exitCode?: number | null): void {
    terminalContexts.delete(terminalId)
    const agentId = terminalToAgentId.get(terminalId)
    terminalToAgentId.delete(terminalId)
    if (!agentId) return

    const store = tryEnsureDb()
    if (!store) return
    const current = store.getCliAgent(agentId)
    if (!current || current.endedAt !== null) return

    try {
      const payload: Record<string, unknown> = {}
      if (exitCode !== undefined && exitCode !== null) payload.exitCode = exitCode
      commitAndBroadcast(store, agentId, [{ type: 'agent_exited', payload, at: now() }])
    } catch (error) {
      log.warn('failed to record cli agent exit', { terminalId, agentId, error })
    }
  }

  const eventsApi: EventStreamApi = {
    async eventsAfter(seq, queryOptions) {
      const store = tryEnsureDb()
      if (!store) return []
      return store.eventsAfter(seq, queryOptions)
    },
    async streamEvents(streamId, afterSeqInStream) {
      const store = tryEnsureDb()
      if (!store) return []
      return store.streamEvents(streamId, afterSeqInStream)
    },
  }

  const cliAgentsApi: CliAgentsApi = {
    async snapshot(filter?: CliAgentListFilter) {
      const store = tryEnsureDb()
      if (!store) {
        return {
          watermark: 0,
          agents: [],
          ...(degradedState ? { degraded: degradedInfoOf(degradedState) } : {}),
        }
      }
      return { ...store.getCliAgentsSnapshot(filter), degraded: null }
    },
    async list(filter?: CliAgentListFilter) {
      const store = tryEnsureDb()
      if (!store) return []
      return store.listCliAgents(filter)
    },
    async get(id: string) {
      const store = tryEnsureDb()
      if (!store) return null
      return store.getCliAgent(id)
    },
    async updateMetadata(id: string, patch: AgentMetadataUpdatedPayload) {
      const store = ensureDbForWrite()
      const current = store.getCliAgent(id)
      if (!current) return null
      const diff = buildMetadataDiff(current, patch)
      if (!diff) return current
      commitAndBroadcast(store, id, [{ type: 'agent_metadata_updated', payload: { ...diff }, at: now() }])
      return store.getCliAgent(id)
    },
  }

  return {
    open() {
      tryEnsureDb()
    },
    eventsApi,
    cliAgentsApi,
    terminalHooks: {
      registerTerminalContext,
      createFromTerminal,
      handleTerminalClosed,
    },
    handleHookNote,
    shutdown() {
      closed = true
      terminalToAgentId.clear()
      terminalContexts.clear()
      if (db) {
        try {
          db.close()
        } catch (error) {
          log.warn('failed to close opengit.sqlite cleanly', { error })
        }
        db = null
      }
    },
  }
}
