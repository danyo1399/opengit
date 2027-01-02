/**
 * Shared types, event taxonomy, pure folder, and query-time attention helper
 * for the `opengit.sqlite` event spine and `cli_agents` registry.
 *
 * Must stay free of Node and DOM APIs.
 */
import type { AgentActivity, AgentHooks, CliAgentStartupState } from './agentStatus'
import type { AgentVersionStatus } from './antigravityVersion'
import { CUSTOM_AGENT, findAgentById, normalizeSessionName, type SessionAttachment } from './agents'
import type { CliAgentTemplateProvenance } from './cliAgentTemplates'
import { resolveOpenCodeModelSelector } from './opencodeConfig'
import { needsAttention, type WorktreeStatusCheckout, type WorktreeStatusContext } from './worktreeStatus'

export const CLI_AGENT_STREAM_KIND = 'cli_agent'

export type CliAgentStatus = 'idle' | 'working'

export type CliAgentLifecycleState = 'working' | 'idle' | 'ended'

/** Who initiated a managed CLI agent launch (`'user'` from desktop UI or `'bot'` from bot tools). */
export type CliAgentLaunchOrigin = 'user' | 'bot'

export interface CliAgentLaunchAttachment {
  name: string
  path: string
  image?: boolean
}

export interface CliAgentLaunchConfig {
  /** Known agent id (`claude`, `codex`, ...) or `'custom'`. */
  harnessId: string
  /** Agent display name captured at launch time. */
  agentName: string
  /** Executable/command for custom agents (without `{task}` duplication). */
  customCommand: string | null
  /** Arguments for custom agents (without `{task}` duplication). */
  customArgs: string[]
  /** Actual launch command line sent to the shell, with secrets/credentials redacted. */
  launchCommand: string | null
  /** Model override passed at launch, or `null` when using the agent's own default model. */
  model: string | null
  /** Optional reasoning/thinking effort passed at launch, or `null` when using harness default. */
  reasoningEffort?: string | null
  /** True when the agent used its own default model rather than a model override. */
  usesDefaultModel: boolean
  /** Whether allow-all-tools mode was enabled at launch. */
  allowAllTools: boolean
  /** Setup commands configured to run before the agent (secret-redacted). */
  setupCommands: string[]
  /** Workspace paths pre-trusted for the agent at launch. */
  trustPaths: string[]
  /** Initial attachments passed at launch (name/path metadata only). */
  attachments: CliAgentLaunchAttachment[]
  /** Initial task/prompt captured at launch (secret-redacted). */
  task: string | null
  /** Initial display name captured at launch. */
  sessionName: string | null
  /** Harness-specific session id known at launch (e.g. when resuming). */
  harnessSessionId: string | null
  /** True when this launch resumed an existing harness session. */
  resumed: boolean
  /** Hook/plugin integration kind (`'claude' | 'pi' | 'opencode'` or `null`). */
  hooksKind: AgentHooks | null
  /** True when hook/status settings were created for the terminal session. */
  hookSettingsCreated: boolean
  /** Launcher origin (`'user'` or `'bot'`), when recorded. */
  origin?: CliAgentLaunchOrigin
  /** Bot ID that launched this CLI agent when `origin === 'bot'`. */
  launchedByBotId?: string | null
  /** True when the session created and owns its managed linked worktree; false when run in an existing checkout. */
  managedWorktree?: boolean
  /** Detected CLI harness version captured at launch time (if probed), with zero secrets. */
  cliVersion?: string | null
  /** Compatibility status captured at launch time (if probed). */
  cliVersionStatus?: AgentVersionStatus
  /** Immutable redacted CLI Agent Template provenance snapshot when launched from a template. */
  template?: CliAgentTemplateProvenance | null
}

export type CliAgentMessageRole = 'user' | 'assistant' | 'tool'

export type CliAgentMessageKind = 'text' | 'thinking' | 'tool_call' | 'tool_result'

export type CliAgentMessageStatus = 'done' | 'error' | 'aborted' | 'running'

export type CliAgentTurnStatus = 'done' | 'failed' | 'aborted'

export type CliAgentConversationEventType =
  | 'agent_user_message'
  | 'agent_assistant_message'
  | 'agent_thinking'
  | 'agent_tool_call'
  | 'agent_tool_result'
  | 'agent_turn_completed'

export type CliAgentEventType =
  | 'agent_created'
  | 'agent_started'
  | 'agent_resumed'
  | 'agent_status_changed'
  | 'agent_activity_updated'
  | 'agent_metadata_updated'
  | 'agent_exited'
  | CliAgentConversationEventType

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
  /** Frozen launch configuration snapshot (secret-redacted), absent for legacy or hook-discovered rows. */
  config?: CliAgentLaunchConfig | null
  /** Optional launcher origin (`'user' | 'bot'`). */
  origin?: CliAgentLaunchOrigin
  /** Optional bot ID that launched this session. */
  launchedByBotId?: string | null
}

export type AgentStartedPayload = Record<string, never>

export interface AgentResumedPayload {
  harnessId?: string
  repoPath?: string
  worktreePath?: string | null
  cwd?: string
  branch?: string | null
  task?: string | null
  sessionName?: string | null
  harnessSessionId?: string | null
  status?: CliAgentStatus
  activity?: string | null
  /** Updated frozen launch configuration snapshot (secret-redacted) reflecting the resumed launch. */
  config?: CliAgentLaunchConfig | null
  /** Optional launcher origin (`'user' | 'bot'`) for this resume. */
  origin?: CliAgentLaunchOrigin
  /** Optional bot ID that resumed this session. */
  launchedByBotId?: string | null
}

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

export interface AgentUserMessagePayload {
  text: string
  turnId: string | null
  sourceKey: string
}

export interface AgentAssistantMessagePayload {
  text: string
  turnId: string | null
  intermediate?: boolean
  sourceKey: string
}

export interface AgentThinkingPayload {
  text: string
  turnId: string | null
  sourceKey: string
}

