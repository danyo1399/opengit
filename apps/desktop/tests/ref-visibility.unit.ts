import type { StoreApi } from 'zustand'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Branch, Ref } from '@opengit/core'
import type { RepoState } from '@renderer/state/repoStore'
import {
  activeBranchForAuto,
  branchFolderRef,
  covers,
  graphRevisions,
  loadRefVisibility,
  NO_VISIBILITY,
  pruneRefVisibility,
  readAutoMode,
  resolveAutoRefs,
  saveAutoMode,
  saveRefVisibility,
  stashRef,
  visibilityIncludingRef,
  withAutoMode,
  type RefVisibility,
} from '@renderer/state/refVisibility'

const mockedRepoStores = vi.hoisted(() => ({ current: {} as Record<string, StoreApi<RepoState>> }))
vi.mock('@renderer/state/appStore', () => ({
  useApp: {
    getState: () => ({ repoStores: mockedRepoStores.current }),
  },
}))

const { setAutoMode, toggleAutoMode } = await import('@renderer/state/actions/refVisibility')

afterEach(() => {
  mockedRepoStores.current = {}
  vi.unstubAllGlobals()
})

const ref = (name: string): Ref => ({ name, shortName: name, type: name.startsWith('refs/heads/') ? 'head' : name.startsWith('refs/tags/') ? 'tag' : 'remote', sha: '0'.repeat(40) })
const sha = (digit: string) => digit.repeat(40)
const branch = (overrides: Partial<Branch> & Pick<Branch, 'name'>): Branch => ({
  shortName: overrides.isRemote ? overrides.name.slice(overrides.name.indexOf('/') + 1) : overrides.name,
  sha: sha('1'),
  isLocal: !overrides.isRemote,
  isRemote: false,
  isCurrent: false,
  ahead: 0,
  behind: 0,
  gone: false,
  ...overrides,
})

const refs = [
  ref('refs/heads/main'),
  ref('refs/heads/feature'),
  ref('refs/heads/feature/2'),
  ref('refs/remotes/origin/HEAD'),
  ref('refs/remotes/origin/main'),
  ref('refs/remotes/origin/feature'),
  ref('refs/remotes/upstream/main'),
  ref('refs/tags/v1'),
]
const stashes = [{ sha: sha('a') }, { sha: sha('b') }]
const everything = ['--branches', '--remotes', '--tags', 'HEAD', sha('a'), sha('b')]

describe('covers', () => {
  it('covers the ref the rule names', () => {
    expect(covers(['refs/heads/feature'], 'refs/heads/feature')).toBe(true)
    expect(covers(['refs/heads/feature'], 'refs/heads/main')).toBe(false)
    // Not a branch whose name starts the same way.
    expect(covers(['refs/heads/feature'], 'refs/heads/feature/2')).toBe(false)
    expect(covers(['refs/heads/orig'], 'refs/heads/origin/main')).toBe(false)
  })

  it('covers everything under a remote or a kind of ref the rule names', () => {
    expect(covers(['refs/remotes/origin'], 'refs/remotes/origin/main')).toBe(true)
    expect(covers(['refs/remotes/origin'], 'refs/remotes/origin/feature')).toBe(true)
    expect(covers(['refs/remotes/origin'], 'refs/remotes/upstream/main')).toBe(false)
    expect(covers(['refs/tags'], 'refs/tags/v1')).toBe(true)
    expect(covers(['refs/heads'], 'refs/heads/feature/2')).toBe(true)
    expect(covers(['refs/stash'], stashRef(stashes[0]))).toBe(true)
  })

  it('covers everything under a local or remote branch folder without colliding with flat branches or siblings', () => {
    const localFolder = branchFolderRef('heads', 'feature')
    const remoteFolder = branchFolderRef('remotes', 'dependabot/npm_and_yarn', 'origin')
    expect(localFolder).toBe('refs/heads/feature/')
    expect(remoteFolder).toBe('refs/remotes/origin/dependabot/npm_and_yarn/')

    expect(covers([localFolder], 'refs/heads/feature/2')).toBe(true)
    expect(covers([localFolder], 'refs/heads/feature/deep/a')).toBe(true)
    expect(covers([localFolder], 'refs/heads/feature')).toBe(false)
    expect(covers([localFolder], 'refs/heads/feature2/a')).toBe(false)

    expect(covers([remoteFolder], 'refs/remotes/origin/dependabot/npm_and_yarn/vite')).toBe(true)
    expect(covers([remoteFolder], 'refs/remotes/origin/dependabot/github_actions/ci')).toBe(false)

    // Parent kind or remote covers the folder rule itself (for sidebar folder icon state).
    expect(covers(['refs/heads'], localFolder)).toBe(true)
    expect(covers(['refs/remotes/origin'], remoteFolder)).toBe(true)
    expect(covers([branchFolderRef('heads', 'dependabot')], branchFolderRef('heads', 'dependabot/npm_and_yarn'))).toBe(true)
  })
})

