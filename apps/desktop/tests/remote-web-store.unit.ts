/**
 * Unit tests for Remote Web store (`useRemoteBots`) SSE reconnect channel refresh
 * and hydrate/reconnect deleted-sub-bot recovery (#185).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { EMPTY_TRANSCRIPT, type AgentModelInfo } from '@shared/agentChat'
import {
  defaultBotBuiltinGroupCollapseState,
  defaultBotSettings,
  type BotTeamDetail,
} from '@shared/bots'
import type { RemoteWebBotDetailResponse, RemoteWebBotListResponse, RemoteWebBotSummary } from '@shared/remoteWeb'
import type { EventStreamHandlers } from '../src/remote-web/src/api'

let capturedStreamHandlers: EventStreamHandlers | null = null

const remoteApiMock = {
  getSession: vi.fn(),
  login: vi.fn(),
  logout: vi.fn(),
  listBots: vi.fn<() => Promise<RemoteWebBotListResponse>>(),
  openBot: vi.fn<(botId: string) => Promise<RemoteWebBotDetailResponse>>(),
  getTeam: vi.fn<(botId: string, opts?: unknown) => Promise<BotTeamDetail>>(),
  listBotSkillInclusions: vi.fn(),
  markRead: vi.fn(),
  deleteBot: vi.fn(),
}

vi.mock('../src/remote-web/src/api', () => ({
  remoteApi: remoteApiMock,
  RemoteApiError: class RemoteApiError extends Error {
    readonly status: number
    constructor(status: number, message: string) {
      super(message)
      this.status = status
    }
  },
  isRemoteNetworkError: () => false,
  remoteErrorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  setUnauthorizedHandler: vi.fn(),
  openRemoteEventStream: vi.fn((handlers: EventStreamHandlers) => {
    capturedStreamHandlers = handlers
    return () => {
      capturedStreamHandlers = null
    }
  }),
}))

const MODEL: AgentModelInfo = {
  provider: 'standin',
  providerName: 'Stand-in',
  id: 'stand-in',
  name: 'Stand-in',
  images: false,
}

function makeWebBot(overrides: Partial<RemoteWebBotSummary> = {}): RemoteWebBotSummary {
  return {
    id: 'parent-1',
    name: 'Parent Bot',
    parentBotId: null,
    groupId: null,
    about: 'Owner.',
    createdAt: 1000,
    updatedAt: 1000,
    model: null,
    resolvedModel: MODEL,
    reasoningEffort: null,
    settings: defaultBotSettings(),
    mcpServers: [],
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
    hasSession: false,
    ...overrides,
  }
}

function makeTeamDetail(teamId: string, latestSeq: number): BotTeamDetail {
  return {
    teamId,
    leaderBotId: teamId,
    participants: [],
    events: [],
    hasMore: false,
    oldestSeq: null,
    newestSeq: null,
    latestSeq,
    totalEvents: latestSeq,
  }
}

// Provide minimal browser window/document/localStorage globals for the Remote Web store under Node Vitest.
const historyState = { pathname: '/' }
const replaceStateSpy = vi.fn((_state: unknown, _title: string, url?: string | URL | null) => {
  if (typeof url === 'string') historyState.pathname = url
})
const pushStateSpy = vi.fn((_state: unknown, _title: string, url?: string | URL | null) => {
  if (typeof url === 'string') historyState.pathname = url
})

if (typeof globalThis.window === 'undefined') {
  ;(globalThis as Record<string, unknown>).window = {
    location: historyState,
    history: {
      replaceState: replaceStateSpy,
      pushState: pushStateSpy,
    },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    matchMedia: () => ({ matches: false }),
    localStorage: {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
    },
  }
}
if (typeof globalThis.document === 'undefined') {
  ;(globalThis as Record<string, unknown>).document = {
    documentElement: {
      dataset: {},
      style: { setProperty: () => undefined },
      removeAttribute: () => undefined,
    },
  }
}

const { useRemoteBots } = await import('../src/remote-web/src/store')

describe('Remote Web store: reconnect channel refresh & hydrate deleted-sub-bot recovery (#185)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    capturedStreamHandlers = null
    historyState.pathname = '/'
    useRemoteBots.setState({
      authStatus: 'authenticated',
      bots: [],
      activeBotId: null,
      pendingSubView: null,
      teamsById: {},
      teamLoadingById: {},
      teamErrorById: {},
      teamQueryById: {},
      teamLastViewedSeqById: {},
      toasts: [],
      degraded: null,
    })
    remoteApiMock.listBotSkillInclusions.mockResolvedValue([])
    remoteApiMock.markRead.mockResolvedValue(undefined)
  })

  it('prunes inactive cached channels and refreshes the active bot channel on SSE reconnect', async () => {
    const parent = makeWebBot({ id: 'parent-1', name: 'Parent One' })
    const other = makeWebBot({ id: 'parent-2', name: 'Parent Two' })

    remoteApiMock.getSession.mockResolvedValue({ authenticated: true, apiKeyConfigured: true, theme: 'dark' })
    remoteApiMock.listBots.mockResolvedValue({
      bots: [parent, other],
      groups: [],
      builtinGroupCollapsed: defaultBotBuiltinGroupCollapseState(),
      models: [MODEL],
      defaultModel: MODEL,
      defaultReasoningEffort: 'medium',
      mcpServers: [],
      messageCollapseMaxLines: 30,
      degraded: null,
    })
    remoteApiMock.openBot.mockImplementation(async (botId) => ({
      bot: botId === parent.id ? parent : other,
      transcript: EMPTY_TRANSCRIPT,
      model: MODEL,
      reasoningEffort: 'medium',
      models: [MODEL],
    }))
    remoteApiMock.getTeam
      .mockResolvedValueOnce(makeTeamDetail(parent.id, 3))
      .mockResolvedValueOnce(makeTeamDetail(other.id, 1))
      .mockResolvedValueOnce(makeTeamDetail(parent.id, 7))

    await useRemoteBots.getState().bootstrap()
    expect(capturedStreamHandlers).not.toBeNull()

    await useRemoteBots.getState().openBot(parent.id, { subView: 'team' })
    await useRemoteBots.getState().loadTeam(parent.id, { filter: 'messages', query: 'deploy' })
    await useRemoteBots.getState().loadTeam(other.id)
    expect(Object.keys(useRemoteBots.getState().teamsById).sort()).toEqual([parent.id, other.id])

    // Simulate SSE reconnect: inactive team cache is pruned and active team re-fetches with its active query.
    capturedStreamHandlers!.onOpen(true)
    await vi.waitFor(() => {
      expect(useRemoteBots.getState().teamsById[parent.id]?.latestSeq).toBe(7)
    })
    expect(useRemoteBots.getState().teamsById[other.id]).toBeUndefined()
    expect(remoteApiMock.getTeam).toHaveBeenLastCalledWith(
      parent.id,
      expect.objectContaining({ filter: 'messages', query: 'deploy' }),
    )
  })

  it('recovers to surviving parent channel on hydrate() and SSE reconnect when open sub-bot was deleted while disconnected', async () => {
    const parent = makeWebBot({ id: 'parent-1', name: 'Parent Bot' })
    const sub = makeWebBot({ id: 'sub-1', name: 'Worker Sub', parentBotId: parent.id })

    remoteApiMock.getSession.mockResolvedValue({ authenticated: true, apiKeyConfigured: true, theme: 'dark' })
    remoteApiMock.listBots.mockResolvedValueOnce({
      bots: [parent, sub],
      groups: [],
      builtinGroupCollapsed: defaultBotBuiltinGroupCollapseState(),
      models: [MODEL],
      defaultModel: MODEL,
      defaultReasoningEffort: 'medium',
      mcpServers: [],
      messageCollapseMaxLines: 30,
      degraded: null,
    })
    remoteApiMock.openBot.mockImplementation(async (botId) => ({
      bot: botId === sub.id ? sub : parent,
      transcript: EMPTY_TRANSCRIPT,
      model: MODEL,
      reasoningEffort: 'medium',
      models: [MODEL],
    }))

    await useRemoteBots.getState().bootstrap()
    await useRemoteBots.getState().openBot(sub.id)
    expect(useRemoteBots.getState().activeBotId).toBe(sub.id)
    expect(historyState.pathname).toBe(`/b/${sub.id}`)

    // Sub-bot is deleted while disconnected; SSE reconnect runs hydrate() first.
    remoteApiMock.openBot.mockClear()
    remoteApiMock.listBots.mockResolvedValueOnce({
      bots: [parent],
      groups: [],
      builtinGroupCollapsed: defaultBotBuiltinGroupCollapseState(),
      models: [MODEL],
      defaultModel: MODEL,
      defaultReasoningEffort: 'medium',
      mcpServers: [],
      messageCollapseMaxLines: 30,
      degraded: null,
    })

    capturedStreamHandlers!.onOpen(true)
    await vi.waitFor(() => {
      expect(useRemoteBots.getState().activeBotId).toBe(parent.id)
    })
    expect(useRemoteBots.getState().pendingSubView).toBe('members')
    expect(historyState.pathname).toBe(`/b/${parent.id}`)
    expect(useRemoteBots.getState().toasts.some((t) => t.detail?.includes('Worker Sub'))).toBe(true)
    // Stale openBot(sub.id) was NOT called on reconnect; only parent channel was opened.
    expect(remoteApiMock.openBot).toHaveBeenCalledTimes(1)
    expect(remoteApiMock.openBot).toHaveBeenCalledWith(parent.id)

    // Concurrent parent cascade deletion during hydrate() resets cleanly to `/` with notice toast.
    useRemoteBots.setState({ bots: [parent, sub], activeBotId: sub.id, toasts: [] })
    historyState.pathname = `/b/${sub.id}`
    remoteApiMock.listBots.mockResolvedValueOnce({
      bots: [],
      groups: [],
      builtinGroupCollapsed: defaultBotBuiltinGroupCollapseState(),
      models: [MODEL],
      defaultModel: MODEL,
      defaultReasoningEffort: 'medium',
      mcpServers: [],
      messageCollapseMaxLines: 30,
      degraded: null,
    })
    await useRemoteBots.getState().hydrate()
    expect(useRemoteBots.getState().activeBotId).toBeNull()
    expect(historyState.pathname).toBe('/')
    expect(useRemoteBots.getState().toasts.some((t) => t.detail?.includes('team leader were deleted'))).toBe(true)
  })

  it('manages session-local expandedParentIds, auto-expands on sub-bot open/deep-link, respects manual collapse across SSE updates & reconnect, and tracks subBotEntryOrigin (#227)', async () => {
    const parentA = makeWebBot({ id: 'parent-a', name: 'Parent A' })
    const parentB = makeWebBot({ id: 'parent-b', name: 'Parent B' })
    const subA = makeWebBot({ id: 'sub-a', name: 'Sub A', parentBotId: parentA.id })
    const subB = makeWebBot({ id: 'sub-b', name: 'Sub B', parentBotId: parentB.id })

    useRemoteBots.setState({
      expandedParentIds: {},
      subBotEntryOrigin: 'members',
    })

    remoteApiMock.getSession.mockResolvedValue({ authenticated: true, apiKeyConfigured: true, theme: 'dark' })
    remoteApiMock.listBots.mockResolvedValue({
      bots: [parentA, parentB, subA, subB],
      groups: [],
      builtinGroupCollapsed: defaultBotBuiltinGroupCollapseState(),
      models: [MODEL],
      defaultModel: MODEL,
      defaultReasoningEffort: 'medium',
      mcpServers: [],
      messageCollapseMaxLines: 30,
      degraded: null,
    })
    remoteApiMock.openBot.mockImplementation(async (botId) => {
      const bot = [parentA, parentB, subA, subB].find((b) => b.id === botId)!
      return {
        bot,
        transcript: EMPTY_TRANSCRIPT,
        model: MODEL,
        reasoningEffort: 'medium',
        models: [MODEL],
      }
    })

    // Deep-link `/b/sub-a` auto-expands parent-a and defaults origin to 'members'
    historyState.pathname = '/b/sub-a'
    await useRemoteBots.getState().bootstrap()
    expect(useRemoteBots.getState().activeBotId).toBe('sub-a')
    expect(useRemoteBots.getState().subBotEntryOrigin).toBe('members')
    expect(useRemoteBots.getState().expandedParentIds).toEqual({ 'parent-a': true })

    // Open sub-b from main list -> origin='list', parent-b auto-expanded while parent-a preserved
    await useRemoteBots.getState().openBot('sub-b', { origin: 'list' })
    expect(useRemoteBots.getState().subBotEntryOrigin).toBe('list')
    expect(useRemoteBots.getState().expandedParentIds).toEqual({ 'parent-a': true, 'parent-b': true })

    // Manually collapse parent-b while sub-b stays active; SSE bots:list and SSE reconnect must NOT re-expand or reset origin
    useRemoteBots.getState().toggleParentExpanded('parent-b')
    expect(useRemoteBots.getState().expandedParentIds).toEqual({ 'parent-a': true })

    capturedStreamHandlers!.onEvent('bots:list', {
      bots: [parentA, parentB, subA, { ...subB, busy: true }],
    })
    expect(useRemoteBots.getState().expandedParentIds).toEqual({ 'parent-a': true })
    expect(useRemoteBots.getState().subBotEntryOrigin).toBe('list')

    capturedStreamHandlers!.onOpen(true)
    await vi.waitFor(() => {
      expect(remoteApiMock.openBot).toHaveBeenLastCalledWith('sub-b')
    })
    expect(useRemoteBots.getState().expandedParentIds).toEqual({ 'parent-a': true })
    expect(useRemoteBots.getState().subBotEntryOrigin).toBe('list')

    // showList() keeps expandedParentIds intact for narrow/mobile back-to-list navigation
    useRemoteBots.getState().showList()
    expect(useRemoteBots.getState().activeBotId).toBeNull()
    expect(useRemoteBots.getState().expandedParentIds).toEqual({ 'parent-a': true })

    // SSE bots:list prunes deleted parent-a without affecting other state
    capturedStreamHandlers!.onEvent('bots:list', {
      bots: [parentB, subB],
    })
    expect(useRemoteBots.getState().expandedParentIds).toEqual({})

    // Unauthorized reset clears expansion state
    useRemoteBots.getState().toggleParentExpanded('parent-b')
    expect(useRemoteBots.getState().expandedParentIds).toEqual({ 'parent-b': true })
    useRemoteBots.getState().handleUnauthorized('Expired')
    expect(useRemoteBots.getState().expandedParentIds).toEqual({})
  })

  it('auto-expands parent when openBot(subId) completes before hydrate()/bots:list loads the parent, then still respects manual collapse (#227)', async () => {
    const parent = makeWebBot({ id: 'parent-late', name: 'Late Parent' })
    const sub = makeWebBot({ id: 'sub-late', name: 'Late Sub', parentBotId: parent.id })

    useRemoteBots.setState({
      bots: [],
      activeBotId: null,
      expandedParentIds: {},
      subBotEntryOrigin: 'members',
    })

    // Simulate openBot(sub.id) resolving before listBots() has delivered the parent.
    remoteApiMock.openBot.mockResolvedValueOnce({
      bot: sub,
      transcript: EMPTY_TRANSCRIPT,
      model: MODEL,
      reasoningEffort: 'medium',
      models: [MODEL],
    })
    await useRemoteBots.getState().openBot(sub.id, { pushHistory: false })
    expect(useRemoteBots.getState().activeBotId).toBe(sub.id)
    expect(useRemoteBots.getState().expandedParentIds).toEqual({})

    // Subsequent hydrate() delivers [parent, sub] -> parent auto-expands!
    remoteApiMock.listBots.mockResolvedValueOnce({
      bots: [parent, sub],
      groups: [],
      builtinGroupCollapsed: defaultBotBuiltinGroupCollapseState(),
      models: [MODEL],
      defaultModel: MODEL,
      defaultReasoningEffort: 'medium',
      mcpServers: [],
      messageCollapseMaxLines: 30,
      degraded: null,
    })
    await useRemoteBots.getState().hydrate()
    expect(useRemoteBots.getState().expandedParentIds).toEqual({ [parent.id]: true })

    // Manual collapse is then preserved across subsequent hydrate() / list refreshes.
    useRemoteBots.getState().toggleParentExpanded(parent.id)
    expect(useRemoteBots.getState().expandedParentIds).toEqual({})
    remoteApiMock.listBots.mockResolvedValueOnce({
      bots: [parent, { ...sub, busy: true }],
      groups: [],
      builtinGroupCollapsed: defaultBotBuiltinGroupCollapseState(),
      models: [MODEL],
      defaultModel: MODEL,
      defaultReasoningEffort: 'medium',
      mcpServers: [],
      messageCollapseMaxLines: 30,
      degraded: null,
    })
    await useRemoteBots.getState().hydrate()
    expect(useRemoteBots.getState().expandedParentIds).toEqual({})
  })

  it('prunes teamCardsRevisionByTeam and teamCardsLastEventByTeam on SSE bots:list when a team leader is deleted externally (#240)', async () => {
    const leaderA = makeWebBot({ id: 'rw-leader-a', name: 'RW Leader A' })
    const leaderB = makeWebBot({ id: 'rw-leader-b', name: 'RW Leader B' })

    remoteApiMock.getSession.mockResolvedValueOnce({
      authenticated: true,
      profileName: 'Test',
      theme: 'dark',
    })
    remoteApiMock.listBots.mockResolvedValueOnce({
      bots: [leaderA, leaderB],
      groups: [],
      builtinGroupCollapsed: defaultBotBuiltinGroupCollapseState(),
      models: [MODEL],
      defaultModel: MODEL,
      defaultReasoningEffort: 'medium',
      mcpServers: [],
      messageCollapseMaxLines: 30,
      degraded: null,
    })
    await useRemoteBots.getState().bootstrap()
    expect(capturedStreamHandlers).not.toBeNull()

    capturedStreamHandlers!.onEvent('bots:team-cards', {
      teamId: leaderA.id,
      seq: 1,
      type: 'board.created',
      boardId: 'brd-a',
      cardId: null,
      at: 1000,
    })
    capturedStreamHandlers!.onEvent('bots:team-cards', {
      teamId: leaderB.id,
      seq: 2,
      type: 'board.created',
      boardId: 'brd-b',
      cardId: null,
      at: 1001,
    })
    expect(useRemoteBots.getState().teamCardsRevisionByTeam[leaderA.id]).toBe(1)
    expect(useRemoteBots.getState().teamCardsRevisionByTeam[leaderB.id]).toBe(1)

    // SSE bots:list drops leaderA -> prune leaderA Team Cards cache, preserve leaderB
    capturedStreamHandlers!.onEvent('bots:list', {
      bots: [leaderB],
    })
    expect(useRemoteBots.getState().teamCardsRevisionByTeam[leaderA.id]).toBeUndefined()
    expect(useRemoteBots.getState().teamCardsLastEventByTeam[leaderA.id]).toBeUndefined()
    expect(useRemoteBots.getState().teamCardsRevisionByTeam[leaderB.id]).toBe(1)
    expect(useRemoteBots.getState().teamCardsLastEventByTeam[leaderB.id]?.seq).toBe(2)
  })

  it('hydrates messageCollapseMaxLines from GET /api/bots, updates live on bots:settings SSE, and resets on unauthorized (#242)', async () => {
    const bot = makeWebBot({ id: 'collapse-bot', name: 'Collapse Bot' })
    remoteApiMock.getSession.mockResolvedValueOnce({
      authenticated: true,
      apiKeyConfigured: true,
      theme: 'dark',
    })
    remoteApiMock.listBots.mockResolvedValueOnce({
      bots: [bot],
      groups: [],
      builtinGroupCollapsed: defaultBotBuiltinGroupCollapseState(),
      models: [MODEL],
      defaultModel: MODEL,
      defaultReasoningEffort: 'medium',
      mcpServers: [],
      messageCollapseMaxLines: 14,
      degraded: null,
    })

    await useRemoteBots.getState().bootstrap()
    expect(useRemoteBots.getState().messageCollapseMaxLines).toBe(14)

    capturedStreamHandlers!.onEvent('bots:settings', { messageCollapseMaxLines: 0 })
    expect(useRemoteBots.getState().messageCollapseMaxLines).toBe(0)

    capturedStreamHandlers!.onEvent('bots:settings', { messageCollapseMaxLines: 45 })
    expect(useRemoteBots.getState().messageCollapseMaxLines).toBe(45)

    // Invalid SSE value falls back safely to default 30
    capturedStreamHandlers!.onEvent('bots:settings', { messageCollapseMaxLines: -5 })
    expect(useRemoteBots.getState().messageCollapseMaxLines).toBe(30)

    // Unauthorized reset restores default 30
    capturedStreamHandlers!.onEvent('bots:settings', { messageCollapseMaxLines: 10 })
    expect(useRemoteBots.getState().messageCollapseMaxLines).toBe(10)
    useRemoteBots.getState().handleUnauthorized('Expired')
    expect(useRemoteBots.getState().messageCollapseMaxLines).toBe(30)
  })
})