export interface AgentToolCallPayload {
  toolName: string
  toolCallId: string | null
  input: string
  turnId: string | null
  sourceKey: string
}

export interface AgentToolResultPayload {
  toolCallId: string | null
  toolName?: string | null
  output: string
  isError: boolean
  status: CliAgentMessageStatus
  error?: string | null
  turnId: string | null
  sourceKey: string
}

export interface AgentTurnCompletedPayload {
  turnId: string | null
  status: CliAgentTurnStatus
  error?: string | null
  sourceKey?: string | null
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
  /** Frozen launch configuration snapshot captured at creation time, or `null` for legacy/unrecorded sessions. */
  config: CliAgentLaunchConfig | null
  /** Process exit code projected from `agent_exited`, or `null` when running or unknown. */
  exitCode: number | null
  /** Exit reason projected from `agent_exited`, or `null` when running or unknown. */
  exitReason: string | null
  messageCount: number
  lastMessageAt: number | null
  lastSeq: number
  createdAt: number
  updatedAt: number
  endedAt: number | null
}

export interface CliAgentTurnCompletionRecord {
  eventSeq: number
  turnId: string | null
  status: CliAgentTurnStatus
  error: string | null
  at: number
}

export interface CliAgentMessageRecord {
  id: number
  agentId: string
  eventSeq: number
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
  at: number
}

export interface CliAgentMessagesOptions {
  /** Return messages with `id > afterId`, ordered ascending. */
  afterId?: number
  /** Return messages with `id < beforeId` (for loading older pages). */
  beforeId?: number
  /** Sort order for returned messages (`'asc'` default, or `'desc'` for tail-first loading). */
  order?: 'asc' | 'desc'
  /** Maximum number of messages to return in this page. */
  limit?: number
}

export interface CliAgentMessagesPage {
  messages: CliAgentMessageRecord[]
  hasMore: boolean
  nextAfterId: number | null
  /** Smallest message id in this page for fetching an older page via `beforeId`, or `null` when empty. */
  nextBeforeId?: number | null
  /** Turn completion markers recorded on this agent's event stream. */
  turnCompletions?: CliAgentTurnCompletionRecord[]
}

export interface CliAgentListFilter {
  repoPath?: string
  worktreePath?: string
  harnessId?: string
  status?: CliAgentStatus
  liveOnly?: boolean
  /** Lifecycle filter: `'working'` (live working), `'idle'` (live idle), `'ended'` (exited), or `'all'`. */
  lifecycle?: CliAgentLifecycleState | 'all'
  /** Inclusive lower timestamp bound (epoch ms). */
  fromAt?: number
  /** Inclusive upper timestamp bound (epoch ms). */
  toAt?: number
  /** Timestamp field used for `fromAt`/`toAt` bounds (`'activity'` by default). */
  dateField?: 'activity' | 'createdAt'
  /** Case-insensitive substring query across session metadata fields. */
  query?: string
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

/** Normalize persisted status so an ended session is never reported as `'working'`. */
export function normalizeCliAgentStatus(agent: Pick<CliAgentRecord, 'status' | 'endedAt'>): CliAgentStatus {
  if (agent.endedAt !== null) return 'idle'
  return isCliAgentStatus(agent.status) ? agent.status : 'idle'
}

/** Normalize a `CliAgentRecord` so ended sessions always report `status: 'idle'`. */
export function normalizeCliAgentRecord(record: CliAgentRecord): CliAgentRecord {
  const status = normalizeCliAgentStatus(record)
  return status === record.status ? record : { ...record, status }
}

/** Derive the user-facing lifecycle state (`'working'`, `'idle'`, or `'ended'`) from a `CliAgentRecord`. */
export function cliAgentLifecycleState(agent: Pick<CliAgentRecord, 'status' | 'endedAt'>): CliAgentLifecycleState {
  if (agent.endedAt !== null) return 'ended'
  return agent.status === 'working' ? 'working' : 'idle'
}

const CLI_CONFIG_SECRET_PATTERNS: readonly [RegExp, string][] = [
  // https://user:token@host and https://token@host
  [/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+(:[^\s/@]*)?@/gi, '$1[redacted]@'],
  // Authorization headers
  [/\b(authorization\s*[:=]\s*)(bearer|basic|token)?\s*[^\s"',]+/gi, '$1$2 [redacted]'],
  [/\b(bearer)\s+[a-z0-9._~+/=-]{8,}/gi, '$1 [redacted]'],
  [/\b(Basic)\s+(?=[A-Za-z0-9+/]*[0-9+/=])[A-Za-z0-9+/]{12,}={0,2}/g, '$1 [redacted]'],
  // Secret env/key-value assignments (quoted or unquoted), e.g. OPENAI_API_KEY=sk-..., TOKEN='abc', --api-key=xyz
  [
    /(^|[\s?&;])((?:--)?[A-Za-z0-9_.-]*(?:access_token|refresh_token|private_token|auth_token|api[-_]?key|apikey|token|password|passwd|passphrase|client_secret|access_key|private_key|credential|secret|pat|sig|signature)=)(?:'[^']*'|"[^"]*"|[^\s&"']+)/gi,
    '$1$2[redacted]',
  ],
  // Secret CLI flags with separate value argument: --api-key <val>, --token <val>, --password <val>, --secret <val>
  [
    /((?:^|\s)--(?:api[-_]?key|auth[-_]?token|access[-_]?token|token|password|passwd|passphrase|secret|client[-_]?secret)\s+)(?:'[^']*'|"[^"]*"|[^\s"']+)/gi,
    '$1[redacted]',
  ],
  // Well-known provider token prefixes
  [
    /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|sk-ant-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{20,}|xox[abpr]-[A-Za-z0-9-]{10,}|ATATT[A-Za-z0-9_=-]{20,}|ogk_[A-Za-z0-9_-]{32,}|AIza[0-9A-Za-z_-]{35}|AKIA[0-9A-Z]{16})\b/g,
    '[redacted]',
  ],
]

