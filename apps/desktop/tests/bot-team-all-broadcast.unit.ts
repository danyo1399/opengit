/**
 * Comprehensive unit & integration tests for Issue #241:
 * Reserved `@all` team chat broadcasts, `mentionAll` payload/DTO/search semantics,
 * solo-team and invalid-combination atomic rejection, direct `message_bot` `@all`
 * refusal, model/harness atomic preflight, rename/delete historical attribution,
 * Remote Web DTO sanitization, tool metadata/reminders/turn instructions, and
 * `AGENTS.md` 275-word Pi static guidance budget.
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
import { createBotsApi } from '../src/main/bots'
import { openBotsDb } from '../src/main/botsDb'
import {
  createMessageBotTool,
  createPostTeamMessageTool,
  createRespondToTeamMessageTool,
  createSearchTeamTool,
} from '../src/main/botCommunication'
import { BotToolRegistry } from '../src/main/botToolRegistry'
import {
  extractTeamEventSearchText,
  formatTeamEventForReadTool,
  formatTeamEventSummary,
  formatTeamResponseObligationReminder,
  isTeamBroadcastAllToken,
  matchesTeamEventSearch,
  projectTeamMessageText,
  renderBotAgentsMd,
  renderBotTurnInstructions,
  resolveBotTarget,
  resolveTeamMessageMentions,
  type BotTeamEvent,
} from '../src/shared/bots'
import { sanitizeBotTeamDetailForWeb, sanitizeBotTeamEventForWeb } from '../src/shared/remoteWeb'

const TEST_MODEL: AgentModelInfo = {
  provider: 'test',
  providerName: 'Test Provider',
  id: 'test-model',
  name: 'Test Model',
  images: true,
}

const tempDirs: string[] = []
const closeables: Array<() => Promise<void> | void> = []

async function makeTempDir(prefix = 'opengit-all-broadcast-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (closeables.length > 0) {
    const fn = closeables.pop()
    try {
      await fn?.()
    } catch {
      // ignore cleanup failures
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function waitFor<T>(fn: () => T | Promise<T>, predicate: (value: T) => boolean, timeoutMs = 6000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last!: T
  while (Date.now() < deadline) {
    last = await fn()
    if (predicate(last)) return last
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms (last=${JSON.stringify(last)})`)
}

interface FakeToolResult {
  text: string
  details?: unknown
  isError?: boolean
  blocked?: boolean
}

function createFakeBotBackend(opts: {
  modelForBot?: (sessionId: string) => AgentModelInfo | null
  onPrompt?: (ctx: {
    sessionId: string
    message: string
    emit: (event: AgentChatSessionEvent) => void
    callTool: (toolName: string, input: Record<string, unknown>) => Promise<FakeToolResult>
  }) => Promise<void> | void
}) {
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
      return 'ok'
    },
    async runReadOnlyTask() {
      return 'ok'
    },
    async syncSettings() {},
    async createChatSession(sessionOptions: CreateChatSessionOptions): Promise<AgentChatSessionHandle> {
      const sessionId = sessionOptions.sessionId ?? path.basename(sessionOptions.cwd)
      const toolsByName = new Map((sessionOptions.toolSet?.customTools ?? []).map((t) => [t.name, t]))

      const callTool = async (toolName: string, input: Record<string, unknown>): Promise<FakeToolResult> => {
        const toolCallId = `tc-${Math.random().toString(36).slice(2, 10)}`
        if (sessionOptions.beforeToolCall) {
          const decision = await sessionOptions.beforeToolCall({ toolCallId, toolName, input })
          if (decision?.block) {
            return {
              text: decision.reason ?? 'Blocked by policy.',
              details: { blocked: true, reason: decision.reason },
              isError: true,
              blocked: true,
            }
          }
        }
        const tool = toolsByName.get(toolName)
        if (!tool) return { text: `Unknown tool: ${toolName}`, isError: true }
        const res = await tool.execute(input)
        return { text: res.text, details: res.details, isError: Boolean(res.isError) }
      }

      const listeners = new Set<(event: AgentChatSessionEvent) => void>()
      const emit = (ev: AgentChatSessionEvent) => {
        for (const fn of listeners) fn(ev)
      }

      const handle = {
        id: sessionId,
        sessionFile: sessionOptions.sessionFile ?? null,
        get model() {
          return opts.modelForBot ? opts.modelForBot(sessionId) : TEST_MODEL
        },
        reasoningEffort: 'off' as const,
        isStreaming: false,
        isCompacting: false,
        subscribe(fn: (event: AgentChatSessionEvent) => void) {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
        async prompt(message: string) {
          handle.isStreaming = true
          try {
            if (opts.onPrompt) {
              await opts.onPrompt({ sessionId, message, emit, callTool })
            } else {
              emit({ type: 'text', delta: 'ok' })
              emit({ type: 'message_end' })
              emit({ type: 'settled', aborted: false })
            }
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

describe('Shared @all broadcast parsing, projection, formatting, search, and guidance (#241)', () => {
  const bots = [
    { id: 'lead-1', name: 'Release Leader', parentBotId: null },
    { id: 'qa-1', name: 'QA Bot', parentBotId: 'lead-1' },
    { id: 'docs-1', name: 'Docs Bot', parentBotId: 'lead-1' },
    { id: 'legacy-all', name: 'All', parentBotId: 'lead-1' },
    { id: 'peer-1', name: 'External Peer', parentBotId: null },
    { id: 'foreign-sub', name: 'Foreign Worker', parentBotId: 'peer-1' },
  ]

  it('recognizes @all case-insensitively, expands excluding sender and foreign bots, deduplicates, ignores code spans/fences, and rejects solo teams & invalid combinations atomically', () => {
    expect(isTeamBroadcastAllToken('@all')).toBe(true)
    expect(isTeamBroadcastAllToken('ALL')).toBe(true)
    expect(isTeamBroadcastAllToken('  @All  ')).toBe(true)
    expect(isTeamBroadcastAllToken('@all-bots')).toBe(false)
    expect(isTeamBroadcastAllToken('')).toBe(false)

    // Leader @all expands to all direct sub-bots (including legacy bot named All as a member, never foreign bots)
    const leaderRes = resolveTeamMessageMentions({
      senderBotId: 'lead-1',
      text: 'Team sync @ALL and @qa-bot please!',
      allBots: bots,
    })
    expect(leaderRes.ok).toBe(true)
    if (leaderRes.ok) {
      expect(leaderRes.mentionAll).toBe(true)
      expect(leaderRes.mentions.map((m) => m.botId)).toEqual(['qa-1', 'docs-1', 'legacy-all'])
    }

    // Sub-bot @all expands to leader + other direct sub-bots (excluding self)
    const subRes = resolveTeamMessageMentions({
      senderBotId: 'qa-1',
      text: 'Heads up @all, QA is green.',
      allBots: bots,
    })
    expect(subRes.ok).toBe(true)
    if (subRes.ok) {
      expect(subRes.mentionAll).toBe(true)
      expect(subRes.mentions.map((m) => m.botId)).toEqual(['lead-1', 'docs-1', 'legacy-all'])
    }

    // Backticked `@all` and fenced code block `@all` are treated as literal text (silent 0-mention post)
    const codeOnly = resolveTeamMessageMentions({
      senderBotId: 'lead-1',
      text: 'Literal `@all` and:\n```\n@ALL\n```\nStay silent.',
      allBots: bots,
    })
    expect(codeOnly).toEqual({
      ok: true,
      teamId: 'lead-1',
      mentions: [],
      targets: [],
      mentionAll: false,
    })

    // Solo team @all is rejected atomically with a clear validation error
    const solo = resolveTeamMessageMentions({
      senderBotId: 'solo-1',
      text: '@all hello?',
      allBots: [{ id: 'solo-1', name: 'Solo Bot', parentBotId: null }],
    })
    expect(solo.ok).toBe(false)
    if (!solo.ok) {
      expect(solo.code).toBe('invalid_args')
      expect(solo.reason).toMatch(/no other current members/i)
    }

    // @all + explicit self-mention rejects atomically
    const withSelf = resolveTeamMessageMentions({
      senderBotId: 'qa-1',
      text: '@all and @qa-bot check this',
      allBots: bots,
    })
    expect(withSelf.ok).toBe(false)
    if (!withSelf.ok) {
      expect(withSelf.code).toBe('self_message')
      expect(withSelf.reason).toMatch(/self-mention/i)
    }

    // @all + unknown mention rejects atomically
    const withUnknown = resolveTeamMessageMentions({
      senderBotId: 'lead-1',
      text: '@all and @ghost-bot check this',
      allBots: bots,
    })
    expect(withUnknown.ok).toBe(false)
    if (!withUnknown.ok) {
      expect(withUnknown.code).toBe('unknown_mention')
      expect(withUnknown.reason).toMatch(/ghost-bot/i)
    }
  })

  it('rejects @all in direct message_bot even when a legacy bot named "All" exists', () => {
    for (const ref of ['@all', 'all', '@ALL', 'All']) {
      const res = resolveBotTarget({
        callerBotId: 'lead-1',
        ref,
        bots,
        scope: 'direct_message',
      })
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.code).toBe('invalid_args')
        expect(res.reason).toMatch(/message_bot does not support @all/i)
        expect(res.reason).toMatch(/post_team_message/i)
      }
    }

    // Non-team lookup by @all slug also never matches a legacy bot named "All" (canonical ID still works)
    const bySlug = resolveBotTarget({
      callerBotId: 'lead-1',
      ref: '@all',
      bots,
      scope: 'visible',
    })
    expect(bySlug.ok).toBe(false)

    const byCanonicalId = resolveBotTarget({
      callerBotId: 'lead-1',
      ref: '@legacy-all',
      bots,
      scope: 'visible',
    })
    expect(byCanonicalId.ok).toBe(true)
    if (byCanonicalId.ok) {
      expect(byCanonicalId.botId).toBe('legacy-all')
    }
  })

  it('formats @all summaries, read outputs, rename projection, UI search, and Remote Web sanitization cleanly', () => {
    const broadcastEvent: BotTeamEvent = {
      teamId: 'lead-1',
      seq: 7,
      type: 'message.posted',
      actorBotId: 'lead-1',
      payload: {
        senderBotId: 'lead-1',
        senderNameAtSend: 'Release Leader',
        mentionAll: true,
        mentions: [
          { botId: 'qa-1', nameAtSend: 'QA Bot' },
          { botId: 'docs-1', nameAtSend: 'Docs Bot' },
        ],
        text: '@all please review /Users/alice/secret/release.md and @qa-bot sign off.',
      },
      at: Date.UTC(2026, 11, 31, 12, 0, 0),
    }

    // After rename of qa-1 -> "Quality Lead" and deletion of docs-1:
    const currentNames = new Map([
      ['lead-1', 'Release Leader'],
      ['qa-1', 'Quality Lead'],
    ])

    // projectTeamMessageText keeps @all untouched while projecting @qa-bot -> @quality-lead
    const projected = projectTeamMessageText(
      broadcastEvent.payload.text,
      broadcastEvent.payload.mentions,
      currentNames,
    )
    expect(projected).toContain('@all please review')
    expect(projected).toContain('@quality-lead sign off.')

    // Summary and read-tool rendering show @all + expanded recipients (with renamed live + deleted snapshot)
    const summary = formatTeamEventSummary(broadcastEvent, currentNames)
    expect(summary).toContain('→ @all (@quality-lead, @docs-bot)')

    const readFmt = formatTeamEventForReadTool(broadcastEvent, currentNames)
    expect(readFmt.rendered).toContain('→ @all (@quality-lead, @docs-bot)')
    expect(readFmt.returnedContent).toContain('@all please review')

    // Search text and UI search match @all, all, renamed slug, and deleted snapshot
    const searchText = extractTeamEventSearchText(broadcastEvent)
    expect(searchText).toContain('@all')
    expect(matchesTeamEventSearch(broadcastEvent, '@all', currentNames)).toBe(true)
    expect(matchesTeamEventSearch(broadcastEvent, '@quality-lead', currentNames)).toBe(true)
    expect(matchesTeamEventSearch(broadcastEvent, '@docs-bot', currentNames)).toBe(true)

    // Remote Web sanitization preserves mentionAll: true and expanded mentions while scrubbing local paths
    const sanitized = sanitizeBotTeamEventForWeb(broadcastEvent)
    expect(sanitized.type).toBe('message.posted')
    if (sanitized.type === 'message.posted') {
      expect(sanitized.payload.mentionAll).toBe(true)
      expect(sanitized.payload.mentions).toEqual(broadcastEvent.payload.mentions)
      expect(sanitized.payload.text).not.toContain('/Users/alice/secret/release.md')
    }
    const sanitizedDetail = sanitizeBotTeamDetailForWeb({
      teamId: 'lead-1',
      leaderBotId: 'lead-1',
      participants: [],
      events: [broadcastEvent],
      hasMore: false,
      oldestSeq: 7,
      newestSeq: 7,
      latestSeq: 7,
      totalEvents: 1,
    })
    expect(sanitizedDetail.events[0].type === 'message.posted' && sanitizedDetail.events[0].payload.mentionAll).toBe(true)
  })

  it('documents @all across tool metadata, reminders, turn instructions, and AGENTS.md within the 275-word Pi cap', () => {
    const postTool = createPostTeamMessageTool({ postTeamMessage: async () => ({ ok: false, code: 'degraded', reason: '' }) })
    const respondTool = createRespondToTeamMessageTool({ respondToTeamMessage: async () => ({ ok: false, code: 'degraded', reason: '' }) })
    const searchTool = createSearchTeamTool({ searchTeam: async () => ({ ok: false, code: 'degraded', reason: '' }) })
    const directTool = createMessageBotTool({ dispatchMessage: async () => ({ ok: false, code: 'invalid_args', reason: '' }) })

    expect(postTool.promptSnippet).toContain('@all')
    expect(postTool.description).toContain('@all')
    expect(postTool.description).toMatch(/prefer targeted/i)
    expect(postTool.description).toMatch(/silent/i)
    expect(postTool.description).toMatch(/fan-out cap/i)
    expect(postTool.description).toMatch(/respond_to_team_message/i)

    expect(respondTool.description).toContain('@all')
    expect(respondTool.description).toMatch(/prefer targeted/i)
    expect(respondTool.description).toMatch(/fan-out cap/i)

    expect(searchTool.description).toContain('mention: "@all"')
    expect(directTool.description).toContain('@all')

    const reminder = formatTeamResponseObligationReminder({
      teamId: 'lead-1',
      teamSeq: 5,
      senderBotId: 'qa-1',
      senderBotName: 'QA Bot',
      attempt: 1,
      maxAttempts: 2,
    })
    expect(reminder).toContain('@all')
    expect(reminder).toMatch(/noResponse: true/i)
    expect(reminder).toMatch(/fan-out cap/i)
    expect(reminder).toMatch(/prefer targeted/i)

    const turnInstructions = renderBotTurnInstructions({
      activeBotOrigin: {
        botId: 'qa-1',
        botName: 'QA Bot',
        hops: 1,
        maxHops: 5,
        teamId: 'lead-1',
        teamSeq: 5,
      },
    })
    expect(turnInstructions).toContain('@all')
    expect(turnInstructions).toContain('search_team({ mention: "@all" })')
    expect(turnInstructions).toMatch(/prefer targeted/i)
    expect(turnInstructions).toMatch(/silent/i)
    expect(turnInstructions).toMatch(/fan-out cap/i)

    for (const parentBotId of [null, 'lead-1']) {
      const md = renderBotAgentsMd({
        id: parentBotId ? 'qa-1' : 'lead-1',
        name: parentBotId ? 'QA Bot' : 'Team Lead',
        createdAt: Date.UTC(2026, 11, 31),
        about: 'Team bot.',
        parentBotId,
        parentBotName: parentBotId ? 'Team Lead' : null,
      })
      expect(md).toContain('`@<slug>`/`@all` broadcast')
      if (!parentBotId) {
        const guidanceStart = md.indexOf('## Conversation history and rules')
        const guidanceWords = md.slice(guidanceStart).trim().split(/\s+/).filter(Boolean)
        expect(guidanceWords.length).toBeLessThanOrEqual(275)
      }
    }
  })
})

describe('End-to-end @all broadcast service, search_team, legacy aliases, and atomic guards (#241)', () => {
  it('persists mentionAll, enforces obligations & team_wait tasks, supports search_team(mention: "@all") vs member filters, and preserves historical send-time recipients across join/rename/delete', async () => {
    const dir = await makeTempDir('opengit-all-service-')
    const toolResults: Record<string, FakeToolResult> = {}
    let leaderId = ''
    let qaId = ''
    let docsId = ''
    let lateJoinerId = ''

    const fake = createFakeBotBackend({
      onPrompt: async ({ sessionId, message, emit, callTool }) => {
        if (sessionId === leaderId && message.includes('POST_BROADCAST')) {
          toolResults.postBroadcast = await callTool('post_team_message', {
            text: '@all Release freeze starts now.',
          })
          // Also post a regular multi-mention covering ALL current teammates (NOT @all) and a backticked `@all` silent post
          toolResults.postAllExplicit = await callTool('post_team_message', {
            text: '@qa-bot @docs-bot Individual mentions to everyone.',
          })
          toolResults.postBacktick = await callTool('post_team_message', {
            text: 'Reminder: wrap `@all` in backticks for literal text.',
          })
          // Direct message_bot with @all must fail cleanly
          toolResults.directAll = await callTool('message_bot', {
            botId: '@all',
            text: 'Should be refused.',
          })
          // Invalid combinations fail atomically
          toolResults.comboSelf = await callTool('post_team_message', {
            text: '@all @release-leader self combo',
          })
          toolResults.comboUnknown = await callTool('post_team_message', {
            text: '@all @nonexistent-bot unknown combo',
          })
        } else if (sessionId === leaderId && message.includes('INSPECT_AND_SEARCH')) {
          toolResults.readTeam = await callTool('read_team', {})
          const broadcastSeq = (toolResults.postBroadcast.details as { teamSeq: number }).teamSeq
          toolResults.getEvent = await callTool('get_team_event', { seq: broadcastSeq })
          toolResults.searchAtAll = await callTool('search_team', { mention: '@all' })
          toolResults.searchBareAll = await callTool('search_team', { mention: 'ALL' })
          toolResults.searchQa = await callTool('search_team', { mention: '@quality-lead' })
          toolResults.searchDeletedDocs = await callTool('search_team', { mention: '@docs-bot' })
          toolResults.searchLateJoiner = await callTool('search_team', { mention: `@${lateJoinerId}` })
        } else if (sessionId === qaId || sessionId === docsId) {
          await callTool('respond_to_team_message', { noResponse: true })
        }
        emit({ type: 'text', delta: 'done' })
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

    const leader = await mgr.api.create({ name: 'Release Leader', about: 'Leader.' })
    const qa = await mgr.api.create({ name: 'QA Bot', about: 'QA.', parentBotId: leader.id })
    const docs = await mgr.api.create({ name: 'Docs Bot', about: 'Docs.', parentBotId: leader.id })
    leaderId = leader.id
    qaId = qa.id
    docsId = docs.id

    await mgr.api.prompt(leader.id, 'POST_BROADCAST')
    await waitFor(
      async () => Boolean(toolResults.comboUnknown) && !(await mgr.api.list()).bots.some((b) => b.busy),
      Boolean,
    )

    // 1. Broadcast succeeded with mentionAll: true and expanded canonical mentions
    expect(toolResults.postBroadcast.isError).toBe(false)
    const broadcastDetails = toolResults.postBroadcast.details as {
      teamSeq: number
      mentionAll?: boolean
      mentions: Array<{ botId: string; nameAtSend: string }>
      deliveries: Array<{ targetBotId: string; waitTaskId?: string }>
    }
    expect(broadcastDetails.mentionAll).toBe(true)
    expect(broadcastDetails.mentions.map((m) => m.botId).sort()).toEqual([qa.id, docs.id].sort())
    expect(broadcastDetails.deliveries).toHaveLength(2)
    expect(broadcastDetails.deliveries.every((d) => Boolean(d.waitTaskId))).toBe(true)

    // Explicit multi-mention and backticked literal do NOT set mentionAll
    expect((toolResults.postAllExplicit.details as { mentionAll?: boolean }).mentionAll).toBeUndefined()
    expect((toolResults.postBacktick.details as { mentionAll?: boolean; recipientCount: number }).mentionAll).toBeUndefined()
    expect((toolResults.postBacktick.details as { recipientCount: number }).recipientCount).toBe(0)

    // Direct message_bot @all and invalid @all combinations rejected atomically
    expect(toolResults.directAll.isError).toBe(true)
    expect(toolResults.directAll.text).toMatch(/message_bot does not support @all/i)
    expect(toolResults.comboSelf.isError).toBe(true)
    expect(toolResults.comboSelf.text).toMatch(/self-mention/i)
    expect(toolResults.comboUnknown.isError).toBe(true)
    expect(toolResults.comboUnknown.text).toMatch(/nonexistent-bot/i)

    // Verify rejected combinations persisted ZERO events
    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    closeables.push(() => db.close())
    const allMsgEvents = db.listTeamEventsPage(leader.id, { filter: 'messages', limit: 50 }).events
    expect(allMsgEvents).toHaveLength(3)

    // 2. Rename QA Bot -> Quality Lead, delete Docs Bot, and add a new Late Joiner
    await mgr.api.update(qa.id, { name: 'Quality Lead' })
    await mgr.api.delete(docs.id)
    const lateJoiner = await mgr.api.create({ name: 'Late Joiner', about: 'Joined later.', parentBotId: leader.id })
    lateJoinerId = lateJoiner.id

    // 3. Inspect read_team, get_team_event, and search_team
    await mgr.api.prompt(leader.id, 'INSPECT_AND_SEARCH')
    await waitFor(() => Boolean(toolResults.searchLateJoiner), Boolean)

    // get_team_event preserves literal @all, mentionAll: true, and send-time expanded recipients (projected live + snapshot)
    expect(toolResults.getEvent.isError).toBe(false)
    expect(toolResults.getEvent.text).toMatch(/→ @all \((@quality-lead, @docs-bot|@docs-bot, @quality-lead)\)/)
    expect(toolResults.getEvent.text).toContain('@all Release freeze starts now.')
    const getEvDetails = toolResults.getEvent.details as {
      mentionAll?: boolean
      mentions: Array<{ botId: string; mention: string; displayName: string }>
    }
    expect(getEvDetails.mentionAll).toBe(true)
    expect(getEvDetails.mentions.map((m) => m.botId).sort()).toEqual([qa.id, docs.id].sort())
    expect(getEvDetails.mentions.map((m) => m.mention).sort()).toEqual(['@docs-bot', '@quality-lead'])

    // read_team includes mentionAll: true on the broadcast event
    const readEvents = (toolResults.readTeam.details as { events: Array<{ seq: number; mentionAll?: boolean }> }).events
    const readBroadcast = readEvents.find((e) => e.seq === broadcastDetails.teamSeq)
    expect(readBroadcast?.mentionAll).toBe(true)

    // search_team({ mention: "@all" }) and ({ mention: "ALL" }) match ONLY the true @all broadcast (not explicit-all or backticked)
    const hitsAtAll = (toolResults.searchAtAll.details as { hits: Array<{ seq: number; mentionAll?: boolean }> }).hits
    expect(hitsAtAll.map((h) => h.seq)).toEqual([broadcastDetails.teamSeq])
    expect(hitsAtAll[0].mentionAll).toBe(true)
    expect(toolResults.searchAtAll.text).toContain('→ @all')

    const hitsBareAll = (toolResults.searchBareAll.details as { hits: Array<{ seq: number }> }).hits
    expect(hitsBareAll.map((h) => h.seq)).toEqual([broadcastDetails.teamSeq])

    // Member filters match BOTH @all broadcasts where that member was an expanded recipient AND explicit mentions
    const hitsQa = (toolResults.searchQa.details as { hits: Array<{ seq: number }> }).hits
    expect(hitsQa).toHaveLength(2)
    expect(hitsQa.some((h) => h.seq === broadcastDetails.teamSeq)).toBe(true)

    const hitsDocs = (toolResults.searchDeletedDocs.details as { hits: Array<{ seq: number }> }).hits
    expect(hitsDocs).toHaveLength(2)
    expect(hitsDocs.some((h) => h.seq === broadcastDetails.teamSeq)).toBe(true)

    // Late joiner was NOT retroactively included in the historical broadcast
    const hitsLate = (toolResults.searchLateJoiner.details as { hits: Array<{ seq: number }> }).hits
    expect(hitsLate).toHaveLength(0)
  })

  it('rejects solo-team @all, unavailable-model @all recipient, and fan-out cap atomically with zero events and zero wakes, and preserves legacy bot named All non-shadowing', async () => {
    const dir = await makeTempDir('opengit-all-atomic-')
    const wokenLog: string[] = []
    const toolResults: Record<string, FakeToolResult> = {}
    let soloLeaderId = ''
    let teamLeaderId = ''
    let noModelWorkerId = ''

    const fake = createFakeBotBackend({
      modelForBot: (sessionId) => (sessionId === noModelWorkerId ? null : TEST_MODEL),
      onPrompt: async ({ sessionId, message, emit, callTool }) => {
        wokenLog.push(`${sessionId}:${message.slice(0, 40)}`)
        if (sessionId === soloLeaderId && message.includes('SOLO_ALL')) {
          toolResults.soloAll = await callTool('post_team_message', { text: '@all anyone here?' })
        } else if (sessionId === teamLeaderId && message.includes('NO_MODEL_ALL')) {
          toolResults.noModelAll = await callTool('post_team_message', { text: '@all wake everyone' })
        } else if (sessionId === teamLeaderId && message.includes('FANOUT_ALL')) {
          toolResults.fanoutAll = await callTool('post_team_message', { text: '@all too many' })
        } else if (sessionId === teamLeaderId && message.includes('LEGACY_ALL_BROADCAST')) {
          toolResults.legacyAllBroadcast = await callTool('post_team_message', {
            text: '@all sync with legacy All bot present',
          })
        } else if (message.includes('sync with legacy All bot present')) {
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

    // 1. Solo team @all -> atomic rejection with zero events
    const soloLeader = await mgr.api.create({ name: 'Solo Leader', about: 'Solo.' })
    soloLeaderId = soloLeader.id
    await mgr.api.prompt(soloLeader.id, 'SOLO_ALL')
    await waitFor(() => Boolean(toolResults.soloAll), Boolean)

    expect(toolResults.soloAll.isError).toBe(true)
    expect(toolResults.soloAll.text).toMatch(/no other current members/i)

    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    closeables.push(() => db.close())
    expect(db.listTeamEventsPage(soloLeader.id, { filter: 'messages', limit: 20 }).events).toHaveLength(0)

    // 2. Team with 1 healthy worker + 1 model-less worker -> @all fails atomically with 0 events and 0 wakes
    const teamLeader = await mgr.api.create({ name: 'Team Leader', about: 'Lead.' })
    const healthyWorker = await mgr.api.create({ name: 'Healthy Worker', about: 'OK.', parentBotId: teamLeader.id })
    const noModelWorker = await mgr.api.create({ name: 'No Model Worker', about: 'Unconfigured.', parentBotId: teamLeader.id })
    teamLeaderId = teamLeader.id
    noModelWorkerId = noModelWorker.id

    const wakesBeforeNoModel = wokenLog.length
    await mgr.api.prompt(teamLeader.id, 'NO_MODEL_ALL')
    await waitFor(() => Boolean(toolResults.noModelAll), Boolean)

    expect(toolResults.noModelAll.isError).toBe(true)
    expect(toolResults.noModelAll.text).toMatch(/no AI model configured/i)
    expect(db.listTeamEventsPage(teamLeader.id, { filter: 'messages', limit: 20 }).events).toHaveLength(0)
    // Healthy worker was NEVER woken because preflight failed atomically
    expect(wokenLog.slice(wakesBeforeNoModel).every((entry) => entry.startsWith(`${teamLeader.id}:`))).toBe(true)

    // 3. Fix model on worker, add 3rd worker -> fan-out cap (max 2) fails atomically with targeted-mention guidance
    noModelWorkerId = ''
    const thirdWorker = await mgr.api.create({ name: 'Third Worker', about: 'Third.', parentBotId: teamLeader.id })
    const wakesBeforeFanout = wokenLog.length
    await mgr.api.prompt(teamLeader.id, 'FANOUT_ALL')
    await waitFor(() => Boolean(toolResults.fanoutAll), Boolean)

    expect(toolResults.fanoutAll.isError).toBe(true)
    expect(toolResults.fanoutAll.text).toMatch(/fan-out limit exceeded/i)
    expect(toolResults.fanoutAll.text).toMatch(/targeted @<slug> mentions/i)
    expect(db.listTeamEventsPage(teamLeader.id, { filter: 'messages', limit: 20 }).events).toHaveLength(0)
    expect(wokenLog.slice(wakesBeforeFanout).every((entry) => entry.startsWith(`${teamLeader.id}:`))).toBe(true)

    // 4. Delete 3rd worker and rename noModelWorker via raw SQL to legacy "All":
    //    @all still broadcasts to BOTH healthyWorker and legacy "All" (never hijacked by legacy "All")!
    await mgr.api.delete(thirdWorker.id)
    const rawDb = new DatabaseSync(path.join(dir, 'bots.sqlite'))
    try {
      rawDb.prepare('UPDATE bots SET name = ? WHERE id = ?').run('All', noModelWorker.id)
    } finally {
      rawDb.close()
    }

    await mgr.api.prompt(teamLeader.id, 'LEGACY_ALL_BROADCAST')
    await waitFor(
      async () => Boolean(toolResults.legacyAllBroadcast) && !(await mgr.api.list()).bots.some((b) => b.busy),
      Boolean,
    )
    expect(toolResults.legacyAllBroadcast.isError).toBe(false)
    const legacyDetails = toolResults.legacyAllBroadcast.details as {
      mentionAll?: boolean
      mentions: Array<{ botId: string }>
    }
    expect(legacyDetails.mentionAll).toBe(true)
    expect(legacyDetails.mentions.map((m) => m.botId).sort()).toEqual([healthyWorker.id, noModelWorker.id].sort())
  })
})
