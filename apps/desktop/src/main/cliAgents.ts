/**
 * Single-writer main-process service for `opengit.sqlite`, its generic event
 * stream spine, the `cli_agents` lifecycle registry, and CLI agent conversation
 * recording (`cli_agent_messages` + incremental transcript sync).
 *
 * All writes commit through `OpengitDb.appendEvents` inside a single
 * `BEGIN IMMEDIATE` transaction and broadcast `{ fromSeq, events }` over IPC
 * only after the transaction commits.
 */
import { existsSync, watch as watchFs, type FSWatcher } from 'node:fs'
import path from 'node:path'
import { findAgentById, findAgentByName } from '../shared/agents'
import { antigravityHookEvent, type AgentStatus } from '../shared/agentStatus'
import {
  createAntigravityApprovalPromptDetector,
  type AntigravityApprovalPromptDetector,
} from '../shared/antigravityPty'
import type { CliAgentsApi, EventStreamApi } from '../shared/api'
import {
  CLI_AGENT_STREAM_KIND,
  cliAgentStatusFromHookActivity,
  mergeCliAgentResumedConfig,
  normalizeCliAgentLaunchConfig,
  type AgentCreatedPayload,
  type AgentMetadataUpdatedPayload,
  type AgentResumedPayload,
  type AgentUserMessagePayload,
  type CliAgentLaunchConfig,
  type CliAgentLaunchOrigin,
  type CliAgentListFilter,
  type CliAgentMessagesOptions,
  type CliAgentRecord,
  type CliAgentStatus,
  type EventBatch,
  type OpengitDatabaseDegradedInfo,
} from '../shared/cliAgents'
import type { DatabaseAlert } from '../shared/notifications'
import { generateUuidV7 } from '../shared/uuid'
import { recordActivity, recordActivityError } from './activity'
import {
  canonicalItemToAppendEvent,
  createHookFallbackState,
  extractItemsFromHookPayload,
  extractTranscriptPathFromHook,
  extractTurnCompletedFromHook,
  getTranscriptAdapter,
  getTranscriptParserVersion,
  readTranscriptIncremental,
  type CanonicalTimelineItem,
  type HookFallbackState,
  type PendingTranscriptToolCall,
} from './cliAgentTranscript'
import { recordDatabaseAlert } from './db/alerts'
import {
  OPENGIT_MIGRATIONS,
  OPENGIT_SCHEMA_VERSION,
  createOpengitDbHandle,
  type AppendEventInput,
  type OpengitDb,
  type SharedOpengitDb,
} from './db/opengitDb'
import {
  openManagedDatabase,
  type ManagedDatabaseDegradedState,
  type OpenManagedDatabaseOptions,
} from './db/recovery'
import { logger } from './log'
import { publishAgentStatus } from './agentStatus'
import type { EventPublisher } from './events'
import { broadcast } from './rpc'

const log = logger('cli-agents')

const DEFAULT_TRANSCRIPT_WATCH_DEBOUNCE_MS = 250
const INITIAL_TASK_SOURCE_KEY = 'initial-task'

export interface TerminalContext {
  cwd: string
  repoPath: string
  worktreePath: string | null
  branch: string | null
}

export interface CreateCliAgentTerminalInput extends TerminalContext {
  /** Optional pre-allocated UUIDv7 stream id for this new session. */
  cliAgentId?: string | null
  harnessId: string
  task?: string | null
  sessionName?: string | null
  harnessSessionId?: string | null
  initialStatus?: CliAgentStatus
  /** Optional initial activity label (e.g. `'Resumed — ready'`). */
  activity?: string | null
  /** Frozen, secret-redacted launch configuration snapshot captured at terminal creation time. */
  config?: CliAgentLaunchConfig | null
  /** Optional launcher origin (`'user'` or `'bot'`). */
  origin?: CliAgentLaunchOrigin
  /** Optional bot ID that launched this session. */
  launchedByBotId?: string | null
}

export interface ResumeCliAgentTerminalInput extends TerminalContext {
  harnessId: string
  task?: string | null
  sessionName?: string | null
  harnessSessionId?: string | null
  initialStatus?: CliAgentStatus
  /** Initial activity label for the reopened session (e.g. `'Resumed — ready'`). */
  activity?: string | null
  /** Secret-redacted launch configuration snapshot captured for this resumed launch. */
  config?: CliAgentLaunchConfig | null
  /** Optional launcher origin (`'user'` or `'bot'`). */
  origin?: CliAgentLaunchOrigin
  /** Optional bot ID that resumed this session. */
  launchedByBotId?: string | null
}

export interface HookNoteInput {
  status?: AgentStatus
  agentName?: string
  sessionId?: string
  prompt?: string
  reason?: string
  /** Full untruncated hook/plugin payload from the lossless spool. */
  rawNote?: Record<string, unknown>
  /** Source of the status update (`'hook'` default, or `'pty'` for PTY-derived approval detection). */
  source?: 'hook' | 'pty'
}

export interface CliAgentTerminalHooks {
  registerTerminalContext(terminalId: string, ctx: TerminalContext): void
  createFromTerminal(terminalId: string, input: CreateCliAgentTerminalInput): CliAgentRecord | null
  resumeFromTerminal(terminalId: string, cliAgentId: string, input: ResumeCliAgentTerminalInput): CliAgentRecord | null
  handleTerminalData?(terminalId: string, chunk: string): void
  handleTerminalClosed(terminalId: string, exitCode?: number | null, reason?: string): void
}

export interface CreateCliAgentsServiceOptions {
  /** Active profile data directory holding `opengit.sqlite`. */
  dataDir: () => string
  /** Optional shared `opengit.sqlite` holder owned by `startApi()` so services share one connection. */
  sharedDb?: SharedOpengitDb
  /** Optional main-process event bus receiving `cliAgent.events` batches. */
  eventBus?: EventPublisher
  /** Broadcaster override for unit tests outside Electron. */
  emitEvent?: (event: 'events:batch', payload: EventBatch) => void
  /** Pre-migration backup options for `opengit.sqlite`. */
  dbBackup?: OpenManagedDatabaseOptions<OpengitDb>['backup']
  /** Optional hook notified when `opengit.sqlite` emits a migration/recovery/degraded alert. */
  onDatabaseAlert?: (alert: DatabaseAlert) => void
  /** Injectable clock (epoch ms) for deterministic tests. */
  now?: () => number
  /** Whether recording new CLI agent conversations is enabled (defaults to `true`). */
  isRecordingEnabled?: () => boolean
  /** Debounce delay in ms for live transcript filesystem watches (defaults to 250 ms). */
  transcriptWatchDebounceMs?: number
  /** Optional parser version resolver override (defaults to `getTranscriptParserVersion`; useful in tests). */
  getParserVersion?: (harnessId: string) => number
}

export type CliAgentsBaseApi = Pick<
  CliAgentsApi,
  'snapshot' | 'list' | 'get' | 'updateMetadata' | 'messages' | 'readMessage'
>

