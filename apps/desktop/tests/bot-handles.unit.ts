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
import { matchesBotSearchTerms, resolveOwnedTargetBot } from '../src/main/botSubBots'
import { BotToolRegistry } from '../src/main/botToolRegistry'
import { toolSummary, type AgentModelInfo } from '../src/shared/agentChat'
import {
  computeBotHandleMetadata,
  deriveBotNameSlug,
  formatBotHandle,
  formatBotHandleDisplay,
  formatBotNameHandle,
  listVisibleBotsForCaller,
  matchesChannelEventSearch,
  projectChannelMessageText,
  renderBotAgentsMd,
  resolveBotTarget,
  resolveChannelMentionFromText,
  resolveChannelMessageTarget,
  resolveExplicitChannelMention,
  type BotChannelEvent,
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
        setPersonaPrompt() {},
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
    for (const scope of ['direct_message', 'channel_message', 'owner_manage', 'stop_sub_bot', 'inspect_channel', 'visible'] as const) {
      for (const ref of ['secret-sub', '@secret-sub', '@secret-billing-sub']) {
        const res = resolveBotTarget({ callerBotId: 'mottled-crab', ref, bots, scope })
        expect(res.ok).toBe(false)
        if (!res.ok) {
          expect(res.code).toBe('not_found')
          expect(res.reason).not.toContain('Secret Billing Sub')
        }
      }
    }

    // Sub-bot targeting cross-channel peer or foreign sub-bot -> generic not_found, zero name leak!
    for (const ref of ['peer-arch', '@software-architect', 'secret-sub', '@secret-billing-sub']) {
      const res = resolveBotTarget({ callerBotId: 'calm-heron', ref, bots, scope: 'direct_message' })
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.code).toBe('not_found')
        expect(res.reason).not.toContain('Software Architect')
        expect(res.reason).not.toContain('Secret Billing Sub')
      }
    }

    // Visible-set cross-tool hint: sub-bot -> visible sibling via message_bot -> access_denied + post_channel_message hint
    const subToSiblingDirect = resolveBotTarget({
      callerBotId: 'calm-heron',
      ref: '@cafe-bot',
      bots,
      scope: 'direct_message',
    })
    expect(subToSiblingDirect).toMatchObject({ ok: false, code: 'access_denied', visibleHintKind: 'use_channel' })
    if (!subToSiblingDirect.ok) {
      expect(subToSiblingDirect.reason).toContain('post_channel_message')
      expect(subToSiblingDirect.reason).toContain('@mottled-crab')
    }

    // Visible-set cross-tool hint: top-level owner -> visible peer via post_channel_message -> access_denied + message_bot hint
    const ownerToPeerChannel = resolveBotTarget({
      callerBotId: 'mottled-crab',
      ref: '@software-architect',
      bots,
      scope: 'channel_message',
    })
    expect(ownerToPeerChannel).toMatchObject({ ok: false, code: 'access_denied', visibleHintKind: 'use_direct' })
    if (!ownerToPeerChannel.ok) {
      expect(ownerToPeerChannel.reason).toContain('message_bot')
    }

    // Visible-set cross-tool hint: top-level owner -> visible peer via bot_status -> access_denied + get_bot hint
    const ownerToPeerStatus = resolveBotTarget({
      callerBotId: 'mottled-crab',
      ref: '@software-architect',
      bots,
      scope: 'inspect_channel',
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
    expect(resolveBotTarget({ callerBotId: 'mottled-crab', ref: '@mottled-crab', bots, scope: 'channel_message' })).toMatchObject({
      ok: false,
      code: 'self_target',
    })
    expect(resolveBotTarget({ callerBotId: 'mottled-crab', ref: '@owner-lead', bots, scope: 'stop_sub_bot' })).toMatchObject({
      ok: false,
      code: 'self_target',
    })
    expect(resolveBotTarget({ callerBotId: 'mottled-crab', ref: '@mottled-crab', bots, scope: 'inspect_channel' })).toMatchObject({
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

  it('resolves explicit mentions in canonical ID -> name slug -> display name order and preserves quoted names', () => {
    // Canonical ID beats name slug ('qa-bot' resolves to id 'qa-bot', NOT amber-fox named 'qa-bot')
    expect(resolveExplicitChannelMention({ rawMention: '@qa-bot', senderBotId: 'mottled-crab', members })).toEqual({
      ok: true,
      mention: { botId: 'qa-bot', nameAtSend: 'QA' },
    })
    // Name slug with punctuation
    expect(resolveExplicitChannelMention({ rawMention: '@docs-wiki', senderBotId: 'mottled-crab', members })).toEqual({
      ok: true,
      mention: { botId: 'bot-1a2b3c4d5e', nameAtSend: 'Docs / Wiki' },
    })
    // Legacy quoted display name
    expect(resolveExplicitChannelMention({ rawMention: '@"Docs / Wiki"', senderBotId: 'mottled-crab', members })).toEqual({
      ok: true,
      mention: { botId: 'bot-1a2b3c4d5e', nameAtSend: 'Docs / Wiki' },
    })
    // Legacy ID
    expect(resolveExplicitChannelMention({ rawMention: '@bot-1a2b3c4d5e', senderBotId: 'mottled-crab', members })).toEqual({
      ok: true,
      mention: { botId: 'bot-1a2b3c4d5e', nameAtSend: 'Docs / Wiki' },
    })
  })

  it('extracts inline mentions longest-first with hyphen non-boundary and ignores emails and code spans', () => {
    // Longest-first: @qa-helper matches 'QA Helper', NOT 'QA'
    expect(
      resolveChannelMentionFromText({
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
    const nonPartial = resolveChannelMentionFromText({
      text: 'Hey @qa-helper check this',
      senderBotId: 'mottled-crab',
      members: onlyQa,
    })
    expect(nonPartial).toMatchObject({ ok: false, code: 'unknown_mention', unresolvedLabel: 'qa-helper' })

    // Inline code spans, fenced code blocks, emails, and @@ prefixes are ignored (zero false positives)
    expect(
      resolveChannelMentionFromText({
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

    // @<id> inline mention
    expect(
      resolveChannelMentionFromText({
        text: 'Ping @brisk-owl please.',
        senderBotId: 'mottled-crab',
        members,
      }),
    ).toEqual({
      ok: true,
      mention: { botId: 'brisk-owl', nameAtSend: 'QA Helper' },
    })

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
        resolveChannelMentionFromText({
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

    const projected = projectChannelMessageText(input, mentions, renamed)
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
      projectChannelMessageText(
        'Check @Docs Worker and @"Docs Worker" and @docs-worker.',
        mentions,
        renamedDollar,
      ),
    ).toBe('Check @Cost $100 $& $1 Bot and @"Cost $100 $& $1 Bot" and @cost-100-1-bot.')

    // Even when old display name's slug equals the canonical bot ID, @<id> MUST NEVER be rewritten on rename!
    const idSlugMentions = [{ botId: 'mottled-crab', nameAtSend: 'Mottled Crab' }]
    const projectedIdSafe = projectChannelMessageText(
      'Keep @mottled-crab intact, update @Mottled Crab and @"Mottled Crab".',
      idSlugMentions,
      renamed,
    )
    expect(projectedIdSafe).toBe('Keep @mottled-crab intact, update @Release Scribe and @"Release Scribe".')

    // Renaming to emoji-only (empty slug) falls back to stable @<id> for slug mentions
    const renamedEmoji = new Map([['mottled-crab', '🔥']])
    expect(projectChannelMessageText('Hey @docs-worker check this', mentions, renamedEmoji)).toBe(
      'Hey @mottled-crab check this',
    )
  })

  it('matches @<id>, bare <id>, @<name-slug>, and bare <name-slug> in channel event search', () => {
    const ev: BotChannelEvent = {
      channelId: 'mottled-crab',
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

    expect(matchesChannelEventSearch(ev, '@calm-heron', currentNames)).toBe(true)
    expect(matchesChannelEventSearch(ev, 'calm-heron', currentNames)).toBe(true)
    expect(matchesChannelEventSearch(ev, '@release-captain', currentNames)).toBe(true)
    expect(matchesChannelEventSearch(ev, 'release-captain', currentNames)).toBe(true)
    expect(matchesChannelEventSearch(ev, '@qa-release', currentNames)).toBe(true)
    expect(matchesChannelEventSearch(ev, '@lead-owner', currentNames)).toBe(true)
    expect(matchesChannelEventSearch(ev, '@mottled-crab', currentNames)).toBe(true)
    expect(matchesChannelEventSearch(ev, '@nonexistent-bot', currentNames)).toBe(false)

    // matchesBotSearchTerms also NFKD-normalizes accented @handle search terms
    const accentedBot = { id: 'bot-cafe01', name: 'Café Bot', about: 'Brews docs.' }
    expect(matchesBotSearchTerms(accentedBot, ['@café-bot'])).toBe(true)
    expect(matchesBotSearchTerms(accentedBot, ['@cafe-bot'])).toBe(true)
    expect(matchesBotSearchTerms(accentedBot, ['@bot-cafe01'])).toBe(true)
  })

  it('resolves post_channel_message targets consistently across mention, botId, inline text, peer hints, and foreign sub-bot isolation', () => {
    const allBots = [
      { id: 'owner-1', name: 'Lead', parentBotId: null },
      { id: 'sub-1', name: 'QA / Release', parentBotId: 'owner-1' },
      { id: 'peer-1', name: 'Software Architect', parentBotId: null },
      { id: 'foreign-1', name: 'Hidden Worker', parentBotId: 'peer-1' },
    ]

    // Both mention and botId resolving to same canonical bot -> ok
    expect(
      resolveChannelMessageTarget({
        senderBotId: 'owner-1',
        mention: '@QA / Release',
        targetBotId: '@qa-release',
        text: 'hello',
        allBots,
      }),
    ).toMatchObject({ ok: true, target: { id: 'sub-1' } })

    // Conflicting mention and botId -> multiple_recipients
    expect(
      resolveChannelMessageTarget({
        senderBotId: 'owner-1',
        mention: '@sub-1',
        targetBotId: '@owner-1',
        text: 'hello',
        allBots,
      }),
    ).toMatchObject({ ok: false, code: 'self_message' })

    // Inline peer mention from top-level owner -> access_denied with message_bot hint
    const peerHint = resolveChannelMessageTarget({
      senderBotId: 'owner-1',
      text: 'Hey @software-architect help!',
      allBots,
    })
    expect(peerHint).toMatchObject({ ok: false, code: 'access_denied' })
    if (!peerHint.ok) expect(peerHint.reason).toContain('message_bot')

    // Foreign sub-bot by ID or slug -> unknown_mention with zero name leak
    const foreignAttempt = resolveChannelMessageTarget({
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
        if (sessionId === ownerId && message === 'RUN_OWNER_HANDLES') {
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
    expect(ownerAgentsMd).toContain('`@<name-slug>`/`@<id>`')
    expect(subAgentsMd).toContain(`\`@qa-release\``)
    expect(subAgentsMd).toContain(`\`@${sub.id}\``)
    expect(subAgentsMd).toContain(`Parent handles: \`@principal-lead\` / \`@${owner.id}\``)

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
    expect(toolResults.statusBySlug.text).toContain(`Sub-bot "QA / Release" (@qa-release / @${sub.id})`)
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
  })
})