/** Redact credential-looking values, tokens, and secret env/flag arguments from command/config strings. */
export function redactCliConfigText(text: string): string {
  let out = text
  for (const [pattern, replacement] of CLI_CONFIG_SECRET_PATTERNS) {
    out = out.replace(pattern, replacement)
  }
  return out
}

/** Split a shell-style command string into tokens, respecting single/double quotes and backslash escapes. */
function splitShellTokens(input: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  let escaped = false
  let hasToken = false

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (escaped) {
      current += ch
      escaped = false
      hasToken = true
      continue
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true
      hasToken = true
      continue
    }
    if (quote) {
      if (ch === quote) {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      hasToken = true
      continue
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current)
        current = ''
        hasToken = false
      }
      continue
    }
    current += ch
    hasToken = true
  }
  if (hasToken) tokens.push(current)
  return tokens
}

/**
 * Parse a user-entered custom agent command string into its executable (`customCommand`)
 * and remaining arguments (`customArgs`), excluding `{task}` placeholders so task text is
 * never duplicated in the frozen config snapshot.
 */
export function parseCustomAgentCommand(rawCommand: string): { customCommand: string | null; customArgs: string[] } {
  const trimmed = rawCommand.trim()
  if (!trimmed) return { customCommand: null, customArgs: [] }
  const redacted = redactCliConfigText(trimmed)
  const tokens = splitShellTokens(redacted)
    .map((token) => (token === '{task}' ? '' : token.replaceAll('{task}', '').trim()))
    .filter((token) => token.length > 0)
  if (tokens.length === 0) return { customCommand: null, customArgs: [] }
  return {
    customCommand: tokens[0],
    customArgs: tokens.slice(1),
  }
}

function validHooksKind(value: unknown): AgentHooks | null {
  return value === 'claude' || value === 'pi' || value === 'opencode' ? value : null
}

function attachmentFileName(filePath: string): string {
  const normalized = filePath.replace(/[\\/]+$/, '')
  const parts = normalized.split(/[\\/]/)
  return parts[parts.length - 1] || normalized
}

export interface BuildCliAgentLaunchConfigInput {
  harnessId: string
  agentName?: string | null
  customCommand?: string | null
  launchCommand?: string | null
  model?: string | null
  reasoningEffort?: string | null
  allowAllTools?: boolean
  setupCommands?: readonly string[]
  trustPaths?: readonly string[]
  attachments?: readonly (SessionAttachment | CliAgentLaunchAttachment)[]
  task?: string | null
  sessionName?: string | null
  harnessSessionId?: string | null
  resumed?: boolean
  hooksKind?: AgentHooks | null
  hookSettingsCreated?: boolean
  origin?: CliAgentLaunchOrigin
  launchedByBotId?: string | null
  managedWorktree?: boolean
  cliVersion?: string | null
  cliVersionStatus?: AgentVersionStatus
  template?: CliAgentTemplateProvenance | null
}

function normalizeTemplateProvenance(raw: unknown): CliAgentTemplateProvenance | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const templateId = typeof obj.templateId === 'string' && obj.templateId.trim() ? obj.templateId.trim() : ''
  const revisionId = typeof obj.revisionId === 'string' && obj.revisionId.trim() ? obj.revisionId.trim() : ''
  const harnessId = typeof obj.harnessId === 'string' && obj.harnessId.trim() ? obj.harnessId.trim() : ''
  const model = typeof obj.model === 'string' && obj.model.trim() ? redactCliConfigText(obj.model.trim()) : ''
  if (!templateId || !revisionId || !harnessId || !model) return null
  const templateName =
    typeof obj.templateName === 'string' && obj.templateName.trim() ? obj.templateName.trim() : templateId
  const revision = typeof obj.revision === 'number' && Number.isInteger(obj.revision) && obj.revision > 0 ? obj.revision : 1
  const effectiveConfigHash =
    typeof obj.effectiveConfigHash === 'string' && obj.effectiveConfigHash.trim() ? obj.effectiveConfigHash.trim() : ''
  const reasoningEffort =
    typeof obj.reasoningEffort === 'string' && obj.reasoningEffort.trim() ? obj.reasoningEffort.trim() : null
  const systemPromptHash =
    typeof obj.systemPromptHash === 'string' && obj.systemPromptHash.trim() ? obj.systemPromptHash.trim() : null
  const systemPromptBytes =
    typeof obj.systemPromptBytes === 'number' && Number.isFinite(obj.systemPromptBytes) && obj.systemPromptBytes >= 0
      ? Math.trunc(obj.systemPromptBytes)
      : 0
  const skills = Array.isArray(obj.skills)
    ? obj.skills
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && !Array.isArray(item)))
        .map((item) => {
          const id = typeof item.id === 'number' && Number.isInteger(item.id) && item.id > 0 ? item.id : 0
          const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : ''
          const fingerprint = typeof item.fingerprint === 'string' && item.fingerprint.trim() ? item.fingerprint.trim() : ''
          if (!id || !name) return null
          return { id, name, fingerprint }
        })
        .filter((item): item is { id: number; name: string; fingerprint: string } => item !== null)
    : []
  const mcpServerNames = Array.isArray(obj.mcpServerNames)
    ? [...new Set(obj.mcpServerNames.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((s) => s.trim()))]
    : []
  return {
    templateId,
    templateName,
    revisionId,
    revision,
    effectiveConfigHash,
    harnessId,
    model,
    reasoningEffort,
    systemPromptHash,
    systemPromptBytes,
    skills,
    mcpServerNames,
  }
}