export interface CliAgentsService {
  open(): void
  eventsApi: EventStreamApi
  cliAgentsApi: CliAgentsBaseApi
  terminalHooks: CliAgentTerminalHooks
  handleHookNote(terminalId: string, note: HookNoteInput): string | undefined
  /** Update the recording preference dynamically when no external getter was supplied. */
  setRecordingEnabled(enabled: boolean): void
  /** Whether conversation recording is currently enabled. */
  isRecordingEnabled(): boolean
  /** Return the active terminal id bound to `agentId`, or `null` if not currently live. */
  getTerminalIdForAgent(agentId: string): string | null
  /** Return the active cliAgentId bound to `terminalId`, or `null` if none. */
  getAgentIdForTerminal(terminalId: string): string | null
  /** Whether this terminal is owned by a managed CLI agent lifecycle. */
  isManagedTerminal(terminalId: string): boolean
  /** Look up persisted CLI agent records matching `(harnessId, harnessSessionId)`, preferring latest ended rows first. */
  findByHarnessSession(harnessId: string, harnessSessionId: string): CliAgentRecord[]
  /** Return stored transcript sync state for `agentId` (without exposing secrets). */
  getSyncStateInfo(
    agentId: string,
  ): { hasTranscript: boolean; lineCount: number; parserVersion: number | null; updatedAt: number } | null
  /** Register an optional lifecycle observer notified when a session exits or updates its harnessSessionId. */
  setLifecycleObserver(
    observer: {
      onSessionExited?: (agent: CliAgentRecord, terminalId: string) => void
      onSessionUpdated?: (agent: CliAgentRecord, terminalId: string, note: HookNoteInput) => void
    } | null,
  ): void
  /** Mark a live agent's startup command as issued (optionally entering `working` for task launches). */
  markStartupIssued(agentId: string, options: { working: boolean; detail?: string }): CliAgentRecord | null
  /** Mark a live agent as working immediately after submitting a follow-up PTY prompt. */
  markPromptSubmitted(agentId: string, detail?: string): CliAgentRecord | null
  /** Mark a live agent as idle after a turn completion is recorded without status hooks. */
  markTurnCompleted(agentId: string, detail?: string): CliAgentRecord | null
  /** Trigger an explicit transcript sync for a single agent (awaits completion). */
  syncAgentTranscript(agentId: string, options?: { isFinal?: boolean }): Promise<void>
  /** Catch up all persisted transcript watermarks on startup or on demand. */
  syncAllPersistedTranscripts(): Promise<void>
  shutdown(): void
}

interface AgentCaptureRuntime {
  agentId: string
  harnessId: string
  transcriptPath: string | null
  transcriptVerified: boolean
  fallbackState: HookFallbackState
  pendingHookPayloads: Array<{ note: Record<string, unknown>; at: number; turnCommitted?: boolean }>
  pendingToolCalls: PendingTranscriptToolCall[]
  emittedTurnKeys: Set<string>
  pendingTurnCompleted: {
    item: Extract<CanonicalTimelineItem, { kind: 'turn_completed' }>
    hookEntry?: { note: Record<string, unknown>; at: number; turnCommitted?: boolean }
  } | null
  turnHookSeq: number
  reportedErrors: Set<string>
  initialTaskDeduped: boolean
  dedupedInitialTaskSourceKeys: Set<string>
  watcher: FSWatcher | null
  watchedTarget: string | null
  watchingParentDir: boolean
  debounceTimer: NodeJS.Timeout | null
  syncInFlight: Promise<void> | null
  resyncRequested: boolean
  resyncFinal: boolean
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

function normalizeComparableText(text: string): string {
  return text.replace(/\r\n/g, '\n').trim()
}

function hookEventIdOf(note: HookNoteInput): string | null {
  const raw = note.rawNote?.event_id
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null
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
  const emitEvent = options.emitEvent
  const eventBus = options.eventBus
  const watchDebounceMs = Math.max(0, options.transcriptWatchDebounceMs ?? DEFAULT_TRANSCRIPT_WATCH_DEBOUNCE_MS)
  const resolveParserVersion = options.getParserVersion ?? getTranscriptParserVersion

  let recordingFlag = true
  const isRecordingEnabled = (): boolean => (options.isRecordingEnabled ? options.isRecordingEnabled() : recordingFlag)

  let db: OpengitDb | null = null
  let degradedState: ManagedDatabaseDegradedState | null = null
  let closed = false

  const terminalToAgentId = new Map<string, string>()
  const agentIdToTerminal = new Map<string, string>()
  const terminalContexts = new Map<string, TerminalContext>()
  /** Terminals explicitly launched as managed CLI agent sessions; never eligible for plain-terminal lazy discovery. */
  const managedTerminals = new Set<string>()
  /** Harness session IDs that have already ended on a plain terminal, to block stale post-end notes from respawning sessions. */
  const endedSessionIdsByTerminal = new Map<string, Set<string>>()
  /** Hook `event_id` values already consumed on a terminal, to block replayed notes from spawning duplicate sessions. */
  const consumedEventIdsByTerminal = new Map<string, Set<string>>()
  const captureRuntimes = new Map<string, AgentCaptureRuntime>()
  const antigravityPtyStates = new Map<
    string,
    {
      detector: AntigravityApprovalPromptDetector
      ptyWaitingActive: boolean
      explicitHookWaitingActive: boolean
      preWaitingDetail: string | null
    }
  >()
  let lifecycleObserver: {
    onSessionExited?: (agent: CliAgentRecord, terminalId: string) => void
    onSessionUpdated?: (agent: CliAgentRecord, terminalId: string, note: HookNoteInput) => void
  } | null = null

  function getOrCreateAntigravityPtyState(terminalId: string) {
    let state = antigravityPtyStates.get(terminalId)
    if (!state) {
      state = {
        detector: createAntigravityApprovalPromptDetector(),
        ptyWaitingActive: false,
        explicitHookWaitingActive: false,
        preWaitingDetail: null,
      }
      antigravityPtyStates.set(terminalId, state)
    }
    return state
  }

  function emitLiveAgentStatus(payload: {
    id: string
    status: AgentStatus
    agent?: string
    cliAgentId?: string
  }): void {
    if (eventBus) {
      eventBus.publish('agent.status', payload)
    } else {
      publishAgentStatus(payload)
    }
  }

  function recordConsumedEventId(terminalId: string, eventId: string | null): void {
    if (!eventId) return
    let set = consumedEventIdsByTerminal.get(terminalId)
    if (!set) {
      set = new Set<string>()
      consumedEventIdsByTerminal.set(terminalId, set)
    }
    if (set.size >= 512 && !set.has(eventId)) {
      const oldest = set.values().next().value
      if (oldest !== undefined) set.delete(oldest)
    }
    set.add(eventId)
  }

  function recordEndedSessionId(terminalId: string, sessionId: string | null | undefined): void {
    const normalized = normalizeOptionalText(sessionId)
    if (!normalized) return
    let set = endedSessionIdsByTerminal.get(terminalId)
    if (!set) {
      set = new Set<string>()
      endedSessionIdsByTerminal.set(terminalId, set)
    }
    set.add(normalized)
  }

  function bindTerminalAgent(terminalId: string, agentId: string): void {
    const prevAgent = terminalToAgentId.get(terminalId)
    if (prevAgent && prevAgent !== agentId) agentIdToTerminal.delete(prevAgent)
    const prevTerminal = agentIdToTerminal.get(agentId)
    if (prevTerminal && prevTerminal !== terminalId) terminalToAgentId.delete(prevTerminal)
    terminalToAgentId.set(terminalId, agentId)
    agentIdToTerminal.set(agentId, terminalId)
  }

  function unbindTerminalAgent(terminalId: string): string | undefined {
    const agentId = terminalToAgentId.get(terminalId)
    terminalToAgentId.delete(terminalId)
    if (agentId && agentIdToTerminal.get(agentId) === terminalId) {
      agentIdToTerminal.delete(agentId)
    }
    return agentId
  }

  function getOrCreateRuntime(agentId: string, harnessId: string): AgentCaptureRuntime {
    let runtime = captureRuntimes.get(agentId)
    if (!runtime) {
      runtime = {
        agentId,
        harnessId,
        transcriptPath: null,
        transcriptVerified: false,
        fallbackState: createHookFallbackState(),
        pendingHookPayloads: [],
        pendingToolCalls: [],
        emittedTurnKeys: new Set<string>(),
        pendingTurnCompleted: null,
        turnHookSeq: 0,
        reportedErrors: new Set<string>(),
        initialTaskDeduped: false,
        dedupedInitialTaskSourceKeys: new Set<string>(),
        watcher: null,
        watchedTarget: null,
        watchingParentDir: false,
        debounceTimer: null,
        syncInFlight: null,
        resyncRequested: false,
        resyncFinal: false,
      }
      captureRuntimes.set(agentId, runtime)
    } else if (harnessId && harnessId !== 'custom' && runtime.harnessId === 'custom') {
      runtime.harnessId = harnessId
    }
    return runtime
  }

  function stopRuntimeWatch(runtime: AgentCaptureRuntime): void {
    if (runtime.debounceTimer) {
      clearTimeout(runtime.debounceTimer)
      runtime.debounceTimer = null
    }
    if (runtime.watcher) {
      try {
        runtime.watcher.close()
      } catch {
        // Ignore watcher teardown errors.
      }
      runtime.watcher = null
      runtime.watchedTarget = null
      runtime.watchingParentDir = false
    }
  }

  function reportTranscriptErrorOnce(runtime: AgentCaptureRuntime, detail: string, error: unknown): void {
    const key = `${detail}:${error instanceof Error ? error.message : String(error)}`
    if (runtime.reportedErrors.has(key)) return
    runtime.reportedErrors.add(key)
    log.warn('cli agent transcript sync error', { agentId: runtime.agentId, harnessId: runtime.harnessId, detail, error })
    recordActivityError({
      scope: 'application',
      label: 'CLI agent transcript',
      detail,
      error,
    })
  }

  function currentDegradedState(): ManagedDatabaseDegradedState | null {
    return options.sharedDb ? options.sharedDb.getDegraded() : degradedState
  }

  function tryEnsureDb(): OpengitDb | null {
    if (closed) return null
    if (options.sharedDb) {
      return options.sharedDb.get()
    }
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
      const degraded = currentDegradedState()
      throw new Error(degraded ? degradedErrorMessage(degraded) : 'opengit database is unavailable.')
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
      if (eventBus) eventBus.publish('cliAgent.events', batch)
      if (emitEvent) emitEvent('events:batch', batch)
      else if (!eventBus) broadcast('events:batch', batch)
    }
  }

