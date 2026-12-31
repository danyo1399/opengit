/**
 * Unit & manager integration tests for unified `@handle` bot addressing (#204):
 * - Resolver matrix (`@id`, bare id, `@slug`, bare slug, whitespace/at-most-one-`@`/case/diacritics/punctuation,
 *   >64-char names up to 80 chars, empty emoji/CJK slugs, canonical ID precedence, shadowed & ambiguous aliases,
 *   legacy `bot-<10hex>` + coolname IDs, post-rename invalidation of old name slugs).
 * - Scope-before-resolution security (out-of-scope foreign sub-bots & cross-channel peers return generic `not_found`
 *   with zero name/ID leakage and zero ambiguity/shadow leakage; visible-set cross-tool hints and self errors preserved).
 * - Policy pre-checks + handlers + `communicationGuard` canonical-ID parity across mixed alias spellings.
 * - Owner-scoped tools (`update_bot`, `add_rule`, `list_rules`, `bot_attachment_add`, `list_tasks`, `list_routines`,
 *   `list_workflows`) accepting `@handle` targets.
 * - Channel mention resolution, longest-first extraction with `-` non-boundary and Markdown code-span skipping,
 *   rename projection (`@<old-slug>` -> `@<new-slug>`, never rewriting `@<id>`), and channel search matching.
 * - `list_bots` / `bot_status` / `get_bot` additive handle metadata & text presentation + `AGENTS.md` handles.
 */
import { existsSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type {
  AgentChatSessionEvent,
  AgentChatSessionHandle,
  AiBackend,
  CreateChatSessionOptions,
} from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { openBotsDb } from '../src/main/botsDb'
import {
  canBotRespondToDirectSender,
  matchesBotSearchTerms,
  queryBotForGet,
  queryBotsForList,
  resolveOwnedTargetBot,
  type BotProfileSnapshot,
  type SubBotStatusSnapshot,
} from '../src/main/botSubBots'
import { BotToolRegistry } from '../src/main/botToolRegistry'
import { toolSummary, type AgentModelInfo } from '../src/shared/agentChat'
import {
  computeBotHandleMetadata,
  deriveBotNameSlug,
  formatBotHandle,
  formatBotHandleDisplay,
  formatBotNameHandle,
  listHandleScopeCandidates,
  listVisibleBotsForCaller,
  matchesTeamEventSearch,
  projectTeamMessageText,
  renderBotAgentsMd,
  resolveBotTarget,
  resolveTeamMentionFromText,
  resolveTeamMessageMentions,
  resolveTeamMessageTarget,
  resolveExplicitTeamMention,
  type BotTeamEvent,
  type BotHandleNode,
} from '../src/shared/bots'

const TEST_MODEL: AgentModelInfo = {
  provider: 'standin',
  providerName: 'Stand-in',
  id: 'test-model',
  name: 'Test Model',
  images: false,
}

const tempDirs: string[] = []
const closeables: Array<() => void | Promise<void>> = []

async function makeTempDir(prefix = 'opengit-bot-handles-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (closeables.length > 0) {
    const fn = closeables.pop()!
    await fn()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

async function waitFor<T>(fn: () => T | Promise<T>, predicate: (value: T) => boolean, timeoutMs = 5_000): Promise<T> {
  const start = Date.now()
  let last!: T
  while (Date.now() - start < timeoutMs) {
    last = await fn()
    if (predicate(last)) return last
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms (last=${JSON.stringify(last)})`)
}

interface FakeToolResult {
  text: string
  details?: unknown
  isError: boolean
  blocked?: boolean
}

function createFakeBotBackend(opts: {
  onPrompt: (ctx: {
    sessionId: string
    message: string
    emit: (event: AgentChatSessionEvent) => void
    callTool: (toolName: string, input: Record<string, unknown>) => Promise<FakeToolResult>
  }) => Promise<void> | void
}) {
  let tcSeq = 0
  const backend: AiBackend = {
    async listCatalogProviders() {
      return []
    },
    async listAvailableModels() {
      return [TEST_MODEL]
    },
    async listChatModels() {
      return [TEST_MODEL]
    },
    async resolveModel() {
      return TEST_MODEL
    },
    async complete() {
      throw new Error('not implemented')
    },
    async runReadOnlyTask() {
      throw new Error('not implemented')
    },
    async syncSettings() {},
    async createChatSession(sessionOptions: CreateChatSessionOptions) {
      const sessionId = sessionOptions.sessionId ?? 'session'
      let streaming = false
      const listeners = new Set<(event: AgentChatSessionEvent) => void>()
      const emit = (event: AgentChatSessionEvent) => {
        for (const fn of [...listeners]) fn(event)
      }
      const sessionFile = sessionOptions.sessionFile
      if (sessionFile && !existsSync(sessionFile)) {
        await fs.mkdir(path.dirname(sessionFile), { recursive: true })
        await fs.writeFile(sessionFile, '', 'utf8')
      }
      const callTool = async (toolName: string, input: Record<string, unknown>): Promise<FakeToolResult> => {
        const toolCallId = `tc-${++tcSeq}`
        const decision = await sessionOptions.beforeToolCall({ toolCallId, toolName, input })
        if (decision?.block) {
          emit({ type: 'tool_start', id: toolCallId, name: toolName, summary: toolSummary(toolName, input) })
          emit({ type: 'tool_end', id: toolCallId, isError: true, output: decision.reason })
          return { text: decision.reason, isError: true, blocked: true }
        }
        const tool = (sessionOptions.toolSet?.customTools ?? sessionOptions.customTools ?? []).find(
          (item) => item.name === toolName,
        )
        if (!tool) return { text: `Unknown tool ${toolName}`, isError: true }
        emit({ type: 'tool_start', id: toolCallId, name: toolName, summary: toolSummary(toolName, input) })
        const res = await tool.execute(input)
        emit({ type: 'tool_end', id: toolCallId, isError: Boolean(res.isError), output: res.text })
        return { text: res.text, details: res.details, isError: Boolean(res.isError) }
      }
      const handle: AgentChatSessionHandle = {
        get model() {
          return TEST_MODEL
        },
        get isStreaming() {
          return streaming
        },
        get sessionFile() {
          return sessionFile
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        async prepareAttachments() {
          return { text: '', images: [], shown: [] }
        },
        async prompt(message) {
          streaming = true
          try {
            await opts.onPrompt({ sessionId, message, emit, callTool })
          } finally {
            streaming = false
          }
        },
        async compact() {
          return { summary: 'Compacted summary', tokensBefore: 5000 }
        },
        async steer() {},
        async abort() {},
        async setModel() {
          return TEST_MODEL
        },
        async syncModel() {},
        dispose() {
          listeners.clear()
        },
      }
      return handle
    },
    shutdown() {},
  }
  return { backend }
}

describe('Shared handle primitives & metadata (FR-75)', () => {
  it('derives dynamic name slugs via shared slug() without 64-char truncation and emits null for empty slugs', () => {
    expect(deriveBotNameSlug('Software Architect')).toBe('software-architect')
    expect(deriveBotNameSlug('QA / Release')).toBe('qa-release')
    expect(deriveBotNameSlug('Café & Résumé Bot')).toBe('cafe-resume-bot')
    expect(formatBotNameHandle('Software Architect')).toBe('@software-architect')
    expect(formatBotHandle('mottled-crab')).toBe('@mottled-crab')
    expect(formatBotHandle('bot-1a2b3c4d5e')).toBe('@bot-1a2b3c4d5e')

    // Emoji-only and CJK-only names produce empty slug -> nameHandle: null
    expect(deriveBotNameSlug('🔥🚀')).toBeNull()
    expect(formatBotNameHandle('🔥🚀')).toBeNull()
    expect(deriveBotNameSlug('アシスタント')).toBeNull()
    expect(formatBotNameHandle('アシスタント')).toBeNull()

    // Long 80-char display name is NOT truncated to 64 chars
    const longName = 'Principal Distributed Systems Reliability And Platform Architecture Coordinator!'
    expect(longName.length).toBe(80)
    const longSlug = deriveBotNameSlug(longName)!
    expect(longSlug.length).toBeGreaterThan(64)
    expect(longSlug).toBe('principal-distributed-systems-reliability-and-platform-architecture-coordinator')
  })

  it('computes unambiguous, shadowed, ambiguous, own-ID, and empty-slug handle metadata strictly within visible bots', () => {
    const bots: BotHandleNode[] = [
      { id: 'mottled-crab', name: 'Software Architect', parentBotId: null },
      { id: 'bot-1a2b3c4d5e', name: '🔥', parentBotId: null },
      { id: 'alpha', name: 'Primary', parentBotId: null },
      { id: 'brisk-owl', name: 'Alpha', parentBotId: null }, // slug 'alpha' shadowed by bot 'alpha'
      { id: 'amber-fox', name: 'Helper', parentBotId: null }, // ambiguous with 'keen-otter'
      { id: 'keen-otter', name: 'Helper', parentBotId: null },
      { id: 'swift-lynx', name: 'Swift Lynx', parentBotId: null }, // own slug equals own ID
      { id: 'foreign-sub', name: 'Software Architect', parentBotId: 'alpha' }, // invisible to mottled-crab
    ]

    const visibleToCrab = listVisibleBotsForCaller('mottled-crab', bots)
    expect(visibleToCrab.some((b) => b.id === 'foreign-sub')).toBe(false)

    // Normal unique slug (not affected by invisible foreign sub-bot with identical name!)
    const crabMeta = computeBotHandleMetadata(bots[0], visibleToCrab)
    expect(crabMeta).toEqual({
      handle: '@mottled-crab',
      nameHandle: '@software-architect',
      handles: ['@software-architect', '@mottled-crab'],
      nameHandleShadowed: false,
      nameHandleAmbiguous: false,
    })
    expect(formatBotHandleDisplay(bots[0], crabMeta)).toBe('@software-architect / @mottled-crab')

    // Emoji-only empty slug -> legacy bot-<10hex> handle only
    const emojiMeta = computeBotHandleMetadata(bots[1], visibleToCrab)
    expect(emojiMeta).toEqual({
      handle: '@bot-1a2b3c4d5e',
      nameHandle: null,
      handles: ['@bot-1a2b3c4d5e'],
      nameHandleShadowed: false,
      nameHandleAmbiguous: false,
    })
    expect(formatBotHandleDisplay(bots[1], emojiMeta)).toBe('@bot-1a2b3c4d5e')

    // Shadowed alias: slug 'alpha' equals another visible bot's canonical ID -> null, flagged, not advertised
    const shadowedMeta = computeBotHandleMetadata(bots[3], visibleToCrab)
    expect(shadowedMeta).toEqual({
      handle: '@brisk-owl',
      nameHandle: null,
      handles: ['@brisk-owl'],
      nameHandleShadowed: true,
      nameHandleAmbiguous: false,
    })
    expect(formatBotHandleDisplay(bots[3], shadowedMeta)).toBe('@brisk-owl')

    // Ambiguous alias: two visible bots named 'Helper' -> null, flagged, not advertised
    const ambigMeta = computeBotHandleMetadata(bots[4], visibleToCrab)
    expect(ambigMeta).toEqual({
      handle: '@amber-fox',
      nameHandle: null,
      handles: ['@amber-fox'],
      nameHandleShadowed: false,
      nameHandleAmbiguous: true,
    })
    expect(formatBotHandleDisplay(bots[4], ambigMeta)).toBe('@amber-fox')

    // Own-ID match: deduplicated, neither shadowed nor ambiguous
    const ownIdMeta = computeBotHandleMetadata(bots[6], visibleToCrab)
    expect(ownIdMeta).toEqual({
      handle: '@swift-lynx',
      nameHandle: '@swift-lynx',
      handles: ['@swift-lynx'],
      nameHandleShadowed: false,
      nameHandleAmbiguous: false,
    })
    expect(formatBotHandleDisplay(bots[6], ownIdMeta)).toBe('@swift-lynx')

    // Legacy bot named 'All' (reserved @all broadcast token): formatBotNameHandle & formatBotHandleDisplay suppress @all
    expect(formatBotNameHandle('All')).toBeNull()
    expect(formatBotNameHandle('  ALL!  ')).toBeNull()
    expect(formatBotNameHandle('🤖✨')).toBeNull()
    expect(formatBotNameHandle('QA Bot')).toBe('@qa-bot')
    expect(formatBotHandleDisplay({ id: 'swift-lynx', name: 'All' })).toBe('@swift-lynx')
    expect(formatBotHandleDisplay({ id: 'swift-lynx', name: '🤖✨' })).toBe('@swift-lynx')
    const legacyAllNode = { id: 'legacy-all', name: 'All', parentBotId: null }
    const legacyAllMeta = computeBotHandleMetadata(legacyAllNode, [legacyAllNode])
    expect(legacyAllMeta).toEqual({
      handle: '@legacy-all',
      nameHandle: null,
      handles: ['@legacy-all'],
      nameHandleShadowed: false,
      nameHandleAmbiguous: false,
    })
  })
})

describe('Shared resolveBotTarget() matrix & scope-before-resolution security (FR-75, TR-64)', () => {
  const bots: BotHandleNode[] = [
    { id: 'mottled-crab', name: 'Owner Lead', parentBotId: null },
    { id: 'calm-heron', name: 'QA / Release', parentBotId: 'mottled-crab' },
    { id: 'bot-1a2b3c4d5e', name: 'Café Bot', parentBotId: 'mottled-crab' },
    { id: 'emoji-sub', name: '🔥', parentBotId: 'mottled-crab' },
    { id: 'peer-arch', name: 'Software Architect', parentBotId: null },
    { id: 'brisk-owl', name: 'Peer Arch', parentBotId: null }, // slug 'peer-arch' shadowed by peer-arch's canonical ID
    { id: 'dup-1', name: 'Worker', parentBotId: null },
    { id: 'dup-2', name: 'Worker', parentBotId: null },
    { id: 'secret-sub', name: 'Secret Billing Sub', parentBotId: 'peer-arch' }, // foreign sub-bot
    { id: 'qa-release', name: 'Foreign Collision', parentBotId: 'peer-arch' }, // foreign sub-bot whose ID matches calm-heron's slug!
  ]

  it('resolves @id, bare id, @slug, bare slug with case/diacritics/punctuation, coolnames, and legacy IDs', () => {
    // Coolname ID with and without @, mixed case, whitespace
    expect(resolveBotTarget({ callerBotId: 'mottled-crab', ref: '@calm-heron', bots, scope: 'direct_message' })).toMatchObject({
      ok: true,
      botId: 'calm-heron',
      handle: '@calm-heron',
      aliasKind: 'id',
    })
    expect(resolveBotTarget({ callerBotId: 'mottled-crab', ref: '  CALM-HERON  ', bots, scope: 'direct_message' })).toMatchObject({
      ok: true,
      botId: 'calm-heron',
      aliasKind: 'id',
    })

    // Punctuated name slug (@qa-release and bare qa-release) — NOT shadowed by invisible foreign sub-bot with id 'qa-release'!
    expect(resolveBotTarget({ callerBotId: 'mottled-crab', ref: '@qa-release', bots, scope: 'direct_message' })).toMatchObject({
      ok: true,
      botId: 'calm-heron',
      aliasKind: 'name_slug',
    })
    expect(resolveBotTarget({ callerBotId: 'mottled-crab', ref: 'QA-RELEASE', bots, scope: 'direct_message' })).toMatchObject({
      ok: true,
      botId: 'calm-heron',
      aliasKind: 'name_slug',
    })

    // Legacy bot-<10hex> ID and diacritic name slug
    expect(resolveBotTarget({ callerBotId: 'mottled-crab', ref: '@bot-1a2b3c4d5e', bots, scope: 'direct_message' })).toMatchObject({
      ok: true,
      botId: 'bot-1a2b3c4d5e',
      aliasKind: 'id',
    })
    expect(resolveBotTarget({ callerBotId: 'mottled-crab', ref: '@cafe-bot', bots, scope: 'direct_message' })).toMatchObject({
      ok: true,
      botId: 'bot-1a2b3c4d5e',
      aliasKind: 'name_slug',
    })
    expect(resolveBotTarget({ callerBotId: 'mottled-crab', ref: '@CAFÉ-BOT', bots, scope: 'direct_message' })).toMatchObject({
      ok: true,
      botId: 'bot-1a2b3c4d5e',
      aliasKind: 'name_slug',
    })

    // Emoji-only bot resolves ONLY by @id / bare id
    expect(resolveBotTarget({ callerBotId: 'mottled-crab', ref: '@emoji-sub', bots, scope: 'direct_message' })).toMatchObject({
      ok: true,
      botId: 'emoji-sub',
      aliasKind: 'id',
    })
    expect(resolveBotTarget({ callerBotId: 'mottled-crab', ref: '@🔥', bots, scope: 'direct_message' })).toMatchObject({
      ok: false,
      code: 'not_found',
    })

    // Double leading '@' is NOT stripped twice; bare '@' and empty strings fail invalid_args
    expect(resolveBotTarget({ callerBotId: 'mottled-crab', ref: '@@calm-heron', bots, scope: 'direct_message' })).toMatchObject({
      ok: false,
      code: 'not_found',
    })
    expect(resolveBotTarget({ callerBotId: 'mottled-crab', ref: '@', bots, scope: 'direct_message' })).toMatchObject({
      ok: false,
      code: 'invalid_args',
    })
    expect(resolveBotTarget({ callerBotId: 'mottled-crab', ref: '   ', bots, scope: 'direct_message' })).toMatchObject({
      ok: false,
      code: 'invalid_args',
    })
  })

  it('enforces canonical ID precedence over name slug, reports ambiguity with @id candidates, and drops old slugs after rename', () => {
    // Canonical ID 'peer-arch' beats brisk-owl's name slug 'peer-arch'
    expect(resolveBotTarget({ callerBotId: 'mottled-crab', ref: '@peer-arch', bots, scope: 'direct_message' })).toMatchObject({
      ok: true,
      botId: 'peer-arch',
      aliasKind: 'id',
    })
    // brisk-owl is still reachable by its own canonical ID
    expect(resolveBotTarget({ callerBotId: 'mottled-crab', ref: '@brisk-owl', bots, scope: 'direct_message' })).toMatchObject({
      ok: true,
      botId: 'brisk-owl',
      aliasKind: 'id',
    })

    // Duplicate name slug '@worker' returns ambiguous_target listing candidate @ids
    const ambig = resolveBotTarget({ callerBotId: 'mottled-crab', ref: '@worker', bots, scope: 'direct_message' })
    expect(ambig.ok).toBe(false)
    if (!ambig.ok) {
      expect(ambig.code).toBe('ambiguous_target')
      expect(ambig.reason).toContain('@dup-1')
      expect(ambig.reason).toContain('@dup-2')
      expect(ambig.candidates).toEqual([
        { botId: 'dup-1', name: 'Worker', handle: '@dup-1' },
        { botId: 'dup-2', name: 'Worker', handle: '@dup-2' },
      ])
    }

    // Post-rename: old name slug immediately stops resolving, new slug + stable @id resolve
    const renamedBots = bots.map((b) => (b.id === 'calm-heron' ? { ...b, name: 'Release Captain' } : b))
    expect(resolveBotTarget({ callerBotId: 'mottled-crab', ref: '@qa-release', bots: renamedBots, scope: 'direct_message' })).toMatchObject({
      ok: false,
      code: 'not_found',
    })
    expect(resolveBotTarget({ callerBotId: 'mottled-crab', ref: '@release-captain', bots: renamedBots, scope: 'direct_message' })).toMatchObject({
      ok: true,
      botId: 'calm-heron',
      aliasKind: 'name_slug',
    })
    expect(resolveBotTarget({ callerBotId: 'mottled-crab', ref: '@calm-heron', bots: renamedBots, scope: 'direct_message' })).toMatchObject({
      ok: true,
      botId: 'calm-heron',
      aliasKind: 'id',
    })
  })

  it('enforces scope-before-resolution security: zero leakage of invisible bots while preserving visible-set cross-tool hints and self checks', () => {
    // Top-level owner targeting foreign sub-bot (by ID or by @slug) across every scope -> generic not_found, zero name leak!
    for (const scope of ['direct_message', 'team_message', 'owner_manage', 'stop_sub_bot', 'inspect_team', 'visible'] as const) {
      for (const ref of ['secret-sub', '@secret-sub', '@secret-billing-sub']) {
        const res = resolveBotTarget({ callerBotId: 'mottled-crab', ref, bots, scope })
        expect(res.ok).toBe(false)
        if (!res.ok) {
          expect(res.code).toBe('not_found')
          expect(res.reason).not.toContain('Secret Billing Sub')
        }
      }
    }

    // Sub-bot targeting foreign sub-bot -> generic not_found, zero name leak!
    // Sub-bot targeting external top-level peer -> ALLOWED for direct_message, visible for get_bot,
    // and access_denied with routing hints for channel_message / inspect_channel!
    for (const ref of ['secret-sub', '@secret-sub', '@secret-billing-sub']) {
      const res = resolveBotTarget({ callerBotId: 'calm-heron', ref, bots, scope: 'direct_message' })
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.code).toBe('not_found')
        expect(res.reason).not.toContain('Secret Billing Sub')
      }
    }
    expect(resolveBotTarget({ callerBotId: 'calm-heron', ref: 'peer-arch', bots, scope: 'direct_message' })).toMatchObject({
      ok: true,
      botId: 'peer-arch',
      aliasKind: 'id',
    })
    expect(resolveBotTarget({ callerBotId: 'calm-heron', ref: '@software-architect', bots, scope: 'direct_message' })).toMatchObject({
      ok: true,
      botId: 'peer-arch',
      aliasKind: 'name_slug',
    })
    const subToPeerTeam = resolveBotTarget({
      callerBotId: 'calm-heron',
      ref: '@software-architect',
      bots,
      scope: 'team_message',
    })
    expect(subToPeerTeam).toMatchObject({ ok: false, code: 'access_denied', visibleHintKind: 'use_direct' })
    if (!subToPeerTeam.ok) {
      expect(subToPeerTeam.reason).toContain('message_bot')
    }
    const subToPeerStatus = resolveBotTarget({
      callerBotId: 'calm-heron',
      ref: '@software-architect',
      bots,
      scope: 'inspect_team',
    })
    expect(subToPeerStatus).toMatchObject({ ok: false, code: 'access_denied', visibleHintKind: 'use_get_bot' })
    if (!subToPeerStatus.ok) {
      expect(subToPeerStatus.reason).toContain('get_bot')
    }

    // Visible-set cross-tool hint: sub-bot -> visible sibling via message_bot -> access_denied + post_team_message hint
    const subToSiblingDirect = resolveBotTarget({
      callerBotId: 'calm-heron',
      ref: '@cafe-bot',
      bots,
      scope: 'direct_message',
    })
    expect(subToSiblingDirect).toMatchObject({ ok: false, code: 'access_denied', visibleHintKind: 'use_team' })
    if (!subToSiblingDirect.ok) {
      expect(subToSiblingDirect.reason).toContain('post_team_message')
      expect(subToSiblingDirect.reason).toContain('team leader')
      expect(subToSiblingDirect.reason).toContain('top-level peer')
      expect(subToSiblingDirect.reason).toContain('@mottled-crab')
    }

    // Visible-set cross-tool hint: top-level leader -> visible peer via post_team_message -> access_denied + message_bot hint
    const ownerToPeerTeam = resolveBotTarget({
      callerBotId: 'mottled-crab',
      ref: '@software-architect',
      bots,
      scope: 'team_message',
    })
    expect(ownerToPeerTeam).toMatchObject({ ok: false, code: 'access_denied', visibleHintKind: 'use_direct' })
    if (!ownerToPeerTeam.ok) {
      expect(ownerToPeerTeam.reason).toContain('message_bot')
    }

    // Visible-set cross-tool hint: top-level leader -> visible peer via bot_status -> access_denied + get_bot hint
    const ownerToPeerStatus = resolveBotTarget({
      callerBotId: 'mottled-crab',
      ref: '@software-architect',
      bots,
      scope: 'inspect_team',
    })
    expect(ownerToPeerStatus).toMatchObject({ ok: false, code: 'access_denied', visibleHintKind: 'use_get_bot' })
    if (!ownerToPeerStatus.ok) {
      expect(ownerToPeerStatus.reason).toContain('get_bot')
    }

    // Self-target checks
    expect(resolveBotTarget({ callerBotId: 'mottled-crab', ref: '@owner-lead', bots, scope: 'direct_message' })).toMatchObject({
      ok: false,
      code: 'self_target',
    })
    expect(resolveBotTarget({ callerBotId: 'mottled-crab', ref: '@mottled-crab', bots, scope: 'team_message' })).toMatchObject({
      ok: false,
      code: 'self_target',
    })
    expect(resolveBotTarget({ callerBotId: 'mottled-crab', ref: '@owner-lead', bots, scope: 'stop_sub_bot' })).toMatchObject({
      ok: false,
      code: 'self_target',
    })
    expect(resolveBotTarget({ callerBotId: 'mottled-crab', ref: '@mottled-crab', bots, scope: 'inspect_team' })).toMatchObject({
      ok: false,
      code: 'self_target',
    })

    // resolveOwnedTargetBot accepts @slug and @id for self and owned direct sub-bots
    expect(resolveOwnedTargetBot('mottled-crab', '@qa-release', bots)).toMatchObject({
      allowed: true,
      targetBotId: 'calm-heron',
      isSelf: false,
    })
    expect(resolveOwnedTargetBot('calm-heron', '@qa-release', bots)).toMatchObject({
      allowed: true,
      targetBotId: 'calm-heron',
      isSelf: true,
    })
  })
})

describe('Channel mentions, longest-first boundary extraction, rename projection, and search (#204)', () => {
  const members = [
    { id: 'mottled-crab', name: 'Owner' },
    { id: 'qa-bot', name: 'QA' },
    { id: 'brisk-owl', name: 'QA Helper' },
    { id: 'bot-1a2b3c4d5e', name: 'Docs / Wiki' },
    { id: 'amber-fox', name: 'qa-bot' }, // name slug 'qa-bot' shadowed by qa-bot's canonical ID
  ]

  it('enforces slug-only explicit mentions, rejects canonical IDs and quoted/display names with @<slug> guidance, and detects legacy ID collisions', () => {
    // Legacy collision: amber-fox has slug 'qa-bot' colliding with qa-bot's canonical ID -> fails atomically with rename guidance!
    const collided = resolveExplicitTeamMention({ rawMention: '@qa-bot', senderBotId: 'mottled-crab', members })
    expect(collided.ok).toBe(false)
    if (!collided.ok) {
      expect(collided.code).toBe('ambiguous_mention')
      expect(collided.reason).toContain('Rename')
    }
    // Name slug with punctuation (case-insensitive)
    expect(resolveExplicitTeamMention({ rawMention: '@docs-wiki', senderBotId: 'mottled-crab', members })).toEqual({
      ok: true,
      mention: { botId: 'bot-1a2b3c4d5e', nameAtSend: 'Docs / Wiki' },
    })
    expect(resolveExplicitTeamMention({ rawMention: '@DOCS-WIKI', senderBotId: 'mottled-crab', members })).toEqual({
      ok: true,
      mention: { botId: 'bot-1a2b3c4d5e', nameAtSend: 'Docs / Wiki' },
    })
    // Quoted display name -> rejected with @<slug> hint
    const quotedRejected = resolveExplicitTeamMention({ rawMention: '@"Docs / Wiki"', senderBotId: 'mottled-crab', members })
    expect(quotedRejected.ok).toBe(false)
    if (!quotedRejected.ok) {
      expect(quotedRejected.code).toBe('invalid_mention')
      expect(quotedRejected.reason).toContain('@docs-wiki')
    }
    // Canonical ID (when id !== slug) -> rejected with @<slug> hint
    const idRejected = resolveExplicitTeamMention({ rawMention: '@bot-1a2b3c4d5e', senderBotId: 'mottled-crab', members })
    expect(idRejected.ok).toBe(false)
    if (!idRejected.ok) {
      expect(idRejected.code).toBe('invalid_mention')
      expect(idRejected.reason).toContain('@docs-wiki')
    }
    // Own slug matching own canonical ID resolves cleanly!
    const ownIdMembers = [
      { id: 'mottled-crab', name: 'Owner' },
      { id: 'swift-lynx', name: 'Swift Lynx' },
    ]
    expect(resolveExplicitTeamMention({ rawMention: '@swift-lynx', senderBotId: 'mottled-crab', members: ownIdMembers })).toEqual({
      ok: true,
      mention: { botId: 'swift-lynx', nameAtSend: 'Swift Lynx' },
    })
  })

  it('extracts inline mentions longest-first with hyphen non-boundary and ignores emails and code spans', () => {
    // Longest-first: @qa-helper matches 'QA Helper', NOT 'QA'
    expect(
      resolveTeamMentionFromText({
        text: 'Please @qa-helper review this PR.',
        senderBotId: 'mottled-crab',
        members,
      }),
    ).toEqual({
      ok: true,
      mention: { botId: 'brisk-owl', nameAtSend: 'QA Helper' },
    })

    // Hyphen is non-boundary: when only 'QA' exists, '@qa-helper' MUST NOT partially match 'QA'!
    const onlyQa = [
      { id: 'mottled-crab', name: 'Owner' },
      { id: 'qa-bot', name: 'QA' },
    ]
    const nonPartial = resolveTeamMentionFromText({
      text: 'Hey @qa-helper check this',
      senderBotId: 'mottled-crab',
      members: onlyQa,
    })
    expect(nonPartial).toMatchObject({ ok: false, code: 'unknown_mention', unresolvedLabel: 'qa-helper' })

    // Inline code spans, fenced code blocks, emails, and @@ prefixes are ignored (zero false positives)
    expect(
      resolveTeamMentionFromText({
        text: [
          'See `@qa` and ``@docs-wiki`` and contact dev@qa.example.com or @@qa.',
          '```ts',
          'const handle = "@qa-helper"',
          '```',
          'Real target: @docs-wiki!',
        ].join('\n'),
        senderBotId: 'mottled-crab',
        members,
      }),
    ).toEqual({
      ok: true,
      mention: { botId: 'bot-1a2b3c4d5e', nameAtSend: 'Docs / Wiki' },
    })

    // @<id> inline mention (when id !== slug) -> rejected atomically with @<slug> hint
    const idInline = resolveTeamMentionFromText({
      text: 'Ping @brisk-owl please.',
      senderBotId: 'mottled-crab',
      members,
    })
    expect(idInline.ok).toBe(false)
    if (!idInline.ok) {
      expect(idInline.code).toBe('invalid_mention')
      expect(idInline.reason).toContain('@qa-helper')
    }

    // Punctuation-preceded mentions (ASCII chars between '+' and '@', e.g. `:`, `<`, `,`, `/`, `=`)
    for (const sample of [
      'to:@qa-helper',
      '<@qa-helper>',
      'hi,@qa-helper',
      '@qa-helper,@qa-helper',
      'see/@qa-helper',
      'target=@qa-helper',
    ]) {
      expect(
        resolveTeamMentionFromText({
          text: sample,
          senderBotId: 'mottled-crab',
          members,
        }),
      ).toEqual({
        ok: true,
        mention: { botId: 'brisk-owl', nameAtSend: 'QA Helper' },
      })
    }
  })

  it('projects @<old-name-slug>, @OldName, and @"Old Name" on rename without corrupting code spans or rewriting @<id>', () => {
    const mentions = [{ botId: 'mottled-crab', nameAtSend: 'Docs Worker' }]
    const renamed = new Map([['mottled-crab', 'Release Scribe']])
    const input = [
      'Ping @docs-worker, @Docs Worker, @"Docs Worker", and stable @mottled-crab.',
      'Punctuation: to:@docs-worker <@docs-worker> hi,@docs-worker @docs-worker,@docs-worker to:@Docs Worker.',
      'Do not touch @docs-worker-extra, user@docs-worker.com, `@docs-worker`, or:',
      '```md',
      '@docs-worker @Docs Worker @"Docs Worker"',
      '```',
    ].join('\n')

    const projected = projectTeamMessageText(input, mentions, renamed)
    expect(projected).toBe(
      [
        'Ping @release-scribe, @Release Scribe, @"Release Scribe", and stable @mottled-crab.',
        'Punctuation: to:@release-scribe <@release-scribe> hi,@release-scribe @release-scribe,@release-scribe to:@Release Scribe.',
        'Do not touch @docs-worker-extra, user@docs-worker.com, `@docs-worker`, or:',
        '```md',
        '@docs-worker @Docs Worker @"Docs Worker"',
        '```',
      ].join('\n'),
    )

    // Display names containing `$` (`$1`, `$&`, `$$`) must not corrupt rename projection
    const renamedDollar = new Map([['mottled-crab', 'Cost $100 $& $1 Bot']])
    expect(
      projectTeamMessageText(
        'Check @Docs Worker and @"Docs Worker" and @docs-worker.',
        mentions,
        renamedDollar,
      ),
    ).toBe('Check @Cost $100 $& $1 Bot and @"Cost $100 $& $1 Bot" and @cost-100-1-bot.')

    // Even when old display name's slug equals the canonical bot ID, @<id> MUST NEVER be rewritten on rename!
    const idSlugMentions = [{ botId: 'mottled-crab', nameAtSend: 'Mottled Crab' }]
    const projectedIdSafe = projectTeamMessageText(
      'Keep @mottled-crab intact, update @Mottled Crab and @"Mottled Crab".',
      idSlugMentions,
      renamed,
    )
    expect(projectedIdSafe).toBe('Keep @mottled-crab intact, update @Release Scribe and @"Release Scribe".')

    // Renaming to emoji-only (empty slug) falls back to stable @<id> for slug mentions
    const renamedEmoji = new Map([['mottled-crab', '🔥']])
    expect(projectTeamMessageText('Hey @docs-worker check this', mentions, renamedEmoji)).toBe(
      'Hey @mottled-crab check this',
    )
  })

  it('matches @<id>, bare <id>, @<name-slug>, and bare <name-slug> in team event search', () => {
    const ev: BotTeamEvent = {
      teamId: 'mottled-crab',
      seq: 3,
      type: 'message.posted',
      actorBotId: 'mottled-crab',
      payload: {
        senderBotId: 'mottled-crab',
        senderNameAtSend: 'Lead Owner',
        recipientBotId: 'calm-heron',
        mentions: [{ botId: 'calm-heron', nameAtSend: 'QA / Release' }],
        text: 'Please verify release artifacts.',
      },
      at: 1000,
    }
    const currentNames = new Map([
      ['mottled-crab', 'Lead Owner'],
      ['calm-heron', 'Release Captain'],
    ])

    expect(matchesTeamEventSearch(ev, '@calm-heron', currentNames)).toBe(true)
    expect(matchesTeamEventSearch(ev, 'calm-heron', currentNames)).toBe(true)
    expect(matchesTeamEventSearch(ev, '@release-captain', currentNames)).toBe(true)
    expect(matchesTeamEventSearch(ev, 'release-captain', currentNames)).toBe(true)
    expect(matchesTeamEventSearch(ev, '@qa-release', currentNames)).toBe(true)
    expect(matchesTeamEventSearch(ev, '@lead-owner', currentNames)).toBe(true)
    expect(matchesTeamEventSearch(ev, '@mottled-crab', currentNames)).toBe(true)
    expect(matchesTeamEventSearch(ev, '@nonexistent-bot', currentNames)).toBe(false)

    // matchesBotSearchTerms also NFKD-normalizes accented @handle search terms
    const accentedBot = { id: 'bot-cafe01', name: 'Café Bot', about: 'Brews docs.' }
    expect(matchesBotSearchTerms(accentedBot, ['@café-bot'])).toBe(true)
    expect(matchesBotSearchTerms(accentedBot, ['@cafe-bot'])).toBe(true)
    expect(matchesBotSearchTerms(accentedBot, ['@bot-cafe01'])).toBe(true)
  })

  it('resolves post_team_message targets consistently across mention, botId, inline text, peer hints, and foreign sub-bot isolation', () => {
    const allBots = [
      { id: 'owner-1', name: 'Lead', parentBotId: null },
      { id: 'sub-1', name: 'QA / Release', parentBotId: 'owner-1' },
      { id: 'peer-1', name: 'Software Architect', parentBotId: null },
      { id: 'foreign-1', name: 'Hidden Worker', parentBotId: 'peer-1' },
    ]

    // Both mention and botId resolving to same canonical bot via @<slug> -> ok
    expect(
      resolveTeamMessageTarget({
        senderBotId: 'owner-1',
        mention: '@QA-Release',
        targetBotId: '@qa-release',
        text: 'hello',
        allBots,
      }),
    ).toMatchObject({ ok: true, target: { id: 'sub-1' } })

    // Non-slug display name or canonical ID in team mention -> rejected with @<slug> hint
    const nonSlug = resolveTeamMessageTarget({
      senderBotId: 'owner-1',
      mention: '@QA / Release',
      text: 'hello',
      allBots,
    })
    expect(nonSlug.ok).toBe(false)
    if (!nonSlug.ok) expect(nonSlug.reason).toContain('@qa-release')

    // Conflicting mention and botId -> self_message
    expect(
      resolveTeamMessageTarget({
        senderBotId: 'owner-1',
        mention: '@qa-release',
        targetBotId: '@lead',
        text: 'hello',
        allBots,
      }),
    ).toMatchObject({ ok: false, code: 'self_message' })

    // Inline peer mention from top-level leader -> access_denied with message_bot hint
    const peerHint = resolveTeamMessageTarget({
      senderBotId: 'owner-1',
      text: 'Hey @software-architect help!',
      allBots,
    })
    expect(peerHint).toMatchObject({ ok: false, code: 'access_denied' })
    if (!peerHint.ok) expect(peerHint.reason).toContain('message_bot')

    // Foreign sub-bot by ID or slug -> unknown_mention with zero name leak
    const foreignAttempt = resolveTeamMessageTarget({
      senderBotId: 'owner-1',
      targetBotId: '@foreign-1',
      text: 'hi',
      allBots,
    })
    expect(foreignAttempt).toMatchObject({ ok: false, code: 'unknown_mention' })
    if (!foreignAttempt.ok) expect(foreignAttempt.reason).not.toContain('Hidden Worker')
  })
})

