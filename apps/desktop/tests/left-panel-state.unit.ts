import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { showLeftAgentsPanel, useUi } from '../src/renderer/src/state/uiStore'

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

describe('left-panel shared UI state', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', createMemoryStorage())
    useUi.setState({
      leftPanelView: 'list',
      leftPanelCollapsed: false,
      leftPanelForceExpand: null,
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  test('setLeftPanelView and setLeftPanelCollapsed persist to existing localStorage keys', () => {
    useUi.getState().setLeftPanelView('agents')
    expect(useUi.getState().leftPanelView).toBe('agents')
    expect(localStorage.getItem('opengit.left-panel')).toBe('agents')

    useUi.getState().setLeftPanelCollapsed(true)
    expect(useUi.getState().leftPanelCollapsed).toBe(true)
    expect(localStorage.getItem('opengit.left-collapsed')).toBe('true')
  })

  test('showLeftAgentsPanel switches to agents, clears manual collapse, and records a consumable force-expand request', () => {
    useUi.getState().setLeftPanelView('list')
    useUi.getState().setLeftPanelCollapsed(true)

    showLeftAgentsPanel('/repos/alpha')

    const state = useUi.getState()
    expect(state.leftPanelView).toBe('agents')
    expect(state.leftPanelCollapsed).toBe(false)
    expect(localStorage.getItem('opengit.left-panel')).toBe('agents')
    expect(localStorage.getItem('opengit.left-collapsed')).toBe('false')
    expect(state.leftPanelForceExpand).toMatchObject({ repoPath: '/repos/alpha' })

    const firstId = state.leftPanelForceExpand!.id
    // A newer request replaces the older one, and clearing a stale id leaves the newer request intact.
    showLeftAgentsPanel('/repos/beta')
    const secondId = useUi.getState().leftPanelForceExpand!.id
    expect(secondId).toBeGreaterThan(firstId)

    useUi.getState().clearLeftPanelForceExpand(firstId)
    expect(useUi.getState().leftPanelForceExpand).toEqual({ id: secondId, repoPath: '/repos/beta' })

    useUi.getState().clearLeftPanelForceExpand(secondId)
    expect(useUi.getState().leftPanelForceExpand).toBeNull()
  })

  test('degrades safely when localStorage is unavailable or throws', () => {
    vi.stubGlobal('localStorage', undefined)
    expect(() => showLeftAgentsPanel('/repos/alpha')).not.toThrow()
    expect(useUi.getState().leftPanelView).toBe('agents')
    expect(useUi.getState().leftPanelCollapsed).toBe(false)

    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('denied')
      },
      setItem: () => {
        throw new Error('quota exceeded')
      },
    })
    expect(() => useUi.getState().setLeftPanelView('list')).not.toThrow()
    expect(useUi.getState().leftPanelView).toBe('list')
  })
})