describe('graphRevisions', () => {
  it('walks every branch, remote, tag, HEAD and stash when nothing is hidden or soloed', () => {
    expect(graphRevisions({ auto: false, hidden: [], solo: [] }, refs, stashes)).toEqual(everything)
    expect(graphRevisions({ auto: false, hidden: [], solo: [] }, [ref('refs/heads/main')], [])).toEqual(['--branches', '--remotes', '--tags', 'HEAD'])
  })

  it('walks the resolved auto revisions in Auto mode, falling back to HEAD', () => {
    expect(graphRevisions({ auto: true, hidden: ['refs/heads/main'], solo: ['refs/heads/release'] }, refs, stashes, ['refs/heads/feature', 'refs/remotes/origin/main'])).toEqual([
      'refs/heads/feature',
      'refs/remotes/origin/main',
    ])
    expect(graphRevisions({ auto: true, hidden: [], solo: [] }, refs, stashes)).toEqual(['HEAD'])
    expect(graphRevisions({ auto: true, hidden: [], solo: [] }, refs, stashes, [])).toEqual(['HEAD'])
  })

  it('leaves a hidden branch out of what the branches stand for', () => {
    expect(graphRevisions({ auto: false, hidden: ['refs/heads/feature'], solo: [] }, refs, stashes)).toEqual(['--exclude=feature', '--branches', ...everything.slice(1)])
    // Its neighbour with the longer name is another branch, and is not hidden with it.
    expect(graphRevisions({ auto: false, hidden: ['refs/heads/feature'], solo: [] }, [ref('refs/heads/feature'), ref('refs/heads/feature/2')], [])).toEqual([
      '--exclude=feature',
      '--branches',
      '--remotes',
      '--tags',
      'HEAD',
    ])
  })

  it('leaves every branch of a hidden remote out, and a kind of ref hidden as a whole', () => {
    expect(graphRevisions({ auto: false, hidden: ['refs/remotes/origin', 'refs/tags'], solo: [] }, refs, stashes)).toEqual([
      '--branches',
      '--exclude=origin/*',
      '--remotes',
      '--exclude=*',
      '--tags',
      'HEAD',
      sha('a'),
      sha('b'),
    ])
    // Every branch hidden: HEAD still walks the checked-out history.
    expect(graphRevisions({ auto: false, hidden: ['refs/heads'], solo: [] }, refs, stashes)).toEqual(['--exclude=*', ...everything])
  })

  it('leaves a hidden stash out', () => {
    expect(graphRevisions({ auto: false, hidden: [stashRef(stashes[1])], solo: [] }, [ref('refs/heads/main')], stashes)).toEqual(['--branches', '--remotes', '--tags', 'HEAD', sha('a')])
    expect(graphRevisions({ auto: false, hidden: ['refs/stash'], solo: [] }, [ref('refs/heads/main')], stashes)).toEqual(['--branches', '--remotes', '--tags', 'HEAD'])
  })

  it('walks only what is soloed: a branch, a remote with all of its branches, or a stash', () => {
    expect(graphRevisions({ auto: false, hidden: [], solo: ['refs/heads/feature'] }, refs, stashes)).toEqual(['refs/heads/feature'])
    expect(graphRevisions({ auto: false, hidden: [], solo: ['refs/remotes/origin'] }, refs, stashes)).toEqual(['--remotes=origin/*'])
    expect(graphRevisions({ auto: false, hidden: ['refs/tags'], solo: ['refs/heads/main', stashRef(stashes[0])] }, refs, stashes)).toEqual(['refs/heads/main', sha('a')])
    // What is hidden does not matter while something is soloed.
    expect(graphRevisions({ auto: false, hidden: ['refs/heads/feature'], solo: ['refs/heads/main'] }, refs, stashes)).toEqual(['refs/heads/main'])
  })

  it('ignores a rule for a ref that is gone, as if it had never been made', () => {
    expect(graphRevisions({ auto: false, hidden: ['refs/heads/gone'], solo: [] }, refs, stashes)).toEqual(everything)
    expect(graphRevisions({ auto: false, hidden: [], solo: ['refs/heads/gone'] }, refs, stashes)).toEqual(everything)
    // A remote hidden as a whole goes on applying while it has a branch.
    expect(graphRevisions({ auto: false, hidden: ['refs/remotes/upstream'], solo: [] }, [ref('refs/heads/main'), ref('refs/remotes/upstream/main')], [])).toEqual([
      '--branches',
      '--exclude=upstream/*',
      '--remotes',
      '--tags',
      'HEAD',
    ])
  })

  it('excludes and solos local and remote branch folders', () => {
    const folderRefs = [
      ref('refs/heads/main'),
      ref('refs/heads/feature/a'),
      ref('refs/remotes/origin/dependabot/npm_and_yarn/vite'),
    ]
    expect(
      graphRevisions(
        {
          auto: false,
          hidden: [branchFolderRef('heads', 'feature'), branchFolderRef('remotes', 'dependabot/npm_and_yarn', 'origin')],
          solo: [],
        },
        folderRefs,
        [],
      ),
    ).toEqual(['--exclude=feature/*', '--branches', '--exclude=origin/dependabot/npm_and_yarn/*', '--remotes', '--tags', 'HEAD'])

    expect(
      graphRevisions(
        {
          auto: false,
          hidden: [],
          solo: [branchFolderRef('heads', 'feature'), branchFolderRef('remotes', 'dependabot/npm_and_yarn', 'origin')],
        },
        folderRefs,
        [],
      ),
    ).toEqual(['--branches=feature/*', '--remotes=origin/dependabot/npm_and_yarn/*'])
  })
})

