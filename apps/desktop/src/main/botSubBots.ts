/**
 * Sub-bots and monitoring: parentage helpers, depth/descendant guardrails,
 * notify-on-settle summary formatting, and the four `agent-management` tools
 * registered into `BotToolRegistry`:
 * - `create_bot(name, about, model?)` — depth-capped
 * - `bot_status(botId)` — inspect descendant state (running/idle/last message/unread)
 * - `list_bots(scope?)` — list children (default), descendants, messageable peers, or all
 * - `stop_bot(botId)` — abort a live descendant run
 */
import {
  ANTIGRAVITY_CLI_REASONING_EFFORTS,
  areBotsInSameChannel,
  BOT_BACKEND_KINDS,
  botNameError,
  DEFAULT_BOT_MAX_SUB_BOT_DEPTH,
  resolveBotChannelId,
  SUPPORTED_CLI_BOT_HARNESSES,
  validateBotBackendCreateConfig,
  type BotBackendKind,
  type BotCliHarnessId,
} from '../shared/bots'
import { validReasoningEffort } from '../shared/settings'
import type { AiModelRef, AiReasoningEffort } from '../shared/types'
import type { BotTool, BotToolContext, BotToolRegistry } from './botToolRegistry'

export const BOT_SUB_BOT_TOOL_NAMES: readonly string[] = [
  'create_bot',
  'bot_status',
  'list_bots',
  'stop_bot',
]

export interface BotParentageNode {
  id: string
  name?: string
  parentBotId: string | null
}

export type BotCreationCheckResult =
  | { allowed: true; callerDepth: number; nextDepth: number }
  | { allowed: false; code: 'not_found' | 'depth_cap'; reason: string }

export type BotAccessCheckResult =
  | { allowed: true }
  | { allowed: false; code: 'not_found' | 'access_denied'; reason: string }

function buildNodeMap(bots: ReadonlyArray<BotParentageNode>): Map<string, BotParentageNode> {
  const map = new Map<string, BotParentageNode>()
  for (const bot of bots) map.set(bot.id, bot)
  return map
}

function asRecord(args: unknown): Record<string, unknown> {
  return args && typeof args === 'object' ? (args as Record<string, unknown>) : {}
}

/**
 * Compute a bot's nesting depth in the parentage tree:
 * `0` for top-level bots, `1` for children, `2` for grandchildren, etc.
 * Returns `-1` when `botId` is not found (or if a corrupted parent cycle prevents resolution).
 */
export function getBotDepth(botId: string, bots: ReadonlyArray<BotParentageNode>): number {
  const byId = buildNodeMap(bots)
  let current = byId.get(botId)
  if (!current) return -1

  let depth = 0
  const visited = new Set<string>([current.id])
  while (current.parentBotId) {
    if (visited.has(current.parentBotId)) return -1
    const parent = byId.get(current.parentBotId)
    if (!parent) break
    visited.add(parent.id)
    depth++
    current = parent
  }
  return depth
}

/**
 * Return true iff `candidateId` is a strict descendant of `ancestorId`
 * (walking `parentBotId` upward safely against corrupted cycles).
 */
export function isDescendantBot(
  ancestorId: string,
  candidateId: string,
  bots: ReadonlyArray<BotParentageNode>,
): boolean {
  if (!ancestorId || !candidateId || ancestorId === candidateId) return false
  const byId = buildNodeMap(bots)
  let current = byId.get(candidateId)
  if (!current) return false

  const visited = new Set<string>([current.id])
  while (current.parentBotId) {
    if (current.parentBotId === ancestorId) return true
    if (visited.has(current.parentBotId)) return false
    const parent = byId.get(current.parentBotId)
    if (!parent) return false
    visited.add(parent.id)
    current = parent
  }
  return false
}

export type ListBotsScope = 'channel' | 'children' | 'descendants' | 'peers' | 'all'

const LIST_BOTS_SCOPES: readonly ListBotsScope[] = ['channel', 'children', 'descendants', 'peers', 'all']

/** Resolve `list_bots` scope from `scope` or deprecated `includeDescendants` alias. */
export function resolveListBotsScope(args: {
  scope?: unknown
  includeDescendants?: unknown
}): { ok: true; scope: ListBotsScope } | { ok: false; reason: string } {
  if (args.scope !== undefined && args.scope !== null && args.scope !== '') {
    if (typeof args.scope === 'string' && (LIST_BOTS_SCOPES as readonly string[]).includes(args.scope)) {
      return { ok: true, scope: args.scope as ListBotsScope }
    }
    return {
      ok: false,
      reason: 'Invalid scope. Must be one of "channel", "children", "descendants", "peers", or "all".',
    }
  }
  if (args.includeDescendants) {
    return { ok: true, scope: 'descendants' }
  }
  return { ok: true, scope: 'channel' }
}