/** Construct a normalized, secret-redacted `CliAgentLaunchConfig` snapshot at agent launch time. */
export function buildCliAgentLaunchConfig(input: BuildCliAgentLaunchConfigInput): CliAgentLaunchConfig {
  const harnessId = input.harnessId.trim() || CUSTOM_AGENT
  const known = findAgentById(harnessId)
  const parsedCustom =
    harnessId === CUSTOM_AGENT && input.customCommand
      ? parseCustomAgentCommand(input.customCommand)
      : { customCommand: null, customArgs: [] }
  const agentName =
    input.agentName?.trim() ||
    known?.name ||
    (parsedCustom.customCommand ? attachmentFileName(parsedCustom.customCommand) : harnessId)
  const rawModel = typeof input.model === 'string' && input.model.trim() ? input.model.trim() : null
  const rawReasoningEffort =
    typeof input.reasoningEffort === 'string' && input.reasoningEffort.trim()
      ? input.reasoningEffort.trim()
      : null
  let normalizedModel = rawModel
  let normalizedReasoningEffort = rawReasoningEffort
  if (harnessId === 'opencode') {
    const resolved = resolveOpenCodeModelSelector(rawModel, rawReasoningEffort)
    if (resolved.ok) {
      normalizedModel = resolved.value.baseModel || null
      normalizedReasoningEffort = resolved.value.variant
    }
  }
  const model = normalizedModel ? redactCliConfigText(normalizedModel) : null
  const reasoningEffort = normalizedReasoningEffort ? redactCliConfigText(normalizedReasoningEffort) : null
  const setupCommands = (input.setupCommands ?? [])
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => redactCliConfigText(line))
  const trustPaths = [...new Set((input.trustPaths ?? []).map((p) => p.trim()).filter(Boolean))]
  const attachments: CliAgentLaunchAttachment[] = (input.attachments ?? [])
    .filter((att) => typeof att.path === 'string' && att.path.trim().length > 0)
    .map((att) => {
      const cleanPath = att.path.trim()
      const explicitName = 'name' in att && typeof att.name === 'string' && att.name.trim() ? att.name.trim() : null
      return {
        name: explicitName ?? attachmentFileName(cleanPath),
        path: cleanPath,
        ...(att.image !== undefined ? { image: Boolean(att.image) } : {}),
      }
    })
  const rawTask = typeof input.task === 'string' && input.task.trim() ? redactCliConfigText(input.task.trim()) : null
  const rawLaunchCommand =
    typeof input.launchCommand === 'string' && input.launchCommand.trim()
      ? redactCliConfigText(input.launchCommand.trim())
      : null
  const sessionName = typeof input.sessionName === 'string' ? normalizeSessionName(input.sessionName) || null : null
  const harnessSessionId =
    typeof input.harnessSessionId === 'string' && input.harnessSessionId.trim() ? input.harnessSessionId.trim() : null
  const origin: CliAgentLaunchOrigin | undefined =
    input.origin === 'bot' || input.origin === 'user' ? input.origin : undefined
  const launchedByBotId =
    typeof input.launchedByBotId === 'string' && input.launchedByBotId.trim()
      ? input.launchedByBotId.trim()
      : origin === 'bot'
        ? null
        : undefined
  const template = normalizeTemplateProvenance(input.template)
  const cliVersion =
    typeof input.cliVersion === 'string' && input.cliVersion.trim()
      ? redactCliConfigText(input.cliVersion.trim()).slice(0, 64)
      : input.cliVersion === null
        ? null
        : undefined
  const cliVersionStatus: AgentVersionStatus | undefined =
    input.cliVersionStatus === 'ok' || input.cliVersionStatus === 'untested' || input.cliVersionStatus === 'blocked'
      ? input.cliVersionStatus
      : undefined

  return {
    harnessId,
    agentName,
    customCommand: parsedCustom.customCommand,
    customArgs: parsedCustom.customArgs,
    launchCommand: rawLaunchCommand,
    model,
    ...(reasoningEffort !== null ? { reasoningEffort } : {}),
    usesDefaultModel: model === null,
    allowAllTools: Boolean(input.allowAllTools),
    setupCommands,
    trustPaths,
    attachments,
    task: rawTask,
    sessionName,
    harnessSessionId,
    resumed: Boolean(input.resumed),
    hooksKind: validHooksKind(input.hooksKind ?? known?.hooks ?? null),
    hookSettingsCreated: Boolean(input.hookSettingsCreated),
    ...(origin ? { origin } : {}),
    ...(launchedByBotId !== undefined ? { launchedByBotId } : {}),
    ...(typeof input.managedWorktree === 'boolean' ? { managedWorktree: input.managedWorktree } : {}),
    ...(cliVersion !== undefined ? { cliVersion } : {}),
    ...(cliVersionStatus !== undefined ? { cliVersionStatus } : {}),
    ...(template ? { template } : {}),
  }
}