describe('pruneRefVisibility', () => {
  it('drops the rules for refs that are gone, keeps the object when every rule still matches, and preserves auto', () => {
    const kept = { auto: true, hidden: ['refs/heads/feature', 'refs/remotes/origin'], solo: [] }
    expect(pruneRefVisibility(kept, refs, stashes)).toBe(kept)
    expect(pruneRefVisibility({ auto: true, hidden: ['refs/heads/gone', 'refs/tags/v1', stashRef({ sha: sha('c') })], solo: [] }, refs, stashes)).toEqual({
      auto: true,
      hidden: ['refs/tags/v1'],
      solo: [],
    })
    // A remote's rule goes only once the remote has no branch left.
    expect(pruneRefVisibility({ auto: false, hidden: [], solo: ['refs/remotes/upstream'] }, [ref('refs/heads/main')], []).solo).toEqual([])
    expect(pruneRefVisibility({ auto: false, hidden: [], solo: ['refs/remotes/upstream'] }, [ref('refs/remotes/upstream/main')], []).solo).toEqual(['refs/remotes/upstream'])
    // A branch folder rule stays while at least one ref remains inside it.
    expect(pruneRefVisibility({ auto: false, hidden: [branchFolderRef('heads', 'feature')], solo: [] }, refs, []).hidden).toEqual(['refs/heads/feature/'])
    expect(pruneRefVisibility({ auto: false, hidden: [branchFolderRef('heads', 'missing')], solo: [] }, refs, []).hidden).toEqual([])
  })
})