export type ListBotsByScopeResult<T extends BotParentageNode> =
  | { ok: true; callerIsSubBot: boolean; bots: Array<T & { depth: number }> }
  | { ok: false; code: 'not_found'; reason: string }

/**
 * List bots visible to `callerBotId` for the given `list_bots` scope, preserving list order.
 *
 * Sub-bots are strictly scoped to their own flat channel (owner + fellow direct sub-bots)
 * with zero cross-channel discovery.
 */
export function listBotsByScope<T extends BotParentageNode>(
  callerBotId: string,
  bots: ReadonlyArray<T>,
  scope: ListBotsScope,
): ListBotsByScopeResult<T> {
  const caller = bots.find((bot) => bot.id === callerBotId)
  if (!caller) {
    return {
      ok: false,
      code: 'not_found',
      reason: `Caller bot "${callerBotId}" does not exist.`,
    }
  }
  const callerIsSubBot = caller.parentBotId !== null
  const callerChannelId = resolveBotChannelId(callerBotId, bots)
  const result: Array<T & { depth: number }> = []
  switch (scope) {
    case 'channel':
      for (const bot of bots) {
        if (bot.id !== callerBotId && callerChannelId && resolveBotChannelId(bot.id, bots) === callerChannelId) {
          result.push({ ...bot, depth: getBotDepth(bot.id, bots) })
        }
      }
      break
    case 'children':
      for (const bot of bots) {
        if (bot.parentBotId === callerBotId) {
          result.push({ ...bot, depth: getBotDepth(bot.id, bots) })
        }
      }
      break
    case 'descendants':
      for (const bot of bots) {
        if (isDescendantBot(callerBotId, bot.id, bots)) {
          result.push({ ...bot, depth: getBotDepth(bot.id, bots) })
        }
      }
      break
    case 'peers':
      if (callerIsSubBot) {
        // Sub-bot peer discovery is strictly scoped to fellow members of the same channel.
        for (const bot of bots) {
          if (bot.id !== callerBotId && callerChannelId && resolveBotChannelId(bot.id, bots) === callerChannelId) {
            result.push({ ...bot, depth: getBotDepth(bot.id, bots) })
          }
        }
      } else {
        for (const bot of bots) {
          if (bot.id !== callerBotId && bot.parentBotId === null) {
            result.push({ ...bot, depth: 0 })
          }
        }
      }
      break
    case 'all':
      for (const bot of bots) {
        if (bot.id !== callerBotId && canBotMessageTarget(callerBotId, bot.id, bots).allowed) {
          result.push({ ...bot, depth: getBotDepth(bot.id, bots) })
        }
      }
      break
  }
  return { ok: true, callerIsSubBot, bots: result }
}

/** List direct children (default) or all strict descendants of `ancestorId`, preserving list order. */
export function listDescendantBots<T extends BotParentageNode>(
  ancestorId: string,
  bots: ReadonlyArray<T>,
  options?: { includeDescendants?: boolean },
): Array<T & { depth: number }> {
  const includeDescendants = Boolean(options?.includeDescendants)
  const result: Array<T & { depth: number }> = []
  for (const bot of bots) {
    if (includeDescendants) {
      if (isDescendantBot(ancestorId, bot.id, bots)) {
        result.push({ ...bot, depth: getBotDepth(bot.id, bots) })
      }
    } else if (bot.parentBotId === ancestorId) {
      result.push({ ...bot, depth: getBotDepth(bot.id, bots) })
    }
  }
  return result
}

/**
 * Enforce flat channel membership for `create_bot`:
 * only top-level bots (`parentBotId === null`) may create direct sub-bots;
 * sub-bots MUST NOT create child sub-bots.
 */
export function canCreateSubBot(
  callerBotId: string,
  bots: ReadonlyArray<BotParentageNode>,
  maxDepth: number = DEFAULT_BOT_MAX_SUB_BOT_DEPTH,
): BotCreationCheckResult {
  const byId = buildNodeMap(bots)
  const caller = byId.get(callerBotId)
  const callerDepth = getBotDepth(callerBotId, bots)
  if (!caller || callerDepth < 0) {
    return {
      allowed: false,
      code: 'not_found',
      reason: `Cannot create sub-bot: caller bot "${callerBotId}" does not exist.`,
    }
  }
  if (caller.parentBotId !== null || callerDepth > 0) {
    return {
      allowed: false,
      code: 'depth_cap',
      reason:
        'Cannot create sub-bot: sub-bots cannot create child sub-bots. Channels are flat: only the top-level channel owner may create sub-bots.',
    }
  }
  const normalizedMax = Math.max(0, Math.min(1, Math.floor(maxDepth)))
  const nextDepth = callerDepth + 1
  if (nextDepth > normalizedMax) {
    return {
      allowed: false,
      code: 'depth_cap',
      reason: `Cannot create sub-bot: maximum sub-bot creation depth of ${normalizedMax} level reached.`,
    }
  }
  return { allowed: true, callerDepth, nextDepth }
}

