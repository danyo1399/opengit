import { describe, expect, it } from 'vitest'
import {
  buildIssueTriagePrompt,
  issueRefLabel,
  preferencesAuthHint,
  providerCliGuidance,
  providerDisplayName,
  providerItemWord,
  triageBranchForIssue,
  triageSessionName,
  uniqueBranchName,
} from '../src/shared/issueTriage'

describe('issueRefLabel and triageSessionName', () => {
  it('formats numeric issues, Jira keys, Trello ids, and empty fallbacks', () => {
    expect(issueRefLabel({ number: 21 })).toBe('#21')
    expect(issueRefLabel({ number: 7, key: 'TEAM-7' })).toBe('TEAM-7')
    expect(issueRefLabel({ number: 0, id: 'abc123' })).toBe('abc123')
    expect(issueRefLabel({ number: 0 })).toBe('issue')

    expect(triageSessionName({ number: 21 })).toBe('Triage #21')
    expect(triageSessionName({ number: 7, key: 'TEAM-7' })).toBe('Triage TEAM-7')
  })
})

describe('triageBranchForIssue', () => {
  it('generates clean branch names for numeric issues, Jira keys, and Trello cards', () => {
    expect(triageBranchForIssue({ number: 21 })).toBe('triage-issue-21')
    expect(triageBranchForIssue({ number: 123, key: 'TEAM-123' })).toBe('triage-team-123')
    expect(triageBranchForIssue({ number: 0, key: 'cArD9x' })).toBe('triage-card9x')
    expect(triageBranchForIssue({ number: 0, id: '65f9a8b7c6d5e4f3a2b10000' })).toBe('triage-65f9a8b7c6d5e4f3a2b10000')
    expect(triageBranchForIssue({ number: 0, key: '!!!' })).toBe('triage-issue')
    expect(triageBranchForIssue({ number: 0 })).toBe('triage-issue')
  })
})

describe('uniqueBranchName', () => {
  it('returns the base name when available and appends incrementing suffixes on collisions', () => {
    expect(uniqueBranchName('triage-issue-21', ['main', 'feature'])).toBe('triage-issue-21')
    expect(uniqueBranchName('triage-issue-21', ['main', 'Triage-Issue-21'])).toBe('triage-issue-21-2')
    expect(
      uniqueBranchName('triage-team-7', ['triage-team-7', 'triage-team-7-2', 'TRIAGE-TEAM-7-3']),
    ).toBe('triage-team-7-4')
  })
})

describe('providerDisplayName and providerItemWord', () => {
  it('maps every supported issue provider to its UI label and item noun', () => {
    expect(providerDisplayName('github')).toBe('GitHub')
    expect(providerDisplayName('gitlab')).toBe('GitLab')
    expect(providerDisplayName('azure')).toBe('Azure DevOps')
    expect(providerDisplayName('jira')).toBe('Jira')
    expect(providerDisplayName('trello')).toBe('Trello')

    expect(providerItemWord('github')).toBe('issue')
    expect(providerItemWord('gitlab')).toBe('issue')
    expect(providerItemWord('azure')).toBe('work item')
    expect(providerItemWord('jira')).toBe('work item')
    expect(providerItemWord('trello')).toBe('card')
  })
})

describe('buildIssueTriagePrompt and providerCliGuidance', () => {
  const baseIssue = {
    number: 21,
    title: 'Send issue to agent',
    url: 'https://github.com/danyo1399/opengit/issues/21',
    state: 'open' as const,
    labels: ['enhancement', 'ui'],
  }

  it('includes GitHub metadata, comments count, and gh CLI instructions (standard and GHES)', () => {
    const prompt = buildIssueTriagePrompt({
      issue: baseIssue,
      provider: 'github',
      repoSlug: 'danyo1399/opengit',
      details: {
        body: 'Details',
        comments: [{ author: 'ada', createdAt: 1, body: 'hi', url: '' }],
      },
    })
    expect(prompt).toContain('Triage and refine this GitHub issue (#21): Send issue to agent')
    expect(prompt).toContain('URL: https://github.com/danyo1399/opengit/issues/21')
    expect(prompt).toContain('Labels: enhancement, ui')
    expect(prompt).toContain('Existing comments: 1')
    expect(prompt).toContain('gh issue view 21 --repo danyo1399/opengit')
    expect(prompt).toContain('gh issue comment 21 --repo danyo1399/opengit')
    expect(prompt).toContain('gh issue edit 21 --repo danyo1399/opengit')

    const ghes = providerCliGuidance('github', baseIssue, 'ghe.example.com/acme/widget')
    expect(ghes).toContain('--repo ghe.example.com/acme/widget')
  })

  it('generates provider-specific prompts for GitLab, Azure DevOps, Jira, and Trello', () => {
    const gitlabPrompt = buildIssueTriagePrompt({
      issue: { number: 9, title: 'Fix CI', url: 'https://gitlab.com/acme/web/-/issues/9', state: 'open', labels: [] },
      provider: 'gitlab',
      repoSlug: 'gitlab.com/acme/web',
    })
    expect(gitlabPrompt).toContain('GitLab issue (#9): Fix CI')
    expect(gitlabPrompt).toContain('glab issue view 9 -R gitlab.com/acme/web')
    expect(gitlabPrompt).toContain('glab issue note 9 -R gitlab.com/acme/web')

    const azurePrompt = buildIssueTriagePrompt({
      issue: { number: 42, title: 'Board item', url: 'https://dev.azure.com/acme/proj/_workitems/edit/42', state: 'open', labels: [] },
      provider: 'azure',
    })
    expect(azurePrompt).toContain('Azure DevOps work item (#42): Board item')
    expect(azurePrompt).toContain('az boards work-item show --id 42')
    expect(azurePrompt).toContain('az boards work-item update --id 42')

    const jiraPrompt = buildIssueTriagePrompt({
      issue: { number: 7, key: 'TEAM-7', title: 'Nothing works', url: 'https://acme.atlassian.net/browse/TEAM-7', state: 'open', labels: ['bug'] },
      provider: 'jira',
    })
    expect(jiraPrompt).toContain('Jira work item (TEAM-7): Nothing works')
    expect(jiraPrompt).toContain('acli jira workitem view TEAM-7')
    expect(jiraPrompt).toContain('acli jira workitem comment create --key TEAM-7')

    const trelloPrompt = buildIssueTriagePrompt({
      issue: { number: 0, key: 'card123', id: '65f9a8b7', title: 'Refine board card', url: 'https://trello.com/c/card123', state: 'open', labels: [] },
      provider: 'trello',
    })
    expect(trelloPrompt).toContain('Trello card (card123): Refine board card')
    expect(trelloPrompt).toContain('$TRELLO_API_KEY')
    expect(trelloPrompt).toContain('$TRELLO_TOKEN')
  })
})

describe('preferencesAuthHint', () => {
  it('returns an inline auth hint only when the provider uses Preferences tokens', () => {
    expect(preferencesAuthHint('github', false)).toBeUndefined()
    expect(preferencesAuthHint('jira', false)).toBeUndefined()
    expect(preferencesAuthHint('azure', false)).toBeUndefined()

    expect(preferencesAuthHint('github', true)).toContain('gh auth login')
    expect(preferencesAuthHint('jira', true)).toContain('acli jira auth login')
    expect(preferencesAuthHint('azure', true)).toContain('az login')
    expect(preferencesAuthHint('gitlab', true)).toBeUndefined()
    expect(preferencesAuthHint('trello', true)).toBeUndefined()
  })
})
