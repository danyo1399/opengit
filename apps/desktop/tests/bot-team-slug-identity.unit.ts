/**
 * Unit and service integration tests for issue #238:
 * - Team-scoped unique display names and unique non-empty ASCII derived slugs
 * - Reserved `@all` slug protection & compatible `@all` canonical expansion (#241 coordination)
 * - Self-rename exclusion, own-slug-equals-own-ID allowance, cross-team reuse, delete-frees-slug
 * - Concurrency-safe create/rename serialization (team-scoped lock + SQLite BEGIN IMMEDIATE)
 * - `mintBotId` avoiding existing team members' derived slugs and reserved slugs
 * - Non-destructive legacy duplicate / unsluggable / reserved / ID-colliding detection & blocking
 * - Slug-only team chat addressing (`@<slug>` case-insensitive, atomic rejection of `@<id>`/`@Name`/`@"Name"`)
 * - Tool/API `slug` + `mention` exposure (`list_bots`, `get_bot`, `bot_status`, `read_team`, `get_team_event`, `search_team`, `getTeam`)
 * - Reminders (`formatTeamResponseObligationReminder`), turn instructions (`renderBotTurnInstructions`), and `AGENTS.md` <= 275 words
 */
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentModelInfo } from '../src/shared/agentChat'
import type {
  AgentChatSessionEvent,
  AgentChatSessionHandle,
  AiBackend,
  CreateChatSessionOptions,
} from '../src/main/aiBackend'
import {
  botNameError,
  extractTeamMentionTokens,
  findTeamNameCollisions,
  formatBotHandleDisplay,
  formatBotNameHandle,
  formatTeamEventForReadTool,
  formatTeamEventSummary,
  formatTeamResponseObligationReminder,
  isReservedTeamMemberSlug,
  normalizeDisplayNameKey,
  projectTeamMessageText,
  renderBotAgentsMd,
  renderBotTurnInstructions,
  resolveExplicitTeamMention,
  resolveTeamMemberAttribution,
  resolveTeamMessageMentions,
  validateTeamMemberNameUniqueness,
  type BotTeamEvent,
} from '../src/shared/bots'
import {
  REMOTE_WEB_COOKIE_NAME,
  REMOTE_WEB_CSRF_HEADER,
  sanitizeBotTeamDetailForWeb,
} from '../src/shared/remoteWeb'
import { createBotsApi } from '../src/main/bots'
import { openBotsDb } from '../src/main/botsDb'
import { BotToolRegistry } from '../src/main/botToolRegistry'
import { queryBotForGet, queryBotsForList } from '../src/main/botSubBots'
import { createEventBus } from '../src/main/events'
import { createRemoteWebServer } from '../src/main/remoteWebServer'

const tempDirs: string[] = []
const closeables: Array<() => void | Promise<void>> = []