  /**
   * Filter canonical conversation items against stored dedupe keys (including
   * earlier agent records for resumed sessions, initial `agent.task`, and
   * persisted turn-completion events) and convert the remaining items into
   * `AppendEventInput[]`.
   */
  function buildConversationEvents(
    store: OpengitDb,
    agent: CliAgentRecord,
    runtime: AgentCaptureRuntime,
    items: readonly CanonicalTimelineItem[],
    buildOptions: { fromStart?: boolean } = {},
  ): AppendEventInput[] {
    if (items.length === 0 || !isRecordingEnabled()) return []

    const scopeOptions = {
      harnessSessionId: agent.harnessSessionId,
      transcriptPath: runtime.transcriptPath,
    }
    const knownSourceKeys = store.getKnownSourceKeys(agent.id, scopeOptions)
    const { initialTask, hasOtherUserMessages } = store.getInitialTaskMessage(agent.id, scopeOptions)
    const hasTurnCompleted = items.some((item) => item.kind === 'turn_completed')
    const knownTurns = hasTurnCompleted ? store.getKnownTurnCompletions(agent.id, scopeOptions) : null
    // When re-reading a transcript from byte 0 (initial sync, path upgrade, or parser version
    // reparse), check the first user message in the transcript against `initial-task` even when
    // later follow-up user messages are already persisted (and in-memory dedupe state was cleared
    // across a restart).
    let pendingInitialTaskNorm =
      initialTask && (buildOptions.fromStart || (!hasOtherUserMessages && !runtime.initialTaskDeduped))
        ? normalizeComparableText(initialTask.text)
        : null

    const batchSeenKeys = new Set<string>()
    const events: AppendEventInput[] = []

    for (const item of items) {
      if (item.kind === 'turn_completed') {
        const legacyKey = item.turnId
          ? `turn:${item.turnId}|${item.status}|${item.error?.trim() ?? ''}`
          : `at:${item.at}|${item.status}|${item.error?.trim() ?? ''}`
        if (
          runtime.emittedTurnKeys.has(item.sourceKey) ||
          knownTurns?.sourceKeys.has(item.sourceKey) ||
          knownTurns?.legacyKeys.has(legacyKey)
        ) {
          runtime.emittedTurnKeys.add(item.sourceKey)
          continue
        }
        runtime.emittedTurnKeys.add(item.sourceKey)
        events.push(canonicalItemToAppendEvent(item))
        continue
      }

      if (
        knownSourceKeys.has(item.sourceKey) ||
        runtime.dedupedInitialTaskSourceKeys.has(item.sourceKey) ||
        batchSeenKeys.has(item.sourceKey)
      ) {
        if (item.kind === 'user_message') {
          pendingInitialTaskNorm = null
        }
        continue
      }

      if (item.kind === 'user_message' && pendingInitialTaskNorm !== null) {
        runtime.initialTaskDeduped = true
        const matched = normalizeComparableText(item.text) === pendingInitialTaskNorm
        pendingInitialTaskNorm = null
        if (matched) {
          runtime.dedupedInitialTaskSourceKeys.add(item.sourceKey)
          batchSeenKeys.add(item.sourceKey)
          continue
        }
      }

      batchSeenKeys.add(item.sourceKey)
      events.push(canonicalItemToAppendEvent(item))
    }

    return events
  }

  function flushPendingHookPayloads(
    store: OpengitDb,
    agent: CliAgentRecord,
    runtime: AgentCaptureRuntime,
  ): AppendEventInput[] {
    if (runtime.pendingHookPayloads.length === 0) return []
    const buffered = runtime.pendingHookPayloads.splice(0)
    const items: CanonicalTimelineItem[] = []
    for (const entry of buffered) {
      const extracted = extractItemsFromHookPayload(runtime.harnessId, entry.note, runtime.fallbackState, entry.at)
      for (const item of extracted) {
        if (entry.turnCommitted && item.kind === 'turn_completed') continue
        items.push(item)
      }
    }
    return buildConversationEvents(store, agent, runtime, items)
  }

  function ensureTranscriptWatcher(runtime: AgentCaptureRuntime, reportedPath: string): void {
    if (closed) return
    const adapter = getTranscriptAdapter(runtime.harnessId)
    const resolvedPath = adapter.resolveTranscriptPath ? adapter.resolveTranscriptPath(reportedPath) : reportedPath
    const fileExists = existsSync(resolvedPath)
    const target = fileExists ? resolvedPath : path.dirname(resolvedPath)
    const watchingParent = !fileExists

    if (runtime.watcher && runtime.watchedTarget === target && runtime.watchingParentDir === watchingParent) {
      return
    }
    stopRuntimeWatch(runtime)

    if (!existsSync(target)) return
    const baseName = path.basename(resolvedPath)
    try {
      const watcher = watchFs(target, (_eventType, filename) => {
        if (closed) return
        if (watchingParent && typeof filename === 'string' && filename !== baseName && filename !== 'transcript_full.jsonl') {
          return
        }
        if (runtime.debounceTimer) clearTimeout(runtime.debounceTimer)
        runtime.debounceTimer = setTimeout(() => {
          runtime.debounceTimer = null
          void syncAgentTranscript(runtime.agentId, { isFinal: false })
        }, watchDebounceMs)
      })
      watcher.on('error', () => {
        if (runtime.watcher === watcher) {
          stopRuntimeWatch(runtime)
        }
      })
      runtime.watcher = watcher
      runtime.watchedTarget = target
      runtime.watchingParentDir = watchingParent
    } catch {
      // File or directory may not be watchable; hook triggers and final sync still run.
    }
  }

