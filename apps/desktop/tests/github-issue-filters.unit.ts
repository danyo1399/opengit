import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { githubFilteredIssuesPage, issueQuery } from '../src/shared/github'
import {
  nextDuplicateFilterName,
  normalizeGitHubFilterRepoKey,
  normalizeGitHubIssueFiltersDocument,
  tokenizeGitHubFilterQuery,
  validateGitHubIssueFilterName,
  validateGitHubIssueFilterQuery,
} from '../src/shared/githubIssueFilters'
import { createGitHubIssueFilterStore, GITHUB_ISSUE_FILTERS_FILE } from '../src/main/githubIssueFilters'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'opengit-issue-filters-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('normalizeGitHubFilterRepoKey', () => {
  it('lowercases and trims leading/trailing slashes for github.com and Enterprise slugs', () => {
    expect(normalizeGitHubFilterRepoKey('OctoCat/Demo')).toBe('octocat/demo')
    expect(normalizeGitHubFilterRepoKey('  /GHE.example.com/Org/Repo/  ')).toBe('ghe.example.com/org/repo')
  })
})

describe('tokenizeGitHubFilterQuery', () => {
  it('keeps double-quoted values intact and rejects unclosed quotes', () => {
    expect(tokenizeGitHubFilterQuery('label:"good first issue" "exact phrase" -labels:"help wanted",bug')).toEqual({
      tokens: ['label:"good first issue"', '"exact phrase"', '-labels:"help wanted",bug'],
    })
    expect(tokenizeGitHubFilterQuery('label:"unclosed')).toEqual({
      tokens: [],
      error: 'Unclosed quote in filter query.',
    })
  })
})

describe('validateGitHubIssueFilterQuery', () => {
  it('accepts blank queries, GitHub search operators, and saved-filter aliases', () => {
    expect(validateGitHubIssueFilterQuery('')).toEqual({ valid: true })
    expect(validateGitHubIssueFilterQuery('   ')).toEqual({ valid: true })
    expect(
      validateGitHubIssueFilterQuery(
        'assignee:@me creator:linus mentioned:ada state:closed milestone:* labels:"help wanted",bug since:2024-01-15 sort:updated direction:asc',
      ),
    ).toEqual({ valid: true })
    expect(validateGitHubIssueFilterQuery('since:2019-12-14T19:20:16Z assignee:none milestone:"Version 2" -label:wontfix')).toEqual({
      valid: true,
    })
    expect(validateGitHubIssueFilterQuery('since:2019-12-14T12:20:16-07:00 is:pinned no:assignee "crash on launch"')).toEqual({
      valid: true,
    })
    expect(validateGitHubIssueFilterQuery('sort:reactions-+1-desc free words')).toEqual({ valid: true })
  })

  it('rejects malformed queries, invalid values, and unknown operators with clear errors', () => {
    expect(validateGitHubIssueFilterQuery('label:"bug')).toEqual({
      valid: false,
      error: 'Unclosed quote in filter query.',
    })
    expect(validateGitHubIssueFilterQuery('unknownop:foo').valid).toBe(false)
    expect(validateGitHubIssueFilterQuery('label:').valid).toBe(false)
    expect(validateGitHubIssueFilterQuery('label:""').valid).toBe(false)
    expect(validateGitHubIssueFilterQuery('state:merged').valid).toBe(false)
    expect(validateGitHubIssueFilterQuery('-state:open').valid).toBe(false)
    expect(validateGitHubIssueFilterQuery('direction:sideways').valid).toBe(false)
    expect(validateGitHubIssueFilterQuery('-direction:asc').valid).toBe(false)
    expect(validateGitHubIssueFilterQuery('sort:unknown').valid).toBe(false)
    expect(validateGitHubIssueFilterQuery('since:2024-02-31').valid).toBe(false)
    expect(validateGitHubIssueFilterQuery('since:2024-99-99').valid).toBe(false)
    expect(validateGitHubIssueFilterQuery('since:not-a-date').valid).toBe(false)
    expect(validateGitHubIssueFilterQuery('labels:bug,').valid).toBe(false)
    expect(validateGitHubIssueFilterQuery('labels:,bug').valid).toBe(false)
    expect(validateGitHubIssueFilterQuery('no:anything').valid).toBe(false)
    expect(validateGitHubIssueFilterQuery(':value').valid).toBe(false)
  })
})

describe('issueQuery translation and GitHub web URL', () => {
  it('translates saved-filter aliases into GitHub search syntax while preserving existing behavior', () => {
    expect(issueQuery('state:closed creator:linus mentioned:ada')).toEqual({
      state: 'closed',
      search: 'author:linus mentions:ada',
    })
    expect(issueQuery('assignee:none milestone:none')).toEqual({
      state: 'open',
      search: 'no:assignee no:milestone',
    })
    expect(issueQuery('labels:"help wanted",bug')).toEqual({
      state: 'open',
      search: 'label:"help wanted" label:bug',
    })
    expect(issueQuery('-labels:wontfix,"duplicate issue"')).toEqual({
      state: 'open',
      search: '-label:wontfix -label:"duplicate issue"',
    })
    expect(issueQuery('since:2024-01-15')).toEqual({
      state: 'open',
      search: 'updated:>=2024-01-15',
    })
    expect(issueQuery('sort:updated direction:asc')).toEqual({
      state: 'open',
      search: 'sort:updated-asc',
    })
    expect(issueQuery('direction:asc')).toEqual({
      state: 'open',
      search: 'sort:created-asc',
    })
    expect(issueQuery('sort:comments')).toEqual({
      state: 'open',
      search: 'sort:comments-desc',
    })
    expect(issueQuery('milestone:"Version 2" sort:created-asc -author:guy')).toEqual({
      state: 'open',
      search: 'milestone:"Version 2" sort:created-asc -author:guy',
    })
  })

  it('builds filtered GitHub issues page URLs for github.com and Enterprise hosts', () => {
    expect(githubFilteredIssuesPage('octocat/demo', '')).toBe('https://github.com/octocat/demo/issues')
    expect(githubFilteredIssuesPage('octocat/demo', 'state:closed label:bug')).toBe(
      'https://github.com/octocat/demo/issues?q=is%3Aissue%20is%3Aclosed%20label%3Abug',
    )
    expect(githubFilteredIssuesPage('ghe.example.com/octocat/demo', 'state:all')).toBe(
      'https://ghe.example.com/octocat/demo/issues?q=is%3Aissue',
    )
  })
})

