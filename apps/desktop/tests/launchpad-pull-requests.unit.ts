import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PullRequest } from '@shared/types'
import {
  classifyMyPullRequest,
  diffSizeOf,
  filterMyPullRequests,
  groupMyPullRequests,
  isUnassignedPullRequest,
  loadPinnedPullRequests,
  primaryActionFor,
  repoNameOf,
  sanitizedLabelColor,
  savePinnedPullRequests,
  togglePinnedPullRequest,
} from '@renderer/util/launchpadPullRequests'

afterEach(() => {
  vi.unstubAllGlobals()
})

function makePr(overrides: Partial<PullRequest> = {}): PullRequest {
  const number = overrides.number ?? 1
  return {
    number,
    title: `PR #${number}`,
    body: '',
    state: 'open',
    draft: false,
    author: 'ada',
    authorAvatarUrl: '',
    head: { label: `feat-${number}`, ref: `feat-${number}`, sha: '1'.repeat(40), repo: 'octocat/demo' },
    base: { label: 'main', ref: 'main', sha: '', repo: 'octocat/demo' },
    url: `https://github.com/octocat/demo/pull/${number}`,
    createdAt: 1_000,
    updatedAt: 2_000,
    isAuthor: true,
    isReviewer: false,
    reviewDecision: '',
    mergeable: 'MERGEABLE',
    checks: 'SUCCESS',
    additions: 12,
    deletions: 4,
    changedFiles: 2,
    hasReviewers: true,
    collaborators: [{ login: 'linus', avatarUrl: '' }],
    ...overrides,
  }
}

