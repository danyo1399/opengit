import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentModelInfo, MessageOrigin } from '../src/shared/agentChat'
import {
  BOT_TEAM_CARD_TOOL_NAMES,
  BotTeamCardError,
  MAX_TEAM_CARD_WAKE_CHARS,
  TEAM_CARD_MENTION_ORIGIN_SOURCE,
  TEAM_CARD_WATCH_ORIGIN_SOURCE,
  formatTeamCardEventSummary,
  formatTeamCardWakeMessage,
  formatTeamCardWakeOriginLabel,
  getHighestCardNotificationReason,
  replayTeamCardEvents,
  resolveTeamCardWakeMeta,
  type BotTeamCardWakeItem,
} from '../src/shared/botCards'
import {
  DEFAULT_BOT_TEAM_MAX_FANOUT,
  TEAM_BROADCAST_ALL_TOKEN,
  extractTeamMentionTokens,
  isTeamBroadcastAllToken,
  projectTeamMessageText,
  resolveExplicitTeamMention,
  resolveTeamCardCommentMentions,
  resolveTeamDisplayName,
  resolveTeamMemberAttribution,
  resolveTeamMemberSlug,
  resolveTeamMessageMentions,
  splitMarkdownCodeSegments,
} from '../src/shared/botMentions'
import * as botTeams from '../src/shared/botTeams'
import {
  BOT_INBOX_PAYLOAD_VERSION,
  BOT_INBOX_QUEUE_NAME,
  formatQueuedOriginLabel,
  inboxPromptKindFromOrigin,
  isBotInboxItem,
  type BotInboxItem,
} from '../src/shared/botInbox'
import {
  BOT_ROOT_TRIGGER_KINDS,
  BOT_TURN_CAUSE_KINDS,
  formatCauseKindLabel,
  formatTriggerKindLabel,
} from '../src/shared/botMetrics'
import { parseExchangeForInspector } from '../src/shared/botAiExchanges'
import {
  renderBotAgentsMd,
  renderBotTurnInstructions,
  resetsIdleCompactionAnchor,
  type BotCompactionResult,
} from '../src/shared/bots'
import { classifyBotCompletionCategory } from '../src/shared/notifications'
import { activityLog, clearActivity } from '../src/main/activity'
import type {
  AgentChatSessionEvent,
  AgentChatSessionHandle,
  AgentSessionContextStats,
  AiBackend,
  CreateChatSessionOptions,
} from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { BOTS_MIGRATIONS, BOTS_SCHEMA_VERSION, openBotsDb, type BotsDb } from '../src/main/botsDb'
import { BotToolRegistry, defaultBotProfileIdentity } from '../src/main/botToolRegistry'
import { createBotTeamCardsService } from '../src/main/botTeamCards'
import { registerTeamCardBotTools } from '../src/main/botTeamCardTools'
import { createSharedOpengitDb } from '../src/main/db/opengitDb'
import { migrateDatabase } from '../src/main/db/migrator'
import { configureSqliteConnection, openSqliteConnection } from '../src/main/db/sqlite'
import { createEventBus } from '../src/main/events'
import { createQueuesService } from '../src/main/queues'

const tempDirs: string[] = []
const closeables: Array<() => Promise<void> | void> = []

