import { beforeEach, describe, expect, it, vi } from 'vitest'
import { EMPTY_TRANSCRIPT, type AgentModelInfo } from '@shared/agentChat'
import {
  defaultBotBuiltinGroupCollapseState,
  defaultBotSettings,
  type BotDetail,
  type BotGroup,
  type BotListInfo,
  type BotMessagePin,
  type BotSummary,
  type MessageQuote,
} from '@shared/bots'

const botsApiMock = {
  list: vi.fn<() => Promise<BotListInfo>>(),
  create: vi.fn(),
  update: vi.fn(),
  setAvatarImage: vi.fn(),
  removeAvatarImage: vi.fn(),
  setPinned: vi.fn(),
  createGroup: vi.fn(),
  renameGroup: vi.fn(),
  deleteGroup: vi.fn(),
  reorderGroups: vi.fn(),
  setGroupCollapsed: vi.fn(),
  setBotGroup: vi.fn(),
  delete: vi.fn(),
  open: vi.fn<(botId: string) => Promise<BotDetail>>(),
  prompt: vi.fn(),
  steerQueued: vi.fn(),
  removeQueued: vi.fn(),
  abort: vi.fn(),
  compact: vi.fn(),
  newConversation: vi.fn(),
  setModel: vi.fn(),
  setReasoningEffort: vi.fn(),
  answer: vi.fn(),
  markRead: vi.fn<() => Promise<void>>(),
  listAttachments: vi.fn(),
  getAttachment: vi.fn(),
  deleteAttachment: vi.fn(),
  listKnowledge: vi.fn(),
  saveSkill: vi.fn(),
  deleteKnowledge: vi.fn(),
  listRules: vi.fn(),
  deleteRule: vi.fn(),
  listPinnedMessages: vi.fn(),
  setMessagePinned: vi.fn(),
  searchMessages: vi.fn(),
  getTeam: vi.fn(),
  listTasks: vi.fn(),
  cancelTask: vi.fn(),
}

vi.mock('@renderer/api/client', () => ({
  api: {
    bots: botsApiMock,
  },
  errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
}))

const toastMock = vi.fn()
vi.mock('@renderer/state/uiStore', () => ({
  toast: toastMock,
}))

const { useBots } = await import('@renderer/state/botStore')

const MODEL: AgentModelInfo = {
  provider: 'standin',
  providerName: 'Stand-in',
  id: 'stand-in',
  name: 'Stand-in',
  images: false,
}

function makeBot(overrides: Partial<BotSummary> = {}): BotSummary {
  return {
    id: 'reviewer-112233',
    name: 'Reviewer',
    parentBotId: null,
    groupId: null,
    about: 'Be concise.',
    createdAt: 1000,
    updatedAt: 1000,
    model: null,
    resolvedModel: MODEL,
    reasoningEffort: null,
    settings: defaultBotSettings(),
    mcpServers: [],
    homeDir: '/tmp/profile/bots/reviewer-112233',
    piSessionFile: null,
    greeted: false,
    lastMessage: null,
    lastMessageAt: null,
    unread: 0,
    pinned: false,
    avatarKind: 'emoji',
    avatarColor: 'blue',
    avatarEmoji: '🤖',
    avatarImageVersion: null,
    busy: false,
    compacting: false,
    waitingApproval: false,
    ...overrides,
  }
}

