import { describe, expect, it } from 'vitest'
import type { DiffLine, FileDiff } from '@opengit/core'
import type { Issue } from '../src/shared/types'
import { highlightLines, languageForPath, setHighlightTheme } from '../src/renderer/src/components/diff/highlight'
import { relativeTime } from '../src/renderer/src/util/format'
import { fuzzyMatch, fuzzyScore } from '../src/renderer/src/util/fuzzy'
import { joinPath, pathKey, repositoryName, samePath } from '../src/renderer/src/util/paths'
import { refNameError, spacesToDashes } from '../src/renderer/src/util/refs'
import { cloneUrlOf, filterRepositories } from '../src/renderer/src/util/repositories'
import {
  PR_REFRESH_ACTIVE_MS,
  PR_REFRESH_CLOSED_MS,
  PR_REFRESH_FOCUS_STALE_MS,
  PR_REFRESH_IDLE_MS,
  PR_REFRESH_MAX_BACKOFF_MS,
  branchPullRequests,
  listOf,
  pullRequestRefreshInterval,
  pullRequestStatusLabel,
  pullRequestSummaryChanged,
  pullRequestTip,
  pullRequestTone,
  pullRequestsByBranch,
  reviewerStates,
  shouldFetchMergedProposals,
  shouldRefreshOnFocus,
} from '../src/renderer/src/util/pullRequests'
import { shortcutLabel } from '../src/renderer/src/ui/Misc'
import { sameDiff } from '../src/renderer/src/util/diff'
import { fileTextOf, lineEndingOf, newPathError } from '../src/renderer/src/util/fileText'
import { orderCommitShas } from '../src/renderer/src/util/commits'
import { initialValues } from '../src/renderer/src/ui/dialogs'
import { changesPatchFileName } from '../src/renderer/src/util/patchFileName'
import { computeAutoGrowHeight } from '../src/renderer/src/util/textarea'
import {
  ISSUE_REFRESH_CLOSED_MS,
  ISSUE_REFRESH_MAX_BACKOFF_MS,
  ISSUE_REFRESH_OPEN_MS,
  issueProviderHeading,
  issueRefreshInterval,
  issueSummaryChanged,
  labelBadgeStyle,
  matchingIssueBranches,
  mergeObservedIssue,
  sameStringSet,
  stableSnapshot,
} from '../src/renderer/src/util/issues'
import {
  extractCodeBlockText,
  findCodeChild,
  hastClassName,
  isFencedCodeBlock,
  type HastNode,
} from '../src/renderer/src/util/markdownCode'
import { createElement, type ComponentProps } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import {
  isSafeImageSrc,
  parseHtmlImgTag,
  remarkHtmlImages,
  splitHtmlImages,
  type MdastNode,
} from '../src/renderer/src/util/markdownImages'
import {
  DEFAULT_CONFLICT_PREVENTION_REPO,
  DEFAULT_LEFT_PANEL_SETTINGS,
  DEFAULT_PREVIEW_FEATURES,
  DEFAULT_SETTINGS,
  PREVIEW_FEATURES,
  ZOOM_BASE_FACTOR,
  ZOOM_LEVELS,
  addConflictExclusionPattern,
  conflictPreventionFor,
  mergeSettings,
  normalizeConflictPrevention,
  normalizeLeftPanelSettings,
  normalizePreviewFeatures,
  parseBaseBranchPatternsText,
  resolvePullRequestMergeMethod,
  stepZoom,
  validIssuesScope,
  validPullRequestMergeMethod,
  validZoom,
  zoomToFactor,
} from '../src/shared/settings'
import { parseOpenTabs, snapshotOpenTabs } from '../src/shared/openTabs'

describe('relativeTime', () => {
  const now = Date.parse('2026-11-26T12:00:00Z')
  const minutesAgo = (minutes: number) => now - minutes * 60_000

  it('uses the right unit at each boundary', () => {
    expect(relativeTime(minutesAgo(0), now)).toBe('just now')
    expect(relativeTime(minutesAgo(1), now)).toBe('1 minute ago')
    expect(relativeTime(minutesAgo(5), now)).toBe('5 minutes ago')
    expect(relativeTime(minutesAgo(90), now)).toBe('2 hours ago') // 1.5 rounds to 2
    expect(relativeTime(minutesAgo(60 * 24), now)).toBe('yesterday')
    expect(relativeTime(minutesAgo(60 * 24 * 3), now)).toBe('3 days ago')
    expect(relativeTime(minutesAgo(60 * 24 * 45), now)).toBe('2 months ago') // 1.5 rounds to 2
    expect(relativeTime(minutesAgo(60 * 24 * 400), now)).toBe('1 year ago')
  })

  it('never reports the future', () => {
    expect(relativeTime(now + 60_000, now)).toBe('just now')
  })
})

describe('fuzzyMatch', () => {
  it('finds a subsequence and reports where', () => {
    expect(fuzzyMatch('fb', 'feature/branch')).toEqual([0, 8])
    expect(fuzzyMatch('MAIN', 'main')).toEqual([0, 1, 2, 3])
    expect(fuzzyMatch('', 'anything')).toEqual([])
  })

  it('rejects text that lacks the characters in order', () => {
    expect(fuzzyMatch('nf', 'feature/branch')).toBeNull()
    expect(fuzzyMatch('xyz', 'main')).toBeNull()
  })

  it('scores word starts and runs of characters higher', () => {
    const exact = fuzzyMatch('main', 'main')!
    const scattered = fuzzyMatch('mn', 'my-application-name')!
    const run = fuzzyMatch('my', 'my-application-name')!
    expect(fuzzyScore('main', exact)).toBeGreaterThan(fuzzyScore('maintain', fuzzyMatch('main', 'maintain')!))
    expect(fuzzyScore('my-application-name', run)).toBeGreaterThan(fuzzyScore('my-application-name', scattered))
  })
})

describe('paths', () => {
  it('joins with the separator the parent uses', () => {
    expect(joinPath('/home/me', 'repo')).toBe('/home/me/repo')
    expect(joinPath('/home/me/', '/repo')).toBe('/home/me/repo')
    expect(joinPath('C:\\Users\\me', 'repo')).toBe('C:\\Users\\me\\repo')
    expect(joinPath('', 'repo')).toBe('/repo')
  })

  it('names a clone after the repository', () => {
    expect(repositoryName('https://github.com/user/repo.git')).toBe('repo')
    expect(repositoryName('git@github.com:user/repo.git')).toBe('repo')
    expect(repositoryName('https://github.com/user/repo')).toBe('repo')
    expect(repositoryName('https://host/user/repo.git?tab=readme#top')).toBe('repo')
    expect(repositoryName('')).toBe('repository')
  })

  it('compares paths ignoring trailing slashes and separator style', () => {
    expect(samePath('/home/me/repo', '/home/me/repo/')).toBe(true)
    expect(samePath('C:\\Users\\me\\repo\\', 'C:/Users/me/repo')).toBe(true)
    expect(samePath('/', '///')).toBe(true)
    expect(samePath('/home/me/repo', '/home/me/other')).toBe(false)
  })

  it('normalizes paths into canonical keys', () => {
    expect(pathKey('/home/me/repo/')).toBe('/home/me/repo')
    expect(pathKey('C:\\Users\\me\\repo\\\\')).toBe('C:/Users/me/repo')
    expect(pathKey('///')).toBe('/')
  })
})

