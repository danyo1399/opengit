/**
 * Shared main-process CLI agent lifecycle runtime used by BOTH the desktop UI
 * (via `api.cliAgents.*`) and bot tools (`botCliAgentTools.ts`).
 *
 * Owns repository/worktree resolution, agent validation, Preferences inheritance
 * (default model, allowAllTools, setup commands, workspace pre-trust, status
 * plugin auto-install), PTY launch with main-side `runWhenReady`, safe follow-up
 * prompt submission, resume, idempotent stop, bounded waiting, saved/paused
 * session persistence, UI adoption broadcasts, and worktree removal cleanup.
 */
import { existsSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import type { Branch, Worktree } from '@opengit/core'
import {
  AGENTS,
  CUSTOM_AGENT,
  MAX_SESSION_NAME_LENGTH,
  buildAntigravitySessionSettings,
  buildResumeSessionCommand,
  buildSessionCommand,
  cleanSessionTitle,
  findAgentById,
  inlineAttachmentMode,
  normalizeSessionName,
  taskSlug,
  validateSessionName,
} from '../shared/agents'
import { generateWorkspaceName } from '../shared/agentNames'
import { autoInstallAgentPlugin, type AutoInstallPluginResult } from '../shared/agentPluginAutoInstall'
import { resumedAgentStatus, type AgentActivity, type AgentHooks } from '../shared/agentStatus'
import type { AgentVersionStatus } from '../shared/antigravityVersion'
import type { AgentChatApi, AppApi, GitApi, TerminalAgentOpenOptions } from '../shared/api'
import {
  cliAgentLaunchedByBotIdOf,
  cliAgentLifecycleState,
  cliAgentOriginOf,
  normalizeCliAgentRecord,
  type CliAgentLaunchEvent,
  type CliAgentLaunchOrigin,
  type CliAgentLaunchResult,
  type CliAgentMessageRecord,
  type CliAgentRecord,
  type CliAgentTurnCompletionRecord,
  type CliAgentTurnStatus,
  type RemoveCliWorktreeGuardDetails,
  type RemoveCliWorktreeInput,
  type RemoveCliWorktreeResult,
  type ResumeCliAgentInput,
  type SendCliAgentMessageResult,
  type StartCliAgentInput,
  type StopCliAgentCleanupSkippedReason,
  type StopCliAgentOptions,
  type StopCliAgentResult,
} from '../shared/cliAgents'
import {
  resolveBotTemplateSelector,
  type BotAssignedCliAgentTemplateSummary,
} from '../shared/cliAgentTemplates'
import { defaultBranchName } from '../shared/defaultBranch'
import { linkedRemoteBranches, refNameError, refNameTaken } from '../shared/refs'
import { normalizeRepoPinKey } from '../shared/repoPins'
import { findRepoAlias } from '../shared/settings'
import type { AgentInfo, AppSettings, RepoInfo, SavedAgentSession } from '../shared/types'
import { generateUuidV7 } from '../shared/uuid'
import type { CliAgentsService, HookNoteInput } from './cliAgents'
import {
  TemplatePreflightError,
  cleanupSessionRuntimeDir,
  materializeTemplateSessionArtifacts,
  preflightTemplateRevision,
  sweepOrphanedSessionRuntimeDirs,
  templateNeedsSessionArtifacts,
  writeAntigravitySessionSettingsFile,
  type MaterializedTemplateArtifacts,
  type PreflightedTemplatePlan,
  type TemplateResourceResolvers,
} from './cliAgentTemplateArtifacts'
import type { CliAgentTemplatesService } from './cliAgentTemplates'
import type { EventBus, EventPublisher } from './events'
import { logger } from './log'
import { collectKnownRepositories, normalizeFsPathKey, resolveEffectiveDefaultBranch } from './repoMetadata'
import type { RepoPinsStore } from './repoPins'
import type { RepoManager } from './repos'
import type { SavedAgentSessionsStore } from './savedAgentSessions'
import type { TerminalController } from './terminal'
import type { ToolContext } from './toolCatalog'

const log = logger('cli-agent-runtime')

export const DEFAULT_MAX_CONCURRENT_CLI_AGENTS_PER_BOT = 5
export const DEFAULT_MAX_CONCURRENT_BOT_CLI_AGENTS_PROFILE = 15
export const DEFAULT_WAIT_TIMEOUT_SECONDS = 30
export const MAX_WAIT_TIMEOUT_SECONDS = 600

export type CliAgentRuntimeErrorCode =
  | 'invalid_input'
  | 'access_denied'
  | 'no_templates_assigned'
  | 'template_not_found'
  | 'template_ambiguous'
  | 'unsupported_capability'
  | 'skill_unavailable'
  | 'mcp_unavailable'
  | 'degraded'
  | 'not_found'
  | 'repo_not_found'
  | 'path_outside_repo'
  | 'main_checkout_rejected'
  | 'agent_unavailable'
  | 'branch_conflict'
  | 'concurrency_limit'
  | 'starting'
  | 'busy'
  | 'waiting'
  | 'ended'
  | 'not_resumable'
  | 'guard_refused'
  | 'operation_failed'

/**
 * Trusted main-process caller identity required by every mutating CLI agent lifecycle
 * operation and watch registration (FR-4, TR-3). Never constructed from tool arguments
 * or renderer-supplied flags.
 */
export type CliAgentCaller =
  | { kind: 'owner' }
  | { kind: 'bot'; botId: string; actorBotId?: string }

/**
 * Derive a trusted `CliAgentCaller` from the main-process `ToolContext`.
 *
 * Workflow rules (Resolved Decisions #1 & #2, FR-4):
 * - Strictly user-authored (or system) workspace workflows (`runAsBotId` null and no `triggerActorBotId`)
 *   are owner-exempt.
 * - Bot-authored workflows and workflows bound to a bot (`runAsBotId` set) always enforce bot
 *   template/session authorization (a bot-authored workflow without a resolved bot fails closed).
 * - When a root bot invokes a direct sub-bot's workflow (`triggerActorBotId` set), the returned
 *   caller carries both `botId` (`runAsBotId`) and `actorBotId` so enforcement applies their
 *   effective template intersection (`actorBotId ∩ runAsBotId`).
 */
export function resolveCliAgentCallerFromToolContext(
  ctx: Pick<ToolContext, 'actor' | 'botId'>,
): CliAgentCaller {
  const actor = ctx.actor
  if (actor?.kind === 'workflow') {
    const runAsBotId = typeof actor.runAsBotId === 'string' ? actor.runAsBotId.trim() : ''
    const authorBotId = typeof actor.authorBotId === 'string' ? actor.authorBotId.trim() : ''
    const triggerActorBotId = typeof actor.triggerActorBotId === 'string' ? actor.triggerActorBotId.trim() : ''
    const ctxBotId = typeof ctx.botId === 'string' ? ctx.botId.trim() : ''

    if ((actor.authorKind === 'user' || actor.authorKind === 'system') && !runAsBotId && !triggerActorBotId) {
      return { kind: 'owner' }
    }

    const effectiveBotId = runAsBotId || ctxBotId || authorBotId
    if (!effectiveBotId) {
      throw new CliAgentRuntimeError(
        'access_denied',
        'Bot-authored or bot-bound workflow has no resolved bot identity and cannot perform managed CLI agent actions.',
      )
    }
    return {
      kind: 'bot',
      botId: effectiveBotId,
      ...(triggerActorBotId && triggerActorBotId !== effectiveBotId ? { actorBotId: triggerActorBotId } : {}),
    }
  }

  if (actor?.kind === 'user' || actor?.kind === 'system') {
    return { kind: 'owner' }
  }

  const botId =
    (typeof ctx.botId === 'string' ? ctx.botId.trim() : '') ||
    (actor?.kind === 'bot' ? actor.botId.trim() : '')
  if (!botId) {
    throw new CliAgentRuntimeError(
      'access_denied',
      'A trusted bot identity is required to perform managed CLI agent actions.',
    )
  }
  return { kind: 'bot', botId }
}

const BOT_START_FORBIDDEN_OVERRIDE_KEYS: readonly string[] = [
  'agent',
  'command',
  'model',
  'effort',
  'reasoningEffort',
  'systemPromptAddition',
  'systemPrompt',
  'skills',
  'skillIds',
  'mcpServers',
  'mcp',
  'allowAllTools',
]

export type CliAgentStartupState = 'starting' | 'booting' | 'ready'

export type CliAgentRuntimeLifecycle = 'starting' | 'working' | 'idle' | 'ended'

export class CliAgentRuntimeError extends Error {
  override readonly name = 'CliAgentRuntimeError'
  readonly code: CliAgentRuntimeErrorCode
  readonly details: Record<string, unknown>

  constructor(code: CliAgentRuntimeErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.code = code
    this.details = details
  }
}

export interface LiveCliAgentBinding {
  cliAgentId: string
  terminalId: string
  shell: string
  harnessId: string
  agentName: string
  repoPath: string
  worktreePath: string | null
  cwd: string
  branch: string | null
  task: string
  sessionName?: string
  harnessSessionId?: string
  hooks?: AgentHooks
  agentStatusSettings?: string
  origin: CliAgentLaunchOrigin
  launchedByBotId: string | null
  resumed: boolean
  liveActivity: AgentActivity | null
  liveDetail: string | null
  liveUpdatedAt: number
  /**
   * Startup lifecycle phase of this live terminal:
   * - `'starting'`: shell PTY opened, startup/resume command has not been written yet.
   * - `'booting'`: startup/resume command written, awaiting harness readiness or first task activity.
   * - `'ready'`: harness has reported readiness/activity or settled past startup.
   */
  startupState: CliAgentStartupState
  /** True when launched with an initial task whose first turn has not yet reached a terminal outcome. */
  pendingInitialTask: boolean
  /** True once the pending initial task has demonstrably entered execution (`working`/`waiting`). */
  initialTaskStarted: boolean
  /** True when a follow-up prompt was submitted and its turn has not yet reached a terminal outcome. */
  pendingFollowUpTurn: boolean
  /** True once the pending follow-up turn has observed a `working`/`waiting` hook. */
  followUpTurnStarted: boolean
  /** True once any status hook note has been observed on this live terminal binding. */
  hasSeenHook: boolean
  /** True once a genuine harness `ready` or `done` hook has been observed on this live terminal binding. */
  hasSeenReadyHook: boolean
  /** Event sequence watermark of the latest `agent_turn_completed` before the current launch/turn began. */
  turnBaselineSeq: number
  /** Highest `agent_turn_completed` event sequence already processed for this binding. */
  latestTurnCompletedSeq: number
}

export interface WaitCliAgentOptions {
  timeoutSeconds?: number
  /** Internal override in milliseconds (used by unit tests for sub-second timeouts). */
  timeoutMs?: number
  until?: 'idle_or_ended' | 'status_change'
  signal?: AbortSignal
}

export interface WaitCliAgentResult {
  cliAgentId: string
  status: CliAgentRecord['status']
  lifecycle: CliAgentRuntimeLifecycle
  startupState: CliAgentStartupState | null
  activity: string | null
  liveActivity: AgentActivity | null
  live: boolean
  resumable: boolean
  timedOut: boolean
  changed: boolean
  exitCode: number | null
  exitReason: string | null
  messageCount: number
  recentMessages: CliAgentMessageRecord[]
  recentTurnCompletions: CliAgentTurnCompletionRecord[]
}

export interface CliAgentRuntimeSnapshot {
  record: CliAgentRecord
  status: CliAgentRecord['status']
  lifecycle: CliAgentRuntimeLifecycle
  startupState: CliAgentStartupState | null
  pendingTurn: boolean
  activity: string | null
  liveActivity: AgentActivity | null
  liveDetail: string | null
  live: boolean
  hasSeenHook: boolean
  latestTurnCompletedSeq: number
  resumable: boolean
  resumableReason?: string
}

export type CliAgentRuntimeChangeEvent = {
  agentId: string
  kind: 'updated' | 'exited'
}

export interface CliAgentRuntimeDeps {
  cliAgents: CliAgentsService
  terminal: Pick<
    TerminalController,
    'api' | 'isLive' | 'runWhenReady' | 'writePrompt' | 'closeWithReason'
  >
  repos: Pick<RepoManager, 'inspect' | 'resolve' | 'watchedPaths'>
  git: Pick<
    GitApi,
    | 'branches'
    | 'worktrees'
    | 'addWorktree'
    | 'removeWorktree'
    | 'pruneWorktrees'
    | 'isWorktreeClean'
    | 'deleteBranch'
    | 'isAncestor'
    | 'status'
  > &
    Partial<Pick<GitApi, 'refs' | 'remotes' | 'gitflowConfig' | 'defaultBranchOverride'>>
  app: Pick<
    AppApi,
    | 'getOpenTabs'
    | 'getRecentRepos'
    | 'getFavorites'
    | 'getWorkspaces'
    | 'getSettings'
    | 'updateSettings'
    | 'listAgents'
    | 'agentPlugins'
    | 'installAgentPlugin'
    | 'trustAgentWorkspace'
  > &
    Partial<Pick<AppApi, 'getRepoPins'>>
  chat?: Pick<AgentChatApi, 'listRunning' | 'stopForCwd' | 'deleteForCwd'>
  repoPins?: Pick<RepoPinsStore, 'getPinnedWorktrees' | 'setPinnedWorktrees'>
  savedSessions: SavedAgentSessionsStore
  eventBus?: Pick<EventBus, 'publish' | 'subscribe'> | EventPublisher
  /** Active profile data directory used for `<profileDataDir>/cli-agent-runtime/sessions/<cliAgentId>/`. */
  profileDataDir?: () => string
  /** Profile-scoped CLI Agent Templates service used for bot authorization and frozen revisions. */
  templates?: CliAgentTemplatesService
  /** Profile resource resolvers (managed Skill Library + MCP servers) for template preflight/materialization. */
  templateResources?: TemplateResourceResolvers
  /** Injectable platform override (defaults to `process.platform`). */
  platform?: string
  /** Injectable clock (defaults to `Date.now`). */
  now?: () => number
  /** Per-bot concurrent live CLI agent cap (defaults to 5; UI launches are exempt). */
  maxConcurrentPerBot?: number
  /** Profile-wide concurrent live bot-launched CLI agent cap (defaults to 15). */
  maxConcurrentBotProfile?: number
  /** Optional timing overrides for fast deterministic unit tests. */
  timings?: {
    runWhenReadyFallbackMs?: number
    runWhenReadySettleMs?: number
    promptSubmitDelayMs?: number
    resumeMessageReadyTimeoutMs?: number
    resumeMessageFallbackDelayMs?: number
    teardownGraceMs?: number
  }
}

export interface CliAgentRuntime {
  startSession(input: StartCliAgentInput, caller: CliAgentCaller): Promise<CliAgentLaunchResult>
  resumeSession(input: ResumeCliAgentInput, caller: CliAgentCaller): Promise<CliAgentLaunchResult>
  sendMessage(cliAgentId: string, text: string, caller: CliAgentCaller): Promise<SendCliAgentMessageResult>
  stopSession(cliAgentId: string, options: StopCliAgentOptions | undefined, caller: CliAgentCaller): Promise<StopCliAgentResult>
  waitSession(cliAgentId: string, options?: WaitCliAgentOptions): Promise<WaitCliAgentResult>
  removeWorktree(input: RemoveCliWorktreeInput, caller: CliAgentCaller): Promise<RemoveCliWorktreeResult>
  /** Return sanitized summaries of templates currently allowed for `caller` (respecting `actorBotId ∩ botId` intersection). */
  listAllowedTemplatesForCaller(caller: CliAgentCaller): Promise<BotAssignedCliAgentTemplateSummary[]>
  /** Verify whether `caller` is authorized to mutate or watch `cliAgentId`. */
  authorizeSessionForCaller(
    cliAgentId: string,
    caller: CliAgentCaller,
    action?: string,
  ): Promise<{ ok: true; record: CliAgentRecord } | { ok: false; code: CliAgentRuntimeErrorCode; message: string }>
  /** Remove orphaned ended/crashed session artifact directories under `<profileDataDir>/cli-agent-runtime/sessions/`. */
  sweepOrphanedSessionArtifacts(): { removed: string[]; failed: string[] }
  listLive(): CliAgentLaunchEvent[]
  getLiveInfo(cliAgentId: string): {
    live: boolean
    terminalId: string | null
    liveActivity: AgentActivity | null
    liveDetail: string | null
    startupState: CliAgentStartupState | null
    pendingTurn: boolean
  }
  /** Read a single coherent runtime snapshot for `cliAgentId` (matching `wait_cli_agent` semantics), or `null` if not found. */
  getSessionSnapshot(cliAgentId: string): Promise<CliAgentRuntimeSnapshot | null>
  /** Subscribe to live session status/activity/turn/exit notifications; returns an unsubscribe function. */
  onSessionChange(listener: (event: CliAgentRuntimeChangeEvent) => void): () => void
  isResumable(record: CliAgentRecord): { resumable: boolean; reason?: string }
  listAvailableAgents(): Promise<AgentInfo[]>
  resolveRepoTarget(repoInput: string): Promise<{
    mainRepoPath: string
    inspectedPath: string
    commonDir: string
    info: RepoInfo
  }>
  shutdown(): void
}

function normalizePath(target: string): string {
  return normalizeFsPathKey(target)
}

function canonicalizePath(target: string): string {
  const resolved = path.resolve(target)
  try {
    return realpathSync(resolved)
  } catch {
    const tail: string[] = []
    let cursor = resolved
    while (true) {
      const parent = path.dirname(cursor)
      if (parent === cursor) return resolved
      tail.unshift(path.basename(cursor))
      cursor = parent
      try {
        return path.join(realpathSync(cursor), ...tail)
      } catch {
        // Walk up until an existing ancestor resolves.
      }
    }
  }
}

function canonicalKey(target: string): string {
  return normalizePath(canonicalizePath(target))
}

function sameCanonicalPath(a: string, b: string): boolean {
  return canonicalKey(a) === canonicalKey(b)
}

function isSameOrSubpathCanonical(candidate: string, parent: string): boolean {
  const a = canonicalKey(candidate)
  const b = canonicalKey(parent)
  if (a === b) return true
  const prefix = b.endsWith(path.sep) ? b : `${b}${path.sep}`
  return a.startsWith(prefix)
}

/** Where a new session's worktree goes: `<repo>.worktrees/<branch>`, beside the main repository. */
export function computeWorktreeFolder(mainPath: string, branch: string): string {
  const parent = path.dirname(mainPath)
  const base = path.basename(mainPath)
  return path.join(parent, `${base}.worktrees`, branch.replace(/[\\/]+/g, '-'))
}

function lookupSetupCommands(settings: AppSettings, candidates: readonly string[]): string {
  const map = settings.agents?.setupCommands
  if (!map) return ''
  for (const candidate of candidates) {
    if (!candidate) continue
    if (typeof map[candidate] === 'string' && map[candidate].trim()) return map[candidate]
  }
  const candidateKeys = new Set(candidates.filter(Boolean).map((p) => canonicalKey(p)))
  for (const [key, value] of Object.entries(map)) {
    if (typeof value === 'string' && value.trim() && candidateKeys.has(canonicalKey(key))) {
      return value
    }
  }
  return ''
}

function customAgentDisplayName(command: string): string {
  const first = command.trim().split(/\s+/)[0] ?? ''
  return first.replace(/^.*[/\\]/, '') || 'agent'
}

function generateUniqueBranchName(task: string, taken: readonly string[]): string {
  const trimmed = task.trim()
  if (!trimmed) return generateWorkspaceName(taken)
  const stem = taskSlug(trimmed)
  const existing = new Set(taken.map((item) => item.toLowerCase()))
  if (!existing.has(stem.toLowerCase())) return stem
  for (let attempt = 2; ; attempt++) {
    const candidate = `${stem}-${attempt}`
    if (!existing.has(candidate.toLowerCase())) return candidate
  }
}

function toLaunchEvent(binding: LiveCliAgentBinding): CliAgentLaunchEvent {
  return {
    terminalId: binding.terminalId,
    cliAgentId: binding.cliAgentId,
    shell: binding.shell,
    cwd: binding.cwd,
    repoPath: binding.repoPath,
    worktreePath: binding.worktreePath,
    branch: binding.branch,
    harnessId: binding.harnessId,
    agentName: binding.agentName,
    task: binding.task,
    ...(binding.sessionName ? { sessionName: binding.sessionName } : {}),
    ...(binding.harnessSessionId ? { harnessSessionId: binding.harnessSessionId } : {}),
    ...(binding.hooks ? { hooks: binding.hooks } : {}),
    ...(binding.agentStatusSettings ? { agentStatusSettings: binding.agentStatusSettings } : {}),
    ...(binding.liveActivity
      ? {
          status: {
            activity: binding.liveActivity,
            detail: binding.liveDetail ?? '',
            at: binding.liveUpdatedAt,
          },
        }
      : binding.resumed
        ? { status: resumedAgentStatus(binding.liveUpdatedAt) }
        : {}),
    origin: binding.origin,
    ...(binding.launchedByBotId !== null ? { launchedByBotId: binding.launchedByBotId } : {}),
    resumed: binding.resumed,
  }
}

function isStopCompletionHookNote(note: HookNoteInput): boolean {
  const raw = note.rawNote
  if (!raw || typeof raw !== 'object') return false
  const eventName = typeof raw.hook_event_name === 'string' ? raw.hook_event_name : typeof raw.hookEventName === 'string' ? raw.hookEventName : ''
  return (
    eventName === 'Stop' ||
    eventName === 'StopFailure' ||
    eventName === 'ErrorOccurred' ||
    eventName === 'stop' ||
    eventName === 'SessionEnd' ||
    eventName === 'sessionEnd'
  )
}

function formatTurnCompletedDetail(status: CliAgentTurnStatus, error: string | null): string {
  if (error?.trim()) return error.trim()
  if (status === 'failed') return 'Turn failed'
  if (status === 'aborted') return 'Turn aborted'
  return 'Finished'
}

export function deriveRuntimeSessionState(
  rawRecord: CliAgentRecord,
  liveInfo: {
    live: boolean
    liveActivity: AgentActivity | null
    liveDetail: string | null
    startupState: CliAgentStartupState | null
    pendingTurn: boolean
  },
): {
  record: CliAgentRecord
  status: CliAgentRecord['status']
  lifecycle: CliAgentRuntimeLifecycle
  startupState: CliAgentStartupState | null
  pendingTurn: boolean
  activity: string | null
  liveActivity: AgentActivity | null
  liveDetail: string | null
  live: boolean
} {
  const record = normalizeCliAgentRecord(rawRecord)
  const live = liveInfo.live && record.endedAt === null
  const ended = record.endedAt !== null || !live
  if (ended) {
    return {
      record,
      status: 'idle',
      lifecycle: 'ended',
      startupState: null,
      pendingTurn: false,
      activity: record.activity,
      liveActivity: null,
      liveDetail: null,
      live: false,
    }
  }

  const startupState = liveInfo.startupState
  const pendingTurn = liveInfo.pendingTurn
  const liveActivity = liveInfo.liveActivity
  const liveDetail = liveInfo.liveDetail
  const activity = liveDetail ?? record.activity

  if (startupState === 'starting') {
    return {
      record,
      status: 'idle',
      lifecycle: 'starting',
      startupState,
      pendingTurn,
      activity: activity ?? 'Starting shell…',
      liveActivity,
      liveDetail,
      live: true,
    }
  }

  if (startupState === 'booting' && !pendingTurn) {
    return {
      record,
      status: 'idle',
      lifecycle: 'starting',
      startupState,
      pendingTurn: false,
      activity: activity ?? 'Starting agent…',
      liveActivity,
      liveDetail,
      live: true,
    }
  }

  if (pendingTurn) {
    return {
      record,
      status: 'working',
      lifecycle: 'working',
      startupState,
      pendingTurn: true,
      activity: activity ?? 'Starting agent…',
      liveActivity,
      liveDetail,
      live: true,
    }
  }

  const isActive = record.status === 'working' || liveActivity === 'working' || liveActivity === 'waiting'
  return {
    record,
    status: isActive ? 'working' : 'idle',
    lifecycle: isActive ? 'working' : cliAgentLifecycleState(record),
    startupState,
    pendingTurn: false,
    activity,
    liveActivity,
    liveDetail,
    live: true,
  }
}

/**
 * Create the shared main-process CLI agent runtime.
 */
export function createCliAgentRuntime(deps: CliAgentRuntimeDeps): CliAgentRuntime {
  const now = deps.now ?? Date.now
  const platform = deps.platform ?? process.platform
  const maxPerBot = Math.max(1, deps.maxConcurrentPerBot ?? DEFAULT_MAX_CONCURRENT_CLI_AGENTS_PER_BOT)
  const maxBotProfile = Math.max(maxPerBot, deps.maxConcurrentBotProfile ?? DEFAULT_MAX_CONCURRENT_BOT_CLI_AGENTS_PROFILE)

  const liveByAgentId = new Map<string, LiveCliAgentBinding>()
  const liveByTerminalId = new Map<string, LiveCliAgentBinding>()
  const sendingLocks = new Set<string>()
  const suppressedSaveTerminals = new Set<string>()
  const pluginInFlight = new Map<string, Promise<AutoInstallPluginResult>>()
  const pluginAttemptedThisSession = new Set<string>()
  const waiters = new Set<(event: { agentId: string; kind: 'updated' | 'exited' }) => void>()

  function notifyWaiters(agentId: string, kind: 'updated' | 'exited'): void {
    for (const notify of [...waiters]) {
      try {
        notify({ agentId, kind })
      } catch {
        // Ignore waiter errors.
      }
    }
  }

  function persistPausedSessionIfResumable(agent: CliAgentRecord, terminalId: string): void {
    if (suppressedSaveTerminals.has(terminalId)) return
    if (agent.exitReason === 'terminal_closed') return
    const known = findAgentById(agent.harnessId)
    if (!known || !agent.harnessSessionId?.trim()) return
    if (!existsSync(agent.cwd)) return
    const saved: SavedAgentSession = {
      id: terminalId || agent.id,
      repoPath: agent.repoPath,
      cwd: agent.cwd,
      agentId: known.id,
      agentName: agent.config?.agentName || known.name,
      sessionId: agent.harnessSessionId.trim(),
      task: agent.task ?? '',
      ...(agent.sessionName ? { sessionName: agent.sessionName } : {}),
      savedAt: agent.endedAt ?? now(),
    }
    void deps.savedSessions.upsert(saved).catch((error: unknown) => {
      log.warn('failed to persist paused CLI agent session', { agentId: agent.id, error })
    })
  }

  function applyTurnCompletionToBinding(
    binding: LiveCliAgentBinding,
    turn: { eventSeq: number; status: CliAgentTurnStatus; error: string | null; at: number },
  ): boolean {
    if (turn.eventSeq <= binding.turnBaselineSeq) return false
    if (turn.eventSeq <= binding.latestTurnCompletedSeq) return false
    binding.latestTurnCompletedSeq = turn.eventSeq
    binding.pendingInitialTask = false
    binding.pendingFollowUpTurn = false
    binding.startupState = 'ready'
    if (!binding.hasSeenHook) {
      const detail = formatTurnCompletedDetail(turn.status, turn.error)
      binding.liveActivity = turn.status === 'failed' ? 'failed' : 'done'
      binding.liveDetail = detail
      binding.liveUpdatedAt = turn.at || now()
      deps.cliAgents.markTurnCompleted(binding.cliAgentId, detail)
    }
    return true
  }

  async function latestTurnCompletionOf(agentId: string): Promise<CliAgentTurnCompletionRecord | null> {
    const page = await deps.cliAgents.cliAgentsApi.messages(agentId, { order: 'desc', limit: 1 }).catch(() => null)
    const completions = page?.turnCompletions
    if (!completions || completions.length === 0) return null
    return completions[completions.length - 1] ?? null
  }

  deps.cliAgents.setLifecycleObserver({
    onSessionUpdated(agent: CliAgentRecord, terminalId: string, note: HookNoteInput) {
      const binding = liveByAgentId.get(agent.id) ?? liveByTerminalId.get(terminalId)
      if (binding) {
        if (note.status) {
          const activity = note.status.activity
          if (note.source !== 'pty') {
            binding.hasSeenHook = true
          }
          binding.startupState = 'ready'
          binding.liveActivity = activity
          binding.liveDetail = note.status.detail || null
          binding.liveUpdatedAt = note.status.at || now()
          if (activity === 'working' || activity === 'waiting') {
            if (binding.pendingInitialTask) binding.initialTaskStarted = true
            if (binding.pendingFollowUpTurn) binding.followUpTurnStarted = true
          } else if (activity === 'done' || activity === 'failed' || activity === 'ended') {
            if (activity === 'done') binding.hasSeenReadyHook = true
            binding.pendingInitialTask = false
            binding.pendingFollowUpTurn = false
          } else if (activity === 'ready') {
            binding.hasSeenReadyHook = true
            const explicitStop = isStopCompletionHookNote(note)
            if (binding.pendingInitialTask && (binding.initialTaskStarted || explicitStop)) {
              binding.pendingInitialTask = false
            }
            if (binding.pendingFollowUpTurn && (binding.followUpTurnStarted || explicitStop)) {
              binding.pendingFollowUpTurn = false
            }
          }
        }
        if (agent.harnessSessionId) binding.harnessSessionId = agent.harnessSessionId
        if (agent.sessionName) binding.sessionName = agent.sessionName
        if (agent.task && !binding.task) binding.task = agent.task
      }
      notifyWaiters(agent.id, 'updated')
    },
    onSessionExited(agent: CliAgentRecord, terminalId: string) {
      if (liveByAgentId.get(agent.id)?.terminalId === terminalId) {
        liveByAgentId.delete(agent.id)
      }
      liveByTerminalId.delete(terminalId)
      if (deps.profileDataDir) {
        cleanupSessionRuntimeDir(deps.profileDataDir(), agent.id)
      }
      persistPausedSessionIfResumable(agent, terminalId)
      suppressedSaveTerminals.delete(terminalId)
      notifyWaiters(agent.id, 'exited')
    },
  })

  // Also wake waitSession listeners whenever transcript/event batches commit on the bus.
  let unsubscribeBus: (() => void) | null = null
  if (deps.eventBus && 'subscribe' in deps.eventBus && typeof deps.eventBus.subscribe === 'function') {
    unsubscribeBus = deps.eventBus.subscribe('cliAgent.events', (batch) => {
      const seen = new Set<string>()
      for (const ev of batch.events) {
        if (ev.type === 'agent_turn_completed') {
          const binding = liveByAgentId.get(ev.streamId)
          if (binding) {
            const payload = (ev.payload ?? {}) as Record<string, unknown>
            const turnStatus: CliAgentTurnStatus =
              payload.status === 'failed' || payload.status === 'aborted' ? payload.status : 'done'
            const turnError = typeof payload.error === 'string' && payload.error.trim() ? payload.error.trim() : null
            applyTurnCompletionToBinding(binding, {
              eventSeq: ev.seq,
              status: turnStatus,
              error: turnError,
              at: ev.at,
            })
          }
        }
        if (seen.has(ev.streamId)) continue
        seen.add(ev.streamId)
        notifyWaiters(ev.streamId, ev.type === 'agent_exited' ? 'exited' : 'updated')
      }
    })
  }

  function isLiveTerminal(agentId: string): LiveCliAgentBinding | null {
    const binding = liveByAgentId.get(agentId)
    if (binding) {
      if (deps.terminal.isLive(binding.terminalId)) return binding
      liveByAgentId.delete(agentId)
      liveByTerminalId.delete(binding.terminalId)
      return null
    }
    const tid = deps.cliAgents.getTerminalIdForAgent(agentId)
    if (tid && deps.terminal.isLive(tid)) {
      return {
        cliAgentId: agentId,
        terminalId: tid,
        shell: 'sh',
        harnessId: 'custom',
        agentName: 'Agent',
        repoPath: '',
        worktreePath: null,
        cwd: '',
        branch: null,
        task: '',
        origin: 'user',
        launchedByBotId: null,
        resumed: false,
        liveActivity: null,
        liveDetail: null,
        liveUpdatedAt: now(),
        startupState: 'ready',
        pendingInitialTask: false,
        initialTaskStarted: false,
        pendingFollowUpTurn: false,
        followUpTurnStarted: false,
        hasSeenHook: false,
        hasSeenReadyHook: false,
        turnBaselineSeq: 0,
        latestTurnCompletedSeq: 0,
      }
    }
    return null
  }

  function countLiveBotSessions(botId: string | null): { forBot: number; totalBots: number } {
    let forBot = 0
    let totalBots = 0
    for (const [agentId, binding] of [...liveByAgentId.entries()]) {
      if (!deps.terminal.isLive(binding.terminalId)) {
        liveByAgentId.delete(agentId)
        liveByTerminalId.delete(binding.terminalId)
        continue
      }
      if (binding.origin !== 'bot') continue
      totalBots++
      if (botId && binding.launchedByBotId === botId) forBot++
    }
    return { forBot, totalBots }
  }

  function enforceBotConcurrencyCap(origin: CliAgentLaunchOrigin, botId: string | null): void {
    if (origin !== 'bot') return
    const { forBot, totalBots } = countLiveBotSessions(botId)
    if (botId && forBot >= maxPerBot) {
      throw new CliAgentRuntimeError(
        'concurrency_limit',
        `Concurrent CLI agent limit reached for this bot (${forBot}/${maxPerBot} live sessions). Stop an existing session with stop_cli_agent (optionally with removeWorktree: true for finished work) before starting another.`,
        { currentForBot: forBot, maxPerBot, totalBotSessions: totalBots, maxBotProfile },
      )
    }
    if (totalBots >= maxBotProfile) {
      throw new CliAgentRuntimeError(
        'concurrency_limit',
        `Profile-wide concurrent bot CLI agent limit reached (${totalBots}/${maxBotProfile} live bot sessions). Stop an existing session before starting another.`,
        { currentForBot: forBot, maxPerBot, totalBotSessions: totalBots, maxBotProfile },
      )
    }
  }

  async function ensureAgentPluginMain(
    agentId: string,
    settings: AppSettings,
  ): Promise<CliAgentLaunchResult['pluginNotice'] | undefined> {
    let handled = [...(settings.agents?.autoInstalledPlugins ?? [])]
    const result = await autoInstallAgentPlugin(agentId, {
      getHandled: () => handled,
      markHandled: (id) => {
        if (handled.includes(id)) return
        handled = [...handled, id]
        void deps.app.updateSettings({ agents: { autoInstalledPlugins: handled } }).catch(() => undefined)
      },
      listPlugins: () => deps.app.agentPlugins(),
      installPlugin: (id) => deps.app.installAgentPlugin(id),
      attemptedThisSession: pluginAttemptedThisSession,
      inFlight: pluginInFlight,
    })
    if (result.status === 'installed') {
      return { status: 'installed', pluginName: result.plugin.name, agentId }
    }
    if (result.status === 'failed') {
      return {
        status: 'failed',
        pluginName: result.plugin.name,
        agentId,
        error: result.error instanceof Error ? result.error.message : String(result.error),
      }
    }
    return undefined
  }

  async function resolveRepoTarget(repoInput: string): Promise<{
    mainRepoPath: string
    inspectedPath: string
    commonDir: string
    info: RepoInfo
  }> {
    const trimmed = typeof repoInput === 'string' ? repoInput.trim() : ''
    if (!trimmed) {
      throw new CliAgentRuntimeError('invalid_input', 'repoPath is required.')
    }

    let candidatePath = trimmed
    // First try direct filesystem inspection; if not an existing path, resolve by alias/name among known repos.
    if (!existsSync(candidatePath)) {
      const snapshot = await collectKnownRepositories({ repos: deps.repos, app: deps.app })
      const lower = trimmed.toLowerCase()
      let matchedPath: string | null = null
      for (const entry of snapshot.entries) {
        const aliasEntry = findRepoAlias(snapshot.settings?.repoAliases, { repoPath: entry.path })
        if (aliasEntry && aliasEntry.alias.toLowerCase() === lower) {
          matchedPath = entry.path
          break
        }
      }
      if (!matchedPath) {
        // Also inspect known repos whose alias is keyed by commonDir.
        for (const entry of snapshot.entries) {
          if (!entry.exists) continue
          const entryInfo = await deps.repos.inspect(entry.path).catch(() => null)
          if (!entryInfo) continue
          const aliasEntry = findRepoAlias(snapshot.settings?.repoAliases, {
            repoPath: entryInfo.path,
            commonDir: entryInfo.commonDir,
          })
          if (aliasEntry && aliasEntry.alias.toLowerCase() === lower) {
            matchedPath = entryInfo.mainWorktreePath ?? entryInfo.path
            break
          }
        }
      }
      if (matchedPath) candidatePath = matchedPath
    }

    if (!existsSync(candidatePath)) {
      throw new CliAgentRuntimeError('repo_not_found', `Repository not found: "${trimmed}".`, { repoPath: trimmed })
    }

    const info = await deps.repos.inspect(candidatePath).catch(() => null)
    if (!info) {
      throw new CliAgentRuntimeError('repo_not_found', `Not a Git repository: "${trimmed}".`, { repoPath: trimmed })
    }
    if (info.isBare) {
      throw new CliAgentRuntimeError('invalid_input', `Cannot run a CLI agent in a bare repository: "${info.path}".`, {
        repoPath: info.path,
      })
    }

    const mainRepoPath = info.mainWorktreePath ?? info.path
    return {
      mainRepoPath,
      inspectedPath: info.path,
      commonDir: info.commonDir,
      info,
    }
  }

  function isResumable(record: CliAgentRecord): { resumable: boolean; reason?: string } {
    const known = findAgentById(record.harnessId)
    if (!known) {
      return { resumable: false, reason: `Agent "${record.harnessId}" does not support session resume.` }
    }
    if (!record.harnessSessionId?.trim()) {
      return { resumable: false, reason: 'Session has no recorded harness session id.' }
    }
    if (!existsSync(record.cwd) || !statSync(record.cwd, { throwIfNoEntry: false })?.isDirectory()) {
      return { resumable: false, reason: `Working directory no longer exists: ${record.cwd}` }
    }
    return { resumable: true }
  }

  async function validateAgentSelection(
    agentId: string,
    customCommand?: string,
  ): Promise<{
    harnessId: string
    agentName: string
    hooks?: AgentHooks
    customCommand?: string
    version?: string | null
    versionStatus?: AgentVersionStatus
    versionWarning?: string | null
  }> {
    const trimmedAgent = typeof agentId === 'string' ? agentId.trim() : ''
    if (!trimmedAgent) {
      throw new CliAgentRuntimeError('invalid_input', 'agent is required.')
    }
    if (trimmedAgent === CUSTOM_AGENT) {
      const cmd = typeof customCommand === 'string' ? customCommand.trim() : ''
      if (!cmd) {
        throw new CliAgentRuntimeError('invalid_input', 'command is required when agent is "custom".')
      }
      return {
        harnessId: CUSTOM_AGENT,
        agentName: customAgentDisplayName(cmd),
        customCommand: cmd,
      }
    }
    const known = findAgentById(trimmedAgent)
    if (!known) {
      const validIds = [...AGENTS.map((a) => a.id), CUSTOM_AGENT].join(', ')
      throw new CliAgentRuntimeError(
        'agent_unavailable',
        `Unknown agent "${trimmedAgent}". Expected one of: ${validIds}.`,
        { agent: trimmedAgent },
      )
    }
    const availableList = await deps.app.listAgents().catch(() => [] as AgentInfo[])
    const matched = availableList.find((item) => item.id === known.id)
    if (!matched?.available) {
      const installed = availableList.filter((item) => item.available).map((item) => item.id)
      throw new CliAgentRuntimeError(
        'agent_unavailable',
        `Agent "${known.name}" (${known.id}) is not installed or not on PATH.${
          installed.length > 0 ? ` Installed agents: ${installed.join(', ')}.` : ' No known CLI agents are currently installed.'
        }`,
        { agent: known.id, installedAgents: installed },
      )
    }
    if (matched.versionStatus === 'blocked') {
      throw new CliAgentRuntimeError(
        'agent_unavailable',
        matched.versionWarning ||
          `Agent "${known.name}" (${known.id}) version ${matched.version ?? 'unknown'} is blocked due to a known incompatibility with OpenGit.`,
        {
          agent: known.id,
          version: matched.version ?? null,
          versionStatus: matched.versionStatus,
          versionWarning: matched.versionWarning ?? null,
        },
      )
    }
    return {
      harnessId: known.id,
      agentName: known.name,
      hooks: known.hooks,
      ...(matched.version !== undefined ? { version: matched.version } : {}),
      ...(matched.versionStatus !== undefined ? { versionStatus: matched.versionStatus } : {}),
      ...(matched.versionWarning !== undefined ? { versionWarning: matched.versionWarning } : {}),
    }
  }

  function mapPreflightError(error: unknown): CliAgentRuntimeError {
    if (error instanceof CliAgentRuntimeError) return error
    if (error instanceof TemplatePreflightError) {
      const codeMap: Record<TemplatePreflightError['code'], CliAgentRuntimeErrorCode> = {
        degraded: 'degraded',
        unsupported_capability: 'unsupported_capability',
        invalid_template: 'invalid_input',
        skill_unavailable: 'skill_unavailable',
        mcp_unavailable: 'mcp_unavailable',
      }
      return new CliAgentRuntimeError(codeMap[error.code], error.message)
    }
    return new CliAgentRuntimeError('operation_failed', error instanceof Error ? error.message : String(error))
  }

  function requireTemplatesService(): CliAgentTemplatesService {
    if (!deps.templates || deps.templates.isDegraded()) {
      throw new CliAgentRuntimeError(
        'degraded',
        'CLI Agent Templates are unavailable because opengit.sqlite is degraded or not initialized.',
      )
    }
    return deps.templates
  }

  function allowedTemplateIdsForBotCaller(caller: Extract<CliAgentCaller, { kind: 'bot' }>): Set<string> {
    const templates = requireTemplatesService()
    let ownIds: Set<string>
    try {
      ownIds = templates.listEffectiveTemplateIdsForBot(caller.botId)
    } catch (error) {
      if (error instanceof CliAgentRuntimeError) throw error
      throw new CliAgentRuntimeError(
        'degraded',
        `Unable to resolve assigned CLI Agent Templates: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    if (caller.actorBotId && caller.actorBotId !== caller.botId) {
      let actorIds: Set<string>
      try {
        actorIds = templates.listEffectiveTemplateIdsForBot(caller.actorBotId)
      } catch (error) {
        if (error instanceof CliAgentRuntimeError) throw error
        throw new CliAgentRuntimeError(
          'degraded',
          `Unable to resolve actor bot CLI Agent Templates: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
      const intersection = new Set<string>()
      for (const id of ownIds) {
        if (actorIds.has(id)) intersection.add(id)
      }
      return intersection
    }
    return ownIds
  }

  async function listAllowedTemplatesForCaller(caller: CliAgentCaller): Promise<BotAssignedCliAgentTemplateSummary[]> {
    const templates = requireTemplatesService()
    if (caller.kind === 'owner') {
      return []
    }
    const availableAgents = await deps.app.listAgents().catch(() => [] as AgentInfo[])
    let ownSummaries: BotAssignedCliAgentTemplateSummary[]
    try {
      ownSummaries = await templates.listEffectiveTemplatesForBot(caller.botId, { availableAgents })
    } catch (error) {
      if (error instanceof CliAgentRuntimeError) throw error
      throw new CliAgentRuntimeError(
        'degraded',
        `Unable to load assigned CLI Agent Templates: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    if (caller.actorBotId && caller.actorBotId !== caller.botId) {
      let actorIds: Set<string>
      try {
        actorIds = templates.listEffectiveTemplateIdsForBot(caller.actorBotId)
      } catch (error) {
        if (error instanceof CliAgentRuntimeError) throw error
        throw new CliAgentRuntimeError(
          'degraded',
          `Unable to verify actor bot CLI Agent Templates: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
      return ownSummaries.filter((t) => actorIds.has(t.id))
    }
    return ownSummaries
  }

  function assertBotAuthorizedForRecord(
    record: CliAgentRecord,
    caller: CliAgentCaller,
    action: string,
  ): void {
    if (caller.kind === 'owner') return
    const allowedIds = allowedTemplateIdsForBotCaller(caller)
    const origin = cliAgentOriginOf(record)
    const launchedBy = cliAgentLaunchedByBotIdOf(record)
    const templateId = record.config?.template?.templateId ?? null

    if (origin !== 'bot' || launchedBy !== caller.botId) {
      throw new CliAgentRuntimeError(
        'access_denied',
        `Bot "${caller.botId}" cannot ${action} CLI agent session "${record.id}": bots may only operate on sessions launched by themselves under an assigned CLI Agent Template.`,
        { cliAgentId: record.id, callerBotId: caller.botId },
      )
    }
    if (!templateId) {
      throw new CliAgentRuntimeError(
        'access_denied',
        `Bot "${caller.botId}" cannot ${action} legacy untemplated CLI agent session "${record.id}".`,
        { cliAgentId: record.id, callerBotId: caller.botId },
      )
    }
    if (!allowedIds.has(templateId)) {
      const suffix = caller.actorBotId && caller.actorBotId !== caller.botId
        ? ` (enforcing intersection of actor bot "${caller.actorBotId}" and workflow bot "${caller.botId}")`
        : ''
      throw new CliAgentRuntimeError(
        'access_denied',
        `Bot "${caller.botId}" cannot ${action} CLI agent session "${record.id}": its template "${record.config?.template?.templateName ?? templateId}" is no longer assigned${suffix}.`,
        { cliAgentId: record.id, callerBotId: caller.botId, templateId },
      )
    }
  }

  async function authorizeSessionForCaller(
    cliAgentId: string,
    caller: CliAgentCaller,
    action = 'access',
  ): Promise<{ ok: true; record: CliAgentRecord } | { ok: false; code: CliAgentRuntimeErrorCode; message: string }> {
    const trimmedId = typeof cliAgentId === 'string' ? cliAgentId.trim() : ''
    if (!trimmedId) {
      return { ok: false, code: 'invalid_input', message: 'cliAgentId is required.' }
    }
    const record = await deps.cliAgents.cliAgentsApi.get(trimmedId)
    if (!record) {
      return { ok: false, code: 'not_found', message: `CLI agent session "${trimmedId}" was not found.` }
    }
    try {
      assertBotAuthorizedForRecord(record, caller, action)
      return { ok: true, record }
    } catch (error) {
      if (error instanceof CliAgentRuntimeError) {
        return { ok: false, code: error.code, message: error.message }
      }
      return { ok: false, code: 'access_denied', message: error instanceof Error ? error.message : String(error) }
    }
  }

  async function assertBotAuthorizedForWorktreeSessions(
    _repoPath: string,
    targetWorktreePath: string,
    caller: CliAgentCaller,
  ): Promise<void> {
    if (caller.kind === 'owner') return

    // Fail closed immediately if template assignment state is unavailable.
    requireTemplatesService()

    const checkedIds = new Set<string>()

    // 1. Check all currently live sessions bound to this worktree.
    const liveMatches = listLiveAgentsInWorktree(targetWorktreePath)
    for (const binding of liveMatches) {
      checkedIds.add(binding.cliAgentId)
      let rec: CliAgentRecord | null
      try {
        rec = await deps.cliAgents.cliAgentsApi.get(binding.cliAgentId)
      } catch (error) {
        throw new CliAgentRuntimeError(
          'degraded',
          `Cannot verify active CLI agent session "${binding.cliAgentId}" in worktree "${targetWorktreePath}": ${
            error instanceof Error ? error.message : String(error)
          }`,
          { worktreePath: targetWorktreePath, cliAgentId: binding.cliAgentId },
        )
      }
      if (!rec) {
        throw new CliAgentRuntimeError(
          'access_denied',
          `Cannot remove worktree "${targetWorktreePath}": an active CLI agent session ("${binding.cliAgentId}") in this worktree is not authorized for bot "${caller.botId}".`,
          { worktreePath: targetWorktreePath, cliAgentId: binding.cliAgentId },
        )
      }
      assertBotAuthorizedForRecord(rec, caller, 'remove worktree containing')
    }

    // 2. Check ALL persisted live or resumable CLI agent sessions across the profile
    // (never filtering by raw non-canonical repoPath and failing closed on DB outage/errors).
    let allRecords: CliAgentRecord[]
    try {
      const snapshot = await deps.cliAgents.cliAgentsApi.snapshot()
      if (snapshot.degraded !== null) {
        const msg =
          snapshot.degraded?.message ?? 'CLI agent database is degraded or unavailable.'
        throw new CliAgentRuntimeError(
          'degraded',
          `Cannot verify CLI agent sessions in worktree "${targetWorktreePath}": ${msg}`,
          { worktreePath: targetWorktreePath },
        )
      }
      allRecords = snapshot.agents
    } catch (error) {
      if (error instanceof CliAgentRuntimeError) throw error
      throw new CliAgentRuntimeError(
        'degraded',
        `Cannot verify CLI agent sessions in worktree "${targetWorktreePath}": ${
          error instanceof Error ? error.message : String(error)
        }`,
        { worktreePath: targetWorktreePath },
      )
    }

    for (const rec of allRecords) {
      if (checkedIds.has(rec.id)) continue
      const inTarget =
        isSameOrSubpathCanonical(rec.cwd, targetWorktreePath) ||
        Boolean(rec.worktreePath && sameCanonicalPath(rec.worktreePath, targetWorktreePath))
      if (!inTarget) continue
      const isLiveOrUnended = rec.endedAt === null || isLiveTerminal(rec.id) !== null
      const resumable = isResumable(rec).resumable
      if (!isLiveOrUnended && !resumable) continue
      checkedIds.add(rec.id)
      assertBotAuthorizedForRecord(rec, caller, 'remove worktree containing')
    }

    // 3. Check saved paused sessions for this worktree, failing closed on storage read errors.
    let saved: SavedAgentSession[]
    try {
      saved = await deps.savedSessions.list()
    } catch (error) {
      throw new CliAgentRuntimeError(
        'operation_failed',
        `Cannot verify paused CLI agent sessions in worktree "${targetWorktreePath}": ${
          error instanceof Error ? error.message : String(error)
        }`,
        { worktreePath: targetWorktreePath },
      )
    }
    for (const entry of saved) {
      if (!isSameOrSubpathCanonical(entry.cwd, targetWorktreePath)) continue
      const candidates = allRecords.filter(
        (c) =>
          c.harnessId === entry.agentId &&
          c.harnessSessionId === entry.sessionId &&
          sameCanonicalPath(c.cwd, entry.cwd),
      )
      if (candidates.length === 0) {
        throw new CliAgentRuntimeError(
          'access_denied',
          `Cannot remove worktree "${targetWorktreePath}": it contains a paused CLI agent session not owned by bot "${caller.botId}".`,
          { worktreePath: targetWorktreePath },
        )
      }
      for (const candidate of candidates) {
        if (checkedIds.has(candidate.id)) continue
        checkedIds.add(candidate.id)
        assertBotAuthorizedForRecord(candidate, caller, 'remove worktree containing')
      }
    }
  }

  async function startSession(input: StartCliAgentInput, caller: CliAgentCaller): Promise<CliAgentLaunchResult> {
    if (!caller || (caller.kind !== 'owner' && caller.kind !== 'bot')) {
      throw new CliAgentRuntimeError('access_denied', 'Trusted caller identity is required.')
    }
    const origin: CliAgentLaunchOrigin = caller.kind === 'bot' ? 'bot' : 'user'
    const launchedByBotId = caller.kind === 'bot' ? caller.botId.trim() : null
    if (origin === 'bot' && !launchedByBotId) {
      throw new CliAgentRuntimeError('access_denied', 'Trusted bot identity is required.')
    }

    // Reject raw harness or per-call config overrides from bot callers before any side effects.
    if (caller.kind === 'bot') {
      const rawInput = input as unknown as Record<string, unknown>
      for (const forbidden of BOT_START_FORBIDDEN_OVERRIDE_KEYS) {
        if (forbidden in rawInput && rawInput[forbidden] !== undefined) {
          throw new CliAgentRuntimeError(
            'invalid_input',
            `Parameter "${forbidden}" is not allowed for bot callers. Select an assigned CLI Agent Template via "template" instead (call list_cli_agent_templates to see your assigned templates).`,
            { forbiddenParameter: forbidden },
          )
        }
      }
    }

    enforceBotConcurrencyCap(origin, launchedByBotId)

    const validatedSessionName = validateSessionName(input.sessionName)
    if (validatedSessionName.error) {
      throw new CliAgentRuntimeError('invalid_input', validatedSessionName.error, {
        maxLength: MAX_SESSION_NAME_LENGTH,
      })
    }

    let templatePlan: PreflightedTemplatePlan | null = null
    let effectiveAgentId: string
    let effectiveCustomCommand: string | undefined

    if (caller.kind === 'bot') {
      const selector = typeof input.template === 'string' ? input.template.trim() : ''
      const allowedTemplates = await listAllowedTemplatesForCaller(caller)
      const resolvedSelector = resolveBotTemplateSelector(selector, allowedTemplates)
      if (!resolvedSelector.ok) {
        throw new CliAgentRuntimeError(resolvedSelector.code, resolvedSelector.message, {
          ...(resolvedSelector.candidates ? { candidates: resolvedSelector.candidates } : {}),
        })
      }
      const templatesService = requireTemplatesService()
      const revision = templatesService.getCurrentRevision(resolvedSelector.template.id)
      if (!revision) {
        throw new CliAgentRuntimeError(
          'template_not_found',
          `Template "${resolvedSelector.template.name}" has no active revision available.`,
          { templateId: resolvedSelector.template.id },
        )
      }
      effectiveAgentId = revision.harnessId
      effectiveCustomCommand = undefined
      // Validate harness installation and atomically preflight ALL template resources BEFORE touching Git/worktrees/PTYs.
      await validateAgentSelection(effectiveAgentId)
      try {
        templatePlan = await preflightTemplateRevision(revision, deps.templateResources ?? {})
      } catch (error) {
        throw mapPreflightError(error)
      }
    } else if (typeof input.template === 'string' && input.template.trim() && !input.agent?.trim()) {
      // Optional owner-exempt workflow launch using a template ID/name.
      const templatesService = requireTemplatesService()
      const live = templatesService.getLiveTemplateRecord(input.template.trim())
      const revision = live ? templatesService.getCurrentRevision(live.id) : null
      if (!revision) {
        throw new CliAgentRuntimeError(
          'template_not_found',
          `CLI Agent Template "${input.template.trim()}" was not found.`,
        )
      }
      effectiveAgentId = revision.harnessId
      effectiveCustomCommand = undefined
      await validateAgentSelection(effectiveAgentId)
      try {
        templatePlan = await preflightTemplateRevision(revision, deps.templateResources ?? {})
      } catch (error) {
        throw mapPreflightError(error)
      }
    } else {
      effectiveAgentId = typeof input.agent === 'string' ? input.agent : ''
      effectiveCustomCommand = input.command
    }

    const resolvedRepo = await resolveRepoTarget(input.repoPath)
    const agentSelection = await validateAgentSelection(effectiveAgentId, effectiveCustomCommand)

    const rawModel = input.model
    const rawReasoningEffort = input.reasoningEffort
    if (rawModel !== undefined && typeof rawModel !== 'string') {
      throw new CliAgentRuntimeError('invalid_input', 'Model must be a string.')
    }
    if (rawReasoningEffort !== undefined && typeof rawReasoningEffort !== 'string') {
      throw new CliAgentRuntimeError('invalid_input', 'Reasoning effort must be a string.')
    }
    const modelOverride = typeof rawModel === 'string' ? rawModel.trim() : ''
    const reasoningOverride = typeof rawReasoningEffort === 'string' ? rawReasoningEffort.trim() : ''
    const launchAgent = findAgentById(agentSelection.harnessId)
    if ((modelOverride || reasoningOverride) && !launchAgent) {
      throw new CliAgentRuntimeError('invalid_input', 'Model and reasoning options require a known coding agent.')
    }
    if (/[\0-\x1f\x7f]/.test(modelOverride)) {
      throw new CliAgentRuntimeError('invalid_input', 'Model must be a single line without control characters.')
    }
    if (reasoningOverride && launchAgent) {
      const reasoningCaps = launchAgent.templateCapabilities.reasoningEffort
      if (!reasoningCaps.supported) {
        throw new CliAgentRuntimeError(
          'unsupported_capability',
          `${launchAgent.name} does not support reasoning effort configuration.`,
        )
      }
      if (reasoningCaps.values && !reasoningCaps.values.includes(reasoningOverride)) {
        throw new CliAgentRuntimeError(
          'invalid_input',
          `Invalid reasoning effort "${reasoningOverride}" for ${launchAgent.name}. Expected one of: ${reasoningCaps.values.join(', ')}.`,
        )
      }
    }

    const settings = await deps.app.getSettings()
    const [worktrees, branches] = await Promise.all([
      deps.git.worktrees(resolvedRepo.mainRepoPath).catch(() => [] as Worktree[]),
      deps.git.branches(resolvedRepo.mainRepoPath).catch(() => [] as Branch[]),
    ])
    const localBranches = branches.filter((b) => b.isLocal)
    const localBranchNames = localBranches.map((b) => b.name)
    const takenNames = [
      ...localBranchNames,
      ...worktrees.filter((wt) => !wt.isMain && !wt.isBare).map((wt) => wt.name),
    ]

    const requestedWorktree = typeof input.worktreePath === 'string' && input.worktreePath.trim() ? input.worktreePath.trim() : null
    const useNewWorktree =
      requestedWorktree !== null
        ? false
        : typeof input.newWorktree === 'boolean'
          ? input.newWorktree
          : localBranches.length > 0

    let targetCwd: string
    let targetWorktreePath: string | null = null
    let targetBranch: string | null = null
    let setupText = ''

    if (useNewWorktree) {
      if (localBranches.length === 0 && !input.baseCommit?.trim()) {
        throw new CliAgentRuntimeError(
          'invalid_input',
          'Cannot create a new worktree because this repository has no local branches yet. Pass worktreePath to run in the main checkout instead.',
        )
      }

      // Resolve base branch or commit ref.
      let baseRef = input.baseCommit?.trim() || ''
      if (!baseRef) {
        const requestedBase = input.baseBranch?.trim() || ''
        if (requestedBase) {
          const validBranch = branches.find(
            (b) =>
              b.name === requestedBase ||
              (b.isLocal && `refs/heads/${b.name}` === requestedBase) ||
              (b.isRemote && `refs/remotes/${b.name}` === requestedBase),
          )
          if (!validBranch) {
            throw new CliAgentRuntimeError(
              'invalid_input',
              `Base branch or ref "${requestedBase}" was not found in repository "${resolvedRepo.info.name}".`,
              { baseBranch: requestedBase, localBranches: localBranchNames },
            )
          }
          baseRef = validBranch.name
        } else {
          const effective = await resolveEffectiveDefaultBranch({ git: deps.git }, resolvedRepo.mainRepoPath, { branches })
          if (effective.defaultBranch && localBranchNames.includes(effective.defaultBranch)) {
            baseRef = effective.defaultBranch
          } else {
            const localDefault = defaultBranchName(
              {
                branches,
                refs: effective.refs,
                remotes: effective.remotes,
                gitflow: effective.gitflow,
                defaultBranchOverride: effective.defaultBranchOverride,
              },
              { localOnly: true },
            )
            baseRef = localDefault ?? effective.defaultBranch ?? localBranchNames[0] ?? ''
          }
        }
      }

      // Resolve and validate new branch name.
      let newBranch = input.newBranch?.trim() || ''
      if (newBranch) {
        const invalid = refNameError(newBranch)
        if (invalid) {
          throw new CliAgentRuntimeError('invalid_input', `Invalid branch name "${newBranch}": ${invalid}`, {
            newBranch,
          })
        }
        const taken = refNameTaken(newBranch, localBranchNames)
        if (taken) {
          throw new CliAgentRuntimeError('branch_conflict', `Branch ${taken}`, { newBranch })
        }
      } else {
        newBranch = generateUniqueBranchName(input.task ?? '', takenNames)
      }

      const folder = computeWorktreeFolder(resolvedRepo.mainRepoPath, newBranch)
      if (existsSync(folder)) {
        throw new CliAgentRuntimeError(
          'branch_conflict',
          `Worktree folder already exists: "${folder}". Choose a different newBranch or pass worktreePath to reuse an existing checkout.`,
          { folder, newBranch },
        )
      }

      try {
        const created = await deps.git.addWorktree(resolvedRepo.mainRepoPath, {
          path: folder,
          newBranch,
          ...(baseRef ? { sha: baseRef } : {}),
        })
        targetCwd = created.path
        targetWorktreePath = created.path
        targetBranch = created.branch ?? newBranch
      } catch (error) {
        throw new CliAgentRuntimeError(
          'operation_failed',
          `Could not create worktree "${folder}" on branch "${newBranch}": ${error instanceof Error ? error.message : String(error)}`,
          { folder, newBranch, baseRef },
        )
      }

      deps.eventBus?.publish('repo.changed', {
        repoPath: resolvedRepo.mainRepoPath,
        reason: 'refs',
        commonDir: resolvedRepo.commonDir,
      })
      setupText = lookupSetupCommands(settings, [resolvedRepo.mainRepoPath, resolvedRepo.inspectedPath, input.repoPath])
    } else {
      // Existing checkout mode (main checkout or linked worktree).
      const desiredPath = requestedWorktree ?? resolvedRepo.inspectedPath
      if (!existsSync(desiredPath) || !statSync(desiredPath, { throwIfNoEntry: false })?.isDirectory()) {
        throw new CliAgentRuntimeError('path_outside_repo', `Checkout folder does not exist: "${desiredPath}".`, {
          worktreePath: desiredPath,
        })
      }

      const matchedWt = worktrees.find((wt) => !wt.isBare && sameCanonicalPath(wt.path, desiredPath))
      const matchesMain = sameCanonicalPath(desiredPath, resolvedRepo.mainRepoPath)
      if (!matchedWt && !matchesMain) {
        throw new CliAgentRuntimeError(
          'path_outside_repo',
          `Path "${desiredPath}" is not an existing checkout or linked worktree of repository "${resolvedRepo.mainRepoPath}".`,
          { repoPath: resolvedRepo.mainRepoPath, worktreePath: desiredPath },
        )
      }

      targetCwd = matchedWt?.path ?? resolvedRepo.mainRepoPath
      targetWorktreePath = matchedWt && !matchedWt.isMain ? matchedWt.path : null
      targetBranch = matchedWt?.branch ?? null
      if (!targetBranch) {
        const wtStatus = await deps.git.status(targetCwd).catch(() => null)
        if (wtStatus?.head && (wtStatus.head.type === 'branch' || wtStatus.head.type === 'unborn')) {
          targetBranch = wtStatus.head.name
        }
      }

      // Guard: bot calls never silently switch an existing checkout's branch.
      const requestedBase = input.baseBranch?.trim()
      if (origin === 'bot' && requestedBase && targetBranch && requestedBase !== targetBranch) {
        throw new CliAgentRuntimeError(
          'invalid_input',
          `Checkout "${targetCwd}" is currently on branch "${targetBranch}", not "${requestedBase}". Bots do not silently switch an existing checkout's branch; omit worktreePath to create a new worktree from "${requestedBase}" or target a worktree already on "${requestedBase}".`,
          { worktreePath: targetCwd, currentBranch: targetBranch, requestedBranch: requestedBase },
        )
      }
    }

    // Pre-trust workspace and ensure status plugin for known agents.
    const trustPaths =
      agentSelection.harnessId !== CUSTOM_AGENT
        ? (
            await deps.app
              .trustAgentWorkspace(agentSelection.harnessId, targetCwd)
              .catch(() => ({ paths: [targetCwd] }))
          ).paths
        : undefined
    const pluginNotice =
      agentSelection.harnessId !== CUSTOM_AGENT
        ? await ensureAgentPluginMain(agentSelection.harnessId, settings)
        : undefined

    const rawTask = typeof input.task === 'string' ? input.task.trim() : ''
    let effectiveTask = rawTask
    let promptFile = input.promptFile
    let stagedAttachments = input.attachments ? [...input.attachments] : []

    if (!promptFile && (rawTask.includes('\n') || rawTask.length > 2_000)) {
      const staged = await deps.terminal.api
        .stageSessionFiles({
          prompt: rawTask,
          attachments: [],
          inlinePaths: inlineAttachmentMode(agentSelection.harnessId),
        })
        .catch(() => ({ attachments: [], prompt: rawTask, promptFile: undefined }))
      effectiveTask = staged.prompt
      promptFile = staged.promptFile
      if (staged.attachments.length > 0) stagedAttachments = staged.attachments
    }

    const setupCommands = setupText
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    const allowAllTools = Boolean(settings.agents?.configs?.[agentSelection.harnessId]?.allowAllTools)
    const model = templatePlan
      ? templatePlan.model
      : input.model !== undefined
        ? modelOverride || undefined
        : settings.agents?.configs?.[agentSelection.harnessId]?.defaultModel?.trim() || undefined
    const reasoningEffort = templatePlan ? (templatePlan.reasoningEffort ?? undefined) : reasoningOverride || undefined
    const sessionName =
      validatedSessionName.value ??
      (rawTask ? cleanSessionTitle(rawTask) || undefined : undefined)

    const hasInitialTask = Boolean(rawTask || promptFile || stagedAttachments.length > 0)
    const winAntigravitySettings =
      agentSelection.harnessId === 'antigravity' && platform === 'win32' && allowAllTools
        ? buildAntigravitySessionSettings({ trustPaths, allowAllTools })
        : null
    let preallocatedCliAgentId: string | undefined
    let antigravitySettingsFile: string | undefined
    if (winAntigravitySettings && deps.profileDataDir) {
      preallocatedCliAgentId = generateUuidV7(now())
      antigravitySettingsFile = writeAntigravitySessionSettingsFile(
        deps.profileDataDir(),
        preallocatedCliAgentId,
        winAntigravitySettings,
      )
    }

    if (agentSelection.versionStatus === 'untested' && agentSelection.versionWarning) {
      log.warn('starting CLI agent on untested harness version', {
        harnessId: agentSelection.harnessId,
        cliVersion: agentSelection.version ?? null,
        warning: agentSelection.versionWarning,
      })
    } else if (agentSelection.version) {
      log.info('starting CLI agent', {
        harnessId: agentSelection.harnessId,
        cliVersion: agentSelection.version,
        cliVersionStatus: agentSelection.versionStatus ?? null,
      })
    }

    const openOptions: TerminalAgentOpenOptions = {
      ...(agentSelection.hooks ? { hooks: agentSelection.hooks } : {}),
      ...(preallocatedCliAgentId ? { cliAgentId: preallocatedCliAgentId } : {}),
      harnessId: agentSelection.harnessId,
      repoPath: resolvedRepo.mainRepoPath,
      worktreePath: targetWorktreePath,
      branch: targetBranch,
      task: rawTask || null,
      sessionName: sessionName ?? null,
      harnessSessionId: null,
      initialStatus: 'idle',
      initialActivity: 'Starting…',
      launch: {
        agentName: agentSelection.agentName,
        ...(agentSelection.customCommand ? { customCommand: agentSelection.customCommand } : {}),
        setupCommands,
        allowAllTools,
        model: model ?? null,
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(trustPaths ? { trustPaths: [...trustPaths] } : {}),
        ...(antigravitySettingsFile ? { antigravitySettingsFile } : {}),
        ...(stagedAttachments.length > 0 ? { attachments: stagedAttachments } : {}),
        ...(promptFile ? { promptFile } : {}),
        resumed: false,
        origin,
        ...(launchedByBotId !== null ? { launchedByBotId } : {}),
        managedWorktree: useNewWorktree,
        ...(agentSelection.version !== undefined ? { cliVersion: agentSelection.version } : {}),
        ...(agentSelection.versionStatus !== undefined ? { cliVersionStatus: agentSelection.versionStatus } : {}),
        ...(templatePlan ? { template: templatePlan.provenance } : {}),
      },
    }

    let handle: Awaited<ReturnType<typeof deps.terminal.api.open>>
    try {
      handle = await deps.terminal.api.open(targetCwd, { cols: 80, rows: 24 }, openOptions)
    } catch (error) {
      if (preallocatedCliAgentId && deps.profileDataDir) {
        cleanupSessionRuntimeDir(deps.profileDataDir(), preallocatedCliAgentId)
      }
      throw error
    }
    const cliAgentId = handle.cliAgentId ?? deps.cliAgents.getAgentIdForTerminal(handle.id)
    if (!cliAgentId) {
      deps.terminal.closeWithReason(handle.id, 'registration_failed', { broadcastExit: false })
      if (preallocatedCliAgentId && deps.profileDataDir) {
        cleanupSessionRuntimeDir(deps.profileDataDir(), preallocatedCliAgentId)
      }
      throw new CliAgentRuntimeError('operation_failed', 'Failed to register CLI agent session in opengit.sqlite.')
    }

    let artifacts: MaterializedTemplateArtifacts | null = null
    if (templatePlan && templateNeedsSessionArtifacts(templatePlan)) {
      if (!deps.profileDataDir) {
        deps.terminal.closeWithReason(handle.id, 'artifact_materialization_failed', { broadcastExit: false })
        throw new CliAgentRuntimeError(
          'operation_failed',
          'Cannot materialize template session artifacts: profile data directory is not configured.',
        )
      }
      try {
        artifacts = materializeTemplateSessionArtifacts(deps.profileDataDir(), cliAgentId, templatePlan)
      } catch (error) {
        deps.terminal.closeWithReason(handle.id, 'artifact_materialization_failed', { broadcastExit: false })
        cleanupSessionRuntimeDir(deps.profileDataDir(), cliAgentId)
        throw mapPreflightError(error)
      }
    }

    // Re-stage Antigravity Windows settings file if template materialization recreated sessionDir
    // or if the terminal mock assigned a different cliAgentId than preallocatedCliAgentId.
    if (winAntigravitySettings && deps.profileDataDir) {
      if (preallocatedCliAgentId && preallocatedCliAgentId !== cliAgentId) {
        cleanupSessionRuntimeDir(deps.profileDataDir(), preallocatedCliAgentId)
      }
      if (artifacts || preallocatedCliAgentId !== cliAgentId) {
        antigravitySettingsFile = writeAntigravitySessionSettingsFile(
          deps.profileDataDir(),
          cliAgentId,
          winAntigravitySettings,
        )
      }
    }

    const startupCommand = buildSessionCommand(
      {
        task: effectiveTask,
        sessionName,
        agent: agentSelection.harnessId,
        command: agentSelection.customCommand ?? '',
        setup: setupText,
        attachments: stagedAttachments,
        promptFile,
      },
      handle.agentStatus?.settings,
      {
        cwd: targetCwd,
        platform,
        allowAllTools,
        trustPaths,
        ...(antigravitySettingsFile ? { antigravitySettingsFile } : {}),
        model,
        reasoningEffort,
        ...(artifacts?.systemPromptFile ? { systemPromptFile: artifacts.systemPromptFile } : {}),
        ...(artifacts?.skillsDir ? { skillsDir: artifacts.skillsDir } : {}),
        ...(artifacts?.mcpConfigFile ? { mcpConfigFile: artifacts.mcpConfigFile } : {}),
        ...(artifacts?.strictMcpConfig !== undefined ? { strictMcpConfig: artifacts.strictMcpConfig } : {}),
      },
    )

    const hasStartupCommand = Boolean(startupCommand.trim())
    const initialStartupState: CliAgentStartupState = hasStartupCommand
      ? 'starting'
      : hasInitialTask || agentSelection.harnessId !== CUSTOM_AGENT
        ? 'booting'
        : 'ready'

    const binding: LiveCliAgentBinding = {
      cliAgentId,
      terminalId: handle.id,
      shell: handle.shell,
      harnessId: agentSelection.harnessId,
      agentName: agentSelection.agentName,
      repoPath: resolvedRepo.mainRepoPath,
      worktreePath: targetWorktreePath,
      cwd: targetCwd,
      branch: targetBranch,
      task: rawTask,
      ...(sessionName ? { sessionName } : {}),
      ...(agentSelection.hooks ? { hooks: agentSelection.hooks } : {}),
      ...(handle.agentStatus?.settings ? { agentStatusSettings: handle.agentStatus.settings } : {}),
      origin,
      launchedByBotId,
      resumed: false,
      liveActivity: null,
      liveDetail: hasStartupCommand ? 'Starting shell…' : hasInitialTask ? 'Starting agent…' : 'Waiting for a task',
      liveUpdatedAt: now(),
      startupState: initialStartupState,
      pendingInitialTask: hasInitialTask,
      initialTaskStarted: false,
      pendingFollowUpTurn: false,
      followUpTurnStarted: false,
      hasSeenHook: false,
      hasSeenReadyHook: false,
      turnBaselineSeq: 0,
      latestTurnCompletedSeq: 0,
    }
    liveByAgentId.set(cliAgentId, binding)
    liveByTerminalId.set(handle.id, binding)

    if (hasStartupCommand) {
      const runHandle = deps.terminal.runWhenReady(handle.id, startupCommand, {
        fallbackMs: deps.timings?.runWhenReadyFallbackMs,
        settleMs: deps.timings?.runWhenReadySettleMs,
      })
      try {
        await runHandle.promise
      } catch (error) {
        if (deps.terminal.isLive(handle.id)) {
          deps.terminal.closeWithReason(handle.id, 'startup_failed', { broadcastExit: false })
        }
        if (deps.profileDataDir) {
          cleanupSessionRuntimeDir(deps.profileDataDir(), cliAgentId)
        }
        if (liveByAgentId.get(cliAgentId)?.terminalId === handle.id) {
          liveByAgentId.delete(cliAgentId)
        }
        liveByTerminalId.delete(handle.id)
        const failedRecord = await deps.cliAgents.cliAgentsApi.get(cliAgentId).catch(() => null)
        const reasonText = error instanceof Error ? error.message : String(error)
        const exitParts: string[] = []
        if (failedRecord?.exitCode !== null && failedRecord?.exitCode !== undefined) {
          exitParts.push(`exitCode=${failedRecord.exitCode}`)
        }
        if (failedRecord?.exitReason) exitParts.push(`exitReason=${failedRecord.exitReason}`)
        const exitSuffix = exitParts.length > 0 ? `, ${exitParts.join(', ')}` : ''
        throw new CliAgentRuntimeError(
          'operation_failed',
          `CLI agent ${agentSelection.agentName} failed during startup before its launch command could be issued (cliAgentId: ${cliAgentId}, terminalId: ${handle.id}${exitSuffix}): ${reasonText}`,
          {
            cliAgentId,
            terminalId: handle.id,
            harnessId: agentSelection.harnessId,
            repoPath: resolvedRepo.mainRepoPath,
            worktreePath: targetWorktreePath,
            cwd: targetCwd,
            branch: targetBranch,
            exitCode: failedRecord?.exitCode ?? null,
            exitReason: failedRecord?.exitReason ?? null,
          },
        )
      }
    }

    if (liveByAgentId.get(cliAgentId) === binding && binding.startupState === 'starting') {
      const isCustomInteractive = !hasInitialTask && agentSelection.harnessId === CUSTOM_AGENT
      binding.startupState = isCustomInteractive ? 'ready' : 'booting'
      binding.liveDetail = isCustomInteractive ? 'Waiting for a task' : 'Starting agent…'
      binding.liveUpdatedAt = now()
      deps.cliAgents.markStartupIssued(cliAgentId, {
        working: hasInitialTask,
        detail: binding.liveDetail,
      })
      notifyWaiters(cliAgentId, 'updated')
    } else if (!hasStartupCommand && hasInitialTask && liveByAgentId.get(cliAgentId) === binding && !binding.hasSeenHook) {
      deps.cliAgents.markStartupIssued(cliAgentId, {
        working: true,
        detail: 'Starting agent…',
      })
    }

    deps.eventBus?.publish('cliAgent.launched', toLaunchEvent(binding))

    const record = await deps.cliAgents.cliAgentsApi.get(cliAgentId)
    const derived = record
      ? deriveRuntimeSessionState(record, {
          live: isLiveTerminal(cliAgentId) !== null,
          liveActivity: binding.liveActivity,
          liveDetail: binding.liveDetail,
          startupState: binding.startupState,
          pendingTurn: binding.pendingInitialTask || binding.pendingFollowUpTurn,
        })
      : null
    return {
      cliAgentId,
      terminalId: handle.id,
      shell: handle.shell,
      harnessId: agentSelection.harnessId,
      agentName: agentSelection.agentName,
      repoPath: resolvedRepo.mainRepoPath,
      worktreePath: targetWorktreePath,
      cwd: targetCwd,
      branch: targetBranch,
      task: record?.task ?? (rawTask || null),
      sessionName: record?.sessionName ?? sessionName ?? null,
      harnessSessionId: record?.harnessSessionId ?? null,
      status: derived ? derived.status : hasInitialTask ? 'working' : 'idle',
      activity: derived ? derived.activity : record?.activity ?? null,
      origin,
      launchedByBotId,
      resumed: false,
      config: record?.config ?? null,
      ...(pluginNotice ? { pluginNotice } : {}),
      ...(handle.agentStatus ? { agentStatus: handle.agentStatus } : {}),
    }
  }

  async function sendMessage(
    cliAgentId: string,
    text: string,
    caller: CliAgentCaller,
  ): Promise<SendCliAgentMessageResult> {
    if (!caller || (caller.kind !== 'owner' && caller.kind !== 'bot')) {
      throw new CliAgentRuntimeError('access_denied', 'Trusted caller identity is required.')
    }
    const trimmedId = typeof cliAgentId === 'string' ? cliAgentId.trim() : ''
    if (!trimmedId) {
      throw new CliAgentRuntimeError('invalid_input', 'cliAgentId is required.')
    }
    const rawText = typeof text === 'string' ? text : ''
    if (!rawText.trim()) {
      throw new CliAgentRuntimeError('invalid_input', 'Message text must be non-empty.')
    }

    const record = await deps.cliAgents.cliAgentsApi.get(trimmedId)
    if (!record) {
      throw new CliAgentRuntimeError('not_found', `CLI agent session "${trimmedId}" was not found.`, {
        cliAgentId: trimmedId,
      })
    }
    assertBotAuthorizedForRecord(record, caller, 'send messages to')

    const binding = isLiveTerminal(trimmedId)
    const resumableInfo = isResumable(record)
    if (record.endedAt !== null || !binding) {
      throw new CliAgentRuntimeError(
        'ended',
        `CLI agent session "${trimmedId}" has ended and is not live.${
          resumableInfo.resumable ? ' Use resume_cli_agent to resume this session.' : ''
        }`,
        {
          cliAgentId: trimmedId,
          status: 'ended',
          lifecycle: 'ended',
          live: false,
          resumable: resumableInfo.resumable,
          ...(resumableInfo.reason ? { resumableReason: resumableInfo.reason } : {}),
        },
      )
    }

    // For non-hook harnesses, check whether a recorded transcript turn completion has already settled a pending turn.
    if (!binding.hasSeenHook && (binding.pendingInitialTask || binding.pendingFollowUpTurn)) {
      const latestTurn = await latestTurnCompletionOf(trimmedId)
      if (latestTurn) applyTurnCompletionToBinding(binding, latestTurn)
    }

    const currentRecord = (await deps.cliAgents.cliAgentsApi.get(trimmedId)) ?? record
    const pendingTurn = binding.pendingInitialTask || binding.pendingFollowUpTurn

    if (binding.startupState === 'starting' || (binding.startupState === 'booting' && !pendingTurn)) {
      throw new CliAgentRuntimeError(
        'starting',
        `CLI agent session "${trimmedId}" is still starting and not ready for input yet (${binding.liveDetail ?? currentRecord.activity ?? binding.startupState}). Wait for it to become ready with wait_cli_agent before sending a message.`,
        {
          cliAgentId: trimmedId,
          status: currentRecord.status,
          lifecycle: 'starting',
          startupState: binding.startupState,
          live: true,
          liveActivity: binding.liveActivity,
          activity: binding.liveDetail ?? currentRecord.activity,
          resumable: resumableInfo.resumable,
          ...(resumableInfo.reason ? { resumableReason: resumableInfo.reason } : {}),
        },
      )
    }

    if (binding.liveActivity === 'waiting') {
      throw new CliAgentRuntimeError(
        'waiting',
        `CLI agent session "${trimmedId}" is waiting for interactive user approval (${binding.liveDetail ?? currentRecord.activity ?? 'waiting'}). Follow-up prompts cannot be sent while waiting on interactive approval.`,
        {
          cliAgentId: trimmedId,
          status: 'working',
          lifecycle: 'working',
          startupState: binding.startupState,
          live: true,
          liveActivity: 'waiting',
          activity: binding.liveDetail ?? currentRecord.activity,
          resumable: resumableInfo.resumable,
        },
      )
    }

    if (
      pendingTurn ||
      currentRecord.status === 'working' ||
      binding.liveActivity === 'working' ||
      sendingLocks.has(trimmedId)
    ) {
      const reasonDetail = binding.pendingInitialTask
        ? binding.liveDetail ?? currentRecord.activity ?? 'initial task pending'
        : binding.liveDetail ?? currentRecord.activity ?? 'busy'
      throw new CliAgentRuntimeError(
        'busy',
        `CLI agent session "${trimmedId}" is currently working (${reasonDetail}). Wait for it to become idle with wait_cli_agent before sending another message.`,
        {
          cliAgentId: trimmedId,
          status: 'working',
          lifecycle: 'working',
          startupState: binding.startupState,
          pendingInitialTask: binding.pendingInitialTask,
          live: true,
          liveActivity: binding.liveActivity ?? 'working',
          activity: binding.liveDetail ?? currentRecord.activity,
          resumable: resumableInfo.resumable,
        },
      )
    }

    sendingLocks.add(trimmedId)
    try {
      const latestTurn = await latestTurnCompletionOf(trimmedId)
      if (latestTurn && latestTurn.eventSeq > binding.turnBaselineSeq) {
        binding.turnBaselineSeq = latestTurn.eventSeq
      }
      if (binding.latestTurnCompletedSeq > binding.turnBaselineSeq) {
        binding.turnBaselineSeq = binding.latestTurnCompletedSeq
      }
      // Mark working BEFORE writing to PTY so a fast harness reply cannot race
      // ahead of markPromptSubmitted and so an immediate wait_cli_agent always waits.
      binding.pendingFollowUpTurn = true
      binding.followUpTurnStarted = false
      binding.liveActivity = 'working'
      binding.liveDetail = 'Prompt submitted'
      binding.liveUpdatedAt = now()
      const marked = deps.cliAgents.markPromptSubmitted(trimmedId, 'Prompt submitted')
      notifyWaiters(trimmedId, 'updated')
      const written = await deps.terminal.writePrompt(binding.terminalId, rawText, {
        submitDelayMs: deps.timings?.promptSubmitDelayMs,
      })
      if (!written) {
        binding.pendingFollowUpTurn = false
        throw new CliAgentRuntimeError('ended', `CLI agent terminal for "${trimmedId}" closed before the message could be delivered.`, {
          cliAgentId: trimmedId,
          status: 'ended',
          lifecycle: 'ended',
          live: false,
          resumable: resumableInfo.resumable,
        })
      }
      const updated = normalizeCliAgentRecord((await deps.cliAgents.cliAgentsApi.get(trimmedId)) ?? marked ?? currentRecord)
      const stillLive = isLiveTerminal(trimmedId) !== null && updated.endedAt === null
      const derived = deriveRuntimeSessionState(updated, {
        live: stillLive,
        liveActivity: stillLive ? binding.liveActivity : null,
        liveDetail: stillLive ? binding.liveDetail : null,
        startupState: stillLive ? binding.startupState : null,
        pendingTurn: stillLive ? (binding.pendingInitialTask || binding.pendingFollowUpTurn) : false,
      })
      return {
        cliAgentId: trimmedId,
        terminalId: binding.terminalId,
        accepted: true,
        status: derived.status,
        activity: derived.activity,
        liveActivity: derived.liveActivity,
      }
    } finally {
      sendingLocks.delete(trimmedId)
    }
  }

  async function waitForResumeReady(agentId: string, timeoutMs: number, fallbackMs: number): Promise<void> {
    const binding = liveByAgentId.get(agentId)
    if (!binding) return
    if (binding.hasSeenReadyHook) return

    const effectiveTimeoutMs = binding.harnessId === CUSTOM_AGENT ? Math.min(timeoutMs, fallbackMs) : timeoutMs
    await new Promise<void>((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(hardTimer)
        waiters.delete(onEvent)
        resolve()
      }
      const onEvent = (event: { agentId: string; kind: 'updated' | 'exited' }) => {
        if (event.agentId !== agentId) return
        const current = liveByAgentId.get(agentId)
        if (event.kind === 'exited' || !current || current.hasSeenReadyHook) {
          finish()
        }
      }
      waiters.add(onEvent)
      const hardTimer = setTimeout(finish, Math.max(0, effectiveTimeoutMs))
    })
  }

  async function resumeSession(input: ResumeCliAgentInput, caller: CliAgentCaller): Promise<CliAgentLaunchResult> {
    if (!caller || (caller.kind !== 'owner' && caller.kind !== 'bot')) {
      throw new CliAgentRuntimeError('access_denied', 'Trusted caller identity is required.')
    }
    const callerOrigin: CliAgentLaunchOrigin = caller.kind === 'bot' ? 'bot' : 'user'
    const callerBotId = caller.kind === 'bot' ? caller.botId.trim() : null
    if (callerOrigin === 'bot' && !callerBotId) {
      throw new CliAgentRuntimeError('access_denied', 'Trusted bot identity is required.')
    }
    enforceBotConcurrencyCap(callerOrigin, callerBotId)

    let harnessId: string
    let harnessSessionId: string
    let cwd: string
    let repoPath: string
    let worktreePath: string | null = null
    let branch: string | null = null
    let task = ''
    let sessionName: string | undefined
    let targetRecord: CliAgentRecord | null = null
    let previousCliAgentId: string | null = null
    let preferredAgentName: string | undefined

    if (input.cliAgentId?.trim()) {
      const sourceId = input.cliAgentId.trim()
      const record = await deps.cliAgents.cliAgentsApi.get(sourceId)
      if (!record) {
        throw new CliAgentRuntimeError('not_found', `CLI agent session "${sourceId}" was not found.`, {
          cliAgentId: sourceId,
        })
      }
      assertBotAuthorizedForRecord(record, caller, 'resume')
      if (record.endedAt === null && isLiveTerminal(sourceId)) {
        throw new CliAgentRuntimeError(
          'busy',
          `CLI agent session "${sourceId}" is already live. Use send_cli_agent_message instead of resume_cli_agent.`,
          { cliAgentId: sourceId, status: record.status, live: true },
        )
      }
      const resumableCheck = isResumable(record)
      if (!resumableCheck.resumable) {
        throw new CliAgentRuntimeError(
          'not_resumable',
          `CLI agent session "${sourceId}" cannot be resumed: ${resumableCheck.reason ?? 'not resumable'}`,
          { cliAgentId: sourceId, reason: resumableCheck.reason },
        )
      }
      targetRecord = record
      previousCliAgentId = record.id
      harnessId = record.harnessId
      harnessSessionId = record.harnessSessionId!.trim()
      cwd = record.cwd
      repoPath = record.repoPath
      worktreePath = record.worktreePath
      branch = record.branch
      task = record.task ?? ''
      sessionName = record.sessionName ?? undefined
      preferredAgentName = record.config?.agentName
    } else if (input.savedSession) {
      if (caller.kind === 'bot') {
        throw new CliAgentRuntimeError(
          'invalid_input',
          'Bots must resume sessions by cliAgentId.',
        )
      }
      const saved = input.savedSession
      harnessId = saved.agentId
      harnessSessionId = saved.sessionId.trim()
      cwd = saved.cwd
      repoPath = saved.repoPath
      task = saved.task ?? ''
      const savedSessionName = saved.sessionName ? normalizeSessionName(saved.sessionName) || undefined : undefined
      sessionName = savedSessionName
      preferredAgentName = saved.agentName

      // Resolve an existing persisted record by (cwd, harnessId, harnessSessionId)
      // (preferring the latest matching ended record) so resuming reopens the same session
      // instead of creating a duplicate entry. Only fall back to creating a new record when
      // no matching record exists (legacy / plain-terminal edge case).
      if (harnessId.trim() && harnessSessionId && cwd.trim()) {
        const candidates = deps.cliAgents
          .findByHarnessSession(harnessId.trim(), harnessSessionId)
          .filter((candidate) => sameCanonicalPath(candidate.cwd, cwd))
        const liveMatch = candidates.find((candidate) => candidate.endedAt === null && isLiveTerminal(candidate.id))
        if (liveMatch) {
          throw new CliAgentRuntimeError(
            'busy',
            `CLI agent session "${liveMatch.id}" is already live. Use send_cli_agent_message instead of resume_cli_agent.`,
            { cliAgentId: liveMatch.id, status: liveMatch.status, live: true },
          )
        }
        const matched = candidates[0] ?? null
        if (matched) {
          targetRecord = matched
          previousCliAgentId = matched.id
          repoPath = matched.repoPath || repoPath
          worktreePath = matched.worktreePath
          branch = matched.branch
          task = matched.task ?? task
          sessionName = savedSessionName || matched.sessionName || undefined
          preferredAgentName = matched.config?.agentName || saved.agentName
        }
      }
    } else {
      throw new CliAgentRuntimeError('invalid_input', 'cliAgentId is required.')
    }

    if (!harnessSessionId) {
      throw new CliAgentRuntimeError('not_resumable', 'Session has no harness session id to resume.')
    }
    if (!existsSync(cwd) || !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
      throw new CliAgentRuntimeError('not_resumable', `Session working directory no longer exists: "${cwd}".`, { cwd })
    }

    const agentSelection = await validateAgentSelection(harnessId)
    const known = findAgentById(agentSelection.harnessId)
    if (!known) {
      throw new CliAgentRuntimeError('not_resumable', `Agent "${harnessId}" does not support resuming sessions.`)
    }

    // Preflight frozen template revision BEFORE opening PTY or mutating session state (FR-5, FR-10).
    let frozenTemplatePlan: PreflightedTemplatePlan | null = null
    const existingTemplateProv = targetRecord?.config?.template ?? null
    if (existingTemplateProv) {
      const templatesService = requireTemplatesService()
      const frozenRevision = templatesService.getRevisionById(existingTemplateProv.revisionId)
      if (!frozenRevision) {
        throw new CliAgentRuntimeError(
          'not_resumable',
          `Cannot resume session "${targetRecord!.id}": frozen template revision "${existingTemplateProv.revisionId}" is missing.`,
          { cliAgentId: targetRecord!.id, revisionId: existingTemplateProv.revisionId },
        )
      }
      try {
        frozenTemplatePlan = await preflightTemplateRevision(frozenRevision, deps.templateResources ?? {})
      } catch (error) {
        throw mapPreflightError(error)
      }
    }

    // Owner resume of a bot-launched templated session preserves original origin/launchedByBotId/provenance (FR-5/FR-10).
    const preserveBotProvenance = Boolean(existingTemplateProv && targetRecord?.config?.origin === 'bot')
    const effectiveOrigin: CliAgentLaunchOrigin = preserveBotProvenance ? 'bot' : callerOrigin
    const effectiveLaunchedByBotId: string | null = preserveBotProvenance
      ? (targetRecord?.config?.launchedByBotId ?? null)
      : callerBotId

    // Refresh canonical repo/worktree/branch info when cwd is a git checkout.
    const inspected = await deps.repos.inspect(cwd).catch(() => null)
    if (inspected) {
      repoPath = inspected.mainWorktreePath ?? inspected.path
      worktreePath = inspected.isLinkedWorktree ? inspected.path : null
      const wtStatus = await deps.git.status(cwd).catch(() => null)
      if (wtStatus?.head && (wtStatus.head.type === 'branch' || wtStatus.head.type === 'unborn')) {
        branch = wtStatus.head.name
      }
    }

    const settings = await deps.app.getSettings()
    const trustPaths = (
      await deps.app.trustAgentWorkspace(known.id, cwd).catch(() => ({ paths: [cwd] }))
    ).paths
    const pluginNotice = await ensureAgentPluginMain(known.id, settings)
    const allowAllTools = Boolean(settings.agents?.configs?.[known.id]?.allowAllTools)
    const displayName = preferredAgentName || known.name
    const resumedStatus = resumedAgentStatus()
    const effectiveModel = frozenTemplatePlan
      ? frozenTemplatePlan.model
      : (targetRecord?.config?.model ?? undefined)
    const effectiveReasoningEffort = frozenTemplatePlan
      ? (frozenTemplatePlan.reasoningEffort ?? undefined)
      : (targetRecord?.config?.reasoningEffort ?? undefined)

    const winAntigravitySettings =
      known.id === 'antigravity' && platform === 'win32' && allowAllTools
        ? buildAntigravitySessionSettings({ trustPaths, allowAllTools })
        : null
    let preallocatedCliAgentId: string | undefined
    let stagedSettingsSessionId: string | undefined
    let antigravitySettingsFile: string | undefined
    if (winAntigravitySettings && deps.profileDataDir) {
      stagedSettingsSessionId = targetRecord?.id ?? generateUuidV7(now())
      if (!targetRecord) preallocatedCliAgentId = stagedSettingsSessionId
      antigravitySettingsFile = writeAntigravitySessionSettingsFile(
        deps.profileDataDir(),
        stagedSettingsSessionId,
        winAntigravitySettings,
      )
    }

    if (agentSelection.versionStatus === 'untested' && agentSelection.versionWarning) {
      log.warn('resuming CLI agent on untested harness version', {
        harnessId: known.id,
        cliVersion: agentSelection.version ?? null,
        warning: agentSelection.versionWarning,
      })
    } else if (agentSelection.version) {
      log.info('resuming CLI agent', {
        harnessId: known.id,
        cliVersion: agentSelection.version,
        cliVersionStatus: agentSelection.versionStatus ?? null,
      })
    }

    const openOptions: TerminalAgentOpenOptions = {
      ...(known.hooks ? { hooks: known.hooks } : {}),
      ...(preallocatedCliAgentId ? { cliAgentId: preallocatedCliAgentId } : {}),
      harnessId: known.id,
      repoPath,
      worktreePath,
      branch,
      task: task || null,
      sessionName: sessionName ?? null,
      harnessSessionId,
      initialStatus: 'idle',
      initialActivity: 'Starting…',
      ...(targetRecord ? { resumeCliAgentId: targetRecord.id } : {}),
      launch: {
        agentName: displayName,
        setupCommands: [],
        allowAllTools,
        model: effectiveModel ?? null,
        ...(effectiveReasoningEffort ? { reasoningEffort: effectiveReasoningEffort } : {}),
        trustPaths: [...trustPaths],
        ...(antigravitySettingsFile ? { antigravitySettingsFile } : {}),
        resumed: true,
        origin: effectiveOrigin,
        ...(effectiveLaunchedByBotId !== null ? { launchedByBotId: effectiveLaunchedByBotId } : {}),
        ...(typeof targetRecord?.config?.managedWorktree === 'boolean'
          ? { managedWorktree: targetRecord.config.managedWorktree }
          : {}),
        ...(agentSelection.version !== undefined ? { cliVersion: agentSelection.version } : {}),
        ...(agentSelection.versionStatus !== undefined ? { cliVersionStatus: agentSelection.versionStatus } : {}),
        ...(frozenTemplatePlan ? { template: frozenTemplatePlan.provenance } : {}),
      },
    }

    const baselineTurnSeq = targetRecord ? ((await latestTurnCompletionOf(targetRecord.id))?.eventSeq ?? 0) : 0
    let handle: Awaited<ReturnType<typeof deps.terminal.api.open>>
    try {
      handle = await deps.terminal.api.open(cwd, { cols: 80, rows: 24 }, openOptions)
    } catch (error) {
      if (stagedSettingsSessionId && deps.profileDataDir) {
        cleanupSessionRuntimeDir(deps.profileDataDir(), stagedSettingsSessionId)
      }
      throw error
    }
    const cliAgentId = handle.cliAgentId ?? deps.cliAgents.getAgentIdForTerminal(handle.id)
    if (!cliAgentId) {
      deps.terminal.closeWithReason(handle.id, 'registration_failed', { broadcastExit: false })
      if (stagedSettingsSessionId && deps.profileDataDir) {
        cleanupSessionRuntimeDir(deps.profileDataDir(), stagedSettingsSessionId)
      }
      throw new CliAgentRuntimeError('operation_failed', 'Failed to register resumed CLI agent session.')
    }

    let artifacts: MaterializedTemplateArtifacts | null = null
    if (frozenTemplatePlan && templateNeedsSessionArtifacts(frozenTemplatePlan)) {
      if (!deps.profileDataDir) {
        deps.terminal.closeWithReason(handle.id, 'artifact_materialization_failed', { broadcastExit: false })
        throw new CliAgentRuntimeError(
          'operation_failed',
          'Cannot materialize template session artifacts on resume: profile data directory is not configured.',
        )
      }
      try {
        artifacts = materializeTemplateSessionArtifacts(deps.profileDataDir(), cliAgentId, frozenTemplatePlan)
      } catch (error) {
        deps.terminal.closeWithReason(handle.id, 'artifact_materialization_failed', { broadcastExit: false })
        cleanupSessionRuntimeDir(deps.profileDataDir(), cliAgentId)
        throw mapPreflightError(error)
      }
    }

    if (winAntigravitySettings && deps.profileDataDir) {
      if (stagedSettingsSessionId && stagedSettingsSessionId !== cliAgentId) {
        cleanupSessionRuntimeDir(deps.profileDataDir(), stagedSettingsSessionId)
      }
      if (artifacts || stagedSettingsSessionId !== cliAgentId) {
        antigravitySettingsFile = writeAntigravitySessionSettingsFile(
          deps.profileDataDir(),
          cliAgentId,
          winAntigravitySettings,
        )
      }
    }

    const resumeCommand = buildResumeSessionCommand(known.id, harnessSessionId, handle.agentStatus?.settings, {
      allowAllTools,
      trustPaths,
      ...(antigravitySettingsFile ? { antigravitySettingsFile } : {}),
      platform,
      model: effectiveModel,
      reasoningEffort: effectiveReasoningEffort,
      ...(artifacts?.systemPromptFile ? { systemPromptFile: artifacts.systemPromptFile } : {}),
      ...(artifacts?.skillsDir ? { skillsDir: artifacts.skillsDir } : {}),
      ...(artifacts?.mcpConfigFile ? { mcpConfigFile: artifacts.mcpConfigFile } : {}),
      ...(artifacts?.strictMcpConfig !== undefined ? { strictMcpConfig: artifacts.strictMcpConfig } : {}),
    })
    if (!resumeCommand) {
      deps.terminal.closeWithReason(handle.id, 'resume_command_failed', { broadcastExit: false })
      if (deps.profileDataDir) cleanupSessionRuntimeDir(deps.profileDataDir(), cliAgentId)
      throw new CliAgentRuntimeError('not_resumable', `Could not construct resume command for "${known.name}".`)
    }

    const binding: LiveCliAgentBinding = {
      cliAgentId,
      terminalId: handle.id,
      shell: handle.shell,
      harnessId: known.id,
      agentName: displayName,
      repoPath,
      worktreePath,
      cwd,
      branch,
      task,
      ...(sessionName ? { sessionName } : {}),
      harnessSessionId,
      ...(known.hooks ? { hooks: known.hooks } : {}),
      ...(handle.agentStatus?.settings ? { agentStatusSettings: handle.agentStatus.settings } : {}),
      origin: effectiveOrigin,
      launchedByBotId: effectiveLaunchedByBotId,
      resumed: true,
      liveActivity: null,
      liveDetail: 'Starting shell…',
      liveUpdatedAt: now(),
      startupState: 'starting',
      pendingInitialTask: false,
      initialTaskStarted: false,
      pendingFollowUpTurn: false,
      followUpTurnStarted: false,
      hasSeenHook: false,
      hasSeenReadyHook: false,
      turnBaselineSeq: baselineTurnSeq,
      latestTurnCompletedSeq: baselineTurnSeq,
    }
    const priorBinding = liveByAgentId.get(cliAgentId)
    if (priorBinding && priorBinding.terminalId !== handle.id) {
      liveByTerminalId.delete(priorBinding.terminalId)
    }
    liveByAgentId.set(cliAgentId, binding)
    liveByTerminalId.set(handle.id, binding)

    const runHandle = deps.terminal.runWhenReady(handle.id, resumeCommand, {
      fallbackMs: deps.timings?.runWhenReadyFallbackMs,
      settleMs: deps.timings?.runWhenReadySettleMs,
    })
    try {
      await runHandle.promise
    } catch (error) {
      if (deps.terminal.isLive(handle.id)) {
        deps.terminal.closeWithReason(handle.id, 'startup_failed', { broadcastExit: false })
      }
      if (deps.profileDataDir) {
        cleanupSessionRuntimeDir(deps.profileDataDir(), cliAgentId)
      }
      if (liveByAgentId.get(cliAgentId)?.terminalId === handle.id) {
        liveByAgentId.delete(cliAgentId)
      }
      liveByTerminalId.delete(handle.id)
      const failedRecord = await deps.cliAgents.cliAgentsApi.get(cliAgentId).catch(() => null)
      const reasonText = error instanceof Error ? error.message : String(error)
      const exitParts: string[] = []
      if (failedRecord?.exitCode !== null && failedRecord?.exitCode !== undefined) {
        exitParts.push(`exitCode=${failedRecord.exitCode}`)
      }
      if (failedRecord?.exitReason) exitParts.push(`exitReason=${failedRecord.exitReason}`)
      const exitSuffix = exitParts.length > 0 ? `, ${exitParts.join(', ')}` : ''
      throw new CliAgentRuntimeError(
        'operation_failed',
        `CLI agent ${displayName} failed during resume before its launch command could be issued (cliAgentId: ${cliAgentId}, terminalId: ${handle.id}${exitSuffix}): ${reasonText}`,
        {
          cliAgentId,
          terminalId: handle.id,
          harnessId: known.id,
          repoPath,
          worktreePath,
          cwd,
          branch,
          exitCode: failedRecord?.exitCode ?? null,
          exitReason: failedRecord?.exitReason ?? null,
        },
      )
    }

    if (liveByAgentId.get(cliAgentId) === binding && binding.startupState === 'starting') {
      binding.startupState = 'booting'
      binding.liveDetail = 'Resuming session…'
      binding.liveUpdatedAt = now()
      deps.cliAgents.markStartupIssued(cliAgentId, {
        working: false,
        detail: 'Resuming session…',
      })
      notifyWaiters(cliAgentId, 'updated')
    }

    // Remove paused entry now that a live terminal owns (cwd, agentId, sessionId).
    await deps.savedSessions.removeByIdentity(cwd, known.id, harnessSessionId).catch(() => undefined)
    if (input.savedSession?.cwd && input.savedSession.cwd !== cwd) {
      await deps.savedSessions.removeByIdentity(input.savedSession.cwd, known.id, harnessSessionId).catch(() => undefined)
    }

    deps.eventBus?.publish('cliAgent.launched', toLaunchEvent(binding))

    let messageSent = false
    const initialMessage = typeof input.message === 'string' ? input.message.trim() : ''
    if (initialMessage) {
      await waitForResumeReady(
        cliAgentId,
        deps.timings?.resumeMessageReadyTimeoutMs ?? 5_000,
        deps.timings?.resumeMessageFallbackDelayMs ?? 400,
      )
      if (deps.terminal.isLive(handle.id)) {
        const latestTurn = await latestTurnCompletionOf(cliAgentId)
        if (latestTurn && latestTurn.eventSeq > binding.turnBaselineSeq) {
          binding.turnBaselineSeq = latestTurn.eventSeq
        }
        if (binding.latestTurnCompletedSeq > binding.turnBaselineSeq) {
          binding.turnBaselineSeq = binding.latestTurnCompletedSeq
        }
        if (binding.startupState !== 'ready') {
          binding.startupState = 'ready'
        }
        // Mark working BEFORE writing to PTY so a fast harness reply cannot race
        // ahead of markPromptSubmitted and so an immediate wait_cli_agent always waits.
        binding.pendingFollowUpTurn = true
        binding.followUpTurnStarted = false
        binding.liveActivity = 'working'
        binding.liveDetail = 'Prompt submitted'
        binding.liveUpdatedAt = now()
        deps.cliAgents.markPromptSubmitted(cliAgentId, 'Prompt submitted')
        notifyWaiters(cliAgentId, 'updated')
        messageSent = await deps.terminal.writePrompt(handle.id, input.message!, {
          submitDelayMs: deps.timings?.promptSubmitDelayMs,
        })
        if (!messageSent) {
          binding.pendingFollowUpTurn = false
        }
      }
    }

    const record = await deps.cliAgents.cliAgentsApi.get(cliAgentId)
    const stillLive = isLiveTerminal(cliAgentId) !== null
    const derived = record
      ? deriveRuntimeSessionState(record, {
          live: stillLive,
          liveActivity: stillLive ? binding.liveActivity : null,
          liveDetail: stillLive ? binding.liveDetail : null,
          startupState: stillLive ? binding.startupState : null,
          pendingTurn: stillLive ? (binding.pendingInitialTask || binding.pendingFollowUpTurn) : false,
        })
      : null
    return {
      cliAgentId,
      terminalId: handle.id,
      shell: handle.shell,
      harnessId: known.id,
      agentName: displayName,
      repoPath,
      worktreePath,
      cwd,
      branch,
      task: record?.task ?? (task || null),
      sessionName: record?.sessionName ?? sessionName ?? null,
      harnessSessionId: record?.harnessSessionId ?? harnessSessionId,
      status: derived ? derived.status : messageSent ? 'working' : 'idle',
      activity: derived ? derived.activity : record?.activity ?? resumedStatus.detail,
      origin: effectiveOrigin,
      launchedByBotId: effectiveLaunchedByBotId,
      resumed: true,
      previousCliAgentId,
      messageSent,
      config: record?.config ?? null,
      ...(pluginNotice ? { pluginNotice } : {}),
      ...(handle.agentStatus ? { agentStatus: handle.agentStatus } : {}),
    }
  }

  async function stopSession(
    cliAgentId: string,
    options: StopCliAgentOptions | undefined,
    caller: CliAgentCaller,
  ): Promise<StopCliAgentResult> {
    if (!caller || (caller.kind !== 'owner' && caller.kind !== 'bot')) {
      throw new CliAgentRuntimeError('access_denied', 'Trusted caller identity is required.')
    }
    const trimmedId = typeof cliAgentId === 'string' ? cliAgentId.trim() : ''
    if (!trimmedId) {
      throw new CliAgentRuntimeError('invalid_input', 'cliAgentId is required.')
    }
    if (options?.removeWorktree !== undefined && typeof options.removeWorktree !== 'boolean') {
      throw new CliAgentRuntimeError('invalid_input', 'removeWorktree must be a boolean.')
    }
    if (options?.deleteBranch !== undefined && typeof options.deleteBranch !== 'boolean') {
      throw new CliAgentRuntimeError('invalid_input', 'deleteBranch must be a boolean.')
    }
    if (options?.force !== undefined && typeof options.force !== 'boolean') {
      throw new CliAgentRuntimeError('invalid_input', 'force must be a boolean.')
    }

    const removeWorktreeRequested = options?.removeWorktree === true
    if (!removeWorktreeRequested && options?.deleteBranch === true) {
      throw new CliAgentRuntimeError('invalid_input', 'deleteBranch: true requires removeWorktree: true.')
    }
    if (!removeWorktreeRequested && options?.force === true) {
      throw new CliAgentRuntimeError('invalid_input', 'force: true requires removeWorktree: true.')
    }

    const record = await deps.cliAgents.cliAgentsApi.get(trimmedId)
    if (!record) {
      throw new CliAgentRuntimeError('not_found', `CLI agent session "${trimmedId}" was not found.`, {
        cliAgentId: trimmedId,
      })
    }
    assertBotAuthorizedForRecord(record, caller, 'stop')

    const reason = options?.reason?.trim() || 'stopped'

    const stopTargetOnly = async (suppressSavedSession = false): Promise<{
      wasLive: boolean
      terminalId: string | null
      after: CliAgentRecord
    }> => {
      const binding = isLiveTerminal(trimmedId)
      if (!binding) {
        return { wasLive: false, terminalId: null, after: record }
      }
      if (suppressSavedSession) {
        suppressedSaveTerminals.add(binding.terminalId)
      }
      deps.terminal.closeWithReason(binding.terminalId, reason, { broadcastExit: true })
      if (deps.profileDataDir) {
        cleanupSessionRuntimeDir(deps.profileDataDir(), trimmedId)
      }
      if (liveByAgentId.get(trimmedId)?.terminalId === binding.terminalId) {
        liveByAgentId.delete(trimmedId)
      }
      liveByTerminalId.delete(binding.terminalId)
      const after = (await deps.cliAgents.cliAgentsApi.get(trimmedId)) ?? record
      return { wasLive: true, terminalId: binding.terminalId, after }
    }

    // Default stop-only behavior (unchanged).
    if (!removeWorktreeRequested) {
      const binding = isLiveTerminal(trimmedId)
      if (!binding && record.endedAt !== null) {
        const resumableInfo = isResumable(record)
        return {
          cliAgentId: trimmedId,
          alreadyEnded: true,
          stopped: false,
          status: 'ended',
          exitCode: record.exitCode,
          exitReason: record.exitReason,
          resumable: resumableInfo.resumable,
        }
      }
      const { wasLive, after } = await stopTargetOnly(false)
      const resumableInfo = isResumable(after)
      return {
        cliAgentId: trimmedId,
        alreadyEnded: !wasLive,
        stopped: wasLive,
        status: 'ended',
        exitCode: after.exitCode,
        exitReason: after.exitReason ?? reason,
        resumable: resumableInfo.resumable,
      }
    }

    // Combined stop + managed worktree cleanup.
    const deleteBranch = options?.deleteBranch ?? true
    const force = options?.force === true

    const finishWithSkippedCleanup = async (
      skipReason: StopCliAgentCleanupSkippedReason,
      skipMessage: string,
      worktreePath: string | null,
    ): Promise<StopCliAgentResult> => {
      const { wasLive, after } = await stopTargetOnly(false)
      const resumableInfo = isResumable(after)
      return {
        cliAgentId: trimmedId,
        alreadyEnded: !wasLive,
        stopped: wasLive,
        status: 'ended',
        exitCode: after.exitCode,
        exitReason: after.exitReason ?? (wasLive ? reason : null),
        resumable: resumableInfo.resumable,
        cleanupRequested: true,
        worktreeRemoved: false,
        branchDeleted: false,
        branchName: after.branch ?? record.branch,
        worktreePath,
        cleanupSkippedReason: skipReason,
        cleanupSkippedMessage: skipMessage,
      }
    }

    // Ownership check: only remove a managed linked worktree owned by this session.
    // Main checkouts, existing checkouts started via `worktreePath`, and sessions without
    // managed worktree ownership metadata are never removed (even with `force: true`).
    if (!record.worktreePath) {
      const isMainCheckout = Boolean(record.repoPath && sameCanonicalPath(record.cwd, record.repoPath))
      return finishWithSkippedCleanup(
        isMainCheckout ? 'main_checkout' : 'no_managed_worktree',
        isMainCheckout
          ? 'Session ran in the main repository checkout; main checkouts are never removed.'
          : 'Session has no managed linked worktree to remove.',
        null,
      )
    }

    if (record.config?.managedWorktree === false) {
      return finishWithSkippedCleanup(
        'existing_checkout',
        `Session ran in an existing checkout ("${record.worktreePath}") passed via worktreePath rather than a session-managed worktree; worktree and branch were preserved.`,
        record.worktreePath,
      )
    }

    if (record.config?.managedWorktree !== true) {
      return finishWithSkippedCleanup(
        'no_managed_worktree',
        `Session does not own a managed linked worktree ("${record.worktreePath}"); worktree and branch were preserved. Use remove_cli_worktree explicitly to remove a standalone linked worktree.`,
        record.worktreePath,
      )
    }

    // Preflight shared worktree cleanup guards BEFORE stopping the target session.
    // Exclude the target session from the running-agent guard since we are about to stop it,
    // while keeping guards active for any other live CLI agent or built-in chat in that worktree.
    let plan: WorktreeCleanupPlan
    try {
      plan = await inspectWorktreeCleanupPlan({
        repoPath: record.repoPath,
        worktreePath: record.worktreePath,
        deleteBranch,
        deleteRemoteBranches: [],
        force,
        enforceAllGuards: true,
        excludeCliAgentIds: new Set([trimmedId]),
      })
    } catch (error) {
      if (
        error instanceof CliAgentRuntimeError &&
        (error.code === 'main_checkout_rejected' || error.code === 'path_outside_repo' || error.code === 'repo_not_found')
      ) {
        const skipReason: StopCliAgentCleanupSkippedReason =
          error.code === 'main_checkout_rejected' ? 'main_checkout' : 'worktree_not_registered'
        const skipMessage =
          skipReason === 'main_checkout'
            ? 'Target path resolved to the main repository checkout; main checkouts are never removed.'
            : `Worktree "${record.worktreePath}" is not a registered linked worktree of "${record.repoPath}" (it may already have been removed or is unregistered); worktree cleanup skipped.`
        return finishWithSkippedCleanup(skipReason, skipMessage, record.worktreePath)
      }
      throw error
    }

    // For bot callers, verify ownership and active template assignment for EVERY live and resumable
    // session in the target worktree BEFORE stopping any process or mutating Git/files (even with force: true).
    if (caller.kind === 'bot') {
      await assertBotAuthorizedForWorktreeSessions(plan.resolvedRepo.mainRepoPath, plan.targetPath, caller)
    }

    // If preflight guards refuse without force: true, do NOT stop the agent or mutate anything.
    if (plan.refused) {
      const binding = isLiveTerminal(trimmedId)
      const alreadyEnded = !binding && record.endedAt !== null
      return {
        cliAgentId: trimmedId,
        alreadyEnded,
        stopped: false,
        status: alreadyEnded ? 'ended' : 'running',
        exitCode: record.exitCode,
        exitReason: record.exitReason,
        resumable: isResumable(record).resumable,
        cleanupRequested: true,
        refused: true,
        guard: plan.guard,
        worktreeRemoved: false,
        branchDeleted: false,
        branchName: plan.branchName,
        worktreePath: plan.targetPath,
      }
    }

    // Preflight succeeded (or force: true). Stop the target session first, then remove the worktree.
    const { wasLive, terminalId: stoppedTerminalId } = await stopTargetOnly(true)

    try {
      const cleanup = await executeWorktreeCleanupPlan(plan)
      const after = (await deps.cliAgents.cliAgentsApi.get(trimmedId)) ?? record
      const resumableInfo = isResumable(after)
      const hasPartialFailures = cleanup.partialFailures.length > 0
      const cleanupError = hasPartialFailures
        ? cleanup.partialFailures.map((pf) => `${pf.step} (${pf.target}): ${pf.error}`).join('; ')
        : undefined
      return {
        cliAgentId: trimmedId,
        alreadyEnded: !wasLive,
        stopped: wasLive,
        status: 'ended',
        exitCode: after.exitCode,
        exitReason: after.exitReason ?? (wasLive ? reason : null),
        resumable: resumableInfo.resumable,
        cleanupRequested: true,
        worktreeRemoved: cleanup.removed,
        branchDeleted: cleanup.deletedBranch !== null,
        branchName: cleanup.branch,
        worktreePath: cleanup.worktreePath,
        closedCliAgentIds: cleanup.closedCliAgentIds,
        stoppedAgentChats: cleanup.stoppedAgentChats,
        dismissedSavedSessions: cleanup.dismissedSavedSessions,
        clearedPinnedWorktree: cleanup.clearedPinnedWorktree,
        ...(hasPartialFailures
          ? {
              partialFailure: true,
              cleanupError,
              partialFailures: cleanup.partialFailures,
            }
          : {}),
      }
    } catch (cleanupErr) {
      const errMessage = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)
      const worktreeStillExists = existsSync(plan.targetPath)
      const after = (await deps.cliAgents.cliAgentsApi.get(trimmedId)) ?? record
      if (worktreeStillExists && stoppedTerminalId) {
        suppressedSaveTerminals.delete(stoppedTerminalId)
        persistPausedSessionIfResumable(after, stoppedTerminalId)
      }
      const resumableInfo = isResumable(after)
      return {
        cliAgentId: trimmedId,
        alreadyEnded: !wasLive,
        stopped: wasLive,
        status: 'ended',
        exitCode: after.exitCode,
        exitReason: after.exitReason ?? (wasLive ? reason : null),
        resumable: resumableInfo.resumable,
        cleanupRequested: true,
        worktreeRemoved: !worktreeStillExists,
        branchDeleted: false,
        branchName: plan.branchName,
        worktreePath: plan.targetPath,
        partialFailure: true,
        cleanupError: errMessage,
        partialFailures: [
          {
            step: 'remove_worktree',
            target: plan.targetPath,
            error: errMessage,
          },
        ],
      }
    }
  }

  async function waitSession(cliAgentId: string, options: WaitCliAgentOptions = {}): Promise<WaitCliAgentResult> {
    const trimmedId = typeof cliAgentId === 'string' ? cliAgentId.trim() : ''
    if (!trimmedId) {
      throw new CliAgentRuntimeError('invalid_input', 'cliAgentId is required.')
    }
    const initial = await deps.cliAgents.cliAgentsApi.get(trimmedId)
    if (!initial) {
      throw new CliAgentRuntimeError('not_found', `CLI agent session "${trimmedId}" was not found.`, {
        cliAgentId: trimmedId,
      })
    }

    const until = options.until === 'status_change' ? 'status_change' : 'idle_or_ended'
    const timeoutSeconds = Math.max(
      1,
      Math.min(MAX_WAIT_TIMEOUT_SECONDS, Math.floor(options.timeoutSeconds ?? DEFAULT_WAIT_TIMEOUT_SECONDS)),
    )
    const timeoutMs =
      typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs >= 0
        ? options.timeoutMs
        : timeoutSeconds * 1000

    type WaitSnapshot = {
      record: CliAgentRecord
      status: CliAgentRecord['status']
      lifecycle: CliAgentRuntimeLifecycle
      startupState: CliAgentStartupState | null
      pendingTurn: boolean
      activity: string | null
      liveActivity: AgentActivity | null
      liveDetail: string | null
      live: boolean
    }

    const snapshotOf = async (): Promise<WaitSnapshot> => {
      let rec = (await deps.cliAgents.cliAgentsApi.get(trimmedId)) ?? initial
      let binding = isLiveTerminal(trimmedId)
      // If the terminal just disappeared while we were reading SQLite, re-read once
      // so a synchronous `handleTerminalClosed` -> `agent_exited` commit is reflected immediately.
      if (!binding && rec.endedAt === null) {
        const refreshed = await deps.cliAgents.cliAgentsApi.get(trimmedId)
        if (refreshed) rec = refreshed
        binding = isLiveTerminal(trimmedId)
      }
      // For harnesses without status hooks, check whether a new turn completion has been
      // recorded in SQLite (e.g. via transcript sync or direct event append) since the turn started.
      if (binding && rec.endedAt === null && !binding.hasSeenHook && (binding.pendingInitialTask || binding.pendingFollowUpTurn)) {
        const latestTurn = await latestTurnCompletionOf(trimmedId)
        if (latestTurn && applyTurnCompletionToBinding(binding, latestTurn)) {
          rec = (await deps.cliAgents.cliAgentsApi.get(trimmedId)) ?? rec
        }
      }
      return deriveRuntimeSessionState(rec, {
        live: Boolean(binding),
        liveActivity: binding?.liveActivity ?? null,
        liveDetail: binding?.liveDetail ?? null,
        startupState: binding?.startupState ?? null,
        pendingTurn: binding ? binding.pendingInitialTask || binding.pendingFollowUpTurn : false,
      })
    }

    // For non-hook harnesses with a known transcript path, flush transcript updates before
    // capturing initial state so already-completed turns resolve promptly.
    const initialBinding = isLiveTerminal(trimmedId)
    if (
      initialBinding &&
      !initialBinding.hasSeenHook &&
      deps.cliAgents.getSyncStateInfo(trimmedId)?.hasTranscript
    ) {
      await deps.cliAgents.syncAgentTranscript(trimmedId).catch(() => undefined)
    }

    const initialState = await snapshotOf()
    const isIdleOrEnded = (snap: WaitSnapshot): boolean => {
      if (snap.record.endedAt !== null || !snap.live) return true
      if (snap.startupState === 'starting' || snap.startupState === 'booting') return false
      if (snap.pendingTurn) return false
      return snap.status === 'idle' && snap.liveActivity !== 'working' && snap.liveActivity !== 'waiting'
    }
    const hasStatusChanged = (snap: WaitSnapshot): boolean => {
      return (
        snap.status !== initialState.status ||
        snap.lifecycle !== initialState.lifecycle ||
        snap.startupState !== initialState.startupState ||
        snap.pendingTurn !== initialState.pendingTurn ||
        snap.activity !== initialState.activity ||
        snap.record.activity !== initialState.record.activity ||
        snap.record.endedAt !== initialState.record.endedAt ||
        snap.record.lastMessageAt !== initialState.record.lastMessageAt ||
        snap.record.messageCount !== initialState.record.messageCount ||
        snap.liveActivity !== initialState.liveActivity ||
        snap.live !== initialState.live
      )
    }

    let timedOut = false
    let changed = false

    const alreadySatisfied = until === 'idle_or_ended' && isIdleOrEnded(initialState)
    if (!alreadySatisfied && timeoutMs > 0) {
      const defaultGraceMs = Math.min(100, Math.max(10, Math.floor(timeoutMs / 2)))
      const teardownGraceMs = Math.max(0, deps.timings?.teardownGraceMs ?? defaultGraceMs)

      await new Promise<void>((resolve) => {
        let settled = false
        let checking = false
        let queued = false
        let teardownTimer: ReturnType<typeof setTimeout> | null = null
        let transcriptPollTimer: ReturnType<typeof setInterval> | null = null

        const finish = (didTimeout: boolean) => {
          if (settled) return
          settled = true
          timedOut = didTimeout
          clearTimeout(timer)
          if (teardownTimer) {
            clearTimeout(teardownTimer)
            teardownTimer = null
          }
          if (transcriptPollTimer) {
            clearInterval(transcriptPollTimer)
            transcriptPollTimer = null
          }
          waiters.delete(onNotify)
          options.signal?.removeEventListener('abort', onAbort)
          resolve()
        }

        const scheduleTeardownGrace = () => {
          if (teardownTimer) return
          if (teardownGraceMs === 0) {
            finish(false)
            return
          }
          teardownTimer = setTimeout(() => {
            teardownTimer = null
            finish(false)
          }, teardownGraceMs)
        }

        const check = async () => {
          if (settled) return
          if (checking) {
            queued = true
            return
          }
          checking = true
          try {
            do {
              queued = false
              const snap = await snapshotOf()
              if (settled) return
              if (hasStatusChanged(snap)) changed = true
              const isTeardownPending = initialState.live && !snap.live && snap.record.endedAt === null
              if (until === 'idle_or_ended') {
                if (snap.record.endedAt !== null) {
                  finish(false)
                  return
                }
                if (isTeardownPending) {
                  scheduleTeardownGrace()
                } else if (isIdleOrEnded(snap)) {
                  finish(false)
                  return
                }
              } else if (hasStatusChanged(snap)) {
                if (isTeardownPending) {
                  scheduleTeardownGrace()
                } else {
                  finish(false)
                  return
                }
              }
            } while (queued && !settled)
          } finally {
            checking = false
          }
        }

        const onNotify = (ev: { agentId: string; kind: 'updated' | 'exited' }) => {
          if (ev.agentId === trimmedId) void check()
        }
        const onAbort = () => finish(false)

        if (options.signal?.aborted) {
          finish(false)
          return
        }
        waiters.add(onNotify)
        options.signal?.addEventListener('abort', onAbort, { once: true })
        const timer = setTimeout(() => {
          finish(true)
        }, timeoutMs)
        // For non-hook harnesses with a known transcript path, periodically sync while waiting
        // in case fs.watch missed or coalesced an append.
        if (
          initialBinding &&
          !initialBinding.hasSeenHook &&
          deps.cliAgents.getSyncStateInfo(trimmedId)?.hasTranscript &&
          timeoutMs >= 100
        ) {
          const pollMs = Math.min(500, Math.max(50, Math.floor(timeoutMs / 4)))
          transcriptPollTimer = setInterval(() => {
            if (settled) return
            const currentBinding = isLiveTerminal(trimmedId)
            if (!currentBinding || currentBinding.hasSeenHook) {
              if (transcriptPollTimer) {
                clearInterval(transcriptPollTimer)
                transcriptPollTimer = null
              }
              return
            }
            void deps.cliAgents
              .syncAgentTranscript(trimmedId)
              .catch(() => undefined)
              .finally(() => {
                if (!settled) void check()
              })
          }, pollMs)
        }
        // Re-check once after subscribing so no transition between initial read and subscribe is missed.
        void check()
      })
    } else if (!alreadySatisfied && timeoutMs === 0) {
      timedOut = true
    }

    const preSyncSnap = await snapshotOf()
    if (preSyncSnap.record.endedAt !== null) {
      await deps.cliAgents.syncAgentTranscript(trimmedId, { isFinal: true }).catch(() => undefined)
    } else {
      await deps.cliAgents.syncAgentTranscript(trimmedId).catch(() => undefined)
    }
    const finalSnap = await snapshotOf()
    if (hasStatusChanged(finalSnap)) changed = true
    const page = await deps.cliAgents.cliAgentsApi.messages(trimmedId, { order: 'desc', limit: 5 }).catch(() => ({
      messages: [],
      hasMore: false,
      nextAfterId: null,
      turnCompletions: [],
    }))
    const recentMessages = [...page.messages].reverse()
    const recentTurnCompletions = (page.turnCompletions ?? []).slice(-5)
    const resumableInfo = isResumable(finalSnap.record)

    return {
      cliAgentId: trimmedId,
      status: finalSnap.status,
      lifecycle: finalSnap.lifecycle,
      startupState: finalSnap.startupState,
      activity: finalSnap.activity,
      liveActivity: finalSnap.liveActivity,
      live: finalSnap.live,
      resumable: resumableInfo.resumable,
      timedOut,
      changed,
      exitCode: finalSnap.record.exitCode,
      exitReason: finalSnap.record.exitReason,
      messageCount: finalSnap.record.messageCount,
      recentMessages,
      recentTurnCompletions,
    }
  }

  interface WorktreeCleanupPlan {
    resolvedRepo: {
      mainRepoPath: string
      inspectedPath: string
      commonDir: string
      info: RepoInfo
    }
    matched: Worktree
    targetPath: string
    branchName: string | null
    wtExistsOnDisk: boolean
    deleteBranch: boolean
    force: boolean
    remoteTargets: Array<{ name: string; remote: string; branch: string }>
    liveAgentsInWorktree: LiveCliAgentBinding[]
    runningAgentChats: number
    guard: RemoveCliWorktreeGuardDetails
    refused: boolean
  }

  function listLiveAgentsInWorktree(
    targetPath: string,
    excludeCliAgentIds?: ReadonlySet<string>,
  ): LiveCliAgentBinding[] {
    const matches: LiveCliAgentBinding[] = []
    for (const [agentId, binding] of [...liveByAgentId.entries()]) {
      if (!deps.terminal.isLive(binding.terminalId)) {
        liveByAgentId.delete(agentId)
        liveByTerminalId.delete(binding.terminalId)
        continue
      }
      if (excludeCliAgentIds?.has(agentId)) continue
      if (isSameOrSubpathCanonical(binding.cwd, targetPath)) {
        matches.push(binding)
      }
    }
    return matches
  }

  async function inspectWorktreeCleanupPlan(params: {
    repoPath: string
    worktreePath: string
    deleteBranch: boolean
    deleteRemoteBranches?: string[]
    force: boolean
    enforceAllGuards: boolean
    excludeCliAgentIds?: ReadonlySet<string>
  }): Promise<WorktreeCleanupPlan> {
    const resolvedRepo = await resolveRepoTarget(params.repoPath)
    const rawWorktreePath = typeof params.worktreePath === 'string' ? params.worktreePath.trim() : ''
    if (!rawWorktreePath) {
      throw new CliAgentRuntimeError('invalid_input', 'worktreePath is required.')
    }

    const worktrees = await deps.git.worktrees(resolvedRepo.mainRepoPath)
    const matched = worktrees.find((wt) => !wt.isBare && sameCanonicalPath(wt.path, rawWorktreePath))
    if (!matched) {
      if (sameCanonicalPath(rawWorktreePath, resolvedRepo.mainRepoPath)) {
        throw new CliAgentRuntimeError(
          'main_checkout_rejected',
          `Cannot remove the main repository checkout "${resolvedRepo.mainRepoPath}". Only linked worktrees can be removed.`,
          { repoPath: resolvedRepo.mainRepoPath, worktreePath: rawWorktreePath },
        )
      }
      throw new CliAgentRuntimeError(
        'path_outside_repo',
        `Worktree "${rawWorktreePath}" is not a registered linked worktree of repository "${resolvedRepo.mainRepoPath}".`,
        { repoPath: resolvedRepo.mainRepoPath, worktreePath: rawWorktreePath },
      )
    }

    if (matched.isMain) {
      throw new CliAgentRuntimeError(
        'main_checkout_rejected',
        `Cannot remove the main repository checkout "${matched.path}". Only linked worktrees can be removed.`,
        { repoPath: resolvedRepo.mainRepoPath, worktreePath: matched.path },
      )
    }

    const targetPath = matched.path
    const deleteBranch = Boolean(params.deleteBranch)
    const force = Boolean(params.force)
    const requestedRemotes = (params.deleteRemoteBranches ?? []).map((item) => item.trim()).filter(Boolean)

    // Gather branches & remotes for guard checks and explicit remote validation.
    const [branches, remotes] = await Promise.all([
      deps.git.branches(resolvedRepo.mainRepoPath).catch(() => [] as Branch[]),
      deps.git.remotes ? deps.git.remotes(resolvedRepo.mainRepoPath).catch(() => []) : Promise.resolve([]),
    ])

    // Resolve explicit remote branches before mutating anything.
    const remoteTargets: Array<{ name: string; remote: string; branch: string }> = []
    if (requestedRemotes.length > 0) {
      const linked = matched.branch ? linkedRemoteBranches(branches, matched.branch, remotes) : []
      const allRemoteBranches = branches.filter((b) => b.isRemote && b.remote && b.shortName)
      for (const req of requestedRemotes) {
        const foundLinked = linked.find((item) => item.name === req)
        if (foundLinked) {
          remoteTargets.push({ name: foundLinked.name, remote: foundLinked.remote, branch: foundLinked.branch })
          continue
        }
        const foundAny = allRemoteBranches.find((b) => b.name === req)
        if (foundAny && foundAny.remote && foundAny.shortName) {
          remoteTargets.push({ name: foundAny.name, remote: foundAny.remote, branch: foundAny.shortName })
          continue
        }
        throw new CliAgentRuntimeError(
          'invalid_input',
          `Remote branch "${req}" was not found in repository "${resolvedRepo.info.name}".`,
          { remoteBranch: req },
        )
      }
    }

    // Detect live CLI agents (excluding any target session being stopped) and running built-in chats.
    const liveAgentsInWorktree = listLiveAgentsInWorktree(targetPath, params.excludeCliAgentIds)

    let runningAgentChats = 0
    if (deps.chat?.listRunning) {
      const runningChats = await deps.chat.listRunning().catch(() => [])
      const seenChatIds = new Set<string>()
      for (const chat of runningChats) {
        if (!chat.busy || seenChatIds.has(chat.id)) continue
        if (
          isSameOrSubpathCanonical(chat.checkoutPath ?? chat.cwd, targetPath) ||
          isSameOrSubpathCanonical(chat.cwd, targetPath)
        ) {
          seenChatIds.add(chat.id)
          runningAgentChats++
        }
      }
    }

    // Dirty, conflict, and locked checks.
    const wtExistsOnDisk = existsSync(targetPath)
    const locked = Boolean(matched.locked)
    let dirty = false
    let conflicts = false
    if (wtExistsOnDisk) {
      const [clean, wtStatus] = await Promise.all([
        deps.git.isWorktreeClean(resolvedRepo.mainRepoPath, targetPath).catch(() => false),
        deps.git.status(targetPath).catch(() => null),
      ])
      dirty = !clean
      conflicts = Boolean(wtStatus && wtStatus.conflictCount > 0)
      if (conflicts) dirty = true
    }

    // Unmerged / unpushed check for the worktree's branch.
    let unmerged = false
    let unpushed = false
    const branchName = matched.branch ?? null
    if (branchName) {
      const localBranch = branches.find((b) => b.isLocal && b.name === branchName)
      if (localBranch) {
        const effective = await resolveEffectiveDefaultBranch({ git: deps.git }, resolvedRepo.mainRepoPath, {
          branches,
          remotes,
        })
        const mainWt = worktrees.find((wt) => wt.isMain)
        const compareBranch = effective.defaultBranch
          ? branches.find((b) => b.isLocal && b.name === effective.defaultBranch)
          : undefined
        const compareSha = compareBranch?.sha ?? mainWt?.sha
        if (compareSha && localBranch.sha) {
          const isMerged = await deps.git.isAncestor(resolvedRepo.mainRepoPath, localBranch.sha, compareSha).catch(() => false)
          if (!isMerged) unmerged = true
        }
        if (typeof localBranch.ahead === 'number' && localBranch.ahead > 0) {
          unpushed = true
        } else if (!localBranch.upstream && unmerged) {
          unpushed = true
        }
      }
    }

    // Enforce safety guards when !force.
    // Bot / combined stop-cleanup calls have no interactive confirmation dialog, so dirty,
    // conflicts, locked, unmerged/unpushed branch deletion, and running agents/chats all
    // require explicit `force: true`.
    // User UI calls to removeWorktree arrive after the renderer confirmation dialog and
    // refuse dirty/locked/conflicted worktrees without `force`.
    const reasons: string[] = []
    if (locked) reasons.push('Worktree is locked.')
    if (dirty) reasons.push('Worktree has uncommitted or untracked changes.')
    if (conflicts) reasons.push('Worktree has unresolved merge/rebase conflicts.')
    if (params.enforceAllGuards && deleteBranch && unmerged) {
      reasons.push(`Branch "${branchName}" has commits that are not merged.`)
    }
    if (params.enforceAllGuards && deleteBranch && unpushed) {
      reasons.push(`Branch "${branchName}" has unpushed commits.`)
    }
    if (params.enforceAllGuards && liveAgentsInWorktree.length > 0) {
      reasons.push(
        `${liveAgentsInWorktree.length} live CLI ${liveAgentsInWorktree.length === 1 ? 'agent is' : 'agents are'} running in this worktree.`,
      )
    }
    if (params.enforceAllGuards && runningAgentChats > 0) {
      reasons.push(
        `${runningAgentChats} built-in agent ${runningAgentChats === 1 ? 'chat is' : 'chats are'} running in this worktree.`,
      )
    }

    const guard: RemoveCliWorktreeGuardDetails = {
      dirty,
      unmerged,
      unpushed,
      runningCliAgents: liveAgentsInWorktree.length,
      runningAgentChats,
      ...(locked ? { locked: true } : {}),
      ...(conflicts ? { conflicts: true } : {}),
      reasons,
    }

    return {
      resolvedRepo,
      matched,
      targetPath,
      branchName,
      wtExistsOnDisk,
      deleteBranch,
      force,
      remoteTargets,
      liveAgentsInWorktree,
      runningAgentChats,
      guard,
      refused: !force && reasons.length > 0,
    }
  }

  async function executeWorktreeCleanupPlan(plan: WorktreeCleanupPlan): Promise<RemoveCliWorktreeResult> {
    const {
      resolvedRepo,
      matched,
      targetPath,
      branchName,
      wtExistsOnDisk,
      deleteBranch,
      force,
      remoteTargets,
      runningAgentChats,
    } = plan

    const partialFailures: Array<{ step: string; target: string; error: string }> = []

    // 1. Close any remaining live CLI agent terminals under this worktree (preserving history rows as ended, not re-saving paused sessions).
    const liveAgentsToClose = listLiveAgentsInWorktree(targetPath)
    const closedCliAgentIds: string[] = []
    const closedTerminalIds: string[] = []
    for (const binding of liveAgentsToClose) {
      suppressedSaveTerminals.add(binding.terminalId)
      deps.terminal.closeWithReason(binding.terminalId, 'worktree_removed', { broadcastExit: true })
      if (deps.profileDataDir) {
        cleanupSessionRuntimeDir(deps.profileDataDir(), binding.cliAgentId)
      }
      liveByAgentId.delete(binding.cliAgentId)
      liveByTerminalId.delete(binding.terminalId)
      closedCliAgentIds.push(binding.cliAgentId)
      closedTerminalIds.push(binding.terminalId)
    }

    // 2. Stop live built-in agent chats in this worktree before removing the directory.
    if (deps.chat?.stopForCwd) {
      await deps.chat.stopForCwd(targetPath).catch((error: unknown) => {
        partialFailures.push({
          step: 'stop_agent_chats',
          target: targetPath,
          error: error instanceof Error ? error.message : String(error),
        })
      })
    }

    // 3. Remove the git worktree itself.
    try {
      await deps.git.removeWorktree(resolvedRepo.mainRepoPath, targetPath, { force })
    } catch (error) {
      if (!wtExistsOnDisk) {
        // Missing/prunable worktree fallback.
        try {
          await deps.git.pruneWorktrees(resolvedRepo.mainRepoPath)
        } catch (pruneError) {
          throw new CliAgentRuntimeError(
            'operation_failed',
            `Could not remove missing worktree "${targetPath}": ${pruneError instanceof Error ? pruneError.message : String(pruneError)}`,
            { worktreePath: targetPath },
          )
        }
      } else {
        throw new CliAgentRuntimeError(
          'operation_failed',
          `Could not remove worktree "${targetPath}": ${error instanceof Error ? error.message : String(error)}`,
          { worktreePath: targetPath },
        )
      }
    }

    // 4. Relocate/clean up built-in agent chats to main checkout (same as Agents tab removal).
    if (deps.chat?.deleteForCwd) {
      await deps.chat
        .deleteForCwd(targetPath, {
          mainCwd: resolvedRepo.mainRepoPath,
          ...(branchName ? { branch: branchName } : {}),
          worktreeName: matched.name,
        })
        .catch((error: unknown) => {
          partialFailures.push({
            step: 'relocate_agent_chats',
            target: targetPath,
            error: error instanceof Error ? error.message : String(error),
          })
        })
    }

    // 5. Dismiss paused saved agent sessions for this worktree.
    let dismissedSavedSessions = 0
    try {
      const removedSaved = await deps.savedSessions.removeForCwd(targetPath)
      dismissedSavedSessions = removedSaved.removed
    } catch (error) {
      partialFailures.push({
        step: 'dismiss_saved_sessions',
        target: targetPath,
        error: error instanceof Error ? error.message : String(error),
      })
    }

    // 6. Remove pinned-worktree metadata from #114 main-managed repoPins store.
    let clearedPinnedWorktree = false
    if (deps.repoPins) {
      try {
        const pinKey = normalizeRepoPinKey(resolvedRepo.commonDir)
        const existingPins = await deps.repoPins.getPinnedWorktrees(pinKey)
        const filtered = existingPins.filter((pinPath) => !sameCanonicalPath(pinPath, targetPath))
        if (filtered.length !== existingPins.length) {
          await deps.repoPins.setPinnedWorktrees(pinKey, filtered)
          clearedPinnedWorktree = true
        }
      } catch (error) {
        partialFailures.push({
          step: 'clear_pinned_worktree',
          target: targetPath,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    // 7. Optionally delete local branch checked out in the removed worktree.
    let deletedBranch: string | null = null
    if (deleteBranch && branchName) {
      try {
        await deps.git.deleteBranch(resolvedRepo.mainRepoPath, branchName, { force: true })
        deletedBranch = branchName
      } catch (error) {
        partialFailures.push({
          step: 'delete_branch',
          target: branchName,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    // 8. Optionally delete explicitly named linked remote branches.
    const deletedRemoteBranches: string[] = []
    for (const remote of remoteTargets) {
      try {
        await deps.git.deleteBranch(resolvedRepo.mainRepoPath, remote.branch, { remote: remote.remote })
        deletedRemoteBranches.push(remote.name)
      } catch (error) {
        partialFailures.push({
          step: 'delete_remote_branch',
          target: remote.name,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    // 9. Broadcast worktree removal & repo change so open UI settles tabs and refreshes refs.
    deps.eventBus?.publish('worktree.removed', {
      repoPath: resolvedRepo.mainRepoPath,
      worktreePath: targetPath,
      branch: branchName,
      worktreeName: matched.name,
      deletedBranch,
      deletedRemoteBranches,
      closedTerminalIds,
    })
    deps.eventBus?.publish('repo.changed', {
      repoPath: resolvedRepo.mainRepoPath,
      reason: 'refs',
      commonDir: resolvedRepo.commonDir,
    })

    return {
      removed: true,
      repoPath: resolvedRepo.mainRepoPath,
      worktreePath: targetPath,
      worktreeName: matched.name,
      branch: branchName,
      deletedBranch,
      deletedRemoteBranches,
      closedCliAgentIds,
      closedTerminalIds,
      stoppedAgentChats: runningAgentChats,
      clearedPinnedWorktree,
      dismissedSavedSessions,
      partialFailures,
    }
  }

  async function removeWorktree(
    input: RemoveCliWorktreeInput,
    caller: CliAgentCaller,
  ): Promise<RemoveCliWorktreeResult> {
    if (!caller || (caller.kind !== 'owner' && caller.kind !== 'bot')) {
      throw new CliAgentRuntimeError('access_denied', 'Trusted caller identity is required.')
    }
    const plan = await inspectWorktreeCleanupPlan({
      repoPath: input.repoPath,
      worktreePath: input.worktreePath,
      deleteBranch: Boolean(input.deleteBranch),
      deleteRemoteBranches: input.deleteRemoteBranches,
      force: Boolean(input.force),
      enforceAllGuards: caller.kind === 'bot',
    })

    // Verify ownership & active template assignment for EVERY live and resumable session in this worktree
    // BEFORE checking force or stopping any process / mutating files or Git state (FR-4, TR-3).
    if (caller.kind === 'bot') {
      await assertBotAuthorizedForWorktreeSessions(plan.resolvedRepo.mainRepoPath, plan.targetPath, caller)
    }

    if (plan.refused) {
      return {
        removed: false,
        refused: true,
        guard: plan.guard,
        repoPath: plan.resolvedRepo.mainRepoPath,
        worktreePath: plan.targetPath,
        worktreeName: plan.matched.name,
        branch: plan.branchName,
        deletedBranch: null,
        deletedRemoteBranches: [],
        closedCliAgentIds: [],
        closedTerminalIds: [],
        stoppedAgentChats: 0,
        clearedPinnedWorktree: false,
        dismissedSavedSessions: 0,
        partialFailures: [],
      }
    }

    return executeWorktreeCleanupPlan(plan)
  }

  async function getSessionSnapshot(cliAgentId: string): Promise<CliAgentRuntimeSnapshot | null> {
    const trimmedId = typeof cliAgentId === 'string' ? cliAgentId.trim() : ''
    if (!trimmedId) return null
    let rec = await deps.cliAgents.cliAgentsApi.get(trimmedId)
    if (!rec) return null
    let binding = isLiveTerminal(trimmedId)
    if (!binding && rec.endedAt === null) {
      const refreshed = await deps.cliAgents.cliAgentsApi.get(trimmedId)
      if (refreshed) rec = refreshed
      binding = isLiveTerminal(trimmedId)
    }
    if (binding && rec.endedAt === null && !binding.hasSeenHook && (binding.pendingInitialTask || binding.pendingFollowUpTurn)) {
      const latestTurn = await latestTurnCompletionOf(trimmedId)
      if (latestTurn && applyTurnCompletionToBinding(binding, latestTurn)) {
        rec = (await deps.cliAgents.cliAgentsApi.get(trimmedId)) ?? rec
      }
    }
    const derived = deriveRuntimeSessionState(rec, {
      live: Boolean(binding),
      liveActivity: binding?.liveActivity ?? null,
      liveDetail: binding?.liveDetail ?? null,
      startupState: binding?.startupState ?? null,
      pendingTurn: binding ? binding.pendingInitialTask || binding.pendingFollowUpTurn : false,
    })
    const latestTurnCompletedSeq = binding
      ? binding.latestTurnCompletedSeq
      : ((await latestTurnCompletionOf(trimmedId))?.eventSeq ?? 0)
    const resumableInfo = isResumable(derived.record)
    return {
      ...derived,
      hasSeenHook: binding?.hasSeenHook ?? false,
      latestTurnCompletedSeq,
      resumable: resumableInfo.resumable,
      ...(resumableInfo.reason ? { resumableReason: resumableInfo.reason } : {}),
    }
  }

  function onSessionChange(listener: (event: CliAgentRuntimeChangeEvent) => void): () => void {
    waiters.add(listener)
    return () => {
      waiters.delete(listener)
    }
  }

  return {
    startSession,
    resumeSession,
    sendMessage,
    stopSession,
    waitSession,
    removeWorktree,
    listAllowedTemplatesForCaller,
    authorizeSessionForCaller,
    sweepOrphanedSessionArtifacts() {
      if (!deps.profileDataDir) return { removed: [], failed: [] }
      return sweepOrphanedSessionRuntimeDirs(deps.profileDataDir(), new Set(liveByAgentId.keys()))
    },
    listLive(): CliAgentLaunchEvent[] {
      const out: CliAgentLaunchEvent[] = []
      for (const [agentId, binding] of [...liveByAgentId.entries()]) {
        if (!deps.terminal.isLive(binding.terminalId)) {
          liveByAgentId.delete(agentId)
          liveByTerminalId.delete(binding.terminalId)
          continue
        }
        out.push(toLaunchEvent(binding))
      }
      return out
    },
    getLiveInfo(cliAgentId: string) {
      const binding = isLiveTerminal(cliAgentId)
      return {
        live: Boolean(binding),
        terminalId: binding?.terminalId ?? null,
        liveActivity: binding?.liveActivity ?? null,
        liveDetail: binding?.liveDetail ?? null,
        startupState: binding?.startupState ?? null,
        pendingTurn: binding ? binding.pendingInitialTask || binding.pendingFollowUpTurn : false,
      }
    },
    getSessionSnapshot,
    onSessionChange,
    isResumable,
    async listAvailableAgents(): Promise<AgentInfo[]> {
      return deps.app.listAgents().catch(() => [])
    },
    resolveRepoTarget,
    shutdown() {
      unsubscribeBus?.()
      unsubscribeBus = null
      deps.cliAgents.setLifecycleObserver(null)
      waiters.clear()
      liveByAgentId.clear()
      liveByTerminalId.clear()
      sendingLocks.clear()
      suppressedSaveTerminals.clear()
    },
  }
}

/** Expose `origin` and `launchedByBotId` helpers for consumers formatting session summaries. */
export { cliAgentOriginOf, cliAgentLaunchedByBotIdOf }
