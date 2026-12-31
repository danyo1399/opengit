/**
 * Dedicated unit tests for Issue #223 (Channel -> Team domain rename):
 * - Forward-only `bots.sqlite` schema migration `v32 -> v33` with rich seeded v32 state,
 *   PRAGMA foreign_key_check, FTS5 integrity check, zero legacy `bot_channel_*` objects,
 *   payload normalization, recomputed search_text, widened wait unique index, updated CHECK
 *   constraint, and post-migration writes/searches/cascades.
 * - Backward-compatible persisted readers: pre-v33 `channelResponse` + `respond_to_channel_message`
 *   startup wait reconciliation, legacy `channel-settle` / `channelSettleEvents` inbox normalization,
 *   and historical `*_channel*` tool-call summary/metadata rendering in `shared/agentChat.ts`.
 * - Non-advertised legacy channel tool aliases (all 5 snake_case + 5 QuickJS camelCase workflow
 *   identifiers) across ToolCatalog, Pi toolSet, CLI MCP bridge, and QuickJS workflow sandbox,
 *   plus `matchesWorkflowPermission` bidirectional matching (zero privilege escalation) and
 *   `list_bots` scope `'channel'` deprecated alias.
 * - Solo-team `getTeam` contract for top-level bots with zero team members.
 */
import { existsSync, promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseTeamResponseMeta, toolSummary, type AgentModelInfo } from '../src/shared/agentChat'
import {
  BOT_TEAM_TOOL_NAMES,
  LEGACY_CHANNEL_TOOL_ALIASES,
  LEGACY_CHANNEL_WORKFLOW_TOOL_IDENTIFIERS,
  canonicalizeBotToolName,
  normalizeBotInboxItem,
} from '../src/shared/bots'
import { isToolAllowedByPermissions, matchesWorkflowPermission } from '../src/shared/workflows'
import type {
  AgentChatSessionEvent,
  AgentChatSessionHandle,
  AiBackend,
  CreateChatSessionOptions,
} from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { createBotMcpBridgeServer } from '../src/main/botMcpBridge'
import { createPiBackend, wrapAgentCustomTool } from '../src/main/piBackend'
import { BOTS_MIGRATIONS, BOTS_SCHEMA_VERSION, openBotsDb, verifyBotsFtsIntegrity } from '../src/main/botsDb'
import { BotToolRegistry, defaultBotProfileIdentity } from '../src/main/botToolRegistry'
import { migrateDatabase } from '../src/main/db/migrator'
import { configureSqliteConnection, openSqliteConnection } from '../src/main/db/sqlite'
import { ToolCatalog } from '../src/main/toolCatalog'
import { emptyWorkflowJournalMeta, executeWorkflowSlice, type WorkflowJournalPersistence } from '../src/main/workflowSandbox'
import type { WorkflowStepRecord } from '../src/shared/workflows'

const tempDirs: string[] = []
const closeables: Array<() => Promise<void> | void> = []

async function makeTempDir(prefix = 'opengit-bot-team-compat-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const close of closeables.splice(0).reverse()) {
    await close()
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

const TEST_MODEL: AgentModelInfo = {
  provider: 'standin',
  providerName: 'Stand-in',
  id: 'stand-in',
  name: 'Stand-in Model',
  images: false,
}

function createMinimalBackend() {
  const createdSessions: CreateChatSessionOptions[] = []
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
      createdSessions.push(sessionOptions)
      const listeners = new Set<(event: AgentChatSessionEvent) => void>()
      const sessionFile = sessionOptions.sessionFile
      if (sessionFile && !existsSync(sessionFile)) {
        await fs.mkdir(path.dirname(sessionFile), { recursive: true })
        await fs.writeFile(sessionFile, '', 'utf8')
      }
      const handle: AgentChatSessionHandle = {
        get model() {
          return TEST_MODEL
        },
        get isStreaming() {
          return false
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
        async prompt() {
          for (const l of listeners) {
            l({ type: 'text', delta: 'ok' })
            l({ type: 'message_end' })
            l({ type: 'settled', aborted: false })
          }
        },
        async compact() {
          return { summary: 'Compacted', tokensBefore: 100 }
        },
        async steer() {},
        async abort() {},
        async setModel() {
          return TEST_MODEL
        },
        async syncModel() {},
        dispose() {},
      }
      return handle
    },
    shutdown() {},
  }
  return { backend, createdSessions }
}

