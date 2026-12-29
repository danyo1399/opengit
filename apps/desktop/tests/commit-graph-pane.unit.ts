import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const broadcastMock = vi.fn()

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getVersion: () => '0.1.0',
    getPath: () => '',
  },
  Menu: {
    buildFromTemplate: (template: unknown) => template,
    setApplicationMenu: vi.fn(),
  },
}))

vi.mock('../src/main/rpc', () => ({
  broadcast: (...args: unknown[]) => broadcastMock(...args),
}))

import { menuTemplate } from '../src/main/menu'
import {
  GRAPH_HIDDEN_KEY,
  readGraphHidden,
  requestGraphSearch,
  useUi,
} from '../src/renderer/src/state/uiStore'
import {
  computeResizedPanelWidths,
  DEFAULT_PANEL_WIDTHS,
  deriveRepoVisibility,
  getRightPaneResizer,
  LEFT_RAIL_WIDTH,
  MIN_CENTER_WIDTH,
  PANEL_WIDTH_BOUNDS,
  pickFillPane,
  pickFirstRightPane,
  type RepoVisibilityInput,
} from '../src/renderer/src/util/repoLayout'

function createMemoryStorage(): Storage {
  const data = new Map<string, string>()
  return {
    get length() {
      return data.size
    },
    clear: () => data.clear(),
    getItem: (key: string) => data.get(key) ?? null,
    key: (index: number) => [...data.keys()][index] ?? null,
    removeItem: (key: string) => {
      data.delete(key)
    },
    setItem: (key: string, value: string) => {
      data.set(key, value)
    },
  }
}

function makeVisibility(overrides: Partial<RepoVisibilityInput> = {}): RepoVisibilityInput {
  return {
    graphHidden: false,
    centerViewKind: null,
    panelOpen: false,
    explorerOpen: false,
    chatOpen: false,
    botsOpen: false,
    hasWorktreeTerminals: false,
    terminalOpen: false,
    terminalMaximized: false,
    ...overrides,
  }
}

describe('uiStore graphHidden persistence and consumable search requests', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', createMemoryStorage())
    useUi.setState({
      graphHidden: false,
      graphSearchRequest: null,
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('defaults to shown and persists opengit.graph-hidden across reads', () => {
    expect(readGraphHidden()).toBe(false)
    expect(localStorage.getItem(GRAPH_HIDDEN_KEY)).toBeNull()

    useUi.getState().setGraphHidden(true)
    expect(useUi.getState().graphHidden).toBe(true)
    expect(localStorage.getItem(GRAPH_HIDDEN_KEY)).toBe('true')
    expect(readGraphHidden()).toBe(true)

    useUi.getState().setGraphHidden(false)
    expect(useUi.getState().graphHidden).toBe(false)
    expect(localStorage.getItem(GRAPH_HIDDEN_KEY)).toBe('false')
    expect(readGraphHidden()).toBe(false)
  })

  it('degrades safely when localStorage is unavailable or throws', () => {
    vi.stubGlobal('localStorage', undefined)
    expect(readGraphHidden()).toBe(false)
    expect(() => useUi.getState().setGraphHidden(true)).not.toThrow()
    expect(useUi.getState().graphHidden).toBe(true)

    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => {
        throw new Error('quota')
      },
    })
    expect(readGraphHidden()).toBe(false)
    expect(() => useUi.getState().setGraphHidden(false)).not.toThrow()
    expect(useUi.getState().graphHidden).toBe(false)
  })

  it('requestGraphSearch reveals the graph and tracks a consumable monotonic request ID', () => {
    useUi.getState().setGraphHidden(true)
    expect(localStorage.getItem(GRAPH_HIDDEN_KEY)).toBe('true')

    const firstId = requestGraphSearch('/repos/alpha')
    expect(useUi.getState().graphHidden).toBe(false)
    expect(localStorage.getItem(GRAPH_HIDDEN_KEY)).toBe('false')
    expect(useUi.getState().graphSearchRequest).toEqual({ id: firstId, repoPath: '/repos/alpha' })

    const secondId = requestGraphSearch('/repos/beta')
    expect(secondId).toBeGreaterThan(firstId)
    expect(useUi.getState().graphSearchRequest).toEqual({ id: secondId, repoPath: '/repos/beta' })

    // Clearing a stale ID must not consume the newer request.
    useUi.getState().clearGraphSearchRequest(firstId)
    expect(useUi.getState().graphSearchRequest).toEqual({ id: secondId, repoPath: '/repos/beta' })

    // Clearing the matching ID consumes the request.
    useUi.getState().clearGraphSearchRequest(secondId)
    expect(useUi.getState().graphSearchRequest).toBeNull()

    // Calling without a repoPath omits repoPath so any active repo view may consume it.
    const anyRepoId = requestGraphSearch()
    expect(useUi.getState().graphSearchRequest).toEqual({ id: anyRepoId })
    useUi.getState().clearGraphSearchRequest(anyRepoId)
    expect(useUi.getState().graphSearchRequest).toBeNull()
  })
})