describe('resolveAutoRefs', () => {
  it('includes current branch, upstream, and base branch without duplicates', () => {
    const branches = [
      branch({ name: 'feature', isCurrent: true, upstream: 'origin/feature', upstreamRemote: 'origin', upstreamBranch: 'feature' }),
      branch({ name: 'main', upstream: 'origin/main', upstreamRemote: 'origin', upstreamBranch: 'main' }),
    ]
    expect(
      resolveAutoRefs({
        head: { type: 'branch', name: 'feature', sha: sha('1') },
        branches,
        refs,
        baseRef: 'refs/remotes/origin/main',
      }),
    ).toEqual({
      revisions: ['refs/heads/feature', 'refs/remotes/origin/feature', 'refs/heads/main', 'refs/remotes/origin/main'],
      refNames: ['refs/heads/feature', 'refs/remotes/origin/feature', 'refs/heads/main', 'refs/remotes/origin/main'],
      labels: ['feature', 'origin/feature', 'main', 'origin/main'],
    })
  })

  it('deduplicates when baseRef equals the upstream ref', () => {
    const branches = [branch({ name: 'main', isCurrent: true, upstream: 'origin/main', upstreamRemote: 'origin', upstreamBranch: 'main' })]
    expect(
      resolveAutoRefs({
        head: { type: 'branch', name: 'main', sha: sha('1') },
        branches,
        refs,
        baseRef: 'refs/remotes/origin/main',
      }),
    ).toEqual({
      revisions: ['refs/heads/main', 'refs/remotes/origin/main'],
      refNames: ['refs/heads/main', 'refs/remotes/origin/main'],
      labels: ['main', 'origin/main'],
    })
  })

  it('skips gone upstreams and supports local upstreams', () => {
    const branches = [
      branch({ name: 'feature', isCurrent: true, upstream: 'origin/feature', upstreamRemote: 'origin', upstreamBranch: 'feature', gone: true }),
      branch({ name: 'feature/2', upstream: 'main', upstreamBranch: 'main' }),
    ]
    expect(
      resolveAutoRefs({
        head: { type: 'branch', name: 'feature', sha: sha('1') },
        branches,
        refs,
        baseRef: 'refs/remotes/origin/main',
      }),
    ).toEqual({
      revisions: ['refs/heads/feature', 'refs/heads/main', 'refs/remotes/origin/main'],
      refNames: ['refs/heads/feature', 'refs/heads/main', 'refs/remotes/origin/main'],
      labels: ['feature', 'main', 'origin/main'],
    })
    expect(
      resolveAutoRefs({
        head: { type: 'branch', name: 'feature/2', sha: sha('1') },
        branches,
        refs,
        baseRef: null,
      }),
    ).toEqual({
      revisions: ['refs/heads/feature/2', 'refs/heads/main'],
      refNames: ['refs/heads/feature/2', 'refs/heads/main'],
      labels: ['feature/2', 'main'],
    })
  })

  it('handles detached HEAD, rebasing branch, and unborn branch', () => {
    expect(activeBranchForAuto({ type: 'detached', sha: sha('1') })).toBeNull()
    expect(activeBranchForAuto({ type: 'detached', sha: sha('1') }, 'feature')).toBe('feature')

    expect(
      resolveAutoRefs({
        head: { type: 'detached', sha: sha('1') },
        branches: [],
        refs,
        baseRef: null,
      }),
    ).toEqual({
      revisions: ['HEAD'],
      refNames: [],
      labels: ['HEAD'],
    })

    expect(
      resolveAutoRefs({
        head: { type: 'detached', sha: sha('1') },
        rebasing: 'feature',
        branches: [branch({ name: 'feature', upstream: 'origin/feature', upstreamRemote: 'origin', upstreamBranch: 'feature' })],
        refs,
        baseRef: 'refs/remotes/origin/main',
      }),
    ).toEqual({
      revisions: ['HEAD', 'refs/heads/feature', 'refs/remotes/origin/feature', 'refs/heads/main', 'refs/remotes/origin/main'],
      refNames: ['refs/heads/feature', 'refs/remotes/origin/feature', 'refs/heads/main', 'refs/remotes/origin/main'],
      labels: ['feature', 'origin/feature', 'main', 'origin/main'],
    })

    expect(
      resolveAutoRefs({
        head: { type: 'unborn', name: 'main' },
        branches: [],
        refs: [],
        baseRef: null,
      }),
    ).toEqual({
      revisions: ['HEAD'],
      refNames: [],
      labels: ['main'],
    })
  })

  it('includes matching local or remote counterparts for baseRef without false matches', () => {
    // Remote baseRef when matching local branch does not exist -> only remote baseRef.
    expect(
      resolveAutoRefs({
        head: { type: 'branch', name: 'feature', sha: sha('1') },
        branches: [branch({ name: 'feature', isCurrent: true })],
        refs: [ref('refs/heads/feature'), ref('refs/remotes/origin/main')],
        baseRef: 'refs/remotes/origin/main',
      }),
    ).toEqual({
      revisions: ['refs/heads/feature', 'refs/remotes/origin/main'],
      refNames: ['refs/heads/feature', 'refs/remotes/origin/main'],
      labels: ['feature', 'origin/main'],
    })

    // Remote baseRef with slash in branch name -> matches local release/1.0.
    expect(
      resolveAutoRefs({
        head: { type: 'branch', name: 'feature', sha: sha('1') },
        branches: [
          branch({ name: 'feature', isCurrent: true }),
          branch({ name: 'release/1.0' }),
          branch({ name: 'origin/release/1.0', isRemote: true, remote: 'origin', shortName: 'release/1.0' }),
        ],
        refs: [
          ref('refs/heads/feature'),
          ref('refs/heads/release/1.0'),
          { name: 'refs/remotes/origin/release/1.0', shortName: 'origin/release/1.0', type: 'remote', sha: sha('1'), remote: 'origin', remoteBranch: 'release/1.0' },
        ],
        baseRef: 'refs/remotes/origin/release/1.0',
      }),
    ).toEqual({
      revisions: ['refs/heads/feature', 'refs/heads/release/1.0', 'refs/remotes/origin/release/1.0'],
      refNames: ['refs/heads/feature', 'refs/heads/release/1.0', 'refs/remotes/origin/release/1.0'],
      labels: ['feature', 'release/1.0', 'origin/release/1.0'],
    })

    // Local baseRef tracking origin/main -> includes both when not gone, skips gone upstream.
    expect(
      resolveAutoRefs({
        head: { type: 'branch', name: 'feature', sha: sha('1') },
        branches: [
          branch({ name: 'feature', isCurrent: true }),
          branch({ name: 'main', upstream: 'origin/main', upstreamRemote: 'origin', upstreamBranch: 'main' }),
        ],
        refs,
        baseRef: 'refs/heads/main',
      }),
    ).toEqual({
      revisions: ['refs/heads/feature', 'refs/heads/main', 'refs/remotes/origin/main'],
      refNames: ['refs/heads/feature', 'refs/heads/main', 'refs/remotes/origin/main'],
      labels: ['feature', 'main', 'origin/main'],
    })

    expect(
      resolveAutoRefs({
        head: { type: 'branch', name: 'feature', sha: sha('1') },
        branches: [
          branch({ name: 'feature', isCurrent: true }),
          branch({ name: 'main', upstream: 'origin/main', upstreamRemote: 'origin', upstreamBranch: 'main', gone: true }),
        ],
        refs,
        baseRef: 'refs/heads/main',
      }),
    ).toEqual({
      revisions: ['refs/heads/feature', 'refs/heads/main'],
      refNames: ['refs/heads/feature', 'refs/heads/main'],
      labels: ['feature', 'main'],
    })
  })

  it('always includes pinned branches and their counterparts without duplicates', () => {
    const allRefs = [
      ...refs,
      ref('refs/heads/develop'),
      ref('refs/remotes/origin/develop'),
      ref('refs/remotes/origin/staging'),
    ]
    const branches = [
      branch({ name: 'feature', isCurrent: true, upstream: 'origin/feature', upstreamRemote: 'origin', upstreamBranch: 'feature' }),
      branch({ name: 'develop', upstream: 'origin/develop', upstreamRemote: 'origin', upstreamBranch: 'develop' }),
    ]

    // Pinned local branch includes both local and upstream; pinned remote-only branch includes remote; duplicates with active/base are ignored.
    expect(
      resolveAutoRefs({
        head: { type: 'branch', name: 'feature', sha: sha('1') },
        branches,
        refs: allRefs,
        baseRef: 'refs/remotes/origin/main',
        pinnedRefs: ['refs/heads/develop', 'refs/remotes/origin/staging', 'refs/heads/feature', 'refs/remotes/origin/main'],
      }),
    ).toEqual({
      revisions: [
        'refs/heads/feature',
        'refs/remotes/origin/feature',
        'refs/heads/main',
        'refs/remotes/origin/main',
        'refs/heads/develop',
        'refs/remotes/origin/develop',
        'refs/remotes/origin/staging',
      ],
      refNames: [
        'refs/heads/feature',
        'refs/remotes/origin/feature',
        'refs/heads/main',
        'refs/remotes/origin/main',
        'refs/heads/develop',
        'refs/remotes/origin/develop',
        'refs/remotes/origin/staging',
      ],
      labels: ['feature', 'origin/feature', 'main', 'origin/main', 'develop', 'origin/develop', 'origin/staging'],
    })

    // Detached HEAD with pinned branches keeps HEAD and shows pinned branches in labels too.
    expect(
      resolveAutoRefs({
        head: { type: 'detached', sha: sha('1') },
        branches,
        refs: allRefs,
        baseRef: null,
        pinnedRefs: ['refs/heads/develop', 'refs/remotes/origin/staging'],
      }),
    ).toEqual({
      revisions: ['HEAD', 'refs/heads/develop', 'refs/remotes/origin/develop', 'refs/remotes/origin/staging'],
      refNames: ['refs/heads/develop', 'refs/remotes/origin/develop', 'refs/remotes/origin/staging'],
      labels: ['HEAD', 'develop', 'origin/develop', 'origin/staging'],
    })
  })
})

