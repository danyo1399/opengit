/**
 * CLI-agent bot backend abstraction and Antigravity CLI (`agy`) harness adapter.
 *
 * Implements `AgentChatSessionHandle` for CLI-agent-backed bots so `bots.ts`
 * reuses its existing durable inbox (`bot.inbox`), serialization, transcript
 * persistence, unread/notification handling, channels, routines, rules/skills,
 * attachments, communication guards, and Desktop/Remote Web live events
 * without duplication.
 *
 * CLI-backed bots run directly in their bot home folder (`bots/<botId>`) with
 * NO repository, git worktree, branch, or managed CLI agent registration
 * (they never appear in the Agents panel, CLI Sessions view, or Running Agents).
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { promises as fs, rmSync } from 'node:fs'
import path from 'node:path'
import { toolSummary, type AgentAttachment, type AgentChatEvent, type AgentModelInfo } from '../shared/agentChat'
import {
  buildAntigravityBotTurnArgs,
  findAgentById,
  redactCliBotLaunchCommand,
} from '../shared/agents'
import {
  ANTIGRAVITY_CLI_REASONING_EFFORTS,
  cliBotHarnessDisplayName,
  type BotCliHarnessId,
  type BotCliHarnessInfo,
  type CliBotLaunchConfigSnapshot,
  type CliBotSessionStatus,
} from '../shared/bots'
import type { AiReasoningEffort } from '../shared/types'
import type {
  AgentBeforeSettleHook,
  AgentChatSessionEvent,
  AgentChatSessionHandle,
  AgentToolApprovalHook,
  PreparedAttachments,
} from './aiBackend'
import type { BotMcpBridgeServer, BotMcpBridgeToolCallEvent, BotMcpSessionBinding } from './botMcpBridge'
import type { BotProfileIdentity, BotToolRegistry } from './botToolRegistry'
import { logger } from './log'
import { findExecutable } from './tooling'

const log = logger('cli-bot-backend')

/** Workspace plugin directory name staged inside `<botHome>/.agents/plugins/`. */
export const OPENGIT_CLI_BOT_PLUGIN_NAME = 'opengit-bot'
/** MCP server key inside `<botHome>/.agents/plugins/opengit-bot/mcp_config.json`. */
export const OPENGIT_CLI_BOT_MCP_SERVER_KEY = 'tools'
/** Antigravity's namespaced server name for plugin `opengit-bot` + server `tools`. */
const OPENGIT_ANTIGRAVITY_MCP_SERVER_NAMES: ReadonlySet<string> = new Set([
  `${OPENGIT_CLI_BOT_PLUGIN_NAME}_${OPENGIT_CLI_BOT_MCP_SERVER_KEY}`,
  OPENGIT_CLI_BOT_MCP_SERVER_KEY,
  OPENGIT_CLI_BOT_PLUGIN_NAME,
  'opengit-bot-tools',
])

const PROCESS_KILL_ESCALATION_MS = 3_000
const EXECUTABLE_CACHE_TTL_MS = 10_000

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