  async function runSingleTranscriptSync(agentId: string, isFinal: boolean): Promise<void> {
    if (closed) return
    const store = tryEnsureDb()
    if (!store) return
    const agent = store.getCliAgent(agentId)
    if (!agent) return

    const syncState = store.getSyncState(agentId)
    const effectiveHarnessId =
      syncState?.harnessId && syncState.harnessId !== 'custom' ? syncState.harnessId : agent.harnessId
    const runtime = getOrCreateRuntime(agentId, effectiveHarnessId)
    const reportedPath = runtime.transcriptPath ?? syncState?.transcriptPath ?? null
    if (!reportedPath) return
    runtime.transcriptPath = reportedPath

    const adapter = getTranscriptAdapter(runtime.harnessId)
    const currentParserVersion = resolveParserVersion(runtime.harnessId)
    const resolvedTarget = adapter.resolveTranscriptPath ? adapter.resolveTranscriptPath(reportedPath) : reportedPath
    // Reset the byte/line/turn/pending-tool watermark to byte 0 whenever:
    // 1) the resolved transcript path changed (e.g. Antigravity upgraded from transcript.jsonl to
    //    transcript_full.jsonl), or
    // 2) the stored `parser_version` is missing/outdated relative to this harness's current parser
    //    version so previously synced sessions backfill items extracted by the upgraded parser.
    // Persisted `sourceKey` and turn-completion deduplication prevent duplicate rows/events.
    const pathChanged = Boolean(syncState && syncState.transcriptPath !== resolvedTarget)
    const parserVersionOutdated = Boolean(syncState && (syncState.parserVersion ?? null) !== currentParserVersion)
    const shouldResetWatermark = !syncState || pathChanged || parserVersionOutdated
    if (shouldResetWatermark) {
      runtime.pendingToolCalls = []
    }
    const watermark =
      syncState && !shouldResetWatermark
        ? {
            byteOffset: syncState.byteOffset,
            lineCount: syncState.lineCount,
            lastTurnId: syncState.lastTurnId,
            pendingToolCalls: runtime.pendingToolCalls,
          }
        : { byteOffset: 0, lineCount: 0, lastTurnId: null, pendingToolCalls: [] }
    const fromStart = watermark.byteOffset === 0

    const result = await readTranscriptIncremental(runtime.harnessId, reportedPath, watermark, {
      isFinal,
      now,
    })
    if (closed) return

    if (
      syncState &&
      result.status === 'unchanged' &&
      (syncState.transcriptPath !== result.resolvedPath || parserVersionOutdated)
    ) {
      store.upsertSyncState({
        agentId,
        harnessId: runtime.harnessId,
        transcriptPath: result.resolvedPath,
        byteOffset: result.nextByteOffset,
        lineCount: result.nextLineCount,
        lastTurnId: result.nextTurnId,
        parserVersion: currentParserVersion,
        updatedAt: now(),
      })
    }

    const commitPendingTurnCompleted = (turnIdOverride: string | null): void => {
      if (!runtime.pendingTurnCompleted) return
      const pendingTurn = runtime.pendingTurnCompleted
      runtime.pendingTurnCompleted = null
      const turnEvents = buildConversationEvents(store, agent, runtime, [
        { ...pendingTurn.item, turnId: turnIdOverride ?? pendingTurn.item.turnId },
      ])
      if (turnEvents.length > 0) {
        if (pendingTurn.hookEntry) pendingTurn.hookEntry.turnCommitted = true
        try {
          commitAndBroadcast(store, agentId, turnEvents)
        } catch (error) {
          log.warn('failed to commit hook turn_completed event', { agentId, error })
        }
      }
    }

    if (result.status === 'missing') {
      if (isFinal && !runtime.transcriptVerified) {
        runtime.pendingTurnCompleted = null
        const fallbackEvents = flushPendingHookPayloads(store, agent, runtime)
        if (fallbackEvents.length > 0) {
          try {
            commitAndBroadcast(store, agentId, fallbackEvents)
          } catch (error) {
            log.warn('failed to flush hook fallback events on missing transcript', { agentId, error })
          }
        }
      } else {
        // Surface live turn completions (including failed turns) even before a transcript file exists.
        commitPendingTurnCompleted(result.nextTurnId)
      }
      return
    }

    if (result.status === 'error') {
      reportTranscriptErrorOnce(runtime, path.basename(result.resolvedPath) || result.resolvedPath, result.error ?? 'Failed to read transcript')
      if (!runtime.transcriptVerified) {
        runtime.pendingTurnCompleted = null
        const fallbackEvents = flushPendingHookPayloads(store, agent, runtime)
        if (fallbackEvents.length > 0) {
          try {
            commitAndBroadcast(store, agentId, fallbackEvents)
          } catch (error) {
            log.warn('failed to flush hook fallback events on transcript error', { agentId, error })
          }
        }
      } else {
        commitPendingTurnCompleted(result.nextTurnId)
      }
      return
    }

    if (result.parseErrors.length > 0) {
      reportTranscriptErrorOnce(
        runtime,
        path.basename(result.resolvedPath) || result.resolvedPath,
        result.parseErrors[0],
      )
    }

    runtime.transcriptPath = result.resolvedPath

    if (result.status === 'unchanged') {
      if (result.nextByteOffset > 0) {
        runtime.transcriptVerified = true
        runtime.pendingHookPayloads = []
        commitPendingTurnCompleted(result.nextTurnId)
      } else if (isFinal && !runtime.transcriptVerified) {
        // Transcript exists on disk but stayed 0 bytes through session end: fall back to hook payloads.
        runtime.pendingTurnCompleted = null
        const fallbackEvents = flushPendingHookPayloads(store, agent, runtime)
        if (fallbackEvents.length > 0) {
          try {
            commitAndBroadcast(store, agentId, fallbackEvents)
          } catch (error) {
            log.warn('failed to flush hook fallback events for empty transcript', { agentId, error })
          }
        }
      } else {
        commitPendingTurnCompleted(result.nextTurnId)
      }
      if (!isFinal && agent.endedAt === null) {
        ensureTranscriptWatcher(runtime, result.resolvedPath)
      }
      return
    }

    // status === 'ok'
    runtime.transcriptVerified = true
    runtime.pendingHookPayloads = []
    runtime.pendingToolCalls = result.nextPendingToolCalls ?? []

    // Advance sync watermark and persist current parser version even when recording is disabled
    // so disabled-window messages are not retroactively ingested if the user re-enables recording later.
    store.upsertSyncState({
      agentId,
      harnessId: runtime.harnessId,
      transcriptPath: result.resolvedPath,
      byteOffset: result.nextByteOffset,
      lineCount: result.nextLineCount,
      lastTurnId: result.nextTurnId,
      parserVersion: currentParserVersion,
      updatedAt: now(),
    })

    const itemsToCommit: CanonicalTimelineItem[] = [...result.items]
    if (runtime.pendingTurnCompleted) {
      const pendingTurn = runtime.pendingTurnCompleted
      runtime.pendingTurnCompleted = null
      if (!itemsToCommit.some((item) => item.kind === 'turn_completed')) {
        itemsToCommit.push({ ...pendingTurn.item, turnId: result.nextTurnId ?? pendingTurn.item.turnId })
      }
    }

    const conversationEvents = buildConversationEvents(store, agent, runtime, itemsToCommit, {
      fromStart: fromStart || Boolean(result.readFromStart),
    })
    if (conversationEvents.length > 0) {
      try {
        commitAndBroadcast(store, agentId, conversationEvents)
      } catch (error) {
        log.warn('failed to commit transcript conversation events', { agentId, error })
      }
    }

    if (!isFinal && agent.endedAt === null) {
      ensureTranscriptWatcher(runtime, result.resolvedPath)
    }
  }

