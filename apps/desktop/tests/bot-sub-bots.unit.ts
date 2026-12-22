import { existsSync, promises as fs } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { toolSummary, type AgentChatEvent, type AgentModelInfo } from '../src/shared/agentChat'
import {
  DEFAULT_BOT_MAX_SUB_BOT_DEPTH,
  parseBotAgentsMd,
  renderBotAgentsMd,
  renderBotPersonaPrompt,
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
import { createBotsApi } from '../src/main/bots'
import { BOTS_SCHEMA_VERSION, openBotsDb } from '../src/main/botsDb'
import {
  canBotManageDescendant,
  canBotMessageTarget,
  canCreateSubBot,
  formatSubBotSettleSummary,
  getBotDepth,
  isDescendantBot,
  listDescendantBots,
  parseCreateBotModelArg,
} from '../src/main/botSubBots'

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
    personaPrompt: string
    sessionOptions: CreateChatSessionOptions
    emit: (event: AgentChatSessionEvent) => void
    callTool: (toolName: string, args: Record<string, unknown>, toolCallId?: string) => Promise<FakeToolResult>
    aborted: () => boolean
  }) => Promise<void> | void
  onAbort?: (sessionId: string) => void
}) {
  const createdSessions: CreateChatSessionOptions[] = []
  const promptCalls: Array<{ sessionId: string; message: string; personaPrompt: string }> = []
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
      let currentPersona = sessionOptions.personaPrompt ?? ''
      let streaming = false
      let aborted = false
      const listeners = new Set<(event: AgentChatSessionEvent) => void>()
      const emit = (event: AgentChatSessionEvent) => {
        for (const listener of listeners) listener(event)
      }
      const sessionFile = sessionOptions.sessionDir
        ? path.join(sessionOptions.sessionDir, `2026-12-20T00-00-00-000Z_${sessionId}.jsonl`)
        : undefined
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
          promptCalls.push({ sessionId, message, personaPrompt: currentPersona })
          try {
            if (options.onPrompt) {
              await options.onPrompt({
                sessionId,
                message,
                personaPrompt: currentPersona,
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
        setPersonaPrompt(next) {
          currentPersona = next
        },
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
    instructions: '',
    model: null,
    reasoningEffort: null,
    settings: {
      compaction: { enabled: true, reserveTokens: null, keepRecentTokens: 8_000 },
      resumeCompactIdleMs: 1_800_000,
      resumeCompactMinTokens: 20_000,
      proactiveIdleCompact: false,
      showThinkingAndTools: false,
    },
    piSessionFile: null,
    greeted: false,
    lastMessage: null,
    lastMessageAt: null,
    unread: 0,
  }
}

describe('Schema v4 parentage migration and agents.md parent frontmatter', () => {
  it('creates schema v4 with parent_bot_id, lists children, and sets NULL when a parent is deleted', async () => {
    const dataDir = await makeTempDir()
    const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    closeables.push(() => db.close())

    expect(db.getSchemaVersion()).toBe(BOTS_SCHEMA_VERSION)
    expect(BOTS_SCHEMA_VERSION).toBe(6)

    db.insertBot(makeDbBotRecord('parent-1', 'Parent', null))
    db.insertBot(makeDbBotRecord('child-1', 'Child One', 'parent-1'))
    db.insertBot(makeDbBotRecord('grand-1', 'Grandchild', 'child-1'))

    expect(db.getBot('parent-1')?.parentBotId).toBeNull()
    expect(db.getBot('child-1')?.parentBotId).toBe('parent-1')
    expect(db.listChildBots('parent-1').map((b) => b.id)).toEqual(['child-1'])
    expect(db.listChildBots('child-1').map((b) => b.id)).toEqual(['grand-1'])

    // Deleting a parent must succeed under PRAGMA foreign_keys = ON and detach its children cleanly.
    expect(db.deleteBot('parent-1')).toBe(true)
    expect(db.getBot('parent-1')).toBeNull()
    expect(db.getBot('child-1')?.parentBotId).toBeNull()
    expect(db.getBot('grand-1')?.parentBotId).toBe('child-1')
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
    expect(db.getSchemaVersion()).toBe(6)
    expect(db.getBot('legacy-1')).toMatchObject({ id: 'legacy-1', name: 'Legacy Bot', parentBotId: null })

    db.insertBot(makeDbBotRecord('legacy-child-1', 'Legacy Child', 'legacy-1'))
    expect(db.listChildBots('legacy-1').map((b) => b.id)).toEqual(['legacy-child-1'])
  })

  it('round-trips optional parent frontmatter in agents.md without altering top-level bot output', () => {
    const topLevel = renderBotAgentsMd({
      id: 'root-1',
      name: 'Root',
      createdAt: Date.UTC(2026, 11, 20),
      instructions: 'Lead.',
      parentBotId: null,
    })
    expect(topLevel).not.toContain('parent:')
    const parsedTop = parseBotAgentsMd(topLevel)
    expect('parentBotId' in parsedTop).toBe(false)

    const child = renderBotAgentsMd({
      id: 'child-1',
      name: 'Worker',
      createdAt: Date.UTC(2026, 11, 20),
      instructions: 'Do work.',
      parentBotId: 'root-1',
      model: { provider: 'standin', id: 'alt-model' },
    })
    expect(child).toContain('parent: root-1')
    expect(parseBotAgentsMd(child)).toEqual({
      id: 'child-1',
      name: 'Worker',
      created: '2026-12-20',
      parentBotId: 'root-1',
      model: { provider: 'standin', id: 'alt-model' },
      instructions: 'Do work.',
    })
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
    expect(DEFAULT_BOT_MAX_SUB_BOT_DEPTH).toBe(2)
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

  it('enforces the 2-level sub-bot creation depth cap', () => {
    expect(canCreateSubBot('root-a', tree)).toEqual({ allowed: true, callerDepth: 0, nextDepth: 1 })
    expect(canCreateSubBot('child-a1', tree)).toEqual({ allowed: true, callerDepth: 1, nextDepth: 2 })
    const denied = canCreateSubBot('grand-a1', tree)
    expect(denied).toMatchObject({ allowed: false, code: 'depth_cap' })
    expect(canCreateSubBot('missing', tree)).toMatchObject({ allowed: false, code: 'not_found' })
  })

  it('enforces descendant-only inspect/stop access and lists direct children or all descendants', () => {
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
    expect(canBotManageDescendant('root-a', 'grand-a1', tree, 'inspect')).toEqual({ allowed: true })
    expect(canBotManageDescendant('root-a', 'root-a', tree, 'stop')).toMatchObject({ allowed: false, code: 'access_denied' })
    expect(canBotManageDescendant('root-a', 'root-b', tree, 'stop')).toMatchObject({ allowed: false, code: 'access_denied' })
    expect(canBotManageDescendant('root-a', 'child-b1', tree, 'stop')).toMatchObject({ allowed: false, code: 'access_denied' })
    expect(canBotManageDescendant('child-a1', 'root-a', tree, 'inspect')).toMatchObject({ allowed: false, code: 'access_denied' })
    expect(canBotManageDescendant('child-a1', 'child-a2', tree, 'stop')).toMatchObject({ allowed: false, code: 'access_denied' })
  })

  it('enforces descendant-only messaging for sub-bots while preserving top-level peer messaging', () => {
    // Top-level peers and own descendants allowed.
    expect(canBotMessageTarget('root-a', 'root-b', tree)).toEqual({ allowed: true })
    expect(canBotMessageTarget('root-a', 'child-a1', tree)).toEqual({ allowed: true })
    expect(canBotMessageTarget('root-a', 'grand-a1', tree)).toEqual({ allowed: true })
    expect(canBotMessageTarget('child-a1', 'grand-a1', tree)).toEqual({ allowed: true })

    // Cross-parent sub-bot messaging denied.
    expect(canBotMessageTarget('root-a', 'child-b1', tree)).toMatchObject({ allowed: false, code: 'access_denied' })
    // Sub-bot cannot message parent, sibling, or top-level peer.
    expect(canBotMessageTarget('child-a1', 'root-a', tree)).toMatchObject({ allowed: false, code: 'access_denied' })
    expect(canBotMessageTarget('child-a1', 'child-a2', tree)).toMatchObject({ allowed: false, code: 'access_denied' })
    expect(canBotMessageTarget('child-a1', 'root-b', tree)).toMatchObject({ allowed: false, code: 'access_denied' })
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

    const prompt = renderBotPersonaPrompt({
      name: 'Parent',
      instructions: 'Coordinate.',
      childBots: [{ id: 'c1', name: 'Helper' }],
      activeSystemOrigin: { source: 'sub-bot-settle', label: 'Sub-bot Helper', hops: 2, maxHops: 5 },
    })
    expect(prompt).toContain('## Sub-bots and monitoring')
    expect(prompt).toContain('create_bot')
    expect(prompt).toContain('Helper (id: c1)')
    expect(prompt).toContain('## Active turn: system notification')
    expect(prompt).not.toContain('Active turn: replying to a bot-origin message')
  })
})

describe('Sub-bots manager integration: create_bot, monitoring, stop_bot, notify-on-settle, and guardrails', () => {
  it('enforces approval on create_bot (including full mode), persists always grants, and enforces the 2-level depth cap before prompting', async () => {
    const dataDir = await makeTempDir()
    const events: Array<AppEvents['bots:event']> = []
    const settledWaiters: Array<() => void> = []
    const waitSettled = () => new Promise<void>((resolve) => settledWaiters.push(resolve))
    const waitApproval = () =>
      new Promise<Extract<AgentChatEvent, { type: 'approval' }>>((resolve) => {
        const check = () => {
          const found = [...events].reverse().find((e) => e.event.type === 'approval')
          if (found && found.event.type === 'approval') resolve(found.event)
          else setTimeout(check, 5)
        }
        check()
      })

    const toolResults: Record<string, FakeToolResult> = {}
    let childId = ''
    let grandchildId = ''

    const fake = createFakeBotBackend({
      onPrompt: async ({ sessionId, message, emit, callTool }) => {
        if (message.includes('CREATE_CHILD')) {
          const res = await callTool('create_bot', {
            name: 'Child Worker',
            instructions: 'Run focused tasks.',
            model: 'standin/alt-model',
          })
          toolResults[message] = res
          const bot = (res.details as { bot?: { id: string } } | undefined)?.bot
          if (bot?.id) childId = bot.id
        } else if (message.includes('CREATE_GRANDCHILD')) {
          const res = await callTool('create_bot', {
            name: 'Grandchild Worker',
            instructions: 'Leaf task runner.',
          })
          toolResults[message] = res
          const bot = (res.details as { bot?: { id: string } } | undefined)?.bot
          if (bot?.id) grandchildId = bot.id
        } else if (message.includes('CREATE_TOO_DEEP')) {
          toolResults[message] = await callTool('create_bot', {
            name: 'Too Deep Bot',
            instructions: 'Should be blocked.',
          })
        } else if (message.includes('LIST_READONLY')) {
          toolResults[message] = await callTool('list_bots', { includeDescendants: true })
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

    const root = await manager.api.create({ name: 'Root Lead', instructions: 'Delegate work.' })

    // 1. Even in full access mode, create_bot requires approval. Deny blocks creation.
    const denyWait = waitSettled()
    await manager.api.prompt(root.id, 'CREATE_CHILD_DENY')
    const denyApproval = await waitApproval()
    expect(denyApproval.tool).toBe('create_bot')
    await manager.api.answer(denyApproval.requestId, 'deny')
    await denyWait
    expect(toolResults.CREATE_CHILD_DENY.blocked).toBe(true)
    expect((await manager.api.list()).bots).toHaveLength(1)
    expect(activityLog('bot')).toHaveLength(0)

    // 2. Allow creates child bot with DB row, home folder, agents.md, and activity audit.
    const allowWait = waitSettled()
    await manager.api.prompt(root.id, 'CREATE_CHILD_ALLOW')
    const allowApproval = await waitApproval()
    await manager.api.answer(allowApproval.requestId, 'once')
    await allowWait
    expect(childId).toMatch(/^child-worker-[0-9a-f]{6}$/)
    const childAgentsPath = path.join(dataDir, 'bots', childId, 'agents.md')
    expect(existsSync(childAgentsPath)).toBe(true)
    expect(parseBotAgentsMd(await fs.readFile(childAgentsPath, 'utf8'))).toMatchObject({
      id: childId,
      name: 'Child Worker',
      parentBotId: root.id,
      instructions: 'Run focused tasks.',
      model: { provider: 'standin', id: 'alt-model' },
    })
    expect(activityLog('bot', root.id).some((entry) => entry.label.includes('Create sub-bot') && entry.ok)).toBe(true)

    // 3. Depth 1 child can create depth 2 grandchild (approval allowed).
    await manager.api.prompt(childId, 'CREATE_GRANDCHILD')
    const grandApproval = await waitApproval()
    await manager.api.answer(grandApproval.requestId, 'once')
    await waitFor(() => grandchildId, (id) => Boolean(id))

    // 4. Depth 2 grandchild is BLOCKED before any approval card is shown.
    const approvalsBeforeTooDeep = events.filter((e) => e.event.type === 'approval').length
    await manager.api.prompt(grandchildId, 'CREATE_TOO_DEEP')
    await waitFor(() => toolResults.CREATE_TOO_DEEP, (res) => Boolean(res))
    expect(toolResults.CREATE_TOO_DEEP.blocked).toBe(true)
    expect(toolResults.CREATE_TOO_DEEP.text).toMatch(/depth/i)
    expect(events.filter((e) => e.event.type === 'approval').length).toBe(approvalsBeforeTooDeep)

    // 5. list_bots works without prompting.
    const approvalsBeforeList = events.filter((e) => e.event.type === 'approval').length
    await manager.api.prompt(root.id, 'LIST_READONLY')
    await waitFor(() => toolResults.LIST_READONLY, (res) => Boolean(res))
    expect(events.filter((e) => e.event.type === 'approval').length).toBe(approvalsBeforeList)
    expect(toolResults.LIST_READONLY.isError).toBe(false)
    expect(toolResults.LIST_READONLY.text).toContain('Child Worker')
    expect(toolResults.LIST_READONLY.text).toContain('Grandchild Worker')
  })

  it('monitors running/idle state via bot_status and list_bots, gates stop_bot behind approval, and blocks non-descendants', async () => {
    const dataDir = await makeTempDir()
    const events: Array<AppEvents['bots:event']> = []
    const waitApproval = (toolName: string) =>
      new Promise<Extract<AgentChatEvent, { type: 'approval' }>>((resolve) => {
        const check = () => {
          const found = [...events].reverse().find((e) => e.event.type === 'approval' && e.event.tool === toolName)
          if (found && found.event.type === 'approval') resolve(found.event)
          else setTimeout(check, 5)
        }
        check()
      })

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
          results.stopDenied = await callTool('stop_bot', { botId: childId })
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

    const parentA = await manager.api.create({ name: 'Parent A', instructions: '' })
    const parentB = await manager.api.create({ name: 'Parent B', instructions: '' })
    const childA = await manager.api.create({ name: 'Child A', instructions: '', parentBotId: parentA.id })
    const childB = await manager.api.create({ name: 'Child B', instructions: '', parentBotId: parentB.id })
    childId = childA.id
    otherChildId = childB.id

    // Start live child run.
    await manager.api.prompt(childA.id, 'LONG_TASK')
    await childRunning

    // Parent A inspects, denies stop, approves stop, tries stopping idle, tries stopping/inspecting Parent B's child.
    await manager.api.prompt(parentA.id, 'INSPECT_AND_STOP')
    const stopDenyPrompt = await waitApproval('stop_bot')
    await manager.api.answer(stopDenyPrompt.requestId, 'deny')

    const stopAllowPrompt = await waitFor(
      () => events.filter((e) => e.event.type === 'approval' && e.event.tool === 'stop_bot'),
      (list) => list.length >= 2,
    )
    const secondStop = stopAllowPrompt[1].event
    if (secondStop.type !== 'approval') throw new Error('Expected approval event')
    await manager.api.answer(secondStop.requestId, 'once')

    const stopIdlePrompt = await waitFor(
      () => events.filter((e) => e.event.type === 'approval' && e.event.tool === 'stop_bot'),
      (list) => list.length >= 3,
    )
    const thirdStop = stopIdlePrompt[2].event
    if (thirdStop.type !== 'approval') throw new Error('Expected approval event')
    await manager.api.answer(thirdStop.requestId, 'once')

    await waitFor(() => results.statusOther, (val) => Boolean(val))

    expect(results.statusRunning.text).toContain('State: running')
    expect(results.listRunning.text).toContain('running')
    expect(results.stopDenied.blocked).toBe(true)
    expect(results.stopAllowed.text).toContain('Stopped live run')
    expect(results.statusAfterStop.text).toContain('State: idle')
    expect(results.stopIdle.text).toContain('already idle')
    expect(results.stopOther.blocked).toBe(true)
    expect(results.stopOther.text).toMatch(/not a descendant/i)
    expect(results.statusOther.blocked).toBe(true)
    // Non-descendant stop_bot must NOT trigger a 4th approval card.
    expect(events.filter((e) => e.event.type === 'approval' && e.event.tool === 'stop_bot')).toHaveLength(3)

    // Aborted child run must NOT auto-notify its parent.
    await new Promise((resolve) => setTimeout(resolve, 60))
    const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    closeables.push(() => db.close())
    expect(db.listMessages(parentA.id).some((m) => m.role === 'system' && m.payload.includes('sub-bot-settle'))).toBe(false)
  })

  it('auto-notifies parent via system-origin message on child settle and enforces guards on settle notifications', async () => {
    const dataDir = await makeTempDir()
    const parentSystemMessages: string[] = []
    let childId = ''

    const fake = createFakeBotBackend({
      onPrompt: async ({ sessionId, message, personaPrompt, emit, callTool }) => {
        if (sessionId.startsWith('lead-') && message.includes('DISPATCH')) {
          await callTool('message_bot', { botId: childId, text: 'Run smoke audit.' })
          emit({ type: 'text', delta: 'Delegated to child.' })
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
          return
        }
        if (sessionId === childId) {
          emit({ type: 'text', delta: 'AUDIT_RESULT: all green.' })
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
          return
        }
        if (message.includes('AUDIT_RESULT: all green.')) {
          expect(personaPrompt).toContain('Active turn: system notification')
          parentSystemMessages.push(message)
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

    const lead = await manager.api.create({ name: 'Lead', instructions: '' })
    const worker = await manager.api.create({ name: 'Worker', instructions: '', parentBotId: lead.id })
    childId = worker.id

    await manager.api.prompt(lead.id, 'DISPATCH')
    await waitFor(() => parentSystemMessages.length, (n) => n >= 1)

    expect(parentSystemMessages[0]).toContain('System message (Sub-bot Worker)')
    expect(parentSystemMessages[0]).toContain('AUDIT_RESULT: all green.')

    const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    closeables.push(() => db.close())
    const sysRow = db.listMessages(lead.id).find((m) => m.role === 'system' && m.payload.includes('sub-bot-settle'))
    expect(sysRow).toBeDefined()
    const payload = JSON.parse(sysRow!.payload) as {
      origin?: { kind: string; source?: string; label?: string }
      chain?: { hops: number; path: string[] }
    }
    expect(payload.origin).toEqual({
      kind: 'system',
      source: 'sub-bot-settle',
      label: 'Sub-bot Worker',
    })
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
    const target = await budgetManager.api.create({ name: 'Monitor Target', instructions: '' })
    await budgetManager.api.prompt(target.id, 'Alert 1', { origin: { kind: 'system', label: 'Monitor' } })
    await expect(
      budgetManager.api.prompt(target.id, 'Alert 2', { origin: { kind: 'system', label: 'Monitor' } }),
    ).rejects.toThrow(/budget/i)
  })
})