export interface CliBotHarnessAvailability {
  available: boolean
  commandPath?: string
  reason?: string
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
  toolInput?: unknown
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

export interface CliBotHarnessAdapter {
  readonly id: BotCliHarnessId
  readonly name: string
  readonly command: string
  readonly modelPlaceholder: string
  readonly reasoningEfforts: readonly string[]
  checkAvailability(): Promise<CliBotHarnessAvailability>
  prepareWorkspaceMcp(options: { homeDir: string; binding: BotMcpSessionBinding }): Promise<void>
  cleanupWorkspaceMcp(homeDir: string): Promise<void>
  buildTurnLaunch(options: {
    commandPath: string
    homeDir: string
    prompt: string
    conversationId: string | null
    model: string | null
    reasoningEffort: string | null
    platform?: string
  }): CliBotTurnLaunchSpec
  buildRedactedLaunchSnapshot(spec: CliBotTurnLaunchSpec, launchedAt: number): CliBotLaunchConfigSnapshot
  createStreamParserState(): CliBotStreamParserState
  parseStreamLine(line: string, state: CliBotStreamParserState, nowMs: number): CliBotParsedStreamEvent[]
}

export interface CliBotAdapterResolverOptions {
  /** Optional executable override for deterministic unit/E2E testing (`null` simulates unavailable CLI). */
  antigravityBin?: string | null | (() => Promise<string | null> | string | null)
  /** Optional executable finder override for deterministic testing. */
  findExecutable?: (command: string) => Promise<string | null>
  platform?: NodeJS.Platform
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

/**
 * Normalize an Antigravity `call_mcp_tool` step so opengit bot tools surface under
 * their canonical tool name (e.g. `respond_to_message`) with unwrapped `Arguments`,
 * and other MCP tools surface as `<ServerName>/<ToolName>`.
 */
export function normalizeAntigravityToolCall(
  rawToolName: string,
  rawParameters: unknown,
): { toolName: string; input: unknown; isOpengitMcpTool: boolean } {
  const params = asRecord(rawParameters)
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
    const mcpArgs =
      params.Arguments !== undefined
        ? params.Arguments
        : params.arguments !== undefined
          ? params.arguments
          : params.args !== undefined
            ? params.args
            : {}
    if (mcpToolName) {
      const isOpengitMcpTool = !serverName || OPENGIT_ANTIGRAVITY_MCP_SERVER_NAMES.has(serverName)
      const normalizedName = isOpengitMcpTool ? mcpToolName : `${serverName}/${mcpToolName}`
      return { toolName: normalizedName, input: mcpArgs, isOpengitMcpTool }
    }
  }
  return { toolName: rawToolName || 'tool', input: rawParameters ?? {}, isOpengitMcpTool: false }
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

/** Write the isolated per-bot Antigravity workspace MCP plugin into `<homeDir>/.agents/plugins/opengit-bot/`. */
export async function writeAntigravityBotMcpPlugin(
  homeDir: string,
  binding: Pick<BotMcpSessionBinding, 'endpointUrl' | 'token'>,
): Promise<{ pluginDir: string; mcpConfigPath: string }> {
  const pluginDir = path.join(homeDir, '.agents', 'plugins', OPENGIT_CLI_BOT_PLUGIN_NAME)
  const pluginManifestPath = path.join(pluginDir, 'plugin.json')
  const mcpConfigPath = path.join(pluginDir, 'mcp_config.json')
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
  return { pluginDir, mcpConfigPath }
}

/** Remove the ephemeral per-bot Antigravity workspace MCP plugin directory from `<homeDir>`. */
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
      return { available: true, commandPath }
    },
    async prepareWorkspaceMcp({ homeDir, binding }) {
      await writeAntigravityBotMcpPlugin(homeDir, binding)
    },
    async cleanupWorkspaceMcp(homeDir) {
      await cleanupAntigravityBotMcpPlugin(homeDir)
    },
    buildTurnLaunch({ commandPath, homeDir, prompt, conversationId, model, reasoningEffort, platform: optPlatform }) {
      const effectiveModel = model?.trim() || null
      const effectiveReasoningEffort = reasoningEffort?.trim() || null
      const trimmedConv = conversationId?.trim() || null
      const args = buildAntigravityBotTurnArgs({
        prompt,
        conversationId: trimmedConv,
        model: effectiveModel,
        reasoningEffort: effectiveReasoningEffort,
        trustWorkspacePath: homeDir,
        platform: optPlatform ?? platform,
      })
      // Strip managed-CLI-agent hook env vars so bot turns never emit status hooks into managed CLI Agents UI.
      const env: NodeJS.ProcessEnv = { ...process.env }
      delete env.OPENGIT_AGENT_HOOK
      delete env.OPENGIT_AGENT_NOTE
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
      return {
        harnessId: 'antigravity',
        command: redacted.command,
        args: redacted.args,
        commandLine: redacted.commandLine,
        effectiveModel: spec.effectiveModel,
        effectiveReasoningEffort: spec.effectiveReasoningEffort,
        resumed: spec.resumed,
        conversationId: spec.conversationId,
        launchedAt,
      }
    },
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
                toolInput: normalized.input,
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
                toolInput: normalized.input,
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
  initialPersonaPrompt?: string
  beforeToolCall?: AgentToolApprovalHook
  beforeSettle?: AgentBeforeSettleHook
  onToolExecuted?: (execution: BotMcpBridgeToolCallEvent) => void
  emitToolEvent?: (event: AgentChatEvent) => void
  onConversationId?: (conversationId: string) => void
  onLaunchConfig?: (snapshot: CliBotLaunchConfigSnapshot) => void
  onStatusChange?: (status: CliBotSessionStatus) => void
  now?: () => number
  platform?: NodeJS.Platform
}