describe('launchpadPullRequests', () => {
  it('detects unassigned pull requests when no reviewers or review decision exist', () => {
    expect(isUnassignedPullRequest(makePr({ hasReviewers: false, collaborators: [] }))).toBe(true)
    expect(isUnassignedPullRequest(makePr({ hasReviewers: undefined, collaborators: [] }))).toBe(true)
    expect(isUnassignedPullRequest(makePr({ hasReviewers: true, collaborators: [] }))).toBe(false)
    expect(isUnassignedPullRequest(makePr({ hasReviewers: false, draft: true }))).toBe(false)
    expect(isUnassignedPullRequest(makePr({ hasReviewers: false, reviewDecision: 'APPROVED' }))).toBe(false)
    expect(isUnassignedPullRequest(makePr({ hasReviewers: false, reviewDecision: 'CHANGES_REQUESTED' }))).toBe(false)
  })

  it('classifies pull requests into status buckets in priority order', () => {
    expect(classifyMyPullRequest(makePr({ draft: true, checks: 'FAILURE', reviewDecision: 'APPROVED' }))).toBe('draft')
    expect(classifyMyPullRequest(makePr({ reviewDecision: 'APPROVED', checks: 'SUCCESS', mergeable: 'MERGEABLE' }))).toBe('ready')
    expect(classifyMyPullRequest(makePr({ reviewDecision: 'APPROVED', checks: 'PENDING' }))).toBe('waitingForReview')
    expect(classifyMyPullRequest(makePr({ reviewDecision: 'CHANGES_REQUESTED', checks: 'FAILURE' }))).toBe('changesRequested')
    expect(classifyMyPullRequest(makePr({ checks: 'FAILURE', hasReviewers: false, mergeable: 'CONFLICTING' }))).toBe('ciFailing')
    expect(classifyMyPullRequest(makePr({ hasReviewers: false, collaborators: [], mergeable: 'CONFLICTING' }))).toBe('unassigned')
    expect(classifyMyPullRequest(makePr({ mergeable: 'CONFLICTING', hasReviewers: true }))).toBe('conflicts')
    expect(classifyMyPullRequest(makePr({ reviewDecision: 'REVIEW_REQUIRED', checks: 'SUCCESS', hasReviewers: true }))).toBe('waitingForReview')
  })

  it('groups pull requests with PINNED first while keeping pinned PRs in their status section, and hides empty groups', () => {
    const ready = makePr({ number: 1745, title: 'Add custom CSS', reviewDecision: 'APPROVED', updatedAt: 500 })
    const ready2 = makePr({ number: 1753, title: 'Unhide download', reviewDecision: 'APPROVED', updatedAt: 400 })
    const unassigned = makePr({ number: 8198, title: 'Clean up other code', hasReviewers: false, collaborators: [], mergeable: 'CONFLICTING', updatedAt: 300 })
    const ciFailing = makePr({ number: 8228, title: 'Clean up old code', checks: 'FAILURE', updatedAt: 200 })

    const groups = groupMyPullRequests(
      [ciFailing, unassigned, ready2, ready],
      [ready.url, ciFailing.url],
      { column: 'updated', direction: 'desc' },
    )

    expect(groups.map((g) => [g.id, g.label, g.items.map((item) => item.number)])).toEqual([
      ['pinned', 'PINNED', [1745, 8228]],
      ['ready', 'READY TO MERGE', [1745, 1753]],
      ['unassigned', 'UNASSIGNED', [8198]],
      ['ciFailing', 'CI FAILING', [8228]],
    ])
  })

  it('sorts by updated time or item title ascending and descending', () => {
    const a = makePr({ number: 10, title: 'Alpha fix', updatedAt: 100, reviewDecision: 'APPROVED' })
    const b = makePr({ number: 20, title: 'Beta fix', updatedAt: 300, reviewDecision: 'APPROVED' })
    const c = makePr({ number: 5, title: 'Beta fix', updatedAt: 300, reviewDecision: 'APPROVED' })

    const byItemAsc = groupMyPullRequests([b, a, c], [], { column: 'item', direction: 'asc' })
    expect(byItemAsc[0].items.map((item) => item.number)).toEqual([10, 5, 20])

    const byUpdatedAsc = groupMyPullRequests([b, a], [], { column: 'updated', direction: 'asc' })
    expect(byUpdatedAsc[0].items.map((item) => item.number)).toEqual([10, 20])
  })

  it('filters by title, number, repo slug, branch, label, milestone, and repo dropdown', () => {
    const pr1 = makePr({
      number: 1745,
      title: 'Add custom CSS',
      base: { label: 'main', ref: 'main', sha: '', repo: 'acme/theme' },
      head: { label: 'feat/css', ref: 'feat/css', sha: '', repo: 'acme/theme' },
      labels: ['good first issue', 'css'],
      milestone: 'Milestone 0',
    })
    const pr2 = makePr({
      number: 8228,
      title: 'Clean up old code',
      base: { label: 'main', ref: 'main', sha: '', repo: 'acme/core' },
      head: { label: 'clean-up-old', ref: 'clean-up-old', sha: '', repo: 'acme/core' },
      labels: ['dependencies'],
    })

    expect(filterMyPullRequests([pr1, pr2], '#1745', '').map((p) => p.number)).toEqual([1745])
    expect(filterMyPullRequests([pr1, pr2], 'milestone 0', '').map((p) => p.number)).toEqual([1745])
    expect(filterMyPullRequests([pr1, pr2], 'dependencies', '').map((p) => p.number)).toEqual([8228])
    expect(filterMyPullRequests([pr1, pr2], 'feat/css', '').map((p) => p.number)).toEqual([1745])
    expect(filterMyPullRequests([pr1, pr2], '', 'acme/core').map((p) => p.number)).toEqual([8228])
  })

  it('chooses the expected primary action for each PR state', () => {
    expect(primaryActionFor(makePr({ checks: 'FAILURE', mergeable: 'CONFLICTING' }), true)).toEqual({ kind: 'ci-errors', label: 'View CI Errors' })
    expect(primaryActionFor(makePr({ checks: 'SUCCESS', mergeable: 'CONFLICTING' }), true)).toEqual({ kind: 'conflict', label: 'View Conflict' })
    expect(primaryActionFor(makePr({ reviewDecision: 'CHANGES_REQUESTED' }), true)).toEqual({ kind: 'review', label: 'View Review' })
    expect(primaryActionFor(makePr({ reviewDecision: 'APPROVED', checks: 'SUCCESS' }), true)).toEqual({ kind: 'merge', label: 'Merge' })
    expect(primaryActionFor(makePr({ reviewDecision: 'APPROVED', checks: 'SUCCESS' }), false)).toEqual({ kind: 'merge', label: 'Merge' })
    expect(primaryActionFor(makePr({ draft: true, reviewDecision: 'APPROVED' }), true)).toEqual({ kind: 'open', label: 'Open PR' })
    expect(primaryActionFor(makePr({ reviewDecision: 'REVIEW_REQUIRED' }), true)).toEqual({ kind: 'open', label: 'Open PR' })
  })

  it('computes diff size squares, repo short names, and label hex colors', () => {
    expect(diffSizeOf(3, 0)).toEqual({ squares: 1, tone: 'xs' })
    expect(diffSizeOf(30, 10)).toEqual({ squares: 2, tone: 'sm' })
    expect(diffSizeOf(102, 0)).toEqual({ squares: 3, tone: 'md' })
    expect(diffSizeOf(201, 58)).toEqual({ squares: 4, tone: 'lg' })
    expect(diffSizeOf(500, 100)).toEqual({ squares: 5, tone: 'xl' })

    expect(repoNameOf('octocat/demo')).toBe('demo')
    expect(repoNameOf('ghe.example.com/acme/widget/')).toBe('widget')
    expect(repoNameOf('solo')).toBe('solo')

    expect(sanitizedLabelColor('#1F883D')).toBe('1f883d')
    expect(sanitizedLabelColor('abcdef')).toBe('abcdef')
    expect(sanitizedLabelColor('red')).toBeNull()
    expect(sanitizedLabelColor('12345')).toBeNull()
    expect(sanitizedLabelColor(undefined)).toBeNull()
  })

  it('toggles, saves, and loads pinned pull requests gracefully', () => {
    const store = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v)
      },
      removeItem: (k: string) => {
        store.delete(k)
      },
    })

    expect(loadPinnedPullRequests()).toEqual([])
    const one = togglePinnedPullRequest([], 'https://github.com/octocat/demo/pull/1')
    expect(one).toEqual(['https://github.com/octocat/demo/pull/1'])
    savePinnedPullRequests(one)
    expect(loadPinnedPullRequests()).toEqual(one)

    const none = togglePinnedPullRequest(one, 'https://github.com/octocat/demo/pull/1')
    expect(none).toEqual([])
    savePinnedPullRequests(none)
    expect(loadPinnedPullRequests()).toEqual([])

    store.set('opengit.launchpad-pinned-prs', '{bad-json')
    expect(loadPinnedPullRequests()).toEqual([])
  })
})
