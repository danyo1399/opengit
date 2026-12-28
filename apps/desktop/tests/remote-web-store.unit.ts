/**
 * Unit tests for Remote Web store (`useRemoteBots`) SSE reconnect channel refresh
 * and hydrate/reconnect deleted-sub-bot recovery (#185).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { EMPTY_TRANSCRIPT, type AgentModelInfo } from '@shared/agentChat'
import {
  defaultBotBuiltinGroupCollapseState,
  defaultBotSettings,
  type BotChannelDetail,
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
  getChannel: vi.fn<(botId: string, opts?: unknown) => Promise<BotChannelDetail>>(),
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

function makeChannelDetail(channelId: string, latestSeq: number): BotChannelDetail {
  return {
    channelId,
    ownerBotId: channelId,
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
      channelsById: {},
      channelLoadingById: {},
      channelErrorById: {},
      channelQueryById: {},
      channelLastViewedSeqById: {},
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
      degraded: null,
    })
    remoteApiMock.openBot.mockImplementation(async (botId) => ({
      bot: botId === parent.id ? parent : other,
      transcript: EMPTY_TRANSCRIPT,
      model: MODEL,
      reasoningEffort: 'medium',
      models: [MODEL],
    }))
    remoteApiMock.getChannel
      .mockResolvedValueOnce(makeChannelDetail(parent.id, 3))
      .mockResolvedValueOnce(makeChannelDetail(other.id, 1))
      .mockResolvedValueOnce(makeChannelDetail(parent.id, 7))

    await useRemoteBots.getState().bootstrap()
    expect(capturedStreamHandlers).not.toBeNull()

    await useRemoteBots.getState().openBot(parent.id, { subView: 'channel' })
    await useRemoteBots.getState().loadChannel(parent.id, { filter: 'messages', query: 'deploy' })
    await useRemoteBots.getState().loadChannel(other.id)
    expect(Object.keys(useRemoteBots.getState().channelsById).sort()).toEqual([parent.id, other.id])

    // Simulate SSE reconnect: inactive channel cache is pruned and active channel re-fetches with its active query.
    capturedStreamHandlers!.onOpen(true)
    await vi.waitFor(() => {
      expect(useRemoteBots.getState().channelsById[parent.id]?.latestSeq).toBe(7)
    })
    expect(useRemoteBots.getState().channelsById[other.id]).toBeUndefined()
    expect(remoteApiMock.getChannel).toHaveBeenLastCalledWith(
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
      degraded: null,
    })

    capturedStreamHandlers!.onOpen(true)
    await vi.waitFor(() => {
      expect(useRemoteBots.getState().activeBotId).toBe(parent.id)
    })
    expect(useRemoteBots.getState().pendingSubView).toBe('channel')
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
      degraded: null,
    })
    await useRemoteBots.getState().hydrate()
    expect(useRemoteBots.getState().activeBotId).toBeNull()
    expect(historyState.pathname).toBe('/')
    expect(useRemoteBots.getState().toasts.some((t) => t.detail?.includes('parent bot were deleted'))).toBe(true)
  })
})