export interface CliBotSessionHandle extends AgentChatSessionHandle {
  readonly isCliBackend: true
  readonly harnessId: BotCliHarnessId
  readonly cliSessionStatus: CliBotSessionStatus
  readonly conversationId: string | null
  /** True when the session can be safely disposed while idle and resumed later. */
  readonly canResumeOnIdle: boolean
  /** True when `toolCallId` belongs to a stream step whose metrics are already recorded via the MCP bridge. */
  isMcpBridgeManagedToolCall(toolCallId: string): boolean
  /** Update the CLI model and/or reasoning effort; applies on the next launched/resumed turn. */
  updateCliConfig(next: { model?: string | null; reasoningEffort?: string | null }): void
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
  const availability = await options.adapter.checkAvailability()
  let cliModel: string | null = options.initialModel?.trim() || null
  let cliReasoningEffort: string | null = options.initialReasoningEffort?.trim() || null
  let conversationId: string | null = options.initialConversationId?.trim() || null
  let personaPrompt = options.initialPersonaPrompt?.trim() || ''
  let currentModel: AgentModelInfo | null = buildSyntheticCliModelInfo(
    options.harnessId,
    cliModel,
    availability.available,
  )
  let streaming = false
  let disposed = false
  let sessionStatus: CliBotSessionStatus = availability.available ? 'idle' : 'error'
  let activeChild: ChildProcess | null = null
  let activeTurnAbortController: AbortController | null = null
  let abortRequested = false
  let hasCompletedUnresumableTurn = false
  let mcpBinding: BotMcpSessionBinding | null = null
  const mcpBridgeManagedStepIds = new Set<string>()

  const listeners = new Set<(event: AgentChatSessionEvent) => void>()

