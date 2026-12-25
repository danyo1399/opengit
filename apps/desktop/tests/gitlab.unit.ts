import { describe, expect, it } from 'vitest'
import { gitlabHostOf, gitlabPage, gitlabRepo, mergeRequestListArgs, mergeRequestQuery, type GitLabQuery } from '../src/shared/gitlab'
import { gitlabIssueDeleteArgs, gitlabUploadArgs, issueUpdateCalls, parseGitLabUploadUrl, parseGlabHosts, resolveGitLabUploadUrls, toIssue, toIssueDetails, toPullRequest } from '../src/main/gitlab'

describe('gitlabRepo', () => {
  it('names a repository anywhere on GitLab by its full address, from the HTTPS, SSH or git form of it', () => {
    expect(gitlabRepo('https://gitlab.com/acme/widget.git')).toBe('https://gitlab.com/acme/widget')
    expect(gitlabRepo('https://gitlab.com/groups/acme/widget/')).toBe('https://gitlab.com/groups/acme/widget')
    expect(gitlabRepo('git@gitlab.com:acme/widget.git')).toBe('https://gitlab.com/acme/widget')
    expect(gitlabRepo('ssh://git@gitlab.example.com:2222/acme/widget.git')).toBe('https://gitlab.example.com/acme/widget')
    expect(gitlabRepo('  https://GitLab.com/Acme/Widget.GIT  ')).toBe('https://gitlab.com/Acme/Widget')
    expect(gitlabHostOf('https://gitlab.example.com/acme/widget')).toBe('gitlab.example.com')
    expect(gitlabPage('https://gitlab.com/acme/widget', 'merge_requests')).toBe('https://gitlab.com/acme/widget/-/merge_requests')
  })

  it('names none where there is no repository, and none on GitHub, whatever server it is on', () => {
    expect(gitlabRepo('https://gitlab.com/acme')).toBeNull()
    expect(gitlabRepo('/repos/demo.git')).toBeNull()
    expect(gitlabRepo('')).toBeNull()
    expect(gitlabRepo('https://github.com/octocat/demo.git')).toBeNull()
    expect(gitlabRepo('git@github.com:octocat/demo.git')).toBeNull()
    // A server of its own, that is not known for GitHub: named, and it counts as GitLab only once glab says so.
    expect(gitlabRepo('https://gitlab.example.com/acme/widget.git')).toBe('https://gitlab.example.com/acme/widget')
  })
})