describe('Manager integration: policy + handler + communicationGuard canonical-ID parity, owner tools, discovery, and AGENTS.md (#204)', () => {
  it('resolves @handle across message_bot, communicationGuard cycles/hops, post_channel_message, get_bot, bot_status, stop_bot, update_bot, and owner tools', async () => {
    const dir = await makeTempDir()
    const toolResults: Record<string, FakeToolResult> = {}
    let ownerId = ''
    let peerBId = ''
    let peerCId = ''
    let subId = ''

    const fake = createFakeBotBackend({
      onPrompt: async ({ sessionId, message, emit, callTool }) => {
        if (sessionId === ownerId && message.includes('RUN_OWNER_HANDLES')) {
          // 1. Discovery & metadata
          toolResults.listPeers = await callTool('list_bots', { scope: 'peers' })
          toolResults.getBySlug = await callTool('get_bot', { botId: '@software-architect' })
          toolResults.statusBySlug = await callTool('bot_status', { botId: '@qa-release' })
          toolResults.statusByIdHandle = await callTool('bot_status', { botId: `@${subId}` })

          // 2. Owner-scoped tools via @slug: add_rule, list_rules, update_bot
          toolResults.addSubRuleBySlug = await callTool('add_rule', {
            botId: '@qa-release',
            content: 'Always verify checksums before release.',
          })
          toolResults.listSubRulesByIdHandle = await callTool('list_rules', {
            botId: `@${subId}`,
          })
          toolResults.updateSubBySlug = await callTool('update_bot', {
            botId: '@qa-release',
            about: 'Updated via @qa-release handle.',
          })
          toolResults.stopSubBySlug = await callTool('stop_bot', { botId: '@qa-release' })

          // 3. Direct message_bot via @name-slug (starts ring A -> B -> C -> A -> B with mixed @slug / @id)
          toolResults.msgBBySlug = await callTool('message_bot', {
            botId: '@software-architect',
            text: 'START_RING',
          })
        } else if (sessionId === peerBId && message.includes('START_RING')) {
          // B forwards to C using @<name-slug>
          toolResults.bToC = await callTool('message_bot', {
            botId: '@release-ops',
            text: 'RING_TO_C',
          })
          await callTool('respond_to_message', { noResponse: true })
        } else if (sessionId === peerCId && message.includes('RING_TO_C')) {
          // C forwards back to Owner using @<canonical-id>
          toolResults.cToA = await callTool('message_bot', {
            botId: `@${ownerId}`,
            text: 'RING_BACK_TO_A',
          })
          await callTool('respond_to_message', { noResponse: true })
        } else if (sessionId === ownerId && message.includes('RING_BACK_TO_A')) {
          // Owner attempts to forward to B again using @<canonical-id> (previously used @software-architect!).
          // Policy + communicationGuard MUST detect the cycle on canonical IDs (A -> B already occurred)!
          toolResults.aToBAgainById = await callTool('message_bot', {
            botId: `@${peerBId}`,
            text: 'SHOULD_HIT_CYCLE_GUARD',
          })
          await callTool('respond_to_message', { noResponse: true })
        }
        emit({ type: 'text', delta: `Handled ${sessionId}` })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })

    const sharedCatalog = new BotToolRegistry()
    const mgr = createBotsApi({
      backend: fake.backend,
      dataDir: () => dir,
      toolCatalog: sharedCatalog,
      emitEvent: () => undefined,
    })
    closeables.push(() => mgr.shutdown())

    const owner = await mgr.api.create({ name: 'Principal Lead', about: 'Coordinates team.' })
    const sub = await mgr.api.create({ name: 'QA / Release', about: 'Checks releases.', parentBotId: owner.id })
    const peerB = await mgr.api.create({ name: 'Software Architect', about: 'Designs architecture.' })
    const peerC = await mgr.api.create({ name: 'Release Ops', about: 'Handles rollouts.' })
    ownerId = owner.id
    subId = sub.id
    peerBId = peerB.id
    peerCId = peerC.id

    // Verify AGENTS.md includes own handles and sub-bot parent handles within guidance word cap.
    const ownerAgentsMd = await fs.readFile(path.join(owner.homeDir, 'AGENTS.md'), 'utf8')
    const subAgentsMd = await fs.readFile(path.join(sub.homeDir, 'AGENTS.md'), 'utf8')
    expect(ownerAgentsMd).toContain(`\`@principal-lead\``)
    expect(ownerAgentsMd).toContain(`\`@${owner.id}\``)
    expect(ownerAgentsMd).toContain('`@<slug>`/`@all` broadcast')
    expect(subAgentsMd).toContain(`\`@qa-release\``)
    expect(subAgentsMd).toContain(`\`@${sub.id}\``)
    expect(subAgentsMd).toContain(`Leader handles: \`@principal-lead\` / \`@${owner.id}\``)

    await mgr.api.prompt(owner.id, 'RUN_OWNER_HANDLES')
    await waitFor(() => toolResults.aToBAgainById, (v) => Boolean(v))

    // Discovery metadata & text
    expect(toolResults.listPeers.isError).toBe(false)
    expect(toolResults.listPeers.text).toContain(`Software Architect (@software-architect / @${peerB.id})`)
    const listedBots = (toolResults.listPeers.details as { bots: Array<{ id: string; handle: string; nameHandle: string | null; handles: string[] }> }).bots
    const peerBEntry = listedBots.find((b) => b.id === peerB.id)!
    expect(peerBEntry.id).toBe(peerB.id) // unprefixed canonical ID preserved!
    expect(peerBEntry.handle).toBe(`@${peerB.id}`)
    expect(peerBEntry.nameHandle).toBe('@software-architect')
    expect(peerBEntry.handles).toEqual(['@software-architect', `@${peerB.id}`])

    // get_bot by @name-slug
    expect(toolResults.getBySlug.isError).toBe(false)
    expect(toolResults.getBySlug.text).toContain(`Bot "Software Architect" (@software-architect / @${peerB.id})`)
    expect(toolResults.getBySlug.text).toContain(`- ID: ${peerB.id}`)
    expect(toolResults.getBySlug.text).toContain(`- Handles: @software-architect / @${peerB.id}`)

    // bot_status by @name-slug and @id
    expect(toolResults.statusBySlug.isError).toBe(false)
    expect(toolResults.statusBySlug.text).toContain(`Team member "QA / Release" (@qa-release / @${sub.id})`)
    expect(toolResults.statusByIdHandle.isError).toBe(false)

    // Owner-scoped tools by @name-slug / @id
    expect(toolResults.addSubRuleBySlug.isError).toBe(false)
    expect(toolResults.listSubRulesByIdHandle.isError).toBe(false)
    expect(toolResults.listSubRulesByIdHandle.text).toContain('Always verify checksums before release.')
    expect(toolResults.updateSubBySlug.isError).toBe(false)
    expect(toolResults.stopSubBySlug.isError).toBe(false)
    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    closeables.push(() => db.close())
    expect(db.getBot(sub.id)?.about).toBe('Updated via @qa-release handle.')

    // Direct message_bot via @slug worked AND ring A -(@slug)-> B -(@slug)-> C -(@id)-> A -(@id)-> B
    // was BLOCKED by policy + communicationGuard cycle detection using canonical IDs!
    expect(toolResults.msgBBySlug.isError).toBe(false)
    expect(toolResults.bToC.isError).toBe(false)
    expect(toolResults.cToA.isError).toBe(false)
    expect(toolResults.aToBAgainById.isError).toBe(true)
    expect(toolResults.aToBAgainById.blocked).toBe(true)
    expect(toolResults.aToBAgainById.text).toMatch(/cycle detected/i)
  })

  it('renders AGENTS.md with single stable handle for emoji-only names and stays within guidance word cap', () => {
    const rendered = renderBotAgentsMd({
      id: 'mottled-crab',
      name: '🔥',
      createdAt: Date.UTC(2026, 11, 29),
      about: 'Emoji bot.',
    })
    expect(rendered).toContain('Your handle is `@mottled-crab` (stable ID).')
    expect(rendered).not.toContain('Your handles are')
    const guidanceStart = rendered.indexOf('## Conversation history and rules')
    const guidanceWords = rendered.slice(guidanceStart).trim().split(/\s+/).filter(Boolean)
    expect(guidanceWords.length).toBeLessThanOrEqual(275)

    // Sub-bot AGENTS.md static guidance (excluding the dynamic per-bot parent identity line) stays within 275-word cap.
    for (const parentBotName of ['Team A Lead', undefined]) {
      const subRendered = renderBotAgentsMd({
        id: 'calm-heron',
        name: 'Principal Developer',
        createdAt: Date.UTC(2026, 11, 30),
        about: 'Builds core services.',
        parentBotId: 'team-a-owner',
        ...(parentBotName ? { parentBotName } : {}),
      })
      const subStart = subRendered.indexOf('## Conversation history and rules')
      const subStaticOnly = subRendered
        .slice(subStart)
        .replace(/\n\nYou are a team member[^\n]+/, '')
      const subWords = subStaticOnly.trim().split(/\s+/).filter(Boolean)
      expect(subWords.length).toBeLessThanOrEqual(275)
      expect(subRendered).toContain('team leader or top-level peers')
      expect(subRendered).not.toContain('direct parent only')
      expect(subRendered).not.toContain('Direct-message only your parent')
    }
  })
})

describe('Team-scoped sub-bot visibility, operation-scoped handle metadata, non-self-first resolution, and sub-bot <-> external top-level peer direct messaging (#216)', () => {
  it('isolates cross-team duplicate sub-bot names with zero foreign sub-bot leakage', () => {
    const bots = [
      { id: 'team-a-owner', name: 'Team A Lead', parentBotId: null, groupId: null, about: 'Leads Team A.' },
      { id: 'team-a-pd', name: 'Principal Developer', parentBotId: 'team-a-owner', groupId: null, about: 'Team A PD.' },
      { id: 'team-a-qa', name: 'QA', parentBotId: 'team-a-owner', groupId: null, about: 'Team A QA.' },
      { id: 'team-b-owner', name: 'Team B Lead', parentBotId: null, groupId: null, about: 'Leads Team B.' },
      { id: 'team-b-pd', name: 'Principal Developer', parentBotId: 'team-b-owner', groupId: null, about: 'Team B PD.' },
      { id: 'team-b-qa', name: 'QA', parentBotId: 'team-b-owner', groupId: null, about: 'Team B QA.' },
    ]

    // Each team resolves @principal-developer locally without ambiguity.
    expect(resolveBotTarget({ callerBotId: 'team-a-owner', ref: '@principal-developer', bots, scope: 'team_message' })).toMatchObject({
      ok: true,
      botId: 'team-a-pd',
    })
    expect(resolveBotTarget({ callerBotId: 'team-a-qa', ref: '@principal-developer', bots, scope: 'team_message' })).toMatchObject({
      ok: true,
      botId: 'team-a-pd',
    })
    expect(resolveBotTarget({ callerBotId: 'team-b-owner', ref: '@principal-developer', bots, scope: 'team_message' })).toMatchObject({
      ok: true,
      botId: 'team-b-pd',
    })
    expect(resolveBotTarget({ callerBotId: 'team-b-qa', ref: '@principal-developer', bots, scope: 'team_message' })).toMatchObject({
      ok: true,
      botId: 'team-b-pd',
    })

    // list_bots(scope: 'team' | 'all') advertises @principal-developer unambiguously for each team.
    const teamATeam = queryBotsForList({ callerBotId: 'team-a-qa', bots, groups: [], scope: 'team' })
    expect(teamATeam.ok).toBe(true)
    if (teamATeam.ok) {
      const pd = teamATeam.bots.find((b) => b.id === 'team-a-pd')!
      expect(pd.nameHandle).toBe('@principal-developer')
      expect(pd.nameHandleAmbiguous).toBe(false)
      expect(pd.nameHandleShadowed).toBe(false)
      expect(teamATeam.bots.some((b) => b.id === 'team-b-pd')).toBe(false)
    }

    // Neither team can discover or probe the other team's sub-bots across any scope (identical generic not_found).
    for (const callerBotId of ['team-a-owner', 'team-a-qa']) {
      for (const scope of ['direct_message', 'team_message', 'inspect_team', 'owner_manage', 'stop_sub_bot', 'visible'] as const) {
        const foreign = resolveBotTarget({ callerBotId, ref: 'team-b-pd', bots, scope })
        const nonexistent = resolveBotTarget({ callerBotId, ref: 'does-not-exist', bots, scope })
        expect(foreign.ok).toBe(false)
        expect(nonexistent.ok).toBe(false)
        if (!foreign.ok && !nonexistent.ok) {
          expect(foreign.code).toBe('not_found')
          expect(nonexistent.code).toBe('not_found')
          expect(foreign.reason.replace('team-b-pd', 'X')).toBe(nonexistent.reason.replace('does-not-exist', 'X'))
        }
      }
      for (const listScope of ['team', 'children', 'descendants', 'peers', 'all'] as const) {
        const listed = queryBotsForList({ callerBotId, bots, groups: [], scope: listScope, search: 'Team B PD' })
        expect(listed.ok).toBe(true)
        if (listed.ok) {
          expect(listed.bots.some((b) => b.id === 'team-b-pd' || b.id === 'team-b-qa')).toBe(false)
        }
      }
    }
  })

  it('scopes handle metadata to each operation unfiltered universe and enforces non-self-first resolution on non-self scopes', () => {
    const groups = [
      { id: 'grp-a', name: 'Team A' },
      { id: 'grp-b', name: 'Team B' },
    ]
    const bots = [
      { id: 'team-a-owner', name: 'Team A Lead', parentBotId: null, groupId: 'grp-a', about: 'Owner A.' },
      { id: 'team-a-pd', name: 'Principal Developer', parentBotId: 'team-a-owner', groupId: null, about: 'Sub PD A.' },
      { id: 'team-a-qa', name: 'QA', parentBotId: 'team-a-owner', groupId: null, about: 'Sub QA A.' },
      { id: 'team-b-owner', name: 'Principal Developer', parentBotId: null, groupId: 'grp-b', about: 'Top-level PD B.' },
      { id: 'team-b-sub', name: 'Hidden Worker', parentBotId: 'team-b-owner', groupId: null, about: 'Foreign sub.' },
      // External top-level peer whose name slug equals team-a-pd's canonical ID (`team-a-pd`) -> shadowed for team-a-pd!
      { id: 'shadow-peer', name: 'Team A PD', parentBotId: null, groupId: 'grp-b', about: 'Slug matches caller ID.' },
    ]

    // 1. Team scope: Team A's local Principal Developer is unambiguous in list_bots(scope: 'team'),
    //    bot_status (inspect_team), and team mentions despite Team B's same-named top-level leader!
    for (const callerBotId of ['team-a-owner', 'team-a-qa']) {
      const teamList = queryBotsForList({ callerBotId, bots, groups, scope: 'team' })
      expect(teamList.ok).toBe(true)
      if (teamList.ok) {
        const localPd = teamList.bots.find((b) => b.id === 'team-a-pd')!
        expect(localPd.nameHandle).toBe('@principal-developer')
        expect(localPd.nameHandleAmbiguous).toBe(false)
        expect(localPd.nameHandleShadowed).toBe(false)
      }
      expect(resolveBotTarget({ callerBotId, ref: '@principal-developer', bots, scope: 'inspect_team' })).toMatchObject({
        ok: true,
        botId: 'team-a-pd',
      })
      expect(resolveTeamMessageMentions({ senderBotId: callerBotId, text: 'Hi @principal-developer!', allBots: bots })).toMatchObject({
        ok: true,
        mentions: [{ botId: 'team-a-pd', nameAtSend: 'Principal Developer' }],
      })
    }

    // 2. Legacy duplicate team names (sender + another member in the same team sharing a slug):
    //    Team chat rejects @principal-developer atomically with rename guidance (no @<id> fallback)!
    const sameNameMembers = [
      { id: 'self-bot', name: 'Principal Developer' },
      { id: 'other-bot', name: 'Principal Developer' },
    ]
    const dupTeamMention = resolveExplicitTeamMention({
      rawMention: '@principal-developer',
      senderBotId: 'self-bot',
      members: sameNameMembers,
    })
    expect(dupTeamMention.ok).toBe(false)
    if (!dupTeamMention.ok) {
      expect(dupTeamMention.code).toBe('ambiguous_mention')
      expect(dupTeamMention.reason).toContain('Rename')
    }
    // Exact canonical self ID STILL returns self_mention!
    expect(resolveExplicitTeamMention({ rawMention: '@self-bot', senderBotId: 'self-bot', members: sameNameMembers })).toMatchObject({
      ok: false,
      code: 'self_mention',
    })

    // 3. Peers/direct_message scope for BOTH Team A's QA sub-bot AND Team A's Principal Developer sub-bot itself:
    //    - list_bots(scope: 'peers') advertises Team B's top-level Principal Developer as unambiguous!
    //    - message_bot('@principal-developer') resolves cleanly to Team B's top-level leader (never self-collision)!
    //    - '@<own-id>' still returns self_target!
    //    - shadow-peer (name slug 'team-a-pd' === caller.id) is flagged nameHandleShadowed: true for team-a-pd!
    for (const subCallerId of ['team-a-qa', 'team-a-pd']) {
      const peersList = queryBotsForList({ callerBotId: subCallerId, bots, groups, scope: 'peers' })
      expect(peersList.ok).toBe(true)
      if (peersList.ok) {
        const ownerEntry = peersList.bots.find((b) => b.id === 'team-a-owner')!
        const teamBEntry = peersList.bots.find((b) => b.id === 'team-b-owner')!
        const shadowEntry = peersList.bots.find((b) => b.id === 'shadow-peer')!
        expect(ownerEntry.relationship).toBe('leader')
        expect(teamBEntry.relationship).toBe('peer')
        expect(teamBEntry.nameHandle).toBe('@principal-developer')
        expect(teamBEntry.nameHandleAmbiguous).toBe(false)
        expect(teamBEntry.nameHandleShadowed).toBe(false)
        if (subCallerId === 'team-a-pd') {
          expect(shadowEntry.nameHandle).toBeNull()
          expect(shadowEntry.nameHandleShadowed).toBe(true)
          expect(shadowEntry.handles).toEqual(['@shadow-peer'])
        }
      }
      expect(resolveBotTarget({ callerBotId: subCallerId, ref: '@principal-developer', bots, scope: 'direct_message' })).toMatchObject({
        ok: true,
        botId: 'team-b-owner',
        aliasKind: 'name_slug',
      })
      expect(resolveBotTarget({ callerBotId: subCallerId, ref: `@${subCallerId}`, bots, scope: 'direct_message' })).toMatchObject({
        ok: false,
        code: 'self_target',
      })
    }
    // For team-a-pd calling message_bot('@team-a-pd'), exact caller ID wins -> self_target (consistent with nameHandleShadowed: true!).
    expect(resolveBotTarget({ callerBotId: 'team-a-pd', ref: '@team-a-pd', bots, scope: 'direct_message' })).toMatchObject({
      ok: false,
      code: 'self_target',
    })

    // 4. For Team A's owner (who can direct-message BOTH own sub-bot team-a-pd AND external peer team-b-owner):
    //    list_bots(scope: 'peers') AND message_bot('@principal-developer') report ambiguity with canonical @<id> candidates!
    const ownerPeers = queryBotsForList({ callerBotId: 'team-a-owner', bots, groups, scope: 'peers' })
    expect(ownerPeers.ok).toBe(true)
    if (ownerPeers.ok) {
      const teamBEntry = ownerPeers.bots.find((b) => b.id === 'team-b-owner')!
      expect(teamBEntry.nameHandle).toBeNull()
      expect(teamBEntry.nameHandleAmbiguous).toBe(true)
      expect(teamBEntry.handles).toEqual(['@team-b-owner'])
    }
    const ownerDmAmbig = resolveBotTarget({ callerBotId: 'team-a-owner', ref: '@principal-developer', bots, scope: 'direct_message' })
    expect(ownerDmAmbig.ok).toBe(false)
    if (!ownerDmAmbig.ok) {
      expect(ownerDmAmbig.code).toBe('ambiguous_target')
      expect(ownerDmAmbig.candidates?.map((c) => c.botId)).toEqual(['team-a-pd', 'team-b-owner'])
    }

    // 5. Broad visibility scope: list_bots(scope: 'all') and get_bot('@principal-developer') report ambiguity for BOTH owner and sub-bots!
    for (const callerBotId of ['team-a-owner', 'team-a-qa', 'team-a-pd']) {
      const allList = queryBotsForList({ callerBotId, bots, groups, scope: 'all' })
      expect(allList.ok).toBe(true)
      if (allList.ok) {
        const teamBEntry = allList.bots.find((b) => b.id === 'team-b-owner')!
        expect(teamBEntry.nameHandle).toBeNull()
        expect(teamBEntry.nameHandleAmbiguous).toBe(true)
      }
      const getAmbig = queryBotForGet({ callerBotId, targetBotId: '@principal-developer', bots, groups })
      expect(getAmbig).toMatchObject({ ok: false, code: 'ambiguous_target' })
    }

    // 6. Filtering by `section` or `search` MUST NEVER falsely clear nameHandleAmbiguous or nameHandleShadowed!
    const filteredOwnerPeers = queryBotsForList({
      callerBotId: 'team-a-owner',
      bots,
      groups,
      scope: 'peers',
      section: 'Team B',
      search: 'Principal',
    })
    expect(filteredOwnerPeers.ok).toBe(true)
    if (filteredOwnerPeers.ok) {
      expect(filteredOwnerPeers.bots.map((b) => b.id)).toEqual(['team-b-owner'])
      expect(filteredOwnerPeers.bots[0].nameHandle).toBeNull()
      expect(filteredOwnerPeers.bots[0].nameHandleAmbiguous).toBe(true)
    }
    const filteredSubAll = queryBotsForList({
      callerBotId: 'team-a-pd',
      bots,
      groups,
      scope: 'all',
      section: 'Team B',
      search: 'Top-level',
    })
    expect(filteredSubAll.ok).toBe(true)
    if (filteredSubAll.ok) {
      expect(filteredSubAll.bots.map((b) => b.id)).toEqual(['team-b-owner'])
      expect(filteredSubAll.bots[0].nameHandle).toBeNull()
      expect(filteredSubAll.bots[0].nameHandleAmbiguous).toBe(true)
    }
    const filteredShadow = queryBotsForList({
      callerBotId: 'team-a-pd',
      bots,
      groups,
      scope: 'peers',
      search: 'Slug matches caller ID',
    })
    expect(filteredShadow.ok).toBe(true)
    if (filteredShadow.ok) {
      expect(filteredShadow.bots.map((b) => b.id)).toEqual(['shadow-peer'])
      expect(filteredShadow.bots[0].nameHandle).toBeNull()
      expect(filteredShadow.bots[0].nameHandleShadowed).toBe(true)
    }

    // 7. Verify listHandleScopeCandidates returns expected unfiltered scope sets and extraShadowIds.
    const teamScope = listHandleScopeCandidates('team-a-pd', bots, 'team')
    expect(teamScope.candidates.map((b) => b.id)).toEqual(['team-a-owner', 'team-a-qa'])
    expect(teamScope.extraShadowIds).toEqual(['team-a-pd'])
    const ownerManageScope = listHandleScopeCandidates('team-a-owner', bots, 'children')
    expect(ownerManageScope.candidates.map((b) => b.id)).toEqual(['team-a-owner', 'team-a-pd', 'team-a-qa'])
    expect(ownerManageScope.extraShadowIds).toEqual([])

    // 8. canBotRespondToDirectSender permits top-level -> foreign sub-bot ONLY with activeInboundDirect: true,
    //    and continues denying sub-bot -> sub-bot direct replies even with activeInboundDirect: true.
    expect(canBotRespondToDirectSender('team-b-owner', 'team-a-pd', bots, { activeInboundDirect: true })).toEqual({
      allowed: true,
    })
    expect(canBotRespondToDirectSender('team-b-owner', 'team-a-pd', bots, { activeInboundDirect: false })).toMatchObject({
      allowed: false,
      code: 'access_denied',
    })
    expect(canBotRespondToDirectSender('team-b-sub', 'team-a-pd', bots, { activeInboundDirect: true })).toMatchObject({
      allowed: false,
      code: 'access_denied',
    })
    expect(canBotRespondToDirectSender('team-a-qa', 'team-a-pd', bots, { activeInboundDirect: true })).toMatchObject({
      allowed: false,
      code: 'access_denied',
    })
  })

  it('supports end-to-end sub-bot <-> external top-level peer direct messaging, active-obligation respond_to_message reply-back (including multi-turn), preserved restrictions, routing hints, and post-rename stability', async () => {
    const dir = await makeTempDir('opengit-216-e2e-')
    const toolResults: Record<string, FakeToolResult> = {}
    let teamAOwnerId = ''
    let teamAPdId = ''
    let teamAQaId = ''
    let teamBOwnerId = ''
    let teamBSubId = ''
    let teamBOwnerTurnCount = 0
    let teamAPdTurnCount = 0

    const fake = createFakeBotBackend({
      onPrompt: async ({ sessionId, message, emit, callTool }) => {
        if (sessionId === teamAPdId && message.includes('START_216_FLOW')) {
          // 1. Discover peers + get_bot (accurate owner vs peer labeling & unambiguous @principal-developer)
          toolResults.subListPeers = await callTool('list_bots', { scope: 'peers' })
          toolResults.subListTeam = await callTool('list_bots', { scope: 'team' })
          toolResults.subGetOwner = await callTool('get_bot', { botId: `@${teamAOwnerId}` })
          toolResults.subGetPeer = await callTool('get_bot', { botId: `@${teamBOwnerId}` })
          toolResults.subGetForeignSub = await callTool('get_bot', { botId: teamBSubId })
          toolResults.subGetMissing = await callTool('get_bot', { botId: 'nonexistent-bot-999' })

          // 2. Preserved restrictions & routing hints
          toolResults.subMsgSibling = await callTool('message_bot', {
            botId: '@qa',
            text: 'Forbidden sibling DM',
          })
          toolResults.subPostPeer = await callTool('post_team_message', {
            text: `Hey @${teamBOwnerId} please join team`,
          })
          toolResults.subStatusPeer = await callTool('bot_status', { botId: `@${teamBOwnerId}` })
          toolResults.subUpdatePeer = await callTool('update_bot', {
            botId: `@${teamBOwnerId}`,
            about: 'Unauthorized edit',
          })
          toolResults.subStopPeer = await callTool('stop_bot', { botId: `@${teamBOwnerId}` })
          toolResults.subCreateChild = await callTool('create_bot', {
            name: 'Forbidden Grandchild',
            about: 'Should fail',
          })

          // 3. Message same-named external top-level peer via @principal-developer (non-self-first!)
          toolResults.subMsgExternalPeer = await callTool('message_bot', {
            botId: '@principal-developer',
            text: 'QUESTION_FROM_TEAM_A_PD',
          })
        } else if (sessionId === teamBOwnerId && message.includes('QUESTION_FROM_TEAM_A_PD')) {
          teamBOwnerTurnCount++
          // Top-level peer still CANNOT discover or unsolicited-message the foreign sub-bot!
          toolResults.peerGetForeignSub = await callTool('get_bot', { botId: teamAPdId })
          toolResults.peerMsgForeignSub = await callTool('message_bot', {
            botId: teamAPdId,
            text: 'Unsolicited DM to foreign sub-bot must fail',
          })
          // Active-obligation reply-back via respond_to_message SUCCEEDS!
          toolResults.peerReply1 = await callTool('respond_to_message', {
            text: 'ANSWER_1_FROM_TEAM_B_OWNER',
          })
        } else if (sessionId === teamAPdId && message.includes('ANSWER_1_FROM_TEAM_B_OWNER')) {
          teamAPdTurnCount++
          // Multi-turn continuation via respond_to_message back to external top-level peer
          toolResults.subFollowupReply = await callTool('respond_to_message', {
            text: 'FOLLOWUP_2_FROM_TEAM_A_PD',
          })
        } else if (sessionId === teamBOwnerId && message.includes('FOLLOWUP_2_FROM_TEAM_A_PD')) {
          teamBOwnerTurnCount++
          // Second reply-back via respond_to_message within maxHops also SUCCEEDS!
          toolResults.peerReply2 = await callTool('respond_to_message', {
            text: 'FINAL_ANSWER_3_FROM_TEAM_B_OWNER',
          })
        } else if (sessionId === teamAPdId && message.includes('FINAL_ANSWER_3_FROM_TEAM_B_OWNER')) {
          teamAPdTurnCount++
          // Optional direct reply settles silently without calling respond_to_message
        } else if (sessionId === teamAOwnerId && message.includes('TRIGGER_CHANNEL_FOR_SUB')) {
          toolResults.ownerPostToQa = await callTool('post_team_message', {
            text: 'Hey @qa check status.',
          })
        } else if (sessionId === teamAQaId && message.includes('Hey @qa check status.')) {
          // Verify respond_to_team_message mentioning external top-level peer gets access_denied + Use message_bot hint!
          toolResults.qaRespondMentionExternal = await callTool('respond_to_team_message', {
            text: `Looping in @${teamBOwnerId} here`,
          })
          toolResults.qaStatusLocalPd = await callTool('bot_status', { botId: '@principal-developer' })
          toolResults.qaRespondOk = await callTool('respond_to_team_message', {
            text: 'Checked with @principal-developer locally!',
          })
        } else if (sessionId === teamAPdId && message.includes('Checked with @principal-developer locally!')) {
          toolResults.pdRespondTeam = await callTool('respond_to_team_message', { noResponse: true })
        } else if (sessionId === teamAOwnerId && message.includes('CHECK_POST_RENAME')) {
          toolResults.ownerPeersAfterRename = await callTool('list_bots', { scope: 'peers' })
          toolResults.ownerTeamAfterRename = await callTool('list_bots', { scope: 'team' })
          toolResults.ownerGetOldSlug = await callTool('get_bot', { botId: '@principal-developer' })
          toolResults.ownerGetRenamedById = await callTool('get_bot', { botId: `@${teamBOwnerId}` })
          toolResults.ownerGetRenamedByNewSlug = await callTool('get_bot', { botId: '@platform-architect' })
        }
        emit({ type: 'text', delta: `Done ${sessionId}` })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })

    const mgr = createBotsApi({
      backend: fake.backend,
      dataDir: () => dir,
      toolCatalog: new BotToolRegistry(),
      emitEvent: () => undefined,
    })
    closeables.push(() => mgr.shutdown())

    const teamAOwner = await mgr.api.create({ name: 'Team A Lead', about: 'Leads Team A.' })
    const teamAPd = await mgr.api.create({ name: 'Principal Developer', about: 'Team A PD.', parentBotId: teamAOwner.id })
    const teamAQa = await mgr.api.create({ name: 'QA', about: 'Team A QA.', parentBotId: teamAOwner.id })
    const teamBOwner = await mgr.api.create({ name: 'Principal Developer', about: 'Team B top-level PD.' })
    const teamBSub = await mgr.api.create({ name: 'Team B Secret Sub', about: 'Private sub-bot.', parentBotId: teamBOwner.id })
    teamAOwnerId = teamAOwner.id
    teamAPdId = teamAPd.id
    teamAQaId = teamAQa.id
    teamBOwnerId = teamBOwner.id
    teamBSubId = teamBSub.id

    await mgr.api.prompt(teamAPd.id, 'START_216_FLOW')
    await waitFor(() => teamAPdTurnCount >= 2 && teamBOwnerTurnCount >= 2, (v) => v)

    // Discovery formatting & metadata
    expect(toolResults.subListPeers.isError).toBe(false)
    expect(toolResults.subListPeers.text).toContain('Found 2 peer bots:')
    expect(toolResults.subListPeers.text).toContain('top-level, team leader')
    expect(toolResults.subListPeers.text).toContain('top-level, peer')
    const peerBots = (toolResults.subListPeers.details as { bots: SubBotStatusSnapshot[] }).bots
    expect(peerBots.find((b) => b.id === teamAOwner.id)?.relationship).toBe('leader')
    const teamBPeerSnap = peerBots.find((b) => b.id === teamBOwner.id)!
    expect(teamBPeerSnap.relationship).toBe('peer')
    expect(teamBPeerSnap.nameHandle).toBe('@principal-developer')
    expect(teamBPeerSnap.nameHandleAmbiguous).toBe(false)

    // get_bot relationships & zero foreign sub-bot leakage
    expect((toolResults.subGetOwner.details as { bot: BotProfileSnapshot }).bot.relationship).toBe('leader')
    expect((toolResults.subGetPeer.details as { bot: BotProfileSnapshot }).bot.relationship).toBe('peer')
    expect(toolResults.subGetForeignSub.isError).toBe(true)
    expect(toolResults.subGetMissing.isError).toBe(true)
    expect(toolResults.subGetForeignSub.text.replace(teamBSub.id, 'X')).toBe(
      toolResults.subGetMissing.text.replace('nonexistent-bot-999', 'X'),
    )
    expect(toolResults.subGetForeignSub.text).not.toContain('Team B Secret Sub')

    // Preserved restrictions & routing hints
    expect(toolResults.subMsgSibling.isError).toBe(true)
    expect(toolResults.subMsgSibling.text).toContain('post_team_message')
    expect(toolResults.subMsgSibling.text).toContain('team leader')
    expect(toolResults.subMsgSibling.text).toContain('top-level peer')
    expect(toolResults.subPostPeer.isError).toBe(true)
    expect(toolResults.subPostPeer.text).toContain('message_bot')
    expect(toolResults.subStatusPeer.isError).toBe(true)
    expect(toolResults.subStatusPeer.text).toContain('get_bot')
    expect(toolResults.subUpdatePeer.isError).toBe(true)
    expect(toolResults.subStopPeer.isError).toBe(true)
    expect(toolResults.subCreateChild.isError).toBe(true)

    // Direct messaging & multi-turn active-obligation reply-back succeeded!
    expect(toolResults.subMsgExternalPeer.isError).toBe(false)
    expect((toolResults.subMsgExternalPeer.details as { targetBotId: string }).targetBotId).toBe(teamBOwner.id)
    expect(toolResults.peerReply1.isError).toBe(false)
    expect((toolResults.peerReply1.details as { targetBotId: string }).targetBotId).toBe(teamAPd.id)
    expect(toolResults.subFollowupReply.isError).toBe(false)
    expect(toolResults.peerReply2.isError).toBe(false)

    // Unsolicited message_bot & get_bot from Team B owner to Team A's foreign sub-bot STILL rejected as generic not_found!
    expect(toolResults.peerGetForeignSub.isError).toBe(true)
    expect(toolResults.peerGetForeignSub.text).toMatch(/not found or is not visible/i)
    expect(toolResults.peerGetForeignSub.text).not.toContain('Principal Developer')
    expect(toolResults.peerMsgForeignSub.isError).toBe(true)
    expect(toolResults.peerMsgForeignSub.text).toMatch(/not found or is not visible/i)

    // Verify outgoing direct-message transcript rows use targetRole: 'peer' and direct_wait completed!
    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    closeables.push(() => db.close())
    const subDetail = await mgr.api.open(teamAPd.id)
    const peerDetail = await mgr.api.open(teamBOwner.id)
    const subOutgoing = subDetail.transcript.items.filter((i) => i.kind === 'outgoing_bot_message')
    expect(subOutgoing.some((i) => i.targetBotId === teamBOwner.id && i.targetRole === 'peer')).toBe(true)
    const peerOutgoing = peerDetail.transcript.items.filter((i) => i.kind === 'outgoing_bot_message')
    expect(peerOutgoing.some((i) => i.targetBotId === teamAPd.id && i.targetRole === 'peer')).toBe(true)
    const waits = db.listWaitTasksForOwner(teamAPd.id)
    expect(waits.some((w) => w.kind === 'direct_wait' && w.targetBotId === teamBOwner.id && w.status === 'completed')).toBe(true)

    // Verify respond_to_team_message routing hint + team-scoped bot_status handle metadata!
    await mgr.api.prompt(teamAOwner.id, 'TRIGGER_CHANNEL_FOR_SUB')
    await waitFor(() => Boolean(toolResults.pdRespondTeam), (v) => v)
    expect(toolResults.qaRespondMentionExternal.isError).toBe(true)
    expect(toolResults.qaRespondMentionExternal.text).toContain('Use message_bot')
    expect(toolResults.qaStatusLocalPd.isError).toBe(false)
    expect((toolResults.qaStatusLocalPd.details as { status: SubBotStatusSnapshot }).status).toMatchObject({
      id: teamAPd.id,
      nameHandle: '@principal-developer',
      nameHandleAmbiguous: false,
    })
    expect(toolResults.qaRespondOk.isError).toBe(false)

    // Rename external top-level peer -> clears ambiguity for Team A owner while preserving canonical @<id>!
    await mgr.api.update(teamBOwner.id, { name: 'Platform Architect' })
    await mgr.api.prompt(teamAOwner.id, 'CHECK_POST_RENAME')
    await waitFor(() => Boolean(toolResults.ownerGetRenamedByNewSlug), (v) => v)
    const peersAfter = (toolResults.ownerPeersAfterRename.details as { bots: SubBotStatusSnapshot[] }).bots
    expect(peersAfter.find((b) => b.id === teamBOwner.id)).toMatchObject({
      nameHandle: '@platform-architect',
      nameHandleAmbiguous: false,
    })
    // Now @principal-developer resolves unambiguously to Team A's own sub-bot in get_bot!
    expect(toolResults.ownerGetOldSlug.isError).toBe(false)
    expect((toolResults.ownerGetOldSlug.details as { bot: BotProfileSnapshot }).bot.id).toBe(teamAPd.id)
    expect(toolResults.ownerGetRenamedById.isError).toBe(false)
    expect((toolResults.ownerGetRenamedById.details as { bot: BotProfileSnapshot }).bot.name).toBe('Platform Architect')
    expect(toolResults.ownerGetRenamedByNewSlug.isError).toBe(false)
    expect((toolResults.ownerGetRenamedByNewSlug.details as { bot: BotProfileSnapshot }).bot.id).toBe(teamBOwner.id)
  })
})