describe('bots.sqlite v32 -> v33 migration (TR-1)', () => {
  it('migrates rich v32 state cleanly, normalizes event types/payloads/search_text, rebuilds bot_wait_tasks with CHECK & widened unique index, leaves zero bot_channel_* objects, and passes FK + FTS5 integrity', async () => {
    const dir = await makeTempDir('opengit-v32-to-v33-')
    const dbPath = path.join(dir, 'bots.sqlite')

    // 1. Seed a real v32 database with rich pre-migration state.
    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, {
      name: 'bots',
      migrations: BOTS_MIGRATIONS.filter((m) => m.version <= 32),
      backup: { mode: 'none' },
    })

    const nowMs = 1_750_000_000_000
    const insertBot = raw.prepare(
      `INSERT INTO bots (id, name, parent_bot_id, group_id, created_at, updated_at, about, settings, greeted, unread, pinned, avatar_kind, avatar_color, avatar_emoji)
       VALUES (?, ?, ?, NULL, ?, ?, '', '{}', 0, 0, 0, 'emoji', 'blue', '🤖')`,
    )
    insertBot.run('leader-1', 'Lead Alpha', null, nowMs, nowMs)
    insertBot.run('member-1', 'Worker One', 'leader-1', nowMs + 10, nowMs + 10)
    insertBot.run('member-2', 'Worker Two', 'leader-1', nowMs + 20, nowMs + 20)

    const insertEv = raw.prepare(
      `INSERT INTO bot_channel_events (channel_id, seq, type, actor_bot_id, payload, at, search_text)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    insertEv.run(
      'leader-1',
      1,
      'channel.created',
      'leader-1',
      JSON.stringify({ ownerBotId: 'leader-1', ownerName: 'Lead Alpha' }),
      nowMs,
      'channel created by Lead Alpha',
    )
    insertEv.run(
      'leader-1',
      2,
      'bot.joined',
      'leader-1',
      JSON.stringify({ botId: 'leader-1', name: 'Lead Alpha', role: 'owner' }),
      nowMs + 1,
      'Lead Alpha joined as owner',
    )
    insertEv.run(
      'leader-1',
      3,
      'bot.joined',
      'member-1',
      JSON.stringify({ botId: 'member-1', name: 'Worker One', role: 'sub-bot' }),
      nowMs + 10,
      'Worker One joined as sub-bot',
    )
    insertEv.run(
      'leader-1',
      4,
      'bot.joined',
      'left-ghost',
      JSON.stringify({ botId: 'left-ghost', name: 'Former Bot', role: 'sub-bot' }),
      nowMs + 15,
      'Former Bot joined as sub-bot',
    )
    insertEv.run(
      'leader-1',
      5,
      'bot.renamed',
      'member-1',
      JSON.stringify({ botId: 'member-1', previousName: 'Worker 1', newName: 'Worker One' }),
      nowMs + 16,
      'Worker 1 renamed to Worker One',
    )
    insertEv.run(
      'leader-1',
      6,
      'message.posted',
      'leader-1',
      JSON.stringify({
        senderBotId: 'leader-1',
        senderNameAtSend: 'Lead Alpha',
        mentions: [
          { botId: 'member-1', nameAtSend: 'Worker One' },
          { botId: 'member-2', nameAtSend: 'Worker Two' },
        ],
        text: 'MIGRATION_V33_SEARCH_TOKEN please check deployment status',
      }),
      nowMs + 25,
      'MIGRATION_V33_SEARCH_TOKEN please check deployment status',
    )
    insertEv.run(
      'leader-1',
      7,
      'bot.turn.settled',
      'member-1',
      JSON.stringify({
        botId: 'member-1',
        botNameAtSend: 'Worker One',
        parentBotId: 'leader-1',
        status: 'completed',
        summary: 'Replied in message #8.',
        responseOutcome: 'replied',
        responseChannelSeq: 8,
      }),
      nowMs + 30,
      'Worker One settled',
    )
    insertEv.run(
      'leader-1',
      8,
      'bot.left',
      'left-ghost',
      JSON.stringify({ botId: 'left-ghost', name: 'Former Bot' }),
      nowMs + 35,
      'Former Bot left',
    )
    raw.exec("INSERT INTO bot_channel_events_fts(bot_channel_events_fts) VALUES('rebuild');")

    // Cursors
    const insertCursor = raw.prepare(
      `INSERT INTO bot_channel_cursors (channel_id, bot_id, last_seen_seq, updated_at) VALUES (?, ?, ?, ?)`,
    )
    insertCursor.run('leader-1', 'leader-1', 7, nowMs + 30)
    insertCursor.run('leader-1', 'member-1', 6, nowMs + 25)
    insertCursor.run('leader-1', 'member-2', 5, nowMs + 20)

    // Wait tasks: 1 direct_wait + 2 channel_wait for the SAME (owner_bot_id, channel_id, channel_seq) targeting 2 recipients!
    const insertWait = raw.prepare(
      `INSERT INTO bot_wait_tasks (id, owner_bot_id, kind, target_bot_id, target_bot_name, channel_id, channel_seq, response_channel_seq, target_turn_id, status, outcome, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    insertWait.run('wt-direct', 'leader-1', 'direct_wait', 'member-1', 'Worker One', null, null, null, 'turn-d1', 'running', null, nowMs, nowMs)
    insertWait.run('wt-ch-1', 'leader-1', 'channel_wait', 'member-1', 'Worker One', 'leader-1', 6, 8, 'turn-c1', 'completed', 'replied', nowMs + 25, nowMs + 30)
    insertWait.run('wt-ch-2', 'leader-1', 'channel_wait', 'member-2', 'Worker Two', 'leader-1', 6, null, 'turn-c2', 'running', null, nowMs + 25, nowMs + 25)

    // Legacy persisted respond_to_channel_message tool row with legacy channelResponse metadata
    raw
      .prepare(
        `INSERT INTO bot_messages (bot_id, role, kind, tool_name, payload, search_text, at) VALUES (?, 'assistant', 'tool', 'respond_to_channel_message', ?, 'legacy response', ?)`,
      )
      .run(
        'member-2',
        JSON.stringify({
          kind: 'tool',
          id: 'tc-legacy-v32',
          name: 'respond_to_channel_message',
          summary: 'no response',
          status: 'done',
          output: 'Closed channel message #6 with no response.',
          channelResponse: {
            responded: true,
            mode: 'no_response',
            channelId: 'leader-1',
            channelSeq: 6,
            turnId: 'turn-c2',
          },
        }),
        nowMs + 40,
      )
    raw.exec("INSERT INTO bot_messages_fts(bot_messages_fts) VALUES('rebuild');")
    raw.close()

    // 2. Open via openBotsDb -> triggers v32 -> v33 migration!
    const db = openBotsDb(dbPath)
    closeables.push(() => db.close())
    expect(BOTS_SCHEMA_VERSION).toBe(38)
    expect(db.getSchemaVersion()).toBe(38)

    // 3. Verify sqlite_master contains ZERO legacy bot_channel_* objects and passes FK + FTS5 checks.
    const checkRaw = openSqliteConnection(dbPath)
    try {
      const legacyObjects = checkRaw
        .prepare("SELECT type, name FROM sqlite_master WHERE name LIKE '%bot_channel%'")
        .all()
      expect(legacyObjects).toEqual([])

      const fkViolations = checkRaw.prepare('PRAGMA foreign_key_check').all()
      expect(fkViolations).toEqual([])

      expect(() => verifyBotsFtsIntegrity(checkRaw)).not.toThrow()

      // Updated CHECK constraint rejects legacy 'channel_wait' kind.
      expect(() =>
        checkRaw
          .prepare(
            `INSERT INTO bot_wait_tasks (id, owner_bot_id, kind, target_bot_id, target_bot_name, status, created_at, updated_at)
             VALUES ('wt-invalid', 'leader-1', 'channel_wait', 'member-1', 'Worker One', 'running', 1, 1)`,
          )
          .run(),
      ).toThrow(/CHECK constraint/i)
    } finally {
      checkRaw.close()
    }

    // 4. Verify normalized team events & payloads.
    const events = db.listTeamEventsPage('leader-1', { limit: 20 }).events
    expect(events.map((e) => [e.seq, e.type])).toEqual([
      [1, 'team.created'],
      [2, 'bot.joined'],
      [3, 'bot.joined'],
      [4, 'bot.joined'],
      [5, 'bot.renamed'],
      [6, 'message.posted'],
      [7, 'bot.turn.settled'],
      [8, 'bot.left'],
    ])
    expect(events[0].type === 'team.created' && events[0].payload).toEqual({
      leaderBotId: 'leader-1',
      leaderName: 'Lead Alpha',
    })
    expect(events[1].type === 'bot.joined' && events[1].payload).toMatchObject({
      botId: 'leader-1',
      role: 'leader',
    })
    expect(events[2].type === 'bot.joined' && events[2].payload).toMatchObject({
      botId: 'member-1',
      role: 'member',
    })
    expect(events[6].type === 'bot.turn.settled' && events[6].payload).toMatchObject({
      botId: 'member-1',
      responseOutcome: 'replied',
      responseTeamSeq: 8,
    })

    // 5. Verify cursors preserved.
    expect(db.getTeamCursor('leader-1', 'leader-1')?.lastSeenSeq).toBe(7)
    expect(db.getTeamCursor('leader-1', 'member-1')?.lastSeenSeq).toBe(6)
    expect(db.getTeamCursor('leader-1', 'member-2')?.lastSeenSeq).toBe(5)

    // 6. Verify wait tasks migrated & widened unique index preserved.
    const wtDirect = db.getWaitTask('wt-direct')!
    expect(wtDirect.kind).toBe('direct_wait')
    const wtCh1 = db.getWaitTask('wt-ch-1')!
    expect(wtCh1).toMatchObject({
      kind: 'team_wait',
      teamId: 'leader-1',
      teamSeq: 6,
      responseTeamSeq: 8,
      status: 'completed',
      outcome: 'replied',
    })
    const wtCh2 = db.getWaitTask('wt-ch-2')!
    expect(wtCh2).toMatchObject({
      kind: 'team_wait',
      teamId: 'leader-1',
      teamSeq: 6,
      responseTeamSeq: null,
      status: 'running',
    })
    expect(db.listWaitTasksByTeamEvent('leader-1', 6).map((w) => w.id).sort()).toEqual(['wt-ch-1', 'wt-ch-2'])

    // 7. Verify legacy respond_to_channel_message + channelResponse evidence is found by dual-read startup reconciliation!
    const evidence = db.findTeamResponseEvidenceForTurn({
      teamId: 'leader-1',
      teamSeq: 6,
      targetBotId: 'member-2',
      targetTurnId: 'turn-c2',
    })
    expect(evidence).toMatchObject({ outcome: 'no_response' })

    // 8. Verify FTS5 search finds migrated event AND newly appended post-migration events.
    const migratedHits = db.searchTeamEvents('leader-1', { query: 'MIGRATION_V33_SEARCH_TOKEN' })
    expect(migratedHits.map((h) => h.event.seq)).toEqual([6])

    const newEv = db.appendTeamEvent({
      teamId: 'leader-1',
      type: 'message.posted',
      actorBotId: 'leader-1',
      payload: {
        senderBotId: 'leader-1',
        senderNameAtSend: 'Lead Alpha',
        mentions: [{ botId: 'member-1', nameAtSend: 'Worker One' }],
        text: 'POST_MIGRATION_V33_NEW_EVENT',
      },
      at: nowMs + 100,
    })
    expect(newEv.seq).toBe(9)
    expect(db.searchTeamEvents('leader-1', { query: 'POST_MIGRATION_V33_NEW_EVENT' }).map((h) => h.event.seq)).toEqual([
      9,
    ])

    // 9. Verify cascade semantics: deleting member-1 removes cursor but keeps team history; deleting leader-1 cascades all.
    db.deleteBot('member-1')
    expect(db.getTeamCursor('leader-1', 'member-1')).toBeNull()
    expect(db.listTeamEventsPage('leader-1', { limit: 20 }).events.length).toBeGreaterThanOrEqual(9)

    db.deleteBot('leader-1')
    expect(db.getBot('member-2')).toBeNull()
    expect(db.listTeamEventsPage('leader-1').events).toEqual([])
    expect(db.listTeamCursors('leader-1')).toEqual([])
  })
})

describe('Backward-compatible persisted readers (TR-2)', () => {
  it('normalizes legacy channel-settle inbox items and channelSettleEvents to canonical team-settle shape', () => {
    const legacyInboxRaw = {
      version: 1,
      id: 'inbox-legacy-1',
      botId: 'leader-1',
      kind: 'system',
      text: 'Channel update',
      createdAt: 1_750_000_000_000,
      origin: {
        kind: 'system',
        source: 'channel-settle',
        channelId: 'leader-1',
        channelSeq: 12,
      },
      channelSettleEvents: [
        {
          channelId: 'leader-1',
          channelSeq: 12,
          childId: 'sub-1',
          childName: 'Worker One',
          status: 'completed',
          responseOutcome: 'replied',
          responseChannelSeq: 11,
        },
      ],
    }

    const normalized = normalizeBotInboxItem(legacyInboxRaw)
    expect(normalized).not.toBeNull()
    expect(normalized?.origin).toMatchObject({
      kind: 'system',
      source: 'team-settle',
      teamId: 'leader-1',
      teamSeq: 12,
    })
    expect(normalized?.teamSettleEvents).toEqual([
      {
        teamId: 'leader-1',
        teamSeq: 12,
        childId: 'sub-1',
        childName: 'Worker One',
        status: 'completed',
        responseOutcome: 'replied',
        responseTeamSeq: 11,
      },
    ])
  })

  it('parses both canonical teamResponse and legacy channelResponse metadata and renders historical *_channel* tool summaries', () => {
    expect(
      parseTeamResponseMeta({
        responded: true,
        mode: 'replied',
        channelId: 'leader-1',
        channelSeq: 4,
        responseChannelSeq: 7,
        turnId: 'turn-1',
      }),
    ).toEqual({
      responded: true,
      mode: 'replied',
      teamId: 'leader-1',
      teamSeq: 4,
      responseTeamSeq: 7,
      turnId: 'turn-1',
    })

    expect(
      parseTeamResponseMeta({
        responded: true,
        mode: 'no_response',
        teamId: 'leader-1',
        teamSeq: 9,
        turnId: 'turn-2',
      }),
    ).toEqual({
      responded: true,
      mode: 'no_response',
      teamId: 'leader-1',
      teamSeq: 9,
      turnId: 'turn-2',
    })

    // Historical *_channel* tool calls produce identical summaries to canonical *_team* tool calls.
    expect(toolSummary('post_channel_message', { text: 'Hello @Worker' })).toBe(
      toolSummary('post_team_message', { text: 'Hello @Worker' }),
    )
    expect(toolSummary('respond_to_channel_message', { noResponse: true })).toBe(
      toolSummary('respond_to_team_message', { noResponse: true }),
    )
    expect(toolSummary('read_channel', { limit: 10 })).toBe(toolSummary('read_team', { limit: 10 }))
    expect(toolSummary('get_channel_event', { seq: 5 })).toBe(toolSummary('get_team_event', { seq: 5 }))
    expect(toolSummary('search_channel', { query: 'deploy' })).toBe(toolSummary('search_team', { query: 'deploy' }))
  })
})

describe('Non-advertised legacy channel tool aliases, workflow permissions, list_bots scope, and solo teams (FR-1, FR-3, TR-3)', () => {
  it('never advertises legacy channel tool names in ToolCatalog, Pi toolSet, or MCP tools/list, while executing all 5 aliases and list_bots scope "channel" through identical guards', async () => {
    const dir = await makeTempDir('opengit-legacy-aliases-')
    const sharedCatalog = new BotToolRegistry()
    const fake = createMinimalBackend()
    const mgr = createBotsApi({
      backend: fake.backend,
      dataDir: () => dir,
      toolCatalog: sharedCatalog,
      emitEvent: () => undefined,
    })
    closeables.push(() => mgr.shutdown())

    const leader = await mgr.api.create({ name: 'Solo Leader', about: 'Leads a solo team.' })

    // 1. Solo team: getTeam works with 0 sub-bots and returns leader with role 'leader'.
    const soloTeam = await mgr.api.getTeam(leader.id)
    expect(soloTeam.teamId).toBe(leader.id)
    expect(soloTeam.leaderBotId).toBe(leader.id)
    expect(soloTeam.participants).toHaveLength(1)
    expect(soloTeam.participants[0]).toMatchObject({
      botId: leader.id,
      name: 'Solo Leader',
      role: 'leader',
      status: 'idle',
    })
    expect(soloTeam.events.map((e) => e.type)).toEqual(['team.created', 'bot.joined'])

    const listed = await mgr.api.list()
    const leaderSummary = listed.bots.find((b) => b.id === leader.id)
    expect(leaderSummary?.team).toMatchObject({
      teamId: leader.id,
      memberCount: 0,
      activeMemberCount: 0,
    })

    // 2. ToolCatalog.list() and listWorkflowTools() advertise ONLY canonical team names, NEVER legacy aliases.
    const catalogNames = new Set(sharedCatalog.list().map((t) => t.name))
    const workflowNames = new Set(sharedCatalog.listWorkflowTools().map((t) => t.name))
    for (const canonical of BOT_TEAM_TOOL_NAMES) {
      expect(catalogNames.has(canonical)).toBe(true)
    }
    for (const legacy of Object.keys(LEGACY_CHANNEL_TOOL_ALIASES)) {
      expect(catalogNames.has(legacy)).toBe(false)
      expect(workflowNames.has(legacy)).toBe(false)
      expect(canonicalizeBotToolName(legacy)).toBe(LEGACY_CHANNEL_TOOL_ALIASES[legacy])
    }

    // 3. Pi session toolSet advertises ONLY canonical team names.
    await mgr.api.prompt(leader.id, 'init session')
    const piSession = fake.createdSessions.find((s) => s.sessionId === leader.id)!
    const activeTools = new Set(piSession.toolSet?.activeTools ?? [])
    const customToolNames = new Set((piSession.toolSet?.customTools ?? []).map((t) => t.name))
    for (const canonical of BOT_TEAM_TOOL_NAMES) {
      expect(activeTools.has(canonical)).toBe(true)
      expect(customToolNames.has(canonical)).toBe(true)
    }
    for (const legacy of Object.keys(LEGACY_CHANNEL_TOOL_ALIASES)) {
      expect(activeTools.has(legacy)).toBe(false)
      expect(customToolNames.has(legacy)).toBe(false)
    }

    // 4. Execute legacy channel tool names via ToolCatalog.executeCatalogTool (zero bypass: removed `mention` param still rejected).
    const toolCtx = {
      botId: leader.id,
      botName: leader.name,
      profileIdentity: defaultBotProfileIdentity(),
    }
    const legacyBadPost = await sharedCatalog.executeCatalogTool(
      'post_channel_message',
      { mention: '@Solo Leader', text: 'bad' },
      toolCtx,
      { enforceWorkflowEligible: false },
    )
    expect(legacyBadPost.isError).toBe(true)
    expect(legacyBadPost.text).toContain('removed recipient parameter')

    const legacyPost = await sharedCatalog.executeCatalogTool(
      'post_channel_message',
      { text: 'LEGACY_ALIAS_TEAM_EVENT_TOKEN' },
      toolCtx,
      { enforceWorkflowEligible: false },
    )
    expect(legacyPost.isError).toBeFalsy()
    const postedSeq = Number((legacyPost.details as { teamSeq?: number })?.teamSeq ?? 0)
    expect(postedSeq).toBeGreaterThan(0)

    const legacyGet = await sharedCatalog.executeCatalogTool(
      'get_channel_event',
      { seq: postedSeq },
      toolCtx,
      { enforceWorkflowEligible: false },
    )
    expect(legacyGet.isError).toBeFalsy()
    expect(legacyGet.text).toContain('LEGACY_ALIAS_TEAM_EVENT_TOKEN')

    const legacySearch = await sharedCatalog.executeCatalogTool(
      'search_channel',
      { query: 'LEGACY_ALIAS_TEAM_EVENT_TOKEN' },
      toolCtx,
      { enforceWorkflowEligible: false },
    )
    expect(legacySearch.isError).toBeFalsy()
    expect(legacySearch.text).toContain('LEGACY_ALIAS_TEAM_EVENT_TOKEN')

    const legacyRead = await sharedCatalog.executeCatalogTool('read_channel', {}, toolCtx, {
      enforceWorkflowEligible: false,
    })
    expect(legacyRead.isError).toBeFalsy()
    expect(legacyRead.text).toContain('LEGACY_ALIAS_TEAM_EVENT_TOKEN')

    const legacyRespond = await sharedCatalog.executeCatalogTool(
      'respond_to_channel_message',
      { noResponse: true },
      toolCtx,
      { enforceWorkflowEligible: false },
    )
    // No obligation on solo non-team turn -> rejects cleanly through identical respond_to_team_message handler.
    expect(legacyRespond.isError).toBe(true)
    expect(legacyRespond.details).toMatchObject({ responded: false, code: 'no_obligation' })

    // 5. list_bots scope 'channel' accepted as deprecated alias for 'team' with identical results.
    const listTeam = await sharedCatalog.executeCatalogTool('list_bots', { scope: 'team' }, toolCtx, {
      enforceWorkflowEligible: false,
    })
    const listChannelAlias = await sharedCatalog.executeCatalogTool('list_bots', { scope: 'channel' }, toolCtx, {
      enforceWorkflowEligible: false,
    })
    expect(listTeam.isError).toBeFalsy()
    expect(listChannelAlias.isError).toBeFalsy()
    expect(listChannelAlias.text).toBe(listTeam.text)

    // 6. CLI MCP bridge: tools/list omits legacy names, tools/call accepts legacy aliases through identical policy.
    const bridge = createBotMcpBridgeServer()
    closeables.push(() => bridge.close())
    const session = await bridge.registerSession({
      botId: leader.id,
      getBotName: () => leader.name,
      homeDir: leader.homeDir,
      registry: sharedCatalog,
      getProfileIdentity: defaultBotProfileIdentity,
      emit: () => undefined,
    })
    closeables.push(() => session.revoke())

    const mcpListRes = await fetch(session.endpointUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    const mcpListJson = (await mcpListRes.json()) as { result: { tools: Array<{ name: string }> } }
    const mcpNames = new Set(mcpListJson.result.tools.map((t) => t.name))
    for (const legacy of Object.keys(LEGACY_CHANNEL_TOOL_ALIASES)) {
      expect(mcpNames.has(legacy)).toBe(false)
    }

    const mcpLegacyCall = await fetch(session.endpointUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.token}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'search_channel', arguments: { query: 'LEGACY_ALIAS_TEAM_EVENT_TOKEN' } },
      }),
    })
    const mcpLegacyJson = (await mcpLegacyCall.json()) as {
      result: { isError?: boolean; content: Array<{ text: string }> }
    }
    expect(mcpLegacyJson.result.isError).toBeFalsy()
    expect(mcpLegacyJson.result.content[0].text).toContain('LEGACY_ALIAS_TEAM_EVENT_TOKEN')
  })

  it('canonicalizes legacy workflow permissions and QuickJS ctx.callTool / non-enumerable ctx.tools.* camelCase aliases without privilege escalation', async () => {
    // 1. Bidirectional permission matching without privilege escalation.
    expect(matchesWorkflowPermission('post_channel_message', 'post_team_message', 'communication')).toBe(true)
    expect(matchesWorkflowPermission('post_team_message', 'post_channel_message', 'communication')).toBe(true)
    expect(matchesWorkflowPermission('read_channel', 'read_team', 'communication')).toBe(true)
    expect(matchesWorkflowPermission('get_channel_event', 'get_team_event', 'communication')).toBe(true)
    expect(matchesWorkflowPermission('search_channel', 'search_team', 'communication')).toBe(true)
    expect(matchesWorkflowPermission('respond_to_channel_message', 'respond_to_team_message', 'communication')).toBe(
      true,
    )
    // Zero privilege escalation: granting read_channel does NOT grant post_team_message or unrelated tools!
    expect(isToolAllowedByPermissions(['read_channel'], 'post_team_message', 'communication')).toBe(false)
    expect(isToolAllowedByPermissions(['read_channel'], 'post_channel_message', 'communication')).toBe(false)
    expect(isToolAllowedByPermissions(['post_channel_message'], 'delete_bot', 'bots')).toBe(false)

    // 2. QuickJS sandbox: Object.keys(ctx.tools) omits legacy camelCase aliases, while calling
    //    ctx.tools.postChannelMessage(...) and ctx.callTool('post_channel_message', ...) invokes canonical
    //    post_team_message, honors legacy permission ['post_channel_message'], and records canonical toolName in steps!
    const catalog = new ToolCatalog()
    const invoked: Array<{ args: unknown }> = []
    catalog.register({
      name: 'post_team_message',
      label: 'Post Team Message',
      description: 'Test workflow-eligible team tool.',
      parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      category: 'communication',
      approval: 'none',
      mutating: false,
      readOnlySafe: true,
      scope: 'bot',
      botEligible: true,
      workflowEligible: true,
      async handler(_ctx, args) {
        invoked.push({ args })
        return { text: 'Posted via canonical tool', details: { ok: true, echoed: args } }
      },
    })

    const steps = new Map<number, WorkflowStepRecord>()
    const journal: WorkflowJournalPersistence = {
      steps,
      meta: emptyWorkflowJournalMeta(),
      upsertStep(step) {
        steps.set(step.seq, step)
      },
      saveMeta(meta) {
        this.meta = meta
      },
    }

    const res = await executeWorkflowSlice({
      runId: 'run-compat-1',
      workflowId: 'wf-compat-1',
      workflowName: 'Legacy Compat Workflow',
      revision: 1,
      code: `
        const visibleKeys = Object.keys(ctx.tools);
        const r1 = await ctx.tools.postChannelMessage({ text: 'via-camel' });
        const r2 = await ctx.tools.post_channel_message({ text: 'via-snake-prop' });
        const r3 = await ctx.callTool('post_channel_message', { text: 'via-call-tool' });
        return { visibleKeys, r1, r2, r3 };
      `,
      input: {},
      permissions: ['post_channel_message'],
      toolCatalog: catalog,
      actor: { kind: 'workflow', authorKind: 'user', runId: 'run-compat-1', workflowId: 'wf-compat-1', workflowName: 'Legacy Compat Workflow' },
      botId: 'leader-1',
      botName: 'Leader',
      profileIdentity: defaultBotProfileIdentity(),
      journal,
    })

    expect(res.status, res.status === 'failed' ? res.error : undefined).toBe('succeeded')
    if (res.status === 'succeeded') {
      const output = res.output as { visibleKeys: string[] }
      expect(output.visibleKeys).toContain('post_team_message')
      for (const legacyIdent of [
        ...Object.keys(LEGACY_CHANNEL_TOOL_ALIASES),
        ...Object.keys(LEGACY_CHANNEL_WORKFLOW_TOOL_IDENTIFIERS),
      ]) {
        expect(output.visibleKeys).not.toContain(legacyIdent)
      }
    }
    expect(invoked).toEqual([
      { args: { text: 'via-camel' } },
      { args: { text: 'via-snake-prop' } },
      { args: { text: 'via-call-tool' } },
    ])
    // Workflow step journal records canonical tool name 'post_team_message'!
    const toolSteps = [...steps.values()].filter((s) => s.kind === 'tool_call')
    expect(toolSteps.length).toBe(3)
    expect(toolSteps.every((s) => s.toolName === 'post_team_message')).toBe(true)

    // 3. Workflow WITHOUT permission calling legacy camelCase alias is DENIED (zero bypass)!
    const deniedSteps = new Map<number, WorkflowStepRecord>()
    const deniedJournal: WorkflowJournalPersistence = {
      steps: deniedSteps,
      meta: emptyWorkflowJournalMeta(),
      upsertStep(step) {
        deniedSteps.set(step.seq, step)
      },
      saveMeta(meta) {
        this.meta = meta
      },
    }
    const deniedRes = await executeWorkflowSlice({
      runId: 'run-compat-denied',
      workflowId: 'wf-compat-denied',
      workflowName: 'Denied Legacy Workflow',
      revision: 1,
      code: `return await ctx.tools.postChannelMessage({ text: 'unauthorized' });`,
      input: {},
      permissions: ['read_channel'],
      toolCatalog: catalog,
      actor: { kind: 'workflow', authorKind: 'user', runId: 'run-compat-denied', workflowId: 'wf-compat-denied', workflowName: 'Denied Legacy Workflow' },
      botId: 'leader-1',
      botName: 'Leader',
      profileIdentity: defaultBotProfileIdentity(),
      journal: deniedJournal,
    })
    expect(deniedRes.status).toBe('failed')
    if (deniedRes.status === 'failed') {
      expect(deniedRes.error).toMatch(/permission|not allowed|denied/i)
    }
  })

  it('normalizes list_bots({ scope: "channel" }) via Pi prepareArguments before validateToolArguments without advertising "channel" in enum, while still rejecting invalid scopes', async () => {
    const dir = await makeTempDir('opengit-pi-list-bots-compat-')
    const sharedCatalog = new BotToolRegistry()
    const fake = createMinimalBackend()
    const mgr = createBotsApi({
      backend: fake.backend,
      dataDir: () => dir,
      toolCatalog: sharedCatalog,
      emitEvent: () => undefined,
    })
    closeables.push(() => mgr.shutdown())

    const leader = await mgr.api.create({ name: 'Pi Leader', about: 'Leads Pi team.' })
    const member = await mgr.api.create({ name: 'Pi Team Member', about: 'Direct member.', parentBotId: leader.id })

    // 1. Verify wrapAgentCustomTool forwards prepareArguments and keeps advertised schema strict.
    const toolSet = sharedCatalog.buildSessionToolSet({
      botId: leader.id,
      botName: leader.name,
      homeDir: leader.homeDir,
      getProfileIdentity: defaultBotProfileIdentity,
      emit: () => undefined,
    })
    const listBotsCustom = toolSet.customTools.find((t) => t.name === 'list_bots')!
    expect(listBotsCustom).toBeDefined()
    const scopeProp = (listBotsCustom.parameters as { properties?: { scope?: { enum?: string[] } } }).properties?.scope
    expect(scopeProp?.enum).toEqual(['team', 'children', 'descendants', 'peers', 'all'])
    expect(scopeProp?.enum).not.toContain('channel')

    const wrappedListBots = wrapAgentCustomTool(listBotsCustom)
    expect(typeof wrappedListBots.prepareArguments).toBe('function')
    expect(wrappedListBots.prepareArguments?.({ scope: 'channel', search: 'Pi' })).toEqual({
      scope: 'team',
      search: 'Pi',
    })
    expect(wrappedListBots.prepareArguments?.({ scope: ' CHANNEL ' })).toEqual({ scope: 'team' })
    expect(wrappedListBots.prepareArguments?.({ scope: 'bogus_scope' })).toEqual({ scope: 'bogus_scope' })

    // 2. End-to-end real createPiBackend turn exercising Pi's agent-loop prepareArguments + validateToolArguments:
    let step = 0
    let advertisedListBotsEnum: string[] | undefined
    let channelScopeToolResult = ''
    let invalidScopeToolResult = ''

    const fakeAi = createServer((req, res) => {
      let raw = ''
      req.on('data', (chunk) => {
        raw += String(chunk)
      })
      req.on('end', () => {
        const body = JSON.parse(raw) as {
          tools?: Array<{
            function?: {
              name?: string
              parameters?: { properties?: { scope?: { enum?: string[] } } }
            }
          }>
          messages?: Array<{ role?: string; content?: unknown }>
        }

        if (step === 0) {
          step = 1
          const listBotsDecl = (body.tools ?? []).find((t) => t.function?.name === 'list_bots')
          advertisedListBotsEnum = listBotsDecl?.function?.parameters?.properties?.scope?.enum
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.end(
            [
              `data: ${JSON.stringify({
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: 'assistant',
                      tool_calls: [
                        {
                          index: 0,
                          id: 'call-list-channel',
                          type: 'function',
                          function: {
                            name: 'list_bots',
                            arguments: JSON.stringify({ scope: 'channel' }),
                          },
                        },
                      ],
                    },
                    finish_reason: null,
                  },
                ],
              })}\n\n`,
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
              'data: [DONE]\n\n',
            ].join(''),
          )
          return
        }

        if (step === 1) {
          step = 2
          const toolMsg = (body.messages ?? []).filter((m) => m.role === 'tool').at(-1)
          channelScopeToolResult =
            typeof toolMsg?.content === 'string' ? toolMsg.content : JSON.stringify(toolMsg?.content ?? '')
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.end(
            [
              `data: ${JSON.stringify({
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: 'assistant',
                      tool_calls: [
                        {
                          index: 0,
                          id: 'call-list-invalid',
                          type: 'function',
                          function: {
                            name: 'list_bots',
                            arguments: JSON.stringify({ scope: 'bogus_scope' }),
                          },
                        },
                      ],
                    },
                    finish_reason: null,
                  },
                ],
              })}\n\n`,
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
              'data: [DONE]\n\n',
            ].join(''),
          )
          return
        }

        const toolMsg = (body.messages ?? []).filter((m) => m.role === 'tool').at(-1)
        invalidScopeToolResult =
          typeof toolMsg?.content === 'string' ? toolMsg.content : JSON.stringify(toolMsg?.content ?? '')
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(
          [
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Done.' }, finish_reason: null }] })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
            'data: [DONE]\n\n',
          ].join(''),
        )
      })
    })
    await new Promise<void>((resolve) => fakeAi.listen(0, '127.0.0.1', resolve))
    closeables.push(() => new Promise<void>((resolve) => fakeAi.close(() => resolve())))
    const aiPort = (fakeAi.address() as { port: number }).port

    const piBackend = createPiBackend({
      agentDir: () => path.join(dir, 'agent-runtime'),
      initialSettings: {
        providers: [
          {
            id: 'standin-pi-compat',
            kind: 'custom',
            name: 'Stand-in Pi Compat',
            api: 'openai-completions',
            baseUrl: `http://127.0.0.1:${aiPort}/v1`,
            apiKey: 'test-key',
            enabled: true,
            models: [{ id: 'compat-model', name: 'Compat Model', images: false, reasoning: false }],
          },
        ],
        defaultModel: { provider: 'standin-pi-compat', id: 'compat-model' },
        chatModel: { provider: 'standin-pi-compat', id: 'compat-model' },
        chatDisabledModels: [],
      },
    })
    closeables.push(() => piBackend.shutdown())

    const session = await piBackend.createChatSession({
      cwd: leader.homeDir,
      preferredModel: { provider: 'standin-pi-compat', id: 'compat-model' },
      includeGitTool: false,
      toolSet,
      customTools: toolSet.customTools,
      noContextFiles: true,
      beforeToolCall: async () => undefined,
    })
    closeables.push(() => session.dispose())

    await session.prompt('Check list_bots scope compatibility')

    // Advertised schema enum sent to the model strictly excludes 'channel'.
    expect(advertisedListBotsEnum).toEqual(['team', 'children', 'descendants', 'peers', 'all'])
    // Deprecated scope 'channel' succeeded through Pi's prepareArguments -> validateToolArguments -> execute!
    expect(channelScopeToolResult).toContain(member.id)
    expect(channelScopeToolResult).toContain('Pi Team Member')
    expect(channelScopeToolResult).not.toMatch(/validation failed/i)
    // Invalid scope was NOT normalized and was rejected by Pi's real validateToolArguments!
    expect(invalidScopeToolResult).toMatch(/validation failed|bogus_scope|enum|must be equal/i)
  })
})