describe('deriveRepoVisibility matrix', () => {
  it('exposes the graph by default when no right panels are open', () => {
    expect(deriveRepoVisibility(makeVisibility())).toEqual({
      isGraphCenter: true,
      hasAnyRightPanel: false,
      terminalActive: false,
      terminalIsMaximized: false,
      graphSuppressed: false,
      centerHidden: false,
      graphExposed: true,
    })
  })

  it('does not suppress the graph when graphHidden is true but no right panel is open (LeftPanel alone does not count)', () => {
    expect(deriveRepoVisibility(makeVisibility({ graphHidden: true }))).toEqual({
      isGraphCenter: true,
      hasAnyRightPanel: false,
      terminalActive: false,
      terminalIsMaximized: false,
      graphSuppressed: false,
      centerHidden: false,
      graphExposed: true,
    })
  })

  it('suppresses graph and hides center for each right panel kind (Commit details, Files, Chat, Bots)', () => {
    for (const key of ['panelOpen', 'explorerOpen', 'chatOpen', 'botsOpen'] as const) {
      const result = deriveRepoVisibility(makeVisibility({ graphHidden: true, [key]: true }))
      expect(result, key).toEqual({
        isGraphCenter: true,
        hasAnyRightPanel: true,
        terminalActive: false,
        terminalIsMaximized: false,
        graphSuppressed: true,
        centerHidden: true,
        graphExposed: false,
      })
    }
  })

  it('reveals the graph when the last right panel closes while graphHidden stays true', () => {
    const hidden = deriveRepoVisibility(makeVisibility({ graphHidden: true, botsOpen: true }))
    expect(hidden.graphSuppressed).toBe(true)
    expect(hidden.centerHidden).toBe(true)
    expect(hidden.graphExposed).toBe(false)

    const afterClosingLast = deriveRepoVisibility(makeVisibility({ graphHidden: true, botsOpen: false }))
    expect(afterClosingLast.hasAnyRightPanel).toBe(false)
    expect(afterClosingLast.graphSuppressed).toBe(false)
    expect(afterClosingLast.centerHidden).toBe(false)
    expect(afterClosingLast.graphExposed).toBe(true)
  })

  it('shows non-graph center views over a hidden graph without exposing the graph', () => {
    for (const kind of ['diff', 'file', 'issue', 'pullRequest', 'blame', 'compare', 'search'] as const) {
      const result = deriveRepoVisibility(makeVisibility({ graphHidden: true, botsOpen: true, centerViewKind: kind }))
      expect(result, kind).toEqual({
        isGraphCenter: false,
        hasAnyRightPanel: true,
        terminalActive: false,
        terminalIsMaximized: false,
        graphSuppressed: false,
        centerHidden: false,
        graphExposed: false,
      })
    }

    // Explicit 'graph' centerViewKind behaves identically to null.
    const explicitGraph = deriveRepoVisibility(makeVisibility({ graphHidden: true, botsOpen: true, centerViewKind: 'graph' }))
    expect(explicitGraph.graphSuppressed).toBe(true)
    expect(explicitGraph.centerHidden).toBe(true)
    expect(explicitGraph.graphExposed).toBe(false)
  })

  it('keeps center visible when a terminal is active over a suppressed graph, and hides center when terminal hides', () => {
    const withActiveTerminal = deriveRepoVisibility(
      makeVisibility({
        graphHidden: true,
        chatOpen: true,
        hasWorktreeTerminals: true,
        terminalOpen: true,
        terminalMaximized: false,
      }),
    )
    expect(withActiveTerminal).toEqual({
      isGraphCenter: true,
      hasAnyRightPanel: true,
      terminalActive: true,
      terminalIsMaximized: false,
      graphSuppressed: true,
      centerHidden: false,
      graphExposed: false,
    })

    const withHiddenTerminal = deriveRepoVisibility(
      makeVisibility({
        graphHidden: true,
        chatOpen: true,
        hasWorktreeTerminals: true,
        terminalOpen: false,
        terminalMaximized: false,
      }),
    )
    expect(withHiddenTerminal).toEqual({
      isGraphCenter: true,
      hasAnyRightPanel: true,
      terminalActive: false,
      terminalIsMaximized: false,
      graphSuppressed: true,
      centerHidden: true,
      graphExposed: false,
    })
  })

  it('marks graphExposed false when terminal is maximized even when graphHidden is false', () => {
    const maximized = deriveRepoVisibility(
      makeVisibility({
        graphHidden: false,
        hasWorktreeTerminals: true,
        terminalOpen: true,
        terminalMaximized: true,
      }),
    )
    expect(maximized).toEqual({
      isGraphCenter: true,
      hasAnyRightPanel: false,
      terminalActive: true,
      terminalIsMaximized: true,
      graphSuppressed: false,
      centerHidden: false,
      graphExposed: false,
    })

    // Without worktree terminals, terminalOpen/terminalMaximized do not count as active.
    const noWorktreeTerminals = deriveRepoVisibility(
      makeVisibility({
        graphHidden: true,
        botsOpen: true,
        hasWorktreeTerminals: false,
        terminalOpen: true,
        terminalMaximized: true,
      }),
    )
    expect(noWorktreeTerminals.terminalActive).toBe(false)
    expect(noWorktreeTerminals.terminalIsMaximized).toBe(false)
    expect(noWorktreeTerminals.centerHidden).toBe(true)
  })
})

