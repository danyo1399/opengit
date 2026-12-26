/**
 * Sub-bots and monitoring: parentage helpers, depth/descendant guardrails,
 * notify-on-settle summary formatting, and the four `agent-management` tools
 * registered into `BotToolRegistry`:
 * - `create_bot(name, about, model?)` — depth-capped
 * - `bot_status(botId)` — inspect descendant state (running/idle/last message/unread)
 * - `list_bots(scope?)` — list children (default), descendants, messageable peers, or all
 * - `stop_bot(botId)` — abort a live descendant run
 */
import { botNameError, DEFAULT_BOT_MAX_SUB_BOT_DEPTH } from '../shared/bots'
import type { AiModelRef } from '../shared/types'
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

export type ListBotsScope = 'children' | 'descendants' | 'peers' | 'all'

const LIST_BOTS_SCOPES: readonly ListBotsScope[] = ['children', 'descendants', 'peers', 'all']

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
      reason: 'Invalid scope. Must be one of "children", "descendants", "peers", or "all".',
    }
  }
  if (args.includeDescendants) {
    return { ok: true, scope: 'descendants' }
  }
  return { ok: true, scope: 'children' }
}

export type ListBotsByScopeResult<T extends BotParentageNode> =
  | { ok: true; callerIsSubBot: boolean; bots: Array<T & { depth: number }> }
  | { ok: false; code: 'not_found'; reason: string }

