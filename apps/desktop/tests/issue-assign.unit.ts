import { describe, expect, it } from 'vitest'
import {
  assignBranchForIssue,
  assignSessionName,
  boundAiSummary,
  buildIssueAssignPrompt,
  buildIssueSummaryRequest,
  formatIssueComments,
  MAX_AI_COMMENTS_CHARS,
  MAX_AI_SUMMARY_CHARS,
  MAX_FALLBACK_BODY_CHARS,
  TRUNCATION_MARKER,
  uniqueBranchName,
} from '../src/shared/issueAssign'

describe('assignBranchForIssue, assignSessionName, and uniqueBranchName', () => {
  it('derives deterministic branch names for numeric issues, Jira keys, Trello cards, and edge cases', () => {
    expect(assignBranchForIssue({ number: 42, title: 'Add dark mode toggle' })).toBe('issue-42-add-dark-mode-toggle')
    expect(assignBranchForIssue({ number: 42, title: '!!!' })).toBe('issue-42')
    expect(assignBranchForIssue({ number: 123, key: 'TEAM-123', title: 'Fix login redirect' })).toBe(
      'team-123-fix-login-redirect',
    )
    expect(assignBranchForIssue({ number: 0, key: 'cArD9x', title: 'Polish card' })).toBe('card9x-polish-card')
    expect(assignBranchForIssue({ number: 0, id: '65f9a8b7c6d5e4f3a2b10000', title: 'Update board' })).toBe(
      'issue-65f9a8b7c6d5e4f3a2b10000-update-board',
    )
    expect(assignBranchForIssue({ number: 0, title: 'Standalone task' })).toBe('issue-standalone-task')
    expect(assignBranchForIssue({ number: 0, title: '   ' })).toBe('issue')

    const longTitle = 'a'.repeat(100)
    const longBranch = assignBranchForIssue({ number: 7, title: longTitle })
    expect(longBranch).toBe(`issue-7-${'a'.repeat(48)}`)
  })

  it('uniquifies taken branch names case-insensitively', () => {
    expect(uniqueBranchName('issue-42-add-dark-mode', ['main', 'dev'])).toBe('issue-42-add-dark-mode')
    expect(uniqueBranchName('issue-42-add-dark-mode', ['Issue-42-Add-Dark-Mode'])).toBe('issue-42-add-dark-mode-2')
    expect(
      uniqueBranchName('team-7-fix', ['team-7-fix', 'team-7-fix-2', 'TEAM-7-FIX-3']),
    ).toBe('team-7-fix-4')
  })

  it('derives deterministic session names from the issue title with ref fallback', () => {
    expect(assignSessionName({ number: 42, title: '  Add dark mode\nwith system sync  ' })).toBe('Add dark mode')
    expect(assignSessionName({ number: 42, title: '   ' })).toBe('#42')
    expect(assignSessionName({ number: 7, key: 'TEAM-7', title: '' })).toBe('TEAM-7')
  })
})