describe('loadRefVisibility and saveRefVisibility', () => {
  it('loads legacy { hidden, solo } storage with auto: false and persists auto mode', () => {
    const store = new Map<string, string>()
    const originalStorage = globalThis.localStorage
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v)
        },
      },
    })
    try {
      store.set('opengit.ref-visibility:/repo', JSON.stringify({ hidden: ['refs/tags'], solo: [] }))
      expect(loadRefVisibility('/repo')).toEqual({ auto: false, hidden: ['refs/tags'], solo: [] })

      saveRefVisibility('/repo', { auto: true, hidden: [], solo: [] })
      expect(loadRefVisibility('/repo')).toEqual({ auto: true, hidden: [], solo: [] })

      store.set('opengit.ref-visibility:/repo', JSON.stringify({ hidden: [], solo: [] }))
      expect(loadRefVisibility('/repo')).toBe(NO_VISIBILITY)
    } finally {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: originalStorage })
    }
  })

  it('persists auto mode on and off per commonDir, migrates legacy entries, and combines with per-worktree rules', () => {
    const store = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v)
      },
    })

    // Unset returns null and falls back to NO_VISIBILITY.
    expect(readAutoMode('/repo/.git')).toBeNull()
    expect(loadRefVisibility('/repo.wt/feature', '/repo/.git', ['/repo.wt/feature', '/repo'])).toBe(NO_VISIBILITY)

    // Persisting true and false works across normalized commonDir paths.
    saveAutoMode('/repo/.git/', true)
    expect(readAutoMode('C:\\repo\\.git')).toBeNull()
    expect(readAutoMode('/repo/.git')).toBe(true)
    expect(loadRefVisibility('/repo.wt/feature', '/repo/.git')).toEqual({ auto: true, hidden: [], solo: [] })

    // Explicit false is written as 'false' and overrides stale legacy per-worktree auto: true.
    store.set('opengit.ref-visibility:/repo.wt/feature', JSON.stringify({ auto: true, hidden: ['refs/tags'], solo: [] }))
    saveAutoMode('/repo/.git', false)
    expect(store.get('opengit.ref-visibility-auto:/repo/.git')).toBe('false')
    expect(readAutoMode('/repo/.git', ['/repo.wt/feature'])).toBe(false)
    expect(loadRefVisibility('/repo.wt/feature', '/repo/.git', ['/repo.wt/feature'])).toEqual({
      auto: false,
      hidden: ['refs/tags'],
      solo: [],
    })

    // Enabling shared auto clears per-worktree solo rules to avoid stale solo badges.
    store.set('opengit.ref-visibility:/repo.wt/other', JSON.stringify({ auto: false, hidden: ['refs/tags'], solo: ['refs/heads/main'] }))
    saveAutoMode('/repo/.git', true)
    expect(loadRefVisibility('/repo.wt/other', '/repo/.git', ['/repo.wt/other'])).toEqual({
      auto: true,
      hidden: ['refs/tags'],
      solo: [],
    })
    expect(withAutoMode({ auto: true, hidden: [], solo: [] }, false)).toBe(NO_VISIBILITY)
  })

  it('migrates legacy per-worktree or mainWorktreePath auto mode into commonDir storage when unset', () => {
    const store = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v)
      },
    })

    // Main worktree has legacy auto: true, linked worktree has nothing yet -> migrates to commonDir.
    store.set('opengit.ref-visibility:/repo', JSON.stringify({ auto: true, hidden: [], solo: [] }))
    expect(readAutoMode('/repo/.git', ['/repo.wt/feature', '/repo'])).toBe(true)
    expect(store.get('opengit.ref-visibility-auto:/repo/.git')).toBe('true')
    expect(loadRefVisibility('/repo.wt/feature', '/repo/.git', ['/repo.wt/feature', '/repo'])).toEqual({
      auto: true,
      hidden: [],
      solo: [],
    })
  })

  it('handles malformed JSON and throwing localStorage gracefully in readAutoMode and saveAutoMode', () => {
    const store = new Map<string, string>([
      ['opengit.ref-visibility-auto:/repo/.git', '{bad-json'],
      ['opengit.ref-visibility:/repo', '{bad-json'],
      ['opengit.ref-visibility:/repo.wt/a', JSON.stringify({ auto: true, hidden: [], solo: [] })],
    ])
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: () => {
        throw new Error('quota exceeded')
      },
    })

    // Falls through malformed canonical + first legacy to valid second legacy, ignoring setItem throw.
    expect(readAutoMode('/repo/.git', ['/repo', '/repo.wt/a'])).toBe(true)
    expect(() => saveAutoMode('/repo/.git', false)).not.toThrow()

    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('security error')
      },
      setItem: () => {
        throw new Error('security error')
      },
    })
    expect(readAutoMode('/repo/.git', ['/repo'])).toBeNull()
    expect(loadRefVisibility('/repo', '/repo/.git')).toBe(NO_VISIBILITY)
  })
})