async function makeTempDir(prefix = 'opengit-card-mentions-unit-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const close of closeables.splice(0).reverse()) {
    await close()
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

const TEST_MODEL: AgentModelInfo = {
  provider: 'standin',
  providerName: 'Stand-in',
  id: 'stand-in',
  name: 'Stand-in Model',
  images: false,
  reasoning: false,
}

function seedBot(
  store: BotsDb,
  opts: {
    id: string
    name: string
    parentBotId?: string | null
    model?: { provider: string; id: string } | null
  },
) {
  const ts = Date.now()
  store.insertBot({
    id: opts.id,
    name: opts.name,
    parentBotId: opts.parentBotId ?? null,
    createdAt: ts,
    updatedAt: ts,
    about: `${opts.name} role`,
    model: opts.model !== undefined ? opts.model : { provider: TEST_MODEL.provider, id: TEST_MODEL.id },
    reasoningEffort: 'medium',
    settings: { showThinkingAndTools: false },
    piSessionFile: null,
    greeted: false,
    lastMessage: '',
    lastMessageAt: null,
    unread: 0,
  })
  return store.getBot(opts.id)!
}

function createFakeBackend(options: {
  models?: AgentModelInfo[]
  onPrompt?: (
    prompt: string,
    emit: (event: AgentChatSessionEvent) => void,
    sessionOptions: CreateChatSessionOptions,
  ) => Promise<void> | void
} = {}) {
  const receivedPrompts: Array<{ sessionId?: string; message: string }> = []
  const models = options.models ?? [TEST_MODEL]

  const backend: AiBackend = {
    async listCatalogProviders() {
      return []
    },
    async listAvailableModels() {
      return models
    },
    async listChatModels() {
      return models
    },
    async resolveModel(preferred) {
      if (preferred) {
        return models.find((m) => m.provider === preferred.provider && m.id === preferred.id) ?? null
      }
      return models[0] ?? null
    },
    async complete() {
      throw new Error('not implemented')
    },
    async runReadOnlyTask() {
      throw new Error('not implemented')
    },
    async syncSettings() {},
    shutdown() {},
    async createChatSession(sessionOptions) {
      let currentModel =
        (sessionOptions.preferredModel
          ? models.find(
              (m) =>
                m.provider === sessionOptions.preferredModel!.provider &&
                m.id === sessionOptions.preferredModel!.id,
            )
          : undefined) ??
        models[0] ??
        null
      let streaming = false
      const listeners = new Set<(event: AgentChatSessionEvent) => void>()
      const emit = (event: AgentChatSessionEvent) => {
        for (const listener of listeners) listener(event)
      }
      const sessionFile = sessionOptions.sessionFile

      const handle: AgentChatSessionHandle = {
        get model() {
          return currentModel
        },
        get reasoningEffort() {
          return sessionOptions.reasoningEffort ?? 'medium'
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
        async syncModel(preferred) {
          if (preferred) {
            currentModel =
              models.find((m) => m.provider === preferred.provider && m.id === preferred.id) ??
              currentModel
          }
        },
        async setModel() {
          return currentModel ?? TEST_MODEL
        },
        setReasoningEffort() {
          return sessionOptions.reasoningEffort ?? 'medium'
        },
        getContextStats(): AgentSessionContextStats {
          return {
            estimatedTokens: 100,
            alreadyCompacted: false,
            hasHistory: Boolean(sessionFile && existsSync(sessionFile)),
          }
        },
        async compact(): Promise<BotCompactionResult> {
          return { summary: 'ok', tokensBefore: 100 }
        },
        async prompt(message) {
          receivedPrompts.push({ sessionId: sessionOptions.sessionId, message })
          streaming = true
          try {
            if (options.onPrompt) {
              await options.onPrompt(message, emit, sessionOptions)
            } else {
              emit({ type: 'text', delta: 'Acknowledged.' })
              emit({ type: 'message_end' })
            }
          } finally {
            streaming = false
            emit({ type: 'settled', aborted: false })
          }
        },
        async steer(message) {
          receivedPrompts.push({ sessionId: sessionOptions.sessionId, message })
          emit({ type: 'steer_delivered' })
        },
        clearQueue() {},
        async abort() {
          streaming = false
          emit({ type: 'settled', aborted: true })
        },
        async dispose() {
          listeners.clear()
        },
      }
      return handle
    },
  }

  return { backend, receivedPrompts }
}

async function waitForCondition(fn: () => boolean | Promise<boolean>, timeoutMs = 8_000): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`)
}

describe('Shared botMentions.ts module extraction & backwards-compatible botTeams.ts re-exports (#247)', () => {
  it('re-exports identical symbol references from botTeams.ts with zero breaking changes', () => {
    expect(botTeams.DEFAULT_BOT_TEAM_MAX_FANOUT).toBe(DEFAULT_BOT_TEAM_MAX_FANOUT)
    expect(botTeams.TEAM_BROADCAST_ALL_TOKEN).toBe(TEAM_BROADCAST_ALL_TOKEN)
    expect(botTeams.isTeamBroadcastAllToken).toBe(isTeamBroadcastAllToken)
    expect(botTeams.splitMarkdownCodeSegments).toBe(splitMarkdownCodeSegments)
    expect(botTeams.extractTeamMentionTokens).toBe(extractTeamMentionTokens)
    expect(botTeams.resolveExplicitTeamMention).toBe(resolveExplicitTeamMention)
    expect(botTeams.resolveTeamMessageMentions).toBe(resolveTeamMessageMentions)
    expect(botTeams.resolveTeamCardCommentMentions).toBe(resolveTeamCardCommentMentions)
    expect(botTeams.resolveTeamDisplayName).toBe(resolveTeamDisplayName)
    expect(botTeams.resolveTeamMemberSlug).toBe(resolveTeamMemberSlug)
    expect(botTeams.resolveTeamMemberAttribution).toBe(resolveTeamMemberAttribution)
    expect(botTeams.projectTeamMessageText).toBe(projectTeamMessageText)
  })

  it('exports splitMarkdownCodeSegments cleanly separating inline code spans and fenced blocks for #259 reuse', () => {
    const src = [
      'Ping @qa-bot and check `@ghost` and ``code ` @fake ``.',
      '```ts',
      'const handle = "@not-a-mention"',
      '```',
      'Then ping @docs-bot.',
      '~~~',
      '@also-code',
      '~~~',
    ].join('\n')
    const segments = splitMarkdownCodeSegments(src)
    expect(segments.map((s) => s.text).join('')).toBe(src)
    const codeText = segments
      .filter((s) => s.isCode)
      .map((s) => s.text)
      .join('\n')
    const plainText = segments
      .filter((s) => !s.isCode)
      .map((s) => s.text)
      .join('\n')
    expect(codeText).toContain('`@ghost`')
    expect(codeText).toContain('@not-a-mention')
    expect(codeText).toContain('@also-code')
    expect(plainText).toContain('@qa-bot')
    expect(plainText).toContain('@docs-bot')
    expect(plainText).not.toContain('@ghost')
    expect(plainText).not.toContain('@not-a-mention')
  })

  it('enforces bot vs human-owner @<slug>, @all, solo-team, self-mention, code-span, and fan-out rules', () => {
    const leader = { id: 'bot-ldr-1', name: 'Team Leader', parentBotId: null }
    const qa = { id: 'bot-qa-2', name: 'QA Bot', parentBotId: leader.id }
    const docs = { id: 'bot-docs-3', name: 'Docs Helper', parentBotId: leader.id }
    const peer = { id: 'bot-peer-9', name: 'External Peer', parentBotId: null }
    const foreignSub = { id: 'bot-fsub-10', name: 'Foreign Worker', parentBotId: peer.id }
    const team = [leader, qa, docs]
    const allBots = [...team, peer, foreignSub]

    // Case-insensitive slug + deduplication preserving first-appearance order + ignored code/emails
    const okBot = resolveTeamCardCommentMentions({
      actorKind: 'bot',
      senderBotId: leader.id,
      text: 'Hey @QA-BOT and @docs-helper (cc @qa-bot), ignore `@ghost`, user@example.com, @@foo.\n```\n@nobody\n```',
      teamMembers: team,
      allBots,
    })
    expect(okBot.ok).toBe(true)
    if (okBot.ok) {
      expect(okBot.mentionAll).toBe(false)
      expect(okBot.mentions).toEqual([
        { botId: qa.id, nameAtSend: 'QA Bot' },
        { botId: docs.id, nameAtSend: 'Docs Helper' },
      ])
    }

    // Bot @all excludes self; rejected on solo team
    const botAll = resolveTeamCardCommentMentions({
      actorKind: 'bot',
      senderBotId: leader.id,
      text: 'Heads up @ALL',
      teamMembers: team,
      allBots,
    })
    expect(botAll.ok).toBe(true)
    if (botAll.ok) {
      expect(botAll.mentionAll).toBe(true)
      expect(botAll.mentions.map((m) => m.botId)).toEqual([qa.id, docs.id])
    }
    const soloBotAll = resolveTeamCardCommentMentions({
      actorKind: 'bot',
      senderBotId: leader.id,
      text: 'Anyone here? @all',
      teamMembers: [leader],
      allBots: [leader],
    })
    expect(soloBotAll.ok).toBe(false)
    if (!soloBotAll.ok) {
      expect(soloBotAll.code).toBe('invalid_args')
      expect(soloBotAll.reason).toMatch(/no other active members/i)
    }

    // Human-owner @all expands to ALL active team bots including leader (valid on solo-leader team!)
    const soloHumanAll = resolveTeamCardCommentMentions({
      actorKind: 'user',
      senderBotId: null,
      text: 'Please check this @all',
      teamMembers: [leader],
    })
    expect(soloHumanAll.ok).toBe(true)
    if (soloHumanAll.ok) {
      expect(soloHumanAll.mentionAll).toBe(true)
      expect(soloHumanAll.mentions).toEqual([{ botId: leader.id, nameAtSend: 'Team Leader' }])
    }

    // Human-owner mentioning leader + sub-bot has no self-mention restriction
    const humanMulti = resolveTeamCardCommentMentions({
      actorKind: 'user',
      senderBotId: null,
      text: '@team-leader and @qa-bot please review',
      teamMembers: team,
    })
    expect(humanMulti.ok).toBe(true)
    if (humanMulti.ok) {
      expect(humanMulti.mentions.map((m) => m.botId)).toEqual([leader.id, qa.id])
    }

    // Reject canonical bot ID (id !== slug), display name, quoted name, self-mention, external peer, foreign sub-bot
    const canonicalIdReject = resolveTeamCardCommentMentions({
      actorKind: 'user',
      senderBotId: null,
      text: `Ping @${qa.id}`,
      teamMembers: team,
    })
    expect(canonicalIdReject.ok).toBe(false)
    if (!canonicalIdReject.ok) {
      expect(canonicalIdReject.reason).toContain('@qa-bot')
    }

    const displayNameReject = resolveTeamCardCommentMentions({
      actorKind: 'user',
      senderBotId: null,
      text: 'Ping @QA Bot',
      teamMembers: team,
    })
    expect(displayNameReject.ok).toBe(false)
    if (!displayNameReject.ok) {
      expect(displayNameReject.reason).toContain('@qa-bot')
    }

    const quotedReject = resolveTeamCardCommentMentions({
      actorKind: 'user',
      senderBotId: null,
      text: 'Ping @"Docs Helper"',
      teamMembers: team,
    })
    expect(quotedReject.ok).toBe(false)
    if (!quotedReject.ok) {
      expect(quotedReject.reason).toContain('@docs-helper')
    }

    const selfReject = resolveTeamCardCommentMentions({
      actorKind: 'bot',
      senderBotId: qa.id,
      text: 'Check with @docs-helper and @qa-bot',
      teamMembers: team,
      allBots,
    })
    expect(selfReject.ok).toBe(false)
    if (!selfReject.ok) {
      expect(selfReject.code).toBe('self_message')
    }

    const peerHint = resolveTeamCardCommentMentions({
      actorKind: 'bot',
      senderBotId: leader.id,
      text: 'Ping @external-peer',
      teamMembers: team,
      allBots,
    })
    expect(peerHint.ok).toBe(false)
    if (!peerHint.ok) {
      expect(peerHint.code).toBe('access_denied')
      expect(peerHint.reason).toMatch(/message_bot/i)
    }

    const foreignNoLeak = resolveTeamCardCommentMentions({
      actorKind: 'bot',
      senderBotId: leader.id,
      text: 'Ping @foreign-worker',
      teamMembers: team,
      allBots,
    })
    expect(foreignNoLeak.ok).toBe(false)
    if (!foreignNoLeak.ok) {
      expect(foreignNoLeak.code).toBe('unknown_mention')
      expect(foreignNoLeak.reason).not.toMatch(/Foreign Worker|bot-fsub-10|External Peer/i)
    }

    // Legacy duplicate slug and unsluggable member rejection
    const legacyTeam = [
      leader,
      { id: 'dup-1', name: 'QA Bot', parentBotId: leader.id },
      { id: 'dup-2', name: 'QA-Bot', parentBotId: leader.id },
      { id: 'emoji-1', name: '🔥🔥🔥', parentBotId: leader.id },
    ]
    const dupRes = resolveTeamCardCommentMentions({
      actorKind: 'user',
      senderBotId: null,
      text: 'Hi @qa-bot',
      teamMembers: legacyTeam,
    })
    expect(dupRes.ok).toBe(false)
    if (!dupRes.ok) {
      expect(dupRes.code).toBe('ambiguous_mention')
    }
    const unsluggableRes = resolveTeamCardCommentMentions({
      actorKind: 'user',
      senderBotId: null,
      text: 'Hi @emoji-1',
      teamMembers: legacyTeam,
    })
    expect(unsluggableRes.ok).toBe(false)
    if (!unsluggableRes.ok) {
      expect(unsluggableRes.reason).toMatch(/rename/i)
    }

    // Fan-out cap (DEFAULT_BOT_TEAM_MAX_FANOUT = 10)
    const bigTeam = [
      leader,
      ...Array.from({ length: 11 }, (_, i) => ({
        id: `sub-${i + 1}`,
        name: `Worker ${i + 1}`,
        parentBotId: leader.id,
      })),
    ]
    const overCap = resolveTeamCardCommentMentions({
      actorKind: 'bot',
      senderBotId: leader.id,
      text: 'Broadcast @all',
      teamMembers: bigTeam,
    })
    expect(overCap.ok).toBe(false)
    if (!overCap.ok) {
      expect(overCap.code).toBe('fanout_cap')
    }
  })
})