/**
 * Enforce flat channel management & status permissions:
 * - `'stop'` is owner-only (top-level channel owner stopping its own direct sub-bot).
 * - `'inspect'` (`bot_status`) is allowed for any member inspecting another member of the same channel.
 */
export function canBotManageDescendant(
  callerBotId: string,
  targetBotId: string,
  bots: ReadonlyArray<BotParentageNode>,
  action: 'stop' | 'inspect',
): BotAccessCheckResult {
  const byId = buildNodeMap(bots)
  const caller = byId.get(callerBotId)
  if (!caller) {
    return {
      allowed: false,
      code: 'not_found',
      reason: `Caller bot "${callerBotId}" does not exist.`,
    }
  }
  const target = byId.get(targetBotId)
  if (!target) {
    return {
      allowed: false,
      code: 'not_found',
      reason: `Target bot "${targetBotId}" does not exist.`,
    }
  }
  if (targetBotId === callerBotId) {
    return {
      allowed: false,
      code: 'access_denied',
      reason:
        action === 'stop'
          ? `Cannot stop self ("${targetBotId}"). Only direct sub-bots may be stopped by the channel owner.`
          : `Cannot inspect self ("${targetBotId}"). Specify another channel member’s botId.`,
    }
  }
  if (action === 'inspect') {
    if (!areBotsInSameChannel(callerBotId, targetBotId, bots)) {
      return {
        allowed: false,
        code: 'access_denied',
        reason: `Access denied: cannot inspect "${target.name || targetBotId}" (${targetBotId}) because it is not a member of this channel.`,
      }
    }
    return { allowed: true }
  }
  // action === 'stop' is owner-only.
  if (caller.parentBotId !== null) {
    return {
      allowed: false,
      code: 'access_denied',
      reason: `Access denied: sub-bots cannot stop other bots. Only the channel owner may stop sub-bots.`,
    }
  }
  if (!isDescendantBot(callerBotId, targetBotId, bots)) {
    return {
      allowed: false,
      code: 'access_denied',
      reason: `Access denied: cannot stop "${target.name || targetBotId}" (${targetBotId}) because it is not a sub-bot in this channel.`,
    }
  }
  return { allowed: true }
}

/**
 * Enforce direct bot-to-bot messaging permissions for `message_bot`:
 * - Top-level bots may send direct messages to their own direct sub-bots or other top-level peer bots
 *   (cannot direct-message another top-level bot's sub-bots).
 * - Sub-bots may send direct messages ONLY to their direct parent bot
 *   (rejects siblings, other sub-bots, unrelated bots, and top-level peers).
 */
export function canBotMessagePeer(
  senderBotId: string,
  targetBotId: string,
  bots: ReadonlyArray<BotParentageNode>,
): BotAccessCheckResult {
  const byId = buildNodeMap(bots)
  const sender = byId.get(senderBotId)
  if (!sender) {
    return {
      allowed: false,
      code: 'not_found',
      reason: `Sender bot "${senderBotId}" does not exist.`,
    }
  }
  const target = byId.get(targetBotId)
  if (!target) {
    return {
      allowed: false,
      code: 'not_found',
      reason: `Target bot "${targetBotId}" does not exist.`,
    }
  }
  if (senderBotId === targetBotId) {
    return { allowed: true }
  }
  if (sender.parentBotId !== null) {
    if (target.id === sender.parentBotId) {
      return { allowed: true }
    }
    if (areBotsInSameChannel(senderBotId, targetBotId, bots)) {
      return {
        allowed: false,
        code: 'access_denied',
        reason: `Access denied: sub-bot "${sender.name || senderBotId}" can only send direct messages via message_bot to its direct parent bot (${sender.parentBotId}), not sibling sub-bot "${target.name || targetBotId}" (${targetBotId}). Use post_channel_message for channel communication.`,
      }
    }
    return {
      allowed: false,
      code: 'access_denied',
      reason: `Access denied: sub-bot "${sender.name || senderBotId}" can only send direct messages via message_bot to its direct parent bot (${sender.parentBotId}), not "${target.name || targetBotId}" (${targetBotId}).`,
    }
  }
  if (target.parentBotId !== null && target.parentBotId !== senderBotId) {
    return {
      allowed: false,
      code: 'access_denied',
      reason: `Access denied: cannot message sub-bot "${target.name || targetBotId}" (${targetBotId}) via message_bot because it belongs to another bot’s channel.`,
    }
  }
  return { allowed: true }
}