describe('botStore', () => {
  beforeEach(() => {
    useBots.getState().reset()
    vi.clearAllMocks()
    botsApiMock.markRead.mockResolvedValue(undefined)
  })

  it('hydrates bot list, opens a bot, folds live events, and marks active bot read on settle', async () => {
    const bot = makeBot({ unread: 2 })
    botsApiMock.list.mockResolvedValue({
      bots: [bot],
      groups: [],
      builtinGroupCollapsed: defaultBotBuiltinGroupCollapseState(),
      models: [MODEL],
      defaultModel: MODEL,
      defaultReasoningEffort: 'medium',
    })
    botsApiMock.open.mockResolvedValue({
      bot: { ...bot, unread: 0 },
      transcript: EMPTY_TRANSCRIPT,
      model: MODEL,
      reasoningEffort: 'medium',
      models: [MODEL],
    })

    await useBots.getState().hydrate()
    expect(useBots.getState().bots).toHaveLength(1)
    expect(useBots.getState().loaded).toBe(true)

    await useBots.getState().openBot(bot.id)
    expect(useBots.getState().activeBotId).toBe(bot.id)

    useBots.getState().observeEvent(bot.id, { type: 'user', text: 'Hi', messageId: '1', timestamp: 2000 })
    useBots.getState().observeEvent(bot.id, { type: 'text', delta: 'Hello!' })
    useBots.getState().observeEvent(bot.id, { type: 'message_end', messageId: '2', timestamp: 2100 })
    useBots.getState().observeEvent(bot.id, { type: 'settled', aborted: false })

    const transcript = useBots.getState().transcripts[bot.id]
    expect(transcript.busy).toBe(false)
    expect(transcript.items).toHaveLength(2)
    expect(transcript.items[0]).toMatchObject({ kind: 'user', id: '1', text: 'Hi' })
    expect(transcript.items[1]).toMatchObject({ kind: 'assistant', id: '2', text: 'Hello!' })
    expect(botsApiMock.markRead).toHaveBeenCalledWith(bot.id)
  })

  it('sends pending quote with prompt and restores draft and quote if sending fails', async () => {
    const bot = makeBot()
    const quote: MessageQuote = { messageId: '7', author: 'bot', excerpt: 'Previous reply' }
    useBots.getState().syncBots({ bots: [bot], models: [MODEL], defaultModel: MODEL })
    useBots.getState().setPendingQuote(bot.id, quote)
    useBots.getState().setDraft(bot.id, 'Follow up')

    botsApiMock.prompt.mockResolvedValueOnce(undefined)
    expect(await useBots.getState().sendPrompt(bot.id, 'Follow up')).toBe(true)
    expect(botsApiMock.prompt).toHaveBeenCalledWith(bot.id, 'Follow up', { quote })
    expect(useBots.getState().pendingQuotes[bot.id]).toBeNull()
    expect(useBots.getState().drafts[bot.id]).toBe('')

    // Failure restores both draft and quote.
    useBots.getState().setPendingQuote(bot.id, quote)
    useBots.getState().setDraft(bot.id, 'Retry me')
    botsApiMock.prompt.mockRejectedValueOnce(new Error('network error'))
    expect(await useBots.getState().sendPrompt(bot.id, 'Retry me')).toBe(false)
    expect(useBots.getState().pendingQuotes[bot.id]).toEqual(quote)
    expect(useBots.getState().drafts[bot.id]).toBe('Retry me')
  })

  it('clears activeBotId when syncBots reports that the open bot was removed', () => {
    const bot = makeBot()
    useBots.setState({ activeBotId: bot.id, bots: [bot] })
    useBots.getState().syncBots({ bots: [] })
    expect(useBots.getState().activeBotId).toBeNull()
  })

  it('triggers manual compaction via api.bots.compact and handles failures gracefully', async () => {
    const bot = makeBot()
    botsApiMock.compact.mockResolvedValueOnce({ summary: 'Condensed summary', tokensBefore: 4000, estimatedTokensAfter: 900 })
    expect(await useBots.getState().compactBot(bot.id, 'Focus on decisions')).toBe(true)
    expect(botsApiMock.compact).toHaveBeenCalledWith(bot.id, 'Focus on decisions')

    botsApiMock.compact.mockRejectedValueOnce(new Error('Already compacted'))
    expect(await useBots.getState().compactBot(bot.id)).toBe(false)
  })

  it('folds queued and queued_removed events around resume compaction notices', async () => {
    const bot = makeBot()
    botsApiMock.open.mockResolvedValue({
      bot,
      transcript: EMPTY_TRANSCRIPT,
      model: MODEL,
      reasoningEffort: 'medium',
      models: [MODEL],
    })
    await useBots.getState().openBot(bot.id)

    useBots.getState().observeEvent(bot.id, { type: 'queued', id: 'q-1', text: 'After idle' })
    useBots.getState().observeEvent(bot.id, { type: 'notice', tone: 'info', text: 'Compacting the conversation…' })
    expect(useBots.getState().transcripts[bot.id].queued).toEqual([{ id: 'q-1', text: 'After idle' }])

    useBots.getState().observeEvent(bot.id, { type: 'notice', tone: 'info', text: 'Compacted conversation (~25k → ~4k tokens).' })
    useBots.getState().observeEvent(bot.id, { type: 'queued_removed', id: 'q-1' })
    useBots.getState().observeEvent(bot.id, { type: 'user', text: 'After idle', messageId: '10', timestamp: 5000 })

    const transcript = useBots.getState().transcripts[bot.id]
    expect(transcript.queued).toBeUndefined()
    expect(transcript.items.map((item) => item.kind)).toEqual(['notice', 'notice', 'user'])
  })

  it('tracks degraded database status on hydrate and syncBots and clears activeBotId', async () => {
    const bot = makeBot()
    useBots.setState({ activeBotId: bot.id, bots: [bot] })
    botsApiMock.list.mockResolvedValue({
      bots: [],
      groups: [],
      builtinGroupCollapsed: defaultBotBuiltinGroupCollapseState(),
      models: [MODEL],
      defaultModel: MODEL,
      defaultReasoningEffort: 'medium',
      degraded: {
        reason: 'newer-version',
        message: 'Schema v99 is newer than supported v4.',
        currentVersion: 99,
        maxKnownVersion: 4,
      },
    })

    await useBots.getState().hydrate()
    expect(useBots.getState().degraded).toMatchObject({ reason: 'newer-version', currentVersion: 99 })
    expect(useBots.getState().activeBotId).toBeNull()
    expect(useBots.getState().bots).toEqual([])

    useBots.getState().syncBots({ bots: [], degraded: null })
    expect(useBots.getState().degraded).toBeNull()
  })

  it('toggles per-bot showThinkingAndTools via api.bots.update and updates store state', async () => {
    const bot = makeBot()
    const updatedBot = makeBot({
      settings: { ...defaultBotSettings(), showThinkingAndTools: true },
    })
    useBots.getState().syncBots({ bots: [bot], models: [MODEL], defaultModel: MODEL })
    botsApiMock.update.mockResolvedValueOnce(updatedBot)

    await useBots.getState().setBotShowThinkingAndTools(bot.id, true)
    expect(botsApiMock.update).toHaveBeenCalledWith(bot.id, { settings: { showThinkingAndTools: true } })
    expect(useBots.getState().bots[0].settings.showThinkingAndTools).toBe(true)

    botsApiMock.update.mockRejectedValueOnce(new Error('disk full'))
    await useBots.getState().setBotShowThinkingAndTools(bot.id, false)
    expect(useBots.getState().bots[0].settings.showThinkingAndTools).toBe(true)
  })

  it('sends attachment-only prompts, forwards attachments with quote, and syncs/deletes attachment store', async () => {
    const bot = makeBot()
    useBots.getState().syncBots({ bots: [bot], models: [MODEL], defaultModel: MODEL })
    botsApiMock.prompt.mockResolvedValueOnce(undefined)
    expect(await useBots.getState().sendPrompt(bot.id, '   ', [{ path: '/tmp/report.pdf' }])).toBe(true)
    expect(botsApiMock.prompt).toHaveBeenCalledWith(bot.id, '', {
      attachments: [{ path: '/tmp/report.pdf' }],
    })

    const record = {
      id: 'att-1',
      botId: bot.id,
      messageId: 12,
      storedName: '0001-abcd-report.pdf',
      storedPath: '/tmp/profile/bots/reviewer/attachments/0001-abcd-report.pdf',
      originalPath: '/tmp/report.pdf',
      originalName: 'report.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 1024,
      kind: 'document' as const,
      extractionStatus: 'done' as const,
      extractionError: null,
      extractedText: 'Quarterly summary',
      imageDescription: '',
      createdAt: 2000,
    }
    useBots.getState().syncBotAttachments({ botId: bot.id, attachments: [record], totalSizeBytes: 1024 })
    expect(useBots.getState().attachmentsByBot[bot.id]).toEqual([record])
    expect(useBots.getState().attachmentsLoadedByBot[bot.id]).toBe(true)

    botsApiMock.deleteAttachment.mockResolvedValueOnce(true)
    expect(await useBots.getState().deleteBotAttachment(bot.id, 'att-1')).toBe(true)
    expect(botsApiMock.deleteAttachment).toHaveBeenCalledWith(bot.id, 'att-1')
    expect(useBots.getState().attachmentsByBot[bot.id]).toEqual([])
  })

  it('steers and removes queued messages via api.bots, surfaces errors via toast, and folds steering events', async () => {
    const bot = makeBot()
    botsApiMock.open.mockResolvedValue({
      bot,
      transcript: EMPTY_TRANSCRIPT,
      model: MODEL,
      reasoningEffort: 'medium',
      models: [MODEL],
    })
    await useBots.getState().openBot(bot.id)

    botsApiMock.steerQueued.mockResolvedValueOnce(undefined)
    await useBots.getState().steerQueuedMessage(bot.id, 'q-1')
    expect(botsApiMock.steerQueued).toHaveBeenCalledWith(bot.id, 'q-1')

    botsApiMock.removeQueued.mockResolvedValueOnce(undefined)
    await useBots.getState().removeQueuedMessage(bot.id, 'q-2')
    expect(botsApiMock.removeQueued).toHaveBeenCalledWith(bot.id, 'q-2')

    botsApiMock.steerQueued.mockRejectedValueOnce(new Error('steer boom'))
    await useBots.getState().steerQueuedMessage(bot.id, 'q-1')
    expect(toastMock).toHaveBeenCalledWith('error', 'Could not steer the bot', 'steer boom')

    botsApiMock.removeQueued.mockRejectedValueOnce(new Error('remove boom'))
    await useBots.getState().removeQueuedMessage(bot.id, 'q-2')
    expect(toastMock).toHaveBeenCalledWith('error', 'Could not remove queued message', 'remove boom')

    // Fold queued -> queued_steering -> queued_removed -> user
    useBots.getState().observeEvent(bot.id, { type: 'queued', id: 'q-1', text: 'Steer me' })
    useBots.getState().observeEvent(bot.id, { type: 'queued_steering', id: 'q-1' })
    expect(useBots.getState().transcripts[bot.id].queued).toEqual([{ id: 'q-1', text: 'Steer me', steering: true }])

    useBots.getState().observeEvent(bot.id, { type: 'queued_removed', id: 'q-1' })
    useBots.getState().observeEvent(bot.id, { type: 'user', text: 'Steer me', messageId: '20', timestamp: 9000 })
    const transcript = useBots.getState().transcripts[bot.id]
    expect(transcript.queued).toBeUndefined()
    expect(transcript.items.at(-1)).toMatchObject({ kind: 'user', id: '20', text: 'Steer me' })
  })

  it('loads, adopts on open, syncs, saves skills, deletes, and cleans up bot knowledge', async () => {
    const bot = makeBot()
    const rule = {
      id: 7,
      botId: bot.id,
      kind: 'rule' as const,
      name: null,
      description: null,
      content: 'Prefer pnpm over npm',
      sourceMessageId: 12,
      createdAt: 1000,
      updatedAt: 2000,
      lastUsedAt: 3000,
    }
    const skill = {
      id: 9,
      botId: bot.id,
      kind: 'skill' as const,
      name: 'release-checklist',
      description: 'Steps to cut a release',
      content: '1. Bump version\n2. Tag release',
      sourceMessageId: null,
      createdAt: 2500,
      updatedAt: 2600,
      lastUsedAt: 2600,
    }
    botsApiMock.open.mockResolvedValueOnce({
      bot,
      transcript: EMPTY_TRANSCRIPT,
      model: MODEL,
      reasoningEffort: 'medium',
      models: [MODEL],
      knowledge: [rule],
    })
    await useBots.getState().openBot(bot.id)
    expect(useBots.getState().knowledgeByBot[bot.id]).toEqual([rule])
    expect(useBots.getState().knowledgeLoadedByBot[bot.id]).toBe(true)

    // Cached call returns already-hydrated knowledge without re-fetching; force: true fetches fresh list.
    expect(await useBots.getState().loadBotKnowledge(bot.id)).toEqual([rule])
    expect(botsApiMock.listKnowledge).not.toHaveBeenCalled()
    botsApiMock.listKnowledge.mockResolvedValueOnce([skill, rule])
    expect(await useBots.getState().loadBotKnowledge(bot.id, { force: true })).toEqual([skill, rule])
    expect(useBots.getState().knowledgeByBot[bot.id]).toEqual([skill, rule])

    const editedSkill = { ...skill, description: 'Updated release steps' }
    botsApiMock.saveSkill.mockResolvedValueOnce(editedSkill)
    expect(
      await useBots.getState().saveBotSkill(bot.id, {
        id: skill.id,
        name: skill.name!,
        description: editedSkill.description!,
        content: skill.content,
      }),
    ).toEqual(editedSkill)
    expect(useBots.getState().knowledgeByBot[bot.id]?.[0]).toEqual(editedSkill)

    useBots.getState().syncBotKnowledge({ botId: bot.id, items: [rule] })
    expect(useBots.getState().knowledgeByBot[bot.id]).toEqual([rule])

    botsApiMock.deleteKnowledge.mockResolvedValueOnce(true)
    expect(await useBots.getState().deleteBotKnowledge(bot.id, rule.id)).toBe(true)
    expect(botsApiMock.deleteKnowledge).toHaveBeenCalledWith(bot.id, rule.id)
    expect(useBots.getState().knowledgeByBot[bot.id]).toEqual([])

    useBots.getState().syncBotKnowledge({ botId: bot.id, items: [rule] })
    botsApiMock.delete.mockResolvedValueOnce(undefined)
    await useBots.getState().deleteBot(bot.id)
    expect(useBots.getState().knowledgeByBot[bot.id]).toBeUndefined()
    expect(useBots.getState().knowledgeLoadedByBot[bot.id]).toBeUndefined()
  })

  it('pins and unpins top-level bots via api.bots.setPinned, reorders list, keeps pinned above new bots, and surfaces errors', async () => {
    const older = makeBot({ id: 'bot-older', name: 'Older', createdAt: 1000, updatedAt: 1000 })
    const newer = makeBot({ id: 'bot-newer', name: 'Newer', createdAt: 2000, updatedAt: 2000 })
    useBots.getState().syncBots({ bots: [newer, older], models: [MODEL], defaultModel: MODEL })

    const pinnedOlder = { ...older, pinned: true }
    botsApiMock.setPinned.mockResolvedValueOnce(pinnedOlder)
    const result = await useBots.getState().setBotPinned(older.id, true)
    expect(result).toEqual(pinnedOlder)
    expect(botsApiMock.setPinned).toHaveBeenCalledWith(older.id, true)
    expect(useBots.getState().bots.map((b) => b.id)).toEqual([older.id, newer.id])

    // Creating a new unpinned bot keeps the pinned bot at the top.
    const newest = makeBot({ id: 'bot-newest', name: 'Newest', createdAt: 3000, updatedAt: 3000 })
    botsApiMock.create.mockResolvedValueOnce(newest)
    botsApiMock.open.mockResolvedValueOnce({
      bot: newest,
      transcript: EMPTY_TRANSCRIPT,
      model: MODEL,
      reasoningEffort: 'medium',
      models: [MODEL],
    })
    await useBots.getState().createBot({ name: 'Newest', about: 'Fresh' })
    expect(useBots.getState().bots.map((b) => b.id)).toEqual([older.id, newest.id, newer.id])

    // Unpinning moves Older back to its recency slot.
    botsApiMock.setPinned.mockResolvedValueOnce({ ...older, pinned: false })
    await useBots.getState().setBotPinned(older.id, false)
    expect(useBots.getState().bots.map((b) => b.id)).toEqual([newest.id, newer.id, older.id])

    // Failure surfaces an error toast and returns null.
    botsApiMock.setPinned.mockRejectedValueOnce(new Error('Sub-bots cannot be pinned.'))
    expect(await useBots.getState().setBotPinned('child-1', true)).toBeNull()
    expect(toastMock).toHaveBeenCalledWith('error', 'Could not pin bot', 'Sub-bots cannot be pinned.')
  })

  it('hydrates pinned messages on openBot, syncs live bots:pins events, toggles pins, and cleans up on delete', async () => {
    const bot = makeBot({ id: 'bot-pin-sync', name: 'PinBot' })
    const initialPin: BotMessagePin = {
      messageId: 10,
      botId: bot.id,
      role: 'assistant',
      kind: 'text',
      at: 2000,
      pinnedAt: 3000,
      pinnedBy: { kind: 'user' },
      excerpt: 'Remember WAL mode',
    }
    const botPin: BotMessagePin = {
      messageId: 12,
      botId: bot.id,
      role: 'user',
      kind: 'text',
      at: 2500,
      pinnedAt: 4000,
      pinnedBy: { kind: 'bot', botId: bot.id, name: 'PinBot' },
      excerpt: 'Ship on Friday',
    }

    botsApiMock.open.mockResolvedValueOnce({
      bot,
      transcript: EMPTY_TRANSCRIPT,
      model: MODEL,
      reasoningEffort: 'medium',
      models: [MODEL],
      pins: [initialPin],
    })

    await useBots.getState().openBot(bot.id)
    expect(useBots.getState().pinsLoadedByBot[bot.id]).toBe(true)
    expect(useBots.getState().pinsByBot[bot.id]).toEqual([initialPin])

    // Live bots:pins event updates store immediately.
    useBots.getState().syncBotPins({ botId: bot.id, pins: [botPin, initialPin] })
    expect(useBots.getState().pinsByBot[bot.id]).toEqual([botPin, initialPin])

    // UI pin/unpin calls api.bots.setMessagePinned and stores returned list.
    botsApiMock.setMessagePinned.mockResolvedValueOnce([initialPin])
    const afterUnpin = await useBots.getState().setMessagePinned(bot.id, 12, false)
    expect(botsApiMock.setMessagePinned).toHaveBeenCalledWith(bot.id, 12, false)
    expect(afterUnpin).toEqual([initialPin])
    expect(useBots.getState().pinsByBot[bot.id]).toEqual([initialPin])

    // Failure surfaces an error toast.
    botsApiMock.setMessagePinned.mockRejectedValueOnce(new Error('Message #99 cannot be pinned.'))
    expect(await useBots.getState().setMessagePinned(bot.id, 99, true)).toBeNull()
    expect(toastMock).toHaveBeenCalledWith('error', 'Could not pin message', 'Message #99 cannot be pinned.')

    // Deleting bot clears pinned message state.
    botsApiMock.delete.mockResolvedValueOnce(undefined)
    await useBots.getState().deleteBot(bot.id)
    expect(useBots.getState().pinsByBot[bot.id]).toBeUndefined()
    expect(useBots.getState().pinsLoadedByBot[bot.id]).toBeUndefined()
  })

  it('hydrates, mutates, and rolls back bot sections and bot group assignments on errors', async () => {
    const groupA: BotGroup = {
      id: 'grp-a',
      name: 'Work',
      position: 0,
      collapsed: false,
      createdAt: 1000,
      updatedAt: 1000,
    }
    const groupB: BotGroup = {
      id: 'grp-b',
      name: 'Personal',
      position: 1,
      collapsed: true,
      createdAt: 2000,
      updatedAt: 2000,
    }
    const bot = makeBot({ id: 'bot-1', name: 'Helper', groupId: 'grp-a', pinned: true })

    botsApiMock.list.mockResolvedValueOnce({
      bots: [bot],
      groups: [groupB, groupA],
      builtinGroupCollapsed: { pinned: true, ungrouped: false },
      models: [MODEL],
      defaultModel: MODEL,
      defaultReasoningEffort: 'medium',
    })

    await useBots.getState().hydrate()
    expect(useBots.getState().groups.map((g) => g.id)).toEqual(['grp-a', 'grp-b'])
    expect(useBots.getState().builtinGroupCollapsed).toEqual({ pinned: true, ungrouped: false })

    // Create section
    const groupC: BotGroup = {
      id: 'grp-c',
      name: 'New section',
      position: 2,
      collapsed: false,
      createdAt: 3000,
      updatedAt: 3000,
    }
    botsApiMock.createGroup.mockResolvedValueOnce(groupC)
    expect(await useBots.getState().createGroup()).toEqual(groupC)
    expect(useBots.getState().groups.map((g) => g.id)).toEqual(['grp-a', 'grp-b', 'grp-c'])

    // Rename failure restores previous name and surfaces error toast
    botsApiMock.renameGroup.mockRejectedValueOnce(new Error('A section named "Work" already exists.'))
    expect(await useBots.getState().renameGroup('grp-c', 'Work')).toBeNull()
    expect(useBots.getState().groups.find((g) => g.id === 'grp-c')?.name).toBe('New section')
    expect(toastMock).toHaveBeenCalledWith('error', 'Could not rename section', 'A section named "Work" already exists.')

    // Reorder failure rolls back optimistic order
    botsApiMock.reorderGroups.mockRejectedValueOnce(new Error('Invalid permutation'))
    expect(await useBots.getState().reorderGroups(['grp-c', 'grp-b', 'grp-a'])).toBeNull()
    expect(useBots.getState().groups.map((g) => g.id)).toEqual(['grp-a', 'grp-b', 'grp-c'])
    expect(toastMock).toHaveBeenCalledWith('error', 'Could not reorder sections', 'Invalid permutation')

    // Built-in collapse failure rolls back
    botsApiMock.setGroupCollapsed.mockRejectedValueOnce(new Error('degraded'))
    expect(await useBots.getState().setGroupCollapsed('ungrouped', true)).toBe(false)
    expect(useBots.getState().builtinGroupCollapsed.ungrouped).toBe(false)

    // Move bot with unpin succeeds
    botsApiMock.setBotGroup.mockResolvedValueOnce({ ...bot, groupId: 'grp-b', pinned: false })
    const moved = await useBots.getState().setBotGroup(bot.id, 'grp-b', { unpin: true })
    expect(moved).toMatchObject({ id: bot.id, groupId: 'grp-b', pinned: false })
    expect(useBots.getState().bots[0]).toMatchObject({ groupId: 'grp-b', pinned: false })

    // Delete section ungroups its bots optimistically and stays applied on success
    botsApiMock.deleteGroup.mockResolvedValueOnce(undefined)
    expect(await useBots.getState().deleteGroup('grp-b')).toBe(true)
    expect(useBots.getState().groups.map((g) => g.id)).toEqual(['grp-a', 'grp-c'])
    expect(useBots.getState().bots[0].groupId).toBeNull()

    // Delete failure rolls back both groups and bot membership
    botsApiMock.setBotGroup.mockResolvedValueOnce({ ...bot, groupId: 'grp-a', pinned: false })
    await useBots.getState().setBotGroup(bot.id, 'grp-a')
    botsApiMock.deleteGroup.mockRejectedValueOnce(new Error('DB busy'))
    expect(await useBots.getState().deleteGroup('grp-a')).toBe(false)
    expect(useBots.getState().groups.map((g) => g.id)).toEqual(['grp-a', 'grp-c'])
    expect(useBots.getState().bots[0].groupId).toBe('grp-a')
  })

  it('does not mark a team viewed during background loadTeam reloads triggered by observeTeamEvent', async () => {
    const owner = makeBot({
      id: 'bot-owner',
      name: 'Owner',
      team: {
        teamId: 'bot-owner',
        memberCount: 0,
        activeMemberCount: 0,
        latestSeq: 1,
        latestEventAt: 1000,
        latestEventType: 'team.created',
        latestEventPreview: 'Team created',
      },
    })
    useBots.getState().syncBots({ bots: [owner], models: [MODEL], defaultModel: MODEL })

    const initialDetail = {
      teamId: owner.id,
      leaderBotId: owner.id,
      participants: [
        {
          botId: owner.id,
          name: owner.name,
          role: 'leader' as const,
          status: 'idle' as const,
          busy: false,
          compacting: false,
          waitingApproval: false,
          queuedCount: 0,
          avatarKind: 'emoji' as const,
          avatarColor: 'blue' as const,
          avatarEmoji: '🤖',
          avatarImageVersion: null,
          highWaterMark: 1,
          leftAt: null,
        },
      ],
      events: [
        {
          teamId: owner.id,
          seq: 1,
          type: 'team.created' as const,
          actorBotId: owner.id,
          payload: { leaderBotId: owner.id, leaderName: owner.name },
          at: 1000,
        },
      ],
      hasMore: false,
      oldestSeq: 1,
      newestSeq: 1,
      latestSeq: 1,
      totalEvents: 1,
    }

    botsApiMock.getTeam.mockResolvedValueOnce(initialDetail)
    await useBots.getState().loadTeam(owner.id)
    // loadTeam alone does not mark the team viewed; BotTeamView calls markTeamViewed when mounted.
    expect(useBots.getState().teamLastViewedSeqById[owner.id]).toBeUndefined()

    useBots.getState().markTeamViewed(owner.id, 1)
    expect(useBots.getState().teamLastViewedSeqById[owner.id]).toBe(1)

    // Simulate Team sub-view closed while a live bot.joined event arrives and triggers a background reload.
    const joinedEvent = {
      teamId: owner.id,
      seq: 2,
      type: 'bot.joined' as const,
      actorBotId: owner.id,
      payload: { botId: 'bot-sub', botName: 'Worker', role: 'member' as const },
      at: 2000,
    }
    botsApiMock.getTeam.mockResolvedValueOnce({
      ...initialDetail,
      events: [...initialDetail.events, joinedEvent],
      newestSeq: 2,
      latestSeq: 2,
      totalEvents: 2,
    })

    useBots.getState().observeTeamEvent({
      teamId: owner.id,
      event: joinedEvent,
      latestSeq: 2,
    })
    await Promise.resolve()
    await Promise.resolve()

    expect(botsApiMock.getTeam).toHaveBeenCalledTimes(2)
    expect(useBots.getState().teamsById[owner.id]?.latestSeq).toBe(2)
    expect(useBots.getState().bots[0].team?.latestSeq).toBe(2)
    // Unseen activity indicator remains active (last viewed stays at 1 < latestSeq 2) until explicitly viewed.
    expect(useBots.getState().teamLastViewedSeqById[owner.id]).toBe(1)

    // Re-opening Team view explicitly marks it viewed up to seq 2.
    useBots.getState().markTeamViewed(owner.id, 2)
    expect(useBots.getState().teamLastViewedSeqById[owner.id]).toBe(2)
  })

  it('clears transcript, pagination, pins, pending quote, queued dock, and bot summary on newConversation and bots:conversation-cleared broadcasts', async () => {
    const bot = makeBot({
      id: 'bot-clear-1',
      name: 'Clearable',
      lastMessage: 'Old reply',
      lastMessageAt: 5000,
      unread: 3,
      queuedCount: 2,
      piSessionFile: 'chat-history.jsonl',
    })
    const pin: BotMessagePin = {
      botId: bot.id,
      messageId: 10,
      role: 'assistant',
      kind: 'text',
      at: 5000,
      pinnedAt: 5100,
      pinnedBy: { kind: 'user' },
      excerpt: 'Pinned text',
    }
    botsApiMock.list.mockResolvedValue({
      bots: [bot],
      groups: [],
      builtinGroupCollapsed: defaultBotBuiltinGroupCollapseState(),
      models: [MODEL],
      defaultModel: MODEL,
      defaultReasoningEffort: 'medium',
    })
    botsApiMock.open.mockResolvedValue({
      bot,
      models: [MODEL],
      model: MODEL,
      reasoningEffort: 'medium',
      transcript: {
        items: [
          { kind: 'user', id: '9', text: 'Hello', at: 4900 },
          { kind: 'assistant', id: '10', text: 'Old reply', thinking: '', streaming: false, at: 5000 },
        ],
        busy: false,
        queued: [{ id: 'q-1', text: 'Queued item' }],
      },
      pins: [pin],
      counts: { attachments: 2, knowledge: 1, pins: 1, routines: 0, workflows: 0 },
    })
    botsApiMock.newConversation.mockResolvedValue({
      botId: bot.id,
      clearedAt: 9000,
      deletedMessages: 2,
      deletedPins: 1,
      deletedAttachments: 1,
      purgedQueued: 1,
      previousPiSessionFile: 'chat-history.jsonl',
      previousCliSessionId: null,
    })

    await useBots.getState().hydrate()
    await useBots.getState().openBot(bot.id)
    useBots.getState().setPendingQuote(bot.id, {
      messageId: '10',
      author: 'bot',
      excerpt: 'Old reply',
    })

    const ok = await useBots.getState().newConversation(bot.id)
    expect(ok).toBe(true)
    expect(botsApiMock.newConversation).toHaveBeenCalledWith(bot.id)

    const state = useBots.getState()
    expect(state.transcripts[bot.id]?.items).toEqual([])
    expect(state.transcripts[bot.id]?.queued).toBeUndefined()
    expect(state.pinsByBot[bot.id]).toEqual([])
    expect(state.latestPinByBot[bot.id]).toBeNull()
    expect(state.countsByBot[bot.id]?.pins).toBe(0)
    expect(state.pendingQuotes[bot.id]).toBeNull()
    expect(state.conversationClearedAtByBot[bot.id]).toBe(9000)
    expect(state.bots[0]?.lastMessage).toBeNull()
    expect(state.bots[0]?.lastMessageAt).toBeNull()
    expect(state.bots[0]?.unread).toBe(0)
    expect(state.bots[0]?.queuedCount).toBe(0)
    expect(state.bots[0]?.piSessionFile).toBeNull()
    expect(toastMock).toHaveBeenCalledWith('info', 'New conversation started')

    // Subsequent incoming user event clears the transient empty-state marker.
    useBots.getState().observeEvent(bot.id, { type: 'user', text: 'Fresh start', messageId: '11', at: 9100 })
    expect(useBots.getState().conversationClearedAtByBot[bot.id]).toBeUndefined()
  })

  it('recovers to parent team when deleting an open sub-bot or when removed externally, and resets on parent cascade delete', async () => {
    const parent = makeBot({ id: 'parent-1', name: 'Parent Bot', parentBotId: null })
    const sub = makeBot({ id: 'sub-1', name: 'Worker Sub', parentBotId: parent.id })

    botsApiMock.list.mockResolvedValue({
      bots: [parent, sub],
      groups: [],
      builtinGroupCollapsed: defaultBotBuiltinGroupCollapseState(),
      models: [MODEL],
      defaultModel: MODEL,
      defaultReasoningEffort: 'medium',
    })
    botsApiMock.open.mockImplementation(async (botId) => ({
      bot: botId === sub.id ? sub : parent,
      transcript: EMPTY_TRANSCRIPT,
      model: MODEL,
      reasoningEffort: 'medium',
      models: [MODEL],
    }))
    botsApiMock.getTeam.mockResolvedValue({
      teamId: parent.id,
      leaderBotId: parent.id,
      participants: [],
      events: [],
      hasMore: false,
      oldestSeq: null,
      newestSeq: null,
      latestSeq: 2,
      totalEvents: 2,
    })
    botsApiMock.delete.mockResolvedValue(undefined)

    await useBots.getState().hydrate()
    await useBots.getState().openBot(sub.id)
    expect(useBots.getState().activeBotId).toBe(sub.id)

    // 1. Deleting the currently open sub-bot navigates back to parent's members view.
    await useBots.getState().deleteBot(sub.id)
    expect(useBots.getState().activeBotId).toBe(parent.id)
    expect(useBots.getState().pendingSubView).toBe('members')
    expect(botsApiMock.open).toHaveBeenCalledWith(parent.id)
    expect(botsApiMock.getTeam).toHaveBeenCalledWith(parent.id, expect.anything())

    // 2. External deletion (syncBots dropping active sub-bot) recovers to parent's members view with notice toast.
    useBots.getState().syncBots({ bots: [parent, sub] })
    await useBots.getState().openBot(sub.id)
    expect(useBots.getState().activeBotId).toBe(sub.id)
    toastMock.mockClear()

    useBots.getState().syncBots({ bots: [parent] })
    expect(useBots.getState().activeBotId).toBe(parent.id)
    expect(useBots.getState().pendingSubView).toBe('members')
    expect(toastMock).toHaveBeenCalledWith(
      'info',
      'Team member removed',
      expect.stringContaining('Worker Sub'),
    )

    // 3. Concurrent parent cascade deletion while sub-bot is open resets activeBotId to null with notice toast.
    useBots.getState().syncBots({ bots: [parent, sub] })
    await useBots.getState().openBot(sub.id)
    toastMock.mockClear()

    useBots.getState().syncBots({ bots: [] })
    expect(useBots.getState().activeBotId).toBeNull()
    expect(toastMock).toHaveBeenCalledWith(
      'info',
      'Team member removed',
      expect.stringContaining('team leader were deleted'),
    )

    // 4. Deleting parent locally while child sub-bot is open clears activeBotId cleanly.
    useBots.getState().syncBots({ bots: [parent, sub] })
    await useBots.getState().openBot(sub.id)
    await useBots.getState().deleteBot(parent.id)
    expect(useBots.getState().activeBotId).toBeNull()
  })

  it('loads, live-syncs active task indicators on bot list and team roster, and cancels tasks', async () => {
    const owner = makeBot({ id: 'bot-owner', name: 'Owner' })
    const sub = makeBot({ id: 'bot-sub', name: 'Sub', parentBotId: 'bot-owner' })
    useBots.getState().syncBots({ bots: [owner, sub], models: [MODEL], defaultModel: MODEL })
    useBots.setState({
      teamsById: {
        'bot-owner': {
          teamId: 'bot-owner',
          leaderBotId: 'bot-owner',
          participants: [
            {
              botId: 'bot-sub',
              name: 'Sub',
              role: 'member',
              status: 'idle',
              busy: false,
              compacting: false,
              waitingApproval: false,
              queuedCount: 0,
              avatarKind: 'emoji',
              avatarColor: 'blue',
              avatarEmoji: '🤖',
              avatarImageVersion: null,
              highWaterMark: 1,
              leftAt: null,
            },
          ],
          events: [],
          hasMore: false,
          oldestSeq: null,
          newestSeq: null,
          latestSeq: 1,
          totalEvents: 1,
        },
      },
    })

    const sampleTask = {
      taskId: 'wait:w1',
      kind: 'direct_wait' as const,
      status: 'waiting' as const,
      ownerBotId: 'bot-sub',
      title: 'Waiting on reply',
      target: { kind: 'bot' as const, id: 'bot-owner', name: 'Owner' },
      createdAt: 1000,
      updatedAt: 1000,
      startedAt: 1000,
      finishedAt: null,
      cancellable: true,
      nonCancellableReason: null,
      outcome: null,
      error: null,
      cancelledBy: null,
      refs: { sourceId: 'w1', targetBotId: 'bot-owner' },
    }
    botsApiMock.listTasks.mockResolvedValue({
      botId: 'bot-sub',
      tasks: [sampleTask],
      activeCount: 1,
      totalCount: 1,
      hasMore: false,
      updatedAt: 1000,
    })

    const loaded = await useBots.getState().loadBotTasks('bot-sub')
    expect(loaded).toHaveLength(1)
    expect(useBots.getState().countsByBot['bot-sub']?.activeTasks).toBe(1)

    // Live bots:tasks sync updates both bot list activeTasks AND team participant roster activeTasks!
    useBots.getState().syncBotTasks({
      botId: 'bot-sub',
      activeSummary: {
        activeCount: 1,
        waitingCount: 1,
        runningCount: 0,
        topTasks: [{ taskId: 'wait:w1', kind: 'direct_wait', status: 'waiting', title: 'Waiting on reply', targetName: 'Owner' }],
      },
      reason: 'wait_created',
      at: 1100,
    })
    expect(useBots.getState().bots.find((b) => b.id === 'bot-sub')?.activeTasks?.activeCount).toBe(1)
    expect(useBots.getState().teamsById['bot-owner']?.participants[0]?.activeTasks?.activeCount).toBe(1)

    // Cancel task delegates to API and returns structured result
    botsApiMock.cancelTask.mockResolvedValueOnce({
      ok: true,
      taskId: 'wait:w1',
      kind: 'direct_wait',
      status: 'cancelled',
      outcome: 'cancelled',
    })
    const cancelled = await useBots.getState().cancelBotTask('bot-sub', 'wait:w1')
    expect(cancelled.ok).toBe(true)
    expect(cancelled.outcome).toBe('cancelled')
    expect(botsApiMock.cancelTask).toHaveBeenCalledWith('bot-sub', 'wait:w1')
  })

  it('triggers a follow-up reload on overlapping bots:tasks invalidations without overwriting fresher counts, and cleans up task state on bot delete', async () => {
    const bot = makeBot({ id: 'bot-race', name: 'Race Bot' })
    useBots.setState({ bots: [bot], loaded: true })

    const activeTask = {
      taskId: 'wait:w-race',
      kind: 'direct_wait' as const,
      status: 'waiting' as const,
      ownerBotId: 'bot-race',
      title: 'Waiting on worker',
      target: { kind: 'bot' as const, id: 'bot-worker', name: 'Worker' },
      createdAt: 1000,
      updatedAt: 1000,
      startedAt: 1000,
      finishedAt: null,
      cancellable: true,
      nonCancellableReason: null,
      outcome: null,
      error: null,
      cancelledBy: null,
      refs: { sourceId: 'w-race', targetBotId: 'bot-worker' },
    }
    const completedTask = {
      ...activeTask,
      status: 'completed' as const,
      updatedAt: 1200,
      finishedAt: 1200,
      cancellable: false,
      outcome: 'replied',
    }

    let resolveFirst!: (val: {
      botId: string
      tasks: typeof activeTask[]
      activeCount: number
      totalCount: number
      hasMore: boolean
      updatedAt: number
    }) => void
    const firstPromise = new Promise<{
      botId: string
      tasks: typeof activeTask[]
      activeCount: number
      totalCount: number
      hasMore: boolean
      updatedAt: number
    }>((resolve) => {
      resolveFirst = resolve
    })

    let resolveSecond!: (val: {
      botId: string
      tasks: typeof completedTask[]
      activeCount: number
      totalCount: number
      hasMore: boolean
      updatedAt: number
    }) => void
    const secondPromise = new Promise<{
      botId: string
      tasks: typeof completedTask[]
      activeCount: number
      totalCount: number
      hasMore: boolean
      updatedAt: number
    }>((resolve) => {
      resolveSecond = resolve
    })

    let calls = 0
    botsApiMock.listTasks.mockImplementation(() => {
      calls += 1
      return calls === 1 ? firstPromise : secondPromise
    })

    // Start first fetch (captures stale state where task is still waiting)
    const inflight = useBots.getState().loadBotTasks('bot-race')
    expect(calls).toBe(1)

    // While first fetch is in-flight, rapid bots:tasks transition arrives saying task completed (activeCount = 0)
    useBots.getState().syncBotTasks({
      botId: 'bot-race',
      activeSummary: { activeCount: 0, waitingCount: 0, runningCount: 0, topTasks: [] },
      reason: 'wait_completed',
      at: 1200,
    })
    expect(useBots.getState().countsByBot['bot-race']?.activeTasks).toBe(0)

    // Resolve stale first fetch (activeCount = 1): must NOT overwrite fresher count 0, and MUST trigger follow-up fetch
    resolveFirst({
      botId: 'bot-race',
      tasks: [activeTask],
      activeCount: 1,
      totalCount: 1,
      hasMore: false,
      updatedAt: 1000,
    })
    await inflight
    // Allow .finally() microtask to launch follow-up fetch
    await Promise.resolve()
    await Promise.resolve()

    expect(useBots.getState().countsByBot['bot-race']?.activeTasks).toBe(0)
    expect(calls).toBe(2)

    // Resolve follow-up fetch with final completed state
    resolveSecond({
      botId: 'bot-race',
      tasks: [completedTask],
      activeCount: 0,
      totalCount: 1,
      hasMore: false,
      updatedAt: 1200,
    })
    await new Promise((r) => setTimeout(r, 0))

    expect(useBots.getState().tasksByBot['bot-race']).toHaveLength(1)
    expect(useBots.getState().tasksByBot['bot-race']?.[0]?.status).toBe('completed')
    expect(useBots.getState().tasksLoadedByBot['bot-race']).toBe(true)
    expect(useBots.getState().countsByBot['bot-race']?.activeTasks).toBe(0)

    // Deleting the bot clears all task maps cleanly
    botsApiMock.delete.mockResolvedValueOnce(undefined)
    await useBots.getState().deleteBot('bot-race')
    expect(useBots.getState().tasksByBot['bot-race']).toBeUndefined()
    expect(useBots.getState().tasksLoadedByBot['bot-race']).toBeUndefined()
    expect(useBots.getState().tasksLoadingByBot['bot-race']).toBeUndefined()
    expect(useBots.getState().tasksErrorByBot['bot-race']).toBeUndefined()
  })

  it('tracks session-local expandedParentIds, auto-expands active sub-bots without fighting manual collapse, prunes deleted parents, and tracks subBotEntryOrigin (#227)', async () => {
    const parentA = makeBot({ id: 'parent-a', name: 'Parent A' })
    const parentB = makeBot({ id: 'parent-b', name: 'Parent B' })
    const subA = makeBot({ id: 'sub-a', name: 'Sub A', parentBotId: 'parent-a' })
    const subB = makeBot({ id: 'sub-b', name: 'Sub B', parentBotId: 'parent-b' })

    useBots.getState().syncBots({ bots: [parentA, parentB, subA, subB] })
    expect(useBots.getState().expandedParentIds).toEqual({})
    expect(useBots.getState().subBotEntryOrigin).toBe('members')

    // Manual toggle expands/collapses independently and survives showList()
    useBots.getState().toggleParentExpanded('parent-b')
    expect(useBots.getState().expandedParentIds).toEqual({ 'parent-b': true })

    botsApiMock.open.mockImplementation(async (botId) => {
      const bot = [parentA, parentB, subA, subB].find((b) => b.id === botId)!
      return {
        bot,
        transcript: EMPTY_TRANSCRIPT,
        model: MODEL,
        reasoningEffort: 'medium',
        models: [MODEL],
      }
    })

    // Opening subA from main list sets origin='list' and auto-expands parent-a while preserving parent-b
    await useBots.getState().openBot('sub-a', { origin: 'list' })
    expect(useBots.getState().subBotEntryOrigin).toBe('list')
    expect(useBots.getState().expandedParentIds).toEqual({ 'parent-a': true, 'parent-b': true })

    // Manually collapsing parent-a while sub-a stays open is NOT overridden by subsequent syncBots live updates
    useBots.getState().toggleParentExpanded('parent-a')
    expect(useBots.getState().expandedParentIds).toEqual({ 'parent-b': true })
    useBots.getState().syncBots({
      bots: [parentA, parentB, { ...subA, busy: true }, subB],
    })
    expect(useBots.getState().expandedParentIds).toEqual({ 'parent-b': true })

    // Switching away to parent-b and back to sub-a via Members re-triggers auto-expand and sets origin='members'
    await useBots.getState().openBot('parent-b')
    await useBots.getState().openBot('sub-a', { origin: 'members' })
    expect(useBots.getState().subBotEntryOrigin).toBe('members')
    expect(useBots.getState().expandedParentIds).toEqual({ 'parent-a': true, 'parent-b': true })

    // showList() preserves session-local expandedParentIds
    useBots.getState().showList()
    expect(useBots.getState().activeBotId).toBeNull()
    expect(useBots.getState().expandedParentIds).toEqual({ 'parent-a': true, 'parent-b': true })

    // Deleting parent-b prunes its ID without resetting parent-a
    useBots.getState().syncBots({ bots: [parentA, subA] })
    expect(useBots.getState().expandedParentIds).toEqual({ 'parent-a': true })

    // reset() clears session-local expansion state back to collapsed default
    useBots.getState().reset()
    expect(useBots.getState().expandedParentIds).toEqual({})
    expect(useBots.getState().subBotEntryOrigin).toBe('members')
  })

  it('auto-expands parent when openBot(subId) completes before hydrate()/syncBots() loads the parent, then still respects manual collapse (#227)', async () => {
    const parent = makeBot({ id: 'parent-late', name: 'Late Parent' })
    const sub = makeBot({ id: 'sub-late', name: 'Late Sub', parentBotId: parent.id })

    // Simulate BotsWindowApp bots:navigate firing openBot(sub.id) before hydrate() resolves.
    botsApiMock.open.mockResolvedValueOnce({
      bot: sub,
      transcript: EMPTY_TRANSCRIPT,
      model: MODEL,
      reasoningEffort: 'medium',
      models: [MODEL],
    })
    await useBots.getState().openBot(sub.id)
    expect(useBots.getState().activeBotId).toBe(sub.id)
    // Parent is not in bots yet, so expansion cannot happen yet — and latch must NOT prevent later expansion.
    expect(useBots.getState().expandedParentIds).toEqual({})

    // Now hydrate() returns the full list containing the parent -> parent auto-expands!
    botsApiMock.list.mockResolvedValueOnce({
      bots: [parent, sub],
      groups: [],
      builtinGroupCollapsed: defaultBotBuiltinGroupCollapseState(),
      models: [MODEL],
      defaultModel: MODEL,
      defaultReasoningEffort: 'medium',
    })
    await useBots.getState().hydrate()
    expect(useBots.getState().expandedParentIds).toEqual({ [parent.id]: true })

    // Once resolved and latched, manual collapse is still preserved across subsequent syncBots updates.
    useBots.getState().toggleParentExpanded(parent.id)
    expect(useBots.getState().expandedParentIds).toEqual({})
    useBots.getState().syncBots({ bots: [parent, { ...sub, busy: true }] })
    expect(useBots.getState().expandedParentIds).toEqual({})
  })

  it('prunes teamCardsRevisionByTeam and teamCardsLastEventByTeam in syncBots when a team leader is deleted externally (#240)', () => {
    const leaderA = makeBot({ id: 'leader-a', name: 'Leader A' })
    const leaderB = makeBot({ id: 'leader-b', name: 'Leader B' })
    useBots.getState().syncBots({ bots: [leaderA, leaderB] })

    useBots.getState().observeTeamCardsEvent({
      teamId: leaderA.id,
      seq: 1,
      type: 'board.created',
      boardId: 'brd-a',
      cardId: null,
      at: 1000,
    })
    useBots.getState().observeTeamCardsEvent({
      teamId: leaderB.id,
      seq: 2,
      type: 'board.created',
      boardId: 'brd-b',
      cardId: null,
      at: 1001,
    })
    expect(useBots.getState().teamCardsRevisionByTeam[leaderA.id]).toBe(1)
    expect(useBots.getState().teamCardsRevisionByTeam[leaderB.id]).toBe(1)

    // External deletion removes leaderA from bots:list
    useBots.getState().syncBots({ bots: [leaderB] })
    expect(useBots.getState().teamCardsRevisionByTeam[leaderA.id]).toBeUndefined()
    expect(useBots.getState().teamCardsLastEventByTeam[leaderA.id]).toBeUndefined()
    expect(useBots.getState().teamCardsRevisionByTeam[leaderB.id]).toBe(1)
    expect(useBots.getState().teamCardsLastEventByTeam[leaderB.id]?.seq).toBe(2)
  })
})