describe('syncAutoModeAcrossRepo', () => {
  it('syncs auto mode on and off across sibling stores sharing commonDir without affecting other repos', () => {
    const storage = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, v)
      },
    })

    const makeMockStore = (repoPath: string, commonDir: string, initial: RefVisibility) => {
      let state = {
        path: repoPath,
        info: { commonDir },
        refVisibility: initial,
        setRefVisibility: vi.fn((next: RefVisibility) => {
          saveRefVisibility(repoPath, next)
          saveAutoMode(commonDir, next.auto)
          state = { ...state, refVisibility: next }
        }),
        refresh: vi.fn(async () => {}),
      }
      const api = {
        getState: () => state,
        setState: (patch: Partial<typeof state>) => {
          state = { ...state, ...patch }
        },
      } as unknown as StoreApi<RepoState>
      return api
    }

    const mainStore = makeMockStore('/repo', '/repo/.git', NO_VISIBILITY)
    const wtStore = makeMockStore('/repo.wt/feat', '/repo/.git/', { auto: false, hidden: ['refs/tags'], solo: ['refs/heads/feat'] })
    const otherStore = makeMockStore('/other', '/other/.git', NO_VISIBILITY)
    mockedRepoStores.current = {
      '/repo': mainStore,
      '/repo.wt/feat': wtStore,
      '/other': otherStore,
    }

    toggleAutoMode(mainStore)
    expect(mainStore.getState().refVisibility).toEqual({ auto: true, hidden: [], solo: [] })
    expect(wtStore.getState().refVisibility).toEqual({ auto: true, hidden: ['refs/tags'], solo: [] })
    expect(wtStore.getState().refresh).toHaveBeenCalledWith('refs')
    expect(otherStore.getState().refVisibility).toBe(NO_VISIBILITY)
    expect(otherStore.getState().refresh).not.toHaveBeenCalled()
    expect(readAutoMode('/repo/.git')).toBe(true)

    setAutoMode(wtStore, false)
    expect(wtStore.getState().refVisibility).toEqual({ auto: false, hidden: ['refs/tags'], solo: [] })
    expect(mainStore.getState().refVisibility).toBe(NO_VISIBILITY)
    expect(mainStore.getState().refresh).toHaveBeenCalledWith('refs')
    expect(otherStore.getState().refVisibility).toBe(NO_VISIBILITY)
    expect(readAutoMode('/repo/.git')).toBe(false)
  })
})