  async function syncAgentTranscript(agentId: string, syncOptions: { isFinal?: boolean } = {}): Promise<void> {
    if (closed) return
    const store = tryEnsureDb()
    if (!store) return
    const agent = store.getCliAgent(agentId)
    if (!agent) return
    const runtime = getOrCreateRuntime(agentId, agent.harnessId)
    const isFinal = Boolean(syncOptions.isFinal)

    if (runtime.syncInFlight) {
      runtime.resyncRequested = true
      if (isFinal) runtime.resyncFinal = true
      await runtime.syncInFlight
      return
    }

    const runner = (async () => {
      let currentFinal = isFinal
      for (;;) {
        runtime.resyncRequested = false
        runtime.resyncFinal = false
        try {
          await runSingleTranscriptSync(agentId, currentFinal)
        } catch (error) {
          log.warn('unexpected error syncing cli agent transcript', { agentId, error })
        }
        if (closed || !runtime.resyncRequested) break
        currentFinal = runtime.resyncFinal
      }
    })()

    runtime.syncInFlight = runner
    try {
      await runner
    } finally {
      if (runtime.syncInFlight === runner) {
        runtime.syncInFlight = null
      }
      if (isFinal) {
        stopRuntimeWatch(runtime)
      }
    }
  }

  async function syncAllPersistedTranscripts(): Promise<void> {
    if (closed) return
    const store = tryEnsureDb()
    if (!store) return
    const states = store.listSyncStates()
    for (const state of states) {
      if (closed) break
      const agent = store.getCliAgent(state.agentId)
      if (!agent) continue
      const harnessId = state.harnessId && state.harnessId !== 'custom' ? state.harnessId : agent.harnessId
      const adapter = getTranscriptAdapter(harnessId)
      const resolvedPath = adapter.resolveTranscriptPath
        ? adapter.resolveTranscriptPath(state.transcriptPath)
        : state.transcriptPath
      if (!existsSync(resolvedPath)) continue
      const runtime = getOrCreateRuntime(state.agentId, harnessId)
      runtime.transcriptPath = state.transcriptPath
      await syncAgentTranscript(state.agentId, { isFinal: agent.endedAt !== null })
    }
  }

  function registerTerminalContext(terminalId: string, ctx: TerminalContext): void {
    if (managedTerminals.has(terminalId)) return
    terminalContexts.set(terminalId, ctx)
  }

  function createFromTerminal(terminalId: string, input: CreateCliAgentTerminalInput): CliAgentRecord | null {
    managedTerminals.add(terminalId)
    terminalContexts.delete(terminalId)
    antigravityPtyStates.delete(terminalId)

    const store = tryEnsureDb()
    if (!store) return null

    const at = now()
    const agentId = input.cliAgentId?.trim() || generateUuidV7(at)
    const startWorking = input.initialStatus !== 'idle'
    const normalizedTask = normalizeOptionalText(input.task)
    const normalizedSessionId = normalizeOptionalText(input.harnessSessionId)
    const normalizedConfig = input.config
      ? normalizeCliAgentLaunchConfig({
          ...input.config,
          ...(input.origin && !input.config.origin ? { origin: input.origin } : {}),
          ...(input.launchedByBotId !== undefined && input.config.launchedByBotId === undefined
            ? { launchedByBotId: input.launchedByBotId }
            : {}),
        })
      : null
    const createdPayload: AgentCreatedPayload = {
      harnessId: input.harnessId.trim() || 'custom',
      repoPath: input.repoPath,
      worktreePath: input.worktreePath,
      cwd: input.cwd,
      branch: normalizeOptionalText(input.branch),
      task: normalizedTask,
      sessionName: normalizeOptionalText(input.sessionName),
      harnessSessionId: normalizedSessionId,
      status: 'idle',
      activity: normalizeOptionalText(input.activity) ?? (startWorking ? null : 'Waiting for a task'),
      ...(normalizedConfig ? { config: normalizedConfig } : {}),
      ...(input.origin ? { origin: input.origin } : {}),
      ...(input.launchedByBotId !== undefined ? { launchedByBotId: input.launchedByBotId } : {}),
    }
    const events: AppendEventInput[] = [{ type: 'agent_created', payload: { ...createdPayload }, at }]
    if (startWorking) {
      events.push({ type: 'agent_started', payload: {}, at })
    }
    // Record the initial launch task as a user message unless resuming an existing harness session
    // or recording is disabled in Preferences.
    if (normalizedTask && !normalizedSessionId && isRecordingEnabled()) {
      const userPayload: AgentUserMessagePayload = {
        text: normalizedTask,
        turnId: INITIAL_TASK_SOURCE_KEY,
        sourceKey: INITIAL_TASK_SOURCE_KEY,
      }
      events.push({ type: 'agent_user_message', payload: { ...userPayload }, at })
    }

    try {
      commitAndBroadcast(store, agentId, events, at)
      bindTerminalAgent(terminalId, agentId)
      return store.getCliAgent(agentId)
    } catch (error) {
      log.warn('failed to record cli agent creation', { terminalId, error })
      return null
    }
  }

  function resumeFromTerminal(
    terminalId: string,
    cliAgentId: string,
    input: ResumeCliAgentTerminalInput,
  ): CliAgentRecord | null {
    managedTerminals.add(terminalId)
    terminalContexts.delete(terminalId)
    antigravityPtyStates.delete(terminalId)

    const store = tryEnsureDb()
    if (!store) return null

    const existing = store.getCliAgent(cliAgentId)
    if (!existing) {
      log.warn('cannot resume missing cli agent record', { terminalId, cliAgentId })
      return null
    }

    const at = now()
    const nextStatus: CliAgentStatus = input.initialStatus === 'working' ? 'working' : 'idle'
    const normalizedHarness = input.harnessId.trim() || existing.harnessId
    const normalizedTask = normalizeOptionalText(input.task) ?? existing.task
    const normalizedSessionName = normalizeOptionalText(input.sessionName) ?? existing.sessionName
    const normalizedSessionId = normalizeOptionalText(input.harnessSessionId) ?? existing.harnessSessionId
    const incomingConfig = input.config
      ? normalizeCliAgentLaunchConfig({
          ...input.config,
          resumed: true,
          ...(input.origin && !input.config.origin ? { origin: input.origin } : {}),
          ...(input.launchedByBotId !== undefined && input.config.launchedByBotId === undefined
            ? { launchedByBotId: input.launchedByBotId }
            : {}),
        })
      : null
    const mergedConfig = mergeCliAgentResumedConfig(existing.config, incomingConfig)

    const resumedPayload: AgentResumedPayload = {
      harnessId: normalizedHarness,
      repoPath: input.repoPath || existing.repoPath,
      worktreePath: input.worktreePath !== undefined ? normalizeOptionalText(input.worktreePath) : existing.worktreePath,
      cwd: input.cwd || existing.cwd,
      branch: input.branch !== undefined ? normalizeOptionalText(input.branch) : existing.branch,
      task: normalizedTask,
      sessionName: normalizedSessionName,
      harnessSessionId: normalizedSessionId,
      status: nextStatus,
      activity: normalizeOptionalText(input.activity),
      ...(mergedConfig ? { config: mergedConfig } : {}),
      ...(input.origin ? { origin: input.origin } : {}),
      ...(input.launchedByBotId !== undefined ? { launchedByBotId: input.launchedByBotId } : {}),
    }

    try {
      commitAndBroadcast(store, cliAgentId, [{ type: 'agent_resumed', payload: { ...resumedPayload }, at }], at)
      bindTerminalAgent(terminalId, cliAgentId)

      // Re-arm capture runtime & watcher on the existing sync state without losing prior messages/watermarks.
      const existingSync = store.getSyncState(cliAgentId)
      const runtime = getOrCreateRuntime(cliAgentId, normalizedHarness)
      runtime.pendingHookPayloads = []
      runtime.pendingTurnCompleted = null
      if (existingSync?.transcriptPath) {
        runtime.transcriptPath = existingSync.transcriptPath
        runtime.transcriptVerified = existingSync.byteOffset > 0
        ensureTranscriptWatcher(runtime, existingSync.transcriptPath)
      }

      return store.getCliAgent(cliAgentId)
    } catch (error) {
      log.warn('failed to record cli agent resume', { terminalId, cliAgentId, error })
      return null
    }
  }

