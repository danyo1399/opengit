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
  createTag: vi.fn<(repoPath: string, options: { name: string; sha?: string; message?: string; sign?: boolean; force?: boolean }) => Promise<Tag>>(),
  canFastForward: vi.fn<(repoPath: string, branch: string, to: string) => Promise<boolean>>(),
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
        createTag: (...args: [string, { name: string; sha?: string; message?: string; sign?: boolean; force?: boolean }]) => state.createTag(...args),
        canFastForward: (...args: [string, string, string]) => state.canFastForward(...args),
        restoreRefs: () => state.restoreRefs(),
      },
    },
    errorMessage: (error: Error) => error.message,
  }
})

const { deleteTag, fastForwardTag } = await import('@renderer/state/actions/tags')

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
  state.createTag.mockReset().mockImplementation(async (_repo, options) => ({
    name: options.name,
    sha: options.sha ?? sampleTag.sha,
    refSha: options.sha ?? sampleTag.sha,
    annotated: options.message !== undefined,
    ...(options.message ? { message: options.message } : {}),
  }))
  state.canFastForward.mockReset().mockResolvedValue(true)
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

describe('fastForwardTag', () => {
  const targetSha = '2222222222222222222222222222222222222222'

  it('fast-forwards a lightweight tag and records an undo entry', async () => {
    const { store, refresh, undoEntries } = makeStore()

    const moved = await fastForwardTag(store, sampleTag, targetSha, 'main')

    expect(moved).toBe(true)
    expect(state.canFastForward).toHaveBeenCalledWith(repoPath, sampleTag.sha, targetSha)
    expect(state.createTag).toHaveBeenCalledWith(repoPath, {
      name: 'v0.5.0',
      sha: targetSha,
      force: true,
    })
    expect(refresh).toHaveBeenCalledWith('refs')
    expect(undoEntries).toHaveLength(1)
    expect(state.toasts).toEqual([['success', 'Fast-forwarded v0.5.0', 'Moved to main.']])
  })

  it('preserves annotation and message when fast-forwarding an annotated tag', async () => {
    const annotatedTag: Tag = {
      ...sampleTag,
      refSha: '9999999999999999999999999999999999999999',
      annotated: true,
      message: 'Release notes',
    }
    const emptyMessageTag: Tag = {
      ...sampleTag,
      refSha: '8888888888888888888888888888888888888888',
      annotated: true,
    }
    const { store } = makeStore()

    await fastForwardTag(store, annotatedTag, targetSha, 'main')
    expect(state.createTag).toHaveBeenNthCalledWith(1, repoPath, {
      name: 'v0.5.0',
      sha: targetSha,
      message: 'Release notes',
      force: true,
    })

    await fastForwardTag(store, emptyMessageTag, targetSha)
    expect(state.createTag).toHaveBeenNthCalledWith(2, repoPath, {
      name: 'v0.5.0',
      sha: targetSha,
      message: '',
      force: true,
    })
  })

  it('warns without mutating or pushing undo when the tag has diverged', async () => {
    state.canFastForward.mockResolvedValue(false)
    const { store, refresh, undoEntries } = makeStore()

    const moved = await fastForwardTag(store, sampleTag, targetSha, 'main')

    expect(moved).toBe(false)
    expect(state.createTag).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(undoEntries).toHaveLength(0)
    expect(state.toasts).toEqual([['warning', 'v0.5.0 could not be fast-forwarded', 'The tag has diverged from the target commit.']])
  })
})
