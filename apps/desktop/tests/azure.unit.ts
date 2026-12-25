import { describe, expect, it } from 'vitest'
import { azurePullRequestPage, azureRepo, azureSlug, azureWorkItemPage, parseAzureIssueFilter, pullRequestListArgs, pullRequestQuery, workItemQuery } from '../src/shared/azure'
import { decodeEntities, htmlToMarkdown } from '../src/shared/html'
import { parseSignedIn, parseWorkItemComments, statesOf, statesToMoveTo, toIssue, toIssueDetails, toPullRequest, azureFailure, workItemDeleteArgs, workItemUpdateArgs } from '../src/main/azure'

describe('azureRepo', () => {
  it('names a repository by its organization, its project and its name, from each of the forms it is cloned by', () => {
    const cloud = { organization: 'https://dev.azure.com/acme', project: 'Fabrikam', repository: 'widget' }
    expect(azureRepo('https://dev.azure.com/acme/Fabrikam/_git/widget.git')).toEqual(cloud)
    expect(azureRepo('https://dev.azure.com/acme/Fabrikam/_git/widget/')).toEqual(cloud)
    expect(azureRepo('git@ssh.dev.azure.com:v3/acme/Fabrikam/widget.git')).toEqual(cloud)
    expect(azureRepo('ssh://git@ssh.dev.azure.com:22/v3/acme/Fabrikam/widget')).toEqual(cloud)
    // The older form, under the organization’s own name, with a collection before the project.
    const legacy = { organization: 'https://acme.visualstudio.com', project: 'Fabrikam', repository: 'widget' }
    expect(azureRepo('https://acme.visualstudio.com/Fabrikam/_git/widget.git')).toEqual(legacy)
    expect(azureRepo('https://acme.visualstudio.com/DefaultCollection/Fabrikam/_git/widget')).toEqual(legacy)
    expect(azureRepo('git@acme.visualstudio.com:v3/Fabrikam/widget.git')).toEqual(legacy)
    // A project written with what its spaces are escaped as.
    expect(azureRepo('https://dev.azure.com/acme/My%20Project/_git/Widget')?.project).toBe('My Project')
  })

  it('names none where the older form has a collection and then no repository of a project', () => {
    expect(azureRepo('https://acme.visualstudio.com/Fabrikam/other/widget')).toBeNull()
    expect(azureRepo('https://acme.visualstudio.com/Fabrikam/_git/other/widget')).toBeNull()
  })

  it('names none where the address names none: no project, another service, or a server of its own', () => {
    expect(azureRepo('https://dev.azure.com/acme/_git/widget')).toBeNull()
    expect(azureRepo('https://dev.azure.com/acme/Fabrikam/other/widget')).toBeNull()
    expect(azureRepo('https://github.com/octocat/demo.git')).toBeNull()
    expect(azureRepo('https://gitlab.com/acme/widget.git')).toBeNull()
    // The tool serves the service alone, not an Azure DevOps Server of one’s own.
    expect(azureRepo('https://azure.example.com/DefaultCollection/Fabrikam/_git/widget')).toBeNull()
    expect(azureRepo('/repos/demo.git')).toBeNull()
    expect(azureRepo('')).toBeNull()
  })

  it('names the page of a pull request and of a work item', () => {
    const repo = azureRepo('https://dev.azure.com/acme/My%20Project/_git/widget')!
    expect(azurePullRequestPage(repo, 7)).toBe('https://dev.azure.com/acme/My%20Project/_git/widget/pullrequest/7')
    expect(azureWorkItemPage(repo, 12)).toBe('https://dev.azure.com/acme/My%20Project/_workitems/edit/12')
    // As it is named under a list: its own address, which the pages of it follow.
    expect(azureSlug(repo)).toBe('dev.azure.com/acme/My%20Project/_git/widget')
  })
})