  function handleConversationCapture(
    store: OpengitDb,
    agent: CliAgentRecord,
    rawNote: Record<string, unknown>,
    at: number,
    isEnded: boolean,
  ): void {
    const runtime = getOrCreateRuntime(agent.id, agent.harnessId)
    const reportedPath = extractTranscriptPathFromHook(rawNote, runtime.harnessId)
    if (reportedPath) {
      const adapter = getTranscriptAdapter(runtime.harnessId)
      const resolvedReported = adapter.resolveTranscriptPath ? adapter.resolveTranscriptPath(reportedPath) : reportedPath
      const resolvedCurrent = runtime.transcriptPath
        ? adapter.resolveTranscriptPath
          ? adapter.resolveTranscriptPath(runtime.transcriptPath)
          : runtime.transcriptPath
        : null
      if (resolvedCurrent && resolvedCurrent !== resolvedReported) {
        runtime.transcriptVerified = false
      }
      runtime.transcriptPath = reportedPath
      const existingSync = store.getSyncState(agent.id)
      if (!existingSync) {
        store.upsertSyncState({
          agentId: agent.id,
          harnessId: runtime.harnessId,
          transcriptPath: reportedPath,
          byteOffset: 0,
          lineCount: 0,
          lastTurnId: null,
          parserVersion: resolveParserVersion(runtime.harnessId),
          updatedAt: at,
        })
      }
    }

    const activeTranscriptPath = runtime.transcriptPath
    if (activeTranscriptPath) {
      let hookEntry: { note: Record<string, unknown>; at: number; turnCommitted?: boolean } | undefined
      if (!runtime.transcriptVerified) {
        hookEntry = { note: rawNote, at }
        runtime.pendingHookPayloads.push(hookEntry)
      }
      const turnDone = extractTurnCompletedFromHook(runtime.harnessId, rawNote, null, at, ++runtime.turnHookSeq)
      if (turnDone) {
        runtime.pendingTurnCompleted = { item: turnDone, ...(hookEntry ? { hookEntry } : {}) }
      }
      if (isEnded) {
        stopRuntimeWatch(runtime)
        const adapter = getTranscriptAdapter(runtime.harnessId)
        const resolved = adapter.resolveTranscriptPath ? adapter.resolveTranscriptPath(activeTranscriptPath) : activeTranscriptPath
        if (!runtime.transcriptVerified && !existsSync(resolved)) {
          runtime.pendingTurnCompleted = null
          const fallbackEvents = flushPendingHookPayloads(store, agent, runtime)
          if (fallbackEvents.length > 0) {
            try {
              commitAndBroadcast(store, agent.id, fallbackEvents)
            } catch (error) {
              log.warn('failed to flush hook fallback events on session end', { agentId: agent.id, error })
            }
          }
        } else {
          void syncAgentTranscript(agent.id, { isFinal: true })
        }
      } else {
        ensureTranscriptWatcher(runtime, activeTranscriptPath)
        void syncAgentTranscript(agent.id, { isFinal: false })
      }
      return
    }

    // No transcript file reported (e.g. OpenCode standalone plugin or hook-only harness):
    // capture directly from lossless spooled hook payloads.
    const items = extractItemsFromHookPayload(runtime.harnessId, rawNote, runtime.fallbackState, at)
    const events = buildConversationEvents(store, agent, runtime, items)
    if (events.length > 0) {
      try {
        commitAndBroadcast(store, agent.id, events)
      } catch (error) {
        log.warn('failed to commit hook conversation events', { agentId: agent.id, error })
      }
    }
  }

