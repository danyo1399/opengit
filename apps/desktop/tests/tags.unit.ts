import type { RefSnapshot, Tag } from '@opengit/core'
import type { StoreApi } from 'zustand'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RepoState, UndoEntry } from '@renderer/state/repoStore'

const repoPath = '/tmp/repo'
const snapshot: RefSnapshot = {
  timestamp: 0,
  head: { type: 'branch', name: 'main', sha: '1111111111111111111111111111111111111111' },
  refs: { 'refs/tags/v0.5.0': '1111111111111111111111111111111111111111' },
}

const state = vi.hoisted(() => ({
  promptResult: false as boolean | null,
  toasts: [] as unknown[][],
  deleteTag: vi.fn<(repoPath: string, name: string, options?: { remote?: string }) => Promise<void>>(),
  snapshot: vi.fn<() => Promise<RefSnapshot>>(),
  restoreRefs: vi.fn<() => Promise<void>>(),
}))

vi.mock('@renderer/state/uiStore', () => ({ toast: (...args: unknown[]) => state.toasts.push(args) }))
vi.mock('@renderer/ui/confirm', () => ({ confirm: async () => false }))
vi.mock('@renderer/ui/prompt', () => ({ prompt: async () => state.promptResult }))
vi.mock('@renderer/api/client', () => {
  class ApiError extends Error {
    constructor(
      message: string,
      readonly kind: string,
      readonly details: unknown,
    ) {
      super(message)
    }
  }
  return {
    ApiError,
    api: {
      git: {
        snapshot: () => state.snapshot(),
        deleteTag: (...args: [string, string, { remote?: string }?]) => state.deleteTag(...args),
        restoreRefs: () => state.restoreRefs(),
      },
    },
    errorMessage: (error: Error) => error.message,
  }
})

const { deleteTag } = await import('@renderer/state/actions/tags')

function makeStore() {
  const undoEntries: Omit<UndoEntry, 'id'>[] = []
  const refresh = vi.fn(async () => {})
  const pushUndo = vi.fn((entry: Omit<UndoEntry, 'id'>) => {
    undoEntries.push(entry)
  })
  const store = {
    getState: () =>
      ({
        path: repoPath,
        remotes: [{ name: 'origin', fetchUrl: 'https://example.com/repo.git', pushUrl: 'https://example.com/repo.git', isDefault: true }],
        refresh,
        pushUndo,
      }) as unknown as RepoState,
  } as StoreApi<RepoState>
  return { store, refresh, pushUndo, undoEntries }
}

const sampleTag: Tag = {
  name: 'v0.5.0',
  sha: '1111111111111111111111111111111111111111',
  refSha: '1111111111111111111111111111111111111111',
  annotated: false,
}

beforeEach(() => {
  state.promptResult = false
  state.toasts.length = 0
  state.deleteTag.mockReset().mockResolvedValue(undefined)
  state.snapshot.mockReset().mockResolvedValue(snapshot)
  state.restoreRefs.mockReset().mockResolvedValue(undefined)
})

describe('deleteTag', () => {
  it('deletes locally and on the remote in a single call when remote deletion is chosen', async () => {
    state.promptResult = true
    const { store, refresh, undoEntries } = makeStore()

    await deleteTag(store, sampleTag)

    expect(state.deleteTag).toHaveBeenCalledTimes(1)
    expect(state.deleteTag).toHaveBeenCalledWith(repoPath, 'v0.5.0', { remote: 'origin' })
    expect(state.toasts).toEqual([])
    expect(refresh).toHaveBeenCalledWith('refs')
    expect(undoEntries).toHaveLength(1)

    // Undo only restores the local tag, so redo deletes locally without a second remote delete.
    await undoEntries[0].redo()
    expect(state.deleteTag).toHaveBeenCalledTimes(2)
    expect(state.deleteTag).toHaveBeenNthCalledWith(2, repoPath, 'v0.5.0')
    expect(refresh).toHaveBeenCalledTimes(2)
  })

  it('deletes only locally when remote deletion is unchecked', async () => {
    state.promptResult = false
    const { store, refresh } = makeStore()

    await deleteTag(store, sampleTag)

    expect(state.deleteTag).toHaveBeenCalledTimes(1)
    expect(state.deleteTag).toHaveBeenCalledWith(repoPath, 'v0.5.0', undefined)
    expect(state.toasts).toEqual([])
    expect(refresh).toHaveBeenCalledWith('refs')
  })

  it('does nothing when the prompt is dismissed', async () => {
    state.promptResult = null
    const { store, refresh, undoEntries } = makeStore()

    await deleteTag(store, sampleTag)

    expect(state.deleteTag).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(undoEntries).toHaveLength(0)
  })
})
