import { existsSync, promises as fs } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { toolInput, toolSummary, type AgentModelInfo } from '../src/shared/agentChat'
import {
  DEFAULT_BOT_MAX_SUB_BOT_DEPTH,
  parseBotAgentsMd,
  renderBotAgentsMd,
  renderBotTurnInstructions,
} from '../src/shared/bots'
import type { AppEvents } from '../src/shared/types'
import { activityLog, clearActivity } from '../src/main/activity'
import type {
  AgentChatSessionEvent,
  AgentChatSessionHandle,
  AiBackend,
  CreateChatSessionOptions,
} from '../src/main/aiBackend'
import { BotCommunicationGuard } from '../src/main/botCommunication'
import { createBotMcpBridgeServer } from '../src/main/botMcpBridge'
import { createBotsApi } from '../src/main/bots'
import { BOTS_SCHEMA_VERSION, openBotsDb } from '../src/main/botsDb'
import { defaultBotProfileIdentity } from '../src/main/toolCatalog'
import {
  BOT_SUB_BOT_TOOL_NAMES,
  BOT_UNGROUPED_SECTION_NAME,
  canBotManageDescendant,
  canBotMessagePeer,
  canBotMessageTarget,
  canBotPostToTeamTarget,
  canCreateSubBot,
  createSubBotTools,
  formatBotAboutPreview,
  formatTeamSettleWakeText,
  formatSubBotSettleSummary,
  getBotDepth,
  isBotVisibleToCaller,
  isDescendantBot,
  LIST_BOTS_ABOUT_PREVIEW_MAX_CHARS,
  listBotsByScope,
  listDescendantBots,
  matchesBotSearchTerms,
  matchesBotSectionFilter,
  normalizeBotFullAbout,
  parseCreateBotModelArg,
  queryBotForGet,
  queryBotsForList,
  registerSubBotTools,
  resolveBotParentMetadata,
  resolveEffectiveBotSection,
  resolveListBotsFilters,
  resolveListBotsScope,
  type BotProfileSnapshot,
  type SubBotStatusSnapshot,
} from '../src/main/botSubBots'
import { BotToolRegistry } from '../src/main/botToolRegistry'

const require = createRequire(import.meta.url)

const tempDirs: string[] = []
const closeables: Array<() => Promise<void> | void> = []

async function makeTempDir(prefix = 'opengit-bot-subbots-unit-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

beforeEach(() => {
  clearActivity('bot')
})

afterEach(async () => {
  for (const close of closeables.splice(0).reverse()) {
    await close()
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true })
  }
  clearActivity('bot')
})

const TEST_MODEL: AgentModelInfo = {
  provider: 'standin',
  providerName: 'Stand-in',
  id: 'stand-in',
  name: 'Stand-in Model',
  images: false,
}

const ALT_MODEL: AgentModelInfo = {
  provider: 'standin',
  providerName: 'Stand-in',
  id: 'alt-model',
  name: 'Alt Model',
  images: false,
}

interface FakeToolResult {
  text: string
  details?: unknown
  isError?: boolean
  blocked?: boolean
}