describe('visibilityIncludingRef', () => {
  it('returns the same reference when NO_VISIBILITY and ref is provided or null', () => {
    expect(visibilityIncludingRef(NO_VISIBILITY, 'refs/heads/feature')).toBe(NO_VISIBILITY)
    expect(visibilityIncludingRef(NO_VISIBILITY, null)).toBe(NO_VISIBILITY)
  })

  it('disables auto mode and clears related hidden rules', () => {
    const current = { auto: true, hidden: ['refs/heads/feature', 'refs/heads/other'], solo: [] }
    expect(visibilityIncludingRef(current, 'refs/heads/feature')).toEqual({
      auto: false,
      hidden: ['refs/heads/other'],
      solo: [],
    })
  })

  it('adds ref to solo when solo is non-empty and does not cover the ref, or leaves unchanged when covered', () => {
    const exactSolo = { auto: false, hidden: [], solo: ['refs/heads/feature'] }
    expect(visibilityIncludingRef(exactSolo, 'refs/heads/feature')).toBe(exactSolo)

    const folderSolo = { auto: false, hidden: [], solo: ['refs/heads/feature/'] }
    expect(visibilityIncludingRef(folderSolo, 'refs/heads/feature/2')).toBe(folderSolo)

    const otherSolo = { auto: false, hidden: ['refs/heads/feature'], solo: ['refs/heads/main'] }
    expect(visibilityIncludingRef(otherSolo, 'refs/heads/feature')).toEqual({
      auto: false,
      hidden: [],
      solo: ['refs/heads/main', 'refs/heads/feature'],
    })
  })

  it('removes exact, folder, or kind hidden rules covering the ref, and leaves unrelated hidden rules unchanged', () => {
    const hiddenExact = { auto: false, hidden: ['refs/heads/feature', 'refs/heads/other'], solo: [] }
    expect(visibilityIncludingRef(hiddenExact, 'refs/heads/feature')).toEqual({
      auto: false,
      hidden: ['refs/heads/other'],
      solo: [],
    })

    const hiddenFolder = { auto: false, hidden: ['refs/heads/feature/', 'refs/tags'], solo: [] }
    expect(visibilityIncludingRef(hiddenFolder, 'refs/heads/feature/2')).toEqual({
      auto: false,
      hidden: ['refs/tags'],
      solo: [],
    })

    const hiddenKind = { auto: false, hidden: ['refs/heads'], solo: [] }
    expect(visibilityIncludingRef(hiddenKind, 'refs/heads/feature')).toEqual({
      auto: false,
      hidden: [],
      solo: [],
    })

    const hiddenUnrelated = { auto: false, hidden: ['refs/heads/other'], solo: [] }
    expect(visibilityIncludingRef(hiddenUnrelated, 'refs/heads/feature')).toBe(hiddenUnrelated)
  })

  it('returns NO_VISIBILITY when refName is null and any visibility filter is active', () => {
    expect(visibilityIncludingRef({ auto: true, hidden: [], solo: [] }, null)).toBe(NO_VISIBILITY)
    expect(visibilityIncludingRef({ auto: false, hidden: ['refs/heads/main'], solo: [] }, null)).toBe(NO_VISIBILITY)
    expect(visibilityIncludingRef({ auto: false, hidden: [], solo: ['refs/heads/main'] }, null)).toBe(NO_VISIBILITY)
  })
})
