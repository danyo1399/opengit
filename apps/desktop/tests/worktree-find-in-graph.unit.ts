import type { Branch, Commit, Ref, Worktree } from '@opengit/core'
import type { StoreApi } from 'zustand'
import { describe, expect, it, vi } from 'vitest'
import type { RepoState } from '@renderer/state/repoStore'
import { NO_VISIBILITY, type RefVisibility } from '@renderer/state/refVisibility'

vi.mock('@renderer/api/client', () => ({ api: {}, errorMessage: (error: Error) => error.message }))
vi.mock('@renderer/state/appStore', () => ({ useApp: { getState: () => ({}) } }))
vi.mock('@renderer/state/run', () => ({ reportError: vi.fn(), runOperation: vi.fn() }))
vi.mock('@renderer/ui/confirm', () => ({ confirm: vi.fn(async () => false) }))
vi.mock('@renderer/ui/prompt', () => ({ prompt: vi.fn(async () => null) }))

const { findWorktreeInCommitGraph, resolveWorktreeSha } = await import('@renderer/state/actions/worktrees')

const sha = (digit: string) => digit.repeat(40)

function makeCommit(commitSha: string): Commit {
  return {
    sha: commitSha,
    parents: [],
    author: { name: 'Dev', email: 'dev@example.com' },
    authorDate: 0,
    committer: { name: 'Dev', email: 'dev@example.com' },
    commitDate: 0,
    message: `Commit ${commitSha.slice(0, 7)}`,
    summary: `Commit ${commitSha.slice(0, 7)}`,
    body: '',
  }
}

function makeBranch(name: string, branchSha: string, isCurrent = false): Branch {
  return {
    name,
    shortName: name,
    sha: branchSha,
    isLocal: true,
    isRemote: false,
    isCurrent,
    ahead: 0,
    behind: 0,
    gone: false,
  }
}