describe('pullRequestQuery', () => {
  it('lists the active ones, and leaves what is typed to be found in titles', () => {
    expect(pullRequestQuery('')).toEqual({ status: 'active', args: [], text: '' })
    expect(pullRequestQuery('  adds   feature ')).toEqual({ status: 'active', args: [], text: 'adds feature' })
    expect(pullRequestQuery('"needs review" login')).toEqual({ status: 'active', args: [], text: 'needs review login' })
  })

  it('takes the filters of the web list as the tool names them', () => {
    expect(pullRequestQuery('status=completed')).toEqual({ status: 'completed', args: [], text: '' })
    expect(pullRequestQuery('Status: merged')).toEqual({ status: 'completed', args: [], text: '' })
    expect(pullRequestQuery('status=abandoned')).toEqual({ status: 'abandoned', args: [], text: '' })
    expect(pullRequestQuery('status=all')).toEqual({ status: 'all', args: [], text: '' })
    expect(pullRequestQuery('source=dev target=main')).toEqual({ status: 'active', args: ['--source-branch', 'dev', '--target-branch', 'main'], text: '' })
    expect(pullRequestQuery('creator=ada reviewer=ada login')).toEqual({ status: 'active', args: ['--creator', 'ada', '--reviewer', 'ada'], text: 'login' })
    // The tool takes one value for an option: the last asked for.
    expect(pullRequestQuery('source=dev source=other')).toEqual({ status: 'active', args: ['--source-branch', 'other'], text: '' })
  })

  it('keeps as text what names no filter of the list, and reads a quoted value', () => {
    expect(pullRequestQuery('label:bug')).toEqual({ status: 'active', args: [], text: 'label:bug'})
    // Written with a space around the separator, as it might be.
    expect(pullRequestQuery('status = completed')).toEqual({ status: 'completed', args: [], text: '' })
    expect(pullRequestQuery('source: dev "needs review"')).toEqual({ status: 'active', args: ['--source-branch', 'dev'], text: 'needs review' })
    // A value that names no status is not a filter of the list: searched for as typed.
    expect(pullRequestQuery('status="in review"')).toEqual({ status: 'active', args: [], text: 'status=in review' })
    expect(pullRequestQuery('draft')).toEqual({ status: 'active', args: [], text: 'draft' })
  })

  it('ends in what is asked of the tool', () => {
    const repo = azureRepo('https://dev.azure.com/acme/Fabrikam/_git/widget')!
    expect(pullRequestListArgs(repo, pullRequestQuery('status=completed source=dev'))).toEqual([
      'repos',
      'pr',
      'list',
      '--org',
      'https://dev.azure.com/acme',
      '--project',
      'Fabrikam',
      '--repository',
      'widget',
      '--status',
      'completed',
      '--source-branch',
      'dev',
      '--top',
      '50',
      '--output',
      'json',
    ])
  })
})