describe('refNameError', () => {
  it('accepts ordinary names', () => {
    expect(refNameError('main')).toBeUndefined()
    expect(refNameError('feature/my-branch_v2.1')).toBeUndefined()
    expect(refNameError('v1.0.0')).toBeUndefined()
  })

  it('explains what is wrong with bad names', () => {
    expect(refNameError('')).toMatch(/Enter a name/)
    expect(refNameError('with space')).toMatch(/space/)
    expect(refNameError('-dash')).toMatch(/dash/)
    expect(refNameError('a..b')).toMatch(/\.\./)
    expect(refNameError('a//b')).toMatch(/\/\//)
    expect(refNameError('ends/')).toMatch(/end with/)
    expect(refNameError('ends.lock')).toMatch(/lock/)
    expect(refNameError('at@{1}')).toMatch(/@\{/)
    expect(refNameError('tilde~')).toMatch(/~/)
    expect(refNameError('colon:x')).toMatch(/:/)
  })
})

describe('spacesToDashes', () => {
  it('turns the spaces a name cannot hold into dashes', () => {
    expect(spacesToDashes('feature/my branch')).toBe('feature/my-branch')
    expect(spacesToDashes('two  spaces')).toBe('two--spaces')
    expect(spacesToDashes('main')).toBe('main')
  })
})

describe('shortcutLabel', () => {
  it('uses mac symbols on darwin and words elsewhere', () => {
    expect(shortcutLabel('Mod+Shift+P', 'darwin')).toBe('⌘⇧P')
    expect(shortcutLabel('Mod+Enter', 'darwin')).toBe('⌘Enter')
    expect(shortcutLabel('Mod+Shift+P', 'win32')).toBe('Ctrl+Shift+P')
    expect(shortcutLabel('Alt+z', 'linux')).toBe('Alt+z')
  })
})

describe('highlighting', () => {
  it('maps the usual file extensions to languages', () => {
    expect(languageForPath('src/app.tsx')).toBe('tsx')
    expect(languageForPath('scripts/build.mjs')).toBe('javascript')
    expect(languageForPath('Dockerfile')).toBe('dockerfile')
    expect(languageForPath('dir/Makefile')).toBe('make')
    expect(languageForPath('notes.txt')).toBeNull()
    expect(languageForPath('image.png')).toBeNull()
  })

  it('tokens are relative to their own line and tile it exactly', async () => {
    await setHighlightTheme('dark')
    const code = ['const answer = 42', '', "const greet = (name: string) => `Hi ${name}`", 'export default greet']
    const lines = highlightLines(code, 'typescript')

    expect(lines).toHaveLength(code.length)
    lines.forEach((tokens, index) => {
      const line = code[index]
      if (line === '') return
      // Every line has more than one coloured run, with offsets starting at zero.
      expect(tokens.length).toBeGreaterThan(1)
      expect(tokens[0].offset).toBe(0)
      let end = 0
      for (const token of tokens) {
        expect(token.length).toBeGreaterThan(0)
        expect(token.offset).toBe(end)
        expect(token.color).toMatch(/^#[0-9a-f]{6}$/i)
        end = token.offset + token.length
      }
      expect(end).toBe(line.length)
    })
  })
})

describe('fileTextOf', () => {
  it('keeps the line endings the file was read with', () => {
    expect(fileTextOf({ text: 'a\nb\n', base: 'a\r\nb\r\n', encoding: 'utf-8', readAs: 'utf-8' })).toBe('a\r\nb\r\n')
    expect(fileTextOf({ text: 'a\nb\n', base: 'a\nb\n', encoding: 'utf-8', readAs: 'utf-8' })).toBe('a\nb\n')
    // Mostly CRLF wins over a line that ends otherwise.
    expect(lineEndingOf('a\r\nb\r\nc\r\nd\n')).toBe('\r\n')
    expect(lineEndingOf('a\nb\nc\r\n')).toBe('\n')
    // A new file has no endings of its own yet.
    expect(lineEndingOf('')).toBe('\n')
  })

  it('leaves the byte-order mark to the writer, which adds it for the encodings written with one', () => {
    expect(fileTextOf({ text: 'a\n', base: 'a\n', encoding: 'utf-8-bom', readAs: 'utf-8-bom' })).toBe('a\n')
    expect(fileTextOf({ text: 'a\n', base: 'a\n', encoding: 'utf-16le', readAs: 'utf-16le' })).toBe('a\n')
  })

  it("writes a pasted CRLF in the file's own endings", () => {
    expect(fileTextOf({ text: 'a\r\nb\n', base: 'a\nb\n', encoding: 'utf-8', readAs: 'utf-8' })).toBe('a\nb\n')
    // A lone CR is no line ending in a file written today.
    expect(fileTextOf({ text: 'a\rb\n', base: 'a\nb\n', encoding: 'utf-8', readAs: 'utf-8' })).toBe('a\nb\n')
  })
})

describe('newPathError', () => {
  it('accepts a path inside the repository and refuses the rest, saying why', () => {
    expect(newPathError('src/greeting.ts')).toBeUndefined()
    expect(newPathError('notes')).toBeUndefined()
    expect(newPathError('  ')).toBe('Enter a path.')
    for (const outside of ['/etc/passwd', '../elsewhere/file', 'src/../../x', 'a/../b', 'C:\\Windows', 'folder/']) {
      expect(newPathError(outside), outside).toBe('Enter a path inside the repository.')
    }
  })
})

describe('sameDiff', () => {
  const line = (type: 'insert' | 'delete' | 'context', text: string, at: number): DiffLine => ({
    type,
    text,
    oldLineNumber: type === 'insert' ? null : at,
    newLineNumber: type === 'delete' ? null : at,
    noNewline: false,
  })
  const reading = (): FileDiff => ({
    path: 'src/app.ts',
    oldPath: 'src/app.ts',
    status: 'modified',
    binary: false,
    oldSha: 'a1',
    newSha: 'b2',
    additions: 1,
    deletions: 1,
    isImage: false,
    truncated: false,
    hunks: [{ oldStart: 3, oldLines: 2, newStart: 3, newLines: 2, section: 'main', lines: [line('context', 'const a = 1', 3), line('delete', 'const b = 2', 4), line('insert', 'const b = 3', 4)] }],
  })

  it('reads two readings of one diff as the same, each made afresh', () => {
    expect(sameDiff(reading(), reading())).toBe(true)
  })

  it('reads another diff: anything of its lines or where they are', () => {
    const changed = reading()
    changed.hunks[0].lines[2].text = 'const b = 4'
    expect(sameDiff(reading(), changed)).toBe(false)
    const moved = reading()
    moved.hunks[0] = { ...moved.hunks[0], newStart: 5 }
    expect(sameDiff(reading(), moved)).toBe(false)
    const longer = reading()
    longer.hunks[0] = { ...longer.hunks[0], lines: [...longer.hunks[0].lines, line('context', '', 5)] }
    expect(sameDiff(reading(), longer)).toBe(false)
    const two = reading()
    two.hunks = [...two.hunks, { ...two.hunks[0], oldStart: 30, newStart: 30 }]
    expect(sameDiff(reading(), two)).toBe(false)
  })

  it('reads another diff from what is not shown in full, or is of another kind', () => {
    // Lines the cut left out may differ: not the same reading.
    expect(sameDiff({ ...reading(), truncated: true }, { ...reading(), truncated: true, newSha: 'c3' })).toBe(false)
    expect(sameDiff(reading(), { ...reading(), status: 'renamed' })).toBe(false)
    expect(sameDiff(reading(), { ...reading(), path: 'src/other.ts', oldPath: 'src/other.ts' })).toBe(false)
  })

  it('is not thrown by a reading that says nothing of a line number', () => {
    const sparse = reading()
    sparse.hunks[0].lines[0].oldLineNumber = null
    sparse.hunks[0].lines[0].newLineNumber = null
    expect(sameDiff(sparse, reading())).toBe(false)
  })
})

describe('choosing a GitHub repository to clone', () => {
  const repo = (fullName: string, description = '', sshUrl = `git@github.com:${fullName}.git`) => ({
    fullName,
    owner: fullName.split('/')[0],
    name: fullName.split('/')[1],
    description,
    private: false,
    fork: false,
    archived: false,
    pushedAt: 0,
    httpsUrl: `https://github.com/${fullName}.git`,
    sshUrl,
  })
  const repos = [repo('acme/website', 'The marketing site'), repo('acme/api'), repo('ada/notes', 'Website notes')]

  it('keeps the repositories holding every word of the search, in name or description, in their order', () => {
    expect(filterRepositories(repos, '').map((item) => item.fullName)).toEqual(['acme/website', 'acme/api', 'ada/notes'])
    expect(filterRepositories(repos, 'WEBSITE').map((item) => item.fullName)).toEqual(['acme/website', 'ada/notes'])
    expect(filterRepositories(repos, 'acme site').map((item) => item.fullName)).toEqual(['acme/website'])
    expect(filterRepositories(repos, 'nothing')).toEqual([])
  })

  it('clones over SSH when asked and the repository has an SSH address, else over HTTPS', () => {
    expect(cloneUrlOf(repos[1], 'ssh')).toBe('git@github.com:acme/api.git')
    expect(cloneUrlOf(repos[1], 'https')).toBe('https://github.com/acme/api.git')
    expect(cloneUrlOf(repo('acme/old', '', ''), 'ssh')).toBe('https://github.com/acme/old.git')
  })
})

describe('reading pull requests', () => {
  const pr = (number: number, ref: string, headRepo = 'octocat/demo') =>
    ({ number, title: `PR ${number}`, head: { label: ref, ref, sha: '', repo: headRepo }, base: { label: 'main', ref: 'main', sha: '', repo: 'octocat/demo' } }) as never

  it('reads a typed list of logins or labels', () => {
    expect(listOf(' @grace, acme/core  ada,,ada ')).toEqual(['grace', 'acme/core', 'ada'])
    expect(listOf('')).toEqual([])
  })

  it("names each branch's newest open pull request, leaving out those of forks", () => {
    const byBranch = pullRequestsByBranch([pr(1, 'feature'), pr(3, 'feature'), pr(2, 'main', 'linus/demo')])
    expect([...byBranch].map(([ref, item]) => [ref, (item as { number: number }).number])).toEqual([['feature', 3]])
  })

  it("keeps each reviewer's last decision, a later comment leaving it standing, and adds those still asked", () => {
    const review = (author: string, state: string, at: number) => ({ author, authorAvatarUrl: '', state, body: '', submittedAt: at, url: '' }) as never
    expect(
      reviewerStates({
        reviews: [review('grace', 'CHANGES_REQUESTED', 1), review('grace', 'APPROVED', 2), review('grace', 'COMMENTED', 3), review('linus', 'COMMENTED', 1), review('ada', 'PENDING', 1)],
        requestedReviewers: ['core'],
      }),
    ).toEqual([
      { who: 'grace', state: 'APPROVED' },
      { who: 'linus', state: 'COMMENTED' },
      { who: 'core', state: 'REQUESTED' },
    ])
  })

  it('merges open and merged pull requests by branch, keeping open PRs over older merged ones and newest merged among merged', () => {
    const full = (number: number, ref: string, state: 'open' | 'merged' | 'closed', headRepo = 'octocat/demo') =>
      ({
        number,
        title: `PR ${number}`,
        state,
        head: { label: ref, ref, sha: '', repo: headRepo },
        base: { label: 'main', ref: 'main', sha: '', repo: 'octocat/demo' },
      }) as never
    const byBranch = branchPullRequests(
      [full(10, 'feature', 'open')],
      [full(2, 'feature', 'merged'), full(4, 'shipped', 'merged'), full(7, 'shipped', 'merged'), full(8, 'forked', 'merged', 'linus/demo')],
    )
    expect([...byBranch].map(([ref, item]) => [ref, (item as { number: number; state: string }).number, (item as { state: string }).state])).toEqual([
      ['feature', 10, 'open'],
      ['shipped', 7, 'merged'],
    ])
  })

  it('derives tone, status label, and multi-line tooltips for open, draft, and merged pull requests', () => {
    expect(pullRequestTone({ state: 'open', draft: false })).toBe('open')
    expect(pullRequestTone({ state: 'open', draft: true })).toBe('draft')
    expect(pullRequestTone({ state: 'merged', draft: false })).toBe('merged')
    expect(pullRequestTone({ state: 'closed', draft: true })).toBe('closed')
    expect(pullRequestStatusLabel({ state: 'merged', draft: false })).toBe('Merged')

    expect(
      pullRequestTip({
        number: 1,
        title: 'Answer the question',
        state: 'open',
        draft: false,
        reviewDecision: 'APPROVED',
        checks: 'SUCCESS',
        mergeable: 'MERGEABLE',
        isReviewer: false,
      }),
    ).toBe('#1 Answer the question\nOpen · Approved · Checks pass')

    expect(
      pullRequestTip({
        number: 2,
        title: 'Rewrite everything',
        state: 'open',
        draft: true,
        reviewDecision: 'REVIEW_REQUIRED',
        checks: 'FAILURE',
        mergeable: 'CONFLICTING',
        isReviewer: true,
      }),
    ).toBe('#2 Rewrite everything\nDraft · Review requested · Checks failing · Conflicts')

    expect(
      pullRequestTip({
        number: 5,
        title: 'Long since merged',
        state: 'merged',
        draft: false,
        reviewDecision: 'APPROVED',
        checks: 'FAILURE',
        mergeable: 'CONFLICTING',
        isReviewer: true,
      }),
    ).toBe('#5 Long since merged\nMerged')
  })

  it('gates merged proposal fetching to worktrees or settled non-default remote-backed branches without an open PR', () => {
    const branch = (name: string, extra: Record<string, unknown> = {}) =>
      ({ name, shortName: name, sha: 'a', isLocal: true, isRemote: false, isCurrent: true, ahead: 0, behind: 0, gone: false, ...extra }) as never
    const remoteBranch = (shortName: string) =>
      ({ name: `origin/${shortName}`, shortName, sha: 'a', isLocal: false, isRemote: true, remote: 'origin', isCurrent: false, ahead: 0, behind: 0, gone: false }) as never
    const openMap = new Map([['feature/open', { number: 1 } as never]])

    expect(
      shouldFetchMergedProposals({
        linkedWorktreeCount: 1,
        isLinkedWorktree: false,
        currentBranch: branch('main'),
        openPullRequests: openMap,
        openSettled: false,
        branches: [],
        defaultBranchNames: ['main', 'master'],
      }),
    ).toBe(true)

    expect(
      shouldFetchMergedProposals({
        linkedWorktreeCount: 0,
        isLinkedWorktree: true,
        currentBranch: branch('main'),
        openPullRequests: openMap,
        openSettled: false,
        branches: [],
        defaultBranchNames: ['main', 'master'],
      }),
    ).toBe(true)

    expect(
      shouldFetchMergedProposals({
        linkedWorktreeCount: 0,
        isLinkedWorktree: false,
        currentBranch: branch('feature/shipped', { upstream: 'origin/feature/shipped' }),
        openPullRequests: openMap,
        openSettled: false,
        branches: [],
        defaultBranchNames: ['main', 'master'],
      }),
    ).toBe(false)

    expect(
      shouldFetchMergedProposals({
        linkedWorktreeCount: 0,
        isLinkedWorktree: false,
        currentBranch: branch('main', { upstream: 'origin/main' }),
        openPullRequests: openMap,
        openSettled: true,
        branches: [remoteBranch('main')],
        defaultBranchNames: ['main', 'master'],
      }),
    ).toBe(false)

    expect(
      shouldFetchMergedProposals({
        linkedWorktreeCount: 0,
        isLinkedWorktree: false,
        currentBranch: branch('feature/open', { upstream: 'origin/feature/open' }),
        openPullRequests: openMap,
        openSettled: true,
        branches: [remoteBranch('feature/open')],
        defaultBranchNames: ['main', 'master'],
      }),
    ).toBe(false)

    expect(
      shouldFetchMergedProposals({
        linkedWorktreeCount: 0,
        isLinkedWorktree: false,
        currentBranch: branch('feature/local-only'),
        openPullRequests: openMap,
        openSettled: true,
        branches: [],
        defaultBranchNames: ['main', 'master'],
      }),
    ).toBe(false)

    expect(
      shouldFetchMergedProposals({
        linkedWorktreeCount: 0,
        isLinkedWorktree: false,
        currentBranch: branch('feature/shipped', { gone: true }),
        openPullRequests: openMap,
        openSettled: true,
        branches: [],
        defaultBranchNames: ['main', 'master'],
      }),
    ).toBe(true)

    expect(
      shouldFetchMergedProposals({
        linkedWorktreeCount: 0,
        isLinkedWorktree: false,
        currentBranch: branch('feature/shipped'),
        openPullRequests: openMap,
        openSettled: true,
        branches: [remoteBranch('feature/shipped')],
        defaultBranchNames: ['main', 'master'],
      }),
    ).toBe(true)
  })

  it('chooses a background refresh interval from PR state, active checks, and failure backoff', () => {
    expect(pullRequestRefreshInterval(null)).toBeNull()
    expect(pullRequestRefreshInterval({ state: 'open', checks: 'PENDING', checkRuns: [], mergeable: 'MERGEABLE' })).toBe(PR_REFRESH_ACTIVE_MS)
    expect(
      pullRequestRefreshInterval({
        state: 'open',
        checks: 'SUCCESS',
        checkRuns: [{ name: 'build', status: 'pending', url: '' }],
        mergeable: 'MERGEABLE',
      }),
    ).toBe(PR_REFRESH_ACTIVE_MS)
    expect(pullRequestRefreshInterval({ state: 'open', checks: 'SUCCESS', checkRuns: [], mergeable: 'UNKNOWN' })).toBe(PR_REFRESH_ACTIVE_MS)
    expect(pullRequestRefreshInterval({ state: 'open', checks: 'SUCCESS', checkRuns: [{ name: 'build', status: 'success', url: '' }], mergeable: 'MERGEABLE' })).toBe(PR_REFRESH_IDLE_MS)
    expect(pullRequestRefreshInterval({ state: 'open', checks: 'FAILURE', checkRuns: [], mergeable: 'CONFLICTING' })).toBe(PR_REFRESH_IDLE_MS)
    expect(pullRequestRefreshInterval({ state: 'closed', checks: 'PENDING', checkRuns: [], mergeable: 'UNKNOWN' })).toBe(PR_REFRESH_CLOSED_MS)
    expect(pullRequestRefreshInterval({ state: 'merged', checks: 'PENDING', checkRuns: [], mergeable: 'UNKNOWN' })).toBe(PR_REFRESH_CLOSED_MS)

    expect(pullRequestRefreshInterval({ state: 'open', checks: 'SUCCESS', checkRuns: [], mergeable: 'MERGEABLE' }, 1)).toBe(PR_REFRESH_IDLE_MS * 2)
    expect(pullRequestRefreshInterval({ state: 'open', checks: 'SUCCESS', checkRuns: [], mergeable: 'MERGEABLE' }, 2)).toBe(PR_REFRESH_IDLE_MS * 4)
    expect(pullRequestRefreshInterval({ state: 'open', checks: 'SUCCESS', checkRuns: [], mergeable: 'MERGEABLE' }, 10)).toBe(PR_REFRESH_MAX_BACKOFF_MS)
  })

  it('refreshes on window focus only after a pull request has loaded and aged past the threshold', () => {
    expect(shouldRefreshOnFocus(0, 10_000)).toBe(false)
    expect(shouldRefreshOnFocus(1_000, 1_000 + PR_REFRESH_FOCUS_STALE_MS - 1)).toBe(false)
    expect(shouldRefreshOnFocus(1_000, 1_000 + PR_REFRESH_FOCUS_STALE_MS)).toBe(true)
  })

  it('detects when summary fields shown in lists or graphs changed', () => {
    const base = {
      state: 'open' as const,
      draft: false,
      title: 'Fix bug',
      reviewDecision: 'REVIEW_REQUIRED' as const,
      checks: 'PENDING' as const,
      mergeable: 'MERGEABLE' as const,
      head: { label: 'fix', ref: 'fix', sha: 'aaa', repo: 'octocat/demo' },
    }
    expect(pullRequestSummaryChanged(base, { ...base, head: { ...base.head } })).toBe(false)
    expect(pullRequestSummaryChanged(base, { ...base, state: 'merged' })).toBe(true)
    expect(pullRequestSummaryChanged(base, { ...base, draft: true })).toBe(true)
    expect(pullRequestSummaryChanged(base, { ...base, title: 'Fix another bug' })).toBe(true)
    expect(pullRequestSummaryChanged(base, { ...base, reviewDecision: 'APPROVED' })).toBe(true)
    expect(pullRequestSummaryChanged(base, { ...base, checks: 'SUCCESS' })).toBe(true)
    expect(pullRequestSummaryChanged(base, { ...base, mergeable: 'CONFLICTING' })).toBe(true)
    expect(pullRequestSummaryChanged(base, { ...base, head: { ...base.head, sha: 'bbb' } })).toBe(true)
  })
})

describe('zoom settings', () => {
  it('steps through the zoom levels and stops at either end', () => {
    expect(ZOOM_LEVELS.slice(0, 4)).toEqual([50, 60, 70, 80])
    expect(stepZoom(100, 1)).toBe(110)
    expect(stepZoom(150, 1)).toBe(175)
    expect(stepZoom(150, -1)).toBe(140)
    expect(stepZoom(80, -1)).toBe(70)
    expect(stepZoom(70, -1)).toBe(60)
    expect(stepZoom(60, -1)).toBe(50)
    expect(stepZoom(50, -1)).toBe(50)
    expect(stepZoom(ZOOM_LEVELS[0], -1)).toBe(ZOOM_LEVELS[0])
    expect(stepZoom(ZOOM_LEVELS[ZOOM_LEVELS.length - 1], 1)).toBe(ZOOM_LEVELS[ZOOM_LEVELS.length - 1])
  })

  it('keeps stored zooms within range and falls back to the default otherwise', () => {
    expect(validZoom(50)).toBe(50)
    expect(validZoom(60)).toBe(60)
    expect(validZoom(70)).toBe(70)
    expect(validZoom(80)).toBe(80)
    expect(validZoom(150)).toBe(150)
    expect(validZoom(300)).toBe(300)
    expect(validZoom(40)).toBe(DEFAULT_SETTINGS.zoom)
    expect(validZoom(500)).toBe(DEFAULT_SETTINGS.zoom)
    expect(validZoom(Number.NaN)).toBe(DEFAULT_SETTINGS.zoom)
    expect(validZoom('150')).toBe(DEFAULT_SETTINGS.zoom)
    expect(validZoom(undefined)).toBe(DEFAULT_SETTINGS.zoom)
  })

  it('scales zoom percentages around the 110% baseline factor', () => {
    expect(zoomToFactor(100)).toBe(ZOOM_BASE_FACTOR)
    expect(zoomToFactor(100)).toBe(1.1)
    expect(zoomToFactor(50)).toBe(0.55)
    expect(zoomToFactor(60)).toBe(0.66)
    expect(zoomToFactor(70)).toBe(0.77)
    expect(zoomToFactor(110)).toBe(1.21)
    expect(zoomToFactor(150)).toBe(1.65)
    expect(zoomToFactor(300)).toBe(3.3)
    expect(zoomToFactor(40)).toBe(1.1)
    expect(zoomToFactor(500)).toBe(1.1)
    expect(zoomToFactor(Number.NaN)).toBe(1.1)
  })
})

describe('open tabs persistence', () => {
  it('reads both the current object format and legacy string arrays', () => {
    expect(parseOpenTabs(['/repo/a', '/repo/b'])).toEqual({
      repoPaths: ['/repo/a', '/repo/b'],
      activeTab: null,
    })
    expect(
      parseOpenTabs({
        repoPaths: ['/repo/a', 42, '/repo/b'],
        activeTab: { kind: 'repo', repoPath: '/repo/a' },
      }),
    ).toEqual({
      repoPaths: ['/repo/a', '/repo/b'],
      activeTab: { kind: 'repo', repoPath: '/repo/a' },
    })
    expect(
      parseOpenTabs({
        repoPaths: ['/repo/a'],
        activeTab: { kind: 'launchpad' },
      }),
    ).toEqual({
      repoPaths: ['/repo/a'],
      activeTab: { kind: 'launchpad' },
    })
    expect(
      parseOpenTabs({
        repoPaths: ['/repo/a'],
        activeTab: { kind: 'database' },
      }),
    ).toEqual({
      repoPaths: ['/repo/a'],
      activeTab: { kind: 'database' },
    })
    expect(parseOpenTabs({ repoPaths: ['/repo/a'], activeTab: { kind: 'repo', repoPath: '' } })).toEqual({
      repoPaths: ['/repo/a'],
      activeTab: null,
    })
    expect(parseOpenTabs(null)).toBeNull()
    expect(parseOpenTabs({ activeTab: { kind: 'launchpad' } })).toBeNull()
  })

  it('remembers the selected repository or launchpad and keeps it across transient tabs', () => {
    const repoA = { id: 'repo:/repo/a', kind: 'repo' as const, repoPath: '/repo/a' }
    const repoB = { id: 'repo:/repo/b', kind: 'repo' as const, repoPath: '/repo/b' }
    const launchpad = { id: 'launchpad', kind: 'launchpad' as const }
    const database = { id: 'database', kind: 'database' as const }
    const prefs = { id: 'preferences', kind: 'preferences' as const }

    const first = snapshotOpenTabs([repoA, repoB], repoA.id, null)
    expect(first).toEqual({ repoPaths: ['/repo/a', '/repo/b'], activeTab: { kind: 'repo', repoPath: '/repo/a' } })

    // Opening Preferences keeps the previously selected repository tab.
    const onPrefs = snapshotOpenTabs([repoA, repoB, prefs], prefs.id, first.activeTab)
    expect(onPrefs).toEqual({ repoPaths: ['/repo/a', '/repo/b'], activeTab: { kind: 'repo', repoPath: '/repo/a' } })

    // Closing the previously selected repository while on Preferences clears the stale selection.
    const afterClose = snapshotOpenTabs([repoB, prefs], prefs.id, onPrefs.activeTab)
    expect(afterClose).toEqual({ repoPaths: ['/repo/b'], activeTab: null })

    // Launchpad is remembered while repository tabs are open, and cleared once none remain.
    const onLaunchpad = snapshotOpenTabs([repoA, repoB, launchpad], launchpad.id, first.activeTab)
    expect(onLaunchpad).toEqual({ repoPaths: ['/repo/a', '/repo/b'], activeTab: { kind: 'launchpad' } })
    expect(snapshotOpenTabs([launchpad], launchpad.id, onLaunchpad.activeTab)).toEqual({ repoPaths: [], activeTab: null })

    // Database tab follows the same persistence rule and clears when closed.
    const onDatabase = snapshotOpenTabs([repoA, repoB, database], database.id, first.activeTab)
    expect(onDatabase).toEqual({ repoPaths: ['/repo/a', '/repo/b'], activeTab: { kind: 'database' } })
    expect(snapshotOpenTabs([repoA, repoB, database, prefs], prefs.id, onDatabase.activeTab)).toEqual({
      repoPaths: ['/repo/a', '/repo/b'],
      activeTab: { kind: 'database' },
    })
    expect(snapshotOpenTabs([repoA, repoB, prefs], prefs.id, onDatabase.activeTab)).toEqual({
      repoPaths: ['/repo/a', '/repo/b'],
      activeTab: null,
    })
    expect(snapshotOpenTabs([database], database.id, onDatabase.activeTab)).toEqual({ repoPaths: [], activeTab: null })
  })
})

describe('orderCommitShas', () => {
  const history = [{ sha: 'ccc' }, { sha: 'bbb' }, { sha: 'aaa' }]

  it('orders selected commits to match the graph regardless of selection order', () => {
    expect(orderCommitShas(history, ['aaa', 'ccc', 'bbb'])).toEqual(['ccc', 'bbb', 'aaa'])
    expect(orderCommitShas(history, ['aaa', 'bbb'])).toEqual(['bbb', 'aaa'])
  })

  it('deduplicates and appends any shas not present in history', () => {
    expect(orderCommitShas(history, ['aaa', 'zzz', 'ccc', 'aaa', 'zzz'])).toEqual(['ccc', 'aaa', 'zzz'])
  })
})

describe('initialValues', () => {
  it('picks the first enabled option for select fields without an explicit value', () => {
    expect(
      initialValues([
        {
          name: 'remote',
          type: 'select',
          options: [
            { value: 'upstream', label: 'upstream', disabled: true },
            { value: 'origin', label: 'origin' },
          ],
        },
        {
          name: 'allDisabled',
          type: 'select',
          options: [
            { value: 'first', label: 'first', disabled: true },
            { value: 'second', label: 'second', disabled: true },
          ],
        },
        {
          name: 'empty',
          type: 'select',
          options: [],
        },
      ]),
    ).toEqual({
      remote: 'origin',
      allDisabled: 'first',
      empty: '',
    })
  })

  it('preserves explicit values including empty string and defaults checkboxes and text inputs', () => {
    expect(
      initialValues([
        {
          name: 'branch',
          type: 'select',
          value: '',
          options: [
            { value: '', label: 'Create new' },
            { value: 'main', label: 'main' },
          ],
        },
        {
          name: 'remote',
          type: 'select',
          value: 'fork',
          options: [
            { value: 'origin', label: 'origin' },
            { value: 'fork', label: 'fork' },
          ],
        },
        { name: 'setUpstream', type: 'checkbox', label: 'Set upstream' },
        { name: 'note', type: 'text' },
      ]),
    ).toEqual({
      branch: '',
      remote: 'fork',
      setUpstream: false,
      note: '',
    })
  })
})

describe('changesPatchFileName', () => {
  it('formats folder and file labels into safe patch filenames', () => {
    expect(changesPatchFileName('docs/')).toBe('docs.patch')
    expect(changesPatchFileName('sr-agent-portal-mobile/.expo')).toBe('sr-agent-portal-mobile-.expo.patch')
    expect(changesPatchFileName('my docs/notes #1.md')).toBe('my-docs-notes-1.md.patch')
    expect(changesPatchFileName('///')).toBe('changes.patch')
  })
})

describe('preview features settings', () => {
  it('defaults all preview features to off', () => {
    expect(DEFAULT_PREVIEW_FEATURES.overlappingLinesWarning).toBe(false)
    expect(DEFAULT_PREVIEW_FEATURES.oneClickUpdates).toBe(false)
    expect(DEFAULT_SETTINGS.previewFeatures).toEqual(DEFAULT_PREVIEW_FEATURES)
    expect(PREVIEW_FEATURES.length).toBeGreaterThan(0)
    for (const feature of PREVIEW_FEATURES) {
      expect(DEFAULT_PREVIEW_FEATURES[feature.key]).toBe(false)
    }
  })

  it('normalizes preview feature flags from disk safely', () => {
    expect(normalizePreviewFeatures(null)).toEqual({ overlappingLinesWarning: false, oneClickUpdates: false })
    expect(normalizePreviewFeatures(undefined)).toEqual({ overlappingLinesWarning: false, oneClickUpdates: false })
    expect(normalizePreviewFeatures([])).toEqual({ overlappingLinesWarning: false, oneClickUpdates: false })
    expect(normalizePreviewFeatures({ overlappingLinesWarning: 'true', oneClickUpdates: 'true', extra: true })).toEqual({
      overlappingLinesWarning: false,
      oneClickUpdates: false,
    })
    expect(normalizePreviewFeatures({ overlappingLinesWarning: 1, oneClickUpdates: 1 })).toEqual({
      overlappingLinesWarning: false,
      oneClickUpdates: false,
    })
    expect(normalizePreviewFeatures({ overlappingLinesWarning: true, oneClickUpdates: true, unknownFlag: true })).toEqual({
      overlappingLinesWarning: true,
      oneClickUpdates: true,
    })
  })

  it('merges preview feature updates without changing unrelated settings', () => {
    const enabled = mergeSettings(DEFAULT_SETTINGS, {
      previewFeatures: { overlappingLinesWarning: true, oneClickUpdates: true },
    })
    expect(enabled.previewFeatures.overlappingLinesWarning).toBe(true)
    expect(enabled.previewFeatures.oneClickUpdates).toBe(true)
    expect(enabled.predictTargetConflicts).toBe(DEFAULT_SETTINGS.predictTargetConflicts)

    const disabled = mergeSettings(enabled, {
      previewFeatures: { overlappingLinesWarning: false, oneClickUpdates: false },
    })
    expect(disabled.previewFeatures.overlappingLinesWarning).toBe(false)
    expect(disabled.previewFeatures.oneClickUpdates).toBe(false)
  })
})

describe('leftPanel settings helpers', () => {
  it('defaults to empty hiddenSections, sectionOrder, sectionOpen, and sectionHeights', () => {
    expect(DEFAULT_LEFT_PANEL_SETTINGS).toEqual({
      hiddenSections: [],
      sectionOrder: [],
      sectionOpen: {},
      sectionHeights: {},
    })
    expect(DEFAULT_SETTINGS.leftPanel).toEqual({
      hiddenSections: [],
      sectionOrder: [],
      sectionOpen: {},
      sectionHeights: {},
    })
  })

  it('normalizes malformed inputs, trims whitespace, validates collapse/heights, and deduplicates ids', () => {
    expect(normalizeLeftPanelSettings(null)).toEqual({
      hiddenSections: [],
      sectionOrder: [],
      sectionOpen: {},
      sectionHeights: {},
    })
    expect(normalizeLeftPanelSettings(undefined)).toEqual({
      hiddenSections: [],
      sectionOrder: [],
      sectionOpen: {},
      sectionHeights: {},
    })
    expect(normalizeLeftPanelSettings([])).toEqual({
      hiddenSections: [],
      sectionOrder: [],
      sectionOpen: {},
      sectionHeights: {},
    })
    expect(
      normalizeLeftPanelSettings({
        hiddenSections: [' tags ', '', 123, 'tags', 'submodules'],
        sectionOrder: ['worktrees', '  ', null, 'local', 'worktrees'],
        sectionOpen: { ' remote ': false, local: true, bad: 'yes', '': false },
        sectionHeights: { ' local ': 180.6, tags: 20, issues: 60, remote: Number.NaN, stash: Infinity, bad: '100', '': 120 },
      }),
    ).toEqual({
      hiddenSections: ['tags', 'submodules'],
      sectionOrder: ['worktrees', 'local'],
      sectionOpen: { remote: false, local: true },
      sectionHeights: { local: 181 },
    })
  })

  it('merges partial leftPanel updates without clobbering sibling fields', () => {
    const withHidden = mergeSettings(DEFAULT_SETTINGS, {
      leftPanel: { hiddenSections: ['tags', 'submodules'] },
    })
    expect(withHidden.leftPanel).toEqual({
      hiddenSections: ['tags', 'submodules'],
      sectionOrder: [],
      sectionOpen: {},
      sectionHeights: {},
    })

    const withOrder = mergeSettings(withHidden, {
      leftPanel: { sectionOrder: ['worktrees', 'local'] },
    })
    expect(withOrder.leftPanel).toEqual({
      hiddenSections: ['tags', 'submodules'],
      sectionOrder: ['worktrees', 'local'],
      sectionOpen: {},
      sectionHeights: {},
    })

    const withOpenAndHeights = mergeSettings(withOrder, {
      leftPanel: { sectionOpen: { remote: false }, sectionHeights: { local: 220, tags: 110 } },
    })
    expect(withOpenAndHeights.leftPanel).toEqual({
      hiddenSections: ['tags', 'submodules'],
      sectionOrder: ['worktrees', 'local'],
      sectionOpen: { remote: false },
      sectionHeights: { local: 220, tags: 110 },
    })

    const resetHeights = mergeSettings(withOpenAndHeights, {
      leftPanel: { sectionHeights: {} },
    })
    expect(resetHeights.leftPanel).toEqual({
      hiddenSections: ['tags', 'submodules'],
      sectionOrder: ['worktrees', 'local'],
      sectionOpen: { remote: false },
      sectionHeights: {},
    })
  })
})

describe('conflictPrevention settings helpers', () => {
  it('parses newline-separated base branch patterns and preserves explicit empty lists', () => {
    expect(parseBaseBranchPatternsText('  origin/main \r\n\n !origin/abc \n')).toEqual(['origin/main', '!origin/abc'])
    expect(parseBaseBranchPatternsText('  \n\t ')).toEqual([])
  })

  it('normalizes conflict prevention settings, omits defaults, and preserves explicit empty baseBranches', () => {
    expect(normalizeConflictPrevention(null)).toEqual({})
    expect(
      normalizeConflictPrevention({
        '/repos/default/': { enabled: true, baseBranches: ['**'] },
        '/repos/disabled\\': { enabled: false, baseBranches: ['**'] },
        '/repos/empty/': { enabled: true, baseBranches: [] },
        '/repos/custom': { enabled: 'yes', baseBranches: [' origin/** ', '', 42] },
      }),
    ).toEqual({
      '/repos/disabled': { enabled: false, baseBranches: ['**'] },
      '/repos/empty': { enabled: true, baseBranches: [] },
      '/repos/custom': { enabled: true, baseBranches: ['origin/**'] },
    })
  })

  it('looks up effective per-repo settings and appends exclusion patterns without duplicates', () => {
    expect(conflictPreventionFor(DEFAULT_SETTINGS, '/repos/one')).toEqual(DEFAULT_CONFLICT_PREVENTION_REPO)

    const updated = addConflictExclusionPattern(DEFAULT_SETTINGS, '/repos/one/', '!origin/**')
    expect(updated['/repos/one']).toEqual({ enabled: true, baseBranches: ['**', '!origin/**'] })

    const merged = mergeSettings(DEFAULT_SETTINGS, { conflictPrevention: updated })
    const deduped = addConflictExclusionPattern(merged, '/repos/one', '!origin/**')
    expect(deduped['/repos/one']).toEqual({ enabled: true, baseBranches: ['**', '!origin/**'] })
  })
})

describe('computeAutoGrowHeight', () => {
  it('clamps short content to minHeight without overflow', () => {
    expect(computeAutoGrowHeight({ contentHeight: 40, minHeight: 80, maxHeight: 320 })).toEqual({
      height: 80,
      overflows: false,
    })
  })

  it('grows to fit content between minHeight and maxHeight without overflow', () => {
    expect(computeAutoGrowHeight({ contentHeight: 196.4, minHeight: 80, maxHeight: 320 })).toEqual({
      height: 197,
      overflows: false,
    })
  })

  it('caps at maxHeight and enables internal overflow when content exceeds available space', () => {
    expect(computeAutoGrowHeight({ contentHeight: 480, minHeight: 80, maxHeight: 320.8 })).toEqual({
      height: 320,
      overflows: true,
    })
  })

  it('respects the minHeight floor even when maxHeight is smaller', () => {
    expect(computeAutoGrowHeight({ contentHeight: 120, minHeight: 80, maxHeight: 48 })).toEqual({
      height: 80,
      overflows: true,
    })
  })

  it('allows a 1px tolerance before reporting overflow', () => {
    expect(computeAutoGrowHeight({ contentHeight: 321, minHeight: 80, maxHeight: 320 })).toEqual({
      height: 320,
      overflows: false,
    })
    expect(computeAutoGrowHeight({ contentHeight: 322, minHeight: 80, maxHeight: 320 })).toEqual({
      height: 320,
      overflows: true,
    })
  })
})

describe('markdownImages', () => {
  it('parses valid HTML img tags including GitHub screenshots and quoted attributes', () => {
    expect(
      parseHtmlImgTag(
        '<img width="1393" height="505" alt="OpenSnap Screenshot &quot;1&quot;" src="https://github.com/user-attachments/assets/2f6aa922-cae2-48d3-9192-5ba4281b68ab?a=1&amp;b=2" />',
      ),
    ).toEqual({
      src: 'https://github.com/user-attachments/assets/2f6aa922-cae2-48d3-9192-5ba4281b68ab?a=1&b=2',
      alt: 'OpenSnap Screenshot "1"',
      width: 1393,
      height: 505,
    })

    expect(parseHtmlImgTag("<IMG SRC='img/diagram.png' alt='a > b' title='Shot' width=400px>")).toEqual({
      src: 'img/diagram.png',
      alt: 'a > b',
      title: 'Shot',
      width: 400,
    })
  })

  it('rejects unsafe image src schemes while allowing http, https, and relative paths', () => {
    expect(isSafeImageSrc('https://example.com/a.png')).toBe(true)
    expect(isSafeImageSrc('http://example.com/a.png')).toBe(true)
    expect(isSafeImageSrc('img/diagram.png')).toBe(true)
    expect(isSafeImageSrc('/docs/shot.png')).toBe(true)
    expect(isSafeImageSrc('javascript:alert(1)')).toBe(false)
    expect(isSafeImageSrc('vbscript:msgbox(1)')).toBe(false)
    expect(isSafeImageSrc('data:text/html,<script>alert(1)</script>')).toBe(false)
    expect(isSafeImageSrc('file:///etc/passwd')).toBe(false)
    expect(isSafeImageSrc('   ')).toBe(false)

    expect(parseHtmlImgTag('<img src="javascript:alert(1)" alt="xss" />')).toBeNull()
    expect(parseHtmlImgTag('<img src="file:///etc/passwd" />')).toBeNull()
    expect(parseHtmlImgTag('<img alt="no src" />')).toBeNull()
  })

  it('splits multiple inline and multi-line img tags while preserving surrounding text and non-img HTML', () => {
    const split = splitHtmlImages(
      '<img width="100" src="https://example.com/1.png" alt="One" /> <img src="https://example.com/2.png" alt="Two" />\n<b>keep text</b>',
    )
    expect(split).toEqual([
      {
        type: 'image',
        url: 'https://example.com/1.png',
        alt: 'One',
        title: null,
        data: { hProperties: { width: 100 } },
      },
      { type: 'text', value: ' ' },
      {
        type: 'image',
        url: 'https://example.com/2.png',
        alt: 'Two',
        title: null,
      },
      { type: 'text', value: '\n<b>keep text</b>' },
    ])
  })

  it('transforms HTML img nodes in flow and phrasing containers without touching code or other HTML', () => {
    const tree: MdastNode = {
      type: 'root',
      children: [
        {
          type: 'html',
          value: '<img width="1393" height="505" alt="Shot" src="https://github.com/user-attachments/assets/2f6aa922-cae2-48d3-9192-5ba4281b68ab" />\n',
        },
        {
          type: 'paragraph',
          children: [
            { type: 'text', value: 'Before ' },
            { type: 'html', value: '<img src="https://example.com/inline.png" alt="Inline" />' },
            { type: 'text', value: ' and ' },
            { type: 'html', value: '<b>' },
            { type: 'text', value: 'raw' },
            { type: 'html', value: '</b>' },
          ],
        },
        {
          type: 'code',
          value: '<img src="https://example.com/code.png" />',
        },
        {
          type: 'paragraph',
          children: [{ type: 'inlineCode', value: '<img src="https://example.com/inline-code.png" />' }],
        },
      ],
    }

    remarkHtmlImages()(tree)

    expect(tree.children?.[0]).toEqual({
      type: 'paragraph',
      children: [
        {
          type: 'image',
          url: 'https://github.com/user-attachments/assets/2f6aa922-cae2-48d3-9192-5ba4281b68ab',
          alt: 'Shot',
          title: null,
          data: { hProperties: { width: 1393, height: 505 } },
        },
      ],
    })
    expect(tree.children?.[1].children).toEqual([
      { type: 'text', value: 'Before ' },
      { type: 'image', url: 'https://example.com/inline.png', alt: 'Inline', title: null },
      { type: 'text', value: ' and ' },
      { type: 'html', value: '<b>' },
      { type: 'text', value: 'raw' },
      { type: 'html', value: '</b>' },
    ])
    expect(tree.children?.[2]).toEqual({ type: 'code', value: '<img src="https://example.com/code.png" />' })
    expect(tree.children?.[3]).toEqual({
      type: 'paragraph',
      children: [{ type: 'inlineCode', value: '<img src="https://example.com/inline-code.png" />' }],
    })
  })
})

describe('issue sync helpers', () => {
  it('chooses issue refresh interval by state and failure backoff', () => {
    expect(issueRefreshInterval(null)).toBeNull()
    expect(issueRefreshInterval({ state: 'open' })).toBe(ISSUE_REFRESH_OPEN_MS)
    expect(issueRefreshInterval({ state: 'closed' })).toBe(ISSUE_REFRESH_CLOSED_MS)
    expect(issueRefreshInterval({ state: 'open' }, 1)).toBe(ISSUE_REFRESH_OPEN_MS * 2)
    expect(issueRefreshInterval({ state: 'open' }, 10)).toBe(ISSUE_REFRESH_MAX_BACKOFF_MS)
  })

  it('detects issue summary changes', () => {
    const base = {
      title: 'Original',
      state: 'open' as const,
      stateReason: null,
      labels: ['bug'],
      assignees: ['ada'],
    }
    expect(issueSummaryChanged(base, { ...base, labels: ['bug'], assignees: ['ada'] })).toBe(false)
    expect(issueSummaryChanged(base, { ...base, title: 'Updated' })).toBe(true)
    expect(issueSummaryChanged(base, { ...base, state: 'closed' })).toBe(true)
    expect(issueSummaryChanged(base, { ...base, stateReason: 'not planned' })).toBe(true)
    expect(issueSummaryChanged(base, { ...base, labels: ['bug', 'draft'] })).toBe(true)
    expect(issueSummaryChanged(base, { ...base, assignees: ['linus'] })).toBe(true)
  })

  it('normalizes volatile private-user-images JWT query params in snapshots', () => {
    const a = {
      title: 'T',
      body: '<img src="https://private-user-images.githubusercontent.com/45319227/123-abc.png?jwt=token1" />',
    }
    const b = {
      title: 'T',
      body: '<img src="https://private-user-images.githubusercontent.com/45319227/123-abc.png?jwt=token2" />',
    }
    expect(stableSnapshot(a)).toBe(stableSnapshot(b))
  })

  it('merges observed issue updates into an existing list without mutating unchanged lists', () => {
    const baseIssue = {
      number: 21,
      title: 'Old title',
      state: 'open' as const,
      stateReason: null,
      author: 'ada',
      authorAvatarUrl: '',
      url: 'https://github.com/octocat/demo/issues/21',
      createdAt: 100,
      updatedAt: 200,
      labels: ['bug'],
      assignees: ['ada'],
    }
    const unchanged = mergeObservedIssue([baseIssue], { ...baseIssue })
    expect(unchanged.changed).toBe(false)

    const updated = mergeObservedIssue([baseIssue], {
      ...baseIssue,
      title: 'New title',
      labels: ['enhancement', 'draft'],
      updatedAt: 300,
    })
    expect(updated.changed).toBe(true)
    expect(updated.items[0].title).toBe('New title')
    expect(updated.items[0].labels).toEqual(['enhancement', 'draft'])
    expect(updated.items[0].updatedAt).toBe(300)
  })
})

describe('markdownCode', () => {
  it('distinguishes fenced code blocks from indented code blocks and invalid offsets', () => {
    const source = [
      '```ts',
      'const a = 1',
      '```',
      '',
      '   ~~~bash',
      'echo hi',
      '~~~',
      '',
      '````markdown',
      '```js',
      'nested',
      '```',
      '````',
      '',
      '- item',
      '',
      '  ```py',
      '  print(1)',
      '  ```',
      '',
      '> ```rb',
      '> puts 1',
      '> ```',
      '',
      '    indented code',
      '',
      '\t```',
      '\ttabbed indented',
    ].join('\n')

    expect(isFencedCodeBlock(source, 0)).toBe(true)
    expect(isFencedCodeBlock(source, source.indexOf('   ~~~bash'))).toBe(true)
    expect(isFencedCodeBlock(source, source.indexOf('````markdown'))).toBe(true)
    expect(isFencedCodeBlock(source, source.indexOf('```py'))).toBe(true)
    expect(isFencedCodeBlock(source, source.indexOf('```rb'))).toBe(true)
    expect(isFencedCodeBlock(source, source.indexOf('    indented code'))).toBe(false)
    expect(isFencedCodeBlock(source, source.indexOf('\t```'))).toBe(false)
    expect(isFencedCodeBlock(source, undefined)).toBe(false)
    expect(isFencedCodeBlock(source, -1)).toBe(false)
    expect(isFencedCodeBlock(source, source.length)).toBe(false)
  })

  it('finds code children, normalizes className, and extracts raw block text', () => {
    const codeNode: HastNode = {
      type: 'element',
      tagName: 'code',
      properties: { className: ['language-ts', 'extra'] },
      children: [
        { type: 'text', value: 'const a = 1\n' },
        { type: 'text', value: '\n' },
      ],
    }
    const preNode: HastNode = {
      type: 'element',
      tagName: 'pre',
      children: [{ type: 'text', value: '\n' }, codeNode],
    }

    expect(findCodeChild(preNode)).toBe(codeNode)
    expect(findCodeChild({ type: 'element', tagName: 'pre', children: [{ type: 'element', tagName: 'span' }] })).toBeNull()
    expect(findCodeChild(undefined)).toBeNull()

    expect(hastClassName(codeNode)).toBe('language-ts extra')
    expect(hastClassName({ type: 'element', properties: { className: 'language-js' } })).toBe('language-js')
    expect(hastClassName({ type: 'element', properties: {} })).toBeUndefined()
    expect(hastClassName(undefined)).toBeUndefined()

    expect(extractCodeBlockText(codeNode)).toBe('const a = 1\n')
    expect(extractCodeBlockText({ type: 'element', tagName: 'code', children: [{ type: 'text', value: 'single\n' }] })).toBe('single')
    expect(extractCodeBlockText({ type: 'element', tagName: 'code', children: [] })).toBe('')
  })

  it('classifies real remark-parse AST positions across all markdown code forms', () => {
    const source = [
      'Inline `snippet` here.',
      '',
      '```ts',
      'const x = 1',
      '```',
      '',
      '```',
      'plain fenced',
      '```',
      '',
      '~~~sh',
      'echo tilde',
      '~~~',
      '',
      '````md',
      '```js',
      'nested()',
      '```',
      '````',
      '',
      '- item',
      '',
      '  ```py',
      '  print(1)',
      '  ```',
      '',
      '> ```rb',
      '> puts 1',
      '> ```',
      '',
      '    indented code',
    ].join('\n')

    const observed: { fenced: boolean; className: string | undefined; text: string }[] = []
    renderToStaticMarkup(
      createElement(
        ReactMarkdown,
        {
          remarkPlugins: [remarkGfm],
          components: {
            pre: ({ node, children }: ComponentProps<'pre'> & { node?: HastNode }) => {
              const codeNode = findCodeChild(node)
              if (codeNode) {
                observed.push({
                  fenced: isFencedCodeBlock(source, node?.position?.start?.offset ?? codeNode.position?.start?.offset),
                  className: hastClassName(codeNode),
                  text: extractCodeBlockText(codeNode),
                })
              }
              return createElement('pre', null, children)
            },
          },
        },
        source,
      ),
    )

    expect(observed).toEqual([
      { fenced: true, className: 'language-ts', text: 'const x = 1' },
      { fenced: true, className: undefined, text: 'plain fenced' },
      { fenced: true, className: 'language-sh', text: 'echo tilde' },
      { fenced: true, className: 'language-md', text: '```js\nnested()\n```' },
      { fenced: true, className: 'language-py', text: 'print(1)' },
      { fenced: true, className: 'language-rb', text: 'puts 1' },
      { fenced: false, className: undefined, text: 'indented code' },
    ])
  })
})

describe('issuesScope settings helpers', () => {
  it('defaults to mine and normalizes valid and invalid values', () => {
    expect(DEFAULT_SETTINGS.issuesScope).toBe('mine')
    expect(validIssuesScope('all')).toBe('all')
    expect(validIssuesScope('mine')).toBe('mine')
    expect(validIssuesScope(undefined)).toBe('mine')
    expect(validIssuesScope(null)).toBe('mine')
    expect(validIssuesScope('')).toBe('mine')
    expect(validIssuesScope('other')).toBe('mine')
    expect(validIssuesScope(123)).toBe('mine')
  })

  it('merges partial issuesScope updates and falls back on malformed values', () => {
    const withAll = mergeSettings(DEFAULT_SETTINGS, { issuesScope: 'all' })
    expect(withAll.issuesScope).toBe('all')
    expect(withAll.changesView).toBe(DEFAULT_SETTINGS.changesView)

    const backToMine = mergeSettings(withAll, { issuesScope: 'mine' })
    expect(backToMine.issuesScope).toBe('mine')

    const malformed = mergeSettings(withAll, { issuesScope: 'invalid' as 'mine' })
    expect(malformed.issuesScope).toBe('mine')
  })
})

describe('pullRequestMergeMethod settings helpers', () => {
  it('defaults to merge and normalizes valid and invalid values', () => {
    expect(DEFAULT_SETTINGS.pullRequestMergeMethod).toBe('merge')
    expect(validPullRequestMergeMethod('merge')).toBe('merge')
    expect(validPullRequestMergeMethod('squash')).toBe('squash')
    expect(validPullRequestMergeMethod('rebase')).toBe('rebase')
    expect(validPullRequestMergeMethod(undefined)).toBe('merge')
    expect(validPullRequestMergeMethod(null)).toBe('merge')
    expect(validPullRequestMergeMethod('')).toBe('merge')
    expect(validPullRequestMergeMethod('fast-forward')).toBe('merge')
    expect(validPullRequestMergeMethod(123)).toBe('merge')
  })

  it('merges partial pullRequestMergeMethod updates and falls back on malformed values', () => {
    const withSquash = mergeSettings(DEFAULT_SETTINGS, { pullRequestMergeMethod: 'squash' })
    expect(withSquash.pullRequestMergeMethod).toBe('squash')
    expect(withSquash.changesView).toBe(DEFAULT_SETTINGS.changesView)

    const preserved = mergeSettings(withSquash, { wordDiff: false })
    expect(preserved.pullRequestMergeMethod).toBe('squash')

    const malformed = mergeSettings(withSquash, { pullRequestMergeMethod: 'invalid' as 'merge' })
    expect(malformed.pullRequestMergeMethod).toBe('merge')
  })

  it('resolves preferred merge method against repository allowed methods without overwriting', () => {
    expect(resolvePullRequestMergeMethod('rebase', ['merge', 'squash', 'rebase'])).toBe('rebase')
    expect(resolvePullRequestMergeMethod('rebase', ['merge', 'squash'])).toBe('merge')
    expect(resolvePullRequestMergeMethod('merge', ['squash', 'rebase'])).toBe('squash')
    expect(resolvePullRequestMergeMethod('squash', [])).toBe('squash')
  })
})

describe('issue view helpers', () => {
  it('formats provider headings and label badge styles', () => {
    expect(issueProviderHeading('github')).toBe('GitHub Issue')
    expect(issueProviderHeading('gitlab')).toBe('GitLab Issue')
    expect(issueProviderHeading('azure')).toBe('Azure DevOps Work Item')
    expect(issueProviderHeading('jira')).toBe('Jira Work Item')
    expect(issueProviderHeading('trello')).toBe('Trello Card')

    expect(labelBadgeStyle('d73a4a')).toMatchObject({
      backgroundColor: 'color-mix(in srgb, #d73a4a 20%, transparent)',
    })
    expect(labelBadgeStyle('not-a-color')).toBeUndefined()
  })

  it('compares string sets case-insensitively and matches local branches for an issue', () => {
    expect(sameStringSet(['Bug', 'UI'], ['ui', 'bug'])).toBe(true)
    expect(sameStringSet(['Bug'], ['Bug', 'UI'])).toBe(false)

    const branch = (name: string, isLocal = true, isCurrent = false) => ({
      name,
      shortName: name,
      sha: 'abc',
      isLocal,
      isRemote: !isLocal,
      isCurrent,
      ahead: 0,
      behind: 0,
      gone: false,
    })
    const branches = [
      branch('main', true, true),
      branch('7-nothing-works'),
      branch('feat/7-fix'),
      branch('70-other-issue'),
      branch('origin/7-nothing-works', false),
      branch('team-7-fix'),
    ]
    expect(matchingIssueBranches(branches, { number: 7 }).map((b) => b.name)).toEqual([
      '7-nothing-works',
      'feat/7-fix',
      'team-7-fix',
    ])
    expect(matchingIssueBranches(branches, { number: 7, key: 'TEAM-7' }).map((b) => b.name)).toEqual(['team-7-fix'])
  })

  it('propagates labelColors in mergeObservedIssue', () => {
    const existing: Issue[] = [
      {
        number: 7,
        title: 'Old',
        state: 'open',
        stateReason: null,
        author: 'ada',
        authorAvatarUrl: '',
        url: 'u',
        createdAt: 1,
        updatedAt: 2,
        labels: ['bug'],
        assignees: [],
      },
    ]
    const observed = {
      ...existing[0],
      labelColors: { bug: 'd73a4a' },
      assigneeAvatars: { ada: 'https://avatars/ada' },
    }
    const merged = mergeObservedIssue(existing, observed)
    expect(merged.changed).toBe(true)
    expect(merged.items[0].labelColors).toEqual({ bug: 'd73a4a' })
    expect(merged.items[0].assigneeAvatars).toEqual({ ada: 'https://avatars/ada' })
  })
})