describe('fill-pane priority, adjacent border seam, resizer omission/direction, and width clamps', () => {
  it('picks fill pane by priority: Bots -> Chat -> Files -> Commit details', () => {
    expect(
      pickFillPane({ centerHidden: false, panelOpen: true, explorerOpen: true, chatOpen: true, botsOpen: true }),
    ).toBeNull()

    expect(
      pickFillPane({ centerHidden: true, panelOpen: true, explorerOpen: true, chatOpen: true, botsOpen: true }),
    ).toBe('bots')
    expect(
      pickFillPane({ centerHidden: true, panelOpen: true, explorerOpen: true, chatOpen: true, botsOpen: false }),
    ).toBe('chat')
    expect(
      pickFillPane({ centerHidden: true, panelOpen: true, explorerOpen: true, chatOpen: false, botsOpen: false }),
    ).toBe('explorer')
    expect(
      pickFillPane({ centerHidden: true, panelOpen: true, explorerOpen: false, chatOpen: false, botsOpen: false }),
    ).toBe('right')
    expect(
      pickFillPane({ centerHidden: true, panelOpen: false, explorerOpen: false, chatOpen: false, botsOpen: false }),
    ).toBeNull()
  })

  it('picks first right pane in DOM order to suppress duplicate left border seam when center is hidden', () => {
    expect(
      pickFirstRightPane({ centerHidden: false, panelOpen: true, explorerOpen: true, chatOpen: true, botsOpen: true }),
    ).toBeNull()
    expect(
      pickFirstRightPane({ centerHidden: true, panelOpen: true, explorerOpen: true, chatOpen: true, botsOpen: true }),
    ).toBe('right')
    expect(
      pickFirstRightPane({ centerHidden: true, panelOpen: false, explorerOpen: true, chatOpen: true, botsOpen: true }),
    ).toBe('explorer')
    expect(
      pickFirstRightPane({ centerHidden: true, panelOpen: false, explorerOpen: false, chatOpen: true, botsOpen: true }),
    ).toBe('chat')
    expect(
      pickFirstRightPane({ centerHidden: true, panelOpen: false, explorerOpen: false, chatOpen: false, botsOpen: true }),
    ).toBe('bots')
  })

  it('omits fill pane resizer and flips non-fill right pane resizers to after/left when center is hidden', () => {
    for (const pane of ['right', 'explorer', 'chat', 'bots'] as const) {
      expect(getRightPaneResizer(pane, { centerHidden: false, fillPane: null })).toEqual({
        placement: 'before',
        side: 'right',
        target: pane,
      })
    }

    expect(getRightPaneResizer('bots', { centerHidden: true, fillPane: 'bots' })).toBeNull()
    expect(getRightPaneResizer('chat', { centerHidden: true, fillPane: 'bots' })).toEqual({
      placement: 'after',
      side: 'left',
      target: 'chat',
    })
    expect(getRightPaneResizer('explorer', { centerHidden: true, fillPane: 'bots' })).toEqual({
      placement: 'after',
      side: 'left',
      target: 'explorer',
    })
    expect(getRightPaneResizer('right', { centerHidden: true, fillPane: 'bots' })).toEqual({
      placement: 'after',
      side: 'left',
      target: 'right',
    })
    expect(getRightPaneResizer('chat', { centerHidden: true, fillPane: 'chat' })).toBeNull()
  })

  it('clamps resized panel widths reserving fill-pane min width when hidden and never mutates fill-pane width', () => {
    const saved = { ...DEFAULT_PANEL_WIDTHS, bots: 720, chat: 380, left: 260 }

    // Never mutates the fill pane's saved width even if invoked directly.
    const untouched = computeResizedPanelWidths({
      side: 'bots',
      delta: 100,
      current: saved,
      containerWidth: 1400,
      leftCollapsed: false,
      panelOpen: false,
      explorerOpen: false,
      chatOpen: true,
      botsOpen: true,
      centerHidden: true,
      fillPane: 'bots',
    })
    expect(untouched).toBe(saved)
    expect(untouched.bots).toBe(720)

    // Resizing chat when bots is filling reserves PANEL_WIDTH_BOUNDS.bots.min (260), NOT saved.bots (720) and NOT MIN_CENTER_WIDTH.
    const maxChat = computeResizedPanelWidths({
      side: 'chat',
      delta: 1000,
      current: saved,
      containerWidth: 1200,
      leftCollapsed: false,
      panelOpen: false,
      explorerOpen: false,
      chatOpen: true,
      botsOpen: true,
      centerHidden: true,
      fillPane: 'bots',
    })
    expect(maxChat.chat).toBe(1200 - saved.left - PANEL_WIDTH_BOUNDS.bots.min)
    expect(maxChat.bots).toBe(720)

    // With left rail collapsed, reserves LEFT_RAIL_WIDTH (40) instead of saved.left.
    const withCollapsedLeft = computeResizedPanelWidths({
      side: 'chat',
      delta: 1000,
      current: saved,
      containerWidth: 1000,
      leftCollapsed: true,
      panelOpen: false,
      explorerOpen: false,
      chatOpen: true,
      botsOpen: true,
      centerHidden: true,
      fillPane: 'bots',
    })
    expect(withCollapsedLeft.chat).toBe(1000 - LEFT_RAIL_WIDTH - PANEL_WIDTH_BOUNDS.bots.min)
    expect(withCollapsedLeft.bots).toBe(720)

    // Resizing left panel when center is hidden reserves non-fill panes + fill pane min width.
    const maxLeft = computeResizedPanelWidths({
      side: 'left',
      delta: 1000,
      current: saved,
      containerWidth: 1100,
      leftCollapsed: false,
      panelOpen: false,
      explorerOpen: false,
      chatOpen: true,
      botsOpen: true,
      centerHidden: true,
      fillPane: 'bots',
    })
    expect(maxLeft.left).toBe(1100 - saved.chat - PANEL_WIDTH_BOUNDS.bots.min)

    // Narrow container clamps to the side's minimum width without producing negative widths.
    const narrow = computeResizedPanelWidths({
      side: 'explorer',
      delta: 200,
      current: saved,
      containerWidth: 400,
      leftCollapsed: false,
      panelOpen: false,
      explorerOpen: true,
      chatOpen: false,
      botsOpen: true,
      centerHidden: true,
      fillPane: 'bots',
    })
    expect(narrow.explorer).toBe(PANEL_WIDTH_BOUNDS.explorer.min)

    // When center is visible, reserves MIN_CENTER_WIDTH and saved widths of all open panels.
    const centerVisible = computeResizedPanelWidths({
      side: 'chat',
      delta: 1000,
      current: saved,
      containerWidth: 1400,
      leftCollapsed: false,
      panelOpen: false,
      explorerOpen: false,
      chatOpen: true,
      botsOpen: true,
      centerHidden: false,
      fillPane: null,
    })
    expect(centerVisible.chat).toBe(Math.max(PANEL_WIDTH_BOUNDS.chat.min, 1400 - saved.left - saved.bots - MIN_CENTER_WIDTH))
  })
})

