import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { ensureSectionOpen, launchApp, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString()
const address = (number: number): string => `https://github.com/octocat/demo/pull/${number}`

const OPEN_PULL_REQUESTS = [
  {
    number: 1,
    title: 'Answer the question',
    state: 'OPEN',
    isDraft: false,
    author: { login: 'ada' },
    headRefName: 'feature/answer',
    headRefOid: '1'.repeat(40),
    headRepository: { name: 'demo' },
    headRepositoryOwner: { login: 'octocat' },
    isCrossRepository: false,
    baseRefName: 'main',
    reviewDecision: 'APPROVED',
    mergeable: 'MERGEABLE',
    statusCheckRollup: [{ conclusion: 'SUCCESS' }],
    additions: 10,
    deletions: 2,
    changedFiles: 1,
    createdAt: ago(300),
    updatedAt: ago(20),
    url: address(1),
  },
  {
    number: 2,
    title: 'Rewrite everything',
    state: 'OPEN',
    isDraft: true,
    author: { login: 'linus' },
    headRefName: 'rewrite',
    headRefOid: '2'.repeat(40),
    headRepository: { name: 'demo' },
    headRepositoryOwner: { login: 'octocat' },
    isCrossRepository: false,
    baseRefName: 'main',
    reviewDecision: 'REVIEW_REQUIRED',
    mergeable: 'CONFLICTING',
    statusCheckRollup: [{ conclusion: 'FAILURE' }, { status: 'IN_PROGRESS' }],
    additions: 900,
    deletions: 850,
    changedFiles: 40,
    createdAt: ago(200),
    updatedAt: ago(5),
    url: address(2),
  },
]

const MERGED_PULL_REQUESTS = [
  {
    number: 5,
    title: 'Ship the feature',
    state: 'MERGED',
    isDraft: false,
    author: { login: 'ada' },
    headRefName: 'feature/shipped',
    headRefOid: '5'.repeat(40),
    headRepository: { name: 'demo' },
    headRepositoryOwner: { login: 'octocat' },
    isCrossRepository: false,
    baseRefName: 'main',
    reviewDecision: 'APPROVED',
    mergeable: 'UNKNOWN',
    statusCheckRollup: [{ conclusion: 'SUCCESS' }],
    additions: 24,
    deletions: 4,
    changedFiles: 3,
    createdAt: ago(900),
    updatedAt: ago(120),
    url: address(5),
  },
]

function graphqlDetailResponse(pr: (typeof OPEN_PULL_REQUESTS)[number]) {
  return {
    data: {
      repository: {
        mergeCommitAllowed: true,
        squashMergeAllowed: true,
        rebaseMergeAllowed: false,
        pullRequest: {
          ...pr,
          body: `Details for PR #${pr.number}.`,
          author: { login: pr.author.login, avatarUrl: '' },
          comments: { nodes: [] },
          reviews: { nodes: [] },
          reviewRequests: { nodes: [] },
          assignees: { nodes: [] },
          labels: { nodes: [] },
          commits: {
            nodes: [
              {
                commit: {
                  statusCheckRollup: {
                    contexts: {
                      nodes: [{ __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: 'https://github.com/octocat/demo/actions/runs/1' }],
                    },
                  },
                },
              },
            ],
          },
        },
      },
    },
  }
}

async function setupFixture(): Promise<Fixture> {
  return createFixture(async (f) => {
    await f.write('README.md', '# demo\n')
    const baseSha = f.commit('Base', '2026-11-01T10:00:00Z')
    f.git(['remote', 'add', 'origin', 'https://github.com/octocat/demo.git'])
    f.git(['update-ref', 'refs/remotes/origin/main', baseSha])
    f.git(['branch', '--set-upstream-to=origin/main', 'main'])

    // Open PR #1 branch with its own commit.
    f.git(['checkout', '-q', '-b', 'feature/answer'])
    await f.write('answer.txt', '42\n')
    const answerSha = f.commit('Answer the question', '2026-11-02T10:00:00Z')
    f.git(['update-ref', 'refs/remotes/origin/feature/answer', answerSha])
    f.git(['branch', '--set-upstream-to=origin/feature/answer', 'feature/answer'])

    // Return to main before creating linked worktrees for rewrite (draft PR #2) and feature/shipped (merged PR #5).
    f.git(['checkout', '-q', 'main'])
    const rewriteWt = f.path('repo.worktrees/rewrite')
    f.git(['worktree', 'add', '-q', '-b', 'rewrite', rewriteWt, baseSha])
    await fs.writeFile(path.join(rewriteWt, 'rewrite.txt'), 'wip\n')
    f.gitIn(rewriteWt, ['add', 'rewrite.txt'])
    f.gitIn(rewriteWt, ['commit', '-q', '-m', 'Draft rewrite'])

    const shippedWt = f.path('repo.worktrees/shipped')
    f.git(['worktree', 'add', '-q', '-b', 'feature/shipped', shippedWt, baseSha])
    await fs.writeFile(path.join(shippedWt, 'shipped.txt'), 'shipped\n')
    f.gitIn(shippedWt, ['add', 'shipped.txt'])
    f.gitIn(shippedWt, ['commit', '-q', '-m', 'Shipped feature'])

    await fs.mkdir(f.path('bin'), { recursive: true })
    await fs.writeFile(f.path('pull-requests.json'), JSON.stringify(OPEN_PULL_REQUESTS))
    await fs.writeFile(f.path('merged.json'), JSON.stringify(MERGED_PULL_REQUESTS))
    await fs.writeFile(f.path('gql-1.json'), JSON.stringify(graphqlDetailResponse(OPEN_PULL_REQUESTS[0])))
    await fs.writeFile(f.path('gql-2.json'), JSON.stringify(graphqlDetailResponse(OPEN_PULL_REQUESTS[1])))
    await fs.writeFile(f.path('gql-5.json'), JSON.stringify(graphqlDetailResponse(MERGED_PULL_REQUESTS[0])))
    await fs.writeFile(
      path.join(f.path('bin'), 'gh'),
      String.raw`#!/bin/sh
D='${f.root}'
case "$1 $2" in
  'api user') echo ada ;;
  'auth status') echo '{"hosts":{"github.com":[{"state":"success","active":true,"host":"github.com","login":"ada"}]}}' ;;
  'api graphql')
    input=$(cat)
    case "$input" in
      *'"number":5'*) cat "$D/gql-5.json" ;;
      *'"number":2'*) cat "$D/gql-2.json" ;;
      *) cat "$D/gql-1.json" ;;
    esac ;;
  'pr list')
    case "$*" in
      *review-requested*) echo '[{"number":2}]' ;;
      *--state=merged*) cat "$D/merged.json" ;;
      *) cat "$D/pull-requests.json" ;;
    esac ;;
  *) echo '[]' ;;
esac
`,
    )
    await fs.chmod(path.join(f.path('bin'), 'gh'), 0o755)
  })
}

describe('pull request status pills across branches, worktrees, toolbar, graph, and commit details', () => {
  test('surfaces open, draft, and merged PR status across all repo UI surfaces without altering existing workflows', async () => {
    const fixture = await setupFixture()
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    // 0. Pull requests section starts collapsed by default with open PR count badge, while branch/graph/toolbar pills still load.
    const prToggle = page.locator('[data-section="pull requests"] > header .og-side__toggle')
    expect(await prToggle.getAttribute('aria-expanded')).toBe('false')
    await expect.poll(() => page.locator('[data-section="pull requests"] > header .og-side__count').innerText()).toBe('2')

    // 1. PullRequestsSection shows reviewDecision and checks status indicators once expanded.
    await ensureSectionOpen(page, 'pull-requests')
    const pr1Row = page.getByTestId('pull-request-1')
    await pr1Row.waitFor()
    await pr1Row.getByRole('img', { name: 'Approved' }).waitFor()
    await pr1Row.getByRole('img', { name: 'Checks pass' }).waitFor()

    const pr2Row = page.getByTestId('pull-request-2')
    await pr2Row.getByText('Draft', { exact: true }).waitFor()
    await pr2Row.getByRole('img', { name: 'Waiting for your review' }).waitFor()
    await pr2Row.getByRole('img', { name: 'Has merge conflicts' }).waitFor()
    await pr2Row.getByRole('img', { name: 'Checks failing' }).waitFor()

    // 2. Left Panel Local branch rows display open, draft, and merged PR pills.
    const localSection = page.locator('[data-section="local"]')
    const answerBranch = localSection.locator('[data-branch="feature/answer"]')
    await answerBranch.getByTestId('branch-pr-1').waitFor()
    expect(await answerBranch.getByTestId('branch-pr-1').getAttribute('data-pr-state')).toBe('open')

    const rewriteBranch = localSection.locator('[data-branch="rewrite"]')
    await rewriteBranch.getByTestId('branch-pr-2').waitFor()
    expect(await rewriteBranch.getByTestId('branch-pr-2').getAttribute('data-pr-state')).toBe('draft')

    const shippedBranch = localSection.locator('[data-branch="feature/shipped"]')
    await shippedBranch.getByTestId('branch-pr-5').waitFor()
    expect(await shippedBranch.getByTestId('branch-pr-5').getAttribute('data-pr-state')).toBe('merged')
    expect(await shippedBranch.getByTestId('branch-pr-5').innerText()).toContain('Merged')

    // 3. Left Panel Worktrees section displays draft and merged PR pills on linked worktree rows.
    await ensureSectionOpen(page, 'worktrees')
    const worktreesSection = page.locator('[data-section="worktrees"]')
    await worktreesSection.getByTestId('worktree-row-pr-2').waitFor()
    expect(await worktreesSection.getByTestId('worktree-row-pr-2').getAttribute('data-pr-state')).toBe('draft')
    await worktreesSection.getByTestId('worktree-row-pr-5').waitFor()
    expect(await worktreesSection.getByTestId('worktree-row-pr-5').getAttribute('data-pr-state')).toBe('merged')
    expect(await worktreesSection.getByTestId('worktree-row-pr-5').innerText()).toContain('Merged')

    // 4. Commit Graph branch badges carry tone state and rich tooltips.
    const graphAnswerMark = page.locator('[data-ref-name="feature/answer"] [data-pull-request="1"]')
    await graphAnswerMark.waitFor()
    expect(await graphAnswerMark.getAttribute('data-pr-state')).toBe('open')
    expect(await graphAnswerMark.getAttribute('data-tip')).toContain('Approved')
    expect(await graphAnswerMark.getAttribute('data-tip')).toContain('Checks pass')

    const graphRewriteMark = page.locator('[data-ref-name="rewrite"] [data-pull-request="2"]')
    await graphRewriteMark.waitFor()
    expect(await graphRewriteMark.getAttribute('data-pr-state')).toBe('draft')
    expect(await graphRewriteMark.getAttribute('data-tip')).toContain('Conflicts')
    expect(await graphRewriteMark.getAttribute('data-tip')).toContain('Checks failing')

    const graphShippedMark = page.locator('[data-ref-name="feature/shipped"] [data-pull-request="5"]')
    await graphShippedMark.waitFor()
    expect(await graphShippedMark.getAttribute('data-pr-state')).toBe('merged')
    expect(await graphShippedMark.getAttribute('data-tip')).toContain('Merged')

    // 5. CommitPanel displays the PR pill when inspecting the branch's tip commit.
    await answerBranch.click()
    const commitDetails = page.getByTestId('commit-details')
    await commitDetails.waitFor()
    await commitDetails.getByTestId('commit-pr-1').waitFor()
    expect(await commitDetails.getByTestId('commit-pr-1').getAttribute('data-pr-state')).toBe('open')

    // 6. Toolbar shows no PR pill on main, shows #1 Open on feature/answer.
    expect(await page.getByTestId('toolbar-pr').count()).toBe(0)
    await answerBranch.dblclick()
    await waitFor(() => fixture.git(['branch', '--show-current']).trim(), (name) => name === 'feature/answer', 'feature/answer checkout')
    const toolbarPr = page.getByTestId('toolbar-pr')
    await toolbarPr.waitFor()
    expect(await toolbarPr.getAttribute('data-pull-request')).toBe('1')
    expect(await toolbarPr.getAttribute('data-pr-state')).toBe('open')

    // 7. Agents view displays WorktreeCard PR rows (including Merged PR pill) and opens PullRequestView on click.
    await page.getByRole('radio', { name: 'Agents' }).click()
    await page.getByTestId('agents-view').waitFor()

    const rewriteCard = page.locator('[data-testid="agent-card"]', { hasText: 'rewrite' })
    await rewriteCard.getByTestId('worktree-pr-2').waitFor()
    expect(await rewriteCard.getByTestId('worktree-pr-2').getAttribute('data-pr-state')).toBe('draft')
    expect(await rewriteCard.innerText()).toContain('Rewrite everything')

    const shippedCard = page.locator('[data-testid="agent-card"]', { hasText: 'feature/shipped' })
    await shippedCard.getByTestId('worktree-pr-5').waitFor()
    expect(await shippedCard.getByTestId('worktree-pr-5').getAttribute('data-pr-state')).toBe('merged')
    expect(await shippedCard.getByTestId('worktree-pr-5').innerText()).toContain('Merged')
    expect(await shippedCard.innerText()).toContain('Ship the feature')

    // Clicking the Merged PR pill opens PullRequestView without leaving the current checkout.
    await shippedCard.getByTestId('worktree-pr-5').click()
    await page.getByTestId('pull-request-view').waitFor()
    expect(await page.getByTestId('pull-request-title').innerText()).toContain('#5 Ship the feature')
    expect(await page.getByTestId('pull-request-state').innerText()).toBe('Merged')
    await page.getByTestId('close-view').click()

    // 8. Opening the shipped linked worktree shows the Merged PR pill in the Toolbar.
    await shippedCard.dblclick()
    await page.locator('[data-tab-id^="repo:"][data-tab-id$="repo.worktrees/shipped"]').waitFor()
    await toolbarPr.waitFor()
    expect(await toolbarPr.getAttribute('data-pull-request')).toBe('5')
    expect(await toolbarPr.getAttribute('data-pr-state')).toBe('merged')
    expect(await toolbarPr.innerText()).toContain('Merged')
  })
})
