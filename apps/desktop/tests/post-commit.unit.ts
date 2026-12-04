import type { FileChange, WorkingTreeStatus } from '@opengit/core'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@renderer/api/client', () => ({ api: {} }))
vi.mock('@renderer/state/appStore', () => ({ useApp: { getState: () => ({ settings: { confirmDiscardAll: true } }) } }))
vi.mock('@renderer/state/run', () => ({ runOperation: vi.fn(), runTracked: vi.fn() }))
vi.mock('@renderer/state/uiStore', () => ({ toast: vi.fn() }))
vi.mock('@renderer/ui/confirm', () => ({ confirm: vi.fn() }))

const { isWorkingTreeDiffStaleAfterCommit } = await import('@renderer/state/actions/worktree')

function makeFile(path: string, flags: Partial<Pick<FileChange, 'staged' | 'unstaged' | 'untracked' | 'conflicted'>> = {}): FileChange {
  return {
    path,
    indexStatus: flags.staged ? 'M' : ' ',
    worktreeStatus: flags.unstaged ? 'M' : flags.untracked ? '?' : ' ',
    kind: flags.untracked ? 'untracked' : 'modified',
    staged: Boolean(flags.staged),
    unstaged: Boolean(flags.unstaged),
    untracked: Boolean(flags.untracked),
    conflicted: Boolean(flags.conflicted),
  }
}

function makeStatus(files: FileChange[]): WorkingTreeStatus {
  const stagedCount = files.filter((file) => file.staged).length
  const unstagedCount = files.filter((file) => file.unstaged).length
  const untrackedCount = files.filter((file) => file.untracked).length
  const conflictCount = files.filter((file) => file.conflicted).length
  return {
    head: { type: 'branch', name: 'main', sha: 'abc1234' },
    files,
    clean: files.length === 0,
    stagedCount,
    unstagedCount,
    untrackedCount,
    conflictCount,
  }
}

describe('isWorkingTreeDiffStaleAfterCommit', () => {
  it('returns false for null and non-diff views', () => {
    const clean = makeStatus([])
    expect(isWorkingTreeDiffStaleAfterCommit(null, clean)).toBe(false)
    expect(isWorkingTreeDiffStaleAfterCommit({ kind: 'graph' }, clean)).toBe(false)
    expect(isWorkingTreeDiffStaleAfterCommit({ kind: 'file', path: 'a.txt' }, clean)).toBe(false)
    expect(isWorkingTreeDiffStaleAfterCommit({ kind: 'history', path: 'a.txt' }, clean)).toBe(false)
  })

  it('returns false for non-working-tree diff targets', () => {
    const clean = makeStatus([])
    expect(isWorkingTreeDiffStaleAfterCommit({ kind: 'diff', target: { kind: 'commit', sha: 'abc1234' }, path: 'a.txt' }, clean)).toBe(false)
    expect(isWorkingTreeDiffStaleAfterCommit({ kind: 'diff', target: { kind: 'range', from: 'a', to: 'b', title: 'a..b' } }, clean)).toBe(false)
    expect(isWorkingTreeDiffStaleAfterCommit({ kind: 'diff', target: { kind: 'againstWorktree', sha: 'abc1234' } }, clean)).toBe(false)
    expect(isWorkingTreeDiffStaleAfterCommit({ kind: 'diff', target: { kind: 'stash', index: 0 } }, clean)).toBe(false)
  })

  it('returns true for staged diffs regardless of path or status', () => {
    expect(isWorkingTreeDiffStaleAfterCommit({ kind: 'diff', target: { kind: 'staged' }, path: 'a.txt' }, null)).toBe(true)
    expect(isWorkingTreeDiffStaleAfterCommit({ kind: 'diff', target: { kind: 'staged' } }, null)).toBe(true)
    expect(
      isWorkingTreeDiffStaleAfterCommit(
        { kind: 'diff', target: { kind: 'staged' }, path: 'a.txt' },
        makeStatus([makeFile('a.txt', { unstaged: true })]),
      ),
    ).toBe(true)
  })

  it('checks unstaged diffs with a specific path against unstaged or untracked files', () => {
    const view = { kind: 'diff', target: { kind: 'unstaged' }, path: 'a.txt' } as const
    expect(isWorkingTreeDiffStaleAfterCommit(view, null)).toBe(false)
    expect(isWorkingTreeDiffStaleAfterCommit(view, makeStatus([makeFile('a.txt', { unstaged: true })]))).toBe(false)
    expect(isWorkingTreeDiffStaleAfterCommit(view, makeStatus([makeFile('a.txt', { untracked: true })]))).toBe(false)
    expect(isWorkingTreeDiffStaleAfterCommit(view, makeStatus([makeFile('a.txt', { staged: true })]))).toBe(true)
    expect(isWorkingTreeDiffStaleAfterCommit(view, makeStatus([makeFile('b.txt', { unstaged: true })]))).toBe(true)
    expect(isWorkingTreeDiffStaleAfterCommit(view, makeStatus([]))).toBe(true)
  })

  it('checks whole-tree unstaged diffs against any unstaged or untracked file', () => {
    const view = { kind: 'diff', target: { kind: 'unstaged' } } as const
    expect(isWorkingTreeDiffStaleAfterCommit(view, null)).toBe(false)
    expect(isWorkingTreeDiffStaleAfterCommit(view, makeStatus([makeFile('b.txt', { unstaged: true })]))).toBe(false)
    expect(isWorkingTreeDiffStaleAfterCommit(view, makeStatus([makeFile('b.txt', { untracked: true })]))).toBe(false)
    expect(isWorkingTreeDiffStaleAfterCommit(view, makeStatus([makeFile('a.txt', { staged: true })]))).toBe(true)
    expect(isWorkingTreeDiffStaleAfterCommit(view, makeStatus([]))).toBe(true)
  })

  it('checks worktree diffs with and without a path against status files', () => {
    const fileView = { kind: 'diff', target: { kind: 'worktree' }, path: 'a.txt' } as const
    expect(isWorkingTreeDiffStaleAfterCommit(fileView, null)).toBe(false)
    expect(isWorkingTreeDiffStaleAfterCommit(fileView, makeStatus([makeFile('a.txt', { unstaged: true })]))).toBe(false)
    expect(isWorkingTreeDiffStaleAfterCommit(fileView, makeStatus([makeFile('a.txt', { staged: true })]))).toBe(false)
    expect(isWorkingTreeDiffStaleAfterCommit(fileView, makeStatus([makeFile('b.txt', { unstaged: true })]))).toBe(true)
    expect(isWorkingTreeDiffStaleAfterCommit(fileView, makeStatus([]))).toBe(true)

    const allView = { kind: 'diff', target: { kind: 'worktree' } } as const
    expect(isWorkingTreeDiffStaleAfterCommit(allView, null)).toBe(false)
    expect(isWorkingTreeDiffStaleAfterCommit(allView, makeStatus([makeFile('b.txt', { untracked: true })]))).toBe(false)
    expect(isWorkingTreeDiffStaleAfterCommit(allView, makeStatus([]))).toBe(true)
  })
})
