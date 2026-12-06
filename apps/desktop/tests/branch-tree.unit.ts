import { describe, expect, it } from 'vitest'
import type { Branch } from '@opengit/core'
import {
  allFolderPaths,
  buildBranchTree,
  FOLDER_COLLAPSE_THRESHOLD,
  folderStorageKey,
  loadBranchFolders,
  saveBranchFolders,
  type BranchFolderNode,
  type BranchTreeNode,
} from '@renderer/util/branchTree'

const makeBranch = (name: string, overrides: Partial<Branch> = {}): Branch => ({
  name,
  shortName: overrides.isRemote ? name.slice(name.indexOf('/') + 1) : name,
  sha: '0'.repeat(40),
  isLocal: !overrides.isRemote,
  isRemote: false,
  isCurrent: false,
  ahead: 0,
  behind: 0,
  gone: false,
  ...overrides,
})

describe('buildBranchTree', () => {
  it('keeps flat branches at root with the current branch first and others sorted alphabetically', () => {
    const branches = [makeBranch('zebra'), makeBranch('alpha'), makeBranch('main', { isCurrent: true }), makeBranch('item-2'), makeBranch('item-10')]
    const tree = buildBranchTree(branches, {
      pathOf: (b) => b.name,
      isCurrent: (b) => b.isCurrent,
    })
    expect(tree.map((node) => `${node.kind}:${node.name}`)).toEqual([
      'branch:main',
      'branch:alpha',
      'branch:item-2',
      'branch:item-10',
      'branch:zebra',
    ])
  })

  it('groups slash-delimited branches into folders without compacting a folder onto a leaf branch', () => {
    const branches = [makeBranch('main', { isCurrent: true }), makeBranch('feature/greeting'), makeBranch('beta')]
    const tree = buildBranchTree(branches, {
      pathOf: (b) => b.name,
      isCurrent: (b) => b.isCurrent,
    })
    expect(tree.map((node) => `${node.kind}:${node.name}`)).toEqual(['branch:main', 'folder:feature', 'branch:beta'])
    const featureFolder = tree[1] as BranchFolderNode
    expect(featureFolder.path).toBe('feature')
    expect(featureFolder.count).toBe(1)
    expect(featureFolder.hasCurrent).toBe(false)
    expect(featureFolder.children).toHaveLength(1)
    expect(featureFolder.children[0]).toMatchObject({ kind: 'branch', path: 'feature/greeting', name: 'greeting' })
  })

  it('compacts single-child folder chains and stops when a folder branches out', () => {
    const singleChain = [
      makeBranch('dependabot/npm_and_yarn/vite-8.0.0'),
      makeBranch('dependabot/npm_and_yarn/react-19.0.0'),
    ]
    const compacted = buildBranchTree(singleChain, { pathOf: (b) => b.name })
    expect(compacted).toHaveLength(1)
    const dep = compacted[0] as BranchFolderNode
    expect(dep.name).toBe('dependabot/npm_and_yarn')
    expect(dep.path).toBe('dependabot/npm_and_yarn')
    expect(dep.count).toBe(2)
    expect(dep.children.map((c) => c.name)).toEqual(['react-19.0.0', 'vite-8.0.0'])

    const branched = [
      ...singleChain,
      makeBranch('dependabot/github_actions/checkout-4'),
    ]
    const uncompacted = buildBranchTree(branched, { pathOf: (b) => b.name })
    expect(uncompacted).toHaveLength(1)
    const rootDep = uncompacted[0] as BranchFolderNode
    expect(rootDep.name).toBe('dependabot')
    expect(rootDep.path).toBe('dependabot')
    expect(rootDep.count).toBe(3)
    expect(rootDep.children.map((c) => `${c.kind}:${c.name}`)).toEqual([
      'folder:github_actions',
      'folder:npm_and_yarn',
    ])
  })

  it('marks ancestor folders with hasCurrent and bubbles the current folder and leaf first', () => {
    const branches = [
      makeBranch('alpha/one'),
      makeBranch('zeta/sub/a-task'),
      makeBranch('zeta/sub/current-task', { isCurrent: true }),
      makeBranch('zeta/other'),
      makeBranch('main'),
    ]
    const tree = buildBranchTree(branches, {
      pathOf: (b) => b.name,
      isCurrent: (b) => b.isCurrent,
    })
    expect(tree.map((n) => `${n.kind}:${n.name}`)).toEqual(['folder:zeta', 'folder:alpha', 'branch:main'])
    const zeta = tree[0] as BranchFolderNode
    expect(zeta.hasCurrent).toBe(true)
    expect(zeta.count).toBe(3)
    expect(zeta.children.map((n) => `${n.kind}:${n.name}`)).toEqual(['folder:sub', 'branch:other'])
    const sub = zeta.children[0] as BranchFolderNode
    expect(sub.hasCurrent).toBe(true)
    expect(sub.children.map((n) => n.name)).toEqual(['current-task', 'a-task'])
    expect((tree[1] as BranchFolderNode).hasCurrent).toBe(false)
  })

  it('builds remote branch trees using shortName and lists all folder paths', () => {
    const branches = [
      makeBranch('origin/main', { isRemote: true, remote: 'origin', shortName: 'main' }),
      makeBranch('origin/dependabot/npm_and_yarn/foo', { isRemote: true, remote: 'origin', shortName: 'dependabot/npm_and_yarn/foo' }),
      makeBranch('origin/dependabot/npm_and_yarn/bar', { isRemote: true, remote: 'origin', shortName: 'dependabot/npm_and_yarn/bar' }),
      makeBranch('origin/feature/x', { isRemote: true, remote: 'origin', shortName: 'feature/x' }),
    ]
    const tree: BranchTreeNode[] = buildBranchTree(branches, { pathOf: (b) => b.shortName })
    expect(allFolderPaths(tree)).toEqual(['dependabot/npm_and_yarn', 'feature'])
    expect(FOLDER_COLLAPSE_THRESHOLD).toBe(20)
  })
})