describe('workItemQuery', () => {
  const columns = 'SELECT [System.Id], [System.Title], [System.State], [System.WorkItemType], [System.AssignedTo], [System.CreatedBy], [System.CreatedDate], [System.ChangedDate], [System.Tags] FROM WorkItems'
  const open = "[System.State] <> 'Closed' AND [System.State] <> 'Done' AND [System.State] <> 'Removed' AND [System.State] <> 'Completed'"
  const order = 'ORDER BY [System.ChangedDate] DESC'

  it('asks in WIQL for the project’s open work items, those assigned to the signed-in user when asked', () => {
    expect(workItemQuery({ filter: '', mine: true }, 'Fabrikam')).toBe(`${columns} WHERE [System.TeamProject] = 'Fabrikam' AND [System.AssignedTo] = @me AND ${open} ${order}`)
    expect(workItemQuery({ filter: '', mine: false }, 'Fabrikam')).toBe(`${columns} WHERE [System.TeamProject] = 'Fabrikam' AND ${open} ${order}`)
  })

  it('looks for every other word of the filter in titles across all states, and for a state when one is named', () => {
    expect(workItemQuery({ filter: 'login fails', mine: false }, 'Fabrikam')).toBe(`${columns} WHERE [System.TeamProject] = 'Fabrikam' AND [System.Title] CONTAINS 'login' AND [System.Title] CONTAINS 'fails' ${order}`)
    expect(workItemQuery({ filter: 'state=Done', mine: true }, 'Fabrikam')).toBe(`${columns} WHERE [System.TeamProject] = 'Fabrikam' AND [System.AssignedTo] = @me AND [System.State] = 'Done' ${order}`)
  })

  it('parses raw WIQL, state filter, and title search terms', () => {
    expect(parseAzureIssueFilter('')).toEqual({ isWiql: false, state: '', terms: [] })
    expect(parseAzureIssueFilter('login state=Done fails')).toEqual({ isWiql: false, state: 'Done', terms: ['login', 'fails'] })
    expect(parseAzureIssueFilter('state=Active state:Closed')).toEqual({ isWiql: false, state: 'Closed', terms: [] })
    expect(parseAzureIssueFilter('  SELECT [System.Id] FROM WorkItems')).toEqual({ isWiql: true, state: '', terms: [] })
  })

  it("doubles a quote inside a name, as WIQL asks, and leaves a query of the user's own as it is", () => {
    expect(workItemQuery({ filter: "it's", mine: false }, "O'Brien")).toContain("WHERE [System.TeamProject] = 'O''Brien' AND [System.Title] CONTAINS 'it''s'")
    const own = 'SELECT [System.Id] FROM WorkItems WHERE [System.CreatedBy] = @me'
    expect(workItemQuery({ filter: `  ${own}  `, mine: true }, 'Fabrikam')).toBe(own)
    // A word that ends in the name of a filter is a word, not a filter.
    expect(workItemQuery({ filter: 'real-estate: old state: Done', mine: false }, 'Fabrikam')).toContain(
      "AND [System.Title] CONTAINS 'real-estate:' AND [System.Title] CONTAINS 'old' AND [System.State] = 'Done'",
    )
  })
})

describe('htmlToMarkdown', () => {
  it('reads paragraphs, line breaks and emphasis, with entities as they are', () => {
    expect(htmlToMarkdown('<div><p>It does not <b>work</b> at all.<br>Not at all.</p><p>Second &amp; last &lt;one&gt;.</p></div>')).toBe(
      'It does not **work** at all.\nNot at all.\n\nSecond & last \\<one>.',
    )
    expect(decodeEntities('caf&eacute; &#65;&#x42; &copy; &unknown;')).toBe('café AB © &unknown;')
    expect(htmlToMarkdown('')).toBe('')
  })

  it('reads headings, lists in lists, rules and quotes', () => {
    expect(
      htmlToMarkdown(
        '<h2>Steps</h2><ul><li>First<ol><li>one</li><li>two</li></ol></li><li>Second</li></ul><hr /><blockquote>Said so.<br>Twice.</blockquote>',
      ),
    ).toBe('## Steps\n\n- First\n  1. one\n  2. two\n- Second\n\n---\n\n> Said so.\n> Twice.')
  })

  it('reads links and images that are of their own, code as code, and drops the rest', () => {
    expect(htmlToMarkdown('See <a href="https://example.com/a?x=1&amp;y=2">the doc</a> and <a href="/acme/Fabrikam/_git/widget">the repo</a>.')).toBe(
      'See [the doc](https://example.com/a?x=1&y=2) and the repo.',
    )
    expect(htmlToMarkdown('<img src="https://example.com/a.png" alt="shot" />')).toBe('![shot](https://example.com/a.png)')
    expect(htmlToMarkdown('<img src="/api/avatar" /><script>alert(1)</script><span style="color:red">red</span>')).toBe('red')
    expect(htmlToMarkdown('<pre><code>a &lt; b\n  &amp;&amp; c</code></pre>')).toBe('```\na < b\n  && c\n```')
    expect(htmlToMarkdown('Run <code>git status</code> for <input type="checkbox" checked disabled /> that one, <input type="checkbox" disabled> not that.')).toBe(
      'Run `git status` for [x] that one, [ ] not that.',
    )
  })

  it('keeps a list what it is, whatever its items hold: paragraphs, a line broken, a second paragraph', () => {
    expect(htmlToMarkdown('<ul><li><p>First</p></li><li><p>Second</p></li></ul>')).toBe('- First\n- Second')
    expect(htmlToMarkdown('<ol><li>One<br>continued</li><li>Two</li></ol>')).toBe('1. One\n   continued\n2. Two')
    expect(htmlToMarkdown('<ul><li>First<p>More of it</p></li><li>Second</li></ul>')).toBe('- First\n\n  More of it\n- Second')
  })

  it('reads the shapes the editor of Azure Boards writes, tables, comments and a heading in a quote', () => {
    expect(htmlToMarkdown('<div>Line one<br></div><div>Line two<br></div><div><br></div><div>After a gap</div>')).toBe('Line one\n\nLine two\n\nAfter a gap')
    expect(htmlToMarkdown('<table><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></table>')).toBe('a | b\n\nc | d')
    // A comment is not shown, whatever it holds.
    expect(htmlToMarkdown('<p>Before</p><!-- a > b --><p>After</p>')).toBe('Before\n\nAfter')
    expect(htmlToMarkdown('<blockquote><h3>Said</h3><p>So.</p></blockquote>')).toBe('> ### Said\n\n> So.')
  })
})

