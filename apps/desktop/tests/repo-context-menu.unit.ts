import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import type { Branch, GitflowConfig, InProgressOperation, Ref, Remote, Worktree } from '@opengit/core'
import type { RepoInfo } from '@shared/types'
import type { StoreApi } from 'zustand'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RepoState } from '@renderer/state/repoStore'
import type { MenuItem } from '@renderer/state/uiStore'
import { RepoManager } from '../src/main/repos'

const openExternal = vi.fn<(url: string) => Promise<void>>(async () => undefined)
const inspectMock = vi.fn<(dir: string) => Promise<RepoInfo | null>>(async () => null)
const gitBranchesMock = vi.fn<(dir: string) => Promise<Branch[]>>(async () => [])
const gitRefsMock = vi.fn<(dir: string) => Promise<Ref[]>>(async () => [])
const gitRemotesMock = vi.fn<(dir: string) => Promise<Remote[]>>(async () => [])
const gitWorktreesMock = vi.fn<(dir: string) => Promise<Worktree[]>>(async () => [])
const gitGitflowMock = vi.fn<(dir: string) => Promise<GitflowConfig | null>>(async () => null)
const gitOverrideMock = vi.fn<(dir: string) => Promise<string | null>>(async () => null)
const gitOperationMock = vi.fn<(dir: string) => Promise<InProgressOperation | null>>(async () => null)

const toastMock = vi.fn()
const openMenuAtMock = vi.fn()
const openDropdownMock = vi.fn()
const confirmMock = vi.fn<(options: unknown) => Promise<boolean>>(async () => true)
const checkoutMock = vi.fn<(store: StoreApi<RepoState>, ref: string, options?: { createLocal?: boolean }) => Promise<boolean>>(async () => true)

const appState = {
  tabs: [] as Array<{ id: string; kind: 'repo'; repoPath: string; commonDir: string; name: string; worktree?: string }>,
  activeTabId: null as string | null,
  repoStores: {} as Record<string, StoreApi<RepoState>>,
  repoCommonDirs: {} as Record<string, string>,
  settings: { repoAliases: {} as Record<string, string> },
  openRepo: vi.fn<(path: string) => Promise<{ id: string; kind: 'repo'; repoPath: string; commonDir: string; name: string } | null>>(async () => null),
  recordRepoCommonDir: vi.fn(),
}