/** Alias for direct bot-to-bot permission enforcement (`message_bot`). */
export const canBotDirectMessageTarget = canBotMessagePeer

/**
 * Enforce strictly same-channel permissions for `post_channel_message`:
 * - Any channel member (owner or direct sub-bot) may message another member of the same flat channel.
 * - Cross-channel targets (other top-level peers or other channels' sub-bots) are rejected.
 */
export function canBotPostToChannelTarget(
  senderBotId: string,
  targetBotId: string,
  bots: ReadonlyArray<BotParentageNode>,
): BotAccessCheckResult {
  const byId = buildNodeMap(bots)
  const sender = byId.get(senderBotId)
  if (!sender) {
    return {
      allowed: false,
      code: 'not_found',
      reason: `Sender bot "${senderBotId}" does not exist.`,
    }
  }
  const target = byId.get(targetBotId)
  if (!target) {
    return {
      allowed: false,
      code: 'not_found',
      reason: `Target bot "${targetBotId}" does not exist.`,
    }
  }
  if (senderBotId === targetBotId) {
    return { allowed: true }
  }
  if (areBotsInSameChannel(senderBotId, targetBotId, bots)) {
    return { allowed: true }
  }
  if (sender.parentBotId !== null) {
    return {
      allowed: false,
      code: 'access_denied',
      reason: `Access denied: sub-bot "${sender.name || senderBotId}" can only message members of its own channel via post_channel_message, not "${target.name || targetBotId}" (${targetBotId}).`,
    }
  }
  if (target.parentBotId === null) {
    return {
      allowed: false,
      code: 'access_denied',
      reason: `Access denied: "${target.name || targetBotId}" (${targetBotId}) is not a member of this channel. Use message_bot to message another top-level peer bot.`,
    }
  }
  return {
    allowed: false,
    code: 'access_denied',
    reason: `Access denied: cannot message sub-bot "${target.name || targetBotId}" (${targetBotId}) because it belongs to another channel.`,
  }
}

/**
 * Enforce overall bot-to-bot reachability (used by `list_bots` scope `'all'`):
 * - All members of the same channel (owner + direct sub-bots) can communicate via `post_channel_message`.
 * - Top-level bots may also message other top-level peer bots across channels via `message_bot`.
 * - Sub-bots cannot reach bots outside their own channel, and top-level bots cannot reach another channel's sub-bots.
 */
export function canBotMessageTarget(
  senderBotId: string,
  targetBotId: string,
  bots: ReadonlyArray<BotParentageNode>,
): BotAccessCheckResult {
  const byId = buildNodeMap(bots)
  const sender = byId.get(senderBotId)
  if (!sender) {
    return {
      allowed: false,
      code: 'not_found',
      reason: `Sender bot "${senderBotId}" does not exist.`,
    }
  }
  const target = byId.get(targetBotId)
  if (!target) {
    return {
      allowed: false,
      code: 'not_found',
      reason: `Target bot "${targetBotId}" does not exist.`,
    }
  }
  if (senderBotId === targetBotId) {
    return { allowed: true }
  }
  // Same flat channel: owner and all direct sub-bots can message each other symmetrically.
  if (areBotsInSameChannel(senderBotId, targetBotId, bots)) {
    return { allowed: true }
  }
  // Cross-channel: sub-bots cannot message outside their own channel.
  if (sender.parentBotId !== null) {
    return {
      allowed: false,
      code: 'access_denied',
      reason: `Access denied: sub-bot "${sender.name || senderBotId}" can only message members of its own channel, not "${target.name || targetBotId}" (${targetBotId}).`,
    }
  }
  // Cross-channel: top-level bots may message other top-level peers, not another channel's sub-bots.
  if (target.parentBotId !== null) {
    return {
      allowed: false,
      code: 'access_denied',
      reason: `Access denied: cannot message sub-bot "${target.name || targetBotId}" (${targetBotId}) because it belongs to another channel.`,
    }
  }
  return { allowed: true }
}

/**
 * Format a durable owner inbox wake prompt when a sub-bot settles a turn on the channel.
 * Carries channel/event sequence metadata and instructs the owner to call `read_channel`
 * without duplicating the canonical settlement summary outside the channel stream.
 */
export function formatChannelSettleWakeText(input: {
  channelId: string
  channelSeq: number
  childId: string
  childName: string
  status: 'completed' | 'error'
}): string {
  const outcome = input.status === 'error' ? 'ended with an error' : 'finished its turn'
  return `Channel update (channel ${input.channelId}, seq #${input.channelSeq}): sub-bot "${input.childName}" (${input.childId}) ${outcome}. Call read_channel to read the bot.turn.settled event and catch up on channel activity.`
}