describe('menuTemplate View -> Toggle Commit Graph', () => {
  beforeEach(() => {
    broadcastMock.mockReset()
  })

  it('includes a stateless Toggle Commit Graph item matching View -> Terminal on macOS and non-macOS', () => {
    for (const mac of [true, false]) {
      const template = menuTemplate(mac)
      const viewMenu = template.find((item) => item.id === 'view')
      expect(viewMenu, `mac=${mac}`).toBeDefined()
      const submenu = viewMenu!.submenu as Array<{
        label?: string
        accelerator?: string
        registerAccelerator?: boolean
        type?: string
        checked?: boolean
        click?: () => void
      }>
      const terminalItem = submenu.find((item) => item.label === 'Terminal')
      const graphItem = submenu.find((item) => item.label === 'Toggle Commit Graph')

      expect(terminalItem).toBeDefined()
      expect(graphItem).toBeDefined()
      expect(graphItem!.accelerator).toBe('CmdOrCtrl+Alt+G')
      expect(graphItem!.registerAccelerator).toBe(false)
      expect(graphItem!.type).toBeUndefined()
      expect(graphItem!.checked).toBeUndefined()
      expect(typeof graphItem!.click).toBe('function')

      graphItem!.click!()
      expect(broadcastMock).toHaveBeenLastCalledWith('menu:action', { action: 'toggle-graph' })
    }
  })
})