describe('mergeRequestQuery', () => {
  const args = (filter: string, kind: 'mr' | 'issue' = 'mr'): GitLabQuery => mergeRequestQuery(filter, kind)

  it('searches bare words for in titles and descriptions, and lists the open ones', () => {
    expect(args('')).toEqual({ state: 'opened', args: [], search: '', unsupported: [] })
    expect(args('  adds feature   X ')).toEqual({ state: 'opened', args: [], search: 'adds feature X', unsupported: [] })
    expect(args('"needs review" login')).toEqual({ state: 'opened', args: [], search: 'needs review login', unsupported: [] })
  })

  it("takes GitLab's filter bar as it writes it, an attribute, an operator and a value", () => {
    expect(args('Label = bug')).toEqual({ state: 'opened', args: ['--label', 'bug'], search: '', unsupported: [] })
    expect(args('Assignee=@me')).toEqual({ state: 'opened', args: ['--assignee', '@me'], search: '', unsupported: [] })
    expect(args('Status = merged')).toEqual({ state: 'merged', args: [], search: '', unsupported: [] })
    expect(args('state=closed')).toEqual({ state: 'closed', args: [], search: '', unsupported: [] })
    expect(args('Status = all')).toEqual({ state: 'all', args: [], search: '', unsupported: [] })
    expect(args('Milestone = "Version 1.0" Author = ada draft = yes')).toEqual({
      state: 'opened',
      args: ['--milestone', 'Version 1.0', '--author', 'ada', '--draft'],
      search: '',
      unsupported: [],
    })
    expect(args('Label = "needs review"')).toEqual({ state: 'opened', args: ['--label', 'needs review'], search: '', unsupported: [] })
    expect(args("source-branch=feature/x target_branch = main")).toEqual({ state: 'opened', args: ['--source-branch', 'feature/x', '--target-branch', 'main'], search: '', unsupported: [] })
    expect(args('Created after = 2026-10-01T00:00:00Z')).toEqual({ state: 'opened', args: ['--created-after', '2026-10-01T00:00:00Z'], search: '', unsupported: [] })
  })

  it('reads the older spelling, where the attribute and its value are joined by a colon', () => {
    expect(args('label:bug assignee:@me')).toEqual({ state: 'opened', args: ['--label', 'bug', '--assignee', '@me'], search: '', unsupported: [] })
    expect(args('label:~"needs review"')).toEqual({ state: 'opened', args: ['--label', 'needs review'], search: '', unsupported: [] })
    expect(args('milestone:"Version 1.0"')).toEqual({ state: 'opened', args: ['--milestone', 'Version 1.0'], search: '', unsupported: [] })
    expect(args('state:merged')).toEqual({ state: 'merged', args: [], search: '', unsupported: [] })
  })

  it('asks for what is not, where the tool can be asked; and says where it cannot', () => {
    expect(args('Label != bug')).toEqual({ state: 'opened', args: ['--not-label', 'bug'], search: '', unsupported: [] })
    expect(args('-label:bug')).toEqual({ state: 'opened', args: ['--not-label', 'bug'], search: '', unsupported: [] })
    // Of merge requests the tool cannot be asked for who is not assigned.
    expect(args('Assignee != ada')).toEqual({ state: 'opened', args: [], search: '', unsupported: ['Assignee'] })
    expect(args('Assignee != ada', 'issue')).toEqual({ state: 'opened', args: ['--not-assignee', 'ada'], search: '', unsupported: [] })
    expect(args('Milestone != v1')).toEqual({ state: 'opened', args: [], search: '', unsupported: ['Milestone'] })
    expect(args('Status != closed')).toEqual({ state: 'opened', args: [], search: '', unsupported: [] })
  })

  it('names what GitLab’s lists filter by but the tool has no option for, and keeps anything else as the text to search for', () => {
    expect(args('Epic = 42 weight = 3 login')).toEqual({ state: 'opened', args: [], search: 'login', unsupported: ['Epic', 'Weight'] })
    expect(args('Epic = 42 Epic = 43')).toEqual({ state: 'opened', args: [], search: '', unsupported: ['Epic'] })
    // No attribute GitLab's lists know: a search for the words as typed.
    expect(args('x = 5 fix: login http://example.com a=b')).toEqual({ state: 'opened', args: [], search: 'x = 5 fix: login http://example.com a=b', unsupported: [] })
  })

  it('differs between merge requests and issues, as the lists do', () => {
    expect(args('Reviewer = ada')).toEqual({ state: 'opened', args: ['--reviewer', 'ada'], search: '', unsupported: [] })
    expect(args('Reviewer = ada', 'issue')).toEqual({ state: 'opened', args: [], search: '', unsupported: ['Reviewer'] })
    expect(args('Draft = yes', 'issue')).toEqual({ state: 'opened', args: [], search: '', unsupported: ['Draft'] })
    expect(args('Confidential = yes', 'issue')).toEqual({ state: 'opened', args: ['--confidential'], search: '', unsupported: [] })
    // The others cannot be asked for: the flag is for the confidential ones alone.
    expect(args('Confidential = no', 'issue')).toEqual({ state: 'opened', args: [], search: '', unsupported: ['Confidential'] })
    // An issue is not merged; it is closed.
    expect(args('Status = merged', 'issue')).toEqual({ state: 'closed', args: [], search: '', unsupported: [] })
    expect(args('Source branch = feature/x', 'issue')).toEqual({ state: 'opened', args: [], search: '', unsupported: ['Source branch'] })
  })

  it('takes yes and no for a draft each way round, and nothing else', () => {
    expect(args('Draft = no')).toEqual({ state: 'opened', args: ['--not-draft'], search: '', unsupported: [] })
    expect(args('Draft != yes')).toEqual({ state: 'opened', args: ['--not-draft'], search: '', unsupported: [] })
    expect(args('Draft != no')).toEqual({ state: 'opened', args: ['--draft'], search: '', unsupported: [] })
    expect(args('WIP = true')).toEqual({ state: 'opened', args: ['--draft'], search: '', unsupported: [] })
    expect(args('wip:false')).toEqual({ state: 'opened', args: ['--not-draft'], search: '', unsupported: [] })
    expect(args('Draft = maybe')).toEqual({ state: 'opened', args: [], search: '', unsupported: ['Draft'] })
  })

  it('ends in the arguments glab takes', () => {
    expect(mergeRequestListArgs('https://gitlab.com/acme/widget', 'mr', args('Label = bug Status = merged "adds feature"'))).toEqual([
      'mr',
      'list',
      '--repo',
      'https://gitlab.com/acme/widget',
      '--output',
      'json',
      '--per-page',
      '50',
      '--merged',
      '--search',
      'adds feature',
      '--label',
      'bug',
    ])
    expect(mergeRequestListArgs('https://gitlab.com/acme/widget', 'issue', args('', 'issue'))).toEqual([
      'issue',
      'list',
      '--repo',
      'https://gitlab.com/acme/widget',
      '--output',
      'json',
      '--per-page',
      '50',
    ])
  })

  it('supports defaultState override for issue searches', () => {
    expect(mergeRequestQuery('button', 'issue', { defaultState: 'all' })).toEqual({
      state: 'all',
      args: [],
      search: 'button',
      unsupported: [],
    })
    expect(mergeRequestQuery('Label = bug', 'issue', { defaultState: 'all' })).toEqual({
      state: 'all',
      args: ['--label', 'bug'],
      search: '',
      unsupported: [],
    })
    expect(mergeRequestQuery('status = opened button', 'issue', { defaultState: 'all' })).toEqual({
      state: 'opened',
      args: [],
      search: 'button',
      unsupported: [],
    })
    expect(mergeRequestQuery('status = closed button', 'issue', { defaultState: 'all' })).toEqual({
      state: 'closed',
      args: [],
      search: 'button',
      unsupported: [],
    })
    expect(mergeRequestQuery('button', 'issue')).toEqual({
      state: 'opened',
      args: [],
      search: 'button',
      unsupported: [],
    })
  })
})