function makeRef(name: string, refSha: string): Ref {
  return { name, shortName: name.replace(/^refs\/heads\//, ''), type: 'head', sha: refSha }
}

function makeStore(overrides: Partial<RepoState> = {}) {
  const callOrder: string[] = []
  let current: RepoState = {
    path: '/repo',
    worktrees: [],
    branches: [],
    refs: [],
    commits: [],
    commitsExhausted: false,
    status: {
      head: { type: 'branch', name: 'main', sha: sha('1') },
      clean: true,
      files: [],
    },
    operation: null,
    branchBase: null,
    pinnedRefs: [],
    refVisibility: NO_VISIBILITY,
    setRefVisibility: vi.fn((next: RefVisibility) => {
      callOrder.push('setRefVisibility')
      current = { ...current, refVisibility: next }
    }),
    refresh: vi.fn(async () => {
      callOrder.push('refresh:start')
      await Promise.resolve()
      callOrder.push('refresh:end')
    }),
    showCommit: vi.fn(() => {
      callOrder.push('showCommit')
    }),
    ...overrides,
  } as unknown as RepoState

  const store = {
    getState: () => current,
  } as StoreApi<RepoState>

  return { store, getState: () => current, callOrder }
}

describe('resolveWorktreeSha', () => {
  it('resolves from target.sha, then worktrees by path, then local branches, or returns empty string', () => {
    const worktrees: Worktree[] = [
      { path: '/repo', name: 'repo', branch: 'main', sha: sha('1'), isMain: true, isBare: false, locked: false, prunable: false },
      { path: '/repo.wt/a', name: 'a', branch: 'feat/a', sha: sha('2'), isMain: false, isBare: false, locked: false, prunable: false },
      { path: '/repo.wt/b', name: 'b', branch: 'feat/b', sha: '', isMain: false, isBare: false, locked: false, prunable: false },
    ]
    const branches: Branch[] = [makeBranch('main', sha('1'), true), makeBranch('feat/b', sha('3'))]

    expect(resolveWorktreeSha({ worktrees, branches }, { path: '/repo.wt/a', sha: sha('9') })).toBe(sha('9'))
    expect(resolveWorktreeSha({ worktrees, branches }, { path: '/repo.wt/a' })).toBe(sha('2'))
    expect(resolveWorktreeSha({ worktrees, branches }, { path: '/repo.wt/b' })).toBe(sha('3'))
    expect(resolveWorktreeSha({ worktrees, branches }, { path: '/repo.wt/c', branch: 'feat/b' })).toBe(sha('3'))
    expect(resolveWorktreeSha({ worktrees, branches }, { path: '/repo.wt/missing' })).toBe('')
  })
})

describe('findWorktreeInCommitGraph', () => {
  it('calls showCommit immediately when commit is already loaded without modifying visibility or refreshing', async () => {
    const targetSha = sha('2')
    const { store, getState } = makeStore({
      commits: [makeCommit(sha('1')), makeCommit(targetSha)],
      refVisibility: { auto: true, hidden: [], solo: [] },
    })

    await findWorktreeInCommitGraph(store, { path: '/repo.wt/feat', branch: 'feat', sha: targetSha })

    expect(getState().setRefVisibility).not.toHaveBeenCalled()
    expect(getState().refresh).not.toHaveBeenCalled()
    expect(getState().showCommit).toHaveBeenCalledWith(targetSha)
  })

  it('disables auto mode and awaits refresh before calling showCommit when a non-auto branch commit is missing', async () => {
    const targetSha = sha('2')
    const { store, getState, callOrder } = makeStore({
      commits: [makeCommit(sha('1'))],
      branches: [makeBranch('main', sha('1'), true), makeBranch('feat', targetSha)],
      refs: [makeRef('refs/heads/main', sha('1')), makeRef('refs/heads/feat', targetSha)],
      refVisibility: { auto: true, hidden: [], solo: [] },
    })

    await findWorktreeInCommitGraph(store, { path: '/repo.wt/feat', branch: 'feat', sha: targetSha })

    expect(getState().setRefVisibility).toHaveBeenCalledWith({ auto: false, hidden: [], solo: [] })
    expect(getState().refresh).toHaveBeenCalledWith('refs')
    expect(getState().showCommit).toHaveBeenCalledWith(targetSha)
    expect(callOrder).toEqual(['setRefVisibility', 'refresh:start', 'refresh:end', 'showCommit'])
  })

  it('preserves auto mode when the worktree branch is already covered by autoRefs', async () => {
    const targetSha = sha('1')
    const { store, getState } = makeStore({
      commits: [],
      commitsExhausted: false,
      branches: [makeBranch('main', targetSha, true)],
      refs: [makeRef('refs/heads/main', targetSha)],
      refVisibility: { auto: true, hidden: [], solo: [] },
    })

    await findWorktreeInCommitGraph(store, { path: '/repo', branch: 'main', sha: targetSha })

    expect(getState().setRefVisibility).not.toHaveBeenCalled()
    expect(getState().refresh).not.toHaveBeenCalled()
    expect(getState().showCommit).toHaveBeenCalledWith(targetSha)
  })

  it('preserves auto mode when the worktree branch is pinned in pinnedRefs', async () => {
    const targetSha = sha('2')
    const { store, getState } = makeStore({
      commits: [makeCommit(sha('1'))],
      commitsExhausted: false,
      branches: [makeBranch('main', sha('1'), true), makeBranch('feat', targetSha)],
      refs: [makeRef('refs/heads/main', sha('1')), makeRef('refs/heads/feat', targetSha)],
      pinnedRefs: ['refs/heads/feat'],
      refVisibility: { auto: true, hidden: [], solo: [] },
    })

    await findWorktreeInCommitGraph(store, { path: '/repo.wt/feat', branch: 'feat', sha: targetSha })

    expect(getState().setRefVisibility).not.toHaveBeenCalled()
    expect(getState().refresh).not.toHaveBeenCalled()
    expect(getState().showCommit).toHaveBeenCalledWith(targetSha)
  })

  it('awaits refresh before showCommit when commitsExhausted is true and visibility is unchanged', async () => {
    const targetSha = sha('2')
    const { store, getState, callOrder } = makeStore({
      commits: [makeCommit(sha('1'))],
      commitsExhausted: true,
      refVisibility: NO_VISIBILITY,
    })

    await findWorktreeInCommitGraph(store, { path: '/repo.wt/feat', branch: 'feat', sha: targetSha })

    expect(getState().setRefVisibility).not.toHaveBeenCalled()
    expect(getState().refresh).toHaveBeenCalledWith('refs')
    expect(getState().showCommit).toHaveBeenCalledWith(targetSha)
    expect(callOrder).toEqual(['refresh:start', 'refresh:end', 'showCommit'])
  })

  it('does nothing when no SHA can be resolved', async () => {
    const { store, getState } = makeStore()

    await findWorktreeInCommitGraph(store, { path: '/repo.wt/unborn', sha: '' })

    expect(getState().setRefVisibility).not.toHaveBeenCalled()
    expect(getState().refresh).not.toHaveBeenCalled()
    expect(getState().showCommit).not.toHaveBeenCalled()
  })
})