  function handleHookNote(terminalId: string, note: HookNoteInput): string | undefined {
    const store = tryEnsureDb()
    if (!store) return undefined

    const at = note.status?.at ?? now()
    const detected = note.agentName ? findAgentByName(note.agentName) : undefined
    const mappedId = terminalToAgentId.get(terminalId)
    const current = mappedId ? store.getCliAgent(mappedId) : null
    const eventId = hookEventIdOf(note)
    const incomingSessionId = normalizeOptionalText(note.sessionId)

    // If no live record exists yet (e.g. an agent discovered in a plain terminal),
    // create the stream and fold the hook's state transitions in one atomic transaction.
    if (!current || current.endedAt !== null) {
      if (current && current.endedAt !== null) {
        recordEndedSessionId(terminalId, current.harnessSessionId)
        unbindTerminalAgent(terminalId)
      }
      // Managed CLI agent terminals own a single session created via `createFromTerminal`.
      // Stale or post-end hook notes arriving after that session exits must never spawn duplicates.
      if (managedTerminals.has(terminalId)) return undefined
      // Capture-only hooks without lifecycle context cannot establish a new agent row on their own.
      if (!note.status && !note.sessionId && !note.prompt) return undefined
      // A standalone or stale SessionEnd note with no live agent must never spawn an already-ended session.
      if (note.status?.activity === 'ended') return undefined
      // Ignore already-consumed hook event IDs (e.g. replayed notes).
      if (eventId && consumedEventIdsByTerminal.get(terminalId)?.has(eventId)) return undefined
      // Ignore stale post-end notes carrying a session ID that already ended on this plain terminal,
      // unless explicitly resuming via SessionStart (`source === 'resume'`).
      const endedSessions = endedSessionIdsByTerminal.get(terminalId)
      if (incomingSessionId && endedSessions?.has(incomingSessionId)) {
        const isExplicitResume = note.rawNote?.source === 'resume' && note.status?.activity === 'ready'
        if (!isExplicitResume) return undefined
        endedSessions.delete(incomingSessionId)
      }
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
        harnessSessionId: incomingSessionId,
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

      try {
        commitAndBroadcast(store, agentId, events, at)
        bindTerminalAgent(terminalId, agentId)
        recordConsumedEventId(terminalId, eventId)
        const createdAgent = store.getCliAgent(agentId)
        if (createdAgent) {
          if (note.rawNote) handleConversationCapture(store, createdAgent, note.rawNote, at, false)
          lifecycleObserver?.onSessionUpdated?.(createdAgent, terminalId, note)
        }
        return agentId
      } catch (error) {
        log.warn('failed to lazily record cli agent from hook note', { terminalId, error })
        return undefined
      }
    }

    // Reject cross-harness hook notes arriving on a terminal already bound to a different known harness
    // before recording consumed event IDs, mutating Antigravity PTY state, updating metadata/status,
    // capturing conversation transcripts, or notifying lifecycle observers.
    if (findAgentById(current.harnessId) && detected && detected.id !== current.harnessId) {
      return undefined
    }

    recordConsumedEventId(terminalId, eventId)
    const isAntigravity = current.harnessId === 'antigravity' || detected?.id === 'antigravity'
    let effectiveStatus: AgentStatus | undefined = note.status
    let synthesizedClearStatus: AgentStatus | undefined
    if (isAntigravity) {
      const ptyState = getOrCreateAntigravityPtyState(terminalId)
      const agyHookName = note.rawNote ? antigravityHookEvent(note.rawNote) : ''
      if (note.status?.activity === 'waiting') {
        ptyState.explicitHookWaitingActive = true
        ptyState.ptyWaitingActive = false
        ptyState.detector.reset({ preserveAnsiCarry: true })
      } else {
        ptyState.detector.reset({ preserveAnsiCarry: true })
        if (note.status) {
          ptyState.explicitHookWaitingActive = false
          ptyState.ptyWaitingActive = false
          if (note.status.activity === 'working' && note.status.detail) {
            ptyState.preWaitingDetail = note.status.detail
          }
        } else if (ptyState.ptyWaitingActive || (ptyState.explicitHookWaitingActive && agyHookName === 'PostToolUse')) {
          ptyState.ptyWaitingActive = false
          ptyState.explicitHookWaitingActive = false
          synthesizedClearStatus = {
            activity: 'working',
            detail: ptyState.preWaitingDetail || 'Working',
            at,
          }
          effectiveStatus = synthesizedClearStatus
        }
      }
    }

    const isEnded = effectiveStatus?.activity === 'ended'
    const events: AppendEventInput[] = []
    const metadataPatch: AgentMetadataUpdatedPayload = {}
    if (detected?.id && (current.harnessId === 'custom' || current.harnessId === 'unknown')) {
      metadataPatch.harnessId = detected.id
    }
    if (incomingSessionId && incomingSessionId !== current.harnessSessionId) {
      metadataPatch.harnessSessionId = incomingSessionId
    }
    const nextPrompt = normalizeOptionalText(note.prompt)
    if (nextPrompt && !current.task) {
      metadataPatch.task = nextPrompt
    }
    const diff = buildMetadataDiff(current, metadataPatch)
    if (diff) {
      events.push({ type: 'agent_metadata_updated', payload: { ...diff }, at })
    }

    if (effectiveStatus) {
      const nextStatus = cliAgentStatusFromHookActivity(effectiveStatus.activity)
      if (nextStatus !== current.status) {
        events.push({ type: 'agent_status_changed', payload: { status: nextStatus }, at })
      }
      const nextActivity = normalizeOptionalText(effectiveStatus.detail)
      if (nextActivity !== current.activity) {
        events.push({ type: 'agent_activity_updated', payload: { activity: nextActivity }, at })
      }
    }

    // On SessionEnd when falling back to buffered hook payloads (missing transcript),
    // append the fallback conversation items BEFORE `agent_exited` in the same transaction
    // so the exited snapshot's `lastSeq` immediately reflects the full conversation.
    let handledCaptureInline = false
    if (isEnded && note.rawNote) {
      const runtime = getOrCreateRuntime(current.id, diff?.harnessId ?? current.harnessId)
      const reportedPath = extractTranscriptPathFromHook(note.rawNote, runtime.harnessId)
      if (reportedPath) runtime.transcriptPath = reportedPath
      const activePath = runtime.transcriptPath
      if (activePath) {
        const adapter = getTranscriptAdapter(runtime.harnessId)
        const resolved = adapter.resolveTranscriptPath ? adapter.resolveTranscriptPath(activePath) : activePath
        if (!runtime.transcriptVerified && !existsSync(resolved)) {
          stopRuntimeWatch(runtime)
          runtime.pendingTurnCompleted = null
          runtime.pendingHookPayloads.push({ note: note.rawNote, at })
          const fallbackEvents = flushPendingHookPayloads(store, current, runtime)
          events.push(...fallbackEvents)
          handledCaptureInline = true
        }
      }
    }

    if (isEnded) {
      const reason = normalizeOptionalText(note.reason)
      events.push({ type: 'agent_exited', payload: reason ? { reason } : {}, at })
    }

    if (events.length > 0) {
      try {
        commitAndBroadcast(store, current.id, events, at)
        if (isEnded) {
          recordEndedSessionId(terminalId, current.harnessSessionId)
          recordEndedSessionId(terminalId, incomingSessionId)
          unbindTerminalAgent(terminalId)
        }
      } catch (error) {
        log.warn('failed to record cli agent hook event', { terminalId, agentId: current.id, error })
        return undefined
      }
    }

    const refreshed = store.getCliAgent(current.id) ?? current
    if (synthesizedClearStatus) {
      emitLiveAgentStatus({
        id: terminalId,
        status: synthesizedClearStatus,
        agent: note.agentName ?? 'Antigravity CLI',
        cliAgentId: refreshed.id,
      })
    }
    if (note.rawNote && !handledCaptureInline) {
      handleConversationCapture(store, refreshed, note.rawNote, at, isEnded)
    }
    const observerNote = synthesizedClearStatus ? { ...note, status: synthesizedClearStatus } : note
    lifecycleObserver?.onSessionUpdated?.(refreshed, terminalId, observerNote)
    if (isEnded) {
      lifecycleObserver?.onSessionExited?.(refreshed, terminalId)
    }

    return current.id
  }

  function handleTerminalData(terminalId: string, chunk: string): void {
    if (!chunk) return
    const agentId = terminalToAgentId.get(terminalId)
    if (!agentId) return
    const store = tryEnsureDb()
    if (!store) return
    const current = store.getCliAgent(agentId)
    if (!current || current.endedAt !== null || current.harnessId !== 'antigravity') return

    const ptyState = getOrCreateAntigravityPtyState(terminalId)
    const transition = ptyState.detector.feed(chunk)
    if (!transition) return

    const at = now()
    if (transition.type === 'enter' || transition.type === 'update') {
      // Do not overwrite explicit `ask_question` / `ask_permission` hook waiting states.
      if (ptyState.explicitHookWaitingActive) return
      if (!ptyState.ptyWaitingActive && current.activity && !current.activity.startsWith('Needs your permission')) {
        ptyState.preWaitingDetail = current.activity
      }
      ptyState.ptyWaitingActive = true
      const waitingStatus: AgentStatus = {
        activity: 'waiting',
        detail: transition.detail,
        at,
      }
      const events: AppendEventInput[] = []
      if (current.status !== 'working') {
        events.push({ type: 'agent_status_changed', payload: { status: 'working' }, at })
      }
      const nextActivity = normalizeOptionalText(waitingStatus.detail)
      if (nextActivity !== current.activity) {
        events.push({ type: 'agent_activity_updated', payload: { activity: nextActivity }, at })
      }
      if (events.length > 0) {
        try {
          commitAndBroadcast(store, current.id, events, at)
        } catch (error) {
          log.warn('failed to record antigravity PTY approval waiting status', { terminalId, agentId: current.id, error })
          return
        }
      }
      const refreshed = store.getCliAgent(current.id) ?? current
      emitLiveAgentStatus({
        id: terminalId,
        status: waitingStatus,
        agent: 'Antigravity CLI',
        cliAgentId: refreshed.id,
      })
      lifecycleObserver?.onSessionUpdated?.(refreshed, terminalId, {
        status: waitingStatus,
        agentName: 'Antigravity CLI',
        source: 'pty',
      })
      return
    }

    // transition.type === 'exit'
    if (!ptyState.ptyWaitingActive) return
    ptyState.ptyWaitingActive = false
    const restoredStatus: AgentStatus = {
      activity: 'working',
      detail: ptyState.preWaitingDetail || 'Working',
      at,
    }
    const events: AppendEventInput[] = []
    if (current.status !== 'working') {
      events.push({ type: 'agent_status_changed', payload: { status: 'working' }, at })
    }
    const nextActivity = normalizeOptionalText(restoredStatus.detail)
    if (nextActivity !== current.activity) {
      events.push({ type: 'agent_activity_updated', payload: { activity: nextActivity }, at })
    }
    if (events.length > 0) {
      try {
        commitAndBroadcast(store, current.id, events, at)
      } catch (error) {
        log.warn('failed to clear antigravity PTY approval waiting status', { terminalId, agentId: current.id, error })
        return
      }
    }
    const refreshed = store.getCliAgent(current.id) ?? current
    emitLiveAgentStatus({
      id: terminalId,
      status: restoredStatus,
      agent: 'Antigravity CLI',
      cliAgentId: refreshed.id,
    })
    lifecycleObserver?.onSessionUpdated?.(refreshed, terminalId, {
      status: restoredStatus,
      agentName: 'Antigravity CLI',
      source: 'pty',
    })
  }

