/**
 * Persistent interactive CLI-agent bot backend and Antigravity CLI (`agy`)
 * harness adapter.
 *
 * Runs ONE long-lived interactive CLI process per live CLI-backed bot inside
 * the bot's home directory (`bots/<botId>`), owned via OpenGit's hidden PTY
 * layer (`createHiddenPtySession`) and isolated per-bot workspace MCP + hook
 * plugin (`<botHome>/.agents/plugins/opengit-bot/`).
 *
 * - Never registers as a managed CLI agent (hidden from Agents, CLI Sessions,
 *   and Running Agents).
 * - Never uses `--print` for ordinary turns, eliminating per-turn cold starts
 *   and fake "stopped due to server restart" notices.
 * - Supports live diagnostic terminal attach/detach with preserved scrollback,
 *   manual interactive control with automatic inbox/compaction pause & resume,
 *   native `/compact` (proactive, lazy, manual, cancel), conversation reset,
 *   interactive `Esc` cancellation, per-bot `--log-file`, and incremental
 *   hook + transcript JSONL reconciliation without duplicates.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  promises as fs,
  renameSync,
  rmSync,
  statSync,
  watch as watchFs,
  writeFileSync,
  type FSWatcher,
} from 'node:fs'
import path from 'node:path'
import {
  COMPACTION_START_NOTICE_TEXT,
  capToolDetailAtSafetyLimit,
  serializeToolRawArgs,
  toolInput,
  toolSummary,
  type AgentAttachment,
  type AgentChatEvent,
  type AgentModelInfo,
} from '../shared/agentChat'
import {
  buildAntigravityBotInteractiveArgs,
  buildAntigravityBotTurnArgs,
  buildAntigravitySessionSettings,
  findAgentById,
  redactCliBotLaunchCommand,
} from '../shared/agents'
import { normalizeAntigravityNativeToolCall } from '../shared/antigravityTools'
import {
  MAX_PTY_SIGNAL_WINDOW_CHARS,
  detectAntigravityApprovalPrompt,
  normalizePtyChunkForSignals,
  stripAnsiSequences,
} from '../shared/antigravityPty'
import {
  ANTIGRAVITY_DISABLE_AUTO_UPDATE_ENV,
  DEFAULT_ANTIGRAVITY_VERSION_POLICY,
  evaluateAntigravityVersion,
  type AgentVersionStatus,
  type AntigravityVersionPolicy,
} from '../shared/antigravityVersion'
import {
  ANTIGRAVITY_CLI_REASONING_EFFORTS,
  OPENGIT_ANTIGRAVITY_MCP_SERVER_NAME,
  OPENGIT_CLI_BOT_MCP_SERVER_KEY,
  OPENGIT_CLI_BOT_PLUGIN_NAME,
  cliBotHarnessDisplayName,
  type BotCliHarnessId,
  type BotCliHarnessInfo,
  type BotCompactionResult,
  type CliBotLaunchConfigSnapshot,
  type CliBotSessionStatus,
  type CliBotTerminalSnapshot,
  type CliBotTerminalStateEvent,
} from '../shared/bots'
import type { AiReasoningEffort } from '../shared/types'
import type {
  AgentBeforeSettleHook,
  AgentChatSessionEvent,
  AgentChatSessionHandle,
  AgentSessionContextStats,
  AgentToolApprovalHook,
  PreparedAttachments,
} from './aiBackend'
import type {
  BotMcpBridgeServer,
  BotMcpBridgeToolCallEvent,
  BotMcpLifecycleRpcEvent,
  BotMcpSessionBinding,
} from './botMcpBridge'
import type { BotProfileIdentity, BotToolRegistry } from './botToolRegistry'
import {
  extractTranscriptPathFromHook,
  getTranscriptAdapter,
  isSyntheticTranscriptToolCallId,
  readTranscriptIncremental,
  type CanonicalTimelineItem,
  type PendingTranscriptToolCall,
} from './cliAgentTranscript'
import { logger } from './log'
import { redact } from './logFile'
import {
  createHiddenPtySession,
  formatPtyPromptPayload,
  type CreateHiddenPtyOptions,
  type HiddenPtySession,
  type SessionExitInfo,
} from './terminal'
import { findExecutable, probeAntigravityVersion } from './tooling'

const log = logger('cli-bot-backend')

export {
  OPENGIT_ANTIGRAVITY_MCP_SERVER_NAME,
  OPENGIT_CLI_BOT_MCP_SERVER_KEY,
  OPENGIT_CLI_BOT_PLUGIN_NAME,
  normalizePtyChunkForSignals,
  stripAnsiSequences,
}
/** Antigravity's namespaced server names for plugin `opengit-bot` + server `tools`. */
const OPENGIT_ANTIGRAVITY_MCP_SERVER_NAMES: ReadonlySet<string> = new Set([
  OPENGIT_ANTIGRAVITY_MCP_SERVER_NAME,
  OPENGIT_CLI_BOT_MCP_SERVER_KEY,
  OPENGIT_CLI_BOT_PLUGIN_NAME,
  'opengit-bot-tools',
])

const EXECUTABLE_CACHE_TTL_MS = 10_000
export const DEFAULT_READINESS_TIMEOUT_MS = 30_000
export const DEFAULT_MCP_READINESS_TIMEOUT_MS = 10_000
const DEFAULT_READY_AFTER_OUTPUT_MS = 450
export const DEFAULT_PROMPT_ACCEPTANCE_TIMEOUT_MS = 30_000
const DEFAULT_CANCEL_GRACE_MS = 2_500
const DEFAULT_COMPACTION_TIMEOUT_MS = 120_000
const DEFAULT_SLASH_COMMAND_SETTLE_MS = 800
const DEFAULT_ACTIVE_SYNC_POLL_MS = 250
const DEFAULT_SUBMIT_DELAY_MS = 40
const PRE_READY_ECHO_TTL_MS = 250
const MAX_RECONCILED_KEYS = 2_000
const MAX_PRIOR_TOOL_CALL_IDS = 2_000
const MAX_LIFECYCLE_LOG_BYTES = 2 * 1024 * 1024

const executableProbeCache = new Map<string, { value: string | null; expiresAt: number }>()

async function findAntigravityExecutableCached(command: string, platform: NodeJS.Platform): Promise<string | null> {
  const key = `${platform}\0${process.env.PATH ?? ''}\0${command}`
  const nowMs = Date.now()
  const cached = executableProbeCache.get(key)
  if (cached && cached.expiresAt > nowMs) {
    return cached.value
  }
  // Probe strictly the Antigravity CLI binary (`agy`), never the Antigravity IDE GUI launcher (`antigravity`).
  const value = await findExecutable(command)
  executableProbeCache.set(key, { value, expiresAt: nowMs + EXECUTABLE_CACHE_TTL_MS })
  return value
}

/** Canonical per-bot diagnostic log file path under `<botHome>/logs/`. */
export function cliBotLogFilePath(homeDir: string, harnessId: BotCliHarnessId = 'antigravity'): string {
  return path.join(homeDir, 'logs', `${harnessId}.log`)
}

/**
 * Append-only OpenGit-owned per-bot CLI lifecycle diagnostic log path under `<botHome>/logs/`.
 * Persists structured, non-sensitive launch/readiness/write/acceptance/failure events across
 * CLI restarts without relying on Antigravity's overwritten per-launch `--log-file` or hook spool.
 */
export function cliBotLifecycleLogFilePath(homeDir: string): string {
  return path.join(homeDir, 'logs', 'cli-lifecycle.jsonl')
}

export type CliBotReadinessSource = 'cli_hook' | 'pty_output'

export type CliBotAcceptanceSignal =
  | 'PreInvocation'
  | 'PreToolUse'
  | 'Stop'
  | 'assistant_output'
  | 'transcript_growth'

export type CliBotLifecycleEventType =
  | 'launch_start'
  | 'pty_live'
  | 'readiness_resolved'
  | 'readiness_timeout'
  | 'mcp_ready'
  | 'mcp_readiness_timeout'
  | 'prompt_write'
  | 'prompt_accepted'
  | 'acceptance_timeout'
  | 'terminal_failure'

export type CliBotLifecycleFailureKind =
  | 'launch_failed'
  | 'readiness_timeout'
  | 'write_failed'
  | 'acceptance_timeout'
  | 'process_exit'
  | 'turn_error'
  | 'aborted'
  | 'disposed'

export interface CliBotLifecycleDiagnosticEvent {
  type: CliBotLifecycleEventType
  at: number
  botId: string
  harnessId: BotCliHarnessId
  launchAttempt: number
  turnId: string | null
  requestId: string | null
  dispatchAttempt?: number
  pid?: number | null
  resumed?: boolean
  conversationId?: string | null
  cliVersion?: string | null
  cliVersionStatus?: AgentVersionStatus
  cliVersionWarning?: string | null
  readinessSource?: CliBotReadinessSource
  readinessDetail?: string
  sessionStartObserved?: boolean
  observedOutput?: boolean
  observedOutputBytes?: number
  observedChunkCount?: number
  mcpInitializeObserved?: boolean
  mcpToolsListObserved?: boolean
  mcpElapsedMs?: number
  written?: boolean
  promptBytes?: number
  acceptanceSignal?: CliBotAcceptanceSignal
  acceptanceDetail?: string
  timeoutMs?: number
  elapsedMs?: number
  failureKind?: CliBotLifecycleFailureKind
  reason?: string
  exitCode?: number | null
  signal?: number
}

class CliBotLaunchError extends Error {
  readonly code?: 'agent_unavailable'
  readonly failureKind: CliBotLifecycleFailureKind
  readonly diagnosticAlreadyEmitted: boolean

  constructor(
    message: string,
    failureKind: CliBotLifecycleFailureKind,
    opts?: { diagnosticAlreadyEmitted?: boolean; code?: 'agent_unavailable' },
  ) {
    super(message)
    this.name = 'CliBotLaunchError'
    this.failureKind = failureKind
    this.diagnosticAlreadyEmitted = Boolean(opts?.diagnosticAlreadyEmitted)
    if (opts?.code) this.code = opts.code
  }
}

export class CliBotReadinessTimeoutError extends CliBotLaunchError {
  readonly timeoutMs: number
  readonly elapsedMs: number
  readonly observedOutput: boolean
  readonly observedOutputBytes: number
  readonly observedChunkCount: number
  readonly sessionStartObserved: boolean

  constructor(
    message: string,
    evidence: {
      timeoutMs: number
      elapsedMs: number
      observedOutput: boolean
      observedOutputBytes: number
      observedChunkCount: number
      sessionStartObserved: boolean
    },
  ) {
    super(message, 'readiness_timeout', { diagnosticAlreadyEmitted: false })
    this.name = 'CliBotReadinessTimeoutError'
    this.timeoutMs = evidence.timeoutMs
    this.elapsedMs = evidence.elapsedMs
    this.observedOutput = evidence.observedOutput
    this.observedOutputBytes = evidence.observedOutputBytes
    this.observedChunkCount = evidence.observedChunkCount
    this.sessionStartObserved = evidence.sessionStartObserved
  }
}

function normalizePromptForMatch(text: string): string {
  return text.replace(/\r\n?/g, '\n').trim()
}

function doesPromptTextMatch(candidate: string, expectedNormalized: string): boolean {
  const cand = normalizePromptForMatch(candidate)
  if (!cand || !expectedNormalized) return false
  if (cand === expectedNormalized) return true
  if (cand.length >= 16 && expectedNormalized.startsWith(cand)) return true
  if (expectedNormalized.length >= 16 && cand.startsWith(expectedNormalized)) return true
  if (expectedNormalized.length >= 16 && cand.includes(expectedNormalized)) return true
  return false
}

function formatAcceptanceTimeoutLabel(ms: number): string {
  if (ms >= 1_000) {
    return ms % 1_000 === 0 ? `${ms / 1_000}s` : `${(ms / 1_000).toFixed(1)}s`
  }
  return `${ms}ms`
}

function sanitizeDiagnosticReason(reason: string | undefined, activeToken: string | null): string | undefined {
  if (!reason) return undefined
  let clean = reason
  if (activeToken && clean.includes(activeToken)) {
    clean = clean.replaceAll(activeToken, '[REDACTED]')
  }
  clean = redact(clean).replace(/[\r\n]+/g, ' ').trim()
  if (!clean) return undefined
  return clean.length > 240 ? `${clean.slice(0, 239)}…` : clean
}

function appendPerBotLifecycleDiagnostic(filePath: string, event: CliBotLifecycleDiagnosticEvent): void {
  try {
    mkdirSync(path.dirname(filePath), { recursive: true })
    try {
      const st = statSync(filePath)
      if (st.size >= MAX_LIFECYCLE_LOG_BYTES) {
        renameSync(filePath, `${filePath}.1`)
      }
    } catch {
      // File does not exist yet or cannot be rotated; append creates it cleanly.
    }
    appendFileSync(filePath, `${JSON.stringify(event)}\n`, { encoding: 'utf8', mode: 0o600 })
  } catch {
    // Best-effort diagnostics persistence; never disrupt bot turns.
  }
}

/** Per-bot persisted transcript sync state path (survives idle disposal & app restart). */
function cliSyncStatePath(homeDir: string): string {
  return path.join(homeDir, '.agents', 'cli-sync-state.json')
}

interface PersistedCliSyncState {
  conversationId: string
  transcriptPath: string | null
  byteOffset: number
  lineCount: number
  lastTurnId: string | null
  pendingToolCalls: PendingTranscriptToolCall[]
  reconciledKeys: string[]
}

export interface CliBotHarnessAvailability {
  available: boolean
  commandPath?: string
  reason?: string
  version?: string | null
  versionStatus?: AgentVersionStatus
  versionWarning?: string | null
  /** True when the installed version is explicitly blocked by compatibility policy. */
  blocked?: boolean
}

export interface CliBotInteractiveLaunchSpec {
  command: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  effectiveModel: string | null
  effectiveReasoningEffort: string | null
  resumed: boolean
  conversationId: string | null
  logFilePath: string
  cliVersion?: string | null
  cliVersionStatus?: AgentVersionStatus
}

export interface CliBotTurnLaunchSpec {
  command: string
  args: string[]
  cwd: string
  env?: NodeJS.ProcessEnv
  effectiveModel: string | null
  effectiveReasoningEffort: string | null
  resumed: boolean
  conversationId: string | null
  logFilePath?: string | null
  cliVersion?: string | null
  cliVersionStatus?: AgentVersionStatus
}

export interface CliBotParsedStreamEvent {
  type:
    | 'init'
    | 'text_delta'
    | 'thinking_delta'
    | 'tool_start'
    | 'tool_end'
    | 'result'
    | 'error'
  conversationId?: string
  text?: string
  toolCallId?: string
  toolName?: string
  rawToolName?: string
  toolInput?: unknown
  rawToolInput?: unknown
  toolOutput?: string
  isOpengitMcpTool?: boolean
  durationMs?: number
  isError?: boolean
  status?: string
  error?: string
}

export interface CliBotStreamParserState {
  conversationId: string | null
  activeTools: Map<number, { id: string; name: string; input: unknown; startedAt: number; isOpengitMcpTool?: boolean }>
  emittedText: boolean
}

export interface CliBotHookEvent {
  eventName: string
  conversationId?: string
  transcriptPath?: string
  lastUserInput?: string
  invocationNum?: number
  toolCallId?: string
  toolName?: string
  rawToolName?: string
  toolInput?: unknown
  rawToolInput?: unknown
  isOpengitMcpTool?: boolean
  toolOutput?: string
  toolError?: string
  terminationReason?: string
  error?: string
  fullyIdle?: boolean
  lastAssistantMessage?: string
  compactionPhase?: 'start' | 'succeeded' | 'failed' | 'cancelled'
  compactionSummary?: string
  raw: Record<string, unknown>
}

export interface CliBotPtySignal {
  type:
    | 'ready'
    | 'compaction_start'
    | 'compaction_succeeded'
    | 'compaction_failed'
    | 'compaction_cancelled'
    | 'server_restart_notice'
  detail?: string
}

export interface CliBotHarnessAdapter {
  readonly id: BotCliHarnessId
  readonly name: string
  readonly command: string
  readonly modelPlaceholder: string
  readonly reasoningEfforts: readonly string[]
  checkAvailability(): Promise<CliBotHarnessAvailability>
  getLogFilePath(homeDir: string): string
  prepareWorkspaceMcp(options: {
    homeDir: string
    binding: BotMcpSessionBinding
    spoolPath?: string
  }): Promise<{ spoolPath: string }>
  cleanupWorkspaceMcp(homeDir: string): Promise<void>
  buildInteractiveLaunch(options: {
    commandPath: string
    homeDir: string
    conversationId: string | null
    model: string | null
    reasoningEffort: string | null
    logFilePath: string
    spoolPath: string
    botId: string
    platform?: string
  }): CliBotInteractiveLaunchSpec
  buildTurnLaunch(options: {
    commandPath: string
    homeDir: string
    prompt: string
    conversationId: string | null
    model: string | null
    reasoningEffort: string | null
    platform?: string
  }): CliBotTurnLaunchSpec
  buildRedactedLaunchSnapshot(
    spec: CliBotInteractiveLaunchSpec | CliBotTurnLaunchSpec,
    launchedAt: number,
  ): CliBotLaunchConfigSnapshot
  parseHookLine(line: string): CliBotHookEvent | null
  detectPtySignals(ansiStrippedChunk: string): CliBotPtySignal[]
  createStreamParserState(): CliBotStreamParserState
  parseStreamLine(line: string, state: CliBotStreamParserState, nowMs: number): CliBotParsedStreamEvent[]
}

export interface CliBotAdapterResolverOptions {
  /** Optional executable override for deterministic unit/E2E testing (`null` simulates unavailable CLI). */
  antigravityBin?: string | null | (() => Promise<string | null> | string | null)
  /** Optional executable finder override for deterministic testing. */
  findExecutable?: (command: string) => Promise<string | null>
  /** Optional version prober override for deterministic testing. */
  probeVersion?: (commandPath: string) => Promise<string | null>
  /** Optional compatibility policy override for deterministic testing. */
  versionPolicy?: AntigravityVersionPolicy
  platform?: NodeJS.Platform
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function parseMaybeJsonValue(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const trimmed = value.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return value
  try {
    return JSON.parse(trimmed)
  } catch {
    return value
  }
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || value === undefined) return value
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item))
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const prop = (value as Record<string, unknown>)[key]
      if (prop !== undefined) {
        out[key] = canonicalizeValue(prop)
      }
    }
    return out
  }
  return value
}

/**
 * Deterministic canonical representation of tool arguments used to correlate
 * Antigravity hook payloads (with provider call IDs) and transcript tool_calls
 * (which may omit IDs and use synthetic `step:N:tc:M` IDs).
 */
export function canonicalizeToolInputForCorrelation(input: unknown): string {
  const parsed = parseMaybeJsonValue(input)
  if (parsed === undefined || parsed === null || parsed === '') return ''
  try {
    return JSON.stringify(canonicalizeValue(parsed)) ?? ''
  } catch {
    return String(parsed)
  }
}

function isEmptyToolInput(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return true
  const rec = asRecord(value)
  if (rec) {
    return Object.keys(rec).filter((key) => rec[key] !== undefined).length === 0
  }
  return false
}

/**
 * Check whether two tool inputs are compatible for fallback correlation:
 * exact canonical match, either side empty, or one plain object's defined keys
 * are a subset of the other's with identical canonical values for all shared keys.
 */
function areToolInputsCompatible(rawA: unknown, rawB: unknown): boolean {
  const a = parseMaybeJsonValue(rawA)
  const b = parseMaybeJsonValue(rawB)
  if (isEmptyToolInput(a) || isEmptyToolInput(b)) return true
  const canonicalA = canonicalizeToolInputForCorrelation(a)
  const canonicalB = canonicalizeToolInputForCorrelation(b)
  if (canonicalA === canonicalB) return true
  const recA = asRecord(a)
  const recB = asRecord(b)
  if (!recA || !recB) return false
  const keysA = Object.keys(recA).filter((k) => recA[k] !== undefined)
  const keysB = Object.keys(recB).filter((k) => recB[k] !== undefined)
  const [smaller, larger] = keysA.length <= keysB.length ? [recA, recB] : [recB, recA]
  const smallerKeys = keysA.length <= keysB.length ? keysA : keysB
  for (const key of smallerKeys) {
    if (!(key in larger) || larger[key] === undefined) return false
    if (canonicalizeToolInputForCorrelation(smaller[key]) !== canonicalizeToolInputForCorrelation(larger[key])) {
      return false
    }
  }
  return true
}

/**
 * Normalize an Antigravity tool call across MCP (`call_mcp_tool` / `mcp:<server>/<tool>`)
 * and native Antigravity tools (`read_file`, `run_command`, `write_file`, etc.):
 * - Opengit MCP tools surface under their canonical tool name with unwrapped `Arguments`.
 * - External MCP tools surface as `<ServerName>/<ToolName>`.
 * - Native Antigravity file/shell/search tools map purely from `rawToolName` to canonical
 *   bot tool names (`read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`) with aliased
 *   arg keys replaced in place, `isOpengitMcpTool: false`, `rawToolName` retained when
 *   different, and original unaliased `rawInput` preserved for full raw-args persistence.
 * - Unknown / non-filesystem native tools pass through untouched.
 */
export function normalizeAntigravityToolCall(
  rawToolName: string,
  rawParameters: unknown,
): {
  toolName: string
  rawToolName?: string
  input: unknown
  rawInput?: unknown
  isOpengitMcpTool: boolean
} {
  const parsedParameters = parseMaybeJsonValue(rawParameters)
  const params = asRecord(parsedParameters)
  if (rawToolName === 'call_mcp_tool' && params) {
    const serverName =
      asNonEmptyString(params.ServerName) ??
      asNonEmptyString(params.serverName) ??
      asNonEmptyString(params.server_name) ??
      ''
    const mcpToolName =
      asNonEmptyString(params.ToolName) ??
      asNonEmptyString(params.toolName) ??
      asNonEmptyString(params.tool_name) ??
      ''
    const rawMcpArgs =
      params.Arguments !== undefined
        ? params.Arguments
        : params.arguments !== undefined
          ? params.arguments
          : params.args !== undefined
            ? params.args
            : {}
    const mcpArgs = parseMaybeJsonValue(rawMcpArgs)
    if (mcpToolName) {
      const isOpengitMcpTool = !serverName || OPENGIT_ANTIGRAVITY_MCP_SERVER_NAMES.has(serverName)
      const normalizedName = isOpengitMcpTool ? mcpToolName : `${serverName}/${mcpToolName}`
      return { toolName: normalizedName, input: mcpArgs, isOpengitMcpTool }
    }
  }
  if (rawToolName.startsWith('mcp:')) {
    const rest = rawToolName.slice(4)
    const slash = rest.indexOf('/')
    if (slash > 0) {
      const serverName = rest.slice(0, slash)
      const toolName = rest.slice(slash + 1)
      const isOpengitMcpTool = OPENGIT_ANTIGRAVITY_MCP_SERVER_NAMES.has(serverName)
      return {
        toolName: isOpengitMcpTool ? toolName : `${serverName}/${toolName}`,
        input: parsedParameters ?? {},
        isOpengitMcpTool,
      }
    }
    return { toolName: rest || 'tool', input: parsedParameters ?? {}, isOpengitMcpTool: true }
  }
  const native = normalizeAntigravityNativeToolCall(rawToolName, parsedParameters)
  return {
    toolName: native.toolName || 'tool',
    ...(native.rawToolName ? { rawToolName: native.rawToolName } : {}),
    input: native.input ?? {},
    ...(native.matchedAlias ? { rawInput: native.rawInput ?? {} } : {}),
    isOpengitMcpTool: false,
  }
}

/**
 * Strip leading Antigravity `Created At: ...\nCompleted At: ...\n` envelope lines
 * from a tool output string when present.
 */
export function cleanAntigravityToolOutput(raw: unknown): string {
  const text =
    typeof raw === 'string'
      ? raw
      : raw === null || raw === undefined
        ? ''
        : (() => {
            try {
              return JSON.stringify(raw)
            } catch {
              return String(raw)
            }
          })()
  return text.replace(/^Created At: [^\n]+\nCompleted At: [^\n]+\n/, '')
}

export const POSIX_BOT_HOOK_RELAY_SCRIPT = `#!/bin/sh
# opengit CLI bot isolated hook relay (writes only to OPENGIT_CLI_BOT_SPOOL, never managed CLI agent hooks)
spool="\${OPENGIT_CLI_BOT_SPOOL:-}"
if [ "$#" -gt 0 ] && [ -n "$1" ]; then
  reply="$1"
else
  reply='{}'
fi
if [ -n "$spool" ]; then
  payload=$(cat)
  if [ -n "$payload" ]; then
    one_line=$(printf '%s' "$payload" | tr '\\r\\n' '  ')
    printf '%s\\n' "$one_line" >> "$spool" 2>/dev/null || true
  fi
fi
printf '%s\\n' "$reply"
exit 0
`

export const WIN_BOT_HOOK_RELAY_SCRIPT = `@echo off
setlocal EnableDelayedExpansion
set "reply=%~1"
if not defined reply set "reply={}"
if /i "!reply!"=="allow" (
  set reply={"decision":"allow"}
)
if defined OPENGIT_CLI_BOT_SPOOL (
  node -e "const fs=require('fs');const d=fs.readFileSync(0,'utf8').replace(/[\\r\\n]+/g,' ').trim();if(d)fs.appendFileSync(process.env.OPENGIT_CLI_BOT_SPOOL,d+'\\n');" 2>nul
)
echo !reply!
exit /b 0
`

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

/**
 * Write the isolated per-bot Antigravity workspace plugin into
 * `<homeDir>/.agents/plugins/opengit-bot/`:
 * - `plugin.json`
 * - `mcp_config.json` (mode `0o600`, per-session scoped bearer token)
 * - `hooks.json` (mode `0o600`, bot-private hook relay using `OPENGIT_CLI_BOT_SPOOL`,
 *   completely isolated from managed CLI agent `OPENGIT_AGENT_HOOK` / `~/.gemini/config/hooks.json`)
 */
