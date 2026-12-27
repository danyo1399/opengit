import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActivityEntry } from '@shared/activity'
import type { BotAiExchangeDetail } from '@shared/botAiExchanges'

const appApiMock = {
  activityLog: vi.fn<(scope: string, repoPath?: string) => Promise<ActivityEntry[]>>(),
  activityRepositories: vi.fn<() => Promise<string[]>>(),
  clearActivity: vi.fn<(scope: string, repoPath?: string) => Promise<void>>(),
}

vi.mock('@renderer/api/client', () => ({
  api: {
    app: appApiMock,
  },
}))

const {
  DEFAULT_ACTIVITY_SCROLL,
  activityLogKey,
  activityScrollKey,
  resolveActivityScope,
  useActivity,
} = await import('@renderer/state/activityStore')

const { BotAiExchangeInspectorContent } = await import('@renderer/components/BotAiExchangeInspector')

function makeEntry(overrides: Partial<ActivityEntry> = {}): ActivityEntry {
  return {
    id: 1,
    scope: 'application',
    repoPath: null,
    at: 1_700_000_000_000,
    label: 'Action',
    detail: 'Some detail',
    durationMs: 12,
    ok: true,
    error: '',
    ...overrides,
  }
}

describe('activityStore view state & persistence', () => {
  beforeEach(() => {
    useActivity.getState().reset()
    vi.clearAllMocks()
    appApiMock.activityLog.mockResolvedValue([])
    appApiMock.activityRepositories.mockResolvedValue([])
    appApiMock.clearActivity.mockResolvedValue(undefined)
  })

  it('resolves default and explicit scopes with graceful repository fallback', () => {
    expect(resolveActivityScope(null, true)).toBe('repository')
    expect(resolveActivityScope(null, false)).toBe('application')
    expect(resolveActivityScope('repository', true)).toBe('repository')
    expect(resolveActivityScope('repository', false)).toBe('application')
    expect(resolveActivityScope('application', true)).toBe('application')
    expect(resolveActivityScope('bot', false)).toBe('bot')
    expect(resolveActivityScope('bot', true)).toBe('bot')
  })

  it('persists scope, bot filter, text filter, errorsOnly, and expandedId toggles', () => {
    const store = useActivity.getState()
    expect(store.scope).toBeNull()
    expect(store.selectedBotId).toBe('')
    expect(store.filter).toBe('')
    expect(store.errorsOnly).toBe(false)
    expect(store.expandedId).toBeNull()

    store.setScope('bot')
    store.setSelectedBotId('bot-alpha')
    store.setFilter('timeout')
    store.toggleErrorsOnly()
    store.toggleExpandedId(42)

    let state = useActivity.getState()
    expect(state.scope).toBe('bot')
    expect(state.selectedBotId).toBe('bot-alpha')
    expect(state.filter).toBe('timeout')
    expect(state.errorsOnly).toBe(true)
    expect(state.expandedId).toBe(42)

    // Toggling same expandedId collapses it; toggling errorsOnly turns it off.
    store.toggleExpandedId(42)
    store.toggleErrorsOnly()
    state = useActivity.getState()
    expect(state.expandedId).toBeNull()
    expect(state.errorsOnly).toBe(false)

    store.setErrorsOnly(true)
    store.setExpandedId(99)
    expect(useActivity.getState().errorsOnly).toBe(true)
    expect(useActivity.getState().expandedId).toBe(99)
  })

  it('persists AI Request Inspector state while open, resets on new exchange/close/scope change, and ignores updates when closed', () => {
    const store = useActivity.getState()

    // Updating inspector UI while closed is a no-op.
    store.updateInspectorUi({ tab: 'response', search: 'ignored', scrollTop: 120 })
    expect(useActivity.getState().inspector.exchangeId).toBeNull()
    expect(useActivity.getState().inspector.tab).toBe('request')
    expect(useActivity.getState().inspector.search).toBe('')

    store.setScope('bot')
    store.openInspector('ex-1')
    store.updateInspectorUi({
      tab: 'response',
      search: 'needle',
      openMap: { 'resp-text-0': false, 'resp-thinking-0': true },
      defaultExpanded: false,
      earlierContextExpanded: true,
      helpOpen: true,
      scrollTop: 340,
    })

    // Re-opening the same exchange keeps its UI state intact.
    store.openInspector('ex-1')
    expect(useActivity.getState().inspector).toEqual({
      exchangeId: 'ex-1',
      tab: 'response',
      search: 'needle',
      openMap: { 'resp-text-0': false, 'resp-thinking-0': true },
      defaultExpanded: false,
      earlierContextExpanded: true,
      helpOpen: true,
      scrollTop: 340,
    })

    // Opening a different exchange resets inspector UI to defaults.
    store.openInspector('ex-2')
    expect(useActivity.getState().inspector).toEqual({
      exchangeId: 'ex-2',
      tab: 'request',
      search: '',
      openMap: {},
      defaultExpanded: true,
      earlierContextExpanded: false,
      helpOpen: false,
      scrollTop: 0,
    })

    // Switching scope away from 'bot' closes the inspector and resets its UI state.
    store.updateInspectorUi({ tab: 'raw', search: 'payload' })
    store.setScope('repository')
    expect(useActivity.getState().inspector.exchangeId).toBeNull()
    expect(useActivity.getState().inspector.tab).toBe('request')
    expect(useActivity.getState().inspector.search).toBe('')

    // Explicit close persists as closed.
    store.setScope('bot')
    store.openInspector('ex-3')
    store.updateInspectorUi({ tab: 'response', scrollTop: 90 })
    store.closeInspector()
    expect(useActivity.getState().inspector.exchangeId).toBeNull()
    expect(useActivity.getState().inspector.tab).toBe('request')
    expect(useActivity.getState().inspector.scrollTop).toBe(0)
  })

  it('tracks per-scope/log scroll offset and atEnd independently without clobbering on live appends', () => {
    const store = useActivity.getState()
    const appKey = activityScrollKey('application')
    const repoAKey = activityScrollKey('repository', '/repos/a')
    const repoBKey = activityScrollKey('repository', '/repos/b')
    const botAllKey = activityScrollKey('bot', undefined, '')
    const botOneKey = activityScrollKey('bot', undefined, 'bot-1')

    expect(new Set([appKey, repoAKey, repoBKey, botAllKey, botOneKey]).size).toBe(5)
    expect(DEFAULT_ACTIVITY_SCROLL).toEqual({ scrollTop: 0, atEnd: true })

    store.setScrollState(botOneKey, { scrollTop: 225, atEnd: false })
    store.setScrollState(repoAKey, { scrollTop: -10, atEnd: true })
    expect(useActivity.getState().scrollByLog[botOneKey]).toEqual({ scrollTop: 225, atEnd: false })
    expect(useActivity.getState().scrollByLog[repoAKey]).toEqual({ scrollTop: 0, atEnd: true })

    // Live entries arriving do not reset stored scroll state.
    store.add(makeEntry({ id: 10, scope: 'bot', botId: 'bot-1', label: 'AI request', aiExchangeId: 'ex-10' }))
    expect(useActivity.getState().scrollByLog[botOneKey]).toEqual({ scrollTop: 225, atEnd: false })
  })

  it('reconciles stale selectedBotId and open inspector when bot log loads', async () => {
    const store = useActivity.getState()
    store.setScope('bot')
    store.setSelectedBotId('deleted-bot')
    store.openInspector('deleted-exchange')

    appApiMock.activityLog.mockResolvedValueOnce([
      makeEntry({ id: 1, scope: 'bot', botId: 'alive-bot', aiExchangeId: 'alive-exchange', label: 'AI request' }),
    ])

    await store.load('bot')
    const state = useActivity.getState()
    expect(state.loadedLogs[activityLogKey('bot')]).toBe(true)
    expect(state.selectedBotId).toBe('')
    expect(state.inspector.exchangeId).toBeNull()

    // Valid bot and exchange remain preserved across reload.
    store.setSelectedBotId('alive-bot')
    store.openInspector('alive-exchange')
    store.updateInspectorUi({ tab: 'raw', search: 'sys' })
    appApiMock.activityLog.mockResolvedValueOnce([
      makeEntry({ id: 1, scope: 'bot', botId: 'alive-bot', aiExchangeId: 'alive-exchange', label: 'AI request' }),
    ])
    await store.load('bot')
    expect(useActivity.getState().selectedBotId).toBe('alive-bot')
    expect(useActivity.getState().inspector.exchangeId).toBe('alive-exchange')
    expect(useActivity.getState().inspector.tab).toBe('raw')
    expect(useActivity.getState().inspector.search).toBe('sys')
  })

  it('clears stale inspector, expandedId, and scroll state on clear while preserving scope and filters', async () => {
    const store = useActivity.getState()
    store.add(makeEntry({ id: 1, scope: 'bot', botId: 'bot-a', label: 'Tool A', detail: 'd1' }))
    store.add(makeEntry({ id: 2, scope: 'bot', botId: 'bot-a', label: 'AI request', aiExchangeId: 'ex-a' }))
    store.add(makeEntry({ id: 3, scope: 'bot', botId: 'bot-b', label: 'AI request', aiExchangeId: 'ex-b' }))
    store.add(makeEntry({ id: 4, scope: 'application', label: 'App op', detail: 'd4' }))

    store.setScope('bot')
    store.setSelectedBotId('bot-a')
    store.setFilter('tool')
    store.setErrorsOnly(true)
    store.setExpandedId(1)
    store.openInspector('ex-a')
    store.setScrollState(activityScrollKey('bot', undefined, 'bot-a'), { scrollTop: 150, atEnd: false })
    store.setScrollState(activityScrollKey('bot', undefined, ''), { scrollTop: 300, atEnd: false })
    store.setScrollState(activityScrollKey('application'), { scrollTop: 80, atEnd: false })

    // Clear only bot-a: removes bot-a entries, clears selectedBotId, closes bot-a inspector, clears expandedId #1, resets bot-a/all-bot scroll, keeps bot-b and filters.
    await store.clear('bot', 'bot-a')
    let state = useActivity.getState()
    expect(appApiMock.clearActivity).toHaveBeenCalledWith('bot', 'bot-a')
    expect(state.bot.map((e) => e.id)).toEqual([3])
    expect(state.selectedBotId).toBe('')
    expect(state.inspector.exchangeId).toBeNull()
    expect(state.expandedId).toBeNull()
    expect(state.scrollByLog[activityScrollKey('bot', undefined, 'bot-a')]).toBeUndefined()
    expect(state.scrollByLog[activityScrollKey('bot', undefined, '')]).toBeUndefined()
    expect(state.scrollByLog[activityScrollKey('application')]).toEqual({ scrollTop: 80, atEnd: false })
    expect(state.scope).toBe('bot')
    expect(state.filter).toBe('tool')
    expect(state.errorsOnly).toBe(true)

    // Clearing all bots preserves an expandedId that belongs to application scope, and closes bot-b's inspector.
    store.setExpandedId(4)
    store.openInspector('ex-b')
    store.setScrollState(activityScrollKey('bot', undefined, 'bot-b'), { scrollTop: 45, atEnd: false })
    await store.clear('bot')
    state = useActivity.getState()
    expect(state.bot).toEqual([])
    expect(state.inspector.exchangeId).toBeNull()
    expect(state.expandedId).toBe(4)
    expect(state.scrollByLog[activityScrollKey('bot', undefined, 'bot-b')]).toBeUndefined()
    expect(state.filter).toBe('tool')
    expect(state.errorsOnly).toBe(true)

    // Clearing application removes entry 4 and clears expandedId 4 + application scroll.
    await store.clear('application')
    state = useActivity.getState()
    expect(state.application).toEqual([])
    expect(state.expandedId).toBeNull()
    expect(state.scrollByLog[activityScrollKey('application')]).toBeUndefined()
  })

  it('isolates logs and view state across profiles and discards stale in-flight loads', async () => {
    const store = useActivity.getState()
    store.add(makeEntry({ id: 7, scope: 'bot', botId: 'bot-1', aiExchangeId: 'ex-7' }))
    store.setScope('bot')
    store.setSelectedBotId('bot-1')
    store.setFilter('secret-query')
    store.setErrorsOnly(true)
    store.setExpandedId(7)
    store.openInspector('ex-7')
    store.updateInspectorUi({ tab: 'response', search: 'private', scrollTop: 500 })
    store.setScrollState(activityScrollKey('bot', undefined, 'bot-1'), { scrollTop: 180, atEnd: false })

    // Same profile sync is a no-op.
    store.syncProfile('default')
    expect(useActivity.getState().scope).toBe('bot')
    expect(useActivity.getState().filter).toBe('secret-query')
    expect(useActivity.getState().inspector.exchangeId).toBe('ex-7')

    // Start an in-flight load under 'default', then switch to 'work' before it resolves.
    let resolvePending!: (entries: ActivityEntry[]) => void
    appApiMock.activityLog.mockImplementationOnce(
      () => new Promise<ActivityEntry[]>((resolve) => {
        resolvePending = resolve
      }),
    )
    const pendingLoad = store.load('bot')

    store.syncProfile('work')
    const afterSwitch = useActivity.getState()
    expect(afterSwitch.profileId).toBe('work')
    expect(afterSwitch.bot).toEqual([])
    expect(afterSwitch.scope).toBeNull()
    expect(afterSwitch.selectedBotId).toBe('')
    expect(afterSwitch.filter).toBe('')
    expect(afterSwitch.errorsOnly).toBe(false)
    expect(afterSwitch.expandedId).toBeNull()
    expect(afterSwitch.inspector.exchangeId).toBeNull()
    expect(afterSwitch.inspector.tab).toBe('request')
    expect(afterSwitch.inspector.search).toBe('')
    expect(afterSwitch.scrollByLog).toEqual({})

    // Stale load resolving from previous profile must not leak into 'work'.
    resolvePending([makeEntry({ id: 99, scope: 'bot', botId: 'leaked-bot', aiExchangeId: 'leaked-ex' })])
    await pendingLoad
    expect(useActivity.getState().bot).toEqual([])

    // resetViewState resets UI state while keeping loaded logs.
    useActivity.getState().add(makeEntry({ id: 12, scope: 'application', label: 'Work op' }))
    useActivity.getState().setScope('application')
    useActivity.getState().setFilter('work')
    useActivity.getState().resetViewState()
    expect(useActivity.getState().application.map((e) => e.id)).toEqual([12])
    expect(useActivity.getState().scope).toBeNull()
    expect(useActivity.getState().filter).toBe('')
  })

  it('renders BotAiExchangeInspectorContent from persisted controlled uiState', () => {
    const detail: BotAiExchangeDetail = {
      id: 'ex-controlled',
      botId: 'bot-1',
      botName: 'Trace Bot',
      sessionId: 'sess-1',
      source: 'chat',
      provider: 'openai',
      model: 'stand-in',
      api: 'openai-completions',
      reasoningLevel: 'medium',
      status: 'ok',
      createdAt: 1_700_000_000_000,
      completedAt: 1_700_000_000_500,
      durationMs: 500,
      httpStatuses: [{ attempt: 1, status: 200, at: 1_700_000_000_200 }],
      canonicalContext: {
        systemPrompt: 'System instructions',
        messages: [
          { role: 'user', content: 'Earlier user message' },
          { role: 'assistant', content: [{ type: 'text', text: 'Earlier assistant reply' }] },
          { role: 'user', content: 'Latest follow-up question' },
        ],
      },
      providerPayload: { model: 'stand-in' },
      response: {
        stopReason: 'stop',
        content: [
          { type: 'thinking', thinking: 'Controlled thinking trace' },
          { type: 'text', text: 'Controlled assistant answer with PERSISTED_TOKEN' },
        ],
      },
      error: null,
      messageCount: 3,
      toolCount: 0,
      requestChars: 120,
      responseChars: 80,
      requestEstTokens: 30,
      responseEstTokens: 20,
      trigger: null,
    }

    const responseSearchHtml = renderToStaticMarkup(
      createElement(BotAiExchangeInspectorContent, {
        detail,
        uiState: {
          tab: 'response',
          search: 'PERSISTED_TOKEN',
          openMap: {},
          defaultExpanded: true,
          earlierContextExpanded: false,
          helpOpen: true,
          scrollTop: 180,
        },
      }),
    )

    expect(responseSearchHtml).toContain('data-testid="ai-inspector-response"')
    expect(responseSearchHtml).toContain('data-testid="ai-inspector-help-legend"')
    expect(responseSearchHtml).toContain('<mark class="og-ai-inspector__mark">PERSISTED_TOKEN</mark>')

    // Without active search, defaultExpanded and openMap govern individual card expansion.
    const cardStateHtml = renderToStaticMarkup(
      createElement(BotAiExchangeInspectorContent, {
        detail,
        uiState: {
          tab: 'response',
          search: '',
          openMap: { 'resp-text-0': true },
          defaultExpanded: false,
          earlierContextExpanded: false,
          helpOpen: false,
          scrollTop: 0,
        },
      }),
    )
    expect(cardStateHtml).not.toContain('Controlled thinking trace')
    expect(cardStateHtml).toContain('Controlled assistant answer with PERSISTED_TOKEN')

    // Request tab restores earlierContextExpanded from controlled uiState.
    const requestEarlierHtml = renderToStaticMarkup(
      createElement(BotAiExchangeInspectorContent, {
        detail,
        uiState: {
          tab: 'request',
          search: '',
          openMap: {},
          defaultExpanded: true,
          earlierContextExpanded: true,
          helpOpen: false,
          scrollTop: 0,
        },
      }),
    )
    expect(requestEarlierHtml).toContain('data-testid="ai-inspector-earlier-list"')
    expect(requestEarlierHtml).toContain('Earlier user message')
  })
})