describe('what az answers', () => {
  const ada = { displayName: 'Ada Lovelace', id: 'ada-id', uniqueName: 'ada@example.com', imageUrl: 'https://dev.azure.com/acme/_api/_common/identityImage?id=ada-id' }
  const linus = { displayName: 'Linus T', id: 'linus-id', uniqueName: 'linus@example.com' }
  const repo = azureRepo('https://dev.azure.com/acme/Fabrikam/_git/widget')!

  it('names who is signed in, from what the service says of the connection', () => {
    expect(parseSignedIn(JSON.stringify({ authenticatedUser: { id: 'ada-id', providerDisplayName: 'Ada Lovelace', properties: { Account: { $value: 'ada@example.com' } } } }))).toEqual({
      id: 'ada-id',
      name: 'Ada Lovelace',
    })
    expect(parseSignedIn('{"authenticatedUser":{"id":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","providerDisplayName":"Anonymous"}}')).toBeNull()
    expect(parseSignedIn('[]')).toBeNull()
    expect(parseSignedIn('not json')).toBeNull()
  })

  it('reads a pull request as the app shows one, by what the service answered of a real one', () => {
    const request = {
      repository: { id: 'cc34ec63', name: 'PowerShell', project: { id: '2972bb5c', name: 'PowerShell' }, url: 'https://dev.azure.com/powershell/2972bb5c/_apis/git/repositories/cc34ec63' },
      pullRequestId: 54,
      codeReviewId: 54,
      status: 'active',
      createdBy: ada,
      creationDate: '2026-07-30T17:10:32.5304278Z',
      closedDate: '2026-07-30T17:10:35.4643215Z',
      title: 'Enable SecurityAudit attribute',
      description: 'For **all** endpoints.',
      sourceRefName: 'refs/heads/user/gardener/audit',
      targetRefName: 'refs/heads/master',
      mergeStatus: 'succeeded',
      isDraft: false,
      reviewers: [{ ...linus, isRequired: false, vote: -10 }],
      lastMergeSourceCommit: { commitId: '4683e7562c7b807034f45b46297b9299b730bb20', url: 'https://dev.azure.com/powershell/_apis/git/repositories/cc34ec63/commits/4683e75' },
      url: 'https://dev.azure.com/powershell/2972bb5c/_apis/git/repositories/cc34ec63/pullRequests/54',
    }
    expect(toPullRequest(request, repo, 'linus-id')).toEqual({
      number: 54,
      title: 'Enable SecurityAudit attribute',
      body: 'For **all** endpoints.',
      state: 'open',
      draft: false,
      author: 'Ada Lovelace',
      authorAvatarUrl: ada.imageUrl,
      // The repository on each end, by its project and its name, as the Launchpad knows it.
      head: { label: 'user/gardener/audit', ref: 'user/gardener/audit', sha: '4683e7562c7b807034f45b46297b9299b730bb20', repo: 'Fabrikam/widget' },
      base: { label: 'master', ref: 'master', sha: '', repo: 'Fabrikam/widget' },
      url: 'https://dev.azure.com/acme/Fabrikam/_git/widget/pullrequest/54',
      createdAt: Date.parse('2026-07-30T17:10:32.5304278Z'),
      updatedAt: Date.parse('2026-07-30T17:10:35.4643215Z'),
      isAuthor: false,
      isReviewer: false,
      reviewDecision: 'CHANGES_REQUESTED',
      mergeable: 'MERGEABLE',
      checks: 'NONE',
      additions: 0,
      deletions: 0,
      changedFiles: 0,
      collaborators: [{ login: 'Linus T', avatarUrl: '' }],
      hasReviewers: true,
    })
  })

  it('tells a completed or an abandoned one, a draft, a conflict, and who is waiting on whom', () => {
    const base = {
      pullRequestId: 9,
      status: 'active',
      createdBy: linus,
      creationDate: '2026-07-30T17:10:32Z',
      title: 'T',
      sourceRefName: 'refs/heads/a',
      targetRefName: 'refs/heads/main',
      reviewers: [] as Record<string, unknown>[],
    }
    expect(toPullRequest({ ...base, status: 'completed' }, repo, '').state).toBe('merged')
    expect(toPullRequest({ ...base, status: 'abandoned' }, repo, '').state).toBe('closed')
    expect(toPullRequest({ ...base, isDraft: true }, repo, '').draft).toBe(true)
    expect(toPullRequest({ ...base, mergeStatus: 'conflicts' }, repo, '').mergeable).toBe('CONFLICTING')
    expect(toPullRequest({ ...base, mergeStatus: 'queued' }, repo, '').mergeable).toBe('UNKNOWN')
    expect(toPullRequest({ ...base, reviewers: [{ ...ada, vote: 0 }] }, repo, 'ada-id').isReviewer).toBe(true)
    expect(toPullRequest({ ...base, reviewers: [{ ...ada, vote: 10 }] }, repo, 'ada-id')).toMatchObject({ isReviewer: false, reviewDecision: 'APPROVED' })
    expect(toPullRequest({ ...base, createdBy: null }, repo, '').author).toBe('unknown')
    // No date to read: none, and not a moment that never was.
    expect(toPullRequest({ ...base, closedDate: undefined }, repo, '').updatedAt).toBe(Date.parse('2026-07-30T17:10:32Z'))
  })

  it('reads a work item as an issue, by the reference’s own example of one', () => {
    const item = {
      id: 12,
      rev: 3,
      fields: {
        'System.AreaPath': 'MyAgilePrj2',
        'System.TeamProject': 'MyAgilePrj2',
        'System.WorkItemType': 'User Story',
        'System.State': 'Active',
        'System.AssignedTo': ada,
        'System.CreatedDate': '2017-09-04T06:11:59.05Z',
        'System.CreatedBy': linus,
        'System.ChangedDate': '2017-10-04T23:32:02.18Z',
        'System.Title': 'Epic 2',
        'Microsoft.VSTS.Common.Priority': 2,
        'System.Tags': 'client; sample; teamservices',
        'System.Description': '<div><p>Show the <b>epics</b>.</p></div>',
      },
    }
    expect(toIssue(item, repo)).toEqual({
      number: 12,
      title: 'Epic 2',
      state: 'open',
      stateReason: null,
      author: 'Linus T',
      authorAvatarUrl: '',
      url: 'https://dev.azure.com/acme/Fabrikam/_workitems/edit/12',
      createdAt: Date.parse('2017-09-04T06:11:59.05Z'),
      updatedAt: Date.parse('2017-10-04T23:32:02.18Z'),
      labels: ['client', 'sample', 'teamservices'],
      assignees: ['Ada Lovelace'],
      assigneeAvatars: { 'Ada Lovelace': ada.imageUrl },
    })
    expect(toIssue({ ...item, fields: { ...item.fields, 'System.State': 'Done', 'System.Tags': undefined, 'System.AssignedTo': null } }, repo)).toMatchObject({
      state: 'closed',
      stateReason: 'completed',
      labels: [],
      assignees: [],
    })
    expect(toIssue({ ...item, fields: { ...item.fields, 'System.State': 'Removed' } }, repo).stateReason).toBe('not planned')
  })

  it('reads the comments of a work item, as the reference lists them, and leaves out those deleted', () => {
    const item = { id: 299, fields: { 'System.Title': 'T', 'System.State': 'Active', 'System.CreatedBy': linus, 'System.AssignedTo': ada, 'System.Description': '<p>Body</p>' } }
    const listed = {
      totalCount: 10,
      count: 3,
      comments: [
        { workItemId: 299, commentId: 45, version: 1, text: 'Johnnie is going to take this work over.', createdBy: ada, createdDate: '2019-01-21T20:12:14.683Z', modifiedBy: ada, modifiedDate: '2019-01-21T20:12:14.683Z', isDeleted: false },
        { workItemId: 299, commentId: 44, version: 1, text: 'Moving to the right area path', createdBy: linus, createdDate: '2019-01-20T23:26:33.383Z', modifiedBy: linus, modifiedDate: '2019-01-20T23:26:33.383Z', isDeleted: true },
        { workItemId: 299, commentId: 43, version: 1, text: '<p>Was <b>html</b>.</p>', format: 'html', createdBy: linus, createdDate: '2019-01-17T02:03:12.88Z', isDeleted: false },
      ],
      continuationToken: null,
    }
    expect(parseWorkItemComments(JSON.stringify(listed), 'https://dev.azure.com/acme/Fabrikam/_workitems/edit/299')).toEqual([
      { author: 'Ada Lovelace', createdAt: Date.parse('2019-01-21T20:12:14.683Z'), body: 'Johnnie is going to take this work over.', url: 'https://dev.azure.com/acme/Fabrikam/_workitems/edit/299#discussionComment_45' },
      { author: 'Linus T', createdAt: Date.parse('2019-01-17T02:03:12.88Z'), body: 'Was **html**.', url: 'https://dev.azure.com/acme/Fabrikam/_workitems/edit/299#discussionComment_43' },
    ])
    expect(parseWorkItemComments('{"comments": "nope"}', 'u')).toEqual([])
    expect(parseWorkItemComments('not json', 'u')).toEqual([])
    expect(toIssueDetails(item, listed.comments, repo, 'ada-id')).toEqual({
      number: 299,
      title: 'T',
      state: 'open',
      stateReason: null,
      author: 'Linus T',
      authorAvatarUrl: '',
      url: 'https://dev.azure.com/acme/Fabrikam/_workitems/edit/299',
      createdAt: 0,
      updatedAt: 0,
      labels: [],
      assignees: ['Ada Lovelace'],
      assigneeAvatars: { 'Ada Lovelace': ada.imageUrl },
      body: 'Body',
      comments: [
        { author: 'Ada Lovelace', createdAt: Date.parse('2019-01-21T20:12:14.683Z'), body: 'Johnnie is going to take this work over.', url: 'https://dev.azure.com/acme/Fabrikam/_workitems/edit/299#discussionComment_45' },
        { author: 'Linus T', createdAt: Date.parse('2019-01-17T02:03:12.88Z'), body: 'Was **html**.', url: 'https://dev.azure.com/acme/Fabrikam/_workitems/edit/299#discussionComment_43' },
      ],
      isAuthor: false,
      isAssignee: true,
      statusName: 'Active',
    })
  })

  it('reads the states a work item type allows from what the service says of it, as it said of one for a public project, and which lead where', () => {
    const type = {
      name: 'Task',
      states: [
        { name: 'Backlog', color: 'ec008c', category: 'Proposed' },
        { name: 'In Progress', color: '292e6b', category: 'InProgress' },
        { name: 'Tracking (blocked)', color: 'e60017', category: 'InProgress' },
        { name: 'Done', color: '4E9D5D', category: 'Completed' },
      ],
      transitions: { 'In Progress': [{ to: 'Backlog', actions: null }, { to: 'In Progress', actions: null }, { to: 'Done', actions: null }] },
    }
    const states = statesOf(type)
    expect(states).toEqual([
      { name: 'Backlog', category: 'Proposed' },
      { name: 'In Progress', category: 'InProgress' },
      { name: 'Tracking (blocked)', category: 'InProgress' },
      { name: 'Done', category: 'Completed' },
    ])
    expect(statesOf({})).toEqual([])
    // From the one it is in: those the type leads to, and not that one.
    expect(statesToMoveTo(type, states, 'In Progress')).toEqual(['Backlog', 'Done'])
    // Where it does not say which lead where, every other state of the type.
    expect(statesToMoveTo({}, states, 'In Progress')).toEqual(['Backlog', 'Tracking (blocked)', 'Done'])
    // Over by the category the state is in, where that is known: "Tracking (blocked)" is not done, whatever it sounds.
    const item = { id: 1, fields: { 'System.Title': 'T', 'System.State': 'Tracking (blocked)' } }
    expect(toIssueDetails(item, [], repo, '', states, type)).toMatchObject({ state: 'open', stateReason: null, statusName: 'Tracking (blocked)', states: ['Backlog', 'In Progress', 'Done'] })
    const done = { ...item, fields: { ...item.fields, 'System.State': 'Done' } }
    expect(toIssueDetails(done, [], repo, '', states, type)).toMatchObject({ state: 'closed', stateReason: 'completed' })
    // Where the type is not known, no state is offered to move to.
    expect(toIssueDetails(item, [], repo, '', [], null).states).toBeUndefined()
  })

  it('says why the tool cannot be used, from what it writes, as it was seen to write it', () => {
    const signedOut =
      'ERROR: Before you can run Azure DevOps commands, you need to run the login command(az login if using AAD/MSA identity else az devops login if using PAT token) to setup credentials.  Please see https://aka.ms/azure-devops-cli-auth for more information.\n'
    expect(azureFailure(signedOut)).toBe('Sign in to Azure DevOps: run "az devops login" in a terminal.')
    expect(azureFailure("ERROR: 'nosuchgroup' is misspelled or not recognized by the system.\nExamples from AI knowledge base:")).toBe(
      'Add the Azure DevOps extension to the Azure CLI: run "az extension add --name azure-devops" in a terminal.',
    )
    expect(azureFailure("ERROR: 'repos' is not in the 'az' command group. See 'az --help'.")).toBe(
      'Add the Azure DevOps extension to the Azure CLI: run "az extension add --name azure-devops" in a terminal.',
    )
    // Anything else is the tool’s own word, its first lines.
    expect(azureFailure('ERROR: The resource cannot be found.\n   at a place')).toBe('ERROR: The resource cannot be found.')
    expect(azureFailure('')).toBe('az failed.')
  })

  it('builds az boards work-item update CLI arguments for editing work item fields', () => {
    expect(() => workItemUpdateArgs('https://dev.azure.com/acme', 7, { title: '  ' })).toThrow('Work item title cannot be empty.')
    expect(workItemUpdateArgs('https://dev.azure.com/acme', 7, {})).toEqual([])
    expect(
      workItemUpdateArgs('https://dev.azure.com/acme', 7, {
        title: 'New title',
        body: 'Updated details',
        assignees: ['Ada Lovelace'],
        labels: ['ui', 'bug', 'ui'],
      }),
    ).toEqual([
      'boards',
      'work-item',
      'update',
      '--id',
      '7',
      '--title',
      'New title',
      '--description',
      'Updated details',
      '--assigned',
      'Ada Lovelace',
      '--fields',
      'System.Tags=ui; bug',
      '--org',
      'https://dev.azure.com/acme',
      '--output',
      'none',
    ])
  })

  it('builds az boards work-item delete CLI arguments without --destroy (recycle bin)', () => {
    const args = workItemDeleteArgs('https://dev.azure.com/acme', 21)
    expect(args).toEqual(['boards', 'work-item', 'delete', '--id', '21', '--org', 'https://dev.azure.com/acme', '--yes', '--output', 'none'])
    expect(args).not.toContain('--destroy')
  })
})