/** List bots visible to `callerBotId` for the given `list_bots` scope, preserving list order. */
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
  const result: Array<T & { depth: number }> = []
  switch (scope) {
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
      if (!callerIsSubBot) {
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

/** Enforce the v1 sub-bot creation depth cap (default: 2 levels beneath root). */
export function canCreateSubBot(
  callerBotId: string,
  bots: ReadonlyArray<BotParentageNode>,
  maxDepth: number = DEFAULT_BOT_MAX_SUB_BOT_DEPTH,
): BotCreationCheckResult {
  const callerDepth = getBotDepth(callerBotId, bots)
  if (callerDepth < 0) {
    return {
      allowed: false,
      code: 'not_found',
      reason: `Cannot create sub-bot: caller bot "${callerBotId}" does not exist.`,
    }
  }
  const normalizedMax = Math.max(0, Math.floor(maxDepth))
  const nextDepth = callerDepth + 1
  if (nextDepth > normalizedMax) {
    return {
      allowed: false,
      code: 'depth_cap',
      reason: `Cannot create sub-bot: maximum sub-bot creation depth of ${normalizedMax} levels reached (caller is at depth ${callerDepth}).`,
    }
  }
  return { allowed: true, callerDepth, nextDepth }
}

/** Enforce that a bot can only inspect or stop its own strict descendants. */
export function canBotManageDescendant(
  callerBotId: string,
  targetBotId: string,
  bots: ReadonlyArray<BotParentageNode>,
  action: 'stop' | 'inspect',
): BotAccessCheckResult {
  const byId = buildNodeMap(bots)
  if (!byId.has(callerBotId)) {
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
      reason: `Cannot ${action} self ("${targetBotId}"). Only descendant sub-bots may be managed.`,
    }
  }
  if (!isDescendantBot(callerBotId, targetBotId, bots)) {
    return {
      allowed: false,
      code: 'access_denied',
      reason: `Access denied: cannot ${action} "${target.name || targetBotId}" (${targetBotId}) because it is not a descendant of this bot.`,
    }
  }
  return { allowed: true }
}

/**
 * Enforce descendant-only access for sub-bot messaging while preserving #62
 * peer messaging between top-level bots (`parentBotId === null`).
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
  // Sub-bots may only message their own descendants.
  if (sender.parentBotId !== null) {
    if (!isDescendantBot(senderBotId, targetBotId, bots)) {
      return {
        allowed: false,
        code: 'access_denied',
        reason: `Access denied: sub-bot "${sender.name || senderBotId}" can only message its own descendants, not "${target.name || targetBotId}" (${targetBotId}).`,
      }
    }
    return { allowed: true }
  }
  // Top-level bots may message top-level peers or their own descendants, not another bot's sub-bots.
  if (target.parentBotId !== null && !isDescendantBot(senderBotId, targetBotId, bots)) {
    return {
      allowed: false,
      code: 'access_denied',
      reason: `Access denied: cannot message sub-bot "${target.name || targetBotId}" (${targetBotId}) because it is not a descendant of this bot.`,
    }
  }
  return { allowed: true }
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
    model?: AiModelRef | null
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
  const maxDepth = options.maxDepth ?? DEFAULT_BOT_MAX_SUB_BOT_DEPTH

  const createBotTool: BotTool = {
    name: 'create_bot',
    label: 'Create sub-bot',
    category: 'agent-management',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: `Create a child sub-bot with its own home folder and About text (max depth ${maxDepth})`,
    description: `Create a new child sub-bot with this bot as its parent, provisioning its home folder, generated AGENTS.md, and database row. Creation depth is capped at ${maxDepth} levels.`,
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
        model: {
          description: 'Optional model override as { provider, id } or a string like "provider/id" or "id".',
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
      const parsedModel = parseCreateBotModelArg(params.model)
      if (!parsedModel.ok) {
        return { text: parsedModel.reason, details: { created: false, code: 'invalid_args' }, isError: true }
      }

      const result = await options.createSubBot({
        callerBotId: ctx.botId,
        name,
        about,
        model: parsedModel.model,
      })
      if (!result.ok) {
        return {
          text: result.reason,
          details: { created: false, code: result.code, reason: result.reason },
          isError: true,
        }
      }

      return {
        text: `Created child sub-bot "${result.bot.name}" (id: ${result.bot.id}, parent: ${result.bot.parentBotId}, depth: ${result.bot.depth}, home: ${result.bot.homeDir}).`,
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
    promptSnippet: 'Check a descendant sub-bot’s state (running/idle, last message, unread)',
    description:
      'Inspect the current state of one of this bot’s descendants: whether it is running or idle, its last message preview and timestamp, unread count, queued messages, depth, and model. You may only inspect your own descendants.',
    parameters: {
      type: 'object',
      properties: {
        botId: {
          type: 'string',
          description: 'The ID of the descendant sub-bot to inspect.',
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
      const lines = [
        `Sub-bot "${s.name}" (${s.id})`,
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
    promptSnippet: 'List child/descendant sub-bots or messageable peer bots and their status',
    description:
      'List bots visible to this caller by scope: "children" (default, direct child sub-bots), "descendants" (all descendant sub-bots), "peers" (other top-level bots this bot can message; sub-bots receive an explanatory empty result), or "all" (messageable peers plus descendants). Shows ID, name, running/idle state, waiting-approval tag, unread count, and last message.',
    parameters: {
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          enum: ['children', 'descendants', 'peers', 'all'],
          description:
            'Which bots to list: "children" (default), "descendants", "peers" (other top-level bots for top-level callers), or "all" (peers plus descendants).',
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
      if (params.scope === 'peers') return 'peers'
      if (params.scope === 'all') return 'all'
      if (params.scope === 'descendants') return 'all descendants'
      if (params.scope === 'children') return 'children'
      return params.includeDescendants ? 'all descendants' : 'children'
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
        if (scope === 'peers' && result.callerIsSubBot) {
          emptyText = 'Sub-bots cannot message peer bots. Use list_bots (scope: "children" or "descendants") to list your descendants.'
        } else if (scope === 'peers') {
          emptyText = 'No peer bots found.'
        } else if (scope === 'all' && result.callerIsSubBot) {
          emptyText = 'No messageable bots found (sub-bots can only message their own descendants, and this bot has no descendant sub-bots).'
        } else if (scope === 'all') {
          emptyText = 'No peer or descendant bots found.'
        } else if (scope === 'descendants') {
          emptyText = 'This bot has no descendant sub-bots.'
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
        const relation = b.depth === 0 ? 'peer' : `depth ${b.depth}`
        return `- ${b.name} (${b.id}) — ${relation}, ${b.state}${approvalTag}, unread: ${b.unread}, ${last}`
      })
      const singular = scope === 'peers' ? 'peer bot' : scope === 'all' ? 'bot' : 'sub-bot'
      const plural = scope === 'peers' ? 'peer bots' : scope === 'all' ? 'bots' : 'sub-bots'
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
    promptSnippet: 'Abort a live run on one of this bot’s descendants',
    description:
      'Abort an active live run on one of this bot’s descendant sub-bots. You may only stop your own descendants.',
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