vi.mock('@renderer/api/client', () => ({
  api: {
    app: { openExternal },
    repo: { inspect: inspectMock },
    git: {
      branches: gitBranchesMock,
      refs: gitRefsMock,
      remotes: gitRemotesMock,
      worktrees: gitWorktreesMock,
      gitflowConfig: gitGitflowMock,
      defaultBranchOverride: gitOverrideMock,
      operation: gitOperationMock,
    },
  },
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

vi.mock('@renderer/state/uiStore', () => ({
  openMenuAt: openMenuAtMock,
  openDropdown: openDropdownMock,
  toast: toastMock,
}))

vi.mock('@renderer/state/appStore', () => ({
  useApp: {
    getState: () => appState,
  },
}))

vi.mock('@renderer/ui/confirm', () => ({
  confirm: confirmMock,
}))

vi.mock('@renderer/state/actions/branch', () => ({
  checkout: checkoutMock,
  currentBranch: (store: StoreApi<RepoState>) => {
    const head = store.getState().status?.head
    return head && (head.type === 'branch' || head.type === 'unborn') ? head.name : null
  },
}))

const {
  buildRepositoryContextMenu,
  clearRepoInspectCache,
  openRepositoryContextMenu,
  openRepositoryInBrowser,
  resolveDefaultBranchSwitch,
  switchToDefaultBranch,
} = await import('@renderer/state/actions/repoContextMenu')

const SHA = 'a'.repeat(40)

function localBranch(name: string, isCurrent = false): Branch {
  return {
    name,
    shortName: name,
    sha: SHA,
    isLocal: true,
    isRemote: false,
    isCurrent,
    ahead: 0,
    behind: 0,
    gone: false,
  }
}

function remoteBranch(remote: string, shortName: string): Branch {
  return {
    name: `${remote}/${shortName}`,
    shortName,
    remote,
    sha: SHA,
    isLocal: false,
    isRemote: true,
    isCurrent: false,
    ahead: 0,
    behind: 0,
    gone: false,
  }
}

function remoteHeadRef(remote: string, targetShortName: string): Ref {
  return {
    name: `refs/remotes/${remote}/HEAD`,
    shortName: `${remote}/HEAD`,
    type: 'remote',
    remote,
    remoteBranch: 'HEAD',
    sha: SHA,
    symref: `refs/remotes/${remote}/${targetShortName}`,
  }
}

function makeWorktree(wtPath: string, options: Partial<Worktree> = {}): Worktree {
  return {
    path: wtPath,
    name: path.basename(wtPath),
    sha: SHA,
    isMain: false,
    isBare: false,
    locked: false,
    prunable: false,
    ...options,
  }
}

function makeStore(partial: Partial<RepoState> & { path: string }): StoreApi<RepoState> {
  const state = {
    info: {
      path: partial.path,
      name: path.basename(partial.path),
      gitDir: path.join(partial.path, '.git'),
      commonDir: path.join(partial.path, '.git'),
      isBare: false,
      isLinkedWorktree: false,
      isShallow: false,
      usesLfs: false,
    },
    loaded: true,
    status: {
      head: { type: 'branch' as const, name: 'feature', sha: SHA },
      files: [],
      clean: true,
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      conflictCount: 0,
    },
    branches: [],
    refs: [],
    remotes: [],
    worktrees: [],
    gitflow: null,
    defaultBranchOverride: null,
    operation: null,
    init: vi.fn(async () => undefined),
    refresh: vi.fn(async () => undefined),
    ...partial,
  } as unknown as RepoState
  return { getState: () => state } as StoreApi<RepoState>
}

function menuLabels(items: readonly MenuItem[]): string[] {
  return items.map((item) => (item.type === 'separator' ? '---' : (item.label ?? '')))
}

function findItem(items: readonly MenuItem[], label: string): MenuItem {
  const item = items.find((entry) => entry.type !== 'separator' && entry.type !== 'label' && entry.label === label)
  if (!item) throw new Error(`Missing menu item "${label}" in [${menuLabels(items).join(', ')}]`)
  return item
}

describe('resolveDefaultBranchSwitch', () => {
  it('resolves override, gitflow, remote HEAD, and fallback with short labels and source kinds', () => {
    const branches = [localBranch('feature', true), localBranch('develop'), localBranch('main'), remoteBranch('origin', 'trunk')]
    const refs = [remoteHeadRef('origin', 'trunk')]
    const remotes: Remote[] = [{ name: 'origin', fetchUrl: 'git@github.com:octocat/demo.git', isDefault: true }]

    // 1. Explicit override wins over everything.
    const override = resolveDefaultBranchSwitch({
      repoPath: '/repo',
      branches,
      refs,
      remotes,
      gitflow: { main: 'main', develop: 'develop', feature: 'feature/', release: 'release/', hotfix: 'hotfix/', versionTag: '' },
      defaultBranchOverride: 'trunk',
      head: { type: 'branch', name: 'feature', sha: SHA },
      operation: null,
    })
    expect(override).toEqual({
      ref: 'origin/trunk',
      branchName: 'trunk',
      source: 'override',
      createsLocal: true,
      mainAlreadyOnDefault: false,
      alreadyOnDefault: false,
      checkedOutInSecondaryWorktree: false,
      secondaryWorktreeName: null,
      operationInProgress: false,
      mainWorktreePath: '/repo',
    })

    // 2. Gitflow develop wins over remote HEAD when no override is set.
    const gitflow = resolveDefaultBranchSwitch({
      repoPath: '/repo',
      branches,
      refs,
      remotes,
      gitflow: { main: 'main', develop: 'develop', feature: 'feature/', release: 'release/', hotfix: 'hotfix/', versionTag: '' },
      head: { type: 'branch', name: 'feature', sha: SHA },
      operation: null,
    })
    expect(gitflow).toMatchObject({ ref: 'develop', branchName: 'develop', source: 'gitflow', createsLocal: false, alreadyOnDefault: false })

    // 3. Remote HEAD wins over fallback main/master.
    const remoteHead = resolveDefaultBranchSwitch({
      repoPath: '/repo',
      branches,
      refs,
      remotes,
      gitflow: null,
      head: { type: 'branch', name: 'feature', sha: SHA },
      operation: null,
    })
    expect(remoteHead).toMatchObject({ ref: 'origin/trunk', branchName: 'trunk', source: 'remote-head', createsLocal: true, alreadyOnDefault: false })

    // 4. Fallback picks main when no override, gitflow, or remote HEAD exists.
    const fallback = resolveDefaultBranchSwitch({
      repoPath: '/repo',
      branches: [localBranch('feature', true), localBranch('main')],
      refs: [],
      remotes: [],
      gitflow: null,
      head: { type: 'branch', name: 'feature', sha: SHA },
      operation: null,
    })
    expect(fallback).toMatchObject({ ref: 'main', branchName: 'main', source: 'fallback', createsLocal: false, alreadyOnDefault: false })
  })

  it('returns null when nothing resolves (current-only, empty, or bare repository)', () => {
    expect(
      resolveDefaultBranchSwitch({
        repoPath: '/repo',
        branches: [localBranch('feature', true)],
        refs: [],
        remotes: [],
        gitflow: null,
        head: { type: 'branch', name: 'feature', sha: SHA },
      }),
    ).toBeNull()

    expect(
      resolveDefaultBranchSwitch({
        repoPath: '/repo',
        branches: [],
        refs: [],
        remotes: [],
        gitflow: null,
      }),
    ).toBeNull()

    expect(
      resolveDefaultBranchSwitch({
        repoPath: '/repo.git',
        info: { path: '/repo.git', isBare: true, isLinkedWorktree: false },
        branches: [localBranch('main')],
        refs: [],
        remotes: [],
        worktrees: [makeWorktree('/repo.git', { isMain: true, isBare: true })],
        gitflow: null,
      }),
    ).toBeNull()
  })

  it('keeps Switch to default enabled from a linked worktree when the main worktree is already on default, and disables it on the main worktree itself', () => {
    const branches = [localBranch('feat-wt', true), localBranch('main'), localBranch('feature-a')]
    const worktreesOnMain = [
      makeWorktree('/repo', { isMain: true, branch: 'main' }),
      makeWorktree('/repo-wt', { isMain: false, branch: 'feat-wt' }),
    ]

    // Viewing linked worktree while main worktree is already on `main`: enabled so user can jump to main worktree.
    const fromLinkedWhenMainOnDefault = resolveDefaultBranchSwitch({
      repoPath: '/repo-wt',
      info: { path: '/repo-wt', isBare: false, isLinkedWorktree: true, mainWorktreePath: '/repo' },
      branches,
      refs: [],
      remotes: [],
      worktrees: worktreesOnMain,
      gitflow: null,
      head: { type: 'branch', name: 'feat-wt', sha: SHA },
      operation: null,
    })
    expect(fromLinkedWhenMainOnDefault).toMatchObject({
      branchName: 'main',
      mainAlreadyOnDefault: true,
      alreadyOnDefault: false,
      checkedOutInSecondaryWorktree: false,
      operationInProgress: false,
      mainWorktreePath: '/repo',
    })

    // Viewing main worktree itself while main worktree is already on `main`: disabled.
    const fromMainWhenMainOnDefault = resolveDefaultBranchSwitch({
      repoPath: '/repo',
      info: { path: '/repo', isBare: false, isLinkedWorktree: false, mainWorktreePath: '/repo' },
      branches: [localBranch('feat-wt'), localBranch('main', true), localBranch('feature-a')],
      refs: [],
      remotes: [],
      worktrees: worktreesOnMain,
      gitflow: null,
      head: { type: 'branch', name: 'main', sha: SHA },
      operation: null,
    })
    expect(fromMainWhenMainOnDefault).toMatchObject({
      branchName: 'main',
      mainAlreadyOnDefault: true,
      alreadyOnDefault: true,
      checkedOutInSecondaryWorktree: false,
      mainWorktreePath: '/repo',
    })

    // Viewing linked worktree while main worktree is on another branch: enabled and targets main worktree.
    const worktreesOffMain = [
      makeWorktree('/repo', { isMain: true, branch: 'feature-a' }),
      makeWorktree('/repo-wt', { isMain: false, branch: 'feat-wt' }),
    ]
    const offDefault = resolveDefaultBranchSwitch({
      repoPath: '/repo-wt',
      info: { path: '/repo-wt', isBare: false, isLinkedWorktree: true, mainWorktreePath: '/repo' },
      branches,
      refs: [],
      remotes: [],
      worktrees: worktreesOffMain,
      gitflow: null,
      head: { type: 'branch', name: 'feat-wt', sha: SHA },
      operation: null,
    })
    expect(offDefault).toMatchObject({
      branchName: 'main',
      mainAlreadyOnDefault: false,
      alreadyOnDefault: false,
      checkedOutInSecondaryWorktree: false,
      mainWorktreePath: '/repo',
    })
  })

  it('marks checkedOutInSecondaryWorktree when the default branch is checked out on a secondary worktree', () => {
    const worktrees = [
      makeWorktree('/repo', { isMain: true, branch: 'feature-a' }),
      makeWorktree('/repo-main-wt', { isMain: false, branch: 'main' }),
      makeWorktree('/repo-feat-wt', { isMain: false, branch: 'feat-wt' }),
    ]

    // From main worktree
    const fromMain = resolveDefaultBranchSwitch({
      repoPath: '/repo',
      info: { path: '/repo', isBare: false, isLinkedWorktree: false, mainWorktreePath: '/repo' },
      branches: [localBranch('feature-a', true), localBranch('main'), localBranch('feat-wt')],
      refs: [],
      remotes: [],
      worktrees,
      gitflow: null,
      head: { type: 'branch', name: 'feature-a', sha: SHA },
      operation: null,
    })
    expect(fromMain).toMatchObject({
      branchName: 'main',
      alreadyOnDefault: false,
      checkedOutInSecondaryWorktree: true,
      secondaryWorktreeName: 'repo-main-wt',
    })

    // From another linked worktree
    const fromOtherLinked = resolveDefaultBranchSwitch({
      repoPath: '/repo-feat-wt',
      info: { path: '/repo-feat-wt', isBare: false, isLinkedWorktree: true, mainWorktreePath: '/repo' },
      branches: [localBranch('feature-a'), localBranch('main'), localBranch('feat-wt', true)],
      refs: [],
      remotes: [],
      worktrees,
      gitflow: null,
      head: { type: 'branch', name: 'feat-wt', sha: SHA },
      operation: null,
    })
    expect(fromOtherLinked).toMatchObject({
      branchName: 'main',
      alreadyOnDefault: false,
      checkedOutInSecondaryWorktree: true,
      secondaryWorktreeName: 'repo-main-wt',
    })

    // From the secondary worktree that itself holds `main`
    const fromSecondaryHoldingDefault = resolveDefaultBranchSwitch({
      repoPath: '/repo-main-wt',
      info: { path: '/repo-main-wt', isBare: false, isLinkedWorktree: true, mainWorktreePath: '/repo' },
      branches: [localBranch('feature-a'), localBranch('main', true), localBranch('feat-wt')],
      refs: [],
      remotes: [],
      worktrees,
      gitflow: null,
      head: { type: 'branch', name: 'main', sha: SHA },
      operation: null,
    })
    expect(fromSecondaryHoldingDefault).toMatchObject({
      branchName: 'main',
      alreadyOnDefault: false,
      checkedOutInSecondaryWorktree: true,
      secondaryWorktreeName: 'repo-main-wt',
    })
  })

  it('marks operationInProgress only when a checkout is needed and a merge or rebase is stopped', () => {
    const merge: InProgressOperation = { type: 'merge', heads: [SHA], conflicted: ['a.txt'] }
    const resolved = resolveDefaultBranchSwitch({
      repoPath: '/repo',
      branches: [localBranch('feature', true), localBranch('main')],
      refs: [],
      remotes: [],
      gitflow: null,
      head: { type: 'branch', name: 'feature', sha: SHA },
      operation: merge,
    })
    expect(resolved?.operationInProgress).toBe(true)

    // When main worktree is already on `main`, navigating from a linked worktree needs no checkout.
    const navOnly = resolveDefaultBranchSwitch({
      repoPath: '/repo-wt',
      info: { path: '/repo-wt', isBare: false, isLinkedWorktree: true, mainWorktreePath: '/repo' },
      branches: [localBranch('feat-wt', true), localBranch('main')],
      refs: [],
      remotes: [],
      worktrees: [
        makeWorktree('/repo', { isMain: true, branch: 'main' }),
        makeWorktree('/repo-wt', { isMain: false, branch: 'feat-wt' }),
      ],
      gitflow: null,
      head: { type: 'branch', name: 'feat-wt', sha: SHA },
      operation: merge,
    })
    expect(navOnly?.operationInProgress).toBe(false)
    expect(navOnly?.alreadyOnDefault).toBe(false)
  })
})

describe('buildRepositoryContextMenu', () => {
  it('builds the canonical menu order with Open repository, Open in browser, Switch to <branch>, and alias items', () => {
    const calls: string[] = []
    const items = buildRepositoryContextMenu({
      target: { repoPath: '/repos/demo', commonDir: '/repos/demo/.git', fallbackName: 'demo' },
      includeOpen: true,
      webUrl: 'https://github.com/octocat/demo',
      defaultBranch: {
        ref: 'main',
        branchName: 'main',
        source: 'remote-head',
        createsLocal: false,
        mainAlreadyOnDefault: false,
        alreadyOnDefault: false,
        checkedOutInSecondaryWorktree: false,
        secondaryWorktreeName: null,
        operationInProgress: false,
        mainWorktreePath: '/repos/demo',
      },
      extraItems: [{ label: 'Add to favorites', onSelect: () => calls.push('fav') }],
      actions: {
        openRepo: (p) => calls.push(`open:${p}`),
        openInTerminal: (p) => calls.push(`term:${p}`),
        openInEditor: (p) => calls.push(`editor:${p}`),
        revealInFolder: (p) => calls.push(`reveal:${p}`),
        copyPath: (p) => calls.push(`copy:${p}`),
        openInBrowser: (url) => calls.push(`browser:${url}`),
        switchToDefaultBranch: (info) => calls.push(`switch:${info.branchName}`),
        repoAliasMenuItems: () => [
          { label: 'Rename…', onSelect: () => calls.push('rename') },
          { label: 'Reset alias', onSelect: () => calls.push('reset') },
        ],
      },
    })

    expect(menuLabels(items)).toEqual([
      'Open repository',
      'Open in terminal',
      'Open in editor',
      'Reveal in file manager',
      'Copy path',
      'Open in browser',
      '---',
      'Switch to main',
      '---',
      'Rename…',
      'Reset alias',
      '---',
      'Add to favorites',
    ])
    expect(findItem(items, 'Switch to main').disabled).toBe(false)

    findItem(items, 'Open repository').onSelect?.()
    findItem(items, 'Open in browser').onSelect?.()
    findItem(items, 'Switch to main').onSelect?.()
    expect(calls).toEqual([
      'open:/repos/demo',
      'browser:https://github.com/octocat/demo',
      'switch:main',
    ])
  })

  it('omits Open repository when includeOpen is false, hides Open in browser without webUrl, and tidies separators when defaultBranch is null', () => {
    const items = buildRepositoryContextMenu({
      target: { repoPath: '/repos/demo' },
      includeOpen: false,
      webUrl: null,
      defaultBranch: null,
      extraItems: [{ label: 'Close' }],
      actions: {
        repoAliasMenuItems: () => [{ label: 'Rename…' }],
      },
    })

    expect(menuLabels(items)).toEqual([
      'Open in terminal',
      'Open in editor',
      'Reveal in file manager',
      'Copy path',
      '---',
      'Rename…',
      '---',
      'Close',
    ])
  })

  it('disables Switch to <branch> when already on default in main, checked out in a secondary worktree, or stopped on an operation', () => {
    const already = buildRepositoryContextMenu({
      target: { repoPath: '/repos/demo' },
      defaultBranch: {
        ref: 'main',
        branchName: 'main',
        source: 'remote-head',
        createsLocal: false,
        mainAlreadyOnDefault: true,
        alreadyOnDefault: true,
        checkedOutInSecondaryWorktree: false,
        secondaryWorktreeName: null,
        operationInProgress: false,
        mainWorktreePath: '/repos/demo',
      },
      actions: { repoAliasMenuItems: () => [{ label: 'Rename…' }] },
    })
    expect(findItem(already, 'Switch to main').disabled).toBe(true)

    const secondary = buildRepositoryContextMenu({
      target: { repoPath: '/repos/demo' },
      defaultBranch: {
        ref: 'main',
        branchName: 'main',
        source: 'remote-head',
        createsLocal: false,
        mainAlreadyOnDefault: false,
        alreadyOnDefault: false,
        checkedOutInSecondaryWorktree: true,
        secondaryWorktreeName: 'demo-main',
        operationInProgress: false,
        mainWorktreePath: '/repos/demo',
      },
      actions: { repoAliasMenuItems: () => [{ label: 'Rename…' }] },
    })
    const secondaryItem = findItem(secondary, 'Switch to main')
    expect(secondaryItem.disabled).toBe(true)
    expect(secondaryItem.tip).toContain('demo-main')

    const fromLinkedWhenMainOnDefault = buildRepositoryContextMenu({
      target: { repoPath: '/repos/demo-wt' },
      defaultBranch: {
        ref: 'main',
        branchName: 'main',
        source: 'remote-head',
        createsLocal: false,
        mainAlreadyOnDefault: true,
        alreadyOnDefault: false,
        checkedOutInSecondaryWorktree: false,
        secondaryWorktreeName: null,
        operationInProgress: false,
        mainWorktreePath: '/repos/demo',
      },
      actions: { repoAliasMenuItems: () => [{ label: 'Rename…' }] },
    })
    expect(findItem(fromLinkedWhenMainOnDefault, 'Switch to main').disabled).toBe(false)

    const stopped = buildRepositoryContextMenu({
      target: { repoPath: '/repos/demo' },
      defaultBranch: {
        ref: 'main',
        branchName: 'main',
        source: 'remote-head',
        createsLocal: false,
        mainAlreadyOnDefault: false,
        alreadyOnDefault: false,
        checkedOutInSecondaryWorktree: false,
        secondaryWorktreeName: null,
        operationInProgress: true,
        mainWorktreePath: '/repos/demo',
      },
      actions: { repoAliasMenuItems: () => [{ label: 'Rename…' }] },
    })
    expect(findItem(stopped, 'Switch to main').disabled).toBe(true)
  })
})

describe('switchToDefaultBranch and unopened inspect cache', () => {
  beforeEach(() => {
    clearRepoInspectCache()
    openExternal.mockReset()
    openExternal.mockImplementation(async () => undefined)
    inspectMock.mockReset()
    gitBranchesMock.mockReset()
    gitRefsMock.mockReset()
    gitRemotesMock.mockReset()
    gitWorktreesMock.mockReset()
    gitGitflowMock.mockReset()
    gitOverrideMock.mockReset()
    gitOperationMock.mockReset()
    toastMock.mockReset()
    openMenuAtMock.mockReset()
    openDropdownMock.mockReset()
    confirmMock.mockReset()
    confirmMock.mockImplementation(async () => true)
    checkoutMock.mockReset()
    checkoutMock.mockImplementation(async () => true)
    appState.tabs = []
    appState.activeTabId = null
    appState.repoStores = {}
    appState.repoCommonDirs = {}
    appState.settings = { repoAliases: {} }
    appState.openRepo.mockReset()
    appState.recordRepoCommonDir.mockReset()
  })

  it('creates a remote-head default branch automatically without confirmation', async () => {
    const mainStore = makeStore({
      path: '/repos/demo',
      branches: [localBranch('feature', true), remoteBranch('origin', 'main')],
      refs: [remoteHeadRef('origin', 'main')],
      remotes: [{ name: 'origin', fetchUrl: 'git@github.com:octocat/demo.git', isDefault: true }],
    })
    appState.tabs = [{ id: 'repo:/repos/demo', kind: 'repo', repoPath: '/repos/demo', commonDir: '/repos/demo/.git', name: 'demo' }]
    appState.activeTabId = 'repo:/repos/demo'
    appState.repoStores['/repos/demo'] = mainStore

    const ok = await switchToDefaultBranch({
      ref: 'origin/main',
      branchName: 'main',
      source: 'remote-head',
      createsLocal: true,
      mainAlreadyOnDefault: false,
      alreadyOnDefault: false,
      checkedOutInSecondaryWorktree: false,
      secondaryWorktreeName: null,
      operationInProgress: false,
      mainWorktreePath: '/repos/demo',
    })

    expect(ok).toBe(true)
    expect(confirmMock).not.toHaveBeenCalled()
    expect(checkoutMock).toHaveBeenCalledWith(mainStore, 'origin/main', { createLocal: true })
  })

  it('asks for confirmation when creating a local branch from a weak fallback source', async () => {
    confirmMock.mockResolvedValueOnce(false)
    const cancelled = await switchToDefaultBranch({
      ref: 'origin/main',
      branchName: 'main',
      source: 'fallback',
      createsLocal: true,
      mainAlreadyOnDefault: false,
      alreadyOnDefault: false,
      checkedOutInSecondaryWorktree: false,
      secondaryWorktreeName: null,
      operationInProgress: false,
      mainWorktreePath: '/repos/demo',
    })
    expect(cancelled).toBe(false)
    expect(confirmMock).toHaveBeenCalledTimes(1)
    expect(checkoutMock).not.toHaveBeenCalled()

    const mainStore = makeStore({
      path: '/repos/demo',
      branches: [localBranch('feature', true), remoteBranch('origin', 'main')],
    })
    appState.tabs = [{ id: 'repo:/repos/demo', kind: 'repo', repoPath: '/repos/demo', commonDir: '/repos/demo/.git', name: 'demo' }]
    appState.activeTabId = 'repo:/repos/demo'
    appState.repoStores['/repos/demo'] = mainStore

    confirmMock.mockResolvedValueOnce(true)
    const confirmed = await switchToDefaultBranch({
      ref: 'origin/main',
      branchName: 'main',
      source: 'fallback',
      createsLocal: true,
      mainAlreadyOnDefault: false,
      alreadyOnDefault: false,
      checkedOutInSecondaryWorktree: false,
      secondaryWorktreeName: null,
      operationInProgress: false,
      mainWorktreePath: '/repos/demo',
    })
    expect(confirmed).toBe(true)
    expect(confirmMock).toHaveBeenCalledTimes(2)
    expect(checkoutMock).toHaveBeenCalledWith(mainStore, 'origin/main', { createLocal: true })
  })

  it('opens and focuses the main worktree tab when invoked while a linked worktree tab is active', async () => {
    const mainStore = makeStore({
      path: '/repos/demo',
      branches: [localBranch('feature-a', true), localBranch('main')],
      status: {
        head: { type: 'branch', name: 'feature-a', sha: SHA },
        files: [],
        clean: true,
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        conflictCount: 0,
      },
    })
    appState.tabs = [{ id: 'repo:/repos/demo-wt', kind: 'repo', repoPath: '/repos/demo-wt', commonDir: '/repos/demo/.git', name: 'demo', worktree: 'demo-wt' }]
    appState.activeTabId = 'repo:/repos/demo-wt'
    appState.openRepo.mockImplementation(async (target) => {
      const tab = { id: `repo:${target}`, kind: 'repo' as const, repoPath: target, commonDir: '/repos/demo/.git', name: 'demo' }
      appState.tabs = [tab]
      appState.activeTabId = tab.id
      appState.repoStores[target] = mainStore
      return tab
    })

    const ok = await switchToDefaultBranch({
      ref: 'main',
      branchName: 'main',
      source: 'fallback',
      createsLocal: false,
      mainAlreadyOnDefault: false,
      alreadyOnDefault: false,
      checkedOutInSecondaryWorktree: false,
      secondaryWorktreeName: null,
      operationInProgress: false,
      mainWorktreePath: '/repos/demo',
    })

    expect(ok).toBe(true)
    expect(confirmMock).not.toHaveBeenCalled()
    expect(appState.openRepo).toHaveBeenCalledWith('/repos/demo')
    expect(checkoutMock).toHaveBeenCalledWith(mainStore, 'main', { createLocal: true })
  })

  it('focuses the main worktree tab without running checkout when main is already on the default branch', async () => {
    const mainStore = makeStore({
      path: '/repos/demo',
      branches: [localBranch('main', true), localBranch('feat-wt')],
      worktrees: [
        makeWorktree('/repos/demo', { isMain: true, branch: 'main' }),
        makeWorktree('/repos/demo-wt', { isMain: false, branch: 'feat-wt' }),
      ],
      status: {
        head: { type: 'branch', name: 'main', sha: SHA },
        files: [],
        clean: true,
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        conflictCount: 0,
      },
    })
    appState.tabs = [{ id: 'repo:/repos/demo-wt', kind: 'repo', repoPath: '/repos/demo-wt', commonDir: '/repos/demo/.git', name: 'demo', worktree: 'demo-wt' }]
    appState.activeTabId = 'repo:/repos/demo-wt'
    appState.openRepo.mockImplementation(async (target) => {
      const tab = { id: `repo:${target}`, kind: 'repo' as const, repoPath: target, commonDir: '/repos/demo/.git', name: 'demo' }
      appState.tabs = [tab]
      appState.activeTabId = tab.id
      appState.repoStores[target] = mainStore
      return tab
    })

    const ok = await switchToDefaultBranch({
      ref: 'main',
      branchName: 'main',
      source: 'fallback',
      createsLocal: false,
      mainAlreadyOnDefault: true,
      alreadyOnDefault: false,
      checkedOutInSecondaryWorktree: false,
      secondaryWorktreeName: null,
      operationInProgress: false,
      mainWorktreePath: '/repos/demo',
    })

    expect(ok).toBe(true)
    expect(appState.openRepo).toHaveBeenCalledWith('/repos/demo')
    expect(checkoutMock).not.toHaveBeenCalled()
  })

  it('refuses to switch when the default branch is checked out in a secondary worktree (upfront and on refresh)', async () => {
    const upfront = await switchToDefaultBranch({
      ref: 'main',
      branchName: 'main',
      source: 'fallback',
      createsLocal: false,
      mainAlreadyOnDefault: false,
      alreadyOnDefault: false,
      checkedOutInSecondaryWorktree: true,
      secondaryWorktreeName: 'demo-main',
      operationInProgress: false,
      mainWorktreePath: '/repos/demo',
    })
    expect(upfront).toBe(false)
    expect(appState.openRepo).not.toHaveBeenCalled()
    expect(checkoutMock).not.toHaveBeenCalled()

    const mainStore = makeStore({
      path: '/repos/demo',
      branches: [localBranch('feature-a', true), localBranch('main')],
      worktrees: [
        makeWorktree('/repos/demo', { isMain: true, branch: 'feature-a' }),
        makeWorktree('/repos/demo-main', { isMain: false, branch: 'main' }),
      ],
      status: {
        head: { type: 'branch', name: 'feature-a', sha: SHA },
        files: [],
        clean: true,
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        conflictCount: 0,
      },
    })
    appState.tabs = [{ id: 'repo:/repos/demo', kind: 'repo', repoPath: '/repos/demo', commonDir: '/repos/demo/.git', name: 'demo' }]
    appState.activeTabId = 'repo:/repos/demo'
    appState.repoStores['/repos/demo'] = mainStore

    const afterRefresh = await switchToDefaultBranch({
      ref: 'main',
      branchName: 'main',
      source: 'fallback',
      createsLocal: false,
      mainAlreadyOnDefault: false,
      alreadyOnDefault: false,
      checkedOutInSecondaryWorktree: false,
      secondaryWorktreeName: null,
      operationInProgress: false,
      mainWorktreePath: '/repos/demo',
    })
    expect(afterRefresh).toBe(false)
    expect(checkoutMock).not.toHaveBeenCalled()
    expect(toastMock).toHaveBeenCalledWith('warning', 'Cannot switch branch', '"main" is checked out in worktree "demo-main".')
  })

  it('enables Switch to default in toolbar context menu when active store is a linked worktree and main is already on default', async () => {
    const mainStore = makeStore({
      path: '/repos/demo',
      branches: [localBranch('main', true), localBranch('feat-wt')],
      worktrees: [
        makeWorktree('/repos/demo', { isMain: true, branch: 'main' }),
        makeWorktree('/repos/demo-wt', { isMain: false, branch: 'feat-wt' }),
      ],
      status: {
        head: { type: 'branch', name: 'main', sha: SHA },
        files: [],
        clean: true,
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        conflictCount: 0,
      },
    })
    const wtStore = makeStore({
      path: '/repos/demo-wt',
      info: {
        path: '/repos/demo-wt',
        name: 'demo',
        gitDir: '/repos/demo/.git/worktrees/demo-wt',
        commonDir: '/repos/demo/.git',
        isBare: false,
        isLinkedWorktree: true,
        mainWorktreePath: '/repos/demo',
        isShallow: false,
        usesLfs: false,
      },
      branches: [localBranch('main'), localBranch('feat-wt', true)],
      worktrees: [
        makeWorktree('/repos/demo', { isMain: true, branch: 'main' }),
        makeWorktree('/repos/demo-wt', { isMain: false, branch: 'feat-wt' }),
      ],
      status: {
        head: { type: 'branch', name: 'feat-wt', sha: SHA },
        files: [],
        clean: true,
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        conflictCount: 0,
      },
    })
    appState.repoStores['/repos/demo'] = mainStore
    appState.repoStores['/repos/demo-wt'] = wtStore

    const event = { clientX: 10, clientY: 20, preventDefault: vi.fn() }
    // Mirrors Toolbar.tsx: target.repoPath is mainRepoPath while options.store is the linked worktree store.
    await openRepositoryContextMenu(
      event,
      { repoPath: '/repos/demo', commonDir: '/repos/demo/.git', fallbackName: 'demo' },
      { store: wtStore, includeOpen: false },
    )
    expect(openMenuAtMock).toHaveBeenCalledTimes(1)
    const items = openMenuAtMock.mock.calls[0][2] as MenuItem[]
    expect(findItem(items, 'Switch to main').disabled).toBe(false)
  })

  it('reuses cached api.repo.inspect webUrl for unopened repositories and reports browser launch failures', async () => {
    inspectMock.mockResolvedValue({
      path: '/repos/unopened',
      name: 'unopened',
      gitDir: '/repos/unopened/.git',
      commonDir: '/repos/unopened/.git',
      isBare: false,
      isLinkedWorktree: false,
      isShallow: false,
      usesLfs: false,
      webUrl: 'https://github.com/octocat/unopened',
    })
    gitBranchesMock.mockResolvedValue([localBranch('feature', true), localBranch('main')])
    gitRefsMock.mockResolvedValue([])
    gitRemotesMock.mockResolvedValue([])
    gitWorktreesMock.mockResolvedValue([makeWorktree('/repos/unopened', { isMain: true, branch: 'feature' })])
    gitGitflowMock.mockResolvedValue(null)
    gitOverrideMock.mockResolvedValue(null)
    gitOperationMock.mockResolvedValue(null)

    const event = { clientX: 10, clientY: 20, preventDefault: vi.fn() }
    await openRepositoryContextMenu(event, { repoPath: '/repos/unopened', fallbackName: 'unopened' }, { includeOpen: true })
    await openRepositoryContextMenu(event, { repoPath: '/repos/unopened', fallbackName: 'unopened' }, { includeOpen: true })

    expect(inspectMock).toHaveBeenCalledTimes(1)
    expect(openMenuAtMock).toHaveBeenCalledTimes(2)
    const items = openMenuAtMock.mock.calls[0][2] as MenuItem[]
    expect(menuLabels(items)).toContain('Open in browser')
    expect(menuLabels(items)).toContain('Switch to main')

    openExternal.mockRejectedValueOnce(new Error('No browser'))
    const ok = await openRepositoryInBrowser('https://github.com/octocat/unopened')
    expect(ok).toBe(false)
    expect(toastMock).toHaveBeenCalledWith('error', 'Could not open in browser', 'No browser')
  })
})

describe('RepoManager.inspect webUrl derivation', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  })

  it('returns derived webUrl for GitHub remotes and null when no web remote exists', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-inspect-weburl-'))
    tempDirs.push(dir)
    const withRemote = path.join(dir, 'with-remote')
    const withoutRemote = path.join(dir, 'without-remote')
    await fs.mkdir(withRemote, { recursive: true })
    await fs.mkdir(withoutRemote, { recursive: true })

    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: withRemote })
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:octocat/alpha.git'], { cwd: withRemote })
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: withoutRemote })

    const manager = new RepoManager(() => undefined)
    const infoWith = await manager.inspect(withRemote)
    const infoWithout = await manager.inspect(withoutRemote)

    expect(infoWith?.webUrl).toBe('https://github.com/octocat/alpha')
    expect(infoWithout?.webUrl).toBeNull()
  })
})
