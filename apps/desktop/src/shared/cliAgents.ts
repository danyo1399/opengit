/**
 * Shared types, event taxonomy, pure folder, and query-time attention helper
 * for the `opengit.sqlite` event spine and `cli_agents` registry.
 *
 * Must stay free of Node and DOM APIs.
 */
import type { AgentActivity } from './agentStatus'
import { needsAttention, type WorktreeStatusCheckout, type WorktreeStatusContext } from './worktreeStatus'

export const CLI_AGENT_STREAM_KIND = 'cli_agent'

export type CliAgentStatus = 'idle' | 'working'

export type CliAgentEventType =
  | 'agent_created'
  | 'agent_started'
  | 'agent_status_changed'
  | 'agent_activity_updated'
  | 'agent_metadata_updated'
  | 'agent_exited'

export interface AgentCreatedPayload {
  harnessId: string
  repoPath: string
  worktreePath: string | null
  cwd: string
  branch: string | null
  task: string | null
  sessionName: string | null
  harnessSessionId: string | null
  status: CliAgentStatus
  activity: string | null
}

export type AgentStartedPayload = Record<string, never>

export interface AgentStatusChangedPayload {
  status: CliAgentStatus
}

export interface AgentActivityUpdatedPayload {
  activity: string | null
}

export interface AgentMetadataUpdatedPayload {
  harnessId?: string
  worktreePath?: string | null
  branch?: string | null
  task?: string | null
  sessionName?: string | null
  harnessSessionId?: string | null
}

export interface AgentExitedPayload {
  exitCode?: number | null
  reason?: string
}

export interface StoredEvent<TPayload = Record<string, unknown>> {
  /** Global high watermark assigned by SQLite `events.seq`. */
  seq: number
  /** Stream identifier (UUIDv7 equal to the entity id). */
  streamId: string
  /** 1-based strictly contiguous ordering within `streamId`. */
  seqInStream: number
  type: string
  payload: TPayload
  /** Epoch milliseconds. */
  at: number
}

export interface EventBatch {
  /** Global watermark immediately before the first event in `events`. */
  fromSeq: number
  events: StoredEvent[]
}

export interface CliAgentRecord {
  id: string
  harnessId: string
  repoPath: string
  worktreePath: string | null
  cwd: string
  branch: string | null
  task: string | null
  sessionName: string | null
  harnessSessionId: string | null
  status: CliAgentStatus
  activity: string | null
  lastSeq: number
  createdAt: number
  updatedAt: number
  endedAt: number | null
}

export interface CliAgentListFilter {
  repoPath?: string
  status?: CliAgentStatus
  liveOnly?: boolean
}

export interface OpengitDatabaseDegradedInfo {
  reason: 'newer-version' | 'migration-failed' | 'corrupt' | 'open-failed'
  message: string
  currentVersion?: number
  maxKnownVersion?: number
  quarantinePath?: string
}

export interface CliAgentsSnapshot {
  watermark: number
  agents: CliAgentRecord[]
  degraded?: OpengitDatabaseDegradedInfo | null
}

/** True when `value` is a valid two-value `CliAgentStatus` (`'idle'` or `'working'`). */
export function isCliAgentStatus(value: unknown): value is CliAgentStatus {
  return value === 'idle' || value === 'working'
}

/**
 * Map a detailed harness hook activity onto the persisted two-value status enum.
 * Active turns — including waiting on user approval — map to `'working'`.
 */