/** Format a bounded summary notification sent to a parent bot when a child finishes a run. */
export function formatSubBotSettleSummary(input: {
  childId: string
  childName: string
  replyText?: string
  errorText?: string
  maxChars?: number
}): string {
  const maxChars = Math.max(120, Math.floor(input.maxChars ?? 1_500))
  const rawReply = input.replyText?.trim() ?? ''
  const rawError = input.errorText?.trim() ?? ''
  let body = rawReply || (rawError ? `Run ended with error: ${rawError}` : 'Completed with no text response.')
  if (body.length > maxChars) {
    body = `${body.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
  }
  return `Sub-bot "${input.childName}" (${input.childId}) finished its run.\n\nSummary:\n${body}`
}

/** Parse an optional `model` argument passed to `create_bot`. */
export function parseCreateBotModelArg(raw: unknown): { ok: true; model: AiModelRef | null } | { ok: false; reason: string } {
  if (raw === undefined || raw === null) return { ok: true, model: null }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return { ok: true, model: null }
    const dblIdx = trimmed.indexOf('::')
    if (dblIdx > 0 && dblIdx < trimmed.length - 2) {
      return {
        ok: true,
        model: {
          provider: trimmed.slice(0, dblIdx).trim(),
          id: trimmed.slice(dblIdx + 2).trim(),
        },
      }
    }
    const slashIdx = trimmed.indexOf('/')
    if (slashIdx > 0 && slashIdx < trimmed.length - 1) {
      return {
        ok: true,
        model: {
          provider: trimmed.slice(0, slashIdx).trim(),
          id: trimmed.slice(slashIdx + 1).trim(),
        },
      }
    }
    return {
      ok: true,
      model: { provider: '', id: trimmed },
    }
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as { provider?: unknown; id?: unknown }
    const provider = typeof obj.provider === 'string' ? obj.provider.trim() : ''
    const id = typeof obj.id === 'string' ? obj.id.trim() : ''
    if (!provider || !id) {
      return {
        ok: false,
        reason: 'When passing model as an object, provide both non-empty "provider" and "id" strings.',
      }
    }
    return { ok: true, model: { provider, id } }
  }
  return {
    ok: false,
    reason: 'Model must be a string (e.g. "provider/modelId" or "modelId") or an object with { provider, id }.',
  }
}

export interface SubBotStatusSnapshot {
  id: string
  name: string
  parentBotId: string | null
  depth: number
  backend?: BotBackendKind
  cliHarnessId?: BotCliHarnessId | null
  cliModel?: string | null
  cliReasoningEffort?: string | null
  state: 'running' | 'idle'
  busy: boolean
  compacting: boolean
  waitingApproval: boolean
  lastMessage: string | null
  lastMessageAt: number | null
  unread: number
  queuedCount: number
  model: AiModelRef | null
}

export type CreateSubBotResult =
  | {
      ok: true
      bot: {
        id: string
        name: string
        parentBotId: string
        depth: number
        homeDir: string
        backend?: BotBackendKind
        cliHarnessId?: BotCliHarnessId | null
        cliModel?: string | null
        cliReasoningEffort?: string | null
        model: AiModelRef | null
      }
    }
  | {
      ok: false
      code: 'invalid_args' | 'not_found' | 'depth_cap' | 'error'
      reason: string
    }

export type GetSubBotStatusResult =
  | { ok: true; status: SubBotStatusSnapshot }
  | { ok: false; code: 'invalid_args' | 'not_found' | 'access_denied'; reason: string }

export type ListSubBotsResult =
  | { ok: true; bots: SubBotStatusSnapshot[]; callerIsSubBot?: boolean }
  | { ok: false; code: 'not_found'; reason: string }

export type StopSubBotResult =
  | { ok: true; botId: string; botName: string; wasRunning: boolean }
  | { ok: false; code: 'invalid_args' | 'not_found' | 'access_denied'; reason: string }

export interface CreateSubBotToolsOptions {
  maxDepth?: number
  createSubBot: (input: {
    callerBotId: string
    name: string
    about: string
    backend?: BotBackendKind
    harnessId?: BotCliHarnessId | null
    cliModel?: string | null
    cliReasoningEffort?: string | null
    model?: AiModelRef | null
    reasoningEffort?: AiReasoningEffort | null
  }) => Promise<CreateSubBotResult>
  getBotStatus: (input: { callerBotId: string; targetBotId: string }) => Promise<GetSubBotStatusResult>
  listBots: (input: { callerBotId: string; scope: ListBotsScope }) => Promise<ListSubBotsResult>
  stopSubBot: (input: { callerBotId: string; targetBotId: string }) => Promise<StopSubBotResult>
}

function formatModelLabel(model: AiModelRef | null): string {
  return model ? `${model.provider}/${model.id}` : 'app default'
}

/** Build the four `agent-management` sub-bot and monitoring tools. */
export function createSubBotTools(options: CreateSubBotToolsOptions): BotTool[] {

  const createBotTool: BotTool = {
    name: 'create_bot',
    label: 'Create sub-bot',
    category: 'agent-management',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Create a direct sub-bot in this top-level bot’s flat channel (owner-only; sub-bots cannot create sub-bots)',
    description:
      'Create a new direct sub-bot in this top-level bot’s flat channel, provisioning its home folder, generated AGENTS.md, channel membership, and database row. Defaults to the Pi SDK backend (`backend: "pi"`). Pass `backend: "cli-agent"` with `harnessId: "antigravity"` (plus optional CLI `model` and `reasoningEffort`) to create an Antigravity CLI-backed sub-bot with native multimodal/browser capabilities. Channels are flat (owner + direct sub-bots only): only top-level bots may call create_bot; sub-bots are rejected server-side.',
    parameters: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Display name for the new child bot (1–80 characters).',
        },
        about: {
          type: 'string',
          description: 'About description of the new child bot’s role, expertise, and behavior (Markdown).',
        },
        backend: {
          type: 'string',
          enum: [...BOT_BACKEND_KINDS],
          description: 'Implementation backend: "pi" (default) or "cli-agent".',
        },
        harnessId: {
          type: 'string',
          enum: [...SUPPORTED_CLI_BOT_HARNESSES],
          description: 'Required when backend is "cli-agent". Supported v1 harness: "antigravity".',
        },
        model: {
          description:
            'Optional model override. For Pi bots: { provider, id } or "provider/id" / "id". For CLI-agent bots: CLI model string passed via --model (e.g. "gemini-2.5-pro").',
          oneOf: [
            { type: 'string' },
            {
              type: 'object',
              properties: {
                provider: { type: 'string' },
                id: { type: 'string' },
              },
              required: ['provider', 'id'],
              additionalProperties: false,
            },
          ],
        },
        reasoningEffort: {
          type: 'string',
          description: `Optional reasoning/thinking effort. For Antigravity CLI bots: ${ANTIGRAVITY_CLI_REASONING_EFFORTS.join(' | ')}.`,
        },
      },
      required: ['name', 'about'],
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      return typeof params.name === 'string' ? params.name.trim() : ''
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) {
        return { text: 'Aborted.', details: { created: false, aborted: true }, isError: true }
      }
      const params = asRecord(args)
      const name = typeof params.name === 'string' ? params.name.trim() : ''
      const nameErr = botNameError(name)
      if (nameErr) {
        return { text: nameErr, details: { created: false, code: 'invalid_args' }, isError: true }
      }
      if (params.about !== undefined && typeof params.about !== 'string') {
        return { text: 'Invalid "about" argument: expected a string.', details: { created: false, code: 'invalid_args' }, isError: true }
      }
      const about = typeof params.about === 'string' ? params.about : ''

      const rawBackend = params.backend === undefined || params.backend === null || params.backend === '' ? 'pi' : params.backend
      const isCli = rawBackend === 'cli-agent'

      if (isCli && params.model !== undefined && params.model !== null && typeof params.model !== 'string') {
        return {
          text: 'For CLI-backed bots, "model" must be a CLI model string (e.g. "gemini-2.5-pro"), not a { provider, id } object.',
          details: { created: false, code: 'invalid_args' },
          isError: true,
        }
      }

      const backendCheck = validateBotBackendCreateConfig({
        backend: rawBackend,
        harnessId: params.harnessId,
        cliModel: isCli ? params.model : undefined,
        cliReasoningEffort: isCli ? params.reasoningEffort : undefined,
      })
      if (!backendCheck.ok) {
        return {
          text: backendCheck.error,
          details: { created: false, code: 'invalid_args' },
          isError: true,
        }
      }

      let piModel: AiModelRef | null = null
      let piReasoningEffort: AiReasoningEffort | null = null
      if (backendCheck.backend === 'pi') {
        const parsedModel = parseCreateBotModelArg(params.model)
        if (!parsedModel.ok) {
          return { text: parsedModel.reason, details: { created: false, code: 'invalid_args' }, isError: true }
        }
        piModel = parsedModel.model
        if (params.reasoningEffort !== undefined && params.reasoningEffort !== null && params.reasoningEffort !== '') {
          const valid = validReasoningEffort(params.reasoningEffort)
          if (!valid) {
            return {
              text: `Invalid reasoningEffort "${String(params.reasoningEffort)}" for Pi bot.`,
              details: { created: false, code: 'invalid_args' },
              isError: true,
            }
          }
          piReasoningEffort = valid
        }
      }

      const result = await options.createSubBot({
        callerBotId: ctx.botId,
        name,
        about,
        backend: backendCheck.backend,
        harnessId: backendCheck.cliHarnessId,
        cliModel: backendCheck.cliModel,
        cliReasoningEffort: backendCheck.cliReasoningEffort,
        model: piModel,
        reasoningEffort: piReasoningEffort,
      })
      if (!result.ok) {
        return {
          text: result.reason,
          details: { created: false, code: result.code, reason: result.reason },
          isError: true,
        }
      }

      const backendNote =
        result.bot.backend === 'cli-agent'
          ? `, backend: cli-agent (${result.bot.cliHarnessId}${result.bot.cliModel ? `, model: ${result.bot.cliModel}` : ''}${result.bot.cliReasoningEffort ? `, effort: ${result.bot.cliReasoningEffort}` : ''})`
          : ''

      return {
        text: `Created child sub-bot "${result.bot.name}" (id: ${result.bot.id}, parent: ${result.bot.parentBotId}, depth: ${result.bot.depth}${backendNote}, home: ${result.bot.homeDir}).`,
        activityDetail: `${result.bot.name} (${result.bot.id})`,
        details: { created: true, bot: result.bot },
      }
    },
  }

  const botStatusTool: BotTool = {
    name: 'bot_status',
    label: 'Bot status',
    category: 'agent-management',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'Check a same-channel member’s state (running/idle, last message, unread)',
    description:
      'Inspect the current state of another member in this bot’s channel (the channel owner or a direct sub-bot): whether it is running or idle, its last message preview and timestamp, unread count, queued messages, role, and model. Scoped strictly to members of the caller’s channel.',
    parameters: {
      type: 'object',
      properties: {
        botId: {
          type: 'string',
          description: 'The ID of the channel member to inspect.',
        },
      },
      required: ['botId'],
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      return typeof params.botId === 'string' ? params.botId.trim() : ''
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) {
        return { text: 'Aborted.', details: { aborted: true }, isError: true }
      }
      const params = asRecord(args)
      const targetBotId = typeof params.botId === 'string' ? params.botId.trim() : ''
      if (!targetBotId) {
        return { text: 'Provide a non-empty target botId.', details: { code: 'invalid_args' }, isError: true }
      }
      const result = await options.getBotStatus({ callerBotId: ctx.botId, targetBotId })
      if (!result.ok) {
        return {
          text: result.reason,
          details: { code: result.code, reason: result.reason },
          isError: true,
        }
      }
      const s = result.status
      const roleLabel = s.parentBotId === null ? 'Channel owner' : 'Sub-bot'
      const lines = [
        `${roleLabel} "${s.name}" (${s.id})`,
        `- State: ${s.state}${s.compacting ? ' (compacting)' : ''}${s.waitingApproval ? ' (waiting for approval)' : ''}`,
        `- Parent: ${s.parentBotId ?? 'none'} (depth ${s.depth})`,
        `- Unread: ${s.unread}`,
        `- Queued: ${s.queuedCount}`,
        `- Model: ${formatModelLabel(s.model)}`,
        `- Last message: ${s.lastMessage ? `${s.lastMessage}${s.lastMessageAt ? ` (${new Date(s.lastMessageAt).toISOString()})` : ''}` : 'none'}`,
      ]
      return {
        text: lines.join('\n'),
        details: { status: s },
      }
    },
  }

  const listBotsTool: BotTool = {
    name: 'list_bots',
    label: 'List bots',
    category: 'agent-management',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'List channel members (owner/sub-bots) or messageable top-level peer bots and their status',
    description:
      'List bots visible to this caller by scope: "channel" (default: other members of this flat channel — direct sub-bots for the owner, or owner + fellow sub-bots for a sub-bot; message them via post_channel_message for channel communication, or message_bot directly between parent and direct sub-bot), "children" / "descendants" (direct sub-bots of a top-level owner), "peers" (other top-level bots messageable via message_bot for top-level callers; same-channel members for sub-bots with zero cross-channel discovery), or "all" (all reachable bots). Shows ID, name, role, running/idle state, waiting-approval tag, unread count, and last message.',
    parameters: {
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          enum: ['channel', 'children', 'descendants', 'peers', 'all'],
          description:
            'Which bots to list: "channel" (default, same-channel roster), "children", "descendants", "peers" (other top-level bots for owners; same-channel members for sub-bots), or "all" (all messageable bots).',
        },
        includeDescendants: {
          type: 'boolean',
          description: 'Deprecated alias for scope: "descendants" when true (ignored if scope is provided).',
        },
      },
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      if (params.scope === 'channel') return 'channel'
      if (params.scope === 'peers') return 'peers'
      if (params.scope === 'all') return 'all'
      if (params.scope === 'descendants') return 'all descendants'
      if (params.scope === 'children') return 'children'
      return params.includeDescendants ? 'all descendants' : 'channel'
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) {
        return { text: 'Aborted.', details: { aborted: true }, isError: true }
      }
      const params = asRecord(args)
      const resolved = resolveListBotsScope(params)
      if (!resolved.ok) {
        return {
          text: resolved.reason,
          details: { code: 'invalid_args', reason: resolved.reason },
          isError: true,
        }
      }
      const scope = resolved.scope
      const result = await options.listBots({ callerBotId: ctx.botId, scope })
      if (!result.ok) {
        return {
          text: result.reason,
          details: { code: result.code, reason: result.reason },
          isError: true,
        }
      }
      if (result.bots.length === 0) {
        let emptyText: string
        if ((scope === 'children' || scope === 'descendants') && result.callerIsSubBot) {
          emptyText =
            'Sub-bots cannot have child sub-bots in flat channels. Use list_bots (scope: "channel") to view channel members.'
        } else if (scope === 'channel') {
          emptyText = 'No other members in this channel.'
        } else if (scope === 'peers' && result.callerIsSubBot) {
          emptyText = 'No other members in this channel.'
        } else if (scope === 'peers') {
          emptyText = 'No peer bots found.'
        } else if (scope === 'all' && result.callerIsSubBot) {
          emptyText = 'No other channel members found.'
        } else if (scope === 'all') {
          emptyText = 'No peer or sub-bot members found.'
        } else if (scope === 'descendants') {
          emptyText = 'This bot has no sub-bots.'
        } else {
          emptyText = 'This bot has no child sub-bots.'
        }
        return {
          text: emptyText,
          details: { scope, count: 0, bots: [] },
        }
      }
      const lines = result.bots.map((b) => {
        const last = b.lastMessage ? `last: "${b.lastMessage}"` : 'no messages yet'
        const approvalTag = b.waitingApproval ? ', waiting approval' : ''
        const relation =
          b.depth === 0 ? (result.callerIsSubBot ? 'channel owner' : 'peer') : `sub-bot (depth ${b.depth})`
        return `- ${b.name} (${b.id}) — ${relation}, ${b.state}${approvalTag}, unread: ${b.unread}, ${last}`
      })
      const singular =
        scope === 'channel'
          ? 'channel member'
          : scope === 'peers'
            ? result.callerIsSubBot
              ? 'channel member'
              : 'peer bot'
            : scope === 'all'
              ? 'bot'
              : 'sub-bot'
      const plural =
        scope === 'channel'
          ? 'channel members'
          : scope === 'peers'
            ? result.callerIsSubBot
              ? 'channel members'
              : 'peer bots'
            : scope === 'all'
              ? 'bots'
              : 'sub-bots'
      return {
        text: `Found ${result.bots.length} ${result.bots.length === 1 ? singular : plural}:\n${lines.join('\n')}`,
        details: { scope, count: result.bots.length, bots: result.bots },
      }
    },
  }

  const stopBotTool: BotTool = {
    name: 'stop_bot',
    label: 'Stop sub-bot',
    category: 'agent-management',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Abort a live run on one of this channel owner’s direct sub-bots (owner-only)',
    description:
      'Abort an active live run on one of this channel owner’s direct sub-bots. Management is owner-only: sub-bots cannot stop other bots.',
    parameters: {
      type: 'object',
      properties: {
        botId: {
          type: 'string',
          description: 'The ID of the descendant sub-bot whose live run should be stopped.',
        },
      },
      required: ['botId'],
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      return typeof params.botId === 'string' ? params.botId.trim() : ''
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) {
        return { text: 'Aborted.', details: { stopped: false, aborted: true }, isError: true }
      }
      const params = asRecord(args)
      const targetBotId = typeof params.botId === 'string' ? params.botId.trim() : ''
      if (!targetBotId) {
        return { text: 'Provide a non-empty target botId.', details: { stopped: false, code: 'invalid_args' }, isError: true }
      }
      const result = await options.stopSubBot({ callerBotId: ctx.botId, targetBotId })
      if (!result.ok) {
        return {
          text: result.reason,
          details: { stopped: false, code: result.code, reason: result.reason },
          isError: true,
        }
      }
      return {
        text: result.wasRunning
          ? `Stopped live run for sub-bot "${result.botName}" (${result.botId}).`
          : `Sub-bot "${result.botName}" (${result.botId}) is already idle.`,
        activityDetail: `${result.botName} (${result.botId})${result.wasRunning ? '' : ' (idle)'}`,
        details: {
          stopped: result.wasRunning,
          botId: result.botId,
          botName: result.botName,
          wasRunning: result.wasRunning,
        },
      }
    },
  }

  return [createBotTool, botStatusTool, listBotsTool, stopBotTool]
}

/** Register the four `agent-management` sub-bot and monitoring tools into `registry`. */
export function registerSubBotTools(registry: BotToolRegistry, options: CreateSubBotToolsOptions): void {
  registry.registerAll(createSubBotTools(options))
}