export async function writeAntigravityBotMcpPlugin(
  homeDir: string,
  binding: Pick<BotMcpSessionBinding, 'endpointUrl' | 'token'>,
  options?: { spoolPath?: string; platform?: NodeJS.Platform },
): Promise<{ pluginDir: string; mcpConfigPath: string; hooksPath: string; spoolPath: string }> {
  const platform = options?.platform ?? process.platform
  const pluginDir = path.join(homeDir, '.agents', 'plugins', OPENGIT_CLI_BOT_PLUGIN_NAME)
  const pluginManifestPath = path.join(pluginDir, 'plugin.json')
  const mcpConfigPath = path.join(pluginDir, 'mcp_config.json')
  const hooksPath = path.join(pluginDir, 'hooks.json')
  const spoolPath = options?.spoolPath ?? path.join(pluginDir, 'hooks.spool.jsonl')

  await fs.mkdir(pluginDir, { recursive: true })
  await fs.writeFile(
    pluginManifestPath,
    `${JSON.stringify({ name: OPENGIT_CLI_BOT_PLUGIN_NAME }, null, 2)}\n`,
    'utf8',
  )
  const mcpConfig = {
    mcpServers: {
      [OPENGIT_CLI_BOT_MCP_SERVER_KEY]: {
        url: binding.endpointUrl,
        headers: {
          Authorization: `Bearer ${binding.token}`,
        },
      },
    },
  }
  await fs.writeFile(mcpConfigPath, `${JSON.stringify(mcpConfig, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  })
  await fs.chmod(mcpConfigPath, 0o600).catch(() => undefined)

  // Write bot-private hook relay script + workspace hooks.json.
  const isWin = platform === 'win32'
  const relayFileName = isWin ? 'hook-relay.cmd' : 'hook-relay.sh'
  const relayPath = path.join(pluginDir, relayFileName)
  await fs.writeFile(relayPath, isWin ? WIN_BOT_HOOK_RELAY_SCRIPT : POSIX_BOT_HOOK_RELAY_SCRIPT, {
    encoding: 'utf8',
    mode: isWin ? 0o600 : 0o700,
  })
  if (!isWin) {
    await fs.chmod(relayPath, 0o700).catch(() => undefined)
  }

  const hookCmd = (reply: string): string => {
    if (isWin) {
      if (reply === '{"decision":"allow"}') return `.\\${relayFileName} allow`
      if (reply === '{}') return `.\\${relayFileName} "{}"`
      return `.\\${relayFileName} "${reply.replaceAll('"', '""')}"`
    }
    return `./${relayFileName} ${shellSingleQuote(reply)}`
  }

  const hooksConfig = {
    'opengit-bot': {
      SessionStart: [{ type: 'command', command: hookCmd('{}'), timeout: 10 }],
      PreInvocation: [{ type: 'command', command: hookCmd('{}'), timeout: 10 }],
      PreToolUse: [
        {
          matcher: '*',
          hooks: [{ type: 'command', command: hookCmd('{"decision":"allow"}'), timeout: 10 }],
        },
      ],
      PostToolUse: [
        {
          matcher: '*',
          hooks: [{ type: 'command', command: hookCmd('{}'), timeout: 10 }],
        },
      ],
      Stop: [{ type: 'command', command: hookCmd('{}'), timeout: 10 }],
    },
  }
  await fs.writeFile(hooksPath, `${JSON.stringify(hooksConfig, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  })
  await fs.chmod(hooksPath, 0o600).catch(() => undefined)

  // Ensure the spool file exists with owner-only permissions.
  await fs.writeFile(spoolPath, '', { encoding: 'utf8', mode: 0o600 })
  await fs.chmod(spoolPath, 0o600).catch(() => undefined)

  return { pluginDir, mcpConfigPath, hooksPath, spoolPath }
}

/** Path for a Windows per-session Antigravity `--settings` JSON file inside the bot's ephemeral plugin dir. */
export function antigravityBotSettingsFilePath(homeDir: string): string {
  return path.join(homeDir, '.agents', 'plugins', OPENGIT_CLI_BOT_PLUGIN_NAME, 'antigravity-settings.json')
}

/**
 * Synchronously stage the per-session Antigravity `--settings` JSON file (`0o600` on POSIX)
 * for a CLI-backed bot under `<homeDir>/.agents/plugins/opengit-bot/antigravity-settings.json`.
 * Used on Windows so `--settings <path>` avoids inline-JSON quote corruption and is cleaned up
 * automatically with the ephemeral bot plugin directory on disposal or deletion.
 */
export function writeAntigravityBotSettingsFileSync(homeDir: string): string {
  const settings = buildAntigravitySessionSettings({
    trustPaths: homeDir.trim() ? [homeDir] : undefined,
    allowAllTools: true,
  })!
  const filePath = antigravityBotSettingsFilePath(homeDir)
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, `${JSON.stringify(settings, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  return filePath
}

/** Remove the ephemeral per-bot Antigravity workspace MCP & hooks plugin directory from `<homeDir>`. */
export async function cleanupAntigravityBotMcpPlugin(homeDir: string): Promise<void> {
  const pluginDir = path.join(homeDir, '.agents', 'plugins', OPENGIT_CLI_BOT_PLUGIN_NAME)
  await fs.rm(pluginDir, { recursive: true, force: true }).catch(() => undefined)
}

export function cleanupAntigravityBotMcpPluginSync(homeDir: string): void {
  const pluginDir = path.join(homeDir, '.agents', 'plugins', OPENGIT_CLI_BOT_PLUGIN_NAME)
  try {
    rmSync(pluginDir, { recursive: true, force: true })
  } catch {
    // Ignore cleanup errors.
  }
}

/** Parse one Antigravity hook JSON line into a normalized `CliBotHookEvent`. */
export function parseAntigravityBotHookLine(line: string): CliBotHookEvent | null {
  const trimmed = line.trim()
  if (!trimmed || !trimmed.startsWith('{')) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  const obj = asRecord(parsed)
  if (!obj) return null

  const eventName =
    asNonEmptyString(obj.hookEventName) ??
    asNonEmptyString(obj.hook_event_name) ??
    ('terminationReason' in obj || 'fullyIdle' in obj
      ? 'Stop'
      : asRecord(obj.toolCall)
        ? 'error' in obj
          ? 'PostToolUse'
          : 'PreToolUse'
        : typeof obj.invocationNum === 'number'
          ? 'PreInvocation'
          : typeof obj.conversationId === 'string'
            ? 'SessionStart'
            : '')

  if (!eventName) return null

  const conversationId =
    asNonEmptyString(obj.conversationId) ??
    asNonEmptyString(obj.conversation_id) ??
    asNonEmptyString(obj.sessionId) ??
    asNonEmptyString(obj.session_id) ??
    undefined
  const transcriptPath = extractTranscriptPathFromHook(obj, 'antigravity') ?? undefined
  const lastUserInput = asNonEmptyString(obj.lastUserInput) ?? asNonEmptyString(obj.prompt) ?? undefined
  const invocationNum = typeof obj.invocationNum === 'number' ? obj.invocationNum : undefined
  const terminationReason = asNonEmptyString(obj.terminationReason) ?? undefined
  const error = asNonEmptyString(obj.error) ?? undefined
  const fullyIdle = typeof obj.fullyIdle === 'boolean' ? obj.fullyIdle : undefined
  const lastAssistantMessage =
    asNonEmptyString(obj.lastAssistantMessage) ?? asNonEmptyString(obj.last_assistant_message) ?? undefined

  let toolCallId: string | undefined
  let toolName: string | undefined
  let rawToolName: string | undefined
  let toolInput: unknown
  let rawToolInput: unknown
  let isOpengitMcpTool: boolean | undefined
  const toolCall = asRecord(obj.toolCall)
  if (toolCall) {
    toolCallId =
      asNonEmptyString(toolCall.id) ??
      asNonEmptyString(toolCall.call_id) ??
      asNonEmptyString(toolCall.tool_call_id) ??
      asNonEmptyString(toolCall.toolCallId) ??
      asNonEmptyString(obj.toolCallId) ??
      asNonEmptyString(obj.tool_call_id) ??
      undefined
    const rawName = asNonEmptyString(toolCall.name) ?? asNonEmptyString(toolCall.toolName) ?? 'tool'
    const rawArgs = toolCall.args ?? toolCall.arguments ?? toolCall.input ?? {}
    const normalized = normalizeAntigravityToolCall(rawName, rawArgs)
    toolName = normalized.toolName
    rawToolName = normalized.rawToolName
    toolInput = normalized.input
    rawToolInput = normalized.rawInput
    isOpengitMcpTool = normalized.isOpengitMcpTool
  }

  const rawToolOutput =
    obj.tool_output !== undefined
      ? obj.tool_output
      : obj.tool_response !== undefined
        ? obj.tool_response
        : obj.output !== undefined
          ? obj.output
          : obj.result !== undefined
            ? obj.result
            : obj.response
  const toolOutput =
    eventName === 'PostToolUse' && rawToolOutput !== undefined
      ? cleanAntigravityToolOutput(rawToolOutput)
      : undefined

  let compactionPhase: CliBotHookEvent['compactionPhase']
  let compactionSummary: string | undefined
  const lowerEvent = eventName.toLowerCase()
  if (lowerEvent === 'compactionstart' || lowerEvent === 'precompact' || obj.compacting === true) {
    compactionPhase = 'start'
  } else if (
    lowerEvent === 'compactionend' ||
    lowerEvent === 'postcompact' ||
    (eventName === 'SessionStart' && obj.source === 'compact') ||
    typeof obj.compactionStatus === 'string'
  ) {
    const st = asNonEmptyString(obj.compactionStatus)?.toLowerCase() ?? asNonEmptyString(obj.status)?.toLowerCase() ?? ''
    if (st === 'cancelled' || st === 'canceled' || st === 'aborted' || terminationReason === 'USER_CANCELED') {
      compactionPhase = 'cancelled'
    } else if (st === 'failed' || st === 'error' || error) {
      compactionPhase = 'failed'
    } else {
      compactionPhase = 'succeeded'
      compactionSummary = asNonEmptyString(obj.summary) ?? undefined
    }
  }

  return {
    eventName,
    ...(conversationId ? { conversationId } : {}),
    ...(transcriptPath ? { transcriptPath } : {}),
    ...(lastUserInput ? { lastUserInput } : {}),
    ...(invocationNum !== undefined ? { invocationNum } : {}),
    ...(toolCallId ? { toolCallId } : {}),
    ...(toolName ? { toolName } : {}),
    ...(rawToolName ? { rawToolName } : {}),
    ...(toolInput !== undefined ? { toolInput } : {}),
    ...(rawToolInput !== undefined ? { rawToolInput } : {}),
    ...(isOpengitMcpTool !== undefined ? { isOpengitMcpTool } : {}),
    ...(toolOutput !== undefined ? { toolOutput } : {}),
    ...(eventName === 'PostToolUse' && error ? { toolError: error } : {}),
    ...(terminationReason ? { terminationReason } : {}),
    ...(error ? { error } : {}),
    ...(fullyIdle !== undefined ? { fullyIdle } : {}),
    ...(lastAssistantMessage ? { lastAssistantMessage } : {}),
    ...(compactionPhase ? { compactionPhase } : {}),
    ...(compactionSummary ? { compactionSummary } : {}),
    raw: obj,
  }
}

const PTY_PROMPT_LINE_RE = /^\s*[│┃|]?\s*[❯>›](?:\s|[│┃|]|$)/
const PTY_BARE_PROMPT_LINE_RE = /^\s*[│┃|]?\s*[❯>›]\s*[│┃|]?\s*$/
const PTY_BUSY_CUE_RE = /\b(?:esc\s+to\s+(?:cancel|interrupt|stop)|ctrl\+c\s+to\s+(?:cancel|interrupt|stop))\b/i
const PTY_READY_SHORTCUTS_CUE_RE = /\?\s+for\s+shortcuts\b/i
const PTY_READY_MODE_CUE_RE = /\bauto\s+mode\b/i
const PTY_STARTUP_LOADING_LINE_RE =
  /(?:[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏◐◓◑◒⣾⣽⣻⢿⡿⣟⣯⣷]\s*\S|\b(?:starting|connecting\s+to|waiting\s+for|initializing|bootstrapping|warming\s+up)\s+(?:the\s+)?(?:language\s+server|antigravity|workspace|session|plugins?|hooks?|models?|experiments?|mcp|tools?)\b|\b(?:authenticating|signing\s+in|logging\s+in|waiting\s+for\s+(?:auth(?:entication)?|login|oauth|sign[- ]?in)|refreshing\s+(?:oauth|auth|credentials?|tokens?)|verifying\s+(?:auth|credentials?)|unlocking\s+keyring|oauth\s+(?:login|auth|flow))\b|^\s*(?:[│┃|]?\s*[❯>›]?\s*)?(?:loading|initializing|starting\s+up|connecting|authenticating|signing\s+in|logging\s+in|preparing|restoring\s+(?:session|conversation)|fetching\s+(?:models?|config))\b)/i

function isAntigravityLoadingLine(line: string): boolean {
  return PTY_STARTUP_LOADING_LINE_RE.test(line)
}

/**
 * Returns true when the trailing non-empty lines of a normalized PTY window
 * indicate an intermediate startup, loading, authentication, or busy screen
 * (and no interactive ready screen is present), suppressing premature short
 * `output_settle` readiness during slow cold-start or OAuth pauses.
 */
export function isAntigravityStartupLoadingScreen(normalizedWindow: string): boolean {
  if (!normalizedWindow) return false
  if (detectAntigravityPtySignals(normalizedWindow).some((s) => s.type === 'ready')) {
    return false
  }
  const nonEmptyLines = normalizedWindow
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (nonEmptyLines.length === 0) return false
  const tailLines = nonEmptyLines.slice(-4)
  return tailLines.some((line) => isAntigravityLoadingLine(line) || PTY_BUSY_CUE_RE.test(line))
}

/** Detect interactive TUI readiness, compaction progress/outcomes, and restart notices in normalized/ANSI-stripped PTY output. */
export function detectAntigravityPtySignals(ansiStrippedChunk: string): CliBotPtySignal[] {
  const signals: CliBotPtySignal[] = []
  if (!ansiStrippedChunk) return signals
  const text = ansiStrippedChunk.replace(/\r\n?/g, '\n')

  if (/(?:^|\n)\s*compacting\s+(?:the\s+)?(?:conversation|context)\b/i.test(text)) {
    signals.push({ type: 'compaction_start' })
  }
  if (
    /(?:^|\n)\s*(?:conversation|context)\s+compacted\b/i.test(text) ||
    /(?:^|\n)\s*compacted\s+(?:the\s+)?(?:conversation|context)\b/i.test(text) ||
    /(?:^|\n)\s*compaction\s+complet(?:ed|e)\b/i.test(text)
  ) {
    signals.push({ type: 'compaction_succeeded' })
  }
  if (
    /(?:^|\n)\s*compaction\s+cancell?ed\b/i.test(text) ||
    /(?:^|\n)\s*cancell?ed\s+compaction\b/i.test(text)
  ) {
    signals.push({ type: 'compaction_cancelled' })
  }
  const failMatch = text.match(
    /(?:^|\n)\s*(compaction\s+failed(?::\s*[^\n]+)?|failed\s+to\s+compact(?::\s*[^\n]+)?|nothing\s+to\s+compact[^\n]*|cannot\s+compact[^\n]*|error\s+compacting[^\n]*)/i,
  )
  if (failMatch) {
    signals.push({ type: 'compaction_failed', detail: (failMatch[1] ?? failMatch[0]).trim() })
  }
  if (/stopped\s+due\s+to\s+(?:a\s+)?server\s+restart/i.test(text)) {
    signals.push({ type: 'server_restart_notice', detail: 'Stopped due to server restart' })
  }

  const nonEmptyLines = text
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0)
  if (nonEmptyLines.length > 0) {
    const recentLines = nonEmptyLines.slice(-20)
    const tailLines = recentLines.slice(-8)
    const tailText = tailLines.join('\n')
    const hasBusyCue = PTY_BUSY_CUE_RE.test(tailText)
    const hasApprovalPrompt = detectAntigravityApprovalPrompt(text) !== null

    if (!hasBusyCue && !hasApprovalPrompt) {
      const lastLine = recentLines[recentLines.length - 1]
      let readyMatched = false

      // 1) Bare prompt glyph at the end of output (`❯ `, `> `, `› `, or boxed `│ > │`).
      if (PTY_BARE_PROMPT_LINE_RE.test(lastLine)) {
        readyMatched = true
      }

      // 2) Interactive ready screen (e.g. Antigravity 1.6.6): prompt line corroborated
      //    by ready-screen footer/mode cues (`? for shortcuts` or `Auto mode`) without
      //    intermediate loading/auth lines after the prompt line.
      if (!readyMatched) {
        let lastPromptIdx = -1
        for (let i = recentLines.length - 1; i >= 0; i--) {
          const line = recentLines[i]
          if (PTY_PROMPT_LINE_RE.test(line) && !isAntigravityLoadingLine(line)) {
            lastPromptIdx = i
            break
          }
        }
        if (lastPromptIdx >= 0) {
          const linesAfterPrompt = recentLines.slice(lastPromptIdx + 1)
          const hasLoadingAfterPrompt = linesAfterPrompt.some((line) => isAntigravityLoadingLine(line))
          if (!hasLoadingAfterPrompt) {
            const frameStart = Math.max(0, lastPromptIdx - 4)
            const frameLines = recentLines.slice(frameStart)
            const nonPromptFrameText = frameLines
              .filter((_, idx) => frameStart + idx !== lastPromptIdx)
              .join('\n')
            const fullFrameText = frameLines.join('\n')
            if (
              PTY_READY_SHORTCUTS_CUE_RE.test(fullFrameText) ||
              PTY_READY_MODE_CUE_RE.test(nonPromptFrameText)
            ) {
              readyMatched = true
            }
          }
        }
      }

      // 3) Explicit `Antigravity ... ready` banner without trailing loading/auth lines.
      if (!readyMatched) {
        const recentText = recentLines.join('\n')
        if (/\bAntigravity\b[^\n]*\bready\b/i.test(recentText) && !tailLines.slice(-2).some((line) => isAntigravityLoadingLine(line))) {
          readyMatched = true
        }
      }

      if (readyMatched) {
        signals.push({ type: 'ready' })
      }
    }
  }
  return signals
}

export function createAntigravityCliBotAdapter(
  options: CliBotAdapterResolverOptions = {},
): CliBotHarnessAdapter {
  const agentDef = findAgentById('antigravity')!
  const platform = options.platform ?? process.platform

  async function resolveCommandPath(): Promise<string | null> {
    if (options.antigravityBin !== undefined) {
      if (typeof options.antigravityBin === 'function') {
        const res = await options.antigravityBin()
        return res?.trim() || null
      }
      return options.antigravityBin?.trim() || null
    }
    const envOverride = process.env.OPENGIT_ANTIGRAVITY_CLI_BIN?.trim()
    if (envOverride) {
      if (envOverride === '__UNAVAILABLE__') return null
      return envOverride
    }
    if (options.findExecutable) {
      return options.findExecutable(agentDef.command)
    }
    return findAntigravityExecutableCached(agentDef.command, platform)
  }

  return {
    id: 'antigravity',
    name: agentDef.name,
    command: agentDef.command,
    modelPlaceholder: agentDef.modelPlaceholder ?? 'e.g. gemini-2.5-pro',
    reasoningEfforts: ANTIGRAVITY_CLI_REASONING_EFFORTS,
    async checkAvailability(): Promise<CliBotHarnessAvailability> {
      const commandPath = await resolveCommandPath()
      if (!commandPath) {
        return {
          available: false,
          reason: `Antigravity CLI ("${agentDef.command}") is not installed or not found on PATH.`,
        }
      }
      const probedVersion = await (
        options.probeVersion
          ? options.probeVersion(commandPath).catch(() => null)
          : probeAntigravityVersion(commandPath, { platform })
      )
      const evaluation = evaluateAntigravityVersion(
        probedVersion,
        options.versionPolicy ?? DEFAULT_ANTIGRAVITY_VERSION_POLICY,
      )
      const blocked = evaluation.versionStatus === 'blocked'
      return {
        available: true,
        commandPath,
        version: evaluation.version,
        ...(evaluation.versionStatus ? { versionStatus: evaluation.versionStatus } : {}),
        versionWarning: evaluation.versionWarning,
        ...(blocked ? { blocked: true, reason: evaluation.blockedReason ?? evaluation.versionWarning ?? undefined } : {}),
      }
    },
    getLogFilePath(homeDir: string): string {
      return cliBotLogFilePath(homeDir, 'antigravity')
    },
    async prepareWorkspaceMcp({ homeDir, binding, spoolPath }) {
      const res = await writeAntigravityBotMcpPlugin(homeDir, binding, { spoolPath, platform })
      return { spoolPath: res.spoolPath }
    },
    async cleanupWorkspaceMcp(homeDir) {
      await cleanupAntigravityBotMcpPlugin(homeDir)
    },
    buildInteractiveLaunch({
      commandPath,
      homeDir,
      conversationId,
      model,
      reasoningEffort,
      logFilePath,
      spoolPath,
      botId,
      platform: optPlatform,
    }) {
      const effectiveModel = model?.trim() || null
      const effectiveReasoningEffort = reasoningEffort?.trim() || null
      const trimmedConv = conversationId?.trim() || null
      const effectivePlatform = optPlatform ?? platform
      const settingsFilePath =
        effectivePlatform === 'win32' && homeDir.trim()
          ? writeAntigravityBotSettingsFileSync(homeDir)
          : undefined
      const args = buildAntigravityBotInteractiveArgs({
        conversationId: trimmedConv,
        model: effectiveModel,
        reasoningEffort: effectiveReasoningEffort,
        logFilePath,
        trustWorkspacePath: homeDir,
        settingsFilePath,
        platform: effectivePlatform,
      })
      // Strip managed-CLI-agent hook env vars so CLI-backed bots never emit status hooks into managed CLI Agents UI.
      const env: NodeJS.ProcessEnv = { ...process.env }
      delete env.OPENGIT_AGENT_HOOK
      delete env.OPENGIT_AGENT_NOTE
      delete env.OPENGIT_AGENT_SPOOL
      env.OPENGIT_CLI_BOT_SPOOL = spoolPath
      env.OPENGIT_CLI_BOT_ID = botId
      env[ANTIGRAVITY_DISABLE_AUTO_UPDATE_ENV] = '1'
      return {
        command: commandPath,
        args,
        cwd: homeDir,
        env,
        effectiveModel,
        effectiveReasoningEffort,
        resumed: Boolean(trimmedConv),
        conversationId: trimmedConv,
        logFilePath,
      }
    },
    buildTurnLaunch({ commandPath, homeDir, prompt, conversationId, model, reasoningEffort, platform: optPlatform }) {
      const effectiveModel = model?.trim() || null
      const effectiveReasoningEffort = reasoningEffort?.trim() || null
      const trimmedConv = conversationId?.trim() || null
      const effectivePlatform = optPlatform ?? platform
      const settingsFilePath =
        effectivePlatform === 'win32' && homeDir.trim()
          ? writeAntigravityBotSettingsFileSync(homeDir)
          : undefined
      const args = buildAntigravityBotTurnArgs({
        prompt,
        conversationId: trimmedConv,
        model: effectiveModel,
        reasoningEffort: effectiveReasoningEffort,
        trustWorkspacePath: homeDir,
        settingsFilePath,
        platform: effectivePlatform,
      })
      const env: NodeJS.ProcessEnv = { ...process.env }
      delete env.OPENGIT_AGENT_HOOK
      delete env.OPENGIT_AGENT_NOTE
      delete env.OPENGIT_AGENT_SPOOL
      env[ANTIGRAVITY_DISABLE_AUTO_UPDATE_ENV] = '1'
      return {
        command: commandPath,
        args,
        cwd: homeDir,
        env,
        effectiveModel,
        effectiveReasoningEffort,
        resumed: Boolean(trimmedConv),
        conversationId: trimmedConv,
      }
    },
    buildRedactedLaunchSnapshot(spec, launchedAt): CliBotLaunchConfigSnapshot {
      const redacted = redactCliBotLaunchCommand(spec.command, spec.args)
      const isInteractive = !spec.args.includes('--print') && !spec.args.includes('-p')
      return {
        harnessId: 'antigravity',
        command: redacted.command,
        args: redacted.args,
        commandLine: redacted.commandLine,
        effectiveModel: spec.effectiveModel,
        effectiveReasoningEffort: spec.effectiveReasoningEffort,
        resumed: spec.resumed,
        conversationId: spec.conversationId,
        ...(spec.cliVersion !== undefined ? { cliVersion: spec.cliVersion } : {}),
        ...(spec.cliVersionStatus !== undefined ? { cliVersionStatus: spec.cliVersionStatus } : {}),
        ...(spec.logFilePath ? { logFilePath: spec.logFilePath } : {}),
        mode: isInteractive ? 'interactive' : 'print',
        launchedAt,
      }
    },
    parseHookLine: parseAntigravityBotHookLine,
    detectPtySignals: detectAntigravityPtySignals,
    createStreamParserState(): CliBotStreamParserState {
      return {
        conversationId: null,
        activeTools: new Map(),
        emittedText: false,
      }
    },
    parseStreamLine(line: string, state: CliBotStreamParserState, nowMs: number): CliBotParsedStreamEvent[] {
      const trimmed = line.trim()
      if (!trimmed || !trimmed.startsWith('{')) return []
      let raw: unknown
      try {
        raw = JSON.parse(trimmed)
      } catch {
        return []
      }
      const obj = asRecord(raw)
      if (!obj) return []
      const out: CliBotParsedStreamEvent[] = []
      const eventName = asNonEmptyString(obj.event) ?? asNonEmptyString(obj.type)

      const topConvId =
        asNonEmptyString(obj.conversation_id) ??
        asNonEmptyString(obj.conversationId) ??
        asNonEmptyString(obj.session_id)
      if (topConvId && state.conversationId !== topConvId) {
        state.conversationId = topConvId
      }

      if (eventName === 'init') {
        const initRec = asRecord(obj.init)
        const convId =
          topConvId ??
          asNonEmptyString(initRec?.conversation_id) ??
          asNonEmptyString(initRec?.conversationId)
        if (convId) state.conversationId = convId
        out.push({ type: 'init', ...(convId ? { conversationId: convId } : {}) })
        return out
      }

      if (eventName === 'step_update') {
        const step = asRecord(obj.step_update) ?? obj
        const stepConvId = asNonEmptyString(step.conversation_id) ?? asNonEmptyString(step.conversationId)
        if (stepConvId) state.conversationId = stepConvId
        const stepType = asNonEmptyString(step.step_type)?.toLowerCase() ?? ''
        const stepState = asNonEmptyString(step.state)?.toUpperCase() ?? ''
        const stepIndex = typeof step.step_index === 'number' && Number.isFinite(step.step_index) ? step.step_index : -1

        if (stepType === 'tool') {
          const toolInfo = asRecord(step.tool_info)
          const rawName = asNonEmptyString(step.tool_name) ?? asNonEmptyString(toolInfo?.name) ?? 'tool'
          const rawParams = toolInfo?.parameters ?? step.parameters ?? step.arguments ?? {}
          const normalized = normalizeAntigravityToolCall(rawName, rawParams)
          const existing = stepIndex >= 0 ? state.activeTools.get(stepIndex) : undefined
          const toolCallId =
            asNonEmptyString(step.tool_call_id) ??
            existing?.id ??
            `agy_step_${stepIndex >= 0 ? stepIndex : nowMs}_${normalized.toolName}`

          if (stepState === 'ACTIVE' || (!existing && stepState !== 'DONE' && stepState !== 'ERROR' && stepState !== 'FAILED')) {
            if (!existing) {
              const tracked = {
                id: toolCallId,
                name: normalized.toolName,
                input: normalized.input,
                startedAt: nowMs,
                isOpengitMcpTool: normalized.isOpengitMcpTool,
              }
              if (stepIndex >= 0) state.activeTools.set(stepIndex, tracked)
              out.push({
                type: 'tool_start',
                toolCallId,
                toolName: normalized.toolName,
                ...(normalized.rawToolName ? { rawToolName: normalized.rawToolName } : {}),
                toolInput: normalized.input,
                ...(normalized.rawInput !== undefined ? { rawToolInput: normalized.rawInput } : {}),
                ...(normalized.isOpengitMcpTool ? { isOpengitMcpTool: true } : {}),
              })
            }
          } else if (stepState === 'DONE' || stepState === 'ERROR' || stepState === 'FAILED' || stepState === 'CANCELLED') {
            const isOpengitMcpTool = existing?.isOpengitMcpTool ?? normalized.isOpengitMcpTool
            if (!existing) {
              out.push({
                type: 'tool_start',
                toolCallId,
                toolName: normalized.toolName,
                ...(normalized.rawToolName ? { rawToolName: normalized.rawToolName } : {}),
                toolInput: normalized.input,
                ...(normalized.rawInput !== undefined ? { rawToolInput: normalized.rawInput } : {}),
                ...(isOpengitMcpTool ? { isOpengitMcpTool: true } : {}),
              })
            } else if (stepIndex >= 0) {
              state.activeTools.delete(stepIndex)
            }
            const rawOutput =
              toolInfo?.output !== undefined
                ? toolInfo.output
                : step.output !== undefined
                  ? step.output
                  : step.error ?? ''
            const errMsg = asNonEmptyString(step.error) ?? asNonEmptyString(toolInfo?.error)
            const isError =
              stepState === 'ERROR' ||
              stepState === 'FAILED' ||
              stepState === 'CANCELLED' ||
              Boolean(step.is_error ?? toolInfo?.is_error ?? errMsg)
            const durationMs =
              typeof step.duration_seconds === 'number' && Number.isFinite(step.duration_seconds)
                ? Math.max(0, Math.round(step.duration_seconds * 1_000))
                : existing
                  ? Math.max(0, nowMs - existing.startedAt)
                  : undefined
            out.push({
              type: 'tool_end',
              toolCallId,
              toolName: existing?.name ?? normalized.toolName,
              toolOutput: cleanAntigravityToolOutput(rawOutput || errMsg || ''),
              isError,
              ...(isOpengitMcpTool ? { isOpengitMcpTool: true } : {}),
              ...(durationMs !== undefined ? { durationMs } : {}),
            })
          }
          return out
        }

        if (stepType === 'agent_response') {
          const thinkingDelta =
            typeof step.thinking_delta === 'string'
              ? step.thinking_delta
              : typeof step.thinking === 'string'
                ? step.thinking
                : ''
          if (thinkingDelta) {
            out.push({ type: 'thinking_delta', text: thinkingDelta })
          }
          const textDelta = typeof step.text_delta === 'string' ? step.text_delta : ''
          if (textDelta) {
            state.emittedText = true
            out.push({ type: 'text_delta', text: textDelta })
          }
          return out
        }

        if (stepType === 'error' || stepState === 'ERROR' || stepState === 'FAILED') {
          const errMsg = asNonEmptyString(step.error) ?? asNonEmptyString(step.message) ?? 'Antigravity turn failed.'
          out.push({ type: 'error', error: errMsg })
        }
        return out
      }

      if (eventName === 'result') {
        const resRec = asRecord(obj.result) ?? obj
        const convId =
          asNonEmptyString(resRec.conversation_id) ??
          asNonEmptyString(resRec.conversationId) ??
          topConvId ??
          state.conversationId ??
          undefined
        if (convId) state.conversationId = convId
        const status = asNonEmptyString(resRec.status)?.toUpperCase() ?? 'SUCCESS'
        const responseText = typeof resRec.response === 'string' ? resRec.response : undefined
        const errMsg = asNonEmptyString(resRec.error) ?? asNonEmptyString(resRec.message)
        out.push({
          type: 'result',
          ...(convId ? { conversationId: convId } : {}),
          status,
          ...(responseText !== undefined ? { text: responseText } : {}),
          ...(errMsg ? { error: errMsg } : {}),
        })
        return out
      }

      if (eventName === 'error') {
        const errMsg = asNonEmptyString(obj.error) ?? asNonEmptyString(obj.message) ?? 'Antigravity CLI error.'
        out.push({ type: 'error', error: errMsg })
      }
      return out
    },
  }
}

export interface CliBotBackendRegistry {
  getAdapter(harnessId: string): CliBotHarnessAdapter | null
  listHarnesses(): Promise<BotCliHarnessInfo[]>
  /** Synchronously returns cached harness availability when fresh (avoids extra microtasks on hot broadcasts). */
  listHarnessesCached?(): BotCliHarnessInfo[] | null
}

export function createCliBotBackendRegistry(options: CliBotAdapterResolverOptions = {}): CliBotBackendRegistry {
  const antigravity = createAntigravityCliBotAdapter(options)
  const adapters = new Map<string, CliBotHarnessAdapter>([[antigravity.id, antigravity]])
  const allowRegistryCache = typeof options.antigravityBin !== 'function'
  let cachedEntry: { key: string; harnesses: BotCliHarnessInfo[]; expiresAt: number } | null = null

  function cacheKey(): string {
    return `${options.platform ?? process.platform}\0${process.env.PATH ?? ''}\0${process.env.OPENGIT_ANTIGRAVITY_CLI_BIN ?? ''}`
  }

  return {
    getAdapter(harnessId: string): CliBotHarnessAdapter | null {
      return adapters.get(harnessId) ?? null
    },
    listHarnessesCached(): BotCliHarnessInfo[] | null {
      if (!allowRegistryCache || !cachedEntry) return null
      if (cachedEntry.key !== cacheKey() || cachedEntry.expiresAt <= Date.now()) return null
      return cachedEntry.harnesses
    },
    async listHarnesses(): Promise<BotCliHarnessInfo[]> {
      const key = cacheKey()
      if (allowRegistryCache && cachedEntry && cachedEntry.key === key && cachedEntry.expiresAt > Date.now()) {
        return cachedEntry.harnesses
      }
      const result: BotCliHarnessInfo[] = []
      for (const adapter of adapters.values()) {
        const avail = await adapter.checkAvailability()
        result.push({
          id: adapter.id,
          name: adapter.name,
          command: adapter.command,
          available: avail.available,
          ...(avail.reason ? { reason: avail.reason } : { reason: null }),
          ...(avail.version !== undefined ? { version: avail.version } : {}),
          ...(avail.versionStatus !== undefined ? { versionStatus: avail.versionStatus } : {}),
          ...(avail.versionWarning !== undefined ? { versionWarning: avail.versionWarning } : {}),
          modelPlaceholder: adapter.modelPlaceholder,
          reasoningEfforts: adapter.reasoningEfforts,
        })
      }
      if (allowRegistryCache) {
        cachedEntry = { key, harnesses: result, expiresAt: Date.now() + EXECUTABLE_CACHE_TTL_MS }
      }
      return result
    },
  }
}

export interface CliBotTimingOptions {
  readinessTimeoutMs?: number
  mcpReadinessTimeoutMs?: number
  readyAfterOutputMs?: number
  promptAcceptanceTimeoutMs?: number
  cancelGraceMs?: number
  compactionTimeoutMs?: number
  slashCommandSettleMs?: number
  activeSyncPollMs?: number
  submitDelayMs?: number
}

export interface CreateCliBotSessionHandleOptions {
  botId: string
  getBotName: () => string
  homeDir: string
  harnessId: BotCliHarnessId
  adapter: CliBotHarnessAdapter
  mcpBridge: BotMcpBridgeServer
  registry: BotToolRegistry
  getProfileIdentity: () => BotProfileIdentity
  initialModel: string | null
  initialReasoningEffort: string | null
  initialConversationId: string | null
  /** Local SQLite-derived context stats for CLI compaction eligibility (never calls a provider). */
  getLocalContextStats?: () => AgentSessionContextStats
  /** Optional provider returning current OpenGit turn/request correlation metadata for lifecycle diagnostics. */
  getActiveTurnCorrelation?: () => { turnId?: string | null; requestId?: string | null } | null
  /** Optional structured lifecycle diagnostics sink (in addition to persistent OpenGit logs). */
  onLifecycleDiagnostic?: (event: CliBotLifecycleDiagnosticEvent) => void
  /** Injectable hidden PTY factory for tests; defaults to `createHiddenPtySession`. */
  createPty?: (options: CreateHiddenPtyOptions) => HiddenPtySession
  timings?: CliBotTimingOptions
  beforeToolCall?: AgentToolApprovalHook
  beforeSettle?: AgentBeforeSettleHook
  /** Live check for whether this bot currently has user-granted Admin access. */
  isAdminAccess?: () => boolean
  onToolExecuted?: (execution: BotMcpBridgeToolCallEvent) => void
  emitToolEvent?: (event: AgentChatEvent) => void
  onConversationId?: (conversationId: string | null) => void
  onLaunchConfig?: (snapshot: CliBotLaunchConfigSnapshot) => void
  onStatusChange?: (status: CliBotSessionStatus) => void
  onTerminalData?: (data: string, seq: number) => void
  onTerminalState?: (state: CliBotTerminalStateEvent) => void
  onManualControlChange?: (active: boolean) => void
  /** Invoked when a manual user-origin prompt typed into the attached terminal is reconciled. */
  onManualUserMessage?: (text: string, at: number) => void
  /** Invoked when a manual `/compact` typed in the terminal finishes so the idle-compaction anchor updates on success. */
  onManualCompactionFinished?: (outcome: 'succeeded' | 'failed' | 'cancelled', at: number) => void
  now?: () => number
  platform?: NodeJS.Platform
}

export interface CliBotSessionHandle extends AgentChatSessionHandle {
  readonly isCliBackend: true
  readonly harnessId: BotCliHarnessId
  readonly cliSessionStatus: CliBotSessionStatus
  readonly conversationId: string | null
  readonly logFilePath: string
  readonly pid: number | null
  readonly isLiveProcess: boolean
  readonly manualControlActive: boolean
  readonly terminalAttached: boolean
  /** True when the most recent aborted turn settlement came from interactive terminal `Esc` rather than `abort()`. */
  readonly lastAbortWasManualTerminalCancel: boolean
  /** True when the session can be safely disposed while idle and resumed later. */
  readonly canResumeOnIdle: boolean
  /** True when `toolCallId` belongs to a step whose metrics are already recorded via the MCP bridge. */
  isMcpBridgeManagedToolCall(toolCallId: string): boolean
  /** Update CLI model and/or reasoning effort; restarts/resumes cleanly when idle or after the current turn settles. */
  updateCliConfig(next: { model?: string | null; reasoningEffort?: string | null }): void
  /** Request a clean idle/deferred CLI process restart so MCP `tools/list` refreshes (e.g. on adminAccess toggle). */
  requestConfigRestart(): void
  /** Attach a UI diagnostic terminal viewer to the existing (or lazily started) persistent PTY. */
  attachTerminal(options?: { cols?: number; rows?: number; attachmentId?: string }): Promise<CliBotTerminalSnapshot>
  /** Detach the UI terminal viewer without killing the persistent CLI process. */
  detachTerminal(attachmentId?: string): void
  /** Forward interactive keyboard input into the persistent PTY (pauses automatic inbox & compaction until settled). */
  writeTerminal(data: string): void
  /** Resize the persistent PTY. */
  resizeTerminal(cols: number, rows: number): void
  /** Reset the underlying harness conversation (clears conversationId & restarts fresh without deleting bot history/files). */
  resetConversation(): Promise<{ previousConversationId: string | null }>
}

function buildSyntheticCliModelInfo(
  harnessId: BotCliHarnessId,
  cliModel: string | null,
  available: boolean,
): AgentModelInfo | null {
  if (!available) return null
  const label = cliModel?.trim() || 'Default'
  return {
    provider: `cli:${harnessId}`,
    id: cliModel?.trim() || 'default',
    name: `${cliBotHarnessDisplayName(harnessId)} (${label})`,
    providerName: cliBotHarnessDisplayName(harnessId),
    images: true,
    reasoning: false,
  }
}

export async function createCliBotSessionHandle(
  options: CreateCliBotSessionHandleOptions,
): Promise<CliBotSessionHandle> {
  const now = options.now ?? Date.now
  const createPty = options.createPty ?? createHiddenPtySession
  const readinessTimeoutMs = Math.max(50, options.timings?.readinessTimeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS)
  const rawMcpReadinessTimeoutMs = options.timings?.mcpReadinessTimeoutMs ?? DEFAULT_MCP_READINESS_TIMEOUT_MS
  const mcpReadinessTimeoutMs = rawMcpReadinessTimeoutMs <= 0 ? 0 : Math.max(1, rawMcpReadinessTimeoutMs)
  const readyAfterOutputMs = Math.max(20, options.timings?.readyAfterOutputMs ?? DEFAULT_READY_AFTER_OUTPUT_MS)
  const promptAcceptanceTimeoutMs = Math.max(
    20,
    options.timings?.promptAcceptanceTimeoutMs ?? DEFAULT_PROMPT_ACCEPTANCE_TIMEOUT_MS,
  )
  const cancelGraceMs = Math.max(50, options.timings?.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS)
  const compactionTimeoutMs = Math.max(200, options.timings?.compactionTimeoutMs ?? DEFAULT_COMPACTION_TIMEOUT_MS)
  const slashCommandSettleMs = Math.max(50, options.timings?.slashCommandSettleMs ?? DEFAULT_SLASH_COMMAND_SETTLE_MS)
  const activeSyncPollMs = Math.max(40, options.timings?.activeSyncPollMs ?? DEFAULT_ACTIVE_SYNC_POLL_MS)
  const submitDelayMs = Math.max(0, options.timings?.submitDelayMs ?? DEFAULT_SUBMIT_DELAY_MS)

  const availability = await options.adapter.checkAvailability()
  const initiallyLaunchable = availability.available && availability.versionStatus !== 'blocked' && !availability.blocked
  const logFilePath = options.adapter.getLogFilePath(options.homeDir)
  const lifecycleLogPath = cliBotLifecycleLogFilePath(options.homeDir)
  let cliModel: string | null = options.initialModel?.trim() || null
  let cliReasoningEffort: string | null = options.initialReasoningEffort?.trim() || null
  let launchedModel: string | null = null
  let launchedReasoningEffort: string | null = null
  let pendingConfigRestart = false

  let conversationId: string | null = options.initialConversationId?.trim() || null
  let currentModel: AgentModelInfo | null = buildSyntheticCliModelInfo(
    options.harnessId,
    cliModel,
    initiallyLaunchable,
  )

  let streaming = false
  let compacting = false
  let compactLaunching = false
  let disposed = false
  let sessionStatus: CliBotSessionStatus = initiallyLaunchable ? 'idle' : 'error'

  let activePty: HiddenPtySession | null = null
  let launchPromise: Promise<HiddenPtySession> | null = null
  let restartPromise: Promise<void> | null = null
  let activeReadyPromise: Promise<void> | null = null
  let ptyReady = false
  let ptyCols = 120
  let ptyRows = 36
  let intentionalKillInProgress = false
  let lastInterruptWasUserInitiated = false

  // Per-launch & dispatch lifecycle correlation state
  let launchAttemptSeq = 0
  let currentLaunchAttempt = 0
  let currentLaunchStartedAt = 0
  let currentLaunchResumed = false
  let currentLaunchSessionStartObserved = false
  let currentLaunchObservedVisibleOutput = false
  let currentLaunchObservedOutputBytes = 0
  let currentLaunchObservedChunkCount = 0
  let currentLaunchReadinessSource: CliBotReadinessSource | null = null
  let currentLaunchReadinessDetail: string | null = null
  let currentLaunchMcpInitializeObserved = false
  let currentLaunchMcpToolsListObserved = false
  let currentLaunchMcpTimedOut = false
  let dispatchAttemptSeq = 0

  // Stale-event guards across attempts/restarts
  const priorAttemptToolCallIds = new Set<string>()
  const staleConversationIds = new Set<string>()
  let ignoringStaleTurnDepth = 0
  let ignoringStaleTranscriptTurn = false

  interface ActiveTurnAttempt {
    dispatchAttempt: number
    launchAttempt: number
    turnId: string
    requestId: string
    promptNormalized: string
    promptBytes: number
    startedAt: number
    writeCompletedAt: number | null
    accepted: boolean
    acceptanceSignal: CliBotAcceptanceSignal | null
    acceptanceDetail: string | null
    acceptedAt: number | null
    acceptanceTimer: NodeJS.Timeout | null
    baselineTranscriptPath: string | null
    baselineByteOffset: number
    baselineLineCount: number
  }
  let activeTurnAttempt: ActiveTurnAttempt | null = null
  let pendingTurnCorrelation: { turnId: string; requestId: string } | null = null

  const activeAttachmentIds = new Set<string>()
  const cancelledAttachmentIds = new Set<string>()
  let nextAttachmentSeq = 0
  let terminalDataSeq = 0
  const isTerminalAttached = (): boolean => activeAttachmentIds.size > 0
  let manualControlActive = false
  let manualTurnActive = false
  let manualCompactionActive = false
  let manualInterventionActive = false
  let compactionManualIntervention = false
  let lastAbortWasManualTerminalCancel = false
  let manualInputBuffer = ''
  let manualBracketedPasteActive = false
  let pendingQueuedManualInputs = 0
  let manualSlashSettleTimer: NodeJS.Timeout | null = null
  let manualIdleCancelTimer: NodeJS.Timeout | null = null
  let manualCompactionTimer: NodeJS.Timeout | null = null

  let activeTurnAbortController: AbortController | null = null
  let abortRequested = false
  let compactionAbortRequested = false
  let hasCompletedUnresumableTurn = false

  let mcpBinding: BotMcpSessionBinding | null = null
  let lastMcpToken: string | null = null
  let spoolPath: string | null = null
  let spoolOffset = 0
  let spoolRemainder = ''
  let spoolDraining = false
  let spoolDrainQueued = false
  let spoolWatcher: FSWatcher | null = null

  // Transcript sync state
  let transcriptPath: string | null = null
  let transcriptByteOffset = 0
  let transcriptLineCount = 0
  let transcriptLastTurnId: string | null = null
  let transcriptPendingToolCalls: PendingTranscriptToolCall[] = []
  let transcriptWatcher: FSWatcher | null = null
  let transcriptSyncInFlight: Promise<void> | null = null
  let transcriptResyncQueued = false
  let transcriptResyncFinal = false
  let transcriptUsable = false
  let activeSyncPollTimer: NodeJS.Timeout | null = null
  let loadedSyncStateConversationId: string | null = null
  let ptySignalWindow = ''
  let ptyAnsiCarry = ''
  let preReadyPendingEcho = ''
  let preReadyPendingEchoAt = 0
  const reconciledKeys = new Set<string>()

  // Active turn & tool correlation/deduplication state
  interface TrackedToolCall {
    rowId: string
    name: string
    rawToolName?: string
    input: unknown
    rawInput: unknown
    canonicalArgs: string
    hookCallId: string | null
    hookCallIdSynthetic: boolean
    transcriptCallId: string | null
    transcriptCallIdSynthetic: boolean
    startedAt: number
    transcriptStartedAt: number | null
    isOpengitMcpTool: boolean
    completed: boolean
    postToolUseReceived: boolean
    postToolUseAt: number | null
    hookOutput: string | null
    hookError: string | null
  }
  const turnTools: TrackedToolCall[] = []
  const trackedByRowId = new Map<string, TrackedToolCall>()
  const idToRowId = new Map<string, string>()
  const claimedMcpToolCallIds = new Set<string>()
  const completedToolCallIds = new Set<string>()
  const mcpBridgeManagedStepIds = new Set<string>()
  let nextSyntheticHookToolSeq = 0
  let suppressNextUserInputCount = 0
  let currentTurnEmittedAssistant = false
  let currentTurnEmittedThinking = false
  let currentTurnOpenAssistantMessage = false
  let currentTurnEmittedUserManual = false
  let currentTurnToolCount = 0
  let currentTurnLastEventKind: 'none' | 'text' | 'thinking' | 'tool' = 'none'

  // Pending resolvers for readiness, MCP readiness, active turn, and compaction
  let readyResolve: (() => void) | null = null
  let readyReject: ((err: Error) => void) | null = null
  let readyOutputTimer: NodeJS.Timeout | null = null
  let readinessTimeoutTimer: NodeJS.Timeout | null = null

  interface ActiveMcpReadinessWaiter {
    launchAttempt: number
    resolve: (result: { outcome: 'ready' | 'timeout' | 'cancelled' | 'manual' | 'exited'; reason?: string }) => void
    timer: NodeJS.Timeout | null
  }
  let activeMcpReadinessWaiter: ActiveMcpReadinessWaiter | null = null

  interface ActiveTurnWaiter {
    resolve: (result: {
      aborted: boolean
      error: string | null
      fallbackText?: string
      failureKind?: CliBotLifecycleFailureKind
    }) => void
  }
  let activeTurnWaiter: ActiveTurnWaiter | null = null

  interface ActiveCompactionWaiter {
    resolve: (result: { outcome: 'succeeded' | 'failed' | 'cancelled'; summary?: string; error?: string }) => void
    timer: NodeJS.Timeout
    sawProgress: boolean
  }
  let activeCompactionWaiter: ActiveCompactionWaiter | null = null

  const listeners = new Set<(event: AgentChatSessionEvent) => void>()

  function emitTerminalState(exitCode?: number | null): void {
    if (disposed) return
    options.onTerminalState?.({
      botId: options.botId,
      live: Boolean(activePty?.isLive()),
      status: sessionStatus,
      manualControlActive,
      conversationId,
      logFilePath,
      pid: activePty?.isLive() ? activePty.pid : null,
      ...(exitCode !== undefined ? { exitCode } : {}),
    })
  }

  function setStatus(next: CliBotSessionStatus): void {
    if (sessionStatus === next) return
    sessionStatus = next
    options.onStatusChange?.(next)
    emitTerminalState()
  }

  function setManualControl(next: boolean, opts?: { suppressStatusUpdate?: boolean }): void {
    if (manualControlActive === next) return
    manualControlActive = next
    options.onManualControlChange?.(next)
    if (opts?.suppressStatusUpdate) return
    if (next && !streaming && !compacting) {
      setStatus('manual')
    } else if (!next && !streaming && !compacting && !disposed) {
      setStatus(activePty?.isLive() || currentModel ? 'idle' : 'error')
    } else {
      emitTerminalState()
    }
  }

  function resetManualControlState(opts?: { suppressStatusUpdate?: boolean }): void {
    manualTurnActive = false
    manualCompactionActive = false
    manualInterventionActive = false
    compactionManualIntervention = false
    manualInputBuffer = ''
    manualBracketedPasteActive = false
    pendingQueuedManualInputs = 0
    clearManualTimers()
    stopActiveSyncPolling()
    setManualControl(false, opts)
  }

  function clearPreReadyPendingEcho(): void {
    preReadyPendingEcho = ''
    preReadyPendingEchoAt = 0
  }

  function stripPreReadyTerminalEcho(
    incoming: string,
    pending: string,
  ): { remainder: string; remainingPending: string; consumedAny: boolean } {
    if (!incoming || !pending) {
      return { remainder: incoming, remainingPending: pending, consumedAny: false }
    }
    let i = 0
    let p = 0
    while (i < incoming.length && p < pending.length) {
      if (incoming[i] === pending[p]) {
        i++
        p++
        continue
      }
      if (incoming[i] === '\n' && p === 0) {
        let lookahead = i
        while (lookahead < incoming.length && incoming[lookahead] === '\n') lookahead++
        if (lookahead < incoming.length && incoming[lookahead] === pending[0]) {
          i = lookahead
          continue
        }
      }
      break
    }
    const matchedFullIncoming = i === incoming.length
    const matchedFullPending = p === pending.length
    const wordBoundaryCollision =
      !matchedFullIncoming &&
      matchedFullPending &&
      /\w/.test(pending[pending.length - 1] ?? '') &&
      /\w/.test(incoming[i] ?? '')
    // Only treat a prefix match as echo when all of `incoming` (chunked echo) or all of
    // `pending` (whole echo, without splitting a genuine word) matched — never a partial
    // divergent prefix and never an arbitrary substring search.
    if (p > 0 && (matchedFullIncoming || (matchedFullPending && !wordBoundaryCollision))) {
      return {
        remainder: incoming.slice(i),
        remainingPending: pending.slice(p),
        consumedAny: true,
      }
    }
    return { remainder: incoming, remainingPending: pending, consumedAny: false }
  }

  function emitEvent(event: AgentChatSessionEvent): void {
    if (disposed) return
    for (const listener of [...listeners]) {
      try {
        listener(event)
      } catch (error) {
        log.warn('CLI bot session listener threw', { botId: options.botId, error })
      }
    }
  }

  function closeOpenAssistantMessage(at: number, error?: string): void {
    if (!currentTurnOpenAssistantMessage && !error) return
    currentTurnOpenAssistantMessage = false
    emitEvent({
      type: 'message_end',
      ...(error ? { error } : {}),
      at,
    })
  }

  function resolveTurnCorrelation(fallback?: { turnId?: string | null; requestId?: string | null }): {
    turnId: string | null
    requestId: string | null
  } {
    let external: { turnId?: string | null; requestId?: string | null } | null | undefined
    try {
      external = options.getActiveTurnCorrelation?.()
    } catch {
      external = null
    }
    return {
      turnId: external?.turnId ?? fallback?.turnId ?? pendingTurnCorrelation?.turnId ?? null,
      requestId: external?.requestId ?? fallback?.requestId ?? pendingTurnCorrelation?.requestId ?? null,
    }
  }

  function emitLifecycleDiagnostic(
    input: Omit<CliBotLifecycleDiagnosticEvent, 'at' | 'botId' | 'harnessId'>,
  ): void {
    const activeToken = mcpBinding?.token ?? lastMcpToken
    const cleanReason = sanitizeDiagnosticReason(input.reason, activeToken)
    const event: CliBotLifecycleDiagnosticEvent = {
      ...input,
      at: now(),
      botId: options.botId,
      harnessId: options.harnessId,
      ...(cleanReason !== undefined ? { reason: cleanReason } : {}),
    }
    if (cleanReason === undefined && 'reason' in event) {
      delete event.reason
    }
    if (
      event.type === 'acceptance_timeout' ||
      event.type === 'readiness_timeout' ||
      event.type === 'mcp_readiness_timeout' ||
      (event.type === 'terminal_failure' &&
        event.failureKind !== 'aborted' &&
        event.failureKind !== 'disposed')
    ) {
      log.warn(`cli bot ${event.type}`, event)
    } else {
      log.info(`cli bot ${event.type}`, event)
    }
    if (existsSync(options.homeDir)) {
      appendPerBotLifecycleDiagnostic(lifecycleLogPath, event)
    }
    try {
      options.onLifecycleDiagnostic?.(event)
    } catch (error) {
      log.warn('CLI bot lifecycle diagnostic observer threw', { botId: options.botId, error })
    }
  }

  function clearAcceptanceTimer(attempt: ActiveTurnAttempt | null = activeTurnAttempt): void {
    if (attempt?.acceptanceTimer) {
      clearTimeout(attempt.acceptanceTimer)
      attempt.acceptanceTimer = null
    }
  }

  function clearActiveTurnAttempt(): void {
    ignoringStaleTurnDepth = 0
    ignoringStaleTranscriptTurn = false
    if (!activeTurnAttempt) return
    clearAcceptanceTimer(activeTurnAttempt)
    activeTurnAttempt = null
  }

  function markTurnAccepted(signal: CliBotAcceptanceSignal, detail?: string): void {
    const attempt = activeTurnAttempt
    if (!attempt || attempt.accepted || disposed) return
    ignoringStaleTurnDepth = 0
    ignoringStaleTranscriptTurn = false
    attempt.accepted = true
    attempt.acceptanceSignal = signal
    attempt.acceptanceDetail = detail ?? signal
    attempt.acceptedAt = now()
    clearAcceptanceTimer(attempt)
    const baseAt = attempt.writeCompletedAt ?? attempt.startedAt
    emitLifecycleDiagnostic({
      type: 'prompt_accepted',
      launchAttempt: attempt.launchAttempt,
      turnId: attempt.turnId,
      requestId: attempt.requestId,
      dispatchAttempt: attempt.dispatchAttempt,
      pid: activePty?.isLive() ? activePty.pid : null,
      conversationId,
      acceptanceSignal: signal,
      acceptanceDetail: detail ?? signal,
      elapsedMs: Math.max(0, attempt.acceptedAt - baseAt),
    })
  }

  function clearReadyTimers(): void {
    if (readyOutputTimer) {
      clearTimeout(readyOutputTimer)
      readyOutputTimer = null
    }
    if (readinessTimeoutTimer) {
      clearTimeout(readinessTimeoutTimer)
      readinessTimeoutTimer = null
    }
  }

  function markPtyReady(source: CliBotReadinessSource, detail: string, expectedAttempt?: number): void {
    if (ptyReady || disposed || !activePty?.isLive()) return
    if (expectedAttempt !== undefined && expectedAttempt !== currentLaunchAttempt) return
    ptyReady = true
    ptySignalWindow = ''
    clearPreReadyPendingEcho()
    currentLaunchReadinessSource = source
    currentLaunchReadinessDetail = detail
    clearReadyTimers()
    const corr = resolveTurnCorrelation(
      activeTurnAttempt
        ? { turnId: activeTurnAttempt.turnId, requestId: activeTurnAttempt.requestId }
        : undefined,
    )
    emitLifecycleDiagnostic({
      type: 'readiness_resolved',
      launchAttempt: currentLaunchAttempt,
      turnId: corr.turnId,
      requestId: corr.requestId,
      pid: activePty?.isLive() ? activePty.pid : null,
      resumed: currentLaunchResumed,
      conversationId,
      readinessSource: source,
      readinessDetail: detail,
      sessionStartObserved: currentLaunchSessionStartObserved,
      observedOutput: currentLaunchObservedVisibleOutput,
      observedOutputBytes: currentLaunchObservedOutputBytes,
      observedChunkCount: currentLaunchObservedChunkCount,
      elapsedMs: currentLaunchStartedAt > 0 ? Math.max(0, now() - currentLaunchStartedAt) : 0,
    })
    const resolve = readyResolve
    readyResolve = null
    readyReject = null
    activeReadyPromise = null
    resolve?.()
  }

  function failPtyReady(err: Error): void {
    clearReadyTimers()
    const reject = readyReject
    readyResolve = null
    readyReject = null
    activeReadyPromise = null
    reject?.(err)
  }

  function settleMcpReadinessWaiter(
    outcome: 'ready' | 'timeout' | 'cancelled' | 'manual' | 'exited',
    reason?: string,
  ): void {
    const waiter = activeMcpReadinessWaiter
    if (!waiter) return
    activeMcpReadinessWaiter = null
    if (waiter.timer) {
      clearTimeout(waiter.timer)
      waiter.timer = null
    }
    waiter.resolve({ outcome, ...(reason ? { reason } : {}) })
  }

  function revokeActiveMcpBinding(): void {
    if (!mcpBinding) return
    const prior = mcpBinding
    mcpBinding = null
    prior.revoke()
  }

  function handleMcpLifecycleRpc(
    attemptNo: number,
    sessionId: string,
    ev: BotMcpLifecycleRpcEvent,
  ): void {
    if (disposed || attemptNo !== currentLaunchAttempt) return
    if (!mcpBinding || mcpBinding.sessionId !== sessionId) return
    if (ev.method === 'initialize') {
      currentLaunchMcpInitializeObserved = true
      return
    }
    if (ev.method === 'tools/list') {
      const firstToolsList = !currentLaunchMcpToolsListObserved
      currentLaunchMcpToolsListObserved = true
      if (firstToolsList) {
        const mcpElapsedMs = currentLaunchStartedAt > 0 ? Math.max(0, now() - currentLaunchStartedAt) : 0
        const corr = resolveTurnCorrelation(
          activeTurnAttempt
            ? { turnId: activeTurnAttempt.turnId, requestId: activeTurnAttempt.requestId }
            : undefined,
        )
        emitLifecycleDiagnostic({
          type: 'mcp_ready',
          launchAttempt: attemptNo,
          turnId: corr.turnId,
          requestId: corr.requestId,
          pid: activePty?.isLive() ? activePty.pid : null,
          resumed: currentLaunchResumed,
          conversationId,
          mcpInitializeObserved: currentLaunchMcpInitializeObserved,
          mcpToolsListObserved: true,
          mcpElapsedMs,
        })
      }
      settleMcpReadinessWaiter('ready')
    }
  }

  async function waitForMcpReadiness(
    pty: HiddenPtySession,
    launchAttempt: number,
    corr: { turnId: string; requestId: string; dispatchAttempt: number },
  ): Promise<{ outcome: 'ready' | 'timeout' | 'cancelled' | 'manual' | 'exited'; reason?: string }> {
    if (mcpReadinessTimeoutMs <= 0) {
      return { outcome: 'ready' }
    }
    if (disposed || abortRequested) {
      return { outcome: 'cancelled' }
    }
    if (manualControlActive || manualInterventionActive || manualTurnActive || manualCompactionActive) {
      return {
        outcome: 'manual',
        reason: 'Manual terminal control became active before MCP bridge readiness completed.',
      }
    }
    if (activePty !== pty || !pty.isLive() || !ptyReady || launchAttempt !== currentLaunchAttempt) {
      return {
        outcome: 'exited',
        reason: `${cliBotHarnessDisplayName(options.harnessId)} terminal is no longer running.`,
      }
    }
    if (currentLaunchMcpToolsListObserved) {
      return { outcome: 'ready' }
    }
    if (currentLaunchMcpTimedOut) {
      return { outcome: 'timeout' }
    }

    const emitMcpReadinessTimeout = (elapsedMs: number): void => {
      currentLaunchMcpTimedOut = true
      const timeoutLabel = formatAcceptanceTimeoutLabel(mcpReadinessTimeoutMs)
      const msg = `${cliBotHarnessDisplayName(options.harnessId)} local MCP bridge did not receive tools/list within ${timeoutLabel}; proceeding with prompt dispatch.`
      emitLifecycleDiagnostic({
        type: 'mcp_readiness_timeout',
        launchAttempt,
        turnId: corr.turnId,
        requestId: corr.requestId,
        dispatchAttempt: corr.dispatchAttempt,
        pid: pty.isLive() ? pty.pid : null,
        resumed: currentLaunchResumed,
        conversationId,
        mcpInitializeObserved: currentLaunchMcpInitializeObserved,
        mcpToolsListObserved: false,
        mcpElapsedMs: elapsedMs,
        timeoutMs: mcpReadinessTimeoutMs,
        reason: msg,
      })
    }

    const elapsedSinceLaunch = currentLaunchStartedAt > 0 ? Math.max(0, now() - currentLaunchStartedAt) : 0
    const remainingMs = mcpReadinessTimeoutMs - elapsedSinceLaunch
    if (remainingMs <= 0) {
      emitMcpReadinessTimeout(elapsedSinceLaunch)
      return { outcome: 'timeout' }
    }

    return await new Promise<{ outcome: 'ready' | 'timeout' | 'cancelled' | 'manual' | 'exited'; reason?: string }>(
      (resolve) => {
        const waiter: ActiveMcpReadinessWaiter = {
          launchAttempt,
          resolve,
          timer: null,
        }
        activeMcpReadinessWaiter = waiter
        waiter.timer = setTimeout(() => {
          waiter.timer = null
          if (
            disposed ||
            abortRequested ||
            activeMcpReadinessWaiter !== waiter ||
            launchAttempt !== currentLaunchAttempt ||
            currentLaunchMcpToolsListObserved
          ) {
            return
          }
          const elapsedMs =
            currentLaunchStartedAt > 0 ? Math.max(0, now() - currentLaunchStartedAt) : mcpReadinessTimeoutMs
          emitMcpReadinessTimeout(elapsedMs)
          settleMcpReadinessWaiter('timeout')
        }, remainingMs)
        waiter.timer.unref?.()
      },
    )
  }

  function clearManualTimers(): void {
    if (manualSlashSettleTimer) {
      clearTimeout(manualSlashSettleTimer)
      manualSlashSettleTimer = null
    }
    if (manualIdleCancelTimer) {
      clearTimeout(manualIdleCancelTimer)
      manualIdleCancelTimer = null
    }
    if (manualCompactionTimer) {
      clearTimeout(manualCompactionTimer)
      manualCompactionTimer = null
    }
  }

  function startManualCompaction(): void {
    if (manualCompactionActive) return
    ptySignalWindow = ''
    manualCompactionActive = true
    compacting = true
    compactionAbortRequested = false
    clearManualTimers()
    manualCompactionTimer = setTimeout(() => {
      manualCompactionTimer = null
      if (manualCompactionActive) {
        resolveCompactionOutcome({
          outcome: 'failed',
          error: 'Compaction timed out waiting for Antigravity CLI.',
        })
      }
    }, compactionTimeoutMs)
    manualCompactionTimer.unref?.()
    setStatus('compacting')
    emitEvent({
      type: 'notice',
      tone: 'info',
      text: COMPACTION_START_NOTICE_TEXT,
      transient: true,
      at: now(),
    })
    startActiveSyncPolling()
  }

  function startActiveSyncPolling(): void {
    if (activeSyncPollTimer) return
    activeSyncPollTimer = setInterval(() => {
      if (disposed) {
        stopActiveSyncPolling()
        return
      }
      void drainSpool()
      if (transcriptPath) {
        void syncTranscript(false)
      }
    }, activeSyncPollMs)
    activeSyncPollTimer.unref?.()
  }

  function stopActiveSyncPolling(): void {
    if (activeSyncPollTimer) {
      clearInterval(activeSyncPollTimer)
      activeSyncPollTimer = null
    }
  }

  function stopSpoolWatcher(): void {
    if (spoolWatcher) {
      try {
        spoolWatcher.close()
      } catch {
        // Ignore close errors.
      }
      spoolWatcher = null
    }
  }

  function stopTranscriptWatcher(): void {
    if (transcriptWatcher) {
      try {
        transcriptWatcher.close()
      } catch {
        // Ignore close errors.
      }
      transcriptWatcher = null
    }
  }

  function recordReconciledKey(key: string): void {
    reconciledKeys.add(key)
    if (reconciledKeys.size > MAX_RECONCILED_KEYS) {
      const oldest = reconciledKeys.values().next().value
      if (oldest !== undefined) reconciledKeys.delete(oldest)
    }
  }

  async function loadPersistedSyncState(expectedConversationId: string): Promise<boolean> {
    if (loadedSyncStateConversationId === expectedConversationId) return true
    try {
      const raw = await fs.readFile(cliSyncStatePath(options.homeDir), 'utf8')
      const parsed = JSON.parse(raw) as Partial<PersistedCliSyncState>
      if (parsed.conversationId !== expectedConversationId) return false
      loadedSyncStateConversationId = expectedConversationId
      transcriptPath = typeof parsed.transcriptPath === 'string' && parsed.transcriptPath ? parsed.transcriptPath : null
      transcriptByteOffset =
        typeof parsed.byteOffset === 'number' && Number.isFinite(parsed.byteOffset) && parsed.byteOffset >= 0
          ? Math.floor(parsed.byteOffset)
          : 0
      transcriptLineCount =
        typeof parsed.lineCount === 'number' && Number.isFinite(parsed.lineCount) && parsed.lineCount >= 0
          ? Math.floor(parsed.lineCount)
          : 0
      transcriptLastTurnId = typeof parsed.lastTurnId === 'string' ? parsed.lastTurnId : null
      transcriptPendingToolCalls = Array.isArray(parsed.pendingToolCalls) ? parsed.pendingToolCalls : []
      reconciledKeys.clear()
      if (Array.isArray(parsed.reconciledKeys)) {
        for (const key of parsed.reconciledKeys.slice(-MAX_RECONCILED_KEYS)) {
          if (typeof key === 'string') reconciledKeys.add(key)
        }
      }
      return true
    } catch {
      return false
    }
  }

  async function savePersistedSyncState(): Promise<void> {
    if (!conversationId || disposed) return
    const payload: PersistedCliSyncState = {
      conversationId,
      transcriptPath,
      byteOffset: transcriptByteOffset,
      lineCount: transcriptLineCount,
      lastTurnId: transcriptLastTurnId,
      pendingToolCalls: transcriptPendingToolCalls,
      reconciledKeys: [...reconciledKeys].slice(-MAX_RECONCILED_KEYS),
    }
    const target = cliSyncStatePath(options.homeDir)
    const tmp = `${target}.${process.pid}.tmp`
    try {
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      await fs.rename(tmp, target)
    } catch {
      await fs.rm(tmp, { force: true }).catch(() => undefined)
    }
  }

  async function clearPersistedSyncState(): Promise<void> {
    loadedSyncStateConversationId = null
    transcriptPath = null
    transcriptByteOffset = 0
    transcriptLineCount = 0
    transcriptLastTurnId = null
    transcriptPendingToolCalls = []
    transcriptUsable = false
    reconciledKeys.clear()
    stopTranscriptWatcher()
    await fs.rm(cliSyncStatePath(options.homeDir), { force: true }).catch(() => undefined)
  }

  function startTranscriptWatcher(resolved: string): void {
    stopTranscriptWatcher()
    if (disposed) return
    try {
      const watchTarget = existsSync(resolved) ? resolved : path.dirname(resolved)
      if (existsSync(watchTarget)) {
        transcriptWatcher = watchFs(watchTarget, () => {
          if (!disposed && transcriptPath) {
            void syncTranscript(false)
          }
        })
        transcriptWatcher.on('error', () => {
          stopTranscriptWatcher()
        })
      }
    } catch {
      // Polling + hook flush still keep transcript reconciled.
    }
  }

  async function attachTranscriptPath(reportedPath: string, opts: { fastForwardIfResumed?: boolean } = {}): Promise<void> {
    const adapter = getTranscriptAdapter(options.harnessId)
    const resolved = adapter.resolveTranscriptPath ? adapter.resolveTranscriptPath(reportedPath) : reportedPath
    if (transcriptPath === resolved && transcriptWatcher) return

    const switchingToNewPath = transcriptPath !== resolved
    transcriptPath = resolved
    if (switchingToNewPath) {
      // Reset offsets when switching files (e.g. `transcript.jsonl` -> newly created `transcript_full.jsonl`);
      // `reconciledKeys` deduplicates any items already emitted from the previous file.
      transcriptByteOffset = 0
      transcriptLineCount = 0
      transcriptLastTurnId = null
      transcriptPendingToolCalls = []
    }
    if (switchingToNewPath && opts.fastForwardIfResumed) {
      // When resuming a conversation that has no saved sync watermark yet (e.g. upgraded from #173),
      // fast-forward to EOF so prior turns already mirrored in `bots.sqlite` are never duplicated.
      try {
        const st = await fs.stat(resolved)
        if (st.isFile() && st.size > 0) {
          const content = await fs.readFile(resolved, 'utf8')
          const lines = content.split(/\r?\n/)
          if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
          transcriptByteOffset = st.size
          transcriptLineCount = lines.length
        }
      } catch {
        // File may not exist yet.
      }
    }

    startTranscriptWatcher(resolved)
  }

  function resolveTrackedToolById(id: string | null | undefined): TrackedToolCall | undefined {
    if (!id) return undefined
    const rowId = idToRowId.get(id)
    return rowId ? trackedByRowId.get(rowId) : undefined
  }

  function findCorrelatedTrackedTool(params: {
    source: 'hook' | 'transcript'
    incomingId: string | null
    incomingIdSynthetic: boolean
    name: string
    input: unknown
    canonicalArgs: string
    exclude?: ReadonlySet<TrackedToolCall>
    exactOnly?: boolean
  }): TrackedToolCall | undefined {
    if (params.incomingId) {
      const exact = resolveTrackedToolById(params.incomingId)
      if (exact && !params.exclude?.has(exact)) {
        return exact
      }
    }

    const candidates = turnTools.filter((entry) => {
      if (params.exclude?.has(entry)) return false
      if (entry.name !== params.name) return false
      if (params.source === 'transcript') {
        if (entry.transcriptCallId !== null) return false
        // Never merge two genuinely distinct explicit provider IDs.
        if (!params.incomingIdSynthetic && entry.hookCallId && !entry.hookCallIdSynthetic && entry.hookCallId !== params.incomingId) {
          return false
        }
        return true
      }
      if (entry.hookCallId !== null) return false
      if (
        !params.incomingIdSynthetic &&
        entry.transcriptCallId &&
        !entry.transcriptCallIdSynthetic &&
        entry.transcriptCallId !== params.incomingId
      ) {
        return false
      }
      return true
    })

    if (candidates.length === 0) return undefined

    // Prefer exact (name, canonicalArgs) match on still-active calls first, then already-completed calls.
    const activeExact = candidates.find((c) => !c.completed && c.canonicalArgs === params.canonicalArgs)
    if (activeExact) return activeExact
    const completedExact = candidates.find((c) => c.completed && c.canonicalArgs === params.canonicalArgs)
    if (completedExact) return completedExact
    if (params.exactOnly) return undefined

    // Fallback: compatible or empty args (e.g. one side omitted args or added defaults), never merging contradicting args.
    const activeCompat = candidates.find((c) => !c.completed && areToolInputsCompatible(c.input, params.input))
    if (activeCompat) return activeCompat
    return candidates.find((c) => c.completed && areToolInputsCompatible(c.input, params.input))
  }

  function startTrackedTool(params: {
    rowId: string
    name: string
    rawToolName?: string
    input: unknown
    rawInput: unknown
    canonicalArgs: string
    hookCallId: string | null
    hookCallIdSynthetic: boolean
    transcriptCallId: string | null
    transcriptCallIdSynthetic: boolean
    startedAt: number
    transcriptStartedAt: number | null
    isOpengitMcpTool: boolean
    at: number
  }): TrackedToolCall {
    const tracked: TrackedToolCall = {
      rowId: params.rowId,
      name: params.name,
      ...(params.rawToolName ? { rawToolName: params.rawToolName } : {}),
      input: params.input,
      rawInput: params.rawInput,
      canonicalArgs: params.canonicalArgs,
      hookCallId: params.hookCallId,
      hookCallIdSynthetic: params.hookCallIdSynthetic,
      transcriptCallId: params.transcriptCallId,
      transcriptCallIdSynthetic: params.transcriptCallIdSynthetic,
      startedAt: params.startedAt,
      transcriptStartedAt: params.transcriptStartedAt,
      isOpengitMcpTool: params.isOpengitMcpTool,
      completed: false,
      postToolUseReceived: false,
      postToolUseAt: null,
      hookOutput: null,
      hookError: null,
    }
    turnTools.push(tracked)
    trackedByRowId.set(tracked.rowId, tracked)
    idToRowId.set(tracked.rowId, tracked.rowId)
    if (tracked.hookCallId) idToRowId.set(tracked.hookCallId, tracked.rowId)
    if (tracked.transcriptCallId) idToRowId.set(tracked.transcriptCallId, tracked.rowId)
    if (tracked.isOpengitMcpTool) {
      mcpBridgeManagedStepIds.add(tracked.rowId)
    }
    currentTurnToolCount++
    currentTurnLastEventKind = 'tool'
    closeOpenAssistantMessage(params.at)
    const summary =
      options.registry.summarizeTool(tracked.name, tracked.input) ||
      toolSummary(tracked.name, tracked.input)
    const displayInput = toolInput(tracked.name, tracked.input, summary)
    const raw = serializeToolRawArgs(tracked.name, tracked.rawInput)
    emitEvent({
      type: 'tool_start',
      id: tracked.rowId,
      name: tracked.name,
      ...(tracked.rawToolName ? { rawToolName: tracked.rawToolName } : {}),
      summary,
      ...(displayInput !== undefined ? { input: displayInput } : {}),
      ...(raw
        ? {
            rawArgs: raw.text,
            hasRawArgs: true,
            rawArgsTotalChars: raw.totalChars,
            ...(raw.truncated ? { rawArgsTruncated: true } : {}),
          }
        : {}),
      at: params.at,
    })
    return tracked
  }

  function completeTrackedTool(
    tracked: TrackedToolCall,
    params: { output: string; isError: boolean; at: number; fromTranscript: boolean },
  ): void {
    if (tracked.completed || completedToolCallIds.has(tracked.rowId)) return
    tracked.completed = true
    completedToolCallIds.add(tracked.rowId)
    claimedMcpToolCallIds.delete(tracked.rowId)
    const startTs =
      params.fromTranscript && tracked.transcriptStartedAt !== null ? tracked.transcriptStartedAt : tracked.startedAt
    const boundedOutput = capToolDetailAtSafetyLimit(params.output)
    emitEvent({
      type: 'tool_end',
      id: tracked.rowId,
      output: boundedOutput.text,
      outputTotalChars: boundedOutput.totalChars,
      ...(boundedOutput.truncated ? { outputStorageTruncated: true } : {}),
      isError: params.isError,
      durationMs: Math.max(0, params.at - startTs),
      at: params.at,
    })
    mcpBridgeManagedStepIds.delete(tracked.rowId)
  }

  function finalizePostToolUsePendingTools(): void {
    for (const tracked of turnTools) {
      if (tracked.completed || !tracked.postToolUseReceived) continue
      completeTrackedTool(tracked, {
        output: tracked.hookError ?? tracked.hookOutput ?? '',
        isError: Boolean(tracked.hookError),
        at: tracked.postToolUseAt ?? now(),
        fromTranscript: false,
      })
    }
  }

  function closeDanglingTools(reasonText: string): void {
    const at = now()
    for (const tracked of turnTools) {
      if (tracked.completed) continue
      completeTrackedTool(tracked, {
        output: reasonText,
        isError: true,
        at,
        fromTranscript: false,
      })
    }
    claimedMcpToolCallIds.clear()
  }

  interface TranscriptBatchSummary {
    sawNewValidItem: boolean
    sawStaleUserMessage: boolean
    inStaleTurn: boolean
  }

  function applyCanonicalTranscriptItem(
    item: CanonicalTimelineItem,
    preBoundTranscriptMatches?: ReadonlyMap<string, TrackedToolCall>,
    preBoundReserved?: ReadonlySet<TrackedToolCall>,
    batchSummary?: TranscriptBatchSummary,
  ): void {
    if (disposed) return
    if (reconciledKeys.has(item.sourceKey)) return
    recordReconciledKey(item.sourceKey)

    if (item.kind === 'user_message') {
      if (activeTurnAttempt && !activeTurnAttempt.accepted) {
        if (doesPromptTextMatch(item.text, activeTurnAttempt.promptNormalized)) {
          ignoringStaleTranscriptTurn = false
          if (batchSummary) batchSummary.inStaleTurn = false
          markTurnAccepted('transcript_growth', 'user_message')
          if (batchSummary) batchSummary.sawNewValidItem = true
        } else {
          ignoringStaleTranscriptTurn = true
          if (batchSummary) {
            batchSummary.sawStaleUserMessage = true
            batchSummary.inStaleTurn = true
          }
          if (suppressNextUserInputCount > 0) {
            // Stale mismatched USER_INPUT from an earlier attempt: ignore without consuming
            // automated-turn suppression or emitting a bogus manual user message.
            return
          }
          return
        }
      } else {
        ignoringStaleTranscriptTurn = false
        if (batchSummary) batchSummary.inStaleTurn = false
      }
      if (suppressNextUserInputCount > 0) {
        suppressNextUserInputCount--
        return
      }
      const trimmed = item.text.trim()
      if (!trimmed) return
      // Skip mirroring `/compact` as a regular user chat message; compaction notices surface it cleanly.
      if (/^\/compact(?:\s|$)/i.test(trimmed)) return
      if (!currentTurnEmittedUserManual) {
        currentTurnEmittedUserManual = true
        options.onManualUserMessage?.(trimmed, item.at)
      }
      return
    }

    const suppressStaleTranscriptItem =
      Boolean(batchSummary?.inStaleTurn) ||
      Boolean(
        activeTurnAttempt &&
          !activeTurnAttempt.accepted &&
          (ignoringStaleTurnDepth > 0 || ignoringStaleTranscriptTurn),
      )

    if (item.kind === 'thinking') {
      if (!item.text) return
      if (suppressStaleTranscriptItem) return
      if (activeTurnAttempt && !activeTurnAttempt.accepted) {
        markTurnAccepted('assistant_output', 'thinking')
      }
      if (batchSummary) batchSummary.sawNewValidItem = true
      if (currentTurnOpenAssistantMessage) {
        closeOpenAssistantMessage(item.at)
      }
      currentTurnEmittedThinking = true
      currentTurnOpenAssistantMessage = true
      currentTurnLastEventKind = 'thinking'
      emitEvent({ type: 'thinking', delta: item.text, at: item.at })
      emitEvent({ type: 'thinking_end', at: item.at })
      return
    }

    if (item.kind === 'assistant_message') {
      if (!item.text) return
      if (suppressStaleTranscriptItem) return
      if (activeTurnAttempt && !activeTurnAttempt.accepted) {
        markTurnAccepted('assistant_output', 'assistant_message')
      }
      if (batchSummary) batchSummary.sawNewValidItem = true
      const needsSeparator =
        currentTurnOpenAssistantMessage && currentTurnLastEventKind === 'text' && currentTurnEmittedAssistant
      currentTurnEmittedAssistant = true
      currentTurnOpenAssistantMessage = true
      currentTurnLastEventKind = 'text'
      emitEvent({ type: 'text', delta: needsSeparator ? `\n\n${item.text}` : item.text, at: item.at })
      return
    }

    if (item.kind === 'tool_call') {
      if (suppressStaleTranscriptItem) return
      const normalized = normalizeAntigravityToolCall(item.toolName, parseMaybeJsonValue(item.input))
      const transcriptCallId = item.toolCallId || `agy_tc_${item.sourceKey}`
      const transcriptCallIdSynthetic = !item.toolCallId || isSyntheticTranscriptToolCallId(item.toolCallId)
      if (!transcriptCallIdSynthetic && priorAttemptToolCallIds.has(transcriptCallId)) {
        return
      }
      if (activeTurnAttempt && !activeTurnAttempt.accepted) {
        markTurnAccepted('transcript_growth', 'tool_call')
      }
      if (batchSummary) batchSummary.sawNewValidItem = true
      const canonicalArgs = canonicalizeToolInputForCorrelation(normalized.input)

      const matched =
        preBoundTranscriptMatches?.get(item.sourceKey) ??
        findCorrelatedTrackedTool({
          source: 'transcript',
          incomingId: transcriptCallId,
          incomingIdSynthetic: transcriptCallIdSynthetic,
          name: normalized.toolName,
          input: normalized.input,
          canonicalArgs,
          exclude: preBoundReserved,
        })
      if (matched) {
        closeOpenAssistantMessage(item.at)
        if (!matched.transcriptCallId) {
          matched.transcriptCallId = transcriptCallId
          matched.transcriptCallIdSynthetic = transcriptCallIdSynthetic
        }
        if (matched.transcriptStartedAt === null) {
          matched.transcriptStartedAt = item.at
        }
        if (normalized.isOpengitMcpTool && !matched.isOpengitMcpTool) {
          matched.isOpengitMcpTool = true
          if (!matched.completed) {
            mcpBridgeManagedStepIds.add(matched.rowId)
          }
        }
        idToRowId.set(transcriptCallId, matched.rowId)
        return
      }

      startTrackedTool({
        rowId: transcriptCallId,
        name: normalized.toolName,
        ...(normalized.rawToolName ? { rawToolName: normalized.rawToolName } : {}),
        input: normalized.input,
        rawInput: normalized.rawInput !== undefined ? normalized.rawInput : normalized.input,
        canonicalArgs,
        hookCallId: null,
        hookCallIdSynthetic: false,
        transcriptCallId,
        transcriptCallIdSynthetic,
        startedAt: now(),
        transcriptStartedAt: item.at,
        isOpengitMcpTool: normalized.isOpengitMcpTool,
        at: item.at,
      })
      return
    }

    if (item.kind === 'tool_result') {
      if (suppressStaleTranscriptItem) return
      let tracked = item.toolCallId ? resolveTrackedToolById(item.toolCallId) : undefined
      if (!tracked && item.toolName) {
        const normalizedName = normalizeAntigravityToolCall(item.toolName, {}).toolName
        tracked = turnTools.find((entry) => !entry.completed && entry.name === normalizedName)
      }
      if (!tracked) {
        // Pair with the oldest still-open tool call if explicit ID wasn't echoed.
        tracked = turnTools.find((entry) => !entry.completed)
      }
      if (!tracked) return
      if (activeTurnAttempt && !activeTurnAttempt.accepted) {
        markTurnAccepted('transcript_growth', 'tool_result')
      }
      if (batchSummary) batchSummary.sawNewValidItem = true
      if (item.toolCallId) {
        idToRowId.set(item.toolCallId, tracked.rowId)
      }
      const rawOutput = item.output || item.error || ''
      completeTrackedTool(tracked, {
        output: cleanAntigravityToolOutput(rawOutput),
        isError: Boolean(item.isError),
        at: item.at,
        fromTranscript: true,
      })
      return
    }

    if (item.kind === 'turn_completed') {
      if (batchSummary?.inStaleTurn || (activeTurnAttempt && !activeTurnAttempt.accepted && ignoringStaleTranscriptTurn)) {
        ignoringStaleTranscriptTurn = false
        if (batchSummary) batchSummary.inStaleTurn = false
        return
      }
      if (activeTurnWaiter) {
        if (activeTurnAttempt && !activeTurnAttempt.accepted) {
          if (ignoringStaleTurnDepth > 0) {
            ignoringStaleTurnDepth--
            return
          }
          if (item.status !== 'aborted') {
            markTurnAccepted('transcript_growth', 'turn_completed')
          }
        }
        if (batchSummary) batchSummary.sawNewValidItem = true
        const waiter = activeTurnWaiter
        activeTurnWaiter = null
        clearAcceptanceTimer()
        waiter.resolve({
          aborted: item.status === 'aborted',
          error: item.status === 'failed' ? (item.error || 'Antigravity turn failed.') : null,
        })
      } else if (manualTurnActive) {
        void finishManualTurn({
          aborted: item.status === 'aborted',
          error: item.status === 'failed' ? (item.error || 'Antigravity turn failed.') : null,
        })
      }
    }
  }

  /**
   * Apply a batch of canonical transcript items, pre-binding exact `(toolName, canonicalArgs)`
   * matches for parallel tool calls before fallback matching so out-of-order hook arrival
   * never swaps two parallel calls of the same tool.
   */
  function applyCanonicalTranscriptBatch(items: readonly CanonicalTimelineItem[]): TranscriptBatchSummary {
    const batchSummary: TranscriptBatchSummary = {
      sawNewValidItem: false,
      sawStaleUserMessage: false,
      inStaleTurn: Boolean(activeTurnAttempt && !activeTurnAttempt.accepted && ignoringStaleTranscriptTurn),
    }
    const preBound = new Map<string, TrackedToolCall>()
    const reserved = new Set<TrackedToolCall>()
    let preBindInStaleTurn = batchSummary.inStaleTurn
    for (const item of items) {
      if (reconciledKeys.has(item.sourceKey)) continue
      if (item.kind === 'user_message') {
        if (activeTurnAttempt && !activeTurnAttempt.accepted) {
          preBindInStaleTurn = !doesPromptTextMatch(item.text, activeTurnAttempt.promptNormalized)
        } else {
          preBindInStaleTurn = false
        }
        continue
      }
      if (item.kind === 'turn_completed') {
        if (preBindInStaleTurn) {
          preBindInStaleTurn = false
        }
        continue
      }
      if (preBindInStaleTurn || item.kind !== 'tool_call') continue
      const normalized = normalizeAntigravityToolCall(item.toolName, parseMaybeJsonValue(item.input))
      const transcriptCallId = item.toolCallId || `agy_tc_${item.sourceKey}`
      const transcriptCallIdSynthetic = !item.toolCallId || isSyntheticTranscriptToolCallId(item.toolCallId)
      if (!transcriptCallIdSynthetic && priorAttemptToolCallIds.has(transcriptCallId)) continue
      const canonicalArgs = canonicalizeToolInputForCorrelation(normalized.input)
      const match = findCorrelatedTrackedTool({
        source: 'transcript',
        incomingId: transcriptCallId,
        incomingIdSynthetic: transcriptCallIdSynthetic,
        name: normalized.toolName,
        input: normalized.input,
        canonicalArgs,
        exclude: reserved,
        exactOnly: true,
      })
      if (match) {
        preBound.set(item.sourceKey, match)
        reserved.add(match)
      }
    }
    for (const item of items) {
      applyCanonicalTranscriptItem(item, preBound, reserved, batchSummary)
    }
    return batchSummary
  }

  /** Inspect newly appended raw transcript lines for compaction markers (not emitted as prose). */
  async function scanRawTranscriptForCompaction(
    filePath: string,
    startOffset: number,
    endOffset: number,
  ): Promise<{ sawCompactionEntry: boolean; sawNonCompactionJsonLine: boolean }> {
    let sawCompactionEntry = false
    let sawNonCompactionJsonLine = false
    if (endOffset <= startOffset) {
      return { sawCompactionEntry, sawNonCompactionJsonLine }
    }
    try {
      const length = endOffset - startOffset
      const handle = await fs.open(filePath, 'r')
      let text = ''
      try {
        const buf = Buffer.allocUnsafe(length)
        let total = 0
        while (total < length) {
          const { bytesRead } = await handle.read(buf, total, length - total, startOffset + total)
          if (bytesRead <= 0) break
          total += bytesRead
        }
        text = buf.subarray(0, total).toString('utf8')
      } finally {
        await handle.close()
      }
      for (const rawLine of text.split(/\r?\n/)) {
        const trimmed = rawLine.trim()
        if (!trimmed || !trimmed.startsWith('{')) continue
        let parsed: unknown
        try {
          parsed = JSON.parse(trimmed)
        } catch {
          continue
        }
        const rec = asRecord(parsed)
        if (!rec) continue
        const rawType = (asNonEmptyString(rec.type) ?? asNonEmptyString(rec.kind) ?? '').toUpperCase()
        if (rawType === 'COMPACTION' || rawType === 'CONTEXT_COMPACTION' || rawType === 'COMPACTION_END') {
          sawCompactionEntry = true
          const status = (asNonEmptyString(rec.status) ?? 'SUCCESS').toUpperCase()
          const summary = asNonEmptyString(rec.summary) ?? asNonEmptyString(rec.content) ?? undefined
          const err = asNonEmptyString(rec.error) ?? undefined
          if (status === 'CANCELLED' || status === 'CANCELED' || status === 'ABORTED') {
            resolveCompactionOutcome({ outcome: 'cancelled' })
          } else if (status === 'ERROR' || status === 'FAILED' || err) {
            resolveCompactionOutcome({ outcome: 'failed', error: err ?? 'Compaction failed.' })
          } else {
            resolveCompactionOutcome({ outcome: 'succeeded', summary })
          }
        } else if (rawType === 'COMPACTION_START') {
          sawCompactionEntry = true
          if (activeCompactionWaiter) activeCompactionWaiter.sawProgress = true
        } else {
          sawNonCompactionJsonLine = true
        }
      }
    } catch {
      // Best-effort scan.
    }
    return { sawCompactionEntry, sawNonCompactionJsonLine }
  }

  async function syncTranscript(isFinal: boolean): Promise<void> {
    if (disposed || !transcriptPath) return
    if (transcriptSyncInFlight) {
      transcriptResyncQueued = true
      if (isFinal) transcriptResyncFinal = true
      await transcriptSyncInFlight
      return
    }
    const run = async () => {
      let currentFinal = isFinal
      do {
        transcriptResyncQueued = false
        if (transcriptResyncFinal) {
          currentFinal = true
          transcriptResyncFinal = false
        }
        if (disposed || !transcriptPath) break
        const adapter = getTranscriptAdapter(options.harnessId)
        const upgraded = adapter.resolveTranscriptPath ? adapter.resolveTranscriptPath(transcriptPath) : transcriptPath
        if (upgraded !== transcriptPath) {
          await attachTranscriptPath(upgraded)
          if (!transcriptPath) break
        }
        const prevOffset = transcriptByteOffset
        const prevLineCount = transcriptLineCount
        const chunk = await readTranscriptIncremental(
          options.harnessId,
          transcriptPath,
          {
            byteOffset: transcriptByteOffset,
            lineCount: transcriptLineCount,
            lastTurnId: transcriptLastTurnId,
            pendingToolCalls: transcriptPendingToolCalls,
          },
          { isFinal: currentFinal, now },
        )
        if (chunk.status === 'ok') {
          transcriptUsable = true
          const nextOffset = chunk.nextByteOffset
          const resolvedPath = chunk.resolvedPath
          transcriptByteOffset = nextOffset
          transcriptLineCount = chunk.nextLineCount
          transcriptLastTurnId = chunk.nextTurnId
          if (chunk.nextPendingToolCalls !== undefined) {
            transcriptPendingToolCalls = chunk.nextPendingToolCalls
          }
          const batchSummary = applyCanonicalTranscriptBatch(chunk.items)
          const rawScan = await scanRawTranscriptForCompaction(resolvedPath, prevOffset, nextOffset)
          if (
            activeTurnAttempt &&
            !activeTurnAttempt.accepted &&
            ignoringStaleTurnDepth === 0 &&
            !batchSummary.sawStaleUserMessage &&
            nextOffset > prevOffset &&
            chunk.nextLineCount > prevLineCount &&
            rawScan.sawNonCompactionJsonLine &&
            chunk.items.length === 0
          ) {
            markTurnAccepted('transcript_growth', 'transcript_lines')
          }
          await savePersistedSyncState()
        } else if (chunk.status === 'missing' || chunk.status === 'error') {
          transcriptUsable = false
        }
      } while (transcriptResyncQueued && !disposed)
    }
    transcriptSyncInFlight = run().finally(() => {
      transcriptSyncInFlight = null
    })
    await transcriptSyncInFlight
  }

  function resolveCompactionOutcome(res: {
    outcome: 'succeeded' | 'failed' | 'cancelled'
    summary?: string
    error?: string
  }): void {
    if (activeCompactionWaiter) {
      const waiter = activeCompactionWaiter
      activeCompactionWaiter = null
      clearTimeout(waiter.timer)
      waiter.resolve(res)
      return
    }
    if (manualCompactionActive) {
      void finishManualCompaction(res)
    }
  }

  async function finishManualCompaction(res: {
    outcome: 'succeeded' | 'failed' | 'cancelled'
    summary?: string
    error?: string
  }): Promise<void> {
    if (!manualCompactionActive) return
    manualCompactionActive = false
    compacting = false
    compactionAbortRequested = false
    clearManualTimers()
    stopActiveSyncPolling()
    await syncTranscript(true)
    const finishedAt = now()
    if (res.outcome === 'succeeded') {
      emitEvent({ type: 'notice', tone: 'info', text: 'Conversation compacted.', at: finishedAt })
    } else if (res.outcome === 'cancelled') {
      emitEvent({ type: 'notice', tone: 'info', text: 'Compaction cancelled.', at: finishedAt })
    } else {
      const msg = res.error?.trim() ? `Compaction failed: ${res.error.trim()}` : 'Compaction failed.'
      emitEvent({ type: 'notice', tone: 'error', text: msg, at: finishedAt })
    }
    options.onManualCompactionFinished?.(res.outcome, finishedAt)
    setManualControl(false)
    if (!disposed) {
      await maybeApplyPendingConfigRestart()
    }
  }

  async function finishManualTurn(res: { aborted: boolean; error: string | null; fallbackText?: string }): Promise<void> {
    if (!manualTurnActive) return
    manualTurnActive = false
    clearManualTimers()
    stopActiveSyncPolling()
    await syncTranscript(true)
    if (!res.aborted && !currentTurnEmittedAssistant && res.fallbackText?.trim()) {
      currentTurnEmittedAssistant = true
      currentTurnOpenAssistantMessage = true
      emitEvent({ type: 'text', delta: res.fallbackText.trim(), at: now() })
    }
    finalizePostToolUsePendingTools()
    closeDanglingTools(res.aborted ? 'Stopped.' : res.error ?? 'Interrupted.')
    closeOpenAssistantMessage(now(), res.error ?? undefined)
    resetPerTurnTracking()
    suppressNextUserInputCount = 0
    lastAbortWasManualTerminalCancel = res.aborted && !abortRequested
    emitEvent({ type: 'settled', aborted: res.aborted, at: now() })
    if (manualInputBuffer.length === 0 && !manualBracketedPasteActive && pendingQueuedManualInputs === 0) {
      setManualControl(false)
    } else if (pendingQueuedManualInputs > 0 && manualInputBuffer.length === 0 && !manualBracketedPasteActive) {
      manualSlashSettleTimer = setTimeout(() => {
        manualSlashSettleTimer = null
        pendingQueuedManualInputs = 0
        if (!manualTurnActive && !manualCompactionActive && !streaming && !compacting && !manualInputBuffer && !manualBracketedPasteActive) {
          setManualControl(false)
        }
      }, slashCommandSettleMs)
      manualSlashSettleTimer.unref?.()
    }
    if (!disposed) {
      await maybeApplyPendingConfigRestart()
    }
  }

  function rememberTurnToolCallIds(): void {
    for (const tracked of turnTools) {
      if (tracked.hookCallId && !tracked.hookCallIdSynthetic) {
        priorAttemptToolCallIds.add(tracked.hookCallId)
      }
      if (tracked.transcriptCallId && !tracked.transcriptCallIdSynthetic) {
        priorAttemptToolCallIds.add(tracked.transcriptCallId)
      }
    }
    while (priorAttemptToolCallIds.size > MAX_PRIOR_TOOL_CALL_IDS) {
      const oldest = priorAttemptToolCallIds.values().next().value
      if (oldest === undefined) break
      priorAttemptToolCallIds.delete(oldest)
    }
  }

  function resetPerTurnTracking(): void {
    rememberTurnToolCallIds()
    ignoringStaleTurnDepth = 0
    ignoringStaleTranscriptTurn = false
    currentTurnEmittedAssistant = false
    currentTurnEmittedThinking = false
    currentTurnOpenAssistantMessage = false
    currentTurnEmittedUserManual = false
    currentTurnToolCount = 0
    currentTurnLastEventKind = 'none'
    turnTools.length = 0
    trackedByRowId.clear()
    idToRowId.clear()
    completedToolCallIds.clear()
    claimedMcpToolCallIds.clear()
    mcpBridgeManagedStepIds.clear()
  }

  async function handleHookEvent(ev: CliBotHookEvent, expectedAttempt?: number): Promise<void> {
    if (disposed) return
    if (expectedAttempt !== undefined && expectedAttempt !== currentLaunchAttempt) return

    if (ev.conversationId && staleConversationIds.has(ev.conversationId)) {
      return
    }

    // TR-4: During pre-ready startup of a resumed launch, ignore hooks carrying a
    // mismatched conversationId (e.g. from a dying prior session or unrelated process).
    if (
      currentLaunchResumed &&
      !ptyReady &&
      conversationId &&
      ev.conversationId &&
      ev.conversationId !== conversationId
    ) {
      return
    }

    if (ev.conversationId && ev.conversationId !== conversationId) {
      const wasNull = conversationId === null
      conversationId = ev.conversationId
      hasCompletedUnresumableTurn = false
      options.onConversationId?.(conversationId)
      if (wasNull) {
        await loadPersistedSyncState(conversationId)
      }
      emitTerminalState()
    }

    if (ev.transcriptPath) {
      const hadSaved = conversationId ? await loadPersistedSyncState(conversationId) : false
      await attachTranscriptPath(ev.transcriptPath, {
        fastForwardIfResumed:
          ev.eventName === 'SessionStart' &&
          !hadSaved &&
          Boolean(conversationId) &&
          conversationId === options.initialConversationId,
      })
      if (conversationId) loadedSyncStateConversationId = conversationId
    }

    if (ev.compactionPhase === 'start') {
      if (activeCompactionWaiter) activeCompactionWaiter.sawProgress = true
      if (!compacting && !manualCompactionActive && manualControlActive) {
        startManualCompaction()
      }
      return
    }

    if (ev.compactionPhase === 'succeeded' || ev.compactionPhase === 'failed' || ev.compactionPhase === 'cancelled') {
      resolveCompactionOutcome({
        outcome: ev.compactionPhase,
        ...(ev.compactionSummary ? { summary: ev.compactionSummary } : {}),
        ...(ev.error ? { error: ev.error } : {}),
      })
      return
    }

    if (ev.eventName === 'SessionStart') {
      currentLaunchSessionStartObserved = true
      markPtyReady('cli_hook', 'SessionStart', expectedAttempt)
      return
    }

    if (ev.eventName === 'PreInvocation') {
      const wasReady = ptyReady
      markPtyReady('cli_hook', 'PreInvocation', expectedAttempt)
      clearManualTimers()
      if (activeTurnAttempt) {
        if (ev.lastUserInput && !doesPromptTextMatch(ev.lastUserInput, activeTurnAttempt.promptNormalized)) {
          if (!activeTurnAttempt.accepted) {
            ignoringStaleTurnDepth++
          }
          return
        }
        markTurnAccepted('PreInvocation', 'PreInvocation')
        if (manualInterventionActive && pendingQueuedManualInputs > 0 && ev.lastUserInput) {
          pendingQueuedManualInputs--
        }
        setStatus('working')
        return
      }
      // Startup PreInvocation while `prompt()` is awaiting launch readiness (before writePrompt):
      // readiness was already marked above; do not treat it as manual input or prompt acceptance.
      // If a manual turn already took ownership before `prompt()`'s finally cleared `streaming`,
      // allow PreInvocation to reconcile the manual user message normally.
      if (streaming && !manualTurnActive) {
        return
      }
      // If a turn started while not dispatched by `prompt()`, it's a manual user turn from the interactive terminal —
      // unless it's a resumed-conversation startup PreInvocation with no manual input.
      if (!compacting && !manualCompactionActive) {
        if (!wasReady && !manualControlActive && !manualTurnActive && !ev.lastUserInput) {
          return
        }
        if (pendingQueuedManualInputs > 0) {
          pendingQueuedManualInputs--
        }
        if (!manualTurnActive) {
          resetPerTurnTracking()
          manualTurnActive = true
          setManualControl(true)
          setStatus('manual')
          startActiveSyncPolling()
        }
        if (ev.lastUserInput && !currentTurnEmittedUserManual && !/^\/compact(?:\s|$)/i.test(ev.lastUserInput)) {
          // Wait for transcript sync first if available; if transcript hasn't written the user prompt yet, emit once and suppress duplicate.
          await syncTranscript(false)
          if (!currentTurnEmittedUserManual) {
            currentTurnEmittedUserManual = true
            suppressNextUserInputCount++
            options.onManualUserMessage?.(ev.lastUserInput, now())
          }
        }
      }
      return
    }

    if (ev.eventName === 'PreToolUse' && ev.toolName) {
      markPtyReady('cli_hook', 'PreToolUse', expectedAttempt)
      if (ev.toolCallId && priorAttemptToolCallIds.has(ev.toolCallId)) {
        return
      }
      if (activeTurnAttempt) {
        if (!activeTurnAttempt.accepted && ignoringStaleTurnDepth > 0) {
          return
        }
        markTurnAccepted('PreToolUse', 'PreToolUse')
      }
      // Sync transcript first so canonical transcript entries take priority (preserving
      // thinking -> intermediate text -> tool_call order and authoritative transcript IDs).
      if (transcriptPath) {
        await syncTranscript(false)
      }
      const hookCallIdSynthetic = !ev.toolCallId
      const hookCallId = ev.toolCallId ?? `agy_hook_tc_${now()}_${++nextSyntheticHookToolSeq}_${ev.toolName}`
      const canonicalArgs = canonicalizeToolInputForCorrelation(ev.toolInput)
      const existing = findCorrelatedTrackedTool({
        source: 'hook',
        incomingId: hookCallId,
        incomingIdSynthetic: hookCallIdSynthetic,
        name: ev.toolName,
        input: ev.toolInput,
        canonicalArgs,
      })
      if (existing) {
        if (!existing.hookCallId) {
          existing.hookCallId = hookCallId
          existing.hookCallIdSynthetic = hookCallIdSynthetic
        }
        idToRowId.set(hookCallId, existing.rowId)
        return
      }
      startTrackedTool({
        rowId: hookCallId,
        name: ev.toolName,
        ...(ev.rawToolName ? { rawToolName: ev.rawToolName } : {}),
        input: ev.toolInput,
        rawInput: ev.rawToolInput !== undefined ? ev.rawToolInput : ev.toolInput,
        canonicalArgs,
        hookCallId,
        hookCallIdSynthetic,
        transcriptCallId: null,
        transcriptCallIdSynthetic: false,
        startedAt: now(),
        transcriptStartedAt: null,
        isOpengitMcpTool: Boolean(ev.isOpengitMcpTool),
        at: now(),
      })
      return
    }

    if (ev.eventName === 'PostToolUse') {
      if (ev.toolCallId && priorAttemptToolCallIds.has(ev.toolCallId)) {
        return
      }
      if (activeTurnAttempt && !activeTurnAttempt.accepted && ignoringStaleTurnDepth > 0) {
        return
      }
      if (transcriptPath) {
        await syncTranscript(false)
      }
      let tracked = ev.toolCallId ? resolveTrackedToolById(ev.toolCallId) : undefined
      if (!tracked && ev.toolName) {
        const canonicalArgs = canonicalizeToolInputForCorrelation(ev.toolInput)
        tracked =
          turnTools.find((entry) => !entry.completed && entry.name === ev.toolName && entry.canonicalArgs === canonicalArgs) ??
          turnTools.find(
            (entry) => !entry.completed && entry.name === ev.toolName && areToolInputsCompatible(entry.input, ev.toolInput),
          ) ??
          turnTools.find((entry) => !entry.completed && entry.name === ev.toolName)
      }
      if (!tracked || tracked.completed || completedToolCallIds.has(tracked.rowId)) {
        return
      }
      if (ev.toolCallId) {
        if (!tracked.hookCallId) {
          tracked.hookCallId = ev.toolCallId
          tracked.hookCallIdSynthetic = false
        }
        idToRowId.set(ev.toolCallId, tracked.rowId)
      }
      tracked.postToolUseReceived = true
      tracked.postToolUseAt = now()
      if (ev.toolOutput !== undefined) tracked.hookOutput = ev.toolOutput
      if (ev.toolError) tracked.hookError = ev.toolError

      const hasActiveTranscript = Boolean(transcriptPath && transcriptUsable && transcriptByteOffset > 0)
      if (!hasActiveTranscript || ev.toolError) {
        completeTrackedTool(tracked, {
          output: ev.toolError ?? ev.toolOutput ?? '',
          isError: Boolean(ev.toolError),
          at: now(),
          fromTranscript: false,
        })
      }
      return
    }

    if (ev.eventName === 'Stop') {
      if (ev.fullyIdle === false) return
      markPtyReady('cli_hook', 'Stop', expectedAttempt)
      const isCancelled =
        ev.terminationReason === 'USER_CANCELED' ||
        ev.terminationReason === 'ABORTED' ||
        abortRequested
      const turnError =
        !isCancelled && (ev.terminationReason === 'ERROR' || Boolean(ev.error))
          ? (ev.error || 'Antigravity turn failed.')
          : null

      if (activeCompactionWaiter || manualCompactionActive) {
        await syncTranscript(true)
        if (isCancelled || compactionAbortRequested) {
          resolveCompactionOutcome({ outcome: 'cancelled' })
        } else if (turnError) {
          resolveCompactionOutcome({ outcome: 'failed', error: turnError })
        } else {
          resolveCompactionOutcome({ outcome: 'succeeded' })
        }
        return
      }

      if (activeTurnWaiter) {
        if (activeTurnAttempt && !activeTurnAttempt.accepted) {
          if (ev.lastUserInput && !doesPromptTextMatch(ev.lastUserInput, activeTurnAttempt.promptNormalized)) {
            if (ignoringStaleTurnDepth > 0) {
              ignoringStaleTurnDepth--
            }
            return
          }
          if (ignoringStaleTurnDepth > 0) {
            ignoringStaleTurnDepth--
            return
          }
          if (
            !abortRequested &&
            !manualInterventionActive &&
            (ev.terminationReason === 'USER_CANCELED' || ev.terminationReason === 'ABORTED')
          ) {
            return
          }
          if (!isCancelled) {
            markTurnAccepted('Stop', ev.terminationReason ?? 'Stop')
          } else {
            clearAcceptanceTimer()
          }
        }
        await syncTranscript(true)
        if (activeTurnWaiter) {
          const waiter = activeTurnWaiter
          activeTurnWaiter = null
          clearAcceptanceTimer()
          waiter.resolve({
            aborted: isCancelled,
            error: turnError,
            ...(ev.lastAssistantMessage ? { fallbackText: ev.lastAssistantMessage } : {}),
            ...(turnError ? { failureKind: 'turn_error' } : isCancelled ? { failureKind: 'aborted' } : {}),
          })
        }
        return
      }

      await syncTranscript(true)
      if (manualTurnActive) {
        await finishManualTurn({
          aborted: isCancelled,
          error: turnError,
          ...(ev.lastAssistantMessage ? { fallbackText: ev.lastAssistantMessage } : {}),
        })
      }
    }
  }

  async function drainSpool(): Promise<void> {
    if (disposed || !spoolPath) return
    if (spoolDraining) {
      spoolDrainQueued = true
      return
    }
    spoolDraining = true
    try {
      do {
        spoolDrainQueued = false
        const targetSpool: string | null = spoolPath
        const targetAttempt = currentLaunchAttempt
        if (disposed || !targetSpool) break
        let size = 0
        try {
          size = (await fs.stat(targetSpool)).size
        } catch {
          break
        }
        if (spoolPath !== targetSpool || currentLaunchAttempt !== targetAttempt) break
        if (size < spoolOffset) {
          spoolOffset = 0
          spoolRemainder = ''
        }
        if (size > spoolOffset) {
          const length = size - spoolOffset
          const handle = await fs.open(targetSpool, 'r')
          let chunk = ''
          try {
            const buf = Buffer.allocUnsafe(length)
            let total = 0
            while (total < length) {
              const { bytesRead } = await handle.read(buf, total, length - total, spoolOffset + total)
              if (bytesRead <= 0) break
              total += bytesRead
            }
            if (spoolPath !== targetSpool || currentLaunchAttempt !== targetAttempt) break
            spoolOffset += total
            chunk = buf.subarray(0, total).toString('utf8')
          } finally {
            await handle.close()
          }
          if (spoolPath !== targetSpool || currentLaunchAttempt !== targetAttempt) break
          const combined = spoolRemainder + chunk
          const lines = combined.split('\n')
          spoolRemainder = lines.pop() ?? ''
          for (const line of lines) {
            if (disposed || spoolPath !== targetSpool || currentLaunchAttempt !== targetAttempt) break
            if (!line.trim()) continue
            const parsed = options.adapter.parseHookLine(line)
            if (parsed) {
              await handleHookEvent(parsed, targetAttempt)
            }
          }
        }
      } while (spoolDrainQueued && !disposed)
    } catch {
      // Spool may be cleaned up during teardown.
    } finally {
      spoolDraining = false
    }
  }

  function startSpoolWatcher(targetSpool: string): void {
    stopSpoolWatcher()
    if (disposed) return
    try {
      spoolWatcher = watchFs(targetSpool, () => {
        if (!disposed) void drainSpool()
      })
      spoolWatcher.on('error', () => {
        stopSpoolWatcher()
      })
    } catch {
      // Active polling & explicit drains remain active.
    }
  }

  function handlePtyChunk(pty: HiddenPtySession, chunk: string): void {
    if (disposed || activePty !== pty) return
    const seq = ++terminalDataSeq
    if (isTerminalAttached()) {
      options.onTerminalData?.(chunk, seq)
    }
    const norm = normalizePtyChunkForSignals(chunk, ptyAnsiCarry)
    ptyAnsiCarry = norm.carry

    let effectiveNormalized = norm.normalized
    let consumedPreReadyEcho = false
    if (!ptyReady && preReadyPendingEcho.length > 0) {
      if (norm.clearedScreen || now() - preReadyPendingEchoAt > PRE_READY_ECHO_TTL_MS) {
        clearPreReadyPendingEcho()
      } else if (effectiveNormalized.length > 0) {
        const stripped = stripPreReadyTerminalEcho(effectiveNormalized, preReadyPendingEcho)
        if (stripped.consumedAny) {
          effectiveNormalized = stripped.remainder
          preReadyPendingEcho = stripped.remainingPending
          if (!preReadyPendingEcho) {
            preReadyPendingEchoAt = 0
          }
          consumedPreReadyEcho = true
        }
      }
    }

    if (norm.clearedScreen) {
      ptySignalWindow = effectiveNormalized.slice(-MAX_PTY_SIGNAL_WINDOW_CHARS)
    } else if (effectiveNormalized) {
      ptySignalWindow = `${ptySignalWindow}${effectiveNormalized}`.slice(-MAX_PTY_SIGNAL_WINDOW_CHARS)
    }

    const trimmedNormalized = effectiveNormalized.trim()
    const hasVisibleOutput = trimmedNormalized.length > 0
    if (!ptyReady && hasVisibleOutput) {
      // Genuine non-echo visible CLI output has arrived; discard any stale un-echoed input.
      clearPreReadyPendingEcho()
    }
    const signals = options.adapter.detectPtySignals(ptySignalWindow)

    if (!ptyReady) {
      // Pure local echo of pre-ready writeTerminal() input must never count as visible CLI
      // output, arm output_settle, or resolve readiness.
      if (consumedPreReadyEcho && !hasVisibleOutput) {
        return
      }
      const attemptNo = currentLaunchAttempt
      if (hasVisibleOutput) {
        currentLaunchObservedVisibleOutput = true
        currentLaunchObservedOutputBytes += Buffer.byteLength(trimmedNormalized, 'utf8')
        currentLaunchObservedChunkCount += 1
      }
      if (signals.some((s) => s.type === 'ready')) {
        markPtyReady('pty_output', 'ready_signal', attemptNo)
      } else if (
        isAntigravityStartupLoadingScreen(ptySignalWindow) ||
        detectAntigravityApprovalPrompt(ptySignalWindow) !== null ||
        manualControlActive
      ) {
        // Suppress short output_settle while trailing lines indicate an intermediate loading/auth
        // screen, an active approval prompt dialog, or manual input echo during startup.
        if (readyOutputTimer) {
          clearTimeout(readyOutputTimer)
          readyOutputTimer = null
        }
      } else if (hasVisibleOutput || (readyOutputTimer !== null && chunk.length > 0)) {
        // Only arm after at least one visible normalized chunk; reset on every subsequent chunk
        // while !ptyReady so ongoing startup output or spinner redraws extend the quiet window.
        if (readyOutputTimer) {
          clearTimeout(readyOutputTimer)
          readyOutputTimer = null
        }
        readyOutputTimer = setTimeout(() => {
          readyOutputTimer = null
          if (disposed || ptyReady || activePty !== pty || attemptNo !== currentLaunchAttempt) return
          markPtyReady('pty_output', 'output_settle', attemptNo)
        }, readyAfterOutputMs)
        readyOutputTimer.unref?.()
      }
    }

    let consumedCompactionSignal = false
    for (const signal of signals) {
      if (signal.type === 'compaction_start') {
        if (activeCompactionWaiter) activeCompactionWaiter.sawProgress = true
        if (!compacting && !manualCompactionActive && manualControlActive) {
          startManualCompaction()
        }
        consumedCompactionSignal = true
      } else if (signal.type === 'compaction_succeeded') {
        if (activeCompactionWaiter || manualCompactionActive) {
          resolveCompactionOutcome({ outcome: 'succeeded' })
          consumedCompactionSignal = true
        }
      } else if (signal.type === 'compaction_cancelled') {
        if (activeCompactionWaiter || manualCompactionActive) {
          resolveCompactionOutcome({ outcome: 'cancelled' })
          consumedCompactionSignal = true
        }
      } else if (signal.type === 'compaction_failed') {
        if (activeCompactionWaiter || manualCompactionActive) {
          resolveCompactionOutcome({ outcome: 'failed', error: signal.detail || 'Compaction failed.' })
          consumedCompactionSignal = true
        }
      } else if (signal.type === 'ready') {
        // If compaction cancellation was requested and TUI returned to idle prompt, confirm cancel cleanly.
        if (compactionAbortRequested && (activeCompactionWaiter || manualCompactionActive)) {
          resolveCompactionOutcome({ outcome: 'cancelled' })
          consumedCompactionSignal = true
        }
      } else if (signal.type === 'server_restart_notice') {
        // FR-12: If the previous termination was user-initiated, suppress blaming a server restart.
        if (lastInterruptWasUserInitiated) {
          lastInterruptWasUserInitiated = false
        }
      }
    }
    if (consumedCompactionSignal) {
      ptySignalWindow = ''
    }
  }

  function handlePtyExit(pty: HiddenPtySession, info: SessionExitInfo): void {
    if (activePty !== pty) return
    activePty = null
    ptyReady = false
    ptySignalWindow = ''
    ptyAnsiCarry = ''
    clearPreReadyPendingEcho()
    clearReadyTimers()
    clearAcceptanceTimer()
    stopActiveSyncPolling()
    revokeActiveMcpBinding()

    const wasIntentional = intentionalKillInProgress || disposed
    const exitDetail =
      info.exitCode !== null && info.exitCode !== undefined
        ? `exit code ${info.exitCode}`
        : info.signal !== undefined
          ? `signal ${info.signal}`
          : 'process exited'

    const hadMcpWaiter = Boolean(activeMcpReadinessWaiter)
    if (hadMcpWaiter) {
      settleMcpReadinessWaiter(
        'exited',
        `${cliBotHarnessDisplayName(options.harnessId)} exited unexpectedly while waiting for MCP bridge readiness (${exitDetail}).`,
      )
    }

    if (readyReject) {
      const corr = resolveTurnCorrelation(
        activeTurnAttempt
          ? { turnId: activeTurnAttempt.turnId, requestId: activeTurnAttempt.requestId }
          : undefined,
      )
      const readyErrMsg = `Failed to launch ${cliBotHarnessDisplayName(options.harnessId)}: process exited before becoming ready (${exitDetail}).`
      emitLifecycleDiagnostic({
        type: 'terminal_failure',
        launchAttempt: currentLaunchAttempt,
        turnId: corr.turnId,
        requestId: corr.requestId,
        pid: pty.pid,
        resumed: currentLaunchResumed,
        conversationId,
        failureKind: 'process_exit',
        exitCode: info.exitCode ?? null,
        ...(info.signal !== undefined ? { signal: info.signal } : {}),
        reason: readyErrMsg,
      })
      failPtyReady(new CliBotLaunchError(readyErrMsg, 'process_exit', { diagnosticAlreadyEmitted: true }))
    }

    // Drain any final hook events before settling waiters.
    void drainSpool().then(async () => {
      if (disposed) return
      await syncTranscript(true)

      if (activeCompactionWaiter || manualCompactionActive) {
        if (compactionAbortRequested || abortRequested) {
          resolveCompactionOutcome({ outcome: 'cancelled' })
        } else {
          resolveCompactionOutcome({
            outcome: 'failed',
            error: `${cliBotHarnessDisplayName(options.harnessId)} exited during compaction (${exitDetail}).`,
          })
        }
      }

      if (activeTurnWaiter) {
        const waiter = activeTurnWaiter
        activeTurnWaiter = null
        clearAcceptanceTimer()
        waiter.resolve({
          aborted: abortRequested,
          error: abortRequested
            ? null
            : `${cliBotHarnessDisplayName(options.harnessId)} exited unexpectedly (${exitDetail}).`,
          failureKind: abortRequested ? 'aborted' : 'process_exit',
        })
      } else if (manualTurnActive) {
        await finishManualTurn({
          aborted: abortRequested,
          error: abortRequested
            ? null
            : `${cliBotHarnessDisplayName(options.harnessId)} exited unexpectedly (${exitDetail}).`,
        })
      } else if (!wasIntentional && !hadMcpWaiter) {
        // Genuine unexpected exit while idle: surface transparently and allow clean resume on next turn.
        manualInputBuffer = ''
        manualBracketedPasteActive = false
        pendingQueuedManualInputs = 0
        clearManualTimers()
        setManualControl(false)
        if (info.exitCode !== 0 && info.exitCode !== null && info.exitCode !== undefined) {
          emitEvent({
            type: 'notice',
            tone: 'info',
            text: `${cliBotHarnessDisplayName(options.harnessId)} process stopped (${exitDetail}). It will resume automatically on the next turn.`,
            at: now(),
          })
        }
        setStatus(currentModel ? 'idle' : 'error')
      }

      emitTerminalState(info.exitCode ?? null)
    })
  }

  async function ensureMcpAndHooksWired(
    launchSpoolPath: string,
    attemptNo: number,
  ): Promise<{ binding: BotMcpSessionBinding; spoolPath: string }> {
    // Rotate the MCP binding on every fresh process launch so restarted sessions never inherit
    // a stale resolved readiness state and dying prior processes cannot spoof readiness.
    revokeActiveMcpBinding()
    let sessionIdForCallback = ''
    const nextBinding = await options.mcpBridge.registerSession({
      botId: options.botId,
      getBotName: options.getBotName,
      homeDir: options.homeDir,
      registry: options.registry,
      getProfileIdentity: options.getProfileIdentity,
      emit: (event) => {
        options.emitToolEvent?.(event)
      },
      beforeToolCall: options.beforeToolCall,
      isAdminAccess: options.isAdminAccess,
      onToolExecuted: options.onToolExecuted,
      onLifecycleRpc: (ev) => {
        handleMcpLifecycleRpc(attemptNo, sessionIdForCallback || ev.sessionId, ev)
      },
      resolveActiveToolCallId: (toolName, args) => {
        const candidates = turnTools.filter(
          (entry) =>
            !entry.completed &&
            entry.isOpengitMcpTool &&
            entry.name === toolName &&
            !claimedMcpToolCallIds.has(entry.rowId),
        )
        if (candidates.length === 0) return undefined
        if (args !== undefined) {
          const canonicalArgs = canonicalizeToolInputForCorrelation(args)
          const exact = candidates.find((entry) => entry.canonicalArgs === canonicalArgs)
          if (exact) {
            claimedMcpToolCallIds.add(exact.rowId)
            return exact.rowId
          }
        }
        const first = candidates[0]
        claimedMcpToolCallIds.add(first.rowId)
        return first.rowId
      },
      getTurnSignal: () => activeTurnAbortController?.signal,
    })
    sessionIdForCallback = nextBinding.sessionId
    const isPreSpawnAborted = (): boolean =>
      abortRequested && (streaming || compacting || compactLaunching) && !isTerminalAttached()
    if (disposed || attemptNo !== currentLaunchAttempt) {
      nextBinding.revoke()
      throw new Error(disposed ? 'CLI bot session has been disposed.' : 'CLI bot launch superseded.')
    }
    if (isPreSpawnAborted()) {
      nextBinding.revoke()
      throw new Error(`${cliBotHarnessDisplayName(options.harnessId)} launch aborted.`)
    }
    mcpBinding = nextBinding
    lastMcpToken = nextBinding.token
    const revokeBindingIfStillActive = (): void => {
      if (mcpBinding === nextBinding) {
        mcpBinding = null
        nextBinding.revoke()
      }
    }
    const prevSpoolPath = spoolPath
    stopSpoolWatcher()
    spoolOffset = 0
    spoolRemainder = ''
    let prepared: { spoolPath: string }
    try {
      prepared = await options.adapter.prepareWorkspaceMcp({
        homeDir: options.homeDir,
        binding: nextBinding,
        spoolPath: launchSpoolPath,
      })
    } catch (err) {
      revokeBindingIfStillActive()
      throw err
    }
    if (disposed || attemptNo !== currentLaunchAttempt) {
      revokeBindingIfStillActive()
      throw new Error(disposed ? 'CLI bot session has been disposed.' : 'CLI bot launch superseded.')
    }
    if (isPreSpawnAborted()) {
      revokeBindingIfStillActive()
      throw new Error(`${cliBotHarnessDisplayName(options.harnessId)} launch aborted.`)
    }
    spoolPath = prepared.spoolPath
    startSpoolWatcher(spoolPath)
    if (prevSpoolPath && prevSpoolPath !== spoolPath) {
      await fs.rm(prevSpoolPath, { force: true }).catch(() => undefined)
      if (disposed || attemptNo !== currentLaunchAttempt) {
        stopSpoolWatcher()
        revokeBindingIfStillActive()
        throw new Error(disposed ? 'CLI bot session has been disposed.' : 'CLI bot launch superseded.')
      }
      if (isPreSpawnAborted()) {
        stopSpoolWatcher()
        revokeBindingIfStillActive()
        throw new Error(`${cliBotHarnessDisplayName(options.harnessId)} launch aborted.`)
      }
    }
    return { binding: nextBinding, spoolPath }
  }

  async function stopLivePty(opts?: { force?: boolean; userInitiated?: boolean }): Promise<void> {
    const pty = activePty
    if (!pty) return
    // Detach immediately so concurrent callers never write to a terminating PTY.
    activePty = null
    ptyReady = false
    ptySignalWindow = ''
    ptyAnsiCarry = ''
    clearPreReadyPendingEcho()
    clearReadyTimers()
    revokeActiveMcpBinding()
    if (activeMcpReadinessWaiter) {
      settleMcpReadinessWaiter(
        'exited',
        opts?.userInitiated
          ? `${cliBotHarnessDisplayName(options.harnessId)} launch was cancelled.`
          : `${cliBotHarnessDisplayName(options.harnessId)} process was stopped before MCP bridge became ready.`,
      )
    }
    if (readyReject) {
      failPtyReady(
        new Error(
          opts?.userInitiated
            ? `${cliBotHarnessDisplayName(options.harnessId)} launch was cancelled.`
            : `${cliBotHarnessDisplayName(options.harnessId)} process was stopped before becoming ready.`,
        ),
      )
    }
    intentionalKillInProgress = true
    if (opts?.userInitiated) {
      lastInterruptWasUserInitiated = true
    }
    try {
      await pty.kill({ force: opts?.force })
    } finally {
      intentionalKillInProgress = false
    }
  }

  async function handleReadinessTimeout(attemptNo: number, pty: HiddenPtySession): Promise<void> {
    if (disposed || ptyReady || attemptNo !== currentLaunchAttempt || activePty !== pty || !readyReject) {
      return
    }
    // Perform one final spool drain to avoid false timeouts if a valid hook was just spooled.
    await drainSpool()
    if (disposed || ptyReady || attemptNo !== currentLaunchAttempt || activePty !== pty || !readyReject) {
      return
    }
    const elapsedMs = currentLaunchStartedAt > 0 ? Math.max(0, now() - currentLaunchStartedAt) : readinessTimeoutMs
    const timeoutLabel = formatAcceptanceTimeoutLabel(readinessTimeoutMs)
    const msg = `${cliBotHarnessDisplayName(options.harnessId)} did not become ready within ${timeoutLabel}. The prompt was not sent.`
    const corr = resolveTurnCorrelation(
      activeTurnAttempt
        ? { turnId: activeTurnAttempt.turnId, requestId: activeTurnAttempt.requestId }
        : undefined,
    )
    const observedOutput = currentLaunchObservedVisibleOutput
    const observedOutputBytes = currentLaunchObservedOutputBytes
    const observedChunkCount = currentLaunchObservedChunkCount
    const sessionStartObserved = currentLaunchSessionStartObserved
    emitLifecycleDiagnostic({
      type: 'readiness_timeout',
      launchAttempt: attemptNo,
      turnId: corr.turnId,
      requestId: corr.requestId,
      pid: pty.isLive() ? pty.pid : null,
      resumed: currentLaunchResumed,
      conversationId,
      ...(currentLaunchReadinessSource ? { readinessSource: currentLaunchReadinessSource } : {}),
      ...(currentLaunchReadinessDetail ? { readinessDetail: currentLaunchReadinessDetail } : {}),
      sessionStartObserved,
      observedOutput,
      observedOutputBytes,
      observedChunkCount,
      timeoutMs: readinessTimeoutMs,
      elapsedMs,
      reason: msg,
    })

    const timeoutErr = new CliBotReadinessTimeoutError(msg, {
      timeoutMs: readinessTimeoutMs,
      elapsedMs,
      observedOutput,
      observedOutputBytes,
      observedChunkCount,
      sessionStartObserved,
    })

    // Capture and clear pending readiness resolver before terminating the hung PTY so
    // stopLivePty() detaches and kills cleanly without emitting a generic stop error or
    // duplicate process_exit failure, and callers wake up with no live orphaned PTY.
    const reject = readyReject
    readyResolve = null
    readyReject = null
    activeReadyPromise = null
    clearReadyTimers()
    await stopLivePty({ force: false, userInitiated: false })
    resetManualControlState({ suppressStatusUpdate: true })
    if (!disposed && !activePty?.isLive()) {
      setStatus('error')
    }
    emitTerminalState()
    reject?.(timeoutErr)
  }

  async function ensureProcessRunning(
    size?: { cols?: number; rows?: number },
    opts?: { skipRestartWait?: boolean },
  ): Promise<HiddenPtySession> {
    if (disposed) throw new Error('CLI bot session has been disposed.')
    if (size?.cols) ptyCols = Math.max(20, Math.trunc(size.cols))
    if (size?.rows) ptyRows = Math.max(8, Math.trunc(size.rows))

    while (true) {
      if (disposed) throw new Error('CLI bot session has been disposed.')
      if (!opts?.skipRestartWait && restartPromise) {
        await restartPromise
        continue
      }

      // FR-1: Never allow a live `activePty` to bypass an in-flight `launchPromise` or unresolved readiness wait.
      if (launchPromise) {
        await launchPromise
        if (disposed) throw new Error('CLI bot session has been disposed.')
        if (
          !opts?.skipRestartWait &&
          pendingConfigRestart &&
          (cliModel !== launchedModel || cliReasoningEffort !== launchedReasoningEffort) &&
          !streaming &&
          !compacting &&
          !manualControlActive
        ) {
          await restartProcessCleanly()
          continue
        }
        if (activePty?.isLive() && ptyReady) {
          if (size?.cols && size?.rows && (activePty.cols !== ptyCols || activePty.rows !== ptyRows)) {
            activePty.resize(ptyCols, ptyRows)
          }
          return activePty
        }
        continue
      }

      if (activePty?.isLive()) {
        if (!ptyReady && activeReadyPromise) {
          await activeReadyPromise
          continue
        }
        if (!ptyReady && !activeReadyPromise) {
          // Defensive guard: never spin in the while loop on a live-but-unready PTY with no readiness waiter.
          await stopLivePty({ force: false, userInitiated: false })
          continue
        }
        if (
          !opts?.skipRestartWait &&
          pendingConfigRestart &&
          !streaming &&
          !compacting &&
          !manualControlActive
        ) {
          await restartProcessCleanly()
          continue
        }
        if (activePty?.isLive() && ptyReady) {
          if (size?.cols && size?.rows && (activePty.cols !== ptyCols || activePty.rows !== ptyRows)) {
            activePty.resize(ptyCols, ptyRows)
          }
          return activePty
        }
        continue
      }

      break
    }

    launchPromise = (async () => {
      const attemptNo = ++launchAttemptSeq
      currentLaunchAttempt = attemptNo
      currentLaunchStartedAt = now()
      currentLaunchResumed = Boolean(conversationId?.trim())
      currentLaunchSessionStartObserved = false
      currentLaunchObservedVisibleOutput = false
      currentLaunchObservedOutputBytes = 0
      currentLaunchObservedChunkCount = 0
      currentLaunchReadinessSource = null
      currentLaunchReadinessDetail = null
      currentLaunchMcpInitializeObserved = false
      currentLaunchMcpToolsListObserved = false
      currentLaunchMcpTimedOut = false
      settleMcpReadinessWaiter('cancelled')
      ignoringStaleTurnDepth = 0
      ignoringStaleTranscriptTurn = false
      ptySignalWindow = ''
      ptyAnsiCarry = ''
      clearPreReadyPendingEcho()

      const launchCorr = resolveTurnCorrelation()
      emitLifecycleDiagnostic({
        type: 'launch_start',
        launchAttempt: attemptNo,
        turnId: launchCorr.turnId,
        requestId: launchCorr.requestId,
        resumed: currentLaunchResumed,
        conversationId,
      })

      const avail = await options.adapter.checkAvailability()
      const versionBlocked = avail.versionStatus === 'blocked' || Boolean(avail.blocked)
      if (!avail.available || versionBlocked || !avail.commandPath) {
        const reason =
          avail.reason ??
          avail.versionWarning ??
          `${cliBotHarnessDisplayName(options.harnessId)} is not installed or unavailable.`
        currentModel = null
        setStatus('error')
        emitLifecycleDiagnostic({
          type: 'terminal_failure',
          launchAttempt: attemptNo,
          turnId: launchCorr.turnId,
          requestId: launchCorr.requestId,
          resumed: currentLaunchResumed,
          conversationId,
          ...(avail.version !== undefined ? { cliVersion: avail.version } : {}),
          ...(avail.versionStatus !== undefined ? { cliVersionStatus: avail.versionStatus } : {}),
          ...(avail.versionWarning ? { cliVersionWarning: avail.versionWarning } : {}),
          failureKind: 'launch_failed',
          reason,
        })
        throw new CliBotLaunchError(reason, 'launch_failed', {
          diagnosticAlreadyEmitted: true,
          code: 'agent_unavailable',
        })
      }
      if (avail.versionStatus === 'untested' && avail.versionWarning) {
        log.warn('launching CLI-backed bot on untested harness version', {
          botId: options.botId,
          harnessId: options.harnessId,
          cliVersion: avail.version ?? null,
          warning: avail.versionWarning,
        })
      }
      if (path.isAbsolute(avail.commandPath) && !existsSync(avail.commandPath)) {
        const reason = `Failed to launch ${cliBotHarnessDisplayName(options.harnessId)}: executable not found at ${avail.commandPath}`
        setStatus('error')
        emitLifecycleDiagnostic({
          type: 'terminal_failure',
          launchAttempt: attemptNo,
          turnId: launchCorr.turnId,
          requestId: launchCorr.requestId,
          resumed: currentLaunchResumed,
          conversationId,
          failureKind: 'launch_failed',
          reason,
        })
        throw new CliBotLaunchError(reason, 'launch_failed', { diagnosticAlreadyEmitted: true })
      }
      currentModel = buildSyntheticCliModelInfo(options.harnessId, cliModel, true)
      await fs.mkdir(path.dirname(logFilePath), { recursive: true })
      const isPreSpawnAborted = (): boolean =>
        abortRequested && (streaming || compacting || compactLaunching) && !isTerminalAttached()
      if (disposed || attemptNo !== currentLaunchAttempt) {
        throw new Error(disposed ? 'CLI bot session has been disposed.' : 'CLI bot launch superseded.')
      }
      if (isPreSpawnAborted()) {
        throw new Error(`${cliBotHarnessDisplayName(options.harnessId)} launch aborted.`)
      }
      const launchSpoolPath = path.join(
        options.homeDir,
        '.agents',
        'plugins',
        OPENGIT_CLI_BOT_PLUGIN_NAME,
        `hooks.spool.${process.pid}.${attemptNo}.jsonl`,
      )
      const wired = await ensureMcpAndHooksWired(launchSpoolPath, attemptNo)
      const cleanupPreSpawnResources = (): void => {
        stopSpoolWatcher()
        stopTranscriptWatcher()
        if (mcpBinding === wired.binding) {
          mcpBinding = null
          wired.binding.revoke()
        }
      }

      let spec: CliBotInteractiveLaunchSpec
      let pty: HiddenPtySession
      try {
        if (disposed || attemptNo !== currentLaunchAttempt) {
          throw new Error(disposed ? 'CLI bot session has been disposed.' : 'CLI bot launch superseded.')
        }
        if (isPreSpawnAborted()) {
          throw new Error(`${cliBotHarnessDisplayName(options.harnessId)} launch aborted.`)
        }

        if (conversationId) {
          await loadPersistedSyncState(conversationId)
          if (disposed || attemptNo !== currentLaunchAttempt) {
            throw new Error(disposed ? 'CLI bot session has been disposed.' : 'CLI bot launch superseded.')
          }
          if (isPreSpawnAborted()) {
            throw new Error(`${cliBotHarnessDisplayName(options.harnessId)} launch aborted.`)
          }
          if (transcriptPath && !transcriptWatcher) {
            startTranscriptWatcher(transcriptPath)
          }
        }

        if (disposed || attemptNo !== currentLaunchAttempt) {
          throw new Error(disposed ? 'CLI bot session has been disposed.' : 'CLI bot launch superseded.')
        }
        if (isPreSpawnAborted()) {
          throw new Error(`${cliBotHarnessDisplayName(options.harnessId)} launch aborted.`)
        }

        setStatus('starting')
        spec = options.adapter.buildInteractiveLaunch({
          commandPath: avail.commandPath,
          homeDir: options.homeDir,
          conversationId,
          model: cliModel,
          reasoningEffort: cliReasoningEffort,
          logFilePath,
          spoolPath: wired.spoolPath,
          botId: options.botId,
          platform: options.platform,
        })
        if (avail.version !== undefined) spec.cliVersion = avail.version
        if (avail.versionStatus !== undefined) spec.cliVersionStatus = avail.versionStatus
        launchedModel = spec.effectiveModel
        launchedReasoningEffort = spec.effectiveReasoningEffort
        pendingConfigRestart = false
        currentLaunchResumed = spec.resumed

        const snapshot = options.adapter.buildRedactedLaunchSnapshot(spec, now())
        options.onLaunchConfig?.(snapshot)

        const activeToken = wired.binding.token
        const sanitizeOutput = (chunk: string): string => {
          if (!activeToken || !chunk.includes(activeToken)) return chunk
          return chunk.replaceAll(activeToken, '[REDACTED]')
        }

        try {
          pty = createPty({
            command: spec.command,
            args: spec.args,
            cwd: spec.cwd,
            env: spec.env,
            cols: ptyCols,
            rows: ptyRows,
            sanitizeOutput,
          })
        } catch (err) {
          const msg = `Failed to launch ${cliBotHarnessDisplayName(options.harnessId)}: ${err instanceof Error ? err.message : String(err)}`
          emitLifecycleDiagnostic({
            type: 'terminal_failure',
            launchAttempt: attemptNo,
            turnId: launchCorr.turnId,
            requestId: launchCorr.requestId,
            resumed: spec.resumed,
            conversationId: spec.conversationId,
            failureKind: 'launch_failed',
            reason: msg,
          })
          setStatus('error')
          throw new CliBotLaunchError(msg, 'launch_failed', { diagnosticAlreadyEmitted: true })
        }
      } catch (err) {
        cleanupPreSpawnResources()
        throw err
      }

      // TR-1: Assign activePty and arm readyPromise + bounded readinessTimeoutTimer
      // ONLY after createPty() succeeds.
      activePty = pty
      ptyReady = false
      const readyPromise = new Promise<void>((resolve, reject) => {
        readyResolve = resolve
        readyReject = reject
      })
      activeReadyPromise = readyPromise

      pty.onData((data) => handlePtyChunk(pty, data))
      pty.onExit((info) => handlePtyExit(pty, info))
      emitTerminalState()
      emitLifecycleDiagnostic({
        type: 'pty_live',
        launchAttempt: attemptNo,
        turnId: launchCorr.turnId,
        requestId: launchCorr.requestId,
        pid: pty.pid,
        resumed: spec.resumed,
        conversationId: spec.conversationId,
        ...(avail.version !== undefined ? { cliVersion: avail.version } : {}),
        ...(avail.versionStatus !== undefined ? { cliVersionStatus: avail.versionStatus } : {}),
        ...(avail.versionStatus === 'untested' && avail.versionWarning
          ? { cliVersionWarning: avail.versionWarning }
          : {}),
        elapsedMs: Math.max(0, now() - currentLaunchStartedAt),
      })

      if (!ptyReady && !disposed && activePty === pty && currentLaunchAttempt === attemptNo) {
        readinessTimeoutTimer = setTimeout(() => {
          readinessTimeoutTimer = null
          void handleReadinessTimeout(attemptNo, pty)
        }, readinessTimeoutMs)
        readinessTimeoutTimer.unref?.()
      }

      // Poll spool briefly during startup so SessionStart/PreInvocation hooks are picked up promptly even if fs.watch lags.
      const startupPoll = setInterval(() => {
        void drainSpool()
      }, 50)
      startupPoll.unref?.()
      try {
        await readyPromise
        await drainSpool()
      } catch (err) {
        if (!disposed && sessionStatus === 'starting' && !activePty?.isLive()) {
          setStatus(abortRequested ? (currentModel ? 'idle' : 'error') : 'error')
        }
        throw err
      } finally {
        clearInterval(startupPoll)
      }

      if (!streaming && !compacting && !manualControlActive && !disposed) {
        setStatus('idle')
      }
      return pty
    })().finally(() => {
      launchPromise = null
    })

    const launchedPty = await launchPromise
    if (
      !opts?.skipRestartWait &&
      !disposed &&
      pendingConfigRestart &&
      (cliModel !== launchedModel || cliReasoningEffort !== launchedReasoningEffort) &&
      !streaming &&
      !compacting &&
      !manualControlActive
    ) {
      await restartProcessCleanly()
      if (activePty?.isLive() && ptyReady) return activePty
    }
    return launchedPty
  }

  async function restartProcessCleanly(): Promise<void> {
    if (disposed || streaming || compacting || manualControlActive) return
    if (restartPromise) return restartPromise
    pendingConfigRestart = false
    restartPromise = (async () => {
      if (activePty?.isLive()) {
        await stopLivePty({ force: false, userInitiated: false })
      }
      if (!disposed && (isTerminalAttached() || currentModel)) {
        await ensureProcessRunning(undefined, { skipRestartWait: true }).catch((error) => {
          log.warn('CLI bot restart after config update failed', { botId: options.botId, error })
        })
      }
    })().finally(() => {
      restartPromise = null
    })
    await restartPromise
    if (
      !disposed &&
      pendingConfigRestart &&
      (cliModel !== launchedModel || cliReasoningEffort !== launchedReasoningEffort) &&
      !streaming &&
      !compacting &&
      !manualControlActive
    ) {
      await restartProcessCleanly()
    }
  }

  async function maybeApplyPendingConfigRestart(): Promise<void> {
    if (!pendingConfigRestart || disposed || streaming || compacting || manualControlActive) return
    if (activePty?.isLive()) {
      await restartProcessCleanly()
    } else {
      pendingConfigRestart = false
    }
  }

  async function runSingleInteractiveTurn(promptText: string): Promise<{
    aborted: boolean
    error: string | null
    receivedConversationId: string | null
    emittedAnyAssistantOutput: boolean
    promptNotSent?: boolean
  }> {
    const dispatchAttempt = ++dispatchAttemptSeq
    const baseCorr = resolveTurnCorrelation()
    const turnId = baseCorr.turnId ?? `cli-turn-${dispatchAttempt}`
    const requestId = baseCorr.requestId ?? `cli-req-${dispatchAttempt}`

    let pty: HiddenPtySession
    pendingTurnCorrelation = { turnId, requestId }
    try {
      try {
        pty = await ensureProcessRunning()
      } catch (err) {
        if (disposed || abortRequested) {
          emitLifecycleDiagnostic({
            type: 'terminal_failure',
            launchAttempt: currentLaunchAttempt,
            turnId,
            requestId,
            dispatchAttempt,
            conversationId,
            failureKind: disposed ? 'disposed' : 'aborted',
            reason: disposed ? 'Session disposed during launch.' : 'Turn aborted during launch.',
          })
          return {
            aborted: true,
            error: null,
            receivedConversationId: conversationId,
            emittedAnyAssistantOutput: false,
            promptNotSent: true,
          }
        }
        const msg = err instanceof Error ? err.message : String(err)
        if (err instanceof CliBotReadinessTimeoutError) {
          emitLifecycleDiagnostic({
            type: 'terminal_failure',
            launchAttempt: currentLaunchAttempt,
            turnId,
            requestId,
            dispatchAttempt,
            resumed: currentLaunchResumed,
            conversationId,
            failureKind: 'readiness_timeout',
            sessionStartObserved: err.sessionStartObserved,
            observedOutput: err.observedOutput,
            observedOutputBytes: err.observedOutputBytes,
            observedChunkCount: err.observedChunkCount,
            timeoutMs: err.timeoutMs,
            elapsedMs: err.elapsedMs,
            reason: msg,
          })
        } else if (!(err instanceof CliBotLaunchError && err.diagnosticAlreadyEmitted)) {
          emitLifecycleDiagnostic({
            type: 'terminal_failure',
            launchAttempt: currentLaunchAttempt,
            turnId,
            requestId,
            dispatchAttempt,
            conversationId,
            failureKind: err instanceof CliBotLaunchError ? err.failureKind : 'launch_failed',
            reason: msg,
          })
        }
        emitEvent({ type: 'message_end', error: msg, at: now() })
        return {
          aborted: false,
          error: msg,
          receivedConversationId: conversationId,
          emittedAnyAssistantOutput: false,
          promptNotSent: true,
        }
      }

      if (disposed || abortRequested) {
        emitLifecycleDiagnostic({
          type: 'terminal_failure',
          launchAttempt: currentLaunchAttempt,
          turnId,
          requestId,
          dispatchAttempt,
          pid: pty.isLive() ? pty.pid : null,
          conversationId,
          failureKind: disposed ? 'disposed' : 'aborted',
          reason: disposed ? 'Session disposed before prompt write.' : 'Turn aborted before prompt write.',
        })
        return {
          aborted: true,
          error: null,
          receivedConversationId: conversationId,
          emittedAnyAssistantOutput: false,
          promptNotSent: true,
        }
      }

      // Gate automated prompt dispatch on current-launch MCP readiness (started at launch_start
      // in parallel with PTY startup), degrading gracefully on timeout.
      const mcpWait = await waitForMcpReadiness(pty, currentLaunchAttempt, {
        turnId,
        requestId,
        dispatchAttempt,
      })
      if (mcpWait.outcome === 'manual') {
        emitLifecycleDiagnostic({
          type: 'terminal_failure',
          launchAttempt: currentLaunchAttempt,
          turnId,
          requestId,
          dispatchAttempt,
          pid: pty.isLive() ? pty.pid : null,
          conversationId,
          failureKind: 'aborted',
          reason: mcpWait.reason || 'Automated prompt cancelled by manual terminal input before dispatch.',
        })
        return {
          aborted: true,
          error: null,
          receivedConversationId: conversationId,
          emittedAnyAssistantOutput: false,
          promptNotSent: true,
        }
      }
      if (mcpWait.outcome === 'cancelled' || disposed || abortRequested) {
        emitLifecycleDiagnostic({
          type: 'terminal_failure',
          launchAttempt: currentLaunchAttempt,
          turnId,
          requestId,
          dispatchAttempt,
          pid: pty.isLive() ? pty.pid : null,
          conversationId,
          failureKind: disposed ? 'disposed' : 'aborted',
          reason: disposed
            ? 'Session disposed while waiting for MCP bridge readiness.'
            : 'Turn aborted while waiting for MCP bridge readiness.',
        })
        return {
          aborted: true,
          error: null,
          receivedConversationId: conversationId,
          emittedAnyAssistantOutput: false,
          promptNotSent: true,
        }
      }
      if (mcpWait.outcome === 'exited') {
        const msg =
          mcpWait.reason ||
          `${cliBotHarnessDisplayName(options.harnessId)} exited while waiting for MCP bridge readiness.`
        emitLifecycleDiagnostic({
          type: 'terminal_failure',
          launchAttempt: currentLaunchAttempt,
          turnId,
          requestId,
          dispatchAttempt,
          pid: pty.isLive() ? pty.pid : null,
          conversationId,
          failureKind: 'process_exit',
          reason: msg,
        })
        emitEvent({ type: 'message_end', error: msg, at: now() })
        return {
          aborted: false,
          error: msg,
          receivedConversationId: conversationId,
          emittedAnyAssistantOutput: false,
          promptNotSent: true,
        }
      }
    } finally {
      pendingTurnCorrelation = null
    }

    // Flush any pre-existing spool/transcript entries before creating this turn attempt so
    // late events from prior attempts cannot satisfy acceptance for this prompt.
    await drainSpool()
    if (transcriptPath) {
      await syncTranscript(false)
    }

    if (disposed || abortRequested) {
      emitLifecycleDiagnostic({
        type: 'terminal_failure',
        launchAttempt: currentLaunchAttempt,
        turnId,
        requestId,
        dispatchAttempt,
        pid: pty.isLive() ? pty.pid : null,
        conversationId,
        failureKind: disposed ? 'disposed' : 'aborted',
        reason: disposed ? 'Session disposed before prompt write.' : 'Turn aborted before prompt write.',
      })
      return {
        aborted: true,
        error: null,
        receivedConversationId: conversationId,
        emittedAnyAssistantOutput: false,
        promptNotSent: true,
      }
    }

    if (activePty !== pty || !pty.isLive() || !ptyReady) {
      const msg = `${cliBotHarnessDisplayName(options.harnessId)} terminal is no longer running.`
      emitLifecycleDiagnostic({
        type: 'terminal_failure',
        launchAttempt: currentLaunchAttempt,
        turnId,
        requestId,
        dispatchAttempt,
        pid: pty.isLive() ? pty.pid : null,
        conversationId,
        failureKind: 'write_failed',
        reason: msg,
      })
      emitEvent({ type: 'message_end', error: msg, at: now() })
      return {
        aborted: false,
        error: msg,
        receivedConversationId: conversationId,
        emittedAnyAssistantOutput: false,
        promptNotSent: true,
      }
    }

    // Final guard immediately before writePrompt: never write automated prompt bytes if
    // manual terminal control/intervention took ownership during MCP wait or pre-write flush.
    if (manualControlActive || manualInterventionActive || manualTurnActive || manualCompactionActive) {
      emitLifecycleDiagnostic({
        type: 'terminal_failure',
        launchAttempt: currentLaunchAttempt,
        turnId,
        requestId,
        dispatchAttempt,
        pid: pty.isLive() ? pty.pid : null,
        conversationId,
        failureKind: 'aborted',
        reason: 'Automated prompt skipped because manual terminal control became active before dispatch.',
      })
      return {
        aborted: true,
        error: null,
        receivedConversationId: conversationId,
        emittedAnyAssistantOutput: false,
        promptNotSent: true,
      }
    }

    resetPerTurnTracking()
    suppressNextUserInputCount++
    setStatus('working')
    startActiveSyncPolling()

    const { normalized: formattedPrompt } = formatPtyPromptPayload(promptText)
    const attempt: ActiveTurnAttempt = {
      dispatchAttempt,
      launchAttempt: currentLaunchAttempt,
      turnId,
      requestId,
      promptNormalized: normalizePromptForMatch(formattedPrompt),
      promptBytes: Buffer.byteLength(promptText, 'utf8'),
      startedAt: now(),
      writeCompletedAt: null,
      accepted: false,
      acceptanceSignal: null,
      acceptanceDetail: null,
      acceptedAt: null,
      acceptanceTimer: null,
      baselineTranscriptPath: transcriptPath,
      baselineByteOffset: transcriptByteOffset,
      baselineLineCount: transcriptLineCount,
    }
    activeTurnAttempt = attempt

    const turnDone = new Promise<{
      aborted: boolean
      error: string | null
      fallbackText?: string
      failureKind?: CliBotLifecycleFailureKind
    }>((resolve) => {
      activeTurnWaiter = { resolve }
    })

    let written = false
    let writeErrorMsg: string | null = null
    try {
      written = await pty.writePrompt(promptText, { submitDelayMs })
    } catch (err) {
      written = false
      writeErrorMsg = err instanceof Error ? err.message : String(err)
    }
    attempt.writeCompletedAt = now()

    emitLifecycleDiagnostic({
      type: 'prompt_write',
      launchAttempt: attempt.launchAttempt,
      turnId: attempt.turnId,
      requestId: attempt.requestId,
      dispatchAttempt: attempt.dispatchAttempt,
      pid: pty.isLive() ? pty.pid : null,
      conversationId,
      ...(currentLaunchReadinessSource ? { readinessSource: currentLaunchReadinessSource } : {}),
      ...(currentLaunchReadinessDetail ? { readinessDetail: currentLaunchReadinessDetail } : {}),
      sessionStartObserved: currentLaunchSessionStartObserved,
      written,
      promptBytes: attempt.promptBytes,
      elapsedMs: Math.max(0, attempt.writeCompletedAt - attempt.startedAt),
      ...(writeErrorMsg ? { reason: writeErrorMsg } : {}),
    })

    if (!written) {
      clearActiveTurnAttempt()
      activeTurnWaiter = null
      suppressNextUserInputCount = 0
      stopActiveSyncPolling()
      const msg = writeErrorMsg || `${cliBotHarnessDisplayName(options.harnessId)} terminal is no longer running.`
      emitLifecycleDiagnostic({
        type: 'terminal_failure',
        launchAttempt: attempt.launchAttempt,
        turnId: attempt.turnId,
        requestId: attempt.requestId,
        dispatchAttempt: attempt.dispatchAttempt,
        pid: pty.isLive() ? pty.pid : null,
        conversationId,
        failureKind: disposed ? 'disposed' : abortRequested ? 'aborted' : 'write_failed',
        reason: msg,
      })
      if (!abortRequested && !disposed) {
        emitEvent({ type: 'message_end', error: msg, at: now() })
      }
      return {
        aborted: abortRequested || disposed,
        error: abortRequested || disposed ? null : msg,
        receivedConversationId: conversationId,
        emittedAnyAssistantOutput: false,
        promptNotSent: true,
      }
    }

    // FR-3: Observe a bounded prompt-acceptance window after a successful write.
    // Never resend automatically on timeout; resolve with a clear error instead.
    if (
      activeTurnAttempt === attempt &&
      !attempt.accepted &&
      activeTurnWaiter &&
      !disposed &&
      !abortRequested
    ) {
      attempt.acceptanceTimer = setTimeout(() => {
        attempt.acceptanceTimer = null
        void (async () => {
          if (disposed || abortRequested || activeTurnAttempt !== attempt || attempt.accepted || !activeTurnWaiter) {
            return
          }
          await drainSpool()
          if (transcriptPath && !disposed && activeTurnAttempt === attempt && !attempt.accepted) {
            await syncTranscript(false)
          }
          if (disposed || abortRequested || activeTurnAttempt !== attempt || attempt.accepted || !activeTurnWaiter) {
            return
          }
          const elapsedMs = Math.max(0, now() - (attempt.writeCompletedAt ?? attempt.startedAt))
          const timeoutLabel = formatAcceptanceTimeoutLabel(promptAcceptanceTimeoutMs)
          const msg = `${cliBotHarnessDisplayName(options.harnessId)} did not accept the prompt within ${timeoutLabel}. The prompt was not resent automatically.`
          emitLifecycleDiagnostic({
            type: 'acceptance_timeout',
            launchAttempt: attempt.launchAttempt,
            turnId: attempt.turnId,
            requestId: attempt.requestId,
            dispatchAttempt: attempt.dispatchAttempt,
            pid: activePty?.isLive() ? activePty.pid : null,
            conversationId,
            ...(currentLaunchReadinessSource ? { readinessSource: currentLaunchReadinessSource } : {}),
            ...(currentLaunchReadinessDetail ? { readinessDetail: currentLaunchReadinessDetail } : {}),
            sessionStartObserved: currentLaunchSessionStartObserved,
            timeoutMs: promptAcceptanceTimeoutMs,
            elapsedMs,
            reason: msg,
          })
          const waiter = activeTurnWaiter
          activeTurnWaiter = null
          waiter.resolve({
            aborted: false,
            error: msg,
            failureKind: 'acceptance_timeout',
          })
        })()
      }, promptAcceptanceTimeoutMs)
      attempt.acceptanceTimer.unref?.()
    }

    const result = await turnDone
    clearActiveTurnAttempt()
    stopActiveSyncPolling()
    await drainSpool()
    await syncTranscript(true)
    suppressNextUserInputCount = 0

    if (!result.aborted && !currentTurnEmittedAssistant && result.fallbackText?.trim()) {
      currentTurnEmittedAssistant = true
      currentTurnOpenAssistantMessage = true
      emitEvent({ type: 'text', delta: result.fallbackText.trim(), at: now() })
    }

    finalizePostToolUsePendingTools()
    closeDanglingTools(result.aborted ? 'Stopped.' : result.error ?? 'Interrupted.')

    if (result.error || result.aborted || abortRequested || disposed) {
      const failureKind: CliBotLifecycleFailureKind =
        result.failureKind ??
        (disposed ? 'disposed' : result.aborted || abortRequested ? 'aborted' : 'turn_error')
      emitLifecycleDiagnostic({
        type: 'terminal_failure',
        launchAttempt: attempt.launchAttempt,
        turnId: attempt.turnId,
        requestId: attempt.requestId,
        dispatchAttempt: attempt.dispatchAttempt,
        pid: activePty?.isLive() ? activePty.pid : null,
        conversationId,
        failureKind,
        elapsedMs: Math.max(0, now() - attempt.startedAt),
        ...(result.error ? { reason: result.error } : {}),
      })
    }

    if (!result.aborted) {
      closeOpenAssistantMessage(now(), result.error ?? undefined)
    }

    return {
      aborted: result.aborted || abortRequested || disposed,
      error: result.error,
      receivedConversationId: conversationId,
      emittedAnyAssistantOutput: currentTurnEmittedAssistant || currentTurnEmittedThinking,
    }
  }

  async function runNativeCompaction(): Promise<BotCompactionResult> {
    if (disposed) throw new Error('CLI bot session has been disposed.')
    if (streaming || compacting || compactLaunching || manualControlActive) {
      throw new Error('Wait for the current turn or manual session activity to finish before compacting.')
    }

    const preCompactTokens = options.getLocalContextStats?.().estimatedTokens ?? 0
    abortRequested = false
    compactionAbortRequested = false
    compactLaunching = true
    let pty: HiddenPtySession
    try {
      pty = await ensureProcessRunning()
    } catch (err) {
      if (!disposed && sessionStatus === 'starting' && !activePty?.isLive()) {
        setStatus(abortRequested || compactionAbortRequested ? (currentModel ? 'idle' : 'error') : 'error')
      }
      if (abortRequested || compactionAbortRequested) {
        throw new Error('Compaction cancelled.')
      }
      throw err
    } finally {
      compactLaunching = false
    }
    if (disposed) throw new Error('CLI bot session has been disposed.')
    if (abortRequested || compactionAbortRequested) {
      throw new Error('Compaction cancelled.')
    }
    if (streaming || compacting || manualControlActive) {
      throw new Error('Wait for the current turn or manual session activity to finish before compacting.')
    }
    if (activePty !== pty || !pty.isLive() || !ptyReady) {
      throw new Error(`${cliBotHarnessDisplayName(options.harnessId)} terminal is no longer ready for compaction.`)
    }

    ptySignalWindow = ''
    compacting = true
    compactionAbortRequested = false
    compactionManualIntervention = false
    setStatus('compacting')
    emitEvent({
      type: 'notice',
      tone: 'info',
      text: COMPACTION_START_NOTICE_TEXT,
      transient: true,
      at: now(),
    })
    startActiveSyncPolling()

    const outcomePromise = new Promise<{
      outcome: 'succeeded' | 'failed' | 'cancelled'
      summary?: string
      error?: string
    }>((resolve) => {
      const timer = setTimeout(() => {
        if (activeCompactionWaiter) {
          activeCompactionWaiter = null
          resolve({ outcome: 'failed', error: 'Compaction timed out waiting for Antigravity CLI.' })
        }
      }, compactionTimeoutMs)
      timer.unref?.()
      activeCompactionWaiter = { resolve, timer, sawProgress: false }
    })

    try {
      const sent = await pty.writePrompt('/compact', { submitDelayMs })
      if (!sent) {
        resolveCompactionOutcome({
          outcome: 'failed',
          error: `${cliBotHarnessDisplayName(options.harnessId)} terminal exited before /compact could be sent.`,
        })
      }
      const res = await outcomePromise
      await drainSpool()
      await syncTranscript(true)

      if (res.outcome === 'succeeded') {
        const noticeText = 'Conversation compacted.'
        emitEvent({ type: 'notice', tone: 'info', text: noticeText, at: now() })
        return { summary: res.summary ?? noticeText, tokensBefore: preCompactTokens }
      }
      if (res.outcome === 'cancelled') {
        emitEvent({ type: 'notice', tone: 'info', text: 'Compaction cancelled.', at: now() })
        throw new Error('Compaction cancelled.')
      }
      const detail = res.error?.trim() || 'Compaction failed.'
      const noticeText = /^compaction failed\b/i.test(detail) ? detail : `Compaction failed: ${detail}`
      emitEvent({ type: 'notice', tone: 'error', text: noticeText, at: now() })
      throw new Error(detail)
    } finally {
      if (activeCompactionWaiter) {
        clearTimeout(activeCompactionWaiter.timer)
        activeCompactionWaiter = null
      }
      compacting = false
      compactionAbortRequested = false
      stopActiveSyncPolling()
      if (compactionManualIntervention) {
        compactionManualIntervention = false
        if (!manualTurnActive && !manualCompactionActive && !streaming && manualInputBuffer.length === 0 && !manualBracketedPasteActive) {
          setManualControl(false)
        }
      }
      if (!disposed) {
        if (!manualControlActive) {
          setStatus(activePty?.isLive() || currentModel ? 'idle' : 'error')
        }
        await maybeApplyPendingConfigRestart()
      }
    }
  }

  function handleManualInput(data: string, mode: 'idle' | 'active-turn'): void {
    if (mode === 'idle') {
      clearManualTimers()
    }
    setManualControl(true)

    for (let i = 0; i < data.length; i++) {
      const ch = data[i]
      if (ch === '\x1b') {
        const next = data[i + 1]
        if (!next) {
          manualInputBuffer = ''
          manualBracketedPasteActive = false
          if (mode === 'idle') {
            if (!manualTurnActive && !manualCompactionActive) {
              manualIdleCancelTimer = setTimeout(() => {
                manualIdleCancelTimer = null
                if (!manualTurnActive && !manualCompactionActive && !streaming && !compacting && !manualInputBuffer && !manualBracketedPasteActive) {
                  setManualControl(false)
                }
              }, 120)
              manualIdleCancelTimer.unref?.()
            }
          }
        } else if (next === '[') {
          // Parse CSI escape sequence, tracking bracketed-paste start (`\x1b[200~`) and end (`\x1b[201~`).
          let j = i + 2
          while (j < data.length && !(data.charCodeAt(j) >= 0x40 && data.charCodeAt(j) <= 0x7e)) {
            j++
          }
          const seqText = data.slice(i, j + 1)
          if (seqText === '\x1b[200~') {
            manualBracketedPasteActive = true
          } else if (seqText === '\x1b[201~') {
            manualBracketedPasteActive = false
          }
          i = j
        }
        continue
      }
      if (ch === '\x03') {
        // Ctrl-C clears typed line.
        manualInputBuffer = ''
        manualBracketedPasteActive = false
        if (mode === 'idle' && !manualTurnActive && !manualCompactionActive) {
          manualIdleCancelTimer = setTimeout(() => {
            manualIdleCancelTimer = null
            if (!manualTurnActive && !manualCompactionActive && !streaming && !compacting && !manualInputBuffer && !manualBracketedPasteActive) {
              setManualControl(false)
            }
          }, 120)
          manualIdleCancelTimer.unref?.()
        }
        continue
      }
      if (ch === '\x15') {
        // Ctrl-U clears current line.
        manualInputBuffer = ''
        continue
      }
      if (ch === '\x7f' || ch === '\b') {
        manualInputBuffer = manualInputBuffer.slice(0, -1)
        continue
      }
      if (ch === '\r' || ch === '\n') {
        if (manualBracketedPasteActive) {
          // Inside bracketed paste, newlines are part of the pasted multiline text, not submission.
          manualInputBuffer += '\n'
          continue
        }
        const submitted = manualInputBuffer.trim()
        manualInputBuffer = ''
        if (mode === 'active-turn') {
          if (submitted) {
            pendingQueuedManualInputs++
          }
          continue
        }
        if (!submitted) {
          if (!manualTurnActive && !manualCompactionActive) {
            manualIdleCancelTimer = setTimeout(() => {
              manualIdleCancelTimer = null
              if (!manualTurnActive && !manualCompactionActive && !streaming && !compacting && !manualInputBuffer && !manualBracketedPasteActive) {
                setManualControl(false)
              }
            }, 150)
            manualIdleCancelTimer.unref?.()
          }
          continue
        }
        if (/^\/compact(?:\s|$)/i.test(submitted)) {
          startManualCompaction()
          continue
        }
        if (submitted.startsWith('/')) {
          // Local slash command (e.g. /help, /status, /model) may not trigger PreInvocation/Stop hooks;
          // settle manual control cleanly if no turn or compaction starts within `slashCommandSettleMs`.
          manualSlashSettleTimer = setTimeout(() => {
            manualSlashSettleTimer = null
            if (!manualTurnActive && !manualCompactionActive && !streaming && !compacting && !manualInputBuffer && !manualBracketedPasteActive) {
              setManualControl(false)
            }
          }, slashCommandSettleMs)
          manualSlashSettleTimer.unref?.()
          continue
        }
        // Regular manual prompt: mark manual turn active and reconcile via hooks + transcript.
        abortRequested = false
        lastAbortWasManualTerminalCancel = false
        resetPerTurnTracking()
        manualTurnActive = true
        setStatus('manual')
        startActiveSyncPolling()
        continue
      }
      if (ch >= ' ') {
        manualInputBuffer += ch
      }
    }
  }

  return {
    isCliBackend: true,
    harnessId: options.harnessId,
    get cliSessionStatus(): CliBotSessionStatus {
      return sessionStatus
    },
    get conversationId(): string | null {
      return conversationId
    },
    get logFilePath(): string {
      return logFilePath
    },
    get pid(): number | null {
      return activePty?.isLive() ? activePty.pid : null
    },
    get isLiveProcess(): boolean {
      return Boolean(activePty?.isLive())
    },
    get manualControlActive(): boolean {
      return manualControlActive
    },
    get terminalAttached(): boolean {
      return isTerminalAttached()
    },
    get lastAbortWasManualTerminalCancel(): boolean {
      return lastAbortWasManualTerminalCancel
    },
    get canResumeOnIdle(): boolean {
      if (isTerminalAttached() || manualControlActive) return false
      return Boolean(conversationId) || !hasCompletedUnresumableTurn
    },
    isMcpBridgeManagedToolCall(toolCallId: string): boolean {
      return mcpBridgeManagedStepIds.has(toolCallId)
    },
    get model(): AgentModelInfo | null {
      return currentModel
    },
    get reasoningEffort(): AiReasoningEffort | undefined {
      return undefined
    },
    get isStreaming(): boolean {
      return streaming || manualTurnActive
    },
    get isCompacting(): boolean {
      return compacting
    },
    get sessionFile(): string | undefined {
      return undefined
    },
    getContextStats(): AgentSessionContextStats {
      if (options.getLocalContextStats) {
        return options.getLocalContextStats()
      }
      return {
        estimatedTokens: 0,
        estimatedTokensUnknown: Boolean(conversationId),
        alreadyCompacted: false,
        hasHistory: Boolean(conversationId),
      }
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    async prepareAttachments(_attachments: AgentAttachment[]): Promise<PreparedAttachments> {
      // CLI-backed bots never base64-inline media; attachments are referenced via accessible file paths in `<attachments-manifest>`.
      return { text: '', images: [], shown: [] }
    },
    async prompt(message: string): Promise<void> {
      if (disposed) throw new Error('CLI bot session has been disposed.')
      if (streaming || manualTurnActive) {
        throw new Error('CLI bot session is already running a turn.')
      }
      if (compacting) {
        throw new Error('CLI bot session is currently compacting.')
      }
      if (manualControlActive) {
        throw new Error('Manual terminal control is active for this CLI bot.')
      }

      streaming = true
      abortRequested = false
      lastAbortWasManualTerminalCancel = false
      manualInterventionActive = false
      activeTurnAbortController = new AbortController()
      let aborted = false
      let finalError: string | null = null

      try {
        let nextPrompt = message
        // Bounded loop for direct response-obligation reminders via `beforeSettle` (FR-10),
        // sent on the SAME persistent interactive process!
        for (let attempt = 0; attempt < 8; attempt++) {
          const turnRes = await runSingleInteractiveTurn(nextPrompt)
          if (turnRes.aborted || abortRequested || disposed) {
            aborted = true
            await options.beforeSettle?.({ outcome: 'aborted' })
            break
          }
          if (!turnRes.promptNotSent) {
            if (!turnRes.receivedConversationId && !conversationId) {
              hasCompletedUnresumableTurn = true
            } else {
              hasCompletedUnresumableTurn = false
            }
          }
          if (turnRes.error) {
            finalError = turnRes.error
            await options.beforeSettle?.({ outcome: 'error' })
            break
          }
          if (manualInterventionActive) {
            // FR-6: After manual intervention during an active turn, do not fire automated
            // beforeSettle obligation reminder loops over the user-steered turn.
            await options.beforeSettle?.({ outcome: 'aborted' })
            break
          }
          const settleDecision = await options.beforeSettle?.({ outcome: 'completed' })
          if (settleDecision?.continueMessage?.trim()) {
            nextPrompt = settleDecision.continueMessage.trim()
            continue
          }
          break
        }
      } finally {
        streaming = false
        activeTurnAbortController = null
        const hadManualIntervention = manualInterventionActive
        manualInterventionActive = false
        lastAbortWasManualTerminalCancel = aborted && !abortRequested && hadManualIntervention
        if (abortRequested && !manualTurnActive && !manualCompactionActive) {
          if (
            manualControlActive ||
            manualInputBuffer.length > 0 ||
            manualBracketedPasteActive ||
            pendingQueuedManualInputs > 0
          ) {
            manualInputBuffer = ''
            manualBracketedPasteActive = false
            pendingQueuedManualInputs = 0
            clearManualTimers()
            setManualControl(false)
          }
        } else if (hadManualIntervention) {
          const hasRemainingManualInput =
            manualInputBuffer.length > 0 ||
            manualBracketedPasteActive ||
            pendingQueuedManualInputs > 0 ||
            manualTurnActive ||
            manualCompactionActive ||
            Boolean(manualSlashSettleTimer)
          if (!hasRemainingManualInput) {
            clearManualTimers()
            setManualControl(false)
          } else if (
            pendingQueuedManualInputs > 0 &&
            manualInputBuffer.length === 0 &&
            !manualBracketedPasteActive &&
            !manualTurnActive &&
            !manualCompactionActive
          ) {
            setStatus('manual')
            manualSlashSettleTimer = setTimeout(() => {
              manualSlashSettleTimer = null
              pendingQueuedManualInputs = 0
              if (
                !manualTurnActive &&
                !manualCompactionActive &&
                !streaming &&
                !compacting &&
                !manualInputBuffer &&
                !manualBracketedPasteActive
              ) {
                setManualControl(false)
              }
            }, slashCommandSettleMs)
            manualSlashSettleTimer.unref?.()
          } else if (!manualTurnActive && !manualCompactionActive) {
            setStatus('manual')
          }
        }
        if (!disposed) {
          if (!manualControlActive) {
            setStatus(finalError && !activePty?.isLive() ? 'error' : 'idle')
          }
          emitEvent({ type: 'settled', aborted, at: now() })
          await maybeApplyPendingConfigRestart()
        }
      }
    },
    async compact(): Promise<BotCompactionResult> {
      return runNativeCompaction()
    },
    async steer(): Promise<void> {
      throw new Error(
        'Mid-turn steering is not supported for CLI-backed bots; inbound messages remain queued for the next turn.',
      )
    },
    async abort(): Promise<void> {
      abortRequested = true
      lastAbortWasManualTerminalCancel = false
      if (compacting || manualCompactionActive) {
        compactionAbortRequested = true
      }
      activeTurnAbortController?.abort()
      clearAcceptanceTimer()

      if (!ptyReady && (readyReject || launchPromise)) {
        failPtyReady(new Error(`${cliBotHarnessDisplayName(options.harnessId)} launch aborted.`))
        if (activePty?.isLive()) {
          await stopLivePty({ force: false, userInitiated: true })
        }
        resetManualControlState({ suppressStatusUpdate: true })
        if (!disposed && !activePty?.isLive()) {
          setStatus(currentModel ? 'idle' : 'error')
        }
        emitTerminalState()
        if (activeCompactionWaiter || manualCompactionActive) {
          resolveCompactionOutcome({ outcome: 'cancelled' })
        }
        if (activeTurnWaiter) {
          const waiter = activeTurnWaiter
          activeTurnWaiter = null
          clearActiveTurnAttempt()
          waiter.resolve({ aborted: true, error: null, failureKind: 'aborted' })
        }
        return
      }

      if (
        activeMcpReadinessWaiter ||
        (streaming &&
          !activeTurnAttempt &&
          !activeTurnWaiter &&
          !activeCompactionWaiter &&
          !manualTurnActive &&
          !manualCompactionActive &&
          !compacting)
      ) {
        if (activeMcpReadinessWaiter) {
          settleMcpReadinessWaiter('cancelled')
        }
        if (
          !activeTurnWaiter &&
          !activeCompactionWaiter &&
          !manualTurnActive &&
          !manualCompactionActive &&
          !compacting
        ) {
          const hadManualDraft =
            manualControlActive ||
            manualInterventionActive ||
            manualInputBuffer.length > 0 ||
            manualBracketedPasteActive ||
            pendingQueuedManualInputs > 0
          if (hadManualDraft) {
            if ((manualInputBuffer.length > 0 || manualBracketedPasteActive) && activePty?.isLive()) {
              activePty.write('\x1b')
            }
            manualInputBuffer = ''
            manualBracketedPasteActive = false
            pendingQueuedManualInputs = 0
            manualInterventionActive = false
            clearManualTimers()
            setManualControl(false)
          }
          return
        }
      }

      const pty = activePty
      if (!pty || !pty.isLive()) {
        if (activeCompactionWaiter || manualCompactionActive) {
          resolveCompactionOutcome({ outcome: 'cancelled' })
        }
        if (activeTurnWaiter) {
          const waiter = activeTurnWaiter
          activeTurnWaiter = null
          clearActiveTurnAttempt()
          waiter.resolve({ aborted: true, error: null, failureKind: 'aborted' })
        }
        manualInputBuffer = ''
        manualBracketedPasteActive = false
        pendingQueuedManualInputs = 0
        clearManualTimers()
        if (manualControlActive && !manualTurnActive && !manualCompactionActive) {
          setManualControl(false)
        }
        return
      }

      const wasRunningSomething = streaming || compacting || manualTurnActive || manualCompactionActive
      if (!wasRunningSomething) {
        if (manualControlActive || manualInputBuffer.length > 0 || manualBracketedPasteActive || pendingQueuedManualInputs > 0) {
          pty.write('\x1b')
          manualInputBuffer = ''
          manualBracketedPasteActive = false
          pendingQueuedManualInputs = 0
          clearManualTimers()
          setManualControl(false)
        }
        return
      }

      // FR-12: Prefer Antigravity's interactive cancellation (`Esc`) so the persistent process stays coherent.
      pty.write('\x1b')

      const settledInGrace = await new Promise<boolean>((resolve) => {
        const deadline = Date.now() + cancelGraceMs
        const check = setInterval(() => {
          void drainSpool()
          if (
            disposed ||
            !pty.isLive() ||
            (!activeTurnWaiter && !activeCompactionWaiter && !manualTurnActive && !manualCompactionActive)
          ) {
            clearInterval(check)
            resolve(true)
            return
          }
          if (Date.now() >= deadline) {
            clearInterval(check)
            resolve(false)
          }
        }, 40)
        check.unref?.()
      })

      if (!settledInGrace && !disposed && pty.isLive()) {
        // Fallback: force-terminate the hung process and record user-initiated interrupt so
        // the next resumed turn does not blame a server restart (FR-12).
        await stopLivePty({ force: false, userInitiated: true })
        if (activeCompactionWaiter || manualCompactionActive) {
          resolveCompactionOutcome({ outcome: 'cancelled' })
        }
        if (activeTurnWaiter) {
          const waiter = activeTurnWaiter
          activeTurnWaiter = null
          clearActiveTurnAttempt()
          waiter.resolve({ aborted: true, error: null, failureKind: 'aborted' })
        } else if (manualTurnActive) {
          await finishManualTurn({ aborted: true, error: null })
        }
      }
    },
    async setModel(): Promise<AgentModelInfo> {
      throw new Error('Pi model switching is not supported for CLI-backed bots. Update the bot CLI model instead.')
    },
    async syncModel(): Promise<void> {
      const avail = await options.adapter.checkAvailability()
      const launchable = avail.available && avail.versionStatus !== 'blocked' && !avail.blocked
      currentModel = buildSyntheticCliModelInfo(options.harnessId, cliModel, launchable)
      if (!streaming && !compacting && !manualControlActive && !disposed) {
        setStatus(launchable ? 'idle' : 'error')
      }
    },
    setContextFiles(): void {
      // Antigravity reads `<botHome>/AGENTS.md` automatically on each turn from `cwd = homeDir`.
    },
    updateCliConfig(next: { model?: string | null; reasoningEffort?: string | null }): void {
      const nextModel = next.model !== undefined ? (next.model?.trim() || null) : cliModel
      const nextEffort = next.reasoningEffort !== undefined ? (next.reasoningEffort?.trim() || null) : cliReasoningEffort
      const changed = nextModel !== cliModel || nextEffort !== cliReasoningEffort
      cliModel = nextModel
      cliReasoningEffort = nextEffort
      if (currentModel) {
        currentModel = buildSyntheticCliModelInfo(options.harnessId, cliModel, true)
      }
      if (changed && (activePty?.isLive() || launchPromise || restartPromise)) {
        const differsFromLaunched =
          Boolean(launchPromise || restartPromise) ||
          cliModel !== launchedModel ||
          cliReasoningEffort !== launchedReasoningEffort
        if (differsFromLaunched) {
          pendingConfigRestart = true
          // FR-13: Restart/resume cleanly when idle; never change flags mid-turn.
          if (!streaming && !compacting && !manualControlActive && !launchPromise && !restartPromise) {
            void restartProcessCleanly()
          }
        }
      }
    },
    requestConfigRestart(): void {
      if (disposed) return
      if (activePty?.isLive() || launchPromise || restartPromise) {
        pendingConfigRestart = true
        if (!streaming && !compacting && !manualControlActive && !launchPromise && !restartPromise) {
          void restartProcessCleanly()
        }
      }
    },
    async attachTerminal(attachOpts?: {
      cols?: number
      rows?: number
      attachmentId?: string
    }): Promise<CliBotTerminalSnapshot> {
      if (disposed) throw new Error('CLI bot session has been disposed.')
      const attachmentId = attachOpts?.attachmentId?.trim() || `cli-attach-${++nextAttachmentSeq}`
      if (cancelledAttachmentIds.delete(attachmentId)) {
        return {
          botId: options.botId,
          attachmentId,
          attached: false,
          live: Boolean(activePty?.isLive()),
          status: sessionStatus,
          manualControlActive,
          logFilePath,
          conversationId,
          pid: activePty?.isLive() ? activePty.pid : null,
          scrollback: activePty?.isLive() ? activePty.getScrollback() : '',
          scrollbackSeq: terminalDataSeq,
          cols: activePty?.cols ?? ptyCols,
          rows: activePty?.rows ?? ptyRows,
        }
      }
      activeAttachmentIds.add(attachmentId)
      try {
        const pty = await ensureProcessRunning(attachOpts)
        if (cancelledAttachmentIds.delete(attachmentId) || !activeAttachmentIds.has(attachmentId) || disposed) {
          activeAttachmentIds.delete(attachmentId)
          emitTerminalState()
          return {
            botId: options.botId,
            attachmentId,
            attached: false,
            live: pty.isLive(),
            status: sessionStatus,
            manualControlActive,
            logFilePath,
            conversationId,
            pid: pty.isLive() ? pty.pid : null,
            scrollback: pty.getScrollback(),
            scrollbackSeq: terminalDataSeq,
            cols: pty.cols,
            rows: pty.rows,
          }
        }
        return {
          botId: options.botId,
          attachmentId,
          attached: true,
          live: pty.isLive(),
          status: sessionStatus,
          manualControlActive,
          logFilePath,
          conversationId,
          pid: pty.isLive() ? pty.pid : null,
          scrollback: pty.getScrollback(),
          scrollbackSeq: terminalDataSeq,
          cols: pty.cols,
          rows: pty.rows,
        }
      } catch (err) {
        activeAttachmentIds.delete(attachmentId)
        cancelledAttachmentIds.delete(attachmentId)
        if (!disposed && sessionStatus === 'starting' && !activePty?.isLive()) {
          setStatus('error')
        }
        emitTerminalState()
        throw err
      }
    },
    detachTerminal(attachmentId?: string): void {
      if (attachmentId && attachmentId.trim()) {
        const id = attachmentId.trim()
        if (!activeAttachmentIds.delete(id)) {
          cancelledAttachmentIds.add(id)
          if (cancelledAttachmentIds.size > 128) {
            const oldest = cancelledAttachmentIds.values().next().value
            if (oldest) cancelledAttachmentIds.delete(oldest)
          }
        }
      } else {
        const last = Array.from(activeAttachmentIds).pop()
        if (last) activeAttachmentIds.delete(last)
      }
      // Closing the terminal view must NEVER kill the persistent CLI process (FR-3).
      // If no terminal viewer remains attached and manual control was only holding an unsubmitted input buffer
      // (no active manual turn/compaction), release manual control so durable inbox draining & idle compaction resume cleanly.
      if (
        !isTerminalAttached() &&
        manualControlActive &&
        !manualTurnActive &&
        !manualCompactionActive &&
        !streaming &&
        !compacting
      ) {
        manualInputBuffer = ''
        manualBracketedPasteActive = false
        pendingQueuedManualInputs = 0
        clearManualTimers()
        setManualControl(false)
      } else {
        emitTerminalState()
      }
    },
    writeTerminal(data: string): void {
      if (disposed || !data) return
      if (!activePty?.isLive()) {
        throw new Error(`${cliBotHarnessDisplayName(options.harnessId)} terminal process is not running.`)
      }
      if (!ptyReady) {
        // While startup readiness is still pending, forward raw terminal input without entering
        // manual turn/intervention state (so startup timeouts/aborts can never wedge in 'manual'),
        // and track expected local echo so echoed input cannot satisfy readiness or output evidence.
        const echoNorm = normalizePtyChunkForSignals(data).normalized
        if (echoNorm) {
          const currentAt = now()
          if (preReadyPendingEcho && currentAt - preReadyPendingEchoAt > PRE_READY_ECHO_TTL_MS) {
            preReadyPendingEcho = ''
          }
          preReadyPendingEcho = `${preReadyPendingEcho}${echoNorm}`.slice(-MAX_PTY_SIGNAL_WINDOW_CHARS)
          preReadyPendingEchoAt = currentAt
        }
        activePty.write(data)
        return
      }
      if (streaming && !activeTurnAttempt) {
        // Manual input arrived after PTY readiness but before automated prompt dispatch
        // (e.g., while awaiting local MCP bridge readiness). Because no automated prompt
        // has been written to the PTY yet, the TUI is still idle: immediately cancel the
        // pre-dispatch MCP wait so automated bytes are never written, and handle the input
        // under normal idle manual-input semantics.
        manualInterventionActive = true
        if (activeMcpReadinessWaiter) {
          settleMcpReadinessWaiter(
            'manual',
            'Manual terminal input received while waiting for MCP bridge readiness.',
          )
        }
        handleManualInput(data, 'idle')
        activePty.write(data)
        return
      }
      if (streaming) {
        // FR-6: While actively working, forward input following Antigravity's interactive semantics,
        // track typed/submitted manual input, and reconcile completion/abort from hooks/transcript.
        manualInterventionActive = true
        handleManualInput(data, 'active-turn')
        activePty.write(data)
        return
      }
      if (compacting || manualCompactionActive) {
        if (!manualCompactionActive) {
          compactionManualIntervention = true
        }
        setManualControl(true)
        if (data === '\x1b' || data.includes('\x03')) {
          compactionAbortRequested = true
          manualInputBuffer = ''
          manualBracketedPasteActive = false
        }
        activePty.write(data)
        return
      }
      // Bot is idle: manual input pauses automatic inbox dispatch & idle compaction until settled.
      handleManualInput(data, 'idle')
      activePty.write(data)
    },
    resizeTerminal(cols: number, rows: number): void {
      ptyCols = Math.max(20, Math.trunc(cols))
      ptyRows = Math.max(8, Math.trunc(rows))
      activePty?.resize(ptyCols, ptyRows)
    },
    async resetConversation(): Promise<{ previousConversationId: string | null }> {
      if (disposed) throw new Error('CLI bot session has been disposed.')
      if (streaming || compacting || manualControlActive || manualTurnActive || manualCompactionActive) {
        throw new Error('Wait for the bot to become idle before resetting the conversation.')
      }
      const previousConversationId = conversationId
      if (previousConversationId) {
        staleConversationIds.add(previousConversationId)
      }
      conversationId = null
      hasCompletedUnresumableTurn = false
      suppressNextUserInputCount = 0
      lastAbortWasManualTerminalCancel = false
      ignoringStaleTurnDepth = 0
      ignoringStaleTranscriptTurn = false
      priorAttemptToolCallIds.clear()
      options.onConversationId?.(null)
      await clearPersistedSyncState()
      revokeActiveMcpBinding()
      if (activePty?.isLive()) {
        await stopLivePty({ force: false, userInitiated: false })
      }
      if (isTerminalAttached() && !disposed) {
        await ensureProcessRunning().catch((error) => {
          log.warn('failed to restart CLI bot terminal after conversation reset', { botId: options.botId, error })
        })
      } else if (!disposed) {
        setStatus(currentModel ? 'idle' : 'error')
      }
      return { previousConversationId }
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      abortRequested = true
      compactionAbortRequested = true
      activeTurnAbortController?.abort()
      clearActiveTurnAttempt()
      clearReadyTimers()
      settleMcpReadinessWaiter('cancelled', 'CLI bot session has been disposed.')
      failPtyReady(new Error('CLI bot session has been disposed.'))
      clearManualTimers()
      stopActiveSyncPolling()
      stopSpoolWatcher()
      stopTranscriptWatcher()
      if (activeCompactionWaiter) {
        const waiter = activeCompactionWaiter
        activeCompactionWaiter = null
        clearTimeout(waiter.timer)
        waiter.resolve({ outcome: 'cancelled' })
      }
      if (activeTurnWaiter) {
        const waiter = activeTurnWaiter
        activeTurnWaiter = null
        waiter.resolve({ aborted: true, error: null, failureKind: 'disposed' })
      }
      activeAttachmentIds.clear()
      cancelledAttachmentIds.clear()
      manualInputBuffer = ''
      manualBracketedPasteActive = false
      pendingQueuedManualInputs = 0
      suppressNextUserInputCount = 0
      void stopLivePty({ force: false, userInitiated: false })
      revokeActiveMcpBinding()
      if (options.harnessId === 'antigravity') {
        cleanupAntigravityBotMcpPluginSync(options.homeDir)
      } else {
        void options.adapter.cleanupWorkspaceMcp(options.homeDir)
      }
      mcpBridgeManagedStepIds.clear()
      turnTools.length = 0
      trackedByRowId.clear()
      idToRowId.clear()
      claimedMcpToolCallIds.clear()
      completedToolCallIds.clear()
      setStatus('ended')
      listeners.clear()
    },
  }
}