describe('folderStorageKey and branch folder persistence', () => {
  it('formats scope keys and round-trips folder open state with malformed fallback', () => {
    expect(folderStorageKey('local', 'feature/ui')).toBe('local:feature/ui')
    expect(folderStorageKey('remote', 'dependabot/npm_and_yarn', 'origin')).toBe('remote:origin:dependabot/npm_and_yarn')

    const store = new Map<string, string>()
    const originalStorage = globalThis.localStorage
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v)
        },
        removeItem: (k: string) => {
          store.delete(k)
        },
      },
    })
    try {
      saveBranchFolders('/repo', { 'local:feature': true, 'remote:origin:dependabot': false })
      expect(loadBranchFolders('/repo')).toEqual({ 'local:feature': true, 'remote:origin:dependabot': false })

      saveBranchFolders('/repo', {})
      expect(loadBranchFolders('/repo')).toEqual({})

      store.set('opengit.branch-folders:/repo', '{bad json')
      expect(loadBranchFolders('/repo')).toEqual({})

      store.set('opengit.branch-folders:/repo', JSON.stringify({ ok: true, bad: 'str', num: 1 }))
      expect(loadBranchFolders('/repo')).toEqual({ ok: true })

      // Normalizes trailing slashes via pathKey so different forms share storage.
      saveBranchFolders('/repo/.git/', { 'local:feature': true })
      expect(loadBranchFolders('/repo/.git')).toEqual({ 'local:feature': true })

      // Migrates legacy per-worktree branch folder states into canonical commonDir,
      // preferring repoPath over mainWorktreePath and preserving canonical precedence.
      store.set('opengit.branch-folders:/shared-repo', JSON.stringify({ 'local:main-only': true }))
      store.set('opengit.branch-folders:/shared-repo.worktrees/wt-1', JSON.stringify({ 'local:feature': true }))
      expect(loadBranchFolders('/shared-repo/.git', ['/shared-repo.worktrees/wt-1', '/shared-repo'])).toEqual({
        'local:feature': true,
      })
      expect(store.has('opengit.branch-folders:/shared-repo.worktrees/wt-1')).toBe(false)
      expect(store.has('opengit.branch-folders:/shared-repo')).toBe(false)
      expect(store.get('opengit.branch-folders:/shared-repo/.git')).toBe(JSON.stringify({ 'local:feature': true }))

      store.set('opengit.branch-folders:/shared-repo.worktrees/wt-2', JSON.stringify({ 'local:other': false }))
      expect(loadBranchFolders('/shared-repo/.git', ['/shared-repo.worktrees/wt-2'])).toEqual({ 'local:feature': true })
    } finally {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: originalStorage })
    }
  })
})