/** Validate and normalize a persisted `CliAgentLaunchConfig` object (from DB JSON or event payload). */
export function normalizeCliAgentLaunchConfig(raw: unknown): CliAgentLaunchConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const harnessId = typeof obj.harnessId === 'string' && obj.harnessId.trim() ? obj.harnessId.trim() : ''
  if (!harnessId) return null
  const known = findAgentById(harnessId)
  const customCommand =
    typeof obj.customCommand === 'string' && obj.customCommand.trim() ? redactCliConfigText(obj.customCommand.trim()) : null
  const customArgs = Array.isArray(obj.customArgs)
    ? obj.customArgs.filter((item): item is string => typeof item === 'string' && item.length > 0).map(redactCliConfigText)
    : []
  const agentName =
    typeof obj.agentName === 'string' && obj.agentName.trim()
      ? obj.agentName.trim()
      : known?.name ?? (customCommand ? attachmentFileName(customCommand) : harnessId)
  const model = typeof obj.model === 'string' && obj.model.trim() ? redactCliConfigText(obj.model.trim()) : null
  const usesDefaultModel = typeof obj.usesDefaultModel === 'boolean' ? obj.usesDefaultModel : model === null
  const setupCommands = Array.isArray(obj.setupCommands)
    ? obj.setupCommands
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => redactCliConfigText(item.trim()))
    : []
  const trustPaths = Array.isArray(obj.trustPaths)
    ? obj.trustPaths.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim())
    : []
  const attachments: CliAgentLaunchAttachment[] = Array.isArray(obj.attachments)
    ? obj.attachments
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && !Array.isArray(item)))
        .map((item) => {
          const attPath = typeof item.path === 'string' ? item.path.trim() : ''
          const attName = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : attachmentFileName(attPath)
          if (!attPath && !attName) return null
          return {
            name: attName,
            path: attPath,
            ...(typeof item.image === 'boolean' ? { image: item.image } : {}),
          }
        })
        .filter((item): item is CliAgentLaunchAttachment => item !== null)
    : []

  const origin: CliAgentLaunchOrigin | undefined =
    obj.origin === 'bot' || obj.origin === 'user' ? obj.origin : undefined
  const launchedByBotId =
    typeof obj.launchedByBotId === 'string' && obj.launchedByBotId.trim()
      ? obj.launchedByBotId.trim()
      : obj.launchedByBotId === null
        ? null
        : undefined
  const reasoningEffort =
    typeof obj.reasoningEffort === 'string' && obj.reasoningEffort.trim()
      ? obj.reasoningEffort.trim()
      : undefined
  const template = normalizeTemplateProvenance(obj.template)
  const cliVersion =
    typeof obj.cliVersion === 'string' && obj.cliVersion.trim()
      ? redactCliConfigText(obj.cliVersion.trim()).slice(0, 64)
      : obj.cliVersion === null
        ? null
        : undefined
  const cliVersionStatus: AgentVersionStatus | undefined =
    obj.cliVersionStatus === 'ok' || obj.cliVersionStatus === 'untested' || obj.cliVersionStatus === 'blocked'
      ? obj.cliVersionStatus
      : undefined

  return {
    harnessId,
    agentName,
    customCommand,
    customArgs,
    launchCommand:
      typeof obj.launchCommand === 'string' && obj.launchCommand.trim() ? redactCliConfigText(obj.launchCommand.trim()) : null,
    model,
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    usesDefaultModel,
    allowAllTools: Boolean(obj.allowAllTools),
    setupCommands,
    trustPaths,
    attachments,
    task: typeof obj.task === 'string' && obj.task.trim() ? redactCliConfigText(obj.task.trim()) : null,
    sessionName: typeof obj.sessionName === 'string' ? normalizeSessionName(obj.sessionName) || null : null,
    harnessSessionId:
      typeof obj.harnessSessionId === 'string' && obj.harnessSessionId.trim() ? obj.harnessSessionId.trim() : null,
    resumed: Boolean(obj.resumed),
    hooksKind: validHooksKind(obj.hooksKind),
    hookSettingsCreated: Boolean(obj.hookSettingsCreated),
    ...(origin ? { origin } : {}),
    ...(launchedByBotId !== undefined ? { launchedByBotId } : {}),
    ...(typeof obj.managedWorktree === 'boolean' ? { managedWorktree: obj.managedWorktree } : {}),
    ...(cliVersion !== undefined ? { cliVersion } : {}),
    ...(cliVersionStatus !== undefined ? { cliVersionStatus } : {}),
    ...(template ? { template } : {}),
  }
}

/**
 * Merge an existing session's frozen launch configuration with a resumed launch's configuration,
 * preserving initial launch details that resume does not re-specify (such as original model,
 * reasoning effort, template provenance, setup commands, attachments, and custom command).
 * When an owner resumes a bot-launched templated session, preserves original `origin: 'bot'`,
 * `launchedByBotId`, and frozen `template` provenance (FR-5 / FR-10).
 */
export function mergeCliAgentResumedConfig(
  existing: CliAgentLaunchConfig | null,
  resumed: CliAgentLaunchConfig | null,
): CliAgentLaunchConfig | null {
  if (!resumed) {
    return existing ? normalizeCliAgentLaunchConfig({ ...existing, resumed: true }) : null
  }
  if (!existing) {
    return normalizeCliAgentLaunchConfig({ ...resumed, resumed: true })
  }
  const existingTemplate = existing.template ?? null
  const mergedTemplate = existingTemplate ?? resumed.template ?? null
  const mergedModel = existingTemplate ? existingTemplate.model : (resumed.model ?? existing.model)
  const mergedReasoningEffort = existingTemplate
    ? existingTemplate.reasoningEffort
    : (resumed.reasoningEffort ?? existing.reasoningEffort ?? null)
  const preserveBotProvenance = Boolean(existingTemplate && existing.origin === 'bot')
  const mergedOrigin = preserveBotProvenance ? existing.origin : (resumed.origin ?? existing.origin)
  const mergedLaunchedByBotId = preserveBotProvenance
    ? existing.launchedByBotId
    : resumed.origin === 'bot'
      ? (resumed.launchedByBotId ?? null)
      : resumed.origin === 'user'
        ? undefined
        : existing.launchedByBotId
  const mergedManagedWorktree =
    typeof resumed.managedWorktree === 'boolean' ? resumed.managedWorktree : existing.managedWorktree

  return normalizeCliAgentLaunchConfig({
    harnessId: resumed.harnessId || existing.harnessId,
    agentName: resumed.agentName || existing.agentName,
    customCommand: resumed.customCommand ?? existing.customCommand,
    customArgs: resumed.customArgs.length > 0 ? resumed.customArgs : existing.customArgs,
    launchCommand: resumed.launchCommand ?? existing.launchCommand,
    model: mergedModel,
    ...(mergedReasoningEffort !== null ? { reasoningEffort: mergedReasoningEffort } : {}),
    usesDefaultModel: mergedModel === null,
    allowAllTools: resumed.allowAllTools,
    setupCommands: resumed.setupCommands.length > 0 ? resumed.setupCommands : existing.setupCommands,
    trustPaths: resumed.trustPaths.length > 0 ? resumed.trustPaths : existing.trustPaths,
    attachments: resumed.attachments.length > 0 ? resumed.attachments : existing.attachments,
    task: resumed.task ?? existing.task,
    sessionName: resumed.sessionName ?? existing.sessionName,
    harnessSessionId: resumed.harnessSessionId ?? existing.harnessSessionId,
    resumed: true,
    hooksKind: resumed.hooksKind ?? existing.hooksKind,
    hookSettingsCreated: resumed.hookSettingsCreated,
    ...(mergedOrigin ? { origin: mergedOrigin } : {}),
    ...(mergedLaunchedByBotId !== undefined ? { launchedByBotId: mergedLaunchedByBotId } : {}),
    ...(typeof mergedManagedWorktree === 'boolean' ? { managedWorktree: mergedManagedWorktree } : {}),
    ...(resumed.cliVersion !== undefined
      ? { cliVersion: resumed.cliVersion }
      : existing.cliVersion !== undefined
        ? { cliVersion: existing.cliVersion }
        : {}),
    ...(resumed.cliVersionStatus !== undefined
      ? { cliVersionStatus: resumed.cliVersionStatus }
      : existing.cliVersionStatus !== undefined
        ? { cliVersionStatus: existing.cliVersionStatus }
        : {}),
    ...(mergedTemplate ? { template: mergedTemplate } : {}),
  })
}

