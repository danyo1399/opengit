import type { Remote } from '@opengit/core'
import type { StoreApi } from 'zustand'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RepoState } from '@renderer/state/repoStore'

const openExternal = vi.fn<(url: string) => Promise<void>>(async () => undefined)
const toast = vi.fn()
const notifyDone = vi.fn()
const openMenuAt = vi.fn()

vi.mock('@renderer/api/client', () => ({
  ApiError: class extends Error {
    kind = ''
  },
  api: {
    app: { openExternal },
    git: {},
  },
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

vi.mock('@renderer/state/uiStore', () => ({
  openMenuAt,
  notifyDone,
  toast,
}))

vi.mock('@renderer/state/appStore', () => ({
  useApp: {
    getState: () => ({
      settings: { pruneOnFetch: false, defaultPull: 'merge', confirmForcePush: true },
      repoStores: {},
    }),
  },
}))

vi.mock('@renderer/ui/confirm', () => ({ confirm: vi.fn(async () => true) }))
vi.mock('@renderer/ui/prompt', () => ({ prompt: vi.fn(async () => null) }))
vi.mock('@renderer/state/actions/chatContext', () => ({
  addBranchToChat: vi.fn(),
  addCommitsToChat: vi.fn(),
  addTagToChat: vi.fn(),
  explainBranchChanges: vi.fn(),
  explainTagChanges: vi.fn(),
}))
vi.mock('@renderer/state/actions/github', () => ({
  forkOnGitHub: vi.fn(),
  publishToGitHub: vi.fn(),
  pushAndCreatePullRequest: vi.fn(),
}))
vi.mock('@renderer/state/actions/worktrees', () => ({
  addWorktreeAt: vi.fn(),
  addWorktreeFromBranch: vi.fn(),
  openWorktree: vi.fn(),
  removeWorktree: vi.fn(),
  removeWorktreeAndDeleteBranch: vi.fn(),
}))
vi.mock('@renderer/state/actions/patches', () => ({
  applyPatchFile: vi.fn(),
  savePatch: vi.fn(),
}))
vi.mock('@renderer/state/forge', () => ({
  forgeOf: vi.fn(async () => null),
}))
vi.mock('@renderer/state/actions/links', () => ({
  copyRepoLink: vi.fn(),
  remoteAddress: vi.fn(() => null),
}))
vi.mock('@renderer/state/actions/gitflow', () => ({
  finishGitflow: vi.fn(),
}))
vi.mock('@renderer/state/actions/refVisibility', () => ({
  hideRef: vi.fn(),
  showRef: vi.fn(),
  soloRef: vi.fn(),
  unsoloRef: vi.fn(),
}))
vi.mock('@renderer/state/actions/pinnedRefs', () => ({
  pinRef: vi.fn(),
  unpinRef: vi.fn(),
}))
vi.mock('@renderer/state/actions', () => ({
  annotateTag: vi.fn(),
  canRewrite: vi.fn(() => false),
  checkout: vi.fn(),
  cherryPick: vi.fn(),
  copyText: vi.fn(),
  createBranch: vi.fn(),
  createTag: vi.fn(),
  currentBranch: vi.fn(() => 'main'),
  deleteBranch: vi.fn(),
  deleteTag: vi.fn(),
  fastForward: vi.fn(),
  fastForwardTag: vi.fn(),
  forcePush: vi.fn(),
  forcePushBranch: vi.fn(),
  mergeDialog: vi.fn(),
  pull: vi.fn(),
  push: vi.fn(),
  pushBranch: vi.fn(),
  pushTags: vi.fn(),
  rebaseOnto: vi.fn(),
  renameBranch: vi.fn(),
  resetTo: vi.fn(),
  revertCommits: vi.fn(),
  rewriteCommit: vi.fn(),
  setUpstream: vi.fn(),
  squashCommits: vi.fn(),
  startRebase: vi.fn(),
  stashApply: vi.fn(),
  stashDrop: vi.fn(),
  editStashMessage: vi.fn(),
  viewStash: vi.fn(),
}))

const { remoteMenu, stashMenu } = await import('@renderer/state/actions/menus')
const { openRemoteInBrowser, remoteWebUrl } = await import('@renderer/state/actions/remote')
const { stashApply, stashDrop, editStashMessage } = await import('@renderer/state/actions')
const { hideRef, showRef } = await import('@renderer/state/actions/refVisibility')

function makeStore(remotes: Remote[] = []): StoreApi<RepoState> {
  const state = {
    path: '/repo',
    remotes,
    branches: [{ name: 'main', shortName: 'main', sha: '1'.repeat(40), isLocal: true, isRemote: false, isCurrent: true, ahead: 0, behind: 0 }],
    refVisibility: { hidden: [], solo: [] },
    pinnedRefs: [],
  } as unknown as RepoState
  return { getState: () => state } as StoreApi<RepoState>
}

describe('remoteMenu and openRemoteInBrowser', () => {
  beforeEach(() => {
    openExternal.mockClear()
    openExternal.mockImplementation(async () => undefined)
    toast.mockClear()
  })

  it('includes Open in browser for a GitHub SSH remote and opens its repository URL', async () => {
    const remote: Remote = { name: 'origin', fetchUrl: 'git@github.com:octocat/demo.git', isDefault: true }
    const items = remoteMenu(makeStore([remote]), remote)
    const openItem = items.find((item) => item.type !== 'separator' && item.type !== 'label' && item.label === 'Open in browser')
    expect(openItem).toBeDefined()
    if (!openItem || openItem.type === 'separator' || openItem.type === 'label') return

    openItem.onSelect?.()
    await Promise.resolve()
    expect(openExternal).toHaveBeenCalledTimes(1)
    expect(openExternal).toHaveBeenCalledWith('https://github.com/octocat/demo')
  })

  it('falls back to pushUrl when fetchUrl is missing or local', async () => {
    const remote: Remote = { name: 'origin', fetchUrl: '/tmp/local.git', pushUrl: 'https://github.com/octocat/demo.git', isDefault: true }
    expect(remoteWebUrl(remote)).toBe('https://github.com/octocat/demo')

    const items = remoteMenu(makeStore([remote]), remote)
    const openItem = items.find((item) => item.type !== 'separator' && item.type !== 'label' && item.label === 'Open in browser')
    expect(openItem).toBeDefined()
    if (!openItem || openItem.type === 'separator' || openItem.type === 'label') return

    openItem.onSelect?.()
    await Promise.resolve()
    expect(openExternal).toHaveBeenCalledWith('https://github.com/octocat/demo')
  })

  it('omits Open in browser for local path and file:// remotes', () => {
    for (const fetchUrl of ['/tmp/bare.git', 'file:///tmp/bare.git']) {
      const remote: Remote = { name: 'local', fetchUrl, isDefault: false }
      const items = remoteMenu(makeStore([remote]), remote)
      const labels = items.flatMap((item) => (item.type !== 'separator' && item.type !== 'label' ? [item.label] : []))
      expect(labels).not.toContain('Open in browser')
    }
  })

  it('shows an error toast when openExternal rejects', async () => {
    openExternal.mockRejectedValueOnce(new Error('No browser configured'))
    const ok = await openRemoteInBrowser({ name: 'origin', fetchUrl: 'https://github.com/octocat/demo.git' })
    expect(ok).toBe(false)
    expect(toast).toHaveBeenCalledWith('error', 'Could not open in browser', 'No browser configured')
  })

  it('builds the stash context menu with Apply, Pop, Delete, Edit stash message, and Hide/Show', () => {
    const stash = {
      index: 0,
      sha: 'a'.repeat(40),
      message: 'testing',
      branch: 'main',
      baseSha: 'b'.repeat(40),
      date: 1_700_000_000_000,
      untracked: false,
    }
    const items = stashMenu(makeStore([]), stash)
    const labels = items.map((item) => (item.type === 'separator' ? '---' : item.type === 'label' ? item.label : item.label))
    expect(labels).toEqual([
      'Apply Stash',
      'Pop Stash',
      'Delete Stash',
      '---',
      'Edit stash message',
      '---',
      'Hide',
    ])

    const byLabel = (label: string) => {
      const item = items.find((entry) => entry.type !== 'separator' && entry.type !== 'label' && entry.label === label)
      if (!item || item.type === 'separator' || item.type === 'label') throw new Error(`Missing ${label}`)
      return item
    }
    byLabel('Apply Stash').onSelect?.()
    expect(stashApply).toHaveBeenCalledWith(expect.anything(), 0)
    byLabel('Pop Stash').onSelect?.()
    expect(stashApply).toHaveBeenCalledWith(expect.anything(), 0, { pop: true })
    byLabel('Delete Stash').onSelect?.()
    expect(stashDrop).toHaveBeenCalledWith(expect.anything(), 0)
    expect(byLabel('Delete Stash').danger).toBe(true)
    byLabel('Edit stash message').onSelect?.()
    expect(editStashMessage).toHaveBeenCalledWith(expect.anything(), 0)
    byLabel('Hide').onSelect?.()
    expect(hideRef).toHaveBeenCalledWith(expect.anything(), `refs/stash/${stash.sha}`)

    const hiddenStore = {
      getState: () =>
        ({
          ...makeStore([]).getState(),
          refVisibility: { auto: false, hidden: [`refs/stash/${stash.sha}`], solo: [] },
        }) as unknown as RepoState,
    } as StoreApi<RepoState>
    const hiddenItems = stashMenu(hiddenStore, stash)
    const hiddenLabels = hiddenItems.map((item) => (item.type === 'separator' ? '---' : item.label))
    expect(hiddenLabels.at(-1)).toBe('Show in graph')
    const showItem = hiddenItems.at(-1)
    if (showItem && showItem.type !== 'separator' && showItem.type !== 'label') {
      showItem.onSelect?.()
    }
    expect(showRef).toHaveBeenCalledWith(expect.anything(), `refs/stash/${stash.sha}`)
  })
})