  function setStatus(next: CliBotSessionStatus): void {
    if (sessionStatus === next) return
    sessionStatus = next
    options.onStatusChange?.(next)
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

  async function ensureMcpWired(): Promise<BotMcpSessionBinding> {
    if (mcpBinding && options.mcpBridge.hasActiveSession(mcpBinding.sessionId)) {
      return mcpBinding
    }
    mcpBinding = await options.mcpBridge.registerSession({
      botId: options.botId,
      getBotName: options.getBotName,
      homeDir: options.homeDir,
      registry: options.registry,
      getProfileIdentity: options.getProfileIdentity,
      emit: (event) => {
        options.emitToolEvent?.(event)
      },
      beforeToolCall: options.beforeToolCall,
      onToolExecuted: options.onToolExecuted,
      getTurnSignal: () => activeTurnAbortController?.signal,
    })
    await options.adapter.prepareWorkspaceMcp({
      homeDir: options.homeDir,
      binding: mcpBinding,
    })
    return mcpBinding
  }

  function killActiveChild(): Promise<void> {
    const child = activeChild
    if (!child || child.exitCode !== null || child.killed) {
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(escalationTimer)
        resolve()
      }
      child.once('close', finish)
      child.once('exit', finish)
      const escalationTimer = setTimeout(() => {
        if (!settled && child.exitCode === null) {
          try {
            child.kill('SIGKILL')
          } catch {
            // Ignore already-exited process.
          }
        }
        finish()
      }, PROCESS_KILL_ESCALATION_MS)
      escalationTimer.unref?.()
      try {
        child.kill('SIGTERM')
      } catch {
        finish()
      }
    })
  }

  async function runSingleCliInvocation(promptText: string): Promise<{
    aborted: boolean
    error: string | null
    receivedConversationId: string | null
    emittedAnyAssistantOutput: boolean
  }> {
    const avail = await options.adapter.checkAvailability()
    if (!avail.available || !avail.commandPath) {
      const reason =
        avail.reason ?? `${cliBotHarnessDisplayName(options.harnessId)} is not installed or unavailable.`
      currentModel = null
      setStatus('error')
      emitEvent({ type: 'message_end', error: reason, at: now() })
      return { aborted: false, error: reason, receivedConversationId: null, emittedAnyAssistantOutput: false }
    }
    currentModel = buildSyntheticCliModelInfo(options.harnessId, cliModel, true)
    await ensureMcpWired()
    if (disposed || abortRequested) {
      return { aborted: true, error: null, receivedConversationId: null, emittedAnyAssistantOutput: false }
    }

    setStatus('starting')
    const spec = options.adapter.buildTurnLaunch({
      commandPath: avail.commandPath,
      homeDir: options.homeDir,
      prompt: promptText,
      conversationId,
      model: cliModel,
      reasoningEffort: cliReasoningEffort,
      platform: options.platform,
    })
    const snapshot = options.adapter.buildRedactedLaunchSnapshot(spec, now())
    options.onLaunchConfig?.(snapshot)

    const parserState = options.adapter.createStreamParserState()
    let stderrBuf = ''
    let stdoutRemainder = ''
    let turnError: string | null = null
    let resultReceived = false
    let emittedAssistantText = false
    let emittedThinking = false

    const handleParsedEvents = (events: CliBotParsedStreamEvent[]) => {
      for (const ev of events) {
        if (disposed) return
        if (ev.conversationId && ev.conversationId !== conversationId) {
          conversationId = ev.conversationId
          options.onConversationId?.(conversationId)
        }
        if (ev.type === 'init') {
          setStatus('working')
        } else if (ev.type === 'thinking_delta' && ev.text) {
          setStatus('working')
          emittedThinking = true
          emitEvent({ type: 'thinking', delta: ev.text, at: now() })
        } else if (ev.type === 'text_delta' && ev.text) {
          setStatus('working')
          emittedAssistantText = true
          emitEvent({ type: 'text', delta: ev.text, at: now() })
        } else if (ev.type === 'tool_start' && ev.toolCallId && ev.toolName) {
          setStatus('working')
          if (ev.isOpengitMcpTool) {
            mcpBridgeManagedStepIds.add(ev.toolCallId)
          }
          const summary =
            options.registry.summarizeTool(ev.toolName, ev.toolInput) ||
            toolSummary(ev.toolName, ev.toolInput)
          const formattedInput =
            ev.toolInput !== undefined
              ? typeof ev.toolInput === 'string'
                ? ev.toolInput
                : (() => {
                    try {
                      return JSON.stringify(ev.toolInput, null, 2)
                    } catch {
                      return String(ev.toolInput)
                    }
                  })()
              : undefined
          emitEvent({
            type: 'tool_start',
            id: ev.toolCallId,
            name: ev.toolName,
            summary,
            ...(formattedInput ? { input: formattedInput } : {}),
            at: now(),
          })
        } else if (ev.type === 'tool_end' && ev.toolCallId) {
          if (ev.isOpengitMcpTool) {
            mcpBridgeManagedStepIds.add(ev.toolCallId)
          }
          emitEvent({
            type: 'tool_end',
            id: ev.toolCallId,
            output: ev.toolOutput ?? '',
            isError: Boolean(ev.isError),
            ...(ev.durationMs !== undefined ? { durationMs: ev.durationMs } : {}),
            at: now(),
          })
          mcpBridgeManagedStepIds.delete(ev.toolCallId)
        } else if (ev.type === 'result') {
          resultReceived = true
          if (ev.status && ev.status !== 'SUCCESS' && ev.status !== 'OK') {
            turnError = ev.error || `Antigravity turn ended with status: ${ev.status}`
          } else if (ev.text && !emittedAssistantText) {
            emittedAssistantText = true
            emitEvent({ type: 'text', delta: ev.text, at: now() })
          }
        } else if (ev.type === 'error' && ev.error) {
          turnError = ev.error
        }
      }
    }

    const exitResult = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; spawnError?: Error }>(
      (resolve) => {
        let child: ChildProcess
        try {
          child = spawn(spec.command, spec.args, {
            cwd: spec.cwd,
            env: spec.env,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
          })
        } catch (err) {
          resolve({ code: null, signal: null, spawnError: err instanceof Error ? err : new Error(String(err)) })
          return
        }
        activeChild = child
        setStatus('working')

        child.stdout?.on('data', (chunk: Buffer | string) => {
          const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
          stdoutRemainder += text
          const lines = stdoutRemainder.split(/\r?\n/)
          stdoutRemainder = lines.pop() ?? ''
          for (const line of lines) {
            if (!line.trim()) continue
            handleParsedEvents(options.adapter.parseStreamLine(line, parserState, now()))
          }
        })

        child.stderr?.on('data', (chunk: Buffer | string) => {
          const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
          if (stderrBuf.length < 16_000) {
            stderrBuf += text.slice(0, 16_000 - stderrBuf.length)
          }
        })

        child.once('error', (err) => {
          if (activeChild === child) activeChild = null
          resolve({ code: null, signal: null, spawnError: err })
        })

        child.once('close', (code, signal) => {
          if (activeChild === child) activeChild = null
          if (stdoutRemainder.trim()) {
            handleParsedEvents(options.adapter.parseStreamLine(stdoutRemainder, parserState, now()))
            stdoutRemainder = ''
          }
          resolve({ code, signal })
        })
      },
    )

    // Close any tools that were still marked ACTIVE if process exited unexpectedly.
    for (const activeTool of parserState.activeTools.values()) {
      emitEvent({
        type: 'tool_end',
        id: activeTool.id,
        output: abortRequested ? 'Stopped.' : turnError ?? 'Interrupted.',
        isError: true,
        durationMs: Math.max(0, now() - activeTool.startedAt),
        at: now(),
      })
      mcpBridgeManagedStepIds.delete(activeTool.id)
    }
    parserState.activeTools.clear()

    if (abortRequested || disposed) {
      return {
        aborted: true,
        error: null,
        receivedConversationId: parserState.conversationId,
        emittedAnyAssistantOutput: emittedAssistantText || emittedThinking,
      }
    }

    if (exitResult.spawnError) {
      const msg = `Failed to launch ${cliBotHarnessDisplayName(options.harnessId)}: ${exitResult.spawnError.message}`
      emitEvent({ type: 'message_end', error: msg, at: now() })
      return {
        aborted: false,
        error: msg,
        receivedConversationId: parserState.conversationId,
        emittedAnyAssistantOutput: emittedAssistantText || emittedThinking,
      }
    }

    if (exitResult.code !== 0 && !turnError) {
      const detail = stderrBuf.trim()
      turnError = detail
        ? `${cliBotHarnessDisplayName(options.harnessId)} exited with code ${exitResult.code}: ${detail}`
        : `${cliBotHarnessDisplayName(options.harnessId)} exited with code ${exitResult.code ?? 'unknown'}.`
    }

    if (!turnError && !resultReceived && !emittedAssistantText && stderrBuf.trim()) {
      turnError = stderrBuf.trim()
    }

    if (emittedAssistantText || emittedThinking || turnError) {
      emitEvent({
        type: 'message_end',
        ...(turnError ? { error: turnError } : {}),
        at: now(),
      })
    }

    return {
      aborted: false,
      error: turnError,
      receivedConversationId: parserState.conversationId,
      emittedAnyAssistantOutput: emittedAssistantText || emittedThinking,
    }
  }

  function composeTurnPrompt(message: string): string {
    const guidance = personaPrompt.trim()
    if (!guidance) return message
    return `[Bot turn instructions]\n${guidance}\n\n${message}`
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
    get canResumeOnIdle(): boolean {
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
      return streaming
    },
    get isCompacting(): boolean {
      return false
    },
    get sessionFile(): string | undefined {
      return undefined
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
      if (streaming) {
        throw new Error('CLI bot session is already running a turn.')
      }
      streaming = true
      abortRequested = false
      activeTurnAbortController = new AbortController()
      let aborted = false
      let finalError: string | null = null

      try {
        let nextPrompt = composeTurnPrompt(message)
        // Bounded loop for direct response-obligation reminders via `beforeSettle` (FR-10).
        for (let attempt = 0; attempt < 8; attempt++) {
          const turnRes = await runSingleCliInvocation(nextPrompt)
          if (turnRes.aborted || abortRequested || disposed) {
            aborted = true
            await options.beforeSettle?.({ outcome: 'aborted' })
            break
          }
          if (!turnRes.receivedConversationId && !conversationId) {
            hasCompletedUnresumableTurn = true
          } else {
            hasCompletedUnresumableTurn = false
          }
          if (turnRes.error) {
            finalError = turnRes.error
            await options.beforeSettle?.({ outcome: 'error' })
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
        if (!disposed) {
          setStatus(finalError ? 'error' : 'idle')
          emitEvent({ type: 'settled', aborted, at: now() })
        }
      }
    },
    async steer(): Promise<void> {
      throw new Error(
        'Mid-turn steering is not supported for CLI-backed bots; inbound messages remain queued for the next turn.',
      )
    },
    async abort(): Promise<void> {
      abortRequested = true
      activeTurnAbortController?.abort()
      await killActiveChild()
    },
    async setModel(): Promise<AgentModelInfo> {
      throw new Error('Pi model switching is not supported for CLI-backed bots. Update the bot CLI model instead.')
    },
    async syncModel(): Promise<void> {
      const avail = await options.adapter.checkAvailability()
      currentModel = buildSyntheticCliModelInfo(options.harnessId, cliModel, avail.available)
      if (!streaming && !disposed) {
        setStatus(avail.available ? 'idle' : 'error')
      }
    },
    setPersonaPrompt(prompt: string): void {
      personaPrompt = prompt.trim()
    },
    setContextFiles(): void {
      // Antigravity reads `<botHome>/AGENTS.md` automatically on each turn from `cwd = homeDir`.
    },
    updateCliConfig(next: { model?: string | null; reasoningEffort?: string | null }): void {
      if (next.model !== undefined) {
        cliModel = next.model?.trim() || null
      }
      if (next.reasoningEffort !== undefined) {
        cliReasoningEffort = next.reasoningEffort?.trim() || null
      }
      if (currentModel) {
        currentModel = buildSyntheticCliModelInfo(options.harnessId, cliModel, true)
      }
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      abortRequested = true
      activeTurnAbortController?.abort()
      void killActiveChild()
      if (mcpBinding) {
        mcpBinding.revoke()
        mcpBinding = null
      }
      if (options.harnessId === 'antigravity') {
        cleanupAntigravityBotMcpPluginSync(options.homeDir)
      } else {
        void options.adapter.cleanupWorkspaceMcp(options.homeDir)
      }
      mcpBridgeManagedStepIds.clear()
      setStatus('ended')
      listeners.clear()
    },
  }
}