describe('filter naming helpers and document normalization', () => {
  const existing = [
    { id: '1', name: 'Bugs', query: 'label:bug' },
    { id: '2', name: 'Bugs (copy)', query: 'label:bug' },
  ]

  it('validates empty, overly long, and duplicate names case-insensitively', () => {
    expect(validateGitHubIssueFilterName('', existing)).toBe('Enter a name for this filter.')
    expect(validateGitHubIssueFilterName('a'.repeat(81), existing)).toBe('Filter name must be 80 characters or fewer.')
    expect(validateGitHubIssueFilterName('bugs', existing)).toBe('A filter with this name already exists.')
    expect(validateGitHubIssueFilterName('bugs', existing, '1')).toBeUndefined()
    expect(validateGitHubIssueFilterName('Enhancements', existing)).toBeUndefined()
  })

  it('generates unique duplicate names', () => {
    expect(nextDuplicateFilterName('Bugs', existing)).toBe('Bugs (copy 2)')
    expect(nextDuplicateFilterName('Closed', existing)).toBe('Closed (copy)')
  })

  it('normalizes persisted documents and drops invalid entries', () => {
    const doc = normalizeGitHubIssueFiltersDocument({
      'OctoCat/Demo': [
        { id: 'a', name: ' Valid ', query: 'label:bug' },
        { id: 'a', name: 'Duplicate ID', query: '' },
        { id: 'b', name: '   ', query: '' },
        null,
      ],
      'octocat/demo': [{ id: 'c', name: 'Merged Repo Key', query: 'state:closed' }],
      empty: [{ id: '', name: 'No ID', query: '' }],
    })
    expect(doc).toEqual({
      'octocat/demo': [
        { id: 'a', name: 'Valid', query: 'label:bug' },
        { id: 'c', name: 'Merged Repo Key', query: 'state:closed' },
      ],
    })
  })
})

describe('createGitHubIssueFilterStore', () => {
  it('persists CRUD and reordering per repository across store instances, and recovers from malformed JSON', async () => {
    const dir = makeTempDir()
    const store1 = createGitHubIssueFilterStore(() => dir)

    expect(await store1.list('OctoCat/Demo')).toEqual([])

    const created1 = await store1.save('OctoCat/Demo', { name: 'Closed Bugs', query: 'state:closed label:bug' })
    expect(created1.filter.name).toBe('Closed Bugs')
    expect(created1.filters).toHaveLength(1)

    const created2 = await store1.save('octocat/demo', { name: 'Unassigned', query: 'assignee:none' })
    expect(created2.filters).toHaveLength(2)

    // Isolated by repository.
    await store1.save('octocat/other', { name: 'Other Repo', query: 'label:docs' })
    expect((await store1.list('octocat/demo')).map((item) => item.name)).toEqual(['Closed Bugs', 'Unassigned'])
    expect((await store1.list('octocat/other')).map((item) => item.name)).toEqual(['Other Repo'])

    // Edit existing filter.
    await store1.save('octocat/demo', { id: created1.filter.id, name: 'Closed Triage', query: 'state:closed' })
    expect(await store1.list('octocat/demo')).toEqual([
      { id: created1.filter.id, name: 'Closed Triage', query: 'state:closed' },
      { id: created2.filter.id, name: 'Unassigned', query: 'assignee:none' },
    ])

    // Reorder filters.
    await store1.reorder('octocat/demo', [created2.filter.id, created1.filter.id])
    expect((await store1.list('octocat/demo')).map((item) => item.id)).toEqual([created2.filter.id, created1.filter.id])

    // Fresh store instance reads the same file from disk.
    const store2 = createGitHubIssueFilterStore(() => dir)
    expect((await store2.list('OCTOCAT/DEMO')).map((item) => item.name)).toEqual(['Unassigned', 'Closed Triage'])

    // Validation errors reject without corrupting stored filters.
    await expect(store2.save('octocat/demo', { name: 'unassigned', query: '' })).rejects.toThrow(/already exists/)
    await expect(store2.save('octocat/demo', { name: 'Bad', query: 'unknown:1' })).rejects.toThrow(/Unknown operator/)

    // Remove cleans up empty repo entries on disk.
    await store2.remove('octocat/demo', created1.filter.id)
    await store2.remove('octocat/demo', created2.filter.id)
    expect(await store2.list('octocat/demo')).toEqual([])
    const persisted = JSON.parse(readFileSync(join(dir, GITHUB_ISSUE_FILTERS_FILE), 'utf8')) as Record<string, unknown>
    expect('octocat/demo' in persisted).toBe(false)
    expect('octocat/other' in persisted).toBe(true)

    // Malformed JSON recovers gracefully.
    writeFileSync(join(dir, GITHUB_ISSUE_FILTERS_FILE), '{not-valid-json', 'utf8')
    expect(await store2.list('octocat/other')).toEqual([])
  })
})