describe('Schema v41->v42 migration, atomic validation, replay parity & rename-safe projection (#247)', () => {
  it.each([38, 39, 40, 41])(
    'non-destructively upgrades v%i bots.sqlite containing legacy comments to v42 with safe defaults and replay parity',
    async (startVersion) => {
      const dir = await makeTempDir()
      const dbPath = path.join(dir, 'bots.sqlite')
      const raw = openSqliteConnection(dbPath)
      configureSqliteConnection(raw)
      migrateDatabase(raw, {
        name: 'bots',
        migrations: BOTS_MIGRATIONS.slice(0, startVersion),
      })

      // Seed team leader, board, column, card, and legacy pre-v42 comment
      raw
        .prepare(
          `INSERT INTO bots (id, name, created_at, updated_at, about, greeted, unread)
           VALUES ('ldr-mig', 'Leader Mig', 1000, 1000, '', 0, 0)`,
        )
        .run()
      raw
        .prepare(
          `INSERT INTO bot_team_card_events (team_id, seq, type, actor_kind, actor_bot_id, actor_name_at_event, board_id, column_id, card_id, payload, at)
           VALUES
             ('ldr-mig', 1, 'board.created', 'user', NULL, 'You', 'brd-1', NULL, NULL, ?, 1001),
             ('ldr-mig', 2, 'card.created', 'user', NULL, 'You', 'brd-1', 'col-1', 'crd-1', ?, 1002),
             ('ldr-mig', 3, 'comment.added', 'user', NULL, 'You', 'brd-1', 'col-1', 'crd-1', ?, 1003)`,
        )
        .run(
          JSON.stringify({
            name: 'Legacy Board',
            description: '',
            color: null,
            columns: [{ id: 'col-1', name: 'To do', rank: 1024, color: null }],
          }),
          JSON.stringify({
            title: 'Legacy Card',
            description: '',
            labels: [],
            assignees: [],
            rank: 1024,
          }),
          JSON.stringify({
            commentId: 'cmt-legacy-1',
            body: 'Legacy plain comment without mentions',
          }),
        )
      raw
        .prepare(
          `INSERT INTO bot_team_boards (id, team_id, name, description, color, archived, version, created_at, updated_at, archived_at)
           VALUES ('brd-1', 'ldr-mig', 'Legacy Board', '', NULL, 0, 1, 1001, 1003, NULL)`,
        )
        .run()
      raw
        .prepare(
          `INSERT INTO bot_team_board_columns (id, team_id, board_id, name, rank, color, archived, version, created_at, updated_at, archived_at)
           VALUES ('col-1', 'ldr-mig', 'brd-1', 'To do', 1024, NULL, 0, 2, 1001, 1002, NULL)`,
        )
        .run()
      if (startVersion < 40) {
        raw
          .prepare(
            `INSERT INTO bot_team_cards (id, team_id, board_id, column_id, rank, title, description, labels_json, archived, version, created_at, updated_at, archived_at)
             VALUES ('crd-1', 'ldr-mig', 'brd-1', 'col-1', 1024, 'Legacy Card', '', '[]', 0, 1, 1002, 1003, NULL)`,
          )
          .run()
      } else {
        raw
          .prepare(
            `INSERT INTO bot_team_cards (id, team_id, board_id, column_id, rank, title, description, archived, version, created_at, updated_at, archived_at)
             VALUES ('crd-1', 'ldr-mig', 'brd-1', 'col-1', 1024, 'Legacy Card', '', 0, 1, 1002, 1003, NULL)`,
          )
          .run()
      }
      raw
        .prepare(
          `INSERT INTO bot_team_card_comments (id, team_id, board_id, card_id, author_kind, author_bot_id, author_name_at_event, body, created_at)
           VALUES ('cmt-legacy-1', 'ldr-mig', 'brd-1', 'crd-1', 'user', NULL, 'You', 'Legacy plain comment without mentions', 1003)`,
        )
        .run()
      raw.close()

      const upgraded = openBotsDb(dbPath)
      closeables.push(() => upgraded.close())
      expect(upgraded.getSchemaVersion()).toBe(42)
      expect(BOTS_SCHEMA_VERSION).toBe(42)

      const comments = upgraded.teamCards.listCardComments('ldr-mig', 'crd-1')
      expect(comments).toHaveLength(1)
      expect(comments[0]).toMatchObject({
        id: 'cmt-legacy-1',
        body: 'Legacy plain comment without mentions',
        mentions: [],
        mentionAll: false,
      })

      // Replay & rebuild parity
      const events = upgraded.teamCards.listAllEvents('ldr-mig')
      const replayed = replayTeamCardEvents(events)
      const snapshot = upgraded.teamCards.readProjectionSnapshot('ldr-mig')
      expect(snapshot.comments).toEqual(replayed.comments)
      const rebuilt = upgraded.teamCards.rebuildProjectionsFromEvents('ldr-mig')
      expect(upgraded.teamCards.readProjectionSnapshot('ldr-mig')).toEqual(rebuilt)
    },
  )

  it('persists canonical mentions/mentionAll, rejects invalid mentions atomically, preserves fan-out independence from passive watchers, and projects renames + deleted fallbacks', async () => {
    const dir = await makeTempDir()
    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    closeables.push(() => db.close())

    const leader = seedBot(db, { id: 'ldr-1', name: 'Lead Bot' })
    const qa = seedBot(db, { id: 'sub-qa', name: 'QA Bot', parentBotId: leader.id })
    const docs = seedBot(db, { id: 'sub-docs', name: 'Docs Bot', parentBotId: leader.id })

    const service = createBotTeamCardsService({ getDb: () => db })
    const board = service.createBoard({ kind: 'user', teamId: leader.id }, { name: 'Roadmap' })
    const card = service.createCard(
      { kind: 'user', teamId: leader.id },
      { boardId: board.board.id, columnId: board.columns[0].id, title: 'Ship mentions' },
    )
    // Docs Bot passively watches the card
    service.watchCard({ kind: 'bot', callerBotId: docs.id }, card.id)

    const seqBeforeInvalid = db.teamCards.getLatestSeq(leader.id)
    const pendingBeforeInvalid = db.teamCards.listPendingNotificationsForRecipient(docs.id)

    // Atomic rejection: unknown mention produces ZERO comment.added event and ZERO notifications!
    expect(() =>
      service.addComment(
        { kind: 'bot', callerBotId: leader.id },
        card.id,
        { body: 'Hey @qa-bot and @ghost check this' },
      ),
    ).toThrowError(BotTeamCardError)
    expect(db.teamCards.getLatestSeq(leader.id)).toBe(seqBeforeInvalid)
    expect(db.teamCards.listPendingNotificationsForRecipient(docs.id)).toEqual(pendingBeforeInvalid)
    expect(db.teamCards.listPendingNotificationsForRecipient(qa.id)).toEqual([])

    // Atomic rejection: bot self-mention produces ZERO event/notifications
    expect(() =>
      service.addComment(
        { kind: 'bot', callerBotId: qa.id },
        card.id,
        { body: 'Ping @qa-bot' },
      ),
    ).toThrowError(/self-mention/i)
    expect(db.teamCards.getLatestSeq(leader.id)).toBe(seqBeforeInvalid)

    // Valid comment mentioning @qa-bot (not watching) and @docs-bot (already watching) + inline code preserved
    const added = service.addComment(
      { kind: 'bot', callerBotId: leader.id },
      card.id,
      { body: 'Please review @QA-Bot and @docs-bot; literal `@qa-bot` stays verbatim.' },
    )
    expect(added.comment.mentionAll).toBe(false)
    expect(added.comment.mentions.map((m) => m.botId)).toEqual([qa.id, docs.id])
    expect(added.comment.body).toBe(
      'Please review @QA-Bot and @docs-bot; literal `@qa-bot` stays verbatim.',
    )

    // Outbox verification:
    // - QA Bot (mentioned only) gets 1 notification with reasons ['mention']
    // - Docs Bot (watcher + mentioned) gets ONE deduplicated notification with reasons ['watch', 'mention']
    const qaPending = db.teamCards.listPendingNotificationsForRecipient(qa.id)
    const docsPending = db.teamCards.listPendingNotificationsForRecipient(docs.id)
    expect(qaPending).toHaveLength(1)
    expect(qaPending[0].reasons).toEqual(['mention'])
    expect(docsPending).toHaveLength(1)
    expect(docsPending[0].reasons).toEqual(['watch', 'mention'])
    expect(qaPending[0].sourceKey).toBe(docsPending[0].sourceKey)

    // Human-owner @all comment mentions all 3 active team bots
    const humanAll = service.addComment(
      { kind: 'user', teamId: leader.id, userName: 'Dan' },
      card.id,
      { body: 'Owner broadcast @all please verify.' },
    )
    expect(humanAll.comment.mentionAll).toBe(true)
    expect(humanAll.comment.mentions.map((m) => m.botId).sort()).toEqual(
      [leader.id, qa.id, docs.id].sort(),
    )

    // Replay & rebuild parity with live SQLite projection
    const allEvents = db.teamCards.listAllEvents(leader.id)
    const replayed = replayTeamCardEvents(allEvents)
    const liveSnap = db.teamCards.readProjectionSnapshot(leader.id)
    expect(liveSnap).toEqual(replayed)
    const rebuilt = db.teamCards.rebuildProjectionsFromEvents(leader.id)
    expect(db.teamCards.readProjectionSnapshot(leader.id)).toEqual(rebuilt)

    // Rename QA Bot -> Quality Lead: projectedBody & mentions & history update live; raw body & code span stay immutable!
    db.updateBot(qa.id, { name: 'Quality Lead', updatedAt: Date.now() })
    const afterRename = service.getCard({ kind: 'user', teamId: leader.id }, card.id)
    const firstComment = afterRename.comments[0]
    expect(firstComment.body).toBe(
      'Please review @QA-Bot and @docs-bot; literal `@qa-bot` stays verbatim.',
    )
    expect(firstComment.projectedBody).toBe(
      'Please review @quality-lead and @docs-bot; literal `@qa-bot` stays verbatim.',
    )
    expect(firstComment.mentions[0]).toMatchObject({
      botId: qa.id,
      nameAtSend: 'QA Bot',
      displayName: 'Quality Lead',
      slug: 'quality-lead',
      mention: '@quality-lead',
      deleted: false,
    })
    const histAfterRename = service.getCardHistory({ kind: 'user', teamId: leader.id }, card.id)
    const commentHist = histAfterRename.events.find(
      (e) => e.type === 'comment.added' && (e.payload as { commentId: string }).commentId === firstComment.id,
    )
    expect(commentHist?.summary).toContain('@quality-lead')
    expect(commentHist?.summary).toContain('`@qa-bot`')

    // Delete Docs Bot: deleted-member fallback renders `Docs Bot (deleted)` without mutating raw body
    db.deleteBot(docs.id)
    const afterDelete = service.getCard({ kind: 'user', teamId: leader.id }, card.id)
    expect(afterDelete.comments[0].mentions[1]).toMatchObject({
      botId: docs.id,
      nameAtSend: 'Docs Bot',
      displayName: 'Docs Bot',
      deleted: true,
    })
    const histAfterDelete = service.getCardHistory({ kind: 'user', teamId: leader.id }, card.id)
    const commentHistAfterDel = histAfterDelete.events.find(
      (e) => e.type === 'comment.added' && (e.payload as { commentId: string }).commentId === firstComment.id,
    )
    expect(commentHistAfterDel?.summary).toContain('Docs Bot (deleted)')

    // Fan-out cap independence from passive card watchers:
    // Add 10 active sub-bots + 11th passive watcher -> mentioning 10 sub-bots succeeds and wakes all 11!
    const extraBots = Array.from({ length: 11 }, (_, i) =>
      seedBot(db, { id: `fan-${i + 1}`, name: `Fan Worker ${i + 1}`, parentBotId: leader.id }),
    )
    const passiveWatcher = extraBots[10]
    service.watchCard({ kind: 'bot', callerBotId: passiveWatcher.id }, card.id)

    const tenHandles = extraBots
      .slice(0, 10)
      .map((_, i) => `@fan-worker-${i + 1}`)
      .join(' ')
    const fanOk = service.addComment(
      { kind: 'bot', callerBotId: leader.id },
      card.id,
      { body: `Check ${tenHandles}` },
    )
    expect(fanOk.comment.mentions).toHaveLength(10)
    // Passive 11th watcher also received a watch notification on the same comment!
    expect(
      db.teamCards
        .listPendingNotificationsForRecipient(passiveWatcher.id)
        .some((n) => n.reasons.includes('watch') && n.eventType === 'comment.added'),
    ).toBe(true)

    // Mentioning 11 recipients fails atomically with `limit_exceeded`
    const elevenHandles = extraBots.map((_, i) => `@fan-worker-${i + 1}`).join(' ')
    let caughtErr: unknown = null
    try {
      service.addComment({ kind: 'bot', callerBotId: leader.id }, card.id, {
        body: `Too many ${elevenHandles}`,
      })
    } catch (err) {
      caughtErr = err
    }
    expect(caughtErr).toBeInstanceOf(BotTeamCardError)
    expect((caughtErr as BotTeamCardError).code).toBe('limit_exceeded')
  })
})

