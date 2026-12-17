import type { StoreApi } from 'zustand'
import { describe, expect, it, vi } from 'vitest'
import type { Issue } from '@shared/types'
import { gitContextKey } from '@shared/agentChat'
import { DEFAULT_SETTINGS } from '@shared/settings'
import type { RepoState } from '@renderer/state/repoStore'
import type { MenuItem } from '@renderer/state/uiStore'

vi.mock('@renderer/api/client', () => ({ api: {}, errorMessage: (error: Error) => error.message, useAppEvent: vi.fn() }))
vi.mock('@renderer/state/appStore', () => ({ useApp: { getState: () => ({ workspaces: [], settings: { issuesScope: 'all' } }) } }))
vi.mock('@renderer/state/actions/agents', () => ({
  assignIssueToAgent: vi.fn(),
  triageIssueWithAgent: vi.fn(),
}))
vi.mock('@renderer/state/actions/github', () => ({
  createBranchForIssue: vi.fn(),
  openOnGitHub: vi.fn(),
}))

const { addIssueToChat } = await import('@renderer/state/actions/chatContext')
const { buildIssueContextMenu } = await import('@renderer/panels/IssuesSection')
const { createRepoStore } = await import('@renderer/state/repoStore')

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    number: 44,
    title: 'Commit and Merge is unusable after conflict resolution',
    state: 'open',
    stateReason: null,
    author: 'linus',
    authorAvatarUrl: '',
    url: 'https://github.com/octocat/demo/issues/44',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_100_000,
    labels: ['bug', '  '],
    assignees: ['ada', ''],
    ...overrides,
  }
}

function makeMockStore() {
  const addChatContext = vi.fn()
  const state = { path: '/repo', addChatContext } as unknown as RepoState
  return {
    store: { getState: () => state } as StoreApi<RepoState>,
    addChatContext,
  }
}

function actionLabels(items: readonly MenuItem[]): string[] {
  const labels: string[] = []
  for (const item of items) {
    if (item.type !== 'separator' && item.type !== 'label' && item.label) labels.push(item.label)
  }
  return labels
}

describe('GitHub issue Add to chat context menu and action', () => {
  it('attaches a normalized AgentIssueContext via addIssueToChat', () => {
    const { store, addChatContext } = makeMockStore()
    addIssueToChat(store, { issue: makeIssue(), repoSlug: ' octocat/demo ' })

    expect(addChatContext).toHaveBeenCalledTimes(1)
    expect(addChatContext).toHaveBeenCalledWith({
      kind: 'issue',
      number: 44,
      title: 'Commit and Merge is unusable after conflict resolution',
      repoSlug: 'octocat/demo',
      state: 'open',
      author: 'linus',
      labels: ['bug'],
      assignees: ['ada'],
      url: 'https://github.com/octocat/demo/issues/44',
    })

    addIssueToChat(store, {
      issue: makeIssue({ number: 12, state: 'closed', stateReason: 'not planned', labels: [], assignees: [] }),
    })
    expect(addChatContext).toHaveBeenLastCalledWith({
      kind: 'issue',
      number: 12,
      title: 'Commit and Merge is unusable after conflict resolution',
      state: 'closed',
      stateReason: 'not planned',
      author: 'linus',
      url: 'https://github.com/octocat/demo/issues/44',
    })
  })

  it('places Add to chat directly under Assign to agent for GitHub issues and wires onSelect', () => {
    const { store, addChatContext } = makeMockStore()
    const issue = makeIssue()
    const items = buildIssueContextMenu(store, { issue, provider: 'github', slug: 'octocat/demo' })
    const labels = actionLabels(items)

    const triageIdx = labels.indexOf('Triage with agent…')
    const assignIdx = labels.indexOf('Assign to agent…')
    const addToChatIdx = labels.indexOf('Add to chat')
    expect(triageIdx).toBe(0)
    expect(assignIdx).toBe(triageIdx + 1)
    expect(addToChatIdx).toBe(assignIdx + 1)
    expect(labels).toContain('Create a branch for this issue')
    expect(labels).toContain('Open in browser')
    expect(labels).toContain('Copy link')

    const addItem = items.find((item) => 'label' in item && item.label === 'Add to chat')
    expect(addItem && 'onSelect' in addItem ? addItem.onSelect : undefined).toBeTypeOf('function')
    if (addItem && 'onSelect' in addItem) addItem.onSelect?.()

    expect(addChatContext).toHaveBeenCalledTimes(1)
    expect(addChatContext).toHaveBeenCalledWith(expect.objectContaining({ kind: 'issue', number: 44, repoSlug: 'octocat/demo' }))
  })

  it.each(['gitlab', 'azure', 'bitbucket', null] as const)('omits Add to chat for %s issue items', (provider) => {
    const { store } = makeMockStore()
    const items = buildIssueContextMenu(store, { issue: makeIssue(), provider, slug: 'group/project' })
    expect(actionLabels(items)).not.toContain('Add to chat')
  })

  it('opens chat, deduplicates repeated issues, and supports removing individual issue chips in RepoStore', () => {
    const store = createRepoStore('/repo', () => DEFAULT_SETTINGS)
    expect(store.getState().chatOpen).toBe(false)

    addIssueToChat(store, { issue: makeIssue({ number: 44, title: 'First issue' }), repoSlug: 'Octocat/Demo' })
    expect(store.getState().chatOpen).toBe(true)
    expect(store.getState().chatContext).toHaveLength(1)

    // Same issue with different repoSlug casing deduplicates.
    addIssueToChat(store, { issue: makeIssue({ number: 44, title: 'First issue' }), repoSlug: 'octocat/demo' })
    expect(store.getState().chatContext).toHaveLength(1)

    // Distinct issue attaches alongside the first.
    addIssueToChat(store, { issue: makeIssue({ number: 32, title: 'Second issue' }), repoSlug: 'octocat/demo' })
    expect(store.getState().chatContext).toHaveLength(2)

    const key44 = gitContextKey(store.getState().chatContext[0]!)
    store.getState().removeChatContext(key44)
    expect(store.getState().chatContext).toEqual([expect.objectContaining({ kind: 'issue', number: 32 })])
  })
})