/** Extract the launcher origin (`'user' | 'bot' | null`) from a `CliAgentRecord`. */
export function cliAgentOriginOf(agent: Pick<CliAgentRecord, 'config'>): CliAgentLaunchOrigin | null {
  return agent.config?.origin ?? null
}

/** Extract the launching bot ID from a `CliAgentRecord`, or `null` when not bot-launched. */
export function cliAgentLaunchedByBotIdOf(agent: Pick<CliAgentRecord, 'config'>): string | null {
  return agent.config?.launchedByBotId ?? null
}

/** Broadcast event emitted when main-process `cliAgentRuntime` launches or resumes a managed CLI agent terminal. */
export interface CliAgentLaunchEvent {
  terminalId: string
  cliAgentId: string
  shell: string
  cwd: string
  repoPath: string
  worktreePath: string | null
  branch: string | null
  harnessId: string
  agentName: string
  task: string
  sessionName?: string
  harnessSessionId?: string
  hooks?: AgentHooks
  agentStatusSettings?: string
  status?: { activity: AgentActivity; detail: string; at: number }
  /** Managed readiness phase at launch; renderer tabs retain this until a later status update. */
  startupState?: CliAgentStartupState
  /** True while the launch's initial or follow-up task has not completed. */
  pendingTurn?: boolean
  origin: CliAgentLaunchOrigin
  launchedByBotId?: string | null
  resumed: boolean
}

/** Broadcast event emitted when main-process `cliAgentRuntime` removes a linked worktree. */
export interface WorktreeRemovedEvent {
  repoPath: string
  worktreePath: string
  branch?: string | null
  worktreeName?: string | null
  deletedBranch?: string | null
  deletedRemoteBranches?: string[]
  closedTerminalIds: string[]
}

/** Input to start a managed CLI agent through the shared main-process runtime. */
export interface StartCliAgentInput {
  /** Target repository path or alias. */
  repoPath: string
  /** Known agent id from `AGENTS`, or `'custom'` (owner-only; rejected for bot callers). */
  agent?: string
  /** Assigned CLI Agent Template ID or unique name (required for bot callers). */
  template?: string
  /** Custom command when `agent === 'custom'` (`{task}` placeholder supported; owner-only). */
  command?: string
  /** Per-launch model override. An explicitly blank value requests the agent default; omission inherits Preferences. Owner-only. */
  model?: string
  /** Per-launch reasoning/thinking effort; blank or omitted uses the harness default. Owner-only. */
  reasoningEffort?: string
  /** Initial prompt/task. Bots require a non-empty value; owner interactive starts may omit it. */
  task?: string
  /** Optional display name for the session. */
  sessionName?: string
  /** Existing checkout path (main checkout or linked worktree). When omitted in new-worktree mode, creates a new worktree. */
  worktreePath?: string
  /** Explicit new-worktree toggle (defaults to `true` when `worktreePath` is omitted and local branches exist). */
  newWorktree?: boolean
  /** Base branch or ref for new-worktree mode (defaults to effective default branch). */
  baseBranch?: string
  /** Optional explicit base commit SHA for new-worktree mode. */
  baseCommit?: string
  /** Explicit new branch name for new-worktree mode (auto-generated when omitted). */
  newBranch?: string
  /** Optional staged attachments (used by desktop UI). */
  attachments?: SessionAttachment[]
  /** Optional pre-staged prompt file (used by desktop UI). */
  promptFile?: string
  /** Launcher origin (`'user'` default for IPC callers, `'bot'` for bot tools). */
  origin?: CliAgentLaunchOrigin
  /** Launching bot id when `origin === 'bot'`. */
  launchedByBotId?: string | null
}

/** Input to resume an ended/paused CLI agent session through the shared main-process runtime. */
export interface ResumeCliAgentInput {
  /** Existing `cli_agents` id to resume (or omit when resuming from a `savedSession`). */
  cliAgentId?: string
  /** Optional saved-session descriptor (used by Agents panel paused session click). */
  savedSession?: {
    id: string
    repoPath: string
    cwd: string
    agentId: string
    agentName: string
    sessionId: string
    task: string
    sessionName?: string
  }
  /** Optional follow-up message to send immediately once the resumed agent is ready. */
  message?: string
  /** Launcher origin (`'user'` default for IPC callers, `'bot'` for bot tools). */
  origin?: CliAgentLaunchOrigin
  /** Launching bot id when `origin === 'bot'`. */
  launchedByBotId?: string | null
}