describe('what glab answers', () => {
  it('names the servers it is signed in to, and as who; none where it is not', () => {
    const hosts = parseGlabHosts(
      JSON.stringify({
        hosts: [
          { host: 'gitlab.com', state: 'success', user: 'ada', api_endpoint: 'https://gitlab.com/api/v4' },
          { host: 'GitLab.Example.com', state: 'success', user: 'ada-at-work' },
          { host: 'gitlab.other.example', state: 'error', error: 'token expired' },
          { host: 'gitlab.no-user.example', state: 'success' },
        ],
      }),
    )
    expect([...hosts]).toEqual([
      ['gitlab.com', 'ada'],
      ['gitlab.example.com', 'ada-at-work'],
      ['gitlab.other.example', null],
      ['gitlab.no-user.example', null],
    ])
    expect([...parseGlabHosts('{"hosts": []}')]).toEqual([])
    expect([...parseGlabHosts('not logged in to any GitLab hosts')]).toEqual([])
    expect([...parseGlabHosts('{"hosts": "nope"}')]).toEqual([])
  })

  it('reads a merge request as the pull request it is to the app', () => {
    const ada = { username: 'ada', name: 'Ada Lovelace', avatar_url: 'https://gitlab.com/uploads/ada.png' }
    expect(
      toPullRequest(
        {
          iid: 7,
          title: 'Answer the question',
          state: 'opened',
          draft: false,
          description: 'It answers.',
          author: { username: 'linus' },
          assignees: [],
          reviewers: [ada],
          labels: ['bug'],
          source_branch: 'feature/answer',
          target_branch: 'main',
          sha: '1'.repeat(40),
          created_at: '2026-11-01T10:00:00Z',
          updated_at: '2026-11-02T10:00:00Z',
          web_url: 'https://gitlab.com/acme/widget/-/merge_requests/7',
          detailed_merge_status: 'mergeable',
          has_conflicts: false,
          head_pipeline: { status: 'success' },
        },
        'ada',
      ),
    ).toEqual({
      number: 7,
      title: 'Answer the question',
      body: 'It answers.',
      state: 'open',
      draft: false,
      author: 'linus',
      authorAvatarUrl: '',
      // The project on each end, by its path, as the Launchpad knows the repository by it.
      head: { label: 'feature/answer', ref: 'feature/answer', sha: '1'.repeat(40), repo: 'acme/widget' },
      base: { label: 'main', ref: 'main', sha: '', repo: 'acme/widget' },
      url: 'https://gitlab.com/acme/widget/-/merge_requests/7',
      createdAt: Date.parse('2026-11-01T10:00:00Z'),
      updatedAt: Date.parse('2026-11-02T10:00:00Z'),
      isAuthor: false,
      isReviewer: true,
      reviewDecision: '',
      mergeable: 'MERGEABLE',
      checks: 'SUCCESS',
      additions: 0,
      deletions: 0,
      changedFiles: 0,
      labels: ['bug'],
      collaborators: [{ login: 'ada', avatarUrl: 'https://gitlab.com/uploads/ada.png' }],
      hasReviewers: true,
    })
  })

  it('tells a conflict, a draft, a failing or running pipeline, and a merged request; and what it does not say', () => {
    const base = {
      iid: 1,
      title: 'T',
      state: 'opened',
      source_branch: 'a',
      target_branch: 'main',
      created_at: '2026-11-01T10:00:00Z',
      updated_at: '2026-11-01T10:00:00Z',
      web_url: 'https://gitlab.com/acme/widget/-/merge_requests/1',
    }
    expect(toPullRequest({ ...base, has_conflicts: true, detailed_merge_status: 'mergeable' }, '').mergeable).toBe('CONFLICTING')
    expect(toPullRequest({ ...base, detailed_merge_status: 'ci_must_pass' }, '').mergeable).toBe('UNKNOWN')
    expect(toPullRequest({ ...base, draft: true }, '').draft).toBe(true)
    expect(toPullRequest({ ...base, state: 'merged' }, '').state).toBe('merged')
    expect(toPullRequest({ ...base, state: 'closed' }, '').state).toBe('closed')
    expect(toPullRequest({ ...base, head_pipeline: { status: 'failed' } }, '').checks).toBe('FAILURE')
    expect(toPullRequest({ ...base, head_pipeline: { status: 'running' } }, '').checks).toBe('PENDING')
    expect(toPullRequest({ ...base, pipeline: { status: 'pending' } }, '').checks).toBe('PENDING')
    expect(toPullRequest({ ...base, pipeline: { status: 'skipped' } }, '').checks).toBe('NONE')
    expect(toPullRequest({ ...base }, '').checks).toBe('NONE')
    expect(toPullRequest({ ...base, author: null }, 'ada').isAuthor).toBe(false)
    expect(toPullRequest({ ...base }, 'ada').author).toBe('unknown')
  })

  it('reads an issue with its description and the comments under it, leaving GitLab’s own bookkeeping out', () => {
    const issue = {
      iid: 3,
      title: 'Nothing works',
      state: 'opened',
      description: 'It does not.\n\n- [ ] reproduce',
      author: { username: 'linus' },
      assignees: [{ username: 'ada' }],
      labels: ['bug'],
      created_at: '2026-11-01T09:00:00Z',
      updated_at: '2026-11-20T10:00:00Z',
      closed_at: null,
      web_url: 'https://gitlab.com/acme/widget/-/issues/3',
      Notes: [
        { id: 100, body: 'Can you share the log?', author: { username: 'linus' }, created_at: '2026-11-02T10:00:00Z' },
        { id: 101, body: 'changed the description', author: { username: 'linus' }, created_at: '2026-11-02T10:05:00Z', system: true },
        { id: 102, body: 'Here it is.', author: { username: 'ada' }, created_at: '2026-11-03T10:00:00Z', system: false },
      ],
    }
    expect(toIssue(issue)).toEqual({
      number: 3,
      title: 'Nothing works',
      state: 'open',
      stateReason: null,
      author: 'linus',
      authorAvatarUrl: '',
      url: 'https://gitlab.com/acme/widget/-/issues/3',
      createdAt: Date.parse('2026-11-01T09:00:00Z'),
      updatedAt: Date.parse('2026-11-20T10:00:00Z'),
      labels: ['bug'],
      assignees: ['ada'],
    })
    expect(toIssueDetails(issue, 'ada')).toMatchObject({
      body: 'It does not.\n\n- [ ] reproduce',
      isAuthor: false,
      isAssignee: true,
      comments: [
        { author: 'linus', createdAt: Date.parse('2026-11-02T10:00:00Z'), body: 'Can you share the log?', url: 'https://gitlab.com/acme/widget/-/issues/3#note_100' },
        { author: 'ada', createdAt: Date.parse('2026-11-03T10:00:00Z'), body: 'Here it is.', url: 'https://gitlab.com/acme/widget/-/issues/3#note_102' },
      ],
    })
    expect(toIssue({ ...issue, state: 'closed', closed_at: '2026-11-21T10:00:00Z' }).state).toBe('closed')
    // Without its notes asked for, none.
    expect(toIssueDetails({ ...issue, Notes: undefined }, 'ada').comments).toEqual([])
  })

  it('builds glab issue update invocations for title, description, labels, and assignees', () => {
    expect(() => issueUpdateCalls('https://gitlab.com/acme/widget', 7, { title: '  ' }, { labels: [], assignees: [] })).toThrow(
      'Issue title cannot be empty.',
    )

    expect(
      issueUpdateCalls(
        'https://gitlab.com/acme/widget',
        7,
        { title: 'Renamed', body: 'New body', labels: ['ui', 'bug'], assignees: ['ada', 'grace'] },
        { labels: ['bug', 'stale'], assignees: ['ada'] },
      ),
    ).toEqual([
      [
        'issue',
        'update',
        '7',
        '--repo',
        'https://gitlab.com/acme/widget',
        '--title',
        'Renamed',
        '--description',
        'New body',
        '--label',
        'ui',
        '--unlabel',
        'stale',
        '--assignee',
        'grace',
      ],
    ])

    // Replacing assignees when one is removed emits --unassign first, then assigns the target list.
    expect(
      issueUpdateCalls('https://gitlab.com/acme/widget', 7, { assignees: ['grace'] }, { labels: [], assignees: ['ada', 'linus'] }),
    ).toEqual([
      ['issue', 'update', '7', '--repo', 'https://gitlab.com/acme/widget', '--unassign'],
      ['issue', 'update', '7', '--repo', 'https://gitlab.com/acme/widget', '--assignee', 'grace'],
    ])

    // Clearing all assignees emits --unassign once.
    expect(
      issueUpdateCalls('https://gitlab.com/acme/widget', 7, { assignees: [] }, { labels: [], assignees: ['ada'] }),
    ).toEqual([['issue', 'update', '7', '--repo', 'https://gitlab.com/acme/widget', '--unassign']])

    // No-op when nothing changed.
    expect(issueUpdateCalls('https://gitlab.com/acme/widget', 7, { labels: ['bug'] }, { labels: ['bug'], assignees: [] })).toEqual([])
  })

  it('builds glab upload arguments, parses upload URLs, and resolves relative upload paths on GitLab issues', () => {
    expect(gitlabUploadArgs('https://gitlab.com/acme/widget', '/tmp/shot.png')).toEqual([
      'api',
      '--method',
      'POST',
      'projects/acme%2Fwidget/uploads',
      '--form',
      'file=@/tmp/shot.png',
    ])
    expect(gitlabUploadArgs('https://gitlab.example.com/group/sub/widget', '/tmp/shot.png')).toEqual([
      'api',
      '--hostname',
      'gitlab.example.com',
      '--method',
      'POST',
      'projects/group%2Fsub%2Fwidget/uploads',
      '--form',
      'file=@/tmp/shot.png',
    ])

    expect(parseGitLabUploadUrl('{"url":"/uploads/abc123/shot.png","markdown":"![shot](/uploads/abc123/shot.png)"}')).toBe('/uploads/abc123/shot.png')
    expect(parseGitLabUploadUrl('{"full_path":"/-/project/42/uploads/abc/shot.png"}')).toBe('/-/project/42/uploads/abc/shot.png')
    expect(parseGitLabUploadUrl('{"markdown":"![shot](/uploads/xyz/shot.png)"}')).toBe('/uploads/xyz/shot.png')
    expect(() => parseGitLabUploadUrl('{}')).toThrow(/did not return an upload URL/i)

    expect(
      resolveGitLabUploadUrls(
        'One: ![a](/uploads/hash/a.png)\nTwo: ![b](/-/project/42/uploads/hash/b.png)\nExt: ![c](https://example.com/c.png)',
        'https://gitlab.com/acme/widget/-/issues/8',
      ),
    ).toBe(
      'One: ![a](https://gitlab.com/acme/widget/uploads/hash/a.png)\nTwo: ![b](https://gitlab.com/-/project/42/uploads/hash/b.png)\nExt: ![c](https://example.com/c.png)',
    )

    const details = toIssueDetails(
      {
        iid: 8,
        title: 'Screenshot issue',
        state: 'opened',
        description: '![shot](/uploads/hash/shot.png)',
        created_at: '2026-12-14T00:00:00Z',
        updated_at: '2026-12-14T00:00:00Z',
        web_url: 'https://gitlab.com/acme/widget/-/issues/8',
      },
      'ada',
    )
    expect(details.body).toBe('![shot](https://gitlab.com/acme/widget/uploads/hash/shot.png)')
  })

  it('builds glab api DELETE arguments for deleting project issues on gitlab.com and self-hosted hosts', () => {
    expect(gitlabIssueDeleteArgs('https://gitlab.com/acme/widget', 7)).toEqual([
      'api',
      '--method',
      'DELETE',
      'projects/acme%2Fwidget/issues/7',
    ])
    expect(gitlabIssueDeleteArgs('https://gitlab.example.com/group/sub/widget', 42)).toEqual([
      'api',
      '--hostname',
      'gitlab.example.com',
      '--method',
      'DELETE',
      'projects/group%2Fsub%2Fwidget/issues/42',
    ])
  })
})