describe('buildIssueAssignPrompt', () => {
  const baseIssue = {
    number: 42,
    title: 'Support custom themes',
    url: 'https://github.com/octocat/demo/issues/42',
    state: 'open' as const,
    labels: ['enhancement', 'ui'],
  }

  it('builds the fallback template with description and oldest-first verbatim markdown comments', () => {
    const prompt = buildIssueAssignPrompt({
      issue: baseIssue,
      provider: 'github',
      repoSlug: 'octocat/demo',
      details: {
        body: '## Problem\n- **Dark** mode fails on `Linux`.\n\n```ts\nconst x = 1\n```',
        comments: [
          { author: 'bob', createdAt: 200, body: 'Second comment\n> quoted line', url: '' },
          { author: 'ada', createdAt: 100, body: 'First comment with [link](https://example.com)', url: '' },
          { author: 'carol', createdAt: 300, body: '   ', url: '' },
        ],
      },
    })

    expect(prompt).toContain('Complete the work described in this GitHub issue (#42): Support custom themes')
    expect(prompt).toContain('URL: https://github.com/octocat/demo/issues/42')
    expect(prompt).toContain('Labels: enhancement, ui')
    expect(prompt).toContain('Issue description:\n## Problem\n- **Dark** mode fails on `Linux`.\n\n```ts\nconst x = 1\n```')
    expect(prompt).toContain('Comments to consider:\nada:\nFirst comment with [link](https://example.com)\n\nbob:\nSecond comment\n> quoted line')
    expect(prompt).not.toContain('carol:')
    expect(prompt).toContain('Requirements:')
    expect(prompt).toContain('Do not commit, push, or update the issue; the user reviews the work first.')
    expect(prompt).toContain('Tooling:')
    expect(prompt).toContain('gh issue view 42 --repo octocat/demo')
  })

  it('uses (no description) when empty and omits Comments to consider when there are none', () => {
    const prompt = buildIssueAssignPrompt({
      issue: { ...baseIssue, labels: [] },
      provider: 'github',
      details: {
        body: '   \n  ',
        comments: [],
      },
    })

    expect(prompt).toContain('Issue description:\n(no description)')
    expect(prompt).not.toContain('Comments to consider:')
    expect(prompt).not.toContain('Labels:')
  })

  it('omits description and comments when details failed to load (undefined)', () => {
    const prompt = buildIssueAssignPrompt({
      issue: baseIssue,
      provider: 'github',
      repoSlug: 'octocat/demo',
    })

    expect(prompt).toContain('Complete the work described in this GitHub issue (#42): Support custom themes')
    expect(prompt).toContain('URL: https://github.com/octocat/demo/issues/42')
    expect(prompt).toContain('Labels: enhancement, ui')
    expect(prompt).not.toContain('Issue description:')
    expect(prompt).not.toContain('(no description)')
    expect(prompt).not.toContain('Comments to consider:')
    expect(prompt).toContain('Requirements:')
    expect(prompt).toContain('Tooling:')
  })

  it('truncates long issue bodies and comment threads with the URL marker', () => {
    const longBody = 'x'.repeat(MAX_FALLBACK_BODY_CHARS + 500)
    const comments = Array.from({ length: 30 }, (_, index) => ({
      author: `user-${index}`,
      createdAt: index + 1,
      body: 'c'.repeat(1_000),
      url: '',
    }))

    const prompt = buildIssueAssignPrompt({
      issue: baseIssue,
      provider: 'github',
      details: {
        body: longBody,
        comments,
      },
    })

    expect(prompt).toContain(TRUNCATION_MARKER)
    expect(prompt).not.toContain('x'.repeat(MAX_FALLBACK_BODY_CHARS))
    expect(prompt).toContain('user-0:')
    expect(prompt).not.toContain('user-29:')

    const formattedComments = formatIssueComments(comments, 2_500)
    expect(formattedComments.length).toBeLessThanOrEqual(2_500)
    expect(formattedComments.endsWith(TRUNCATION_MARKER)).toBe(true)
  })

  it('wraps an AI brief in Task brief and falls back if the brief is blank', () => {
    const oversizedBrief = `Build theme switcher.\n${'details '.repeat(300)}`
    expect(boundAiSummary(oversizedBrief).length).toBeLessThanOrEqual(MAX_AI_SUMMARY_CHARS)

    const aiPrompt = buildIssueAssignPrompt(
      {
        issue: baseIssue,
        provider: 'github',
        repoSlug: 'octocat/demo',
        details: {
          body: 'Raw body should not appear when AI brief is used.',
          comments: [{ author: 'ada', createdAt: 1, body: 'Raw comment should not appear.', url: '' }],
        },
      },
      oversizedBrief,
    )

    expect(aiPrompt).toContain('URL: https://github.com/octocat/demo/issues/42')
    expect(aiPrompt).toContain('Labels: enhancement, ui')
    expect(aiPrompt).toContain('Task brief:\nBuild theme switcher.')
    expect(aiPrompt).not.toContain('Issue description:')
    expect(aiPrompt).not.toContain('Raw body should not appear')
    expect(aiPrompt).not.toContain('Raw comment should not appear')

    const blankBriefFallback = buildIssueAssignPrompt(
      {
        issue: baseIssue,
        provider: 'github',
        details: { body: 'Fallback body stays.', comments: [] },
      },
      '   \n  ',
    )
    expect(blankBriefFallback).not.toContain('Task brief:')
    expect(blankBriefFallback).toContain('Issue description:\nFallback body stays.')
  })

  it('generates provider-specific prompts for GitLab, Azure DevOps, Jira, Trello, and GHES', () => {
    const ghes = buildIssueAssignPrompt({
      issue: baseIssue,
      provider: 'github',
      repoSlug: 'ghe.example.com/acme/widget',
    })
    expect(ghes).toContain('--repo ghe.example.com/acme/widget')

    const gitlab = buildIssueAssignPrompt({
      issue: { number: 9, title: 'Fix CI', url: 'https://gitlab.com/acme/web/-/issues/9', state: 'open', labels: [] },
      provider: 'gitlab',
      repoSlug: 'gitlab.com/acme/web',
    })
    expect(gitlab).toContain('Complete the work described in this GitLab issue (#9): Fix CI')
    expect(gitlab).toContain('glab issue view 9 -R gitlab.com/acme/web')

    const azure = buildIssueAssignPrompt({
      issue: { number: 42, title: 'Board item', url: 'https://dev.azure.com/acme/proj/_workitems/edit/42', state: 'open', labels: [] },
      provider: 'azure',
    })
    expect(azure).toContain('Complete the work described in this Azure DevOps work item (#42): Board item')
    expect(azure).toContain('az boards work-item show --id 42')

    const jira = buildIssueAssignPrompt({
      issue: { number: 7, key: 'TEAM-7', title: 'Nothing works', url: 'https://acme.atlassian.net/browse/TEAM-7', state: 'open', labels: ['bug'] },
      provider: 'jira',
    })
    expect(jira).toContain('Complete the work described in this Jira work item (TEAM-7): Nothing works')
    expect(jira).toContain('acli jira workitem view TEAM-7')

    const trello = buildIssueAssignPrompt({
      issue: { number: 0, key: 'card123', id: '65f9a8b7', title: 'Build board card', url: 'https://trello.com/c/card123', state: 'open', labels: [] },
      provider: 'trello',
    })
    expect(trello).toContain('Complete the work described in this Trello card (card123): Build board card')
    expect(trello).toContain('$TRELLO_API_KEY')
  })
})

describe('buildIssueSummaryRequest', () => {
  it('omits URL, formats comments oldest-first, and enforces the 12k comment budget', () => {
    const request = buildIssueSummaryRequest({
      provider: 'GitHub',
      ref: '#42',
      title: 'Support themes',
      labels: ['ui', 'theme'],
      body: 'Add light/dark theme tokens.',
      comments: [
        { author: 'later', createdAt: 20, body: 'b'.repeat(7_000) },
        { author: 'earlier', createdAt: 10, body: 'a'.repeat(7_000) },
      ],
    })

    expect(request).toContain('GitHub (#42): Support themes')
    expect(request).toContain('Labels: ui, theme')
    expect(request).toContain('Description:\nAdd light/dark theme tokens.')
    expect(request).toContain('earlier:\n')
    expect(request).not.toContain('later:\n')
    expect(request).not.toContain('https://')

    const commentsSection = request.split('Comments:\n')[1] ?? ''
    expect(commentsSection.length).toBeLessThanOrEqual(MAX_AI_COMMENTS_CHARS)
  })
})