/** Result of starting or resuming a managed CLI agent session. */
export interface CliAgentLaunchResult {
  cliAgentId: string
  terminalId: string
  shell: string
  harnessId: string
  agentName: string
  repoPath: string
  worktreePath: string | null
  cwd: string
  branch: string | null
  task: string | null
  sessionName: string | null
  harnessSessionId: string | null
  status: CliAgentStatus
  activity: string | null
  origin: CliAgentLaunchOrigin
  launchedByBotId: string | null
  resumed: boolean
  previousCliAgentId?: string | null
  messageSent?: boolean
  /** Readiness phase after launch/resume, including non-destructive `unverified` timeouts. */
  startupState?: CliAgentStartupState | null
  /** Whether the launch still has an initial or follow-up task awaiting completion. */
  pendingTurn?: boolean
  config: CliAgentLaunchConfig | null
  /** Non-fatal notice, e.g. if a plugin auto-install succeeded or failed. */
  pluginNotice?: { status: 'installed' | 'failed'; pluginName: string; agentId: string; error?: string }
  /** Agent status settings path for hook-enabled sessions (internal metadata). */
  agentStatus?: { settings: string }
}

/** Result of sending a follow-up prompt to a live idle CLI agent. */
export interface SendCliAgentMessageResult {
  cliAgentId: string
  terminalId: string
  accepted: boolean
  status: CliAgentStatus
  activity: string | null
  liveActivity: AgentActivity | null
}

/** Reason why worktree cleanup was skipped when `stop_cli_agent` is called with `removeWorktree: true`. */
export type StopCliAgentCleanupSkippedReason =
  | 'main_checkout'
  | 'existing_checkout'
  | 'no_managed_worktree'
  | 'worktree_not_registered'

/** Options for stopping a CLI agent session, with optional managed worktree/branch cleanup. */
export interface StopCliAgentOptions {
  reason?: string
  /** When true, preflight guards and remove the session's own managed linked worktree after stopping (default false). */
  removeWorktree?: boolean
  /** When removeWorktree is true, also delete the local branch checked out in that worktree (default true when removeWorktree is true). */
  deleteBranch?: boolean
  /** Override dirty/unmerged/unpushed/locked/running-agent cleanup guards (default false; never overrides main-checkout/existing-checkout/unregistered protection). */
  force?: boolean
  /** Caller origin (`'user'` or `'bot'`). */
  origin?: CliAgentLaunchOrigin
}

/** Result of stopping a CLI agent session (idempotent), optionally with managed worktree cleanup. */
export interface StopCliAgentResult {
  cliAgentId: string
  alreadyEnded: boolean
  stopped: boolean
  status: 'ended' | 'running'
  exitCode: number | null
  exitReason: string | null
  resumable: boolean
  /** True when `removeWorktree: true` was requested. */
  cleanupRequested?: boolean
  /** True when cleanup preflight refused without `force: true` (agent was NOT stopped). */
  refused?: boolean
  /** Structured guard refusal details when `refused` is true. */
  guard?: RemoveCliWorktreeGuardDetails
  /** True when the managed linked worktree was removed. */
  worktreeRemoved?: boolean
  /** True when the worktree's local branch was deleted. */
  branchDeleted?: boolean
  /** Local branch name associated with the worktree (deleted or retained), or null. */
  branchName?: string | null
  /** Path of the worktree considered for cleanup, or null. */
  worktreePath?: string | null
  /** Reason cleanup was skipped when the session has no eligible managed linked worktree. */
  cleanupSkippedReason?: StopCliAgentCleanupSkippedReason
  /** Human-readable explanation when cleanup was skipped. */
  cleanupSkippedMessage?: string
  /** True when the session stopped but post-stop worktree/branch cleanup failed partially or completely. */
  partialFailure?: boolean
  /** Primary cleanup error message when post-stop cleanup failed. */
  cleanupError?: string
  /** Individual cleanup step failures, if any. */
  partialFailures?: Array<{ step: string; target: string; error: string }>
  /** Additional live CLI agents closed in the same worktree (only when `force: true`). */
  closedCliAgentIds?: string[]
  /** Built-in agent chats stopped/relocated in the removed worktree. */
  stoppedAgentChats?: number
  /** Paused saved sessions dismissed for the removed worktree. */
  dismissedSavedSessions?: number
  /** True if pinned-worktree metadata was cleared for the removed worktree. */
  clearedPinnedWorktree?: boolean
}

/** Input for removing a linked CLI agent worktree and optionally its branch(es). */
export interface RemoveCliWorktreeInput {
  /** Repository path or alias. */
  repoPath: string
  /** Linked worktree path (main checkout is always rejected). */
  worktreePath: string
  /** Also delete the local branch checked out in the worktree (default `false`). */
  deleteBranch?: boolean
  /** Explicit linked remote branch names (e.g. `origin/feat-foo`) to delete. Never deletes remote branches unless explicitly named. */
  deleteRemoteBranches?: string[]
  /** Override dirty, unmerged/unpushed, and running-agent safety guards (default `false`). */
  force?: boolean
  /** Caller origin (`'user'` or `'bot'`). */
  origin?: CliAgentLaunchOrigin
}

/** Structured guard refusal details returned when `removeWorktree` refuses without `force: true`. */
export interface RemoveCliWorktreeGuardDetails {
  dirty: boolean
  unmerged: boolean
  unpushed: boolean
  runningCliAgents: number
  runningAgentChats: number
  locked?: boolean
  conflicts?: boolean
  reasons: string[]
}

/** Result of removing a linked CLI agent worktree. */
export interface RemoveCliWorktreeResult {
  removed: boolean
  refused?: boolean
  guard?: RemoveCliWorktreeGuardDetails
  repoPath: string
  worktreePath: string
  worktreeName: string
  branch: string | null
  deletedBranch: string | null
  deletedRemoteBranches: string[]
  closedCliAgentIds: string[]
  closedTerminalIds: string[]
  stoppedAgentChats: number
  clearedPinnedWorktree: boolean
  dismissedSavedSessions: number
  partialFailures: Array<{ step: string; target: string; error: string }>
}

const MESSAGE_EVENT_TYPES: ReadonlySet<string> = new Set([
  'agent_user_message',
  'agent_assistant_message',
  'agent_thinking',
  'agent_tool_call',
  'agent_tool_result',
])

/** True when `eventType` projects a row into `cli_agent_messages`. */
export function isCliAgentMessageEventType(eventType: string): boolean {
  return MESSAGE_EVENT_TYPES.has(eventType)
}