  function handleTerminalClosed(terminalId: string, exitCode?: number | null, reason?: string): void {
    terminalContexts.delete(terminalId)
    managedTerminals.delete(terminalId)
    endedSessionIdsByTerminal.delete(terminalId)
    consumedEventIdsByTerminal.delete(terminalId)
    antigravityPtyStates.delete(terminalId)
    const agentId = unbindTerminalAgent(terminalId)
    if (!agentId) return

    const store = tryEnsureDb()
    if (!store) return
    const current = store.getCliAgent(agentId)
    if (!current) return

    const runtime = captureRuntimes.get(agentId)
    let flushSyncLater = false
    const events: AppendEventInput[] = []

    if (runtime) {
      stopRuntimeWatch(runtime)
      const activePath = runtime.transcriptPath ?? store.getSyncState(agentId)?.transcriptPath ?? null
      if (activePath) {
        const adapter = getTranscriptAdapter(runtime.harnessId)
        const resolved = adapter.resolveTranscriptPath ? adapter.resolveTranscriptPath(activePath) : activePath
        if (!runtime.transcriptVerified && !existsSync(resolved)) {
          runtime.pendingTurnCompleted = null
          events.push(...flushPendingHookPayloads(store, current, runtime))
        } else {
          flushSyncLater = true
        }
      }
    }

    if (current.endedAt === null) {
      const payload: Record<string, unknown> = {}
      if (exitCode !== undefined && exitCode !== null) payload.exitCode = exitCode
      const cleanReason = normalizeOptionalText(reason)
      if (cleanReason) payload.reason = cleanReason
      events.push({ type: 'agent_exited', payload, at: now() })
    }

    if (events.length > 0) {
      try {
        commitAndBroadcast(store, agentId, events)
      } catch (error) {
        log.warn('failed to record cli agent exit', { terminalId, agentId, error })
      }
    }

    const finalRecord = store.getCliAgent(agentId) ?? current
    lifecycleObserver?.onSessionExited?.(finalRecord, terminalId)

    if (flushSyncLater) {
      void syncAgentTranscript(agentId, { isFinal: true })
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

  const cliAgentsApi: CliAgentsBaseApi = {
    async snapshot(filter?: CliAgentListFilter) {
      const store = tryEnsureDb()
      if (!store) {
        const degraded = currentDegradedState()
        return {
          watermark: 0,
          agents: [],
          ...(degraded ? { degraded: degradedInfoOf(degraded) } : {}),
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
    async messages(agentId: string, queryOptions?: CliAgentMessagesOptions) {
      const store = tryEnsureDb()
      if (!store) {
        return { messages: [], hasMore: false, nextAfterId: null, nextBeforeId: null, turnCompletions: [] }
      }
      return store.listCliAgentMessages(agentId, queryOptions)
    },
    async readMessage(agentId: string, messageId: number) {
      const store = tryEnsureDb()
      if (!store) return null
      return store.getCliAgentMessage(agentId, messageId)
    },
  }

  return {
    open() {
      const store = tryEnsureDb()
      if (store) {
        void syncAllPersistedTranscripts().catch((error: unknown) => {
          log.warn('startup cli agent transcript catch-up failed', { error })
        })
      }
    },
    eventsApi,
    cliAgentsApi,
    terminalHooks: {
      registerTerminalContext,
      createFromTerminal,
      resumeFromTerminal,
      handleTerminalData,
      handleTerminalClosed,
    },
    handleHookNote,
    setRecordingEnabled(enabled: boolean) {
      recordingFlag = enabled
    },
    isRecordingEnabled,
    getTerminalIdForAgent(agentId: string) {
      return agentIdToTerminal.get(agentId) ?? null
    },
    getAgentIdForTerminal(terminalId: string) {
      return terminalToAgentId.get(terminalId) ?? null
    },
    isManagedTerminal(terminalId: string) {
      return managedTerminals.has(terminalId)
    },
    findByHarnessSession(harnessId: string, harnessSessionId: string) {
      const store = tryEnsureDb()
      if (!store) return []
      return store.findCliAgentsByHarnessSession(harnessId, harnessSessionId)
    },
    getSyncStateInfo(agentId: string) {
      const store = tryEnsureDb()
      if (!store) return null
      const state = store.getSyncState(agentId)
      if (!state) return null
      return {
        hasTranscript: Boolean(state.transcriptPath),
        lineCount: state.lineCount,
        parserVersion: state.parserVersion,
        updatedAt: state.updatedAt,
      }
    },
    setLifecycleObserver(observer) {
      lifecycleObserver = observer
    },
    markStartupIssued(agentId: string, startupOptions: { working: boolean; detail?: string }) {
      const store = tryEnsureDb()
      if (!store) return null
      const current = store.getCliAgent(agentId)
      if (!current || current.endedAt !== null) return current
      const at = now()
      const events: AppendEventInput[] = []
      if (startupOptions.working && current.status !== 'working') {
        events.push({ type: 'agent_started', payload: {}, at })
      }
      const nextActivity = normalizeOptionalText(startupOptions.detail)
      if (nextActivity !== null && nextActivity !== current.activity) {
        events.push({ type: 'agent_activity_updated', payload: { activity: nextActivity }, at })
      }
      if (events.length > 0) {
        try {
          commitAndBroadcast(store, agentId, events, at)
        } catch (error) {
          log.warn('failed to mark cli agent startup issued', { agentId, error })
          return null
        }
      }
      return store.getCliAgent(agentId)
    },
    markPromptSubmitted(agentId: string, detail?: string) {
      const store = tryEnsureDb()
      if (!store) return null
      const current = store.getCliAgent(agentId)
      if (!current || current.endedAt !== null) return current
      const at = now()
      const events: AppendEventInput[] = []
      if (current.status !== 'working') {
        events.push({ type: 'agent_status_changed', payload: { status: 'working' }, at })
      }
      const nextActivity = normalizeOptionalText(detail)
      if (nextActivity !== null && nextActivity !== current.activity) {
        events.push({ type: 'agent_activity_updated', payload: { activity: nextActivity }, at })
      }
      if (events.length > 0) {
        try {
          commitAndBroadcast(store, agentId, events, at)
        } catch (error) {
          log.warn('failed to mark cli agent prompt submitted', { agentId, error })
          return null
        }
      }
      return store.getCliAgent(agentId)
    },
    markTurnCompleted(agentId: string, detail?: string) {
      const store = tryEnsureDb()
      if (!store) return null
      const current = store.getCliAgent(agentId)
      if (!current || current.endedAt !== null) return current
      const at = now()
      const events: AppendEventInput[] = []
      if (current.status !== 'idle') {
        events.push({ type: 'agent_status_changed', payload: { status: 'idle' }, at })
      }
      const nextActivity = normalizeOptionalText(detail)
      if (nextActivity !== null && nextActivity !== current.activity) {
        events.push({ type: 'agent_activity_updated', payload: { activity: nextActivity }, at })
      }
      if (events.length > 0) {
        try {
          commitAndBroadcast(store, agentId, events, at)
        } catch (error) {
          log.warn('failed to mark cli agent turn completed', { agentId, error })
          return null
        }
      }
      return store.getCliAgent(agentId)
    },
    syncAgentTranscript,
    syncAllPersistedTranscripts,
    shutdown() {
      closed = true
      for (const runtime of captureRuntimes.values()) {
        stopRuntimeWatch(runtime)
      }
      captureRuntimes.clear()
      terminalToAgentId.clear()
      agentIdToTerminal.clear()
      terminalContexts.clear()
      managedTerminals.clear()
      endedSessionIdsByTerminal.clear()
      consumedEventIdsByTerminal.clear()
      antigravityPtyStates.clear()
      lifecycleObserver = null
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