async function makeTempDir(prefix = 'opengit-team-slug-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (closeables.length > 0) {
    const close = closeables.pop()
    try {
      await close?.()
    } catch {
      // Ignore cleanup error in teardown.
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

type FakeToolResult = {
  isError: boolean
  blocked?: boolean
  text: string
  details?: unknown
}

const TEST_MODEL: AgentModelInfo = {
  provider: 'test',
  id: 'mock-1',
  name: 'Mock 1',
  providerName: 'Test',
  reasoning: false,
  images: false,
}

function createFakeBotBackend(opts: {
  onPrompt?: (ctx: {
    sessionId: string
    message: string
    emit: (event: AgentChatSessionEvent) => void
    callTool: (toolName: string, input: Record<string, unknown>) => Promise<FakeToolResult>
  }) => Promise<void> | void
}) {
  const backend = {
    async listCatalogProviders() {
      return []
    },
    async listAvailableModels() {
      return [TEST_MODEL]
    },
    async listChatModels() {
      return [TEST_MODEL]
    },
    async complete() {
      return { text: 'ok' }
    },
    async createChatSession(sessionOptions: CreateChatSessionOptions) {
      const listeners = new Set<(ev: AgentChatSessionEvent) => void>()
      const emit = (ev: AgentChatSessionEvent) => {
        for (const fn of listeners) fn(ev)
      }
      const toolsByName = new Map((sessionOptions.toolSet?.customTools ?? []).map((t) => [t.name, t]))
      const callTool = async (toolName: string, input: Record<string, unknown>): Promise<FakeToolResult> => {
        const toolCallId = `tc-${Math.random().toString(36).slice(2, 10)}`
        if (sessionOptions.beforeToolCall) {
          const decision = await sessionOptions.beforeToolCall({ toolCallId, toolName, input })
          if (decision?.block) {
            return {
              isError: true,
              blocked: true,
              text: decision.reason ?? 'Blocked by policy.',
              details: { blocked: true, reason: decision.reason },
            }
          }
        }
        const tool = toolsByName.get(toolName)
        if (!tool) {
          return { isError: true, text: `Tool "${toolName}" not registered.` }
        }
        const res = await tool.execute(input)
        return { isError: Boolean(res.isError), text: res.text, details: res.details }
      }

      const handle = {
        id: sessionOptions.sessionId ?? 's',
        sessionFile: sessionOptions.sessionFile ?? null,
        model: TEST_MODEL,
        reasoningEffort: 'off' as const,
        isStreaming: false,
        isCompacting: false,
        subscribe(fn: (ev: AgentChatSessionEvent) => void) {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
        async prompt(message: string) {
          handle.isStreaming = true
          try {
            await opts.onPrompt?.({
              sessionId: sessionOptions.sessionId ?? 's',
              message,
              emit,
              callTool,
            })
          } finally {
            handle.isStreaming = false
          }
        },
        async abort() {},
        async setModel() {},
        async syncModel() {},
        setReasoningEffort() {},
        async compact() {},
        async dispose() {
          listeners.clear()
        },
      }
      return handle as unknown as AgentChatSessionHandle
    },
    shutdown() {},
  } as unknown as AiBackend
  return { backend }
}

async function waitFor<T>(get: () => T | Promise<T>, pred: (val: T) => boolean, timeoutMs = 4000): Promise<T> {
  const start = Date.now()
  let last = await get()
  while (Date.now() - start < timeoutMs) {
    if (pred(last)) return last
    await new Promise((r) => setTimeout(r, 15))
    last = await get()
  }
  throw new Error(`waitFor timed out (last=${JSON.stringify(last)})`)
}

describe('Team uniqueness validation, reserved @all, and legacy collision detection (FR-1, FR-2)', () => {
  it('enforces all four uniqueness invariants plus reserved @all, allowing case/punctuation self-rename and own-ID match', () => {
    expect(normalizeDisplayNameKey('  QA   Bot  ')).toBe('qa bot')
    expect(isReservedTeamMemberSlug('all')).toBe(true)
    expect(isReservedTeamMemberSlug('ALL')).toBe(true)
    expect(isReservedTeamMemberSlug('qa-bot')).toBe(false)

    // botNameError rejects empty ASCII slugs and reserved @all
    expect(botNameError('🔥🚀')).toMatch(/ASCII letter or digit/i)
    expect(botNameError('アシスタント')).toMatch(/ASCII letter or digit/i)
    expect(botNameError('All')).toMatch(/@all/i)
    expect(botNameError('  all!  ')).toMatch(/@all/i)
    expect(botNameError('QA Bot')).toBeUndefined()

    const team = [
      { id: 'team-lead', name: 'Lead' },
      { id: 'brisk-owl', name: 'QA Bot' },
      { id: 'swift-lynx', name: 'Swift Lynx' },
    ]

    // 1. Duplicate normalized display name
    const dupName = validateTeamMemberNameUniqueness({ name: '  qa   bot ', teamMembers: team })
    expect(dupName).toMatchObject({
      ok: false,
      code: 'duplicate_name',
      conflictingBotId: 'brisk-owl',
      conflictingBotName: 'QA Bot',
      conflictingBotSlug: 'qa-bot',
    })

    // 2. Duplicate derived slug (different punctuation/spacing)
    const dupSlug = validateTeamMemberNameUniqueness({ name: 'QA-Bot', teamMembers: team })
    expect(dupSlug).toMatchObject({
      ok: false,
      code: 'duplicate_slug',
      slug: 'qa-bot',
      conflictingBotId: 'brisk-owl',
    })

    // 3. Non-empty derived slug (emoji-only / CJK-only rejected)
    expect(validateTeamMemberNameUniqueness({ name: '🤖✨', teamMembers: team })).toMatchObject({
      ok: false,
      code: 'empty_slug',
      slug: null,
    })
    expect(validateTeamMemberNameUniqueness({ name: 'テスト', teamMembers: team })).toMatchObject({
      ok: false,
      code: 'empty_slug',
      slug: null,
    })

    // 4. Reserved `@all` rejected
    expect(validateTeamMemberNameUniqueness({ name: 'All', teamMembers: team })).toMatchObject({
      ok: false,
      code: 'reserved_slug',
      slug: 'all',
    })

    // 5. Colliding with ANOTHER member's canonical botId rejected
    expect(validateTeamMemberNameUniqueness({ name: 'Brisk Owl', teamMembers: team })).toMatchObject({
      ok: false,
      code: 'collides_with_bot_id',
      slug: 'brisk-owl',
      conflictingBotId: 'brisk-owl',
    })

    // Self-rename exclusion: case/punctuation-only self-rename succeeds cleanly!
    expect(
      validateTeamMemberNameUniqueness({ name: 'qa bot', teamMembers: team, excludeBotId: 'brisk-owl' }),
    ).toEqual({
      ok: true,
      slug: 'qa-bot',
      mention: '@qa-bot',
      normalizedName: 'qa bot',
    })
    expect(
      validateTeamMemberNameUniqueness({ name: 'QA-Bot', teamMembers: team, excludeBotId: 'brisk-owl' }),
    ).toEqual({
      ok: true,
      slug: 'qa-bot',
      mention: '@qa-bot',
      normalizedName: 'qa-bot',
    })

    // Own slug === own canonical botId is explicitly allowed!
    expect(
      validateTeamMemberNameUniqueness({ name: 'Brisk Owl', teamMembers: team, excludeBotId: 'brisk-owl' }),
    ).toEqual({
      ok: true,
      slug: 'brisk-owl',
      mention: '@brisk-owl',
      normalizedName: 'brisk owl',
    })
  })

  it('detects legacy duplicates, unsluggable names, reserved @all, and canonical-ID collisions via findTeamNameCollisions', () => {
    const legacyTeam = [
      { id: 'lead-1', name: 'Lead' },
      { id: 'sub-a', name: 'Helper' },
      { id: 'sub-b', name: 'helper' }, // duplicate normalized name
      { id: 'sub-c', name: 'QA Bot' },
      { id: 'sub-d', name: 'QA-Bot' }, // duplicate derived slug
      { id: 'sub-e', name: '🔥' }, // empty ASCII slug
      { id: 'sub-f', name: 'All' }, // reserved slug
      { id: 'alpha-id', name: 'Primary' },
      { id: 'sub-g', name: 'Alpha ID' }, // slug 'alpha-id' collides with alpha-id's canonical botId
      { id: 'self-slug', name: 'Self Slug' }, // own slug === own ID -> VALID (no issue!)
    ]

    const report = findTeamNameCollisions(legacyTeam)
    expect(report.hasCollisions).toBe(true)
    expect(report.issuesByBotId['lead-1']).toBeUndefined()
    expect(report.issuesByBotId['alpha-id']).toBeUndefined()
    expect(report.issuesByBotId['self-slug']).toBeUndefined()
    expect(report.issuesByBotId['sub-a']?.[0]?.kind).toBe('duplicate_name')
    expect(report.issuesByBotId['sub-b']?.[0]?.kind).toBe('duplicate_name')
    expect(report.issuesByBotId['sub-c']?.[0]?.kind).toBe('duplicate_slug')
    expect(report.issuesByBotId['sub-d']?.[0]?.kind).toBe('duplicate_slug')
    expect(report.issuesByBotId['sub-e']?.[0]?.kind).toBe('empty_slug')
    expect(report.issuesByBotId['sub-f']?.[0]?.kind).toBe('reserved_slug')
    expect(report.issuesByBotId['sub-g']?.[0]?.kind).toBe('collides_with_bot_id')
  })
})

describe('Slug-only team chat addressing, @all compatibility, reminders, and projection (FR-3, FR-4, FR-5, FR-7)', () => {
  const allBots = [
    { id: 'lead-1', name: 'Team Lead', parentBotId: null },
    { id: 'brisk-owl', name: 'QA Bot', parentBotId: 'lead-1' },
    { id: 'swift-lynx', name: 'Swift Lynx', parentBotId: 'lead-1' }, // own slug === own ID
    { id: 'peer-1', name: 'External Peer', parentBotId: null },
    { id: 'foreign-sub', name: 'Foreign Worker', parentBotId: 'peer-1' },
  ]

  it('accepts case-insensitive @<slug> and own-ID-matching slug, rejects @<id>, @Display Name, @"Display Name" atomically with @<slug> guidance', () => {
    // Case-insensitive @<slug> + own-slug === own-ID + deduplication
    const ok = resolveTeamMessageMentions({
      senderBotId: 'lead-1',
      text: 'Hey @QA-Bot and @swift-lynx and @qa-bot please review `@brisk-owl` and `code`',
      allBots,
    })
    expect(ok.ok).toBe(true)
    if (ok.ok) {
      expect(ok.mentions).toEqual([
        { botId: 'brisk-owl', nameAtSend: 'QA Bot' },
        { botId: 'swift-lynx', nameAtSend: 'Swift Lynx' },
      ])
    }

    // Canonical ID (when id !== slug) -> rejected atomically telling sender the current @<slug>
    const idReject = resolveTeamMessageMentions({
      senderBotId: 'lead-1',
      text: 'Ping @brisk-owl please',
      allBots,
    })
    expect(idReject.ok).toBe(false)
    if (!idReject.ok) {
      expect(idReject.code).toBe('invalid_args')
      expect(idReject.reason).toContain('@qa-bot')
      expect(idReject.reason).toContain('QA Bot')
    }

    // Unquoted @Display Name -> rejected atomically telling sender @<slug>
    const nameReject = resolveTeamMessageMentions({
      senderBotId: 'lead-1',
      text: 'Ping @QA Bot please',
      allBots,
    })
    expect(nameReject.ok).toBe(false)
    if (!nameReject.ok) {
      expect(nameReject.code).toBe('invalid_args')
      expect(nameReject.reason).toContain('@qa-bot')
    }

    // Quoted @"Display Name" -> rejected atomically telling sender @<slug>
    const quotedReject = resolveTeamMessageMentions({
      senderBotId: 'lead-1',
      text: 'Ping @"QA Bot" please',
      allBots,
    })
    expect(quotedReject.ok).toBe(false)
    if (!quotedReject.ok) {
      expect(quotedReject.code).toBe('invalid_args')
      expect(quotedReject.reason).toContain('@qa-bot')
    }

    // Zero-leakage for foreign sub-bot, routing hint for visible external top-level peer
    const foreign = resolveTeamMessageMentions({
      senderBotId: 'lead-1',
      text: 'Ping @foreign-worker',
      allBots,
    })
    expect(foreign.ok).toBe(false)
    if (!foreign.ok) {
      expect(foreign.code).toBe('unknown_mention')
      expect(foreign.reason).not.toContain('Foreign Worker')
    }
    const peer = resolveTeamMessageMentions({
      senderBotId: 'lead-1',
      text: 'Ping @external-peer',
      allBots,
    })
    expect(peer.ok).toBe(false)
    if (!peer.ok) {
      expect(peer.code).toBe('access_denied')
      expect(peer.reason).toContain('message_bot')
    }
  })

  it('handles @all compatibly by expanding to all other canonical team members without shadowing or rewriting', () => {
    // @all expands to all other current team members (excluding sender), deduplicated with explicit @<slug>
    const broadcast = resolveTeamMessageMentions({
      senderBotId: 'lead-1',
      text: 'Hey @all and @QA-Bot, sync at 3pm (ignore `@all`)',
      allBots,
    })
    expect(broadcast.ok).toBe(true)
    if (broadcast.ok) {
      expect(broadcast.mentionAll).toBe(true)
      expect(broadcast.mentions.map((m) => m.botId)).toEqual(['brisk-owl', 'swift-lynx'])
    }

    // Solo team leader @ALL is rejected with a clear validation error (#241)
    const soloBroadcast = resolveTeamMessageMentions({
      senderBotId: 'solo-lead',
      text: 'Hey @ALL solo check',
      allBots: [{ id: 'solo-lead', name: 'Solo Lead', parentBotId: null }],
    })
    expect(soloBroadcast.ok).toBe(false)
    if (!soloBroadcast.ok) {
      expect(soloBroadcast.code).toBe('invalid_args')
      expect(soloBroadcast.reason).toMatch(/no other current members/i)
    }

    // Backticked `@all` is ignored as literal code
    const backtickAll = resolveTeamMessageMentions({
      senderBotId: 'lead-1',
      text: 'Use `@all` in docs',
      allBots,
    })
    expect(backtickAll).toEqual({ ok: true, teamId: 'lead-1', mentions: [], targets: [], mentionAll: false })

    // Quoted @"all" is rejected (slug-only rules)
    const quotedAll = resolveTeamMessageMentions({
      senderBotId: 'lead-1',
      text: 'Hey @"all"',
      allBots,
    })
    expect(quotedAll.ok).toBe(false)

    // Single-member resolveExplicitTeamMention rejects @all
    expect(
      resolveExplicitTeamMention({ rawMention: '@all', senderBotId: 'lead-1', members: allBots.slice(0, 3) }),
    ).toMatchObject({ ok: false, code: 'invalid_mention' })

    // projectTeamMessageText never rewrites @all even if a legacy member was named "All"
    expect(
      projectTeamMessageText(
        'Hey @all please review',
        [{ botId: 'legacy-all', nameAtSend: 'All' }],
        new Map([['legacy-all', 'Renamed Bot']]),
      ),
    ).toBe('Hey @all please review')

    // Valid slug followed by English word matching another member's multi-word name does NOT false-match!
    const membersWithOverlap = [
      { id: 'lead-1', name: 'Lead' },
      { id: 'qa-1', name: 'QA' },
      { id: 'qa-rev', name: 'QA Review' },
    ]
    expect(extractTeamMentionTokens('Hey @qa review this PR', membersWithOverlap)).toEqual(['qa'])
  })

  it('formats reminders, turn instructions, AGENTS.md (<= 275 words), and deleted-member snapshot attribution with @<slug>', () => {
    const reminder = formatTeamResponseObligationReminder({
      teamId: 'lead-1',
      teamSeq: 12,
      senderBotId: 'brisk-owl',
      senderBotName: 'QA Bot',
      attempt: 1,
      maxAttempts: 2,
    })
    expect(reminder).toContain('@qa-bot')
    expect(reminder).toContain('@<slug>')
    expect(reminder).toContain('list_bots(scope: "team")')

    const turnInstructions = renderBotTurnInstructions({
      activeBotOrigin: {
        botId: 'brisk-owl',
        botName: 'QA Bot',
        hops: 1,
        maxHops: 5,
        teamId: 'lead-1',
        teamSeq: 12,
      },
    })
    expect(turnInstructions).toContain('@<slug>')
    expect(turnInstructions).toContain('list_bots(scope: "team")')

    const agentsMd = renderBotAgentsMd({
      id: 'lead-1',
      name: 'Team Lead',
      createdAt: Date.UTC(2026, 11, 31),
      about: 'Leads team.',
    })
    expect(agentsMd).toContain('`@<slug>`/`@all` broadcast')
    expect(agentsMd).not.toContain('list_bots')
    const guidanceStart = agentsMd.indexOf('## Conversation history and rules')
    const guidanceWords = agentsMd.slice(guidanceStart).trim().split(/\s+/).filter(Boolean)
    expect(guidanceWords.length).toBeLessThanOrEqual(275)

    // Attribution: live -> current @<slug>; deleted -> snapshot @<slug>; deleted unsluggable -> nameAtSend fallback
    const currentNames = new Map([['b1', 'Release Captain']])
    expect(resolveTeamMemberAttribution('b1', 'QA Bot', currentNames)).toEqual({
      botId: 'b1',
      displayName: 'Release Captain',
      slug: 'release-captain',
      mention: '@release-captain',
      deleted: false,
    })
    expect(resolveTeamMemberAttribution('b2', 'QA Bot', currentNames)).toEqual({
      botId: 'b2',
      displayName: 'QA Bot',
      slug: 'qa-bot',
      mention: '@qa-bot',
      deleted: true,
    })
    expect(resolveTeamMemberAttribution('b3', '🔥', currentNames)).toEqual({
      botId: 'b3',
      displayName: '🔥',
      slug: null,
      mention: '🔥',
      deleted: true,
    })

    // Historical event keeps canonical botId while projecting @<slug> on read
    const ev: BotTeamEvent = {
      teamId: 'lead-1',
      seq: 5,
      type: 'message.posted',
      actorBotId: 'b1',
      payload: {
        senderBotId: 'b1',
        senderNameAtSend: 'QA Bot',
        mentions: [{ botId: 'b2', nameAtSend: 'Docs Worker' }],
        text: 'Hey @docs-worker see @b2',
      },
      at: 1_700_000_000_000,
    }
    expect(formatTeamEventSummary(ev, currentNames)).toContain('@release-captain → @docs-worker:')
    expect(formatTeamEventForReadTool(ev, currentNames).rendered).toContain('@release-captain (Release Captain) → @docs-worker')
  })
})

describe('Service enforcement: concurrency, mintBotId slug-avoidance, delete reuse, legacy warnings, and tool outputs', () => {
  it('enforces uniqueness across create/rename/concurrency, mintBotId avoids team slugs, cross-team reuse and delete-frees-slug work', async () => {
    const dir = await makeTempDir()
    const generatedIds = ['lead-one', 'qa-bot', 'all', 'fresh-id-1', 'fresh-id-2', 'fresh-id-3']
    let genIdx = 0
    const fake = createFakeBotBackend({})
    const mgr = createBotsApi({
      backend: fake.backend,
      dataDir: () => dir,
      emitEvent: () => undefined,
      generateBotIdSlug: () => generatedIds[genIdx++] ?? `gen-${genIdx}`,
    })
    closeables.push(() => mgr.shutdown())

    // Create Team A leader ('Lead One' -> id 'lead-one', slug 'lead-one': own slug === own ID allowed!)
    const leaderA = await mgr.api.create({ name: 'Lead One', about: 'Team A leader.' })
    expect(leaderA.id).toBe('lead-one')

    // Reject unsluggable & reserved @all on create
    await expect(mgr.api.create({ name: '🔥🚀', about: '' })).rejects.toThrow(/ASCII letter or digit/i)
    await expect(mgr.api.create({ name: 'All', about: '' })).rejects.toThrow(/@all/i)

    // Create sub-bot 'QA Bot' (mintBotId receives 'qa-bot' next — wait, 'qa-bot' is not yet an existing member's slug,
    // so let's first create 'QA Bot' with id 'qa-bot', THEN create another sub-bot where generator tries 'qa-bot' & 'all'!)
    // Actually let's test mintBotId skipping existing member's slug directly:
    const qaSub = await mgr.api.create({ name: 'QA Bot', about: '', parentBotId: leaderA.id })
    expect(qaSub.id).toBe('qa-bot') // own slug === own ID allowed!

    // Now reset generator so next sub-bot tries 'lead-one' (existing leader slug), 'qa-bot' (existing sub slug), 'all' (reserved), then 'fresh-id-1'
    generatedIds.splice(genIdx, 0, 'lead-one', 'qa-bot', 'all', 'fresh-safe-id')
    const docsSub = await mgr.api.create({ name: 'Docs Worker', about: '', parentBotId: leaderA.id })
    expect(docsSub.id).toBe('fresh-safe-id')

    // Duplicate display name, duplicate derived slug, reserved @all, emoji-only, and another member's canonical ID all rejected in Team A
    await expect(mgr.api.create({ name: 'qa   bot', about: '', parentBotId: leaderA.id })).rejects.toThrow(/QA Bot/i)
    await expect(mgr.api.create({ name: 'QA-Bot', about: '', parentBotId: leaderA.id })).rejects.toThrow(/@qa-bot/i)
    await expect(mgr.api.create({ name: 'Fresh Safe ID', about: '', parentBotId: leaderA.id })).rejects.toThrow(/canonical ID/i)
    await expect(mgr.api.create({ name: '🤖', about: '', parentBotId: leaderA.id })).rejects.toThrow(/ASCII/i)
    await expect(mgr.api.create({ name: 'all', about: '', parentBotId: leaderA.id })).rejects.toThrow(/@all/i)

    // Separate Team B and top-level peer CAN reuse 'Lead One' and 'QA Bot'!
    const leaderB = await mgr.api.create({ name: 'Lead One', about: 'Team B leader.' })
    const qaSubB = await mgr.api.create({ name: 'QA Bot', about: 'Team B QA.', parentBotId: leaderB.id })
    expect(qaSubB.name).toBe('QA Bot')

    // Self-rename changing only case/punctuation succeeds!
    const renamedSelf = await mgr.api.update(qaSub.id, { name: 'qa-bot' })
    expect(renamedSelf.name).toBe('qa-bot')
    const renamedSelf2 = await mgr.api.update(qaSub.id, { name: 'QA Bot' })
    expect(renamedSelf2.name).toBe('QA Bot')

    // Concurrent creates competing for the same derived slug in Team A: exactly ONE succeeds!
    const createResults = await Promise.allSettled([
      mgr.api.create({ name: 'Release Ops', about: '', parentBotId: leaderA.id }),
      mgr.api.create({ name: 'Release-Ops', about: '', parentBotId: leaderA.id }),
      mgr.api.create({ name: 'release   ops', about: '', parentBotId: leaderA.id }),
    ])
    const createFulfilled = createResults.filter((r) => r.status === 'fulfilled')
    const createRejected = createResults.filter((r) => r.status === 'rejected')
    expect(createFulfilled).toHaveLength(1)
    expect(createRejected).toHaveLength(2)

    // Concurrent renames competing for the same slug in Team A: exactly ONE succeeds!
    const extraSub = await mgr.api.create({ name: 'Extra Sub', about: '', parentBotId: leaderA.id })
    const renameResults = await Promise.allSettled([
      mgr.api.update(docsSub.id, { name: 'Platform SRE' }),
      mgr.api.update(extraSub.id, { name: 'Platform-SRE' }),
    ])
    expect(renameResults.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(renameResults.filter((r) => r.status === 'rejected')).toHaveLength(1)

    // Deleting a member frees its name/slug for reuse
    await mgr.api.delete(qaSub.id)
    const reusedQa = await mgr.api.create({ name: 'QA Bot', about: 'New QA.', parentBotId: leaderA.id })
    expect(reusedQa.name).toBe('QA Bot')
  })

  it('surfaces legacy duplicate/unsluggable warnings in tools & getTeam without auto-renaming, blocks legacy mentions, and allows non-name edits', async () => {
    const dir = await makeTempDir()
    const toolResults: Record<string, FakeToolResult> = {}
    let leaderId = ''
    let legacyDup1Id = ''
    let legacyEmojiId = ''

    const fake = createFakeBotBackend({
      onPrompt: async ({ sessionId, message, emit, callTool }) => {
        if (sessionId === leaderId && message.includes('INSPECT_LEGACY')) {
          toolResults.listTeam = await callTool('list_bots', { scope: 'team' })
          toolResults.getDup = await callTool('get_bot', { botId: `@${legacyDup1Id}` })
          toolResults.statusDup = await callTool('bot_status', { botId: `@${legacyDup1Id}` })
          toolResults.statusEmoji = await callTool('bot_status', { botId: `@${legacyEmojiId}` })
          toolResults.postDup = await callTool('post_team_message', { text: 'Hey @helper check this' })
          toolResults.postEmojiById = await callTool('post_team_message', { text: `Hey @${legacyEmojiId} check this` })
          toolResults.postGood = await callTool('post_team_message', { text: 'Hey @clean-worker check this' })
          toolResults.readTeam = await callTool('read_team', {})
          toolResults.searchTeam = await callTool('search_team', { actor: `@${leaderId}` })
          toolResults.updateConflict = await callTool('update_bot', { botId: '@clean-worker', name: 'Helper' })
        } else if (message.includes('check this')) {
          await callTool('respond_to_team_message', { noResponse: true })
        }
        emit({ type: 'text', delta: 'ok' })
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

    const leader = await mgr.api.create({ name: 'Team Lead', about: 'Leader.' })
    const clean = await mgr.api.create({ name: 'Clean Worker', about: 'Valid member.', parentBotId: leader.id })
    const dup1 = await mgr.api.create({ name: 'Helper One', about: 'Will become legacy dup.', parentBotId: leader.id })
    const dup2 = await mgr.api.create({ name: 'Helper Two', about: 'Will become legacy dup.', parentBotId: leader.id })
    const emojiBot = await mgr.api.create({ name: 'Temp Emoji', about: 'Will become legacy emoji.', parentBotId: leader.id })
    leaderId = leader.id
    legacyDup1Id = dup1.id
    legacyEmojiId = emojiBot.id

    // Seed pre-#238 legacy duplicate and emoji-only rows directly in SQLite (no auto-rename!).
    const rawSqlite = new DatabaseSync(path.join(dir, 'bots.sqlite'))
    try {
      rawSqlite.prepare('UPDATE bots SET name = ? WHERE id = ?').run('Helper', dup1.id)
      rawSqlite.prepare('UPDATE bots SET name = ? WHERE id = ?').run('Helper', dup2.id)
      rawSqlite.prepare('UPDATE bots SET name = ? WHERE id = ?').run('🔥', emojiBot.id)
    } finally {
      rawSqlite.close()
    }

    // Non-name edit on legacy emoji bot still succeeds (leaves name untouched)!
    const editedEmoji = await mgr.api.update(emojiBot.id, { name: '🔥', about: 'Updated about without renaming.' })
    expect(editedEmoji.name).toBe('🔥')
    expect(editedEmoji.about).toBe('Updated about without renaming.')

    // getTeam & sanitizeBotTeamDetailForWeb expose slugs, mentions, and legacy collision warnings
    const teamDetail = await mgr.api.getTeam(leader.id)
    expect(teamDetail.nameCollisions?.length).toBeGreaterThanOrEqual(3)
    const cleanParticipant = teamDetail.participants.find((p) => p.botId === clean.id)!
    expect(cleanParticipant.slug).toBe('clean-worker')
    expect(cleanParticipant.mention).toBe('@clean-worker')
    expect(cleanParticipant.nameCollisionWarning).toBeUndefined()

    const dupParticipant = teamDetail.participants.find((p) => p.botId === dup1.id)!
    expect(dupParticipant.slug).toBeNull()
    expect(dupParticipant.mention).toBeNull()
    expect(dupParticipant.nameCollisionWarning).toMatch(/duplicates/i)

    const emojiParticipant = teamDetail.participants.find((p) => p.botId === emojiBot.id)!
    expect(emojiParticipant.slug).toBeNull()
    expect(emojiParticipant.mention).toBeNull()
    expect(emojiParticipant.nameCollisionWarning).toMatch(/ASCII/i)

    const sanitizedDetail = sanitizeBotTeamDetailForWeb(teamDetail)
    expect(sanitizedDetail.nameCollisions?.length).toBe(teamDetail.nameCollisions?.length)

    // Exercise bot tools
    await mgr.api.prompt(leader.id, 'INSPECT_LEGACY')
    await waitFor(() => Boolean(toolResults.updateConflict), Boolean)

    // list_bots(scope: 'team') exposes explicit slug & mention + legacy collision warning
    expect(toolResults.listTeam.isError).toBe(false)
    expect(toolResults.listTeam.text).toMatch(/Warning \(team naming conflicts/i)
    const listDetails = toolResults.listTeam.details as {
      bots: Array<{ id: string; slug: string | null; mention: string | null; teamNameWarning?: string }>
      teamNameCollisions?: Array<{ botId: string; kind: string }>
    }
    expect(listDetails.teamNameCollisions?.length).toBeGreaterThanOrEqual(3)
    expect(listDetails.bots.find((b) => b.id === clean.id)).toMatchObject({
      slug: 'clean-worker',
      mention: '@clean-worker',
    })
    expect(listDetails.bots.find((b) => b.id === dup1.id)).toMatchObject({
      slug: null,
      mention: null,
    })
    expect(listDetails.bots.find((b) => b.id === emojiBot.id)).toMatchObject({
      slug: null,
      mention: null,
    })

    // get_bot & bot_status expose warning and null slug/mention for legacy conflicted members
    expect(toolResults.getDup.text).toMatch(/Warning:/i)
    expect((toolResults.getDup.details as { bot: { slug: string | null; mention: string | null } }).bot).toMatchObject({
      slug: null,
      mention: null,
    })
    expect(toolResults.statusDup.text).toContain('Team mention: unavailable')
    expect(toolResults.statusEmoji.text).toContain('Team mention: unavailable')

    // Team-chat mentions fail atomically for legacy duplicate & emoji-only members (NO fallback to @<id>!)
    expect(toolResults.postDup.isError).toBe(true)
    expect(toolResults.postDup.text).toMatch(/Rename/i)
    expect(toolResults.postDup.text).not.toContain(`@${dup1.id}`)
    expect(toolResults.postEmojiById.isError).toBe(true)
    expect(toolResults.postEmojiById.text).toMatch(/rename/i)

    // Clean member mention succeeds and projects @<slug> in read_team & search_team
    expect(toolResults.postGood.isError).toBe(false)
    expect(toolResults.readTeam.text).toContain('@team-lead (Team Lead) → @clean-worker')
    const readDetails = toolResults.readTeam.details as {
      events: Array<{ type: string; actorSlug?: string | null; actorMention?: string; mentions?: Array<{ botId: string; slug: string | null; mention: string }> }>
    }
    const postedReadEvent = readDetails.events.find((e) => e.type === 'message.posted')!
    expect(postedReadEvent.actorSlug).toBe('team-lead')
    expect(postedReadEvent.actorMention).toBe('@team-lead')
    expect(postedReadEvent.mentions?.[0]).toMatchObject({
      botId: clean.id,
      slug: 'clean-worker',
      mention: '@clean-worker',
    })
    expect(toolResults.searchTeam.isError).toBe(false)
    expect(toolResults.searchTeam.text).toContain('@team-lead')

    // update_bot renaming clean-worker to conflicting 'Helper' fails with structured conflict error
    expect(toolResults.updateConflict.isError).toBe(true)
    expect(toolResults.updateConflict.details).toMatchObject({
      updated: false,
      code: 'invalid_args',
      conflict: { code: 'duplicate_name' },
    })

    // Pure query helpers agree on slug/mention/warnings
    const dbBots = openBotsDb(path.join(dir, 'bots.sqlite'))
    closeables.push(() => dbBots.close())
    const listed = queryBotsForList({
      callerBotId: leader.id,
      bots: dbBots.listBots(),
      groups: [],
      scope: 'team',
    })
    expect(listed.ok).toBe(true)
    if (listed.ok) {
      expect(listed.teamNameCollisions?.length).toBeGreaterThanOrEqual(3)
    }
    const gotClean = queryBotForGet({
      callerBotId: leader.id,
      targetBotId: clean.id,
      bots: dbBots.listBots(),
      groups: [],
    })
    expect(gotClean.ok).toBe(true)
    if (gotClean.ok) {
      expect(gotClean.bot.slug).toBe('clean-worker')
      expect(gotClean.bot.mention).toBe('@clean-worker')
    }
  })

  it('never advertises @all in formatBotNameHandle or renderBotAgentsMd for legacy All/emoji bots or leaders', () => {
    expect(formatBotNameHandle('All')).toBeNull()
    expect(formatBotNameHandle('  ALL!  ')).toBeNull()
    expect(formatBotNameHandle('🤖✨')).toBeNull()
    expect(formatBotNameHandle('QA Bot')).toBe('@qa-bot')
    expect(formatBotHandleDisplay({ id: 'legacy-all', name: 'All' })).toBe('@legacy-all')

    // Legacy leader named "All" — preserved untouched, never advertised as `@all`
    const legacyLeaderMd = renderBotAgentsMd({
      id: 'legacy-all-lead',
      name: 'All',
      about: 'Legacy leader.',
      createdAt: 1_700_000_000_000,
      homeDir: '/tmp/bots/legacy-all-lead',
      model: null,
      parentBotId: null,
      parentBotName: null,
      section: null,
    })
    expect(legacyLeaderMd).toContain('name: All')
    expect(legacyLeaderMd).toContain('Your handle is `@legacy-all-lead` (stable ID).')
    // Identity intro never advertises `@all` as this legacy bot's own handle
    expect(legacyLeaderMd.split('## Bot-to-bot messaging')[0]).not.toContain('`@all`')

    // Sub-bot under a legacy leader named "All" — leader handle falls back to stable ID only
    const subUnderAllLeaderMd = renderBotAgentsMd({
      id: 'calm-heron',
      name: 'QA Bot',
      about: 'Checks releases.',
      createdAt: 1_700_000_000_000,
      homeDir: '/tmp/bots/calm-heron',
      model: null,
      parentBotId: 'legacy-all-lead',
      parentBotName: 'All',
      section: null,
    })
    expect(subUnderAllLeaderMd).toContain('Leader handle: `@legacy-all-lead`.')
    // Identity and leader-handle sections never advertise `@all` as the legacy leader's handle
    expect(subUnderAllLeaderMd.split('## Bot-to-bot messaging')[0]).not.toContain('`@all`')
    expect(subUnderAllLeaderMd.split('## Team & sub-bots')[1]).not.toContain('`@all`')

    // Legacy emoji-only sub-bot under legacy emoji-only leader
    const emojiSubMd = renderBotAgentsMd({
      id: 'emoji-sub',
      name: '🤖✨',
      about: 'Legacy emoji sub-bot.',
      createdAt: 1_700_000_000_000,
      homeDir: '/tmp/bots/emoji-sub',
      model: null,
      parentBotId: 'emoji-lead',
      parentBotName: '🔥',
      section: null,
    })
    expect(emojiSubMd).toContain('Your handle is `@emoji-sub` (stable ID).')
    expect(emojiSubMd).toContain('Leader handle: `@emoji-lead`.')
  })

  it('expands @all in post_team_message and respond_to_team_message to canonical botIds and enforces fan-out guard', async () => {
    const dir = await makeTempDir('opengit-team-all-broadcast-')
    const wokenLog: Array<{ botId: string; message: string }> = []
    const toolResults: Record<string, FakeToolResult> = {}
    let leaderId = ''
    let worker1Id = ''
    let worker2Id = ''
    let worker1Replied = false

    const fake = createFakeBotBackend({
      onPrompt: async ({ sessionId, message, emit, callTool }) => {
        wokenLog.push({ botId: sessionId, message })
        if (sessionId === leaderId && message.includes('BROADCAST_POST_ALL')) {
          toolResults.postAll = await callTool('post_team_message', {
            text: '@all Sync release notes now.',
          })
        } else if (sessionId === leaderId && message.includes('BROADCAST_EXCEED_FANOUT')) {
          toolResults.postAllFanoutBlocked = await callTool('post_team_message', {
            text: '@all Too many recipients for fanout cap.',
          })
        } else if (sessionId === worker1Id && message.includes('Sync release notes now.') && !worker1Replied) {
          worker1Replied = true
          toolResults.respondAll = await callTool('respond_to_team_message', {
            text: '@ALL QA notes ready.',
          })
        } else if (
          sessionId === worker2Id &&
          (message.includes('Sync release notes now.') || message.includes('QA notes ready.'))
        ) {
          await callTool('respond_to_team_message', { noResponse: true })
        } else if (sessionId === leaderId && message.includes('QA notes ready.')) {
          await callTool('respond_to_team_message', { noResponse: true })
        }
        emit({ type: 'text', delta: 'ok' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })

    const mgr = createBotsApi({
      backend: fake.backend,
      dataDir: () => dir,
      toolCatalog: new BotToolRegistry(),
      communicationGuard: { maxTeamFanout: 2 },
      emitEvent: () => undefined,
    })
    closeables.push(() => mgr.shutdown())

    const leader = await mgr.api.create({ name: 'Release Lead', about: 'Leader.' })
    const worker1 = await mgr.api.create({ name: 'QA Worker', about: 'QA.', parentBotId: leader.id })
    const worker2 = await mgr.api.create({ name: 'Docs Worker', about: 'Docs.', parentBotId: leader.id })
    leaderId = leader.id
    worker1Id = worker1.id
    worker2Id = worker2.id

    // 1. Leader posts `@all` -> expands to canonical [worker1.id, worker2.id], wakes both;
    //    worker1 responds via `respond_to_team_message` with `@ALL` -> deduplicates leader + wakes worker2!
    await mgr.api.prompt(leader.id, 'BROADCAST_POST_ALL')
    await waitFor(
      () =>
        Boolean(toolResults.postAll) &&
        Boolean(toolResults.respondAll) &&
        wokenLog.some((w) => w.botId === worker2.id && w.message.includes('QA notes ready.')),
      Boolean,
    )

    expect(toolResults.postAll.isError).toBe(false)
    expect(toolResults.respondAll.isError).toBe(false)

    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    closeables.push(() => db.close())
    const eventsAfterOk = db.listTeamEventsPage(leader.id, { filter: 'messages', limit: 20 }).events
    const postEv = eventsAfterOk.find(
      (e) => e.type === 'message.posted' && e.payload.text.includes('Sync release notes now.'),
    )
    expect(postEv?.type).toBe('message.posted')
    if (postEv?.type === 'message.posted') {
      expect(postEv.payload.mentionAll).toBe(true)
      expect(postEv.payload.mentions.map((m) => m.botId).sort()).toEqual([worker1.id, worker2.id].sort())
    }
    const replyEv = eventsAfterOk.find(
      (e) => e.type === 'message.posted' && e.payload.text.includes('QA notes ready.'),
    )
    expect(replyEv?.type).toBe('message.posted')
    if (replyEv?.type === 'message.posted') {
      // Triggering leader + worker2 expanded & deduplicated (canonical IDs only, excluding sender worker1)
      expect(replyEv.payload.mentionAll).toBe(true)
      expect(replyEv.payload.mentions.map((m) => m.botId).sort()).toEqual([leader.id, worker2.id].sort())
    }

    // 2. Adding a 3rd worker causes `@all` (3 woken recipients) to exceed `maxTeamFanout: 2` atomically
    await mgr.api.create({ name: 'Ops Worker', about: 'Ops.', parentBotId: leader.id })
    const eventCountBeforeBlocked = db.listTeamEventsPage(leader.id, { filter: 'messages', limit: 50 }).events.length
    const wakesBeforeBlocked = wokenLog.length

    await mgr.api.prompt(leader.id, 'BROADCAST_EXCEED_FANOUT')
    await waitFor(() => Boolean(toolResults.postAllFanoutBlocked), Boolean)

    expect(toolResults.postAllFanoutBlocked.isError).toBe(true)
    expect(toolResults.postAllFanoutBlocked.blocked).toBe(true)
    expect(toolResults.postAllFanoutBlocked.text).toMatch(/fan-out limit exceeded/i)
    // Atomic refusal: no message event persisted and no worker woken for the refused post
    const eventCountAfterBlocked = db.listTeamEventsPage(leader.id, { filter: 'messages', limit: 50 }).events.length
    expect(eventCountAfterBlocked).toBe(eventCountBeforeBlocked)
    expect(wokenLog.slice(wakesBeforeBlocked).every((w) => w.botId === leader.id)).toBe(true)
  })

  it('returns uniform structured conflicts from create_bot/update_bot and allows unchanged-name echoes on legacy bots', async () => {
    const dir = await makeTempDir('opengit-tool-conflicts-legacy-')
    const toolResults: Record<string, FakeToolResult> = {}
    let leaderId = ''
    let cleanId = ''
    let legacyEmojiId = ''
    let legacyAllId = ''

    const fake = createFakeBotBackend({
      onPrompt: async ({ sessionId, message, emit, callTool }) => {
        if (sessionId === leaderId && message.includes('TEST_TOOL_CONFLICTS')) {
          // Basic empty/overlong name validation stays in tool argument layer
          toolResults.createEmpty = await callTool('create_bot', {
            template: 'worker-tpl',
            name: '   ',
            about: 'Empty name.',
          })
          // Slug/reserved/duplicate errors go through createSubBotFromTool with uniform details.conflict
          toolResults.createEmoji = await callTool('create_bot', {
            template: 'worker-tpl',
            name: '🤖✨',
            about: 'Emoji only.',
          })
          toolResults.createReserved = await callTool('create_bot', {
            template: 'worker-tpl',
            name: 'All',
            about: 'Reserved.',
          })
          toolResults.createDup = await callTool('create_bot', {
            template: 'worker-tpl',
            name: 'Clean-Worker',
            about: 'Duplicate slug.',
          })
          // update_bot changing a bot's name to emoji/reserved returns structured conflict details
          toolResults.updateEmoji = await callTool('update_bot', {
            botId: `@${cleanId}`,
            name: '🤖✨',
          })
          toolResults.updateReserved = await callTool('update_bot', {
            botId: `@${cleanId}`,
            name: 'All',
          })
          // update_bot echoing unchanged legacy emoji / All name alongside non-name edit SUCCEEDS!
          toolResults.updateLegacyEmojiEcho = await callTool('update_bot', {
            botId: `@${legacyEmojiId}`,
            name: '🤖✨',
            about: 'Updated emoji bot bio.',
          })
          toolResults.updateLegacyAllEcho = await callTool('update_bot', {
            botId: `@${legacyAllId}`,
            name: 'All',
            about: 'Updated legacy All bot bio.',
          })
        }
        emit({ type: 'text', delta: 'ok' })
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

    const leader = await mgr.api.create({ name: 'Team Lead', about: 'Leader.' })
    const clean = await mgr.api.create({ name: 'Clean Worker', about: 'Clean.', parentBotId: leader.id })
    const legacyEmoji = await mgr.api.create({ name: 'Temp Emoji', about: 'Old bio.', parentBotId: leader.id })
    const legacyAll = await mgr.api.create({ name: 'Temp All', about: 'Old bio.', parentBotId: leader.id })
    leaderId = leader.id
    cleanId = clean.id
    legacyEmojiId = legacyEmoji.id
    legacyAllId = legacyAll.id

    // Seed an assigned template for leader so create_bot can exercise lower-level validation
    const tpl = await mgr.botTemplates.api.create({
      name: 'worker-tpl',
      about: 'Worker template.',
      backend: 'pi',
      model: { provider: TEST_MODEL.provider, id: TEST_MODEL.id },
    })
    await mgr.botTemplates.api.setBotOverrides(leader.id, [{ templateId: tpl.id, mode: 'include' }])

    // Directly mutate DB rows to simulate pre-existing legacy emoji-only and "All" sub-bots
    const rawDb = new DatabaseSync(path.join(dir, 'bots.sqlite'))
    try {
      rawDb.prepare('UPDATE bots SET name = ? WHERE id = ?').run('🤖✨', legacyEmoji.id)
      rawDb.prepare('UPDATE bots SET name = ? WHERE id = ?').run('All', legacyAll.id)
    } finally {
      rawDb.close()
    }

    await mgr.api.prompt(leader.id, 'TEST_TOOL_CONFLICTS')
    await waitFor(() => Boolean(toolResults.updateLegacyAllEcho), Boolean)

    // Basic empty name still fails cleanly in tool layer
    expect(toolResults.createEmpty.isError).toBe(true)
    expect(toolResults.createEmpty.details).toMatchObject({ created: false, code: 'invalid_input', field: 'name' })

    // create_bot slug/reserved/duplicate all return uniform structured details.conflict
    expect(toolResults.createEmoji.isError).toBe(true)
    expect(toolResults.createEmoji.details).toMatchObject({
      created: false,
      code: 'invalid_input',
      conflict: { code: 'empty_slug', slug: null },
    })
    expect(toolResults.createReserved.isError).toBe(true)
    expect(toolResults.createReserved.details).toMatchObject({
      created: false,
      code: 'invalid_input',
      conflict: { code: 'reserved_slug', slug: 'all' },
    })
    expect(toolResults.createDup.isError).toBe(true)
    expect(toolResults.createDup.details).toMatchObject({
      created: false,
      code: 'invalid_input',
      conflict: { code: 'duplicate_slug', slug: 'clean-worker', conflictingBotId: clean.id },
    })

    // update_bot name changes to emoji/reserved return uniform structured details.conflict
    expect(toolResults.updateEmoji.isError).toBe(true)
    expect(toolResults.updateEmoji.details).toMatchObject({
      updated: false,
      code: 'invalid_args',
      conflict: { code: 'empty_slug', slug: null },
    })
    expect(toolResults.updateReserved.isError).toBe(true)
    expect(toolResults.updateReserved.details).toMatchObject({
      updated: false,
      code: 'invalid_args',
      conflict: { code: 'reserved_slug', slug: 'all' },
    })

    // Unchanged-name echoes alongside non-name edits succeed on legacy emoji & All bots without auto-renaming
    expect(toolResults.updateLegacyEmojiEcho.isError).toBe(false)
    expect(toolResults.updateLegacyAllEcho.isError).toBe(false)

    const verifyDb = openBotsDb(path.join(dir, 'bots.sqlite'))
    closeables.push(() => verifyDb.close())
    expect(verifyDb.getBot(legacyEmoji.id)?.name).toBe('🤖✨')
    expect(verifyDb.getBot(legacyEmoji.id)?.about).toBe('Updated emoji bot bio.')
    expect(verifyDb.getBot(legacyAll.id)?.name).toBe('All')
    expect(verifyDb.getBot(legacyAll.id)?.about).toBe('Updated legacy All bot bio.')
  })

  it('maps team-name validation (400) and uniqueness conflicts (409) over Remote Web HTTP API, never 500', async () => {
    const dir = await makeTempDir('opengit-rw-team-name-http-')
    const fake = createFakeBotBackend({})
    const eventBus = createEventBus()
    const mgr = createBotsApi({
      backend: fake.backend,
      dataDir: () => dir,
      eventBus,
    })
    const server = createRemoteWebServer({
      bots: mgr.api,
      getBotHomeDir: (id) => mgr.getBotContext(id)?.homeDir ?? null,
      eventBus,
      dataDir: () => dir,
      initialSettings: { enabled: true, port: 0 },
      allowEphemeralPort: true,
    })
    closeables.push(async () => {
      await server.close()
      await mgr.shutdown()
      eventBus.dispose()
    })

    const status = await server.start()
    const baseUrl = status.url!
    const { apiKey } = await server.api.generateApiKey()

    // Login to get session cookie
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ apiKey }),
    })
    expect(loginRes.status).toBe(200)
    const setCookies =
      typeof (loginRes.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie === 'function'
        ? (loginRes.headers as Headers & { getSetCookie: () => string[] }).getSetCookie()
        : [loginRes.headers.get('set-cookie') ?? '']
    const cookieToken = setCookies
      .map((line) => line.split(';')[0])
      .find((pair) => pair.startsWith(`${REMOTE_WEB_COOKIE_NAME}=`))
    expect(cookieToken).toBeTruthy()
    const authHeaders = {
      'Content-Type': 'application/json',
      Cookie: cookieToken!,
      Origin: baseUrl,
      [REMOTE_WEB_CSRF_HEADER]: '1',
    }

    const postJson = async (endpoint: string, body: Record<string, unknown>) => {
      const res = await fetch(`${baseUrl}${endpoint}`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify(body),
      })
      return { status: res.status, json: (await res.json()) as { error?: string; id?: string; name?: string } }
    }
    const patchJson = async (endpoint: string, body: Record<string, unknown>) => {
      const res = await fetch(`${baseUrl}${endpoint}`, {
        method: 'PATCH',
        headers: authHeaders,
        body: JSON.stringify(body),
      })
      return { status: res.status, json: (await res.json()) as { error?: string; id?: string; name?: string } }
    }

    // Create path: empty_slug (emoji/CJK) & reserved_slug (All) -> 400 (never 500)
    const createEmoji = await postJson('/api/bots', { name: '🤖✨', about: 'Emoji.' })
    expect(createEmoji.status).toBe(400)
    expect(createEmoji.json.error).toMatch(/ASCII/i)
    expect(createEmoji.json.error).not.toContain(dir)

    const createCjk = await postJson('/api/bots', { name: 'アシスタント', about: 'CJK.' })
    expect(createCjk.status).toBe(400)
    expect(createCjk.json.error).toMatch(/ASCII/i)

    const createAll = await postJson('/api/bots', { name: 'All', about: 'Reserved.' })
    expect(createAll.status).toBe(400)
    expect(createAll.json.error).toMatch(/reserved/i)

    // Seed a team (leader + 2 sub-bots) for rename validation & conflict tests
    const leader = await mgr.api.create({ name: 'Release Lead', about: 'Lead.' })
    const qa = await mgr.api.create({ name: 'QA Bot', about: 'QA.', parentBotId: leader.id })
    const docs = await mgr.api.create({ name: 'Docs Bot', about: 'Docs.', parentBotId: leader.id })

    // Rename path: empty_slug & reserved_slug -> 400 (never 500)
    const renameEmoji = await patchJson(`/api/bots/${encodeURIComponent(qa.id)}`, { name: '🔥🚀' })
    expect(renameEmoji.status).toBe(400)
    expect(renameEmoji.json.error).toMatch(/ASCII/i)

    const renameAll = await patchJson(`/api/bots/${encodeURIComponent(qa.id)}`, { name: 'all' })
    expect(renameAll.status).toBe(400)
    expect(renameAll.json.error).toMatch(/reserved/i)

    // Rename path: duplicate normalized display name -> 409 (Conflict)
    const renameDupName = await patchJson(`/api/bots/${encodeURIComponent(qa.id)}`, { name: '  docs   bot ' })
    expect(renameDupName.status).toBe(409)
    expect(renameDupName.json.error).toMatch(/docs-bot|Docs Bot/i)
    expect(renameDupName.json.error).not.toContain(dir)

    // Rename path: duplicate derived slug -> 409 (Conflict)
    const renameDupSlug = await patchJson(`/api/bots/${encodeURIComponent(qa.id)}`, { name: 'Docs-Bot' })
    expect(renameDupSlug.status).toBe(409)
    expect(renameDupSlug.json.error).toMatch(/@docs-bot/i)

    // Rename path: collides with another member's canonical botId -> 409 (Conflict)
    const renameCollideId = await patchJson(`/api/bots/${encodeURIComponent(qa.id)}`, { name: docs.id })
    expect(renameCollideId.status).toBe(409)
    expect(renameCollideId.json.error).toMatch(/canonical ID/i)

    // Concurrent rename race to the same target name -> exactly one 200 and one 409 (never 500)
    const [r1, r2] = await Promise.all([
      patchJson(`/api/bots/${encodeURIComponent(qa.id)}`, { name: 'Race Target' }),
      patchJson(`/api/bots/${encodeURIComponent(docs.id)}`, { name: 'Race-Target' }),
    ])
    const statuses = [r1.status, r2.status].sort((a, b) => a - b)
    expect(statuses).toEqual([200, 409])

    // Unchanged-name echo on a legacy emoji bot over PATCH -> 200 (updates about without failing validation)
    const legacySub = await mgr.api.create({ name: 'Temp Legacy', about: 'Old.', parentBotId: leader.id })
    const rawDb = new DatabaseSync(path.join(dir, 'bots.sqlite'))
    try {
      rawDb.prepare('UPDATE bots SET name = ? WHERE id = ?').run('🤖✨', legacySub.id)
    } finally {
      rawDb.close()
    }
    const legacyPatch = await patchJson(`/api/bots/${encodeURIComponent(legacySub.id)}`, {
      name: '🤖✨',
      about: 'Updated via Remote Web.',
    })
    expect(legacyPatch.status).toBe(200)
    expect(legacyPatch.json.name).toBe('🤖✨')
  })
})