export function cliAgentStatusFromHookActivity(activity: AgentActivity): CliAgentStatus {
  return activity === 'working' || activity === 'waiting' ? 'working' : 'idle'
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

/**
 * Fold a single stored event into a `CliAgentRecord` snapshot deterministically.
 * Mirrors the main-process SQLite projector 1:1. Unknown event types (e.g.
 * future non-`cli_agent` stream kinds) leave `current` unchanged.
 */
export function applyCliAgentEvent(
  current: CliAgentRecord | undefined,
  event: StoredEvent,
): CliAgentRecord | undefined {
  const payload = (event.payload ?? {}) as Record<string, unknown>

  switch (event.type) {
    case 'agent_created': {
      const status = isCliAgentStatus(payload.status) ? payload.status : 'idle'
      return {
        id: event.streamId,
        harnessId: typeof payload.harnessId === 'string' ? payload.harnessId : 'custom',
        repoPath: typeof payload.repoPath === 'string' ? payload.repoPath : '',
        worktreePath: nullableString(payload.worktreePath),
        cwd: typeof payload.cwd === 'string' ? payload.cwd : '',
        branch: nullableString(payload.branch),
        task: nullableString(payload.task),
        sessionName: nullableString(payload.sessionName),
        harnessSessionId: nullableString(payload.harnessSessionId),
        status,
        activity: nullableString(payload.activity),
        lastSeq: event.seq,
        createdAt: event.at,
        updatedAt: event.at,
        endedAt: null,
      }
    }
    case 'agent_started': {
      if (!current) return undefined
      return {
        ...current,
        status: 'working',
        updatedAt: event.at,
        lastSeq: event.seq,
      }
    }
    case 'agent_status_changed': {
      if (!current) return undefined
      if (!isCliAgentStatus(payload.status)) return current
      return {
        ...current,
        status: payload.status,
        updatedAt: event.at,
        lastSeq: event.seq,
      }
    }
    case 'agent_activity_updated': {
      if (!current) return undefined
      return {
        ...current,
        activity: nullableString(payload.activity),
        updatedAt: event.at,
        lastSeq: event.seq,
      }
    }
    case 'agent_metadata_updated': {
      if (!current) return undefined
      return {
        ...current,
        ...(typeof payload.harnessId === 'string' ? { harnessId: payload.harnessId } : {}),
        ...(payload.worktreePath !== undefined ? { worktreePath: nullableString(payload.worktreePath) } : {}),
        ...(payload.branch !== undefined ? { branch: nullableString(payload.branch) } : {}),
        ...(payload.task !== undefined ? { task: nullableString(payload.task) } : {}),
        ...(payload.sessionName !== undefined ? { sessionName: nullableString(payload.sessionName) } : {}),
        ...(payload.harnessSessionId !== undefined ? { harnessSessionId: nullableString(payload.harnessSessionId) } : {}),
        updatedAt: event.at,
        lastSeq: event.seq,
      }
    }
    case 'agent_exited': {
      if (!current) return undefined
      return {
        ...current,
        endedAt: event.at,
        updatedAt: event.at,
        lastSeq: event.seq,
      }
    }
    default:
      return current
  }
}

/**
 * Derive at query time whether a CLI agent needs user attention by combining
 * its snapshot state with live git checkout state via `worktreeStatus.needsAttention`.
 * Attention is never persisted in the database.
 */
export function cliAgentNeedsAttention(
  agent: Pick<CliAgentRecord, 'status' | 'endedAt'>,
  checkout: WorktreeStatusCheckout | undefined,
  context: Pick<WorktreeStatusContext, 'hasRunningAgent' | 'hasAttentionAgent' | 'hasMergedPullRequest'> = {},
): boolean {
  if (!checkout) return Boolean(context.hasAttentionAgent)
  if (agent.endedAt === null && agent.status === 'working') {
    return needsAttention(checkout, {
      hasRunningAgent: context.hasRunningAgent ?? true,
      hasAttentionAgent: context.hasAttentionAgent,
      hasMergedPullRequest: context.hasMergedPullRequest,
    })
  }
  if (agent.endedAt === null && agent.status === 'idle') {
    return needsAttention(checkout, {
      hasRunningAgent: context.hasRunningAgent ?? false,
      hasStoppedAgent: true,
      hasAttentionAgent: context.hasAttentionAgent,
      hasMergedPullRequest: context.hasMergedPullRequest,
    })
  }
  return needsAttention(checkout, {
    hasRunningAgent: context.hasRunningAgent ?? false,
    hasStoppedAgent: false,
    hasAttentionAgent: context.hasAttentionAgent,
    hasMergedPullRequest: context.hasMergedPullRequest,
  })
}