function createFakeBotBackend(options: {
  onPrompt?: (ctx: {
    sessionId: string
    message: string
    sessionOptions: CreateChatSessionOptions
    emit: (event: AgentChatSessionEvent) => void
    callTool: (toolName: string, args: Record<string, unknown>, toolCallId?: string) => Promise<FakeToolResult>
    aborted: () => boolean
  }) => Promise<void> | void
  onAbort?: (sessionId: string) => void
}) {
  const createdSessions: CreateChatSessionOptions[] = []
  const promptCalls: Array<{ sessionId: string; message: string }> = []
  let activeToolCallSeq = 0

  const backend: AiBackend = {
    async listCatalogProviders() {
      return []
    },
    async listAvailableModels() {
      return [TEST_MODEL, ALT_MODEL]
    },
    async listChatModels() {
      return [TEST_MODEL, ALT_MODEL]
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
    async createChatSession(sessionOptions) {
      createdSessions.push(sessionOptions)
      const sessionId = sessionOptions.sessionId ?? 'session'
      let streaming = false
      let aborted = false
      const listeners = new Set<(event: AgentChatSessionEvent) => void>()
      const emit = (event: AgentChatSessionEvent) => {
        for (const listener of listeners) listener(event)
      }
      const sessionFile =
        sessionOptions.sessionFile ??
        (sessionOptions.sessionDir
          ? path.join(sessionOptions.sessionDir, `2026-12-20T00-00-00-000Z_${sessionId}.jsonl`)
          : undefined)
      if (sessionFile && !existsSync(sessionFile)) {
        await fs.mkdir(path.dirname(sessionFile), { recursive: true })
        await fs.writeFile(sessionFile, '', 'utf8')
      }

      const callTool = async (
        toolName: string,
        args: Record<string, unknown>,
        toolCallId = `tc-${++activeToolCallSeq}`,
      ): Promise<FakeToolResult> => {
        const decision = await sessionOptions.beforeToolCall({
          toolCallId,
          toolName,
          input: args,
        })
        if (decision?.block) {
          emit({ type: 'tool_start', id: toolCallId, name: toolName, summary: toolSummary(toolName, args) })
          emit({ type: 'tool_end', id: toolCallId, isError: true, output: decision.reason })
          return { text: decision.reason, blocked: true, isError: true }
        }
        const tool = (sessionOptions.toolSet?.customTools ?? sessionOptions.customTools ?? []).find(
          (item) => item.name === toolName,
        )
        if (!tool) throw new Error(`Custom tool ${toolName} not found`)
        emit({ type: 'tool_start', id: toolCallId, name: toolName, summary: toolSummary(toolName, args) })
        const result = await tool.execute(args)
        emit({ type: 'tool_end', id: toolCallId, isError: Boolean(result.isError), output: result.text })
        return { text: result.text, details: result.details, isError: Boolean(result.isError) }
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
          aborted = false
          promptCalls.push({ sessionId, message })
          try {
            if (options.onPrompt) {
              await options.onPrompt({
                sessionId,
                message,
                sessionOptions,
                emit,
                callTool,
                aborted: () => aborted,
              })
            } else {
              emit({ type: 'text', delta: `Reply from ${sessionId}` })
              emit({ type: 'message_end' })
              emit({ type: 'settled', aborted: false })
            }
          } finally {
            streaming = false
          }
        },
        async steer() {},
        async abort() {
          aborted = true
          options.onAbort?.(sessionId)
          if (streaming) {
            emit({ type: 'notice', tone: 'info', text: 'Stopped.' })
            emit({ type: 'settled', aborted: true })
          }
        },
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

  return { backend, createdSessions, promptCalls }
}

async function waitFor<T>(fn: () => T | Promise<T>, predicate: (value: T) => boolean, timeoutMs = 4_000): Promise<T> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const value = await fn()
    if (predicate(value)) return value
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
  throw new Error('Timed out waiting for condition')
}

function makeDbBotRecord(id: string, name: string, parentBotId: string | null = null) {
  return {
    id,
    name,
    parentBotId,
    createdAt: 1000,
    updatedAt: 1000,
    about: '',
    model: null,
    reasoningEffort: null,
    settings: {
      showThinkingAndTools: false,
    },
    piSessionFile: null,
    greeted: false,
    lastMessage: null,
    lastMessageAt: null,
    unread: 0,
  }
}

describe('Schema v4 parentage migration and AGENTS.md parent frontmatter', () => {
  it('creates schema v24 with flat parentage, rejects nested sub-bots, and cascades direct sub-bots on root delete', async () => {
    const dataDir = await makeTempDir()
    const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    closeables.push(() => db.close())

    expect(db.getSchemaVersion()).toBe(BOTS_SCHEMA_VERSION)
    expect(BOTS_SCHEMA_VERSION).toBe(37)

    db.insertBot(makeDbBotRecord('parent-1', 'Parent', null))
    db.insertBot(makeDbBotRecord('child-1', 'Child One', 'parent-1'))
    expect(() => db.insertBot(makeDbBotRecord('grand-1', 'Grandchild', 'child-1'))).toThrow(
      /team members cannot create|sub-bots cannot create/i,
    )

    expect(db.getBot('parent-1')?.parentBotId).toBeNull()
    expect(db.getBot('child-1')?.parentBotId).toBe('parent-1')
    expect(db.listChildBots('parent-1').map((b) => b.id)).toEqual(['child-1'])

    // Deleting a root bot cascades deletion of its direct sub-bots and channel records.
    expect(db.deleteBot('parent-1')).toBe(true)
    expect(db.getBot('parent-1')).toBeNull()
    expect(db.getBot('child-1')).toBeNull()
  })

  it('migrates an existing v3 SQLite database cleanly to v4 preserving rows', async () => {
    const dataDir = await makeTempDir()
    const dbPath = path.join(dataDir, 'bots.sqlite')
    const sqlite = require('node:sqlite') as { DatabaseSync: new (file: string) => { exec: (sql: string) => void; close: () => void } }
    const raw = new sqlite.DatabaseSync(dbPath)
    raw.exec(`
      CREATE TABLE bots (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        instructions TEXT NOT NULL,
        model TEXT,
        reasoning_effort TEXT,
        access_mode TEXT NOT NULL DEFAULT 'ask',
        settings TEXT NOT NULL DEFAULT '{}',
        pi_session_file TEXT,
        greeted INTEGER NOT NULL DEFAULT 0,
        last_message TEXT,
        last_message_at INTEGER,
        unread INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE bot_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload TEXT NOT NULL,
        search_text TEXT NOT NULL DEFAULT '',
        at INTEGER NOT NULL
      );
      CREATE VIRTUAL TABLE bot_messages_fts USING fts5(search_text, content='bot_messages', content_rowid='id', tokenize='unicode61');
      CREATE TABLE bot_memory (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        kind TEXT NOT NULL DEFAULT 'fact',
        content TEXT NOT NULL,
        source_message_id INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_used_at INTEGER
      );
      CREATE VIRTUAL TABLE bot_memory_fts USING fts5(content, kind, content='bot_memory', content_rowid='id', tokenize='unicode61');
      CREATE TABLE bot_tool_approvals (
        bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        tool_name TEXT NOT NULL,
        policy TEXT NOT NULL DEFAULT 'always',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (bot_id, tool_name)
      );
      INSERT INTO bots (id, name, created_at, updated_at, instructions) VALUES ('legacy-1', 'Legacy Bot', 100, 100, 'Old bot.');
      PRAGMA user_version = 3;
    `)
    raw.close()

    const db = openBotsDb(dbPath)
    closeables.push(() => db.close())
    expect(db.getSchemaVersion()).toBe(BOTS_SCHEMA_VERSION)
    expect(db.getBot('legacy-1')).toMatchObject({ id: 'legacy-1', name: 'Legacy Bot', parentBotId: null, about: 'Old bot.' })

    db.insertBot(makeDbBotRecord('legacy-child-1', 'Legacy Child', 'legacy-1'))
    expect(db.listChildBots('legacy-1').map((b) => b.id)).toEqual(['legacy-child-1'])
  })

  it('round-trips optional parent frontmatter in AGENTS.md without altering top-level bot output', () => {
    const topLevel = renderBotAgentsMd({
      id: 'root-1',
      name: 'Root',
      createdAt: Date.UTC(2026, 11, 20),
      about: 'Lead.',
      parentBotId: null,
    })
    expect(topLevel).not.toContain('parent:')
    expect(topLevel).not.toContain('You are a sub-bot')
    const parsedTop = parseBotAgentsMd(topLevel)
    expect('parentBotId' in parsedTop).toBe(false)

    const child = renderBotAgentsMd({
      id: 'child-1',
      name: 'Worker',
      createdAt: Date.UTC(2026, 11, 20),
      about: 'Do work.',
      parentBotId: 'root-1',
      parentBotName: 'Root',
      model: { provider: 'standin', id: 'alt-model' },
      userContext: { name: 'Dan', timezone: 'Pacific/Auckland' },
    })
    expect(child).toContain('parent: root-1')
    expect(child).toContain('\n\n## About the user\n\n- Name: Dan\n- Timezone: Pacific/Auckland\n- Interpret dates and times in this timezone unless the user specifies another.\n\n## Chat history\n')
    expect(child).toContain('\n\nYou are a team member (sub-bot) of team leader "Root" (id: root-1).')
    expect(parseBotAgentsMd(child)).toEqual({
      id: 'child-1',
      name: 'Worker',
      created: '2026-12-20',
      parentBotId: 'root-1',
      model: { provider: 'standin', id: 'alt-model' },
      about: 'Do work.',
    })

    const childWithoutParentName = renderBotAgentsMd({
      id: 'child-2',
      name: 'Fallback Worker',
      createdAt: Date.UTC(2026, 11, 20),
      about: 'Fallback.',
      parentBotId: 'root-1',
      maxSubBotDepth: 3,
    })
    expect(childWithoutParentName).not.toContain('create_bot')
    expect(childWithoutParentName).toContain('bot.turn.settled')
    expect(childWithoutParentName).toContain('team leader or top-level peers')
    expect(childWithoutParentName).toContain('respond_to_message')
    expect(childWithoutParentName).toContain('post_team_message')
    expect(childWithoutParentName).toContain('\n\nYou are a team member (sub-bot, leader id: root-1).')
  })
})

describe('Pure sub-bot parentage, depth cap, descendant access, and system-guard logic', () => {
  const tree = [
    { id: 'root-a', name: 'Root A', parentBotId: null },
    { id: 'root-b', name: 'Root B', parentBotId: null },
    { id: 'child-a1', name: 'Child A1', parentBotId: 'root-a' },
    { id: 'child-a2', name: 'Child A2', parentBotId: 'root-a' },
    { id: 'grand-a1', name: 'Grand A1', parentBotId: 'child-a1' },
    { id: 'child-b1', name: 'Child B1', parentBotId: 'root-b' },
  ]

  it('computes depths safely including corrupted parent cycles', () => {
    expect(DEFAULT_BOT_MAX_SUB_BOT_DEPTH).toBe(1)
    expect(getBotDepth('root-a', tree)).toBe(0)
    expect(getBotDepth('child-a1', tree)).toBe(1)
    expect(getBotDepth('grand-a1', tree)).toBe(2)
    expect(getBotDepth('missing', tree)).toBe(-1)

    const cyclic = [
      { id: 'x', parentBotId: 'y' },
      { id: 'y', parentBotId: 'x' },
    ]
    expect(getBotDepth('x', cyclic)).toBe(-1)
    expect(isDescendantBot('x', 'z', cyclic)).toBe(false)
  })

  it('enforces flat channel creation (owner-only; sub-bots cannot create sub-bots)', () => {
    expect(canCreateSubBot('root-a', tree)).toEqual({ allowed: true, callerDepth: 0, nextDepth: 1 })
    const subDenied = canCreateSubBot('child-a1', tree)
    expect(subDenied).toMatchObject({ allowed: false, code: 'depth_cap' })
    const grandDenied = canCreateSubBot('grand-a1', tree)
    expect(grandDenied).toMatchObject({ allowed: false, code: 'depth_cap' })
    expect(canCreateSubBot('missing', tree)).toMatchObject({ allowed: false, code: 'not_found' })
  })

  it('enforces owner-only stop and same-channel inspect access', () => {
    expect(isDescendantBot('root-a', 'child-a1', tree)).toBe(true)
    expect(isDescendantBot('root-a', 'grand-a1', tree)).toBe(true)
    expect(isDescendantBot('root-a', 'root-a', tree)).toBe(false)
    expect(isDescendantBot('root-a', 'child-b1', tree)).toBe(false)
    expect(isDescendantBot('child-a1', 'root-a', tree)).toBe(false)

    expect(listDescendantBots('root-a', tree).map((b) => b.id)).toEqual(['child-a1', 'child-a2'])
    expect(listDescendantBots('root-a', tree, { includeDescendants: true }).map((b) => ({ id: b.id, depth: b.depth }))).toEqual([
      { id: 'child-a1', depth: 1 },
      { id: 'child-a2', depth: 1 },
      { id: 'grand-a1', depth: 2 },
    ])

    expect(canBotManageDescendant('root-a', 'child-a1', tree, 'stop')).toEqual({ allowed: true })
    expect(canBotManageDescendant('root-a', 'child-a1', tree, 'inspect')).toEqual({ allowed: true })
    // Sub-bots may inspect same-channel members (owner and fellow sub-bots), but stop is owner-only.
    expect(canBotManageDescendant('child-a1', 'root-a', tree, 'inspect')).toEqual({ allowed: true })
    expect(canBotManageDescendant('child-a1', 'child-a2', tree, 'inspect')).toEqual({ allowed: true })
    expect(canBotManageDescendant('child-a1', 'child-b1', tree, 'inspect')).toMatchObject({ allowed: false, code: 'access_denied' })
    expect(canBotManageDescendant('root-a', 'root-a', tree, 'stop')).toMatchObject({ allowed: false, code: 'access_denied' })
    expect(canBotManageDescendant('root-a', 'root-b', tree, 'stop')).toMatchObject({ allowed: false, code: 'access_denied' })
    expect(canBotManageDescendant('root-a', 'child-b1', tree, 'stop')).toMatchObject({ allowed: false, code: 'access_denied' })
    expect(canBotManageDescendant('child-a1', 'child-a2', tree, 'stop')).toMatchObject({ allowed: false, code: 'access_denied' })
    expect(canBotManageDescendant('child-a1', 'root-a', tree, 'stop')).toMatchObject({ allowed: false, code: 'access_denied' })
  })

  it('allows symmetric messaging within the same flat channel while blocking cross-channel sub-bot access', () => {
    // Top-level peers, same-channel members, and sub-bot -> external top-level peers allowed.
    expect(canBotMessageTarget('root-a', 'root-b', tree)).toEqual({ allowed: true })
    expect(canBotMessageTarget('root-a', 'child-a1', tree)).toEqual({ allowed: true })
    expect(canBotMessageTarget('child-a1', 'root-a', tree)).toEqual({ allowed: true })
    expect(canBotMessageTarget('child-a1', 'child-a2', tree)).toEqual({ allowed: true })
    expect(canBotMessageTarget('child-a1', 'root-b', tree)).toEqual({ allowed: true })

    // Foreign sub-bot messaging denied.
    expect(canBotMessageTarget('root-a', 'child-b1', tree)).toMatchObject({ allowed: false, code: 'access_denied' })
    expect(canBotMessageTarget('child-a1', 'child-b1', tree)).toMatchObject({ allowed: false, code: 'access_denied' })

    // Direct message_bot permissions (#216):
    // - Top-level -> top-level peer: allowed
    // - Top-level -> own direct sub-bot: allowed
    // - Top-level -> another channel's sub-bot: rejected
    // - Sub-bot -> channel owner: allowed
    // - Sub-bot -> external top-level peer: allowed
    // - Sub-bot -> sibling or foreign sub-bot: rejected
    expect(canBotMessagePeer('root-a', 'root-b', tree)).toEqual({ allowed: true })
    expect(canBotMessagePeer('root-a', 'child-a1', tree)).toEqual({ allowed: true })
    expect(canBotMessagePeer('root-a', 'child-b1', tree)).toMatchObject({ allowed: false, code: 'access_denied' })
    expect(canBotMessagePeer('child-a1', 'root-a', tree)).toEqual({ allowed: true })
    expect(canBotMessagePeer('child-a1', 'root-b', tree)).toEqual({ allowed: true })
    expect(canBotMessagePeer('child-a1', 'child-a2', tree)).toMatchObject({ allowed: false, code: 'access_denied' })
    expect(canBotMessagePeer('child-a1', 'child-b1', tree)).toMatchObject({ allowed: false, code: 'access_denied' })

    // Team-only post_team_message permissions: same flat team ONLY; external top-level peers get message_bot hint.
    expect(canBotPostToTeamTarget('root-a', 'child-a1', tree)).toEqual({ allowed: true })
    expect(canBotPostToTeamTarget('child-a1', 'root-a', tree)).toEqual({ allowed: true })
    expect(canBotPostToTeamTarget('child-a1', 'child-a2', tree)).toEqual({ allowed: true })
    expect(canBotPostToTeamTarget('root-a', 'root-b', tree)).toMatchObject({ allowed: false, code: 'access_denied' })
    expect(canBotPostToTeamTarget('root-a', 'child-b1', tree)).toMatchObject({ allowed: false, code: 'access_denied' })
    const subPostToPeer = canBotPostToTeamTarget('child-a1', 'root-b', tree)
    expect(subPostToPeer).toMatchObject({ allowed: false, code: 'access_denied' })
    if (!subPostToPeer.allowed) expect(subPostToPeer.reason).toContain('Use message_bot')
  })

  it('applies depth cap, cycle detection, sender budget, target token budget, and system-inbound budgets to system-origin messages', () => {
    let clock = 10_000
    const guard = new BotCommunicationGuard({
      maxHops: 2,
      maxCallsPerHour: 2,
      maxTokensPerHour: 100,
      windowMs: 3_600_000,
      now: () => clock,
    })

    // Parent -> child (hop 1)
    const hop1 = guard.checkAndRecordCall({ senderBotId: 'parent', targetBotId: 'child', estimatedTokens: 20 })
    expect(hop1.allowed).toBe(true)
    if (!hop1.allowed) return

    // Child -> parent system notification (hop 2, allowed)
    const sysHop2 = guard.checkAndRecordCall({
      senderBotId: 'child',
      targetBotId: 'parent',
      activeChain: hop1.nextChain,
      estimatedTokens: 30,
      originKind: 'system',
    })
    expect(sysHop2.allowed).toBe(true)
    if (!sysHop2.allowed) return
    expect(sysHop2.nextChain.hops).toBe(2)

    // Exceeds depth cap (hop 3 refused).
    const sysHop3 = guard.checkAndRecordCall({
      senderBotId: 'parent',
      targetBotId: 'child',
      activeChain: sysHop2.nextChain,
      estimatedTokens: 10,
      originKind: 'system',
    })
    expect(sysHop3).toMatchObject({ allowed: false, code: 'depth_cap' })

    // Target token budget blocks fleet amplification onto a single parent.
    guard.recordTurnTokens('busy-parent', 90)
    const targetBlocked = guard.checkAndRecordCall({
      senderBotId: 'fresh-child',
      targetBotId: 'busy-parent',
      estimatedTokens: 20,
      originKind: 'system',
    })
    expect(targetBlocked).toMatchObject({ allowed: false, code: 'token_budget_exceeded' })
    expect(guard.getUsage('fresh-child').callsUsed).toBe(0)

    // Direct system-origin inbound messages share the same rolling hourly call/token budgets.
    expect(guard.checkAndRecordSystemInbound({ targetBotId: 'mon', estimatedTokens: 10 }).allowed).toBe(true)
    expect(guard.checkAndRecordSystemInbound({ targetBotId: 'mon', estimatedTokens: 10 }).allowed).toBe(true)
    expect(guard.checkAndRecordSystemInbound({ targetBotId: 'mon', estimatedTokens: 10 })).toMatchObject({
      allowed: false,
      code: 'call_budget_exceeded',
    })
    clock += 3_600_001
    expect(guard.checkAndRecordSystemInbound({ targetBotId: 'mon', estimatedTokens: 10 }).allowed).toBe(true)
  })

  it('parses optional create_bot model arguments, formats settle summaries, and renders persona sections', () => {
    expect(parseCreateBotModelArg(undefined)).toEqual({ ok: true, model: null })
    expect(parseCreateBotModelArg('standin/alt-model')).toEqual({
      ok: true,
      model: { provider: 'standin', id: 'alt-model' },
    })
    expect(parseCreateBotModelArg('standin::alt-model')).toEqual({
      ok: true,
      model: { provider: 'standin', id: 'alt-model' },
    })
    expect(parseCreateBotModelArg('alt-model')).toEqual({
      ok: true,
      model: { provider: '', id: 'alt-model' },
    })
    expect(parseCreateBotModelArg({ provider: 'standin', id: 'alt-model' })).toEqual({
      ok: true,
      model: { provider: 'standin', id: 'alt-model' },
    })
    expect(parseCreateBotModelArg({ provider: '', id: 'x' }).ok).toBe(false)

    const summary = formatSubBotSettleSummary({ childId: 'c1', childName: 'Helper', replyText: 'All checks passed.' })
    expect(summary).toContain('Sub-bot "Helper" (c1) finished its run.')
    expect(summary).toContain('All checks passed.')

    const wakeText = formatTeamSettleWakeText({
      teamId: 'p1',
      teamSeq: 7,
      childId: 'c1',
      childName: 'Helper',
      status: 'completed',
    })
    expect(wakeText).toContain('team p1')
    expect(wakeText).toContain('seq #7')
    expect(wakeText).toContain('read_team')

    const childAgentsMd = renderBotAgentsMd({
      id: 'c1',
      name: 'Helper',
      createdAt: Date.UTC(2026, 11, 20),
      about: '',
      parentBotId: 'p1',
      parentBotName: 'Lead',
    })
    expect(childAgentsMd).toContain('## Team & sub-bots')
    expect(childAgentsMd).toContain('bot.turn.settled')
    expect(childAgentsMd).toContain('team leader or top-level peers')
    expect(childAgentsMd).toContain('respond_to_message')
    expect(childAgentsMd).toContain('post_team_message')
    expect(childAgentsMd).not.toContain('create_bot')
    expect(childAgentsMd).not.toMatch(/approval required|approval-gated/i)
    expect(childAgentsMd).toContain('You are a team member (sub-bot) of team leader "Lead" (id: p1).')
    expect(childAgentsMd).not.toContain('Your child bots:')
    expect(childAgentsMd).not.toContain('Available peer bots:')

    const prompt = renderBotTurnInstructions({
      activeSystemOrigin: { source: 'team-settle', label: 'Team · Helper', hops: 2, maxHops: 5, teamId: 'p1', teamSeq: 7 },
    })
    expect(prompt).toContain('## Active turn: team settle wake')
    expect(prompt).toContain('read_team')
    expect(prompt).not.toContain('## Team & sub-bots')
    expect(prompt).not.toContain('You are a team member')
    expect(prompt).not.toContain('Active turn: replying to a bot-origin message')
  })

  it('resolves list_bots scopes (including team default, deprecated channel alias, and includeDescendants back-compat) and filters bots by scope', () => {
    expect(resolveListBotsScope({})).toEqual({ ok: true, scope: 'team' })
    expect(resolveListBotsScope({ scope: 'team' })).toEqual({ ok: true, scope: 'team' })
    expect(resolveListBotsScope({ scope: 'channel' })).toEqual({ ok: true, scope: 'team' })
    expect(resolveListBotsScope({ scope: 'children' })).toEqual({ ok: true, scope: 'children' })
    expect(resolveListBotsScope({ scope: 'descendants' })).toEqual({ ok: true, scope: 'descendants' })
    expect(resolveListBotsScope({ scope: 'peers' })).toEqual({ ok: true, scope: 'peers' })
    expect(resolveListBotsScope({ scope: 'all' })).toEqual({ ok: true, scope: 'all' })
    expect(resolveListBotsScope({ includeDescendants: true })).toEqual({ ok: true, scope: 'descendants' })
    expect(resolveListBotsScope({ scope: 'peers', includeDescendants: true })).toEqual({ ok: true, scope: 'peers' })
    expect(resolveListBotsScope({ scope: 'invalid' }).ok).toBe(false)

    expect(listBotsByScope('missing', tree, 'peers')).toMatchObject({ ok: false, code: 'not_found' })

    const flatTree = [
      { id: 'root-a', name: 'Root A', parentBotId: null },
      { id: 'root-b', name: 'Root B', parentBotId: null },
      { id: 'child-a1', name: 'Child A1', parentBotId: 'root-a' },
      { id: 'child-a2', name: 'Child A2', parentBotId: 'root-a' },
      { id: 'child-b1', name: 'Child B1', parentBotId: 'root-b' },
    ]

    const rootChildren = listBotsByScope('root-a', flatTree, 'children')
    expect(rootChildren.ok && rootChildren.callerIsSubBot).toBe(false)
    expect(rootChildren.ok && rootChildren.bots.map((b) => b.id)).toEqual(['child-a1', 'child-a2'])

    const rootTeam = listBotsByScope('root-a', flatTree, 'team')
    expect(rootTeam.ok && rootTeam.bots.map((b) => b.id)).toEqual(['child-a1', 'child-a2'])

    const rootPeers = listBotsByScope('root-a', flatTree, 'peers')
    expect(rootPeers.ok && rootPeers.bots.map((b) => ({ id: b.id, depth: b.depth }))).toEqual([
      { id: 'root-b', depth: 0 },
    ])

    const rootAll = listBotsByScope('root-a', flatTree, 'all')
    expect(rootAll.ok && rootAll.bots.map((b) => b.id)).toEqual(['root-b', 'child-a1', 'child-a2'])

    // Sub-bots see all top-level bots in `peers` (team leader + external top-level peers),
    // and same-team members + external top-level peers in `all` (never foreign sub-bots).
    const subPeers = listBotsByScope('child-a1', flatTree, 'peers')
    expect(subPeers.ok && subPeers.callerIsSubBot).toBe(true)
    expect(subPeers.ok && subPeers.callerParentBotId).toBe('root-a')
    expect(subPeers.ok && subPeers.bots.map((b) => b.id)).toEqual(['root-a', 'root-b'])

    const subAll = listBotsByScope('child-a1', flatTree, 'all')
    expect(subAll.ok && subAll.bots.map((b) => b.id)).toEqual(['root-a', 'root-b', 'child-a2'])

    expect(toolSummary('list_bots', {})).toBe('team')
    expect(toolSummary('list_bots', { scope: 'team' })).toBe('team')
    expect(toolSummary('list_bots', { scope: 'channel' })).toBe('team')
    expect(toolSummary('list_bots', { scope: 'peers' })).toBe('peers')
    expect(toolSummary('list_bots', { scope: 'all' })).toBe('all')
    expect(toolSummary('list_bots', { scope: 'descendants' })).toBe('all descendants')
    expect(toolSummary('list_bots', { includeDescendants: true })).toBe('all descendants')
    expect(toolSummary('list_bots', { scope: 'peers', section: 'Support' })).toBe('peers · section: Support')
    expect(toolSummary('list_bots', { scope: 'peers', search: '  billing   desk ' })).toBe('peers · "billing desk"')
    expect(toolSummary('list_bots', { scope: 'all', section: 'Support', search: 'billing' })).toBe(
      'all · section: Support · "billing"',
    )
    expect(toolSummary('list_bots', { scope: 'peers', search: '   ', section: '' })).toBe('peers')
  })

  it('resolves effective sections, parent metadata, bounded about previews, and list_bots filters purely', () => {
    const groups = [
      { id: 'grp-support', name: 'Support' },
      { id: 'grp-eng', name: 'Engineering' },
    ]
    const groupsById = new Map(groups.map((g) => [g.id, g]))
    const bots = [
      { id: 'bot-lead', name: 'Lead Bot', parentBotId: null, groupId: 'grp-eng', about: 'Leads engineering.' },
      { id: 'bot-sub', name: 'Lead Worker', parentBotId: 'bot-lead', groupId: null, about: 'Handles CI logs.' },
      {
        id: 'bot-support',
        name: 'Support Desk',
        parentBotId: null,
        groupId: 'grp-support',
        about: `${'x'.repeat(510)} TAIL_NEEDLE_BEYOND_500`,
      },
      { id: 'bot-stale-group', name: 'Stale Group Bot', parentBotId: null, groupId: 'grp-deleted', about: 'Old group.' },
      { id: 'bot-ungrouped', name: 'Solo Helper', parentBotId: null, groupId: null, about: 'a'.repeat(500) },
      { id: 'bot-orphan', name: 'Orphan Worker', parentBotId: 'bot-deleted-parent', groupId: null, about: 'Orphaned.' },
      { id: 'bot-other-sub', name: 'Support Sub', parentBotId: 'bot-support', groupId: null, about: 'Foreign sub-bot.' },
    ]
    const botsById = new Map(bots.map((b) => [b.id, b]))

    // Effective section resolution (custom, inherited, deleted fallback, ungrouped, missing ancestor).
    expect(resolveEffectiveBotSection(bots[0], botsById, groupsById)).toEqual({
      section: 'Engineering',
      sectionId: 'grp-eng',
    })
    expect(resolveEffectiveBotSection(bots[1], botsById, groupsById)).toEqual({
      section: 'Engineering',
      sectionId: 'grp-eng',
    })
    expect(resolveEffectiveBotSection(bots[3], botsById, groupsById)).toEqual({
      section: BOT_UNGROUPED_SECTION_NAME,
      sectionId: null,
    })
    expect(resolveEffectiveBotSection(bots[4], botsById, groupsById)).toEqual({
      section: BOT_UNGROUPED_SECTION_NAME,
      sectionId: null,
    })
    expect(resolveEffectiveBotSection(bots[5], botsById, groupsById)).toEqual({
      section: BOT_UNGROUPED_SECTION_NAME,
      sectionId: null,
    })

    // Parent metadata & botKind resolution (top-level, live sub-bot parent, missing parent fallback).
    expect(resolveBotParentMetadata(bots[0], botsById)).toEqual({
      botKind: 'top-level',
      parentBotId: null,
      parentBotName: null,
    })
    expect(resolveBotParentMetadata(bots[1], botsById)).toEqual({
      botKind: 'sub-bot',
      parentBotId: 'bot-lead',
      parentBotName: 'Lead Bot',
    })
    expect(resolveBotParentMetadata(bots[5], botsById)).toEqual({
      botKind: 'sub-bot',
      parentBotId: 'bot-deleted-parent',
      parentBotName: null,
    })

    // About preview boundary (0, exact 500, 501, CRLF & control-char sanitization).
    expect(formatBotAboutPreview('')).toEqual({ about: '', aboutTruncated: false })
    expect(formatBotAboutPreview('   \r\n\t  ')).toEqual({ about: '', aboutTruncated: false })
    expect(formatBotAboutPreview('a'.repeat(LIST_BOTS_ABOUT_PREVIEW_MAX_CHARS))).toEqual({
      about: 'a'.repeat(500),
      aboutTruncated: false,
    })
    const truncated = formatBotAboutPreview('a'.repeat(LIST_BOTS_ABOUT_PREVIEW_MAX_CHARS + 1))
    expect(truncated.aboutTruncated).toBe(true)
    expect(truncated.about.length).toBeLessThanOrEqual(LIST_BOTS_ABOUT_PREVIEW_MAX_CHARS)
    expect(truncated.about.endsWith('…')).toBe(true)
    expect(formatBotAboutPreview('Line 1\r\nLine 2\x00\x07')).toEqual({
      about: 'Line 1\nLine 2',
      aboutTruncated: false,
    })

    // Filter validation and normalization.
    expect(resolveListBotsFilters({})).toEqual({ ok: true, filters: { searchTerms: [] } })
    expect(resolveListBotsFilters({ search: '   ', section: '\t\n' })).toEqual({
      ok: true,
      filters: { searchTerms: [] },
    })
    expect(resolveListBotsFilters({ search: '  Support   BOT-1 ', section: '  Support  ' })).toEqual({
      ok: true,
      filters: { search: 'Support BOT-1', searchTerms: ['support', 'bot-1'], section: 'Support' },
    })
    expect(resolveListBotsFilters({ search: 42 }).ok).toBe(false)
    expect(resolveListBotsFilters({ section: true }).ok).toBe(false)
    expect(resolveListBotsFilters({ search: ['a'] }).ok).toBe(false)
    expect(resolveListBotsFilters({ section: {} }).ok).toBe(false)

    // Section & multi-term search matchers.
    expect(matchesBotSectionFilter({ section: 'Support', sectionId: 'grp-support' }, 'support')).toBe(true)
    expect(matchesBotSectionFilter({ section: 'Support', sectionId: 'grp-support' }, 'GRP-SUPPORT')).toBe(true)
    expect(matchesBotSectionFilter({ section: 'Support', sectionId: 'grp-support' }, 'Supp')).toBe(false)
    expect(matchesBotSectionFilter({ section: 'Ungrouped', sectionId: null }, 'ungrouped')).toBe(true)
    expect(matchesBotSearchTerms(bots[2], ['support', 'tail_needle_beyond_500', 'bot-support'])).toBe(true)
    // Does not match parent name when absent from child name/about/ID.
    expect(matchesBotSearchTerms(bots[6], ['desk'])).toBe(false)

    // Combined queryBotsForList: preserves visibility boundaries, order, full-about search, and metadata.
    const foundSupport = queryBotsForList({
      callerBotId: 'bot-lead',
      bots,
      groups,
      scope: 'peers',
      section: 'support',
      search: 'TAIL_NEEDLE_BEYOND_500',
    })
    expect(foundSupport.ok).toBe(true)
    if (foundSupport.ok) {
      expect(foundSupport.bots.map((b) => b.id)).toEqual(['bot-support'])
      expect(foundSupport.bots[0]).toMatchObject({
        botKind: 'top-level',
        parentBotId: null,
        parentBotName: null,
        section: 'Support',
        sectionId: 'grp-support',
        aboutTruncated: true,
      })
      expect(foundSupport.bots[0].aboutPreview.length).toBeLessThanOrEqual(500)
    }

    // Foreign sub-bot in Support section is never visible to top-level peer even when search/section match.
    const allInSupport = queryBotsForList({
      callerBotId: 'bot-lead',
      bots,
      groups,
      scope: 'all',
      section: 'Support',
    })
    expect(allInSupport.ok).toBe(true)
    if (allInSupport.ok) {
      expect(allInSupport.bots.map((b) => b.id)).toEqual(['bot-support'])
    }

    // Sub-bot calling peers with Support section sees external top-level Support bot, NEVER foreign sub-bot!
    const subCrossChannel = queryBotsForList({
      callerBotId: 'bot-sub',
      bots,
      groups,
      scope: 'peers',
      section: 'Support',
    })
    expect(subCrossChannel.ok).toBe(true)
    if (subCrossChannel.ok) {
      expect(subCrossChannel.bots.map((b) => b.id)).toEqual(['bot-support'])
      expect(subCrossChannel.bots[0].relationship).toBe('peer')
    }

    // Deleted/unknown group matches Ungrouped and preserves original list order.
    const ungroupedPeers = queryBotsForList({
      callerBotId: 'bot-lead',
      bots,
      groups,
      scope: 'peers',
      section: 'Ungrouped',
    })
    expect(ungroupedPeers.ok).toBe(true)
    if (ungroupedPeers.ok) {
      expect(ungroupedPeers.bots.map((b) => b.id)).toEqual(['bot-stale-group', 'bot-ungrouped'])
    }
  })
})

describe('Sub-bots manager integration: create_bot, monitoring, stop_bot, notify-on-settle, and guardrails', () => {
  it('registers create_bot, stop_bot, and list_bots with expected metadata and policies', () => {
    const registry = new BotToolRegistry()
    registerSubBotTools(registry, {
      createSubBot: async () => ({ ok: false, code: 'error', reason: 'unused' }),
      getBotStatus: async () => ({ ok: false, code: 'not_found', reason: 'unused' }),
      listBots: async () => ({ ok: true, bots: [] }),
      stopSubBot: async () => ({ ok: false, code: 'not_found', reason: 'unused' }),
    })

    const listEntry = registry.get('list_bots')
    expect(listEntry?.category).toBe('agent-management')
    expect(listEntry?.approval).toBe('none')
    expect(listEntry?.readOnlySafe).toBe(true)
    if (listEntry?.kind === 'custom') {
      expect(listEntry.tool.label).toBe('List bots')
      expect(listEntry.tool.description).toMatch(/peers/i)
      expect(listEntry.tool.promptSnippet ?? '').toMatch(/peer/i)
      expect(listEntry.tool.summarize?.({})).toBe('team')
      expect(listEntry.tool.summarize?.({ scope: 'team' })).toBe('team')
      expect(listEntry.tool.summarize?.({ scope: 'channel' })).toBe('team')
      expect(listEntry.tool.summarize?.({ scope: 'peers' })).toBe('peers')
      expect(listEntry.tool.summarize?.({ scope: 'all' })).toBe('all')
      expect(listEntry.tool.summarize?.({ scope: 'descendants' })).toBe('all descendants')
      expect(listEntry.tool.summarize?.({ includeDescendants: true })).toBe('all descendants')
    }

    for (const name of ['create_bot', 'stop_bot']) {
      const entry = registry.get(name)
      expect(entry?.category).toBe('agent-management')
      expect(entry?.approval).toBe('none')
      expect(entry?.mutating).toBe(true)
      expect(entry?.readOnlySafe).toBe(false)
      if (entry?.kind === 'custom') {
        expect(entry.tool.description).not.toMatch(/requires.*approval|approval required/i)
        expect(entry.tool.promptSnippet ?? '').not.toMatch(/requires.*approval|approval required/i)
      }
      expect(registry.evaluatePolicy(name, {}, { botId: 'root' })).toMatchObject({
        decision: 'allow',
        category: 'agent-management',
        effectiveApproval: 'none',
        mutating: true,
      })
    }
  })

  it('runs create_bot without prompting for root owners and rejects sub-bot callers server-side', async () => {
    const dataDir = await makeTempDir()
    const events: Array<AppEvents['bots:event']> = []
    const settledWaiters: Array<() => void> = []
    const waitSettled = () => new Promise<void>((resolve) => settledWaiters.push(resolve))

    const toolResults: Record<string, FakeToolResult> = {}
    let childId = ''

    let workerTemplateId = ''
    const fake = createFakeBotBackend({
      onPrompt: async ({ sessionId, message, emit, callTool }) => {
        if (message.includes('CREATE_CHILD')) {
          const res = await callTool('create_bot', {
            template: workerTemplateId,
            name: 'Child Worker',
            about: 'Run focused tasks.',
          })
          toolResults[message] = res
          const bot = (res.details as { bot?: { id: string } } | undefined)?.bot
          if (bot?.id) childId = bot.id
        } else if (message.includes('CREATE_GRANDCHILD')) {
          toolResults.CREATE_GRANDCHILD = await callTool('create_bot', {
            template: workerTemplateId,
            name: 'Grandchild Worker',
            about: 'Should be blocked in flat channels.',
          })
        } else if (message.includes('LIST_READONLY')) {
          toolResults.LIST_READONLY = await callTool('list_bots', {})
        }
        emit({ type: 'text', delta: `Done on ${sessionId}` })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })

    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      emitEvent: (event, payload) => {
        if (event === 'bots:event') {
          const ev = payload as AppEvents['bots:event']
          events.push(ev)
          if (ev.event.type === 'settled') {
            for (const done of settledWaiters.splice(0)) done()
          }
        }
      },
    })
    closeables.push(() => manager.shutdown())

    const root = await manager.api.create({ name: 'Root Lead', about: 'Delegate work.' })
    const workerTpl = await manager.botTemplates.api.create({
      name: 'Alt Worker Template',
      about: 'Focused worker sub-bot',
      backend: 'pi',
      model: { provider: 'standin', id: 'alt-model' },
    })
    workerTemplateId = workerTpl.id
    await manager.botTemplates.api.setBotOverrides(root.id, [{ templateId: workerTpl.id, mode: 'include' }])

    // 1. In full access mode, create_bot runs without prompting and creates DB row, home folder, AGENTS.md, and activity audit.
    const allowWait = waitSettled()
    await manager.api.prompt(root.id, 'CREATE_CHILD_ALLOW')
    await allowWait
    expect(events.filter((e) => e.event.type === 'approval')).toHaveLength(0)
    expect(childId).toMatch(/^[a-z]+-[a-z]+$/)
    expect(childId.startsWith('bot-')).toBe(false)
    const childAgentsPath = path.join(dataDir, 'bots', childId, 'AGENTS.md')
    expect(existsSync(childAgentsPath)).toBe(true)
    expect(parseBotAgentsMd(await fs.readFile(childAgentsPath, 'utf8'))).toMatchObject({
      id: childId,
      name: 'Child Worker',
      parentBotId: root.id,
      about: 'Run focused tasks.',
      model: { provider: 'standin', id: 'alt-model' },
    })
    expect(activityLog('bot', root.id).some((entry) => entry.label.includes('Create sub-bot') && entry.ok)).toBe(true)

    // 2. Sub-bots MUST NOT create child sub-bots (blocked server-side with clear error).
    await manager.api.prompt(childId, 'CREATE_GRANDCHILD')
    await waitFor(() => toolResults.CREATE_GRANDCHILD, (res) => Boolean(res))
    expect(toolResults.CREATE_GRANDCHILD.isError).toBe(true)
    expect(toolResults.CREATE_GRANDCHILD.text).toMatch(/team members cannot create|sub-bots cannot create/i)
    expect(events.filter((e) => e.event.type === 'approval')).toHaveLength(0)

    // 3. list_bots works without prompting.
    await manager.api.prompt(root.id, 'LIST_READONLY')
    await waitFor(() => toolResults.LIST_READONLY, (res) => Boolean(res))
    expect(events.filter((e) => e.event.type === 'approval')).toHaveLength(0)
    expect(toolResults.LIST_READONLY.isError).toBe(false)
    expect(toolResults.LIST_READONLY.text).toContain('Child Worker')
  })

  it('monitors running/idle state via bot_status and list_bots, runs stop_bot without prompting, and blocks non-descendants', async () => {
    const dataDir = await makeTempDir()
    const events: Array<AppEvents['bots:event']> = []

    let releaseChild!: () => void
    const childGate = new Promise<void>((resolve) => {
      releaseChild = resolve
    })
    let childStarted!: () => void
    const childRunning = new Promise<void>((resolve) => {
      childStarted = resolve
    })

    let childId = ''
    let otherChildId = ''
    const results: Record<string, FakeToolResult> = {}

    const fake = createFakeBotBackend({
      onPrompt: async ({ sessionId, message, emit, callTool, aborted }) => {
        if (sessionId === childId && message.includes('LONG_TASK')) {
          childStarted()
          await childGate
          if (!aborted()) {
            emit({ type: 'text', delta: 'Finished naturally.' })
            emit({ type: 'message_end' })
            emit({ type: 'settled', aborted: false })
          }
          return
        }
        if (message.includes('INSPECT_AND_STOP')) {
          results.statusRunning = await callTool('bot_status', { botId: childId })
          results.listRunning = await callTool('list_bots', {})
          results.stopAllowed = await callTool('stop_bot', { botId: childId })
          results.statusAfterStop = await callTool('bot_status', { botId: childId })
          results.stopIdle = await callTool('stop_bot', { botId: childId })
          results.stopOther = await callTool('stop_bot', { botId: otherChildId })
          results.statusOther = await callTool('bot_status', { botId: otherChildId })
        }
        emit({ type: 'text', delta: 'OK' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
      onAbort: (sessionId) => {
        if (sessionId === childId) releaseChild()
      },
    })

    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      emitEvent: (event, payload) => {
        if (event === 'bots:event') events.push(payload as AppEvents['bots:event'])
      },
    })
    closeables.push(() => manager.shutdown())

    const parentA = await manager.api.create({ name: 'Parent A', about: '' })
    const parentB = await manager.api.create({ name: 'Parent B', about: '' })
    const childA = await manager.api.create({ name: 'Child A', about: '', parentBotId: parentA.id })
    const childB = await manager.api.create({ name: 'Child B', about: '', parentBotId: parentB.id })
    childId = childA.id
    otherChildId = childB.id

    // Start live child run.
    await manager.api.prompt(childA.id, 'LONG_TASK')
    await childRunning

    // Parent A inspects, stops live child, tries stopping idle, and tries stopping/inspecting Parent B's child — all without prompts.
    await manager.api.prompt(parentA.id, 'INSPECT_AND_STOP')
    await waitFor(() => results.statusOther, (val) => Boolean(val))

    expect(events.filter((e) => e.event.type === 'approval')).toHaveLength(0)
    expect(results.statusRunning.text).toContain('State: running')
    expect(results.listRunning.text).toContain('running')
    expect(results.stopAllowed.text).toContain('Stopped live run')
    expect(results.statusAfterStop.text).toContain('State: idle')
    expect(results.stopIdle.text).toContain('already idle')
    expect(results.stopOther.blocked).toBe(true)
    expect(results.stopOther.text).toMatch(/not found|not visible/i)
    expect(results.stopOther.text).not.toContain('Child B')
    expect(results.statusOther.blocked).toBe(true)

    // Aborted child run must NOT append bot.turn.settled or emit a channel settle wake.
    await new Promise((resolve) => setTimeout(resolve, 60))
    const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    closeables.push(() => db.close())
    expect(db.listMessages(parentA.id).some((m) => m.role === 'system')).toBe(false)
    expect(db.listTeamEventsPage(parentA.id).events.some((e) => e.type === 'bot.turn.settled')).toBe(false)
  })

  it('appends canonical bot.turn.settled and emits durable team-settle leader wake on child settle while enforcing guards', async () => {
    const dataDir = await makeTempDir()
    const parentSystemMessages: string[] = []
    let ownerReadResult: FakeToolResult | null = null
    let leadId = ''
    let childId = ''

    const fake = createFakeBotBackend({
      onPrompt: async ({ sessionId, message, emit, callTool }) => {
        if (sessionId === leadId && message.includes('DISPATCH')) {
          await callTool('post_team_message', { text: `@${childId} Run smoke audit.` })
          emit({ type: 'text', delta: 'Delegated to child.' })
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
          return
        }
        if (sessionId === childId) {
          await callTool('respond_to_team_message', { noResponse: true })
          emit({ type: 'text', delta: 'PRIVATE_ASSISTANT_NOTE: do not leak into bot.turn.settled.' })
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
          return
        }
        if (sessionId === leadId && message.includes('Call read_team')) {
          expect(message).toContain('<turn-instructions>')
          expect(message).toContain('Active turn: team settle wake')
          parentSystemMessages.push(message)
          ownerReadResult = await callTool('read_team', {})
          emit({ type: 'text', delta: 'Noted child completion.' })
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
        }
      },
    })

    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      communicationGuard: { maxHops: 5, maxCallsPerHour: 10, maxTokensPerHour: 10_000 },
      emitEvent: () => undefined,
    })
    closeables.push(() => manager.shutdown())

    const lead = await manager.api.create({ name: 'Lead', about: '' })
    const worker = await manager.api.create({ name: 'Worker', about: '', parentBotId: lead.id })
    leadId = lead.id
    childId = worker.id

    await manager.api.prompt(lead.id, 'DISPATCH')
    await waitFor(() => Boolean(ownerReadResult && parentSystemMessages.length >= 1), (done) => done)

    expect(parentSystemMessages[0]).toContain('System message (Team · Worker)')
    expect(parentSystemMessages[0]).toContain('read_team')
    // Private final assistant text must NEVER leak into the wake message or bot.turn.settled.
    expect(parentSystemMessages[0]).not.toContain('PRIVATE_ASSISTANT_NOTE')
    expect(ownerReadResult!.text).not.toContain('PRIVATE_ASSISTANT_NOTE')
    expect(ownerReadResult!.text).toContain('Closed team turn with noResponse')

    const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    closeables.push(() => db.close())
    expect(db.listMessages(lead.id).some((m) => m.payload.includes('sub-bot-settle'))).toBe(false)
    const sysRow = db.listMessages(lead.id).find((m) => m.role === 'system' && m.payload.includes('team-settle'))
    expect(sysRow).toBeDefined()
    expect(sysRow!.payload).not.toContain('PRIVATE_ASSISTANT_NOTE')
    const payload = JSON.parse(sysRow!.payload) as {
      origin?: { kind: string; source?: string; label?: string; teamId?: string; teamSeq?: number }
      chain?: { hops: number; path: string[] }
    }
    expect(payload.origin).toMatchObject({
      kind: 'system',
      source: 'team-settle',
      label: 'Team · Worker',
      teamId: lead.id,
    })
    expect(typeof payload.origin?.teamSeq).toBe('number')
    expect(payload.chain?.hops).toBe(2)
    expect(payload.chain?.path).toEqual([lead.id, worker.id, lead.id])

    // Direct system-origin prompt respects hourly call budget too.
    const budgetDir = await makeTempDir('opengit-sys-budget-')
    const budgetFake = createFakeBotBackend({})
    const budgetManager = createBotsApi({
      backend: budgetFake.backend,
      dataDir: () => budgetDir,
      communicationGuard: { maxCallsPerHour: 1, maxTokensPerHour: 10_000 },
      emitEvent: () => undefined,
    })
    closeables.push(() => budgetManager.shutdown())
    const target = await budgetManager.api.create({ name: 'Monitor Target', about: '' })
    await budgetManager.api.prompt(target.id, 'Alert 1', { origin: { kind: 'system', label: 'Monitor' } })
    await expect(
      budgetManager.api.prompt(target.id, 'Alert 2', { origin: { kind: 'system', label: 'Monitor' } }),
    ).rejects.toThrow(/budget/i)
  })

  it('supports list_bots scopes without injecting peer or child lists into persona prompts', async () => {
    const dataDir = await makeTempDir()
    const capturedPrompts: Record<string, string> = {}
    const results: Record<string, FakeToolResult> = {}

    const fake = createFakeBotBackend({
      onPrompt: async ({ sessionId, message, emit, callTool }) => {
        if (!(sessionId in capturedPrompts)) {
          capturedPrompts[sessionId] = message
        }
        if (message.includes('RUN_SCOPES_ROOT')) {
          results.children = await callTool('list_bots', {})
          results.descendants = await callTool('list_bots', { scope: 'descendants' })
          results.legacyDescendants = await callTool('list_bots', { includeDescendants: true })
          results.peers = await callTool('list_bots', { scope: 'peers' })
          results.all = await callTool('list_bots', { scope: 'all' })
          results.invalid = await callTool('list_bots', { scope: 'bogus' })
        } else if (message.includes('RUN_SCOPES_SUB')) {
          results.subPeers = await callTool('list_bots', { scope: 'peers' })
          results.subAll = await callTool('list_bots', { scope: 'all' })
        } else if (message.includes('RUN_SCOPES_SOLO')) {
          results.soloPeers = await callTool('list_bots', { scope: 'peers' })
        }
        emit({ type: 'text', delta: 'OK' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })

    const soloDir = await makeTempDir('opengit-solo-peers-')
    const events: Array<AppEvents['bots:event']> = []
    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      emitEvent: (event, payload) => {
        if (event === 'bots:event') events.push(payload as AppEvents['bots:event'])
      },
    })
    const soloManager = createBotsApi({
      backend: fake.backend,
      dataDir: () => soloDir,
      emitEvent: () => undefined,
    })
    closeables.push(() => manager.shutdown())
    closeables.push(() => soloManager.shutdown())

    const rootA = await manager.api.create({ name: 'Alpha Lead', about: '' })
    const peerB = await manager.api.create({ name: 'Beta Peer', about: '' })
    const childA = await manager.api.create({ name: 'Alpha Child', about: '', parentBotId: rootA.id })
    const childA2 = await manager.api.create({ name: 'Alpha Sibling', about: '', parentBotId: rootA.id })
    const otherChild = await manager.api.create({ name: 'Beta Child', about: '', parentBotId: peerB.id })

    // Give peerB a last message and unread count so snapshot fields are verified.
    await manager.api.prompt(peerB.id, 'Hello Beta')
    await waitFor(() => peerB.id in capturedPrompts, (val) => val)

    await manager.api.prompt(rootA.id, 'RUN_SCOPES_ROOT')
    await waitFor(() => results.invalid, (val) => Boolean(val))

    await manager.api.prompt(childA.id, 'RUN_SCOPES_SUB')
    await waitFor(() => results.subAll, (val) => Boolean(val))

    const solo = await soloManager.api.create({ name: 'Solo Bot', about: '' })
    await soloManager.api.prompt(solo.id, 'RUN_SCOPES_SOLO')
    await waitFor(() => results.soloPeers, (val) => Boolean(val))

    // Zero approval prompts.
    expect(events.filter((e) => e.event.type === 'approval')).toHaveLength(0)

    // Normal user turns carry no <turn-instructions> wrapper and no dynamic peer/child lists; AGENTS.md keeps sub-bot parent note and omits dynamic bot lists or duplicated list_bots bullets.
    expect(capturedPrompts[rootA.id]).toBe('[Message from the user:]\n\nRUN_SCOPES_ROOT')
    expect(capturedPrompts[childA.id]).toBe('[Message from the user:]\n\nRUN_SCOPES_SUB')
    const rootAgentsMd = await fs.readFile(path.join(dataDir, 'bots', rootA.id, 'AGENTS.md'), 'utf8')
    const childAgentsMd = await fs.readFile(path.join(dataDir, 'bots', childA.id, 'AGENTS.md'), 'utf8')
    expect(rootAgentsMd).toContain('## Team & sub-bots')
    expect(rootAgentsMd).not.toContain('list_bots')
    expect(rootAgentsMd).not.toContain('Available peer bots:')
    expect(rootAgentsMd).not.toContain('Your child bots:')
    expect(rootAgentsMd).not.toContain(peerB.id)
    expect(rootAgentsMd).not.toContain(childA.id)
    expect(childAgentsMd).toContain(`You are a team member (sub-bot) of team leader "Alpha Lead" (id: ${rootA.id}).`)
    expect(childAgentsMd).not.toContain('Available peer bots:')
    expect(childAgentsMd).not.toContain('Your child bots:')
    expect(childAgentsMd).not.toContain(childA2.id)

    // Top-level scopes.
    expect(results.children.isError).toBe(false)
    expect(results.children.text).toContain('Alpha Child')
    expect(results.children.text).toContain('Alpha Sibling')
    expect(results.children.text).not.toContain('Beta Peer')

    expect(results.descendants.text).toContain('Alpha Child')
    expect(results.descendants.text).toContain('Alpha Sibling')
    expect(results.descendants.text).not.toContain('Beta Peer')
    expect(results.legacyDescendants.text).toContain('Alpha Sibling')

    expect(results.peers.isError).toBe(false)
    expect(results.peers.text).toContain(`Beta Peer (@beta-peer / @${peerB.id})`)
    expect(results.peers.text).toContain('peer')
    expect(results.peers.text).toContain('unread:')
    expect(results.peers.text).toMatch(/idle|running/)
    expect(results.peers.text).not.toContain('Alpha Lead')
    expect(results.peers.text).not.toContain('Beta Child')
    expect(results.peers.text).not.toContain('Alpha Child')
    const peerDetails = results.peers.details as { scope: string; count: number; bots: Array<Record<string, unknown>> }
    expect(peerDetails.scope).toBe('peers')
    expect(peerDetails.count).toBe(1)
    expect(peerDetails.bots[0]).toMatchObject({
      id: peerB.id,
      name: 'Beta Peer',
      botKind: 'top-level',
      parentBotId: null,
      parentBotName: null,
      depth: 0,
      section: 'Ungrouped',
      sectionId: null,
      about: '',
      aboutTruncated: false,
      waitingApproval: false,
    })

    expect(results.all.isError).toBe(false)
    expect(results.all.text).toContain('Beta Peer')
    expect(results.all.text).toContain('Alpha Child')
    expect(results.all.text).toContain('Alpha Sibling')
    expect(results.all.text).not.toContain(otherChild.id)

    expect(results.invalid.isError).toBe(true)
    expect(results.invalid.text).toMatch(/Invalid scope/i)

    // Sub-bot scopes: `peers` lists all top-level bots (channel owner + external top-level peers);
    // `all` lists all other visible bots (same-channel members + external top-level peers); never foreign sub-bots!
    expect(results.subPeers.isError).toBe(false)
    expect(results.subPeers.text).toContain('Found 2 peer bots:')
    expect(results.subPeers.text).toContain('Alpha Lead')
    expect(results.subPeers.text).toContain('top-level, team leader')
    expect(results.subPeers.text).toContain('Beta Peer')
    expect(results.subPeers.text).toContain('top-level, peer')
    expect(results.subPeers.text).not.toContain('Alpha Sibling')
    expect(results.subPeers.text).not.toContain('Beta Child')

    expect(results.subAll.isError).toBe(false)
    expect(results.subAll.text).toContain('Alpha Lead')
    expect(results.subAll.text).toContain('Alpha Sibling')
    expect(results.subAll.text).toContain('Beta Peer')
    expect(results.subAll.text).not.toContain('Beta Child')

    // Solo top-level bot calling peers returns explanatory empty result.
    expect(results.soloPeers.isError).toBe(false)
    expect(results.soloPeers.text).toBe('No peer bots found.')
    expect(results.soloPeers.details).toEqual({ scope: 'peers', count: 0, bots: [] })
  })

  it('exposes template and about parameters in create_bot schema, validates types, and rejects unknown/override keys', async () => {
    const received: Array<{ callerBotId: string; template: string; name: string; about: string }> = []
    const tools = createSubBotTools({
      createSubBot: async (input) => {
        received.push({
          callerBotId: input.callerBotId,
          template: input.template,
          name: input.name,
          about: input.about,
        })
        return {
          ok: true,
          bot: {
            id: 'bot-0011223344',
            name: input.name,
            parentBotId: input.callerBotId,
            depth: 1,
            homeDir: '/tmp/bots/bot-0011223344',
            model: null,
          },
        }
      },
      getBotStatus: async () => ({ ok: false, code: 'not_found', reason: 'not found' }),
      listBots: async () => ({ ok: true, scope: 'children', callerIsSubBot: false, bots: [] }),
      stopSubBot: async () => ({ ok: false, code: 'not_found', reason: 'not found' }),
    })
    const createTool = tools.find((tool) => tool.name === 'create_bot')!
    const schema = createTool.parameters as { properties: Record<string, unknown>; required: string[] }
    expect(schema.properties).toHaveProperty('template')
    expect(schema.properties).toHaveProperty('about')
    expect(schema.properties).not.toHaveProperty('profile')
    expect(schema.properties).not.toHaveProperty('model')
    expect(schema.required).toEqual(['template', 'name', 'about'])
    expect(createTool.scope).toBe('bot')
    expect(createTool.workflowEligible).toBe(false)

    const ctx = {
      botId: 'root-bot',
      profileIdentity: defaultBotProfileIdentity(),
      emit: () => undefined,
    }
    const okRes = await createTool.handler(ctx, { template: 'bot-tpl-1', name: 'Helper', about: 'Focused helper.' })
    expect(okRes.isError).toBeFalsy()
    expect(received[0]).toEqual({
      callerBotId: 'root-bot',
      template: 'bot-tpl-1',
      name: 'Helper',
      about: 'Focused helper.',
    })

    const legacyRes = await createTool.handler(ctx, {
      template: 'bot-tpl-1',
      name: 'LegacyCaller',
      about: 'Role',
      profile: 'Should be rejected',
    })
    expect(legacyRes.isError).toBe(true)

    const overrideRes = await createTool.handler(ctx, {
      template: 'bot-tpl-1',
      name: 'OverrideCaller',
      about: 'Role',
      model: 'standin/foo',
    })
    expect(overrideRes.isError).toBe(true)
    expect((overrideRes.details as { code?: string })?.code).toBe('invalid_input')

    const invalidTypeRes = await createTool.handler(ctx, { template: 'bot-tpl-1', name: 'BadAbout', about: 42 })
    expect(invalidTypeRes.isError).toBe(true)
    expect(invalidTypeRes.text).toMatch(/about/i)
  })

  it('supports list_bots search/section filters, rich metadata, live renames, privacy isolation, and Support peer discovery -> message_bot', async () => {
    const dataDir = await makeTempDir('opengit-bot-discovery-')
    const results: Record<string, FakeToolResult> = {}
    let leadId = ''
    let leadChildId = ''
    let leadSiblingId = ''
    let supportBotId = ''
    let billingBotId = ''
    let pinnedSupportBotId = ''
    let ungroupedBotId = ''
    let foreignSubBotId = ''
    let supportGroupId = ''
    let tempGroupId = ''

    const fake = createFakeBotBackend({
      onPrompt: async ({ sessionId, message, emit, callTool }) => {
        if (sessionId === supportBotId && message.includes('SEED_PRIVATE_CONTENT')) {
          const tempAttachment = path.join(dataDir, 'private-secret-note.txt')
          await fs.writeFile(tempAttachment, 'PRIVATE_ATTACHMENT_BODY_TOKEN', 'utf8')
          results.seedRule = await callTool('add_rule', {
            content: 'PRIVATE_RULE_TOKEN_991: internal escalation secret',
          })
          results.seedSkill = await callTool('add_skill', {
            name: 'private-runbook',
            description: 'PRIVATE_SKILL_DESC_TOKEN_992 runbook',
            content: 'PRIVATE_SKILL_BODY_TOKEN_993 secret steps',
          })
          results.seedAttachment = await callTool('bot_attachment_add', {
            path: tempAttachment,
            name: 'PRIVATE_ATTACHMENT_NAME_TOKEN_996.txt',
          })
        } else if (sessionId === supportBotId && message.includes('DISCOVERY_PING')) {
          results.supportReply = await callTool('respond_to_message', {
            text: 'DISCOVERY_PONG_FROM_SUPPORT',
          })
        } else if (sessionId === leadId && message.includes('RUN_DISCOVERY_QUERIES')) {
          results.supportByName = await callTool('list_bots', { scope: 'peers', section: '  support  ' })
          results.supportById = await callTool('list_bots', { scope: 'peers', section: supportGroupId })
          results.pinnedCheck = await callTool('list_bots', { scope: 'peers', section: 'Pinned' })
          results.ungroupedPeers = await callTool('list_bots', { scope: 'peers', section: 'ungrouped' })
          results.multiTerm = await callTool('list_bots', {
            scope: 'peers',
            search: `  BILLING   triage   ${billingBotId}  `,
          })
          results.fullAboutBeyond500 = await callTool('list_bots', {
            scope: 'peers',
            section: 'Support',
            search: 'HIDDEN_AT_CHAR_600',
          })
          results.combined = await callTool('list_bots', {
            scope: 'peers',
            section: 'Support',
            search: 'billing refund',
          })
          results.emptyWhitespaceFilters = await callTool('list_bots', {
            scope: 'peers',
            search: '   \t ',
            section: '  ',
          })
          results.unfilteredPeers = await callTool('list_bots', { scope: 'peers' })
          results.zeroMatch = await callTool('list_bots', {
            scope: 'peers',
            section: 'Support',
            search: 'nonexistent-keyword',
          })
          results.invalidSearchType = await callTool('list_bots', { scope: 'peers', search: 123 })
          results.invalidSectionType = await callTool('list_bots', { scope: 'peers', section: true })
          results.ownChildren = await callTool('list_bots', { scope: 'children' })
          results.ownChildrenBySection = await callTool('list_bots', { scope: 'children', section: 'Support' })
          results.allInSupport = await callTool('list_bots', { scope: 'all', section: 'Support' })
          // Privacy searches: none of the peer's private config tokens may match.
          results.privacyRule = await callTool('list_bots', { scope: 'all', search: 'PRIVATE_RULE_TOKEN_991' })
          results.privacySkillDesc = await callTool('list_bots', { scope: 'all', search: 'PRIVATE_SKILL_DESC_TOKEN_992' })
          results.privacySkillBody = await callTool('list_bots', { scope: 'all', search: 'PRIVATE_SKILL_BODY_TOKEN_993' })
          results.privacyRoutine = await callTool('list_bots', { scope: 'all', search: 'PRIVATE_ROUTINE_NAME_TOKEN_994' })
          results.privacyAttachment = await callTool('list_bots', {
            scope: 'all',
            search: 'PRIVATE_ATTACHMENT_NAME_TOKEN_996',
          })
          // Discover Support Desk and message it directly via message_bot.
          const supportEntry = (
            results.fullAboutBeyond500.details as { bots?: SubBotStatusSnapshot[] }
          )?.bots?.[0]
          if (supportEntry) {
            results.messageSupport = await callTool('message_bot', {
              botId: supportEntry.id,
              text: 'DISCOVERY_PING: need refund triage',
            })
          }
        } else if (sessionId === leadChildId && message.includes('RUN_SUB_QUERIES')) {
          results.subChannel = await callTool('list_bots', { scope: 'channel' })
          results.subChannelInSupport = await callTool('list_bots', { scope: 'channel', section: 'Support' })
          results.subPeersInSupport = await callTool('list_bots', { scope: 'peers', section: 'Support' })
          results.subChildrenFiltered = await callTool('list_bots', { scope: 'children', search: 'anything' })
        } else if (sessionId === leadId && message.includes('RUN_AFTER_RENAMES_AND_DELETE')) {
          results.afterRenameOldSection = await callTool('list_bots', { scope: 'peers', section: 'Support' })
          results.afterRenameNewSection = await callTool('list_bots', { scope: 'peers', section: 'Customer Care' })
          results.afterRenameById = await callTool('list_bots', { scope: 'peers', section: supportGroupId })
          results.afterDeleteGroup = await callTool('list_bots', { scope: 'peers', section: 'Ungrouped' })
          results.childrenAfterParentRename = await callTool('list_bots', { scope: 'children' })
        }
        emit({ type: 'text', delta: 'OK' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })

    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      emitEvent: () => undefined,
    })
    closeables.push(() => manager.shutdown())

    const supportGroup = await manager.api.createGroup('Support')
    const tempGroup = await manager.api.createGroup('Temp Section')
    supportGroupId = supportGroup.id
    tempGroupId = tempGroup.id

    const lead = await manager.api.create({ name: 'Triage Lead', about: 'Coordinates engineering triage.' })
    const supportBot = await manager.api.create({
      name: 'Support Desk',
      about: `Handles customer escalations. ${'A'.repeat(540)} HIDDEN_AT_CHAR_600`,
    })
    const billingBot = await manager.api.create({
      name: 'Billing Triage',
      about: 'Handles billing refund approvals and invoice disputes.',
    })
    const pinnedSupportBot = await manager.api.create({
      name: 'Pinned Escalations',
      about: 'Urgent VIP escalations.',
    })
    const ungroupedBot = await manager.api.create({
      name: 'Temp Helper',
      about: 'x'.repeat(500),
    })
    const leadChild = await manager.api.create({
      name: 'Lead Worker',
      about: 'Direct sub-bot of Triage Lead.',
      parentBotId: lead.id,
    })
    const leadSibling = await manager.api.create({
      name: 'Lead Reviewer',
      about: 'Second sub-bot of Triage Lead.',
      parentBotId: lead.id,
    })
    const foreignSub = await manager.api.create({
      name: 'Support Hidden Sub',
      about: 'Foreign sub-bot matching billing refund and HIDDEN_AT_CHAR_600.',
      parentBotId: supportBot.id,
    })

    leadId = lead.id
    leadChildId = leadChild.id
    leadSiblingId = leadSibling.id
    supportBotId = supportBot.id
    billingBotId = billingBot.id
    pinnedSupportBotId = pinnedSupportBot.id
    ungroupedBotId = ungroupedBot.id
    foreignSubBotId = foreignSub.id

    // Assign sections & pin pinnedSupportBot (must still retain Support section for list_bots!).
    await manager.api.setBotGroup(lead.id, supportGroup.id)
    await manager.api.setBotGroup(supportBot.id, supportGroup.id)
    await manager.api.setBotGroup(billingBot.id, supportGroup.id)
    await manager.api.setBotGroup(pinnedSupportBot.id, supportGroup.id)
    await manager.api.setPinned(pinnedSupportBot.id, true)
    await manager.api.setBotGroup(ungroupedBot.id, tempGroup.id)

    // Seed private rule, skill, routine, and attachment on Support Desk.
    const seedDb = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    closeables.push(() => seedDb.close())
    seedDb.createRoutine({
      id: 'routine-private-994',
      botId: supportBot.id,
      name: 'PRIVATE_ROUTINE_NAME_TOKEN_994',
      instructions: 'PRIVATE_ROUTINE_BODY_TOKEN_995',
      scheduleKind: 'cron',
      runAt: null,
      cronExpression: '0 9 * * *',
      enabled: true,
      nextRunAt: Date.now() + 60_000,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })

    await manager.api.prompt(supportBot.id, 'SEED_PRIVATE_CONTENT')
    await waitFor(() => results.seedAttachment, (v) => Boolean(v))
    expect(results.seedRule.isError).toBe(false)
    expect(results.seedSkill.isError).toBe(false)
    expect(results.seedAttachment.isError).toBe(false)

    // Execute discovery queries from top-level lead and from sub-bot.
    await manager.api.prompt(lead.id, 'RUN_DISCOVERY_QUERIES')
    await waitFor(() => results.supportReply, (v) => Boolean(v))

    await manager.api.prompt(leadChild.id, 'RUN_SUB_QUERIES')
    await waitFor(() => results.subChildrenFiltered, (v) => Boolean(v))

    // 1. Custom section matching by name (trimmed/case-insensitive) and by ID, including pinned bot retaining section, excluding foreign sub-bot, preserving unfiltered order.
    const unfilteredPeersBots = (results.unfilteredPeers.details as { bots: SubBotStatusSnapshot[] }).bots
    const expectedSupportPeerOrder = unfilteredPeersBots
      .filter((b) => [supportBotId, billingBotId, pinnedSupportBotId].includes(b.id))
      .map((b) => b.id)
    expect(expectedSupportPeerOrder).toHaveLength(3)
    const supportPeersByName = (results.supportByName.details as { bots: SubBotStatusSnapshot[] }).bots
    const supportPeersById = (results.supportById.details as { bots: SubBotStatusSnapshot[] }).bots
    expect(supportPeersByName.map((b) => b.id)).toEqual(expectedSupportPeerOrder)
    expect(supportPeersById.map((b) => b.id)).toEqual(expectedSupportPeerOrder)
    expect(supportPeersByName.map((b) => b.id)).not.toContain(foreignSubBotId)
    expect(results.supportByName.text).toContain('section: Support')
    expect(results.supportByName.text).toContain('top-level, peer')

    // Pinned is UI-only and never matches as a section name.
    expect((results.pinnedCheck.details as { count: number; section?: string }).count).toBe(0)
    expect(results.pinnedCheck.text).toContain('scope: "peers"')
    expect(results.pinnedCheck.text).toContain('section: "Pinned"')

    // 2. Full stored about search beyond 500 chars + aboutTruncated boundary (500 false, >500 true).
    const beyond500Bots = (results.fullAboutBeyond500.details as { bots: SubBotStatusSnapshot[] }).bots
    expect(beyond500Bots.map((b) => b.id)).toEqual([supportBotId])
    expect(beyond500Bots[0]).toMatchObject({
      id: supportBotId,
      botKind: 'top-level',
      parentBotId: null,
      parentBotName: null,
      section: 'Support',
      sectionId: supportGroupId,
      aboutTruncated: true,
    })
    expect(beyond500Bots[0].about.length).toBeLessThanOrEqual(500)
    expect(beyond500Bots[0].about).not.toContain('HIDDEN_AT_CHAR_600')
    expect(results.fullAboutBeyond500.text).toContain('about: "Handles customer escalations.')

    // Exact 500-char about is NOT truncated.
    const tempHelperEntry = unfilteredPeersBots.find((b) => b.id === ungroupedBotId)
    expect(tempHelperEntry).toMatchObject({
      about: 'x'.repeat(500),
      aboutTruncated: false,
      section: 'Temp Section',
      sectionId: tempGroupId,
    })

    // 3. Multi-term AND search across name + about + ID, and combined scope+section+search.
    expect((results.multiTerm.details as { bots: SubBotStatusSnapshot[] }).bots.map((b) => b.id)).toEqual([
      billingBotId,
    ])
    expect((results.combined.details as { bots: SubBotStatusSnapshot[] }).bots.map((b) => b.id)).toEqual([
      billingBotId,
    ])

    // 4. Empty/whitespace filters behave identically to omitted filters (backward compatible).
    expect(results.emptyWhitespaceFilters.details).toEqual(results.unfilteredPeers.details)
    expect(results.emptyWhitespaceFilters.text).toBe(results.unfilteredPeers.text)
    expect((results.unfilteredPeers.details as Record<string, unknown>)).not.toHaveProperty('search')
    expect((results.unfilteredPeers.details as Record<string, unknown>)).not.toHaveProperty('section')

    // 5. Zero-match filtered-empty output & invalid filter type errors.
    expect(results.zeroMatch.isError).toBe(false)
    expect(results.zeroMatch.text).toBe(
      'No peer bots matched (scope: "peers", search: "nonexistent-keyword", section: "Support").',
    )
    expect(results.zeroMatch.details).toEqual({
      scope: 'peers',
      search: 'nonexistent-keyword',
      section: 'Support',
      count: 0,
      bots: [],
    })
    expect(results.invalidSearchType.isError).toBe(true)
    expect(results.invalidSearchType.text).toMatch(/Invalid "search"/i)
    expect(results.invalidSectionType.isError).toBe(true)
    expect(results.invalidSectionType.text).toMatch(/Invalid "section"/i)

    // 6. Sub-bot root-ancestor section inheritance + botKind/parentBotId/parentBotName metadata and text output.
    const ownChildrenBots = (results.ownChildren.details as { bots: SubBotStatusSnapshot[] }).bots
    expect(new Set(ownChildrenBots.map((b) => b.id))).toEqual(new Set([leadChildId, leadSiblingId]))
    const leadChildEntry = ownChildrenBots.find((b) => b.id === leadChildId)
    expect(leadChildEntry).toMatchObject({
      id: leadChildId,
      botKind: 'sub-bot',
      parentBotId: leadId,
      parentBotName: 'Triage Lead',
      section: 'Support',
      sectionId: supportGroupId,
      about: 'Direct sub-bot of Triage Lead.',
      aboutTruncated: false,
    })
    expect(results.ownChildren.text).toContain(`leader: Triage Lead (${leadId})`)
    expect(results.ownChildren.text).toContain('section: Support')
    expect((results.ownChildrenBySection.details as { bots: SubBotStatusSnapshot[] }).bots.map((b) => b.id)).toEqual(
      ownChildrenBots.map((b) => b.id),
    )

    // Scope 'all' with Support section includes Support peers + own children (inheriting Support), NEVER foreignSubBotId.
    const allInSupportIds = (results.allInSupport.details as { bots: SubBotStatusSnapshot[] }).bots.map((b) => b.id)
    expect(new Set(allInSupportIds)).toEqual(
      new Set([supportBotId, billingBotId, pinnedSupportBotId, leadChildId, leadSiblingId]),
    )
    expect(allInSupportIds).not.toContain(foreignSubBotId)

    // 7. Sub-bot visibility preserved strictly to same channel even when filtering by shared Support section.
    const subChannelBots = (results.subChannel.details as { bots: SubBotStatusSnapshot[] }).bots
    expect(new Set(subChannelBots.map((b) => b.id))).toEqual(new Set([leadId, leadSiblingId]))
    expect(subChannelBots.find((b) => b.id === leadId)).toMatchObject({
      id: leadId,
      botKind: 'top-level',
      parentBotId: null,
      parentBotName: null,
      section: 'Support',
      sectionId: supportGroupId,
    })
    expect(subChannelBots.find((b) => b.id === leadSiblingId)).toMatchObject({
      id: leadSiblingId,
      botKind: 'sub-bot',
      parentBotId: leadId,
      parentBotName: 'Triage Lead',
      section: 'Support',
      sectionId: supportGroupId,
    })
    expect(results.subChannel.text).toContain('top-level, team leader')
    expect(results.subChannel.text).toContain(`leader: Triage Lead (${leadId})`)
    expect((results.subChannelInSupport.details as { bots: SubBotStatusSnapshot[] }).bots.map((b) => b.id)).toEqual(
      subChannelBots.map((b) => b.id),
    )
    expect(
      new Set((results.subPeersInSupport.details as { bots: SubBotStatusSnapshot[] }).bots.map((b) => b.id)),
    ).toEqual(new Set([leadId, supportBotId, billingBotId, pinnedSupportBotId]))
    expect((results.subPeersInSupport.details as { bots: SubBotStatusSnapshot[] }).bots.map((b) => b.id)).not.toContain(
      foreignSubBotId,
    )
    expect((results.subPeersInSupport.details as { bots: SubBotStatusSnapshot[] }).bots.map((b) => b.id)).not.toContain(
      leadSiblingId,
    )
    expect(results.subPeersInSupport.text).toContain('top-level, team leader')
    expect(results.subPeersInSupport.text).toContain('top-level, peer')
    expect(results.subChildrenFiltered.text).toContain('scope: "children"')
    expect(results.subChildrenFiltered.text).toContain('search: "anything"')

    // 8. Privacy boundary: none of the private tokens are searchable or returned in list_bots text/details.
    for (const key of ['privacyRule', 'privacySkillDesc', 'privacySkillBody', 'privacyRoutine', 'privacyAttachment']) {
      expect((results[key].details as { count: number }).count).toBe(0)
    }
    const serializedAll = JSON.stringify(results.unfilteredPeers)
    for (const token of [
      'PRIVATE_RULE_TOKEN_991',
      'PRIVATE_SKILL_DESC_TOKEN_992',
      'PRIVATE_SKILL_BODY_TOKEN_993',
      'PRIVATE_ROUTINE_NAME_TOKEN_994',
      'PRIVATE_ROUTINE_BODY_TOKEN_995',
      'PRIVATE_ATTACHMENT_NAME_TOKEN_996',
      'PRIVATE_ATTACHMENT_BODY_TOKEN',
    ]) {
      expect(serializedAll).not.toContain(token)
    }
    for (const forbiddenKey of ['rules', 'skills', 'routines', 'workflows', 'tasks', 'attachments', 'mcpServers', 'settings']) {
      expect(unfilteredPeersBots[0]).not.toHaveProperty(forbiddenKey)
    }

    // 9. Top-level discovery -> message_bot -> respond_to_message succeeded.
    expect(results.messageSupport.isError).toBe(false)
    expect(results.supportReply.isError).toBe(false)

    // 10. Live resolution: rename section, delete temp section, rename parent bot -> immediately reflected!
    await manager.api.renameGroup(supportGroupId, 'Customer Care')
    await manager.api.deleteGroup(tempGroupId)
    await manager.api.update(leadId, { name: 'Triage Commander' })

    await manager.api.prompt(leadId, 'RUN_AFTER_RENAMES_AND_DELETE')
    await waitFor(() => results.childrenAfterParentRename, (v) => Boolean(v))

    expect((results.afterRenameOldSection.details as { count: number }).count).toBe(0)
    expect(
      new Set((results.afterRenameNewSection.details as { bots: SubBotStatusSnapshot[] }).bots.map((b) => b.id)),
    ).toEqual(new Set([supportBotId, billingBotId, pinnedSupportBotId]))
    expect((results.afterRenameById.details as { bots: SubBotStatusSnapshot[] }).bots[0]).toMatchObject({
      section: 'Customer Care',
      sectionId: supportGroupId,
    })
    expect((results.afterDeleteGroup.details as { bots: SubBotStatusSnapshot[] }).bots.map((b) => b.id)).toEqual([
      ungroupedBotId,
    ])
    expect((results.afterDeleteGroup.details as { bots: SubBotStatusSnapshot[] }).bots[0]).toMatchObject({
      section: 'Ungrouped',
      sectionId: null,
    })
    expect((results.childrenAfterParentRename.details as { bots: SubBotStatusSnapshot[] }).bots[0]).toMatchObject({
      parentBotId: leadId,
      parentBotName: 'Triage Commander',
      section: 'Customer Care',
      sectionId: supportGroupId,
    })
    expect(results.childrenAfterParentRename.text).toContain(`leader: Triage Commander (${leadId})`)
  })

  it('formats deleted/unresolvable parent fallback safely in list_bots text output without breaking results', async () => {
    const tools = createSubBotTools({
      createSubBot: async () => ({ ok: false, code: 'error', reason: 'unused' }),
      getBotStatus: async () => ({ ok: false, code: 'not_found', reason: 'unused' }),
      listBots: async () => ({
        ok: true,
        scope: 'team',
        callerIsSubBot: true,
        bots: [
          {
            id: 'bot-orphan-1',
            name: 'Orphan Worker',
            botKind: 'sub-bot',
            parentBotId: 'bot-missing-parent',
            parentBotName: null,
            depth: 0,
            section: 'Ungrouped',
            sectionId: null,
            about: 'Handles fallback.',
            aboutTruncated: false,
            state: 'idle',
            busy: false,
            compacting: false,
            waitingApproval: false,
            lastMessage: null,
            lastMessageAt: null,
            unread: 0,
            queuedCount: 0,
            model: null,
          },
        ],
      }),
      stopSubBot: async () => ({ ok: false, code: 'not_found', reason: 'unused' }),
    })
    const listTool = tools.find((tool) => tool.name === 'list_bots')!
    const ctx = {
      botId: 'bot-caller',
      profileIdentity: defaultBotProfileIdentity(),
      emit: () => undefined,
    }
    const res = await listTool.handler(ctx, { scope: 'team' })
    expect(res.isError).toBeFalsy()
    expect(res.text).toContain('team member (sub-bot, depth 0, leader: bot-missing-parent)')
    expect(res.text).toContain('section: Ungrouped')
    expect(res.text).toContain('about: "Handles fallback."')
  })
})

describe('get_bot read-only tool: helpers, validation, visibility, privacy, live status, and Pi/CLI MCP parity', () => {
  it('enforces shared visibility authorization, relationships, full about normalization, and indistinguishable errors in pure helpers', () => {
    const groups = [{ id: 'grp-support', name: 'Support' }]
    const longAbout = `Line 1: Customer support.\r\n\r\nLine 2: ${'Z'.repeat(550)} FULL_TAIL_SENTINEL`
    const bots = [
      { id: 'bot-lead', name: 'Lead', parentBotId: null, groupId: 'grp-support', about: 'Top-level lead.' },
      { id: 'bot-peer', name: 'Support Peer', parentBotId: null, groupId: 'grp-support', about: longAbout },
      { id: 'bot-ungrouped', name: 'Solo Peer', parentBotId: null, groupId: 'grp-deleted', about: '   ' },
      { id: 'bot-child-1', name: 'Lead Worker 1', parentBotId: 'bot-lead', groupId: null, about: 'Worker one.' },
      { id: 'bot-child-2', name: 'Lead Worker 2', parentBotId: 'bot-lead', groupId: null, about: 'Worker two.' },
      { id: 'bot-foreign-sub', name: 'Secret Support Sub', parentBotId: 'bot-peer', groupId: null, about: 'Hidden.' },
      { id: 'bot-orphan', name: 'Orphan Sub', parentBotId: 'bot-deleted-parent', groupId: null, about: 'Orphaned.' },
    ]

    expect(normalizeBotFullAbout('  a\r\n\x07b\n  ')).toBe('a\nb')
    expect(normalizeBotFullAbout('   \r\n  ')).toBe('')

    // Visibility matrix via isBotVisibleToCaller.
    expect(isBotVisibleToCaller('bot-lead', 'bot-lead', bots)).toBe(true)
    expect(isBotVisibleToCaller('bot-lead', 'bot-child-1', bots)).toBe(true)
    expect(isBotVisibleToCaller('bot-lead', 'bot-peer', bots)).toBe(true)
    expect(isBotVisibleToCaller('bot-lead', 'bot-foreign-sub', bots)).toBe(false)
    expect(isBotVisibleToCaller('bot-lead', 'bot-missing', bots)).toBe(false)

    expect(isBotVisibleToCaller('bot-child-1', 'bot-child-1', bots)).toBe(true)
    expect(isBotVisibleToCaller('bot-child-1', 'bot-lead', bots)).toBe(true)
    expect(isBotVisibleToCaller('bot-child-1', 'bot-child-2', bots)).toBe(true)
    expect(isBotVisibleToCaller('bot-child-1', 'bot-peer', bots)).toBe(true)
    expect(isBotVisibleToCaller('bot-child-1', 'bot-foreign-sub', bots)).toBe(false)

    // Top-level -> self, sub-bot, peer (with full untruncated >500 char multiline about), deleted-group -> Ungrouped.
    const selfRes = queryBotForGet({ callerBotId: 'bot-lead', targetBotId: 'bot-lead', bots, groups })
    expect(selfRes).toMatchObject({
      ok: true,
      bot: {
        id: 'bot-lead',
        botKind: 'top-level',
        parentBotId: null,
        parentBotName: null,
        depth: 0,
        relationship: 'self',
        section: 'Support',
        sectionId: 'grp-support',
      },
    })

    const peerRes = queryBotForGet({ callerBotId: 'bot-lead', targetBotId: 'bot-peer', bots, groups })
    expect(peerRes.ok).toBe(true)
    if (peerRes.ok) {
      expect(peerRes.bot.relationship).toBe('peer')
      expect(peerRes.bot.botKind).toBe('top-level')
      expect(peerRes.bot.about.length).toBeGreaterThan(550)
      expect(peerRes.bot.about).toContain('\n\nLine 2:')
      expect(peerRes.bot.about).toContain('FULL_TAIL_SENTINEL')
    }

    const childRes = queryBotForGet({ callerBotId: 'bot-lead', targetBotId: 'bot-child-1', bots, groups })
    expect(childRes).toMatchObject({
      ok: true,
      bot: {
        id: 'bot-child-1',
        botKind: 'sub-bot',
        parentBotId: 'bot-lead',
        parentBotName: 'Lead',
        depth: 1,
        relationship: 'sub-bot',
        section: 'Support',
        sectionId: 'grp-support',
      },
    })

    const ungroupedRes = queryBotForGet({ callerBotId: 'bot-lead', targetBotId: 'bot-ungrouped', bots, groups })
    expect(ungroupedRes).toMatchObject({
      ok: true,
      bot: {
        id: 'bot-ungrouped',
        section: BOT_UNGROUPED_SECTION_NAME,
        sectionId: null,
        about: '',
      },
    })

    // Sub-bot -> self, owner, fellow channel-member.
    expect(queryBotForGet({ callerBotId: 'bot-child-1', targetBotId: 'bot-child-1', bots, groups })).toMatchObject({
      ok: true,
      bot: { relationship: 'self', botKind: 'sub-bot', parentBotId: 'bot-lead', parentBotName: 'Lead' },
    })
    expect(queryBotForGet({ callerBotId: 'bot-child-1', targetBotId: 'bot-lead', bots, groups })).toMatchObject({
      ok: true,
      bot: { relationship: 'leader', botKind: 'top-level', parentBotId: null, parentBotName: null },
    })
    expect(queryBotForGet({ callerBotId: 'bot-child-1', targetBotId: 'bot-child-2', bots, groups })).toMatchObject({
      ok: true,
      bot: { relationship: 'team-member', botKind: 'sub-bot', parentBotId: 'bot-lead', parentBotName: 'Lead' },
    })

    // Orphan sub-bot inspecting self falls back safely to parentBotName: null and Ungrouped.
    expect(queryBotForGet({ callerBotId: 'bot-orphan', targetBotId: 'bot-orphan', bots, groups })).toMatchObject({
      ok: true,
      bot: {
        relationship: 'self',
        botKind: 'sub-bot',
        parentBotId: 'bot-deleted-parent',
        parentBotName: null,
        section: BOT_UNGROUPED_SECTION_NAME,
        sectionId: null,
      },
    })

    // Invisible foreign sub-bot vs nonexistent bot return identical error semantics without leaking name/existence.
    const foreignErr = queryBotForGet({ callerBotId: 'bot-lead', targetBotId: 'bot-foreign-sub', bots, groups })
    const missingErr = queryBotForGet({ callerBotId: 'bot-lead', targetBotId: 'bot-does-not-exist', bots, groups })
    expect(foreignErr).toEqual({
      ok: false,
      code: 'not_found',
      reason: 'Bot "bot-foreign-sub" was not found or is not visible to this bot.',
    })
    expect(missingErr).toEqual({
      ok: false,
      code: 'not_found',
      reason: 'Bot "bot-does-not-exist" was not found or is not visible to this bot.',
    })
    if (!foreignErr.ok) {
      expect(foreignErr.reason).not.toContain('Secret Support Sub')
      expect(foreignErr.reason).not.toContain('sub-bot')
      expect(foreignErr.reason).not.toContain('bot-peer')
    }
  })

  it('registers get_bot with read-only policy, readOnlyTools exposure, strict schema validation, and clear text formatting', async () => {
    expect(BOT_SUB_BOT_TOOL_NAMES).toContain('get_bot')
    expect(toolSummary('get_bot', { botId: '  bot-123  ' })).toBe('bot-123')
    expect(toolInput('get_bot', { botId: 'bot-123' })).toBeUndefined()

    let getBotCalls = 0
    const registry = new BotToolRegistry()
    registerSubBotTools(registry, {
      createSubBot: async () => ({ ok: false, code: 'error', reason: 'unused' }),
      getBotStatus: async () => ({ ok: false, code: 'not_found', reason: 'unused' }),
      listBots: async () => ({ ok: true, bots: [] }),
      getBot: async ({ targetBotId }) => {
        getBotCalls++
        if (targetBotId === 'bot-blank') {
          return {
            ok: true,
            bot: {
              id: 'bot-blank',
              name: 'Blank Bot',
              about: '',
              botKind: 'top-level',
              parentBotId: null,
              parentBotName: null,
              depth: 0,
              relationship: 'peer',
              section: 'Ungrouped',
              sectionId: null,
              backend: 'pi',
              cliHarnessId: null,
              cliModel: null,
              cliReasoningEffort: null,
              state: 'idle',
              busy: false,
              compacting: false,
              waitingApproval: false,
              lastMessage: null,
              lastMessageAt: null,
              unread: 0,
              queuedCount: 0,
              model: null,
            },
          }
        }
        return {
          ok: true,
          bot: {
            id: 'bot-orphan-1',
            name: 'Orphan CLI Worker',
            about: 'First line\nSecond line',
            botKind: 'sub-bot',
            parentBotId: 'bot-deleted-owner',
            parentBotName: null,
            depth: 0,
            relationship: 'self',
            section: 'Ungrouped',
            sectionId: null,
            backend: 'cli-agent',
            cliHarnessId: 'antigravity',
            cliModel: 'gemini-2.5-pro',
            cliReasoningEffort: 'high',
            state: 'running',
            busy: true,
            compacting: false,
            waitingApproval: true,
            lastMessage: 'Working on task',
            lastMessageAt: Date.UTC(2026, 11, 29, 12, 0, 0),
            unread: 2,
            queuedCount: 1,
            model: null,
          },
        }
      },
      stopSubBot: async () => ({ ok: false, code: 'not_found', reason: 'unused' }),
    })

    const entry = registry.get('get_bot')
    expect(entry).toBeDefined()
    expect(entry?.category).toBe('agent-management')
    expect(entry?.scope).toBe('bot')
    expect(entry?.approval).toBe('none')
    expect(entry?.readOnlySafe).toBe(true)
    expect(entry?.mutating).toBe(false)
    expect(entry?.botEligible).toBe(true)
    expect(entry?.workflowEligible).toBe(false)
    expect(registry.evaluatePolicy('get_bot', { botId: 'bot-blank' }, { botId: 'caller' })).toMatchObject({
      decision: 'allow',
      category: 'agent-management',
      effectiveApproval: 'none',
      mutating: false,
    })

    // Exposed in BOTH normal activeTools and readOnlyTools alongside list_bots.
    const toolSet = registry.buildSessionToolSet({
      botId: 'caller',
      homeDir: '/tmp/caller',
    })
    expect(toolSet.activeTools).toContain('get_bot')
    expect(toolSet.readOnlyTools).toContain('get_bot')
    expect(toolSet.readOnlyTools).toContain('list_bots')

    const auditEvents: unknown[] = []
    const ctx = {
      botId: 'caller',
      profileIdentity: defaultBotProfileIdentity(),
      emit: () => undefined,
    }

    // Invalid args rejected BEFORE calling options.getBot.
    const invalidInputs: unknown[] = [
      undefined,
      null,
      'bot-1',
      ['bot-1'],
      {},
      { botId: '' },
      { botId: '   ' },
      { botId: 123 },
      { botId: null },
      { botId: 'bot-blank', extra: true },
      { botId: 'bot-blank', scope: 'peers' },
    ]
    for (const bad of invalidInputs) {
      const res = await registry.executeTool('get_bot', bad, ctx, {
        recordAudit: (e) => auditEvents.push(e),
      })
      expect(res.isError, `Expected invalid_args for ${JSON.stringify(bad)}`).toBe(true)
      expect((res.details as { code?: string })?.code).toBe('invalid_args')
    }
    expect(getBotCalls).toBe(0)

    // Aborted signal fails cleanly without calling options.getBot.
    const ac = new AbortController()
    ac.abort()
    const aborted = await registry.executeTool('get_bot', { botId: 'bot-blank' }, { ...ctx, signal: ac.signal })
    expect(aborted.isError).toBe(true)
    expect((aborted.details as { aborted?: boolean })?.aborted).toBe(true)
    expect(getBotCalls).toBe(0)

    // Blank about renders explicit "- About: No description".
    const blankRes = await registry.executeTool(
      'get_bot',
      { botId: '  bot-blank  ' },
      ctx,
      { recordAudit: (e) => auditEvents.push(e) },
    )
    expect(blankRes.isError).toBeFalsy()
    expect(blankRes.text).toContain('Bot "Blank Bot" (@blank-bot / @bot-blank)')
    expect(blankRes.text).toContain('- ID: bot-blank')
    expect(blankRes.text).toContain('- Handles: @blank-bot / @bot-blank')
    expect(blankRes.text).toContain('- Kind: top-level (depth 0)')
    expect(blankRes.text).toContain('- Relationship: peer')
    expect(blankRes.text).toContain('- Section: Ungrouped')
    expect(blankRes.text).toContain('- About: No description')
    expect(blankRes.text).toContain('- Model: app default')
    expect(blankRes.text).toContain('- Last message: none')

    // Sub-bot with deleted parent fallback + CLI backend + multiline about.
    const orphanRes = await registry.executeTool(
      'get_bot',
      { botId: 'bot-orphan-1' },
      ctx,
      { recordAudit: (e) => auditEvents.push(e) },
    )
    expect(orphanRes.isError).toBeFalsy()
    expect(orphanRes.text).toContain('- Kind: sub-bot (depth 0, parent: bot-deleted-owner)')
    expect(orphanRes.text).toContain('- State: running (waiting for approval)')
    expect(orphanRes.text).toContain('- Model: cli-agent/antigravity (gemini-2.5-pro), effort: high')
    expect(orphanRes.text).toContain('- About:\nFirst line\nSecond line')
    // Zero audit records emitted for read-only get_bot calls.
    expect(auditEvents).toHaveLength(0)
  })

  it('enforces end-to-end visibility matrix, full about, privacy isolation, live status/renames, zero side effects, and CLI MCP bridge parity', async () => {
    clearActivity('bot')
    const dataDir = await makeTempDir('opengit-get-bot-integration-')
    const results: Record<string, FakeToolResult> = {}
    let leadId = ''
    let leadChildId = ''
    let leadSiblingId = ''
    let supportBotId = ''
    let pinnedSupportBotId = ''
    let tempPeerId = ''
    let foreignSubBotId = ''
    let supportGroupId = ''
    let tempGroupId = ''
    const holdControl: { release?: () => void } = {}
    let supportRunningResolve: (() => void) | null = null
    const supportRunning = new Promise<void>((resolve) => {
      supportRunningResolve = resolve
    })

    const fake = createFakeBotBackend({
      onPrompt: async ({ sessionId, message, emit, callTool }) => {
        if (sessionId === supportBotId && message.includes('SEED_SUPPORT_PRIVATE')) {
          const tempAttachment = path.join(dataDir, 'support-secret-doc.txt')
          await fs.writeFile(tempAttachment, 'GET_BOT_PRIVATE_ATTACHMENT_BODY_999', 'utf8')
          results.seedRule = await callTool('add_rule', {
            content: 'GET_BOT_PRIVATE_RULE_991 secret rule',
          })
          results.seedSkill = await callTool('add_skill', {
            name: 'secret-skill',
            description: 'GET_BOT_PRIVATE_SKILL_DESC_992 desc',
            content: 'GET_BOT_PRIVATE_SKILL_BODY_993 steps',
          })
          results.seedAttachment = await callTool('bot_attachment_add', {
            path: tempAttachment,
            name: 'GET_BOT_PRIVATE_ATT_NAME_996.txt',
          })
        } else if (sessionId === supportBotId && message.includes('HOLD_SUPPORT_BUSY')) {
          supportRunningResolve?.()
          await new Promise<void>((resolve) => {
            holdControl.release = resolve
          })
        } else if (sessionId === leadId && message.includes('RUN_GET_BOT_TOP_LEVEL')) {
          results.rootSelf = await callTool('get_bot', { botId: leadId })
          results.rootOwnChild = await callTool('get_bot', { botId: leadChildId })
          results.rootPeerSupport = await callTool('get_bot', { botId: supportBotId })
          results.rootPinnedPeer = await callTool('get_bot', { botId: pinnedSupportBotId })
          results.rootTempPeer = await callTool('get_bot', { botId: tempPeerId })
          results.rootForeignSub = await callTool('get_bot', { botId: foreignSubBotId })
          results.rootMissing = await callTool('get_bot', { botId: 'bot-doesnotexist' })
          results.rootExtraProp = await callTool('get_bot', { botId: supportBotId, includePrivate: true })
          results.rootEmptyId = await callTool('get_bot', { botId: '   ' })
        } else if (sessionId === leadChildId && message.includes('RUN_GET_BOT_SUB')) {
          results.subSelf = await callTool('get_bot', { botId: leadChildId })
          results.subOwner = await callTool('get_bot', { botId: leadId })
          results.subSibling = await callTool('get_bot', { botId: leadSiblingId })
          results.subOtherPeer = await callTool('get_bot', { botId: supportBotId })
          results.subForeignSub = await callTool('get_bot', { botId: foreignSubBotId })
          results.subMissing = await callTool('get_bot', { botId: 'bot-submissing' })
          // Reading sibling via get_bot must NOT grant permission to message_bot sibling!
          results.subMessageSiblingAfterGet = await callTool('message_bot', {
            botId: leadSiblingId,
            text: 'Should still be blocked',
          })
        } else if (sessionId === leadId && message.includes('RUN_GET_BOT_AFTER_LIVE_UPDATES')) {
          results.afterRenameChild = await callTool('get_bot', { botId: leadChildId })
          results.afterDeleteGroupTemp = await callTool('get_bot', { botId: tempPeerId })
          results.afterSupportRunning = await callTool('get_bot', { botId: supportBotId })
        }
        emit({ type: 'text', delta: 'OK' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })

    const events: Array<AppEvents['bots:event']> = []
    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      emitEvent: (event, payload) => {
        if (event === 'bots:event') events.push(payload as AppEvents['bots:event'])
      },
    })
    closeables.push(() => manager.shutdown())

    const supportGroup = await manager.api.createGroup('Support')
    const tempGroup = await manager.api.createGroup('Temporary')
    supportGroupId = supportGroup.id
    tempGroupId = tempGroup.id

    const longSupportAbout = `Customer support escalation specialist.\n\nDetails: ${'S'.repeat(560)} FULL_ABOUT_BEYOND_500_MARKER`
    const lead = await manager.api.create({ name: 'Triage Lead', about: 'Coordinates triage.' })
    const supportBot = await manager.api.create({ name: 'Support Desk', about: longSupportAbout })
    const pinnedSupportBot = await manager.api.create({ name: 'Pinned Escalations', about: '' })
    const tempPeer = await manager.api.create({ name: 'Temp Peer', about: 'Handles temporary tasks.' })
    const leadChild = await manager.api.create({
      name: 'Lead Worker',
      about: 'Sub-bot for triage.',
      parentBotId: lead.id,
    })
    const leadSibling = await manager.api.create({
      name: 'Lead Reviewer',
      about: 'Second sub-bot for triage.',
      parentBotId: lead.id,
    })
    const foreignSub = await manager.api.create({
      name: 'Hidden Support Worker',
      about: 'Secret foreign sub-bot.',
      parentBotId: supportBot.id,
    })

    leadId = lead.id
    leadChildId = leadChild.id
    leadSiblingId = leadSibling.id
    supportBotId = supportBot.id
    pinnedSupportBotId = pinnedSupportBot.id
    tempPeerId = tempPeer.id
    foreignSubBotId = foreignSub.id

    await manager.api.setBotGroup(lead.id, supportGroup.id)
    await manager.api.setBotGroup(supportBot.id, supportGroup.id)
    await manager.api.setBotGroup(pinnedSupportBot.id, supportGroup.id)
    await manager.api.setPinned(pinnedSupportBot.id, true)
    await manager.api.setBotGroup(tempPeer.id, tempGroup.id)
    // Assign an MCP server to supportBot to verify mcpServers is never leaked by get_bot.
    await manager.api.update(supportBot.id, { mcpServers: ['private-mcp-server-secret'] })

    const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    closeables.push(() => db.close())
    db.createRoutine({
      id: 'routine-get-bot-994',
      botId: supportBot.id,
      name: 'GET_BOT_PRIVATE_ROUTINE_NAME_994',
      instructions: 'GET_BOT_PRIVATE_ROUTINE_BODY_995',
      scheduleKind: 'cron',
      runAt: null,
      cronExpression: '0 9 * * *',
      enabled: true,
      nextRunAt: Date.now() + 60_000,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })

    await manager.api.prompt(supportBot.id, 'SEED_SUPPORT_PRIVATE')
    await waitFor(() => results.seedAttachment, (v) => Boolean(v))

    // Snapshot Support Desk DB state and activity log count before calling get_bot.
    const supportBefore = db.getBot(supportBotId)!
    const supportMsgsBefore = db.listMessages(supportBotId).length
    const supportKnowledgeBefore = db.listKnowledge(supportBotId).length
    clearActivity('bot')

    // Execute top-level and sub-bot get_bot suites.
    await manager.api.prompt(lead.id, 'RUN_GET_BOT_TOP_LEVEL')
    await waitFor(() => results.rootEmptyId, (v) => Boolean(v))

    await manager.api.prompt(leadChild.id, 'RUN_GET_BOT_SUB')
    await waitFor(() => results.subMessageSiblingAfterGet, (v) => Boolean(v))

    // Zero approval prompts and zero activity log entries from get_bot reads.
    expect(events.filter((e) => e.event.type === 'approval')).toHaveLength(0)
    expect(
      activityLog('bot').filter((e) => e.detail.includes('get_bot') || e.label.includes('Get bot')),
    ).toHaveLength(0)

    // Zero side effects on target bot record, messages, or knowledge.
    const supportAfter = db.getBot(supportBotId)!
    expect(supportAfter.updatedAt).toBe(supportBefore.updatedAt)
    expect(supportAfter.unread).toBe(supportBefore.unread)
    expect(supportAfter.lastMessage).toBe(supportBefore.lastMessage)
    expect(db.listMessages(supportBotId).length).toBe(supportMsgsBefore)
    expect(db.listKnowledge(supportBotId).length).toBe(supportKnowledgeBefore)

    // 1. Top-level visibility matrix + returned fields.
    expect(results.rootSelf.isError).toBe(false)
    expect((results.rootSelf.details as { bot: BotProfileSnapshot }).bot).toMatchObject({
      id: leadId,
      name: 'Triage Lead',
      about: 'Coordinates triage.',
      botKind: 'top-level',
      parentBotId: null,
      parentBotName: null,
      depth: 0,
      relationship: 'self',
      section: 'Support',
      sectionId: supportGroupId,
    })

    expect(results.rootOwnChild.isError).toBe(false)
    expect((results.rootOwnChild.details as { bot: BotProfileSnapshot }).bot).toMatchObject({
      id: leadChildId,
      name: 'Lead Worker',
      about: 'Sub-bot for triage.',
      botKind: 'sub-bot',
      parentBotId: leadId,
      parentBotName: 'Triage Lead',
      depth: 1,
      relationship: 'sub-bot',
      section: 'Support',
      sectionId: supportGroupId,
    })
    expect(results.rootOwnChild.text).toContain(`parent: Triage Lead (${leadId})`)
    expect(results.rootOwnChild.text).toContain('- Relationship: sub-bot')

    // Peer with >500-char multiline about: returned in FULL (never truncated!).
    expect(results.rootPeerSupport.isError).toBe(false)
    const supportSnapshot = (results.rootPeerSupport.details as { bot: BotProfileSnapshot }).bot
    expect(supportSnapshot).toMatchObject({
      id: supportBotId,
      name: 'Support Desk',
      botKind: 'top-level',
      parentBotId: null,
      parentBotName: null,
      depth: 0,
      relationship: 'peer',
      section: 'Support',
      sectionId: supportGroupId,
      backend: 'pi',
      state: 'idle',
      busy: false,
      compacting: false,
      waitingApproval: false,
    })
    expect(supportSnapshot.about).toBe(longSupportAbout)
    expect(supportSnapshot.about.length).toBeGreaterThan(600)
    expect(supportSnapshot.about).toContain('FULL_ABOUT_BEYOND_500_MARKER')
    expect(results.rootPeerSupport.text).toContain('FULL_ABOUT_BEYOND_500_MARKER')
    expect(results.rootPeerSupport.text).toContain('- Section: Support')

    // Pinned peer retains assigned custom section (never "Pinned") and displays explicit "No description" for empty about.
    expect(results.rootPinnedPeer.isError).toBe(false)
    expect((results.rootPinnedPeer.details as { bot: BotProfileSnapshot }).bot).toMatchObject({
      id: pinnedSupportBotId,
      about: '',
      section: 'Support',
      sectionId: supportGroupId,
      relationship: 'peer',
    })
    expect(results.rootPinnedPeer.text).toContain('- About: No description')

    // 2. Privacy isolation: NO private config/tokens/keys in get_bot text or details.
    const serializedSupport = JSON.stringify(results.rootPeerSupport)
    for (const secretToken of [
      'GET_BOT_PRIVATE_RULE_991',
      'GET_BOT_PRIVATE_SKILL_DESC_992',
      'GET_BOT_PRIVATE_SKILL_BODY_993',
      'GET_BOT_PRIVATE_ROUTINE_NAME_994',
      'GET_BOT_PRIVATE_ROUTINE_BODY_995',
      'GET_BOT_PRIVATE_ATT_NAME_996',
      'GET_BOT_PRIVATE_ATTACHMENT_BODY_999',
      'private-mcp-server-secret',
      'SEED_SUPPORT_PRIVATE',
    ]) {
      expect(serializedSupport).not.toContain(secretToken)
    }
    for (const forbiddenKey of [
      'rules',
      'skills',
      'routines',
      'workflows',
      'tasks',
      'attachments',
      'knowledge',
      'prompts',
      'agentsMd',
      'homeDir',
      'piSessionFile',
      'cliSessionId',
      'mcpServers',
      'tools',
      'settings',
      'secrets',
      'pinned',
    ]) {
      expect(supportSnapshot).not.toHaveProperty(forbiddenKey)
    }

    // 3. Unauthorized foreign sub-bot vs nonexistent bot: indistinguishable error, zero leakage!
    expect(results.rootForeignSub.isError).toBe(true)
    expect(results.rootMissing.isError).toBe(true)
    expect(results.rootForeignSub.text).toBe(`Bot "${foreignSubBotId}" was not found or is not visible to this bot.`)
    expect(results.rootMissing.text).toBe('Bot "bot-doesnotexist" was not found or is not visible to this bot.')
    expect((results.rootForeignSub.details as { code?: string })?.code).toBe('not_found')
    expect((results.rootMissing.details as { code?: string })?.code).toBe('not_found')
    expect(JSON.stringify(results.rootForeignSub)).not.toContain('Hidden Support Worker')
    expect(JSON.stringify(results.rootForeignSub)).not.toContain('Secret foreign sub-bot')

    // Invalid args rejected cleanly.
    expect(results.rootExtraProp.isError).toBe(true)
    expect((results.rootExtraProp.details as { code?: string })?.code).toBe('invalid_args')
    expect(results.rootEmptyId.isError).toBe(true)
    expect((results.rootEmptyId.details as { code?: string })?.code).toBe('invalid_args')

    // 4. Sub-bot visibility matrix: self, owner, fellow channel-member allowed; peer and foreign sub-bot denied identically.
    expect(results.subSelf.isError).toBe(false)
    expect((results.subSelf.details as { bot: BotProfileSnapshot }).bot).toMatchObject({
      id: leadChildId,
      relationship: 'self',
      botKind: 'sub-bot',
      parentBotId: leadId,
      parentBotName: 'Triage Lead',
      section: 'Support',
      sectionId: supportGroupId,
    })
    expect(results.subOwner.isError).toBe(false)
    expect((results.subOwner.details as { bot: BotProfileSnapshot }).bot).toMatchObject({
      id: leadId,
      relationship: 'leader',
      botKind: 'top-level',
      parentBotId: null,
      parentBotName: null,
      section: 'Support',
      sectionId: supportGroupId,
    })
    expect(results.subSibling.isError).toBe(false)
    expect((results.subSibling.details as { bot: BotProfileSnapshot }).bot).toMatchObject({
      id: leadSiblingId,
      relationship: 'team-member',
      botKind: 'sub-bot',
      parentBotId: leadId,
      parentBotName: 'Triage Lead',
      section: 'Support',
      sectionId: supportGroupId,
    })

    // Sub-bot can inspect external top-level peer (relationship: 'peer'), while foreign sub-bot and nonexistent return identical not_found!
    expect(results.subOtherPeer.isError).toBe(false)
    expect((results.subOtherPeer.details as { bot: BotProfileSnapshot }).bot).toMatchObject({
      id: supportBotId,
      relationship: 'peer',
      botKind: 'top-level',
      parentBotId: null,
      parentBotName: null,
      section: 'Support',
      sectionId: supportGroupId,
    })

    for (const deniedKey of ['subForeignSub', 'subMissing'] as const) {
      expect(results[deniedKey].isError).toBe(true)
      expect((results[deniedKey].details as { code?: string })?.code).toBe('not_found')
      expect(results[deniedKey].text).toMatch(/was not found or is not visible to this bot\.$/)
    }
    expect(JSON.stringify(results.subForeignSub)).not.toContain('Hidden Support Worker')

    // Reading fellow channel-member via get_bot did NOT grant direct message_bot permission!
    expect(results.subMessageSiblingAfterGet.isError).toBe(true)

    // 5. Live metadata & live running status updates: rename section, delete temp group, rename parent, hold supportBot busy!
    await manager.api.renameGroup(supportGroupId, 'Customer Care')
    await manager.api.deleteGroup(tempGroupId)
    await manager.api.update(leadId, { name: 'Triage Commander' })

    const holdPrompt = manager.api.prompt(supportBotId, 'HOLD_SUPPORT_BUSY')
    await supportRunning
    // Enqueue a second message while busy so queuedCount > 0 is also verified!
    await manager.api.prompt(supportBotId, 'QUEUED_WHILE_BUSY')

    await manager.api.prompt(lead.id, 'RUN_GET_BOT_AFTER_LIVE_UPDATES')
    await waitFor(() => results.afterSupportRunning, (v) => Boolean(v))

    holdControl.release?.()
    await holdPrompt

    expect((results.afterRenameChild.details as { bot: BotProfileSnapshot }).bot).toMatchObject({
      parentBotId: leadId,
      parentBotName: 'Triage Commander',
      section: 'Customer Care',
      sectionId: supportGroupId,
    })
    expect(results.afterRenameChild.text).toContain(`parent: Triage Commander (${leadId})`)

    expect((results.afterDeleteGroupTemp.details as { bot: BotProfileSnapshot }).bot).toMatchObject({
      section: 'Ungrouped',
      sectionId: null,
    })

    const runningSupport = (results.afterSupportRunning.details as { bot: BotProfileSnapshot }).bot
    expect(runningSupport.state).toBe('running')
    expect(runningSupport.busy).toBe(true)
    expect(runningSupport.queuedCount).toBeGreaterThanOrEqual(1)
    expect(results.afterSupportRunning.text).toContain('- State: running')

    // 6. Pi + CLI MCP bridge parity: expose get_bot via BotMcpBridgeServer and verify tools/list + tools/call.
    const mcpBridge = createBotMcpBridgeServer()
    closeables.push(() => mcpBridge.close())
    const mcpRegistry = new BotToolRegistry()
    registerSubBotTools(mcpRegistry, {
      createSubBot: async () => ({ ok: false, code: 'error', reason: 'unused' }),
      getBotStatus: async () => ({ ok: false, code: 'not_found', reason: 'unused' }),
      listBots: async () => ({ ok: true, bots: [] }),
      getBot: async ({ callerBotId, targetBotId }) => {
        const allBots = db.listBots()
        const groups = db.listGroups()
        const q = queryBotForGet({ callerBotId, targetBotId, bots: allBots, groups })
        if (!q.ok) return { ok: false, code: q.code, reason: q.reason }
        return {
          ok: true,
          bot: {
            id: q.bot.id,
            name: q.bot.name,
            about: q.bot.about,
            botKind: q.bot.botKind,
            parentBotId: q.bot.parentBotId,
            parentBotName: q.bot.parentBotName,
            depth: q.bot.depth,
            relationship: q.bot.relationship,
            section: q.bot.section,
            sectionId: q.bot.sectionId,
            backend: q.bot.backend,
            cliHarnessId: q.bot.cliHarnessId,
            cliModel: q.bot.cliModel,
            cliReasoningEffort: q.bot.cliReasoningEffort,
            state: 'idle',
            busy: false,
            compacting: false,
            waitingApproval: false,
            lastMessage: q.bot.lastMessage,
            lastMessageAt: q.bot.lastMessageAt,
            unread: q.bot.unread,
            queuedCount: 0,
            model: q.bot.model,
          },
        }
      },
      stopSubBot: async () => ({ ok: false, code: 'not_found', reason: 'unused' }),
    })
    const binding = await mcpBridge.registerSession({
      botId: leadId,
      getBotName: () => 'Triage Commander',
      homeDir: path.join(dataDir, 'bots', leadId),
      registry: mcpRegistry,
      getProfileIdentity: defaultBotProfileIdentity,
      emit: () => undefined,
    })
    closeables.push(() => binding.revoke())

    const rpc = async (method: string, params?: unknown) => {
      const res = await fetch(binding.endpointUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${binding.token}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      })
      expect(res.status).toBe(200)
      return (await res.json()) as { result?: Record<string, unknown> }
    }

    const listed = await rpc('tools/list')
    const mcpTools = (listed.result?.tools as Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>) ?? []
    const mcpGetBot = mcpTools.find((t) => t.name === 'get_bot')
    expect(mcpGetBot).toBeDefined()
    expect(mcpGetBot?.description).toContain('full public profile')
    expect(mcpGetBot?.inputSchema).toMatchObject({
      type: 'object',
      required: ['botId'],
      additionalProperties: false,
    })

    const mcpOk = await rpc('tools/call', { name: 'get_bot', arguments: { botId: supportBotId } })
    expect(mcpOk.result?.isError).toBeFalsy()
    const mcpOkText = ((mcpOk.result?.content as Array<{ text?: string }>)?.[0]?.text) ?? ''
    expect(mcpOkText).toContain('FULL_ABOUT_BEYOND_500_MARKER')
    expect(mcpOkText).toContain('Customer Care')
    expect(mcpOkText).not.toContain('GET_BOT_PRIVATE_RULE_991')

    const mcpDenied = await rpc('tools/call', { name: 'get_bot', arguments: { botId: foreignSubBotId } })
    expect(mcpDenied.result?.isError).toBe(true)
    const mcpDeniedText = ((mcpDenied.result?.content as Array<{ text?: string }>)?.[0]?.text) ?? ''
    expect(mcpDeniedText).toBe(`Bot "${foreignSubBotId}" was not found or is not visible to this bot.`)
  })
})