describe('Durable mention wakes, coalescing precedence, lineage, budget exemption, AI inspector & tool parity (#247)', () => {
  it('deduplicates watcher+mention, promotes coalesced watch->mention precedence, preserves per-item reasons, keeps zero team chat rows, preserves idle anchor & budget', async () => {
    const dataDir = await makeTempDir()
    const eventBus = createEventBus()
    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
    const queues = createQueuesService({ sharedDb })
    queues.start()

    let releaseBusy!: () => void
    let markBusyStarted!: () => void
    const busyStarted = new Promise<void>((resolve) => {
      markBusyStarted = resolve
    })
    const busyGate = new Promise<void>((resolve) => {
      releaseBusy = resolve
    })

    const mentionPrompts: Array<{ botId: string; prompt: string }> = []
    const fake = createFakeBackend({
      onPrompt: async (prompt, emit, opts) => {
        if (opts.sessionId && prompt.includes('HOLD_BUSY_FOR_COALESCE')) {
          markBusyStarted()
          await busyGate
          emit({ type: 'text', delta: 'Done holding.' })
          emit({ type: 'message_end' })
          return
        }
        if (opts.sessionId && (prompt.includes('Card mention') || prompt.includes('mentioned in a comment') || prompt.includes('including comment mention'))) {
          mentionPrompts.push({ botId: opts.sessionId, prompt })
          emit({ type: 'text', delta: 'Handled card mention.' })
          emit({ type: 'message_end' })
          return
        }
        emit({ type: 'text', delta: 'OK' })
        emit({ type: 'message_end' })
      },
    })

    const sharedCatalog = new BotToolRegistry()
    const mgr = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      queues,
      toolCatalog: sharedCatalog,
      eventBus,
      emitEvent: () => {},
    })
    closeables.push(async () => {
      await mgr.shutdown()
      queues.shutdown()
      sharedDb.close()
    })
    await mgr.ready

    const leader = await mgr.api.create({ name: 'Ops Leader', about: 'Leads ops' })
    const db = mgr.getDb()!
    const watcherAndMentioned = seedBot(db, {
      id: 'sub-watch-mention',
      name: 'QA Specialist',
      parentBotId: leader.id,
    })
    const mentionOnly = seedBot(db, {
      id: 'sub-mention-only',
      name: 'Docs Specialist',
      parentBotId: leader.id,
    })
    const noModelBot = seedBot(db, {
      id: 'sub-no-model',
      name: 'No Model Bot',
      parentBotId: leader.id,
      model: null,
    })
    // Configure no default model on backend? Note TEST_MODEL is default, so test deleted bot drop + unconfigured bot separately below.
    void noModelBot

    // Seed idle compaction anchor for QA Specialist and Docs Specialist to verify mention wakes preserve it
    const fixedAnchor = Date.now() - 3_600_000
    db.setIdleCompactionAnchor(watcherAndMentioned.id, fixedAnchor)
    db.setIdleCompactionAnchor(mentionOnly.id, fixedAnchor)

    const teamSeqBefore = db.getTeamLatestSeq(leader.id)

    const board = await mgr.api.createTeamBoard(leader.id, { name: 'Delivery' })
    const card = await mgr.api.createTeamCard(leader.id, {
      boardId: board.board.id,
      columnId: board.columns[0].id,
      title: 'Fix background job cli agent alert',
    })

    // QA Specialist watches the card
    const watchTool = sharedCatalog.get('watch_team_card')
    expect(watchTool?.kind).toBe('custom')
    if (watchTool?.kind === 'custom') {
      const res = await watchTool.tool.handler(
        {
          actor: { kind: 'bot', botId: watcherAndMentioned.id },
          botId: watcherAndMentioned.id,
          profileIdentity: defaultBotProfileIdentity(),
          emit: () => {},
        },
        { cardId: card.id },
      )
      expect(res.isError).toBeUndefined()
    }

    // 1. Block QA Specialist in an active turn so subsequent watch + mention wakes coalesce in durable bot.inbox!
    const holdPromise = mgr.api.prompt(watcherAndMentioned.id, 'HOLD_BUSY_FOR_COALESCE')
    await busyStarted

    // Event A (watch only): user updates card title -> queues `team-card-watch` in bot.inbox
    await mgr.api.updateTeamCard(leader.id, card.id, {
      title: 'Fix background job cli agent alert v2',
    })
    await waitForCondition(() => {
      const queued = queues.peek<BotInboxItem>(BOT_INBOX_QUEUE_NAME, {
        state: 'queued',
        partitionKey: `bot:${watcherAndMentioned.id}`,
      })
      return queued.some((m) => m.payload.kind === 'team-card-watch')
    })

    // Event B (watch + mention for QA Specialist; mention-only for Docs Specialist): user posts comment mentioning both!
    await mgr.api.addTeamCardComment(leader.id, card.id, {
      body: 'Hey @qa-specialist and @docs-specialist please investigate!',
    })

    // Wait for Event B to coalesce into QA Specialist's single queued inbox item AND upgrade its top-level salience to `team-card-mention`!
    await waitForCondition(() => {
      const queued = queues.peek<BotInboxItem>(BOT_INBOX_QUEUE_NAME, {
        state: 'queued',
        partitionKey: `bot:${watcherAndMentioned.id}`,
      })
      return (
        queued.length === 1 &&
        queued[0].payload.kind === 'team-card-mention' &&
        (queued[0].payload.teamCardWatchEvents?.length ?? 0) === 2
      )
    })

    // Event C (watch only after mention): update description -> coalesced item MUST STAY `team-card-mention` (mention > reminder > watch)!
    await mgr.api.updateTeamCard(leader.id, card.id, {
      description: 'Updated description after mention.',
    })
    await waitForCondition(() => {
      const queued = queues.peek<BotInboxItem>(BOT_INBOX_QUEUE_NAME, {
        state: 'queued',
        partitionKey: `bot:${watcherAndMentioned.id}`,
      })
      return (
        queued.length === 1 &&
        queued[0].payload.kind === 'team-card-mention' &&
        (queued[0].payload.teamCardWatchEvents?.length ?? 0) === 3
      )
    })

    const coalescedQueued = queues.peek<BotInboxItem>(BOT_INBOX_QUEUE_NAME, {
      state: 'queued',
      partitionKey: `bot:${watcherAndMentioned.id}`,
    })[0].payload
    expect(coalescedQueued.kind).toBe('team-card-mention')
    expect(coalescedQueued.origin).toMatchObject({
      kind: 'system',
      source: TEAM_CARD_MENTION_ORIGIN_SOURCE,
    })
    expect(coalescedQueued.origin?.kind === 'system' ? coalescedQueued.origin.label : '').toMatch(
      /^Card mention:/,
    )
    expect(coalescedQueued.text).toContain('reason: watch)')
    expect(coalescedQueued.text).toContain('reason: watch + mention)')
    expect(coalescedQueued.text.length).toBeLessThanOrEqual(MAX_TEAM_CARD_WAKE_CHARS)

    // Release QA Specialist's busy turn -> delivers single coalesced mention wake!
    releaseBusy()
    await holdPromise
    await waitForCondition(
      () =>
        mentionPrompts.some((p) => p.botId === watcherAndMentioned.id) &&
        mentionPrompts.some((p) => p.botId === mentionOnly.id),
    )

    // Verify Docs Specialist (mention-only) received dedicated informational `team-card-mention` turn guidance
    const docsPrompt = mentionPrompts.find((p) => p.botId === mentionOnly.id)!.prompt
    expect(docsPrompt).toContain('team card comment mention (informational)')
    expect(docsPrompt).toContain('NO `respond_to_team_message` obligation')
    expect(docsPrompt).toContain('reason: mention)')
    expect(docsPrompt).toContain('Card mention:')

    // Zero `bot_team_events` rows created by card comment mentions!
    expect(db.getTeamLatestSeq(leader.id)).toBe(teamSeqBefore)

    // Wait for Docs Specialist to settle and verify idle_compaction_anchor_at was preserved
    await waitForCondition(async () => {
      const { bots } = await mgr.api.list()
      const s = bots.find((b) => b.id === mentionOnly.id)
      return Boolean(s && !s.busy)
    })
    expect(db.getBot(mentionOnly.id)?.idleCompactionAnchorAt).toBe(fixedAnchor)

    // Verify metrics turn recorded `team_card_mention` causeKind & triggerKind in `bot_turns` / `bot_traces`
    const rawCheck = openSqliteConnection(path.join(dataDir, 'bots.sqlite'))
    try {
      const turnRows = rawCheck
        .prepare(
          'SELECT cause_kind, trigger_kind FROM bot_turns WHERE bot_id = ? ORDER BY started_at DESC',
        )
        .all(mentionOnly.id) as Array<{ cause_kind: string; trigger_kind: string }>
      expect(
        turnRows.some(
          (r) => r.cause_kind === 'team_card_mention' && r.trigger_kind === 'team_card_mention',
        ),
      ).toBe(true)
    } finally {
      rawCheck.close()
    }
  })

  it('enforces hop/cycle guard on bot comment mentions without consuming call/token budget', async () => {
    clearActivity('bot')
    const dataDir = await makeTempDir()
    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
    const queues = createQueuesService({ sharedDb })
    queues.start()

    const sharedCatalog = new BotToolRegistry()
    let targetCardId = ''
    let pingCount = 0

    const fake = createFakeBackend({
      onPrompt: async (prompt, emit, opts) => {
        const botId = opts.sessionId
        if (!botId) return
        const commentTool = opts.toolSet?.customTools.find((t) => t.name === 'add_team_card_comment')
        if (botId === 'bot-a' && prompt.includes('START_PING_PONG')) {
          if (commentTool) {
            await commentTool.execute(
              { cardId: targetCardId, body: 'Kickoff @bot-b please check.' },
              undefined,
              'call-m-1',
            )
          }
        } else if (botId === 'bot-b' && prompt.includes('Kickoff @bot-b')) {
          pingCount += 1
          if (commentTool) {
            await commentTool.execute(
              { cardId: targetCardId, body: 'Reply back @bot-a please check.' },
              undefined,
              'call-m-2',
            )
          }
        } else if (botId === 'bot-a' && prompt.includes('Reply back @bot-a')) {
          pingCount += 1
          if (commentTool) {
            await commentTool.execute(
              { cardId: targetCardId, body: 'Loop back @bot-b should be suppressed by cycle guard.' },
              undefined,
              'call-m-3',
            )
          }
        }
        emit({ type: 'text', delta: 'Done.' })
        emit({ type: 'message_end' })
      },
    })

    const mgr = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      queues,
      toolCatalog: sharedCatalog,
      emitEvent: () => {},
    })
    closeables.push(async () => {
      await mgr.shutdown()
      queues.shutdown()
      sharedDb.close()
    })
    await mgr.ready

    const db = mgr.getDb()!
    seedBot(db, { id: 'bot-a', name: 'Bot A' })
    seedBot(db, { id: 'bot-b', name: 'Bot B', parentBotId: 'bot-a' })

    const board = await mgr.api.createTeamBoard('bot-a', { name: 'Loop Test' })
    const card = await mgr.api.createTeamCard('bot-a', {
      boardId: board.board.id,
      columnId: board.columns[0].id,
      title: 'Cycle guard card',
    })
    targetCardId = card.id

    await mgr.api.prompt('bot-a', 'START_PING_PONG')

    // Wait for cycle suppression to appear in activity log (A -> B -> A -> B stopped!)
    await waitForCondition(() =>
      activityLog('bot').some((entry) => entry.label.includes('cycle_detected')),
    )
    expect(pingCount).toBe(2)

    // Verify outbox persisted chain metadata & `team_card_mention` causation lineage
    const rawNotifs = db.teamCards.listNotificationsForTeam('bot-a')
    expect(rawNotifs).toHaveLength(2)
    expect(rawNotifs[0].chain?.hops).toBe(1)
    expect(rawNotifs[0].lineage?.causeKind).toBe('team_card_mention')
    expect(rawNotifs[1].chain?.hops).toBe(2)
    expect(rawNotifs[1].lineage?.traceId).toBe(rawNotifs[0].lineage?.traceId)
  })

  it('verifies precedence helpers, AI Request Inspector prefix-anchored classification (#268), inbox/metrics/turn-guidance/notifications, and 22-tool + AGENTS.md parity', () => {
    // Precedence: mention > reminder > watch
    expect(getHighestCardNotificationReason([{ reasons: ['watch'] }, { reasons: ['reminder'] }])).toBe('reminder')
    expect(
      getHighestCardNotificationReason([
        { reasons: ['watch'] },
        { reasons: ['reminder'] },
        { reasons: ['mention'] },
      ]),
    ).toBe('mention')
    expect(resolveTeamCardWakeMeta([{ reasons: ['watch'] }]).inboxKind).toBe('team-card-watch')
    expect(resolveTeamCardWakeMeta([{ reasons: ['watch', 'mention'] }])).toEqual({
      highestReason: 'mention',
      inboxKind: 'team-card-mention',
      originSource: TEAM_CARD_MENTION_ORIGIN_SOURCE,
      causeKind: 'team_card_mention',
      triggerKind: 'team_card_mention',
    })

    // Origin label & wake message formatting
    const sampleItem: BotTeamCardWakeItem = {
      sourceKey: 'evt:5',
      teamId: 'ldr-1',
      boardId: 'brd-1',
      boardName: 'Main',
      columnId: 'col-1',
      columnName: 'Doing',
      cardId: 'crd-1',
      cardTitle: 'Fix background job cli agent',
      teamEventSeq: 5,
      eventType: 'comment.added',
      reasons: ['watch', 'mention'],
      at: 1_700_000_000_000,
      actor: { kind: 'user', botId: null, displayName: 'You', mention: null, deleted: false },
      card: {
        cardId: 'crd-1',
        title: 'Fix background job cli agent',
        boardId: 'brd-1',
        boardName: 'Main',
        columnId: 'col-1',
        columnName: 'Doing',
        labels: [],
        assignees: [],
        archived: false,
        version: 1,
      },
      change: {
        summary: 'Commented → @qa-bot: "Check this"',
        comment: { commentId: 'cmt-1', body: 'Check this @qa-bot', truncated: false },
      },
    }
    expect(formatTeamCardWakeOriginLabel([sampleItem])).toBe('Card mention: Fix background job cli agent')
    const wakeMsg = formatTeamCardWakeMessage([sampleItem])
    expect(wakeMsg).toContain('You were mentioned in a comment on watched team card')
    expect(wakeMsg).toContain('reason: watch + mention)')

    // AI Request Inspector prefix-anchored origin classification (#268) ahead of `includes('background job')` / `includes('cli agent')`
    const inspectModelMention = parseExchangeForInspector({
      id: 'ex-mention',
      botId: 'qa-1',
      botName: 'QA Bot',
      sessionId: 'qa-1',
      source: 'chat',
      provider: 'standin',
      model: 'stand-in',
      api: 'openai-completions',
      reasoningLevel: 'medium',
      createdAt: 1_700_000_000_000,
      completedAt: 1_700_000_001_000,
      durationMs: 1000,
      status: 'ok',
      httpStatuses: [],
      error: null,
      messageCount: 1,
      toolCount: 0,
      requestChars: 100,
      responseChars: 20,
      requestEstTokens: 25,
      responseEstTokens: 5,
      providerPayload: null,
      canonicalContext: {
        systemPrompt: 'sys',
        messages: [
          {
            role: 'user',
            content:
              '[System message (Card mention: Fix background job cli agent):]\nYou were mentioned...',
          },
        ],
        tools: [],
      },
      response: { content: [{ type: 'text', text: 'ok' }] },
    })
    expect(inspectModelMention.trigger.kind).toBe('system')
    expect(inspectModelMention.trigger.originKind).toBe('team-card-mention')
    expect(inspectModelMention.trigger.label).toBe('Card mention wake')

    const inspectModelWatch = parseExchangeForInspector({
      id: 'ex-watch',
      botId: 'qa-1',
      botName: 'QA Bot',
      sessionId: 'qa-1',
      source: 'chat',
      provider: 'standin',
      model: 'stand-in',
      api: 'openai-completions',
      reasoningLevel: 'medium',
      createdAt: 1_700_000_000_000,
      completedAt: 1_700_000_001_000,
      durationMs: 1000,
      status: 'ok',
      httpStatuses: [],
      error: null,
      messageCount: 1,
      toolCount: 0,
      requestChars: 100,
      responseChars: 20,
      requestEstTokens: 25,
      responseEstTokens: 5,
      providerPayload: null,
      canonicalContext: {
        systemPrompt: 'sys',
        messages: [
          {
            role: 'user',
            content:
              '[System message (Card watch: Fix background job cli agent):]\nWatched team card updated...',
          },
        ],
        tools: [],
      },
      response: { content: [{ type: 'text', text: 'ok' }] },
    })
    expect(inspectModelWatch.trigger.kind).toBe('system')
    expect(inspectModelWatch.trigger.originKind).toBe('team-card-watch')
    expect(inspectModelWatch.trigger.label).toBe('Card watch wake')

    // Inbox, Metrics, Idle Anchor, Notification Category, Turn Guidance
    const mentionOrigin: MessageOrigin = {
      kind: 'system',
      source: TEAM_CARD_MENTION_ORIGIN_SOURCE,
      label: 'Card mention: Bug 1',
      teamId: 'ldr-1',
    }
    expect(inboxPromptKindFromOrigin(mentionOrigin)).toBe('team-card-mention')
    expect(formatQueuedOriginLabel(mentionOrigin)).toBe('Card mention: Bug 1')
    expect(
      isBotInboxItem({
        version: BOT_INBOX_PAYLOAD_VERSION,
        botId: 'qa-1',
        kind: 'team-card-mention',
        text: 'Mentioned',
        origin: mentionOrigin,
        createdAt: 1000,
      }),
    ).toBe(true)
    expect(resetsIdleCompactionAnchor(mentionOrigin)).toBe(false)
    expect(classifyBotCompletionCategory(mentionOrigin, false)).toBe('automated-completion')
    expect(BOT_TURN_CAUSE_KINDS).toContain('team_card_mention')
    expect(BOT_ROOT_TRIGGER_KINDS).toContain('team_card_mention')
    expect(formatCauseKindLabel('team_card_mention')).toBe('Team card mention')
    expect(formatTriggerKindLabel('team_card_mention')).toBe('Team card mention')

    const guidance = renderBotTurnInstructions({
      activeSystemOrigin: { source: TEAM_CARD_MENTION_ORIGIN_SOURCE, teamId: 'ldr-1' },
    })
    expect(guidance).toContain('team card comment mention (informational)')
    expect(guidance).toContain('NO `respond_to_team_message` obligation')
    expect(guidance).not.toContain('Call `read_team`')

    // 22-tool parity & AGENTS.md word caps (Pi <= 275, CLI <= 295)
    expect(BOT_TEAM_CARD_TOOL_NAMES).toHaveLength(22)
    const reg = new BotToolRegistry()
    registerTeamCardBotTools(reg, {
      teamCards: createBotTeamCardsService({ getDb: () => null }),
    })
    const commentToolEntry = reg.get('add_team_card_comment')
    expect(commentToolEntry?.kind).toBe('custom')
    if (commentToolEntry?.kind === 'custom') {
      expect(commentToolEntry.tool.workflowEligible).toBe(false)
      expect(commentToolEntry.tool.description).toContain('@<slug>')
      expect(commentToolEntry.tool.description).toContain('@all')
    }

    const piAgentsMd = renderBotAgentsMd({
      id: 'ops-leader',
      name: 'Ops Leader',
      about: 'Leads team',
      createdAt: 1_700_000_000_000,
      backend: 'pi',
      parentBotId: null,
      instructions: '',
    })
    const cliAgentsMd = renderBotAgentsMd({
      id: 'ops-leader-cli',
      name: 'Ops Leader',
      about: 'Leads team',
      createdAt: 1_700_000_000_000,
      backend: 'cli-agent',
      cliHarnessId: 'codex',
      parentBotId: null,
      instructions: '',
    })
    const countStaticGuidanceWords = (md: string) => {
      const start = md.indexOf('## Conversation history and rules')
      expect(start).toBeGreaterThan(-1)
      return md.slice(start).trim().split(/\s+/).filter(Boolean).length
    }
    expect(countStaticGuidanceWords(piAgentsMd)).toBeLessThanOrEqual(275)
    expect(countStaticGuidanceWords(cliAgentsMd)).toBeLessThanOrEqual(295)

    // Summary helper check for legacy vs mention comments
    expect(
      formatTeamCardEventSummary(
        {
          teamId: 'ldr-1',
          seq: 1,
          type: 'comment.added',
          actorKind: 'user',
          actorBotId: null,
          actorNameAtEvent: 'You',
          boardId: 'brd-1',
          columnId: 'col-1',
          cardId: 'crd-1',
          payload: { commentId: 'cmt-1', body: 'Plain note' },
          at: 1000,
        },
        { currentNameById: new Map() },
      ),
    ).toBe('Commented: "Plain note"')
    expect(TEAM_CARD_WATCH_ORIGIN_SOURCE).toBe('team-card-watch')
  })
})