/** True when `eventType` is one of the six CLI agent conversation event types. */
export function isCliAgentConversationEventType(eventType: string): eventType is CliAgentConversationEventType {
  return MESSAGE_EVENT_TYPES.has(eventType) || eventType === 'agent_turn_completed'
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

function nullableTrimmedString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

function nullableInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : null
}

function stringifyPayloadField(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return ''
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function validMessageStatus(value: unknown): CliAgentMessageStatus | null {
  return value === 'done' || value === 'error' || value === 'aborted' || value === 'running' ? value : null
}

function validTurnStatus(value: unknown): CliAgentTurnStatus {
  return value === 'failed' || value === 'aborted' ? value : 'done'
}

/**
 * Convert a stored conversation message event into a `CliAgentMessageRecord`
 * (mirroring SQLite `projectMessageRow` 1:1 for live renderer appends).
 */
export function storedEventToCliAgentMessage(event: StoredEvent, id: number): CliAgentMessageRecord | null {
  const payload = (event.payload ?? {}) as Record<string, unknown>
  switch (event.type) {
    case 'agent_user_message':
      return {
        id,
        agentId: event.streamId,
        eventSeq: event.seq,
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
        at: event.at,
      }
    case 'agent_assistant_message':
      return {
        id,
        agentId: event.streamId,
        eventSeq: event.seq,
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
        at: event.at,
      }
    case 'agent_thinking':
      return {
        id,
        agentId: event.streamId,
        eventSeq: event.seq,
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
        at: event.at,
      }
    case 'agent_tool_call':
      return {
        id,
        agentId: event.streamId,
        eventSeq: event.seq,
        role: 'assistant',
        kind: 'tool_call',
        text: '',
        toolName: nullableString(payload.toolName) ?? '',
        toolCallId: nullableString(payload.toolCallId),
        toolInput: stringifyPayloadField(payload.input),
        toolOutput: null,
        status: 'running',
        error: null,
        turnId: nullableString(payload.turnId),
        sourceKey: nullableString(payload.sourceKey),
        at: event.at,
      }
    case 'agent_tool_result': {
      const isError = Boolean(payload.isError)
      const output = stringifyPayloadField(payload.output)
      const status = validMessageStatus(payload.status) ?? (isError ? 'error' : 'done')
      const error = nullableString(payload.error) ?? (isError && output ? output : null)
      return {
        id,
        agentId: event.streamId,
        eventSeq: event.seq,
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
        at: event.at,
      }
    }
    default:
      return null
  }
}

/** Convert an `agent_turn_completed` stored event into a `CliAgentTurnCompletionRecord`. */
export function storedEventToTurnCompletion(event: StoredEvent): CliAgentTurnCompletionRecord | null {
  if (event.type !== 'agent_turn_completed') return null
  const payload = (event.payload ?? {}) as Record<string, unknown>
  return {
    eventSeq: event.seq,
    turnId: nullableString(payload.turnId),
    status: validTurnStatus(payload.status),
    error: nullableTrimmedString(payload.error),
    at: event.at,
  }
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
        config: normalizeCliAgentLaunchConfig(payload.config ?? payload.launchConfig),
        exitCode: null,
        exitReason: null,
        messageCount: 0,
        lastMessageAt: null,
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
        status: current.endedAt === null ? 'working' : 'idle',
        updatedAt: event.at,
        lastSeq: event.seq,
      }
    }
    case 'agent_resumed': {
      if (!current) return undefined
      const status = isCliAgentStatus(payload.status) ? payload.status : 'idle'
      const hasConfig = payload.config !== undefined || payload.launchConfig !== undefined
      return {
        ...current,
        ...(typeof payload.harnessId === 'string' && payload.harnessId.trim() ? { harnessId: payload.harnessId.trim() } : {}),
        ...(typeof payload.repoPath === 'string' && payload.repoPath.trim() ? { repoPath: payload.repoPath } : {}),
        ...(payload.worktreePath !== undefined ? { worktreePath: nullableString(payload.worktreePath) } : {}),
        ...(typeof payload.cwd === 'string' && payload.cwd.trim() ? { cwd: payload.cwd } : {}),
        ...(payload.branch !== undefined ? { branch: nullableString(payload.branch) } : {}),
        ...(payload.task !== undefined ? { task: nullableString(payload.task) } : {}),
        ...(payload.sessionName !== undefined ? { sessionName: nullableString(payload.sessionName) } : {}),
        ...(payload.harnessSessionId !== undefined ? { harnessSessionId: nullableString(payload.harnessSessionId) } : {}),
        status,
        activity: payload.activity !== undefined ? nullableString(payload.activity) : null,
        ...(hasConfig ? { config: normalizeCliAgentLaunchConfig(payload.config ?? payload.launchConfig) } : {}),
        endedAt: null,
        exitCode: null,
        exitReason: null,
        updatedAt: event.at,
        lastSeq: event.seq,
      }
    }
    case 'agent_status_changed': {
      if (!current) return undefined
      if (!isCliAgentStatus(payload.status)) return current
      return {
        ...current,
        status: current.endedAt === null ? payload.status : 'idle',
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
        status: 'idle',
        endedAt: event.at,
        exitCode: nullableInt(payload.exitCode),
        exitReason: nullableTrimmedString(payload.reason),
        updatedAt: event.at,
        lastSeq: event.seq,
      }
    }
    case 'agent_user_message':
    case 'agent_assistant_message':
    case 'agent_thinking':
    case 'agent_tool_call':
    case 'agent_tool_result': {
      if (!current) return undefined
      const lastMessageAt =
        current.lastMessageAt === null || event.at > current.lastMessageAt ? event.at : current.lastMessageAt
      return {
        ...current,
        messageCount: current.messageCount + 1,
        lastMessageAt,
        updatedAt: event.at,
        lastSeq: event.seq,
      }
    }
    case 'agent_turn_completed': {
      if (!current) return undefined
      return {
        ...current,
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
