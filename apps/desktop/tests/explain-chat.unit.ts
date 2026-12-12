import type { Branch, Commit, Tag, Worktree } from '@opengit/core'
import type { StoreApi } from 'zustand'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppSettings } from '@shared/types'
import type { RepoState } from '@renderer/state/repoStore'

vi.mock('@renderer/api/client', () => ({ api: {}, errorMessage: (error: Error) => error.message }))
vi.mock('@renderer/state/appStore', () => ({
  useApp: { getState: () => ({ workspaces: [], settings: { graph: { pageSize: 100 } } }) },
}))

const { createRepoStore } = await import('@renderer/state/repoStore')
const { addTagToChat, explainBranchChanges, explainCommit, explainPendingChanges, explainTagChanges } = await import('@renderer/state/actions/chatContext')

afterEach(() => {
  vi.unstubAllGlobals()
})

const sha = (digit: string) => digit.repeat(40)

function makeBranch(name: string, options: { isLocal?: boolean; isCurrent?: boolean; sha?: string } = {}): Branch {
  const isLocal = options.isLocal ?? true
  return {
    name,
    shortName: name.replace(/^origin\//, ''),
    sha: options.sha ?? sha('1'),
    isLocal,
    isRemote: !isLocal,
    isCurrent: options.isCurrent ?? false,
    ahead: 0,
    behind: 0,
    gone: false,
  }
}

function makeCommit(commitSha: string, summary: string): Commit {
  return {
    sha: commitSha,
    parents: [],
    author: { name: 'Dev', email: 'dev@example.com' },
    committer: { name: 'Dev', email: 'dev@example.com' },
    authorDate: 0,
    commitDate: 0,
    summary,
    message: summary,
    body: '',
  }
}

function makeStatus(head: RepoState['status'] extends infer S ? (S extends { head: infer H } ? H : never) : never) {
  return {
    head,
    files: [],
    clean: false,
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 0,
    conflictCount: 0,
  }
}

function makeMockStore(overrides: Partial<RepoState> = {}) {
  const startAgentChat = vi.fn()
  const addChatContext = vi.fn()
  const state = {
    path: '/repo',
    info: { name: 'repo', isLinkedWorktree: false },
    status: makeStatus({ type: 'branch', name: 'main', sha: sha('1') }),
    branches: [],
    commits: [],
    graphResults: null,
    worktrees: [],
    startAgentChat,
    addChatContext,
    ...overrides,
  } as unknown as RepoState
  return {
    store: { getState: () => state } as StoreApi<RepoState>,
    startAgentChat,
    addChatContext,
  }
}

describe('explain chat actions', () => {
  it('explainCommit starts a new auto-sent agent chat with commit context and summary lookup', () => {
    const commitSha = sha('a')
    const { store, startAgentChat } = makeMockStore({
      commits: [makeCommit(commitSha, 'feat: add explain button')],
    })

    explainCommit(store, commitSha)

    expect(startAgentChat).toHaveBeenCalledTimes(1)
    expect(startAgentChat).toHaveBeenCalledWith({
      text: expect.stringContaining(`commit \`${commitSha.slice(0, 7)}\` ("feat: add explain button")`),
      context: [{ kind: 'commit', sha: commitSha, summary: 'feat: add explain button' }],
      autoSend: true,
      promptFeature: 'explainChanges',
    })
  })

  it('explainCommit omits summary when neither argument nor loaded commits provide one', () => {
    const commitSha = sha('b')
    const { store, startAgentChat } = makeMockStore()

    explainCommit(store, commitSha)

    expect(startAgentChat).toHaveBeenCalledWith({
      text: expect.stringContaining(`commit \`${commitSha.slice(0, 7)}\``),
      context: [{ kind: 'commit', sha: commitSha }],
      autoSend: true,
      promptFeature: 'explainChanges',
    })
  })

  it('explainBranchChanges includes inferred base branch when available and supports remote branches', () => {
    const main = makeBranch('main', { isCurrent: true, sha: sha('1') })
    const feature = makeBranch('feat/ui', { sha: sha('2') })
    const remoteTopic = makeBranch('origin/topic', { isLocal: false, sha: sha('3') })

    const { store, startAgentChat } = makeMockStore({
      branches: [main, feature, remoteTopic],
    })

    explainBranchChanges(store, feature)
    expect(startAgentChat).toHaveBeenLastCalledWith({
      text: expect.stringContaining('compared to `main`'),
      context: [{ kind: 'branch', name: 'feat/ui', sha: sha('2') }],
      autoSend: true,
      promptFeature: 'explainChanges',
    })

    explainBranchChanges(store, remoteTopic)
    expect(startAgentChat).toHaveBeenLastCalledWith({
      text: expect.stringContaining('`origin/topic` compared to `main`'),
      context: [{ kind: 'branch', name: 'origin/topic', sha: sha('3'), isRemote: true }],
      autoSend: true,
      promptFeature: 'explainChanges',
    })
  })

  it('explainBranchChanges falls back to recent changes when no base branch exists', () => {
    const main = makeBranch('main', { isCurrent: true, sha: sha('1') })
    const { store, startAgentChat } = makeMockStore({ branches: [main] })

    explainBranchChanges(store, main)
    expect(startAgentChat).toHaveBeenCalledWith({
      text: expect.stringContaining('recent changes on branch `main`'),
      context: [{ kind: 'branch', name: 'main', sha: sha('1') }],
      autoSend: true,
      promptFeature: 'explainChanges',
    })
  })

  it('explainBranchChanges compares develop against Gitflow main branch', () => {
    const production = makeBranch('production', { sha: sha('1') })
    const develop = makeBranch('develop', { isCurrent: true, sha: sha('2') })
    const { store, startAgentChat } = makeMockStore({
      branches: [production, develop],
      gitflow: { main: 'production', develop: 'develop', feature: 'feature/', release: 'release/', hotfix: 'hotfix/', versionTag: 'v' },
    })

    explainBranchChanges(store, develop)
    expect(startAgentChat).toHaveBeenCalledWith({
      text: expect.stringContaining('`develop` compared to `production`'),
      context: [{ kind: 'branch', name: 'develop', sha: sha('2') }],
      autoSend: true,
      promptFeature: 'explainChanges',
    })
  })

  it('explainPendingChanges attaches the active worktree context for branch, detached HEAD, and linked worktree', () => {
    const branchRun = makeMockStore({
      path: '/repo',
      status: makeStatus({ type: 'branch', name: 'feat/chat', sha: sha('4') }),
      worktrees: [{ path: '/repo', name: 'repo', branch: 'feat/chat', sha: sha('4'), isMain: true, isBare: false, locked: false, prunable: false } satisfies Worktree],
    })
    explainPendingChanges(branchRun.store)
    expect(branchRun.startAgentChat).toHaveBeenCalledWith({
      text: expect.stringContaining('pending uncommitted changes on `feat/chat`'),
      context: [{ kind: 'worktree', path: '/repo', name: 'repo', branch: 'feat/chat', sha: sha('4'), isMain: true }],
      autoSend: true,
      promptFeature: 'explainChanges',
    })

    const detachedRun = makeMockStore({
      path: '/repo/wt-detached',
      info: { path: '/repo/wt-detached', name: 'wt-detached', commonDir: '/repo/.git', isLinkedWorktree: true, mainWorktreePath: '/repo' } as RepoState['info'],
      status: makeStatus({ type: 'detached', sha: sha('5') }),
      worktrees: [],
    })
    explainPendingChanges(detachedRun.store)
    expect(detachedRun.startAgentChat).toHaveBeenCalledWith({
      text: expect.stringContaining('pending uncommitted changes in this checkout'),
      context: [{ kind: 'worktree', path: '/repo/wt-detached', name: 'wt-detached', sha: sha('5'), isMain: false }],
      autoSend: true,
      promptFeature: 'explainChanges',
    })
  })

  it('addTagToChat and explainTagChanges attach tag context with optional base branch comparison', () => {
    const main = makeBranch('main', { isCurrent: true, sha: sha('2') })
    const lightweightTag: Tag = {
      name: 'v0.9.0',
      sha: sha('1'),
      refSha: sha('1'),
      annotated: false,
    }
    const annotatedAtMain: Tag = {
      name: 'v1.0.0',
      sha: sha('2'),
      refSha: sha('9'),
      annotated: true,
      message: 'First major release',
    }

    const { store, addChatContext, startAgentChat } = makeMockStore({ branches: [main] })

    addTagToChat(store, annotatedAtMain)
    expect(addChatContext).toHaveBeenCalledWith({
      kind: 'tag',
      name: 'v1.0.0',
      sha: sha('2'),
      annotated: true,
      message: 'First major release',
    })

    explainTagChanges(store, lightweightTag)
    expect(startAgentChat).toHaveBeenLastCalledWith({
      text: expect.stringContaining('tag `v0.9.0` compared to `main`'),
      context: [{ kind: 'tag', name: 'v0.9.0', sha: sha('1') }],
      autoSend: true,
      promptFeature: 'explainChanges',
    })

    explainTagChanges(store, annotatedAtMain)
    expect(startAgentChat).toHaveBeenLastCalledWith({
      text: expect.stringContaining('changes at tag `v1.0.0`.'),
      context: [{ kind: 'tag', name: 'v1.0.0', sha: sha('2'), annotated: true, message: 'First major release' }],
      autoSend: true,
      promptFeature: 'explainChanges',
    })
  })
})

describe('repoStore startAgentChat and clearChatLaunchRequest', () => {
  it('opens a fresh draft session, preserves prior session context, deduplicates context, and clears matching nonce only', () => {
    const store = createRepoStore('/repo', () => ({ graph: { pageSize: 100 } }) as AppSettings)

    // Seed an active session with its own pinned context.
    store.getState().openChatSession('session-1')
    store.getState().addChatContext({ kind: 'file', path: 'src/old.ts' })
    store.getState().markChatContextSent(['file:src/old.ts'])

    const commitSha = sha('c')
    store.getState().startAgentChat({
      text: 'Explain commit',
      context: [
        { kind: 'commit', sha: commitSha },
        { kind: 'commit', sha: commitSha },
      ],
      autoSend: true,
    })

    const afterLaunch = store.getState()
    expect(afterLaunch.chatOpen).toBe(true)
    expect(afterLaunch.activeChatSessionId).toBeNull()
    expect(afterLaunch.chatContext).toEqual([{ kind: 'commit', sha: commitSha }])
    expect(afterLaunch.sentChatContextKeys).toEqual([])
    expect(afterLaunch.chatContextBySession['session-1']).toEqual({
      items: [{ kind: 'file', path: 'src/old.ts' }],
      sentKeys: ['file:src/old.ts'],
    })
    expect(afterLaunch.chatLaunchRequest).toMatchObject({
      text: 'Explain commit',
      context: [{ kind: 'commit', sha: commitSha }],
      autoSend: true,
    })

    const nonce = afterLaunch.chatLaunchRequest!.nonce
    store.getState().clearChatLaunchRequest(nonce + 1)
    expect(store.getState().chatLaunchRequest).not.toBeNull()

    store.getState().clearChatLaunchRequest(nonce)
    expect(store.getState().chatLaunchRequest).toBeNull()
  })

  it('tracks chatFocusRequests when toggling, opening sessions, and clearing matching requests', () => {
    const store = createRepoStore('/repo', () => ({ graph: { pageSize: 100 } }) as AppSettings)

    expect(store.getState().chatOpen).toBe(false)
    expect(store.getState().chatFocusRequests).toBe(0)

    store.getState().toggleChat()
    expect(store.getState().chatOpen).toBe(true)
    expect(store.getState().chatFocusRequests).toBe(1)

    // toggleChat(true) while already open increments chatFocusRequests again.
    store.getState().toggleChat(true)
    expect(store.getState().chatOpen).toBe(true)
    expect(store.getState().chatFocusRequests).toBe(2)

    // clearChatFocusRequest only clears when the request matches or is omitted.
    store.getState().clearChatFocusRequest(1)
    expect(store.getState().chatFocusRequests).toBe(2)
    store.getState().clearChatFocusRequest(2)
    expect(store.getState().chatFocusRequests).toBe(0)

    // openChatSession increments for both a new session and the already-active session.
    store.getState().openChatSession('session-1')
    expect(store.getState().chatOpen).toBe(true)
    expect(store.getState().activeChatSessionId).toBe('session-1')
    expect(store.getState().chatFocusRequests).toBe(1)

    store.getState().clearChatFocusRequest()
    expect(store.getState().chatFocusRequests).toBe(0)

    store.getState().openChatSession('session-1')
    expect(store.getState().chatOpen).toBe(true)
    expect(store.getState().chatFocusRequests).toBe(1)

    // Closing resets any pending focus request.
    store.getState().toggleChat(false)
    expect(store.getState().chatOpen).toBe(false)
    expect(store.getState().chatFocusRequests).toBe(0)
  })
})
